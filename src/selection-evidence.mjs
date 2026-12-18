import { readFileSync } from 'node:fs';
import { CanonicalEvidenceReader } from './canonical-evidence-reader.mjs';
import { readCardArtifact, rebaseCardEvidence, resolveWorkflowImages } from './selection-artifacts.mjs';
import { dirname, resolve } from 'node:path';
import { comparablePageObservation, comparableSearchAt, monthlySales, preferredSalesRow } from './comparable-demand.mjs';
import { resolveTargetChildSalesObservation, validEvidenceDate, toUsSiteCalendarDate, calendarDayDiff, isWrittenReviewRow, listingRatingCount, reportedVariationCount,
  writtenReviewOrigin, writtenReviewRows, trailing30DayWindow, calendarMonthWindow, latestObservations } from './observations.mjs';
import { latestPublicDesignGrants, patentObservationDay } from './design-patent-scope.mjs';
import { variantSkuTokens, verifyReviewVariantOwnership } from './provider-guards.mjs';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { invalid1688ReadbackField } from './contracts.mjs';
import { listingDiscountTerms, pricingReferencePeer, referencePriceEvidence, resolveAgeDays, resolveFulfillment, resolveListingNetPrice, searchListingPackage, splitSearchPageSubForms } from './price-band.mjs';
import { collectCatalogItemNodes, extractSpApiPeerPackagesFromRawPayloads } from './adapters/sp-api.mjs';
import { categoryReturnForLeaf } from './adapters/category-return.mjs';
import { computeIntraBandFeeCliffOffers2027, computeMatchedPeerMedianPackage, lookupVerified2027ReturnThreshold, screeningGoodsCnyTotal } from './fba-calculator.mjs';
import { parseSellerSpriteKeepaPayload, utcObservationDay } from './adapters/keepa.mjs';
import { checkSelectionPriceCoverage, scenarioAsins } from './peer-comparability-rulings.mjs';
import { hasEnvelopeFailureMarkers, isFailedOrEmptyRawReceipt, isFailedUnwrappedBody,
  resolveReceiptFile, unwrapMcpEnvelope } from './adapters/mcp-envelope.mjs';
import { ASIN_EXACT_RE, categoryMarketSample, ingestSellerSpriteMonthlyArchiveMarket } from './adapters/sellersprite.mjs';
import { extractSifThreeTierBidPlan } from './adapters/sif.mjs';
import { workflowFactDigest } from './adapters/task-receipt.mjs';
import { packSpecMatcherInputs, specMatcherImages, specMatcherPeerPhoto } from './openai/peer-spec-matches.mjs';
import { batchValidationInput } from './openai/batch-workflow.mjs';
import { legacyLunaTriageId, legacyResponseRequestIds, legacyWireBindsWorkflow,
  workflowLogicalRequestId, workflowScope } from './openai/idempotent-executor.mjs';
import {
  stage1DecisionBuilders, previousPeerTriageRequest,
  canonicalWorkflowTaskName, MAX_CONTACT_SHEET_TILES, parseWorkflowTaskResult,
  freezeWorkflowTaskContext, normalizeUsDesignPatentId, prepareWorkflowTaskRequest, workflowReceiptTask,
} from './openai/workflow-tasks.mjs';
import { canonicalJson, sha256Hex, isPlainObject, normalizeQueryKey, finite } from './utils/objects.mjs';

import { acceptedKitVision, completeQuoteSets, ownerConfirmedSamplePackage, quoteCompetitionKey, uncompetitiveQuoteIds } from './sourcing-factories.mjs';

const asinOf = value => typeof value === 'string' ? value.trim().toUpperCase() : '';

function artifact(packet, key, baseDir, reader) {
  if (!packet) return null;
  return packet[key + '_file']
    ? reader.readJson(resolve(baseDir, packet[key + '_file']))
    : packet[key];
}

function verifiedWorkflowReceipt(packet, receipt, baseDir, reader) {
  if (!receipt || (!packet?.receipt_file && !packet?.receipt_sha256)) return null;
  const digest = sha256Hex(canonicalJson(receipt));
  if (packet.receipt_sha256 && packet.receipt_sha256 !== digest &&
      (!packet.receipt_file || reader.read(resolve(baseDir, packet.receipt_file)).rawFileSha !== packet.receipt_sha256)) return null;
  return digest;
}

function boundAsinPage(receipt, ledger, window) {
  const { raw, body, ref } = receipt;
  const page = isPlainObject(body?.data) && Array.isArray(body.data.items) ? body.data : body;
  if (!Array.isArray(page?.items)) return { ...page, evidence_ref: ref, items: undefined };
  const bindings = requestBindings(receipt, 'sellersprite', ['asin_list', 'product_research', 'sellersprite_mcp_receipt'], ledger);
  const admitted = currentRequestBindings(bindings, window);
  const applicable = admitted.length ? admitted : bindings;
  const ledgerDay = latestObservations(applicable, binding => binding.day)[0]?.day;
  const params = [page, page.page, body, raw, page.query, body.query, raw.query, ...applicable.map(binding => binding.params)].filter(isPlainObject);
  const field = key => params.find(row => row[key] != null)?.[key];
  const modes = params.map(row => row.dataMode ?? row.datamode).filter(Boolean);
  const dataMode = modes.includes('MONTHLY') ? 'MONTHLY' : modes[0];
  const dataMonth = field('dataMonth') ?? field('datamonth');
  const observedAt = field('observed_at') ?? field('as_of_date') ?? ledgerDay;
  return { ...page, ...(field('keyword') && { keyword: field('keyword') }),
    evidence_ref: ref, receipt_sha256: receipt.canonicalSha, periodStart: field('periodStart'), periodEnd: field('periodEnd'),
    amzUnitDate: field('amzUnitDate'), observation_cutoff_date: field('observation_cutoff_date'), ledger_cutoff_date: ledgerDay,
    observed_at: observedAt, dataMode, dataMonth, items: page.items.map(row => {
      const rowMode = row.dataMode ?? row.datamode;
      const rowMonth = row.dataMonth ?? row.datamonth;
      return {
        ...row,
        ...(rowMode ? { dataMode: rowMode } : (dataMode ? { dataMode } : {})),
        ...(rowMonth != null ? { dataMonth: rowMonth } : (dataMonth != null ? { dataMonth } : {})),
        ...(observedAt && !row.observed_at && !row.as_of_date ? { observed_at: observedAt } : {}),
      };
    }) };
}

function pageReceipt(reader, file, inline) {
  if (file) {
    const { payload, body, rawFileSha, canonicalSha, bodySha } = reader.read(file);
    return { raw: payload, body, rawFileSha, canonicalSha, bodySha, ref: file };
  }
  const canonicalSha = sha256Hex(canonicalJson(inline));
  return { raw: inline, body: unwrapMcpEnvelope(inline), canonicalSha, ref: canonicalSha };
}

export function demandPageReceipts({ pages = [], page_files = [] } = {}, reader) {
  return [...page_files.map(file => pageReceipt(reader, file)), ...pages.map(page => pageReceipt(reader, null, page))];
}

export function readComparableSearch(input, reader, registered, receiptLedger, window) {
  const receipts = demandPageReceipts(input, reader);
  const fileCount = input?.page_files?.length ?? 0;
  if (registered && receipts.slice(fileCount).some(row => !registered.has(row.canonicalSha))) return comparableSearchAt([], window);
  const pages = receipts.map(receipt => {
    if (isFailedOrEmptyRawReceipt(receipt.raw)) throw new Error('Comparable search page is unavailable.');
    return boundAsinPage(receipt, receiptLedger, window);
  });
  return comparableSearchAt(pages, window);
}

export function extractKeepaFactsByAsinFromPayloads(rawPayloads = [], {
  asOfDate = null, listings = [], observationWindow = null, priceSources = null, offerSources = null, ratingObservations = null,
} = {}) {
  const currentOffers = new Map();
  const currentOfferMeta = new Map();
  const ageByAsin = new Map(listings.map(row => [asinOf(row?.asin), resolveAgeDays(row, asOfDate)]));
  const cutoffDay = utcObservationDay(asOfDate);
  const parseObsMs = ts => {
    if (typeof ts !== 'string' || !validEvidenceDate(ts)) return -Infinity;
    const ms = Date.parse(ts.length === 10 ? `${ts}T00:00:00Z` : ts);
    return Number.isFinite(ms) ? ms : -Infinity;
  };
  for (const row of listings) {
    if (!cutoffDay || !asinOf(row?.asin) || resolveFulfillment(row) !== 'FBA' ||
        (row.dataMode && row.dataMode !== 'NEAR_30_DAYS') || row.dataMonth) continue;
    const observed = row.observed_at ?? row.as_of_date;
    const observedDay = utcObservationDay(observed);
    if (!observedDay || observedDay > cutoffDay) continue;
    const current = observationWindow ? observationWindow.containsObservation(observed) : observedDay === cutoffDay;
    if (!current) continue;
    const offer = resolveListingNetPrice(row);
    if (offer.valid && offer.list_price_usd > 0) {
      const asinKey = asinOf(row.asin);
      const obsMs = parseObsMs(observed);
      const offerTie = canonicalJson([offer.net_price_usd, offer.list_price_usd, offer.ongoing_coupon_usd ?? null, offer.ongoing_coupon_pct ?? null]);
      const prevMeta = currentOfferMeta.get(asinKey);
      if (!prevMeta || obsMs > prevMeta.obsMs || (obsMs === prevMeta.obsMs && offerTie > prevMeta.offerTie)) {
        currentOffers.set(asinKey, offer);
        currentOfferMeta.set(asinKey, { obsMs, offerTie, observed, sha: offerSources?.get(row) });
      }
    }
  }
  const byAsin = new Map();
  const keepaObservedMillis = (candidateMeta, parsedRecord) => {
    let bestMs = -Infinity;
    for (const ts of [
      candidateMeta?.observed_at,
      parsedRecord?.observed_at,
      parsedRecord?.window_90d?.through,
      parsedRecord?.latest_date,
    ]) {
      const ms = parseObsMs(ts);
      if (ms > bestMs) bestMs = ms;
    }
    return bestMs;
  };
  const considerNode = (node, entryObservedAt, original) => {
    if (!node || typeof node !== 'object' || hasEnvelopeFailureMarkers(node)) return;
    const looksKeepa = Boolean(
      node.keepa_trend ||
      node.keepa ||
      node.series ||
      node.pkgDimensionsSize !== undefined ||
      node.pkgWeightGram !== undefined,
    );
    if (!looksKeepa) return;
    const asin = node.asin ?? node.keepa_trend?.asin ?? node.keepa?.asin;
    const offer = currentOffers.get(asinOf(asin));
    const parsedBase = parseSellerSpriteKeepaPayload(node, {
      age_days: ageByAsin.get(asinOf(asin)), as_of_date: asOfDate, liveActiveAtCutoff: offer != null,
      liveObservedPriceUsd: offer?.list_price_usd, liveObservedNetPriceUsd: offer?.net_price_usd,
    });
    if (!parsedBase?.ok || !parsedBase.asin) return;
    const reviewSeries = parsedBase.metric_series?.reviews;
    const dataAsin = asinOf(node.dataAsin ?? node.data_asin ?? node.keepa_trend?.dataAsin ?? node.keepa?.dataAsin);
    if (ratingObservations && original.source_id && (!dataAsin || dataAsin === parsedBase.asin) &&
        parsedBase.has_timestamps && validEvidenceDate(reviewSeries?.latest_at) &&
        Number.isSafeInteger(reviewSeries.latest) && reviewSeries.latest >= 0) {
      ratingObservations.push({ asin: parsedBase.asin, date: reviewSeries.latest_at, value: reviewSeries.latest, source_id: original.source_id });
    }
    const observedTs = node.observed_at ?? entryObservedAt ?? null;
    const parsed = observedTs && !parsedBase.observed_at ? { ...parsedBase, observed_at: observedTs } : parsedBase;
    const prev = byAsin.get(parsed.asin);
    // Prefer full timestamped curves over undated curves, newer ISO observation timestamps on same-day ties,
    // richer series, and deterministic canonical tie-breaking so payload order never alters results.
    const rank = p => (p.status === 'parsed' ? (p.has_timestamps ? 3 : 2) : 1);
    const priceRichness = p => (p.window_90d?.sampled_days ?? 0) * 1000 + (p.price_series?.price?.observed_count ?? 0);
    const hasObservedReviews = p => p?.review_trajectory?.review_series_status === 'observed_values';
    const reviewEventCount = p => Array.isArray(p?.review_trajectory?.events) ? p.review_trajectory.events.length : 0;
    let useSource = !prev;
    if (!prev) {
      byAsin.set(parsed.asin, parsed);
    } else {
      const parsedMs = keepaObservedMillis(node, parsed);
      const prevMs = keepaObservedMillis(null, prev);
      const parsedRich = priceRichness(parsed);
      const prevRich = priceRichness(prev);
      const parsedWinsPrimary =
        rank(parsed) > rank(prev) ||
        (rank(parsed) === rank(prev) && (
          parsedMs > prevMs ||
          (parsedMs === prevMs && (
            parsedRich > prevRich ||
            (parsedRich === prevRich && canonicalJson(parsed) >= canonicalJson(prev))
          ))
        ));
      useSource = parsedWinsPrimary;
      const primary = parsedWinsPrimary ? parsed : prev;
      const secondary = parsedWinsPrimary ? prev : parsed;
      const keepSecondaryReviews =
        hasObservedReviews(secondary) &&
        (!hasObservedReviews(primary) || reviewEventCount(secondary) > reviewEventCount(primary));
      const keepSecondaryPkg = !primary.package_snapshot && Boolean(secondary.package_snapshot);
      byAsin.set(
        parsed.asin,
        (keepSecondaryReviews || keepSecondaryPkg)
          ? {
            ...primary,
            ...(keepSecondaryReviews ? { review_trajectory: secondary.review_trajectory } : {}),
            ...(keepSecondaryPkg ? { package_snapshot: secondary.package_snapshot } : {}),
          }
          : primary,
      );
    }
    if (useSource && priceSources && original.canonicalSha) {
      const live = currentOfferMeta.get(parsed.asin);
      priceSources.set(parsed.asin, { receipt_sha256: original.canonicalSha,
        spot_price_usd: offer?.list_price_usd ?? null, spot_observed_at: live?.observed ?? null,
        spot_receipt_sha256: live?.sha ?? null, observed_at: parsed.observed_at ?? null });
    }
  };
  for (const entry of rawPayloads) {
    const raw = entry?.payload ?? entry;
    if (isFailedOrEmptyRawReceipt(raw)) continue;
    const unwrapped = Object.hasOwn(entry ?? {}, 'body') ? entry.body : unwrapMcpEnvelope(raw);
    if (!unwrapped || typeof unwrapped !== 'object' || isFailedUnwrappedBody(unwrapped)) continue;
    const entryObs = entry?.observed_at ?? raw?.observed_at ?? unwrapped?.observed_at ?? null;
    considerNode(unwrapped, entryObs, entry);
    if (unwrapped.data && typeof unwrapped.data === 'object') considerNode(unwrapped.data, entryObs, entry);
    const items = Array.isArray(unwrapped.items)
      ? unwrapped.items
      : (Array.isArray(unwrapped.data?.items) ? unwrapped.data.items : null);
    if (items) {
      for (const it of items) considerNode(it, entryObs, entry);
    }
  }
  return byAsin;
}

function currentMarketObservation(line, listings, history, observationWindow, cardWindow) {
  const result = line?.result;
  if (!result?.peer_observations || !listings?.length) return null;
  const captured = line.input.observed_at ?? line.input.as_of_date;
  if (captured && !(observationWindow ? observationWindow.containsObservation(captured) : cardWindow?.includes(captured))) return null;
  const obsByAsin = new Map(result.peer_observations.map(obs => [asinOf(obs.asin), obs]));
  const byAsin = new Map(listings.map(row => [asinOf(row.asin), row]));
  const agrees = listings.every(row => {
    const obs = obsByAsin.get(asinOf(row.asin));
    if (!obs?.mandatory_facts) return false;
    const facts = obs.mandatory_facts;
    const price = resolveListingNetPrice(row);
    const window = history.get(asinOf(row.asin))?.window_90d;
    const priceAgrees = price.valid
      ? [price.list_price_usd, price.net_price_usd].includes(facts.observed_price_usd)
      : facts.observed_price_usd === null;
    return priceAgrees &&
      facts.keepa_high_usd === (window?.high_usd ?? null) && facts.keepa_low_usd === (window?.low_usd ?? null);
  });
  if (!agrees) return null;
  return result.peer_observations.length === byAsin.size
    ? result
    : { ...result, peer_observations: result.peer_observations.filter(obs => byAsin.has(asinOf(obs.asin))) };
}

function matchesForm(input, form) {
  const scope = workflowScope(input);
  if (scope.form_id !== form.form_id) return false;
  if (scope.spec_version != null && scope.spec_version !== form.spec_version) return false;
  if (scope.spec_sha256 != null && scope.spec_sha256 !== form.spec_sha256) return false;
  return scope.spec_sha256 != null || scope.spec_version != null || form.spec_version === 1;
}

function wireFields(value, schema) {
  if (typeof value === 'boolean' && Array.isArray(schema?.enum) && schema.enum.includes('yes') && schema.enum.includes('no')) {
    return value ? 'yes' : 'no';
  }
  if (Array.isArray(value) && schema.items) return value.map(row => wireFields(row, schema.items));
  if (!value || !schema.properties) return value;
  return Object.fromEntries(Object.entries(schema.properties).filter(([key]) => Object.hasOwn(value, key))
    .map(([key, field]) => [key, wireFields(value[key], field)]));
}

