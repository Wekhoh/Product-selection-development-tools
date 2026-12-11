/**
 * 2026-11-19 front-end calibrations:
 *  1. Cross-category Gate-0 exclusion / boundary filter (exclude children's products;
 *     configurable red-ocean avoid defaults; allow low-risk powered non-3C with explicit compliance/cost items).
 *  2. Stage-1 mainstream price-band denoising + width guardrail (exclude FBM, <10/mo zombies, children's items,
 *     optional FBA size-tier mismatches; isolate <90-180d launch-spiral & heavy-coupon outliers into spiral_watch[];
 *     compute sales-weighted P25-P75; trigger width alarm when P75/P25 > 1.35 or margin spread > 12-15pp).
 *  3. Stage-2 visual cluster band tightening (tightenClusterBands).
 * Pure deterministic module; performs zero I/O or network calls.
 */
import { parseSellerSpriteKeepaPayload, utcObservationDay } from './adapters/keepa.mjs';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { NON_COMPARABLE_VARIANT_ROLES, reportedVariationCount, verifiedChildFloorUnits } from './observations.mjs';
import { classifySizeTier2027, estimateGate1A2027 } from './fba-calculator.mjs';
import { toBigRat } from './utils/rational.mjs';
import { calendarDaysBetweenIso, toUsSiteCalendarDate, validIsoDate } from './utils/dates.mjs';

const finite = v => typeof v === 'number' && Number.isFinite(v);
const round = (v, digits = 4) => Math.round((v + Number.EPSILON) * (10 ** digits)) / (10 ** digits);
const isoDate = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v);

export const VALID_VARIANT_ROLES = Object.freeze([
  'target_complete_kit',
  'pure_color_sibling',
  ...NON_COMPARABLE_VARIANT_ROLES,
]);

function assertActiveRevision59(rev, fnName) {
  if (rev !== undefined && rev !== null && (!Number.isInteger(rev) || rev < 59)) {
    throw new TypeError(`${fnName}: profile_revision ${rev} (< 59) is retired; use Git tag archive/r50-r58-frozen-replay-20261125 for historical replay.`);
  }
}

function evaluateChildrensStatutoryBoundary(item, { profileRevision = 59 } = {}) {
  assertActiveRevision59(profileRevision, 'evaluateGate0CategoryBoundary');
  if (item?.is_childrens_product === true || item?.is_children_product === true || item?.cpc_required === true) {
    return { isChildrens: true, adultExemptionApplied: false, exemptionReason: null };
  }
  const ageGroup = String(item?.age_group || '').trim().toLowerCase();
  if (['kids', 'child', 'children', 'baby', 'toddler', 'infant', 'newborn'].includes(ageGroup)) {
    return { isChildrens: true, adultExemptionApplied: false, exemptionReason: null };
  }
  const isAdultMetaGroup = ['adult', 'adults', 'parent', 'parents', 'caregiver'].includes(ageGroup);
  // US CPSC / CPC statutory boundary: <= 12 years of age from structured catalog fields (zero English title regex overrides).
  if (finite(item?.max_target_age_years) && item.max_target_age_years > 0 && item.max_target_age_years <= BUSINESS_THRESHOLDS.children_statutory_max_age_years) {
    return {
      isChildrens: true,
      adultExemptionApplied: false,
      exemptionReason: null,
      ...(isAdultMetaGroup ? {
        metadataConflict: true,
        conflictCode: 'age_group_adult_conflicts_with_max_target_age_le_12',
        conflictDetail: `age_group="${ageGroup}" conflicts with max_target_age_years=${item.max_target_age_years} (<= ${BUSINESS_THRESHOLDS.children_statutory_max_age_years})`,
      } : {}),
    };
  }
  if (isAdultMetaGroup) {
    return { isChildrens: false, adultExemptionApplied: true, exemptionReason: 'explicit_adult_metadata' };
  }
  if (item?.is_childrens_product === false && item?.cpc_required === false) {
    return { isChildrens: false, adultExemptionApplied: true, exemptionReason: 'explicit_non_child_flags' };
  }
  if (finite(item?.min_age_years) && item.min_age_years > BUSINESS_THRESHOLDS.children_statutory_max_age_years) {
    return { isChildrens: false, adultExemptionApplied: true, exemptionReason: 'explicit_age_gt_12' };
  }
  return { isChildrens: false, adultExemptionApplied: false, exemptionReason: null };
}

const RED_OCEAN_CATEGORY_EXACT = Object.freeze({
  apparel: {
    exactRoots: new Set([
      'clothing, shoes & jewelry',
      'clothing, shoes and jewelry',
      'apparel',
      'clothing & accessories',
      'clothing and accessories',
      'shoes',
      'footwear',
      'fashion',
    ]),
    label: 'red_ocean_apparel',
  },
  consumer_electronics_3c: {
    exactRoots: new Set([
      'cell phones & accessories',
      'cell phones and accessories',
    ]),
    label: 'red_ocean_3c_electronics',
  },
  red_ocean_furniture: {
    exactRoots: new Set([
      'furniture',
      'office furniture',
    ]),
    label: 'red_ocean_furniture',
  },
  fda_ingestible_topical: {
    exactRoots: new Set([
      'grocery & gourmet food',
      'grocery and gourmet food',
      'vitamins & dietary supplements',
    ]),
    label: 'fda_ingestible_topical',
  },
});

const DEFAULT_GATE0_CONFIG = Object.freeze({
  exclude_childrens_products: true,
  avoid_red_ocean: Object.freeze({
    apparel: true,
    consumer_electronics_3c: true,
    red_ocean_furniture: false,
    fda_ingestible_topical: false,
  }),
  allow_low_risk_powered_non_3c: true,
});

function matchesStructuredRootCategory(item, exactRoots) {
  for (const field of [item?.root_category, item?.fee_category]) {
    if (typeof field !== 'string') continue;
    const norm = field.trim().toLowerCase().replace(/\s+/g, ' ');
    if (norm && exactRoots.has(norm)) return true;
  }
  return false;
}

/**
 * Cross-category Gate-0 deterministic catalog boundary filter (`docs/SPEC.md` & Protocol 3):
 * - Checks ONLY structured catalog child/CPC/age/holiday flags (zero title/category substring regex guessing;
 *   semantic/visual disambiguation belongs exclusively to `Luna -> Terra`).
 * - Applies configurable discovery-intake skip defaults ONLY when structured category/flags match.
 * - Explicitly permits low-risk powered non-3C items with required compliance/battery/freight cost disclosures.
 */
export function evaluateGate0CategoryBoundary(item, config = {}) {
  const avoidCfg = {
    ...DEFAULT_GATE0_CONFIG.avoid_red_ocean,
    ...(config.avoid_red_ocean && typeof config.avoid_red_ocean === 'object' ? config.avoid_red_ocean : {}),
  };
  const allowPoweredNon3c = config.allow_low_risk_powered_non_3c ?? DEFAULT_GATE0_CONFIG.allow_low_risk_powered_non_3c;

  const childEval = evaluateChildrensStatutoryBoundary(item, { profileRevision: config.profile_revision ?? 59 });
  if (childEval.isChildrens) {
    return {
      passed: false,
      verdict: 'excluded_childrens_product',
      hard_exclusion: true,
      adult_exemption_applied: false,
      ...(childEval.metadataConflict ? {
        metadata_conflict: true,
        metadata_conflict_code: childEval.conflictCode,
        statutory_review_required: true,
      } : {}),
      reasons: [
        childEval.metadataConflict
          ? `Excluded/flagged under Gate-0 US CPSC/CPC statutory children/baby boundary (<=12 years): ${childEval.conflictDetail}.`
          : 'Excluded under fixed Gate-0 US CPSC/CPC statutory children/baby boundary (<=12 years, non-overridable).',
      ],
      powered_non_3c: false,
      required_cost_and_compliance_items: [],
    };
  }

  if (config.exclude_holiday_dated !== false && (
    item?.strong_date_dependency === true ||
    item?.is_holiday_dated === true ||
    item?.is_seasonal_dated === true
  )) {
    return {
      passed: false,
      verdict: 'excluded_holiday_dated_product',
      hard_exclusion: true,
      adult_exemption_applied: childEval.adultExemptionApplied,
      reasons: ['Excluded under fixed Gate-0 strong holiday/date-dependent evergreen boundary.'],
      powered_non_3c: false,
      required_cost_and_compliance_items: [],
    };
  }

  const redOceanHits = [];
  const companionAccessory = item?.channel_id === 'flagship_companion_accessories' ||
    item?.target_form_role === 'companion_accessory' || item?.is_companion_accessory === true;
  for (const [key, rule] of Object.entries(RED_OCEAN_CATEGORY_EXACT)) {
    if (!avoidCfg[key]) continue;
    const explicitFlag =
      (key === 'apparel' && (item?.is_apparel === true || item?.is_shoes === true || item?.is_apparel_or_shoes === true)) ||
      (key === 'consumer_electronics_3c' && item?.is_3c_electronics === true) ||
      (key === 'red_ocean_furniture' && item?.is_red_ocean_furniture === true) ||
      (key === 'fda_ingestible_topical' && item?.is_fda_ingestible_topical === true);
    const exemptCategory = key === 'consumer_electronics_3c' && companionAccessory;
    if (explicitFlag || (!exemptCategory && matchesStructuredRootCategory(item, rule.exactRoots))) {
      redOceanHits.push(rule.label);
    }
  }
  if (redOceanHits.length > 0) {
    return {
      passed: false,
      verdict: 'skipped_red_ocean_default',
      hard_exclusion: false,
      configurable_skip: true,
      adult_exemption_applied: childEval.adultExemptionApplied,
      ...(childEval.exemptionReason ? { adult_exemption_reason: childEval.exemptionReason } : {}),
      matched_filters: redOceanHits,
      reasons: [`Skipped by configurable Gate-0 red-ocean filter (${redOceanHits.join(', ')}); owner may disable filter to inspect.`],
      powered_non_3c: false,
      required_cost_and_compliance_items: [],
    };
  }

  const isPowered = Boolean(
    item?.is_powered === true ||
    item?.has_battery === true ||
    ['builtin', 'included', 'lithium_ion', 'lithium_metal', 'alkaline'].includes(String(item?.battery_type || '').trim().toLowerCase()),
  );

  if (isPowered && !allowPoweredNon3c) {
    return {
      passed: false,
      verdict: 'skipped_powered_disabled',
      hard_exclusion: false,
      configurable_skip: true,
      adult_exemption_applied: childEval.adultExemptionApplied,
      ...(childEval.exemptionReason ? { adult_exemption_reason: childEval.exemptionReason } : {}),
      reasons: ['Powered products disabled by caller Gate-0 configuration.'],
      powered_non_3c: true,
      required_cost_and_compliance_items: [],
    };
  }

  const requiredItems = [];
  if (isPowered) {
    requiredItems.push(
      'certification_compliance_check (FCC / UL / ETL / DOE as applicable)',
      'battery_and_hazmat_freight_surcharge (UN38.3 / MSDS / DG sea-freight tariff if battery-equipped)',
      'powered_product_return_and_warranty_rate_check',
    );
  }

  return {
    passed: true,
    verdict: isPowered ? 'allowed_powered_non_3c' : 'allowed',
    hard_exclusion: false,
    adult_exemption_applied: childEval.adultExemptionApplied,
    ...(childEval.exemptionReason ? { adult_exemption_reason: childEval.exemptionReason } : {}),
    reasons: isPowered
      ? ['Low-risk powered non-3C item permitted under Gate-0; explicitly include certification, battery, and freight costs in Gate 1A/1B.']
      : ['Passed cross-category Gate-0 boundary.'],
    powered_non_3c: isPowered,
    required_cost_and_compliance_items: requiredItems,
  };
}

const MULTI_UNIT_COUPON_RE = /\b(?:buy|purchase|order|get)\s*(?:[2-9]\d*|1\d+|two|three|four|five|six|seven|eight|nine|ten)\b|\b(?:on|with(?:\s+purchase\s+of)?|for|any)\s+(?:[2-9]\d*|1\d+|two|three|four|five|six|seven|eight|nine|ten)\s+(?:or\s+more\b|(?:select|qualifying|eligible)?\s*(?:items?|units?|pcs?|packs?|sets?|bottles?|boxes?)\b)|\b(?:[2-9]\d*|1\d+|two|three|four|five|six|seven|eight|nine|ten)\s*(?:\+|or\s+more)\s*(?:items?|units?|pcs?|packs?|sets?)?\b|\bwhen\s+(?:you\s+)?(?:buy(?:ing)?|purchas(?:e|ing)|order(?:ing)?|spend(?:ing)?\s+on)\s+(?:[2-9]\d*|1\d+|two|three|four|five|six|seven|eight|nine|ten)\b|买\s*[2-9二两三四五六七八九十]\d*\s*(?:件|个|套|盒)?\s*(?:送|减|立减|折|享)|满\s*[2-9二两三四五六七八九十]\d*\s*件|[2-9二两三四五六七八九十]\s*件(?:及以上|起|立减|折)|第\s*[2二两]\s*件|多件/i;
const CONDITIONAL_SPEND_COUPON_RE = /\bspend(?:\s+at\s+least)?\s*(?:US\$|\$|USD)?\s*\d+|\bminimum\s+(?:purchase|order|spend)\b|\bmin\.?\s+(?:purchase|order|spend)\b|\borders?\s+(?:over|above|of(?:\s+at\s+least)?)\s*(?:US\$|\$|USD)?\s*\d+|\bon\s+(?:US\$|\$|USD)\s*\d+\s*\+|满\s*\d+(?:\.\d+)?\s*(?:减|元|刀|美金|美元)/i;
const FOREIGN_CURRENCY_COUPON_RE = /(?:€|£|¥|￥|\b(?:EUR|GBP|CAD|AUD|CNY|RMB|JPY|MXN|INR|SEK|PLN|CHF|SGD|HKD)\b|(?:CA|C|A|HK|NT|SG|NZ|MX)\$)/i;

/**
 * Parse a single-unit US-dollar or percentage coupon token without mistaking foreign-currency
 * coupons (`€5`, `CA$5`, `£5`, `¥20`), spend-threshold promos (`Spend $50, Save $10`), or
 * multi-unit conditional promos (`Buy 2, save $10`) for unconditional single-unit USD checkout discounts.
 */
export function parseSingleUnitUsdCoupon(rawCoupon) {
  if (rawCoupon === null || rawCoupon === undefined || rawCoupon === '' || rawCoupon === 0) {
    return { type: 'none', pct: null, usd: null };
  }
  if (finite(rawCoupon) && rawCoupon > 0) {
    return { type: 'usd', pct: null, usd: rawCoupon };
  }
  if (typeof rawCoupon !== 'string') {
    return { type: 'none', pct: null, usd: null };
  }
  const s = rawCoupon.trim();
  if (!s || MULTI_UNIT_COUPON_RE.test(s) || CONDITIONAL_SPEND_COUPON_RE.test(s) || FOREIGN_CURRENCY_COUPON_RE.test(s)) {
    return { type: 'none', pct: null, usd: null };
  }
  const pctMatch = s.match(/(\d+(?:\.\d+)?)\s*%/);
  if (pctMatch) {
    const pct = round(Number(pctMatch[1]) / 100, 6);
    if (finite(pct) && pct > 0 && pct < 1) {
      return { type: 'pct', pct, usd: null };
    }
    return { type: 'none', pct: null, usd: null };
  }
  const explicitUsdMatch = s.match(/(?:US\$\s*|\$\s*|\bUSD\s*)(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*USD\b/i);
  if (explicitUsdMatch) {
    const val = Number(explicitUsdMatch[1] ?? explicitUsdMatch[2]);
    if (finite(val) && val > 0) return { type: 'usd', pct: null, usd: val };
  }
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const val = Number(s);
    if (finite(val) && val > 0) return { type: 'usd', pct: null, usd: val };
  }
  return { type: 'none', pct: null, usd: null };
}

