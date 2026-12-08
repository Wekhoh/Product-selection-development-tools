import { runOptionalStage12LunaTriage } from './pipeline.mjs';
import { factorySearchState, isQuoteBareGoods } from './sourcing-factories.mjs';
import { BARE_GOODS_DISCLOSURE_ZH, BUSINESS_THRESHOLDS, CALCULATOR_1688_FLOOR_PRICE_NAME_ZH } from './business-thresholds.mjs';
import { evaluateEarlyScreen } from './economics.mjs';
import { toBigRat, divBigRat, roundBigRat } from './utils/rational.mjs';
import {
  FBA_2027_DEFAULT_OFF_PEAK_WINDOW,
  FBA_2027_DEFAULT_OFF_PEAK_STORAGE_WINDOW,
  FBA_2027_DEFAULT_INBOUND_WINDOW,
  getFba2027RateTableSnapshot,
  computeOrderPlan,
  estimateGate1A2027,
  evaluatePriceCliff2027,
  evaluateSingleFactoryCompleteKit,
  resolveVerifiedFactoryKey,
  computePackagingRedesignShortlist2027,
  computeIntraBandFeeCliffOffers2027,
  computeHeadhaulWithA4Rules,
  bindSourcingQuotePricingInputs,
  solveMinPriceForMargin2027,
  lookupFulfillmentFee2027,
  lookupBulkyFulfillmentFee2027,
  resolveEffectivePricing,
} from './fba-calculator.mjs';
import { assertNoRawPii, containsSecretToken, sanitizeDiagnosticText } from './contracts.mjs';
import {
  evaluateGate0CategoryBoundary,
  analyzeMainstreamPriceBand,
  resolveAgeDays,
  resolveHolidayPromoReference,
  tightenClusterBands,
} from './price-band.mjs';
import { hasProvenRightsConflictOnCurrentSpec } from './candidate-specification.mjs';

import { finite, nonemptyStr } from './utils/objects.mjs';

const PARITY_TOLERANCE_USD = 0.005;

const FX_TOLERANCE = 1e-6;

const HOLIDAY_PROMO_REASON = 'holiday_or_event_promo_outlier';

const PRICE_WATCH_REASONS = [
  HOLIDAY_PROMO_REASON,
  'launch_spiral_low_price',
  'heavy_coupon_outlier',
  'young_heavy_coupon_outlier',
  'newcomer_le_90d_launch_ref',
  'newcomer_launch_reference',
  'young_newcomer_launch_band_only',
  'unknown_age_excluded_from_mature_band',
  'seed_merged_unverified_regular_price',
  'veteran_clearance_or_war_watch',
  'veteran_keepa_price_unsteady',
  'veteran_missing_keepa_steady_evidence',
  'growth_stage_price_unsteady',
  'growth_missing_keepa_steady_evidence',
  'growth_stage_held_veterans_sufficient',
  'out_of_primary_band_observation_only',
  'excluded_spec_mismatch_or_bare_part',
  'spec_mismatch_or_accessory',
  'bare_part_or_different_spec',
  'multi_pack_or_bundle_variant',
];

const FORWARD_FEE_INPUTS = [
  'pkg', 'fx_cny_per_usd', 'order_units', 'refund_fraction', 'physical_return_fraction',
  'fee_category', 'return_threshold', 'referral_terms', 'referral_schedule', 'headhaul_usd', 'headhaul',
  'headhaul_rate_cny_per_kg', 'headhaul_destination_scope', 'steady_state_replenishment',
  'collection_rate', 'other_applicable_usd', 'other_payee', 'sales_window',
  'storage_window', 'inbound_window', 'average_inventory_days', 'placement_usd',
  'placement_split_option', 'carton_count', 'identical_cartons_count', 'multi_destination_headhaul_verified',
  'is_apparel', 'is_shoes', 'is_apparel_or_shoes',
  'is_dangerous_goods', 'is_sipp', 'sipp_discount_usd',
  'low_price_eligible', 'allow_bulky_2027', 'allow_all_2027_tiers',
  'profile_revision', 'requires_amazon_packaging', 'calculator_verified_override',
  'list_price_usd', 'ongoing_coupon_usd', 'ongoing_coupon_pct', 'coupon_redemption_fee_usd',
  'prime_exclusive_discount_usd', 'prime_exclusive_discount_pct', 'promo_basis_already_net',
  'coupon_campaign_units', 'coupon_redemption_share', 'include_coupon_fee', 'include_coupon_campaign_flat',
];

const ALLOWED_GATE1B_ENTRY_STATUSES = new Set([
  'gate1a_passed',
  'gate1b_queued',
  'gate1b_pending',
  'gate1b_passed',
  'evaluated',
]);

function isQuoteUsableForForm(quote, form, asOfDay) {
  if (!quote || quote.quote_status !== 'verified') return false;
  if (quote.form_id !== form.form_id) return false;
  if (quote.spec_version !== form.spec_version) return false;
  const bareGoods = isQuoteBareGoods(quote);
  if (quote.goods_first_order_promotion !== 0 || (!bareGoods && quote.freight_first_order_promotion !== 0)) return false;
  if (!finite(quote.goods_cny_total) || quote.goods_cny_total <= 0) return false;
  if (quote.domestic_freight_cny_total !== null && quote.domestic_freight_cny_total !== undefined &&
    (!finite(quote.domestic_freight_cny_total) || quote.domestic_freight_cny_total < 0)) return false;
  if (quote.expires_at && quote.expires_at.slice(0, 10) < asOfDay) return false;
  if (evaluateSingleFactoryCompleteKit(quote).is_cross_factory_or_incomplete) return false;
  return true;
}

function deriveOrderPlanFromPersistedQuote(quote) {
  if (quote?.order_plan_json) {
    try {
      const parsed = JSON.parse(quote.order_plan_json);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* fall through */ }
  }
  try {
    const skuLines = JSON.parse(quote.sku_lines_json || '[]');
    if (!Array.isArray(skuLines) || skuLines.length === 0) return null;
    for (const allowRem of [false, true]) {
      const plan = computeOrderPlan({ sku_lines: skuLines, allow_remainder: allowRem, target_sets: quote.actual_sets });
      const qtyMatch = skuLines.every((l, i) => l.ordered_qty === undefined || l.ordered_qty === plan.sku_lines[i]?.ordered_qty);
      if (plan.allocated_sets === quote.actual_sets && qtyMatch) return plan;
    }
    return computeOrderPlan({ sku_lines: skuLines, target_sets: quote.actual_sets });
  } catch {
    return null;
  }
}

function hasTerminalRejectionOrDeferralOnCurrentSpec(form) {
  if (!form) return { blocked: true, reason: 'Form no longer exists.' };
  if (hasProvenRightsConflictOnCurrentSpec(form)) {
    return {
      blocked: true,
      status: 'blocked_rights_conflict',
      preserve_rights_conflict: true,
      reason: 'Form has a proven specific design rights conflict on its current specification.',
    };
  }
  if (form.lifecycle_status === 'gate1a_rejected' || form.lifecycle_status === 'gate1b_rejected' ||
    form.lifecycle_status === 'deferred' || form.effective_lifecycle_status === 'private_mold_reserved') {
    return {
      blocked: true,
      status: form.effective_lifecycle_status === 'private_mold_reserved' ? 'private_mold_reserved' : form.lifecycle_status,
      preserve_rights_conflict: false,
      reason: `Form is currently in terminal/deferred status "${form.effective_lifecycle_status ?? form.lifecycle_status}" on spec v${form.spec_version}.`,
    };
  }
  return { blocked: false, status: null, preserve_rights_conflict: false, reason: null };
}

function resolveScreenHeadhaulUsd(sc) {
  if (!sc || typeof sc !== 'object') return null;
  let objVal = null;
  if (finite(sc.headhaul)) objVal = sc.headhaul;
  else if (sc.headhaul && typeof sc.headhaul === 'object') {
    if (finite(sc.headhaul.amount_usd)) objVal = sc.headhaul.amount_usd;
    else if (finite(sc.headhaul.usd_per_unit)) {
      objVal = sc.headhaul.usd_per_unit + (sc.headhaul.bond_included === true ? 0 : (finite(sc.headhaul.bond_usd_per_unit) ? sc.headhaul.bond_usd_per_unit : 0));
    } else if (finite(sc.fx_cny_per_usd) && sc.fx_cny_per_usd > 0) {
      const a4 = computeHeadhaulWithA4Rules(
        sc.headhaul,
        sc.fx_cny_per_usd,
        finite(sc.order_units) && sc.order_units > 0 ? sc.order_units : 100,
        { isR58: true, isR59: (sc.profile_revision ?? 59) >= 59 },
      );
      if (!a4.missing_surcharge_quote && finite(a4.amount_usd)) {
        objVal = a4.amount_usd;
      }
    }
  }
  const flatVal = finite(sc.headhaul_usd) ? sc.headhaul_usd : null;
  if (objVal !== null && flatVal !== null && Math.abs(objVal - flatVal) > PARITY_TOLERANCE_USD) {
    return Math.min(objVal, flatVal); // conservative lower bound flags parity discrepancy when both conflict
  }
  if (objVal !== null) return objVal;
  if (flatVal !== null) return flatVal;
  if (Array.isArray(sc.lines)) {
    const pos = sc.lines.filter(l => l?.id === 'headhaul' && finite(l.amount_usd) && l.amount_usd >= 0);
    if (pos.length > 0) return pos.reduce((a, l) => a + l.amount_usd, 0);
  }
  return null;
}

function resolveScreenStorageUsd(sc) {
  if (!sc || typeof sc !== 'object') return null;
  if (finite(sc.storage)) return sc.storage;
  if (sc.storage && typeof sc.storage === 'object') {
    if (finite(sc.storage.cubic_feet_per_unit) && finite(sc.storage.rate_usd_per_cuft_month)) {
      const days = finite(sc.storage.average_inventory_days) ? sc.storage.average_inventory_days : 45;
      return sc.storage.cubic_feet_per_unit * sc.storage.rate_usd_per_cuft_month * (days / 30);
    }
    if (finite(sc.storage.usd_per_unit)) return sc.storage.usd_per_unit;
  }
  if (Array.isArray(sc.lines)) {
    const stor = sc.lines.find(l => l?.id === 'storage' && finite(l.amount_usd));
    if (stor) return stor.amount_usd;
  }
  return null;
}

function extractDeclaredScenariosFromGate1A(gate1aRecord) {
  if (Array.isArray(gate1aRecord?.declared_scenarios) && gate1aRecord.declared_scenarios.length > 0) {
    return gate1aRecord.declared_scenarios;
  }
  return (gate1aRecord?.scenarios ?? [])
    .filter(s => !s.price_below_floor && finite(s.price_usd))
    .map((s, idx) => ({
      id: nonemptyStr(s.id) ? s.id.trim() : `scenario-${idx + 1}`,
      operating_period_id: s.operating_period_id ?? null,
      price_usd: s.price_usd,
      fx_cny_per_usd: finite(s.fx_cny_per_usd) ? s.fx_cny_per_usd : (s.estimate?.fx_cny_per_usd ?? null),
      headhaul_usd: finite(s.headhaul_usd) ? s.headhaul_usd : (s.estimate?.components?.headhaul?.amount_usd ?? null),
      fulfillment_usd: s.estimate?.components?.fulfillment?.total_usd ?? null,
      placement_range_usd: s.estimate?.components?.placement?.range_usd ?? (
        finite(s.estimate?.components?.placement?.selected_usd)
          ? [s.estimate.components.placement.selected_usd, s.estimate.components.placement.selected_usd]
          : null
      ),
      storage_per_unit_usd: s.estimate?.components?.storage?.per_unit_usd ?? null,
      price_band: s.estimate?.price_band ?? null,
      sales_window: s.sales_window ?? s.estimate?.sales_window ?? null,
      storage_window: s.storage_window ?? s.estimate?.storage_window ?? null,
    }));
}

/**
 * Authoritatively inject persisted verified 1688 quote costs and exact sku_lines / order plan
 * into an early-screen scenario input, preventing caller builders from forging lower costs
 * or losing BigInt rational exactness from sku_lines[].
 */
function applyAuthoritativeQuoteToScreenInput(rawInput, persistedQuote, orderPlan, pricingInputs, effectiveProfileRevision = 59) {
  let skuLines = [];
  try {
    const parsed = JSON.parse(persistedQuote.sku_lines_json || '[]');
    if (Array.isArray(parsed)) skuLines = parsed;
  } catch { /* ignore */ }

  const sanitizedRaw = { ...rawInput };
  if (persistedQuote.pkg != null) sanitizedRaw.pkg = pricingInputs.pkg;
  if (persistedQuote.fx_cny_per_usd != null) sanitizedRaw.fx_cny_per_usd = pricingInputs.fx_cny_per_usd;
  // Strip any caller-injected nested procurement, conflicting factory identity, or conflicting source_inputs.sku_lines/order_units.
  delete sanitizedRaw.procurement;
  delete sanitizedRaw.factory_id;
  delete sanitizedRaw.supplier_id;
  delete sanitizedRaw.seller_member_id;
  delete sanitizedRaw.company_name;
  delete sanitizedRaw.shop_url;
  if (sanitizedRaw.source_inputs && typeof sanitizedRaw.source_inputs === 'object') {
    const si = { ...sanitizedRaw.source_inputs };
    delete si.sku_lines;
    delete si.order_units;
    delete si.complete_saleable_sets;
    sanitizedRaw.source_inputs = si;
  }

  const resolvedRev = Math.max(59, Number.isInteger(effectiveProfileRevision) ? effectiveProfileRevision : 59);
  const bareGoodsQuote = isQuoteBareGoods(persistedQuote);
  const advisoryDomFreightCny = bareGoodsQuote
    ? (finite(persistedQuote.domestic_freight_advisory_cny_total)
      ? persistedQuote.domestic_freight_advisory_cny_total
      : (finite(persistedQuote.domestic_freight_cny_total) ? persistedQuote.domestic_freight_cny_total : null))
    : null;
  const authoritativeFactory = nonemptyStr(persistedQuote.factory_id)
    ? { factory_id: persistedQuote.factory_id.trim() }
    : {};

  const quoteCostFields = {
    procurement_usd: null,
    ...(bareGoodsQuote ? {
      bare_goods_screening: true,
      domestic_freight_cny_total: null,
      ...(advisoryDomFreightCny !== null ? { domestic_freight_advisory_cny_total: advisoryDomFreightCny } : {}),
    } : {
      bare_goods_screening: false,
      cost_basis: 'landed_domestic_explicit',
      domestic_freight_cny_total: persistedQuote.domestic_freight_cny_total,
    }),
    domestic_freight_cny_per_unit: null,
    domestic_freight_usd: null,
    goods_first_order_promotion: Boolean(persistedQuote.goods_first_order_promotion),
    first_order_promotion: bareGoodsQuote
      ? Boolean(persistedQuote.goods_first_order_promotion)
      : Boolean(persistedQuote.freight_first_order_promotion),
  };

  if (skuLines.length > 0) {
    return {
      ...sanitizedRaw,
      ...authoritativeFactory,
      profile_revision: resolvedRev,
      order_units: persistedQuote.actual_sets,
      target_sets: persistedQuote.actual_sets,
      allow_remainder: Boolean(orderPlan?.mode === 'allow_remainder'),
      sku_lines: skuLines,
      goods_cny_per_unit: null,
      ...quoteCostFields,
    };
  }

  const goodsPerSetRat = divBigRat(toBigRat(persistedQuote.goods_cny_total), toBigRat(persistedQuote.actual_sets));
  const goodsCnyPerUnit = roundBigRat(goodsPerSetRat.n, goodsPerSetRat.d, 10);
  return {
    ...sanitizedRaw,
    ...authoritativeFactory,
    profile_revision: resolvedRev,
    order_units: persistedQuote.actual_sets,
    sku_lines: null,
    goods_cny_per_unit: goodsCnyPerUnit,
    ...quoteCostFields,
  };
}

