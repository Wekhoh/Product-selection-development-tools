import { resolve } from 'node:path';
import { DEFAULT_CODEX_MODEL, runCodexEvidenceReview } from './openai/codex-runner.mjs';
import { readFileSync } from 'node:fs';
import { designPatentIds, designPatentScope } from './design-patent-scope.mjs';
import { buildCardReviewPacket, cardEconomicsSha256 } from './card-review-packet.mjs';
import { bindPatentDrawingManifest, fetchPublicUsDesignPatentDrawings } from './openai/patent-visual-compare.mjs';
import { resolveFactoryInquiryEligibility } from './openai/stage5-return-inquiry.mjs';
import { executeProviderLookup } from './provider-lookups.mjs';
import { applyPeerComparabilityRulings, normalizeComparabilityTargetKey, primaryPricingAsins } from './peer-comparability-rulings.mjs';
import { attachCandidateEvidenceReview, runOptionalFactoryInquiryChecklist, runOptionalTerraWorkflowTask } from './pipeline.mjs';
import { gate4SubjectAction } from './business-thresholds.mjs';
import { readSelectionWorkflowLine } from './selection-evidence.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';

const STEP5_FIELDS = {
  'review-judge': 'review_judge',
  'review-judge:supported_opportunity': 'supported_opportunity',
  'review-judge:purchase_entry_match': 'purchase_entry_match',
  'return-cause-diagnosis': 'return_cause_diagnosis',
  'rights-prescreen': 'rights_prescreen',
  'factory-inquiry-1688': 'factory_inquiry_1688',
};

export function readCardStep5Receipts(packets, form, baseDir, {
  store, receiptLedger = store, publicDesignPatents, sources, currentScore = null,
} = {}) {
  const facts = new Map();
  const records = [];
  const read = (task, packet, sourceDir, stored = null) => {
    const nativeTask = task.split(':')[0];
    const line = readSelectionWorkflowLine(packet, nativeTask, { form, baseDir: sourceDir ?? baseDir, receiptLedger });
    const inputSha = line && sha256Hex(canonicalJson(line.input));
    if (!line || (stored && (line.receipt_sha256 !== stored.receipt_sha256 || inputSha !== stored.input_sha256))) {
      throw new Error('Step 5 缺少当前规格的有效回执：' + task);
    }
    if (stored && task === 'factory-inquiry-1688' && currentScore &&
        line.input.effective_disposition !== undefined && line.input.effective_disposition !== currentScore.effective_disposition) {
      return;
    }
    let output = line.result.output ?? line.result;
    if (nativeTask === 'review-judge') {
      const item = task === 'review-judge' ? 'feasible_light_differentiation' : STEP5_FIELDS[task];
      if (output.item_id !== item) throw new Error('Step 5 评分项与回执不符：' + task);
      if (task !== nativeTask && (!output.evidence_refs?.length || (sources && !output.evidence_refs.every(ref => sources.has(ref))))) return;
    }
    if (task === 'patent-visual-compare') {
      const viewGaps = new Set(output.view_gaps ?? []);
      if (!line.input.patent_drawing_images?.length) viewGaps.add('official_patent_views');
      if (!line.input.factory_1688_images?.length) viewGaps.add('factory_1688_views');
      output = { ...output, patent_legal_status: line.input.patent_legal_status ?? 'unknown', view_gaps: [...viewGaps] };
    }
    const subjectId = task === 'patent-visual-compare' ? output.patent_id + ':' + inputSha : form.form_id;
    const resolvedRoute = output?.route ?? line.result?.route ?? line.input.candidate_spec?.route ?? null;
    facts.set(task + ':' + subjectId, { task, output, route: resolvedRoute, sha: line.receipt_sha256 });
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
    qualitative_inputs: { evidence: entries.filter(fact => !fact.task.includes(':')).map(fact => fact.sha) },
    rubrics: entries.filter(fact => fact.task.startsWith('review-judge:')),
    patent_visual_comparisons: entries.filter(fact => fact.task === 'patent-visual-compare').map(fact => fact.output),
  };
  for (const { task, output } of entries) {
    if (task === 'patent-visual-compare' || task.startsWith('review-judge:')) continue;
    const target = ['rights-prescreen', 'review-judge'].includes(task) ? attachments.qualitative_inputs : attachments;
    target[STEP5_FIELDS[task]] = output;
  }
  const missing = Object.keys(STEP5_FIELDS).filter(task => !facts.has(task + ':' + form.form_id));
  const cited = designPatentScope(attachments.qualitative_inputs.rights_prescreen?.specific_design_rights, publicDesignPatents).applicable;
  const compared = new Set(attachments.patent_visual_comparisons
    .filter(row => !row.view_gaps?.length && row.verdict !== 'insufficient_figures_needs_check')
    .flatMap(row => designPatentIds(row.patent_id)));
  const missingPatents = [...cited].filter(([id]) => !compared.has(id));
  if (missingPatents.length) missing.push('patent-visual-compare');
  return { attachments, missing, missingPatents };
}

