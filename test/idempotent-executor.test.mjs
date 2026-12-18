import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openSelectionStore } from '../src/store.mjs';
import { withSelectionWorkflowHooks } from '../src/cli/selection-run.mjs';
import { createSelectionExecutors } from '../src/selection-review.mjs';
import { SelectionRunJournal } from '../src/selection-loop-journal.mjs';
import { runOptionalTerraWorkflowTask } from '../src/pipeline.mjs';
import { readSelectionWorkflowLine } from '../src/selection-evidence.mjs';
import { cosineSimilarity, embedText, EMBEDDING_MODEL, semanticText, storedVector } from '../src/openai/embeddings.mjs';
import { canonicalJson, sha256Hex } from '../src/utils/objects.mjs';
import {
  OpenAiClient, buildBatchJsonl, buildWorkflowTaskRequest, executeIdempotentTask, openOpenAiBudgetLedger,
  reserveExternalLookup, workflowLogicalRequestId,
} from '../src/openai/index.mjs';
import { configureTestBudget, makeActivatedTestBudgetDb, makeBatchOutputLine, runCliMem, withTempDirAsync } from './helpers/test-fixtures.mjs';

const entry = { form_id: 'synthetic-bracket', spec_version: 1, source_channel: 'reddit',
  reverse_receipts: [{ provider: 'sif', receipt_ref: 'synthetic:lookup', terms: [{ query: 'desk bracket' }] }] };
const selection = { contract: 'MainPurchaseEntrySelector', entry_scope: 'direct',
  main_entries: ['desk bracket'], long_tail_opportunistic_terms: [], excluded_brand_terms: [],
  market_search_terms: ['desk bracket'], selection_reason: 'Competitor traffic.' };

function completed(id) {
  return Response.json({ id, status: 'completed', model: 'gpt-6.1-terra', usage: { input_tokens: 10, output_tokens: 8 },
    output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(selection) }] }] });
}

test('embedding receipts meter real input usage, replay offline and retain ambiguous charges', async () => {
  await withTempDirAsync(async dir => {
    const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
    const ledger = openOpenAiBudgetLedger(dbPath, ledgerOpts);
    let posts = 0;
    try {
      const client = new OpenAiClient({ ledger, credentialFile: credPath, testMode: true, fetchImpl: async (url, init) => {
        posts++;
        assert.equal(new URL(url).pathname, '/v1/embeddings');
        const body = JSON.parse(init.body);
        assert.equal(body.model, EMBEDDING_MODEL);
        return Response.json({ model: body.model, data: [{ index: 0, embedding: [0.6, 0.8] }],
          ...(body.input === 'desk tray' && { usage: { prompt_tokens: 55, total_tokens: 55 } }) });
      } });
      const options = { client, dimensions: 2 };
      assert.equal(await embedText('desk tray', options), null);
      assert.equal(await embedText('desk tray', { ...options, enabled: true, policy: { cacheOnly: true } }), null);
      const vector = await embedText('desk tray', { ...options, enabled: true });
      assert.ok(vector instanceof Float32Array);
      assert.equal(cosineSimilarity(vector, storedVector(Buffer.from(vector.buffer))), 1);
      assert.deepEqual(await embedText('desk tray', options), vector);
      assert.equal(ledger.db.prepare("SELECT usage_cost_micros FROM openai_request_ledger WHERE endpoint='/v1/embeddings'").get().usage_cost_micros, 2);
      assert.equal(posts, 1);
      await assert.rejects(embedText('unknown charge', { ...options, enabled: true }));
      assert.equal(await embedText('unknown charge', { ...options, enabled: true }), null);
      assert.equal(posts, 2);
      assert.equal(ledger.db.prepare("SELECT status FROM openai_request_ledger WHERE status='pending_recovery'").get().status, 'pending_recovery');
      assert.equal(cosineSimilarity(vector, new Float32Array(1)), null);
    } finally { ledger.close(); }
  });
});

