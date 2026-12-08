import assert from 'node:assert/strict';
import test from 'node:test';
import { BUSINESS_THRESHOLDS } from '../src/business-thresholds.mjs';
import { calculateEconomics, ledgerMeetsMarginFloor } from '../src/economics.mjs';
import { computeIntraBandFeeCliffOffers2027, lookupFulfillmentFee2027 } from '../src/fba-calculator.mjs';
import { computeStratifiedBoundsRat, scoreCandidate } from '../src/scoring.mjs';
import { prepareLiveBatch } from '../src/live-assembly.mjs';
import { openSelectionStore } from '../src/store.mjs';
import { day, investigation } from './helpers/card-receipts.mjs';
import { setQuoteDimensions } from './helpers/selection-evidence.mjs';
import { loadR59Profile, loadSyntheticBatch, withTempDirAsync } from './helpers/test-fixtures.mjs';
import { observedScenarioRecipes } from '../src/selection-evidence.mjs';
import { checkProperty } from './helpers/property.mjs';

test('a rigid carton envelope cannot raise margin and the lowest package outcome governs the card', async () => {
  const profile = loadR59Profile();
  const price = loadSyntheticBatch().candidates[0].screening.reference_price_usd.value;
  const floor = BUSINESS_THRESHOLDS.pre_ad_margin_floor;
  await withTempDirAsync('carton-property-', dir => checkProperty({
    name: 'rigid carton margin and worst package', cases: 24,
    generate: rng => ({
      sides: [rng.int(180, 1100), rng.int(80, 300), rng.int(30, 140)],
      extra: [rng.int(1, 80), rng.int(0, 40), rng.int(0, 35)], clearance: rng.int(0, 8), grams: rng.int(400, 5300),
    }),
    check({ sides, extra, clearance, grams }) {
      function evaluate(withBareMeasurements) {
        const store = openSelectionStore();
        try {
          const entry = investigation(store, dir, 'rigid-property', { items: [
            { asin: 'B0SYNPEER1', price, monthlySales: 1500 },
            { asin: 'B0SYNPEER2', price, monthlySales: 1500, pkgDimensions: '15 x 8 x 4 inches', pkgWeight: '4 pounds' },
          ] });
          entry.product_seasonality = 'seasonal';
          const quote = entry.quotes_1688[0];
          quote.min_box_wall_clearance_mm = clearance;
          setQuoteDimensions(quote, { pkg_length_mm: sides[0], pkg_width_mm: sides[1], pkg_height_mm: sides[2],
            package_weight_g: grams, packaging_trim_feasibility: 'not_feasible_bare_product_blocks',
            ...(withBareMeasurements && { bare_product_width_mm: sides[0] + extra[0],
              bare_product_height_mm: sides[1] + extra[1], bare_product_length_mm: sides[2] + extra[2] }) });
          const card = prepareLiveBatch({ store, profile, specBaseDir: dir, deferReview: true,
            spec: { as_of_date: day, candidates: [entry] } }).boundBatch.candidates[0];
          return { card, score: scoreCandidate(card, profile) };
        } finally { store.close(); }
      }
      const declared = evaluate(false);
      const corrected = evaluate(true);
      const period = corrected.card.economics.operating_periods.find(row => row.id === 'off_peak');
      const costing = { requireFeeBasis: true, requireRegularRepeatOrder: true, profileRevision: profile.revision,
        evidenceIds: corrected.card.evidence.map(row => row.id), operatingMonths: period.months, externalPackages: corrected.card.economics.packages };
      const sourceMargins = period.scenarios.map(row => calculateEconomics(row.cost_ledger, costing).margin);
      assert.ok(sourceMargins.every(Number.isFinite));
      assert.ok(new Set(period.scenarios.map(row => row.package_source)).size >= 2);
      const envelope = period.scenarios.find(row => row.package_source === 'bare_product_envelope');
      const reported = declared.card.economics.operating_periods.find(row => row.id === period.id).scenarios[0];
      const declaredCosting = { ...costing, evidenceIds: declared.card.evidence.map(row => row.id), externalPackages: declared.card.economics.packages };
      assert.ok(calculateEconomics(envelope.cost_ledger, costing).margin <= calculateEconomics(reported.cost_ledger, declaredCosting).margin);
      const expected = Math.min(...sourceMargins);
      const scored = corrected.score.operating_periods.find(row => row.id === period.id);
      assert.equal(scored.diagnostics.economics.margin_range[0], expected);
      const declaredLowest = declared.score.operating_periods.find(row => row.id === period.id).diagnostics.economics.margin_range[0];
      assert.ok(expected <= declaredLowest);
      if (expected < floor) assert.equal(corrected.score.qualification.counts_toward_target, false);
    },
  }));
});

