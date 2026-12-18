import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BUSINESS_THRESHOLDS } from '../src/business-thresholds.mjs';
import {
  analyzeMainstreamPriceBand,
  detectKeepaVeteranClearanceOrWar,
  evaluateGate0CategoryBoundary,
  resolveAgeDays,
  searchListingPackage,
  splitSearchPageSubForms,
} from '../src/price-band.mjs';
import { calculateEconomics, ledgerMeetsMarginFloor } from '../src/economics.mjs';
import { buildCanonicalEvergreenScenario2027 } from '../src/evergreen-scenario.mjs';
import { buildVerifiedComparableDemandMetric, comparablePageObservation } from '../src/comparable-demand.mjs';
import { trailing30DayWindow } from '../src/observations.mjs';
import { parseSellerSpriteKeepaPayload, buildKeepaPeerFactsForMarketJudge } from '../src/adapters/keepa.mjs';
import {
  classifySpApiRestrictionReasons,
  extractSpApiFinalistCalibration,
  extractSpApiPeerPackagesFromRawPayloads,
} from '../src/adapters/sp-api.mjs';
import { deriveSelectionPricing, ingestTrialSpecification, mergeKeepaPayloadsIntoPeerListings } from '../src/raw-ingest.mjs';
import { extractNicheAverageStarReference, extractQ31DualSourceKeywordCounts } from '../src/adapters/index.mjs';
import { canonicalizeConnectorToolName, validateProviderCall } from '../src/provider-guards.mjs';
import { parseMarketObservationResult } from '../src/openai/workflow-tasks.mjs';
import { scoreCandidate } from '../src/scoring.mjs';
import { DISCOVERY_CHANNELS, resolveChannelMeta } from '../src/discovery-channels.mjs';
import { openSelectionStore } from '../src/store.mjs';
import {
  REPO_ROOT,
  STAGE4_AS_OF_DATE,
  loadR59Profile,
  loadSyntheticBatch,
  makeDatedKeepaReceipt,
  makeSpApiCatalogItem,
  makeSpApiFeesEstimate,
  makeSteadyPeer,
  runCliMem,
  withTempDir,
  withTempDirAsync,
} from './helpers/test-fixtures.mjs';

const r59Profile = loadR59Profile();
const syntheticFixture = loadSyntheticBatch();

test('a discounted checkout cannot supply an unobserved routine coupon price to raw provenance', () => {
  withTempDir('mixed-spot-offer-', dir => {
    const asin = 'B0SYNPEER1';
    const listing = { asin, price: 60, coupon: '10%', net_price_usd: 30,
      availableDate: '2023-01-01', monthlySales: 100, fulfillment: 'FBA' };
    const history = makeDatedKeepaReceipt({ asin, priceUsd: 52 });
    delete history.keepa_trend.series.couponHistory;
    const day = history.keepa_trend.ts.at(-1);
    const [peer] = analyzeMainstreamPriceBand([{ ...listing, ...history }], { as_of_date: day }).mainstream_pool;
    assert.deepEqual([peer.observed_checkout_net_price_usd, peer.net_price_usd], [30, 52]);

    const files = ['offer.json', 'history.json'];
    writeFileSync(join(dir, files[0]), JSON.stringify(listing));
    writeFileSync(join(dir, files[1]), JSON.stringify(history));
    const candidate = loadSyntheticBatch().candidates[0];
    candidate.screening.reference_price_usd = { value: 46.8, matched_spec: true, target_variant_asin: asin };
    const scenario = candidate.economics.scenarios[0];
    scenario.price_anchor = { value: 46.8, target_variant_asin: asin };
    scenario.cost_ledger.price_usd = 46.8;
    assert.throws(() => ingestTrialSpecification({ profile_revision: 59, as_of_date: day, raw_receipt_files: files,
      candidates: [{ candidate, raw_receipt_files: files }] }, r59Profile, { baseDir: dir }), /Raw ASIN price-binding violation/);
  });
});


test('Gate-0 admits flagship companion accessories in the cell phone root while retaining explicit 3C skips', () => {
  const phoneCategory = { root_category: 'Cell Phones & Accessories' };
  for (const marker of [
    { channel_id: 'flagship_companion_accessories' },
    { target_form_role: 'companion_accessory' },
    { is_companion_accessory: true },
  ]) {
    assert.equal(evaluateGate0CategoryBoundary({ ...phoneCategory, ...marker }).passed, true);
    assert.equal(evaluateGate0CategoryBoundary({ ...phoneCategory, ...marker, is_3c_electronics: true }).passed, false);
  }
  assert.equal(evaluateGate0CategoryBoundary(phoneCategory).passed, false);
});

test('a mixed parent receives proportional sales weight and a review watch stays advisory for pricing', () => {
  const watched = {
    ...makeSteadyPeer({ asin: 'B0SYNWATCH', priceUsd: 49, ageDays: 420 }),
    parent_asin: 'B0SYNPARNT', monthly_units: 103, variations: 4,
    qualitative_judgment: { bucket: 'review_anomaly_watch', include_in_primary_band: true, reason_zh: '规格可比，评论变动待核' },
  };
  const options = { as_of_date: STAGE4_AS_OF_DATE, require_keepa_steady_evidence: true };
  const unwatched = analyzeMainstreamPriceBand([{ ...watched, qualitative_judgment: null }], options);
  assert.equal(unwatched.mainstream_pool[0]?.quantile_weight_units, 26);
  const band = analyzeMainstreamPriceBand([watched], options);
  assert.equal(band.mainstream_pool[0]?.asin, watched.asin);
  assert.equal(band.mainstream_pool[0]?.quantile_weight_units, 26);
  assert.equal(band.mainstream_pool[0]?.ai_qualitative_bucket, 'review_anomaly_watch');
});

test('same-parent colors preserve one dated floor price across age tiers, sales and order', () => {
  // Vary the sales leader and number of low-price siblings at the two age boundaries.
  for (const [ageDays, lowCount, sales] of [[90, 1, 50], [90, 3, 170], [91, 1, 50], [364, 3, 170], [365, 3, 50]]) {
    const peer = (asin, priceUsd, monthlyUnits) => makeSteadyPeer({
      asin, priceUsd, monthlyUnits, ageDays, parent_asin: 'B0SYNPARNT',
    });
    const low = Array.from({ length: lowCount }, (_, i) => peer(`B0SYNSIB0${i}`, 29.98, 120 + i));
    const high = peer('B0SYNPEER1', 29.99, sales);
    const family = [high, ...low];
    const reversed = family.toReversed();
    for (const [rows, history] of [[family, family], [reversed, reversed], [reversed, family]]) {
      const analyze = receipts => deriveSelectionPricing(rows, receipts, STAGE4_AS_OF_DATE).band;
      const band = analyze(history);
      assert.deepEqual(band.mainstream_pool.map(row => row.asin), [high.asin], `age ${ageDays}, sales ${sales}`);
      assert.equal(band.band.p50_usd, 29.99);
      assert.equal(band.keepa_dated_90d_verified, true);
      assert.equal(band.deduplicated_parent_siblings.length, lowCount);
      assert.equal(band.age_tier_counts.veteran_ge_365d, Number(ageDays >= 365));
      assert.equal(band.all_under_90d_blue_ocean, ageDays <= 90);
      const risks = band.observed_out_of_band_peers.filter(row => row.reason_code === 'below_selection_price_floor');
      assert.deepEqual(risks.map(row => row.asin).sort(), low.map(row => row.asin));
      const missing = analyze(low);
      assert.equal(missing.keepa_dated_90d_verified && missing.band.p50_usd >= 29.99, false);
    }
  }
});

test('a new color cannot displace a dated mature sibling even when only the newcomer clears the floor', () => {
  const parent_asin = 'B0SYNPARNT';
  const mature = makeSteadyPeer({ asin: 'B0SYNPEER1', priceUsd: 29.98, ageDays: 365, parent_asin });
  const young = makeSteadyPeer({ asin: 'B0SYNSIB01', priceUsd: 29.99, ageDays: 90, parent_asin, is_best_selling_variant: true });
  for (const rows of [[young, mature], [mature, young]]) {
    for (const receipts of [rows, [mature]]) {
      const { band } = deriveSelectionPricing(rows, receipts, STAGE4_AS_OF_DATE);
      assert.deepEqual(band.mainstream_pool.map(row => row.asin), [mature.asin]);
      assert.equal(band.band.p50_usd, 29.98);
      assert.equal(band.age_tier_counts.veteran_ge_365d, 1);
    }
  }
});

test('a comparable product withheld from pricing stays visible without setting the weighted price', () => {
  const held = { ...makeSteadyPeer({ asin: 'B0SYNHOLD1', priceUsd: 29.99, ageDays: 1208 }), monthly_units: 3392 };
  const priced = { ...makeSteadyPeer({ asin: 'B0SYNOK001', priceUsd: 31.99, ageDays: 631 }), monthly_units: 1112 };
  const judgment = parseMarketObservationResult({
    contract: 'MarketObservationJudge', schema_version: 1, form_id: 'jig', market_summary_zh: '实查与历史价冲突。',
    peer_observations: [{ asin: held.asin, qualitative_judgment: {
      bucket: 'primary_comparable', include_in_primary_band: false, keep_in_observation_bar: true,
      reason_zh: '功能可比，核实前不入主价格带。',
    } }],
  });
  const band = analyzeMainstreamPriceBand([held, priced], { as_of_date: STAGE4_AS_OF_DATE,
    require_keepa_steady_evidence: true, market_observation_result: judgment });
  assert.deepEqual(band.mainstream_pool.map(row => row.asin), [priced.asin]);
  assert.equal(band.band.p50_usd, 31.99);
  assert.equal(band.observed_out_of_band_peers.some(row => row.asin === held.asin), true);
  assert.equal(judgment.peer_observations[0].qualitative_judgment.include_in_primary_band, false);
});

test('a non-clearance growth offer or pure newcomer cohort can anchor mixed listing ages without a steady veteran', () => {
  const veteran = { asin: 'B0SYNVET01', age_days: 500, price_usd: 45, fulfillment: 'FBA', monthly_units: 40 };
  const growth = { ...veteran, asin: 'B0SYNGRWTH', age_days: 150, price_usd: 46 };
  const newcomer = { ...veteran, asin: 'B0SYNBRK01', age_days: 43, price_usd: 52 };
  const options = { as_of_date: STAGE4_AS_OF_DATE, require_keepa_steady_evidence: true };
  const growthBand = analyzeMainstreamPriceBand([veteran, growth, newcomer], options);
  assert.deepEqual(growthBand.mainstream_pool.map(row => row.asin), [growth.asin]);
  assert.equal(growthBand.growth_supplement_used, true);
  const breakoutBand = analyzeMainstreamPriceBand([veteran, { ...growth, keepa_clearance: true }, newcomer], options);
  assert.deepEqual(breakoutBand.mainstream_pool.map(row => row.asin), [newcomer.asin]);
  assert.equal(breakoutBand.all_under_90d_blue_ocean, false);
});

test('a dated terminal drop across the price floor stays in the veteran watch', () => {
  const asin = 'B0SYNCRASH';
  const { keepa_trend } = makeDatedKeepaReceipt({ asin, startDate: '2026-08-30', days: 90,
    prices: [...Array(65).fill(59), ...Array(25).fill(24)] });
  const band = analyzeMainstreamPriceBand([{
    asin, age_days: 500, fulfillment: 'FBA', monthly_units: 120, price_usd: 24, keepa_trend,
  }], { as_of_date: STAGE4_AS_OF_DATE, require_keepa_steady_evidence: true });
  assert.equal(band.mainstream_count, 0);
  assert.equal(band.veteran_clearance_watch[0]?.asin, asin);
  assert.equal(band.veteran_clearance_watch[0]?.observed_price_min_usd, 24);
});

