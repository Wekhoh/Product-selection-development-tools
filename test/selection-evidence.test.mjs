import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selectionEvidenceFixture } from './helpers/selection-evidence.mjs';
import { assembleAndCommitLiveBatch } from '../src/live-assembly.mjs';
import { openSelectionStore } from '../src/store.mjs';
import { DEFAULT_R59_UI_READBACK, makeDatedKeepaReceipt, TINY_PNG_DATA_URI } from './helpers/test-fixtures.mjs';
import { preparePeerSheets } from '../src/cli/peer-visual-inputs.mjs';
import { buildStage1DecisionsRequests, prepareWorkflowTaskRequest } from '../src/openai/workflow-tasks.mjs';
import { workflowLogicalRequestId } from '../src/openai/idempotent-executor.mjs';
import { canonicalJson, sha256Hex } from '../src/utils/objects.mjs';
import { readSelectionWorkflowLine } from '../src/selection-evidence.mjs';

const profile = JSON.parse(readFileSync('docs/design/reference-profile.r59.draft.json'));
const template = JSON.parse(readFileSync('fixtures/synthetic-batch.json')).candidates[0];

function trial(t, items, excluded = [], referencePrice = template.screening.reference_price_usd.value) {
  const dir = mkdtempSync(join(tmpdir(), 'selection-receipts-'));
  const store = openSelectionStore(':memory:');
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  const candidate = structuredClone(template);
  candidate.screening.reference_price_usd.value = referencePrice;
  const form = { form_id: candidate.id, buyer_task: 'Organize synthetic tiles', label: 'Synthetic kit',
    saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }] };
  const entry = { candidate, form, ...selectionEvidenceFixture({ dir, candidate, form, items, excluded }) };
  const run = async () => assembleAndCommitLiveBatch({ store, profile, specBaseDir: dir,
    spec: { as_of_date: '2026-11-28', allow_synthetic_ids: true, candidates: [entry] } });
  return { entry, run, dir };
}

function pricedTrial(t, items, referencePrice = items[0].price) {
  const setup = trial(t, items, [], referencePrice);
  const { dir, entry } = setup;
  writeFileSync(join(dir, 'kit.png'), Buffer.from(TINY_PNG_DATA_URI.split(',')[1], 'base64'));
  entry.quotes_1688 = [{
    quote_id: 'complete-kit', factory_id: 'kit-factory', fx_cny_per_usd: 7.2, unit_price_cny: 54,
    pkg: { length_in: 12, width_in: 8, height_in: 4, unit_weight_lb: 2 },
    ui_readback: DEFAULT_R59_UI_READBACK, redacted_screenshot_path: 'kit.png',
    vision_inspection: { spec_match_verdict: 'match', component_gaps: [] },
  }];
  entry.scenario_builders = [{ id: 'regular', target_variant_asin: items[0].asin, quote_id: 'complete-kit' }];
  return setup;
}

test('a factory-sized scenario keeps its package while the comparable ASIN supplies the official referral rate', async t => {
  const { entry, run } = pricedTrial(t, [{ asin: 'B0SYNPEER1', price: 49.99, monthlySales: 100 }]);
  const pkg = { length_in: 20, width_in: 13, height_in: 8, unit_weight_lb: 4.2 };
  entry.quotes_1688[0].pkg = pkg;
  Object.assign(entry.scenario_builders[0], { package_source: 'factory_quote', referral_fraction: 0.08 });
  const card = (await run()).batch.candidates[0];
  const [scenario] = card.economics.scenarios;
  assert.equal(scenario.package_source, 'factory_quote');
  assert.deepEqual(scenario.cost_ledger.pkg, pkg);
  assert.equal(scenario.cost_ledger.lines.find(row => row.id === 'fulfillment').amount_usd.toFixed(2), '15.39');
  assert.equal(scenario.cost_ledger.referral_terms.referral_fraction, 0.15);
});

