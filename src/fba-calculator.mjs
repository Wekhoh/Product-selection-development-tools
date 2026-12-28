// US 2027 non-SIPP replenishment. One physical classification supplies every fee.
// Keep dimensions and chargeable weights exact through tier and step comparisons.
import { BUSINESS_THRESHOLDS as policy } from './business-thresholds.mjs';
import {
  addBigRat as add,
  divBigRat as divide,
  mulBigRat as multiply,
  toBigRat as ratio,
  ratCmp,
  ratMax,
  ceilDivBig,
  roundBigRat,
} from './utils/rational.mjs';
import {
  FBA_2027_METADATA as metadata,
  SMALL_STANDARD_2027_OZ,
  LARGE_STANDARD_2027_LB,
  LARGE_STANDARD_OVER_3LB,
  SMALL_STANDARD_DG_2027_OZ,
  LARGE_STANDARD_DG_2027_LB,
  LARGE_STANDARD_DG_OVER_3LB,
  BULKY_2027_TIERS,
  BULKY_DG_2027_TIERS,
  BULKY_RETURNS_2027_RULE,
  OVERSIZE_2027_TIERS,
  OVERSIZE_DG_2027_TIERS,
  OVERSIZE_HANDLING_2027_FEES,
  OVERSIZE_RETURNS_2027_TIERS,
  APPAREL_SHOES_STANDARD_RETURNS_2027,
  STORAGE_2027_RATES,
  BULKY_STORAGE_2027_RATES,
  DG_STORAGE_2027_RATES,
  KAIQI_VERIFIED_5HUB_MIN_BLENDED_CNY_PER_KG,
  lookupVerified2027ReturnThreshold,
  isCategoryLowPriceEligible2027,
} from './rates/fba-2027-tables.mjs';

const round = (value) => Math.round((value + Number.EPSILON) * 1e10) / 1e10;
const decimal = ({ n, d }) => roundBigRat(n, d, 10);
const within = (value, limit) => limit === Infinity || ratCmp(value, ratio(limit)) <= 0;

function extraSteps(weight, threshold, stepsPerLb = 1n) {
  const excess = weight.n - BigInt(threshold) * weight.d;
  return excess > 0n ? Number(ceilDivBig(excess * stepsPerLb, weight.d)) : 0;
}

function classify({ cm, kg }) {
  const [long, middle, short] = cm.map((edge) => divide(ratio(edge), ratio(2.54))).sort((a, b) => ratCmp(b, a));
  const pounds = divide(ratio(kg), ratio(0.45359237));
  const volume = multiply(multiply(long, middle), short);
  const cubicFeet = divide(volume, ratio(1728));
  if (within(long, 15) && within(middle, 12) && within(short, 0.75) && within(pounds, 1))
    return { tier: 'small_standard', ounces: multiply(pounds, ratio(16)), cubicFeet };
  const standardWeight = ratMax(pounds, divide(volume, ratio(139)));
  if (within(long, 18) && within(middle, 14) && within(short, 8) && within(standardWeight, 20))
    return { tier: 'large_standard', weight: standardWeight, cubicFeet };

  // The two-inch minimum affects billed weight only. Girth and storage use the actual edges.
  const billedVolume = multiply(long, multiply(ratMax(middle, ratio(2)), ratMax(short, ratio(2))));
  const dimensional = divide(billedVolume, ratio(139));
  const chargeable = ratMax(pounds, dimensional);
  const lengthPlusGirth = add(long, multiply(ratio(2), add(middle, short)));
  const fits = (row) =>
    within(chargeable, row.max_weight_lb) &&
    within(long, row.max_longest_in) &&
    within(lengthPlusGirth, row.max_length_plus_girth_in);
  const bulky = BULKY_2027_TIERS.find(
    (row) => fits(row) && within(middle, row.max_median_in) && within(short, row.max_shortest_in)
  );
  const rule = bulky ?? OVERSIZE_2027_TIERS.find(fits);
  if (!rule) return null;
  const weight = rule.unit_weight_only ? pounds : chargeable;
  return { tier: rule.size_tier, bulky: Boolean(bulky), rule, weight, dimensional, cubicFeet, middle, short };
}