function researchInput(task, { entry, form, candidate, score, specBaseDir, store, allow_on_demand_pending: ownerRequested }) {
  const identity = { form_id: form.form_id, spec_version: form.spec_version, spec_sha256: form.spec_sha256 };
  const saleableSpec = { buyer_task: form.buyer_task, components: candidate.saleable_set_composition,
    material: form.grade_or_material, ...entry.physical_spec };
  const reviews = entry.review_judge_input?.reviews ?? entry.return_cause_diagnosis_input?.reviews ?? entry.reviews;
  const targetSku = entry.review_judge_input?.target_variant_sku ?? entry.return_cause_diagnosis_input?.target_variant_sku ??
    candidate.screening?.reference_price_usd?.target_variant_sku ?? null;
  const targetAsin = candidate.screening?.reference_price_usd?.target_variant_asin;
  if (task.startsWith('review-judge:')) {
    const item = STEP5_FIELDS[task];
    const evidenceRefs = [...new Set(candidate.evidence.filter(row => row.receipt_sha256 &&
      !String(row.source).startsWith('review-judge:')).map(row => row.receipt_sha256))];
    const match = candidate.screening?.reference_price_usd;
    const main = entry.selection_evidence?.main_purchase_entry && readSelectionWorkflowLine(entry.selection_evidence.main_purchase_entry,
      'main-purchase-entry', { form, baseDir: specBaseDir, receiptLedger: store });
    const grounded = item === 'supported_opportunity'
      ? { discovery: entry.leads ?? form.label, demand: candidate.metrics?.purchase_demand_scale, market: candidate.market }
      : { buyer_task: form.buyer_task, main_purchase_entry: main?.result?.main_entries ?? candidate.screening?.main_entries,
          matched_peers: [...primaryPricingAsins(candidate)], reference_asin: match?.target_variant_asin };
    return { reviews: [], evidence_refs: evidenceRefs, candidate_spec: { ...saleableSpec, ...grounded },
      ...entry[item + '_input'], item_id: item, ...identity };
  }
  if (task === 'review-judge') {
    if (!entry.review_judge_input && !Array.isArray(reviews)) throw new Error('缺当前规格的差评取样回执。');
    return { item_id: 'feasible_light_differentiation', candidate_spec: saleableSpec, reviews,
      evidence_refs: (reviews ?? []).map(row => row.reviewId ?? row.review_id ?? row.id).filter(Boolean), target_variant_sku: targetSku,
      ...entry.review_judge_input, ...identity };
  }
  if (task === 'return-cause-diagnosis') {
    if (!entry.return_cause_diagnosis_input && !Array.isArray(reviews)) throw new Error('缺差评或 Q&A 采样回执。');
    return { product_label: form.label, target_spec: saleableSpec, target_variant_sku: targetSku,
      target_variant_asin: targetAsin, reviews, ...entry.return_cause_diagnosis_input, ...identity };
  }
  if (task === 'rights-prescreen') {
    return { label: form.label, buyer_task: form.buyer_task, saleable_spec: saleableSpec,
      search_terms: entry.search_terms ?? [], ...entry.rights_prescreen_input, ...identity };
  }
  return { ...entry.factory_inquiry_input, ...identity, product_label: form.label, target_spec: saleableSpec,
    qualification: score.qualification, queue: score.queue, effective_disposition: score.effective_disposition,
    screening: score.screening, sample_check_items: score.sample_check_items ?? [],
    packaging_redesign_shortlist: score.packaging_redesign_shortlist, return_cause_diagnosis: candidate.return_cause_diagnosis,
    allow_on_demand_pending: ownerRequested === true };
}

