import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateProfitHealthcheck2027, estimateGate1A2027, solveMinPriceForMargin2027 } from '../src/fba-calculator.mjs';
import { computeSteadyStateVolumetricHeadhaul2027 } from '../src/evergreen-scenario.mjs';
import { runOptionalTerraWorkflowTask } from '../src/pipeline.mjs';
import { analyzeMainstreamPriceBand, tightenClusterBands } from '../src/price-band.mjs';
import { openSelectionStore } from '../src/store.mjs';
import { STAGE4_AS_OF_DATE, makeDatedKeepaReceipt } from './helpers/stage4-fixtures.mjs';
import { makeSingleSkuCheckout, makeStandardGate1AScenario } from './helpers/checkout-fixtures.mjs';

function scenario(overrides = {}) {
  const defaults = makeStandardGate1AScenario();
  // This path tests absent flags and derives the physical return rate from the refund rate.
  delete defaults.physical_return_fraction;
  delete defaults.is_apparel;
  delete defaults.is_dangerous_goods;
  delete defaults.is_sipp;
  return {
    ...defaults,
    id: 'offpeak',
    price_usd: 39.99,
    sales_window: { from: '2027-02-01', through: '2027-10-14' },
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
  return store.recordSourcingQuote1688(makeSingleSkuCheckout({
    form_id: formId,
    observed_at: '2026-11-22',
    redacted_destination: 'Shenzhen',
    sku: {
      component_id: 'jig',
      offer_id: 'fixture-offer',
      sku_id: 'fixture-sku',
      pack_multiple: 120,
      moq_qty: 120,
      ordered_qty: 120,
      unit_price_cny: 110,
    },
    target_sets: 100,
    actual_sets: 120,
    actual_complete_sets: 120,
    domestic_freight_cny_total: 120,
    raw_readback_ref: 'fixture:carton-quote',
    ...overrides,
  })).quote;
}

test('the same 1688 quote yields the same margin and floor with or without advisory delivery', () => {
  const quote = { actual_sets: 100, goods_cny_total: 9800, domestic_freight_cny_total: 700, quote_status: 'verified' };
  const baseline = calculateProfitHealthcheck2027(scenario({ goods_cny_per_unit: 98 }));
  const expected = baseline.forward_breakeven_30pct;
  assert.equal(expected.status, 'verified');
  const settled = solveMinPriceForMargin2027(scenario({
    landed_domestic_cny: 105.00000000001, cost_basis: 'landed_domestic_explicit', domestic_freight_cny_total: 700,
  }));
  assert.equal(settled.landed_domestic_cny, 105.00000000001);
  for (const costs of [
    { goods_cny_total: 9800, domestic_freight_cny_total: 700 },
    { bare_goods_quote: quote },
  ]) {
    const check = calculateProfitHealthcheck2027(scenario(costs));
    assert.equal(check.cost_basis, 'bare_goods_1688');
    assert.equal(check.domestic_freight_advisory_cny_total, 700);
    assert.deepEqual(check.realized_2027_off_peak, baseline.realized_2027_off_peak);
    assert.equal(check.forward_breakeven_30pct.feasible_min_price_usd, expected.feasible_min_price_usd);
  }
  const costForms = [
    { bare_goods_quote: quote },
    { landed_domestic_quote: quote },
    { bare_goods_cny: 98, order_units: 100, domestic_freight_cny_total: 700 },
  ];
  for (const costs of costForms) {
    const floor = solveMinPriceForMargin2027(scenario(costs));
    assert.equal(floor.cost_basis, 'bare_goods_1688');
    assert.equal(floor.domestic_freight_advisory_cny_total, 700);
    assert.equal(floor.feasible_min_price_usd, expected.feasible_min_price_usd);
  }
  for (const basis of [
    { cost_basis: 'landed_domestic_explicit' },
    { pricing_basis: 'landed_domestic_explicit' },
    { bare_goods_screening: false },
  ]) {
    const check = calculateProfitHealthcheck2027(scenario({ bare_goods_quote: quote, ...basis }));
    assert.equal(check.realized_2027_off_peak.contribution_usd, baseline.realized_2027_off_peak.contribution_usd - 1);
    for (const costs of costForms) {
      const landed = solveMinPriceForMargin2027(scenario({ ...costs, ...basis }));
      assert.equal(landed.landed_domestic_usd, 15);
      assert.equal(check.forward_breakeven_30pct.feasible_min_price_usd, landed.feasible_min_price_usd);
    }
  }
});

test('an unverified or short quote cannot inherit 100 units or a passing unit-cost estimate', () => {
  for (const override of [
    { quote_status: 'pending' }, { quote_status: 'rejected_spec' },
    { actual_sets: 99 }, { actual_complete_sets: 99 }, { actual_sets: undefined },
  ]) {
    const bare_goods_quote = { quote_status: 'verified', actual_sets: 100, goods_cny_total: 9800, ...override };
    const check = calculateProfitHealthcheck2027(scenario({ bare_goods_quote, order_units: 100, goods_cny_per_unit: 98 }));
    assert.equal(check.realized_2027_off_peak.status, 'needs_calculator_verification');
    assert.equal(check.realized_2027_off_peak.margin, null);
    assert.equal(check.forward_breakeven_30pct.status, 'needs_calculator_verification');
    assert.equal(solveMinPriceForMargin2027(scenario({ bare_goods_quote })).status, 'needs_calculator_verification');
  }
});

test('Kaiqi nationwide headhaul uses the registered bond and material surcharges once', () => {
  const headhaul = { destination_scope: 'kaiqi_nationwide', chargeable_kg_per_unit: 0.7 };
  const cost = { goods_cny_per_unit: 98, headhaul_usd: undefined };
  const outerRate = calculateProfitHealthcheck2027(scenario({ ...cost, headhaul, headhaul_rate_cny_per_kg: 12 }));
  const innerRate = calculateProfitHealthcheck2027(scenario({ ...cost, headhaul: { ...headhaul, rate_cny_per_kg: 12 } }));
  assert.equal(innerRate.realized_2027_off_peak.status, 'verified');
  assert.deepEqual(outerRate.realized_2027_off_peak, innerRate.realized_2027_off_peak);
  const conflicting = calculateProfitHealthcheck2027(scenario({
    ...cost, headhaul: { ...headhaul, rate_cny_per_kg: 12 }, headhaul_rate_cny_per_kg: 13,
  }));
  assert.equal(conflicting.realized_2027_off_peak.status, 'needs_calculator_verification');
  for (const [flags, surcharge] of [
    [{}, 0],
    [{ contains_wood_or_bamboo: true }, 1],
    [{ contains_magnet: true }, 1],
    [{ contains_wood_or_bamboo: true, contains_magnet: true }, 1],
    [{ grade_or_material: 'aluminum alloy' }, 1],
    [{ grade_or_material: 'title says steel, material unconfirmed' }, 0],
    [{ is_wood_or_magnetic: true }, 1],
    [{ is_wood_or_magnetic: true, contains_magnet: true }, 1],
  ]) {
    const typed = calculateProfitHealthcheck2027(scenario({ ...cost, headhaul, ...flags }));
    const quoted = calculateProfitHealthcheck2027(scenario({
      ...cost, ...flags, headhaul: { ...headhaul, bond_cny_per_kg: 1, surcharge_cny_per_kg: surcharge },
    }));
    assert.equal(typed.realized_2027_off_peak.status, 'verified');
    assert.deepEqual(typed.realized_2027_off_peak, quoted.realized_2027_off_peak);
  }
});

test('stacked coupon and Prime discounts cross the fee tier at a $50.01 payable price', () => {
  const pkg = { length_in: 12, width_in: 8, height_in: 4, unit_weight_lb: 2 };
  const freight = computeSteadyStateVolumetricHeadhaul2027({ pkg, fx_cny_per_usd: 7.2 });
  const check = calculateProfitHealthcheck2027(scenario({
    pkg,
    price_usd: 50.01,
    list_price_usd: 53.01,
    ongoing_coupon_usd: 2,
    prime_exclusive_discount_usd: 1,
    fee_category: 'Home and Kitchen',
    refund_fraction: 0.05,
    fx_cny_per_usd: 7.2,
    headhaul: freight.headhaul_spec,
    headhaul_usd: freight.amount_usd,
    placement_split_option: 'amazon_optimized',
    identical_cartons_count: 10,
    steady_state_replenishment: true,
    order_units: 100,
    goods_cny_total: 11056,
    domestic_freight_cny_total: 0,
  }));
  assert.equal(check.net_effective_price_usd, 50.01);
  const realized = check.realized_2027_off_peak;
  assert.equal(realized.status, 'verified');
  assert.equal(realized.margin_pct, 29.33);
  assert.equal(realized.meets_30pct_floor, false);
  assert.equal(realized.ad_15pct_margin, 0.1353969865);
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


test('supplier dimensions stay out of stored costs and incompatible calculator inputs block verification', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  const formId = 'invalid-quote-basis';
  register(store, formId);
  const quote = quoteFor(store, formId, { pkg: { weight_lb: 1.5 } });
  assert.equal(quote.pkg, undefined);
  assert.throws(() => quoteFor(store, formId, { fx_cny_per_usd: 'unknown' }), /positive finite number/);
  for (const [override, reason] of [
    [{ pkg: { weight_lb: 1.5 } }, /positive dimensions and weight/],
    [{ fx_cny_per_usd: 'unknown' }, /positive finite number/],
  ]) {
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
