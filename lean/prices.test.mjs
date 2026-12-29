import test from 'node:test';
import assert from 'node:assert/strict';
import { pricePlan, priceHistory, priceFromOriginals, purchaseEvidence, scenarios, sifPurchase } from './prices.mjs';
import { begin, progress, current, submit, get, accessReady } from './progress.mjs';
import { comparisonRows } from './comparison.mjs';
import { digest, field, ordinaryPage, receipt } from './receipts.mjs';
import { memoryLedger, saveReceipt } from './ledger.fixture.mjs';

const asOf = '2026-12-19';
const day = (offset) => new Date(Date.parse(asOf) - offset * 86400000).toISOString().slice(0, 10);
const listing = (id, age = 91) => ({
  asin: id,
  parent: id,
  availableDate: day(age),
  price: 48,
  title: 'Large bowl with lid',
  fulfillment: 'FBA',
  bestSellingVariant: true,
  monthlySales: 10,
  monthlySalesScope: 'representative_variant',
});
const target = listing('B000000001');
const purpose = { buyerNeed: 'Keep food covered', core: 'Large bowl and fitted lid' };
const history = (row, series, offsets = [89, 1, 0]) => ({
  asin: row.asin,
  ts: offsets.map((n) => Date.parse(day(n)) / 1000),
  series,
});

test('eligible on day 91, new exception before truncation, one per eligible FBA parent', () => {
  const young = listing('new', 90);
  const peers = Array.from({ length: 6 }, (_, index) => listing('young' + index, 60));
  assert.equal(pricePlan(young, peers, asOf).allNew, true);
  assert.equal(pricePlan(young, [...peers, { ...target, fulfillment: 'FBM' }], asOf).allNew, false);
  assert.equal(pricePlan(young, [...peers, { ...target, availableDate: null }], asOf).allNew, false);
  const plan = pricePlan(
    young,
    [
      ...peers,
      target,
      { ...target, asin: 'other', title: 'Different structure, two pack', monthlySales: 200 },
      { ...target, asin: 'clearance', monthlySales: 350, clearance: true },
      { ...listing('FBM'), fulfillment: 'FBM' },
      listing('veteran', 500),
    ],
    asOf
  );
  assert.deepEqual(
    plan.selected.map((x) => x.asin),
    [target.asin, 'veteran']
  );
  assert.equal(plan.targetEligible, false);
  const mature = { ...target, availableDate: day(90) + 'T02:00:00+08:00' };
  assert.equal(pricePlan(young, [mature], asOf).selected[0].asin, target.asin);
  assert.equal(priceHistory(mature, history(mature, { price: [36, 36, 36] }), asOf).selected.medianUsd, 36);
  const result = priceHistory(young, history(young, { price: [32, 34] }, [89, 0]), asOf, true);
  assert.equal(result.selected.medianUsd, 32);
});

test('six colors contribute one observed range, with a child selected on comparable demand alone', () => {
  const colors = [49.99, 59.99, 65.99, 65.99, 65.99, 65.99].map((price, i) => ({
    ...listing('color' + i), parent: 'bag', tier: 'direct', price,
    bestSellingVariant: false, monthlySales: 162, origin: { id: 1, path: 'items[' + i + ']' },
  }));
  const plan = (rows) => pricePlan(target, rows, asOf);
  const initial = plan([...colors, ...colors.toReversed()]);
  assert.equal(initial.selected.length, 0);
  assert.equal(initial.observed.count, 1);
  assert.partialDeepStrictEqual(initial.observed.parents[0], {
    lowUsd: 49.99, highUsd: 65.99, band: 'passing', asins: colors.map((x) => x.asin),
  });
  const ranked = colors.map((row, i) => ({ ...row, amzUnit: [100, 500, 200, 50, null, 100][i], amzUnitDate: day(2) }));
  const yellow = ranked[1];
  assert.deepEqual(plan(ranked).selected[0].demand,
    { source: 'amzUnit', units: 500, day: day(2), origin: yellow.origin });
  const choice = (rows) => plan(rows).selected[0]?.asin;
  assert.equal(choice(ranked.toReversed().map((r) => ({ ...r, price: r === yellow ? 10 : null }))), yellow.asin);
  const tie = { ...ranked[0], amzUnit: 500 };
  assert.equal(choice([yellow, tie]), tie.asin);
  assert.equal(choice([{ ...yellow, bestSellingVariant: true }, tie]), yellow.asin);
  assert.equal(choice([{ ...yellow, tier: 'different' }, ranked[0]]), ranked[0].asin);
});

