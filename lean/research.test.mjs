import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryLedger, saveReceipt } from './ledger.fixture.mjs';
import { research, checkResearchRead } from './assessment.mjs';
import { ordinaryPage, receipt } from './receipts.mjs';
import { costFacts } from './cost.mjs';
import { US } from '../src/adapters/sp-api.mjs';

const asin = 'B000000001',
  parent = 'B000000002',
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
const source = (kind, locator) => ({
  kind,
  day,
  url: 'https://example.org/' + kind,
  text: 'Relevant excerpt',
  locator,
});
function fixture(t) {
  const ledger = memoryLedger();
  t.after(() => ledger.close());
  const add = (tool, params, body, options) => saveReceipt(ledger, day, tool, params, body, options);
  const id = add('asin_list', page, {
    page: { hasMore: false },
    items: [listing(asin, 100), listing('B000000003', 85, '2026-10-13'), listing('B000000004', 85, '2026-10-12')],
  });
  const original = ordinaryPage(ledger, id);
  const state = {
    asin,
    version: 1,
    asOf: day,
    spec: { asin, version: 1 },
    step: 'research',
    supply: { action: 'continue' },
    target: original.rows[0],
    pages: [original.ref],
    facts: { asin, returnRate: 0.05 },
    scenarios: [{ margin: 0.3, contributionUsd: 10, meetsFloor: true, returnRate: 0.05 }],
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
  return { add, state, checks, run, id, ledger };
}
const item = (result, id) => result.score.items[id - 1].points;
const grade = (points, source = 'target') => ({ points, source, reason: 'documented geometry' });
const sif = { provider: 'sif' };

test('profit and exclusion stop before opening any scoring originals', (t) => {
  const { state, checks, run } = fixture(t);
  const noReads = {
    prepare() {
      assert.fail('premature ledger read');
    },
  };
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
  Object.assign(checks.rights, { status: 'suspected', identifier: 'D123', risk: 'matching layout', points: 0 });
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
  checks.rights.sources[0].day = '2026-12-21';
  assert.equal(run().risk, 'pending');
  checks.rights.sources[0] = source('design');
  assert.equal(run().risk, 'pending');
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
  const { add, run } = fixture(t);
  const params = { datarange: 'LAST_30_DAYS', samplecount: 100, topn: 10, newreleasenum: 3, node_paths: [nodeIdPath] };
  const report = {
    categoryId: nodeIdPath,
    sampleProducts: 100,
    sampleStatus: 'OK',
    periodEnd: day,
    dataRange: 'LAST_30_DAYS',
    totalSales: 42400,
    competition: 0.513,
    brandConcentration: 0.5709,
    newCount: 6,
    newSalesRatio: 0.0292,
  };
  const category = add('category_report_detail', params, report);
  const result = run({ category });
  assert.deepEqual(
    [4, 7, 8, 9, 10, 11].map((id) => item(result, id)),
    [2.7466666666666666, 2.1525, 1.71825, null, 0.9, 0.292]
  );
  assert.equal(result.evidenceRefs[10][0].id, category);
  assert.deepEqual(result.evidenceRefs[10].map((r) => r.path), ['newCount', 'sampleProducts']);
  assert.equal(result.evidenceRefs[9], undefined);
  for (const extra of [{ periodEnd: '2026-12-01' }, { categoryId: '10:20' }])
    assert.throws(() => run({ category: add('category_report_detail', params, { ...report, ...extra }) }), /类目/);
  assert.throws(() => run({ category: add('category_report_detail', params, report, { date: '2026-12-19' }) }), /日期/);
});

test('bids require sourced words, month series preserve zero and actual traffic stays separate', (t) => {
  const { add, run, ledger, state } = fixture(t);
  const bidSnapshot = add(
    'keyword_batch_info',
    { keywords: [keyword] },
    { month: '202611', items: [{ keyword, exactPpc: 0.81 }] }
  );
  const reverse = add(
    'keyword_asin_list',
    { asins: [asin], variationScope: 'CURRENT' },
    { dataRange: 'LAST_30_DAYS', items: [{ keyword, trafficShare: 0 }] }
  );
  const signals = { asin, listingSearch: false, time_type: 'lately', time_value: '30' };
  const fallback = add(
    'market_get_asin_keyword_signals',
    signals,
    { top_keywords: [{ keyword, traffic_share: 0.8 }] },
    sif
  );
  const supplement = (params = signals) =>
    checkResearchRead(ledger, state, { tool: 'market_get_asin_keyword_signals', params });
  assert.throws(supplement, /补反查/);
  state.reads = [{ tool: 'keyword_asin_list', id: reverse }];
  assert.doesNotThrow(supplement);
  assert.throws(() => supplement({ ...signals, listingSearch: true }), /补反查/);
  state.reads.push({ tool: 'market_get_asin_keyword_signals', id: fallback });
  assert.throws(supplement, /补反查/);
  const trend = add(
    'keyword_trend',
    { keyword },
    {
      keyword,
      granularity: 'MONTH',
      series: {
        purchaseVolume: [
          { date: '2025-09', value: 0 },
          { date: '2026-09', value: 10 },
          { date: '2026-10', value: null },
          { date: '2026-11', value: 0 },
        ],
      },
    }
  );
  const fields = {
    bidSnapshot,
    keywords: [keyword],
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
  assert.equal(item(result, 3), 8.76);
  assert.deepEqual(result.evidenceRefs[3], [{ id: bidSnapshot, keyword, path: 'items[0].exactPpc' }]);
  const failed = add('market_assess_keyword_promotion', { keywords: [keyword] }, {}, { ...sif, status: 'failed' });
  assert.deepEqual(run({ ...fields, bidSif: failed }).evidenceRefs[3], result.evidenceRefs[3]);
  assert.equal(item(result, 5), 4);
  assert.equal(item(result, 6), null);
  assert.equal(result.demand[0].count, 3);
  const short = add('keyword_trend', { keyword }, { keyword, granularity: 'MONTH', page: { truncated: true },
    series: { purchaseVolume: [{ date: '2026-11', value: 0 }] } });
  const truncated = run({ ...fields, trend: short });
  assert.deepEqual([truncated.demand[0].count, truncated.demand[0].status, item(truncated, 5)], [1, 'truncated', null]);
  assert.deepEqual(result.demand[0].yoy.at(-1), { date: '2026-11', value: 0, prior: null, change: null });
  const secondary = run({ ...fields, fallback });
  assert.equal(item(secondary, 6), 11 / 3);
  assert.deepEqual(secondary.evidenceRefs[6], [{ id: fallback, asin, keyword, path: 'top_keywords[0].traffic_share' }]);
  assert.equal(result.evidenceRefs[6], undefined);
  assert.equal(truncated.evidenceRefs[5], undefined);
  assert.equal(item(run({ ...fields, bidSnapshot: undefined, fallback }), 6), 11 / 3);
  assert.throws(() => run({ ...fields, mainKeyword: 'unrelated' }), /趋势/);
  assert.throws(() => run({ ...fields, keywords: ['unsourced'] }), /购买词/);
  const wrong = add(
    'keyword_asin_list',
    { asins: ['sibling'], variationscope: 'CURRENT' },
    { dataRange: 'LAST_30_DAYS', items: [{ keyword, trafficShare: 1 }] }
  );
  assert.throws(() => run({ ...fields, reverse: wrong }), /子体/);
});

test('launch selection fixes child identity before crediting natural share once', (t) => {
  const { add, id, run, ledger, state } = fixture(t);
  const fields = { typePages: [id], sameType: [asin, 'B000000003', 'B000000004'], marketComplete: true };
  const expose = (child) =>
    add(
      'ops_get_listing_traffic_overview',
      { asin: child, timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: false },
      { overview: { nf: { ratio: 0.81398307 } } },
      sif
    );
  const one = expose('B000000003');
  const check = (child) =>
    checkResearchRead(ledger, state, {
      tool: 'ops_get_listing_traffic_overview',
      params: { asin: child, isListingSearch: false, timePieceType: 'latelyDay', timePieceValue: '30' },
      evidence: fields,
    });
  assert.throws(() => check(asin), /曝光/);
  assert.doesNotThrow(() => check('B000000003'));
  state.reads = [{ id: one, tool: 'ops_get_listing_traffic_overview' }];
  assert.throws(() => check('B000000003'), /曝光/);
  assert.doesNotThrow(() => check('B000000004'));
  const result = run({ ...fields, exposure: [one] });
  assert.equal(item(result, 12), 4);
  assert.equal(item(result, 13), 0.5);
  assert.equal(result.score.lower, run(fields).score.lower + 0.5);
  assert.deepEqual(result.evidenceRefs[13], [{ id: one, path: 'overview.nf.ratio', asin: 'B000000003' }]);
  const failed = add('ops_get_listing_traffic_overview',
    { asin: 'B000000004', timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: false },
    {}, { ...sif, status: 'failed' });
  assert.deepEqual(run({ ...fields, exposure: [one, failed] }).evidenceRefs[13], result.evidenceRefs[13]);
  const none = run({ ...fields, sameType: [asin] });
  assert.deepEqual([item(none, 12), item(none, 13)], [0, 0]);
  assert.deepEqual(none.evidenceRefs[13], none.evidenceRefs[12]);
  assert.equal(none.evidenceRefs[13][0].asin, asin);
  assert.throws(() => run({ ...fields, exposure: [expose(asin)] }), /新品子体/);
  assert.throws(() => run({ ...fields, exposure: [one, one] }), /不重复/);
});

test('21 scores trace to the chosen scenario, real source keys, child and cohort', (t) => {
  const { add, state, id, run, ledger } = fixture(t);
  const peer = 'B000000003', other = 'B000000004';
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
  const reverse = add('keyword_asin_list', { asins: [asin, peer], variationScope: 'CURRENT' }, {
    dataRange: 'LAST_30_DAYS', items: [
      { keyword, matchedAsins: [{ asin: peer, trafficShare: 1 }] },
      { keyword: generic, matchedAsins: [{ asin: peer, trafficShare: 0.7 }, { asin, trafficShare: 0.4 }] },
      { keyword: 'storage', matchedAsins: [{ asin, trafficShare: 0.6 }] },
    ],
  });
  const bidSnapshot = add('keyword_batch_info', { keywords }, { month: '202611', items: [
    { keyword: generic, searchVolume: 30, exactPpc: 0 }, { keyword, searchVolume: 70, exactPpc: 1 },
  ] });
  const bidSif = add('market_assess_keyword_promotion', { keywords }, { currency: 'USD', assessments: [
    { keyword, supporting_signals: { cpc_fixed_exact: 1.4 } },
    { keyword: generic, supporting_signals: { cpc_fixed_exact: 2 } },
  ] }, sif);
  const category = add('category_report_detail',
    { datarange: 'LAST_30_DAYS', samplecount: 100, topn: 10, newreleasenum: 3, node_paths: [nodeIdPath] },
    { categoryId: nodeIdPath, sampleProducts: 100, sampleStatus: 'OK', periodEnd: day, dataRange: 'LAST_30_DAYS',
      totalSales: 41000, competition: 0.5, brandConcentration: 0.56, sellerConcentration: 0.62, newCount: 6,
      newSalesRatio: 0.03 });
  const trend = add('keyword_trend', { keyword }, { keyword, granularity: 'MONTH',
    series: { purchaseVolume: [{ date: '2026-11', value: 47 }] } });
  const exposure = [peer, other].map((asin) => add('ops_get_listing_traffic_overview',
    { asin, timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: false },
    { overview: { nf: { ratio: asin === peer ? 0.8 : 0 } } }, sif));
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
