import { nonemptyStr } from '../utils/objects.mjs';
import { ratToNumber, mulBigRat, toBigRat } from '../utils/rational.mjs';
import { reviewBelongsToChild } from '../provider-guards.mjs';
import { coversNewListingCondition, feeEstimateFailed, matchesSpApiEcho } from './mcp-envelope.mjs';

export const US = 'ATVPDKIKX0DER';

// An MCP text shell is not evidence. Use the same result boundary for new
// responses and old receipts. Missing individual facts remain unknown.
export function hasSpApiResult(body, { endpoint, parameters }, raw) {
  if (!body || typeof body !== 'object' || !matchesSpApiEcho(raw, parameters)) return false;
  const asin = parameters?.asin ?? parameters?.Asin;
  if (body.dataStatus === 'NO_DATA') return true;
  if (endpoint === 'listingsRestrictions_getListingsRestrictions') {
    try {
      return newListingRestriction(body, asin) !== null;
    } catch {
      return false;
    }
  }
  if (endpoint?.startsWith('catalogItems_')) {
    const nodes = collectCatalogItemNodes(body);
    if (endpoint === 'catalogItems_getCatalogItem' && [body, ...nodes].some((item) =>
      item.asin && item.asin !== asin)) return false;
    return !!(body.asin || body.attributes || body.items || body.catalogItems || body.catalog_items || nodes.length);
  }
  const result = body.payload ?? body;
  if (endpoint === 'productFees_getMyFeesEstimates')
    return Array.isArray(result) && !result.some((row) => feeEstimateFailed(row?.FeesEstimateResult ?? row));
  const estimate = result.FeesEstimateResult;
  return endpoint === 'productFees_getMyFeesEstimateForASIN' && !!estimate && !feeEstimateFailed(estimate);
}

export function collectCatalogItemNodes(rawBody, depth = 0) {
  if (!rawBody || typeof rawBody !== 'object' || depth > 5) return [];
  if (Array.isArray(rawBody)) {
    return rawBody.flatMap((el) => collectCatalogItemNodes(el, depth + 1));
  }
  const hasDirectCatalogShape =
    Array.isArray(rawBody.dimensions) ||
    Boolean(rawBody.attributes?.item_package_dimensions) ||
    Boolean(rawBody.attributes?.item_package_weight);
  if (hasDirectCatalogShape) return [rawBody];
  const collected = [];
  for (const listKey of ['items', 'catalogItems', 'catalog_items']) {
    const val = rawBody[listKey];
    if (Array.isArray(val)) {
      collected.push(...val.flatMap((el) => collectCatalogItemNodes(el, depth + 1)));
    } else if (val && typeof val === 'object') {
      for (const [k, v] of Object.entries(val)) {
        if (v && typeof v === 'object') {
          collected.push(...collectCatalogItemNodes(nonemptyStr(v.asin) ? v : { asin: k, ...v }, depth + 1));
        }
      }
    }
  }
  if (collected.length > 0) return collected;
  for (const wrapKey of ['payload', 'data', 'result', 'response', 'catalogItem', 'catalog_item']) {
    if (rawBody[wrapKey] && typeof rawBody[wrapKey] === 'object') {
      const nested = collectCatalogItemNodes(rawBody[wrapKey], depth + 1);
      if (nested.length > 0) return nested;
    }
  }
  if (nonemptyStr(rawBody.asin)) return [rawBody];
  return [];
}

// Normalize exactly once, directly into the metric units used by the retail set.
const centimeters = {
  inches: 2.54,
  inch: 2.54,
  in: 2.54,
  'hundredths-inch': 0.0254,
  'hundredths-inches': 0.0254,
  centimeters: 1,
  centimeter: 1,
  cm: 1,
  millimeters: 0.1,
  millimeter: 0.1,
  mm: 0.1,
  meters: 100,
  meter: 100,
  m: 100,
  feet: 30.48,
  foot: 30.48,
  ft: 30.48,
};
const kilograms = {
  pounds: 0.45359237,
  pound: 0.45359237,
  lbs: 0.45359237,
  lb: 0.45359237,
  'hundredths-pound': 0.0045359237,
  'hundredths-pounds': 0.0045359237,
  ounces: 0.028349523125,
  ounce: 0.028349523125,
  oz: 0.028349523125,
  kilograms: 1,
  kilogram: 1,
  kg: 1,
  grams: 0.001,
  gram: 0.001,
  g: 0.001,
};

