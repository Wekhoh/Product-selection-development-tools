import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { openSelectionStore, sha256Hex } from '../src/store.mjs';
import { buildStage1DecisionsRequests, parseStage1DecisionsResponses } from '../src/openai/workflow-tasks.mjs';
import { workflowLogicalRequestId } from '../src/openai/idempotent-executor.mjs';
import { openOpenAiBudgetLedger } from '../src/openai/budget-ledger.mjs';
import { runSelectionAgentLoop } from '../src/selection-agent-loop.mjs';
import { assertBatchDispatchOpen, SelectionRunJournal } from '../src/selection-loop-journal.mjs';
import { recordSelectionCardStep } from '../src/selection-loop-investigation.mjs';
import { applyCardReview, createSelectionExecutors } from '../src/selection-review.mjs';
import { canonicalJson } from '../src/utils/objects.mjs';
import {
  TINY_PNG_B64,
  configureTestBudget,
  loadR59Profile,
  makeActivatedTestBudgetDb,
  makePeerPngDataUri,
  makeSpApiFeesEstimate,
  runCliMem,
  withTempDirAsync,
} from './helpers/test-fixtures.mjs';

import { completedInvestigation, day, physical, investigation, observedFactoryPrice, taskLine, storeLead, deepReceipts, synthesisOutput, reviewed, recorded, withMemoryStore } from './helpers/card-receipts.mjs';
import { bindQuoteEvidence, selectionEvidenceFixture } from './helpers/selection-evidence.mjs';

function fixtureBatch(store, dir, batchId, report = 'report') {
  return {
    store,
    profile: loadR59Profile(),
    batchId,
    reportDir: join(dir, report),
    limit: 1,
    specBaseDir: dir,
    receiptStoreDir: dir,
    testHooks: { allowTestDoubleReceipt: true },
  };
}

function approvingProviders(dir, dispatches) {
  return {
    step5({ form }) {
      dispatches?.push(form.form_id);
      return deepReceipts(form);
    },
    review({ form, candidate }) {
      return reviewed(form, dir, candidate.screening.reference_price_usd.target_variant_asin, 'included', { candidate });
    },
  };
}

function queueInOrder(store, entries, wave_id = 'existing-wave') {
  const investigations = {};
  for (const [index, entry] of entries.entries()) {
    const id = entry.form.form_id;
    investigations[id] = entry;
    store.reservoir.upsertReservoirItem({
      wave_id,
      lead_id: id,
      form_id: id,
      synonym_cluster_key: id,
      source_channel: 'keyword_library',
      primary_direction: 1,
      physical_spec: physical,
      canonical_label: id,
      potential_rank: index + 1,
    });
  }
  return investigations;
}

async function assertStableDelivery(options, original, expectedIds) {
  const { store, batchId } = options;
  const displayed = () => store.db.prepare('SELECT form_id FROM candidate_presentations ORDER BY form_id')
    .all().map(row => row.form_id);
  assert.deepEqual(displayed(), expectedIds);
  // Repeating the full command or resuming with only the saved batch must recover the same verified delivery.
  for (const request of [options, { store, batchId }]) {
    const replay = await runSelectionAgentLoop(request);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.outputs, original.outputs);
    assert.equal(replay.selection_ledger.delivered, expectedIds.length);
    assert.deepEqual(displayed(), expectedIds);
  }
}
test('independent histories overlap within the read limit, keep input order and drain on failure', async t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  const entry = { form: { form_id: 'prices', spec_sha256: 'known' } };
  const claim = { form_id: 'prices', merge_provenance_json: '[]' };
  const marketPeers = [1, 2, 3, 4, 5].map(i => ({ asin: 'B0SYN0000' + i, fulfillment: i === 5 ? 'FBM' : 'FBA' }));
  const candidate = { keepa_peer_facts_by_asin: { B0SYN00004: { window_90d: { sampled_days: 1 } } } };
  for (const fail of [false, true]) {
    let active = 0, peak = 0;
    const started = [];
    const { marketObserver } = createSelectionExecutors({ store, journal: {}, specBaseDir: process.cwd(), apiConcurrency: 2 });
    const lookup = async ({ params: { asin } }) => {
      peak = Math.max(peak, ++active);
      started.push(asin);
      if (asin === marketPeers[0].asin) await new Promise(resolve => setImmediate(resolve));
      active--;
      if (fail) throw new Error('missing history');
      return { completed: true, payload: { asin }, raw_artifact_path: asin + '.json' };
    };
    const pending = marketObserver({ action: 'price_band', entry, claim, marketPeers, candidate, lookup });
    if (fail) await assert.rejects(pending, /missing history/);
    else assert.deepEqual((await pending).raw_receipt_files, marketPeers.slice(0, 3).map(p => p.asin + '.json'));
    assert.equal(active, 0);
    assert.equal(peak, 2);
    assert.deepEqual(started, marketPeers.slice(0, fail ? 2 : 3).map(p => p.asin));
  }
});

test('a batch keeps one sourced FX observation across resumed cards without rewriting the supplier receipt', async () => {
  await withMemoryStore('batch-fx-', async (store, dir) => {
    const options = { store, profile: loadR59Profile(), batchId: 'fx', limit: 2, maxWaves: 0, asOfDate: day,
      specBaseDir: dir, receiptStoreDir: dir, reportDir: join(dir, 'report') };
    const fx_snapshot = { cny_per_usd: 6.7088, source: 'central_parity', observed_at: day + 'T01:25:00Z' };
    const connector = join(dir, 'read.mjs');
    writeFileSync(connector, 'export function callTool() { throw Error("unexpected dispatch"); }');
    const missing = await runCliMem(['selection-agent-loop', '--db', join(dir, 'local.sqlite'), '--batch-id', 'missing',
      '--max-waves', '0', '--report-dir', join(dir, 'unused'), '--connector-module', connector]);
    assert.match(missing.stderr, /汇率/);
    const entries = ['first', 'next'].map(id => {
      const entry = investigation(store, dir, id);
      entry.step5_receipts = deepReceipts(store.getCandidateForm(id));
      return { id, entry, lead: storeLead(store, id) };
    });
    const first = entries[0];
    // An open legacy batch approved one card before batch-level FX was available.
    const review = ({ form, candidate }) =>
      reviewed(form, dir, candidate.screening.reference_price_usd.target_variant_asin, 'included',
        { candidate, reviewId: 'legacy-' + form.form_id });
    const legacy = await runSelectionAgentLoop({ ...options, manifest: { investigations: { first: first.entry } },
      testHooks: { allowTestDoubleReceipt: true }, providers: { review } });
    assert.equal(legacy.status, 'waiting_for_evidence');
    const prior = store.db.prepare('SELECT * FROM selection_run_cards WHERE reservoir_id=?').get(first.lead.reservoir_id);
    assert.equal(prior.gate4_delivered, 1);
    for (const { id, entry, lead } of entries) {
      const manifest = id === 'first' ? { fx_snapshot } : { investigations: { [id]: entry } };
      const run = await runSelectionAgentLoop({ ...options, manifest, testHooks: { allowTestDoubleReceipt: true },
        providers: { review: ({ form, candidate }) =>
          reviewed(form, dir, candidate.screening.reference_price_usd.target_variant_asin, 'included', { candidate }) } });
      const row = store.db.prepare('SELECT decision_json FROM selection_run_cards WHERE reservoir_id=?').get(lead.reservoir_id);
      assert.ok(row?.decision_json, JSON.stringify([id, run.status, run.checkpoint, run.replayed]));
      const candidate = JSON.parse(row.decision_json).candidate;
      const ledger = candidate.economics.scenarios[0].cost_ledger;
      assert.equal(ledger.source_inputs.fx_cny_per_usd, fx_snapshot.cny_per_usd);
      assert.deepEqual(candidate.fx_snapshot, fx_snapshot);
      assert.equal(store.getQuotesForForm(id)[0].fx_cny_per_usd, 7.2);
    }
    await assert.rejects(runSelectionAgentLoop({ ...options,
      manifest: { fx_snapshot: { ...fx_snapshot, cny_per_usd: 7.2 } } }), /汇率/);
  });
});

test('representative newcomer uses child SIF only and a completed empty lookup can leave one point pending', async () => {
  await withMemoryStore('child-sif-', async (store, dir) => {
    const id = 'natural-case';
    const asin = 'B0SYNPEER1';
    const entry = investigation(store, dir, id, { items: [{ asin, price: 40, monthlySales: 1500,
      monthlySalesScope: 'representative_variant', availableDate: '2026-10-10', reviewCount: 8 }] });
    const form = store.getCandidateForm(id);
    entry.step5_receipts = deepReceipts(form);
    storeLead(store, id);
    const lookups = [];
    const run = await runSelectionAgentLoop({
      store, profile: loadR59Profile(), asOfDate: day, batchId: id, limit: 1, maxWaves: 0,
      specBaseDir: dir, receiptStoreDir: dir, reportDir: join(dir, 'report'), testHooks: { allowTestDoubleReceipt: true },
      manifest: { investigations: { [id]: entry } },
      providers: {
        supports: (provider, tool) => provider === 'sif' && tool === 'ops_get_listing_traffic_overview',
        providerLookup: async ({ tool_name: tool, params }) => {
          lookups.push([tool, params.asin, params.isListingSearch, params.timePieceValue]);
          const payload = { request: { tool, params }, data: { overview: [], data_notice: 'Data updated through ' + day } };
          return { completed: true, payload, payload_sha256: sha256Hex(canonicalJson(payload)) };
        },
        review: ({ form, candidate }) => reviewed(form, dir, asin, 'included', { candidate }),
      },
    });
    assert.deepEqual(lookups, [['ops_get_listing_traffic_overview', asin, false, '30']], JSON.stringify(run.checkpoint));
    assert.equal(run.status, 'complete', JSON.stringify(run.checkpoint));
    const scored = JSON.parse(readFileSync(join(dir, 'report/result.json'))).candidates[0];
    // This fixture already defers nine physical points. Only the SIF point is additionally missing.
    assert.equal(scored.covered_weight, 90);
    assert.equal(scored.items[12].lookup_exhausted, true);
    assert.ok(scored.items[11].score > 0);
    assert.equal(scored.items[12].score, null);
    assert.equal(scored.qualification.counts_toward_target, true);
  });
});

test('an unanswered third-supplier question stays open until the investigator decides with a reason', async () => {
  for (const investigate of [true, false]) await withMemoryStore('third-supplier-', async (store, dir) => {
    const id = 'third-offer';
    const entry = investigation(store, dir, id);
    const form = store.getCandidateForm(id);
    const offer = (key, cny) => observedFactoryPrice(entry.quotes_1688[0], form, dir, key, cny);
    const reason = investigate ? '另一家同款齐套常规报价显著更低，值得核实。' : '其余链接均为已核实的同厂同款。';
    entry.quotes_1688 = [offer('first', 170), offer('second', 160)];
    const scope = { form_id: id, spec_version: form.spec_version, spec_sha256: form.spec_sha256 };
    entry.offer_rank_input = { target_spec: { ...scope, visual_reference: '整套附两个隔板' } };
    entry.step5_receipts = deepReceipts(form);
    const claim = storeLead(store, id);
    let calls = 0;
    const options = { store, profile: loadR59Profile(), batchId: id, limit: 1, maxWaves: 0, asOfDate: day,
      reportDir: join(dir, 'report'), specBaseDir: dir, receiptStoreDir: dir, testHooks: { allowTestDoubleReceipt: true },
      manifest: { investigations: { [id]: entry } }, providers: {
        screeningDecision({ kind, checked_quotes, target_spec, ranking, sheet_images }) {
          assert.equal(kind, 'third_supplier');
          assert.deepEqual(target_spec.saleable_set_composition, entry.form.saleable_set_composition);
          if (investigate) assert.equal(target_spec.visual_reference, '整套附两个隔板');
          else {
            assert.equal(ranking, null);
            assert.deepEqual(sheet_images, []);
            assert.equal(target_spec.visual_reference, undefined);
          }
          assert.equal(target_spec.spec_sha256, form.spec_sha256);
          assert.equal(checked_quotes.length, 2);
          return { investigate, reason };
        },
        nextFactory: ({ factories, entry }) => {
          calls++;
          assert.equal(entry.third_supplier_reason, reason);
          assert.equal(factories.checked_factory_quotes_count, 2);
          return { quotes_1688: [offer('third', 25)] };
        },
        review: ({ candidate }) => reviewed(form, dir, 'B0SYNPEER1', 'included', { candidate }),
      } };
    if (investigate) {
      const second = entry.quotes_1688.pop();
      entry.offer_rank_receipt = { target_scope: scope, shortlist_to_open: ['101', '102'].map(offer_id => ({ offer_id })) };
      const requests = [];
      const browser = { providerLookup: request => requests.push(request.tool_name) };
      let asked;
      await runSelectionAgentLoop({ ...options, providers: { ...browser, screeningDecision: q => { asked = q.kind; } } });
      assert.equal(asked, 'factory_offer');
      options.manifest = {};
      const resume = () => runSelectionAgentLoop({ ...options, providers: browser });
      assert.equal((await resume()).checkpoint.step_id, 'next_complete_factory');
      assert.deepEqual(requests, []);
      const saved = recordSelectionCardStep(store, { batchId: id, reservoirId: claim.reservoir_id,
        step: 'next_complete_factory', fragment: { quotes_1688: [second] }, sourceDir: dir });
      assert.equal(saved.next_action, 'third_supplier');
      const waiting = await runSelectionAgentLoop({ ...options, providers: { screeningDecision: () => null } });
      assert.equal(waiting.checkpoint.step_id, 'third_supplier');
      assert.equal((await resume()).checkpoint.step_id, 'third_supplier');
    } else {
      entry.offer_rank_receipt = { target_scope: { ...scope, spec_sha256: 'f'.repeat(64) } };
      entry.offer_rank_input.sheet_images = ['other-spec.png'];
    }
    const run = await runSelectionAgentLoop(options);
    assert.equal(calls, investigate ? 1 : 0);
    assert.equal(store.getQuotesForForm(id).length, investigate ? 3 : 2);
    if (investigate) assert.equal(run.status, 'complete', JSON.stringify(run.checkpoint));
    else {
      const card = store.db.prepare('SELECT entry_json, decision_json, disposition FROM selection_run_cards').get();
      assert.equal(card.disposition, 'hard_excluded');
      assert.equal(JSON.parse(card.entry_json).third_supplier_skip_reason, reason);
      const { gate, score } = JSON.parse(card.decision_json);
      assert.equal(gate.second_factory_quote_needed, false);
      assert.equal(score.diagnostics.economics.second_factory_quote_needed, gate.second_factory_quote_needed);
    }
  });
});