test('date and scope distinguish child purchase floors from representative estimates', () => {
  const peer = { ...listing('other'), parent: 'family', bestSellingVariant: false, amzUnit: 10, amzUnitDate: day(28) };
  const pick = (fields) => pricePlan(target, [{ ...peer, ...fields }], asOf).selected[0];
  assert.equal(pick({}).demand.source, 'amzUnit');
  assert.equal(pick({ amzUnitDate: day(29) }), undefined);
  assert.equal(pick({ amzUnitDate: day(29), bestSellingVariant: true }).demand.source, 'representative_variant');
  assert.equal(pick({ amzUnitDate: day(29), observedAt: asOf + 'T15:59:59Z' }).demand.source, 'amzUnit');
  assert.equal(pick({ amzUnitDate: '2026-12-20T02:00:00+08:00' }).demand.day, asOf);
  assert.equal(pick({ amzUnitDate: '2026-12-19T02:00:00' }), undefined);
  const observedAt = asOf + 'T19:49:17Z';
  assert.equal(pick({ amzUnitDate: day(-1), observedAt }).demand.day, day(-1));
  assert.equal(pick({ amzUnitDate: day(-1), observedAt: asOf + 'T12:00:00Z' }), undefined);
  assert.equal(pick({ amzUnitDate: '2026-12-20T03:49:18+08:00', observedAt }), undefined);
  assert.equal(pick({ amzUnitDate: day(29), observedAt }), undefined);
  for (const amzUnitDate of [day(30), day(-1), null, '2026-02-30']) assert.equal(pick({ amzUnitDate }), undefined);
  for (const amzUnit of [0, 9]) assert.equal(pick({ bestSellingVariant: true, amzUnit }), undefined);
  const missing = { amzUnitDate: null, bestSellingVariant: true, salesOrigin: { id: 2, path: 'items[0]' } };
  assert.deepEqual(pick(missing).demand, {
    source: 'representative_variant', units: 10, day: asOf, origin: missing.salesOrigin,
  });
  assert.equal(pick({ ...missing, monthlySales: 9 }), undefined);
  assert.equal(pick({ ...missing, monthlySalesScope: 'family' }), undefined);
  assert.equal(pick({ ...missing, bestSellingVariant: false }), undefined);
  const ambiguous = { ...peer, amzUnit: null, variations: 6, bestSellingVariant: undefined, monthlySales: 162 };
  const plan = pricePlan(target, [ambiguous], asOf);
  assert.deepEqual(plan.selected, []);
  assert.deepEqual(plan.sifCandidates, [peer.asin]);
  assert.equal(purchaseEvidence({ ...ambiguous, variations: 1 }, asOf).units, 162);
  assert.equal(purchaseEvidence({ ...ambiguous, variations: 1, bestSellingVariant: false }, asOf), null);
  assert.equal(purchaseEvidence({ ...ambiguous, amzUnit: 50 }, asOf).source, 'amzUnit');
});

test('a representative flag cannot qualify an estimate from a different observation', () => {
  const known = { ...listing('B900000001'), parent: 'P900000001', variations: 6, monthlySales: 162 };
  const unknown = { ...known, asin: 'B900000002', parent: 'P900000002', bestSellingVariant: undefined };
  using db = ledger([known, unknown]);
  const second = saveReceipt(db, asOf, 'asin_list',
    { keyword: 'covered bowl', page: { cursor: 0, size: 100 }, orderfield: 'total_units', desc: true },
    { items: [{ ...known, bestSellingVariant: false, monthlySales: 200 },
      { ...unknown, bestSellingVariant: true, monthlySales: undefined }] });
  const pages = [1, second].map((id) => ordinaryPage(db, id).ref);
  const { market } = comparisonRows(db, { pages, asin: target.asin, asOf });
  assert.equal(purchaseEvidence(market.get(unknown.asin), asOf), null);
  const discovery = (fields) => {
    const id = saveReceipt(db, asOf, 'asin_list', { sales: { min: 60 } },
      { dataMode: 'NEAR_30_DAYS', items: [target, { ...unknown, ...fields, price: 99, amzUnit: 50, amzUnitDate: asOf }] });
    const origin = receipt(db, id, 'asin_list').ref;
    const row = comparisonRows(db, { pages, origin, asin: target.asin, asOf }).market.get(unknown.asin);
    assert.equal(row.price, unknown.price);
    return purchaseEvidence(row, asOf);
  };
  assert.equal(discovery({ parent: 'other' }), null);
  assert.equal(discovery({ title: 'different unit' }), null);
  assert.equal(discovery({}).units, 50);
  assert.partialDeepStrictEqual(purchaseEvidence(market.get(known.asin), asOf),
    { source: 'representative_variant', units: 162, origin: { id: 1, path: 'items[1]' } });
});

