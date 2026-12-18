/**
 * Pure connector parameter-alignment guards for SellerSprite (28 tools) x SIF (37 tools)
 * per 04-refactoring-plan-v2.1-revised.md section 4 (lines 174-200).
 * Zero I/O, zero network calls; throws descriptive TypeErrors or returns structured violation lists.
 */

const finite = v => typeof v === 'number' && Number.isFinite(v);
const nonemptyStr = v => typeof v === 'string' && v.trim().length > 0;
const ASIN_RE = /^[A-Z0-9]{10}$/i;
const COLON_CATEGORY_PATH_RE = /^\d+(?::\d+)+$/;
const SINGLE_NODE_ID_RE = /^\d+$/;

const SS_DEEP_CATEGORY_TOOLS = new Set([
  'category_stats_list',
  'category_report_detail',
  'category_top_list',
  'category_trend',
  'category_demand_report',
  'category_demand_trend',
  'category_ai_feature_list',
]);

const SIF_LATELY_DAY_30_TOOLS = new Set([
  'ops_get_listing_traffic_overview',
  'ops_get_listing_traffic_structure',
  'ops_get_listing_keyword_distribution',
]);

export function canonicalizeConnectorToolName(toolName) {
  if (!nonemptyStr(toolName)) throw new TypeError('toolName must be a nonempty string.');
  let bare = toolName.trim();
  bare = bare.replace(/^mcp__codex_apps__[a-z0-9]+_mcp_/i, '');
  bare = bare.replace(/^mcp__codex_apps__(?:sellersprite|sif|exa|sp_api|sp-api|amz_spapi|amazon_sp_api)_/i, '');
  bare = bare.replace(/^mcp__codex_apps__/i, '');
  bare = bare.replace(/^mcp__[a-z0-9_-]+__/i, '');
  bare = bare.replace(/^(?:sellersprite|sif|exa|sp_api|sp-api|amz_spapi|amazon_sp_api)[:.]/i, '');
  bare = bare.replace(/^(?:amz_spapi|amazon_sp_api)_/i, '');
  bare = bare.replace(/_[0-9-a-f]{8}$/i, '');
  return bare.trim().toLowerCase();
}

function unwrapParams(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return {};
  return params.request && typeof params.request === 'object' && !Array.isArray(params.request)
    ? params.request
    : params;
}

/**
 * Validate SellerSprite MCP / Codex connector parameters before dispatch:
 *  - Bans root-category bsr: 1..100 filter on leaf-node asin_list calls.
 *  - Enforces full colon-delimited categoryId path on deep category tools (and bsr_prediction_sales single root ID).
 *  - Enforces filterSub: "Y" and plural nodeIdPaths[] (banning singular nodeIdPath) on product_research.
 *  - Flags asin_review_list for mandatory skus[] variant ownership verification.
 */
