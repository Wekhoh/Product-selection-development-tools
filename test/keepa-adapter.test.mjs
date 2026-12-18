import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildKeepaPeerFactsForMarketJudge,
  keepaPricingEvidence,
  parseSellerSpriteKeepaPayload,
} from '../src/adapters/index.mjs';
import { mergeKeepaPayloadsIntoPeerListings } from '../src/raw-ingest.mjs';
import { workflowLogicalRequestId } from '../src/openai/idempotent-executor.mjs';
import { prepareWorkflowTaskRequest } from '../src/openai/workflow-tasks.mjs';

test('keepa adapter: timestamped 1-year & 90d curves preserve ts/missing calendar days, separate price vs buybox, and distinguish observed_all_null from field_not_returned', () => {
  // Synthetic 1-year veteran curve with 1 missing calendar day (2026-02-06 missing, 2026-02-05 null on price while buybox stays 79.99)
  const ts = [
    '2026-02-03',
    '2026-02-04',
    '2026-02-05',
    // 2026-02-07 skips 2026-02-06!
    ...Array.from({ length: 30 }, (_, i) => {
      const d = new Date(Date.UTC(2026, 1, 7 + i));
      return d.toISOString().slice(0, 10);
    }),
    ...Array.from({ length: 20 }, (_, i) => {
      const d = new Date(Date.UTC(2026, 2, 9 + i));
      return d.toISOString().slice(0, 10);
    }),
  ];
  const priceArr = [79.99, 79.99, null, ...Array(30).fill(79.99), ...Array(20).fill(59.99)];
  const buyboxArr = [79.99, 79.99, 79.99, ...Array(30).fill(79.99), ...Array(20).fill(59.99)];
  const nullCoupons = Array(ts.length).fill(null);

  const envelope = {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          code: 'OK',
          data: {
            asin: 'B0SYNVET01',
            keepa_trend: {
              ts,
              series: {
                price: priceArr,
                buybox: buyboxArr,
                couponHistory: nullCoupons,
                oneTimeCouponHistory: nullCoupons,
              },
            },
          },
        }),
      },
    ],
  };

  const parsed = parseSellerSpriteKeepaPayload(envelope, { age_days: 420 });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.asin, 'B0SYNVET01');
  assert.equal(parsed.shape, 'timestamped_keepa_curve');
  assert.equal(parsed.has_timestamps, true);
  assert.equal(parsed.date_window.sampled_days, 53);
  assert.equal(parsed.date_window.calendar_span_days, 54);
  assert.deepEqual(parsed.date_window.missing_calendar_dates, ['2026-02-06']);
  assert.equal(parsed.current_price_usd, 59.99);
  assert.equal(parsed.current_price_source, 'buybox');
  assert.equal(parsed.price_series.price.high, 79.99);
  assert.equal(parsed.price_series.price.low, 59.99);
  assert.equal(parsed.price_series.price.null_count, 1);
  assert.equal(parsed.price_series.priceList.field_status, 'field_not_returned');
  assert.equal(parsed.coupon_series.couponHistory.field_status, 'observed_all_null');
  assert.equal(parsed.coupon_status, 'none_observed');
  assert.equal(parsed.sustained_drop_or_clearance_watch, false, 'Couponless curve must NEVER repurpose the 20% single-coupon threshold as a clearance drop cutoff');
  assert.equal(parsed.is_brief_tail_dip, true);
  assert.equal(parsed.keepa_90d_steady, false, 'Two-level 90d curve requires qualitative MarketObservationJudge rather than auto-steady');

  // Verify true 365-day curve slicing: 270 days at $39.00 followed by trailing 90 days at $59.00 -> 90d median MUST be $59.00!
  const ts360 = Array.from({ length: 360 }, (_, i) => {
    const d = new Date(Date.UTC(2025, 11, 1 + i));
    return d.toISOString().slice(0, 10);
  });
  const prices360 = [...Array(270).fill(39.00), ...Array(90).fill(59.00)];
  const parsed360 = parseSellerSpriteKeepaPayload({
    asin: 'B0SYN360D1',
    keepa_trend: {
      ts: ts360,
      series: { price: prices360 },
    },
  }, { age_days: 400, as_of_date: ts360.at(-1) });
  assert.equal(parsed360.keepa_90d_median_usd, 59.00, '90-day median must slice trailing 90 calendar days ($59), not full 360-day median ($39)');
  assert.equal(parsed360.full_window_median_usd, 39.00);
  assert.equal(parsed360.keepa_90d_steady, true);
  const facts360 = buildKeepaPeerFactsForMarketJudge(parsed360);
  assert.equal(facts360.regular_median_usd, 59.00);
  assert.equal(facts360.low_usd, 59.00);
  assert.equal(facts360.high_usd, 59.00);
});