function resolveScenarioEffectivePrice(sc) {
  const pricing = resolveEffectivePricing(sc ?? {});
  return pricing.valid ? pricing.net_effective_price_usd : (finite(sc?.price_usd) ? sc.price_usd : null);
}

/**
 * Bind Gate 1B scenario inputs strictly against Gate 1A declared scenarios by scenario ID
 * (with safe 1-to-1 price/headhaul fallback only for legacy single-price callers omitting IDs).
 * Rejects omitted losing scenarios, invented prices, FX shifts, cheaper headhaul, and >$0.005 FBA drift.
 */
function bindGate1BScenariosToGate1A(rawScenarios, gate1aRecord) {
  const declared = extractDeclaredScenariosFromGate1A(gate1aRecord);
  if (declared.length === 0) {
    return { valid: true, matches: [], missingDeclared: [], issues: [] };
  }
  const byId = new Map(declared.map(d => [d.id, d]));
  const usedIds = new Set();
  const matches = new Array(rawScenarios.length).fill(null);
  const issues = [];

  // Pass 1: exact ID matching.
  for (let i = 0; i < rawScenarios.length; i++) {
    const sc = rawScenarios[i];
    const sid = nonemptyStr(sc?.id) ? sc.id.trim() : null;
    if (sid && byId.has(sid)) {
      if (usedIds.has(sid)) {
        issues.push(`Duplicate Gate 1B scenario id "${sid}".`);
        continue;
      }
      usedIds.add(sid);
      matches[i] = byId.get(sid);
    }
  }

  // Pass 2: fallback match for callers omitting declared scenario IDs (never lets 1 scenario satisfy 2 declared scenarios).
  for (let i = 0; i < rawScenarios.length; i++) {
    if (matches[i]) continue;
    const sc = rawScenarios[i];
    const effPrice = resolveScenarioEffectivePrice(sc);
    const scHeadhaul = resolveScreenHeadhaulUsd(sc);
    const candidates = declared.filter(d =>
      !usedIds.has(d.id) &&
      finite(effPrice) &&
      Math.abs(effPrice - d.price_usd) <= PARITY_TOLERANCE_USD,
    );
    let chosen = null;
    if (candidates.length === 1) {
      chosen = candidates[0];
    } else if (candidates.length > 1) {
      let narrowed = candidates;
      const scSalesWin = sc?.fee_context?.sales ?? sc?.sales_window ?? null;
      if (scSalesWin?.from && scSalesWin?.through) {
        const byWin = narrowed.filter(d => d.sales_window?.from === scSalesWin.from && d.sales_window?.through === scSalesWin.through);
        if (byWin.length >= 1) narrowed = byWin;
      }
      if (narrowed.length > 1 && finite(scHeadhaul)) {
        const exactH = narrowed.filter(d => finite(d.headhaul_usd) && Math.abs(scHeadhaul - d.headhaul_usd) <= PARITY_TOLERANCE_USD);
        if (exactH.length >= 1) narrowed = exactH;
      }
      const scStor = resolveScreenStorageUsd(sc);
      if (narrowed.length > 1 && finite(scStor)) {
        const exactS = narrowed.filter(d => finite(d.storage_per_unit_usd) && Math.abs(scStor - d.storage_per_unit_usd) <= PARITY_TOLERANCE_USD);
        if (exactS.length >= 1) narrowed = exactS;
      }
      if (narrowed.length >= 1 && (narrowed.length < candidates.length || finite(scHeadhaul) || finite(scStor))) {
        chosen = narrowed[0];
      }
    }
    if (!chosen) {
      issues.push(
        `Gate 1B scenario #${i + 1} (${sc?.id ?? 'unnamed'}, $${effPrice ?? sc?.price_usd}) does not match any remaining Gate 1A declared scenario (${declared.map(d => `${d.id}@$${d.price_usd}`).join(', ')}).`,
      );
      continue;
    }
    usedIds.add(chosen.id);
    matches[i] = chosen;
  }

  // Verify tight parity on every matched scenario.
  for (let i = 0; i < rawScenarios.length; i++) {
    const sc = rawScenarios[i];
    const decl = matches[i];
    if (!decl) continue;
    const effPrice = resolveScenarioEffectivePrice(sc);
    if (!finite(effPrice) || Math.abs(effPrice - decl.price_usd) > PARITY_TOLERANCE_USD) {
      issues.push(`Scenario "${decl.id}": Gate 1B payable price ($${effPrice}) conflicts with Gate 1A declared price ($${decl.price_usd}).`);
    }
    if (finite(sc.fx_cny_per_usd) && finite(decl.fx_cny_per_usd) && Math.abs(sc.fx_cny_per_usd - decl.fx_cny_per_usd) > FX_TOLERANCE) {
      issues.push(`Scenario "${decl.id}": Gate 1B fx_cny_per_usd (${sc.fx_cny_per_usd}) conflicts with Gate 1A declared FX (${decl.fx_cny_per_usd}).`);
    }
    const scHeadhaul = resolveScreenHeadhaulUsd(sc);
    if (finite(scHeadhaul) && finite(decl.headhaul_usd) && scHeadhaul < decl.headhaul_usd - PARITY_TOLERANCE_USD) {
      issues.push(`Scenario "${decl.id}": Gate 1B headhaul ($${scHeadhaul}) is below Gate 1A declared headhaul ($${decl.headhaul_usd}).`);
    }
    if (finite(sc.fulfillment_usd) && finite(decl.fulfillment_usd) && Math.abs(sc.fulfillment_usd - decl.fulfillment_usd) > PARITY_TOLERANCE_USD) {
      issues.push(`Scenario "${decl.id}" ($${effPrice}): Gate 1B fulfillment_usd ($${sc.fulfillment_usd}) conflicts with Gate 1A verified 2027 FBA tier ($${decl.fulfillment_usd}, band ${decl.price_band}).`);
    }
    if (finite(decl.coupon_fee_usd) && decl.coupon_fee_usd > 0) {
      if (sc.include_coupon_fee === false) {
        issues.push(`Scenario "${decl.id}" ($${effPrice}): Gate 1B cannot suppress Gate 1A declared ongoing coupon redemption fee ($${decl.coupon_fee_usd}) via include_coupon_fee: false.`);
      }
      const scHasCouponFields = (finite(sc.ongoing_coupon_usd) && sc.ongoing_coupon_usd > 0) ||
        (finite(sc.ongoing_coupon_pct) && sc.ongoing_coupon_pct > 0) ||
        (finite(sc.coupon_redemption_fee_usd) && sc.coupon_redemption_fee_usd >= decl.coupon_fee_usd - PARITY_TOLERANCE_USD);
      const scExplicitAmazonOther = (sc.other_payee === 'amazon' || sc.coupon_fee_already_in_other === true) && finite(sc.other_applicable_usd)
        ? sc.other_applicable_usd
        : null;
      if (!scHasCouponFields && (!finite(scExplicitAmazonOther) || scExplicitAmazonOther < decl.coupon_fee_usd - PARITY_TOLERANCE_USD)) {
        issues.push(`Scenario "${decl.id}" ($${effPrice}): Gate 1B omits Gate 1A declared ongoing coupon redemption fee ($${decl.coupon_fee_usd}); supply ongoing_coupon_usd/ongoing_coupon_pct/coupon_redemption_fee_usd or Amazon other_applicable_usd.`);
      }
    }
    if (finite(sc.placement_usd) && Array.isArray(decl.placement_range_usd) && decl.placement_range_usd.length === 2) {
      const [lo, hi] = decl.placement_range_usd;
      if (finite(lo) && finite(hi) && (sc.placement_usd < lo - PARITY_TOLERANCE_USD || sc.placement_usd > hi + PARITY_TOLERANCE_USD)) {
        issues.push(`Scenario "${decl.id}" ($${effPrice}): Gate 1B placement_usd ($${sc.placement_usd}) falls outside Gate 1A verified placement range [$${lo}, $${hi}].`);
      }
    }
    const g1bStorUsd = resolveScreenStorageUsd(sc);
    if (finite(g1bStorUsd) && finite(decl.storage_per_unit_usd) && g1bStorUsd < decl.storage_per_unit_usd - PARITY_TOLERANCE_USD) {
      issues.push(`Scenario "${decl.id}" ($${effPrice}): Gate 1B storage ($${g1bStorUsd.toFixed(4)}) is below Gate 1A verified storage floor ($${decl.storage_per_unit_usd}).`);
    }
  }

  const missingDeclared = declared.filter(d => !usedIds.has(d.id));
  return {
    valid: issues.length === 0,
    matches,
    missingDeclared,
    issues,
  };
}

function collectPrimaryScenariosFromCandidate(inputCand) {
  const econ = inputCand?.economics;
  if (!econ || typeof econ !== 'object') return [];
  if (Array.isArray(econ.operating_periods)) {
    return econ.operating_periods.flatMap(p => (Array.isArray(p?.scenarios) ? p.scenarios : []));
  }
  return Array.isArray(econ.scenarios) ? econ.scenarios : [];
}

function isPeakOperatingContainer(period, scenarios = []) {
  if (Array.isArray(period?.months) && period.months.length > 0) {
    const sorted = [...period.months].sort((a, b) => a - b);
    if (sorted.length === 3 && sorted[0] === 10 && sorted[1] === 11 && sorted[2] === 12) return true;
    if (sorted.length === 4 && sorted[0] === 1 && sorted[1] === 10 && sorted[2] === 11 && sorted[3] === 12) return true;
    return period.months.every(m => Number.isInteger(m) && m >= 10 && m <= 12);
  }
  const firstSales = scenarios.find(s => s?.cost_ledger?.fee_context?.sales?.from)?.cost_ledger?.fee_context?.sales;
  return Boolean(firstSales?.from && firstSales.from >= '2027-10-01');
}

function windowsEqual(a, b) {
  if (!a || !b) return false;
  if (typeof a === 'string' && typeof b === 'string') return a === b;
  return Boolean(a.from && a.through && b.from && b.through && a.from === b.from && a.through === b.through);
}

function buildCliffStressObject(templateLedger, targetPoint, cliff, { id, label, saleableUnit, operatingPeriodId = null }) {
  const stressLedger = structuredClone(templateLedger);
  stressLedger.id = id;
  stressLedger.price_usd = targetPoint.price_usd;
  delete stressLedger.list_price_usd;
  delete stressLedger.net_effective_price_usd;
  delete stressLedger.ongoing_coupon_usd;
  delete stressLedger.ongoing_coupon_pct;
  delete stressLedger.prime_exclusive_discount_usd;
  delete stressLedger.prime_exclusive_discount_pct;
  stressLedger.sensitivity_only = true;
  const fulLine = stressLedger.lines.find(l => l.id === 'fulfillment');
  if (fulLine && finite(targetPoint.fulfillment_usd)) {
    fulLine.amount_usd = targetPoint.fulfillment_usd;
    fulLine.basis = `Gate 1A $50.00 tier-cliff stress comparison ($${targetPoint.price_usd} -> ${targetPoint.price_band})`;
    if (fulLine.fee_basis && typeof fulLine.fee_basis === 'object' && targetPoint.price_band) {
      fulLine.fee_basis.price_band = targetPoint.price_band;
    }
  }
  const refLine = stressLedger.lines.find(l => l.id === 'referral');
  if (refLine && finite(targetPoint.referral_usd)) {
    refLine.amount_usd = targetPoint.referral_usd;
    refLine.basis = `Gate 1A $50.00 tier-cliff referral recalculated at $${targetPoint.price_usd}`;
  }
  const colLine = stressLedger.lines.find(l => l.id === 'collection');
  if (colLine && finite(targetPoint.collection_usd)) {
    colLine.amount_usd = targetPoint.collection_usd;
    colLine.basis = `Gate 1A $50.00 tier-cliff collection recalculated at $${targetPoint.price_usd}`;
  }
  return {
    id,
    label,
    stress_type: 'price_cliff_50',
    ...(operatingPeriodId ? { operating_period_id: operatingPeriodId } : {}),
    saleable_unit: saleableUnit,
    coherent: true,
    assumptions: [
      cliff.sweet_spot_note || `Gate 1A $50.00 FBA 配送费跳档对照（跳幅 +$${cliff.cliff_jump_usd ?? 0}）。`,
    ],
    cost_ledger: stressLedger,
  };
}

export function attachGate1APriceCliffStress(inputCand, gate1aRecord) {
  const cliffScenarios = (gate1aRecord?.scenarios ?? []).filter(s => s?.price_cliff_50?.status === 'verified');
  if (cliffScenarios.length === 0) return;

  const econ = inputCand?.economics;
  if (!econ || typeof econ !== 'object') return;
  const existingStress = Array.isArray(econ.stress_scenarios) ? [...econ.stress_scenarios] : [];
  const existingIds = new Set(existingStress.map(s => s?.id).filter(Boolean));

  const attachForContainer = (templateSc, cliff, periodId = null) => {
    if (!templateSc?.cost_ledger || !Array.isArray(templateSc.cost_ledger.lines)) return;
    const fulLine = templateSc.cost_ledger.lines.find(l => l?.id === 'fulfillment');
    if (fulLine && (fulLine.status === 'pending' || fulLine.amount_usd === null)) return;
    const pts = (cliff.points ?? []).filter(p => (p.price_usd === 49.99 || p.price_usd === 50.00) && p.status === 'verified');
    for (const pt of pts) {
      const suffix = pt.price_usd === 49.99 ? '49-99' : '50-00';
      const stressId = periodId ? `gate1a-price-cliff-${periodId}-${suffix}` : `gate1a-price-cliff-${suffix}`;
      if (existingIds.has(stressId)) continue;
      existingIds.add(stressId);
      existingStress.push(buildCliffStressObject(templateSc.cost_ledger, pt, cliff, {
        id: stressId,
        label: `${periodId ? `[${periodId}] ` : ''}$50 费档甜点压力对照（$${pt.price_usd.toFixed(2)}）`,
        saleableUnit: econ.saleable_unit,
        operatingPeriodId: periodId,
      }));
    }
  };

  if (Array.isArray(econ.operating_periods) && econ.operating_periods.length > 0) {
    for (const period of econ.operating_periods) {
      const pScens = Array.isArray(period?.scenarios) ? period.scenarios : [];
      const templateSc = pScens.find(s => s?.cost_ledger && Array.isArray(s.cost_ledger.lines));
      if (!templateSc) continue;
      const periodSalesWin = period.sales_window ?? templateSc.cost_ledger?.fee_context?.sales ?? null;
      const directMatch = cliffScenarios.find(cs =>
        (period.id && cs.operating_period_id && cs.operating_period_id === period.id) ||
        (periodSalesWin && cs.sales_window && windowsEqual(cs.sales_window, periodSalesWin)) ||
        (period.id && cs.id?.includes(period.id)),
      );
      // NEVER copy non-peak Gate 1A cliff rates onto an Oct-Dec peak period or pending fulfillment panel!
      const isPeak = isPeakOperatingContainer(period, pScens);
      const nonPeakTemplateOk = !isPeak &&
        (!periodSalesWin || (periodSalesWin.from >= '2027-01-15' && periodSalesWin.through <= '2027-10-14'));
      const matchedCliff = directMatch?.price_cliff_50 ??
        (nonPeakTemplateOk ? cliffScenarios.find(cs => !cs.operating_period_id)?.price_cliff_50 : null);
      if (!matchedCliff) continue;
      attachForContainer(templateSc, matchedCliff, period.id ?? 'period');
    }
  } else {
    const primaryScenarios = collectPrimaryScenariosFromCandidate(inputCand);
    const templateSc = primaryScenarios.find(s => s?.cost_ledger && Array.isArray(s.cost_ledger.lines));
    if (templateSc) {
      const tplSalesWin = templateSc.cost_ledger?.fee_context?.sales ?? null;
      const isPeakFlat = isPeakOperatingContainer(null, primaryScenarios) ||
        Boolean(tplSalesWin && tplSalesWin.through > '2027-10-14' && tplSalesWin.from >= '2027-10-01');
      if (!isPeakFlat) {
        attachForContainer(templateSc, cliffScenarios[0].price_cliff_50, null);
      }
    }
  }

  econ.stress_scenarios = existingStress;
}

