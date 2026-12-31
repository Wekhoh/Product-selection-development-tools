import test from 'node:test';
import assert from 'node:assert/strict';
import { progress } from './progress.mjs';
import { memoryLedger, saveReceipt } from './ledger.fixture.mjs';
import { spending, outcomes, timingStats, timer } from './timing.mjs';
import { report, recordFeedback } from './delivery.mjs';

test('early termination stops elapsed time while the 120-minute observation still matures', () => {
  const minute = 60_000;
  using db = progress(':memory:');
  const events = ['correctUnsentCatalog', 'recoverTrend', 'recoverDiscovery', 'recover1688', 'recoverRead', 'closeStopped']
    .flatMap((op, i) => [{ op: 'pause', asin: 'source', at: (6 * i + 1) * minute }, { op, at: (6 * i + 2) * minute }]);
  events.splice(1, 0, { op: 'pause', asin: 'other', at: 1.5 * minute }); // A second cause does not restart the clock.
  const batch = { id: 'clock', started: 1, events, members: {}, publication: {}, aborted: { at: 1 + 42 * minute } };
  assert.equal(outcomes(db, batch, 42 * minute).resumptions, 5);
  for (const minutes of [42, 119, 120, 125]) {
    const at = batch.started + minutes * minute;
    const stats = timingStats(batch, at);
    const display = report(batch, { cards: [], pending: [] }, at);
    assert.equal(stats.elapsedMs, 42 * minute);
    assert.equal(stats.windows.pause.unionMs, 6 * minute);
    assert.equal(stats.validAt120, minutes < 120 ? null : 0);
    assert.equal(stats.validAt120, display.timing.validAt120);
    assert.deepEqual(stats.checkpoints[60], { reviewed: 0, visible: 0, registered: 0, frozenAt: batch.aborted.at });
    assert.equal(display.formalDeliveries, 0);
  }
});

test('并行操作按并集计，页面核验、占用、等待和返工分开，未归因及中断不补零', () => {
  const events = [
    { op: 'identify', at: 1 }, { op: 'take', at: 6 }, { op: 'release', at: 25 },
    { op: 'answer', at: 26, step: 'blind' }, { op: 'answer', at: 30, step: 'disputed' },
    { op: 'answer', at: 33, correct: 'pricing', step: 'pricing' },
    { op: 'take', at: 34 }, { op: 'wait', at: 35 }, { op: 'resume', at: 50 }, { op: 'answer', at: 72, step: 'blind' },
    { op: 'answer', at: 82, step: 'preview' }, { op: 'take', asin: 'other', at: 85 },
  ].map((e) => ({ asin: 'first', ...e }));
  const spans = [
    { kind: 'connection', start: -1, end: 2 }, { kind: 'api', start: 2, end: 9 },
    { kind: 'api', start: 5, end: 10 }, { kind: 'model', start: 8, end: 12 },
    { kind: 'pageCheck', start: 18, end: 19 }, { kind: 'api', start: 32 },
  ];
  const r = timingStats({ started: 0, events, spans, firstVisible: 83, final: { checkedAt: 100 } }, 500);
  assert.deepEqual(r.operations.api, { count: 2, unionMs: 8, cumulativeMs: 12 });
  assert.deepEqual([r.measuredMs, r.overlappingMs, r.coveredWithLeasesMs, r.unattributedMs], [13, 6, 26, 74]);
  assert.deepEqual(['lease', 'investigation', 'wait', 'rework', 'review'].map((k) => r.windows[k].unionMs),
    [20, 49, 15, 2, 14]);
  assert.deepEqual([r.unknown, r.open, r.firstVisible, r.registeredAt], [1, [{ kind: 'lease', start: 85 }], 83, 100]);
  const resumed = timingStats({ started: 1, events: [
    { op: 'compare', at: 2, selected: ['a'], reopened: {} },
    { op: 'answer', at: 4, asin: 'a', step: 'blind' },
    { op: 'answer', at: 7, asin: 'a', step: 'pricing', correct: 'pricing', queued: true },
    { op: 'wait', at: 13, asin: 'b', admitted: ['a'] },
    { op: 'resume', at: 14, asin: 'b', comparisonOnly: true },
    { op: 'answer', at: 18, asin: 'a', step: 'blind' },
    { op: 'compare', at: 19, selected: ['b'], reopened: {} },
  ] }, 22);
  assert.deepEqual(['investigation', 'wait', 'rework'].map(k => resumed.windows[k].cumulativeMs), [7, 12, 5]);
});

