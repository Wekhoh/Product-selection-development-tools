import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { bindDiscoverySourceReceipts } from './live-assembly.mjs';
import { parseStage1DecisionsResponses } from './openai/workflow-tasks.mjs';
import { boundContactSheets, readSelectionWorkflowLine } from './selection-evidence.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';

export function readHandoff(value, baseDir, step) {
  const data = typeof value === 'string' ? JSON.parse(readFileSync(resolve(baseDir, value), 'utf8')) : value;
  if (data == null) throw new Error(step + ' 缺少回执，请补入本批输入后继续。');
  if (data.pause) {
    const pause = data.pause;
    throw Object.assign(new Error(pause.reason || step + ' 已暂停。'), {
      code: pause.status,
      surface_id: pause.surface_id,
    });
  }
  return data;
}

function sourceArtifact(store, ref, sources, baseDir) {
  const id = sources.find(s => s.raw_artifact_path === ref)?.attempt_id ?? ref;
  const row = store.getAttempt(id);
  if (row?.status !== 'completed' || !row.raw_artifact_path || !row.payload_sha256) {
    throw new Error('渠道回执未在 api_request_ledger 核实完成：' + ref);
  }
  const bytes = readFileSync(resolve(baseDir, row.raw_artifact_path));
  if (sha256Hex(bytes) !== row.payload_sha256) throw new Error('Discovery source receipt SHA-256 mismatch: ' + id);
  return { row, data: JSON.parse(bytes) };
}

function containsLiteral(row, value) {
  if (typeof row === 'string') return row === value;
  if (!row || typeof row !== 'object') return false;
  return Object.values(row).some(child => containsLiteral(child, value));
}

function observedRows(result, data) {
  if (result.rows_pointer) {
    if (!result.rows_pointer.startsWith('/')) throw new TypeError('rows_pointer must be a JSON Pointer.');
    return result.rows_pointer
      .slice(1)
      .split('/')
      .reduce((node, key) => node?.[key.replaceAll('~1', '/').replaceAll('~0', '~')], data);
  }
  return Array.isArray(data) ? data : (data.leads ?? data.items);
}

function readGate0Triage(packet, candidates, waveId, baseDir) {
  if (Array.isArray(packet) || Array.isArray(packet.responses)) {
    return parseStage1DecisionsResponses(candidates, packet.responses ?? packet);
  }
  const input = readHandoff(packet.input_file ?? packet.input, baseDir, 'Luna Gate-0 输入');
  const receipt = readHandoff(packet.receipt_file ?? packet.receipt, baseDir, 'Luna Gate-0 回执');
  const listings = Array.isArray(input) ? input : (input.listings ?? input.candidates ?? input.items);
  if (
    (input.wave_id && input.wave_id !== waveId) ||
    canonicalJson(listings) !== canonicalJson(candidates) ||
    receipt.status !== 'ready' ||
    receipt.content_status !== 'usable' ||
    receipt.triage?.items?.length !== candidates.length ||
    !boundContactSheets(packet, input, listings, receipt, baseDir, { allowMetadata: true })
  ) {
    throw new Error('Luna Gate-0 回执与本波渠道实查线索或原图不符。');
  }
  for (const [index, row] of receipt.triage.items.entries()) {
    if (
      row.candidate_id !== candidates[index].candidate_id ||
      !['allowed', 'prohibited', 'skipped_red_ocean', 'unknown'].includes(row.gate0_status)
    ) {
      throw new Error('Luna Gate-0 缺少该线索的分类回执。');
    }
  }
  return receipt.triage;
}

