import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { openSelectionStore } from '../src/store.mjs';
import { selectionObservationWindow } from '../src/observations.mjs';
import { with1688BrowserGuards } from '../src/selection-foreground.mjs';
import { BUSINESS_THRESHOLDS } from '../src/business-thresholds.mjs';
import { assembleAndCommitLiveBatch, normalizeCanonical1688QuoteInput } from '../src/live-assembly.mjs';
import { bindQuoteEvidence, selectionEvidenceFixture, selectionTaskReceipt } from './helpers/selection-evidence.mjs';
import { factoryOfferChoices, factorySearchState, soleComparableFactory } from '../src/sourcing-factories.mjs';
import { next1688SearchAction, prepare1688BrowserAction } from '../src/sourcing-browser.mjs';
import { readOfferRankReceipt } from '../src/adapters/task-receipt.mjs';
import { build1688VisionInspectRequest } from '../src/openai/workflow-tasks.mjs';
import { isShenzhenDestination, scrubLocalUserPaths, validateSourcingVerifier1688Output } from '../src/contracts.mjs';
import { verifyReviewVariantOwnership } from '../src/provider-guards.mjs';
import { ceilDivBig } from '../src/utils/rational.mjs';
import { validateJsonAgainstStrictSchema } from '../src/utils/json-schema.mjs';
import { canonicalJson, sha256Hex } from '../src/utils/objects.mjs';
import { scoreBatch } from '../src/scoring.mjs';
import { renderReport } from '../src/report.mjs';
import { calculateProfitHealthcheck2027 } from '../src/fba-calculator.mjs';
import { calculateEconomics } from '../src/economics.mjs';
import {
  computeHeadhaulWithA4Rules,
  computeOrderPlan,
  estimateGate1A2027,
  evaluateSingleFactoryCompleteKit,
  lookupBulkyPlacementFee2027,
  resolveVerifiedFactoryKey,
  solveMinPriceForMargin2027,
} from '../src/fba-calculator.mjs';
import { buildPairedSeasonalOperatingPeriods, ingestTrialSpecification } from '../src/raw-ingest.mjs';
import {
  buildStage1DecisionsRequests,
  parseStage1DecisionsResponses,
  getStage1DecisionQuestionIds,
  get1688OfferRankDecisionQuestionIds,
  build1688SearchRankingDecisionsRequests,
  parse1688SearchRankingDecisionsResponses,
  parse1688VisionInspectResult,
  MAX_1688_SEARCH_SHEET_TILES,
  OFFER_1688_RANK_CHOICES,
} from '../src/openai/index.mjs';
import {
  DEFAULT_R59_UI_READBACK,
  REPO_ROOT,
  SYNTHETIC_QUOTE_IMAGE,
  TINY_PNG_B64,
  TINY_PNG_DATA_URI,
  loadR59Profile,
  loadSyntheticBatch,
  makeSpApiCatalogItem,
  runCliMem,
  withTempDir,
  withTempDirAsync,
} from './helpers/test-fixtures.mjs';
import { makeSingleSkuCheckout, makeStandardGate1AScenario } from './helpers/checkout-fixtures.mjs';

const CLI_PATH = join(REPO_ROOT, 'src', 'phase2-cli.mjs');
const r59Profile = loadR59Profile();
const synthBatch = loadSyntheticBatch();

test('a checkout pause retains the selected SKU and a dispatched challenge never counts as a local rejection', async t => {
  const pause = { status: 'CAPTCHA_PAUSED', paused_sku_hint: 'sku-2' };
  const context = { provider: '1688_browser' };
  const provider = { agentBrowserSession: 'selection', callTool: async tool => tool.endsWith('tab_list')
    ? { tabs: [{ url: 'https://www.1688.com/', id: 't1', active: true, logged_in: true }] }
    : { pause } };
  const run = adapter => with1688BrowserGuards(adapter).callTool('read_offer', {}, context);
  await assert.rejects(run(provider), e => e.code === pause.status && e.paused_sku_hint === 'sku-2' && !e.not_dispatched);
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  await assert.rejects(store.executeGuardedRequest({ ...context, account_scope: 'offline', marketplace: 'US',
    tool_name: 'inspect_factory_offer', observation_cutoff_date: '2026-12-03', params: {} },
  () => run(provider)), { code: pause.status });
  const attempt = store.db.prepare('SELECT status, reconciliation_note FROM api_request_ledger').get();
  assert.equal(attempt.status, 'failed');
  assert.match(attempt.reconciliation_note, /1688.*CAPTCHA_PAUSED/);
  await assert.rejects(run({ ...provider, callTool: async () => ({ pause }) }),
    e => e.code === pause.status && e.not_dispatched === true);
});

test('a retained search and two supplier tabs dispatch only on the current product and offer', async () => {
  const scope = { form_id: 'locator', spec_version: 1, spec_sha256: 'v1', offer_id: '102' };
  const binding = { ...scope, tabId: 't3', targetId: 'second' };
  const tabs = [
    { tabId: 't1', targetId: 'search', url: 'https://air.1688.com/kapp/1688-search/pc-image-search/' },
    { tabId: 't2', targetId: 'first', url: 'https://detail.1688.com/offer/101.html' },
    { tabId: 't3', targetId: 'second', url: 'https://detail.1688.com/offer/102.html', active: true, logged_in: true },
  ];
  let dispatched = 0;
  const read = task_tab => with1688BrowserGuards({
    agentBrowserSession: 'attached',
    async callTool(tool, params, context) {
      if (tool === 'agent_browser_tab_list') return { tabs, task_tab };
      dispatched++;
      return { page: context.page_id };
    },
  }).callTool('inspect_factory_offer', { target_spec: { form_id: 'locator', spec_version: 1, spec_sha256: 'v1' }, offer_id: '102' },
    { provider: '1688_browser' });
  assert.deepEqual(await read(binding), { page: 't3' });
  for (const wrong of [null, { ...binding, targetId: 'first' }, { ...binding, form_id: 'handle' },
    { ...binding, spec_version: 2 }, { ...binding, offer_id: '101' }]) {
    await assert.rejects(read(wrong), { code: 'PENDING_EVIDENCE', not_dispatched: true });
  }
  // Live detail pages still show the destination, SKU quantities and freight when signed out.
  tabs[2].snapshot = '- StaticText "登录"\n- StaticText "广东深圳"\n- spinbutton "0": 100';
  await assert.rejects(read(binding), { code: 'LOGIN_EXPIRED_PAUSED', not_dispatched: true });
  delete tabs[2].snapshot;
  tabs[2].url = tabs[1].url;
  await assert.rejects(read(binding), { code: 'PENDING_EVIDENCE', not_dispatched: true });
  tabs[1].pause = { status: 'CAPTCHA_PAUSED' };
  await assert.rejects(read(binding), { code: 'CAPTCHA_PAUSED', not_dispatched: true });
  assert.equal(dispatched, 1);
});

test('the signed-in 1688 tab accepts native image sourcing and checkout captures only for the bound variant and page', async () => {
  const { prepare1688BrowserAction } = await import('../src/sourcing-browser.mjs');
  withTempDir('browser-1688-', tempDir => {
    const bytes = Buffer.from(TINY_PNG_B64, 'base64');
    const imagePath = join(tempDir, 'variant.png');
    const session = {
      browser: 'chrome-devtools', active_page_ids: [12], page_id: 12, url: 'https://www.1688.com/',
      temp_dir: tempDir, target_asin: 'B01TEST123', image_sha256: sha256Hex(bytes), known_offer_ids: ['101'],
    };
    const image = { asin: session.target_asin, path: imagePath, bytes };
    const upload = { tool: 'upload_file', target_kind: 'native_file_input', image, params: { uid: '2_1', filePaths: [imagePath] } };
    const verified = prepare1688BrowserAction(session, upload);
    assert.deepEqual(verified.params, { pageId: 12, uid: '2_1', filePaths: [imagePath], includeSnapshot: false });
    assert.equal(verified.page_id, 12);
    assert.doesNotMatch(JSON.stringify(verified), /base64|TINY_PNG/);
    for (const change of [{ asin: 'B02TEST123' }, { bytes: Buffer.from('different') }, { path: join(tempDir, 'wrong.jpg') }]) {
      assert.throws(() => prepare1688BrowserAction(session, { ...upload, image: { ...image, ...change } }));
    }
    for (const changed of [{ browser: 'webview_browser' }, { active_page_ids: [12, 13] }, { page_id: 22 }]) {
      assert.throws(() => prepare1688BrowserAction({ ...session, ...changed }, upload));
    }
    const resultsUrl = 'https://air.1688.com/kapp/1688-search/pc-image-search/index.html';
    const checkedResults = prepare1688BrowserAction(session, { tool: 'navigate_page', params: { url: resultsUrl } });
    assert.equal(checkedResults.params.url, resultsUrl);
    const results = { ...session, url: resultsUrl };
    const offerUrl = 'https://detail.1688.com/offer/101.html';
    assert.equal(prepare1688BrowserAction(results, { tool: 'navigate_page', params: { url: offerUrl } }).params.url, offerUrl);
    const view = prepare1688BrowserAction(results, { tool: 'emulate', params: { viewport: '1440x900x1' } });
    assert.deepEqual(view.params, { pageId: 12, viewport: '1440x900x1' });
    const probe = prepare1688BrowserAction(results, { tool: 'evaluate_script', probe: 'slider_geometry', uid: '3_6' });
    assert.deepEqual(probe.params.args, ['3_6']);
    assert.equal(probe.params.pageId, 12);
    for (const action of [
      { tool: 'new_page', params: { url: session.url } }, { tool: 'resize_page' }, { tool: 'select_page' },
      { tool: 'navigate_page', params: { url: 'https://s.1688.com/selloffer/offer_search.htm' } },
      { tool: 'navigate_page', params: { url: 'https://detail.1688.com/offer/999.html' } },
      { tool: 'click', target_label: '(0/6)', params: { uid: '1_2' } },
      { tool: 'evaluate_script', params: { function: 'el => el.click()' } },
      { tool: 'evaluate_script', params: { function: 'el => el.dispatchEvent(new Event("click"))' } },
      { tool: 'take_snapshot', params: {} },
      { tool: 'take_snapshot', params: { filePath: join(tempDir, '..', 'escaped.txt') } },
      { tool: 'take_screenshot', params: { filePath: join(tempDir, 'step_12.png') } },
    ]) assert.throws(() => prepare1688BrowserAction(results, action), undefined, action.tool);
    const snapshot = join(tempDir, 'offers.txt');
    assert.equal(prepare1688BrowserAction(results, { tool: 'take_snapshot', params: { filePath: snapshot } }).params.filePath, snapshot);
    const opened = prepare1688BrowserAction({ ...session, active_page_ids: [], page_id: null }, {
      tool: 'new_page', params: { url: session.url },
    });
    assert.equal(opened.params.background, true);
    const recapture = prepare1688BrowserAction({ ...session, search_progress: verified.search_progress }, upload);
    const refined = prepare1688BrowserAction({ ...results, search_progress: recapture.search_progress }, {
      tool: 'fill', target_kind: 'search_keyword', params: { uid: '3_1', value: '合成品' },
    });
    assert.deepEqual(refined.search_progress, { uploaded_sha256: session.image_sha256, reframe_count: 1, supplementary_term: '合成品' });
    assert.throws(() => prepare1688BrowserAction({ ...session, search_progress: refined.search_progress }, upload));
    assert.throws(() => prepare1688BrowserAction({ ...results, search_progress: refined.search_progress }, {
      tool: 'fill', target_kind: 'search_keyword', params: { uid: '3_1', value: '其他' },
    }));
  });
});

test('1688 waits for current visible challenge evidence and checks each blurred checkout quantity in the same viewport', async () => {
  const { inspect1688Challenge, prepare1688SettlementQuantities, verify1688SettlementReadback, next1688SearchAction } =
    await import('../src/sourcing-browser.mjs');
  const bytes = Buffer.from(TINY_PNG_B64, 'base64');
  const observation = { page_id: 12, observation_id: 'current', url: 'https://detail.1688.com/offer/101.html',
    slider: { display: 'block', visibility: 'visible', width: 120, height: 40 },
    screenshot: { page_id: 12, observation_id: 'current', path: 'settlement.png', bytes } };
  assert.equal(inspect1688Challenge(observation), 'CAPTCHA_PAUSED');
  for (const override of [{ display: 'none' }, { visibility: 'hidden' }, { width: 0, height: 0 }, { width: 119 }, { height: 39 }]) {
    assert.equal(inspect1688Challenge({ ...observation, slider: { ...observation.slider, ...override } }), null);
  }
  assert.equal(inspect1688Challenge({ ...observation, screenshot: null }), null);
  assert.equal(inspect1688Challenge({ ...observation, screenshot: { ...observation.screenshot, observation_id: 'previous' } }), null);
  assert.equal(inspect1688Challenge({ ...observation, slider: null, comment: 'captcha', last_status: 'CAPTCHA_PAUSED' }), null);
  const capped = { reframe_count: 1, supplementary_term: '合成品' };
  assert.equal(next1688SearchAction(capped, { target_correctly_framed: false }), 'pending_evidence');
  assert.equal(next1688SearchAction(capped, { target_correctly_framed: true, public_mold_count: 0, search_complete: false }), 'pending_evidence');
  assert.equal(next1688SearchAction(capped, { target_correctly_framed: true, public_mold_count: 0, search_complete: true,
    receipt_sha256: sha256Hex('{}') }), 'private_mold_reserved');
  const unit = { sku_id: 'individual', qty_per_saleable_set: 10, order_unit: '支', unit_price_cny: 2 };
  const singly = prepare1688SettlementQuantities([unit]);
  assert.equal(singly.sku_lines[0].ordered_qty, 1000);
  assert.equal(singly.total_pieces, 1000);
  const bags = prepare1688SettlementQuantities([{ ...unit, qty_per_saleable_set: 1, order_unit: '袋', units_per_order_pack: 10 }]);
  assert.equal(bags.sku_lines[0].ordered_qty, 100);
  assert.equal(bags.total_pieces, 1000);
  const ui = { ...DEFAULT_R59_UI_READBACK, viewport_height_px: 900, quantity_field_blurred: true,
    redacted_destination: '广东深圳', regular_goods_cny_total: 2000, applied_sku_quantities: [{ sku_id: 'individual', ordered_qty: 1000 }] };
  const verify = changes => verify1688SettlementReadback(singly, { ...observation, slider: null, ui_readback: { ...ui, ...changes } });
  assert.equal(verify({}).ok, true);
  for (const changes of [{ quantity_field_blurred: false }, { viewport_height_px: 899 }, { redacted_destination: '北京' },
    { selected_sku_row_visible: false }, { applied_sku_quantities: [{ sku_id: 'individual', ordered_qty: 100 }] }]) {
    assert.equal(verify(changes).ok, false);
  }
});

test('1688 storefront navigation accepts shop pages while preserving search and login guards', () => {
  const session = { browser: 'chrome-devtools', active_page_ids: [12], page_id: 12, url: 'https://www.1688.com/', known_offer_ids: ['101'] };
  const navigate = (url, from = session.url) => prepare1688BrowserAction({ ...session, url: from }, {
    tool: 'navigate_page', params: { url },
  });
  for (const shop of ['https://shop123.1688.com/', 'https://samplefactory.1688.com/', 'https://samplefactory.1688.com/page/offerlist.htm']) {
    assert.equal(navigate(shop).params.url, shop);
    assert.equal(navigate('https://detail.1688.com/offer/101.html', shop).params.pageId, 12);
  }
  for (const url of [
    'https://s.1688.com/', 'https://s.1688.com/selloffer/offer_search.htm', 'https://detail.1688.com/offer/999.html',
    'https://.1688.com/', 'https://shop123.1688.com.example.test/', 'http://shop123.1688.com/', 'https://shop123.1688.com:8443/',
    'https://user@shop123.1688.com/',
  ]) assert.throws(() => navigate(url), TypeError, url);
  for (const url of ['https://login.1688.com/', 'https://shop123.1688.com/login']) {
    assert.throws(() => navigate(url), { code: 'CAPTCHA_PAUSED' });
  }
});

test('1688 checks observed repeat-order mixed-SKU totals after exact quantities are applied', async () => {
  const { prepare1688SettlementQuantities, verify1688SettlementReadback } = await import('../src/sourcing-browser.mjs');
  const plan = prepare1688SettlementQuantities([
    { sku_id: 'body', qty_per_saleable_set: 1, unit_price_cny: 2 },
    { sku_id: 'insert', qty_per_saleable_set: 2, unit_price_cny: 1 },
  ]);
  assert.equal(plan.total_goods_cny, 400);
  const observation = { page_id: 12, observation_id: 'mixed-checkout', url: 'https://detail.1688.com/offer/101.html',
    screenshot: { page_id: 12, observation_id: 'mixed-checkout', path: 'checkout.png', bytes: Buffer.from(TINY_PNG_B64, 'base64') } };
  const ui = { ...DEFAULT_R59_UI_READBACK, viewport_height_px: 900, quantity_field_blurred: true,
    redacted_destination: '广东深圳', goods_first_order_promotion: false,
    applied_sku_quantities: [{ sku_id: 'body', ordered_qty: 100 }, { sku_id: 'insert', ordered_qty: 200 }] };
  const verify = fields => verify1688SettlementReadback(plan, { ...observation, ui_readback: { ...ui, ...fields } });
  for (const total of [399.99, 385, 0]) {
    assert.equal(verify({ regular_goods_cny_total: total }).ok, true, `repeat-order total ${total} CNY`);
  }
  for (const total of [-0.01, null, NaN]) assert.equal(verify({ regular_goods_cny_total: total }).ok, false);
  assert.equal(verify({ regular_goods_cny_total: 385, goods_first_order_promotion: true }).ok, false);
  assert.equal(verify({ regular_goods_cny_total: 385, applied_sku_quantities: [ui.applied_sku_quantities[0]] }).ok, false);
});

