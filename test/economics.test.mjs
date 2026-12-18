import test from 'node:test';
import assert from 'node:assert/strict';
import { makeStandardGate1AScenario } from './helpers/checkout-fixtures.mjs';
import {
  calculateEconomics,
  collectionFromDisbursement,
  ledgerMeetsMarginFloor,
  netReferral,
  targetGoodsCnyFor30Pct,
} from '../src/economics.mjs';
import {
  BARE_GOODS_DISCLOSURE_ZH,
  BUSINESS_THRESHOLDS,
  BUSINESS_THRESHOLD_AUDIT_REGISTRY,
} from '../src/business-thresholds.mjs';
import {
  calculateProfitHealthcheck2027,
  computeHeadhaulWithA4Rules,
  estimateGate1A2027,
  lookupBulkyPlacementFee2027,
  validateFeeBasis,
} from '../src/fba-calculator.mjs';

const fixture = () => ({
  id: 'synthetic-plan', saleable_unit: 'one synthetic set', price_usd: 50,
  refund_fraction: 0.04, return_threshold: 0.081, assumptions: ['Synthetic independent shipment ledger'],
  lines: [
    ['procurement', 12.5], ['domestic_freight', 0], ['headhaul', 3],
    ['referral', 7.2], ['fulfillment', 5], ['placement', 1], ['storage', 0.5],
    ['returns_processing', 0.3], ['returns_disposal', 0], ['collection', 0.5],
    ['other_applicable', 0], ['recovery_credit', 0],
  ].map(([id, amount_usd]) => ({ id, amount_usd, status: 'estimated', basis: 'Synthetic fixture' })),
});

test('a whole-shipment ledger uses refunded net revenue and keeps advertising separate', () => {
  const out = calculateEconomics(fixture());
  assert.equal(out.net_revenue_usd, 48);
  assert.equal(out.net_cost_usd, 30);
  assert.equal(out.contribution_usd, 18);
  assert.equal(out.margin, 0.375);
  assert.equal(out.advertising_15pct_usd, 7.5);
  assert.equal(out.advertising_scenario_contribution_usd, 10.5);
  assert.equal(out.advertising_scenario_margin, 0.21875);
});

test('bare goods exclude an existing freight line and its exact CNY derivation unless landed cost is requested', () => {
  const input = fixture();
  const freight = input.lines.find(line => line.id === 'domestic_freight');
  Object.assign(freight, { amount_usd: 2, cny_derivation: { cny_total: 1400, order_units: 100, fx: 7 } });
  const bare = calculateEconomics(input);
  assert.equal(bare.net_cost_usd, 30);
  assert.equal(bare.margin, 0.375);
  assert.equal(bare.cost_basis, 'bare_goods_1688');
  const reference = bare.lines.find(line => line.id === 'domestic_freight');
  assert.equal(reference.amount_usd, 0);
  assert.equal(reference.domestic_freight_advisory_cny_total, 1400);
  assert.equal(freight.amount_usd, 2);
  for (const request of [
    { cost_basis: 'landed_domestic_explicit' },
    { pricing_basis: 'landed_domestic_explicit' },
    { bare_goods_screening: false },
  ]) {
    assert.equal(calculateEconomics({ ...input, ...request }).net_cost_usd, 32);
  }
  freight.status = 'not_applicable';
  assert.equal(calculateEconomics(input).net_cost_usd, 30);
  assert.throws(() => calculateEconomics({ ...input, bare_goods_screening: false }), /explicit zero/);
  input.lines = input.lines.filter(line => line !== freight);
  assert.equal(calculateEconomics(input).net_cost_usd, 30);
  assert.equal(calculateEconomics({ ...input, bare_goods_screening: false }).margin, null);
});

test('a 30 percent procurement ceiling always rounds down to a payable cent', () => {
  const fx = { fx_cny_per_usd: 7 };
  assert.equal(targetGoodsCnyFor30Pct({ procurement_cap_at_30pct_usd: 16.3169 }, fx), 114.21);
  assert.equal(targetGoodsCnyFor30Pct({ landed_domestic_cap_at_30pct_cny: -1.231, bare_goods_screening: true }), -1.24);
  const landed = { landed_domestic_cap_at_30pct_cny: 121.2183, lines: [{ id: 'domestic_freight', amount_usd: 1 }] };
  assert.equal(targetGoodsCnyFor30Pct(landed, fx), 114.21);
  assert.equal(targetGoodsCnyFor30Pct({ procurement_cap_at_30pct_usd: 16.3 }, fx), 114.10);
});

test('a missing applicable cost blocks complete margin, while evidenced zero remains zero', () => {
  const input = fixture();
  input.lines.find(x => x.id === 'headhaul').amount_usd = null;
  input.lines.find(x => x.id === 'headhaul').status = 'pending';
  const out = calculateEconomics(input);
  assert.equal(out.margin, null);
  assert.equal(out.net_cost_usd, null);
  assert.equal(out.known_cost_usd, 27);
  assert.deepEqual(out.pending_lines, ['headhaul']);
  assert.equal(out.procurement_cap_at_30pct_usd, null);
});

