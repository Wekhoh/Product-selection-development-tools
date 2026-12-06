import test from 'node:test';
import assert from 'node:assert/strict';
import { openSelectionStore } from '../src/store.mjs';
import { SelectionRunJournal } from '../src/selection-loop-journal.mjs';
import { OpenAiClient, buildWorkflowTaskRequest, executeIdempotentTask, openOpenAiBudgetLedger } from '../src/openai/index.mjs';
import { makeActivatedTestBudgetDb, withTempDirAsync } from './helpers/test-fixtures.mjs';
import { checkProperty } from './helpers/property.mjs';

function* shorterTrace(trace) {
  for (let width = Math.ceil(trace.length / 2); width >= 1; width = Math.floor(width / 2)) {
    for (let i = 0; i + width <= trace.length; i++) {
      yield [...trace.slice(0, i), ...trace.slice(i + width)];
    }
  }
}

const day = '2026-11-28';
const now = () => new Date(day + 'T18:00:00Z');

test('monthly spend rounds realized microdollars once and keeps unresolved retries fenced across UTC midnight', () => checkProperty({
  name: 'realized-monthly-spend',
  cases: 32,
  generate: rng => [rng.int(0, 19_997) * 10_000 + rng.pick([0, 1, 9999]), rng.int(0, 9_999)],
  shrink: ([first, second]) => [[first, 0], [first % 10_000, second], [0, second]],
  check([first, second]) {
    let clock = '2026-11-30T23:59:59.999Z';
    const ledger = openOpenAiBudgetLedger(':memory:', { nowFn: () => new Date(clock) });
    const reserve = (id, digest, cents) => ledger.reserveBillableRequest({
      logicalRequestId: id, endpoint: '/v1/responses', model: 'gpt-6.1-terra',
      payloadSha256: digest.repeat(64), reservedCents: cents,
    });
    try {
      ledger.reconcileLegacySummary({
        recognized_schema: true, month_utc: '2026-11', file_sha256: '0'.repeat(64), total_rows: 0,
        unresolved_count: 0, same_month_reserved_cents: 0,
      }, { allowSyntheticSummaryForTests: true, enable: true, hardMonthlyLimitConfirmed: true, autoRechargeOffConfirmed: true });
      const completed = reserve('synthetic-done', '1', 1);
      ledger.recordTerminalOutcome(completed.attempt_id, {
        status: 'completed', contentStatus: 'usable', usageCostMicros: first,
        rawReceipt: { id: 'resp_synthetic_done', status: 'completed' },
      });
      const pending = reserve('synthetic-unknown', '2', 1);
      ledger.markPendingRecovery(pending.attempt_id, { provisionalUsageCostMicros: second });
      const monthly = ledger.getMonthlySummary();
      const committed = Number((BigInt(first) + BigInt(second) + 9999n) / 10_000n);
      assert.equal(monthly.monthly_limit_cents, 20_000);
      assert.equal(monthly.effective_committed_cents, committed);
      assert.equal(monthly.remaining_cents, 20_000 - committed);
      assert.throws(() => reserve('synthetic-excess', '3', monthly.remaining_cents + 1), { code: 'MONTHLY_BUDGET_EXCEEDED' });

      clock = '2026-12-01T00:00:00.000Z';
      assert.equal(ledger.getMonthlySummary().effective_committed_cents, 0);
      assert.equal(ledger.getMonthlySummary({ monthUtc: '2026-11' }).effective_committed_cents, committed);
      assert.throws(() => reserve('synthetic-duplicate', '2', 1), { code: 'DUPLICATE_PENDING_PAYLOAD' });
      assert.ok(reserve('synthetic-next', '4', 1).attempt_id);
    } finally { ledger.close(); }
  },
}));

