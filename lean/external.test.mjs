import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  directions,
  externalPage,
  externalProducts,
  externalStart,
  externalMetrics,
  selectDirections,
} from './external.mjs';

const series = (factory, count = 21) => Array.from({ length: count }, (_, i) => factory(i));
const choices = (pages) =>
  pages
    .flatMap((page) => page.rows.filter((row) => row.usable))
    .map(({ id }, i) => ({
      need: '用途 ' + i,
      keyword: 'item ' + i,
      refs: [id],
      reason: '标题给出规格 ' + i,
    }));
const [opportunity, arrivals] = externalStart(4, 1);
const domestic = [
  externalPage(opportunity, {
    ref: 'first',
    body: {
      selected_kind: 'opportunity',
      url: 'https://pages-fast.1688.com/wow/cbu/1688pc/pc-home/test/index.html',
      items: series((i) => ({
        title: '商机 ' + i,
        price: 1,
        source_url: 'https://detail.1688.com/offer/' + i + '.html',
      })),
    },
  }),
  externalPage(arrivals, {
    ref: 'second',
    body: {
      ranking_kind: 'new_arrival',
      url: 'https://air.1688.com/kapp/1688-global/sales/cn-ranking?countryCode=CN&platform=cbu&rankingName=New_Arrivals',
      items: series((i) => ({ title: '新品 ' + i })),
    },
  }),
];

test('国内按启动轮次切组，恢复不变，两榜合计五方向，原始标题与出处可回读', () => {
  const pairs = [1, 1, 2, 3].map((n) => externalStart(4, n).map((r) => r.params.label));
  assert.deepEqual(pairs[0], ['商机选品', '人气新品榜']);
  assert.deepEqual(pairs[0], pairs[1]);
  assert.deepEqual(pairs[2], ['近期趋势', '上新']);
  assert.deepEqual(pairs[0], pairs[3]);
  const all = choices(domestic);
  assert.equal(all.length, 40);
  const plan = directions(domestic, all.slice(18, 23));
  assert.equal(plan.requests.length, 5);
  assert.equal(plan.requests[0].idea.sources[0].row.price, undefined);
  assert.equal(plan.requests[2].idea.sources[0].row.title, '新品 0');
  assert.equal(plan.requests[2].idea.sources[0].ref, 'second');
  assert.throws(() => directions(domestic, all.slice(18, 24)), /两榜/);
  assert.throws(() => directions(domestic, [all[0], { ...all[1], keyword: 'ITEM  0' }]), /原文/);
  assert.throws(() => directions([domestic[0], domestic[0]], []), /重复/);
  assert.throws(
    () =>
      externalPage(arrivals, {
        ref: 1,
        body: {
          ranking_kind: 'new_arrival',
          url: 'https://air.1688.com/kapp/1688-global/sales/cn-ranking?countryCode=US&platform=cbu&rankingName=New_Arrivals',
          items: [{ title: 'other' }],
        },
      }),
    /榜名/
  );
});

const [reddit, pin, etsy] = externalStart(5, 1);
const posts = series((i) => ({
  type: 'post',
  title: 'Request ' + i,
  text: 'Want ' + i,
  url: '/r/BuyItForLife/comments/' + i,
}));
const pinBody = {
  url: pin.params.url,
  view: 'shopping',
  order: 'outbound_clicks',
  items: series((i) => ({ category: 'C' + i, change: 0 })),
};
const edit = series((i) => ({
  title: 'E' + i,
  price: i ? 130 : 29.99,
  physical: true,
  currency: 'USD',
  url: 'https://etsy.com/listing/' + i,
}));
const pages = [
  externalPage(reddit, { params: reddit.params, ref: 11, body: { items: posts } }),
  externalPage(pin, { ref: 12, body: pinBody }),
  externalPage(etsy, { ref: 13, body: { url: etsy.params.url, items: edit } }),
];
test('站外三处取原序前20，限制求购帖窗口和购物趋势读法，精选截取后按同一实物美元价取舍', () => {
  assert.equal(choices(pages).length, 60);
  assert.equal(pages[0].rows[0].text, 'Want 0');
  assert.equal(pages[1].rows[0].change, 0);
  assert.equal(pages[2].rows[0].price, 29.99);
  const items = structuredClone(edit);
  items[0].price = 29.98;
  items[1].physical = false;
  items[2].currency = 'CAD';
  const filtered = externalPage(etsy, { ref: 1, body: { url: etsy.params.url, items } });
  assert.equal(choices([filtered]).length, 17);
  assert.throws(() => directions([filtered], [{ ...choices(pages)[40] }]), /原文/);
  assert.throws(
    () =>
      externalPage(reddit, {
        ref: 2,
        body: { items: posts },
        params: { ...reddit.params, arguments: { ...reddit.params.arguments, timeRange: 'month' } },
      }),
    /检索/
  );
  assert.throws(() => externalPage(pin, { ref: 3, body: { ...pinBody, order: 'popularity' } }), /点击/);
  assert.throws(() => externalPage(pin, { ref: 3, body: { ...pinBody, items: [] } }), /空页/);
  const partial = directions(
    [
      externalPage(pin, { status: 'failed' }),
      externalPage(reddit, {
        ref: 4,
        params: reddit.params,
        body: { items: [] },
      }),
    ],
    []
  );
  assert.deepEqual(
    partial.sources.map((p) => p.status),
    ['failed', 'empty']
  );
  assert.deepEqual(partial.missingSources, ['etsy']);
});

