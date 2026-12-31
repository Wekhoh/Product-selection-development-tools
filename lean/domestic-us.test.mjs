import test from 'node:test';
import assert from 'node:assert/strict';
import {
  requestUS,
  readUS,
  shopCandidates,
  fbmLead,
  termRows,
  termLeads,
  byRequestedAsin,
} from './domestic-us.mjs';

const asOf = '2026-12-24';
const initial = requestUS({ asOf });
const month = '202611';
const term = (keyword) => ({ asOf, route: 3, group: 'B', month, seed: { keyword, source: 'original' } });

test('legacy plural rows and modern top-three preserve their origins without positional joins', () => {
  const first = product(1), second = product(2);
  const body = {
    date: month,
    dateType: 'MONTH',
    page: { cursor: 0 },
    items: [
      {
        keywords: 'tray',
        marketplace: 'US',
        currency: '$',
        relationAsinList: [first],
        araAsinList: [{ asin: second.asin, conversionShareRate: 0.12 }],
      },
      { keyword: 'tray', searchTerm: 'rack' },
      { keywords: ['no row value'] },
      { query: 'wood', top3Asins: [{ asin: first.asin, conversionShare: 0 }] },
    ],
  };
  const rows = termRows(body);
  assert.deepEqual(
    rows.map((row) => row.issue),
    [null, 'conflict', 'missing', null]
  );
  for (const keyword of ['tray', 'wood']) {
    const page = readUS(requestUS(term(keyword)), body);
    assert.deepEqual(page.leads.map((row) => row.keyword), [keyword]);
    assert.deepEqual(page.issues.map((row) => row.index), [1, 2]);
  }
  const leads = termLeads(rows, 7);
  assert.deepEqual(
    leads.map((row) => row.conversion?.share),
    [undefined, 0.12, 0]
  );
  assert.equal(leads[1].price, undefined);
  const query = { ...initial, params: { ...initial.params, asins: [second.asin] } };
  const response = readUS(query, page([first]));
  assert.equal(response.status, 'missing');
  assert.deepEqual(response.identity.missing, [second.asin]);
  assert.deepEqual(byRequestedAsin([first.asin], [second, first]).matched, [first]);
});
function product(id, changes) {
  return {
    asin: String(id).padStart(10, '0'),
    title: 'Sample',
    price: 29.99,
    monthlySales: 60,
    monthlySalesScope: 'representative_variant',
    bestSellingVariant: true,
    reviewCount: 1,
    availableDate: '2026-09-25',
    ...changes,
  };
}
const page = (items, cursor = 0, hasMore = false) => ({
  dataMode: 'NEAR_30_DAYS',
  items,
  page: { cursor, hasMore, nextCursor: cursor + 100 },
});

test('an unseeded start sends A, rechecks the same representative and separates absent fields, empty and failure', () => {
  const { params } = initial;
  assert.deepEqual(params.sales, { min: 60, max: 500 });
  assert.deepEqual(params.reviewCount, { min: 1, max: 50 });
  assert.equal(params.launchDateFrom, '2026-09-25');
  assert.equal(params.launchDateTo, asOf);
  assert.equal(params.orderField, 'total_units');
  assert.ok(params.includeFields.includes('badges') && params.includeFields.includes('sellerId'));
  assert.ok(!params.keyword && !params.categoryId && !params.rating && !params.fulfillment);
  const rows = [
    product(1),
    product(2, { monthlySales: 500, reviewCount: 50 }),
    product(3, { reviewCount: 0 }),
    product(4, { price: 29.98 }),
    product(5, { monthlySalesScope: 'family' }),
  ];
  const result = readUS(initial, page(rows));
  assert.deepEqual(result.rows, rows.slice(0, 2));
  assert.equal(result.leads.length, rows.length);
  const launch = (availableDate) => readUS(initial, page([product(1, { availableDate })]));
  assert.equal(launch('2026-12-25T01:00:00+08:00').rows.length, 1);
  assert.equal(launch('2026-09-25T01:00:00+08:00').status, 'no_match');
  assert.equal(launch('2026-09-25T01:00:00').status, 'missing');
  assert.equal(readUS(initial, page([product(1, { reviewCount: null, childReviewCount: 2 })])).status, 'missing');
  assert.equal(readUS(initial, page([product(1, { monthlySales: 0 })])).status, 'no_match');
  const end = { ...page([]), page: { cursor: 0, hasMore: false } };
  assert.equal(readUS(initial, end).status, 'empty');
  assert.equal(readUS(initial, end).covered, true);
  for (const change of [{ dataStatus: 'PARTIAL' }, { truncated: true }, { page: { cursor: 0 } },
    { items: [{ asin: 'B000000001' }] }])
    assert.ok(!readUS(initial, { ...end, ...change }).covered);
  assert.throws(() => readUS(initial, { ...page([]), isError: true }));
  assert.throws(() => readUS(initial, { ...page([]), dataMode: 'MONTHLY' }));
});

