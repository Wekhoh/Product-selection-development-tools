import test from 'node:test';
import assert from 'node:assert/strict';
import { score, compareCards, launches, trafficSource } from './score.mjs';
import { evidenceDay } from '../src/utils/dates.mjs';

const scenario = [{ margin: 0.3, contributionUsd: 10 }];
const grade = (points) => ({ points, source: 'original' });
const result = (evidence) => score(scenario, evidence);
const item = (evidence, id) => result(evidence).items[id - 1];
const primary = {
  asins: ['target'],
  variationscope: 'CURRENT',
  dataRange: 'LAST_30_DAYS',
  items: [{ trafficShare: 0.8 }],
};
const base = { asin: 'old', parent: 'old', availableDate: '2025-12-01', monthlySales: 100, sameType: true };
const launch = (asin, monthlySales, reviewCount) => ({
  asin,
  parent: asin,
  availableDate: '2026-12-14',
  sameType: true,
  monthlySales,
  reviewCount,
});
const market = (...rows) => ({ asOf: '2026-12-19', ordinary: [base, ...rows], complete: true });
const natural = (asin, ratio) => ({
  asin,
  listing_search: false,
  window_type: 'latelyday',
  window_value: 30,
  overview: { nf: { ratio } },
});
const category = {
  categoryId: 'path',
  sampleStatus: 'OK',
  sampleProducts: 100,
  dataRange: 'LAST_30_DAYS',
  totalSales: 100000,
  competition: 0.4,
  brandConcentration: 0.4,
  sellerConcentration: 0.4,
  newCount: 20,
  newSalesRatio: 0.2,
  newAvgSales: 1000,
};

test('all 21 supported items reach exactly 100 with native fields and permitted judgements', () => {
  const evidence = {
    asin: 'target',
    traffic: { sellerSprite: primary },
    bids: [{ keyword: 'item', exactPpc: 0.5 }],
    nodeIdPath: 'path',
    category,
    returnRate: 0.02,
    market: market(launch('a', 100, 10), launch('b', 100, 0)),
    exposure: [natural('a', 0.7), natural('b', 1)],
    judgements: {
      5: grade(6),
      6: { level: 3, source: 'entries' },
      14: grade(4),
      15: grade(1),
      17: grade(2),
      18: grade(2),
      19: grade(1),
      20: grade(3),
      21: grade(2),
    },
  };
  const full = score([{ margin: 0.5, contributionUsd: 20 }], evidence);
  assert.equal(full.items.length, 21);
  assert.equal(full.covered, 100);
  assert.equal(full.exact.lower, '100/1');
  assert.equal(full.exact.upper, '100/1');
  assert.deepEqual(JSON.parse(JSON.stringify(full)).items, full.items);
  assert.equal(result().covered, 30);
  assert.equal(item({ judgements: { 20: grade(1) } }, 20).points, 1);
  assert.equal(item({ judgements: { 20: grade(2) } }, 20).points, null);
  assert.equal(item({ judgements: { 21: grade(0) } }, 21).points, 0);
  assert.equal(item({ judgements: { 21: { points: 2 } } }, 21).points, null);
});

test('paired profit floors use one scenario and exact fractions survive persistence', () => {
  const paired = score([
    { margin: 0.4, contributionUsd: 3 },
    { margin: 0.3, contributionUsd: 20 },
  ]);
  assert.equal(paired.lower, 17.7);
  assert.equal(paired.upper, 19);
  assert.deepEqual(
    paired.items.slice(0, 2).map((row) => row.points),
    [16.5, 1.2]
  );
  const exact = score([{ margin: 1 / 3, contributionUsd: 0, exact: { margin: '1/3' } }]);
  assert.equal(exact.exact.lower, '77/6');
  assert.throws(() => score([]));
  const rejected = { margin: 0.55, contributionUsd: 41, applicable: false };
  assert.throws(() => score([rejected]), /适用于同套/);
  const supported = score([rejected, ...scenario]);
  assert.deepEqual(supported.exact, result().exact);
  assert.deepEqual(supported.scenarios.map((s) => s.index), [1]);
});

