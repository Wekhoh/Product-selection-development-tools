import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempDisposableSync } from 'node:fs';
import { backup } from 'node:sqlite';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { requestUS } from './domestic-us.mjs';
import { lookup, pending } from './locks.mjs';
import { readForStep, readBatch, readGroup, refreshBalances } from './reads.mjs';
import { get, progress } from './progress.mjs';
import { researchStatus } from './assessment.mjs';
import { comparisonTask } from './comparison.mjs';
import { digest, receipt, spReadStatus, unlistedTrend, discardedMeter } from './receipts.mjs';
import { restrictionFacts } from './fees/evidence.mjs';
import { immediateClient, isolatedHost, memoryStore, mockClient, saveReceipt } from './ledger.fixture.mjs';
import { authorize, batchStatus, dispatchGrant, displayReport, inspectPage, openBatch, schedule } from './batch.mjs';
import { connectLocalMcp } from './local-mcp.mjs';
import { inspectMcpReceiptBilling, isPayloadUpstreamFailure, unwrapMcpEnvelope } from '../src/adapters/mcp-envelope.mjs';
import { selectionStep } from './host.mjs';
import { library } from './workbench/server.mjs';

const day = '2026-12-26';
const permit = { day, mode: 'authorized', check: () => true, fixture: true, deadline: Date.now() + 120 * 60_000 };

test('an action, a fixture or a test worker cannot authorize the production host', async () => {
  await assert.rejects(selectionStep(null, { ...permit, op: 'start' }), /正式授权/);
  await assert.rejects(selectionStep(permit, { op: 'start' }), /正式授权/);
  await assert.rejects(selectionStep({ ...permit, fixture: false, check: () => false }, { op: 'start' }), /正式授权/);
});

test('selectionStep keeps grouped connections through reply, independent closeout and scoped discovery recovery', () => {
  using folder = mkdtempDisposableSync(resolve(tmpdir(), 'selection-host-'));
  isolatedHost(folder.path)(['lean/host.fixture.mjs']);
});

function setup(t, remaining = 1) {
  const store = memoryStore();
  t.after(() => store.close());
  if (remaining != null) saveReceipt(store.db, day, 'quota_remaining', {}, { remainingUnits: remaining });
  return store;
}

const chargedPage = (items = [], page = { cursor: 0 }) => ({
  items, page, dataMode: 'NEAR_30_DAYS', billing: { chargedUnits: 1 },
});

test('two exact free quota reads on the existing store, never a billed or uncertain retry', async (t) => {
  const store = setup(t, null);
  const client = immediateClient((tool, params) => {
    if (tool === 'query_quota') {
      assert.deepEqual(params.returnFields, ['remainingTotal', 'costThisCall']);
      return { remainingTotal: 5, costThisCall: 0 };
    }
    assert.deepEqual(params, {});
    return { structuredContent: { remainingUnits: 7 }, content: [{ type: 'text', text: '{"remainingUnits":7}' }] };
  });
  let opens = 0;
  const read = () => refreshBalances(store, () => { opens++; return client; }, permit);
  assert.equal((await read()).sellersprite.net, 7);
  assert.equal((await read()).sif.net, 5);
  assert.deepEqual(client.sent, ['quota_remaining', 'query_quota']);
  assert.equal(opens, 1);
  const later = { ...permit, day: '2026-12-27' };
  const billed = immediateClient(() => ({ remainingUnits: 8, billing: { chargedUnits: 1 } }));
  await assert.rejects(refreshBalances(store, billed, later), /未明/);
  await assert.rejects(refreshBalances(store, billed, later), /占用/);
  assert.equal(billed.sent.length, 1);
  assert.equal(store.db.prepare('SELECT count(*) n FROM api_request_ledger').get().n, 3);
});

test('only concordant native meters settle discarded pages as failures, never as product evidence', async (t) => {
  const store = setup(t, 20);
  const payload = { items: [{ contact_name: 'never retain' }], page: { cursor: 0 }, dataMode: 'NEAR_30_DAYS', dataMonth: null };
  const billing = { chargedUnits: 1, remainingUnits: 19, requestId: '00000000-0000-0000-0000-000000000000' };
  const block = part => ({ type: 'text', text: JSON.stringify(part) });
  const raw = { isError: false, structuredContent: { ...payload, billing }, content: [block(payload), block({ billing })] };
  for (const altered of [
    { ...raw, isError: true }, { ...raw, content: [block(payload)] },
    ...[{ chargedUnits: 0 }, { requestId: 'another' }, { remainingUnits: 17 }].map(change =>
      ({ ...raw, content: [block(payload), block({ billing: { ...billing, ...change } })] })),
  ]) assert.equal(discardedMeter(altered), undefined);
  for (const delta of [{}, { remainingUnits: 18 }, { requestId: 'different' }, { chargedUnits: 2 }]) {
    const body = { ...payload, _billing: { ...billing, ...delta } };
    const copy = { ...raw, structuredContent: { ...body, billing }, content: [block(body), block({ billing })] };
    assert.equal(!!discardedMeter(copy), !Object.keys(delta).length);
  }
  const req = requestUS({ asOf: day, route: 3 });
  const client = immediateClient(() => raw);
  const result = await readForStep(store, client, req, permit);
  assert.equal(result.status, 'failed');
  const row = store.db.prepare('SELECT * FROM api_request_ledger WHERE rowid=?').get(result.id);
  assert.deepEqual([row.status, row.billing_status, row.ss_mcp_units, row.repeat_submission_allowed,
    row.unknown_reserved_ss_mcp_units, row.response_payload_json, row.payload_sha256],
    ['failed', 'known', 1, 0, 0, null, digest(raw)]);
  assert.match(row.reconciliation_note, /Withheld personal-data\. Matched meter/);
  assert.equal(JSON.stringify(row).includes('never retain'), false);
  assert.throws(() => receipt(store.db, result.id, 'asin_list'), /未成功/);
  assert.equal((await readForStep(store, client, req, permit)).status, 'held');
  assert.equal(client.sent.length, 1);

  // Same evidence rule for case data, including explicit zero units.
  const f = groupFixture(t);
  const zero = { ...billing, chargedUnits: 0 };
  const discarded = { ...raw, structuredContent: { ...payload, billing: zero }, content: [block(payload), block({ billing: zero })] };
  const rows = await f.run(f.input(f.detail, ordinary('tray'), f.detail),
    () => immediateClient(tool => tool === 'asin_detail' ? discarded : { items: [], billing }));
  assert.deepEqual(rows.map(r => r.status), ['failed', 'reuse', 'held']);
  assert.equal(rows[0].id, rows[2].id);
  assert.equal(f.status().pendingRequests.length, 0);
  assert.equal(pending(f.store.db).sellersprite.net, 4);
});

test('a withheld discovery receipt can bind one distinct free reading, never a second business call', async (t) => {
  const store = setup(t, 10);
  const req = requestUS({ asOf: day, route: 3 });
  const withheld = { billing: { chargedUnits: 1 }, items: [{ contact_name: 'private sample' }] };
  const client = immediateClient(tool => {
    if (tool === 'asin_list') return withheld;
    assert.equal(tool, 'quota_remaining');
    return { structuredContent: { remainingUnits: 9, billing: { chargedUnits: 0 } } };
  });
  await assert.rejects(readForStep(store, client, req, permit), /未明/);
  const row = store.db.prepare('SELECT rowid, * FROM api_request_ledger WHERE tool_name=?').get('asin_list');
  assert.deepEqual([row.response_payload_json, row.payload_sha256, row.ss_mcp_units, row.unknown_reserved_ss_mcp_units],
    [null, digest(withheld), 1, 1]);
  const balanceAfter = { anchor: 1, receipt: row.rowid, requestKey: row.logical_request_key, hash: row.payload_sha256 };
  const check = (patch) => refreshBalances(store, client, { ...permit, balanceAfter: { ...balanceAfter, ...patch } });
  await assert.rejects(check({ hash: 'a'.repeat(64) }), /原件/);
  await assert.rejects(check({ anchor: 0 }), /起点/);
  assert.equal((await check()).sellersprite.remaining, 9);
  await assert.rejects(check(), /起点/);
  assert.equal((await readForStep(store, client, req, permit)).status, 'held');
  assert.deepEqual(client.sent, ['asin_list', 'quota_remaining']);
  assert.deepEqual(store.db.prepare('SELECT rowid,* FROM api_request_ledger WHERE rowid=?').get(row.rowid), row);
});

test('actual store reserves before dispatch, one slot, no retry after uncertainty or across a cutoff', async (t) => {
  const store = setup(t);
  const request = requestUS({ asOf: day });
  const finish = Promise.withResolvers();
  const client = immediateClient(() => {
    assert.equal(pending(store.db).sellersprite.net, 0);
    return finish.promise;
  });
  const inflight = readForStep(store, client, request, permit);
  assert.equal((await readForStep(store, client, request, permit)).status, 'held');
  assert.equal((await readForStep(store, client, requestUS({ asOf: day, group: 'B' }), permit)).status, 'paused');
  finish.resolve({ items: [] });
  await assert.rejects(inflight, /未明/);
  const next = '2026-12-27';
  assert.equal((await readForStep(store, client, { ...request, asOf: next }, { ...permit, day: next })).status, 'held');
  assert.equal(client.sent.length, 1);
});