test('an explicit paired return deferral produces a labeled initial estimate without claiming zero outcomes', () => {
  const input = fixture();
  for (const id of ['returns_disposal', 'recovery_credit']) {
    Object.assign(input.lines.find(x => x.id === id), {
      amount_usd: null, status: 'deferred', basis: 'Owner defers unsupported return outcomes from initial estimate',
    });
  }
  const out = calculateEconomics(input);
  assert.equal(out.margin, 0.375);
  assert.equal(out.net_cost_usd, 30);
  assert.equal(out.scoring_supported, true);
  assert.equal(out.status, 'initial_estimate_with_deferred_returns');
  assert.deepEqual(out.deferred_lines, ['returns_disposal', 'recovery_credit']);
  assert.deepEqual(out.pending_lines, []);
  assert.equal(out.lines.find(x => x.id === 'returns_disposal').amount_usd, null);
  assert.equal(out.lines.find(x => x.id === 'recovery_credit').amount_usd, null);
});

test('initial return scope cannot hide a required cost or retain a one-sided recovery benefit', () => {
  const missingFreight = fixture();
  for (const id of ['returns_disposal', 'recovery_credit']) {
    Object.assign(missingFreight.lines.find(x => x.id === id), { amount_usd: null, status: 'deferred' });
  }
  Object.assign(missingFreight.lines.find(x => x.id === 'headhaul'), { amount_usd: null, status: 'pending' });
  const out = calculateEconomics(missingFreight);
  assert.equal(out.margin, null);
  assert.equal(out.scoring_supported, false);
  assert.deepEqual(out.pending_lines, ['headhaul']);
  assert.deepEqual(out.deferred_lines, ['returns_disposal', 'recovery_credit']);

  const unauthorized = fixture();
  Object.assign(unauthorized.lines.find(x => x.id === 'procurement'), { amount_usd: null, status: 'deferred' });
  assert.throws(() => calculateEconomics(unauthorized), /paired return disposition/);
  const oneSided = fixture();
  Object.assign(oneSided.lines.find(x => x.id === 'returns_disposal'), { amount_usd: null, status: 'deferred' });
  assert.throws(() => calculateEconomics(oneSided), /paired return disposition/);
  const withAmount = fixture();
  for (const id of ['returns_disposal', 'recovery_credit']) {
    Object.assign(withAmount.lines.find(x => x.id === id), { amount_usd: 0, status: 'deferred' });
  }
  assert.throws(() => calculateEconomics(withAmount), /null amounts/);
});

test('refund commission credits and administration are netted once', () => {
  assert.deepEqual(netReferral({ price_usd: 50, refund_fraction: 0.08, referral_fraction: 0.15,
    refund_admin_fraction: 0.2, refund_admin_cap_usd: 5 }),
  { gross_usd: 7.5, refund_credit_usd: 0.6, administration_usd: 0.12, net_usd: 7.02 });
});

test('an explicitly deferred domestic delivery cost stays unknown while the initial estimate can be scored', () => {
  const input = fixture();
  input.cost_basis = 'landed_domestic_explicit';
  Object.assign(input.lines.find(x => x.id === 'domestic_freight'), {
    amount_usd: null, status: 'deferred', basis: 'Owner excludes domestic delivery from the initial screen; verify after retention',
  });
  const out = calculateEconomics(input);
  assert.equal(out.net_cost_usd, 30);
  assert.equal(out.margin, 0.375);
  assert.equal(out.scoring_supported, true);
  assert.equal(out.status, 'initial_estimate_with_deferred_costs');
  assert.deepEqual(out.deferred_lines, ['domestic_freight']);
  assert.equal(out.lines.find(x => x.id === 'domestic_freight').amount_usd, null);

  for (const id of ['returns_disposal', 'recovery_credit']) {
    Object.assign(input.lines.find(x => x.id === id), { amount_usd: null, status: 'deferred' });
  }
  assert.equal(calculateEconomics(input).margin, 0.375);
  Object.assign(input.lines.find(x => x.id === 'procurement'), { amount_usd: null, status: 'pending' });
  assert.equal(calculateEconomics(input).scoring_supported, false);
  input.lines.find(x => x.id === 'domestic_freight').amount_usd = 0;
  assert.throws(() => calculateEconomics(input), /null amounts/);
});

test('collection uses the Amazon payout estimate, not selling price or product profit', () => {
  const result = collectionFromDisbursement({ net_revenue_usd: 48, amazon_deductions_usd: [7.2, 5, 1, 0.5, 0.3], rate: 0.006 });
  assert.equal(result.estimated_disbursement_usd, 34);
  assert.equal(result.collection_usd, 0.204);
  assert.equal(collectionFromDisbursement({ net_revenue_usd: 4, amazon_deductions_usd: [5], rate: 0.006 }).collection_usd, 0);
  assert.throws(() => collectionFromDisbursement({ net_revenue_usd: 48, amazon_deductions_usd: [null], rate: 0.006 }));
});