test('keepa adapter: undated compact curve never lets 1-point buybox overwrite multi-point price and flags brief tail dip without granting steady plateau', () => {
  // Synthetic undated compact series (>= 90 samples so undated sample count cannot be mistaken for 90 calendar days):
  // 108 price samples ($54.00 dominant 80/108, 4-sample tail dip at $44.50) + 1-point undated buybox [58.50]
  const syntheticPrices = [
    ...Array(10).fill(58.50),
    ...Array(24).fill(54.00),
    ...Array(6).fill(48.00),
    ...Array(31).fill(54.00),
    ...Array(8).fill(58.50),
    ...Array(25).fill(54.00),
    ...Array(4).fill(44.50),
  ];
  assert.equal(syntheticPrices.length, 108);

  const parsed = parseSellerSpriteKeepaPayload({
    asin: 'B0SYNTCOMP',
    series: {
      price: syntheticPrices,
      buybox: [58.50],
      priceList: [58.50],
    },
  });

  assert.equal(parsed.ok, true);
  assert.equal(parsed.shape, 'undated_compact_curve');
  assert.equal(parsed.has_timestamps, false);
  assert.equal(parsed.date_window, null);
  assert.equal(parsed.current_price_usd, 44.50, '1-point buybox must NEVER overwrite multi-point price latest value');
  assert.equal(parsed.current_price_source, 'price');
  assert.equal(parsed.regular_median_usd, null, 'Undated curve must not claim a dated 90d median');
  assert.equal(parsed.undated_sample_median_usd, 54.00);
  assert.equal(parsed.dominant_plateau_usd, 54.00);
  assert.equal(parsed.dominant_plateau_samples, 80);
  assert.equal(parsed.tail_run_samples, 4);
  assert.equal(parsed.is_brief_tail_dip, true);
  assert.equal(parsed.keepa_90d_steady, false, 'Undated tail dip must NOT be marked keepa_90d_steady');
  assert.equal(parsed.coupon_status, 'unknown_not_returned', 'Unreturned coupon series must report unknown_not_returned, never none_observed');

  const judgeFacts = buildKeepaPeerFactsForMarketJudge(parsed);
  assert.equal(judgeFacts.current_price_usd, 44.50);
  assert.equal(judgeFacts.regular_median_usd, null);
  assert.equal(judgeFacts.undated_sample_median_usd, 54.00);
  assert.deepEqual(judgeFacts.coupon_summary, { current_fraction: null, regular_fraction_90d: null });

  // Package-only snapshot must NOT throw TypeError in buildKeepaPeerFactsForMarketJudge
  const pkgOnly = parseSellerSpriteKeepaPayload({
    asin: 'B0SYNPKG01',
    pkgDimensionsSize: '12.0 x 8.0 x 3.0 in',
    pkgWeightGram: 907.18,
  });
  assert.equal(pkgOnly.ok, true);
  assert.equal(pkgOnly.status, 'package_snapshot_only');
  const pkgOnlyFacts = buildKeepaPeerFactsForMarketJudge(pkgOnly);
  assert.equal(pkgOnlyFacts.asin, 'B0SYNPKG01');
  assert.equal(pkgOnlyFacts.regular_median_usd, null);
  assert.equal(pkgOnlyFacts.status, 'package_snapshot_only');
  assert.equal(pkgOnlyFacts.package_snapshot.length_in, 12);
});

