import { isDeepStrictEqual } from 'node:util';
import { BUSINESS_THRESHOLDS as policy } from '../src/business-thresholds.mjs';
import { lookupScenarioFees2027, couponFeeUsd } from '../src/fba-calculator.mjs';
import {
  FBA_2027_DEFAULT_OFF_PEAK_WINDOW as sales,
  FBA_2027_DEFAULT_OFF_PEAK_STORAGE_WINDOW as storage,
  FBA_2027_DEFAULT_INBOUND_WINDOW as inbound,
  lookupPublishedReferralAtPrice2027,
  netReferral,
  collectionFromDisbursement,
} from '../src/rates/index.mjs';
import {
  toBigRat as ratio,
  addBigRat as add,
  subBigRat as subtract,
  mulBigRat as multiply,
  divBigRat as divide,
  ratToNumber,
  ratCmp,
  ratMax,
  ceilDivBig,
} from '../src/utils/rational.mjs';
import { nonemptyStr as text } from '../src/utils/objects.mjs';
import { kaiqiProductCharge } from './fees/kaiqi.mjs';
import { validPackage, supported, unsupportedFees, listingAllowed } from './fees/evidence.mjs';

export { costFacts } from './fees/evidence.mjs';

const positive = (value) => Number.isFinite(value) && value > 0;
const asText = (value) => value.n + '/' + value.d;

// Only the observed referral fraction is used for the proposed private label.
// The 2027 fee table supplies a floor. A cent-rounded match retains the published rate.
function referralRate(asin, saleUsd, schedule, observations) {
  if (!schedule || !text(asin)) return null;
  const observedFees = new Set();
  for (const row of [observations].flat()) {
    if (row?.asin === asin && row.saleUsd === saleUsd && supported(row.evidence) &&
        positive(row.feeUsd) && row.feeUsd < saleUsd) observedFees.add(row.feeUsd);
  }
  if (observedFees.size !== 1) return null;
  const [observed] = observedFees;
  const floor = schedule.schedule.type === 'flat' ? schedule.schedule.rate : schedule.effective_rate;
  return Math.round(observed * 100) === Math.round(saleUsd * floor * 100) ? floor : Math.max(floor, observed / saleUsd);
}

// Steady-state stock, independent of the first order's actual size. No China
// parcel freight or small test-shipment penalties enter this replenishment model.
function freight(pkg, supplement, fx) {
  const cm3 = pkg.cm.map(ratio).reduce(multiply);
  const volume = divide(cm3, ratio(policy.freight_a4_volumetric_divisor));
  const weight = ratMax(volume, ratio(pkg.kg));
  const base = policy.kaiqi_nationwide_sea_truck_base_cny_per_kg;
  const bond = policy.kaiqi_carrier_bond_cny_per_kg;
  const cnyPerKg = base + bond + supplement.rate;
  const sets = divide(ratio(policy.freight_a4_small_shipment_threshold_kg), weight);
  return {
    amount: divide(multiply(weight, ratio(cnyPerKg)), fx),
    detail: {
      base,
      bond,
      supplement,
      cnyPerKg,
      actualKg: pkg.kg,
      volumeKg: ratToNumber(volume),
      billedKg: ratToNumber(weight),
      setsPerDestinationFor50Kg: Number(ceilDivBig(sets.n, sets.d)),
    },
  };
}

function validCoupon(coupon, saleUsd) {
  if (coupon == null) return true;
  if (coupon.unknown === true) return coupon.listUsd == null && coupon.evidence == null;
  if (!positive(coupon.listUsd) || coupon.listUsd <= saleUsd) return false;
  const points = Array.isArray(coupon.evidence) ? coupon.evidence : [coupon.evidence];
  return points.length > 0 && points.every((point) => supported(point?.ref ?? point));
}

export function cost(saleUsd, goodsCnyPerSet, facts = {}, coupon = null) {
  return scenarioCost({ saleUsd, coupon }, facts)({ goodsCnyPerSet });
}

