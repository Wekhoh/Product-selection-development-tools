/**
 * Canonical live-batch assembly, preflight & single-pass store-commit pipeline (`src/live-assembly.mjs`).
 *
 * Replaces ad-hoc `.local/trials/` shadow scripts with one tested canonical `src/` entrypoint that:
 *  1. Computes steady-state Kaiqi nationwide headhaul (`>= 5` cartons `$0` placement + `¥10.0/kg` base + `¥1/kg` bond)
 *     using max(actual weight, volumetric `L_cm * W_cm * H_cm / 6000`) via `computeHeadhaulWithA4Rules` (`fba-calculator.mjs`);
 *  2. Enforces single-factory complete-kit verification (unverified/incomplete accessories stay `pending` / `rejected_spec`
 *     with `actual_complete_sets: 0`) and `expires_at: null` whenever no explicit supplier validity date was stated;
 *  3. Enforces exact SellerSprite / SIF CPC bounds (forbidding synthetic `±25%` bid fabrication) and full-page
 *     comparable-only demand deduplication (`hasMore === true` stays unsupported `pending`);
 *  4. Hard-blocks `< 30%` Gate-1B eliminated candidates before dispatching any paid post-Gate-1B OpenAI task;
 *  5. Routes through `ingestTrialSpecification` (`raw-ingest.mjs`) + `applyPeerComparabilityRulings` (`pipeline.mjs`),
 *     then runs ONE single `scoreBatch` feeding BOTH `report/{result.json, index.html, receipt.json}` (email-redacted)
 *     AND SQLite (`evaluations` + `calibration_tracking` preserving `owner_confirmed` rows) with zero margin divergence.
 */
import { mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BARE_GOODS_DISCLOSURE_ZH, BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { inspectMcpReceiptBilling, parseMcpReceiptText, unwrapMcpEnvelope } from './adapters/index.mjs';
import { assertNoRawPii, containsSecretToken, invalid1688ReadbackField, redactRawEmails, serializeRedactedResultBytes } from './contracts.mjs';
import { validateImageAttachments, verifySavedCodexReceipt } from './openai/codex-runner.mjs';
import { attachStoreDiscoveryProvenance } from './discovery.mjs';
import { evaluationSpecification, qualifyingPresentationSpecs } from './candidate-specification.mjs';
import { calculateEconomics, collectionFromDisbursement, netReferral } from './economics.mjs';
import {
  FBA_2027_DEFAULT_OFF_PEAK_STORAGE_WINDOW,
  FBA_2027_DEFAULT_OFF_PEAK_WINDOW,
  classifySizeTier2027,
  computeHeadhaulWithA4Rules,
  getFba2027RateTableSnapshot,
  lookupUnifiedFulfillmentFee2027,
  lookupUnifiedReturnsProcessing2027,
  lookupUnifiedStorageFee2027,
} from './fba-calculator.mjs';
import { applyPeerComparabilityRulings } from './pipeline.mjs';
import { ingestTrialSpecification } from './raw-ingest.mjs';
import { renderReport } from './report.mjs';
import { scoreBatch } from './scoring.mjs';
import { canonicalJson, computeEvidenceBundleHash, sha256Hex, stripAdvisoryAttachmentsForBundleHash } from './store.mjs';
import { assertPlainObject, isPlainObject } from './utils/objects.mjs';

const IN_TO_CM = 2.54;
const LB_TO_KG = 0.45359237;
const finite = v => typeof v === 'number' && Number.isFinite(v);
const nonemptyStr = v => typeof v === 'string' && v.trim().length > 0;
const round4 = v => Number(v.toFixed(4));
const round6 = v => Number(v.toFixed(6));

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
  const unitWeightKg = finite(rawKg) ? rawKg : rawLb * LB_TO_KG;
  const unitWeightLb = finite(rawLb) ? rawLb : round4(rawKg / LB_TO_KG);
  if (lengthIn <= 0 || widthIn <= 0 || heightIn <= 0 || unitWeightLb <= 0) {
    throw new RangeError('Package dimensions and weight must be strictly positive.');
  }

  return {
    pkg: {
      length_in: lengthIn,
      width_in: widthIn,
      height_in: heightIn,
      unit_weight_lb: unitWeightLb,
    },
    pkg_cm: {
      length_cm: round4(lengthCm),
      width_cm: round4(widthCm),
      height_cm: round4(heightCm),
      unit_weight_kg: round4(unitWeightKg),
    },
  };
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
  surcharge_cny_per_kg = null,
  bond_cny_per_kg = 1.0,
  carton_count = 10,
  weight_per_carton_kg = null,
} = {}) {
  if (!finite(fx_cny_per_usd) || fx_cny_per_usd <= 0) {
    throw new RangeError('fx_cny_per_usd must be a positive finite number.');
  }
  if (!Number.isSafeInteger(order_units) || order_units < 1) {
    throw new RangeError('order_units must be a positive safe integer.');
  }
  const norm = normalizePackageImperialAndMetric(pkg_cm ?? pkg ?? {});
  const volDivisor = BUSINESS_THRESHOLDS.freight_a4_volumetric_divisor;
  const volKgPerUnit = (norm.pkg_cm.length_cm * norm.pkg_cm.width_cm * norm.pkg_cm.height_cm) / volDivisor;
  const actualKgPerUnit = finite(weight_per_carton_kg) && Number.isInteger(carton_count) && carton_count > 0
    ? (weight_per_carton_kg * carton_count) / order_units
    : norm.pkg_cm.unit_weight_kg;
  const chargeableKgPerUnit = Math.max(actualKgPerUnit, volKgPerUnit);
  const effSurcharge = finite(surcharge_cny_per_kg) ? surcharge_cny_per_kg : (is_wood_or_magnetic ? 1.0 : 0);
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

  const a4 = computeHeadhaulWithA4Rules(headhaulInput, fx_cny_per_usd, order_units, {
    isR58: true,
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
    headhaul_spec: headhaulInput,
    a4_result: a4,
  };
}

function historicalScreenshotHash(quote, baseDir) {
  const hash = quote.redacted_webp_sha256;
  if (!nonemptyStr(quote.redacted_screenshot_path)) return typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash) ? hash : null;
  // Older receipts use repository-relative .local/ paths; new specifications may use sibling artifacts.
  const path = quote.redacted_screenshot_path.trim();
  const file = resolve(/^[.]local[/\\]/.test(path) ? process.cwd() : baseDir, path);
  try {
    const [image] = validateImageAttachments([file]);
    return hash == null || image.sha256 === hash ? image.sha256 : null;
  } catch {
    return null;
  }
}

/**
 * Normalize a 1688 quote input, enforcing:
 *  - `expires_at: null` unless `supplier_stated_expiry === true` (M6 #10);
 *  - Single-factory complete-kit check against `vision_inspection` (`VisionInspector1688`):
 *    unverified accessories or `mismatch` cannot be persisted as a verified 100-set complete kit (M6 #1).
 */
