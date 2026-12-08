import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCliMem } from './helpers/test-fixtures.mjs';
import assert from 'node:assert/strict';
import { estimateGate1A2027, solveMinPriceForMargin2027 } from '../src/fba-calculator.mjs';
import { computeSteadyStateVolumetricHeadhaul2027 } from '../src/evergreen-scenario.mjs';
import { runOptionalTerraWorkflowTask } from '../src/pipeline.mjs';
import { analyzeMainstreamPriceBand, tightenClusterBands } from '../src/price-band.mjs';
import { openSelectionStore } from '../src/store.mjs';
import { STAGE4_AS_OF_DATE, makeDatedKeepaReceipt } from './helpers/stage4-fixtures.mjs';
import { makeSingleSkuCheckout } from './helpers/checkout-fixtures.mjs';

function scenario(overrides = {}) {
  return {
    profile_revision: 59,
    id: 'offpeak',
    price_usd: 39.99,
    pkg: { length_in: 10, width_in: 6, height_in: 2, weight_lb: 1.5 },
    fx_cny_per_usd: 7,
    refund_fraction: 0.04,
    fee_category: 'Tools & Home Improvement',
    referral_terms: {
      referral_fraction: 0.15,
      refund_admin_fraction: 0.20,
      refund_admin_cap_usd: 5,
      minimum_referral_usd: 0.30,
    },
    headhaul_usd: 2.20,
    collection_rate: 0.006,
    sales_window: { from: '2027-02-01', through: '2027-10-14' },
    storage_window: { from: '2027-02-01', through: '2027-09-30' },
    inbound_window: { from: '2027-01-20', through: '2027-02-01' },
    ...overrides,
  };
}

function register(store, id) {
  store.upsertCandidateForm({
    form_id: id,
    product_family_key: id,
    label: 'Steel marking jig',
    buyer_task: 'Repeat a workpiece measurement',
    saleable_set_composition: { component_id: 'jig', qty_per_saleable_set: 1 },
  });
}

function quoteFor(store, formId, overrides = {}) {
  return store.recordSourcingQuote1688({
    form_id: formId,
    observed_at: '2026-11-22',
    redacted_destination: 'Shenzhen',
    goods_first_order_promotion: false,
    freight_first_order_promotion: false,
    sku_lines: [{
      component_id: 'jig',
      offer_id: 'fixture-offer',
      sku_id: 'fixture-sku',
      qty_per_saleable_set: 1,
      pack_multiple: 120,
      moq_qty: 120,
      ordered_qty: 120,
      unit_price_cny: 110,
      regular_goods_promo_false: true,
    }],
    target_sets: 100,
    actual_sets: 120,
    actual_complete_sets: 120,
    goods_cny_total: 13200,
    domestic_freight_cny_total: 120,
    raw_readback_ref: 'fixture:carton-quote',
    ui_readback: {
      logged_in: true,
      viewport_width_px: 1440,
      selected_sku_row_visible: true,
      settlement_bar_visible: true,
      applied_quantity_confirmed: true,
    },
    ...overrides,
  }).quote;
}

test('daily preliminary screening retains the $2 coupon and $1 Prime discount at the $50.01 payable cliff', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'discounted-quote-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'quotes.sqlite');
  const store = openSelectionStore(db);
  const formId = 'stacked-discount';
  register(store, formId);
  const pkg = { length_in: 12, width_in: 8, height_in: 4, unit_weight_lb: 2 };
  const freight = computeSteadyStateVolumetricHeadhaul2027({ pkg, fx_cny_per_usd: 7.2 });
  const common = scenario({
    pkg, fx_cny_per_usd: 7.2, fee_category: 'Home and Kitchen', refund_fraction: 0.05,
    headhaul: freight.headhaul_spec, headhaul_usd: freight.amount_usd, placement_split_option: 'amazon_optimized',
    identical_cartons_count: 10, steady_state_replenishment: true,
  });
  const scenarios = [
    { ...common, id: 'regular', price_usd: 49.99 },
    { ...common, id: 'discounted', price_usd: 52.99, list_price_usd: 55.99,
      ongoing_coupon_usd: 2, prime_exclusive_discount_usd: 1 },
  ];
  const quote = makeSingleSkuCheckout({
    factory_id: 'fixture-factory', observed_at: '2026-11-22', raw_readback_ref: 'fixture:100-sets',
    domestic_freight_cny_total: 0,
    sku: { component_id: 'jig', offer_id: 'offer', sku_id: 'sku', unit_price_cny: 110.56 },
  });
  try {
    store.recordSourcingQuote1688({ ...quote, form_id: formId });
  } finally {
    store.close();
  }
  const input = join(dir, 'scenarios.json');
  writeFileSync(input, JSON.stringify({ as_of_date: '2026-11-22', items: [{ form_id: formId, scenarios }] }));
  const run = await runCliMem(['daily-batch', '--db', db, '--input', input]);
  assert.equal(run.code, 0, run.stderr);
  const { batch_report } = JSON.parse(run.stdout);
  assert.equal(batch_report.gate1a[0].proceed_to_gate1b, true);
  const [result] = batch_report.gate1b;
  assert.equal(result.margin_interval_verdict, 'crosses_30pct', result.reason);
  assert.deepEqual(result.interior_cliff_failing_prices_usd, [50.01]);
  assert.equal((result.margin_range[0] * 100).toFixed(2), '29.33');
  assert.equal(result.proceed_to_gate2_3, false);
});