export function validateSellerSpriteCall(toolName, rawParams = {}, options = {}) {
  const canonical = canonicalizeConnectorToolName(toolName);
  const p = unwrapParams(rawParams);
  const issues = [];
  const notices = [];
  const add = (code, message) => issues.push({ code, message });

  if (canonical === 'asin_list') {
    const catId = p.categoryId;
    const isDeepLeaf = typeof catId === 'string' && catId.includes(':');
    const isExactLeaf = p.categoryIdExact === true;
    const hasBsrFilter = Boolean(
      (p.bsr && typeof p.bsr === 'object' && (finite(p.bsr.min) || finite(p.bsr.max))) ||
      finite(p.minBsr) || finite(p.maxBsr) || finite(p.bsrMin) || finite(p.bsrMax),
    );
    if ((isDeepLeaf || isExactLeaf) && hasBsrFilter) {
      add(
        'leaf_asin_list_bsr_forbidden',
        'SellerSprite asin_list.bsr filters root-category BSR, NOT leaf sub-BSR; never pass bsr: 1..100 on a leaf category query.',
      );
    }
    if (isExactLeaf && typeof catId === 'string' && !COLON_CATEGORY_PATH_RE.test(catId.trim())) {
      add(
        'missing_full_colon_category_path',
        `SellerSprite asin_list with categoryIdExact: true requires full colon-delimited categoryId path (got "${catId}").`,
      );
    }
    if (typeof catId === 'string' && catId.trim() && !COLON_CATEGORY_PATH_RE.test(catId.trim()) && options.allow_root_category !== true) {
      if (SINGLE_NODE_ID_RE.test(catId.trim()) && catId.trim().length >= 9) {
        add(
          'short_leaf_category_id_forbidden',
          `categoryId "${catId}" appears to be a bare leaf node ID; resolve the full colon-delimited path via category_search first (or pass allow_root_category: true for top-level roots).`,
        );
      }
    }
  }

  if (SS_DEEP_CATEGORY_TOOLS.has(canonical)) {
    const catId = p.categoryId;
    if (!nonemptyStr(catId)) {
      add('missing_category_id', `${canonical} requires a full colon-delimited categoryId path.`);
    } else if (!COLON_CATEGORY_PATH_RE.test(catId.trim()) && options.allow_root_category !== true) {
      add(
        'missing_full_colon_category_path',
        `${canonical} requires a full colon-delimited categoryId path resolved via category_search (got "${catId}").`,
      );
    }
  }

  if (canonical === 'category_search' && p.categoryId !== undefined && p.categoryId !== null) {
    if (!nonemptyStr(p.categoryId) || (!COLON_CATEGORY_PATH_RE.test(String(p.categoryId).trim()) && options.allow_root_category !== true)) {
      add(
        'missing_full_colon_category_path',
        `category_search drill-down categoryId must be a full colon-delimited path (got "${p.categoryId}").`,
      );
    }
  }

  if (canonical === 'bsr_prediction_sales') {
    const rootId = p.categoryId ?? p.rootCategoryId;
    if (typeof rootId === 'string' && rootId.includes(':')) {
      add('bsr_prediction_requires_root_id', 'bsr_prediction_sales takes a single-segment root category ID, not a colon path.');
    }
  }

  const wholeStore = nonemptyStr(p.includeSellers) && !p.nodeIdPaths && !p.nodeIdPath;
  if (canonical === 'product_research' && !wholeStore) {
    if (Object.hasOwn(p, 'nodeIdPath')) {
      add('singular_node_id_path_forbidden', 'product_research requires plural nodeIdPaths[] array; singular nodeIdPath is silently ignored.');
    }
    if (!Array.isArray(p.nodeIdPaths) || p.nodeIdPaths.length === 0 || !p.nodeIdPaths.every(v => typeof v === 'string' && COLON_CATEGORY_PATH_RE.test(v.trim()))) {
      add('invalid_node_id_paths', 'product_research requires nonempty plural nodeIdPaths[] of full colon-delimited paths.');
    }
    if (p.filterSub !== 'Y') {
      add('missing_filter_sub_y', 'product_research requires filterSub: "Y" to match exact leaf sub-category BSR.');
    }
  }

  if (canonical === 'asin_review_list') {
    if (!nonemptyStr(p.asin) || !ASIN_RE.test(p.asin.trim())) {
      add('invalid_asin', 'asin_review_list requires a valid 10-character ASIN.');
    }
    notices.push(
      'asin_review_list normalizes to parent ASIN on server; verify every returned review via verifyReviewVariantOwnership() using skus[] before attributing pain points (Group 6) or old-review conflicts (Q31).',
    );
  }

  const result = {
    valid: issues.length === 0,
    provider: 'sellersprite',
    canonical_tool: canonical,
    requires_sku_verification: canonical === 'asin_review_list',
    issues,
    notices,
  };
  if (options.throwOnError && !result.valid) {
    throw new TypeError(`SellerSprite guard violation (${canonical}): ${issues.map(i => i.message).join(' ')}`);
  }
  return result;
}

/**
 * Compute SIF market_assess_keyword_promotion own_margin = G / P (contribution / retail price),
 * NEVER refund-adjusted margin G / R.
 */
export function computeSifOwnMargin(contributionUsd, priceUsd) {
  if (!finite(contributionUsd) || !finite(priceUsd) || priceUsd <= 0) {
    throw new TypeError('computeSifOwnMargin requires finite contributionUsd and positive priceUsd.');
  }
  return Math.round(((contributionUsd / priceUsd) + Number.EPSILON) * 1e6) / 1e6;
}

/**
 * Validate SIF MCP tool parameters before dispatch:
 *  - Enforces timePieceType: "latelyDay" and timePieceValue: "30" on listing traffic/keyword tools (blocking default 7-day drift).
 *  - Enforces explicit boolean isListingSearch on ops_get_listing_traffic_overview.
 *  - Enforces listingSearch (not isListingSearch), granularity: "day", lastDays: 30 on ops_get_asin_traffic_trend.
 *  - Enforces own_margin = G / P (never G / R) on market_assess_keyword_promotion.
 */