export function normalizeCanonical1688QuoteInput(rawQuote, { baseDir = process.cwd() } = {}) {
  assertPlainObject(rawQuote, '1688 quote input');
  const quoteId = String(rawQuote.quote_id ?? '').trim();
  const formId = String(rawQuote.form_id ?? '').trim();
  if (!quoteId || !formId) {
    throw new TypeError('1688 quote input requires nonempty quote_id and form_id.');
  }
  const rawPkg = rawQuote.pkg ?? rawQuote.pkg_cm;
  const pkg = rawPkg == null ? null : normalizePackageImperialAndMetric(rawPkg).pkg;
  const orderUnits = Number.isSafeInteger(rawQuote.actual_sets ?? rawQuote.order_units)
    ? (rawQuote.actual_sets ?? rawQuote.order_units)
    : BUSINESS_THRESHOLDS.min_order_units;
  const unitPriceCny = finite(rawQuote.unit_price_cny)
    ? rawQuote.unit_price_cny
    : (finite(rawQuote.goods_cny_total) && orderUnits > 0 ? rawQuote.goods_cny_total / orderUnits : null);
  if (!finite(unitPriceCny) || unitPriceCny <= 0) {
    throw new TypeError(`1688 quote "${quoteId}" requires positive unit_price_cny or goods_cny_total.`);
  }
  const goodsTotal = finite(rawQuote.goods_cny_total)
    ? rawQuote.goods_cny_total
    : Number((unitPriceCny * orderUnits).toFixed(2));

  const vis = isPlainObject(rawQuote.vision_inspection) ? rawQuote.vision_inspection : null;
  const visionPassed = ['match', 'exact_match', 'comparable'].includes(vis?.spec_match_verdict) &&
    Array.isArray(vis.component_gaps) && vis.component_gaps.length === 0;
  const historicalHash = rawQuote.vision_inspection === undefined && rawQuote.vision_inspection_missing !== true &&
    !rawQuote.missing_evidence?.includes?.('vision_inspection') && rawQuote.complete_set_verified === true
    ? historicalScreenshotHash(rawQuote, baseDir) : null;
  const kitVerified = (visionPassed || historicalHash !== null) &&
    rawQuote.complete_set_verified !== false && rawQuote.accessories_verified_complete !== false;
  let quoteStatus = rawQuote.quote_status ?? 'verified';
  if (vis?.spec_match_verdict === 'mismatch' || quoteStatus === 'rejected_spec') quoteStatus = 'rejected_spec';
  else if (invalid1688ReadbackField(rawQuote.ui_readback) || !kitVerified) quoteStatus = 'pending';
  const actualCompleteSets = quoteStatus === 'verified' || quoteStatus === 'superseded_uncompetitive'
    ? (rawQuote.actual_complete_sets ?? orderUnits) : 0;

  // M6 #10: Never invent a 30-day expiry date; keep expires_at strictly null unless supplier explicitly stated one.
  const expiresAt = rawQuote.supplier_stated_expiry === true && nonemptyStr(rawQuote.expires_at)
    ? rawQuote.expires_at.trim()
    : null;

  const expComps = Array.isArray(rawQuote.expected_components) ? rawQuote.expected_components : null;
  const singleExpectedCompId = expComps && expComps.length === 1 && expComps[0]?.qty_per_saleable_set === 1 && nonemptyStr(expComps[0]?.component_id)
    ? expComps[0].component_id.trim()
    : null;
  const rawSkuLines = Array.isArray(rawQuote.sku_lines) && rawQuote.sku_lines.length > 0 ? rawQuote.sku_lines : null;
  const skuLines = rawSkuLines
    ? (singleExpectedCompId && rawSkuLines.length === 1 && rawSkuLines[0]?.component_id === 'unit' && rawSkuLines[0]?.sku_id === 'default-complete-set'
      ? [{ ...rawSkuLines[0], component_id: singleExpectedCompId }]
      : rawSkuLines)
    : [{
        offer_id: String(rawQuote.offer_id ?? quoteId),
        sku_id: String(rawQuote.sku_id ?? 'default-complete-set'),
        component_id: String(rawQuote.component_id ?? singleExpectedCompId ?? 'unit'),
        qty_per_saleable_set: 1,
        pack_multiple: 1,
        moq_qty: rawQuote.moq_sets ?? orderUnits,
        ordered_qty: orderUnits,
        unit_price_cny: unitPriceCny,
        regular_goods_promo_false: true,
      }];

  return {
    quote_id: quoteId,
    form_id: formId,
    factory_id: nonemptyStr(rawQuote.factory_id) ? rawQuote.factory_id.trim() : (nonemptyStr(rawQuote.supplier_name) ? rawQuote.supplier_name.trim() : null),
    supplier_name: nonemptyStr(rawQuote.supplier_name) ? rawQuote.supplier_name.trim() : '1688 Source Factory',
    pricing_basis: rawQuote.pricing_basis ?? 'bare_goods_1688',
    bare_goods_screening: rawQuote.bare_goods_screening !== false,
    require_ui_readback: true,
    ui_readback: isPlainObject(rawQuote.ui_readback) ? rawQuote.ui_readback : null,
    ...(vis ? { vision_inspection: vis } : {}),
    pkg,
    fx_cny_per_usd: rawQuote.fx_cny_per_usd,
    pack_multiple: rawQuote.pack_multiple ?? 1,
    moq_sets: rawQuote.moq_sets ?? orderUnits,
    actual_sets: orderUnits,
    actual_complete_sets: actualCompleteSets,
    complete_set_verified: quoteStatus === 'verified' && actualCompleteSets >= BUSINESS_THRESHOLDS.min_order_units,
    goods_cny_total: goodsTotal,
    domestic_freight_cny_total: finite(rawQuote.domestic_freight_cny_total) ? rawQuote.domestic_freight_cny_total : null,
    goods_first_order_promotion: Boolean(rawQuote.goods_first_order_promotion),
    freight_first_order_promotion: Boolean(rawQuote.freight_first_order_promotion),
    lead_time_days: rawQuote.lead_time_days ?? 7,
    redacted_destination: rawQuote.redacted_destination ?? '广东深圳',
    ...(nonemptyStr(rawQuote.raw_readback_ref) ? { raw_readback_ref: rawQuote.raw_readback_ref.trim() } : {}),
    ...(nonemptyStr(rawQuote.redacted_screenshot_path) ? { redacted_screenshot_path: rawQuote.redacted_screenshot_path.trim() } : {}),
    ...(nonemptyStr(historicalHash ?? rawQuote.redacted_webp_sha256) ? { redacted_webp_sha256: historicalHash ?? rawQuote.redacted_webp_sha256.trim() } : {}),
    observed_at: rawQuote.observed_at,
    expires_at: expiresAt,
    quote_status: quoteStatus,
    sku_lines: skuLines,
  };
}

function bind1688ScenarioEvidence(container, key, quotes, excludedPeers) {
  const scenarios = container?.[key];
  if (!Array.isArray(scenarios) || scenarios.length === 0) return false;
  const primary = [];
  const conditional = [];
  const stress = [...(container.stress_scenarios ?? [])];
  const verified = quotes.filter(q => q.quote_status === 'verified' && q.ui_readback_verified === true);
  for (const sc of scenarios) {
    const id = sc.quote_id ?? sc.cost_ledger?.source_inputs?.quote_id;
    const procurement = sc.cost_ledger?.lines?.find(l => l.id === 'procurement');
    const needsQuote = id || (procurement?.status !== 'pending' && (quotes.length > 0 || procurement?.status === 'sourced'));
    const selected = id ? verified.find(q => q.quote_id === id) : (verified.length === 1 ? verified[0] : null);
    if (!needsQuote || selected) {
      primary.push(sc);
      continue;
    }
    conditional.push(sc);
    if (finite(procurement?.amount_usd) && !excludedPeers.has(sc.price_anchor?.target_variant_asin?.toUpperCase())) {
      const stressId = `${sc.id}-conditional-quote`;
      if (!stress.some(previous => previous.id === stressId)) {
        const rejected = quotes.find(q => q.quote_id === id)?.quote_status === 'rejected_spec';
        stress.push({ ...sc, id: stressId, label: `${sc.label ?? sc.id}（${rejected ? '规格不符仅作压力对照' : '报价待核实条件情景'}）` });
      }
    }
  }
  if (!conditional.length) return false;
  const allPending = primary.length === 0;
  if (allPending) {
    const priceKeys = new Set();
    for (const original of conditional) {
      const priceKey = `${original.cost_ledger?.price_usd}::${original.price_anchor?.target_variant_asin ?? ''}`;
      if (priceKeys.has(priceKey)) continue;
      priceKeys.add(priceKey);
      const pending = structuredClone(original);
      pending.label = `${pending.label ?? pending.id}（同厂齐套报价待核实）`;
      delete pending.quote_id;
      delete pending.margin;
      delete pending.contribution_usd;
      if (pending.cost_ledger?.source_inputs) delete pending.cost_ledger.source_inputs.quote_id;
      for (const line of pending.cost_ledger?.lines ?? []) {
        if (line.id !== 'procurement' && line.id !== 'domestic_freight') continue;
        line.status = 'pending';
        line.amount_usd = null;
        line.basis = '尚无经页面和齐套核验的同规格报价，实际成本待补证。';
      }
      pending.calculation = calculateEconomics(pending.cost_ledger);
      primary.push(pending);
    }
  }
  container[key] = primary;
  container.stress_scenarios = stress;
  if (Array.isArray(container.expected_primary_scenarios)) {
    const stressOnly = new Set(conditional.filter(sc => !primary.some(p => p.id === sc.id)).map(sc => sc.id));
    container.expected_primary_scenarios = container.expected_primary_scenarios.filter(e => e.status !== 'active' || !stressOnly.has(e.id));
  }
  return allPending;
}

function parseRawReceiptJsonFile(filePath) {
  const payload = parseMcpReceiptText(readFileSync(filePath, 'utf8'), filePath);
  return unwrapMcpEnvelope(payload) ?? payload;
}

/**
 * Build a verified comparable demand metric (`#4 purchase_demand_scale`), enforcing:
 *  - `supported: false` when the final page still has `hasMore === true` or intermediate cursors skip a page (M6 #5);
 *  - Parent-deduplicated aggregation (`row.parent` / `row.parentAsin`) excluding `excluded_asins` (M6 #5).
 */
