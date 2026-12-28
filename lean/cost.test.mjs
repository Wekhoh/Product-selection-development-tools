import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryLedger, saveReceipt } from './ledger.fixture.mjs';
import { cost, costFacts, goodsBound, packagingRescue } from './cost.mjs';

const asin = 'B000000001';
const facts = {
  asin,
  package: { asin, source: 'sp_api_catalog', cm: [22, 14, 5], kg: 0.35, evidence: 'catalog' },
  feeCategory: 'Home and Kitchen',
  materialClasses: ['wood'],
  returnRate: 0.1,
  returnEvidence: 'leaf',
  fx: { cnyPerUsd: 7, source: 'central_parity', observedAt: '2026-12-01T00:00:00Z' },
  referral: [50, 50.01].map((saleUsd) => ({ asin, saleUsd, feeUsd: 7.5, evidence: 'fees-' + saleUsd })),
  restriction: { asin, status: 'brand_only', evidence: 'restrictions' },
};

test('one package, separate price brackets, exact gross margin and 15% advertising sensitivity', () => {
  const lower = cost(50, 35, facts);
  const higher = cost(50.01, 35, facts);
  assert.equal(lower.netRevenueUsd, 45);
  assert.deepEqual(lower.fees, {
    referralNetUsd: 6.9,
    fulfillmentUsd: 4.83345,
    storageUsd: 0.0636299665,
    placementUsd: 0,
    excessReturnsUsd: 0.06441,
    couponUsd: 0,
    collectionUsd: 0.1988310602,
    headhaulUsd: 0.6,
    goodsUsd: 5,
  });
  assert.equal(higher.fees.fulfillmentUsd, 5.41305);
  assert.ok(higher.margin < lower.margin);
  assert.equal(lower.exact.margin, '273396789733/450000000000');
  assert.ok(Math.abs(lower.afterAdsMargin - (lower.contributionUsd - 7.5) / 45) < 1e-12);
  const ceiling = goodsBound(50, facts);
  assert.equal(ceiling.maxGoodsCnyPerSet, lower.maxGoodsCnyPerSet);
  const atFloor = cost(50, ceiling.maxGoodsCnyPerSet, facts);
  assert.deepEqual([atFloor.margin, atFloor.costRoomUsd, atFloor.meetsFloor], [0.3, 0, true]);
  assert.equal(cost(50, ceiling.maxGoodsCnyPerSet + 0.0001, facts).meetsFloor, false);
  assert.doesNotThrow(() => JSON.stringify(lower));
});

// Synthetic pressure cases using the published schedules, independent of past products.
test('cost room is per set after refunds, while the pre-quote ceiling is not a purchase scenario', () => {
  const kit = {
    ...facts,
    package: { ...facts.package, cm: [30, 20, 10] },
    referral: [...facts.referral, { asin, saleUsd: 60, feeUsd: 9, evidence: 'fees-60' }],
  };
  const thin = cost(50, 106.8, kit);
  assert.equal(thin.costRoomUsd.toFixed(2), '0.46');
  assert.equal(thin.meetsFloor, true);

  // Both charging weights are volumetric. Keep the original parcel and disclose the discrepancy.
  const bag = withItemWeight(kit, 0.9);
  const lower = cost(50, 123.25, bag);
  assert.equal(lower.costRoomUsd.toFixed(2), '-1.89');
  assert.deepEqual([lower.meetsFloor, cost(60, 123.25, bag).meetsFloor], [false, true]);
  assert.equal(lower.basis.headhaul.actualKg, kit.package.kg);
  assert.equal(lower.weightConflict.feesChanged, false);
  assert.deepEqual(lower.weightConflict.original, lower.weightConflict.heavier);
  assert.equal(goodsBound(50, bag).weightConflict.feesChanged, false);

  const bulky = { ...kit, package: { ...kit.package, cm: [42, 29, 25] } };
  const bound = goodsBound(50, bulky);
  assert.equal((bound.margin * 100).toFixed(2), '29.26');
  assert.ok(bound.costRoomUsd < 0 && bound.maxGoodsCnyPerSet < 0);
  assert.deepEqual([bound.meetsFloor, goodsBound(60, bulky).meetsFloor], [false, true]);
  assert.ok(!('goodsCnyPerSet' in bound || 'contributionUsd' in bound || 'fees' in bound));
  for (const price of [0, null, undefined]) assert.deepEqual(cost(50, price, bulky).missing, ['goodsCnyPerSet']);
});

function withItemWeight(input, itemKg) {
  return {
    ...input,
    weightConflict: { asin, packageKg: input.package.kg, itemKg, evidence: 'catalog', field: 'itemWeight' },
    alternativePackage: { ...input.package, kg: itemKg },
  };
}