const syntheticKitQuote = {
  quote_id: 'synthetic-kit', form_id: 'synthetic-form', unit_price_cny: 25,
  offer_id: 'synthetic-kit-offer', sku_id: 'assembled-kit', sku_label: '合成收纳套装',
  order_units: 100, goods_cny_total: 2500,
  sku_lines: [{ offer_id: 'synthetic-kit-offer', sku_id: 'assembled-kit', component_id: 'unit',
    qty_per_saleable_set: 1, pack_multiple: 1, moq_qty: 100, ordered_qty: 100, unit_price_cny: 25,
    regular_goods_promo_false: true }],
  redacted_screenshot_path: SYNTHETIC_QUOTE_IMAGE,
  observed_at: '2026-11-28', raw_readback_ref: 'synthetic-readback',
  pkg: { length_cm: 12, width_cm: 10, height_cm: 8, unit_weight_kg: 1 },
  ui_readback: DEFAULT_R59_UI_READBACK, vision_inspection: { spec_match_verdict: 'match', material_defect_kind: 'none', sample_check_items: [], component_gaps: [] },
};

test('Live 1688 quotes count complete sets only with page and kit evidence', () => {
  const form = { form_id: syntheticKitQuote.form_id };
  const raw = bindQuoteEvidence(syntheticKitQuote, form);
  const facts = quote => { const q = normalizeCanonical1688QuoteInput(quote); return [q.quote_status, q.actual_complete_sets]; };
  assert.deepEqual(facts(raw), ['verified', 100]);
  for (const change of [{ redacted_screenshot_path: null }, { redacted_screenshot_path: 'absent.png' },
    { redacted_webp_sha256: 'ab'.repeat(32) }, { vision_receipt: undefined }, { ui_readback: null }]) {
    assert.deepEqual(facts({ ...raw, ...change }), ['pending', 0]);
  }
  for (const field of Object.keys(DEFAULT_R59_UI_READBACK)) {
    const ui = { ...DEFAULT_R59_UI_READBACK }; delete ui[field];
    assert.deepEqual(facts({ ...raw, ui_readback: ui }), ['pending', 0], field);
  }
  assert.deepEqual(facts(bindQuoteEvidence(raw, form, { verdict: 'unknown' })), ['pending', 0]);
  assert.deepEqual(facts(bindQuoteEvidence(raw, form, { verdict: 'approximate_match' })), ['verified', 100]);
  const mismatch = bindQuoteEvidence(raw, form, { verdict: 'mismatch' });
  assert.deepEqual(facts({ ...mismatch, redacted_screenshot_path: null }), ['rejected_spec', 0]);
});

test('An unverified historical quote may have unknown packaging', () => {
  const quote = normalizeCanonical1688QuoteInput({ ...syntheticKitQuote, pkg: null, ui_readback: null });
  assert.equal(quote.quote_status, 'pending');
  assert.equal(quote.actual_complete_sets, 0);
  assert.equal(quote.pkg, null);
});

test('a visible checkout for 100 bags at 96 yuan cannot certify 100000 loose parts at 0.096 yuan', () => {
  const form = { form_id: 'synthetic-bag', spec_version: 1 };
  const observed = { ...syntheticKitQuote.sku_lines[0], sku_id: 'bag-of-1000', unit_price_cny: 96,
    sales_unit: '袋', pieces_per_selling_unit: 1000 };
  const source = bindQuoteEvidence({ ...syntheticKitQuote, form_id: form.form_id, sku_id: observed.sku_id,
    sku_label: '每袋 1000 件', unit_price_cny: 96, order_units: 100, goods_cny_total: 9600, sku_lines: [observed] }, form);
  assert.equal(normalizeCanonical1688QuoteInput(source, { form }).quote_status, 'verified');
  const forged = { ...source, order_units: 100000, actual_sets: 100000,
    sku_lines: [{ ...observed, ordered_qty: 100000, sales_unit: '件', pieces_per_selling_unit: 1, unit_price_cny: 0.096 }] };
  const normalized = normalizeCanonical1688QuoteInput(forged, { form });
  assert.deepEqual([normalized.quote_status, normalized.actual_complete_sets], ['pending', 0]);
  assert.deepEqual(normalized.sku_lines.map(row => [row.ordered_qty, row.unit_price_cny, row.sales_unit]), [[100, 96, '袋']]);
});

test('the stored offer preserves quoted bag and accessory units, per-SKU prices and lead time', () => {
  const store = openSelectionStore(':memory:');
  try {
    const { form } = store.upsertCandidateForm({ form_id: 'synthetic-bag-kit', label: '袋装配接口套件',
      buyer_task: '在工作台使用一袋接头与一个收纳盒',
      saleable_set_composition: [{ component_id: 'bag', qty_per_saleable_set: 1 }, { component_id: 'case', qty_per_saleable_set: 1 }] });
    const line = syntheticKitQuote.sku_lines[0];
    const rows = [
      { ...line, component_id: 'bag', sku_id: '1000-per-bag', sales_unit: '袋', pieces_per_selling_unit: 1000,
        unit_price_cny: 96, moq_qty: 5, lead_time_days: 6 },
      { ...line, component_id: 'case', sku_id: 'storage-case', sales_unit: '个', pieces_per_selling_unit: 1,
        unit_price_cny: 3.25, moq_qty: 10, lead_time_days: 4 },
    ];
    const source = bindQuoteEvidence({ ...syntheticKitQuote, form_id: form.form_id, sku_lines: rows,
      sku_label: '袋装接头加盒', unit_price_cny: undefined, goods_cny_total: 9925, lead_time_days: 6 }, form);
    const canonical = normalizeCanonical1688QuoteInput(source, { form });
    const saved = store.recordSourcingQuote1688(canonical).quote;
    assert.deepEqual([saved.quote_status, saved.actual_sets, saved.actual_complete_sets, saved.goods_cny_total, saved.lead_time_days],
      ['verified', 100, 100, 9925, 6]);
    const skuLines = JSON.parse(saved.sku_lines_json);
    assert.deepEqual(skuLines.map(row => [row.sku_id, row.sales_unit, row.pieces_per_selling_unit,
      row.ordered_qty, row.unit_price_cny, row.moq_qty, row.lead_time_days]), [
      ['1000-per-bag', '袋', 1000, 100, 96, 5, 6], ['storage-case', '个', 1, 100, 3.25, 10, 4],
    ]);
  } finally { store.close(); }
});

const component = (component_id, qty_per_saleable_set) => ({ component_id, qty_per_saleable_set });
const terminalSet = [component('terminal', 1000)];
const cutlerySet = ['fork', 'spoon', 'knife', 'teaspoon', 'salad-fork'].map(id => component(id, 4));
const packLine = (id, sales_unit, count, price, pack = {}) => ({
  ...syntheticKitQuote.sku_lines[0], component_id: id, sku_id: id, sales_unit,
  qty_per_saleable_set: count, ordered_qty: count * 100, unit_price_cny: price, ...pack,
});

function setPriceCheckout(form, composition, skuLabel, setPrice, vision = {}) {
  const checkout = bindQuoteEvidence({
    ...syntheticKitQuote, form_id: form.form_id, sku_label: skuLabel, sku_lines: undefined,
    unit_price_cny: setPrice, goods_cny_total: setPrice * 100,
  }, form, vision);
  const { input, receipt: original } = checkout.vision_receipt;
  input.listing_attributes.saleable_set_composition = composition;
  const receipt = selectionTaskReceipt('1688-vision', input, original.result);
  receipt.receipt.model = original.receipt.model;
  checkout.vision_receipt = { input, receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
  return checkout;
}

for (const [label, composition, rows, totalCny] of [
  ['whole bag', terminalSet, [packLine('terminal', '袋', 1, 96, { units_per_order_pack: 1000 })], 9600],
  ['two half bags', terminalSet, [packLine('terminal', '袋', 2, 47.5, { units_per_order_pack: 500 })], 9500],
  ['one assembled set', ['ladle', 'slice', 'turner', 'spoon', 'fork'].map(id => component(id, 1)),
    [packLine('utensil-kit', '套', 1, 75, { covers_full_saleable_set: true })], 7500],
  ['loose components', cutlerySet, cutlerySet.map((item, index) => packLine(item.component_id, '支', 4, index + 1)), 6000],
]) {
  test(`a signed checkout preserves purchase units and counts complete saleable sets for ${label}`, () => {
    const store = openSelectionStore(':memory:');
    try {
      const { form } = store.upsertCandidateForm({ form_id: 'fixture-packs', label, buyer_task: 'Assemble sets',
        saleable_set_composition: composition });
      const raw = bindQuoteEvidence({ ...syntheticKitQuote, form_id: form.form_id, sku_lines: rows,
        unit_price_cny: rows.length === 1 ? rows[0].unit_price_cny : undefined, goods_cny_total: totalCny }, form);
      const saved = store.recordSourcingQuote1688(normalizeCanonical1688QuoteInput(raw, { form })).quote;
      assert.deepEqual([saved.quote_status, saved.actual_complete_sets, saved.goods_cny_total], ['verified', 100, totalCny]);
      const plan = JSON.parse(saved.order_plan_json);
      assert.equal(plan.per_complete_set_goods_cny, totalCny / 100);
      assert.deepEqual(JSON.parse(saved.sku_lines_json), rows);
      const kit = evaluateSingleFactoryCompleteKit({ ...saved, saleable_set_composition: composition });
      assert.equal(kit.is_single_factory_complete_kit, true, kit.reasons.join('\n'));
    } finally { store.close(); }
  });
}

for (const [skuLabel, perSet, measuredQty, measuredPrice, archivedRow] of [
  ['每袋 1000 只', 96, 100, 96, packLine('terminal', '只', 1000, 0.096)],
  ['每袋 500 只 × 200袋 (= 100套 × 1000只)', 95, 200, 47.5, packLine('terminal', '袋', 2, 47.5)],
]) {
  test(`a signed single-SKU whole-set checkout supplies the purchase row for ${skuLabel}`, () => {
    const store = openSelectionStore(':memory:');
    try {
      const { form } = store.upsertCandidateForm({ form_id: 'fixture-bag', label: '袋装端子', buyer_task: 'Crimp wire',
        saleable_set_composition: terminalSet });
      const checkout = setPriceCheckout(form, terminalSet, skuLabel, perSet);
      checkout.sku_lines = [archivedRow];
      const saved = store.recordSourcingQuote1688(normalizeCanonical1688QuoteInput(checkout, { form })).quote;
      assert.deepEqual([saved.quote_status, saved.actual_complete_sets, saved.goods_cny_total], ['verified', 100, perSet * 100]);
      const [row] = JSON.parse(saved.sku_lines_json);
      assert.deepEqual([row.sales_unit, row.ordered_qty, row.unit_price_cny, row.qty_per_saleable_set],
        ['袋', measuredQty, measuredPrice, measuredQty / 100]);
    } finally { store.close(); }
  });
}

test('count checked suppliers from legal and listing identity, independent of quote order, photo and seller role', () => {
  const form = { form_id: 'checked-suppliers', spec_version: 1, spec_sha256: 'a'.repeat(64) };
  const checked = { ...form, ui_readback_verified: true, actual_complete_sets: 100, goods_first_order_promotion: 0,
    quote_status: 'verified', redacted_webp_sha256: 'b'.repeat(64), visual_mold_or_photo_cluster_id: 'mold-a' };
  const quote = (offer_id, identity) => ({ ...checked, ...identity, sku_lines: [{ offer_id }] });
  const stored = (offer_id, factory_id) => ({ ...checked, factory_id, sku_lines_json: JSON.stringify([{ offer_id }]) });

  function* orders(rows) {
    if (!rows.length) yield [];
    for (const [i, row] of rows.entries()) {
      for (const rest of orders(rows.toSpliced(i, 1))) yield [row, ...rest];
    }
  }
  function check(rows, expectedCount) {
    for (const quotes of orders(rows)) {
      const state = factorySearchState(quotes, form);
      assert.equal(state.checked_factory_quotes_count, expectedCount);
      assert.equal(state.checked_independent_factories_count, expectedCount);
      assert.equal(state.total_verified_quote_rows, rows.length);
      assert.equal(state.needs_another_before_cost_kill, expectedCount < 2);
    }
  }

  const aliases = [stored('same-offer', 'first-name'), stored('same-offer', 'second-name')];
  check(aliases, 1);
  // A single listing or a mix of identifiers already attributed to other
  // suppliers cannot justify ending the search. Still retain every quote.
  const x = { company_name: 'X', seller_member_id: 'M1' };
  const y = { company_name: 'Y', seller_member_id: 'M2' };
  const sameListing = [quote('same', x), quote('same', { ...x, company_name: 'X Trading' })];
  check(sameListing, 1);
  check([...sameListing, quote('backup', x)], 1);
  check([...sameListing, quote('unrelated', y)], 2);
  const known = [quote('x', { ...x, credit_code: 'cx' }), quote('y', { ...y, credit_code: 'cy' })];
  const disputed = { company_name: x.company_name, seller_member_id: y.seller_member_id };
  check([...known, quote('other', disputed)], 2);
  check([...known, quote('other', { ...disputed, credit_code: 'cz' })], 3);
  check([...aliases, stored('another-offer', 'independent'), stored('second-listing', 'first-name')], 2);

  for (const field of ['supplier_id', 'company_name', 'credit_code']) {
    const a = quote('one', { [field]: 'alpha', seller_member_id: 'shared-label' });
    const b = quote('two', { [field]: 'beta', seller_member_id: 'shared-label', cloned_from_prior_cluster_id: 'mold-a',
      supplier_role_signal: 'probable_reseller_clone' });
    const alphaAlias = quote('three', { [field]: 'alpha' });
    check([a, b, alphaAlias].map(row => ({ ...row, code_image_cluster_id: 'same-image' })), 2);
  }
  check([quote('supplier', { supplier_id: 'same-string' }), quote('credit', { credit_code: 'same-string' })], 2);

  const firstShop = quote('first-offer', { factory_id: 'first-shop', supplier_id: 'first-supplier', seller_member_id: 'first-seller',
    company_name: 'Synthetic Registered Factory', shop_url: 'https://firstshop.1688.com/', credit_code: 'synthetic-credit-a' });
  const secondShop = quote('second-offer', { factory_id: 'second-shop', supplier_id: 'second-supplier', seller_member_id: 'second-seller',
    company_name: 'Synthetic Registered Factory', shop_url: 'https://secondshop.1688.com/', credit_code: 'SYNTHETIC-CREDIT-A' });
  const shopAlias = quote('alias-offer', { seller_member_id: secondShop.seller_member_id });
  check([firstShop, secondShop], 1);
  check([firstShop, secondShop, shopAlias], 1);
  const otherCompany = quote('other-offer', { ...firstShop, credit_code: 'synthetic-credit-b' });
  const bridge = quote('bridge-offer', { factory_id: firstShop.factory_id, company_name: firstShop.company_name });
  check([firstShop, secondShop, bridge, otherCompany], 2);
  check([
    quote('a', { credit_code: 'same', company_name: 'X', seller_member_id: 'M1' }),
    quote('b', { company_name: 'X', seller_member_id: 'M2' }),
    quote('c', { credit_code: 'same', company_name: 'Y', seller_member_id: 'M2' }),
  ], 1);
  // The shared member links two shops, but does not establish a third supplier.
  check([
    quote('a', { shop_url: 'https://a.1688.com', company_name: 'X' }),
    quote('b', { shop_url: 'https://a.1688.com', seller_member_id: 'M', supplier_id: 'S1' }),
    quote('c', { shop_url: 'https://b.1688.com', seller_member_id: 'M', company_name: 'Y' }),
    quote('d', { shop_url: 'https://b.1688.com', supplier_id: 'S2' }),
  ], 2);
});
function storeFactoryQuote(form, name, legalId) {
  return makeSingleSkuCheckout({
    form_id: form.form_id, spec_version: form.spec_version, quote_id: name,
    factory_id: 'shared-display-name', supplier_id: `supplier-${legalId}`,
    seller_member_id: `member-${legalId}`, credit_code: `credit-${legalId}`, company_name: `Synthetic Factory ${legalId}`,
    shop_url: `https://shop${legalId}.1688.com/`, redacted_webp_sha256: 'c'.repeat(64), observed_at: '2026-11-28',
    raw_readback_ref: `checkout-${name}`, sku: { sku_id: 'kit', component_id: 'unit', offer_id: name, unit_price_cny: 25 },
  });
}

test('SQLite preserves legal identity evidence for quotes that share a display name and screenshot', () => {
  const store = openSelectionStore(':memory:');
  try {
    const { form } = store.upsertCandidateForm({ form_id: 'factories-with-legal-ids', label: 'Synthetic kit', buyer_task: 'Store tools',
      saleable_set_composition: [component('unit', 1)] });
    const quotes = [storeFactoryQuote(form, 'first', 1), storeFactoryQuote(form, 'second', 2)];
    store.recordSourcingQuotesBatch1688(quotes);
    const saved = store.getQuotesForForm(form.form_id);
    for (const quote of quotes) {
      const row = saved.find(item => item.quote_id === quote.quote_id);
      for (const field of ['supplier_id', 'seller_member_id', 'credit_code', 'company_name', 'shop_url']) {
        assert.equal(row[field], quote[field], field);
      }
    }
    assert.equal(factorySearchState(saved, form).checked_factory_quotes_count, 2);
  } finally { store.close(); }
});

test('a verified link between two partial identities counts across the entire quote batch', t => {
  const day = '2026-11-28';
  const options = { reconcile: true, asOfDate: day, observationWindow: selectionObservationWindow({ startedAt: day, now: day }) };
  const identities = {
    A: { factory_id: 'f1', company_name: 'X' },
    B: { factory_id: 'f2', seller_member_id: 'M1' },
    C: { factory_id: 'f1', company_name: 'X', seller_member_id: 'M1' },
    D: { factory_id: 'f3', seller_member_id: 'M3' },
    E: { factory_id: 'f4', seller_member_id: 'M4' },
  };
  for (const order of ['ABCED', 'ABDEC']) {
    const store = openSelectionStore(':memory:');
    t.after(() => store.close());
    const { form } = store.upsertCandidateForm({ form_id: 'linked-shops', label: 'Synthetic kit', buyer_task: 'Store tools',
      saleable_set_composition: [component('unit', 1)] });
    const quotes = [...order].map(id => makeSingleSkuCheckout({
      form_id: form.form_id, spec_version: form.spec_version, quote_id: id, ...identities[id],
      redacted_webp_sha256: 'c'.repeat(64), observed_at: day, raw_readback_ref: 'checkout-' + id,
      sku: { sku_id: 'kit', component_id: 'unit', offer_id: id, unit_price_cny: id === 'E' ? 85 : 125 },
    }));
    const unverified = quotes.map(q => q.quote_id === 'C' ? { ...q, ui_readback: null } : q);
    assert.throws(() => store.recordSourcingQuotesBatch1688(unverified, options), /would reach 4/);
    assert.equal(store.getQuotesForForm(form.form_id).length, 0);
    const accepted = store.recordSourcingQuotesBatch1688(quotes, options);
    assert.deepEqual(accepted.map(({ quote }) => quote.quote_id), [...order]);
    const saved = store.getQuotesForForm(form.form_id);
    assert.equal(factorySearchState(saved, form).checked_independent_factories_count, 3);
    assert.equal(Math.min(...saved.map(q => q.goods_cny_total / q.actual_complete_sets)), 85);
  }
});

test('SQLite caps distinct legal factories including in a batch and allows a confirmed alias', () => {
  const store = openSelectionStore(':memory:');
  try {
    const { form } = store.upsertCandidateForm({ form_id: 'factory-cap-legal-ids', label: 'Synthetic kit', buyer_task: 'Store tools',
      saleable_set_composition: [component('unit', 1)] });
    store.recordSourcingQuotesBatch1688([1, 2, 3].map(id => storeFactoryQuote(form, `offer-${id}`, id)));
    const alias = { ...storeFactoryQuote(form, 'alias-offer', 1), factory_id: 'alternate-display-name' };
    const fourth = storeFactoryQuote(form, 'fourth-factory', 4);
    assert.throws(() => store.recordSourcingQuotesBatch1688([alias, fourth]), /would reach 4/);
    assert.equal(store.getQuoteById(alias.quote_id), null);
    assert.ok(store.recordSourcingQuote1688(alias).quote);
    assert.throws(() => store.recordSourcingQuote1688(fourth), /would reach 4/);
    assert.equal(factorySearchState(store.getQuotesForForm(form.form_id), form).checked_factory_quotes_count, 3);
  } finally { store.close(); }
});

for (const [total, expectedUsd] of [[399.99, 0.4999875], [0, 0]]) {
  test(`a mixed checkout stores and prices the ¥${total} settlement alongside the unchanged SKU subtotal`, () => {
    const store = openSelectionStore(':memory:');
    try {
      const { form } = store.upsertCandidateForm({ form_id: 'mixed-settlement-total', label: 'Synthetic kit', buyer_task: 'Store tools',
        saleable_set_composition: [component('body', 1), component('insert', 2)] });
      const scenario = makeStandardGate1AScenario({ fx_cny_per_usd: 8 });
      const skuLines = [packLine('body', '件', 1, 2), packLine('insert', '件', 2, 1)];
      const quote = {
        ...storeFactoryQuote(form, 'mixed-offer', 1), sku_lines: skuLines, pkg: scenario.pkg, fx_cny_per_usd: scenario.fx_cny_per_usd,
        goods_cny_total: total, regular_goods_cny_total: total, vision_receipt_sha256: 'b'.repeat(64), supersede_same_spec: true,
        ui_readback: { ...DEFAULT_R59_UI_READBACK, regular_goods_cny_total: total, viewport_height_px: 900,
          quantity_field_blurred: true, applied_sku_quantities: skuLines.map(({ sku_id, ordered_qty }) => ({ sku_id, ordered_qty })) },
      };
      assert.throws(() => store.recordSourcingQuote1688({ ...quote, regular_goods_cny_total: undefined }), /goods_cny_total/);
      const original = store.recordSourcingQuote1688({ ...quote, quote_id: 'standalone-total',
        regular_goods_cny_total: undefined, goods_cny_total: 400, ui_readback: DEFAULT_R59_UI_READBACK }).quote;
      const saved = store.recordSourcingQuote1688(quote).quote;
      assert.equal(saved.quote_status, 'verified');
      assert.equal(store.getQuoteById(original.quote_id).quote_status, 'superseded_uncompetitive');
      assert.equal(saved.goods_cny_total, total);
      assert.equal(saved.regular_goods_cny_total, total);
      assert.equal(JSON.parse(saved.order_plan_json).total_goods_cny, 400);
      assert.deepEqual(JSON.parse(saved.sku_lines_json), skuLines);
      const rawRow = store.db.prepare('SELECT goods_cny_total FROM sourcing_quotes_1688 WHERE quote_id = ?').get(saved.quote_id);
      assert.equal(rawRow.goods_cny_total, 400);

      const screened = calculateProfitHealthcheck2027({ ...scenario, bare_goods_quote: saved });
      assert.equal(screened.cost_basis, 'bare_goods_1688');
      assert.equal(screened.forward_breakeven_30pct.bare_goods_usd, expectedUsd);
      const floorPrice = solveMinPriceForMargin2027({ ...scenario, bare_goods_quote: saved });
      assert.equal(floorPrice.status, 'verified');
      assert.equal(floorPrice.bare_goods_usd, expectedUsd);
    } finally { store.close(); }
  });
}

test('a bag checkout cannot claim fractional pieces or omit half of the required set', () => {
  const store = openSelectionStore(':memory:');
  try {
    const { form } = store.upsertCandidateForm({ form_id: 'fixture-short-pack', label: '短装包', buyer_task: 'Crimp wire',
      saleable_set_composition: terminalSet });
    for (const [units, expectedError] of [[500, /needs qty_per_saleable_set=1000, got 500/],
      [999.5, /units_per_order_pack must be a positive integer/]]) {
      const raw = bindQuoteEvidence({ ...syntheticKitQuote, form_id: form.form_id,
        sku_lines: [packLine('terminal', '袋', 1, 96, { units_per_order_pack: units })],
        unit_price_cny: 96, goods_cny_total: 9600 }, form);
      assert.throws(() => store.recordSourcingQuote1688(normalizeCanonical1688QuoteInput(raw, { form })), expectedError);
    }
  } finally { store.close(); }
});

test('a set-price receipt for several selected SKUs cannot supply their individual prices', () => {
  const store = openSelectionStore(':memory:');
  try {
    const { form } = store.upsertCandidateForm({ form_id: 'fixture-unpriced-lines', label: '餐具', buyer_task: 'Dine',
      saleable_set_composition: cutlerySet });
    for (const [verdict, status] of [['exact_match', 'pending'], ['mismatch', 'rejected_spec']]) {
      const checkout = setPriceCheckout(form, cutlerySet, '五款餐具各400支', 60, { verdict });
      checkout.quote_id += '-' + verdict;
      const saved = store.recordSourcingQuote1688(normalizeCanonical1688QuoteInput(checkout, { form })).quote;
      assert.deepEqual([saved.quote_status, saved.actual_complete_sets, saved.goods_cny_total], [status, 0, 6000]);
      assert.deepEqual(JSON.parse(saved.sku_lines_json), []);
      assert.equal(saved.vision_receipt_sha256, checkout.vision_receipt.receipt_sha256);
      assert.equal(saved.ui_readback_verified, true);
    }
  } finally { store.close(); }
});

test('A saved quote preserves its declared screenshot hash across normalization', () => {
  withTempDir('quote-exhibit-', dir => {
    writeFileSync(join(dir, 'quote.png'), Buffer.from(TINY_PNG_B64, 'base64'));
    const raw = { ...syntheticKitQuote, redacted_screenshot_path: 'quote.png', redacted_webp_sha256: 'af'.repeat(32) };
    const saved = normalizeCanonical1688QuoteInput(raw, { baseDir: dir });
    assert.equal(saved.redacted_webp_sha256, raw.redacted_webp_sha256);
    const legacy = normalizeCanonical1688QuoteInput({ ...raw, redacted_webp_sha256: null }, { baseDir: dir });
    assert.match(legacy.redacted_webp_sha256, /^[a-f0-9]{64}$/);
    assert.notEqual(legacy.redacted_webp_sha256, saved.redacted_webp_sha256);
  });
});

test('A Terra exhibit belongs to the inspected factory offer and current form', () => {
  const form = { form_id: syntheticKitQuote.form_id };
  const raw = { ...bindQuoteEvidence(syntheticKitQuote, form, { verdict: 'unknown', gaps: ['Unconfirmed accessory'] }), redacted_screenshot_path: null };
  const saved = normalizeCanonical1688QuoteInput(raw);
  assert.deepEqual(saved.vision_inspection.component_gaps, ['Unconfirmed accessory']);
  assert.equal(saved.actual_complete_sets, 0);
  const complete = bindQuoteEvidence(syntheticKitQuote, form);
  const covered = normalizeCanonical1688QuoteInput({ ...complete, redacted_screenshot_path: null });
  assert.deepEqual([covered.quote_status, covered.actual_complete_sets], ['pending', 0]);
  for (const change of [{ offer_id: 'another-offer' }, { form_id: 'another-form' }, { spec_version: 2 }]) {
    const other = normalizeCanonical1688QuoteInput({ ...raw, ...change });
    assert.equal(other.vision_inspection, undefined);
    assert.equal(other.actual_complete_sets, 0);
  }
});

test('Live replay discards hand-entered margin for a pending or unknown quote', async () => {
  const store = openSelectionStore(':memory:');
  try {
    const candidate = structuredClone(synthBatch.candidates[0]);
    candidate.id = syntheticKitQuote.form_id;
    const scenario = candidate.economics.scenarios[0];
    scenario.quote_id = syntheticKitQuote.quote_id;
    scenario.cost_ledger.lines.find(line => line.id === 'procurement').status = 'sourced';
    candidate.economics.expected_primary_scenarios = [{ id: scenario.id, status: 'active' }];
    const spec = { as_of_date: '2026-11-28', allow_synthetic_ids: true, candidates: [{
      candidate, quotes_1688: [{ ...syntheticKitQuote, ui_readback: null }],
      form: { form_id: candidate.id, product_family_key: 'synthetic', label: 'Kit',
        buyer_task: 'Store tools', saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }] },
    }] };
    for (const id of [syntheticKitQuote.quote_id, 'synthetic-absent']) {
      scenario.quote_id = id;
      const { batch, scored } = await assembleAndCommitLiveBatch({ store, spec, profile: r59Profile });
      const economics = batch.candidates[0].economics;
      for (const row of [...(economics?.scenarios ?? []), ...(economics?.stress_scenarios ?? [])]) {
        assert.notEqual(row.id, scenario.id);
        const cost = row.cost_ledger?.lines?.find(line => line.id === 'procurement');
        assert.equal(cost?.amount_usd ?? null, null);
        assert.equal(row.margin?.value ?? null, null);
      }
      assert.equal(scored.candidates[0].qualification.counts_toward_target, false);
      assert.equal(scored.candidates[0].diagnostics.economics.margin_range, null);
      assert.equal(store.getQuoteById(syntheticKitQuote.quote_id).actual_complete_sets, 0);
    }
  } finally { store.close(); }
});