export function validateSifCall(toolName, rawParams = {}, options = {}) {
  const canonical = canonicalizeConnectorToolName(toolName);
  const p = unwrapParams(rawParams);
  const issues = [];
  const add = (code, message) => issues.push({ code, message });

  if (SIF_LATELY_DAY_30_TOOLS.has(canonical)) {
    if (typeof p.timePieceType !== 'string' || p.timePieceType.trim() !== 'latelyDay' ||
      typeof p.timePieceValue !== 'string' || p.timePieceValue.trim() !== '30') {
      add(
        'sif_window_must_be_30_days',
        `${canonical} defaults to 7 days on server; explicit string timePieceType: "latelyDay" and string timePieceValue: "30" are required to align with SellerSprite LAST_30_DAYS.`,
      );
    }
    if (p.country !== undefined && (!nonemptyStr(p.country) || p.country.trim().length > 6)) {
      add('sif_invalid_country', `${canonical} requires a valid string country code (e.g. "US").`);
    }
    if (p.asin !== undefined && (!nonemptyStr(p.asin) || !ASIN_RE.test(p.asin.trim()))) {
      add('sif_invalid_asin', `${canonical} requires a valid 10-character ASIN.`);
    }
    if (canonical === 'ops_get_listing_traffic_overview' && typeof p.isListingSearch !== 'boolean') {
      add(
        'sif_missing_is_listing_search',
        'ops_get_listing_traffic_overview requires explicit boolean isListingSearch (true = parent view, false = single child ASIN).',
      );
    }
  }

  if (canonical === 'ops_get_asin_traffic_trend') {
    if (Object.hasOwn(p, 'isListingSearch')) {
      add(
        'sif_trend_wrong_listing_param',
        'ops_get_asin_traffic_trend uses parameter name "listingSearch", NOT "isListingSearch".',
      );
    }
    if (typeof p.listingSearch !== 'boolean') {
      add('sif_trend_missing_listing_search', 'ops_get_asin_traffic_trend requires explicit boolean listingSearch.');
    }
    if (!Number.isInteger(p.lastDays) || p.lastDays !== 30) {
      add('sif_trend_must_be_30_days', `ops_get_asin_traffic_trend requires integer lastDays: 30 (got ${JSON.stringify(p.lastDays)}).`);
    }
    if (p.granularity !== undefined && p.granularity !== 'day') {
      add('sif_trend_granularity', `ops_get_asin_traffic_trend expects granularity: "day" (got "${p.granularity}").`);
    }
  }

  if (canonical === 'market_get_asin_keyword_signals' &&
      (p.time_type !== 'lately' || String(p.time_value) !== '30')) {
    add('sif_window_must_be_30_days', 'Keyword signals require time_type lately and time_value 30.');
  }
  const keywordsOnly = Array.isArray(p.keywords) && p.keywords.length > 0 && p.keywords.every(nonemptyStr) &&
    (p.own_price ?? p.ownPrice) == null && (p.own_margin ?? p.ownMargin) == null;
  if (canonical === 'market_assess_keyword_promotion' && !keywordsOnly) {
    const ownPrice = p.own_price ?? p.ownPrice;
    const ownMargin = p.own_margin ?? p.ownMargin;
    if (!finite(ownPrice) || ownPrice <= 0) {
      add('sif_missing_own_price', 'market_assess_keyword_promotion requires positive own_price.');
    } else if (finite(options.price_usd) && Math.abs(ownPrice - options.price_usd) > 0.01) {
      add('sif_own_price_mismatch', `market_assess_keyword_promotion own_price (${ownPrice}) conflicts with accepted payable retail price (${options.price_usd}).`);
    }
    if (!finite(ownMargin) || ownMargin <= 0 || ownMargin >= 1) {
      add('sif_invalid_own_margin', 'market_assess_keyword_promotion requires own_margin in (0, 1).');
    } else if (finite(options.contribution_usd) && finite(options.price_usd) && options.price_usd > 0) {
      const expectedGP = options.contribution_usd / options.price_usd;
      const wrongGR = finite(options.refund_adjusted_margin)
        ? options.refund_adjusted_margin
        : (finite(options.refund_fraction) && options.refund_fraction > 0
          ? options.contribution_usd / (options.price_usd * (1 - options.refund_fraction))
          : null);
      if (wrongGR !== null && Math.abs(ownMargin - wrongGR) < 1e-3 && Math.abs(ownMargin - expectedGP) > 1e-3) {
        add(
          'sif_own_margin_must_be_G_over_P',
          `market_assess_keyword_promotion received refund-adjusted margin G/R (${ownMargin}) instead of price-based G/P (${expectedGP.toFixed(6)}); SIF multiplies own_price * own_margin to reconstruct unit contribution.`,
        );
      } else if (Math.abs(ownMargin - expectedGP) > 1e-3) {
        add(
          'sif_own_margin_mismatch',
          `Supplied own_margin (${ownMargin}) disagrees with contribution_usd / price_usd = G/P (${expectedGP.toFixed(6)}).`,
        );
      }
    }
  }

  const result = {
    valid: issues.length === 0,
    provider: 'sif',
    canonical_tool: canonical,
    issues,
  };
  if (options.throwOnError && !result.valid) {
    throw new TypeError(`SIF guard violation (${canonical}): ${issues.map(i => i.message).join(' ')}`);
  }
  return result;
}

