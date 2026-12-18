/**
 * Layer 1: Unified unit-economics cost ledger.
 * Imports ONLY src/utils/, src/business-thresholds.mjs, src/rates/index.mjs, and src/fba-calculator.mjs.
 */
import { BARE_GOODS_DISCLOSURE_ZH, BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { addBigRat, divBigRat, mulBigRat, ratCmp, roundBigRat, subBigRat, toBigRat } from './utils/rational.mjs';
import { storageMonthsForLedger } from './utils/dates.mjs';
import { finite } from './utils/objects.mjs';
import {
  hasProhibited2026PeakExtrapolation,
  netReferral,
  collectionFromDisbursement,
  fraction,
} from './rates/index.mjs';
import {
  validateFeeBasis,
  validateSkuLinesR58,
  evaluateSingleFactoryCompleteKit,
  resolveConsistentNumeric,
  usesBareGoodsScreening,
  ledgerReturnTerms,
  resolveConsistentSkuLines,
  resolveUniquePackageByRef,
  resolveEffectivePricing,
  collectLedgerFlag,
  storageMeets2027Floor,
  collectStructuredHeadhaulSpecs,
  computeHeadhaulWithA4Rules,
  ledgerHeadhaulTariff,
  resolveCouponCharge2027,
  classifySizeTier2027,
  isAmazonOptimizedPlacementVerified2027,
  lookupUnifiedFulfillmentFee2027,
  priceBand2027,
} from './fba-calculator.mjs';

export { netReferral, collectionFromDisbursement };

export const REQUIRED_COSTS = Object.freeze([
  'procurement', 'domestic_freight', 'headhaul', 'referral', 'fulfillment',
  'placement', 'storage', 'returns_processing', 'returns_disposal',
  'collection', 'other_applicable', 'recovery_credit',
]);
const round = (n) => Math.round((n + Number.EPSILON) * 1e10) / 1e10;
const VERIFIED_LINE_RATIONALS = new WeakMap();

export function resolveSharedLedgerPackage(ledger, { preferredLine = null, externalPackages = undefined } = {}) {
  if (!ledger || typeof ledger !== 'object') return { pkg: null, conflict: false };
  const pkgRef = ledger.fee_context?.package_ref;
  const pool = Array.isArray(ledger.packages) && ledger.packages.length > 0
    ? ledger.packages
    : (Array.isArray(externalPackages) && externalPackages.length > 0 ? externalPackages : undefined);
  const poolRes = resolveUniquePackageByRef(pool, pkgRef);
  if (poolRes.present && !poolRes.valid) return { pkg: null, conflict: true };

  const candidates = [poolRes.pkg, ledger.pkg];
  const lines = Array.isArray(ledger.lines) ? ledger.lines : [];
  for (const line of [preferredLine, ...lines]) {
    const basis = line?.fee_basis;
    if (basis?.package_ref == null || !pkgRef || basis.package_ref === pkgRef) candidates.push(basis?.pkg);
  }
  const packages = new Set(candidates.filter(pkg => pkg && typeof pkg === 'object' && !Array.isArray(pkg)));
  if (!packages.size) return { pkg: null, conflict: false };

  const sigOf = p => {
    const cls = classifySizeTier2027(p);
    if (!cls || cls.status === 'invalid_package') return null;
    const sides = [cls.longest_in, cls.median_in, cls.shortest_in];
    if (sides.some(v => !finite(v) || v <= 0) || !finite(cls.unit_weight_lb) || cls.unit_weight_lb <= 0) return null;
    return [...sides, cls.unit_weight_lb];
  };
  let baseSig = null;
  let chosen;
  for (const cand of packages) {
    chosen ??= cand;
    const sig = sigOf(cand);
    if (!sig) continue;
    if (!baseSig) {
      baseSig = sig;
      chosen = cand;
    } else if (sig.some((v, idx) => Math.abs(v - baseSig[idx]) > 1e-4)) {
      return { pkg: null, conflict: true };
    }
  }
  return { pkg: chosen, conflict: false };
}

function recordExactCost(line, amount) {
  line.exact_usd_rational = { num: amount.n.toString(), den: amount.d.toString() };
  VERIFIED_LINE_RATIONALS.set(line, amount);
}

function verifiedSerializedRational(line) {
  const rat = line?.exact_usd_rational;
  if (!rat || typeof rat !== 'object' || typeof rat.num !== 'string' || typeof rat.den !== 'string') return null;
  if (!/^\d+$/.test(rat.num) || !/^[1-9]\d*$/.test(rat.den)) return null;
  const n = BigInt(rat.num);
  const d = BigInt(rat.den);
  if (!finite(line.amount_usd) || roundBigRat(n, d, 10) !== line.amount_usd) return null;
  return { n, d };
}

// Use the same unrounded cost lines for the margin gate and an optional upgrade.
function marginRoomUsd(ledger, floor) {
  if (!ledger || ledger.margin === null || !finite(floor)) return null;
  const one = toBigRat(1);
  const netRevenue = mulBigRat(toBigRat(ledger.price_usd), subBigRat(one, toBigRat(ledger.refund_fraction)));
  if (netRevenue.n <= 0n) return null;
  const maximumCost = mulBigRat(netRevenue, subBigRat(one, toBigRat(floor)));
  const excluded = new Set([...(ledger.pending_lines ?? []), ...(ledger.deferred_lines ?? [])]);
  let cost = toBigRat(0);
  for (const line of ledger.lines ?? []) {
    if (excluded.has(line.id)) continue;
    const amount = VERIFIED_LINE_RATIONALS.get(line) ?? verifiedSerializedRational(line) ?? toBigRat(line.amount_usd);
    cost = line.id === 'recovery_credit' ? subBigRat(cost, amount) : addBigRat(cost, amount);
  }
  return subBigRat(maximumCost, cost);
}

export function ledgerMeetsMarginFloor(ledger, floor) {
  return marginRoomUsd(ledger, floor)?.n >= 0n;
}

export function lightChangeAllowance(calculation, ledger, extraCny = null) {
  const fx = ledgerFx(ledger);
  const room = calculation?.scoring_supported && marginRoomUsd(calculation, BUSINESS_THRESHOLDS.pre_ad_margin_floor);
  if (!fx || !room || room.n < 0n) return null;
  const cny = mulBigRat(room, toBigRat(fx));
  return {
    max_extra_total_cny: Number(cny.n * 100n / cny.d) / 100,
    ...(finite(extraCny) && extraCny >= 0 && { affordable: ratCmp(toBigRat(extraCny), cny) <= 0 }),
  };
}

function deriveExactCnyLineRat(lineId, deriv) {
  if (!deriv || typeof deriv !== 'object' || !finite(deriv.fx) || deriv.fx <= 0) return null;
  const fxR = toBigRat(deriv.fx);
  if (['procurement', 'domestic_freight'].includes(lineId) && finite(deriv.cny_per_unit) && deriv.cny_per_unit >= 0) {
    return divBigRat(toBigRat(deriv.cny_per_unit), fxR);
  }
  if (lineId === 'domestic_freight' && finite(deriv.cny_total) && deriv.cny_total >= 0 &&
      Number.isSafeInteger(deriv.order_units) && deriv.order_units >= 100) {
    return divBigRat(toBigRat(deriv.cny_total), mulBigRat(toBigRat(deriv.order_units), fxR));
  }
  if (lineId === 'headhaul') {
    const hh = computeHeadhaulWithA4Rules(deriv, deriv.fx, deriv.order_units ?? null);
    return hh.exact_usd_rational;
  }
  return null;
}

function ledgerFx(ledger) {
  const inputs = ledger?.source_inputs;
  const procurement = ledger?.lines?.find(line => line.id === 'procurement');
  const freight = ledger?.lines?.find(line => line.id === 'domestic_freight');
  return [inputs?.fx_cny_per_usd, inputs?.fx_usdcny, ledger?.fx_cny_per_usd,
    procurement?.fx_cny_per_usd, freight?.fx_cny_per_usd].find(value => finite(value) && value > 0);
}

// The maximum repeat-order goods price keeps freight and all other costs fixed.
// A negative result means that even free goods cannot meet the margin floor.
export function targetGoodsCnyFor30Pct(calculation, ledger = {}) {
  if (!calculation) return null;
  const fx = ledgerFx(ledger);
  const floorToCent = value => Math.floor((value + 1e-9) * 100) / 100;
  const goodsUsd = calculation.procurement_cap_at_30pct_usd;
  if (finite(goodsUsd) && fx) return floorToCent(goodsUsd * fx);

  const landedCny = calculation.landed_domestic_cap_at_30pct_cny ??
    (finite(calculation.landed_domestic_cap_at_30pct_usd) && fx ? calculation.landed_domestic_cap_at_30pct_usd * fx : null);
  const freightUsd = calculation.lines?.find(line => line.id === 'domestic_freight')?.amount_usd ??
    ledger?.lines?.find(line => line.id === 'domestic_freight')?.amount_usd;
  if (!finite(landedCny)) return null;
  if (freightUsd === 0 || calculation.bare_goods_screening === true || calculation.cost_basis === 'bare_goods_1688') {
    return floorToCent(landedCny);
  }
  return finite(freightUsd) && fx ? floorToCent(landedCny - freightUsd * fx) : null;
}

export function hasVerifiedPrimeTier(ledger, fulfillment = ledger.lines.find(line => line.id === 'fulfillment')) {
  return (ledger.prime_exclusive_discount_usd > 0 || ledger.prime_exclusive_discount_pct > 0) &&
    (fulfillment?.fulfillment_promo_tier_verified === true || ledger.fulfillment_promo_tier_verified === true);
}

export function calculateEconomics(input, options = {}) {
  const isR59Plus = (options.profileRevision ?? 59) >= 59;
  const pricing = resolveEffectivePricing(input);
  if (!pricing.valid && (input?.list_price_usd !== undefined || input?.net_effective_price_usd !== undefined ||
    input?.ongoing_coupon_usd !== undefined || input?.ongoing_coupon_pct !== undefined ||
    input?.prime_exclusive_discount_usd !== undefined || input?.prime_exclusive_discount_pct !== undefined ||
    input?.promo_basis_already_net === true)) {
    throw new TypeError(pricing.reason);
  }
  const { id, saleable_unit, refund_fraction: r, assumptions } = input;
  const p = pricing.valid ? pricing.net_effective_price_usd : input.price_usd;
  if (!id || !saleable_unit || !finite(p) || p <= 0 || !Array.isArray(input.lines) ||
    !Array.isArray(assumptions) || !assumptions.length) throw new TypeError('A coherent named saleable-unit scenario is required');
  const cnyDerivations = new Map();
  const lines = input.lines.map(line => {
    const copy = { ...line };
    if (copy.cny_derivation !== undefined) {
      cnyDerivations.set(copy.id, copy.cny_derivation);
      delete copy.cny_derivation;
    }
    // Never accept untrusted caller-injected exact_usd_rational; only calculateEconomics attaches verified rationals.
    delete copy.exact_usd_rational;
    return copy;
  });
  if (r != null) fraction(r, 'refund_fraction');
  const isBareGoodsLedger = isR59Plus && usesBareGoodsScreening(input);
  const map = new Map();
  for (const line of lines) {
    if (!REQUIRED_COSTS.includes(line.id) || map.has(line.id)) throw new TypeError(`Unknown or duplicate cost: ${line.id}`);
    if (!['sourced', 'estimated', 'not_applicable', 'pending', 'deferred'].includes(line.status) ||
      typeof line.basis !== 'string' || !line.basis.trim()) throw new TypeError(`Cost status and basis required: ${line.id}`);
    if (line.amount_usd !== null && (!finite(line.amount_usd) || line.amount_usd < 0)) throw new TypeError(`Invalid amount: ${line.id}`);
    const advisoryFreight = isBareGoodsLedger && line.id === 'domestic_freight';
    if (!advisoryFreight && line.status === 'not_applicable' && line.amount_usd !== 0) {
      throw new TypeError(`Not-applicable cost must be explicit zero: ${line.id}`);
    }
    if (r == null && (line.id === 'referral' || line.id === 'collection' ||
      (line.id === 'returns_processing' && input.physical_return_fraction == null))) {
      line.status = 'pending';
      line.amount_usd = null;
    }
    map.set(line.id, line);
  }
  if (isBareGoodsLedger) {
    const freight = map.get('domestic_freight') ?? { id: 'domestic_freight' };
    if (!map.has(freight.id)) {
      lines.push(freight);
      map.set(freight.id, freight);
    }
    const advisory = freight.domestic_freight_advisory_cny_total ?? cnyDerivations.get(freight.id)?.cny_total;
    if (finite(advisory) && advisory >= 0) freight.domestic_freight_advisory_cny_total = advisory;
    if (freight.amount_usd > 0) freight.domestic_freight_advisory_usd = freight.amount_usd;
    // Do not let the exact CNY derivation restore a charge during recomputation.
    cnyDerivations.delete(freight.id);
    Object.assign(freight, {
      amount_usd: 0,
      status: 'not_applicable',
      bare_goods_screening: true,
      basis: BARE_GOODS_DISCLOSURE_ZH,
    });
  }
  let refundComponents = null, payoutComponents = null, returnsComponents = null;
  const amazonDeductions = ['referral', 'fulfillment', 'placement', 'storage', 'returns_processing', 'returns_disposal'];

  let r58ReturnsInvalid = false;
  let r58HeadhaulInvalid = false;
  let headhaulConflictReason = null;
  let headhaulA4Applied = null;
  let headhaulAdvisoryReplenishmentNote = null;
  let r58StorageInvalid = false;
  let r58FulfillmentInvalid = false;
  let r59PlacementInvalid = false;
  const procLine = map.get('procurement');
  const kitCheck = evaluateSingleFactoryCompleteKit({ cost_ledger: input, procLine,
    expected_components: input.expected_components ?? input.saleable_set_composition ?? null,
  });
  let r58ProcInvalid = kitCheck.is_cross_factory_or_incomplete;
  const r59KitCheck = isR59Plus || r58ProcInvalid ? kitCheck : null;
  // Check the procurement, freight, package and FBA evidence used by this ledger.
  {
    const skuRes = resolveConsistentSkuLines(input, procLine);
    if (skuRes.conflict) {
      r58ProcInvalid = true;
    } else if (skuRes.present && procLine && procLine.status !== 'pending') {
      const skuCheck = validateSkuLinesR58(skuRes.skuLines, procLine.order_units, procLine.amount_usd, [
        procLine.fx_cny_per_usd, input.fx_cny_per_usd, input.source_inputs?.fx_cny_per_usd,
      ], procLine.regular_goods_cny_total);
      if (!skuCheck.valid) {
        r58ProcInvalid = true;
      } else {
        // Recompute exact unit procurement USD and preserve verified rational in module-private WeakMap.
        procLine.amount_usd = skuCheck.expected_proc_usd;
        recordExactCost(procLine, {
          n: BigInt(skuCheck.exact_usd_rational.num),
          d: BigInt(skuCheck.exact_usd_rational.den),
        });
      }
    }
    if (procLine && procLine.status !== 'pending' && !VERIFIED_LINE_RATIONALS.has(procLine) &&
        finite(input.source_inputs?.goods_cny_per_unit) && input.source_inputs.goods_cny_per_unit >= 0) {
      const fxCheckProc = resolveConsistentNumeric(
        [procLine.fx_cny_per_usd, input.fx_cny_per_usd, input.source_inputs?.fx_cny_per_usd],
        v => finite(v) && v > 0,
      );
      if (fxCheckProc.present && fxCheckProc.valid) {
        const derivedProcRat = divBigRat(toBigRat(input.source_inputs.goods_cny_per_unit), toBigRat(fxCheckProc.value));
        const expectedProcUsd = roundBigRat(derivedProcRat.n, derivedProcRat.d, 10);
        if (!options.requireFeeBasis || (finite(procLine.amount_usd) && Math.abs(procLine.amount_usd - expectedProcUsd) <= 1e-9)) {
          procLine.amount_usd = expectedProcUsd;
            recordExactCost(procLine, derivedProcRat);
        }
      }
    }
    if (!options.requireFeeBasis) {
      for (const [lineId, deriv] of cnyDerivations.entries()) {
        if (lineId === 'headhaul' && isR59Plus) continue;
        const targetLine = map.get(lineId);
        if (!targetLine || targetLine.status === 'pending' || VERIFIED_LINE_RATIONALS.has(targetLine)) continue;
        const derivedRat = deriveExactCnyLineRat(lineId, deriv);
        if (derivedRat) {
          targetLine.amount_usd = roundBigRat(derivedRat.n, derivedRat.d, 10);
          recordExactCost(targetLine, derivedRat);
        }
      }
    }
    let headhaulSpecsForPlacement = [];
    if (isR59Plus) {
      // H11 + Issue #5: Check ALL supplied structured headhaul specs consistently across strict and non-strict modes.
      const hhLine = map.get('headhaul');
      const rawHhSpecs = collectStructuredHeadhaulSpecs(
        cnyDerivations.get('headhaul'),
        input.headhaul,
        input.source_inputs?.headhaul,
      );
      headhaulSpecsForPlacement = rawHhSpecs;
      if (hhLine && hhLine.status !== 'pending' && rawHhSpecs.length > 0) {
        let firstCalc = null;
        let firstExpectedUsd = null;
        for (const rawHhSpec of rawHhSpecs) {
          const hhCalc = ledgerHeadhaulTariff(input, procLine, rawHhSpec);
          if (hhCalc.weight_conflict || hhCalc.missing_surcharge_quote || !hhCalc.exact_usd_rational) {
            r58HeadhaulInvalid = true;
            if (hhCalc.weight_conflict && hhCalc.conflict_reason) headhaulConflictReason = hhCalc.conflict_reason;
            if (hhCalc.a4_applied) headhaulA4Applied = hhCalc.a4_applied;
            break;
          }
          const expectedHhUsd = hhCalc.amount_usd;
          if (firstExpectedUsd !== null && Math.abs(firstExpectedUsd - expectedHhUsd) > 0.005) {
            r58HeadhaulInvalid = true;
            headhaulConflictReason = `Conflicting structured headhaul specs compute different per-unit costs ($${firstExpectedUsd} vs $${expectedHhUsd}).`;
            break;
          }
          if (!firstCalc) {
            firstCalc = hhCalc;
            firstExpectedUsd = expectedHhUsd;
          }
        }
        if (!r58HeadhaulInvalid && firstCalc) {
          if (firstCalc.a4_applied) headhaulA4Applied = firstCalc.a4_applied;
          if (firstCalc.advisory_replenishment_note) headhaulAdvisoryReplenishmentNote = firstCalc.advisory_replenishment_note;
          if (options.requireFeeBasis && finite(hhLine.amount_usd) && Math.abs(hhLine.amount_usd - firstExpectedUsd) > 0.005) {
            r58HeadhaulInvalid = true;
          } else {
            hhLine.amount_usd = firstExpectedUsd;
            recordExactCost(hhLine, firstCalc.exact_usd_rational);
          }
        }
      }
    }

    const pkgRef = input?.fee_context?.package_ref;
    const pkgRes = resolveUniquePackageByRef(input?.packages, pkgRef);
    const sharedPkgRes = isR59Plus ? resolveSharedLedgerPackage(input, { externalPackages: options?.externalPackages }) : { pkg: pkgRes.pkg, conflict: false };
    const matchedPkg = pkgRes.pkg;
    // Only a line with its own package can change precedence among equivalent references.
    const packageFor = line => (line.fee_basis?.pkg
      ? resolveSharedLedgerPackage(input, { preferredLine: line, externalPackages: options.externalPackages })
      : sharedPkgRes).pkg ?? matchedPkg;
    if ((pkgRes.present && !pkgRes.valid) || sharedPkgRes.conflict) {
      r58StorageInvalid = true;
      r58ReturnsInvalid = true;
      if (isR59Plus) {
        r58FulfillmentInvalid = true;
        r59PlacementInvalid = true;
      }
    }

    const storageLine = map.get('storage');
    const storageMonths = storageMonthsForLedger(input.fee_context?.storage, options.operatingMonths);
    if (storageLine && !storageMeets2027Floor(input, storageLine, storageMonths)) {
      r58StorageInvalid = true;
    }
    const fulLine = map.get('fulfillment');
    const salesWinForFul = input.fee_context?.sales;
    if (fulLine && fulLine.status !== 'pending' && salesWinForFul?.through > '2027-10-14' &&
      hasProhibited2026PeakExtrapolation(fulLine, input)) {
      r58FulfillmentInvalid = true;
    }
    if (isR59Plus && fulLine && fulLine.status !== 'pending' && finite(fulLine.amount_usd) &&
      pricing.has_ongoing_discount && !hasVerifiedPrimeTier(input, fulLine) &&
      finite(pricing.list_price_usd) && priceBand2027(pricing.list_price_usd) !== priceBand2027(p) &&
      fulLine.fee_basis?.sp_api_calibrated !== true && fulLine.fee_basis?.calculator_verified !== true) {
      if (fulLine.fee_basis?.price_band === priceBand2027(p)) {
        r58FulfillmentInvalid = true;
      } else {
        const fulPkg = packageFor(fulLine);
        const in2027OffPeakSales = !salesWinForFul || (
          typeof salesWinForFul.from === 'string' && typeof salesWinForFul.through === 'string' &&
          salesWinForFul.from >= '2027-01-15' && salesWinForFul.through <= '2027-10-14'
        );
        if (fulPkg && in2027OffPeakSales) {
          const apparelFlag = collectLedgerFlag(input, 'is_apparel_or_shoes', fulPkg);
          const dgFlag = collectLedgerFlag(input, 'is_dangerous_goods', fulPkg);
          if (apparelFlag.valid && dgFlag.valid) {
            const expectedListFul = lookupUnifiedFulfillmentFee2027({
              pkg: fulPkg,
              price_usd: p,
              list_price_usd: pricing.list_price_usd,
              has_ongoing_coupon: true,
              has_prime_discount: false,
              fee_category: fulLine.fee_basis?.fee_category ?? input.fee_category,
              is_apparel: input.is_apparel,
              is_shoes: input.is_shoes,
              is_apparel_or_shoes: apparelFlag.value === true,
              is_dangerous_goods: dgFlag.value === true,
              is_sipp: fulLine.fee_basis?.is_sipp ?? input.is_sipp ?? fulPkg.is_sipp,
              requires_amazon_packaging: fulLine.fee_basis?.requires_amazon_packaging ?? input.requires_amazon_packaging ?? fulPkg.requires_amazon_packaging,
            });
            if (expectedListFul.status === 'verified' && fulLine.amount_usd < expectedListFul.total_usd - 0.005) {
              r58FulfillmentInvalid = true;
            }
          }
        }
      }
    }

    const placeLine = map.get('placement');
    if (isR59Plus && placeLine && placeLine.status !== 'pending' && finite(placeLine.amount_usd)) {
      const placePkg = packageFor(placeLine);
      const placeSplitOpt = placeLine.split_option ?? placeLine.fee_basis?.split_option ?? input.placement_split_option ?? null;
      const placeOverFlag = collectLedgerFlag(input, 'is_oversize', placePkg);
      const placeAppFlag = collectLedgerFlag(input, 'is_apparel_or_shoes', placePkg);
      const placeDgFlag = collectLedgerFlag(input, 'is_dangerous_goods', placePkg);
      const pkgCls = placePkg && placeAppFlag.valid && placeDgFlag.valid
        ? classifySizeTier2027(placePkg, { is_apparel: placeAppFlag.value === true, is_dangerous_goods: placeDgFlag.value === true })
        : null;
      const declaredPlaceTier = String(
        placeLine.size_tier ??
        placeLine.fee_basis?.size_tier ??
        map.get('fulfillment')?.fee_basis?.size_tier ??
        input.size_tier ??
        '',
      ).trim().toLowerCase();
      const isConfirmedOversize = placeOverFlag.value === true ||
        pkgCls?.tier_family === 'oversize' ||
        (declaredPlaceTier.includes('oversize') && (!pkgCls || pkgCls.tier_family === 'oversize')) ||
        (placeLine.fee_basis?.exempt_oversize_tier === true && (!pkgCls || pkgCls.tier_family === 'oversize'));
      const hasNonOversizeEvidence =
        placePkg !== null ||
        placeOverFlag.value === false ||
        (declaredPlaceTier.length > 0 && !declaredPlaceTier.includes('oversize'));
      if (!isConfirmedOversize &&
        (placeSplitOpt === 'amazon_optimized' || (hasNonOversizeEvidence && round(placeLine.amount_usd) === 0))) {
        const hhLineForPlace = map.get('headhaul');
        const allPlacementHeadhaulObjs = [
          ...headhaulSpecsForPlacement,
          input.headhaul,
          input.source_inputs?.headhaul,
          hhLineForPlace,
          hhLineForPlace?.fee_basis,
          placeLine,
          placeLine.fee_basis,
          input,
        ].filter(o => o && typeof o === 'object' && !Array.isArray(o));
        const placeHeadhaulScope = placeLine.headhaul_destination_scope ??
          placeLine.fee_basis?.headhaul_destination_scope ??
          input.headhaul_destination_scope ??
          hhLineForPlace?.destination_scope ??
          hhLineForPlace?.fee_basis?.destination_scope ??
          null;
        const placeHeadhaulRate = [
          placeLine.headhaul_rate_cny_per_kg, placeLine.fee_basis?.headhaul_rate_cny_per_kg,
          input.headhaul_rate_cny_per_kg, hhLineForPlace?.rate_cny_per_kg,
        ].find(finite) ?? null;
        const placeSteadyState = placeLine.steady_state_replenishment ??
          placeLine.fee_basis?.steady_state_replenishment ??
          input.steady_state_replenishment ??
          headhaulSpecsForPlacement[0]?.steady_state_replenishment ??
          (input.headhaul && typeof input.headhaul === 'object' ? input.headhaul.steady_state_replenishment : undefined) ??
          true;
        // The placement check already rejects any US-West rate or scope in the supplied evidence.
        const optVerified = isAmazonOptimizedPlacementVerified2027({
          identical_cartons_count: placeLine.identical_cartons_count ??
            placeLine.fee_basis?.identical_cartons_count ??
            input.identical_cartons_count ??
            null,
          multi_destination_headhaul_verified: placeLine.multi_destination_headhaul_verified ??
            placeLine.fee_basis?.multi_destination_headhaul_verified ??
            input.multi_destination_headhaul_verified ??
            undefined,
          steady_state_replenishment: placeSteadyState,
          headhaul: headhaulSpecsForPlacement[0] ?? (input.headhaul && typeof input.headhaul === 'object' ? input.headhaul : null),
          extra_headhauls: allPlacementHeadhaulObjs,
          headhaul_rate_cny_per_kg: placeHeadhaulRate,
          headhaul_destination_scope: placeHeadhaulScope,
        });
        if (!optVerified) {
          r59PlacementInvalid = true;
        }
      }
    }

    const retLine = map.get('returns_processing');
    const terms = ledgerReturnTerms(input, retLine, pkgRes, {
      isR59: isR59Plus,
      sales: input.fee_context?.sales,
      evidence: options.requireFeeBasis ? new Set(options.evidenceIds ?? []) : null,
    });
    if (terms.code) {
      r58ReturnsInvalid = true;
    } else if (retLine && retLine.status !== 'pending') {
      const { physical, assumed, isApparel, threshold, fee, chargeable, exemption } = terms;
      const excess = chargeable ? (isApparel ? physical : round(physical - threshold)) : 0;
      const expected = chargeable ? round(excess * fee) : 0;
      if (chargeable && finite(retLine.amount_usd) && Math.abs(retLine.amount_usd - expected) > 1e-6) {
        r58ReturnsInvalid = true;
      } else if ((isApparel || threshold !== null || exemption) && (!chargeable || finite(retLine.amount_usd))) {
        if (chargeable) retLine.amount_usd = expected;
        returnsComponents = {
          r_refund: r, r_physical: physical, physical_return_proxy_assumed: assumed,
          is_apparel_or_shoes: isApparel, return_threshold: threshold, per_return_fee_usd: fee,
          excess_return_fraction: excess, expected_fee_per_shipped_unit_usd: expected, exemption,
        };
      }
    }
  }

  const { campaignUnits: couponCampaignUnits, includeFlatFee: includeCouponCampaignFlat,
    fee: couponFeeR59 } = resolveCouponCharge2027(input, p, isR59Plus);
  let extraCouponAmazonDeductionUsd = 0;
  if (couponFeeR59.applicable && couponFeeR59.per_unit_usd > 0) {
    const otherLine = map.get('other_applicable');
    const declaredInOther = Boolean(
      input.coupon_fee_already_in_other === true ||
      otherLine?.coupon_fee_included === true ||
      (Array.isArray(otherLine?.components) && otherLine.components.includes('coupon_redemption')),
    );
    const alreadyHasCoupon = Boolean(
      declaredInOther &&
      otherLine &&
      finite(otherLine.amount_usd) &&
      otherLine.amount_usd >= couponFeeR59.per_unit_usd - 1e-6,
    );
    if (otherLine && alreadyHasCoupon) {
      otherLine.coupon_campaign_units = otherLine.coupon_campaign_units ?? couponCampaignUnits;
      otherLine.include_coupon_campaign_flat = otherLine.include_coupon_campaign_flat ?? includeCouponCampaignFlat;
    }
    if (alreadyHasCoupon && otherLine.payee !== 'amazon') {
      extraCouponAmazonDeductionUsd = finite(otherLine.amazon_portion_usd) && otherLine.amazon_portion_usd > 0
        ? otherLine.amazon_portion_usd
        : couponFeeR59.per_unit_usd;
    } else if (!alreadyHasCoupon && otherLine && otherLine.status !== 'pending' && finite(otherLine.amount_usd)) {
      const priorExternalAmt = otherLine.payee === 'external' && otherLine.amount_usd > 0 ? otherLine.amount_usd : 0;
      const prevAmt = otherLine.amount_usd;
      otherLine.amount_usd = round(prevAmt + couponFeeR59.per_unit_usd);
      otherLine.status = 'estimated';
      otherLine.coupon_fee_included = true;
      otherLine.coupon_campaign_units = couponCampaignUnits;
      otherLine.include_coupon_campaign_flat = includeCouponCampaignFlat;
      const couponBasisLabel = includeCouponCampaignFlat
        ? `Amazon ongoing coupon redemption fee ($5/${couponCampaignUnits} + 2.5%)`
        : 'Amazon ongoing coupon redemption fee (2.5% variable; $5 campaign flat excluded)';
      otherLine.basis = prevAmt > 0
        ? `${otherLine.basis}; plus ${couponBasisLabel}`
        : couponBasisLabel;
      otherLine.components = [...new Set([...(Array.isArray(otherLine.components) ? otherLine.components : []), 'coupon_redemption'])];
      if (priorExternalAmt === 0) {
        otherLine.payee = 'amazon';
        if (options.requireFeeBasis && !otherLine.fee_basis) {
          const refBasis = map.get('referral')?.fee_basis ?? map.get('fulfillment')?.fee_basis ?? null;
          if (refBasis) otherLine.fee_basis = { ...refBasis };
        }
      } else {
        otherLine.amazon_portion_usd = round(
          (finite(otherLine.amazon_portion_usd) && otherLine.amazon_portion_usd > 0 ? otherLine.amazon_portion_usd : 0) +
          couponFeeR59.per_unit_usd,
        );
        extraCouponAmazonDeductionUsd = otherLine.amazon_portion_usd;
      }
      if (prevAmt === 0 && couponFeeR59.exact_usd_rational) {
        recordExactCost(otherLine, couponFeeR59.exact_usd_rational);
      }
    }
  }

  if (r != null && (options.requireFeeBasis || finite(input.referral_terms?.referral_fraction))) {
    refundComponents = netReferral({ ...input.referral_terms,
      price_usd: p, refund_fraction: r });
    const referral = map.get('referral');
    if (referral) {
      if (referral.status === 'not_applicable' && refundComponents.net_usd !== 0) throw new TypeError('Referral terms contradict a not-applicable referral line.');
      referral.amount_usd = refundComponents.net_usd;
      referral.components = [...new Set([...(Array.isArray(referral.components) ? referral.components : []), 'referral_after_refunds', 'refund_administration'])];
    }
  }
  if (options.requireFeeBasis && r != null) fraction(input.collection_rate, 'collection_rate');
  const other = map.get('other_applicable');
  if (other?.amount_usd > 0) {
    if (options.requireFeeBasis && !['amazon', 'external'].includes(other.payee)) {
      throw new TypeError('A positive other_applicable cost must identify its amazon or external payee.');
    }
    if (other.payee === 'amazon') amazonDeductions.push('other_applicable');
    if (other.payee === 'external' && finite(other.amazon_portion_usd)) extraCouponAmazonDeductionUsd = other.amazon_portion_usd;
  }
  const deferred = REQUIRED_COSTS.filter(k => map.get(k)?.status === 'deferred');
  if (deferred.length) {
    const returns = deferred.filter(k => k === 'returns_disposal' || k === 'recovery_credit');
    if (deferred.some(k => !['domestic_freight', 'returns_disposal', 'recovery_credit'].includes(k)) ||
      (returns.length !== 0 && returns.length !== 2)) {
      throw new TypeError('Only domestic freight or paired return disposition and recovery may be deferred from the initial estimate');
    }
    if (deferred.some(k => map.get(k).amount_usd !== null)) {
      throw new TypeError('Deferred outcomes must retain null amounts, not asserted zeros');
    }
  }
  if (finite(input.collection_rate) && input.collection_rate >= 0 && input.collection_rate < 1 && r != null &&
    map.has('collection') && map.get('collection').status !== 'pending' && !r58ReturnsInvalid &&
    amazonDeductions.every(key => deferred.includes(key) || (map.has(key) && finite(map.get(key).amount_usd) && map.get(key).status !== 'pending'))) {
    payoutComponents = collectionFromDisbursement({ net_revenue_usd: p * (1 - r), rate: input.collection_rate,
      amazon_deductions_usd: [
        ...amazonDeductions.filter(key => !deferred.includes(key)).map(key => map.get(key).amount_usd),
        ...(extraCouponAmazonDeductionUsd > 0 ? [extraCouponAmazonDeductionUsd] : []),
      ] });
    const collection = map.get('collection');
    if (collection.status === 'not_applicable' && payoutComponents.collection_usd !== 0) throw new TypeError('Collection rate contradicts a not-applicable collection line.');
    collection.amount_usd = payoutComponents.collection_usd;
    collection.components = [...new Set([...(Array.isArray(collection.components) ? collection.components : []), 'payment_collection'])];
  }
  const validationLines = isR59Plus && cnyDerivations.has('headhaul')
    ? lines.map(l => l.id === 'headhaul' ? { ...l, cny_derivation: cnyDerivations.get('headhaul') } : l)
    : lines;
  const validation = options.requireFeeBasis
    ? validateFeeBasis({ ...input, lines: validationLines }, { ...options, requireRegularRepeatOrder: true })
    : null;
  if (validation && r59PlacementInvalid && !validation.issues.some(iss => iss.line === 'placement')) {
    validation.valid = false;
    validation.issues.push({
      line: 'placement',
      code: 'unverified_amazon_optimized_placement',
      reason: `Standard/Bulky $0 placement (amazon_optimized) requires steady-state nationwide multi-warehouse headhaul (>= ¥${BUSINESS_THRESHOLDS.kaiqi_nationwide_sea_truck_base_cny_per_kg}/kg or multi_destination_headhaul_verified === true) and prohibits pure US-West single-warehouse headhaul; coupled small-batch checks additionally require identical_cartons_count >= 5.`,
    });
  }
  const invalid = new Set(validation?.issues.map(issue => issue.line) ?? []);
  const pending = REQUIRED_COSTS.filter(k => !deferred.includes(k) &&
    (!map.has(k) || map.get(k).amount_usd === null || map.get(k).status === 'pending'));
  if (r58ProcInvalid && !pending.includes('procurement')) pending.push('procurement');
  if (r58HeadhaulInvalid && !pending.includes('headhaul')) pending.push('headhaul');
  if (r58StorageInvalid && !pending.includes('storage')) pending.push('storage');
  if (r58ReturnsInvalid && !pending.includes('returns_processing')) pending.push('returns_processing');
  if (r58FulfillmentInvalid && !pending.includes('fulfillment')) pending.push('fulfillment');
  if (r59PlacementInvalid && !pending.includes('placement')) pending.push('placement');
  for (const key of REQUIRED_COSTS) {
    if (invalid.has(key) && !pending.includes(key)) pending.push(key);
  }
  // Payout-based collection cannot remain confirmed when an Amazon deduction is unknown.
  if ((invalid.has('context') || [...amazonDeductions, 'other_applicable'].some(key => pending.includes(key))) &&
    !pending.includes('collection')) pending.push('collection');
  if (validation && pending.includes('collection')) payoutComponents = null;
  let known = 0;
  for (const [key, line] of map) {
    if (!pending.includes(key) && !deferred.includes(key)) known += (key === 'recovery_credit' ? -1 : 1) * line.amount_usd;
  }
  const net = r == null ? null : p * (1 - r);
  const complete = net !== null && pending.length === 0 && !invalid.has('context');
  if ((net !== null && (!finite(net) || net <= 0)) || !finite(known)) throw new TypeError('Economic totals must remain finite with positive net revenue.');
  const cost = complete ? known : null, contribution = complete ? net - cost : null;
  const sensitivityInvalid = input.sensitivity_only !== undefined && typeof input.sensitivity_only !== 'boolean';
  const supported = complete && input.sensitivity_only !== true && !sensitivityInvalid;
  let landedDomesticCap = null;
  let landedDomesticCapCny = null;
  if (!invalid.has('context')) {
    const nonDomesticPending = pending.filter(k => k !== 'procurement' && k !== 'domestic_freight');
    if (nonDomesticPending.length === 0) {
      let nonDomesticCost = 0;
      for (const [key, line] of map) {
        if (key === 'procurement' || key === 'domestic_freight' || deferred.includes(key) || pending.includes(key)) continue;
        nonDomesticCost += (key === 'recovery_credit' ? -1 : 1) * line.amount_usd;
      }
      landedDomesticCap = round(net * 0.7 - nonDomesticCost);
      const fxCheck = resolveConsistentNumeric(
        [map.get('procurement')?.fx_cny_per_usd, input.fx_cny_per_usd, input.source_inputs?.fx_cny_per_usd],
        v => finite(v) && v > 0,
      );
      if (fxCheck.present && fxCheck.valid) {
        landedDomesticCapCny = round(landedDomesticCap * fxCheck.value);
      }
    }
  }
  const hasPricingDetails = pricing.has_ongoing_discount || input.list_price_usd !== undefined ||
    input.net_effective_price_usd !== undefined;
  return { id, saleable_unit, assumptions, lines, price_usd: p, refund_fraction: r,
    ...(hasPricingDetails ? {
      list_price_usd: pricing.list_price_usd,
      net_effective_price_usd: pricing.net_effective_price_usd,
      ongoing_discount_usd: pricing.total_discount_usd,
    } : {}),
    ...(validation ? { fee_validation: validation } : {}),
    ...(options.requireFeeBasis ? { refund_components: refundComponents, payout_components: payoutComponents } : {}),
    returns_processing_components: returnsComponents,
    landed_domestic_cap_at_30pct_usd: landedDomesticCap,
    ...(landedDomesticCapCny !== null ? { landed_domestic_cap_at_30pct_cny: landedDomesticCapCny } : {}),
    ...(headhaulConflictReason ? { headhaul_conflict_reason: headhaulConflictReason } : {}),
    ...(headhaulA4Applied ? { headhaul_a4_applied: headhaulA4Applied } : {}),
    ...(headhaulAdvisoryReplenishmentNote ? { advisory_replenishment_note: headhaulAdvisoryReplenishmentNote } : {}),
    ...(isBareGoodsLedger ? {
      cost_basis: 'bare_goods_1688',
      bare_goods_disclosure: BARE_GOODS_DISCLOSURE_ZH,
    } : {}),
    ...(couponFeeR59.applicable && couponFeeR59.per_unit_usd > 0 ? {
      coupon_campaign_units: couponCampaignUnits,
      include_coupon_campaign_flat: includeCouponCampaignFlat,
    } : {}),
    ...(r59KitCheck ? { single_factory_complete_kit: r59KitCheck } : {}),
    expected_refund_usd: r == null ? null : round(p * r), net_revenue_usd: net === null ? null : round(net),
    known_cost_usd: round(known), pending_lines: pending, deferred_lines: deferred,
    net_cost_usd: complete ? round(cost) : null,
    contribution_usd: complete ? round(contribution) : null,
    margin: complete ? contribution / net : null,
    advertising_15pct_usd: round(p * BUSINESS_THRESHOLDS.ad_sensitivity_fraction),
    advertising_scenario_contribution_usd: complete ? round(contribution - p * BUSINESS_THRESHOLDS.ad_sensitivity_fraction) : null,
    advertising_scenario_margin: complete ? (contribution - p * BUSINESS_THRESHOLDS.ad_sensitivity_fraction) / net : null,
    // Bare-goods cap holds domestic_freight and recovery_credit fixed; distinct from landed_domestic_cap_at_30pct_usd.
    procurement_cap_at_30pct_usd: complete ? round(net * 0.7 - (cost - map.get('procurement').amount_usd)) : null,
    scoring_supported: supported,
    status: !complete ? 'pending_costs' : !supported ? 'sensitivity_only' :
      deferred.includes('domestic_freight') ? 'initial_estimate_with_deferred_costs' :
        deferred.length ? 'initial_estimate_with_deferred_returns' : 'conditional_estimate',
  };
}


export function applyScenarioCalculation(scenario, calculation) {
  const ledger = scenario.cost_ledger;
  for (const line of calculation.lines) {
    if (line.id === 'referral' || line.id === 'collection' || (line.id === 'other_applicable' && line.coupon_fee_included)) {
      Object.assign(ledger.lines.find(original => original.id === line.id), line);
    }
  }
  const evidence = scenario.price_anchor?.evidence ?? [];
  scenario.calculation = calculation;
  scenario.margin = { ...scenario.margin, value: calculation.margin, unit: 'fraction', evidence: scenario.margin?.evidence ?? evidence };
  scenario.contribution_usd = { ...scenario.contribution_usd, value: calculation.contribution_usd, unit: 'USD', evidence: scenario.contribution_usd?.evidence ?? evidence };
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