test('embedding social excerpts strips contacts before transport and reuses the sanitized input', async () => {
  await withTempDirAsync(async dir => {
    const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
    const ledger = openOpenAiBudgetLedger(dbPath, ledgerOpts);
    const requests = [];
    const title = 'B0SYN12345 steel tray, 32 × 14 cm';
    const excerpt = 'Reddit: (202) 555-0147, 138-1234-5678 or writer@example.com';
    const clean = title + '\nReddit: [REDACTED_PHONE], [REDACTED_PHONE] or [REDACTED_EMAIL]';
    try {
      const client = new OpenAiClient({ ledger, credentialFile: credPath, testMode: true, fetchImpl: async (url, init) => {
        requests.push([new URL(url).pathname, JSON.parse(init.body).input]);
        return Response.json({ model: EMBEDDING_MODEL, data: [{ index: 0, embedding: [1, 0] }], usage: { prompt_tokens: 10, total_tokens: 10 } });
      } });
      const options = { client, dimensions: 2 };
      const vector = await embedText(title + '\n' + excerpt, { ...options, enabled: true });
      const lead = semanticText({ title, metadata: { text: excerpt } });
      assert.equal(lead, clean);
      assert.deepEqual(await embedText(lead, options), vector);
      assert.deepEqual(requests, [['/v1/embeddings', clean]]);
    } finally { ledger.close(); }
  });
});

function taskCli(dir, fetchImpl) {
  const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
  const input = join(dir, 'task.json');
  const output = join(dir, 'result.json');
  return async (data, flags = []) => {
    writeFileSync(input, JSON.stringify(data));
    const run = await runCliMem(['openai-task', '--task', 'main-purchase-entry', '--db', dbPath,
      ...(flags.includes('--offline') ? [] : ['--credential-file', credPath]), '--input', input, '--output', output, ...flags], {
      testLedgerOptions: ledgerOpts, openAiClientOptions: { testMode: true, fetchImpl, pollIntervalMs: 0 },
    });
    assert.equal(run.stderr, '');
    return { ...JSON.parse(readFileSync(output, 'utf8')), code: run.code };
  };
}

test('optional Terra and CLI share one paid receipt and only v1 can claim the unversioned legacy id', async () => {
  await withTempDirAsync(async dir => {
    const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
    const ledger = openOpenAiBudgetLedger(dbPath, ledgerOpts);
    const calls = [];
    const fetchImpl = (_url, init) => {
      calls.push(init.method);
      return completed('resp_syn_optional_' + calls.length);
    };
    try {
      const client = new OpenAiClient({ ledger, credentialFile: credPath, testMode: true, fetchImpl });
      const task = 'main-purchase-entry';
      const request = buildWorkflowTaskRequest(task, entry);
      const { service_tier, ...oldWire } = request;
      assert.equal(service_tier, 'default');
      const legacy = 'cli-task-' + sha256Hex(canonicalJson(['openai-default', task, oldWire, false, false]));
      const old = await client.createResponse(request, { logicalRequestId: legacy });
      const run = input => runOptionalTerraWorkflowTask(task, input, { enabled: true, client });
      assert.equal((await run(entry)).attempt_id, old.attempt_id);
      const revision = { ...entry, spec_version: 2, spec_sha256: 'a'.repeat(64) };
      const current = await run(revision);
      assert.notEqual(current.attempt_id, old.attempt_id);
      const offline = { client, policy: { cacheOnly: true }, responseExecutor: () => assert.fail('Offline transport') };
      const replay = await runOptionalTerraWorkflowTask(task, revision, offline);
      assert.equal(replay.reused_from_ledger, true);
      assert.deepEqual(replay.result, current.result);
      const missing = await runOptionalTerraWorkflowTask(task, { ...revision, spec_version: 3 }, offline);
      assert.deepEqual([missing.status, missing.execution_status], ['unavailable', 'pending_evidence']);
      const path = join(dir, 'revision.json');
      writeFileSync(path, JSON.stringify(revision));
      const cli = await runCliMem(['openai-task', '--task', task, '--db', dbPath, '--credential-file', credPath,
        '--input', path, '--output', join(dir, 'result.json')], {
        testLedgerOptions: ledgerOpts, openAiClientOptions: { testMode: true, fetchImpl },
      });
      assert.equal(cli.code, 0, cli.stderr);
      assert.equal(JSON.parse(cli.stdout).receipt.attempt_id, current.attempt_id);
      assert.notEqual((await run({ ...revision, spec_sha256: 'b'.repeat(64) })).attempt_id, current.attempt_id);
      assert.deepEqual(calls, ['POST', 'POST', 'POST']);
    } finally { ledger.close(); }
  });
});