function projectForwardPricingInputs(scenario) {
  const inputs = Object.fromEntries(
    FORWARD_FEE_INPUTS.filter(key => Object.hasOwn(scenario, key)).map(key => [key, scenario[key]]),
  );
  if (containsSecretToken(inputs)) return null;
  try {
    assertNoRawPii(inputs, 'Gate 1A forward pricing inputs');
  } catch {
    return null;
  }
  return inputs;
}

function computeGate1BForwardPricing(gate1a, quote) {
  const minRetail = gate1a.minimum_price_usd ?? 29.99;
  const floorRat = toBigRat(minRetail);
  const retailFloorCents = Number((floorRat.n * 100n + floorRat.d - 1n) / floorRat.d);
  const lastNonPeakDay = getFba2027RateTableSnapshot().metadata.non_peak_fulfillment_window.through;
  const pricingScenarios = gate1a.forward_pricing_scenarios ?? [];
  const feeInputsById = new Map(pricingScenarios.map(s => [s.id, s.fee_inputs]));
  const discoveryOnly = gate1a.forward_price_discovery_only === true;
  const declarations = discoveryOnly ? pricingScenarios : extractDeclaredScenariosFromGate1A(gate1a);
  const bindings = new Map(declarations.map(declared => [declared.id, bindSourcingQuotePricingInputs(quote, {
    ...declared,
    ...feeInputsById.get(declared.id),
  }, { requireDeclaredPackage: !discoveryOnly })]));
  const quoteBasisIssues = [...bindings].flatMap(([id, binding]) =>
    binding.issue ? [{ id, reason: binding.issue }] : []);
  const skippedPeakIds = [];
  const results = [];
  for (const declared of pricingScenarios) {
    const inputs = declared.fee_inputs;
    if (declared.operating_period_id === 'peak' ||
      (inputs?.sales_window?.through > lastNonPeakDay && inputs.sales_window.through <= '2028-01-14')) {
      skippedPeakIds.push(declared.id);
      continue;
    }
    const binding = bindings.get(declared.id);
    const solution = binding?.issue
      ? { status: 'needs_calculator_verification', reason: binding.issue }
      : inputs
      ? solveMinPriceForMargin2027({ ...inputs, landed_domestic_quote: quote, min_retail_price_usd: minRetail })
      : { status: 'needs_calculator_verification', reason: 'No usable persisted fee inputs for this scenario.' };
    results.push({ declared, solution, binding });
  }

  // Every scenario must support the same payable price. Compare within fee bands so a
  // price just above $50 cannot pass on the strength of a lower-band minimum alone.
  const sharedBandMinima = ['under_10', '10_to_50', 'over_50'].flatMap(band => {
    if (results.length === 0) return [];
    const minima = results.map(({ solution }) => solution.band_solutions?.[band]?.min_price_usd);
    if (!minima.every(finite)) return [];
    const price = Math.max(retailFloorCents / 100, ...minima);
    const inBand = band === 'under_10' ? price < 10 : (band === '10_to_50' ? price <= 50 : true);
    return inBand ? [price] : [];
  });
  const sharedMinimum = quoteBasisIssues.length === 0 && sharedBandMinima.length > 0 ? Math.min(...sharedBandMinima) : null;
  const hasProvenInfeasibleScenario = results.some(({ solution }) => solution.status === 'infeasible');
  const isBareGoodsForward = isQuoteBareGoods(quote) ||
    results.some(({ solution }) => solution?.cost_basis === 'bare_goods_1688');
  return {
    status: sharedMinimum !== null ? 'verified' : (quoteBasisIssues.length === 0 && hasProvenInfeasibleScenario ? 'infeasible' : 'needs_calculator_verification'),
    calculator_name_zh: CALCULATOR_1688_FLOOR_PRICE_NAME_ZH,
    cost_basis: isBareGoodsForward ? 'bare_goods_1688' : 'landed_domestic_explicit',
    ...(isBareGoodsForward ? { bare_goods_disclosure: BARE_GOODS_DISCLOSURE_ZH } : {}),
    advisory_only: true,
    quote_id: quote.quote_id,
    actual_sets: quote.actual_sets,
    margin_floor: 0.30,
    min_retail_price_usd: minRetail,
    feasible_min_price_usd: sharedMinimum,
    min_retail_price_for_30pct_usd: sharedMinimum,
    skipped_peak_scenario_ids: skippedPeakIds,
    ...(quoteBasisIssues.length > 0 ? { quote_basis_issues: quoteBasisIssues } : {}),
    scenario_results: results.map(({ declared, solution, binding }) => ({
      id: declared.id,
      operating_period_id: declared.operating_period_id,
      status: solution.status,
      calculator_name_zh: solution.calculator_name_zh ?? CALCULATOR_1688_FLOOR_PRICE_NAME_ZH,
      ...(solution.cost_basis ? { cost_basis: solution.cost_basis } : {}),
      ...(solution.bare_goods_disclosure ? { bare_goods_disclosure: solution.bare_goods_disclosure } : {}),
      feasible_min_price_usd: solution.feasible_min_price_usd ?? null,
      min_retail_price_for_30pct_usd: solution.feasible_min_price_usd ?? null,
      landed_domestic_cny_per_set: solution.landed_domestic_cny ?? null,
      landed_domestic_usd_per_set: solution.landed_domestic_usd ?? null,
      price_band: solution.price_band ?? null,
      cliff_dead_zone: solution.cliff_dead_zone ?? null,
      ...(binding?.pricing_input_basis ? { pricing_input_basis: binding.pricing_input_basis } : {}),
      ...(solution.reason ? { reason: solution.reason } : {}),
    })),
    ...(results.length === 0 ? { reason: 'No declared non-peak fee scenarios are available for forward pricing.' } : {}),
  };
}