test('Issue #11: steady growth supplements the band only below the registered veteran count', async () => {
  const veterans = [
    makeSteadyPeer({ asin: 'B0SYNVET01', priceUsd: 49.99, ageDays: 420 }),
    makeSteadyPeer({ asin: 'B0SYNVET02', priceUsd: 54.99, ageDays: 510 }),
    makeSteadyPeer({ asin: 'B0SYNVET03', priceUsd: 59.99, ageDays: 600 }),
  ];
  const growth = makeSteadyPeer({ asin: 'B0SYNGRW01', priceUsd: 39.99, ageDays: 180 });
  const options = { as_of_date: STAGE4_AS_OF_DATE };
  function checkBand(analyze, threshold) {
    for (let n = 0; n <= threshold; n++) {
      const peers = veterans.slice(0, n);
      const supplemented = n < threshold;
      const expected = supplemented ? [growth, ...peers] : peers;
      const rows = [...peers, growth];
      for (const input of [rows, rows.toReversed()]) {
        const band = analyze(input, options);
        const mature = band.mature_regular_band;
        assert.equal(band.growth_supplement_used, supplemented);
        assert.deepEqual(band.mainstream_pool.map(row => row.asin).sort(), expected.map(row => row.asin));
        if (!n) continue;
        assert.equal(mature.growth_supplement_used, supplemented);
        assert.equal(mature.min_usd, supplemented ? 39.99 : 49.99);
        assert.equal(mature.max_usd, [49.99, 54.99, 59.99][n - 1]);
        assert.equal(mature.basis, supplemented
          ? 'veteran_ge_365d_plus_steady_growth_91_364d_supplement' : 'veteran_ge_365d_keepa_steady');
        if (!supplemented) {
          const held = band.observed_out_of_band_peers.find(p => p.asin === growth.asin);
          assert.equal(held?.reason_code, 'growth_stage_held_veterans_sufficient');
        }
      }
    }
  }

  assert.equal(BUSINESS_THRESHOLDS.min_veterans_before_growth_supplement, 2);
  checkBand(analyzeMainstreamPriceBand, 2);
  const stringOption = analyzeMainstreamPriceBand([...veterans.slice(0, 2), growth], { ...options, spiral_max_age_days: '90' });
  assert.match(stringOption.observed_out_of_band_peers.find(p => p.asin === growth.asin)?.reason_zh ?? '', /91–364 天/);
  assert.throws(() => analyzeMainstreamPriceBand([veterans[0], growth], { ...options, profile_revision: 58 }), /profile_revision 58.*retired/i);

  // Change only the isolated registry to catch a hard-coded "2" in the calculation.
  await withTempDirAsync('issue11-veteran-threshold-', async dir => {
    const tmpSrc = join(dir, 'src');
    for (const name of ['rates', 'utils', 'adapters', 'business-thresholds.mjs',
      'fba-calculator.mjs', 'price-band.mjs', 'observations.mjs']) {
      cpSync(join(REPO_ROOT, 'src', name), join(tmpSrc, name), { recursive: true });
    }
    const thresholdsPath = join(tmpSrc, 'business-thresholds.mjs');
    const orig = readFileSync(thresholdsPath, 'utf8');
    const mutated = orig.replace(
      /(min_veterans_before_growth_supplement:\s*\{\s*value:\s*)2(\s*,)/,
      '$13$2',
    );
    assert.notEqual(mutated, orig, 'Expected min_veterans_before_growth_supplement value: 2 in src/business-thresholds.mjs');
    writeFileSync(thresholdsPath, mutated, 'utf8');

    const isoThresholds = await import(pathToFileURL(thresholdsPath).href);
    const isoPriceBand = await import(pathToFileURL(join(tmpSrc, 'price-band.mjs')).href);
    assert.equal(isoThresholds.BUSINESS_THRESHOLDS.min_veterans_before_growth_supplement, 3);
    checkBand(isoPriceBand.analyzeMainstreamPriceBand, 3);
  });
});

test('Issue #33 (4B Keepa): locks >=365d veteran floor, blocks undated/sparse/sub-90d/AI-only Keepa bypasses, and aligns inline vs raw merge', () => {
  const datedVet = makeSteadyPeer({ asin: 'B0SYN4BV01', priceUsd: 49.99, ageDays: 400 });

  assert.throws(
    () => analyzeMainstreamPriceBand([datedVet], { as_of_date: STAGE4_AS_OF_DATE, veteran_min_age_days: 90 }),
    /veteran_min_age_days.*365/i,
  );
  assert.throws(
    () => analyzeMainstreamPriceBand([datedVet], { as_of_date: STAGE4_AS_OF_DATE, veteran_min_age_days: 364 }),
    /veteran_min_age_days.*365/i,
  );

  const undatedTrailingPeer = {
    asin: 'B0SYN4BU01', parent_asin: 'P0SYN4BU01', title: 'Solid Wood Desktop Paint Rack',
    fulfillment_channel: 'FBA', price_usd: 41.20, monthly_units: 200, age_days: 500,
    keepa_90d_steady: true, keepa_90d_median_usd: 58.40, historical_regular_price_usd: 58.40,
    ai_qualitative_bucket: 'primary_comparable',
    keepa_trend: { series: { price: [...Array(96).fill(58.40), 41.20, 41.20, 41.20, 41.20, 41.20] } },
  };
  const undatedBand = analyzeMainstreamPriceBand([undatedTrailingPeer], { as_of_date: STAGE4_AS_OF_DATE });
  assert.equal(undatedBand.mature_regular_band, null);
  assert.equal(undatedBand.mainstream_count, 0);
  const obsUndated = undatedBand.observed_out_of_band_peers.find(p => p.asin === 'B0SYN4BU01');
  assert.equal(obsUndated?.reason_code, 'undated_keepa_cannot_enter_mature_band');
  assert.equal(obsUndated?.net_price_usd, 41.20);

  const topUndatedBand = analyzeMainstreamPriceBand([{
    asin: 'B0SYN4BU03', title: 'Solid Wood Desktop Paint Rack', fulfillment_channel: 'FBA',
    price_usd: 57.00, monthly_units: 140, age_days: 430, has_timestamps: false, historical_regular_price_usd: 57.00,
  }], { as_of_date: STAGE4_AS_OF_DATE });
  assert.equal(topUndatedBand.mature_regular_band, null);
  assert.notEqual(topUndatedBand.regular_band_reference?.basis, 'observed_historical_regular_prices');

  const aiOnlyBand = analyzeMainstreamPriceBand([{
    asin: 'B0SYN4BAI1', title: 'Solid Wood Desktop Paint Rack', fulfillment_channel: 'FBA',
    price_usd: 44.00, monthly_units: 120, age_days: 400, ai_qualitative_bucket: 'primary_comparable',
  }], { as_of_date: STAGE4_AS_OF_DATE });
  assert.equal(aiOnlyBand.mature_regular_band, null);

  const sparseReceipt = makeDatedKeepaReceipt({
    asin: 'B0SYN4BSP0', startDate: '2026-08-30', days: 90,
    prices: [...Array(88).fill(null), 44.00, 44.00],
  });
  const parsedSparse = parseSellerSpriteKeepaPayload(sparseReceipt, { as_of_date: STAGE4_AS_OF_DATE });
  assert.equal(parsedSparse.keepa_90d_steady, false);
  assert.equal(parsedSparse.window_90d.calendar_span_days, 2);
  const sparseBand = analyzeMainstreamPriceBand([{
    asin: 'B0SYN4BSP0', title: 'Solid Wood Desktop Paint Rack', fulfillment_channel: 'FBA',
    price_usd: 44.00, monthly_units: 140, age_days: 440, keepa_trend: sparseReceipt.keepa_trend,
  }], { as_of_date: STAGE4_AS_OF_DATE });
  assert.equal(sparseBand.mature_regular_band, null);
  assert.equal(sparseBand.observed_out_of_band_peers.find(p => p.asin === 'B0SYN4BSP0')?.reason_code, 'keepa_window_under_90d_cannot_enter_mature_band');

  const sub90dReceipt = makeDatedKeepaReceipt({ asin: 'B0SYN4BS60', startDate: '2026-09-28', days: 60, priceUsd: 46.50 });
  const sub90Band = analyzeMainstreamPriceBand([{
    asin: 'B0SYN4BS60', title: 'Solid Wood Desktop Paint Rack', fulfillment_channel: 'FBA',
    price_usd: 46.50, monthly_units: 180, age_days: 450, ai_qualitative_bucket: 'primary_comparable',
    keepa_90d_steady: true, keepa_trend: sub90dReceipt.keepa_trend,
  }], { as_of_date: STAGE4_AS_OF_DATE });
  assert.equal(sub90Band.mature_regular_band, null);
  assert.equal(sub90Band.observed_out_of_band_peers.find(p => p.asin === 'B0SYN4BS60')?.reason_code, 'keepa_window_under_90d_cannot_enter_mature_band');

  const mergedUndated = mergeKeepaPayloadsIntoPeerListings(
    [{ asin: 'B0SYN4BU02', price_usd: 44.10, age_days: 420, fulfillment_channel: 'FBA', monthly_units: 150, keepa_90d_steady: true, keepa_90d_median_usd: 62.50 }],
    [{ asin: 'B0SYN4BU02', series: { price: [...Array(92).fill(62.50), 44.10, 44.10, 44.10, 44.10] } }],
    { as_of_date: STAGE4_AS_OF_DATE },
  );
  assert.equal(mergedUndated[0].keepa_has_timestamps, false);
  assert.equal(mergedUndated[0].keepa_90d_steady, false);
  assert.equal(mergedUndated[0].keepa_90d_median_usd, undefined);
  assert.equal(mergedUndated[0].undated_sample_median_usd, 62.50);
  assert.equal(analyzeMainstreamPriceBand(mergedUndated, { as_of_date: STAGE4_AS_OF_DATE }).mature_regular_band, null);

  const fresh44Receipt = makeDatedKeepaReceipt({ asin: 'B0SYN4BOV1', startDate: '2026-08-30', days: 90, priceUsd: 44.00 });
  const mergedFresh = mergeKeepaPayloadsIntoPeerListings(
    [{ asin: 'B0SYN4BOV1', price_usd: 44.00, age_days: 420, fulfillment_channel: 'FBA', monthly_units: 160, keepa_package_only: true, keepa_90d_median_usd: 80.00 }],
    [fresh44Receipt],
    { as_of_date: STAGE4_AS_OF_DATE },
  );
  assert.equal(mergedFresh[0].keepa_package_only, undefined);
  assert.equal(mergedFresh[0].keepa_90d_median_usd, 44.00);
  assert.equal(analyzeMainstreamPriceBand(mergedFresh, { as_of_date: STAGE4_AS_OF_DATE }).mature_regular_band.p50_usd, 44.00);

  const valid90d = makeDatedKeepaReceipt({ asin: 'B0SYN4BV90', startDate: '2026-08-30', days: 90, priceUsd: 49.99 });
  const valid90dVet = {
    asin: 'B0SYN4BV90', parent_asin: 'P0SYN4BV90', title: 'Solid Wood Desktop Paint Rack',
    fulfillment_channel: 'FBA', price_usd: 49.99, monthly_units: 200, age_days: 365,
    ts: valid90d.keepa_trend.ts, series: valid90d.keepa_trend.series,
  };
  const peer364d = {
    asin: 'B0SYN4BG36', parent_asin: 'P0SYN4BG36', title: 'Solid Wood Desktop Paint Rack',
    fulfillment_channel: 'FBA', price_usd: 42.99, monthly_units: 200, age_days: 364,
    keepa_trend: makeDatedKeepaReceipt({ asin: 'B0SYN4BG36', startDate: '2026-08-30', days: 90, priceUsd: 42.99 }).keepa_trend,
  };
  const validBand = analyzeMainstreamPriceBand([valid90dVet, peer364d], { as_of_date: STAGE4_AS_OF_DATE });
  assert.equal(validBand.age_tier_counts.veteran_ge_365d, 1);
  assert.equal(validBand.age_tier_counts.growth_91_364d_steady, 1);
  assert.equal(validBand.mature_regular_band.min_usd, 42.99);
  assert.equal(validBand.mature_regular_band.max_usd, 49.99);
});

test('search packages pair SellerSprite and Keepa measurements and discard price-only and placeholder boxes', () => {
  const dims = { length_in: 10, width_in: 6, height_in: 2 };
  const complete = { ...dims, unit_weight_lb: 2 };
  assert.deepEqual(searchListingPackage({
    pkgDimensions: '10 x 6 x 2 in', package_snapshot: { unit_weight_lb: 2 },
  }), complete);
  assert.deepEqual(searchListingPackage({ pkgWeight: '32 oz', package_snapshot: dims }), complete);
  for (const row of [
    { pkgDimensions: '0.45 x 0.40 x 0.40 in' },
    { pkgDimensions: '1.15 x 1.15 x 1.15 cm' },
    { pkgDimensions: '2 x 1 x 1 in', item_dimensions: '25 x 15 x 5 cm' },
    { pkgDimensions: '11 x 1 x 1 in', item_dimensions: '10 x 8 x 5 in' },
    { pkg: complete, price_reference_only: true },
    { pkg: complete, flexible_comparable_pricing: true },
  ]) assert.equal(searchListingPackage({ ...row, pkgWeight: '2 lb' }), null);
  assert.equal(searchListingPackage({ pkgDimensions: '10 x 6 x 0.25 in' }).height_in, 0.25);
  assert.deepEqual(searchListingPackage({ pkg: complete, item_dimensions: '2 x 10 x 6 in' }), complete);
  // The product rounds to 10 in. A measured 9.99 in carton is not evidence of a placeholder.
  assert.equal(searchListingPackage({
    pkgDimensions: '9.99 x 6 x 2 in', item_dimensions: '10 x 6 x 2 in',
  })?.length_in, 9.99);
  assert.deepEqual(searchListingPackage(
    { asin: 'MATCH', pkg: dims }, { asin: 'OTHER', unit_weight_lb: 3 },
  ), dims);
});

test('a complete single-item catalog package accepts absent or zero counts, never a mismatched multipack', () => {
  const item = makeSpApiCatalogItem({ asin: 'B0SYNPKG01' });
  const calibrate = (outer, inner, expectedInner, raw = item) => extractSpApiFinalistCalibration({
    expected_package_quantity: 1,
    expected_number_of_items: expectedInner,
    catalogItemRaw: {
      ...raw,
      attributes: {
        item_package_quantity: [{ value: outer }],
        number_of_items: [{ value: inner }],
      },
    },
  });
  for (const inner of [0, 1, null]) {
    for (const expected of [null, 1]) {
      const result = calibrate(null, inner, expected);
      assert.equal(result.package_calibration_status, 'verified');
      assert.equal(result.official_pkg.package_quantity, 1);
    }
  }
  for (const [outer, inner] of [[2, 1], [null, 4], [1, 4]]) {
    assert.equal(calibrate(outer, inner).package_calibration_status, 'saleable_unit_mismatch');
  }
  assert.equal(calibrate(null, 4, 4).package_calibration_status, 'verified');
  assert.equal(calibrate(null, 0, 4).official_pkg, null);
  assert.equal(calibrate(1, 0, 4).package_calibration_status, 'unverified_package_quantity');
  const partial = structuredClone(item);
  delete partial.dimensions[0].package.weight;
  assert.equal(calibrate(null, 0, 1, partial).package_calibration_status, 'incomplete_package_dimensions');
});

test('Issue #33 (4B SP-API): CatalogItems shapes/units/marketplace/qty parity, fee completeness, archived summary receipt, recall scope, and PriceToEstimateFees isolation', () => {
  const caItem = makeSpApiCatalogItem({ asin: 'B0SYN4BSP1', marketplaceId: 'A2EUQ1WTGCTBG2', weight: 9.9 });
  const usItem = makeSpApiCatalogItem({
    asin: 'B0SYN4BSP1', length: 1450, width: 950, height: 325, weight: 275,
    dimUnit: 'hundredths-inches', weightUnit: 'hundredths-pounds', packageQuantity: 4,
  });
  const wrappedCatalog = { payload: { data: { items: [caItem, usItem] } } };
  const feesRaw = makeSpApiFeesEstimate({ asin: 'B0SYN4BSP1', priceUsd: 59.99, referralUsd: 9.00, fbaUsd: 8.15 });
  const brandGateRest = {
    asin: 'B0SYN4BSP1',
    restrictions: [{ marketplaceId: 'ATVPDKIKX0DER', conditionType: 'new_new', reasons: [{ message: 'You need approval to list in this brand.' }] }],
  };

  const fullCal = extractSpApiFinalistCalibration({
    asin: 'B0SYN4BSP1', price_usd: 59.99, expected_package_quantity: 4,
    catalogItemRaw: wrappedCatalog, feesEstimateRaw: feesRaw, restrictionsRaw: brandGateRest,
  });
  assert.equal(fullCal.package_calibration_status, 'verified');
  assert.equal(fullCal.finalist_calibration_complete, true);
  assert.deepEqual(fullCal.missing_components, []);
  assert.equal(fullCal.official_pkg.length_in, 14.5);
  assert.equal(fullCal.official_pkg.unit_weight_lb, 2.75);
  assert.equal(fullCal.official_pkg.package_quantity, 4);
  assert.equal(fullCal.restrictions.restriction_scope, 'competitor_brand_only');

  assert.equal(extractSpApiPeerPackagesFromRawPayloads([wrappedCatalog], { expected_package_quantity: 4 }).length, 1);
  assert.equal(extractSpApiPeerPackagesFromRawPayloads([wrappedCatalog], { expected_package_quantity: 1 }).length, 0);

  const noQtyCat = makeSpApiCatalogItem({ asin: 'B0SYN4BSP1' });
  delete noQtyCat.attributes;
  const unverifiedQtyCal = extractSpApiFinalistCalibration({
    asin: 'B0SYN4BSP1', price_usd: 59.99, expected_package_quantity: 4,
    catalogItemRaw: noQtyCat, feesEstimateRaw: feesRaw, restrictionsRaw: brandGateRest,
  });
  assert.equal(unverifiedQtyCal.package_calibration_status, 'unverified_package_quantity');
  assert.equal(unverifiedQtyCal.finalist_calibration_complete, false);

  const missListCal = extractSpApiFinalistCalibration({
    asin: 'B0SYN4BSP1',
    catalogItemRaw: { items: [makeSpApiCatalogItem({ asin: 'B0SYNOTHER' })] },
  });
  assert.equal(missListCal.package_calibration_status, 'asin_not_found_in_catalog_items');

  const ukOnlyCal = extractSpApiFinalistCalibration({
    asin: 'B0SYN4BSP1', marketplace_id: 'ATVPDKIKX0DER',
    catalogItemRaw: makeSpApiCatalogItem({ asin: 'B0SYN4BSP1', marketplaceId: 'A1F83G8C2ARO7P' }),
  });
  assert.equal(ukOnlyCal.package_calibration_status, 'marketplace_mismatch');
  assert.equal(ukOnlyCal.official_pkg, null);

  const totalOnlyFeesCal = extractSpApiFinalistCalibration({
    asin: 'B0SYN4BSP1', price_usd: 59.99, catalogItemRaw: usItem,
    feesEstimateRaw: {
      FeesEstimateResult: {
        Status: 'Success',
        FeesEstimateIdentifier: {
          MarketplaceId: 'ATVPDKIKX0DER', IdType: 'ASIN', IdValue: 'B0SYN4BSP1', IsAmazonFulfilled: true,
          PriceToEstimateFees: { ListingPrice: { CurrencyCode: 'USD', Amount: 59.99 } },
        },
        FeesEstimate: { TotalFeesEstimate: { CurrencyCode: 'USD', Amount: 17.15 }, FeeDetailList: [] },
      },
    },
    restrictionsRaw: brandGateRest,
  });
  assert.equal(totalOnlyFeesCal.fee_calibration_status, 'incomplete_fee_details');
  assert.equal(totalOnlyFeesCal.fee_calibration.total_fees_estimate_usd, 17.15);
  assert.equal(totalOnlyFeesCal.finalist_calibration_complete, false);
  assert.ok(totalOnlyFeesCal.missing_components.includes('product_fees_estimate'));

  const recallRest = classifySpApiRestrictionReasons([
    { reasonCode: 'NOT_ELIGIBLE', message: 'Safety recall: this item is not permitted for sale due to manufacturer recall.' },
  ]);
  assert.equal(recallRest.has_single_asin_recall_note, true);
  assert.equal(recallRest.restriction_scope, 'single_asin_recall_scope_check');
  assert.equal(recallRest.hard_category_ban, false);

  const genericNotEligible = classifySpApiRestrictionReasons([
    { reasonCode: 'NOT_ELIGIBLE', message: 'Seller account is not eligible to list this ASIN.' },
  ]);
  assert.equal(genericNotEligible.restriction_scope, 'category_or_product_approval');
  assert.equal(genericNotEligible.hard_category_ban, false);

  const unmatchedRestCal = extractSpApiFinalistCalibration({
    asin: 'B0SYN4BSP1',
    restrictionsRaw: {
      listings_restrictions: [
        { asin: 'B0SYNOTHER', reasons: [{ reasonCode: 'NOT_ELIGIBLE', message: 'You need approval to list this product.' }] },
      ],
    },
  });
  assert.equal(unmatchedRestCal.restrictions, null);
  assert.equal(unmatchedRestCal.restrictions_status, 'asin_not_found_in_listings_restrictions');
  assert.ok(unmatchedRestCal.missing_components.includes('listings_restrictions'));
  assert.equal(unmatchedRestCal.finalist_calibration_complete, false);

  withTempDir('issue33-sp-api-', dir => {
    const baseCand = structuredClone(syntheticFixture.candidates[0]);
    baseCand.id = 'cand-issue33-sp';
    baseCand.screening.reference_price_usd.target_variant_asin = 'B0SYN4BSP1';
    baseCand.screening.reference_price_usd.value = 40;
    baseCand.economics.scenarios[0].price_anchor = {
      ...baseCand.economics.scenarios[0].price_anchor,
      target_variant_asin: 'B0SYN4BSP1', value: 40,
    };
    baseCand.economics.scenarios[0].cost_ledger.fee_context = {
      ...baseCand.economics.scenarios[0].cost_ledger.fee_context,
      sales: { from: '2027-02-01', through: '2027-10-14' },
      storage: { from: '2027-02-01', through: '2027-09-30' },
      inbound: { from: '2027-01-15', through: '2027-10-14' },
    };

    const ssMarketFile = '01-ss-market.json';
    const spArchivedSummaryFile = '02-sp-archived-fees-restrictions.json';
    const spCatArrayFile = '03-sp-catalog-array.json';
    const spCatCaFile = '02b-sp-catalog-ca.json';
    writeFileSync(join(dir, ssMarketFile), JSON.stringify({ code: 'OK', items: [{ asin: 'B0SYN4BSP1', price: 40 }] }));
    writeFileSync(join(dir, spArchivedSummaryFile), JSON.stringify({
      marketplace_id: 'ATVPDKIKX0DER',
      fees_estimates: [{ reference_asin: 'B0SYN4BSP1', price_usd: 40, referral_fee_usd: 6.0, fba_pick_and_pack_usd: 6.5, total_fees_usd: 12.5 }],
      listings_restrictions: [{ asin: 'B0SYN4BSP1', reasons: [{ reasonCode: 'NOT_ELIGIBLE', message: 'You need approval to list in this brand.' }] }],
    }));
    writeFileSync(join(dir, spCatCaFile), JSON.stringify(caItem));
    writeFileSync(join(dir, spCatArrayFile), JSON.stringify({ payload: [usItem] }));

    const missingCatRes = ingestTrialSpecification({
      profile_revision: 59,
      raw_receipt_files: [ssMarketFile, spArchivedSummaryFile],
      candidates: [{ candidate: structuredClone(baseCand), raw_receipt_files: [ssMarketFile, spArchivedSummaryFile] }],
    }, r59Profile, { baseDir: dir });
    const missingCand = missingCatRes.batch.candidates[0];
    assert.equal(missingCand.sp_api_calibration.package_calibration_status, 'missing_catalog_items');
    assert.equal(missingCand.sp_api_calibration.fee_calibration_status, 'verified');
    assert.ok((missingCand.review_notes ?? []).some(n => /CatalogItems|官方包装尺寸/.test(String(n))));

    const fullIngestRes = ingestTrialSpecification({
      profile_revision: 59,
      raw_receipt_files: [ssMarketFile, spArchivedSummaryFile, spCatCaFile, spCatArrayFile],
      candidates: [{ candidate: structuredClone(baseCand), raw_receipt_files: [ssMarketFile, spArchivedSummaryFile, spCatCaFile, spCatArrayFile] }],
    }, r59Profile, { baseDir: dir });
    const fullCand = fullIngestRes.batch.candidates[0];
    assert.equal(fullCand.sp_api_calibration.package_calibration_status, 'verified');
    assert.equal(fullCand.sp_api_calibration.official_pkg.unit_weight_lb, 2.75);
    assert.equal(fullCand.economics.scenarios[0].cost_ledger.pkg.unit_weight_lb, 2.75);

    assert.throws(
      () => ingestTrialSpecification({
        profile_revision: 59,
        raw_receipt_files: [spArchivedSummaryFile, spCatArrayFile],
        candidates: [{ candidate: structuredClone(baseCand), raw_receipt_files: [spArchivedSummaryFile, spCatArrayFile] }],
      }, r59Profile, { baseDir: dir }),
      /price-binding|provenance/i,
    );
  });
});

test('dated veteran pricing rejects bare legacy booleans and retains factual deltas for routine price changes', () => {
  const noKeepaBand = analyzeMainstreamPriceBand([
    { asin: 'B0SYNNOK01', parent_asin: 'P0SYNNOK01', title: 'Desk Tray A', fulfillment: 'FBA', price_usd: 49.00, monthly_units: 120, age_days: 400 },
    { asin: 'B0SYNNOK02', parent_asin: 'P0SYNNOK02', title: 'Desk Tray B', fulfillment: 'FBA', price_usd: 52.00, monthly_units: 110, age_days: 450 },
  ], { as_of_date: STAGE4_AS_OF_DATE });
  assert.equal(noKeepaBand.keepa_dated_90d_verified, false);
  assert.equal(noKeepaBand.keepa_steady_provenance, 'missing');
  assert.notEqual(noKeepaBand.mature_regular_band?.basis, 'veteran_ge_365d_keepa_steady');
  assert.equal(noKeepaBand.mature_regular_band?.keepa_dated_90d_verified, false);

  const bareLegacyPeers = [
    { asin: 'B0SYNLEG01', parent_asin: 'P0SYNLEG01', title: 'Desk Tray A', fulfillment: 'FBA', price_usd: 49.00, monthly_units: 120, age_days: 400, keepa_90d_steady: true },
    { asin: 'B0SYNLEG02', parent_asin: 'P0SYNLEG02', title: 'Desk Tray B', fulfillment: 'FBA', price_usd: 51.00, monthly_units: 110, age_days: 420, keepa_price_steady: true },
  ];
  const exploratoryLegacy = analyzeMainstreamPriceBand(bareLegacyPeers, { as_of_date: STAGE4_AS_OF_DATE });
  assert.equal(exploratoryLegacy.keepa_dated_90d_verified, false);
  assert.equal(exploratoryLegacy.keepa_steady_provenance, 'legacy_boolean_unverified');
  assert.notEqual(exploratoryLegacy.mature_regular_band?.basis, 'veteran_ge_365d_keepa_steady');
  assert.equal(exploratoryLegacy.mature_regular_band?.keepa_dated_90d_verified, false);

  const strictLegacy = analyzeMainstreamPriceBand(bareLegacyPeers, { as_of_date: STAGE4_AS_OF_DATE, require_keepa_steady_evidence: true });
  assert.equal(strictLegacy.mature_regular_band, null);
  assert.equal(strictLegacy.mainstream_count, 0);
  assert.equal(strictLegacy.keepa_dated_90d_verified, false);
  assert.ok(strictLegacy.spiral_watch.every(w => w.watch_reasons.includes('legacy_keepa_steady_boolean_without_dated_curve')));

  const dated1 = makeSteadyPeer({ asin: 'B0SYNDAT01', priceUsd: 49.00, ageDays: 420 });
  const dated2 = makeSteadyPeer({ asin: 'B0SYNDAT02', priceUsd: 53.00, ageDays: 480 });
  const verifiedBand = analyzeMainstreamPriceBand([dated1, dated2], { as_of_date: STAGE4_AS_OF_DATE, require_keepa_steady_evidence: true });
  assert.equal(verifiedBand.keepa_dated_90d_verified, true);
  assert.equal(verifiedBand.keepa_steady_provenance, 'dated_90d_keepa');
  assert.equal(verifiedBand.mature_regular_band?.basis, 'veteran_ge_365d_keepa_steady');
  assert.equal(verifiedBand.mature_regular_band?.keepa_dated_90d_verified, true);

  const tinyShiftReceipt = makeDatedKeepaReceipt({
    asin: 'B0SYNTINY1', startDate: '2026-08-30', days: 90,
    prices: [...Array(45).fill(49.00), ...Array(45).fill(48.99)],
  });
  const parsedTinyShift = parseSellerSpriteKeepaPayload(tinyShiftReceipt, { as_of_date: STAGE4_AS_OF_DATE });
  assert.equal(parsedTinyShift.keepa_90d_steady, true);
  assert.equal(parsedTinyShift.window_90d.observed_price_min_usd, 48.99);
  assert.equal(parsedTinyShift.window_90d.observed_price_max_usd, 49.00);
  assert.equal(parsedTinyShift.window_90d.observed_date_start, '2026-08-30');
  assert.equal(parsedTinyShift.window_90d.observed_date_end, '2026-11-27');
  assert.equal(parsedTinyShift.window_90d.delta_usd, 0.01);

  const factsTiny = buildKeepaPeerFactsForMarketJudge(parsedTinyShift);
  assert.deepEqual(factsTiny.window_90d_price_delta, [{ date: '2026-10-14', from: 49, to: 48.99 }]);

  const tinyShiftBand = analyzeMainstreamPriceBand([{
    asin: 'B0SYNTINY1', parent_asin: 'P0SYNTINY1', title: 'Desk Tray Tiny Shift',
    fulfillment: 'FBA', price_usd: 48.99, monthly_units: 140, age_days: 420,
    keepa_trend: tinyShiftReceipt.keepa_trend,
  }], { as_of_date: STAGE4_AS_OF_DATE, require_keepa_steady_evidence: true });
  assert.equal(tinyShiftBand.mature_regular_band.p50_usd, 49);
  const row = tinyShiftBand.mainstream_pool.find(peer => peer.asin === 'B0SYNTINY1');
  assert.equal(row.observed_price_min_usd, 48.99);
  assert.equal(row.observed_price_max_usd, 49.00);
  assert.equal(row.observed_date_start, '2026-08-30');
  assert.equal(row.observed_date_end, '2026-11-27');
  assert.equal(row.delta_usd, 0.01);
});

test('Batch A1 Req 2c, 2d & 2e: honest zombie-filtered older peer banner, conditional post-coupon newcomer label, and non-blocking single-parent anchor warning', () => {
  const zombieMixed = analyzeMainstreamPriceBand([
    { asin: 'B0SYNNEW30', parent_asin: 'P0SYNNEW30', title: 'Desk Tray New', fulfillment: 'FBA', price_usd: 49.00, monthly_units: 80, age_days: 30 },
    { asin: 'B0SYNZMB60', parent_asin: 'P0SYNZMB60', title: 'Desk Tray Zombie', fulfillment: 'FBA', price_usd: 55.00, monthly_units: 9, age_days: 600 },
  ], { as_of_date: STAGE4_AS_OF_DATE });
  assert.equal(zombieMixed.all_under_90d_blue_ocean, false);
  assert.equal(zombieMixed.mature_regular_band?.all_under_90d_blue_ocean, false);
  assert.doesNotMatch(zombieMixed.top_amber_banner_zh ?? '', /全员 90 天内新品蓝海/);
  assert.ok(Array.isArray(zombieMixed.excluded_older_peers) && zombieMixed.excluded_older_peers.length === 1);
  assert.equal(zombieMixed.excluded_older_peers[0].asin, 'B0SYNZMB60');
  assert.equal(zombieMixed.excluded_older_peers[0].reason_code, 'excluded_low_sales_zombie');
  assert.match(zombieMixed.top_amber_banner_zh ?? '', /B0SYNZMB60|僵尸|过滤/);

  const heavyNewcomerOnly = analyzeMainstreamPriceBand([
    { asin: 'B0SYNHVC01', parent_asin: 'P0SYNHVC01', title: 'Desk Tray Heavy Coupon', fulfillment: 'FBA', price_usd: 50.00, coupon: '30%', monthly_units: 70, age_days: 65 },
  ], { as_of_date: STAGE4_AS_OF_DATE });
  assert.equal(heavyNewcomerOnly.mature_regular_band?.p50_usd, 35.00);
  assert.doesNotMatch(heavyNewcomerOnly.mature_regular_band?.basis ?? '', /ex_heavy_coupon/);
  assert.equal(heavyNewcomerOnly.mature_regular_band?.conditional_post_coupon_observation, true);
  assert.equal(heavyNewcomerOnly.mature_regular_band?.heavy_coupon_excluded, false);
  assert.match(heavyNewcomerOnly.mature_regular_band?.label_zh ?? '', /有条件券后观察|未剔除/);

  const singleParentBand = analyzeMainstreamPriceBand([
    makeSteadyPeer({ asin: 'B0SYNSNG01', parent_asin: 'P0SYNSNG01', priceUsd: 49.99, ageDays: 420 }),
  ], { as_of_date: STAGE4_AS_OF_DATE, require_keepa_steady_evidence: true });
  assert.equal(singleParentBand.mature_regular_band?.single_parent_anchor_warning, true);
  assert.equal(singleParentBand.guardrail.single_parent_anchor_warning, true);
  assert.equal(singleParentBand.guardrail.advisory_only, true);
  assert.equal(singleParentBand.guardrail.never_triggers_elimination, true);
  assert.equal(singleParentBand.guardrail.low_peer_blocks_gate1a, false);
  assert.match(singleParentBand.mature_regular_band?.single_parent_anchor_note_zh ?? '', /单父体/);

  const highOutlierBand = analyzeMainstreamPriceBand([
    makeSteadyPeer({ asin: 'B0SYNMP001', parent_asin: 'P0SYNMP001', priceUsd: 38.00, ageDays: 420 }),
    makeSteadyPeer({ asin: 'B0SYNMP002', parent_asin: 'P0SYNMP002', priceUsd: 40.00, ageDays: 450 }),
    makeSteadyPeer({ asin: 'B0SYNMP003', parent_asin: 'P0SYNMP003', priceUsd: 59.99, ageDays: 500 }),
  ], { as_of_date: STAGE4_AS_OF_DATE, require_keepa_steady_evidence: true });
  assert.equal(highOutlierBand.mature_regular_band?.single_parent_anchor_warning, false);
  assert.equal(highOutlierBand.mature_regular_band?.high_price_single_parent_anchor_warning, true);
  assert.equal(highOutlierBand.mature_regular_band?.high_price_single_parent_anchor?.parent_asin, 'P0SYNMP003');
  assert.equal(highOutlierBand.mature_regular_band?.high_price_single_parent_anchor?.max_price_usd, 59.99);
  assert.equal(highOutlierBand.mature_regular_band?.high_price_single_parent_anchor?.remaining_max_price_usd, 40.00);
  assert.equal(highOutlierBand.guardrail.advisory_only, true);
});

const childAgeLimit = BUSINESS_THRESHOLDS.children_statutory_max_age_years;
const gate0AgeExamples = [
  {
    candidate_id: 'B0FGPGF9FF',
    title: 'Fits Petite Grand & Baby/ Medium/Parlor Grand Pianos (S-FOR Baby Grand Pianos)',
    category_path: 'Musical Instruments > Instrument Accessories > Keyboard Accessories',
    price_usd: 59.99,
  },
  {
    candidate_id: 'B0H2M71RLJ',
    title: 'TCG Playmat Tube & Hanging Organizer Holder for MTG Commander Mats',
    category_path: 'Baby Products > Nursery > Furniture > Toy Chests & Organizers',
    price_usd: 34.99,
  },
  { title: 'Wooden Kitchen Helper Stool' },
  { title: 'Baby Grand Piano Toy for Toddlers Ages 1-3 with Lights', root_category: 'Toys & Games' },
  { title: 'Floating Wood Nursery Shelf for Bedding Storage' },
  { title: 'Waterproof Diaper Bag Backpack for Parents', root_category: 'Baby Products' },
  { title: 'Diaper Bag for 0-2 years old supplies' },
  { title: 'Baby Monitor Crib Mount for Parents' },
  { title: 'Baby Blue Anodized Aluminum Router Jig - Keep away from kids, NOT for children' },
  { title: '5/8 Inch Baby Pin Studio Grip Wall Plate for Lighting Stand', root_category: 'Camera & Photo' },
  { title: 'Nursery Plant Pots 50 Pack 4 Inch Plastic Seedling Containers', root_category: 'Patio, Lawn & Garden' },
  { title: 'Dog Booster Car Seat for Medium Pets with Safety Tether', root_category: 'Pet Supplies' },
];

test('Gate-0 #28: titles and category paths alone establish neither child exclusion nor adult exemption', () => {
  for (const input of gate0AgeExamples) {
    const result = evaluateGate0CategoryBoundary(input);
    assert.equal(result.hard_exclusion, false, input.title);
    assert.equal(result.passed, true, input.title);
    assert.equal(result.adult_exemption_applied, false, input.title);
  }
  for (const [fields, exempt] of [
    [{ max_target_age_years: childAgeLimit + 1 }, false],
    [{ min_age_years: childAgeLimit + 1 }, true],
    [{ age_group: 'adult' }, true],
    [{ is_childrens_product: false, cpc_required: false }, true],
  ]) {
    const result = evaluateGate0CategoryBoundary({ title: 'Baby Grand Piano Cover', ...fields });
    assert.equal(result.passed, true, JSON.stringify(fields));
    assert.equal(result.adult_exemption_applied, exempt, JSON.stringify(fields));
  }
  assert.equal(evaluateGate0CategoryBoundary(
    { label: 'Adjustable nursery shelving for storing linens', buyer_task: 'Store bedding on a wall shelf' },
    { profile_revision: 59 },
  ).verdict, 'allowed');
  assert.equal(evaluateGate0CategoryBoundary({ title: 'Nursery Shelving Unit for Closet Organization' }, { profile_revision: 59 }).hard_exclusion, false);
  assert.throws(() => evaluateGate0CategoryBoundary({ title: 'Diaper Bag Backpack for Mom with Toddler Pocket' }, { profile_revision: 58 }), /retired/i);
});

test('Gate-0 #28: explicit child, CPC or age evidence overrides an adult tag', () => {
  const evidence = [
    { is_childrens_product: true },
    { is_children_product: true },
    { cpc_required: true },
    { max_target_age_years: 4 },
    { max_target_age_years: childAgeLimit },
  ];
  for (const fields of [
    ...['baby', 'toddler', 'infant', 'newborn'].map(age_group => ({ age_group })),
    ...evidence, ...evidence.map(row => ({ ...row, age_group: 'adult' })),
  ]) {
    const result = evaluateGate0CategoryBoundary({ title: 'Wooden Kitchen Helper Stool', ...fields });
    const context = JSON.stringify(fields);
    assert.equal(result.verdict, 'excluded_childrens_product', context);
    assert.equal(result.hard_exclusion, true, context);
    assert.equal(result.passed, false, context);
    assert.equal(result.adult_exemption_applied, false, context);
    if (fields.age_group === 'adult' && fields.max_target_age_years != null) {
      assert.equal(result.metadata_conflict, true, context);
      assert.equal(result.statutory_review_required, true, context);
    }
  }
});

test('Gate-0 furniture skips are opt-in, apparel and 3C skips remain configurable', () => {
  for (const furn of [
    { title: 'Solid Oak Standing Desk Frame', root_category: 'Office Furniture' },
    { title: '5-Tier Solid Wood Bookshelf', root_category: 'Furniture' },
    { title: 'Walnut Bedside Nightstand with Drawer', root_category: 'Home & Kitchen', fee_category: 'Furniture' },
  ]) {
    const defRes = evaluateGate0CategoryBoundary(furn);
    assert.equal(defRes.passed, true);
    assert.equal(defRes.hard_exclusion, false);

    const optInRes = evaluateGate0CategoryBoundary(furn, { avoid_red_ocean: { red_ocean_furniture: true } });
    assert.equal(optInRes.passed, false);
    assert.equal(optInRes.hard_exclusion, false);
    assert.equal(optInRes.verdict, 'skipped_red_ocean_default');
  }
  for (const item of [
    { title: 'Men Cotton T-Shirt Crew Neck', root_category: 'Clothing, Shoes & Jewelry' },
    { title: 'Heavy Canvas Workshop Apron', root_category: 'Clothing, Shoes & Jewelry' },
    { title: 'MagSafe iPhone Case with USB-C Cable', root_category: 'Cell Phones & Accessories' },
  ]) {
    const result = evaluateGate0CategoryBoundary(item);
    assert.equal(result.hard_exclusion, false, item.title);
    assert.equal(result.passed, false);
    assert.equal(result.verdict, 'skipped_red_ocean_default');
    assert.equal(result.configurable_skip, true);
  }
});

test('historical Vine channel metadata remains readable', () => {
  assert.equal(DISCOVERY_CHANNELS.ss_vine_sustained_traction.active, false);
  assert.equal(DISCOVERY_CHANNELS.ss_vine_sustained_traction.retired, true);

  const metaDirect = resolveChannelMeta('ss_vine_sustained_traction');
  const metaAlias = resolveChannelMeta('vine_traction');
  assert.equal(metaDirect.channel_id, 'ss_vine_sustained_traction');
  assert.equal(metaDirect.known_channel, true);
  assert.equal(metaAlias.channel_id, 'ss_vine_sustained_traction');

});

test('Batch A1 Keepa: evidence age, identity, price gaps and upper-band anchors', () => {
  const lowSteady = makeSteadyPeer({ asin: 'B0SYNLOW25', priceUsd: 25.00, ageDays: 420 });
  const highLegacyBool = {
    asin: 'B0SYNHIG49', parent_asin: 'P0SYNHIG49', title: 'Desk Tray High Legacy',
    fulfillment: 'FBA', price_usd: 49.00, monthly_units: 120, age_days: 420, keepa_price_steady: true,
  };
  const directStrict = analyzeMainstreamPriceBand([lowSteady, highLegacyBool], {
    as_of_date: STAGE4_AS_OF_DATE, require_keepa_steady_evidence: true,
  });
  assert.equal(directStrict.observed_out_of_band_peers.find(p => p.asin === 'B0SYNHIG49')?.reason_code, 'veteran_missing_keepa_steady_evidence');
  assert.equal(directStrict.spiral_watch.find(w => w.asin === 'B0SYNHIG49')?.watch_reasons.includes('legacy_keepa_steady_boolean_without_dated_curve'), true);

  const facts = (asin, startDate, as_of_date) => buildKeepaPeerFactsForMarketJudge(
    parseSellerSpriteKeepaPayload(makeDatedKeepaReceipt({ asin, startDate, days: 90, priceUsd: 49 }), { as_of_date }),
  );
  for (const [asin, title, keepa_peer_facts] of [
    ['B0SYNUNDF1', 'Undated Facts', { has_timestamps: true, keepa_90d_steady: true }],
    ['B0SYNSTAL1', 'Stale Facts', facts('B0SYNSTAL1', '2026-01-01', '2026-03-31')],
    ['B0SYNWRNG1', 'Wrong ASIN Facts', facts('B0SYNOTHR1', '2026-08-30', STAGE4_AS_OF_DATE)],
  ]) {
    const peer = { asin, title, fulfillment: 'FBA', price_usd: 49, monthly_units: 120, age_days: 420, keepa_peer_facts };
    const band = analyzeMainstreamPriceBand([peer], { as_of_date: STAGE4_AS_OF_DATE, require_keepa_steady_evidence: true });
    assert.equal(band.mature_regular_band, null, title);
  }

  const tinyShift = makeDatedKeepaReceipt({
    asin: 'B0SYNTMP01', startDate: '2026-08-30', days: 90,
    prices: [...Array(45).fill(49.00), ...Array(45).fill(48.99)],
  });
  const promoBand = analyzeMainstreamPriceBand([{
    asin: 'B0SYNTMP01', title: 'Temporary promo', fulfillment: 'FBA', price_usd: 48.99, monthly_units: 120, age_days: 420,
    temporary_event_promo: true, ai_reason_zh: '常规微调观察', keepa_trend: tinyShift.keepa_trend,
  }], { as_of_date: STAGE4_AS_OF_DATE, require_keepa_steady_evidence: true });
  assert.equal(promoBand.mature_regular_band.p50_usd, 49);
  assert.equal(promoBand.mainstream_pool[0].ai_reason_zh, '常规微调观察');
  assert.equal(promoBand.mainstream_pool[0].delta_usd, 0.01);
  assert.equal(promoBand.mainstream_pool[0].observed_date_start, '2026-08-30');

  const unagedFlatBand = analyzeMainstreamPriceBand([{
    asin: 'B0SYNUNAG1', title: 'Unaged Flat', fulfillment: 'FBA', price_usd: 49.00, monthly_units: 120,
    keepa_trend: makeDatedKeepaReceipt({ asin: 'B0SYNUNAG1', startDate: '2026-08-30', days: 90, priceUsd: 49.00 }).keepa_trend,
  }], { as_of_date: STAGE4_AS_OF_DATE, require_keepa_steady_evidence: true });
  assert.equal(unagedFlatBand.mature_regular_band?.basis, 'unaged_keepa_90d_steady_reference');

  const heavyScalarBand = analyzeMainstreamPriceBand([{
    asin: 'B0SYNHVSC1', title: 'Heavy Coupon Scalar', fulfillment: 'FBA', price_usd: 50.00, coupon: '30%',
    monthly_units: 90, age_days: 65, keepa_90d_median_usd: 50.00,
  }], { as_of_date: STAGE4_AS_OF_DATE, require_keepa_steady_evidence: true });
  assert.equal(heavyScalarBand.mature_regular_band?.p50_usd, 35.00);
  assert.equal(heavyScalarBand.mature_regular_band?.conditional_post_coupon_observation, true);
  assert.equal(heavyScalarBand.mature_regular_band?.heavy_coupon_excluded, false);
  assert.doesNotMatch(heavyScalarBand.mature_regular_band?.basis ?? '', /ex_heavy_coupon/);

  const normalPool = analyzeMainstreamPriceBand([
    makeSteadyPeer({ asin: 'B0SYNNRM01', parent_asin: 'P0SYNNRM01', priceUsd: 38.00, monthlyUnits: 180, ageDays: 420 }),
    makeSteadyPeer({ asin: 'B0SYNNRM02', parent_asin: 'P0SYNNRM02', priceUsd: 39.00, monthlyUnits: 180, ageDays: 450 }),
    makeSteadyPeer({ asin: 'B0SYNNRM03', parent_asin: 'P0SYNNRM03', priceUsd: 40.00, monthlyUnits: 10, ageDays: 480 }),
  ], { as_of_date: STAGE4_AS_OF_DATE, require_keepa_steady_evidence: true });
  assert.equal(normalPool.mature_regular_band?.p75_usd, 39.00);
  assert.equal(normalPool.mature_regular_band?.high_price_single_parent_anchor_warning, false);
  assert.equal(normalPool.guardrail.high_price_single_parent_anchor_warning, false);
  for (const [asin, ts, price] of [
    ['B0SYNGAP01', ['2026-08-30', '2026-11-27'], [49, 49]],
    ['B0SYNGAP02', ['2026-08-30', '2026-09-15', '2026-11-27'], [49, null, 49]],
  ]) {
    const curve = { asin, keepa_trend: { ts, series: { price } } };
    const parsed = parseSellerSpriteKeepaPayload(curve, { as_of_date: STAGE4_AS_OF_DATE });
    assert.equal(parsed.keepa_90d_steady, true, asin);
    assert.equal(parsed.regular_median_usd, 49);
  }


  const missingPriceOlder = analyzeMainstreamPriceBand([
    { asin: 'B0SYNNW30A', parent_asin: 'P0SYNNW30A', title: 'Desk Tray New', fulfillment: 'FBA', price_usd: 49.00, monthly_units: 80, age_days: 30 },
    { asin: 'B0SYNMP600', parent_asin: 'P0SYNMP600', title: 'Desk Tray Missing Price Older', fulfillment: 'FBA', price_usd: null, monthly_units: 40, age_days: 600 },
  ], { as_of_date: STAGE4_AS_OF_DATE });
  assert.equal(missingPriceOlder.all_under_90d_blue_ocean, false);
  assert.doesNotMatch(missingPriceOlder.top_amber_banner_zh ?? '', /全员 90 天内新品蓝海/);
  assert.equal(missingPriceOlder.excluded_older_peers?.some(p => p.asin === 'B0SYNMP600' && p.reason_code === 'excluded_invalid_price'), true);
});

test('equal prices pool sales before the weighted quantile and preserve the exact 75% boundary', () => {
  const options = { as_of_date: '2026-11-24', strict_mature_only: true };
  const peer = (asin, price_usd, monthlySales, age_days) => ({
    asin, price_usd, monthlySales, age_days, fulfillment: 'FBA', keepa_price_steady: true,
  });
  for (const units of [20, 40, 60]) {
    const tied = [peer('B0TIE00001', 30, units, 400), peer('B0TIE00002', 30, 80 - units, 410),
      peer('B0TIE00003', 60.3, 20, 420)];
    for (const rows of [tied, tied.toReversed()]) {
      assert.equal(analyzeMainstreamPriceBand(rows, options).band.p75_usd, 30);
    }
  }
  const listing = (asin, price_usd, monthly_units) => ({
    asin, title: 'Bin', price_usd, monthly_units, fulfillment: 'FBA', age_days: 400, keepa_price_steady: true,
  });
  for (const units of [74, 75]) {
    const rows = [listing('B0Q75A0001', 30, units), listing('B0Q75A0002', 60, 100 - units)];
    const { band } = analyzeMainstreamPriceBand(rows, { profile_revision: 59, as_of_date: options.as_of_date });
    assert.equal(band.p75_usd, units === 75 ? 30 : 60);
  }
  assert.throws(() => analyzeMainstreamPriceBand([], { profile_revision: 58 }), /retired/i);

  const pbVetNoKeepa = analyzeMainstreamPriceBand([
    { asin: 'B0VET00001', price_usd: 95, fulfillment: 'FBA', monthlySales: 50, age_days: 450 },
    { asin: 'B0VET00002', price_usd: 99, fulfillment: 'FBA', monthlySales: 50, age_days: 480 },
    { asin: 'B0GRW00001', price_usd: 43, fulfillment: 'FBA', monthlySales: 90, age_days: 180, keepa_price_steady: true },
  ], { as_of_date: '2026-11-24', strict_mature_only: true });
  assert.equal(pbVetNoKeepa.band.p50_usd, 43);

  const pbStacked = analyzeMainstreamPriceBand([
    { asin: 'B0STK00001', price_usd: 49.99, ongoing_coupon_pct: 0.10, prime_discount_pct: 0.10, fulfillment: 'FBA', monthlySales: 100, age_days: 400, keepa_price_steady: true },
  ], { as_of_date: '2026-11-24', strict_mature_only: true });
  assert.equal(pbStacked.mainstream_count, 1);
  assert.equal(pbStacked.observed_out_of_band_peers.length, 0, '10% coupon + 10% Prime stays in mainstream_pool rather than >=20% heavy-coupon isolation');
});

test('Step 4 Sign-Off (#1, #3, #6, R2-A, R3 Keepa/Coupon): newcomer coupon smuggling block, standalone Keepa cutoff/steady/coupon, SP-API shipping denominator, and price range cliff', async () => {
  await withTempDirAsync('step4-pb-', async dir => {
    const extractExtraSyntheticAsins = cand => {
      const s = JSON.stringify(cand);
      return [...new Set([...s.matchAll(/\bB0[A-Z0-9]{8}\b/g)].map(m => m[0]).filter(a => a !== 'B0SYNNEW14'))];
    };

    // #1: 14-day newcomer ($40 list, $13.01 coupon -> $26.99 net) cannot smuggle $40 pre-coupon list price
    const rawReceiptPath = join(dir, 'ss-newcomer-coupon.json');
    writeFileSync(rawReceiptPath, JSON.stringify({
      code: 'OK',
      items: [{
        asin: 'B0SYNNEW14', availableDate: '2026-11-10', price: 40.00, list_price_usd: 40.00,
        coupon: '$13.01', monthlySales: 85, fulfillment: 'FBA', categoryId: '1055398',
      }],
    }, null, 2));
    const makeNew14Spec = (claimedPrice, withHonestCoupon = false) => {
      const cand = structuredClone(syntheticFixture.candidates[0]);
      cand.id = 'form-synth-new14';
      cand.newcomer_cohort = {
        observation_date: '2026-11-24', relevant_bsr_node: 'Home & Kitchen (1055398)',
        members: [], market_reference: { families: [] },
      };
      cand.screening.reference_price_usd = {
        value: claimedPrice, matched_spec: true, target_variant_asin: 'B0SYNNEW14', evidence: [cand.evidence[0].id],
      };
      const sc = cand.economics.scenarios[0];
      sc.price_anchor = { value: claimedPrice, target_variant_asin: 'B0SYNNEW14' };
      sc.cost_ledger.price_usd = claimedPrice;
      if (withHonestCoupon) {
        sc.cost_ledger.list_price_usd = 40.00;
        sc.cost_ledger.net_effective_price_usd = 26.99;
        sc.cost_ledger.ongoing_coupon_usd = 13.01;
        sc.cost_ledger.promo_basis_already_net = true;
      }
      return {
        profile_revision: 59, as_of_date: '2026-11-24', raw_receipt_files: ['ss-newcomer-coupon.json'],
        candidates: [{ raw_receipt_files: ['ss-newcomer-coupon.json'], verified_asins: extractExtraSyntheticAsins(cand), candidate: cand }],
      };
    };
    assert.throws(() => ingestTrialSpecification(makeNew14Spec(40.00, false), r59Profile, { baseDir: dir }), /pre-coupon list price.*\$26\.99/i);
    const honestOut = ingestTrialSpecification(makeNew14Spec(26.99, true), r59Profile, { baseDir: dir });
    assert.equal(honestOut.scored.candidates[0].qualification.counts_toward_target, false);
    assert.equal(honestOut.scored.summary.qualifying, 0);

    // #3: standalone Keepa receipts merge by ASIN; undated stays unsteady while dated 90d flat passes
    const peer400d = {
      asin: 'B0SYNV400D', title: 'Synthetic Desktop Organizer', availableDate: '2025-09-01',
      price: 59.00, monthlySales: 120, fulfillment: 'FBA', pkg: { length_in: 12, width_in: 8, height_in: 3, unit_weight_lb: 2.0 },
    };
    writeFileSync(join(dir, 'keepa-undated.json'), JSON.stringify({
      asin: 'B0SYNV400D', series: { price: [...Array(100).fill(59.00), ...Array(4).fill(49.00)] },
    }, null, 2));
    const pbUndatedIn = join(dir, 'pb-undated-in.json');
    writeFileSync(pbUndatedIn, JSON.stringify({ options: { as_of_date: '2026-11-24' }, raw_receipt_files: ['keepa-undated.json'], listings: [peer400d] }, null, 2));
    const pbUndatedRes = await runCliMem(['price-band', '--input', pbUndatedIn]);
    assert.equal(pbUndatedRes.code, 0, pbUndatedRes.stderr);
    assert.equal(JSON.parse(pbUndatedRes.stdout).analysis.mature_regular_band, null, 'Undated unsteady Keepa curve must not anchor mature_regular_band');

    const manualBand = analyzeMainstreamPriceBand([{ ...peer400d, keepa_90d_steady: false, keepa_90d_median_usd: 59.00 }], { as_of_date: '2026-11-24' });
    assert.equal(manualBand.mature_regular_band, null);

    const ts360 = Array.from({ length: 360 }, (_, i) => new Date(Date.UTC(2025, 11, 30 + i)).toISOString().slice(0, 10));
    writeFileSync(join(dir, 'keepa-dated360.json'), JSON.stringify({
      asin: 'B0SYNV400D', keepa_trend: { ts: ts360, series: { price: [...Array(270).fill(39.00), ...Array(90).fill(59.00)] } },
    }, null, 2));

    // #6: SP-API ListingPrice $36 + Shipping $4 = $40, ReferralFee $6 -> 15%
    const spCal = extractSpApiFinalistCalibration({
      asin: 'B0SYNSHIP4', price_usd: 40.00,
      feesEstimateRaw: {
        FeesEstimateResult: {
          Status: 'Success',
          FeesEstimateIdentifier: { MarketplaceId: 'ATVPDKIKX0DER', IdType: 'ASIN', IdValue: 'B0SYNSHIP4', IsAmazonFulfilled: true, PriceToEstimateFees: { ListingPrice: { CurrencyCode: 'USD', Amount: 36.00 }, Shipping: { CurrencyCode: 'USD', Amount: 4.00 } } },
          FeesEstimate: { TotalFeesEstimate: { CurrencyCode: 'USD', Amount: 12.15 }, FeeDetailList: [{ FeeType: 'ReferralFee', FinalFee: { CurrencyCode: 'USD', Amount: 6.00 } }, { FeeType: 'FBAFees', FinalFee: { CurrencyCode: 'USD', Amount: 6.15 } }] },
        },
      },
    });
    assert.equal(spCal.fee_calibration_status, 'verified');
    assert.equal(spCal.fee_calibration.listing_price_usd, 36.00);
    assert.equal(spCal.fee_calibration.shipping_usd, 4.00);
    assert.equal(spCal.fee_calibration.total_price_usd, 40.00);
    assert.equal(spCal.fee_calibration.referral_fraction, 0.15);

    // R2-A: undated Buy Box $40 cannot resurrect $26.99 newcomer coupon price; $29.98 != $29.99; Keepa cutoff & continuous 50% coupon
    writeFileSync(join(dir, 'ss-new14.json'), JSON.stringify({ code: 'OK', items: [{ asin: 'B0SYNNEW14', price: 40.00, coupon: '$13.01', availableDate: '2026-11-10', monthlySales: 180 }] }), 'utf8');
    writeFileSync(join(dir, 'undated-bb40.json'), JSON.stringify({ code: 'OK', items: [{ asin: 'B0SYNNEW14', buyboxPrice: 40.00, series: { buybox: [40.00] }, Summary: { BuyBoxPrices: [{ ListingPrice: { Amount: 40.00 } }] } }] }), 'utf8');
    function pricedCandidate(id, target_variant_asin, value, observed_at = '2026-11-24') {
      const candidate = structuredClone(syntheticFixture.candidates[0]);
      candidate.id = id;
      const anchor = { value, target_variant_asin };
      candidate.screening.reference_price_usd = { ...anchor, observed_at, matched_spec: true };
      const [scenario] = candidate.economics.scenarios;
      scenario.price_anchor = anchor;
      scenario.cost_ledger.price_usd = value;
      candidate.economics.scenarios = [scenario];
      candidate.economics.expected_primary_scenarios = [{ id: scenario.id, status: 'active' }];
      return candidate;
    }
    const ingest = (candidate, raw_receipt_files) => ingestTrialSpecification({
      profile_revision: 59, as_of_date: candidate.screening.reference_price_usd.observed_at,
      raw_receipt_files, candidates: [{ candidate, raw_receipt_files }],
    }, r59Profile, { baseDir: dir });
    const missingCoupon = /pre-coupon list price|price-binding violation/i;
    const wrongPrice = /do not match|price-binding violation/i;
    const undated = pricedCandidate('cand-r2-new14-bb40', 'B0SYNNEW14', 40);
    assert.throws(() => ingest(undated, ['ss-new14.json', 'undated-bb40.json']), missingCoupon);

    writeFileSync(join(dir, 'raw-2998.json'), JSON.stringify({ code: 'OK', items: [{ asin: 'B0SYN2998A', price: 29.98, availableDate: '2024-06-01', monthlySales: 120 }] }), 'utf8');
    const roundedUp = pricedCandidate('cand-r2-2998-to-2999', 'B0SYN2998A', 29.99);
    assert.throws(() => ingest(roundedUp, ['raw-2998.json']), wrongPrice);

    const tsJanJun = Array.from({ length: 180 }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10));
    const parsedCutoff = parseSellerSpriteKeepaPayload({ asin: 'B0SYNCUT01', keepa_trend: { ts: tsJanJun, series: { price: tsJanJun.map(d => (d <= '2026-03-31' ? 39.00 : 59.00)) } } }, { as_of_date: '2026-03-31', age_days: 500 });
    assert.equal(parsedCutoff.keepa_90d_median_usd, 39.00);
    assert.equal(parsedCutoff.window_90d.through, '2026-03-31');
    assert.equal(parsedCutoff.keepa_90d_steady, true);

    const mergedPkgOnlyPeers = mergeKeepaPayloadsIntoPeerListings(
      [{ asin: 'B0SYNVETPK', price: 59.00, fulfillment: 'FBA', monthly_units: 100, available_date: '2025-09-01' }],
      [{ asin: 'B0SYNVETPK', pkgDimensionsSize: '12 x 8 x 4 in', pkgWeightGram: 680 }],
      { as_of_date: '2026-11-24' },
    );
    const bandPkgOnly = analyzeMainstreamPriceBand(mergedPkgOnlyPeers, { as_of_date: '2026-11-24' });
    assert.equal(bandPkgOnly.mainstream_pool.length, 0);
    assert.ok(bandPkgOnly.observed_out_of_band_peers.some(p => p.asin === 'B0SYNVETPK' && p.reason_code === 'veteran_missing_keepa_steady_evidence'));

    const ts90 = Array.from({ length: 90 }, (_, i) => new Date(Date.UTC(2026, 7, 1 + i)).toISOString().slice(0, 10));
    const parsed89_1 = parseSellerSpriteKeepaPayload({ asin: 'B0SYNDIP40', keepa_trend: { ts: ts90, series: { price: [...Array(89).fill(50.00), 40.00], couponHistory: Array(90).fill(null) } } }, { as_of_date: ts90.at(-1), age_days: 450 });
    assert.equal(parsed89_1.sustained_drop_or_clearance_watch, false);
    assert.equal(parsed89_1.keepa_90d_steady, true);

    const keepaHeavy50 = { asin: 'B0SYNHVY50', keepa_trend: { ts: ts90, series: { price: Array(90).fill(59.00), couponHistory: Array(90).fill('50%') } } };
    const parsedHeavy50 = parseSellerSpriteKeepaPayload(keepaHeavy50, { as_of_date: ts90.at(-1), age_days: 450 });
    assert.equal(parsedHeavy50.continuous_heavy_coupon_90d, true);
    assert.equal(parsedHeavy50.keepa_90d_steady, false);
    assert.equal(parsedHeavy50.keepa_90d_median_usd, null);
    assert.equal(parsedHeavy50.realized_net_90d_median_usd, 29.50);
    const mergedHeavy50Peers = mergeKeepaPayloadsIntoPeerListings([{ asin: 'B0SYNHVY50', price: 59.00, fulfillment: 'FBA', monthly_units: 120, available_date: '2025-06-01' }], [keepaHeavy50], { as_of_date: '2026-10-29' });
    const bandHeavy50 = analyzeMainstreamPriceBand(mergedHeavy50Peers, { as_of_date: '2026-10-29' });
    assert.equal(bandHeavy50.mainstream_pool.length, 0);
    assert.equal(mergedHeavy50Peers[0].ongoing_coupon_pct, 0.5);
    const judgedHeavy50 = analyzeMainstreamPriceBand(mergedHeavy50Peers, { as_of_date: '2026-10-29',
      market_observation_result: { peer_observations: [{ asin: keepaHeavy50.asin,
        qualitative_judgment: { bucket: 'primary_comparable', include_in_primary_band: true } }] } });
    assert.equal(judgedHeavy50.mainstream_pool.length, 0, 'a 90-day coupon leaves no dated regular-price median to admit');

    // R3 Final Closure Keepa/coupon/range cliff
    writeFileSync(join(dir, 'r3-ss-new.json'), JSON.stringify({ code: 'OK', items: [{ asin: 'B0SYNR3N14', price: 40.00, coupon: '$13.01', availableDate: '2026-11-10', monthlySales: 150 }] }), 'utf8');
    writeFileSync(join(dir, 'r3-bb-null-coupon.json'), JSON.stringify({ code: 'OK', items: [{ asin: 'B0SYNR3N14', buyboxPrice: 40.00, coupon: null, ongoing_coupon_usd: null, ongoing_coupon_pct: null }] }), 'utf8');
    const nullCoupon = pricedCandidate('cand-r3-null-cpn', 'B0SYNR3N14', 40);
    assert.throws(() => ingest(nullCoupon, ['r3-ss-new.json', 'r3-bb-null-coupon.json']), missingCoupon);

    writeFileSync(join(dir, 'r3-5001.json'), JSON.stringify({ code: 'OK', items: [{ asin: 'B0SYNR3P40', price: 40.00, availableDate: '2024-01-01', monthlySales: 100 }, { asin: 'B0SYNR3P51', price: 50.01, availableDate: '2024-01-01', monthlySales: 100 }] }), 'utf8');
    const outOfRange = pricedCandidate('cand-r3-range50', 'B0SYNR3P40', 40);
    Object.assign(outOfRange.screening.reference_price_usd, { supported_price_range: [40, 50], allow_unobserved_derived_price: true });
    const [scenario] = outOfRange.economics.scenarios;
    scenario.price_anchor = { value: 50.01, target_variant_asin: 'B0SYNR3P51' };
    scenario.cost_ledger.price_usd = 50.01;
    assert.throws(() => ingest(outOfRange, ['r3-5001.json']), /supported_price_range/);

    writeFileSync(join(dir, 'r3-keepa-janjun.json'), JSON.stringify({ code: 'OK', asin: 'B0SYNR3CUT', keepa_trend: { ts: tsJanJun, series: { price: tsJanJun.map(d => (d <= '2026-03-31' ? 39.00 : 59.00)) } } }), 'utf8');
    const futurePrice = pricedCandidate('cand-r3-apr59', 'B0SYNR3CUT', 59, '2026-03-31');
    futurePrice.evidence = [{ id: 'synthetic-evidence', source: 'synth', observed_at: '2026-03-31' }];
    futurePrice.newcomer_cohort.observation_date = '2026-03-31';
    assert.throws(() => ingest(futurePrice, ['r3-keepa-janjun.json']), wrongPrice);

    const parsed2Day = parseSellerSpriteKeepaPayload({ asin: 'B0SYNR32DY', keepa_trend: { ts: ['2026-03-30', '2026-03-31'], series: { price: [59.00, 59.00] } } }, { as_of_date: '2026-03-31', age_days: 450 });
    assert.equal(parsed2Day.keepa_90d_steady, false);
    assert.equal(parsed2Day.keepa_90d_median_usd, null);

    writeFileSync(join(dir, 'r3-keepa-hvy50.json'), JSON.stringify({ code: 'OK', asin: 'B0SYNR3H50', availableDate: '2025-01-01', keepa_trend: { ts: ts90, series: { price: Array(90).fill(59.00), couponHistory: Array(90).fill('50%') } } }), 'utf8');
    writeFileSync(join(dir, 'r3-snap59.json'), JSON.stringify({ code: 'OK', items: [{ asin: 'B0SYNR3H50', price: 59.00, coupon: null }] }), 'utf8');
    const heavyCoupon = pricedCandidate('cand-r3-hvy59', 'B0SYNR3H50', 59, '2026-10-29');
    assert.throws(() => ingest(heavyCoupon, ['r3-keepa-hvy50.json', 'r3-snap59.json']), missingCoupon);

    const parsedBare50Usd = parseSellerSpriteKeepaPayload({ asin: 'B0SYNBARE5', keepa_trend: { ts: ts90, series: { price: Array(90).fill(59.00), couponHistory: Array(90).fill(50) } } }, { as_of_date: ts90.at(-1), age_days: 400 });
    assert.equal(parsedBare50Usd.realized_net_90d_median_usd, 9.00);
  });
});

