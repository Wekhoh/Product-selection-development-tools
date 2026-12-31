import { BUSINESS_THRESHOLDS as limits } from '../src/business-thresholds.mjs';
import { coverageIssue } from '../src/adapters/mcp-envelope.mjs';
import { calendarDaysBetweenIso, evidenceDay, validIsoDate } from '../src/utils/dates.mjs';
import { canonicalJson, deepFreeze, nonemptyStr } from '../src/utils/objects.mjs';

// These are US discovery samples only. They never gate pricing, scores or a different route.
export const usSampling = deepFreeze({
  confirmed_at: '2026-12-26',
  provenance:
    'Owner blueprint §第一路取样与动态补充, §查询组合备选, §第二路选店依据, §第三路入口 A–C, §必须在接口处说清的判断',
  pageSize: 100,
  initial: 3,
  refill: 2,
  maxPages: 3,
  shopUses: 2,
  shopsPerKind: 2,
  shops: 4,
  terms: 2,
  purchases: 1000,
  topShare: 0.1,
  bands: {
    A: { sales: [60, 500], reviewCount: [1, 50], age: 'new' },
    B: { sales: [501, 1000], reviewCount: [1, 50], age: 'new' },
    C: { sales: [60, 300], reviewCount: [1, 100], price: 79.99 },
    D: { sales: [300, 1000], lower: [60, 299], reviewCount: [1, 100], age: 'older' },
    F: { sales: [301], reviewCount: [1, 100], growthAbovePercent: 10 },
  },
  gapSales: [60, 1000],
});

export const listingFields = Object.freeze([
  'asin',
  'parent',
  'title',
  'sku',
  'brand',
  'imageUrl',
  'price',
  'currency',
  'monthlySales',
  'monthlySalesScope',
  'salesGrowth',
  'reviewCount',
  'rating',
  'bestSellingVariant',
  'sellerId',
  'sellerName',
  'availableDate',
  'nodeIdPath',
  'nodeLabelPath',
  'fulfillment',
  'deliveryPrice',
  'badges',
  'variations',
  'pkgDimensions',
  'pkgWeight',
  'dimensions',
  'weight',
]);

// A selected older child gets a current observation before it has a case.
// No alternative products or discovery filters can ride on this request.
export function refreshTarget(...asins) {
  if (!asins.length || !asins.every(validAsin)) throw Error('目标子体不符');
  return {
    provider: 'sellersprite', tool: 'asin_list',
    params: { marketplace: 'US', asins: asins.sort(), page: { cursor: 0, size: asins.length }, includeFields: listingFields },
  };
}

// Ledger spelling. Only unfiltered first pages sized for every requested
// child can be split. Discovery filters and later cursors change scope.
export function refreshIds({ asins, marketplace, page, includefields, ...filters }) {
  if (marketplace === 'US' && Array.isArray(asins) && asins.length && asins.every(validAsin) &&
      page?.cursor === '0' && page.size >= asins.length && Array.isArray(includefields) &&
      includefields.length && !Object.keys(filters).length) return asins;
}

const validAsin = (value) => typeof value === 'string' && /^[A-Z0-9]{10}$/.test(value);
const keywordKey = (term) => term.trim().toLowerCase();
const ago = (asOf, days) => new Date(Date.parse(asOf) - days * 86400000).toISOString().slice(0, 10);
const inclusive = ([min, max]) => (max == null ? { min } : { min, max });
const inRange = (value, range) =>
  Number.isFinite(value) && value >= range.min && (range.max == null || value <= range.max);
const knownUS = (row) =>
  (!row.marketplace || row.marketplace === 'US') &&
  (!row.currency || row.currency === 'USD' || (row.marketplace === 'US' && row.currency === '$'));
export function familyRow(row) {
  return row.asin && row.asin === row.parent && row.variations > 1;
}

export function isRepresentative(row) {
  return (
    !familyRow(row) && row.monthlySalesScope === 'representative_variant' &&
    (row.bestSellingVariant === true || (row.variations === 1 && row.bestSellingVariant == null))
  );
}