export function buildVerifiedComparableDemandMetric({
  pages = [],
  page_files = [],
  baseDir = process.cwd(),
  excluded_asins = [],
  niche = 'Comparable Niche Cohort',
  period = '2026-10-30/2026-11-28',
  evidence = [],
} = {}) {
  const loadedFromFiles = Array.isArray(page_files)
    ? page_files.filter(nonemptyStr).map(fp => parseRawReceiptJsonFile(resolve(baseDir, fp.trim())))
    : [];
  const allRawPages = [...loadedFromFiles, ...(Array.isArray(pages) ? pages : [])];
  if (allRawPages.length === 0) {
    return {
      value: null,
      unit: 'units',
      grain: 'parent_units',
      window_days: 30,
      window_basis: 'latest_30_days',
      niche: String(niche || 'Comparable Niche Cohort').trim(),
      period,
      marketplace: 'US',
      coverage_supported: false,
      deduplicated: false,
      supported: false,
      reason: '缺少类目或主词销量回执。',
      evidence,
    };
  }
  const normalizedPages = allRawPages.map(raw => {
    const u = unwrapMcpEnvelope(raw) ?? raw;
    return isPlainObject(u?.data) && (Array.isArray(u.data.items) || isPlainObject(u.data.page)) ? u.data : u;
  });
  const readPageMeta = u => {
    const pg = isPlainObject(u?.page) ? u.page : null;
    return {
      cursor: Number.isInteger(pg?.cursor) ? pg.cursor : (Number.isInteger(u?.cursor) ? u.cursor : null),
      nextCursor: Number.isInteger(pg?.nextCursor) ? pg.nextCursor : (Number.isInteger(u?.nextCursor) ? u.nextCursor : null),
      hasMore: pg?.hasMore === true || u?.hasMore === true || pg?.truncated === true || u?.truncated === true,
    };
  };
  let hasCursorGap = false;
  for (let i = 0; i < normalizedPages.length - 1; i += 1) {
    const curMeta = readPageMeta(normalizedPages[i]);
    const nxtMeta = readPageMeta(normalizedPages[i + 1]);
    if (curMeta.nextCursor !== null && nxtMeta.cursor !== null && curMeta.nextCursor !== nxtMeta.cursor) {
      hasCursorGap = true;
    }
  }
  const lastMeta = readPageMeta(normalizedPages[normalizedPages.length - 1]);
  const hasUnfetchedMore = lastMeta.hasMore || hasCursorGap;

  const excludedSet = new Set(excluded_asins.map(a => String(a || '').trim().toUpperCase()).filter(Boolean));
  const bestByParent = new Map();
  let excludedUnits = 0;
  let hasUnverifiedMultiVariantParent = false;

  for (const p of normalizedPages) {
    const items = Array.isArray(p?.items) ? p.items : [];
    for (const row of items) {
      const asin = String(row?.asin ?? '').trim().toUpperCase();
      if (!asin) continue;
      const units = Number(row?.units ?? row?.monthlySales ?? row?.sales ?? 0);
      if (!finite(units) || units < 0) continue;
      if (excludedSet.has(asin)) {
        excludedUnits += units;
        continue;
      }
      const parentKey = String(row?.parent ?? row?.parentAsin ?? row?.parent_asin ?? asin).trim().toUpperCase() || asin;
      if (row?.monthlySalesScope === 'representative_variant' && parentKey !== asin && units > 0) {
        hasUnverifiedMultiVariantParent = true;
      }
      const prev = bestByParent.get(parentKey) ?? 0;
      if (units > prev) bestByParent.set(parentKey, units);
    }
  }

  const comparableSum = [...bestByParent.values()].reduce((acc, v) => acc + v, 0);
  const cleanNiche = String(niche || 'Comparable Niche Cohort').trim();
  if (hasUnfetchedMore || hasUnverifiedMultiVariantParent) {
    return {
      value: null,
      observed_partial_floor_units: comparableSum,
      excluded_non_comparable_units: excludedUnits,
      incomplete_pagination: hasUnfetchedMore,
      representative_variant_only: hasUnverifiedMultiVariantParent,
      unit: 'units',
      grain: 'parent_units',
      window_days: 30,
      window_basis: 'latest_30_days',
      niche: cleanNiche,
      marketplace: 'US',
      period,
      coverage_supported: false,
      deduplicated: true,
      supported: false,
      reason: hasUnfetchedMore
        ? '原始销量回执仍存在未翻完的下一页（hasMore=true），不得将局部页当作完整市场需求计分。'
        : '原始销量回执口径为 representative_variant 且含多变体父体，仅记录可比代表变体保底销量下界，不冒充完整父体总销量计分。',
      evidence,
    };
  }

  return {
    value: comparableSum,
    comparable_family_count: bestByParent.size,
    excluded_non_comparable_units: excludedUnits,
    unit: 'units',
    grain: 'parent_units',
    window_days: 30,
    window_basis: 'latest_30_days',
    niche: cleanNiche,
    marketplace: 'US',
    period,
    coverage_supported: true,
    deduplicated: true,
    supported: true,
    evidence,
  };
}

/**
 * Build a complete 2027 off-peak evergreen scenario using canonical volumetric headhaul + `calculateEconomics`.
 */