test('only the exact child and window can supply a displayed SIF purchase floor after ordinary evidence runs out', () => {
  using db = memoryLedger();
  const asin = 'B900000002';
  const params = { country: 'US', asins: [asin], dimension: 'asin', timePieceType: 'latelyDay',
    timePieceValue: '30', pageNum: 1, pageSize: 100 };
  // Redacted five-row response: the requested child ranked third. The
  // snapshot notice and the calendar-month history describe different dates.
  const match = { asin, isVaiant: false, boughtInPastMonth: '200+', snapshotUpdateTime: null };
  const body = {
    hasMore: true, data_notice: 'Data updated through 2026-12-15', boughtHistoryDates: ['2026-11'],
    asins: ['B900000003', 'B900000004', asin, 'B900000005', 'B900000006'].map((id, i) =>
      id === asin ? match : { asin: id, snapshotUpdateTime: null, boughtInPastMonth: i < 2 ? '300+' : null }),
  };
  const read = (raw, query = {}, flags = {}) => {
    const id = saveReceipt(db, asOf, 'ops_get_asin_sales_list', { ...params, ...query }, raw, { provider: 'sif', ...flags });
    return sifPurchase(db, id, asin, asOf);
  };
  const { ref, demand: sifDemand } = read(body, { pageSize: 5 });
  assert.deepEqual(sifDemand, { source: 'sif', units: 200, day: '2026-12-15', display: '200+',
    origin: { id: ref.id, path: 'asins[2].boughtInPastMonth' } });
  const snapshot = (snapshotUpdateTime) => ({ ...match, boughtInPastMonth: '5,000+', snapshotUpdateTime });
  assert.partialDeepStrictEqual(read({ asins: [snapshot('2026-12-19T02:00:00+08:00')] }).demand,
    { units: 5000, display: '5,000+', day: '2026-12-18' });
  assert.equal(read({ ...body, total: 101, page: { truncated: true } }).demand.units, 200);
  const peer = { ...listing(asin), bestSellingVariant: false, sifDemand };
  assert.equal(purchaseEvidence({ ...peer, bestSellingVariant: true }, asOf).source, 'representative_variant');
  assert.equal(purchaseEvidence({ ...peer, amzUnit: 10, amzUnitDate: day(2) }, asOf).source, 'amzUnit');
  const sibling = { ...peer, asin: 'B900000003', sifDemand: null, amzUnit: 100, amzUnitDate: asOf };
  assert.equal(pricePlan(target, [sibling, peer], asOf).selected[0].asin, asin);
  for (const query of [{ asins: [asin, sibling.asin] }, { dimension: 'color' }, { timePieceType: 'month' },
    { timePieceValue: '7' }, { pageNum: 2 }]) assert.equal(read(body, query).demand, null);
  for (const raw of [{ ...body, isParentAsin: true }, { asins: [match, match] }, { asins: [body.asins[0]] },
    { ...body, asins: [{ ...match, truncated: true }] }, { ...body, dataStatus: 'NO_DATA' },
    { ...body, asins: body.asins.slice(0, 2) }, { asins: [match] },
    { asins: [{ asin, boughtInMonth: 3000, pasinBoughtInPastMonth: '5,000+' }] }]) assert.equal(read(raw).demand, null);
  for (const dayValue of [day(30), day(-1), '2026-12-15T17:00:00'])
    assert.equal(read({ ...body, asins: [snapshot(dayValue)] }).demand, null);
  for (const value of ['1K+', '50', 50, '5,00+', null])
    assert.equal(read({ ...body, asins: [{ asin, boughtInPastMonth: value }] }).demand, null);
  assert.equal(read(body, {}, { date: day(1) }).status, 'mismatch');
  assert.equal(read(body, {}, { status: 'failed' }).status, 'failed');
});