test('B/C/D/F boundaries including day 91, D lower option and strict percent points', () => {
  const lower = requestUS({ asOf, group: 'D', lower: true });
  const fast = requestUS({ asOf, group: 'F', repeatedAndShort: true });
  const queries = [initial, ...['B', 'C', 'D'].map((group) => requestUS({ asOf, group })), lower, fast];
  const groups = (changes) => {
    const body = page([product(1, changes)]);
    return queries.filter((query) => readUS(query, body).rows.length).map((query) => query.group);
  };
  assert.deepEqual(groups({ monthlySales: 501 }), ['B']);
  assert.deepEqual(groups({ price: 79.99, reviewCount: 100, availableDate: null }), ['C']);
  assert.deepEqual(groups({ availableDate: '2026-09-24', monthlySales: 299 }), ['D']);
  assert.deepEqual(groups({ availableDate: '2026-09-24', monthlySales: 1000 }), ['D']);
  assert.deepEqual(groups({ monthlySales: 300, salesGrowth: 11 }), ['A']);
  assert.deepEqual(groups({ monthlySales: 301, salesGrowth: 10 }), ['A']);
  assert.deepEqual(groups({ monthlySales: 1200, salesGrowth: 10.01 }), ['F']);
  assert.deepEqual(lower.params.sales, { min: 60, max: 299 });
  assert.throws(() => requestUS({ asOf, group: 'F' }));
  assert.equal(fast.params.sales.min, 301);
  assert.equal(readUS(fast, page([product(1)], 0, true)).nextCursor, null);
});

test('turning pages, switching groups and locating a term share the same route budget across resumes', () => {
  const one = readUS(initial, page([product(1)], 0, true));
  const two = requestUS({ asOf, previous: one }, [initial]);
  const next = readUS(two, page([product(2)], 100, true));
  const three = requestUS({ asOf, previous: next }, [initial, two]);
  assert.equal(three.params.page.cursor, 200);
  assert.equal(readUS(three, page([product(3)], 200, true)).nextCursor, null);
  const history = JSON.parse(JSON.stringify([initial, two, three]));
  assert.throws(() => requestUS({ asOf, group: 'B' }, history), /次数/);
  const round = 'gap-one';
  const seed = { keyword: 'recorded', source: 'original' };
  const words = requestUS({ asOf, round, group: 'G', seed }, history);
  assert.equal(words.params.searchModel, 6);
  assert.equal(words.params.dateType, 'WEEK');
  assert.throws(() => readUS(words, { dateType: 'MONTH', date: '202611', items: [], page: { cursor: 0 } }));
  history.push(words);
  history.push(requestUS({ asOf, round, group: 'G', seed, action: 'products' }, history));
  assert.throws(() => requestUS({ asOf, round, group: 'B' }, history), /次数/);
  assert.throws(() => requestUS({ asOf, group: 'G' }), /起点/);
  const h = { asOf, group: 'H', seed: { source: 'item', nodeIdPath: '1:2:3' }, needsMore: true };
  assert.equal(requestUS({ ...h, action: 'stats' }).params.categoryId, '1:2');
  assert.throws(() => requestUS({ ...h, action: 'board' }), /路径词/);
  assert.equal(requestUS(h).params.categoryId, '1:2:3');
});

