import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenAiClient } from '../src/openai/client.mjs';
import { OpenAiBudgetLedger } from '../src/openai/budget-ledger.mjs';
import { executeIdempotentTask } from '../src/openai/idempotent-executor.mjs';
import { decideWithLuna } from './reads.mjs';
import { classification } from './pool.mjs';
import { classify, offerPage, planOffers, receivedOffers, readDecision, supplierOrder } from './luna.mjs';

// Exercise the actual wire validator, reservation and stored receipt with no HTTP or real account.
function example(t, answers) {
  const ledger = new OpenAiBudgetLedger(':memory:');
  t.after(() => ledger.close());
  ledger.configurePolicy({ enabled: true, autoRechargeOffConfirmed: true, hardMonthlyLimitConfirmed: true });
  const calls = [];
  const client = new OpenAiClient({
    ledger,
    testMode: true,
    fetchImpl: async (url, { body }) => {
      assert.equal(url, 'https://api.openai.com/v1/decisions');
      calls.push(JSON.parse(body));
      if (!answers) throw Error('interrupted');
      return Response.json({ model: 'gpt-6-luna', answers, usage: { input_tokens: 1000, output_tokens: 22 } });
    },
  });
  return { db: ledger.db, client, calls, run: (task) => executeIdempotentTask({ client, ...task }) };
}

const item = { asin: 'B000000001', title: 'Two-piece press', price: 40, sales: 10 };
const term = { keyword: 'book press', context: 'bookbinding' };
const uses = ['bookbinding', 'crafts'];
const spec = { asin: item.asin, version: 1, description: item.title, components: [{ id: 'press', perSet: 1 }] };
const grant = { mode: 'authorized', fixture: true, deadline: Number.MAX_SAFE_INTEGER, check: () => true };

test('semantic classification is stable across route, ranking and price, bound to exact questions and paid receipt', async (t) => {
  const task = classify(classification([item, term], {}), uses);
  const repeat = classify(classification([term, { ...item, price: 70, route: 5, sales: 30 }], {}), uses);
  assert.equal(task.logicalRequestId, repeat.logicalRequestId);
  const source = example(t, [
    { name: 'q1', type: 'refusal', refusal: 'insufficient information' },
    {
      name: 'q0',
      type: 'choice',
      choice: 'g0',
      confidence: 0.3,
      probabilities: [
        { value: 'g0', probability: 0.3 },
        { value: 'g1', probability: 0.25 },
      ],
    },
  ]);
  const { attempt_id: id } = await source.run(task);
  assert.equal(source.client.ledger.getAttemptById(id).usage_cost_micros, 111);
  assert.deepEqual(source.calls[0], task.request);
  assert.equal((await source.run(repeat)).attempt_id, id);
  assert.equal(source.calls.length, 1);
  const rows = readDecision(source.db, JSON.parse(JSON.stringify(task)), id);
  assert.deepEqual(await decideWithLuna(source.client, repeat, grant), rows);
  assert.equal(source.calls.length, 1);
  assert.deepEqual(
    rows.map((row) => row.use),
    ['bookbinding', 'unknown']
  );
  assert.equal(rows.length, 2);
  const changed = structuredClone(task);
  changed.request.questions[0].choices[0].description = 'unrelated';
  assert.throws(() => readDecision(source.db, changed, id));
  source.db.prepare("UPDATE openai_request_ledger SET raw_receipt_json='{}'").run();
  assert.throws(() => readDecision(source.db, task, id));
});