test('a forged exact amount cannot turn a failing ledger into a 30 percent margin', () => {
  for (const id of ['headhaul', 'procurement']) {
    for (const amount_usd of [28, 28.00000000004, 28.00000004]) {
      const ledger = {
        price_usd: 40, refund_fraction: 0, margin: 0.299999999,
        lines: [{ id, amount_usd, exact_usd_rational: { num: '28', den: '1' } }],
      };
      assert.equal(ledgerMeetsMarginFloor(ledger, 0.3), amount_usd === 28, `${id} ${amount_usd}`);
    }
  }
});

test('coupon campaign fees keep their own denominator when procurement is 500 sets', () => {
  const calcCoupon500 = calculateEconomics({
    id: 'syn-calc-coupon', saleable_unit: '1 unit', assumptions: ['synthetic'],
    list_price_usd: 54.99, ongoing_coupon_usd: 10.00, price_usd: 44.99,
    refund_fraction: 0.04, order_units: 500, bare_goods_screening: true,
    lines: [
      { id: 'procurement', amount_usd: 12, status: 'estimated', basis: 'goods' },
      { id: 'headhaul', amount_usd: 1.5, status: 'estimated', basis: 'sea' },
      { id: 'referral', amount_usd: 6.53, status: 'estimated', basis: 'ref' },
      { id: 'fulfillment', amount_usd: 5.5, status: 'estimated', basis: 'fba' },
      { id: 'placement', amount_usd: 0.3, status: 'estimated', basis: 'pl' },
      { id: 'storage', amount_usd: 0.1, status: 'estimated', basis: 'st' },
      { id: 'returns_processing', amount_usd: 0, status: 'not_applicable', basis: 'ret' },
      { id: 'returns_disposal', amount_usd: null, status: 'deferred', basis: 'def' },
      { id: 'collection', amount_usd: 0.18, status: 'estimated', basis: 'col' },
      { id: 'other_applicable', amount_usd: 0, status: 'not_applicable', basis: 'none' },
      { id: 'recovery_credit', amount_usd: null, status: 'deferred', basis: 'def' },
    ],
  }, { profileRevision: 59 });
  assert.equal(calcCoupon500.coupon_campaign_units, 100);
  assert.equal(calcCoupon500.lines.find(l => l.id === 'other_applicable')?.coupon_campaign_units, 100);
});

const ISSUE5_BASE_STD_PKG = {
  id: 'pkg-1',
  length_in: 10,
  width_in: 8,
  height_in: 4,
  weight_lb: 1.2,
};

const ISSUE5_BASE_WINDOW = {
  sales: { from: '2027-02-01', through: '2027-10-14' },
  storage: { from: '2027-02-01', through: '2027-09-30' },
  inbound: { from: '2027-01-15', through: '2027-10-14' },
};

const ISSUE5_BASE_REFERRAL = {
  referral_fraction: 0.15,
  refund_admin_fraction: 0.20,
  refund_admin_cap_usd: 5.00,
  minimum_referral_usd: 0.30,
};