// An upper bound before procurement. No quote, contribution or scoreable offer.
export function goodsBound(saleUsd, facts = {}, coupon = null) {
  return scenarioCost({ saleUsd, coupon }, facts)();
}

// One price and its coupon, local to this investigation. A heavier parcel
// has its own tariff. Both margins must still be checked for each quote.
export function scenarioCost({ saleUsd, coupon = null }, facts) {
  facts ??= {};
  const current = {};
  const alternate = {};
  return (quote) => {
    const original = calculate(saleUsd, facts, coupon, quote, current);
    if (original.missing) return original;
    const { headhaul, fees, tariff, ...result } = original;
    if (quote) result.fees = fees;
    const { weightConflict: conflict, alternativePackage, package: pkg } = facts;
    if (conflict == null && alternativePackage == null) return result;

    // The item's net weight can expose a fee change, but cannot establish a new parcel weight.
    const comparable =
      conflict?.asin === pkg.asin &&
      conflict.packageKg === pkg.kg &&
      positive(conflict.itemKg) &&
      conflict.itemKg > pkg.kg &&
      supported(conflict.evidence) &&
      text(conflict.field) &&
      isDeepStrictEqual(alternativePackage, { ...pkg, kg: conflict.itemKg });
    const heavier = comparable
      ? calculate(saleUsd, { ...facts, package: alternativePackage }, coupon, quote, alternate)
      : { missing: ['alternativePackage'] };
    const feesChanged = heavier.missing
      ? null
      : ratCmp(headhaul, heavier.headhaul) !== 0 || Object.keys(fees).some((key) => fees[key] !== heavier.fees[key]);
    const bracketChanged = heavier.missing ? null : !isDeepStrictEqual(tariff, heavier.tariff);
    const floorChanged = heavier.missing ? null : original.meetsFloor !== heavier.meetsFloor;
    const summary = ({ margin, costRoomUsd, meetsFloor, fees, missing }) =>
      missing ? { missing } : { margin, costRoomUsd, meetsFloor, fees };
    const weightConflict = { ...conflict, feesChanged, bracketChanged, floorChanged,
      original: summary(original), heavier: summary(heavier) };
    const usable = conflict?.displayMatch === true && bracketChanged === false && floorChanged === false;
    return usable ? { ...result, weightConflict } : { missing: ['weightConflict'], weightConflict };
  };
}