test('batch takeover, stop, reduced target and delivery fence every subsequent dispatch', () => checkProperty({
  name: 'batch-dispatch-and-ownership',
  cases: 48,
  generate: rng => Array.from({ length: rng.int(1, 14) }, () => rng.pick(['takeover', 'stop', 'lower', 'resume', 'deliver'])),
  shrink: shorterTrace,
  check(trace) {
    const store = openSelectionStore(':memory:', { now });
    const openJournal = limit => new SelectionRunJournal(store, 'synthetic-run', day, limit, 'synthetic-report');
    let target = 4;
    let frozen = false;
    let delivered = false;
    let owner = openJournal(target);
    const formerOwners = [];
    try {
      owner.acquire({ limit: target, context: {} });
      for (const action of trace) {
        if (action === 'deliver' && !delivered) {
          owner.complete({ status: 'stopped' });
          delivered = true;
          frozen = true;
          formerOwners.push(owner);
        } else {
          const next = action === 'lower' ? Math.max(1, target - 1) : target;
          const journal = openJournal(next);
          const acquire = () => journal.acquire({ limit: next, stop: action === 'stop', takeover: action === 'takeover', context: {} });
          if (delivered) {
            assert.ok(acquire().delivery_json);
          } else if (action !== 'takeover' && action !== 'stop' && !frozen && next === target) {
            assert.throws(acquire, /已有人续办/);
          } else {
            formerOwners.push(owner);
            owner = journal;
            frozen ||= action === 'stop' || next < target;
            target = next;
            const saved = acquire();
            assert.equal(saved.target, target);
            assert.equal(Boolean(saved.dispatch_frozen), frozen);
          }
        }
        for (const stale of formerOwners) assert.throws(() => stale.beforeDispatch(), { code: 'BATCH_TAKEN_OVER' });
        if (!delivered) {
          if (frozen) assert.throws(() => owner.beforeDispatch(), { code: 'SELECTION_DISPATCH_FROZEN' });
          else owner.beforeDispatch();
        }
      }
    } finally { store.close(); }
  },
}));

test('a completed workflow replays once per specification and an ambiguous submission stays fenced', () => checkProperty({
  name: 'paid-receipt-replay',
  cases: 16,
  generate: rng => Array.from({ length: rng.int(1, 8) }, () => ({
    version: rng.int(1, 3), compact: rng.int(0, 1) === 1,
  })),
  shrink: shorterTrace,
  check: trace => withTempDirAsync('synthetic-replay-', async dir => {
    const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(dir, { monthUtc: day.slice(0, 7) });
    const attemptsByVersion = new Map();
    let posts = 0;
    for (const { version, compact } of trace) {
      const task = 'main-purchase-entry';
      const input = { form_id: 'synthetic-holder', spec_version: version, source_channel: 'reddit', entry_scope: 'direct',
        reverse_receipts: [{ provider: 'sif', receipt_ref: 'synthetic:term-' + version,
          terms: [{ query: 'desk holder ' + version }] }] };
      const request = buildWorkflowTaskRequest(task, input);
      // JSON key order and whitespace may change when the same evidence is read after a restart.
      for (const message of request.input) {
        if (message.role !== 'user') continue;
        for (const part of message.content) {
          if (part.type !== 'input_text') continue;
          const payload = JSON.parse(part.text);
          part.text = JSON.stringify(Object.fromEntries(Object.entries(payload).reverse()), null, compact ? 0 : 2);
        }
      }
      const previous = attemptsByVersion.get(version);
      const ledger = openOpenAiBudgetLedger(dbPath, { ...ledgerOpts, nowFn: now });
      try {
        const client = new OpenAiClient({ ledger, credentialFile: credPath, testMode: true, nowFn: now,
          fetchImpl: (_url, init) => {
            assert.equal(init.method, 'POST');
            posts++;
            if (version === 2) throw new Error('Synthetic interruption after sending');
            return Response.json({ id: 'resp_synthetic_' + version, status: 'completed', model: 'gpt-6.1-terra',
              usage: { input_tokens: 8, output_tokens: 6 }, output: [{ type: 'message', content: [{ type: 'output_text',
                text: JSON.stringify({ contract: 'MainPurchaseEntrySelector', entry_scope: 'direct', main_entries: ['desk holder'],
                  long_tail_opportunistic_terms: [], excluded_brand_terms: [] }) }] }] });
          } });
        const execute = () => executeIdempotentTask({ client, task, input, request });
        if (version === 2 && !previous) await assert.rejects(execute);
        else {
          const outcome = await execute();
          if (version === 2) {
            assert.equal(outcome.status, 'pending_recovery');
            assert.equal(outcome.usable, false);
          } else {
            assert.equal(outcome.usable, true);
            if (previous) {
              assert.equal(outcome.reused_from_ledger, true);
              assert.equal(outcome.usage_cost_micros, 0);
              assert.equal(outcome.output_text, previous.output);
            }
          }
          if (previous) assert.equal(outcome.attempt_id, previous.id);
        }
        const rows = ledger.db.prepare('SELECT attempt_id, status, raw_receipt_json FROM openai_request_ledger ORDER BY rowid').all();
        if (!previous) {
          const row = rows.at(-1);
          assert.equal(row.status, version === 2 ? 'pending_recovery' : 'completed');
          const saved = row.raw_receipt_json && JSON.parse(row.raw_receipt_json);
          attemptsByVersion.set(version, { id: row.attempt_id, output: saved?.output?.[0]?.content[0].text });
        }
        assert.equal(rows.length, attemptsByVersion.size);
        assert.equal(posts, attemptsByVersion.size);
      } finally { ledger.close(); }
    }
  }),
}));