test('selection market observer replays its paid price verdict offline and parks a changed input', async () => {
  await withTempDirAsync(async dir => {
    const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
    const store = openSelectionStore(dbPath);
    const form = { form_id: 'test-tray', spec_version: 1, spec_sha256: 'a'.repeat(64), buyer_task: 'organize tools' };
    const asin = 'B0SYNTH001';
    const context = { claim: { form_id: form.form_id, merge_provenance_json: '[]' }, action: 'price_band',
      asOfDate: '2026-11-10', entry: { form, market_observation_input: { buyer_task: form.buyer_task, peers: [{ asin, observed_price_usd: 45 }] } } };
    const changed = { ...context, entry: { form, market_observation_input: { buyer_task: form.buyer_task, peers: [{ asin, observed_price_usd: 50 }] } } };
    const verdict = { schema_version: 1, contract: 'MarketObservationJudge', form_id: form.form_id, market_summary_zh: '常规价格稳定。',
      peer_observations: [{ asin, mandatory_facts: { keepa_90d_trend: null, coupon_status: null, review_curve_change: null,
        key_appearance_and_dims: null }, qualitative_judgment: { bucket: 'primary_comparable', include_in_primary_band: true,
        keep_in_observation_bar: false, confirmed_abnormal_review_manipulation: false, reason_zh: '核过历史常规价。' } }] };
    let posts = 0;
    const testHooks = { testLedgerOptions: ledgerOpts, openAiClientOptions: { testMode: true, fetchImpl: async () => {
      posts++;
      return Response.json({ id: 'resp_syn_market_' + posts, status: 'completed', model: 'gpt-6.1-terra',
        usage: { input_tokens: 20, output_tokens: 8 }, output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(verdict) }] }] });
    } } };
    const journal = new SelectionRunJournal(store, 'market', context.asOfDate, 1, dir);
    const observe = (openaiHooks, ctx) => {
      const executors = createSelectionExecutors({ store, openaiHooks, journal, specBaseDir: dir });
      assert.equal(executors.marketJudgeAvailable, true);
      return executors.marketObserver(ctx);
    };
    const runtime = { store, dbPath, testHooks, assertLiveBudgetPath() {} };
    try {
      journal.acquire({ limit: 1, context: {} });
      const paid = await withSelectionWorkflowHooks({ enable: true, 'credential-file': credPath }, runtime, async hooks => {
        const paid = await observe(hooks, context);
        hooks.workflow.policy.cacheOnly = true;
        await assert.rejects(observe(hooks, changed), { code: 'PENDING_EVIDENCE' });
        return paid.selection_evidence.market_observation.receipt;
      });
      await withSelectionWorkflowHooks({ offline: true }, runtime, async hooks => {
        const replay = (await observe(hooks, context)).selection_evidence.market_observation.receipt;
        assert.equal(replay.attempt_id, paid.attempt_id);
        assert.equal(replay.usage_cost_micros, 0);
        assert.deepEqual(replay.result, paid.result);
        await assert.rejects(observe(hooks, changed), { code: 'PENDING_EVIDENCE' });
      });
      assert.equal(posts, 1);
    } finally { store.close(); }
  });
});

test('reopening the CLI replays the same usable specification at zero cost and validates its result again', async () => {
  await withTempDirAsync(async dir => {
    const methods = [];
    const run = taskCli(dir, (_url, init) => {
      methods.push(init.method);
      return completed('resp_synthetic_' + methods.length);
    });
    const first = await run(entry);
    assert.equal(first.code, 0, first.reason);
    const replay = await run(entry, ['--offline']);
    assert.equal(replay.code, 0, replay.reason);
    assert.equal(replay.reused_from_ledger, true);
    assert.equal(replay.usage_cost_micros, 0);
    assert.deepEqual(replay.result, first.result);
    assert.deepEqual(replay.receipt, first.receipt);
    assert.equal((await run(entry, ['--background'])).receipt.attempt_id, first.receipt.attempt_id);
    const revised = await run({ ...entry, spec_version: 2 });
    assert.equal(revised.code, 0, revised.reason);
    assert.notEqual(revised.receipt.attempt_id, first.receipt.attempt_id);
    assert.deepEqual(methods, ['POST', 'POST']);
  });
});

test('an ambiguous sync submission without an ID stays pending across restarts without another POST', async () => {
  await withTempDirAsync(async dir => {
    const methods = [];
    const run = taskCli(dir, (_url, init) => {
      methods.push(init.method);
      throw new Error('synthetic lost acknowledgement');
    });
    const first = await run(entry);
    assert.equal(first.status, 'pending_recovery');
    const retry = await run(entry);
    assert.equal(retry.status, 'pending_recovery');
    assert.equal(retry.receipt.attempt_id, first.receipt.attempt_id);
    assert.deepEqual(methods, ['POST']);
  });
});

