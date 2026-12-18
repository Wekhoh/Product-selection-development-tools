import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  resolveStage1QualitativeJudgments,
  buildPairedSeasonalOperatingPeriods,
  ingestTrialSpecification,
  mergeKeepaReceiptIntoListingRow,
} from '../src/raw-ingest.mjs';
import {
  extractVerifiedAsinSetFromRawPayloads,
  extractVerifiedAsinCatalogFromRawPayloads,
  assertRawAsinProvenance,
  extractSifThreeTierBidPlan,
  classifySpApiRestrictionReasons,
  extractSpApiFinalistCalibration,
  ingestSellerSpriteMonthlyArchiveMarket,
} from '../src/adapters/index.mjs';
import { extractNewcomerReviewOriginBreakdown } from '../src/observations.mjs';
import { designPatentIds, designPatentScope } from '../src/design-patent-scope.mjs';
import { parseWorkflowTaskResult } from '../src/openai/workflow-tasks.mjs';
import { readCardStep5Receipts } from '../src/selection-review.mjs';
import { deepReceipts, taskLine } from './helpers/card-receipts.mjs';
import { scoreCandidate } from '../src/scoring.mjs';
import { openSelectionStore } from '../src/store.mjs';
import { parseSellerSpriteKeepaPayload } from '../src/adapters/keepa.mjs';
import {
  loadR59Profile, loadSyntheticBatch, makeDatedKeepaReceipt, REPO_ROOT, STAGE4_AS_OF_DATE, withTempDir,
} from './helpers/test-fixtures.mjs';
import { makeSingleSkuCheckout } from './helpers/checkout-fixtures.mjs';

const r59Profile = loadR59Profile();
const fixture = loadSyntheticBatch();

function scorePatentScreen({ rights, comparisons = [], utility = 'none', compliance = 'no_mandatory_gap',
  status = 'needs_verification', citations = [] }) {
  const candidate = structuredClone(fixture.candidates[0]);
  const clean = { status: 'no_public_hit_observed', summary: '已完成公开初筛。', citations: [],
    prescreen_completed: true, registry_unavailable: false };
  const screen = parseWorkflowTaskResult('rights-prescreen', {
    schema_version: 2, contract: 'RightsAndCompliancePreScreener', disclaimer: '仅为公开初筛。',
    specific_design_rights: { ...clean, status, citations, summary: '已核对公开权利要求。' },
    trademark_conflicts: { ...clean }, trade_duty_alerts: { ...clean },
    applicable_public_requirements: { ...clean, frameworks_checked: ['CPSC'],
      ...(compliance === 'material_scope_pending' && { status: 'needs_verification' }) },
    atomic_rights: rights, remaining_checks: { utility_claims: utility, trademark: 'none', compliance },
  });
  const { judgments } = resolveStage1QualitativeJudgments({
    rights_prescreen: screen, evidence: [candidate.evidence[0].id], patent_visual_comparisons: comparisons,
  });
  candidate.judgments.specific_design_rights = judgments.specific_design_rights;
  candidate.judgments.applicable_public_requirements = judgments.applicable_public_requirements;
  return scoreCandidate(candidate, r59Profile);
}

test('an active US utility grant keeps the internal sample tier across publication formats', () => {
  const claim = { right_type: 'us_utility_patent', jurisdiction: 'US', title: 'Lock',
    legal_status: 'active', applies_to_target_spec: null, url: 'https://patents.google.com/patent/US12441022B2/en' };
  for (const identifier of ['US12441022B2', 'US 12,441,022 B2', null]) {
    const score = scorePatentScreen({ rights: [{ ...claim, identifier }], utility: 'internal_structure_only' });
    const item = score.items.find(row => row.id === 'specific_design_rights');
    assert.equal(item.score, 1, String(identifier));
    assert.equal(score.covered_weight, 100);
    assert.equal(score.qualification.counts_toward_target, true);
    assert.match(item.reason, /US12441022B2/);
  }
});

test('a no-hit summary still requires an identified US grant for the internal sample tier', () => {
  const claim = { right_type: 'us_utility_patent', jurisdiction: 'US', title: 'Lock', identifier: '12,441,022',
    legal_status: 'active', applies_to_target_spec: null, url: 'https://patents.google.com/patent/US12441022B2/' };
  const check = change => scorePatentScreen({ rights: [{ ...claim, ...change }],
    status: 'no_public_hit_observed', utility: 'internal_structure_only' });
  assert.equal(check({}).items.find(row => row.id === 'specific_design_rights').score, 1);
  for (const change of [
    { identifier: 'US 12,441,022 A1' }, { identifier: 'EP12441022B1' }, { jurisdiction: 'other' },
    { identifier: '12,441,023' }, { legal_status: 'expired' }, { legal_status: 'unknown' },
    { url: 'https://patents.google.com/' },
  ]) assert.equal(check(change).qualification.counts_toward_target, false, JSON.stringify(change));
});

test('a second active US design needs its own drawing comparison regardless of number format', () => {
  const first = { right_type: 'us_design_patent', jurisdiction: 'US', title: 'Tool', legal_status: 'active',
    applies_to_target_spec: true, identifier: 'USD980033S1', url: 'https://patents.google.com/patent/USD980033S1/en' };
  const clear = { patent_id: first.identifier, patent_legal_status: 'active',
    verdict: 'distinct_appearance_low_risk', applies_to_target_spec: false, view_gaps: [] };
  for (const identifier of ['USD1089400S1', 'USD 1,089,400 S1', 'US D1,089,400 S']) {
    const second = { ...first, identifier, url: 'https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/D1089400' };
    const screen = { rights: [first, second], compliance: 'material_scope_pending' };
    const missing = scorePatentScreen({ ...screen, comparisons: [clear] });
    const item = missing.items.find(row => row.id === 'specific_design_rights');
    assert.equal(item.score, null, identifier);
    assert.match(item.reason, /USD1089400S1/);
    assert.equal(missing.qualification.counts_toward_target, false);
    const complete = scorePatentScreen({ ...screen, comparisons: [clear, { ...clear, patent_id: 'USD1089400S1' }] });
    assert.equal(complete.items.find(row => row.id === 'specific_design_rights').score, 3);
    assert.equal(complete.qualification.counts_toward_target, true);
  }
});

test('Step 5 recovers the design grant from the USPTO link without scheduling prices or inactive rights', () => {
  const form = { form_id: 'lock', spec_version: 1, spec_sha256: 'a'.repeat(64), label: 'Lock', buyer_task: 'Lock a door' };
  const task = 'rights-prescreen';
  const { input, receipt: { result } } = deepReceipts(form)[task];
  const design = { right_type: 'us_design_patent', jurisdiction: 'US', title: 'Model D-10500 at USD 50,000',
    legal_status: 'active', applies_to_target_spec: true, identifier: '1089400',
    url: 'https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/D1089400' };
  const cited = { ...design, url: 'https://patents.google.com/' };
  result.specific_design_rights.status = 'needs_verification';
  result.specific_design_rights.citations = [
    { ...cited, identifier: 'USD 120,000.00' },
    { ...cited, identifier: 'USD 1,089,401 S1', jurisdiction: 'other' },
    { ...cited, identifier: 'USD 1,089,402 S1', legal_status: 'expired' },
    { ...cited, identifier: 'US D1,089,403 S', legal_status: 'abandoned' },
    { ...cited, identifier: 'USD 1,089,404 S1' },
  ];
  result.atomic_rights = [design];
  const pending = readCardStep5Receipts({ [task]: taskLine(task, input, result) }, form, REPO_ROOT);
  assert.deepEqual(pending.missingPatents.map(([id]) => id), ['USD1089400S1', 'USD1089404S1']);
  assert.ok(pending.missing.includes('patent-visual-compare'));
});

test('a typed US design number without a kind code is distinct from a USD amount in prose', () => {
  const design = { right_type: 'us_design_patent', jurisdiction: 'US', legal_status: 'active',
    identifier: 'USD 1,089,400' };
  const section = { citations: [{ identifier: 'USD 50,000' }, { ...design, identifier: 'USD 120,000.00' }] };
  const scope = designPatentScope(section, [], [design]);
  assert.deepEqual([...scope.applicable.keys()], ['USD1089400S1']);
  assert.deepEqual(designPatentIds('USD 1,089,400, USD 50,000 or USD 120,000.00 for Model D-10500'), []);
});

test('V4 listing merge accepts sparse dated prices spanning the full Keepa observation window', () => {
  const listing = { asin: 'B0SYN00SP1' };
  const keepa = { ok: true, status: 'parsed', has_timestamps: true, keepa_90d_steady: true,
    window_90d: { calendar_span_days: 90, sampled_days: 2, price_observation_count: 2, median_usd: 44.99 } };
  const merged = mergeKeepaReceiptIntoListingRow(listing, keepa);
  assert.equal(merged.keepa_90d_steady, true);
  assert.equal(merged.keepa_90d_median_usd, 44.99);
  for (const changes of [{ price_observation_count: 1 }, { calendar_span_days: 89 }]) {
    const invalid = mergeKeepaReceiptIntoListingRow(merged, { ...keepa, window_90d: { ...keepa.window_90d, ...changes } });
    assert.equal(invalid.keepa_90d_steady, false);
    assert.equal(invalid.keepa_90d_median_usd, undefined);
  }
});