function readSavedWorkflowAttempt(ledger, attemptId) {
  if (!attemptId || !ledger?._hasTable('openai_request_ledger')) return null;
  return ledger.db.prepare(`
    SELECT account_scope, logical_request_id, status, content_status, model,
           raw_receipt_json, raw_receipt_sha256, batch_manifest_json
      FROM openai_request_ledger WHERE attempt_id = ?
  `).get(attemptId) ?? null;
}

function hasAdmittedCardReceipt(ledger, form, task, input, receiptSha, accountScope) {
  if (!form || !ledger?._hasTable('card_workflow_receipts')) return false;
  const storedTask = task === 'review-judge' && input.item_id !== 'feasible_light_differentiation'
    ? task + ':' + input.item_id : task;
  return Boolean(ledger.db.prepare(`
    SELECT 1 FROM card_workflow_receipts
     WHERE form_id = ? AND spec_version = ? AND spec_sha256 = ? AND task = ?
       AND input_sha256 = ? AND receipt_sha256 = ?
       AND COALESCE(json_extract(packet_json, '$.account_scope'), 'openai-default') = ?
  `).get(form.form_id, form.spec_version, form.spec_sha256, storedTask, sha256Hex(canonicalJson(input)), receiptSha, accountScope));
}

function extractWirePayload(result, descriptor) {
  const raw = result?.output !== undefined ? result.output : result;
  const candidateSchemas = [
    descriptor?.schema,
    ...(descriptor?.archivedSchemas ?? []).toReversed(),
    descriptor?.v1Schema,
    descriptor?.archivedSchema,
  ].filter(Boolean);
  const matchesSchemaVersion = schema => {
    const sv = schema?.properties?.schema_version;
    if (!sv || raw?.schema_version == null) return false;
    return sv.const === raw.schema_version || (Array.isArray(sv.enum) && sv.enum.includes(raw.schema_version));
  };
  // Several archived wire formats share a schema_version. Preserve the most recent normalized fields.
  const versionMatched = candidateSchemas.find(matchesSchemaVersion);
  if (versionMatched) return wireFields(raw, versionMatched);
  if (candidateSchemas.length <= 1) return wireFields(raw, descriptor?.schema);
  const mergedProperties = Object.assign({}, ...candidateSchemas.map(schema => schema?.properties ?? {}).reverse());
  return wireFields(raw, { properties: mergedProperties });
}

function descriptorRequestBuilders(descriptor) {
  if (!descriptor) return [];
  const archive = descriptor.archivedRequests?.length ? descriptor.archivedRequests : [descriptor.archivedRequest];
  return [descriptor.buildRequest, ...archive].filter(Boolean);
}

function receiptBuilderInput(task, input, descriptor, build) {
  return freezeWorkflowTaskContext(task, input, build.inputProjection ?? { archived: build !== descriptor.buildRequest });
}

function historicSubmissionModel(task, input, options, requestId, accountScope, allowLegacyId) {
  const descriptor = workflowReceiptTask(canonicalWorkflowTaskName(task));
  // Reproduce the signed v1/v2/archived protocol, including candidate revision and any image/ASIN/patent binding.
  for (const build of descriptorRequestBuilders(descriptor)) {
    let admitted, request;
    try {
      admitted = receiptBuilderInput(task, input, descriptor, build);
      request = build(admitted, options);
    } catch (error) {
      if (error instanceof TypeError) continue;
      throw error;
    }
    if (requestId === workflowLogicalRequestId(task, admitted, request, accountScope) ||
        (allowLegacyId && requestId.startsWith('cli-task-') &&
          legacyResponseRequestIds(task, admitted, request, accountScope).includes(requestId))) return request.model;
  }
  return null;
}

// Validate each line against the input actually paired with its custom_id, including
// mixed Batch receipts where some items were fulfilled locally before submission.
export function readSelectionWorkflowLine(packet, expectedTask, { form = null, waveId = null, baseDir = process.cwd(), receiptLedger = null,
  ownerSampleChecks,
  inputBaseDir = baseDir, imagePaths, evidenceReader = new CanonicalEvidenceReader(baseDir) } = {}) {
  const receipt = artifact(packet, 'receipt', baseDir, evidenceReader);
  const outputSha = verifiedWorkflowReceipt(packet, receipt, baseDir, evidenceReader);
  if (!outputSha) return null;
  const manifest = packet.custom_id != null ? artifact(packet, 'manifest', baseDir, evidenceReader) : null;
  const task = packet.custom_id != null ? manifest?.task : receipt.task;
  if (Array.isArray(expectedTask) ? !expectedTask.includes(task) : expectedTask !== task) return null;
  const canonicalTask = canonicalWorkflowTaskName(task);
  const accountScope = packet.account_scope ?? receipt.account_scope ?? 'openai-default';
  let input, result, requestId, options, source, savedContext;
  let native = null;
  if (packet.custom_id != null) {
    const id = packet.custom_id;
    const sources = manifest?.items?.filter(line => line.custom_id === id) ?? [];
    if (sources.length !== 1) return null;
    const directory = packet.manifest_file ? dirname(resolve(baseDir, packet.manifest_file)) : inputBaseDir;
    input = resolveWorkflowImages(sources[0].input, directory, { db: receiptLedger?.db, paths: imagePaths });
    options = manifest.options;
    const cached = receipt.reused_workflow_lines?.[id];
    const remote = receipt.reconciliation?.items?.filter(row => row.custom_id === id) ??
      [receipt.reconciliation?.by_custom_id?.[id]].filter(Boolean);
    if ((cached ? 1 : 0) + remote.length !== 1) return null;
    source = cached ?? remote[0];
    requestId = source.workflow_request_id;
    result = cached?.reused_from_ledger === true ? cached.workflow_result :
      remote[0]?.usable === true ? remote[0].workflow_result : null;
    const batch = readSavedWorkflowAttempt(receiptLedger, receipt.attempt_id);
    if (batch?.batch_manifest_json) {
      if (batch.account_scope !== accountScope) return null;
      savedContext = JSON.parse(batch.batch_manifest_json).line_specs?.[id]?.workflow_context;
    }
  } else {
    if (receipt.status !== 'ready' || receipt.content_status !== 'usable') return null;
    const directory = packet.input_file ? dirname(resolve(baseDir, packet.input_file)) : inputBaseDir;
    input = artifact(packet, 'input', baseDir, evidenceReader);
    if (task === 'spec-matcher-pack' && packet.peer_input_range != null) {
      const { offset, count } = packet.peer_input_range;
      if (!Array.isArray(input) || !Number.isSafeInteger(offset) || offset < 0 ||
          !Number.isSafeInteger(count) || count < 1 || offset + count > input.length) return null;
      const peers = resolveWorkflowImages(input.slice(offset, offset + count), directory, { db: receiptLedger?.db, paths: imagePaths });
      input = packSpecMatcherInputs(peers, { limitImages: packet.limit_images === true });
    } else input = resolveWorkflowImages(input, directory, { db: receiptLedger?.db, paths: imagePaths });
    source = receipt;
    result = receipt.result;
    requestId = receipt.workflow_request_id ?? receipt.receipt?.logical_request_id;
    options = packet.options;
    const spend = receipt.receipt;
    if (spend?.logical_request_id && spend.logical_request_id !== requestId) return null;
    if (receipt.attempt_id && spend?.attempt_id && receipt.attempt_id !== spend.attempt_id) return null;
    native = readSavedWorkflowAttempt(receiptLedger, receipt.attempt_id ?? spend?.attempt_id);
    if (native && (native.account_scope !== accountScope || native.logical_request_id !== requestId ||
        native.status !== 'completed' || native.content_status !== 'usable' ||
        !native.raw_receipt_json || sha256Hex(native.raw_receipt_json) !== native.raw_receipt_sha256)) return null;
  }
  if (!input || !result || typeof requestId !== 'string' || (form && !matchesForm(input, form)) ||
      (waveId && input.wave_id !== waveId)) return null;
  const requestTask = requestId.startsWith('wf:' + canonicalTask + ':') ? canonicalTask : task;
  const idPrefix = requestId.startsWith('cli-task-') && packet.custom_id == null ? 'cli-task-' : 'wf:' + requestTask + ':';
  if (!requestId.startsWith(idPrefix) || !/^[0-9a-f]{64}$/.test(requestId.slice(idPrefix.length))) return null;

  let model = native?.model ?? receipt.receipt?.model ?? receipt.model;
  if (source.workflow_fact_sha256 != null) {
    const expected = workflowFactDigest({ task, accountScope, inputSha256: sha256Hex(canonicalJson(input)), requestId, model, result });
    if (expected !== source.workflow_fact_sha256) return null;
  } else if (savedContext) {
    if (canonicalWorkflowTaskName(savedContext.task) !== canonicalTask || savedContext.logical_request_id !== requestId) return null;
    const saved = canonicalJson(savedContext.input);
    const descriptor = workflowReceiptTask(canonicalTask);
    const matches = descriptorRequestBuilders(descriptor).some(build => {
      const frozen = receiptBuilderInput(task, input, descriptor, build);
      if (saved === canonicalJson(frozen)) return true;
      try { return saved === canonicalJson(batchValidationInput(frozen, build(frozen, options))); }
      catch (error) { if (error instanceof TypeError) return false; throw error; }
    });
    if (!matches) return null;
  } else if (!hasAdmittedCardReceipt(receiptLedger, form, task, input, outputSha, accountScope)) {
    const matchedModel = historicSubmissionModel(requestTask, input, options, requestId, accountScope, packet.custom_id == null);
    if (!matchedModel) return null;
    model ??= matchedModel;
  }
  // These receipts contain derived provenance fields. Recompute them from the
  // original input; only the actual provider schema belongs in the parser.
  const wire = extractWirePayload(result, workflowReceiptTask(canonicalTask));
  let archived = false;
  if (canonicalTask === 'return-cause-diagnosis' || canonicalTask === 'review-judge') {
    const prepared = prepareWorkflowTaskRequest(task, input, options);
    archived = prepared.usesArchivedInput(source.logical_request_id ?? requestId, accountScope, requestTask);
  }
  let parsed;
  if (native) {
    const recorded = parseWorkflowTaskResult(task, JSON.parse(native.raw_receipt_json), input, { archived });
    // An admitted v1 packet may already contain the normalized route. Its original
    // provider output can reproduce that result exactly even when a v1 wire projection drops it.
    const expected = canonicalJson(recorded);
    if (canonicalJson(result) !== expected && canonicalJson(parseWorkflowTaskResult(task, wire, input, { archived })) !== expected) return null;
    parsed = recorded;
  } else parsed = parseWorkflowTaskResult(task, wire, input, { archived });
  const line = { input, result: parsed, receipt_sha256: outputSha, model };
  // V5 used one value for both unresolved blockers and factory questions.
  // A separate owner decision can clarify only that exact prior request.
  if (canonicalTask === 'rights-prescreen') {
    const reused = packet.custom_id != null && source.reused_from_ledger === true;
    const originalId = reused ? source.logical_request_id : requestId;
    const prepared = prepareWorkflowTaskRequest(task, input, options);
    // Product photos alone did not ask the pre-V7 screener for an image/text ruling.
    if (input.images?.length && workflowLogicalRequestId(task, prepared.input, prepared.request, accountScope) === originalId) {
      line.reviewedDesignImages = true;
    }
    if (!form?.spec_sha256 || input.spec_sha256 !== form.spec_sha256 || !parsed.output?.remaining_checks) return line;
    for (const build of prepared.archivedRequests.toReversed()) {
      const request = build(prepared.input);
      if (request.text.format.name !== 'rights_and_compliance_prescreener_v5') continue;
      if (workflowLogicalRequestId(task, prepared.input, request, accountScope) === originalId) {
        line.owner_sample_check_sha256 = sha256Hex(canonicalJson({
          logical_request_id: originalId, custom_id: reused ? null : packet.custom_id ?? null, output: parsed.output,
        }));
        const decision = ownerSampleChecks?.[line.owner_sample_check_sha256];
        if (decision?.form_id === form.form_id && decision.spec_sha256 === form.spec_sha256) {
          line.ownerSampleChecks = decision;
        }
      }
      break;
    }
  }
  return line;
}

export function boundContactSheets(packet, input, listings, receipt, baseDir, { db, allowMetadata = false, evidenceReader = new CanonicalEvidenceReader(baseDir) } = {}) {
  if (!verifiedWorkflowReceipt(packet, receipt, baseDir, evidenceReader)) return false;
  const images = packet.sheet_files?.map(file =>
    'data:image/png;base64,' + readFileSync(resolve(baseDir, file)).toString('base64')) ??
    resolveWorkflowImages({ sheet_images: packet.sheet_images }, baseDir, { db }).sheet_images ?? [];
  if (!Array.isArray(images) || (!images.length && !allowMetadata) ||
      (images.length && images.length !== Math.ceil(listings.length / MAX_CONTACT_SHEET_TILES))) return false;
  const candidates = listings.map((row, i) => ({ ...row, candidate_id: row.candidate_id ?? row.asin ?? row.id,
    ...(images.length ? { tile_index: row.tile_index ?? row.idx ?? i % MAX_CONTACT_SHEET_TILES + 1 } : {}) }));
  const buildParams = {
    candidates,
    targetSpec: input.target_spec,
    imageDetail: packet.detail ?? 'high',
    ...(images.length > 1 ? { contactSheetDataUrls: images } : { contactSheetDataUrl: images[0] ?? null }),
  };
  let versions;
  try { versions = stage1DecisionBuilders(buildParams); } catch { return false; }
  return [versions.current, versions.split, versions.combined].some(build => {
    let requests;
    try { requests = build(); } catch { return false; }
    return requests.length === receipt.receipts?.length && requests.every((request, i) => {
      const row = receipt.receipts[i];
      if (row?.status !== 'completed' || !(row.content_status === 'usable' || allowMetadata && row.content_status === 'refused')) return false;
      if (row.logical_request_id === workflowLogicalRequestId('luna-triage', input, request, packet.account_scope)) return true;
      const prior = build === versions.current && previousPeerTriageRequest(request);
      if (prior && row.logical_request_id === workflowLogicalRequestId('luna-triage', input, prior, packet.account_scope)) return true;
      if (typeof row.logical_request_id !== 'string' || !row.logical_request_id.startsWith('cli-triage-') ||
          images.length > 1 || !legacyWireBindsWorkflow(input, request) ||
          (images.length && !images[0].startsWith('data:image/png;base64,'))) return false;
      const legacyId = legacyLunaTriageId({ accountScope: packet.account_scope, candidates, input, detail: packet.detail ?? 'high',
        sheetBytes: images.map(url => Buffer.from(url.slice('data:image/png;base64,'.length), 'base64')) });
      return row.logical_request_id === legacyId + '-chunk-' + (i + 1);
    });
  });
}

export function* peerMatchPackets(proof, baseDir, evidenceReader = new CanonicalEvidenceReader(baseDir)) {
  for (const packet of proof.spec_matches ?? []) {
    if (!packet.pack_file) {
      yield { packet, directory: baseDir };
      continue;
    }
    const file = resolve(baseDir, packet.pack_file);
    const directory = dirname(file);
    const bundle = evidenceReader.readJson(file);
    for (const item of bundle.packets ?? []) {
      const inputFile = resolve(directory, item.input_file);
      const { input_file, ...rest } = item;
      yield { packet: { ...rest, input: evidenceReader.readJson(inputFile) }, directory, inputBaseDir: dirname(inputFile) };
    }
  }
}

function checkedDateRisk(listing, decision, digest) {
  const declared = listing.strong_date_dependency === true || listing.strict_holiday_disposable === true;
  if (!declared && !(decision?.gate0_status === 'allowed' && !decision.gate0_refused &&
      !decision.needs_terra_gate0_confirmation && decision.gate0_holiday_disposable_probability === 0)) return null;
  return { value: declared, unit: 'boolean', evidence: [digest] };
}

// A discovered ASIN need not appear in the subsequent comparable search. Only reuse its own
// signed intake decision in this batch. Never transfer a peer's result to the target.
function intakeDateCheck(ledger, batchId, asin) {
  if (!batchId || !asin || !ledger?._hasTable?.('selection_wave_artifacts')) return null;
  const rows = ledger.db.prepare(`SELECT wave_id, artifact_json FROM selection_wave_artifacts
    WHERE batch_id=? AND step='Stage1Decisions' AND instr(artifact_json,?)>0 ORDER BY rowid DESC`).iterate(batchId, asin);
  for (const row of rows) {
    const { status, receipt: packet, base_dir: dir } = readCardArtifact(ledger.db, row.artifact_json);
    if (status !== 'verified' || !packet || !dir) continue;
    const reader = new CanonicalEvidenceReader(dir);
    const input = artifact(packet, 'input', dir, reader);
    const receipt = artifact(packet, 'receipt', dir, reader);
    const listings = Array.isArray(input) ? input : input?.candidates ?? input?.listings ?? input?.items;
    if (!Array.isArray(listings) || (input.wave_id && input.wave_id !== row.wave_id)) continue;
    const index = listings.findIndex(item => asinOf(item.asin ?? item.candidate_id) === asin);
    if (index < 0) continue;
    const decision = receipt?.triage?.items?.[index];
    if (asinOf(decision?.candidate_id) !== asin || receipt.status !== 'ready' || receipt.content_status !== 'usable' ||
        !boundContactSheets(packet, input, listings, receipt, dir, { allowMetadata: true, db: ledger.db, evidenceReader: reader })) return null;
    return checkedDateRisk(listings[index], decision, sha256Hex(canonicalJson(receipt)));
  }
  return null;
}