// Persist the market scenarios against the current form specification for quote screening.
function screenMarketScenarios(store, {
  form_id,
  scenarios,
  minimum_price_usd = 29.99,
  specific_rights_conflict = 'unknown',
  strong_date_dependency = 'unknown',
  category_check = null,
  gate0_options = {},
  price_band_analysis = null,
  cluster_bands = null,
  profile_revision = 59,
  allow_forward_price_discovery = false,
} = {}) {
  const form = store.getCandidateForm(form_id);
  if (!form) throw new TypeError(`Unknown form_id for Gate 1A: ${form_id}`);
  if (!finite(minimum_price_usd) || minimum_price_usd < 29.99) {
    throw new TypeError('Gate 1A minimum_price_usd must be a finite number >= 29.99.');
  }
  if (typeof allow_forward_price_discovery !== 'boolean') {
    throw new TypeError('Gate 1A forward pricing options must be booleans.');
  }
  scenarios ??= allow_forward_price_discovery ? [] : null;
  if (!Array.isArray(scenarios) || (scenarios.length === 0 && !allow_forward_price_discovery)) {
    throw new TypeError('Gate 1A requires a nonempty scenarios array.');
  }
  if (![true, false, 'unknown'].includes(specific_rights_conflict)) {
    throw new TypeError('Gate 1A specific_rights_conflict must be true, false, or "unknown".');
  }
  if (![true, false, 'unknown'].includes(strong_date_dependency)) {
    throw new TypeError('Gate 1A strong_date_dependency must be true, false, or "unknown".');
  }

  // Carry forward any previously proven rights conflict on the exact same spec_sha256 when omitted.
  let effectiveRights = specific_rights_conflict;
  if (effectiveRights === 'unknown' && hasProvenRightsConflictOnCurrentSpec(form)) {
    effectiveRights = true;
  }

  const permanentBan = store.reservoir.productExclusionReason(form_id);
  const confirmedDate = strong_date_dependency === true || permanentBan === 'strong_date_dependency';
  const baseMeta = {
    spec_sha256: form.spec_sha256,
    spec_version: form.spec_version,
    specific_rights_conflict_proven: effectiveRights === true,
    ...(confirmedDate ? { strong_date_dependency: true } : {}),
    ...(permanentBan === 'children_product' ? { children_product: true } : {}),
    minimum_price_usd,
    disallow_pre1688_cost_guess_kill: true,
    allow_forward_price_discovery,
    landed_domestic_cap_advisory_only: true,
  };

  // Gate 0 category boundary check (fixed non-overridable children's exclusion + configurable red-ocean defaults).
  const gate0Input = {
    title: [form.label, form.core_form, form.buyer_task].filter(Boolean).join(' '),
    ...(category_check && typeof category_check === 'object' ? category_check : {}),
  };
  if (profile_revision !== undefined && profile_revision !== null && (!Number.isInteger(profile_revision) || profile_revision < 59)) {
    throw new TypeError(`screenMarketScenarios: profile_revision ${profile_revision} (< 59) is retired; use archive/r50-r58-frozen-replay-20261125 for historical replay.`);
  }
  const gate0 = evaluateGate0CategoryBoundary(gate0Input, {
    ...(gate0_options ?? {}),
    profile_revision: profile_revision ?? 59,
  });
  const enforceRedOceanHardBlock = gate0_options?.enforce_red_ocean_skip === true;
  if (permanentBan === 'children_product' || gate0.hard_exclusion === true || (gate0.passed === false && enforceRedOceanHardBlock)) {
    const payload = {
      ...baseMeta,
      gate_status: 'gate1a_rejected',
      gate0,
      reason: permanentBan === 'children_product' ? 'Previously confirmed statutory children\'s product exclusion.' :
        `Gate 0 category boundary rejected form: ${gate0.reasons.join(' ')}`,
      proceed_to_gate1b: false,
      proceed_to_gate2_3: false,
      scenarios: [],
    };
    store.updateFormLifecycle(form_id, 'gate1a_rejected', {
      gate1a_result: payload,
      landed_domestic_cap_cny: null,
      negotiation_shortlist: null,
      packaging_redesign_shortlist: null,
    });
    return payload;
  }
  if (gate0.passed === false && !gate0.hard_exclusion) {
    baseMeta.red_ocean_soft_guidance = gate0;
  }

  // Stage-1 price-band guardrail check when peer listings or analysis are provided.
  if (price_band_analysis?.options?.strict_mature_only === false ||
    (!Array.isArray(price_band_analysis?.mainstream_pool) && price_band_analysis?.strict_mature_only === false)) {
    throw new TypeError('Cannot disable strict_mature_only under Revision 59.');
  }
  const requestedSpiralMaxAge = price_band_analysis?.options?.spiral_max_age_days ?? price_band_analysis?.spiral_max_age_days;
  if (requestedSpiralMaxAge !== undefined && (!finite(requestedSpiralMaxAge) || requestedSpiralMaxAge < 90)) {
    throw new TypeError('Revision 59 requires spiral_max_age_days >= 90 (3 months) for newcomer separation.');
  }
  const spiralMaxAgeDays = requestedSpiralMaxAge ?? 90;
  const effectiveBandOptions = {
    ...(price_band_analysis?.options ?? {}),
    ...(profile_revision !== undefined ? { profile_revision } : {}),
    strict_mature_only: true,
    spiral_max_age_days: spiralMaxAgeDays,
    require_keepa_steady_evidence: price_band_analysis?.options?.require_keepa_steady_evidence ?? true,
  };
  let resolvedPriceBand = null;
  let resolvedClusterBands = cluster_bands ?? null;
  if (price_band_analysis) {
    resolvedPriceBand = Array.isArray(price_band_analysis)
      ? analyzeMainstreamPriceBand(price_band_analysis, effectiveBandOptions)
      : (Array.isArray(price_band_analysis.listings)
        ? analyzeMainstreamPriceBand(price_band_analysis.listings, effectiveBandOptions)
        : price_band_analysis);
    if (effectiveBandOptions.require_keepa_steady_evidence !== false &&
        resolvedPriceBand &&
        typeof resolvedPriceBand === 'object' &&
        !Array.isArray(price_band_analysis) &&
        !Array.isArray(price_band_analysis.listings) &&
        Array.isArray(resolvedPriceBand.mainstream_pool) &&
        resolvedPriceBand.all_under_90d_blue_ocean !== true) {
      const vetCutoff = finite(resolvedPriceBand?.mature_regular_band?.veteran_cutoff_days)
        ? resolvedPriceBand.mature_regular_band.veteran_cutoff_days
        : 365;
      const preAsOfIso = /^\d{4}-\d{2}-\d{2}$/.test(String(effectiveBandOptions.as_of_date ?? ''))
        ? String(effectiveBandOptions.as_of_date)
        : new Date().toISOString().slice(0, 10);
      const hasDatedKeepaFactsObject = facts => Boolean(
        facts &&
        typeof facts === 'object' &&
        facts.has_timestamps === true &&
        facts.keepa_90d_steady === true &&
        finite(facts.window_90d?.calendar_span_days) &&
        facts.window_90d.calendar_span_days >= spiralMaxAgeDays,
      );
      const hasDatedKeepaSeries = r => Boolean(
        (r?.keepa_trend?.series && Array.isArray(r?.keepa_trend?.ts) && r.keepa_trend.ts.length >= 2) ||
        (r?.keepa?.series && Array.isArray(r?.keepa?.ts) && r.keepa.ts.length >= 2),
      );
      const isPrecomputedRowKeepaSteady = r => {
        if (!r) return false;
        if (r.keepa_dated_90d_verified === false || r.keepa_steady_provenance === 'legacy_boolean_unverified') {
          return false;
        }
        if (r.keepa_dated_90d_verified === true) return true;
        if (hasDatedKeepaFactsObject(r.keepa_peer_facts) || hasDatedKeepaFactsObject(r.keepa)) return true;
        if (hasDatedKeepaSeries(r)) return true;
        return false;
      };
      const unverifiedInMainstream = resolvedPriceBand.mainstream_pool.filter(
        r => r && (r.age_days === null || r.age_days === undefined || r.age_days > spiralMaxAgeDays) && !isPrecomputedRowKeepaSteady(r),
      );
      if (unverifiedInMainstream.length > 0) {
        const cloned = structuredClone(resolvedPriceBand);
        const keptPool = cloned.mainstream_pool.filter(
          r => !(r && (r.age_days === null || r.age_days === undefined || r.age_days > spiralMaxAgeDays) && !isPrecomputedRowKeepaSteady(r)),
        );
        cloned.mainstream_pool = keptPool;
        cloned.mainstream_count = keptPool.length;
        cloned.spiral_watch = Array.isArray(cloned.spiral_watch) ? cloned.spiral_watch : [];
        cloned.observed_out_of_band_peers = Array.isArray(cloned.observed_out_of_band_peers) ? cloned.observed_out_of_band_peers : [];
        for (const item of unverifiedInMainstream) {
          const isVet = finite(item.age_days) && item.age_days >= vetCutoff;
          const rCode = isVet ? 'veteran_missing_keepa_steady_evidence' : 'growth_missing_keepa_steady_evidence';
          const rZh = isVet ? '满365天老品缺Keepa稳态证据，单列观察栏并允许已证稳态成长期递补' : '91–364天成长期链接缺Keepa稳态证据，单列观察栏待核';
          cloned.spiral_watch.push({ ...item, watch_reasons: [rCode], watch_reason_zh: rZh });
          cloned.observed_out_of_band_peers.push({
            asin: item.asin,
            title: item.title ?? null,
            original_price_usd: item.list_price_usd ?? item.net_price_usd ?? null,
            net_price_usd: item.net_price_usd ?? null,
            age_days: item.age_days ?? null,
            reason_code: rCode,
            reason_zh: rZh,
          });
        }
        if (keptPool.length === 0) {
          cloned.mature_regular_band = null;
          cloned.regular_band_reference = null;
          cloned.band = null;
        } else {
          // Forward actual dated Keepa metadata (`keepa_peer_facts` / `keepa_trend` / `keepa`) intact,
          // and materialize dated `keepa_peer_facts` when a precomputed row carries `keepa_dated_90d_verified: true`.
          const reAnalyzed = analyzeMainstreamPriceBand(keptPool.map(r => {
            const alreadyHasDatedInput = hasDatedKeepaFactsObject(r.keepa_peer_facts) ||
              hasDatedKeepaFactsObject(r.keepa) ||
              hasDatedKeepaSeries(r);
            let synthesizedFacts = null;
            if (!alreadyHasDatedInput && r.keepa_dated_90d_verified === true) {
              const spanDays = finite(r.keepa_90d_span_days)
                ? Math.max(spiralMaxAgeDays, Math.trunc(r.keepa_90d_span_days))
                : spiralMaxAgeDays;
              const refPrice = (finite(r.keepa_steady_reference?.price_usd) && r.keepa_steady_reference.price_usd > 0)
                ? r.keepa_steady_reference.price_usd
                : r.net_price_usd;
              const throughMs = Date.parse(`${preAsOfIso}T00:00:00Z`);
              const fromIso = Number.isFinite(throughMs)
                ? new Date(throughMs - (spanDays * 86400 * 1000)).toISOString().slice(0, 10)
                : preAsOfIso;
              synthesizedFacts = {
                asin: r.asin,
                has_timestamps: true,
                keepa_90d_steady: true,
                keepa_90d_median_usd: refPrice,
                window_90d: {
                  from: fromIso,
                  through: preAsOfIso,
                  calendar_span_days: spanDays,
                  sampled_days: spanDays,
                  median_usd: refPrice,
                },
              };
            }
            return {
              ...r,
              price_usd: r.net_price_usd,
              ...(synthesizedFacts ? { keepa_peer_facts: synthesizedFacts } : {}),
              ...(r.keepa_dated_90d_verified === true ? {
                keepa_dated_90d_verified: true,
                keepa_steady_provenance: r.keepa_steady_provenance ?? 'dated_90d_keepa',
              } : {}),
            };
          }), effectiveBandOptions);
          cloned.mature_regular_band = reAnalyzed.mature_regular_band;
          cloned.regular_band_reference = reAnalyzed.regular_band_reference;
          cloned.band = reAnalyzed.band;
        }
        resolvedPriceBand = cloned;
      }
    }
    if (Array.isArray(price_band_analysis.clusters) && !resolvedClusterBands) {
      resolvedClusterBands = tightenClusterBands(resolvedPriceBand, price_band_analysis.clusters, effectiveBandOptions);
    }
  }

  const effectiveAsOfDate = price_band_analysis?.options?.as_of_date ?? price_band_analysis?.options?.observation_date ?? new Date().toISOString().slice(0, 10);
  const regularBand = resolvedPriceBand?.mature_regular_band ?? null;
  if (regularBand) baseMeta.regular_band_reference = regularBand;
  const isAllUnder90dBlueOcean = Boolean(
    resolvedPriceBand?.all_under_90d_blue_ocean === true ||
    resolvedPriceBand?.mature_regular_band?.all_under_90d_blue_ocean === true,
  );
  if (isAllUnder90dBlueOcean) {
    baseMeta.all_under_90d_blue_ocean = true;
    baseMeta.top_amber_banner_zh = resolvedPriceBand?.top_amber_banner_zh ??
      resolvedPriceBand?.mature_regular_band?.top_amber_banner_zh ??
      '全员 90 天内新品蓝海，暂无一年期老品稳态价';
  }
  const promoRowsByAsin = new Map(
    (Array.isArray(resolvedPriceBand?.spiral_watch) ? resolvedPriceBand.spiral_watch : [])
      .map(row => [row.asin, row]),
  );
  const mainstreamAsins = Array.isArray(resolvedPriceBand?.mainstream_pool)
    ? new Set(resolvedPriceBand.mainstream_pool.map(r => String(r?.asin || '').trim().toUpperCase()).filter(Boolean))
    : null;
  const outOfBandPeers = Array.isArray(resolvedPriceBand?.observed_out_of_band_peers)
    ? resolvedPriceBand.observed_out_of_band_peers
    : [];
  const outOfBandByAsin = new Map(
    outOfBandPeers
      .filter(r => nonemptyStr(r?.asin))
      .map(r => [r.asin.trim().toUpperCase(), r]),
  );
  const hasAgeContextForScenarios = scenarios.some(
    s => resolveAgeDays(s, effectiveAsOfDate) !== null || s?.strict_age_check === true || nonemptyStr(s?.asin),
  );
  const scenarioResults = [];
  const resolvedInputScenarios = [];
  const seenIds = new Set();
  for (let i = 0; i < scenarios.length; i++) {
    const rawSc = scenarios[i];
    if (!rawSc || typeof rawSc !== 'object' || Array.isArray(rawSc)) {
      throw new TypeError('Each Gate 1A scenario must be an object.');
    }
    const sc = {
      ...rawSc,
      ...(rawSc.sales_window === undefined ? { sales_window: FBA_2027_DEFAULT_OFF_PEAK_WINDOW } : {}),
      ...(rawSc.storage_window === undefined ? { storage_window: FBA_2027_DEFAULT_OFF_PEAK_STORAGE_WINDOW } : {}),
      ...(rawSc.inbound_window === undefined ? { inbound_window: FBA_2027_DEFAULT_INBOUND_WINDOW } : {}),
      ...(rawSc.profile_revision === undefined ? { profile_revision } : {}),
    };
    resolvedInputScenarios.push(sc);
    const sid = nonemptyStr(sc.id) ? sc.id.trim() : `scenario-${i + 1}`;
    if (seenIds.has(sid)) {
      throw new TypeError(`Duplicate Gate 1A scenario id: "${sid}".`);
    }
    seenIds.add(sid);
    const pricing = resolveEffectivePricing(sc);
    const price = pricing.valid ? pricing.net_effective_price_usd : null;
    const priceBelowFloor = finite(price) && price < minimum_price_usd;
    const scAsinUpper = nonemptyStr(sc.asin) ? sc.asin.trim().toUpperCase() : null;
    const promoPeer = scAsinUpper ? promoRowsByAsin.get(scAsinUpper) : null;
    const outOfBandPeer = scAsinUpper && (!mainstreamAsins || !mainstreamAsins.has(scAsinUpper))
      ? outOfBandByAsin.get(scAsinUpper) ?? null
      : null;
    const matchedMainstreamPeer = scAsinUpper && Array.isArray(resolvedPriceBand?.mainstream_pool)
      ? resolvedPriceBand.mainstream_pool.find(r => String(r?.asin || '').trim().toUpperCase() === scAsinUpper) ?? null
      : null;
    const mainstreamAsinPriceMismatch = Boolean(
      matchedMainstreamPeer &&
      finite(price) &&
      finite(matchedMainstreamPeer.net_price_usd) &&
      Math.abs(price - matchedMainstreamPeer.net_price_usd) > PARITY_TOLERANCE_USD,
    );
    const trueOutOfBandPeers = outOfBandPeers.filter(
      peer => !mainstreamAsins || !mainstreamAsins.has(String(peer?.asin || '').trim().toUpperCase()),
    );
    const matchesInBandMainstreamPrice = Boolean(
      finite(price) &&
      (
        resolvedPriceBand?.mainstream_pool?.some(m =>
          finite(m?.net_price_usd) && Math.abs(price - m.net_price_usd) <= PARITY_TOLERANCE_USD,
        ) ||
        (finite(regularBand?.min_usd) && finite(regularBand?.max_usd) && price >= regularBand.min_usd - PARITY_TOLERANCE_USD && price <= regularBand.max_usd + PARITY_TOLERANCE_USD)
      ),
    );
    const matchesOnlyOutOfBandPrice = Boolean(
      !scAsinUpper &&
      finite(price) &&
      !matchesInBandMainstreamPrice &&
      (
        trueOutOfBandPeers.some(o =>
          (finite(o?.net_price_usd) && Math.abs(price - o.net_price_usd) <= PARITY_TOLERANCE_USD) ||
          (finite(o?.original_price_usd) && Math.abs(price - o.original_price_usd) <= PARITY_TOLERANCE_USD),
        ) ||
        (isAllUnder90dBlueOcean && !allow_forward_price_discovery) ||
        [...promoRowsByAsin.values()].some(r =>
          finite(r?.list_price_usd) &&
          finite(r?.net_price_usd) &&
          r.list_price_usd > r.net_price_usd + PARITY_TOLERANCE_USD &&
          Math.abs(price - r.list_price_usd) <= PARITY_TOLERANCE_USD,
        )
      ),
    );
    const outOfBandWatchReason = outOfBandPeer
      ? (PRICE_WATCH_REASONS.includes(outOfBandPeer.reason_code) ? outOfBandPeer.reason_code : 'out_of_primary_band_observation_only')
      : ((matchesOnlyOutOfBandPrice || mainstreamAsinPriceMismatch) ? 'out_of_primary_band_observation_only' : null);
    const scAgeDays = resolveAgeDays(sc, effectiveAsOfDate);
    const isYoungNewcomerScenario = (scAgeDays !== null && scAgeDays <= spiralMaxAgeDays) ||
      (promoPeer?.age_days != null && promoPeer.age_days <= spiralMaxAgeDays);
    const scSeedMergedUnverified = Boolean(
      (sc.old_reviews_predate_launch === true || sc.seed_merged_reviews === true) &&
      sc.current_form_sustained_regular_price_verified !== true,
    );
    const peerWatchReason = Array.isArray(promoPeer?.watch_reasons) && finite(price) && finite(promoPeer.net_price_usd) &&
      Math.abs(price - promoPeer.net_price_usd) <= PARITY_TOLERANCE_USD
      ? PRICE_WATCH_REASONS.find(reason =>
        promoPeer.watch_reasons.includes(reason) &&
        !(isAllUnder90dBlueOcean && reason === 'newcomer_le_90d_launch_ref'),
      ) ?? null
      : null;
    const isConfirmedMainstreamPeer = Boolean(
      scAsinUpper &&
      Array.isArray(resolvedPriceBand?.mainstream_pool) &&
      resolvedPriceBand.mainstream_pool.some(
        r => String(r?.asin || '').trim().toUpperCase() === scAsinUpper && r?.age_days !== null && r?.age_days !== undefined,
      ),
    );
    let strictAgeWatchReason = null;
    if (scSeedMergedUnverified) {
      strictAgeWatchReason = 'seed_merged_unverified_regular_price';
    } else if (isYoungNewcomerScenario && !isAllUnder90dBlueOcean) {
      strictAgeWatchReason = 'young_newcomer_launch_band_only';
    } else if (hasAgeContextForScenarios && scAgeDays === null && !promoPeer && !isConfirmedMainstreamPeer) {
      strictAgeWatchReason = 'unknown_age_excluded_from_mature_band';
    }
    const priceWatchReason = PRICE_WATCH_REASONS.find(reason => sc[reason] === true || sc.price_basis === reason) ??
      (resolveHolidayPromoReference(sc, price, effectiveBandOptions)
        ? HOLIDAY_PROMO_REASON
        : (peerWatchReason ?? outOfBandWatchReason ?? strictAgeWatchReason));

    const costInputs = { ...sc, margin_floor: 0.30, min_landed_domestic_usd: null, domestic_freight_usd: null };
    const est = estimateGate1A2027(costInputs);
    const cliff = !priceWatchReason && finite(price) && price > 50.00 && price <= 51.50
      ? evaluatePriceCliff2027(costInputs, { landed_domestic_usd: costInputs.min_landed_domestic_usd ?? null })
      : null;

    scenarioResults.push({
      id: sid,
      price_usd: price ?? null,
      fx_cny_per_usd: est.fx_cny_per_usd ?? (finite(sc.fx_cny_per_usd) ? sc.fx_cny_per_usd : null),
      headhaul_usd: resolveScreenHeadhaulUsd(sc) ?? est.components?.headhaul?.amount_usd ?? null,
      sales_window: sc.sales_window ?? est.sales_window ?? null,
      storage_window: sc.storage_window ?? est.storage_window ?? null,
      operating_period_id: sc.operating_period_id ?? null,
      price_below_floor: priceBelowFloor,

      ...(isYoungNewcomerScenario ? { is_young_newcomer: true } : {}),
      ...(priceWatchReason ? { price_basis: priceWatchReason, [priceWatchReason]: true } : {}),
      estimate: est,
      price_cliff_50: cliff,
    });
  }

  if (effectiveRights === true) {
    const payload = {
      ...baseMeta,
      gate_status: 'gate1a_rejected',
      gate0,
      reason: 'Proven specific design rights conflict (specific_rights_conflict === true).',
      proceed_to_gate1b: false,
      proceed_to_gate2_3: false,
      scenarios: scenarioResults,
    };
    store.updateFormLifecycle(form_id, 'gate1a_rejected', {
      gate1a_result: payload,
      landed_domestic_cap_cny: null,
      negotiation_shortlist: null,
      packaging_redesign_shortlist: null,
    });
    return payload;
  }

  const regularScenarios = scenarioResults.filter(s => !PRICE_WATCH_REASONS.includes(s.price_basis));
  const eligiblePriceScenarios = regularScenarios.filter(s => finite(s.price_usd) && !s.price_below_floor);
  const MISSING_KEEPA_ONLY_REASONS = new Set([
    'veteran_missing_keepa_steady_evidence',
    'growth_missing_keepa_steady_evidence',
  ]);
  const floorCheckScenarios = regularScenarios.length > 0
    ? regularScenarios
    : scenarioResults.filter(s => s.price_below_floor && MISSING_KEEPA_ONLY_REASONS.has(s.price_basis));
  const hasUnverifiedAboveFloorPeer = outOfBandPeers.some(
    p => MISSING_KEEPA_ONLY_REASONS.has(p?.reason_code) && finite(p?.net_price_usd) && p.net_price_usd >= minimum_price_usd,
  );
  const onlyYoungNewcomersObserved = resolvedPriceBand?.all_young_niche === true ||
    (floorCheckScenarios.length > 0 && floorCheckScenarios.every(s => s.is_young_newcomer === true));
  const allPricesBelowFloor = !onlyYoungNewcomersObserved &&
    !hasUnverifiedAboveFloorPeer &&
    floorCheckScenarios.length > 0 &&
    floorCheckScenarios.every(s => s.price_below_floor) &&
    !(finite(regularBand?.max_usd) && regularBand.max_usd >= minimum_price_usd);
  if (allPricesBelowFloor && !allow_forward_price_discovery) {
    const payload = {
      ...baseMeta,
      gate_status: 'gate1a_rejected',
      gate0,
      reason_code: 'all_regular_scenario_prices_below_floor',
      reason: `All feasible scenario net prices are below USD ${minimum_price_usd}.`,
      proceed_to_gate1b: false,
      proceed_to_gate2_3: false,
      scenarios: scenarioResults,
    };
    store.updateFormLifecycle(form_id, 'gate1a_rejected', {
      gate1a_result: payload,
      landed_domestic_cap_cny: null,
      negotiation_shortlist: null,
      packaging_redesign_shortlist: null,
    });
    return payload;
  }

  if (confirmedDate) {
    const payload = {
      ...baseMeta,
      gate_status: 'deferred',
      gate0,
      reason: 'Strong holiday/date dependency (deferred, not excluded).',
      proceed_to_gate1b: false,
      proceed_to_gate2_3: false,
      scenarios: scenarioResults,
    };
    store.updateFormLifecycle(form_id, 'deferred', { gate1a_result: payload, landed_domestic_cap_cny: null });
    return payload;
  }

  const priceDiscoveryOnly = allow_forward_price_discovery && (
    eligiblePriceScenarios.length === 0 || resolvedPriceBand?.guardrail?.low_peer_count === true
  );
  if (resolvedPriceBand?.guardrail) {
    baseMeta.price_band_guardrail = resolvedPriceBand.guardrail;
  }

  const unverified = regularScenarios.filter(s => !s.price_below_floor && s.estimate.status !== 'verified');
  if (!priceDiscoveryOnly && (unverified.length > 0 || eligiblePriceScenarios.length === 0)) {
    const payload = {
      ...baseMeta,
      gate_status: 'gate1a_needs_verification',
      gate0,
      reason: eligiblePriceScenarios.length === 0
        ? 'A regular matched-spec price at or above the screening floor has not been established.'
        : `Calculator verification needed on ${unverified.length} scenario(s); cannot zero-browser reject on missing fee cells.`,
      proceed_to_gate1b: false,
      proceed_to_gate2_3: false,
      scenarios: scenarioResults,
    };
    store.updateFormLifecycle(form_id, 'gate1a_needs_verification', { gate1a_result: payload, landed_domestic_cap_cny: null });
    return payload;
  }

  const verifiedPriceScenarios = eligiblePriceScenarios.filter(s => s.estimate.status === 'verified');
  const bestCapCny = !priceDiscoveryOnly && verifiedPriceScenarios.length > 0
    ? Math.max(...verifiedPriceScenarios.map(s => s.estimate.landed_domestic_cap_cny))
    : null;
  const packageWatch = verifiedPriceScenarios.some(s => s.estimate.non_domestic_cost_exceeds_70pct_at_zero_goods === true);

  const declaredScenarios = (priceDiscoveryOnly ? [] : eligiblePriceScenarios).map(s => ({
    id: s.id,
    operating_period_id: s.operating_period_id ?? null,
    price_usd: s.price_usd,
    fx_cny_per_usd: s.fx_cny_per_usd,
    headhaul_usd: s.headhaul_usd,
    fulfillment_usd: s.estimate?.components?.fulfillment?.total_usd ?? null,
    ...(s.estimate?.components?.fulfillment?.packaging_service_status === 'charged_non_sipp' ||
      s.estimate?.components?.fulfillment?.packaging_service_status === 'default_non_sipp_merged'
      ? {
        ...(s.estimate.components.fulfillment.packaging_service_status === 'charged_non_sipp' ? { requires_amazon_packaging: true } : {}),
        packaging_service_fee_usd: s.estimate.components.fulfillment.packaging_service_fee_usd,
      }
      : (s.estimate?.components?.fulfillment?.packaging_service_status === 'own_compliant_box_exempt'
        ? { requires_amazon_packaging: false, packaging_service_fee_usd: 0 }
        : {})),
    placement_range_usd: s.estimate?.components?.placement?.range_usd ?? (
      finite(s.estimate?.components?.placement?.selected_usd)
        ? [s.estimate.components.placement.selected_usd, s.estimate.components.placement.selected_usd]
        : null
    ),
    storage_per_unit_usd: s.estimate?.components?.storage?.per_unit_usd ?? null,
    price_band: s.estimate?.price_band ?? null,
    ...(finite(s.estimate?.coupon_fee_usd) && s.estimate.coupon_fee_usd > 0 ? {
      coupon_fee_usd: s.estimate.coupon_fee_usd,
      list_price_usd: s.estimate.list_price_usd ?? null,
      ongoing_discount_usd: s.estimate.ongoing_discount_usd ?? null,
    } : {}),
    sales_window: s.sales_window,
    storage_window: s.storage_window,
  }));
  const declaredIds = new Set(declaredScenarios.map(s => s.id));
  const forwardPricingScenarios = scenarioResults.flatMap((result, idx) => {
    if (!priceDiscoveryOnly && !declaredIds.has(result.id)) return [];
    return [{
      id: result.id,
      operating_period_id: result.operating_period_id,
      fee_inputs: projectForwardPricingInputs(resolvedInputScenarios[idx]),
    }];
  });

  const nextStatus = form.lifecycle_status === 'evaluated' ? 'evaluated' : 'gate1b_queued';
  const payload = {
    ...baseMeta,
    gate_status: 'gate1a_passed',
    gate0,
    ...(resolvedPriceBand ? { price_band_guardrail: resolvedPriceBand.guardrail } : {}),
    ...(resolvedClusterBands ? { cluster_bands: resolvedClusterBands } : {}),
    ...(packageWatch ? { pre1688_pkg_watch_note: '预估包装费用偏高，查百套裸货价时请核实工厂实包装。' } : {}),
    reason: priceDiscoveryOnly
      ? 'Gate 1B may verify sourcing costs for forward pricing. A regular matched-spec price is still required for margin qualification.'
      : 'Matched selling price verified; check 100-set sourcing cost and actual packaging.',
    best_landed_domestic_cap_cny: bestCapCny,
    forward_price_discovery_only: priceDiscoveryOnly,
    forward_pricing_scenarios: forwardPricingScenarios,
    declared_scenarios: declaredScenarios,
    declared_feasible_prices_usd: [...new Set(declaredScenarios.filter(s => finite(s.price_usd)).map(s => s.price_usd))],
    proceed_to_gate1b: true,
    proceed_to_gate2_3: false,
    scenarios: scenarioResults,
  };
  store.updateFormLifecycle(form_id, nextStatus, { gate1a_result: payload, landed_domestic_cap_cny: bestCapCny });
  return payload;
}

