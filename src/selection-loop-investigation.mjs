import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { readOfferRankReceipt } from './adapters/task-receipt.mjs';
import { reservoirPhysicalIdentity } from './candidate-specification.mjs';
import { prepareLiveBatch } from './live-assembly.mjs';
import { scoreCandidate } from './scoring.mjs';
import { applyCardReview, dispatchMissingCardStep5 } from './selection-review.mjs';
import { readHandoff } from './selection-loop-intake.mjs';
import { factorySearchState } from './sourcing-factories.mjs';

function selectedPeriod(score) {
  return (
    score.operating_periods?.find(
      p => p.id === (score.qualification?.primary_period_id ?? score.qualification?.display_period_id),
    ) ?? score
  );
}

function makePrepared(entry, context) {
  return prepareLiveBatch({
    ...context,
    deferReview: true,
    spec: {
      candidates: [entry],
      discovery_source_receipts: entry.discovery_source_receipts ?? [],
      raw_receipt_files: entry.raw_receipt_files ?? [],
      reviews: context.manifest.reviews,
      review_packets: context.manifest.review_packets,
      as_of_date: context.asOfDate,
      batch_started_at: context.journal.startedAt,
      batch_completed_at: context.journal.completedAt ?? context.store._now(),
    },
  });
}

function inspectEvidence(entry, claim, context) {
  const formId = entry.candidate?.id ?? entry.id ?? entry.form?.form_id;
  if (!formId || (claim.form_id && claim.form_id !== formId) || (entry.form && entry.form.form_id !== formId)) {
    throw new Error('The investigated form must identify the claimed reservoir item.');
  }
  const physical = entry.physical_spec ?? entry.form?.physical_spec;
  if (claim.physical_spec_json !== '{}' && (!claim.form_id || physical) &&
      reservoirPhysicalIdentity(physical) !== claim.physical_spec_json) {
    throw new Error('实查物理规格与蓄水池记录不符。');
  }
  const links = JSON.parse(claim.merge_provenance_json);
  if (links.some(hit => hit.proposed_form_id && hit.proposed_form_id !== formId)) {
    throw new Error('实查卡与入池线索指定的 form_id 不符。');
  }
  const window = context.journal.observationWindow();
  const cardDay = window.cardAsOfDate(entry, context.asOfDate);
  const existingStep5 = entry.step5_receipts ?? context.manifest.step5_receipts?.[formId];
  const prepared = makePrepared({ ...entry, step5_receipts: existingStep5 }, { ...context, asOfDate: cardDay });
  const form = context.store.getCandidateForm(formId);
  if (links.some(hit => hit.proposed_spec_version != null && hit.proposed_spec_version !== form.spec_version)) {
    throw new Error('实查规格版本与入池线索不符。');
  }
  context.journal.bindForm(claim, form, cardDay);
  const candidate = prepared.boundBatch.candidates[0];
  candidate.card_as_of_date = cardDay;
  const score = scoreCandidate(candidate, context.profile);
  const margins = selectedPeriod(score).diagnostics?.economics?.margin_range;
  const quotes = context.store
    .getQuotesForForm(formId)
    .filter(q => q.spec_version === form.spec_version && window.containsObservation(q.observed_at, cardDay));
  const factories = factorySearchState(
    quotes,
    form,
    readOfferRankReceipt(entry, context.specBaseDir),
    cardDay,
  );
  return { entry, prepared, form, candidate, score, margins, factories, quotes };
}

