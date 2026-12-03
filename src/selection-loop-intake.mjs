import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { bindDiscoverySourceReceipts } from './live-assembly.mjs';
import { containsCompanionQuery } from './discovery.mjs';
import { resolveChannelMeta } from './discovery-channels.mjs';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { terminalReceiptPage, unwrapMcpEnvelope } from './adapters/mcp-envelope.mjs';
import { boundContactSheets, readSelectionWorkflowLine } from './selection-evidence.mjs';
import { readCardArtifact, serializeCardArtifact } from './selection-artifacts.mjs';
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
  const binding = sources.find(s => s.raw_artifact_path === ref || s.attempt_id === ref);
  const id = binding?.attempt_id ?? ref;
  const row = store.getAttempt(id);
  if (row?.status !== 'completed' || !row.payload_sha256) {
    throw new Error('渠道回执未在 api_request_ledger 核实完成：' + ref);
  }
  if (row.response_payload_json != null) {
    const data = JSON.parse(row.response_payload_json);
    if (sha256Hex(canonicalJson(data)) === row.payload_sha256) return { row, data };
  }
  if (!row.raw_artifact_path) throw new Error('渠道缺少可核对的原始回执：' + ref);
  const bytes = readFileSync(resolve(binding?.base_dir ?? baseDir, row.raw_artifact_path));
  if (sha256Hex(bytes) !== row.payload_sha256) throw new Error('Discovery source receipt SHA-256 mismatch: ' + id);
  return { row, data: JSON.parse(bytes) };
}

function containsLiteral(row, value) {
  if (typeof row === 'string') return row === value;
  if (!row || typeof row !== 'object' || row.resultStatus === 'no_data') return false;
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
  const body = unwrapMcpEnvelope(data);
  return Array.isArray(body) ? body : body?.leads ?? body?.items ?? body?.rows ?? body?.records ?? body?.queries ?? body?.keywords;
}

function eligibleChannelRow(channelId, raw) {
  if (!raw || raw.resultStatus === 'no_data') return false;
  const row = raw.data ?? raw;
  const price = row.price ?? row.reference_price_usd ?? row.price_usd;
  switch (channelId) {
    case 'ss_supply_gap_low_rating': {
      const stars = row.rating ?? row.stars ?? row.star_rating;
      return Number.isFinite(stars) && stars >= BUSINESS_THRESHOLDS.supply_gap_low_rating_min_stars &&
        stars <= BUSINESS_THRESHOLDS.supply_gap_low_rating_max_stars &&
        Number.isFinite(price) && price >= BUSINESS_THRESHOLDS.minimum_reference_price_usd;
    }
    case 'etsy':
      return Number.isFinite(price) && price >= BUSINESS_THRESHOLDS.etsy_handmade_reference_min_usd &&
        price <= BUSINESS_THRESHOLDS.etsy_handmade_reference_max_usd;
    case 'ss_us_seller_high_ticket':
      return Number.isFinite(price) && price >= BUSINESS_THRESHOLDS.minimum_reference_price_usd &&
        String(row.sellerNation ?? row.sellerCountry ?? row.seller_country ?? '').trim().toUpperCase() === 'US';
    case 'flagship_companion_accessories':
      return Number.isFinite(price) && price >= BUSINESS_THRESHOLDS.minimum_reference_price_usd;
    default:
      return true;
  }
}