test('an assessed target without a usable SKU citation defers the change without awarding sibling points', () => {
  const candidate = structuredClone(fixture.candidates[0]);
  const sibling = { sku_verified: true, variant_sku: 'other', excerpt: 'Applies to a different variant.' };
  for (const citations of [[], [sibling]]) {
    const result = resolveStage1QualitativeJudgments({
      evidence: [candidate.evidence[0].id], default_target_variant_sku: 'target',
      review_judge: { status: 'unknown', review_citations: citations, support_level: 'unknown' },
    });
    const judgment = result.judgments.feasible_light_differentiation;
    assert.equal(judgment.anchor, null);
    assert.equal(judgment.reviews_inspected, false);
    assert.equal(judgment.defer_to_sample, true);
    assert.deepEqual(judgment.review_citations, []);
  }
});

test('a SKU-verified review can be inspected while the feasibility of an improvement remains unknown', () => {
  const citation = { sku_verified: true, variant_sku: 'synthetic sliding door', excerpt: 'A synthetic observation.' };
  const judge = (citations, extra = {}) => resolveStage1QualitativeJudgments({
    default_target_variant_sku: citation.variant_sku,
    review_judge: { status: 'unknown', support_level: 'unknown', proposed_score: null, review_citations: citations, ...extra },
  }).judgments.feasible_light_differentiation;
  const inspected = judge([citation]);
  assert.equal(inspected.reviews_inspected, true);
  assert.equal(inspected.anchor, null);
  assert.equal(inspected.sample_check_required, true);
  assert.doesNotMatch(inspected.reason, /尚未完成.*差评抽检/);
  assert.equal(judge([]).reviews_inspected, false);
  assert.equal(judge([]).sample_check_required, undefined);
  assert.equal(judge([{ ...citation, variant_sku: 'other' }]).reviews_inspected, false);
  assert.equal(judge([citation], { reviews_inspected: false }).reviews_inspected, false);

  for (const caveatSummary of [
    '初筛已完成。此前登记库访问失败的查询已经重查，采购前仍需核对。',
    '产品标题看似描述性，但未完成近似词检索；应进一步检索近似词、普通法使用及包装装潢。',
    '公开网页初检未发现整段标题文字商标命中，但未完成 USPTO 全库、近似词、商品类别及产品外观检索；应在确定品牌和包装后进一步检索。',
    '长产品标题按描述性词组检索未见完全相同注册命中；外观商业装潢及近似词检索亦未完成。',
  ]) {
    const tmWithCaveat = resolveStage1QualitativeJudgments({
      evidence: ['ev-1'],
      rights_prescreen: {
        specific_design_rights: { status: 'no_public_hit_observed', summary: 'Checked.' },
        trademark_conflicts: {
          status: 'needs_verification',
          prescreen_completed: true, registry_unavailable: false, summary: caveatSummary,
          citations: [{ title: 'USPTO Reg', url: 'https://tmsearch.uspto.gov/search/1', identifier: '6533757', applies_to_target_spec: null, legal_status: 'active' }],
        },
        applicable_public_requirements: { status: 'needs_verification', frameworks_checked: ['FDA'], summary: 'FDA 食品接触合规材料待核。' },
      },
    });
    assert.equal(tmWithCaveat.judgments.specific_design_rights.prescreen_completed, true);
    assert.equal(tmWithCaveat.judgments.specific_design_rights.sample_check_required, false);
    const sampleCand = structuredClone(fixture.candidates[0]);
    const evId = sampleCand.evidence[0].id;
    sampleCand.judgments.specific_design_rights = {
      ...tmWithCaveat.judgments.specific_design_rights,
      evidence: [evId],
    };
    sampleCand.judgments.applicable_public_requirements = {
      ...tmWithCaveat.judgments.applicable_public_requirements,
      evidence: [evId],
    };
    const scoredSample = scoreCandidate(sampleCand, r59Profile);
    assert.equal(scoredSample.qualification.counts_toward_target, false);
    assert.equal(scoredSample.effective_disposition, 'pending_evidence');
  }
});

test('assembled candidates bind combined SP-API catalog, fees and US category bans to the matching ASIN', () => {
  withTempDir('sp-calibration-', dir => {
    const candidate = structuredClone(fixture.candidates[0]);
    const asin = 'B0SYN00SP1';
    const price = candidate.screening.reference_price_usd.value;
    candidate.screening.reference_price_usd.target_variant_asin = asin;
    candidate.economics.scenarios[0].price_anchor = { target_variant_asin: asin, value: price };
    writeFileSync(join(dir, 'market.json'), JSON.stringify({ items: [{ asin, price }] }));
    const dimension = { value: 5, unit: 'inches' };
    const bundle = {
      asin, price_usd: price,
      catalogItemRaw: { asin, dimensions: [{ marketplaceId: 'ATVPDKIKX0DER',
        package: { length: dimension, width: dimension, height: dimension, weight: { value: 2, unit: 'pounds' } } }] },
      feesEstimateRaw: { payload: { FeesEstimateResult: {
        Status: 'Success', FeesEstimateIdentifier: { MarketplaceId: 'ATVPDKIKX0DER', IdType: 'ASIN', IdValue: asin,
          IsAmazonFulfilled: true, PriceToEstimateFees: { ListingPrice: { CurrencyCode: 'USD', Amount: price } } },
        FeesEstimate: { FeeDetailList: ['ReferralFee', 'FBAFees'].map(FeeType => ({ FeeType, FinalFee: { CurrencyCode: 'USD', Amount: 6 } })) },
      } } },
      restrictionsRaw: { restrictions: [{ marketplaceId: 'ATVPDKIKX0DER', conditionType: 'new_new',
        reasons: [{ reasonCode: 'NOT_ELIGIBLE', message: 'This category is prohibited from sale in the US.' }] }] },
    };
    const ingest = (receipt, preceding = []) => {
      writeFileSync(join(dir, 'packet.json'), JSON.stringify(receipt));
      const files = ['market.json', ...preceding, 'packet.json'];
      return ingestTrialSpecification({ profile_revision: 59, raw_receipt_files: files,
        candidates: [{ candidate, raw_receipt_files: files }] }, r59Profile, { baseDir: dir });
    };
    const { batch, scored } = ingest(bundle);
    const expected = extractSpApiFinalistCalibration(bundle);
    const cal = batch.candidates[0].sp_api_calibration;
    assert.equal(cal?.restrictions?.hard_category_ban, true);
    assert.deepEqual(cal.official_pkg, expected.official_pkg);
    assert.deepEqual(cal.fee_calibration, expected.fee_calibration);
    assert.equal(cal.fee_calibration_status, 'verified');
    assert.equal(scored.candidates[0].screening.status, 'excluded');
    const wrong = ingest({ ...bundle, asin: 'B0SYN00SP2' });
    assert.equal(wrong.batch.candidates[0].sp_api_calibration, undefined);
    writeFileSync(join(dir, 'other-marketplace.json'), JSON.stringify({ asin, restrictions: [
      { marketplaceId: 'A2EUQ1WTGCTBG2', reasons: [] },
    ] }));
    assert.equal(ingest(bundle, ['other-marketplace.json']).scored.candidates[0].screening.status, 'excluded');
  });
});

test('Slice 3A: Raw ASIN provenance guard, avgReturnRatio extraction (never returnRatio), SIF 3-tier bid extractor, and SP-API brand-vs-category classifier', () => {
  const rawPayloads = [
    {
      source_id: 'raw-ss-list',
      payload: {
        structuredContent: {
          data: {
            items: [
              { asin: 'B0RAW00001', parent: 'B0PAR00001', price: 65.00, monthlySales: 140 },
              { asin: 'B0RAW00002', parent: 'B0PAR00001', price: 65.00, monthlySales: 140 },
            ],
          },
        },
      },
    },
    {
      source_id: 'raw-mcp-text',
      payload: {
        content: [{ type: 'text', text: JSON.stringify({ top_asins: ['B0RAW00003'] }) }],
      },
    },
  ];

  const asinSet = extractVerifiedAsinSetFromRawPayloads(rawPayloads);
  assert.ok(asinSet.has('B0RAW00001'));
  assert.ok(asinSet.has('B0PAR00001'));
  assert.ok(asinSet.has('B0RAW00003'));
  assert.doesNotThrow(() => assertRawAsinProvenance(['B0RAW00001', 'B0RAW00003'], rawPayloads));
  assert.throws(() => assertRawAsinProvenance(['B0RAW00001', 'B0PHANTOM9'], rawPayloads), /B0PHANTOM9/);

  // SIF 3-tier progressive bid extraction: moves unbid 6-word query to long_tail_opportunistic_terms and uses cpc_raise_exact when cpc_fixed_exact is null
  const bidPlan = extractSifThreeTierBidPlan({
    evidence: ['ev-bids-1'],
    volume_period: '2026-10',
    selection_reason: 'Auto-extracted 3-tier bid plan',
    queries: [
      {
        query: 'under desk wire basket',
        monthly_searches: 1200,
        sif_row: {
          supporting_signals: {
            cpc_fixed_exact: null,
            cpc_raise_exact: 0.80,
            cpc_raise_exact_low: 0.60,
            cpc_raise_exact_high: 1.00,
          },
        },
      },
      {
        query: 'modular desk cable organizer tray clamp',
        monthly_searches: 210,
        sif_row: { supporting_signals: { cpc_fixed_exact: null, cpc_raise_exact: null } },
      },
    ],
  });
  assert.equal(bidPlan.entries.length, 1);
  assert.equal(bidPlan.entries[0].query, 'under desk wire basket');
  assert.equal(bidPlan.entries[0].sif.cpc_raise_exact, 0.80);
  assert.equal(bidPlan.long_tail_opportunistic_terms.length, 1);
  assert.equal(bidPlan.long_tail_opportunistic_terms[0].query, 'modular desk cable organizer tray clamp');

  // SP-API restriction classifier separates competitor brand-gating from category gating
  const spClass = classifySpApiRestrictionReasons([
    { reasonCode: 'NOT_ELIGIBLE', message: 'You need approval to list in this brand.' },
    { reasonCode: 'APPROVAL_REQUIRED', message: 'You need approval to list this product.' },
  ], { target_is_own_white_label: true });
  assert.equal(spClass.hard_category_ban, false);
  assert.equal(spClass.has_competitor_brand_gate, true);
  assert.match(spClass.white_label_note, /竞品品牌锁/);
});