// Bind verified factory quotes to the same market scenarios and fee tiers.
function screenRecordedQuotes(store, {
  form_id,
  simulatedPauseReason,
  early_screen_scenarios,
  existing_quote = null,
  existing_quotes = null,
  profile_revision = 59,
  require_ui_readback = undefined,
  as_of_date = new Date().toISOString().slice(0, 10),
  allow_crossing_to_gate2_3 = BUSINESS_THRESHOLDS.allow_crossing_auto_paid_step5,
  offer_rank_receipt = null,
  manual_owner_entry = false,
} = {}) {
  const form = store.getCandidateForm(form_id);
  if (!form) throw new TypeError(`Unknown form_id for Gate 1B: ${form_id}`);
  if (profile_revision !== undefined && profile_revision !== null && (!Number.isInteger(profile_revision) || profile_revision < 59)) {
    throw new TypeError(`screenRecordedQuotes: profile_revision ${profile_revision} (< 59) is retired; use archive/r50-r58-frozen-replay-20261125 for historical replay.`);
  }
  const effectiveProfileRevision = profile_revision ?? 59;
  if (require_ui_readback === false) {
    throw new TypeError('Cannot disable require_ui_readback under Revision 59.');
  }

  // Enforce prior Gate 1A clearance and zero proven rights conflicts on the current spec_sha256.
  const gate1aRecord = form.gate1a_result_json ? JSON.parse(form.gate1a_result_json) : null;
  const hasValidGate1A = gate1aRecord &&
    gate1aRecord.spec_sha256 === form.spec_sha256 &&
    gate1aRecord.proceed_to_gate1b === true &&
    !hasProvenRightsConflictOnCurrentSpec(form);

  const isManualOwnerQuoteRow = q => {
    if (!q || !isQuoteUsableForForm(q, form, as_of_date)) return false;
    const op = deriveOrderPlanFromPersistedQuote(q);
    return op?.manual_owner_entry === true || q.manual_owner_entry === true;
  };
  const suppliedQuotes = Array.isArray(existing_quotes) && existing_quotes.length > 0
    ? existing_quotes
    : (existing_quote && typeof existing_quote === 'object' ? [existing_quote] : []);
  const hasManualOwnerQuoteForCurrentSpec =
    manual_owner_entry === true ||
    suppliedQuotes.some(cand => {
      if (!cand || typeof cand !== 'object') return false;
      const stored = nonemptyStr(cand.quote_id) ? store.getQuoteById(cand.quote_id) : null;
      return stored ? isManualOwnerQuoteRow(stored) : false;
    }) ||
    store.getQuotesForForm(form_id).some(isManualOwnerQuoteRow);

  const canRetrySecondFactoryR59 = form.lifecycle_status === 'gate1b_rejected' &&
    !hasProvenRightsConflictOnCurrentSpec(form) &&
    (() => {
      try {
        const prev = form.gate1b_result_json ? JSON.parse(form.gate1b_result_json) : null;
        if (prev?.specific_rights_conflict_proven === true) return false;
        if (hasManualOwnerQuoteForCurrentSpec) return true;
        return Boolean(
          (simulatedPauseReason !== null || existing_quote !== null || (Array.isArray(existing_quotes) && existing_quotes.length > 0)) &&
          prev && prev.second_factory_quote_needed === true,
        );
      } catch {
        return hasManualOwnerQuoteForCurrentSpec;
      }
    })();

  if ((!ALLOWED_GATE1B_ENTRY_STATUSES.has(form.lifecycle_status) && !canRetrySecondFactoryR59) || !hasValidGate1A) {
    return {
      form_id,
      status: 'blocked_by_gate1a',
      lifecycle_status: form.lifecycle_status,
      reason: hasProvenRightsConflictOnCurrentSpec(form)
        ? 'Form has a proven specific design rights conflict on its current specification.'
        : 'Form has not passed Gate 1A on its current specification.',
      proceed_to_gate2_3: false,
    };
  }

  const expectedSpecVersion = form.spec_version;
  // NEVER trust an unpersisted caller-supplied quote object; ALWAYS re-load by quote_id from the owning store!
  const persistedQuotes = [];
  for (const candQ of suppliedQuotes) {
    if (!candQ || typeof candQ !== 'object') continue;
    const stored = nonemptyStr(candQ.quote_id) ? store.getQuoteById(candQ.quote_id) : null;
    if (stored && isQuoteUsableForForm(stored, form, as_of_date)) {
      if (!persistedQuotes.some(q => q.quote_id === stored.quote_id)) {
        persistedQuotes.push(stored);
      }
    } else if (suppliedQuotes.length === 1 && simulatedPauseReason === null) {
      const g1bRes = {
        status: 'gate1b_pending',
        reason: stored
          ? `Persisted quote (${stored.quote_id}) is not usable for form ${form_id} on current spec v${expectedSpecVersion}.`
          : 'Supplied existing_quote is not persisted in the owning store.',
      };
      store.updateFormLifecycle(form_id, 'gate1b_pending', { gate1b_result: g1bRes });
      return { form_id, ...g1bRes, proceed_to_gate2_3: false };
    }
  }
  // Include all usable factories for this specification, retaining the supplied quote order.
  let prevG1bOnCurrentSpec = null;
  if (form.gate1b_result_json) {
    try {
      const parsedPrev = JSON.parse(form.gate1b_result_json);
      if (!parsedPrev?.spec_sha256 || parsedPrev.spec_sha256 === form.spec_sha256) {
        prevG1bOnCurrentSpec = parsedPrev;
      }
    } catch { /* ignore */ }
  }
  const maxFactoriesCapR59 = BUSINESS_THRESHOLDS.max_1688_factories_to_check;
  const existingNonPromoSpecRows = store.getQuotesForForm(form_id).filter(
    q => q.spec_version === expectedSpecVersion &&
      q.goods_first_order_promotion === 0 &&
      (isQuoteBareGoods(q) || q.freight_first_order_promotion === 0) &&
      (q.quote_status === 'verified' || q.quote_status === 'superseded_uncompetitive'),
  );
  const existingDistinctFactoryCount = new Set(existingNonPromoSpecRows.map(resolveVerifiedFactoryKey).filter(Boolean)).size;
  const allUsableStoreQuotes = store.getQuotesForForm(form_id).filter(q => isQuoteUsableForForm(q, form, as_of_date));
  const shouldReuseWithoutNewSourcing = allUsableStoreQuotes.length > 0 && (
    persistedQuotes.length > 0 ||
    simulatedPauseReason === null ||
    (manual_owner_entry !== true && (
      prevG1bOnCurrentSpec?.second_factory_quote_needed === false ||
      existingDistinctFactoryCount >= maxFactoriesCapR59
    ))
  );
  if (shouldReuseWithoutNewSourcing) {
    for (const sq of allUsableStoreQuotes) {
      if (!persistedQuotes.some(q => q.quote_id === sq.quote_id)) {
        persistedQuotes.push(sq);
      }
    }
  }
  const persistedQuote = persistedQuotes[0] ?? null;
  const orderPlan = persistedQuote ? deriveOrderPlanFromPersistedQuote(persistedQuote) : null;
  const staleGate1AScenarios = (current = store.getCandidateForm(form_id)) => {
    const specChanged = current?.spec_version !== expectedSpecVersion;
    if (!specChanged && current.gate1a_result_json === form.gate1a_result_json) return null;
    return {
      form_id,
      status: specChanged ? 'stale_spec_version_conflict' : 'stale_gate1a_scenarios',
      reason: specChanged ? 'Form specification changed during Gate 1B evaluation.' : 'Gate 1A scenarios changed during Gate 1B evaluation.',
      quote: persistedQuote,
      order_plan: orderPlan,
      proceed_to_gate2_3: false,
    };
  };

  const declaredFeesById = new Map((gate1aRecord?.forward_pricing_scenarios ?? [])
    .filter(scenario => nonemptyStr(scenario?.id))
    .map(scenario => [scenario.id.trim(), scenario.fee_inputs]));
  function* evaluateCliffOffers(input, quote, declaration, band, forwardPrices = []) {
    const fees = declaredFeesById.get(declaration?.id);
    const fee_category = input.fee_category ?? fees?.fee_category;
    const offers = computeIntraBandFeeCliffOffers2027({
      ...input, ...band, fee_category, referral_schedule: input.referral_schedule ?? fees?.referral_schedule,
    }, { additionalPayablePrices: forwardPrices, includePrimeOnlyListPrice: true });
    const observed = resolveEffectivePricing(input);
    const feeInput = {
      pkg: quote.pkg ?? input.pkg,
      fee_category,
      ongoing_coupon_usd: input.ongoing_coupon_usd,
      ongoing_coupon_pct: input.ongoing_coupon_pct,
      has_prime_discount: input.prime_exclusive_discount_usd > 0 || input.prime_exclusive_discount_pct > 0,
      sales_window: input.fee_context?.sales ?? input.sales_window,
      is_apparel: input.is_apparel_or_shoes,
      is_dangerous_goods: input.is_dangerous_goods,
      is_sipp: input.is_sipp ?? quote.pkg?.is_sipp ?? input.pkg?.is_sipp ?? fees?.is_sipp,
      requires_amazon_packaging: [
        quote.requires_amazon_packaging, quote.pkg?.requires_amazon_packaging,
        input.requires_amazon_packaging, input.pkg?.requires_amazon_packaging,
        fees?.requires_amazon_packaging, fees?.pkg?.requires_amazon_packaging, declaration?.requires_amazon_packaging,
      ].find(value => value !== undefined),
    };
    const lookupFee = (input.allow_bulky_2027 ?? fees?.allow_bulky_2027) === false
      ? lookupFulfillmentFee2027 : lookupBulkyFulfillmentFee2027;
    for (const offer of offers) {
      const { price_usd, list_price_usd } = offer;
      if (price_usd === observed.net_effective_price_usd && (list_price_usd ?? price_usd) === observed.list_price_usd) continue;
      const fee = lookupFee({ ...feeInput, ...offer });
      if (fee.status !== 'verified') continue;
      const screen = evaluateEarlyScreen({
        ...input, price_usd, list_price_usd, net_effective_price_usd: price_usd,
        promo_basis_already_net: true, fulfillment_usd: fee.total_usd,
      }, { profileRevision: effectiveProfileRevision });
      yield { price_usd, screen };
    }
  }

  if (!persistedQuote) {
    const queue = store.getQueueState('gate1b_1688_queue');
    if (queue && queue.status === 'CAPTCHA_PAUSED') {
      return {
        form_id,
        status: 'skipped_queue_paused',
        queue_status: 'CAPTCHA_PAUSED',
        pause_reason: queue.pause_reason,
        proceed_to_gate2_3: false,
      };
    }
    if (simulatedPauseReason === null) {
      const g1bRes = { status: 'gate1b_pending', reason: 'No usable verified 1688 quote for the current specification.' };
      store.updateFormLifecycle(form_id, 'gate1b_pending', { gate1b_result: g1bRes });
      return { form_id, ...g1bRes, proceed_to_gate2_3: false };
    }
    if (manual_owner_entry !== true && existingDistinctFactoryCount >= maxFactoriesCapR59) {
      const g1bRes = {
        status: 'gate1b_pending',
        checked_factory_quotes_count: existingDistinctFactoryCount,
        second_factory_quote_needed: false,
        reason: `Revision 59 1688 stop rule already reached ${existingDistinctFactoryCount}/${maxFactoriesCapR59} distinct verified factories on ${form_id}; only owner-entered additional factories are eligible.`,
      };
      store.updateFormLifecycle(form_id, 'gate1b_pending', { gate1b_result: g1bRes });
      return { form_id, ...g1bRes, proceed_to_gate2_3: false };
    }

    const lease = store.acquireQueueLease('gate1b_1688_queue', 'gate1b');
    if (!lease.acquired) {
      return { form_id, status: lease.reason === 'CAPTCHA_PAUSED' ? 'skipped_queue_paused' : 'skipped_serial_busy',
        queue_status: lease.queue_state.status, reason: lease.reason, proceed_to_gate2_3: false };
    }
    try {
      store.pauseQueue('gate1b_1688_queue', simulatedPauseReason, { paused_form_id: form_id, paused_min_qty: 100 });
      if (form.lifecycle_status !== 'evaluated') store.updateFormLifecycle(form_id, 'gate1b_queued');
    } finally {
      store.releaseQueueLease('gate1b_1688_queue', lease.lease_token);
    }
    return { form_id, status: 'captcha_paused', queue_status: 'CAPTCHA_PAUSED',
      pause_reason: simulatedPauseReason, paused_form_id: form_id, proceed_to_gate2_3: false };
  }

  const staleBeforePricing = staleGate1AScenarios();
  if (staleBeforePricing) return staleBeforePricing;
  const latestFormForQuotes = store.getCandidateForm(form_id);
  const allCurrentUsableQuotes = store.getQuotesForForm(form_id).filter(
    q => isQuoteUsableForForm(q, latestFormForQuotes, as_of_date),
  );
  for (const sq of allCurrentUsableQuotes) {
    if (!persistedQuotes.some(q => q.quote_id === sq.quote_id)) {
      persistedQuotes.push(sq);
    }
  }
  const quotesToEvaluate = persistedQuotes;
  const missingUiQids = quotesToEvaluate.filter(q => q.ui_readback_verified !== true).map(q => q.quote_id);
  if (missingUiQids.length > 0) {
    const g1bRes = {
      status: 'gate1b_pending',
      quote_id: persistedQuote.quote_id,
      ...(quotesToEvaluate.length > 1 ? { quote_ids: quotesToEvaluate.map(q => q.quote_id) } : {}),
      reason: `Revision 59 requires verified 1688 ui_readback (logged_in, >=1440px viewport, visible SKU row & settlement bar, confirmed applied quantity) on quote(s) [${missingUiQids.join(', ')}].`,
    };
    store.updateFormLifecycle(form_id, 'gate1b_pending', { gate1b_result: g1bRes, negotiation_shortlist: null });
    return { form_id, ...g1bRes, quote: persistedQuote, order_plan: orderPlan, early_screen: null, proceed_to_gate2_3: false };
  }
  const quotePricing = {
    quote_id: persistedQuote.quote_id,
    ...(quotesToEvaluate.length > 1 ? { quote_ids: quotesToEvaluate.map(q => q.quote_id) } : {}),
    forward_pricing: computeGate1BForwardPricing(gate1aRecord, persistedQuote),
    ...(quotesToEvaluate.length > 1 ? {
      forward_pricing_by_quote: quotesToEvaluate.map(q => computeGate1BForwardPricing(gate1aRecord, q)),
    } : {}),
  };
  const allQuoteBasisIssues = (quotePricing.forward_pricing_by_quote ?? [quotePricing.forward_pricing])
    .flatMap(fp => fp.quote_basis_issues ?? []);
  if (allQuoteBasisIssues.length > 0) {
    const g1bRes = {
      status: 'gate1b_pending',
      ...quotePricing,
      reason: allQuoteBasisIssues.map(({ id, reason }) => `Scenario "${id}": ${reason}`).join(' '),
    };
    store.updateFormLifecycle(form_id, 'gate1b_pending', { gate1b_result: g1bRes, negotiation_shortlist: null });
    return { form_id, ...g1bRes, quote: persistedQuote, order_plan: orderPlan, early_screen: null, proceed_to_gate2_3: false };
  }
  if (gate1aRecord.forward_price_discovery_only === true || !Array.isArray(early_screen_scenarios)) {
    const g1bRes = {
      status: 'gate1b_pending',
      ...quotePricing,
      reason: gate1aRecord.forward_price_discovery_only === true
        ? 'A regular matched-spec selling price and a Gate 1A rerun are required for margin qualification.'
        : 'Early-screen scenarios are required to verify 30% pre-ad margin from the persisted 1688 quote.',
    };
    store.updateFormLifecycle(form_id, 'gate1b_pending', { gate1b_result: g1bRes });
    return { form_id, ...g1bRes, quote: persistedQuote, order_plan: orderPlan, early_screen: null, proceed_to_gate2_3: false };
  }

  const evaluations = [];
  const rawScenarios = [];
  const cliffInputs = [];
  const matchedDeclList = [];
  const scenarioQuoteIds = [];
  const missingDeclaredIdsSet = new Set();
  const passingQuoteIds = [];
  const failingQuoteIds = [];

  if (early_screen_scenarios.length === 0) throw new TypeError('Supply at least one early-screen scenario.');
  const qBinding = bindGate1BScenariosToGate1A(early_screen_scenarios, gate1aRecord);
  if (!qBinding.valid) {
    const g1bRes = {
      status: 'gate1b_pending',
      ...quotePricing,
      reason: `Gate 1B scenario binding / FBA tier parity check failed: ${qBinding.issues.join(' ')}`,
      fba_parity_issues: qBinding.issues,
    };
    store.updateFormLifecycle(form_id, 'gate1b_pending', { gate1b_result: g1bRes });
    return { form_id, ...g1bRes, quote: persistedQuote, order_plan: orderPlan, proceed_to_gate2_3: false };
  }

  for (const activeQuote of quotesToEvaluate) {
    const activePlan = deriveOrderPlanFromPersistedQuote(activeQuote);
    const qQuoteBindings = early_screen_scenarios.map(raw => bindSourcingQuotePricingInputs(activeQuote, raw));
    const qQuoteIssues = qQuoteBindings.flatMap((b, i) => b.issue ? [`Gate 1B quote "${activeQuote.quote_id}" scenario #${i + 1}: ${b.issue}`] : []);
    if (qQuoteIssues.length > 0) {
      const g1bRes = { status: 'gate1b_pending', ...quotePricing, reason: qQuoteIssues.join(' ') };
      store.updateFormLifecycle(form_id, 'gate1b_pending', {
        gate1b_result: g1bRes,
        negotiation_shortlist: null,
        packaging_redesign_shortlist: null,
      });
      return { form_id, ...g1bRes, quote: persistedQuote, order_plan: orderPlan, early_screen: null, proceed_to_gate2_3: false };
    }

    for (const md of qBinding.missingDeclared) missingDeclaredIdsSet.add(`${md.id}@$${md.price_usd}`);
    const qEnrichedScenarios = early_screen_scenarios.map((raw, i) => {
      const matchedDecl = qBinding.matches[i];
      if (!matchedDecl || !(finite(matchedDecl.coupon_fee_usd) && matchedDecl.coupon_fee_usd > 0)) {
        return raw;
      }
      const hasExplicitPromo = raw.list_price_usd !== undefined ||
        raw.ongoing_coupon_usd !== undefined ||
        raw.ongoing_coupon_pct !== undefined ||
        raw.prime_exclusive_discount_usd !== undefined ||
        raw.prime_exclusive_discount_pct !== undefined;
      return {
        ...raw,
        ...(!hasExplicitPromo && finite(matchedDecl.list_price_usd) ? {
          list_price_usd: matchedDecl.list_price_usd,
          ...(finite(matchedDecl.ongoing_discount_usd) && matchedDecl.ongoing_discount_usd > 0
            ? { ongoing_coupon_usd: matchedDecl.ongoing_discount_usd }
            : (finite(raw.price_usd) && matchedDecl.list_price_usd > raw.price_usd
              ? { ongoing_coupon_usd: Number((matchedDecl.list_price_usd - raw.price_usd).toFixed(2)) }
              : {})),
          promo_basis_already_net: true,
        } : {}),
        ...(raw.coupon_redemption_fee_usd === undefined && raw.ongoing_coupon_usd === undefined && raw.ongoing_coupon_pct === undefined
          ? { coupon_redemption_fee_usd: matchedDecl.coupon_fee_usd }
          : {}),
      };
    });
    const qEvaluations = qEnrichedScenarios.map((raw, i) => {
      const authoritativeInput = applyAuthoritativeQuoteToScreenInput(raw, activeQuote, activePlan, qQuoteBindings[i], effectiveProfileRevision);
      cliffInputs.push({ input: authoritativeInput, quote: activeQuote, declaration: qBinding.matches[i] });
      return evaluateEarlyScreen(authoritativeInput, { profileRevision: effectiveProfileRevision, includeCostLedger: true });
    });
    if (qEvaluations.some(e => e.gate_status === 'pass' || e.gate_status === 'economic_pass_rights_unsearched')) {
      passingQuoteIds.push(activeQuote.quote_id);
    } else if (qEvaluations.every(e => e.gate_status === 'fail')) {
      failingQuoteIds.push(activeQuote.quote_id);
    }
    for (let i = 0; i < qEvaluations.length; i++) {
      evaluations.push(qEvaluations[i]);
      rawScenarios.push(qEnrichedScenarios[i]);
      matchedDeclList.push(qBinding.matches[i]);
      scenarioQuoteIds.push(activeQuote.quote_id);
    }
  }
  const binding = {
    matches: matchedDeclList,
    missingDeclared: [...missingDeclaredIdsSet].map(tok => {
      const [id, p] = tok.split('@$');
      return { id, price_usd: Number(p) };
    }),
  };

  const anyRightsHardFail = evaluations.some(e => e.checks?.specific_form_rights === 'fail');
  const allSuppliedFail = evaluations.every(e => e.gate_status === 'fail');
  const allSuppliedPass = evaluations.every(e => e.gate_status === 'pass' || e.gate_status === 'economic_pass_rights_unsearched');
  const anyPass = evaluations.some(e => e.gate_status === 'pass' || e.gate_status === 'economic_pass_rights_unsearched');
  const anyFail = evaluations.some(e => e.gate_status === 'fail');
  const anyDeferred = evaluations.some(e => e.gate_status === 'deferred' || e.gate_status === 'defer');

  const earlyScreen = evaluations.length === 1 ? evaluations[0] : evaluations;
  const missingDeclared = binding.missingDeclared;
  const evaluatedScenarioSummary = evaluations.map((ev, idx) => ({
    id: quotesToEvaluate.length > 1
      ? `${matchedDeclList[idx]?.id ?? rawScenarios[idx]?.id ?? `scenario-${idx + 1}`}:${scenarioQuoteIds[idx]}`
      : (matchedDeclList[idx]?.id ?? rawScenarios[idx]?.id ?? `scenario-${idx + 1}`),
    declared_scenario_id: matchedDeclList[idx]?.id ?? null,
    quote_id: scenarioQuoteIds[idx],
    price_usd: resolveScenarioEffectivePrice(rawScenarios[idx]),
    margin: finite(ev.ledger?.margin) ? ev.ledger.margin : null,
    gate_status: ev.gate_status,
  }));

  if (!anyRightsHardFail && allSuppliedFail && missingDeclared.length > 0) {
    const g1bRes = {
      status: 'gate1b_pending',
      ...quotePricing,
      reason: `Cannot reject form while Gate 1A declared scenario(s) (${missingDeclared.map(d => `${d.id}@$${d.price_usd}`).join(', ')}) were omitted from Gate 1B.`,
      scenarios_checked: evaluations.length,
      evaluated_scenarios: evaluatedScenarioSummary,
    };
    store.updateFormLifecycle(form_id, 'gate1b_pending', { gate1b_result: g1bRes });
    return {
      form_id,
      ...g1bRes,
      quote: persistedQuote,
      order_plan: orderPlan,
      early_screen: earlyScreen,
      proceed_to_gate2_3: false,
    };
  }

  const evaluatedFinitePrices = evaluatedScenarioSummary.map(s => s.price_usd).filter(finite);
  const minEvaluatedPrice = evaluatedFinitePrices.length > 0 ? Math.min(...evaluatedFinitePrices) : null;
  const maxEvaluatedPrice = evaluatedFinitePrices.length > 0 ? Math.max(...evaluatedFinitePrices) : null;
  const interiorPassPrices = [];
  const interiorFailPrices = [];
  const interiorMargins = [];
  if (!anyRightsHardFail && !anyDeferred && minEvaluatedPrice !== null && maxEvaluatedPrice !== null) {
    const band = { low_usd: minEvaluatedPrice, high_usd: maxEvaluatedPrice };
    const forwardPrices = (quotePricing.forward_pricing_by_quote ?? [quotePricing.forward_pricing]).flatMap(pricing => {
      if (!pricing || pricing.quote_basis_issues?.length) return [];
      const prices = (pricing.scenario_results ?? [])
        .filter(scenario => scenario.status === 'verified')
        .map(scenario => scenario.feasible_min_price_usd);
      if (pricing.status === 'verified') prices.push(pricing.feasible_min_price_usd);
      return prices.filter(finite);
    });
    for (const { input, quote, declaration } of cliffInputs) {
      for (const { price_usd, screen } of evaluateCliffOffers(input, quote, declaration, band, forwardPrices)) {
        if (finite(screen.ledger?.margin)) interiorMargins.push(screen.ledger.margin);
        if (screen.gate_status === 'pass' || screen.gate_status === 'economic_pass_rights_unsearched') {
          if (!interiorPassPrices.includes(price_usd)) interiorPassPrices.push(price_usd);
        } else if (screen.gate_status === 'fail') {
          if (!interiorFailPrices.includes(price_usd)) interiorFailPrices.push(price_usd);
        }
      }
    }
  }
  const hasInteriorCliffCrossing = (allSuppliedFail && interiorPassPrices.length > 0) ||
    (allSuppliedPass && interiorFailPrices.length > 0);

  const sampleWarningTag = gate1aRecord?.sample_warning_tag;

  const factoryState = factorySearchState(store.getQuotesForForm(form_id), form, offer_rank_receipt, as_of_date);
  const checkedFactoryQuotesCount = factoryState.checked_factory_quotes_count;
  const exhausted = factoryState.comparable_offers_exhausted;

  if (anyRightsHardFail || (allSuppliedFail && interiorPassPrices.length === 0)) {
    if (!anyRightsHardFail && factoryState.needs_another_before_cost_kill) {
      const pending = {
        status: 'gate1b_pending', margin_interval_verdict: 'all_below_30pct',
        spec_sha256: form.spec_sha256, evaluated_scenarios: evaluatedScenarioSummary,
        checked_factory_quotes_count: checkedFactoryQuotesCount, second_factory_quote_needed: true,
        reason: '当前报价低于 30%，需继续核对独立源头厂的整套报价。',
        ...quotePricing,
      };
      store.updateFormLifecycle(form_id, pending.status, { gate1b_result: pending, packaging_redesign_shortlist: null });
      return { form_id, ...pending, quote: persistedQuote, order_plan: orderPlan,
        early_screen: earlyScreen, negotiation_shortlist: null, proceed_to_gate2_3: false };
    }
    let bestPackagingRedesign = null;
    let maxTargetGoodsCnyFor30Pct = null;
    if (!anyRightsHardFail) {
      for (let i = 0; i < evaluations.length; i++) {
        const ev = evaluations[i];
        if (ev.checks?.specific_form_rights === 'fail' || ev.checks?.reference_price === 'fail') continue;
        const led = ev.ledger;
        const met = ev.metrics;
        const fallbackFx = finite(rawScenarios[i]?.fx_cny_per_usd)
          ? rawScenarios[i].fx_cny_per_usd
          : (finite(quotePricing?.fx_cny_per_usd) ? quotePricing.fx_cny_per_usd : persistedQuote?.fx_cny_per_usd);
        if (led && finite(led.landed_domestic_cap_at_30pct_cny)) {
          const domCny = finite(met?.domestic_freight_usd) && finite(fallbackFx) && fallbackFx > 0
            ? met.domestic_freight_usd * fallbackFx
            : 0;
          const candTargetGoodsCny = Math.max(0, Number((led.landed_domestic_cap_at_30pct_cny - domCny).toFixed(2)));
          if (maxTargetGoodsCnyFor30Pct === null || candTargetGoodsCny > maxTargetGoodsCnyFor30Pct) {
            maxTargetGoodsCnyFor30Pct = candTargetGoodsCny;
          }
        }

        let candPkgRescue = ev.packaging_redesign_shortlist ?? null;
        const rescueDomUsd = finite(met?.domestic_freight_usd) ? met.domestic_freight_usd : 0;
        if (!candPkgRescue && rawScenarios[i]?.pkg && met && finite(met.procurement_usd) &&
          finite(met.headhaul_usd) && finite(fallbackFx) && fallbackFx > 0 && finite(rawScenarios[i].refund_fraction)) {
          candPkgRescue = computePackagingRedesignShortlist2027({
            pkg: rawScenarios[i].pkg,
            price_usd: met.price_usd,
            list_price_usd: led?.list_price_usd ?? rawScenarios[i].list_price_usd,
            net_effective_price_usd: met.price_usd,
            ongoing_coupon_usd: rawScenarios[i].ongoing_coupon_usd,
            ongoing_coupon_pct: rawScenarios[i].ongoing_coupon_pct,
            coupon_redemption_fee_usd: rawScenarios[i].coupon_redemption_fee_usd,
            prime_exclusive_discount_usd: rawScenarios[i].prime_exclusive_discount_usd,
            prime_exclusive_discount_pct: rawScenarios[i].prime_exclusive_discount_pct,
            promo_basis_already_net: true,
            other_applicable_usd: rawScenarios[i].other_applicable_usd,
            other_payee: rawScenarios[i].other_payee,
            placement_split_option: rawScenarios[i].placement_split_option ?? rawScenarios[i].placement_fee_basis?.split_option,
            carton_count: rawScenarios[i].carton_count,
            identical_cartons_count: rawScenarios[i].identical_cartons_count ?? rawScenarios[i].placement_fee_basis?.identical_cartons_count,
            multi_destination_headhaul_verified: rawScenarios[i].multi_destination_headhaul_verified ?? rawScenarios[i].placement_fee_basis?.multi_destination_headhaul_verified,
            headhaul: rawScenarios[i].headhaul ?? null,
            headhaul_rate_cny_per_kg: rawScenarios[i].headhaul_rate_cny_per_kg ?? rawScenarios[i].placement_fee_basis?.headhaul_rate_cny_per_kg ?? null,
            headhaul_destination_scope: rawScenarios[i].headhaul_destination_scope ?? rawScenarios[i].placement_fee_basis?.headhaul_destination_scope ?? null,
            steady_state_replenishment: rawScenarios[i].steady_state_replenishment ?? rawScenarios[i].placement_fee_basis?.steady_state_replenishment ?? true,
            fx_cny_per_usd: fallbackFx,
            landed_domestic_usd: met.procurement_usd + rescueDomUsd,
            refund_fraction: rawScenarios[i].refund_fraction,
            physical_return_fraction: rawScenarios[i].physical_return_fraction ?? null,
            fee_category: rawScenarios[i].fee_category ?? null,
            return_threshold: rawScenarios[i].return_threshold ?? null,
            referral_terms: rawScenarios[i].referral_terms,
            headhaul_usd: met.headhaul_usd,
            collection_rate: rawScenarios[i].collection_rate,
            sales_window: rawScenarios[i].fee_context?.sales ?? rawScenarios[i].sales_window ?? FBA_2027_DEFAULT_OFF_PEAK_WINDOW,
            storage_window: rawScenarios[i].fee_context?.storage ?? rawScenarios[i].storage_window ?? FBA_2027_DEFAULT_OFF_PEAK_STORAGE_WINDOW,
            inbound_window: rawScenarios[i].fee_context?.inbound ?? rawScenarios[i].inbound_window ?? FBA_2027_DEFAULT_INBOUND_WINDOW,
            is_apparel: rawScenarios[i].is_apparel,
            is_shoes: rawScenarios[i].is_shoes,
            is_apparel_or_shoes: rawScenarios[i].is_apparel_or_shoes,
            is_dangerous_goods: rawScenarios[i].is_dangerous_goods,
            is_sipp: rawScenarios[i].is_sipp,
            requires_amazon_packaging: rawScenarios[i].requires_amazon_packaging,
          });
        }
        if (candPkgRescue?.eligible === true) {
          if (!bestPackagingRedesign ||
            candPkgRescue.overshoot_mm < bestPackagingRedesign.overshoot_mm ||
            (candPkgRescue.overshoot_mm === bestPackagingRedesign.overshoot_mm &&
              candPkgRescue.redesigned_margin > bestPackagingRedesign.redesigned_margin)) {
            bestPackagingRedesign = {
              ...candPkgRescue,
              form_id,
              scenario_id: evaluatedScenarioSummary[i]?.id ?? null,
              quote_id: scenarioQuoteIds[i] ?? null,
              price_usd: evaluatedScenarioSummary[i]?.price_usd ?? null,
            };
          }
        }
      }
    }
    const g1bRes = {
      status: bestPackagingRedesign ? 'gate1b_pending' : 'gate1b_rejected',
      ...(bestPackagingRedesign ? { disposition: 'packaging_redesign_shortlist' } : {}),
      margin_interval_verdict: anyRightsHardFail ? 'rights_conflict' : 'all_below_30pct',
      spec_sha256: form.spec_sha256,
      specific_rights_conflict_proven: anyRightsHardFail,
      ...(sampleWarningTag ? { sample_warning_tag: sampleWarningTag } : {}),
      ...quotePricing,
      scenarios_checked: evaluations.length,
      evaluated_scenarios: evaluatedScenarioSummary,
      checked_factory_quotes_count: checkedFactoryQuotesCount,
      ...(maxTargetGoodsCnyFor30Pct !== null ? { target_goods_cny_for_30pct: maxTargetGoodsCnyFor30Pct } : {}),
      second_factory_quote_needed: false,
      scratch_scope: bestPackagingRedesign ? null : 'spec_version_only',
      ...(exhausted ? { comparable_offers_exhausted: true } : {}),
      ...(bestPackagingRedesign ? { packaging_redesign_shortlist: bestPackagingRedesign } : {}),
      reasons: [
        ...evaluations.flatMap(e => e.reasons || []).map(sanitizeDiagnosticText),
        ...(maxTargetGoodsCnyFor30Pct === null ? [] : ['需把拿货价压到 ¥' + maxTargetGoodsCnyFor30Pct.toFixed(2) + ' 才达标']),
      ],
    };
    store.updateFormLifecycle(form_id, g1bRes.status, {
      gate1b_result: g1bRes,
      negotiation_shortlist: null,
      packaging_redesign_shortlist: bestPackagingRedesign,
    });
    return {
      form_id, ...g1bRes,
      quote: persistedQuote,
      order_plan: orderPlan,
      early_screen: earlyScreen,
      negotiation_shortlist: null,
      packaging_redesign_shortlist: bestPackagingRedesign,
      proceed_to_gate2_3: false,
    };
  }

  if (anyDeferred) {
    const g1bRes = {
      status: 'deferred',
      spec_sha256: form.spec_sha256,
      ...quotePricing,
      scenarios_checked: evaluations.length,
      evaluated_scenarios: evaluatedScenarioSummary,
      reasons: evaluations.flatMap(e => e.reasons || []),
    };
    store.updateFormLifecycle(form_id, 'deferred', { gate1b_result: g1bRes });
    return {
      form_id,
      status: 'deferred',
      ...quotePricing,
      quote: persistedQuote,
      order_plan: orderPlan,
      early_screen: earlyScreen,
      proceed_to_gate2_3: false,
    };
  }

  if (allSuppliedPass && interiorFailPrices.length === 0 && missingDeclared.length === 0) {
    const latest = store.getCandidateForm(form_id) ?? form;
    const nextStatus = latest.lifecycle_status === 'evaluated' ? 'evaluated' : 'gate1b_passed';
    const g1bRes = {
      status: 'gate1b_passed',
      margin_interval_verdict: 'all_ge_30pct',
      second_factory_quote_needed: false,
      checked_factory_quotes_count: checkedFactoryQuotesCount,
      spec_sha256: latest.spec_sha256,
      ...(sampleWarningTag ? { sample_warning_tag: sampleWarningTag } : {}),
      ...quotePricing,
      spec_version: expectedSpecVersion,
      scenarios_checked: evaluations.length,
      declared_scenario_ids: binding.matches.filter(Boolean).map(d => d.id),
      evaluated_scenarios: evaluatedScenarioSummary,
    };
    store.updateFormLifecycle(form_id, nextStatus, {
      gate1b_result: g1bRes,
      negotiation_shortlist: null,
      packaging_redesign_shortlist: null,
    });
    return {
      form_id,
      status: 'gate1b_passed',
      margin_interval_verdict: 'all_ge_30pct',
      second_factory_quote_needed: false,
      checked_factory_quotes_count: checkedFactoryQuotesCount,
      ...(sampleWarningTag ? { sample_warning_tag: sampleWarningTag } : {}),
      ...quotePricing,
      quote: persistedQuote,
      order_plan: orderPlan,
      early_screen: earlyScreen,
      proceed_to_gate2_3: true,
    };
  }

  // Distinguish 30%-crossing intervals (some scenarios >=30%, some <30%, or interior $50.00/$50.01 cliff crossing) from all-pass and all-fail.
  if (((anyPass || interiorPassPrices.length > 0) && (anyFail || interiorFailPrices.length > 0)) || hasInteriorCliffCrossing) {
    const passingPrices = [...interiorPassPrices];
    const failingPrices = [...interiorFailPrices];
    const margins = [...interiorMargins];
    for (let i = 0; i < evaluations.length; i++) {
      const ev = evaluations[i];
      const p = resolveScenarioEffectivePrice(rawScenarios[i]);
      if (finite(ev.ledger?.margin)) margins.push(ev.ledger.margin);
      if (ev.gate_status === 'pass' || ev.gate_status === 'economic_pass_rights_unsearched') {
        if (finite(p) && !passingPrices.includes(p)) passingPrices.push(p);
      } else if (ev.gate_status === 'fail') {
        if (finite(p) && !failingPrices.includes(p)) failingPrices.push(p);
      }
    }
    const marginRange = margins.length > 0 ? [Math.min(...margins), Math.max(...margins)] : null;
    const anyPendingEval = evaluations.some(ev => ev.gate_status === 'pending' || ev.gate_status === 'deferred');
    const canProceed = allow_crossing_to_gate2_3 === true && missingDeclared.length === 0 && !anyPendingEval && (anyPass || interiorPassPrices.length > 0);
    const g1bRes = {
      status: 'gate1b_pending',
      margin_interval_verdict: 'crosses_30pct',
      spec_sha256: form.spec_sha256,
      checked_factory_quotes_count: checkedFactoryQuotesCount,
      second_factory_quote_needed: !exhausted && checkedFactoryQuotesCount < BUSINESS_THRESHOLDS.max_1688_factories_to_check,
      owner_review_required: !canProceed || hasInteriorCliffCrossing,
      owner_crossing_override: canProceed,
      ...quotePricing,
      spec_version: expectedSpecVersion,
      scenarios_checked: evaluations.length,
      declared_scenario_ids: [...new Set(binding.matches.filter(Boolean).map(d => d.id))],
      evaluated_scenarios: evaluatedScenarioSummary,
      passing_prices_usd: passingPrices,
      failing_prices_usd: failingPrices,
      ...(allSuppliedFail && interiorPassPrices.length > 0 ? { interior_cliff_feasible_prices_usd: interiorPassPrices } : {}),
      ...(allSuppliedPass && interiorFailPrices.length > 0 ? { interior_cliff_failing_prices_usd: interiorFailPrices } : {}),
      ...(quotesToEvaluate.length > 1 ? {
        passing_quote_ids: passingQuoteIds,
        failing_quote_ids: failingQuoteIds,
      } : {}),
      margin_range: marginRange,
      reason: allSuppliedFail && interiorPassPrices.length > 0
        ? `Forward solver found a >=30% feasible interior cliff price ($${interiorPassPrices.join(', $')}) inside the evaluated interval [$${minEvaluatedPrice}, $${maxEvaluatedPrice}]; add the interior cliff price scenario rather than rejecting as all_below_30pct.`
        : (allSuppliedPass && interiorFailPrices.length > 0
          ? `Interior FBA tier cliff ($${interiorFailPrices.join(', $')}) dips below 30% inside [$${minEvaluatedPrice}, $${maxEvaluatedPrice}]; treat as crosses_30pct rather than all_ge_30pct.`
          : (canProceed
            ? 'Gate 1B scenarios cross the 30% pre-ad margin floor across verified quotes/prices; advancing to Gate 2/3 under explicit owner allow_crossing_to_gate2_3 authorization to score [min_total, max_total] without inflating strict qualifying counts.'
            : (anyPendingEval
              ? 'Gate 1B scenarios cross the 30% floor, but one or more active scenarios/quotes remain pending; resolve pending cost inputs before owner crossing override can advance to Gate 2/3.'
              : 'Gate 1B margin interval crosses the 30% pre-ad margin floor across feasible scenarios; retained for owner review (requires explicit allow_crossing_to_gate2_3: true before Gate 2/3 deep spend or a cheaper complete-kit factory quote).'))),
    };
    store.updateFormLifecycle(form_id, 'gate1b_pending', {
      gate1b_result: g1bRes,
      negotiation_shortlist: null,
      packaging_redesign_shortlist: null,
    });
    return {
      form_id, ...g1bRes,
      objective_score_ready: !anyPendingEval && !missingDeclared.length &&
        (checkedFactoryQuotesCount >= BUSINESS_THRESHOLDS.min_1688_factories_before_cost_kill || exhausted),
      quote: persistedQuote,
      quotes: quotesToEvaluate,
      order_plan: orderPlan,
      early_screen: earlyScreen,
      negotiation_shortlist: null,
      packaging_redesign_shortlist: null,
      proceed_to_gate2_3: canProceed,
    };
  }

  const g1bRes = {
    status: 'gate1b_pending',
    margin_interval_verdict: 'incomplete_pending',
    ...quotePricing,
    scenarios_checked: evaluations.length,
    evaluated_scenarios: evaluatedScenarioSummary,
    reasons: [
      ...(missingDeclared.length > 0
        ? [`Gate 1A declared scenario(s) (${missingDeclared.map(d => `${d.id}@$${d.price_usd}`).join(', ')}) were omitted from Gate 1B.`]
        : []),
      ...evaluations.flatMap(e => e.reasons || []),
    ],
  };
  store.updateFormLifecycle(form_id, 'gate1b_pending', { gate1b_result: g1bRes });
  return {
    form_id,
    status: 'gate1b_pending',
    margin_interval_verdict: 'incomplete_pending',
    ...quotePricing,
    quote: persistedQuote,
    order_plan: orderPlan,
    early_screen: earlyScreen,
    proceed_to_gate2_3: false,
  };
}

