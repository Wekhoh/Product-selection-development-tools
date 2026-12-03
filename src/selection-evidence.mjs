import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { buildVerifiedComparableDemandMetric, monthlySales } from './comparable-demand.mjs';
import { resolveTargetChildSalesObservation } from './observations.mjs';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { invalid1688ReadbackField } from './contracts.mjs';
import { listingDiscountTerms } from './price-band.mjs';
import { checkSelectionPriceCoverage, scenarioAsins } from './peer-comparability-rulings.mjs';
import { isFailedOrEmptyRawReceipt, parseMcpReceiptText, unwrapMcpEnvelope } from './adapters/mcp-envelope.mjs';
import { ingestSellerSpriteMonthlyArchiveMarket } from './adapters/sellersprite.mjs';
import { extractSifThreeTierBidPlan } from './adapters/sif.mjs';
import { workflowFactDigest } from './adapters/task-receipt.mjs';
import { packSpecMatcherInputs } from './openai/peer-spec-matches.mjs';
import { batchValidationInput } from './openai/batch-workflow.mjs';
import { legacyLunaTriageId, legacyResponseRequestIds, legacyWireBindsWorkflow,
  workflowLogicalRequestId, workflowScope } from './openai/idempotent-executor.mjs';
import {
  buildStage1DecisionsRequests, MAX_CONTACT_SHEET_TILES, parseWorkflowTaskResult,
  freezeWorkflowTaskContext, normalizeUsDesignPatentId, WORKFLOW_RESPONSES_TASKS,
} from './openai/workflow-tasks.mjs';
import { canonicalJson, sha256Hex, isPlainObject, normalizeQueryKey, finite } from './utils/objects.mjs';

import { PASSED_1688_VISION_VERDICTS } from './sourcing-factories.mjs';

const asinOf = value => typeof value === 'string' ? value.trim().toUpperCase() : '';

function artifact(packet, key, baseDir) {
  if (!packet) return null;
  return packet[key + '_file']
    ? JSON.parse(readFileSync(resolve(baseDir, packet[key + '_file']), 'utf8'))
    : packet[key];
}

function verifiedWorkflowReceipt(packet, receipt, baseDir) {
  if (!receipt || (!packet?.receipt_file && !packet?.receipt_sha256)) return null;
  const digest = sha256Hex(canonicalJson(receipt));
  if (packet.receipt_sha256 && packet.receipt_sha256 !== digest &&
      (!packet.receipt_file || sha256Hex(readFileSync(resolve(baseDir, packet.receipt_file))) !== packet.receipt_sha256)) return null;
  return digest;
}

function readComparablePages({ pages = [], page_files = [] } = {}, baseDir, registered) {
  const files = page_files.map(file => parseMcpReceiptText(readFileSync(resolve(baseDir, file), 'utf8'), file));
  if (registered && pages.some(page => !registered.has(sha256Hex(canonicalJson(page))))) return [];
  const records = [...files, ...pages];
  return records.map(raw => {
    if (isFailedOrEmptyRawReceipt(raw)) throw new Error('Comparable search page is unavailable.');
    const body = unwrapMcpEnvelope(raw) ?? raw;
    return isPlainObject(body?.data) && Array.isArray(body.data.items) ? body.data : body;
  });
}

function matchesForm(input, form) {
  const scope = workflowScope(input);
  if (scope.form_id !== form.form_id) return false;
  if (scope.spec_version != null && scope.spec_version !== form.spec_version) return false;
  if (scope.spec_sha256 != null && scope.spec_sha256 !== form.spec_sha256) return false;
  return scope.spec_sha256 != null || scope.spec_version != null || form.spec_version === 1;
}

function wireFields(value, schema) {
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
  return Boolean(ledger.db.prepare(`
    SELECT 1 FROM card_workflow_receipts
     WHERE form_id = ? AND spec_version = ? AND spec_sha256 = ? AND task = ?
       AND input_sha256 = ? AND receipt_sha256 = ?
       AND COALESCE(json_extract(packet_json, '$.account_scope'), 'openai-default') = ?
  `).get(form.form_id, form.spec_version, form.spec_sha256, task, sha256Hex(canonicalJson(input)), receiptSha, accountScope));
}

function historicSubmissionModel(task, input, options, requestId, accountScope, allowLegacyId) {
  const descriptor = WORKFLOW_RESPONSES_TASKS[task];
  const admitted = freezeWorkflowTaskContext(task, input);
  // The first generation saved only the admission ID. Reproduce the signed
  // protocol, including candidate revision and any image/ASIN/patent binding.
  for (const build of [descriptor.archivedRequest, descriptor.buildRequest].filter(Boolean)) {
    const request = build(admitted, options);
    if (requestId === workflowLogicalRequestId(task, admitted, request, accountScope) ||
        (allowLegacyId && requestId.startsWith('cli-task-') &&
          legacyResponseRequestIds(task, admitted, request, accountScope).includes(requestId))) return request.model;
  }
  return null;
}