test('the economics ledger compares the exact CNY quote against its 30 percent USD cap', async () => {
  await checkProperty({
    name: 'exact margin floor through the economics ledger',
    generate: rng => ({
      priceCents: rng.int(3, 45) * 1000,
      refundPct: rng.int(0, 8),
      headhaulCents: rng.int(0, 300),
      fx: rng.int(3, 8),
      quoteAdjustment: rng.pick([-1n, 0n, 1n]),
    }),
    shrink: input => [
      { ...input, priceCents: 3000 }, { ...input, refundPct: 0 }, { ...input, headhaulCents: 0 }, { ...input, fx: 3 },
    ],
    check: ({ priceCents, refundPct, headhaulCents, fx, quoteAdjustment }) => {
      const netCents = priceCents * (100 - refundPct) / 100;
      const otherCosts = {
        domestic_freight: 100, headhaul: headhaulCents, referral: Math.floor(netCents * 15 / 100),
        fulfillment: 500, placement: 100, storage: 74, returns_processing: 0, returns_disposal: 0,
        collection: 100, other_applicable: 0, recovery_credit: 0,
      };
      const allCostCapCents = netCents * 7 / 10;
      const goodsCents = allCostCapCents - Object.values(otherCosts).reduce((a, b) => a + b, 0);
      // The step in CNY is small enough to leave displayed USD cost unchanged at ten decimals.
      const goodsCnyScaled = BigInt(goodsCents * fx) * 100_000_000n + quoteAdjustment;
      const ledger = calculateEconomics({
        id: 'synthetic-floor', saleable_unit: 'one set', assumptions: ['synthetic accounting entries'],
        price_usd: priceCents / 100, refund_fraction: refundPct / 100, return_threshold: 0.081,
        fx_cny_per_usd: fx, source_inputs: { goods_cny_per_unit: Number(goodsCnyScaled) / 1e10 },
        lines: Object.entries({ procurement: goodsCents, ...otherCosts }).map(([id, cents]) => ({
          id, status: 'estimated', basis: 'synthetic', amount_usd: cents / 100,
        })),
      });
      assert.equal(ledger.net_revenue_usd, netCents / 100);
      assert.equal(ledger.net_cost_usd, allCostCapCents / 100);
      assert.equal(ledger.contribution_usd, (netCents - allCostCapCents) / 100);
      const expectedAdMargin = (netCents - allCostCapCents - priceCents * 15 / 100) / netCents;
      assert.ok(Math.abs(ledger.advertising_scenario_margin - expectedAdMargin) < 1e-12);
      for (const saved of [ledger, JSON.parse(JSON.stringify(ledger))]) {
        assert.equal(ledgerMeetsMarginFloor(saved, BUSINESS_THRESHOLDS.pre_ad_margin_floor), quoteAdjustment <= 0n);
      }
    },
  });
});

const SCORE_SCALE = 10n ** 18n;

function subsets(values) {
  const result = [[]];
  for (const value of values) {
    const extended = result.map(subset => [...subset, value]);
    result.push(...extended);
  }
  return result;
}