// The host dispatches native endpoint IDs. The legacy paths only identify
// existing requests from the same three versioned APIs.
export const SP_API_CALIBRATION_ENDPOINTS = Object.freeze({
  catalogItems_getCatalogItem: { method: 'GET', version: '2022-04-01', path: /^\/catalog\/2022-04-01\/items\/[A-Z0-9]{10}$/ },
  catalogItems_searchCatalogItems: { method: 'GET', version: '2022-04-01', path: /^\/catalog\/2022-04-01\/items$/ },
  listingsRestrictions_getListingsRestrictions: { method: 'GET', version: '2021-08-01', path: /^\/listings\/2021-08-01\/restrictions$/ },
  productFees_getMyFeesEstimateForASIN: { method: 'POST', version: 'v0', path: /^\/products\/fees\/v0\/items\/[A-Z0-9]{10}\/feesEstimate$/ },
  productFees_getMyFeesEstimates: { method: 'POST', version: 'v0', path: /^\/products\/fees\/v0\/feesEstimate$/ },
});
for (const operation of Object.values(SP_API_CALIBRATION_ENDPOINTS)) Object.freeze(operation);

export function validateSpApiCall(toolName, rawParams = {}, options = {}) {
  const canonical = canonicalizeConnectorToolName(toolName);
  const params = unwrapParams(rawParams);
  const method = params.method ?? params.httpMethod;
  const endpointEntries = Object.entries(SP_API_CALIBRATION_ENDPOINTS);
  let endpoint = null;
  if (canonical === 'sp_api_read_only' || canonical === 'sp_api_execute') {
    const named = params.endpoint ?? params.operationId ?? params.operation;
    if (typeof named === 'string' && Object.hasOwn(SP_API_CALIBRATION_ENDPOINTS, named.trim())) {
      endpoint = named.trim();
    } else if (canonical === 'sp_api_execute' && named == null && method && typeof params.path === 'string') {
      endpoint = endpointEntries.find(([, operation]) => operation.path.test(params.path))?.[0];
    }
    if (canonical === 'sp_api_read_only' && params.endpoint == null) endpoint = null;
  } else {
    endpoint = endpointEntries.find(([name]) => name.toLowerCase() === canonical)?.[0];
  }
  const operation = SP_API_CALIBRATION_ENDPOINTS[endpoint];
  const issues = [];
  if (!operation) {
    issues.push({ code: 'sp_api_unapproved_endpoint', message: 'Expected a standard catalogItems, productFees or listingsRestrictions read-only endpoint.' });
  } else if (method != null && String(method).trim().toUpperCase() !== operation.method) {
    issues.push({ code: 'sp_api_method_mismatch', message: endpoint + ' requires ' + operation.method + '.' });
  }
  if (issues.length && options.throwOnError) throw new TypeError('SP-API guard violation: ' + issues[0].message);
  return {
    provider: 'sp_api', canonical_tool: canonical, valid: issues.length === 0,
    read_only_verified: issues.length === 0, issues,
    notices: endpoint === 'listingsRestrictions_getListingsRestrictions' && options.is_competitor_branded_asin
      ? ['Competitor brand-gating on this ASIN is distinct from category gating.'] : [],
  };
}

// Native method defaults and ASIN spelling describe the same observation.
// Preserve ordering and every price/body field in multi-estimate requests.
export function spApiObservationSpec(spec) {
  const tool = canonicalizeConnectorToolName(spec.tool_name);
  if (!['sp_api_read_only', 'sp_api_execute'].includes(tool)) return spec;
  const params = unwrapParams(spec.params);
  const endpoint = typeof params.endpoint === 'string' ? params.endpoint.trim() : null;
  if (!Object.hasOwn(SP_API_CALIBRATION_ENDPOINTS, endpoint)) return spec;
  validateSpApiCall(tool, params, { throwOnError: true });
  const operation = SP_API_CALIBRATION_ENDPOINTS[endpoint];
  const normalizeAsins = (value, key) => {
    if (typeof value === 'string' && key?.toLowerCase() === 'asin') return value.trim().toUpperCase();
    if (Array.isArray(value)) return value.map(item => normalizeAsins(item, key));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([name, part]) => [name, normalizeAsins(part, name)]));
  };
  return { ...spec, provider: 'sp_api', tool_name: 'sp_api_read_only', tool_version: operation.version,
    params: { ...params, endpoint, method: operation.method, parameters: normalizeAsins(params.parameters) } };
}