test('restarting a stored background response with a provider ID only GETs and then replays locally', async () => {
  await withTempDirAsync(async dir => {
    const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
    const calls = [];
    const fetchImpl = (url, init) => {
      calls.push([init.method, new URL(url).pathname]);
      return init.method === 'POST'
        ? Response.json({ id: 'resp_syn_resume', model: 'gpt-6.1-terra', status: 'queued' })
        : completed('resp_syn_resume');
    };
    const task = 'main-purchase-entry';
    const request = buildWorkflowTaskRequest(task, entry);
    const run = async policy => {
      const ledger = openOpenAiBudgetLedger(dbPath, ledgerOpts);
      try {
        const client = new OpenAiClient({ ledger, testMode: true, credentialFile: credPath, fetchImpl });
        return await executeIdempotentTask({ client, task, request, input: entry, policy });
      } finally { ledger.close(); }
    };
    const submitted = await run({ background: true, waitForCompletion: false });
    assert.equal(submitted.response_status, 'queued');
    const recovered = await run({ pollIntervalMs: 0 });
    assert.equal(recovered.usable, true);
    assert.equal(recovered.attempt_id, submitted.attempt_id);
    const replay = await run({});
    assert.equal(replay.reused_from_ledger, true);
    assert.deepEqual(calls, [['POST', '/v1/responses'], ['GET', '/v1/responses/resp_syn_resume']]);
  });
});

test('a synchronous request with an ambiguous POST and a known response ID recovers by GET', async () => {
  await withTempDirAsync(async dir => {
    const calls = [];
    const run = taskCli(dir, (url, init) => {
      calls.push([init.method, new URL(url).pathname]);
      return init.method === 'POST'
        ? Response.json({ id: 'resp_syn_sync', error: { message: 'synthetic interruption' } }, { status: 500 })
        : completed('resp_syn_sync');
    });
    const interrupted = await run(entry);
    assert.equal(interrupted.status, 'pending_recovery');
    const resumed = await run(entry);
    assert.equal(resumed.code, 0, resumed.reason);
    assert.equal(resumed.receipt.attempt_id, interrupted.receipt.attempt_id);
    assert.equal((await run(entry)).reused_from_ledger, true);
    assert.deepEqual(calls, [['POST', '/v1/responses'], ['GET', '/v1/responses/resp_syn_sync']]);
  });
});

test('Luna CLI ranks a complete observed 1688 search and replays its question-bound receipt without a POST', async () => {
  await withTempDirAsync(async dir => {
    const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
    const input = join(dir, 'offers.json');
    const output = join(dir, 'ranked.json');
    writeFileSync(input, JSON.stringify({
      target_spec: { form_id: 'synthetic-tray', spec_version: 1, label: 'desk tray' },
      offers: [{ offer_id: '101', title: '整套桌面托盘', price_cny: 30, moq: 100, factory_id: 'syn-tray-factory' }],
      search_pages: [{ page: 1, has_more: false, receipt_ref: 'synthetic:final-page', offer_ids: ['101'] }],
    }));
    const calls = [];
    let queued = false;
    const fetchImpl = (url, init) => {
      calls.push([init.method, new URL(url).pathname]);
      if (queued) return Response.json({ id: 'dec_syn_pending', model: 'gpt-6-luna', status: 'queued' });
      return Response.json({ id: 'dec_syn_1688', model: 'gpt-6-luna', status: 'completed',
        usage: { input_tokens: 100, output_tokens: 20 }, answers: [
          { id: 'offer1688_complete_kit_101', type: 'predicate', value: true },
          { id: 'offer1688_rank_101', type: 'choice', value: 'priority_complete_kit_factory' },
        ] });
    };
    const run = async (expectReady = true) => {
      const result = await runCliMem(['luna-1688-rank', '--db', dbPath, '--credential-file', credPath,
        '--input', input, '--output', output], { testLedgerOptions: ledgerOpts, openAiClientOptions: { testMode: true, fetchImpl } });
      assert.equal(result.code === 0, expectReady, result.stderr);
      return JSON.parse(readFileSync(output, 'utf8'));
    };
    const first = await run();
    const replay = await run();
    assert.equal(first.comparable_offers_exhausted, true);
    assert.deepEqual(first.ranked_offers, replay.ranked_offers);
    assert.equal(replay.reused_from_ledger, true);
    assert.equal(replay.receipts[0].attempt_id, first.receipts[0].attempt_id);
    assert.deepEqual(calls, [['POST', '/v1/decisions']]);
    const revision = JSON.parse(readFileSync(input, 'utf8'));
    revision.target_spec.spec_version = 2;
    writeFileSync(input, JSON.stringify(revision));
    queued = true;
    const pending = await run(false);
    const retry = await run(false);
    assert.equal(retry.status, 'pending_recovery');
    assert.equal(retry.reason, 'decision_requires_reconciliation');
    assert.equal(retry.receipts[0].attempt_id, pending.receipts[0].attempt_id);
    assert.equal(retry.receipts[0].provider_response_id, 'dec_syn_pending');
    assert.deepEqual(calls, [['POST', '/v1/decisions'], ['POST', '/v1/decisions']]);
  });
});

