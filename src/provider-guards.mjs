import { finite, isPlainObject, nonemptyStr } from './utils/objects.mjs';

export function canonicalizeConnectorToolName(toolName) {
  if (!nonemptyStr(toolName)) throw new TypeError('toolName must be a nonempty string.');
  let bare = toolName.trim();
  bare = bare.replace(/^mcp__codex_apps__[a-z0-9]+_mcp_(?:v2_)?/i, '');
  bare = bare.replace(/^mcp__codex_apps__(?:sellersprite|sif|exa|sp_api|sp-api|amz_spapi|amazon_sp_api)_/i, '');
  bare = bare.replace(/^mcp__codex_apps__/i, '');
  bare = bare.replace(/^mcp__[a-z0-9_-]+__/i, '');
  bare = bare.replace(/^(?:sellersprite|sif|exa|sp_api|sp-api|amz_spapi|amazon_sp_api)[:.]/i, '');
  bare = bare.replace(/^(?:amz_spapi|amazon_sp_api)_/i, '');
  bare = bare.replace(/_[0-9-a-f]{8}$/i, '');
  return bare.trim().toLowerCase();
}

// Only the two registered native quota reads have a zero tariff.
export function freeBalanceRead({ provider, tool_name, tool_version = 'v1', params }) {
  if (!isPlainObject(params)) return false;
  const keys = Object.keys(params);
  if (provider === 'sellersprite' && tool_name === 'quota_remaining') return tool_version === 'v2' && !keys.length;
  return (
    provider === 'sif' &&
    tool_name === 'query_quota' &&
    tool_version === 'v1' &&
    keys.every((key) => key === 'returnFields') &&
    (!keys.length ||
      (Array.isArray(params.returnFields) &&
        params.returnFields.every((field) => ['remainingTotal', 'costThisCall'].includes(field))))
  );
}

const validAsin = value => typeof value === 'string' && /^[A-Z0-9]{10}$/i.test(value.trim());
const categoryPath = /^\d+(?::\d+)+$/;
const deepTools = ['category_stats_list', 'category_report_detail', 'category_demand_report'];

function sellerRead(tool, p, add) {
  if (tool === 'quota_remaining' && Object.keys(p).length) add('余额查询参数不符');
  if (tool === 'asin_list') {
    if (p.categoryId != null && typeof p.categoryId !== 'string') return add('类目路径须为文本');
    if (p.keyword != null && !nonemptyStr(p.keyword)) add('需要有效产品词');
    if (p.page != null && (!isPlainObject(p.page) || !Number.isSafeInteger(p.page.size) || p.page.size < 1))
      add('商品分页须给出有效条数');
    const fields = p.includeFields ?? p.includefields;
    if (fields != null && (!Array.isArray(fields) || !fields.every(nonemptyStr))) add('字段须为文本列表');
    const id = p.categoryId?.trim();
    if (
      (id?.includes(':') || p.categoryIdExact) &&
      [p.bsr?.min, p.bsr?.max, p.minBsr, p.maxBsr, p.bsrMin, p.bsrMax].some(finite)
    )
      add('子类目查询不能使用大类 BSR 过滤');
    if ((p.categoryIdExact && !categoryPath.test(id)) || /^\d{9,}$/.test(id)) add('需要完整子类目路径');
  }
  if (deepTools.includes(tool) || (tool === 'category_search' && p.categoryId != null)) {
    if (!nonemptyStr(p.categoryId) || !categoryPath.test(p.categoryId.trim())) add('需要完整子类目路径');
  }
  if (tool === 'asin_review_list' && p.size != null && (!Number.isSafeInteger(p.size) || p.size < 1))
    add('评论条数须为正整数');
  if (['asin_review_list', 'keepa_trend'].includes(tool) && !validAsin(p.asin)) add('缺少有效 ASIN');
  if (tool === 'asin_detail' && (!Array.isArray(p.asins) || !p.asins.length || !p.asins.every(validAsin)))
    add('缺少有效 ASIN 列表');
  if (
    tool === 'external_call' &&
    (!['social_reddit_search', 'live_category_bestsellers', 'live_category_newreleases'].includes(p.id) ||
      !isPlainObject(p.arguments) ||
      Object.keys(p).some((key) => !['id', 'arguments'].includes(key)))
  )
    add('未授权的外部查询');
}