export function metric(measure, target) {
  const units = target === 'cm' ? centimeters : target === 'kg' ? kilograms : null;
  if (!units || !nonemptyStr(measure?.unit)) return null;
  if (!Number.isFinite(measure?.value) || measure.value <= 0) return null;
  const key = measure.unit
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
  if (!Object.hasOwn(units, key)) return null;
  return ratToNumber(mulBigRat(toBigRat(measure.value), toBigRat(units[key])));
}

// Keep the source unit and the displayed decimal places alongside the kg used
// for billing. The connector exposes numbers, listings can also print zeros.
export function measuredMass(measure, printed = String(measure?.value)) {
  const kg = metric(measure, 'kg');
  return kg ? { kg, weight: { value: printed, unit: measure.unit } } : null;
}

function inUS(row) {
  const site = row?.marketplace_id ?? row?.marketplaceId;
  return row && (!site || site === US);
}

// Compare only an explicitly labelled size. A different size on the same
// child is an unresolved identity conflict, not a new package candidate.
export function sizeMatches(asin, sku, size) {
  if (!nonemptyStr(size) || !/(?:^|[|,;/])\s*size\s*:/i.test(sku)) return true;
  return reviewBelongsToChild({ asin, sku }, asin, 'Size: ' + size);
}

export function catalogPackage(body, asin, ref, expected = {}) {
  const nodes = collectCatalogItemNodes(body).filter((node) => node.asin === asin);
  if (nodes.length !== 1) throw Error('包装目录未唯一返回指定子体');
  const [node] = nodes;
  const dimensions = node.dimensions ?? [];
  const attributes = node.attributes ?? {};
  const summaries = node.summaries ?? [];
  const shapes = attributes.item_package_dimensions ?? [];
  const weights = attributes.item_package_weight ?? [];
  const net = attributes.item_weight ?? [];
  const rows = [...dimensions, ...shapes, ...weights, ...net];
  if (!inUS(body) || !inUS(node) || (rows.length && !rows.some(inUS))) throw Error('包装目录站点不符');

  // One outer retail package can contain several identical pieces. Do not
  // turn the package count into the number of items, or sum mixed components.
  const items = (attributes.number_of_items ?? [])
    .filter(inUS)
    .map((r) => r.value)
    .filter((n) => n != null);
  const packages = [
    ...(attributes.item_package_quantity ?? []).filter(inUS).map((r) => r.value),
    ...summaries.filter(inUS).map((r) => r.packageQuantity),
  ].filter((value) => value != null);
  const conflict = (values, count) => {
    const numbers = values.map((n) => (typeof n === 'string' && /^\d+$/.test(n.trim()) ? Number(n) : n));
    return (
      new Set(numbers).size > 1 ||
      numbers.some((n) => !Number.isSafeInteger(n) || n < 1 || (count != null && count !== n))
    );
  };
  if (
    conflict(items, expected.items) ||
    conflict(packages, expected.packages) ||
    summaries.some((row) => inUS(row) && !sizeMatches(asin, expected.sku, row.size)) ||
    attributes.size?.some((row) => inUS(row) && !sizeMatches(asin, expected.sku, row.value)) ||
    (expected.requireMapping && (items.length || packages.length))
  )
    return { mismatch: true };

  // Use one complete package projection. Never fill a missing package axis
  // from another projection or a weight from the unpacked item.
  const boxes = new Map();
  const add = (box, mass) => {
    const cm = ['length', 'width', 'height'].map((axis) => metric(box?.[axis], 'cm'));
    if (mass && cm.every(Boolean))
      boxes.set(JSON.stringify([cm, mass.kg]), { asin, source: 'sp_api_catalog', cm, ...mass, evidence: ref });
  };
  for (const row of dimensions.filter(inUS)) add(row.package, measuredMass(row.package?.weight));
  const masses = weights.filter(inUS).map((weight) => measuredMass(weight)).filter(Boolean);
  if (new Set(masses.map((m) => m.kg)).size > 1) return { mismatch: true };
  for (const box of shapes.filter(inUS)) add(box, masses[0]);
  if (boxes.size > 1) return { mismatch: true };
  const itemWeights = [];
  const record = (value, field) => {
    const mass = measuredMass(value);
    if (mass) itemWeights.push({ ...mass, field, evidence: ref });
  };
  dimensions.forEach((row, i) => inUS(row) && record(row.item?.weight, 'dimensions[' + i + '].item.weight'));
  net.forEach((row, i) => inUS(row) && record(row, 'attributes.item_weight[' + i + ']'));
  return { pkg: boxes.values().next().value ?? null, itemWeights };
}