function matchPeerCohort(proof, rows, form, baseDir, receiptLedger, preExcludedAsins, evidenceReader, physicalExclusions) {
  const selected = new Set(), excluded = new Set(), uncertain = new Set(), inspected = new Set(), zoom = new Set();
  const dateChecks = new Map();
  const q31Selected = new Set(), flexiblePricing = new Set(), priceOnly = new Set();
  const substitutes = new Set();
  const preExcluded = new Set([...(preExcludedAsins ?? [])].map(asinOf).filter(Boolean));
  const subFormByAsin = new Map();
  let offset = 0;
  let complete = rows.length > 0;
  for (const packet of proof.stage1_sheets ?? []) {
    const input = artifact(packet, 'input', baseDir, evidenceReader);
    const receipt = artifact(packet, 'receipt', baseDir, evidenceReader);
    const listings = input?.listings ?? input?.candidates;
    const results = receipt?.triage?.items;
    if (!Array.isArray(listings) || !listings.length || !Array.isArray(results) ||
        results.length !== listings.length || !matchesForm(input, form) ||
        receipt.status !== 'ready' || receipt.content_status !== 'usable' ||
        !boundContactSheets(packet, input, listings, receipt, baseDir, { evidenceReader, db: receiptLedger?.db })) {
      complete = false;
      continue;
    }
    const byId = new Map(results.map(row => [asinOf(row.candidate_id), row]));
    const sheetDigest = sha256Hex(canonicalJson(receipt));
    for (const [index, listing] of listings.entries()) {
      const asin = asinOf(listing.asin ?? listing.candidate_id);
      const row = byId.get(asin);
      const tile = index % MAX_CONTACT_SHEET_TILES + 1;
      const expectedSheet = Math.floor(index / MAX_CONTACT_SHEET_TILES) + 1;
      if (!asin || inspected.has(asin) || asin !== asinOf(rows[offset + index]?.asin) ||
          row?.sheet_index !== expectedSheet || row.tile_index !== tile ||
          (listing.tile_index != null && listing.tile_index !== tile)) {
        complete = false;
        continue;
      }
      inspected.add(asin);
      const dateCheck = checkedDateRisk(listing, row, sheetDigest);
      if (dateCheck) dateChecks.set(asin, dateCheck);
      if (preExcluded.has(asin)) {
        excluded.add(asin);
        continue;
      }
      if (row.gate0_status === 'prohibited' || row.gate0_status === 'skipped_red_ocean' ||
          ['different_mechanism', 'accessory_or_consumable_decoy'].includes(row.visual_cluster)) excluded.add(asin);
      else if (row.gate0_status === 'allowed' && !row.gate0_refused &&
          ['exact_peer', 'unclear_needs_zoom'].includes(row.visual_cluster)) zoom.add(asin);
      else complete = false;
    }
    offset += listings.length;
  }
  // Stage-one decoys and explicit removals apply to every use. A later
  // retail-set mismatch can still supply demand for a buying substitute.
  const nonSubstitutes = new Set([...excluded, ...preExcluded]);
  const matched = new Set();
  const visualByAsin = new Map();
  const physicalFlags = new Map();
  const targetFormId = form?.form_id ? String(form.form_id).trim() : null;
  const admitMatch = (asin, photos, result, mainPhoto) => {
    if (preExcluded.has(asin)) {
      excluded.add(asin);
      return;
    }
    if (!zoom.has(asin) || matched.has(asin) || !result || !mainPhoto || !Array.isArray(photos) || !photos.length ||
        photos.some(photo => typeof photo !== 'string' || !photo.startsWith('data:image/'))) {
      complete = false;
      return;
    }
    matched.add(asin);
    visualByAsin.set(asin, { prior_visual_verdict: result.verdict, prior_visual_reason: result.reason,
      main_image_ref: 'sha256:' + sha256Hex(Buffer.from(mainPhoto.split(',')[1], 'base64')) });
    if (typeof result.sub_form_id === 'string' && result.sub_form_id.trim()) {
      subFormByAsin.set(asin, result.sub_form_id.trim());
    }
    const role = result.variant_role ?? null;
    const hasDifferentSubForm = Boolean(
      targetFormId &&
      typeof result.sub_form_id === 'string' &&
      result.sub_form_id.trim() &&
      result.sub_form_id.trim() !== targetFormId
    );
    const wrongSubForm = hasDifferentSubForm && !['pure_color_sibling', 'target_complete_kit'].includes(role);
    const flexible = ['approximate_match', 'functional_comparable'].includes(result.verdict);
    const q31Comparable = result.comparable_for_q31 === true;
    const differentSubForm = role === 'size_or_bundle_variant' || wrongSubForm;
    const decoy = ['accessory_or_refill_decoy', 'unrelated_hijack'].includes(role);
    const mismatch = result.verdict === 'mismatch';
    // A signed physical correction rules out this price and package. A separate
    // buying-substitute judgment survives. Older peers lacking one stay uncertain.
    const disputed = physicalExclusions.has(asin);
    const demand = decoy ? false : result.comparable_for_demand ?? (disputed ? 'unknown' : mismatch ? false : result.comparable_for_q31);
    if (demand === true) substitutes.add(asin);
    if (demand === false) nonSubstitutes.add(asin);
    if (decoy || mismatch) excluded.add(asin);
    else if (result.verdict === 'unknown') uncertain.add(asin);
    else {
      const price = result.comparable_for_price ?? (differentSubForm ? false : result.comparable_for_q31);
      const physical = !differentSubForm && result.verdict !== 'functional_comparable' &&
        (result.comparable_for_package ?? (q31Comparable && !flexible)) === true;
      if (q31Comparable && demand === true) q31Selected.add(asin);
      if (disputed) return;
      if (price === true) selected.add(asin);
      if (price === true && demand !== true) priceOnly.add(asin);
      if (flexible || differentSubForm) flexiblePricing.add(asin);
      if (physical) {
        const { contains_wood_or_bamboo, contains_magnet, fba_rate_card_family } = result;
        physicalFlags.set(asin, { contains_wood_or_bamboo, contains_magnet, fba_rate_card_family });
      }
      if (price === 'unknown') uncertain.add(asin);
      if (demand === false && price === false && !physical) excluded.add(asin);
    }
  };
  for (const { packet, directory, inputBaseDir } of peerMatchPackets(proof, baseDir, evidenceReader)) {
    const line = readSelectionWorkflowLine(packet, ['spec-matcher', 'spec-matcher-pack'], { form, baseDir: directory, inputBaseDir, receiptLedger, evidenceReader });
    if (!line) { complete = false; continue; }
    if (line.result.contract === 'SpecMatcherPack') {
      const byAsin = new Map(line.result.matches.map(row => [row.asin, row]));
      for (const peer of line.input.peers) {
        admitMatch(peer.asin, specMatcherImages(line.input, peer), byAsin.get(peer.asin), specMatcherPeerPhoto(line.input, peer));
      }
    } else {
      admitMatch(asinOf((line.input.peer_listing ?? line.input.subject_spec)?.asin),
        specMatcherImages(line.input), line.result, specMatcherPeerPhoto(line.input));
    }
  }
  for (const asin of [...preExcluded, ...physicalExclusions]) excluded.add(asin);
  return {
    selected,
    q31Selected, substitutes, nonSubstitutes,
    dateChecks,
    visualByAsin,
    physicalFlags,
    flexiblePricing,
    priceOnly,
    excluded,
    uncertain,
    subFormByAsin,
    complete: complete && inspected.size === rows.length && matched.size === zoom.size,
  };
}

function extractDataNoticeDate(raw, rawMeta = null) {
  const notice = raw?.data_notice ?? rawMeta?.data_notice;
  if (typeof notice === 'string') return notice.match(/\b\d{4}-\d{2}-\d{2}\b/g)?.at(-1) ?? null;
  return toUsSiteCalendarDate(notice?.data_date) ?? null;
}

function selectedBids(line, entry, payloads, baseDir, { window = null, ledger = null } = {}) {
  if (!line) return null;
  const { main_entries, long_tail_opportunistic_terms, evidence_refs, ...scope } = line.result;
  const refDir = resolve(baseDir, entry.selection_evidence.main_purchase_entry.receipt_ref_dir ?? '.');
  const boundOriginals = new Set();
  const sellerLookups = new Set();
  const observed = line.input.reverse_receipts.flatMap(source => {
    const bound = payloads.find(record => [record.canonicalSha, record.rawFileSha].includes(source.receipt_ref) ||
      resolveReceiptFile(baseDir, record.source_id) === resolveReceiptFile(refDir, source.receipt_ref));
    if (bound) boundOriginals.add(bound);
    const raw = bound?.body;
    const rawMeta = isPlainObject(raw?.data) ? raw.data : raw;
    const rawItems = Array.isArray(raw?.items) ? raw.items : (Array.isArray(rawMeta?.items) ? rawMeta.items : null);
    const rawAssessments = source.provider === 'sif' && (raw?.currency ?? rawMeta?.currency ?? 'USD') === 'USD'
      ? (Array.isArray(raw?.assessments) ? raw.assessments : (Array.isArray(rawMeta?.assessments) ? rawMeta.assessments : null))
      : null;
    const noticeDate = extractDataNoticeDate(raw, rawMeta);
    const period = raw?.dataMonth ?? rawMeta?.dataMonth ?? raw?.month ?? rawMeta?.month ?? source.dataMonth ??
      raw?.periodEnd ?? rawMeta?.periodEnd ?? source.periodEnd ?? noticeDate ?? 'latest_30_days';
    const observedByTerm = rawItems
      ? new Map(rawItems.filter(row => row.resultStatus !== 'no_data').map(row =>
        [normalizeQueryKey(row.keyword ?? row.query), row]))
      : rawAssessments
        ? new Map(rawAssessments.map(row => [normalizeQueryKey(row.keyword ?? row.query), row]))
        : null;
    return source.terms.map(row => {
      const original = observedByTerm?.get(normalizeQueryKey(row.query));
      // Require connector-backed raw receipt binding to establish monthly search volume; never launder unbound LLM input numbers.
      // Note: SIF `supporting_signals.search_volume` is weekly ABA volume and must never be treated as `monthly_searches`.
      let volume;
      if (bound && original && !rawAssessments) {
        const hasExplicitVolumeField = 'searchVolume' in original || 'monthly_searches' in original || 'searches' in original;
        volume = hasExplicitVolumeField
          ? [original.searchVolume, original.monthly_searches, original.searches].find(value => finite(value) && value >= 0)
          : [row.searchVolume, row.monthly_searches, row.searches].find(value => finite(value) && value >= 0);
      }
      const exactPpc = original?.ppc?.exact;
      if (source.provider === 'sellersprite' && original && (exactPpc != null || original.bid_status === 'unbid')) sellerLookups.add(normalizeQueryKey(row.query));
      const boundSignals = rawAssessments
        ? (bound && isPlainObject(original?.supporting_signals) ? original.supporting_signals : undefined)
        : row.supporting_signals;
      return {
        ...row,
        ...(rawAssessments ? { supporting_signals: boundSignals, sif_row: undefined } : {}),
        ...(exactPpc && finite(exactPpc.value) ? { exact_bid_usd: exactPpc.value } : {}),
        ...(exactPpc && finite(exactPpc.min) ? { minExactPpc: exactPpc.min } : {}),
        ...(exactPpc && finite(exactPpc.max) ? { maxExactPpc: exactPpc.max } : {}),
        monthly_searches: volume ?? null,
        provider: source.provider,
        volume_period: String(period).split('T')[0],
      };
    });
  });

  const mainTermByKey = new Map(main_entries.map(term => [normalizeQueryKey(term), term]));
  const extraEvidenceRefs = [];
  const supplements = [];
  for (const record of payloads) {
    if (boundOriginals.has(record)) continue;
    const { source_id, payload, body = unwrapMcpEnvelope(payload), canonicalSha, rawFileSha, bodySha } = record;
    const bodyMeta = isPlainObject(body?.data) ? body.data : body;
    if (bodyMeta?.channel === 'ss_web' && bodyMeta.currency === 'USD' && bodyMeta.marketplace === 'US' &&
        (!window || window.includes(toUsSiteCalendarDate(bodyMeta.observed_at))) &&
        !hasEnvelopeFailureMarkers(payload) && Array.isArray(bodyMeta.items)) {
      for (const row of bodyMeta.items) {
        const query = mainTermByKey.get(normalizeQueryKey(row?.query ?? row?.keyword));
        if (!query || row.match_type !== 'exact' || !['down_only', 'fixed'].includes(row.strategy)) continue;
        supplements.push({ query, ss_channel: 'ss_web', ss_strategy: row.strategy, exact_bid_usd: row.exact_bid_usd,
          provider: 'sellersprite', bid_status: row.bid_status });
        extraEvidenceRefs.push(source_id);
      }
      continue;
    }
    const assessments = Array.isArray(body?.assessments) ? body.assessments
      : (Array.isArray(bodyMeta?.assessments) ? bodyMeta.assessments : null);
    if (!assessments || hasEnvelopeFailureMarkers(payload) || (body?.currency ?? bodyMeta?.currency ?? 'USD') !== 'USD') continue;
    const bindings = requestBindings({ raw: payload, body, canonicalSha, rawFileSha, bodySha },
      'sif', ['market_assess_keyword_promotion'], ledger);
    const admitted = currentRequestBindings(bindings, window);
    if (bindings.length && !admitted.length) continue;
    if (admitted.some(({ params }) => String(params?.country ?? params?.marketplace ?? 'US').toUpperCase() !== 'US')) continue;
    const noticeDate = extractDataNoticeDate(body, payload);
    const ledgerDay = latestObservations(admitted, binding => binding.day)[0]?.day;
    const obsDay = toUsSiteCalendarDate(noticeDate ?? ledgerDay);
    if (window && obsDay && !window.includes(obsDay)) continue;
    let matchedAny = false;
    for (const assessment of assessments) {
      const mainTerm = mainTermByKey.get(normalizeQueryKey(assessment?.keyword ?? assessment?.query));
      if (!mainTerm || !isPlainObject(assessment?.supporting_signals)) continue;
      supplements.push({
        query: mainTerm,
        supporting_signals: assessment.supporting_signals,
        monthly_searches: null,
        provider: 'sif',
        volume_period: obsDay ?? 'latest_30_days',
      });
      matchedAny = true;
    }
    if (matchedAny && source_id) extraEvidenceRefs.push(source_id);
  }

  const periodKey = value => calendarMonthWindow(value)?.key ?? value;
  const periodRank = value => {
    const month = calendarMonthWindow(value);
    if (month) return `1:${month.end}`;
    const day = toUsSiteCalendarDate(value);
    if (day) return `1:${day}`;
    return `0:${String(value ?? '')}`;
  };
  const groups = main_entries.map(term => observed.filter(row => normalizeQueryKey(row.query) === normalizeQueryKey(term)));
  const measured = groups.map(rows => rows.filter(row => finite(row.monthly_searches)).map(row => periodKey(row.volume_period)));
  const periods = [...new Set(measured.flat())];
  const common = latestObservations(periods.filter(period => measured.every(group => group.includes(period))), periodRank)[0] ??
    (periods.length === 1 ? periods[0] : null);
  const hasExplicitCommonPeriod = entry.cpc_common_period != null;
  const volumePeriod = !hasExplicitCommonPeriod && common == null ? null : periodKey(entry.cpc_common_period ?? common);
  const weighted = groups.flatMap((rows, index) => {
    const matches = volumePeriod == null
      ? latestObservations(rows, row => periodRank(row.volume_period))
      : rows.filter(row => periodKey(row.volume_period) === volumePeriod ||
          (!hasExplicitCommonPeriod && row.provider === 'sif' && row.monthly_searches == null && isPlainObject(row.supporting_signals)));
    return matches.length ? matches : [{ query: main_entries[index] }];
  });
  const mergedEvidence = [...new Set([...evidence_refs, ...extraEvidenceRefs])];
  const queries = [...weighted, ...supplements];
  const plan = extractSifThreeTierBidPlan({ ...scope, selected: true, queries, evidence: mergedEvidence, volume_period: volumePeriod });
  for (const bid of plan.entries) {
    if (bid.sellersprite || bid.sif || bid.all_tiers_exhausted) continue;
    const key = normalizeQueryKey(bid.query);
    const rows = queries.filter(row => normalizeQueryKey(row.query) === key);
    const checkedSif = rows.some(row => row.provider === 'sif' && row.supporting_signals?.cpc_fixed_exact === null &&
      row.supporting_signals.cpc_raise_exact === null);
    const checkedWeb = rows.some(row => row.ss_channel === 'ss_web' && row.bid_status === 'unbid');
    if (sellerLookups.has(key) && checkedSif && checkedWeb) bid.all_tiers_exhausted = true;
    else if (!checkedSif) bid.needs_sif = true;
  }
  const coverage = entry.selection_evidence.bid_coverage;
  if (coverage && Array.isArray(coverage.missing_queries)) {
    plan.coverage = { representative: coverage.representative, reason: coverage.reason, missing_queries: coverage.missing_queries, evidence: mergedEvidence };
  }
  plan.long_tail_opportunistic_terms = long_tail_opportunistic_terms.map(query => ({ query }));
  return plan;
}