function makeIssue5FormalLedger(headhaulSpec, headhaulAmountUsd = 0.90) {
  const pubBasis = {
    status: 'published',
    version: 'US-FBA-2027',
    marketplace: 'US',
    currency: 'USD',
    package_ref: 'pkg-1',
    effective_from: '2027-01-15',
    effective_through: '2027-10-14',
    evidence: ['ev-fba'],
  };
  return {
    id: 'issue-5-ledger',
    saleable_unit: '1 synthetic hardware kit',
    price_usd: 45.00,
    fx_cny_per_usd: 7.0,
    order_units: 100,
    refund_fraction: 0.04,
    physical_return_fraction: 0.04,
    return_threshold: 0.081,
    fee_category: 'Home and Kitchen',
    referral_terms: ISSUE5_BASE_REFERRAL,
    collection_rate: 0.006,
    packages: [ISSUE5_BASE_STD_PKG],
    fee_context: { marketplace: 'US', currency: 'USD', package_ref: 'pkg-1', ...ISSUE5_BASE_WINDOW },
    assumptions: ['Synthetic Issue #5 headhaul regression ledger'],
    lines: [
      { id: 'procurement', amount_usd: 7.1428571429, status: 'sourced', basis: '100-set regular quote', order_units: 100, first_order_promotion: false, components: ['goods'], evidence: ['ev-1688'] },
      { id: 'domestic_freight', amount_usd: 0.1428571429, status: 'sourced', basis: '100-set domestic freight', order_units: 100, first_order_promotion: false, components: ['domestic_freight'], evidence: ['ev-1688'] },
      { id: 'headhaul', amount_usd: headhaulAmountUsd, status: 'estimated', basis: 'Sea-truck headhaul', components: ['headhaul', 'carrier_bond'], cny_derivation: headhaulSpec, evidence: ['ev-hh'] },
      { id: 'referral', amount_usd: 6.534, status: 'estimated', basis: '15% referral', components: ['referral_after_refunds', 'refund_administration'], fee_basis: pubBasis, evidence: ['ev-fba'] },
      { id: 'fulfillment', amount_usd: 5.50, status: 'estimated', basis: '2027 FBA', components: ['fulfillment'], fee_basis: pubBasis, evidence: ['ev-fba'] },
      { id: 'placement', amount_usd: 0.40, status: 'estimated', basis: '2027 placement', components: ['placement'], fee_basis: { ...pubBasis, effective_through: null }, evidence: ['ev-fba'] },
      { id: 'storage', amount_usd: 0.2167, status: 'estimated', basis: '2027 storage', components: ['storage'], fee_basis: { ...pubBasis, effective_from: '2027-02-01', effective_through: '2027-09-30', cubic_feet_per_unit: 0.1852, rate_usd_per_cuft_month: 0.78, average_inventory_days: 45 }, evidence: ['ev-fba'] },
      { id: 'returns_processing', amount_usd: 0, status: 'not_applicable', basis: 'Below threshold', return_threshold: 0.081, fee_basis: { ...pubBasis, effective_from: '2027-02-01', effective_through: '2027-12-31' }, evidence: ['ev-fba'] },
      { id: 'returns_disposal', amount_usd: null, status: 'deferred', basis: 'Paired deferral', evidence: ['ev-fba'] },
      { id: 'collection', amount_usd: 0.18, status: 'estimated', basis: '0.6% collection', components: ['payment_collection'], evidence: ['ev-fba'] },
      { id: 'other_applicable', amount_usd: 0, status: 'not_applicable', payee: 'external', basis: 'None', evidence: ['ev-fba'] },
      { id: 'recovery_credit', amount_usd: null, status: 'deferred', basis: 'Paired deferral', evidence: ['ev-fba'] },
    ],
  };
}

// Issue #5 uses a fixed historical tariff. Four 15 kg cartons at ¥10.50/kg,
// split over 100 sets at ¥7/USD, cost $0.90 per set before any surcharges.
const freightRate = { rate_cny_per_kg: 10.50, surcharge_cny_per_kg: 0, bond_cny_per_kg: 0 };
const fullCartons = { ...freightRate, carton_count: 4, weight_per_carton_kg: 15 };
const measuredCartons = { ...fullCartons, carton_cm: [30, 30, 30] };
const conflictingWeight = { ...measuredCartons, actual_weight_kg_total: 40 };

function freight(spec, fx = 7) {
  return computeHeadhaulWithA4Rules(spec, fx, 100, { isR58: true, isR59: true });
}

const issue5Input = {
  pkg: ISSUE5_BASE_STD_PKG,
  price_usd: 45,
  fx_cny_per_usd: 7,
  refund_fraction: 0.04,
  fee_category: 'Home and Kitchen',
  referral_terms: ISSUE5_BASE_REFERRAL,
  collection_rate: 0.006,
};

const issue5Gate = { ...issue5Input, profile_revision: 59 };
const feeOptions = {
  profileRevision: 59,
  evidenceIds: ['ev-1688', 'ev-hh', 'ev-fba'],
  operatingMonths: [2, 3, 4, 5, 6, 7, 8, 9, 10],
};
const loose = { profileRevision: 59, requireFeeBasis: false };
const strict = { ...feeOptions, requireFeeBasis: true };

function expectHeadhaulIssue(ledger, code) {
  const result = validateFeeBasis(ledger, feeOptions);
  assert.equal(result.status, 'needs_evidence');
  assert.ok(result.issues.some(i => i.line === 'headhaul' && i.code === code), code);
}

function expectWeightConflict(result) {
  assert.equal(result.amount_usd, null);
  assert.equal(result.weight_conflict, true);
}

function expectPendingHeadhaul(ledger) {
  const result = calculateEconomics(ledger, loose);
  assert.equal(result.margin, null);
  assert.ok(result.pending_lines.includes('headhaul'));
  return result;
}

function expectUnverifiedProfit(headhaul, overrides = {}) {
  const result = calculateProfitHealthcheck2027({
    ...issue5Input, order_units: 100, goods_cny_per_unit: 50, headhaul, ...overrides,
  }).realized_2027_off_peak;
  assert.equal(result.status, 'needs_calculator_verification');
  assert.equal(result.margin, null);
}

const volHeavy = { ...fullCartons, carton_cm: [60, 50, 40] };

