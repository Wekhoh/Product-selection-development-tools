import { BUSINESS_THRESHOLDS as policy } from '../src/business-thresholds.mjs';
import { canonicalJson, nonemptyStr as text } from '../src/utils/objects.mjs';
import { usSampling, listingFields, readUS } from './domestic-us.mjs';

// Owner decisions 2026-12-26, 第四路从国内商品反查美亚 and 第五路批量关键词预筛.
// These caps govern new lookups, never the shared pool or scoring.
export const externalLimits = Object.freeze({
  confirmed_at: '2026-12-26',
  provenance: 'Owner blueprint §第四路从国内商品反查美亚 and §第五路批量关键词预筛',
  sample: 20,
  directions: 5,
  keywordBatch: 20,
  minSales: 60,
  products: usSampling.pageSize,
});
const limits = externalLimits;
const domestic = [
  { opportunity: '商机选品', new_arrival: '人气新品榜' },
  { domestic_rising: '近期趋势', supplier_new: '上新' },
];
const etsy = 'https://www.etsy.com/featured/the-etsy-edit';
const pinterest = 'https://trends.pinterest.com/?country=US';
const check = (condition, message) => {
  if (!condition) throw Error(message);
};
const normalize = (term) => term.trim().replace(/\s+/g, ' ').toLowerCase();
const hasRef = (ref) => text(ref) || Number.isSafeInteger(ref) || text(ref?.hash);
const sellerRef = (ref, tool) =>
  hasRef(ref) && (!ref?.provider || ref.provider === 'sellersprite') && (!ref?.tool || ref.tool === tool);

// round is the persisted start ordinal of this route, not the number of
// products processed or the number of times an assistant has reconnected.
export function externalStart(route, round) {
  check([4, 5].includes(route) && Number.isSafeInteger(round) && round > 0, '外部来源或轮次无效');
  function page(source, url, label, extra = {}) {
    return {
      route,
      round,
      source,
      provider: 'assistant',
      tool: 'read_page',
      params: { url, label, limit: limits.sample, ...extra },
    };
  }
  if (route === 4)
    return Object.entries(domestic[(round - 1) % domestic.length]).map(([source, label]) =>
      page(source, 'https://www.1688.com/', label, { browser: 'isolated_1688', fields: ['title', 'source_url'] })
    );
  return [
    {
      route,
      round,
      source: 'reddit',
      provider: 'sellersprite',
      tool: 'external_call',
      params: {
        id: 'social_reddit_search',
        arguments: { query: 'subreddit:BuyItForLife AND flair:Request', searchType: 'post', timeRange: 'week' },
      },
    },
    page('pinterest', pinterest, '美国购物趋势', { order: 'outbound_clicks', fields: ['category', 'change'] }),
    page('etsy', etsy, 'The Etsy Edit', { fields: ['title', 'url', 'currency', 'price', 'physical'] }),
  ];
}

function pageAddress(raw) {
  const url = URL.parse(raw);
  check(url?.protocol === 'https:' && !url.username && !url.password && !url.port, '来源地址无效');
  return url;
}

function verifyChart(source, body) {
  const url = pageAddress(body.url);
  const host = url.hostname,
    path = url.pathname;
  const selected = body.selected_kind ?? body.ranking_kind;
  check(selected === source && (!body.ranking_kind || body.ranking_kind === source), '未核对到本轮国内入口');
  if (source === 'opportunity') {
    check(host === 'pages-fast.1688.com' && path.startsWith('/wow/cbu/1688pc/pc-home/'), '商机选品入口不符');
  } else if (source === 'supplier_new') {
    check(host === 'air.1688.com' && path === '/kapp/1688-pc/new-close-products/', '上新入口不符');
  } else {
    const ranking = source === 'new_arrival' ? 'New_Arrivals' : 'TRENDING';
    const query = url.searchParams;
    check(
      host === 'air.1688.com' &&
        /^\/kapp\/1688-global\/sales\/(?:cn-)?ranking\/?$/.test(path) &&
        query.get('countryCode') === 'CN' &&
        query.get('platform') === 'cbu' &&
        query.get('rankingName') === ranking &&
        ['countryCode', 'platform', 'rankingName'].every((k) => query.getAll(k).length === 1),
      '国内榜名或区域不符'
    );
  }
}