/**
 * Unified connector guard entry point for SellerSprite, SIF, and SP-API.
 */
export function validateProviderCall(provider, toolName, params = {}, options = {}) {
  const norm = String(provider || '').trim().toLowerCase();
  if (norm === 'sellersprite') return validateSellerSpriteCall(toolName, params, options);
  if (norm === 'sif') return validateSifCall(toolName, params, options);
  if (norm === 'sp_api' || norm === 'sp-api' || norm === 'amazon_sp_api' || norm === 'amz_spapi') {
    return validateSpApiCall(toolName, params, options);
  }
  return { valid: true, provider: norm, canonical_tool: canonicalizeConnectorToolName(toolName), issues: [] };
}

/**
 * Parse SIF ops_get_listing_traffic_structure parallel arrays while enforcing exact field semantics:
 *  - ratio = vertical variant share (how one traffic channel splits across child variants; identifies main traffic driver)
 *  - dist  = horizontal channel mix (natural vs ad breakdown inside a single child variant)
 * Preserves null channel arrays as null (unknown), NEVER converts null to 0.
 */
export function parseSifTrafficStructure(payload) {
  const chars = payload?.chars ?? payload?.data?.chars ?? payload;
  if (!chars || typeof chars !== 'object' || !Array.isArray(chars.dims)) {
    throw new TypeError('Invalid ops_get_listing_traffic_structure payload: chars.dims array is required.');
  }
  const dims = chars.dims;
  const channelKeys = ['nfs', 'sps', 'sbs', 'sds', 'hrs', 'ers', 'ads', 'total'].filter(k => Object.hasOwn(chars, k));
  const readMetric = (arr, i, field) => {
    if (!Array.isArray(arr) || arr[i] === null || arr[i] === undefined) return null;
    const cell = arr[i];
    if (typeof cell !== 'object') return null;
    return finite(cell[field]) ? cell[field] : null;
  };

  const variants = dims.map((dim, i) => {
    const verticalVariantShare = {};
    const horizontalChannelMix = {};
    for (const ch of channelKeys) {
      verticalVariantShare[ch] = readMetric(chars[ch], i, 'ratio');
      horizontalChannelMix[ch] = readMetric(chars[ch], i, 'dist');
    }
    return {
      dim,
      asin: typeof dim === 'string' ? dim : (dim?.asin ?? dim?.name ?? String(i)),
      vertical_variant_share_ratio: verticalVariantShare,
      horizontal_channel_mix_dist: horizontalChannelMix,
    };
  });

  // Identify primary traffic-driving variant from vertical ratio (preferring total -> nfs -> sps).
  const leadChannel = channelKeys.includes('total') ? 'total' : (channelKeys.includes('nfs') ? 'nfs' : channelKeys[0] ?? null);
  let primaryVariant = null;
  if (leadChannel) {
    const ranked = variants
      .filter(v => finite(v.vertical_variant_share_ratio[leadChannel]))
      .sort((a, b) => b.vertical_variant_share_ratio[leadChannel] - a.vertical_variant_share_ratio[leadChannel]);
    primaryVariant = ranked[0]?.asin ?? null;
  }

  return {
    channels_present: channelKeys,
    primary_traffic_variant: primaryVariant,
    semantics_note: 'ratio = vertical variant share across siblings within one channel; dist = horizontal channel mix within one child variant; null = missing data (never 0).',
    variants,
  };
}

/**
 * Compute click conversion rate strictly as clickConvRate = purchaseVolume / clicks.
 * Explicitly rejects mixing purchaseRate / searchConvRate (purchases / searches) or typos like "purchases".
 */
