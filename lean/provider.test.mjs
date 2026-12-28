import test from 'node:test';
import assert from 'node:assert/strict';
import { SelectionStore } from '../src/store.mjs';
import { reviewBelongsToChild } from '../src/provider-guards.mjs';
import { inspectMcpReceiptBilling, parseMcpReceiptText } from '../src/adapters/mcp-envelope.mjs';
import { openMcpTools } from './local-mcp.mjs';
import { lookup } from './locks.mjs';
import { receipt } from './receipts.mjs';

const day = '2026-12-26';
const request = {
  provider: 'sellersprite',
  tool_name: 'keepa_trend',
  tool_version: 'v2',
  account_scope: 'selection',
  params: { marketplace: 'US', asin: 'B9SYNTH101' },
  observation_cutoff_date: day,
  estimated_ss_mcp_units: 1,
};

test('a bound RPC error saves its meter once, keeps its unresolved hold and never stores remote error text', async (t) => {
  for (const [provider, tool, params, meter, units, estimate] of [
    ['sellersprite', 'keepa_trend', request.params, 'chargedUnits', 'ss_mcp_units', 1],
    ['sif', 'market_assess_keyword_promotion', { keywords: ['tray'] }, 'costThisCall', 'sif_units', 4],
  ]) {
    const store = new SelectionStore(':memory:');
    t.after(() => store.close());
    let sent = 0;
    const client = await openMcpTools(provider, async ({ method, id }) => {
      if (method === 'initialize') return { id, result: {} };
      if (method === 'tools/list') return { id, result: { tools: [{ name: tool }] } };
      if (method !== 'tools/call') return;
      sent++;
      return {
        id: sent === 1 ? id : id + 1,
        error: { message: 'private remote text', data: { billing: { [meter]: 2 } } },
      };
    });
    const spec = {
      account_scope: 'selection',
      observation_cutoff_date: day,
      provider,
      tool_name: tool,
      params,
      tool_version: provider === 'sellersprite' ? 'v2' : 'v1',
      ['estimated_' + units]: estimate,
    };
    const run = () => store.executeGuardedRequest(spec, () => client.call(tool, params));
    await assert.rejects(run, /failed response/);
    const row = store.db.prepare('SELECT rowid id, * FROM api_request_ledger').get();
    assert.equal(row.status, 'unknown_needs_reconciliation');
    assert.equal(row[units], 2);
    assert.equal(row['unknown_reserved_' + units], estimate);
    assert.equal(row.repeat_submission_allowed, 0);
    assert.doesNotMatch(JSON.stringify(row), /private remote text/);
    assert.deepEqual(lookup(store.db, { provider, tool, params, day: '2026-12-27' }), { status: 'held', id: row.id });
    assert.equal((await run()).allowed, false);
    assert.equal(sent, 1);
    const other = provider === 'sellersprite' ? { asin: 'B9SYNTH102' } : { keywords: ['stand'] };
    await assert.rejects(store.executeGuardedRequest({ ...spec, params: other }, () => client.call(tool, other)));
    const unrelated = store.db.prepare('SELECT * FROM api_request_ledger WHERE rowid>?').get(row.id);
    assert.equal(unrelated[units], 0);
    assert.equal(unrelated['unknown_reserved_' + units], estimate);
    const statement = {
      matchedRequestKey: row.logical_request_key,
      evidenceSha256: 'a'.repeat(64),
      note: 'synthetic itemized statement',
      units: 2,
      authorize: (id) => id === row.attempt_id,
    };
    const settle = (patch) => store.reconcileUnknownAttempt(row.attempt_id, { ...statement, ...patch });
    assert.throws(() => settle({ matchedRequestKey: unrelated.logical_request_key }), /身份/);
    assert.throws(() => settle({ units: 1 }), /总额/);
    assert.throws(() => settle({ authorize: () => false }), /授权/);
    settle();
    const resolved = store.db.prepare('SELECT * FROM api_request_ledger WHERE attempt_id=?').get(row.attempt_id);
    assert.deepEqual(
      [resolved.status, resolved[units], resolved['unknown_reserved_' + units], resolved.repeat_submission_allowed],
      ['failed', 2, 0, 0]
    );
    assert.equal((await run()).allowed, false);
    assert.throws(() => settle(), /身份/);
  }
});