test('same receipt is reused, unsupported or early research does not enter the ledger', async (t) => {
  const store = setup(t, 3);
  const request = requestUS({ asOf: day });
  const client = immediateClient(() => chargedPage());
  const read = (grant, order = request, card) => readForStep(store, client, order, grant, card);
  await assert.rejects(read({ ...permit, deadline: 1 }), /停机/);
  await assert.rejects(
    read(permit, { ...request, tool: 'keyword_google_trend' }, { step: 'sourcing', asOf: day }),
    /步骤/
  );
  const first = await read(permit);
  const second = await read(permit);
  assert.equal(first.id, second.id);
  assert.equal(client.sent.length, 1);
  assert.equal(pending(store.db).sellersprite.net, 2);
  let checks = 0;
  await assert.rejects(read({ ...permit, check: () => ++checks === 1 }, requestUS({ asOf: day, group: 'B' })), /停机/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM api_request_ledger').get().n, 2);
});

test('card price, supplier cost and research reads persist in the existing schema in that order', async (t) => {
  const store = setup(t, 4);
  const asin = 'B000000001';
  const card = { step: 'pricing', asin, asOf: day, pages: [], target: { asin } };
  const client = immediateClient(() => chargedPage());
  const read = (tool, params) => readForStep(store, client,
    { provider: 'sellersprite', tool, params: { marketplace: 'US', ...params } }, permit, card);
  const params = ordinary('tray').params;
  card.mode = 'selection';
  await assert.rejects(read('keepa_trend', { asin }), /先核准/);
  card.access = { status: 'prohibited' };
  await assert.rejects(read('asin_list', params), /先核准/);
  card.access = { status: 'brand_only' };
  const market = await read('asin_list', params);
  await assert.rejects(read('asin_list', { ...params, launchdatefrom: '2026-12-01' }), /步骤/);
  await assert.rejects(read('asin_list', { ...params, price: { min: 29.99 } }), /步骤/);
  assert.equal((await read('asin_list', params)).id, market.id);
  const own = () => read('keepa_trend', { asin });
  const rate = () => read('category_demand_report', { categoryId: '12:34', days: 365 });
  for (const availableDate of [null, '2026-12-27', '2026-09-27']) {
    card.target.availableDate = availableDate;
    assert.equal((await own()).status, 'not_sent');
  }
  card.target.availableDate = '2026-09-27T01:00:00+08:00';
  const mature = await own();
  assert.equal(mature.status, 'reuse');
  assert.equal((await rate()).status, 'not_sent');
  card.step = 'sourcing';
  card.prices = { target: null, options: [{ kind: 'competitor', saleUsd: 29.99 }] };
  assert.equal((await rate()).status, 'not_sent');
  card.terms = { package: { asin, version: 1, cm: [20, 16, 6], kg: 1, source: 'owner_confirmed_sample', evidence: 'tray' } };
  card.version = 1;
  card.spec = { asin, version: 1 };
  card.quoteInputs = [{ receipt: { sha256: 'synthetic' }, selection: { grade: 'red' } }];
  assert.equal((await rate()).status, 'not_sent');
  card.quoteInputs[0].selection.grade = 'green';
  const returns = await rate();
  assert.equal(returns.status, 'reuse');
  card.step = 'pricing';
  card.prices = null;
  card.target.availableDate = null;
  assert.equal((await own()).id, mature.id);
  assert.equal((await rate()).id, returns.id);
  card.step = 'research';
  card.supply = { action: 'continue' };
  card.scenarios = [{ saleUsd: 40, margin: 0.32, meetsFloor: true }];
  assert.equal(
    (await read('keyword_asin_list', { asins: [asin], variationScope: 'CURRENT', dataRange: 'LAST_30_DAYS' })).status,
    'reuse'
  );
  assert.equal(pending(store.db).sellersprite.net, 0);
});

test('only an explicitly incomplete empty review page unlocks one follow-up before billing', async (t) => {
  const store = setup(t, 4);
  const client = immediateClient((_tool, _params, call) => ({
    reviews: [], allStarsDone: call === 1, billing: { chargedUnits: 1 },
  }));
  const tool = 'asin_review_list';
  for (const [i, asin] of ['B000000001', 'B000000002'].entries()) {
    const card = {
      asin,
      asOf: day,
      step: 'research',
      supply: { action: 'continue' },
      scenarios: [{ saleUsd: 40, margin: 0.32, meetsFloor: true }],
      target: { parent: 'P00000000' + i },
      reads: [],
    };
    const grant = { ...permit, recordRead: (id) => card.reads.push({ id, tool, step: card.step }) };
    const read = child => readForStep(store, client, {
      provider: 'sellersprite', tool, params: { marketplace: 'US', star: [1, 2, 3], asin: child, size: 20 },
    }, grant, card);
    await read(asin);
    if (i) await read(card.target.parent);
    else await assert.rejects(read(card.target.parent), /评论补查/);
  }
  assert.equal(client.sent.length, 3);
  assert.equal(pending(store.db).sellersprite.net, 1);
});

function sampleBatch(t, id, units, slots = 1, target = 2) {
  const store = setup(t, units);
  const db = progress(':memory:');
  t.after(() => db.close());
  const grant = { ...permit, batch: id, slots, target };
  const batch = openBatch(db, { id, asOf: day, target, slots, started: Date.now(), deadline: grant.deadline });
  const status = (input) => batchStatus(db, store.db, id, input);
  const act = (op, fields) => status({ question: status().question, op, ...fields });
  const read = (client, fields) => readBatch(db, store, client, id, { question: status().question, ...fields }, grant);
  return { db, store, grant, batch, status, act, read };
}

test('persist request before reading, concurrent unrelated progress and exact receive after reconnect', async (t) => {
  const { read, status } = sampleBatch(t, 'memory', 4);
  const reply = Promise.withResolvers();
  const client = immediateClient(() => reply.promise);
  const input = { question: status().question, route: 1 };
  const pending = read(client, input);
  const waiting = status();
  assert.equal(waiting.pendingRequests[0].status, 'requested');
  await assert.rejects(read(client, input), /问题/);
  const other = status({ question: waiting.question, op: 'observe', route: 3 });
  assert.throws(
    () => status({ question: other.question, op: 'receive', key: waiting.pendingRequests[0].key }),
    /不能重发/
  );
  reply.resolve(chargedPage());
  const { key } = await pending;
  const done = status({ question: waiting.question, op: 'receive', key });
  assert.equal(done.coverage['1:A'], 'empty');
  assert.equal(done.coverage['3:A'], 'absent');
  assert.equal(done.pendingRequests.length, 0);
  client.supports = () => false;
  const optional = await read(client, { question: done.question, route: 5, index: 0 });
  assert.equal(optional.status, 'unavailable');
  assert.equal(status().coverage['5:0'], 'unavailable');
  assert.equal(status().pendingRequests.length, 0);
  assert.equal(status().action, 'discover');
  assert.equal(client.sent.length, 1);
});

test('a queued seller call sees a later stop before HTTP. An altered grant cannot reach any transport', async (t) => {
  const { store, db, grant, batch, status, read, act } = sampleBatch(t, 'queue', 4);
  for (const change of [
    { target: 5 },
    { slots: 2 },
    { day: '2026-12-25' },
    { rules: { minimum: 45 } },
    { deadline: grant.deadline - 1 },
  ]) {
    assert.throws(() => authorize(db, store.db, batch, { ...grant, fixture: false, ...change }), /权限已变化/);
  }
  const methods = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { method, id, params } = JSON.parse(options.body);
    methods.push(method);
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    const result =
      method === 'initialize'
        ? { serverInfo: { name: 'offline' }, protocolVersion: params.protocolVersion }
        : {
            tools: [
              { name: 'asin_detail', inputSchema: { properties: { asins: { type: 'array' } } } },
              { name: 'asin_list', inputSchema: {} },
            ],
          };
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  const client = await connectLocalMcp(['sellersprite'], () => ({
    sellersprite: {
      url: 'https://mcp.sellersprite.com/v2/mcp',
      http_headers: { 'secret-key': 'offline' },
    },
  }));
  t.after(() => client.close());
  const queued = read(client, { route: 1 });
  assert.equal(status().pendingRequests.length, 1);
  act('pause', { reason: 'owner stop' });
  await assert.rejects(queued, /dispatch stopped/);
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/list']);
  assert.equal(pending(store.db).sellersprite.net, 4);
});

test('a charged but truncated reply closes the page and keeps billing and the original', async (t) => {
  const id = 'truncated';
  const { store, db, read, act } = sampleBatch(t, id, 4);
  const client = immediateClient(() => chargedPage([], { truncated: true, cursor: 0 }));
  const received = await read(client, { route: 1 });
  const inspect = () => inspectPage(db, store.db, id, { key: received.key });
  assert.equal(inspect().status, 'unusable');
  const plan = act('receive', { key: received.key });
  assert.equal(plan.pendingRequests.length, 0);
  assert.equal(plan.coverage['1:A'], 'unusable');
  assert.equal(inspect().ref.id, received.id);
  assert.match(inspect().issues[0], /截断/);
  assert.equal(pending(store.db).sellersprite.net, 3);
  assert.equal(client.sent.length, 1);
});

const ordinary = (keyword, size = 100) => ({ provider: 'sellersprite', tool: 'asin_list',
  params: { marketplace: 'US', keyword, orderField: 'total_units', desc: true, page: { size, cursor: 0 } } });

const tray = (asin, availableDate = '2026-11-15') => ({
  asin, title: 'tray', price: 35, monthlySales: 100, monthlySalesScope: 'representative_variant',
  bestSellingVariant: true, reviewCount: 4, availableDate,
});

const traySpec = { text: 'tray', description: 'tray', buyerNeed: 'carry drinks', core: 'tray with rim',
  components: [{ id: 'tray', perSet: 1 }], reason: 'one' };

function identifyTrays(act, seen, selected, beforeSpec) {
  act('compare', { display: seen.display, shown: seen.choices.map((c) => c.row.asin), selected, reason: 'different kits' });
  for (const asin of selected) {
    const { id, question } = act('identify', { asin }).tasks.find((t) => t.asin === asin);
    if (!beforeSpec) act('answer', { asin, answer: { id, question, ...traySpec } });
  }
}

test('two active products reuse the same page. A new ban also stops an already assigned product', async (t) => {
  const asin = 'B000000001', other = 'B000000002';
  const { status, act, read } = sampleBatch(t, 'keywords', 8, 2);
  const origin = { ...tray(asin), reviewCount: 1 };
  const page = (items) => chargedPage(items, { cursor: 0, hasMore: false });
  const slow = Promise.withResolvers();
  const client = immediateClient((_tool, _params, call) => {
    if (call === 1) return page([origin, { ...origin, asin: other }]);
    if (call === 2) return slow.promise;
    if (call === 5) return page([{ ...origin, rating: 3.9 }]);
    return page([]);
  });
  const discovery = await read(client, { route: 1 });
  identifyTrays(act, act('receive', { key: discovery.key }), [asin, other]);
  const query = (keyword, gap, size, child = asin) => {
    const cardQuestion = status().tasks.find((row) => row.asin === child)?.question;
    return read(client, { asin: child, cardQuestion, request: { ...ordinary(keyword, size), gap } });
  };
  const first = query('tray');
  const waiting = status().pendingRequests[0];
  assert.equal(waiting.asin, asin);
  assert.equal(waiting.status, 'requested');
  assert.equal((await query(' TRAY ', null, 20)).status, 'held');
  slow.resolve(page([]));
  assert.equal((await first).id, waiting.id);
  assert.equal(status().reads[0].status, 'completed');
  assert.equal((await query('tray', null, 60)).id, waiting.id);
  assert.equal((await query('tray', null, 20, other)).id, waiting.id);
  assert.equal(client.sent.length, 2);
  await query('caddy');
  await assert.rejects(query('organizer'), /补第三词/);
  assert.equal(client.sent.length, 3);
  await query('organizer', { kind: 'unidentified', source: 'listing', reason: 'no target or confirmed peers' });
  await assert.rejects(query('holder'), /用尽/);
  assert.equal(client.sent.length, 4);
  assert.equal(status().reads.length, 4);
  assert.equal(status().pendingRequests.length, 0);
  const again = await read(client, { route: 3 });
  act('receive', {
    key: again.key,
    decisions: { [asin]: { exclude: '禁售', quote: 'tray', reason: 'known exclusion' } },
  });
  assert.deepEqual(status().tasks.map((row) => row.asin), [other]);
  await assert.rejects(query('second'), /问题/);
  assert.equal(client.sent.length, 5);
});

function groupFixture(t, units = 5, slots = 2, group = 'A', beforeSpec = false, target = slots) {
  const id = 'same-group', asin = 'B000000001', second = 'B000000002';
  const { db, store, grant, status, act } = sampleBatch(t, id, units, slots, target);
  const children = Array.from({ length: target }, (_, i) => 'B00000000' + (i + 1));
  const availableDate = group === 'D' ? '2026-09-26' : '2026-11-15';
  saveReceipt(store.db, day, 'asin_list', requestUS({ asOf: day, group }).params, {
    items: children.map(asin => ({ ...tray(asin, availableDate), monthlySales: 300 })),
    dataMode: 'NEAR_30_DAYS', page: { cursor: 0, hasMore: false },
  });
  identifyTrays(act, act('observe', { route: 1, group }), children.slice(0, slots), beforeSpec);
  const task = (asin) => status().tasks.find((r) => r.asin === asin);
  const catalog = { provider: 'sp_api', tool: 'sp_api_read_only', params: { region: 'NA',
    endpoint: 'catalogItems_getCatalogItem', parameters: { asin, marketplaceIds: ['ATVPDKIKX0DER'] } } };
  const history = (asin) => ({ provider: 'sellersprite', tool: 'keepa_trend', params: { asin, marketplace: 'US' } });
  const detail = { provider: 'sellersprite', tool: 'asin_detail', params: { marketplace: 'US', asins: [asin] } };
  const demand = { provider: 'sellersprite', tool: 'category_demand_report', params: {
    categoryId: '12:34', days: 365, marketplace: 'US',
  } };
  const input = (...requests) => {
    const { question, tasks } = status();
    const items = requests.map(request => {
      const subject = request.params?.asin ?? request.params?.parameters?.asin;
      const child = children.includes(subject) ? subject : asin;
      return { asin: child, cardQuestion: tasks.find(row => row.asin === child).question, request };
    });
    return { op: 'reads', question, items };
  };
  const run = (input, connect) => readGroup(db, store, id, input, grant, connect);
  const card = () => get(db, task(asin).id, store.db);
  const answer = (fields, child = asin) => {
    const { id, question } = task(child);
    return act('answer', { asin: child, answer: { id, question, ...fields } });
  };
  const closeStopped = (receipt, at) => {
    const { question } = status();
    const approval = { question, receipt };
    return batchStatus(db, store.db, id, { op: 'closeStopped', ...approval, reason: 'no deliveries' },
      at, undefined, { ...permit, closeStopped: approval });
  };
  return { db, store, grant, children, asin, second, status, act, task, card, answer, closeStopped,
    input, run, catalog, history, demand, detail, availableDate };
}

function savedHistory(store, params, availableDate, price) {
  return saveReceipt(store.db, day, 'keepa_trend', params, {
    asin: params.asin, ts: [availableDate, day].map(date => Date.parse(date) / 1000), series: { buybox: [price, price] },
  });
}

function sourceFirst({ store, asin, answer, task, availableDate }) {
  const id = savedHistory(store, { asin }, availableDate, 35);
  const page = saveReceipt(store.db, day, 'asin_list',
    { keyword: 'tray', desc: true, orderfield: 'total_units', page: { size: 100, cursor: '0' } }, { items: [] });
  answer({
    records: { [asin]: id }, pages: [page], comparables: [], packaging: [],
    reason: 'single kit', singleTerm: 'only sourced name',
    terms: { package: { source: 'owner_confirmed_sample', asin, version: task(asin).version,
      kg: 0.4, cm: [20, 12, 4], evidence: 'synthetic measurement' } },
  });
}

function enterResearch({ db, asin, task }) {
  db.prepare("UPDATE cases SET state=json_set(state,'$.step','research','$.supply',json(?),'$.scenarios',json(?)) WHERE id=?")
    .run(JSON.stringify({ action: 'continue' }), JSON.stringify([{ saleUsd: 40, margin: 0.32, meetsFloor: true }]), task(asin).id);
}

test('a revised kit explicitly adopts the same bid and exposure receipts once and locks its choices', async (t) => {
  const f = groupFixture(t);
  const { db, store, asin, second, task, input, run, answer, status } = f;
  const items = [asin, second].map((asin) => ({ asin, title: 'tray', monthlySales: 100, reviewCount: 5,
    bestSellingVariant: true, monthlySalesScope: 'representative_variant', availableDate: '2026-11-15' }));
  const pages = ['tray', 'stand'].map((keyword) => saveReceipt(store.db, day, 'asin_list',
    { keyword, desc: true, orderfield: 'total_units', page: { size: 100, cursor: '0' } }, { items, page: { hasMore: false } }));
  db.prepare("UPDATE cases SET state=json_set(state,'$.pages',json(?)) WHERE id=?")
    .run(JSON.stringify(pages.map((id) => receipt(store.db, id, 'asin_list').ref)), task(asin).id);
  const keywords = ['tray'];
  const sample = { sameType: [asin, second], typePages: pages };
  const bid = { tool: 'keyword_batch_info', provider: 'sellersprite', params: { marketplace: 'US', keywords },
    evidence: { keywords, ...sample, marketComplete: true } };
  const exposure = { tool: 'ops_get_listing_traffic_overview', provider: 'sif',
    params: { asin, timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: false },
    evidence: { marketComplete: true } };
  const ids = [bid, exposure].map(({ tool, provider, params }) => saveReceipt(store.db, day, tool, params,
    provider === 'sif' ? { overview: { nf: { ratio: 0 } } } : { items: [{ keyword: 'tray', exactPpc: 1 }] }, { provider }));
  const read = () => run(input(bid, exposure, bid), assert.fail);
  const choices = (changes) => researchStatus(store.db, get(db, task(asin).id), changes);
  enterResearch(f);
  await run(input(bid), assert.fail);
  assert.equal((await run(input({ ...exposure, evidence: {} }), assert.fail))[0].status, 'not_sent');
  assert.equal(choices({ marketComplete: true }).cohort.selected.length, 2);
  assert.deepEqual((await read()).map((r) => r.id), [...ids, ids[0]]);
  const { id } = task(asin);
  answer({ correct: 'spec', reason: 'two trays' });
  enterResearch(f);
  assert.deepEqual(choices().keywords, []);
  assert.equal(choices({ marketComplete: true }).cohort.selected.length, 0);
  assert.equal((await run(input(exposure), assert.fail))[0].status, 'not_sent');
  await run(input(bid), assert.fail);
  assert.deepEqual((await read()).map((r) => r.status), ['reuse', 'reuse', 'reuse']);
  assert.throws(() => choices({ keywords: ['stand'] }), /取价后/);
  assert.throws(() => choices({ sameType: [asin] }), /另选/);
  assert.deepEqual(choices().keywords, keywords);
  assert.deepEqual(status().reads.map((r) => r.version), [2, 2]);
  assert.equal(get(db, id).reads.length, 2);
});

function caseSettlement({ db, store, status }, asin, receipt, row, units, evidenceSha256) {
  const { batch, question, reason } = status();
  const snapshot = () => JSON.parse(db.prepare('SELECT state FROM rehearsals WHERE id=?').get(batch).state);
  const original = snapshot(), event = original.events.findLast(e => e.op === 'pause');
  assert.equal(event.reason, reason);
  const approval = { question, receipt, eventHash: event.hash, hash: row.payload_sha256,
    attempt: row.attempt_id, requestKey: row.logical_request_key, units, evidenceSha256 };
  const settle = (proof = evidenceSha256) => store.reconcileUnknownAttempt(row.attempt_id, {
    matchedRequestKey: row.logical_request_key, evidenceSha256: proof, note: 'confirmed', units,
    confirmedZeroCharge: units === 0, authorize: () => true,
  });
  const recover = (patch, at) => batchStatus(db, store.db, batch,
    { op: 'recoverRead', question, asin, receipt, reason: 'verified original' },
    at, undefined, { ...permit, batch, recoverRead: { ...approval, ...patch } });
  return { original, snapshot, settle, recover };
}

test('unlisted monthly keyword is a locked zero-cost gap, with scoped recovery for an old hold', async (t) => {
  const f = groupFixture(t);
  sourceFirst(f);
  const { store, asin, run, input, act, status } = f;
  enterResearch(f);
  const params = { marketplace: 'US', keyword: 'tray', granularity: 'MONTH', metrics: ['purchaseVolume', 'searchVolume'] };
  const request = { provider: 'sellersprite', tool: 'keyword_trend', params,
    evidence: { mainKeyword: 'tray', keywords: ['tray'] } };
  const gap = { requestId: 'r1', billing: { chargedUnits: 0, reason: 'NOT_FOUND' },
    error: { code: 'NOT_FOUND', retryable: false, message: '关键词未被月度统计词库收录: tray' } };
  const envelope = (data) => ({ structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }], isError: true });
  const raw = envelope(gap);
  for (const other of [
    { ...raw, structuredContent: { ...gap, requestId: 'r2' } },
    envelope({ ...gap, error: { ...gap.error, retryable: true } }),
    envelope({ ...gap, error: { ...gap.error, code: 'UNAUTHORIZED' } }),
    envelope({ ...gap, error: { ...gap.error, message: 'HTTP 429' } }),
    ...[1, undefined, '0'].map((chargedUnits) => envelope({ ...gap, billing: { ...gap.billing, chargedUnits } })),
  ]) assert.equal(unlistedTrend(other, params), false);
  assert.equal(unlistedTrend(raw, { ...params, keyword: 'other' }), false);
  const client = immediateClient(() => raw);
  const read = () => run(input(request), () => client);
  const [result] = await read();
  assert.equal(result.status, 'failed', JSON.stringify(result));
  const row = store.db.prepare('SELECT * FROM api_request_ledger WHERE rowid=?').get(result.id);
  assert.deepEqual([row.status, row.billing_status, row.ss_mcp_units, row.repeat_submission_allowed],
    ['failed', 'known', 0, 0]);
  assert.notEqual(status().action, 'paused');
  assert.equal(status().pendingRequests.length, 0);
  // Reproduce the earlier classification without changing the original envelope.
  store.db.prepare("UPDATE api_request_ledger SET status='unknown_needs_reconciliation',billing_status='unknown_not_exposed',unknown_reserved_ss_mcp_units=1 WHERE rowid=?").run(result.id);
  act('pause', { asin, reason: status().reason });
  const { original, snapshot, settle, recover } = caseSettlement(f, asin, result.id, row, 0, digest(raw));
  assert.throws(() => recover(), /在途/);
  settle();
  assert.throws(() => recover({ hash: 'wrong' }), /原件/);
  assert.throws(() => recover({ eventHash: 'wrong' }), /暂停/);
  assert.throws(() => recover({}, original.deadline), /暂停/);
  store.db.exec("INSERT INTO surface_pause_state VALUES ('paused')");
  assert.throws(() => recover(), /暂停/);
  store.db.exec("UPDATE surface_pause_state SET status='active'");
  recover();
  assert.notEqual(status().action, 'paused');
  assert.deepEqual([snapshot().started, snapshot().deadline], [original.started, original.deadline]);
  assert.equal(lookup(store.db, { ...request, day }).status, 'held');
  await read();
  assert.equal(client.sent.length, 1);
});