const sellerProduct = (id, sellerId, options) =>
  product(id, {
    route: 1,
    sellerId,
    sellerName: 'Shared',
    use: 'A',
    inScope: true,
    availableDate: '2026-06-27',
    monthlySales: 350,
    ...options,
  });

test('shops share four slots by confirmed identity and existing uses, never recurse or mix names', () => {
  const row = sellerProduct;
  const rows = [
    row(1, 'first', { availableDate: '2026-01-01' }),
    row(2, 'first', { availableDate: '2026-01-01', use: 'B' }),
    row(3, 'second'),
    row(4, 'second', { use: 'B' }),
    row(5, 'third'),
    row(6, 'fourth'),
    row(7, null),
    row(8, 'recursive', { route: 2 }),
    row(9, 'old', { availableDate: '2026-06-26' }),
  ];
  const { shops } = shopCandidates(rows, asOf);
  const ids = (shops) => shops.map((shop) => shop.id);
  assert.deepEqual(ids(shops), ['first', 'second', 'third', 'fourth']);
  assert.deepEqual(ids(shopCandidates(rows.slice(4), asOf).shops), ['third', 'fourth']);
  for (const use of ['unknown', rows[0].use])
    assert.deepEqual(shopCandidates([rows[0], { ...rows[1], use }], asOf).shops, []);
  assert.equal(shops[0].breakout, false);
  assert.equal(shops[1].breakout, true);
  const shop = shops[0];
  const query = requestUS({ route: 2, asOf, shop });
  assert.deepEqual(query.params.sellerInclude, ['Shared']);
  assert.equal(query.params.bestSellingVariant, true);
  assert.equal(query.params.price.min, 29.99);
  assert.throws(() => requestUS({ route: 2, asOf, shop }, [query]));
  assert.throws(() => requestUS({ route: 2, asOf, shop: { name: 'Shared' } }));
  assert.deepEqual(readUS(query, page(rows)).rows, rows.slice(0, 2));
  assert.equal(readUS(query, page([row(8, null)])).status, 'missing');
});

test('ask about distinct products only while an unresolved use could change boutique qualification', () => {
  const sheet = (id, overrides) => sellerProduct(id, 'linen', {
    title: 'Sheet', availableDate: '2026-06-26', parent: 'BEDDING001', use: null, ...overrides,
  });
  const known = sheet(1, { use: 'bed sheet', opportunity: 'bedding' });
  const alternate = sheet(2, { use: 'duvet cover' });
  const relisted = sheet(3, { parent: 'BEDDING002', opportunity: 'bedding' });
  const repeats = [known, alternate, relisted, sheet(4, { parent: 'BEDDING002' }), { ...known, use: 'quilt' }];
  assert.deepEqual(shopCandidates(repeats, asOf), { shops: [], queries: [] });
  const other = sheet(5, { title: 'Pillow', parent: null, use: 'unknown' });
  for (const changes of [{ monthlySales: 0 }, { inScope: undefined }, { route: 2 }, { sellerId: 'other' }])
    assert.deepEqual(shopCandidates([known, { ...other, ...changes }], asOf).queries, []);
  assert.deepEqual(shopCandidates([known, other], asOf), { shops: [], queries: [other] });
  assert.deepEqual(shopCandidates([known, { ...other, use: ' Bed Sheet ' }], asOf).queries, []);
  const confirmed = [
    sheet(7, { sellerName: 'SHARED' }), known, { ...other, use: 'pillow' }, sheet(6, { parent: null }),
  ];
  const { shops: [shop], queries } = shopCandidates(confirmed, asOf);
  assert.deepEqual(queries, []);
  assert.equal(shop.boutique, true);
  assert.equal(requestUS({ route: 2, asOf, shop }).sellerId, 'linen');
  assert.deepEqual(shopCandidates([sheet(1), other], asOf).queries, [sheet(1), other]);
});

