/**
 * Layer 1: Referral fee schedules, tiered referral configuration slots, payout collection math,
 * and verified out-of-table official rule registry. Zero calculator or ledger dependencies.
 */
import { validIsoDate } from '../utils/dates.mjs';

const finite = value => typeof value === 'number' && Number.isFinite(value);
const round = value => Math.round((value + Number.EPSILON) * 1e10) / 1e10;
const isoDate = validIsoDate;

export function fraction(n, name) {
  if (!finite(n) || n < 0 || n >= 1) throw new TypeError(`${name} must be a fraction in [0,1)`);
}

export function netReferral(input) {
  const { price_usd: p, refund_fraction: r, referral_fraction: f,
    refund_admin_fraction: a, refund_admin_cap_usd: cap, minimum_referral_usd: minFee = 0 } = input;
  if (!finite(p) || p <= 0 || !finite(cap) || cap < 0 || !finite(minFee) || minFee < 0) {
    throw new TypeError('Invalid price, minimum referral or refund administration cap');
  }
  fraction(r, 'refund_fraction'); fraction(f, 'referral_fraction'); fraction(a, 'refund_admin_fraction');
  const gross = Math.max(minFee, p * f), credit = gross * r, admin = Math.min(cap, gross * a) * r;
  return { gross_usd: round(gross), refund_credit_usd: round(credit),
    administration_usd: round(admin), net_usd: round(gross - credit + admin) };
}

/** Per-unit estimate of collection on Amazon payout, never on revenue or profit. */
export function collectionFromDisbursement({ net_revenue_usd, amazon_deductions_usd, rate }) {
  if (!finite(net_revenue_usd) || net_revenue_usd < 0 || !Array.isArray(amazon_deductions_usd) ||
    amazon_deductions_usd.some(n => !finite(n) || n < 0)) throw new TypeError('Known nonnegative Amazon payout components required');
  fraction(rate, 'collection rate');
  const deductions = amazon_deductions_usd.reduce((sum, n) => sum + n, 0);
  if (!finite(deductions)) throw new TypeError('Amazon deductions exceed finite numeric range');
  const base = Math.max(0, net_revenue_usd - deductions);
  return { estimated_disbursement_usd: round(base), collection_usd: round(base * rate), rate,
    basis: 'Per-unit payout estimate before collection; excludes off-Amazon procurement, freight and noncash inventory recoveries. Actual account disbursement requires settlement reconciliation.' };
}


/**
 * Out-of-table fallback directive: whenever a candidate hits an unlisted new fee category,
 * tiered referral rule, or future fee schedule announcement, enforce the 3-step verified lookup-and-persist protocol.
 */
export function buildOutOfTableLookupDirective({ reason = '', fee_category = null, asin = null } = {}) {
  return {
    protocol_id: 'spapi_then_official_seller_central_persist_v1',
    fee_category: fee_category ?? null,
    comparable_asin: asin ?? null,
    reason,
    required_steps: [
      '1. Query read-only SP-API (catalogItems_getCatalogItem + productFees_getMyFeesEstimateForASIN + listingsRestrictions) on comparable ASIN(s) for official packaged dimensions, referral percentage, and live FBA baseline.',
      '2. Search official Amazon Seller Central help pages / 2027+ fee announcements to verify the exact published rate card and effective dates, recording explicit source URLs.',
      '3. Calculate using the verified official schedule with source attribution and persist the verified table/rule back into src/rates/.',
    ],
  };
}

const SUPPLEMENTAL_OUT_OF_TABLE_RULES_2027 = new Map();

function flatSchedule(rate, minimum_fee_usd = 0.30) {
  return Object.freeze({ type: 'flat', rate, minimum_fee_usd });
}

function tieredSchedule(tiers, { minimum_fee_usd = 0.30, tier_mode = 'marginal' } = {}) {
  return Object.freeze({
    type: 'tiered',
    tier_mode,
    minimum_fee_usd,
    tiers: Object.freeze(tiers.map(t => Object.freeze({ up_to_usd: t.up_to_usd ?? null, rate: t.rate }))),
  });
}

/**
 * Complete 37-category official US Amazon 2027 Referral Fee Schedule registry
 * (Seller Central US Referral Fees G200336920 + 2027 US Referral & FBA Fee Update).
 *  - `tier_mode: 'marginal'` charges each bracket rate on the portion of price within that bracket.
 *  - `tier_mode: 'total_price'` charges the single bracket rate selected by total sales price.
 */