// Official Amazon Seller Central US Bulky Non-SIPP Packaging Service Fee (GFGVB6C7ZF38285W, by dimensional weight):
const BULKY_NON_SIPP_PACKAGING_FEE_BY_DIM_LB = Object.freeze([
  Object.freeze({ max_dim_lb: 5, fee_usd: 1.51 }),
  Object.freeze({ max_dim_lb: 10, fee_usd: 1.68 }),
  Object.freeze({ max_dim_lb: 15, fee_usd: 1.97 }),
  Object.freeze({ max_dim_lb: 20, fee_usd: 2.6 }),
  Object.freeze({ max_dim_lb: 25, fee_usd: 2.92 }),
  Object.freeze({ max_dim_lb: 30, fee_usd: 3.47 }),
  Object.freeze({ max_dim_lb: 35, fee_usd: 3.6 }),
  Object.freeze({ max_dim_lb: 40, fee_usd: 3.78 }),
  Object.freeze({ max_dim_lb: 45, inclusive_upper: false, fee_usd: 3.8 }),
  Object.freeze({ max_dim_lb: Infinity, fee_usd: 4.04 }),
]);

function bulkyPackaging(dimensional) {
  const row = BULKY_NON_SIPP_PACKAGING_FEE_BY_DIM_LB.find((bracket) =>
    bracket.inclusive_upper === false
      ? ratCmp(dimensional, ratio(bracket.max_dim_lb)) < 0
      : within(dimensional, bracket.max_dim_lb)
  );
  return row?.fee_usd;
}

function oversizeHandling({ middle, short, tier }) {
  const rule = OVERSIZE_HANDLING_2027_FEES[tier];
  const flat = ratCmp(short, ratio(4)) < 0 && ratCmp(middle, ratio(25)) >= 0;
  const overhang = ratCmp(middle, ratio(43)) > 0;
  return round((flat ? rule.flat_product_usd : 0) + (overhang ? rule.overhang_usd : 0));
}

function standardRates({ ounces, weight }, band, dangerous, shoes) {
  const returns = APPAREL_SHOES_STANDARD_RETURNS_2027;
  if (ounces) {
    const read = (rows) => rows.find((row) => within(ounces, row.max_oz));
    const fee = read(dangerous ? SMALL_STANDARD_DG_2027_OZ : SMALL_STANDARD_2027_OZ);
    const refund = read(shoes ? returns.small_standard_oz : SMALL_STANDARD_2027_OZ);
    return { base: fee?.[band], perReturnUsd: refund?.return_fee };
  }
  if (within(weight, 3)) {
    const read = (rows) => rows.find((row) => within(weight, row.max_lb));
    const fee = read(dangerous ? LARGE_STANDARD_DG_2027_LB : LARGE_STANDARD_2027_LB);
    const refund = read(shoes ? returns.large_standard_lb : LARGE_STANDARD_2027_LB);
    return { base: fee?.[band], perReturnUsd: refund?.return_fee };
  }
  const steps = extraSteps(weight, 3, 4n);
  const fee = dangerous ? LARGE_STANDARD_DG_OVER_3LB : LARGE_STANDARD_OVER_3LB;
  const refund = shoes ? returns.large_standard_over_3lb : LARGE_STANDARD_OVER_3LB;
  const extraReturn = shoes
    ? extraSteps(weight, 3, 2n) * refund.return_step_usd_per_half_lb
    : steps * refund.return_step_usd;
  return {
    base: round(fee[band] + steps * fee.step_usd),
    perReturnUsd: round(refund.return_base_usd + extraReturn),
  };
}

function bulkyOrOversizeRates(box, band, dangerous) {
  const { tier, weight, rule, bulky } = box;
  if (bulky) {
    const fee = dangerous ? BULKY_DG_2027_TIERS[tier] : rule;
    const refund = BULKY_RETURNS_2027_RULE;
    const steps = extraSteps(weight, 1);
    return {
      base: round(fee[band] + steps * fee.step_usd_per_lb_over_1),
      perReturnUsd: round(refund.base_first_lb_usd + steps * refund.step_usd_per_lb_over_1),
    };
  }
  const fee = dangerous ? OVERSIZE_DG_2027_TIERS[tier] : rule;
  const refund = OVERSIZE_RETURNS_2027_TIERS[tier];
  return {
    base: round(fee[band] + extraSteps(weight, fee.base_threshold_lb) * fee.step_usd_per_lb),
    perReturnUsd: round(refund.base_usd + extraSteps(weight, refund.base_threshold_lb) * refund.step_usd_per_lb),
  };
}