test('the offline CLI hands off ready questions together and applies each answer only to its own evidence', async () => {
  await withTempDirAsync('host-choice-', async dir => {
    const id = 'host-kit', path = join(dir, 'batch.sqlite'), host = join(dir, 'private');
    const store = openSelectionStore(path);
    const manifest = join(dir, 'entry.json');
    try {
      const investigations = {};
      for (const key of [id, 'other-kit']) {
        const entry = investigation(store, dir, key);
        const form = store.getCandidateForm(key);
        entry.quotes_1688 = [170, 160].map(cny => observedFactoryPrice(entry.quotes_1688[0], form, dir, key + cny, cny));
        entry.offer_rank_input = { sheet_images: ['data:image/png;base64,' + TINY_PNG_B64] };
        storeLead(store, key);
        investigations[key] = entry;
      }
      writeFileSync(manifest, JSON.stringify({ investigations }));
    } finally { store.close(); }
    const args = ['--offline', '--host-dir', host, '--db', path, '--batch-id', id, '--max-waves', '0'];
    const run = async (...command) => {
      const result = await runCliMem([...command, ...args]);
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const start = await run('selection-agent-loop', '--input', manifest, '--as-of', day, '--report-dir', join(dir, 'report'));
    assert.equal(start.checkpoint.step_id, 'third_supplier');
    assert.equal(start.pending_decisions?.length, 2, JSON.stringify(start.checkpoint));
    const pending = start.pending_decisions.find(p => p.form_id === id);
    const other = start.pending_decisions.find(p => p.form_id === 'other-kit');
    const question = JSON.parse(readFileSync(join(host, pending.file)));
    assert.equal(question.kind, 'third_supplier');
    assert.equal(question.target_spec.form_id, id);
    assert.equal(question.checked_quotes.length, 2);
    assert.equal(readFileSync(join(host, question.sheet_images[0].file)).toString('base64'), TINY_PNG_B64);
    const answer = { investigate: false, reason: '备选款结构不同' };
    for (const replies of [{ [other.id]: answer }, { [pending.id]: { investigate: false } }]) {
      writeFileSync(join(host, 'answers.json'), JSON.stringify(replies));
      assert.deepEqual((await run('resume', '--run')).pending_decisions, [pending]);
    }
    writeFileSync(join(host, 'answers.json'), JSON.stringify({ [pending.id]: answer }));
    const done = await run('resume', '--run');
    assert.equal(done.selection_ledger.dispositions.hard_excluded, 2);
  });
});

test('a card waiting for another factory releases its slot while its sibling finishes Gate-4', async () => {
  await withMemoryStore('wait-second-factory-', async (store, dir) => {
    const waiting = investigation(store, dir, 'expensive-kit');
    const form = store.getCandidateForm('expensive-kit');
    waiting.quotes_1688 = [observedFactoryPrice(waiting.quotes_1688[0], form, dir, 'only-factory', 165)];
    const ready = await completedInvestigation(store, dir, 'profitable-kit');
    const held = storeLead(store, 'expensive-kit');
    storeLead(store, 'profitable-kit');
    const result = await runSelectionAgentLoop({
      ...fixtureBatch(store, dir, 'siblings'),
      maxWaves: 0,
      asOfDate: day,
      manifest: { investigations: { 'expensive-kit': waiting, 'profitable-kit': ready } },
    });
    assert.equal(result.status, 'complete', JSON.stringify(result.checkpoint));
    assert.equal(result.selection_ledger.delivered, 1);
    assert.equal(store.db.prepare('SELECT scratch_reason_code FROM reservoir_items WHERE reservoir_id=?').get(held.reservoir_id).scratch_reason_code,
      'wait_second_factory');
    assert.deepEqual(store.db.prepare('SELECT form_id FROM candidate_presentations').all().map(row => row.form_id), ['profitable-kit']);
  });
});

test('an ambiguous charge stops dispatch, then only the linked card waits while a sibling publishes once', async () => {
  await withMemoryStore('charge-hold-', async (store, dir) => {
    const ledger = openOpenAiBudgetLedger(store, { testMode: true });
    configureTestBudget(ledger);
    const held = storeLead(store, 'held');
    const options = { ...fixtureBatch(store, dir, 'hold'), asOfDate: day, maxWaves: 0 };
    const reserve = { model: 'gpt-6.1-terra', endpoint: '/v1/responses', selectionTask: 'spec-matcher-pack',
      selectionReservoirId: held.reservoir_id, selectionBatchId: options.batchId };
    let attempt;
    const stopped = await runSelectionAgentLoop({ ...options, providers: { investigate() {
      attempt = ledger.reserveBillableRequest({ ...reserve, logicalRequestId: 'held', payloadSha256: 'a'.repeat(64) });
      ledger.markPendingRecovery(attempt.attempt_id);
      throw Object.assign(new Error('ambiguous charge'), { code: 'PENDING_RECOVERY' });
    } } });
    assert.equal(stopped.checkpoint.code, 'PENDING_RECOVERY');
    assert.equal(stopped.status, 'paused');
    assert.throws(() => ledger.reserveBillableRequest({ ...reserve, logicalRequestId: 'next', payloadSha256: 'b'.repeat(64) }),
      { code: 'SELECTION_DISPATCH_FROZEN' });
    const ready = await completedInvestigation(store, dir, 'eligible');
    storeLead(store, 'eligible');
    const seen = [];
    const run = () => runSelectionAgentLoop({ ...options, providers: { investigate(claim) {
      seen.push(claim.canonical_label);
      return ready;
    } } });
    const result = await run();
    assert.deepEqual(seen, ['eligible']);
    assert.equal(result.selection_ledger.delivered, 1);
    assert.equal(result.selection_ledger.waiting_cards.find(c => c.reservoir_id === held.reservoir_id).wait_reason,
      'wait_request_reconciliation');
    assert.equal((await run()).replayed, true);
    assert.equal(store.db.prepare('SELECT presentation_count FROM candidate_presentations').get().presentation_count, 1);
    assert.equal(ledger.getAttemptById(attempt.attempt_id).status, 'pending_recovery');
    ledger.close();
  });
});

test('an unavailable connected finalist SP-API pauses dispatch, while a missing local receipt only waits for that card', async () => {
  await withMemoryStore('sp-outage-', async (store, dir) => {
    const entry = investigation(store, dir, 'sp-outage');
    delete entry.sp_api_calibration_inputs;
    entry.raw_receipt_files = entry.raw_receipt_files.filter(name => !['catalogItemRaw', 'feesEstimateRaw', 'restrictionsRaw']
      .some(field => name.endsWith('-' + field + '.json')));
    storeLead(store, entry.form.form_id);
    const options = { store, profile: loadR59Profile(), batchId: 'outage', limit: 1, maxWaves: 0,
      reportDir: join(dir, 'report'), specBaseDir: dir, asOfDate: day, manifest: { investigations: { [entry.form.form_id]: entry } } };
    const offline = await runSelectionAgentLoop(options);
    assert.equal(offline.checkpoint.wait_reason, 'wait_sp_api');
    const paused = await runSelectionAgentLoop({ ...options, providers: { callTool(tool) {
      assert.equal(tool, 'sp_api_read_only');
      throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' });
    } } });
    assert.equal(paused.status, 'paused');
    assert.equal(paused.checkpoint.code, 'SP_API_UNAVAILABLE_PAUSED');
    assert.equal(store.reservoir.getActivePause().surface_id, 'sp_api');
  });
});

test('a later higher-scoring finalist wins the buffered delivery and the other signed finalist stays unshown', async () => {
  await withMemoryStore('rank-finalists-', async (store, dir) => {
    const ids = ['early', 'late'];
    const investigations = {};
    for (const [index, id] of ids.entries()) {
      const entry = investigation(store, dir, id);
      const form = store.getCandidateForm(id);
      entry.quotes_1688 = [observedFactoryPrice(entry.quotes_1688[0], form, dir, id + '-factory', index ? 20 : 69)];
      entry.step5_receipts = deepReceipts(form);
      investigations[id] = entry;
      storeLead(store, id);
    }
    const earlySigned = Promise.withResolvers();
    const scores = new Map();
    const result = await runSelectionAgentLoop({ store, profile: loadR59Profile(), batchId: 'ranked', limit: 1,
      asOfDate: day, specBaseDir: dir, receiptStoreDir: dir, reportDir: join(dir, 'report'), maxWaves: 0,
      testHooks: { allowTestDoubleReceipt: true }, manifest: { investigations }, providers: { async review({ form, candidate, score }) {
        if (form.form_id === 'late') await earlySigned.promise;
        scores.set(form.form_id, score.core_85_range[0]);
        const receipt = await reviewed(form, dir, candidate.screening.reference_price_usd.target_variant_asin, 'included', { candidate });
        if (form.form_id === 'early') earlySigned.resolve();
        return receipt;
      } } });
    assert.equal(result.status, 'complete', JSON.stringify(result.checkpoint));
    assert.deepEqual([...scores.keys()], ids);
    assert.ok(scores.get('late') > scores.get('early'));
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'report', 'result.json'))).qualifying_order, ['late']);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM candidate_presentations WHERE form_id='early'").get().n, 0);
    assert.equal(store.db.prepare("SELECT next_action FROM selection_run_cards JOIN reservoir_items USING(reservoir_id) WHERE form_id='early'").get().next_action,
      'ready_for_delivery');
  });
});

test('the CLI lazily loads form and reservoir card directories and resumes a separately recorded card', async () => {
  await withTempDirAsync('directory-intake-', async dir => {
    const path = join(dir, 'batch.sqlite');
    const store = openSelectionStore(path);
    try {
      const broken = join(dir, 'cards', 'unclaimed');
      mkdirSync(broken, { recursive: true });
      writeFileSync(join(broken, 'card.json'), '{unfinished');
      for (const [index, id] of ['by-form', 'by-reservoir'].entries()) {
        const report = join(dir, 'report-' + id);
        const formDir = join(dir, 'cards', id);
        mkdirSync(formDir, { recursive: true });
        const entry = await completedInvestigation(store, formDir, id);
        const claim = storeLead(store, id);
        let sourceDir = formDir;
        if (index) {
          sourceDir = join(dir, 'cards', claim.reservoir_id);
          mkdirSync(sourceDir, { recursive: true });
          const own = await completedInvestigation(store, sourceDir, id);
          writeFileSync(join(sourceDir, 'card.json'), JSON.stringify(own));
        } else writeFileSync(join(sourceDir, 'card.json'), JSON.stringify(entry));
        const options = { allowTestDoubleReceipt: true, codexReceiptDir: sourceDir };
        const args = ['--db', path, '--batch-id', id];
        const start = ['selection-agent-loop', ...args, '--report-dir', report, '--as-of', day,
          '--limit', '1', '--max-waves', '0', '--api-concurrency', '3'];
        let result;
        if (index) {
          const paused = await runCliMem(start, options);
          assert.equal(JSON.parse(paused.stdout).status, 'waiting_for_evidence', paused.stderr);
          const stored = await runCliMem(['record-card-step', ...args, '--reservoir-id', claim.reservoir_id,
            '--step', 'investigate', '--evidence-dir', dir], options);
          assert.equal(stored.code, 0, stored.stderr);
          result = await runCliMem(['resume', ...args, '--run'], options);
        } else result = await runCliMem([...start, '--evidence-dir', dir], options);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(JSON.parse(result.stdout).status, 'complete', result.stdout);
        assert.deepEqual(JSON.parse(readFileSync(join(report, 'result.json'))).qualifying_order, [id]);
        assert.equal(store.db.prepare('SELECT source_dir FROM selection_run_cards WHERE batch_id=?').get(id).source_dir, sourceDir);
      }
    } finally { store.close(); }
  });
});

test('resume resolves a supplemental receipt beside its new card manifest and retains the old market originals', async () => {
  await withTempDirAsync('two-evidence-dirs-', async dir => {
    const dbPath = join(dir, 'selection.sqlite');
    const store = openSelectionStore(dbPath);
    try {
      const id = 'supplemented';
      const oldDir = join(dir, 'original', 'cards', id);
      const newDir = join(dir, 'supplement', 'cards', id);
      for (const path of [oldDir, newDir]) mkdirSync(path, { recursive: true });
      const entry = await completedInvestigation(store, oldDir, id);
      const rights = entry.step5_receipts['rights-prescreen'];
      delete entry.step5_receipts['rights-prescreen'];
      writeFileSync(join(oldDir, 'card.json'), JSON.stringify(entry));
      storeLead(store, id);
      const cli = ['--db', dbPath, '--batch-id', id];
      const hooks = { allowTestDoubleReceipt: true, codexReceiptDir: oldDir };
      const start = await runCliMem(['selection-agent-loop', ...cli, '--as-of', day, '--limit', '1', '--max-waves', '0',
        '--report-dir', join(dir, 'report'), '--evidence-dir', join(dir, 'original')], hooks);
      assert.equal(JSON.parse(start.stdout).checkpoint.step_id, 'Step5');
      writeFileSync(join(newDir, 'rights.json'), JSON.stringify(rights.receipt));
      writeFileSync(join(oldDir, 'rights.json'), 'null');
      writeFileSync(join(newDir, 'card.json'), JSON.stringify({ step5_receipts: { 'rights-prescreen': {
        input: rights.input, receipt_file: 'rights.json', receipt_sha256: rights.receipt_sha256,
      } } }));
      const finish = await runCliMem(['resume', ...cli, '--run', '--evidence-dir', join(dir, 'supplement')], hooks);
      assert.equal(JSON.parse(finish.stdout).status, 'complete', finish.stdout);
    } finally { store.close(); }
  });
});

test('the first alias to bind a specification owns Step 5 in either claim order', async () => {
  await withTempDirAsync('asynchronous-alias-', async dir => {
    for (const winningSequence of [1, 2]) {
      const store = openSelectionStore(':memory:');
      try {
        const id = 'common-spec';
        const entry = investigation(store, dir, id);
        for (const alias of ['alias-one', 'alias-two']) storeLead(store, alias);
        const inAudit = Promise.withResolvers();
        const calls = [];
        const run = await runSelectionAgentLoop({ store, batchId: 'aliases', asOfDate: day, limit: 2, maxWaves: 0,
          profile: loadR59Profile(), reportDir: join(dir, 'out-' + winningSequence), specBaseDir: dir, receiptStoreDir: dir,
          testHooks: { allowTestDoubleReceipt: true }, providers: {
            async investigate(claim) {
              if (claim.claim_sequence !== winningSequence) await inAudit.promise;
              return entry;
            },
            async step5({ claim, form }) {
              calls.push(claim.claim_sequence);
              inAudit.resolve();
              await new Promise(resolve => setImmediate(resolve));
              return deepReceipts(form);
            },
            review: ({ form, candidate }) => reviewed(form, dir, 'B0SYNPEER1', 'included', { candidate }),
          } });
        assert.deepEqual(calls, [winningSequence]);
        assert.equal(run.selection_ledger.delivered, 1);
        const duplicate = store.db.prepare("SELECT decision_json FROM selection_run_cards WHERE disposition='already_decided'").get();
        assert.deepEqual(JSON.parse(duplicate.decision_json), { duplicate: true });
      } finally { store.close(); }
    }
  });
});

test('a local host can try another buyer need once, without changing protected turns or losing the deferred lead', async t => {
  const visit = async (choose, limit = 7) => {
    const store = openSelectionStore();
    t.after(() => store.close());
    const labels = ['A1', 'C1', 'A2', 'C2', 'A3', 'C3', 'B1'];
    for (const [i, label] of labels.entries()) store.reservoir.upsertReservoirItem({
      wave_id: 'observed', lead_id: label, source_channel: 'keyword_library', primary_direction: 1,
      synonym_cluster_key: label, canonical_label: label, potential_rank: i + 1,
      promotion_track: label.startsWith('C') ? 'track_c_steady_sample' : 'track_a_resonance',
      buyer_task: label === 'B1' ? 'repair a book' : 'filter air',
    });
    const seen = [];
    const options = { store, profile: loadR59Profile(), batchId: 'spread', reportDir: '.', limit,
      apiConcurrency: 1, step5Concurrency: 1, gate4Concurrency: 1, maxWaves: 0,
      providers: { exploreNext: choose, investigate: claim => { seen.push(claim.canonical_label); return null; } } };
    await runSelectionAgentLoop(options);
    return seen;
  };
  const baseline = ['A1', 'C1', 'A2', 'C2', 'A3', 'C3', 'B1'];
  assert.deepEqual(await visit(), baseline);
  const questions = [];
  const chooseOther = async (question, choices) => {
    questions.push(question);
    assert.equal(question.next, choices[0]);
    assert.equal(question.available, choices.length);
    assert.deepEqual(choices.map(row => row.canonical_label), ['A3', 'B1']);
    const other = choices.find(item => item.buyer_task === 'repair a book');
    return { reservoir_id: other?.reservoir_id, reason: 'A different purchase need is still unexamined.' };
  };
  const actual = await visit(chooseOther);
  assert.equal(questions.length, 1);
  assert.deepEqual(questions[0].history.map(row => row.canonical_label), baseline.slice(0, 4));
  assert.ok(!('choices' in questions[0]));
  assert.deepEqual(actual, ['A1', 'C1', 'A2', 'C2', 'B1', 'C3', 'A3']);
  assert.deepEqual(await visit(chooseOther, 2), actual);
  assert.deepEqual(await visit(() => ({ reservoir_id: 'gone', reason: 'stale' })), baseline);
});

test('in-flight cards reserve delivery slots and a pending result releases one for the next wave immediately', async () => {
  await withTempDirAsync('wave-reservation-', async dir => {
    const store = openSelectionStore();
    const letPendingFinish = Promise.withResolvers();
    const letAuditFinish = Promise.withResolvers();
    const auditStarted = Promise.withResolvers();
    const plannerStarted = Promise.withResolvers();
    let waves = 0;
    let run;
    try {
      const entries = new Map(['held', 'ready'].map(id => [id, investigation(store, dir, id)]));
      const held = entries.get('held');
      held.raw_receipt_files = held.raw_receipt_files.filter(name => !name.startsWith('category-demand-'));
      for (const id of entries.keys()) storeLead(store, id);
      run = runSelectionAgentLoop({ store, profile: loadR59Profile(), batchId: 'slot-refill', asOfDate: day,
        specBaseDir: dir, receiptStoreDir: dir, reportDir: join(dir, 'report'), limit: 2,
        testHooks: { allowTestDoubleReceipt: true }, providers: {
          async investigate(claim) {
            if (claim.form_id === 'held') await letPendingFinish.promise;
            return entries.get(claim.form_id);
          },
          async step5({ form }) {
            auditStarted.resolve();
            await letAuditFinish.promise;
            return deepReceipts(form);
          },
          review: ({ form, candidate }) => reviewed(form, dir, candidate.screening.reference_price_usd.target_variant_asin, 'included', { candidate }),
          wave() {
            waves++;
            plannerStarted.resolve();
            throw new Error('synthetic wave needs source receipts');
          },
        } });
      assert.equal(await Promise.race([auditStarted.promise.then(() => 'audit'), run.then(() => 'finished')]), 'audit');
      assert.equal(waves, 0);
      letPendingFinish.resolve();
      await plannerStarted.promise;
      assert.equal(waves, 1);
      letAuditFinish.resolve();
      assert.equal((await run).status, 'waiting_for_evidence');
    } finally {
      letPendingFinish.resolve();
      letAuditFinish.resolve();
      await run;
      store.close();
    }
  });
});

test('recording the foreground form leaves a concurrent Step 5 worker and its batch status intact', async () => {
  await withTempDirAsync('card-observation-', async dir => {
    const path = join(dir, 'selection.sqlite');
    const store = openSelectionStore(path);
    const operator = openSelectionStore(path);
    const background = Promise.withResolvers();
    const foreground = Promise.withResolvers();
    const release = Promise.withResolvers();
    let run;
    try {
      const first = investigation(store, dir, 'researching');
      const second = await completedInvestigation(store, dir, 'recording');
      storeLead(store, 'researching');
      const claim = storeLead(store, 'recording');
      const batchId = 'simultaneous';
      run = runSelectionAgentLoop({ store, batchId, asOfDate: day, limit: 2, profile: loadR59Profile(),
        reportDir: join(dir, 'report'), specBaseDir: dir, receiptStoreDir: dir, testHooks: { allowTestDoubleReceipt: true },
        manifest: { investigations: { researching: first } }, providers: {
          step5: async ({ form }) => { background.resolve(); await release.promise; return deepReceipts(form); },
          investigate: async () => { foreground.resolve(); await release.promise; throw new Error('waiting for field receipts'); },
          review: ({ form, candidate }) => reviewed(form, dir, candidate.screening.reference_price_usd.target_variant_asin, 'included', { candidate }),
        } });
      await Promise.all([background.promise, foreground.promise]);
      const batch = () => operator.db.prepare('SELECT worker_token,status,checkpoint_json FROM selection_runs WHERE batch_id=?').get(batchId);
      const before = batch();
      const saved = recordSelectionCardStep(operator, { batchId, reservoirId: claim.reservoir_id,
        step: 'investigate', fragment: { form: second.form, physical_spec: physical, as_of_date: day }, sourceDir: dir });
      assert.equal(saved.next_action, 'main_entry');
      assert.deepEqual(batch(), before);
      release.resolve();
      assert.equal((await run).checkpoint.step_id, 'main_entry');
      const resumed = await runSelectionAgentLoop({ store, batchId, manifest: { investigations: { recording: second } },
        testHooks: { allowTestDoubleReceipt: true } });
      assert.equal(resumed.selection_ledger.delivered, 2);
    } finally { release.resolve(); await run; operator.close(); store.close(); }
  });
});

