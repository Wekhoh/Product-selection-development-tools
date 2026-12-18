import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { makeDatedKeepaReceipt, makePeerPngDataUri, makeSpApiCatalogItem, makeSpApiFeesEstimate, TINY_PNG_DATA_URI } from './test-fixtures.mjs';
import { buildStage1DecisionsRequests, prepareWorkflowTaskRequest } from '../../src/openai/workflow-tasks.mjs';
import { workflowLogicalRequestId } from '../../src/openai/idempotent-executor.mjs';

import { specificationSha256 } from '../../src/candidate-specification.mjs';
import { canonicalJson, sha256Hex } from '../../src/utils/objects.mjs';

export function packedSpecReply(content) {
  const peers = content.filter(part => part.type === 'input_text' && part.text.startsWith('{'))
    .map(part => JSON.parse(part.text)).filter(item => item.asin);
  const matches = peers.map(({ asin, evidence_refs }) => ({
    asin, verdict: 'exact_match', comparable_for_q31: true, comparable_for_price: true,
    comparable_for_demand: true, comparable_for_package: true, variant_role: 'target_complete_kit',
    sub_form_id: null, visual_mold_cluster_id: null, contains_wood_or_bamboo: 'unknown',
    contains_magnet: 'unknown', fba_rate_card_family: 'standard', reason: 'Matched synthetic kit.', evidence_refs,
  }));
  return { contract: 'SpecMatcherPack', schema_version: 2, matches };
}

export function selectionTaskReceipt(task, input, result) {
  const prepared = prepareWorkflowTaskRequest(task, input);
  return { task, result, status: 'ready', execution_status: 'completed', content_status: 'usable',
    receipt: { logical_request_id: workflowLogicalRequestId(task, prepared.input, prepared.request) } };
}

export function bindQuoteEvidence(quote, form, { baseDir = process.cwd(), verdict = 'exact_match', gaps = [],
  defect = 'none', sampleChecks = [], legacy = false, imageBytes = null, kaiqiClasses = [] } = {}) {
  const bytes = imageBytes ?? readFileSync(resolve(baseDir, quote.redacted_screenshot_path));
  const offer = quote.offer_id ?? 'offer-' + quote.quote_id;
  const label = quote.sku_label ?? '合成整套';
  const attrs = { factory_id: quote.factory_id, unit_price_cny: quote.unit_price_cny,
    ...(quote.observed_spec_notes && { observed_spec_notes: quote.observed_spec_notes }),
    sku_lines: quote.sku_lines, destination_city: '广东深圳', order_units_sets: quote.order_units ?? quote.actual_sets ?? 100 };
  const input = { form_id: form.form_id, spec_version: form.spec_version ?? 1, target_spec: form.buyer_task ?? form.form_id,
    offer_id: offer, sku_label: label, listing_attributes: attrs, images: ['data:image/png;base64,' + bytes.toString('base64')] };
  if (form.spec_sha256) input.spec_sha256 = form.spec_sha256;
  const payload = { schema_version: legacy ? 1 : 3, contract: 'VisionInspector1688', spec_match_verdict: verdict,
    ...(!legacy && { material_defect_kind: defect, sample_check_items: sampleChecks, kaiqi_product_classes: kaiqiClasses }),
    supplier_role_signal: 'source_factory', cloned_from_prior_cluster_id: null,
    contains_wood_or_bamboo: 'unknown', contains_magnet: 'unknown', fba_rate_card_family: 'standard',
    dimension_weight_findings: { product_dimensions_mm: null, package_dimensions_mm: null,
      bare_product_length_mm: null, bare_product_width_mm: null, bare_product_height_mm: null,
      pkg_length_mm: null, pkg_width_mm: null, pkg_height_mm: null,
      packaging_trim_feasibility: 'unknown', pieces_per_checkout_unit: null,
      destination_province: '广东省', destination_city: '深圳市',
      unit_weight_g: null, package_weight_g: null, carton_pack_qty: null, evidence_notes: '合成规格尺寸待核。' },
    sensitive_freebie_flags: { oil_or_glue: 'none', battery_type: 'none', strong_magnet: 'none', notes: null },
    component_gaps: gaps, wangwang_questions: gaps.length || verdict === 'unknown' ? ['请确认配件齐全吗？'] : [] };
  const receipt = selectionTaskReceipt('1688-vision', input, { output: payload });
  if (legacy) {
    const prepared = prepareWorkflowTaskRequest('1688-vision', input);
    const v2 = prepared.archivedRequests.map(build => build(prepared.input))
      .find(request => request.text.format.name === 'vision_inspector_1688_v2');
    receipt.receipt.logical_request_id = workflowLogicalRequestId('1688-vision', prepared.input, v2);
  }
  receipt.receipt.model = 'gpt-6.1-terra';
  return { ...quote, offer_id: offer, sku_label: label, redacted_destination: attrs.destination_city,
    redacted_webp_sha256: sha256Hex(bytes), vision_receipt: { input, receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) } };
}