const product = {
  asin: 'TEST000001',
  parent: 'TEST000002',
  price: 29.99,
  monthlySales: 60,
  title: 'A set',
  monthlySalesScope: 'representative_variant',
  bestSellingVariant: true,
};
const reply = (params, items = []) => ({
  params,
  ref: 23,
  body: { page: { cursor: 0, size: 100, hasMore: true, nextCursor: 100 }, dataMode: 'NEAR_30_DAYS', items },
});
test('两路同口径查美站代表款首屏，保留原行与反查去向，空页不换词，复用后只有五个待查时免词表', () => {
  for (const inputs of [domestic, pages]) {
    const all = choices(inputs);
    const [req] = directions(inputs, all.slice(0, 1)).requests;
    const params = req.params;
    assert.deepEqual(params.sales, { min: 60 });
    assert.deepEqual(params.price, { min: 29.99 });
    assert.deepEqual(params.page, { cursor: 0, size: 100 });
    const result = externalProducts(
      req,
      reply(params, [
        product,
        { ...product, monthlySales: 59 },
        { ...product, price: 29.98 },
        { ...product, bestSellingVariant: false },
        { ...product, monthlySalesScope: 'parent' },
      ])
    );
    assert.deepEqual(result.rows, [product]);
    assert.equal(result.nextCursor, null);
    assert.equal(result.idea.sources[0].row.id, all[0].refs[0]);
    assert.throws(() => externalProducts(req, reply({ ...params, reviewCount: { min: 10 } })), /反查/);
    assert.equal(externalProducts(req, reply(params, [{ ...product, monthlySales: null }])).status, 'missing');
    if (req.route === 5) {
      const plan = directions(inputs, all.slice(0, 6), { reused: [reply(params)] });
      assert.equal(plan.reused[0].status, 'empty');
      assert.equal(plan.requests.length, 5);
      assert.equal(plan.needsChoice, false);
    }
  }
});

const metric = (keywords, month = '202611') => ({
  ref: { hash: 'test', tool: 'keyword_batch_info' },
  params: { keywords, marketplace: 'US' },
  body: {
    month,
    items: keywords.map((keyword, i) =>
      i === 2 ? { keyword, resultStatus: 'no_data' } : { keyword, avgPrice: 29.99, purchaseVolume: i, avgReviews: 0 }
    ),
  },
});
test('超过五个待查才按月预筛，60词最多三批，缺项不补零，例外保留依据，三处共用五个新增名额', () => {
  const all = choices(pages);
  const metrics = [metric(['item 0'], '202610'), metric(['item 59'])];
  const plan = directions(pages, all, { metrics, month: '202611' });
  assert.deepEqual(
    plan.requests.map((r) => r.params.keywords.length),
    [20, 20, 19]
  );
  const receipts = plan.requests.map((r) => metric(r.params.keywords)).reverse();
  const table = externalMetrics(plan, receipts);
  assert.equal(table[0].metrics.preferred, false);
  assert.equal(table[0].metrics.avgReviews, 0);
  assert.equal(table[1].metrics.preferred, true);
  assert.equal(table[2].metrics.preferred, null);
  assert.equal(table[2].metrics.purchaseVolume, null);
  assert.equal(table[59].metrics.month, '202611');
  const picked = [all[2], all[21], all[41]].map(({ need }) => ({ need, reason: '原文明确为整套' }));
  const chosen = selectDirections(plan, picked, receipts);
  assert.deepEqual(
    chosen.requests.map((r) => r.params.keyword),
    ['item 2', 'item 21', 'item 41']
  );
  assert.throws(() => selectDirections(plan, all.slice(0, 6), receipts), /五个/);
  assert.throws(() => externalMetrics(plan, [receipts[0], receipts[0], receipts[2]]), /词表/);
});