test('reservoir lead sets keep one request identity across order changes but new waves get a new identity', () => {
  const task = 'reservoir-curator';
  const lead = { gate0_status: 'allowed', source_channel: 'reddit', physical_spec: { material: 'steel' } };
  const a = { ...lead, lead_id: 'a' };
  const b = { ...lead, lead_id: 'b' };
  const id = (wave_id, leads) => {
    const input = { wave_id, leads };
    return workflowLogicalRequestId(task, input, buildWorkflowTaskRequest(task, input));
  };
  assert.equal(id('one', [a, b]), id('one', [b, a]));
  assert.notEqual(id('two', [a, b]), id('one', [a, b]));
});

test('explicit Batch recovery replays only the requested line and never creates a replacement', async t => {
  const ledger = openOpenAiBudgetLedger(':memory:', { testMode: true });
  t.after(() => ledger.close());
  configureTestBudget(ledger);
  const client = new OpenAiClient({ ledger, testMode: true, fetchImpl: assert.fail });
  const task = 'main-purchase-entry';
  const body = buildWorkflowTaskRequest(task, entry);
  const request = { ...body, instructions: 'Revised entry instructions.' };
  const target = { client, task, input: entry, request, archivedRequests: [body],
    recoveryBatchId: 'batch_target', recoveryCustomId: 'line' };
  const built = buildBatchJsonl([{ custom_id: 'line', body, workflow_context: { task, input: entry } }]);
  const batch = ledger.reserveBillableRequest({ endpoint: '/v1/batches', model: body.model, reservedCents: 2,
    logicalRequestId: 'synthetic-batch', payloadSha256: sha256Hex(built.jsonl), batchManifest: built.batch_manifest });
  ledger.savePrivatePayload(batch.attempt_id, 'batch_output', Buffer.from(makeBatchOutputLine('line', JSON.stringify(selection))));
  ledger.recordTerminalOutcome(batch.attempt_id, { status: 'completed', contentStatus: 'usable', usageCostMicros: 1500,
    providerResponseId: 'batch_target', rawReceipt: { id: 'batch_target', status: 'completed' } });

  // The newer prompt has an unresolved submission. Its charge must remain fenced.
  const direct = ledger.reserveBillableRequest({ endpoint: '/v1/responses', model: body.model, reservedCents: 2,
    logicalRequestId: workflowLogicalRequestId(task, entry, request), payloadSha256: sha256Hex(canonicalJson(request)) });
  ledger.markPendingRecovery(direct.attempt_id, { reason: 'Timeout.' });
  const result = await executeIdempotentTask(target);
  assert.deepEqual([result.attempt_id, result.batch_custom_id, result.usable, result.usage_cost_micros],
    [batch.attempt_id, 'line', true, 0]);
  await assert.rejects(executeIdempotentTask({ ...target, recoveryCustomId: 'other' }), /Batch/);
  await assert.rejects(executeIdempotentTask({ ...target, input: { ...entry, spec_version: 2 } }), /Batch/);
  assert.equal((await executeIdempotentTask({ client, task, input: entry, request })).fenced, true);
});