test('Issue #5: regrouping four identical cartons preserves the greater of actual and volumetric weight', () => {
  // Four 15 kg cartons. The two test sizes yield 18 kg and 80 kg of volumetric weight.
  for (const [spec, volume, kg, usd] of [[measuredCartons, 18, 60, 0.90], [volHeavy, 80, 80, 1.20]]) {
    const shipment = { ...spec, small_shipment_surcharge_cny_per_kg: 0, small_carton_surcharge_cny_per_carton: 0 };
    const derived = freight(shipment);
    const group = count => ({ count, carton_cm: spec.carton_cm, weight_kg: spec.weight_per_carton_kg });
    const splits = [[4], [1, 3], [2, 2], [3, 1]].map(parts => freight({ ...freightRate, cartons: parts.map(group) }));
    for (const result of [derived, freight({ ...shipment, actual_weight_kg_total: 60 }), ...splits]) {
      assert.equal(result.amount_usd, usd);
      assert.equal(result.a4_applied.actual_weight_kg_total, 60);
      assert.equal(result.a4_applied.volumetric_weight_kg_total, volume);
      assert.equal(result.a4_applied.volumetric_exceeds_actual, volume > 60);
      assert.equal(result.a4_applied.billed_total_kg, kg);
    }
    assert.equal(derived.a4_applied.actual_weight_derived_from_cartons, true);
  }
  const unmeasured = freight(fullCartons);
  assert.equal(unmeasured.amount_usd, 0.90);
  assert.equal(unmeasured.a4_applied.billed_total_kg, 60);
});

test('Issue #5: preserves material conflict between weight_per_carton_kg * carton_count and actual_weight_kg_total / per_unit using exact decimal-precision rounding', () => {
  const conflict = freight(conflictingWeight);
  expectWeightConflict(conflict);
  assert.equal(conflict.exact_usd_rational, null);
  assert.equal(conflict.a4_applied.weight_conflict, true);
  assert.equal(conflict.a4_applied.derived_actual_weight_kg_total, 60);
  assert.equal(conflict.a4_applied.supplied_actual_weight_kg_total, 40);

  expectWeightConflict(freight({ ...measuredCartons, actual_weight_kg_total: 75 }));
  expectWeightConflict(freight({ ...measuredCartons, actual_weight_kg_per_unit: 0.40 }));
  expectWeightConflict(freight({ ...fullCartons, actual_weight_kg_total: 59 }));

  // Rounded 16.67 kg/carton can represent 50/3 kg. Integer weights get no extra tolerance.
  for (const [count, total, usd] of [[3, 50, 0.75], [6, 100, 1.50]]) {
    const result = freight({
      ...freightRate, carton_count: count, weight_per_carton_kg: 16.67, actual_weight_kg_total: total,
    });
    assert.equal(result.weight_conflict ?? false, false);
    assert.equal(result.amount_usd, usd);
  }
});

test('Issue #5: carton details must agree with pack count and fit the declared shipment weight', () => {
  const packed = { ...freightRate, units_per_carton: 10, cartons: [{ count: 9, weight_kg: 10 }] };
  expectWeightConflict(freight(packed));
  assert.equal(freight({ ...packed, units_per_carton: 12 }).a4_applied.billed_total_kg, 90);

  const partial = { ...packed, cartons: [...packed.cartons, {}] };
  expectWeightConflict(freight({ ...partial, actual_weight_kg_total: 80 }));
  expectWeightConflict(freight({ ...partial, actual_weight_kg_per_unit: 0.8 }));
  assert.equal(freight(partial).a4_applied.missing_surcharge_quote, 'incomplete_cartons_weights');
  assert.equal(freight({ ...partial, actual_weight_kg_total: 100 }).a4_applied.billed_total_kg, 100);
});

test('trial surcharges respect each exemption without waiving base freight or Bond', () => {
  const trial = {
    steady_state_replenishment: false, carton_count: 5, weight_per_carton_kg: 6,
    rate_cny_per_kg: 10, bond_cny_per_kg: 1, small_shipment_surcharge_cny_per_kg: 1,
    small_carton_surcharge_cny_per_carton: 2,
  };
  const waiveShipment = { small_shipment_surcharge_exempt: true };
  const waiveCarton = { small_carton_surcharge_exempt: true };
  // 30 kg × ¥11 incl. Bond, plus ¥30 shipment and ¥10 carton charges unless waived.
  for (const [terms, totalCny] of [
    [{}, 370], [waiveShipment, 340], [waiveCarton, 360], [{ ...waiveShipment, ...waiveCarton }, 330],
    [{ ...waiveCarton, small_carton_surcharge_cny_per_carton: null, small_carton_surcharge_cny_per_kg: 2 }, 360],
    [{ steady_state_replenishment: true }, 330],
  ]) {
    const quote = freight({ ...trial, ...terms }, 6.6);
    assert.equal(quote.amount_usd, Number((totalCny / 100 / 6.6).toFixed(10)));
    if (!terms.steady_state_replenishment) {
      assert.match(quote.advisory_replenishment_note, /50 kg.*167 套/);
      assert.ok(quote.advisory_replenishment_note.includes(terms.small_shipment_surcharge_exempt ? '小票附加费未计入' : '小票附加费已计入'));
      assert.ok(quote.advisory_replenishment_note.includes(terms.small_carton_surcharge_exempt ? '小箱附加费未计入' : '小箱附加费已计入'));
    }
  }
});