export function computeClickConversionRate(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('computeClickConversionRate requires an input object.');
  }
  if ((input.purchaseRate !== undefined || input.searchConvRate !== undefined) &&
    input.purchaseVolume === undefined && input.clicks === undefined && input.clickConvRate === undefined) {
    throw new TypeError(
      'Forbidden denominator mixup: purchaseRate / searchConvRate (purchases / searches) CANNOT be substituted for clickConvRate (purchaseVolume / clicks).',
    );
  }
  if (Object.hasOwn(input, 'purchases') && input.purchaseVolume === undefined) {
    throw new TypeError(
      'SellerSprite field name is "purchaseVolume", NOT "purchases"; supply purchaseVolume and clicks explicitly.',
    );
  }
  if (finite(input.clickConvRate) && input.purchaseVolume === undefined && input.clicks === undefined) {
    if (input.clickConvRate < 0) throw new TypeError('clickConvRate must be nonnegative.');
    return {
      click_conv_rate: input.clickConvRate,
      source: 'direct_clickConvRate',
      formula: 'orders / clicks',
      anomaly_over_100pct: input.clickConvRate > 1,
    };
  }
  if (!finite(input.purchaseVolume) || input.purchaseVolume < 0 || !finite(input.clicks) || input.clicks <= 0) {
    throw new TypeError('Valid nonnegative purchaseVolume and positive clicks are required to compute clickConvRate.');
  }
  const rate = Math.round(((input.purchaseVolume / input.clicks) + Number.EPSILON) * 1e6) / 1e6;
  return {
    click_conv_rate: rate,
    purchase_volume: input.purchaseVolume,
    clicks: input.clicks,
    source: 'derived_purchaseVolume_over_clicks',
    formula: 'purchaseVolume / clicks',
    anomaly_over_100pct: rate > 1,
  };
}