test('routine coupons preserve the list-price FBA tier and redemption fee through assembly and scoring', async t => {
  for (const source of ['peer', 'recipe']) {
    const terms = { list_price_usd: 52, ongoing_coupon_usd: 4 };
    const peer = { asin: 'B0SYNPEER1', price: 48, monthlySales: 100, ...(source === 'peer' ? terms : {}) };
    const { entry, run } = pricedTrial(t, [peer]);
    if (source === 'recipe') Object.assign(entry.scenario_builders[0], terms, { package_source: 'factory_quote' });
    const { batch, scored } = await run();
    const [sc] = batch.candidates[0].economics.scenarios;
    for (const record of [sc, sc.cost_ledger]) {
      assert.equal(record.list_price_usd, 52, source);
      assert.equal(record.ongoing_coupon_usd, 4, source);
    }
    assert.equal(sc.price_anchor.value, 48);
    for (const lines of [sc.cost_ledger.lines, scored.candidates[0].diagnostics.economics.scenarios[0].input.calculation.lines]) {
      assert.equal(lines.find(row => row.id === 'fulfillment').amount_usd.toFixed(2), '7.67');
      assert.equal(lines.find(row => row.id === 'other_applicable').amount_usd, 1.25);
    }
    if (source === 'peer') {
      entry.demand_pages.pages[0].items[0].coupon_campaign_units = 50;
      const updated = (await run()).batch.candidates[0].economics.scenarios[0].cost_ledger;
      assert.equal(updated.coupon_campaign_units, 50);
      assert.equal(updated.lines.find(row => row.id === 'other_applicable').amount_usd, 1.30);
    }
  }
});

test('the primary operating margin must cover the evidenced lower price even when the high-price kit qualifies', async t => {
  const high = { asin: 'B0SYNPEER1', price: 49.99, monthlySales: 100 };
  const low = { asin: 'B0SYNPEER2', price: 29.99, monthlySales: 90 };
  const { entry, run } = pricedTrial(t, [high, low]);
  const lowRecipe = { id: 'lower', target_variant_asin: low.asin, quote_id: 'complete-kit' };
  for (const range of [undefined, [29.99, 49.99]]) {
    entry.candidate.screening.reference_price_usd.supported_price_range = range;
    const { batch, scored } = await run();
    assert.equal(batch.candidates[0].selection_checks.price_band, true);
    assert.equal(batch.candidates[0].selection_hold, 'pending_evidence');
    assert.equal(scored.candidates[0].qualification.counts_toward_target, false);
    assert.match(scored.candidates[0].qualification.reasons.join(' '), /未覆盖.*价格带下沿/);
  }
  entry.scenario_builders.push(lowRecipe);
  const covered = await run();
  assert.notEqual(covered.batch.candidates[0].selection_hold, 'pending_evidence');
  const margins = covered.scored.candidates[0].diagnostics.economics.margin_range;
  assert.ok(margins[0] < 0.30 && margins[1] > 0.30);
  entry.peer_comparability_rulings = [{ scenario_id: 'lower', status: 'confirmed_excluded',
    source: 'kit-photo', reason: 'This scenario pairs the price with a different kit.' }];
  const invalidLow = await run();
  assert.equal(invalidLow.batch.candidates[0].selection_hold, 'pending_evidence');
  assert.equal(invalidLow.scored.candidates[0].qualification.counts_toward_target, false);
});

test('official assembly selects comparable ASINs from the full visual cohort and resolves mixed Batch lines by custom_id', async t => {
  const rows = Array.from({ length: 17 }, (_, i) => ({
    asin: i === 0 ? 'B0SYNPEER1' : 'B0SYNT' + String(i).padStart(4, '0'), price: 40, monthlySales: 200 - i,
  }));
  const excluded = rows.slice(1, -1).map(row => row.asin);
  const { entry, run } = trial(t, rows, excluded);
  const proof = entry.selection_evidence;
  const [first, last] = proof.spec_matches;
  const manifest = { task: 'spec-matcher', items: [{ custom_id: 'fresh', input: last.input }, { custom_id: 'cached', input: first.input }] };
  const receipt = { reused_workflow_lines: { cached: { reused_from_ledger: true, usage_cost_micros: 0,
    workflow_request_id: first.receipt.receipt.logical_request_id, workflow_result: first.receipt.result } },
    reconciliation: { items: [{ custom_id: 'fresh', usable: true, workflow_request_id: last.receipt.receipt.logical_request_id,
      workflow_result: last.receipt.result }] } };
  proof.spec_matches = ['fresh', 'cached'].map(custom_id => ({ manifest, receipt, custom_id }));
  const result = await run();
  const card = result.batch.candidates[0];
  assert.equal(card.selection_checks.visual_peers, true);
  assert.equal(card.selection_checks.price_band, true);
  assert.equal(card.metrics.purchase_demand_scale.value, 384);
  assert.equal(card.price_band_analysis.input_count, 2);
  receipt.reused_workflow_lines.cached.workflow_request_id = receipt.reconciliation.items[0].workflow_request_id;
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, false);
  receipt.reused_workflow_lines.cached.workflow_request_id = first.receipt.receipt.logical_request_id;
  proof.stage1_sheets.pop();
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, false);
});