function calculate(saleUsd, facts, coupon, quote, parcel) {
  const invalidGoods = quote && !positive(quote.goodsCnyPerSet);
  if (!invalidGoods && parcel.project) return parcel.project(quote);
  const { asin, fx, returnRate, returnEvidence, materialClasses, restriction, feeCategory } = facts;
  const missing = [];
  if (!text(asin)) missing.push('asin');
  if (!positive(saleUsd)) missing.push('saleUsd');
  if (invalidGoods) missing.push('goodsCnyPerSet');
  if (!validPackage(facts.package, asin)) missing.push('package');
  if (
    !positive(fx?.cnyPerUsd) ||
    !text(fx.source) ||
    !text(fx.observedAt) ||
    !Number.isFinite(Date.parse(fx.observedAt))
  )
    missing.push('fx');
  if (
    !Number.isFinite(returnRate) ||
    returnRate < 0 ||
    returnRate >= 1 ||
    !supported(returnEvidence) ||
    (returnEvidence?.value != null && returnEvidence.value !== returnRate)
  )
    missing.push('returnRate');
  if (
    restriction?.asin !== asin ||
    !supported(restriction?.evidence) ||
    !(listingAllowed(restriction) || restriction.status === 'prohibited')
  )
    missing.push('restriction');
  else if (restriction.status === 'prohibited') return { prohibited: true, missing: ['prohibited'] };
  const supplement = Array.isArray(materialClasses) && kaiqiProductCharge(materialClasses);
  if (!supplement) missing.push('materialClasses');
  const schedule = lookupPublishedReferralAtPrice2027(feeCategory, saleUsd);
  if (!schedule) missing.push('feeCategory');
  const rate = referralRate(asin, saleUsd, schedule, facts.referral);
  if (schedule && !rate) missing.push('referral');
  const issue = unsupportedFees(facts);
  if (issue) missing.push(issue);
  if (facts.coupon != null || !validCoupon(coupon, saleUsd)) missing.push('coupon');
  if (missing.length) return { missing };
  const table = lookupScenarioFees2027(facts, coupon?.listUsd ?? saleUsd, schedule.canonical_category);
  if (table.missing) return table;
  const commission = netReferral({
    price_usd: saleUsd,
    refund_fraction: returnRate,
    referral_fraction: rate,
    minimum_referral_usd: schedule.schedule.minimum_fee_usd ?? 0,
    refund_admin_fraction: 0.2,
    refund_admin_cap_usd: 5,
  });
  // Unknown coupon history permits a price estimate without a coupon deduction.
  // Keep the fee explicitly unknown in the result, separate from confirmed absence.
  const couponUsd = coupon?.unknown === true ? null : coupon ? couponFeeUsd(saleUsd) : 0;
  const { fees, ...tariffBasis } = table;
  const deductions = [commission.net_usd, ...Object.values(fees)];
  if (couponUsd != null) deductions.push(couponUsd);
  const price = ratio(saleUsd);
  const revenue = multiply(price, subtract(ratio(1), ratio(returnRate)));
  const payout = collectionFromDisbursement({
    net_revenue_usd: ratToNumber(revenue),
    amazon_deductions_usd: deductions,
    rate: policy.collection_rate,
  });
  const exchange = ratio(fx.cnyPerUsd);
  const shipping = freight(facts.package, supplement, exchange);
  const expenses = [...deductions, payout.collection_usd].map(ratio).reduce(add, shipping.amount);
  const beforeGoods = subtract(revenue, expenses);
  const floor = multiply(revenue, ratio(policy.pre_ad_margin_floor));
  const ads = multiply(price, ratio(policy.ad_sensitivity_fraction));
  const maxGoodsCnyPerSet = ratToNumber(multiply(subtract(beforeGoods, floor), exchange));
  parcel.project = (quote) => {
    const goods = quote && divide(ratio(quote.goodsCnyPerSet), exchange);
    const contribution = quote ? subtract(beforeGoods, goods) : beforeGoods;
    const margin = divide(contribution, revenue);
    const available = subtract(contribution, floor);
    const result = {
      saleUsd,
      margin: ratToNumber(margin),
      costRoomUsd: ratToNumber(available),
      meetsFloor: available.n >= 0n,
      maxGoodsCnyPerSet,
      headhaul: shipping.amount,
      tariff: table,
      fees: {
        referralNetUsd: commission.net_usd,
        ...fees,
        couponUsd,
        collectionUsd: payout.collection_usd,
        headhaulUsd: ratToNumber(shipping.amount),
      },
    };
    if (!quote) return result;
    return {
      ...result,
      coupon,
      goodsCnyPerSet: quote.goodsCnyPerSet,
      returnRate,
      netRevenueUsd: ratToNumber(revenue),
      contributionUsd: ratToNumber(contribution),
      exact: { margin: asText(margin), contributionUsd: asText(contribution) },
      afterAdsMargin: ratToNumber(divide(subtract(contribution, ads), revenue)),
      fees: { ...result.fees, goodsUsd: ratToNumber(goods) },
      basis: {
        fx,
        feeCategory,
        referralRate: rate,
        refundAdministrationUsd: commission.administration_usd,
        estimatedPayoutUsd: payout.estimated_disbursement_usd,
        collectionRate: policy.collection_rate,
        headhaul: { ...shipping.detail, supplement: { ...supplement } },
        ...tariffBasis,
        sales,
        storage,
        inbound,
        storageDays: policy.average_inventory_days,
      },
    };
  };
  return parcel.project(quote);
}
