import { buildVerifiedComparableDemandMetric } from './comparable-demand.mjs';
export { buildVerifiedComparableDemandMetric };
/**
 * Bind raw receipts and factory quotes to their candidate specifications before scoring.
 * Incomplete kits keep zero verified sets. Their photos remain available for inspection.
 * A single scoreBatch result feeds SQLite evaluations, calibration tracking and the report.
 */
import { existsSync } from 'node:fs';
import { mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { CanonicalEvidenceReader, completedReceiptLookup, readEvidenceOriginal, googleTrendsCheck, marketTrendQueries } from './canonical-evidence-reader.mjs';
import { inspectMcpReceiptBilling, resolveReceiptFile, terminalReceiptPage } from './adapters/index.mjs';
import { assertNoRawPii, isShenzhenDestination, containsSecretToken, invalid1688ReadbackField, serializeRedactedResultBytes } from './contracts.mjs';
import { loadJsonRelative, unwrapCliTaskPayload } from './adapters/task-receipt.mjs';
import { verifySavedCodexReceipt } from './receipt-verifier.mjs';
import { attachStoreDiscoveryProvenance, containsCompanionQuery } from './discovery.mjs';
import { evaluationSpecification, qualifyingPresentationSpecs, scoredEvaluationPeriods, targetListing } from './candidate-specification.mjs';
import { batchFxSnapshot, selectionObservationWindow, toUsSiteCalendarDate } from './observations.mjs';
import { buildEvergreenPriceRange2027, computeSteadyStateVolumetricHeadhaul2027 } from './evergreen-scenario.mjs';
export { buildCanonicalEvergreenScenario2027, computeSteadyStateVolumetricHeadhaul2027, normalizePackageImperialAndMetric } from './evergreen-scenario.mjs';
import { accessoryCompletion, classifySizeTier2027, computeOrderPlan, evaluateSingleFactoryCompleteKit, getFba2027RateTableSnapshot, normalizeExpectedComponentsList, saleableSetCoverageIssues, usesBareGoodsScreening } from './fba-calculator.mjs';
import { deriveSelectionPricing, ingestTrialSpecification, resolveStage1QualitativeJudgments } from './raw-ingest.mjs';
import { assertNoVisuallyExcludedScenarios, bindMarketFacts, observedPriceOffers, deriveSelectionReference,
  readSelectionEvidence, readSelectionWorkflowLine, selectionUnitInputs, selectionQuoteSet } from './selection-evidence.mjs';
import { acceptedKitVision, advisoryDomesticFreight, factorySearchState, kitVisionConflict, ownerConfirmedSamplePackage, quotedComponents, selectedSkuConflict, completionDisclosure } from './sourcing-factories.mjs';
import { readOfferRankReceipt } from './adapters/task-receipt.mjs';
import { qualitativeRubricAnchors, applyCardReview, createSelectionExecutors, dispatchMissingCardStep5, expectedRubricInputShas, isIncompleteRightsPrescreen, readCardStep5Receipts, staleRubric } from './selection-review.mjs';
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

/**
 * Normalize a 1688 quote input, enforcing:
 *  - `expires_at: null` unless `supplier_stated_expiry === true` (M6 #10);
 *  - Single-factory complete-kit check against `vision_inspection` (`VisionInspector1688`):
 *    unverified accessories or `mismatch` cannot be persisted as a verified 100-set complete kit (M6 #1).
 */
export function normalizeCanonical1688QuoteInput(rawQuote, { baseDir = process.cwd(), form, receiptLedger, evidenceReader } = {}) {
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
  const reconciledLines = setPriceReadback && !observedSingle && agreesWithSetCheckout(suppliedLines, attributes)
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
  // Older checkouts round the SKU subtotal to cents. Preserve the four-place basis.
  const listGoodsTotal = exactTotal ? roundBigRat(exactTotal.n, exactTotal.d, 4) : rawQuote.goods_cny_total ?? null;
  const roundedGoodsTotal = exactTotal ? roundBigRat(exactTotal.n, exactTotal.d, 2) : listGoodsTotal;
  const matchesSubtotal = total => total === listGoodsTotal || total === roundedGoodsTotal;
  const signedCheckoutTotal = finite(attributes.regular_goods_cny_total) && attributes.regular_goods_cny_total >= 0
    ? attributes.regular_goods_cny_total : null;
  const priceBound = signedLines || setPriceReadback
    ? validLines : finite(attributes.unit_price_cny) && Number.isSafeInteger(attributes.order_units_sets);
  const quantityAgrees = [rawQuote.actual_sets, rawQuote.order_units].every(qty => qty == null || qty === orderUnits);
  const rowsAgree = !suppliedLines || (signedLines ? canonicalJson(signedLines) === canonicalJson(suppliedLines) :
    Boolean(setReadbackLine || reconciledLines) || observedSingle);
  const amountAgrees = priceBound && rowsAgree && quantityAgrees && (listGoodsTotal > 0 || signedCheckoutTotal !== null) &&
    (rawQuote.goods_cny_total == null || rawQuote.goods_cny_total === signedCheckoutTotal || matchesSubtotal(rawQuote.goods_cny_total)) &&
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
  const sampleConfirmation = vis?.sample_check_items ?? [];
  const expected = normalizeExpectedComponentsList(rawQuote.expected_components, attributes.saleable_set_composition);
  const inspected = { ...attributes, vision_inspection: vis };
  const completion = accessoryCompletion(inspected);
  const kitVerified = acceptedKitVision(inspected) &&
    evaluateSingleFactoryCompleteKit({ ...rawQuote, expected_components: quotedComponents(expected, completion),
      sku_lines: observedLines, quote: attributes }).is_single_factory_complete_kit &&
    (rawQuote.accessories_verified_complete !== false || Boolean(completion));
  const rawGoodsPromo = attributes.goods_first_order_promotion ?? vis?.goods_first_order_promotion ?? rawQuote.goods_first_order_promotion;
  const promoUnverified = rawGoodsPromo === 'unknown';
  const uiReadback = rawQuote.settlement_observation?.ui_readback ?? rawQuote.ui_readback;
  let quoteStatus = rawQuote.quote_status ?? 'verified';
  const confirmedPendingKit = quoteStatus === 'pending' && kitVerified && validLines &&
    observedLines.every(row => row.regular_goods_promo_false === true) &&
    (rawGoodsPromo === false || uiReadback?.goods_first_order_promotion === false);
  if (confirmedPendingKit) quoteStatus = 'verified';
  if (kitVisionConflict(vis) || selectedSkuConflict(attributes, vis) || selectedSkuConflict(rawQuote, vis, attributes) ||
      quoteStatus === 'rejected_spec') quoteStatus = 'rejected_spec';
  else if (!sameImage || !kitVerified || !amountAgrees || promoUnverified || !shenzhenOk ||
      rawGoodsPromo === true || rawQuote.goods_first_order_promotion === true || uiReadback?.goods_first_order_promotion === true ||
      uiReadback?.quantity_field_blurred === false ||
      !Number.isSafeInteger(orderUnits) || orderUnits < BUSINESS_THRESHOLDS.min_order_units || invalid1688ReadbackField(uiReadback)) quoteStatus = 'pending';

  const single = expected?.length === 1 ? expected[0] : null;
  const singleExpectedCompId = single?.qty_per_saleable_set === 1 && nonemptyStr(single.component_id) ? single.component_id.trim() : null;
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

  const structured = rawQuote.settlement_observation || (isPlainObject(uiReadback) &&
    ['quantity_field_blurred', 'regular_goods_cny_total', 'applied_sku_quantities'].some(key => uiReadback[key] !== undefined));
  const verifiedKit = quoteStatus === 'verified' || quoteStatus === 'superseded_uncompetitive';
  const differsFromList = signedCheckoutTotal !== null && !matchesSubtotal(signedCheckoutTotal);
  let settlementReadbackIssue = signedCheckoutTotal === null ? null : 'regular_goods_cny_total';
  if (structured && verifiedKit) {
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
    } else if (signedCheckoutTotal !== null && signedCheckoutTotal === uiReadback.regular_goods_cny_total) {
      // Only a signed, non-promotional mixed checkout can change the SKU subtotal.
      if (!differsFromList || (signedLines?.length >= 2 && attributes.goods_first_order_promotion === false)) {
        settlementReadbackIssue = null;
      }
    }
  }
  if (verifiedKit && settlementReadbackIssue) quoteStatus = 'pending';
  const verifiedCheckoutTotal = differsFromList && !settlementReadbackIssue ? signedCheckoutTotal : null;
  const actualCompleteSets = verifiedKit && !settlementReadbackIssue
    ? Math.min(orderUnits, confirmedPendingKit ? orderUnits : rawQuote.actual_complete_sets ?? orderUnits) : 0;
  const samplePackage = ownerConfirmedSamplePackage(rawQuote);
  const roles = [rawQuote.supplier_role_signal, vis?.supplier_role_signal].filter(nonemptyStr);
  const supplierRole = roles.find(role => role !== 'source_factory') ?? roles[0];
  const explicitLanded = !usesBareGoodsScreening(rawQuote);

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
    ...(typeof rawQuote.supersede_same_spec === 'boolean' ? { supersede_same_spec: rawQuote.supersede_same_spec } : {}),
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
    ...(supplierRole ? { supplier_role_signal: supplierRole } : {}),
    ...(vis?.cloned_from_prior_cluster_id ? { cloned_from_prior_cluster_id: vis.cloned_from_prior_cluster_id } : {}),
    supplier_name: nonemptyStr(rawQuote.supplier_name) ? rawQuote.supplier_name.trim() : '1688 供应商',
    pricing_basis: explicitLanded ? 'landed_domestic_explicit' : 'bare_goods_1688',
    bare_goods_screening: !explicitLanded,
    require_ui_readback: true,
    ui_readback: isPlainObject(uiReadback) ? uiReadback : null,
    ...(settlementReadbackIssue ? { settlement_readback_issue: settlementReadbackIssue } : {}),
    sensitive_freebie_flags: resolvedFreebieFlags,
    ...(actualCompleteSets && expected?.length && expected === attributes.saleable_set_composition ? { inspected_components: expected } : {}),
    ...(actualCompleteSets && sampleConfirmation.length ? { sample_confirmation: sampleConfirmation } : {}),
    ...(vis ? { vision_inspection: vis, vision_receipt_sha256: inspection.receipt_sha256 } : {}),
    pkg: samplePackage,
    ...(samplePackage ? { package_confirmation_source: 'owner_confirmed' } : {}),
    fx_cny_per_usd: rawQuote.fx_cny_per_usd,
    pack_multiple: rawQuote.pack_multiple ?? 1,
    moq_sets: rawQuote.moq_sets ?? orderUnits,
    actual_sets: orderUnits,
    actual_complete_sets: actualCompleteSets,
    ...(completion ? { accessory_completion: completion } :
      { complete_set_verified: quoteStatus === 'verified' && actualCompleteSets >= BUSINESS_THRESHOLDS.min_order_units }),
    goods_cny_total: verifiedCheckoutTotal ?? listGoodsTotal,
    ...(verifiedCheckoutTotal !== null ? { regular_goods_cny_total: verifiedCheckoutTotal } : {}),
    domestic_freight_cny_total: finite(rawQuote.domestic_freight_cny_total) ? rawQuote.domestic_freight_cny_total : null,
    domestic_freight_advisory_cny_total: advisoryDomesticFreight(rawQuote),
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

function setFactoryChecks(candidate, entry, form, { visible: quotes, active }, baseDir, proof) {
  const passed = active.length > 0;
  const inspected = quotes.filter(quote => quote.vision_receipt_sha256 && quote.vision_inspection);
  const matched = inspected.some(acceptedKitVision);
  const roles = [...new Set(active.map(quote => quote.supplier_role_signal).filter(nonemptyStr))].sort();
  const sampleChecks = active.flatMap(quote => quote.sample_confirmation ?? []);
  const estimates = active.flatMap(q => completionDisclosure(q, quotes) ?? []);
  sampleChecks.push(...estimates.map(row => row.note));
  if (proof.selected_quote_id && active.length === 1) {
    proof.selected_quote_id = entry.selected_quote_id = candidate.selected_quote_id = active[0].quote_id;
  }
  if (sampleChecks.length) candidate.sample_confirmation = [...new Set([...(candidate.sample_confirmation ?? []), ...sampleChecks])];
  const mismatch = inspected.some(quote => kitVisionConflict(quote.vision_inspection) || quote.quote_status === 'rejected_spec');
  const gaps = inspected.some(quote => quote.vision_inspection.component_gaps?.length > 0);
  const search = factorySearchState(quotes, form, readOfferRankReceipt(entry, baseDir));
  if (nonemptyStr(entry.third_supplier_reason) && search.checked_factory_quotes_count === 2 &&
      search.checked_factory_quotes_count < BUSINESS_THRESHOLDS.max_1688_factories_to_check) {
    search.needs_another_before_cost_kill = true;
  }
  proof.factorySearch = search;
  proof.quotesForSpec = quotes;
  const gate = form.gate1b_result_json ? JSON.parse(form.gate1b_result_json) : null;
  const firstFactoryPassed = gate?.spec_sha256 === form.spec_sha256 && gate?.spec_version === form.spec_version &&
    gate.margin_interval_verdict === 'all_ge_30pct' && gate.second_factory_quote_needed === false &&
    search.checked_factory_quotes_count === 1;
  const [kit] = active;
  candidate.judgments ??= {};
  candidate.judgments.existing_solution_fit = kit
    ? { ...(estimates.length ? { completion_estimated: true } : { complete_set_verified: true }),
        anchor: null, sample_check_required: true, reason: estimates[0]?.note ??
        '已核对同厂齐套与百套结算。实际使用表现待拿样或向工厂确认。', evidence: [kit.vision_receipt_sha256] }
    : { complete_set_verified: false, anchor: null, reason: '当前规格尚缺齐套报价实证。', evidence: [] };
  candidate.selection_checks = {
    vision_status: matched ? 'passed' : mismatch ? 'mismatch' : gaps ? 'gaps_found' : 'missing', vision: matched, readback: passed,
    checked_factories: search.checked_factory_quotes_count,
    ...(estimates.length && { completion_estimates: estimates }),
    active_supplier_role_signals: roles,
    needs_another_before_cost_kill: search.needs_another_before_cost_kill,
    first_factory_passed: firstFactoryPassed,
  };
}

function buildSelectionScenarios(proof, candidate, active) {
  if (!active.length) return [];
  const prices = observedPriceOffers(proof, candidate);
  if (!prices.length) return [];
  return active.flatMap(quote => {
    const unit = selectionUnitInputs(proof, candidate, quote);
    const missing = [
      !unit.pkg && '需确认可比的亚马逊单件零售包装尺寸和重量。',
      !finite(unit.goods_cny_per_unit) && '缺少整套裸货报价。',
      !finite(unit.fx_cny_per_usd) && '缺少本批换算汇率。',
    ].filter(Boolean);
    if (missing.length) {
      for (const { suffix, price_usd, target_variant_asin } of prices) {
        (proof.pendingBuilders ??= []).push({ id: unit.quote_id + '-' + suffix, quote_id: unit.quote_id,
          saleable_unit: unit.saleable_unit, coherent: false, assumptions: missing,
          price_anchor: { value: price_usd, target_variant_asin } });
      }
      return [];
    }
    const scenarios = buildEvergreenPriceRange2027(unit, prices);
    if (unit.wood_or_magnet_status === 'unknown') {
      const surcharge = computeSteadyStateVolumetricHeadhaul2027({ ...unit, is_wood_or_magnetic: true });
      proof.woodSurcharges ??= new Map();
      for (const scenario of scenarios) proof.woodSurcharges.set(scenario.id, surcharge);
    }
    return scenarios;
  });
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
  else if (period.screening?.conditions?.some(check => check.second_factory_quote_needed)) reason = 'next_complete_factory';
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

// Only historical billing reconciliations are reusable. A changed ledger
// amount requires a new comparison, even when a transaction was rolled back.
// Always read this card's originals, including files with the same name.
const reconciledBilling = new WeakMap();

function ensureRawReceiptsLedgered(store, rawFiles, reader, effectiveAsOf, discoverySourceHashes) {
  const originals = new Map();
  const current = new Set(rawFiles.filter(nonemptyStr).map(path => path.trim()));
  const checked = reconciledBilling.get(store) ?? new Map();
  reconciledBilling.set(store, checked);
  const completed = completedReceiptLookup(store.db);
  const files = new Set(current);
  const historical = store.db.prepare(`SELECT provider, payload_sha256, raw_artifact_path, ss_mcp_units, sif_units, billing_status
    FROM api_request_ledger WHERE account_scope='live-assembly' AND mode='historical_replay' AND status='completed'
      AND provider IN ('sif', 'sellersprite') AND payload_sha256 IS NOT NULL`);
  for (const row of historical.iterate()) {
    if (!nonemptyStr(row.raw_artifact_path)) continue;
    const prior = checked.get(row.payload_sha256);
    if (prior?.provider === row.provider && prior.ssMcpUnits === row.ss_mcp_units && prior.sifUnits === row.sif_units &&
        prior.billingStatus === row.billing_status) continue;
    files.add(row.raw_artifact_path);
  }
  const repair = store.db.prepare(`
    UPDATE api_request_ledger SET ss_mcp_units=?, sif_units=?, billing_status=?
    WHERE account_scope='live-assembly' AND mode='historical_replay' AND status='completed' AND provider=?
      AND payload_sha256 IN (?, ?) AND (ss_mcp_units!=? OR sif_units!=? OR billing_status!=?)
  `);
  for (const fp of files) {
    let receipt;
    try {
      if (current.has(fp)) receipt = reader.read(fp);
      else {
        const path = resolveReceiptFile(reader.baseDir, fp);
        if (!existsSync(path)) continue;
        receipt = readEvidenceOriginal(path, fp);
      }
    } catch (error) {
      // Older batches can use the same relative filename under another spec directory.
      if (current.has(fp)) throw error;
      continue;
    }
    const { rawFileSha, canonicalSha } = receipt;
    if (current.has(fp)) originals.set(fp, receipt);
    if (discoverySourceHashes.has(rawFileSha)) continue;
    const billing = inferReceiptProviderAndBilling(fp, receipt);
    const { provider, toolName, billingStatus, ssMcpUnits, sifUnits } = billing;
    if (completed(receipt)) {
      if (provider === 'sif' || provider === 'sellersprite') {
        repair.run(ssMcpUnits, sifUnits, billingStatus, provider, canonicalSha, rawFileSha, ssMcpUnits, sifUnits, billingStatus);
        checked.set(canonicalSha, billing);
        checked.set(rawFileSha, billing);
      }
    } else if (current.has(fp)) {
      store.recordHistoricalAttempt({
        attempt_id: `raw-receipt-${canonicalSha.slice(0, 24)}`,
        account_scope: 'live-assembly', provider, tool_name: toolName,
        observation_cutoff_date: effectiveAsOf, params: { receipt_sha256: canonicalSha },
        status: 'completed', billing_status: billingStatus,
        ss_mcp_units: ssMcpUnits, sif_units: sifUnits, payload_sha256: canonicalSha, raw_artifact_path: fp,
      });
      checked.set(canonicalSha, billing);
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
  ownerSampleChecks,
}) {
  const sources = proof.sources;
  const form = store.getCandidateForm(candidate.id);
  const load = value => typeof value === 'string' ? evidenceReader.readJson(resolve(specBaseDir, value)) : value;
  const packets = load(entry.step5_receipts);
  const { attachments, missing, rubricInputShas } = readCardStep5Receipts({ ...proof.rubricPackets, ...packets }, form, specBaseDir,
    { store, receiptLedger, evidenceReader, sources, publicDesignPatents: candidate.public_design_patents, ownerSampleChecks, candidate });
  const judgments = candidate.judgments ??= {};
  const terms = marketTrendQueries(proof.main?.result);
  const context = evidenceReader.researchContext(entry.raw_receipt_files ?? [], form.target_child_asin, terms);
  const trendCheck = googleTrendsCheck(context.googleTrends5y, terms, candidate.evidence);
  candidate.google_trends_check = { status: trendCheck.status, query: trendCheck.query ?? null,
    evidence: trendCheck.rows.map(row => row.evidence_ref) };
  let solutionFit = null;
  for (const rubric of attachments.rubrics) {
    const { item_id: id, pre_checks, counter_evidence, evidence_refs, status, reason } = rubric.output;
    const marketItem = id === 'supported_opportunity' || id === 'purchase_entry_match';
    if (marketItem && (!proof.main || !proof.peers.selected.size)) continue;
    sources.set(rubric.sha, { source: rubric.task, receipt_sha256: rubric.sha, observed_at: null, verified_on: candidate.card_as_of_date });
    // A cited review is local to its verified packet. Keep its raw source when the card has it.
    for (const ref of evidence_refs) {
      if (sources.has(ref)) continue;
      const review = rubric.input?.reviews?.find(row => row.review_id === ref);
      if (review) sources.set(ref, sources.get(review.evidence_ref) ?? sources.get(rubric.sha));
    }
    const tier = qualitativeRubricAnchors(profile, id)?.tiers.find(row => row.support_level === rubric.output.support_level);
    const judgment = { anchor: status === 'unknown' ? null : tier?.score ?? null, reason,
      evidence: [...new Set([...evidence_refs, rubric.sha])], counter_evidence, ...(pre_checks && { pre_checks }),
      ...(status === 'unknown' && !marketItem && { sample_check_required: true }) };
    if (id === 'existing_solution_fit') {
      if (judgments[id]?.complete_set_verified || judgments[id]?.completion_estimated) solutionFit = judgment;
    } else judgments[id] = { ...judgment, ...(marketItem && { route: rubric.output.route ?? rubric.route ?? null }) };
  }
  for (const id of ['supported_opportunity', 'purchase_entry_match']) {
    if (!attachments.rubrics.some(row => row.output.item_id === id) || !proof.main || !proof.peers.selected.size) {
      judgments[id] = { anchor: null, reason: '缺少绑定当前规格和实际来源的判断回执。', evidence: [] };
    }
  }
  if (trendCheck.status === 'missing') {
    judgments.supported_opportunity = { anchor: null, reason: '缺当前主词五年 Google Trends WEB 和 SHOPPING 实查原件。', evidence: [] };
    if (!missing.includes('google-trends-5y')) missing.push('google-trends-5y');
  }
  const evidence = attachments.qualitative_inputs.evidence;
  if (evidence.length) {
    const fbaPeerSellers = new Set((proof.listings ?? []).map(r => r?.sellerId ?? r?.seller_id ?? r?.seller).filter(Boolean));
    const marketSellerCount = fbaPeerSellers.size > 0
      ? fbaPeerSellers.size
      : (Array.isArray(proof.listings) && proof.listings.length > 0 ? proof.listings.length : null);
    const refPriceUsd = candidate.screening?.reference_price_usd?.value ?? null;
    const target = targetListing(candidate, form);
    const facts = resolveStage1QualitativeJudgments({
      ...attachments.qualitative_inputs, default_target_variant_asin: target.asin, default_target_variant_sku: target.sku,
      spec_verification: candidate.judgments?.existing_solution_fit, existing_solution_fit: solutionFit,
      patent_visual_comparisons: attachments.patent_visual_comparisons,
      public_design_patents: candidate.public_design_patents, patent_view_gaps: packets?.patent_view_gaps,
      market_seller_count: marketSellerCount, reference_price_usd: refPriceUsd,
    }, attachments.ownerSampleChecks);
    candidate.judgments = { ...candidate.judgments, ...facts.judgments };
    const rightsChecks = facts.judgments.specific_design_rights.sample_confirmation ?? [];
    const compliance = facts.judgments.applicable_public_requirements;
    if (compliance.compliance_notes) candidate.compliance_notes = compliance.compliance_notes;
    const checks = [...rightsChecks, ...(compliance.sample_confirmation ?? [])];
    if (checks.length) candidate.sample_confirmation = [...new Set([...(candidate.sample_confirmation ?? []), ...checks])];
    if (rightsChecks.length) {
      candidate.presentation ??= {};
      candidate.presentation.risks = [...new Set([...(candidate.presentation.risks ?? []), ...rightsChecks])];
    }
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
      ...attachments.rubrics.filter(r => r.output?.status === 'unknown'),
      ...(isIncompleteRightsPrescreen(attachments.qualitative_inputs?.rights_prescreen) ? [{ task: 'rights-prescreen' }] : []),
    ];
    if (staleCandidates.length) {
      const expectedShas = expectedRubricInputShas({ entry, form, candidate, profile, specBaseDir, store: receiptLedger, evidenceReader });
      for (const { task, input } of staleCandidates) {
        const digest = rubricInputShas.get(task);
        if (digest && (task.startsWith('review-judge:') || !packets?.[task]) &&
            staleRubric(task, input, digest, expectedShas) && !missing.includes(task)) {
          missing.push(task);
        }
      }
    }
  }
  const calibration = store.getCalibrationTrackingForForm(candidate.id, form.spec_version);
  const ownerRequested = decision.eligible_for_paid_openai && candidate.selection_hold !== 'pending_evidence' &&
    calibration?.owner_decision_source === 'owner_confirmed' && ['keep', 'sample_check'].includes(calibration.owner_decision);
  candidate.step5_research = {
    status: missing.length ? (evidence.length ? 'partial' : 'pending') : 'complete',
    missing_tasks: missing,
    owner_requested: ownerRequested,
  };
  if (!deferReview && decision.eligible_for_paid_openai && (missing.length || !candidate.evidence_review?.validated_envelope)) {
    candidate.selection_hold = 'pending_evidence';
  }
  paidPreflight.set(candidate, decision);
  return candidate;
}

export function prepareLiveBatch({
  store,
  ownerSampleChecks,
  dbPath = null,
  receiptLedger = store,
  readGate4History = null,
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
  const fxSnapshot = batchFxSnapshot(spec.fx_snapshot);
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

  const selectionById = new Map();
  const reviewFilesByCandidateId = new Map();
  const attachmentShasByCandidateId = new Map();
  function bindReviewFiles(id, paths) {
    const files = readAssemblyReviewImages(paths, specBaseDir);
    reviewFilesByCandidateId.set(id, files ?? []);
    attachmentShasByCandidateId.set(id, (files ?? []).map(file => file.sha256));
    return files;
  }

  const ingestEntries = rawEntries.map((rawEntry, idx) => {
    // Read the original visual evidence once. Only mutable card fields belong in assembly.
    const { selection_evidence, stage1_inputs, spec_match_inputs, ...fields } = rawEntry;
    const entry = structuredClone(fields);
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
    const history = readGate4History?.(savedForm, entry);
    const proof = readSelectionEvidence({ ...entry, selection_evidence }, savedForm, specBaseDir, cardDay, registered, receiptLedger, {
      physicalExclusions: history?.physicalExclusions,
      payloads, batchId: effectiveBatchId, evidenceReader, observationWindow: spec.batch_started_at ? observationWindow : null,
    });
    if (fxSnapshot) {
      proof.fxSnapshot = fxSnapshot;
      cand.fx_snapshot = fxSnapshot;
    } else delete cand.fx_snapshot;
    if (proof.contains_wood_or_bamboo != null || proof.contains_magnet != null || proof.fba_rate_card_family) {
      const enriched = store.upsertCandidateForm({
        ...formInput, contains_wood_or_bamboo: proof.contains_wood_or_bamboo,
        contains_magnet: proof.contains_magnet, fba_rate_card_family: proof.fba_rate_card_family,
      }, { preserveExisting: true });
      Object.assign(savedForm, enriched.form);
    }
    if (history) proof.feeAmendments = history.feeAmendments;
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
      if (!bindReviewFiles(candId, entry.evidence_review_attachment_files)) {
        cand.evidence_review = unavailableEvidenceReview(candId, savedForm.spec_sha256, 'stale_packet_mismatch', '本卡独立审核所需的原始图片缺失或无效。');
      }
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
      }, { baseDir: specBaseDir, form: savedForm, receiptLedger, evidenceReader }));
    // A signed mismatch can end inspection before checkout. Its receipt stays in
    // the card journal so resume can skip this offer without inventing a price.
    const inspections = normalizedQuotes.filter(q => q.goods_cny_total == null && kitVisionConflict(q.vision_inspection));
    const quotesToRecord = normalizedQuotes.filter(q => !inspections.includes(q));
    if (quotesToRecord.length) {
      store.recordSourcingQuotesBatch1688(quotesToRecord.map(q => ({ ...q, spec_version: savedForm.spec_version })),
        { reconcile: true, observationWindow, asOfDate: cardDay });
    }

    const storedQuotes = store.getQuotesForForm(savedForm.form_id).filter(q => q.spec_version === savedForm.spec_version);
    const quoteSet = selectionQuoteSet(proof, [...storedQuotes, ...inspections], q => {
      const live = normalizedQuotes.find(row => row.quote_id === q.quote_id);
      const quote = { ...q, vision_inspection: live?.vision_inspection ?? q.vision_inspection };
      if (quote.quote_status !== 'verified') return quote;
      const image = live || readSelectionImage(q.redacted_screenshot_path, specBaseDir, q.redacted_webp_sha256);
      return image && quote.ui_readback_verified === true ? quote : { ...quote, quote_status: 'pending', actual_complete_sets: 0 };
    });
    const { visible: quotesForSpec, verified: verifiedQuotes } = quoteSet;
    proof.verifiedQuoteIds = new Set(verifiedQuotes.map(row => row.quote_id));
    for (const quote of verifiedQuotes) {
      sources.set(quote.vision_receipt_sha256, { source: quote.quote_id, observed_at: quote.observed_at,
        verified_on: cardDay, receipt_sha256: quote.vision_receipt_sha256 });
    }
    proof.pricing = deriveSelectionPricing(proof.listings, payloads, cardDay, proof.keepaHistory, proof.marketObservationResult);
    deriveSelectionReference(cand, proof, proof.target_child_asin);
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
    const scenarios = buildSelectionScenarios(proof, cand, quoteSet.active);
    if (proof.wood_or_magnet_status) cand.wood_or_magnet_status = proof.wood_or_magnet_status;
    delete cand.economics;
    if (scenarios.length) {
      const pkg = scenarios[0].cost_ledger.pkg;
      const chosen = verifiedQuotes.find(q => q.quote_id === scenarios[0].cost_ledger.source_inputs?.quote_id);
      if (chosen?.inspected_components) cand.saleable_set_composition = chosen.inspected_components;
      cand.product_seasonality = seasonal ? 'seasonal' : 'evergreen';
      entry[seasonal ? 'paired_seasonal' : 'evergreen_2027'] = {
        saleable_unit: scenarios[0].saleable_unit,
        cubic_feet_per_unit: Number(((pkg.length_in * pkg.width_in * pkg.height_in) / 1728).toFixed(6)),
        size_tier: classifySizeTier2027(pkg).size_tier,
        off_peak_scenarios: scenarios,
      };
    }
    delete entry.scenario_builders;

    if (proof.main) {
      const bounds = normalizeExactCpcEntries(entry.exact_cpc_entries) ?? [];
      const sourced = bounds.filter(point => proof.bids.entries.some(bid => {
        const observed = bid[point.source === 'sif' ? 'sif' : 'sellersprite'];
        return bid.query === point.query && point.exact_bid_usd === observed?.value &&
          point.raw_bid_range_usd[0] === observed.low && point.raw_bid_range_usd[1] === observed.high;
      }));
      if (sourced.length) cand.exact_cpc_bounds_summary = sourced;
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
    setFactoryChecks(finalCand, entry, savedForm, quoteSet, specBaseDir, proof);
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

  for (const candidate of ingested.batch.candidates) {
    ensureCandidateEvidenceRegistry(candidate, selectionById.get(candidate.id).sources);
  }

  // Attach discovery provenance before enriching the bound cards.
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
      bindReviewFiles(id, entry.evidence_review_attachment_files);
    }
    const adjudicated = applySavedCardResearch(current, entry, {
      store, receiptLedger, profile, specBaseDir, evidenceReader, receiptStoreDir, testHooks, deferReview: defer, ownerSampleChecks,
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
    effectiveBatchId, effectiveAsOf, evidenceReader, refreshResearch, bindReviewFiles, verifiedRawAsinCount: ingested.verified_raw_asin_count,
  };
}

export function syncFormGate1BLifecycle(store, form, candidate, score, period = null, margins = null) {
  const primaryId = score.qualification?.primary_period_id ?? score.qualification?.display_period_id;
  period ??= score.operating_periods?.find(row => row.id === primaryId) ?? score.operating_periods?.[0] ?? score;
  margins ??= score.diagnostics?.economics?.margin_range ?? period.diagnostics?.economics?.margin_range ?? null;
  const terminal = ['excluded', 'deferred'].includes(score.queue);
  const rescue = score.effective_disposition === 'packaging_redesign_shortlist' && score.packaging_redesign_shortlist;
  const needsFactory = !terminal && !rescue && Boolean(period.screening?.conditions?.some(c => c.second_factory_quote_needed));
  const floor = BUSINESS_THRESHOLDS.pre_ad_margin_floor;
  let verdict = null;
  let status = 'gate1b_pending';
  let reason = '齐套报价或费用依据未齐，毛利待核。';
  if (finite(margins?.[0]) && finite(margins?.[1])) {
    if (margins[0] >= floor) {
      verdict = 'all_ge_30pct';
      status = 'gate1b_passed';
      reason = '当前生效报价的毛利区间全段达到 30%。';
    } else if (margins[1] < floor) {
      verdict = 'all_below_30pct';
      if (!needsFactory && !rescue) status = 'gate1b_rejected';
      reason = '当前生效报价的毛利上限低于 30%。';
    } else {
      verdict = 'crosses_30pct';
      if (!needsFactory) status = 'gate1b_passed';
      reason = '部分合理售价的毛利达到 30%，继续调查并保留完整区间。';
    }
  }
  if (needsFactory) reason = '继续查同规格的独立整套供应商。';
  if (rescue) reason = '已核报价的原包装毛利低于 30%，单边压盒跨档可达标。';
  const gate1b_result = {
    status,
    disposition: needsFactory ? 'pending_evidence' : score.effective_disposition ?? score.queue ?? 'pending_evidence',
    spec_version: form.spec_version,
    spec_sha256: form.spec_sha256,
    checked_factory_quotes_count: candidate.selection_checks?.checked_factories ?? 0,
    second_factory_quote_needed: needsFactory,
    margin_interval_verdict: verdict,
    margin_range: margins,
    reason,
  };
  let lifecycleStatus = terminal ? score.queue : 'evaluated';
  if (!terminal && (needsFactory || rescue)) lifecycleStatus = 'gate1b_pending';
  store.updateFormLifecycle(form.form_id, lifecycleStatus, { gate1b_result, packaging_redesign_shortlist: rescue || null });
  return gate1b_result;
}

export async function publishPreparedLiveBatch({
  store, profile, prepared, reportDir = null, batchOutPath = null, selectionLedger = null,
}) {
  const {
    boundBatch, storedNotesByFormId, storedPackagingShortlist,
    effectiveBatchId, effectiveAsOf, verifiedRawAsinCount,
  } = prepared;
  // Older live checkpoints only carry the display name on the registered specification.
  // Backfill it when rendering without changing signed model inputs or the candidate identity.
  for (const candidate of boundBatch.candidates) {
    if (!nonemptyStr(candidate.label) || candidate.label === candidate.id) {
      candidate.label = store.getCandidateForm(candidate.id)?.label ?? candidate.id;
    }
  }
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

      syncFormGate1BLifecycle(store, formRow, inputCand, sc, calSourcePeriod, calPreAdMargin);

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
  const requiresReview = eligible && !candidate.selection_hold && score.qualification.counts_toward_target;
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