test('reaching the delivery count keeps buffered work open while a sourcing pause blocks dispatch', t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  const journal = new SelectionRunJournal(store, 'gate', day, 1, 'unused-report');
  journal.acquire({ limit: 1, context: {} });
  storeLead(store, 'counted');
  journal.nextClaim(new Map());
  store.db.prepare('UPDATE selection_run_cards SET gate4_delivered=1 WHERE batch_id=?').run('gate');
  assert.doesNotThrow(() => assertBatchDispatchOpen(store, 'gate'));
  store.db.prepare('UPDATE selection_run_cards SET gate4_delivered=0 WHERE batch_id=?').run('gate');
  store.db.prepare("INSERT INTO surface_pause_state(surface_id,status,updated_at) VALUES('1688','CAPTCHA_PAUSED',?)").run(store._now());
  assert.throws(() => assertBatchDispatchOpen(store, 'gate'), { code: 'CAPTCHA_PAUSED' });
});

test('a true foreground sourcing pause is durable before outstanding background work can dispatch its next task', async () => {
  await withTempDirAsync('foreground-challenge-', async dir => {
    const store = openSelectionStore(':memory:');
    const inResearch = Promise.withResolvers();
    const challenged = Promise.withResolvers();
    const release = Promise.withResolvers();
    let run;
    try {
      const kit = investigation(store, dir, 'under-review');
      storeLead(store, 'under-review');
      storeLead(store, 'challenge');
      let reviewCalls = 0;
      run = runSelectionAgentLoop({ store, batchId: 'challenge-stop', asOfDate: day, limit: 2, profile: loadR59Profile(),
        specBaseDir: dir, receiptStoreDir: dir, reportDir: join(dir, 'report'), manifest: { investigations: { 'under-review': kit } },
        testHooks: { allowTestDoubleReceipt: true }, providers: {
          step5: async ({ form }) => { inResearch.resolve(); await release.promise; return deepReceipts(form); },
          investigate: async () => { await inResearch.promise; challenged.resolve(); return { pause: { status: 'CAPTCHA_PAUSED', surface_id: '1688' } }; },
          review: () => { reviewCalls++; throw new Error('unexpected review'); },
        } });
      await challenged.promise;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(store.reservoir.getActivePause()?.status, 'CAPTCHA_PAUSED');
      release.resolve();
      assert.equal((await run).checkpoint.code, 'CAPTCHA_PAUSED');
      assert.equal(reviewCalls, 0);
    } finally { release.resolve(); await run; store.close(); }
  });
});

test('a suspended v1 investigation accepts the v2 evidence without reusing its old form or review', async () => {
  await withMemoryStore('upgraded-lead-', async (store, dir) => {
    const id = 'upgraded-form';
    const first = investigation(store, dir, id, { formOverrides: { grade_or_material: 'A' } });
    store.reservoir.upsertReservoirItem({ lead_id: id, form_id: id, proposed_form_id: id, proposed_spec_version: 1,
      wave_id: 'old-wave', synonym_cluster_key: id, source_channel: 'keyword_library', primary_direction: 1,
      physical_spec: physical, canonical_label: id });
    const options = { store, batchId: id, asOfDate: day, limit: 1, maxWaves: 0, profile: loadR59Profile(),
      specBaseDir: dir, reportDir: join(dir, 'report') };
    const run = entry => runSelectionAgentLoop({ ...options, manifest: { investigations: { [id]: entry } } });
    const paused = await run(first);
    assert.equal(paused.checkpoint?.step_id, 'Step5', JSON.stringify(paused.checkpoint));
    const second = investigation(store, dir, id, { formOverrides: { grade_or_material: 'B' } });
    const form = store.getCandidateForm(id);
    assert.equal(form.spec_version, 2);
    second.quotes_1688[0].quote_id += '-v2';
    second.candidate.economics.scenarios[0].quote_id = second.quotes_1688[0].quote_id;
    second.step5_receipts = deepReceipts(form);
    const resumed = await run(second);
    assert.equal(resumed.checkpoint?.step_id, 'Gate4', JSON.stringify(resumed.checkpoint));
    assert.equal(resumed.checkpoint.spec_version, 2);
    const row = store.db.prepare('SELECT target_spec_version, inspected_spec_sha256 FROM reservoir_items').get();
    assert.deepEqual([row.target_spec_version, row.inspected_spec_sha256], [2, form.spec_sha256]);
  });
});

test('calibrated fees below the floor send one checked factory back for a second quote', async () => {
  await withMemoryStore('calibrated-factory-', async (store, dir) => {
    const id = 'calibrated-kit';
    const entry = investigation(store, dir, id);
    storeLead(store, id);
    const calibration = entry.sp_api_calibration_inputs;
    delete entry.sp_api_calibration_inputs;
    const files = entry.raw_receipt_files.filter(name => Object.keys(calibration).some(key => name.endsWith('-' + key + '.json')));
    entry.raw_receipt_files = entry.raw_receipt_files.filter(name => !files.includes(name));
    calibration.feesEstimateRaw = makeSpApiFeesEstimate({ asin: calibration.asin, priceUsd: calibration.price_usd,
      referralUsd: calibration.price_usd * 0.4, fbaUsd: 4 });
    writeFileSync(join(dir, id + '-feesEstimateRaw.json'), JSON.stringify(calibration.feesEstimateRaw));
    const batchId = 'calibration';
    let calibrations = 0;
    const paused = await runSelectionAgentLoop({ store, batchId, asOfDate: day, limit: 1, maxWaves: 0,
      specBaseDir: dir, reportDir: join(dir, 'report'), profile: loadR59Profile(), manifest: { investigations: { [id]: entry } },
      providers: { calibrate() { calibrations++; return { sp_api_calibration_inputs: calibration, raw_receipt_files: files }; } } });
    assert.equal(calibrations, 1);
    assert.equal(paused.checkpoint?.step_id, 'next_complete_factory');
    const second = observedFactoryPrice(entry.quotes_1688[0], store.getCandidateForm(id), dir, 'another-factory', 65);
    const outcome = await runSelectionAgentLoop({ store, batchId, maxWaves: 0, providers: { nextFactory: () => ({ quotes_1688: [second] }) } });
    assert.equal(outcome.selection_ledger.dispositions.hard_excluded, 1);
    assert.equal(store.getQuotesForForm(id).length, 2);
  });
});

test('resuming without a collector holds the next market observation open for its original receipt', async () => {
  await withTempDirAsync('wait-for-peer-', async dir => {
    const path = join(dir, 'state.sqlite');
    const store = openSelectionStore(path);
    try {
      const entry = investigation(store, dir, 'await-peers');
      entry.selection_evidence.stage1_sheets = [];
      entry.selection_evidence.spec_matches = [];
      storeLead(store, 'await-peers');
      const first = await runSelectionAgentLoop({ store, batchId: 'observing', asOfDate: day, profile: loadR59Profile(), limit: 1,
        reportDir: join(dir, 'report'), specBaseDir: dir, manifest: { investigations: { 'await-peers': entry } },
        providers: { observe() { throw new Error('awaiting original peer evidence'); } } });
      assert.equal(first.checkpoint?.step_id, 'visual_peers');
      const resumed = await runCliMem(['resume', '--db', path, '--batch-id', 'observing', '--run', '--max-waves', '0']);
      assert.equal(resumed.code, 0, resumed.stderr);
      assert.equal(JSON.parse(resumed.stdout).checkpoint?.step_id, 'visual_peers');
      const saved = store.db.prepare('SELECT next_action,decision_json FROM selection_run_cards').get();
      assert.deepEqual([saved.next_action, saved.decision_json], ['visual_peers', null]);
    } finally { store.close(); }
  });
});

test('enabling research on a selection run requires the account budget database', async () => {
  await withTempDirAsync('selection-budget-binding-', async dir => {
    const result = await runCliMem(['selection-agent-loop', '--db', join(dir, 'alternate.sqlite'),
      '--batch-id', 'budget-binding', '--report-dir', join(dir, 'report'), '--enable',
      '--credential-file', join(dir, 'unused.json')]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /唯一主预算账本/);
  });
});

test('the reservoir enforces occupancy and stop at every new-claim entry point', t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  const journal = new SelectionRunJournal(store, 'one-slot', day, 1, 'unused-report');
  journal.acquire({ limit: 1, context: {} });
  storeLead(store, 'first-kit');
  storeLead(store, 'backup-kit');
  const first = journal.nextClaim(new Map());
  assert.ok(first);
  assert.equal(store.reservoir.claimNextReservoirItem(journal.batchId).canonical_label, 'backup-kit');
  storeLead(store, 'outside-buffer');
  assert.equal(store.reservoir.claimNextReservoirItem(journal.batchId), null);
  assert.equal(journal.nextClaim(new Map()).reservoir_id, first.reservoir_id);
  const stopped = new SelectionRunJournal(store, 'one-slot', day, 1, 'unused-report');
  stopped.acquire({ limit: 1, stop: true, context: {} });
  assert.equal(store.reservoir.claimNextReservoirItem(journal.batchId), null);
});

test('only explicit crash recovery moves an interrupted OpenAI submission to reconciliation', async () => {
  await withTempDirAsync('selection-reconcile-', async dir => {
    const { dbPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
    const ledger = openOpenAiBudgetLedger(dbPath, ledgerOpts);
    try {
      const original = ledger.reserveBillableRequest({ logicalRequestId: 'offline-interrupted', endpoint: '/v1/responses',
        model: 'gpt-6.1-terra', payloadSha256: 'a'.repeat(64) });
      const args = ['init', '--db', dbPath];
      assert.equal((await runCliMem(args)).code, 0);
      assert.equal(ledger.getAttemptById(original.attempt_id).status, 'in_progress');
      const recovered = await runCliMem([...args, '--reconcile-crashed']);
      assert.equal(recovered.code, 0, recovered.stderr);
      const row = ledger.getAttemptById(original.attempt_id);
      assert.equal(row.status, 'pending_recovery');
      assert.equal(row.provider_response_id, null);
      assert.throws(() => ledger.reserveBillableRequest({ logicalRequestId: 'offline-interrupted', endpoint: '/v1/responses',
        model: 'gpt-6.1-terra', payloadSha256: 'a'.repeat(64) }), /forbidden|pending|locked/i);
    } finally { ledger.close(); }
  });
});

test('owner stop publishes verified cards before an outstanding request returns and bars further dispatch', async () => {
  await withTempDirAsync('stop-while-running-', async dir => {
    const path = join(dir,'state.sqlite');
    const store = openSelectionStore(path);
    const waiting = Promise.withResolvers();
    const release = Promise.withResolvers();
    let run;
    try {
      const fast = await completedInvestigation(store,dir,'fast-ready');
      const slow = investigation(store,dir,'slow-pending');
      storeLead(store,'fast-ready');
      storeLead(store,'slow-pending');
      storeLead(store,'unused');
      let gate4Calls = 0;
      run = runSelectionAgentLoop({ store,batchId:'owner-stop',profile:loadR59Profile(),asOfDate:day,limit:2,
        specBaseDir:dir,receiptStoreDir:dir,reportDir:join(dir,'out'),testHooks:{allowTestDoubleReceipt:true},
        manifest:{investigations:{'fast-ready':fast,'slow-pending':slow}},
        providers:{step5:async ({form}) => { waiting.resolve(); await release.promise; return deepReceipts(form); },
          review:()=>{ gate4Calls++; throw new Error('Gate-4 was dispatched after stop'); }} });
      await waiting.promise;
      const snapshot = await runCliMem(['status','--db',path,'--batch-id','owner-stop']);
      const current = JSON.parse(snapshot.stdout);
      assert.equal(current.progress.reviewed_qualifying, 1);
      assert.equal(current.progress.verified_delivered, 0);
      const close = await runCliMem(['resume','--db',path,'--batch-id','owner-stop','--stop']);
      assert.equal(close.code,0,close.stderr);
      assert.deepEqual(JSON.parse(readFileSync(join(dir,'out','result.json'))).qualifying_order,['fast-ready']);
      assert.equal(store.db.prepare("SELECT status FROM reservoir_items WHERE synonym_cluster_key='unused'").get().status,'queued');
      const published = JSON.parse(close.stdout).selection_ledger;
      assert.equal(published.dispositions.pending_evidence, 0);
      assert.ok(published.unfinished_at_stop.every(row => row.destination === 'queued'));
      assert.equal(published.unfinished_at_stop[0].form_id, 'slow-pending');
      const finalStatus = JSON.parse((await runCliMem(['status', '--db', path, '--batch-id', 'owner-stop'])).stdout);
      assert.equal(finalStatus.dispositions.pending_evidence, published.dispositions.pending_evidence);
      assert.equal(finalStatus.progress.verified_delivered, 1);
      assert.match(finalStatus.next_action, /已停止/);
      release.resolve();
      assert.equal((await run).status,'superseded');
      assert.equal(gate4Calls,0);
    } finally { release.resolve(); await run; store.close(); }
  });
});

test('interrupted report publication resumes its original outcome using only stored facts', async () => {
  await withTempDirAsync('resume-publication-', async dir => {
    const reportDir = join(dir, 'report');
    const store = openSelectionStore(join(dir, 'state.sqlite'));
    try {
      writeFileSync(reportDir, 'temporary write obstruction');
      const options = { store, batchId: 'publish-interruption', asOfDate: day, reportDir, profile: loadR59Profile(), maxWaves: 0 };
      const attempted = await runSelectionAgentLoop(options);
      assert.equal(attempted.checkpoint?.step_id, 'publish_report');
      unlinkSync(reportDir);
      const result = await runSelectionAgentLoop({ store, batchId: options.batchId, takeover: true,
        providers: { wave() { throw new Error('restarted discovery during publication'); } } });
      assert.equal(result.status, 'max_waves');
      assert.equal(JSON.parse(readFileSync(join(reportDir, 'receipt.json'))).status, 'complete');
    } finally { store.close(); }
  });
});

test('the operator can record the form and an individual lookup without a batch handoff', async () => {
  await withTempDirAsync('incremental-card-', async dir => {
    const path = join(dir, 'source.sqlite');
    const store = openSelectionStore(path);
    try {
      const entry = investigation(store, dir, 'incremental-kit');
      const claim = storeLead(store, 'incremental-kit');
      const start = await runCliMem(['selection-agent-loop','--db',path,'--batch-id','intake','--as-of',day,
        '--report-dir',join(dir,'report'),'--limit','1']);
      assert.equal(start.code,0,start.stderr);
      assert.equal(JSON.parse(start.stdout).checkpoint.reservoir_id,claim.reservoir_id);
      const receipt = async (step,name,value) => {
        const file = join(dir,name);
        writeFileSync(file,JSON.stringify(value));
        return runCliMem(['record-card-step','--db',path,'--batch-id','intake','--reservoir-id',claim.reservoir_id,
          '--step',step,'--input',file]);
      };
      const form = await receipt('investigate','form.json',{form:entry.form,as_of_date:day});
      assert.equal(form.code,0,form.stderr);
      assert.equal(JSON.parse(form.stdout).next_action,'main_entry');
      const main = await receipt('main_entry','word.json',{selection_evidence:{main_purchase_entry:entry.selection_evidence.main_purchase_entry}});
      assert.equal(main.code,0,main.stderr);
      assert.equal(JSON.parse(main.stdout).next_action,'pagination');
      const board = await runCliMem(['resume','--db',path]);
      assert.equal(JSON.parse(board.stdout).in_flight[0].next_action,'pagination');
      const observedActions = [];
      await runSelectionAgentLoop({ store, batchId: 'intake',
        manifest: { investigations: { 'incremental-kit': { form: entry.form, as_of_date: day } } },
        providers: { observe({ action }) { observedActions.push(action); throw new Error('waiting for a search page'); } } });
      assert.deepEqual(observedActions, ['pagination']);
      const stopped = await runCliMem(['resume','--db',path,'--stop']);
      assert.equal(stopped.code,0,stopped.stderr);
      assert.deepEqual(JSON.parse(readFileSync(join(dir,'report','result.json'),'utf8')).qualifying_order,[]);
    } finally { store.close(); }
  });
});

test('a failed card checkpoint rolls back the form, claim and original images, and can be retried', async () => {
  await withTempDirAsync('card-step-rollback-', async dir => {
    const path = join(dir, 'state.sqlite');
    const store = openSelectionStore(path);
    try {
      const id = 'atomic-checkpoint';
      const form = { form_id: id, label: id, buyer_task: 'Store small parts',
        saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }] };
      const lead = storeLead(store, id);
      const journal = new SelectionRunJournal(store, 'atomic', day, 1, join(dir, 'report'));
      journal.acquire({ limit: 1, context: { profile: loadR59Profile(), receiptStoreDir: dir } });
      const claim = journal.nextClaim(new Map());
      assert.equal(claim.reservoir_id, lead.reservoir_id);
      const before = journal.card(claim);
      const originalImages = [`data:image/png;base64,${TINY_PNG_B64}`, makePeerPngDataUri(921)];
      const photos = [originalImages[0], originalImages[1], originalImages[0]];
      const body = { form, photos, physical_spec: physical, as_of_date: day };
      const input = join(dir, 'fragment.json');
      writeFileSync(input, JSON.stringify(body));
      const record = () => runCliMem(['record-card-step', '--db', path, '--batch-id', 'atomic', '--reservoir-id',
        claim.reservoir_id, '--step', 'investigate', '--input', input]);
      const imageCount = () => store.db.prepare('SELECT COUNT(*) AS n FROM selection_evidence_images').get().n;
      store.db.exec(`CREATE TRIGGER reject_card_write BEFORE UPDATE OF entry_json ON selection_run_cards
        BEGIN SELECT RAISE(ABORT, 'synthetic progress failure'); END`);

      assert.throws(() => journal.progress(claim, 'main_entry', { entry: body, sourceDir: dir }), /synthetic progress failure/);
      assert.equal(imageCount(), 0);
      const failed = await record();
      assert.equal(failed.code, 2);
      assert.match(failed.stderr, /synthetic progress failure/);
      assert.equal(store.getCandidateForm(id), null);
      assert.equal(journal.claims()[0].form_id, null);
      assert.deepEqual(journal.card(claim), before);
      assert.equal(imageCount(), 0);

      store.db.exec('DROP TRIGGER reject_card_write');
      const saved = await record();
      assert.equal(saved.code, 0, saved.stderr);
      assert.equal(JSON.parse(saved.stdout).next_action, 'main_entry');
      const row = journal.card(claim);
      assert.deepEqual(journal.savedEntry(row), body);
      assert.equal(imageCount(), 2);
      const stale = await record();
      assert.equal(stale.code, 0, stale.stderr);
      assert.equal(JSON.parse(stale.stdout).next_action, 'main_entry');
      assert.deepEqual(journal.card(claim), row);
      assert.equal(imageCount(), 2);

      store.db.exec(`CREATE TRIGGER reject_card_decision BEFORE UPDATE OF decision_json ON selection_run_cards
        BEGIN SELECT RAISE(ABORT, 'synthetic decision failure'); END`);
      const updatedClaim = journal.claims()[0];
      assert.throws(() => journal.finishCard({
        claim: updatedClaim,
        form: store.getCandidateForm(id),
        score: { effective_disposition: 'pending_evidence', qualification: { counts_toward_target: false } },
        prepared: {
          boundBatch: { candidates: [{ id, photo: makePeerPngDataUri(922) }] },
          storedNotesByFormId: new Map(), reviewFilesByCandidateId: new Map(),
        },
      }), /synthetic decision failure/);
      assert.deepEqual(journal.card(claim), row);
      assert.deepEqual(journal.claims()[0], updatedClaim);
      assert.equal(imageCount(), 2);
    } finally { store.close(); }
  });
});

