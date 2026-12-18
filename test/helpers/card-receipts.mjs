import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCodexEvidenceReview } from '../../src/openai/codex-runner.mjs';
import { upcastFactoryInquiryChecklistV1ToV2 } from '../../src/openai/stage5-return-inquiry.mjs';
import { freezeEvidenceReviewPacket } from '../../src/openai/evidence-review.mjs';
import { canonicalJson, sha256Hex } from '../../src/utils/objects.mjs';
import { DEFAULT_R59_UI_READBACK, TINY_PNG_B64, loadSyntheticBatch, loadR59Profile, makePeerPngDataUri, withTempDirAsync } from './test-fixtures.mjs';
import { openSelectionStore } from '../../src/store.mjs';
import { prepareLiveBatch } from '../../src/live-assembly.mjs';
import { cardEconomicsSha256 } from '../../src/card-review-packet.mjs';
import { bindQuoteEvidence, selectionEvidenceFixture, selectionTaskReceipt } from './selection-evidence.mjs';

export const day = '2026-11-28';
export const physical = { material: 'wood', contains_wood_or_bamboo: false, contains_magnet: false, structure: 'rigid', size: 'S', bundle: [1] };
export const recorded = JSON.parse(readFileSync(new URL('../../fixtures/terra-real-redacted.json', import.meta.url)));

export function withMemoryStore(prefix, check) {
  return withTempDirAsync(prefix, async dir => {
    const store = openSelectionStore(':memory:');
    try {
      return await check(store, dir);
    } finally {
      store.close();
    }
  });
}

export function investigation(store, dir, id, { formOverrides = {}, ...evidenceOptions } = {}) {
  const candidate = loadSyntheticBatch().candidates[0];
  candidate.id = id;
  candidate.judgments.existing_solution_fit.complete_set_verified = true;
  const form = {
    form_id: id,
    label: id,
    buyer_task: 'Store small parts',
    leaf_node_path: '111111',
    saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }],
    ...formOverrides,
  };
  const saved = store.upsertCandidateForm(form).form;
  const proof = selectionEvidenceFixture({ dir, form: saved, candidate, asOfDate: day, ...evidenceOptions });
  writeFileSync(join(dir, 'kit.png'), Buffer.from(TINY_PNG_B64, 'base64'));
  const quote = {
    quote_id: 'quote-' + id,
    redacted_screenshot_path: 'kit.png',
    factory_id: 'factory-' + id,
    spec_variant_key: 'synthetic-rigid-kit',
    unit_price_cny: 59.8824,
    fx_cny_per_usd: 7.2,
    pkg: { length_in: 10, width_in: 6, height_in: 2, weight_lb: 1 },
    raw_readback_ref: 'syn-readback',
    ui_readback: DEFAULT_R59_UI_READBACK,
    offer_id: 'offer-' + id,
    sku_id: 'kit',
    sku_label: '合成齐套',
    order_units: 100,
    goods_cny_total: 5988.24,
    sku_lines: [{ offer_id: 'offer-' + id, sku_id: 'kit', component_id: 'unit', qty_per_saleable_set: 1,
      pack_multiple: 1, moq_qty: 100, ordered_qty: 100, unit_price_cny: 59.8824, regular_goods_promo_false: true }],
    observed_at: day,
  };
  const scenario = candidate.economics.scenarios[0];
  scenario.quote_id = quote.quote_id;
  scenario.price_anchor = { ...candidate.screening.reference_price_usd };
  return { ...proof, form, candidate, physical_spec: physical, quotes_1688: [bindQuoteEvidence(quote, saved, { baseDir: dir })], as_of_date: day };
}

