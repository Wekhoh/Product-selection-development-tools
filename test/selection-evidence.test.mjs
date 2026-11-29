import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selectionEvidenceFixture } from './helpers/selection-evidence.mjs';
import { assembleAndCommitLiveBatch } from '../src/live-assembly.mjs';
import { openSelectionStore } from '../src/store.mjs';
import { makeDatedKeepaReceipt, TINY_PNG_DATA_URI } from './helpers/test-fixtures.mjs';
import { preparePeerSheets } from '../src/cli/peer-visual-inputs.mjs';
import { buildStage1DecisionsRequests } from '../src/openai/workflow-tasks.mjs';
import { workflowLogicalRequestId } from '../src/openai/idempotent-executor.mjs';

const profile = JSON.parse(readFileSync('docs/design/reference-profile.r59.draft.json'));
const template = JSON.parse(readFileSync('fixtures/synthetic-batch.json')).candidates[0];

function trial(t, items, excluded = []) {
  const dir = mkdtempSync(join(tmpdir(), 'selection-receipts-'));
  const store = openSelectionStore(':memory:');
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  const candidate = structuredClone(template);
  const form = { form_id: candidate.id, buyer_task: 'Organize synthetic tiles', label: 'Synthetic kit',
    saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }] };
  const entry = { candidate, form, ...selectionEvidenceFixture({ dir, candidate, form, items, excluded }) };
  const run = async () => assembleAndCommitLiveBatch({ store, profile, specBaseDir: dir,
    spec: { as_of_date: '2026-11-28', allow_synthetic_ids: true, candidates: [entry] } });
  return { entry, run, dir };
}

test('official assembly selects comparable ASINs from the full visual cohort and resolves mixed Batch lines by custom_id', async t => {
  const rows = Array.from({ length: 17 }, (_, i) => ({
    asin: i === 0 ? 'B0SYNPEER1' : 'B0SYNT' + String(i).padStart(4, '0'), price: 40, monthlySales: 200 - i,
  }));
  const excluded = rows.slice(1, -1).map(row => row.asin);
  const { entry, run } = trial(t, rows, excluded);
  const proof = entry.selection_evidence;
  const [first, last] = proof.spec_matches;
  const manifest = { task: 'spec-matcher', items: [{ custom_id: 'fresh', input: last.input }, { custom_id: 'cached', input: first.input }] };
  const receipt = { reused_workflow_lines: { cached: { reused_from_ledger: true, usage_cost_micros: 0,
    workflow_request_id: first.receipt.receipt.logical_request_id, workflow_result: first.receipt.result } },
    reconciliation: { items: [{ custom_id: 'fresh', usable: true, workflow_request_id: last.receipt.receipt.logical_request_id,
      workflow_result: last.receipt.result }] } };
  proof.spec_matches = ['fresh', 'cached'].map(custom_id => ({ manifest, receipt, custom_id }));
  const result = await run();
  const card = result.batch.candidates[0];
  assert.equal(card.selection_checks.visual_peers, true);
  assert.equal(card.selection_checks.price_band, true);
  assert.equal(card.metrics.purchase_demand_scale.value, 384);
  assert.equal(card.price_band_analysis.input_count, 2);
  receipt.reused_workflow_lines.cached.workflow_request_id = receipt.reconciliation.items[0].workflow_request_id;
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, false);
  receipt.reused_workflow_lines.cached.workflow_request_id = first.receipt.receipt.logical_request_id;
  proof.stage1_sheets.pop();
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, false);
});

test('Q31 keeps the whole leaf Top 100 when comparable search legitimately stops below ten units per month', async t => {
  const { entry, run } = trial(t);
  const last = entry.demand_pages.pages.at(-1);
  last.items[0].monthlySales = 9;
  last.page.hasMore = true;
  const complete = (await run()).batch.candidates[0];
  assert.equal(complete.selection_checks.pagination, true);
  assert.equal(complete.selection_checks.q31_leaf_page, true);
  entry.q31_page.items.pop();
  const skipped = (await run()).batch.candidates[0];
  assert.equal(skipped.selection_checks.q31_leaf_page, false);
  assert.equal(skipped.newcomer_cohort.query_complete, false);
});