// A public grant number is a lead for this specification. Only the existing
// signed visual comparison can establish that the grant covers its design.
export function readPublicDesignPrescreen(entry, form, baseDir, evidenceReader = new CanonicalEvidenceReader(baseDir)) {
  const patents = [];
  for (const packet of entry.selection_evidence?.public_design_patents ?? []) {
    const input = artifact(packet, 'input', baseDir, evidenceReader);
    if (!input || !matchesForm(input, form)) continue;
    const receipt = artifact(packet, 'receipt', baseDir, evidenceReader);
    const digest = verifiedWorkflowReceipt(packet, receipt, baseDir, evidenceReader);
    if (!digest || !URL.canParse(receipt.patent_url)) continue;
    const url = new URL(receipt.patent_url);
    if (url.protocol !== 'https:' || url.username || url.password) continue;
    let publication;
    if (url.hostname === 'patents.google.com') publication = /^\/patent\/(USD\d{5,8}S1?)(?:\/[^/]+)?\/?$/i.exec(url.pathname)?.[1];
    if (url.hostname === 'image-ppubs.uspto.gov') publication = /^\/dirsearch-public\/print\/downloadPdf\/(D\d{5,8})$/i.exec(url.pathname)?.[1];
    if (!publication) continue;
    const sourceId = normalizeUsDesignPatentId(publication);
    const claimedId = receipt.canonical_id ?? receipt.patent_id;
    if (!sourceId.google_candidates.includes(claimedId)) continue;
    const status = receipt.legal_status_hint ?? 'unknown';
    const next = ['expired', 'abandoned'].includes(status) ? 'record_inactive_grant' :
      status === 'active' ? 'compare_official_views' : 'verify_grant_status';
    const observed = patentObservationDay(receipt);
    patents.push({ patent_id: claimedId, patent_url: url.origin + url.pathname, ...(observed && { observed_at: observed }),
      legal_status_hint: status, receipt_sha256: digest, next_action: next });
  }
  return latestPublicDesignGrants(patents);
}

function normalizeTriStateFlag(value) {
  if (value === true || value === 1 || value === 'yes') return true;
  if (value === false || value === 0 || value === 'no') return false;
  return null;
}

function catalogMaterialFlags(node) {
  const attributes = node?.attributes;
  const usValues = key => (Array.isArray(attributes?.[key]) ? attributes[key] : [])
    .filter(row => !row?.marketplace_id || row.marketplace_id === 'ATVPDKIKX0DER')
    .map(row => row?.value);
  const materials = usValues('material').map(value => String(value).trim().toLowerCase());
  const wood = materials.includes('wood') || materials.includes('bamboo');
  return {
    contains_wood_or_bamboo: wood || usValues('contains_wood_or_bamboo').map(normalizeTriStateFlag).find(v => v != null),
    contains_magnet: materials.includes('magnet') ||
      [...usValues('contains_magnet'), ...usValues('contains_magnets')].map(normalizeTriStateFlag).find(v => v != null),
  };
}

function resolveMaterialAndFeeFlags(entry, form, catalogRaw, calibration, observations) {
  const candidate = entry.candidate ?? entry;
  const physical = { ...candidate.physical_spec, ...entry.physical_spec, ...entry.form?.physical_spec };
  const sources = [entry, entry.form, candidate, candidate.operations, form, physical, calibration, ...observations].filter(Boolean);
  const pickBool = keys => {
    const values = sources.flatMap(source => keys.map(key => normalizeTriStateFlag(source[key])));
    if (values.includes(true)) return true;
    return values.includes(false) ? false : null;
  };
  const explicitWoodOrMag = pickBool(['is_wood_or_magnetic']);
  const containsWood = pickBool(['contains_wood_or_bamboo', 'is_solid_wood']);
  const containsMagnet = pickBool(['contains_magnet', 'contains_magnets']);
  let isWoodOrMagnetic = false;
  let woodOrMagnetStatus = 'unknown';
  if (explicitWoodOrMag === true || containsWood === true || containsMagnet === true) {
    isWoodOrMagnetic = true;
    woodOrMagnetStatus = 'verified_true';
  } else if (explicitWoodOrMag === false || (containsWood === false && containsMagnet === false)) {
    isWoodOrMagnetic = false;
    woodOrMagnetStatus = 'verified_false';
  }

  const families = sources.map(source => source.fba_rate_card_family).filter(value => value && value !== 'unknown');
  let rateCardFamily = families.find(value => value !== 'standard') ?? families[0] ?? null;
  let isDangerousGoods = pickBool(['is_dangerous_goods']) ?? (rateCardFamily === 'dangerous_goods' ? true : null);
  let isApparel = pickBool(['is_apparel']) ?? (rateCardFamily === 'apparel' ? true : null);
  let isShoes = pickBool(['is_shoes']) ?? (rateCardFamily === 'shoes' ? true : null);
  const isApparelOrShoes = pickBool(['is_apparel_or_shoes']) ?? ((isApparel === true || isShoes === true) ? true : null);
  if (!rateCardFamily) {
    if (isDangerousGoods === true) rateCardFamily = 'dangerous_goods';
    else if (isApparel === true) rateCardFamily = 'apparel';
    else if (isShoes === true) rateCardFamily = 'shoes';
  }
  const catalog = catalogRaw && unwrapMcpEnvelope(catalogRaw);
  const hazmatAttr = catalog?.attributes?.batteries_required?.[0]?.value === true &&
    catalog?.attributes?.hazmat?.[0]?.value != null;
  if (isDangerousGoods === null && hazmatAttr) isDangerousGoods = true;

  return {
    material: physical.material ?? entry.form?.grade_or_material ?? form?.grade_or_material,
    kaiqi_product_classes: physical.kaiqi_product_classes ?? entry.form?.kaiqi_product_classes ?? entry.kaiqi_product_classes,
    is_wood_or_magnetic: isWoodOrMagnetic,
    contains_wood_or_bamboo: containsWood,
    contains_magnet: containsMagnet,
    wood_or_magnet_status: woodOrMagnetStatus,
    fba_rate_card_family: rateCardFamily,
    ...(isDangerousGoods !== null ? { is_dangerous_goods: isDangerousGoods } : {}),
    ...(isApparel !== null ? { is_apparel: isApparel } : {}),
    ...(isShoes !== null ? { is_shoes: isShoes } : {}),
    ...(isApparelOrShoes !== null ? { is_apparel_or_shoes: isApparelOrShoes } : {}),
  };
}

export function readSelectionEvidence(entry, form, baseDir, asOfDate = entry.as_of_date ?? toUsSiteCalendarDate(new Date().toISOString()) ?? new Date().toISOString().slice(0, 10),
  registered = null, receiptLedger = null, { payloads, batchId = null, observationWindow = null, excludedPeerAsins = null,
    physicalExclusions = new Set(), evidenceReader = new CanonicalEvidenceReader(baseDir) } = {}) {
  const proof = entry.selection_evidence ?? {};
  const main = readSelectionWorkflowLine(proof.main_purchase_entry, 'main-purchase-entry', { form, baseDir, receiptLedger, evidenceReader });
  const marketObservation = readSelectionWorkflowLine(proof.market_observation,
    ['market-observation', 'market-observation-judge'], { form, baseDir, receiptLedger, evidenceReader });
  const window = trailing30DayWindow(asOfDate);
  const search = readComparableSearch(entry.demand_pages, evidenceReader, registered, receiptLedger, window);
  const rawRows = search.pages.flatMap(page => page.items ?? []);
  const subFormDefs = entry.sub_form_definitions ?? entry.demand_pages?.sub_form_definitions;
  const rows = Array.isArray(subFormDefs) && subFormDefs.length > 0 && form?.form_id
    ? (splitSearchPageSubForms(rawRows, subFormDefs).sub_forms.find(sf => sf.sub_form_id === form.form_id)?.items ?? rawRows)
    : rawRows;
  const rawPayloads = payloads?.map(row => Object.hasOwn(row, 'body') ? row : {
    ...row, body: unwrapMcpEnvelope(row.payload), canonicalSha: row.canonicalSha ?? row.canonical_payload_sha256,
    rawFileSha: row.rawFileSha ?? row.source_sha256,
  }) ?? (entry.raw_receipt_files ?? []).map(file => evidenceReader.read(file));
  const priceSources = new Map();
  const offerSources = new Map();
  const ratingObservations = [];
  for (const page of search.pages) for (const row of page.items ?? []) offerSources.set(row, page.receipt_sha256);
  const keepaHistory = extractKeepaFactsByAsinFromPayloads(rawPayloads, { asOfDate, listings: rows, observationWindow,
    priceSources, offerSources, ratingObservations });
  const preExcluded = excludedPeerAsins ?? entry.excluded_peer_asins ?? null;
  const visualRows = [...new Map(rows.map(row => [asinOf(row.asin), row])).values()];
  const peers = matchPeerCohort(proof, visualRows, form, baseDir, receiptLedger, preExcluded, evidenceReader, physicalExclusions);
  const targetSubFormAsins = rows !== rawRows
    ? new Set(rows.map(row => asinOf(row.asin)).filter(Boolean))
    : null;
  const siblingSubFormAsins = targetSubFormAsins
    ? rawRows.map(row => asinOf(row.asin)).filter(asin => asin && !targetSubFormAsins.has(asin))
    : [];
  const excludedFromDemand = new Set([...peers.nonSubstitutes, ...siblingSubFormAsins]);
  const mixedFamilies = new Set(rawRows.filter(row => excludedFromDemand.has(asinOf(row.asin))).map(familyOf));
  const demand = search.demand({ ...entry.demand_pages, evidence: search.pages.map(page => page.evidence_ref),
    excluded_asins: [...excludedFromDemand], comparable_asins: peers.substitutes,
    uncertain_asins: rows.map(row => asinOf(row.asin)).filter(asin => !peers.substitutes.has(asin) && !excludedFromDemand.has(asin)) });
  const listings = visualRows.filter(row => peers.selected.has(asinOf(row.asin))).map(row => {
    const { flexible_comparable_pricing: _unverifiedMatch, price_reference_only: _unverifiedPrice,
      parent_sales_pool_mixed_or_unexpanded: _unverifiedPool, ...listing } = row;
    // Only the checked comparison for this ASIN may describe the visual match.
    return { ...listing, prior_visual_reason: peers.visualByAsin.get(asinOf(row.asin))?.prior_visual_reason,
      ...(peers.flexiblePricing.has(asinOf(row.asin)) ? { flexible_comparable_pricing: true } : {}),
      ...(peers.priceOnly.has(asinOf(row.asin)) ? { price_reference_only: true } : {}),
      ...(mixedFamilies.has(familyOf(row)) ? { parent_sales_pool_mixed_or_unexpanded: true } : {}),
    };
  });
  const ratingCounts = supplementalRatingCounts(rawPayloads, peers.q31Selected, ratingObservations, window, receiptLedger);
  let marketObservationResult = currentMarketObservation(marketObservation, listings, keepaHistory, observationWindow, window);
  // A new sourcing day shifts the 90-day endpoints even when the observed series is identical.
  // Reuse the signed market judgment only if the raw curves reproduce it on its own observation day.
  const captured = marketObservation?.input.observed_at ?? marketObservation?.input.as_of_date;
  if (!marketObservationResult && captured && observationWindow?.containsObservation(captured, asOfDate)) {
    const day = observationWindow.observationDay(captured);
    if (day < asOfDate && listings.every(row => (keepaHistory.get(asinOf(row.asin))?.date_window?.through ?? day) <= day)) {
      const history = extractKeepaFactsByAsinFromPayloads(rawPayloads, { asOfDate: day, listings: rows, observationWindow });
      marketObservationResult = currentMarketObservation(marketObservation, listings, history, observationWindow, window);
    }
  }
  const declaredCalibration = entry.sp_api_calibration_inputs;
  const formAsin = asinOf(form.target_child_asin ?? entry.form?.target_child_asin ?? form.target_asin ?? entry.form?.target_asin);
  const entryAsin = asinOf(entry.target_asin ?? entry.target_child_asin ?? entry.candidate?.target_child_asin ?? entry.candidate?.target_asin);
  const declaredAsin = asinOf(declaredCalibration?.asin);
  const physicalCalibrationAsin = [formAsin, entryAsin, declaredAsin].find(asin =>
    eligiblePackageAsin(asin, peers) && !siblingSubFormAsins.includes(asin) &&
    (asin === formAsin || asin === entryAsin || peers.selected.has(asin))) ?? null;
  const preferredTarget = [formAsin, entryAsin, declaredAsin, (entry.candidate ?? entry).screening?.reference_price_usd?.target_variant_asin]
    .map(asinOf).find(asin => asin && !peers.excluded.has(asin) && !siblingSubFormAsins.includes(asin));
  const target = preferredTarget ?? asinOf(listings[0]?.asin);
  const physicalTarget = physicalCalibrationAsin ?? target;
  if (physicalTarget && !visualRows.some(row => asinOf(row.asin) === physicalTarget)) {
    const dateCheck = intakeDateCheck(receiptLedger, batchId, physicalTarget);
    if (dateCheck) peers.dateChecks.set(physicalTarget, dateCheck);
  }
  const targetIsPriceOnly = !eligiblePackageAsin(physicalTarget, peers);
  const calibration = !targetIsPriceOnly && declaredAsin === physicalTarget ? declaredCalibration : null;
  const catalogReceiptByAsin = new Map();
  const catalogItems = rawPayloads.flatMap(record => {
    if (registered && !registered.has(record.canonicalSha) && !registered.has(record.bodySha)) return [];
    if (isFailedOrEmptyRawReceipt(record.payload)) return [];
    const body = record.body?.catalogItemRaw ? unwrapMcpEnvelope(record.body.catalogItemRaw) : record.body;
    const nodes = collectCatalogItemNodes(body).filter(node => node?.asin &&
      (Array.isArray(node.dimensions) || node.attributes?.item_package_dimensions || node.attributes?.item_package_weight ||
       node.attributes?.material || node.attributes?.contains_magnet || node.attributes?.contains_magnets || node.attributes?.contains_wood_or_bamboo));
    for (const node of nodes) {
      const asin = asinOf(node.asin);
      if (!catalogReceiptByAsin.has(asin)) catalogReceiptByAsin.set(asin, new Set());
      if (record.canonicalSha) catalogReceiptByAsin.get(asin).add(record.canonicalSha);
    }
    return nodes;
  });
  const catalogRaw = targetIsPriceOnly ? null : catalogItems.find(row => asinOf(row.asin) === physicalTarget);
  const { leafPath, peerLeafPath, feeCategory } = selectionCategories(entry, form, listings, physicalTarget, catalogRaw,
    { calibration, targetIsPriceOnly });
  const packages = selectionPackages(visualRows, physicalCalibrationAsin ?? preferredTarget,
    keepaHistory, catalogItems, calibration, peers, proof.representative_package);
  const catalogLaunches = catalogSiteLaunches(rawPayloads);
  const ranking = readLeafRanking(entry, leafPath.at(-1), peers.q31Selected, evidenceReader, registered, receiptLedger, window, catalogLaunches);
  const categoryReport = findCategoryReport(rawPayloads, leafPath.at(-1), receiptLedger, window);
  const categoryReturn = categoryReturnForLeaf(leafPath, rawPayloads, record => {
    const bindings = requestBindings({ ...record, raw: record.payload }, 'sellersprite', ['category_demand_report'], receiptLedger);
    return currentRequestBindings(bindings, window)
      .filter(binding => !binding.tool || binding.tool === 'category_demand_report')
      .flatMap(({ params }) => params.node_paths ?? [params.categoryId]);
  });
  const substitutes = visualRows.filter(row => peers.substitutes.has(asinOf(row.asin)));
  const cohort = verticalNewcomerCohort(entry, { ranking, catalogLaunches, listings: substitutes, rows, marketObservationResult,
    node: leafPath.at(-1), date: asOfDate, window, demand, peers, rawPayloads, ledger: receiptLedger, ratingCounts });
  const physicalObservations = [...peers.physicalFlags.values()];
  for (const item of catalogItems) {
    const asin = asinOf(item.asin);
    if (peers.physicalFlags.has(asin) || (!targetIsPriceOnly && asin === physicalTarget)) {
      physicalObservations.push(catalogMaterialFlags(item));
    }
  }
  const materialAndFeeFlags = resolveMaterialAndFeeFlags(entry, form, catalogRaw, calibration, physicalObservations);
  return { main, bids: selectedBids(main, entry, rawPayloads, baseDir, { window, ledger: receiptLedger }), demand, peers, listings, target_child_asin: target, leafPath, peerLeafPath,
    physicalCalibrationAsin, feeCategory, catalogReceiptByAsin, ...packages,
    observationWindow, asOfDate, selected_quote_id: entry.selected_quote_id ?? entry.candidate?.selected_quote_id,
    keepaHistory, priceSources, marketObservationResult,
    marketRecheck: Boolean(marketObservation && listings.length && !marketObservationResult),
    public_design_patents: readPublicDesignPrescreen(entry, form, baseDir, evidenceReader),
    ...materialAndFeeFlags,
    q31: Boolean(ranking), complete_leaf_count: ranking?.complete_count ?? null,
    categoryReport, categoryReturn, cohort, ranking };
}


function categoryPath(value) {
  const parts = Array.isArray(value) ? value : String(value ?? '').split(/[:/>]/);
  return parts.map(part => String(part).trim()).filter(Boolean);
}