export function taskLine(task, input, output) {
  const receipt = selectionTaskReceipt(task, input, output);
  return { input, receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
}

export function synthesisOutput(input, { opportunity = true, purchase = true } = {}) {
  const judged = (item, supported) => ({
    schema_version: 2, pre_checks: { observed_evidence_zh: '已查本款来源。', cross_check_zh: '与实物和买家描述核对。',
      strongest_counterevidence_zh: '未见相反结论，包装仍需实测。' }, contract: 'PainPointAndRubricJudge', item_id: item,
    status: supported ? 'supported' : 'unknown', support_level: supported ? 'strong' : 'unknown',
    route: supported && item === 'supported_opportunity' ? 'stable_demand' : null,
    reason: supported ? 'Google Trends is sparse. Amazon peer sales and entry data support this tier.' : 'Missing current specification evidence.',
    evidence_refs: supported ? [input.evidence_refs[0]] : [], counter_evidence: [], review_citations: [],
  });
  const review = input.reviews.find(row => row.review_id === 'synthetic-review');
  const feasible = judged('feasible_light_differentiation', true);
  feasible.evidence_refs = [review.review_id];
  feasible.review_citations = [{ review_id: review.review_id, sku_verified: review.sku_verified, variant_sku: review.variant_sku, excerpt: review.text }];
  const quote = input.quotes_1688?.[0];
  if (input.market_evidence?.light_change_options) {
    feasible.light_change = { preference_ref: null, base_quote_id: quote?.quote_id ?? null,
      cost_ref: quote?.receipt_sha256 ?? null, extra_cost_cny: quote ? 1 : null };
    if (quote) feasible.evidence_refs.push(quote.receipt_sha256);
  }
  const inquiry = upcastFactoryInquiryChecklistV1ToV2(recorded.factory_inquiry_negated_freight_excluded.raw_model_output);
  inquiry.form_id = input.form_id;
  inquiry.custom_items[0].question_zh = '请通过旺旺确认整套配件和用料。';
  return {
    contract: 'CardQualitativeAndInquirySynthesis', schema_version: 2,
    storage_tolerance: judged('storage_tolerance', true), transport_tolerance: judged('transport_tolerance', false),
    routine_complexity: judged('routine_complexity', true),
    ...(input.existing_solution_fit_context && { existing_solution_fit: {
      ...judged('existing_solution_fit', true), support_level: 'moderate',
      evidence_refs: input.existing_solution_fit_context.evidence_refs,
      review_citations: feasible.review_citations,
    } }),
    feasible_light_differentiation: feasible, supported_opportunity: judged('supported_opportunity', opportunity),
    purchase_entry_match: judged('purchase_entry_match', purchase),
    return_cause_diagnosis: { ...recorded.return_cause_saddened_to_return.raw_model_output, form_id: input.form_id },
    factory_inquiry_1688: inquiry,
  };
}

export async function completedInvestigation(store, dir, id, options) {
  const entry = investigation(store, dir, id, options);
  const form = store.getCandidateForm(id);
  const audit = await reviewed(form, dir, entry.candidate.screening.reference_price_usd.target_variant_asin, 'included', { entry });
  if (audit.envelope.status !== 'ready') throw new Error(audit.envelope.reason);
  return { ...entry, gate4_receipt: audit.envelope, evidence_review_packet: audit.packet, step5_receipts: deepReceipts(form) };
}

let factoryImageSeed = 1;
export function observedFactoryPrice(base, form, dir, factory, unitPrice) {
  const offer = factory + '-offer';
  const safeFile = factory.replace(/[^a-z0-9_-]/gi, '_') + '-kit.png';
  const distinctPngUri = makePeerPngDataUri(factoryImageSeed++);
  writeFileSync(join(dir, safeFile), Buffer.from(distinctPngUri.split(',')[1], 'base64'));
  return bindQuoteEvidence({ ...base, redacted_screenshot_path: safeFile, factory_id: factory, quote_id: factory, offer_id: offer,
    unit_price_cny: unitPrice, goods_cny_total: unitPrice * base.order_units,
    sku_lines: base.sku_lines.map(line => ({ ...line, offer_id: offer, unit_price_cny: unitPrice })) },
  form, { baseDir: dir });
}

export function storeLead(store, id) {
  return store.reservoir.upsertReservoirItem({
    wave_id: 'earlier-wave',
    lead_id: id,
    ...(store.getCandidateForm(id) ? { form_id: id } : {}),
    synonym_cluster_key: id,
    source_channel: 'keyword_library',
    primary_direction: 1,
    physical_spec: physical,
    canonical_label: id,
  });
}

export function deepReceipts(form) {
  const identity = { form_id: form.form_id, spec_version: form.spec_version, spec_sha256: form.spec_sha256 };
  const rebased = (task, name) => {
    const sample = recorded[name];
    return taskLine(
      task,
      { ...structuredClone(sample.task_input), ...identity },
      { ...structuredClone(sample.raw_model_output), form_id: form.form_id },
    );
  };
  const clean = {
    status: 'no_public_hit_observed',
    prescreen_completed: true,
    registry_unavailable: false,
    summary: 'Completed a synthetic registry search.',
    citations: [],
  };
  const rights = {
    schema_version: 2,
    contract: 'RightsAndCompliancePreScreener',
    atomic_rights: [],
    remaining_checks: { utility_claims: 'none', trademark: 'none', compliance: 'no_mandatory_gap' },
    specific_design_rights: { ...clean },
    trademark_conflicts: { ...clean },
    applicable_public_requirements: { ...clean, frameworks_checked: ['CPSC'] },
    trade_duty_alerts: { ...clean },
    disclaimer: recorded.rights_prescreen_u0002f_slash_escape.raw_model_output.disclaimer,
  };
  const review = {
    review_id: 'synthetic-review',
    text: 'The latch wiggles',
    variant_sku: 'SKU-1',
    sku_verified: true,
    stars: 2,
  };
  const judge = {
    schema_version: 1,
    contract: 'PainPointAndRubricJudge',
    item_id: 'feasible_light_differentiation',
    status: 'supported',
    support_level: 'strong',
    reason: 'Tighten the latch',
    evidence_refs: [review.review_id],
    counter_evidence: [],
    review_citations: [
      { review_id: review.review_id, sku_verified: true, variant_sku: review.variant_sku, excerpt: review.text },
    ],
  };
  return {
    evidence: ['synthetic-evidence'],
    ...Object.fromEntries(['existing_solution_fit', 'storage_tolerance', 'transport_tolerance', 'routine_complexity'].map(item =>
      ['review-judge:' + item, taskLine('review-judge', { ...identity, item_id: item, candidate_spec: form.label,
        reviews: [], evidence_refs: [] }, { ...judge, item_id: item, schema_version: 2, status: 'unknown',
        support_level: 'unknown', route: null, evidence_refs: [], review_citations: [], reason: '当前规格待样品核对。',
        pre_checks: { observed_evidence_zh: '已检查当前规格。', cross_check_zh: '样品才能验证。', strongest_counterevidence_zh: '尚缺样品。' } })])),
    'review-judge': taskLine(
      'review-judge',
      {
        ...identity,
        item_id: judge.item_id,
        target_variant_sku: review.variant_sku,
        candidate_spec: form.label,
        evidence_refs: [review.review_id],
        reviews: [review],
      },
      judge,
    ),
    'rights-prescreen': taskLine(
      'rights-prescreen',
      { ...identity, label: form.label, buyer_task: form.buyer_task },
      rights,
    ),
    'return-cause-diagnosis': rebased('return-cause-diagnosis', 'return_cause_saddened_to_return'),
    'factory-inquiry-1688': rebased('factory-inquiry-1688', 'factory_inquiry_negated_freight_excluded'),
  };
}

export async function reviewed(form, dir, subject, disposition, { model = 'gpt-6.3-astra', stderr = '', findingKind = 'none', imagePaths = [], candidate, entry, otherFinding, gaps = [], reviewId } = {}) {
  if (entry) {
    const preview = openSelectionStore(':memory:');
    try {
      const source = { ...entry, form: { ...entry.form, spec_version: form.spec_version, spec_sha256: form.spec_sha256 } };
      candidate = prepareLiveBatch({ store: preview, specBaseDir: dir, profile: loadR59Profile(), deferReview: true,
        spec: { as_of_date: day, candidates: [source] } }).boundBatch.candidates[0];
    } finally { preview.close(); }
  }
  const id = reviewId ?? 'audit-' + form.form_id + '-' + subject;
  const packet = {
    schema_version: 'evidence-review-draft-v1',
    review_id: id,
    ...(candidate ? { economics_sha256: cardEconomicsSha256(candidate) } : {}),
    ...(imagePaths.length ? { attachment_sha256s: imagePaths.map(path => sha256Hex(readFileSync(path))) } : {}),
    candidate: {
      subject_id: form.form_id,
      intended_use: form.buyer_task,
      saleable_spec: { pieces: 1 },
      unknown_fields: [],
    },
    subjects: [{ subject_id: subject, spec: { pieces: 1 } }],
    criteria: {
      criteria_version: 'synthetic',
      rules: [{ criterion_id: 'pieces', description: 'Match kit', required: true }],
    },
    questions: [
      { question_id: 'match', question: 'Are kits alike?', subject_ids: [subject], criterion_ids: ['pieces'] },
    ],
    evidence: [
      {
        evidence_id: 'photo',
        subject_ids: [subject],
        summary: 'Photographed set',
        kind: 'fact',
        source_ref: 'fixture',
        observed_at: day,
        window: day,
        grain: 'sku',
        units: 'piece',
        limitations: null,
      },
    ],
  };
  if (otherFinding) {
    packet.subjects.push({ subject_id: otherFinding.subject_id, spec: { pieces: 1 } });
    packet.questions[0].subject_ids.push(otherFinding.subject_id);
    packet.evidence[0].subject_ids.push(otherFinding.subject_id);
  }
  const hash = freezeEvidenceReviewPacket(packet).packet_sha256;
  const envelope = await runCodexEvidenceReview(packet, {
    enabled: true,
    testMode: true,
    ...(model !== null ? { model } : {}),
    reasoningEffort: 'max',
    imagePaths,
    candidateId: form.form_id,
    formSpecSha256: form.spec_sha256,
    receiptDir: dir,
    mockExecutor: async ({ outputFilePath }) => {
      writeFileSync(
        outputFilePath,
        JSON.stringify({
          schema_version: packet.schema_version,
          review_id: id,
          packet_sha256: hash,
          subjects: [
            {
              subject_id: subject,
              disposition,
              finding_kind: findingKind,
              criterion_ids: ['pieces'],
              evidence_ids: ['photo'],
              reason: 'Checked photo',
            },
            ...(otherFinding ? [{ ...otherFinding, criterion_ids: ['pieces'], evidence_ids: ['photo'], reason: 'Unverified size.' }] : []),
          ],
          answers: [
            {
              question_id: 'match',
              status: 'answered',
              basis: 'fact',
              evidence_ids: ['photo'],
              explanation: 'Compared both kits',
            },
          ],
          gaps,
          contradictions: [],
          conclusion: 'Recorded the comparison.',
        }),
      );
      return { exitCode: 0, stderr };
    },
  });
  return { packet, envelope };
}