function sifRead(tool, p, add) {
  if (tool === 'ops_get_listing_traffic_overview') {
    if (p.timePieceType !== 'latelyDay' || p.timePieceValue !== '30') add('SIF 需要明确最近 30 天');
    if (typeof p.isListingSearch !== 'boolean' || (p.listingSearch != null && p.listingSearch !== p.isListingSearch))
      add('需要明确父子体查询范围');
    if (p.asin != null && !validAsin(p.asin)) add('ASIN 无效');
  }
  if (tool === 'market_get_asin_keyword_signals' && (p.time_type !== 'lately' || String(p.time_value) !== '30'))
    add('关键词信号需要明确最近 30 天');
  if (tool === 'market_assess_keyword_promotion') {
    const price = p.own_price ?? p.ownPrice;
    const margin = p.own_margin ?? p.ownMargin;
    if (
      price == null &&
      margin == null &&
      Array.isArray(p.keywords) &&
      p.keywords.length &&
      p.keywords.every(nonemptyStr)
    )
      return;
    if (!finite(price) || price <= 0 || !finite(margin) || margin <= 0 || margin >= 1)
      add('推广评估需要关键词或有效售价和按售价计算的利润率');
  }
}

// Only the named native reads are executable. Retain endpoint defaults and
// price bodies in the original observation keys, including the installed
// single-item catalog version.
const spReads = new Map([
  ['catalogItems_getCatalogItem', ['GET', '2022-04-01']],
  ['catalogItems_searchCatalogItems', ['GET', '2022-04-01']],
  ['listingsRestrictions_getListingsRestrictions', ['GET', '2021-08-01']],
  ['productFees_getMyFeesEstimateForASIN', ['POST', 'v0']],
  ['productFees_getMyFeesEstimates', ['POST', 'v0']],
]);

function spRead(tool, params, add) {
  const operation = spReads.get(params.endpoint);
  if (
    tool !== 'sp_api_read_only' ||
    !operation ||
    params.path != null ||
    [params.operationId, params.operation].some((id) => id != null && id !== params.endpoint)
  ) {
    add('仅允许已登记的目录、费用或限制核对');
    return;
  }
  if (Object.hasOwn(params, 'marketplace')) add('SP-API 请用 parameters 中的站点参数');
  const p = params.parameters;
  if (params.endpoint !== 'productFees_getMyFeesEstimates' && !isPlainObject(p)) add('缺少 parameters');
  else if (['catalogItems_getCatalogItem', 'listingsRestrictions_getListingsRestrictions',
    'productFees_getMyFeesEstimateForASIN'].includes(params.endpoint) && !validAsin(p.asin ?? p.Asin))
    add('缺少有效 ASIN');
  if (p?.includedData != null && (!Array.isArray(p.includedData) || !p.includedData.every(nonemptyStr)))
    add('includedData 须为文本列表');
  const [method, version] = operation;
  if ([params.method, params.httpMethod].some((value) => value != null && String(value).toUpperCase() !== method))
    add('SP-API 方法与端点不符');
  return { method, version };
}

export function spApiObservationSpec(spec) {
  if (spec.tool_name !== 'sp_api_read_only') return spec;
  if (spec.provider !== 'sp_api') throw Error('SP-API 接口来源不符');
  const { params } = spec;
  const { method, version } = spRead(spec.tool_name, params, (message) => {
    throw new TypeError(message);
  });
  const normalizeAsins = (value, key) => {
    if (typeof value === 'string' && key?.toLowerCase() === 'asin') return value.trim().toUpperCase();
    if (Array.isArray(value)) return value.map((item) => normalizeAsins(item, key));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([name, part]) => [name, normalizeAsins(part, name)]));
  };
  const single = params.endpoint === 'catalogItems_getCatalogItem' && spec.tool_version === '2020-12-01';
  return {
    ...spec,
    tool_version: single ? spec.tool_version : version,
    params: { ...params, method, parameters: normalizeAsins(params.parameters) },
  };
}

export function validateProviderCall(provider, tool, params, { throwOnError = false } = {}) {
  const issues = [];
  const add = (message) => issues.push(message);
  if (!nonemptyStr(tool) || (tool === 'sp_api_read_only' && provider !== 'sp_api')) add('工具或来源不符');
  else if (!isPlainObject(params) || (params.country ?? 'US') !== 'US' || (params.marketplace ?? 'US') !== 'US')
    add('仅支持美站参数');
  else if (provider === 'sp_api') spRead(tool, params, add);
  else if (provider === 'sellersprite') sellerRead(tool, params, add);
  else if (provider === 'sif') sifRead(tool, params, add);
  else add('未授权的数据源');
  if (throwOnError && issues.length) throw new TypeError(issues.join('。'));
  return { valid: issues.length === 0, issues };
}