test('keepa adapter: classifies <20% routine vs >=20% heavy coupons, review drop/jump events, and Keepa package snapshots', () => {
  const ts = Array.from({ length: 20 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 9, 1 + i));
    return d.toISOString().slice(0, 10);
  });
  const reviews = [
    ...Array(8).fill(49),
    46, // review drop (-3)
    49,
    ...Array(5).fill(49),
    56, // review jump (+7, >10%)
    ...Array(4).fill(56),
  ];
  const heavyCouponPayload = {
    asin: 'B0SYNCOUP1',
    pkgDimensionsSize: '18.2 x 11.4 x 7.6 in',
    pkgWeightGram: 1814.37,
    fbaFees: 8.02,
    keepa_trend: {
      ts,
      series: {
        price: Array(20).fill(50.00),
        priceList: Array(20).fill(50.00),
        couponHistory: [...Array(18).fill(null), '25%', '25%'],
        reviews,
      },
    },
  };

  const parsedHeavy = parseSellerSpriteKeepaPayload(heavyCouponPayload, { age_days: 65 });
  assert.equal(parsedHeavy.coupon_status, 'heavy_ge_20pct');
  assert.equal(parsedHeavy.max_coupon_discount_fraction, 0.25);
  assert.equal(parsedHeavy.review_trajectory.has_drop_event, true);
  assert.equal(parsedHeavy.review_trajectory.has_jump_event, true);
  assert.equal(parsedHeavy.review_trajectory.newcomer_review_anomaly_hint, true);
  assert.equal(parsedHeavy.package_snapshot.length_in, 18.2);
  assert.equal(parsedHeavy.package_snapshot.unit_weight_lb, 4);

  const routineCouponPayload = {
    asin: 'B0SYNCOUP2',
    keepa_trend: {
      ts,
      series: {
        price: Array(20).fill(50.00),
        couponHistory: [...Array(19).fill(null), '10%'],
      },
    },
  };
  const parsedRoutine = parseSellerSpriteKeepaPayload(routineCouponPayload, { age_days: 200 });
  assert.equal(parsedRoutine.coupon_status, 'routine_under_20pct');
});

test('newcomer review accumulation is a factual increase without an anomaly hint', () => {
  const asin = 'B0SYNVINE1';
  const payload = { asin, keepa_trend: {
    ts: ['2026-11-01', '2026-11-10', '2026-11-20'],
    series: { price: [49, 49, 49], reviews: [0, 4, 30] },
  } };
  const options = { age_days: 90, as_of_date: '2026-11-20' };
  const trajectory = parseSellerSpriteKeepaPayload(payload, options).review_trajectory;
  assert.equal(trajectory.has_jump_event, true);
  assert.equal(trajectory.newcomer_review_anomaly_hint, false);
  const flagged = parseSellerSpriteKeepaPayload({ ...payload, confirmed_abnormal_review_manipulation: true }, options);
  assert.equal(flagged.review_trajectory.newcomer_review_anomaly_hint, true);
});

test('keepa adapter: step-function carry-forward fills quiet calendar days on steady veterans without backfilling newcomers or masking stockouts', () => {
  // Sparse event timestamps (every 2-3 days from 2026-08-30 to 2026-11-29) at flat $79.99 evaluated at 2026-11-30
  const sparseSteadyTs = [];
  for (let i = 0; i <= 91; i += 2) {
    const d = new Date(Date.UTC(2026, 7, 30 + i));
    sparseSteadyTs.push(d.toISOString().slice(0, 10));
  }
  sparseSteadyTs.push('2026-11-29');
  const parsedSteady = parseSellerSpriteKeepaPayload({
    asin: 'B0SYNSPRS1',
    keepa_trend: {
      ts: sparseSteadyTs,
      series: { price: Array(sparseSteadyTs.length).fill(79.99) },
    },
  }, { age_days: 730, as_of_date: '2026-11-30' });
  assert.equal(parsedSteady.date_window.sampled_days, new Set(sparseSteadyTs).size);
  assert.equal(parsedSteady.window_90d.from, '2026-09-02');
  assert.equal(parsedSteady.window_90d.through, '2026-11-30');
  assert.equal(parsedSteady.window_90d.calendar_span_days, 90);
  assert.equal(parsedSteady.window_90d.sampled_days, 90);
  assert.equal(parsedSteady.keepa_90d_steady, true);
  assert.equal(parsedSteady.regular_median_usd, 79.99);

  // The stockout remains visible without invalidating the dated regular-price median.
  const parsedStockout = parseSellerSpriteKeepaPayload({
    asin: 'B0SYNSPRS2',
    keepa_trend: {
      ts: ['2026-08-30', '2026-09-15', '2026-09-18', '2026-11-29'],
      series: { price: [79.99, null, 79.00, 79.00] },
    },
  }, { age_days: 730, as_of_date: '2026-11-30' });
  assert.equal(parsedStockout.keepa_90d_steady, true);
  assert.equal(parsedStockout.regular_median_usd, 79.00);
  assert.equal(parsedStockout.window_90d.sampled_days, 87);
  assert.equal(parsedStockout.window_90d.calendar_span_days, 90);
  assert.equal(parsedStockout.window_90d.price_observation_count, 3);
  const { start, end, count } = parsedStockout.window_90d.runs.find(run => run.value === null);
  assert.deepEqual({ start, end, count }, { start: '2026-09-15', end: '2026-09-17', count: 3 });

  // Stale curve with zero timestamps inside the trailing 90d window is never extrapolated
  const parsedDead = parseSellerSpriteKeepaPayload({
    asin: 'B0SYNSPRS3',
    keepa_trend: {
      ts: ['2026-01-01', '2026-03-31'],
      series: { price: [79.99, 79.99] },
    },
  }, { age_days: 730, as_of_date: '2026-11-30' });
  assert.equal(parsedDead.keepa_90d_steady, false);
  assert.equal(parsedDead.regular_median_usd, null);
});