test('the family draw is stable before price reads and keeps all visible counterevidence', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    ...listing('p' + i), tier: 'direct', price: i < 12 ? 19.99 : 39.99,
  }));
  const plan = pricePlan(target, rows, asOf);
  assert.partialDeepStrictEqual(plan.observed, { count: 20, below: 12, passing: 8, crossing: 0, missing: 0 });
  const sampled = plan.selected.map((row) => row.asin);
  assert.equal(new Set(sampled).size, 5);
  const gap = { ...listing('gap'), parent: 'family', bestSellingVariant: false, price: 999 };
  const candidates = (...peers) => pricePlan(target, [...peers, gap], asOf).sifCandidates;
  assert.deepEqual(candidates(), ['gap']);
  assert.deepEqual(candidates(rows[0]), ['gap']);
  assert.deepEqual(candidates(...rows.slice(0, 3)), []);
  assert.deepEqual(candidates(...rows.map((r) => ({ ...r, tier: 'different' }))), ['gap']);
  assert.deepEqual(candidates({ ...rows[0], parent: 'family' }), []);
  for (const fields of [{ parent: 'gap' }, { tier: 'different' }, { tier: 'excluded' }, { fulfillment: 'FBM' },
    { clearance: true }, { amzUnit: 0, amzUnitDate: asOf }])
    assert.deepEqual(pricePlan(target, [rows[0], { ...gap, ...fields }], asOf).sifCandidates, []);
  const altered = rows.toReversed().map((row) => ({ ...row, price: sampled.includes(row.asin) ? null : 99 }));
  assert.deepEqual(pricePlan(target, [...altered, ...altered], asOf).selected.map((row) => row.asin), sampled);
  const tiers = rows.slice(0, 11).map((row, i) => ({ ...row, tier: i < 3 ? 'direct' : 'different' }));
  assert.deepEqual(pricePlan(target, tiers, asOf).selected.map((r) => r.tier),
    ['direct', 'direct', 'direct', 'different', 'different']);
  const mixed = pricePlan(target, [
    ...rows.slice(0, 3), { ...rows[0], asin: 'another', price: 29.99 },
    { ...rows[1], asin: 'absent', price: null }, { ...target, asin: 'same-family', price: 1 },
  ], asOf);
  assert.equal(mixed.selected.length, 3);
  assert.partialDeepStrictEqual(mixed.observed, { count: 3, below: 1, passing: 0, crossing: 1, missing: 1 });
  using db = memoryLedger();
  const outsider = rows.find((row) => !sampled.includes(row.asin));
  const id = saveReceipt(db, asOf, 'keepa_trend', { asin: outsider.asin }, history(outsider, { price: [80, 80, 80] }));
  const result = priceFromOriginals(db, target, altered, asOf, { [outsider.asin]: id });
  assert.deepEqual(result.missing, [target.asin, ...sampled]);
  assert.equal(result.status, 'unknown');
});

test('price floor applied per child before an unweighted median and no mixing with the target', () => {
  const option = scenarios(
    { asin: 't', usd: 29 },
    [29.99, 45, 24, null].map((usd, i) => ({ asin: String(i), usd }))
  );
  assert.equal(option.note, '3 款有效参照中，2 款达到售价门槛');
  assert.deepEqual(
    option.options.map((o) => o.saleUsd),
    [37.495]
  );
  assert.equal(scenarios({ usd: null }, []).options.length, 0);
  assert.equal(scenarios({ usd: 29.99 }, [{ usd: 33 }]).options.length, 2);
});