function bandFilters(group, asOf, lower) {
  if (!Object.hasOwn(usSampling.bands, group)) throw Error('无此站内商品组合');
  const band = usSampling.bands[group];
  if (!band || (lower && !band.lower)) throw Error('无此站内商品组合');
  const filters = {
    price: { min: band.price ?? limits.minimum_reference_price_usd },
    sales: inclusive(lower ? band.lower : band.sales),
    reviewCount: inclusive(band.reviewCount),
  };
  if (band.age === 'new') {
    filters.launchDateFrom = ago(asOf, limits.newcomer_max_age_days);
    filters.launchDateTo = asOf;
  }
  if (band.age === 'older') filters.launchDateTo = ago(asOf, limits.newcomer_max_age_days + 1);
  // SellerSprite's returned growth is in percentage points. Exclude the exact boundary locally.
  if (band.growthAbovePercent != null) filters.salesGrowth = { min: band.growthAbovePercent };
  return filters;
}

const soldRepresentative = (row) =>
  isRepresentative(row) && Number.isSafeInteger(row.monthlySales) && row.monthlySales > 0;

function match(row, filters) {
  if (!knownUS(row) || !validAsin(row.asin) || !nonemptyStr(row.title) || !inRange(row.price, filters.price))
    return false;
  if (filters.sales && (!soldRepresentative(row) || !inRange(row.monthlySales, filters.sales))) return false;
  if (filters.reviewCount && (!Number.isSafeInteger(row.reviewCount) || !inRange(row.reviewCount, filters.reviewCount)))
    return false;
  if (filters.salesGrowth && !(Number.isFinite(row.salesGrowth) && row.salesGrowth > filters.salesGrowth.min))
    return false;
  if (filters.rating && !inRange(row.rating, filters.rating)) return false;
  if (filters.fulfillment && !filters.fulfillment.includes(row.fulfillment)) return false;
  if (filters.launchDateTo) {
    const day = evidenceDay(row.availableDate);
    if (!day || day > filters.launchDateTo || (filters.launchDateFrom && day < filters.launchDateFrom)) return false;
  }
  return true;
}

export const fbmLead = (row) => knownUS(row) && row.fulfillment === 'FBM';

const normalized = (value) => (nonemptyStr(value) ? keywordKey(value).replace(/\s+/g, ' ') : '');
const amazonRetail = (row) =>
  normalized(row.sellerType) === 'amazon' || ['amazon', 'amazon.com'].includes(normalized(row.sellerName));
const confirmedUse = (row) => {
  const use = normalized(row.use);
  return ['unknown', '未知', '不明', '待核'].includes(use) ? '' : use;
};

// A child can link two existing groups by parent and known opportunity.
// Only deduplicate here for seller discovery, not for the ordinary product pool.
function shopProducts(items) {
  const aliases = new Map();
  for (const row of items) {
    const keys = [row.asin];
    if (nonemptyStr(row.parent)) keys.push(row.parent.trim());
    if (nonemptyStr(row.opportunity)) keys.push('need:' + normalized(row.opportunity));
    const [product = { keys: new Set(), row }, ...linked] = new Set(keys.map((key) => aliases.get(key)).filter(Boolean));
    for (const other of linked) {
      if (!confirmedUse(product.row) && confirmedUse(other.row)) product.row = other.row;
      keys.push(...other.keys);
    }
    if (!confirmedUse(product.row) && confirmedUse(row)) product.row = row;
    for (const key of keys) {
      aliases.set(key, product);
      product.keys.add(key);
    }
  }
  return [...new Set(aliases.values())].map(({ row }) => row);
}