function selectionCategories(entry, form, listings, target, catalogRaw, { calibration, targetIsPriceOnly }) {
  const peerLeafPath = leafPathForPeer(target, listings, catalogRaw);
  const declaredPath = categoryPath(entry.target_category_path ?? form.target_category_path ?? entry.form?.target_category_path ??
    form.leaf_node_path ?? entry.form?.leaf_node_path);
  const intended = categoryPath(entry.target_leaf_node ?? form.target_leaf_node ?? entry.form?.target_leaf_node);
  let leafPath = declaredPath.length || targetIsPriceOnly ? declaredPath : peerLeafPath;
  if (intended.length && leafPath.at(-1) !== intended.at(-1)) {
    leafPath = peerLeafPath.at(-1) === intended.at(-1) ? peerLeafPath : intended;
  }
  if (leafPath.length === 1 && peerLeafPath.length > 1 && peerLeafPath.at(-1) === leafPath[0]) leafPath = peerLeafPath;
  const peer = targetIsPriceOnly ? null : listings.find(row => asinOf(row.asin) === target);
  const catalog = unwrapMcpEnvelope(catalogRaw);
  const us = row => row.marketplaceId === 'ATVPDKIKX0DER';
  const productType = catalog?.productTypes?.find(us)?.productType ?? catalog?.summaries?.find(us)?.productType;
  const labels = [
    form.canonical_fee_category,
    entry.canonical_fee_category,
    entry.form?.canonical_fee_category,
    entry.fee_category,
    form.fee_category,
    calibration?.fee_category,
    declaredPath[0],
    entry.rootCategoryLabel,
    form.rootCategoryLabel,
    peer?.rootCategoryLabel,
    categoryPath(peer?.nodeLabelPath ?? peer?.categoryPath)[0],
    catalog?.salesRanks?.find(us)?.ranks?.[0]?.title,
    productType,
  ];
  const feeCategory = labels.map(label => lookupVerified2027ReturnThreshold(label)?.canonical).find(Boolean);
  return { leafPath, peerLeafPath, feeCategory };
}

function eligiblePackageAsin(asin, peers) {
  if (!ASIN_EXACT_RE.test(asin) || peers.excluded.has(asin)) return false;
  return !peers.visualByAsin.has(asin) || peers.physicalFlags.has(asin);
}

function selectionPackages(listings, target, keepaHistory, catalogItems, calibration, peers, choice) {
  const catalogPackages = extractSpApiPeerPackagesFromRawPayloads(catalogItems, {
    expected_package_quantity: calibration?.expected_package_quantity,
  });
  const catalogByAsin = new Map(catalogPackages.map(pkg => [asinOf(pkg.asin), pkg]));
  const matched = new Map();
  const packagePeerAsins = new Set();
  for (const row of listings) {
    const asin = asinOf(row.asin);
    if (!eligiblePackageAsin(asin, peers) || !peers.physicalFlags.has(asin) || resolveFulfillment(row) !== 'FBA') continue;
    packagePeerAsins.add(asin);
    const pkg = catalogByAsin.get(asin) ?? searchListingPackage(row, keepaHistory.get(asin)?.package_snapshot);
    if (pkg && [pkg.length_in, pkg.width_in, pkg.height_in, pkg.unit_weight_lb].every(v => finite(v) && v > 0)) {
      matched.set(asin, { ...pkg, asin });
    }
  }
  // One real retail unit supplies all four measurements. The median is diagnostic only.
  const targetPackage = eligiblePackageAsin(target, peers) && (catalogByAsin.get(target) ?? matched.get(target));
  const reason = typeof choice?.reason === 'string' ? choice.reason.trim() : '';
  const chosen = reason && matched.get(asinOf(choice?.asin));
  const selected = targetPackage || chosen || (matched.size === 1 ? matched.values().next().value : null);
  const selectedAsin = selected?.asin ?? null;
  const catalogPackage = catalogByAsin.get(selectedAsin) ?? null;
  const matchedPeerCalibration = matched.size ? {
    ...computeMatchedPeerMedianPackage([...matched.values()]),
    selected_asin: selectedAsin,
    selection_basis: targetPackage ? 'target' : chosen ? 'representative' : selected ? 'only_match' : 'awaiting_choice',
    ...(!targetPackage && chosen ? { selection_reason: reason } : {}),
    alternatives: [...matched.values()].filter(p => p.asin !== selectedAsin),
  } : null;
  return { catalogPackage, catalogByAsin, packagePeerAsins: [...packagePeerAsins], matchedPeerCalibration, matchedPeerPackage: selected };
}

function leafPathForPeer(target, listings, catalogRaw) {
  const exact = listings.find(row => asinOf(row.asin) === target);
  const pathOf = row => categoryPath(row?.nodeIdPath ?? row?.leaf_node_id);
  const peerPath = pathOf(exact);
  const catalog = catalogRaw && unwrapMcpEnvelope(catalogRaw);
  const us = row => row.marketplaceId === 'ATVPDKIKX0DER';
  let official = null;
  if (target && catalog && asinOf(catalog.asin) === target) {
    const summary = catalog?.summaries?.find(us);
    const classification = catalog.classifications?.find(us)?.classifications?.[0] ?? summary?.browseClassification;
    official = classification?.classificationId ?? summary?.browseNode?.id ?? summary?.browseNode;
    if (official != null && typeof official !== 'object') official = String(official);
    else official = null;
  }
  if (official) return peerPath.at(-1) === official ? peerPath : [official];
  if (peerPath.length) return peerPath;
  const paths = listings.map(pathOf).filter(path => path.length);
  return paths.length && paths.length === listings.length && paths.every(path => path.at(-1) === paths[0].at(-1))
    ? paths[0] : [];
}

// SellerSprite parameters that identify a leaf, shape its rows or project its response.
// A populated condition outside this set narrows the sample and cannot establish full-leaf coverage.
const LEAF_RANKING_FIELDS = new Set([
  'node', 'nodeid', 'nodepath', 'nodepaths', 'nodeidpath', 'nodeidpaths', 'categoryid', 'categoryidexact',
  'filtersub', 'page', 'pagenum', 'pagenumber', 'pagesize', 'size', 'order', 'orderfield', 'desc',
  'marketplace', 'country', 'bestsellingvariant', 'listingsearch', 'islistingsearch', 'matchtype',
  'searchtype', 'weightunit', 'datamode', 'datamonth', 'includefields', 'returnfields', 'showtype',
  'requestid', 'billing', 'items',
]);

function populatedQueryCondition(value) {
  if (Array.isArray(value)) return value.some(populatedQueryCondition);
  if (isPlainObject(value)) return Object.values(value).some(populatedQueryCondition);
  return value != null && (typeof value !== 'string' || value.trim() !== '');
}

function requestedLeaf(request) {
  const paths = request.node_paths ?? request.nodePaths ?? request.nodeIdPaths;
  if (paths != null && (!Array.isArray(paths) || paths.length !== 1)) return null;
  const path = request.node ?? request.nodeId ?? request.categoryId ?? request.nodeIdPath ?? paths?.[0];
  return path == null ? undefined : String(path).split(/[:/>]/).at(-1);
}

function matchesLeafPage(request, node, index, page) {
  if (!isPlainObject(request) || Object.entries(request).some(([key, value]) =>
    !LEAF_RANKING_FIELDS.has(key.toLowerCase().replaceAll('_', '')) && populatedQueryCondition(value))) return false;
  const number = request.pageNum ?? request.page_num ?? request.page_number ?? (Number.isInteger(request.page) ? request.page : null);
  const cursor = request.page?.cursor ?? page?.cursor;
  const requestSize = request.pageSize ?? request.page_size ?? request.size ?? request.page?.size ?? page?.size;
  return ['Y', true].includes(request.filterSub ?? request.filtersub) && requestedLeaf(request) === node &&
    requestSize === 100 && (number != null || cursor != null) &&
    (number == null || number === index + 1) && (cursor == null || String(cursor) === String(index * 100));
}

const REQUEST_BINDINGS_STMT_CACHE = new WeakMap();
function getRequestBindingsStmt(db) {
  let stmt = REQUEST_BINDINGS_STMT_CACHE.get(db);
  if (!stmt) {
    stmt = db.prepare(`
      SELECT normalized_params_json, canonical_tool, observation_cutoff_date
        FROM api_request_ledger
       WHERE payload_sha256 IN (?, ?, ?)
         AND status = 'completed'
         AND provider = ?
         AND marketplace = 'US'
         AND mode IN ('fresh_observation', 'historical_replay')
    `);
    REQUEST_BINDINGS_STMT_CACHE.set(db, stmt);
  }
  return stmt;
}

// Row-only responses need the actual parameters paired with their payload hash.
function requestBindings({ raw, body, canonicalSha = sha256Hex(canonicalJson(raw)), rawFileSha, bodySha }, provider, tools, ledger) {
  const toolSet = new Set(tools);
  const saved = ledger?._hasTable('api_request_ledger')
    ? getRequestBindingsStmt(ledger.db).all(
      canonicalSha,
      rawFileSha ?? canonicalSha,
      bodySha ?? (body === raw ? canonicalSha : sha256Hex(canonicalJson(body))),
      provider,
    ).filter(row => toolSet.has(row.canonical_tool))
    : [];
  const inline = [...new Set([raw.request, body.request].filter(Boolean))];
  return [...inline.map(request => ({ params: request.params ?? request, tool: request.tool ?? request.tool_name })),
    ...saved.map(row => ({ params: JSON.parse(row.normalized_params_json), day: row.observation_cutoff_date }))];
}

function providerReceiptRequests(receipt, provider, tool, ledger) {
  return requestBindings(receipt, provider, [tool], ledger).map(binding => binding.params);
}

function currentRequestBindings(bindings, window) {
  const dated = bindings.filter(binding => binding.day);
  return dated.length ? dated.filter(binding => window?.includes(binding.day)) : bindings;
}

function leafRank(row, node) {
  return row.subcategories?.find(category => String(category.code) === node)?.rank ??
    (String(row.current_bsr_node ?? row.leaf_node_id) === node ? row.current_bsr_rank ?? row.leaf_bsr_rank : null);
}

function rankedFamilies(ranked, { node, selected, evidence, ended, catalogLaunches = null }) {
  const asins = new Set(ranked.map(({ row }) => asinOf(row.asin)));
  if (asins.has('') || asins.size !== ranked.length) return null;
  const families = Map.groupBy(ranked, ({ row }) => asinOf(row.parent_asin ?? row.parentAsin ?? row.parent ?? row.asin));
  if (families.has('') || (families.size < 100 && !ended)) return null;
  for (const siblings of families.values()) {
    siblings.sort((a, b) => a.rank - b.rank || Number(selected.has(asinOf(b.row.asin))) - Number(selected.has(asinOf(a.row.asin))));
  }
  const sample = [...families].sort(([, left], [, right]) => left[0].rank - right[0].rank).slice(0, 100);
  const evidenceRefs = new Set(evidence);
  for (const [familyKey, siblings] of sample) {
    const primary = siblings[0];
    if (validEvidenceDate(primary.row.availableDate ?? primary.row.launch_date)) continue;
    const own = catalogLaunches?.get(asinOf(primary.row.asin));
    const fallback = own ?? catalogLaunches?.get(familyKey);
    if (!fallback || !validEvidenceDate(fallback.day)) return null;
    siblings[0] = { ...primary, row: { ...primary.row, [own ? 'availableDate' : 'family_launch_date']: fallback.day } };
    if (fallback.source_id) evidenceRefs.add(fallback.source_id);
  }
  return { node, evidence: [...evidenceRefs], families: new Map(sample), complete_count: ended && families.size < 100 ? families.size : null };
}

function rankAsinPages(receipts, node, selected, ledger, catalogLaunches = null) {
  const ranked = [];
  let lastDepartmentRank = null;
  let allPagesSubBsr = true;
  for (const [index, receipt] of receipts.entries()) {
    if (!receipt) return null;
    const { raw, body } = receipt;
    const { items, page } = body;
    if (!items.length || items.length > 100 || body.truncated === true || page?.truncated === true ||
        (items.length < 100 && page?.hasMore !== false) || (page?.size != null && page.size !== 100) ||
        (page?.cursor != null && String(page.cursor) !== String(index * 100))) return null;
    if (index < receipts.length - 1 && (page?.hasMore === false ||
        (page?.nextCursor != null && String(page.nextCursor) !== String((index + 1) * 100)))) return null;
    const requests = providerReceiptRequests(receipt, 'sellersprite', 'asin_list', ledger);
    if (!requests.length) requests.push(body);
    if (!requests.every(request => matchesLeafPage(request, node, index, page))) return null;
    const metadata = [raw, body, ...requests];
    const fields = metadata.flatMap(query => [query.order?.field, query.orderField, query.order_field, query.orderfield].filter(field => field != null));
    if (!fields.length || fields.some(field => !['bsr', 'bsr_rank', 'rank', 'sub_bsr'].includes(field)) ||
        metadata.some(query => query.desc === true || query.order?.desc === true || String(query.order?.direction).toLowerCase() === 'desc')) return null;
    if (!fields.includes('sub_bsr')) allPagesSubBsr = false;
    for (const row of items) {
      const rank = leafRank(row, node);
      if (!Number.isInteger(rank) || rank < 1) return null;
      if (fields.includes('sub_bsr') && rank < ranked.at(-1)?.rank) return null;
      if (fields.includes('bsr') && row.bsr != null) {
        if (!Number.isInteger(row.bsr) || row.bsr < 1 || (lastDepartmentRank != null && row.bsr < lastDepartmentRank)) return null;
        lastDepartmentRank = row.bsr;
      }
      ranked.push({ row, rank });
    }
  }
  const ended = receipts.at(-1).body.page?.hasMore === false;
  return rankedFamilies(ranked, { node, selected, evidence: receipts.map(receipt => receipt.ref), ended, catalogLaunches });
}

function rankCategoryProducts(receipt, companions, node, selected, ledger, catalogLaunches = null) {
  const { body, ref } = receipt;
  const { items } = body;
  if (!items.length || items.length > 100 || body.truncated === true || body.page?.truncated === true ||
      (items.length < 100 && body.page?.hasMore === true) ||
      items.some((row, index) => row.ranking !== index + 1)) return null;
  const metadata = [receipt.raw, body, ...providerReceiptRequests(receipt, 'sellersprite', 'category_top_list', ledger)];
  const fullSmallLeaf = items.length < 100 && (body.page?.hasMore ?? body.hasMore) === false;
  const caps = metadata.map(request => request.topN ?? request.topn ?? request.top_n).filter(value => value != null);
  if (!fullSmallLeaf && (caps.some(value => Number(value) !== 100) || (items.length < 100 && !caps.length))) return null;
  const nodes = metadata.map(requestedLeaf).filter(value => value !== undefined);
  if (nodes.some(value => value !== node)) return null;
  const rankedAsins = new Set(items.map(row => asinOf(row.asin)));
  const details = new Map();
  const launchesByFamily = new Map();
  const inLeaf = new Set();
  const evidence = new Set([ref]);
  for (const companion of companions) {
    if (!companion || companion.body.dimension != null) continue;
    for (const row of companion.body.items) {
      const asin = asinOf(row.asin);
      const family = familyOf(row);
      const launch = earliestLaunch([row]);
      if (family && launch && (!launchesByFamily.has(family) || launch < launchesByFamily.get(family).date)) {
        launchesByFamily.set(family, { date: launch, ref: companion.ref });
      }
      if (!rankedAsins.has(asin)) continue;
      const prior = details.get(asin) ?? {};
      for (const [key, value] of Object.entries(row)) if (value != null) prior[key] ??= value;
      details.set(asin, prior);
      if (row.subcategories?.some(category => String(category.code) === node)) inLeaf.add(asin);
      evidence.add(companion.ref);
    }
  }
  const ranked = [];
  for (const item of items) {
    const asin = asinOf(item.asin);
    const detail = details.get(asin) ?? {};
    const fallbackCatalog = catalogLaunches?.get(asin) ?? null;
    const availableDate = detail.availableDate ?? detail.launch_date ?? item.availableDate ?? item.launch_date ?? fallbackCatalog?.day;
    if (!validEvidenceDate(availableDate) || (!nodes.length && !inLeaf.has(asin))) return null;
    if (!(detail.availableDate ?? detail.launch_date ?? item.availableDate ?? item.launch_date) && fallbackCatalog?.source_id) {
      evidence.add(fallbackCatalog.source_id);
    }
    const ratingCount = listingRatingCount(detail) ?? listingRatingCount(item);
    const row = { ...item, ...detail, availableDate,
      monthlySales: detail.monthlySales ?? detail.sales ?? item.monthlySales ?? item.sales,
      ...(ratingCount !== null ? { rating_count: ratingCount } : {}) };
    const earliest = launchesByFamily.get(familyOf(row));
    if (earliest) {
      row.family_launch_date = earliest.date;
      evidence.add(earliest.ref);
    }
    ranked.push({ row, rank: item.ranking });
  }
  return rankedFamilies(ranked, { node, selected, evidence: [...evidence], ended: items.length < 100, catalogLaunches });
}

function readLeafRanking(entry, node, selected, reader, registered, ledger, window, catalogLaunches = null) {
  if (!node) return null;
  const load = (file, inline = null) => {
    if (!file && !inline) return null;
    const receipt = pageReceipt(reader, file, inline);
    if (!Array.isArray(receipt.body?.items) || !usSite(receipt.body) || !usSite(receipt.raw?.request?.params) ||
        (registered && !registered.has(receipt.canonicalSha))) return null;
    return comparablePageObservation(boundAsinPage(receipt, ledger, window), window).current ? receipt : null;
  };
  const primary = load(entry.q31_page_file, entry.q31_page);
  if (primary?.body.dimension === 'product') {
    const files = entry.q31_companion_files ?? entry.q31_page_files ?? entry.raw_receipt_files ?? [];
    const companions = [...new Set(files)].filter(file => file !== primary.ref).map(file => load(file));
    return rankCategoryProducts(primary, companions, node, selected, ledger, catalogLaunches);
  }
  const pages = entry.q31_page_files?.length
    ? entry.q31_page_files.map(file => file === primary?.ref ? primary : load(file)) : [primary];
  return rankAsinPages(pages, node, selected, ledger, catalogLaunches);
}