test('one exact case settlement survives lease release and restart but cannot clear access or quota failures', async t => {
  for (const mode of ['solo', 'denied', 'missing', 'offline', 'cancelled']) {
    const denied = mode === 'denied', concurrent = !denied && mode !== 'solo';
    const f = groupFixture(t, 5, 2, 'D');
    const { store, asin, second, act, status, input, run, history } = f;
    sourceFirst(f);
    act('take', { asin, binding: { loggedIn: true, targetId: 'local', tabId: 't1', offer: '987' } });
    const payload = { contact_name: 'not retained', billing: { chargedUnits: 2 },
      ...(denied && { isError: true, error: { code: 'UNAUTHORIZED' } }) };
    let observed;
    const client = immediateClient(() => payload);
    const [result, sp] = await run(input(history(second), ...(concurrent ? [f.catalog] : [])), async (_, [provider]) => {
      if (provider === 'sp_api') {
        await nextTurn();
        observed = status().action;
        if (mode === 'offline') throw Error('connection failed');
      }
      return { ...client, supports: () => provider !== 'sp_api' || mode !== 'missing' };
    });
    assert.equal(client.sent.length, 1);
    if (concurrent) assert.deepEqual([observed, sp.status, sp.id], ['paused', 'not_sent', undefined]);
    const { question: prior } = status();
    const row = store.db.prepare('SELECT * FROM api_request_ledger WHERE rowid=?').get(result.id);
    assert.deepEqual([result.status, row.ss_mcp_units, row.unknown_reserved_ss_mcp_units], ['held', 2, 1]);
    assert.equal(row.payload_sha256, digest(payload));
    act('release', { asin });
    const { settle, recover } = caseSettlement(f, second, result.id, row, 2, digest('provider itemization'));
    assert.throws(() => settle(row.payload_sha256), /依据/);
    settle();
    assert.throws(() => recover({ question: prior }), /暂停/);
    if (denied || mode === 'missing' || mode === 'offline') {
      assert.throws(() => recover(), denied ? /未核清/ : /暂停/);
      if (!denied) assert.match(displayReport(f.db, status().batch, undefined, store.db).pause, /必要 SP-API/);
      assert.equal(status().action, 'paused');
    } else {
      assert.notEqual(recover().action, 'paused');
      assert.equal(status().reads.find(r => r.id === result.id).status, 'failed');
      assert.equal((await run(input(history(second)), assert.fail))[0].status, 'held');
    }
  }
});