// Protect numeric fractions before splitting buyer SKU dimensions on provider punctuation.
function variantSkuTokens(value) {
  const values = Array.isArray(value) ? value : [value];
  return values.filter(nonemptyStr).flatMap((sku) =>
    sku
      .replace(/[″”]/g, '"')
      .normalize('NFKC')
      .replace(/\s*\(B0[A-Z0-9]{8}\)\s*$/i, '')
      .replace(/(\d+)[-\s]+(\d+)[/⁄](\d+)(?=\s*(?:["″”]|inch|in\b))/gi, (raw, whole, top, bottom) =>
        +bottom ? String(+whole + top / bottom) : raw
      )
      .replace(/(\d+)[/⁄](\d+)(?=\s*(?:["″”]|inch|in\b))/gi, (raw, top, bottom) =>
        +bottom ? String(top / bottom) : raw
      )
      .split(/[|,;]|\/(?=\s*[^\d\s][^:|,;/]*:)/)
      .map((token) => token.trim())
      .filter(Boolean)
  );
}

function skuAxis(value) {
  const pair = /^([^:]+):\s*(.+)$/.exec(value.toLowerCase());
  return pair && [pair[1].trim(), pair[2].replace(/\s+/g, ' ').trim()];
}

function skuAxisMatches(expected, actual) {
  if (expected === actual) return true;
  const measures = (value) => {
    const units = new Map();
    const label = value
      .replace(/(\d+(?:\.\d+)?)\s*(mm\b|cm\b|inches\b|inch\b|in\b|["″”])/gi, (_, number, unit) => {
        const key = unit === 'mm' || unit === 'cm' ? unit : 'in';
        if (!units.has(key)) units.set(key, []);
        units.get(key).push(number);
        return '';
      })
      .replace(/[()\s]+/g, ' ')
      .trim();
    return { label, units };
  };
  const left = measures(expected),
    right = measures(actual);
  if (left.label !== right.label || !left.units.size || !right.units.size) return false;
  const shared = [...left.units].filter(([unit]) => right.units.has(unit));
  if (shared.length)
    return shared.every(([unit, values]) => {
      const others = right.units.get(unit);
      return others.length === values.length && values.every((value, i) => Number(value) === Number(others[i]));
    });
  const millimeters = { in: 25.4, cm: 10, mm: 1 };
  return [...left.units].every(([unit, values]) =>
    [...right.units].every(
      ([otherUnit, others]) =>
        values.length === others.length &&
        values.every((value, i) => {
          const converted = (Number(value) * millimeters[unit]) / millimeters[otherUnit];
          const inverse = (Number(others[i]) * millimeters[otherUnit]) / millimeters[unit];
          // Require agreement at both printed precisions (e.g. 12.6 inches and 320 mm).
          return (
            Number(converted.toFixed(others[i].split('.')[1]?.length ?? 0)) === Number(others[i]) &&
            Number(inverse.toFixed(value.split('.')[1]?.length ?? 0)) === Number(value)
          );
        })
    )
  );
}

const code = (value) => (nonemptyStr(value) ? value.trim().toUpperCase() : null);

// A parent-level response can echo the queried ASIN. An explicit sibling or
// conflicting purchase option always wins, even when another field matches.
export function reviewBelongsToChild(review, targetAsin, targetSku, parentAsin) {
  const target = code(targetAsin);
  const parent = code(parentAsin);
  const children = [review.childAsin, review.child_asin, review.variantAsin, review.variant_asin]
    .map(code)
    .filter(Boolean);
  const parents = [review.parent, review.parentAsin, review.parent_asin].map(code).filter(Boolean);
  if (!target || children.some((id) => id !== target) || (parent && parents.some((id) => id !== parent))) return false;
  const listed = code(review.asin);
  if (listed && listed !== target && listed !== parent) return false;
  const child = children.includes(target) || (listed === target && !(parent === target && review.variations > 1));

  const skus = [review.skus, review.sku, review.variantSku, review.variant_sku].flat().filter(nonemptyStr);
  const ids = skus.flatMap((value) => value.toUpperCase().match(/\bB0[A-Z0-9]{8}\b/g) ?? []);
  if (ids.some((id) => id !== target)) return false;
  const observed = variantSkuTokens(skus).filter((value) => code(value) !== target);
  const expected = variantSkuTokens(targetSku);
  const bound = child || ids.includes(target) || skus.some((value) => code(value) === target);
  const axes = new Map();
  for (const part of observed) {
    const pair = skuAxis(part);
    if (!pair) continue;
    if (axes.has(pair[0]) && axes.get(pair[0]) !== pair[1]) return false;
    axes.set(...pair);
  }
  if (!observed.length || !expected.length) return bound;
  const matches = expected.every((part) => {
    const pair = skuAxis(part);
    if (pair) return axes.has(pair[0]) && skuAxisMatches(pair[1], axes.get(pair[0]));
    return observed.some((value) => (skuAxis(value)?.[1] ?? value.toLowerCase()) === part.toLowerCase());
  });
  return matches && (bound || (parent != null && listed === parent));
}
