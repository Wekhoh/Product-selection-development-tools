import { resolve } from 'node:path';
import { DEFAULT_CODEX_MODEL } from './openai/codex-runner.mjs';
import { applyPeerComparabilityRulings, normalizeComparabilityTargetKey, primaryPricingAsins } from './peer-comparability-rulings.mjs';
import { attachCandidateEvidenceReview, runOptionalFactoryInquiryChecklist } from './pipeline.mjs';
import { gate4SubjectAction } from './business-thresholds.mjs';
import { readSelectionWorkflowLine } from './selection-evidence.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';

const STEP5_FIELDS = {
  'rights-prescreen': 'rights_prescreen',
  'review-judge': 'review_judge',
  'return-cause-diagnosis': 'return_cause_diagnosis',
  'factory-inquiry-1688': 'factory_inquiry_1688',
};

export function readCardStep5Receipts(packets, form, baseDir, { store, receiptLedger = store } = {}) {
  const facts = new Map();
  const records = [];
  const read = (task, packet, sourceDir, stored = null) => {
    const line = readSelectionWorkflowLine(packet, task, { form, baseDir: sourceDir ?? baseDir, receiptLedger });
    const inputSha = line && sha256Hex(canonicalJson(line.input));
    if (!line || (stored && (line.receipt_sha256 !== stored.receipt_sha256 || inputSha !== stored.input_sha256))) {
      throw new Error('Step 5 缺少当前规格的有效回执：' + task);
    }
    const output = line.result.output ?? line.result;
    const subjectId = task === 'patent-visual-compare' ? output.patent_id + ':' + inputSha : form.form_id;
    facts.set(task + ':' + subjectId, { task, output, sha: line.receipt_sha256 });
    if (!stored) {
      records.push({ task, subject_id: subjectId, input_sha256: inputSha, receipt_sha256: line.receipt_sha256, packet,
        source_dir: Object.keys(packet).some(key => key.endsWith('_file')) ? resolve(sourceDir) : null });
    }
  };
  for (const task of Object.keys(STEP5_FIELDS)) {
    if (packets?.[task]) read(task, packets[task], baseDir);
  }
  for (const packet of packets?.patents ?? []) read('patent-visual-compare', packet, baseDir);
  for (const stored of store?.getCardWorkflowReceipts(form) ?? []) {
    if (!facts.has(stored.task + ':' + stored.subject_id)) read(stored.task, stored.packet, stored.source_dir, stored);
  }
  if (records.length && store) store.recordCardWorkflowReceipts(form, records);
  const entries = [...facts.keys()].sort().map(key => facts.get(key));
  const attachments = {
    qualitative_inputs: { evidence: entries.map(fact => fact.sha) },
    patent_visual_comparisons: entries.filter(fact => fact.task === 'patent-visual-compare').map(fact => fact.output),
  };
  for (const { task, output } of entries) {
    if (task === 'patent-visual-compare') continue;
    const target = ['rights-prescreen', 'review-judge'].includes(task) ? attachments.qualitative_inputs : attachments;
    target[STEP5_FIELDS[task]] = output;
  }
  const missing = Object.keys(STEP5_FIELDS).filter(task => !facts.has(task + ':' + form.form_id));
  return { attachments, missing };
}

export async function dispatchMissingCardStep5({ form, candidate, score, claim, entry, step5, inquiryHook }) {
  const { missing_tasks: missing, owner_requested: onDemand } = candidate.step5_research;
  if (!missing.length || ['excluded', 'deferred'].includes(score.queue)) return null;
  if (step5) return step5({ claim, form, candidate, score, missing_tasks: missing, allow_on_demand_pending: onDemand });
  if (!onDemand || !missing.includes('factory-inquiry-1688') || inquiryHook?.enabled !== true) return null;
  const input = { ...entry.factory_inquiry_input, form_id: form.form_id, spec_version: form.spec_version,
    spec_sha256: form.spec_sha256, product_label: form.label, target_spec: form.buyer_task,
    qualification: score.qualification, queue: score.queue, effective_disposition: score.effective_disposition,
    screening: score.screening, sample_check_items: score.sample_check_items ?? [],
    packaging_redesign_shortlist: score.packaging_redesign_shortlist,
    return_cause_diagnosis: candidate.return_cause_diagnosis, allow_on_demand_pending: true };
  const received = await runOptionalFactoryInquiryChecklist(input, inquiryHook);
  if (received.status !== 'ready') {
    candidate.step5_research.execution_status = received.execution_status;
    candidate.step5_research.reason = received.reason;
    return null;
  }
  return { 'factory-inquiry-1688': { input, options: inquiryHook.requestOptions, account_scope: received.account_scope,
    receipt: received, receipt_sha256: sha256Hex(canonicalJson(received)) } };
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
        status: subject.disposition === 'excluded' ? 'confirmed_excluded' : 'pending_evidence',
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