test('assembly admits a fourth factory only for its individually owner-entered quote', async t => {
  await withTempDirAsync('four-verified-factories-', async dir => {
    const store = openSelectionStore(':memory:');
    t.after(() => store.close());
    const candidate = structuredClone(synthBatch.candidates[0]);
    candidate.id = syntheticKitQuote.form_id;
    const form = { form_id: candidate.id, label: 'Synthetic kit', buyer_task: 'Store tools',
      saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }] };
    const savedForm = store.upsertCandidateForm(form).form;
    const quotes = Array.from({ length: 4 }, (_, index) => {
      const offer = 'synthetic-offer-' + index;
      const shot = 'factory-' + index + '.png';
      writeFileSync(join(dir, shot), Buffer.from(TINY_PNG_B64, 'base64'));
      return bindQuoteEvidence({ ...syntheticKitQuote, quote_id: 'quote-' + index, factory_id: 'factory-' + index,
        redacted_screenshot_path: shot, offer_id: offer,
        sku_lines: [{ ...syntheticKitQuote.sku_lines[0], offer_id: offer }], fx_cny_per_usd: 7 }, savedForm, { baseDir: dir });
    });
    const entry = { candidate, form, quotes_1688: quotes };
    const spec = { as_of_date: '2026-11-28', allow_synthetic_ids: true, candidates: [entry] };
    const run = () => assembleAndCommitLiveBatch({ store, spec, profile: r59Profile, specBaseDir: dir });
    await assert.rejects(run, /would reach 4/);
    quotes[3].manual_owner_entry = true;
    const preliminary = await run();
    assert.equal(preliminary.scored.candidates[0].qualification.counts_toward_target, false);
    assert.equal(preliminary.scored.candidates[0].diagnostics.economics.margin_range, null);
    Object.assign(entry, selectionEvidenceFixture({ dir, form: savedForm, candidate, asOfDate: '2026-11-28' }));
    const priced = await run();
    assert.deepEqual(new Set(priced.batch.candidates[0].economics.scenarios.map(scenario => scenario.quote_id)),
      new Set(quotes.map(quote => quote.quote_id)));
    const saved = store.getQuotesForForm(candidate.id);
    assert.equal(saved.filter(q => q.quote_status === 'verified').length, 4);
    assert.deepEqual(saved.filter(q => q.manual_owner_entry).map(q => q.quote_id), ['quote-3']);
    const oldQuote = quotes[0];
    quotes[0] = bindQuoteEvidence({ ...oldQuote, factory_id: 'unapproved-new-factory', offer_id: 'replacement-offer',
      sku_lines: oldQuote.sku_lines.map(row => ({ ...row, offer_id: 'replacement-offer' })) }, savedForm, { baseDir: dir });
    await assert.rejects(run, /would reach|caps distinct/i);
    assert.equal(store.getQuoteById(oldQuote.quote_id).factory_id, oldQuote.factory_id);
  });
});

test('SQLite keeps a zero-set pending or rejected receipt separate from its 100-set order plan', () => {
  const store = openSelectionStore(':memory:');
  try {
    store.upsertCandidateForm({
      form_id: syntheticKitQuote.form_id, product_family_key: 'synthetic', label: 'Kit',
      buyer_task: 'Store tools', saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }],
    });
    const form = store.getCandidateForm(syntheticKitQuote.form_id);
    const verified = normalizeCanonical1688QuoteInput(bindQuoteEvidence(syntheticKitQuote, form), { form });
    assert.equal(store.recordSourcingQuote1688(verified).quote.actual_complete_sets, 100);
    for (const quote_status of ['pending', 'rejected_spec']) {
      const quote = { ...verified, quote_id: quote_status, quote_status, complete_set_verified: false, actual_complete_sets: 0 };
      const saved = store.recordSourcingQuote1688(quote);
      assert.equal(saved.quote.quote_status, quote_status);
      assert.equal(saved.quote.actual_sets, 100);
      assert.equal(saved.quote.actual_complete_sets, 0);
    }
    assert.throws(() => store.recordSourcingQuote1688({
      ...verified, quote_id: 'invalid', actual_complete_sets: 0,
    }), /actual_complete_sets/);
    const noProof = store.recordSourcingQuote1688({ ...verified, quote_id: 'missing-both', ui_readback: null,
      vision_inspection: null, vision_receipt_sha256: null, require_ui_readback: false });
    assert.equal(noProof.quote.quote_status, 'pending');
    assert.equal(noProof.quote.actual_complete_sets, 0);
    const noCount = { ...verified, quote_id: 'pending-implicit', quote_status: 'pending' };
    delete noCount.actual_complete_sets;
    assert.equal(store.recordSourcingQuote1688(noCount).quote.actual_complete_sets, 0);
  } finally { store.close(); }
});

test('Issue #28 (Luna red-line-only non-overreach): Luna never auto-excludes powered items, suspected patents, uncertain niches, adult exemptions, or soft-avoid items', () => {
  const candidates = [
    { candidate_id: 'C-PWR', title: 'Cordless Ultrasonic Eyeglass Cleaner', is_powered: true, price_usd: 42.99 },
    { candidate_id: 'C-PAT', title: 'Modular Magnetic Workshop Tool Rail', suspected_patent: true, price_usd: 39.99 },
    { candidate_id: 'C-UNC', title: 'Precision Woodwork Doweling Jig', price_usd: 49.99 },
    { candidate_id: 'C-PIANO', title: 'Baby Grand Piano Cover Waterproof Velvet', price_usd: 54.99 },
    { candidate_id: 'C-POTS', title: 'Nursery Plant Pots 50 Pack Seedling Containers', price_usd: 32.99 },
    { candidate_id: 'C-PET', title: 'Dog Booster Car Seat for Medium Pets', price_usd: 45.99 },
    { candidate_id: 'C-APP', title: 'Merino Wool Hiking Socks 3 Pack', root_category: 'Clothing, Shoes & Jewelry', price_usd: 34.99 },
    { candidate_id: 'C-CHILD', title: 'Silicone Baby Teether Toy BPA Free', is_childrens_product: true, price_usd: 31.99 },
    { candidate_id: 'C-HOLIDAY', title: '2027 New Year Eve Disposable Party Glasses 24 Pack', strict_holiday_disposable: true, price_usd: 30.99 },
  ];

  const reqs = buildStage1DecisionsRequests({ candidates, contactSheetDataUrl: TINY_PNG_DATA_URI, targetSpec: { buyer_task: 'General stage-1 triage' } });
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].model, 'gpt-6-luna');
  assert.equal('reasoning' in reqs[0], false);
  assert.equal(reqs[0].questions.length, candidates.length * 3);
  const qText = reqs[0].questions.map(q => q.instructions).join('\n');
  assert.match(qText, /children|CPC|CPSC/i);
  assert.match(qText, /holiday|date/i);

  const answers = [];
  for (const c of candidates) {
    const q = getStage1DecisionQuestionIds(c.candidate_id);
    answers.push({ id: q.childPredicateId, type: 'predicate', probability: 0.92, value: true });
    answers.push({ id: q.holidayPredicateId, type: 'predicate', probability: 0.15, value: false });
    answers.push({
      id: q.choiceId,
      type: 'choice',
      value: c.candidate_id === 'C-UNC' ? 'unclear_needs_zoom' : 'exact_peer',
    });
  }

  const parsed = parseStage1DecisionsResponses(candidates, [{ answers }], { requests: reqs });
  const byId = Object.fromEntries(parsed.items.map(it => [it.candidate_id, it]));

  for (const protectedId of ['C-PWR', 'C-PAT', 'C-UNC', 'C-PIANO', 'C-POTS', 'C-PET', 'C-APP']) {
    const it = byId[protectedId];
    assert.equal(it.gate0_status, 'allowed');
    assert.equal(it.gate0_review_watch, true);
    assert.equal(it.triage_disposition, 'amber_manual_review');
    assert.equal(it.needs_review, true);
    assert.equal(it.luna_non_overreach_clamped, true);
    assert.ok(Array.isArray(it.luna_non_overreach_reasons) && it.luna_non_overreach_reasons.length >= 1);
  }
  assert.equal(parsed.summary.luna_non_overreach_clamped_count, 7);

  assert.equal(byId['C-CHILD'].gate0_status, 'prohibited');
  assert.equal(byId['C-CHILD'].triage_disposition, 'prohibited_auto_excluded');
  assert.equal(byId['C-CHILD'].luna_non_overreach_clamped, false);

  assert.equal(byId['C-HOLIDAY'].gate0_status, 'prohibited');
  assert.equal(byId['C-HOLIDAY'].triage_disposition, 'prohibited_auto_excluded');
  assert.equal(byId['C-HOLIDAY'].luna_non_overreach_clamped, false);
});