test('Slice 3B: Stage-1 vs Stage-2 qualitative judgments unlock & paired seasonal off_peak + peak builder without root expected_primary_scenarios leak', () => {
  const baseCand = structuredClone(fixture.candidates[0]);
  const evId = baseCand.evidence[0].id;

  // Approved Step 5 fit evidence unlocks #14. An uninspected review rubric stays pending.
  const unlocked = resolveStage1QualitativeJudgments({
    evidence: [evId],
    spec_verification: {
      complete_set_verified: true,
      reason: '合成现货规格含完整组件与配件，无需开模即可覆盖目标买法。',
      evidence: [evId],
    },
    existing_solution_fit: {
      anchor: 3,
      reason: '核对套装与差评后，核心使用成立，锁扣仍有余隙。',
      evidence: [evId],
    },
    review_judge: null,
    rights_prescreen: {
      specific_design_rights: { status: 'no_public_hit_observed', summary: 'USPTO/Google Patents 初查未见同结构冲突。' },
      applicable_public_requirements: {
        status: 'needs_verification',
        frameworks_checked: ['Lacey_Act', 'CPSC'],
        summary: '涉及木质材料树种申报及常规物理安全核验路径。',
      },
    },
    market_seller_count: 2,
    reference_price_usd: 58.00,
  });
  assert.equal(unlocked.judgments.existing_solution_fit.anchor, 3);
  assert.equal(unlocked.judgments.feasible_light_differentiation.anchor, null);
  assert.equal(unlocked.judgments.specific_design_rights.anchor, 3);
  assert.equal(unlocked.judgments.applicable_public_requirements.anchor, null);
  assert.equal(unlocked.judgments.applicable_public_requirements.prescreen_completed, true);
  assert.equal(unlocked.judgments.applicable_public_requirements.sample_check_required, false);
  assert.ok(unlocked.objective_tags.includes('寡头高利·二阶段专利预警'));
  assert.ok(unlocked.objective_tags.includes('留存后二阶段实物细节专利复核'));

  // Incomplete kits cannot establish fitness.
  const specMismatch = resolveStage1QualitativeJudgments({
    evidence: [evId],
    spec_verification: {
      complete_set_verified: false,
      spec_conflict_reason: '合成测试报价仅含裸件，缺对标套装随附的收纳袋与彩盒。',
    },
    rights_prescreen: {
      specific_design_rights: { status: 'no_public_hit_observed', summary: 'No hit.' },
      applicable_public_requirements: { status: 'no_public_hit_observed', frameworks_checked: ['Lacey_Act'], summary: 'Lacey Act.' },
    },
  });
  assert.equal(specMismatch.judgments.existing_solution_fit.anchor, null);

  // 2) Paired seasonal builder: builds valid off_peak + companion peak with period-scoped expected_primary_scenarios and rejects duplicate stress IDs!
  const offScen = structuredClone(baseCand.economics.scenarios[0]);
  offScen.id = offScen.cost_ledger.id = 'sc-factory-1';
  offScen.cost_ledger.fee_context.sales = { from: '2027-02-01', through: '2027-09-30' };
  offScen.cost_ledger.fee_context.storage = { from: '2027-02-01', through: '2027-09-30' };
  offScen.cost_ledger.fee_context.inbound = { from: '2027-01-15', through: '2027-01-25' };
  for (const l of offScen.cost_ledger.lines.filter(x => x.fee_basis)) {
    l.fee_basis.effective_from = '2027-01-15';
    l.fee_basis.effective_through = l.id === 'fulfillment' ? '2027-10-14' : '2027-12-31';
  }

  const seasonalEcon = buildPairedSeasonalOperatingPeriods({
    saleable_unit: baseCand.economics.saleable_unit,
    off_peak_scenarios: [offScen],
    cubic_feet_per_unit: 0.25,
    average_inventory_days: 45,
    size_tier: 'large_standard',
    storage_evidence: offScen.cost_ledger.lines.find(l => l.id === 'storage').evidence,
  });
  assert.equal(Object.hasOwn(seasonalEcon, 'expected_primary_scenarios'), false, 'Must NEVER put root expected_primary_scenarios across periods');
  assert.equal(seasonalEcon.operating_periods.length, 2);

  const seasonalCand = structuredClone(baseCand);
  seasonalCand.id = 'cand-seasonal-ingested';
  seasonalCand.economics = seasonalEcon;
  const scoredSeasonal = scoreCandidate(seasonalCand, r59Profile);
  assert.equal(scoredSeasonal.qualification.counts_toward_target, true);
  assert.equal(scoredSeasonal.effective_disposition, 'seasonal_off_peak_qualifying');

  // Duplicate stress scenario IDs must throw TypeError
  assert.throws(() => buildPairedSeasonalOperatingPeriods({
    saleable_unit: baseCand.economics.saleable_unit,
    off_peak_scenarios: [offScen],
    cubic_feet_per_unit: 0.25,
    storage_evidence: offScen.cost_ledger.lines.find(l => l.id === 'storage').evidence,
    stress_scenarios: [
      { id: 'dup-stress-1', label: 'A', saleable_unit: baseCand.economics.saleable_unit, coherent: true, assumptions: ['a'], cost_ledger: offScen.cost_ledger },
      { id: 'dup-stress-1', label: 'B', saleable_unit: baseCand.economics.saleable_unit, coherent: true, assumptions: ['b'], cost_ledger: offScen.cost_ledger },
    ],
  }), /Duplicate stress_scenarios id/i);
});

function candidateAtPrice(id, asin, price) {
  const candidate = structuredClone(fixture.candidates[0]);
  candidate.id = id;
  Object.assign(candidate.screening.reference_price_usd, { target_variant_asin: asin, value: price });
  candidate.economics.scenarios[0].cost_ledger.price_usd = price;
  return candidate;
}

function recordSearch(store, account_scope, keyword, payload) {
  const { attempt_id } = store.reserveRequestAttempt({
    account_scope, params: { keyword }, provider: 'sellersprite', tool_name: 'product_research',
    observation_cutoff_date: '2026-11-22', estimated_ss_mcp_units: 1,
  });
  store.markAttemptInFlight(attempt_id);
  store.completeAttempt(attempt_id, { payload, ss_mcp_units: 1 });
}