test('Issue #5: unknown carton_count, partial carton remainder, and mixed cartons never blindly multiply weight_per_carton_kg', () => {
  const unknownCount = { ...freightRate, weight_per_carton_kg: 15 };
  const withDimensions = { ...unknownCount, carton_cm: [30, 30, 30] };
  // 100 sets at 30 per carton leave one partial carton. A mixed load has no uniform carton weight.
  for (const spec of [
    unknownCount, withDimensions,
    { ...withDimensions, units_per_carton: 30 },
    { ...measuredCartons, mixed_cartons: true },
  ]) {
    const result = freight(spec);
    assert.equal(result.amount_usd, null, JSON.stringify(spec));
    assert.equal(result.missing_surcharge_quote, true);
  }
  const mixed = freight({ ...fullCartons, actual_weight_kg_total: 52, mixed_cartons: true });
  assert.equal(mixed.amount_usd, 0.78);
  assert.equal(mixed.a4_applied.billed_total_kg, 52);
  assert.equal(mixed.a4_applied.actual_weight_derived_from_cartons, false);
});

test('Issue #5: volumetric > actual preserved and verified across calculateEconomics, validateFeeBasis, and estimateGate1A2027', () => {
  const actual = calculateEconomics(makeIssue5FormalLedger(measuredCartons), strict);
  assert.equal(actual.lines.find(l => l.id === 'headhaul').amount_usd, 0.90);
  assert.ok(actual.margin !== null);
  expectHeadhaulIssue(makeIssue5FormalLedger(measuredCartons, 0.27), 'headhaul_tariff_mismatch');
  expectHeadhaulIssue(makeIssue5FormalLedger(conflictingWeight), 'headhaul_weight_conflict');
  expectPendingHeadhaul(makeIssue5FormalLedger(conflictingWeight));

  const gate = headhaul => estimateGate1A2027({ ...issue5Gate, order_units: 100, headhaul });
  for (const [spec, expected] of [[measuredCartons, 0.90], [volHeavy, 1.20]]) {
    const result = gate(spec);
    assert.equal(result.status, 'verified');
    assert.equal(result.components.headhaul.amount_usd, expected);
  }
  const conflict = gate(conflictingWeight);
  assert.equal(conflict.status, 'needs_calculator_verification');
  assert.equal(conflict.weight_conflict, true);

  // A stale $0.90 line is recomputed by the calculator and rejected under strict validation.
  const recomputed = calculateEconomics(makeIssue5FormalLedger(volHeavy), loose);
  assert.equal(recomputed.lines.find(l => l.id === 'headhaul').amount_usd, 1.20);
  const held = calculateEconomics(makeIssue5FormalLedger(volHeavy), strict);
  assert.equal(held.margin, null);
  assert.ok(held.pending_lines.includes('headhaul'));
  assert.ok(held.fee_validation.issues.some(i => i.line === 'headhaul' && i.code === 'headhaul_tariff_mismatch'));
});