// Find qualifying sellers and the unresolved uses that could change qualification together.
export function shopCandidates(rows, asOf, preferredIds = []) {
  if (!validIsoDate(asOf)) throw Error('缺少美站观察日');
  const bands = Object.keys(usSampling.bands).map((group) => bandFilters(group, asOf));
  bands.push(bandFilters('D', asOf, true));
  const bySeller = new Map();
  const names = new Map();
  for (const row of rows) {
    const name = normalized(row.sellerName);
    if (!knownUS(row) || !name || !nonemptyStr(row.sellerId)) continue;
    if (!names.has(name)) names.set(name, new Set());
    names.get(name).add(row.sellerId);
    if (![1, 3, 4, 5].includes(row.route) || row.inScope !== true || amazonRetail(row)) continue;
    if (!bands.some((filters) => match(row, filters))) continue;
    if (!bySeller.has(row.sellerId)) bySeller.set(row.sellerId, []);
    bySeller.get(row.sellerId).push(row);
  }
  const shops = [], queries = [];
  for (const [id, items] of bySeller) {
    const products = shopProducts(items);
    const uses = Map.groupBy(products, confirmedUse);
    const unknown = uses.get('') ?? [];
    uses.delete('');
    const boutique = uses.size >= usSampling.shopUses;
    if (!boutique && uses.size + unknown.length >= usSampling.shopUses) queries.push(...unknown);
    // A recent eligible child is valid even if its older sibling represents the common use.
    const recent = items.find((row) => {
      const days = calendarDaysBetweenIso(evidenceDay(row.availableDate), asOf);
      return days != null && days >= 0 && days <= limits.boutique_breakout_max_age_days;
    });
    if (!boutique && !recent) continue;
    const name = products[0].sellerName.trim();
    const key = normalized(name);
    const ambiguous = names.get(key).size > 1 || items.some((row) => normalized(row.sellerName) !== key);
    const shop = { id, name, boutique, breakout: Boolean(recent), items: products, ambiguous };
    if (recent && !products.includes(recent)) shop.breakoutItem = recent;
    shops.push(shop);
  }
  const preference = (shop) =>
    preferredIds.indexOf(shop.id) < 0 ? preferredIds.length : preferredIds.indexOf(shop.id);
  shops.sort((a, b) => preference(a) - preference(b));
  const selected = [];
  const remaining = { boutique: usSampling.shopsPerKind, breakout: usSampling.shopsPerKind };
  for (const ambiguous of [false, true]) {
    const tier = shops.filter((shop) => shop.ambiguous === ambiguous);
    for (const kind of Object.keys(remaining)) {
      const slots = Math.min(remaining[kind], usSampling.shops - selected.length);
      const available = tier.filter((shop) => shop[kind] && !selected.includes(shop)).slice(0, slots);
      selected.push(...available);
      remaining[kind] -= available.length;
    }
    selected.push(...tier.filter((shop) => !selected.includes(shop)).slice(0, usSampling.shops - selected.length));
    if (selected.length >= usSampling.shops) break;
  }
  return { shops: selected, queries };
}

function itemsOf(body) {
  if (
    !body ||
    body.isError ||
    body.error ||
    body.success === false ||
    !knownUS(body) ||
    !Array.isArray(body.items) ||
    body.items.length > usSampling.pageSize ||
    body.items.some((row) => !row || typeof row !== 'object' || Array.isArray(row))
  )
    throw Error('无有效美站列表回执');
  return body.items;
}

// Read row fields only. The request's seed and the response container are never
// substitutes for a missing row value. Keep both spellings when they disagree.
export function termRows(body) {
  return itemsOf(body).map((row, index) => {
    const values = [row.keyword, row.keywords, row.query, row.searchTerm].filter(nonemptyStr);
    const conflict = new Set(values.map(keywordKey)).size > 1;
    const issue = conflict ? 'conflict' : values.length ? null : 'missing';
    return { ...row, index, keyword: issue ? null : values[0].trim(), issue, originals: values };
  });
}

export function termLeads(rows, ref) {
  const leads = [];
  for (const row of rows) {
    if (!row.keyword || !knownUS(row)) continue;
    for (const field of ['relationAsinList', 'araAsinList', 'top3Asins']) {
      for (const [index, product] of (row[field] ?? []).entries()) {
        if (!validAsin(product.asin) || !knownUS(product)) continue;
        const share = field === 'araAsinList' ? product.conversionShareRate : product.conversionShare;
        const path = 'items[' + row.index + '].' + field + '[' + index + ']';
        const lead = {
          asin: product.asin,
          title: product.title,
          price: product.price,
          ref,
          path,
          field,
          keyword: row.keyword,
          period: row.month ?? row.period,
        };
        if (field !== 'relationAsinList' && Number.isFinite(share) && share >= 0 && share <= 1)
          lead.conversion = { asin: product.asin, share, ref, path };
        leads.push(lead);
      }
    }
  }
  return leads;
}