test('all observed quotes, reliable history and passing prices remain separate through original reads', () => {
  using db = memoryLedger();
  const records = {};
  const peers = [24.95, 27.08, 27.54, 32.99, null].map((price, i) => {
    const row = { ...listing('B90000000' + i), tier: 'direct', origin: { id: 8, path: 'items[' + i + ']' } };
    if (price) records[row.asin] = saveReceipt(db, asOf, 'keepa_trend', { asin: row.asin },
      history(row, { price: Array(3).fill(price) }));
    return row;
  });
  const result = priceFromOriginals(db, target, peers, asOf, records);
  assert.partialDeepStrictEqual(result.observed, { count: 5, passing: 5 });
  assert.deepEqual(result.historySummary, { count: 4, passing: 1, medianUsd: 27.31 });
  assert.equal(result.options.length, 1);
  assert.partialDeepStrictEqual(result.options[0], { kind: 'competitor', saleUsd: 32.99, single: true, asins: [peers[3].asin] });
  const selected = result.peers.find((row) => row.asin === peers[3].asin);
  assert.equal(selected.ref.id, records[selected.asin]);
  assert.deepEqual(selected.demand.origin, peers[3].origin);
  assert.deepEqual(result.missing, [target.asin, peers[4].asin]);
  const low = scenarios(null, [{ usd: 21.97 }, { usd: 27.99 }]);
  assert.deepEqual(low.historySummary, { count: 2, passing: 0, medianUsd: 24.98 });
  assert.deepEqual(low.options, []);
});

test('one source per series, gaps and actual coupon days, launch history and recent risk', () => {
  const series = {
    buybox: [null, null, 99],
    price: [50, 40, 40],
    priceList: [50, 50, 50],
    couponHistory: [null, -20, -20],
  };
  const result = priceHistory(target, history(target, series, [89, 29, 0]), asOf).selected;
  assert.deepEqual([result.key, result.medianUsd, result.recentUsd, result.heavy], ['price', 50, 40, true]);
  assert.equal(priceHistory(target, history(target, { price: [50] }, [0]), asOf).selected, null);
  assert.partialDeepStrictEqual(priceHistory(target, history(target, { price: [50, null, 40] }), asOf).selected,
    { count: 89, missingDays: 1, boundsUsd: [50, 50], recovered: true, medianUsd: 50 });
  const gap = priceHistory(target, history(target, { price: [19.99, null, 35.99, 35.99] }, [89, 45, 44, 0]), asOf);
  assert.equal(gap.selected, null);
  assert.partialDeepStrictEqual(gap.snapshots[0], { count: 89, missingDays: 1, boundsUsd: [27.99, 35.99], medianUsd: null });
  assert.deepEqual(scenarios(null, [{ asin: target.asin, usd: gap.selected?.medianUsd }]).options, []);
  const option = (coupons) => {
    const data = history(target, { price: [50, 50, 50], couponHistory: coupons });
    const row = { ...target, usd: 50, history: priceHistory(target, data, asOf) };
    return scenarios(row, []).options[0].coupon;
  };
  assert.deepEqual(option([null, null, null]), { unknown: true });
  assert.deepEqual(option([0, 0, 0]), null);
  assert.deepEqual(option(undefined), { unknown: true });
  assert.equal(priceHistory(target, { ...history(target, series), truncated: true }, asOf).selected, null);
  assert.throws(() => priceHistory(target, { asin: 'wrong' }, asOf));
});

test('only a fixed full-window median recovers a missing span, including low counterevidence', () => {
  // Synthetic daily prices reproduce the six observed counts and bounds.
  const sample = (prices) => priceHistory(target, history(target, { price: prices }, prices.map((_, i) => i)), asOf);
  for (const [count, price] of [[80, 49.99], [69, 29.99], [57, 19.99]]) {
    const { selected } = sample(Array(count).fill(price));
    assert.partialDeepStrictEqual(selected, {
      key: 'price', count, windowDays: 90, missingDays: 90 - count, from: day(count - 1), through: asOf,
      boundsUsd: [price, price], recovered: true, medianUsd: price, couponHistory: 'unknown',
    });
    const peers = scenarios(null, [{ asin: 'peer', usd: selected.medianUsd }]);
    assert.equal(peers.options.length, price < 29.99 ? 0 : 1);
  }
  const range = sample([...Array(39).fill(44.99), ...Array(36).fill(49.99)]);
  assert.equal(range.selected, null);
  assert.partialDeepStrictEqual(range.snapshots[0], {
    count: 75, missingDays: 15, boundsUsd: [44.99, 49.99], recentUsd: 44.99, medianUsd: null, pricingDays: [],
  });
  for (const count of [31, 12, 45]) {
    const gap = sample(Array(count).fill(49.99));
    assert.equal(gap.selected, null);
    assert.equal(gap.snapshots[0].boundsUsd, null);
  }
  assert.deepEqual(sample([...Array(45).fill(30), 31]).snapshots[0].boundsUsd, [30, 30.5]);
});