function sourceRow(request, body, row) {
  const { source, route } = request;
  if (route === 4) {
    check(!row.ranking_kind || row.ranking_kind === source, '国内榜行来源冲突');
    const address = row.source_url ?? body.url;
    if (address !== body.url) {
      const link = pageAddress(address);
      check(link.hostname === 'detail.1688.com' && /^\/offer\/\d+\.html$/.test(link.pathname), '国内商品链接不符');
    }
    return { title: row.title, url: address };
  }
  if (source === 'reddit') {
    const url = new URL(row.url, 'https://www.reddit.com');
    check(
      row.type === 'post' &&
        url.protocol === 'https:' &&
        ['reddit.com', 'www.reddit.com'].includes(url.hostname) &&
        /^\/r\/BuyItForLife\/comments\//i.test(url.pathname) &&
        !url.username &&
        !url.password &&
        (!row.community || row.community.toLowerCase() === 'buyitforlife'),
      '求购帖原文出处不符'
    );
    return { title: row.title, text: row.text ?? null, url: url.href };
  }
  if (source === 'pinterest') return { title: row.category, change: row.change ?? null, url: body.url };
  const link = pageAddress(row.url);
  check(
    ['www.etsy.com', 'etsy.com'].includes(link.hostname) && link.pathname.startsWith('/listing/'),
    '精选商品链接不符'
  );
  return {
    title: row.title,
    url: row.url,
    price: row.price,
    currency: row.currency,
    physical: row.physical,
    usable:
      row.currency === 'USD' &&
      row.physical === true &&
      Number.isFinite(row.price) &&
      row.price >= policy.minimum_reference_price_usd,
  };
}

// The assistant reads the browser. Missing controls, blocked reads and blank
// pages cannot masquerade as a successfully read empty list.
export function externalPage(request, { body, ref, params, status = 'ok' }) {
  const { route, round, source } = request;
  const expected = externalStart(route, round).find((r) => r.source === source);
  check(
    expected &&
      expected.provider === request.provider &&
      expected.tool === request.tool &&
      canonicalJson(request.params) === canonicalJson(expected.params),
    '非本轮首查'
  );
  const page = { route, round, source, ref, status, rows: [] };
  if (['failed', 'not_requested', 'unauthorized', 'blocked'].includes(status)) return page;
  check(status === 'ok' && hasRef(ref) && Array.isArray(body?.items), '来源读取不完整');
  if (route === 4) verifyChart(source, body);
  else if (source === 'reddit') {
    check(
      sellerRef(ref, request.tool) &&
        (params?.marketplace ?? 'US') === 'US' &&
        params?.id === expected.params.id &&
        canonicalJson(params.arguments) === canonicalJson(expected.params.arguments),
      '求购帖检索条件不符'
    );
  } else if (source === 'pinterest') {
    const url = pageAddress(body.url);
    check(
      url.origin + url.pathname + url.search === pinterest &&
        body.view === 'shopping' &&
        body.order === 'outbound_clicks',
      '需要美国购物趋势的站外点击榜'
    );
  } else {
    const url = pageAddress(body.url);
    check(url.origin + url.pathname + url.search === etsy, '需要 Etsy 综合精选首页');
  }
  if (source !== 'reddit') {
    check(body.items.length || body.empty === true, '未见有效空页依据');
    if (body.visibleCount != null)
      check(body.items.length >= Math.min(body.visibleCount, limits.sample), '可见行未读全');
  }
  page.rows = body.items.slice(0, limits.sample).map((entry, index) => {
    const row = sourceRow(request, body, entry);
    return { ...row, id: [route, round, source, index + 1].join('/'), usable: text(row.title) && row.usable !== false };
  });
  if (!page.rows.length) page.status = 'empty';
  return page;
}

