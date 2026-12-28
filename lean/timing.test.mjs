import test from 'node:test';
import assert from 'node:assert/strict';
import { progress } from './progress.mjs';
import { timingStats, timer } from './timing.mjs';
import { report } from './delivery.mjs';

test('early termination stops elapsed time while the 120-minute observation still matures', () => {
  const minute = 60_000;
  const batch = { started: 1, events: [], members: {}, publication: {}, aborted: { at: 1 + 42 * minute } };
  for (const minutes of [42, 119, 120, 125]) {
    const at = batch.started + minutes * minute;
    const stats = timingStats(batch, at);
    const display = report(batch, { cards: [], pending: [] }, at);
    assert.equal(stats.elapsedMs, 42 * minute);
    assert.equal(stats.validAt120, minutes < 120 ? null : 0);
    assert.equal(stats.validAt120, display.timing.validAt120);
    assert.equal(display.formalDeliveries, 0);
  }
});

test('并行操作按并集计，页面核验、占用、等待和返工分开，未归因及中断不补零', () => {
  const events = [
    { op: 'identify', at: 1 }, { op: 'take', at: 6 }, { op: 'release', at: 25 },
    { op: 'answer', at: 26, step: 'blind' }, { op: 'answer', at: 30, step: 'disputed' },
    { op: 'answer', at: 33, correct: 'pricing', step: 'pricing' },
    { op: 'wait', at: 35 }, { op: 'resume', at: 50 }, { op: 'answer', at: 72, step: 'blind' },
    { op: 'answer', at: 82, step: 'preview' }, { op: 'take', asin: 'other', at: 85 },
  ].map((e) => ({ asin: 'first', ...e }));
  const spans = [
    { kind: 'connection', start: -1, end: 2 }, { kind: 'api', start: 2, end: 9 },
    { kind: 'api', start: 5, end: 10 }, { kind: 'model', start: 8, end: 12 },
    { kind: 'pageCheck', start: 18, end: 19 }, { kind: 'api', start: 32 },
  ];
  const r = timingStats({ started: 0, events, spans, firstVisible: 83, final: { checkedAt: 100 } }, 500);
  assert.deepEqual(r.operations.api, { count: 2, unionMs: 8, cumulativeMs: 12 });
  assert.deepEqual([r.measuredMs, r.overlappingMs, r.coveredWithLeasesMs, r.unattributedMs], [13, 6, 25, 75]);
  assert.deepEqual(['lease', 'investigation', 'wait', 'rework', 'review'].map((k) => r.windows[k].unionMs),
    [19, 49, 15, 2, 14]);
  assert.deepEqual([r.unknown, r.open, r.firstVisible, r.registeredAt], [1, [{ kind: 'lease', start: 85 }], 83, 100]);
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
