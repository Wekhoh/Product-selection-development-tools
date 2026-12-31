import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryLedger, saveReceipt } from './ledger.fixture.mjs';
import { research, checkResearchRead, researchStatus } from './assessment.mjs';
import { ordinaryPage, receipt } from './receipts.mjs';
import { batchResearch, current, get, progress, submit } from './progress.mjs';
import { costFacts } from './cost.mjs';
import { US } from '../src/adapters/sp-api.mjs';

const asin = 'B000000001',
  parent = 'B000000002',
  peer = 'B000000003',
  other = 'B000000004',
  day = '2026-12-20';
const keyword = 'tool stand',
  nodeIdPath = '10:20:30';
const listing = (id, units, age = '2025-12-10') => ({
  asin: id,
  parent: id === asin ? parent : id,
  title: 'Tool stand',
  nodeIdPath,
  monthlySales: units,
  availableDate: age,
  bestSellingVariant: true,
  monthlySalesScope: 'representative_variant',
  reviewCount: 3,
});
const page = { keyword, orderfield: 'total_units', desc: true, page: { size: 100, cursor: '0' } };
const categoryTool = 'category_report_detail';
const categoryQuery = {
  datarange: 'LAST_30_DAYS', samplecount: 100, topn: 10, newreleasenum: 3, node_paths: [nodeIdPath],
};
const categorySample = {
  categoryId: nodeIdPath, dataRange: 'LAST_30_DAYS', sampleProducts: 100, sampleStatus: 'OK',
  periodStart: '2026-11-21', periodEnd: day,
};
const primary = 'keyword_asin_list', fallbackTool = 'market_get_asin_keyword_signals';
const signals = { asin, listingSearch: false, time_type: 'lately', time_value: '30' };
const seller = 'keyword_batch_info', promotion = 'market_assess_keyword_promotion';
const exposureTool = 'ops_get_listing_traffic_overview';
const exposureQuery = (asin, days = '30') => ({
  asin, timePieceType: 'latelyDay', timePieceValue: days, isListingSearch: false,
});
const sif = { provider: 'sif' };
const source = (kind, locator) => ({
  kind,
  day,
  url: 'https://example.org/' + kind,
  text: 'Relevant excerpt',
  locator,
});
const ordinarySample = {
  page: { hasMore: false },
  items: [listing(asin, 100), listing(peer, 85, '2026-10-13'), listing(other, 85, '2026-10-12')],
};
function fixture(t, sample = ordinarySample, options) {
  const ledger = memoryLedger();
  t.after(() => ledger.close());
  const add = (tool, params, body, options) => saveReceipt(ledger, day, tool, params, body, options);
  const traffic = (items, patch, options) => add(primary, { asins: [asin], variationScope: 'CURRENT' },
    { dataRange: 'LAST_30_DAYS', items, ...patch }, options);
  const expose = (child, ratio) => add(exposureTool, exposureQuery(child), { overview: { nf: { ratio } } }, sif);
  const id = add('asin_list', page, sample, options);
  const original = ordinaryPage(ledger, id);
  const state = {
    asin,
    version: 1,
    asOf: day,
    spec: { asin, version: 1 },
    step: 'research',
    supply: { action: 'continue' },
    target: original.rows.find((row) => row.asin === asin),
    pages: [original.ref],
    facts: { asin, returnRate: 0.05 },
    scenarios: [{ saleUsd: 40, margin: 0.3, contributionUsd: 10, meetsFloor: true, returnRate: 0.05 }],
  };
  const checks = {
    asin,
    version: 1,
    rights: {
      complete: true,
      status: 'clear',
      feature: 'mounting legs',
      points: 3,
      sources: [source('design', 'Fig. 1'), source('function', 'Claim 1')],
      inapplicable: { mark: 'plain article, unbranded' },
    },
    access: { complete: true, status: 'clear', feature: 'adult workshop tool', points: 2, sources: [source('access')] },
  };
  const answer = { entryReason: 'buyers need a stand', counterEvidence: 'some prefer clips', checks };
  const run = (fields = {}, db = ledger) => research(state, { ...answer, ...fields }, db);
  const ask = (tool, params, evidence, reuse) => checkResearchRead(ledger, state, { tool, params, evidence }, reuse);
  return { add, traffic, expose, ask, state, checks, run, id, ledger };
}
const item = (result, id) => result.score.items[id - 1].points;
const grade = (points, source = 'target') => ({ points, source, reason: 'documented geometry' });
const entry = (id, tool, evidence) => ({ id, tool, evidence, step: 'research' });
const trafficGrade = { source: 'traffic', level: 3, reason: 'direct use, brand demand may not transfer' };

test('profit and exclusion stop before opening any scoring originals', (t) => {
  const { state, checks, run } = fixture(t);
  const noReads = { prepare: () => assert.fail('premature ledger read') };
  const evaluate = () => run({ reviews: [42] }, noReads);
  state.supply.action = 'stop';
  assert.throws(evaluate, /盈利/);
  state.supply.action = 'continue';
  state.scenarios[0].meetsFloor = false;
  assert.throws(evaluate, /盈利/);
  state.scenarios[0].meetsFloor = true;
  checks.access.complete = false;
  assert.equal(evaluate().risk, 'pending');
  checks.rights.status = 'confirmed';
  assert.equal(evaluate().outcome, 'excluded');
  checks.version = 2;
  assert.equal(evaluate().risk, 'pending');
  checks.version = 1;
  checks.rights.status = 'clear';
  checks.access.status = 'prohibited';
  assert.equal(evaluate().outcome, 'excluded');
});