function compareFractions(first, second) {
  const left = first.n * second.d;
  const right = second.n * first.d;
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function enumeratePossibleQ31Bounds([knownFull, knownRamp, unknownFull, unknownRamp]) {
  const allScores = [];
  for (const normalFull of subsets(unknownFull)) {
    for (const normalRamp of subsets(unknownRamp)) {
      let best = { n: 0n, d: 1n };
      for (const admittedRamp of subsets([...knownRamp, ...normalRamp])) {
        const selected = [...knownFull, ...normalFull, ...admittedRamp];
        const candidate = {
          n: selected.reduce((sum, numerator) => sum + numerator, 0n),
          d: BigInt(Math.max(selected.length, 2)) * SCORE_SCALE,
        };
        if (compareFractions(candidate, best) > 0) best = candidate;
      }
      allScores.push(best);
    }
  }
  allScores.sort(compareFractions);
  return [allScores[0], allScores.at(-1)];
}

test('Q31 BigInt bounds match exhaustive newcomer outcomes and subset scores', async () => {
  await checkProperty({
    name: 'Q31 exact stratified bounds',
    generate: rng => Array.from({ length: 4 }, () => Array.from({ length: rng.int(0, 3) }, () => {
      const wholePoints = BigInt(rng.int(0, 3));
      return wholePoints * SCORE_SCALE + rng.pick([0n, 1n, 9n]);
    })),
    *shrink(cohorts) {
      for (const [index, cohort] of cohorts.entries()) {
        for (const row of cohort.keys()) {
          yield cohorts.with(index, cohort.toSpliced(row, 1));
        }
      }
    },
    check: cohorts => {
      const [min, max] = computeStratifiedBoundsRat(...cohorts.map(cohort => cohort.map(n => ({ n, d: SCORE_SCALE }))));
      const [expectedMin, expectedMax] = enumeratePossibleQ31Bounds(cohorts);
      assert.equal(compareFractions(min, expectedMin), 0, 'lower bound');
      assert.equal(compareFractions(max, expectedMax), 0, 'upper bound');
    },
  });
});

function payableCents(listCents, couponCents, basisPoints) {
  const numerator = (listCents - couponCents) * 10_000 - listCents * basisPoints;
  return Math.floor((numerator + 5_000) / 10_000);
}

test('coupon price scenarios preserve both $50 FBA tiers when payable cents coincide', async () => {
  const quote = {
    quote_id: 'q-synthetic', quote_status: 'verified', actual_complete_sets: 100,
    redacted_webp_sha256: 'synthetic-image', vision_receipt_sha256: 'synthetic-vision',
    ui_readback: {
      logged_in: true, selected_sku_row_visible: true, settlement_bar_visible: true,
      applied_quantity_confirmed: true, viewport_width_px: 1600,
    },
    vision_inspection: { spec_match_verdict: 'exact_match', component_gaps: [] },
  };
  await checkProperty({
    name: 'observed coupon and FBA fee cliffs',
    generate: rng => ({ basisPoints: rng.int(1, 1700), couponCents: rng.int(0, 90) }),
    shrink: input => [{ ...input, couponCents: 0 }, { ...input, basisPoints: 1 }],
    check: ({ basisPoints, couponCents }) => {
      const comparable = (asin, listCents) => {
        const net = payableCents(listCents, couponCents, basisPoints) / 100;
        return { asin, net_price_usd: net, band_offer: {
          list_price_usd: listCents / 100, ongoing_coupon_pct: basisPoints / 10_000,
          ongoing_coupon_usd: couponCents / 100, net_effective_price_usd: net,
        } };
      };
      const first = comparable('B0SYNTEST1', 4200);
      const last = comparable('B0SYNTEST2', 5600);
      const proof = { demand: { evidence: [] }, pricing: { band: {
        band: { p25_usd: first.net_price_usd, p75_usd: last.net_price_usd }, mainstream_pool: [first, last],
      } } };
      const candidate = { screening: { reference_price_usd: { target_variant_asin: first.asin } } };
      const cliffs = observedScenarioRecipes(proof, [quote], candidate).filter(scenario => scenario.is_fee_cliff_breakpoint);
      const expected = [5000, 5001].map(list => [list / 100, payableCents(list, couponCents, basisPoints) / 100]);
      assert.deepEqual(cliffs.map(scenario => [scenario.cliff_offer?.list_price_usd, scenario.price_usd]), expected);
      for (const [index, cliff] of cliffs.entries()) {
        const fee = lookupFulfillmentFee2027({
          ...cliff.cliff_offer, price_usd: cliff.price_usd,
          pkg: { length_in: 10, width_in: 7, height_in: 3, unit_weight_lb: 1.52 },
        });
        assert.equal(fee.total_usd, [5.9202, 6.51015][index]);
      }
    },
  });
});

test('the Low-Price FBA and Electronics Accessories referral cliffs use their own price bases', () => {
  assert.deepEqual(computeIntraBandFeeCliffOffers2027({ low_usd: 9.98, high_usd: 10.02 }), [
    { price_usd: 9.99 }, { price_usd: 10 },
  ]);
  for (const [low_usd, high_usd] of [[90, 110], [100 + 5e-10, 100.01 - 5e-10]]) {
    assert.deepEqual(computeIntraBandFeeCliffOffers2027({
      low_usd, high_usd, fee_category: 'Electronics Accessories', ongoing_coupon_pct: 0.1,
    }), [
      { list_price_usd: 111.11, price_usd: 100 }, { list_price_usd: 111.12, price_usd: 100.01 },
    ]);
  }
});