test('record-card-step admits a verified multi-step fragment once even when its label comes after the checkpoint', async () => {
  await withMemoryStore('combined-steps-', async (store, dir) => {
    const entry = investigation(store, dir, 'combined-kit');
    const form = store.getCandidateForm(entry.form.form_id);
    entry.step5_receipts = deepReceipts(form);
    const claim = storeLead(store, form.form_id);
    const run = await runSelectionAgentLoop({ store, profile: loadR59Profile(), batchId: 'combined', limit: 1,
      maxWaves: 0, specBaseDir: dir, asOfDate: day, reportDir: join(dir, 'report'),
      providers: { investigate: () => ({ form: entry.form, as_of_date: day }) } });
    assert.equal(run.checkpoint.step_id, 'main_entry');
    const input = { batchId: 'combined', reservoirId: claim.reservoir_id, sourceDir: dir, fragment: entry, step: 'next_complete_factory' };
    assert.equal(recordSelectionCardStep(store, input).next_action, 'Gate4');
    const saved = store.db.prepare('SELECT entry_json FROM selection_run_cards').get().entry_json;
    assert.equal(recordSelectionCardStep(store, input).next_action, 'Gate4');
    assert.equal(store.db.prepare('SELECT entry_json FROM selection_run_cards').get().entry_json, saved);
  });
});

test('a fast Gate-4 releases a rejected slot while a slow Step 5 remains in flight', async () => {
  await withTempDirAsync('overlap-research-', async dir => {
    const path = join(dir, 'overlap.sqlite');
    const store = openSelectionStore(path);
    const slow = Promise.withResolvers();
    const replacement = Promise.withResolvers();
    const seen = [];
    const stepCalls = [];
    const prepared = {};
    let active = 0, peak = 0;
    let run;
    try {
      for (const id of ['slow','hard-finding','spare','reserve']) {
        prepared[id] = investigation(store, dir, id);
        storeLead(store, id);
      }
      run = runSelectionAgentLoop({ store, profile: loadR59Profile(), batchId: 'overlap', asOfDate: day, limit: 2,
        reportDir: join(dir, 'report'), specBaseDir: dir, receiptStoreDir: dir, testHooks: { allowTestDoubleReceipt: true },
        providers: {
          investigate: claim => prepared[claim.form_id],
          step5: async ({ form }) => {
            stepCalls.push(form.form_id);
            active++;
            peak = Math.max(peak,active);
            try {
              if (form.form_id === 'slow') await slow.promise;
              return deepReceipts(form);
            } finally { active--; }
          },
          review: async ({ form, candidate }) => {
            const asin = candidate.screening.reference_price_usd.target_variant_asin;
            const excluded = form.form_id === 'hard-finding';
            const answer = await reviewed(form, dir, asin, excluded ? 'excluded' : 'pending',
              { candidate, findingKind: excluded ? 'wrong_dimensions' : 'sample_confirmation' });
            seen.push(form.form_id);
            if (form.form_id === 'spare') replacement.resolve();
            return answer;
          },
        } });
      const arrived = await Promise.race([replacement.promise.then(() => true),
        new Promise(resolve => { const timer = setTimeout(() => resolve(false), 3000); timer.unref(); })]);
      assert.equal(arrived, true, 'the next reviewed card should finish before releasing the slow task');
      slow.resolve();
      const result = await run;
      assert.equal(result.status, 'complete', JSON.stringify(result));
      assert.deepEqual(seen.toSorted(), ['hard-finding','reserve','slow','spare']);
      assert.ok(seen.indexOf('spare') < seen.indexOf('slow'));
      assert.deepEqual(stepCalls, ['slow','hard-finding','spare','reserve']);
      assert.equal(peak, 2);
      assert.equal(result.selection_ledger.delivered, 2);
      assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM selection_run_cards WHERE next_action='ready_for_delivery'").get().n, 1);
    } finally { slow.resolve(); await run; store.close(); }
  });
});

test('a restarted batch resumes the second factory at its target and skips sealed specifications', async () => {
  await withTempDirAsync('resume-second-factory-', async dir => {
    const path = join(dir, 'state.sqlite');
    let store = openSelectionStore(path);
    const base = { profile: loadR59Profile(), batchId: 'restart', asOfDate: day, limit: 1,
      reportDir: join(dir, 'report'), specBaseDir: dir, maxWaves: 0 };
    try {
      const privateKit = investigation(store, dir, 'private-kit');
      const privateForm = store.getCandidateForm('private-kit');
      const moldObservation = { form_id: privateForm.form_id, spec_version: privateForm.spec_version,
        spec_sha256: privateForm.spec_sha256, observed_at: day, reframe_count: 1, supplementary_term: 'storage kit',
        target_correctly_framed: true, public_mold_count: 0, search_complete: true };
      const moldBytes = JSON.stringify(moldObservation);
      writeFileSync(join(dir,'private-mold.json'), moldBytes);
      privateKit.sourcing_search_receipt = { receipt_file: 'private-mold.json', receipt_sha256: sha256Hex(moldBytes) };
      privateKit.quotes_1688 = [];
      const missing = investigation(store, dir, 'factory-followup');
      const form = store.getCandidateForm('factory-followup');
      const initial = repriceObservedQuote(missing.quotes_1688[0], form, dir, { unit_price_cny: 160 });
      const second = repriceObservedQuote(initial, form, dir,
        { factory_id: 'source-two', quote_id: 'source-two-quote', offer_id: 'source-two-offer', unit_price_cny: 170 });
      missing.quotes_1688 = [initial];
      for (const id of ['private-kit', 'factory-followup']) storeLead(store, id);
      const entries = { 'private-kit': privateKit, 'factory-followup': missing };
      const first = await runSelectionAgentLoop({ ...base, store, providers: { investigate: claim => entries[claim.form_id] } });
      assert.equal(first.checkpoint?.step_id, 'next_complete_factory', JSON.stringify(first));
      assert.equal(store.db.prepare('SELECT status FROM reservoir_items WHERE form_id=?').get('private-kit').status,
        'parked_pending_pool');
      store.close();
      store = openSelectionStore(path);
      const board = await runCliMem(['resume', '--db', path, '--batch-id', base.batchId]);
      assert.equal(board.code, 0, board.stderr);
      const pending = JSON.parse(board.stdout);
      assert.partialDeepStrictEqual(pending.in_flight[0], {
        canonical_label: 'factory-followup', primary_direction: 1, channels: ['keyword_library'],
        next_action: 'next_complete_factory', work_state: 'waiting',
      });
      assert.equal(pending.progress.open_card_requests, 0);
      assert.equal(pending.dispositions.private_mold_reserved, 1);
      const calls = [];
      const done = await runSelectionAgentLoop({ ...base, store, providers: {
        investigate: () => { throw new Error('a previously investigated form was searched again'); },
        nextFactory: ({ form: bound }) => { calls.push(bound.form_id); return { ...missing, quotes_1688: [second] }; },
      } });
      assert.equal(done.status, 'max_waves', JSON.stringify(done));
      assert.deepEqual(calls, ['factory-followup']);
      assert.equal(store.getQuotesForForm(form.form_id).length, 2);
      const gate = JSON.parse(store.getCandidateForm(form.form_id).gate1b_result_json ?? 'null');
      assert.equal(gate?.checked_factory_quotes_count, 2);
      assert.equal(gate.margin_interval_verdict, 'all_below_30pct');
      assert.equal(gate.second_factory_quote_needed, false);
      const saved = store.db.prepare('SELECT decision_json FROM selection_run_cards WHERE reservoir_id = (SELECT reservoir_id FROM reservoir_items WHERE form_id=?)').get(form.form_id);
      assert.deepEqual(JSON.parse(saved.decision_json).gate, gate);
      assert.equal(store.db.prepare('SELECT status FROM reservoir_items WHERE form_id=?').get(form.form_id).status, 'scratched_spec');

      // A fresh, unbound lead can resolve to a specification sealed in the earlier batch.
      const aliases = new Map();
      for (const [id, entry] of Object.entries(entries)) {
        aliases.set(storeLead(store, 'alias-' + id).reservoir_id, entry);
      }
      const searches = [];
      const later = await runSelectionAgentLoop({ ...base, store, batchId: 'later', reportDir: join(dir, 'later'),
        providers: { observe({ claim, action }) {
          searches.push(action);
          assert.equal(action, 'investigate', 'market research restarted after the sealed specification was identified');
          return { form: aliases.get(claim.reservoir_id).form, physical_spec: physical, as_of_date: day };
        } } });
      assert.deepEqual(searches, ['investigate', 'investigate']);
      assert.equal(later.selection_ledger.inspected, 0);

      const manual = storeLead(store, 'reported-alias');
      const recording = await runSelectionAgentLoop({ ...base, store, batchId: 'record-alias', reportDir: join(dir, 'manual') });
      assert.equal(recording.checkpoint?.step_id, 'investigate');
      const recorded = recordSelectionCardStep(store, { batchId: 'record-alias', reservoirId: manual.reservoir_id,
        step: 'investigate', sourceDir: dir, fragment: { form: privateKit.form, physical_spec: physical, as_of_date: day } });
      assert.equal(recorded.next_action, 'sealed');
    } finally { store.close(); }
  });
});

test('lowering a target from ten to nine publishes the stored Gate-4 roster without any provider call', async () => {
  await withTempDirAsync('finish-nine-', async dir => {
    const db = join(dir, 'state.sqlite');
    const store = openSelectionStore(db);
    try {
      const entries = {};
      for (let index = 1; index <= 9; index++) {
        const id = 'kit-' + index;
        entries[id] = await completedInvestigation(store, dir, id);
        storeLead(store, id);
      }
      const limits = { store, profile: loadR59Profile(), reportDir: join(dir, 'report'), batchId: 'target',
        asOfDate: day, specBaseDir: dir, receiptStoreDir: dir, testHooks: { allowTestDoubleReceipt: true } };
      const wait = await runSelectionAgentLoop({ ...limits, limit: 10, manifest: { investigations: entries } });
      assert.equal(wait.status, 'waiting_for_evidence', JSON.stringify(wait));
      const before = await runCliMem(['status', '--db', db, '--batch-id', 'target']);
      const status = JSON.parse(before.stdout);
      assert.deepEqual(status.counts, { sourcing_passed: 9, step5_prequalified: 9, gate4_delivered: 9 });
      assert.ok(before.stdout.trim().split(/\r?\n/).length < 80);
      let paid = 0;
      const noCalls = () => { paid++; throw new Error('new dispatch during closeout'); };
      const done = await runCliMem(['resume', '--db', db, '--batch-id', 'target', '--limit', '9'],
        { selectionProviders: { investigate: noCalls, wave: noCalls, step5: noCalls, review: noCalls } });
      assert.equal(done.code, 0, done.stderr);
      assert.equal(paid, 0);
      assert.equal(JSON.parse(readFileSync(join(dir, 'report', 'result.json'))).qualifying_order.length, 9);
      assert.equal(JSON.parse(readFileSync(join(dir, 'report', 'receipt.json'))).status, 'complete');
    } finally { store.close(); }
  });
});

let repricedImageSeed = 100;
function repriceObservedQuote(quote, form, dir, overrides) {
  const observed = { ...quote, ...overrides };
  if (overrides?.factory_id && overrides.factory_id !== quote.factory_id) {
    const safeFile = String(overrides.factory_id).replace(/[^a-z0-9_-]/gi, '_') + '-reprice.png';
    const distinctUri = makePeerPngDataUri(repricedImageSeed++);
    writeFileSync(join(dir, safeFile), Buffer.from(distinctUri.split(',')[1], 'base64'));
    observed.redacted_screenshot_path = safeFile;
  }
  observed.sku_lines = quote.sku_lines.map(line => ({
    ...line,
    offer_id: observed.offer_id,
    unit_price_cny: observed.unit_price_cny,
  }));
  observed.goods_cny_total = observed.sku_lines.reduce((total, line) => total + line.ordered_qty * line.unit_price_cny, 0);
  return bindQuoteEvidence(observed, form, { baseDir: dir });
}

test('Gate 4 sends an unlisted material grade to the sample checklist and only a documented material mismatch back for recalculation', async () => {
  await withMemoryStore('sample-confirmation-', async (store, dir) => {
    for (const [id, kind] of [['grade-unknown', 'sample_confirmation'], ['different-material', 'false_material_claim']]) {
      const { candidate } = investigation(store, dir, id);
      const form = store.getCandidateForm(id);
      Object.assign(candidate, { spec_version: form.spec_version, spec_sha256: form.spec_sha256 });
      const asin = candidate.screening.reference_price_usd.target_variant_asin;
      const bundle = await reviewed(form, dir, 'peer-' + asin, 'pending', { candidate, findingKind: kind });
      bundle.rulings = [{ peer_asin: asin, status: 'confirmed_comparable', source: 'unverified-inline', reason: 'Claimed without evidence' }];
      const { candidate: result } = applyCardReview(candidate, bundle, bundle.packet, [], { receiptStoreDir: dir, testHooks: { allowTestDoubleReceipt: true } });
      if (kind === 'sample_confirmation') {
        assert.equal(result.gate4_sample_confirmation_items[0].subject_id, 'peer-' + asin);
        assert.notEqual(result.selection_hold, 'pending_evidence');
      } else {
        assert.equal(result.selection_hold, 'pending_evidence');
      }
    }
  });
});

test('an empty waiting reservoir asks for a discovery wave and records exactly where to resume', async () => {
  await withTempDirAsync('selection-loop-', async dir => {
    const store = openSelectionStore(join(dir, 'empty.sqlite'));
    try {
      const run = await runSelectionAgentLoop({
        store,
        batchId: 'shortage',
        profile: loadR59Profile(),
        reportDir: join(dir, 'report'),
        manifest: {},
      });
      assert.equal(run.status, 'waiting_for_evidence');
      assert.equal(run.checkpoint.step_id, 'DiscoveryWavePlanner');
      assert.equal(store.reservoir.getActivePause(), null);
      assert.equal(store.db.prepare('SELECT status FROM discovery_waves').get().status, 'paused_error');
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM candidate_presentations').get().n, 0);
    } finally {
      store.close();
    }
  });
});

test('a flagship accessories wave requires the exact companion query in the recorded query table', async () => {
  await withMemoryStore('query-table-origin-', async (store, dir) => {
    const query = 'stand for SyntheticDock';
    for (const [id, raw, expectPlanner] of [
      ['ranking', { items: [{ title: query, brand: 'SyntheticDock' }] }, false],
      ['queries', { queries: [{ keyword: query, flagship_model: 'SyntheticDock' }] }, true],
    ]) {
      const path = join(dir, id + '.json');
      const bytes = JSON.stringify(raw);
      writeFileSync(path, bytes);
      let planned = false;
      const result = await runSelectionAgentLoop({
        store, profile: loadR59Profile(), reportDir: join(dir, id), batchId: id, asOfDate: day, limit: 1,
        manifest: { waves: [{
          wave_id: id, sources: [{ source_id: id, channel_id: 'flagship_companion_accessories', provider: 'sellersprite',
            kind: 'query_table', value: query, receipt_ref: id, reference_price_usd: 44,
            product_has_third_party_mark: false, packaging_has_third_party_mark: false }],
          discovery_source_receipts: [{ attempt_id: id, raw_artifact_path: path, payload_sha256: sha256Hex(bytes),
            account_scope: 'synthetic', provider: 'sellersprite', tool_name: 'lookup', observation_cutoff_date: day }],
        }] },
        providers: { plan() { planned = true; throw new Error('test stops at planner'); } },
      });
      assert.equal(result.status, 'waiting_for_evidence');
      assert.equal(planned, expectPlanner);
    }
  });
});