// Validate each line against the input actually paired with its custom_id, including
// mixed Batch receipts where some items were fulfilled locally before submission.
export function readSelectionWorkflowLine(packet, expectedTask, { form = null, waveId = null, baseDir = process.cwd(), receiptLedger = null } = {}) {
  const receipt = artifact(packet, 'receipt', baseDir);
  const outputSha = verifiedWorkflowReceipt(packet, receipt, baseDir);
  if (!outputSha) return null;
  const manifest = packet.custom_id != null ? artifact(packet, 'manifest', baseDir) : null;
  const task = packet.custom_id != null ? manifest?.task : receipt.task;
  if (Array.isArray(expectedTask) ? !expectedTask.includes(task) : expectedTask !== task) return null;
  const accountScope = packet.account_scope ?? receipt.account_scope ?? 'openai-default';
  let input, result, requestId, options, source, savedContext;
  let native = null;
  if (packet.custom_id != null) {
    const id = packet.custom_id;
    const sources = manifest?.items?.filter(line => line.custom_id === id) ?? [];
    if (sources.length !== 1) return null;
    input = sources[0].input;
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
    input = artifact(packet, 'input', baseDir);
    if (task === 'spec-matcher-pack' && packet.peer_input_range != null) {
      const { offset, count } = packet.peer_input_range;
      if (!Array.isArray(input) || !Number.isSafeInteger(offset) || offset < 0 ||
          !Number.isSafeInteger(count) || count < 1 || offset + count > input.length) return null;
      input = packSpecMatcherInputs(input.slice(offset, offset + count));
    }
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
  const idPrefix = requestId.startsWith('cli-task-') && packet.custom_id == null ? 'cli-task-' : 'wf:' + task + ':';
  if (!requestId.startsWith(idPrefix) || !/^[0-9a-f]{64}$/.test(requestId.slice(idPrefix.length))) return null;

  let model = native?.model ?? receipt.receipt?.model ?? receipt.model;
  if (source.workflow_fact_sha256 != null) {
    const expected = workflowFactDigest({ task, accountScope, inputSha256: sha256Hex(canonicalJson(input)), requestId, model, result });
    if (expected !== source.workflow_fact_sha256) return null;
  } else if (savedContext) {
    if (savedContext.task !== task || savedContext.logical_request_id !== requestId) return null;
    const frozen = freezeWorkflowTaskContext(task, input);
    const saved = canonicalJson(savedContext.input);
    if (saved !== canonicalJson(frozen) &&
        saved !== canonicalJson(batchValidationInput(frozen, WORKFLOW_RESPONSES_TASKS[task].buildRequest(frozen, options)))) return null;
  } else if (!hasAdmittedCardReceipt(receiptLedger, form, task, input, outputSha, accountScope)) {
    const matchedModel = historicSubmissionModel(task, input, options, requestId, accountScope, packet.custom_id == null);
    if (!matchedModel) return null;
    model ??= matchedModel;
  }
  // These receipts contain derived provenance fields. Recompute them from the
  // original input; only the actual provider schema belongs in the parser.
  const wire = result.output ?? wireFields(result, WORKFLOW_RESPONSES_TASKS[task].schema);
  const parsed = parseWorkflowTaskResult(task, wire, input);
  if (native) {
    const recorded = parseWorkflowTaskResult(task, JSON.parse(native.raw_receipt_json), input);
    if (canonicalJson(recorded) !== canonicalJson(parsed)) return null;
  }
  return { input, result: parsed, receipt_sha256: outputSha, model };
}

export function boundContactSheets(packet, input, listings, receipt, baseDir, { allowMetadata = false } = {}) {
  if (!verifiedWorkflowReceipt(packet, receipt, baseDir)) return false;
  const images = packet.sheet_files?.map(file =>
    'data:image/png;base64,' + readFileSync(resolve(baseDir, file)).toString('base64')) ?? packet.sheet_images ?? [];
  if (!Array.isArray(images) || (!images.length && !allowMetadata) ||
      (images.length && images.length !== Math.ceil(listings.length / MAX_CONTACT_SHEET_TILES))) return false;
  const candidates = listings.map((row, i) => ({ ...row, candidate_id: row.candidate_id ?? row.asin ?? row.id,
    ...(images.length ? { tile_index: row.tile_index ?? row.idx ?? i % MAX_CONTACT_SHEET_TILES + 1 } : {}) }));
  const requests = buildStage1DecisionsRequests({ candidates, targetSpec: input.target_spec,
    imageDetail: packet.detail ?? 'high',
    ...(images.length > 1 ? { contactSheetDataUrls: images } : { contactSheetDataUrl: images[0] ?? null }) });
  return requests.length === receipt.receipts?.length && requests.every((request, i) => {
    const row = receipt.receipts[i];
    if (row?.status !== 'completed' || row.content_status !== 'usable') return false;
    if (row.logical_request_id === workflowLogicalRequestId('luna-triage', input, request, packet.account_scope)) return true;
    if (typeof row.logical_request_id !== 'string' || !row.logical_request_id.startsWith('cli-triage-') ||
        images.length > 1 || !legacyWireBindsWorkflow(input, request) ||
        (images.length && !images[0].startsWith('data:image/png;base64,'))) return false;
    const legacyId = legacyLunaTriageId({ accountScope: packet.account_scope, candidates, input, detail: packet.detail ?? 'high',
      sheetBytes: images.map(url => Buffer.from(url.slice('data:image/png;base64,'.length), 'base64')) });
    return row.logical_request_id === legacyId + '-chunk-' + (i + 1);
  });
}

export function* peerMatchPackets(proof, baseDir) {
  for (const packet of proof.spec_matches ?? []) {
    if (!packet.pack_file) {
      yield { packet, directory: baseDir };
      continue;
    }
    const file = resolve(baseDir, packet.pack_file);
    const directory = dirname(file);
    const bundle = JSON.parse(readFileSync(file, 'utf8'));
    const inputFiles = new Map();
    for (const item of bundle.packets ?? []) {
      const inputFile = resolve(directory, item.input_file);
      if (!inputFiles.has(inputFile)) inputFiles.set(inputFile, JSON.parse(readFileSync(inputFile, 'utf8')));
      const { input_file, ...rest } = item;
      yield { packet: { ...rest, input: inputFiles.get(inputFile) }, directory };
    }
  }
}

function matchPeerCohort(proof, rows, form, baseDir, receiptLedger) {
  const selected = new Set(), excluded = new Set(), inspected = new Set(), zoom = new Set();
  let offset = 0;
  let complete = rows.length > 0;
  for (const packet of proof.stage1_sheets ?? []) {
    const input = artifact(packet, 'input', baseDir);
    const receipt = artifact(packet, 'receipt', baseDir);
    const listings = input?.listings ?? input?.candidates;
    const results = receipt?.triage?.items;
    if (!Array.isArray(listings) || !listings.length || !Array.isArray(results) ||
        results.length !== listings.length || !matchesForm(input, form) ||
        receipt.status !== 'ready' || receipt.content_status !== 'usable' ||
        !boundContactSheets(packet, input, listings, receipt, baseDir)) {
      complete = false;
      continue;
    }
    const byId = new Map(results.map(row => [asinOf(row.candidate_id), row]));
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
      if (row.gate0_status === 'prohibited' || row.gate0_status === 'skipped_red_ocean' ||
          ['different_mechanism', 'accessory_or_consumable_decoy'].includes(row.visual_cluster)) excluded.add(asin);
      else if (row.gate0_status === 'allowed' && !row.gate0_refused &&
          ['exact_peer', 'unclear_needs_zoom'].includes(row.visual_cluster)) zoom.add(asin);
      else complete = false;
    }
    offset += listings.length;
    // A non-final partial sheet could silently substitute extra sheets of hand-picked peers.
    if (offset < rows.length && offset % MAX_CONTACT_SHEET_TILES !== 0) complete = false;
  }
  const matched = new Set();
  const admitMatch = (asin, photos, result) => {
    if (!zoom.has(asin) || matched.has(asin) || !Array.isArray(photos) || photos.length < 2 ||
        photos.some(photo => typeof photo !== 'string' || !photo.startsWith('data:image/'))) {
      complete = false;
      return;
    }
    matched.add(asin);
    if (result.verdict === 'mismatch' || result.comparable_for_q31 === false) excluded.add(asin);
    else if (result.verdict === 'unknown' || result.comparable_for_q31 === 'unknown') return;
    else if (['exact_match', 'approximate_match'].includes(result.verdict) && result.comparable_for_q31 === true) selected.add(asin);
    else complete = false;
  };
  for (const { packet, directory } of peerMatchPackets(proof, baseDir)) {
    const line = readSelectionWorkflowLine(packet, ['spec-matcher', 'spec-matcher-pack'], { form, baseDir: directory, receiptLedger });
    if (!line) { complete = false; continue; }
    if (line.result.contract === 'SpecMatcherPack') {
      const byAsin = new Map(line.result.matches.map(row => [row.asin, row]));
      for (const peer of line.input.peers) {
        admitMatch(peer.asin, peer.image_indices.map(index => line.input.images[index]), byAsin.get(peer.asin));
      }
    } else {
      admitMatch(asinOf((line.input.peer_listing ?? line.input.subject_spec)?.asin),
        line.input.images ?? line.input.image_urls, line.result);
    }
  }
  return { selected, excluded, complete: complete && inspected.size === rows.length && matched.size === zoom.size };
}