test('bid prices ignore traffic mix and do not reuse raised, phrase or broad quotes', () => {
  const row = { keyword: 'direct', exactPpc: 0.81 };
  const combined = result({
    bids: [row],
    asin: 'target',
    traffic: { sellerSprite: primary },
    judgements: { 6: { source: 'entries', level: 1 } },
  });
  assert.equal(combined.items[2].points, 8.76);
  assert.equal(combined.exact.lower, '2057/75');
  assert.equal(item({ bids: [row] }, 6).points, null);
  const term = {
    keyword: 'one',
    month: '202611',
    exactPpc: 1,
    searchVolume: 300,
    supporting_signals: { cpc_fixed_exact: 2, cpc_raise_exact: 5 },
  };
  const other = { keyword: 'two', month: '202611', exactPpc: 0.5, searchVolume: 100 };
  const price = (...bids) => result({ bids }).bid.price;
  assert.equal(price(term, other), 1.25);
  assert.equal(price(term, { ...other, month: '202610' }), null);
  assert.equal(price(term, { ...other, searchVolume: null }), 1);
  assert.equal(price({ ...term, searchVolume: null }, row), null);
  assert.equal(price({ ...term, searchVolume: 0 }, { ...other, searchVolume: 0 }), null);
  const missing = { keyword: 'unknown', supporting_signals: { cpc_raise_exact: 1 } };
  assert.equal(price(term, missing), null);
  assert.equal(result({ bids: [term, missing], remainingRepresentative: true }).bid.price, 1.5);
});

test('entry structure uses single child or matched member only, fallback cannot mix sources', () => {
  const sif = {
    asin: 'target',
    listing_search: false,
    time_type: 'lately',
    time_value: 30,
    top_keywords: [{ traffic_share: 0.1 }],
  };
  const source = (sellerSprite, fallback = sif) =>
    trafficSource({ asin: 'target', traffic: { sellerSprite, sif: fallback } });
  assert.equal(source(primary), 'sellerSprite');
  const grouped = { ...primary, asins: ['target', 'other'] };
  assert.equal(source(grouped), 'sif');
  assert.equal(source({ ...primary, items: [] }), 'sif');
  assert.equal(source(undefined), null);
  assert.equal(source({ ...primary, marketplace: 'CA' }), null);
  assert.equal(
    source({ ...grouped, items: [{ matchedAsins: [{ asin: 'target', trafficShare: 0.1 }] }] }),
    'sellerSprite'
  );
  assert.equal(source({ ...primary, items: [{ trafficShare: 0 }] }, { ...sif, listing_search: true }), null);
});

test('cohort report uses native fractions and actual denominator, with independent missing fields', () => {
  const body = {
    ...category,
    totalSales: 42400,
    competition: 0.513,
    brandConcentration: 0.5709,
    sellerConcentration: 0.5706,
    newSalesRatio: 0.0292,
    newCount: 6,
  };
  const evidence = { nodeIdPath: 'path', category: body, returnRate: 0.065818 };
  const output = result(evidence);
  assert.deepEqual(
    [4, 7, 8, 9, 10, 11, 16].map((id) => output.items[id - 1].points),
    [2.7466666666666666, 2.1525, 1.71825, 2.294, 0.9, 0.292, 2.68364]
  );
  assert.equal(item({ ...evidence, nodeIdPath: 'other' }, 4).points, null);
  const missing = { ...evidence, category: { ...body, sellerConcentration: undefined } };
  assert.equal(item(missing, 9).points, null);
  assert.equal(item(missing, 4).points, output.items[3].points);
  const small = { ...body, sampleProducts: 50 };
  assert.equal(item({ ...evidence, category: small }, 10).points, null);
  assert.equal(item({ ...evidence, category: { ...small, fullCoverage: true } }, 10).points, 1.8);
  assert.equal(item({ ...evidence, category: { ...body, totalSales: 0 } }, 11).points, null);
  assert.equal(evidenceDay('2026-12-28T03:48:00+08:00'), '2026-12-27');
  assert.equal(evidenceDay('2026-12-27T19:00:00-07:00'), '2026-12-28');
  assert.equal(evidenceDay('2026-12-28'), '2026-12-28');
  assert.equal(evidenceDay('2026-12-28T03:48:00'), null);
  assert.equal(evidenceDay('2026-02-30T00:01:00Z'), null);
});

test('independent launch pair sets both items, including a partial half point once', () => {
  const sample = market(launch('c', 90, 1), launch('b', 90, 1), launch('a', 90, 1));
  const evidence = {
    market: sample,
    exposure: [natural('c', 0.9), natural('a', 0.7), { ...natural('b', 1), listing_search: true }],
  };
  const output = result(evidence);
  assert.deepEqual(
    output.market.selected.map((row) => row.asin),
    ['a', 'b']
  );
  assert.equal(output.items[11].points, 4);
  assert.equal(output.items[12].points, 0.5);
  assert.equal(output.items[12].status, 'partial');
  assert.equal(output.covered, 34.5);
  assert.equal(output.lower, 19.5);
  assert.equal(output.upper, 19.5);
  assert.equal(item({ market: sample }, 13).points, null);
  assert.equal(item({ market: market() }, 13).points, 0);
});