test('故障原样返回，计时不更新业务问题、不动定稿', async () => {
  using db = progress(':memory:');
  const batch = { started: Date.now(), revision: 17, events: [] };
  db.prepare('INSERT INTO rehearsals VALUES (?,?)').run('demo', JSON.stringify(batch));
  const read = () => JSON.parse(db.prepare('SELECT state FROM rehearsals').get().state);
  const measure = timer(db, 'demo');
  assert.equal(await measure('api', () => 12), 12);
  await assert.rejects(measure('connection', () => { throw Error('offline'); }), /offline/);
  assert.equal(read().revision, 17);
  assert.deepEqual(read().spans.map((s) => s.kind), ['api', 'connection']);
  db.exec("UPDATE rehearsals SET state=json_set(state,'$.final',json('{}'))");
  const frozen = read();
  await measure('model', () => false);
  assert.deepEqual(read(), frozen);
});

test('actual batch spend, later picks and independent owner answers leave the registration frozen', () => {
  using db = progress(':memory:');
  using ledger = memoryLedger();
  const day = '2026-12-24', asin = 'B000000002', id = asin + '-v2';
  const provider = 'sellersprite';
  const receipt = saveReceipt(ledger, day, 'asin_list', {}, {}, { ss_mcp_units: 7 });
  const { attempt } = ledger.prepare('SELECT attempt_id attempt FROM api_request_ledger WHERE rowid=?').get(receipt);
  ledger.exec(`INSERT INTO openai_request_ledger(attempt_id,logical_request_id,status,usage_cost_micros)
    VALUES ('decision','query','completed',3000)`);
  const event = { op: 'compare', display: 'confirmed', origins: [[[1, receipt, false], [2, 9, true]]],
    shown: [asin], selected: [], at: 4 };
  const prior = { id: 'prior', mode: 'selection', events: [event] };
  const save = (batch) => db.prepare('INSERT INTO rehearsals VALUES (?,?)').run(batch.id, JSON.stringify(batch));
  save(prior);
  const batch = { id: 'next', mode: 'selection', started: 10, rules: {}, events: [
    { ...event, at: 14, shown: [asin, 'b', 'c'], origins: [[], [], []], cohort: [[90, false], [91, true], [-1, true]] },
    { ...event, at: 20, selected: [asin], cohort: [[98, false]] },
    { op: 'resume', asin, at: 30 }, { correct: 'pricing', at: 40 }], members: { [asin]: { key: 'distinct' } },
    attempts: [{ ref: { id: receipt, hash: 'initial' }, request: { provider, route: 1 } }],
    dispatches: [{ provider, step: 'discovery', attempt }, { provider: 'luna', step: 'lean-offer', attempt: 'decision' }] };
  const read = { id: receipt, status: 'completed', provider, asin };
  const costs = spending(batch, ledger, [read, read]);
  assert.partialDeepStrictEqual(costs.sellersprite, { attempts: 1, discovery: 7, reused: 1, known: 7 });
  assert.equal(spending({ ...batch, dispatches: undefined }, ledger, []), null);
  const held = spending({ ...batch, dispatches: [{ provider, attempt: 'unknown' }] }, ledger, []);
  assert.partialDeepStrictEqual(held, { sent: null, sellersprite: { held: 1 } });
  const balance = { provider, attempt: 'balance', step: 'balance' };
  const budget = () => spending({ ...batch, dispatches: [balance] }, ledger, []);
  saveReceipt(ledger, day, 'quota_remaining', {}, {}, { attempt_id: balance.attempt,
    status: 'unknown_needs_reconciliation', billing_status: 'unknown_not_exposed' });
  assert.partialDeepStrictEqual(budget(), { balances: 1, sent: 1, sellersprite: { held: 1, known: 0 } });
  ledger.exec("UPDATE api_request_ledger SET status='failed',billing_status='known',ss_mcp_units=2 WHERE attempt_id='balance'");
  assert.partialDeepStrictEqual(budget(), { balances: 1, sellersprite: { known: 2, failed: 1 } });
  ledger.exec("UPDATE api_request_ledger SET ss_mcp_units=0 WHERE attempt_id='balance'");
  assert.partialDeepStrictEqual(budget(), { balances: 1, sent: 1, sellersprite: { attempts: 0, known: 0 } });
  ledger.exec("UPDATE api_request_ledger SET repeat_submission_allowed=1,response_payload_json=NULL,payload_sha256=NULL," +
    "reconciliation_note='Stopped locally before dispatch.' WHERE attempt_id='balance'");
  assert.equal(budget().sent, 0);
  const reopened = { ...batch, members: { [asin]: { key: 'distinct', done: 'pending_value' } },
    events: [batch.events[1], { op: 'answer', step: 'closed', asin, done: 'below_margin', at: 30 },
      { op: 'reconsider', asin, at: 40 },
      { op: 'answer', step: 'closed', asin, done: 'pending_value', at: 60 }] };
  assert.partialDeepStrictEqual(outcomes(db, reopened, 90), { rework: 1, resumptions: 1, resolved: 0, investigations: [] });
  reopened.members[asin].done = 'below_margin';
  reopened.events.push({ ...reopened.events[1], at: 80 });
  assert.equal(outcomes(db, reopened, 90).investigations[0].elapsedMs, 60);
  const card = { asin, id, revision: 6, review: { reviewedAt: 70 } };
  batch.final = { registered: true, hash: 'confirmed', checkedAt: 100, mode: 'selection', batch: batch.id,
    cards: [card], spending: costs, timing: { reviewed: [70], visible: [80] } };
  save(batch);
  const inspect = () => outcomes(db, batch, 90);
  const report = 'confirmed';
  const apply = (source, data) => recordFeedback(db, batch.id, { report, id, revision: 6, source, ...data });
  assert.partialDeepStrictEqual(inspect(), { pursuitUnit: 'card', pursue: null, perPursue: null,
    feedback: { coverage: 0 }, coverage: { byAge: { newcomer: { shown: 1, selected: 1, registered: 1 },
      mature: { shown: 1 }, unknown: { shown: 1 } }, byPool: { fresh: { shown: 2 }, reserve: { selected: 1 } } } });
  const note = { choice: '值得深究' };
  assert.throws(() => apply('a', { ...note, revision: 5 }));
  assert.throws(() => apply('a', { ...note, correction: 'wrong price' }));
  assert.throws(() => apply('a', { choice: 'unknown' }));
  for (const [i, choice] of ['暂时保留', '这次不考虑', '值得深究'].entries()) apply(String(i), { choice });
  assert.equal(apply('2', note).saved, false);
  assert.throws(() => apply('2', { choice: '暂时保留' }), /冲突/);
  const r = inspect();
  assert.equal(r.spending.sent, 2);
  assert.deepEqual(r.coverage.previouslyPassed, [{ asin, batch: 'prior', at: 4 }]);
  assert.equal(r.coverage.byRoute[2], undefined);
  assert.deepEqual([r.investigations[0].elapsedMs, r.rework, r.resumptions], [50, 1, 1]);
  assert.deepEqual(r.milestonesMs, { reviewed: [60], visible: [70], registered: 90 });
  assert.deepEqual(r.perPursue, { sellersprite: 7, sif: 0, luna: 3000 });
  assert.equal(r.feedback.coverage, 1);
  assert.deepEqual(r.perQualified, r.perRegistered);
  assert.equal(outcomes(db, batch, 90, held).perRegistered.sellersprite, null);
  apply('3', { correction: 'supplier claims are not a certificate' });
  assert.equal(inspect().feedback.choices[id], note.choice);
  assert.equal(inspect().perQualified, null);
  assert.equal(inspect().feedback.effort, null);
  assert.equal(db.prepare('SELECT state FROM rehearsals WHERE id=?').get(batch.id).state, JSON.stringify(batch));
});