test('Astra Round-1 & Round-2 Regressions (Raw Ingest): BLOCKER 4 cross-product ASIN swap, price-row & scenario-price provenance, outer RATE_LIMIT/NO_DATA envelope rejection, missing ledgerDbPath failure, and HIGH 5b contradictory exhausted bid guard', () => {
  withTempDir('r59-ingest-astra-', dir => {
    const ingestOne = (candidate, raw_receipt_files, { ledgerDbPath, ...spec } = {}) =>
      ingestTrialSpecification({
        profile_revision: 59, raw_receipt_files, candidates: [{ candidate, raw_receipt_files }], ...spec,
      }, r59Profile, { baseDir: dir, ledgerDbPath });

    // Failed envelopes and failed rows cannot supply verified prices, even if they contain items.
    const noisyPayloads = [
      { source_id: 'err-1', payload: { isError: true, content: [{ type: 'text', text: 'Failed lookup for B0ERR00001' }], structuredContent: { data: { items: [{ asin: 'B0ERR00002', price: 85.00 }] } } } },
      { source_id: 'nodata-1', payload: { code: 'OK', dataStatus: 'NO_DATA', items: [{ asin: 'B0NODATA01', price: 45 }] } },
      { source_id: 'nodata-nested', payload: { code: 'OK', dataStatus: 'NO_DATA', structuredContent: { data: { items: [{ asin: 'B0NODATA02', price: 85.00 }] } } } },
      { source_id: 'badcode-1', payload: { code: 'RATE_LIMIT', message: 'Throttled B0BADCODE1', items: [{ asin: 'B0BADCODE2', price: 45 }] } },
      { source_id: 'badcode-nested', payload: { code: 'RATE_LIMIT', structuredContent: { data: { items: [{ asin: 'B0BADCODE3', price: 85.00 }] } } } },
      { source_id: 'errobj-nested', payload: { error: { code: 'RATE_LIMIT', message: 'Throttled' }, structuredContent: { data: { items: [{ asin: 'B0ERROBJ01', price: 90.00 }] } } } },
      { source_id: 'ok-1', payload: { code: 'OK', items: [
        { asin: 'B0GOOD0001', price: 54.00 },
        { asin: 'B0ROWERR01', price: 54.00, resultStatus: 'error' },
        { title: 'Free text mentioning B0FREETXT1 without structured ASIN field', price: 54.00 },
      ] } },
    ];
    const cat = extractVerifiedAsinCatalogFromRawPayloads(noisyPayloads);
    assert.deepEqual([...cat.keys()], ['B0GOOD0001']);

    const alpha = ['alpha-receipt.json'];
    const beta = ['beta-receipt.json'];
    const cAlpha = candidateAtPrice('cand-alpha', 'B0ALPHA001', 42);
    const cBeta = candidateAtPrice('cand-beta', 'B0BETAA001', 54);
    const alphaPayload = { code: 'OK', items: [{ asin: 'B0ALPHA001', price: 42 }] };
    writeFileSync(join(dir, alpha[0]), JSON.stringify(alphaPayload));
    writeFileSync(join(dir, beta[0]), JSON.stringify({ code: 'OK', items: [{ asin: 'B0BETAA001', price: 54 }] }));

    assert.throws(() => ingestTrialSpecification({
      profile_revision: 59, candidates: [{ candidate: cAlpha }],
    }, r59Profile, { baseDir: dir }), /raw_receipt_files/i);

    // Reversing a batch cannot move an ASIN or a price between candidates.
    const ingestPair = (second, files, reverse) => {
      const candidates = [{ candidate: cAlpha, raw_receipt_files: alpha }, { candidate: second, raw_receipt_files: files }];
      return ingestTrialSpecification({
        profile_revision: 59, raw_receipt_files: reverse ? [...beta, ...alpha] : [...alpha, ...beta],
        candidates: reverse ? candidates.toReversed() : candidates,
      }, r59Profile, { baseDir: dir });
    };
    const swapped = candidateAtPrice('cand-beta', 'B0ALPHA001', 54);
    for (const reverse of [false, true]) {
      const pair = ingestPair(cBeta, beta, reverse);
      assert.equal(pair.verified_raw_asin_count, 2);
      assert.deepEqual(pair.per_candidate_verified_asin_counts, { 'cand-alpha': 1, 'cand-beta': 1 });
      assert.throws(() => ingestPair(swapped, beta, reverse), /B0ALPHA001/);
      assert.throws(() => ingestPair(swapped, [...beta, ...alpha], reverse), /price-binding violation/i);
    }

    // The receipt must also support the scenario price independently of the screening price.
    const scenarioAt = (price, asin) => {
      const candidate = structuredClone(cAlpha);
      const scenario = candidate.economics.scenarios[0];
      scenario.cost_ledger.price_usd = price;
      if (asin) scenario.price_anchor = { ...candidate.screening.reference_price_usd, value: price, target_variant_asin: asin };
      return candidate;
    };
    assert.throws(() => ingestOne(scenarioAt(85, 'B0ALPHA001'), alpha), /Scenario price provenance violation/i);
    assert.throws(() => ingestOne(cAlpha, alpha, {
      expected_raw_sha256s: { [alpha[0]]: '0'.repeat(64) },
    }), /SHA-256 mismatch/i);
    assert.throws(() => ingestOne(cAlpha, alpha, {
      ledgerDbPath: join(dir, 'does-not-exist.sqlite'),
    }), /Specified ledger_db_path does not exist/i);

    // Only a completed ledger entry proves the receipt's provenance.
    const dbPath = join(dir, 'ledger-verify.sqlite');
    const st = openSelectionStore(dbPath);
    st.close();
    const unloggedOut = ingestOne(cAlpha, alpha, { ledgerDbPath: dbPath });
    assert.equal(unloggedOut.ledger_provenance_verified, false);
    assert.deepEqual(unloggedOut.unmatched_ledger_receipt_files, ['alpha-receipt.json']);

    const stWrite = openSelectionStore(dbPath);
    recordSearch(stWrite, 'test-scope', 'modular desk tray', alphaPayload);
    stWrite.close();

    // The image contains ASIN-shaped Base64 fragments.
    const cAlphaWithRaster = structuredClone(cAlpha);
    cAlphaWithRaster.concept_image_data_uri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB+B0EGJ8EN9V/+b0egj8eN9V==';
    const verifiedRasterOut = ingestOne(cAlphaWithRaster, alpha, { ledgerDbPath: dbPath });
    assert.equal(verifiedRasterOut.ledger_provenance_verified, true);
    assert.equal(verifiedRasterOut.per_candidate_verified_asin_counts['cand-alpha'], 1);

    // All declared active scenarios must reach seasonal pairing.
    const offSc = structuredClone(fixture.candidates[0].economics.scenarios[0]);
    offSc.id = offSc.cost_ledger.id = 'sc-pass-50pct';
    offSc.quote_id = 'q-1';
    assert.throws(() => buildPairedSeasonalOperatingPeriods({
      saleable_unit: '1 unit',
      off_peak_scenarios: [offSc],
      declared_off_peak_scenario_ids: ['sc-pass-50pct', 'sc-omitted-17pct'],
      cubic_feet_per_unit: 0.25,
    }), /omitted active declared off-peak scenario/i);

    // Exhausted queries score zero. Contradictory bid evidence remains unresolved.
    const bidEvidence = [fixture.candidates[0].bids.evidence[0]];
    const scoreBids = bids => {
      const candidate = structuredClone(fixture.candidates[0]);
      candidate.bids = bids;
      return scoreCandidate(candidate, r59Profile).items.find(i => i.id === 'relevant_purchase_entry_bid');
    };
    const plan = queries => extractSifThreeTierBidPlan({ evidence: bidEvidence, volume_period: '2026-10', queries });
    const exhaustedPlan = plan([
      { query: 'obscure wood holder', monthly_searches: 400, all_tiers_exhausted: true },
      { query: 'niche tool tray', monthly_searches: 300, all_tiers_exhausted: true },
    ]);
    assert.equal(exhaustedPlan.unbid_after_all_tiers, true);
    const zero = scoreBids(exhaustedPlan);
    assert.equal(zero.status, 'scored');
    assert.equal(zero.score, 0);

    const contradictory = plan([{
      query: 'contradictory query', monthly_searches: 500, all_tiers_exhausted: true,
      sif_row: { supporting_signals: { cpc_fixed_exact: 0.60 } },
    }]);
    contradictory.single_entry_support = { status: 'verified', reason: 'Sole term', evidence: bidEvidence };
    assert.equal(scoreBids(contradictory).status, 'needs_evidence');

    const fourMain = plan(['main one', 'main two', 'main three', 'main four'].map(query => ({
      query, monthly_searches: 500, sif_row: { supporting_signals: { cpc_fixed_exact: 0.65 } },
    })));
    assert.equal(scoreBids(fourMain).status, 'scored');

    // A $290 bundle on the same page is not a $290 price for the $42 target.
    const mixedPage = ['mixed-page-receipt.json'];
    const mixedPayload = {
      code: 'OK',
      items: [
        { asin: 'B0ALPHA001', price: 42.00, fulfillment: 'FBA', monthlySales: 120, availableDate: '2025-04-01' },
        { asin: 'B0PEER0002', price: 40.00, fulfillment: 'FBA', monthlySales: 110, availableDate: '2025-05-01' },
        { asin: 'B0PEER0003', price: 44.00, fulfillment: 'FBA', monthlySales: 95, availableDate: '2025-03-10' },
        { asin: 'B0PEER0004', price: 39.00, fulfillment: 'FBA', monthlySales: 90, availableDate: '2025-06-01' },
        { asin: 'B0PEER0005', price: 43.00, fulfillment: 'FBA', monthlySales: 80, availableDate: '2025-02-01' },
        { asin: 'B0PEER0006', price: 41.00, fulfillment: 'FBA', monthlySales: 75, availableDate: '2025-04-15' },
        { asin: 'B0PEER0007', price: 45.00, fulfillment: 'FBA', monthlySales: 70, availableDate: '2025-05-20' },
        { asin: 'B0MEGA9999', price: 290.00, fulfillment: 'FBA', monthlySales: 35, availableDate: '2025-01-10' }, // unrelated mega-bundle!
      ],
    };
    writeFileSync(join(dir, mixedPage[0]), JSON.stringify(mixedPayload));
    assert.throws(() => ingestOne(scenarioAt(290), mixedPage), /Scenario price provenance violation/i);

    const cHijackBundleAnchor = scenarioAt(290, 'B0MEGA9999');
    cHijackBundleAnchor.screening.reference_price_usd.supported_price_range = [42, 290];
    // r58 fails at profile validation. A sourced r59 bundle needs an explicit review note.
    const r58LegacyProfile = structuredClone(r59Profile);
    r58LegacyProfile.revision = 58;
    if (r58LegacyProfile.workflow?.scoring_and_ordering) r58LegacyProfile.workflow.scoring_and_ordering.revision = 58;
    assert.throws(() => ingestTrialSpecification({
      profile_revision: 58,
      raw_receipt_files: ['mixed-page-receipt.json'],
      candidates: [{ candidate: structuredClone(cHijackBundleAnchor), raw_receipt_files: ['mixed-page-receipt.json'] }],
    }, r58LegacyProfile, { baseDir: dir }), TypeError);

    const expectBundleNote = (candidate, files) => {
      const [result] = ingestOne(candidate, files).batch.candidates;
      assert.ok(result.review_notes.some(n => n.kind === 'AMBER_BUNDLE_PRICE_CHECK'), candidate.id);
    };
    expectBundleNote(cHijackBundleAnchor, mixedPage);

    // Two persisted factory quotes let the following checks validate the actual quoted costs.
    const dbMatrixPath = join(dir, 'matrix-verify.sqlite');
    const stMat = openSelectionStore(dbMatrixPath);
    const matReceiptPayload = { code: 'OK', items: [{ asin: 'B0MAT00001', price: 40 }, { asin: 'B0MAT00002', price: 55 }] };
    recordSearch(stMat, 'mat-scope', 'matrix test', matReceiptPayload);
    writeFileSync(join(dir, 'mat-receipt.json'), JSON.stringify(matReceiptPayload));
    const matrix = (candidate, as_of_date) => ingestOne(candidate, ['mat-receipt.json'], {
      ledgerDbPath: dbMatrixPath, as_of_date,
    });
    const addForm = (store, form_id, product_family_key, label, buyer_task = 'T') => {
      store.upsertCandidateForm({
        form_id, product_family_key, label, buyer_task,
        saleable_set_composition: [{ component_id: 'item', qty_per_saleable_set: 1 }],
      });
    };
    const addQuote = (store, { number, price, freight, ...quote }) => {
      store.recordSourcingQuote1688(makeSingleSkuCheckout({
        fx_cny_per_usd: 7.2, observed_at: '2026-11-22T10:00:00Z',
        pkg: { length_in: 12, width_in: 8, height_in: 4, unit_weight_lb: 1.5 },
        sku: { component_id: 'item', offer_id: 'o' + number, sku_id: 's' + number, moq_qty: 10, unit_price_cny: price },
        domestic_freight_cny_total: freight, ...quote,
      }));
    };
    addForm(stMat, 'cand-db-matrix', 'db-matrix', 'DB matrix form', 'Task');
    addQuote(stMat, {
      form_id: 'cand-db-matrix', quote_id: 'q-mat-1', raw_readback_ref: 'ev-m1', number: 1, price: 35, freight: 200,
    });
    addQuote(stMat, {
      form_id: 'cand-db-matrix', quote_id: 'q-mat-2', raw_readback_ref: 'ev-m2', number: 2, price: 130, freight: 800,
      keep_parallel_spec: true, observed_at: '2026-11-22T10:05:00Z',
    });
    stMat.close();

    // A supported price range cannot override a different buyer task.
    const smallPage = ['small-page-bundle.json'];
    writeFileSync(join(dir, smallPage[0]), JSON.stringify({
      code: 'OK',
      items: [
        { asin: 'B0TARG0040', price: 40.00, fulfillment: 'FBA', monthlySales: 100, availableDate: '2025-04-01' },
        { asin: 'B0PEER0041', price: 41.00, fulfillment: 'FBA', monthlySales: 90, availableDate: '2025-04-01' },
        { asin: 'B0DIFF0049', price: 49.99, fulfillment: 'FBA', monthlySales: 50, availableDate: '2025-04-01' },
        { asin: 'B0MEGA0290', price: 290.00, fulfillment: 'FBA', monthlySales: 30, availableDate: '2025-04-01' },
      ],
    }), 'utf8');
    const anchor = (candidate, value, target_variant_asin, scenario = candidate.economics.scenarios[0]) => {
      scenario.price_anchor = {
        ...structuredClone(fixture.candidates[1].economics.scenarios[1].price_anchor),
        value, target_variant_asin, evidence: candidate.screening.reference_price_usd.evidence,
      };
      scenario.cost_ledger.price_usd = value;
    };
    const cValRangeHijack = candidateAtPrice('cand-valrange-hijack', 'B0TARG0040', 40);
    delete cValRangeHijack.screening.reference_price_usd.value;
    cValRangeHijack.screening.reference_price_usd.value_range = [40.00, 290.00];
    cValRangeHijack.screening.reference_price_usd.coherent = true;
    cValRangeHijack.screening.reference_price_usd.range_basis = 'synthetic range';
    anchor(cValRangeHijack, 290, 'B0MEGA0290');
    expectBundleNote(cValRangeHijack, smallPage);

    const cExclTaskHijack = candidateAtPrice('cand-excl-task-hijack', 'B0TARG0040', 40);
    cExclTaskHijack.newcomer_cohort.market_reference.families[4] = {
      family_id: 'FAM-DIFF',
      asin: 'B0DIFF0049',
      comparability_verdict: 'excluded_different_task',
      reason: 'Different mechanism',
      evidence: cExclTaskHijack.screening.reference_price_usd.evidence,
      units_30d: { value: 50, unit: 'units', evidence: cExclTaskHijack.screening.reference_price_usd.evidence },
    };
    cExclTaskHijack.screening.reference_price_usd.supported_price_range = [40, 41];
    anchor(cExclTaskHijack, 49.99, 'B0DIFF0049');
    assert.throws(() => ingestOne(cExclTaskHijack, smallPage), /excluded_different_task|supported_price_range/i);

    // Every selling price must use the cost of its own complete quote.
    const pricedKit = candidateAtPrice('cand-db-matrix', 'B0MAT00001', 40);
    pricedKit.screening.reference_price_usd.supported_price_range = [40, 55];
    pricedKit.screening.reference_price_usd.note = 'Peers B0MAT00001 and B0MAT00002';
    const [baseScenario] = pricedKit.economics.scenarios;
    const scenarios = [40, 55].flatMap(price => [35, 130].map((cost, i) => {
      const row = structuredClone(baseScenario);
      row.id = row.cost_ledger.id = `t-${price}-${i + 1}`;
      row.quote_id = `q-mat-${i + 1}`;
      anchor(pricedKit, price, price === 40 ? 'B0MAT00001' : 'B0MAT00002', row);
      row.cost_ledger.fx_cny_per_usd = 7.2;
      row.cost_ledger.lines.find(l => l.id === 'procurement').amount_usd = cost / 7.2;
      row.cost_ledger.lines.find(l => l.id === 'domestic_freight').amount_usd = 2 / 7.2;
      return row;
    }));
    pricedKit.economics.expected_primary_scenarios = scenarios.map(({ id }) => ({ id, status: 'active' }));
    for (const order of [scenarios, scenarios.toReversed()]) {
      pricedKit.economics.scenarios = order;
      assert.equal(matrix(pricedKit).batch.candidates[0].economics.scenarios.length, 4);
      const swappedCost = structuredClone(pricedKit);
      const other = swappedCost.economics.scenarios.find(s => s.quote_id === 'q-mat-2');
      other.cost_ledger.lines.find(l => l.id === 'procurement').amount_usd = 35 / 7.2;
      assert.throws(() => matrix(swappedCost), /disagrees with persisted SQLite 1688 quote "q-mat-2"/i);
    }

    const stExtra = openSelectionStore(dbMatrixPath);
    addForm(stExtra, 'cand-1q-only', '1qo', '1QO');
    addQuote(stExtra, {
      form_id: 'cand-1q-only', quote_id: 'q-1q-lose', raw_readback_ref: 'ev-1ql',
      number: 1, price: 180, freight: 720,
    });
    addForm(stExtra, 'cand-partial-ui', 'pui', 'PUI');
    addQuote(stExtra, {
      form_id: 'cand-partial-ui', quote_id: 'q-partial-ui', raw_readback_ref: 'ev-pui',
      number: 2, price: 40.32, freight: 576,
      // The settlement bar is visible but the ordered quantity has not been confirmed.
      ui_readback: { logged_in: true, viewport_width_px: 1440, selected_sku_row_visible: true, settlement_bar_visible: true },
    });
    addForm(stExtra, 'cand-expired-plus-fresh', 'epf', 'EPF');
    addQuote(stExtra, {
      form_id: 'cand-expired-plus-fresh', quote_id: 'q-old-exp', raw_readback_ref: 'ev-exp',
      number: 3, price: 180, freight: 720,
      observed_at: '2026-10-01T10:00:00Z', expires_at: '2026-10-15T10:00:00Z',
    });
    addQuote(stExtra, {
      form_id: 'cand-expired-plus-fresh', quote_id: 'q-now-fresh', raw_readback_ref: 'ev-fr',
      number: 4, price: 40.32, freight: 576,
      observed_at: '2026-11-12T10:00:00Z', expires_at: '2026-12-22T10:00:00Z',
    });
    // A pre-migration verified row carried a freight total without a declared landed basis.
    stExtra.db.prepare(`UPDATE sourcing_quotes_1688 SET order_plan_json =
      json_remove(order_plan_json, '$.pricing_basis', '$.domestic_freight_advisory_cny_total')
      WHERE quote_id = ?`).run('q-now-fresh');
    const historical = stExtra.getQuoteById('q-now-fresh');
    assert.equal(historical.pricing_basis, 'bare_goods_1688');
    assert.equal(historical.domestic_freight_advisory_cny_total, 576);
    stExtra.close();

    const cFake1Q = candidateAtPrice('cand-1q-only', 'B0MAT00001', 40);
    cFake1Q.economics.scenarios[0].quote_id = 'q-invented-win';
    assert.throws(() => matrix(cFake1Q), /unknown or expired quote_id/i);

    const cPartialUi = candidateAtPrice('cand-partial-ui', 'B0MAT00001', 40);
    cPartialUi.economics.scenarios[0].quote_id = 'q-partial-ui';
    cPartialUi.economics.scenarios[0].cost_ledger.fx_cny_per_usd = 7.2;
    assert.throws(() => matrix(cPartialUi), /incomplete ui_readback/i);

    const cExpFresh = candidateAtPrice('cand-expired-plus-fresh', 'B0MAT00001', 40);
    cExpFresh.economics.scenarios[0].quote_id = 'q-now-fresh';
    cExpFresh.economics.scenarios[0].cost_ledger.fx_cny_per_usd = 7.2;
    cExpFresh.economics.scenarios[0].cost_ledger.order_units = 100;
    cExpFresh.economics.scenarios[0].cost_ledger.lines.find(l => l.id === 'procurement').amount_usd = 5.60;
    cExpFresh.economics.scenarios[0].cost_ledger.lines.find(l => l.id === 'domestic_freight').amount_usd = 0.80;
    const okExpFresh = matrix(cExpFresh, '2026-11-13');
    const replayLedger = okExpFresh.batch.candidates[0].economics.scenarios[0].cost_ledger;
    assert.equal(replayLedger.lines.find(l => l.id === 'domestic_freight').amount_usd, 0);
    assert.equal(okExpFresh.scored.summary.qualifying, 1, 'Expired quote must not falsely block valid fresh quote');

    // Recomputing the costs at 7.4 cannot silently change the original quoted rate of 7.2.
    const cStaleFx = structuredClone(cExpFresh);
    cStaleFx.economics.scenarios[0].cost_ledger.fx_cny_per_usd = 7.4;
    cStaleFx.economics.scenarios[0].cost_ledger.lines.find(l => l.id === 'procurement').amount_usd = Number((40.32 / 7.4).toFixed(6));
    cStaleFx.economics.scenarios[0].cost_ledger.lines.find(l => l.id === 'domestic_freight').amount_usd = Number((5.76 / 7.4).toFixed(6));
    assert.throws(() => matrix(cStaleFx, '2026-11-13'), /fx_cny_per_usd.*conflicts/i);

    // The effective cutoff includes newer observations, even with a backdated batch.
    const cFutureObsBackdate = structuredClone(cExpFresh);
    cFutureObsBackdate.evidence.push({ id: 'ev-jan-obs', source: 'Observed Jan 2027', observed_at: '2027-01-10' });
    for (const [candidate, cutoff] of [[cExpFresh, '2027-01-10'], [cFutureObsBackdate, '2026-11-13']]) {
      const expired = matrix(candidate, cutoff);
      assert.equal(expired.isolated_candidates.length, 1, cutoff);
      assert.match(expired.isolated_candidates[0].reason, /expired as of 2027-01-10/i, cutoff);
      assert.equal(expired.scored.candidates[0].qualification.counts_toward_target, false, cutoff);
      assert.equal(expired.scored.candidates[0].queue, 'pending', cutoff);
    }

    // Neither prose nor a price on a mixed-category page proves a comparable price.
    const mixedCatReceiptPath = join(dir, 'mixed-cat-detail.json');
    const mixedCatPayload = {
      code: 'OK',
      items: [
        { asin: 'B0TARG0040', price: 39.99, categoryId: 'arts-crafts', fulfillment: 'FBA', availableDate: '2025-01-01' },
        { asin: 'B0DIFF0049', price: 49.99, categoryId: 'arts-crafts', fulfillment: 'FBA', availableDate: '2025-01-01' },
        { asin: 'B0TOYS0065', price: 64.69, categoryId: 'toys-and-games', fulfillment: 'FBA', availableDate: '2025-01-01' },
        { asin: 'B0TOYS0088', price: 88.00, categoryId: 'toys-and-games', fulfillment: 'FBA', availableDate: '2025-01-01' },
        { asin: 'B0KITC0052', price: 51.99, categoryId: 'kitchen', fulfillment: 'FBA', availableDate: '2025-01-01' },
      ],
    };
    writeFileSync(mixedCatReceiptPath, JSON.stringify(mixedCatPayload));
    const twoRowBundlePath = join(dir, 'two-row-bundle.json');
    writeFileSync(twoRowBundlePath, JSON.stringify({
      code: 'OK',
      items: [
        { asin: 'B0TARG0040', price: 39.99, fulfillment: 'FBA', monthlySales: 100, availableDate: '2025-01-01' },
        { asin: 'B0MEGA0290', price: 289.99, fulfillment: 'FBA', monthlySales: 40, availableDate: '2025-01-01' },
      ],
    }));

    const mixedDetail = ['mixed-cat-detail.json'];
    const cProseWall = candidateAtPrice('cand-prose-wall', 'B0TARG0040', 39.99);
    cProseWall.screening.reference_price_usd.supported_price_range = [39.99, 49.99];
    cProseWall.economics.scenarios[0].cost_ledger.price_usd = 49.99;
    cProseWall.economics.scenarios[0].label = 'Cross-check excluded wall-mount rack B0DIFF0049 at $49.99';
    assert.throws(() => ingestOne(cProseWall, mixedDetail), /Scenario price provenance violation/i);

    const cMixedQuantile = candidateAtPrice('cand-mixed-quantile', 'B0TARG0040', 39.99);
    cMixedQuantile.screening.reference_price_usd.supported_price_range = [39.99, 64.69];
    cMixedQuantile.economics.scenarios[0].cost_ledger.price_usd = 64.69;
    cMixedQuantile.economics.scenarios[0].label = 'Standard scenario';
    assert.throws(() => ingestOne(cMixedQuantile, mixedDetail), /Scenario price provenance violation/i);

    const cCrossCatAnchor = structuredClone(cMixedQuantile);
    cCrossCatAnchor.economics.scenarios[0].price_anchor = {
      value: 64.69,
      target_variant_asin: 'B0TOYS0065',
      evidence: cMixedQuantile.screening.reference_price_usd.evidence,
    };
    assert.throws(() => ingestOne(cCrossCatAnchor, mixedDetail), /disjoint from candidate category/i);

    const bundleFiles = ['two-row-bundle.json'];
    const cTwoRowExcluded = candidateAtPrice('cand-2row-excl', 'B0MEGA0290', 289.99);
    cTwoRowExcluded.newcomer_cohort.market_reference.families.push({
      family_id: 'fam-excl-bundle',
      asin: 'B0MEGA0290',
      comparability_verdict: 'excluded_different_task',
      units_30d: { value: 40, unit: 'units', evidence: cTwoRowExcluded.screening.reference_price_usd.evidence },
    });
    assert.throws(() => ingestOne(cTwoRowExcluded, bundleFiles), /excluded_different_task/i);

    // Period names must not decide which scenario price requires evidence.
    const cRenamedSeasonal = candidateAtPrice('cand-renamed-peak-months', 'B0TARG0040', 39.99);
    cRenamedSeasonal.economics.scenarios[0].cost_ledger.price_usd = 40;
    const paired = buildPairedSeasonalOperatingPeriods({
      saleable_unit: '1 unit',
      off_peak_scenarios: [structuredClone(cRenamedSeasonal.economics.scenarios[0])],
      cubic_feet_per_unit: 0.25,
      size_tier: 'large_standard',
      storage_evidence: [cRenamedSeasonal.screening.reference_price_usd.evidence[0]],
    });
    paired.operating_periods[0].id = 'peak'; // adversarial rename of [2..9] off-peak period!
    paired.operating_periods[0].scenarios[0].cost_ledger.price_usd = 289.99;
    paired.operating_periods[1].id = 'holiday';
    cRenamedSeasonal.economics = paired;
    assert.throws(() => ingestOne(cRenamedSeasonal, bundleFiles), /Scenario price provenance violation/i);

    const perRowCat = extractVerifiedAsinCatalogFromRawPayloads([{
      structuredContent: { data: { items: [{ asin: 'B0ROWERR99', price: 64.69, error: { code: 'RATE_LIMIT' } }] } },
    }]);
    assert.equal(perRowCat.size, 0, 'Per-row error object must not enter verified ASIN catalog');

    // End-to-end return parity uses the candidate's own leaf, even with multiple demand receipts.
    const leaf = ['synth-leaf-demand.json', 'synth-peer-list.json'];
    const withOtherLeaf = [...leaf, 'synth-other-demand.json'];
    const writeReceipt = (file, data) => writeFileSync(join(dir, file), JSON.stringify({ structuredContent: { data } }));
    writeReceipt(leaf[0], { nodePath: 'Dept:Sub:99900101', ratioComparison: { avgReturnRatio: 3.10, returnRatio: 6.20 } });
    writeReceipt(leaf[1], { items: [{ asin: 'B0TARG0040', price: 39.99, fulfillment: 'FBA', monthlySales: 120, availableDate: '2025-01-01' }] });
    writeReceipt(withOtherLeaf[2], { nodePath: 'Dept:99900000', ratioComparison: { avgReturnRatio: 3.10, returnRatio: 3.10 } });
    const cSmuggledDept = candidateAtPrice('cand-smuggled-dept-return', 'B0TARG0040', 39.99);
    cSmuggledDept.newcomer_cohort.relevant_bsr_node = '99900101';
    cSmuggledDept.metrics.low_return_preference.value = 0.031;
    for (const files of [leaf, withOtherLeaf]) {
      assert.throws(() => ingestOne(cSmuggledDept, files), /leaf-first return-rate parity violation/i, files.join(', '));
    }

    // The return metric and both loss inputs must refer to the same leaf.
    const sameLeaf = structuredClone(cSmuggledDept);
    sameLeaf.metrics.low_return_preference.value = 0.062;
    const ledger = sameLeaf.economics.scenarios[0].cost_ledger;
    ledger.refund_fraction = ledger.physical_return_fraction = 0.062;
    assert.doesNotThrow(() => ingestOne(sameLeaf, withOtherLeaf));
    for (const field of ['refund_fraction', 'physical_return_fraction']) {
      ledger[field] = 0.031;
      assert.throws(() => ingestOne(sameLeaf, withOtherLeaf.toReversed()), new RegExp(field + '.*disagrees', 'i'));
      ledger[field] = 0.062;
    }
  });
});