// The current FBA estimate is a calibration check only. A confirmed US
// ReferralFee at the same selling price is the only amount used for the forecast.
export function referralFromEstimate(body, request, asin, ref) {
  const estimate = request.body?.FeesEstimateRequest;
  const price = estimate?.PriceToEstimateFees?.ListingPrice;
  const result = body.payload?.FeesEstimateResult ?? body.FeesEstimateResult;
  const identifier = result?.FeesEstimateIdentifier;
  const priceBasis = identifier?.PriceToEstimateFees;
  const details = result?.FeesEstimate?.FeeDetailList;
  const total = result?.FeesEstimate?.TotalFeesEstimate;
  if (
    estimate?.MarketplaceId !== US ||
    estimate.IsAmazonFulfilled !== true ||
    price?.CurrencyCode !== 'USD' ||
    !Number.isFinite(price.Amount) ||
    price.Amount <= 0 ||
    identifier?.IdValue !== asin ||
    (identifier.IdType && identifier.IdType !== 'ASIN') ||
    identifier.MarketplaceId !== US ||
    identifier.IsAmazonFulfilled !== true ||
    priceBasis?.ListingPrice?.Amount !== price.Amount ||
    priceBasis.ListingPrice.CurrencyCode !== 'USD' ||
    (total?.CurrencyCode && total.CurrencyCode !== 'USD') ||
    details?.some((line) => (line.FinalFee ?? line.FeeAmount)?.CurrencyCode !== 'USD')
  )
    throw Error('配送计划、币种或校准售价不符');
  if (feeEstimateFailed(result)) throw Error('SP-API 费用校准失败');
  if (!Array.isArray(details)) return null;
  function amount(type, missing = null) {
    const lines = details.filter((line) => line.FeeType?.toLowerCase() === type);
    if (!lines.length) return missing;
    if (lines.length !== 1) return null;
    const value = (lines[0].FinalFee ?? lines[0].FeeAmount)?.Amount;
    return Number.isFinite(value) ? value : null;
  }
  const feeUsd = amount('referralfee');
  if (
    (priceBasis.Shipping?.Amount ?? 0) !== 0 ||
    (estimate.PriceToEstimateFees.Shipping?.Amount ?? 0) !== 0 ||
    !(amount('fbafees') > 0) ||
    amount('variableclosingfee', 0) !== 0 ||
    !(feeUsd > 0 && feeUsd < price.Amount)
  )
    return null;
  return { asin, saleUsd: price.Amount, feeUsd, evidence: ref };
}