test('Issue #5 Astra audit regressions: stale scalar headhaul_usd bypass, input.headhaul conflict, partial carton with explicit count, chargeable_kg_per_unit parity, exact 150-set allocation, mixed cartons[] dims, and headhaul.order_units', () => {
  const bypass = estimateGate1A2027({ ...issue5Gate, headhaul_usd: 0.27, headhaul: conflictingWeight });
  assert.equal(bypass.status, 'needs_calculator_verification');
  assert.equal(bypass.weight_conflict, true);
  expectUnverifiedProfit(conflictingWeight, { headhaul_usd: 0.27, domestic_freight_cny_total: 100 });

  // A root conflict remains visible when the line derivation is absent or stale.
  const missing = makeIssue5FormalLedger(undefined, 0.27);
  delete missing.lines.find(l => l.id === 'headhaul').cny_derivation;
  missing.headhaul = conflictingWeight;
  assert.match(expectPendingHeadhaul(missing).headhaul_conflict_reason, /conflicts/i);
  const stale = makeIssue5FormalLedger({ ...measuredCartons, actual_weight_kg_total: 60 });
  stale.headhaul = conflictingWeight;
  expectHeadhaulIssue(stale, 'headhaul_weight_conflict');

  const partial = { ...fullCartons, units_per_carton: 30 };
  const unweighed = freight(partial);
  assert.equal(unweighed.amount_usd, null);
  assert.equal(unweighed.missing_surcharge_quote, true);
  assert.equal(freight({ ...partial, actual_weight_kg_total: 50 }).amount_usd, 0.75);

  const chargeable = { ...measuredCartons, chargeable_kg_per_unit: 0.8 };
  assert.equal(freight(chargeable).amount_usd, 1.20);
  assert.equal(freight({ ...chargeable, actual_weight_kg_total: 60 }).amount_usd, 1.20);

  const atThreshold = computeHeadhaulWithA4Rules({
    actual_weight_kg_total: 50, carton_count: 4, rate_cny_per_kg: 10.50, bond_cny_per_kg: 0,
    small_shipment_surcharge_cny_per_kg: 2,
  }, 7, 150, { isR59: true });
  assert.equal(atThreshold.amount_usd, 0.50);

  const pair = { count: 2, carton_cm: [60, 50, 40], weight_kg: 13 };
  const mixed = freight({ ...freightRate, cartons: [pair, structuredClone(pair)], actual_weight_kg_total: 52 });
  assert.equal(mixed.amount_usd, 1.20);
  assert.equal(mixed.a4_applied.volumetric_exceeds_actual, true);
  const malformed = freight({ ...freightRate, carton_cm: [60, 50, null], carton_count: 4, actual_weight_kg_total: 52 });
  assert.equal(malformed.amount_usd, null);
  assert.equal(malformed.missing_surcharge_quote, true);

  const nestedUnits = estimateGate1A2027({ ...issue5Gate, headhaul: { ...fullCartons, order_units: 120 } });
  assert.equal(nestedUnits.status, 'verified');
  assert.equal(nestedUnits.components.headhaul.amount_usd, 0.75);
});

test('Issue #5 adversarial review regressions: cartons[] vs actual_weight_kg_per_unit, carton lower-bound vs chargeable_kg_per_unit, mixed usd_per_unit bypass, and order_units conflict parity', () => {
  expectWeightConflict(freight({
    ...freightRate,
    cartons: [{ count: 4, carton_cm: [30, 30, 30], weight_kg: 15 }],
    actual_weight_kg_per_unit: 0.40,
  }));

  // 10 kg is below one carton's 15 kg. 20 kg is below three full cartons' 45 kg.
  const quoted = { weight_per_carton_kg: 15, rate_cny_per_kg: 10, surcharge_cny_per_kg: 0, bond_cny_per_kg: 1 };
  expectWeightConflict(freight({ ...quoted, chargeable_kg_per_unit: 0.10 }, 7.2));
  expectWeightConflict(freight({ ...quoted, units_per_carton: 30, chargeable_kg_per_unit: 0.20 }, 7.2));

  const mixed = { ...fullCartons, usd_per_unit: 0.27, bond_included: true, actual_weight_kg_total: 40 };
  expectWeightConflict(freight(mixed));
  expectUnverifiedProfit(mixed);

  const orderConflict = { ...fullCartons, order_units: 200 };
  assert.equal(freight(orderConflict).weight_conflict, true);
  expectPendingHeadhaul(makeIssue5FormalLedger(orderConflict));
  expectHeadhaulIssue(makeIssue5FormalLedger(orderConflict), 'headhaul_weight_conflict');
});

test('Issue #23: Kaiqi ¥10.0/kg nationwide base rate and bare-goods disclosure are registered in business-thresholds', () => {
  const EXPECTED_DISCLOSURE = '当前按 1688 裸货价算，未含国内到深圳运费（常规约占 0.5%～1.5%，超大超重抛货拿样下单前实询）';
  assert.equal(BUSINESS_THRESHOLDS.kaiqi_nationwide_sea_truck_base_cny_per_kg, 10.0);
  assert.equal(BUSINESS_THRESHOLD_AUDIT_REGISTRY.kaiqi_nationwide_sea_truck_base_cny_per_kg.confirmed_at, '2026-11-26');
  assert.equal(BARE_GOODS_DISCLOSURE_ZH, EXPECTED_DISCLOSURE);
});