test('a bound response or charge proves dispatch, a zero-fee settlement alone does not', () => {
  using ledger = memoryLedger();
  const sif = { provider: 'sif', attempt: 'paid' }, luna = { provider: 'luna', attempt: 'model' };
  const count = (...dispatches) => spending({ dispatches, attempts: [], events: [] }, ledger, []);
  saveReceipt(ledger, '2026-12-24', 'ops_get_asin_sales_list', {}, {}, { provider: 'sif', attempt_id: sif.attempt,
    status: 'unknown_needs_reconciliation', billing_status: 'unknown_not_exposed', sif_units: 2,
    response_payload_json: null, payload_sha256: null });
  ledger.exec(`INSERT INTO openai_request_ledger(attempt_id,logical_request_id,status,http_status)
    VALUES ('model','query','pending_recovery',429)`);
  assert.partialDeepStrictEqual(count(sif, sif, luna), { sent: 2, sif: { held: 1, known: 0 }, luna: { held: 1 } });
  ledger.exec("UPDATE openai_request_ledger SET http_status=NULL,status='failed_known',confirmed_zero_charge=1");
  assert.partialDeepStrictEqual(count(luna, sif), { sent: null, luna: { failed: 1, known: 0 } });
  ledger.exec("UPDATE openai_request_ledger SET posted_billed_cents=3,confirmed_zero_charge=0");
  assert.partialDeepStrictEqual(count(luna), { sent: 1, luna: { known: 30000, failed: 1 } });
});