test('public checks, red warning, and the two grade decisions remain separate', (t) => {
  const { checks, run } = fixture(t);
  assert.equal(run().risk, 'ordinary');
  checks.rights.points = 1;
  assert.equal(item(run(), 20), null);
  Object.assign(checks.rights, { remaining: 'internal_structure', check: 'inspect attachment' });
  assert.equal(item(run(), 20), 1);
  Object.assign(checks.rights, { status: 'suspected', kind: 'design', highlySimilar: true,
    identifier: 'D123', risk: 'matching layout', points: 0 });
  checks.access.points = 0;
  const red = run();
  assert.equal(red.risk, 'red');
  assert.equal(red.step, 'blind');
  assert.equal(item(red, 20), 0);
  assert.equal(item(red, 21), 0);
  checks.rights.points = 3;
  delete checks.access.points;
  const unknown = run({ judgements: { 20: grade(3), 21: grade(2) } });
  assert.equal(unknown.risk, 'red');
  assert.equal(item(unknown, 20), null);
  assert.equal(item(unknown, 21), null);
  checks.access.unresolvedMandatory = true;
  assert.equal(run().risk, 'pending');
  checks.access.unresolvedMandatory = false;
  checks.access.status = 'conditional';
  assert.equal(run().risk, 'pending');
  checks.access.path = 'same model lab test before listing';
  assert.equal(run().risk, 'red');
  checks.access.status = 'no_path';
  assert.equal(run().outcome, 'excluded');
  checks.access.status = 'clear';
  checks.rights.sources[0].day = '2026-12-21';
  assert.equal(run().risk, 'pending');
  checks.rights.sources[0] = source('design');
  assert.equal(run().risk, 'pending');
});

test('own-label supply, surviving design, functional and retained mark concerns have separate evidence and grades', (t) => {
  const { state, checks, run } = fixture(t);
  const { rights } = checks;
  state.facts.restriction = { status: 'brand_only' };
  assert.equal(item(run(), 20), 3);
  rights.removableMark = { feature: 'supplier tag', source: 'selected SKU photo', check: 'verify unbranded MOQ and cost' };
  const removable = run();
  assert.deepEqual([removable.risk, item(removable, 20), item(removable, 21)], ['ordinary', null, 2]);
  Object.assign(rights, { remaining: 'neutral_packaging', points: 1, check: 'check the box' });
  assert.equal(item(run(), 20), null);
  delete rights.removableMark;
  assert.equal(item(run(), 20), 1);
  Object.assign(rights, { status: 'suspected', kind: 'function', identifier: 'US example', points: 0,
    risk: 'same pivot and lock', check: 'compare the independent claim against the actual mechanism' });
  function expectRedWithoutGrade() {
    const result = run();
    assert.equal(result.risk, 'red');
    assert.equal(item(result, 20), null);
  }
  expectRedWithoutGrade();
  rights.sources[1] = { ...source('function'), noMatch: 'no matching claim' };
  assert.equal(run().risk, 'pending');
  rights.kind = 'design';
  expectRedWithoutGrade();
  for (const kind of ['mark', 'artwork']) {
    rights.kind = kind;
    delete rights.retained;
    rights.sources.push(source(kind, 'original emblem'));
    assert.equal(run().risk, 'pending');
    rights.retained = 'the molded emblem remains even with an independent label';
    expectRedWithoutGrade();
  }
  checks.access.unresolvedMandatory = true;
  assert.equal(run().risk, 'pending');
  rights.status = 'confirmed';
  assert.equal(run().outcome, 'excluded');
});

test('target low-star text only, child then parent once, purchase provenance, no reviewer identity', (t) => {
  const { add, run } = fixture(t);
  const first = add('asin_review_list', { asin, star: [1, 2, 3] }, { allStarsDone: false, reviews: [] });
  const row = {
    asin,
    parent,
    market: 'US',
    star: 2,
    reviewId: 'one',
    verified: true,
    vine: false,
    authorVerified: false,
    content: 'Pins too short',
    author: 'private name',
  };
  const second = add(
    'asin_review_list',
    { asin: parent },
    {
      allStarsDone: true,
      reviews: [
        row,
        row,
        { ...row, reviewId: 'two', vine: true },
        { ...row, reviewId: 'three', authorVerified: true, verified: false },
        { ...row, reviewId: 'four', verified: null, authorVerified: true },
        { ...row, reviewId: 'five', asin: 'another' },
        { ...row, reviewId: 'six', star: 4 },
        { ...row, reviewId: 'seven', content: '' },
        { ...row, reviewId: 'eight', date: '2027-01-01' },
        { ...row, reviewId: 'nine', childAsin: 'B000000009', skus: ['Size: Single'] },
      ],
    }
  );
  const result = run({
    reviews: [first, second],
    judgements: {
      14: { ...grade(3, 'reviews'), reviewIds: ['one'] },
      15: grade(1, 'supplier'),
      17: grade(2),
      18: grade(1),
      19: { ...grade(0.5, 'reviews'), reviewIds: ['nine'] },
    },
  });
  assert.deepEqual(
    result.feedback.rows.map((r) => r.purchase),
    ['verified', 'vine', 'direct', 'unknown']
  );
  assert.equal(result.evidenceRefs[14][0].path, 'reviews[0]');
  assert.equal(result.evidenceRefs[14][0].id, second);
  assert.ok(!JSON.stringify(result).includes('private name'));
  assert.deepEqual(
    [14, 15, 17, 18, 19].map((id) => item(result, id)),
    [3, null, null, null, null]
  );
  assert.throws(() => run({ reviews: [first, second, second] }), /补一次/);
  assert.throws(() => run({ reviews: [second] }), /目标款/);
  assert.equal(run().feedback.status, 'not_requested');
  const empty = add('asin_review_list', { asin }, { reviews: [], allStarsDone: true });
  assert.equal(run({ reviews: [empty] }).feedback.status, 'empty');
  assert.throws(() => run({ reviews: [empty, second] }), /补查条件/);
  const failed = add('asin_review_list', { asin }, {}, { status: 'failed' });
  assert.equal(run({ reviews: [failed] }).feedback.status, 'failed');
});