test('Q31 keeps the whole leaf Top 100 when comparable search legitimately stops below ten units per month', async t => {
  const { entry, run } = trial(t);
  const last = entry.demand_pages.pages.at(-1);
  last.items[0].monthlySales = 9;
  last.page.hasMore = true;
  const complete = (await run()).batch.candidates[0];
  assert.equal(complete.selection_checks.pagination, true);
  assert.equal(complete.selection_checks.q31_leaf_page, true);
  entry.q31_page.items.pop();
  const skipped = (await run()).batch.candidates[0];
  assert.equal(skipped.selection_checks.q31_leaf_page, false);
  assert.equal(skipped.newcomer_cohort.query_complete, false);
});

test('Q31 verifies both newcomer sales and the family sales underlying the market median against the leaf page', async t => {
  const { entry, run } = trial(t);
  const cohort = entry.candidate.newcomer_cohort;
  for (const source of [cohort.members[0], cohort.market_reference.families[0]]) {
    const row = entry.q31_page.items.find(item => item.asin === (source.asin ?? source.family_id));
    row.units = 1000;
    const { batch, scored } = await run();
    assert.equal(batch.candidates[0].selection_checks.q31_leaf_page, false);
    assert.equal(scored.candidates[0].diagnostics.newcomers.references.sales_median, null);
    row.units = source.units_30d.value;
  }
  assert.equal((await run()).batch.candidates[0].selection_checks.q31_leaf_page, true);
});

test('complete representative-variant pages retain the verified price and margin while parent demand stays unknown', async t => {
  const { entry, run } = pricedTrial(t, [{ asin: 'B0SYNPEER1', parent: 'B0SYNPAR01',
    price: 49.99, monthlySales: 100, monthlySalesScope: 'representative_variant' }]);
  const { batch, scored } = await run();
  const card = batch.candidates[0];
  assert.equal(card.selection_checks.pagination, true);
  assert.equal(card.metrics.purchase_demand_scale.value, null);
  assert.equal(card.screening.reference_price_usd.value, 49.99);
  assert.ok(scored.candidates[0].diagnostics.economics.margin_range[0] > 0);
  entry.demand_pages.pages[0].page.hasMore = true;
  assert.equal((await run()).batch.candidates[0].selection_checks.pagination, false);
});

test('all-young pricing uses the retained ASIN and its real observed history even before its ninetieth day', async t => {
  const { entry, run, dir } = trial(t);
  const peer = entry.demand_pages.pages[0].items[0];
  peer.availableDate = '2026-11-12';
  const file = entry.raw_receipt_files.find(name => name.startsWith('keepa-'));
  writeFileSync(join(dir, file), JSON.stringify(makeDatedKeepaReceipt({
    asin: peer.asin, priceUsd: peer.price, startDate: peer.availableDate, days: 17,
  })));
  const young = (await run()).batch.candidates[0];
  assert.equal(young.price_band_analysis.all_under_90d_blue_ocean, true);
  assert.equal(young.selection_checks.price_band, true);
  entry.raw_receipt_files = entry.raw_receipt_files.filter(name => name !== file);
  assert.equal((await run()).batch.candidates[0].selection_checks.price_band, false);
});

test('native multi-sheet Luna input preserves tile order across two raw pages and a final short sheet', async t => {
  const rows = Array.from({ length: 17 }, (_, i) => ({ asin: i ? 'B0SYNT' + String(i).padStart(4, '0') : 'B0SYNPEER1',
    monthlySales: 100 - i, price: 40 }));
  const { entry, run } = trial(t, rows, rows.slice(1).map(row => row.asin));
  const packets = entry.selection_evidence.stage1_sheets;
  const target = packets[0].input.target_spec;
  const split = rows.slice(0, 6);
  const sheets = preparePeerSheets({ pages: [{ items: split }, { items: rows.slice(split.length) }] }, { target_spec: target });
  assert.deepEqual(sheets.map(sheet => sheet.listings.length), [16, 1]);
  const input = { target_spec: target, listings: sheets.flatMap(sheet => sheet.listings) };
  const sheet_images = [TINY_PNG_DATA_URI, TINY_PNG_DATA_URI];
  const requests = buildStage1DecisionsRequests({ candidates: input.listings, targetSpec: target, contactSheetDataUrls: sheet_images });
  const items = packets.flatMap((packet, idx) => packet.receipt.triage.items.map(row => ({ ...row, sheet_index: idx + 1 })));
  const receipt = { status: 'ready', content_status: 'usable', triage: { items }, receipts: requests.map(request => ({
    status: 'completed', content_status: 'usable', logical_request_id: workflowLogicalRequestId('luna-triage', input, request),
  })) };
  entry.selection_evidence.stage1_sheets = [{ input, receipt, sheet_images }];
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, true);
  receipt.triage.items.at(-1).sheet_index = 1;
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, false);
  receipt.triage.items.at(-1).sheet_index = 2;
  const firstImage = Buffer.from(sheet_images[0].split(',')[1], 'base64');
  const oldFirstSheetKey = sha256Hex(canonicalJson(['openai-default', input.listings, target, sha256Hex(firstImage), 'high', {}]));
  receipt.receipts.forEach((line, i) => { line.logical_request_id = 'cli-triage-' + oldFirstSheetKey + '-chunk-' + (i + 1); });
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, false);
});