function selectedBids(line, entry) {
  if (!line) return null;
  const { main_entries, long_tail_opportunistic_terms, evidence_refs, ...scope } = line.result;
  const observed = line.input.reverse_receipts.flatMap(source =>
    source.terms.map(row => ({ ...row, provider: source.provider })));
  const queries = main_entries.flatMap(term => observed.filter(row => normalizeQueryKey(row.query) === normalizeQueryKey(term)));
  const plan = extractSifThreeTierBidPlan({ ...scope, queries, evidence: evidence_refs, volume_period: entry.cpc_common_period });
  plan.long_tail_opportunistic_terms = long_tail_opportunistic_terms.map(query => ({ query }));
  return plan;
}

// A public grant number is a lead for this specification. Only the existing
// signed visual comparison can establish that the grant covers its design.
export function readPublicDesignPrescreen(entry, form, baseDir) {
  const patents = new Map();
  for (const packet of entry.selection_evidence?.public_design_patents ?? []) {
    const input = artifact(packet, 'input', baseDir);
    if (!input || !matchesForm(input, form)) continue;
    const receipt = artifact(packet, 'receipt', baseDir);
    const digest = verifiedWorkflowReceipt(packet, receipt, baseDir);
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
    patents.set(claimedId, { patent_id: claimedId, patent_url: url.origin + url.pathname,
      legal_status_hint: status, receipt_sha256: digest, next_action: next });
  }
  return [...patents.values()];
}