test('contact-sheet renders 25 and 40 sourcing offers, long Chinese titles and prices, and landscape Amazon pages', async () => {
  await withTempDirAsync('1688-contact-sheet-', async dir => {
    const imgPath = join(dir, 'offer.png');
    writeFileSync(imgPath, Buffer.from(TINY_PNG_B64, 'base64'));

    const offers25 = Array.from({ length: 25 }, (_, i) => ({
      offer_id: `SYNTH-1688-${String(i + 1).padStart(3, '0')}`,
      title: `胡桃木桌面收纳盒 工厂直供 #${i + 1}`,
      price_cny: Number((32.5 + i * 1.2).toFixed(2)),
      moq: i % 2 === 0 ? 100 : 50,
      factory_id: `FAC-${String((i % 10) + 1).padStart(2, '0')}`,
      factory_badge: i < 5 ? '源头工厂' : '实力商家',
      province: '广东深圳',
      image_path: i < 20 ? imgPath : join(dir, 'missing-thumb.png'),
    }));
    offers25[24] = {
      ...offers25[24],
      title: '实木微缩模型颜料架98孔工作台桌面收纳架带抽屉亚马逊跨境热销工厂直销批发',
      price_cny: 38.5,
      price_cny_max: 45.5,
      moq: 100,
      factory_badge: '超级工厂·实力商家',
      province: '山东菏泽曹县',
    };
    const in25 = join(dir, 'offers-25.json');
    const png25 = join(dir, 'sheet-25.png');
    const man25 = join(dir, 'manifest-25.json');
    writeFileSync(in25, JSON.stringify({ title: '1688 Search Top 25', offers: offers25 }), 'utf8');

    const res25 = spawnSync(process.execPath, [
      CLI_PATH, 'contact-sheet', '--input', in25, '--output', png25, '--manifest-out', man25, '--offline',
    ], { encoding: 'utf8' });
    assert.equal(res25.status, 0, res25.stderr);
    const out25 = JSON.parse(res25.stdout);
    assert.equal(out25.ok, true);
    assert.equal(out25.rendered.mode, '1688');
    assert.equal(out25.rendered.items_total, 25);
    assert.equal(out25.rendered.items_rendered, 25);
    assert.equal(out25.rendered.images_loaded, 20);
    assert.equal(out25.rendered.images_missing, 5);
    assert.equal(out25.rendered.cols, 8);
    assert.equal(out25.rendered.rows.length, 25);
    assert.equal(out25.rendered.rows[0].offer_id, 'SYNTH-1688-001');
    assert.equal(out25.rendered.rows[0].price_cny, 32.5);
    assert.equal(out25.rendered.rows[0].moq, 100);
    assert.equal(out25.rendered.rows[0].tile_index, 1);
    assert.equal(out25.rendered.rows[24].tile_index, 1);
    assert.equal(out25.rendered.rows[24].rendered_price_label, '¥38.50-¥45.50');
    assert.equal(existsSync(png25), true);
    assert.deepEqual(readFileSync(png25).subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const offers40 = Array.from({ length: 40 }, (_, i) => ({
      offer_id: `SYNTH-40-${String(i + 1).padStart(3, '0')}`,
      title: `整套铝合金收纳架 现货 #${i + 1}`,
      price_cny: 40 + i,
      moq: 100,
      image_path: imgPath,
    }));
    const in40 = join(dir, 'offers-40.json');
    const png40 = join(dir, 'sheet-40.png');
    writeFileSync(in40, JSON.stringify(offers40), 'utf8');

    const res40 = await runCliMem([
      'contact-sheet', '--input', in40, '--output', png40, '--mode', '1688', '--cols', '5', '--rows', '8', '--offline',
    ]);
    assert.equal(res40.code, 0, res40.stderr);
    const out40 = JSON.parse(res40.stdout);
    assert.equal(out40.rendered.mode, '1688');
    assert.equal(out40.rendered.items_rendered, 40);
    assert.equal(out40.rendered.rows[39].tile_index, 40);

    const amz18 = Array.from({ length: 18 }, (_, i) => ({
      asin: `SYNTHAMZ${String(i + 1).padStart(2, '0')}`,
      price_usd: 39.99 + i,
      sales_30d: 120,
      image_path: imgPath,
    }));
    amz18[0] = { idx: 'A7', candidate_id: 'CAND-1', price_usd: 49.99, moq: 100, image_path: imgPath };
    const inAmz = join(dir, 'amz-18.json');
    const pngAmz = join(dir, 'amz-18.png');
    writeFileSync(inAmz, JSON.stringify({ listings: amz18 }), 'utf8');
    const resAmz = await runCliMem(['contact-sheet', '--input', inAmz, '--output', pngAmz, '--offline']);
    assert.equal(resAmz.code, 0, resAmz.stderr);
    const outAmz = JSON.parse(resAmz.stdout);
    assert.equal(outAmz.rendered.mode, 'amazon');
    assert.equal(outAmz.rendered.cols, 8);
    assert.equal(outAmz.rendered.items_rendered, 18);
    assert.equal(outAmz.rendered.rows[0].rendered_tile_label, '#A7');
    for (const render of [out25.rendered, outAmz.rendered]) {
      assert.equal(render.pages.length, 2);
      for (const page of render.pages) {
        const png = readFileSync(join(dir, page.output_name));
        assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1536, 768]);
      }
    }
  });
});

function makeSourceFactoryRankAnswers(offerId, {
  probability, rankTier = 'priority_complete_kit_factory', completeKitLikely = true, moldCluster = 'unique_mold',
}) {
  const ids = get1688OfferRankDecisionQuestionIds(offerId);
  return [
    { id: ids.completeKitPredicateId, type: 'predicate', probability, value: completeKitLikely },
    { id: ids.rankChoiceId, type: 'choice', value: rankTier },
    { id: ids.moldClusterChoiceId, type: 'choice', value: moldCluster },
  ];
}

test('supplier role and MOQ never outrank matching kit price, including archived role answers', () => {
  const offers = [
    { offer_id: 'reseller', supplier_id: 'party1', price_cny: 25, moq: 500 },
    { offer_id: 'maker', supplier_id: 'party2', price_cny: 30, moq: 100 },
  ];
  const answers = offers.flatMap(o => [
    ...makeSourceFactoryRankAnswers(o.offer_id, { probability: 0.9 }),
    { id: get1688OfferRankDecisionQuestionIds(o.offer_id).supplierRoleChoiceId,
      type: 'choice', value: o.offer_id === 'maker' ? 'source_factory' : 'probable_reseller_clone' },
  ]);
  const result = parse1688SearchRankingDecisionsResponses(offers, [{ answers }]);
  assert.equal(result.shortlist_to_open[0].offer_id, 'reseller');
});

test('1688 ranks separate legal factories with shared molds and keeps a real shop alias as a backup', () => {
  const shop = 'https://shop123.1688.com/page/offerlist.htm';
  const sharedImage = { moq: 100, code_image_cluster_id: 'same-image', image_sha256: 'd'.repeat(64) };
  const offers = [
    { ...sharedImage, offer_id: 'alpha', supplier_id: 'supplier-alpha', credit_code: 'credit-alpha', shop_url: `${shop}?spm=a`, price_cny: 30 },
    { ...sharedImage, offer_id: 'beta', supplier_id: 'supplier-beta', credit_code: 'credit-beta', shop_url: 'https://shop456.1688.com/', price_cny: 32 },
    { ...sharedImage, offer_id: 'alpha-alias', shop_url: `${shop}?spm=b`, price_cny: 34 },
  ];
  const requests = build1688SearchRankingDecisionsRequests({ offers, targetSpec: 'Assembled rack', contactSheetDataUrl: TINY_PNG_DATA_URI });
  const answers = offers.flatMap(offer => makeSourceFactoryRankAnswers(offer.offer_id, { probability: 0.9, moldCluster: 'mold_cluster_a' }));
  const searchPages = [{ page: 1, has_more: false, receipt_ref: 'observed-page', offer_ids: offers.map(offer => offer.offer_id) }];
  const ranked = parse1688SearchRankingDecisionsResponses(offers, [{ answers }], { requests, searchPages });
  assert.equal(ranked.comparable_offers_exhausted, false);
  assert.deepEqual(ranked.shortlist_to_open.map(offer => offer.offer_id), ['alpha', 'beta']);
  assert.deepEqual(ranked.cluster_backup_offers.map(offer => [offer.offer_id, offer.action, offer.backup_for_offer_id]), [
    ['alpha-alias', 'cluster_backup_hold', 'alpha'],
  ]);
  const form = { form_id: 'rack', spec_version: 2, spec_sha256: 'current' };
  const choices = (quotes, target_scope = form) => factoryOfferChoices({ ...ranked, target_scope }, form, quotes)
    .map(offer => offer.offer_id);
  const failed = { ...offers[0], vision_receipt: { result: { output: { spec_match_verdict: 'mismatch' } } } };
  assert.deepEqual(choices([]), ['alpha', 'beta']);
  assert.deepEqual(choices([failed]), ['alpha-alias', 'beta']);
  assert.deepEqual(choices([failed, offers[2]]), ['beta']);
  assert.deepEqual(choices([{ ...offers[0], quote_status: 'verified' }]), ['beta']);
  const onlyFirst = { shortlist_to_open: [offers[0]] };
  assert.deepEqual(factoryOfferChoices(onlyFirst, { ...form, spec_version: 1 }, []), [offers[0]]);
  assert.deepEqual(choices([], null), []);
  assert.deepEqual(choices([], { ...form, spec_version: 1 }), []);
  // The ranked list can include a same-shop link outside the shortlist.
  const alternate = { ...offers[0], offer_id: 'other-sku', action: 'eligible_to_open' };
  assert.deepEqual(factoryOfferChoices({ ...onlyFirst, target_scope: form, ranked_offers: [alternate] }, form, [failed]), [alternate]);
});

function makeOfferRankRefusals(offerId) {
  const ids = get1688OfferRankDecisionQuestionIds(offerId);
  return [ids.completeKitPredicateId, ids.rankChoiceId, ids.moldClusterChoiceId]
    .map(id => ({ id, type: 'refusal' }));
}

function makeFirstChoiceRankResponses(requests, probability) {
  return requests.map(({ questions }) => ({
    answers: questions.map(question => question.type === 'predicate'
      ? { id: question.id, type: 'predicate', value: true, probability }
      : { id: question.id, type: 'choice', value: question.choices[0].value }),
  }));
}

test('Issue #28 (1688 Luna offer-ranking contract + Terra detail HD handoff): ranks 30 offers in 1 call, shortlists <=3 distinct factories, NEVER eliminates product even when all offers demoted, and bridges cleanly to Terra HD vision', () => {
  assert.equal(MAX_1688_SEARCH_SHEET_TILES, 40);
  assert.ok(OFFER_1688_RANK_CHOICES.includes('priority_complete_kit_factory'));
  assert.ok(OFFER_1688_RANK_CHOICES.includes('plausible_needs_detail_check'));

  const targetSpec = {
    form_id: 'form-synth-walnut-rack',
    saleable_unit: '1 complete walnut organizer rack + 1 linen storage pouch',
    material: 'solid walnut wood + stainless steel pins + linen pouch',
    key_dimensions_mm: '240x180x85 mm, slot diameter 22 mm',
  };

  const offers30 = Array.from({ length: 30 }, (_, i) => ({
    offer_id: `OFF-${String(i + 1).padStart(3, '0')}`,
    title: `实木胡桃木收纳架含布袋整套 #${i + 1}`,
    price_cny: Number((35 + (i % 7) * 4.5).toFixed(2)),
    moq: i % 3 === 0 ? 50 : 100,
    factory_id: i === 1 ? 'FAC-01' : `FAC-${String(i + 1).padStart(2, '0')}`,
    factory_badge: i < 6 ? '源头工厂' : '贸易商',
    province: '广东深圳',
  }));

  const reqs = build1688SearchRankingDecisionsRequests({
    offers: offers30, targetSpec, contactSheetDataUrl: TINY_PNG_DATA_URI, imageDetail: 'high', promptCacheKey: 'sourcing-1688-rank-v1',
  });
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].model, 'gpt-6-luna');
  assert.equal('reasoning' in reqs[0], false);
  assert.equal('reasoning_effort' in reqs[0], false);
  assert.equal(reqs[0].questions.length, 90);
  assert.equal(reqs[0].questions.some(q => q.id.includes('supplier_role')), false);
  assert.equal(reqs[0].questions.some(q => /gate0_prohibited|exclude_product|reject_candidate/i.test(q.id)), false);

  assert.throws(
    () => build1688SearchRankingDecisionsRequests({
      offers: Array.from({ length: 41 }, (_, i) => ({ offer_id: `O-${i}`, price_cny: 30, moq: 100 })),
      targetSpec, contactSheetDataUrl: TINY_PNG_DATA_URI,
    }),
    /40/,
  );
  assert.throws(
    () => build1688SearchRankingDecisionsRequests({
      offers: [{ offer_id: 'O-EMAIL', price_cny: 30, moq: 100, factory_id: 'sales@factory-example.cn' }],
      targetSpec,
    }),
    /email/i,
  );

  const offers45 = Array.from({ length: 45 }, (_, i) => ({
    offer_id: `M-${String(i + 1).padStart(3, '0')}`, price_cny: 40 + i, moq: 100, factory_id: `MF-${i + 1}`,
  }));
  const multiReqs = build1688SearchRankingDecisionsRequests({
    offers: offers45, targetSpec, contactSheetDataUrls: [TINY_PNG_DATA_URI, TINY_PNG_DATA_URI],
  });
  assert.equal(multiReqs.length, 2);
  assert.equal(multiReqs[0].questions.length, 120);
  assert.equal(multiReqs[1].questions.length, 15);

  const priorityProbabilities = [0.90, 0.95, 0.88, 0.82, 0.78];
  const demoteTiers = ['demote_bare_part_or_incomplete', 'demote_wrong_spec_or_material', 'demote_trading_or_low_fit'];
  const answers = offers30.flatMap((offer, index) => {
    if (index < priorityProbabilities.length) {
      return makeSourceFactoryRankAnswers(offer.offer_id, { probability: priorityProbabilities[index] });
    }
    if (index === priorityProbabilities.length) return makeOfferRankRefusals(offer.offer_id);
    return makeSourceFactoryRankAnswers(offer.offer_id, {
      probability: 0.12,
      rankTier: demoteTiers[index % demoteTiers.length],
      completeKitLikely: false,
    });
  });

  const ranked = parse1688SearchRankingDecisionsResponses(offers30, [{ answers }], { requests: reqs });
  assert.equal(ranked.candidate_eliminated, false);
  assert.equal(ranked.product_status, 'retained_for_sourcing');
  assert.equal(ranked.comparable_offers_exhausted, false);
  assert.equal(ranked.next_step, 'open_detail_pages_for_terra_hd_verification');
  assert.equal(ranked.ranked_offers.length, 30);
  assert.equal(ranked.shortlist_to_open.length, BUSINESS_THRESHOLDS.max_1688_factories_to_check);
  assert.deepEqual(ranked.shortlist_to_open.map(o => o.offer_id), ['OFF-002', 'OFF-003', 'OFF-004']);
  assert.equal(ranked.demoted_offers.length, 24);
  const refusedOffer = ranked.ranked_offers.find(o => o.offer_id === 'OFF-006');
  assert.equal(refusedOffer.rank_tier, 'plausible_needs_detail_check');
  assert.equal(refusedOffer.complete_kit_likely, 'unknown');

  const allDemotedAnswers = offers30.flatMap(offer => makeSourceFactoryRankAnswers(offer.offer_id, {
    probability: 0.05,
    rankTier: 'demote_bare_part_or_incomplete',
    completeKitLikely: false,
  }));
  const allDemotedRes = parse1688SearchRankingDecisionsResponses(offers30, [{ answers: allDemotedAnswers }], { requests: reqs });
  assert.equal(allDemotedRes.candidate_eliminated, false);
  assert.equal(allDemotedRes.product_status, 'retained_for_sourcing');
  assert.equal(allDemotedRes.shortlist_to_open.length, 0);
  const [single] = offers30;
  const onlyFactory = [single, { ...single, offer_id: 'same-factory-second-listing' }];
  const pages = onlyFactory.map((offer, idx) => ({
    page: idx + 1, has_more: idx === 0, offer_ids: [offer.offer_id], receipt_ref: `synthetic-page-${idx + 1}`,
  }));
  const rank = (offers, searchPages, maxFactoriesToOpen = 1) => parse1688SearchRankingDecisionsResponses(offers, [{
    answers: offers.flatMap(offer => {
      const ids = get1688OfferRankDecisionQuestionIds(offer.offer_id);
      return [
        { id: ids.completeKitPredicateId, type: 'predicate', value: true },
        { id: ids.rankChoiceId, type: 'choice', value: 'priority_complete_kit_factory' },
      ];
    }),
  }], { searchPages, maxFactoriesToOpen });
  const form = { form_id: 'synthetic-form', spec_version: 1, spec_sha256: 'a'.repeat(64) };
  const proof = { ...rank(onlyFactory, pages), target_scope: form };
  const checkedQuote = {
    ...form, factory_id: single.factory_id, quote_status: 'verified',
    goods_first_order_promotion: 0, ui_readback_verified: true, actual_complete_sets: 100,
    sku_lines_json: JSON.stringify([single]),
  };
  assert.equal(proof.comparable_offers_exhausted, true);
  assert.equal(factorySearchState([checkedQuote], form, proof).needs_another_before_cost_kill, false);
  const supplier = { supplier_id: 'same-registered-supplier' };
  const rankedAliases = onlyFactory.map(offer => ({ ...offer, ...supplier }));
  const checkoutLabel = { ...supplier, factory_id: 'checkout-factory-label' };
  const checkedAlias = { ...checkedQuote, ...checkoutLabel, sku_lines_json: JSON.stringify([{ ...single, ...checkoutLabel }]) };
  assert.equal(factorySearchState([checkedAlias], form, { ...rank(rankedAliases, pages), target_scope: form })
    .needs_another_before_cost_kill, false);
  for (const target_scope of [undefined, { ...form, spec_version: 2 }, { ...form, spec_sha256: 'b'.repeat(64) }]) {
    assert.equal(factorySearchState([checkedQuote], form, { ...proof, target_scope }).needs_another_before_cost_kill, true);
  }
  const otherListing = { ...checkedQuote, sku_lines_json: JSON.stringify([{ ...single, offer_id: 'unobserved' }]) };
  assert.equal(factorySearchState([otherListing], form, proof).needs_another_before_cost_kill, true);
  for (const [field, first, second] of [
    ['seller_member_id', 'store-a', 'store-b'],
    ['shop_url', 'https://store-a.1688.com', 'https://store-b.1688.com'],
    ['company_name', 'Synthetic Store A', 'Synthetic Store B'],
  ]) {
    const conflicting = [{ ...single, factory_id: null, [field]: first }, { ...onlyFactory[1], factory_id: null, [field]: second }];
    assert.equal(rank(conflicting, pages).comparable_offers_exhausted, false, field);
    assert.equal(rank(conflicting, pages, 2).shortlist_to_open.length, 2, field);
  }
  assert.equal(rank(onlyFactory, pages.slice(0, 1)).comparable_offers_exhausted, false);
  assert.equal(rank(onlyFactory, [pages[1]]).comparable_offers_exhausted, false);
  assert.equal(rank(onlyFactory, [{ ...pages[0], has_more: false }]).comparable_offers_exhausted, false);
  assert.equal(rank([single, { ...onlyFactory[1], factory_id: 'other-factory' }], pages).comparable_offers_exhausted, false);
  assert.equal(rank([single, { ...onlyFactory[1], factory_id: null }], pages).comparable_offers_exhausted, false);
  assert.equal(allDemotedRes.next_step, 'refine_1688_search_or_manual_review');

  const terraParsed = parse1688VisionInspectResult({
    schema_version: 1, contract: 'VisionInspector1688', spec_match_verdict: 'mismatch',
    dimension_weight_findings: {
      product_dimensions_mm: '240x180x85', package_dimensions_mm: null, unit_weight_g: 420, package_weight_g: null,
      carton_pack_qty: 20, evidence_notes: 'Detail-page closeup shows molded ABS faux-walnut grain.',
    },
    sensitive_freebie_flags: { oil_or_glue: 'none', battery_type: 'none', strong_magnet: 'none', notes: 'No freebies.' },
    component_gaps: ['Material mismatch: ABS', 'Missing linen storage pouch', 'Slot diameter 16 mm'],
    wangwang_questions: ['请问该款是否有真黑胡桃实木现货版本，100套裸货单价和交期是多少？', '请问是否可以同一工厂齐套配齐麻布收纳袋及22mm孔径规格？'],
  });
  assert.equal(terraParsed.valid, true);
  assert.equal(terraParsed.spec_match_verdict, 'mismatch');
  assert.equal(terraParsed.component_gaps.length, 3);
  assert.equal(terraParsed.wangwang_questions.length, 2);
});