function couponCampaignTerms(raw) {
  const terms = {};
  for (const key of ['coupon_campaign_units', 'coupon_redemption_share', 'include_coupon_campaign_flat']) {
    if (raw[key] != null) terms[key] = raw[key];
  }
  return terms;
}

// Keep the source discount components so the scenario ledger can price the same checkout.
export function listingDiscountTerms(raw) {
  const amount = [raw?.ongoing_coupon_usd, raw?.coupon_usd].find(value => finite(value) && value > 0);
  const percent = [raw?.ongoing_coupon_pct, raw?.coupon_pct].find(value => finite(value) && value > 0 && value < 1);
  const token = amount || percent ? null : parseSingleUnitUsdCoupon(raw?.coupon);
  const terms = {};
  if (amount || token?.usd) terms.ongoing_coupon_usd = amount ?? token.usd;
  if (percent || token?.pct) terms.ongoing_coupon_pct = percent ?? token.pct;
  if (terms.ongoing_coupon_usd || terms.ongoing_coupon_pct) {
    Object.assign(terms, couponCampaignTerms(raw));
  }
  if (finite(raw?.prime_exclusive_discount_usd) && raw.prime_exclusive_discount_usd > 0) {
    terms.prime_exclusive_discount_usd = raw.prime_exclusive_discount_usd;
  }
  if (finite(raw?.prime_exclusive_discount_pct) && raw.prime_exclusive_discount_pct > 0 && raw.prime_exclusive_discount_pct < 1) {
    terms.prime_exclusive_discount_pct = raw.prime_exclusive_discount_pct;
  }
  return terms;
}

export function resolveListingNetPrice(raw) {
  const listPrice = finite(raw?.list_price_usd) && raw.list_price_usd > 0
    ? raw.list_price_usd
    : (finite(raw?.price_usd) && raw.price_usd > 0 ? raw.price_usd : (finite(raw?.price) && raw.price > 0 ? raw.price : null));

  const terms = listingDiscountTerms(raw);
  const couponDiscountUsd = (terms.ongoing_coupon_usd ?? 0) + listPrice * (terms.ongoing_coupon_pct ?? 0);
  const primeDiscountUsd = (terms.prime_exclusive_discount_usd ?? 0) + listPrice * (terms.prime_exclusive_discount_pct ?? 0);
  const explicitNet = raw?.net_effective_price_usd ?? raw?.net_price_usd;
  if (finite(explicitNet) && explicitNet > 0) {
    const discFrac = listPrice > explicitNet ? round((listPrice - explicitNet) / listPrice, 6) : 0;
    let singleCouponFrac = discFrac;
    if (primeDiscountUsd > 0 && listPrice > 0) {
      singleCouponFrac = round(Math.min(listPrice, couponDiscountUsd) / listPrice, 6);
    }
    return { valid: true, list_price_usd: listPrice, net_price_usd: explicitNet, discount_fraction: discFrac, single_coupon_fraction: singleCouponFrac };
  }
  if (listPrice === null) return { valid: false, list_price_usd: null, net_price_usd: null, discount_fraction: 0, single_coupon_fraction: 0 };
  if (finite(raw?.promo_price_usd) && raw.promo_price_usd > 0 && raw.promo_price_usd < listPrice) {
    const net = raw.promo_price_usd;
    const discFrac = round((listPrice - net) / listPrice, 6);
    return { valid: true, list_price_usd: listPrice, net_price_usd: net, discount_fraction: discFrac, single_coupon_fraction: discFrac };
  }

  const discountUsd = couponDiscountUsd + primeDiscountUsd;

  // Settle discounted US checkout prices in whole cents (matching fee-basis.mjs resolveEffectivePricing across $10/$50 FBA cliffs).
  const net = discountUsd > 0 ? round(listPrice - discountUsd, 2) : round(listPrice, 4);
  if (net <= 0) return { valid: false, list_price_usd: listPrice, net_price_usd: null, discount_fraction: 1, single_coupon_fraction: 1 };
  const couponNet = couponDiscountUsd > 0 ? Math.max(0, round(listPrice - couponDiscountUsd, 2)) : listPrice;
  return {
    valid: true,
    list_price_usd: listPrice,
    net_price_usd: net,
    discount_fraction: discountUsd > 0 ? round((listPrice - net) / listPrice, 6) : 0,
    single_coupon_fraction: couponDiscountUsd > 0 ? round((listPrice - couponNet) / listPrice, 6) : 0,
  };
}

export function resolveAgeDays(raw, asOfDate) {
  if (finite(raw?.age_days) && raw.age_days >= 0) return Math.floor(raw.age_days);
  const launch = raw?.launch_date ?? raw?.available_date ?? raw?.availableDate ?? raw?.first_available_day ?? null;
  const launchDay = launch != null ? toUsSiteCalendarDate(launch) : null;
  const asOfDay = asOfDate != null ? toUsSiteCalendarDate(asOfDate) : null;
  if (launchDay && asOfDay && asOfDay >= launchDay) {
    return calendarDaysBetweenIso(launchDay, asOfDay);
  }
  return null;
}