function woodOrMagneticFreight(entry, form) {
  const candidate = entry.candidate ?? entry;
  const physical = entry.form?.physical_spec ?? entry.physical_spec ?? candidate.physical_spec ?? {};
  if ([entry, candidate, candidate.operations, form, physical].some(source =>
    source?.is_wood_or_magnetic === true || source?.contains_magnets === true || source?.is_solid_wood === true)) return true;
  // These are material and construction fields of the specification, independent of peer pricing.
  const material = [physical.material, form?.grade_or_material].filter(Boolean).join(' ');
  const construction = [material, physical.structure].filter(Boolean).join(' ').toLowerCase().replace(/[_-]+/g, ' ');
  const actual = construction.replace(/\b(?:non\s*|without\s+)(?:magnets?|magnetic)\b|无磁|非磁性/g, '')
    .replace(/\b(?:faux wood|wood (?:look|effect|grain))\b|仿木纹?/g, '');
  return /\b(?:magnets?|magnetic|wood|wooden|hardwood|softwood|olivewood|walnut|solid (?:oak|maple|beech|pine|teak))\b|磁吸|磁铁|磁石|实木|原木/.test(actual);
}

export function readSelectionEvidence(entry, form, baseDir, asOfDate = entry.as_of_date ?? new Date().toISOString().slice(0, 10), registered = null, receiptLedger = null) {
  const proof = entry.selection_evidence ?? {};
  const main = readSelectionWorkflowLine(proof.main_purchase_entry, 'main-purchase-entry', { form, baseDir });
  const pages = readComparablePages(entry.demand_pages, baseDir, registered);
  const rows = pages.flatMap(page => page.items ?? []);
  const peers = matchPeerCohort(proof, rows, form, baseDir, receiptLedger);
  const pageEvidence = [...(entry.demand_pages?.page_files ?? []),
    ...(entry.demand_pages?.pages ?? []).map(page => sha256Hex(canonicalJson(page)))];
  const demand = buildVerifiedComparableDemandMetric({ ...entry.demand_pages, pages, evidence: pageEvidence,
    excluded_asins: rows.filter(row => !peers.selected.has(asinOf(row.asin))).map(row => row.asin) });
  const listings = rows.filter(row => peers.selected.has(asinOf(row.asin)));
  const target = asinOf(form.target_child_asin ?? entry.sp_api_calibration_inputs?.asin ??
    (entry.candidate ?? entry).screening?.reference_price_usd?.target_variant_asin ?? listings[0]?.asin);
  const leafPath = leafPathForPeer(target, listings, entry.sp_api_calibration_inputs?.catalogItemRaw);
  const ranking = readLeafRanking(entry, leafPath.at(-1), baseDir, registered, receiptLedger);
  return { main, bids: selectedBids(main, entry), demand, peers, listings, target_child_asin: target, leafPath,
    public_design_patents: readPublicDesignPrescreen(entry, form, baseDir),
    is_wood_or_magnetic: woodOrMagneticFreight(entry, form),
    q31: Boolean(ranking), complete_leaf_count: ranking?.complete_count ?? null,
    cohort: leafCohort(entry, ranking, peers, asOfDate), ranking };
}