test('heavy single-coupon discounts at the >=20% r59 boundary and <=90d newcomers stay outside regular and cluster price bands', () => {
  const datedKeepa = (asin, priceUsd) => makeDatedKeepaReceipt({ asin, startDate: '2026-08-30', days: 90, priceUsd }).keepa_trend;
  const base = { fulfillment: 'FBA', age_days: 400, monthly_units: 40 };
  const listings = [
    { ...base, asin: 'COUPON-A', list_price_usd: 30, net_price_usd: 24.00, monthly_units: 800, keepa_price_steady: true },
    { ...base, asin: 'COUPON-B', list_price_usd: 32, net_price_usd: 24.90, monthly_units: 500, keepa_price_steady: true },
    { ...base, asin: 'REGULAR-A', price_usd: 29.99, keepa_90d_median_usd: 35.27, keepa_trend: datedKeepa('REGULAR-A', 29.99) },
    { ...base, asin: 'REGULAR-B', price_usd: 31.99, keepa_trend: datedKeepa('REGULAR-B', 31.99) },
    { ...base, asin: 'YOUNG-A', age_days: 40, price_usd: 30.99, keepa_90d_median_usd: 40 },
  ];
  const analysis = analyzeMainstreamPriceBand(listings, { profile_revision: 59, as_of_date: STAGE4_AS_OF_DATE });
  assert.deepEqual(analysis, analyzeMainstreamPriceBand([...listings].reverse(), { profile_revision: 59, as_of_date: STAGE4_AS_OF_DATE }));
  assert.deepEqual(analysis.spiral_watch.map(r => [r.asin, r.watch_reasons]), [
    ['COUPON-A', ['heavy_coupon_outlier']],
    ['COUPON-B', ['heavy_coupon_outlier']],
    ['YOUNG-A', ['newcomer_le_90d_launch_ref']],
  ]);
  assert.equal(analysis.regular_band_reference.basis, 'veteran_ge_365d_keepa_steady');
  assert.equal(analysis.regular_band_reference.min_usd, 29.99);
  assert.equal(analysis.regular_band_reference.max_usd, 31.99);
  assert.equal(analysis.regular_band_reference.peer_count, 2);
  const tightened = tightenClusterBands(analysis, [{ asins: listings.map(row => row.asin) }]);
  assert.equal(tightened.clusters[0].band.min_usd, 29.99);
  assert.deepEqual(tightened.clusters[0].spiral_watch_asins, ['COUPON-A', 'COUPON-B', 'YOUNG-A']);
});


test('invalid supplied quote measurements or FX cannot disappear into scenario assumptions', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  const formId = 'invalid-quote-basis';
  register(store, formId);
  const quote = quoteFor(store, formId);
  for (const [override, reason] of [
    [{ pkg: { weight_lb: 1.5 } }, /positive dimensions and weight/],
    [{ fx_cny_per_usd: 'unknown' }, /positive finite number/],
  ]) {
    assert.throws(() => quoteFor(store, formId, override), reason);
    const price = solveMinPriceForMargin2027({ ...scenario(), landed_domestic_quote: { ...quote, ...override } });
    assert.equal(price.status, 'needs_calculator_verification');
    assert.match(price.reason, reason);
  }
  assert.deepEqual(store.getQuotesForForm(formId), [quote]);
});


test('an exact quote cost above the landed cap by less than display precision still needs the next cent', () => {
  const fees = scenario({
    price_usd: 29.99,
    fx_cny_per_usd: 1,
    refund_fraction: 0,
    collection_rate: 0,
  });
  const cap = estimateGate1A2027(fees).landed_domestic_cap_usd;
  const roundedCost = solveMinPriceForMargin2027({ ...fees, landed_domestic_usd: cap });
  const exactQuote = solveMinPriceForMargin2027({
    ...fees,
    landed_domestic_quote: {
      actual_sets: 100,
      goods_cny_total: Number((cap * 100 + 1e-9).toFixed(12)),
      domestic_freight_cny_total: 0,
    },
  });
  assert.equal(roundedCost.feasible_min_price_usd, 29.99);
  assert.equal(exactQuote.landed_domestic_usd, cap);
  assert.equal(exactQuote.feasible_min_price_usd, 30);
});

test('pipeline rights pre-screen defaults to background Responses with explicit synchronous override', async () => {
  const input = { form_id: 'form-rights', label: 'Steel marking jig', buyer_task: 'Repeat a workpiece measurement' };
  assert.equal((await runOptionalTerraWorkflowTask('rights-prescreen', input)).request.background, true);
  assert.equal((await runOptionalTerraWorkflowTask('rights-prescreen', input, { policy: { background: false } })).request.background, false);
});

test('pipeline reports a background progress file error independently of the response outcome', async () => {
  const input = { form_id: 'form-rights', label: 'Steel marking jig', buyer_task: 'Repeat a workpiece measurement' };
  const progressError = { code: 'BACKGROUND_PROGRESS_FILE_WRITE_FAILED', io_code: 'EACCES' };
  const opts = { enabled: true, responseExecutor: () => ({ status: 'pending_recovery', progress_error: progressError }) };
  const result = await runOptionalTerraWorkflowTask('rights-prescreen', input, opts);
  assert.equal(result.status, 'pending_recovery');
  assert.deepEqual(result.progress_error, progressError);
  const thrown = await runOptionalTerraWorkflowTask('rights-prescreen', input, {
    enabled: true,
    responseExecutor: () => { throw Object.assign(new Error('response failed'), { progress_error: progressError }); },
  });
  assert.equal(thrown.status, 'unavailable');
  assert.deepEqual(thrown.progress_error, progressError);
});