test('a missing purchase selector blocks bid and demand even with prefabricated metrics and a complete visual and Keepa packet', async t => {
  const { entry, run } = trial(t);
  delete entry.selection_evidence.main_purchase_entry;
  const result = await run();
  const card = result.batch.candidates[0];
  assert.equal(card.selection_checks.main_entry, false);
  assert.equal(card.selection_hold, 'pending_evidence');
  const panel = result.scored.candidates[0];
  for (const id of ['purchase_demand_scale', 'relevant_purchase_entry_bid']) {
    assert.equal((panel.items ?? panel.operating_periods[0].items).find(item => item.id === id).status, 'needs_evidence');
  }
});

test('a missing reference value is derived from the surviving ASIN and an unverified scenario leaves that price intact', async t => {
  const { entry, run } = trial(t);
  entry.candidate.screening.reference_price_usd = { target_variant_asin: 'B0SYNPEER1' };
  entry.scenario_builders = [{ id: 'pending-factory', quote_id: 'awaiting-quote', target_variant_asin: 'B0SYNPEER1' }];
  const card = (await run()).batch.candidates[0];
  assert.equal(card.screening.reference_price_usd.value, 40);
  assert.equal(card.selection_checks.price_band, true);
  assert.equal(card.economics.scenarios.find(row => row.id === 'pending-factory').coherent, false);
  assert.equal(card.selection_hold, 'pending_evidence');
});

test('formal assembly rejects a visually excluded ASIN used by a scenario including stress cases', async t => {
  const other = 'B0SYNOTH01';
  const { entry, run } = trial(t, [{ asin: 'B0SYNPEER1', price: 40, monthlySales: 100 }, { asin: other, price: 52, monthlySales: 70 }], [other]);
  const scenario = structuredClone(entry.candidate.economics.scenarios[0]);
  entry.candidate.economics.stress_scenarios = [{ ...scenario, id: 'mismatch', price_anchor: { value: 52, target_variant_asin: other } }];
  await assert.rejects(run, /visually excluded.*B0SYNOTH01/i);
});

