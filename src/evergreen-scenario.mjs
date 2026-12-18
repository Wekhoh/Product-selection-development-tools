import { BARE_GOODS_DISCLOSURE_ZH, BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { applyScenarioCalculation, calculateEconomics } from './economics.mjs';
import {
  FBA_2027_DEFAULT_OFF_PEAK_STORAGE_WINDOW,
  FBA_2027_DEFAULT_OFF_PEAK_WINDOW,
  classifySizeTier2027,
  computeHeadhaulWithA4Rules,
  lookupScenarioFees2027,
  lookupUnifiedFulfillmentFee2027,
  resolveEffectivePricing,
} from './fba-calculator.mjs';
import { assertPlainObject, finite } from './utils/objects.mjs';
import { kaiqiProductCharge } from './rates/index.mjs';

const IN_TO_CM = 2.54;
const LB_TO_KG = 0.45359237;
const round4 = v => Number(v.toFixed(4));
const round6 = v => Number(v.toFixed(6));

function nearFbaTierLimit(pkg, tier, fee, feeInput) {
  // A package exactly one inch or a quarter pound below a published limit also needs a sample check.
  for (const [field, allowance] of [['length_in', 1], ['width_in', 1], ['height_in', 1], ['unit_weight_lb', 0.25]]) {
    const limit = pkg[field] + allowance;
    const larger = { ...pkg, [field]: limit + Number.EPSILON * limit };
    if (classifySizeTier2027(larger).size_tier !== tier) return true;
    if (field === 'unit_weight_lb' && lookupUnifiedFulfillmentFee2027({ ...feeInput, pkg: larger }).total_usd > fee.total_usd) return true;
  }
  return false;
}

/**
 * Normalize package dimensions & unit weight across imperial (`pkg`) and metric (`pkg_cm`),
 * returning both `{ pkg, pkg_cm }`.
 */
export function normalizePackageImperialAndMetric(rawPkgInput) {
  assertPlainObject(rawPkgInput, 'pkg input');
  const hasImperial = finite(rawPkgInput.length_in) && finite(rawPkgInput.width_in) && finite(rawPkgInput.height_in);
  const hasMetric = finite(rawPkgInput.length_cm) && finite(rawPkgInput.width_cm) && finite(rawPkgInput.height_cm);
  if (!hasImperial && !hasMetric) {
    throw new TypeError('Package input requires { length_in, width_in, height_in } or { length_cm, width_cm, height_cm }.');
  }
  if (hasImperial && hasMetric) {
    for (const axis of ['length', 'width', 'height']) {
      const inches = rawPkgInput[`${axis}_in`];
      const centimeters = rawPkgInput[`${axis}_cm`];
      if (Math.abs(centimeters - inches * IN_TO_CM) > 0.05) {
        throw new RangeError(`Conflicting imperial and metric package dimensions on ${axis}: ${inches} in vs ${centimeters} cm.`);
      }
    }
  }
  const lengthCm = hasMetric ? rawPkgInput.length_cm : rawPkgInput.length_in * IN_TO_CM;
  const widthCm = hasMetric ? rawPkgInput.width_cm : rawPkgInput.width_in * IN_TO_CM;
  const heightCm = hasMetric ? rawPkgInput.height_cm : rawPkgInput.height_in * IN_TO_CM;
  const lengthIn = hasImperial ? rawPkgInput.length_in : round4(rawPkgInput.length_cm / IN_TO_CM);
  const widthIn = hasImperial ? rawPkgInput.width_in : round4(rawPkgInput.width_cm / IN_TO_CM);
  const heightIn = hasImperial ? rawPkgInput.height_in : round4(rawPkgInput.height_cm / IN_TO_CM);

  const rawLb = rawPkgInput.unit_weight_lb ?? rawPkgInput.weight_lb;
  const rawKg = rawPkgInput.unit_weight_kg ?? rawPkgInput.weight_kg;
  if (!finite(rawLb) && !finite(rawKg)) {
    throw new TypeError('Package input requires unit_weight_lb (or weight_lb) or unit_weight_kg.');
  }
  if (finite(rawLb) && finite(rawKg) && Math.abs(rawKg - rawLb * LB_TO_KG) > 0.02) {
    throw new RangeError(`Conflicting imperial and metric package weight: ${rawLb} lb vs ${rawKg} kg.`);
  }
  const unitWeightKg = finite(rawKg) ? rawKg : rawLb * LB_TO_KG;
  const unitWeightLb = finite(rawLb) ? rawLb : round4(rawKg / LB_TO_KG);
  if (lengthIn <= 0 || widthIn <= 0 || heightIn <= 0 || unitWeightLb <= 0) {
    throw new RangeError('Package dimensions and weight must be strictly positive.');
  }

  const passthroughExtras = {};
  for (const key of ['bare_product_length_mm', 'bare_product_width_mm', 'bare_product_height_mm',
    'bare_product_pkg', 'min_box_wall_clearance_mm', 'packaging_trim_feasibility']) {
    if (rawPkgInput[key] !== undefined && rawPkgInput[key] !== null) {
      passthroughExtras[key] = rawPkgInput[key];
    }
  }
  return {
    pkg: {
      length_in: lengthIn,
      width_in: widthIn,
      height_in: heightIn,
      unit_weight_lb: unitWeightLb,
      ...passthroughExtras,
    },
    pkg_cm: {
      length_cm: round4(lengthCm),
      width_cm: round4(widthCm),
      height_cm: round4(heightCm),
      unit_weight_kg: round4(unitWeightKg),
    },
  };
}

// Signed catalog ledgers round each package to six decimal kg before multiplying
// by the shipment quantity. Reuse that precision for both new kits and imports.
export function catalogHeadhaulSpec(rawHh, officialPkg, effUnits) {
  const actualKg = Number((officialPkg.unit_weight_lb * 0.45359237).toFixed(6));
  const cubicCm = officialPkg.length_in * officialPkg.width_in * officialPkg.height_in * 2.54 ** 3;
  const divisor = rawHh.volumetric_divisor ?? BUSINESS_THRESHOLDS.freight_a4_volumetric_divisor;
  const volKg = Number((cubicCm / divisor).toFixed(6));
  // This is a replacement retail package, not an additional master-carton constraint.
  const updatedHh = { ...rawHh, actual_weight_kg_per_unit: actualKg, chargeable_kg_per_unit: Math.max(actualKg, volKg) };
  for (const field of ['weight_per_carton_kg', 'actual_weight_kg_total', 'cartons', 'carton_cm']) delete updatedHh[field];
  if ('total_actual_weight_kg' in updatedHh) updatedHh.total_actual_weight_kg = Number((actualKg * effUnits).toFixed(6));
  if ('total_volumetric_weight_kg' in updatedHh) updatedHh.total_volumetric_weight_kg = Number((volKg * effUnits).toFixed(6));
  return updatedHh;
}

export function catalogFulfillmentBasis(officialPkg, ful) {
  return `SP-API official pkg (${officialPkg.length_in}x${officialPkg.width_in}x${officialPkg.height_in} in, ${officialPkg.unit_weight_lb} lb) -> 2027 ${ful.size_tier} $${ful.total_usd}`;
}

/**
 * Compute steady-state Kaiqi nationwide multi-warehouse sea-truck headhaul (`>= 5` cartons `$0` placement),
 * strictly enforcing `max(actual weight, volumetric L_cm * W_cm * H_cm / 6000)` via `computeHeadhaulWithA4Rules`.
 */
export function computeSteadyStateVolumetricHeadhaul2027({
  pkg = null,
  pkg_cm = null,
  fx_cny_per_usd,
  order_units = BUSINESS_THRESHOLDS.min_order_units,
  is_wood_or_magnetic = false,
  contains_wood_or_bamboo = false,
  contains_magnet = false,
  material, grade_or_material, kaiqi_product_classes, package_source,
  surcharge_cny_per_kg = null,
  bond_cny_per_kg = BUSINESS_THRESHOLDS.kaiqi_carrier_bond_cny_per_kg,
  carton_count = 10,
  weight_per_carton_kg = null,
} = {}) {
  if (!finite(fx_cny_per_usd) || fx_cny_per_usd <= 0) {
    throw new RangeError('fx_cny_per_usd must be a positive finite number.');
  }
  if (!Number.isSafeInteger(order_units) || order_units < 1) {
    throw new RangeError('order_units must be a positive safe integer.');
  }
  const combinedPkgInput = pkg && pkg_cm ? { ...pkg, ...pkg_cm } : (pkg_cm ?? pkg ?? {});
  const norm = normalizePackageImperialAndMetric(combinedPkgInput);
  const volDivisor = BUSINESS_THRESHOLDS.freight_a4_volumetric_divisor;
  const volKgPerUnit = (norm.pkg_cm.length_cm * norm.pkg_cm.width_cm * norm.pkg_cm.height_cm) / volDivisor;
  const actualKgPerUnit = finite(weight_per_carton_kg) && Number.isInteger(carton_count) && carton_count > 0
    ? (weight_per_carton_kg * carton_count) / order_units
    : norm.pkg_cm.unit_weight_kg;
  const chargeableKgPerUnit = Math.max(actualKgPerUnit, volKgPerUnit);
  const product = kaiqiProductCharge({ is_wood_or_magnetic, contains_wood_or_bamboo, contains_magnet,
    material, grade_or_material, kaiqi_product_classes });
  const effSurcharge = finite(surcharge_cny_per_kg) ? surcharge_cny_per_kg : product.rate;
  const baseRate = BUSINESS_THRESHOLDS.kaiqi_nationwide_sea_truck_base_cny_per_kg;

  const headhaulInput = {
    destination_scope: 'kaiqi_nationwide',
    multi_destination_headhaul_verified: true,
    steady_state_replenishment: true,
    rate_cny_per_kg: baseRate,
    surcharge_cny_per_kg: effSurcharge,
    bond_cny_per_kg,
    order_units,
    carton_count,
    identical_cartons_count: Math.max(BUSINESS_THRESHOLDS.amazon_optimized_min_cartons, carton_count),
    total_actual_weight_kg: round6(actualKgPerUnit * order_units),
    total_volumetric_weight_kg: round6(volKgPerUnit * order_units),
    chargeable_kg_per_unit: round6(chargeableKgPerUnit),
    ...(finite(weight_per_carton_kg) ? { weight_per_carton_kg } : {}),
  };

  const headhaul = package_source === 'sp_api_catalog' && pkg?.is_sp_api_official
    ? catalogHeadhaulSpec(headhaulInput, pkg, order_units) : headhaulInput;
  const a4 = computeHeadhaulWithA4Rules(headhaul, fx_cny_per_usd, order_units, {
    isR59: true,
    steadyStateReplenishment: true,
  });

  return {
    pkg: norm.pkg,
    pkg_cm: norm.pkg_cm,
    actual_kg_per_unit: round6(actualKgPerUnit),
    volumetric_kg_per_unit: round6(volKgPerUnit),
    chargeable_kg_per_unit: round6(chargeableKgPerUnit),
    billed_by_volumetric: volKgPerUnit > actualKgPerUnit + 1e-6,
    rate_cny_per_kg_all_in: round4(baseRate + effSurcharge + bond_cny_per_kg),
    amount_usd: a4.amount_usd,
    product_charge: finite(surcharge_cny_per_kg) ? null : product,
    headhaul_spec: headhaul,
    a4_result: a4,
  };
}

/**
 * Build a complete 2027 off-peak evergreen scenario using canonical volumetric headhaul + `calculateEconomics`.
 */
export function buildCanonicalEvergreenScenario2027(input = {}, { deferCalculation = false } = {}) {
  return buildPriceScenario(input, retailHeadhaul(input), deferCalculation);
}

function retailHeadhaul(unit) {
  return computeSteadyStateVolumetricHeadhaul2027({
    ...unit, is_wood_or_magnetic: Boolean(unit.is_wood_or_magnetic || unit.contains_wood_or_bamboo === true || unit.contains_magnet === true),
  });
}

// Only price-dependent fees vary within a verified kit. Keep each ledger independently editable.
export function buildEvergreenPriceRange2027(unit, prices) {
  const headhaul = retailHeadhaul(unit);
  return prices.map(({ suffix, target_variant_asin, price_usd, offer, is_fee_cliff_breakpoint }) => {
    const input = { ...offer, ...unit, target_variant_asin, price_usd, id: unit.quote_id + '-' + suffix };
    const scenario = buildPriceScenario(input, headhaul, true);
    if (is_fee_cliff_breakpoint) scenario.is_fee_cliff_breakpoint = true;
    return scenario;
  });
}

function buildPriceScenario(input, hh, deferCalculation) {
  const {
    id,
    label = null,
    saleable_unit = '1 complete set',
    quote_id,
    target_variant_asin,
    target_variant_sku = null,
    matched_spec = true,
    pkg = null,
    pkg_cm = null,
    package_source,
    pkg_ref = package_source === 'owner_confirmed_sample' ? 'owner-confirmed-sample-pkg' :
      package_source === 'matched_peer' ? 'amazon-retail-pkg' :
      package_source === 'matched_peer_median' ? 'matched-peer-median-pkg' : 'sp-api-verified-pkg',
    fx_cny_per_usd,
    goods_cny_per_unit,
    accessory_completion,
    order_units = BUSINESS_THRESHOLDS.min_order_units,
    wood_or_magnet_status,
    contains_wood_or_bamboo,
    contains_magnet,
    fba_rate_card_family,
    is_dangerous_goods,
    is_apparel,
    is_shoes,
    is_apparel_or_shoes,
    bare_product_length_mm,
    bare_product_width_mm,
    bare_product_height_mm,
    bare_product_pkg,
    min_box_wall_clearance_mm,
    packaging_trim_feasibility,
    fee_category = 'Everything Else',
    referral_fraction = 0.15,
    return_ratio = null,
    collection_rate = 0.006,
    evidence = [],
    price_note = 'Verified comparable US FBA regular price.',
    freight_advisory_note = '页面裸货价初筛口径',
  } = input;
  const pricing = resolveEffectivePricing(input);
  if (!pricing.valid) throw new TypeError(pricing.reason);
  const price_usd = pricing.net_effective_price_usd;
  const promotion = {};
  for (const key of ['list_price_usd', 'ongoing_coupon_usd', 'ongoing_coupon_pct',
    'prime_exclusive_discount_usd', 'prime_exclusive_discount_pct', 'coupon_campaign_units',
    'coupon_redemption_share', 'include_coupon_campaign_flat']) {
    if (input[key] != null) promotion[key] = input[key];
  }
  if (pricing.has_ongoing_discount) {
    promotion.list_price_usd = pricing.list_price_usd;
    promotion.net_effective_price_usd = price_usd;
  }
  const effShoes = is_shoes === true || fba_rate_card_family === 'shoes';
  const effApparel = !effShoes && (is_apparel === true || fba_rate_card_family === 'apparel');
  const effApparelOrShoes = is_apparel_or_shoes === true || effApparel || effShoes;
  const effDangerousGoods = Boolean(
    is_dangerous_goods ??
    (fba_rate_card_family === 'dangerous_goods' ? true : undefined) ??
    pkg?.is_dangerous_goods ??
    pkg_cm?.is_dangerous_goods,
  );
  const cls = classifySizeTier2027(hh.pkg, {
    is_apparel: effApparel,
    is_shoes: effShoes,
    is_dangerous_goods: effDangerousGoods,
  });
  const feeInput = {
    pkg: hh.pkg,
    price_usd,
    list_price_usd: pricing.list_price_usd,
    has_ongoing_coupon: pricing.ongoing_coupon_usd > 0 || pricing.ongoing_coupon_pct > 0,
    has_prime_discount: pricing.prime_exclusive_discount_usd > 0 || pricing.prime_exclusive_discount_pct > 0,
    fee_category,
    sales_window: FBA_2027_DEFAULT_OFF_PEAK_WINDOW,
    include_fuel_surcharge: true,
    is_sipp: false,
    ...(is_apparel !== undefined || effApparel ? { is_apparel: effApparel } : {}),
    ...(is_shoes !== undefined || effShoes ? { is_shoes: effShoes } : {}),
    ...(is_apparel_or_shoes !== undefined || effApparelOrShoes ? { is_apparel_or_shoes: effApparelOrShoes } : {}),
    ...(effDangerousGoods ? { is_dangerous_goods: true } : {}),
  };
  const { fulfillment: fee, storage, returns } = lookupScenarioFees2027({
    ...feeInput,
    storage_window: FBA_2027_DEFAULT_OFF_PEAK_STORAGE_WINDOW,
    average_inventory_days: BUSINESS_THRESHOLDS.average_inventory_days,
    physical_return_fraction: return_ratio,
  });
  const thr = returns.return_threshold ?? null;
  const retPerUnit = returns.per_return_fee_usd ?? null;
  const excessRetUsd = returns.expected_fee_per_shipped_unit_usd ?? null;
  const goodsUsd = Number((goods_cny_per_unit / fx_cny_per_usd).toFixed(10));
  const nonSippUsd = fee.packaging_service_fee_usd ?? 0;
  const referralTerms = { referral_fraction, refund_admin_fraction: 0.20, refund_admin_cap_usd: 5.0 };
  const publishedFee = {
    status: 'published',
    version: fee.version,
    marketplace: 'US',
    currency: 'USD',
  };
  const fullYearFeeDates = { effective_from: '2027-02-01', effective_through: '2027-12-31', evidence };
  const effBareLengthMm = bare_product_length_mm ?? hh.pkg.bare_product_length_mm;
  const effBareWidthMm = bare_product_width_mm ?? hh.pkg.bare_product_width_mm;
  const effBareHeightMm = bare_product_height_mm ?? hh.pkg.bare_product_height_mm;
  const effBarePkg = bare_product_pkg ?? hh.pkg.bare_product_pkg;
  const effMinClearanceMm = min_box_wall_clearance_mm ?? hh.pkg.min_box_wall_clearance_mm;
  const effTrimFeasibility = packaging_trim_feasibility ?? hh.pkg.packaging_trim_feasibility;
  const catalog = package_source === 'sp_api_catalog' && pkg?.is_sp_api_official;
  const retail = catalog ? pkg : hh.pkg;
  const costLedger = {
    id,
    saleable_unit,
    price_usd,
    ...promotion,
    fx_cny_per_usd,
    pkg: { ...retail },
    packages: [{ ...retail, id: pkg_ref }],
    steady_state_replenishment: true,
    headhaul: { ...hh.headhaul_spec },
    refund_fraction: return_ratio,
    physical_return_fraction: return_ratio,
    return_threshold: thr,
    ...(retPerUnit > 0 ? { per_return_fee_usd: retPerUnit } : {}),
    fee_category,
    ...(is_apparel !== undefined || effApparel ? { is_apparel: effApparel } : {}),
    ...(is_shoes !== undefined || effShoes ? { is_shoes: effShoes } : {}),
    ...(is_apparel_or_shoes !== undefined || effApparelOrShoes ? { is_apparel_or_shoes: effApparelOrShoes } : {}),
    ...(is_dangerous_goods !== undefined || effDangerousGoods ? { is_dangerous_goods: effDangerousGoods } : {}),
    ...(contains_wood_or_bamboo !== undefined ? { contains_wood_or_bamboo } : {}),
    ...(contains_magnet !== undefined ? { contains_magnet } : {}),
    ...(wood_or_magnet_status !== undefined ? { wood_or_magnet_status } : {}),
    ...(effBareLengthMm != null ? { bare_product_length_mm: effBareLengthMm } : {}),
    ...(effBareWidthMm != null ? { bare_product_width_mm: effBareWidthMm } : {}),
    ...(effBareHeightMm != null ? { bare_product_height_mm: effBareHeightMm } : {}),
    ...(effBarePkg != null ? { bare_product_pkg: effBarePkg } : {}),
    ...(effMinClearanceMm != null ? { min_box_wall_clearance_mm: effMinClearanceMm } : {}),
    ...(effTrimFeasibility !== undefined ? { packaging_trim_feasibility: effTrimFeasibility } : {}),
    referral_terms: referralTerms,
    collection_rate,
    assumptions: [
      ...(hh.product_charge?.risk ? [hh.product_charge.risk] : []),
      ...(['sp_api_catalog', 'matched_peer', 'matched_peer_median'].includes(package_source) && nearFbaTierLimit(hh.pkg, cls.size_tier, fee, feeInput)
        ? ['按同行包规估算，距 FBA 尺寸或重量分档边界很近，请拿样或问厂核对带包装尺寸和重量。'] : []),
      `包装规格 ${pkg_ref}（${hh.pkg_cm.length_cm}×${hh.pkg_cm.width_cm}×${hh.pkg_cm.height_cm} cm，实重 ${hh.actual_kg_per_unit} kg / 材积重 ${hh.volumetric_kg_per_unit} kg -> 计费重 ${hh.chargeable_kg_per_unit} kg，2027 ${cls.size_tier}）。`,
      `稳态补货（>=5箱）凯琦全国多仓海卡 ¥${hh.rate_cny_per_kg_all_in}/kg（含 Bond${hh.product_charge?.label ? "、" + hh.product_charge.label + " ¥" + hh.product_charge.rate + "/kg" : ""}）＋ 2027 Amazon-Optimized $0 入库配置费。`,
    ],
    source_inputs: {
      fx_cny_per_usd,
      goods_cny_per_unit,
      ...(accessory_completion && { accessory_completion }),
      quote_id,
      ...(wood_or_magnet_status !== undefined ? { wood_or_magnet_status } : {}),
    },
    fee_context: {
      marketplace: 'US',
      currency: 'USD',
      package_ref: pkg_ref,
      sales: { ...FBA_2027_DEFAULT_OFF_PEAK_WINDOW },
      storage: { ...FBA_2027_DEFAULT_OFF_PEAK_STORAGE_WINDOW },
      inbound: { ...FBA_2027_DEFAULT_OFF_PEAK_WINDOW },
    },
    lines: [
      {
        id: 'procurement',
        label: accessory_completion ? '主件与小配件补齐估算' : '1688百套常规拿货裸货价',
        status: accessory_completion ? 'estimated' : 'sourced',
        amount_usd: goodsUsd,
        order_units,
        first_order_promotion: false,
        fx_cny_per_usd,
        basis: accessory_completion
          ? `单套裸货 ¥${goods_cny_per_unit}（含配件估算 ¥${accessory_completion.cost_cny_per_set}，待确认）÷ ${fx_cny_per_usd}。`
          : `1688 常规百套裸货价 ¥${goods_cny_per_unit}/套 ÷ ${fx_cny_per_usd}。`,
        evidence,
        components: ['goods', 'ordinary_packaging'],
      },
      {
        id: 'domestic_freight',
        label: '1688百套发广东深圳常规国内运费',
        status: 'not_applicable',
        amount_usd: 0,
        order_units,
        first_order_promotion: false,
        fx_cny_per_usd,
        basis: `${BARE_GOODS_DISCLOSURE_ZH}（${freight_advisory_note}）`,
        evidence,
        components: ['domestic_delivery'],
      },
      {
        id: 'headhaul',
        label: `凯琦全国多仓海卡稳态双清（¥${hh.rate_cny_per_kg_all_in}/kg）`,
        status: hh.amount_usd == null ? 'pending' : 'estimated',
        amount_usd: hh.amount_usd,
        basis: `计费重 ${hh.chargeable_kg_per_unit} kg（${hh.billed_by_volumetric ? '按材积重计费' : '按实重计费'}）× ¥${hh.rate_cny_per_kg_all_in}/kg ÷ ${fx_cny_per_usd}。`,
        evidence,
        components: ['international_freight', 'carrier_bond', 'import_clearance_and_duty', ...(hh.product_charge?.id ? [hh.product_charge.id + '_surcharge'] : [])],
      },
      {
        id: 'referral',
        label: '退款调整后净佣金',
        status: return_ratio == null ? 'pending' : 'estimated',
        amount_usd: null,
        basis: `${(referral_fraction * 100).toFixed(0)}% 平台佣金，扣退款返还并计退款管理费。`,
        evidence,
        components: ['referral_after_refunds', 'refund_administration'],
        fee_basis: {
          ...publishedFee,
          version: 'Amazon US referral & refund admin rule',
          package_ref: pkg_ref,
          ...fullYearFeeDates,
        },
      },
      {
        id: 'fulfillment',
        label: nonSippUsd > 0
          ? `2027 FBA尾程配送费（${cls.size_tier} · 含3.5%燃油＋非SIPP $${nonSippUsd.toFixed(2)}）`
          : `2027 FBA尾程配送费（${cls.size_tier} · 含3.5%燃油）`,
        status: fee.status === 'verified' ? 'sourced' : 'pending',
        amount_usd: fee.total_usd ?? null,
        basis: catalog && fee.status === 'verified' ? catalogFulfillmentBasis(retail, fee) :
          fee.status === 'verified' ? `2027 官方非旺季配送费（${cls.size_tier}，计费重 ${cls.shipping_weight_lb.toFixed(2)} lb）：$${fee.total_usd.toFixed(4)}。` : fee.reason,
        evidence,
        components: ['outbound_fulfillment', 'fuel_surcharge', ...(nonSippUsd > 0 ? ['other_conditional_fees'] : [])],
        fee_basis: {
          ...publishedFee,
          package_ref: pkg_ref,
          effective_from: FBA_2027_DEFAULT_OFF_PEAK_WINDOW.from,
          effective_through: FBA_2027_DEFAULT_OFF_PEAK_WINDOW.through,
          evidence,
        },
      },
      {
        id: 'placement',
        label: '2027 FBA入库配置费（>=5箱Amazon-Optimized免配仓费）',
        status: 'sourced',
        amount_usd: 0,
        basis: '稳态补货 >=5 整箱走 Amazon-Optimized 享 $0 入库配置费。',
        evidence,
        components: ['inbound_placement'],
        fee_basis: {
          ...publishedFee,
          placement_mode: 'amazon_optimized',
          package_ref: pkg_ref,
          ...fullYearFeeDates,
        },
      },
      {
        id: 'storage',
        label: '2027 FBA月度仓储费（45天周转·淡季）',
        status: storage.status === 'verified' ? 'sourced' : 'pending',
        amount_usd: storage.per_unit_usd ?? null,
        basis: storage.status === 'verified' ? `2027 淡季月度仓储费（$${storage.rate_usd_per_cuft_month}/cu ft，${storage.average_inventory_days} 天）：$${storage.per_unit_usd.toFixed(4)}。` : storage.reason,
        evidence,
        components: ['monthly_storage'],
        fee_basis: {
          ...publishedFee,
          package_ref: pkg_ref,
          effective_from: FBA_2027_DEFAULT_OFF_PEAK_STORAGE_WINDOW.from,
          effective_through: FBA_2027_DEFAULT_OFF_PEAK_STORAGE_WINDOW.through,
          months: [1, 2, 3, 4, 5, 6, 7, 8, 9],
          ...(catalog && storage.status === 'verified' ? { cubic_feet_per_unit: storage.cubic_feet,
            rate_usd_per_cuft_month: storage.rate_usd_per_cuft_month, average_inventory_days: storage.average_inventory_days } : {}),
          evidence,
        },
      },
      {
        id: 'returns_processing',
        label: '2027 FBA超额退货处理费',
        status: excessRetUsd == null ? 'pending' : (excessRetUsd === 0 ? 'not_applicable' : 'sourced'),
        amount_usd: excessRetUsd,
        ...(catalog && excessRetUsd != null ? { return_threshold: thr } : {}),
        ...(retPerUnit > 0 ? { per_return_fee_usd: retPerUnit } : {}),
        basis: excessRetUsd == null ? (return_ratio == null ? '缺少类目退货率，处理费待核。' : returns.reason)
          : `类目退货率 ${(return_ratio * 100).toFixed(2)}%，应计退货 ${(returns.excess_return_fraction * 100).toFixed(2)}% × $${retPerUnit.toFixed(2)} = $${excessRetUsd.toFixed(4)}。`,
        evidence,
        components: ['excess_return_processing'],
        fee_basis: {
          ...publishedFee,
          package_ref: pkg_ref,
          fee_category,
          return_threshold: thr,
          ...(retPerUnit > 0 ? { per_return_fee_usd: retPerUnit } : {}),
          ...(effApparelOrShoes ? { is_apparel_or_shoes: true } : {}),
          effective_from: effApparelOrShoes ? '2027-01-15' : '2027-02-01',
          effective_through: '2027-12-31',
          evidence,
        },
      },
      {
        id: 'returns_disposal',
        label: '未知退货处置与货损',
        status: 'deferred',
        amount_usd: null,
        basis: '初评统一与未知退货残值回收成对暂缓为 null。',
        evidence,
        components: ['return_disposition'],
      },
      {
        id: 'collection',
        label: '网易跨境收款费',
        status: [return_ratio, fee.total_usd, storage.per_unit_usd, excessRetUsd].every(finite) ? 'estimated' : 'pending',
        amount_usd: null,
        basis: `Amazon 净打款 × ${(collection_rate * 100).toFixed(2)}%。`,
        evidence,
        components: ['payment_collection'],
      },
      {
        id: 'other_applicable',
        label: '其他适用条件费',
        status: 'not_applicable',
        amount_usd: 0,
        basis: nonSippUsd > 0
          ? `2027 ${cls.size_tier} 非 SIPP $${nonSippUsd.toFixed(2)} 包装服务费已并入配送费。`
          : '无额外条件费用（$0.00）。',
        evidence,
        components: ['other_conditional_fees'],
        fee_basis: {
          ...publishedFee,
          package_ref: pkg_ref,
          ...fullYearFeeDates,
        },
      },
      {
        id: 'recovery_credit',
        label: '未知退货残值回收',
        status: 'deferred',
        amount_usd: null,
        basis: '与退货处置成对暂缓为 null。',
        evidence,
        components: ['inventory_recovery'],
      },
    ],
  };

  const scenario = {
    id,
    label: label ?? `$${price_usd.toFixed(2)} 稳态海卡情景`,
    saleable_unit,
    coherent: true,
    ...promotion,
    quote_id,
    ...(package_source != null ? { package_source } : {}),
    ...(['sp_api_catalog', 'matched_peer'].includes(package_source) && pkg?.asin ? { package_asin: pkg.asin } : {}),
    assumptions: costLedger.assumptions,
    price_anchor: {
      value: price_usd,
      unit: 'USD',
      matched_spec,
      target_variant_asin,
      ...(target_variant_sku ? { target_variant_sku } : {}),
      fulfillment_channel: 'FBA',
      sales_history_supported: true,
      evidence,
      note: price_note,
    },
    cost_ledger: costLedger,
  };
  if (!deferCalculation) {
    const calculated = calculateEconomics(costLedger);
    applyScenarioCalculation(scenario, calculated);
  }
  return scenario;
}