test('a paid V4 review retains its native child and SKU through replay, admission and Batch', async () => {
  const task = 'review-judge';
  const input = { form_id: 'test-roll', spec_version: 1, item_id: 'feasible_light_differentiation', target_variant_sku: 'Blue',
    target_variant_asin: 'B012345678', candidate_spec: { color: 'Blue' }, evidence_refs: ['r1'],
    reviews: [{ review_id: 'r1', text: 'bad clasp', star: 1, sku: 'Blue', childAsin: 'B012345678' }] };
  // Original V4 builder, frozen at 954bba6ae26f.
  const logical_request_id = 'wf:review-judge:fcf359b458d7440ef385769dc404dbfab7265734d0e98e45cb56968d578064b7';
  const result = { schema_version: 1, contract: 'PainPointAndRubricJudge', item_id: input.item_id, status: 'supported',
    support_level: 'strong', reason: 'Tighten the clasp', evidence_refs: ['r1'], counter_evidence: [],
    review_citations: [{ review_id: 'r1', sku_verified: true, variant_sku: 'Blue', excerpt: 'bad clasp' }] };
  const prior = { attempt_id: 'original', status: 'completed', content_status: 'usable', logical_request_id };
  const client = { ledger: { getAttemptByLogicalId: id => id === logical_request_id ? prior : null }, createResponse: assert.fail,
    replayWorkflowReceipt(attempt, body) {
      assert.equal(attempt, prior.attempt_id);
      const batch = buildBatchJsonl([{ custom_id: 'line', body, workflow_context: { task, input } }]);
      const context = batch.line_specs.line.workflow_context;
      assert.equal(context.input.reviews[0].sku_verified, true);
      assert.equal(context.logical_request_id, logical_request_id);
      return { ...prior, usable: true, output_text: JSON.stringify(result) };
    } };
  const saved = await runOptionalTerraWorkflowTask(task, input, { client, policy: { cacheOnly: true } });
  assert.equal(saved.status, 'ready', saved.reason);
  const receipt = { task, result, status: 'ready', content_status: 'usable', receipt: { logical_request_id } };
  assert.ok(readSelectionWorkflowLine({ input, receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) }, task));
});

test('a projected return-diagnosis source retains its exact single-task spec identity inside Batch', () => {
  const task = 'return-cause-diagnosis';
  const base = { form_id: 'tray', product_label: 'Synthetic tray', target_spec: 'steel tray', reviews: [], qa_items: [] };
  for (const spec_version of [1, 2]) {
    const input = { ...base, spec_version, spec_sha256: String(spec_version).repeat(64) };
    const body = buildWorkflowTaskRequest(task, input);
    const expected = workflowLogicalRequestId(task, input, body);
    const built = buildBatchJsonl([{ custom_id: 'diagnosis', body, workflow_context: { task, input } }]);
    assert.equal(built.line_specs.diagnosis.workflow_context.logical_request_id, expected);
    assert.deepEqual(built.locked_logical_ids, [expected]);
  }
});

test('reordering fields in a structured peer record preserves the paid request identity', () => {
  const task = 'market-observation';
  const scope = { form_id: 'synthetic-rack', spec_version: 1, buyer_task: 'store tools' };
  const id = peer => {
    const input = { ...scope, peers: [peer] };
    return workflowLogicalRequestId(task, input, buildWorkflowTaskRequest(task, input));
  };
  assert.equal(id({ asin: 'B0SYNTH001', price: 35 }), id({ price: 35, asin: 'B0SYNTH001' }));
  assert.notEqual(id({ asin: 'B0SYNTH001', price: 35 }), id({ asin: 'B0SYNTH001', price: 36 }));
});

test('the external preflight reuses each provider receipt and keeps an active reservation fenced', () => {
  const store = openSelectionStore(':memory:');
  try {
    for (const [provider, tool_name] of [['sif', 'ops_get_listing_traffic_overview'], ['sellersprite', 'keyword_batch_info']]) {
      const spec = { provider, tool_name, account_scope: 'synthetic', observation_cutoff_date: '2026-11-27',
        params: { query: 'desk tray', page: 1 } };
      const first = reserveExternalLookup(store, spec);
      assert.equal(first.allowed, true);
      store.markAttemptInFlight(first.attempt_id);
      assert.equal(reserveExternalLookup(store, spec).allowed, false);
      const payload = { terms: ['desk tray'] };
      store.completeAttempt(first.attempt_id, { payload });
      const cached = reserveExternalLookup(store, { ...spec, params: { page: 1, query: 'desk tray' } });
      assert.equal(cached.allowed, false);
      assert.equal(cached.reused, true);
      assert.deepEqual(cached.payload, payload);
      assert.equal(reserveExternalLookup(store, { ...spec, observation_cutoff_date: '2026-11-28' }).allowed, true);
    }
  } finally { store.close(); }
});