test('formal assembly can reject an evidenced low regular price before paid steps, independently of seasonality', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'selection-verified-low-price-'));
  const store = openSelectionStore(':memory:');
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  const asin = 'B0SYNFLO01';
  const rawFile = 'curve.json';
  const detailFile = 'detail.json';
  const prices = [...Array(4).fill(19), ...Array(41).fill(20), 22, ...Array(24).fill(25), ...Array(20).fill(33)];
  const raw = makeDatedKeepaReceipt({ asin, startDate: '2026-08-31', prices });
  writeFileSync(join(dir, detailFile), JSON.stringify({ items: [{ asin, price: 33, fulfillment: 'FBA' }] }));
  const candidate = { id: 'form-synthetic-price', form: 'Synthetic kit', target_child_asin: asin,
    evidence: [rawFile], screening: { strong_date_dependency: { value: true, unit: 'boolean', evidence: [rawFile] } } };
  const reference = { value: 20, unit: 'USD', target_variant_asin: asin, matched_spec: true,
    fulfillment_channel: 'FBA', sales_history_supported: true, supported_price_range: [19, 21], evidence: [rawFile] };
  async function replay(curve = raw, overrides = {}) {
    writeFileSync(join(dir, rawFile), JSON.stringify(curve));
    const source = structuredClone(candidate);
    source.screening.reference_price_usd = { ...reference, ...overrides };
    const entry = { candidate: source, raw_receipt_files: [rawFile, detailFile] };
    const result = await assembleAndCommitLiveBatch({ store, profile, specBaseDir: dir,
      spec: { as_of_date: '2026-11-28', candidates: [entry] } });
    return { card: result.batch.candidates[0], score: result.scored.candidates[0] };
  }
  const { card, score } = await replay();
  assert.equal(score.effective_disposition, 'hard_excluded');
  assert.equal(score.screening.conditions.find(row => row.id === 'reference_price').status, 'fail');
  assert.equal(score.screening.conditions.find(row => row.id === 'strong_date_dependency').status, 'defer');
  assert.equal(card.screening.reference_price_usd.value, 20);
  assert.equal(card.selection_checks.price_band, false);
  assert.equal(card.selection_checks.price_floor_keepa.upper_bound_usd, 21);
  const arithmeticMedian = await replay(raw, { value: 21 });
  assert.equal(arithmeticMedian.card.screening.reference_price_usd.value, 21);
  assert.equal(arithmeticMedian.score.effective_disposition, 'hard_excluded');
  const belowFloor = makeDatedKeepaReceipt({ asin, startDate: '2026-08-31',
    prices: [...Array(30).fill(19), ...Array(40).fill(23), ...Array(20).fill(25)] });
  const observed = await replay(belowFloor, { value: 25, supported_price_range: [19, 25] });
  assert.equal(observed.card.screening.reference_price_usd.value, 25);
  assert.equal(observed.score.effective_disposition, 'hard_excluded');
  const undated = structuredClone(raw);
  delete undated.keepa_trend.ts;
  for (const [curve, override] of [
    [{ ...raw, asin: 'B0SYNOTH01' }, {}], [undated, {}],
    [raw, { supported_price_range: [19, 29.99] }], [raw, { supported_price_range: [19, 20.25] }],
    [raw, { value_range: [19, 33] }], [raw, { supported_price_range: [19, 20] }],
    [raw, { supported_price_range: [21, 19] }], [raw, { value: 19 }],
    [makeDatedKeepaReceipt({ asin, startDate: '2026-08-31', prices: [...Array(1).fill(20), ...Array(89).fill(33)] }), {}],
    [makeDatedKeepaReceipt({ asin, startDate: '2026-08-31', priceUsd: 33 }), { value: 33, supported_price_range: [33, 33] }],
  ]) {
    const held = await replay(curve, override);
    assert.equal(held.score.screening.conditions.find(row => row.id === 'reference_price').status, 'pending');
    assert.equal(held.card.selection_checks.price_floor_keepa, undefined);
    assert.equal(held.score.qualification.counts_toward_target, false);
  }
});

test('original single CLI image and Terra receipt hashes bind their exact input, account and revision', async t => {
  const { entry, run } = trial(t);
  const proof = entry.selection_evidence;
  const luna = proof.stage1_sheets[0], terra = proof.spec_matches[0];
  const imageBytes = Buffer.from(luna.sheet_images[0].split(',')[1], 'base64');
  const triageKey = sha256Hex(canonicalJson(['openai-default', luna.input.listings, luna.input.target_spec,
    sha256Hex(imageBytes), 'high', {}]));
  luna.receipt.receipts[0].logical_request_id = 'cli-triage-' + triageKey + '-chunk-1';
  const prepared = prepareWorkflowTaskRequest('spec-matcher', terra.input);
  const id = 'cli-task-' + sha256Hex(canonicalJson(['openai-default', 'spec-matcher', prepared.request, false, true]));
  terra.receipt.receipt.logical_request_id = id;
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, true);
  assert.equal(readSelectionWorkflowLine(terra, 'spec-matcher', { form: { ...entry.form, spec_version: 2 } }), null);
  assert.equal(readSelectionWorkflowLine({ ...terra, account_scope: 'different' }, 'spec-matcher'), null);
  const otherInput = structuredClone(terra.input);
  otherInput.peer_listing.title = 'Changed the actual comparison';
  assert.equal(readSelectionWorkflowLine({ ...terra, input: otherInput }, 'spec-matcher'), null);
  const custom_id = 'one';
  const batch = { manifest: { task: 'spec-matcher', items: [{ custom_id, input: terra.input }] }, custom_id,
    receipt: { reconciliation: { items: [{ custom_id, usable: true, workflow_request_id: id, workflow_result: terra.receipt.result }] } } };
  assert.equal(readSelectionWorkflowLine(batch, 'spec-matcher'), null);
  luna.sheet_images[0] = 'data:image/png;base64,' + Buffer.concat([imageBytes, Buffer.from([1])]).toString('base64');
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, false);
});
