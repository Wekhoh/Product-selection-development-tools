import { buildVerifiedComparableDemandMetric } from './comparable-demand.mjs';
export { buildVerifiedComparableDemandMetric };
/**
 * Bind raw receipts and factory quotes to their candidate specifications before scoring.
 * Incomplete kits keep zero verified sets. Their photos remain available for inspection.
 * A single scoreBatch result feeds SQLite evaluations, calibration tracking and the report.
 */
import { mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { CanonicalEvidenceReader, readEvidenceOriginal } from './canonical-evidence-reader.mjs';
import { inspectMcpReceiptBilling, resolveReceiptFile, terminalReceiptPage } from './adapters/index.mjs';
import { assertNoRawPii, isShenzhenDestination, containsSecretToken, invalid1688ReadbackField, serializeRedactedResultBytes } from './contracts.mjs';
import { loadJsonRelative, unwrapCliTaskPayload } from './adapters/task-receipt.mjs';
import { verifySavedCodexReceipt } from './receipt-verifier.mjs';
import { attachStoreDiscoveryProvenance, containsCompanionQuery } from './discovery.mjs';
import { evaluationSpecification, qualifyingPresentationSpecs, scoredEvaluationPeriods } from './candidate-specification.mjs';
import { selectionObservationWindow, toUsSiteCalendarDate } from './observations.mjs';
import { buildCanonicalEvergreenScenario2027, computeSteadyStateVolumetricHeadhaul2027, normalizePackageImperialAndMetric } from './evergreen-scenario.mjs';
export { buildCanonicalEvergreenScenario2027, computeSteadyStateVolumetricHeadhaul2027, normalizePackageImperialAndMetric } from './evergreen-scenario.mjs';
import { classifySizeTier2027, computeOrderPlan, getFba2027RateTableSnapshot, saleableSetCoverageIssues } from './fba-calculator.mjs';
import { deriveSelectionPricing, ingestTrialSpecification, resolveStage1QualitativeJudgments } from './raw-ingest.mjs';
import { categoryReturnForLeaf } from './adapters/category-return.mjs';
import { assertNoVisuallyExcludedScenarios, bindMarketFacts, observedScenarioRecipes, deriveSelectionReference, readSelectionEvidence, readSelectionWorkflowLine, selectionScenarioInputs, verifiedSelectionQuote } from './selection-evidence.mjs';
import { PASSED_1688_VISION_VERDICTS, factorySearchState } from './sourcing-factories.mjs';
import { readOfferRankReceipt } from './adapters/task-receipt.mjs';
import { qualitativeRubricAnchors, applyCardReview, createSelectionExecutors, dispatchMissingCardStep5, expectedRubricInputShas, isIncompleteRightsPrescreen, readCardStep5Receipts } from './selection-review.mjs';
import { matchesReviewedEconomics } from './card-review-packet.mjs';
import { attachAssemblyLedger } from './selection-ledger.mjs';
import { privateBatchWithReviewFiles, readAssemblyReviewImages } from './review-attachments.mjs';
import { attachSelectionPresentation, readSelectionImage } from './selection-presentation.mjs';
import { next1688SearchAction, verify1688SettlementReadback } from './sourcing-browser.mjs';
import { hasApplicableSpApiCategoryBan, scoreBatch, scoreCandidate, settleCardEconomics } from './scoring.mjs';
import { activeSelectionClaim, assertBatchDispatchOpen, canonicalJson, computeEvidenceBundleHash, sha256Hex, stripAdvisoryAttachmentsForBundleHash } from './store.mjs';
import { addBigRat, divBigRat, mulBigRat, ratCmp, roundBigRat, toBigRat } from './utils/rational.mjs';
import { assertPlainObject, finite, isPlainObject, nonemptyStr } from './utils/objects.mjs';


export function isSelectionReceiptBatch(spec) {
  return Array.isArray(spec?.candidates) && (Array.isArray(spec.raw_receipt_files) ||
    Array.isArray(spec.discovery_source_receipts) || spec.candidates.some(entry =>
      entry?.selection_evidence || entry?.demand_pages || entry?.candidate || entry?.form?.form_id));
}

function quoteInspection(quote, form, baseDir, receiptLedger, evidenceReader) {
  const packet = quote.vision_receipt;
  if (!packet || (!packet.receipt_file && !packet.receipt_sha256)) return null;
  const line = readSelectionWorkflowLine(packet, '1688-vision', { form, baseDir, receiptLedger, evidenceReader });
  if (!line || line.model !== 'gpt-6.1-terra' || !quote.offer_id ||
      String(line.input.offer_id) !== String(quote.offer_id) || !quote.sku_label ||
      line.input.sku_label !== quote.sku_label) return null;
  const attributes = line.input.listing_attributes ?? {};
  if ((attributes.factory_id && attributes.factory_id !== quote.factory_id) ||
      (attributes.supplier_name && attributes.supplier_name !== quote.supplier_name)) return null;
  return { ...line, attributes };
}

// Older single-SKU receipts priced the US saleable set. Their signed SKU labels sometimes
// include the explicit checkout equation, e.g. "× 200袋 (= 100套 × 1000pcs)".
function purchaseLineFromSetReadback(inspection, quote, observedSingle) {
  const attributes = inspection?.attributes;
  const components = attributes?.saleable_set_composition;
  const sets = attributes?.order_units_sets;
  const setPrice = attributes?.unit_price_cny;
  if (!Array.isArray(components) || !components.length ||
      (components.length > 1 && !observedSingle && attributes.covers_full_saleable_set !== true) ||
      !Number.isSafeInteger(sets) || sets < 1 || !finite(setPrice) || setPrice <= 0) return null;

  const label = inspection.input.sku_label;
  const equation = /[×*x]\s*(\d+)\s*([\p{L}]+)\s*[（(]\s*=\s*(\d+)\s*套/u.exec(label) ??
    /(\d+)\s*(pcs?|pieces?)\s*=\s*(\d+)\s+\d+[- ]pack\s+sets?/iu.exec(label);
  if (equation && Number(equation[3]) !== sets) return null;
  const orderedQty = attributes.ordered_qty ?? (equation ? Number(equation[1]) : sets);
  const packsPerSet = orderedQty / sets;
  if (!Number.isSafeInteger(orderedQty) || !Number.isSafeInteger(packsPerSet) || packsPerSet < 1) return null;
  if (packsPerSet > 1 && components.length !== 1) return null;
  const component = components[0];
  const unitsPerPack = component?.qty_per_saleable_set / packsPerSet;
  if (!Number.isSafeInteger(unitsPerPack) || unitsPerPack < 1) return null;

  const price = divBigRat(toBigRat(setPrice), toBigRat(packsPerSet));
  const unitPrice = Number(price.n) / Number(price.d);
  if (!finite(unitPrice) || ratCmp(toBigRat(unitPrice), price) !== 0) return null;
  // Read the literal unit from a seller's count expression ("每袋 1000只", "1000pcs袋装", "5件套").
  const labelUnit = label.match(/每([\p{Script=Han}])\s*\d+/u)?.[1] ??
    label.match(/\d+\s*(?:pcs|件|只|个)\s*([\p{Script=Han}])(?:装)?$/iu)?.[1];
  if (quote.sku_lines?.length && !observedSingle && !labelUnit && !equation && !attributes.sales_unit &&
      attributes.ordered_qty == null && attributes.covers_full_saleable_set !== true) return null;
  return {
    offer_id: inspection.input.offer_id, sku_id: quote.sku_id ?? label,
    component_id: component.component_id ?? component.id,
    sales_unit: attributes.sales_unit ?? equation?.[2] ?? labelUnit ?? quote.sales_unit ?? label,
    qty_per_saleable_set: packsPerSet,
    ...(packsPerSet === 1 ? { covers_full_saleable_set: true } : { units_per_order_pack: unitsPerPack }),
    pack_multiple: attributes.pack_multiple ?? quote.pack_multiple ?? 1,
    moq_qty: attributes.moq_qty ?? (quote.moq_sets ?? sets) * packsPerSet,
    ordered_qty: orderedQty, unit_price_cny: unitPrice,
    regular_goods_promo_false: quote.goods_first_order_promotion !== true,
  };
}

function agreesWithSetCheckout(lines, attributes) {
  if (!lines || !finite(attributes.unit_price_cny) || !Array.isArray(attributes.saleable_set_composition)) return false;
  if (saleableSetCoverageIssues(lines, attributes.saleable_set_composition).length) return false;
  try {
    const plan = computeOrderPlan({ sku_lines: lines, target_sets: attributes.order_units_sets });
    return plan.actual_complete_sets === attributes.order_units_sets &&
      plan.per_complete_set_goods_cny === attributes.unit_price_cny &&
      plan.sku_lines.every((row, index) => row.ordered_qty === lines[index].ordered_qty);
  } catch { return false; }
}

function resolveFactoryPackage(quote, findings, physicalSpec) {
  const isBareProductOnly = findings?.package_basis === 'bare_product_only' || findings?.pkg_source === 'bare_product_only';
  const structuredSidesMm = [findings?.pkg_length_mm, findings?.pkg_width_mm, findings?.pkg_height_mm];
  const hasStructuredSides = !isBareProductOnly && structuredSidesMm.every(mm => finite(mm) && mm > 0);
  const reportedDimensions = !isBareProductOnly ? findings?.package_dimensions_mm : null;
  const weightGrams = !isBareProductOnly ? (findings?.pkg_weight_g ?? findings?.package_weight_g) : null;
  const parts = reportedDimensions?.trim().split(/\s*[×x*]\s*/i) ?? [];
  const sidesMm = hasStructuredSides ? structuredSidesMm : parts.map(part => Number(part.replace(/\s*(?:mm|毫米)$/i, '')));
  const hasSides = sidesMm.length === 3 && sidesMm.every(side => finite(side) && side > 0);
  const [length_cm, width_cm, height_cm] = sidesMm.map(mm => mm / 10);
  const measured = { ...(hasSides ? { length_cm, width_cm, height_cm } : {}),
    ...(weightGrams == null ? {} : { unit_weight_kg: weightGrams / 1000 }) };
  const rawTrimFeasibility = findings?.packaging_trim_feasibility ?? quote.packaging_trim_feasibility ??
    quote.pkg?.packaging_trim_feasibility ?? quote.pkg_cm?.packaging_trim_feasibility;
  const normalizedTrimFeasibility =
    rawTrimFeasibility === 'not_feasible_bare_product_blocks' ||
    rawTrimFeasibility === 'no_void_cannot_trim' ||
    rawTrimFeasibility === 'infeasible_rigid_flush' ||
    rawTrimFeasibility === false
      ? 'infeasible_rigid_flush'
      : rawTrimFeasibility === 'feasible_without_structural_risk' ||
          rawTrimFeasibility === 'trim_lte_10mm_safe' ||
          rawTrimFeasibility === true
        ? true
        : undefined;
  const pickPosMm = key => {
    const val = findings?.[key] ?? quote[key] ?? quote.pkg?.[key] ?? quote.pkg_cm?.[key];
    return finite(val) && val > 0 ? val : null;
  };
  const barePkg = findings?.bare_product_pkg ?? quote.bare_product_pkg ?? quote.pkg?.bare_product_pkg ?? quote.pkg_cm?.bare_product_pkg ?? null;
  const bareL = pickPosMm('bare_product_length_mm') ?? barePkg?.length_mm;
  const bareW = pickPosMm('bare_product_width_mm') ?? barePkg?.width_mm;
  const bareH = pickPosMm('bare_product_height_mm') ?? barePkg?.height_mm;
  const minClearanceMm = findings?.min_box_wall_clearance_mm ?? quote.min_box_wall_clearance_mm ??
    quote.pkg?.min_box_wall_clearance_mm ?? quote.pkg_cm?.min_box_wall_clearance_mm;
  const bareExtras = {
    ...(bareL > 0 ? { bare_product_length_mm: bareL } : {}),
    ...(bareW > 0 ? { bare_product_width_mm: bareW } : {}),
    ...(bareH > 0 ? { bare_product_height_mm: bareH } : {}),
    ...(barePkg ? { bare_product_pkg: barePkg } : {}),
    ...(finite(minClearanceMm) && minClearanceMm >= 0 ? { min_box_wall_clearance_mm: minClearanceMm } : {}),
    ...(normalizedTrimFeasibility !== undefined ? { packaging_trim_feasibility: normalizedTrimFeasibility } : {}),
  };
  const completeMeasurement = hasSides && weightGrams != null;
  const input = completeMeasurement ? measured : quote.pkg ?? quote.pkg_cm;
  const { pkg, pkg_cm } = input ? normalizePackageImperialAndMetric(input) : {};
  let enrichedPkg = pkg ? { ...pkg, ...bareExtras } : null;
  const bareMm = [bareL, bareW, bareH].filter(mm => finite(mm) && mm > 0).sort((a, b) => b - a);
  const rigid = normalizedTrimFeasibility === 'infeasible_rigid_flush' || physicalSpec?.structure === 'rigid';
  if (rigid && bareMm.length && (hasSides || pkg)) {
    if (pkg && !completeMeasurement && (hasSides || weightGrams != null)) {
      enrichedPkg = { ...normalizePackageImperialAndMetric({ ...pkg_cm, ...measured }).pkg, ...bareExtras };
    }
    const descending = (a, b) => b - a;
    const reportedMm = hasSides ? [...sidesMm]
      : ['length', 'width', 'height'].map(axis => input[axis + '_cm'] != null ? input[axis + '_cm'] * 10 : pkg[axis + '_in'] * 25.4);
    reportedMm.sort(descending);
    const clearance = bareExtras.min_box_wall_clearance_mm ?? 0;
    const outerMm = reportedMm.map((mm, i) => i < bareMm.length ? Math.max(mm, bareMm[i] + clearance) : mm);
    if (outerMm.some((mm, i) => mm > reportedMm[i])) {
      const [length_in, width_in, height_in] = outerMm.map(mm => mm / 25.4);
      return { pkg: enrichedPkg && { ...enrichedPkg, length_in, width_in, height_in },
        pkg_confirmed_by_factory: false, package_clamped_to_bare_envelope: true, outer_dimensions_mm: outerMm };
    }
  }
  if (!pkg) return { pkg: null, pkg_confirmed_by_factory: false };
  if (completeMeasurement) return { pkg: enrichedPkg, pkg_confirmed_by_factory: true };
  if (quote.pkg_confirmed_by_factory !== true) return { pkg: enrichedPkg, pkg_confirmed_by_factory: false };
  const confirmed = normalizePackageImperialAndMetric({ ...pkg_cm, ...measured }).pkg;
  const sortedSides = box => [box.length_in, box.width_in, box.height_in].sort((a, b) => a - b);
  const draftSides = sortedSides(pkg);
  const hasReportedDims = hasStructuredSides || reportedDimensions != null;
  const dimensionsAgree = !hasReportedDims || (hasSides && sortedSides(confirmed)
    .every((side, index) => side === Number(draftSides[index].toFixed(4))));
  const weightAgrees = weightGrams == null || confirmed.unit_weight_lb === Number(pkg.unit_weight_lb.toFixed(4));
  return { pkg: enrichedPkg, pkg_confirmed_by_factory: dimensionsAgree && weightAgrees };
}

/**
 * Normalize a 1688 quote input, enforcing:
 *  - `expires_at: null` unless `supplier_stated_expiry === true` (M6 #10);
 *  - Single-factory complete-kit check against `vision_inspection` (`VisionInspector1688`):
 *    unverified accessories or `mismatch` cannot be persisted as a verified 100-set complete kit (M6 #1).
 */
export function normalizeCanonical1688QuoteInput(rawQuote, { baseDir = process.cwd(), form, physicalSpec = rawQuote?.physical_spec, receiptLedger, evidenceReader } = {}) {
  assertPlainObject(rawQuote, '1688 quote input');
  const quoteId = String(rawQuote.quote_id ?? '').trim();
  const formId = String(rawQuote.form_id ?? '').trim();
  if (!quoteId || !formId) {
    throw new TypeError('1688 quote input requires nonempty quote_id and form_id.');
  }
  const inspection = quoteInspection(rawQuote, form ?? { ...rawQuote, form_id: formId, spec_version: rawQuote.spec_version ?? 1 }, baseDir, receiptLedger, evidenceReader);
  const attributes = inspection?.attributes ?? {};
  const orderUnits = attributes.order_units_sets ?? rawQuote.actual_sets ?? rawQuote.order_units;
  const unitPriceCny = attributes.unit_price_cny ?? rawQuote.unit_price_cny;
  const signedLines = Array.isArray(attributes.sku_lines) && attributes.sku_lines.length ? attributes.sku_lines : null;
  const suppliedLines = Array.isArray(rawQuote.sku_lines) && rawQuote.sku_lines.length ? rawQuote.sku_lines : null;
  const observedSingle = suppliedLines?.length === 1 && suppliedLines[0].ordered_qty === attributes.order_units_sets &&
    suppliedLines[0].unit_price_cny === attributes.unit_price_cny &&
    suppliedLines[0].covers_full_saleable_set !== true && suppliedLines[0].units_per_order_pack == null &&
    String(suppliedLines[0].offer_id) === String(rawQuote.offer_id);
  const setPriceReadback = !signedLines && Array.isArray(attributes.saleable_set_composition) &&
    attributes.saleable_set_composition.length > 0;
  const reconciledLines = !signedLines && setPriceReadback && !observedSingle && agreesWithSetCheckout(suppliedLines, attributes)
    ? suppliedLines : null;
  const setReadbackLine = setPriceReadback && (!suppliedLines || suppliedLines.length === 1)
    ? purchaseLineFromSetReadback(inspection, rawQuote, observedSingle) : null;
  const purchaseUnitsAgree = reconciledLines && setReadbackLine && reconciledLines[0].ordered_qty === setReadbackLine.ordered_qty &&
    reconciledLines[0].unit_price_cny === setReadbackLine.unit_price_cny;
  const receiptLines = signedLines ?? (setReadbackLine && !purchaseUnitsAgree ? [setReadbackLine] : reconciledLines);
  const observedLines = receiptLines ?? (!setPriceReadback && observedSingle ? suppliedLines : null);
  const validLines = observedLines?.every(row => Number.isSafeInteger(row.ordered_qty) && row.ordered_qty > 0 &&
    finite(row.unit_price_cny) && row.unit_price_cny > 0 && String(row.offer_id) === String(rawQuote.offer_id));
  const exactTotal = validLines
    ? observedLines.reduce((total, row) => addBigRat(total, mulBigRat(toBigRat(row.ordered_qty), toBigRat(row.unit_price_cny))), toBigRat(0))
    : finite(unitPriceCny) && Number.isSafeInteger(orderUnits) ? mulBigRat(toBigRat(unitPriceCny), toBigRat(orderUnits)) : null;
  const listGoodsTotal = exactTotal ? roundBigRat(exactTotal.n, exactTotal.d, 4) : rawQuote.goods_cny_total ?? null;
  const signedCheckoutTotal = finite(attributes.regular_goods_cny_total) && attributes.regular_goods_cny_total >= 0
    ? attributes.regular_goods_cny_total : null;
  const priceBound = signedLines || setPriceReadback
    ? validLines : finite(attributes.unit_price_cny) && Number.isSafeInteger(attributes.order_units_sets);
  const quantityAgrees = [rawQuote.actual_sets, rawQuote.order_units].every(qty => qty == null || qty === orderUnits);
  const rowsAgree = !suppliedLines || (signedLines ? canonicalJson(signedLines) === canonicalJson(suppliedLines) :
    Boolean(setReadbackLine || reconciledLines) || observedSingle);
  const amountAgrees = priceBound && rowsAgree && quantityAgrees && (listGoodsTotal > 0 || signedCheckoutTotal !== null) &&
    (rawQuote.goods_cny_total == null || rawQuote.goods_cny_total === signedCheckoutTotal ||
      (exactTotal && [listGoodsTotal, roundBigRat(exactTotal.n, exactTotal.d, 2)].includes(rawQuote.goods_cny_total))) &&
    (attributes.unit_price_cny == null || rawQuote.unit_price_cny == null || attributes.unit_price_cny === rawQuote.unit_price_cny ||
      (receiptLines?.length === 1 && receiptLines[0].unit_price_cny === rawQuote.unit_price_cny));
  const screenshot = readSelectionImage(rawQuote.redacted_screenshot_path, baseDir, rawQuote.redacted_webp_sha256);
  const screenshotHash = rawQuote.redacted_webp_sha256 ?? screenshot?.sha256;
  const sameImage = screenshot && (inspection?.input.images ?? inspection?.input.image_urls ?? []).some(url => {
    if (typeof url !== 'string' || !url.startsWith('data:image/')) return false;
    return sha256Hex(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64')) === screenshot.sha256;
  });
  const vis = inspection?.result;
  const visDims = vis?.dimension_weight_findings;
  const visDestObj = (visDims?.destination_province || visDims?.destination_city)
    ? { destination_province: visDims.destination_province ?? null, destination_city: visDims.destination_city ?? null }
    : null;
  const visDest = [visDims?.destination_province, visDims?.destination_city].filter(nonemptyStr).join('') || null;
  const destination = attributes.destination_city ?? visDest ?? rawQuote.redacted_destination;
  const shenzhenOk = isShenzhenDestination(destination) || Boolean(visDestObj && isShenzhenDestination(visDestObj));
  const visionPassed = PASSED_1688_VISION_VERDICTS.includes(vis?.spec_match_verdict) && vis.component_gaps?.length === 0;
  const kitVerified = visionPassed && rawQuote.complete_set_verified !== false && rawQuote.accessories_verified_complete !== false;
  const rawGoodsPromo = attributes.goods_first_order_promotion ?? vis?.goods_first_order_promotion ?? rawQuote.goods_first_order_promotion;
  const promoUnverified = rawGoodsPromo === 'unknown';
  const uiReadback = rawQuote.settlement_observation?.ui_readback ?? rawQuote.ui_readback;
  let quoteStatus = rawQuote.quote_status ?? 'verified';
  if (vis?.spec_match_verdict === 'mismatch' || quoteStatus === 'rejected_spec') quoteStatus = 'rejected_spec';
  else if (!sameImage || !kitVerified || !amountAgrees || promoUnverified || !shenzhenOk ||
      !Number.isSafeInteger(orderUnits) || orderUnits < BUSINESS_THRESHOLDS.min_order_units || invalid1688ReadbackField(uiReadback)) quoteStatus = 'pending';

  const expComps = Array.isArray(rawQuote.expected_components) ? rawQuote.expected_components : null;
  const singleExpectedCompId = expComps && expComps.length === 1 && expComps[0]?.qty_per_saleable_set === 1 && nonemptyStr(expComps[0]?.component_id)
    ? expComps[0].component_id.trim()
    : null;
  // A single checkout SKU describes the unit the factory sells. A BOM cannot turn a bag price into a price per piece.
  const skuLines = observedLines ?? (!setPriceReadback && finite(unitPriceCny) && Number.isSafeInteger(orderUnits) && orderUnits > 0 ? [{
    offer_id: String(rawQuote.offer_id ?? quoteId),
    sku_id: String(rawQuote.sku_id ?? rawQuote.sku_label ?? quoteId),
    component_id: String(rawQuote.component_id ?? singleExpectedCompId ?? 'unit'),
    sales_unit: attributes.sales_unit ?? rawQuote.sales_unit ?? rawQuote.sku_label ?? null,
    qty_per_saleable_set: 1,
    pack_multiple: attributes.pack_multiple ?? rawQuote.pack_multiple ?? 1,
    moq_qty: attributes.moq_qty ?? rawQuote.moq_sets ?? orderUnits,
    ordered_qty: orderUnits,
    unit_price_cny: unitPriceCny,
    regular_goods_promo_false: rawGoodsPromo !== true && rawGoodsPromo !== 'unknown',
  }] : []);

  const hasStructuredSettlementObs = Boolean(
    rawQuote.settlement_observation ||
    (isPlainObject(uiReadback) && (
      uiReadback.quantity_field_blurred !== undefined ||
      uiReadback.regular_goods_cny_total !== undefined ||
      uiReadback.applied_sku_quantities !== undefined
    )),
  );
  let settlementReadbackIssue = null;
  let verifiedCheckoutTotal = null;
  let checkoutTotalConfirmed = false;
  if (hasStructuredSettlementObs && ['verified', 'superseded_uncompetitive'].includes(quoteStatus)) {
    const filePageId = rawQuote.page_id ?? 1;
    const fileObsId = rawQuote.observation_id ?? (screenshot ? `file-quote-${quoteId}-${screenshot.sha256.slice(0, 16)}` : null);
    const settlementObs = rawQuote.settlement_observation ?? {
      page_id: filePageId,
      observation_id: fileObsId,
      ui_readback: { redacted_destination: destination, ...uiReadback },
      screenshot: screenshot ? {
        page_id: filePageId,
        observation_id: fileObsId,
        path: rawQuote.redacted_screenshot_path,
        bytes: screenshot.bytesBuffer,
        captured_at: Date.now(),
      } : null,
    };
    const settlementCheck = verify1688SettlementReadback(
      { sku_lines: skuLines, allocated_sets: orderUnits },
      settlementObs,
    );
    if (!settlementCheck.ok) {
      settlementReadbackIssue = settlementCheck.missing_or_mismatched;
    } else if (settlementCheck.screenshot_sha256 !== screenshot?.sha256) {
      settlementReadbackIssue = 'screenshot';
    } else if (signedCheckoutTotal !== null) {
      const matchesUi = signedCheckoutTotal === uiReadback.regular_goods_cny_total;
      const matchesList = signedCheckoutTotal === listGoodsTotal || (exactTotal && signedCheckoutTotal === roundBigRat(exactTotal.n, exactTotal.d, 2));
      if (matchesUi && matchesList) {
        checkoutTotalConfirmed = true;
      } else if (matchesUi && signedLines?.length >= 2 && attributes.goods_first_order_promotion === false) {
        checkoutTotalConfirmed = true;
        verifiedCheckoutTotal = signedCheckoutTotal;
      }
    }
  }
  if (signedCheckoutTotal !== null && !checkoutTotalConfirmed) settlementReadbackIssue ??= 'regular_goods_cny_total';
  if (settlementReadbackIssue && ['verified', 'superseded_uncompetitive'].includes(quoteStatus)) quoteStatus = 'pending';
  const goodsTotal = verifiedCheckoutTotal ?? listGoodsTotal;
  const actualCompleteSets = ['verified', 'superseded_uncompetitive'].includes(quoteStatus)
    ? Math.min(orderUnits, rawQuote.actual_complete_sets ?? orderUnits) : 0;
  // The observed net weight applies to the selected checkout SKU. A mixed-SKU kit needs a weight for each line.
  const unitsPerSet = skuLines.length === 1 ? skuLines[0].qty_per_saleable_set : null;
  const hasNetWeight = actualCompleteSets > 0 && visDims?.pkg_weight_g == null && visDims?.package_weight_g == null &&
    finite(visDims?.unit_weight_g) && visDims.unit_weight_g > 0 && Number.isSafeInteger(unitsPerSet) && unitsPerSet > 0;

  // M6 #10: Never invent a 30-day expiry date; keep expires_at strictly null unless supplier explicitly stated one.
  const expiresAt = rawQuote.supplier_stated_expiry === true && nonemptyStr(rawQuote.expires_at)
    ? rawQuote.expires_at.trim()
    : null;

  const resolvedFreebieFlags = isPlainObject(vis?.sensitive_freebie_flags)
    ? vis.sensitive_freebie_flags
    : (isPlainObject(rawQuote.sensitive_freebie_flags) ? rawQuote.sensitive_freebie_flags : {});

  return {
    quote_id: quoteId,
    form_id: formId,
    spec_variant_key: nonemptyStr(rawQuote.spec_variant_key) ? rawQuote.spec_variant_key.trim() : null,
    supersede_same_spec: rawQuote.supersede_same_spec === true || rawQuote.supersede_expensive_same_spec === true,
    supersede_same_spec_default: rawQuote.keep_parallel_spec !== true && rawQuote.supersede_same_spec !== false,
    keep_parallel_spec: rawQuote.keep_parallel_spec === true,
    ...(rawQuote.manual_owner_entry === true ? { manual_owner_entry: true } : {}),
    factory_id: [rawQuote.factory_id, rawQuote.supplier_id, rawQuote.seller_member_id, rawQuote.company_name, rawQuote.supplier_name]
      .find(nonemptyStr)?.trim() ?? null,
    ...(nonemptyStr(rawQuote.supplier_id) ? { supplier_id: rawQuote.supplier_id.trim() } : {}),
    ...(nonemptyStr(rawQuote.seller_member_id) ? { seller_member_id: rawQuote.seller_member_id.trim() } : {}),
    ...(nonemptyStr(rawQuote.credit_code) ? { credit_code: rawQuote.credit_code.trim() } : {}),
    ...(nonemptyStr(rawQuote.company_name) ? { company_name: rawQuote.company_name.trim() } : {}),
    ...(nonemptyStr(rawQuote.shop_url) ? { shop_url: rawQuote.shop_url.trim() } : {}),
    ...(vis?.supplier_role_signal ? { supplier_role_signal: vis.supplier_role_signal } : {}),
    ...(vis?.cloned_from_prior_cluster_id ? { cloned_from_prior_cluster_id: vis.cloned_from_prior_cluster_id } : {}),
    supplier_name: nonemptyStr(rawQuote.supplier_name) ? rawQuote.supplier_name.trim() : '1688 Source Factory',
    pricing_basis: rawQuote.pricing_basis ?? 'bare_goods_1688',
    bare_goods_screening: rawQuote.bare_goods_screening !== false,
    require_ui_readback: true,
    ui_readback: isPlainObject(uiReadback) ? uiReadback : null,
    ...(settlementReadbackIssue ? { settlement_readback_issue: settlementReadbackIssue } : {}),
    sensitive_freebie_flags: resolvedFreebieFlags,
    ...(vis ? { vision_inspection: vis, vision_receipt_sha256: inspection.receipt_sha256 } : {}),
    ...resolveFactoryPackage(rawQuote, vis?.dimension_weight_findings, physicalSpec),
    ...(hasNetWeight ? { bare_product_set_weight_g: visDims.unit_weight_g * unitsPerSet } : {}),
    fx_cny_per_usd: rawQuote.fx_cny_per_usd,
    pack_multiple: rawQuote.pack_multiple ?? 1,
    moq_sets: rawQuote.moq_sets ?? orderUnits,
    actual_sets: orderUnits,
    actual_complete_sets: actualCompleteSets,
    complete_set_verified: quoteStatus === 'verified' && actualCompleteSets >= BUSINESS_THRESHOLDS.min_order_units,
    goods_cny_total: goodsTotal,
    ...(verifiedCheckoutTotal !== null ? { regular_goods_cny_total: verifiedCheckoutTotal } : {}),
    domestic_freight_cny_total: finite(rawQuote.domestic_freight_cny_total) ? rawQuote.domestic_freight_cny_total : null,
    goods_first_order_promotion: Boolean(rawGoodsPromo === true),
    freight_first_order_promotion: Boolean(rawQuote.freight_first_order_promotion),
    lead_time_days: attributes.lead_time_days ?? rawQuote.lead_time_days ?? null,
    redacted_destination: destination ?? '待核实',
    ...(nonemptyStr(rawQuote.raw_readback_ref) ? { raw_readback_ref: rawQuote.raw_readback_ref.trim() } : {}),
    ...(nonemptyStr(rawQuote.redacted_screenshot_path) ? {
      redacted_screenshot_path: screenshot ? relative(process.cwd(), screenshot.originalPath) : rawQuote.redacted_screenshot_path.trim(),
    } : {}),
    ...(screenshotHash ? { redacted_webp_sha256: screenshotHash } : {}),
    observed_at: rawQuote.observed_at,
    expires_at: expiresAt,
    quote_status: quoteStatus,
    sku_lines: skuLines,
  };
}

function setFactoryChecks(candidate, entry, form, quotes, baseDir) {
  const passed = quotes.some(verifiedSelectionQuote);
  const inspected = quotes.filter(quote => quote.vision_receipt_sha256 && quote.vision_inspection);
  const matched = inspected.some(quote => PASSED_1688_VISION_VERDICTS.includes(quote.vision_inspection.spec_match_verdict) &&
    quote.vision_inspection.component_gaps?.length === 0);
  const mismatch = inspected.some(quote => quote.vision_inspection.spec_match_verdict === 'mismatch');
  const gaps = inspected.some(quote => quote.vision_inspection.component_gaps?.length > 0);
  const search = factorySearchState(quotes, form, readOfferRankReceipt(entry, baseDir));
  const gate = form.gate1b_result_json ? JSON.parse(form.gate1b_result_json) : null;
  const firstFactoryPassed = gate?.spec_sha256 === form.spec_sha256 && gate?.spec_version === form.spec_version &&
    gate.margin_interval_verdict === 'all_ge_30pct' && gate.second_factory_quote_needed === false &&
    search.checked_factory_quotes_count === 1;
  const kit = quotes.find(verifiedSelectionQuote);
  candidate.judgments ??= {};
  candidate.judgments.existing_solution_fit = kit
    ? { complete_set_verified: true, anchor: null, sample_check_required: true,
        reason: '已核对同厂齐套与百套结算。实际使用表现待拿样或向工厂确认。', evidence: [kit.vision_receipt_sha256] }
    : { complete_set_verified: false, anchor: null, reason: '当前规格尚缺齐套报价实证。', evidence: [] };
  candidate.selection_checks = {
    vision_status: matched ? 'passed' : mismatch ? 'mismatch' : gaps ? 'gaps_found' : 'missing', vision: matched, readback: passed,
    checked_factories: search.checked_factory_quotes_count,
    needs_another_before_cost_kill: search.needs_another_before_cost_kill,
    first_factory_passed: firstFactoryPassed,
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
      delete pending.calculation;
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

/**
 * Preflight check blocking paid post-Gate-1B OpenAI tasks (`review-judge`, `return-cause-diagnosis`,
 * `rights-prescreen`, `patent-visual-compare`, `factory-inquiry-1688`) whenever a candidate is
 * below the `$29.99` price floor or below the `30%` Gate-1B margin floor (M6 #7).
 */

const paidPreflight = new WeakMap();

function verifiedPreflight(candidate, profile) {
  const scored = scoreCandidate(candidate, profile);
  const period = scored.operating_periods?.find(row => row.id ===
    (scored.qualification?.primary_period_id ?? scored.qualification?.display_period_id)) ?? scored;
  const range = period.diagnostics?.economics?.margin_range;
  const checks = candidate.selection_checks;
  let reason = null;
  if (hasApplicableSpApiCategoryBan(candidate)) reason = 'sp_api_hard_category_ban';
  else if (!checks?.price_band || !checks.visual_peers || !checks.main_entry || !checks.pagination) reason = 'missing_source_receipts';
  else if (period.screening?.conditions?.some(condition => condition.id !== 'margin' && ['fail', 'defer'].includes(condition.status))) reason = 'non_cost_screen_failed';
  else if (!range?.every(finite) || !checks.vision || !checks.readback) reason = 'gate1b_uncomputed_margin';
  else if (range[1] < BUSINESS_THRESHOLDS.pre_ad_margin_floor) reason = 'gate1b_below_30pct_margin_floor';
  else if (range[0] < BUSINESS_THRESHOLDS.pre_ad_margin_floor) reason = 'crossing_30pct_interval';
  else if (!checks.finalist_calibrated) reason = 'sp_api_finalist_calibration_required';
  return { form_id: candidate.id, eligible_for_paid_openai: reason == null, max_margin: range?.[1] ?? null, stop_reason: reason };
}

export function preflightCandidateForPaidOpenAi(candidate = {}) {
  const decision = paidPreflight.get(candidate);
  if (decision) return { ...decision };
  let reason = 'missing_source_receipts';
  if (candidate.gate0_excluded) reason = 'gate0_prohibited_category';
  else if (candidate.sp_api_hard_ban) reason = 'sp_api_hard_category_ban';
  else if (finite(candidate.reference_price_usd) && candidate.reference_price_usd < BUSINESS_THRESHOLDS.minimum_reference_price_usd)
    reason = 'gate1a_below_29_99_price_floor';
  return { form_id: candidate.form_id ?? candidate.id, eligible_for_paid_openai: false, stop_reason: reason };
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

function inferReceiptProviderAndBilling(filePath, { payload, body }) {
  const name = basename(filePath).toLowerCase();
  const unwrapped = body ?? payload;
  const { sif, ss_mcp } = inspectMcpReceiptBilling(payload);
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

export function bindDiscoverySourceReceipts(store, sources, specBaseDir, reader = new CanonicalEvidenceReader(specBaseDir)) {
  if (!Array.isArray(sources)) throw new TypeError('discovery_source_receipts must be an array.');
  const claimedHashes = new Set();
  const billedRows = store.db.prepare(`SELECT attempt_id, ss_mcp_units, ss_web_realtime_tasks, sif_units, exa_calls
    FROM api_request_ledger WHERE status='completed' AND payload_sha256 IN (?, ?)`);
  store.runInTransaction(() => {
    for (const source of sources) {
      if (!nonemptyStr(source?.attempt_id) || !nonemptyStr(source.raw_artifact_path)) {
        throw new TypeError('A discovery source receipt requires an attempt_id and raw_artifact_path.');
      }
      const { payload, body, rawFileSha, canonicalSha } = reader.read(source.raw_artifact_path);
      const existing = store.getAttempt(source.attempt_id);
      if (rawFileSha !== source.payload_sha256 || (existing && (existing.payload_sha256 !== rawFileSha || existing.status !== 'completed'))) {
        throw new Error(`Discovery receipt SHA256 or completed request does not match ${source.attempt_id}.`);
      }
      claimedHashes.add(rawFileSha);
      const page = body?.page ?? body?.data?.page ?? body;
      const terminal = terminalReceiptPage(body);
      let complete = terminal ?? source.pagination_complete;
      if (page?.hasMore === true && complete === true) {
        const request = payload.request ?? body.request ?? source.params;
        const order = request?.order;
        const sort = request?.sort ?? body.sort ?? (order?.field === 'total_units' &&
          (order.desc === true || order.direction === 'desc') ? 'monthly_sales_desc' : null);
        const items = body.items ?? body.data?.items;
        const metric = buildVerifiedComparableDemandMetric({ sort, pages: [{ page, items }] });
        complete = metric.pagination_stopped_at_tail_floor === true;
      }
      if (existing) {
        store.recordObservedPagination(existing, terminal ?? (complete === false ? false : null));
        continue;
      }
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
        observation_cutoff_date: source.observation_cutoff_date, pagination_complete: complete,
        created_at: source.created_at, finished_at: source.finished_at, raw_artifact_path: source.raw_artifact_path,
        payload_sha256: rawFileSha, billing_status: source.billing_status ??
          (Object.keys(units).some(field => source[field] != null || exposed[field] != null) ? 'known' : 'unknown_not_exposed'),
        ...units, reconciliation_note: previous.length ? `Prior receipt entries: ${previous.map(row => row.attempt_id).join(', ')}. Their billed units are already accounted for.` : null,
      });
    }
  });
  return claimedHashes;
}

function ensureRawReceiptsLedgered(store, rawFiles, reader, effectiveAsOf, discoverySourceHashes) {
  const originals = new Map();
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
      receipt = current.has(fp) ? reader.read(fp) : readEvidenceOriginal(resolveReceiptFile(reader.baseDir, fp), fp);
    } catch (error) {
      // Older batches can use the same relative filename under another spec directory.
      if (current.has(fp)) throw error;
      continue;
    }
    const { rawFileSha, canonicalSha } = receipt;
    if (current.has(fp)) originals.set(fp, receipt);
    if (discoverySourceHashes.has(rawFileSha)) continue;
    const { provider, toolName, billingStatus, ssMcpUnits, sifUnits } = inferReceiptProviderAndBilling(fp, receipt);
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
  return originals;
}

function ensureCandidateEvidenceRegistry(candidate, sources) {
  const registry = new Map();
  function register(id, original) {
    if (!nonemptyStr(id)) return;
    const key = id.trim();
    const source = sources.get(key);
    if (source) {
      registry.set(key, { ...original, ...source, id: key });
    } else if (!registry.has(key)) {
      registry.set(key, { id: key, source: original?.source ?? key, observed_at: null });
    }
  }
  for (const item of candidate.evidence ?? []) {
    if (typeof item === 'string') register(item);
    else if (isPlainObject(item)) register(item.id, item);
  }
  function collect(value) {
    if (!value || typeof value !== 'object') return;
    for (const [key, nested] of Object.entries(value)) {
      if (key === 'evidence' && Array.isArray(nested)) {
        for (const id of nested) if (typeof id === 'string') register(id);
      } else if (typeof nested === 'object') collect(nested);
    }
  }
  const { evidence, ...facts } = candidate;
  collect(facts);
  candidate.evidence = [...registry.values()];
}

function unavailableEvidenceReview(candidateId, specSha, executionStatus, reason) {
  return { candidate_id: candidateId, form_spec_sha256: specSha, status: 'unavailable',
    execution_status: executionStatus, validated_envelope: false, reason };
}

/**
 * Assemble a live batch from canonical inputs, persist leads + forms + `expires_at: null` 1688 quotes,
 * run `ingestTrialSpecification` + `applyPeerComparabilityRulings`, execute ONE `scoreBatch`,
 * and write both `report/{result.json, index.html, receipt.json}` AND SQLite `evaluations` + `calibration_tracking`.
 */

function applySavedCardResearch(candidate, entry, {
  store, receiptLedger, profile, specBaseDir, receiptStoreDir, testHooks, deferReview, attachmentShas, review, reviewPacket, proof, evidenceReader,
}) {
  const sources = proof.sources;
  const form = store.getCandidateForm(candidate.id);
  const load = value => typeof value === 'string' ? evidenceReader.readJson(resolve(specBaseDir, value)) : value;
  const packets = load(entry.step5_receipts);
  const { attachments, missing, rubricInputShas } = readCardStep5Receipts({ ...proof.rubricPackets, ...packets }, form, specBaseDir,
    { store, receiptLedger, evidenceReader, sources, publicDesignPatents: candidate.public_design_patents });
  const judgments = candidate.judgments ??= {};
  let solutionFit = null;
  for (const rubric of attachments.rubrics) {
    const { item_id: id, pre_checks, counter_evidence, evidence_refs, status, reason } = rubric.output;
    const marketItem = id === 'supported_opportunity' || id === 'purchase_entry_match';
    if (marketItem && (!proof.main || !proof.peers.selected.size)) continue;
    sources.set(rubric.sha, { source: rubric.task, receipt_sha256: rubric.sha, observed_at: null, verified_on: candidate.card_as_of_date });
    const tier = qualitativeRubricAnchors(profile, id)?.tiers.find(row => row.support_level === rubric.output.support_level);
    const judgment = { anchor: status === 'unknown' ? null : tier?.score ?? null, reason,
      evidence: [...new Set([...evidence_refs, rubric.sha])], counter_evidence, ...(pre_checks && { pre_checks }),
      ...(status === 'unknown' && !marketItem && { sample_check_required: true }) };
    if (id === 'existing_solution_fit') {
      if (judgments[id]?.complete_set_verified) solutionFit = judgment;
    } else judgments[id] = { ...judgment, ...(marketItem && { route: rubric.output.route ?? rubric.route ?? null }) };
  }
  for (const id of ['supported_opportunity', 'purchase_entry_match']) {
    if (!attachments.rubrics.some(row => row.output.item_id === id) || !proof.main || !proof.peers.selected.size) {
      judgments[id] = { anchor: null, reason: '缺少绑定当前规格和实际来源的判断回执。', evidence: [] };
    }
  }
  const evidence = attachments.qualitative_inputs.evidence;
  if (evidence.length) {
    const fbaPeerSellers = new Set((proof.listings ?? []).map(r => r?.sellerId ?? r?.seller_id ?? r?.seller).filter(Boolean));
    const marketSellerCount = fbaPeerSellers.size > 0
      ? fbaPeerSellers.size
      : (Array.isArray(proof.listings) && proof.listings.length > 0 ? proof.listings.length : null);
    const refPriceUsd = candidate.screening?.reference_price_usd?.value ?? null;
    const facts = resolveStage1QualitativeJudgments({
      ...attachments.qualitative_inputs, default_target_variant_asin: candidate.screening?.reference_price_usd?.target_variant_asin,
      spec_verification: candidate.judgments?.existing_solution_fit, existing_solution_fit: solutionFit,
      patent_visual_comparisons: attachments.patent_visual_comparisons,
      public_design_patents: candidate.public_design_patents, patent_view_gaps: packets?.patent_view_gaps,
      market_seller_count: marketSellerCount, reference_price_usd: refPriceUsd,
    });
    candidate.judgments = { ...candidate.judgments, ...facts.judgments };
    if (Array.isArray(facts.objective_tags) && facts.objective_tags.length > 0) {
      candidate.objective_tags = [...new Set([...(candidate.objective_tags ?? []), ...facts.objective_tags])];
      if (facts.objective_tags.includes('寡头高利·二阶段专利预警')) {
        candidate.presentation = {
          ...(candidate.presentation ?? {}),
          risks: [...new Set([...(candidate.presentation?.risks ?? []), '寡头高利·二阶段专利预警'])],
        };
      }
    }
    candidate.patent_visual_comparisons = attachments.patent_visual_comparisons;
    candidate.patent_view_gaps = facts.patent_view_gaps;
    if (facts.awaiting_patent_views) candidate.selection_hold = 'pending_evidence';
    candidate.design_figures_rule_skipped = facts.design_figures_rule_skipped;
    candidate.return_cause_diagnosis = attachments.return_cause_diagnosis;
    candidate.factory_inquiry_1688 = attachments.factory_inquiry_1688;
    for (const digest of evidence) {
      sources.set(digest, { source: digest, receipt_sha256: digest, observed_at: null, verified_on: candidate.card_as_of_date });
    }
  }
  ensureCandidateEvidenceRegistry(candidate, sources);
  if (review && reviewPacket) {
    try {
      if (attachmentShas.length !== (entry.evidence_review_attachment_files ?? []).length) {
        throw new Error('Gate-4 当前证据包中仍有未核实的附图。');
      }
      candidate = applyCardReview(candidate, load(review), load(reviewPacket), attachmentShas,
        { store, receiptStoreDir, testHooks, profile, entry }).candidate;
    } catch (error) {
      if (error.code !== 'STALE_ECONOMICS_REVIEW') {
        error.step_id = 'Gate4';
        throw error;
      }
      candidate.evidence_review = unavailableEvidenceReview(candidate.id, form.spec_sha256, 'stale_economics', error.message);
    }
  } else if (candidate.evidence_review?.validated_envelope &&
      !matchesReviewedEconomics(candidate, candidate.evidence_review.economics_sha256, { store, profile })) {
    candidate.evidence_review = unavailableEvidenceReview(candidate.id, form.spec_sha256, 'stale_economics', '当前成本场景需重新复核。');
  }
  const decision = verifiedPreflight(candidate, profile);
  if (deferReview && proof.main && proof.peers.selected.size && store?.getCardWorkflowReceipts) {
    const staleCandidates = [
      ...attachments.rubrics.filter(r => r.output?.status === 'unknown').map(r => r.task),
      ...(isIncompleteRightsPrescreen(attachments.qualitative_inputs?.rights_prescreen) ? ['rights-prescreen'] : []),
    ];
    if (staleCandidates.length) {
      const expectedShas = expectedRubricInputShas({ entry, form, candidate, profile, specBaseDir, store: receiptLedger, evidenceReader });
      for (const task of staleCandidates) {
        const digest = rubricInputShas.get(task);
        if (digest && !packets?.[task] && !(task.startsWith('review-judge:') && packets?.['card-qualitative-synthesis']) && expectedShas.has(task) &&
            digest !== expectedShas.get(task) && !missing.includes(task)) {
          missing.push(task);
        }
      }
    }
  }
  const calibration = store.getCalibrationTrackingForForm(candidate.id, form.spec_version);
  const ownerCrossing = decision.stop_reason === 'crossing_30pct_interval' && candidate.selection_hold !== 'pending_evidence' &&
    calibration?.owner_decision_source === 'owner_confirmed' && ['keep', 'sample_check'].includes(calibration.owner_decision);
  candidate.step5_research = {
    status: missing.length ? (evidence.length ? 'partial' : 'pending') : 'complete',
    missing_tasks: missing,
    owner_requested: ownerCrossing,
  };
  if (ownerCrossing) candidate.selection_hold = 'crossing_30pct_interval';
  if (!deferReview && decision.eligible_for_paid_openai && (missing.length || !candidate.evidence_review?.validated_envelope)) {
    candidate.selection_hold = 'pending_evidence';
  }
  paidPreflight.set(candidate, decision);
  return candidate;
}

export function prepareLiveBatch({
  store,
  dbPath = null,
  receiptLedger = store,
  readGate4FeeAmendments = null,
  spec,
  specBaseDir = process.cwd(),
  evidenceReader = new CanonicalEvidenceReader(specBaseDir),
  profile,
  batchId = null,
  asOfDate = null,
  enrichBatchFn = null, receiptStoreDir = null, testHooks = {}, deferReview = false,
} = {}) {
  assertPlainObject(spec, 'live-batch spec');
  assertNoRawPii(spec, 'live-batch spec');
  if (containsSecretToken(spec)) {
    throw new TypeError('live-batch spec contains a secret/credential token.');
  }

  const fallbackNow = store?._now ? store._now() : new Date().toISOString();
  const effectiveAsOf = nonemptyStr(asOfDate)
    ? asOfDate.trim()
    : (nonemptyStr(spec.as_of_date) ? spec.as_of_date.trim() : (toUsSiteCalendarDate(fallbackNow) ?? fallbackNow.slice(0, 10)));
  const effectiveBatchId = nonemptyStr(batchId) ? batchId.trim() : (nonemptyStr(spec.batch_id) ? spec.batch_id.trim() : `live-batch-${effectiveAsOf}`);
  const rawEntries = Array.isArray(spec.candidates) ? spec.candidates : [];
  if (rawEntries.length === 0) {
    throw new TypeError('live-batch spec requires a nonempty candidates array.');
  }
  const observationWindow = selectionObservationWindow({
    startedAt: spec.batch_started_at,
    completedAt: spec.batch_completed_at,
    now: store._now(),
    allowCrossDayAdvance: (spec.batch_started_at != null && spec.batch_completed_at == null) || spec.allow_cross_day_advance === true,
  });
  const cardDays = rawEntries.map(entry => observationWindow.cardAsOfDate(entry, effectiveAsOf));
  const discoverySourceHashes = bindDiscoverySourceReceipts(store, spec.discovery_source_receipts ?? [], specBaseDir, evidenceReader);

  // Step 1: Upsert forms, leads, and normalized 1688 quotes (`expires_at: null`, complete-kit verified) in SQLite
  const cardFiles = rawEntries.map(entry => [...new Set([
    ...(entry.raw_receipt_files?.length ? entry.raw_receipt_files : rawEntries.length === 1 ? spec.raw_receipt_files ?? [] : []),
    ...(entry.demand_pages?.page_files ?? []), ...(entry.q31_page_file ? [entry.q31_page_file] : []),
    ...(entry.q31_page_files ?? []), ...(entry.q31_companion_files ?? []),
  ].filter(nonemptyStr))]);
  const mergedRawReceiptFiles = [...new Set([...(spec.raw_receipt_files ?? []), ...cardFiles.flat()])];
  const originalsByFile = ensureRawReceiptsLedgered(store, mergedRawReceiptFiles, evidenceReader, effectiveAsOf, discoverySourceHashes);

  const cpcBoundsByCandId = new Map();
  const selectionById = new Map();
  const reviewFilesByCandidateId = new Map();

  const ingestEntries = rawEntries.map((rawEntry, idx) => {
    const entry = structuredClone(rawEntry);
    const cand = isPlainObject(entry.candidate) ? entry.candidate : entry;
    const candId = String(cand.id ?? entry.form?.form_id ?? `cand-${idx + 1}`).trim();
    cand.id = candId;

    for (const key of ['return_cause_diagnosis', 'factory_inquiry_1688', 'patent_visual_comparisons', 'evidence_review']) {
      delete cand[key]; delete entry[key];
    }
    delete entry.return_cause_diagnosis_file;
    delete entry.factory_inquiry_1688_file;
    delete entry.patent_visual_comparison_files;
    delete entry.evidence_review_file;
    delete entry.qualitative_inputs;
    delete entry.monthly_archive_market_raw;
    delete entry.peer_comparability_rulings;
    delete cand.selection_checks;
    delete cand.selection_hold;
    delete cand.public_design_patents;
    const cardDay = cardDays[idx];
    cand.card_as_of_date = cardDay;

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
    const payloads = cardFiles[idx].map(file => originalsByFile.get(file));
    const registered = new Set(payloads.map(record => record.canonicalSha));
    for (const { body, bodySha } of payloads) if (body != null) registered.add(bodySha);
    if (entry.sp_api_calibration_inputs) {
      for (const key of ['catalogItemRaw', 'feesEstimateRaw', 'restrictionsRaw']) {
        const observation = entry.sp_api_calibration_inputs[key];
        if (observation && !registered.has(sha256Hex(canonicalJson(observation)))) delete entry.sp_api_calibration_inputs[key];
      }
    }
    const proof = readSelectionEvidence(entry, savedForm, specBaseDir, cardDay, registered, receiptLedger, {
      payloads, evidenceReader, observationWindow: spec.batch_started_at ? observationWindow : null,
    });
    if (readGate4FeeAmendments) proof.feeAmendments = readGate4FeeAmendments(savedForm);
    if (proof.public_design_patents.length) cand.public_design_patents = proof.public_design_patents;
    const sources = new Map();
    for (const { source_id, payload, body, canonicalSha, rawFileSha } of payloads) {
      const capture = payload.observed_at ?? body?.observed_at ?? null;
      const evidence = { source: source_id, receipt_sha256: canonicalSha, verified_on: cardDay,
        observed_at: observationWindow.containsObservation(capture, cardDay) ? capture : null };
      for (const key of [source_id, canonicalSha, rawFileSha]) sources.set(key, evidence);
    }
    if (proof.main) {
      const digest = proof.main.receipt_sha256;
      const mainEvidence = { source: 'main-purchase-entry', receipt_sha256: digest, observed_at: null, verified_on: cardDay };
      for (const key of [digest, ...(proof.main.result.evidence_refs ?? [])]) {
        if (!sources.has(key)) sources.set(key, mainEvidence);
      }
    }
    proof.sources = sources;
    assertNoVisuallyExcludedScenarios(cand, entry, proof.peers.excluded);
    selectionById.set(candId, proof);
    entry.raw_receipt_files = cardFiles[idx];
    if (entry.evidence_review_attachment_files !== undefined) {
      const files = readAssemblyReviewImages(entry.evidence_review_attachment_files, specBaseDir);
      if (files) reviewFilesByCandidateId.set(candId, files);
      else cand.evidence_review = unavailableEvidenceReview(candId, savedForm.spec_sha256, 'stale_packet_mismatch', '本卡独立审核所需的原始图片缺失或无效。');
      delete entry.evidence_review_attachment_files;
    }

    for (const leadSpec of entry.leads ?? []) {
      if (!leadSpec || typeof leadSpec !== 'object') continue;
      if ((leadSpec.source_channel ?? leadSpec.channel_id) === 'flagship_companion_accessories') {
        const attempt = leadSpec.source_attempt_id ? store.getAttempt(leadSpec.source_attempt_id) : null;
        const original = attempt?.status === 'completed' && attempt.raw_artifact_path
          ? evidenceReader.read(attempt.raw_artifact_path) : null;
        if (!original || ![original.rawFileSha, original.canonicalSha].includes(attempt.payload_sha256) ||
            !containsCompanionQuery(original.payload, leadSpec.query_or_url ?? leadSpec.phrase_or_title)) {
          throw new TypeError('Flagship companion discovery requires a matching original query-table entry.');
        }
      }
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
          observed_at: leadSpec.observed_at ?? entry.observed_at ?? cardDay,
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
    const normalizedQuotes = rawQuotes
      .filter(q => observationWindow.containsObservation(q.observed_at, cardDay))
      .map(q => normalizeCanonical1688QuoteInput({
        ...q,
        form_id: savedForm.form_id,
        expected_components: parsedSavedComp,
      }, { baseDir: specBaseDir, form: savedForm, receiptLedger, evidenceReader, physicalSpec: entry.physical_spec ?? entry.form?.physical_spec }));
    if (normalizedQuotes.length > 0) {
      store.recordSourcingQuotesBatch1688(normalizedQuotes.map(q => ({ ...q, spec_version: savedForm.spec_version })), { reconcile: true });
    }

    const quotesForSpec = store.getQuotesForForm(savedForm.form_id).filter(q =>
      q.spec_version === savedForm.spec_version && observationWindow.containsObservation(q.observed_at, cardDay) &&
      (!q.expires_at || observationWindow.observationDay(q.expires_at) >= cardDay)).map(q => {
      const live = normalizedQuotes.find(row => row.quote_id === q.quote_id);
      const quote = { ...q, vision_inspection: live?.vision_inspection ?? q.vision_inspection };
      if (quote.quote_status !== 'verified') return quote;
      const image = live || readSelectionImage(q.redacted_screenshot_path, specBaseDir, q.redacted_webp_sha256);
      return image && verifiedSelectionQuote(quote) ? quote : { ...quote, quote_status: 'pending', actual_complete_sets: 0 };
    });
    const verifiedQuotes = quotesForSpec.filter(verifiedSelectionQuote);
    proof.verifiedQuoteIds = new Set(verifiedQuotes.map(row => row.quote_id));
    for (const quote of verifiedQuotes) {
      sources.set(quote.vision_receipt_sha256, { source: quote.quote_id, observed_at: quote.observed_at,
        verified_on: cardDay, receipt_sha256: quote.vision_receipt_sha256 });
    }
    proof.pricing = deriveSelectionPricing(proof.listings, payloads, cardDay, proof.keepaHistory, proof.marketObservationResult);
    deriveSelectionReference(cand, proof, proof.target_child_asin);
    proof.categoryReturn = categoryReturnForLeaf(proof.leafPath, payloads);
    proof.observedReturn = proof.categoryReturn?.value ?? null;
    bindMarketFacts(cand, proof, payloads, { form: savedForm, baseDir: specBaseDir, rawReceiptDirs: entry.raw_receipt_dirs });
    delete cand.newcomer_cohort;
    if (cand.metrics) delete cand.metrics.low_return_preference;
    const declaredSeasonality = entry.product_seasonality ?? cand.product_seasonality ?? cand.seasonality;
    const seasonal = declaredSeasonality === 'seasonal' || cand.is_seasonal === true ||
      (declaredSeasonality !== 'evergreen' && !cand.is_evergreen && !entry.is_evergreen &&
        !entry.evergreen_2027 && Boolean(entry.paired_seasonal));
    delete entry.evergreen_2027;
    delete entry.paired_seasonal;
    const scenarios = observedScenarioRecipes(proof, quotesForSpec, cand)
      .flatMap(recipe => selectionScenarioInputs(recipe, cand, proof, quotesForSpec))
      .map(inp => {
        const built = buildCanonicalEvergreenScenario2027(inp, { deferCalculation: true });
        if (inp.wood_or_magnet_status === 'unknown') {
          proof.woodSurcharges ??= new Map();
          proof.woodSurcharges.set(built.id, computeSteadyStateVolumetricHeadhaul2027({ ...inp, is_wood_or_magnetic: true }));
        }
        return inp.is_fee_cliff_breakpoint === true
          ? { ...built, is_fee_cliff_breakpoint: true }
          : built;
      });
    if (proof.wood_or_magnet_status) cand.wood_or_magnet_status = proof.wood_or_magnet_status;
    delete cand.economics;
    if (scenarios.length) {
      const pkg = scenarios[0].cost_ledger.pkg;
      cand.product_seasonality = seasonal ? 'seasonal' : 'evergreen';
      entry[seasonal ? 'paired_seasonal' : 'evergreen_2027'] = {
        saleable_unit: scenarios[0].saleable_unit,
        cubic_feet_per_unit: Number(((pkg.length_in * pkg.width_in * pkg.height_in) / 1728).toFixed(6)),
        size_tier: classifySizeTier2027(pkg).size_tier,
        off_peak_scenarios: scenarios,
      };
    }
    delete entry.scenario_builders;
    const excludedPeers = proof.peers.excluded;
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

    if (proof.main) {
      const bounds = normalizeExactCpcEntries(entry.exact_cpc_entries) ?? [];
      const sourced = bounds.filter(point => proof.bids.entries.some(bid => {
        const observed = bid[point.source === 'sif' ? 'sif' : 'sellersprite'];
        return bid.query === point.query && point.exact_bid_usd === observed?.value &&
          point.raw_bid_range_usd[0] === observed.low && point.raw_bid_range_usd[1] === observed.high;
      }));
      if (sourced.length) cpcBoundsByCandId.set(candId, sourced);
    }

    const searchPacket = entry.sourcing_search_receipt;
    if (searchPacket?.receipt_sha256) {
      const original = searchPacket.receipt_file ? evidenceReader.read(searchPacket.receipt_file) : null;
      const search = original ? original.payload : searchPacket.receipt;
      const digest = original?.rawFileSha ?? sha256Hex(canonicalJson(search));
      if (digest !== searchPacket.receipt_sha256) throw new Error('1688 搜索原件哈希不符。');
      if (search.form_id !== savedForm.form_id || search.spec_version !== savedForm.spec_version ||
          search.spec_sha256 !== savedForm.spec_sha256 || !observationWindow.containsObservation(search.observed_at,cardDay)) {
        throw new Error('1688 搜索原件与当前实查规格或时段不符。');
      }
      cand.sourcing_search_action = next1688SearchAction(search, { ...search, receipt_sha256: searchPacket.receipt_sha256 });
      if (cand.sourcing_search_action === 'private_mold_reserved' && !quotesForSpec.some(quote => quote.quote_status === 'verified')) {
        cand.sourcing_disposition = 'private_mold_reserved';
        sources.set(searchPacket.receipt_sha256, { source: '1688-open-mold-search', receipt_sha256: searchPacket.receipt_sha256,
          observed_at: search.observed_at, verified_on: cardDay });
      }
    }
    const finalCand = nonemptyStr(cand.form) ? cand : { ...cand, form: savedForm.buyer_task ?? savedForm.label };
    setFactoryChecks(finalCand, entry, savedForm, quotesForSpec, specBaseDir);
    attachSelectionPresentation(finalCand, { entry, form: savedForm, quotes: quotesForSpec, baseDir: specBaseDir });
    ensureCandidateEvidenceRegistry(finalCand, sources);

    return {
      ...entry,
      candidate: finalCand,
    };
  });

  // Step 2: Union top-level & per-candidate raw_receipt_files, ensure ledgered in SQLite, then run ingestTrialSpecification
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
      selectionStore: store,
      receiptLedger,
      selectionById,
      evidenceReader,
      score: false,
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
    ensureCandidateEvidenceRegistry(cObj, selectionById.get(cId).sources);
    ingested.batch.candidates[i] = cObj;
  }

  // Step 4: Bind SQLite discovery provenance & optional store enrichment, then run ONE single scoreBatch!
  const boundBatch = attachStoreDiscoveryProvenance(ingested.batch, store);
  const attachmentShasByCandidateId = new Map([...reviewFilesByCandidateId].map(([id, files]) => [id, files.map(file => file.sha256)]));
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

  const originals = new Map(rawEntries.map(entry => [entry.candidate?.id ?? entry.form?.form_id ?? entry.id, entry]));
  for (const candidate of boundBatch.candidates) {
    settleCardEconomics(candidate, profile, selectionById.get(candidate.id)?.woodSurcharges);
  }
  const baseCards = new Map(boundBatch.candidates.map((candidate, index) => [candidate.id, { candidate, index }]));
  function refreshResearch(entry, defer = deferReview) {
    const id = entry.candidate?.id ?? entry.form?.form_id ?? entry.id;
    const { candidate, index } = baseCards.get(id);
    const proof = selectionById.get(id);
    const current = structuredClone({ ...candidate, economics: undefined });
    current.economics = candidate.economics;
    if (entry.evidence_review_attachment_files !== undefined &&
        (entry !== originals.get(id) || entry.gate4_receipt || spec.reviews?.[id])) {
      const files = readAssemblyReviewImages(entry.evidence_review_attachment_files, specBaseDir) ?? [];
      reviewFilesByCandidateId.set(id, files);
      attachmentShasByCandidateId.set(id, files.map(file => file.sha256));
    }
    const adjudicated = applySavedCardResearch(current, entry, {
      store, receiptLedger, profile, specBaseDir, evidenceReader, receiptStoreDir, testHooks, deferReview: defer,
      proof: { ...proof, sources: new Map(proof.sources) }, attachmentShas: attachmentShasByCandidateId.get(id) ?? [],
      review: entry.gate4_receipt ?? spec.reviews?.[id],
      reviewPacket: entry.evidence_review_packet ?? spec.review_packets?.[id] ?? entry.evidence_review_packet_file,
    });
    adjudicated.evidence_review ??= unavailableEvidenceReview(id, adjudicated.spec_sha256, 'not_submitted', '未提供本卡独立审核回执。');
    boundBatch.candidates[index] = adjudicated;
    return adjudicated;
  }
  for (const id of baseCards.keys()) refreshResearch(originals.get(id));
  return {
    boundBatch, storedNotesByFormId, storedPackagingShortlist, attachmentShasByCandidateId, reviewFilesByCandidateId, selectionById,
    effectiveBatchId, effectiveAsOf, evidenceReader, refreshResearch, verifiedRawAsinCount: ingested.verified_raw_asin_count,
  };
}

function recordSelectionLifecycle(store, form, candidate, score, period, margins) {
  const needsFactory = (period ?? score).screening?.conditions?.some(c => c.second_factory_quote_needed);
  const rescue = score.effective_disposition === 'packaging_redesign_shortlist' && score.packaging_redesign_shortlist;
  if ((needsFactory || rescue) && !['excluded', 'deferred'].includes(score.queue)) {
    const prior = JSON.parse(form.gate1b_result_json ?? 'null');
    store.updateFormLifecycle(form.form_id, 'gate1b_pending', {
      gate1b_result: {
        ...(prior?.spec_sha256 === form.spec_sha256 ? prior : {}),
        status: 'gate1b_pending',
        disposition: rescue ? 'packaging_redesign_shortlist' : 'pending_evidence',
        spec_version: form.spec_version,
        spec_sha256: form.spec_sha256,
        checked_factory_quotes_count: candidate.selection_checks.checked_factories,
        second_factory_quote_needed: !rescue,
        margin_interval_verdict: margins?.[1] < BUSINESS_THRESHOLDS.pre_ad_margin_floor ? 'all_below_30pct' : 'crosses_30pct',
        margin_range: margins,
        reason: rescue ? '已核报价的原包装毛利低于 30%，单边压盒跨档可达标。' : '继续查同规格的独立整套源头厂。',
      },
      packaging_redesign_shortlist: rescue || null,
    });
    return;
  }
  store.updateFormLifecycle(form.form_id, ['excluded', 'deferred'].includes(score.queue) ? score.queue : 'evaluated');
}

export async function publishPreparedLiveBatch({
  store, profile, prepared, reportDir = null, batchOutPath = null, selectionLedger = null,
}) {
  const {
    boundBatch, storedNotesByFormId, storedPackagingShortlist,
    effectiveBatchId, effectiveAsOf, verifiedRawAsinCount,
  } = prepared;
  const scoredResult = scoreBatch(boundBatch, profile);
  const inputByCandId = attachAssemblyLedger(scoredResult, {
    store, batch: boundBatch, batchId: effectiveBatchId, selectionLedger, storedPackagingShortlist, storedNotesByFormId,
  });
  Object.assign(boundBatch, { batch_id: effectiveBatchId, selection_ledger: scoredResult.selection_ledger });

  const { renderReport } = await import('./report.mjs');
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
      for (const period of scoredEvaluationPeriods(sc, fId)) {
        store.recordEvaluation({
          form_id: fId,
          ...period,
          profile_revision: profile.revision ?? 59,
          evidence_bundle_sha256: bundleHash,
          qualification: sc.qualification,
          result_sha256: perCandSha,
          html_sha256: htmlSha,
          receipt: {
            profile_revision: profile.revision ?? 59,
            ...evaluationSpecification(formRow, sc),
            target_leaf_node: inputCand.selection_checks?.target_leaf_node ?? null,
            patent_view_gaps: inputCand.patent_view_gaps ?? [],
            card_as_of_date: inputCand.card_as_of_date,
            adjudicated_card_sha256: sha256Hex(canonicalJson(inputCand)),
            batch_result_sha256: resultSha,
            batch_html_sha256: htmlSha,
            summary: scoredResult.summary,
            fee_table_version: feeSnap?.metadata?.version ?? null,
          },
          evidence_review: inputCand.evidence_review ?? null,
          source_attempt_ids: [],
        });
      }

      const calSourcePeriod = Array.isArray(sc.operating_periods) && sc.operating_periods.length > 0
        ? (sc.operating_periods.find(p => p.id === (sc.qualification?.primary_period_id ?? sc.qualification?.display_period_id)) ?? sc.operating_periods[0] ?? null)
        : null;
      const calSystemVerdict = sc.effective_disposition ?? sc.qualification?.mode ?? sc.queue ?? 'pending_evidence';
      const calCore85 = sc.core_85_range ?? calSourcePeriod?.core_85_range ?? null;
      const calSupportedRange = sc.supported_range ?? calSourcePeriod?.supported_range ?? null;
      const calPreAdMargin = sc.diagnostics?.economics?.margin_range ?? calSourcePeriod?.diagnostics?.economics?.margin_range ?? null;

      recordSelectionLifecycle(store, formRow, inputCand, sc, calSourcePeriod, calPreAdMargin);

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
    const privateBatch = privateBatchWithReviewFiles(boundBatch, prepared.reviewFilesByCandidateId, batchOutPath);
    await writeAtomicFile(batchOutPath, Buffer.from(`${JSON.stringify(privateBatch, null, 2)}\n`, 'utf8'));
  }
  let receiptSha = null;
  let presentationSpecs = [];
  if (reportDir) {
    const absRep = resolve(reportDir);
    await writeAtomicFile(join(absRep, 'result.json'), resultBytes);
    await writeAtomicFile(join(absRep, 'index.html'), htmlBytes);
    presentationSpecs = qualifyingPresentationSpecs(store, boundBatch.candidates, scoredResult);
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
      presentation_specs: presentationSpecs,
      summary: scoredResult.summary,
    };
    const receiptBytes = serializeRedactedResultBytes(receiptObj);
    receiptSha = sha256Hex(receiptBytes);
    await writeAtomicFile(join(absRep, 'receipt.json'), receiptBytes);
  }

  return {
    batch_id: effectiveBatchId,
    as_of_date: effectiveAsOf,
    batch: boundBatch,
    scored: scoredResult,
    result_sha256: resultSha,
    html_sha256: htmlSha,
    receipt_json_sha256: receiptSha,
    presentation_specs: presentationSpecs,
    verified_raw_asin_count: verifiedRawAsinCount,
  };
}

export async function assembleAndCommitLiveBatch(options) {
  if (!options.singleProduct || (!options.ownerRescanGate4 && !options.openaiHooks && !options.providers?.step5 && !options.providers?.workflowTask && !options.providers?.review)) {
    return publishPreparedLiveBatch({ ...options, prepared: prepareLiveBatch(options) });
  }
  const evidenceReader = new CanonicalEvidenceReader(options.specBaseDir);
  let entry = options.spec.candidates[0];
  const prepared = prepareLiveBatch({ ...options, evidenceReader, deferReview: true });
  const reassess = () => {
    const candidate = prepared.refreshResearch(entry, true);
    return { candidate, score: scoreCandidate(candidate, options.profile) };
  };
  let candidate = prepared.boundBatch.candidates[0];
  let score = scoreCandidate(candidate, options.profile);
  const form = options.store.getCandidateForm(candidate.id);
  const eligible = paidPreflight.get(candidate)?.eligible_for_paid_openai === true;
  const claim = activeSelectionClaim(options.store, form);
  const batchId = claim?.claim_batch_id ?? options.dispatchBatchId;
  const journal = { batchId, beforeDispatch: () => assertBatchDispatchOpen(options.store, batchId) };
  const openaiHooks = candidate.step5_research.owner_requested && options.ownerRescanGate4
    ? { ...options.openaiHooks, gate4: options.openaiHooks?.gate4 ?? options.ownerRescanGate4 } : options.openaiHooks;
  const executors = createSelectionExecutors({ ...options, openaiHooks, journal, providers: options.providers ?? {}, serviceTier: options.serviceTier ?? 'default' });
  if ((candidate.step5_research.owner_requested || (options.rescan && eligible)) && candidate.step5_research.missing_tasks.length) {
    if (executors.executeTasks || options.providers?.step5 || options.openaiHooks?.factory_inquiry_1688?.enabled) journal.beforeDispatch();
    const packets = await dispatchMissingCardStep5({ form, candidate, score, entry, claim,
      step5: options.providers?.step5, inquiryHook: options.openaiHooks?.factory_inquiry_1688,
      executeTasks: executors.executeTasks && (args => executors.executeTasks({ ...args, claim, evidenceReader, specBaseDir: options.specBaseDir, reassess })) });
    if (packets) entry = { ...entry, step5_receipts: { ...entry.step5_receipts, ...packets } };
    ({ candidate, score } = reassess());
  }
  const reviewCard = options.providers?.review ?? executors.reviewCard;
  const ownerCrossing = candidate.step5_research.owner_requested && score.effective_disposition === 'crossing_30pct_interval';
  const requiresReview = ownerCrossing || (eligible && !candidate.selection_hold && score.qualification.counts_toward_target);
  if (options.rescan && requiresReview && reviewCard && !candidate.evidence_review?.validated_envelope &&
      !candidate.step5_research.missing_tasks.length) {
    journal.beforeDispatch();
    const review = await reviewCard({ form, candidate, score, claim, batchId, evidenceReader, entry: candidate.evidence_review?.execution_status === 'stale_economics'
      ? { ...entry, evidence_review_packet: null, evidence_review_packet_file: null } : entry, specBaseDir: options.specBaseDir });
    entry = { ...entry, gate4_receipt: review.envelope, evidence_review_packet: review.packet,
      evidence_review_attachment_files: review.attachmentFiles?.map(attachment => attachment.file) ?? entry.evidence_review_attachment_files };
  }
  prepared.refreshResearch(entry, false);
  return publishPreparedLiveBatch({ ...options, prepared });
}