test('page registration retains unsubmitted rows and original position 59 without needing a decision', async (t) => {
  const offers = Array.from({ length: 59 }, (_, i) => ({ offer: 999 - i, loaded: true }));
  offers[1] = { offer: 998, loaded: false, thumbnail: 'not available', sent: true, inspected: true };
  offers[2] = { offer: 997 };
  offers[58] = { offer: '10000000000000000059', loaded: true, title: 'rear kit' };
  const page = offerPage(offers);
  assert.equal(page.rows.length, 59);
  assert.deepEqual(page.rows[1], { offer: '998', position: 2, seen: true, loaded: false, sent: false, inspected: false });
  assert.equal(page.rows[2].loaded, null);
  assert.equal(page.rows[58].title, 'rear kit');
  assert.equal(page.select().length, 58);
  assert.throws(() => page.select([2]));
  assert.throws(() => page.select([60]));
  assert.throws(() => page.select([3, 3]));
  assert.equal(supplierOrder(spec, page.select([])), null);
  const task = supplierOrder(spec, page.select([59, 3, 1]));
  assert.equal(task.request.questions.length, 3);
  const source = example(t, [
    { name: 'q2', type: 'choice', choice: 'g0' },
    { name: 'q1', type: 'refusal', refusal: 'unknown' },
    { name: 'q0', type: 'choice', choice: 'g0' },
  ]);
  const { attempt_id: id } = await source.run(task);
  assert.deepEqual(
    readDecision(source.db, task, id).map(({ key, position, use }) => [key, position, use]),
    [['999', 1, 'inspect first'], [offers[58].offer, 59, 'inspect first'], ['997', 3, 'unknown']]
  );
  assert.ok(page.rows.every((row) => row.seen && !row.sent && !row.inspected));
  const registered = planOffers({ spec }, { offers, positions: [59, 3, 1], reason: 'identify kit' }, true);
  assert.throws(() => receivedOffers(source.db, registered.order, registered.page, 'foreign'));
  receivedOffers(source.db, registered.order, registered.page, id);
  assert.deepEqual(registered.page.rows.filter((row) => row.sent).map((row) => row.position), [1, 3, 59]);
  assert.equal(registered.page.rows[2].advice, 'unknown');
  assert.equal(registered.page.rows[58].inspected, false);
  assert.throws(() => readDecision(source.db, { ...task, positions: [59, 1, 1] }, id));
});