/** Screen file-supplied scenarios and persisted quotes before receipt-backed adjudication. */
export async function screenPreliminaryBatch(store, {
  items,
  profile,
  as_of_date = new Date().toISOString().slice(0, 10),
  resume_skip_completed = false,
} = {}) {
  if (!Array.isArray(items) || items.length === 0) throw new TypeError('Preliminary screening requires a nonempty items array.');
  if (!profile || typeof profile !== 'object') throw new TypeError('Preliminary screening requires a profile object.');

  const seenFormIds = new Set();
  for (const item of items) {
    const fid = item?.form?.form_id;
    if (typeof fid !== 'string' || !fid.trim()) throw new TypeError('Every batch item requires a nonempty form.form_id.');
    const normFid = fid.trim();
    if (seenFormIds.has(normFid)) throw new TypeError(`Duplicate form_id in batch items: ${normFid}`);
    seenFormIds.add(normFid);
  }

  const report = {
    ingested: [],
    gate1a: [],
    gate1b: [],
    gate2_3: [],
    evaluations: [],
    skipped_zero_incremental: [],
  };

  // Issue #54: Refuse to launch Stage 0/Stage 1 (including Luna triage external AI calls) when Gate 1B queue is CAPTCHA_PAUSED.
  const initialQueue = store.getQueueState('gate1b_1688_queue');
  if (initialQueue && initialQueue.status === 'CAPTCHA_PAUSED') {
    report.batch_paused = true;
    report.pause_status = 'CAPTCHA_PAUSED';
    report.pause_reason = initialQueue.pause_reason ?? '1688 queue is persistently paused (CAPTCHA_PAUSED); clear slider and resume before continuing batch.';
    report.paused_form_id = initialQueue.paused_form_id ?? null;
    report.queue_state = initialQueue;
    report.resumable = true;
    return report;
  }

  // Stage 0: Ingest leads, candidate forms, and links (including validated SocialBridge payloads).
  for (const item of items) {
    const { form } = store.upsertCandidateForm(item.form);
    const linkedLeads = [];
    for (const leadSpec of item.leads ?? []) {
      if (leadSpec && leadSpec.social_bridge) {
        const res = store.ingestSocialBridgeLead(leadSpec.social_bridge, {
          ...leadSpec,
          form_id: form.form_id,
          link_role: leadSpec.link_role ?? 'primary_discovery',
          link_note: leadSpec.link_note ?? null,
        });
        linkedLeads.push({ lead_id: res.lead.lead_id, link_role: res.link?.link_role ?? (leadSpec.link_role ?? 'primary_discovery') });
      } else {
        const { lead } = store.upsertRawLead(leadSpec);
        const { link } = store.linkLeadToForm({
          lead_id: lead.lead_id,
          form_id: form.form_id,
          link_role: leadSpec.link_role ?? 'primary_discovery',
          note: leadSpec.link_note ?? null,
        });
        linkedLeads.push({ lead_id: lead.lead_id, link_role: link.link_role });
      }
    }
    report.ingested.push({ form_id: form.form_id, leads: linkedLeads });
  }

  // Stage 1: Gate 1A ALWAYS runs (0-cost local check, including Gate 0 & price-band guardrails).
  const afterGate1A = [];
  for (const item of items) {
    const formId = item.form.form_id;
    const currentForm = store.getCandidateForm(formId);
    if (currentForm?.lifecycle_status === 'deferred' && resume_skip_completed !== false && item.force_reopen_deferred !== true) {
      report.gate1a.push({
        form_id: formId,
        status: 'deferred',
        reason: 'Preserved existing deferred status in SQLite.',
        proceed_to_gate1b: false,
      });
      continue;
    }
    let priorCachedLuna = null;
    if ((profile.revision ?? 59) >= 59 && currentForm?.gate1a_result_json && item.force_refresh_luna !== true) {
      try {
        const prevG1a = JSON.parse(currentForm.gate1a_result_json);
        if (prevG1a?.spec_sha256 === currentForm.spec_sha256 && prevG1a?.luna_triage?.status === 'ready') {
          priorCachedLuna = prevG1a.luna_triage;
        }
      } catch { /* ignore */ }
    }
    const g1a = screenMarketScenarios(store, {
      form_id: formId,
      scenarios: item.gate1a_scenarios,
      minimum_price_usd: item.minimum_price_usd ?? 29.99,
      specific_rights_conflict: item.specific_rights_conflict ?? 'unknown',
      strong_date_dependency: item.strong_date_dependency ?? 'unknown',
      category_check: item.category_check ?? null,
      gate0_options: item.gate0_options ?? {},
      price_band_analysis: item.price_band_analysis ?? null,
      cluster_bands: item.cluster_bands ?? null,
      profile_revision: profile.revision ?? 59,
      allow_forward_price_discovery: item.allow_forward_price_discovery ?? false,
    });
    let lunaTriageOut = null;
    if (g1a.proceed_to_gate1b && Array.isArray(item.luna_triage_candidates) && item.luna_triage_candidates.length > 0) {
      if (priorCachedLuna) {
        lunaTriageOut = { ...priorCachedLuna, reused_from_persisted_gate1a: true };
      } else {
        lunaTriageOut = await runOptionalStage12LunaTriage({ candidates: item.luna_triage_candidates, gate0Config: item.gate0_options ?? {} });
      }
      if (lunaTriageOut?.status === 'ready') {
        const latestAfterLuna = store.getCandidateForm(formId);
        if (latestAfterLuna && latestAfterLuna.spec_version === currentForm.spec_version) {
          store.updateFormLifecycle(formId, latestAfterLuna.lifecycle_status, {
            gate1a_result: { ...g1a, luna_triage: lunaTriageOut },
          });
        }
      }
    }
    report.gate1a.push({
      form_id: formId,
      ...g1a,
      ...(lunaTriageOut ? { luna_triage: lunaTriageOut } : {}),
    });
    if (g1a.proceed_to_gate1b) {
      const usableQuotes = store.getQuotesForForm(formId).filter(q => isQuoteUsableForForm(q, currentForm, as_of_date));
      afterGate1A.push({
        item,
        form_id: formId,
        expected_spec_version: currentForm.spec_version,
        existing_quote: usableQuotes[0] ?? null,
        existing_quotes: usableQuotes,
      });
    } else if (g1a.gate_status === 'gate1a_rejected') {
      report.skipped_zero_incremental.push({ form_id: formId, stage: 'gate1a_rejected' });
    }
  }

  // Stage 2: Gate 1B serial 1688 queue (isolated sanitized per-form errors + CAPTCHA_PAUSED isolation).
  const readyForReview = [];
  for (const entry of afterGate1A) {
    const { item, form_id: formId, existing_quote: existingQuote, existing_quotes: existingQuotes } = entry;
    const gate1aBeforeGate1b = store.getCandidateForm(formId)?.gate1a_result_json;
    let g1b;
    try {
      const hasVisionInput = Boolean(item.vision_1688_input && typeof item.vision_1688_input === 'object');
      const decision = store.getCalibrationTrackingForForm(formId, entry.expected_spec_version);
      const ownerSelected = decision?.owner_decision_source === 'owner_confirmed' &&
        ['keep', 'sample_check'].includes(decision.owner_decision) && decision.system_verdict === 'crossing_30pct_interval';
      g1b = screenRecordedQuotes(store, {
        form_id: formId,
        simulatedPauseReason: item.simulate_1688_captcha === true ? item.captcha_reason ?? '1688 slider verification appeared' : null,
        early_screen_scenarios: item.early_screen_scenarios,
        existing_quote: existingQuote,
        existing_quotes: item.existing_quotes ?? existingQuotes,
        profile_revision: profile.revision ?? 59,
        require_ui_readback: item.require_ui_readback,
        as_of_date,
        offer_rank_receipt: item.offer_rank_receipt,
        allow_crossing_to_gate2_3: item.allow_crossing_to_gate2_3 ?? (ownerSelected || BUSINESS_THRESHOLDS.allow_crossing_auto_paid_step5),
        manual_owner_entry: item.manual_owner_entry === true,
      });
      if (hasVisionInput) {
        const vision = {
          status: 'unavailable',
          execution_status: 'not_submitted',
          task: '1688-vision',
          reason: existingQuote
            ? 'Existing usable 1688 quote satisfied Gate 1B without fresh sourcing or paid vision precheck.'
            : `Gate 1B did not acquire sourcing queue lease (${g1b?.status ?? 'not_admitted'}); skipping paid vision precheck.`,
        };
        g1b = { ...g1b, vision_1688_precheck: vision };
      }
    } catch (error) {
      const safeErr = sanitizeDiagnosticText(error?.message || 'Gate 1B quote validation failed.');
      const errRes = { status: 'gate1b_pending', error: safeErr };
      const latestNow = store.getCandidateForm(formId);
      if (latestNow?.spec_version === entry.expected_spec_version &&
        latestNow.gate1a_result_json === gate1aBeforeGate1b &&
        !hasTerminalRejectionOrDeferralOnCurrentSpec(latestNow).blocked) {
        store.updateFormLifecycle(formId, 'gate1b_pending', { gate1b_result: errRes });
      }
      g1b = { form_id: formId, ...errRes, proceed_to_gate2_3: false };
    }
    report.gate1b.push(g1b);
    if ((profile.revision ?? 59) >= 59 && (g1b.status === 'captcha_paused' || g1b.queue_status === 'CAPTCHA_PAUSED')) {
      report.batch_paused = true;
      report.pause_status = 'CAPTCHA_PAUSED';
      report.pause_reason = g1b.pause_reason ?? '1688 session requires owner verification (CAPTCHA_PAUSED).';
      report.paused_form_id = formId;
      report.completed_gate1b_form_ids = [...readyForReview];
      report.pending_form_ids = afterGate1A
        .map(e => e.form_id)
        .filter(fid => !readyForReview.includes(fid));
      report.queue_state = store.getQueueState('gate1b_1688_queue');
      report.resumable = true;
      return report;
    }
    const objectiveOnly = !g1b.proceed_to_gate2_3 && g1b.objective_score_ready === true;
    if (g1b.proceed_to_gate2_3 || objectiveOnly) {
      readyForReview.push(formId);
    } else if (g1b.status === 'gate1b_rejected') {
      report.skipped_zero_incremental.push({ form_id: formId, stage: 'gate1b_rejected' });
    }
  }

  for (const formId of readyForReview) {
    report.gate2_3.push({ form_id: formId, status: 'awaiting_source_receipts',
      reason: '初筛完成，等待当前规格的原始回执包再计算正式选品结果。', attempt_ids: [] });
  }

  return {
    ...report,
    queue_state: store.getQueueState('gate1b_1688_queue'),
    quota_summary: store.getQuotaSummary(),
  };
}