test('conflicting dates for one child stay pending, an independently old sibling excludes the family', () => {
  const child = { ...launch('a', 85, 1), availableDate: '2026-10-12' };
  const older = { ...child, availableDate: '2025-10-12' };
  for (const sample of [market(child, older), { ...market(older), supplement: [child] }]) {
    const output = result({ market: sample });
    assert.deepEqual(output.market.pending, ['a']);
    assert.deepEqual(
      output.items.slice(11, 13).map((row) => row.points),
      [null, null]
    );
  }
  const sibling = { ...older, asin: 'other', sameType: false };
  const known = result({ market: market(child, older, sibling) });
  assert.deepEqual(
    known.items.slice(11, 13).map((row) => row.points),
    [0, 0]
  );
  const partial = result({ market: market(child, older, launch('b', 100, 1)), exposure: [natural('b', 0.7)] });
  assert.deepEqual(
    partial.items.slice(11, 13).map((row) => [row.status, row.points]),
    [
      ['partial', 2],
      ['partial', 0.5],
    ]
  );
  const valid = { market: market(child, { ...child }, { ...sibling, availableDate: null }) };
  assert.deepEqual(
    launches(valid).selected.map((row) => [row.asin, row.days]),
    [['a', 68]]
  );
  assert.deepEqual(launches(valid), result(valid).market);
});

test('the newest complete observation wins before family selection, true conflicts stay local', () => {
  const old = { ...launch('a', 319, 19), observedAt: '2026-12-18T01:00:00Z', monthlySalesScope: 'representative_variant' };
  const fresh = { ...old, monthlySales: 310, observedAt: '2026-12-19T11:00:00+08:00' };
  const partial = { ...old, monthlySales: 400, reviewCount: null, observedAt: '2026-12-19T04:00:00Z' };
  for (const rows of [[old, fresh, partial], [partial, fresh, old]]) {
    const cohort = launches({ market: market(...rows) });
    assert.deepEqual(cohort.pending, []);
    assert.deepEqual(cohort.selected.map((r) => [r.asin, r.sales, r.ratings]), [['a', 310, 19]]);
  }
  const sibling = { ...old, asin: 'b', monthlySales: 315, reviewCount: 25 };
  assert.equal(launches({ market: market(old, sibling, fresh) }).selected[0].asin, 'b');
  const independent = launch('c', 85, 1);
  for (const patch of [{ parent: 'different' }, { monthlySalesScope: 'parent' }, { observedAt: old.observedAt }]) {
    const evidence = { market: market(old, { ...fresh, ...patch }, independent) };
    assert.equal(item(evidence, 12).status, 'partial');
    assert.deepEqual(launches(evidence).selected.map((r) => r.asin), ['c']);
  }
});

test('ordinary median excludes own family, does not grow with supplement, no extrapolation', () => {
  const sample = market(launch('a', 50, 10), { ...launch('b', 1500, 2), sameType: false });
  sample.supplement = [launch('c', 300, 80), launch('d', 70, 4), { ...base, asin: 'old-sibling', parent: 'd' }];
  const output = result({ market: sample });
  assert.deepEqual(
    output.market.selected.map((row) => [row.asin, row.reference, row.points]),
    [
      ['a', 100, 1.5],
      ['c', 75, 0.5],
    ]
  );
  assert.equal(output.items[11].points, 2);
  assert.equal(item({ market: { ...sample, ordinary: [launch('a', 50, 10)], supplement: [] } }, 12).points, null);
  assert.equal(item({ market: market(launch('a', 50, undefined)) }, 12).points, null);
  assert.equal(item({ market: market(launch('a', 50, 1), launch('a', 50, 80)) }, 12).points, null);
  const decision = market(launch('x', 100, 1), launch('y', 100, 2));
  decision.pages = [{ keyword: 'first', hasMore: true, tailUnits: 20 }];
  assert.deepEqual(result({ market: decision }).market.supplement, []);
  assert.equal(item({ market: { ...decision, pages: [{ keyword: 'first', hasMore: true }] } }, 12).points, null);
});

test('exact earned lower, lower margin and ID in order, never covered weight', () => {
  const card = (id, margin, evidence) => {
    const scenarios = [{ margin, contributionUsd: 0 }];
    return JSON.parse(JSON.stringify({ id, scenarios, score: score(scenarios, evidence) }));
  };
  const a = card('a', 0.6),
    b = card('b', 0.6, { judgements: { 20: grade(0) } });
  const c = card('c', 0.7),
    d = card('d', 0.5, { judgements: { 20: grade(1) } });
  assert.deepEqual(
    [b, a, c, d].sort(compareCards).map((x) => x.id),
    ['d', 'c', 'a', 'b']
  );
  a.score.exact.lower = '2200000000000000001/100000000000000000';
  assert.ok(compareCards(a, c) < 0);
});