export function buildCanonicalEvergreenScenario2027({
  id,
  label = null,
  saleable_unit = '1 complete set',
  quote_id,
  price_usd,
  target_variant_asin,
  target_variant_sku = null,
  matched_spec = true,
  pkg = null,
  pkg_cm = null,
  pkg_ref = 'sp-api-verified-pkg',
  fx_cny_per_usd,
  goods_cny_per_unit,
  order_units = BUSINESS_THRESHOLDS.min_order_units,
  is_wood_or_magnetic = false,
  fee_category = 'Everything Else',
  referral_fraction = 0.15,
  return_ratio = null,
  collection_rate = 0.006,
  evidence = [],
  price_note = 'Verified comparable US FBA regular price.',
  freight_advisory_note = '页面裸货价初筛口径',
  surcharge_cny_per_kg,
  weight_per_carton_kg,
  carton_count,
  bond_cny_per_kg,
} = {}) {
  const hh = computeSteadyStateVolumetricHeadhaul2027({
    pkg,
    pkg_cm,
    fx_cny_per_usd,
    order_units,
    is_wood_or_magnetic,
    surcharge_cny_per_kg, weight_per_carton_kg, carton_count, bond_cny_per_kg,
  });
  const cls = classifySizeTier2027(hh.pkg);
  const fee = lookupUnifiedFulfillmentFee2027({
    pkg: hh.pkg,
    price_usd,
    fee_category,
    sales_window: FBA_2027_DEFAULT_OFF_PEAK_WINDOW,
    include_fuel_surcharge: true,
    is_sipp: false,
  });
  const storage = lookupUnifiedStorageFee2027({ pkg: hh.pkg, storage_window: FBA_2027_DEFAULT_OFF_PEAK_STORAGE_WINDOW,
    average_inventory_days: BUSINESS_THRESHOLDS.average_inventory_days });
  const returns = lookupUnifiedReturnsProcessing2027({ pkg: hh.pkg, fee_category, physical_return_fraction: return_ratio,
    sales_window: FBA_2027_DEFAULT_OFF_PEAK_WINDOW });
  const thr = returns.return_threshold ?? null;
  const retPerUnit = returns.per_return_fee_usd ?? null;
  const excessRetUsd = returns.expected_fee_per_shipped_unit_usd ?? null;
  const goodsUsd = Number((goods_cny_per_unit / fx_cny_per_usd).toFixed(10));
  const nonSippUsd = fee.packaging_service_fee_usd ?? 0;
  const referralTerms = { referral_fraction, refund_admin_fraction: 0.20, refund_admin_cap_usd: 5.0 };
  const refNetUsd = return_ratio == null ? null : netReferral({ ...referralTerms, price_usd, refund_fraction: return_ratio }).net_usd;
  const deductions = [refNetUsd, fee.total_usd, storage.per_unit_usd, excessRetUsd];
  const colUsd = deductions.every(finite) ? collectionFromDisbursement({
    net_revenue_usd: price_usd * (1 - return_ratio), amazon_deductions_usd: deductions, rate: collection_rate,
  }).collection_usd : null;

  const costLedger = {
    id,
    saleable_unit,
    price_usd,
    fx_cny_per_usd,
    pkg: hh.pkg,
    steady_state_replenishment: true,
    headhaul: hh.headhaul_spec,
    refund_fraction: return_ratio,
    physical_return_fraction: return_ratio,
    return_threshold: thr,
    fee_category,
    referral_terms: referralTerms,
    collection_rate,
    assumptions: [
      `包装规格 ${pkg_ref}（${hh.pkg_cm.length_cm}×${hh.pkg_cm.width_cm}×${hh.pkg_cm.height_cm} cm，实重 ${hh.actual_kg_per_unit} kg / 材积重 ${hh.volumetric_kg_per_unit} kg -> 计费重 ${hh.chargeable_kg_per_unit} kg，2027 ${cls.size_tier}）。`,
      `稳态补货（>=5箱）凯琦全国多仓海卡 ¥${hh.rate_cny_per_kg_all_in}/kg（含 Bond）＋ 2027 Amazon-Optimized $0 入库配置费。`,
    ],
    source_inputs: {
      fx_cny_per_usd,
      quote_id,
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
        label: '1688百套常规拿货裸货价',
        status: 'sourced',
        amount_usd: goodsUsd,
        order_units,
        first_order_promotion: false,
        fx_cny_per_usd,
        basis: `1688 常规百套裸货价 ¥${goods_cny_per_unit}/套 ÷ ${fx_cny_per_usd}。`,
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
        components: ['international_freight', 'carrier_bond', 'import_clearance_and_duty', ...(is_wood_or_magnetic ? ['wood_surcharge'] : [])],
      },
      {
        id: 'referral',
        label: '退款调整后净佣金',
        status: refNetUsd == null ? 'pending' : 'estimated',
        amount_usd: refNetUsd,
        basis: `${(referral_fraction * 100).toFixed(0)}% 平台佣金，扣退款返还并计退款管理费。`,
        evidence,
        components: ['referral_after_refunds', 'refund_administration'],
        fee_basis: {
          status: 'published',
          version: 'Amazon US referral & refund admin rule',
          marketplace: 'US',
          currency: 'USD',
          package_ref: pkg_ref,
          effective_from: '2027-02-01',
          effective_through: '2027-12-31',
          evidence,
        },
      },
      {
        id: 'fulfillment',
        label: nonSippUsd > 0
          ? `2027 FBA尾程配送费（${cls.size_tier} · 含3.5%燃油＋非SIPP $${nonSippUsd.toFixed(2)}）`
          : `2027 FBA尾程配送费（${cls.size_tier} · 含3.5%燃油）`,
        status: fee.status === 'verified' ? 'sourced' : 'pending',
        amount_usd: fee.total_usd ?? null,
        basis: fee.status === 'verified' ? `2027 官方非旺季配送费（${cls.size_tier}，计费重 ${cls.shipping_weight_lb.toFixed(2)} lb）：$${fee.total_usd.toFixed(4)}。` : fee.reason,
        evidence,
        components: ['outbound_fulfillment', 'fuel_surcharge', ...(nonSippUsd > 0 ? ['other_conditional_fees'] : [])],
        fee_basis: {
          status: 'published',
          version: fee.version,
          marketplace: 'US',
          currency: 'USD',
          package_ref: pkg_ref,
          effective_from: '2027-02-01',
          effective_through: '2027-10-14',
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
          status: 'published',
          version: fee.version,
          marketplace: 'US',
          currency: 'USD',
          placement_mode: 'amazon_optimized',
          package_ref: pkg_ref,
          effective_from: '2027-02-01',
          effective_through: '2027-12-31',
          evidence,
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
          status: 'published',
          version: fee.version,
          marketplace: 'US',
          currency: 'USD',
          package_ref: pkg_ref,
          effective_from: '2027-02-01',
          effective_through: '2027-09-30',
          months: [1, 2, 3, 4, 5, 6, 7, 8, 9],
          evidence,
        },
      },
      {
        id: 'returns_processing',
        label: '2027 FBA超额退货处理费',
        status: excessRetUsd == null ? 'pending' : (excessRetUsd === 0 ? 'not_applicable' : 'sourced'),
        amount_usd: excessRetUsd,
        ...(retPerUnit > 0 ? { per_return_fee_usd: retPerUnit } : {}),
        basis: excessRetUsd == null ? (return_ratio == null ? '缺少类目退货率，处理费待核。' : returns.reason)
          : `类目退货率 ${(return_ratio * 100).toFixed(2)}%，应计退货 ${(returns.excess_return_fraction * 100).toFixed(2)}% × $${retPerUnit.toFixed(2)} = $${excessRetUsd.toFixed(4)}。`,
        evidence,
        components: ['excess_return_processing'],
        fee_basis: {
          status: 'published',
          version: fee.version,
          marketplace: 'US',
          currency: 'USD',
          package_ref: pkg_ref,
          fee_category,
          return_threshold: thr,
          ...(retPerUnit > 0 ? { per_return_fee_usd: retPerUnit } : {}),
          effective_from: '2027-02-01',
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
        status: colUsd == null ? 'pending' : 'estimated',
        amount_usd: colUsd,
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
          status: 'published',
          version: fee.version,
          marketplace: 'US',
          currency: 'USD',
          package_ref: pkg_ref,
          effective_from: '2027-02-01',
          effective_through: '2027-12-31',
          evidence,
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

  const calc = calculateEconomics(costLedger);
  return {
    id,
    label: label ?? `$${price_usd.toFixed(2)} 稳态海卡情景`,
    saleable_unit,
    coherent: true,
    quote_id,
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
    calculation: calc,
    margin: {
      value: calc.margin,
      unit: 'fraction',
      evidence,
    },
    contribution_usd: {
      value: calc.contribution_usd,
      unit: 'USD',
      evidence,
    },
  };
}

/**
 * Preflight check blocking paid post-Gate-1B OpenAI tasks (`review-judge`, `return-cause-diagnosis`,
 * `rights-prescreen`, `patent-visual-compare`, `factory-inquiry-1688`) whenever a candidate is
 * below the `$29.99` price floor or below the `30%` Gate-1B margin floor (M6 #7).
 */
export function preflightCandidateForPaidOpenAi({
  form_id,
  reference_price_usd,
  scenarios = [],
  sp_api_hard_ban = false,
  gate0_excluded = false,
} = {}) {
  if (gate0_excluded) {
    return { form_id, eligible_for_paid_openai: false, stop_reason: 'gate0_prohibited_category' };
  }
  if (sp_api_hard_ban) {
    return { form_id, eligible_for_paid_openai: false, stop_reason: 'sp_api_hard_category_ban' };
  }
  if (!finite(reference_price_usd) || reference_price_usd < BUSINESS_THRESHOLDS.minimum_reference_price_usd) {
    return { form_id, eligible_for_paid_openai: false, stop_reason: 'gate1a_below_29_99_price_floor' };
  }
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    return { form_id, eligible_for_paid_openai: false, stop_reason: 'gate1b_missing_scenarios' };
  }
  const margins = scenarios.map((sc, idx) => {
    if (finite(sc?.margin)) return sc.margin;
    if (finite(sc?.calculation?.margin)) return sc.calculation.margin;
    const built = buildCanonicalEvergreenScenario2027({
      ...sc,
      id: sc.id ?? `pf-${idx + 1}`,
      quote_id: sc.quote_id ?? 'pf-quote',
      price_usd: sc.price_usd ?? reference_price_usd,
      target_variant_asin: sc.target_variant_asin ?? 'B0SYNPF001',
      fx_cny_per_usd: sc.fx_cny_per_usd ?? 7.0,
      evidence: ['preflight'],
    });
    return built.calculation.margin;
  }).filter(finite);

  if (margins.length === 0) {
    return { form_id, eligible_for_paid_openai: false, stop_reason: 'gate1b_uncomputed_margin' };
  }
  const maxMargin = Math.max(...margins);
  if (maxMargin < BUSINESS_THRESHOLDS.pre_ad_margin_floor) {
    return {
      form_id,
      eligible_for_paid_openai: false,
      max_margin: round6(maxMargin),
      stop_reason: `gate1b_below_30pct_margin_floor (max_margin=${(maxMargin * 100).toFixed(2)}% < 30.00%)`,
    };
  }
  return {
    form_id,
    eligible_for_paid_openai: true,
    max_margin: round6(maxMargin),
    stop_reason: null,
  };
}

function normalizeExactCpcEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  return entries.map((e, idx) => {
    assertPlainObject(e, `exact_cpc_entries[${idx}]`);
    if (e.synthetic_25pct_spread === true) {
      throw new TypeError(`exact_cpc_entries[${idx}] prohibits synthetic ±25% CPC spread fabrication; supply raw SellerSprite/SIF exact bounds.`);
    }
    const exactBid = Number(e.exact_bid_usd ?? e.bid_usd);
    if (!finite(exactBid) || exactBid < 0) {
      throw new TypeError(`exact_cpc_entries[${idx}] requires finite non-negative exact_bid_usd.`);
    }
    const low = finite(e.bid_min_usd) ? e.bid_min_usd : exactBid;
    const high = finite(e.bid_max_usd) ? e.bid_max_usd : exactBid;
    if (low > high + 1e-9) {
      throw new RangeError(`exact_cpc_entries[${idx}] bid_min_usd (${low}) cannot exceed bid_max_usd (${high}).`);
    }
    return {
      query: String(e.query ?? '').trim(),
      monthly_volume: Number.isFinite(e.monthly_volume) ? e.monthly_volume : null,
      exact_bid_usd: exactBid,
      raw_bid_range_usd: [low, high],
      source: String(e.source ?? 'sellersprite'),
      evidence: Array.isArray(e.evidence) ? e.evidence : [],
    };
  });
}

async function writeAtomicFile(targetPath, bytes) {
  const abs = resolve(targetPath);
  await mkdir(dirname(abs), { recursive: true });
  const canonDir = await realpath(dirname(abs));
  const tmp = join(canonDir, `.${basename(abs)}.${randomUUID()}.tmp`);
  const fh = await open(tmp, 'wx', 0o600);
  try {
    await fh.writeFile(bytes);
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await rename(tmp, abs);
  } catch (err) {
    try { await unlink(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function inferReceiptProviderAndBilling(filePath, parsedPayload) {
  const name = basename(filePath).toLowerCase();
  const unwrapped = unwrapMcpEnvelope(parsedPayload) ?? parsedPayload;
  const { sif, ss_mcp } = inspectMcpReceiptBilling(parsedPayload);
  let provider = 'other';
  let toolName = 'raw_receipt';
  let cost = 0;
  if (name.includes('spapi') || name.includes('sp-api') || unwrapped?.FeesEstimateResult ||
      unwrapped?.restrictions || unwrapped?.catalogItemRaw || unwrapped?.feesEstimateRaw) {
    provider = 'sp_api';
    toolName = 'sp_api_readonly_receipt';
  } else if (sif != null || name.includes('sif-')) {
    provider = 'sif';
    toolName = 'sif_mcp_receipt';
    cost = sif;
  } else if (ss_mcp != null || /ss-|keepa-|cat-demand|reviews-|q31-/.test(name)) {
    provider = 'sellersprite';
    toolName = 'sellersprite_mcp_receipt';
    cost = ss_mcp;
  }
  return {
    provider, toolName, billingStatus: cost == null ? 'unknown_not_exposed' : 'known',
    ssMcpUnits: provider === 'sellersprite' ? cost ?? 0 : 0,
    sifUnits: provider === 'sif' ? cost ?? 0 : 0,
  };
}

function readRawReceipt(file, baseDir) {
  const path = resolve(/^[.]local[/\\]/.test(file) ? process.cwd() : baseDir, file);
  const bytes = readFileSync(path);
  const payload = parseMcpReceiptText(bytes.toString('utf8'), file);
  return { payload, rawFileSha: sha256Hex(bytes), canonicalSha: sha256Hex(canonicalJson(payload)) };
}

function bindDiscoverySourceReceipts(store, sources, specBaseDir) {
  if (!Array.isArray(sources)) throw new TypeError('discovery_source_receipts must be an array.');
  const claimedHashes = new Set();
  const billedRows = store.db.prepare(`SELECT attempt_id, ss_mcp_units, ss_web_realtime_tasks, sif_units, exa_calls
    FROM api_request_ledger WHERE status='completed' AND payload_sha256 IN (?, ?)`);
  store.runInTransaction(() => {
    for (const source of sources) {
      if (!nonemptyStr(source?.attempt_id) || !nonemptyStr(source.raw_artifact_path)) {
        throw new TypeError('A discovery source receipt requires an attempt_id and raw_artifact_path.');
      }
      const { payload, rawFileSha, canonicalSha } = readRawReceipt(source.raw_artifact_path, specBaseDir);
      const existing = store.getAttempt(source.attempt_id);
      if (rawFileSha !== source.payload_sha256 || (existing && (existing.payload_sha256 !== rawFileSha || existing.status !== 'completed'))) {
        throw new Error(`Discovery receipt SHA256 or completed request does not match ${source.attempt_id}.`);
      }
      claimedHashes.add(rawFileSha);
      if (existing) continue;
      const { sif, ss_mcp } = inspectMcpReceiptBilling(payload);
      const exposed = { sif_units: sif, ss_mcp_units: ss_mcp, ss_web_realtime_tasks: null, exa_calls: null };
      const previous = billedRows.all(rawFileSha, canonicalSha);
      const units = {};
      for (const [field, observed] of Object.entries(exposed)) {
        const actual = source[field] ?? observed ?? 0;
        const booked = previous.reduce((total, row) => total + row[field], 0);
        if (!finite(actual) || actual < booked || (observed != null && observed !== actual)) {
          throw new Error(`Inconsistent ${field} for discovery receipt ${source.attempt_id}.`);
        }
        units[field] = actual - booked;
      }
      store.recordHistoricalAttempt({
        attempt_id: source.attempt_id, account_scope: source.account_scope, provider: source.provider, tool_name: source.tool_name,
        tool_version: source.tool_version, marketplace: source.marketplace, params: source.params, stage: 'discovery',
        observation_cutoff_date: source.observation_cutoff_date, pagination_complete: source.pagination_complete,
        created_at: source.created_at, finished_at: source.finished_at, raw_artifact_path: source.raw_artifact_path,
        payload_sha256: rawFileSha, billing_status: source.billing_status ??
          (Object.keys(units).some(field => source[field] != null || exposed[field] != null) ? 'known' : 'unknown_not_exposed'),
        ...units, reconciliation_note: previous.length ? `Prior receipt entries: ${previous.map(row => row.attempt_id).join(', ')}. Their billed units are already accounted for.` : null,
      });
    }
  });
  return claimedHashes;
}

function ensureRawReceiptsLedgered(store, rawFiles, specBaseDir, effectiveAsOf, discoverySourceHashes) {
  const current = new Set(rawFiles.filter(nonemptyStr).map(path => path.trim()));
  const completedRows = store.db.prepare(
    "SELECT account_scope, payload_sha256, raw_artifact_path FROM api_request_ledger WHERE status='completed' AND payload_sha256 IS NOT NULL",
  ).all();
  const existingHashes = new Set(completedRows.map(row => row.payload_sha256));
  const files = new Set(current);
  for (const row of completedRows) {
    if (row.account_scope === 'live-assembly' && nonemptyStr(row.raw_artifact_path)) files.add(row.raw_artifact_path);
  }
  const repair = store.db.prepare(`
    UPDATE api_request_ledger SET ss_mcp_units=?, sif_units=?, billing_status=?
    WHERE account_scope='live-assembly' AND mode='historical_replay' AND status='completed' AND provider=?
      AND payload_sha256 IN (?, ?) AND (ss_mcp_units!=? OR sif_units!=? OR billing_status!=?)
  `);
  for (const fp of files) {
    let receipt;
    try {
      receipt = readRawReceipt(fp, specBaseDir);
    } catch (error) {
      // Older batches can use the same relative filename under another spec directory.
      if (current.has(fp)) throw error;
      continue;
    }
    const { rawFileSha, canonicalSha, payload: parsedPayload } = receipt;
    if (discoverySourceHashes.has(rawFileSha)) continue;
    const { provider, toolName, billingStatus, ssMcpUnits, sifUnits } = inferReceiptProviderAndBilling(fp, parsedPayload);
    if (existingHashes.has(canonicalSha) || existingHashes.has(rawFileSha)) {
      if (provider === 'sif' || provider === 'sellersprite') {
        repair.run(ssMcpUnits, sifUnits, billingStatus, provider, canonicalSha, rawFileSha, ssMcpUnits, sifUnits, billingStatus);
      }
    } else if (current.has(fp)) {
      store.recordHistoricalAttempt({
        attempt_id: `raw-receipt-${canonicalSha.slice(0, 24)}`,
        account_scope: 'live-assembly', provider, tool_name: toolName,
        observation_cutoff_date: effectiveAsOf, params: { receipt_sha256: canonicalSha },
        status: 'completed', billing_status: billingStatus,
        ss_mcp_units: ssMcpUnits, sif_units: sifUnits, payload_sha256: canonicalSha, raw_artifact_path: fp,
      });
      existingHashes.add(canonicalSha);
    }
  }
}

function ensureCandidateEvidenceRegistry(cand, effectiveAsOf) {
  if (!isPlainObject(cand)) return;
  const registry = new Map();
  if (Array.isArray(cand.evidence)) {
    for (const item of cand.evidence) {
      if (typeof item === 'string' && item.trim()) {
        const s = item.trim();
        registry.set(s, { id: s, source: s, observed_at: effectiveAsOf });
      } else if (isPlainObject(item) && nonemptyStr(item.id)) {
        registry.set(item.id.trim(), item);
      }
    }
  }
  const collectRefs = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const el of node) collectRefs(el);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === 'evidence' && Array.isArray(v)) {
        for (const ev of v) {
          if (typeof ev === 'string' && ev.trim() && !registry.has(ev.trim())) {
            const id = ev.trim();
            registry.set(id, { id, source: id, observed_at: effectiveAsOf });
          }
        }
      } else if (v && typeof v === 'object') {
        collectRefs(v);
      }
    }
  };
  const { evidence: _topEv, ...restCand } = cand;
  collectRefs(restCand);
  cand.evidence = [...registry.values()];
}

function unavailableEvidenceReview(candidateId, specSha, executionStatus, reason) {
  return { candidate_id: candidateId, form_spec_sha256: specSha, status: 'unavailable',
    execution_status: executionStatus, advisory_only: true, validated_envelope: false, reason };
}

function unwrapCliTaskPayload(raw, { preserveEvidenceReviewEnvelope = false } = {}) {
  if (!isPlainObject(raw)) return raw;
  const scrubbed = redactRawEmails(raw);
  if (preserveEvidenceReviewEnvelope && (scrubbed.review_id || isPlainObject(scrubbed.review))) {
    return scrubbed;
  }
  return scrubbed?.result ?? scrubbed?.output?.parsed ?? scrubbed?.output?.result ?? scrubbed?.parsed ?? scrubbed;
}

function loadJsonRelative(baseDir, relPath, opts = {}) {
  const abs = resolve(baseDir, String(relPath).trim());
  return unwrapCliTaskPayload(JSON.parse(readFileSync(abs, 'utf8')), opts);
}

/**
 * Assemble a live batch from canonical inputs, persist leads + forms + `expires_at: null` 1688 quotes,
 * run `ingestTrialSpecification` + `applyPeerComparabilityRulings`, execute ONE `scoreBatch`,
 * and write both `report/{result.json, index.html, receipt.json}` AND SQLite `evaluations` + `calibration_tracking`.
 */
export async function assembleAndCommitLiveBatch({
  store,
  dbPath = null,
  spec,
  specBaseDir = process.cwd(),
  profile,
  reportDir = null,
  batchOutPath = null,
  batchId = null,
  asOfDate = null,
  enrichBatchFn = null,
} = {}) {
  assertPlainObject(spec, 'live-batch spec');
  assertNoRawPii(spec, 'live-batch spec');
  if (containsSecretToken(spec)) {
    throw new TypeError('live-batch spec contains a secret/credential token.');
  }

  const effectiveAsOf = nonemptyStr(asOfDate) ? asOfDate.trim() : (nonemptyStr(spec.as_of_date) ? spec.as_of_date.trim() : new Date().toISOString().slice(0, 10));
  const effectiveBatchId = nonemptyStr(batchId) ? batchId.trim() : (nonemptyStr(spec.batch_id) ? spec.batch_id.trim() : `live-batch-${effectiveAsOf}`);
  const rawEntries = Array.isArray(spec.candidates) ? spec.candidates : [];
  if (rawEntries.length === 0) {
    throw new TypeError('live-batch spec requires a nonempty candidates array.');
  }
  const discoverySourceHashes = bindDiscoverySourceReceipts(store, spec.discovery_source_receipts ?? [], specBaseDir);

  // Step 1: Upsert forms, leads, and normalized 1688 quotes (`expires_at: null`, complete-kit verified) in SQLite
  const rulingsByCandId = new Map();
  const cpcBoundsByCandId = new Map();
  const attachmentShasByCandidateId = new Map();

  const ingestEntries = rawEntries.map((rawEntry, idx) => {
    const entry = structuredClone(rawEntry);
    const cand = isPlainObject(entry.candidate) ? entry.candidate : entry;
    const candId = String(cand.id ?? entry.form?.form_id ?? `cand-${idx + 1}`).trim();
    cand.id = candId;

    if (nonemptyStr(entry.return_cause_diagnosis_file)) {
      cand.return_cause_diagnosis = loadJsonRelative(specBaseDir, entry.return_cause_diagnosis_file);
      delete entry.return_cause_diagnosis_file;
    } else if (entry.return_cause_diagnosis || cand.return_cause_diagnosis) {
      cand.return_cause_diagnosis = unwrapCliTaskPayload(entry.return_cause_diagnosis ?? cand.return_cause_diagnosis);
      delete entry.return_cause_diagnosis;
    }

    if (nonemptyStr(entry.factory_inquiry_1688_file)) {
      cand.factory_inquiry_1688 = loadJsonRelative(specBaseDir, entry.factory_inquiry_1688_file);
      delete entry.factory_inquiry_1688_file;
    } else if (entry.factory_inquiry_1688 || cand.factory_inquiry_1688) {
      cand.factory_inquiry_1688 = unwrapCliTaskPayload(entry.factory_inquiry_1688 ?? cand.factory_inquiry_1688);
      delete entry.factory_inquiry_1688;
    }

    const patFiles = Array.isArray(entry.patent_visual_comparison_files)
      ? entry.patent_visual_comparison_files.filter(nonemptyStr).map(fp => loadJsonRelative(specBaseDir, fp))
      : [];
    const patInline = [
      ...(Array.isArray(entry.patent_visual_comparisons) ? entry.patent_visual_comparisons : []),
      ...(Array.isArray(cand.patent_visual_comparisons) ? cand.patent_visual_comparisons : []),
    ].map(x => unwrapCliTaskPayload(x));
    const mergedPatComps = [...patFiles, ...patInline].filter(isPlainObject);
    if (mergedPatComps.length > 0) {
      entry.patent_visual_comparisons = mergedPatComps;
      cand.patent_visual_comparisons = mergedPatComps;
    }
    delete entry.patent_visual_comparison_files;

    if (nonemptyStr(entry.evidence_review_file)) {
      cand.evidence_review = loadJsonRelative(specBaseDir, entry.evidence_review_file, { preserveEvidenceReviewEnvelope: true });
      delete entry.evidence_review_file;
    } else if (entry.evidence_review || cand.evidence_review) {
      cand.evidence_review = unwrapCliTaskPayload(entry.evidence_review ?? cand.evidence_review, { preserveEvidenceReviewEnvelope: true });
      delete entry.evidence_review;
    }

    if (isPlainObject(entry.qualitative_inputs)) {
      if (nonemptyStr(entry.qualitative_inputs.rights_prescreen_file)) {
        entry.qualitative_inputs.rights_prescreen = loadJsonRelative(specBaseDir, entry.qualitative_inputs.rights_prescreen_file);
        delete entry.qualitative_inputs.rights_prescreen_file;
      } else if (isPlainObject(entry.qualitative_inputs.rights_prescreen)) {
        entry.qualitative_inputs.rights_prescreen = unwrapCliTaskPayload(entry.qualitative_inputs.rights_prescreen);
      }
      const qual = entry.qualitative_inputs;
      const judgeFile = qual.review_judge_file ?? qual.review_judgment_file;
      const judge = qual.review_judge ?? qual.review_judgment;
      if (nonemptyStr(judgeFile)) qual.review_judge = loadJsonRelative(specBaseDir, judgeFile);
      else if (isPlainObject(judge)) qual.review_judge = unwrapCliTaskPayload(judge);
      delete qual.review_judge_file;
      delete qual.review_judgment_file;
      delete qual.review_judgment;
    }

    const formInput = isPlainObject(entry.form) ? entry.form : {
      form_id: candId,
      product_family_key: candId.replace(/^form-/, ''),
      label: cand.label ?? candId,
      buyer_task: cand.buyer_task ?? cand.form ?? cand.label ?? candId,
      saleable_set_composition: Array.isArray(cand.saleable_set_composition) && cand.saleable_set_composition.length > 0
        ? cand.saleable_set_composition
        : [{ component_id: 'unit', qty_per_saleable_set: 1 }],
    };
    const existingForm = store.getCandidateForm(formInput.form_id);
    const { form: savedForm } = store.upsertCandidateForm(formInput, {
      preserveExisting: Boolean(existingForm && !entry.force_form_update),
      restoreSpecification: formInput.spec_sha256 != null,
    });
    if (entry.evidence_review_attachment_files !== undefined) {
      const files = entry.evidence_review_attachment_files;
      if (!Array.isArray(files) || !files.every(nonemptyStr)) throw new TypeError('evidence_review_attachment_files must be an array of image paths.');
      try {
        const images = validateImageAttachments(files.map(file => resolve(specBaseDir, file)));
        attachmentShasByCandidateId.set(candId, images.map(image => image.sha256));
      } catch (error) {
        if (!['CODEX_IMAGE_NOT_FOUND', 'CODEX_IMAGE_INVALID'].includes(error.code)) throw error;
        cand.evidence_review = unavailableEvidenceReview(candId, savedForm.spec_sha256, 'stale_packet_mismatch', '本卡独立审核所需的原始图片缺失或无效。');
      }
      delete entry.evidence_review_attachment_files;
    }

    for (const leadSpec of entry.leads ?? []) {
      if (!leadSpec || typeof leadSpec !== 'object') continue;
      const normLinkRole = leadSpec.link_role === 'auxiliary_discovery'
        ? 'corroboration'
        : (leadSpec.link_role ?? (leadSpec.social_bridge_file || leadSpec.social_bridge ? 'corroboration' : 'primary_discovery'));
      const sbRaw = nonemptyStr(leadSpec.social_bridge_file)
        ? loadJsonRelative(specBaseDir, leadSpec.social_bridge_file)
        : (leadSpec.social_bridge ? unwrapCliTaskPayload(leadSpec.social_bridge) : null);
      const sbPayload = isPlainObject(sbRaw?.output) && sbRaw.output.contract === 'SocialBridgeExtractor'
        ? sbRaw.output
        : sbRaw;
      if (sbPayload) {
        const { social_bridge_file: _sbf, social_bridge: _sb, ...restLead } = leadSpec;
        store.ingestSocialBridgeLead(sbPayload, {
          ...restLead,
          form_id: savedForm.form_id,
          link_role: normLinkRole,
          link_note: leadSpec.link_note ?? null,
        });
      } else {
        const { lead } = store.upsertRawLead({
          ...leadSpec,
          phrase_or_title: leadSpec.phrase_or_title ?? leadSpec.title ?? leadSpec.query_or_url ?? savedForm.label,
          source_channel: leadSpec.source_channel ?? leadSpec.channel_id,
          observed_at: leadSpec.observed_at ?? effectiveAsOf,
        });
        store.linkLeadToForm({
          lead_id: lead.lead_id,
          form_id: savedForm.form_id,
          link_role: normLinkRole,
          note: leadSpec.link_note ?? null,
        });
      }
    }

    const rawQuotes = Array.isArray(entry.quotes_1688) ? entry.quotes_1688 : (Array.isArray(entry.quotes) ? entry.quotes : []);
    const parsedSavedComp = Array.isArray(savedForm.saleable_set_composition)
      ? savedForm.saleable_set_composition
      : (typeof savedForm.saleable_set_composition_json === 'string'
        ? JSON.parse(savedForm.saleable_set_composition_json)
        : formInput.saleable_set_composition);
    const normalizedQuotes = rawQuotes.map(q => normalizeCanonical1688QuoteInput({
      ...q,
      form_id: savedForm.form_id,
      expected_components: parsedSavedComp,
      observed_at: q.observed_at ?? effectiveAsOf,
    }, { baseDir: specBaseDir }));
    if (normalizedQuotes.length > 0) {
      store.recordSourcingQuotesBatch1688(normalizedQuotes.map(q => ({ ...q, spec_version: savedForm.spec_version })), { reconcile: true });
    }

    if (Array.isArray(entry.scenario_builders) && entry.scenario_builders.length > 0) {
      const scenarios = entry.scenario_builders.map(sb => buildCanonicalEvergreenScenario2027({
        ...sb,
        saleable_unit: sb.saleable_unit ?? cand?.economics?.saleable_unit ?? '1 complete set',
      }));
      const firstPkg = scenarios[0].cost_ledger.pkg;
      entry.evergreen_2027 = {
        saleable_unit: cand.economics?.saleable_unit ?? scenarios[0].saleable_unit,
        cubic_feet_per_unit: Number(((firstPkg.length_in * firstPkg.width_in * firstPkg.height_in) / 1728).toFixed(6)),
        size_tier: classifySizeTier2027(firstPkg)?.size_tier ?? 'large_standard',
        off_peak_scenarios: scenarios,
        ...(cand.economics?.stress_scenarios ? { stress_scenarios: cand.economics.stress_scenarios } : {}),
      };
      delete cand.economics;
    }
    const quotesForSpec = store.getQuotesForForm(savedForm.form_id).filter(q =>
      q.spec_version === savedForm.spec_version && (!q.expires_at || q.expires_at.slice(0, 10) >= effectiveAsOf.slice(0, 10)));
    const excludedPeers = new Set((entry.peer_comparability_rulings ?? [])
      .filter(r => r?.status === 'confirmed_excluded' && nonemptyStr(r.peer_asin)).map(r => r.peer_asin.trim().toUpperCase()));
    const containers = [entry.evergreen_2027, entry.paired_seasonal, cand.economics, ...(cand.economics?.operating_periods ?? [])]
      .filter(c => c && (c.off_peak_scenarios?.length || c.scenarios?.length));
    const pendingKits = containers.map(c => bind1688ScenarioEvidence(
      c, c.off_peak_scenarios?.length ? 'off_peak_scenarios' : 'scenarios', quotesForSpec, excludedPeers));
    if (pendingKits.length > 0 && pendingKits.every(Boolean)) {
      if (isPlainObject(cand.operations)) {
        cand.operations.actual_complete_sets = 0;
        if (Array.isArray(cand.operations.sku_lines)) {
          cand.operations.sku_lines = cand.operations.sku_lines.map(sl => ({ ...sl, complete_set: false }));
        }
      }
      if (isPlainObject(cand.judgments?.existing_solution_fit)) {
        cand.judgments.existing_solution_fit.anchor = null;
        cand.judgments.existing_solution_fit.complete_set_verified = false;
        cand.judgments.existing_solution_fit.sample_check_required = true;
      }
    }

    if (entry.demand_pages) {
      cand.metrics = {
        ...(isPlainObject(cand.metrics) ? cand.metrics : {}),
        purchase_demand_scale: buildVerifiedComparableDemandMetric({
          baseDir: specBaseDir,
          niche: cand.label ?? candId,
          ...entry.demand_pages,
        }),
      };
    }

    const exactCpc = normalizeExactCpcEntries(entry.exact_cpc_entries);
    if (exactCpc) {
      cpcBoundsByCandId.set(candId, exactCpc);
      const cpcPeriod = entry.cpc_common_period ?? '2026-10';
      const allCpcEvidence = [...new Set(exactCpc.flatMap(ce => ce.evidence))];
      const mapBidEntry = ce => ({
        query: ce.query,
        volume: {
          value: ce.monthly_volume,
          unit: 'searches_per_month',
          period: cpcPeriod,
          evidence: ce.evidence,
        },
        sellersprite: ce.source === 'sif'
          ? {
              value: null,
              unit: 'USD',
              match_type: 'exact',
              evidence: ce.evidence,
              reason: 'SIF 精准竞价基准已提供。',
            }
          : {
              value: ce.exact_bid_usd,
              low: ce.raw_bid_range_usd[0],
              high: ce.raw_bid_range_usd[1],
              unit: 'USD',
              currency: 'USD',
              marketplace: 'US',
              match_type: 'exact',
              strategy: 'fixed',
              observed_at: effectiveAsOf,
              evidence: ce.evidence,
            },
        sif: ce.source === 'sif'
          ? {
              value: ce.exact_bid_usd,
              low: ce.raw_bid_range_usd[0],
              high: ce.raw_bid_range_usd[1],
              unit: 'USD',
              currency: 'USD',
              marketplace: 'US',
              match_type: 'exact',
              observed_at: effectiveAsOf,
              evidence: ce.evidence,
            }
          : {
              value: null,
              unit: 'USD',
              match_type: 'exact',
              evidence: ce.evidence,
              reason: '已采用卖家精灵 keyword_batch_info 原始精准竞价上下限。',
            },
      });
      const coreCpc = exactCpc.slice(0, 3);
      const extraCpc = exactCpc.slice(3);
      cand.bids = {
        marketplace: 'US',
        currency: 'USD',
        match_type: 'exact',
        volume_period: cpcPeriod,
        selection_reason: entry.cpc_selection_reason ?? '卖家精灵/SIF 原始精准竞价区间（严禁 ±25% 人为浮动）。',
        evidence: allCpcEvidence,
        entries: coreCpc.map(mapBidEntry),
        ...(extraCpc.length > 0 ? { long_tail_opportunistic_terms: extraCpc.map(mapBidEntry) } : {}),
      };
    }

    let finalCand = cand;
    if (Array.isArray(entry.peer_comparability_rulings) && entry.peer_comparability_rulings.length > 0) {
      if (isPlainObject(finalCand.economics) && !entry.evergreen_2027) {
        finalCand = applyPeerComparabilityRulings(finalCand, entry.peer_comparability_rulings, {
          currentSpecSha: savedForm.spec_sha256,
          currentSpecVersion: savedForm.spec_version,
        });
      } else {
        rulingsByCandId.set(candId, {
          rulings: entry.peer_comparability_rulings,
          specSha: savedForm.spec_sha256,
          specVersion: savedForm.spec_version,
        });
      }
    }

    ensureCandidateEvidenceRegistry(finalCand, effectiveAsOf);

    return {
      ...entry,
      candidate: finalCand,
    };
  });

  // Step 2: Union top-level & per-candidate raw_receipt_files, ensure ledgered in SQLite, then run ingestTrialSpecification
  const mergedRawReceiptSet = new Set(
    Array.isArray(spec.raw_receipt_files) ? spec.raw_receipt_files.filter(nonemptyStr).map(s => String(s).trim()) : [],
  );
  for (const ent of ingestEntries) {
    if (Array.isArray(ent.raw_receipt_files)) {
      for (const fp of ent.raw_receipt_files) {
        if (nonemptyStr(fp)) mergedRawReceiptSet.add(String(fp).trim());
      }
    }
  }
  const mergedRawReceiptFiles = [...mergedRawReceiptSet];
  ensureRawReceiptsLedgered(store, mergedRawReceiptFiles, specBaseDir, effectiveAsOf, discoverySourceHashes);
  const {
    allow_synthetic_ids: _allowSynIds,
    allow_synthetic_without_receipts: _allowSynNoRec,
    ...ingestSpecBase
  } = spec;
  const ingested = ingestTrialSpecification(
    {
      ...ingestSpecBase,
      ...(mergedRawReceiptFiles.length > 0 ? { raw_receipt_files: mergedRawReceiptFiles } : {}),
      as_of_date: effectiveAsOf,
      candidates: ingestEntries,
    },
    profile,
    {
      baseDir: specBaseDir,
      ledgerDbPath: dbPath && dbPath !== ':memory:' ? dbPath : null,
      allowSyntheticWithoutReceipts: spec.allow_synthetic_without_receipts === true || spec.allow_synthetic_ids === true,
    },
  );

  // Step 3: Apply Gate-4 peer comparability rulings & attach exact CPC bounds summary
  for (let i = 0; i < ingested.batch.candidates.length; i += 1) {
    let cObj = ingested.batch.candidates[i];
    const cId = cObj.id;
    const formRow = store.getCandidateForm(cId);
    if (formRow) {
      cObj.spec_sha256 = formRow.spec_sha256;
      cObj.spec_version = formRow.spec_version;
    }
    const cpcSummary = cpcBoundsByCandId.get(cId);
    if (cpcSummary) {
      cObj.exact_cpc_bounds_summary = cpcSummary;
    }
    const rInfo = rulingsByCandId.get(cId);
    if (rInfo) {
      cObj = applyPeerComparabilityRulings(cObj, rInfo.rulings, {
        currentSpecSha: rInfo.specSha,
        currentSpecVersion: rInfo.specVersion,
      });
    }
    ensureCandidateEvidenceRegistry(cObj, effectiveAsOf);
    ingested.batch.candidates[i] = cObj;
  }

  // Step 4: Bind SQLite discovery provenance & optional store enrichment, then run ONE single scoreBatch!
  const boundBatch = attachStoreDiscoveryProvenance(ingested.batch, store);
  let storedNotesByFormId = new Map();
  let storedPackagingShortlist = [];
  if (typeof enrichBatchFn === 'function') {
    const enr = enrichBatchFn(boundBatch, store, {
      profileRevision: profile.revision, profile, attachmentShasByCandidateId,
      verifyReceiptFn: (review, { allowStaleSpec, expectedCandidateId, currentFormSpecSha256 }) =>
        verifySavedCodexReceipt(review, { allowStaleSpec, expectedCandidateId, expectedFormSpecSha256: currentFormSpecSha256 }),
    });
    storedNotesByFormId = enr?.notesByFormId ?? new Map();
    storedPackagingShortlist = enr?.storedPackagingShortlist ?? [];
  }

  for (const cand of boundBatch.candidates) {
    cand.evidence_review ??= unavailableEvidenceReview(cand.id, cand.spec_sha256, 'not_submitted', '未提供本卡独立审核回执。');
  }
  const scoredResult = scoreBatch(boundBatch, profile);
  const inputByCandId = new Map(boundBatch.candidates.map(c => [c.id, c]));
  if (Array.isArray(scoredResult.candidates)) {
    for (const sc of scoredResult.candidates) {
      const fId = sc.candidate_id || sc.id;
      const notes = storedNotesByFormId.get(fId);
      if (notes && notes.length > 0) sc.review_notes = notes;
      const origCand = inputByCandId.get(fId);
      if (origCand?.return_cause_diagnosis && !sc.return_cause_diagnosis) {
        sc.return_cause_diagnosis = origCand.return_cause_diagnosis;
      }
      if (origCand?.factory_inquiry_1688 && !sc.factory_inquiry_1688) {
        sc.factory_inquiry_1688 = origCand.factory_inquiry_1688;
      }
      if (Array.isArray(origCand?.patent_visual_comparisons) && origCand.patent_visual_comparisons.length > 0 && !sc.patent_visual_comparisons) {
        sc.patent_visual_comparisons = origCand.patent_visual_comparisons;
      }
    }
  }
  if (storedPackagingShortlist.length > 0) {
    scoredResult.packaging_redesign_shortlist = storedPackagingShortlist;
  }

  const resultBytes = serializeRedactedResultBytes(scoredResult);
  const htmlBytes = Buffer.from(renderReport(scoredResult, boundBatch), 'utf8');
  const resultSha = sha256Hex(resultBytes);
  const htmlSha = sha256Hex(htmlBytes);
  const feeSnap = getFba2027RateTableSnapshot({ profileRevision: profile.revision ?? 59 });

  // Step 5: Persist evaluations + calibration_tracking in SQLite from the EXACT SAME scoredResult
  store.runInTransaction(() => {
    for (const sc of scoredResult.candidates) {
      const fId = sc.candidate_id ?? sc.id;
      const inputCand = inputByCandId.get(fId);
      if (!inputCand || (inputCand.evidence_review?.candidate_id != null && inputCand.evidence_review.candidate_id !== fId)) {
        throw new TypeError(`Cannot bind evaluation: input or evidence_review.candidate_id does not match form ${fId}.`);
      }
      const formRow = store.getCandidateForm(fId);
      if (!formRow || formRow.spec_version !== inputCand.spec_version || formRow.spec_sha256 !== inputCand.spec_sha256) {
        throw new Error('Candidate specification changed before the scored evaluation could be recorded: ' + fId);
      }

      const bundleHash = computeEvidenceBundleHash({
        form_spec_sha256: formRow.spec_sha256,
        candidate_input: stripAdvisoryAttachmentsForBundleHash(inputCand),
        discovery_manifest: { as_of_date: effectiveAsOf },
        profile_snapshot: profile,
        fee_table_snapshot: feeSnap,
      });
      const perCandSha = sha256Hex(canonicalJson(stripAdvisoryAttachmentsForBundleHash(sc)));
      const periods = Array.isArray(sc.operating_periods) && sc.operating_periods.length > 0
        ? sc.operating_periods
        : [{
            id: 'annual',
            queue: sc.queue,
            covered_weight: sc.covered_weight,
            supported_range: sc.supported_range,
            total_range: sc.total_range,
          }];

      for (const p of periods) {
        store.recordEvaluation({
          form_id: fId,
          period_id: p.id,
          profile_revision: profile.revision ?? 59,
          evidence_bundle_sha256: bundleHash,
          qualification: sc.qualification,
          sort_keys: {
            queue: p.queue ?? sc.queue,
            total_range: p.total_range ?? null,
            supported_range: p.supported_range ?? null,
            covered_weight: p.covered_weight ?? 0,
            candidate_id: fId,
          },
          queue_bucket: p.queue ?? sc.queue,
          covered_weight: p.covered_weight ?? 0,
          supported_range: p.supported_range ?? [0, 0],
          total_range: p.total_range ?? null,
          result_sha256: perCandSha,
          html_sha256: htmlSha,
          receipt: {
            profile_revision: profile.revision ?? 59,
            ...evaluationSpecification(formRow, sc),
            batch_result_sha256: resultSha,
            batch_html_sha256: htmlSha,
            summary: scoredResult.summary,
            fee_table_version: feeSnap?.metadata?.version ?? null,
          },
          evidence_review: inputCand.evidence_review ?? null,
          source_attempt_ids: [],
        });
      }

      const nextLifecycle = sc.queue === 'excluded' ? 'excluded' : (sc.queue === 'deferred' ? 'deferred' : 'evaluated');
      store.updateFormLifecycle(fId, nextLifecycle);

      const calSourcePeriod = Array.isArray(sc.operating_periods) && sc.operating_periods.length > 0
        ? (sc.operating_periods.find(p => p.id === (sc.qualification?.primary_period_id ?? sc.qualification?.display_period_id)) ?? sc.operating_periods[0] ?? null)
        : null;
      const calSystemVerdict = sc.effective_disposition ?? sc.qualification?.mode ?? sc.queue ?? 'pending_evidence';
      const calCore85 = sc.core_85_range ?? calSourcePeriod?.core_85_range ?? null;
      const calSupportedRange = sc.supported_range ?? calSourcePeriod?.supported_range ?? null;
      const calPreAdMargin = sc.diagnostics?.economics?.margin_range ?? calSourcePeriod?.diagnostics?.economics?.margin_range ?? null;

      const priorCal = store.getCalibrationTrackingForForm(fId, formRow.spec_version);
      const preserveOwnerDecision = Boolean(
        priorCal && (
          priorCal.owner_decision_source === 'owner_confirmed' ||
          priorCal.owner_decision_source === 'script_demo_excluded'
        ),
      );
      store.upsertCalibrationTracking({
        form_id: fId,
        spec_version: formRow.spec_version,
        form_spec_sha256: formRow.spec_sha256,
        batch_id: effectiveBatchId,
        system_verdict: calSystemVerdict,
        core_85_range: calCore85,
        supported_range: calSupportedRange,
        pre_ad_margin_range: calPreAdMargin,
        ...(preserveOwnerDecision ? {} : { owner_decision: null, owner_decision_source: null }),
      });
    }
  });

  if (batchOutPath) {
    await writeAtomicFile(batchOutPath, Buffer.from(`${JSON.stringify(boundBatch, null, 2)}\n`, 'utf8'));
  }
  if (reportDir) {
    const absRep = resolve(reportDir);
    await writeAtomicFile(join(absRep, 'result.json'), resultBytes);
    await writeAtomicFile(join(absRep, 'index.html'), htmlBytes);
    const receiptObj = {
      schema_version: 1,
      kind: 'canonical_live_batch_assembly',
      status: 'complete',
      batch_id: effectiveBatchId,
      as_of_date: effectiveAsOf,
      profile_revision: profile.revision ?? 59,
      result_sha256: resultSha,
      html_sha256: htmlSha,
      outputs: {
        'index.html': { sha256: htmlSha, bytes: htmlBytes.length },
        'result.json': { sha256: resultSha, bytes: resultBytes.length },
      },
      presentation_specs: qualifyingPresentationSpecs(store, boundBatch.candidates, scoredResult),
      summary: scoredResult.summary,
    };
    await writeAtomicFile(join(absRep, 'receipt.json'), serializeRedactedResultBytes(receiptObj));
  }

  return {
    batch_id: effectiveBatchId,
    as_of_date: effectiveAsOf,
    batch: boundBatch,
    scored: scoredResult,
    result_sha256: resultSha,
    html_sha256: htmlSha,
    verified_raw_asin_count: ingested.verified_raw_asin_count,
  };
}