test('ordinary pages bind the entire child roster before history, with one material purchase gap per case', async (t) => {
  const { store, asin, answer, card, input, run, history } = groupFixture(t);
  const peer = 'B900000001', missing = 'B900000002', small = 'B900000003';
  const base = { parent: 'P900000001', title: '80 L tray', availableDate: '2026-11-15', fulfillment: 'FBA' };
  const client = immediateClient((tool, params) => {
    if (tool === 'ops_get_asin_sales_list') return {
      data_notice: 'Data updated through ' + day, costThisCall: 1, hasMore: true,
      asins: [{ asin: small, boughtInPastMonth: '300+' }, { asin: missing, boughtInPastMonth: '200+' }],
    };
    assert.equal(tool, 'asin_list');
    assert.ok(['amzUnit', 'amzUnitDate'].every((k) => params.includeFields.includes(k)));
    const items = params.keyword === 'tray' ? [
      { ...base, asin, parent: asin }, { ...base, asin: base.parent, price: 28.99, variations: 4 },
      { ...base, asin: peer, price: 22, amzUnit: 50, amzUnitDate: day },
      { ...base, asin: small, title: '60 L tray', bestSellingVariant: true, monthlySalesScope: 'representative_variant',
        monthlySales: 1500 },
    ] : [{ ...base, asin: peer, amzUnit: 2000 }, { ...base, asin: missing, price: 45 }];
    return { items, billing: { chargedUnits: 1 }, dataMode: 'NEAR_30_DAYS' };
  });
  const read = (...items) => run(input(...items), () => client);
  await assert.rejects(read(history(peer)), /锁定/);
  const kit = { comparables: [{ asin: peer, tier: 'different', reason: '80 L alternate fastener' },
    { asin: missing, tier: 'direct', reason: 'same 80 L kit' },
    { asin: small, tier: 'excluded', reason: 'smaller size' }], packaging: [], reason: 'same use' };
  const [first] = await read(ordinary('tray'));
  answer({ ...kit, singleTerm: 'only tray so far', comparables: kit.comparables.filter((r) => r.asin !== missing) });
  assert.equal(card().prices.temporary, true);
  const [own, extraPage] = await read(history(asin), ordinary('tray large'));
  assert.deepEqual([extraPage.status, own.status], ['reuse', 'not_sent']);
  assert.equal(client.sent.length, 2);
  const roster = comparisonTask(store.db, card());
  assert.deepEqual(roster.summaries, [base.parent]);
  assert.deepEqual(roster.families[0].children.map((r) => r.asin), [peer, missing, small]);
  assert.doesNotMatch(JSON.stringify(roster), /"price"|amzUnit|margin|score/);
  assert.throws(() => answer({ ...kit, comparables: kit.comparables.slice(0, 1) }), /未判断/);
  const save = child => savedHistory(store, history(child).params, base.availableDate, 45);
  const ownHistory = save(asin);
  const peerHistory = save(peer);
  assert.throws(() => answer({ ...kit, records: { [peer]: peerHistory } }), /购买档位/);
  answer({ ...kit, records: { [asin]: ownHistory } });
  const locked = card().prices;
  assert.deepEqual([locked.status, card().step], ['qualified', 'pricing']);
  assert.throws(() => answer({ correct: 'sourcing', reason: 'target reached floor' }), /重核前提/);
  assert.deepEqual(locked.sifCandidates, [missing]);
  assert.equal(locked.peers[0].asin, peer);
  assert.equal(locked.peers[0].demand.units, 50);
  assert.equal(locked.peers[0].demand.origin.id, first.id);
  assert.equal(locked.observed.crossing, 1);
  assert.throws(() => answer({ ...kit, comparables: [{ asins: [peer, missing, small], tier: 'excluded',
    reason: 'try again' }] }), /不能按结果/);
  const gap = { provider: 'sif', tool: 'ops_get_asin_sales_list', gap: { reason: 'could provide the first direct comparison' },
    params: { country: 'US', dimension: 'asin', asins: [missing], timePieceType: 'latelyDay', timePieceValue: '30',
      pageNum: 1, pageSize: 100 } };
  await assert.rejects(read(gap, history(peer)), /依次核实/);
  assert.equal(client.sent.length, 2);
  for (const request of [{ ...gap, gap: {} }, { ...gap, params: { ...gap.params, asins: [peer] } },
    { ...gap, params: { ...gap.params, pageNum: 2 } }])
    await assert.rejects(read(request), /补一次/);
  saveReceipt(store.db, day, 'query_quota', {}, { remainingTotal: 5, costThisCall: 0 }, { provider: 'sif' });
  const [extra] = await read(gap);
  assert.equal(extra.status, 'reuse');
  assert.equal(card().prices.peers[0].asin, missing);
  assert.equal(card().prices.peers[0].demand.display, '200+');
  await assert.rejects(read(gap), /补一次/);
  await assert.rejects(read(history(peer)), /锁定/);
  assert.equal(client.sent.length, 3);
  assert.equal(pending(store.db).sif.net, 4);
  const observed = save(missing);
  assert.equal((await run(input(history(missing)), assert.fail))[0].id, observed);
  assert.deepEqual(card().prices.peers.map(row => [row.asin, row.usd]), [[missing, 45]]);
});

test('a cached target history waits for the extra page and only prices a still all-new set', async (t) => {
  for (const mature of [true, false]) {
    const { store, asin, answer, card, input, run, history, availableDate } = groupFixture(t);
    const row = { title: 'tray', fulfillment: 'FBA', availableDate, amzUnit: 50, amzUnitDate: day };
    const first = saveReceipt(store.db, day, 'asin_list', ordinary('tray').params,
      { items: [{ ...row, asin, parent: 'P000000001' }] });
    const compare = (pages, comparables) =>
      answer({ pages, comparables, packaging: [], reason: 'same kit', singleTerm: 'only tray so far' });
    compare([first], []);
    assert.equal(card().prices.temporary, true);
    const saved = savedHistory(store, history(asin).params, availableDate, 35);
    const peer = 'B900000001';
    for (const error of [{ includeFields: 'title' }, { desc: 'true' }, { page: { cursor: 'abc', size: 100 } }]) {
      const malformed = ordinary('typo');
      Object.assign(malformed.params, error);
      const blocked = await run(input(history(asin), malformed), assert.fail);
      assert.ok(blocked.every(r => r.status === 'not_sent' && !r.id));
    }
    // Some field mismatches are known only after the installed schema arrives.
    const schema = await run(input(history(asin), ordinary('drink tray')), () => mockClient(assert.fail, {
      validate() { throw Object.assign(Error('field'), { code: 'INVALID_READ_FIELDS' }); },
    }));
    assert.ok(schema.every(r => r.status === 'not_sent' && !r.id));
    assert.equal(card().step, 'pricing');
    const [price, extra] = await run(input(history(asin), ordinary('drink tray')), () => immediateClient(() => ({
      items: [{ ...row, asin: peer, parent: 'P900000001', availableDate: mature ? '2026-09-17' : availableDate }],
      billing: { chargedUnits: 1 },
    })));
    assert.deepEqual([price.id, extra.status, card().step], [saved, 'reuse', 'pricing']);
    compare([], [{ asin: peer, tier: 'direct', reason: 'same size' }]);
    const { pages, prices, step } = card();
    assert.deepEqual(pages.map((p) => p.id), [first, extra.id]);
    assert.deepEqual(prices.peers.map((p) => p.asin), [peer]);
    assert.equal(prices.temporary, !mature);
    assert.equal(step, mature ? 'pricing' : 'sourcing');
    assert.equal(prices.target?.ref.id, mature ? undefined : saved);
  }
});

test('the first peer history locks the draw across later pages and a correction cannot refund five reads', async (t) => {
  const { store, asin, answer, card, input, run, history, demand } = groupFixture(t, 7);
  const base = { title: 'tray', availableDate: '2026-09-26', fulfillment: 'FBA', amzUnit: 50, amzUnitDate: day };
  const rows = (i, price) => Array.from({ length: 5 }, (_, j) => ({
    ...base, asin: 'B9000000' + i + j, parent: 'P9000000' + i + j, price,
  }));
  const first = rows(1, 19.99), later = rows(2, 45.99);
  const gap = { ...base, asin: 'B900000033', parent: 'P900000033', amzUnit: undefined };
  const calls = [];
  const client = immediateClient((tool, params) => {
    if (tool === 'keepa_trend') {
      calls.push(params.asin);
      const price = first.find((row) => row.asin === params.asin)?.price ?? 45.99;
      return { asin: params.asin, ts: [base.availableDate, day].map((d) => Date.parse(d) / 1000),
        series: { buybox: [price, price] }, billing: { chargedUnits: 1 } };
    }
    const items = params.keyword === 'tray' ? [{ ...base, asin, parent: asin, availableDate: '2026-11-15' }, ...first] : [...later, gap];
    return { items, billing: { chargedUnits: 1 }, dataMode: 'NEAR_30_DAYS' };
  });
  const compare = fields => answer({ packaging: [], reason: 'tray size and lining', ...fields });
  const prices = () => card().prices;
  const request = (...items) => run(input(...items), () => client);
  const initial = { parents: first.map((r) => r.parent), tier: 'different', reason: 'includes liner' };
  const direct = { parents: [...later, gap].map((r) => r.parent), tier: 'direct', reason: 'plain tray' };
  const status = (results) => results.map((r) => r.status);
  assert.deepEqual(status(await request(history(asin), ordinary('tray'), demand)), ['not_sent', 'reuse', 'not_sent']);
  compare({ comparables: [initial], singleTerm: 'only tray so far' });
  assert.equal(prices().target, null);
  const draw = prices().peers.map((p) => p.asin);
  assert.deepEqual(status(await request(history(asin), history(draw[0]))), ['not_sent', 'reuse']);
  await request(ordinary('drink tray'));
  compare({ comparables: [initial, direct] });
  assert.deepEqual(prices().peers.map((p) => p.asin), draw);
  assert.partialDeepStrictEqual(prices().observed, { count: 11, passing: 5, below: 5, missing: 1 });
  assert.deepEqual(prices().sifCandidates, []);
  await request(...draw.slice(1).map(history));
  assert.deepEqual(prices().historySummary, { count: 5, passing: 0, medianUsd: 19.99 });
  assert.equal((await request(demand))[0].status, 'not_sent');
  assert.equal(pending(store.db).sellersprite.net, 0);
  await assert.rejects(request(history(later[0].asin)), /锁定/);
  compare({ correct: 'pricing', reason: 'lining is a separate refill' });
  compare({ comparables: [{ ...initial, tier: 'excluded', reason: 'refill only' }, direct] });
  assert.deepEqual(prices().peers, []);
  await assert.rejects(request(history(later[0].asin)), /锁定/);
  await assert.rejects(request({ provider: 'sif', tool: 'ops_get_asin_sales_list', gap: { reason: 'missing tier' },
    params: { country: 'US', dimension: 'asin', asins: [gap.asin], timePieceType: 'latelyDay', timePieceValue: '30',
      pageNum: 1, pageSize: 100 } }), /补一次/);
  assert.deepEqual(calls, draw);
});