function reportObservation(row, admitted, window) {
  const { periodStart: start, periodEnd: end, dataMonth } = row;
  const archive = calendarMonthWindow(dataMonth);
  if (dataMonth != null && !archive) return null;
  if (archive) {
    if ((start && start !== archive.start) || (end && end !== archive.end)) return null;
  } else if ((start || end) && !window.includes(start ?? end, end ?? start)) {
    return null;
  }
  // A monthly archive remains a monthly measurement. Its last available day must be current.
  const archiveDay = archive && (archive.end < window.end ? archive.end : window.end);
  if (archive && (archive.start > window.end || !window.includes(archiveDay))) return null;
  const cutoff = row.observation_cutoff_date ?? row.observed_at ?? row.as_of_date;
  if (cutoff && !window.includes(cutoff)) return null;
  const ledgerDay = latestObservations(admitted, binding => binding.day)[0]?.day;
  const day = (archive ? archiveDay : end) ?? archiveDay ?? cutoff ?? ledgerDay ?? start ?? null;
  return { day: toUsSiteCalendarDate(day), period: archive ? archive.key : (start && end ? `${start}/${end}` : day ?? '') };
}

function findCategoryReport(payloads, leaf, ledger, window) {
  if (!leaf || !window) return null;
  const reports = [];
  for (const { payload, source_id, body = unwrapMcpEnvelope(payload), canonicalSha, rawFileSha, bodySha } of payloads) {
    const records = body?.items ?? [body?.stat ?? body?.detail ?? body];
    if (!Array.isArray(records)) continue;
    const matches = records.filter(row => String(row?.categoryId ?? row?.nodeIdPath ?? row?.node ?? '').split(/[:/>]/).at(-1) === leaf);
    if (!matches.length) continue;
    const bindings = requestBindings({ raw: payload, body, canonicalSha, rawFileSha, bodySha },
      'sellersprite', ['category_report_detail', 'category_stats_list'], ledger);
    const admitted = currentRequestBindings(bindings, window);
    if (bindings.length && !admitted.length) continue;
    const params = admitted.map(binding => binding.params);
    for (const row of matches) {
      const sample = categoryMarketSample(payload, body, row, params);
      if (!sample) continue;
      const layers = [row, body, payload, ...params];
      const field = key => layers.find(layer => layer[key] != null)?.[key];
      const measured = { ...row, ...sample, dataRange: field('dataRange'), periodStart: field('periodStart'),
        periodEnd: field('periodEnd'), dataMonth: field('dataMonth') ?? field('currentMonth') ?? field('month'),
        observation_cutoff_date: field('observation_cutoff_date') ?? field('observed_at') ?? field('as_of_date') };
      if (measured.dataRange === 'LAST_24_MONTHS') continue;
      const observation = reportObservation(measured, admitted, window);
      if (!observation) continue;
      const market = ingestSellerSpriteMonthlyArchiveMarket(measured, { evidence: [source_id], report_id: source_id });
      if (!market.concentrations) continue;
      const figures = { ...Object.fromEntries(Object.entries(market).map(([key, metric]) => [key, metric?.value ?? metric])),
        avgSales: row.avgSales, sampleProducts: sample.sampleProducts, productCount: sample.productCount };
      reports.push({ row: measured, market, source_id, ...observation,
        figures: Object.entries(figures).filter(([, value]) => finite(value)) });
    }
  }
  const latest = latestObservations(reports, report => report.day).sort((a, b) =>
    Number(Boolean(b.row.periodEnd)) - Number(Boolean(a.row.periodEnd)) || b.period.localeCompare(a.period) ||
    b.figures.length - a.figures.length || a.source_id.localeCompare(b.source_id));
  if (!latest.length) return null;
  const values = new Map();
  for (const report of latest.filter(report => report.period === latest[0].period)) {
    for (const [key, value] of report.figures) {
      if (values.has(key) && values.get(key) !== value) return null;
      values.set(key, value);
    }
  }
  const { row, market, source_id } = latest[0];
  return { row, market, source_id };
}

function organicShares(payloads, cardWindow, relevantEvidence, ledger) {
  if (!cardWindow) return new Map();
  const observations = [];
  for (const { source_id, payload, body = unwrapMcpEnvelope(payload), canonicalSha, rawFileSha, bodySha } of payloads) {
    const overview = body?.overview;
    const value = Array.isArray(overview) ? overview.find(row => row.name === '自然流量')?.ratio : overview?.nf?.ratio;
    // An empty, successful overview can support a pending item, never a zero score.
    const empty = value == null && (Array.isArray(overview) ? overview.length === 0 :
      overview != null && typeof overview === 'object' && (Object.keys(overview).length === 0 || Object.hasOwn(overview, 'nf'))) &&
      !hasEnvelopeFailureMarkers(payload) && !hasEnvelopeFailureMarkers(body);
    if (!empty && (!finite(value) || value < 0 || value > 1)) continue;
    const requests = requestBindings({ raw: payload, body, canonicalSha, rawFileSha, bodySha },
      'sif', ['ops_get_listing_traffic_overview'], ledger);
    const notice = body.data_notice ?? payload.data_notice;
    const dataDay = typeof notice === 'string' ? notice.match(/\b\d{4}-\d{2}-\d{2}\b/g)?.at(-1) : notice?.data_date;
    for (const { params, day, tool } of currentRequestBindings(requests, cardWindow)) {
      const observationDay = toUsSiteCalendarDate(dataDay ?? day);
      if (!cardWindow.includes(observationDay)) continue;
      const window = params.timePieceType ?? params.window_type;
      const days = params.timePieceValue ?? params.window_value;
      const listing = params.isListingSearch ?? params.listing_search;
      const country = params.country ?? params.marketplace ?? 'US';
      if ((tool && tool !== 'ops_get_listing_traffic_overview') || window?.toLowerCase() !== 'latelyday' ||
          days !== '30' || typeof listing !== 'boolean' || country !== 'US') continue;
      const asin = asinOf(params.asin);
      if (!asin || (body.asin && asinOf(body.asin) !== asin)) continue;
      observations.push({ value: value ?? null, ...(empty && { lookup_exhausted: true }),
        unit: 'fraction', scope: 'overall', provider: 'sif', tool: 'ops_get_listing_traffic_overview',
        period: cardWindow.period, observed_at: observationDay, subject: asin, request: { timePieceType: 'latelyDay', timePieceValue: days, isListingSearch: listing },
        evidence: [source_id], relevant_entries_evidence: relevantEvidence });
    }
  }
  const shares = new Map();
  for (const [scopeKey, rows] of Map.groupBy(observations, row => `${row.subject}:${row.request.isListingSearch ? 'listing' : 'child'}`)) {
    const latest = latestObservations(rows, row => row.observed_at).sort((a, b) => a.evidence[0].localeCompare(b.evidence[0]));
    if (latest.every(row => row.value === latest[0].value)) shares.set(scopeKey, latest[0]);
  }
  return shares;
}

function familyOf(row) {
  return asinOf(row.parent_asin ?? row.parentAsin ?? row.parent ?? row.asin);
}

function listingLaunchDates(row) {
  return [row?.availableDate, row?.launchDate, row?.launch_date];
}

function earliestLaunch(rows, cutoff) {
  const dates = rows.flatMap(row => [row.parent_available_date, row.parentAvailableDate, row.family_launch_date,
    ...listingLaunchDates(row)].map(toUsSiteCalendarDate).filter(Boolean));
  if (dates.length) return dates.sort()[0];
  const ages = rows.map(row => row.age_days).filter(value => Number.isInteger(value) && value >= 0);
  if (!ages.length || !cutoff) return null;
  return new Date(Date.parse(cutoff) - Math.max(...ages) * 86_400_000).toISOString().slice(0, 10);
}

function usSite(row) {
  return [row?.market, row?.country, row?.marketplace_id, row?.marketplaceId, row?.marketplace]
    .every(value => !value || /^(?:US|USA|United States|ATVPDKIKX0DER|amazon\.com)$/i.test(String(value).trim()));
}

function writtenReviewSources(rawPayloads) {
  return rawPayloads.flatMap(({ source_id, payload, body = unwrapMcpEnvelope(payload) }) => {
    const rows = writtenReviewRows(body);
    if (!rows || !usSite(body) || !usSite(payload?.request?.params) || isFailedOrEmptyRawReceipt(payload ?? body)) return [];
    const parent = asinOf(body.parentAsin ?? body.parent_asin ?? body.parent);
    const reviews = rows.filter(isWrittenReviewRow).filter(review => review.sku_verified !== false && usSite(review))
      .map(review => ({ ...review, childAsin: review.childAsin ?? review.child_asin ?? review.variant_asin,
        sku: review.sku ?? (review.sku_verified === true ? review.variant_sku : null),
        parentAsin: asinOf(review.parentAsin ?? review.parent_asin ?? review.parent ?? parent),
        day: toUsSiteCalendarDate(review.date ?? review.reviewDate ?? review.review_date) }))
      .filter(review => review.day);
    return reviews.length ? [{ source_id, asin: asinOf(body.asin ?? body.target_asin), parent, reviews }] : [];
  });
}

function prelaunchReviewEvidence(row, launch, sources, siblings) {
  if (!sources.length) return null;
  const asin = asinOf(row.asin);
  const family = familyOf(row);
  const tokensFor = variant => variant.target_sku_tokens ?? variant.skus ?? [variant.variant_sku ?? variant.sku].filter(Boolean);
  const targetTokens = tokensFor(row);
  const otherChildren = siblings.filter(sibling => {
    const child = asinOf(sibling.asin);
    return child && child !== asin && child !== family;
  });
  const count = reportedVariationCount(row);
  const singleVariant = count === 1 && !otherChildren.length;
  const isMultiVariantParent = !singleVariant && (family !== asin || count > 1 || otherChildren.length > 0);
  const evidence = new Set();
  const origins = new Set();
  let earliestVp;
  for (const source of sources) {
    const sameListing = source.asin === asin || source.asin === family || source.parent === family;
    if ((source.asin || source.parent) && !sameListing) continue;
    const prelaunch = source.reviews.filter(review => {
      if (family !== asin && review.parentAsin && review.parentAsin !== family) return false;
      const childAsin = asinOf(review.childAsin ?? review.asin);
      return review.day < launch && (!childAsin || childAsin === asin || (childAsin === family && !review.childAsin));
    }).map(review => !review.childAsin && family !== asin && asinOf(review.asin) === asin
      ? { ...review, childAsin: asin } : review);
    const { verified_reviews, excluded_other_variant } = verifyReviewVariantOwnership(prelaunch, {
      target_asin: asin,
      target_sku_tokens: sameListing ? targetTokens : [],
      is_multi_variant_parent: isMultiVariantParent,
      allow_untagged_single_variant: singleVariant && sameListing && (!source.asin || source.asin === asin || source.asin === family),
    });
    // A buyer's label cannot contradict an absent catalog label. Keep the dated child evidence local to launch checks.
    const byChild = targetTokens.length ? [] : excluded_other_variant.filter(review =>
      asinOf(review.childAsin) === asin && review.parentAsin !== asin);
    for (const review of verified_reviews.concat(byChild)) {
      const tokenOnly = review.sku_verification_basis === 'sku_token_match' && asinOf(review.childAsin ?? review.asin) !== asin;
      if (tokenOnly && otherChildren.some(sibling => verifyReviewVariantOwnership([review], {
        target_asin: asinOf(sibling.asin), target_sku_tokens: tokensFor(sibling), is_multi_variant_parent: true,
      }).verified_reviews.length > 0)) continue;
      evidence.add(source.source_id);
      const origin = writtenReviewOrigin(review);
      origins.add(origin);
      if (origin === 'vp' && (!earliestVp || review.day < earliestVp.day)) earliestVp = review;
    }
  }
  if (!evidence.size) return null;
  if (earliestVp) {
    const basis = earliestVp.sku_verification_basis === 'single_variant_untagged_allowed'
      ? '现为单变体，旧评未注明 SKU，' : '同款';
    return { evidence, conflict: `${basis}VP 文字评（${earliestVp.day}）早于上架记录（${launch}），归属与开售时间待核。` };
  }
  const advisory = origins.has('unknown') ? '同款早期文字评来源不明，可复核开售日期。'
    : origins.has('direct') ? '同款直评早于上架记录，未证实更早成交。'
      : '同款 Vine 文字评可早于上架，保留新品参照。';
  return { evidence, advisory };
}

function catalogSiteLaunches(rawPayloads) {
  const launches = new Map();
  for (const { source_id, payload, body = unwrapMcpEnvelope(payload) } of rawPayloads) {
    const request = payload?.request?.params ?? payload?.request;
    for (const node of collectCatalogItemNodes(body)) {
      const dates = node?.attributes?.product_site_launch_date;
      if (!Array.isArray(dates) || ![payload, request, body, node].every(usSite)) continue;
      if (request?.marketplaceIds?.length && !request.marketplaceIds.includes('ATVPDKIKX0DER')) continue;
      const asin = asinOf(node?.asin);
      const day = toUsSiteCalendarDate(dates.find(usSite)?.value);
      if (asin && day && (!launches.has(asin) || day < launches.get(asin).day)) {
        launches.set(asin, { day, source_id: source_id ?? null });
      }
    }
  }
  return launches;
}

function supplementalRatingCounts(rawPayloads, selected, keepaObservations, window, ledger) {
  if (!window || !selected.size) return new Map();
  const observations = keepaObservations.filter(row => selected.has(row.asin) && window.includes(row.date));
  const cutoff = row => row?.observation_cutoff_date ?? row?.observed_at ?? row?.as_of_date;
  const writtenReviewPage = row => writtenReviewRows(row) || row?.totalStoredReviewCount != null || row?.collectionStatus != null;
  for (const { source_id, payload: raw, body, canonicalSha, rawFileSha, bodySha, observed_at } of rawPayloads) {
    if (!source_id || !body || isFailedUnwrappedBody(body) || isFailedOrEmptyRawReceipt(raw ?? body) || writtenReviewPage(body)) continue;
    const rows = [...new Set([body.detail, body.product, ...collectCatalogItemNodes(body)])].filter(row => {
      const asin = asinOf(row?.asin);
      const dataAsin = asinOf(row?.dataAsin ?? row?.data_asin ?? body.dataAsin ?? body.data_asin);
      return selected.has(asin) && (!dataAsin || dataAsin === asin) && !writtenReviewPage(row) && listingRatingCount(row) !== null;
    });
    if (!rows.length) continue;
    const receipt = { raw: raw ?? body, body, canonicalSha, rawFileSha, bodySha };
    const bindings = [
      ...requestBindings(receipt, 'sellersprite', ['asin_detail', 'product_detail', 'asin_list', 'product_research', 'sellersprite_mcp_receipt'], ledger),
      ...requestBindings(receipt, 'sp_api', ['sp_api_read_only', 'sp_api_readonly_receipt', 'catalogItems_getCatalogItem'], ledger),
    ].filter(binding => binding.day);
    const ledgerDay = latestObservations(currentRequestBindings(bindings, window), row => row.day)[0]?.day;
    if (bindings.length && !ledgerDay) continue;
    for (const row of rows) {
      const dates = [cutoff(row), cutoff(body), cutoff(raw), observed_at].filter(date => date != null);
      if (dates.some(date => !window.includes(date))) continue;
      const date = toUsSiteCalendarDate(dates[0] ?? ledgerDay);
      if (date) observations.push({ asin: asinOf(row.asin), date, value: listingRatingCount(row), source_id });
    }
  }
  const counts = new Map();
  for (const [asin, rows] of Map.groupBy(observations, row => row.asin)) {
    const latest = latestObservations(rows, row => row.date);
    if (latest.every(row => row.value === latest[0].value)) {
      counts.set(asin, { value: latest[0].value, evidence: [...new Set(latest.map(row => row.source_id))].sort() });
    }
  }
  return counts;
}