test('recovery checks one source and UTC day at a time, preserving dated net and gross evidence', () => {
  const offsets = Array.from({ length: 46 }, (_, i) => i + 1);
  const data = history(target, {
    buybox: [...Array(46).fill(40), 99, 99],
    price: Array(48).fill(70),
    priceList: Array(48).fill(50),
    couponHistory: Array(48).fill(-20),
  }, [...offsets, 10, -1]);
  data.ts[9] += 3600;
  data.ts[46] *= 1000; // Earlier, same UTC day, in milliseconds.
  const report = priceHistory({ ...target, coupon: '50%' }, data, asOf);
  assert.partialDeepStrictEqual(report.selected, {
    key: 'buybox', count: 46, recovered: true, medianUsd: 40, heavy: true, through: day(1), recentDays: 29,
  });
  const offer = scenarios({ asin: target.asin, usd: 40, history: report }, []).options[0];
  assert.equal(offer.coupon.listUsd, 50);
  assert.ok(offer.coupon.evidence[0].points.every((p) =>
    p.day < asOf && p.day >= day(46) && p.gross === 50 && p.net === 40 && p.coupon));
  assert.equal(priceHistory(target, { ...data, page: { truncated: true } }, asOf).selected, null);
  const sparse = history(target, { buybox: [50, 50, 50] }, [80, 60, 60]);
  assert.equal(priceHistory(target, sparse, asOf).snapshots[0].count, 2);
  data.series.buybox[1] = null;
  assert.equal(priceHistory(target, data, asOf).selected.key, 'price');
});

function ledger(others = []) {
  const db = memoryLedger();
  const add = (tool, body, params, status = 'completed') => saveReceipt(db, asOf, tool, params, body, { status });
  const params = { keyword: 'bowl with lid', page: { cursor: '0', size: 100 }, orderfield: 'total_units', desc: true };
  add('asin_list', { items: [target, ...others] }, params);
  add('keepa_trend', history(target, { buybox: [45, 46, 47] }), { asin: target.asin });
  add('asin_list', { items: [] }, params);
  add('asin_list', { items: [] }, params, 'failed');
  add('asin_list', { items: [target] }, { ...params, sales: { min: 50 } });
  return db;
}

test('request failure, valid empty, filtered discovery, tampering, missing fields and zero', () => {
  using db = ledger();
  assert.deepEqual(ordinaryPage(db, 3).rows, []);
  assert.throws(() => ordinaryPage(db, 4), /未成功/);
  assert.throws(() => ordinaryPage(db, 5), /无发现筛选/);
  db.exec("UPDATE api_request_ledger SET response_payload_json='{}' WHERE rowid=1");
  assert.throws(() => receipt(db, 1, 'asin_list'), /摘要/);
  assert.deepEqual(field({ a: 0 }, 'a', true), { status: 'observed', value: 0 });
  assert.equal(field({}, 'a', true).status, 'missing');
  assert.equal(field({}, 'a', false).status, 'not_requested');
});

test('answer binds version, literal and same originals, duplicate returns present state', () => {
  const peer = listing('B900000004');
  const extra = { ...listing('B900000005'), title: 'Replacement lid only', bestSellingVariant: false };
  using main = ledger([peer, extra]);
  using db = progress(':memory:');
  const first = current(begin(db, main, { asin: target.asin, pages: [1] }));
  const spec = {
    ...purpose,
    id: first.id,
    question: first.question,
    description: 'bowl + lid',
    components: [{ id: 'bowl', perSet: 1 }],
    text: 'with lid',
    reason: 'matched',
  };
  assert.throws(() => submit(db, main, { ...spec, text: 'three bowls' }));
  const next = current(submit(db, main, spec));
  assert.throws(() => submit(db, main, { ...spec, description: 'new' }));
  const result = submit(db, main, {
    id: first.id,
    question: next.question,
    comparables: [
      { asin: peer.asin, tier: 'direct', text: 'with lid', reason: 'same size and contents' },
      { asin: extra.asin, tier: 'excluded', text: 'lid only', reason: 'no bowl' },
    ],
    packaging: [],
    reason: 'one equivalent set',
    records: { [target.asin]: 2 },
  });
  assert.equal(result.step, 'sourcing');
  assert.deepEqual(result.prices.peers.map((row) => row.asin), [peer.asin]);
  assert.equal(result.prices.options[0].saleUsd, 45);
  assert.deepEqual(submit(db, main, spec), get(db, first.id));
  assert.equal(db.prepare('SELECT count(*) n FROM answers').get().n, 2);
});