test('day 180 still qualifies through a shared parent, without inferring different uses', () => {
  const older = sellerProduct(1, 'linens', { availableDate: '2026-06-26', parent: 'BEDDING001' });
  const recent = sellerProduct(2, 'linens', { parent: older.parent, use: 'unknown' });
  const { shops: [shop], queries } = shopCandidates([older, recent], asOf);
  assert.equal(shop.breakout, true);
  assert.equal(shop.boutique, false);
  assert.deepEqual(shop.items, [older]);
  assert.equal(shop.breakoutItem, recent);
  assert.deepEqual(queries, []);
  assert.equal(requestUS({ asOf, route: 2, shop: JSON.parse(JSON.stringify(shop)) }).sellerId, shop.id);
  assert.throws(() => requestUS({ asOf, route: 2, shop: { ...shop, breakoutItem: null } }), /原始卖家/);
});

test('prefer identifiable sellers and replace a failed name lookup within the existing allowance', () => {
  const possible = [
    sellerProduct(1, 'one'),
    sellerProduct(2, 'two', { sellerName: ' SHARED ', price: 10 }),
    sellerProduct(3, 'retail', { sellerName: 'Amazon' }),
    sellerProduct(4, 'retail2', { sellerName: 'Wholesale', sellerType: 'AMAZON' }),
    ...['Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh'].map((name, i) =>
      sellerProduct(5 + i, name, { sellerName: name })),
  ];
  const { shops } = shopCandidates(possible, asOf, ['one']);
  const [first] = shops;
  assert.deepEqual(shops.map((shop) => shop.id), ['Third', 'Fourth', 'Fifth', 'Sixth']);
  assert.equal(shopCandidates(possible.slice(0, 4), asOf).shops[0].ambiguous, true);
  const attempts = [requestUS({ route: 2, asOf, shop: first })];
  const [namesake] = shopCandidates([sellerProduct(11, 'new', { sellerName: ' THIRD ' })], asOf).shops;
  assert.throws(() => requestUS({ route: 2, asOf, shop: namesake }, attempts), /同名目录/);
  const replacement = shopCandidates(possible.filter((row) => row.sellerId !== first.id), asOf).shops;
  assert.equal(replacement.at(-1).id, 'Seventh');
  for (const shop of replacement.slice(0, 3)) attempts.push(requestUS({ route: 2, asOf, shop }, attempts));
  assert.throws(() => requestUS({ route: 2, asOf, shop: replacement.at(-1) }, attempts), /已满/);
});

const [wanted] = shopCandidates([sellerProduct(1, 'wanted')], asOf).shops;
const directory = requestUS({ route: 2, asOf, shop: wanted });

test('54 mismatches and 46 missing IDs produce zero attributed rows without discarding real product leads', () => {
  const rows = Array.from({ length: 100 }, (_, index) => sellerProduct(index, index < 54 ? 'other' : null));
  rows[97].price = 29;
  rows[98].monthlySales = 0;
  rows[99].monthlySalesScope = 'family';
  const observed = readUS(directory, { ...page(rows), sellerId: wanted.id });
  assert.deepEqual(observed.identity, { matched: 0, verified: 0, mismatched: 54, missing: 46 });
  assert.equal(observed.status, 'missing');
  assert.deepEqual(observed.rows, []);
  assert.deepEqual(observed.awaitingPurchase, []);
  assert.deepEqual(observed.independent, rows.slice(0, 97));
});

