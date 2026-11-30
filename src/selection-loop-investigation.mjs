import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { readOfferRankReceipt } from './adapters/task-receipt.mjs';
import { reservoirPhysicalIdentity } from './candidate-specification.mjs';
import { prepareLiveBatch } from './live-assembly.mjs';
import { DEFAULT_CODEX_MODEL } from './openai/codex-runner.mjs';
import { applyPeerComparabilityRulings, normalizeComparabilityTargetKey } from './peer-comparability-rulings.mjs';
import { attachCandidateEvidenceReview } from './pipeline.mjs';
import { scoreCandidate } from './scoring.mjs';
import { primaryPricingAsins, readSelectionWorkflowLine } from './selection-evidence.mjs';
import { readHandoff } from './selection-loop-intake.mjs';
import { factorySearchState } from './sourcing-factories.mjs';

function step5Attachments(packets, form, baseDir) {
  const task = (key, packet = packets[key]) => {
    const line = readSelectionWorkflowLine(packet, key, { form, baseDir });
    if (!line) throw new Error('Step 5 缺少当前规格的有效回执：' + key);
    return line.result.output ?? line.result;
  };
  const patents = (packets.patents ?? []).map(packet => task('patent-visual-compare', packet));
  const collision = patents.some(row => row.verdict === 'high_similarity_eliminate' && row.applies_to_target_spec);
  const missing = [];
  const attachments = {
    qualitative_inputs: { evidence: packets.evidence ?? [] },
    patent_visual_comparisons: patents,
  };
  for (const [key, field, target] of [
    ['rights-prescreen', 'rights_prescreen', attachments.qualitative_inputs],
    ['review-judge', 'review_judge', attachments.qualitative_inputs],
    ['return-cause-diagnosis', 'return_cause_diagnosis', attachments],
    ['factory-inquiry-1688', 'factory_inquiry_1688', attachments],
  ]) {
    if (collision && !packets[key]) missing.push(key);
    else target[field] = task(key);
  }
  return { attachments, missing };
}

function afterReview(candidate, receipt, packet, attachmentDigests, { receiptStoreDir, testHooks }) {
  const envelope = receipt.envelope ?? receipt;
  const checked = attachCandidateEvidenceReview(candidate, envelope, packet, {
    receiptStoreDir,
    allowTestDoubleReceipt: testHooks?.allowTestDoubleReceipt === true,
    formSpecSha256: candidate.spec_sha256,
    expectedPacketSubjectId: candidate.id,
    attachmentSha256s: attachmentDigests,
  });
  if (
    !checked?.validated_envelope ||
    checked.stale_spec ||
    checked.reasoning_effort !== 'max' ||
    checked.model !== DEFAULT_CODEX_MODEL
  ) {
    throw new Error('Gate-4 缺少当前证据包和规格的 Astra max 磁盘回执：' + (checked?.reason ?? '模型或规格不符'));
  }
  const subjects = checked.review.subjects;
  const reviewedKeys = new Set(subjects.map(subject => normalizeComparabilityTargetKey(subject.subject_id)));
  for (const asin of primaryPricingAsins(candidate)) {
    if (!reviewedKeys.has(asin)) throw new Error('Gate-4 终审未覆盖当前定价对标 ASIN ' + asin);
  }
  const disputes = subjects.filter(subject => subject.disposition !== 'included');
  const rulings = receipt.rulings ?? [];
  const matchesSubject = (ruling, subject) => {
    const ids = [ruling.subject_id, ruling.peer_asin, ruling.target_variant_asin].filter(id => id != null);
    if (!ids.length) return ruling.scenario_id === subject.subject_id;
    const key = normalizeComparabilityTargetKey(subject.subject_id);
    return ids.every(id => normalizeComparabilityTargetKey(id) === key);
  };
  const unresolved = disputes.filter(
    s => !rulings.some(r => matchesSubject(r, s) && r.status !== 'pending_evidence'),
  );
  // Astra's annotations are advisory. A confirmed ruling is the only way to
  // remove an ASIN from the active interval. An open dispute parks the card.
  for (const r of rulings) {
    const sha = r.spec_sha256 ?? r.form_spec_sha256;
    if (
      r.stale_spec ||
      !subjects.some(s => matchesSubject(r, s)) ||
      (r.candidate_id && r.candidate_id !== candidate.id) ||
      (sha && sha !== candidate.spec_sha256) ||
      (r.spec_version && r.spec_version !== candidate.spec_version)
    )
      throw new Error('Gate-4 ruling and audited specification/subject differ.');
  }
  const formal = [
    ...rulings,
    ...unresolved.map(s => ({
      subject_id: s.subject_id,
      status: 'pending_evidence',
      source: checked.review_id,
      reason: s.reason,
      evidence: s.evidence_ids,
    })),
  ];
  const updated = formal.length
    ? applyPeerComparabilityRulings(candidate, formal, {
        currentSpecSha: candidate.spec_sha256,
        currentSpecVersion: candidate.spec_version,
      })
    : candidate;
  if (unresolved.length || rulings.some(r => r.status === 'pending_evidence'))
    updated.selection_hold = 'pending_evidence';
  return { candidate: updated, reviewId: checked.review_id, receiptSha: checked.receipt_sha256 };
}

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
    spec: {
      candidates: [entry],
      discovery_source_receipts: entry.discovery_source_receipts ?? [],
      raw_receipt_files: entry.raw_receipt_files ?? [],
      as_of_date: context.asOfDate,
    },
  });
}