test('adopting an existing history preserves its slot even across an explicit pricing reset', () => {
  const peer = listing('B900000007');
  using main = ledger([peer]);
  using db = progress(':memory:');
  const low = saveReceipt(main, asOf, 'keepa_trend', { asin: peer.asin }, history(peer, { price: [21, 21, 21] }));
  const others = Array.from({ length: 5 }, (_, i) => listing('B90000001' + i));
  const page = saveReceipt(main, asOf, 'asin_list',
    { keyword: 'sealed bowl', page: { cursor: 0, size: 100 }, orderfield: 'total_units', desc: true },
    { items: others });
  let card = begin(db, main, { asin: target.asin, pages: [1] });
  const answer = (fields) => card = submit(db, main, {
    id: card.id, question: current(card).question, packaging: [], reason: 'verify lid', ...fields,
  });
  answer({ ...purpose, text: 'with lid', description: 'bowl + lid', components: [{ id: 'bowl', perSet: 1 }] });
  const first = { asin: peer.asin, tier: 'different', reason: 'similar size' };
  const direct = { asins: others.map((p) => p.asin), tier: 'direct', reason: 'matching sizes' };
  answer({ comparables: [first], records: { [peer.asin]: low } });
  answer({ correct: 'pricing', reason: 'recheck the same set' });
  answer({ pages: [page], comparables: [first, direct] });
  assert.deepEqual(card.prices.peers.map((p) => [p.asin, p.usd]), [[peer.asin, 21]]);
  answer({ correct: 'pricing', reason: 'the original is a replacement part' });
  answer({ comparables: [{ ...first, tier: 'excluded', reason: 'lid only' }, direct] });
  assert.equal(card.prices.peers.length, 4);
  assert.ok(card.prices.peers.every((p) => p.asin !== peer.asin && p.status === 'not_requested'));
});

test('a clearance target cannot be used for the sale price, whether marked on the original or identified later', () => {
  for (const fromPage of [true, false]) {
    using main = ledger();
    using db = progress(':memory:');
    if (fromPage) {
      const body = { items: [{ ...target, clearance: true }] };
      main
        .prepare('UPDATE api_request_ledger SET response_payload_json=?, payload_sha256=? WHERE rowid=5')
        .run(JSON.stringify(body), digest(body));
    }
    const { id, question } = current(begin(db, main, { asin: target.asin, pages: [1], origin: 5 }));
    const priced = current(
      submit(db, main, {
        ...purpose,
        id,
        question,
        description: 'bowl',
        components: [{ id: 'bowl', perSet: 1 }],
        text: 'bowl',
        reason: 'one',
      })
    );
    const next = submit(db, main, {
      id,
      question: priced.question,
      comparables: [],
      packaging: [],
      records: { [target.asin]: 2 },
      clearance: !fromPage,
      reason: 'clearance',
    });
    assert.deepEqual(next.prices.options, []);
    assert.equal(next.step, 'pricing');
  }
});