export function byRequestedAsin(asins, items) {
  const wanted = new Set(asins);
  if (!wanted.size || !asins.every(validAsin)) throw Error('请求子体不明');
  const matched = items.filter(
    (row) => knownUS(row) && wanted.has(row.asin) && (!row.resultStatus || row.resultStatus === 'success')
  );
  const found = new Set(matched.map((row) => row.asin));
  return { matched, missing: [...wanted].filter((id) => !found.has(id)), unexpected: items.length - matched.length };
}

function monthlyTerms(body, month, keyword, terms = termRows(body)) {
  if (!/^[0-9]{4}(0[1-9]|1[0-2])$/.test(month) || body?.dateType !== 'MONTH' || body.date !== month) {
    throw Error('需要同月 ABA 原始月表');
  }
  const key = keywordKey(keyword);
  return terms
    .filter((row) => row.keyword && knownUS(row) && keywordKey(row.keyword) === key)
    .map((row) => {
      const known =
        Number.isSafeInteger(row.purchases) &&
        row.purchases >= 0 &&
        Number.isFinite(row.cvsShareRate) &&
        row.cvsShareRate >= 0 &&
        row.cvsShareRate <= 1;
      const preferred = known ? row.purchases >= usSampling.purchases && row.cvsShareRate <= usSampling.topShare : null;
      return { ...row, month, preferred };
    });
}

function seedFor(input) {
  if (!input.seed?.source) throw Error('缺少真实起点及出处');
  return input.seed;
}

function extension(request, input, prior) {
  const { group } = request;
  const seed = seedFor(input);
  const used = prior.filter((row) => row.group === group);
  request.source = seed.source;
  const { page } = request.params;
  if (group === 'G') {
    if (input.action === 'products') {
      if (!nonemptyStr(seed.keyword) || used.some((row) => row.tool === 'asin_list'))
        throw Error('G 组仅定位一个真实产品词');
      request.params.keyword = seed.keyword;
      return;
    }
    const searchModel = input.searchModel ?? 6;
    if (
      ![6, 5, 3].includes(searchModel) ||
      used.some((row) => row.tool === 'keyword_aba_list') ||
      !(nonemptyStr(seed.keyword) || validAsin(seed.asin))
    )
      throw Error('G 组需要真实产品词或子体且只查一次周榜');
    request.tool = 'keyword_aba_list';
    request.params = {
      marketplace: 'US',
      dateType: 'WEEK',
      searchModel,
      page,
      ...(nonemptyStr(seed.keyword) ? { keyword: seed.keyword } : { asins: [seed.asin] }),
    };
    return;
  }
  if (input.needsMore !== true || !/^\d+(:\d+)+$/.test(seed.nodeIdPath)) throw Error('H 组仅沿已见类目按需扩展');
  const action = input.action ?? 'products';
  if (used.some((row) => row.action === action)) throw Error('H 组同一用途只取一次');
  request.action = action;
  request.path = seed.nodeIdPath;
  if (action === 'stats' || action === 'nodes') {
    request.tool = action === 'stats' ? 'category_stats_list' : 'category_search';
    request.params = { marketplace: 'US', categoryId: seed.nodeIdPath.split(':').slice(0, -1).join(':'), page };
    if (action === 'stats') request.params.dataRange = 'LAST_30_DAYS';
    return;
  }
  if (used.some((row) => ['board', 'products'].includes(row.action) && row.path !== request.path))
    throw Error('H 组只选一个类目');
  if (action === 'board') {
    if (!/^[a-z][a-z0-9-]*$/.test(seed.categorySlug ?? '')) throw Error('实时榜单需网址中的类目路径词');
    request.tool = 'external_call';
    request.params = {
      id: input.bestsellers ? 'live_category_bestsellers' : 'live_category_newreleases',
      arguments: { marketplace: 'US', categorySlug: seed.categorySlug, page: 1 },
    };
  } else if (action === 'products') {
    if (seed.asins) {
      if (!seed.asins.length || !seed.asins.every(validAsin)) throw Error('缺榜单原始子体');
      request.params.asins = [...new Set(seed.asins)];
    } else request.params.categoryId = seed.nodeIdPath;
  } else throw Error('H 组用途不明');
}