test('one matching category report, independent missing fields and dates', (t) => {
  const { add, run, state } = fixture(t);
  const report = {
    ...categorySample,
    totalSales: 42400,
    competition: 0.513,
    brandConcentration: 0.5709,
    newCount: 6,
    newSalesRatio: 0.0292,
  };
  const save = (patch, options) => add(categoryTool, categoryQuery, { ...report, ...patch }, options);
  const category = save();
  const result = run({ category });
  assert.deepEqual(
    [4, 7, 8, 9, 10, 11].map((id) => item(result, id)),
    [2.7466666666666666, 2.1525, 1.71825, null, 0.9, 0.292]
  );
  assert.equal(result.evidenceRefs[10][0].id, category);
  assert.deepEqual(result.evidenceRefs[10].map((r) => r.path), ['newCount', 'sampleProducts']);
  assert.equal(result.evidenceRefs[9], undefined);
  const local = { sellerConcentration: 0.41, periodStart: '2026-11-22', periodEnd: '2026-12-21' };
  const received = day + 'T19:48:19.580Z';
  const snapshot = (patch, finished_at = received) =>
    run({ category: save({ ...local, ...patch }, { finished_at }) }).score;
  const six = snapshot({});
  assert.equal(six.category.observedAt, received);
  assert.ok([4, 7, 8, 9, 10, 11].every((n) => six.items[n - 1].points != null));
  assert.equal(snapshot({}, day + 'T15:59:59Z').category, null);
  assert.equal(snapshot({}, null).category, null);
  for (const patch of [{ periodStart: null }, { periodEnd: null }, { periodStart: day }, { dataStatus: 'TRUNCATED' },
    { periodStart: '2026-11-23', periodEnd: '2026-12-22' }]) assert.equal(snapshot(patch).category, null);
  const stale = run({ category: save({ periodEnd: '2026-12-01' }) });
  assert.equal(stale.score.category, null);
  assert.deepEqual(stale.researchGaps.find((g) => g.status === 'period').items, [4, 7, 8, 9, 10, 11]);
  const wrong = save({ categoryId: '10:20' });
  assert.throws(() => run({ category: wrong }), /类目/);
  assert.throws(() => run({ category: save({}, { date: '2026-12-19' }) }), /日期/);
  const incomplete = save({ sampleProducts: 8 });
  const wrongScope = add(categoryTool, { ...categoryQuery, asins: [asin] }, report);
  state.reads = [wrong, incomplete, wrongScope].map((id) => entry(id, categoryTool));
  const isolated = run();
  assert.equal(isolated.step, 'blind');
  assert.equal(isolated.score.category, null);
  assert.ok(isolated.researchGaps.some((r) => r.status === 'scope' && r.items.includes(4)));
  state.batchReads = [entry(category, categoryTool)];
  assert.equal(run().evidenceRefs[4][0].id, category);
});

test('only a matching unsettled batch read defers review, then the same answer uses the settled evidence', (t) => {
  const { state, ledger, checks, add, run } = fixture(t);
  const params = { dataRange: 'LAST_30_DAYS', sampleCount: 100, topN: 10, newReleaseNum: 3, node_paths: [nodeIdPath] };
  const unrelated = add(categoryTool, { ...params, node_paths: ['40:50'] }, {}, { status: 'in_flight' });
  const failed = add(categoryTool, params, {}, { status: 'failed' });
  const matched = add(categoryTool, params, { ...categorySample, totalSales: 42400 }, { status: 'in_flight' });
  const batch = 'shared';
  Object.assign(state, { batch, id: asin + '-v1', mode: 'replay', revision: 1 });
  using db = progress(':memory:');
  db.prepare('INSERT INTO cases VALUES (?,?,?)').run(state.id, state.revision, JSON.stringify(state));
  const sharedRead = (id) => ({ ...entry(id, categoryTool), batch, asin: 'B000000098' });
  const reads = [sharedRead(unrelated), sharedRead(failed)];
  const shared = () => batchResearch(state, { reads });
  state.batchReads = shared();
  assert.equal(run().step, 'blind');
  reads.push(sharedRead(matched));
  assert.deepEqual(researchStatus(ledger, { ...state, batchReads: shared() }).pending, [matched]);
  const answer = { id: state.id, question: current(state).question, entryReason: 'need', counterEvidence: 'other kits', checks };
  const send = () => submit(db, ledger, answer, undefined, batch, Date.now(), { reads });
  assert.throws(send, /在途或未决/);
  assert.partialDeepStrictEqual(get(db, state.id, ledger), { step: 'research', revision: 1 });
  ledger.prepare("UPDATE api_request_ledger SET status='completed' WHERE rowid=?").run(matched);
  const settled = send();
  assert.equal(settled.step, 'blind');
  assert.equal(item(settled, 4), 2.7466666666666666);
  assert.equal(settled.evidenceRefs[4][0].id, matched);
  assert.ok(settled.refs.some((r) => r.id === matched && r.request));
});

