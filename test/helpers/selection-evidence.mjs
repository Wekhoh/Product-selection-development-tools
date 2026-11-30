import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeDatedKeepaReceipt, makeSpApiCatalogItem, makeSpApiFeesEstimate, TINY_PNG_DATA_URI } from './test-fixtures.mjs';
import { buildStage1DecisionsRequests, prepareWorkflowTaskRequest } from '../../src/openai/workflow-tasks.mjs';
import { workflowLogicalRequestId } from '../../src/openai/idempotent-executor.mjs';

export function selectionTaskReceipt(task, input, result) {
  const prepared = prepareWorkflowTaskRequest(task, input);
  return { task, result, status: 'ready', execution_status: 'completed', content_status: 'usable',
    receipt: { logical_request_id: workflowLogicalRequestId(task, prepared.input, prepared.request) } };
}

// A saved CLI receipt carries the domain result; .input is the original task input.
export function selectionEvidenceFixture({ dir, form, candidate, asOfDate = '2026-11-28', items, excluded = [], returnRatio }) {
  const priceRef = candidate.screening.reference_price_usd;
  const asin = priceRef.target_variant_asin?.startsWith('B0') ? priceRef.target_variant_asin : 'B0SYNPEER1';
  priceRef.target_variant_asin = asin;
  const price = priceRef.value;
  const rows = items ?? [{ asin, price, monthlySales: 1500, title: 'Synthetic desktop organizer' }];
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
      verdict: 'exact_match', comparable_for_q31: true, reason: 'Observed the same synthetic kit.', evidence_refs: [source] };
    matches.push({
      input: { target_spec: target, buyer_task: target.buyer_task, peer_listing: row,
        scope, evidence_refs: [source], images: [TINY_PNG_DATA_URI, TINY_PNG_DATA_URI] },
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
  const main = {
    input: { ...target, source_channel: 'keyword_library', reverse_receipts: [
      { provider: 'sellersprite', receipt_ref: source, terms: queries },
    ] },
    receipt: { status: 'ready', content_status: 'usable', execution_status: 'completed', task: 'main-purchase-entry',
      result: { contract: 'MainPurchaseEntrySelector', form_id: form.form_id, entry_scope: 'direct',
        main_entries: queries.map(row => row.query), long_tail_opportunistic_terms: [], evidence_refs: [source] } },
  };
  main.receipt = selectionTaskReceipt('main-purchase-entry', main.input, main.receipt.result);
  for (const packet of matches) {
    packet.receipt = selectionTaskReceipt('spec-matcher', packet.input, packet.receipt.result);
  }
  for (const sheet of sheets) {
    sheet.sheet_images = [TINY_PNG_DATA_URI];
    const requests = buildStage1DecisionsRequests({ candidates: sheet.input.listings, targetSpec: target, contactSheetDataUrl: TINY_PNG_DATA_URI });
    sheet.receipt.receipts = requests.map(request => ({ status: 'completed', content_status: 'usable',
      logical_request_id: workflowLogicalRequestId('luna-triage', sheet.input, request) }));
  }
  const pkg = candidate.economics?.scenarios?.[0]?.cost_ledger?.pkg ?? {};
  const returns = returnRatio ?? candidate.economics?.scenarios?.[0]?.cost_ledger?.refund_fraction;
  if (Number.isFinite(returns)) {
    const file = 'category-demand-' + form.form_id + '.json';
    writeFileSync(join(dir, file), JSON.stringify({ ratioComparison: { returnRatio: returns * 100 } }));
    keepaFiles.push(file);
    candidate.metrics.low_return_preference.value = returns;
  }
  const cohort = candidate.newcomer_cohort;
  const identities = [...(cohort?.members ?? []), ...(cohort?.market_reference?.families ?? [])];
  const bsr = identities.map(row => ({
    asin: row.asin ?? row.family_id, parent: row.family_id, units: row.units_30d?.value ?? row.units_30d,
  }));
  for (let i = bsr.length; i < 100; i++) bsr.push({ asin: 'Q31-FIXTURE-' + i, units: 1 });
  return {
    selection_evidence: { main_purchase_entry: main, stage1_sheets: sheets, spec_matches: matches },
    demand_pages: { sort: 'monthly_sales_desc', evidence: [source], pages: [{ page: { cursor: 0, hasMore: false },
      items: rows.map(row => ({ ...row, fulfillment: 'FBA', availableDate: '2023-01-01' })) }] },
    raw_receipt_files: keepaFiles,
    q31_page: { filterSub: 'Y', pageSize: 100, pageNum: 1, node: cohort?.relevant_bsr_node, items: bsr },
    sp_api_calibration_inputs: { asin, price_usd: price,
      catalogItemRaw: makeSpApiCatalogItem({ asin, length: pkg.length_in, width: pkg.width_in, height: pkg.height_in, weight: pkg.unit_weight_lb }),
      feesEstimateRaw: makeSpApiFeesEstimate({ asin, priceUsd: price, referralUsd: price * 0.15, fbaUsd: 4 }),
      restrictionsRaw: { restrictions: [] } },
  };
}