test('one unspecified reservoir lead derives two saleable specifications across midnight and retains them on resume', async () => {
  await withTempDirAsync('cross-midnight-specs-', async dir => {
    const store = openSelectionStore(join(dir, 'selection.sqlite'));
    try {
      const first = store.reservoir.upsertReservoirItem({
        wave_id: 'synthetic', lead_id: 'generic', synonym_cluster_key: 'generic', canonical_label: 'Organizer',
        source_channel: 'keyword_library', primary_direction: 1,
      });
      assert.equal(first.form_id, null);
      const entries = ['small-kit', 'large-kit'].map(id => {
        const entry = investigation(store, dir, id);
        entry.observed_at = '2026-11-28T07:58:00Z';
        entry.quotes_1688[0].observed_at = '2026-11-28T08:02:00Z';
        return entry;
      });
      const options = {
        store, profile: loadR59Profile(), reportDir: join(dir, 'report'), batchId: 'split', asOfDate: '2026-11-27', limit: 2,
        specBaseDir: dir, receiptStoreDir: dir, testHooks: { allowTestDoubleReceipt: true },
        manifest: { batch_started_at: '2026-11-28T07:55:00Z', batch_completed_at: '2026-11-28T08:03:00Z',
          investigations: { [first.reservoir_id]: { specifications: entries } } },
      };
      const paused = await runSelectionAgentLoop(options);
      assert.equal(paused.status, 'waiting_for_evidence', JSON.stringify(paused));
      assert.equal(paused.checkpoint.step_id, 'Step5', JSON.stringify(paused));
      const resumed = await runSelectionAgentLoop({ ...options, providers: {
        step5: ({ form }) => deepReceipts(form),
        review: ({ form, candidate }) => reviewed(form, dir, candidate.screening.reference_price_usd.target_variant_asin, 'included', { candidate }),
      } });
      assert.equal(resumed.status, 'complete', JSON.stringify(resumed));
      assert.deepEqual(store.db.prepare('SELECT form_id, card_as_of_date FROM reservoir_items ORDER BY form_id').all().map(r => [r.form_id,r.card_as_of_date]),
        [['large-kit', day], ['small-kit', day]]);
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM candidate_presentations').get().n, 2);
      assert.equal(store.getQuotesForForm('large-kit')[0].expires_at, null);
      assert.equal(store.getQuotesForForm('large-kit')[0].observed_at, '2026-11-28T08:02:00Z');
    } finally { store.close(); }
  });
});

test('resuming an open batch after midnight keeps its start and accepts observations up to its actual completion', t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  const start = '2026-11-27T23:55:00Z';
  let now = start;
  t.mock.method(store, '_now', () => now);
  const initial = new SelectionRunJournal(store, 'open-window', '2026-11-27', 1, '.');
  assert.equal(initial.observationWindow().containsObservation(start), true);
  now = '2026-11-28T00:03:00Z';
  const resumed = new SelectionRunJournal(store, 'open-window', '2026-11-27', 1, '.');
  const current = resumed.observationWindow();
  assert.equal(current.containsObservation(now), true);
  assert.equal(current.containsObservation('2026-11-27T23:54:59Z'), false);
  assert.equal(current.containsObservation('2026-11-28T00:03:01Z'), false);
  resumed.complete({ status: 'complete' });
  now = '2026-11-29T14:00:00Z';
  const closed = new SelectionRunJournal(store, 'open-window', '2026-11-27', 1, '.');
  assert.equal(closed.observationWindow().containsObservation('2026-11-28T00:03:01Z'), false);
});

test('new and rechecked cards use today’s US lookup cutoff on open runs and the sealed day on fixed replays', async () => {
  await withTempDirAsync('card-observation-day-', async dir => {
    const startedAt = '2026-11-29T07:58:00Z'; // Nov 28 in the US store
    for (const fixed of [false, true]) {
      let now = startedAt;
      const store = openSelectionStore(':memory:', { now: () => new Date(now) });
      const batchId = fixed ? 'fixed' : 'open';
      const calls = [];
      const enqueue = id => {
        store.upsertCandidateForm({ form_id: id, label: id, buyer_task: 'Store parts', target_child_asin: 'B0SYNPEER1',
          saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }] });
        return storeLead(store, id);
      };
      try {
        const repeat = enqueue('repeat');
        const options = { store, batchId, profile: loadR59Profile(), limit: 2, maxWaves: 0,
          batchStartedAt: startedAt, batchCompletedAt: fixed ? startedAt : undefined, reportDir: join(dir, batchId),
          specBaseDir: dir, receiptStoreDir: dir, providers: { providerLookup(request) {
            calls.push([request.form_id, request.observation_cutoff_date]);
            throw new Error('Synthetic lookup awaits a market receipt');
          } } };
        const first = await runSelectionAgentLoop(options);
        assert.deepEqual(calls, [['repeat', day]]);
        assert.deepEqual(store.reservoir.resumeWaiting({ waitReason: first.checkpoint.wait_reason }), [repeat.reservoir_id]);
        enqueue('fresh');
        calls.length = 0;
        now = '2026-11-29T08:02:00Z';
        await runSelectionAgentLoop(options);
        const expectedDay = fixed ? day : '2026-11-29';
        assert.deepEqual(calls.sort(), [['fresh', expectedDay], ['repeat', expectedDay]]);
        assert.deepEqual(store.db.prepare('SELECT card_as_of_date FROM reservoir_items').all().map(r => r.card_as_of_date),
          [expectedDay, expectedDay]);
        assert.equal(store.db.prepare('SELECT as_of_date FROM selection_runs').get().as_of_date, day);
      } finally { store.close(); }
    }
  });
});

test('an observation outside the batch cannot bind a sibling form or part of a multi-form lead', async () => {
  await withMemoryStore('observation-window-', async (store, dir) => {
    const lead = store.reservoir.upsertReservoirItem({ wave_id: 'observed', lead_id: 'organic',
      synonym_cluster_key: 'organic', source_channel: 'keyword_library', canonical_label: 'Organizer', primary_direction: 1 });
    const entries = ['ok', 'late'].map(id => investigation(store, dir, id));
    entries[1].quotes_1688[0].observed_at = '2026-11-28T00:04:00Z';
    const run = await runSelectionAgentLoop({ store, profile: loadR59Profile(), reportDir: join(dir, 'report'),
      batchId: 'invalid-window', asOfDate: day, limit: 2, specBaseDir: dir,
      manifest: { batch_started_at: '2026-11-27T23:55:00Z', batch_completed_at: '2026-11-28T00:03:00Z',
        investigations: { [lead.reservoir_id]: { specifications: entries } } } });
    assert.equal(run.checkpoint.step_id, 'investigate');
    assert.deepEqual(store.db.prepare('SELECT form_id FROM reservoir_items').all().map(row => row.form_id), [null]);
  });
});

test('calendar-day evidence follows the offset recorded on the batch that crosses local midnight', t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  const journal = new SelectionRunJournal(store, 'local-midnight', '2026-11-27', 1, '.', {
    startedAt: '2026-11-27T23:55:00+08:00', completedAt: '2026-11-28T00:03:00+08:00',
  });
  const window = journal.observationWindow();
  assert.equal(window.containsObservation('2026-11-27'), true);
  assert.equal(window.containsObservation('2026-11-28'), true);
  assert.equal(window.containsObservation('2026-11-29'), false);
  assert.equal(window.containsObservation('2026-11-27T16:04:00Z'), false);
  assert.equal(window.observationDay('2026-11-27T16:02:00Z'), '2026-11-28');
});

test('a high design risk stays ranked and delivered while a separate unresolved physical dispute frees a slot', async () => {
  await withTempDirAsync('selection-replacement-', async dir => {
    const store = openSelectionStore(join(dir, 'blank.sqlite'));
    try {
      const entries = ['collision', 'first', 'second'].map(id => investigation(store, dir, id));
      const investigations = queueInOrder(store, entries, 'old');
      const reviews = [];
      const options = {
        ...fixtureBatch(store, dir, 'replacements'),
        asOfDate: day,
        limit: 2,
        manifest: { investigations },
        providers: {
          step5: ({ form }) => {
            if (form.form_id !== 'collision') return deepReceipts(form);
            const image = 'data:image/png;base64,' + TINY_PNG_B64;
            const input = { form_id: form.form_id, spec_sha256: form.spec_sha256, spec_version: form.spec_version,
              product_label: form.label, target_spec: form.buyer_task, patent_id: 'USD123456S1', patent_legal_status: 'active',
              patent_drawing_images: [image], factory_1688_images: [image] };
            return { ...deepReceipts(form), patents: [taskLine('patent-visual-compare', input, {
              schema_version: 1, contract: 'DesignPatentVisualComparator', form_id: form.form_id,
              patent_id: input.patent_id, verdict: 'high_similarity_eliminate', applies_to_target_spec: true,
              solid_line_claimed_features_zh: '实线标出卡扣和箱体外形。', visual_similarities_zh: ['卡扣轮廓相同。'],
              visual_differences_zh: [], actionable_conclusion_zh: '高度撞脸，淘汰此规格。',
              disclaimer_zh: '仅为公开附图初步比对，不构成最终法律意见。',
            })] };
          },
          review: async ({ form, candidate }) => {
            reviews.push(form.form_id);
            const asin = candidate.screening.reference_price_usd.target_variant_asin;
            return reviewed(form, dir, 'peer-' + asin, 'pending', {
              candidate, findingKind: form.form_id === 'first' ? 'missing_accessory' : 'sample_confirmation',
            });
          },
        },
      };
      const result = await runSelectionAgentLoop(options);
      assert.equal(result.status, 'complete', JSON.stringify(result));
      assert.deepEqual([...reviews].sort(), ['collision', 'first', 'second']);
      assert.equal(result.selection_ledger.inspected, 3);
      assert.notEqual(store.getCalibrationTrackingForForm('collision', 1).system_verdict, 'hard_excluded');
      assert.equal(result.selection_ledger.stock_delivered, 2);
      assert.equal(result.selection_ledger.dispositions.pending_evidence, 1);
      const resultJson = JSON.parse(readFileSync(join(dir, 'report', 'result.json')));
      assert.deepEqual(resultJson.qualifying_order, ['second', 'collision']);
      const risk = resultJson.candidates.find(row => row.candidate_id === 'collision');
      assert.equal(risk.items.find(item => item.id === 'specific_design_rights').score, 0);
      await assertStableDelivery(options, result, ['collision', 'second']);
      assert.deepEqual([...reviews].sort(), ['collision', 'first', 'second']);
    } finally {
      store.close();
    }
  });
});

test('a named recheck of a presented owner drop survives a pause and records the new system verdict', async () => {
  await withTempDirAsync('selection-recheck-', async dir => {
    const store = openSelectionStore(join(dir, 'recheck.sqlite'));
    try {
      const id = 'rechecked-kit';
      const entry = investigation(store, dir, id);
      const lead = storeLead(store, id);
      const options = {
        ...fixtureBatch(store, dir, 'original', 'first'),
        asOfDate: day,
        maxWaves: 0,
        manifest: { investigations: { [id]: entry } },
        providers: approvingProviders(dir),
      };
      const first = await runSelectionAgentLoop(options);
      assert.equal(first.selection_ledger?.stock_delivered, 1, JSON.stringify(first));
      store.upsertCalibrationTracking({ form_id: id, owner_decision: 'drop', owner_reason: 'Owner declined the first sample.',
        owner_decision_source: 'owner_confirmed', owner_decision_confirmed_at: day + 'T12:00:00Z' });
      const original = store.getCalibrationTrackingForForm(id, 1);
      const presentations = () => store.db.prepare('SELECT * FROM candidate_presentations WHERE form_id = ?').all(id);
      const originalPresentation = presentations();
      assert.equal(originalPresentation.length, 1);
      store.reservoir.requestReservoirRecheck(lead.reservoir_id);
      const retry = { ...options, batchId: 'named-recheck', reportDir: join(dir, 'second'), providers: {} };
      const paused = await runSelectionAgentLoop(retry);
      assert.equal(paused.checkpoint?.step_id, 'Gate4', 'The same specification already has all four Step 5 receipts.');
      const purchaseReceipt = entry.selection_evidence.main_purchase_entry;
      delete entry.selection_evidence.main_purchase_entry;
      const awaitingReceipt = await runSelectionAgentLoop(retry);
      assert.equal(awaitingReceipt.checkpoint?.step_id, 'main_entry');
      assert.deepEqual(presentations(), originalPresentation);
      entry.selection_evidence.main_purchase_entry = purchaseReceipt;
      entry.raw_receipt_files = entry.raw_receipt_files.filter(file => !file.startsWith('category-demand-'));
      const result = await runSelectionAgentLoop(retry);
      assert.equal(result.selection_ledger?.inspected, 1, JSON.stringify(result));
      assert.equal(result.selection_ledger.dispositions.pending_evidence, 1);
      const now = store.getCalibrationTrackingForForm(id, 1);
      assert.equal(now.system_verdict, 'pending_evidence');
      assert.notEqual(now.system_verdict, original.system_verdict);
      for (const key of ['owner_decision', 'owner_decision_source', 'owner_reason', 'owner_decision_confirmed_at', 'owner_decision_system_verdict']) {
        assert.equal(now[key], original[key], key);
      }
      assert.deepEqual(presentations(), originalPresentation);
      assert.equal(store.db.prepare('SELECT manual_recheck_requested FROM reservoir_items WHERE reservoir_id=?').get(lead.reservoir_id).manual_recheck_requested, 0);
      assert.equal(store.reservoir.claimNextReservoirItem('next-round'), null);
    } finally {
      store.close();
    }
  });
});

test('finalist dispatch reuses the authenticated Step 5 and Gate-4 handoff when executors are configured', async () => {
  await withMemoryStore('selection-reuse-', async (store, dir) => {
    const entry = await completedInvestigation(store, dir, 'finished-card');
    storeLead(store, 'finished-card');
    const dispatches = [];
    const result = await runSelectionAgentLoop({
      ...fixtureBatch(store, dir, 'finished'),
      asOfDate: day,
      maxWaves: 0,
      manifest: { investigations: { 'finished-card': entry } },
      providers: { step5: () => dispatches.push('Step5'), review: () => dispatches.push('Gate4') },
    });
    assert.deepEqual(dispatches, [], 'Authenticated completed work was submitted again');
    assert.equal(result.status, 'complete');
    assert.equal(result.selection_ledger.stock_delivered, 1);
  });
});