test('five offset snapshots survive a calendar-only category mismatch, retaining brands in the original shares', (t) => {
  const { add, traffic, ask, state, ledger, run } = fixture(t);
  state.batch = 'one';
  const category = add(categoryTool, {
    categoryId: nodeIdPath, dataRange: 'LAST_30_DAYS', sampleCount: 100, topN: 10, newReleaseNum: 3,
  }, { ...categorySample, periodStart: '2026-11-22', periodEnd: '2026-12-21',
    totalSales: 42000, newCount: 2, competition: 0.7 });
  const categoryRead = entry(category, categoryTool);
  const brands = ['alpha bottle', 'alpha', 'alpha pro', 'alpha small'];
  const make = (items, periodEnd) => traffic(items, { periodEnd }, { finished_at: day + 'T19:48:05Z' });
  const alternate = make([{ keyword, trafficShare: 1 }], day);
  state.batchReads = [{ ...entry(alternate, primary), batch: 'other' }];
  for (const [positive, total] of [[38, 1.0004], [61, 1.0003], [48, 0.9997], [91, 1.0004], [17, 1]]) {
    const items = Array.from({ length: 100 }, (_, i) => ({
      keyword: brands[i] ?? 'term ' + i,
      trafficShare: [0.4938, 0.118, 0.0521, 0.0103][i] ?? (i < positive ? (total - 0.6742) / (positive - 4) : 0),
    }));
    const reverse = make(items, '2026-12-21T03:48:00+08:00');
    state.reads = [categoryRead, entry(reverse, primary)];
    const pending = run();
    assert.equal(item(pending, 6), null);
    assert.equal(pending.reverseStatus, 'observed');
    assert.equal(researchStatus(ledger, state).trafficEvidence.positive, positive);
    assert.ok(pending.researchGaps.some((g) => g.status === 'judgement' && g.items.includes(6)));
    const result = run({ brandKeywords: brands, judgements: { 6: trafficGrade } });
    assert.equal(result.step, 'blind');
    assert.deepEqual([item(result, 4), item(result, 6), item(result, 7)], [null, 11, null]);
    assert.equal(result.evidenceRefs[6].length, positive);
    assert.ok(result.evidenceRefs[6].every((r) => r.id === reverse));
    assert.equal(result.trafficEvidence.brandShare.toFixed(4), '0.6742');
    assert.equal(result.trafficEvidence.totalShare.toFixed(4), total.toFixed(4));
    assert.equal(result.researchGaps.find((g) => g.status === 'period').periodEnd, '2026-12-21');
  }
  assert.throws(() => run({ reverse: alternate }), /批次/);
  assert.throws(() => ask(fallbackTool, signals), /补反查/);
  state.batchReads = [entry(alternate, primary)];
  assert.equal(run().reverseStatus, 'ambiguous');
  assert.equal(run({ reverse: alternate }).reverseStatus, 'observed');
  state.batchReads = [];
  const tiny = { asin, trafficShare: 0.000031 };
  state.reads = [entry(make([{ keyword, trafficShare: 0, matchedAsins: [tiny] },
    { keyword: 'sibling', trafficShare: 1, matchedAsins: [{ ...tiny, asin: parent }] }], day), primary)];
  const specific = run({ judgements: { 6: trafficGrade } });
  assert.equal(specific.trafficEvidence.totalShare, tiny.trafficShare);
  assert.equal(specific.evidenceRefs[6][0].path, 'items[0].matchedAsins[0].trafficShare');
  assert.equal(item(specific, 3), null);
  for (const time of ['T19:49:00Z', 'T03:48:00']) {
    state.reads = [entry(make([{ keyword, trafficShare: 1 }], day + time), primary)];
    assert.equal(run().reverseStatus, 'period');
  }
});

