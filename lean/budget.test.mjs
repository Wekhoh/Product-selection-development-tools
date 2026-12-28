import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenAiBudgetLedger } from '../src/openai/budget-ledger.mjs';
import { OpenAiClient } from '../src/openai/client.mjs';

function budget(t, monthlyLimitCents = 20_000) {
  const ledger = new OpenAiBudgetLedger(':memory:');
  t.after(() => ledger.close());
  ledger.configurePolicy({
    enabled: true,
    autoRechargeOffConfirmed: true,
    hardMonthlyLimitConfirmed: true,
    monthlyLimitCents,
  });
  return ledger;
}

function request(key) {
  return {
    endpoint: '/v1/decisions',
    model: 'gpt-6-luna',
    logicalRequestId: 'wf:lean-use:' + key.repeat(64),
    payloadSha256: key.repeat(64),
    estimatedInputTokens: 100,
    maxOutputTokens: 10,
  };
}

test('one cent covers one Luna request, including after interruption and across callers', (t) => {
  const ledger = budget(t, 1);
  const first = ledger.reserveBillableRequest(request('a'));
  ledger.markPendingRecovery(first.attempt_id, { reason: 'interrupted' });
  const other = new OpenAiBudgetLedger({ db: ledger.db }, { testMode: true });
  assert.throws(() => other.reserveBillableRequest(request('b')), { code: 'MONTHLY_BUDGET_EXCEEDED' });
  const summary = ledger.getMonthlySummary();
  assert.equal(summary.effective_committed_cents, 0);
  assert.equal(summary.pending_exposure_cents, 1);
  assert.equal(summary.remaining_cents, 0);
  ledger.db.exec("UPDATE openai_request_ledger SET month_utc='2000-01'");
  assert.equal(other.getMonthlySummary().remaining_cents, 1);
  assert.throws(() => other.reserveBillableRequest(request('a')), { code: 'DUPLICATE_LOGICAL_REQUEST' });
  assert.throws(() => other.reserveBillableRequest({ ...request('b'), payloadSha256: first.payload_sha256 }), {
    code: 'DUPLICATE_PENDING_PAYLOAD',
  });
  assert.throws(() => other.reserveBillableRequest({ ...request('b'), credentialFingerprintSha256: '9'.repeat(64) }), {
    code: 'CREDENTIAL_SCOPE_MISMATCH',
  });
  assert.equal(other.reserveBillableRequest(request('b')).reserved_cents, 1);
});

test('pool unposted usage once, preserve legacy floors and block unpriced exposure', (t) => {
  const ledger = budget(t);
  const { db } = ledger;
  const { month_utc: month } = ledger.reserveBillableRequest(request('a'));
  ledger.reserveBillableRequest(request('b'));
  ledger.reserveBillableRequest(request('c'));
  db.prepare("INSERT INTO openai_legacy_carryover VALUES('openai-default',?,2)").run(month);
  db.exec(`UPDATE openai_request_ledger SET status='completed',
    usage_cost_micros=CASE substr(payload_sha256,1,1) WHEN 'a' THEN 9000 ELSE 1000 END;
    UPDATE openai_request_ledger SET status='pending_recovery', endpoint='/v1/responses',
    model='gpt-6.1-terra',service_tier='standard',reserved_cents=0,estimated_input_tokens=10000,
    max_output_tokens=5000,max_web_search_calls=1,usage_cost_micros=NULL,background_usage_floor_micros=2501
    WHERE payload_sha256 LIKE 'c%'`);
  // 2c carried + ceil((10,000 + 2,501) micros) + 4c remaining on a 5c estimate.
  const report = ledger.getMonthlySummary();
  assert.equal(report.effective_committed_cents, 4);
  assert.equal(report.pending_exposure_cents, 4);
  assert.equal(report.remaining_cents, 19992);
  db.exec("UPDATE openai_request_ledger SET model='unknown' WHERE status='pending_recovery'");
  assert.equal(ledger.getMonthlySummary().pending_exposure_cents, null);
  assert.throws(() => ledger.reserveBillableRequest(request('d')), { code: 'MONTHLY_BUDGET_EXCEEDED' });
});

test('legacy recovery reads the bound ID only, release requires matching evidence', async (t) => {
  const ledger = budget(t);
  const { attempt_id: id, payload_sha256 } = ledger.reserveBillableRequest(request('a'));
  ledger.markPendingRecovery(id);
  const calls = [];
  const client = new OpenAiClient({
    ledger,
    testMode: true,
    testKey: 'fixture',
    fetchImpl: async (url, init) => {
      calls.push([init.method, url]);
      return Response.json({ id: 'resp_original', model: 'gpt-6.1-terra', status: 'failed' });
    },
  });
  await assert.rejects(client.recoverPendingResponse(id));
  ledger.db.exec("UPDATE openai_request_ledger SET endpoint='/v1/responses',model='gpt-6.1-terra'");
  await assert.rejects(client.recoverPendingResponse(id));
  ledger.db.exec("UPDATE openai_request_ledger SET provider_response_id='resp_original'");
  assert.equal((await client.recoverPendingResponse(id)).payload_sha256, payload_sha256);
  assert.deepEqual(calls, [['GET', 'https://api.openai.com/v1/responses/resp_original']]);
  const evidence = { status: 'failed_known', note: 'synthetic statement', postedBilledCents: 3 };
  assert.throws(() => ledger.reconcileAttempt(id, { ...evidence, matchedPayloadSha256: '0'.repeat(64) }));
  assert.equal(ledger.getAttemptById(id).status, 'pending_recovery');
  ledger.reconcileAttempt(id, { ...evidence, matchedPayloadSha256: payload_sha256 });
  assert.equal(ledger.getMonthlySummary().remaining_cents, 19997);
  assert.throws(() => ledger.reserveBillableRequest(request('a')), { code: 'DUPLICATE_LOGICAL_REQUEST' });
});