test('SP-API read-only finalist calibration overrides stale SellerSprite cache, separates brand vs category gating, and runs via CLI & SQLite store', async () => {
  await withTempDirAsync('r59-spapi-cal-', async dir => {
    const specInput = {
      price_usd: 59.99,
      target_is_own_white_label: true,
      catalogItemRaw: {
        asin: 'B0SYNTH888',
        dimensions: [{
          package: {
            length: { value: 20.0, unit: 'inches' },
            width: { value: 10.0, unit: 'inches' },
            height: { value: 6.0, unit: 'inches' },
            weight: { value: 12.2, unit: 'pounds' },
          },
        }],
      },
      feesEstimateRaw: {
        FeesEstimateResult: {
          FeesEstimateIdentifier: {
            IdValue: 'B0SYNTH888',
            PriceToEstimateFees: { ListingPrice: { Amount: 59.99, CurrencyCode: 'USD' } },
          },
          FeesEstimate: {
            TotalFeesEstimate: { Amount: 24.29, CurrencyCode: 'USD' },
            FeeDetailList: [
              { FeeType: 'ReferralFee', FinalFee: { Amount: 9.00, CurrencyCode: 'USD' } },
              { FeeType: 'FBAFees', FinalFee: { Amount: 15.29, CurrencyCode: 'USD' } },
            ],
          },
        },
      },
      restrictionsRaw: {
        restrictions: [{
          reasons: [{ message: 'You need approval to list in this brand.' }],
        }],
      },
      sellerSpriteCachedRow: {
        length_in: 20.0,
        width_in: 10.0,
        height_in: 6.0,
        unit_weight_lb: 33.5,
      },
    };

    const cal = extractSpApiFinalistCalibration(specInput);
    assert.equal(cal.asin, 'B0SYNTH888');
    assert.equal(cal.official_pkg.unit_weight_lb, 12.2);
    assert.equal(cal.fee_calibration.referral_fraction, 0.150025);
    assert.equal(cal.restrictions.hard_category_ban, false);
    assert.equal(cal.restrictions.has_competitor_brand_gate, true);
    assert.equal(cal.stale_sellersprite_audit.stale_sellersprite_cache_corrected, true);
    assert.ok(cal.stale_sellersprite_audit.fba_2027_delta_usd < -8.0, 'SP-API official 12.2 lb saves >$8 vs stale 33.5 lb SellerSprite cache');

    const bannedCal = extractSpApiFinalistCalibration({
      restrictionsRaw: { restrictions: [{ reasons: [{ message: 'This product is prohibited and not permitted for sale.' }] }] },
    });
    assert.equal(bannedCal.restrictions.hard_category_ban, true);

    const inPath = join(dir, 'sp-in.json');
    const outPath = join(dir, 'sp-out.json');
    writeFileSync(inPath, JSON.stringify(specInput, null, 2), 'utf8');
    const cliRes = await runCliMem(['sp-api-calibrate', '--input', inPath, '--output', outPath]);
    assert.equal(cliRes.code, 0, cliRes.stderr);
    const saved = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(saved.calibration.official_pkg.unit_weight_lb, 12.2);

    const store = openSelectionStore(':memory:');
    try {
      const res = store.reserveRequestAttempt({
        account_scope: 'test-sp-api',
        provider: 'sp_api',
        tool_name: 'catalogItems_getCatalogItem',
        observation_cutoff_date: '2026-11-24',
        params: { asin: 'B0SYNTH888', marketplaceIds: ['ATVPDKIKX0DER'] },
      });
      store.markAttemptInFlight(res.attempt_id);
      store.completeAttempt(res.attempt_id, {
        payload: { asin: 'B0SYNTH888', unit_weight_lb: 12.2 },
      });
      assert.equal(store.getAttempt(res.attempt_id)?.status, 'succeeded' === store.getAttempt(res.attempt_id)?.status ? 'succeeded' : 'completed');
    } finally {
      store.close();
    }
  });
});