test('choose generic terms before price or trend, reuse by word and fill only the exact missing quotes', (t) => {
  const { add, traffic, ask, state, ledger, run } = fixture(t);
  state.batch = 'one';
  const generic = 'stand holder', brand = 'alpha stand', keywords = [keyword, generic];
  const reverse = traffic([generic, brand].map((word) => ({ keyword: word, trafficShare: 0.5 })));
  state.reads = [entry(reverse, primary)];
  const choice = { keywords, mainKeyword: generic, brandKeywords: [brand] };
  const trend = 'keyword_trend';
  const check = (tool, params, evidence = choice) => ask(tool, params, evidence);
  assert.throws(() => check(seller, { keywords }, {}), /预选/);
  assert.throws(() => check(trend, { keyword: brand }, { ...choice, mainKeyword: brand }), /品牌/);
  assert.throws(() => check(seller, { keywords: [brand] }, { ...choice, keywords: [brand] }), /品牌/);
  assert.throws(() => check(promotion, { keywords }), /精准价/);
  assert.doesNotThrow(() => check(seller, { keywords }));
  assert.doesNotThrow(() => check(trend, { keyword: generic }));
  const bids = add(seller, { keywords }, { month: '202611', items: [
    { keyword, exactPpc: 0.35, searchVolume: 70 }, { keyword: generic, exactPpc: 0, searchVolume: 30 },
  ] });
  state.reads.push(entry(bids, seller, choice));
  const demand = add(trend, { keyword: generic }, { keyword: generic, granularity: 'MONTH',
    series: { purchaseVolume: [{ date: '2026-11', value: 10 }] } });
  state.batchReads = [entry(demand, trend)];
  assert.throws(() => check(trend, { keyword: generic }), /一次/);
  assert.throws(() => check(promotion, { keywords }), /精准价/);
  assert.throws(() => check(seller, { keywords: [generic] }), /精准价/);
  assert.throws(() => run({ keywords: [keyword] }), /取价后/);
  assert.doesNotThrow(() => check(promotion, { keywords: [generic] }, {}));
  const result = run({ remainingReason: 'not yet checked', judgements: { 5: grade(4, 'demand') } });
  assert.deepEqual([item(result, 3), item(result, 5)], [null, 4]);
  assert.ok(result.researchGaps.some((g) => g.keyword === generic && g.seller === 'zero' && g.sif === 'not_requested'));
  const empty = add(promotion, { keywords: [generic] },
    { currency: 'USD', assessments: [{ keyword: generic, supporting_signals: { cpc_raise_exact: 1 } }] }, sif);
  state.batchReads.push(entry(empty, promotion));
  assert.throws(() => check(promotion, { keywords: [generic] }), /精准价/);
  assert.equal(item(run(), 3), null);
  assert.equal(item(run({ remainingReason: 'same use', remainingRepresentative: false }), 3), null);
  assert.equal(item(run({ remainingReason: 'direct generic purchase intent' }), 3), 10);
  const sameBatch = add(promotion, { keywords: [generic.toUpperCase()] },
    { currency: 'USD', assessments: [{ keyword: generic, supporting_signals: { cpc_fixed_exact: 1.5 } }] }, sif);
  state.batchReads = [{ ...entry(sameBatch, promotion), asin: 'B000000099' }];
  const combined = run();
  assert.equal(combined.score.bid.price, 0.695);
  state.batchReads.push(entry(demand, trend));
  const web = { keyword: generic, gprop: 'WEB' };
  assert.throws(() => check('keyword_google_trend', web), /站内/);
  assert.doesNotThrow(() => check('keyword_google_trend', web, { ...choice, trendGap: 'unresolved seasonality' }));
  const changed = { ...state, version: 2, reads: state.reads.map((r) => ({ ...r, version: 1 })) };
  const fresh = researchStatus(ledger, changed);
  assert.deepEqual([fresh.keywords, fresh.mainKeyword, fresh.bids, fresh.demand], [[], undefined, [], []]);
  assert.equal(researchStatus(ledger, changed, { keywords: [keyword] }).bids[0].exactPpc, 0.35);
  assert.ok(combined.refs.some((r) => r.id === sameBatch));
  assert.ok(combined.evidenceRefs[3].some((r) => r.id === sameBatch && r.keyword === generic));
  assert.throws(() => check(promotion, { keywords: [generic] }), /精准价/);
});

test('cut reverse and bid pages do not justify SIF lookups but retain attributable fields', (t) => {
  const { state, add, traffic, ask, ledger, run } = fixture(t);
  const keywords = [keyword];
  function observe(items, trafficCut, bidCut = trafficCut) {
    const reverse = traffic(items, trafficCut);
    const bids = add(seller, { keywords }, { items, ...bidCut });
    state.reads = [entry(reverse, primary), entry(bids, seller, { keywords })];
  }
  for (const [cut, items, status] of [
    [{ page: { truncated: true } }, [], 'truncated'],
    [{ truncated: true, dataStatus: 'NO_DATA' }, [], 'truncated'],
    [{ dataStatus: 'PARTIAL' }, [{ keyword, trafficShare: 0, exactPpc: 0 }], 'partial'],
  ]) {
    observe(items, cut);
    assert.throws(() => ask(fallbackTool, signals, { keywords }), /补反查/);
    assert.throws(() => ask(promotion, { keywords }, { keywords }), /精准价/);
    assert.equal(run().reverseStatus, status);
    assert.equal(researchStatus(ledger, state).bids[0].sellerStatus, status);
  }
  observe([{ keyword, trafficShare: 0.3, exactPpc: 0.8 }], { truncated: true }, { dataStatus: 'TRUNCATED' });
  assert.equal(run().trafficEvidence.totalShare, 0.3);
  assert.equal(researchStatus(ledger, state).bids[0].exactPpc, 0.8);
});