export function buildAutoEarlyScreenScenariosFromGate1A(gate1aScenarios = [], {
  saleable_unit = '1 complete saleable set',
  profile_revision = 59,
  specific_rights_conflict = 'unknown',
  strong_date_dependency = false,
} = {}) {
  return (Array.isArray(gate1aScenarios) ? gate1aScenarios : []).map((rawSc, idx) => {
    const salesWin = rawSc.sales_window ?? FBA_2027_DEFAULT_OFF_PEAK_WINDOW;
    const storWin = rawSc.storage_window ?? FBA_2027_DEFAULT_OFF_PEAK_STORAGE_WINDOW;
    const inbWin = rawSc.inbound_window ?? FBA_2027_DEFAULT_INBOUND_WINDOW;
    const est = estimateGate1A2027({
      ...rawSc,
      sales_window: salesWin,
      storage_window: storWin,
      inbound_window: inbWin,
      margin_floor: 0.30,
      min_landed_domestic_usd: null,
      domestic_freight_usd: null,
      profile_revision,
    });
    const refTerms = rawSc.referral_terms ?? {};
    const resolvedHeadhaulUsd = finite(rawSc.headhaul_usd)
      ? rawSc.headhaul_usd
      : (finite(est.components?.headhaul?.amount_usd)
        ? est.components.headhaul.amount_usd
        : (finite(est.components?.headhaul_usd) ? est.components.headhaul_usd : null));
    return {
      ...rawSc,
      profile_revision,
      id: nonemptyStr(rawSc.id) ? rawSc.id.trim() : `scenario-${idx + 1}`,
      saleable_unit: nonemptyStr(rawSc.saleable_unit) ? rawSc.saleable_unit.trim() : saleable_unit,
      order_units: rawSc.order_units ?? 100,
      first_order_promotion: false,
      goods_first_order_promotion: false,
      headhaul: rawSc.headhaul ?? (resolvedHeadhaulUsd !== null
        ? {
          usd_per_unit: resolvedHeadhaulUsd,
          bond_included: true,
        }
        : null),
      refund_fraction: rawSc.refund_fraction ?? 0.04,
      physical_return_fraction: rawSc.physical_return_fraction ?? rawSc.refund_fraction ?? 0.04,
      return_threshold: est.components?.returns_processing?.return_threshold ?? 0.081,
      returns_processing_usd: est.components?.returns_processing?.expected_fee_per_shipped_unit_usd ?? 0,
      is_apparel_or_shoes: Boolean(rawSc.is_apparel === true || rawSc.is_shoes === true),
      referral_terms: {
        referral_fraction: refTerms.referral_fraction ?? 0.15,
        refund_admin_fraction: refTerms.refund_admin_fraction ?? 0.20,
        refund_admin_cap_usd: refTerms.refund_admin_cap_usd ?? 5.00,
        minimum_referral_usd: refTerms.minimum_referral_usd ?? refTerms.minimum_referral_fee_usd ?? 0.30,
      },
      fulfillment_usd: est.components?.fulfillment?.total_usd ?? null,
      placement_usd: est.components?.placement?.selected_usd ?? null,
      ...(rawSc.placement_split_option ?? est.components?.placement?.split_option
        ? { placement_split_option: rawSc.placement_split_option ?? est.components?.placement?.split_option }
        : {}),
      storage: {
        cubic_feet_per_unit: est.components?.storage?.cubic_feet ?? null,
        rate_usd_per_cuft_month: est.components?.storage?.rate_usd_per_cuft_month ?? null,
        average_inventory_days: est.components?.storage?.average_inventory_days ?? 45,
      },
      operating_period: 'off_peak',
      operating_months: [2, 3, 4, 5, 6, 7, 8, 9],
      fee_context: {
        marketplace: 'US',
        currency: 'USD',
        package_ref: `pkg-auto-${idx + 1}`,
        sales: salesWin,
        storage: storWin,
        inbound: inbWin,
      },
      collection_rate: rawSc.collection_rate ?? 0.006,
      other_applicable_usd: rawSc.other_applicable_usd ?? 0,
      specific_rights_conflict: rawSc.specific_rights_conflict ?? specific_rights_conflict,
      strong_date_dependency: rawSc.strong_date_dependency ?? strong_date_dependency,
    };
  });
}