test('Issue #28 Astra review regressions (1688 & Luna): low-prob needs_review, probabilities/multi-sheet/seller-dedup/all-refused/replay/chunk/PII/bad-port', async () => {
  const lowProbCands = [
    { candidate_id: 'LP-PAT', title: 'Magnetic Workshop Clamp', suspected_patent: true, price_usd: 39.99 },
    { candidate_id: 'LP-PWR', title: 'Cordless Ultrasonic Cleaner', is_powered: true, price_usd: 44.99 },
    { candidate_id: 'LP-ZOOM', title: 'Specialty Doweling Jig', price_usd: 49.99 },
    { candidate_id: 'LP-APP', title: 'Cotton Crew T-Shirt', root_category: 'Clothing, Shoes & Jewelry', price_usd: 32.99 },
  ];
  const lpAnswers = lowProbCands.flatMap(c => {
    const q = getStage1DecisionQuestionIds(c.candidate_id);
    return [{ id: q.predicateId, type: 'predicate', probability: 0.05, value: false }, { id: q.choiceId, type: 'choice', value: c.candidate_id === 'LP-ZOOM' ? 'unclear_needs_zoom' : 'exact_peer' }];
  });
  const lpParsed = parseStage1DecisionsResponses(lowProbCands, [{ answers: lpAnswers }], { gate0Config: { enforce_red_ocean_skip: true } });
  const lpById = Object.fromEntries(lpParsed.items.map(it => [it.candidate_id, it]));
  assert.equal(lpById['LP-PAT'].needs_review, true);
  assert.equal(lpById['LP-PWR'].needs_review, true);
  assert.equal(lpById['LP-ZOOM'].needs_review, true);
  assert.equal(lpById['LP-APP'].gate0_status, 'skipped_red_ocean');
  assert.equal(lpById['LP-APP'].triage_disposition, 'skipped_red_ocean_default');

  const targetSpec = { form_id: 'form-reg', saleable_unit: '1 kit' };
  const sellerOffers = [
    { offer_id: 'SO-1', title: '整套胡桃木架A1', price_cny: 31, moq: 100, seller_member_id: 'MEM-A' },
    { offer_id: 'SO-2', title: '整套胡桃木架A2', price_cny: 32, moq: 100, seller_member_id: 'MEM-A' },
    { offer_id: 'SO-3', title: '整套胡桃木架A3', price_cny: 33, moq: 100, seller_member_id: 'MEM-A' },
    { offer_id: 'SO-4', title: '整套胡桃木架B1', price_cny: 34, moq: 100, seller_member_id: 'MEM-B' },
  ];
  const sellerReqs = build1688SearchRankingDecisionsRequests({ offers: sellerOffers, targetSpec, contactSheetDataUrl: TINY_PNG_DATA_URI });
  const sellerAnswers = sellerOffers.flatMap((o, idx) => {
    const q = get1688OfferRankDecisionQuestionIds(o.offer_id);
    const extra = [
      { id: q.moldClusterChoiceId, type: 'choice', value: 'unique_mold' },
    ];
    if (idx === 0) {
      return [
        { id: q.completeKitPredicateId, type: 'predicate', probability: 0.92, value: true },
        { id: q.rankChoiceId, type: 'choice', value: 'priority_complete_kit_factory', choice_probabilities: { priority_complete_kit_factory: 0.91, plausible_needs_detail_check: 0.09 } },
        ...extra,
      ];
    }
    return [
      { id: q.completeKitPredicateId, type: 'predicate', probability: 0.90 - idx * 0.02, value: true },
      { id: q.rankChoiceId, type: 'choice', probabilities: [{ value: 'priority_complete_kit_factory', probability: 0.88 }, { value: 'plausible_needs_detail_check', probability: 0.12 }] },
      ...extra,
    ];
  });

  const jsonReplayedReqs = JSON.parse(JSON.stringify(sellerReqs));
  const tamperedOffers = sellerOffers.map(o => ({ ...o, price_cny: 999, seller_member_id: 'TAMPERED' }));
  const sellerParsed = parse1688SearchRankingDecisionsResponses(tamperedOffers, [{ answers: sellerAnswers }], { requests: jsonReplayedReqs });
  assert.deepEqual(sellerParsed.shortlist_to_open.map(o => o.offer_id), ['SO-1', 'SO-4']);
  assert.equal(sellerParsed.shortlist_to_open[0].price_cny, 31);
  assert.equal(sellerParsed.shortlist_to_open[0].sheet_index, 1);
  assert.equal(sellerParsed.shortlist_to_open[0].tile_index, 1);

  assert.throws(
    () => parse1688SearchRankingDecisionsResponses(sellerOffers, [{ answers: sellerAnswers }], {
      requests: jsonReplayedReqs, tileBindings: { 'SO-1': { sheet_index: 5, tile_index: 39 } },
    }),
    /Conflicting tileBindings/i,
  );
  assert.throws(
    () => build1688SearchRankingDecisionsRequests({ offers: [{ offer_id: 'EM-1', title: 'Contact boss@factory.cn for quote', price_cny: 30, moq: 100 }], targetSpec }),
    /email/i,
  );
  assert.throws(
    () => build1688SearchRankingDecisionsRequests({ offers: [{ offer_id: 'EM-2', title: 'Valid title', factory_badge: 'sales@shop.cn', price_cny: 30, moq: 100 }], targetSpec }),
    /email/i,
  );
  assert.throws(
    () => parse1688SearchRankingDecisionsResponses(sellerOffers, [{ answers: [{ id: 'foreign_secret@supplier.cn', type: 'predicate', value: false }] }]),
    err => err instanceof TypeError && !String(err.message).includes('secret@supplier.cn'),
  );

  const allRefusedAnswers = sellerOffers.flatMap(offer => makeOfferRankRefusals(offer.offer_id));
  const refusedRes = parse1688SearchRankingDecisionsResponses(sellerOffers, [{ answers: allRefusedAnswers }], { requests: sellerReqs });
  assert.equal(refusedRes.candidate_eliminated, false);
  assert.equal(refusedRes.product_status, 'retained_for_sourcing');
  assert.equal(refusedRes.summary.all_refused, true);
  assert.equal(refusedRes.shortlist_to_open.length, 0);
  assert.equal(refusedRes.next_step, 'refine_1688_search_or_manual_review');
  assert.equal(refusedRes.fallback_price_order_offers.length, 4);
  assert.equal(refusedRes.fallback_price_order_offers[0].offer_id, 'SO-1');

  const make25 = prefix => Array.from({ length: 25 }, (_, i) => ({
    offer_id: `${prefix}-${i + 1}`, tile_index: i + 1, price_cny: 30 + i, moq: 100, factory_id: `${prefix}-F-${i + 1}`,
  }));
  const sheetA = make25('SA');
  const sheetB = make25('SB');
  const twoSheetReqs = build1688SearchRankingDecisionsRequests({
    sheets: [{ contactSheetDataUrl: TINY_PNG_DATA_URI, offers: sheetA }, { contactSheetDataUrl: TINY_PNG_DATA_URI, offers: sheetB }],
    targetSpec,
  });
  assert.equal(twoSheetReqs.length, 2);
  const ansA = sheetA.flatMap(offer => makeSourceFactoryRankAnswers(offer.offer_id, { probability: 0.7 }));
  const ansB = sheetB.flatMap(offer => makeSourceFactoryRankAnswers(offer.offer_id, {
    probability: 0.6,
    rankTier: 'plausible_needs_detail_check',
  }));
  assert.throws(
    () => parse1688SearchRankingDecisionsResponses([...sheetA, ...sheetB], [{ answers: [...ansA, ...ansB] }], { requests: twoSheetReqs }),
    /must match requests length/i,
  );
  const twoSheetParsed = parse1688SearchRankingDecisionsResponses([...sheetA, ...sheetB], [{ answers: ansA }, { answers: ansB }], { requests: twoSheetReqs });
  assert.equal(twoSheetParsed.ranked_offers.find(o => o.offer_id === 'SB-1').sheet_index, 2);
  assert.equal(twoSheetParsed.ranked_offers.find(o => o.offer_id === 'SB-1').tile_index, 1);

  await withTempDirAsync('issue28-cap45-', async dir => {
    const imgPath = join(dir, 'ok.png');
    writeFileSync(imgPath, Buffer.from(TINY_PNG_B64, 'base64'));
    const offers45 = Array.from({ length: 45 }, (_, i) => ({
      offer_id: `CAP-${i + 1}`, title: `整套木架 ${i + 1}`, price_cny: 35 + i,
      moq: i === 0 ? 'leak@supplier.cn' : 100,
      image_url: i === 0 ? 'https://example.com:abc/bad-port.png' : undefined,
      image_path: i === 0 ? undefined : imgPath,
    }));
    const inCap = join(dir, 'cap45.json');
    const outCap = join(dir, 'cap45.png');
    writeFileSync(inCap, JSON.stringify({ title: 'Contact owner@factory.cn Sheet', offers: offers45 }), 'utf8');
    const resCap = await runCliMem(['contact-sheet', '--input', inCap, '--output', outCap, '--mode', '1688', '--cols', '6', '--rows', '7']);
    assert.equal(resCap.code, 0, resCap.stderr);
    const outCapJson = JSON.parse(resCap.stdout);
    assert.equal(outCapJson.rendered.items_rendered, 45);
    assert.equal(outCapJson.rendered.title, 'Contact [REDACTED] Sheet');
    assert.equal(outCapJson.rendered.rows[0].moq, null);
    assert.equal(outCapJson.rendered.rows[0].image_status, 'http_blocked');

  });
});

test('Stage 3B independent audit hardening (1688 & Luna): patent-pending Luna clamp, metadata-only >40 offers, cross-field dedup, multi-sheet same-URI replay, and all-choices-refused', () => {
  const s1Cands = [
    { candidate_id: 'PAT-TITLE', title: 'Magnetic Mahjong Rack Patent Pending Design', price_usd: 59.99 },
    { candidate_id: 'PWR-DISABLED', title: 'Cordless Heated Espresso Cup Warmer', price_usd: 42.99 },
  ];
  const s1Res = parseStage1DecisionsResponses(s1Cands, [{
    answers: [
      { id: getStage1DecisionQuestionIds('PAT-TITLE').predicateId, type: 'predicate', probability: 0.92, value: true },
      { id: getStage1DecisionQuestionIds('PAT-TITLE').choiceId, type: 'choice', value: 'exact_peer' },
      { id: getStage1DecisionQuestionIds('PWR-DISABLED').predicateId, type: 'predicate', probability: 0.10, value: false },
      { id: getStage1DecisionQuestionIds('PWR-DISABLED').choiceId, type: 'choice', value: 'exact_peer' },
    ],
  }], { gate0Config: { allow_low_risk_powered_non_3c: false, enforce_red_ocean_skip: true } });
  const patItem = s1Res.items.find(i => i.candidate_id === 'PAT-TITLE');
  assert.equal(patItem.gate0_status, 'allowed');
  assert.equal(patItem.triage_disposition, 'amber_manual_review');
  assert.equal(patItem.needs_review, true);
  assert.equal(patItem.luna_non_overreach_clamped, true);
  assert.notEqual(s1Res.items.find(i => i.candidate_id === 'PWR-DISABLED').triage_disposition, 'skipped_red_ocean_default');
  assert.equal(s1Res.summary.gate0_skipped_red_ocean_count, 0);

  const offers42 = Array.from({ length: 42 }, (_, i) => ({
    offer_id: `META-${i + 1}`, tile_index: i + 1, factory_id: `MF-${i + 1}`, price_cny: 40 + i, moq: 100, title: 'Solid Wood Rack',
  }));
  const metaReqs = build1688SearchRankingDecisionsRequests({ offers: offers42, targetSpec: 'Solid Wood Rack' });
  const metaResps = makeFirstChoiceRankResponses(metaReqs, 0.85);
  const metaParsed = parse1688SearchRankingDecisionsResponses(offers42, metaResps, { requests: metaReqs });
  assert.equal(metaParsed.candidate_eliminated, false);
  assert.equal(metaParsed.shortlist_to_open.length, 3);
  assert.equal(metaParsed.ranked_offers[0].sheet_index, null);
  assert.equal(metaParsed.ranked_offers[0].tile_index, null);

  const crossFieldOffers = [
    { offer_id: 'CF-1', factory_id: 'fac-A', seller_member_id: 'seller-A', price_cny: 30, moq: 100, title: 'Kit 1' },
    { offer_id: 'CF-2', seller_member_id: 'seller-A', price_cny: 31, moq: 100, title: 'Kit 2 (same seller)' },
    { offer_id: 'CF-3', factory_id: 'fac-B', price_cny: 35, moq: 100, title: 'Kit 3' },
    { offer_id: 'CF-4', factory_id: 'fac-C', price_cny: 36, moq: 100, title: 'Kit 4' },
  ];
  const cfReqs = build1688SearchRankingDecisionsRequests({ offers: crossFieldOffers, targetSpec: 'Kit' });
  const cfResps = makeFirstChoiceRankResponses(cfReqs, 0.9);
  const cfParsed = parse1688SearchRankingDecisionsResponses(crossFieldOffers, cfResps, { requests: cfReqs });
  assert.deepEqual(cfParsed.shortlist_to_open.map(o => o.offer_id), ['CF-1', 'CF-3', 'CF-4']);

  const dupImgReqs = build1688SearchRankingDecisionsRequests({
    sheets: [
      { contactSheetDataUrl: TINY_PNG_DATA_URI, offers: [{ offer_id: 'S1-1', tile_index: 1, price_cny: 30, moq: 100, title: 'A' }] },
      { contactSheetDataUrl: TINY_PNG_DATA_URI, offers: [{ offer_id: 'S2-1', tile_index: 1, price_cny: 32, moq: 100, title: 'B' }] },
    ],
    targetSpec: 'Kit',
  });
  const dupImgJson = JSON.parse(JSON.stringify(dupImgReqs));
  const dupImgResps = makeFirstChoiceRankResponses(dupImgJson, 0.9);
  const dupImgParsed = parse1688SearchRankingDecisionsResponses(null, dupImgResps, { requests: dupImgJson });
  assert.equal(dupImgParsed.ranked_offers.find(o => o.offer_id === 'S1-1').sheet_index, 1);
  assert.equal(dupImgParsed.ranked_offers.find(o => o.offer_id === 'S2-1').sheet_index, 2);

  const partialRefOffers = [
    { offer_id: 'PR-1', factory_id: 'pf-1', price_cny: 20, moq: 100, title: 'Bare' },
    { offer_id: 'PR-2', factory_id: 'pf-2', price_cny: 25, moq: 100, title: 'Bare 2' },
  ];
  const prReqs = build1688SearchRankingDecisionsRequests({ offers: partialRefOffers, targetSpec: 'Kit' });
  const prResps = prReqs.map(r => ({
    answers: r.questions.map(q => q.type === 'predicate' ? { id: q.id, type: 'predicate', value: false, probability: 0.02 } : { id: q.id, type: 'refusal' }),
  }));
  const prParsed = parse1688SearchRankingDecisionsResponses(partialRefOffers, prResps, { requests: prReqs });
  assert.equal(prParsed.candidate_eliminated, false);
  assert.equal(prParsed.shortlist_to_open.length, 0);
  assert.equal(prParsed.next_step, 'refine_1688_search_or_manual_review');
  assert.equal(prParsed.fallback_price_order_offers.length, 2);


});