function supplyGap(request, input, prior) {
  const { group, params } = request;
  if (group === 'B') {
    const { keyword, source } = seedFor(input);
    const { month } = input;
    if (!nonemptyStr(keyword) || !/^[0-9]{4}(0[1-9]|1[0-2])$/.test(month)) throw Error('缺产品词或月表月份');
    const previous = prior.filter((row) => row.group === 'B');
    const key = keywordKey(keyword);
    const terms = new Set(previous.map((row) => keywordKey(row.params.keyword)));
    const tool = input.action === 'products' ? 'asin_list' : 'keyword_aba_list';
    if (previous.some((row) => row.month !== month)) throw Error('本轮不得混用不同月份');
    if (previous.some((row) => row.tool === tool && keywordKey(row.params.keyword) === key))
      throw Error('该词已经查过，不换写法重查');
    terms.add(key);
    if (terms.size > usSampling.terms) throw Error('本轮最多两个成交分散词，空页占一次');
    request.source = source;
    request.month = month;
    if (input.action === 'products') {
      const found = monthlyTerms(input.monthly, month, keyword);
      if (!found.length) throw Error('该词月表查空，不替换新词');
      request.preferred = found[0].preferred;
      if (input.monthlyRef)
        request.purchases = termLeads(found, input.monthlyRef)
          .map((lead) => lead.conversion)
          .filter((conversion) => conversion?.share > 0);
      params.keyword = keyword;
    } else {
      request.tool = 'keyword_aba_list';
      request.params = {
        marketplace: 'US',
        date: month,
        dateType: 'MONTH',
        keyword,
        exactFlag: true,
        page: params.page,
      };
    }
    return;
  }
  if (prior.some((row) => row.group === group)) throw Error('本轮该入口只取首页');
  params.sales = inclusive(usSampling.gapSales);
  if (group === 'A')
    params.rating = { min: limits.supply_gap_low_rating_min_stars, max: limits.supply_gap_low_rating_max_stars };
  else if (group === 'C' && input.requested === true) params.fulfillment = ['FBM'];
  else throw Error('默认只复用已有 FBM 线索');
}

// Descending 100-row A pages repeatedly landed next to the same upper
// bound. Skip intervals already covered to the floor and bisect the largest gap, keeping
// the original floor, all other filters, page budget and pagination intact.
export function salesWindows(db, mode) {
  const rows = db.prepare(`SELECT DISTINCT a.value->>'$.request.route' route, a.value->>'$.request.params.sales.max' ceiling,
      a.value->>'$.covered' covered
    FROM rehearsals r, json_each(r.state, '$.attempts') a
    WHERE r.state->>'$.mode'=? AND a.value->>'$.request.group'='A' AND a.value->>'$.request.params.page.cursor'=0
      AND a.value->>'$.request.tool'='asin_list' AND (a.value->>'$.covered'=1
        OR (a.value->>'$.status'='observed' AND a.value->>'$.observed'=?)) ORDER BY ceiling`).all(mode, usSampling.pageSize);
  const windows = {};
  for (const route of [1, 3]) {
    const [min, max] = route === 1 ? usSampling.bands.A.sales : usSampling.gapSales;
    const seen = rows.filter((r) => r.route === route && Number.isInteger(r.ceiling) && inRange(r.ceiling, { min, max }));
    if (seen.at(-1)?.ceiling !== max) continue;
    let start = (seen.findLast((r) => r.covered)?.ceiling ?? min - 1) + 1, width = 0;
    for (const { ceiling } of seen) {
      if (ceiling < start) continue;
      if (ceiling - start > width) {
        width = ceiling - start;
        windows[route] = start + Math.floor(width / 2);
      }
      start = ceiling + 1;
    }
  }
  return windows;
}

export function listingParams() {
  return {
    marketplace: 'US',
    bestSellingVariant: true,
    price: { min: limits.minimum_reference_price_usd },
    orderField: 'total_units',
    desc: true,
    page: { cursor: 0, size: usSampling.pageSize },
    includeFields: [...listingFields],
  };
}