export function parseRawDimensionString(dimStr) {
  if (typeof dimStr !== 'string' || !dimStr.trim()) return null;
  const nums = [...dimStr.matchAll(/(\d+(?:\.\d+)?)/g)].map(m => Number(m[1]));
  if (nums.length < 3 || nums.slice(0, 3).some(n => !finite(n) || n <= 0)) return null;
  const strippedUnits = dimStr
    .replace(/\d+(?:\.\d+)?/g, ' ')
    .replace(/\b(?:x|by|l|w|h|d|length|width|height|depth|dimensions?|package|product|size)\b/gi, ' ')
    .replace(/[×*:;,/()[\]\-\s]+/g, ' ')
    .trim();

  let factor = null;
  if (!strippedUnits) {
    factor = 1;
  } else if (/^(?:(?:mm|millimeters?|millimetres?|毫米)\.?\s*)+$/i.test(strippedUnits)) {
    factor = 1 / 25.4;
  } else if (/^(?:(?:cm|centimeters?|centimetres?|厘米|公分)\.?\s*)+$/i.test(strippedUnits)) {
    factor = 1 / 2.54;
  } else if (/^(?:(?:m|meters?|metres?|米)\.?\s*)+$/i.test(strippedUnits)) {
    factor = 100 / 2.54;
  } else if (/^(?:(?:in|inch|inches|"|″|''|英寸)\.?\s*)+$/i.test(strippedUnits)) {
    factor = 1;
  } else if (/^(?:(?:ft|foot|feet|'|英尺)\.?\s*)+$/i.test(strippedUnits)) {
    factor = 12;
  }
  if (factor === null) return null;
  return {
    length_in: round(nums[0] * factor, 4),
    width_in: round(nums[1] * factor, 4),
    height_in: round(nums[2] * factor, 4),
  };
}

export function parseRawWeightLb(wtVal) {
  if (finite(wtVal) && wtVal > 0) return wtVal;
  if (typeof wtVal !== 'string' || !wtVal.trim()) return null;
  const cleaned = wtVal
    .trim()
    .replace(/^(?:(?:item|package|product|shipping|unit)\s+)?(?:weight\s*[:：]?|重量\s*[:：]?)\s*/i, '')
    .trim();
  if (!cleaned) return null;

  const compoundMatch = cleaned.match(
    /^(\d+(?:\.\d+)?)\s*(?:pounds?|lbs?\.?|磅)\s*(?:and\s+|[,/&\s]\s*)?(\d+(?:\.\d+)?)\s*(?:ounces?|oz\.?|盎司)$/i,
  );
  if (compoundMatch) {
    const lbs = Number(compoundMatch[1]);
    const oz = Number(compoundMatch[2]);
    if (finite(lbs) && finite(oz) && lbs >= 0 && oz >= 0 && lbs + oz > 0) {
      return round(lbs + oz / 16, 4);
    }
    return null;
  }

  const singleMatch = cleaned.match(/^(\d+(?:\.\d+)?)\s*([^\d\s].*)?$/);
  if (!singleMatch) return null;
  const num = Number(singleMatch[1]);
  if (!finite(num) || num <= 0) return null;
  const rawUnit = (singleMatch[2] || '').trim().toLowerCase().replace(/\.$/, '');
  if (!rawUnit) return num;
  if (['lb', 'lbs', 'pound', 'pounds', '磅'].includes(rawUnit)) return round(num, 4);
  if (['oz', 'ounce', 'ounces', '盎司'].includes(rawUnit)) return round(num / 16, 4);
  if (['kg', 'kgs', 'kilogram', 'kilograms', '千克', '公斤'].includes(rawUnit)) return round(num / 0.45359237, 4);
  if (['g', 'gm', 'gms', 'gram', 'grams', '克'].includes(rawUnit)) return round(num / 453.59237, 4);
  if (['mg', 'milligram', 'milligrams', '毫克'].includes(rawUnit)) return round(num / 453592.37, 6);
  return null;
}

export function searchListingPackage(row) {
  const dimensions = row?.pkg ?? parseRawDimensionString(row?.pkgDimensions ?? row?.pkg_dimensions);
  if (!dimensions) return null;
  const weight = dimensions.unit_weight_lb ?? dimensions.weight_lb ?? row.weight_lb ?? row.unit_weight_lb ??
    parseRawWeightLb(row.pkgWeight ?? row.pkg_weight);
  return { ...dimensions, ...(weight != null ? { unit_weight_lb: weight } : {}) };
}

function matchesSubFormDefinition(item, def) {
  if (!def || typeof def !== 'object') return false;
  if (typeof def.match === 'function') return Boolean(def.match(item));
  if (typeof def.sub_form_id === 'string' && typeof item?.sub_form_id === 'string' && item.sub_form_id.trim() === def.sub_form_id.trim()) {
    return true;
  }
  if (Array.isArray(def.asins) && def.asins.some(a => String(a ?? '').trim().toUpperCase() === item.asin)) {
    return true;
  }
  if (Array.isArray(def.variant_roles) && typeof item?.variant_role === 'string' && def.variant_roles.includes(item.variant_role)) {
    return true;
  }
  const text = [item?.title, item?.label, item?.spec_summary].filter(v => typeof v === 'string' && v.trim()).join(' ').toLowerCase();
  const excludedKw = Array.isArray(def.keywords_none) ? def.keywords_none : (Array.isArray(def.exclude_keywords) ? def.exclude_keywords : []);
  if (excludedKw.some(kw => typeof kw === 'string' && kw.trim() && text.includes(kw.trim().toLowerCase()))) {
    return false;
  }
  if (Array.isArray(def.keywords_all) && def.keywords_all.length > 0) {
    return def.keywords_all.every(kw => typeof kw === 'string' && kw.trim() && text.includes(kw.trim().toLowerCase()));
  }
  if (Array.isArray(def.keywords_any) && def.keywords_any.length > 0) {
    return def.keywords_any.some(kw => typeof kw === 'string' && kw.trim() && text.includes(kw.trim().toLowerCase()));
  }
  return false;
}

/**
 * Scan 100% of search-page listings WITHOUT `.slice(0, 16)` truncation, preserve `coupon`, `pkgDimensions`,
 * `pkgWeight`, `parent`, and `availableDate`, and split into distinct physical sub-forms BEFORE applying `$29.99` gate.
 * Supports JSON-serializable declarative definitions (`sub_form_id`, `asins[]`, `variant_roles[]`, `keywords_all[]`)
 * as well as legacy JS predicate functions (`def.match`).
 */
export function splitSearchPageSubForms(rawItems = [], subFormDefinitions = []) {
  if (!Array.isArray(rawItems)) throw new TypeError('rawItems must be an array.');
  if (!Array.isArray(subFormDefinitions) || subFormDefinitions.length === 0) {
    throw new TypeError('subFormDefinitions must be a nonempty array.');
  }
  const normalizedItems = rawItems.map((raw, idx) => {
    const pkg = searchListingPackage(raw);
    const listPrice = finite(raw?.list_price_usd) ? raw.list_price_usd
      : (finite(raw?.price_usd) ? raw.price_usd : (finite(raw?.price) ? raw.price : null));
    let ongoingCouponPct = finite(raw?.ongoing_coupon_pct) ? raw.ongoing_coupon_pct : null;
    let ongoingCouponUsd = finite(raw?.ongoing_coupon_usd) ? raw.ongoing_coupon_usd : null;
    if (raw?.coupon !== undefined && raw?.coupon !== null) {
      const parsedCoupon = parseSingleUnitUsdCoupon(raw.coupon);
      if (parsedCoupon.type === 'pct') ongoingCouponPct = round(parsedCoupon.pct, 4);
      else if (parsedCoupon.type === 'usd') ongoingCouponUsd = parsedCoupon.usd;
    }
    return {
      ...raw,
      asin: typeof raw?.asin === 'string' && raw.asin.trim() ? raw.asin.trim().toUpperCase() : `ROW-${idx + 1}`,
      parent_asin: typeof (raw?.parent_asin ?? raw?.parent) === 'string' && (raw.parent_asin ?? raw.parent).trim()
        ? (raw.parent_asin ?? raw.parent).trim().toUpperCase()
        : null,
      available_date: raw?.available_date ?? raw?.availableDate ?? raw?.launch_date ?? null,
      list_price_usd: listPrice,
      ...(ongoingCouponPct !== null ? { ongoing_coupon_pct: ongoingCouponPct } : {}),
      ...(ongoingCouponUsd !== null ? { ongoing_coupon_usd: ongoingCouponUsd } : {}),
      ...(pkg ? { pkg } : {}),
    };
  });

  const unmatched = [];
  const buckets = new Map(subFormDefinitions.map(def => [def.sub_form_id, []]));
  for (const item of normalizedItems) {
    const matchedDef = subFormDefinitions.find(def => matchesSubFormDefinition(item, def));
    if (matchedDef) buckets.get(matchedDef.sub_form_id).push({ ...item, sub_form_id: item.sub_form_id ?? matchedDef.sub_form_id });
    else unmatched.push(item);
  }

  const subForms = subFormDefinitions.map(def => {
    const items = buckets.get(def.sub_form_id) ?? [];
    const weights = items.map(it => it.pkg?.unit_weight_lb).filter(v => finite(v) && v > 0);
    const volumes = items
      .map(it => (it.pkg ? it.pkg.length_in * it.pkg.width_in * it.pkg.height_in : null))
      .filter(v => finite(v) && v > 0);
    const weightSpread = weights.length >= 2 ? round(Math.max(...weights) / Math.min(...weights), 2) : null;
    const volumeSpread = volumes.length >= 2 ? round(Math.max(...volumes) / Math.min(...volumes), 2) : null;
    return {
      sub_form_id: def.sub_form_id,
      label: def.label ?? def.sub_form_id,
      item_count: items.length,
      items,
      scale_divergence_warning: Boolean((weightSpread !== null && weightSpread > 2.0) || (volumeSpread !== null && volumeSpread > 2.0)),
      weight_ratio_max_min: weightSpread,
      volume_ratio_max_min: volumeSpread,
    };
  });

  return {
    scanned_total: normalizedItems.length,
    truncated: false,
    sub_forms: subForms,
    unmatched_count: unmatched.length,
    unmatched,
  };
}

const DEFAULT_NEWCOMER_MAX_AGE_DAYS = BUSINESS_THRESHOLDS.newcomer_max_age_days;
const DEFAULT_HEAVY_COUPON_THRESHOLD = BUSINESS_THRESHOLDS.heavy_single_coupon_pct_threshold;

// Keep the historical list and its payable price together for the FBA fee tier.
// Keepa returns a list-price median even when it did not receive a coupon series.
export function resolveRegularBandOffer(regularListPrice, keepaFacts, listing = {}, heavyCouponThreshold = DEFAULT_HEAVY_COUPON_THRESHOLD) {
  if (!finite(regularListPrice) || regularListPrice <= 0) return null;
  const regular = { list_price_usd: regularListPrice, net_effective_price_usd: regularListPrice };
  const terms = listingDiscountTerms(listing);
  const projected = resolveListingNetPrice({ list_price_usd: regularListPrice, ...terms });
  const realized = keepaFacts?.window_90d?.realized_net_median_usd ?? keepaFacts?.realized_net_90d_median_usd;
  const hasCouponHistory = ['routine_under_20pct', 'heavy_ge_20pct'].includes(keepaFacts?.coupon_status);
  if (finite(realized) && realized > 0 && (realized < regularListPrice || hasCouponHistory)) {
    const discount = round(regularListPrice - realized, 2);
    if (discount <= 0 || round(discount / regularListPrice, 6) >= heavyCouponThreshold) return regular;
    if (projected.net_price_usd === realized) return { ...regular, ...terms, net_effective_price_usd: realized };
    // A different historical coupon still pays the fee on its original gross price.
    return { ...regular, ...couponCampaignTerms(listing), ongoing_coupon_usd: discount, net_effective_price_usd: realized };
  }
  const checkout = resolveListingNetPrice(listing);
  // A receipt can explicitly show the same payable price as the Keepa series.
  // Retain the gross price and its coupon when together they reproduce that checkout.
  const observedCheckout = [listing.net_effective_price_usd, listing.net_price_usd, listing.price_usd,
    listing.price, listing.buyboxPrice, listing.promo_price_usd].includes(regularListPrice);
  if (observedCheckout && checkout.net_price_usd === regularListPrice && checkout.list_price_usd > regularListPrice &&
      (terms.ongoing_coupon_usd || terms.ongoing_coupon_pct)) {
    const spot = { list_price_usd: checkout.list_price_usd, ...terms };
    const discounted = resolveListingNetPrice(spot);
    if (discounted.net_price_usd === regularListPrice && discounted.single_coupon_fraction < heavyCouponThreshold) {
      return { ...spot, net_effective_price_usd: regularListPrice };
    }
  }
  if (!projected.valid || projected.single_coupon_fraction <= 0 || projected.single_coupon_fraction >= heavyCouponThreshold ||
      checkout.single_coupon_fraction >= heavyCouponThreshold) return regular;
  return { ...regular, ...terms, net_effective_price_usd: projected.net_price_usd };
}

function historicalPrices(raw) {
  return ['keepa_90d_median_usd', 'historical_regular_price_usd']
    .filter(source => finite(raw?.[source]) && raw[source] > 0)
    .map(source => ({ price_usd: raw[source], source }));
}

const DEFAULT_VETERAN_MATURE_MIN_AGE_DAYS = BUSINESS_THRESHOLDS.veteran_min_age_days;
const DEFAULT_MIN_VETERANS_BEFORE_GROWTH_SUPPLEMENT = BUSINESS_THRESHOLDS.min_veterans_before_growth_supplement;

/**
 * Inspect inline or pre-parsed Keepa evidence on a peer listing row to enforce
 * dated 90-calendar-day steadiness (rejecting undated trailing slices and <90d spans
 * from entering mature_regular_band even when paired with AI labels or stale steady flags).
 */
function inspectRowKeepaEvidence(raw, asOfDate) {
  const minWindowDays = BUSINESS_THRESHOLDS.newcomer_max_age_days;
  const hasRawSeries = Boolean(
    raw?.keepa_trend?.series ||
    raw?.keepa?.series ||
    (raw?.series && typeof raw.series === 'object' && !Array.isArray(raw.series)),
  );
  let parsed = null;
  if (hasRawSeries) {
    const payload = raw?.keepa_trend
      ? { asin: raw.asin, keepa_trend: raw.keepa_trend }
      : (raw?.keepa?.series
        ? { asin: raw.asin, keepa: raw.keepa }
        : { asin: raw.asin, ...(Array.isArray(raw?.ts) ? { ts: raw.ts } : {}), series: raw.series });
    const res = parseSellerSpriteKeepaPayload(payload, { as_of_date: asOfDate });
    if (res?.ok) parsed = res;
  }

  const rawAsin = typeof raw?.asin === 'string' && raw.asin.trim() ? raw.asin.trim().toUpperCase() : null;
  const candidateFacts = parsed ??
    (raw?.keepa_peer_facts && typeof raw.keepa_peer_facts === 'object' ? raw.keepa_peer_facts : null) ??
    (raw?.keepa && typeof raw.keepa === 'object' && (typeof raw.keepa.has_timestamps === 'boolean' || raw.keepa.shape || raw.keepa.window_90d) ? raw.keepa : null);
  const candidateFactsAsin = typeof candidateFacts?.asin === 'string' && candidateFacts.asin.trim()
    ? candidateFacts.asin.trim().toUpperCase()
    : null;
  const keepaAsinMismatch = Boolean(!parsed && rawAsin && candidateFactsAsin && rawAsin !== candidateFactsAsin);
  const facts = keepaAsinMismatch ? null : candidateFacts;

  const explicitHasTimestamps = typeof facts?.has_timestamps === 'boolean'
    ? facts.has_timestamps
    : (typeof raw?.keepa_has_timestamps === 'boolean'
      ? raw.keepa_has_timestamps
      : (typeof raw?.has_timestamps === 'boolean'
        ? raw.has_timestamps
        : (facts?.shape === 'undated_compact_curve' ? false : null)));

  const isPackageOnly = Boolean(
    raw?.keepa_package_only === true ||
    facts?.status === 'package_snapshot_only',
  );
  const hasUndatedOnlyMedian = Boolean(
    finite(raw?.undated_sample_median_usd) &&
    explicitHasTimestamps !== true &&
    !facts?.window_90d,
  );
  const w90 = facts?.window_90d && typeof facts.window_90d === 'object' ? facts.window_90d : null;
  const w90Min = finite(w90?.observed_price_min_usd) ? w90.observed_price_min_usd : (finite(w90?.low_usd) ? w90.low_usd : null);
  const w90Max = finite(w90?.observed_price_max_usd) ? w90.observed_price_max_usd : (finite(w90?.high_usd) ? w90.high_usd : null);
  const w90Start = typeof w90?.observed_date_start === 'string' ? w90.observed_date_start.trim().slice(0, 10) : (typeof w90?.from === 'string' ? w90.from.trim().slice(0, 10) : null);
  const w90End = typeof w90?.observed_date_end === 'string' ? w90.observed_date_end.trim().slice(0, 10) : (typeof w90?.through === 'string' ? w90.through.trim().slice(0, 10) : null);
  const hasValidWindowDates = Boolean(w90 && validIsoDate(w90Start) && validIsoDate(w90End) && w90Start <= w90End);
  const factsMissingWindowDates = Boolean(
    !isPackageOnly &&
    facts &&
    explicitHasTimestamps === true &&
    !hasValidWindowDates &&
    facts.window_90d !== null,
  );
  const isUndatedKeepa = Boolean(
    !isPackageOnly && (
      explicitHasTimestamps === false ||
      hasUndatedOnlyMedian ||
      factsMissingWindowDates
    ),
  );

  const dateDerivedSpanDays = hasValidWindowDates ? calendarDaysBetweenIso(w90Start, w90End) + 1 : null;
  const reportedSpanDays = finite(w90?.calendar_span_days) ? w90.calendar_span_days : null;
  const rawSpanDays = dateDerivedSpanDays !== null
    ? (reportedSpanDays !== null ? Math.min(dateDerivedSpanDays, reportedSpanDays) : dateDerivedSpanDays)
    : (facts?.window_90d === null && explicitHasTimestamps === true ? 0 : null);
  const cutoffIso = utcObservationDay(asOfDate);
  let effectiveSpanDays = rawSpanDays;
  if (hasValidWindowDates && cutoffIso) {
    if (w90End > cutoffIso) {
      if (!parsed) effectiveSpanDays = 0;
    } else {
      const gapAfterEnd = calendarDaysBetweenIso(w90End, cutoffIso);
      const maxWindowSpan = Math.max(0, minWindowDays - gapAfterEnd);
      effectiveSpanDays = rawSpanDays !== null ? Math.min(rawSpanDays, maxWindowSpan) : 0;
    }
  }
  const priceObservations = w90?.price_observation_count ?? w90?.sampled_days;
  const meetsObservationCount = Number.isInteger(priceObservations) && priceObservations >= 2;
  const isSub90dKeepa = Boolean(
    !isPackageOnly &&
    !isUndatedKeepa &&
    explicitHasTimestamps === true && (
      (effectiveSpanDays !== null && effectiveSpanDays < minWindowDays) ||
      (hasValidWindowDates && !meetsObservationCount)
    ),
  );
  const datedEvidenceBlocked = isPackageOnly || isUndatedKeepa || isSub90dKeepa;

  const hasDated90dWindow = Boolean(
    !datedEvidenceBlocked &&
    !keepaAsinMismatch &&
    explicitHasTimestamps === true &&
    hasValidWindowDates &&
    effectiveSpanDays !== null &&
    effectiveSpanDays >= minWindowDays &&
    meetsObservationCount,
  );
  const parsedSteady = Boolean(
    hasDated90dWindow &&
    facts?.keepa_90d_steady === true,
  );
  const parsedUnsteady = Boolean(
    !datedEvidenceBlocked &&
    !keepaAsinMismatch &&
    facts &&
    facts.keepa_90d_steady === false,
  );
  const datedKeepaMedianUsd = (
    hasDated90dWindow &&
    finite(facts?.keepa_90d_median_usd) &&
    facts.keepa_90d_median_usd > 0
  ) ? facts.keepa_90d_median_usd : null;
  const datedWindowMedianUsd = (
    hasDated90dWindow &&
    // Older receipts may omit the regular median. An explicit null excludes it,
    // for example when the listing carried a heavy coupon throughout the window.
    facts?.keepa_90d_median_usd !== null &&
    finite(facts?.window_90d?.median_usd) &&
    facts.window_90d.median_usd > 0
  ) ? facts.window_90d.median_usd : null;
  const keepaPriceDelta = (
    !datedEvidenceBlocked &&
    !keepaAsinMismatch &&
    explicitHasTimestamps === true &&
    hasValidWindowDates &&
    w90Min !== null &&
    w90Max !== null
  )
    ? {
      observed_price_min_usd: w90Min,
      observed_price_max_usd: w90Max,
      observed_date_start: w90Start,
      observed_date_end: w90End,
      delta_usd: finite(w90?.delta_usd) ? w90.delta_usd : round(w90Max - w90Min, 2),
      ...(finite(w90?.first_price_usd) ? { first_price_usd: w90.first_price_usd } : {}),
      ...(finite(w90?.latest_price_usd) ? { latest_price_usd: w90.latest_price_usd } : {}),
      ...(finite(w90?.signed_change_usd) ? { signed_change_usd: w90.signed_change_usd } : {}),
      ...(Array.isArray(w90?.transitions) ? { transitions: w90.transitions } : {}),
    }
    : null;
  const datedKeepaPeerFacts = parsedSteady && facts
    ? {
      asin: rawAsin ?? candidateFactsAsin ?? null,
      has_timestamps: true,
      keepa_90d_steady: true,
      keepa_90d_median_usd: datedKeepaMedianUsd ?? datedWindowMedianUsd,
      window_90d: w90 ? { ...w90 } : null,
    }
    : null;

  return {
    facts,
    hasKeepaPayload: Boolean(hasRawSeries || candidateFacts || explicitHasTimestamps !== null || isPackageOnly || hasUndatedOnlyMedian),
    keepaAsinMismatch,
    isUndatedKeepa,
    isSub90dKeepa,
    datedEvidenceBlocked,
    hasDated90dWindow,
    parsedSteady,
    parsedUnsteady,
    keepaPriceDelta,
    datedKeepaPeerFacts,
    datedKeepaMedianUsd: datedKeepaMedianUsd ?? datedWindowMedianUsd,
    undatedSampleMedianUsd: finite(facts?.undated_sample_median_usd)
      ? facts.undated_sample_median_usd
      : (finite(raw?.undated_sample_median_usd) ? raw.undated_sample_median_usd : null),
  };
}

/**
 * Qualitative/structured flag check for veteran clearance / price-war volatility ("老品清仓／恶战波动").
 * Strictly driven by verified AI qualitative observation buckets (`MarketObservationJudge`) or explicit
 * trajectory labels — zero unapproved hardcoded day/ratio cutoffs.
 */
export function detectKeepaVeteranClearanceOrWar(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (
    raw.keepa_sustained_drop === true ||
    raw.terminal_price_crash === true ||
    raw.sustained_drop_or_clearance_watch === true ||
    raw.keepa?.sustained_drop_or_clearance_watch === true ||
    raw.keepa_clearance === true ||
    raw.keepa_price_war === true ||
    raw.keepa_90d_unstable === true ||
    raw.veteran_clearance_or_war_watch === true ||
    raw.ai_qualitative_bucket === 'veteran_clearance_or_war'
  ) {
    return true;
  }
  const traj = String(raw.keepa_trajectory ?? raw.keepa_90d_stability ?? '').trim().toLowerCase();
  if (['sustained_drop', 'clearance', 'clearance_volatility', 'clearance_or_war', 'price_war', 'volatile'].includes(traj)) {
    return true;
  }
  return false;
}

export function resolveHolidayPromoReference(raw, netPrice, {
  as_of_date = new Date().toISOString().slice(0, 10),
  spiral_max_age_days = DEFAULT_NEWCOMER_MAX_AGE_DAYS,
  heavy_coupon_threshold = DEFAULT_HEAVY_COUPON_THRESHOLD,
  profile_revision = 59,
} = {}) {
  assertActiveRevision59(profile_revision, 'resolveHolidayPromoReference');
  const age = resolveAgeDays(raw, as_of_date);
  if (age === null || age < spiral_max_age_days + 1 || !finite(netPrice) || netPrice <= 0) return null;
  if (detectKeepaVeteranClearanceOrWar(raw)) return null;
  if (
    raw?.ai_qualitative_bucket === 'temporary_event_promo' ||
    raw?.ai_qualitative_bucket === 'temporary_promo' ||
    raw?.temporary_event_promo === true ||
    raw?.temporary_promo === true
  ) {
    return historicalPrices(raw)[0] ?? null;
  }
  const priceRes = resolveListingNetPrice(raw);
  const terms = listingDiscountTerms(raw);
  const isRoutineSmallCoupon = (terms.ongoing_coupon_usd || terms.ongoing_coupon_pct) &&
    priceRes.valid &&
    priceRes.discount_fraction > 0 &&
    priceRes.discount_fraction < heavy_coupon_threshold;
  const net = toBigRat(netPrice);
  const listRat = priceRes.valid && finite(priceRes.list_price_usd) && priceRes.list_price_usd > 0
    ? toBigRat(priceRes.list_price_usd)
    : null;
  const promoKeepRatioPct = BigInt(Math.round((1 - heavy_coupon_threshold) * 100));
  for (const reference of historicalPrices(raw)) {
    const regular = toBigRat(reference.price_usd);
    if (isRoutineSmallCoupon && listRat && listRat.n * regular.d * 100n > regular.n * listRat.d * promoKeepRatioPct) {
      continue;
    }
    if (net.n * regular.d * 100n <= regular.n * net.d * promoKeepRatioPct) {
      return reference;
    }
  }
  return null;
}

export function resolveFulfillment(raw) {
  const f = String(raw?.fulfillment_channel ?? raw?.fulfillment ?? raw?.fulfillment_type ?? '').trim().toUpperCase();
  if (!f) return 'UNKNOWN';
  if (f === 'AFN' || f === 'FBA') return 'FBA';
  if (f === 'MFN' || f === 'FBM') return 'FBM';
  if (f === 'AMZ' || f === 'AMAZON' || f === '1P') return 'AMZ';
  return f;
}

function resolveSizeTier(raw) {
  if (typeof raw?.size_tier === 'string' && raw.size_tier.trim()) {
    return raw.size_tier.trim().toLowerCase().replace(/\s+/g, '_');
  }
  if (raw?.pkg && typeof raw.pkg === 'object') {
    const cls = classifySizeTier2027(raw.pkg);
    if (cls.size_tier) return cls.size_tier;
  }
  return null;
}

function resolveMonthlyUnits(raw) {
  for (const key of ['monthly_units', 'monthlySales', 'parent_units', 'units_30d', 'units', 'sales']) {
    if (finite(raw?.[key]) && raw[key] >= 0) return raw[key];
  }
  return null;
}

function resolveParentAsinKey(raw) {
  const p = raw?.parent_asin ?? raw?.parentAsin ?? raw?.parent ?? null;
  if (typeof p === 'string' && p.trim()) return p.trim().toUpperCase();
  return null;
}

function estimatedMixedParentWeight(row, reportedVariants) {
  return Math.max(1, Math.round((row.monthly_units ?? 0) / Math.max(2, reportedVariants ?? 2)));
}

/**
 * Deterministic sales-weighted quantile over distinct net_price_usd levels.
 * Aggregates quantile_weight_units (or monthly_units on pure comparable parents) across tied net prices first
 * and uses first-passage empirical quantile (never inventing untraded midpoint prices).
 */
export function weightedQuantile(rows, q) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const sorted = [...rows].sort((a, b) => a.net_price_usd - b.net_price_usd || String(a.asin || '').localeCompare(String(b.asin || '')));
  const grouped = [];
  for (const r of sorted) {
    const rawWeight = r.quantile_weight_units !== undefined ? r.quantile_weight_units : r.monthly_units;
    const w = finite(rawWeight) && rawWeight > 0 ? rawWeight : 1;
    const last = grouped[grouped.length - 1];
    if (last && Math.abs(last.net_price_usd - r.net_price_usd) <= 1e-9) {
      last.weight += w;
    } else {
      grouped.push({ net_price_usd: r.net_price_usd, weight: w });
    }
  }
  if (grouped.length === 1) return grouped[0].net_price_usd;
  const totalWeight = grouped.reduce((s, g) => s + g.weight, 0);
  const target = q * totalWeight;
  let cum = 0;
  for (let i = 0; i < grouped.length; i++) {
    cum += grouped[i].weight;
    if (cum >= target - 1e-9) {
      return grouped[i].net_price_usd;
    }
  }
  return grouped[grouped.length - 1].net_price_usd;
}

function computeImpliedMarginSpreadPp(p25, p75, options) {
  if (!finite(p25) || !finite(p75) || p25 <= 0 || p75 <= 0) return null;
  if (typeof options.margin_estimator === 'function') {
    const m25 = options.margin_estimator(p25);
    const m75 = options.margin_estimator(p75);
    if (finite(m25) && finite(m75)) return round((m75 - m25) * 100, 2);
  }
  if (options.gate1a_base_params && finite(options.reference_landed_domestic_usd) && options.reference_landed_domestic_usd >= 0) {
    const est25 = estimateGate1A2027({ ...options.gate1a_base_params, price_usd: p25 });
    const est75 = estimateGate1A2027({ ...options.gate1a_base_params, price_usd: p75 });
    if (est25.status === 'verified' && est75.status === 'verified') {
      const m25 = (est25.net_revenue_usd - (est25.non_domestic_cost_a_usd + options.reference_landed_domestic_usd)) / est25.net_revenue_usd;
      const m75 = (est75.net_revenue_usd - (est75.non_domestic_cost_a_usd + options.reference_landed_domestic_usd)) / est75.net_revenue_usd;
      return round((m75 - m25) * 100, 2);
    }
  }
  return null;
}

export function pricingReferencePeer(pool, preferredAsin, median) {
  return pool.find(peer => peer.asin === preferredAsin) ?? pool.toSorted((a, b) =>
    Math.abs(a.net_price_usd - median) - Math.abs(b.net_price_usd - median) ||
    a.net_price_usd - b.net_price_usd || a.asin.localeCompare(b.asin))[0];
}

export function referencePriceEvidence(asin, value, prices, evidence, { flexible, priceOnly }) {
  return { target_variant_asin: asin, unit: 'USD', value,
    supported_price_range: [Math.min(...prices), Math.max(...prices)],
    matched_spec: true, fulfillment_channel: 'FBA', sales_history_supported: true, evidence,
    ...(flexible ? { flexible_comparable_pricing: true, label_zh: '微升级款·参考同功能款定价' } : {}),
    ...(priceOnly ? { price_reference_only: true } : {}),
  };
}

export function describePricingPool(mainstreamPool, options = {}, allUnder90dBlueOcean = false, topAmberBannerZh = null) {
  const { max_width_ratio = BUSINESS_THRESHOLDS.advisory_band_spread_ratio,
    minimum_price_floor_usd = BUSINESS_THRESHOLDS.minimum_reference_price_usd } = options;
  const prices = mainstreamPool.map(r => r.net_price_usd);
  const p25 = weightedQuantile(mainstreamPool, 0.25);
  const p50 = weightedQuantile(mainstreamPool, 0.50);
  const p75 = weightedQuantile(mainstreamPool, 0.75);
  const minPrice = prices.length ? Math.min(...prices) : null;
  const maxPrice = prices.length ? Math.max(...prices) : null;
  const widthRatio = p25 !== null && p25 > 0 && p75 !== null ? round(p75 / p25, 4) : null;
  const impliedMarginSpreadPp = computeImpliedMarginSpreadPp(p25, p75, options);

  const parentAnchorKeyOf = row => row.parent_asin ?? row.asin;
  const sellerOrMoldAnchorKeyOf = row => {
    if (typeof row?.seller_id === 'string' && row.seller_id.trim()) {
      return `seller:${row.seller_id.trim().toUpperCase()}`;
    }
    const normBrand = typeof row?.brand === 'string' ? row.brand.trim().toLowerCase().replace(/\s+/g, ' ') : '';
    if (normBrand && !['generic', 'unbranded', 'unknown', 'n/a', 'none', '-'].includes(normBrand)) {
      return `brand:${normBrand}`;
    }
    if (typeof row?.visual_mold_cluster_id === 'string' && row.visual_mold_cluster_id.trim()) {
      return `mold:${row.visual_mold_cluster_id.trim()}`;
    }
    return parentAnchorKeyOf(row);
  };
  const distinctParentAnchors = [...new Set(mainstreamPool.map(parentAnchorKeyOf))].sort();
  const distinctSellerOrMoldAnchors = [...new Set(mainstreamPool.map(sellerOrMoldAnchorKeyOf))].sort();
  const singleParentAnchorWarning = mainstreamPool.length > 0 && distinctParentAnchors.length === 1;
  const singleSellerOrMoldAnchorWarning = mainstreamPool.length > 0 && distinctSellerOrMoldAnchors.length === 1;
  const singleSellerOrMoldAnchorNoteZh = singleSellerOrMoldAnchorWarning && !singleParentAnchorWarning
    ? `跨父体同卖家／同公模锚点提醒（非阻断）：主价位带虽含 ${distinctParentAnchors.length} 个父体 ASIN，但归属同一独立卖家／品牌或公模簇（${distinctSellerOrMoldAnchors[0]}），谨防单卖家多链接克隆假象。`
    : null;
  const singleParentAnchorNoteZh = singleParentAnchorWarning
    ? `单父体锚点提醒（非阻断）：当前主价位带仅由 1 个父体 ASIN（${distinctParentAnchors[0]}）支撑，定价空间与代表性请人工核实。`
    : null;
  const upperBandRows = p75 !== null
    ? mainstreamPool.filter(r => r.net_price_usd >= p75 - 1e-9).sort((a, b) => a.asin.localeCompare(b.asin))
    : [];
  const upperBandAnchorKeys = [...new Set(upperBandRows.map(parentAnchorKeyOf))].sort();
  const highPriceSingleParentAnchorWarning = Boolean(
    singleParentAnchorWarning ||
    (distinctParentAnchors.length >= 2 &&
      upperBandAnchorKeys.length === 1 &&
      minPrice !== null &&
      maxPrice !== null &&
      maxPrice > minPrice),
  );
  const highAnchorKey = highPriceSingleParentAnchorWarning
    ? (singleParentAnchorWarning ? distinctParentAnchors[0] : upperBandAnchorKeys[0])
    : null;
  const highAnchorRepRow = highAnchorKey
    ? (upperBandRows.find(r => parentAnchorKeyOf(r) === highAnchorKey) ?? mainstreamPool[0])
    : null;
  const remainingNonHighRows = highAnchorKey
    ? mainstreamPool.filter(r => parentAnchorKeyOf(r) !== highAnchorKey)
    : [];
  const remainingMaxPriceUsd = remainingNonHighRows.length > 0
    ? Math.max(...remainingNonHighRows.map(r => r.net_price_usd))
    : null;
  const highPriceSingleParentAnchor = highPriceSingleParentAnchorWarning && highAnchorKey && highAnchorRepRow
    ? {
      parent_asin: highAnchorKey,
      asin: highAnchorRepRow.asin,
      max_price_usd: maxPrice,
      remaining_max_price_usd: remainingMaxPriceUsd,
      advisory_only: true,
      note_zh: remainingMaxPriceUsd !== null
        ? `高价单父体锚点提醒（非阻断）：P75及以上高价段（最高 $${maxPrice}）仅由单一父体 ASIN（${highAnchorKey}）支撑，剔除该父体后其余同款最高价为 $${remainingMaxPriceUsd}。`
        : singleParentAnchorNoteZh,
    }
    : null;

  const anchorWarnings = {
    distinct_parent_anchor_count: distinctParentAnchors.length,
    distinct_seller_or_mold_anchor_count: distinctSellerOrMoldAnchors.length,
    single_parent_anchor_warning: singleParentAnchorWarning,
    single_seller_or_mold_anchor_warning: singleSellerOrMoldAnchorWarning,
    ...(singleParentAnchorWarning ? {
      single_parent_anchor_asins: distinctParentAnchors,
      single_parent_anchor_note_zh: singleParentAnchorNoteZh,
    } : {}),
    ...(singleSellerOrMoldAnchorNoteZh ? {
      single_seller_or_mold_anchor_note_zh: singleSellerOrMoldAnchorNoteZh,
    } : {}),
    high_price_single_parent_anchor_warning: highPriceSingleParentAnchorWarning,
    ...(highPriceSingleParentAnchor ? { high_price_single_parent_anchor: highPriceSingleParentAnchor } : {}),
  };
  const observedPrices = {
    p25_usd: p25,
    p50_usd: p50,
    p75_usd: p75,
    min_usd: minPrice,
    max_usd: maxPrice,
  };
  // Revision 59 keeps ONLY non-blocking advisory lights (<10/mo zombie, >=20% coupon, >1.35x spread, single-parent anchor).
  const alarmReasons = [];
  if (widthRatio !== null && widthRatio > max_width_ratio) {
    alarmReasons.push(`P75/P25 价差比 (${widthRatio}x) > ${max_width_ratio}x（纯提醒参考灯，建议核对是否混入不同规格/套装，不直接拦路）。`);
  }
  if (allUnder90dBlueOcean) {
    alarmReasons.push(topAmberBannerZh);
  } else if (mainstreamPool.length < 2) {
    alarmReasons.push(`主价位带当前仅 ${mainstreamPool.length} 款可比链接（带提醒放行，不硬拦 Gate 1A）。`);
  }
  if (singleParentAnchorWarning) {
    alarmReasons.push(singleParentAnchorNoteZh);
  } else if (singleSellerOrMoldAnchorNoteZh) {
    alarmReasons.push(singleSellerOrMoldAnchorNoteZh);
  } else if (highPriceSingleParentAnchorWarning && highPriceSingleParentAnchor) {
    alarmReasons.push(highPriceSingleParentAnchor.note_zh);
  }

  const widthAlarm = widthRatio !== null && widthRatio > max_width_ratio;
  const band = {
    ...observedPrices,
    width_ratio: widthRatio,
    implied_margin_spread_pp: impliedMarginSpreadPp,
    below_floor_warning: p75 !== null && p75 < minimum_price_floor_usd,
  };

  return { band, observedPrices, anchorWarnings,
    guardrail: {
      max_width_ratio,
      width_alarm: widthAlarm,
      requires_visual_clustering: false,
      advisory_only: true,
      never_triggers_elimination: true,
      low_peer_count: mainstreamPool.length < 2,
      low_peer_blocks_gate1a: false,
      ...anchorWarnings,
      reasons: alarmReasons,
    },
  };
}

/**
 * Stage-1 mainstream price-band denoising + 3-tier listing age priority (r59):
 *  - Excludes FBM, <10/mo low-sales zombies, CPSC <=12y children's products, and optional size-tier mismatches.
 *  - Deduplicates sibling color/variant ASINs sharing the same `parent_asin` before P25-P75 weighting (`r59`).
 *  - Three-tier listing age priority (`r59`):
 *      1. `<= 90` days = Newcomer ("新品起盘参考价") -> serves Q31 newcomer performance, never drags primary margin;
 *      2. `>= 365` days = Mature Veteran -> 1st-priority primary price band (`mature_regular_band`);
 *      3. `91–364` days = Growth Stage -> automatically supplements primary band ONLY when `>= 365d` veterans < 2;
 *      4. Ultra-new `< 90d` (`<= 90d`) Blue Ocean -> never errors/blocks; computes a reference band from regular prices
 *         excluding >=20% heavy coupons and attaches top amber banner `"全员 90 天内新品蓝海，暂无一年期老品稳态价"`.
 *  - Every peer moved out of the primary band is preserved in `observed_out_of_band_peers[]` with original price & Chinese reason.
 *  - Advisory non-blocking reference indicators ONLY: `<10/mo` zombie, `>=20%` heavy coupon, `>1.35x` spread (`max_margin_spread_pp` retired in `r59`).
 */
export function analyzeMainstreamPriceBand(listings, options = {}) {
  if (!Array.isArray(listings)) throw new TypeError('listings must be an array.');
  const {
    profile_revision = 59,
    observation_date = null,
    as_of_date = observation_date ?? new Date().toISOString().slice(0, 10),
    min_monthly_units = BUSINESS_THRESHOLDS.zombie_min_monthly_sales,
    veteran_min_age_days = DEFAULT_VETERAN_MATURE_MIN_AGE_DAYS,
    isolate_heavy_coupon_outliers = true,
    include_amz_1p = true,
    target_size_tier = null,
    target_pkg = null,
    gate0_config = {},
    market_observation_result = null,
  } = options;
  assertActiveRevision59(profile_revision, 'analyzeMainstreamPriceBand');
  if (options.veteran_min_age_days !== undefined) {
    const parsedVetMin = Number(options.veteran_min_age_days);
    if (!Number.isFinite(parsedVetMin) || parsedVetMin < DEFAULT_VETERAN_MATURE_MIN_AGE_DAYS) {
      throw new RangeError(
        `analyzeMainstreamPriceBand: veteran_min_age_days (${options.veteran_min_age_days}) cannot be lowered below immutable BUSINESS_THRESHOLDS.veteran_min_age_days (${DEFAULT_VETERAN_MATURE_MIN_AGE_DAYS}).`,
      );
    }
  }
  const effectiveVeteranMinAgeDays = options.veteran_min_age_days !== undefined
    ? Number(options.veteran_min_age_days)
    : veteran_min_age_days;
  const hasAnyKnownAge = Array.isArray(listings) && listings.some(r => r && resolveAgeDays(r, as_of_date) !== null);
  const strict_mature_only = options.strict_mature_only !== undefined
    ? Boolean(options.strict_mature_only)
    : Boolean(hasAnyKnownAge);
  const spiral_max_age_days = options.spiral_max_age_days ?? DEFAULT_NEWCOMER_MAX_AGE_DAYS;
  const heavy_coupon_threshold = options.heavy_coupon_threshold ?? DEFAULT_HEAVY_COUPON_THRESHOLD;

  const marketJudgeByAsin = new Map();
  if (market_observation_result && Array.isArray(market_observation_result.peer_observations)) {
    for (const obs of market_observation_result.peer_observations) {
      const k = typeof obs?.asin === 'string' && obs.asin.trim() ? obs.asin.trim().toUpperCase() : null;
      if (k && obs?.qualitative_judgment && typeof obs.qualitative_judgment === 'object') {
        marketJudgeByAsin.set(k, obs.qualitative_judgment);
      }
    }
  }
  const temporaryPromo = bucket => bucket === 'temporary_promo' || bucket === 'temporary_event_promo';
  const primaryBucket = peer => !peer.ai_qualitative_bucket ||
    ['primary_comparable', 'review_anomaly_watch'].includes(peer.ai_qualitative_bucket) ||
    (temporaryPromo(peer.ai_qualitative_bucket) && peer.keepa_dated_90d_verified);

  let resolvedTargetTier = typeof target_size_tier === 'string' && target_size_tier.trim()
    ? target_size_tier.trim().toLowerCase().replace(/\s+/g, '_')
    : null;
  if (!resolvedTargetTier && target_pkg && typeof target_pkg === 'object') {
    const cls = classifySizeTier2027(target_pkg);
    if (cls.size_tier) resolvedTargetTier = cls.size_tier;
  }

  // Step 1: Deterministic permutation-invariant deduplication by ASIN
  const byAsin = new Map();
  const duplicateAsins = [];
  for (let i = 0; i < listings.length; i++) {
    const raw = listings[i];
    const asin = typeof raw?.asin === 'string' && raw.asin.trim() ? raw.asin.trim().toUpperCase() : `ROW-${i + 1}`;
    const entry = {
      raw,
      asin,
      obs: isoDate(raw?.observed_at) ? raw.observed_at.slice(0, 10) : '',
      units: resolveMonthlyUnits(raw) ?? -1,
      price: resolveListingNetPrice(raw).net_price_usd ?? Infinity,
      sig: JSON.stringify(raw ?? {}),
    };
    const prev = byAsin.get(asin);
    if (!prev) {
      byAsin.set(asin, entry);
    } else {
      duplicateAsins.push(asin);
      const cmp = (entry.obs > prev.obs ? -1 : entry.obs < prev.obs ? 1 : 0) ||
        (entry.units > prev.units ? -1 : entry.units < prev.units ? 1 : 0) ||
        (entry.price < prev.price ? -1 : entry.price > prev.price ? 1 : 0) ||
        (entry.sig < prev.sig ? -1 : entry.sig > prev.sig ? 1 : 0);
      if (cmp < 0) byAsin.set(asin, entry);
    }
  }
  const asinDeduped = [...byAsin.values()]
    .sort((a, b) => a.asin.localeCompare(b.asin))
    .map(({ raw, asin }) => ({ raw, asin }));

  const deduplicatedParentSiblings = [];
  const observedOutOfBandPeers = [];
  const excluded = [];
  const excludedOlderMatchedPeers = [];
  const preParentDedupCandidates = [];
  const historicalPeers = [];
  const amazon1pOffers = [];
  const requireDatedKeepa = options.require_keepa_steady_evidence === true;
  const peerGate0Config = {
    ...gate0_config,
    profile_revision: gate0_config.profile_revision ?? profile_revision,
    avoid_red_ocean: gate0_config.avoid_red_ocean ?? { apparel: false, consumer_electronics_3c: false, red_ocean_furniture: false, fda_ingestible_topical: false },
  };
  const isMatchedCategoryAndSizeTier = (rawRow) => {
    const g0 = evaluateGate0CategoryBoundary(rawRow, peerGate0Config);
    if (!g0.passed && g0.verdict === 'excluded_childrens_product') return false;
    const st = resolveSizeTier(rawRow);
    return !resolvedTargetTier || !st || st === resolvedTargetTier;
  };

  // Pre-track reported variation counts and mixed/decoy sibling presence per parent_asin across ALL input listings
  const reportedVariationsByParent = new Map();
  const parentsWithExcludedSibling = new Set();
  const targetSubFormId = typeof options.target_sub_form_id === 'string' && options.target_sub_form_id.trim()
    ? options.target_sub_form_id.trim()
    : null;
  for (const { raw } of asinDeduped) {
    const pKey = resolveParentAsinKey(raw);
    if (!pKey) continue;
    if (raw?.parent_sales_pool_mixed_or_unexpanded === true) parentsWithExcludedSibling.add(pKey);
    const repVars = reportedVariationCount(raw);
    if (repVars !== null) {
      reportedVariationsByParent.set(pKey, Math.max(reportedVariationsByParent.get(pKey) ?? 0, repVars));
    }
  }

  // Step 2: Filter spec mismatch / FBM / zombies / CPSC children / size tier FIRST so an ineligible sibling
  // (e.g. FBM or bare accessory part) never evicts a valid FBA complete-kit sibling under the same parent_asin!
  for (const { raw, asin } of asinDeduped) {
    const parentAsinKey = resolveParentAsinKey(raw);
    const ageDays = resolveAgeDays(raw, as_of_date);
    const fulfillment = resolveFulfillment(raw);
    const judgeEntry = marketJudgeByAsin.get(asin) ??
      (raw?.qualitative_judgment && typeof raw.qualitative_judgment === 'object' ? raw.qualitative_judgment : null);
    const rawAiBucket = typeof judgeEntry?.bucket === 'string' && judgeEntry.bucket.trim()
      ? judgeEntry.bucket.trim()
      : (typeof raw?.ai_qualitative_bucket === 'string' && raw.ai_qualitative_bucket.trim() ? raw.ai_qualitative_bucket.trim() : null);
    const rawAiReasonZh = typeof judgeEntry?.reason_zh === 'string' && judgeEntry.reason_zh.trim()
      ? judgeEntry.reason_zh.trim()
      : (typeof raw?.ai_reason_zh === 'string' && raw.ai_reason_zh.trim() ? raw.ai_reason_zh.trim() : null);
    const rawVariantRole = typeof (judgeEntry?.variant_role ?? raw?.variant_role) === 'string' &&
      VALID_VARIANT_ROLES.includes((judgeEntry?.variant_role ?? raw?.variant_role).trim())
      ? (judgeEntry?.variant_role ?? raw?.variant_role).trim()
      : null;
    const rawSubFormId = typeof (judgeEntry?.sub_form_id ?? raw?.sub_form_id) === 'string' &&
      (judgeEntry?.sub_form_id ?? raw?.sub_form_id).trim()
      ? (judgeEntry?.sub_form_id ?? raw?.sub_form_id).trim()
      : null;
    const rawVisualMoldClusterId = typeof (judgeEntry?.visual_mold_cluster_id ?? raw?.visual_mold_cluster_id) === 'string' &&
      (judgeEntry?.visual_mold_cluster_id ?? raw?.visual_mold_cluster_id).trim()
      ? (judgeEntry?.visual_mold_cluster_id ?? raw?.visual_mold_cluster_id).trim()
      : null;
    const priceReferenceOnly = raw?.price_reference_only === true;
    const isSubFormMismatch = Boolean(!priceReferenceOnly && targetSubFormId && rawSubFormId && rawSubFormId !== targetSubFormId);
    const nonComparableVariant = NON_COMPARABLE_VARIANT_ROLES.includes(rawVariantRole) &&
      !(priceReferenceOnly && rawVariantRole === 'size_or_bundle_variant');
    const isExplicitSpecMismatch = (
      raw?.spec_matched === false ||
      raw?.matched_spec === false ||
      raw?.is_bare_part === true ||
      raw?.is_accessory_only === true ||
      nonComparableVariant ||
      isSubFormMismatch ||
      rawAiBucket === 'spec_mismatch_or_accessory' ||
      rawAiBucket === 'bare_part_or_different_spec' ||
      rawAiBucket === 'multi_pack_or_bundle_variant'
    );
    if (isExplicitSpecMismatch && parentAsinKey) {
      parentsWithExcludedSibling.add(parentAsinKey);
    }
    const priceRes = resolveListingNetPrice(raw);
    if (!priceRes.valid) {
      excluded.push({ asin, reason_code: 'invalid_price', reason: 'Missing or non-positive price.' });
      const isFbaMatchedFulfillment = fulfillment === 'FBA' || (include_amz_1p && fulfillment === 'AMZ');
      if (!isExplicitSpecMismatch && isFbaMatchedFulfillment && ageDays !== null && ageDays > spiral_max_age_days && isMatchedCategoryAndSizeTier(raw)) {
        const missingPriceReasonZh = '同款老品价格缺失或非正数（未纳入分位数计算，但确认存在 >90 天同款老品）';
        excludedOlderMatchedPeers.push({
          asin,
          title: raw?.title ?? null,
          age_days: ageDays,
          monthly_units: resolveMonthlyUnits(raw),
          net_price_usd: null,
          reason_code: 'excluded_invalid_price',
          reason_zh: missingPriceReasonZh,
        });
        observedOutOfBandPeers.push({
          asin,
          title: raw?.title ?? null,
          original_price_usd: null,
          net_price_usd: null,
          age_days: ageDays,
          reason_code: 'excluded_invalid_price',
          reason_zh: missingPriceReasonZh,
        });
      }
      continue;
    }
    if (fulfillment === 'AMZ') {
      amazon1pOffers.push({ asin, price_usd: priceRes.net_price_usd, title: raw?.title ?? null });
    }
    const recordPriceExclusion = (reasonCode, reasonZh) => {
      observedOutOfBandPeers.push({
        asin,
        title: raw?.title ?? null,
        original_price_usd: priceRes.list_price_usd,
        net_price_usd: priceRes.net_price_usd,
        age_days: ageDays,
        reason_code: reasonCode,
        reason_zh: reasonZh,
      });
    };
    if (isExplicitSpecMismatch) {
      const reasonZh = rawAiReasonZh ?? '裸件／非齐套配件或规格不匹配，移出同规格主价位带留底';
      excluded.push({
        asin,
        price_usd: priceRes.net_price_usd,
        reason_code: 'excluded_spec_mismatch_or_bare_part',
        reason: 'Excluded bare part / unmatched specification.',
      });
      recordPriceExclusion('excluded_spec_mismatch_or_bare_part', reasonZh);
      continue;
    }

    if (fulfillment === 'FBM' || (fulfillment !== 'FBA' && !(include_amz_1p && fulfillment === 'AMZ'))) {
      const exRow = {
        asin,
        price_usd: priceRes.net_price_usd,
        fulfillment,
        reason_code: fulfillment === 'FBM' ? 'excluded_fbm' : 'excluded_non_fba',
        reason: `Excluded non-FBA fulfillment (${fulfillment}).`,
      };
      excluded.push(exRow);
      recordPriceExclusion(exRow.reason_code, `非 FBA 履约（${fulfillment}），不计入 FBA 主力参考价位带`);
      continue;
    }

    const monthlyUnits = resolveMonthlyUnits(raw);
    if (monthlyUnits !== null && monthlyUnits < min_monthly_units) {
      const exRow = {
        asin,
        price_usd: priceRes.net_price_usd,
        monthly_units: monthlyUnits,
        reason_code: 'excluded_low_sales_zombie',
        reason: `Monthly sales (${monthlyUnits}) below denoising floor (${min_monthly_units}/mo).`,
      };
      excluded.push(exRow);
      const reasonZh = `月销 ${monthlyUnits} < ${min_monthly_units}（低销僵尸链接噪点，仅移出主价位带留底）`;
      recordPriceExclusion('excluded_low_sales_zombie', reasonZh);
      if (ageDays !== null && ageDays > spiral_max_age_days && isMatchedCategoryAndSizeTier(raw)) {
        excludedOlderMatchedPeers.push({
          asin,
          title: raw?.title ?? null,
          age_days: ageDays,
          monthly_units: monthlyUnits,
          net_price_usd: priceRes.net_price_usd,
          reason_code: 'excluded_low_sales_zombie',
          reason_zh: reasonZh,
        });
      }
      continue;
    }

    const gate0 = evaluateGate0CategoryBoundary(raw, peerGate0Config);
    if (!gate0.passed && gate0.verdict === 'excluded_childrens_product') {
      excluded.push({
        asin,
        price_usd: priceRes.net_price_usd,
        reason_code: 'excluded_childrens_product',
        reason: gate0.reasons[0],
      });
      recordPriceExclusion('excluded_childrens_product', '命中美国 CPSC/CPC 法定儿童品（≤12岁）红线排除');
      continue;
    }

    const sizeTier = resolveSizeTier(raw);
    if (resolvedTargetTier && sizeTier && sizeTier !== resolvedTargetTier) {
      excluded.push({
        asin,
        price_usd: priceRes.net_price_usd,
        size_tier: sizeTier,
        target_size_tier: resolvedTargetTier,
        reason_code: 'excluded_size_tier_mismatch',
        reason: `FBA size tier (${sizeTier}) differs from target (${resolvedTargetTier}).`,
      });
      recordPriceExclusion('excluded_size_tier_mismatch', `FBA 尺寸档位（${sizeTier}）与目标档位（${resolvedTargetTier}）不同，单列观察`);
      continue;
    }

    const aiBucket = rawAiBucket;
    const aiReasonZh = rawAiReasonZh;
    const keepaInfo = inspectRowKeepaEvidence(raw, as_of_date);
    const clearance = detectKeepaVeteranClearanceOrWar(raw) || aiBucket === 'veteran_clearance_or_war' ||
      keepaInfo.facts?.sustained_drop_or_clearance_watch === true;
    const hasDatedMedian = !keepaInfo.datedEvidenceBlocked && keepaInfo.hasDated90dWindow && keepaInfo.datedKeepaMedianUsd !== null;
    const decision = marketJudgeByAsin.get(asin);
    const judgeVerified = hasDatedMedian && !clearance &&
      ((decision?.bucket === 'primary_comparable' && decision.include_in_primary_band === true) || temporaryPromo(decision?.bucket));

    const promoRawInput = keepaInfo.datedKeepaMedianUsd !== null && !keepaInfo.datedEvidenceBlocked
      ? { ...raw, keepa_90d_median_usd: keepaInfo.datedKeepaMedianUsd }
      : raw;
    const regularReference = keepaInfo.datedEvidenceBlocked
      ? null
      : resolveHolidayPromoReference(promoRawInput, priceRes.net_price_usd, {
        as_of_date,
        spiral_max_age_days,
        heavy_coupon_threshold,
        profile_revision,
      });
    const hasConfirmedDatedTempPromo = Boolean(
      !keepaInfo.datedEvidenceBlocked &&
      !keepaInfo.parsedUnsteady &&
      regularReference !== null &&
      (
        temporaryPromo(raw?.ai_qualitative_bucket) ||
        temporaryPromo(decision?.bucket) ||
        raw?.temporary_event_promo === true ||
        raw?.temporary_promo === true
      ),
    );
    const explicitKeepaUnsteady = Boolean(
      !keepaInfo.datedEvidenceBlocked && !judgeVerified && (
        keepaInfo.parsedUnsteady ||
        (!hasConfirmedDatedTempPromo && (
          (raw?.keepa_price_steady === false && !keepaInfo.parsedSteady) ||
          (raw?.keepa_90d_steady === false && !keepaInfo.parsedSteady) ||
          (raw?.keepa?.price_steady === false && !keepaInfo.parsedSteady) ||
          (raw?.keepa?.keepa_90d_steady === false && !keepaInfo.parsedSteady)
        ))
      ),
    );
    const datedSteadyKeepaRef = (
      hasDatedMedian && !clearance && !explicitKeepaUnsteady
    )
      ? { price_usd: keepaInfo.datedKeepaMedianUsd, source: 'keepa_90d_median_usd', dated_verified: true }
      : null;
    const steadyKeepaRef = requireDatedKeepa
      ? datedSteadyKeepaRef
      : ((!keepaInfo.datedEvidenceBlocked && (!detectKeepaVeteranClearanceOrWar(raw) && !explicitKeepaUnsteady))
        ? (regularReference ??
          datedSteadyKeepaRef ??
          historicalPrices(raw)[0] ??
          null)
        : null);
    const isAiNewcomerRef = rawAiBucket !== null && ['newcomer_reference', 'newcomer_launch_reference', 'newcomer_le_90d_launch_ref'].includes(rawAiBucket);
    const isNewcomerR59 = (ageDays !== null && ageDays <= spiral_max_age_days) || (ageDays === null && isAiNewcomerRef);
    const isVeteranClearanceOrWar = ageDays !== null && !isNewcomerR59 && clearance;
    const isDated90dVerified = Boolean(
      !keepaInfo.datedEvidenceBlocked &&
      !clearance &&
      !explicitKeepaUnsteady &&
      (keepaInfo.parsedSteady || judgeVerified),
    );
    const hasLegacyUnverifiedSteadyFlag = Boolean(
      !keepaInfo.datedEvidenceBlocked &&
      !isVeteranClearanceOrWar &&
      !explicitKeepaUnsteady &&
      !isDated90dVerified &&
      (
        raw?.keepa_price_steady === true ||
        raw?.keepa_90d_steady === true ||
        raw?.keepa?.price_steady === true ||
        raw?.keepa?.keepa_90d_steady === true ||
        steadyKeepaRef !== null ||
        ['steady', 'stable', 'flat'].includes(
          String(raw?.keepa_trajectory ?? raw?.keepa_90d_stability ?? raw?.keepa?.trajectory ?? raw?.keepa?.stability ?? '')
            .trim()
            .toLowerCase(),
        )
      ),
    );
    const keepaSteadyProvenance = isDated90dVerified
      ? 'dated_90d_keepa'
      : (hasLegacyUnverifiedSteadyFlag ? 'legacy_boolean_unverified' : 'missing');
    const hasExplicitKeepaSteady = requireDatedKeepa
      ? isDated90dVerified
      : (isDated90dVerified || hasLegacyUnverifiedSteadyFlag);
    const seedMergedUnverified = Boolean(
      (raw?.old_reviews_predate_launch === true || raw?.seed_merged_reviews === true) &&
      raw?.current_form_sustained_regular_price_verified !== true,
    );
    const childFloorUnits = verifiedChildFloorUnits(raw);
    preParentDedupCandidates.push({
      raw,
      cand: {
        asin,
        parent_asin: resolveParentAsinKey(raw),
        title: raw?.title ?? null,
        brand: raw?.brand ?? null,
        fulfillment,
        is_amazon_1p: fulfillment === 'AMZ',
        list_price_usd: priceRes.list_price_usd,
        net_price_usd: priceRes.net_price_usd,
        discount_fraction: priceRes.discount_fraction,
        single_coupon_fraction: priceRes.single_coupon_fraction ?? priceRes.discount_fraction,
        ...listingDiscountTerms(raw),
        ...(regularReference ? { regular_price_reference: regularReference } : {}),
        ...(steadyKeepaRef ? { keepa_steady_reference: steadyKeepaRef } : {}),
        ...(!isNewcomerR59 && isDated90dVerified && datedSteadyKeepaRef ? {
          band_offer: resolveRegularBandOffer(datedSteadyKeepaRef.price_usd, keepaInfo.facts, raw, heavy_coupon_threshold),
        } : {}),
        keepa_dated_90d_verified: isDated90dVerified,
        keepa_steady_provenance: keepaSteadyProvenance,
        ...(isDated90dVerified ? { keepa_steady_verified: true } : {}),
        ...(keepaInfo.datedKeepaPeerFacts ? { keepa_peer_facts: keepaInfo.datedKeepaPeerFacts } : {}),
        ...(keepaInfo.keepaPriceDelta ? {
          keepa_price_delta: keepaInfo.keepaPriceDelta,
          observed_price_min_usd: keepaInfo.keepaPriceDelta.observed_price_min_usd,
          observed_price_max_usd: keepaInfo.keepaPriceDelta.observed_price_max_usd,
          observed_date_start: keepaInfo.keepaPriceDelta.observed_date_start,
          observed_date_end: keepaInfo.keepaPriceDelta.observed_date_end,
          delta_usd: keepaInfo.keepaPriceDelta.delta_usd,
        } : {}),
        ...(keepaInfo.isUndatedKeepa ? { keepa_undated_blocked: true } : {}),
        ...(keepaInfo.isSub90dKeepa ? { keepa_window_under_90d_blocked: true } : {}),
        ...(keepaInfo.undatedSampleMedianUsd !== null ? { undated_sample_median_usd: keepaInfo.undatedSampleMedianUsd } : {}),
        ...(isVeteranClearanceOrWar ? { veteran_clearance_or_war_watch: true, watch_label_zh: aiReasonZh ?? '老品清仓／恶战波动' } : {}),
        ...(isNewcomerR59 && clearance ? { newcomer_clearance_or_war_watch: true } : {}),
        ...(aiBucket ? { ai_qualitative_bucket: aiBucket } : {}),
        ...(aiReasonZh ? { ai_reason_zh: aiReasonZh } : {}),
        ...(rawVariantRole ? { variant_role: rawVariantRole } : {}),
        ...(rawSubFormId ? { sub_form_id: rawSubFormId } : {}),
        ...(rawVisualMoldClusterId ? { visual_mold_cluster_id: rawVisualMoldClusterId } : {}),
        ...(raw?.flexible_comparable_pricing === true ? { flexible_comparable_pricing: true } : {}),
        ...(priceReferenceOnly ? { price_reference_only: true } : {}),
        ...(typeof (raw?.seller_id ?? raw?.sellerId) === 'string' && (raw?.seller_id ?? raw?.sellerId).trim()
          ? { seller_id: (raw?.seller_id ?? raw?.sellerId).trim() }
          : {}),
        ...(childFloorUnits !== null ? { verified_child_units: childFloorUnits } : {}),
        ...(explicitKeepaUnsteady ? { keepa_price_unsteady: true } : {}),
        ...(seedMergedUnverified ? { seed_merged_unverified_price: true } : {}),
        monthly_units: monthlyUnits,
        age_days: ageDays,
        size_tier: sizeTier,
        rating: finite(raw?.rating) ? raw.rating : null,
        reviews: finite(raw?.reviews) ? raw.reviews : (finite(raw?.ratings) ? raw.ratings : null),
        image_url: raw?.image_url ?? null,
      },
      isNewcomerR59,
      isVeteranClearanceOrWar,
      hasExplicitKeepaSteady,
      keepaDatedEvidenceBlocked: keepaInfo.datedEvidenceBlocked,
      hasKeepaPayload: keepaInfo.hasKeepaPayload,
      seedMergedUnverified,
      steadyKeepaRef,
    });
  }

  const poolHasKeepaEvidence = Boolean(
    options.require_keepa_steady_evidence === true ||
    market_observation_result !== null ||
    preParentDedupCandidates.some(e =>
      e.hasExplicitKeepaSteady ||
      e.keepaDatedEvidenceBlocked ||
      e.hasKeepaPayload ||
      e.cand.ai_qualitative_bucket !== undefined ||
      e.cand.keepa_price_unsteady === true ||
      e.isVeteranClearanceOrWar === true ||
      e.raw?.keepa_package_only === true ||
      e.raw?.keepa !== undefined ||
      e.raw?.keepa_trend !== undefined ||
      e.raw?.keepa_price_steady !== undefined ||
      e.raw?.keepa_90d_steady !== undefined ||
      e.raw?.keepa_trajectory !== undefined ||
      e.raw?.keepa_90d_stability !== undefined,
    ),
  );

  // Step 3 (r59): Parent-ASIN deduplication over eligible FBA complete-kit candidates
  let keptCandidateEntries;
  {
    const byParent = new Map();
    const standalone = [];
    for (const entry of preParentDedupCandidates) {
      const parentKey = entry.cand.parent_asin;
      if (!parentKey) {
        standalone.push(entry);
        continue;
      }
      if (!byParent.has(parentKey)) byParent.set(parentKey, []);
      byParent.get(parentKey).push(entry);
    }
    const parentWinners = [];
    for (const [parentKey, group] of [...byParent.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (group.length === 1) {
        const single = group[0];
        const repVars = reportedVariationsByParent.get(parentKey) ?? null;
        const isMixedOrUnexpanded = parentsWithExcludedSibling.has(parentKey) || (repVars !== null && repVars > 1);
        if (isMixedOrUnexpanded) {
          single.cand.parent_sales_pool_mixed_or_unexpanded = true;
          single.cand.quantile_weight_units = single.cand.verified_child_units ?? estimatedMixedParentWeight(single.cand, repVars);
        }
        parentWinners.push(single);
        continue;
      }
      const singleCouponFrac = e => e.cand.single_coupon_fraction ?? e.cand.discount_fraction;
      const isPrimarySteady = e =>
        !e.isNewcomerR59 &&
        !e.cand.keepa_undated_blocked &&
        !(e.cand.age_days >= effectiveVeteranMinAgeDays && e.keepaDatedEvidenceBlocked) &&
        !e.cand.veteran_clearance_or_war_watch &&
        !e.cand.seed_merged_unverified_price &&
        !e.cand.keepa_price_unsteady &&
        !(poolHasKeepaEvidence && e.cand.age_days !== null && e.cand.age_days >= effectiveVeteranMinAgeDays && !e.hasExplicitKeepaSteady) &&
        !(isolate_heavy_coupon_outliers && singleCouponFrac(e) >= heavy_coupon_threshold && !e.cand.keepa_steady_reference) &&
        primaryBucket(e.cand);
      const ageTierRank = e => {
        if (!isPrimarySteady(e)) return 0;
        if (e.cand.age_days !== null && e.cand.age_days >= effectiveVeteranMinAgeDays) return 3;
        if (e.cand.age_days !== null && e.cand.age_days > spiral_max_age_days) return 2;
        return 1;
      };
      const variantRoleRank = e => (
        e.cand.variant_role === 'target_complete_kit' ? 2
          : (e.cand.variant_role === 'pure_color_sibling' ? 1 : 0)
      );
      const sortedGroupPrices = group.map(e => e.cand.net_price_usd).filter(finite).sort((x, y) => x - y);
      const groupMedianPrice = sortedGroupPrices.length === 0
        ? 0
        : (sortedGroupPrices.length % 2 === 1
          ? sortedGroupPrices[Math.floor(sortedGroupPrices.length / 2)]
          : (sortedGroupPrices[sortedGroupPrices.length / 2 - 1] + sortedGroupPrices[sortedGroupPrices.length / 2]) / 2);
      const sortedGroup = [...group].sort((a, b) => {
        const aRank = ageTierRank(a);
        const bRank = ageTierRank(b);
        if (bRank !== aRank) return bRank - aRank;
        const aRole = variantRoleRank(a);
        const bRole = variantRoleRank(b);
        if (bRole !== aRole) return bRole - aRole;
        const aHeavyCoupon = isolate_heavy_coupon_outliers && singleCouponFrac(a) >= heavy_coupon_threshold && !a.cand.keepa_steady_reference ? 1 : 0;
        const bHeavyCoupon = isolate_heavy_coupon_outliers && singleCouponFrac(b) >= heavy_coupon_threshold && !b.cand.keepa_steady_reference ? 1 : 0;
        if (aHeavyCoupon !== bHeavyCoupon) return aHeavyCoupon - bHeavyCoupon;
        const aBest = a.raw?.is_best_selling_variant === true || a.raw?.bestSellingVariant === true ? 1 : 0;
        const bBest = b.raw?.is_best_selling_variant === true || b.raw?.bestSellingVariant === true ? 1 : 0;
        if (bBest !== aBest) return bBest - aBest;
        const aChildU = a.cand.verified_child_units ?? -1;
        const bChildU = b.cand.verified_child_units ?? -1;
        if (bChildU !== aChildU) return bChildU - aChildU;
        const aU = a.cand.monthly_units ?? -1;
        const bU = b.cand.monthly_units ?? -1;
        if (bU !== aU) return bU - aU;
        const aDist = Math.abs((a.cand.net_price_usd ?? groupMedianPrice) - groupMedianPrice);
        const bDist = Math.abs((b.cand.net_price_usd ?? groupMedianPrice) - groupMedianPrice);
        if (Math.abs(aDist - bDist) > 1e-9) return aDist - bDist;
        if (Math.abs((b.cand.net_price_usd ?? 0) - (a.cand.net_price_usd ?? 0)) > 1e-9) {
          return (b.cand.net_price_usd ?? 0) - (a.cand.net_price_usd ?? 0);
        }
        return a.cand.asin.localeCompare(b.cand.asin);
      });
      const winner = sortedGroup[0];
      const repVars = reportedVariationsByParent.get(parentKey) ?? null;
      const isMixedOrUnexpanded = parentsWithExcludedSibling.has(parentKey) || (repVars !== null && repVars > group.length);
      if (isMixedOrUnexpanded) {
        const verifiedChildren = group.filter(entry => entry.cand.verified_child_units != null);
        winner.cand.parent_sales_pool_mixed_or_unexpanded = true;
        winner.cand.quantile_weight_units = verifiedChildren.length > 0
          ? verifiedChildren.reduce((sum, entry) => sum + entry.cand.verified_child_units, 0)
          : estimatedMixedParentWeight(winner.cand, repVars);
      }
      parentWinners.push(winner);
      for (const sib of sortedGroup.slice(1)) {
        const sibRecord = {
          asin: sib.cand.asin,
          parent_asin: parentKey,
          kept_representative_asin: winner.cand.asin,
          title: sib.cand.title,
          original_price_usd: sib.cand.list_price_usd ?? sib.cand.net_price_usd ?? null,
          net_price_usd: sib.cand.net_price_usd ?? null,
          age_days: sib.cand.age_days,
          reason_code: 'deduplicated_same_parent_variant',
          reason_zh: `同父体（${parentKey}）变体去重，已保留代表子体 ${winner.cand.asin}，避免多变体重复加权父体月销`,
        };
        deduplicatedParentSiblings.push(sibRecord);
        observedOutOfBandPeers.push(sibRecord);
      }
    }
    keptCandidateEntries = [...standalone, ...parentWinners].sort((a, b) => a.cand.asin.localeCompare(b.cand.asin));
  }

  const candidates = [];
  for (const entry of keptCandidateEntries) {
    if (!entry.isNewcomerR59 && !entry.keepaDatedEvidenceBlocked && entry.cand.age_days !== null && !entry.seedMergedUnverified && !entry.isVeteranClearanceOrWar && !entry.cand.keepa_price_unsteady) {
      if (entry.steadyKeepaRef && (!requireDatedKeepa || entry.cand.keepa_dated_90d_verified === true)) {
        historicalPeers.push({
          asin: entry.cand.asin,
          net_price_usd: entry.cand.band_offer?.net_effective_price_usd ?? entry.steadyKeepaRef.price_usd,
          monthly_units: entry.cand.monthly_units,
          source: entry.steadyKeepaRef.source,
        });
      }
    }
    candidates.push(entry.cand);
  }


  // =========================================================================
  // Revision 59 Three-Tier Listing Age Priority + Ultra-New <90d Blue Ocean
  // =========================================================================
  const spiralWatch = [];
  const veteranClearanceWatch = [];
  const veteranEligible = [];
  const growthSteadyEligible = [];
  const newcomerCandidates = [];

  const isQualitativeExcluded = (c, isVeteran) =>
    c.keepa_undated_blocked === true ||
    (isVeteran && c.keepa_window_under_90d_blocked === true) ||
    c.veteran_clearance_or_war_watch === true ||
    c.seed_merged_unverified_price === true ||
    c.keepa_price_unsteady === true ||
    !primaryBucket(c);

  const singleCouponFractionOf = c => c.single_coupon_fraction ?? c.discount_fraction;
  function rowAtBandPrice(row, fallbackPrice = row.net_price_usd) {
    const terms = !row.band_offer && fallbackPrice === row.net_price_usd && singleCouponFractionOf(row) < heavy_coupon_threshold
      ? listingDiscountTerms(row) : {};
    const offer = row.band_offer ?? { net_effective_price_usd: fallbackPrice,
      ...(Object.keys(terms).length ? { list_price_usd: row.list_price_usd, ...terms } : {}) };
    return { ...row, observed_checkout_net_price_usd: row.net_price_usd, net_price_usd: offer.net_effective_price_usd, band_offer: offer };
  }

  for (const item of candidates) {
    const isAiNewcomerBucket = Boolean(
      item.ai_qualitative_bucket &&
      ['newcomer_reference', 'newcomer_launch_reference', 'newcomer_le_90d_launch_ref'].includes(item.ai_qualitative_bucket),
    );
    const isNewcomer = (item.age_days !== null && item.age_days <= spiral_max_age_days) ||
      (item.age_days === null && isAiNewcomerBucket);
    const isVeteran = !isNewcomer && (item.age_days !== null
      ? item.age_days >= effectiveVeteranMinAgeDays
      : !strict_mature_only);
    const isGrowth = item.age_days !== null && item.age_days > spiral_max_age_days && item.age_days < effectiveVeteranMinAgeDays;
    const itemSingleCouponFrac = singleCouponFractionOf(item);

    if (isNewcomer) {
      const newcomerAiExcluded = item.newcomer_clearance_or_war_watch ||
        (!primaryBucket(item) && !isAiNewcomerBucket);
      if (!item.seed_merged_unverified_price && !newcomerAiExcluded) {
        newcomerCandidates.push(item);
      }
      const watchReasons = [
        item.seed_merged_unverified_price
          ? 'seed_merged_unverified_regular_price'
          : (newcomerAiExcluded ? (item.ai_qualitative_bucket ?? 'newcomer_clearance_or_war_watch') : 'newcomer_le_90d_launch_ref'),
        ...(itemSingleCouponFrac >= heavy_coupon_threshold ? ['young_heavy_coupon_outlier'] : []),
      ];
      const reasonZh = item.seed_merged_unverified_price
        ? '90天内链接携带合并老评，稳态原价未核实，单列观察栏'
        : (item.ai_reason_zh ?? '≤90天新品（负责Q31新人表现），售价仅作新品起盘参考价，不拉垮主毛利');
      const watchedRow = { ...item, watch_reasons: watchReasons, watch_reason_zh: reasonZh };
      spiralWatch.push(watchedRow);
      observedOutOfBandPeers.push({
        asin: item.asin,
        title: item.title,
        original_price_usd: item.list_price_usd,
        net_price_usd: item.net_price_usd,
        age_days: item.age_days,
        reason_code: watchReasons[0],
        reason_zh: reasonZh,
      });
      continue;
    }

    // Check qualitative/AI exclusions, unsteady/missing Keepa curves, or >=20% single heavy coupon without Keepa steady reference
    const itemSatisfiesSteady = requireDatedKeepa
      ? item.keepa_dated_90d_verified === true
      : (item.keepa_dated_90d_verified === true || item.keepa_steady_provenance === 'legacy_boolean_unverified');
    const rejectedLegacyBoolInStrict = Boolean(
      requireDatedKeepa &&
      item.keepa_dated_90d_verified !== true &&
      item.keepa_steady_provenance === 'legacy_boolean_unverified',
    );
    const veteranMissingKeepaSteady = Boolean(poolHasKeepaEvidence && isVeteran && !itemSatisfiesSteady);
    const heavyCouponWithoutKeepa = isolate_heavy_coupon_outliers &&
      itemSingleCouponFrac >= heavy_coupon_threshold &&
      !item.keepa_steady_reference;
    const hasEventPromoDrop = Boolean(item.regular_price_reference);

    if (isQualitativeExcluded(item, isVeteran) || veteranMissingKeepaSteady || heavyCouponWithoutKeepa || (strict_mature_only && item.age_days === null)) {
      const watchReasons = [];
      if (item.keepa_undated_blocked) watchReasons.push('undated_keepa_cannot_enter_mature_band');
      if (item.keepa_window_under_90d_blocked) watchReasons.push('keepa_window_under_90d_cannot_enter_mature_band');
      if (item.veteran_clearance_or_war_watch) watchReasons.push('veteran_clearance_or_war_watch');
      if (item.keepa_price_unsteady && !item.veteran_clearance_or_war_watch) {
        watchReasons.push(isVeteran ? 'veteran_keepa_price_unsteady' : 'growth_stage_price_unsteady');
      }
      if (veteranMissingKeepaSteady && !item.keepa_undated_blocked && !item.keepa_window_under_90d_blocked && !item.keepa_price_unsteady && !item.veteran_clearance_or_war_watch) {
        watchReasons.push('veteran_missing_keepa_steady_evidence');
      }
      if (rejectedLegacyBoolInStrict && !item.keepa_undated_blocked && !item.keepa_window_under_90d_blocked) {
        watchReasons.push('legacy_keepa_steady_boolean_without_dated_curve');
      }
      if (item.ai_qualitative_bucket && item.ai_qualitative_bucket !== 'primary_comparable') {
        watchReasons.push(item.ai_qualitative_bucket);
      }
      if (item.seed_merged_unverified_price) watchReasons.push('seed_merged_unverified_regular_price');
      if (heavyCouponWithoutKeepa) watchReasons.push('heavy_coupon_outlier');
      if (strict_mature_only && item.age_days === null) watchReasons.push('unknown_age_excluded_from_mature_band');

      const priceDeltaInfo = item.keepa_price_delta ?? null;
      const factualDeltaDetailZh = priceDeltaInfo
        ? `Keepa 90天观测（${priceDeltaInfo.observed_date_start ?? '未知起日'} 至 ${priceDeltaInfo.observed_date_end ?? '未知止日'}）价格区间 $${priceDeltaInfo.observed_price_min_usd}–$${priceDeltaInfo.observed_price_max_usd}（价差 $${priceDeltaInfo.delta_usd}，未加自动容差）`
        : null;
      const unsteadyDeltaZh = factualDeltaDetailZh
        ? `${isVeteran ? '满365天老品' : '91–364天成长期链接'} ${factualDeltaDetailZh}，单列观察栏供主人一眼核实是否为常规调价`
        : (isVeteran ? '满365天老品近期Keepa价格曲线不稳，单列观察栏并允许稳态成长期递补' : '91–364天成长期链接近期价格尚未走稳，列于观察栏参考');
      const aiReasonWithDeltaZh = item.ai_reason_zh
        ? ((item.keepa_price_unsteady && factualDeltaDetailZh)
          ? `${item.ai_reason_zh}（${factualDeltaDetailZh}）`
          : item.ai_reason_zh)
        : null;
      const reasonZh = item.keepa_undated_blocked
        ? 'Keepa 价格曲线缺少日期时间戳，仅展示观测价，不能计入成熟老品稳态价位带'
        : item.keepa_window_under_90d_blocked
          ? `Keepa 有日期价格曲线覆盖不足 ${BUSINESS_THRESHOLDS.newcomer_max_age_days} 天，仅展示观测价，暂不能计入成熟老品稳态价位带`
          : rejectedLegacyBoolInStrict
            ? '仅提供无日期 Keepa 稳态布尔声明，缺少带日期 90 天 Keepa 价格曲线，严格模式下不得计入成熟稳态主价位带'
            : (aiReasonWithDeltaZh ?? (
              item.veteran_clearance_or_war_watch ? '老品清仓／价格战异常波动，单列观察栏不拉垮主毛利'
                : item.keepa_price_unsteady ? unsteadyDeltaZh
                  : veteranMissingKeepaSteady ? '满365天老品缺Keepa稳态证据，单列观察栏并允许已证稳态成长期递补'
                    : item.seed_merged_unverified_price ? '合并老评稳态价未核实，单列观察栏'
                        : heavyCouponWithoutKeepa ? `单张大额券（≥${Math.round(heavy_coupon_threshold * 100)}% OFF）且缺Keepa常态价，单列观察栏`
                          : 'AI定性核验移出主价位带，保留原价列于观察栏'
            ));
      const watchedRow = { ...item, watch_reasons: watchReasons, watch_reason_zh: reasonZh };
      spiralWatch.push(watchedRow);
      if (item.veteran_clearance_or_war_watch) veteranClearanceWatch.push(watchedRow);
      observedOutOfBandPeers.push({
        asin: item.asin,
        title: item.title,
        original_price_usd: item.list_price_usd,
        net_price_usd: item.net_price_usd,
        ...(item.undated_sample_median_usd !== undefined ? { undated_sample_median_usd: item.undated_sample_median_usd } : {}),
        ...(priceDeltaInfo ? {
          keepa_price_delta: priceDeltaInfo,
          observed_price_min_usd: priceDeltaInfo.observed_price_min_usd,
          observed_price_max_usd: priceDeltaInfo.observed_price_max_usd,
          observed_date_start: priceDeltaInfo.observed_date_start,
          observed_date_end: priceDeltaInfo.observed_date_end,
          delta_usd: priceDeltaInfo.delta_usd,
        } : {}),
        age_days: item.age_days,
        reason_code: watchReasons[0] ?? 'qualitative_watch',
        reason_zh: reasonZh,
      });
      continue;
    }

    const pricedRow = rowAtBandPrice(item, item.regular_price_reference?.price_usd ??
      (itemSingleCouponFrac >= heavy_coupon_threshold ? item.keepa_steady_reference?.price_usd : undefined));
    const adjustedRow = {
      ...pricedRow,
      ...(hasEventPromoDrop || itemSingleCouponFrac >= heavy_coupon_threshold ? {
        advisory_promo_indicator: true,
        advisory_promo_note_zh: `当前单券折扣 ≥${Math.round(heavy_coupon_threshold * 100)}%，已采用 Keepa 平时稳态价 $${pricedRow.net_price_usd} 计入主价位带`,
      } : {}),
    };

    if (isVeteran) {
      veteranEligible.push(adjustedRow);
    } else if (isGrowth) {
      growthSteadyEligible.push(adjustedRow);
    }
  }

  // Apply 3-Tier Priority:
  // 1) >= 365d steady veterans first;
  // 2) Supplement with steady 91-364d growth peers ONLY when steady >= 365d veterans < 2;
  // 3) If both steady >= 365d and steady 91-364d are empty and <= 90d newcomers exist -> reference band (marking
  //    `allUnder90dBlueOcean: true` ONLY when zero >90d matched peers exist, including <10/mo excluded zombies!).
  const hasAnyOver90dMatchedPeer =
    excludedOlderMatchedPeers.length > 0 ||
    preParentDedupCandidates.some(
      e => !e.isNewcomerR59 && ((e.cand.age_days !== null && e.cand.age_days > spiral_max_age_days) || e.cand.age_days === null),
    );
  let mainstreamPool = [];
  let growthSupplementUsed = false;
  let allUnder90dBlueOcean = false;
  let topAmberBannerZh = null;
  let primaryBandBasis = 'veteran_ge_365d_unverified_no_dated_keepa';
  let primaryBandLabelZh = '成熟老品参考价位带（≥365天）';
  let conditionalPostCouponObservation = false;
  let heavyCouponExcluded = null;
  let usedNewcomerReferenceFallback = false;

  const minVeteransBeforeGrowthSupplement = DEFAULT_MIN_VETERANS_BEFORE_GROWTH_SUPPLEMENT;

  if (veteranEligible.length >= minVeteransBeforeGrowthSupplement) {
    mainstreamPool = [...veteranEligible];
    // Hold 91-364d growth peers visibly in the observation bar once eligible veterans reach the registered cutoff
    for (const g of growthSteadyEligible) {
      const reasonZh = `已有 ${veteranEligible.length} 个满 ${effectiveVeteranMinAgeDays} 天成熟老品坐镇主价位带，${Number(spiral_max_age_days) + 1}–${effectiveVeteranMinAgeDays - 1} 天成长期链接列于观察栏留底`;
      observedOutOfBandPeers.push({
        asin: g.asin,
        title: g.title,
        original_price_usd: g.list_price_usd,
        net_price_usd: g.observed_checkout_net_price_usd ?? g.net_price_usd,
        age_days: g.age_days,
        reason_code: 'growth_stage_held_veterans_sufficient',
        reason_zh: reasonZh,
      });
    }
  } else if (veteranEligible.length > 0 || growthSteadyEligible.length > 0) {
    mainstreamPool = [...veteranEligible, ...growthSteadyEligible];
    growthSupplementUsed = growthSteadyEligible.length > 0;
  } else if (newcomerCandidates.length > 0) {
    usedNewcomerReferenceFallback = true;
    allUnder90dBlueOcean = !hasAnyOver90dMatchedPeer;
    const exHeavy = newcomerCandidates.filter(c => singleCouponFractionOf(c) < heavy_coupon_threshold);
    const keepaBacked = exHeavy.length > 0
      ? exHeavy
      : newcomerCandidates.filter(c => c.keepa_dated_90d_verified === true && Boolean(c.keepa_steady_reference));
    conditionalPostCouponObservation = exHeavy.length === 0 && keepaBacked.length === 0;
    heavyCouponExcluded = exHeavy.length > 0;
    const hasOlderUnsteadyPeers = preParentDedupCandidates.some(
      e => !e.isNewcomerR59 && ((e.cand.age_days !== null && e.cand.age_days > spiral_max_age_days) || e.cand.age_days === null),
    );
    const excludedOlderSummaryZh = excludedOlderMatchedPeers.length > 0
      ? excludedOlderMatchedPeers.map(p => `${p.asin}（${p.age_days}天${p.monthly_units !== null && p.monthly_units !== undefined ? `，月销${p.monthly_units}` : ''}，${p.reason_code}）`).join('、')
      : '';
    const hasMissingPriceOlder = excludedOlderMatchedPeers.some(p => p.reason_code === 'excluded_invalid_price');
    const hasZombieOlder = excludedOlderMatchedPeers.some(p => p.reason_code === 'excluded_low_sales_zombie');
    const excludedOlderCauseZh = hasZombieOlder && hasMissingPriceOlder
      ? `低销僵尸（<${min_monthly_units}单/月）或价格缺失`
      : (hasMissingPriceOlder ? '价格缺失' : `低销僵尸（<${min_monthly_units}单/月）`);
    if (allUnder90dBlueOcean) {
      if (conditionalPostCouponObservation) {
        topAmberBannerZh = `当前计入可比的 ${newcomerCandidates.length} 款链接均为 ≤${spiral_max_age_days} 天新品且全含 ≥${Math.round(heavy_coupon_threshold * 100)}% 大额券（缺 Keepa 常态价），未剔除大额券，仅作有条件券后观察参考`;
        primaryBandBasis = 'all_under_90d_conditional_post_coupon_observation';
        primaryBandLabelZh = '有条件券后观察参考价位带（≤90天新品全为≥20%大额券且缺Keepa常态稳态价，未剔除大额券）';
      } else if (heavyCouponExcluded) {
        topAmberBannerZh = '全员 90 天内新品蓝海，暂无一年期老品稳态价';
        primaryBandBasis = 'all_under_90d_blue_ocean_ex_heavy_coupon';
        primaryBandLabelZh = '超新蓝海参考价位带（全员≤90天新品·剔除≥20%大额券常规价）';
      } else {
        topAmberBannerZh = '全员 90 天内新品蓝海，当前按已核实 Keepa 有日期稳态常规价参考';
        primaryBandBasis = 'all_under_90d_blue_ocean_dated_keepa_regular_ref';
        primaryBandLabelZh = '超新蓝海参考价位带（全员≤90天新品·Keepa有日期常规价参考）';
      }
    } else if (excludedOlderMatchedPeers.length > 0 && !hasOlderUnsteadyPeers) {
      topAmberBannerZh = `计入可比的 ${newcomerCandidates.length} 款为 ≤${spiral_max_age_days} 天新品，另有 ${excludedOlderMatchedPeers.length} 款 >${spiral_max_age_days} 天同款老品（${excludedOlderSummaryZh}）因${excludedOlderCauseZh}被过滤，非全员新品蓝海${conditionalPostCouponObservation ? '；且入池新品均为≥20%大额券，未剔除大额券，仅作有条件券后观察' : ''}`;
      primaryBandBasis = conditionalPostCouponObservation
        ? 'newcomer_conditional_post_coupon_observation_with_excluded_older_zombies'
        : 'newcomer_reference_with_excluded_older_zombies';
      primaryBandLabelZh = conditionalPostCouponObservation
        ? `有条件券后观察参考价位带（已过滤${excludedOlderCauseZh}老品·入池新品全含≥20%大额券，未剔除大额券）`
        : `临时参考价位带（已过滤${excludedOlderCauseZh}老品·暂取≤90天新品常规价）`;
    } else {
      topAmberBannerZh = `同款老品暂无已核稳态价可用${excludedOlderMatchedPeers.length > 0 ? `（另有 ${excludedOlderMatchedPeers.length} 款 >${spiral_max_age_days} 天老品 ${excludedOlderSummaryZh} 因${excludedOlderCauseZh}被过滤）` : ''}，暂以 ≤${spiral_max_age_days} 天同款新品${conditionalPostCouponObservation ? '有条件券后观察价（未剔除≥20%大额券）' : '常规价'}参考`;
      primaryBandBasis = conditionalPostCouponObservation
        ? 'newcomer_conditional_post_coupon_observation'
        : 'newcomer_fallback_older_peers_unsteady';
      primaryBandLabelZh = conditionalPostCouponObservation
        ? '有条件券后观察参考价位带（老品波动观察期·入池新品全含≥20%大额券，未剔除大额券）'
        : '临时参考价位带（老品波动观察期·暂取≤90天新品常规价）';
    }
    mainstreamPool = (keepaBacked.length > 0 ? keepaBacked : newcomerCandidates).map(c => ({
      ...rowAtBandPrice(c, singleCouponFractionOf(c) >= heavy_coupon_threshold && c.keepa_dated_90d_verified
        ? c.keepa_steady_reference?.price_usd : undefined),
      ...(allUnder90dBlueOcean ? { blue_ocean_under_90d_reference: true } : {}),
      ...(conditionalPostCouponObservation ? { conditional_post_coupon_observation: true } : {}),
    }));
  }

  const bandDatedVerified = mainstreamPool.length > 0 && mainstreamPool.every(r => r.keepa_dated_90d_verified === true);
  const bandKeepaProvenance = mainstreamPool.length === 0
    ? 'missing'
    : (bandDatedVerified
      ? 'dated_90d_keepa'
      : (mainstreamPool.some(r => r.keepa_steady_provenance === 'legacy_boolean_unverified')
        ? 'legacy_boolean_unverified'
        : 'missing'));

  if (!usedNewcomerReferenceFallback && mainstreamPool.length > 0) {
    const allUnaged = mainstreamPool.every(r => r.age_days === null);
    const allQualifiedVeterans = mainstreamPool.every(r => finite(r.age_days) && r.age_days >= effectiveVeteranMinAgeDays);
    if (growthSupplementUsed) {
      const vetsQualified = veteranEligible.every(r => finite(r.age_days) && r.age_days >= effectiveVeteranMinAgeDays);
      if (bandDatedVerified && vetsQualified) {
        primaryBandBasis = 'veteran_ge_365d_plus_steady_growth_91_364d_supplement';
        primaryBandLabelZh = `主价位带（≥365天老品 ${veteranEligible.length} 款 + 价格走稳 91–364 天成长期补位 ${growthSteadyEligible.length} 款）`;
      } else if (bandDatedVerified) {
        primaryBandBasis = 'unaged_keepa_90d_steady_reference';
        primaryBandLabelZh = '缺上架天数参考价位带（Keepa有日期90天稳态核实，但含缺少≥365天上市天数的链接）';
      } else if (bandKeepaProvenance === 'legacy_boolean_unverified') {
        primaryBandBasis = 'veteran_ge_365d_plus_growth_91_364d_unverified_legacy_flag';
        primaryBandLabelZh = `参考价位带（≥365天老品 ${veteranEligible.length} 款 + 91–364 天成长期 ${growthSteadyEligible.length} 款·仅无日期稳态布尔声明，未附带日期90天Keepa核实）`;
      } else {
        primaryBandBasis = 'veteran_ge_365d_plus_growth_91_364d_unverified_no_dated_keepa';
        primaryBandLabelZh = `参考价位带（≥365天老品 ${veteranEligible.length} 款 + 91–364 天成长期 ${growthSteadyEligible.length} 款·缺带日期90天Keepa稳态核实）`;
      }
    } else if (bandDatedVerified && allQualifiedVeterans) {
      primaryBandBasis = 'veteran_ge_365d_keepa_steady';
      primaryBandLabelZh = '成熟老品主价位带（≥365天·Keepa有日期90天稳态核实）';
    } else if (bandDatedVerified) {
      primaryBandBasis = 'unaged_keepa_90d_steady_reference';
      primaryBandLabelZh = '缺上架天数参考价位带（Keepa有日期90天稳态核实，但缺少≥365天上市天数）';
    } else if (allUnaged) {
      primaryBandBasis = 'exploratory_unaged_no_dated_keepa';
      primaryBandLabelZh = '探索性参考价位带（缺上架天数及带日期90天Keepa稳态核实）';
    } else if (bandKeepaProvenance === 'legacy_boolean_unverified') {
      primaryBandBasis = 'veteran_ge_365d_unverified_legacy_flag';
      primaryBandLabelZh = '老品参考价位带（≥365天·仅无日期稳态布尔声明，未附带日期90天Keepa核实）';
    } else {
      primaryBandBasis = 'veteran_ge_365d_unverified_no_dated_keepa';
      primaryBandLabelZh = '老品参考价位带（≥365天·缺带日期90天Keepa稳态核实）';
    }
  }

  const allYoungNiche = allUnder90dBlueOcean;

  const { band, observedPrices, anchorWarnings, guardrail } = describePricingPool(mainstreamPool, options, allUnder90dBlueOcean, topAmberBannerZh);
  const matureRegularBand = mainstreamPool.length > 0 ? {
    basis: primaryBandBasis,
    label_zh: primaryBandLabelZh,
    keepa_dated_90d_verified: bandDatedVerified,
    keepa_steady_provenance: bandKeepaProvenance,
    newcomer_cutoff_days: Number(spiral_max_age_days),
    veteran_cutoff_days: effectiveVeteranMinAgeDays,
    growth_supplement_used: growthSupplementUsed,
    ...(mainstreamPool.some(row => row.flexible_comparable_pricing) ? { flexible_comparable_pricing: true } : {}),
    all_under_90d_blue_ocean: allUnder90dBlueOcean,
    ...(usedNewcomerReferenceFallback ? {
      conditional_post_coupon_observation: conditionalPostCouponObservation,
      heavy_coupon_excluded: heavyCouponExcluded,
    } : {}),
    ...(excludedOlderMatchedPeers.length > 0 ? { excluded_older_peers: excludedOlderMatchedPeers } : {}),
    ...(topAmberBannerZh ? { top_amber_banner_zh: topAmberBannerZh } : {}),
    peer_count: mainstreamPool.length,
    ...anchorWarnings,
    ...observedPrices,
  } : null;

  const newcomerLaunchBand = {
    basis: 'true_newcomers_le_90d_advisory_only',
    label_zh: '新品起盘参考价（≤90天）',
    newcomer_cutoff_days: spiral_max_age_days,
    advisory_only: true,
    never_triggers_elimination: true,
    peer_count: newcomerCandidates.length,
    p25_usd: weightedQuantile(newcomerCandidates, 0.25),
    p50_usd: weightedQuantile(newcomerCandidates, 0.50),
    p75_usd: weightedQuantile(newcomerCandidates, 0.75),
    min_usd: newcomerCandidates.length ? Math.min(...newcomerCandidates.map(r => r.net_price_usd)) : null,
    max_usd: newcomerCandidates.length ? Math.max(...newcomerCandidates.map(r => r.net_price_usd)) : null,
  };

  return {
    profile_revision,
    input_count: asinDeduped.length,
    deduplicated_parent_count: candidates.length,
    deduplicated_parent_siblings: deduplicatedParentSiblings,
    excluded_count: excluded.length,
    ...(excludedOlderMatchedPeers.length > 0 ? { excluded_older_peers: excludedOlderMatchedPeers } : {}),
    spiral_watch_count: spiralWatch.length,
    mainstream_count: mainstreamPool.length,
    keepa_dated_90d_verified: bandDatedVerified,
    keepa_steady_provenance: bandKeepaProvenance,
    all_young_niche: allYoungNiche,
    all_under_90d_blue_ocean: allUnder90dBlueOcean,
    growth_supplement_used: growthSupplementUsed,
    ...(usedNewcomerReferenceFallback ? { newcomer_reference_fallback_used: true } : {}),
    ...(topAmberBannerZh ? { top_amber_banner_zh: topAmberBannerZh } : {}),
    age_tier_counts: {
      veteran_ge_365d: veteranEligible.length,
      growth_91_364d_steady: growthSteadyEligible.length,
      newcomer_le_90d: newcomerCandidates.length,
    },
    strict_mature_only: Boolean(strict_mature_only),
    spiral_fallback_used: false,
    amazon_1p_offers: amazon1pOffers,
    band,
    mature_regular_band: matureRegularBand,
    newcomer_launch_band: newcomerLaunchBand,
    regular_band_reference: matureRegularBand ?? (historicalPeers.length ? {
      basis: 'observed_historical_regular_prices',
      peer_count: historicalPeers.length,
      p25_usd: weightedQuantile(historicalPeers, 0.25),
      p50_usd: weightedQuantile(historicalPeers, 0.50),
      p75_usd: weightedQuantile(historicalPeers, 0.75),
      min_usd: Math.min(...historicalPeers.map(p => p.net_price_usd)),
      max_usd: Math.max(...historicalPeers.map(p => p.net_price_usd)),
      sources: Object.fromEntries(['keepa_90d_median_usd', 'historical_regular_price_usd']
        .map(source => [source, historicalPeers.filter(p => p.source === source).length])),
    } : { ...band, basis: 'current_mainstream_prices', peer_count: mainstreamPool.length }),
    guardrail,
    mainstream_pool: mainstreamPool,
    spiral_watch: spiralWatch,
    observed_out_of_band_peers: observedOutOfBandPeers,
    ...(veteranClearanceWatch.length > 0 ? { veteran_clearance_watch: veteranClearanceWatch } : {}),
    excluded,
  };
}

/**
 * Stage-2 visual cluster band tightening:
 * Re-computes sales-weighted P25-P75 and width guardrail per visually homogeneous cluster,
 * comparing raw pool width vs tightened per-cluster width.
 */
export function tightenClusterBands(analysisOrListings, clusters, options = {}) {
  if (!Array.isArray(clusters) || clusters.length === 0) {
    throw new TypeError('clusters must be a nonempty array of { cluster_id, label, asins[] }.');
  }
  const baseAnalysis = Array.isArray(analysisOrListings)
    ? analyzeMainstreamPriceBand(analysisOrListings, options)
    : analysisOrListings;
  if (!baseAnalysis || typeof baseAnalysis !== 'object' || !Array.isArray(baseAnalysis.mainstream_pool)) {
    throw new TypeError('analysisOrListings must be a listings array or output from analyzeMainstreamPriceBand().');
  }
  const effectiveRev = options.profile_revision ?? baseAnalysis.profile_revision ?? 59;
  assertActiveRevision59(effectiveRev, 'tightenClusterBands');

  // Keep spiral_watch rows strictly outside authoritative cluster price bands; report them separately!
  const mainstreamByAsin = new Map();
  for (const row of baseAnalysis.mainstream_pool) {
    mainstreamByAsin.set(String(row.asin).toUpperCase(), row);
  }
  const spiralByAsin = new Map();
  for (const row of (baseAnalysis.spiral_watch ?? [])) {
    spiralByAsin.set(String(row.asin).toUpperCase(), row);
  }

  const clusterResults = clusters.map((cluster, idx) => {
    const clusterId = typeof cluster?.cluster_id === 'string' && cluster.cluster_id.trim()
      ? cluster.cluster_id.trim()
      : `C${idx + 1}`;
    const label = typeof cluster?.label === 'string' && cluster.label.trim() ? cluster.label.trim() : clusterId;
    const asins = Array.isArray(cluster?.asins)
      ? [...new Set(cluster.asins.map(a => String(a).trim().toUpperCase()).filter(Boolean))]
      : [];
    const matchedRows = asins.map(a => mainstreamByAsin.get(a)).filter(Boolean);
    const spiralAsins = asins.filter(a => !mainstreamByAsin.has(a) && spiralByAsin.has(a));
    const missingAsins = asins.filter(a => !mainstreamByAsin.has(a) && !spiralByAsin.has(a));

    const p25 = weightedQuantile(matchedRows, 0.25, { profileRevision: options.profile_revision ?? baseAnalysis?.profile_revision ?? 59 });
    const p50 = weightedQuantile(matchedRows, 0.50, { profileRevision: options.profile_revision ?? baseAnalysis?.profile_revision ?? 59 });
    const p75 = weightedQuantile(matchedRows, 0.75, { profileRevision: options.profile_revision ?? baseAnalysis?.profile_revision ?? 59 });
    const widthRatio = p25 !== null && p25 > 0 && p75 !== null ? round(p75 / p25, 4) : null;
    const marginSpreadPp = computeImpliedMarginSpreadPp(p25, p75, options);
    const maxWidthRatio = options.max_width_ratio ?? baseAnalysis.guardrail?.max_width_ratio ?? 1.35;
    const tightenedOk = matchedRows.length >= 1 && missingAsins.length === 0 && (widthRatio === null || widthRatio <= maxWidthRatio);

    return {
      cluster_id: clusterId,
      label,
      member_count: matchedRows.length,
      asins: matchedRows.map(r => r.asin),
      spiral_watch_asins: spiralAsins,
      missing_asins: missingAsins,
      incomplete_membership: missingAsins.length > 0,
      band: {
        p25_usd: p25,
        p50_usd: p50,
        p75_usd: p75,
        min_usd: matchedRows.length ? Math.min(...matchedRows.map(r => r.net_price_usd)) : null,
        max_usd: matchedRows.length ? Math.max(...matchedRows.map(r => r.net_price_usd)) : null,
        width_ratio: widthRatio,
        implied_margin_spread_pp: marginSpreadPp,
      },
      tightened_pass: tightenedOk,
      width_reduction_vs_raw: baseAnalysis.band?.width_ratio !== null && widthRatio !== null
        ? round(baseAnalysis.band.width_ratio - widthRatio, 4)
        : null,
      margin_spread_reduction_pp: baseAnalysis.band?.implied_margin_spread_pp !== null && marginSpreadPp !== null
        ? round(baseAnalysis.band.implied_margin_spread_pp - marginSpreadPp, 2)
        : null,
    };
  });

  return {
    raw_band: baseAnalysis.band,
    raw_guardrail: baseAnalysis.guardrail,
    clusters: clusterResults,
    all_clusters_tightened: clusterResults.every(c => c.tightened_pass),
  };
}