test('a discovery target can be absent from the ordinary page, a new kit cannot inherit its quotation', () => {
  using main = ledger();
  using db = progress(':memory:');
  const start = { asin: target.asin, origin: 5 };
  const card = current(begin(db, main, start));
  const bind = {
    ...purpose,
    id: card.id,
    question: card.question,
    description: 'bowl + lid',
    components: [{ id: 'bowl', perSet: 1 }],
    text: 'with lid',
    reason: 'one',
  };
  const price = current(submit(db, main, bind));
  const data = {
    id: card.id,
    question: price.question,
    comparables: [],
    packaging: [],
    records: { [target.asin]: 2 },
    reason: 'none',
  };
  assert.throws(() => submit(db, main, { ...data, pages: [1, 3] }), /重复/);
  const ordered = current(submit(db, main, { ...data, pages: [3] }));
  assert.equal(ordered.step, 'sourcing');
  const change = { id: card.id, question: ordered.question, correct: 'spec', reason: 'different kit' };
  const replacement = submit(db, main, change);
  assert.equal(replacement.version, 2);
  assert.equal(replacement.step, 'spec');
  assert.equal(replacement.prices, undefined);
  assert.deepEqual(submit(db, main, change), replacement);
  assert.equal(current(get(db, card.id)).question, null);
  assert.equal(get(db, card.id).prices.options[0].saleUsd, 45);
});

test('an existing listing gate needs a scoped own-label judgment, which is lost when the kit changes', () => {
  using main = ledger();
  using db = progress(':memory:');
  const { asin } = target;
  const restrictions = saveReceipt(main, asOf, 'sp_api_read_only',
    { endpoint: 'listingsRestrictions_getListingsRestrictions', parameters: { asin, conditionType: 'new_new' } },
    { restrictions: [{ reasons: [{ reasonCode: 'NOT_ELIGIBLE', message: 'This product has other listing limitations.' },
      { message: 'You need approval to list in this brand.' }] }] }, { provider: 'sp_api' });
  let card = begin(db, main, { asin, origin: 5 });
  const answer = (data) => card = submit(db, main, { id: card.id, question: current(card).question, ...data });
  answer({ ...purpose, text: 'Large bowl', description: target.title, reason: 'matching lid',
    components: [{ id: 'kit', perSet: 1 }], terms: { restrictions } });
  assert.equal(accessReady(card), false);
  const listing = { id: restrictions, status: 'own_label', reason: 'gate covers this ASIN and its brand, new unbranded mold' };
  assert.throws(() => answer({ listing: { ...listing, id: restrictions + 1 } }), /原件/);
  assert.throws(() => answer({ listing: { ...listing, status: 'conditional' } }), /公开/);
  answer({ listing });
  assert.equal(accessReady(card), true);
  answer({ comparables: [], packaging: [], records: { [asin]: 2 }, reason: 'target only' });
  answer({});
  assert.equal(card.facts.restriction.decision.id, restrictions);
  answer({ correct: 'spec', reason: 'larger size' });
  assert.equal(card.access, undefined);
  assert.equal(accessReady({ ...card, mode: 'selection' }), false);
});

test('a confirmed product prohibition ends immediately, brand approval permits early target sourcing with open comparison', () => {
  for (const ban of [true, false]) {
    using main = ledger();
    using db = progress(':memory:');
    const { asin } = target;
    const message = ban ? 'This product type is prohibited.' : 'Brand approval required.';
    const restrictions = saveReceipt(main, asOf, 'sp_api_read_only',
      { endpoint: 'listingsRestrictions_getListingsRestrictions', parameters: { asin, conditionType: 'new_new' } },
      { restrictions: [{ reasons: [{ message }] }] }, { provider: 'sp_api' });
    let card = begin(db, main, { asin, origin: 5 });
    const reply = (data) => card = submit(db, main, { id: card.id, question: current(card).question, ...data });
    reply({ ...purpose, text: 'Large bowl', description: target.title, reason: 'matching lid', components: [{ id: 'kit', perSet: 1 }],
      terms: { restrictions } });
    if (ban) {
      assert.deepEqual([card.step, card.outcome, card.prices], ['closed', 'prohibited', undefined]);
      continue;
    }
    assert.equal(card.access.status, 'brand_only');
    const pricing = { comparables: [], packaging: [], records: { [asin]: 2 }, reason: 'target only' };
    reply(pricing);
    assert.deepEqual([card.step, card.pendingComparison], ['sourcing', true]);
    reply({});
    assert.ok(card.missing.some((gap) => gap.includes('普通产品词')));
    reply({ pages: [3], reuse: card.pricingQuestion, reason: 'empty page' });
    assert.deepEqual([card.step, card.pendingComparison, card.terms.restrictions], ['sourcing', false, restrictions]);
  }
});