function verticalNewcomerCohort(entry, { ranking, catalogLaunches, listings, rows, marketObservationResult, node, date, window, demand, peers, rawPayloads, ledger, ratingCounts }) {
  const template = (entry.candidate ?? entry).newcomer_cohort ?? {};
  const grain = template.grain === 'target_child_units' ? 'target_child_units'
    : listings.some(row => row.monthlySalesScope === 'representative_variant') ? 'family_representative' : 'family';
  const observationDate = toUsSiteCalendarDate(date);
  const { period, evidence } = demand;
  const familyRows = Map.groupBy(rows, familyOf);
  const organic = organicShares(rawPayloads, window, evidence, ledger);
  const reviewSources = writtenReviewSources(rawPayloads);
  const judgments = [...(marketObservationResult?.peer_observations ?? []), ...(marketObservationResult?.observed_out_of_band_peers ?? [])];
  const confirmedManipulation = new Set();
  const reviewAdvisories = new Map();
  for (const row of judgments) {
    const asin = asinOf(row.asin);
    const judgment = row.qualitative_judgment ?? row;
    if (judgment.confirmed_abnormal_review_manipulation === true) confirmedManipulation.add(asin);
    const reason = judgment.reason_zh ?? judgment.reason;
    if (judgment.bucket === 'review_anomaly_watch' && typeof reason === 'string' && reason.trim() && !reviewAdvisories.has(asin)) {
      reviewAdvisories.set(asin, reason);
    }
  }
  const units = (row, refs) => ({ ...(grain === 'target_child_units' ? resolveTargetChildSalesObservation(row) : { value: monthlySales(row) }),
    ...(grain === 'family_representative' && { observed_grain: row.monthlySalesScope === 'representative_variant' ? grain : 'family' }),
    unit: 'units', grain, period, evidence: refs });
  const identity = (row, refs) => ({ asin: asinOf(row.asin), family_id: familyOf(row), evidence: refs, units_30d: units(row, refs) });
  const members = [];
  const cohortEvidence = new Set(evidence);
  let complete = peers.complete && demand.pagination_stopped_at_tail_floor === true;
  for (const row of listings) {
    if (!peers.q31Selected.has(asinOf(row.asin))) continue;
    const family = familyOf(row);
    const ranked = (ranking?.families.get(family) ?? []).map(record => record.row).filter(usSite);
    const siblings = [...(familyRows.get(family) ?? []), ...ranked];
    // A later search-index date cannot turn an existing listing into a new family.
    const catalog = [asinOf(row.asin), family, ...siblings.map(s => asinOf(s.asin))]
      .map(asin => catalogLaunches.get(asin)).filter(Boolean).sort((a, b) => a.day.localeCompare(b.day))[0];
    const familyLaunch = [earliestLaunch(siblings, observationDate), catalog?.day].filter(Boolean).sort()[0];
    if (catalog?.source_id && catalog.day === familyLaunch) cohortEvidence.add(catalog.source_id);
    if (!familyLaunch || !observationDate || familyLaunch > observationDate) { complete = false; continue; }
    if (calendarDayDiff(observationDate, familyLaunch) > BUSINESS_THRESHOLDS.newcomer_max_age_days) continue;
    // A sibling can date the family but cannot establish when this child was sold.
    const rankedMatch = ranked.find(peer => asinOf(peer.asin) === asinOf(row.asin));
    const ownCatalog = catalogLaunches.get(asinOf(row.asin));
    let ownLaunch = [...listingLaunchDates(row), ownCatalog?.day].map(toUsSiteCalendarDate).filter(Boolean).sort()[0];
    const rankDate = listingLaunchDates(rankedMatch).map(toUsSiteCalendarDate).filter(Boolean).sort()[0];
    if (rankDate && (!ownLaunch || rankDate < ownLaunch)) {
      ownLaunch = rankDate;
      for (const ref of ranking.evidence) cohortEvidence.add(ref);
    }
    if (ownCatalog?.source_id && ownCatalog.day === ownLaunch) cohortEvidence.add(ownCatalog.source_id);
    const early = prelaunchReviewEvidence(row, ownLaunch ?? familyLaunch, reviewSources, siblings);
    const base = identity(row, evidence);
    if (early) base.evidence = [...evidence, ...early.evidence];
    const merged = row.old_reviews_predate_launch === true || row.seed_merged_reviews === true;
    const manipulated = row.confirmed_abnormal_review_manipulation === true || confirmedManipulation.has(base.asin);
    const naturalShare = organic.get(base.asin + ((base.units_30d.observed_grain ?? grain) === 'family' ? ':listing' : ':child'));
    let ratingCount = listingRatingCount(row);
    let ratingEvidence = evidence;
    if (ratingCount == null) {
      const siblingCount = listingRatingCount(rankedMatch);
      if (siblingCount !== null) {
        ratingCount = siblingCount;
        ratingEvidence = [...new Set([...evidence, ...(ranking?.evidence ?? [])])];
      }
    }
    if (ratingCount === null && ratingCounts.has(base.asin)) {
      const current = ratingCounts.get(base.asin);
      ratingCount = current.value;
      ratingEvidence = [...new Set([...evidence, ...current.evidence])];
    }
    const exclusion = merged ? '已有合并或旧评证据，排除正常起步样板。'
      : manipulated ? '已确认异常操纵评论，排除正常起步样板。' : null;
    const reviewAdvisory = [reviewAdvisories.get(base.asin), !exclusion && early?.advisory].filter(Boolean).join(' ');
    members.push({ ...base, launch_date: familyLaunch, comparability_verdict: 'comparable',
      status: exclusion ? 'excluded' : early?.conflict ? 'pending' : 'qualified',
      reason: exclusion ?? early?.conflict ?? '同规格视觉比对已确认。',
      ratings: { value: ratingCount, unit: 'count', evidence: ratingEvidence },
      ...(reviewAdvisory ? { review_anomaly_advisory: reviewAdvisory } : {}),
      ...(naturalShare ? { natural: naturalShare } : {}) });
  }
  // All ages, one observed row per buying substitute family. The BSR page supplies
  // category context and identity checks only. A missing value is never a zero.
  const groups = Map.groupBy(listings, familyOf);
  const families = [...groups.values()].map(siblings => {
    const representative = siblings.reduce(preferredSalesRow);
    return identity(representative, evidence);
  });
  const reference = { scope: 'matched_spec_search_all_ages', evidence, families,
    estimated_family_count: families.filter(row => row.units_30d.observed_grain === 'family_representative').length };
  const supported = families.length > 0 && families.every(row => row.units_30d.value != null || row.units_30d.value_range);
  return { scope: 'matched_spec_search_peers', observation_basis: 'current_latest_30_days', observation_date: observationDate,
    period, grain, niche: template.niche ?? (entry.form?.buyer_task ?? 'Target specification'), relevant_bsr_node: node,
    query_complete: complete, reference_supported: complete && (members.every(member => member.status === 'excluded') || supported),
    evidence: [...cohortEvidence], members, market_reference: { node, period, grain, deduplicated: true, coverage_supported: complete && supported, ...reference } };
}

export function assertNoVisuallyExcludedScenarios(candidate, entry, excluded) {
  if (!excluded.size) return;
  const assert = asin => {
    if (excluded.has(asin)) throw new TypeError('Scenario or price anchor references visually excluded ASIN ' + asin + '.');
  };
  assert(asinOf(candidate.screening?.reference_price_usd?.target_variant_asin));
  for (const raw of [entry, entry.evergreen_2027, entry.paired_seasonal, candidate.economics, ...(candidate.economics?.operating_periods ?? [])]) {
    for (const key of ['scenario_builders', 'scenarios', 'off_peak_scenarios', 'stress_scenarios']) {
      for (const scenario of raw?.[key] ?? []) scenarioAsins(scenario).forEach(assert);
    }
  }
}

function matchesObservedPrice(peer, price) {
  if (!peer || !finite(price)) return false;
  return [peer.keepa_steady_reference?.price_usd, peer.net_price_usd, peer.observed_checkout_net_price_usd].some(value =>
    finite(value) && Math.round(value * 100) === Math.round(price * 100));
}

// This evidence can stop a low-price specification before paid research. It
// cannot establish a positive comparable cohort, admissible margin or score.
function verifiedLowRegularPrice(ref, targetAsin, history, ranges) {
  const floor = BUSINESS_THRESHOLDS.minimum_reference_price_usd;
  const asin = asinOf(ref?.target_variant_asin);
  if (!asin || (targetAsin && asinOf(targetAsin) !== asin) || ref.unit !== 'USD' ||
      ref.matched_spec !== true || ref.fulfillment_channel !== 'FBA' || ref.sales_history_supported !== true ||
      ref.supported === false || ref.material_conflict === true || !finite(ref.value) || ref.value >= floor) return null;
  const window = history?.window_90d;
  // regular_median_usd is emitted by the Keepa parser only for a dated, full
  // trailing window with an established regular-price series.
  const median = history?.regular_median_usd;
  const plateau = history?.dominant_plateau_usd;
  if (history?.asin !== asin || !history.has_timestamps || !window || !finite(median) || median >= floor ||
      !finite(plateau) || plateau >= floor) return null;
  const observed = new Set(window.runs.map(run => run.value).filter(finite));
  observed.add(median);
  if (!observed.has(plateau) || !observed.has(ref.value)) return null;
  if (ref.value !== median && ref.value !== plateau && [...observed].some(price => price >= floor)) return null;
  const regularUpper = Math.max(median, plateau);
  const observedLow = Math.min(...observed);
  const observedHigh = Math.max(...observed);
  if (!ranges.every(range => range[0] >= observedLow && range[1] <= observedHigh &&
      range[0] <= Math.min(median, plateau) && range[1] >= regularUpper && range[1] < floor)) return null;
  return { target_variant_asin: asin, regular_median_usd: median, dominant_plateau_usd: plateau,
    upper_bound_usd: Math.max(ref.value, regularUpper, ...ranges.map(range => range[1])), from: window.from, through: window.through };
}

function hasDatedPriceHistory(history) {
  return history?.has_timestamps === true && history.window_90d?.sampled_days > 0;
}

function usesAgeFallback(band) {
  return band.growth_supplement_used === true || band.newcomer_reference_fallback_used === true;
}

export function calibrationAsinForReference(ref, physicalAsin) {
  if (physicalAsin && (ref?.price_reference_only === true || ref?.flexible_comparable_pricing === true)) return physicalAsin;
  return asinOf(ref?.target_variant_asin) || null;
}

export function deriveSelectionReference(candidate, proof, target) {
  const band = proof.pricing.band;
  if (!proof.peers.complete || !proof.demand.pagination_stopped_at_tail_floor || !band) return;
  const existing = candidate.screening?.reference_price_usd ?? {};
  const explicitTarget = asinOf(existing.target_variant_asin);
  const wanted = asinOf(target ?? explicitTarget);
  const eligible = row => row?.fulfillment === 'FBA' && hasDatedPriceHistory(proof.pricing.history.get(asinOf(row.asin)));
  let peer = wanted ? band.mainstream_pool.find(row => asinOf(row.asin) === wanted) : null;
  const inferredTarget = existing.value === undefined && !explicitTarget;
  const lowPriceTarget = band.observed_out_of_band_peers?.some(row =>
    row.reason_code === 'below_selection_price_floor' && asinOf(row.asin) === wanted);
  if (!eligible(peer) && (inferredTarget || usesAgeFallback(band) || lowPriceTarget) && (!wanted || !proof.peers.excluded.has(wanted))) {
    peer = pricingReferencePeer(band.mainstream_pool.filter(eligible), wanted, band.band?.p50_usd);
  }
  if (!eligible(peer)) return;
  candidate.screening ??= {};
  const anchors = [band.band?.p25_usd, peer.net_price_usd, band.band?.p75_usd].filter(finite);
  candidate.screening.reference_price_usd = referencePriceEvidence(peer.asin, peer.net_price_usd, anchors,
    proof.demand.evidence, { flexible: peer.flexible_comparable_pricing || band.mature_regular_band?.flexible_comparable_pricing,
      priceOnly: lowPriceTarget || peer.price_reference_only });
  const listing = proof.listings?.find(row => asinOf(row.asin) === asinOf(peer.asin));
  const variant = [peer, listing].find(row => row?.variant_sku || row?.sku || row?.skus?.length);
  const rawSku = variant?.variant_sku || variant?.sku || variant?.skus ||
    (explicitTarget === asinOf(peer.asin) ? existing.target_variant_sku : null);
  const tokens = variantSkuTokens(variant?.target_sku_tokens ?? rawSku);
  if (tokens.length) Object.assign(candidate.screening.reference_price_usd, {
    target_variant_sku: Array.isArray(rawSku) ? rawSku.join(' | ') : rawSku,
    target_sku_tokens: tokens,
  });
  // Pricing must not replace the physical package already selected by selectionPackages.
}

export function verifiedSelectionQuote(quote) {
  return quote?.quote_status === 'verified' && completeQuoteSets(quote) != null &&
    !invalid1688ReadbackField(quote.ui_readback, { allowQuantityAlias: true }) &&
    Boolean(quote.redacted_webp_sha256 && quote.vision_receipt_sha256) &&
    acceptedKitVision(quote);
}

// A lower price only supersedes its peers while the lower quote is usable.
// Rebuild the view without overwriting the original supplier evidence.
export function selectionQuoteSet(proof, quotes, inspect = row => row) {
  const { observationWindow: window, asOfDate: day, selected_quote_id: selectedId } = proof;
  const current = [];
  let expiredSelection;
  for (const row of quotes) {
    if (window && !window.containsObservation(row.observed_at, day)) continue;
    if (row.expires_at && day && (window?.observationDay?.(row.expires_at) ?? row.expires_at.slice(0, 10)) < day) {
      if (row.quote_id === selectedId && verifiedSelectionQuote(row)) expiredSelection = row;
      continue;
    }
    const quote = row.quote_status === 'superseded_uncompetitive' ? { ...row, quote_status: 'verified' } : row;
    current.push(inspect(quote));
  }
  const eligible = current.filter(verifiedSelectionQuote);
  const losers = uncompetitiveQuoteIds(eligible);
  const verified = eligible.filter(q => !losers.has(q.quote_id));
  const visible = current.map(q => losers.has(q.quote_id) ? { ...q, quote_status: 'superseded_uncompetitive' } : q);
  let active = verified;
  if (selectedId) {
    // An expired or beaten in-batch winner can identify the spec, never supply its price.
    const prior = losers.has(selectedId) ? eligible.find(q => q.quote_id === selectedId) : expiredSelection;
    const key = prior && quoteCompetitionKey(prior);
    active = key ? verified.filter(q => quoteCompetitionKey(q) === key) : verified.filter(q => q.quote_id === selectedId);
  }
  return { visible, verified, active };
}

// Inspection restricts which rows can supply a cost. The persisted rows
// still decide which prices compete under the current spec and observation day.
export function verifiedSelectionRows(proof, quotes) {
  const checked = proof.verifiedQuoteIds;
  const admitted = checked ? quotes.filter(row => checked.has(row.quote_id)) : quotes;
  return selectionQuoteSet(proof, admitted).verified;
}

export function reviewSelectionQuotes({ store, form, candidate, observationWindow }) {
  const quotes = (store.getQuotesForForm?.(form.form_id) ?? []).filter(q => q.spec_version === form.spec_version);
  return verifiedSelectionRows({ observationWindow, asOfDate: candidate.card_as_of_date }, quotes);
}

function resolveQuoteWoodOrMagnetic(proof, quote) {
  const vis = quote?.vision_inspection;
  const flags = quote?.sensitive_freebie_flags ?? vis?.sensitive_freebie_flags;
  const wood = proof.contains_wood_or_bamboo ?? normalizeTriStateFlag(vis?.contains_wood_or_bamboo);
  const magnet = proof.contains_magnet ?? normalizeTriStateFlag(vis?.contains_magnet) ??
    (flags?.strong_magnet === 'present' ? true : (flags?.strong_magnet === 'none' ? false : null));
  const present = proof.is_wood_or_magnetic === true || wood === true || magnet === true;
  const absent = proof.wood_or_magnet_status === 'verified_false' || (wood === false && magnet === false);
  return {
    is_wood_or_magnetic: present,
    wood_or_magnet_status: present ? 'verified_true' : (absent ? 'verified_false' : 'unknown'),
    ...(wood === true ? { contains_wood_or_bamboo: true } : {}),
    ...(magnet === true ? { contains_magnet: true } : {}),
  };
}

function resolveQuoteRateCardFlags(proof, quote) {
  const rawQuoteFamily = quote?.fba_rate_card_family ?? quote?.vision_inspection?.fba_rate_card_family;
  const quoteFamily = typeof rawQuoteFamily === 'string' && rawQuoteFamily.trim() && rawQuoteFamily.trim() !== 'unknown'
    ? rawQuoteFamily.trim()
    : null;
  const proofFamily = typeof proof?.fba_rate_card_family === 'string' && proof.fba_rate_card_family.trim() && proof.fba_rate_card_family.trim() !== 'unknown'
    ? proof.fba_rate_card_family.trim()
    : null;
  // Amazon's physical fee family takes priority over a conflicting supplier observation.
  const family = proofFamily ?? quoteFamily;
  const isDangerousGoods = proof?.is_dangerous_goods === true || family === 'dangerous_goods'
    ? true
    : proof?.is_dangerous_goods;
  const isApparel = proof?.is_apparel === true || family === 'apparel'
    ? true
    : proof?.is_apparel;
  const isShoes = proof?.is_shoes === true || family === 'shoes'
    ? true
    : proof?.is_shoes;
  const isApparelOrShoes = (isApparel === true || isShoes === true || proof?.is_apparel_or_shoes === true)
    ? true
    : proof?.is_apparel_or_shoes;
  return {
    ...(family ? { fba_rate_card_family: family } : {}),
    ...(isDangerousGoods !== undefined ? { is_dangerous_goods: isDangerousGoods } : {}),
    ...(isApparel !== undefined ? { is_apparel: isApparel } : {}),
    ...(isShoes !== undefined ? { is_shoes: isShoes } : {}),
    ...(isApparelOrShoes !== undefined ? { is_apparel_or_shoes: isApparelOrShoes } : {}),
  };
}

// Only the verified kit and a retail package can supply physical inputs. Price
// evidence and archived recipes cannot introduce a supplier's carton dimensions.
export function selectionUnitInputs(proof, candidate, quote) {
  const sample = ownerConfirmedSamplePackage(quote);
  const pkg = sample ?? proof.catalogPackage ?? proof.matchedPeerPackage;
  const total = screeningGoodsCnyTotal(quote);
  return {
    ...resolveQuoteWoodOrMagnetic(proof, quote),
    ...resolveQuoteRateCardFlags(proof, quote),
    material: proof.material,
    kaiqi_product_classes: proof.kaiqi_product_classes ?? quote.vision_inspection?.kaiqi_product_classes,
    quote_id: quote.quote_id, saleable_unit: candidate.economics?.saleable_unit ?? '1 complete set',
    evidence: proof.demand.evidence, fee_category: proof.feeCategory,
    pkg, package_source: sample ? 'owner_confirmed_sample' : proof.catalogPackage ? 'sp_api_catalog' : pkg ? 'matched_peer' : null,
    goods_cny_per_unit: finite(total) ? total / quote.actual_complete_sets : null,
    ...(quote.accessory_completion && { accessory_completion: quote.accessory_completion }),
    order_units: quote.actual_complete_sets,
    fx_cny_per_usd: proof.fxSnapshot?.cny_per_usd ?? quote.fx_cny_per_usd,
    return_ratio: proof.observedReturn,
  };
}