// The scheduler owns round IDs and reserve decisions. History includes every dispatched
// attempt, including failures and unresolved calls. Reusing an observation adds no attempt.
export function requestUS(input, history = [], windows = {}) {
  const { route = 1, asOf, round = 'initial', group = 'A' } = input;
  if (!validIsoDate(asOf) || !nonemptyStr(round)) throw Error('缺少观察日或轮次');
  const prior = history.filter((row) => row.route === route && row.round === round);
  const params = listingParams();
  const request = { provider: 'sellersprite', tool: 'asin_list', route, group, round, asOf, params };
  const window = () => {
    if (group === 'A' && inRange(windows[route], params.sales)) params.sales.max = windows[route];
  };
  if (route === 1) {
    const cap = round === 'initial' ? usSampling.initial : usSampling.refill;
    if (prior.length >= cap) throw Error('第一路本轮次数已用尽');
    if (group === 'G' || group === 'H') extension(request, input, prior);
    else {
      if (group === 'F' && input.requested !== true && input.repeatedAndShort !== true)
        throw Error('未触发快速增长选项');
      Object.assign(params, bandFilters(group, asOf, input.lower));
      window();
      if (input.previous) {
        const { request: previous, nextCursor } = input.previous;
        const matching = history.some((row) => canonicalJson(row) === canonicalJson(previous));
        if (
          group === 'F' ||
          !matching ||
          previous.group !== group ||
          previous.asOf !== asOf ||
          previous.route !== route ||
          canonicalJson(previous.params.sales) !== canonicalJson(params.sales) ||
          !Number.isInteger(nextCursor) ||
          nextCursor <= previous.params.page.cursor ||
          (previous.pageNumber ?? 1) >= usSampling.maxPages
        )
          throw Error('缺可续原页或已达页数上限');
        request.pageNumber = (previous.pageNumber ?? 1) + 1;
        params.page.cursor = nextCursor;
      }
    }
  } else if (route === 2) {
    const shop = input.shop;
    if (!shop?.items?.length) throw Error('缺少符合条件的原始卖家身份');
    const evidence = shop.breakoutItem ? [...shop.items, shop.breakoutItem] : shop.items;
    if (!shopCandidates(evidence, asOf).shops.some((row) => row.id === shop.id && row.name === shop.name)) {
      throw Error('缺少符合条件的原始卖家身份');
    }
    if (prior.length >= usSampling.shops || prior.some((row) => row.sellerId === shop.id))
      throw Error('店铺已查或本轮已满');
    if (history.some((row) =>
      row.route === 2 && row.asOf === asOf &&
      (row.sellerId === shop.id || normalized(row.params.sellerInclude?.[0]) === normalized(shop.name))
    ))
      throw Error('店铺或同名目录已登记，请复用原证或保留未决状态');
    request.sellerId = shop.id;
    params.sellerInclude = [shop.name];
  } else if (route === 3) {
    supplyGap(request, input, prior);
    window();
  }
  else throw Error('非美站站内入口');
  if (input.previous && !(route === 1 && ['A', 'B', 'C', 'D'].includes(group))) throw Error('该入口不翻页');
  if (
    history.some(
      (row) =>
        row.asOf === asOf && row.tool === request.tool && canonicalJson(row.params) === canonicalJson(request.params)
    )
  )
    throw Error('查询已登记，请复用原证或保留未决状态');
  return request;
}

// Only the caller's checked receipts may fill a missing seller ID. A name
// match by itself never establishes ownership, or overrides a different ID.
function directoryRows(page, evidence) {
  const { sellerId, asOf, params } = page.request;
  const name = normalized(params.sellerInclude?.[0]);
  if (!nonemptyStr(sellerId) || !name) throw Error('缺少原始卖家身份');
  const noId = (row) => row.sellerId == null || (typeof row.sellerId === 'string' && !row.sellerId.trim());
  const compatible = (row) => !amazonRetail(row) && (!nonemptyStr(row.sellerName) || normalized(row.sellerName) === name);
  const supported = new Set();
  const conflicts = new Set();
  for (const row of evidence) {
    if (row.ref?.day !== asOf || !nonemptyStr(row.ref.hash) || !knownUS(row) || noId(row)) continue;
    if (row.sellerId === sellerId && compatible(row)) supported.add(row.asin);
    else conflicts.add(row.asin);
  }
  for (const row of page.leads)
    if (!compatible(row) || (!noId(row) && row.sellerId !== sellerId)) conflicts.add(row.asin);
  const identity = { matched: 0, verified: 0, mismatched: 0, missing: 0 };
  page.identity = identity;
  page.independent = [];
  const owned = [];
  for (const row of page.leads) {
    const missing = noId(row);
    const linked = missing ? validAsin(row.asin) && supported.has(row.asin) : row.sellerId === sellerId;
    if (linked && knownUS(row) && !conflicts.has(row.asin)) {
      identity[missing ? 'verified' : 'matched']++;
      owned.push(row);
    } else {
      identity[missing ? 'missing' : 'mismatched']++;
      if (match(row, params) && soldRepresentative(row)) page.independent.push(row);
    }
  }
  return owned;
}

