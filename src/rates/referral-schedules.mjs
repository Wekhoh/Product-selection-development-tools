// Official US referral rates, refund administration and payout estimates.
import { finite } from '../utils/objects.mjs';

const round = value => Math.round((value + Number.EPSILON) * 1e10) / 1e10;

function fraction(n, name) {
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
 * Complete official US Amazon 2027 Referral Fee Schedule registry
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

function referralAtPublishedPrice(schedule, price) {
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
  if (typeof category !== 'string') return null;
  const found = NORMALIZED_REFERRAL_SCHEDULES.get(normalizeReferralCategoryKey(category));
  if (!found || !finite(priceUsd) || priceUsd <= 0) return null;
  const computed = referralAtPublishedPrice(found.schedule, priceUsd);
  if (!computed) return null;
  return {
    canonical_category: found.canonical,
    schedule: found.schedule,
    ...computed,
  };
}