// Protect numeric fractions before splitting buyer SKU dimensions on provider punctuation.
export function variantSkuTokens(value) {
  const values = Array.isArray(value) ? value : [value];
  return values.filter(nonemptyStr).flatMap(sku => sku.replace(/[″”]/g, '"').normalize('NFKC')
    .replace(/\s*\(B0[A-Z0-9]{8}\)\s*$/i, '')
    .replace(/(\d+)[-\s]+(\d+)[/⁄](\d+)(?=\s*(?:["″”]|inch|in\b))/gi,
      (raw, whole, top, bottom) => +bottom ? String(+whole + top / bottom) : raw)
    .replace(/(\d+)[/⁄](\d+)(?=\s*(?:["″”]|inch|in\b))/gi,
      (raw, top, bottom) => +bottom ? String(top / bottom) : raw)
    .split(/[|,;]|\/(?=\s*[^\d\s][^:|,;/]*:)/)
    .map(token => token.trim()).filter(Boolean));
}

function skuAxis(value) {
  const pair = /^([^:]+):\s*(.+)$/.exec(value.toLowerCase());
  return pair && [pair[1].trim(), pair[2].replace(/\s+/g, ' ').trim()];
}

function skuAxisMatches(expected, actual) {
  if (expected === actual) return true;
  const measures = value => {
    const units = new Map();
    const label = value.replace(/(\d+(?:\.\d+)?)\s*(mm\b|cm\b|inches\b|inch\b|in\b|["″”])/gi, (_, number, unit) => {
      const key = unit === 'mm' || unit === 'cm' ? unit : 'in';
      if (!units.has(key)) units.set(key, []);
      units.get(key).push(number);
      return '';
    }).replace(/[()\s]+/g, ' ').trim();
    return { label, units };
  };
  const left = measures(expected), right = measures(actual);
  if (left.label !== right.label || !left.units.size || !right.units.size) return false;
  const shared = [...left.units].filter(([unit]) => right.units.has(unit));
  if (shared.length) return shared.every(([unit, values]) => {
    const others = right.units.get(unit);
    return others.length === values.length && values.every((value, i) => Number(value) === Number(others[i]));
  });
  const millimeters = { in: 25.4, cm: 10, mm: 1 };
  return [...left.units].every(([unit, values]) => [...right.units].every(([otherUnit, others]) =>
    values.length === others.length && values.every((value, i) => {
      const converted = Number(value) * millimeters[unit] / millimeters[otherUnit];
      const inverse = Number(others[i]) * millimeters[otherUnit] / millimeters[unit];
      // Require agreement at both printed precisions (e.g. 12.6 inches and 320 mm).
      return Number(converted.toFixed(others[i].split('.')[1]?.length ?? 0)) === Number(others[i]) &&
        Number(inverse.toFixed(value.split('.')[1]?.length ?? 0)) === Number(value);
    })));
}

/**
 * Verify target child-variant ownership of reviews returned by SellerSprite asin_review_list
 * (which normalizes child ASIN queries to parent ASIN on the server).
 * Used for both Group 6 pain-point extraction and Q31 old-review / seed-merge checks.
 */
export function verifyReviewVariantOwnership(reviews, {
  target_asin = null,
  target_sku_tokens = [],
  allow_untagged_single_variant = false,
  is_multi_variant_parent = false,
  sku_classification_map = null,
  target_sub_form_id = null,
  archived = false,
} = {}) {
  if (!Array.isArray(reviews)) throw new TypeError('reviews must be an array.');
  const normAsin = nonemptyStr(target_asin) ? target_asin.trim().toUpperCase() : null;
  const normTokens = (Array.isArray(target_sku_tokens) ? target_sku_tokens : [])
    .filter(nonemptyStr)
    .map(t => t.trim().toLowerCase());
  const hasSkuMap = sku_classification_map instanceof Map || (sku_classification_map && typeof sku_classification_map === 'object');
  if (!normAsin && normTokens.length === 0 && !hasSkuMap) {
    throw new TypeError('target_asin, nonempty target_sku_tokens[], or sku_classification_map is required to verify review variant ownership.');
  }

  const lookupSkuClass = skuStr => {
    if (!hasSkuMap) return undefined;
    const keyExact = skuStr;
    const keyLower = skuStr.toLowerCase();
    const rawEntry = sku_classification_map instanceof Map
      ? (sku_classification_map.has(keyExact) ? sku_classification_map.get(keyExact) : sku_classification_map.get(keyLower))
      : (Object.hasOwn(sku_classification_map, keyExact) ? sku_classification_map[keyExact] : sku_classification_map[keyLower]);
    if (rawEntry === undefined || rawEntry === null) return undefined;
    if (typeof rawEntry === 'boolean') return rawEntry;
    if (typeof rawEntry === 'object') {
      if (typeof rawEntry.belongs_to_target_sub_form === 'boolean') return rawEntry.belongs_to_target_sub_form;
      if (nonemptyStr(target_sub_form_id) && nonemptyStr(rawEntry.sub_form_id)) {
        return rawEntry.sub_form_id.trim() === target_sub_form_id.trim();
      }
    }
    return undefined;
  };

  const verifiedReviews = [];
  const excludedOtherVariant = [];
  const unverifiedMissingSku = [];

  for (const raw of reviews) {
    if (!raw || typeof raw !== 'object') continue;
    const reviewId = raw.reviewId ?? raw.review_id ?? raw.id;
    const rev = reviewId == null ? raw : { ...raw, review_id: reviewId };
    const singleSku = rev.sku ?? (!archived ? (typeof rev.skus === 'string' ? rev.skus : rev.variant_sku) : null);
    const rawSkus = Array.isArray(rev.skus) ? rev.skus : nonemptyStr(singleSku) ? [singleSku] : [];
    const skuStrings = rawSkus.map(s => String(s || '').trim()).filter(Boolean);
    const child = rev.childAsin ?? (!archived ? rev.child_asin ?? rev.variant_asin : null);
    const explicitChildAsin = nonemptyStr(child) ? child.trim().toUpperCase() : null;
    const revChildAsin = nonemptyStr(rev.childAsin ?? rev.asin) ? String(rev.childAsin ?? rev.asin).trim().toUpperCase() : null;
    const parentAsin = nonemptyStr(rev.parentAsin) ? String(rev.parentAsin).trim().toUpperCase() : null;
    const multiVariantPool = is_multi_variant_parent === true ||
      (Number.isFinite(Number(rev.variations)) && Number(rev.variations) > 1);

    if (skuStrings.length === 0 && (!explicitChildAsin || explicitChildAsin === parentAsin)) {
      if (multiVariantPool || !revChildAsin || revChildAsin === parentAsin) {
        if (!multiVariantPool && allow_untagged_single_variant) {
          verifiedReviews.push({ ...rev, sku_verified: true, sku_verification_basis: 'single_variant_untagged_allowed' });
        } else {
          unverifiedMissingSku.push({
            ...rev,
            sku_verified: 'unknown',
            reason: multiVariantPool
              ? 'Review lacks skus[] and childAsin on multi-variant parent listing.'
              : 'Review lacks skus[] variant metadata on parent-normalized response.',
          });
        }
        continue;
      }
    }

    const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tokenBoundMatch = (haystack, tok) => {
      const re = new RegExp(`(?<![A-Za-z0-9])${escapeRe(tok)}(?![A-Za-z0-9])`, 'i');
      return re.test(haystack);
    };
    const skuMapResults = skuStrings.map(lookupSkuClass);
    const classifiedMatch = hasSkuMap && skuMapResults.some(v => v === true);
    const classifiedMismatch = hasSkuMap && skuStrings.length > 0 && skuMapResults.every(v => v === false);
    const asinInSkus = normAsin !== null && skuStrings.some(s => tokenBoundMatch(s.toUpperCase(), normAsin));
    // Match either within a single skus[i] string OR across a single-buyer unique-axis "Axis: Value" tuple
    // (such as SellerSprite's ["Color: Matte Black", "Size: 10 Inch Hole Center", "Number of Items: 18"]),
    // while strictly blocking duplicate-axis or non-keyed Franken-SKU stitching across sibling variants.
    const singleElementTokenMatch = normTokens.length > 0 &&
      skuStrings.some(sku => normTokens.every(token => tokenBoundMatch(sku, token)));
    const parsedAxisPairs = skuStrings.length > 1
      ? skuStrings.map(sku => /^([^:,;/|]+?)\s*:\s*([^:,;/|]+)$/.exec(sku))
      : null;
    const isUniqueAxisTuple = Boolean(
      parsedAxisPairs &&
      parsedAxisPairs.every(Boolean) &&
      new Set(parsedAxisPairs.map(m => m[1].trim().toLowerCase())).size === skuStrings.length,
    );
    const splitAxisTupleTokenMatch = normTokens.length > 0 && isUniqueAxisTuple &&
      normTokens.every(token => skuStrings.some(sku => tokenBoundMatch(sku, token)));
    const matchesDimensions = parts => {
      const pairs = parts.map(skuAxis);
      if (!pairs.length || pairs.some(pair => !pair) || new Set(pairs.map(([key]) => key)).size !== pairs.length) return false;
      const expected = variantSkuTokens(normTokens);
      return expected.length > 0 && expected.every(token => {
        const axis = skuAxis(token);
        return axis ? pairs.some(([key, value]) => key === axis[0] && skuAxisMatches(axis[1], value))
          : parts.some(part => tokenBoundMatch(part, token));
      });
    };
    const equivalent = !archived && (skuStrings.some(sku => matchesDimensions(variantSkuTokens(sku))) ||
      (skuStrings.every(sku => variantSkuTokens(sku).length === 1) && matchesDimensions(variantSkuTokens(skuStrings))));
    const structuredTarget = !archived && variantSkuTokens(normTokens).some(token => skuAxis(token));
    const tokenMatch = equivalent || (!structuredTarget && (singleElementTokenMatch || splitAxisTupleTokenMatch));
    // When skus[] is present and contradicts both target ASIN and target SKU tokens/classification, never let parent-echoed rev.asin override!
    const hasConflictingSku = skuStrings.length > 0 && !asinInSkus && !tokenMatch && !classifiedMatch;
    const asinMatch = !classifiedMismatch && !hasConflictingSku && normAsin !== null && (
      asinInSkus ||
      (explicitChildAsin !== null && explicitChildAsin === normAsin && explicitChildAsin !== parentAsin) ||
      (!multiVariantPool && normTokens.length === 0 && !hasSkuMap && revChildAsin === normAsin && revChildAsin !== parentAsin)
    );

    const otherChild = !archived && explicitChildAsin && normAsin && explicitChildAsin !== parentAsin && explicitChildAsin !== normAsin;
    if (!otherChild && !classifiedMismatch && (classifiedMatch || asinMatch || tokenMatch)) {
      verifiedReviews.push({
        ...rev,
        sku_verified: true,
        matched_skus: skuStrings,
        sku_verification_basis: classifiedMatch ? 'sku_classification_map' : (asinMatch ? 'asin_match' : 'sku_token_match'),
      });
    } else {
      excludedOtherVariant.push({
        ...rev,
        sku_verified: false,
        observed_skus: skuStrings,
        reason: 'Review belongs to a different sibling variant under the same parent listing.',
      });
    }
  }

  return {
    total_input_reviews: reviews.length,
    verified_reviews: verifiedReviews,
    excluded_other_variant: excludedOtherVariant,
    unverified_missing_sku: unverifiedMissingSku,
  };
}

export function bindNativeReviewVariant(review, targetVariantSku, targetAsin, skuTokens, { archived = false, recheckChild = true } = {}) {
  // A normalized SKU label can occur on several children. Recheck the raw child before projection drops it.
  const verifiedChild = recheckChild && targetAsin && review.sku_verified === true &&
    nonemptyStr(review.childAsin ?? review.child_asin ?? review.variant_asin);
  const suppliedSku = Array.isArray(review.skus) || (!archived && (nonemptyStr(review.sku) || nonemptyStr(review.skus) ||
    (nonemptyStr(review.variant_sku) && review.sku_verified == null) || verifiedChild));
  if (!suppliedSku || (!targetVariantSku && !targetAsin && !skuTokens?.length)) return review;
  const tokens = skuTokens?.length ? skuTokens : (targetVariantSku ? [targetVariantSku] : []);
  const result = verifyReviewVariantOwnership([review], { target_asin: targetAsin, target_sku_tokens: tokens, archived });
  const row = result.verified_reviews[0] ?? result.excluded_other_variant[0] ?? result.unverified_missing_sku[0];
  return { ...row, variant_sku: row.sku_verified === true ? targetVariantSku : (row.observed_skus?.join(', ') || null) };
}
