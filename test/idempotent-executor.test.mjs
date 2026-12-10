import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openSelectionStore } from '../src/store.mjs';
import { runOptionalTerraWorkflowTask } from '../src/pipeline.mjs';
import { cosineSimilarity, embedText, EMBEDDING_MODEL, storedVector } from '../src/openai/embeddings.mjs';
import { canonicalJson, sha256Hex } from '../src/utils/objects.mjs';
import {
  OpenAiClient, buildBatchJsonl, buildWorkflowTaskRequest, executeIdempotentTask, openOpenAiBudgetLedger,
  reserveExternalLookup, workflowLogicalRequestId,
} from '../src/openai/index.mjs';
import { makeActivatedTestBudgetDb, runCliMem, withTempDirAsync } from './helpers/test-fixtures.mjs';

const entry = { form_id: 'synthetic-bracket', spec_version: 1, source_channel: 'reddit',
  reverse_receipts: [{ provider: 'sif', receipt_ref: 'synthetic:lookup', terms: [{ query: 'desk bracket' }] }] };
const selection = { contract: 'MainPurchaseEntrySelector', entry_scope: 'direct',
  main_entries: ['desk bracket'], long_tail_opportunistic_terms: [], excluded_brand_terms: [] };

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

function taskCli(dir, fetchImpl) {
  const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
  const input = join(dir, 'task.json');
  const output = join(dir, 'result.json');
  return async (data, flags = []) => {
    writeFileSync(input, JSON.stringify(data));
    const run = await runCliMem(['openai-task', '--task', 'main-purchase-entry', '--db', dbPath,
      '--credential-file', credPath, '--input', input, '--output', output, ...flags], {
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
      const replay = await run(revision);
      assert.equal(replay.reused_from_ledger, true);
      assert.deepEqual(replay.result, current.result);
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

test('pending remote cleanup keeps a verified local response usable on CLI restart', async () => {
  await withTempDirAsync(async dir => {
    const methods = [];
    const cleaning = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const run = taskCli(dir, (_url, init) => {
      methods.push(init.method);
      if (init.method === 'POST') return completed('resp_syn_cleanup');
      cleaning.resolve();
      return finish.promise;
    });
    const submitting = run(entry, ['--delete-after']);
    await cleaning.promise;
    let replay;
    try {
      replay = await run(entry);
    } finally {
      finish.resolve(Response.json({ error: { message: 'temporary cleanup failure' } }, { status: 503 }));
    }
    const first = await submitting;
    assert.equal(first.receipt.status, 'completed');
    assert.equal(first.receipt.content_status, 'usable');
    assert.equal(replay.code, 0, replay.reason);
    assert.equal(replay.reused_from_ledger, true);
    assert.equal(replay.usage_cost_micros, 0);
    assert.deepEqual(methods, ['POST', 'DELETE']);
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
    const replay = await run(entry);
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