test('Keepa cannot extend a lone opening price through an untracked 90-day window', () => {
  const parsed = parseSellerSpriteKeepaPayload({
    asin: 'B0SYNSTALE',
    keepa_trend: { ts: ['2026-09-02'], series: { price: [79.99] } },
  }, { as_of_date: '2026-11-30' });
  assert.equal(parsed.keepa_90d_steady, false);
  assert.equal(parsed.regular_median_usd, null);
  assert.equal(parsed.window_90d?.sampled_days, 1);
  assert.equal(parsed.window_90d?.through, '2026-09-02');
});

test('Keepa without a replay date measures freshness against today', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-30T12:00:00Z') });
  const stale = parseSellerSpriteKeepaPayload({
    asin: 'B0SYNSTALE',
    keepa_trend: { ts: ['2026-01-01', '2026-03-31'], series: { price: [79.99, 79.99] } },
  });
  assert.equal(stale.keepa_90d_steady, false);
  assert.equal(stale.regular_median_usd, null);
  const current = parseSellerSpriteKeepaPayload({
    asin: 'B0SYNCURNT',
    keepa_trend: { ts: ['2026-09-01', '2026-11-30'], series: { price: [79.99, 79.99] } },
  });
  assert.equal(current.keepa_90d_steady, true);
});

test('a live FBA spot closes an event-driven Keepa quiet tail and prices only the cutoff day at the observed dip', () => {
  const asOfDate = '2026-12-03';
  const trend = {
    asin: 'B0SYNQUIET',
    ts: ['2026-06-01', '2026-10-15', '2026-11-29', '2026-12-04'],
    series: { price: [60, 60, 60, 70] },
  };
  const options = { as_of_date: asOfDate, liveActiveAtCutoff: true, liveObservedPriceUsd: 48 };
  const parsed = parseSellerSpriteKeepaPayload(trend, options);
  assert.equal(parsed.date_window.through, '2026-11-29');
  assert.equal(parsed.window_90d.through, asOfDate);
  assert.equal(parsed.window_90d.sampled_days, 90);
  assert.deepEqual(parsed.window_90d.runs.map(({ value, start, end, count }) => [value, start, end, count]), [
    [60, '2026-09-05', '2026-12-02', 89],
    [48, asOfDate, asOfDate, 1],
  ]);
  assert.equal(parsed.keepa_90d_median_usd, 60);
  assert.equal(parsed.keepa_90d_steady, true);
  assert.equal(parseSellerSpriteKeepaPayload(trend, { ...options, liveObservedPriceUsd: 60 }).keepa_90d_steady, true);
  assert.equal(parseSellerSpriteKeepaPayload(trend, { as_of_date: asOfDate }).window_90d.through, '2026-11-29');

  const endedOutOfStock = { ...trend, series: { price: [60, 60, null, 70] } };
  assert.equal(parseSellerSpriteKeepaPayload(endedOutOfStock, options).keepa_90d_median_usd, null);
  const short = { ...trend, ts: ['2026-10-15', '2026-11-29'], series: { price: [60, 60] } };
  assert.equal(parseSellerSpriteKeepaPayload(short, options).keepa_90d_median_usd, null);
});