test('CLI groups 199 children under 30 parent references and still requires the mixed-size exception', async (t) => {
  const { store, db, asin, task, act, input, run } = groupFixture(t);
  const common = { title: 'Large travel tray with removable lining', availableDate: '2026-06-26',
    fulfillment: 'FBA', price: 43, amzUnit: 50, amzUnitDate: day };
  const rows = Array.from({ length: 199 }, (_, i) => ({
    ...common, asin: 'B' + (900000000 + i), parent: 'P' + (900000000 + (i % 30)),
    sku: { size: i ? '80 L' : '60 L', color: 'shade ' + Math.floor(i / 30) },
  }));
  const terms = ['travel tray', 'carry tray'];
  await run(input(...terms.map(word => ordinary(word))), () => immediateClient((_tool, params) => {
    const items = params.keyword === terms[0] ? rows.slice(0, 100) : [...rows.slice(100), { ...common, asin, parent: asin }];
    return { items, billing: { chargedUnits: 1 }, dataMode: 'NEAR_30_DAYS' };
  }));
  using dir = mkdtempDisposableSync(resolve(tmpdir(), 'selection-host-'));
  const cli = isolatedHost(dir.path);
  mkdirSync(resolve(dir.path, '.local/lean'));
  await backup(store.db, resolve(dir.path, '.local/synthetic.sqlite'));
  await backup(db, resolve(dir.path, '.local/lean/selection.sqlite'));
  const { id, question } = task(asin);
  const args = ['--import', './lean/host.fixture.mjs', 'lean/cli.mjs', 'status', id, '--selection'];
  const status = JSON.parse(cli(args));
  assert.equal(status.question, question);
  assert.doesNotMatch(JSON.stringify(status.comparison), /"price"|amzUnit|score|margin/);
  const { count, families } = status.comparison;
  assert.deepEqual([count, families.length, families[0].title], [199, 30, common.title]);
  const exception = families[0].children.find((child) => child.sku.size === '60 L').asin;
  const family = { parents: families.map((g) => g.parent), except: [exception], tier: 'direct',
    reason: 'same 80 L kit and lining' };
  const single = { asin: exception, tier: 'excluded', reason: '60 L' };
  const answer = (...comparables) => act('answer', { asin, answer: { id, question, comparables,
    packaging: [], reason: 'same intended use' } });
  assert.throws(() => answer(family), /未判断/);
  assert.throws(() => answer({ ...family, except: [asin] }), /例外子体/);
  assert.throws(() => answer({ ...family, except: [] }, single), /子体重复/);
  answer(family, single);
  const result = get(db, id, store.db);
  assert.deepEqual(result.comparison.map((g) => g.asins.length), [198, 1]);
  assert.deepEqual([result.prices.observed.count, result.prices.peers.length], [30, 5]);
  assert.ok(result.prices.peers.every((p) => p.asin !== exception));
  t.diagnostic('200 rows, 199 peers, 30 parents, 2 reasons, 1 explicit child exception, ' +
    Buffer.byteLength(JSON.stringify(status.comparison)) + ' B masked roster, ' +
    Buffer.byteLength(JSON.stringify([family, single])) + ' B decisions');
});

test('三查两审可并行。最后两个位置先于预留或发送填满，双退回依次接手，不挤在查款', async t => {
  for (const boundary of ['prepared', 'validate', 'beforeSend']) {
    const { db, store, grant, children, status, act, task } = groupFixture(t, 5, 3, 'D', false, 5);
    const [a, b, c, d, e] = children;
    assert.partialDeepStrictEqual(status().supply, { openings: 2, optional: true, investigating: 3 });
    const stage = db.prepare("UPDATE cases SET state=json_set(state,'$.step',?) WHERE id=?");
    stage.run('blind', task(a).id);
    stage.run('contrast', task(b).id);
    assert.equal(status().slots, 2);
    const fill = () => identifyTrays(act, status(), [d, e]);
    if (boundary === 'prepared') {
      // Fill in another action immediately after the draft write commits.
      const exec = db.exec.bind(db);
      let writing = false;
      const watch = t.mock.method(db, 'exec', sql => {
        exec(sql);
        if (sql === 'BEGIN IMMEDIATE') writing = true;
        if (writing && sql === 'COMMIT') { watch.mock.restore(); fill(); }
      });
    }
    let sent = 0;
    const read = (group, client) => readBatch(db, store, client, grant.batch, { question: status().question, route: 1, group }, grant);
    const stopped = await read('A', { supports: () => true,
      validate() { if (boundary === 'validate') fill(); },
      callTool(tool, params, { beforeSend }) { fill(); beforeSend(); sent++; },
    });
    assert.equal(stopped.status, 'not_sent');
    assert.equal((await read('B', () => assert.fail('must stop before connection'))).status, 'not_sent');
    assert.deepEqual([sent, status().pendingRequests.length, pending(store.db).sellersprite.net], [0, 0, 5]);
    assert.partialDeepStrictEqual(status().supply, { remaining: 5, openings: 0, optional: false, reviewing: 2, investigating: 3 });
    const batch = JSON.parse(db.prepare('SELECT state FROM rehearsals').get().state);
    batch.list = JSON.parse(db.prepare('SELECT state FROM candidate_pool').get().state);
    const approved = schedule(batch, db, Date.now(), { cards: [{ asin: d }, { asin: e }], pending: [] });
    assert.partialDeepStrictEqual(approved, { slots: 0, previews: 2, registered: 0, supply:
      { remaining: 3, reviewing: 2, investigating: 1, openings: 0, optional: false, canRefill: false } });
    for (const asin of [b, a]) {
      const { id, question } = task(asin);
      act('answer', { asin, answer: { id, question, correct: 'pricing', reason: 'changed comparator' } });
    }
    const full = status();
    assert.deepEqual(full.queued, [b, a]);
    assert.deepEqual(full.tasks.map(r => r.asin).sort(), [c, d, e]);
    assert.throws(() => dispatchGrant(db, store.db, grant, a), /停/);
    const defer = asin => act('wait', { asin, reason: 'carton', resumeWhen: 'same set' });
    const first = defer(c);
    assert.deepEqual([first.queued, first.slots, first.supply.openings, first.supply.optional], [[a], 0, 1, true]);
    assert.equal(task(b).step, 'pricing');
    assert.deepEqual(defer(d).queued, []);
    assert.equal(task(a).step, 'pricing');
    assert.equal(defer(e).slots, 1);
  }
});

test('A 占采购页、B 取数时 C 的复核返工与另两款相互独立', async (t) => {
  const f = groupFixture(t, 5, 3, 'D');
  const { db, store, asin, second, status, act, task, input, run, history } = f;
  const review = 'B000000003';
  sourceFirst(f);
  // Only the stage of C is simulated. No approval, packet or delivery is created.
  db.prepare("UPDATE cases SET state=json_set(state,'$.step','blind') WHERE id=?").run(task(review).id);
  const binding = { loggedIn: true, targetId: 'local', tabId: 't1', offer: '987' };
  const old = act('take', { asin, binding });
  assert.equal(old.slots, 0);
  assert.equal(old.tasks[0].step, 'blind');
  const reply = Promise.withResolvers();
  const reads = run(input(history(second)), () => immediateClient(() => reply.promise));
  await nextTurn();
  const c = task(review);
  const before = input(history(review), f.detail);
  assert.equal(status().pendingRequests[0].asin, second);
  assert.throws(() => act('take', { asin: second, binding }), /窗口/);
  act('answer', { asin: review, answer: { id: c.id, question: c.question, correct: 'pricing', reason: 'different kit' } });
  assert.equal(status().browser.asin, asin);
  assert.equal(task(review).step, 'pricing');
  reply.resolve({ asin: second, billing: { chargedUnits: 1 } });
  assert.equal((await reads)[0].status, 'reuse');
  assert.equal(status().pendingRequests.length, 0);
  const client = immediateClient((_tool, params) => ({ asin: params.asin, billing: { chargedUnits: 1 } }));
  const settled = await run(before, () => client);
  assert.deepEqual(settled.map(r => r.status), ['not_sent', 'reuse']);
  assert.equal(client.sent.length, 1);
  const free = act('release', { asin });
  assert.equal(free.browser, null);
  assert.equal(free.previews, 0);
});

test('a correction cancels queued and subsequent reads only for that version, without a billing pause', async (t) => {
  const { store, db, asin, second, status, answer, input, run, history, detail } = groupFixture(t, 5, 2, 'D');
  const requests = input(history(asin), detail, history(second));
  const sent = [];
  const rows = await run(requests, () => mockClient((tool, params, { beforeSend }) => {
    if (params.asin === asin) answer({ correct: 'pricing', reason: 'reconsider comparator' });
    beforeSend();
    sent.push(tool);
    return { asin: params.asin, billing: { chargedUnits: 1 } };
  }));
  assert.deepEqual(rows.map((r) => r.status), ['not_sent', 'not_sent', 'reuse']);
  let authorized = true;
  const single = mockClient((tool, params, { beforeSend }) => {
    authorized = false;
    beforeSend();
    sent.push(tool);
  });
  const grant = { ...permit, batch: 'same-group', check: () => authorized };
  await assert.rejects(readBatch(db, store, single, grant.batch,
    { ...input(detail).items[0], question: status().question }, grant), /未发送/);
  assert.deepEqual(sent, ['keepa_trend']);
  assert.equal(status().action, 'advance');
  assert.equal(pending(store.db).sellersprite.net, 4);
  assert.equal(status().pendingRequests.length, 0);
});

test('another caller reserving the same read during connection leaves one live row, no resend or false stop', async (t) => {
  const f = groupFixture(t);
  sourceFirst(f);
  const { status, input, run, demand, second: child, task, asin, act } = f;
  const offer = { offer: '123', variant: 'tray with rim', unit: 'one tray' };
  act('offerPage', { asin, cardQuestion: task(asin).question, offers: [offer] });
  const connect = t.mock.fn();
  const early = await run(input(demand), connect);
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(early[0].status, 'not_sent');
  act('take', { asin, binding: { loggedIn: true, tabId: 't1', targetId: 'local', offer: offer.offer } });
  const other = () => run({ ...input(), items: [
    { asin: child, cardQuestion: task(child).question, request: demand },
  ] }, assert.fail);
  const connected = Promise.withResolvers(), response = Promise.withResolvers();
  const client = immediateClient(() => response.promise);
  const first = run(input(demand), () => connected.promise);
  const second = run(input(demand), () => client);
  await nextTurn();
  connected.resolve(client);
  const [held] = await first;
  assert.equal(held.status, 'held');
  assert.equal(status().action, 'advance');
  assert.equal(status().pendingRequests[0].id, held.id);
  assert.partialDeepStrictEqual((await other())[0], { status: 'held', id: held.id });
  response.resolve({ days: 365, billing: { chargedUnits: 1 } });
  assert.equal((await second)[0].id, held.id);
  assert.partialDeepStrictEqual((await other())[0], { status: 'reuse', id: held.id });
  assert.equal(client.sent.length, 1);
});