export function setQuoteDimensions(quote, findings) {
  const packet = quote.vision_receipt;
  Object.assign(packet.receipt.result.output.dimension_weight_findings, findings);
  packet.receipt_sha256 = sha256Hex(canonicalJson(packet.receipt));
}

// A saved CLI receipt carries the domain result; .input is the original task input.
export function selectionEvidenceFixture({ dir, form, candidate, asOfDate = '2026-11-28', items, excluded = [], returnRatio, returnLeafNode, bsrOrderField = 'bsr' }) {
  const priceRef = candidate.screening.reference_price_usd;
  const asin = priceRef.target_variant_asin?.startsWith('B0') ? priceRef.target_variant_asin : 'B0SYNPEER1';
  priceRef.target_variant_asin = asin;
  const price = priceRef.value;
  const rows = items ?? [{ asin, price, monthlySales: 1500, title: 'Synthetic desktop organizer' }];
  const leafNode = String(rows[0].nodeIdPath ?? '100000:111111').split(':').at(-1);
  const source = 'synthetic-evidence';
  const target = {
    form_id: form.form_id, buyer_task: form.buyer_task, spec_version: form.spec_version ?? 1,
    ...(form.spec_sha256 ? { spec_sha256: form.spec_sha256 } : {}),
  };
  const sheets = [];
  const matches = [];
  const keepaFiles = [];
  const date = new Date(asOfDate + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() - 89);
  for (const [index, row] of rows.entries()) {
    const tile = index % 16 + 1;
    if (tile === 1) sheets.push({
      input: { target_spec: target, listings: [] },
      receipt: { status: 'ready', execution_status: 'completed', content_status: 'usable', triage: { items: [] } },
    });
    const excludedPeer = excluded.includes(row.asin);
    sheets.at(-1).input.listings.push({ asin: row.asin, candidate_id: row.asin, tile_index: tile });
    sheets.at(-1).receipt.triage.items.push({
      candidate_id: row.asin, sheet_index: 1, tile_index: tile, gate0_status: 'allowed',
      visual_cluster: excludedPeer ? 'different_mechanism' : 'exact_peer', visual_refused: false,
    });
    if (excludedPeer) continue;
    const scope = 'stage2_peer_comparability_' + row.asin;
    const output = { contract: 'SpecMatcher', schema_version: 1, scope, buyer_task: target.buyer_task,
      verdict: 'exact_match', comparable_for_q31: true, variant_role: 'target_complete_kit',
      sub_form_id: null, visual_mold_cluster_id: null, contains_wood_or_bamboo: 'unknown',
      contains_magnet: 'unknown', fba_rate_card_family: 'standard',
      reason: 'Observed the same synthetic kit.', evidence_refs: [source] };
    matches.push({
      input: { target_spec: target, buyer_task: target.buyer_task, peer_listing: row,
        scope, evidence_refs: [source], images: [TINY_PNG_DATA_URI, makePeerPngDataUri(index)] },
      receipt: { status: 'ready', execution_status: 'completed', content_status: 'usable', task: 'spec-matcher', result: { output } },
    });
    const file = 'keepa-' + row.asin + '.json';
    writeFileSync(join(dir, file), JSON.stringify(makeDatedKeepaReceipt({
      asin: row.asin, startDate: date.toISOString().slice(0, 10), priceUsd: row.price,
    })));
    keepaFiles.push(file);
  }
  const sampleQueries = candidate.bids?.entries ?? [];
  const queries = (sampleQueries.length ? sampleQueries : [{ query: 'synthetic storage' }]).map(entry => ({
    query: entry.query, exact_bid_usd: entry.sellersprite?.value ?? 0.5, monthly_searches: entry.volume?.value ?? 100,
    minExactPpc: entry.sellersprite?.low, maxExactPpc: entry.sellersprite?.high,
  }));
  writeFileSync(join(dir, source), JSON.stringify({
    items: queries.map(q => ({
      keyword: q.query,
      searchVolume: q.monthly_searches,
      ppc: { exact: { value: q.exact_bid_usd, min: q.minExactPpc ?? q.exact_bid_usd, max: q.maxExactPpc ?? q.exact_bid_usd } },
    })),
  }));
  keepaFiles.push(source);
  const main = {
    input: { ...target, source_channel: 'keyword_library', reverse_receipts: [
      { provider: 'sellersprite', receipt_ref: source, terms: queries },
    ] },
    receipt: { status: 'ready', content_status: 'usable', execution_status: 'completed', task: 'main-purchase-entry',
      result: { contract: 'MainPurchaseEntrySelector', form_id: form.form_id, entry_scope: 'direct',
        main_entries: queries.map(row => row.query), long_tail_opportunistic_terms: [], evidence_refs: [source] } },
  };
  main.receipt = selectionTaskReceipt('main-purchase-entry', main.input, main.receipt.result);
  main.receipt_sha256 = sha256Hex(canonicalJson(main.receipt));
  for (const packet of matches) {
    packet.receipt = selectionTaskReceipt('spec-matcher', packet.input, packet.receipt.result);
    packet.receipt_sha256 = sha256Hex(canonicalJson(packet.receipt));
  }
  for (const sheet of sheets) {
    sheet.sheet_images = [TINY_PNG_DATA_URI];
    const requests = buildStage1DecisionsRequests({ candidates: sheet.input.listings, targetSpec: target, contactSheetDataUrl: TINY_PNG_DATA_URI });
    sheet.receipt.receipts = requests.map(request => ({ status: 'completed', content_status: 'usable',
      logical_request_id: workflowLogicalRequestId('luna-triage', sheet.input, request) }));
    sheet.receipt_sha256 = sha256Hex(canonicalJson(sheet.receipt));
  }
  const pkg = candidate.economics?.scenarios?.[0]?.cost_ledger?.pkg ?? {};
  const returns = returnRatio ?? candidate.economics?.scenarios?.[0]?.cost_ledger?.refund_fraction;
  if (Number.isFinite(returns)) {
    const file = 'category-demand-' + form.form_id + '.json';
    writeFileSync(join(dir, file), JSON.stringify({ nodePath: returnLeafNode ?? leafNode, ratioComparison: { returnRatio: returns * 100 } }));
    keepaFiles.push(file);
    candidate.metrics.low_return_preference.value = returns;
  }
  const sortedRows = rows.map((row, index) => ({
    fulfillment: 'FBA', nodeIdPath: '100000:' + leafNode, availableDate: '2023-01-01',
    subcategories: [{ code: leafNode, rank: index + 1 }], sellerId: 'seller-' + index, ...row,
  }));
  const families = [...new Map(sortedRows.map(row => [row.parent ?? row.asin, row])).values()];
  const marketFile = 'market-' + form.form_id + '.json';
  const market = structuredClone(candidate.market);
  if (market) {
    writeFileSync(join(dir, marketFile), JSON.stringify({
      nodeIdPath: '100000:' + leafNode, dataMonth: asOfDate.slice(0, 7).replace('-', ''),
      commodityConcentration: market.concentrations?.product?.value,
      brandConcentration: market.concentrations?.brand?.value,
      sellerConcentration: market.concentrations?.seller?.value,
      newProductRatio: market.newcomer?.count_share?.value,
      newProductSalesRatio: market.newcomer?.unit_sales_share?.value,
    }));
    keepaFiles.push(marketFile);
  }
  for (const id of ['supported_opportunity', 'purchase_entry_match']) {
    const source = candidate.judgments?.[id];
    if (!source) continue;
    const evidence_refs = ['search-page-' + form.form_id + '.json', ...keepaFiles.filter(name => name.startsWith('keepa-'))];
    const input = { form_id: form.form_id, spec_version: form.spec_version ?? 1,
      spec_sha256: form.spec_sha256 ?? specificationSha256(form), item_id: id, evidence_refs,
      candidate_spec: { buyer_task: form.buyer_task, route: source.route }, reviews: [] };
    const level = ({ 0: 'none', 2: 'weak', 4: 'moderate', 6: 'strong' })[source.anchor] ?? 'unknown';
    const output = { schema_version: 1, contract: 'PainPointAndRubricJudge', item_id: id,
      status: level === 'unknown' ? 'unknown' : level === 'none' ? 'not_supported' : 'supported',
      support_level: level, reason: source.reason, evidence_refs, counter_evidence: [], review_citations: [] };
    const receipt = selectionTaskReceipt('review-judge', input, output);
    const name = 'rubric-' + id + '-' + form.form_id + '.json';
    writeFileSync(join(dir, name), JSON.stringify({ input, receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) }));
    keepaFiles.push(name);
  }
  const catalog = makeSpApiCatalogItem({ asin, length: pkg.length_in, width: pkg.width_in, height: pkg.height_in, weight: pkg.unit_weight_lb });
  catalog.summaries = [{ marketplaceId: 'ATVPDKIKX0DER', browseNode: leafNode }];
  const calibration = { asin, price_usd: price, catalogItemRaw: catalog,
    feesEstimateRaw: makeSpApiFeesEstimate({ asin, priceUsd: price, referralUsd: price * 0.15, fbaUsd: 4 }),
    restrictionsRaw: { restrictions: [] } };
  for (const key of ['catalogItemRaw', 'feesEstimateRaw', 'restrictionsRaw']) {
    const name = form.form_id + '-' + key + '.json';
    writeFileSync(join(dir, name), JSON.stringify(calibration[key]));
    keepaFiles.push(name);
  }
  const demandPage = { page: { cursor: 0, hasMore: false }, items: sortedRows };
  const ranking = { filterSub: 'Y', pageSize: 100, pageNum: 1, node: leafNode, order: { field: bsrOrderField },
    page: { size: 100, cursor: 0, hasMore: false, truncated: false }, items: families };
  const demandFile = 'search-page-' + form.form_id + '.json';
  const rankingFile = 'leaf-ranking-' + form.form_id + '.json';
  writeFileSync(join(dir, demandFile), JSON.stringify(demandPage));
  writeFileSync(join(dir, rankingFile), JSON.stringify(ranking));
  keepaFiles.push(demandFile, rankingFile);
  for (const gprop of ['WEB', 'SHOPPING']) {
    const file = 'google-trend-' + gprop + '-' + form.form_id + '.json';
    writeFileSync(join(dir, file), JSON.stringify({ keyword: queries[0].query, marketplace: 'US', gprop,
      dataStatus: 'COMPLETE', series: { interest: Array.from({ length: 260 }, (_, week) => ({
        date: new Date(Date.UTC(2021, 0, 4 + week * 7)).toISOString().slice(0, 10), value: 35,
      })) } }));
    keepaFiles.push(file);
  }
  return {
    selection_evidence: { main_purchase_entry: main, stage1_sheets: sheets, spec_matches: matches },
    demand_pages: { sort: 'monthly_sales_desc', evidence: [source], pages: [demandPage] },
    raw_receipt_files: keepaFiles,
    q31_page: ranking,
    sp_api_calibration_inputs: calibration,
  };
}