function inspectEvidence(entry, claim, context) {
  const formId = entry.candidate?.id ?? entry.id ?? entry.form?.form_id;
  if (!formId || (claim.form_id && claim.form_id !== formId) || (entry.form && entry.form.form_id !== formId)) {
    throw new Error('The investigated form must identify the claimed reservoir item.');
  }
  const physical = entry.physical_spec ?? entry.form?.physical_spec;
  if ((!claim.form_id || physical) && reservoirPhysicalIdentity(physical) !== claim.physical_spec_json) {
    throw new Error('实查物理规格与蓄水池记录不符。');
  }
  const links = JSON.parse(claim.merge_provenance_json);
  if (links.some(hit => hit.proposed_form_id && hit.proposed_form_id !== formId)) {
    throw new Error('实查卡与入池线索指定的 form_id 不符。');
  }
  const lookupDay = entry.observed_at ?? entry.as_of_date;
  if (
    String(lookupDay).slice(0, 10) !== context.asOfDate ||
    (entry.quotes_1688 ?? entry.quotes ?? []).some(
      q => String(q.observed_at ?? lookupDay).slice(0, 10) !== context.asOfDate,
    )
  ) {
    throw new Error('待查款需要实查当日的美亚和 1688 报价回执。');
  }
  const prepared = makePrepared(entry, context);
  const form = context.store.getCandidateForm(formId);
  if (links.some(hit => hit.proposed_spec_version != null && hit.proposed_spec_version !== form.spec_version)) {
    throw new Error('实查规格版本与入池线索不符。');
  }
  context.journal.bindForm(claim, form);
  const candidate = prepared.boundBatch.candidates[0];
  const score = scoreCandidate(candidate, context.profile);
  const margins = selectedPeriod(score).diagnostics?.economics?.margin_range;
  const quotes = context.store
    .getQuotesForForm(formId)
    .filter(q => q.spec_version === form.spec_version && q.observed_at?.slice(0, 10) === context.asOfDate);
  const factories = factorySearchState(
    quotes,
    form,
    readOfferRankReceipt(entry, context.specBaseDir),
    context.asOfDate,
  );
  return { entry, prepared, form, candidate, score, margins, factories, quotes };
}

export async function investigate(claim, options, cursor) {
  const { providers, manifest, journal, store, asOfDate, specBaseDir, profile } = options;
  cursor.stepId = 'investigate';
  const records = manifest.investigations ?? {};
  const record = providers.investigate
    ? await providers.investigate(claim, { asOfDate, batchId: journal.batchId })
    : (records[claim.reservoir_id] ?? records[claim.synonym_cluster_key] ?? records[claim.form_id]);
  let observed = inspectEvidence(readHandoff(record, specBaseDir, cursor.stepId), claim, options);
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
    (margins == null || margins[0] >= floor) &&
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
    sourced &&
    !candidate.selection_hold &&
    margins?.[0] >= floor &&
    !['excluded', 'deferred'].includes(score.queue)
  ) {
    cursor.stepId = 'Step5';
    const packets = readHandoff(
      providers.step5
        ? await providers.step5({ claim, form, candidate, score })
        : (entry.step5_receipts ?? manifest.step5_receipts?.[formId]),
      specBaseDir,
      cursor.stepId,
    );
    const { attachments: deep, missing } = step5Attachments(packets, form, specBaseDir);
    deep.qualitative_inputs = {
      spec_verification: candidate.judgments?.existing_solution_fit,
      ...entry.qualitative_inputs,
      ...deep.qualitative_inputs,
    };
    prepared = makePrepared({ ...entry, ...deep }, options);
    candidate = prepared.boundBatch.candidates[0];
    score = scoreCandidate(candidate, profile);
    if (missing.length && score.effective_disposition !== 'hard_excluded') {
      throw new Error('Step 5 缺少当前规格的有效回执：' + missing.join('、'));
    }
  }
  if (score.qualification?.counts_toward_target === true) {
    if (!sourced || !candidate.sp_api_calibration?.finalist_calibration_complete)
      throw new Error('Finalist lacks a current complete factory or SP-API calibration.');
    cursor.stepId = 'Gate4';
    const packet = readHandoff(
      providers.review
        ? await providers.review({ claim, form, candidate, score })
        : (manifest.reviews?.[formId] ?? entry.evidence_review_file ?? entry.evidence_review),
      specBaseDir,
      cursor.stepId,
    );
    const fromCurrentReview = providers.review ? (packet.packet_file ?? packet.packet) : null;
    const currentPacket = readHandoff(
      entry.evidence_review_packet_file ??
        entry.evidence_review_packet ??
        manifest.review_packets?.[formId] ??
        fromCurrentReview,
      specBaseDir,
      'Gate-4 当前证据包',
    );
    const attachments = prepared.attachmentShasByCandidateId?.get(formId) ?? [];
    if (attachments.length !== (entry.evidence_review_attachment_files ?? []).length) {
      throw new Error('Gate-4 当前证据包中仍有未核实的附图。');
    }
    review = afterReview(candidate, packet, currentPacket, attachments, options);
    candidate = review.candidate;
    prepared.boundBatch.candidates[0] = candidate;
    score = scoreCandidate(candidate, profile);
    journal.step(claim, 'Gate4', 'complete', { ref: review.reviewId, sha256: review.receiptSha });
  }
  return { claim, form, prepared, score, review, gate: JSON.parse(form.gate1b_result_json ?? 'null') };
}