test('an owner pause stops queued work and preserves the response already on the wire', async (t) => {
  const { db, store, asin, task, status, act, input, run, history, detail } = groupFixture(t, 5, 2, 'D');
  const card = task(asin).id;
  const pendingSeller = Promise.withResolvers(), queuedSp = Promise.withResolvers();
  const closed = [], sent = [];
  const work = run(input(history(asin), accessRead(asin), detail), async (_, [provider]) =>
    mockClient(async (tool, params, { beforeSend }) => {
      if (provider === 'sp_api') await queuedSp.promise;
      beforeSend();
      sent.push(tool);
      return pendingSeller.promise;
    }, { close: () => closed.push(provider) }));
  await nextTurn();
  assert.equal(status().pendingRequests.length, 2);
  act('pause', { reason: 'owner stop' });
  queuedSp.resolve();
  await nextTurn();
  assert.deepEqual(closed, ['sp_api']);
  assert.deepEqual(sent, ['keepa_trend']);
  pendingSeller.resolve({ asin, billing: { chargedUnits: 1 } });
  const rows = await work;
  assert.deepEqual(rows.map((r) => r.status), ['reuse', 'not_sent', 'not_sent']);
  assert.equal(get(db, card, store.db).access.status, 'not_sent');
  assert.equal(status().reads.find((r) => r.id === rows[1].id).status, 'not_sent');
  assert.equal(status().reason, 'owner stop');
  assert.equal(status().pendingRequests.length, 0);
  assert.equal(pending(store.db).sellersprite.net, 4);
  assert.equal(closed.length, 2);
});

test('a group stops on exhausted quota, uncertain charges or required SP-API failures', async (t) => {
  for (const fault of ['quota', 'unknown', 'connect', 'unsupported', 'schema']) {
    const { store, asin, status, input, run, history, detail, catalog } = groupFixture(t, 1, 2, 'D');
    const client = immediateClient(() =>
      fault === 'unknown' ? { billing_status: 'unknown_not_exposed' } : { billing: { chargedUnits: 1 } }, {
      supports: () => fault !== 'unsupported',
      validate() { if (fault === 'schema') throw Object.assign(Error('service'), { code: 'UNSUPPORTED_READ_SCHEMA' }); },
    });
    const connect = async () => {
      if (fault === 'connect') throw Error('no connection');
      return client;
    };
    const api = ['connect', 'unsupported', 'schema'].includes(fault);
    const rows = await run(input(...(api ? [catalog, catalog] : [history(asin), detail])), connect);
    assert.equal(status().action, 'paused', fault);
    assert.equal(rows[0].status, api ? 'not_sent' : fault === 'quota' ? 'reuse' : 'held');
    assert.equal(rows[1].status, 'not_sent');
    assert.equal(client.sent.length, api ? 0 : 1);
    assert.equal(pending(store.db).sellersprite.held, fault === 'unknown' ? 1 : 0);
    await assert.rejects(run({ op: 'reads', question: status().question, items: [catalog] }, connect), /批次/);
  }
});

const accessRead = (asin) => ({
  provider: 'sp_api', tool: 'sp_api_read_only', params: {
    region: 'NA', method: 'GET', endpoint: 'listingsRestrictions_getListingsRestrictions',
    parameters: { asin, marketplaceIds: ['ATVPDKIKX0DER'], conditionType: 'new_new' },
  },
});
const block = (text) => ({ content: [{ type: 'text', text }] });
const failureText = '# SP-API Error\n\n❌ **Status**: undefined undefined\n## Request Details\n' +
  '## Response\n### Error\n- **Code**: ECONNRESET\n- **Message**: disconnected before secure TLS';
const response = (body, params, url = '') => block('# SP-API Response\n' + url + '\n' +
  (params ? '### Parameters\n```json\n' + JSON.stringify(params) + '\n```\n' : '') +
  '### Response Body\n```json\n' + JSON.stringify(body) + '\n```');

test('SP-API text failures are not empty results, restrictions, or retryable requests', (t) => {
  const store = setup(t);
  const target = 'B000000001', { provider, tool, params } = accessRead(target);
  const old = accessRead('B000000099');
  const original = saveReceipt(store.db, day, tool, old.params, block(failureText), { provider });
  const check = saveReceipt(store.db, day, tool, old.params, { restrictions: [] }, {
    provider, reconciliation_note: 'Independent SP-API diagnostic of ' + original + '.',
  });
  assert.throws(() => restrictionFacts(store.db, 'B000000099', check, day), /诊断/);
  assert.deepEqual(lookup(store.db, { ...old, day }), { status: 'held', id: original });
  for (const payload of [block(failureText), block('\uFEFF  ## SP API Request Failed: timeout'),
    block('❌ SP-API failure'), block(failureText.slice(failureText.indexOf('## Response'))),
    block('# SP-API Request Error\n## Error Message\nParameter validation failed: Missing required field'),
    { content: [...response({ restrictions: [] }).content, ...block(failureText).content] },
    { structuredContent: block(failureText) }, block(failureText).content, failureText,
    response({ FeesEstimateResult: { Status: 'ClientError' } }),
    response({ payload: { FeesEstimateResult: { Status: 'Success', Error: { Code: 'InvalidInput' } } } }),
    response({ errors: [{ message: 'throttled' }] }), block('{"error":"Access denied"}')]) {
    assert.equal(isPayloadUpstreamFailure(payload), true);
    assert.equal(unwrapMcpEnvelope(payload), null);
  }
  for (const [body, expected] of [
    [{ restrictions: [] }, 'clear'],
    [{ dataStatus: 'NO_DATA', restrictions: [] }, undefined],
    [{ restrictions: [{ reasons: [{ message: 'This product type is prohibited.' }] }] }, 'prohibited'],
    [{ restrictions: [{ reasons: [{ message: 'Check SP-API Error for further information.' }] }] }, 'pending'],
  ]) {
    const payload = response(body);
    assert.equal(isPayloadUpstreamFailure(payload), false);
    const id = saveReceipt(store.db, day, tool, params, payload, { provider });
    assert.equal(restrictionFacts(store.db, target, id, day)?.status, expected);
    assert.equal(spReadStatus(store.db, id), 'completed');
    assert.deepEqual(lookup(store.db, { day, tool, provider, params }), { status: 'reuse', id });
  }
  for (const [body, column] of [
    [response({ restrictions: [], billing: { chargedUnits: 1 } }), {}],
    [response({ restrictions: [] }), { unknown_reserved_ss_mcp_units: 1 }],
  ]) {
    const id = saveReceipt(store.db, day, tool, params, body, { provider, ...column });
    assert.equal(spReadStatus(store.db, id), 'held');
    assert.deepEqual(lookup(store.db, { day, tool, provider, params }), { status: 'held', id });
  }
});

test('reopening an interrupted completed error stops before card projection, even after expiry', (t) => {
  const { db, store, asin, status, task, act } = groupFixture(t);
  const { provider, tool, params } = accessRead(asin);
  const { id } = task(asin), name = status().batch;
  const old = saveReceipt(store.db, day, tool, params, block(failureText), { provider });
  const saved = () => store.db.prepare('SELECT * FROM api_request_ledger WHERE rowid=?').get(old);
  const before = saved();
  const queued = dispatchGrant(db, store.db, { ...permit, batch: name });
  db.prepare("UPDATE cases SET state=json_set(state,'$.reads',json(?)) WHERE id=?")
    .run(JSON.stringify([{ provider, tool, id: old, restrictions: true }]), id);
  assert.equal(queued.check(), false);
  assert.equal(get(db, id, store.db).access.status, 'failed');
  const paused = status();
  assert.equal(paused.failure.id, old);
  assert.equal(paused.action, 'paused');
  assert.equal(paused.pauseRecorded, false);
  assert.equal(batchStatus(db, store.db, name, null, permit.deadline).action, 'paused');
  assert.equal(displayReport(db, name, undefined, store.db).pause, paused.reason);
  assert.equal(act('pause', { reason: paused.reason }).pauseRecorded, true);
  assert.throws(() => act('register', { artifact: digest(status().report) }), /暂停/);
  assert.deepEqual(lookup(store.db, { provider, tool, params, day }), { status: 'held', id: old });
  assert.throws(() => receipt(store.db, old, tool, provider));
  assert.deepEqual(saved(), before);
  store.db.prepare("UPDATE api_request_ledger SET status='failed' WHERE rowid=?").run(old);
  assert.deepEqual(lookup(store.db, { provider, tool, params, day }), { status: 'held', id: old });
  store.db.prepare("UPDATE api_request_ledger SET payload_sha256='broken' WHERE rowid=?").run(old);
  assert.equal(status().pendingRequests[0].id, old);
  assert.equal(status().failure.status, 'held');
});

test('a verified historical tool error can end after expiry even without a saved pause', (t) => {
  const { store, asin, status, db, task, closeStopped } = groupFixture(t);
  const { provider, tool, params } = accessRead(asin);
  const receipt = saveReceipt(store.db, day, tool, params, block(failureText), { provider });
  db.prepare("UPDATE cases SET state=json_set(state,'$.reads',json(?)) WHERE id=?")
    .run(JSON.stringify([{ provider, tool, id: receipt, restrictions: true }]), task(asin).id);
  assert.equal(status().pauseRecorded, false);
  assert.equal(closeStopped(receipt, permit.deadline + 1).aborted.receipt, receipt);
  assert.equal(status().report.formalDeliveries, 0);
  assert.equal(status().report.registered, false);
});