function factoryViews(source, { entry, form, store, specBaseDir }) {
  const originals = entry.quotes_1688 ?? entry.quotes ?? [];
  for (const quote of store.getQuotesForForm(form.form_id)) {
    if (quote.spec_version !== form.spec_version || quote.quote_status !== 'verified') continue;
    const offers = new Set(JSON.parse(quote.sku_lines_json).map(line => line.offer_id));
    if (source.factory_offer_id && !offers.has(source.factory_offer_id)) continue;
    if (source.factory_offer_id && source.factory_1688_images?.length) {
      return { factory_offer_id: source.factory_offer_id, factory_1688_images: source.factory_1688_images };
    }
    const original = originals.find(row => row.quote_id === quote.quote_id && offers.has(row.offer_id));
    if (!original) continue;
    if (original.factory_1688_images?.length) return { factory_offer_id: original.offer_id, factory_1688_images: original.factory_1688_images };
    const vision = original.vision_receipt && readSelectionWorkflowLine(original.vision_receipt, '1688-vision',
      { form, baseDir: specBaseDir, receiptLedger: store });
    if (vision?.receipt_sha256 !== quote.vision_receipt_sha256 || vision?.input.offer_id !== original.offer_id) continue;
    const gallery = (vision.input.images ?? vision.input.image_urls ?? []).filter(uri => {
      const match = /^data:image\/[a-z]+;base64,(.+)$/i.exec(uri);
      return match && sha256Hex(Buffer.from(match[1], 'base64')) !== quote.redacted_webp_sha256;
    });
    if (gallery.length) return { factory_offer_id: original.offer_id, factory_1688_images: gallery };
  }
  return null;
}

async function patentInput(id, citation, args) {
  const { entry, form, providers, openaiHooks, specBaseDir } = args;
  const source = (entry.patent_visual_inputs ?? []).find(row => designPatentIds(row.patent_id).includes(id)) ?? {};
  const views = factoryViews(source, args);
  if (!views) return { view_gap: 'factory_1688_views' };
  const input = { form_id: form.form_id, spec_version: form.spec_version, spec_sha256: form.spec_sha256,
    product_label: form.label, target_spec: source.target_spec ?? { buyer_task: form.buyer_task, components: JSON.parse(form.saleable_set_composition_json) },
    patent_id: id, patent_title: citation.title, patent_legal_status: citation.legal_status ?? 'unknown', patent_url: citation.url,
    ...views };
  if (source.patent_drawing_manifest_file) {
    const file = resolve(specBaseDir, source.patent_drawing_manifest_file);
    try {
      return bindPatentDrawingManifest(input, JSON.parse(readFileSync(file, 'utf8')), file).input;
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof TypeError || error instanceof SyntaxError) return { view_gap: 'official_patent_views' };
      throw error;
    }
  }
  const fetchDrawings = providers.fetchPatentDrawings ?? (openaiHooks?.workflow?.client ? fetchPublicUsDesignPatentDrawings : null);
  if (!fetchDrawings) return { view_gap: 'official_patent_views' };
  let drawing;
  try {
    drawing = await fetchDrawings(id);
  } catch (error) {
    if (error.view_gaps?.includes('official_patent_views')) return { view_gap: 'official_patent_views' };
    throw error;
  }
  if (!drawing?.drawing_set_complete || !designPatentIds(drawing.canonical_id).includes(id) ||
    !drawing.data_uris?.length || drawing.data_uris.length !== drawing.figure_sha256s?.length ||
    drawing.data_uris.some((uri, index) => sha256Hex(Buffer.from(uri.split(',')[1], 'base64')) !== drawing.figure_sha256s[index])) {
    return { view_gap: 'official_patent_views' };
  }
  if (['expired', 'abandoned'].includes(drawing.legal_status_hint)) throw new Error(id + ' 官方法律状态与初筛不一致，待核对。');
  return { ...input, patent_url: drawing.patent_url, patent_drawing_images: drawing.data_uris };
}