test('a change in headhaul alone or in FBA leaves both quote and ceiling unresolved', () => {
  const heavier = withItemWeight(facts, 0.36);
  const held = cost(50, 35, heavier);
  assert.deepEqual(held.missing, ['weightConflict']);
  assert.equal(held.margin, undefined);
  const { original, heavier: trial, feesChanged } = held.weightConflict;
  assert.equal(feesChanged, true);
  assert.equal(trial.fees.fulfillmentUsd, original.fees.fulfillmentUsd);
  assert.ok(trial.fees.headhaulUsd > original.fees.headhaulUsd && trial.costRoomUsd < original.costRoomUsd);
  const bound = goodsBound(50, withItemWeight(facts, 0.9));
  assert.deepEqual(bound.missing, held.missing);
  assert.equal(bound.meetsFloor, undefined);
  assert.ok(bound.weightConflict.heavier.fees.fulfillmentUsd > original.fees.fulfillmentUsd);
  assert.equal(bound.weightConflict.original.fees.goodsUsd, undefined);
  assert.doesNotThrow(() => JSON.stringify(bound));
  const mismatched = goodsBound(50, { ...heavier, alternativePackage: facts.package });
  assert.deepEqual(mismatched.missing, held.missing);
  assert.equal(mismatched.weightConflict.feesChanged, null);
});

test('the $52 coupon belongs only to the $50 scenario, the $50.01 peer still passes', () => {
  const coupon = { listUsd: 52, evidence: [{ ref: { id: 8 }, day: '2026-12-01' }] };
  const target = cost(50, 120, facts, coupon);
  const peer = cost(50.01, 120, facts);
  assert.equal(target.fees.couponUsd, 1.3);
  assert.equal(target.fees.fulfillmentUsd, 5.41305);
  assert.equal(target.netRevenueUsd, 45);
  assert.equal(peer.fees.couponUsd, 0);
  assert.deepEqual(
    [target, peer].map((row) => (row.margin * 100).toFixed(2)),
    ['29.62', '32.50']
  );
  assert.deepEqual([target.meetsFloor, peer.meetsFloor], [false, true]);
  assert.equal(goodsBound(50, facts, coupon).maxGoodsCnyPerSet, target.maxGoodsCnyPerSet);
  assert.deepEqual(cost(50, 120, { ...facts, coupon }).missing, ['coupon']);
  assert.deepEqual(cost(50, 120, facts, { listUsd: 52, evidence: [] }).missing, ['coupon']);
  const estimate = cost(50.01, 120, facts, { unknown: true });
  assert.equal(estimate.coupon.unknown, true);
  assert.equal(estimate.fees.couponUsd, null);
  assert.equal(estimate.margin, peer.margin);
  assert.deepEqual(goodsBound(50, facts, { ...coupon, unknown: true }).missing, ['coupon']);
});

test('2027 fuel applies to the base fee alone, and physical thresholds use exact units', () => {
  const quote = (cm, kg, extra) => cost(50, 35, { ...facts, package: { ...facts.package, cm, kg }, ...extra });
  const hazard = quote([15.24, 10.16, 1.27], 0.05669904625, { dangerousGoods: true });
  assert.equal(hazard.fees.fulfillmentUsd, 4.75065); // 2 oz, $4.59 base
  assert.equal(hazard.fees.storageUsd, 0.0103125);
  const bulky = quote([50.8, 5.08, 2.54], 0.45359237);
  assert.equal(bulky.fees.fulfillmentUsd, 9.28285); // 1 lb, $7.51 base + $1.51 packaging
  assert.equal(bulky.basis.perReturnUsd, 6.74);
  const oversize = quote([304.8, 111.76, 7.62], 68.49244787);
  assert.equal(oversize.basis.tier, 'special_oversize_heavy');
  assert.equal(oversize.basis.specialHandlingUsd, 39.98); // flat + overhang
  assert.equal(oversize.fees.fulfillmentUsd, 237.9548);
  assert.equal(oversize.basis.perReturnUsd, 157.35);
});

test('one evidenced 3mm trim crosses the 18-inch bracket and saves one price only as an advisory', () => {
  const inputs = { ...facts, package: { ...facts.package, cm: [46, 24, 10] } };
  const scenarios = [cost(50, 86, inputs), cost(50.01, 86, inputs, { listUsd: 53, evidence: 'observed coupon' })];
  const trim = { axis: 0, mm: 3, evidence: 'permitted empty carton space' };
  const result = packagingRescue(scenarios, inputs, trim);
  assert.deepEqual(result.passingPricesUsd, [50]);
  assert.deepEqual(packagingRescue(scenarios, withItemWeight(inputs, 0.9), trim).passingPricesUsd, [50]);
  assert.deepEqual(
    result.scenarios.map((row) => row.fees.couponUsd),
    [0, 1.30025]
  );
  assert.equal(result.countsTowardTarget, false);
  assert.equal(result.scenarios[0].basis.tier, 'large_standard');
  assert.equal(scenarios[0].basis.tier, 'small_bulky');
  assert.ok(scenarios.every((s) => s.margin < 0.3));
  assert.deepEqual(inputs.package.cm, [46, 24, 10]);
  for (const change of [{ mm: 11 }, { mm: 1 }, { feasible: false }, { evidence: null }]) {
    assert.equal(packagingRescue(scenarios, inputs, { ...trim, ...change }).eligible, false);
  }
  // A smaller volume can recover margin without crossing a fee bracket.
  const nearFloor = cost(50, 69.4, inputs);
  const smaller = cost(50, 69.4, { ...inputs, package: { ...inputs.package, cm: [45.9, 24, 10] } });
  assert.ok(!nearFloor.meetsFloor && smaller.meetsFloor);
  assert.equal(packagingRescue([nearFloor], inputs, { ...trim, mm: 1 }).eligible, false);
});

