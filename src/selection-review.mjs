import { DEFAULT_CODEX_MODEL } from './openai/codex-runner.mjs';
import { applyPeerComparabilityRulings, normalizeComparabilityTargetKey, primaryPricingAsins } from './peer-comparability-rulings.mjs';
import { attachCandidateEvidenceReview } from './pipeline.mjs';
import { gate4SubjectAction } from './business-thresholds.mjs';
import { readSelectionWorkflowLine } from './selection-evidence.mjs';

export function readCardStep5Receipts(packets, form, baseDir) {
  const evidence = [];
  const task = (key, packet = packets[key]) => {
    const line = readSelectionWorkflowLine(packet, key, { form, baseDir });
    if (!line) throw new Error('Step 5 缺少当前规格的有效回执：' + key);
    evidence.push(line.receipt_sha256);
    return line.result.output ?? line.result;
  };
  const patents = (packets.patents ?? []).map(packet => task('patent-visual-compare', packet));
  const collision = patents.some(row => row.verdict === 'high_similarity_eliminate' && row.applies_to_target_spec);
  const missing = [];
  const attachments = {
    qualitative_inputs: { evidence },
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

export function applyCardReview(candidate, receipt, packet, attachmentDigests, { receiptStoreDir, testHooks, allowTestDoubleReceipt = false } = {}) {
  const envelope = receipt.envelope ?? receipt;
  const checked = attachCandidateEvidenceReview(candidate, envelope, packet, {
    receiptStoreDir,
    allowTestDoubleReceipt: allowTestDoubleReceipt || testHooks?.allowTestDoubleReceipt === true,
    formSpecSha256: candidate.spec_sha256,
    expectedPacketSubjectId: candidate.id,
    attachmentSha256s: attachmentDigests,
  });
  const effectiveModel = checked?.effective_model ?? checked?.model;
  if (
    !checked?.validated_envelope ||
    checked.stale_spec ||
    checked.reasoning_effort !== 'max' ||
    effectiveModel !== DEFAULT_CODEX_MODEL
  ) {
    throw new Error('Gate-4 缺少当前证据包和规格的 Astra max 磁盘回执：' + (checked?.reason ?? '模型或规格不符'));
  }
  const subjects = checked.review.subjects;
  const reviewedKeys = new Set(subjects.map(subject => normalizeComparabilityTargetKey(subject.subject_id)));
  for (const asin of primaryPricingAsins(candidate)) {
    if (!reviewedKeys.has(asin)) throw new Error('Gate-4 终审未覆盖当前定价对标 ASIN ' + asin);
  }
  const findings = subjects.filter(subject => gate4SubjectAction(subject) === 'recompute');
  const updated = findings.length
    ? applyPeerComparabilityRulings(candidate, findings.map(subject => ({
        subject_id: subject.subject_id,
        status: 'pending_evidence',
        source: checked.review_id,
        reason: subject.reason,
        evidence: subject.evidence_ids,
      })), { currentSpecSha: candidate.spec_sha256, currentSpecVersion: candidate.spec_version })
    : candidate;
  if (findings.length) updated.selection_hold = 'pending_evidence';
  updated.gate4_sample_confirmation_items = subjects
    .filter(subject => gate4SubjectAction(subject) === 'sample_confirmation')
    .map(subject => ({ subject_id: subject.subject_id, reason: subject.reason, evidence: subject.evidence_ids }));
  return { candidate: updated, reviewId: checked.review_id, receiptSha: checked.receipt_sha256 };
}