export function readUS(request, body, evidence = []) {
  const { tool, params, route, group } = request;
  const items = tool === 'keyword_aba_list' ? termRows(body) : itemsOf(body);
  if (params.page && (Number(body.page?.cursor) !== params.page.cursor || body.page?.truncated))
    throw Error('回执页码不符或已截断');
  if (tool === 'keyword_aba_list' && (body.dateType !== params.dateType || (params.date && body.date !== params.date)))
    throw Error('ABA 周期不符');
  if (
    tool === 'keyword_aba_list' &&
    params.dateType === 'WEEK' &&
    !validIsoDate(String(body.date).replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3'))
  )
    throw Error('周榜缺实际周日期');
  if (tool === 'external_call' && body.pageIndex !== 1) throw Error('实时榜单页码不符');
  if (tool === 'category_stats_list' && body.dataRange !== params.dataRange) throw Error('类目统计窗口不符');
  if (tool === 'asin_list' && body.dataMode !== 'NEAR_30_DAYS') throw Error('商品估销窗口不符');
  const page = { request, status: items.length ? 'observed' : 'empty', rows: [], leads: items, nextCursor: null };
  if (tool !== 'asin_list') {
    if (tool === 'keyword_aba_list') {
      page.issues = items
        .filter((row) => row.issue)
        .map(({ index, issue, originals }) => ({ index, issue, originals }));
      page.leads =
        route === 3
          ? monthlyTerms(body, request.month, params.keyword, items)
          : items.filter((row) => row.keyword && knownUS(row)).map((row) => ({ ...row, period: body.date }));
      if (items.length && !page.leads.length) page.status = page.issues.length ? 'missing' : 'no_match';
    }
    return page;
  }
  if (
    route === 1 &&
    ['A', 'B', 'C', 'D'].includes(group) &&
    items.length &&
    body.page.hasMore &&
    (request.pageNumber ?? 1) < usSampling.maxPages &&
    Number.isInteger(body.page.nextCursor) &&
    body.page.nextCursor > body.page.cursor
  )
    page.nextCursor = body.page.nextCursor;
  let owned = route === 2 ? directoryRows(page, evidence) : items;
  if (params.asins) {
    const { matched, missing, unexpected } = byRequestedAsin(params.asins, owned);
    owned = matched;
    page.identity = { missing, unexpected };
  }
  // A product with no attributable sales can still match independent ABA
  // purchase evidence. Never relax the sales filter of a targeted query.
  page.awaitingPurchase = [];
  for (const row of owned) {
    if (!match(row, params)) continue;
    if (params.sales || soldRepresentative(row)) page.rows.push(row);
    else page.awaitingPurchase.push(row);
  }
  if (items.length && !page.rows.length) {
    const absent =
      (route === 2 ? page.identity.missing : page.identity?.missing.length) ||
      owned.some(
        (row) =>
          !row.asin ||
          !row.title ||
          row.price == null ||
          row.monthlySales == null ||
          row.monthlySalesScope !== 'representative_variant' ||
          (row.bestSellingVariant == null && row.variations !== 1) ||
          (params.reviewCount && row.reviewCount == null) ||
          (params.rating && row.rating == null) ||
          (params.salesGrowth && row.salesGrowth == null) ||
          (params.launchDateTo && !evidenceDay(row.availableDate)) ||
          (params.fulfillment && !row.fulfillment)
      );
    page.status = absent ? 'missing' : 'no_match';
  }
  if (group === 'A' && params.page?.cursor === 0 && body.page.hasMore === false && !body.page.nextCursor &&
      !coverageIssue(body) && body.dataStatus !== 'NO_DATA' && page.status !== 'missing') page.covered = true;
  return page;
}