function storageCost(box, dangerous) {
  const card = dangerous ? DG_STORAGE_2027_RATES : null;
  const rate = box.rule
    ? (card?.bulky_and_oversize ?? BULKY_STORAGE_2027_RATES)
    : (card?.standard ?? STORAGE_2027_RATES);
  const months = divide(ratio(policy.average_inventory_days), ratio(policy.monthly_sales_days_basis));
  return decimal(multiply(multiply(box.cubicFeet, ratio(rate.off_peak)), months));
}

export function couponFeeUsd(saleUsd) {
  const variable = multiply(ratio(saleUsd), ratio(policy.coupon_2027_redemption_variable_fraction));
  const campaign = divide(ratio(policy.coupon_2027_campaign_flat_usd_per_100), ratio(100));
  return decimal(add(variable, campaign));
}

// Called with a validated package. No caller-supplied fee, season, routing or coupon overrides.
export function lookupScenarioFees2027(facts, listUsd, canonicalCategory) {
  const { dangerousGoods = false, shoes = false, returnRate, feeCategory } = facts;
  if (typeof dangerousGoods !== 'boolean' || typeof shoes !== 'boolean') return { missing: ['feeClass'] };
  const box = classify(facts.package);
  if (!box) return { missing: ['package'] };
  const shoeReturns = shoes || canonicalCategory === 'Footwear' || canonicalCategory === 'Clothing and Accessories';
  const threshold = shoeReturns ? null : lookupVerified2027ReturnThreshold(feeCategory)?.threshold;
  if (threshold === undefined) return { missing: ['returnThreshold'] };

  const low = listUsd < policy.fba_2027_price_band_low_max_usd;
  const lowExcluded = low && !isCategoryLowPriceEligible2027(feeCategory);
  let band = listUsd > policy.fba_2027_price_band_mid_max_usd ? 'over_50' : '10_to_50';
  if (low && !lowExcluded) band = 'under_10';
  const { base, perReturnUsd } = box.rule
    ? bulkyOrOversizeRates(box, band, dangerousGoods)
    : standardRates(box, band, dangerousGoods, shoeReturns);
  const specialHandlingUsd = box.rule && !box.bulky ? oversizeHandling(box) : 0;
  const packaging = box.bulky ? bulkyPackaging(box.dimensional) : 0;
  if (![base, perReturnUsd, specialHandlingUsd, packaging].every(Number.isFinite)) return { missing: ['feeBracket'] };
  const withFuel = round(base * policy.fba_2027_fuel_multiplier);
  const excess = shoeReturns ? returnRate : Math.max(0, round(returnRate - threshold));

  // Amazon-optimized placement is paired with at least five identical cartons
  // to multiple warehouses at the approved Kaiqi nationwide rate. Oversize is exempt.
  const nationwide = policy.kaiqi_nationwide_sea_truck_base_cny_per_kg;
  if (
    (!box.rule || box.bulky) &&
    !(policy.amazon_optimized_min_cartons >= 5 && nationwide >= KAIQI_VERIFIED_5HUB_MIN_BLENDED_CNY_PER_KG)
  )
    return { missing: ['placement'] };
  let version = metadata.version;
  if (box.bulky) version = 'US-FBA-2027-nonpeak-bulky4-v1';
  if (dangerousGoods || (box.rule && !box.bulky) || (!box.rule && lowExcluded)) version = metadata.unified_version;

  return {
    fees: {
      fulfillmentUsd: round(withFuel + packaging + specialHandlingUsd),
      storageUsd: storageCost(box, dangerousGoods),
      placementUsd: 0,
      excessReturnsUsd: round(excess * perReturnUsd),
    },
    returnThreshold: threshold,
    perReturnUsd,
    specialHandlingUsd,
    tier: box.tier,
    band,
    version,
  };
}