test('bids require sourced words, month series preserve zero and actual traffic stays separate', (t) => {
  const { add, run, traffic, ask, state } = fixture(t);
  const keywords = [keyword];
  const bidSnapshot = add(seller, { keywords }, { month: '202611', items: [{ keyword, exactPpc: 0.81 }] });
  const reverse = traffic([{ keyword, trafficShare: 0 }]);
  const fallback = add(fallbackTool, signals, { top_keywords: [{ keyword, traffic_share: 0.8 }] }, sif);
  const supplement = (params = signals) => ask(fallbackTool, params);
  assert.throws(supplement, /补反查/);
  state.reads = [{ tool: primary, id: reverse }];
  assert.doesNotThrow(supplement);
  assert.throws(() => supplement({ ...signals, listingSearch: true }), /补反查/);
  assert.throws(() => supplement({ ...signals, time_value: 7 }), /补反查/);
  state.reads.push({ tool: fallbackTool, id: fallback });
  assert.throws(supplement, /补反查/);
  const available = state.reads.pop();
  const purchaseVolume = [
    { date: '2025-09', value: 0 },
    { date: '2026-09', value: 10 },
    { date: '2026-10', value: null },
    { date: '2026-11', value: 0 },
  ];
  const trend = add('keyword_trend', { keyword }, { keyword, granularity: 'MONTH', series: { purchaseVolume } });
  const fields = {
    bidSnapshot,
    keywords,
    mainKeyword: keyword,
    trend,
    reverse,
    judgements: {
      5: grade(4, 'demand'),
      6: { source: 'traffic', level: 1, reason: 'mixed purpose' },
    },
  };
  const result = run(fields);
  assert.equal(result.reverseStatus, 'zero');
  assert.ok(result.researchGaps.some((g) => g.items.includes(6) && g.status === 'not_requested'));
  assert.equal(item(result, 3), 8.76);
  assert.deepEqual(result.evidenceRefs[3], [{ id: bidSnapshot, keyword, path: 'items[0].exactPpc' }]);
  const failed = add(promotion, { keywords }, {}, { ...sif, status: 'failed' });
  assert.deepEqual(run({ ...fields, bidSif: failed }).evidenceRefs[3], result.evidenceRefs[3]);
  assert.equal(item(result, 5), 4);
  assert.equal(item(result, 6), null);
  assert.partialDeepStrictEqual(result.demand[0], { count: 3, absentMonths: 11, missing: 12 });
  for (const [dataStatus, status] of [['PARTIAL', 'partial'], ['TRUNCATED', 'truncated']]) {
    const web = add('keyword_google_trend', { keyword }, { keyword, gprop: 'WEB', dataStatus, coverageRate: 1,
      requestedEndDate: day, series: { interest: [{ date: '2026-08-02', value: 100 }] } });
    const alone = run({ ...fields, trend: undefined, web });
    assert.partialDeepStrictEqual(alone.demand[0], { status, through: '2026-08-02', requestedThrough: day });
    assert.equal(item(alone, 5), null);
    assert.equal(item(run({ ...fields, web }), 5), 4);
  }
  const short = add('keyword_trend', { keyword }, { keyword, granularity: 'MONTH', page: { truncated: true },
    series: { purchaseVolume: [{ date: '2026-11', value: 0 }] } });
  const truncated = run({ ...fields, trend: short });
  assert.deepEqual([truncated.demand[0].count, truncated.demand[0].status, item(truncated, 5)], [1, 'truncated', null]);
  assert.deepEqual(result.demand[0].yoy.at(-1), { date: '2026-11', value: 0, prior: null, change: null });
  state.reads.push(available);
  const secondary = run(fields);
  assert.equal(item(secondary, 6), 11 / 3);
  assert.deepEqual(secondary.evidenceRefs[6], [{ id: fallback, asin, keyword, path: 'top_keywords[0].traffic_share' }]);
  assert.equal(result.evidenceRefs[6], undefined);
  assert.equal(truncated.evidenceRefs[5], undefined);
  assert.equal(item(run({ ...fields, bidSnapshot: undefined, fallback }), 6), 11 / 3);
  assert.throws(() => run({ ...fields, mainKeyword: 'unrelated' }), /趋势/);
  assert.throws(() => run({ ...fields, keywords: ['unsourced'] }), /购买词/);
  const wrong = add(
    primary,
    { asins: ['sibling'], variationscope: 'CURRENT' },
    { dataRange: 'LAST_30_DAYS', items: [{ keyword, trafficShare: 1 }] }
  );
  assert.throws(() => run({ ...fields, reverse: wrong }), /子体/);
});

test('launch selection fixes child identity before crediting natural share once', (t) => {
  const { add, id, run, ask, expose, state } = fixture(t);
  const fields = { typePages: [id], sameType: [asin, peer, other], marketComplete: true };
  const one = expose(peer, 0.81398307);
  const check = (child) => ask(exposureTool, exposureQuery(child), fields);
  assert.throws(() => check(asin), /曝光/);
  assert.doesNotThrow(() => check(peer));
  const unobserved = run(fields);
  state.reads = [{ id: one, tool: exposureTool }];
  assert.throws(() => check(peer), /曝光/);
  assert.doesNotThrow(() => check(other));
  const result = run({ ...fields, exposure: [one] });
  assert.equal(item(result, 12), 4);
  assert.equal(item(result, 13), 0.5);
  assert.equal(result.score.lower, unobserved.score.lower + 0.5);
  assert.equal(run(fields).score.lower, result.score.lower);
  assert.deepEqual(result.evidenceRefs[13], [{ id: one, path: 'overview.nf.ratio', asin: peer }]);
  const failed = add(exposureTool, exposureQuery(other), {}, { ...sif, status: 'failed' });
  assert.deepEqual(run({ ...fields, exposure: [one, failed] }).evidenceRefs[13], result.evidenceRefs[13]);
  const none = run({ ...fields, sameType: [asin] });
  assert.deepEqual([item(none, 12), item(none, 13)], [0, 0]);
  assert.deepEqual(none.evidenceRefs[13], none.evidenceRefs[12]);
  assert.equal(none.evidenceRefs[13][0].asin, asin);
  assert.throws(() => run({ ...fields, exposure: [expose(asin, 0.81398307)] }), /新品子体/);
  assert.throws(() => run({ ...fields, exposure: [one, one] }), /不重复/);
});