test('Batch A1 Req 4 & Astra #2/#11: Keepa newcomer review jump/drop provenance, multi-receipt merge, and strict quantile raw-ingest', () => {
  const ts = ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05'];
  const jumpDropPayload = {
    asin: 'B0SYNREV01',
    keepa_trend: { ts, series: { price: [45, 45, 45, 45, 45], reviews: [2, 3, 35, 32, 36] } },
  };
  const parsed = parseSellerSpriteKeepaPayload(jumpDropPayload, { age_days: 45, as_of_date: STAGE4_AS_OF_DATE });
  assert.equal(parsed.review_trajectory.has_jump_event, true);
  assert.equal(parsed.review_trajectory.has_drop_event, true);
  assert.equal(parsed.review_trajectory.newcomer_review_anomaly_hint, true);
  const bigJump = parsed.review_trajectory.events.find(e => e.direction === 'jump' && e.delta === 32);
  assert.deepEqual(
    {
      direction: bigJump?.direction, delta: bigJump?.delta, from_count: bigJump?.from_count, to_count: bigJump?.to_count,
      date_from: bigJump?.date_from, date_to: bigJump?.date_to, asin: bigJump?.asin,
    },
    { direction: 'jump', delta: 32, from_count: 3, to_count: 35, date_from: '2026-10-02', date_to: '2026-10-03', asin: 'B0SYNREV01' },
  );
  const dropEv = parsed.review_trajectory.events.find(e => e.direction === 'drop' && e.delta === -3);
  assert.equal(dropEv?.from_count, 35);
  assert.equal(dropEv?.to_count, 32);
  assert.equal(dropEv?.date_from, '2026-10-03');
  assert.equal(dropEv?.date_to, '2026-10-04');
  assert.equal(dropEv?.asin, 'B0SYNREV01');

  const undatedJump = parseSellerSpriteKeepaPayload({
    asin: 'B0SYNREV02', series: { price: [45, 45, 45], reviews: [2, 3, 35] },
  }, { age_days: 30 });
  assert.equal(undatedJump.review_trajectory.has_jump_event, true);
  assert.equal(undatedJump.review_trajectory.newcomer_review_anomaly_hint, false);
  assert.equal(undatedJump.review_trajectory.events[0].date_from, null);
  assert.equal(undatedJump.review_trajectory.events[0].date_to, null);

  const jumpOnlyPayload = {
    asin: 'B0SYNREV03',
    keepa_trend: { ts: ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04'], series: { price: [45, 45, 45, 45], reviews: [2, 3, 35, 36] } },
  };
  withTempDir('batch-a1-rev-', tmpDir => {
    writeFileSync(join(tmpDir, 'keepa-jump-drop.json'), JSON.stringify(jumpDropPayload), 'utf8');
    writeFileSync(join(tmpDir, 'keepa-jump-only.json'), JSON.stringify(jumpOnlyPayload), 'utf8');
    const ingested = ingestTrialSpecification({
      profile_revision: 59,
      as_of_date: STAGE4_AS_OF_DATE,
      raw_receipt_files: ['keepa-jump-drop.json', 'keepa-jump-only.json'],
      candidates: [{
        id: 'cand-syn-rev-jump',
        label: 'Synthetic Review Jump Candidate',
        newcomer_cohort: {
          members: [
            { asin: 'B0SYNREV01', parent_asin: 'P0SYNREV01', age_days: 45, monthly_units: 95, rating: 4.5, reviews: 36 },
            { asin: 'B0SYNREV03', parent_asin: 'P0SYNREV03', age_days: 40, monthly_units: 80, rating: 4.6, reviews: 36 },
          ],
        },
        peer_listings: [
          { asin: 'B0SYNLEG99', title: 'Bare Legacy Peer', fulfillment: 'FBA', price_usd: 49.00, monthly_units: 120, age_days: 400, keepa_90d_steady: true },
        ],
      }],
    }, r59Profile, { baseDir: tmpDir });
    const member = ingested.batch.candidates[0].newcomer_cohort.members[0];
    assert.equal(member.keepa_review_jump_detected, true);
    assert.equal(member.keepa_review_drop_detected, true);
    assert.ok(Array.isArray(member.keepa_review_anomaly_events) && member.keepa_review_anomaly_events.length === 4);
    assert.equal(member.keepa_review_anomaly_summary?.asin, 'B0SYNREV01');
    assert.equal(member.keepa_review_anomaly_summary?.parent_asin, 'P0SYNREV01');
    assert.equal(member.keepa_review_anomaly_summary?.has_jump, true);
    assert.equal(member.keepa_review_anomaly_summary?.has_drop, true);
    assert.equal(member.keepa_review_anomaly_summary?.max_jump_delta, 32);
    assert.equal(member.keepa_review_anomaly_summary?.max_drop_delta, -3);
    assert.equal(member.keepa_review_anomaly_summary?.largest_jump?.delta, 32);
    assert.equal(member.keepa_review_anomaly_summary?.largest_drop?.delta, -3);
    assert.match(member.keepa_review_anomaly_summary?.note_zh ?? '', /\+32/);
    assert.match(member.keepa_review_anomaly_summary?.note_zh ?? '', /-3/);

    const jumpOnlyMember = ingested.batch.candidates[0].newcomer_cohort.members[1];
    assert.equal(jumpOnlyMember.keepa_review_jump_detected, true);
    assert.equal(jumpOnlyMember.keepa_review_drop_detected, undefined);
    assert.equal(jumpOnlyMember.keepa_review_anomaly_summary?.has_jump, true);
    assert.equal(jumpOnlyMember.keepa_review_anomaly_summary?.has_drop, false);
    assert.equal(jumpOnlyMember.keepa_review_anomaly_summary?.max_jump_delta, 32);
    assert.equal(jumpOnlyMember.keepa_review_anomaly_summary?.max_drop_delta, 0);
    assert.equal(jumpOnlyMember.keepa_review_anomaly_summary?.largest_drop, null);
    assert.equal(ingested.batch.candidates[0].price_band_analysis?.mature_regular_band, null);

    // Equal-ASIN multi-receipt review merge (order-invariant) & strict quantile
    const revOnly = { asin: 'B0SYNMRG01', keepa_trend: { ts: ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04'], series: { price: [45, 45, 45, 45], reviews: [0, null, 5, 1] } } };
    const priceOnly = makeDatedKeepaReceipt({ asin: 'B0SYNMRG01', startDate: '2026-08-30', days: 90, priceUsd: 45.00 });
    writeFileSync(join(tmpDir, 'rev-only.json'), JSON.stringify(revOnly), 'utf8');
    writeFileSync(join(tmpDir, 'price-only.json'), JSON.stringify(priceOnly), 'utf8');
    const makeSpec = files => ({
      profile_revision: 59, as_of_date: STAGE4_AS_OF_DATE, raw_receipt_files: files,
      candidates: [{
        id: 'cand-mrg', label: 'Multi Receipt Merge',
        newcomer_cohort: {
          members: [
            { asin: 'B0SYNMRG01', parent_asin: 'P0SYNMRG01', age_days: 45, monthly_units: 80, rating: 4.5, reviews: 1, keepa_review_drop_detected: false, keepa_review_jump_detected: false, keepa_review_anomaly_events: [], keepa_review_anomaly_summary: {} },
            { asin: 'B0SYNMRG01', parent_asin: 'P0SYNMRG01', age_days: 45, monthly_units: 80, rating: 4.5, reviews: 1, keepa_review_anomaly_events: [{ direction: 'jump', delta: 1, from_count: 0, to_count: 1, date_from: '2026-10-01', date_to: '2026-10-02', asin: 'B0SYNMRG01' }] },
          ],
        },
      }],
    });
    const orderAB = ingestTrialSpecification(makeSpec(['rev-only.json', 'price-only.json']), r59Profile, { baseDir: tmpDir });
    const orderBA = ingestTrialSpecification(makeSpec(['price-only.json', 'rev-only.json']), r59Profile, { baseDir: tmpDir });
    for (const run of [orderAB, orderBA]) {
      const m0 = run.batch.candidates[0].newcomer_cohort.members[0];
      assert.equal(m0.keepa_review_jump_detected, true);
      assert.equal(m0.keepa_review_drop_detected, true);
      assert.equal(m0.keepa_review_anomaly_events.length, 2);
      assert.equal(m0.keepa_review_anomaly_summary.max_jump_delta, 5);
      assert.equal(m0.keepa_review_anomaly_summary.max_drop_delta, -4);
      const m1 = run.batch.candidates[0].newcomer_cohort.members[1];
      assert.equal(m1.keepa_review_anomaly_summary.event_count, 1);
      assert.equal(m1.keepa_review_anomaly_summary.max_jump_delta, 1);
    }

    writeFileSync(join(tmpDir, 'search-legacy-bool.json'), JSON.stringify({
      items: [
        { asin: 'B0SYNLQ001', title: 'Desk Tray A', fulfillment: 'FBA', price_usd: 49.00, monthlySales: 120, age_days: 400, keepa_90d_steady: true },
        { asin: 'B0SYNLQ002', title: 'Desk Tray B', fulfillment: 'FBA', price_usd: 59.00, monthlySales: 120, age_days: 400, keepa_90d_steady: true },
      ],
    }), 'utf8');
    assert.throws(
      () => ingestTrialSpecification({
        profile_revision: 59, as_of_date: STAGE4_AS_OF_DATE, raw_receipt_files: ['search-legacy-bool.json'],
        evidence: [{ id: 'ev-lq', source_type: 'sellersprite', observed_at: STAGE4_AS_OF_DATE, summary: 'Raw search' }],
        candidates: [{
          id: 'cand-lq-strict', label: 'Legacy Quantile Reject',
          screening: { reference_price_usd: { value: 59.00, supported_price_range: [49.00, 59.00], unit: 'USD', matched_spec: true, evidence: ['ev-lq'] } },
          economics: {
            saleable_unit: '1 unit',
            scenarios: [{
              id: 'sc-59', label: 'Unverified 59',
              price_anchor: { value: 59.00, unit: 'USD', matched_spec: true, fulfillment_channel: 'FBA', evidence: ['ev-lq'] },
              cost_ledger: {
                id: 'sc-59', saleable_unit: '1 unit', price_usd: 59.00, refund_fraction: 0.04,
                lines: [{ id: 'procurement', amount_usd: 15, status: 'estimated', basis: 'goods' }, { id: 'domestic_freight', amount_usd: 0, status: 'not_applicable', basis: 'bare' }],
              },
            }],
          },
        }],
      }, r59Profile, { baseDir: tmpDir }),
      /not backed by any referenced comparable ASIN or denoised P25\/P50\/P75 quantile/i,
    );
  });
});

test('Per-candidate fault isolation in ingestTrialSpecification, unlogged SP-API/browser SHA tag, empty archive isolation, and avgReviews/aliased origins', () => {
  const m7Mkt = ingestSellerSpriteMonthlyArchiveMarket({ items: [{ dataMonth: '202610', avgReviews: 312, sellers: 12 }] }, { evidence: ['ev-m7'] });
  assert.equal(m7Mkt.top10_median_reviews, undefined);
  assert.equal(m7Mkt.category_avg_reviews, 312);
  const m7Origin = extractNewcomerReviewOriginBreakdown({ vineCount: 3, verified_purchase_count: 8, direct_review_count: 2 });
  assert.deepEqual({ vine: m7Origin.vine_count, vp: m7Origin.vp_count, direct: m7Origin.direct_count }, { vine: 3, vp: 8, direct: 2 });

  const m6IsoSpec = ingestTrialSpecification({
    profile_revision: 59,
    allow_synthetic_without_receipts: true,
    evidence: fixture.evidence,
    candidates: [
      {
        candidate: { ...structuredClone(fixture.candidates[0]), id: 'cand-m6-empty-archive' },
        monthly_archive_market_raw: { items: [] },
      },
      {
        candidate: { ...structuredClone(fixture.candidates[0]), id: 'cand-m6-healthy' },
      },
    ],
  }, r59Profile);
  assert.equal(m6IsoSpec.isolated_candidates.length, 1);
  assert.equal(m6IsoSpec.batch.candidates[1].id, 'cand-m6-healthy');

  withTempDir('raw-ingest-iso-', dir => {
    const dbPath = join(dir, 'selection.sqlite');
    const store = openSelectionStore(dbPath);
    const goodCand = candidateAtPrice('form-good-sibling', 'B000000099', 40);
    const expiredCand = candidateAtPrice('form-expired-sibling', 'B000000099', 40);
    goodCand.economics.scenarios[0].quote_id = 'q1688-good-1';
    expiredCand.economics.scenarios[0].quote_id = 'q1688-expired-1';

    const expSc = expiredCand.economics.scenarios[0];
    const expProcUsd = expSc.cost_ledger.lines.find(l => l.id === 'procurement').amount_usd;
    const expDomUsd = expSc.cost_ledger.lines.find(l => l.id === 'domestic_freight').amount_usd;
    const expUnitCny = Number((expProcUsd * 7.2).toFixed(4));
    const expDomTotalCny = Number((expDomUsd * 7.2 * 100).toFixed(4));
    try {
      for (const [candidate, label] of [[goodCand, 'Good Sibling'], [expiredCand, 'Expired Sibling']]) {
        store.upsertCandidateForm({
          form_id: candidate.id, product_family_key: candidate.id, label,
          buyer_task: 'Organize desk', saleable_set_composition: [{ component_id: 'item', qty_per_saleable_set: 1 }],
        });
      }
      const record = (candidate, suffix, observed_at, expires_at) => {
        store.recordSourcingQuote1688(makeSingleSkuCheckout({
          quote_id: candidate.economics.scenarios[0].quote_id, form_id: candidate.id, spec_version: 1,
          observed_at, expires_at, raw_readback_ref: 'ev-' + suffix + '-1', fx_cny_per_usd: 7.2,
          sku: {
            component_id: 'item', offer_id: 'off-' + suffix, sku_id: 'sku-' + suffix,
            moq_qty: 10, unit_price_cny: expUnitCny,
          },
          goods_cny_total: Number((expUnitCny * 100).toFixed(4)),
          domestic_freight_cny_total: expDomTotalCny,
        }));
      };
      record(goodCand, 'good', '2026-11-20T10:00:00Z', '2026-12-31');
      record(expiredCand, 'exp', '2026-10-01T10:00:00Z', '2026-10-15');
    } finally {
      store.close();
    }

    const browserReceiptPath = join(dir, 'sp-api-or-browser-receipt.json');
    const goodRefPrice = goodCand.screening.reference_price_usd.value;
    writeFileSync(browserReceiptPath, JSON.stringify({
      asin: 'B000000099',
      price: goodRefPrice,
      items: [{ asin: 'B000000099', price: goodRefPrice, monthlySales: 180 }],
    }, null, 2), 'utf8');

    const ingestOut = ingestTrialSpecification({
      profile_revision: 59,
      allow_synthetic_fixture_ids: true,
      as_of_date: '2026-11-24',
      raw_receipt_files: [browserReceiptPath],
      candidates: [
        { candidate: goodCand, raw_receipt_files: [browserReceiptPath] },
        { candidate: expiredCand, raw_receipt_files: [browserReceiptPath] },
      ],
    }, r59Profile, {
      baseDir: dir,
      ledgerDbPath: dbPath,
    });
    assert.equal(ingestOut.ledger_provenance_verified, false);
    assert.equal(ingestOut.isolated_candidates.length, 1);
    assert.equal(ingestOut.isolated_candidates[0].candidate_id, 'form-expired-sibling');
    const scoredGood = ingestOut.scored.candidates.find(c => c.candidate_id === 'form-good-sibling');
    const scoredExp = ingestOut.scored.candidates.find(c => c.candidate_id === 'form-expired-sibling');
    assert.equal(scoredGood.qualification.counts_toward_target, true);
    assert.equal(scoredExp.qualification.counts_toward_target, false);
    assert.equal(scoredExp.queue, 'pending');
  });
});