test('SP-API failures and identity conflicts stop the group and lock the original, including completed history', async (t) => {
  const child = 'B000000001', other = 'B000000002';
  const empty = { restrictions: [] }, error = block(failureText);
  const feeError = { FeesEstimateResult: { Status: 'ClientError', Error: { Code: 'InvalidInput' } } };
  const url = 'https://example.test/restrictions?asin=' + other;
  const prior = setup(t, null).db;
  const identities = [
    ['echo', response(empty, { asin: other })],
    ['URL and echo', response(empty, { asin: other }, url)],
    ['body', response({ ...empty, asin: other })],
    ['condition', response(empty, { asin: child, conditionType: 'used_like_new' })],
    ['seller', response(empty, { asin: child, sellerId: 'other-store' })],
    ['site', response(empty, { asin: child, marketplaceIds: ['OTHER'] })],
    ['catalog', { asin: other, attributes: {} }],
    ['fees', response({ payload: feeError }), 'failed'],
  ];
  for (const example of [
    ...identities, ['new', error, 'failed'], ['historical', error, 'failed'],
    ['meter', { ...error, billing: { chargedUnits: 1 } }], ['lost'],
    ['damaged', block('unknown response')], ['catalogText', block('unknown response')],
    ['missing', response({ asin: child })], ['uncertain', { ...response(empty), billing_status: 'unknown_not_exposed' }],
  ]) {
    const [kind, payload, expected = 'held'] = example;
    const { store, db, asin, status, task, run, input, catalog, demand } = groupFixture(t);
    assert.equal(asin, child);
    const card = task(asin).id;
    const request = kind.startsWith('catalog') ? catalog : accessRead(asin);
    if (kind === 'seller') request.params.parameters.sellerId = 'test-store';
    if (kind === 'fees') request.params = { region: 'NA', method: 'POST',
      endpoint: 'productFees_getMyFeesEstimateForASIN', parameters: { asin } };
    const { tool, provider } = request;
    if (kind === 'historical') saveReceipt(store.db, day, tool, request.params, payload, { provider });
    const client = immediateClient(() => {
      if (kind === 'lost') throw Error('lost RPC response');
      return payload;
    });
    const rows = await run(input(request, request), () => client);
    const { id } = rows[0], state = status();
    assert.deepEqual(rows.map(r => r.status), [expected, 'not_sent'], kind);
    assert.equal(client.sent.length, kind === 'historical' ? 0 : 1);
    assert.deepEqual([state.action, state.pauseRecorded, state.failure.id, state.report.registered],
      ['paused', true, id, false], kind);
    assert.equal(state.pendingRequests.length, expected === 'failed' ? 0 : 1, kind);
    if (request.params.endpoint === 'listingsRestrictions_getListingsRestrictions')
      assert.equal(get(db, card, store.db).access.status, expected, kind);
    const row = store.db.prepare('SELECT * FROM api_request_ledger WHERE rowid=?').get(id);
    if (kind !== 'historical') assert.equal(row.status, expected === 'failed' ? 'failed' : 'unknown_needs_reconciliation');
    if (kind === 'new') assert.deepEqual([row.repeat_submission_allowed, row.billing_status, row.payload_sha256],
      [0, 'known', digest(payload)]);
    const params = JSON.parse(row.normalized_params_json);
    const check = (ledger, ref) => {
      assert.equal(spReadStatus(ledger, ref), expected, kind);
      assert.throws(() => receipt(ledger, ref, tool, provider));
      assert.deepEqual(lookup(ledger, { day, tool, provider, params }), { status: 'held', id: ref });
    };
    check(store.db, id);
    if (identities.includes(example)) check(prior, saveReceipt(prior, day, tool, params, payload, { provider }));
    await assert.rejects(run({ op: 'reads', question: state.question, items: [demand] }), /批次/);
  }
});

test('only clear and brand-only allow the following same-child catalog before spec', async (t) => {
  const restriction = (message) => ({ restrictions: [{ reasons: [{ reasonCode: 'NOT_ELIGIBLE', message }] }] });
  for (const [body, expected, eligible] of [[{ restrictions: [] }, 'clear', true],
    [restriction('This brand is restricted'), 'brand_only', true], [{ dataStatus: 'NO_DATA' }, 'no_result', false],
    [restriction('This product has other listing limitations'), 'pending', false]]) {
    const { store, asin, status, run, task, catalog, input } = groupFixture(t, 5, 1, 'D', true);
    const request = accessRead(asin);
    const client = immediateClient((_tool, params, call) =>
      response(call === 1 ? body : { dataStatus: 'NO_DATA' }, params.parameters));
    const [row, second] = await run(input(request, catalog), () => client);
    assert.equal(client.sent.length, eligible ? 2 : 1);
    assert.equal(second.status, eligible ? 'reuse' : 'not_sent');
    assert.deepEqual(task(asin).catalog, eligible ? { id: second.id, status: 'unknown' } : undefined);
    assert.equal(row.access, expected);
    assert.equal(spReadStatus(store.db, row.id), 'completed');
    assert.deepEqual(lookup(store.db, { day, ...request }), { status: 'reuse', id: row.id });
    assert.equal(status().failure, undefined);
  }
});

const side = { value: 20, unit: 'cm' };
const trayBox = {
  item_package_dimensions: [{ length: side, width: side, height: side }],
  item_package_weight: [{ value: 2.5, unit: 'kg' }], item_weight: [{ value: 2610, unit: 'g' }],
};

test('a same-group package conflict stops only uncommitted reads on that case', async t => {
  for (const at of ['connect', 'queue', 'sent']) {
    const { store, asin, second, input, run, task, status, history, catalog } = groupFixture(t, 5, 2, 'D');
    const gate = Promise.withResolvers(), sent = [];
    const job = run(input(history(asin), catalog, history(second)), async (_, [provider]) => {
      if (provider === 'sellersprite' && at === 'connect') await gate.promise;
      return mockClient(async (tool, params, { beforeSend }) => {
        if (at === 'queue' && params.asin === asin) await gate.promise;
        beforeSend();
        if (provider === 'sp_api') return { asin, attributes: trayBox };
        sent.push(params.asin);
        if (at === 'sent' && params.asin === asin) await gate.promise;
        return { ...params, billing: { chargedUnits: 1 } };
      });
    });
    await nextTurn();
    const next = task(asin).next;
    gate.resolve();
    const rows = await job;
    assert.equal(next, 'check_package');
    assert.deepEqual(rows.map(r => r.status), [at === 'sent' ? 'reuse' : 'not_sent', 'reuse', 'reuse']);
    assert.equal(!!rows[0].id, at !== 'connect');
    assert.deepEqual(sent, at === 'sent' ? [asin, second] : [second]);
    assert.equal(pending(store.db).sellersprite.net, 5 - sent.length);
    assert.deepEqual([status().action, status().pendingRequests.length], ['advance', 0]);
  }
});

test('a package contradiction follows the actual set, holds only this case and releases on measured evidence', async t => {
  const { db, store, asin, second, input, run, catalog, status, task, act, answer, history, demand } =
    groupFixture(t, 5, 2, 'D', true);
  const client = immediateClient((tool, params) => {
    if (tool !== catalog.tool) return { ...params, billing: { chargedUnits: 1 } };
    if (params.endpoint === catalog.params.endpoint) return { asin, attributes: { ...trayBox, number_of_items: [{ value: 5 }] } };
    return { restrictions: [{ reasons: [{ reasonCode: 'NOT_ELIGIBLE', message: 'This product has other listing limitations' }] }] };
  });
  const read = (...items) => run(input(...items), () => client);
  const [access, early] = await read(accessRead(asin), catalog);
  assert.equal(early.status, 'not_sent');
  const listing = { id: access.id, status: 'own_label', reason: 'existing listing only' };
  answer({ ...traySpec, listing });
  const [original] = await read(catalog);
  assert.equal(task(asin).catalog.status, 'unknown'); // the one-piece assumption does not match
  answer({ correct: 'spec', reason: 'four trays plus one rack' });
  assert.equal(task(asin).next, 'check_access');
  assert.deepEqual(task(asin).catalog.items, [5]);
  answer({ ...traySpec, listing, components: [{ id: 'tray', perSet: 4 }, { id: 'rack', perSet: 1 }],
    catalogCounts: { items: 5, reason: 'rack included' } });
  assert.equal(task(asin).next, 'check_package');
  assert.partialDeepStrictEqual(task(asin).catalog, { id: original.id, packageEvidence: { id: original.id },
    weightConflict: { packageKg: 2.5, itemKg: 2.61, displayMatch: false } });
  answer(traySpec, second);
  const results = await read(history(asin), demand, history(second), catalog);
  assert.deepEqual(results.map(r => r.status), ['not_sent', 'not_sent', 'reuse', 'reuse']);
  assert.equal(results[3].id, original.id);
  assert.equal(status().pendingRequests.length, 0);
  const addresses = 'US pack';
  act('wait', { asin, reason: 'net exceeds carton', resumeWhen: addresses });
  const change = { addresses, kind: 'supports', tool: catalog.tool, id: original.id, quote: '2610', reason: 'same original' };
  assert.throws(() => act('resume', { asin, change }), /同一依据/);
  const eligible = act('resume', { asin, change: { kind: 'correction', reference: 'sample A', quote: 'carton', reason: 'measured', addresses } });
  assert.equal(task(asin), undefined);
  act('compare', { display: eligible.display, shown: [asin], selected: [asin], reason: 'measured carton' });
  assert.equal(task(asin).next, 'check_package');
  const sample = { asin, source: 'owner_confirmed_sample', cm: [20, 20, 20], kg: 2.8, evidence: 'sample A' };
  const measured = version => answer({ correct: 'pricing', reason: 'measured carton', terms: { package: { ...sample, version } } });
  for (const version of [undefined, 1]) assert.throws(() => measured(version), /实测/);
  measured(2);
  assert.equal(task(asin).catalog.weightConflict, undefined);
  assert.equal((await read(history(asin)))[0].status, 'reuse');
  assert.equal(get(db, task(asin).id).terms.catalog, original.id);
  assert.deepEqual(client.sent, [catalog.tool, catalog.tool, 'keepa_trend', 'keepa_trend']);
});

test('two independent failures keep the first verified pause in either return order', async (t) => {
  for (const first of [0, 1]) {
    const { asin, second, input, run, status, closeStopped } = groupFixture(t);
    const waits = [Promise.withResolvers(), Promise.withResolvers()];
    const sent = [];
    const calls = [asin, second].map((child, i) => run(input(accessRead(child)), () => immediateClient(() => {
      sent.push(child);
      return waits[i].promise;
    })));
    await nextTurn();
    assert.equal(sent.length, 2);
    const finish = async (i) => {
      waits[i].resolve(block(failureText));
      const [row] = await calls[i];
      assert.equal(row.status, 'failed');
      return row.id;
    };
    const recorded = await finish(first);
    const pause = status();
    assert.equal(pause.failure.id, recorded);
    assert.equal(pause.pendingRequests.length, 1);
    assert.throws(() => closeStopped(recorded), /在途/);
    const other = await finish(1 - first);
    const settled = status();
    assert.equal(settled.pendingRequests.length, 0);
    assert.equal(settled.failure.id, recorded);
    assert.equal(settled.failure.reason, pause.reason);
    assert.throws(() => closeStopped(other), /核实/);
    assert.equal(closeStopped(recorded).aborted.receipt, recorded);
    assert.equal(status().report.registered, false);
  }
});

test('a parallel SP-API reply allows exact multi-case reuse or stops queued reads before send', async t => {
  for (const failed of [false, true]) {
    const { store, asin, second, status, input, run, catalog, history, detail } = groupFixture(t, 5, 2, 'D');
    const requests = failed ? [history(asin), accessRead(asin)] :
      [history(asin), catalog, detail, history(second), history(asin)];
    const original = input(...requests);
    const wait = Promise.withResolvers(), sent = [], opened = [], closed = [];
    const work = run(original, (_, [provider]) => {
      opened.push(provider);
      return mockClient(async (_tool, params, { beforeSend }) => {
        if (provider === 'sellersprite') await wait.promise;
        beforeSend();
        sent.push(provider);
        if (provider === 'sp_api') return failed ? block(failureText) : { asin, attributes: {} };
        return { ...params, billing: { chargedUnits: 1 } };
      }, { close: () => closed.push(provider) });
    });
    await nextTurn();
    assert.deepEqual(opened, ['sellersprite', 'sp_api']);
    assert.deepEqual(sent, ['sp_api']);
    assert.equal(status().pendingRequests.length, 1);
    if (failed) assert.equal(status().action, 'paused');
    wait.resolve();
    const rows = await work;
    assert.deepEqual(closed.sort(), opened);
    const reopened = status();
    assert.equal(reopened.pendingRequests.length, 0);
    assert.equal(reopened.reads.length, failed ? 2 : 4);
    assert.equal(sent.length, failed ? 1 : 4);
    assert.equal(pending(store.db).sellersprite.net, failed ? 5 : 2);
    if (failed) {
      assert.deepEqual(rows.map(r => r.status), ['not_sent', 'failed']);
      for (const row of rows) assert.equal(reopened.reads.find(r => r.id === row.id).status, row.status);
    } else {
      assert.deepEqual(rows.map(r => r.status), Array(5).fill('reuse'));
      assert.equal(rows[0].id, rows[4].id);
      await assert.rejects(run(original, assert.fail), /问题已变化/);
      const recovered = await run(input(...requests), assert.fail);
      assert.deepEqual(recovered.map(r => r.id), rows.map(r => r.id));
    }
  }
});