function leafPathForPeer(target, listings, catalogRaw) {
  const exact = listings.find(row => asinOf(row.asin) === target);
  const pathOf = row => String(row?.nodeIdPath ?? row?.leaf_node_id ?? '').split(/[:/>]/).map(value => value.trim()).filter(Boolean);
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

function matchesFirstLeafPage(request, node, size) {
  if (!isPlainObject(request) || Object.entries(request).some(([key, value]) =>
    !LEAF_RANKING_FIELDS.has(key.toLowerCase().replaceAll('_', '')) && populatedQueryCondition(value))) return false;
  const paths = request.node_paths ?? request.nodePaths ?? request.nodeIdPaths;
  const path = Array.isArray(paths) && paths.length === 1 ? paths[0] : null;
  const requestedNode = request.node ?? request.nodeId ?? String(request.categoryId ?? request.nodeIdPath ?? path ?? '').split(/[:/>]/).at(-1);
  const cursor = request.page?.cursor;
  const number = request.pageNum ?? request.page_num ?? request.page_number ?? (Number.isInteger(request.page) ? request.page : null);
  const first = number != null ? number === 1 : cursor === 0 || cursor === '0';
  const requestSize = request.pageSize ?? request.page_size ?? request.size ?? request.page?.size ?? size;
  return ['Y', true].includes(request.filterSub ?? request.filtersub) && String(requestedNode) === node &&
    requestSize === 100 && first;
}

function readLeafRanking(entry, node, baseDir, registered, receiptLedger) {
  const bytes = entry.q31_page_file ? readFileSync(resolve(baseDir, entry.q31_page_file)) : null;
  const raw = bytes ? parseMcpReceiptText(bytes.toString('utf8'), entry.q31_page_file) : entry.q31_page;
  if (!node || !raw || isFailedOrEmptyRawReceipt(raw)) return null;
  const digest = sha256Hex(canonicalJson(raw));
  if (!bytes && registered && !registered.has(digest)) return null;
  const body = unwrapMcpEnvelope(raw);
  const page = body?.page;
  const items = body?.items;
  if (!Array.isArray(items) || !items.length || items.length > 100 || page?.truncated === true ||
      (items.length < 100 && page?.hasMore !== false)) return null;

  // SellerSprite can return only rows. A completed original request identifies exactly
  // what those bytes answer. Re-importing hand-written query parameters supplies no such link.
  const bodyDigest = body === raw ? digest : sha256Hex(canonicalJson(body));
  const nativeRequests = receiptLedger?._hasTable('api_request_ledger') ? receiptLedger.db.prepare(`
    SELECT normalized_params_json FROM api_request_ledger
    WHERE provider = 'sellersprite' AND tool_name = 'asin_list' AND marketplace = 'US'
      AND mode = 'fresh_observation' AND status = 'completed'
      AND payload_sha256 IN (?, ?, ?)
  `).all(digest, bytes ? sha256Hex(bytes) : digest, bodyDigest)
    .map(row => JSON.parse(row.normalized_params_json)) : [];
  const queries = [raw.request, body?.request, ...nativeRequests].filter(Boolean);
  if (!queries.length) queries.push(body);
  if (!queries.every(query => matchesFirstLeafPage(query, node, page?.size))) return null;
  const metadata = [raw, body, ...queries].filter(Boolean);
  const orderFields = metadata.flatMap(query => [query.order?.field, query.orderField, query.order_field, query.orderfield]
    .filter(field => field != null));
  if (!orderFields.length || orderFields.some(field => !['bsr', 'bsr_rank', 'rank', 'sub_bsr'].includes(field)) ||
      metadata.some(query => query.desc === true || query.order?.desc === true || String(query.order?.direction).toLowerCase() === 'desc')) return null;
  const rankOf = row => row.subcategories?.find(category => String(category.code) === node)?.rank ??
    (String(row.current_bsr_node ?? row.leaf_node_id) === node ? row.current_bsr_rank ?? row.leaf_bsr_rank : null);
  const ranked = items.map(row => ({ row, rank: rankOf(row) }));
  if (ranked.some(({ rank }, index) => !Number.isInteger(rank) || rank < 1 ||
      (index > 0 && rank < ranked[index - 1].rank))) return null;
  const asins = new Set(items.map(row => asinOf(row.asin)));
  const families = Map.groupBy(ranked, ({ row }) => asinOf(row.parent_asin ?? row.parentAsin ?? row.parent ?? row.asin));
  if (asins.has('') || asins.size !== items.length || (page?.hasMore !== false && families.size < 100)) return null;
  return { node, families, complete_count: page?.hasMore === false && families.size < 100 ? families.size : null };
}

function leafCohort(entry, ranking, peers, date) {
  const template = (entry.candidate ?? entry).newcomer_cohort ?? {};
  const evidence = ranking ? [entry.q31_page_file ?? sha256Hex(canonicalJson(entry.q31_page))] : [];
  const dateEnd = date.slice(0, 10);
  const from = new Date(dateEnd + 'T00:00:00Z');
  from.setUTCDate(from.getUTCDate() - 29);
  const period = from.toISOString().slice(0, 10) + '/' + dateEnd;
  const current = { scope: 'current_relevant_bsr_top100', observation_basis: 'current_latest_30_days',
    observation_date: dateEnd, period, grain: template.grain === 'target_child_units' ? 'target_child_units' : 'family',
    niche: template.niche ?? (entry.form?.buyer_task ?? 'Target specification'), relevant_bsr_node: ranking?.node ?? null,
    query_complete: Boolean(ranking), reference_supported: Boolean(ranking), evidence, members: [] };
  const families = [];
  for (const [family, records] of ranking?.families ?? []) {
    const chosen = records.find(({ row }) => peers.selected.has(asinOf(row.asin))) ?? records[0];
    const row = chosen.row;
    const asin = asinOf(row.asin);
    const comparable = peers.selected.has(asin);
    const excluded = records.every(({ row: sibling }) => peers.excluded.has(asinOf(sibling.asin)));
    const status = comparable ? 'comparable' : excluded ? 'excluded_different_task' : 'unknown';
    const value = current.grain === 'target_child_units' ? resolveTargetChildSalesObservation(row) : { value: monthlySales(row) };
    const base = { asin, family_id: family, comparability_verdict: status, evidence,
      units_30d: { ...value, unit: 'units', grain: current.grain, period, evidence } };
    families.push(base);
    const launch = row.availableDate ?? row.launch_date;
    const age = typeof launch === 'string' ? (Date.parse(dateEnd) - Date.parse(launch.slice(0, 10))) / 86400000 : NaN;
    if (Number.isFinite(age) && (age > BUSINESS_THRESHOLDS.newcomer_max_age_days || age < 0)) continue;
    current.members.push({ ...base, status: excluded ? 'excluded' : comparable ? 'qualified' : 'pending',
      reason: comparable ? '同规格比对回执已绑定。' : excluded ? '该规格有图像排除依据。' : '榜内新品尚无可绑定的规格比对回执。',
      launch_date: launch ?? null, current_bsr_node: ranking.node, current_bsr_rank: chosen.rank,
      ratings: { value: row.reviewCount ?? row.rating_count ?? null, unit: 'count', evidence } });
  }
  current.market_reference = { scope: 'current_relevant_bsr_top100_all_ages', node: current.relevant_bsr_node,
    period, grain: current.grain, deduplicated: true, coverage_supported: Boolean(ranking), evidence, families };
  return current;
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
  return [peer.keepa_steady_reference?.price_usd, peer.net_price_usd].some(value =>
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
  if (!ranges.every(range => Array.isArray(range) && range.length === 2 && observed.has(range[0]) &&
      observed.has(range[1]) && range[0] <= Math.min(median, plateau) && range[1] >= regularUpper && range[1] < floor)) return null;
  return { target_variant_asin: asin, regular_median_usd: median, dominant_plateau_usd: plateau,
    upper_bound_usd: Math.max(ref.value, regularUpper, ...ranges.map(range => range[1])), from: window.from, through: window.through };
}

export function deriveSelectionReference(candidate, proof, target) {
  const band = proof.pricing.band;
  if (!proof.peers.complete || !proof.demand.pagination_stopped_at_tail_floor || !band) return;
  const existing = candidate.screening?.reference_price_usd ?? {};
  const wanted = asinOf(target ?? existing.target_variant_asin);
  const peer = wanted ? band.mainstream_pool.find(row => asinOf(row.asin) === wanted)
    : band.mainstream_pool.find(row => row.net_price_usd === band.band?.p50_usd);
  if (peer?.fulfillment !== 'FBA' || !proof.pricing.history.get(asinOf(peer.asin))?.has_timestamps) return;
  candidate.screening ??= {};
  const anchors = [band.band?.p25_usd, peer.net_price_usd, band.band?.p75_usd].filter(finite);
  candidate.screening.reference_price_usd = { target_variant_asin: peer.asin, unit: 'USD',
    supported_price_range: [Math.min(...anchors), Math.max(...anchors)],
    matched_spec: true, fulfillment_channel: 'FBA', sales_history_supported: true,
    value: peer.net_price_usd, evidence: proof.demand.evidence };
}

export function verifiedSelectionQuote(quote) {
  const vision = quote?.vision_inspection;
  return quote?.quote_status === 'verified' && quote.actual_complete_sets >= BUSINESS_THRESHOLDS.min_order_units &&
    !invalid1688ReadbackField(quote.ui_readback, { allowQuantityAlias: true }) &&
    Boolean(quote.redacted_webp_sha256 && quote.vision_receipt_sha256) &&
    PASSED_1688_VISION_VERDICTS.includes(vision?.spec_match_verdict) &&
    Array.isArray(vision.component_gaps) && vision.component_gaps.length === 0;
}

// A scenario specification selects evidence. Numeric inputs come from the same
// records that will verify the ledger. A complete older recipe may still be
// shown as a conditional stress case when a sourcing receipt is pending.
export function selectionScenarioInputs(recipe, candidate, proof, quotes) {
  const target = asinOf(recipe.target_variant_asin ?? candidate.screening?.reference_price_usd?.target_variant_asin);
  const peer = proof.pricing.band?.mainstream_pool?.find(row => asinOf(row.asin) === target);
  const validQuotes = quotes.filter(verifiedSelectionQuote);
  const quote = recipe.quote_id ? validQuotes.find(row => row.quote_id === recipe.quote_id)
    : (validQuotes.length === 1 ? validQuotes[0] : null);
  if (peer && finite(recipe.price_usd) && !matchesObservedPrice(peer, recipe.price_usd)) {
    throw new TypeError('Scenario price is not derived from the retained Keepa peer ' + target + '.');
  }
  const goods = quote && finite(quote.goods_cny_total) && quote.actual_sets > 0
    ? quote.goods_cny_total / quote.actual_sets : null;
  for (const [provided, observed, name] of [
    [recipe.goods_cny_per_unit, goods, 'goods_cny_per_unit'],
    [recipe.fx_cny_per_usd, quote?.fx_cny_per_usd, 'fx_cny_per_usd'],
    [recipe.return_ratio, proof.observedReturn, 'return_ratio'],
  ]) {
    if (finite(provided) && finite(observed) && Math.abs(provided - observed) > 1e-6) {
      throw new TypeError('Scenario ' + recipe.id + ' ' + name + ' disagrees with the source receipt.');
    }
  }
  const peerTerms = peer && (peer.single_coupon_fraction ?? peer.discount_fraction) < BUSINESS_THRESHOLDS.heavy_single_coupon_pct_threshold &&
    (peer.observed_checkout_net_price_usd == null || peer.net_price_usd === peer.observed_checkout_net_price_usd)
    ? listingDiscountTerms(peer) : {};
  const inputs = { ...recipe,
    ...(Object.keys(peerTerms).length ? { list_price_usd: peer.list_price_usd, ...peerTerms } : {}),
    ...(peer ? { net_effective_price_usd: peer.net_price_usd } : {}),
    target_variant_asin: target, quote_id: quote?.quote_id ?? recipe.quote_id,
    saleable_unit: recipe.saleable_unit ?? candidate.economics?.saleable_unit ?? '1 complete set',
    evidence: recipe.evidence ?? proof.demand.evidence,
    price_usd: peer?.net_price_usd ?? recipe.price_usd,
    pkg: quote?.pkg ?? recipe.pkg, pkg_cm: quote?.pkg ? null : recipe.pkg_cm,
    goods_cny_per_unit: goods ?? recipe.goods_cny_per_unit, order_units: quote?.actual_sets ?? recipe.order_units,
    fx_cny_per_usd: quote?.fx_cny_per_usd ?? recipe.fx_cny_per_usd, return_ratio: proof.observedReturn,
  };
  if ((inputs.pkg || inputs.pkg_cm) && finite(inputs.price_usd) && finite(inputs.goods_cny_per_unit) &&
      finite(inputs.fx_cny_per_usd)) return inputs;
  (proof.pendingBuilders ??= []).push({ id: recipe.id, saleable_unit: inputs.saleable_unit, coherent: false,
    ...(inputs.quote_id ? { quote_id: inputs.quote_id } : {}),
    price_anchor: { value: inputs.price_usd ?? null, target_variant_asin: target },
    assumptions: ['同款原始价格、整套报价或包装尚未齐备，毛利待核。'] });
  return null;
}

export function finalizeSelectionEvidence(candidate, proof, { band, quotes, keepaByAsin, hasReturnReceipt }) {
  const checks = candidate.selection_checks;
  const peers = new Map((band?.mainstream_pool ?? []).map(row => [asinOf(row.asin), row]));
  const ref = candidate.screening?.reference_price_usd;
  const refAsin = asinOf(ref?.target_variant_asin);
  const refPeer = peers.get(refAsin);
  const hasObservedHistory = peers.size > 0 && [...peers.keys()].every(asin => {
    const history = keepaByAsin.get(asin);
    return history?.has_timestamps === true && history.window_90d?.sampled_days > 0;
  });
  const hasPricing = checks.pagination && proof.peers.complete && hasObservedHistory &&
    (band?.keepa_dated_90d_verified === true || band?.all_under_90d_blue_ocean === true);
  const bandPoints = new Set([...peers.values()].map(row => row.net_price_usd));
  for (const name of ['p25_usd', 'p50_usd', 'p75_usd']) bandPoints.add(band?.band?.[name]);
  const ranges = [ref?.value_range, ref?.supported_price_range].filter(range => range != null);
  const floor = BUSINESS_THRESHOLDS.minimum_reference_price_usd;
  const validRanges = ranges.every(range => Array.isArray(range) && range.length === 2 &&
    range.every(value => finite(value) && value > 0) && range[0] <= range[1] &&
    (!finite(ref.value) || (range[0] <= ref.value && ref.value <= range[1])));
  const straddlesFloor = ranges.some(range => range[0] < floor && range[1] >= floor) ||
    (finite(ref?.value) && ref.value < floor && [...peers.values()].some(peer => peer.net_price_usd >= floor));
  const referenceMatched = hasPricing && matchesObservedPrice(refPeer, ref?.value ?? ref?.value_range?.[0]);
  const referenceBound = referenceMatched && validRanges && !straddlesFloor;
  const lowPrice = validRanges && !straddlesFloor && !referenceBound &&
    verifiedLowRegularPrice(ref, proof.target_child_asin, keepaByAsin.get(refAsin), ranges);
  proof.verifiedLowRegularPrice = lowPrice || null;
  if (lowPrice) checks.price_floor_keepa = lowPrice;
  else delete checks.price_floor_keepa;
  if (hasPricing && refPeer && finite(ref.value) && !referenceMatched && !lowPrice) {
    throw new TypeError('Reference price is not derived from the retained Keepa peer ' + refAsin + '.');
  }
  for (const point of ranges.flat()) {
    if (referenceMatched && !bandPoints.has(point)) throw new TypeError('Price interval is not derived from the retained Keepa peers.');
  }
  const periods = [candidate.economics, ...(candidate.economics?.operating_periods ?? [])].filter(Boolean);
  const unpriced = new Set();
  for (const period of periods) {
    for (const sc of period.scenarios ?? []) {
      const price = sc.cost_ledger?.price_usd;
      if (!finite(price)) { unpriced.add(sc); continue; }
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
  checks.price_band = referenceBound;
  const sp = candidate.sp_api_calibration;
  const officialPrice = sp?.fee_calibration?.listing_price_usd;
  const officialPriceBound = matchesObservedPrice(refPeer, officialPrice) ||
    (finite(officialPrice) && refPeer?.list_price_usd === officialPrice);
  if (sp?.finalist_calibration_complete && refAsin &&
      (asinOf(sp.asin) !== refAsin || (refPeer && !officialPriceBound))) {
    sp.finalist_calibration_complete = false;
    sp.missing_components = [...(sp.missing_components ?? []), 'selected_variant_price_binding'];
  }
  const calibrated = sp?.finalist_calibration_complete === true && asinOf(sp.asin) === refAsin && officialPriceBound;
  const quoteIds = proof.verifiedQuoteIds ?? new Set(quotes.filter(verifiedSelectionQuote).map(row => row.quote_id));
  const quoteBound = scenario => {
    const id = scenario.quote_id ?? scenario.cost_ledger?.source_inputs?.quote_id ?? scenario.cost_ledger?.quote_id;
    return id ? quoteIds.has(id) : quoteIds.size === 1;
  };
  const allQuotesBound = quoteIds.size > 0 && periods.every(period => (period.scenarios ?? []).every(quoteBound));
  if (!referenceBound || unpriced.size || !allQuotesBound || !hasReturnReceipt) {
    const priceGap = straddlesFloor ? '同规格价格区间跨过售价门槛，需拆分或复核价格。' : '缺少同款验图和原始价格依据。';
    if (!referenceBound && !lowPrice && ref) {
      candidate.screening.reference_price_usd = { ...ref, value: null, value_range: null, supported_price_range: null, matched_spec: false, reason: priceGap };
    }
    for (const period of periods) {
      for (const sc of period.scenarios ?? []) {
        if (referenceBound && !unpriced.has(sc) && hasReturnReceipt && quoteBound(sc)) continue;
        const reason = !referenceBound || unpriced.has(sc) ? priceGap :
          (!quoteBound(sc) ? '缺少已核的同厂齐套百套报价。' : '缺少类目退货率原始回执。');
        sc.coherent = false;
        sc.assumptions = [...new Set([...(sc.assumptions ?? []), reason])];
        delete sc.margin;
        delete sc.contribution_usd;
      }
    }
  }
  checks.finalist_calibrated = calibrated;
  if (!checks.main_entry || !checks.pagination || !checks.visual_peers || checks.q31_leaf_page === false ||
      !referenceBound || unpriced.size || !allQuotesBound || !hasReturnReceipt) {
    candidate.selection_hold = 'pending_evidence';
  }
  checkSelectionPriceCoverage(candidate, hasPricing);
}

export function bindMarketFacts(candidate, proof, payloads, { form, baseDir, profile }) {
  const allowed = new Set(payloads.map(item => item.source_id));
  const excerpt = payloads.map(item => ({ ...item, body: unwrapMcpEnvelope(item.payload) }));
  const leaf = proof.leafPath.at(-1);
  const reports = excerpt.flatMap(({ body, source_id }) => {
    const records = Array.isArray(body?.items) ? body.items : [body?.stat ?? body?.detail ?? body];
    return records.filter(row => row && typeof row === 'object' && leaf &&
      String(row.nodeIdPath ?? row.nodePath ?? row.node ?? row.categoryId ?? '').split(/[:/>]/).at(-1) === leaf &&
      ['commodityConcentration', 'brandConcentration', 'sellerConcentration',
        'top10ProductSalesRatio', 'top10BrandSalesRatio', 'top10SellerSalesRatio'].some(key => finite(row[key])))
      .map(row => ({ row, source_id }));
  });
  const report = reports.length === 1 ? reports[0] : null;
  const rows = proof.ranking ? [...proof.ranking.families.values()].flat().map(record => record.row) : [];
  candidate.market = report ? ingestSellerSpriteMonthlyArchiveMarket(report.row, {
    evidence: [report.source_id], report_id: report.source_id,
  }) : null;
  if (candidate.market && (!rows.length || rows.some(row => !(row.sellerId ?? row.seller ?? row.sellerName)))) {
    candidate.market.concentrations = { ...candidate.market.concentrations, seller: null };
    delete candidate.market.seller_concentration_top10;
  }
  const judgments = candidate.judgments ??= {};
  const assessments = new Map();
  for (const item of excerpt) {
    if (item.body?.receipt?.task !== 'review-judge') continue;
    const line = readSelectionWorkflowLine(item.body, 'review-judge', { form, baseDir });
    const output = line?.result.output ?? line?.result;
    if (!output || !['supported_opportunity', 'purchase_entry_match'].includes(output.item_id) ||
        !output.evidence_refs.length || !output.evidence_refs.every(ref => allowed.has(ref))) continue;
    const options = profile.group_budgets.flatMap(group => group.items).find(item => item.id === output.item_id);
    const anchors = options.mapping.anchors.map(anchor => anchor.score);
    const level = ['none', 'weak', 'moderate', 'strong'].indexOf(output.support_level);
    const previous = assessments.get(output.item_id);
    const assessment = { anchor: level < 0 ? null : anchors[level], reason: output.reason,
      route: line.input.candidate_spec?.route ?? null, evidence: [...output.evidence_refs, item.source_id] };
    if (previous && canonicalJson(previous) !== canonicalJson(assessment)) {
      throw new TypeError('Conflicting rubric receipts for ' + form.form_id + ' ' + output.item_id);
    }
    assessments.set(output.item_id, assessment);
  }
  for (const id of ['supported_opportunity', 'purchase_entry_match']) {
    judgments[id] = proof.main && proof.peers.selected.size && assessments.has(id) ? assessments.get(id)
      : { anchor: null, reason: '缺少绑定当前规格和实际来源的判断回执。', evidence: [] };
  }
}

export function observedScenarioRecipes(proof, quotes, candidate) {
  const band = proof.pricing?.band;
  const pool = [...(band?.mainstream_pool ?? [])].sort((a, b) => a.net_price_usd - b.net_price_usd || a.asin.localeCompare(b.asin));
  const ref = candidate.screening?.reference_price_usd?.target_variant_asin;
  const wanted = [pool.find(row => row.net_price_usd === band?.band?.p25_usd),
    pool.find(row => row.asin === ref), pool.find(row => row.net_price_usd === band?.band?.p75_usd)].filter(Boolean);
  const peers = [...new Map(wanted.map(row => [row.asin, row])).values()];
  return quotes.filter(verifiedSelectionQuote).flatMap(quote => peers.map(peer => ({
    id: quote.quote_id + '-' + peer.asin, quote_id: quote.quote_id, target_variant_asin: peer.asin,
    is_wood_or_magnetic: proof.is_wood_or_magnetic,
    package_source: 'factory_quote', saleable_unit: candidate.economics?.saleable_unit ?? '1 complete set',
    evidence: proof.demand.evidence,
  })));
}