test('a balance difference alone cannot settle a request and a receipt withheld for privacy cannot be resent', async (t) => {
  const store = new SelectionStore(':memory:');
  t.after(() => store.close());
  const delta = { remainingUnitsBefore: 8, remainingUnits: 7 };
  assert.equal(inspectMcpReceiptBilling(delta).ss_mcp, null);
  const billing = { chargedUnits: 1 };
  const parsed = parseMcpReceiptText('{"items":[]}\n{"billing":{"chargedUnits":1}}', 'memory');
  assert.deepEqual(parsed, { items: [], billing });
  assert.equal(inspectMcpReceiptBilling({ error: { data: { billing } } }).ss_mcp, 1);
  const spec = { ...request, params: { ...request.params, asin: 'B9SYNTH102' } };
  const missing = await store.executeGuardedRequest(spec, () => ({ payload: delta }));
  assert.equal(missing.status, 'unknown_needs_reconciliation');
  const result = await store.executeGuardedRequest(request, () => ({
    payload: { billing, email: 'private@example.invalid' },
  }));
  const row = store.db.prepare('SELECT * FROM api_request_ledger WHERE attempt_id=?').get(result.attempt_id);
  assert.equal(row.ss_mcp_units, 1);
  assert.equal(row.unknown_reserved_ss_mcp_units, 1);
  assert.equal(row.response_payload_json, null);
  assert.ok(row.payload_sha256);
  assert.equal((await store.executeGuardedRequest(request, () => assert.fail('resent'))).allowed, false);
});

test('the existing US ledger identity and receipt digest survive a new reader', async (t) => {
  const store = new SelectionStore(':memory:');
  t.after(() => store.close());
  const body = { items: [], billing: { chargedUnits: 1 } };
  await store.executeGuardedRequest(request, () => ({ payload: body }));
  const row = store.db.prepare('SELECT rowid id, * FROM api_request_ledger').get();
  // Keys from the pre-retirement writer for this exact synthetic request.
  assert.equal(row.logical_request_key, '4f4cb4a22e232b7507e733f0f92455a443604e3dc89b4cceb0db41bef971bf76');
  assert.equal(row.semantic_lock_key, '7a46e736e6dc23633d5aa8df6d01745d75c764d2a1c9322adbf29943365ce3b5');
  assert.deepEqual(receipt(store.db, row.id, request.tool_name).body, body);
  assert.equal((await store.executeGuardedRequest(request, () => assert.fail('resent'))).attempt_id, row.attempt_id);
  store.db.exec("UPDATE api_request_ledger SET billing_status='unknown_not_exposed',unknown_reserved_ss_mcp_units=1");
  const later = { ...request, observation_cutoff_date: '2026-12-27' };
  assert.equal((await store.executeGuardedRequest(later, () => assert.fail('resent'))).allowed, false);
});

test('purchase options and explicit child identity outrank an echoed ASIN', () => {
  const asin = 'B9SYNTH101',
    parent = 'B9SYNTH100';
  const sku = 'Size: 12-3/5" Hole Center（320mm） | Style: 2 Pack';
  const pair = ['Style: 2 Pack', 'Size: 12.6" Hole Center(320mm)'];
  const check = (row) => reviewBelongsToChild({ asin, parent, ...row }, asin, sku, parent);
  assert.equal(check({ skus: pair }), true);
  assert.equal(check({ asin: parent, childAsin: asin, skus: pair }), true);
  assert.equal(check({ childAsin: 'B9SYNTH102', skus: pair }), false);
  assert.equal(check({ child_asin: 'B9SYNTH102' }), false);
  assert.equal(check({ childAsin: asin, skus: ['Style: 1 Pack', pair[1]] }), false);
  assert.equal(check({ skus: [...pair, 'Style: 1 Pack'] }), false);
  assert.equal(check({ asin: parent }), false);
  assert.equal(reviewBelongsToChild({ asin, skus: ['Size: Queen'] }, asin, 'Size: King', parent), false);
  assert.equal(reviewBelongsToChild({ asin, skus: ['Size: King'] }, asin, 'Size: King', parent), true);
});