test('actual page timestamps can change the selected pair, earlier or parent exposure cannot follow it', (t) => {
  const [a, b, c] = [peer, other, 'B000000005'];
  const child = (id, units) => listing(id, units, '2026-10-12');
  const { add, ledger, state, run, ask, expose, id: old } = fixture(t, {
    page: { hasMore: false },
    items: [child(a, 319), listing(asin, 100), child(b, 90), child(c, 80)],
  }, { finished_at: '2026-12-19T01:00:00Z' });
  const fresh = add('asin_list', { ...page, keyword: 'holder' }, {
    page: { hasMore: false }, items: [child(a, 10)],
  }, { finished_at: '2026-12-20T03:00:00Z' });
  state.batch = 'one';
  state.pages.unshift(ordinaryPage(ledger, fresh).ref);
  const evidence = { typePages: [fresh, old], sameType: [asin, a, b, c], marketComplete: true };
  const previous = expose(a, 1);
  const current = expose(c, 0);
  const wrong = add(exposureTool, { ...exposureQuery(b), isListingSearch: true }, { overview: { nf: { ratio: 1 } } }, sif);
  state.batchReads = [previous, wrong].map((id) => entry(id, exposureTool));
  const check = (child, days) => ask(exposureTool, exposureQuery(child, days), evidence);
  assert.deepEqual(researchStatus(ledger, state, evidence).cohort.selected.map((r) => r.asin), [b, c]);
  assert.throws(() => check(a), /曝光/);
  assert.throws(() => check(b, '7'), /曝光/);
  assert.doesNotThrow(() => check(c));
  state.reads = [entry(current, exposureTool, evidence)];
  const result = run();
  assert.deepEqual(result.score.market.selected.map((r) => [r.asin, r.natural]), [[b, null], [c, 0]]);
  assert.deepEqual(result.evidenceRefs[13].map((r) => r.id), [current]);
  assert.deepEqual(result.researchGaps.filter((g) => g.items.includes(13)).map((g) => g.asin), [b]);
  assert.equal(result.score.items[12].status, 'partial');
  assert.throws(() => run({ exposure: [previous] }), /曝光/);
  assert.throws(() => run({ sameType: [asin, a, b] }), /另选/);
});

test('a required newcomer page can be reused once without changing the ordinary baseline', (t) => {
  const { add, state, ledger, run, ask, id: ordinary } = fixture(t, {
    page: { hasMore: true }, items: [listing(asin, 100)],
  });
  const params = { ...page, launchDateFrom: '2026-09-21', launchDateTo: day };
  const evidence = { typePages: [ordinary], sameType: [asin, peer], marketComplete: true };
  const supplement = add('asin_list', params, { page: { hasMore: true }, items: [listing(peer, 85, '2026-10-13')] });
  const check = (reuse) => ask('asin_list', params, evidence, reuse);
  assert.deepEqual(researchStatus(ledger, state, evidence).cohort.supplement, [page.keyword]);
  assert.doesNotThrow(() => check());
  assert.equal(item(run(evidence), 12), null);
  state.batchReads = [entry(supplement, 'asin_list')];
  assert.throws(() => check(), /补同词/);
  assert.doesNotThrow(() => check(supplement));
  const result = run(evidence);
  assert.equal(result.score.market.selected[0].reference, 100);
  assert.equal(result.score.market.selected[0].origin.id, supplement);
  assert.equal(item(result, 12), 2);
  assert.equal(item(result, 13), null);
});