test('3-tier age priority, qualitative Keepa clearance, >=20% heavy coupon, <10 zombie denoising, blue-ocean band, Gate-0 exemptions, and star/Q31 refs', () => {
  assert.equal(detectKeepaVeteranClearanceOrWar({ keepa_clearance: true }), true);
  assert.equal(detectKeepaVeteranClearanceOrWar({ keepa_90d_prices: [59.99, 48.00, 36.00, 27.99] }), false);

  const dated1124 = (asin, priceUsd) => makeDatedKeepaReceipt({ asin, startDate: '2026-08-27', days: 90, priceUsd }).keepa_trend;
  const pb = analyzeMainstreamPriceBand([
    { asin: 'B0SYN100D1', price_usd: 50.00, coupon: '18%', fulfillment: 'FBA', monthlySales: 120, age_days: 150, keepa_90d_median_usd: 50.00, keepa_trend: dated1124('B0SYN100D1', 50.00) },
    { asin: 'B0SYNVET2Y', price_usd: 60.00, coupon: '25%', fulfillment: 'FBA', monthlySales: 140, age_days: 400, keepa_90d_median_usd: 60.00, keepa_trend: dated1124('B0SYNVET2Y', 60.00) },
    { asin: 'B0SYNVETWR', price_usd: 26.99, fulfillment: 'FBA', monthlySales: 300, age_days: 450, keepa_clearance: true, keepa_clearance_reason_zh: '全年稳态 $58 近期清仓跳水至 $26.99' },
    { asin: 'B0SYNYNG60', price_usd: 29.99, fulfillment: 'FBA', monthlySales: 90, age_days: 60 },
    { asin: 'B0SYNZMB05', price_usd: 19.99, fulfillment: 'FBA', monthlySales: 6, age_days: 420 },
    { asin: 'B0SYNHIGH3', price_usd: 68.00, fulfillment: 'FBA', monthlySales: 110, age_days: 240, keepa_90d_median_usd: 68.00, keepa_trend: dated1124('B0SYNHIGH3', 68.00) },
  ], { as_of_date: '2026-11-24', strict_mature_only: true });

  assert.equal(pb.mature_regular_band.newcomer_cutoff_days, 90);
  assert.equal(pb.mature_regular_band.veteran_cutoff_days, 365);
  assert.equal(pb.mature_regular_band.basis, 'veteran_ge_365d_plus_steady_growth_91_364d_supplement');
  assert.equal(pb.mature_regular_band.growth_supplement_used, true);
  assert.equal(pb.mature_regular_band.peer_count, 3, 'Includes the veteran and both dated growth-stage peers');
  assert.equal(pb.mature_regular_band.min_usd, 41.00);
  assert.equal(pb.mainstream_pool.find(peer => peer.asin === 'B0SYN100D1').observed_checkout_net_price_usd, 41.00);
  assert.equal(pb.mature_regular_band.max_usd, 68.00);
  assert.equal(pb.veteran_clearance_watch.length, 1);
  assert.equal(pb.veteran_clearance_watch[0].asin, 'B0SYNVETWR');
  assert.equal(pb.newcomer_launch_band.label_zh, '新品起盘参考价（≤90天）');
  assert.equal(pb.newcomer_launch_band.peer_count, 1);
  assert.equal(pb.newcomer_launch_band.p50_usd, 29.99);
  assert.equal(pb.observed_out_of_band_peers.some(p => p.asin === 'B0SYNVETWR'), true);
  assert.equal(pb.observed_out_of_band_peers.some(p => p.asin === 'B0SYNYNG60'), true);
  assert.equal(pb.observed_out_of_band_peers.some(p => p.asin === 'B0SYNZMB05'), true);
  assert.equal(pb.guardrail.width_alarm, true);
  assert.equal(pb.guardrail.never_triggers_elimination, true);

  const pbVetPriority = analyzeMainstreamPriceBand([
    { asin: 'B0SYNVETA1', parent_asin: 'P0SYNVETAA', price_usd: 48.00, fulfillment: 'FBA', monthlySales: 200, age_days: 420, keepa_trend: dated1124('B0SYNVETA1', 48.00) },
    { asin: 'B0SYNVETA2', parent_asin: 'P0SYNVETAA', price_usd: 48.00, fulfillment: 'FBA', monthlySales: 200, age_days: 420, keepa_trend: dated1124('B0SYNVETA2', 48.00) },
    { asin: 'B0SYNVETB1', parent_asin: 'P0SYNVETBB', price_usd: 56.00, fulfillment: 'FBA', monthlySales: 180, age_days: 510, keepa_trend: dated1124('B0SYNVETB1', 56.00) },
    { asin: 'B0SYNGRW18', parent_asin: 'P0SYNGRW18', price_usd: 34.99, fulfillment: 'FBA', monthlySales: 150, age_days: 180, keepa_trend: dated1124('B0SYNGRW18', 34.99) },
  ], { as_of_date: '2026-11-24', strict_mature_only: true });
  assert.equal(pbVetPriority.mature_regular_band.basis, 'veteran_ge_365d_keepa_steady');
  assert.equal(pbVetPriority.mature_regular_band.peer_count, 2, 'Deduplicated parent P0SYNVETAA + P0SYNVETBB = 2 veterans');
  assert.equal(pbVetPriority.mature_regular_band.growth_supplement_used, false);
  assert.equal(pbVetPriority.mature_regular_band.min_usd, 48.00);
  assert.equal(pbVetPriority.observed_out_of_band_peers.some(p => p.asin === 'B0SYNGRW18'), true);

  const pbBlueOcean = analyzeMainstreamPriceBand([
    { asin: 'B0SYNNEW01', price_usd: 42.99, coupon: '10%', fulfillment: 'FBA', monthlySales: 160, age_days: 35 },
    { asin: 'B0SYNNEW02', price_usd: 59.99, coupon: '25%', fulfillment: 'FBA', monthlySales: 120, age_days: 55 },
  ], { as_of_date: '2026-11-24', strict_mature_only: true });
  assert.equal(pbBlueOcean.mature_regular_band.all_under_90d_blue_ocean, true);
  assert.equal(pbBlueOcean.mature_regular_band.top_amber_banner_zh, '全员 90 天内新品蓝海，暂无一年期老品稳态价');
  assert.equal(pbBlueOcean.mature_regular_band.peer_count, 1);
  assert.equal(pbBlueOcean.mature_regular_band.min_usd, 38.69);
  assert.equal(pbBlueOcean.mature_regular_band.max_usd, 38.69);

  const starRef = extractNicheAverageStarReference([
    { asin: 'B0SYNSTAR1', parent_asin: 'P0STAR1', rating: 4.4, monthlySales: 100 },
    { asin: 'B0SYNSTAR2', parent_asin: 'P0STAR2', rating: 4.6, monthlySales: 200 },
  ]);
  assert.equal(starRef.value, 4.5);

  const kwCounts = extractQ31DualSourceKeywordCounts({
    sellerspriteRaw: { organic: 52, ad: 16 },
    sifRaw: { organic: 31, ad: 11 },
  });
  assert.deepEqual(kwCounts, {
    sellersprite: { organic: 52, ad: 16 },
    sif: { organic: 31, ad: 11 },
  });
});