test('Issue #23 (ADR-0001): steady-state multi-warehouse $0 placement decouples from 100-set cartons, blocks US-West ¥8.48/kg + $0 placement, and emits >=50kg/dest advisory note', () => {
  const STD_PKG = { id: 'pkg-std', length_in: 10, width_in: 8, height_in: 3, weight_lb: 1.0 };
  const gateBase = { ...issue5Gate, pkg: STD_PKG, fx_cny_per_usd: 7.2, order_units: 100 };

  // 1) Ultra-light SKU: 100 sets, 4 cartons x 5 kg = 20 kg total (<50 kg, <8 kg/carton)
  const kaiqiLightHeadhaul = {
    carton_count: 4,
    weight_per_carton_kg: 5,
    carton_cm: [30, 30, 20],
    rate_cny_per_kg: 10.0,
    surcharge_cny_per_kg: 0,
    bond_cny_per_kg: 1.0,
  };
  const hhSteady = computeHeadhaulWithA4Rules(kaiqiLightHeadhaul, 7.2, 100, { isR58: true, isR59: true });
  assert.equal(hhSteady.missing_surcharge_quote ?? false, false, 'Steady-state primary headhaul must NOT block on 100-set <50kg or <8kg test-batch penalties');
  assert.equal(hhSteady.a4_applied.billed_total_kg, 20);
  assert.equal(hhSteady.a4_applied.replenishment_50kg_per_destination_units, 250, '0.2 kg/set -> 250 sets/destination to clear 50 kg');
  assert.match(hhSteady.a4_applied.advisory_replenishment_note, /50 kg/);
  assert.ok(Math.abs(hhSteady.amount_usd - ((20 * 11) / 100 / 7.2)) < 1e-6);

  // 2) Gate 1A defaults to steady-state $0 amazon_optimized when paired with Kaiqi >= ¥10.0/kg (even with <5 cartons on 100-set quote)
  const g1aSteady = estimateGate1A2027({ ...gateBase, headhaul: kaiqiLightHeadhaul });
  assert.equal(g1aSteady.status, 'verified');
  assert.equal(g1aSteady.components.placement.split_option, 'amazon_optimized');
  assert.equal(g1aSteady.components.placement.selected_usd, 0);
  assert.equal(g1aSteady.components.headhaul.a4_applied.replenishment_50kg_per_destination_units, 250);

  // 3) Structural block: pure US-West ¥8.48/kg + non-oversize $0 amazon_optimized MUST be rejected (even with identical_cartons_count: 5 & multi_destination_headhaul_verified: true!)
  const usWestHeadhaul = {
    carton_count: 5,
    weight_per_carton_kg: 12,
    rate_cny_per_kg: 8.48,
    surcharge_cny_per_kg: 0,
    bond_cny_per_kg: 1.0,
  };
  const g1aUsWestZeroPlace = estimateGate1A2027({
    ...gateBase,
    headhaul: usWestHeadhaul,
    placement_split_option: 'amazon_optimized',
    identical_cartons_count: 5,
    multi_destination_headhaul_verified: true,
  });
  assert.equal(g1aUsWestZeroPlace.status, 'sensitivity_only', 'Pure US-West ¥8.48/kg must be structurally blocked from non-oversize $0 amazon_optimized placement');

  const verifiedSplit = {
    pkg: STD_PKG,
    inbound_window: ISSUE5_BASE_WINDOW.inbound,
    split_option: 'amazon_optimized',
    identical_cartons_count: 5,
    multi_destination_headhaul_verified: true,
  };
  const placement = rate => lookupBulkyPlacementFee2027({ ...verifiedSplit, headhaul_rate_cny_per_kg: rate });
  assert.equal(placement(8.48).status, 'sensitivity_only');
  const blended = placement(9.08);
  assert.equal(blended.status, 'verified');
  assert.doesNotMatch(blended.note, />= *¥10/);

  // A single destination also disqualifies the nationwide tariff pairing.
  const g1aScopeBlock = estimateGate1A2027({
    ...gateBase,
    headhaul: { ...kaiqiLightHeadhaul, destination_scope: 'us_west_single' },
    placement_split_option: 'amazon_optimized',
  });
  assert.equal(g1aScopeBlock.status, 'sensitivity_only');
});

test('profit healthcheck charges mature 15% ads against selling price with refund-net denominator and volumetric headhaul counts partial last cartons', () => {
  const profitSpec = {
    ...makeStandardGate1AScenario({ price_usd: 50, ongoing_coupon_usd: 5, refund_fraction: 0.2 }),
    goods_cny_per_unit: 50,
  };
  const healthcheck = calculateProfitHealthcheck2027(profitSpec);
  const result = healthcheck.realized_2027_off_peak;
  assert.equal(healthcheck.net_effective_price_usd, 45);
  assert.equal(result.status, 'verified');
  const expectedMature = (result.contribution_usd - BUSINESS_THRESHOLDS.ad_sensitivity_fraction * 45) / 36;
  assert.ok(Math.abs(result.ad_15pct_margin - expectedMature) < 1e-9);
  const pending = calculateProfitHealthcheck2027({ ...profitSpec, headhaul_usd: undefined });
  assert.equal(pending.realized_2027_off_peak.ad_15pct_margin, null);

  for (const count of [{ carton_count: 4 }, {}]) {
    const hh = computeHeadhaulWithA4Rules({
      ...count, units_per_carton: 30, carton_cm: [60, 50, 40], weight_per_carton_kg: 15,
      actual_weight_kg_total: 52, rate_cny_per_kg: 10.5, bond_cny_per_kg: 0,
    }, 7, 100, { isR59: true });
    assert.equal(hh.amount_usd, 1.2);
    assert.equal(hh.a4_applied.volumetric_weight_kg_total, 80);
    assert.equal(hh.a4_applied.billed_total_kg, 80);
  }
});