function productRequest(plan, idea) {
  return {
    route: plan.route,
    round: plan.round,
    source: idea.sources[0].source,
    idea,
    provider: 'sellersprite',
    tool: 'asin_list',
    params: {
      marketplace: 'US',
      keyword: idea.keyword,
      bestSellingVariant: true,
      price: { min: policy.minimum_reference_price_usd },
      sales: { min: limits.minSales },
      orderField: 'total_units',
      desc: true,
      page: { cursor: 0, size: limits.products },
      includeFields: [...listingFields],
    },
  };
}

function matchesProduct(params, keyword) {
  return (
    params?.marketplace === 'US' &&
    text(params.keyword) &&
    normalize(keyword) === normalize(params.keyword) &&
    (params.bestSellingVariant ?? params.bestsellingvariant) === true &&
    (params.orderField ?? params.orderfield) === 'total_units' &&
    params.desc === true &&
    ['0', 0].includes(params.page?.cursor) &&
    params.page.size === limits.products &&
    params.price?.min === policy.minimum_reference_price_usd &&
    params.sales?.min === limits.minSales &&
    params.price.max == null &&
    params.sales.max == null &&
    Object.keys(params).every((k) =>
      [
        'marketplace',
        'keyword',
        'bestsellingvariant',
        'orderfield',
        'desc',
        'page',
        'price',
        'sales',
        'includefields',
      ].includes(k.toLowerCase())
    )
  );
}

export function externalProducts(request, { body, ref, params }) {
  const { route, round, source, idea } = request;
  check(
    request.tool === 'asin_list' &&
      request.provider === 'sellersprite' &&
      sellerRef(ref, request.tool) &&
      matchesProduct(params, idea.keyword) &&
      matchesProduct(request.params, idea.keyword) &&
      Array.isArray(body?.items) &&
      body.items.length <= limits.products,
    '美亚反查对象、条件或首页原件不符'
  );
  const page = readUS(request, body);
  return { ...page, route, round, source, idea, ref, observed: body.items.length };
}

const monthKey = (value) => typeof value === 'string' && /^\d{4}(0[1-9]|1[0-2])$/.test(value);