export function newListingRestriction(body, asin, ref) {
  if (body.dataStatus === 'NO_DATA') return null;
  const rows = body.restrictions ?? body.listings_restrictions ?? body;
  if (!Array.isArray(rows)) throw Error('SP-API 缺少准入限制列表');
  if (!rows.length && Array.isArray(body.listings_restrictions)) return null;
  const applies = (row) =>
    inUS(row) && (!row.asin || row.asin === asin) && coversNewListingCondition(row.conditionType);
  if (!applies(body)) return null;
  const current = rows.filter(applies);
  if (rows.length && !current.length) return null;
  const scopes = new Set();
  for (const row of current) {
    const reasons = Array.isArray(row.reasons) ? row.reasons.filter(applies) : [];
    if (!reasons.length || row.reasons.some((reason) => !reason)) scopes.add('unknown_restriction_needs_review');
    for (const reason of reasons) {
      for (const link of reason.links ?? []) {
        const url = link?.resource ?? link?.url;
        if (typeof url !== 'string' || !URL.canParse(url)) continue;
        const linked = new URL(url).searchParams.get('asin');
        if (linked && linked.toUpperCase() !== asin) throw Error('准入限制与子体不符');
      }
      scopes.add(restrictionScope(reason));
    }
  }
  const precedence = [
    'hard_category_ban',
    'single_asin_recall_scope_check',
    'category_or_product_approval',
    'unknown_restriction_needs_review',
    'existing_listing',
    'competitor_brand_only',
  ];
  const scope = precedence.find((name) => scopes.has(name)) ?? 'clear';
  const known = { clear: 'clear', competitor_brand_only: 'brand_only', hard_category_ban: 'prohibited' };
  return { asin, scope, status: known[scope] ?? 'pending', evidence: ref, condition: 'new_new',
    restrictions: [...scopes] };
}

// NOT_ELIGIBLE can concern a particular brand or account. Neither the code
// alone nor an isolated "prohibited" establishes a product-wide ban.
function restrictionScope(reason) {
  const code = String(reason.reasonCode ?? reason.code ?? '').trim().toUpperCase();
  const message = String(reason.message ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s*<a href="\/gp\/help\/[^"<>]+" target="_blank">Learn more<\/a>$/i, '');
  if (code === 'RECALLED' || /\brecalled\b|safety recall|cpsc recall|product recall|safety freeze/i.test(message))
    return 'single_asin_recall_scope_check';
  const ban =
    /^(?:(?:the )?sale of )?this (?:product(?: type)?|category|item) is (?:prohibited|banned|not permitted|illegal)(?: for sale)?(?: on Amazon(?:\.com)?| in the United States)?$/i;
  if (code !== 'APPROVAL_REQUIRED') {
    const bans = message.split(/[.!?;](?:\s+|$)/).filter((part) => ban.test(part));
    if (bans.some((part) => /product type|category|sale of this|in the United States/i.test(part)))
      return 'hard_category_ban';
    if (bans.length) return 'unknown_restriction_needs_review';
  }

  // A brand exception only applies if it accounts for the entire reason.
  const contribution =
    code === 'NOT_ELIGIBLE' &&
    /^(?:To ensure a great shopping experience, )?only the brand owner can create or contribute to ASINs for this brand\.?$/i.test(message);
  if (
    contribution ||
    (['', 'NOT_ELIGIBLE', 'APPROVAL_REQUIRED'].includes(code) &&
      (/^(?:you (?:need|require) )?approval to list (?:products? )?(?:(?:in|from|under) )?this brand\.?$/i.test(message) ||
        /^(?:brand approval|brand registry|brand owner contribution)(?: (?:is )?required)?\.?$/i.test(message) ||
        /^this brand is (?:prohibited|restricted|gated)(?: for unauthorized sellers?)?\.?$/i.test(message)))
  )
    return 'competitor_brand_only';
  if (['APPROVAL_REQUIRED', 'NOT_ELIGIBLE'].includes(code) &&
      /^(?:You need approval to list this product|This product has other listing limitations)\.?$/i.test(message))
    return 'existing_listing';
  if (
    code === 'NOT_ELIGIBLE' ||
    code === 'APPROVAL_REQUIRED' ||
    /category approval|approval to list this product/i.test(message)
  )
    return 'category_or_product_approval';
  return 'unknown_restriction_needs_review';
}