async function runCardResearchTasks(args) {
  const { form, store, entry, specBaseDir, providers, openaiHooks, claim, journal, reassess } = args;
  const sources = new Set(args.candidate.evidence.filter(row => row.receipt_sha256)
    .flatMap(row => [row.id, row.source, row.receipt_sha256]));
  const load = (packets, currentState = {}) => readCardStep5Receipts(packets, form, specBaseDir, {
    store,
    sources,
    publicDesignPatents: (currentState.candidate ?? args.candidate).public_design_patents,
    currentScore: currentState.score ?? args.score ?? null,
  });
  const dispatch = async (task, input) => {
    const nativeTask = task.split(':')[0];
    const hook = openaiHooks?.workflow ?? {};
    const policy = { ...hook.policy, selectionBatchId: journal.batchId, selectionReservoirId: claim?.reservoir_id, selectionTask: task };
    journal.beforeDispatch();
    let packet;
    if (providers.workflowTask) {
      packet = await providers.workflowTask({ task: nativeTask, input, options: hook.requestOptions, policy, claim, form });
    } else {
      const receipt = await runOptionalTerraWorkflowTask(nativeTask, input, { ...hook, policy });
      if (receipt.status !== 'ready') throw Object.assign(new Error(task + '：' + receipt.reason),
        { code: receipt.error_code, attempt_id: receipt.attempt_id });
      packet = { input, options: hook.requestOptions, account_scope: receipt.account_scope,
        receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
    }
    if (!packet) throw new Error(task + ' 缺少执行回执。');
    load(task === 'patent-visual-compare' ? { patents: [packet] } : { [task]: packet });
  };
  const facts = load(entry.step5_receipts);
  const tasks = facts.missing.filter(task => Object.hasOwn(STEP5_FIELDS, task) && task !== 'factory-inquiry-1688');
  const settled = await Promise.allSettled(tasks.map(async task => dispatch(task, researchInput(task, args))));
  const failure = settled.find(result => result.status === 'rejected');
  let current = reassess();
  if (['excluded', 'deferred'].includes(current.score.queue)) return {};
  if (failure) throw failure.reason;

  let read = load(null, current);
  const viewGaps = new Set();
  for (const [id, citation] of read.missingPatents) {
    journal.beforeDispatch();
    const input = await patentInput(id, citation, args);
    if (input.view_gap) {
      viewGaps.add(input.view_gap);
      continue;
    }
    await dispatch('patent-visual-compare', input);
    current = reassess();
    if (['excluded', 'deferred'].includes(current.score.queue) || current.candidate.judgments?.specific_design_rights?.proven_conflict) return {};
  }
  if (viewGaps.size) return { patent_view_gaps: [...viewGaps] };
  read = load(null, current);
  if (read.missing.includes('factory-inquiry-1688')) {
    const input = researchInput('factory-inquiry-1688', { ...args, ...current });
    if (resolveFactoryInquiryEligibility(input).eligible) await dispatch('factory-inquiry-1688', input);
  }
  // Each success is already durable. The caller assembles the card from SQLite.
  return {};
}

export async function dispatchMissingCardStep5({ form, candidate, score, claim, entry, step5, inquiryHook, executeTasks }) {
  const { missing_tasks: missing, owner_requested: onDemand } = candidate.step5_research;
  if (!missing.length || ['excluded', 'deferred'].includes(score.queue)) return null;
  if (step5) return step5({ claim, form, candidate, score, missing_tasks: missing, allow_on_demand_pending: onDemand });
  if (executeTasks) return executeTasks({ form, candidate, score, entry, missing_tasks: missing, allow_on_demand_pending: onDemand });
  if (!onDemand || !missing.includes('factory-inquiry-1688') || inquiryHook?.enabled !== true) return null;
  const saleableSpec = {
    buyer_task: form.buyer_task,
    components: candidate.saleable_set_composition,
    material: form.grade_or_material,
    ...entry?.physical_spec,
  };
  const input = { ...entry?.factory_inquiry_input, form_id: form.form_id, spec_version: form.spec_version,
    spec_sha256: form.spec_sha256, product_label: form.label, target_spec: saleableSpec,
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

export function createSelectionExecutors({ store, providers, journal, testHooks, receiptStoreDir, serviceTier, openaiHooks, profile }) {
  const lookupFor = claim => spec => executeProviderLookup(store,
    { ...spec, batch_id: journal.batchId, reservoir_id: claim?.reservoir_id, form_id: claim?.form_id ?? spec.form_id }, providers.callTool);
  const enabled = providers.workflowTask || openaiHooks?.workflow?.enabled === true;
  const executeTasks = enabled ? args => runCardResearchTasks({ ...args, journal, store, providers, openaiHooks }) : null;
  const reviewOptions = openaiHooks?.gate4;
  const reviewCard = reviewOptions?.enabled ? async ({ form, candidate, entry, specBaseDir }) => {
    const provided = entry.evidence_review_packet ?? entry.evidence_review_packet_file;
    const receiptDir = receiptStoreDir ?? reviewOptions.receiptStoreDir ?? reviewOptions.receiptDir ??
      resolve(testHooks?.mockCodexExecutor ? specBaseDir : '.local/receipts', 'codex-evidence-review');
    const built = provided ? null : buildCardReviewPacket({ form, candidate, entry, store, specBaseDir, receiptDir });
    const packet = built?.packet ?? (typeof provided === 'string' ? JSON.parse(readFileSync(resolve(specBaseDir, provided), 'utf8')) : provided);
    const files = built?.attachmentFiles ?? entry.evidence_review_attachment_files ?? [];
    const envelope = await runCodexEvidenceReview(packet, {
      ...reviewOptions, enabled: true, model: DEFAULT_CODEX_MODEL, reasoningEffort: 'max', serviceTier,
      candidateId: form.form_id, formSpecSha256: form.spec_sha256, receiptStoreDir: receiptDir,
      imagePaths: files.map(file => resolve(specBaseDir, file.file ?? file.path ?? file)),
      ...(testHooks?.mockCodexExecutor ? { testMode: true, mockExecutor: testHooks.mockCodexExecutor } : {}),
    });
    return { envelope, packet, ...(built ? { attachmentFiles: built.attachmentFiles } : {}) };
  } : null;
  return { lookupFor, executeTasks, reviewCard };
}

function verifiedCardReview(candidate, receipt, packet, attachmentDigests, { receiptStoreDir, testHooks, allowTestDoubleReceipt = false } = {}) {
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
  return checked;
}

function reviewRuling(subject, reviewId) {
  return { subject_id: subject.subject_id, status: subject.disposition === 'excluded' ? 'confirmed_excluded' : 'pending_evidence',
    source: reviewId, reason: subject.reason, evidence: subject.evidence_ids };
}

export function historicalPhysicalRulings(candidate, prior, options) {
  const identity = { id: candidate.id, spec_version: candidate.spec_version, spec_sha256: candidate.spec_sha256 };
  const checked = verifiedCardReview(identity, prior.envelope, prior.packet, prior.attachment_sha256s, options);
  return checked.review.subjects.filter(subject => gate4SubjectAction(subject) === 'recompute' &&
    subject.finding_kind !== 'incorrect_price_or_margin').map(subject => reviewRuling(subject, checked.review_id));
}

export function applyCardReview(candidate, receipt, packet, attachmentDigests, options) {
  const checked = verifiedCardReview({ ...candidate }, receipt, packet, attachmentDigests, options);
  const subjects = checked.review.subjects;
  const reviewedKeys = new Set(subjects.map(subject => normalizeComparabilityTargetKey(subject.subject_id)));
  for (const asin of primaryPricingAsins(candidate)) {
    if (!reviewedKeys.has(asin)) throw new Error('Gate-4 终审未覆盖当前定价对标 ASIN ' + asin);
  }
  if (!packet.economics_sha256 || packet.economics_sha256 !== cardEconomicsSha256(candidate)) {
    throw Object.assign(new Error('Gate-4 终审回执与当前报价、成本及毛利场景不符，需按当前原件复核。'), { code: 'STALE_ECONOMICS_REVIEW' });
  }
  candidate.evidence_review = checked;
  const findings = subjects.filter(subject => gate4SubjectAction(subject) === 'recompute');
  const updated = findings.length
    ? applyPeerComparabilityRulings(candidate, findings.map(subject => reviewRuling(subject, checked.review_id)),
      { currentSpecSha: candidate.spec_sha256, currentSpecVersion: candidate.spec_version })
    : candidate;
  if (findings.length) updated.selection_hold = 'pending_evidence';
  updated.gate4_sample_confirmation_items = subjects
    .filter(subject => gate4SubjectAction(subject) === 'sample_confirmation')
    .map(subject => ({ subject_id: subject.subject_id, reason: subject.reason, evidence: subject.evidence_ids }));
  return { candidate: updated, reviewId: checked.review_id, receiptSha: checked.receipt_sha256 };
}