function readGate0Triage(packet, candidates, waveId, baseDir) {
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

// A wave has one durable row for each verified operation. Record the intent
// before starting a provider. A resumed owner can attach a reconciled receipt;
// the mere absence of its response never authorizes a second submission.
class WaveArtifacts {
  constructor({ store, journal, cursor, specBaseDir, day, providerLookup, providers, mark }) {
    Object.assign(this, { store, journal, cursor, specBaseDir, day, providerLookup, providers, mark });
  }

  write(step, subject, record) {
    this.journal.assertOwner();
    const payload = serializeCardArtifact(this.store.db, record);
    this.store.db.prepare('INSERT INTO selection_wave_artifacts (batch_id,wave_id,step,subject,artifact_json) ' +
      'VALUES(?,?,?,?,?) ON CONFLICT(batch_id,wave_id,step,subject) DO UPDATE SET artifact_json=excluded.artifact_json')
      .run(this.journal.batchId, this.cursor.waveId, step, subject, payload);
  }

  async observe({ step, subject = '', supplied, execute, verify, publish, priorAttemptId }) {
    const { store, journal, cursor, specBaseDir } = this;
    journal.assertOwner();
    const row = store.db.prepare('SELECT artifact_json FROM selection_wave_artifacts ' +
      'WHERE batch_id=? AND wave_id=? AND step=? AND subject=?')
      .get(journal.batchId, cursor.waveId, step, subject);
    const saved = row ? readCardArtifact(store.db, row.artifact_json)
      : (priorAttemptId ? { status: 'dispatched', attempt_id: priorAttemptId } : null);
    if (saved?.status === 'verified') return saved.facts;

    const context = { batchId: journal.batchId, waveId: cursor.waveId, step, subject, asOfDate: this.day };
    this.mark(step, subject || null);
    let result = supplied;
    if (result == null && saved?.status === 'dispatched') {
      if (!this.providers.recoverWaveStep) {
        throw new Error('此波已有在途请求，请挂载已核对的回执后续办：' + step + ' ' + subject);
      }
      result = await this.providers.recoverWaveStep({ ...context, attempt_id: saved.attempt_id ?? null, read_only: true });
    } else if (result == null && execute) {
      const pending = { status: 'dispatched', attempt_id: null };
      store.runInTransaction(() => {
        journal.beforeDispatch();
        this.write(step, subject, pending);
      });
      const recordAttempt = attemptId => {
        if (typeof attemptId !== 'string' || !attemptId.trim()) throw new TypeError('A wave request requires its actual attempt ID.');
        if (pending.attempt_id === attemptId) return;
        pending.attempt_id = attemptId;
        store.runInTransaction(() => this.write(step, subject, pending));
      };
      const lookup = this.providerLookup && (async spec => {
        journal.beforeDispatch();
        const response = await this.providerLookup({ ...spec, onReserved: recordAttempt });
        if (response?.attempt_id) recordAttempt(response.attempt_id);
        return response;
      });
      result = await execute({ ...context, lookup, recordAttempt, beforeDispatch: () => journal.beforeDispatch() });
    }
    journal.assertOwner();
    const original = readHandoff(result, specBaseDir, cursor.stepId);
    const { facts, receipt } = verify(original);
    store.runInTransaction(() => {
      journal.assertOwner();
      publish?.(facts);
      this.write(step, subject, { status: 'verified', facts, receipt, base_dir: resolve(specBaseDir) });
    });
    return facts;
  }
}

function verifiedSources(store, wave, waveId, baseDir) {
  const supplied = wave.discovery_source_receipts ?? [];
  bindDiscoverySourceReceipts(store, supplied, baseDir);
  const bindings = supplied.map(source => ({
    attempt_id: source.attempt_id, raw_artifact_path: source.raw_artifact_path,
    payload_sha256: source.payload_sha256, base_dir: resolve(baseDir),
  }));
  if (!Array.isArray(wave.sources) || !wave.sources.length) throw new Error('Discovery wave requires verified source observations.');
  for (const source of wave.sources) {
    const { data, row } = sourceArtifact(store, source.receipt_ref, bindings, baseDir);
    const channelId = resolveChannelMeta(source.channel_id).channel_id;
    const listedRows = observedRows(source, data);
    let matches;
    if (channelId === 'flagship_companion_accessories') {
      matches = containsCompanionQuery(listedRows?.filter(item => item.resultStatus !== 'no_data'), source.value);
    } else if (Array.isArray(listedRows) && ['ranking_entry', 'listing', 'product_listing'].includes(source.kind)) {
      matches = listedRows.some(item => eligibleChannelRow(channelId, item) && containsLiteral(item, source.value));
    } else {
      matches = containsLiteral(data, source.value);
    }
    if (row.provider !== source.provider || !matches) throw new Error('Planner seed is absent from the recorded source: ' + source.source_id);
    if (!bindings.some(binding => binding.attempt_id === row.attempt_id)) {
      bindings.push({ attempt_id: row.attempt_id, raw_artifact_path: row.raw_artifact_path,
        payload_sha256: row.payload_sha256, base_dir: resolve(baseDir) });
    }
  }
  return { facts: { wave_id: wave.wave_id ?? waveId, sources: wave.sources,
    sources_exhausted: wave.sources_exhausted === true, bindings }, receipt: bindings.map(row => row.attempt_id) };
}

function verifiedChannel(store, plan, result, bindings, seen, baseDir, day) {
  bindDiscoverySourceReceipts(store, result.discovery_source_receipts ?? [], baseDir);
  const { row, data } = sourceArtifact(store, result.attempt_id, bindings, baseDir);
  if (row.provider !== plan.provider || result.source_id !== plan.source_id) {
    throw new Error('Channel result is bound to a different provider or plan.');
  }
  const rows = observedRows(result, data);
  if (!Array.isArray(rows)) throw new Error('The channel receipt needs an observed row array.');
  const eligible = rows.map((raw, index) => ({ raw, index })).filter(({ raw }) => eligibleChannelRow(plan.channel_id, raw));
  if (result.leads && result.leads.length !== rows.length && result.leads.length !== eligible.length) {
    throw new Error('Every channel row must be accounted for in its source receipt.');
  }
  const localIds = new Set();
  const leads = eligible.map(({ raw, index }, position) => {
    const lead = result.leads?.[result.leads.length === rows.length ? index : position] ?? raw;
    const title = lead.phrase_or_title ?? lead.title;
    if (!title || !containsLiteral(raw, title) || !lead.lead_id || seen.has(lead.lead_id) || localIds.has(lead.lead_id)) {
      throw new Error('Channel lead must have a unique ID and the title observed on its source row.');
    }
    localIds.add(lead.lead_id);
    return { ...lead, title, phrase_or_title: title, source_channel: plan.channel_id, source_attempt_id: row.attempt_id,
      source_ref: 'request:' + row.attempt_id, observed_at: row.observation_cutoff_date ?? day };
  });
  const paginationComplete = store.recordObservedPagination(row, terminalReceiptPage(data));
  return { facts: { leads, pagination_complete: paginationComplete },
    receipt: { attempt_id: row.attempt_id, payload_sha256: row.payload_sha256, rows_pointer: result.rows_pointer ?? null } };
}

function verifiedCurator(store, packet, input, baseDir) {
  const line = readSelectionWorkflowLine(packet, 'reservoir-curator', { baseDir, waveId: input.wave_id, receiptLedger: store });
  const allowed = new Map(input.leads.filter(lead => lead.gate0_status === 'allowed').map(lead => [lead.lead_id, lead]));
  if (!line || canonicalJson(line.input.leads) !== canonicalJson(input.leads) || line.result.items.length !== allowed.size) {
    throw new Error('Curator receipt omits observed leads or binds a different input.');
  }
  for (const item of line.result.items) {
    const lead = allowed.get(item.lead_id);
    if (!lead || item.source_channel !== lead.source_channel || item.form_id !== lead.form_id ||
        canonicalJson(item.physical_spec) !== canonicalJson(lead.physical_spec) ||
        (lead.promotion_track === 'track_c_steady_sample' && item.promotion_track !== lead.promotion_track)) {
      throw new Error('Curator receipt does not match the lead that passed Gate 0.');
    }
  }
  return { facts: line.result.items, receipt: packet };
}

export async function refillReservoir({ store, manifest, providers, journal, cursor, specBaseDir, day, providerLookup }) {
  const waves = journal.waves();
  const waveNumber = waves.filter(wave => ['complete', 'exhausted'].includes(wave.status)).length;
  const waitingWave = waves.find(wave => ['active', 'paused_error'].includes(wave.status));
  cursor.stepId = 'DiscoveryWavePlanner';
  cursor.waveId = waitingWave?.wave_id ?? journal.batchId + ':wave:' + (waveNumber + 1);
  const directions = Object.fromEntries([1, 2, 3, 4, 5].map(direction => [direction, 'not_scheduled']));
  const outcomes = { directions, gate0_skipped: [] };
  let plans = JSON.parse(waitingWave?.planned_queries_json ?? '[]');
  let plannerAttempt = waitingWave?.planner_attempt_id ?? null;
  let activeDirection;
  const mark = (step, subject = null) => {
    store.runInTransaction(() => {
      journal.assertOwner();
      outcomes.next_action = { step, subject };
      journal.saveWave(cursor.waveId, 'active', { plans, outcomes, plannerAttempt });
    });
  };
  const artifacts = new WaveArtifacts({ store, journal, cursor, specBaseDir, day, providerLookup, providers, mark });
  try {
    store.runInTransaction(() => {
      journal.assertOwner();
      journal.beginWave(cursor.waveId, waitingWave);
    });
    let handoff = manifest.waves?.[waveNumber];
    if (handoff != null) handoff = readHandoff(handoff, specBaseDir, cursor.stepId);
    const header = await artifacts.observe({
      step: 'wave_sources', supplied: handoff,
      priorAttemptId: plannerAttempt,
      execute: providers.wave && (context => providers.wave({ ...context, index: waveNumber }, context)),
      verify(wave) {
        handoff = wave;
        return verifiedSources(store, wave, cursor.waveId, specBaseDir);
      },
      publish(header) {
        if (header.wave_id !== cursor.waveId) {
          const previous = journal.waves().find(wave => wave.wave_id === cursor.waveId);
          journal.beginWave(header.wave_id, previous);
          store.db.prepare('UPDATE selection_wave_artifacts SET wave_id=? WHERE batch_id=? AND wave_id=?')
            .run(header.wave_id, journal.batchId, cursor.waveId);
          cursor.waveId = header.wave_id;
        }
        mark('DiscoveryWavePlanner');
      },
    });
    if (handoff?.wave_id && handoff.wave_id !== header.wave_id) throw new Error('A resumed wave cannot use a different wave ID.');
    const input = { wave_id: cursor.waveId, sources: header.sources };
    const planner = await artifacts.observe({
      step: 'DiscoveryWavePlanner', supplied: handoff?.planner_receipt,
      priorAttemptId: plannerAttempt,
      execute: providers.plan && (context => providers.plan(input, context)),
      verify(packet) {
        const line = readSelectionWorkflowLine(packet, 'discovery-wave-planner',
          { baseDir: specBaseDir, waveId: cursor.waveId, receiptLedger: store });
        if (!line || canonicalJson(line.input.sources) !== canonicalJson(input.sources)) {
          throw new Error('The planner receipt does not cover this wave and its verified sources.');
        }
        if (!line.result.plans.length) throw new Error('本波没有可查询的带出处计划，尚未证实渠道穷尽。');
        return { facts: { plans: line.result.plans, attempt_id: packet.receipt?.attempt_id ?? null }, receipt: packet };
      },
      publish(facts) {
        plans = facts.plans;
        plannerAttempt = facts.attempt_id;
        mark('channel_intake', plans[0].source_id);
      },
    });
    plans = planner.plans;
    plannerAttempt = planner.attempt_id;
    const observedLeads = [], seen = new Set();
    let exhaustive = plans.length === header.sources.length;
    cursor.stepId = 'channel_intake';
    for (const [index, plan] of plans.entries()) {
      activeDirection = plan.direction;
      const markDirection = channel => {
        if (directions[plan.direction] !== 'has_leads') directions[plan.direction] = channel.leads.length ? 'has_leads' : 'checked_zero';
      };
      const channel = await artifacts.observe({
        step: cursor.stepId, subject: plan.source_id,
        supplied: handoff?.channel_results?.find(result => result.source_id === plan.source_id),
        execute: providers.collect && (context => providers.collect(plan, context)),
        verify: result => verifiedChannel(store, plan, result, header.bindings, seen, specBaseDir, day),
        publish(facts) {
          markDirection(facts);
          const next = plans[index + 1];
          if (next) mark(cursor.stepId, next.source_id);
          else mark(facts.leads.length || observedLeads.length ? 'Stage1Decisions' : 'seal_wave');
        },
      });
      markDirection(channel);
      exhaustive &&= channel.pagination_complete;
      for (const lead of channel.leads) { seen.add(lead.lead_id); observedLeads.push(lead); }
    }
    activeDirection = null;
    let leads = [], items = [];
    if (observedLeads.length) {
      cursor.stepId = 'Stage1Decisions';
      const candidates = observedLeads.map(lead => ({ ...lead, candidate_id: lead.lead_id }));
      const triage = await artifacts.observe({
        step: cursor.stepId, supplied: handoff?.gate0_receipt,
        execute: providers.gate0 && (context => providers.gate0(candidates, context)),
        verify(packet) {
          const triage = readGate0Triage(packet, candidates, cursor.waveId, specBaseDir);
          if (triage.items.some(item => item.gate0_status === 'unknown')) throw new Error('Gate 0 对本波线索缺少有效判断。');
          return { facts: triage.items, receipt: packet };
        },
        publish: decisions => mark(decisions.some(item => item.gate0_status === 'allowed') ? 'ReservoirCurator' : 'seal_wave'),
      });
      leads = triage.map((decision, index) => {
        const reason = (decision.review_reasons ?? []).join('，') || decision.deterministic_gate0_verdict || decision.gate0_status;
        const lead = { ...observedLeads[index], gate0_status: decision.gate0_status, disposition_reason: reason };
        if (lead.gate0_status !== 'allowed') outcomes.gate0_skipped.push({ lead_id: lead.lead_id, reason, label: lead.title });
        return lead;
      });
      if (leads.some(lead => lead.gate0_status === 'allowed')) {
        cursor.stepId = 'ReservoirCurator';
        const curatorInput = { wave_id: cursor.waveId, leads };
        items = await artifacts.observe({
          step: cursor.stepId, supplied: handoff?.curator_receipt,
          execute: providers.curate && (context => providers.curate(curatorInput, context)),
          verify: packet => verifiedCurator(store, packet, curatorInput, specBaseDir),
          publish: () => mark('seal_wave'),
        });
      }
    }
    const exhausted = header.sources_exhausted && exhaustive;
    store.runInTransaction(() => {
      journal.assertOwner();
      for (const lead of leads) store.upsertRawLead({ ...lead, disposition: lead.gate0_status === 'allowed' ? 'product' : 'context' });
      for (const item of items) {
        // A source can suggest a form. The investigation binds the saleable specification.
        const { form_id, target_spec_version, ...lead } = item;
        store.reservoir.upsertReservoirItem(lead);
      }
      delete outcomes.next_action;
      journal.saveWave(cursor.waveId, exhausted ? 'exhausted' : 'complete', { plans, outcomes, plannerAttempt });
    });
    return { exhausted, queued: items.length };
  } catch (error) {
    store.runInTransaction(() => {
      if (!journal.isOwner()) return;
      if (activeDirection) directions[activeDirection] = 'paused_error';
      journal.saveWave(cursor.waveId, 'paused_error', { plans, outcomes, plannerAttempt });
    });
    throw error;
  }
}