test('a service stop permits only original settlement before an explicit unregistered end', async (t) => {
  const f = groupFixture(t);
  const { db, store, asin, second, task, status, act, input, run, closeStopped } = f;
  const id = status().batch;
  sourceFirst(f);
  const { assistance: [model] } = act('prepareOffers', { asin, cardQuestion: task(asin).question,
    reason: 'resolve ambiguous contents', offers: [{ offer: '987', title: 'tray' }] });
  store.db.prepare("INSERT INTO openai_request_ledger(status,logical_request_id) VALUES ('in_progress',?)").run(model.key);
  const page = act('prepare', { route: 3 }).attempts.at(-1);
  act('take', { asin, binding: { loggedIn: true, targetId: 'local', tabId: 't1', offer: '987' } });
  const [failed] = await run(input(accessRead(second)), () => immediateClient(() => block(failureText)));
  assert.equal(failed.status, 'failed');
  const show = () => {
    const site = library(displayReport(db, id, null, store.db));
    const { batches, previews: [shown] } = site.refresh();
    assert.equal(batches.length, 0);
    assert.equal(shown.formalDeliveries, 0);
    assert.match(site.read(shown.id).html, /停派原因.*SP-API/);
    return shown.stage;
  };
  const close = () => closeStopped(failed.id);
  assert.match(show(), /暂停/);
  assert.equal(status().pendingRequests.length, 2);
  assert.throws(close, /在途/);
  assert.throws(() => act('observe', { route: 1 }), /暂停/);
  assert.throws(() => act('release', { asin: second }), /归属/);
  const change = store.db.prepare('UPDATE openai_request_ledger SET status=? WHERE logical_request_id=?');
  change.run('pending_recovery', model.key);
  act('release', { asin });
  assert.throws(close, /在途/);
  saveReceipt(store.db, day, page.request.tool, page.request.params, {
    items: [], dataMode: 'NEAR_30_DAYS', page: { cursor: 0, hasMore: false },
  });
  assert.throws(() => act('unavailable', { key: page.key }), /已有登记/);
  act('receive', { key: page.key });
  assert.equal(status().pendingRequests[0].status, 'held');
  assert.throws(close, /在途/);
  change.run('failed_known', model.key);
  store.db.exec("INSERT INTO queue_state VALUES ('paused')");
  assert.throws(close, /暂停/);
  store.db.exec("UPDATE queue_state SET status='active'");
  const closed = close();
  assert.equal(closed.report.registered, false);
  assert.equal(closed.report.aborted.receipt, failed.id);
  assert.match(show(), /中止/);
  assert.throws(() => act('answer', { asin }), /中止/);
});

test('a nested meter cannot hide a charge. A new ambiguous bill persists a batch stop', async (t) => {
  const charged = { billing: { chargedUnits: 0 }, structuredContent: { _billing: { chargedUnits: 1 } } };
  const bill = inspectMcpReceiptBilling(charged);
  assert.deepEqual([bill.ss_mcp, bill.uncertain], [1, true]);
  const { store, read, status } = sampleBatch(t, 'billing', 3, 1, 1);
  const client = immediateClient(() => charged);
  const dispatch = () => read(client, { route: 1 });
  await assert.rejects(dispatch, /未明/);
  assert.equal(status().action, 'paused');
  assert.equal(pending(store.db).held, 1);
  await assert.rejects(dispatch);
  assert.equal(client.sent.length, 1);
});

function olderTrays(t) {
  const store = setup(t, 5);
  const db = progress(':memory:');
  t.after(() => db.close());
  const [asin, missing, known] = ['B000000001', 'B000000002', 'B000000003'];
  const old = '2026-12-25';
  const config = { target: 1, slots: 1, started: Date.now(), deadline: permit.deadline };
  const target = tray(asin);
  const page = (...items) => ({ items, dataMode: 'NEAR_30_DAYS', page: { cursor: 0, hasMore: false } });
  const status = (id, input) => batchStatus(db, store.db, id, input);
  const act = (id, op, fields) => status(id, { question: status(id).question, op, ...fields });
  const choose = (id, selected) => act(id, 'compare', { display: status(id).display,
    shown: status(id).choices.map(c => c.row.asin), selected, reason: 'retail set' });
  openBatch(db, { ...config, id: 'before', asOf: old }, store.db);
  saveReceipt(store.db, old, 'asin_list', requestUS({ asOf: old }).params,
    page(target, { ...target, asin: missing }, { ...target, asin: known }));
  act('before', 'observe', { route: 1 });
  choose('before', [asin]);
  act('before', 'identify', { asin });
  const close = act('before', 'close', { reason: 'stop while evidence is incomplete' });
  act('before', 'register', { artifact: close.report });
  const id = 'after';
  openBatch(db, { ...config, id, target: 3, slots: 3, asOf: day }, store.db);
  const grant = { ...permit, batch: id };
  const read = (task, client) => readBatch(db, store, client, id, {
    asin: task.asin, question: status(id).question, request: task.request, cardQuestion: task.question,
  }, grant);
  const group = (tasks, client) => readGroup(db, store, id, { op: 'reads', question: status(id).question,
    items: tasks.map(({ asin, question: cardQuestion, request }) => ({ asin, cardQuestion, request })) }, grant, () => client);
  const select = () => choose(id, [asin, missing, known]).tasks;
  const seed = tasks => saveReceipt(store.db, day, 'asin_list', tasks.find(t => t.asin === known).request.params,
    page({ ...target, asin: known, price: 43 }));
  return { db, store, id, old, asin, missing, known, target, page, status, act, read, group, select, seed };
}

test('跨日先复用再合查，缺行不借用，旧版、错款和中断重发都被拦住', async (t) => {
  const { db, store, id, old, asin, missing, known, target, page, status, act, read, group, select, seed } = olderTrays(t);
  const reply = subjects => ({ ...page(...subjects.map(child => child === missing
    ? { ...target, asin: 'B000000006' } : { ...target, asin: child, price: 37 })), billing: { chargedUnits: 1 } });
  const control = olderTrays(t), separate = control.select(), direct = [];
  control.seed(separate);
  const single = immediateClient((_tool, params) => reply(params.asins));
  for (const item of separate) direct.push(await control.read(item, single));
  const slow = Promise.withResolvers(), started = Promise.withResolvers();
  const client = immediateClient((_tool, request) => {
    assert.deepEqual(request.asins, [asin, missing]);
    assert.equal(request.page.size, 2);
    started.resolve();
    return slow.promise;
  });
  await assert.rejects(read({ asin, question: 'early' }, client), /问题/);
  const tasks = select();
  const task = tasks.find(t => t.asin === asin);
  assert.equal(task.step, 'refresh');
  assert.equal(task.id, undefined);
  const wrong = structuredClone(task);
  wrong.request.params.asins = ['B000000002'];
  await assert.rejects(read(wrong, client), /当前步骤/);
  assert.throws(() => act(id, 'identify', { asin }), /同期/);
  const saved = seed(tasks);
  const first = group(tasks.map(({ asin, question }) => ({ asin, question })), client);
  await Promise.race([started.promise, first]);
  const waiting = status(id).pendingRequests;
  assert.equal(waiting.length, 1);
  const pendingId = waiting[0].id;
  assert.deepEqual(await read(task, client), { status: 'held', id: pendingId });
  assert.equal(lookup(store.db, { ...task.request, day }).status, 'held');
  slow.resolve(reply([missing, asin]));
  const replies = await first;
  assert.deepEqual(replies.map(r => r.id), tasks.map(t => t.asin === known ? saved : pendingId));
  assert.match(replies.find(r => r.asin === missing).issue, /未唯一命中/);
  assert.match(status(id).tasks.find(t => t.asin === missing).refresh.issue, /未唯一命中/);
  assert.equal(replies.find(r => r.asin === asin).issue, undefined);
  const check = (params) => lookup(store.db, { ...task.request, day, params: { ...task.request.params, ...params } });
  assert.deepEqual(check(), { id: pendingId, status: 'reuse' });
  assert.equal(check({ includeFields: ['missingField'] }).status, 'absent');
  assert.equal(check({ price: { min: 1 } }).status, 'absent');
  const points = [control, { store }].map(c => pending(c.store.db).sellersprite.spent);
  assert.deepEqual(replies.map(r => r.issue), direct.map(r => r.issue));
  const sends = [single.sent.length, client.sent.length];
  assert.deepEqual([sends, points], [[2, 1], [2, 1]]);
  t.diagnostic(JSON.stringify({ refresh: { subjects: 3, reused: 1, missing: 1, sends, points } }));
  assert.throws(() => act(id, 'identify', { asin: missing }), /未唯一命中/);
  act(id, 'finish', { asin: missing, reason: 'missing from original' });
  act(id, 'identify', { asin: known });
  act(id, 'wait', { asin: known, reason: 'package missing', resumeWhen: 'current catalog' });
  assert.equal(status(id).tasks[0].step, 'identify');
  assert.throws(() => act(id, 'identify', { asin, version: 1 }), /旧版/);
  const now = act(id, 'identify', { asin });
  assert.equal(now.tasks[0].id, asin + '-v2');
  const states = db.prepare('SELECT state FROM cases ORDER BY rowid').all().map((r) => JSON.parse(r.state));
  assert.deepEqual(states.map((c) => [c.asOf, c.target.price]), [[old, 35], [day, 43], [day, 37]]);
  assert.equal(states[2].quotes, undefined);
  assert.equal(states[2].review, undefined);
  assert.equal(client.sent.length, 1);
  const request = accessRead(asin);
  const prohibited = { asin, restrictions: [{ reasons: [{ message: 'This product type is prohibited.' }] }] };
  const resultAccess = await read({ ...now.tasks[0], request }, immediateClient(() => prohibited));
  assert.equal(resultAccess.access, 'prohibited');
  assert.equal(status(id).tasks.length, 0);
  assert.equal(db.prepare("SELECT state ->> '$.outcome' outcome FROM cases WHERE id=?").get(now.tasks[0].id).outcome,
    'prohibited');
});

test('合查排队时任一子体退出，原申请整笔取消，不移用或重发', async (t) => {
  const { store, id, missing, status, act, group, select } = olderTrays(t);
  const results = await group(select(), mockClient((_tool, _request, { beforeSend }) => {
    act(id, 'wait', { asin: missing, reason: 'unit changed', resumeWhen: 'new dimensions' });
    beforeSend();
    assert.fail('sent after withdrawal');
  }));
  assert.deepEqual(results.map(r => r.status), ['not_sent', 'not_sent', 'not_sent']);
  assert.equal(new Set(results.map(r => r.id)).size, 1);
  assert.equal(pending(store.db).sellersprite.net, 5);
  assert.equal(status(id).pendingRequests.length, 0);
  assert.ok(status(id).tasks.every(t => t.refresh.status === 'not_sent'));
  const fresh = await group(status(id).tasks, immediateClient((_tool, params) => {
    assert.equal(params.asins.includes(missing), false);
    return { items: [], dataMode: 'NEAR_30_DAYS', billing: { chargedUnits: 1 } };
  }));
  assert.ok(fresh.every(r => r.issue && r.id !== results[0].id));
  assert.deepEqual([status(id).reads.length, pending(store.db).sellersprite.net], [5, 4]);
});