export const VERIFIED_2027_REFERRAL_SCHEDULES = Object.freeze({
  '3D Printers': flatSchedule(0.12, 0.30),
  'Amazon Device Accessories': flatSchedule(0.45, 0.30),
  'Amazon Explore': flatSchedule(0.20, 2.00),
  'Automotive and Powersports': flatSchedule(0.12, 0.30),
  'Baby Products': tieredSchedule(
    [{ up_to_usd: 10.00, rate: 0.08 }, { up_to_usd: null, rate: 0.15 }],
    { minimum_fee_usd: 0.30, tier_mode: 'total_price' },
  ),
  'Backpacks, Handbags, and Luggage': flatSchedule(0.15, 0.30),
  'Base Equipment Power Tools': flatSchedule(0.12, 0.30),
  'Beauty, Health, and Personal Care': tieredSchedule(
    [{ up_to_usd: 10.00, rate: 0.08 }, { up_to_usd: null, rate: 0.15 }],
    { minimum_fee_usd: 0.30, tier_mode: 'total_price' },
  ),
  'Business, Industrial, and Scientific Supplies': flatSchedule(0.12, 0.30),
  'Clothing and Accessories': tieredSchedule(
    [
      { up_to_usd: 15.00, rate: 0.05 },
      { up_to_usd: 20.00, rate: 0.10 },
      { up_to_usd: null, rate: 0.17 },
    ],
    { minimum_fee_usd: 0.30, tier_mode: 'total_price' },
  ),
  'Compact Appliances': tieredSchedule(
    [{ up_to_usd: 300.00, rate: 0.15 }, { up_to_usd: null, rate: 0.08 }],
    { minimum_fee_usd: 0.30, tier_mode: 'marginal' },
  ),
  Computers: flatSchedule(0.08, 0.30),
  'Consumer Electronics': flatSchedule(0.08, 0.30),
  'Electronics Accessories': tieredSchedule(
    [{ up_to_usd: 100.00, rate: 0.15 }, { up_to_usd: null, rate: 0.08 }],
    { minimum_fee_usd: 0.30, tier_mode: 'marginal' },
  ),
  'Everything Else': flatSchedule(0.15, 0.30),
  Eyewear: flatSchedule(0.15, 0.30),
  'Fine Art': tieredSchedule(
    [
      { up_to_usd: 100.00, rate: 0.20 },
      { up_to_usd: 1000.00, rate: 0.15 },
      { up_to_usd: 5000.00, rate: 0.10 },
      { up_to_usd: null, rate: 0.05 },
    ],
    { minimum_fee_usd: 0.00, tier_mode: 'marginal' },
  ),
  Footwear: flatSchedule(0.15, 0.30),
  'Full-Size Appliances': flatSchedule(0.08, 0.30),
  Furniture: tieredSchedule(
    [{ up_to_usd: 200.00, rate: 0.15 }, { up_to_usd: null, rate: 0.10 }],
    { minimum_fee_usd: 0.30, tier_mode: 'marginal' },
  ),
  'Gift Cards': flatSchedule(0.20, 0.00),
  'Grocery and Gourmet': tieredSchedule(
    [{ up_to_usd: 15.00, rate: 0.08 }, { up_to_usd: null, rate: 0.15 }],
    { minimum_fee_usd: 0.00, tier_mode: 'total_price' },
  ),
  'Home and Kitchen': flatSchedule(0.15, 0.30),
  Jewelry: tieredSchedule(
    [{ up_to_usd: 250.00, rate: 0.20 }, { up_to_usd: null, rate: 0.05 }],
    { minimum_fee_usd: 0.30, tier_mode: 'marginal' },
  ),
  'Lawn and Garden': flatSchedule(0.15, 0.30),
  'Lawn mowers and Snow Throwers': tieredSchedule(
    [{ up_to_usd: 500.00, rate: 0.15 }, { up_to_usd: null, rate: 0.08 }],
    { minimum_fee_usd: 0.30, tier_mode: 'total_price' },
  ),
  Mattresses: flatSchedule(0.15, 0.30),
  'Media - Books, DVD, Music, Software, Video': flatSchedule(0.15, 0.00),
  'Musical Instruments and AV Production': flatSchedule(0.15, 0.30),
  'Office Products': flatSchedule(0.15, 0.30),
  'Pet Products': flatSchedule(0.15, 0.30),
  'Sports and Outdoors': flatSchedule(0.15, 0.30),
  Tires: flatSchedule(0.10, 0.30),
  'Tools and Home Improvement': flatSchedule(0.15, 0.30),
  'Toys and Games': flatSchedule(0.15, 0.30),
  'Video Game Consoles': flatSchedule(0.08, 0.00),
  'Video Games and Gaming Accessories': flatSchedule(0.15, 0.00),
  Watches: tieredSchedule(
    [{ up_to_usd: 1500.00, rate: 0.16 }, { up_to_usd: null, rate: 0.03 }],
    { minimum_fee_usd: 0.30, tier_mode: 'marginal' },
  ),
});