export async function refillReservoir({ store, manifest, providers, journal, cursor, specBaseDir, day }) {
  const waveNumber = journal.waves().filter(w => w.status !== 'paused_error').length;
  cursor.stepId = 'DiscoveryWavePlanner';
  const waitingWave = journal.waves().find(w => w.status === 'paused_error');
  cursor.waveId = waitingWave?.wave_id ?? journal.batchId + ':wave:' + (waveNumber + 1);
  const directions = Object.fromEntries([1, 2, 3, 4, 5].map(d => [d, 'not_scheduled']));
  const outcomes = { directions, gate0_skipped: [] };
  let plans = [],
    activeDirection,
    plannerAttempt;
  try {
    const wave = readHandoff(
      providers.wave
        ? await providers.wave({ index: waveNumber, batchId: journal.batchId })
        : manifest.waves?.[waveNumber],
      specBaseDir,
      cursor.stepId,
    );
    if (wave.wave_id) cursor.waveId = wave.wave_id;
    journal.beginWave(cursor.waveId, waitingWave);
    const sources = wave.discovery_source_receipts ?? [];
    bindDiscoverySourceReceipts(store, sources, specBaseDir);
    const planInput = { wave_id: cursor.waveId, sources: wave.sources };
    for (const source of planInput.sources ?? []) {
      const { data } = sourceArtifact(store, source.receipt_ref, sources, specBaseDir);
      if (!containsLiteral(data, source.value))
        throw new Error('Planner seed is absent from the recorded source: ' + source.source_id);
    }
    const packet = readHandoff(
      providers.plan ? await providers.plan(planInput) : wave.planner_receipt,
      specBaseDir,
      cursor.stepId,
    );
    const line = readSelectionWorkflowLine(packet, 'discovery-wave-planner', {
      baseDir: specBaseDir,
      waveId: cursor.waveId,
    });
    if (!line || canonicalJson(line.input.sources) !== canonicalJson(planInput.sources)) {
      throw new Error('The planner receipt does not cover this wave and its verified sources.');
    }
    plannerAttempt = packet.receipt?.attempt_id ?? null;
    plans = line.result.plans;
    if (!plans.length) throw new Error('本波没有可查询的带出处计划，尚未证实渠道穷尽。');
    cursor.stepId = 'channel_intake';
    const observedLeads = [],
      seen = new Set();
    let exhaustive = plans.length === planInput.sources.length;
    for (const plan of plans) {
      activeDirection = plan.direction;
      const handoff = providers.collect
        ? await providers.collect(plan)
        : wave.channel_results?.find(r => r.source_id === plan.source_id);
      const result = readHandoff(handoff, specBaseDir, cursor.stepId);
      bindDiscoverySourceReceipts(store, result.discovery_source_receipts ?? [], specBaseDir);
      const { row, data } = sourceArtifact(store, result.attempt_id, sources, specBaseDir);
      if (row.provider !== plan.provider || result.source_id !== plan.source_id)
        throw new Error('Channel result is bound to a different provider or plan.');
      const rows = observedRows(result, data);
      if (!Array.isArray(rows) || (result.leads && result.leads.length !== rows.length)) {
        throw new Error('Every channel row must be accounted for in its source receipt.');
      }
      if (directions[plan.direction] !== 'has_leads')
        directions[plan.direction] = rows.length ? 'has_leads' : 'checked_zero';
      exhaustive &&= row.pagination_complete === 1;
      for (const [index, raw] of rows.entries()) {
        const lead = result.leads?.[index] ?? raw;
        const title = lead.phrase_or_title ?? lead.title;
        if (!title || !containsLiteral(raw, title) || !lead.lead_id || seen.has(lead.lead_id)) {
          throw new Error('Channel lead must have a unique ID and the title observed on its source row.');
        }
        seen.add(lead.lead_id);
        observedLeads.push({
          ...lead,
          title,
          phrase_or_title: title,
          source_channel: plan.channel_id,
          source_attempt_id: row.attempt_id,
          source_ref: 'request:' + row.attempt_id,
          observed_at: row.observation_cutoff_date ?? day,
        });
      }
    }
    activeDirection = null;
    let items = [],
      leads = [];
    if (observedLeads.length) {
      cursor.stepId = 'Stage1Decisions';
      const candidates = observedLeads.map(lead => ({ ...lead, candidate_id: lead.lead_id }));
      const decisions = readHandoff(
        providers.gate0 ? await providers.gate0(candidates) : wave.gate0_receipt,
        specBaseDir,
        cursor.stepId,
      );
      const triage = readGate0Triage(decisions, candidates, cursor.waveId, specBaseDir);
      leads = triage.items.map((decision, index) => {
        if (decision.gate0_status === 'unknown')
          throw new Error('Gate 0 对线索 ' + decision.candidate_id + ' 未能给出有效判断。');
        const reason =
          (decision.review_reasons ?? []).join('，') || decision.deterministic_gate0_verdict || decision.gate0_status;
        const lead = { ...observedLeads[index], gate0_status: decision.gate0_status, disposition_reason: reason };
        if (lead.gate0_status !== 'allowed')
          outcomes.gate0_skipped.push({ lead_id: lead.lead_id, reason, label: lead.title });
        return lead;
      });
      const input = { wave_id: cursor.waveId, leads };
      if (leads.some(l => l.gate0_status === 'allowed')) {
        cursor.stepId = 'ReservoirCurator';
        const packet = readHandoff(
          providers.curate ? await providers.curate(input) : wave.curator_receipt,
          specBaseDir,
          cursor.stepId,
        );
        const line = readSelectionWorkflowLine(packet, 'reservoir-curator', {
          baseDir: specBaseDir,
          waveId: cursor.waveId,
        });
        const allowed = new Map(
          leads.filter(lead => lead.gate0_status === 'allowed').map(lead => [lead.lead_id, lead]),
        );
        if (!line || line.result.items.length !== allowed.size)
          throw new Error('Curator receipt omits observed leads.');
        for (const item of line.result.items) {
          const lead = allowed.get(item.lead_id);
          if (
            !lead ||
            item.source_channel !== lead.source_channel ||
            item.form_id !== lead.form_id ||
            canonicalJson(item.physical_spec) !== canonicalJson(lead.physical_spec) ||
            (lead.promotion_track === 'track_c_steady_sample' && item.promotion_track !== lead.promotion_track)
          ) {
            throw new Error('Curator receipt does not match the lead that passed Gate 0.');
          }
        }
        items = line.result.items;
      }
    }
    const exhausted = wave.sources_exhausted === true && exhaustive;
    store.runInTransaction(() => {
      for (const lead of leads)
        store.upsertRawLead({ ...lead, disposition: lead.gate0_status === 'allowed' ? 'product' : 'context' });
      for (const item of items) {
        // New forms get registered when the current investigation supplies their physical specification.
        if (item.form_id && !store.getCandidateForm(item.form_id)) {
          const { form_id, target_spec_version, ...unlinked } = item;
          store.reservoir.upsertReservoirItem({
            ...unlinked,
            proposed_form_id: form_id,
            proposed_spec_version: target_spec_version,
          });
        } else {
          store.reservoir.upsertReservoirItem(item);
        }
      }
      journal.saveWave(cursor.waveId, exhausted ? 'exhausted' : 'complete', { plans, outcomes, plannerAttempt });
    });
    return { exhausted, queued: items.length };
  } catch (error) {
    if (activeDirection) directions[activeDirection] = 'paused_error';
    journal.saveWave(cursor.waveId, 'paused_error', { plans, outcomes, plannerAttempt });
    throw error;
  }
}