// Only verified current receipts supplied by the shared lookup layer may be
// reused. A previously seen word or a different archive month is insufficient.
export function directions(pages, choices, { month, reused = [], metrics = [], findProduct } = {}) {
  const { route, round } = pages[0];
  if (route === 4) check(choices.length <= limits.directions, '两榜合计最多五个方向');
  const missing = new Set(externalStart(route, round).map((r) => r.source));
  const origins = new Map();
  for (const page of pages) {
    check(page.route === route && page.round === round && missing.delete(page.source), '同一入口重复或跨轮');
    for (const row of page.rows) if (row.usable) origins.set(row.id, { source: page.source, ref: page.ref, row });
  }
  const needs = new Set(),
    keywords = new Set(),
    used = new Set();
  const plan = {
    route,
    round,
    missingSources: [...missing],
    sources: pages.map(({ source, status, ref }) => ({ source, status, ref })),
    ideas: [],
    reused: [],
    requests: [],
    needsChoice: false,
  };
  for (const { need, keyword, refs, reason } of choices) {
    check(
      text(need) &&
        text(keyword) &&
        text(reason) &&
        Array.isArray(refs) &&
        refs.length &&
        refs.every((id) => origins.has(id) && !used.has(id)) &&
        !needs.has(normalize(need)) &&
        !keywords.has(normalize(keyword)),
      '每个需求须有独立原文、一个产品词和选取依据'
    );
    needs.add(normalize(need));
    keywords.add(normalize(keyword));
    refs.forEach((id) => used.add(id));
    const idea = { need, keyword: keyword.trim(), reason, sources: refs.map((id) => origins.get(id)) };
    const prior = reused.find((r) => matchesProduct(r.params, keyword)) ?? findProduct?.(productRequest(plan, idea));
    if (prior) plan.reused.push(externalProducts(productRequest(plan, idea), prior));
    else plan.ideas.push(idea);
  }
  if (plan.ideas.length <= limits.directions) {
    plan.requests = plan.ideas.map((idea) => productRequest(plan, idea));
    return plan;
  }
  plan.needsChoice = true;
  plan.month = month ?? null;
  plan.cached = metrics.filter(
    (r) =>
      monthKey(month) &&
      r.body?.month === month &&
      r.params?.marketplace === 'US' &&
      Array.isArray(r.params.keywords) &&
      r.ref?.tool === 'keyword_batch_info' &&
      sellerRef(r.ref, 'keyword_batch_info') &&
      Array.isArray(r.body.items)
  );
  const known = new Set(plan.cached.flatMap((r) => r.params.keywords.map(normalize)));
  const pending = plan.ideas.map((idea) => idea.keyword).filter((term) => !known.has(normalize(term)));
  for (let i = 0; i < pending.length; i += limits.keywordBatch) {
    plan.requests.push({
      route,
      round,
      source: 'keyword_screen',
      provider: 'sellersprite',
      tool: 'keyword_batch_info',
      params: { marketplace: 'US', keywords: pending.slice(i, i + limits.keywordBatch) },
    });
  }
  return plan;
}

export function externalMetrics(plan, receipts) {
  check(plan.needsChoice && receipts.length === plan.requests.length, '需要本轮批量词表原件');
  const batch = (params) => canonicalJson(params.keywords.map(normalize).sort());
  const expected = new Set(plan.requests.map((r) => batch(r.params)));
  const metrics = new Map();
  for (const [i, response] of [...receipts, ...plan.cached].entries()) {
    const { body, params, ref } = response;
    check(
      sellerRef(ref, 'keyword_batch_info') &&
        params?.marketplace === 'US' &&
        Array.isArray(params.keywords) &&
        Array.isArray(body?.items) &&
        monthKey(body.month) &&
        (!plan.month || body.month === plan.month) &&
        (i >= receipts.length || expected.delete(batch(params))),
      '词表来源、月份或关键词不符'
    );
    for (const word of params.keywords) {
      const row = body.items.find((item) => text(item.keyword) && normalize(item.keyword) === normalize(word));
      const fields = ['avgPrice', 'purchaseVolume', 'avgReviews', 'exactPpc', 'monopolyClickRate', 'searchVolume'];
      const data = Object.fromEntries(
        fields.map((key) => [key, row?.resultStatus !== 'no_data' && Number.isFinite(row?.[key]) ? row[key] : null])
      );
      const preferred =
        data.avgPrice == null || data.purchaseVolume == null
          ? null
          : data.avgPrice >= policy.minimum_reference_price_usd && data.purchaseVolume > 0;
      metrics.set(normalize(word), { month: body.month, ref, preferred, ...data });
    }
  }
  return plan.ideas.map((idea) => ({ ...idea, metrics: metrics.get(normalize(idea.keyword)) }));
}

export function selectDirections(plan, choices, receipts) {
  const ideas = externalMetrics(plan, receipts);
  check(
    choices.length <= limits.directions && new Set(choices.map((c) => c.need)).size === choices.length,
    '三渠道合计最多新增五个不同方向'
  );
  const requests = choices.map(({ need, reason }) => {
    const idea = ideas.find((row) => row.need === need);
    check(idea && text(reason), '只可从本轮原词选择，并说明依据和例外');
    return productRequest(plan, { ...idea, selectionReason: reason });
  });
  return { ...plan, ideas, requests, needsChoice: false };
}