test('Keepa merge binds the quiet tail to the matching current FBA search row', () => {
  const asOfDate = '2026-12-03';
  const listings = [
    { asin: 'B0SYNFBA01', fulfillment: 'FBA', price: 48, observed_at: asOfDate },
    { asin: 'B0SYNFBM01', fulfillment: 'FBM', price: 48 },
    { asin: 'B0SYNOLD01', fulfillment: 'FBA', price: 48, observed_at: '2026-11-29' },
    { asin: 'B0SYNNOP01', fulfillment: 'FBA', price: null },
    { asin: 'B0SYNDAT01', fulfillment: 'FBA', price: 48, dataMode: 'NEAR_30_DAYS' },
  ];
  const payloads = listings.map(({ asin }) => ({
    asin, ts: ['2026-06-01', '2026-11-29'], series: { price: [60, 60] },
  }));
  const peers = mergeKeepaPayloadsIntoPeerListings(listings, payloads, { as_of_date: asOfDate });
  const [active, ...unconfirmed] = peers;
  assert.equal(active.keepa_peer_facts.window_90d.through, asOfDate);
  assert.equal(active.keepa_peer_facts.window_90d.latest_usd, 48);
  assert.equal(active.keepa_90d_median_usd, 60);
  assert.equal(active.keepa_90d_steady, true);
  for (const row of unconfirmed) {
    assert.equal(row.keepa_peer_facts.window_90d.through, '2026-11-29', row.asin);
    assert.equal(row.keepa_90d_median_usd, undefined, row.asin);
  }
});

test('one UTC day contributes its last Keepa event once even when the live checkout differs', () => {
  const series = { asin: 'B0SYNQUIET', ts: ['2026-06-01', '2026-12-03T08:00:00Z', '2026-12-04T01:00:00+08:00'],
    series: { price: [60, 42, 56] } };
  const parsed = parseSellerSpriteKeepaPayload(series, { as_of_date: '2026-12-03', liveActiveAtCutoff: true, liveObservedPriceUsd: 48 });
  assert.equal(parsed.window_90d.latest_usd, 56);
  assert.equal(parsed.window_90d.observed_count, 90);
  assert.deepEqual(parsed.window_90d.runs.map(run => [run.value, run.count]), [[60, 89], [56, 1]]);
});

test('a current FBA receipt corroborates the list-price tail with the same coupon basis and UTC observation day', () => {
  const asOfDate = '2026-12-03';
  const receipt = { asin: 'B0SYNQUIET', ts: ['2026-06-01', '2026-11-29'], series: { price: [60, 60], couponHistory: ['10%', '10%'] } };
  const current = { asin: receipt.asin, fulfillment: 'FBA', price: 60, coupon: '10%', dataMode: 'NEAR_30_DAYS' };
  function merged(extras) {
    const [peer] = mergeKeepaPayloadsIntoPeerListings([{ ...current, ...extras }], [receipt], { as_of_date: asOfDate });
    return peer.keepa_peer_facts.window_90d;
  }
  const window = merged({ observed_at: '2026-12-04T01:00:00+08:00' });
  assert.equal(window.through, asOfDate);
  assert.deepEqual(window.runs.map(run => [run.value, run.count]), [[60, 90]]);
  assert.equal(window.realized_net_median_usd, 54);
  for (const archive of [{ dataMode: 'MONTHLY' }, { dataMonth: '202611' }, { observed_at: '2026-12-03T01:00:00+08:00' }]) {
    assert.equal(merged(archive).through, '2026-11-29');
  }
});