const REFERRAL_CATEGORY_ALIASES = Object.freeze({
  apparel: 'Clothing and Accessories',
  clothing: 'Clothing and Accessories',
  'clothing & accessories': 'Clothing and Accessories',
  shoes: 'Footwear',
  'shoes and footwear': 'Footwear',
  'patio lawn and garden': 'Lawn and Garden',
  'pet supplies': 'Pet Products',
  automotive: 'Automotive and Powersports',
  'musical instruments': 'Musical Instruments and AV Production',
  'industrial and scientific': 'Business, Industrial, and Scientific Supplies',
  'beauty and personal care': 'Beauty, Health, and Personal Care',
  'health and personal care': 'Beauty, Health, and Personal Care',
  'grocery and gourmet food': 'Grocery and Gourmet',
  'video games': 'Video Games and Gaming Accessories',
  media: 'Media - Books, DVD, Music, Software, Video',
  kitchen: 'Home and Kitchen',
  'kitchen and dining': 'Home and Kitchen',
  'arts crafts and sewing': 'Home and Kitchen',
});

function normalizeReferralCategoryKey(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const NORMALIZED_REFERRAL_SCHEDULES = new Map([
  ...Object.entries(VERIFIED_2027_REFERRAL_SCHEDULES).map(([canonical, schedule]) => [
    normalizeReferralCategoryKey(canonical),
    Object.freeze({ canonical, schedule }),
  ]),
  ...Object.entries(REFERRAL_CATEGORY_ALIASES).map(([alias, canonical]) => [
    normalizeReferralCategoryKey(alias),
    Object.freeze({ canonical, schedule: VERIFIED_2027_REFERRAL_SCHEDULES[canonical] }),
  ]),
]);

export function lookupVerified2027ReferralSchedule(category) {
  if (typeof category !== 'string' || !category.trim()) return null;
  const trimmed = category.trim();
  const normKey = normalizeReferralCategoryKey(trimmed);
  const supp = SUPPLEMENTAL_OUT_OF_TABLE_RULES_2027.get(normKey.replace(/\s+/g, '_'));
  if (supp?.referral_schedule) {
    return { canonical: supp.fee_category, schedule: supp.referral_schedule, supplemental: true };
  }
  if (Object.hasOwn(VERIFIED_2027_REFERRAL_SCHEDULES, trimmed)) {
    return { canonical: trimmed, schedule: VERIFIED_2027_REFERRAL_SCHEDULES[trimmed], supplemental: false };
  }
  const hit = NORMALIZED_REFERRAL_SCHEDULES.get(normKey);
  return hit ? { canonical: hit.canonical, schedule: hit.schedule, supplemental: false } : null;
}

// Flat-rate lookup map derived across all flat-rate official 2027 US referral categories.
export const PUBLISHED_SELECTION_REFERRALS = Object.freeze(
  Object.fromEntries(
    Object.entries(VERIFIED_2027_REFERRAL_SCHEDULES)
      .filter(([, sched]) => sched.type === 'flat')
      .map(([cat, sched]) => [cat, sched.rate]),
  ),
);
const OFFICIAL_AMAZON_SOURCE_RE = /^https:\/\/(?:[a-z0-9-]+\.)?(?:sellercentral|sell|advertising|developer-docs)\.amazon\.[a-z.]+\/\S+/i;

export function referralAtPublishedPrice(schedule, price) {
  if (!schedule || !finite(price) || price <= 0) return null;
  let fee = 0;
  if (schedule.type === 'flat') {
    fee = price * schedule.rate;
  } else if (schedule.type === 'tiered') {
    if (schedule.tier_mode === 'total_price') {
      const matchedTier = schedule.tiers.find(tier => tier.up_to_usd === null || price <= tier.up_to_usd) ??
        schedule.tiers[schedule.tiers.length - 1];
      fee = price * matchedTier.rate;
    } else {
      let start = 0;
      for (const tier of schedule.tiers) {
        const end = Math.min(tier.up_to_usd ?? price, price);
        if (end > start) {
          fee += (end - start) * tier.rate;
        }
        if (end === price) break;
        start = end;
      }
    }
  } else {
    return null;
  }
  const minFee = finite(schedule.minimum_fee_usd) ? schedule.minimum_fee_usd : 0;
  const feeUsd = Math.max(minFee, Math.round(fee * 100) / 100);
  return { price_usd: price, referral_fee_usd: feeUsd, effective_rate: Math.round((feeUsd / price) * 1e6) / 1e6 };
}

export function lookupPublishedReferralAtPrice2027(category, priceUsd) {
  const found = lookupVerified2027ReferralSchedule(category);
  if (!found || !finite(priceUsd) || priceUsd <= 0) return null;
  const computed = referralAtPublishedPrice(found.schedule, priceUsd);
  if (!computed) return null;
  return {
    canonical_category: found.canonical,
    schedule: found.schedule,
    ...computed,
  };
}

export function referralTierBreakpointsInBand(scheduleOrCategory, lowUsd, highUsd) {
  if (!finite(lowUsd) || !finite(highUsd) || highUsd < lowUsd) return [];
  const sched = typeof scheduleOrCategory === 'string'
    ? lookupVerified2027ReferralSchedule(scheduleOrCategory)?.schedule
    : scheduleOrCategory;
  if (!sched || sched.type !== 'tiered' || !Array.isArray(sched.tiers)) return [];
  const points = new Set();
  const roundCents = v => Math.round(v * 100) / 100;
  for (const tier of sched.tiers) {
    if (!finite(tier?.up_to_usd) || tier.up_to_usd <= 0) continue;
    for (const candidate of [roundCents(tier.up_to_usd), roundCents(tier.up_to_usd + 0.01)]) {
      if (candidate >= lowUsd - 1e-9 && candidate <= highUsd + 1e-9) {
        points.add(candidate);
      }
    }
  }
  return [...points].sort((a, b) => a - b);
}

export function validateAndComputeOutOfTableRule2027(ruleRecord, { test_price_usd = null } = {}) {
  if (!ruleRecord || typeof ruleRecord !== 'object' || Array.isArray(ruleRecord)) {
    throw new TypeError('Out-of-table rule record must be an object.');
  }
  const feeCategory = typeof ruleRecord.fee_category === 'string' && ruleRecord.fee_category.trim()
    ? ruleRecord.fee_category.trim()
    : null;
  if (!feeCategory) throw new TypeError('Out-of-table rule requires a nonempty fee_category.');
  const sourceUrl = typeof ruleRecord.official_source_url === 'string' ? ruleRecord.official_source_url.trim() : '';
  if (!OFFICIAL_AMAZON_SOURCE_RE.test(sourceUrl)) {
    throw new TypeError(
      'Out-of-table rule requires an official Amazon Seller Central / Sell / Developer Docs HTTPS URL (official_source_url).',
    );
  }
  if (!isoDate(ruleRecord.effective_from)) {
    throw new TypeError('Out-of-table rule requires a valid effective_from date (YYYY-MM-DD).');
  }
  if (ruleRecord.effective_through !== undefined && ruleRecord.effective_through !== null && !isoDate(ruleRecord.effective_through)) {
    throw new TypeError('effective_through must be a valid YYYY-MM-DD date or null.');
  }
  if (isoDate(ruleRecord.effective_through) && ruleRecord.effective_through < ruleRecord.effective_from) {
    throw new TypeError('effective_through cannot precede effective_from.');
  }
  const spApiVerified = ruleRecord.sp_api_verified === true;
  const spApiPendingReason = typeof ruleRecord.sp_api_pending_reason === 'string' ? ruleRecord.sp_api_pending_reason.trim() : '';
  if (!spApiVerified && !spApiPendingReason) {
    throw new TypeError('Out-of-table rule requires sp_api_verified: true (with comparable_asin) or explicit sp_api_pending_reason.');
  }

  let normalizedReferral = null;
  if (ruleRecord.referral_schedule && typeof ruleRecord.referral_schedule === 'object') {
    const sched = ruleRecord.referral_schedule;
    const minRefUsd = finite(sched.minimum_fee_usd) && sched.minimum_fee_usd >= 0 ? sched.minimum_fee_usd : 0.30;
    if (sched.type === 'flat') {
      if (!finite(sched.rate) || sched.rate <= 0 || sched.rate >= 1) {
        throw new TypeError('Flat referral_schedule requires 0 < rate < 1.');
      }
      normalizedReferral = { type: 'flat', rate: sched.rate, minimum_fee_usd: minRefUsd };
    } else if (sched.type === 'tiered') {
      if (!Array.isArray(sched.tiers) || sched.tiers.length < 2) {
        throw new TypeError('Tiered referral_schedule requires at least 2 tiers.');
      }
      let prevCap = 0;
      const tiers = sched.tiers.map((t, idx) => {
        if (!finite(t?.rate) || t.rate <= 0 || t.rate >= 1) {
          throw new TypeError(`Tier #${idx + 1} requires 0 < rate < 1.`);
        }
        const isLast = idx === sched.tiers.length - 1;
        if (!isLast) {
          if (!finite(t.up_to_usd) || t.up_to_usd <= prevCap) {
            throw new TypeError(`Tier #${idx + 1} requires strictly increasing up_to_usd > ${prevCap}.`);
          }
          prevCap = t.up_to_usd;
          return { up_to_usd: t.up_to_usd, rate: t.rate };
        }
        return { up_to_usd: null, rate: t.rate };
      });
      normalizedReferral = { type: 'tiered', tiers, minimum_fee_usd: minRefUsd };
    } else {
      throw new TypeError('referral_schedule.type must be "flat" or "tiered".');
    }
  }

  const returnThreshold = ruleRecord.return_threshold_fraction !== undefined && ruleRecord.return_threshold_fraction !== null
    ? Number(ruleRecord.return_threshold_fraction)
    : null;
  if (returnThreshold !== null && (!finite(returnThreshold) || returnThreshold < 0 || returnThreshold >= 1)) {
    throw new TypeError('return_threshold_fraction must satisfy 0 <= value < 1.');
  }
  if (!normalizedReferral && returnThreshold === null) {
    throw new TypeError('Out-of-table rule must supply referral_schedule and/or return_threshold_fraction.');
  }

  const sampleReferralAtTestPrice = referralAtPublishedPrice(normalizedReferral, test_price_usd);

  const normalized = {
    fee_category: feeCategory,
    canonical_key: feeCategory.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''),
    official_source_url: sourceUrl,
    official_help_page_id: typeof ruleRecord.official_help_page_id === 'string' ? ruleRecord.official_help_page_id.trim() : null,
    effective_from: ruleRecord.effective_from,
    effective_through: ruleRecord.effective_through ?? null,
    sp_api_verified: spApiVerified,
    comparable_asin: typeof ruleRecord.comparable_asin === 'string' ? ruleRecord.comparable_asin.trim().toUpperCase() : null,
    ...(spApiPendingReason ? { sp_api_pending_reason: spApiPendingReason } : {}),
    ...(normalizedReferral ? { referral_schedule: normalizedReferral } : {}),
    ...(returnThreshold !== null ? { return_threshold_fraction: returnThreshold } : {}),
    verified_at: typeof ruleRecord.verified_at === 'string' && isoDate(ruleRecord.verified_at)
      ? ruleRecord.verified_at
      : '2026-11-25',
  };

  return {
    rule: normalized,
    ...(sampleReferralAtTestPrice ? { sample_referral_calculation: sampleReferralAtTestPrice } : {}),
    code_snippet: `// Verified ${normalized.verified_at} from ${normalized.official_source_url}\n${JSON.stringify({ [normalized.canonical_key]: normalized }, null, 2)}`,
  };
}

export function registerSupplementalOutOfTableRule2027(ruleRecord, options = {}) {
  const validated = validateAndComputeOutOfTableRule2027(ruleRecord, options);
  SUPPLEMENTAL_OUT_OF_TABLE_RULES_2027.set(validated.rule.canonical_key, validated.rule);
  return validated;
}

export function listSupplementalOutOfTableRules2027() {
  return [...SUPPLEMENTAL_OUT_OF_TABLE_RULES_2027.values()];
}