function buildMultiSkuCandidate({ id, skuLines, samplePending = false, seasonal = false }) {
  const cand = structuredClone(synthBatch.candidates[0]);
  cand.id = id;
  cand.label = `Synthetic Kit (${id})`;
  const evId = cand.evidence[0].id;
  const sc = cand.economics.scenarios[0];
  sc.id = 'sc-kit-50pct';
  sc.cost_ledger.id = sc.id;
  sc.cost_ledger.price_usd = 50.00;
  sc.cost_ledger.fx_cny_per_usd = 7.2;
  cand.screening.reference_price_usd.value = 50.00;
  cand.screening.reference_price_usd.supported_price_range = [45.00, 55.00];

  const ledger = sc.cost_ledger;
  const line = id => ledger.lines.find(row => row.id === id);
  const totalGoodsCny = skuLines.reduce((sum, row) => sum + row.ordered_qty * row.unit_price_cny, 0);
  Object.assign(line('procurement'), {
    amount_usd: Number((totalGoodsCny / (100 * 7.2)).toFixed(10)), fx_cny_per_usd: 7.2, sku_lines: structuredClone(skuLines),
  });
  ledger.cost_basis = 'bare_goods_1688';
  ledger.bare_goods_screening = true;
  const domestic = line('domestic_freight');
  Object.assign(domestic, { status: 'not_applicable', amount_usd: 0, bare_goods_screening: true });
  delete domestic.order_units;
  delete domestic.first_order_promotion;

  Object.assign(ledger.fee_context, structuredClone(ISSUE23_WIN_2027));
  for (const id of ['fulfillment', 'referral', 'returns_processing', 'storage']) {
    const basis = line(id)?.fee_basis;
    if (!basis) continue;
    const { from, through } = id === 'storage' ? ledger.fee_context.storage : ledger.fee_context.sales;
    Object.assign(basis, { effective_from: from, effective_through: through });
  }
  line('fulfillment').fee_basis.price_band = '10_to_50';
  line('storage').fee_basis.months = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  Object.assign(line('headhaul'), { amount_usd: 2, components: ['ocean_freight', 'carrier_bond'] });
  delete line('headhaul').cny_derivation;
  const replenishment = { steady_state_replenishment: true, multi_destination_headhaul_verified: true };
  Object.assign(ledger, replenishment);
  Object.assign(line('placement'), { amount_usd: 0, status: 'not_applicable' });
  Object.assign(line('placement').fee_basis, replenishment, { split_option: 'amazon_optimized' });
  delete sc.margin;
  delete sc.contribution_usd;
  cand.economics.expected_primary_scenarios = [{ id: sc.id, status: 'active' }];

  if (samplePending) {
    cand.judgments.specific_design_rights.prescreen_completed = true;
    cand.judgments.applicable_public_requirements.prescreen_completed = true;
    cand.judgments.existing_solution_fit = {
      anchor: null,
      complete_set_verified: true,
      sample_check_required: true,
      reason: '1688 现货齐套已核实，细节公差待拿样核验',
      evidence: [evId],
    };
  }

  if (seasonal) {
    cand.product_seasonality = 'seasonal';
    cand.economics = buildPairedSeasonalOperatingPeriods({
      saleable_unit: cand.economics.saleable_unit, off_peak_scenarios: [sc], storage_evidence: [evId],
      cubic_feet_per_unit: 12 * 8 * 4 / 1728,
    });
    const peak = cand.economics.operating_periods[1].scenarios[0].cost_ledger;
    for (const fee of peak.lines) {
      if (['referral', 'returns_processing', 'other_applicable'].includes(fee.id) && fee.fee_basis) {
        fee.fee_basis.effective_through = peak.fee_context.sales.through;
      }
    }
  }
  return cand;
}

function rackAndBag(factory_id, rack, bag) {
  const sku = syntheticKitQuote.sku_lines[0];
  return [
    { ...sku, component_id: 'rack', factory_id, unit_price_cny: 42, ...rack },
    { ...sku, component_id: 'bag', factory_id, unit_price_cny: 18, ...bag },
  ];
}

function scoreKitBatch(candidate) {
  return scoreBatch({ schema_version: 1, profile_revision: 59, candidates: [candidate] }, r59Profile);
}

test('single-factory kits retain their eligibility, margin and score in either component order', () => {
  const [rackA, bagA] = rackAndBag('A',
    { offer_id: 'off-rack-a', sku_id: 'sku-rack' },
    { offer_id: 'off-bag-a', sku_id: 'sku-bag' },
  );
  const bagB = { ...bagA, offer_id: 'off-bag-b', factory_id: 'B' };
  const same = [rackA, bagA];
  const cross = [rackA, bagB];
  for (const sku_lines of [same, cross]) {
    const kit = evaluateSingleFactoryCompleteKit({ sku_lines });
    assert.equal(kit.is_single_factory_complete_kit, sku_lines === same);
    assert.equal(kit.status, sku_lines === same ? 'single_factory_complete_kit' : 'incomplete_cross_factory_kit');
    if (sku_lines === cross) assert.deepEqual(kit.distinct_factory_ids, ['a', 'b']);
    assert.deepEqual(evaluateSingleFactoryCompleteKit({ sku_lines: sku_lines.toReversed() }), kit);
  }
  const { factory_id, ...unattributed } = bagA;
  assert.equal(evaluateSingleFactoryCompleteKit({ sku_lines: [rackA, { ...bagA, factory_id: 'a' }] }).status,
    'single_factory_complete_kit');
  for (const incomplete of [{ factory_id: 'A', sku_lines: [bagB] }, { sku_lines: [rackA, unattributed] }]) {
    assert.equal(evaluateSingleFactoryCompleteKit(incomplete).status, 'incomplete_cross_factory_kit');
  }

  const store = openSelectionStore(':memory:');
  try {
    store.upsertCandidateForm({
      form_id: 'form-issue6-kit',
      product_family_key: 'issue6-kit',
      label: 'Issue 6 Synthetic Rack + Bag Kit',
      buyer_task: 'Store desktop rack with carrying bag',
      saleable_set_composition: [component('rack', 1), component('bag', 1)],
    });
    const baseQuoteFields = {
      form_id: 'form-issue6-kit',
      observed_at: '2026-11-26T10:00:00Z',
      redacted_destination: '广东深圳',
      raw_readback_ref: 'ev-kit-1',
      goods_first_order_promotion: false,
      freight_first_order_promotion: false,
      pricing_basis: 'bare_goods_1688',
      bare_goods_screening: true,
      fx_cny_per_usd: 7.2,
      pkg: { length_in: 12, width_in: 8, height_in: 4, unit_weight_lb: 1.5 },
      ui_readback: DEFAULT_R59_UI_READBACK,
      goods_cny_total: 6000,
      domestic_freight_cny_total: null,
    };
    const save = (quote_id, sku_lines) => store.recordSourcingQuote1688({ ...baseQuoteFields, quote_id, sku_lines }).quote;
    const qSame = save('q-same-a', same);
    assert.equal(qSame.quote_status, 'verified');
    assert.equal(qSame.factory_id, 'A');

    const qCross = save('q-cross-ab', cross);
    assert.equal(qCross.quote_status, 'incomplete_cross_factory_kit');
    assert.equal(qCross.factory_id, null);
    assert.match(qCross.kit_note, /单一工厂/);
  } finally {
    store.close();
  }

  for (const samplePending of [false, true]) {
    for (const skuLines of [same, cross]) {
      const id = skuLines === same ? 'cand-same' : 'cand-cross';
      const card = buildMultiSkuCandidate({ id, skuLines, samplePending });
      const result = scoreKitBatch(card);
      const [score] = result.candidates;
      const reversed = buildMultiSkuCandidate({ id, skuLines: skuLines.toReversed(), samplePending });
      const [other] = scoreKitBatch(reversed).candidates;
      const costs = score.diagnostics.economics;
      const kit = costs.scenarios[0].single_factory_complete_kit;
      assert.equal(costs.scenarios.length, 1);
      assert.deepEqual(other.qualification, score.qualification);
      assert.deepEqual(other.total_range, score.total_range);
      assert.deepEqual(other.core_85_range, score.core_85_range);
      assert.deepEqual(other.diagnostics.economics.margin_range, costs.margin_range);
      assert.deepEqual(other.diagnostics.economics.scenarios[0].single_factory_complete_kit, kit);
      assert.equal(score.qualification.counts_toward_target, skuLines === same);
      if (skuLines === same) {
        assert.equal(score.qualification.mode, samplePending ? 'sample_pending_qualifying' : 'comparable');
        if (!samplePending) assert.equal(score.queue, 'comparable');
        assert.ok(costs.margin_range[0] >= 0.45);
      } else {
        assert.equal(kit.status, 'incomplete_cross_factory_kit');
        assert.deepEqual(kit.distinct_factory_ids, ['a', 'b']);
        assert.equal(score.queue, 'pending');
        assert.notEqual(score.qualification.mode, 'sample_pending_qualifying');
        assert.equal(result.summary.qualifying, 0);
      }
    }

    const seasonal = skuLines => buildMultiSkuCandidate({ id: 'seasonal-kit', skuLines, samplePending, seasonal: true });
    const complete = seasonal(same);
    const accepted = scoreKitBatch(complete).candidates[0];
    assert.equal(accepted.qualification.counts_toward_target, true, JSON.stringify(accepted.qualification));
    assert.equal(accepted.qualification.mode, samplePending ? 'seasonal_sample_pending_qualifying' : 'seasonal_eligible');
    const mixed = scoreKitBatch(seasonal(cross)).candidates[0];
    assert.equal(mixed.qualification.counts_toward_target, false);
    assert.equal(mixed.operating_periods[0].diagnostics.economics.scenarios.length, 1);
    complete.economics.operating_periods[1].scenarios[0].bare_part_only = true;
    assert.equal(scoreKitBatch(complete).candidates[0].qualification.counts_toward_target, false);
  }

  const mixed = buildMultiSkuCandidate({ id: 'cross', skuLines: cross });
  const directCalc = calculateEconomics(mixed.economics.scenarios[0].cost_ledger);
  assert.equal(directCalc.scoring_supported, false);
  assert.equal(directCalc.single_factory_complete_kit.status, 'incomplete_cross_factory_kit');

  const piiCrossCand = buildMultiSkuCandidate({
    id: 'cand-cross-pii-safe',
    skuLines: [
      { ...rackA, factory_id: undefined, seller_member_id: 'factory-alpha-secret-token' },
      { ...bagB, factory_id: undefined, seller_member_id: 'factory-beta-secret-token' },
    ],
  });
  const resPiiCross = scoreKitBatch(piiCrossCand);
  const html = renderReport(resPiiCross, { schema_version: 1, profile_revision: 59, candidates: [piiCrossCand] });
  assert.match(html, /单件利润与费用拆解/, 'Report must still render the preserved procurement scenario waterfall');
  assert.match(html, /检测到 2 家不同工厂拼套/, 'Report must show safe count of distinct factories');
  assert.doesNotMatch(html, /factory-alpha-secret-token|factory-beta-secret-token/, 'Report must NEVER leak raw factory/seller identifiers into shareable HTML');
  assert.doesNotMatch(html, /完整可比 1|入围 1/);
});


test('factory identity, kit completeness, fit evidence and margin qualification', async () => {
  function evaluateSuppliers(rack, bag) {
    return evaluateSingleFactoryCompleteKit({
      sku_lines: [
        { component_id: 'rack', ...rack, qty_per_saleable_set: 1 },
        { component_id: 'bag', ...bag, qty_per_saleable_set: 1 },
      ],
    });
  }

  const numSame = evaluateSuppliers({ factory_id: 101 }, { factory_id: 101 });
  assert.equal(numSame.is_single_factory_complete_kit, true);
  assert.equal(numSame.resolved_factory_id, '101');

  const numCross = evaluateSuppliers({ factory_id: 101 }, { factory_id: 202 });
  assert.equal(numCross.is_cross_factory_or_incomplete, true);
  assert.deepEqual(numCross.distinct_factory_ids, ['101', '202']);

  const alias = { factory_id: 'FAC-1', supplier_id: 'SUP-ALIAS-1' };
  const aliasSame = evaluateSuppliers(alias, alias);
  assert.equal(aliasSame.is_single_factory_complete_kit, true);
  assert.equal(aliasSame.resolved_factory_id, 'FAC-1');

  const disjointFields = evaluateSuppliers({ factory_id: 'FAC-1' }, { supplier_id: 'SUP-2' });
  assert.equal(disjointFields.is_cross_factory_or_incomplete, true);

  const shopSame = evaluateSuppliers(
    { shop_url: 'https://shop123.1688.com/page/offerlist.htm?spm=a1' },
    { shop_url: 'https://shop123.1688.com/page/offerlist.htm?spm=b2' },
  );
  assert.equal(shopSame.is_single_factory_complete_kit, true);
  assert.equal(
    resolveVerifiedFactoryKey({ shop_url: 'https://shop123.1688.com/page/offerlist.htm?spm=a1' }),
    resolveVerifiedFactoryKey({ shop_url: 'https://shop123.1688.com/page/offerlist.htm?spm=b2' }),
  );

  const [rackA, bagA] = rackAndBag('A',
    { offer_id: 'o1', sku_id: 's1' },
    { offer_id: 'o2', sku_id: 's2' },
  );
  const bagB = { ...bagA, factory_id: 'B' };

  const conflictCand = buildMultiSkuCandidate({ id: 'cand-conflict-sku', skuLines: [rackA, bagA] });
  conflictCand.economics.scenarios[0].sku_lines = [rackA, bagB];
  const resConflict = scoreKitBatch(conflictCand).candidates[0];
  assert.equal(resConflict.qualification.counts_toward_target, false);

  const missingCompCand = buildMultiSkuCandidate({ id: 'cand-missing-comp', skuLines: [rackA] });
  missingCompCand.saleable_set_composition = [component('rack', 1), component('bag', 1)];
  const resMissingComp = scoreKitBatch(missingCompCand).candidates[0];
  assert.equal(resMissingComp.qualification.counts_toward_target, false);

  const fitFalseCand = buildMultiSkuCandidate({ id: 'cand-fit-false', skuLines: [rackA, bagA] });
  fitFalseCand.judgments.existing_solution_fit = {
    ...fitFalseCand.judgments.existing_solution_fit,
    complete_set_verified: false,
  };
  const resFitFalse = scoreKitBatch(fitFalseCand).candidates[0];
  assert.equal(resFitFalse.qualification.counts_toward_target, false);

  const rejectedSpecCand = buildMultiSkuCandidate({ id: 'cand-rej-spec', skuLines: [rackA, bagA] });
  rejectedSpecCand.economics.scenarios[0].quote_status = 'rejected_spec';
  const resRejSpec = scoreKitBatch(rejectedSpecCand).candidates[0];
  assert.equal(resRejSpec.qualification.counts_toward_target, false);

  const barePart = { ...syntheticKitQuote, bare_part_only: true };
  assert.equal(evaluateSingleFactoryCompleteKit(barePart).status, 'incomplete_cross_factory_kit');
  const incomplete = bindQuoteEvidence(barePart, { form_id: barePart.form_id }, { gaps: ['Missing insert'] });
  const normalized = normalizeCanonical1688QuoteInput(incomplete);
  assert.equal(normalized.quote_status, 'pending');
  assert.equal(normalized.actual_complete_sets, 0);
});

test('evergreen Q4 peak kit completeness and embedded PII in factory records', async () => {
  const [rackA, bagA] = rackAndBag('FAC-EVG-A',
    { offer_id: 'off-r1', sku_id: 'sku-r1' },
    { offer_id: 'off-b1', sku_id: 'sku-b1' },
  );
  const evgMissingPeakComp = buildMultiSkuCandidate({ id: 'cand-evg-peak-missing-bag', skuLines: [rackA, bagA], seasonal: true });
  evgMissingPeakComp.product_seasonality = 'evergreen';
  evgMissingPeakComp.saleable_set_composition = [component('rack', 1), component('bag', 1)];
  const peakPeriod = evgMissingPeakComp.economics.operating_periods.find(p => p.id === 'peak');
  const peakProc = peakPeriod.scenarios[0].cost_ledger.lines.find(l => l.id === 'procurement');
  peakProc.sku_lines = [rackA];
  peakProc.amount_usd = Number(((42 * 100) / (100 * 7.2)).toFixed(10));
  const evgRes = scoreKitBatch(evgMissingPeakComp).candidates[0];
  assert.equal(evgRes.qualification.counts_toward_target, false, 'Evergreen Q4 companion peak omitting a required kit component must NEVER unwrap or qualify');

});

const ISSUE23_EXPECTED_DISCLOSURE = '当前按 1688 裸货价算，未含国内到深圳运费（常规约占 0.5%～1.5%，超大超重抛货拿样下单前实询）';
const ISSUE23_STD_PKG = { id: 'pkg-std', length_in: 10, width_in: 8, height_in: 3, weight_lb: 1.0 };
const ISSUE23_REF_TERMS = {
  referral_fraction: 0.15,
  refund_admin_fraction: 0.20,
  refund_admin_cap_usd: 5.00,
  minimum_referral_usd: 0.30,
};
const ISSUE23_WIN_2027 = {
  sales: { from: '2027-02-01', through: '2027-10-14' },
  storage: { from: '2027-02-01', through: '2027-09-30' },
  inbound: { from: '2027-01-15', through: '2027-10-14' },
};