test('a genuine ranking wave runs planner, channel, Luna and curator before consuming its new lead', async () => {
  await withTempDirAsync('selection-intake-', async dir => {
    const store = openSelectionStore(join(dir, 'blank.sqlite'));
    try {
      const title = 'Synthetic desk organizer';
      const lead = { lead_id: 'fresh', phrase_or_title: title, physical_spec: physical };
      const source = {
        source_id: 'rank',
        channel_id: 'keyword_library',
        provider: 'sellersprite',
        kind: 'ranking_entry',
        value: title,
        receipt_ref: 'wave-receipt',
      };
      const path = join(dir, 'ranking.json');
      const bytes = JSON.stringify({ items: [lead] });
      writeFileSync(path, bytes);
      const wave = {
        wave_id: 'verified-wave',
        sources_exhausted: true,
        sources: [source],
        discovery_source_receipts: [
          {
            attempt_id: 'wave-receipt',
            raw_artifact_path: path,
            payload_sha256: sha256Hex(bytes),
            account_scope: 'synthetic',
            provider: 'sellersprite',
            tool_name: 'ranking',
            observation_cutoff_date: day,
            pagination_complete: true,
          },
        ],
      };
      const touched = [];
      const intake = {
        store,
        profile: loadR59Profile(),
        reportDir: join(dir, 'report'),
        batchId: 'intake',
        asOfDate: day,
        limit: 4,
        specBaseDir: dir,
      };
      const result = await runSelectionAgentLoop({
        ...intake,
        providers: {
          wave: () => wave,
          plan: input => {
            touched.push('planner');
            return taskLine('discovery-wave-planner', input, {
              contract: 'DiscoveryWavePlanner',
              plans: [
                {
                  source_id: 'rank',
                  channel_id: 'keyword_library',
                  query: title,
                },
              ],
            });
          },
          collect: () => {
            touched.push('channel');
            return { source_id: 'rank', attempt_id: 'wave-receipt' };
          },
          gate0: candidates => {
            touched.push('Luna');
            const input = { wave_id: wave.wave_id, listings: candidates };
            const requests = buildStage1DecisionsRequests({ candidates });
            const responses = requests.map(request => ({ decisions: request.questions.map(({ id }) =>
              ({ id, type: 'predicate', probability: 0 })) }));
            const receipt = {
              status: 'ready',
              content_status: 'usable',
              triage: parseStage1DecisionsResponses(candidates, responses, { requests }),
              receipts: requests.map(request => ({
                status: 'completed',
                content_status: 'usable',
                logical_request_id: workflowLogicalRequestId('luna-triage', input, request),
              })),
            };
            return { input, receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
          },
          curate: input => {
            touched.push('curator');
            return taskLine('reservoir-curator', input, {
              contract: 'ReservoirCurator',
              items: [
                {
                  lead_id: 'fresh',
                  synonym_cluster_key: 'synthetic kit',
                  canonical_label: title,
                  promotion_track: 'track_c_steady_sample',
                  potential_rank: 1,
                  potential_rationale_zh: '小众用途长期稳定',
                },
              ],
            });
          },
          investigate: () => {
            touched.push('investigate');
            return { pause: { status: 'CAPTCHA_PAUSED', surface_id: '1688', reason: '请恢复登录' } };
          },
        },
      });
      assert.deepEqual(touched, ['planner', 'channel', 'Luna', 'curator', 'investigate'], JSON.stringify(result));
      assert.equal(result.checkpoint.code, 'CAPTCHA_PAUSED');
      assert.equal(store.reservoir.getActivePause().surface_id, '1688');
      assert.equal(store.db.prepare('SELECT status FROM reservoir_items').get().status, 'paused_external');
      const see = store.db.prepare('SELECT status, channel_outcomes_json FROM discovery_waves').get();
      assert.equal(see.status, 'exhausted');
      assert.equal(JSON.parse(see.channel_outcomes_json).directions['1'], 'has_leads');
      const held = investigation(store, dir, 'fresh-form');
      held.raw_receipt_files = held.raw_receipt_files.filter(file => !file.startsWith('category-demand-'));
      const resume = await runSelectionAgentLoop({
        ...intake,
        manifest: { investigations: { 'synthetic kit': held } },
        resumeSurface: {
          surface_id: '1688',
          receipt_ref: 'new-login',
          login_verified: true,
          destination_city: '广东深圳',
          quantity: 100,
          sku_id: 'unit',
        },
      });
      assert.equal(resume.status, 'sources_exhausted', JSON.stringify(resume));
      assert.equal(resume.selection_ledger.delivered, 0);
      assert.equal(resume.selection_ledger.inspected, 1);
      assert.equal(resume.selection_ledger.dispositions.pending_evidence, 1);
      assert.equal(store.reservoir.getActivePause(), null);
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM candidate_presentations').get().n, 0);
    } finally {
      store.close();
    }
  });
});

test('missing category returns leave the estimate pending and allow the next claim to finish without SP-API', async () => {
  await withMemoryStore('selection-missing-margin-', async (store, dir) => {
    const gap = investigation(store, dir, 'missing-return');
    delete gap.sp_api_calibration_inputs;
    gap.raw_receipt_files = gap.raw_receipt_files.filter(name =>
      !name.startsWith('category-demand-') && !['catalogItemRaw', 'feesEstimateRaw', 'restrictionsRaw'].some(key => name.endsWith('-' + key + '.json')));
    const next = investigation(store, dir, 'next-card');
    const investigations = queueInOrder(store, [gap, next]);
    const dispatches = [];
    const result = await runSelectionAgentLoop({
      ...fixtureBatch(store, dir, 'null-margin'),
      asOfDate: day,
      manifest: { investigations },
      providers: approvingProviders(dir, dispatches),
    });
    assert.equal(result.status, 'complete', JSON.stringify(result.checkpoint));
    assert.equal(result.selection_ledger.dispositions.pending_evidence, 1);
    assert.equal(result.selection_ledger.stock_delivered, 1);
    assert.deepEqual(dispatches, ['next-card']);
    assert.equal(store.reservoir.getActivePause(), null);
  });
});

test('Keepa coverage parks every fully inspected niche without a price band and releases the next card', async () => {
  await withMemoryStore('selection-unsteady-niche-', async (store, dir) => {
    const low = investigation(store, dir, 'low-volume', {
      items: [{ asin: 'B0SLOW0001', price: 49.99, monthlySales: 8, availableDate: '2023-01-01' }],
    });
    const unmatched = investigation(store, dir, 'no-matched-peers', {
      items: [{ asin: 'B0OTHER001', price: 49.99, monthlySales: 120 }], excluded: ['B0OTHER001'],
    });
    for (const entry of [low, unmatched]) {
      delete entry.sp_api_calibration_inputs;
      entry.quotes_1688 = [];
    }
    const missingKeepa = structuredClone(low);
    missingKeepa.raw_receipt_files = missingKeepa.raw_receipt_files.filter(name => !name.startsWith('keepa-'));
    const next = investigation(store, dir, 'next-steady-card');
    const investigations = queueInOrder(store, [low, unmatched, next]);
    const options = { ...fixtureBatch(store, dir, 'unsteady-niche'), asOfDate: day };
    const paused = await runSelectionAgentLoop({
      ...options,
      manifest: { investigations: { ...investigations, 'low-volume': missingKeepa } },
    });
    assert.equal(paused.status, 'waiting_for_evidence');
    assert.equal(paused.checkpoint?.step_id, 'price_band');

    const dispatches = [];
    const result = await runSelectionAgentLoop({
      ...options,
      takeover: true,
      manifest: { investigations },
      providers: approvingProviders(dir, dispatches),
    });
    assert.equal(result.status, 'complete', JSON.stringify(result.checkpoint));
    assert.equal(result.selection_ledger.dispositions.pending_evidence, 2);
    assert.equal(result.selection_ledger.stock_delivered, 1);
    assert.deepEqual(dispatches, ['next-steady-card']);
  });
});

test('an eight-sale FBA peer without dated Keepa leaves the active price band eligible for finalist calibration', async () => {
  await withMemoryStore('keepa-low-peer-', async (store, dir) => {
    const id = 'partially-inspected';
    const low = 'B0SLOW0001';
    const entry = investigation(store, dir, id, {
      items: [{ asin: 'B0SYNPEER1', price: 49.99, monthlySales: 100 }, { asin: low, price: 40, monthlySales: 8 }],
    });
    storeLead(store, id);
    writeFileSync(join(dir, 'keepa-' + low + '.json'), JSON.stringify({ asin: low, series: { price: [40, 40] } }));
    const result = await runSelectionAgentLoop({
      ...fixtureBatch(store, dir, id),
      asOfDate: day,
      manifest: { investigations: { [id]: entry } },
    });
    assert.equal(result.checkpoint?.step_id, 'sp_api_finalist');
  });
});

test('a low first quote requests a second factory and a missing finalist calibration resumes on the same claim', async () => {
  await withTempDirAsync('selection-factories-', async dir => {
    const store = openSelectionStore(join(dir, 'selection.sqlite'));
    try {
      // The first margin is measurable before SP-API only with a real market package.
      const good = investigation(store, dir, 'two-factories', { items: [{
        asin: 'B0SYNPEER1', price: 40, monthlySales: 1500, title: 'Synthetic desktop organizer',
        pkgDimensions: '10 x 6 x 2 inches', pkgWeight: '1 pounds',
      }] });
      const initial = structuredClone(good);
      const raw = repriceObservedQuote(initial.quotes_1688[0], store.getCandidateForm('two-factories'), dir, {
        quote_id: 'high-cost', offer_id: 'expensive-offer', factory_id: 'expensive-factory', unit_price_cny: 158.4,
      });
      initial.quotes_1688 = [raw];
      const sc = initial.candidate.economics.scenarios[0];
      sc.quote_id = raw.quote_id;
      sc.cost_ledger.lines.find(line => line.id === 'procurement').amount_usd = 22;
      const claim = storeLead(store, 'two-factories');
      let requests = 0;
      const cal = good.sp_api_calibration_inputs;
      const uncalibrated = structuredClone(good);
      delete uncalibrated.sp_api_calibration_inputs;
      uncalibrated.raw_receipt_files = uncalibrated.raw_receipt_files.filter(name =>
        !['catalogItemRaw', 'feesEstimateRaw', 'restrictionsRaw'].some(key => name.endsWith('-' + key + '.json')));
      delete initial.sp_api_calibration_inputs;
      initial.raw_receipt_files = uncalibrated.raw_receipt_files;
      const options = {
        ...fixtureBatch(store, dir, 'factory'),
        asOfDate: day,
        manifest: { investigations: { 'two-factories': initial } },
        providers: {
          nextFactory: () => {
            requests++;
            return uncalibrated;
          },
        },
      };
      const paused = await runSelectionAgentLoop(options);
      assert.equal(requests, 1, JSON.stringify(paused));
      assert.equal(paused.checkpoint.wait_reason, 'wait_sp_api', JSON.stringify(paused));
      assert.equal(paused.checkpoint.reservoir_id, claim.reservoir_id);
      assert.equal(store.reservoir.getActivePause(), null);
      const resume = await runSelectionAgentLoop({
        ...options,
        manifest: { investigations: { 'two-factories': good } },
        resumeSurface: { surface_id: 'sp_api', form_id: 'two-factories', sp_api_calibration_inputs: cal },
        providers: approvingProviders(dir),
      });
      assert.equal(resume.status, 'complete', JSON.stringify(resume));
      assert.equal(resume.selection_ledger.inspected, 1);
      assert.equal(store.reservoir.getActivePause(), null);
    } finally {
      store.close();
    }
  });
});

test('a file-backed sole-factory search completes the cost decision without waiting for a second factory', async () => {
  await withTempDirAsync('selection-exhausted-', async dir => {
    for (const key of ['offer_rank_receipt_file', 'search_offer_rank_receipt_file']) {
      const store = openSelectionStore(':memory:');
      try {
        const id = 'sole-factory';
        const entry = investigation(store, dir, id);
        const quote = repriceObservedQuote(entry.quotes_1688[0], store.getCandidateForm(id), dir, {
          unit_price_cny: 158.4, offer_id: entry.quotes_1688[0].quote_id,
        });
        entry.quotes_1688 = [quote];
        entry.candidate.economics.scenarios[0].cost_ledger.lines.find(l => l.id === 'procurement').amount_usd = 22;
        const offer = { factory_id: quote.factory_id, canonical_factory_key: quote.factory_id,
          offer_id: quote.quote_id, rank_tier: 'priority_complete_kit_factory', complete_kit_likely: true };
        const { form_id, spec_version, spec_sha256 } = store.getCandidateForm(id);
        entry[key] = 'search.json';
        writeFileSync(join(dir, entry[key]), JSON.stringify({ result: {
          contract: 'SearchOfferRanker1688', valid: true, comparable_offers_exhausted: true,
          target_scope: { form_id, spec_version, spec_sha256 }, ranked_offers: [offer],
          search_pages: [{ page: 1, has_more: false, receipt_ref: 'last-page', offer_ids: [offer.offer_id] }],
        } }));
        storeLead(store, id);
        const result = await runSelectionAgentLoop({ store, profile: loadR59Profile(), specBaseDir: dir,
          asOfDate: day, batchId: key, reportDir: join(dir, key), limit: 1, maxWaves: 0,
          manifest: { investigations: { [id]: entry } } });
        assert.equal(result.status, 'max_waves', JSON.stringify(result));
        assert.equal(result.selection_ledger.dispositions.hard_excluded, 1);
      } finally { store.close(); }
    }
  });
});

test('a verified Astra envelope for the same specification cannot deliver an earlier evidence packet', async () => {
  await withTempDirAsync('selection-review-replay-', async dir => {
    const store = openSelectionStore(join(dir, 'selection.sqlite'));
    try {
      const entry = investigation(store, dir, 'repriced');
      storeLead(store, 'repriced');
      const form = store.getCandidateForm('repriced');
      const bundle = await reviewed(
        form,
        dir,
        entry.candidate.screening.reference_price_usd.target_variant_asin,
        'included',
      );
      entry.evidence_review_packet = structuredClone(bundle.packet);
      entry.evidence_review_packet.evidence[0].summary = 'Newly observed factory quote';
      const run = () => runSelectionAgentLoop({
        ...fixtureBatch(store, dir, 'repricing'),
        asOfDate: day,
        manifest: { investigations: { repriced: entry }, reviews: { repriced: bundle } },
        providers: { step5: ({ form }) => deepReceipts(form) },
      });
      const result = await run();
      assert.equal(result.status, 'waiting_for_evidence');
      assert.equal(result.checkpoint.step_id, 'Gate4');
      const olderPeer = await reviewed(form, dir, 'B0OLDPEER1', 'included');
      Object.assign(bundle, olderPeer);
      entry.evidence_review_packet = olderPeer.packet;
      const stalePeer = await run();
      assert.equal(stalePeer.status, 'waiting_for_evidence');
      assert.equal(stalePeer.checkpoint.step_id, 'Gate4');
      assert.match(stalePeer.checkpoint.reason, /B0SYNPEER1/);
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM candidate_presentations').get().n, 0);
    } finally {
      store.close();
    }
  });
});

test('a supported crossing completes Step 5 and Gate 4 automatically and delivers once', async () => {
  await withTempDirAsync('selection-crossing-', async dir => {
    const store = openSelectionStore(join(dir, 'selection.sqlite'));
    try {
      const id = 'crossing';
      const entry = investigation(store, dir, id);
      const costly = repriceObservedQuote(entry.quotes_1688[0], store.getCandidateForm(id), dir, {
        quote_id: 'finishing-option',
        offer_id: 'finishing-offer',
        factory_id: 'finish-factory',
        spec_variant_key: 'choice-of-finish',
        unit_price_cny: 158.4,
      });
      const option = structuredClone(entry.candidate.economics.scenarios[0]);
      option.id = 'alternate-finish';
      option.cost_ledger.id = option.id;
      option.quote_id = costly.quote_id;
      option.cost_ledger.lines.find(line => line.id === 'procurement').amount_usd = 22;
      entry.quotes_1688.push(costly);
      entry.candidate.economics.scenarios.push(option);
      storeLead(store, id);
      const calls = [];
      const options = {
        ...fixtureBatch(store, dir, id),
        asOfDate: day,
        maxWaves: 0,
        manifest: { investigations: { [id]: entry } },
        providers: {
          step5({ form }) { calls.push('Step5'); return deepReceipts(form); },
          review({ form, candidate }) {
            calls.push('Gate4');
            return reviewed(form, dir, candidate.screening.reference_price_usd.target_variant_asin, 'included', { candidate });
          },
        },
      };
      const result = await runSelectionAgentLoop(options);
      await assertStableDelivery(options, result, [id]);
      assert.deepEqual(calls, ['Step5', 'Gate4'], JSON.stringify(result.checkpoint));
      assert.equal(result.status, 'complete');
      assert.equal(result.selection_ledger.delivered, 1);
      const rendered = readFileSync(join(dir, 'report', 'index.html'), 'utf8');
      assert.doesNotMatch(rendered, /毛利跨 30% 待核|暂未跑差评/);
      assert.match(rendered, /部分.*达标/);
      const scored = JSON.parse(readFileSync(join(dir, 'report', 'result.json')));
      assert.deepEqual(scored.qualifying_order, [id]);
      assert.equal(scored.candidates[0].diagnostics.economics.crossing_margin_floor, true);
      assert.equal(store.getEvaluationsForForm(id).length, 1);
    } finally {
      store.close();
    }
  });
});

test('two low-margin complete factories enter packaging redesign when a 7.62 mm trim crosses the fee boundary', async () => {
  await withTempDirAsync('selection-packaging-', async dir => {
    const store = openSelectionStore(join(dir, 'selection.sqlite'));
    try {
      const id = 'packaging-rescue';
      const entry = investigation(store, dir, id);
      const pkg = { length_in: 16.5, width_in: 12, height_in: 8.3, unit_weight_lb: 4.2 };
      const price = entry.candidate.screening.reference_price_usd;
      price.value = 49.99;
      entry.candidate.economics.scenarios[0].cost_ledger.pkg = pkg;
      const form = store.getCandidateForm(id);
      Object.assign(
        entry,
        selectionEvidenceFixture({ dir, form, candidate: entry.candidate, asOfDate: day, returnRatio: 0.04,
          items: [
            { asin: price.target_variant_asin, price: 49.99, monthlySales: 1500 },
            { asin: 'B0SYNPEER2', price: 39.99, monthlySales: 700 },
          ],
        }),
      );
      const first = entry.quotes_1688[0];
      entry.quotes_1688 = [50, 52].map((unitPrice, index) => repriceObservedQuote(first, form, dir, {
        quote_id: 'kit-' + index,
        offer_id: 'offer-kit-' + index,
        factory_id: 'independent-' + index,
        keep_parallel_spec: true,
        unit_price_cny: unitPrice,
        pkg,
      }));
      entry.selected_quote_id = 'kit-0';
      entry.scenario_builders = entry.quotes_1688.map(quote => ({
        id: quote.quote_id,
        quote_id: quote.quote_id,
        target_variant_asin: price.target_variant_asin,
        fee_category: 'Home and Kitchen',
      }));
      storeLead(store, id);
      const reportDir = join(dir, 'report');
      const run = await runSelectionAgentLoop({
        store,
        profile: loadR59Profile(),
        reportDir,
        specBaseDir: dir,
        asOfDate: day,
        batchId: id,
        limit: 1,
        maxWaves: 0,
        manifest: { investigations: { [id]: entry } },
        providers: { step5: assert.fail, review: assert.fail },
      });
      assert.equal(run.status, 'max_waves', JSON.stringify(run));
      assert.equal(store.getQuotesForForm(id).filter(quote => quote.quote_status === 'verified').length, 2);
      const result = JSON.parse(readFileSync(join(reportDir, 'result.json')));
      const card = result.candidates[0];
      const original =
        card.diagnostics?.economics?.margin_range ?? card.operating_periods?.[0].diagnostics.economics.margin_range;
      const marginReasons = card.diagnostics?.economics?.scenarios.map(row => row.margin?.reason);
      assert.ok(original, JSON.stringify(marginReasons));
      assert.ok(original[0] > 0 && original[1] < 0.3, JSON.stringify(original));
      assert.equal(run.selection_ledger.delivered, 0);
      assert.deepEqual(result.qualifying_order, []);
      assert.equal(
        run.selection_ledger.dispositions.packaging_redesign_shortlist,
        1,
        JSON.stringify(run.selection_ledger),
      );
      assert.equal(run.selection_ledger.dispositions.hard_excluded, 0);
      assert.deepEqual(run.selection_ledger.scratched, []);
      assert.equal(card.effective_disposition, 'packaging_redesign_shortlist');
      const rescue = result.packaging_redesign_shortlist.find(item => item.form_id === id);
      assert.equal(rescue.overshoot_mm, 7.62);
      assert.ok(rescue.original_margin < 0.3 && rescue.redesigned_margin >= 0.3);
      assert.deepEqual(rescue.price_outcomes?.map(row => [row.price_usd, row.meets_floor]),
        [[39.99, false], [49.99, true]]);
      assert.ok(rescue.price_outcomes[0].redesigned_margin < 0.3);
      assert.ok(rescue.price_outcomes[1].redesigned_margin >= 0.3);
      const evaluations = store.getEvaluationsForForm(id);
      assert.ok(evaluations.length > 0);
      assert.ok(evaluations.every(row => JSON.parse(row.qualification_json).mode === 'packaging_redesign_shortlist'));
      assert.equal(store.getCalibrationTrackingForForm(id, 1).system_verdict, 'packaging_redesign_shortlist');
      const html = readFileSync(join(reportDir, 'index.html'), 'utf8');
      assert.match(html, /本轮划掉与暂缓（0）/);
      assert.match(html, /部分售价达标.*49\.99/);
      assert.equal(
        store.db.prepare('SELECT status FROM reservoir_items WHERE form_id=?').get(id).status,
        'parked_pending_pool',
      );
    } finally {
      store.close();
    }
  });
});

test('Gate-4 accepts the Astra receipt and rejects a CLI banner identifying a different effective model', async () => {
  await withTempDirAsync('selection-inherited-astra-', async dir => {
    function runWithBanner(store, { id, batchId, report, bannerModel }) {
      const entry = investigation(store, dir, id);
      storeLead(store, id);
      return runSelectionAgentLoop({
        ...fixtureBatch(store, dir, batchId, report),
        asOfDate: day,
        manifest: { investigations: { [id]: entry } },
        providers: {
          step5: ({ form }) => deepReceipts(form),
          review: ({ form, candidate }) =>
            reviewed(form, dir, 'peer-' + candidate.screening.reference_price_usd.target_variant_asin, 'included', {
              candidate, model: null,
              stderr: 'OpenAI Codex v0.172.0\n--------\nmodel: ' + bannerModel + '\nreasoning effort: max\n--------\n',
            }),
        },
      });
    }

    const store = openSelectionStore(join(dir, 'inherited.sqlite'));
    try {
      const badRun = await runWithBanner(store, {
        id: 'inherited-astra-kit', batchId: 'bad-model-batch', report: 'bad-report', bannerModel: 'gpt-5-mini',
      });
      assert.equal(badRun.status, 'waiting_for_evidence');
      assert.equal(badRun.checkpoint.step_id, 'Gate4');
    } finally {
      store.close();
    }

    const storeOk = openSelectionStore(join(dir, 'inherited-ok.sqlite'));
    try {
      const okRun = await runWithBanner(storeOk, {
        id: 'inherited-astra-ok', batchId: 'ok-model-batch', report: 'ok-report', bannerModel: 'gpt-6.3-astra',
      });
      assert.equal(okRun.status, 'complete', JSON.stringify(okRun));
    } finally {
      storeOk.close();
    }
  });
});

test('cross-day unshown Gate-4 cards require fresh price verification, resume --limit >= target requires --run, serve-report accepts --report-dir, and status leaves zero WAL side files on closed DBs', async () => {
  await withTempDirAsync('step1-guards-', async dir => {
    const dbFile = join(dir, 'clean.sqlite');
    const store = openSelectionStore(dbFile);
    try {
      const inv1 = await completedInvestigation(store, dir, 'card-d1-a');
      const inv2 = await completedInvestigation(store, dir, 'card-d1-b');
      storeLead(store, 'card-d1-a');
      const secondLead = storeLead(store, 'card-d1-b');
      const firstRun = await runSelectionAgentLoop({
        ...fixtureBatch(store, dir, 'day1-batch', 'rep-day1'),
        asOfDate: day,
        limit: 2,
        manifest: { investigations: { 'card-d1-a': inv1, 'card-d1-b': inv2 } },
        providers: {
          step5: ({ form }) => deepReceipts(form),
          review: ({ form, candidate }) =>
            reviewed(form, dir, 'peer-' + candidate.screening.reference_price_usd.target_variant_asin, 'included', { candidate }),
          investigate: () => { throw new Error('pause after first two'); },
        },
      });
      assert.equal(firstRun.status, 'complete');

      // Simulate an unshown ready_for_delivery card from day 1 (`2026-11-28`) being claimed on a later day (`2026-12-04`)
      store.db.prepare("DELETE FROM candidate_presentations WHERE form_id='card-d1-b'").run();
      store.db.prepare("UPDATE selection_run_cards SET next_action='ready_for_delivery', gate4_delivered=0 WHERE batch_id='day1-batch' AND reservoir_id=?")
        .run(secondLead.reservoir_id);
      store.db.prepare("UPDATE reservoir_items SET status='queued', claim_batch_id=NULL, claim_sequence=NULL WHERE reservoir_id=?")
        .run(secondLead.reservoir_id);

      const journalDay2 = new SelectionRunJournal(store, 'day2-batch', '2026-12-04', 1, join(dir, 'rep-day2'), {
        startedAt: '2026-12-04T01:00:00Z',
        completedAt: '2026-12-04T02:00:00Z',
      });
      journalDay2.acquire({ limit: 1, stop: false, takeover: false, context: { profile: loadR59Profile() } });
      const claimedOnDay2 = journalDay2.nextClaim(new Map());
      assert.equal(claimedOnDay2.reservoir_id, secondLead.reservoir_id);
      assert.equal(journalDay2.useUnpresentedApproval(claimedOnDay2), false, 'Cross-day unshown card must NOT skip live price re-verification');

      // Pause a batch at target=2 and verify `resume --limit 2` WITHOUT `--run` refuses to launch live execution
      const pausedStorePath = join(dir, 'paused.sqlite');
      const pStore = openSelectionStore(pausedStorePath);
      try {
        storeLead(pStore, 'paused-lead');
        const pausedRes = await runSelectionAgentLoop({
          store: pStore,
          profile: loadR59Profile(),
          batchId: 'paused-b1',
          reportDir: join(dir, 'rep-paused'),
          asOfDate: day,
          limit: 2,
          specBaseDir: dir,
          manifest: {},
          providers: { investigate: () => { throw new Error('network pause'); } },
        });
        assert.equal(pausedRes.status, 'waiting_for_evidence');
      } finally {
        pStore.close();
      }

      const badResume = await runCliMem(['resume', '--db', pausedStorePath, '--batch-id', 'paused-b1', '--limit', '2']);
      assert.notEqual(badResume.code, 0);
      assert.match(badResume.stderr, /--run/);

      // `serve-report --report-dir` alias works identically to `--dir`
      const serveAlias = await runCliMem(['serve-report', '--report-dir', join(dir, 'rep-day1'), '--check']);
      assert.equal(serveAlias.code, 0, serveAlias.stderr);
    } finally {
      store.close();
    }

    // `status` on a cleanly closed SQLite DB leaves zero `-wal` / `-shm` companion files
    assert.equal(existsSync(dbFile + '-wal'), false);
    assert.equal(existsSync(dbFile + '-shm'), false);
    const statusRes = await runCliMem(['status', '--db', dbFile]);
    assert.equal(statusRes.code, 0, statusRes.stderr);
    assert.equal(existsSync(dbFile + '-wal'), false, 'status on closed DB must not create -wal side file');
    assert.equal(existsSync(dbFile + '-shm'), false, 'status on closed DB must not create -shm side file');
  });
});

test('Beijing daytime (UTC 01:30 -> US site previous day) defaults asOfDate cleanly, cross-day unpresented approval delivers newest valid review, and --gate4 needs no OpenAI key', async () => {
  await withTempDirAsync('beijing-daytime-loop-', async dir => {
    const dbPath = join(dir, 'beijing.sqlite');
    // 2026-11-29T01:30:00Z is 09:30 Beijing time, which is still 2026-11-28 on Amazon US Pacific time!
    const store = openSelectionStore(dbPath, { now: () => new Date('2026-11-29T01:30:00Z') });
    try {
      const id = 'beijing-card';
      const inv = await completedInvestigation(store, dir, id);
      storeLead(store, id);
      // Omit asOfDate so runSelectionAgentLoop defaults to toUsSiteCalendarDate(store._now()) === '2026-11-28'
      const res = await runSelectionAgentLoop({
        ...fixtureBatch(store, dir, 'beijing-batch-1', 'rep-1'),
        manifest: { investigations: { [id]: inv } },
      });
      assert.equal(res.status, 'complete', JSON.stringify(res.checkpoint));
      assert.equal(
        store.db.prepare('SELECT as_of_date FROM selection_runs WHERE batch_id=?').get('beijing-batch-1').as_of_date,
        '2026-11-28',
      );

      // Shadowed unpresented approval on the same US-site day: older stale row FIRST + newer valid row SECOND
      const carryId = 'carry-card';
      const carryInv = await completedInvestigation(store, dir, carryId);
      const carryLead = storeLead(store, carryId);
      const originalFx = { cny_per_usd: 7.2, source: 'central_parity', observed_at: '2026-11-29T01:00:00Z' };
      const currentFx = { cny_per_usd: 7.2, source: 'settlement', observed_at: '2026-11-29T01:30:00Z' };
      const sourceRun = await runSelectionAgentLoop({
        ...fixtureBatch(store, dir, 'source-b2', 'rep-source'),
        manifest: { fx_snapshot: originalFx, investigations: { [carryId]: carryInv } },
      });
      assert.equal(sourceRun.status, 'complete');
      const realCardRow = store.db.prepare("SELECT * FROM selection_run_cards WHERE batch_id='source-b2' AND reservoir_id=?")
        .get(carryLead.reservoir_id);
      const staleDecision = JSON.parse(realCardRow.decision_json);
      staleDecision.candidate.spec_sha256 = '0'.repeat(64);
      store.db.prepare(`INSERT INTO selection_runs(batch_id,as_of_date,target,status,report_dir,context_json,updated_at)
        VALUES('old-b1','2026-11-28',1,'completed','unused-rep-1',?,'2026-11-29T01:00:00Z')`)
        .run(JSON.stringify({ profile: loadR59Profile() }));
      store.db.prepare("DELETE FROM selection_run_cards WHERE batch_id='source-b2' AND reservoir_id=?").run(carryLead.reservoir_id);
      // Insert older stale row FIRST (lower rowid & older updated_at) and newer valid row SECOND
      store.db.prepare(`INSERT INTO selection_run_cards(batch_id,reservoir_id,next_action,source_dir,
        sourcing_passed,step5_prequalified,gate4_delivered,disposition,entry_json,decision_json,updated_at)
        VALUES('old-b1',?,'ready_for_delivery',?,1,1,0,?,?,?,'2026-11-29T01:00:00Z'),
              ('source-b2',?,'ready_for_delivery',?,1,1,0,?,?,?,'2026-11-29T01:30:00Z')`).run(
        carryLead.reservoir_id, realCardRow.source_dir,
        realCardRow.disposition, realCardRow.entry_json, JSON.stringify(staleDecision),
        carryLead.reservoir_id, realCardRow.source_dir,
        realCardRow.disposition, realCardRow.entry_json, realCardRow.decision_json,
      );
      store.db.prepare('DELETE FROM candidate_presentations WHERE form_id=?').run(carryId);
      store.db.prepare("UPDATE reservoir_items SET status='queued', claim_batch_id=NULL, claim_sequence=NULL WHERE reservoir_id=?")
        .run(carryLead.reservoir_id);

      const sameDayJournal = new SelectionRunJournal(store, 'same-day-carry', '2026-11-28', 1, join(dir, 'rep-carry'));
      sameDayJournal.acquire({ limit: 1, stop: false, takeover: false, context: { profile: loadR59Profile(), fxSnapshot: currentFx } });
      const claimedSameDay = sameDayJournal.nextClaim(new Map());
      assert.equal(claimedSameDay.reservoir_id, carryLead.reservoir_id);
      assert.equal(
        sameDayJournal.useUnpresentedApproval(claimedSameDay),
        true,
        'Newer valid same-US-day ready_for_delivery approval must not be shadowed by an older stale row',
      );
      const carried = sameDayJournal.sealedCards()[0].candidate;
      const original = JSON.parse(realCardRow.decision_json).candidate;
      assert.deepEqual(original.fx_snapshot, originalFx);
      assert.deepEqual(carried.fx_snapshot, currentFx);
      assert.equal(carried.evidence_review.economics_sha256, original.evidence_review.economics_sha256);
    } finally {
      store.close();
    }

    // `--gate4` local subscription flag runs without requiring `--enable` or `--credential-file`
    const cliGate4Only = await runCliMem([
      'selection-agent-loop', '--db', dbPath, '--batch-id', 'gate4-only-check', '--report-dir', join(dir, 'rep-g4'),
      '--as-of', '2026-11-28', '--limit', '1', '--max-waves', '0', '--gate4',
    ], {
      verifyCodexReady: async () => ({ ready: true, model: 'gpt-6.3-astra' }),
    });
    assert.doesNotMatch(cliGate4Only.stderr, /--credential-file|--budget-db/i);
  });
});

test('Astra #15: UTC-started batch in US Pacific evening resolves observationDay and cardAsOfDate to the US-site day instead of advancing to UTC tomorrow', async () => {
  const { selectionObservationWindow } = await import('../src/observations.mjs');
  const win = selectionObservationWindow({
    startedAt: '2026-12-05T03:00:00Z',
    now: '2026-12-05T05:00:00Z',
    allowCrossDayAdvance: true,
  });
  assert.equal(win.observationDay('2026-12-05T04:00:00Z'), '2026-12-04');
  assert.equal(win.containsObservation('2026-12-05T04:00:00Z', '2026-12-04'), true);
  assert.equal(
    win.cardAsOfDate(
      {
        observed_at: '2026-12-05T04:00:00Z',
        card_as_of_date: '2026-12-04',
        quotes_1688: [{ observed_at: '2026-12-05T04:00:00Z' }],
      },
      '2026-12-04',
    ),
    '2026-12-04',
  );
});

test('resuming a paused batch with an explicit handoff specBaseDir resolves trial-relative receipts while preserving stored specBaseDir when omitted', async () => {
  await withTempDirAsync('subdir-resume-', async rootDir => {
    const trialDir = join(rootDir, 'trial-subdir');
    mkdirSync(trialDir, { recursive: true });
    const dbPath = join(rootDir, 'resume-subdir.sqlite');
    const store = openSelectionStore(dbPath, { now: () => new Date('2026-11-29T01:30:00Z') });
    try {
      const id = 'subdir-card';
      const inv = await completedInvestigation(store, trialDir, id);
      storeLead(store, id);
      // First run starts from rootDir without trial handoff and pauses waiting for receipts
      const paused = await runSelectionAgentLoop({
        ...fixtureBatch(store, trialDir, 'subdir-resume-batch'),
        specBaseDir: rootDir,
      });
      assert.equal(paused.status, 'waiting_for_evidence');

      // Reopen the claimed card via explicit --input / specBaseDir pointing to trialDir
      store.db.prepare("UPDATE reservoir_items SET status='queued', claim_batch_id=NULL, claim_sequence=NULL WHERE reservoir_id=?")
        .run(paused.checkpoint.reservoir_id);
      store.db.prepare("DELETE FROM selection_run_cards WHERE batch_id='subdir-resume-batch'").run();
      const resumed = await runSelectionAgentLoop({
        ...fixtureBatch(store, trialDir, 'subdir-resume-batch'),
        manifest: { investigations: { [id]: inv } },
      });
      assert.equal(resumed.status, 'complete', JSON.stringify(resumed.checkpoint));
    } finally {
      store.close();
    }
  });
});

function investigationForSynthesis(store, dir, id) {
  const entry = investigation(store, dir, id);
  entry.raw_receipt_files = entry.raw_receipt_files.filter(file => !String(file).startsWith('rubric-'));
  const diagnosis = structuredClone(recorded.return_cause_saddened_to_return.task_input);
  entry.return_cause_diagnosis_input = diagnosis;
  entry.review_judge_input = {
    target_variant_sku: diagnosis.target_variant_sku,
    reviews: [{
      review_id: 'synthetic-review', text: 'The latch wiggles',
      variant_sku: diagnosis.target_variant_sku, sku_verified: true, stars: 2,
    }],
  };
  return entry;
}
test('Step 5 rubric dispatch grounds supported_opportunity and purchase_entry_match with rubric_anchors and evidence_manifest, degrades empty-ref non-differentiation rubrics without aborting the batch, and clarifies v2 rights registry availability', async () => {
  const { buildRightsPreScreenRequest, parseReviewJudgeResult, WORKFLOW_RESPONSES_TASKS } = await import('../src/openai/workflow-tasks.mjs');
  const { archivedPatentVisualCompareV1Request, buildPatentVisualCompareRequest } = await import('../src/openai/patent-visual-compare.mjs');

  // 1) Rights v2 and PatentVisualCompare v2 clarify real-model completion/view_gaps boundaries without touching archived v1 wire bytes
  const rightsSample = {
    form_id: 'form-rights-v2-check',
    label: 'Stainless Meat Tenderizer Attachment',
    buyer_task: 'Tenderize meat cuts on a stand mixer hub',
  };
  const v2RightsReq = buildRightsPreScreenRequest(rightsSample);
  assert.match(v2RightsReq.input[0].content[0].text, /prescreen_completed=true.*registry_unavailable=false/i);
  const v1RightsReq = WORKFLOW_RESPONSES_TASKS['rights-prescreen'].archivedRequests[0](rightsSample);
  assert.doesNotMatch(v1RightsReq.input[0].content[0].text, /prescreen_completed=true.*registry_unavailable=false/i);

  const patSample = {
    form_id: 'form-pat-v2-check',
    product_label: 'Walnut Tamping Station',
    target_spec: 'Flat multi-slot walnut block',
    patent_id: 'USD1052971S1',
    patent_legal_status: 'active',
    patent_drawing_images: [makePeerPngDataUri(1)],
    factory_1688_images: [makePeerPngDataUri(2)],
  };
  const v2PatReq = buildPatentVisualCompareRequest(patSample);
  assert.match(v2PatReq.input[0].content[0].text, /distinct_appearance_low_risk.*切勿.*factory_1688_views/);
  const v1PatReq = archivedPatentVisualCompareV1Request(patSample);
  assert.doesNotMatch(v1PatReq.input[0].content[0].text, /distinct_appearance_low_risk.*切勿.*factory_1688_views/);

  // 2) Real-model empty evidence_refs on purchase_entry_match degrades single item to unknown instead of throwing TypeError
  const degraded = parseReviewJudgeResult({
    schema_version: 1,
    contract: 'PainPointAndRubricJudge',
    item_id: 'purchase_entry_match',
    status: 'supported',
    support_level: 'moderate',
    route: null,
    evidence_refs: [],
    counter_evidence: ['Contents of supplied hashes were not inline.'],
    review_citations: [],
    reason: 'Specification matches main purchase entries.',
  }, {
    item_id: 'purchase_entry_match',
    candidate_spec: { buyer_task: 'Tamp 58mm espresso' },
    evidence_refs: ['a'.repeat(64)],
    reviews: [],
  });
  assert.equal(degraded.status, 'unknown');
  assert.equal(degraded.support_level, 'unknown');
  assert.deepEqual(degraded.evidence_refs, []);

  // 3) Step 5 workflowTask receives rubric_anchors + evidence_manifest + Keepa/sourcing context, and an unknown empty-ref rubric routes cleanly to pending_evidence without pausing the loop
  await withTempDirAsync('step5-rubric-grounding-', async dir => {
    const store = openSelectionStore(join(dir, 'rubric.sqlite'));
    try {
      const inv = investigationForSynthesis(store, dir, 'grounding-card');
      writeFileSync(join(dir, 'catdemand-grounding.json'), JSON.stringify({
        nodePath: '100000:111111',
        lastUpdatedTime: '2026-11-28',
        goodsTrendItems: [
          { date: '2026-09-01', glanceViews: 120000, unitSold: 9500 },
          { date: '2026-10-01', glanceViews: 125000, unitSold: 9800 },
          { date: '2026-11-01', glanceViews: 130000, unitSold: 10200 },
        ],
        searchPerformanceItems: [
          { date: '2026-09-01', searchVolume: 180000, clickCount: 22000 },
          { date: '2026-10-01', searchVolume: 185000, clickCount: 23000 },
          { date: '2026-11-01', searchVolume: 190000, clickCount: 24000 },
        ],
      }));
      inv.raw_receipt_files.push('catdemand-grounding.json');
      storeLead(store, 'grounding-card');
      const dispatched = [];
      let synthesis;
      const res = await runSelectionAgentLoop({
        ...fixtureBatch(store, dir, 'rubric-grounding-batch'),
        asOfDate: day,
        maxWaves: 0,
        manifest: { investigations: { 'grounding-card': inv } },
        providers: {
          workflowTask: async ({ task, input, form }) => {
            dispatched.push(task);
            if (task === 'card-qualitative-synthesis') {
              synthesis = input;
              return taskLine(task, input, synthesisOutput(input, { purchase: false }));
            }
            if (task === 'rights-prescreen') return taskLine(task, input, deepReceipts(form)[task].receipt.result);
            throw new Error('Unexpected task ' + task);
          },
        },
      });

      assert.deepEqual(dispatched.sort(), ['card-qualitative-synthesis', 'rights-prescreen'], JSON.stringify(res.checkpoint));
      assert.equal(synthesis.rubric_anchors.supported_opportunity.tiers.length, 4);
      assert.equal(synthesis.rubric_anchors.purchase_entry_match.tiers.length, 4);
      assert.ok(synthesis.market_evidence.evidence_manifest.length);
      assert.ok(synthesis.market_evidence.keepa_multi_month_peer_history);
      assert.equal(synthesis.market_evidence.category_demand_multi_month_history.goods_trend_monthly.length, 3);
      assert.equal(synthesis.reviews.find(row => row.review_id === 'synthetic-review').sku_verified, true);
      assert.equal(synthesis.target_spec.verified_1688_sourcing.complete_set_verified, true);
      assert.ok(synthesis.quotes_1688[0].goods_cny_total > 0);
      assert.equal(synthesis.quotes_1688[0].package, null, 'The supplier package is excluded from the costing inputs.');
      assert.equal(res.status, 'max_waves', `expected clean non-paused run when empty-ref unknown rubric routes to pending_evidence, got ${JSON.stringify(res)}`);
      assert.equal(res.selection_ledger.dispositions.pending_evidence, 1);
    } finally {
      store.close();
    }
  });
});

test('an unverified sibling review defers to samples, a false SKU claim cannot', async () => {
  const { resolveStage1QualitativeJudgments } = await import('../src/raw-ingest.mjs');
  const target = 'Size: 12-3/5" Hole Center（320mm）';
  const sibling = 'Size: 5" Hole Center（128mm）';
  for (const [targetSku, variant_sku] of [
    [target, sibling],
    [target + ' | Style: 10 Pack | Color: Brushed Brass (B0DJX9X93V)',
      'Color: Champagne Bronze, ' + sibling + ', Number of Items: 10'],
  ]) {
    const judge = sku_verified => resolveStage1QualitativeJudgments({
      evidence: ['a'.repeat(64)],
      default_target_variant_asin: 'B0DJX9X93V',
      default_target_variant_sku: targetSku,
      review_judge: {
        contract: 'PainPointAndRubricJudge',
        item_id: 'feasible_light_differentiation',
        status: 'unknown',
        support_level: 'unknown',
        reason: sku_verified ? 'Claimed verified on wrong SKU.'
          : 'Reviews of 128mm sibling variant report screw-fit problems, none verified for 320mm target SKU.',
        review_citations: [{
          review_id: 'USR22YQBENPHFBFW', sku_verified, variant_sku,
          excerpt: 'The provided screw threads are loose',
        }],
      },
    }).judgments.feasible_light_differentiation;
    const deferred = judge(false);
    assert.equal(deferred.anchor, null);
    assert.equal(deferred.sample_check_required, true, variant_sku);
    assert.notEqual(judge(true).sample_check_required, true, variant_sku);
  }
});

test('patent view gaps reopen Step 5 with new factory images, market trends and SP-API evidence', async () => {
  await withTempDirAsync('step5-patent-recheck-', async dir => {
    const store = openSelectionStore(join(dir, 'recheck-pat.sqlite'));
    try {
      const id = 'recheck-pat-card';
      const inv = investigationForSynthesis(store, dir, id);
      inv.search_terms = ['GOLDENWARM square pull'];
      inv.quotes_1688[0].factory_1688_images = [makePeerPngDataUri(1)];

      const lead = storeLead(store, id);
      const design = {
        right_type: 'us_design_patent',
        identifier: 'USD1009575S1',
        jurisdiction: 'US',
        legal_status: 'active',
        applies_to_target_spec: true,
        url: 'https://patents.google.com/patent/USD1009575S1/en',
        title: 'Espresso tamping station',
      };
      const summary = 'Active US design patent requires figure comparison.';
      const clear = {
        status: 'no_public_hit_observed',
        prescreen_completed: true,
        registry_unavailable: false,
        citations: [],
      };
      const noConflict = { ...clear, legal_status: 'not_applicable', applies_to_target_spec: false };
      const activeDesignRights = {
        schema_version: 1,
        contract: 'RightsAndCompliancePreScreener',
        atomic_rights: [{ ...design, proven_conflict: false, summary }],
        specific_design_rights: {
          ...clear,
          status: 'needs_verification',
          legal_status: design.legal_status,
          applies_to_target_spec: true,
          citations: [design],
          summary,
        },
        utility_patent_conflicts: { ...noConflict, summary: 'No active utility conflict.' },
        trademark_conflicts: {
          status: 'needs_verification',
          prescreen_completed: false,
          registry_unavailable: true,
          legal_status: 'active',
          applies_to_target_spec: true,
          citations: [],
          summary: 'USPTO TSDR temporarily unavailable for search term GOLDENWARM.',
        },
        trade_duty_alerts: { ...clear, summary: 'No trade duty alert.' },
        applicable_public_requirements: { ...clear, frameworks_checked: ['CPSC'], summary: 'No blocking regulation.' },
        disclaimer: 'Public pre-screening only; not formal legal or FTO counsel.',
      };
      const drawing = makePeerPngDataUri(9);
      const fetchPatentDrawings = async () => ({
        canonical_id: design.identifier,
        patent_url: design.url,
        drawing_set_complete: true,
        legal_status_hint: design.legal_status,
        data_uris: [drawing],
        figure_sha256s: [sha256Hex(Buffer.from(drawing.split(',')[1], 'base64'))],
      });
      let patentCompareCalls = 0;
      function comparison(form, input, findings) {
        patentCompareCalls += 1;
        return taskLine('patent-visual-compare', input, {
          schema_version: 1,
          contract: 'DesignPatentVisualComparator',
          form_id: form.form_id,
          patent_id: design.identifier,
          applies_to_target_spec: true,
          solid_line_claimed_features_zh: '实线主张整体台阶轮廓与圆孔阵列。',
          visual_similarities_zh: [],
          disclaimer_zh: '仅供选品初筛参考，不构成正式法律不侵权意见（非 FTO）。',
          ...findings,
        });
      }

      const pass1 = await runSelectionAgentLoop({
        ...fixtureBatch(store, dir, 'recheck-pat-batch-1', 'report-1'),
        asOfDate: day,
        maxWaves: 0,
        manifest: { investigations: { [id]: inv } },
        providers: {
          fetchPatentDrawings,
          workflowTask: async ({ task, input, form }) => {
            if (task === 'rights-prescreen') return taskLine(task, input, activeDesignRights);
            if (task === 'patent-visual-compare') {
              return comparison(form, input, {
                verdict: 'insufficient_figures_needs_check',
                view_gaps: ['factory_1688_views'],
                visual_differences_zh: [],
                actionable_conclusion_zh: '需补充多角度工厂实拍图后再复核。',
              });
            }
            if (task === 'card-qualitative-synthesis') {
              return taskLine(task, input, synthesisOutput(input, { opportunity: false, purchase: false }));
            }
            throw new Error('Unexpected Pass-1 task ' + task);
          },
        },
      });
      assert.equal(pass1.status, 'waiting_for_evidence');
      assert.equal(pass1.checkpoint.wait_reason, 'wait_1688_gallery');
      const parked = store.db.prepare('SELECT next_action, entry_json, decision_json FROM selection_run_cards WHERE reservoir_id=?')
        .get(lead.reservoir_id);
      assert.equal(parked.next_action, 'factory_1688_views');
      assert.ok(parked.entry_json);
      assert.equal(parked.decision_json, null);
      assert.deepEqual(store.reservoir.resumeWaiting({ batchId: pass1.batch_id, dryRun: true }), [lead.reservoir_id]);

      // Pass 2: Supply factory_1688_images + cleaned search_terms + 24m monthlyList + keyword_trend + asin_sales_trend + SP-API catalog bullets + reverse-kw peer titles, and recheck!
      const inv2 = structuredClone(inv);
      inv2.search_terms = ['square bar cabinet pull 10 inch 256mm'];
      inv2.quotes_1688[0].factory_1688_images = [makePeerPngDataUri(2), makePeerPngDataUri(3)];
      const mainEntryTerm = inv2.selection_evidence.main_purchase_entry.receipt.result.main_entries[0];
      writeFileSync(join(dir, 'kwasin-reverse.json'), JSON.stringify({
        items: [{
          keyword: mainEntryTerm,
          searchVolume: 2999,
          purchases: 62,
          avgPrice: 53.99,
          products: 84,
          titleDensity: 18,
          matchedAsins: [{ asin: 'B0KWPEER99', rank: 4, trafficShare: 0.12 }],
        }],
      }));
      writeFileSync(join(dir, 'asinlist-kw.json'), JSON.stringify({
        items: [{
          asin: 'B0KWPEER99',
          title: '8-Inch Tri-Ply Titanium Frying Pan with Lid',
          price: 59.99,
          monthlySales: 310,
        }],
      }));
      writeFileSync(join(dir, 'catreport-24m.json'), JSON.stringify({
        categoryId: '100000:111111',
        dataRange: 'LAST_24_MONTHS',
        monthlyList: [
          { statMonth: '202609', totalSales: 14200, avgPrice: 44.5 },
          { statMonth: '202610', totalSales: 15100, avgPrice: 44.9 },
        ],
      }));
      writeFileSync(join(dir, 'kwtrend-main.json'), JSON.stringify({
        keyword: 'espresso tamping station',
        granularity: 'MONTH',
        series: {
          searchVolume: [{ date: '2026-09', value: 10870 }, { date: '2026-10', value: 11253 }],
          purchaseVolume: [{ date: '2026-09', value: 227 }, { date: '2026-10', value: 174 }],
        },
      }));
      writeFileSync(join(dir, 'asintrend-peer.json'), JSON.stringify({
        asin: 'B0SYNPEER1',
        series: {
          parentSales: [{ date: '2026-09', value: 180 }, { date: '2026-10', value: 210 }],
        },
      }));
      writeFileSync(join(dir, 'spapi-cat-bullets.json'), JSON.stringify({
        asin: 'B0SYNPEER1',
        summaries: [{ marketplaceId: 'ATVPDKIKX0DER', itemName: 'Tri-Ply Pure Titanium Uncoated Skillet with Glass Lid' }],
        attributes: {
          bullet_point: [
            { value: '3-layer pure titanium cooking interior with magnetic induction base' },
          ],
        },
      }));
      inv2.raw_receipt_files.push('catreport-24m.json', 'kwtrend-main.json', 'asintrend-peer.json', 'spapi-cat-bullets.json', 'kwasin-reverse.json', 'asinlist-kw.json');
      assert.deepEqual(store.reservoir.resumeWaiting({ waitReason: 'wait_1688_gallery' }), [lead.reservoir_id]);

      let refreshed = null;
      let pass2RightsCalls = 0;
      await runSelectionAgentLoop({
        ...fixtureBatch(store, dir, 'recheck-pat-batch-2', 'report-2'),
        asOfDate: day,
        maxWaves: 0,
        manifest: { investigations: { [id]: inv2 } },
        providers: {
          fetchPatentDrawings,
          workflowTask: async ({ task, input, form }) => {
            if (task === 'patent-visual-compare') {
              return comparison(form, input, {
                verdict: 'distinct_appearance_low_risk',
                view_gaps: [],
                visual_differences_zh: ['整体轮廓与孔位布局显著不同'],
                actionable_conclusion_zh: '外观显著不同，可继续推进打样。',
              });
            }
            if (task === 'review-judge') {
              refreshed = { ...refreshed, ...input.candidate_spec };
              return taskLine(task, input, { schema_version: 1, contract: 'PainPointAndRubricJudge', item_id: input.item_id,
                status: 'supported', support_level: 'strong', route: input.item_id === 'supported_opportunity' ? 'stable_demand' : null,
                reason: 'New source confirms this assessment.', evidence_refs: [input.evidence_refs[0]], counter_evidence: [], review_citations: [] });
            }
            if (task === 'rights-prescreen') {
              pass2RightsCalls += 1;
              return taskLine(task, input, {
                ...activeDesignRights,
                trademark_conflicts: {
                  ...noConflict,
                  summary: 'No trademark conflict on cleaned descriptive search terms.',
                },
              });
            }
            if (task === 'factory-inquiry-1688') return taskLine(task, input, deepReceipts(form)[task].receipt.result);
            throw new Error('Unexpected Pass-2 task ' + task);
          },
        },
      });
      assert.equal(patentCompareCalls, 2, 'rechecked card previously held on patent view_gaps must re-enter Step5 and re-run patent-visual-compare');
      assert.equal(pass2RightsCalls, 1, 'stale incomplete rights-prescreen must re-run when search_terms changed');
      assert.equal(refreshed?.category_report_24m_monthly?.months?.length, 2);
      assert.equal(refreshed?.keyword_monthly_trends?.length, 1);
      assert.equal(refreshed?.asin_monthly_sales_trends?.length, 1);
      assert.ok(refreshed?.sp_api_catalog_summary?.bullet_points?.length >= 1,
        'purchase_entry_match must receive SP-API catalog bullet_points');
      assert.equal(refreshed?.reverse_keyword_peer_traffic?.[0]?.avg_price_usd, 53.99);
      assert.equal(refreshed?.reverse_keyword_peer_traffic?.[0]?.matched_asins?.[0]?.title,
        '8-Inch Tri-Ply Titanium Frying Pan with Lid');
    } finally {
      store.close();
    }
  });
});

test('daily-batch --recheck on a previously sealed card with gate4_history replaces stale entry_json after nextClaim sets next_action to investigate', async () => {
  await withTempDirAsync('recheck-sealed-gate4-history-', async dir => {
    const dbPath = join(dir, 'recheck.sqlite');
    const store = openSelectionStore(dbPath);
    try {
      const id = 'recheck-gate4-card';
      const initialInv = investigation(store, dir, id);
      const savedForm = store.getCandidateForm(id);
      initialInv.quotes_1688 = [observedFactoryPrice(initialInv.quotes_1688[0], savedForm, dir, 'expensive-fac', 165)];
      const lead = storeLead(store, id);
      const profile = loadR59Profile();

      // Simulate a sealed card from an earlier pass that already recorded gate4_history on a stale expensive quote
      const staleEntryWithHistory = {
        ...initialInv,
        gate4_history: [
          {
            round: 1,
            envelope: {
              review_id: 'card-review-stale-round-1',
              review: { subjects: [] },
            },
          },
        ],
      };
      const journal = new SelectionRunJournal(store, 'recheck-b1', day, 1, join(dir, 'rep-recheck'));
      journal.acquire({ limit: 1, stop: false, takeover: false, context: { profile } });
      journal.progress(lead, 'sealed', { entry: staleEntryWithHistory, sourceDir: dir });
      store.db.prepare("UPDATE selection_runs SET worker_token=NULL, status='paused' WHERE batch_id='recheck-b1'").run();
      store.db.prepare("UPDATE reservoir_items SET status='parked_pending_pool' WHERE reservoir_id=?").run(lead.reservoir_id);
      store.close();

      // Owner queues `--recheck` via canonical CLI
      const recheckCli = await runCliMem(['daily-batch', '--db', dbPath, '--recheck', lead.reservoir_id]);
      assert.equal(recheckCli.code, 0, recheckCli.stderr);

      // Re-open store and supply a cheaper replacement quote (¥45) in manifest.investigations
      const resumedStore = openSelectionStore(dbPath);
      try {
        const replacementInv = investigation(resumedStore, dir, id);
        replacementInv.quotes_1688 = [
          observedFactoryPrice(replacementInv.quotes_1688[0], resumedStore.getCandidateForm(id), dir, 'cheaper-fac', 45),
        ];
        replacementInv.step5_receipts = deepReceipts(resumedStore.getCandidateForm(id));
        const result = await runSelectionAgentLoop({
          ...fixtureBatch(resumedStore, dir, 'recheck-b1', 'rep-recheck'),
          profile,
          asOfDate: day,
          manifest: { investigations: { [lead.reservoir_id]: replacementInv } },
          providers: approvingProviders(dir),
        });
        assert.equal(result.status, 'complete', JSON.stringify(result.checkpoint));
        assert.equal(result.selection_ledger?.stock_delivered, 1);
        const finalRow = resumedStore.db
          .prepare('SELECT entry_json, gate4_delivered FROM selection_run_cards WHERE batch_id=? AND reservoir_id=?')
          .get('recheck-b1', lead.reservoir_id);
        assert.equal(finalRow.gate4_delivered, 1);
        const persistedQuotes = JSON.parse(finalRow.entry_json).quotes_1688 ?? [];
        assert.equal(persistedQuotes[0]?.unit_price_cny, 45, 'recheck must load replacement handoff entry rather than stale sealed entry_json');
      } finally {
        resumedStore.close();
      }
    } finally {
      if (store.db.isOpen) store.close();
    }
  });
});