test('only unopposed same-day evidence for the same US child can fill a missing seller ID', () => {
  const rows = Array.from({ length: 7 }, (_, i) => sellerProduct(i, null));
  rows[0].sellerId = wanted.id;
  rows[1].sellerId = 'other';
  rows[3].sellerName = 'Other';
  const proof = (i, overrides) => ({
    asin: rows[i].asin, sellerId: wanted.id, sellerName: wanted.name, ref: { day: asOf, hash: 'checked' }, ...overrides,
  });
  const evidence = [
    proof(1), proof(2), proof(3), proof(4, { ref: { day: '2026-12-23', hash: 'old' } }),
    proof(5), proof(5, { sellerId: 'other' }), proof(6, { marketplace: 'CA' }),
  ];
  const observed = readUS(directory, page(rows), evidence);
  assert.deepEqual(observed.rows, [rows[0], rows[2]]);
  assert.deepEqual(observed.independent, [rows[1], ...rows.slice(3)]);
  assert.deepEqual(observed.identity, { matched: 1, verified: 1, mismatched: 1, missing: 4 });
  assert.equal(rows[2].sellerId, null);
  const namesake = { ...rows[0], sellerName: 'Other' };
  const changed = readUS(directory, page([namesake]), evidence);
  assert.deepEqual(changed.rows, []);
  assert.deepEqual(changed.independent, [namesake]);
  for (const sellerId of ['elsewhere', 123]) {
    const conflict = readUS(directory, page([rows[2], { ...rows[2], sellerId }]), evidence);
    assert.deepEqual(conflict.rows, []);
    assert.equal(conflict.identity.verified, 0);
  }
});

test('supply gap uses stars without age or review filters, and only an explicit request starts a new FBM lookup', () => {
  const low = requestUS({ asOf, route: 3 });
  const rows = [
    product(1, { rating: 3.2, reviewCount: null, availableDate: null }),
    product(2, { rating: 4.1, monthlySales: 1000 }),
    product(3, { rating: 4.1, monthlySales: 1001 }),
  ];
  assert.deepEqual(readUS(low, page(rows)).rows, rows.slice(0, 2));
  assert.throws(() => requestUS({ asOf, route: 3, group: 'C' }));
  const fbm = requestUS({ asOf, route: 3, group: 'C', requested: true });
  const existing = product(4, { fulfillment: 'FBM', monthlySales: 1100 });
  assert.deepEqual([...rows, existing].filter(fbmLead), [existing]);
  assert.equal(readUS(fbm, page([existing])).rows.length, 0);
  assert.equal(readUS(fbm, page([product(5, { fulfillment: 'FBM' })])).rows.length, 1);
});

test('B uses two observed terms at most, keeps a real zero and does not count click share as conversion share', () => {
  const monthly = {
    items: [
      { keyword: 'one', purchases: 1000, cvsShareRate: 0.1 },
      { keyword: 'two', purchases: 5000, purchaseRate: 0.02, monopolyClickRate: 0.1 },
      { keyword: 'another', purchases: 0, cvsShareRate: 0 },
    ],
    dateType: 'MONTH',
    date: month,
    page: { cursor: 0 },
  };
  const first = requestUS(term('one'));
  const second = requestUS(term('two'), [first]);
  const preferred = (request) => readUS(request, monthly).leads.map((row) => row.preferred);
  assert.deepEqual([first, second, requestUS(term('another'))].map(preferred), [[true], [null], [false]]);
  assert.throws(() => readUS(first, { ...monthly, date: '202610' }));
  const seen = [first, second];
  assert.throws(() => requestUS({ ...term('two'), action: 'products', monthly: { ...monthly, items: [] } }, seen));
  assert.throws(() => requestUS(term('another'), seen));
  const products = requestUS({ ...term('one'), action: 'products', monthly }, seen);
  assert.equal(products.preferred, true);
  assert.equal(products.params.keyword, 'one');
  assert.throws(() => requestUS(term('ONE'), seen));
});