test('21 scores trace to the chosen scenario, real source keys, child and cohort', (t) => {
  const { add, state, id, run, ledger, expose } = fixture(t);
  const catalog = add('sp_api_read_only', {
    endpoint: 'catalogItems_searchCatalogItems',
    parameters: { identifiersType: 'ASIN', identifiers: [asin, peer], marketplaceIds: [US], includedData: ['attributes'] },
  }, { items: [
    { asin: peer, attributes: { bullet_point: [{ value: 'replacement clips' }] } },
    { asin, attributes: {
      bullet_point: [{ value: 'foldable', marketplace_id: 'CA' }, { value: 'fixed mounting pins', marketplace_id: US }],
      material: [{ value: 'steel' }],
      item_name: [{ value: 'steel stand' }],
      finish_type: [{ value: 'powder coated' }],
    } },
  ] }, { provider: 'sp_api' });
  const leaf = add('category_demand_report', { days: 365, node_paths: [nodeIdPath] }, { dataStatus: 'NO_DATA' });
  const parentRate = add('category_demand_report', { days: 365, node_paths: ['10:20'] },
    { ratioComparison: { avgReturnRatio: 5 } });
  state.terms = { catalog, returns: [leaf, parentRate] };
  state.facts = costFacts(ledger, { ...state.terms, asin, nodeIdPath }, state);
  const history = add('keepa_trend', { asin: peer }, { asin: peer, series: { buybox: [25] } });
  state.prices = {
    options: [{ asins: [asin], saleUsd: 35 }, { asins: [peer], saleUsd: 25 }],
    peers: [{ asin: peer, ref: receipt(ledger, history, 'keepa_trend').ref, history: { selected: { key: 'buybox' } } }],
  };
  state.scenarios.push({ saleUsd: 25, returnRate: 0.05, exact: { margin: '1/4', contributionUsd: '6/1' } });
  const reviews = add('asin_review_list', { asin }, { reviews: [
    { asin: peer, market: 'US', reviewId: 'peer', star: 1, content: 'Broken clips' },
    { asin, market: 'US', reviewId: 'target', star: 2, content: 'Pins too short' },
  ] });
  const generic = 'organizer', keywords = [keyword, generic];
  const reverse = add(primary, { asins: [asin, peer], variationScope: 'CURRENT' }, {
    dataRange: 'LAST_30_DAYS', items: [
      { keyword, matchedAsins: [{ asin: peer, trafficShare: 1 }] },
      { keyword: generic, matchedAsins: [{ asin: peer, trafficShare: 0.7 }, { asin, trafficShare: 0.4 }] },
      { keyword: 'storage', matchedAsins: [{ asin, trafficShare: 0.6 }] },
    ],
  });
  const bidSnapshot = add(seller, { keywords }, { month: '202611', items: [
    { keyword: generic, searchVolume: 30, exactPpc: 0 }, { keyword, searchVolume: 70, exactPpc: 1 },
  ] });
  const bidSif = add(promotion, { keywords }, { currency: 'USD', assessments: [
    { keyword, supporting_signals: { cpc_fixed_exact: 1.4 } },
    { keyword: generic, supporting_signals: { cpc_fixed_exact: 2 } },
  ] }, sif);
  const category = add(categoryTool, categoryQuery, {
    ...categorySample, totalSales: 41000, competition: 0.5, brandConcentration: 0.56,
    sellerConcentration: 0.62, newCount: 6, newSalesRatio: 0.03,
  });
  const trend = add('keyword_trend', { keyword }, { keyword, granularity: 'MONTH',
    series: { purchaseVolume: [{ date: '2026-11', value: 47 }] } });
  const exposure = [expose(peer, 0.8), expose(other, 0)];
  const design = { ...grade(3, 'catalog'), quote: 'fixed mounting pins', reviewIds: ['target'] };
  const storage = { ...grade(2, 'catalog'), quote: 'powder coated', condition: 'dry warehouse',
    reason: 'Protective finish shields the frame from moisture' };
  const result = run({
    typePages: [id], sameType: [asin, peer, other], marketComplete: true, exposure,
    category, mainKeyword: keyword, trend, keywords, reverse, bidSnapshot, bidSif, reviews: [reviews],
    judgements: {
      5: grade(2, 'demand'), 6: { level: 1, source: 'traffic', reason: 'broad' }, 14: design,
      15: { ...grade(0, 'reviews'), reviewIds: ['target'] }, 17: storage,
      18: { ...grade(1, 'catalog'), quote: 'fixed mounting pins' },
      19: { ...grade(0.5), quote: 'Tool stand' },
    },
  });
  const refs = result.evidenceRefs;
  assert.equal(result.score.covered, 100);
  for (const { id } of result.score.items) assert.ok(refs[id]?.some((r) => r.id || r.url), 'item ' + id);
  assert.equal(refs[1][0].path, 'scenarios[1].exact.margin');
  assert.equal(refs[2][0].path, 'scenarios[1].exact.contributionUsd');
  for (const id of [1, 2]) assert.ok(refs[id].some((r) => r.id === history && r.path === 'series.buybox'));
  assert.deepEqual(refs[3].map((r) => r.path), [
    'items[1].exactPpc', 'items[1].searchVolume', 'assessments[0].supporting_signals.cpc_fixed_exact',
    'items[0].searchVolume', 'assessments[1].supporting_signals.cpc_fixed_exact',
  ]);
  assert.deepEqual(refs[6].map((r) => r.path), ['items[1].matchedAsins[1].trafficShare', 'items[2].matchedAsins[0].trafficShare']);
  assert.ok(refs[12].every((r) => r.id === id && r.fields.includes('monthlySales')));
  assert.deepEqual(refs[13].map((r) => r.id), exposure);
  assert.deepEqual(refs[14].map((r) => [r.id, r.path]), [[catalog, 'attributes.bullet_point[1].value'], [reviews, 'reviews[1]']]);
  assert.deepEqual(refs[14][1].fields, ['content']);
  assert.deepEqual(refs[16].map((r) => r.id), [parentRate, leaf]);
  assert.equal(refs[16][0].path, 'ratioComparison.avgReturnRatio');
  assert.equal(refs[16][1].path, 'dataStatus');
  assert.equal(refs[17][0].path, 'attributes.finish_type[0].value');
  assert.equal(refs[19][0].path, 'items[0].title');
  const bad = run({ reviews: [reviews], judgements: {
    14: { ...design, reviewIds: ['target', 'peer'] }, 15: { ...design, quote: 'replacement clips' },
    17: { ...storage, quote: 'steel' }, 18: { ...design, quote: 'foldable' }, 19: { ...grade(1), quote: 'unobserved' },
  } });
  assert.equal(bad.step, 'blind');
  for (const id of [14, 15, 17, 18, 19]) assert.equal(item(bad, id), null);
  assert.equal(item(run({ judgements: { 17: { ...storage, condition: '' } } }), 17), null);
  const material = { ...source('coating'), question: 'Does the finish inhibit rust?' };
  const supported = run({ material, judgements: { 17: { ...storage, source: 'material' } } });
  assert.equal(supported.evidenceRefs[17][1].url, material.url);
  const missing = run({ material, judgements: { 17: { ...storage, source: 'material', quote: 'bare copper' } } });
  assert.equal(item(missing, 17), null);
  const own = add('category_demand_report', { days: 365, node_paths: [nodeIdPath] },
    { ratioComparison: { returnRatio: null, avgReturnRatio: 5 } });
  state.facts = costFacts(ledger, { returns: [own], asin, nodeIdPath }, state);
  assert.deepEqual(run().evidenceRefs[16], [
    { id: own, path: 'ratioComparison.avgReturnRatio' }, { id: own, path: 'ratioComparison.returnRatio' },
  ]);
  delete state.facts.returnEvidence;
  assert.equal(item(run(), 16), null);
});