test('volumetric shipment with a peer needs a reason, counts only one applicable surcharge and bond', () => {
  const peer = { ...facts.package, source: 'matched_peer', asin: 'B000000002', cm: [30, 20, 10] };
  assert.deepEqual(cost(50, 35, { ...facts, package: peer }).missing, ['package']);
  const result = cost(50, 35, {
    ...facts,
    materialClasses: ['wood', 'magnetic'],
    package: { ...peer, matchReason: 'same retail kit' },
  });
  assert.equal(result.basis.headhaul.billedKg, 1);
  assert.equal(result.fees.headhaulUsd, 12 / 7);
  assert.ok(result.basis.headhaul.supplement.risk);
});

test('missing and invalid inputs stay unresolved, including an uncalibrated second price', () => {
  assert.ok(goodsBound(50).missing.includes('asin'));
  assert.ok(cost(50, 35, null).missing.includes('package'));
  for (const changes of [
    { feeCategory: 'Unknown' },
    { returnRate: null },
    { fx: {} },
    { materialClasses: ['unsupported'] },
    { restriction: { ...facts.restriction, asin: 'B000000002' } },
    { calculator_verified_override: {} },
    { sales_window: { from: '2027-10-15', through: '2027-12-31' } },
    { package: { ...facts.package, source: '1688' } },
    { package: { ...facts.package, kg: 0 } },
  ]) {
    const input = { ...facts, ...changes };
    const { missing } = cost(50, 35, input);
    assert.ok(missing.length);
    assert.deepEqual(goodsBound(50, input).missing, missing);
  }
  assert.deepEqual(cost(49.99, 35, facts).missing, ['referral']);
  assert.deepEqual(goodsBound(49.99, facts).missing, ['referral']);
  assert.equal(cost(50, 35, { ...facts, returnRate: 0 }).netRevenueUsd, 50);
  const prohibited = { ...facts, restriction: { ...facts.restriction, status: 'prohibited' } };
  assert.equal(cost(50, 35, prohibited).prohibited, true);
  assert.equal(goodsBound(50, prohibited).prohibited, true);
});

test('the 365-day leaf and its own department fallback share one return rate, sibling records cannot substitute', () => {
  using db = memoryLedger();
  function addReport(node, ratioComparison, days = 365, day = '2026-12-01', status = 'completed') {
    const body = { nodePath: node, days, ratioComparison, dataStatus: ratioComparison ? 'OK' : 'NO_DATA' };
    saveReceipt(db, day, 'category_demand_report', { days, node_paths: [node] }, body, { status });
  }
  addReport('11111:22222', { returnRatio: 0, avgReturnRatio: 7 });
  addReport('11111:22222', { returnRatio: null, avgReturnRatio: 7 });
  addReport('11111:33333', { returnRatio: 2 });
  addReport('11111:22222', { returnRatio: 2 }, 30);
  addReport('11111:22222', null);
  addReport('11111', { returnRatio: 4, avgReturnRatio: 7 });
  addReport('11111:22222', null, 365, '2025-12-01');
  addReport('11111:22222', null, 365, '2026-12-01', 'failed');
  addReport('11111:22222', { avgReturnRatio: 7 });
  const read = (returns) => costFacts(db, { asin, returns, nodeIdPath: '11111:22222' });
  assert.equal(read(1).returnRate, 0);
  assert.equal(read(2).returnRate, 0.07);
  assert.throws(() => read(3), /类目/);
  assert.throws(() => read(4), /365/);
  const fallback = read([5, 6]).returnEvidence;
  assert.equal(fallback.value, 0.07);
  assert.equal(fallback.source_id.id, 6);
  assert.equal(fallback.missing_leaf_receipt.id, 5);
  assert.equal(read(6).returnRate, null);
  assert.throws(() => read([7, 6]), /观察日/);
  assert.throws(() => read([8, 6]), /未成功/);
  assert.equal(read([9, 6]).returnRate, null);
});