test('verified quotes preserve the cheapest bare-goods offer in either order, independent of advisory freight', () => {
  const offers = [['first', 'factory-1', 45, 120], ['bare', 'factory-2', 40, null], ['advisory', 'factory-3', 38, 500]];
  for (const rows of [offers, offers.toReversed()]) {
    const store = openSelectionStore(':memory:');
    try {
      const { form } = store.upsertCandidateForm({
        form_id: 'f-mig', product_family_key: 'fam-mig', label: 'Kit', buyer_task: 'Store tools',
        saleable_set_composition: [component('unit', 1)],
      });
      let cheapest = Infinity;
      for (const [index, [id, factory, price, freight]] of rows.entries()) {
        const { quote } = store.recordSourcingQuote1688(makeSingleSkuCheckout({
          quote_id: id, form_id: form.form_id, factory_id: factory, spec_variant_key: 'std-v1',
          observed_at: '2026-11-26T10:00:00Z', quote_status: 'verified',
          domestic_freight_cny_total: freight, fx_cny_per_usd: 7.2, raw_readback_ref: 'readback://1688/' + id,
          sku: { component_id: 'unit', offer_id: id, sku_id: id, factory_id: factory, unit_price_cny: price },
        }));
        assert.equal(quote.factory_id, factory);
        assert.equal(quote.domestic_freight_cny_total, freight);
        cheapest = Math.min(cheapest, price);
        assert.equal(quote.quote_status, price === cheapest ? 'verified' : 'superseded_uncompetitive');
        const history = store.getQuotesForForm(form.form_id);
        assert.equal(history.length, index + 1);
        for (const saved of history) {
          assert.equal(saved.quote_status, saved.goods_cny_total === cheapest * 100 ? 'verified' : 'superseded_uncompetitive');
        }
      }
    } finally { store.close(); }
  }
});

const issue23Terms = {
  pkg: ISSUE23_STD_PKG, refund_fraction: 0.04, fee_category: 'Home and Kitchen',
  referral_terms: ISSUE23_REF_TERMS, collection_rate: 0.006,
};
const issue23Order = { pkg: ISSUE23_STD_PKG, price_usd: 45, fx_cny_per_usd: 7.2, order_units: 100 };
const issue23Quote = { goods_cny_total: 4200, actual_sets: 100, fx_cny_per_usd: 7.2, pkg: ISSUE23_STD_PKG };

test('Issue #23: bare goods pricing agrees across profit checks, CLI, advisory and omitted freight', async () => {
  const headhaul = {
    carton_count: 2, weight_per_carton_kg: 12, rate_cny_per_kg: 10, surcharge_cny_per_kg: 0, bond_cny_per_kg: 1,
  };
  const input = { ...issue23Terms, headhaul, bare_goods_quote: issue23Quote };
  const bareSolved = solveMinPriceForMargin2027(input);
  assert.equal(bareSolved.status, 'verified');
  assert.equal(bareSolved.cost_basis, 'bare_goods_1688');
  assert.equal(bareSolved.calculator_name_zh, '按 1688 成本算保底定价');
  assert.equal(bareSolved.bare_goods_disclosure, ISSUE23_EXPECTED_DISCLOSURE);
  const hcBare = calculateProfitHealthcheck2027({ ...issue23Order, goods_cny_total: 4200, headhaul });
  assert.equal(hcBare.cost_basis, 'bare_goods_1688');
  assert.equal(hcBare.bare_goods_disclosure, ISSUE23_EXPECTED_DISCLOSURE);
  assert.equal(hcBare.realized_2027_off_peak.status, 'verified');
  assert.equal(hcBare.forward_breakeven_30pct.status, 'verified');
  assert.equal(hcBare.forward_breakeven_30pct.calculator_name_zh, '按 1688 成本算保底定价');
  const explicitFx = { ...input, fx_cny_per_usd: 7.2 };
  const solved = solveMinPriceForMargin2027(explicitFx);
  assert.equal(solved.status, 'verified');
  assert.equal(solved.feasible_min_price_usd, bareSolved.feasible_min_price_usd);
  assert.match(solved.advisory_replenishment_note ?? '', /50 kg/);

  await withTempDirAsync('issue23-cli-', async dir => {
    const solveCliPath = join(dir, 'solve-min.json');
    writeFileSync(solveCliPath, JSON.stringify(explicitFx), 'utf8');
    const solveRes = await runCliMem(['solve-min-price', '--db', join(dir, 'solve.sqlite'), '--input', solveCliPath]);
    assert.equal(solveRes.code, 0);
    const solveCliOut = JSON.parse(solveRes.stdout);
    assert.match(solveCliOut.advisory_replenishment_note ?? '', /50 kg/);
  });

  for (const omitted of [false, true]) {
    const batch = structuredClone(synthBatch);
    const [candidate] = batch.candidates;
    batch.candidates = [candidate];
    for (const { cost_ledger: ledger } of candidate.economics.scenarios) {
      if (ledger.source_inputs) delete ledger.source_inputs.domestic_per_unit_cny;
      if (omitted) {
        ledger.cost_basis = 'bare_goods_1688';
        ledger.lines = ledger.lines.filter(line => line.id !== 'domestic_freight');
        continue;
      }
      const freight = ledger.lines.find(line => line.id === 'domestic_freight');
      Object.assign(freight, { amount_usd: 0, status: 'not_applicable', bare_goods_screening: true, basis: ISSUE23_EXPECTED_DISCLOSURE });
      delete freight.components;
      if (ledger.source_inputs) ledger.source_inputs.domestic_freight_advisory_note = '页面显示包邮（参考）';
      const placement = ledger.lines.find(line => line.id === 'placement');
      placement.amount_usd = 0;
      placement.split_option = placement.fee_basis.split_option = 'amazon_optimized';
      ledger.multi_destination_headhaul_verified = true;
    }
    const scored = scoreBatch(batch, r59Profile);
    const card = scored.candidates.find(row => row.candidate_id === candidate.id);
    assert.ok(card, 'Target candidate must be present by candidate_id');
    assert.equal(card.qualification.counts_toward_target, true);
    const html = renderReport(scored, batch, r59Profile);
    assert.ok(html.includes(ISSUE23_EXPECTED_DISCLOSURE));
    assert.ok(html.includes('1688百套裸货'));
    assert.ok(html.includes('1688 裸货 + 头程'));
    assert.doesNotMatch(html, /单件参考本金（1688 裸货 \+ 头程）[\s\S]{0,200}待补证/);
  }
});

test('Issue #23: supplier promotions and explicit landed cost require separate evidence', () => {
  const promotion = goods_first_order_promotion => normalizeCanonical1688QuoteInput(bindQuoteEvidence({
    ...syntheticKitQuote, freight_first_order_promotion: true, goods_first_order_promotion,
  }, { form_id: syntheticKitQuote.form_id }));
  const freightOnly = promotion(false);
  assert.equal(freightOnly.quote_status, 'verified');
  assert.equal(freightOnly.pricing_basis, 'bare_goods_1688');
  assert.equal(promotion('unknown').quote_status, 'pending');
  assert.equal(promotion(true).quote_status, 'pending');

  const solver = { ...issue23Terms, fx_cny_per_usd: 7.2, headhaul_usd: 1.5 };
  const solveNeedFreight = solveMinPriceForMargin2027({
    ...solver, bare_goods_screening: false, landed_domestic_quote: { ...issue23Quote, domestic_freight_cny_total: null },
  });
  assert.equal(solveNeedFreight.status, 'pending_domestic_freight');
  assert.equal(solveNeedFreight.cost_basis, 'landed_domestic_explicit');
  const hcNeedFreight = calculateProfitHealthcheck2027({
    ...issue23Order, goods_cny_total: 4000, bare_goods_screening: false, headhaul_usd: 1.5,
  });
  assert.equal(hcNeedFreight.realized_2027_off_peak.status, 'pending_domestic_freight');
  const hc1Set = calculateProfitHealthcheck2027({ ...issue23Order, order_units: 1, goods_cny_total: 40, headhaul_usd: 1.5 });
  assert.equal(hc1Set.realized_2027_off_peak.status, 'needs_calculator_verification');

  const promoSolve = solveMinPriceForMargin2027({
    ...solver,
    bare_goods_quote: { ...issue23Quote, goods_cny_total: 4000, goods_first_order_promotion: true, quote_status: 'rejected_promo' },
  });
  assert.equal(promoSolve.status, 'needs_calculator_verification');
  const infeasibleBare = solveMinPriceForMargin2027({ ...solver, bare_goods_cny: 4000, max_search_price_usd: 40 });
  assert.equal(infeasibleBare.status, 'infeasible');
  assert.equal(infeasibleBare.calculator_name_zh, '按 1688 成本算保底定价');
  assert.equal(infeasibleBare.cost_basis, 'bare_goods_1688');
  assert.equal(infeasibleBare.bare_goods_disclosure, ISSUE23_EXPECTED_DISCLOSURE);
});

test('Issue #23: US-West rates cannot support nationwide placement, Kaiqi costs reflect steady replenishment', () => {
  const gate = { ...issue23Terms, ...issue23Order };
  const usWest = {
    carton_count: 5, weight_per_carton_kg: 12, rate_cny_per_kg: 8.48, surcharge_cny_per_kg: 0,
    bond_cny_per_kg: 1, destination_scope: 'us_west_single',
  };
  const conflicting = { headhaul: usWest, headhaul_rate_cny_per_kg: 10, headhaul_destination_scope: 'nationwide' };
  assert.equal(lookupBulkyPlacementFee2027({
    ...conflicting, pkg: ISSUE23_STD_PKG, inbound_window: ISSUE23_WIN_2027.inbound,
    split_option: 'amazon_optimized', multi_destination_headhaul_verified: true,
  }).status, 'sensitivity_only');
  const spoof = { ...conflicting, placement_split_option: 'amazon_optimized' };
  assert.notEqual(estimateGate1A2027({ ...gate, ...spoof }).status, 'verified');
  const hcSpoof = calculateProfitHealthcheck2027({ ...issue23Order, ...spoof, goods_cny_total: 4000 });
  assert.notEqual(hcSpoof.realized_2027_off_peak.status, 'verified');

  const usWestUsdHh = { usd_per_unit: 0.70, bond_included: true, destination_scope: 'us_west_single' };
  const g1aUsWestUsd = estimateGate1A2027({
    ...gate, headhaul: usWestUsdHh, placement_split_option: 'amazon_optimized',
    identical_cartons_count: 5, multi_destination_headhaul_verified: true, profile_revision: 59,
  });
  assert.equal(g1aUsWestUsd.status, 'sensitivity_only');

  const econUsWestLedger = structuredClone(synthBatch.candidates[0].economics.scenarios[0].cost_ledger);
  econUsWestLedger.headhaul = usWestUsdHh;
  const plcLn = econUsWestLedger.lines.find(l => l.id === 'placement');
  plcLn.amount_usd = 0;
  plcLn.split_option = 'amazon_optimized';
  plcLn.fee_basis = { ...(plcLn.fee_basis ?? {}), split_option: 'amazon_optimized' };
  econUsWestLedger.multi_destination_headhaul_verified = true;
  const econUsWestRes = calculateEconomics(econUsWestLedger, { profileRevision: 59, requireFeeBasis: false });
  assert.equal(econUsWestRes.margin, null, 'calculateEconomics must hold pending when usd_per_unit us_west_single pairs with $0 placement');
  assert.ok(econUsWestRes.pending_lines.includes('placement'));

  const light4x5 = { carton_count: 4, weight_per_carton_kg: 5, rate_cny_per_kg: 10.0, surcharge_cny_per_kg: 0, bond_cny_per_kg: 1.0 };
  assert.equal(estimateGate1A2027({
    ...gate, steady_state_replenishment: false, headhaul: light4x5,
  }).status, 'needs_calculator_verification');
  const steadyWithRateTableMeta = computeHeadhaulWithA4Rules({
    ...light4x5,
    steady_state_replenishment: true,
    small_shipment_threshold_kg: 50,
    small_shipment_surcharge_cny_per_kg: 3,
    small_carton_threshold_kg: 8,
    small_carton_surcharge_cny_per_carton: 20,
  }, 7.2, 100, { isR58: true, isR59: true });
  assert.equal(steadyWithRateTableMeta.a4_applied.steady_state_replenishment, true);
  assert.equal(steadyWithRateTableMeta.a4_applied.below_50kg_small_shipment, false);
  assert.equal(steadyWithRateTableMeta.a4_applied.below_8kg_outer_carton, false);
  assert.ok(Math.abs(steadyWithRateTableMeta.amount_usd - ((20 * 11) / 100 / 7.2)) < 1e-6);

  const kaiqiDefaultChg = { destination_scope: 'nationwide_multi_warehouse', chargeable_kg_per_unit: 0.60, bond_cny_per_kg: 1.0 };
  const hhDef = computeHeadhaulWithA4Rules(kaiqiDefaultChg, 7.2, 100, { isR58: true, isR59: true });
  assert.ok(Math.abs(hhDef.amount_usd - (0.60 * 11 / 7.2)) < 1e-6);
  const g1aDef = estimateGate1A2027({ ...gate, headhaul: kaiqiDefaultChg, profile_revision: 59 });
  assert.equal(g1aDef.status, 'verified');
  assert.equal(g1aDef.components.placement.selected_usd, 0);
  assert.equal(g1aDef.components.headhaul.amount_usd, hhDef.amount_usd);
  const healthcheck = headhaul => calculateProfitHealthcheck2027({ ...issue23Order, goods_cny_total: 4200, headhaul });
  assert.equal(healthcheck(kaiqiDefaultChg).realized_2027_off_peak.status, 'verified');
  const hcKaiqiDefault = healthcheck({
    carton_count: 5, weight_per_carton_kg: 12, destination_scope: 'nationwide_multi_warehouse', bond_cny_per_kg: 1,
  });
  assert.equal(hcKaiqiDefault.realized_2027_off_peak.status, 'verified');
  assert.match(hcKaiqiDefault.advisory_replenishment_note ?? '', /50 kg/, '60 kg / 5 warehouses (<50 kg/dest) must surface replenishment note in profit-check');
});

test('Issue #23: the minimum price reflects the actual 200-set MOQ', t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  store.upsertCandidateForm({
    form_id: 'f-200', product_family_key: 'f-200', label: '200-set MOQ', buyer_task: 'Task',
    saleable_set_composition: [component('unit', 1)],
  });
  const { quote } = store.recordSourcingQuote1688(makeSingleSkuCheckout({
    quote_id: 'q-200', form_id: 'f-200', factory_id: 'fac-200', observed_at: '2026-11-26T10:00:00Z',
    quote_status: 'verified', domestic_freight_cny_total: null, fx_cny_per_usd: 7.2, pkg: ISSUE23_STD_PKG,
    raw_readback_ref: 'rb://200', target_sets: 200, freight_first_order_promotion: undefined,
    sku: { component_id: 'unit', offer_id: 'o200', sku_id: 's200', factory_id: 'fac-200',
      pack_multiple: 200, moq_qty: 200, ordered_qty: 200, unit_price_cny: 90 },
  }));
  const headhaul = { actual_weight_kg_total: 80, rate_cny_per_kg: 10, surcharge_cny_per_kg: 0, bond_cny_per_kg: 1 };
  const input = { ...issue23Terms, bare_goods_quote: quote, fx_cny_per_usd: 7.2, headhaul };
  const direct = solveMinPriceForMargin2027({ ...input, order_units: 200, headhaul: { ...headhaul, order_units: 200 } });
  const inferred = solveMinPriceForMargin2027(input);
  assert.equal(direct.status, 'verified');
  assert.equal(inferred.feasible_min_price_usd, direct.feasible_min_price_usd);
});

test('Issue #23: a cheaper expired quote cannot suppress a current quote at the same cutoff', t => {
  const old = { factory: 'fac-exp', id: 'q-exp-ver', price: 35, observed: '2026-01-01T00:00:00Z', expires: '2026-02-01' };
  const current = { factory: 'fac-new', id: 'q-fresh-40', price: 40, observed: '2026-11-26T10:00:00Z' };
  // Chronological imports can use the receipt date. A replay fixes one date in both orders.
  const cutoff = { asOfDate: '2026-11-26' };
  const chronological = [old, current];
  for (const [rows, options] of [[chronological], [chronological, cutoff], [chronological.toReversed(), cutoff]]) {
    const store = openSelectionStore(':memory:');
    t.after(() => store.close());
    store.upsertCandidateForm({
      form_id: 'f-exp-rec', product_family_key: 'f-exp-rec', label: 'Exp Rec', buyer_task: 'Task',
      saleable_set_composition: [component('unit', 1)],
    });
    for (const { id, factory, observed, expires, price } of rows) {
      const input = makeSingleSkuCheckout({
        quote_id: id, form_id: 'f-exp-rec', factory_id: factory, spec_variant_key: 'v1',
        observed_at: observed, expires_at: expires, quote_status: 'verified', domestic_freight_cny_total: null,
        fx_cny_per_usd: 7.2, raw_readback_ref: 'rb://' + id,
        sku: { component_id: 'unit', offer_id: id, sku_id: id, factory_id: factory, unit_price_cny: price },
      });
      const { quote } = store.recordSourcingQuote1688(input, options);
      assert.equal(quote.quote_status, 'verified');
    }
    const quotes = store.getQuotesForForm('f-exp-rec');
    assert.equal(quotes.length, 2);
    assert.equal(quotes.find(row => row.quote_id === current.id).quote_status, 'verified');
  }
});