test('Astra audit price-band, SP-API calibration, MarketObservationJudge wiring, Gate-0 exemptions, and connector guards', async () => {
  const multiFeeCal = extractSpApiFinalistCalibration({
    asin: 'B0SYNTARG2',
    price_usd: 45.00,
    feesEstimateRaw: {
      payload: {
        FeesEstimateResultList: [
          {
            Status: 'Success',
            FeesEstimateIdentifier: { IdValue: 'B0SYNWRNG1', MarketplaceId: 'ATVPDKIKX0DER', PriceToEstimateFees: { ListingPrice: { Amount: 45.00, CurrencyCode: 'USD' } } },
            FeesEstimate: { TotalFeesEstimate: { Amount: 9.10 }, FeeDetailList: [{ FeeType: 'ReferralFee', FinalFee: { Amount: 3.60 } }, { FeeType: 'FBAFees', FinalFee: { Amount: 5.50 } }] },
          },
          {
            Status: 'Success',
            FeesEstimateIdentifier: { IdValue: 'B0SYNTARG2', MarketplaceId: 'ATVPDKIKX0DER', PriceToEstimateFees: { ListingPrice: { Amount: 45.00, CurrencyCode: 'USD' } } },
            FeesEstimate: { TotalFeesEstimate: { Amount: 12.25 }, FeeDetailList: [{ FeeType: 'ReferralFee', FinalFee: { Amount: 6.75 } }, { FeeType: 'FBAFees', FinalFee: { Amount: 5.50 } }] },
          },
        ],
      },
    },
  });
  assert.equal(multiFeeCal.fee_calibration.referral_fraction, 0.15, 'Matches B0SYNTARG2 (15%) instead of taking [0] (8%)');

  assert.throws(
    () => extractSpApiFinalistCalibration({ restrictionsRaw: { errors: [{ code: 'QuotaExceeded', message: 'Rate exceeded' }] } }),
    /upstream error/i,
    'Plural SP-API errors[] must throw instead of reporting 0 restrictions',
  );

  const spIngestCand = structuredClone(syntheticFixture.candidates[0]);
  spIngestCand.id = 'cand-sp-heavy-box';
  spIngestCand.screening.reference_price_usd = {
    value: 40,
    unit: 'USD',
    matched_spec: true,
    target_variant_asin: 'B0SYNHVY30',
    fulfillment_channel: 'FBA',
    sales_history_supported: true,
    evidence: ['synthetic-evidence'],
  };
  const spIngested = ingestTrialSpecification({
    profile_revision: 59,
    allow_synthetic_without_receipts: true,
    evidence: syntheticFixture.evidence,
    candidates: [{
      candidate: spIngestCand,
      sp_api_calibration_inputs: {
        asin: 'B0SYNHVY30',
        price_usd: 40,
        sellerSpriteCachedRow: { length_in: 10, width_in: 6, height_in: 2, weight_lb: 1.2 },
        catalogItemRaw: {
          asin: 'B0SYNHVY30',
          dimensions: [{ marketplaceId: 'ATVPDKIKX0DER', package: { length: { value: 24, unit: 'inches' }, width: { value: 18, unit: 'inches' }, height: { value: 12, unit: 'inches' }, weight: { value: 30, unit: 'pounds' } } }],
        },
      },
    }],
  }, r59Profile);
  const scoredHeavy = scoreCandidate(spIngested.batch.candidates[0], r59Profile);
  assert.equal(scoredHeavy.screening.status, 'excluded', 'Official 30 lb Bulky SP-API box overrides stale 1.2 lb cache and drops margin < 30%');

  const pbUnsteadyVet = analyzeMainstreamPriceBand([
    { asin: 'B0SYNVETU1', title: 'Unsteady Vet 1', price_usd: 35.99, monthly_units: 80, fulfillment: 'FBA', age_days: 500, keepa_price_steady: false },
    { asin: 'B0SYNVETU2', title: 'Unsteady Vet 2', price_usd: 36.99, monthly_units: 70, fulfillment: 'FBA', age_days: 480, keepa_price_steady: false },
    { asin: 'B0SYNGRW01', title: 'Steady Growth 1', price_usd: 42.99, monthly_units: 150, fulfillment: 'FBA', age_days: 180, keepa_price_steady: true },
    { asin: 'B0SYNGRW02', title: 'Steady Growth 2', price_usd: 44.99, monthly_units: 140, fulfillment: 'FBA', age_days: 200, keepa_price_steady: true },
  ], { profile_revision: 59 });
  assert.equal(pbUnsteadyVet.growth_supplement_used, true);
  assert.equal(pbUnsteadyVet.mainstream_count, 2);

  const pbFbmSibling = analyzeMainstreamPriceBand([
    { asin: 'B0SYNFBM99', parent_asin: 'B0SYNPAR99', title: 'FBM Sibling', price_usd: 32.99, monthly_units: 500, fulfillment: 'FBM', age_days: 400 },
    { asin: 'B0SYNFBA99', parent_asin: 'B0SYNPAR99', title: 'FBA Sibling', price_usd: 42.99, monthly_units: 150, fulfillment: 'FBA', age_days: 400, keepa_price_steady: true },
    { asin: 'B0SYNFBA98', parent_asin: 'B0SYNPAR98', title: 'FBA Peer 2', price_usd: 44.99, monthly_units: 120, fulfillment: 'FBA', age_days: 410, keepa_price_steady: true },
  ], { profile_revision: 59 });
  assert.equal(pbFbmSibling.mainstream_count, 2);

  const pbClearancePlusYoung = analyzeMainstreamPriceBand([
    { asin: 'B0SYNCLR01', title: '450d Clearance', price_usd: 22.99, keepa_90d_median_usd: 45.99, monthly_units: 90, fulfillment: 'FBA', age_days: 450, veteran_clearance_or_war: true },
    { asin: 'B0SYNYNG01', title: 'Newcomer 1', price_usd: 39.99, monthly_units: 80, fulfillment: 'FBA', age_days: 40 },
  ], { profile_revision: 59 });
  assert.equal(pbClearancePlusYoung.all_under_90d_blue_ocean, false);

  const rawMktInput = {
    form_id: 'form-h9-check',
    peers: [{ asin: 'B0SYNMKT01', price_usd: 29.98, keepa_high_usd: null, keepa_low_usd: null, review_count: 25 }],
  };
  const centBound = parseMarketObservationResult({
      schema_version: 1,
      contract: 'MarketObservationJudge',
      form_id: 'form-h9-check',
      peer_observations: [{
        asin: 'B0SYNMKT01',
        mandatory_facts: {
          observed_price_usd: 29.99,
          keepa_high_usd: null,
          keepa_low_usd: null,
          review_count: 25,
          keepa_90d_trend: 'No Keepa history',
          coupon_status: 'none',
          review_curve_change: 'Steady',
          key_appearance_and_dims: '10x8x3 in',
        },
        qualitative_judgment: {
          bucket: 'primary_comparable',
          include_in_primary_band: true,
          keep_in_observation_bar: false,
          reason_zh: '篡改一美分测试。',
        },
      }],
      market_summary_zh: '市场观察汇总测试。',
    }, rawMktInput);
  assert.equal(centBound.peer_observations[0].mandatory_facts.observed_price_usd, 29.98);
  const parsedJudgeForBand = parseMarketObservationResult({
    schema_version: 1,
    contract: 'MarketObservationJudge',
    form_id: 'form-h9-wire',
    peer_observations: [{
      asin: 'B0SYNWIR01',
      mandatory_facts: {
        keepa_90d_trend: 'Clearance drop',
        coupon_status: 'none',
        review_curve_change: 'Flat',
        key_appearance_and_dims: '12x8x3 in',
      },
      qualitative_judgment: {
        bucket: 'veteran_clearance_or_war',
        include_in_primary_band: false,
        keep_in_observation_bar: true,
        reason_zh: 'AI核定老品清仓跳水，移入观察栏。',
      },
    }],
    market_summary_zh: '主力稳态，清仓款单列观察。',
  }, { form_id: 'form-h9-wire', peers: [{ asin: 'B0SYNWIR01', price_usd: 31.99, keepa_high_usd: 49.99, keepa_low_usd: 31.99, review_count: 88, review_curve_change: 'Flat', key_appearance_and_dims: '12x8x3 in' }] });
  assert.equal(parsedJudgeForBand.peer_observations[0].mandatory_facts.observed_price_usd, 31.99);
  const pbWiredJudge = analyzeMainstreamPriceBand([
    { asin: 'B0SYNWIR01', title: 'Clearance Peer', price_usd: 31.99, monthly_units: 90, fulfillment: 'FBA', age_days: 420 },
    { asin: 'B0SYNWIR02', title: 'Steady Peer', price_usd: 48.99, monthly_units: 120, fulfillment: 'FBA', age_days: 420, keepa_price_steady: true },
  ], { profile_revision: 59, market_observation_result: parsedJudgeForBand });
  assert.equal(pbWiredJudge.band.p50_usd, 48.99);

  assert.equal(canonicalizeConnectorToolName('mcp__codex_apps__amz_spapi_sp_api_execute'), 'sp_api_execute');
  assert.equal(
    validateProviderCall('sp_api', 'mcp__codex_apps__amz_spapi_sp_api_execute', { method: 'GET', path: '/catalog/2022-04-01/items/B000000001' }).valid,
    true,
  );

  const usedInCanada = {
    asin: 'B0SYNR2SP1',
    restrictions: [{ marketplaceId: 'A2EUQ1WTGCTBG2', conditionType: 'used_like_new', reasons: [{ reasonCode: 'NOT_ELIGIBLE', message: 'Restricted in CA used.' }] }],
  };
  for (const [asin, asked, quoted, referral, status, restrictionsRaw] of [
    ['B0SYNR2SP1', 40, 80, 12, 'unmatched'],
    ['B0SYNR2SP1', 40, 40, 6, 'verified', usedInCanada],
    ['B0SYNR3SP1', 90.02, 90.01, 13.5, 'unmatched'],
  ]) {
    const feesEstimateRaw = makeSpApiFeesEstimate({ asin, priceUsd: quoted, referralUsd: referral, fbaUsd: 5 });
    // These legacy receipts omit the optional ID type and detail-level currencies.
    const receipt = feesEstimateRaw.FeesEstimateResult;
    delete receipt.FeesEstimateIdentifier.IdType;
    for (const fee of receipt.FeesEstimate.FeeDetailList) delete fee.FinalFee.CurrencyCode;
    if (asked === 40) receipt.Error = {};
    const calibrated = extractSpApiFinalistCalibration({ asin, price_usd: asked, feesEstimateRaw, restrictionsRaw });
    assert.equal(calibrated.fee_calibration_status, status, `${asked} vs ${quoted}`);
    if (restrictionsRaw) {
      assert.equal(calibrated.restrictions, null);
      assert.equal(calibrated.finalist_calibration_complete, false);
    }
  }

  const colors = [
    { asin: 'B0SYNR2P01', parent_asin: 'B0SYNR2PAR', title: 'Mug Rack Black', price_usd: 39.99, monthly_units: 300, is_best_selling_variant: true, fulfillment: 'FBA', age_days: 60 },
    { asin: 'B0SYNR2P02', parent_asin: 'B0SYNR2PAR', title: 'Mug Rack Walnut', price_usd: 44.99, monthly_units: 120, fulfillment: 'FBA', age_days: 400, keepa_price_steady: true },
  ];
  for (const rows of [colors, colors.toReversed()]) {
    const band = analyzeMainstreamPriceBand(rows, { profile_revision: 59 });
    assert.equal(band.all_under_90d_blue_ocean, false);
    assert.equal(band.band.p50_usd, 44.99);
  }

  const pbBlueValidated = analyzeMainstreamPriceBand([
    { asin: 'B0SYNR2N01', title: 'New 1', price_usd: 36.99, monthly_units: 90, fulfillment: 'FBA', age_days: 45, ai_qualitative_bucket: 'newcomer_reference' },
    { asin: 'B0SYNR2N02', title: 'New 2', price_usd: 39.99, monthly_units: 110, fulfillment: 'FBA', age_days: 55, ai_qualitative_bucket: 'newcomer_reference' },
  ], { profile_revision: 59 });
  assert.equal(pbBlueValidated.all_under_90d_blue_ocean, true);
  assert.ok(pbBlueValidated.band.p50_usd >= 36.99);

  assert.throws(
    () => parseMarketObservationResult({
      schema_version: 1, contract: 'MarketObservationJudge', form_id: 'form-r3-cpn-distort',
      peer_observations: [{
        asin: 'B0SYNR3CPN',
        mandatory_facts: { keepa_90d_trend: '未提供', coupon_status: '早期曾发 40% OFF 券，当前为 5% OFF', review_curve_change: '未提供', key_appearance_and_dims: '未提供' },
        qualitative_judgment: { bucket: 'heavy_promo_coupon', include_in_primary_band: false, keep_in_observation_bar: true, reason_zh: '测试非法分桶拦截。' },
      }],
      market_summary_zh: '测试枚举核验。',
    }, { form_id: 'form-r3-cpn-distort', peers: [{ asin: 'B0SYNR3CPN', price_usd: 39.99, coupon_pct: 5, coupon_text: 'Save 5% with coupon' }] }),
    /bucket/i,
  );
  const historicalCouponNoteOk = parseMarketObservationResult({
    schema_version: 1, contract: 'MarketObservationJudge', form_id: 'form-r3-cpn-ok',
    peer_observations: [{
      asin: 'B0SYNR3CPN',
      mandatory_facts: { keepa_90d_trend: '未提供', coupon_status: '早期曾发 40% OFF 券，当前为 5% OFF', review_curve_change: '未提供', key_appearance_and_dims: null },
      qualitative_judgment: { bucket: 'temporary_promo', include_in_primary_band: false, keep_in_observation_bar: true, reason_zh: '描述历史券与当前券对比不再误触发正则报错。' },
    }],
    market_summary_zh: '历史优惠券自然描述放行测试。',
  }, { form_id: 'form-r3-cpn-ok', peers: [{ asin: 'B0SYNR3CPN', price_usd: 39.99, coupon_pct: 5, coupon_text: 'Save 5% with coupon' }] });
  assert.equal(historicalCouponNoteOk.peer_observations[0].mandatory_facts.observed_price_usd, 39.99);

  await withTempDirAsync('pb-r58-cli-', async dir => {
    const pbCliIn = join(dir, 'pb-r58.json');
    writeFileSync(pbCliIn, JSON.stringify({
      listings: [
        { asin: 'B0SYNR58A1', title: 'Mature 1', price_usd: 59.99, monthly_units: 150, fulfillment: 'FBA', age_days: 400 },
        { asin: 'B0SYNR58A2', title: '100d 16% Coupon', list_price_usd: 59.99, ongoing_coupon_pct: 0.16, price_usd: 50.39, monthly_units: 150, fulfillment: 'FBA', age_days: 100 },
      ],
    }), 'utf8');
    const pbCliR58 = await runCliMem(['price-band', '--input', pbCliIn, '--profile-revision', '58']);
    assert.notEqual(pbCliR58.code, 0, '--profile-revision 58 rejected after r50-r58 retirement');
    const pbCliR59 = await runCliMem(['price-band', '--input', pbCliIn, '--profile-revision', '59']);
    assert.equal(pbCliR59.code, 0, pbCliR59.stderr);
    const pbCliR59Json = JSON.parse(pbCliR59.stdout);
    assert.equal(pbCliR59Json.analysis.mainstream_count, 2);

    const rawMarketPath = join(dir, 'ss-market.json');
    const rawSpQuotaPath = join(dir, 'sp-quota-err.json');
    const rawSpTieredPath = join(dir, 'sp-tiered-fees.json');
    writeFileSync(rawMarketPath, JSON.stringify({ items: [{ asin: 'B0SYNR3SP1', price: 80.00, monthlySales: 120 }, { asin: 'B0SYNR3SP2', price: 120.00, monthlySales: 90 }] }), 'utf8');
    writeFileSync(rawSpQuotaPath, JSON.stringify({ errors: [{ code: 'QuotaExceeded', message: 'You exceeded your quota for the requested resource.' }] }), 'utf8');
    writeFileSync(rawSpTieredPath, JSON.stringify({
      FeesEstimateResultList: [
        {
          Status: 'Success',
          FeesEstimateIdentifier: { IdValue: 'B0SYNR3SP1', MarketplaceId: 'ATVPDKIKX0DER', IsAmazonFulfilled: true, PriceToEstimateFees: { ListingPrice: { CurrencyCode: 'USD', Amount: 80.00 } } },
          FeesEstimate: { TotalFeesEstimate: { Amount: 17.00 }, FeeDetailList: [{ FeeType: 'ReferralFee', FinalFee: { Amount: 12.00 } }, { FeeType: 'FBAFees', FinalFee: { Amount: 5.00 } }] },
        },
        {
          Status: 'Success',
          FeesEstimateIdentifier: { IdValue: 'B0SYNR3SP1', MarketplaceId: 'ATVPDKIKX0DER', IsAmazonFulfilled: true, PriceToEstimateFees: { ListingPrice: { CurrencyCode: 'USD', Amount: 120.00 } } },
          FeesEstimate: { TotalFeesEstimate: { Amount: 19.40 }, FeeDetailList: [{ FeeType: 'ReferralFee', FinalFee: { Amount: 14.40 } }, { FeeType: 'FBAFees', FinalFee: { Amount: 5.00 } }] },
        },
      ],
    }), 'utf8');

    const makeTieredCand = (id) => {
      const c = structuredClone(syntheticFixture.candidates[0]);
      c.id = id;
      c.screening.reference_price_usd = {
        ...c.screening.reference_price_usd,
        value: 80.00,
        supported_price_range: [80.00, 120.00],
        matched_spec: true,
        target_variant_asin: 'B0SYNR3SP1',
      };
      const sc80 = structuredClone(c.economics.scenarios[0]);
      sc80.id = 'sc-80';
      sc80.package_source = 'factory_quote';
      sc80.cost_ledger.price_usd = 80.00;
      const sc120 = structuredClone(c.economics.scenarios[0]);
      sc120.id = 'sc-120';
      sc120.package_source = 'factory_quote';
      sc120.cost_ledger.price_usd = 120.00;
      sc120.price_anchor = { target_variant_asin: 'B0SYNR3SP2' };
      c.economics.scenarios = [sc80, sc120];
      c.economics.expected_primary_scenarios = [{ id: 'sc-80', status: 'active' }, { id: 'sc-120', status: 'active' }];
      return c;
    };

    const quotaIngested = ingestTrialSpecification({
      batch_id: 'b-r3-sp',
      evaluated_at: '2026-11-24',
      profile_revision: 59,
      allow_synthetic_fixture_ids: true,
      raw_receipt_files: ['ss-market.json', 'sp-quota-err.json', 'sp-tiered-fees.json'],
      evidence: syntheticFixture.evidence,
      candidates: [
        { candidate: makeTieredCand('cand-sp-quota'), raw_receipt_files: ['ss-market.json', 'sp-quota-err.json'] },
        { candidate: makeTieredCand('cand-sp-tiered'), raw_receipt_files: ['ss-market.json', 'sp-tiered-fees.json'] },
      ],
    }, r59Profile, { baseDir: dir });

    const qCand = quotaIngested.batch.candidates.find(c => c.id === 'cand-sp-quota');
    assert.equal(qCand.ingest_isolated_pending, true);
    const tCand = quotaIngested.batch.candidates.find(c => c.id === 'cand-sp-tiered');
    assert.equal(tCand.ingest_isolated_pending ?? false, false);
    assert.equal(tCand.economics.scenarios.find(s => s.id === 'sc-80').cost_ledger.referral_terms.referral_fraction, 0.15);
    assert.equal(tCand.economics.scenarios.find(s => s.id === 'sc-120').cost_ledger.referral_terms.referral_fraction, 0.12);
  });
});