function currentPriceFloorEvidence(listings, history) {
  const floor = BUSINESS_THRESHOLDS.minimum_reference_price_usd;
  const prices = [];
  let atOrAboveFloor = false;
  let currentPricesComplete = true;
  for (const row of listings) {
    const fulfillment = resolveFulfillment(row);
    if (fulfillment === 'FBM') continue;
    if (fulfillment !== 'FBA' && fulfillment !== 'AMZ') {
      currentPricesComplete = false;
      continue;
    }
    const asin = asinOf(row.asin);
    const { net_price_usd: price, list_price_usd: listPrice, valid } = resolveListingNetPrice(row);
    if (valid) prices.push({ asin, price, fulfillment, flexible: row.flexible_comparable_pricing === true,
      priceOnly: row.price_reference_only === true });
    else currentPricesComplete = false;
    const keepa = history.get(asin);
    if (valid && price < floor && !hasDatedPriceHistory(keepa)) {
      if (listPrice >= floor) atOrAboveFloor = true;
      // A coupon and a checkout price alone do not establish the pre-promotion price.
      if (row.list_price_usd == null && !(listPrice > price)) {
        const terms = listingDiscountTerms(row);
        if (terms.ongoing_coupon_usd || terms.ongoing_coupon_pct) currentPricesComplete = false;
      }
    }
    if ((valid && price >= floor) || [keepa?.price_series?.price?.high, keepa?.price_series?.buybox?.high,
      keepa?.price_series?.priceFBA?.high, keepa?.window_90d?.high_usd].some(value => finite(value) && value >= floor)) {
      atOrAboveFloor = true;
    }
  }
  return { atOrAboveFloor, currentPricesComplete, prices };
}

export function finalizeSelectionEvidence(candidate, proof, { band, quotes, keepaByAsin, hasReturnReceipt }) {
  const checks = candidate.selection_checks;
  const peers = new Map((band?.mainstream_pool ?? []).map(row => [asinOf(row.asin), row]));
  const matchedFbaPeers = proof.listings.filter(row => resolveFulfillment(row) === 'FBA');
  const asOfDate = proof.cohort?.observation_date ?? candidate.as_of_date;
  const observedFbaPeers = matchedFbaPeers.filter(row =>
    resolveListingNetPrice(row).valid && resolveAgeDays(row, asOfDate) !== null);
  const activeFbaPeers = observedFbaPeers.filter(row => {
    const units = monthlySales(row);
    return units === null || units >= BUSINESS_THRESHOLDS.zombie_min_monthly_sales;
  });
  const observedPeers = peers.size ? [...peers.values()] : (activeFbaPeers.length ? activeFbaPeers : observedFbaPeers);
  const noComparablePricingPeers = proof.peers.uncertain?.size === 0 && proof.listings.every(row => resolveFulfillment(row) === 'FBM');
  const keepaObservationComplete = checks.pagination && proof.peers.complete && (noComparablePricingPeers ||
    (observedPeers.length > 0 && observedPeers.every(row => hasDatedPriceHistory(keepaByAsin.get(asinOf(row.asin))))));
  checks.keepa_peers_observed = keepaObservationComplete;
  const hasPricing = keepaObservationComplete && peers.size > 0 &&
    (band.keepa_dated_90d_verified === true || (usesAgeFallback(band) && !band.mature_regular_band?.conditional_post_coupon_observation));

  const floorEvidence = currentPriceFloorEvidence(proof.listings, keepaByAsin);
  const unresolvedComparable = !floorEvidence.currentPricesComplete || proof.peers.uncertain?.size > 0;
  const currentLow = checks.pagination && proof.peers.complete && !unresolvedComparable && !floorEvidence.atOrAboveFloor;
  const fbaPrices = currentLow ? floorEvidence.prices.filter(row => row.fulfillment === 'FBA') : [];
  const preferred = asinOf(candidate.screening?.reference_price_usd?.target_variant_asin ?? proof.target_child_asin);
  const lowCurrentPeer = fbaPrices.find(row => row.asin === preferred) ?? fbaPrices[0];
  if (lowCurrentPeer) {
    const prices = floorEvidence.prices.map(row => row.price);
    candidate.screening ??= {};
    candidate.screening.reference_price_usd = referencePriceEvidence(lowCurrentPeer.asin, lowCurrentPeer.price, prices,
      proof.demand.evidence, lowCurrentPeer);
    checks.price_floor_current_prices = { target_variant_asin: lowCurrentPeer.asin,
      upper_bound_usd: Math.max(...prices), peer_asins: [...new Set(floorEvidence.prices.map(row => row.asin))] };
  } else delete checks.price_floor_current_prices;

  const ref = candidate.screening?.reference_price_usd;
  const refAsin = asinOf(ref?.target_variant_asin);
  const refPeer = peers.get(refAsin);
  const bandPoints = new Set([...peers.values()].map(row => row.net_price_usd));
  for (const name of ['p25_usd', 'p50_usd', 'p75_usd']) bandPoints.add(band?.band?.[name]);
  const ranges = [ref?.value_range, ref?.supported_price_range].filter(range => range != null);
  const floor = BUSINESS_THRESHOLDS.minimum_reference_price_usd;
  const referenceValue = ref?.value ?? ref?.value_range?.[0];
  const belowFloor = finite(referenceValue) && referenceValue < floor;
  const validRanges = ranges.every(range => Array.isArray(range) && range.length === 2 &&
    range.every(value => finite(value) && value > 0) && range[0] <= range[1] &&
    (!finite(ref.value) || (range[0] <= ref.value && ref.value <= range[1])));
  const straddlesFloor = ranges.some(range => range[0] < floor && range[1] >= floor) ||
    (belowFloor && (floorEvidence.atOrAboveFloor || [...peers.values()].some(peer => peer.net_price_usd >= floor)));
  const lowPriceUnresolved = unresolvedComparable && belowFloor;
  const referenceMatched = !lowCurrentPeer && hasPricing && matchesObservedPrice(refPeer, referenceValue);
  const referenceBound = referenceMatched && validRanges && !straddlesFloor && !lowPriceUnresolved;
  const lowPrice = !lowCurrentPeer && validRanges && !straddlesFloor && !lowPriceUnresolved && !referenceBound &&
    verifiedLowRegularPrice(ref, proof.target_child_asin, keepaByAsin.get(refAsin), ranges);
  proof.verifiedLowRegularPrice = lowPrice || null;
  if (lowPrice) checks.price_floor_keepa = lowPrice;
  else delete checks.price_floor_keepa;
  if (hasPricing && refPeer && finite(ref.value) && !straddlesFloor && !lowPriceUnresolved && !referenceMatched && !lowPrice && !lowCurrentPeer) {
    throw new TypeError('Reference price is not derived from the retained Keepa peer ' + refAsin + '.');
  }
  for (const point of ranges.flat()) {
    if (referenceBound && !bandPoints.has(point)) throw new TypeError('Price interval is not derived from the retained Keepa peers.');
  }
  const periods = [candidate.economics, ...(candidate.economics?.operating_periods ?? [])].filter(Boolean);
  const unpriced = new Set();
  for (const period of periods) {
    for (const sc of period.scenarios ?? []) {
      const price = sc.cost_ledger?.price_usd;
      if (!finite(price)) { unpriced.add(sc); continue; }
      const isIntraBandBreakpoint = sc.is_fee_cliff_breakpoint === true ||
        sc.cost_ledger?.source_inputs?.is_fee_cliff_breakpoint === true;
      if (isIntraBandBreakpoint && hasPricing &&
          finite(band?.band?.p25_usd) && finite(band?.band?.p75_usd) &&
          price >= band.band.p25_usd - 1e-6 && price <= band.band.p75_usd + 1e-6) {
        continue;
      }
      const refs = scenarioAsins(sc);
      if (!refs.length && bandPoints.has(price)) continue;
      const targets = refs.length ? refs : [refAsin];
      for (const asin of targets) {
        const peer = peers.get(asin);
        if (!peer || !hasPricing) { unpriced.add(sc); continue; }
        if (!matchesObservedPrice(peer, price) || (finite(sc.price_anchor?.value) && !matchesObservedPrice(peer, sc.price_anchor.value))) {
          throw new TypeError('Scenario price is not derived from the retained Keepa peer ' + asin + '.');
        }
      }
    }
  }
  if (proof.marketRecheck) checks.market_recheck = true;
  checks.price_band = referenceBound && !proof.marketRecheck;
  const sp = candidate.sp_api_calibration;
  const officialPrice = sp?.fee_calibration?.listing_price_usd;
  const calibrationAsin = calibrationAsinForReference(ref, proof.physicalCalibrationAsin);
  const officialAsinBound = Boolean(calibrationAsin) && asinOf(sp?.asin) === calibrationAsin;
  const officialPriceBound = matchesObservedPrice(refPeer, officialPrice) ||
    (finite(officialPrice) && (refPeer?.list_price_usd === officialPrice || (!refPeer && ref?.value === officialPrice)));
  if (sp?.finalist_calibration_complete && refAsin &&
      (!officialAsinBound || ((refPeer || finite(ref?.value)) && !officialPriceBound))) {
    sp.finalist_calibration_complete = false;
    sp.missing_components = [...(sp.missing_components ?? []), 'selected_variant_price_binding'];
  }
  const calibrated = sp?.finalist_calibration_complete === true && officialAsinBound && officialPriceBound;
  const quoteIds = proof.verifiedQuoteIds ?? new Set(quotes.filter(verifiedSelectionQuote).map(row => row.quote_id));
  const quoteBound = scenario => {
    const id = scenario.quote_id ?? scenario.cost_ledger?.source_inputs?.quote_id ?? scenario.cost_ledger?.quote_id;
    return id ? quoteIds.has(id) : quoteIds.size === 1;
  };
  const allQuotesBound = quoteIds.size > 0 && periods.every(period => (period.scenarios ?? []).every(quoteBound));
  if (!referenceBound || unpriced.size || !allQuotesBound || !hasReturnReceipt) {
    const priceGap = straddlesFloor ? '同规格价格区间跨过售价门槛，需拆分或复核价格。' : '缺少同款验图和原始价格依据。';
    if (!referenceBound && !lowPrice && !lowCurrentPeer && ref) {
      candidate.screening.reference_price_usd = { ...ref, value: null, value_range: null, supported_price_range: null, matched_spec: false, reason: priceGap };
    }
    for (const period of periods) {
      for (const sc of period.scenarios ?? []) {
        if (referenceBound && !unpriced.has(sc) && hasReturnReceipt && quoteBound(sc)) continue;
        // An empty scenario can also mean the price is known but procurement or packaging is pending.
        const gaps = [
          (!referenceBound || (unpriced.has(sc) && sc.cost_ledger)) && priceGap,
          !quoteBound(sc) && '缺少已核的同厂齐套百套报价。',
          !hasReturnReceipt && '缺少类目退货率原始回执。',
        ].filter(Boolean);
        sc.coherent = false;
        sc.assumptions = [...new Set([...(sc.assumptions ?? []), ...gaps])];
        delete sc.margin;
        delete sc.contribution_usd;
      }
    }
  }
  checks.finalist_calibrated = calibrated;
  if (!checks.main_entry || !checks.pagination || !checks.visual_peers ||
      !checks.price_band || unpriced.size || !allQuotesBound || !hasReturnReceipt) {
    candidate.selection_hold = 'pending_evidence';
  }
  return checkSelectionPriceCoverage(candidate, hasPricing);
}

export function bindMarketFacts(candidate, proof, payloads, { form, baseDir, rawReceiptDirs }) {
  const allowed = new Map(payloads.map(item => [resolveReceiptFile(baseDir, item.source_id), item.source_id]));
  candidate.market = proof.categoryReport?.market ?? null;
  const screening = candidate.screening ??= {};
  const target = asinOf(form.target_child_asin ?? proof.physicalCalibrationAsin ?? proof.target_child_asin);
  const dateCheck = proof.peers.dateChecks.get(target);
  if (dateCheck && (dateCheck.value || !screening.strong_date_dependency)) {
    const [digest] = dateCheck.evidence;
    proof.sources.set(digest, { source: 'luna-triage', receipt_sha256: digest, observed_at: null, verified_on: candidate.card_as_of_date });
    screening.strong_date_dependency = { ...dateCheck, target_asin: target,
      reason: dateCheck.value ? '当前规格明确依赖特定节日或年份。' : '当前商品已核对，未发现节日或年份过后即无法销售的特征。' };
  }
  proof.rubricPackets = {};
  candidate.evidence ??= [];
  for (const item of payloads) {
    if (item.body?.receipt || !item.canonicalSha) continue;
    const original = proof.sources.get(item.canonicalSha);
    if (original && !candidate.evidence.some(row => row.id === item.source_id)) {
      candidate.evidence.push({ id: item.source_id, ...original });
    }
  }
  for (const item of payloads) {
    if (item.body?.receipt?.task !== 'review-judge') continue;
    const sourceDir = resolve(baseDir, rawReceiptDirs?.[item.source_id] ?? '.');
    const line = readSelectionWorkflowLine(item.body, 'review-judge', { form, baseDir: sourceDir });
    const output = line?.result.output ?? line?.result;
    if (!output || !['supported_opportunity', 'purchase_entry_match'].includes(output.item_id) ||
        !output.evidence_refs.length || !output.evidence_refs.every(ref => allowed.has(resolveReceiptFile(sourceDir, ref)))) continue;
    for (const ref of output.evidence_refs) {
      const source = allowed.get(resolveReceiptFile(sourceDir, ref));
      if (ref !== source) proof.sources.set(ref, proof.sources.get(source));
    }
    const key = 'review-judge:' + output.item_id;
    if (proof.rubricPackets[key] && proof.rubricPackets[key].receipt_sha256 !== line.receipt_sha256) {
      throw new TypeError('Conflicting rubric receipts for ' + form.form_id + ' ' + output.item_id);
    }
    proof.rubricPackets[key] = rebaseCardEvidence(item.body, sourceDir, baseDir);
  }
}

export function observedPriceOffers(proof, candidate) {
  const band = proof.pricing?.band;
  const pool = [...(band?.mainstream_pool ?? [])].sort((a, b) => a.net_price_usd - b.net_price_usd || a.asin.localeCompare(b.asin));
  const ref = asinOf(candidate.screening?.reference_price_usd?.target_variant_asin);
  const p25 = band?.band?.p25_usd;
  const p75 = band?.band?.p75_usd;
  const anchorPeers = [
    pool.find(row => row.net_price_usd === p25),
    pool.find(row => asinOf(row.asin) === ref),
    pool.find(row => row.net_price_usd === p75),
  ].filter(Boolean);
  const selectedByAsin = new Map(anchorPeers.map(row => [asinOf(row.asin), row]));
  function offerKey(price, offer) {
    return canonicalJson([
      price, offer?.list_price_usd ?? price, offer?.ongoing_coupon_usd ?? 0, offer?.ongoing_coupon_pct ?? 0,
      offer?.prime_exclusive_discount_usd ?? 0, offer?.prime_exclusive_discount_pct ?? 0,
      offer?.coupon_campaign_units ?? null, offer?.coupon_redemption_share ?? null, offer?.include_coupon_campaign_flat ?? null,
    ]);
  }
  const seenOfferKeys = new Set(anchorPeers.map(row => offerKey(row.net_price_usd, row.band_offer)));
  // Include all distinct surviving [P25, P75] coupon/tier offers so heavy-coupon interior peers are never omitted.
  if (finite(p25) && finite(p75)) {
    for (const row of pool) {
      if (!finite(row.net_price_usd) || row.net_price_usd < p25 - 1e-9 || row.net_price_usd > p75 + 1e-9) continue;
      const asin = asinOf(row.asin);
      if (selectedByAsin.has(asin)) continue;
      const key = offerKey(row.net_price_usd, row.band_offer);
      if (seenOfferKeys.has(key)) continue;
      seenOfferKeys.add(key);
      selectedByAsin.set(asin, row);
    }
  }
  const peers = [...selectedByAsin.values()].sort((a, b) => a.net_price_usd - b.net_price_usd || a.asin.localeCompare(b.asin));
  const anchorPeer = peers.find(row => asinOf(row.asin) === ref) ?? peers[0] ?? null;

  const cliffScope = {
    low_usd: p25, high_usd: p75,
    fee_category: proof.feeCategory ?? candidate.fee_category ?? null,
    referral_schedule: proof.referralSchedule ?? candidate.referral_schedule ?? null,
  };
  const breakpointSpecs = new Map();
  for (const row of peers) {
    const offers = computeIntraBandFeeCliffOffers2027({ ...row.band_offer, ...cliffScope });
    for (const { price_usd, list_price_usd } of offers) {
      const cliff_offer = list_price_usd === undefined ? {}
        : { ...row.band_offer, list_price_usd, net_effective_price_usd: price_usd };
      const key = offerKey(price_usd, cliff_offer);
      if (seenOfferKeys.has(key)) continue;
      seenOfferKeys.add(key);
      const priceId = list_price_usd === undefined ? price_usd.toFixed(2)
        : `${price_usd.toFixed(2)}-list-${list_price_usd.toFixed(2)}`;
      // Preserve existing IDs for unambiguous prices. Distinct coupons can settle to the same cent.
      const suffix = breakpointSpecs.has(priceId) ? `${priceId}-${row.asin}` : priceId;
      breakpointSpecs.set(suffix, { price_usd, cliff_offer, suffix });
    }
  }
  const intraBandBreakpoints = [...breakpointSpecs.values()]
    .sort((a, b) => a.price_usd - b.price_usd || a.suffix.localeCompare(b.suffix));

  return [
    ...peers.map(peer => ({
      suffix: peer.asin, target_variant_asin: asinOf(peer.asin), price_usd: peer.net_price_usd, offer: peer.band_offer,
    })),
    ...intraBandBreakpoints.map(spec => ({
      suffix: 'cliff-' + spec.suffix, target_variant_asin: asinOf(anchorPeer.asin),
      price_usd: spec.price_usd, offer: spec.cliff_offer, is_fee_cliff_breakpoint: true,
    })),
  ];
}