test('all-young pricing uses the retained ASIN and its real observed history even before its ninetieth day', async t => {
  const { entry, run, dir } = trial(t);
  const peer = entry.demand_pages.pages[0].items[0];
  peer.availableDate = '2026-11-12';
  const file = entry.raw_receipt_files.find(name => name.startsWith('keepa-'));
  writeFileSync(join(dir, file), JSON.stringify(makeDatedKeepaReceipt({
    asin: peer.asin, priceUsd: peer.price, startDate: peer.availableDate, days: 17,
  })));
  const young = (await run()).batch.candidates[0];
  assert.equal(young.price_band_analysis.all_under_90d_blue_ocean, true);
  assert.equal(young.selection_checks.price_band, true);
  entry.raw_receipt_files = entry.raw_receipt_files.filter(name => name !== file);
  assert.equal((await run()).batch.candidates[0].selection_checks.price_band, false);
});

test('native multi-sheet Luna input preserves tile order across two raw pages and a final short sheet', async t => {
  const rows = Array.from({ length: 17 }, (_, i) => ({ asin: i ? 'B0SYNT' + String(i).padStart(4, '0') : 'B0SYNPEER1',
    monthlySales: 100 - i, price: 40 }));
  const { entry, run } = trial(t, rows, rows.slice(1).map(row => row.asin));
  const packets = entry.selection_evidence.stage1_sheets;
  const target = packets[0].input.target_spec;
  const split = rows.slice(0, 6);
  const sheets = preparePeerSheets({ pages: [{ items: split }, { items: rows.slice(split.length) }] }, { target_spec: target });
  assert.deepEqual(sheets.map(sheet => sheet.listings.length), [16, 1]);
  const input = { target_spec: target, listings: sheets.flatMap(sheet => sheet.listings) };
  const sheet_images = [TINY_PNG_DATA_URI, TINY_PNG_DATA_URI];
  const requests = buildStage1DecisionsRequests({ candidates: input.listings, targetSpec: target, contactSheetDataUrls: sheet_images });
  const items = packets.flatMap((packet, idx) => packet.receipt.triage.items.map(row => ({ ...row, sheet_index: idx + 1 })));
  const receipt = { status: 'ready', content_status: 'usable', triage: { items }, receipts: requests.map(request => ({
    status: 'completed', content_status: 'usable', logical_request_id: workflowLogicalRequestId('luna-triage', input, request),
  })) };
  entry.selection_evidence.stage1_sheets = [{ input, receipt, sheet_images }];
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, true);
  receipt.triage.items.at(-1).sheet_index = 1;
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, false);
});

test('a missing purchase selector blocks bid and demand even with prefabricated metrics and a complete visual and Keepa packet', async t => {
  const { entry, run } = trial(t);
  delete entry.selection_evidence.main_purchase_entry;
  const result = await run();
  const card = result.batch.candidates[0];
  assert.equal(card.selection_checks.main_entry, false);
  assert.equal(card.selection_hold, 'pending_evidence');
  const panel = result.scored.candidates[0];
  for (const id of ['purchase_demand_scale', 'relevant_purchase_entry_bid']) {
    assert.equal((panel.items ?? panel.operating_periods[0].items).find(item => item.id === id).status, 'needs_evidence');
  }
});

test('a missing reference value is derived from the surviving ASIN and an unverified scenario leaves that price intact', async t => {
  const { entry, run } = trial(t);
  entry.candidate.screening.reference_price_usd = { target_variant_asin: 'B0SYNPEER1' };
  entry.scenario_builders = [{ id: 'pending-factory', quote_id: 'awaiting-quote', target_variant_asin: 'B0SYNPEER1' }];
  const card = (await run()).batch.candidates[0];
  assert.equal(card.screening.reference_price_usd.value, 40);
  assert.equal(card.selection_checks.price_band, true);
  assert.equal(card.economics.scenarios.find(row => row.id === 'pending-factory').coherent, false);
  assert.equal(card.selection_hold, 'pending_evidence');
});

test('formal assembly rejects a visually excluded ASIN used by a scenario including stress cases', async t => {
  const other = 'B0SYNOTH01';
  const { entry, run } = trial(t, [{ asin: 'B0SYNPEER1', price: 40, monthlySales: 100 }, { asin: other, price: 52, monthlySales: 70 }], [other]);
  const scenario = structuredClone(entry.candidate.economics.scenarios[0]);
  entry.candidate.economics.stress_scenarios = [{ ...scenario, id: 'mismatch', price_anchor: { value: 52, target_variant_asin: other } }];
  await assert.rejects(run, /visually excluded.*B0SYNOTH01/i);
});