test('SP-API restriction reason boundaries, mm package/US-site age, JSON-serialized margin floor, and Feb-28/7-day/declarative sub-form guards', () => {
  assert.equal(classifySpApiRestrictionReasons([{ message: 'This item is not prohibited in US marketplace.' }]).hard_category_ban, false);
  const brandLock = classifySpApiRestrictionReasons([
    { reasonCode: 'APPROVAL_REQUIRED', message: 'Approval to list in this brand: This brand is prohibited for unauthorized sellers.' },
  ]);
  assert.equal(brandLock.hard_category_ban, false);
  assert.equal(brandLock.has_competitor_brand_gate, true);

  const pkg = searchListingPackage({ pkgDimensions: '254 x 152.4 x 50.8 mm', pkgWeight: '0.8 lb' });
  assert.deepEqual([pkg.length_in, pkg.width_in, pkg.height_in], [10, 6, 2]);
  assert.equal(resolveAgeDays({ availableDate: '2025-12-01T07:30:00Z' }, '2026-11-30'), 365);
  assert.equal(resolveAgeDays({ availableDate: '2025-11-30T23:30:00-08:00' }, '2026-11-30'), 365);

  const sc = buildCanonicalEvergreenScenario2027({
    id: 'sc-exact-rat',
    price_usd: 50,
    pkg: { length_in: 10, width_in: 6, height_in: 2, unit_weight_lb: 0.8 },
    fx_cny_per_usd: 7.0,
    goods_cny_per_unit: 144.4805374008,
    return_ratio: 0.04,
    fee_category: 'Home and Kitchen',
  });
  assert.equal(ledgerMeetsMarginFloor(sc.calculation, 0.30), false);
  assert.equal(ledgerMeetsMarginFloor(JSON.parse(JSON.stringify(sc.calculation)), 0.30), false);

  const couponLedger = structuredClone(sc.cost_ledger);
  couponLedger.list_price_usd = 50;
  couponLedger.ongoing_coupon_usd = 5;
  const other = couponLedger.lines.find(l => l.id === 'other_applicable');
  other.status = 'estimated';
  other.payee = 'amazon';
  other.amount_usd = 3.45;
  other.basis = 'overhang fee; coupon not included';
  const calcOther = calculateEconomics(couponLedger).lines.find(l => l.id === 'other_applicable');
  assert.ok(calcOther.amount_usd > 3.45);

  const febObs = comparablePageObservation(
    { dataMode: 'NEAR_30_DAYS', periodStart: '2027-02-01', periodEnd: '2027-02-28', items: [{ asin: 'B0FEB00001', monthlySales: 50 }] },
    trailing30DayWindow('2027-02-28'),
  );
  assert.equal(febObs.current, false);
  assert.equal(buildVerifiedComparableDemandMetric({
    sort: 'monthly_sales_desc',
    pages: [{ periodStart: '2026-11-01', periodEnd: '2026-11-07', cursor: 0, hasMore: false, items: [{ asin: 'B07DAY0001', monthlySales: 120 }] }],
  }).supported, false);

  const defs = JSON.parse(JSON.stringify([
    { sub_form_id: 'form-steel', label: 'Steel', asins: ['B0STEEL001'] },
    { sub_form_id: 'form-plastic', label: 'Plastic', asins: ['B0PLAST001'] },
  ]));
  const split = splitSearchPageSubForms(
    [
      { asin: 'B0STEEL001', title: 'Heavy Duty Steel Rack', price: 39.99, monthlySales: 20 },
      { asin: 'B0PLAST001', title: 'Lightweight Plastic Rack', price: 19.99, monthlySales: 1000 },
    ],
    defs,
  );
  assert.equal(split.sub_forms[0].items.length, 1);
  assert.equal(split.sub_forms[0].items[0].asin, 'B0STEEL001');
});