export async function investigate(claim, options, cursor) {
  const { providers, manifest, journal, store, asOfDate, specBaseDir, profile } = options;
  cursor.stepId = 'investigate';
  const records = manifest.investigations ?? {};
  const record = providers.investigate
    ? await providers.investigate(claim, { asOfDate, batchId: journal.batchId })
    : (records[claim.reservoir_id] ?? records[claim.form_id] ?? records[claim.synonym_cluster_key] ??
      records[claim.origin_reservoir_id] ?? (claim.origin_reservoir_id &&
        records[store.db.prepare('SELECT synonym_cluster_key FROM reservoir_items WHERE reservoir_id=?').get(claim.origin_reservoir_id)?.synonym_cluster_key]));
  const handoff = readHandoff(record, specBaseDir, cursor.stepId);
  const specs = Array.isArray(handoff) ? handoff : handoff.specifications;
  const inspectedClaim = { ...claim };
  let observed = store.runInTransaction(() => {
    const window = journal.observationWindow();
    const selected = specs ? store.reservoir.expandInvestigatedLead(inspectedClaim,
      specs.map(entry => ({ ...entry, card_as_of_date: window.cardAsOfDate(entry, asOfDate) }))) : handoff;
    return inspectEvidence(selected, inspectedClaim, options);
  });
  Object.assign(claim, inspectedClaim);
  const { form } = observed,
    formId = form.form_id;
  for (const hit of JSON.parse(claim.merge_provenance_json)) {
    if (store.db.prepare('SELECT 1 FROM raw_leads WHERE lead_id=?').get(hit.lead_id)) {
      store.linkLeadToForm({ lead_id: hit.lead_id, form_id: formId, link_role: 'primary_discovery' });
    }
  }
  const otherCopy = journal
    .claims()
    .some(
      other =>
        other.claim_sequence < claim.claim_sequence &&
        other.form_id === formId &&
        other.target_spec_version === form.spec_version,
    );
  const owner = store.getCalibrationTrackingForForm(formId, form.spec_version);
  const protectedDecision = ['keep', 'sample_check'].includes(owner?.owner_decision) ||
    owner?.owner_decision_source === 'script_demo_excluded';
  const alreadyDecided = owner?.owner_decision_source === 'owner_confirmed' || store.db
    .prepare("SELECT 1 FROM candidate_presentations WHERE form_id=? AND spec_version=? AND delivery_kind='report_verified'")
    .get(formId, form.spec_version);
  if (otherCopy || protectedDecision || (claim.recheck_requested !== 1 && alreadyDecided))
    return { claim, form, duplicate: true };

  const floor = BUSINESS_THRESHOLDS.pre_ad_margin_floor;
  const followups = [...(observed.entry.followup_factories ?? manifest.followup_factories?.[formId] ?? [])];
  while (
    observed.margins?.[0] < floor &&
    observed.factories.needs_another_before_cost_kill &&
    !selectedPeriod(observed.score).screening?.conditions?.some(
      c => c.id !== 'margin' && ['fail', 'defer'].includes(c.status),
    )
  ) {
    cursor.stepId = 'next_complete_factory';
    const addition = providers.nextFactory
      ? await providers.nextFactory({ claim, form, entry: observed.entry, factories: observed.factories })
      : followups.shift();
    if (!addition) throw new Error('首家未稳过 30%，等待下一家齐套源头厂或已核实的孤品穷尽回执。');
    const updated = inspectEvidence(readHandoff(addition, specBaseDir, cursor.stepId), claim, options);
    if (updated.factories.needs_another_before_cost_kill && updated.quotes.length <= observed.quotes.length) {
      throw new Error('下一家工厂回执缺少新的有效报价或已核实的穷尽证据。');
    }
    observed = updated;
  }
  let { entry, prepared, candidate, score, margins, factories } = observed;
  const checks = candidate.selection_checks ?? {};
  const sourced = factories.checked_factory_quotes_count > 0;
  const needsCalibration =
    checks.main_entry &&
    checks.pagination &&
    checks.visual_peers &&
    checks.price_band &&
    margins != null && margins[0] >= floor &&
    sourced &&
    !['excluded', 'deferred'].includes(score.queue) &&
    !candidate.sp_api_calibration?.finalist_calibration_complete;
  if (needsCalibration) {
    cursor.stepId = 'sp_api_finalist';
    throw Object.assign(new Error('终审缺同款只读 SP-API 包规、费率或可售限制回执。'), {
      code: 'SP_API_UNAVAILABLE_PAUSED',
      surface_id: 'sp_api',
    });
  }
  let review = null;
  if (
    sourced && candidate.step5_research.missing_tasks.length &&
    !candidate.selection_hold &&
    margins?.[0] >= floor &&
    !['excluded', 'deferred'].includes(score.queue)
  ) {
    cursor.stepId = 'Step5';
    const packets = readHandoff(
      await dispatchMissingCardStep5({ claim, form, candidate, score, entry, step5: providers.step5 }),
      specBaseDir,
      cursor.stepId,
    );
    prepared = makePrepared({ ...entry, step5_receipts: packets }, { ...options, asOfDate: candidate.card_as_of_date });
    candidate = prepared.boundBatch.candidates[0];
    candidate.card_as_of_date = claim.card_as_of_date;
    score = scoreCandidate(candidate, profile);
    if (candidate.step5_research.missing_tasks.length && score.queue !== 'excluded') {
      throw new Error('Step 5 缺少回执：' + candidate.step5_research.missing_tasks.join('、'));
    }
  }
  const finalReview = candidate.evidence_review;
  if (finalReview?.validated_envelope && !['excluded', 'deferred'].includes(score.queue)) {
    review = { candidate, reviewId: finalReview.review_id, receiptSha: finalReview.receipt_sha256 };
  }
  if (score.qualification?.counts_toward_target === true && !review) {
    if (!sourced || !candidate.sp_api_calibration?.finalist_calibration_complete)
      throw new Error('Finalist lacks a current complete factory or SP-API calibration.');
    cursor.stepId = 'Gate4';
    const packet = readHandoff(
      providers.review
        ? await providers.review({ claim, form, candidate, score })
        : (entry.gate4_receipt ?? manifest.reviews?.[formId]),
      specBaseDir,
      cursor.stepId,
    );
    const fromCurrentReview = providers.review ? (packet.packet_file ?? packet.packet) : null;
    const currentPacket = readHandoff(
      entry.evidence_review_packet ??
        manifest.review_packets?.[formId] ??
        entry.evidence_review_packet_file ??
        fromCurrentReview,
      specBaseDir,
      'Gate-4 当前证据包',
    );
    const attachments = prepared.attachmentShasByCandidateId?.get(formId) ?? [];
    if (attachments.length !== (entry.evidence_review_attachment_files ?? []).length) {
      throw new Error('Gate-4 当前证据包中仍有未核实的附图。');
    }
    review = applyCardReview(candidate, packet, currentPacket, attachments, options);
    candidate = review.candidate;
    prepared.boundBatch.candidates[0] = candidate;
    score = scoreCandidate(candidate, profile);
  }
  if (review) journal.step(claim, 'Gate4', 'complete', { ref: review.reviewId, sha256: review.receiptSha });
  return { claim, form, prepared, score, review, gate: JSON.parse(form.gate1b_result_json ?? 'null') };
}