test('SP-API calibration preserves zero placement fees and recalculates carton headhaul in reports', async () => {
  await withTempDirAsync('issue23-adv-e2e-', async dir => {
    const spDb = join(dir, 'sp-bare.sqlite');
    const spStore = openSelectionStore(spDb);
    try {
      spStore.upsertCandidateForm({
        form_id: 'form-sp-bare', product_family_key: 'form-sp-bare', label: 'SP Bare', buyer_task: 'Task',
        saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }],
      });
      spStore.recordSourcingQuote1688({
        quote_id: 'q-sp-bare', form_id: 'form-sp-bare', factory_id: 'fac-sp',
        observed_at: '2026-11-26T10:00:00Z', redacted_destination: '广东深圳',
        goods_first_order_promotion: false, freight_first_order_promotion: true,
        bare_goods_screening: true, quote_status: 'verified',
        goods_cny_total: 4200, domestic_freight_cny_total: 500, fx_cny_per_usd: 7.2, pkg: ISSUE23_STD_PKG,
        raw_readback_ref: 'rb://sp-bare',
        ui_readback: DEFAULT_R59_UI_READBACK,
        sku_lines: [{ component_id: 'unit', offer_id: 'o-sp', sku_id: 's-sp', factory_id: 'fac-sp', pack_multiple: 1, qty_per_saleable_set: 1, moq_qty: 100, ordered_qty: 100, unit_price_cny: 42, regular_goods_promo_false: true }],
      });

      const makeSpCand = (id, cartonWtKg) => {
        const c = structuredClone(synthBatch.candidates[0]);
        c.id = id;
        c.form_id = 'form-sp-bare';
        c.screening.reference_price_usd = {
          value: 45, unit: 'USD', matched_spec: true, target_variant_asin: 'B0SYNSP001',
          fulfillment_channel: 'FBA', sales_history_supported: true, evidence: ['synthetic-evidence'],
        };
        for (const sc of c.economics.scenarios) {
          sc.quote_id = 'q-sp-bare';
          sc.cost_ledger.cost_basis = 'bare_goods_1688';
          sc.cost_ledger.fx_cny_per_usd = 7.2;
          sc.cost_ledger.order_units = 100;
          sc.cost_ledger.multi_destination_headhaul_verified = true;
          sc.cost_ledger.lines = sc.cost_ledger.lines.filter(l => l.id !== 'domestic_freight');
          const proc = sc.cost_ledger.lines.find(l => l.id === 'procurement');
          proc.amount_usd = Number((42 / 7.2).toFixed(6));
          proc.order_units = 100;
          proc.first_order_promotion = false;
          const plc = sc.cost_ledger.lines.find(l => l.id === 'placement');
          plc.amount_usd = 0;
          plc.split_option = 'amazon_optimized';
          plc.fee_basis = { ...(plc.fee_basis ?? {}), split_option: 'amazon_optimized' };
          const hh = sc.cost_ledger.lines.find(l => l.id === 'headhaul');
          hh.cny_derivation = {
            carton_count: 4, weight_per_carton_kg: cartonWtKg, carton_cm: [30, 30, 30],
            rate_cny_per_kg: 10.0, surcharge_cny_per_kg: 0, bond_cny_per_kg: 1.0,
          };
          hh.amount_usd = Number(((4 * cartonWtKg * 11) / 100 / 7.2).toFixed(6));
        }
        return c;
      };

      function calibrate(candidate, pkg) {
        const { asin, dimensions } = makeSpApiCatalogItem({ asin: 'B0SYNSP001', ...pkg });
        return ingestTrialSpecification({
          profile_revision: 59, allow_synthetic_without_receipts: true, evidence: synthBatch.evidence,
          candidates: [{
            candidate,
            sp_api_calibration_inputs: { asin, price_usd: 45, catalogItemRaw: { asin, dimensions } },
          }],
        }, r59Profile, { store: spStore });
      }

      const ingHeavier = calibrate(makeSpCand('cand-sp-heavier', 15), { length: 10, width: 8, height: 3, weight: 2 });
      const lHeavier = ingHeavier.batch.candidates[0].economics.scenarios[0].cost_ledger;
      assert.equal(lHeavier.lines.find(l => l.id === 'placement').amount_usd, 0, 'SP-API calibration must preserve steady-state $0 amazon_optimized placement');
      const hhHeavierAmt = lHeavier.lines.find(l => l.id === 'headhaul').amount_usd;
      assert.ok(hhHeavierAmt > 1.35 && hhHeavierAmt < 1.42, `Expected SP-API 2.0 lb headhaul ~$1.386, got ${hhHeavierAmt}`);

      const unbound = makeSpCand('cand-sp-lighter', 15);
      unbound.economics.scenarios[0].package_source = 'owner_confirmed_sample';
      const ingLighter = calibrate(unbound, { length: 8, width: 6, height: 2, weight: 1 });
      const calibrated = ingLighter.batch.candidates[0].economics.scenarios[0];
      assert.equal(calibrated.package_source, 'sp_api_catalog', 'an unbound label cannot certify an owner sample');
      const lLighter = calibrated.cost_ledger;
      assert.equal(lLighter.lines.find(l => l.id === 'placement').amount_usd, 0);
      const hhLighterAmt = lLighter.lines.find(l => l.id === 'headhaul').amount_usd;
      assert.ok(Math.abs(hhLighterAmt - (0.453592 * 11 / 7.2)) < 1e-6,
        'an official lighter box replaces the earlier carton estimate');

      const oldQuote = makeSpCand('cand-factory-only', 15);
      oldQuote.economics.scenarios[0].package_source = 'factory_quote';
      const isolated = ingestTrialSpecification({
        profile_revision: 59, allow_synthetic_without_receipts: true, evidence: synthBatch.evidence,
        candidates: [{ candidate: oldQuote }],
      }, r59Profile).batch.candidates[0];
      assert.equal(isolated.selection_hold, 'pending_evidence');
      const held = isolated.economics.scenarios[0];
      assert.equal(held.cost_ledger.pkg, undefined);
      assert.equal(held.cost_ledger.lines.find(line => line.id === 'headhaul').amount_usd, null);
      assert.equal(held.cost_ledger.lines.find(line => line.id === 'fulfillment').amount_usd, null);
    } finally {
      spStore.close();
    }


    const pendingBareBatch = structuredClone(synthBatch);
    const pCand = pendingBareBatch.candidates[0];
    pendingBareBatch.candidates = [pCand];
    for (const sc of pCand.economics.scenarios) {
      sc.cost_ledger.cost_basis = 'bare_goods_1688';
      sc.cost_ledger.lines = sc.cost_ledger.lines.filter(l => l.id !== 'domestic_freight');
      if (sc.cost_ledger.source_inputs) delete sc.cost_ledger.source_inputs.domestic_per_unit_cny;
      const hh = sc.cost_ledger.lines.find(l => l.id === 'headhaul');
      hh.status = 'pending';
      hh.amount_usd = null;
    }
    const stBareLedger = structuredClone(synthBatch.candidates[0].economics.scenarios[0].cost_ledger);
    stBareLedger.id = 'st-bare-1';
    stBareLedger.cost_basis = 'bare_goods_1688';
    stBareLedger.lines = stBareLedger.lines.filter(l => l.id !== 'domestic_freight');
    pCand.economics.stress_scenarios = [
      { id: 'st-bare-1', label: 'Promo Stress', cost_ledger: stBareLedger },
    ];

    const pScored = scoreBatch(pendingBareBatch, r59Profile);
    const pHtml = renderReport(pScored, pendingBareBatch, r59Profile);
    assert.ok(pHtml.includes('1688百套裸货'), 'Pending bare-goods card must render 1688百套裸货');
    assert.ok(pHtml.includes('保 30% 裸货封顶'), 'Pending bare-goods card hero must render 保 30% 裸货封顶');
    assert.ok(pHtml.includes('保30%裸货上限'), 'Stress scenario on bare-goods card must render 保30%裸货上限');
    assert.ok(pHtml.includes(ISSUE23_EXPECTED_DISCLOSURE), 'Pending bare-goods card must render mandatory bare-goods disclosure');
    assert.ok(pHtml.includes('--m4:"1688百套裸货"'), 'Mobile CSS @container override must match bare-goods overview header');

    // A pending card can have a reference price and no quote or cost ledger at all.
    const waiting = structuredClone(pendingBareBatch);
    for (const scenario of waiting.candidates[0].economics.scenarios) delete scenario.cost_ledger;
    delete waiting.candidates[0].economics.stress_scenarios;
    const card = renderReport(scoreBatch(waiting, r59Profile), waiting, r59Profile).split('<article class="candidate"')[1];
    assert.match(card, /1688百套裸货/);
    assert.match(card, /保 30% 毛利对应 1688 裸货上限/);
    assert.doesNotMatch(card, /1688百套含运|到深封顶|到深含运采购上限/);
  });
});

test('17- and 13-unit packs preserve complete sets and allocate the remainder at its actual cost', async () => {
  const baseTwoSkuLines = [
    { component_id: 'part-a', offer_id: 'off-1', sku_id: 's-17', pack_multiple: 17, qty_per_saleable_set: 1, moq_qty: 1, unit_price_cny: 10, regular_goods_promo_false: true },
    { component_id: 'part-b', offer_id: 'off-1', sku_id: 's-13', pack_multiple: 13, qty_per_saleable_set: 1, moq_qty: 1, unit_price_cny: 10, regular_goods_promo_false: true },
  ];
  assert.throws(() => validateSourcingVerifier1688Output({
    schema_version: 1, contract: 'SourcingVerifier1688', status: 'verified', observed_at: '2026-11-24',
    redacted_destination: '广东深圳', raw_readback_ref: 'synth-readback-102',
    goods_first_order_promotion: false, freight_first_order_promotion: false, allow_remainder: false,
    sku_lines: [{ ...baseTwoSkuLines[0], ordered_qty: 102 }, { ...baseTwoSkuLines[1], ordered_qty: 104 }],
    goods_cny_total: 2060, domestic_freight_cny_total: 100,
  }), /221/);

  const verified221 = validateSourcingVerifier1688Output({
    schema_version: 1, contract: 'SourcingVerifier1688', status: 'verified', observed_at: '2026-11-24',
    redacted_destination: '广东深圳', raw_readback_ref: 'synth-readback-221',
    goods_first_order_promotion: false, freight_first_order_promotion: false, allow_remainder: false,
    sku_lines: [{ ...baseTwoSkuLines[0], ordered_qty: 221 }, { ...baseTwoSkuLines[1], ordered_qty: 221 }],
    goods_cny_total: 4420, domestic_freight_cny_total: 150,
  });
  assert.equal(verified221.order_plan.allocated_sets, 221);
  assert.equal(verified221.order_plan.per_complete_set_goods_cny, 20);

  const remPlan = computeOrderPlan({ sku_lines: baseTwoSkuLines, allow_remainder: true });
  assert.equal(remPlan.actual_complete_sets, 102);
  assert.equal(remPlan.total_goods_cny, 2060);
  assert.ok(Math.abs(remPlan.per_complete_set_goods_cny - (2060 / 102)) < 1e-9);

});

test('SP-API operation aliases share a logical request key', async () => {
  await withTempDirAsync('sourcing-r1-r3-', async dir => {
    const r2DbPath = join(dir, 'r2-gate.sqlite');
    const r2Store = openSelectionStore(r2DbPath);
    try {
      const spAtt1 = r2Store.reserveRequestAttempt({
        account_scope: 'sp-test',
        provider: 'sp_api',
        tool_name: 'sp_api_execute',
        observation_cutoff_date: '2026-11-24',
        params: { method: 'GET', path: '/catalog/2022-04-01/items/B000000001' },
      });
      const spAtt2 = r2Store.reserveRequestAttempt({
        account_scope: 'sp-test',
        provider: 'sp_api',
        tool_name: 'mcp__codex_apps__amz_spapi_sp_api_execute',
        observation_cutoff_date: '2026-11-24',
        params: { method: 'GET', path: '/catalog/2022-04-01/items/B000000001' },
      });
      assert.equal(spAtt1.logical_request_key, spAtt2.logical_request_key);
    } finally {
      r2Store.close();
    }

  });
});

test('readOfferRankReceipt unwraps CLI ranking envelopes, comparable resellers count toward exhaustion, and 1688 vision requires visible component gaps', () => {
  const rankEnvelope = {
    ok: true,
    command: 'luna-1688-rank',
    ranking: {
      valid: true,
      contract: 'SearchOfferRanker1688',
      comparable_offers_exhausted: true,
      search_pages: [{ page: 1, has_more: false, receipt_ref: 's1', offer_ids: ['off-1', 'off-2'] }],
      ranked_offers: [
        { offer_id: 'off-1', factory_id: 'FacA', canonical_factory_key: 'faca', rank_tier: 'priority_complete_kit_factory', complete_kit_likely: true, demoted: false, visual_mold_or_photo_cluster_id: 'mold_cluster_a' },
        { offer_id: 'off-2', factory_id: 'TraderB', canonical_factory_key: 'traderb', rank_tier: 'demote_trading_or_low_fit', complete_kit_likely: true, demoted: true, visual_mold_or_photo_cluster_id: 'mold_cluster_a' },
      ],
    },
  };
  const unwrapped = readOfferRankReceipt({ offer_rank_receipt: rankEnvelope }, REPO_ROOT);
  assert.equal(unwrapped.contract, 'SearchOfferRanker1688');
  assert.equal(soleComparableFactory(unwrapped.ranked_offers, unwrapped.search_pages), false);

  const req = build1688VisionInspectRequest({
    offer_id: 'off-1',
    sku_label: '5件套',
    target_spec: '5-piece utensil set',
    images: [TINY_PNG_DATA_URI],
  });
  const reqText = JSON.stringify(req);
  assert.doesNotMatch(reqText, /botanical wood species, or packaging in component_gaps/i);
  assert.ok(req.text.format.schema.properties.spec_match_verdict.enum.includes('approximate_match'));
  assert.match(reqText, /complete-kit BOM piece count against target_spec/i);
});

test('1688 image_results reframe click increments reframe_count and advances next1688SearchAction to supplement_keyword', () => {
  const session = {
    browser: 'chrome-devtools',
    active_page_ids: [7],
    page_id: 7,
    url: 'https://air.1688.com/kapp/1688-search/pc-image-search/results',
    search_progress: { uploaded_sha256: 'a'.repeat(64), reframe_count: 0, supplementary_term: null },
  };
  assert.equal(next1688SearchAction(session.search_progress, { target_correctly_framed: false }), 'reframe_image');
  const cmd = prepare1688BrowserAction(session, {
    tool: 'click',
    reframe: true,
    target_kind: 'reframe',
    params: { uid: 'crop-handle-1' },
  });
  assert.equal(cmd.search_progress.reframe_count, 1);
  assert.equal(next1688SearchAction(cmd.search_progress, { target_correctly_framed: false }), 'supplement_keyword');
  assert.throws(
    () => prepare1688BrowserAction({ ...session, search_progress: cmd.search_progress }, {
      tool: 'click',
      reframe: true,
      target_kind: 'reframe',
      params: { uid: 'crop-handle-1' },
    }),
    /Image reframe already used/i,
  );
});

test('Franken-SKU review guard, Shenzhen-to-Yiwu rejection, anchored data:image path scrub, rational/schema edge cases, and 1688 contact-sheet ID preservation', () => {
  const frankenRes = verifyReviewVariantOwnership(
    [
      {
        reviewId: 'R1',
        asin: 'B0PARENT01',
        parentAsin: 'B0PARENT01',
        skus: ['Color: Black, Size: Small', 'Color: Red, Size: Large'],
        text: 'Too small.',
      },
    ],
    { target_asin: 'B0CHILD001', target_sku_tokens: ['Black', 'Large'] },
  );
  assert.equal(frankenRes.verified_reviews.length, 0);
  assert.equal(frankenRes.excluded_other_variant.length, 1);

  assert.equal(isShenzhenDestination('广东深圳快递到浙江义乌'), false);
  assert.equal(isShenzhenDestination('深圳仓直发义乌'), false);
  assert.equal(isShenzhenDestination('广东深圳'), true);

  const scrubbed = scrubLocalUserPaths({
    fakeImg: 'data:image/png;base64, C:\\Users\\alice\\Desktop\\secret.png',
  });
  assert.ok(!scrubbed.fakeImg.includes('Users\\alice'));
  assert.equal(ceilDivBig(-3n, 3n), -1n);
  assert.equal(ceilDivBig(4n, -3n), -1n);
  assert.throws(() => canonicalJson(new Date('2026-01-01T00:00:00Z')), TypeError);
  assert.doesNotThrow(() =>
    validateJsonAgainstStrictSchema(10000000.03, { type: 'number', multipleOf: 0.01 }, 'cents'),
  );

  withTempDir('cs-pii-', dir => {
    const inJson = join(dir, 'offers.json');
    const outPng = join(dir, 'sheet.png');
    const outMeta = join(dir, 'meta.json');
    writeFileSync(
      inJson,
      JSON.stringify({
        mode: '1688',
        offers: [
          {
            offer_id: '13812345678',
            factory_id: '13987654321',
            title: '304不锈钢收纳架 客服13800138000 现货批发',
            price_cny: 25.5,
            moq: 20,
          },
        ],
      }),
      'utf8',
    );
    const res = spawnSync(
      'python',
      [join(REPO_ROOT, 'scripts', 'render_contact_sheet.py'), '--input', inJson, '--output', outPng, '--manifest-out', outMeta, '--offline'],
      { env: { ...process.env, PYTHONUTF8: '1' }, encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    const meta = JSON.parse(readFileSync(outMeta, 'utf8'));
    assert.equal(meta.rows[0].offer_id, '13812345678');
    assert.equal(meta.rows[0].factory_id, '13987654321');
    assert.ok(meta.rows[0].title.includes('304不锈钢收纳架'));
    assert.ok(!meta.rows[0].title.includes('13800138000'));
  });

  // Astra #12: SellerSprite multi-element Axis: Value skus[] array matches target variant without allowing conflicting sibling axes
  const ssSplitRes = verifyReviewVariantOwnership(
    [
      { reviewId: 'R-MATCH-1', skus: ['Color: Matte Black', 'Size: 10 Inch Hole Center', 'Number of Items: 18'] },
      { reviewId: 'R-SIB-PACK', skus: ['Color: Matte Black', 'Size: 10 Inch Hole Center', 'Number of Items: 12'] },
      { reviewId: 'R-SIB-COL', skus: ['Color: Brushed Brass', 'Size: 10 Inch Hole Center', 'Number of Items: 18'] },
      { reviewId: 'R-DUP-AXIS', skus: ['Color: Matte Black', 'Color: Brushed Brass', 'Size: 10 Inch Hole Center', 'Number of Items: 18'] },
    ],
    { target_asin: 'B09NKT27TK', parent_asin: 'B0HLKX53KM', target_sku_tokens: ['Matte Black', '10 Inch Hole Center', '18'], is_multi_variant_parent: true },
  );
  assert.deepEqual(ssSplitRes.verified_reviews.map(r => r.reviewId), ['R-MATCH-1']);
  assert.equal(ssSplitRes.excluded_other_variant.length, 3);
});
