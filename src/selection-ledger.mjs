import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactRawEmails } from './contracts.mjs';
import { resolveChannelMeta } from './discovery-channels.mjs';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { targetGoodsCnyFor30Pct } from './economics.mjs';
import { isUsableActivePricingScenario } from './scoring.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';

const stepNames = {
  reference_price: '同款价格核验',
  margin: '1688 核价',
  strong_date_dependency: '发现初筛',
  specific_form_rights: '权利预查',
  public_compliance_or_category_ban: '合规核验',
};

function poolBalance(store) {
  const calibration = store._tableColumns('calibration_tracking');
  return {
    remaining: store._tableColumns('reservoir_items').has('status')
      ? store.db.prepare("SELECT COUNT(*) AS n FROM reservoir_items WHERE status='queued'").get().n
      : null,
    deep_research:
      calibration.has('owner_decision_source') && calibration.has('owner_decision')
        ? store.reservoir.listDeepResearchFolder().length
        : null,
  };
}

function waveEvidence(store, batchId, formIds) {
  const columns = store._tableColumns('discovery_waves');
  if (batchId && columns.has('batch_id') && columns.has('channel_outcomes_json')) {
    const rows = store.db
      .prepare('SELECT wave_id, channel_outcomes_json FROM discovery_waves WHERE batch_id=? ORDER BY rowid')
      .all(batchId);
    if (rows.length)
      return rows.map(row => ({ wave_id: row.wave_id, ...JSON.parse(row.channel_outcomes_json ?? '{}') }));
  }
  if (
    !store._tableColumns('raw_leads').has('source_channel') ||
    !store._tableColumns('lead_form_links').has('link_role')
  )
    return [];
  const rows = store.db
    .prepare(`SELECT DISTINCT l.source_channel FROM raw_leads l JOIN lead_form_links j ON j.lead_id = l.lead_id
    WHERE j.link_role='primary_discovery' AND j.form_id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(formIds));
  const directions = Object.fromEntries([1, 2, 3, 4, 5].map(direction => [direction, 'not_scheduled']));
  for (const row of rows) {
    const channel = resolveChannelMeta(row.source_channel);
    if (channel.direction && channel.active !== false) directions[channel.direction] = 'has_leads';
  }
  return [{ directions }];
}

export function procurementCapScenarios(primary) {
  const economics = primary?.diagnostics?.economics;
  const active = (economics?.scenarios ?? []).filter(s =>
    s && s.excluded_from_active_pricing !== true && s.comparability_linkage?.status !== 'confirmed_excluded');
  if (!economics?.margin_range && active.some(s => s.comparability_linkage?.status === 'pending_evidence')) return [];
  const supported = active.filter(isUsableActivePricingScenario);
  if (supported.length) return supported;
  const reference = primary?.screening?.conditions?.find(c => c.id === 'reference_price' && c.status === 'pass');
  const highestPrice = reference?.effective_price_range?.[1] ?? reference?.input?.value;
  return active.filter(({ input }) => {
    const { calculation, cost_ledger, coherent } = input ?? {};
    if (!calculation || coherent === false || [true, 'true'].includes(cost_ledger?.sensitivity_only)) return false;
    return !(Number.isFinite(highestPrice) && calculation.price_usd > highestPrice + 1e-6);
  });
}

export function scratchRecord({ score, form, review, gate }) {
  const periods = score.operating_periods ?? [];
  const primary =
    periods.find(
      period => period.id === (score.qualification?.primary_period_id ?? score.qualification?.display_period_id),
    ) ??
    periods[0] ??
    score;
  const failed = primary.screening?.conditions?.filter(c => ['fail', 'defer'].includes(c.status)) ?? [];
  const reasons = failed.length ? failed.map(c => c.reason).filter(Boolean) : (score.qualification?.reasons ?? []);
  const economics = primary.diagnostics?.economics;
  const marginFailed = failed.some(c => c.id === 'margin' && c.status === 'fail') ||
    gate?.margin_interval_verdict === 'all_below_30pct' || Number.isFinite(gate?.target_goods_cny_for_30pct);
  let targetRange = null;
  if (marginFailed) {
    const caps = procurementCapScenarios(primary)
      .map(({ input }) => targetGoodsCnyFor30Pct(input.calculation, input.cost_ledger));
    const signedCap = gate?.target_goods_cny_for_30pct ?? economics?.target_goods_cny_for_30pct;
    if (caps.length && caps.every(Number.isFinite)) targetRange = [Math.min(...caps), Math.max(...caps)];
    else if (!caps.length && Number.isFinite(signedCap)) targetRange = [signedCap, signedCap];
  }
  return {
    form_id: form.form_id,
    label: score.label ?? form.form_id,
    step: review ? 'Gate 4' : (stepNames[failed[0]?.id] ?? '筛查'),
    reasons,
    reason: reasons.join('，') || null,
    margin_failed: marginFailed,
    target_goods_cny_for_30pct: targetRange?.[0] ?? null,
    target_goods_cny_range_for_30pct: targetRange,
  };
}

function decisions(records, waves, rescued) {
  const dispositions = {
    full_annual_qualifying: 0,
    seasonal_off_peak_qualifying: 0,
    crossing_30pct_interval: 0,
    private_mold_reserved: 0,
    pending_evidence: 0,
    packaging_redesign_shortlist: rescued.size,
    deferred: 0,
    hard_excluded: 0,
  };
  const scratched = new Map();
  let hardExcludedCount = 0;
  let gate0SkippedCount = 0;
  for (const record of records) {
    const bucket = record.score.effective_disposition ?? record.score.qualification?.mode ?? 'pending_evidence';
    if (rescued.has(record.form.form_id) || bucket === 'packaging_redesign_shortlist') continue;
    if (bucket === 'hard_excluded' || bucket === 'deferred') {
      if (bucket === 'deferred') dispositions.deferred++;
      else if (!scratched.has(record.form.form_id)) hardExcludedCount++;
      scratched.set(record.form.form_id, scratchRecord(record));
    } else {
      dispositions[bucket] = (dispositions[bucket] ?? 0) + 1;
    }
  }
  for (const wave of waves) {
    for (const lead of wave.gate0_skipped ?? []) {
      const key = lead.form_id ?? lead.lead_id;
      if (!key || scratched.has(key) || rescued.has(key)) continue;
      gate0SkippedCount++;
      scratched.set(key, { lead_id: lead.lead_id, label: lead.label, step: 'Gate 0', reason: lead.reason });
    }
  }
  dispositions.hard_excluded = hardExcludedCount;
  if (gate0SkippedCount > 0) dispositions.gate0_channel_skipped = gate0SkippedCount;
  return { dispositions, scratched: [...scratched.values()] };
}

export function sameRevision(a, b) {
  const hashA = a?.form_spec_sha256 ?? a?.spec_sha256;
  const hashB = b?.form_spec_sha256 ?? b?.spec_sha256;
  return (
    (a?.spec_version == null || b?.spec_version == null || a.spec_version === b.spec_version) &&
    (!hashA || !hashB || hashA === hashB)
  );
}

export function packagingRescues(cards, originals, snapshots, saved) {
  const states = new Map(snapshots.map(s => [s.candidateId, s]));
  const owners = new Map();
  const attached = [];
  for (const card of cards) {
    if (!card?.candidate_id) continue;
    const original = originals.get(card.candidate_id);
    const snapshot = states.get(card.candidate_id);
    const owner = { card, original, snapshot };
    owners.set(card.candidate_id, owner);
    if (snapshot?.formId) owners.set(snapshot.formId, owner);
    if (card.packaging_redesign_shortlist) {
      attached.push({
        ...card.packaging_redesign_shortlist,
        form_id: snapshot?.formId ?? card.candidate_id,
        label: card.label,
      });
    }
  }
  const rescued = new Map();
  for (const row of [...attached, ...saved]) {
    if (
      row?.eligible !== true ||
      row.specific_rights_conflict ||
      row.rights_conflict ||
      row.specific_rights_conflict_proven ||
      row.needs_another_before_cost_kill ||
      (row.margin_interval_verdict && row.margin_interval_verdict !== 'all_below_30pct')
    )
      continue;
    const price = row.price_usd ?? row.effective_price_usd;
    const originalMargin = row.original_margin ?? row.current_margin;
    const improvedMargin = row.redesigned_margin ?? row.trimmed_margin;
    if (
      !Number.isFinite(row.overshoot_mm) ||
      row.overshoot_mm <= 0 ||
      row.overshoot_mm > BUSINESS_THRESHOLDS.borderline_package_rescue_max_mm ||
      !Number.isFinite(improvedMargin) ||
      improvedMargin < BUSINESS_THRESHOLDS.pre_ad_margin_floor ||
      (Number.isFinite(originalMargin) && originalMargin >= BUSINESS_THRESHOLDS.pre_ad_margin_floor) ||
      (Number.isFinite(price) && price < BUSINESS_THRESHOLDS.minimum_reference_price_usd)
    )
      continue;

    const id = row.form_id ?? row.candidate_id ?? row.id;
    const owner = owners.get(id);
    if (owner) {
      const modern = owner.card.effective_disposition === 'packaging_redesign_shortlist';
      const historical =
        owner.card.effective_disposition === 'hard_excluded' ||
        (!owner.card.effective_disposition && owner.card.queue === 'excluded');
      const needsFactory = owner.original?.selection_checks?.needs_another_before_cost_kill;
      if (
        (!modern && !historical) ||
        !owner.snapshot?.marginOnlyRejection ||
        needsFactory === true ||
        (modern && needsFactory !== false) ||
        !sameRevision(row, owner.original) ||
        owner.original?.judgments?.specific_design_rights?.proven_conflict
      )
        continue;
    }
    const key = owner?.snapshot?.formId ?? id ?? row.label;
    if (!rescued.has(key))
      rescued.set(key, {
        ...row,
        form_id: key,
        redesigned_margin: improvedMargin,
        ...(owner?.original?.spec_version != null ? { spec_version: owner.original.spec_version } : {}),
      });
  }
  return [...rescued.values()].sort(
    (a, b) =>
      a.overshoot_mm - b.overshoot_mm ||
      b.redesigned_margin - a.redesigned_margin ||
      String(a.form_id).localeCompare(String(b.form_id), 'en'),
  );
}

function matchedPackageRows(result, batch, stored, batchId) {
  const inputs = new Map(batch.candidates.map(candidate => [candidate.id, candidate]));
  const snapshots = result.candidates.map(card => {
    const target =
      card.queue === 'seasonal_review'
        ? (card.operating_periods?.find(period => period.id === card.qualification?.display_period_id) ??
          card.operating_periods?.[0] ??
          card)
        : card;
    const failed =
      target.screening?.conditions?.filter(condition => ['fail', 'defer'].includes(condition.status)) ?? [];
    return {
      candidateId: card.candidate_id,
      formId: inputs.get(card.candidate_id)?.discovery?.form_id ?? card.candidate_id,
      marginOnlyRejection:
        failed.some(condition => condition.id === 'margin' && condition.status === 'fail') &&
        failed.every(condition => condition.id === 'margin'),
    };
  });
  const batchIds = new Set(snapshots.flatMap(row => [row.candidateId, row.formId]));
  const inBatch = row => batchIds.has(row.form_id ?? row.candidate_id ?? row.id);
  const saved = (result.packaging_redesign_shortlist ?? []).filter(inBatch);
  for (const row of stored ?? []) {
    if (inBatch(row)) saved.push(row);
    else if (!batchId) saved.push({ ...row, historical_only: true });
  }
  const eligible = packagingRescues(result.candidates, inputs, snapshots, saved);
  if (eligible.length) result.packaging_redesign_shortlist = eligible;
  else delete result.packaging_redesign_shortlist;
  return new Set(eligible.filter(inBatch).map(row => row.form_id));
}

function savedDelivery(store, batchId, result) {
  if (!batchId || !store._tableColumns('selection_runs').has('delivery_json')) return null;
  const row = store.db.prepare('SELECT delivery_json, report_dir FROM selection_runs WHERE batch_id=?').get(batchId);
  if (!row?.delivery_json) return null;
  const saved = JSON.parse(row.delivery_json);
  // A known batch name alone cannot bind yesterday's ledger to revised scores.
  let bytes;
  try {
    bytes = readFileSync(join(row.report_dir, 'result.json'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (sha256Hex(bytes) !== saved.outputs?.['result.json']) return null;
  const { selection_ledger: ledger, ...original } = JSON.parse(bytes);
  return ledger && canonicalJson(original) === canonicalJson(redactRawEmails(result)) ? ledger : null;
}

export function attachAssemblyLedger(
  result,
  { store, batch, batchId = batch.batch_id, selectionLedger, storedPackagingShortlist, storedNotesByFormId },
) {
  const byId = new Map(batch.candidates.map(input => [input.id, input]));
  for (const card of result.candidates) {
    const input = byId.get(card.candidate_id);
    const notes = storedNotesByFormId?.get(card.candidate_id);
    if (notes?.length) card.review_notes = notes;
    for (const key of ['return_cause_diagnosis', 'factory_inquiry_1688']) {
      if (input?.[key] && !card[key]) card[key] = input[key];
    }
    if (input?.patent_visual_comparisons?.length && !card.patent_visual_comparisons)
      card.patent_visual_comparisons = input.patent_visual_comparisons;
  }
  const rescued = matchedPackageRows(result, batch, storedPackagingShortlist, batchId);
  const explicit = selectionLedger ?? batch.selection_ledger ?? savedDelivery(store, batchId, result);
  if (explicit) {
    result.selection_ledger = explicit;
    return byId;
  }
  const records = result.candidates.map(score => {
    const input = byId.get(score.candidate_id);
    return { score, form: { form_id: input?.discovery?.form_id ?? score.candidate_id } };
  });
  const waves = waveEvidence(
    store,
    batchId,
    records.map(record => record.form.form_id),
  );
  result.selection_ledger = {
    mode: 'assembly',
    delivered: result.summary.qualifying,
    inspected: records.length,
    ...poolBalance(store),
    ...decisions(records, waves, rescued),
    waves,
  };
  return byId;
}

export function buildRunLedger(journal, processed, target) {
  const records = processed.filter(row => !row.duplicate);
  const waves = journal.waves().map(row => ({ wave_id: row.wave_id, ...JSON.parse(row.channel_outcomes_json) }));
  const waveIds = new Set(waves.map(wave => wave.wave_id));
  const passed = records.filter(row => row.score.qualification.counts_toward_target);
  const fresh = passed.filter(row => {
    const first = JSON.parse(row.claim?.merge_provenance_json ?? '[]')[0];
    return Boolean(first?.wave_id && waveIds.has(first.wave_id));
  }).length;
  const rescued = new Set(
    records
      .filter(row => row.score.effective_disposition === 'packaging_redesign_shortlist')
      .map(row => row.form.form_id),
  );
  const waiting = journal.store.db.prepare(`SELECT r.reservoir_id,r.form_id,r.scratch_reason_code AS wait_reason,c.next_action
    FROM reservoir_items r JOIN selection_run_cards c ON c.reservoir_id=r.reservoir_id AND c.batch_id=r.claim_batch_id
    WHERE r.claim_batch_id=? AND r.status='parked_pending_pool' AND r.scratch_reason_code GLOB 'wait_*'
    ORDER BY r.claim_sequence`).all(journal.batchId ?? null);
  return {
    target,
    delivered: passed.length,
    new_delivered: fresh,
    stock_delivered: passed.length - fresh,
    inspected: records.length,
    waiting_cards: waiting,
    ...poolBalance(journal.store),
    ...decisions(records, waves, rescued),
    waves,
  };
}