test('registration checks real offer numbers and unique page positions independently of model limits', () => {
  const repeat = [{ offer: '001', position: 59 }, { offer: '001', position: 1 }];
  assert.deepEqual(offerPage(repeat).rows.map((row) => row.position), [1, 59]);
  assert.throws(() => supplierOrder(spec, repeat));
  for (const offer of [null, 'abc', '0', 0, -1, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => offerPage([{ offer }]));
  for (const position of [null, 0, 1.5, '1'])
    assert.throws(() => offerPage([{ offer: '101', position }]));
  assert.throws(() => offerPage([{ offer: '101' }, { offer: '102', position: 1 }]));
  assert.throws(() => supplierOrder(spec, [{ offer: '101', loaded: false }]));
});

test('offer page binds images and spec, keeps order within each grade and labels shared sources', async (t) => {
  const thumbnail =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const other =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const offers = [
    { offer: '900', factory: 'factory-one', title: 'kit', thumbnail },
    { offer: '200', factory: 'factory-one', title: 'alternate' },
    { offer: '300', factory: 'factory-two', title: 'kit' },
    { offer: '100', title: 'other', thumbnail: other },
  ];
  const page = offerPage(offers);
  assert.ok(!JSON.stringify(page.rows).includes('base64'));
  const { page: registered, order } = planOffers({ spec }, { offers });
  assert.equal(order, false);
  assert.throws(() => planOffers({ spec }, { offers }, true), /具体问题/);
  const card = { spec, offerPages: [registered] };
  assert.throws(() => planOffers(card, { page: registered.key }), /原缩略图/);
  assert.throws(() => planOffers(card, { page: registered.key, offers: offers.map(({ thumbnail, ...row }) => row) }));
  const task = supplierOrder(spec, page.select());
  assert.equal(planOffers(card, { page: registered.key, offers, reason: 'kit contents' }, true).order.logicalRequestId, task.logicalRequestId);
  const answers = ['g2', 'g0', 'g1', 'g0'].map((choice, i) => ({ type: 'choice', name: 'q' + i, choice }));
  const source = example(t, answers.reverse());
  const { attempt_id: id, logical_request_id: logical } = await source.run(task);
  assert.equal(logical, task.logicalRequestId);
  assert.deepEqual(supplierOrder(spec, page.select().toReversed()), task);
  const reordered = supplierOrder(spec, offers.toReversed());
  assert.equal(reordered.logicalRequestId, task.logicalRequestId);
  const replay = await decideWithLuna(source.client, reordered, { ...grant, card: { step: 'sourcing' } });
  assert.ok(replay.every((row) => row.ref === id));
  assert.equal(source.calls.length, 1);
  const [wire] = source.calls;
  assert.deepEqual(wire, task.request);
  const content = wire.input[0].content;
  const entries = content.find((part) => part.type === 'input_json').data.entries;
  const images = content.filter((part) => part.type === 'input_image');
  assert.deepEqual(
    entries.filter((row) => row.input.thumbnail).map(({ key, input }) => [key, images[input.thumbnail - 1].image_url]),
    [['100', other], ['900', thumbnail]]
  );
  assert.equal(JSON.stringify(entries).includes('factory-one'), false);
  assert.deepEqual(
    readDecision(source.db, task, id).map((row) => [row.key, row.source]),
    [['900', 1], ['200', 1], ['300', 2], ['100', null]]
  );
  assert.deepEqual(
    replay.map(({ key, position }) => [key, position]),
    [['200', 3], ['900', 4], ['300', 2], ['100', 1]]
  );
  const unconfirmed = supplierOrder(
    spec,
    offers.map(({ factory, ...offer }) => offer)
  );
  assert.deepEqual(
    readDecision(source.db, unconfirmed, id).map((row) => row.key),
    ['900', '200', '300', '100']
  );
  assert.throws(() => readDecision(source.db, supplierOrder({ ...spec, version: 2 }, offers), id));
  assert.throws(() => supplierOrder(spec, [{ offer: '101', thumbnail: 'https://example.com/unbound.jpg' }]));
  source.db.exec("UPDATE openai_private_payloads SET raw_bytes=x'00'");
  assert.throws(() => readDecision(source.db, task, id), /原始回执/);
});

test('completed refusals keep candidates unknown and pending calls are never retried', async (t) => {
  const task = classify(classification([item], {}), uses);
  const refused = example(t, [{ name: 'q0', type: 'refusal', refusal: 'unknown' }]);
  const { attempt_id: id } = await refused.run(task);
  assert.equal(readDecision(refused.db, task, id)[0].use, 'unknown');
  const pending = example(t);
  await assert.rejects(pending.run(task));
  const held = await pending.run(task);
  assert.equal(held.status, 'pending_recovery');
  assert.equal(pending.calls.length, 1);
  assert.throws(() => readDecision(pending.db, task, held.attempt_id));
});

test('an invalid grant, altered model or secret never reaches the wire, private echoes are not stored', async (t) => {
  const task = classify(classification([item], {}), uses);
  const source = example(t, [{ name: 'q0', type: 'choice', choice: 'g0', detail: 'private@example.test' }]);
  const { ledger } = source.client;
  assert.throws(() => new OpenAiClient({ ledger, testMode: true, fetchImpl: globalThis.fetch }));
  await assert.rejects(source.run({ ...task, policy: { authorize: () => false } }), { code: 'NOT_AUTHORIZED' });
  await assert.rejects(source.run({ ...task, policy: { maxRetries: 1 } }));
  await assert.rejects(source.run({ ...task, request: { ...task.request, model: 'gpt-6.3-astra' } }));
  assert.throws(() => classify([{ key: 'one', input: { api_key: 'forbidden' } }], uses));
  assert.equal(source.calls.length, 0);
  await assert.rejects(source.run(task), { code: 'PENDING_RECOVERY' });
  assert.equal(ledger.getMonthlySummary().active_attempt_count, 1);
  assert.equal(source.db.prepare('SELECT count(*) n FROM openai_private_payloads').get().n, 0);
  assert.equal(source.db.prepare('SELECT raw_receipt_json FROM openai_request_ledger').get().raw_receipt_json, null);
});

test('empty delta needs no request, repeated keys and impossible wire sizes stop before dispatch', () => {
  assert.equal(classify([], []), null);
  assert.equal(supplierOrder(spec, []), null);
  const [row] = classification([item], {});
  assert.throws(() => classify([row, row], uses));
  assert.throws(() => classify([row], ['unknown']));
  assert.throws(() =>
    classify(
      [row],
      Array.from({ length: 32 }, (_, i) => 'use' + i)
    )
  );
  assert.throws(() => classify(classification([{ ...item, title: '书'.repeat(90000) }], {}), uses));
});