test('market judge distinguishes quiet prices, missing prices and unknown history without losing the previous request', () => {
  const end = '2026-12-17';
  const peer = (asin, extra, prices) => ({
    asin, observed_price_usd: 39.99,
    keepa_facts: parseSellerSpriteKeepaPayload({ asin, ts: ['2026-09-19', ...extra, end],
      series: { price: [39.99, ...prices, 39.99] } }, { as_of_date: end }),
  });
  const input = { form_id: 'case', buyer_task: 'Compare a gauge', observed_at: end, peers: [
    peer('B0SYNQUIET', [], []),
    peer('B0SYNGAP01', ['2026-09-20'], [null]),
    peer('B0SYNGAP02', ['2026-09-20', '2026-09-21', '2026-10-01', '2026-10-03'], [null, 39.99, null, 39.99]),
    { asin: 'B0SYNEMPTY', observed_price_usd: 39.99 },
  ] };
  const task = 'market-observation';
  const prepared = prepareWorkflowTaskRequest(task, input);
  const { peers } = JSON.parse(prepared.request.input[1].content[0].text);
  assert.deepEqual(peers.map(p => p.price_days), [
    { priced: 90, span: 90, max_gap: 0 }, { priced: 2, span: 90, max_gap: 88 },
    { priced: 87, span: 90, max_gap: 2 }, undefined,
  ]);
  assert.ok(prepared.archivedRequests.some(build => workflowLogicalRequestId(task, prepared.input, build(prepared.input)) ===
    'wf:market-observation:34980300261b1d190a6669770290823c473642cdb12af0f70681908a38199f5e'));
});

test('an explicit price gap can cover the whole window without inventing a reference price or losing a prior request', () => {
  const task = 'market-observation';
  const end = '2026-12-17';
  const peer = (asin, price) => ({
    asin, observed_price_usd: 39.99,
    keepa_facts: keepaPricingEvidence(parseSellerSpriteKeepaPayload({
      asin, ts: ['2026-09-18', '2026-09-19', end], series: { price },
    }, { as_of_date: end })),
  });
  const prepared = prepareWorkflowTaskRequest(task, { form_id: 'case', buyer_task: 'Compare a gauge', observed_at: end,
    peers: [peer('B0SYNGAP00', [39.99, null, null]), peer('B0SYNGAP01', [39.99, null, 39.99]),
      { asin: 'B0SYNEMPTY', observed_price_usd: 39.99 }] });
  const { peers } = JSON.parse(prepared.request.input[1].content[0].text);
  assert.deepEqual(peers.map(p => p.price_days), [
    { priced: 0, span: 90, max_gap: 90 }, { priced: 1, span: 90, max_gap: 89 }, undefined,
  ]);
  assert.equal(peers[0].regular_median_usd, null);
  assert.deepEqual(peers[0].price_plateaus_90d, []);
  assert.ok(prepared.archivedRequests.some(build => workflowLogicalRequestId(task, prepared.input, build(prepared.input)) ===
    'wf:market-observation:3d7a6b72ef6d3ce829746016200c9a09f1a26eaa5b32284ac30701b37aa25e42'));
});

test('43 dated peer fact sheets retain price, coupon and unusual rating events within the wire budget', () => {
  const dates = Array.from({ length: 90 }, (_, i) => new Date(Date.UTC(2026, 6, i + 1)).toISOString().slice(0, 10));
  const peers = Array.from({ length: 43 }, (_, index) => {
    const asin = 'B0' + String(index).padStart(8, '0');
    const parsed = parseSellerSpriteKeepaPayload({ asin, ts: dates, series: {
      price: dates.map((_, i) => i < 60 ? 49 : 39),
      couponHistory: dates.map((_, i) => i < 60 ? null : '10%'),
      reviews: dates.map((_, i) => 200 + i + (i < 60 ? 0 : -50)),
    } }, { as_of_date: dates.at(-1) });
    return buildKeepaPeerFactsForMarketJudge(parsed, { prior_visual_verdict: 'exact_match', main_image_ref: 'photo-' + asin,
      written_review_origin_sample: { vine: 1, vp: 2 }, category_velocity_context: { median_monthly_sales: 50 } });
  });
  assert.ok(Buffer.byteLength(JSON.stringify(peers)) < 45000);
  assert.ok(peers.every(peer => Buffer.byteLength(JSON.stringify(peer)) <= 1200));
  const [facts] = peers;
  assert.deepEqual(facts.price_plateaus_90d.map(p => [p.price_usd, p.days]), [[49, 60], [39, 30]]);
  assert.equal(facts.regular_median_usd, 49);
  assert.equal(facts.aligned_review_events.length, 1);
  assert.deepEqual(facts.aligned_review_events[0], { date: dates[60], delta: -49, price_usd: 39, coupon_fraction: 0.1 });
  assert.equal(facts.total_rating_count, 239);
  assert.equal(facts.prior_visual_verdict, 'exact_match');
  assert.equal(facts.window_90d_price_delta.length, 1);
  assert.doesNotMatch(JSON.stringify(facts), /missing_calendar_dates|line_runs|"runs"/);
});
