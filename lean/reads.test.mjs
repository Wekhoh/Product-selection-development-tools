import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempDisposableSync } from 'node:fs';
import { backup } from 'node:sqlite';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { SelectionStore } from '../src/store.mjs';
import { OpenAiBudgetLedger } from '../src/openai/budget-ledger.mjs';
import { requestUS } from './domestic-us.mjs';
import { lookup, pending } from './locks.mjs';
import { readForStep, readBatch, readGroup, refreshBalances } from './reads.mjs';
import { get, progress } from './progress.mjs';
import { researchStatus } from './assessment.mjs';
import { comparisonTask } from './comparison.mjs';
import { digest, receipt, spReadStatus, unlistedTrend, discardedPageMeter } from './receipts.mjs';
import { restrictionFacts } from './fees/evidence.mjs';
import { isolatedHost, saveReceipt } from './ledger.fixture.mjs';
import { authorize, batchStatus, dispatchGrant, displayReport, inspectPage, openBatch } from './batch.mjs';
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

async function setup(t, remaining = 1) {
  const store = new SelectionStore(':memory:');
  const modelLedger = new OpenAiBudgetLedger(store, { testMode: true });
  t.after(() => modelLedger.close());
  t.after(() => store.close());
  await store.executeGuardedRequest(
    {
      account_scope: 'selection',
      provider: 'sellersprite',
      tool_name: 'quota_remaining',
      tool_version: 'v2',
      params: {},
      estimated_ss_mcp_units: 0,
      observation_cutoff_date: day,
    },
    async () => ({ payload: { remainingUnits: remaining }, ss_mcp_units: 0 })
  );
  return store;
}

test('two exact free quota reads on the existing store, never a billed or uncertain retry', async (t) => {
  const store = new SelectionStore(':memory:');
  const budget = new OpenAiBudgetLedger(store, { testMode: true });
  t.after(() => {
    budget.close();
    store.close();
  });
  const sent = [];
  const client = {
    supports: () => true,
    validate: () => {},
    callTool: async (tool, params) => {
      sent.push(tool);
      if (tool === 'query_quota') {
        assert.deepEqual(params.returnFields, ['remainingTotal', 'costThisCall']);
        return { remainingTotal: 5, costThisCall: 0 };
      }
      assert.deepEqual(params, {});
      return { structuredContent: { remainingUnits: 7 }, content: [{ type: 'text', text: '{"remainingUnits":7}' }] };
    },
  };
  let opens = 0;
  const read = () => refreshBalances(store, () => { opens++; return client; }, permit);
  assert.equal((await read()).sellersprite.net, 7);
  assert.equal((await read()).sif.net, 5);
  assert.deepEqual(sent, ['quota_remaining', 'query_quota']);
  assert.equal(opens, 1);
  const later = { ...permit, day: '2026-12-27' };
  client.callTool = async () => ({ remainingUnits: 8, billing: { chargedUnits: 1 } });
  await assert.rejects(refreshBalances(store, client, later), /未明/);
  await assert.rejects(refreshBalances(store, client, later), /占用/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM api_request_ledger').get().n, 3);
});

test('only concordant native meters settle discarded pages as failures, never as product evidence', async (t) => {
  const store = await setup(t, 20);
  const payload = { items: [{ contact_name: 'never retain' }], page: { cursor: 0 }, dataMode: 'NEAR_30_DAYS', dataMonth: null };
  const billing = { chargedUnits: 1, remainingUnits: 19, requestId: '00000000-0000-0000-0000-000000000000' };
  const block = part => ({ type: 'text', text: JSON.stringify(part) });
  const raw = { isError: false, structuredContent: { ...payload, billing }, content: [block(payload), block({ billing })] };
  for (const altered of [
    { ...raw, isError: true }, { ...raw, content: [block(payload)] },
    ...[{ chargedUnits: 0 }, { requestId: 'another' }, { remainingUnits: 17 }].map(change =>
      ({ ...raw, content: [block(payload), block({ billing: { ...billing, ...change } })] })),
  ]) assert.equal(discardedPageMeter(altered), undefined);
  const req = requestUS({ asOf: day, route: 3 });
  let calls = 0;
  const client = { supports: () => true, validate() {}, callTool: () => { calls++; return raw; } };
  const result = await readForStep(store, client, req, permit);
  assert.equal(result.status, 'failed');
  const row = store.db.prepare('SELECT * FROM api_request_ledger WHERE rowid=?').get(result.id);
  assert.deepEqual([row.status, row.billing_status, row.ss_mcp_units, row.repeat_submission_allowed,
    row.unknown_reserved_ss_mcp_units, row.response_payload_json, row.payload_sha256],
    ['failed', 'known', 1, 0, 0, null, digest(raw)]);
  assert.equal(JSON.stringify(row).includes('never retain'), false);
  assert.throws(() => receipt(store.db, result.id, 'asin_list'), /未成功/);
  assert.equal((await readForStep(store, client, req, permit)).status, 'held');
  assert.equal(calls, 1);
});

test('a withheld discovery receipt can bind one distinct free reading, never a second business call', async (t) => {
  const store = await setup(t, 10);
  const req = requestUS({ asOf: day, route: 3 });
  const withheld = { billing: { chargedUnits: 1 }, items: [{ contact_name: 'private sample' }] };
  let sent = 0;
  const client = { supports: () => true, validate() {}, callTool: async (tool) => {
    sent++;
    if (tool === 'asin_list') return withheld;
    assert.equal(tool, 'quota_remaining');
    return { structuredContent: { remainingUnits: 9, billing: { chargedUnits: 0 } } };
  } };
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
  assert.equal(sent, 2);
  assert.deepEqual(store.db.prepare('SELECT rowid,* FROM api_request_ledger WHERE rowid=?').get(row.rowid), row);
});

test('actual store reserves before dispatch, one slot, no retry after uncertainty or across a cutoff', async (t) => {
  const store = await setup(t);
  const request = requestUS({ asOf: day });
  let sends = 0;
  const finish = Promise.withResolvers();
  const client = {
    supports: () => true,
    validate: () => {},
    callTool: async () => {
      sends++;
      assert.equal(pending(store.db).sellersprite.net, 0);
      return finish.promise;
    },
  };
  const inflight = readForStep(store, client, request, permit);
  assert.equal((await readForStep(store, client, request, permit)).status, 'held');
  assert.equal((await readForStep(store, client, requestUS({ asOf: day, group: 'B' }), permit)).status, 'paused');
  finish.resolve({ items: [] });
  await assert.rejects(inflight, /未明/);
  const next = '2026-12-27';
  assert.equal((await readForStep(store, client, { ...request, asOf: next }, { ...permit, day: next })).status, 'held');
  assert.equal(sends, 1);
});

test('same receipt is reused, unsupported or early research does not enter the ledger', async (t) => {
  const store = await setup(t, 3);
  const request = requestUS({ asOf: day });
  let sends = 0;
  const client = {
    supports: () => true,
    validate: () => {},
    callTool: async () => {
      sends++;
      return { items: [], page: { cursor: 0 }, dataMode: 'NEAR_30_DAYS', billing: { chargedUnits: 1 } };
    },
  };
  const read = (grant, order = request, card) => readForStep(store, client, order, grant, card);
  await assert.rejects(read({ ...permit, deadline: 1 }), /停机/);
  await assert.rejects(
    read(permit, { ...request, tool: 'keyword_google_trend' }, { step: 'sourcing', asOf: day }),
    /步骤/
  );
  const first = await read(permit);
  const second = await read(permit);
  assert.equal(first.id, second.id);
  assert.equal(sends, 1);
  assert.equal(pending(store.db).sellersprite.net, 2);
  let checks = 0;
  await assert.rejects(read({ ...permit, check: () => ++checks === 1 }, requestUS({ asOf: day, group: 'B' })), /停机/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM api_request_ledger').get().n, 2);
});

test('card price, supplier cost and research reads persist in the existing schema in that order', async (t) => {
  const store = await setup(t, 4);
  const asin = 'B000000001';
  const card = { step: 'pricing', asin, asOf: day, pages: [], target: { asin } };
  const client = {
    supports: () => true,
    validate: () => {},
    callTool: async () => ({
      items: [],
      billing: { chargedUnits: 1 },
      page: { cursor: 0 },
      dataMode: 'NEAR_30_DAYS',
    }),
  };
  const read = (tool, params) =>
    readForStep(
      store,
      client,
      { provider: 'sellersprite', tool, params: { marketplace: 'US', ...params } },
      permit,
      card
    );
  const params = { keyword: 'tray', orderField: 'total_units', desc: true, page: { size: 100, cursor: 0 } };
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
  const store = await setup(t, 4);
  let calls = 0;
  const client = {
    supports: () => true,
    validate: () => {},
    callTool: async () => ({
      reviews: [],
      allStarsDone: ++calls === 1,
      billing: { chargedUnits: 1 },
    }),
  };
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
    const read = (child) =>
      readForStep(
        store,
        client,
        { provider: 'sellersprite', tool, params: { marketplace: 'US', star: [1, 2, 3], asin: child, size: 20 } },
        { ...permit, recordRead: (id) => card.reads.push({ id, tool, step: card.step }) },
        card
      );
    await read(asin);
    if (i) await read(card.target.parent);
    else await assert.rejects(read(card.target.parent), /评论补查/);
  }
  assert.equal(calls, 3);
  assert.equal(pending(store.db).sellersprite.net, 1);
});

test('persist request before reading, concurrent unrelated progress and exact receive after reconnect', async (t) => {
  const store = await setup(t, 4);
  using db = progress(':memory:');
  const id = 'memory';
  const grant = { ...permit, batch: id };
  openBatch(db, { id, asOf: day, target: 2, slots: 1, started: Date.now(), deadline: grant.deadline });
  const status = (input) => batchStatus(db, store.db, id, input);
  const reply = Promise.withResolvers();
  let calls = 0;
  const client = {
    supports: () => true,
    validate: () => {},
    callTool: () => {
      calls++;
      return reply.promise;
    },
  };
  const read = (input) => readBatch(db, store, client, id, input, grant);
  const input = { question: status().question, route: 1 };
  const pending = read(input);
  const waiting = status();
  assert.equal(waiting.pendingRequests[0].status, 'requested');
  await assert.rejects(read(input), /问题/);
  const other = status({ question: waiting.question, op: 'observe', route: 3 });
  assert.throws(
    () => status({ question: other.question, op: 'receive', key: waiting.pendingRequests[0].key }),
    /不能重发/
  );
  reply.resolve({ items: [], page: { cursor: 0 }, dataMode: 'NEAR_30_DAYS', billing: { chargedUnits: 1 } });
  const { key } = await pending;
  const done = status({ question: other.question, op: 'receive', key });
  assert.equal(done.coverage['1:A'], 'empty');
  assert.equal(done.coverage['3:A'], 'absent');
  assert.equal(done.pendingRequests.length, 0);
  client.supports = () => false;
  const optional = await read({ question: done.question, route: 5, index: 0 });
  assert.equal(optional.status, 'unavailable');
  assert.equal(status().coverage['5:0'], 'unavailable');
  assert.equal(status().pendingRequests.length, 0);
  assert.equal(status().action, 'discover');
  assert.equal(calls, 1);
});

test('a queued seller call sees a later stop before HTTP. An altered grant cannot reach any transport', async (t) => {
  const store = await setup(t, 4);
  using db = progress(':memory:');
  const id = 'queue',
    grant = { ...permit, batch: id, slots: 1, target: 2 };
  const batch = openBatch(db, { id, asOf: day, target: 2, slots: 1, started: Date.now(), deadline: grant.deadline });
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
  const status = () => batchStatus(db, store.db, id);
  const queued = readBatch(db, store, client, id, { question: status().question, route: 1 }, grant);
  assert.equal(status().pendingRequests.length, 1);
  batchStatus(db, store.db, id, { question: status().question, op: 'pause', reason: 'owner stop' });
  await assert.rejects(queued, /dispatch stopped/);
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/list']);
  assert.equal(pending(store.db).sellersprite.net, 4);
});

test('a charged but truncated reply closes the page and keeps billing and the original', async (t) => {
  const store = await setup(t, 4);
  using db = progress(':memory:');
  const id = 'truncated',
    grant = { ...permit, batch: id };
  openBatch(db, { id, asOf: day, target: 2, slots: 1, started: Date.now(), deadline: grant.deadline });
  let sent = 0;
  const client = {
    supports: () => true,
    validate: () => {},
    callTool: async () => ({
      items: [],
      page: { truncated: true, cursor: 0 },
      dataMode: 'NEAR_30_DAYS',
      billing: { chargedUnits: ++sent },
    }),
  };
  const status = () => batchStatus(db, store.db, id);
  const received = await readBatch(db, store, client, id, { question: status().question, route: 1 }, grant);
  const inspect = () => inspectPage(db, store.db, id, { key: received.key });
  assert.equal(inspect().status, 'unusable');
  const plan = batchStatus(db, store.db, id, { question: status().question, op: 'receive', key: received.key });
  assert.equal(plan.pendingRequests.length, 0);
  assert.equal(plan.coverage['1:A'], 'unusable');
  assert.equal(inspect().ref.id, received.id);
  assert.match(inspect().issues[0], /截断/);
  assert.equal(pending(store.db).sellersprite.net, 3);
  assert.equal(sent, 1);
});

test('two active products reuse the same page. A new ban also stops an already assigned product', async (t) => {
  const store = await setup(t, 8);
  using db = progress(':memory:');
  const id = 'keywords',
    asin = 'B000000001',
    other = 'B000000002';
  const grant = { ...permit, batch: id };
  openBatch(db, { id, asOf: day, target: 2, slots: 2, started: Date.now(), deadline: grant.deadline });
  const status = () => batchStatus(db, store.db, id);
  const act = (op, fields) => batchStatus(db, store.db, id, { question: status().question, op, ...fields });
  const origin = {
    asin,
    title: 'tray',
    price: 35,
    monthlySales: 100,
    monthlySalesScope: 'representative_variant',
    reviewCount: 1,
    bestSellingVariant: true,
    availableDate: '2026-11-15',
  };
  const page = (items) => ({
    items,
    page: { cursor: 0, hasMore: false },
    dataMode: 'NEAR_30_DAYS',
    billing: { chargedUnits: 1 },
  });
  let sent = 0;
  const slow = Promise.withResolvers();
  const client = {
    supports: () => true,
    validate: () => {},
    callTool: async () => {
      sent++;
      if (sent === 1) return page([origin, { ...origin, asin: other }]);
      if (sent === 2) return slow.promise;
      if (sent === 5) return page([{ ...origin, rating: 3.9 }]);
      return page([]);
    },
  };
  const discovery = await readBatch(db, store, client, id, { question: status().question, route: 1 }, grant);
  act('receive', { key: discovery.key });
  act('compare', {
    display: status().display, shown: status().choices.map((item) => item.row.asin),
    selected: [asin, other],
    reason: 'product use',
  });
  for (const child of [asin, other]) {
    const task = act('identify', { asin: child }).tasks.find((row) => row.asin === child);
    act('answer', {
      asin: child,
      answer: {
        id: task.id,
        question: task.question,
        text: 'tray',
        description: 'tray',
        buyerNeed: 'carry drinks', core: 'tray with rim',
        components: [{ id: 'tray', perSet: 1 }],
        reason: 'one',
      },
    });
  }
  const query = (keyword, gap, size = 100, child = asin) => {
    const plan = status();
    const request = {
      provider: 'sellersprite',
      tool: 'asin_list',
      gap,
      params: { marketplace: 'US', keyword, orderField: 'total_units', desc: true, page: { size, cursor: 0 } },
    };
    return readBatch(
      db,
      store,
      client,
      id,
      {
        question: plan.question,
        asin: child,
        cardQuestion: plan.tasks.find((row) => row.asin === child)?.question,
        request,
      },
      grant
    );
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
  assert.equal(sent, 2);
  await query('caddy');
  await assert.rejects(query('organizer'), /补第三词/);
  assert.equal(sent, 3);
  await query('organizer', { kind: 'unidentified', source: 'listing', reason: 'no target or confirmed peers' });
  await assert.rejects(query('holder'), /用尽/);
  assert.equal(sent, 4);
  assert.equal(status().reads.length, 4);
  assert.equal(status().pendingRequests.length, 0);
  const again = await readBatch(db, store, client, id, { question: status().question, route: 3 }, grant);
  act('receive', {
    key: again.key,
    decisions: { [asin]: { exclude: '禁售', quote: 'tray', reason: 'known exclusion' } },
  });
  assert.deepEqual(
    status().tasks.map((row) => row.asin),
    [other]
  );
  await assert.rejects(query('second'), /问题/);
  assert.equal(sent, 5);
});

async function groupFixture(t, units = 5, slots = 2, group = 'A') {
  const store = await setup(t, units);
  const db = progress(':memory:');
  t.after(() => db.close());
  const id = 'same-group', grant = { ...permit, batch: id };
  const asin = 'B000000001', second = 'B000000002';
  const children = [asin, second, 'B000000003'].slice(0, slots);
  openBatch(db, { id, asOf: day, target: slots, slots, started: Date.now(), deadline: permit.deadline });
  const status = () => batchStatus(db, store.db, id);
  const act = (op, args) => batchStatus(db, store.db, id, { op, question: status().question, ...args });
  const availableDate = group === 'D' ? '2026-09-26' : '2026-11-15';
  saveReceipt(store.db, day, 'asin_list', requestUS({ asOf: day, group }).params, {
    items: children.map((asin) => ({ asin, title: 'tray', price: 35, monthlySales: 300,
      monthlySalesScope: 'representative_variant', bestSellingVariant: true, reviewCount: 4, availableDate })),
    dataMode: 'NEAR_30_DAYS', page: { cursor: 0, hasMore: false },
  });
  const seen = act('observe', { route: 1, group });
  act('compare', { display: seen.display, shown: seen.choices.map((c) => c.row.asin), selected: children, reason: 'different kits' });
  const task = (asin) => status().tasks.find((r) => r.asin === asin);
  for (const child of children) {
    act('identify', { asin: child });
    const { id, question } = task(child);
    act('answer', { asin: child, answer: { id, question, text: 'tray', description: 'tray',
      buyerNeed: 'carry drinks', core: 'tray with rim',
      components: [{ id: 'tray', perSet: 1 }], reason: 'one' } });
  }
  const catalog = { provider: 'sp_api', tool: 'sp_api_read_only', params: { region: 'NA',
    endpoint: 'catalogItems_getCatalogItem', parameters: { asin, marketplaceIds: ['ATVPDKIKX0DER'] } } };
  const history = (asin) => ({ provider: 'sellersprite', tool: 'keepa_trend', params: { asin, marketplace: 'US' } });
  const detail = { provider: 'sellersprite', tool: 'asin_detail', params: { marketplace: 'US', asins: [asin] } };
  const demand = { provider: 'sellersprite', tool: 'category_demand_report', params: {
    categoryId: '12:34', days: 365, marketplace: 'US',
  } };
  const input = (...items) => ({ op: 'reads', question: status().question, items: items.map((request) => {
    const child = request.params.asin ?? request.params.parameters?.asin ?? asin;
    return { asin: child, cardQuestion: task(child).question, request };
  }) });
  const run = (input, connect) => readGroup(db, store, id, input, grant, connect);
  return { db, store, asin, second, status, act, task, input, run, catalog, history, demand, detail, availableDate };
}

function sourceFirst({ store, asin, act, task, availableDate }) {
  const id = saveReceipt(store.db, day, 'keepa_trend', { asin }, {
    asin, ts: [availableDate, day].map((date) => Date.parse(date) / 1000), series: { buybox: [35, 35] },
  });
  const page = saveReceipt(store.db, day, 'asin_list',
    { keyword: 'tray', desc: true, orderfield: 'total_units', page: { size: 100, cursor: '0' } }, { items: [] });
  const a = task(asin);
  act('answer', { asin, answer: { id: a.id, question: a.question, records: { [asin]: id },
    pages: [page], comparables: [], packaging: [], reason: 'single kit' } });
}

function enterResearch({ db, asin, task }) {
  db.prepare("UPDATE cases SET state=json_set(state,'$.step','research','$.supply',json(?),'$.scenarios',json(?)) WHERE id=?")
    .run(JSON.stringify({ action: 'continue' }), JSON.stringify([{ saleUsd: 40, margin: 0.32, meetsFloor: true }]), task(asin).id);
}

test('a revised kit explicitly adopts the same bid and exposure receipts once and locks its choices', async (t) => {
  const f = await groupFixture(t);
  const { db, store, asin, second, task, input, run, act, status } = f;
  const items = [asin, second].map((asin) => ({ asin, title: 'tray', monthlySales: 100, reviewCount: 5,
    bestSellingVariant: true, monthlySalesScope: 'representative_variant', availableDate: '2026-11-15' }));
  const pages = ['tray', 'stand'].map((keyword) => saveReceipt(store.db, day, 'asin_list',
    { keyword, desc: true, orderfield: 'total_units', page: { size: 100, cursor: '0' } }, { items, page: { hasMore: false } }));
  db.prepare("UPDATE cases SET state=json_set(state,'$.pages',json(?)) WHERE id=?")
    .run(JSON.stringify(pages.map((id) => receipt(store.db, id, 'asin_list').ref)), task(asin).id);
  const keywords = ['tray'];
  const bid = { tool: 'keyword_batch_info', provider: 'sellersprite', params: { marketplace: 'US', keywords }, evidence: { keywords } };
  const exposure = { tool: 'ops_get_listing_traffic_overview', provider: 'sif',
    params: { asin, timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: false },
    evidence: { sameType: [asin, second], typePages: pages } };
  const ids = [bid, exposure].map(({ tool, provider, params }) => saveReceipt(store.db, day, tool, params,
    provider === 'sif' ? { overview: { nf: { ratio: 0 } } } : { items: [{ keyword: 'tray', exactPpc: 1 }] }, { provider }));
  const read = () => run(input(bid, exposure, bid), assert.fail);
  const choices = (changes) => researchStatus(store.db, get(db, task(asin).id), changes);
  enterResearch(f);
  assert.deepEqual((await read()).map((r) => r.id), [...ids, ids[0]]);
  const { id, question } = task(asin);
  act('answer', { asin, answer: { id, question, correct: 'spec', reason: 'two trays' } });
  enterResearch(f);
  assert.deepEqual(choices().keywords, []);
  assert.deepEqual((await read()).map((r) => r.status), ['reuse', 'reuse', 'reuse']);
  assert.throws(() => choices({ keywords: ['stand'] }), /取价后/);
  assert.throws(() => choices({ sameType: [asin] }), /另选/);
  assert.deepEqual(choices().keywords, keywords);
  assert.deepEqual(status().reads.map((r) => r.version), [2, 2]);
  assert.equal(get(db, id).reads.length, 2);
});

test('unlisted monthly keyword is a locked zero-cost gap, with scoped recovery for an old hold', async (t) => {
  const f = await groupFixture(t);
  sourceFirst(f);
  const { store, db, asin, task, run, input, act, status } = f;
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
  let sends = 0;
  const connect = async () => ({ supports: () => true, validate() {}, close() {},
    async callTool(tool, p, { beforeSend }) { beforeSend(); sends++; return raw; } });
  const [result] = await run(input(request), connect);
  assert.equal(result.status, 'failed', JSON.stringify(result));
  const row = store.db.prepare('SELECT * FROM api_request_ledger WHERE rowid=?').get(result.id);
  assert.deepEqual([row.status, row.billing_status, row.ss_mcp_units, row.repeat_submission_allowed],
    ['failed', 'known', 0, 0]);
  assert.notEqual(status().action, 'paused');
  assert.equal(status().pendingRequests.length, 0);
  const batch = 'same-group';
  const snapshot = () => JSON.parse(db.prepare('SELECT state FROM rehearsals WHERE id=?').get(batch).state);
  // Reproduce the earlier classification without changing the original envelope.
  store.db.prepare("UPDATE api_request_ledger SET status='unknown_needs_reconciliation',billing_status='unknown_not_exposed',unknown_reserved_ss_mcp_units=1 WHERE rowid=?").run(result.id);
  act('pause', { asin, reason: 'sellersprite/keyword_trend 请求异常，核对权限、原登记与实际费用' });
  const original = snapshot(), { question } = status();
  const recovery = { question, receipt: result.id, hash: row.payload_sha256,
    requestKey: row.logical_request_key, eventHash: original.events.at(-1).hash };
  const recover = (patch, at) => batchStatus(db, store.db, batch,
    { op: 'recoverTrend', question, asin, receipt: result.id, reason: 'verified original' },
    at, undefined, { ...permit, batch, recoverTrend: { ...recovery, ...patch } });
  assert.throws(() => recover(), /在途/);
  store.reconcileUnknownAttempt(row.attempt_id, { matchedRequestKey: row.logical_request_key,
    evidenceSha256: row.payload_sha256, note: 'original', units: 0, confirmedZeroCharge: true, authorize: () => true });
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
  await run(input(request), connect);
  assert.equal(sends, 1);
});

test('ordinary pages bind the entire child roster before history, with one material purchase gap per case', async (t) => {
  const { store, db, asin, act, task, input, run, history } = await groupFixture(t);
  const peer = 'B900000001', missing = 'B900000002', small = 'B900000003';
  const base = { parent: 'P900000001', title: '80 L tray', availableDate: '2026-11-15', fulfillment: 'FBA' };
  const page = (keyword) => ({ provider: 'sellersprite', tool: 'asin_list',
    params: { keyword, orderField: 'total_units', desc: true, page: { cursor: 0, size: 100 }, marketplace: 'US' } });
  const order = (request) => ({ ...input(), items: [{ asin, cardQuestion: task(asin).question, request }] });
  const answer = (data) => act('answer', { asin, answer: { ...data, id: task(asin).id, question: task(asin).question } });
  const state = () => get(db, task(asin).id, store.db);
  let calls = 0;
  const connect = async () => ({ supports: () => true, close() {}, validate() {},
    async callTool(tool, params, { beforeSend }) {
      beforeSend();
      calls++;
      if (tool === 'ops_get_asin_sales_list') return {
        data_notice: 'Data updated through ' + day, costThisCall: 1, hasMore: true,
        asins: [{ asin: small, boughtInPastMonth: '300+' }, { asin: missing, boughtInPastMonth: '200+' }],
      };
      assert.equal(tool, 'asin_list');
      assert.ok(['amzUnit', 'amzUnitDate'].every((k) => params.includeFields.includes(k)));
      const rows = params.keyword === 'tray' ? [
        { ...base, asin, parent: asin }, { ...base, asin: base.parent, price: 28.99, variations: 4 },
        { ...base, asin: peer, price: 22, amzUnit: 50, amzUnitDate: day },
        { ...base, asin: small, title: '60 L tray', bestSellingVariant: true, monthlySalesScope: 'representative_variant',
          monthlySales: 1500 },
      ] : [{ ...base, asin: peer, amzUnit: 2000 }, { ...base, asin: missing, price: 45 }];
      return { items: rows, billing: { chargedUnits: 1 }, dataMode: 'NEAR_30_DAYS' };
    },
  });
  await assert.rejects(run(order(history(peer)), connect), /锁定/);
  const kit = { comparables: [{ asin: peer, tier: 'different', reason: '80 L alternate fastener' },
    { asin: missing, tier: 'direct', reason: 'same 80 L kit' },
    { asin: small, tier: 'excluded', reason: 'smaller size' }], packaging: [], reason: 'same use' };
  const [first] = await run(input(page('tray')), connect);
  answer({ ...kit, comparables: kit.comparables.filter((r) => r.asin !== missing) });
  assert.equal(state().prices.temporary, true);
  const [own, extraPage] = await run(input(history(asin), page('tray large')), connect);
  assert.deepEqual([extraPage.status, own.status], ['reuse', 'not_sent']);
  assert.equal(calls, 2);
  const roster = comparisonTask(store.db, state());
  assert.deepEqual(roster.summaries, [base.parent]);
  assert.deepEqual(roster.families[0].children.map((r) => r.asin), [peer, missing, small]);
  assert.doesNotMatch(JSON.stringify(roster), /"price"|amzUnit|margin|score/);
  assert.throws(() => answer({ ...kit, comparables: kit.comparables.slice(0, 1) }), /未判断/);
  answer(kit);
  const locked = state().prices;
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
  await assert.rejects(run({ ...order(gap), items: [...order(gap).items, ...order(history(peer)).items] }, connect), /依次核实/);
  assert.equal(calls, 2);
  for (const request of [{ ...gap, gap: {} }, { ...gap, params: { ...gap.params, asins: [peer] } },
    { ...gap, params: { ...gap.params, pageNum: 2 } }])
    await assert.rejects(run(order(request), connect), /补一次/);
  saveReceipt(store.db, day, 'query_quota', {}, { remainingTotal: 5, costThisCall: 0 }, { provider: 'sif' });
  const [extra] = await run(order(gap), connect);
  assert.equal(extra.status, 'reuse');
  assert.equal(state().prices.peers[0].asin, missing);
  assert.equal(state().prices.peers[0].demand.display, '200+');
  await assert.rejects(run(order(gap), connect), /补一次/);
  await assert.rejects(run(order(history(peer)), connect), /锁定/);
  assert.equal(calls, 3);
  assert.equal(pending(store.db).sif.net, 4);
});

test('a cached target history waits for the extra page and only prices a still all-new set', async (t) => {
  for (const mature of [true, false]) {
    const { store, db, asin, act, task, input, run, history, availableDate } = await groupFixture(t);
    const card = () => get(db, task(asin).id, store.db);
    const page = (keyword) => ({ provider: 'sellersprite', tool: 'asin_list', params: {
      keyword, marketplace: 'US', orderField: 'total_units', desc: true, page: { cursor: 0, size: 100 } } });
    const row = { title: 'tray', fulfillment: 'FBA', availableDate, amzUnit: 50, amzUnitDate: day };
    const first = saveReceipt(store.db, day, 'asin_list', page('tray').params,
      { items: [{ ...row, asin, parent: 'P000000001' }] });
    const answer = (pages, comparables) => act('answer', { asin, answer: { id: task(asin).id,
      question: task(asin).question, pages, comparables, packaging: [], reason: 'same kit' } });
    answer([first], []);
    assert.equal(card().prices.temporary, true);
    const saved = saveReceipt(store.db, day, 'keepa_trend', history(asin).params, {
      asin, ts: [availableDate, day].map((d) => Date.parse(d) / 1000), series: { buybox: [35, 35] },
    });
    const peer = 'B900000001';
    const [price, extra] = await run(input(history(asin), page('drink tray')), async () => ({
      supports: () => true, close() {}, validate() {},
      callTool: () => ({ items: [{ ...row, asin: peer, parent: 'P900000001',
        availableDate: mature ? '2026-09-17' : availableDate }], billing: { chargedUnits: 1 } }),
    }));
    assert.deepEqual([price.id, extra.status, card().step], [saved, 'reuse', 'pricing']);
    answer([], [{ asin: peer, tier: 'direct', reason: 'same size' }]);
    const { pages, prices, step } = card();
    assert.deepEqual(pages.map((p) => p.id), [first, extra.id]);
    assert.deepEqual(prices.peers.map((p) => p.asin), [peer]);
    assert.equal(prices.temporary, !mature);
    assert.equal(step, mature ? 'pricing' : 'sourcing');
    assert.equal(prices.target?.ref.id, mature ? undefined : saved);
  }
});

test('the first peer history locks the draw across later pages and a correction cannot refund five reads', async (t) => {
  const { store, db, asin, act, task, input, run, history, demand } = await groupFixture(t, 7);
  const page = (keyword) => ({ provider: 'sellersprite', tool: 'asin_list', params: {
    keyword, orderField: 'total_units', desc: true, page: { cursor: 0, size: 100 }, marketplace: 'US' } });
  const base = { title: 'tray', availableDate: '2026-09-26', fulfillment: 'FBA', amzUnit: 50, amzUnitDate: day };
  const rows = (i, price) => Array.from({ length: 5 }, (_, j) => ({
    ...base, asin: 'B9000000' + i + j, parent: 'P9000000' + i + j, price,
  }));
  const first = rows(1, 19.99), later = rows(2, 45.99);
  const gap = { ...base, asin: 'B900000033', parent: 'P900000033', amzUnit: undefined };
  const calls = [];
  const connect = async () => ({ supports: () => true, close() {}, validate() {},
    callTool(tool, params, { beforeSend }) {
      beforeSend();
      if (tool === 'keepa_trend') {
        calls.push(params.asin);
        const price = first.find((row) => row.asin === params.asin)?.price ?? 45.99;
        return { asin: params.asin, ts: [base.availableDate, day].map((d) => Date.parse(d) / 1000),
          series: { buybox: [price, price] }, billing: { chargedUnits: 1 } };
      }
      const items = params.keyword === 'tray' ? [{ ...base, asin, parent: asin, availableDate: '2026-11-15' }, ...first] : [...later, gap];
      return { items, billing: { chargedUnits: 1 }, dataMode: 'NEAR_30_DAYS' };
    } });
  const answer = (fields) => act('answer', { asin, answer: { id: task(asin).id, question: task(asin).question,
    packaging: [], reason: 'tray size and lining', ...fields } });
  const prices = () => get(db, task(asin).id, store.db).prices;
  const request = (...items) => run({ ...input(), items: items.map((request) =>
    ({ asin, cardQuestion: task(asin).question, request })) }, connect);
  const initial = { parents: first.map((r) => r.parent), tier: 'different', reason: 'includes liner' };
  const direct = { parents: [...later, gap].map((r) => r.parent), tier: 'direct', reason: 'plain tray' };
  const status = (results) => results.map((r) => r.status);
  assert.deepEqual(status(await request(history(asin), page('tray'), demand)), ['not_sent', 'reuse', 'not_sent']);
  answer({ comparables: [initial] });
  assert.equal(prices().target, null);
  const draw = prices().peers.map((p) => p.asin);
  assert.deepEqual(status(await request(history(asin), history(draw[0]))), ['not_sent', 'reuse']);
  await run(input(page('drink tray')), connect);
  answer({ comparables: [initial, direct] });
  assert.deepEqual(prices().peers.map((p) => p.asin), draw);
  assert.partialDeepStrictEqual(prices().observed, { count: 11, passing: 5, below: 5, missing: 1 });
  assert.deepEqual(prices().sifCandidates, []);
  await request(...draw.slice(1).map(history));
  assert.deepEqual(prices().historySummary, { count: 5, passing: 0, medianUsd: 19.99 });
  assert.equal((await request(demand))[0].status, 'not_sent');
  assert.equal(pending(store.db).sellersprite.net, 0);
  await assert.rejects(request(history(later[0].asin)), /锁定/);
  answer({ correct: 'pricing', reason: 'lining is a separate refill' });
  answer({ comparables: [{ ...initial, tier: 'excluded', reason: 'refill only' }, direct] });
  assert.deepEqual(prices().peers, []);
  await assert.rejects(request(history(later[0].asin)), /锁定/);
  await assert.rejects(request({ provider: 'sif', tool: 'ops_get_asin_sales_list', gap: { reason: 'missing tier' },
    params: { country: 'US', dimension: 'asin', asins: [gap.asin], timePieceType: 'latelyDay', timePieceValue: '30',
      pageNum: 1, pageSize: 100 } }), /补一次/);
  assert.deepEqual(calls, draw);
});

test('CLI groups 199 children under 30 parent references and still requires the mixed-size exception', async (t) => {
  const { store, db, asin, task, act, input, run } = await groupFixture(t);
  const common = { title: 'Large travel tray with removable lining', availableDate: '2026-06-26',
    fulfillment: 'FBA', price: 43, amzUnit: 50, amzUnitDate: day };
  const rows = Array.from({ length: 199 }, (_, i) => ({
    ...common, asin: 'B' + (900000000 + i), parent: 'P' + (900000000 + (i % 30)),
    sku: { size: i ? '80 L' : '60 L', color: 'shade ' + Math.floor(i / 30) },
  }));
  const terms = ['travel tray', 'carry tray'];
  const request = (keyword) => ({ provider: 'sellersprite', tool: 'asin_list', params: {
    keyword, orderField: 'total_units', desc: true, page: { cursor: 0, size: 100 }, marketplace: 'US' } });
  await run(input(...terms.map(request)), async () => ({
    supports: () => true, close() {}, validate() {},
    async callTool(tool, params, { beforeSend }) {
      beforeSend();
      const items = params.keyword === terms[0] ? rows.slice(0, 100) : [...rows.slice(100), { ...common, asin, parent: asin }];
      return { items, billing: { chargedUnits: 1 }, dataMode: 'NEAR_30_DAYS' };
    },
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

test('三款含独审占满三个位置，A 占采购页、B 取数时 C 的复核返工与另两款相互独立', async (t) => {
  const f = await groupFixture(t, 5, 3, 'D');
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
  const reads = run(input(history(second)), async () => ({
    supports: () => true, validate() {}, close() {}, callTool: () => reply.promise,
  }));
  await new Promise(setImmediate);
  const c = task(review);
  assert.equal(status().pendingRequests[0].asin, second);
  assert.throws(() => act('take', { asin: second, binding }), /窗口/);
  act('answer', { asin: review, answer: { id: c.id, question: c.question, correct: 'pricing', reason: 'different kit' } });
  assert.equal(status().browser.asin, asin);
  assert.equal(task(review).step, 'pricing');
  reply.resolve({ asin: second, billing: { chargedUnits: 1 } });
  assert.equal((await reads)[0].status, 'reuse');
  assert.equal(status().pendingRequests.length, 0);
  const free = act('release', { asin });
  assert.equal(free.browser, null);
  assert.equal(free.previews, 0);
});

test('independent sources overlap, reuse one connection each and recover every exact read without opening a client', async (t) => {
  const { store, asin, second, status, input, run, catalog, history, detail } = await groupFixture(t, 5, 2, 'D');
  const opens = [], closes = [], sends = [];
  const waiting = Promise.withResolvers();
  const connect = async (_, [provider]) => {
    opens.push(provider);
    return { supports: () => true, validate() {}, close: () => closes.push(provider),
      async callTool(tool, params, { beforeSend }) {
        if (provider === 'sellersprite' && sends.every((s) => s === 'sp_api')) await waiting.promise;
        beforeSend();
        sends.push(provider);
        return provider === 'sp_api' ? { asin, attributes: {} } : { ...params, billing: { chargedUnits: 1 } };
      } };
  };
  const requests = [history(asin), catalog, detail, history(second), history(asin)];
  const stale = input(...requests);
  const work = run(stale, connect);
  await new Promise(setImmediate);
  assert.deepEqual(opens, ['sellersprite', 'sp_api']);
  assert.deepEqual(sends, ['sp_api']);
  assert.equal(status().pendingRequests.length, 1);
  waiting.resolve();
  const rows = await work;
  assert.deepEqual(rows.map((r) => r.status), Array(5).fill('reuse'));
  assert.equal(rows[0].id, rows[4].id);
  assert.deepEqual(closes.sort(), opens);
  assert.equal(pending(store.db).sellersprite.net, 2);
  await assert.rejects(run(stale, connect), /问题已变化/);
  const recovered = await run(input(...requests), connect);
  assert.deepEqual(recovered.map((r) => r.id), rows.map((r) => r.id));
  assert.equal(sends.length, 4);
  assert.equal(opens.length, 2);
  assert.equal(status().reads.length, 4);
});

test('a correction cancels queued and subsequent reads only for that version, without a billing pause', async (t) => {
  const { store, db, asin, second, status, act, task, input, run, history, detail } = await groupFixture(t, 5, 2, 'D');
  const requests = input(history(asin), detail, history(second));
  const sent = [];
  const rows = await run(requests, async () => ({ supports: () => true, validate() {}, close() {},
    callTool(tool, params, { beforeSend }) {
      if (params.asin === asin) {
        const { id, question } = task(asin);
        act('answer', { asin, answer: { id, question, correct: 'pricing', reason: 'reconsider comparator' } });
      }
      beforeSend();
      sent.push(tool);
      return { asin: params.asin, billing: { chargedUnits: 1 } };
    } }));
  assert.deepEqual(rows.map((r) => r.status), ['not_sent', 'not_sent', 'reuse']);
  let authorized = true;
  const single = { supports: () => true, validate() {}, callTool(tool, params, { beforeSend }) {
    authorized = false;
    beforeSend();
    sent.push(tool);
  } };
  const grant = { ...permit, batch: 'same-group', check: () => authorized };
  await assert.rejects(readBatch(db, store, single, grant.batch,
    { ...input(detail).items[0], question: status().question }, grant), /未发送/);
  assert.deepEqual(sent, ['keepa_trend']);
  assert.equal(status().action, 'advance');
  assert.equal(pending(store.db).sellersprite.net, 4);
  assert.equal(status().pendingRequests.length, 0);
});

test('another caller reserving the same read during connection leaves one live row, no resend or false stop', async (t) => {
  const f = await groupFixture(t);
  sourceFirst(f);
  const { status, input, run, demand, second: child, task } = f;
  const other = () => run({ ...input(), items: [
    { asin: child, cardQuestion: task(child).question, request: demand },
  ] }, assert.fail);
  const connected = Promise.withResolvers(), response = Promise.withResolvers();
  let sent = 0;
  const client = { supports: () => true, validate() {}, close() {},
    callTool() {
      sent++;
      return response.promise;
    } };
  const first = run(input(demand), () => connected.promise);
  const second = run(input(demand), () => client);
  await new Promise(setImmediate);
  connected.resolve(client);
  const [held] = await first;
  assert.equal(held.status, 'held');
  assert.equal(status().action, 'advance');
  assert.equal(status().pendingRequests[0].id, held.id);
  assert.partialDeepStrictEqual((await other())[0], { status: 'held', id: held.id });
  response.resolve({ days: 365, billing: { chargedUnits: 1 } });
  assert.equal((await second)[0].id, held.id);
  assert.partialDeepStrictEqual((await other())[0], { status: 'reuse', id: held.id });
  assert.equal(sent, 1);
});

test('an owner pause stops queued work and preserves the response already on the wire', async (t) => {
  const { db, store, asin, task, status, act, input, run, history, detail } = await groupFixture(t, 5, 2, 'D');
  const card = task(asin).id;
  const pendingSeller = Promise.withResolvers(), queuedSp = Promise.withResolvers();
  const closed = [], sent = [];
  const work = run(input(history(asin), accessRead(asin), detail), async (_, [provider]) => ({
    supports: () => true, validate() {}, close: () => closed.push(provider),
    async callTool(tool, params, { beforeSend }) {
      if (provider === 'sp_api') await queuedSp.promise;
      beforeSend();
      sent.push(tool);
      return pendingSeller.promise;
    },
  }));
  await new Promise(setImmediate);
  assert.equal(status().pendingRequests.length, 2);
  act('pause', { reason: 'owner stop' });
  queuedSp.resolve();
  await new Promise(setImmediate);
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
  for (const fault of ['quota', 'unknown', 'connect', 'unsupported']) {
    const { store, asin, status, input, run, history, detail, catalog } = await groupFixture(t, 1, 2, 'D');
    const sent = [];
    const connect = async (_, [provider]) => {
      if (fault === 'connect') throw Error('no connection');
      return { supports: () => fault !== 'unsupported', validate() {}, close() {},
        callTool(tool, params, { beforeSend }) {
          beforeSend();
          sent.push(tool);
          return fault === 'unknown' ? { billing_status: 'unknown_not_exposed' } : { billing: { chargedUnits: 1 } };
        } };
    };
    const api = ['connect', 'unsupported'].includes(fault);
    const rows = await run(input(...(api ? [catalog, catalog] : [history(asin), detail])), connect);
    assert.equal(status().action, 'paused', fault);
    assert.equal(rows[0].status, api ? 'not_sent' : fault === 'quota' ? 'reuse' : 'held');
    assert.equal(rows[1].status, 'not_sent');
    assert.equal(sent.length, api ? 0 : 1);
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

test('SP-API text failures are not empty results, restrictions, or retryable requests', async (t) => {
  const store = await setup(t);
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

test('reopening an interrupted completed error stops before card projection, even after expiry', async (t) => {
  const { db, store, asin, status, task, act } = await groupFixture(t);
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
  assert.equal(status().failure.id, old);
  assert.equal(status().action, 'paused');
  assert.equal(status().pauseRecorded, false);
  assert.equal(batchStatus(db, store.db, name, null, permit.deadline).action, 'paused');
  assert.equal(displayReport(db, name, undefined, store.db).pause, status().reason);
  assert.equal(act('pause', { reason: status().reason }).pauseRecorded, true);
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

test('a verified historical tool error can end after expiry even without a saved pause', async (t) => {
  const { db, store, asin, task, status } = await groupFixture(t);
  const { provider, tool, params } = accessRead(asin);
  const receipt = saveReceipt(store.db, day, tool, params, block(failureText), { provider });
  db.prepare("UPDATE cases SET state=json_set(state,'$.reads',json(?)) WHERE id=?")
    .run(JSON.stringify([{ provider, tool, id: receipt, restrictions: true }]), task(asin).id);
  const { batch, question, pauseRecorded } = status();
  assert.equal(pauseRecorded, false);
  const closeStopped = { question, receipt };
  const end = () => batchStatus(db, store.db, batch, { op: 'closeStopped', ...closeStopped, reason: 'ended' },
    permit.deadline + 1, undefined, { ...permit, closeStopped });
  assert.equal(end().aborted.receipt, receipt);
  assert.equal(status().report.formalDeliveries, 0);
  assert.equal(status().report.registered, false);
});

test('wrong SP-API identities and embedded fee errors stop new groups and cannot be reused from history', async (t) => {
  const child = 'B000000001', other = 'B000000002';
  const empty = { restrictions: [] };
  const feeError = { FeesEstimateResult: { Status: 'ClientError', Error: { Code: 'InvalidInput' } } };
  const url = 'https://example.test/restrictions?asin=' + other;
  for (const [kind, payload, expected] of [
    ['echo', response(empty, { asin: other }), 'held'],
    ['URL and echo', response(empty, { asin: other }, url), 'held'],
    ['body', response({ ...empty, asin: other }), 'held'],
    ['condition', response(empty, { asin: child, conditionType: 'used_like_new' }), 'held'],
    ['seller', response(empty, { asin: child, sellerId: 'other-store' }), 'held'],
    ['site', response(empty, { asin: child, marketplaceIds: ['OTHER'] }), 'held'],
    ['catalog', { asin: other, attributes: {} }, 'held'],
    ['fees', response({ payload: feeError }), 'failed'],
  ]) {
    const { store, asin, status, run, input, catalog } = await groupFixture(t);
    assert.equal(asin, child);
    const request = kind === 'catalog' ? catalog : accessRead(asin);
    if (kind === 'seller') request.params.parameters.sellerId = 'test-store';
    if (kind === 'fees') request.params = { region: 'NA', method: 'POST',
      endpoint: 'productFees_getMyFeesEstimateForASIN', parameters: { asin } };
    const { tool, provider } = request;
    let sends = 0;
    const rows = await run(input(request, request), async () => ({
      supports: () => true, validate() {}, close() {},
      callTool() { sends++; return payload; },
    }));
    const { id } = rows[0];
    assert.deepEqual(rows.map((r) => r.status), [expected, 'not_sent'], kind);
    assert.equal(sends, 1);
    assert.equal(status().failure.id, id);
    const saved = store.db.prepare('SELECT status, normalized_params_json params FROM api_request_ledger WHERE rowid=?').get(id);
    assert.equal(saved.status, expected === 'failed' ? 'failed' : 'unknown_needs_reconciliation');
    const params = JSON.parse(saved.params);
    const history = await setup(t);
    const old = saveReceipt(history.db, day, tool, params, payload, { provider });
    for (const [db, ref] of [[store.db, id], [history.db, old]]) {
      assert.equal(spReadStatus(db, ref), expected, kind);
      assert.throws(() => receipt(db, ref, tool, provider));
      assert.deepEqual(lookup(db, { day, tool, provider, params }), { status: 'held', id: ref });
    }
  }
});

test('a valid new result is reusable whether empty or restricted', async (t) => {
  for (const [body, expected] of [[{ restrictions: [] }, 'clear'], [{ dataStatus: 'NO_DATA' }, 'no_result'],
    [{ restrictions: [{ reasons: [{ reasonCode: 'NOT_ELIGIBLE' }] }] }, 'pending']]) {
    const { store, asin, status, run, input } = await groupFixture(t);
    const request = accessRead(asin);
    const [row] = await run(input(request), async () => ({
      supports: () => true, validate() {}, close() {}, callTool: () => response(body, request.params.parameters),
    }));
    assert.equal(row.access, expected);
    assert.equal(spReadStatus(store.db, row.id), 'completed');
    assert.deepEqual(lookup(store.db, { day, ...request }), { status: 'reuse', id: row.id });
    assert.equal(status().failure, undefined);
  }
});

test('new and historical SP-API failures stop the group without releasing uncertain billing', async (t) => {
  for (const kind of ['new', 'historical', 'meter', 'lost', 'damaged', 'missing', 'uncertain', 'catalogText']) {
    const { db, store, asin, task, status, run, input, demand, catalog } = await groupFixture(t);
    const card = task(asin).id;
    const request = kind === 'catalogText' ? catalog : accessRead(asin);
    const { provider, tool, params } = request;
    const payload = block(failureText);
    if (kind === 'historical') saveReceipt(store.db, day, tool, params, payload, { provider });
    let sends = 0;
    const rows = await run(input(request, request), async () => ({
      supports: () => true, validate() {}, close() {},
      callTool(_tool, _params, { beforeSend }) {
        beforeSend();
        sends++;
        if (kind === 'lost') throw Error('lost RPC response');
        if (kind === 'meter') return { ...payload, billing: { chargedUnits: 1 } };
        if (kind === 'damaged' || kind === 'catalogText') return block('unknown response');
        if (kind === 'missing') return response({ asin });
        if (kind === 'uncertain') return { ...response({ restrictions: [] }), billing_status: 'unknown_not_exposed' };
        return payload;
      },
    }));
    assert.equal(sends, kind === 'historical' ? 0 : 1);
    const { id } = rows[0];
    const known = ['new', 'historical'].includes(kind);
    assert.deepEqual(rows.map((r) => r.status), [known ? 'failed' : 'held', 'not_sent'], kind);
    const state = status();
    assert.equal(state.action, 'paused');
    assert.equal(state.pauseRecorded, true);
    assert.equal(state.pendingRequests.length, known ? 0 : 1);
    assert.equal(state.failure.id, id);
    if (request !== catalog) assert.equal(get(db, card, store.db).access.status, rows[0].status, kind);
    assert.equal(state.report.registered, false);
    const original = store.db.prepare('SELECT * FROM api_request_ledger WHERE rowid=?').get(id);
    if (kind === 'new') {
      assert.equal(original.status, 'failed');
      assert.equal(original.repeat_submission_allowed, 0);
      assert.equal(original.billing_status, 'known');
      assert.equal(original.payload_sha256, digest(payload));
    }
    if (!known) assert.equal(original.status, 'unknown_needs_reconciliation', kind);
    assert.deepEqual(lookup(store.db, { day, provider, tool, params: JSON.parse(original.normalized_params_json) }),
      { status: 'held', id });
    await assert.rejects(run({ op: 'reads', question: state.question, items: [demand] }), /批次/);
  }
});

test('two independent failures keep the first verified pause in either return order', async (t) => {
  for (const first of [0, 1]) {
    const { db, store, asin, second, input, run, status } = await groupFixture(t);
    const waits = [Promise.withResolvers(), Promise.withResolvers()];
    const sent = [];
    const calls = [asin, second].map((child, i) => run(input(accessRead(child)), async () => ({
      supports: () => true, validate() {}, close() {},
      callTool(tool, params, { beforeSend }) {
        beforeSend();
        sent.push(child);
        return waits[i].promise;
      },
    })));
    await new Promise(setImmediate);
    assert.equal(sent.length, 2);
    const finish = async (i) => {
      waits[i].resolve(block(failureText));
      const [row] = await calls[i];
      assert.equal(row.status, 'failed');
      return row.id;
    };
    const close = (receipt) => {
      const { batch, question } = status();
      return batchStatus(db, store.db, batch, { op: 'closeStopped', question, receipt, reason: 'end' },
        undefined, undefined, { ...permit, closeStopped: { question, receipt } });
    };
    const recorded = await finish(first);
    const pause = status();
    assert.equal(pause.failure.id, recorded);
    assert.equal(pause.pendingRequests.length, 1);
    assert.throws(() => close(recorded), /在途/);
    const other = await finish(1 - first);
    const settled = status();
    assert.equal(settled.pendingRequests.length, 0);
    assert.equal(settled.failure.id, recorded);
    assert.equal(settled.failure.reason, pause.reason);
    assert.throws(() => close(other), /核实/);
    assert.equal(close(recorded).aborted.receipt, recorded);
    assert.equal(status().report.registered, false);
  }
});

test('a required failure cancels the queued seller read before send, including on reopen', async (t) => {
  const { asin, history, input, run, status } = await groupFixture(t, 5, 2, 'D');
  const wait = Promise.withResolvers();
  const work = run(input(history(asin), accessRead(asin)), async (_, [provider]) => ({
    supports: () => true, validate() {}, close() {},
    async callTool(tool, params, { beforeSend }) {
      if (provider === 'sellersprite') await wait.promise;
      beforeSend();
      assert.equal(provider, 'sp_api');
      return block(failureText);
    },
  }));
  await new Promise(setImmediate);
  assert.equal(status().action, 'paused');
  wait.resolve();
  const rows = await work;
  assert.deepEqual(rows.map((r) => r.status), ['not_sent', 'failed']);
  const reopened = status();
  assert.equal(reopened.pendingRequests.length, 0);
  for (const row of rows) assert.equal(reopened.reads.find((r) => r.id === row.id).status, row.status);
});

test('a service stop permits only original settlement before an explicit unregistered end', async (t) => {
  const f = await groupFixture(t);
  const { db, store, asin, second, task, status, act, input, run } = f;
  const id = status().batch;
  sourceFirst(f);
  const { assistance: [model] } = act('prepareOffers', { asin, cardQuestion: task(asin).question,
    reason: 'resolve ambiguous contents', offers: [{ offer: '987', title: 'tray' }] });
  store.db.prepare("INSERT INTO openai_request_ledger(status,logical_request_id) VALUES ('in_progress',?)").run(model.key);
  const page = act('prepare', { route: 3 }).attempts.at(-1);
  act('take', { asin, binding: { loggedIn: true, targetId: 'local', tabId: 't1', offer: '987' } });
  const [failed] = await run(input(accessRead(second)), async () => ({
    supports: () => true, validate() {}, close() {}, callTool: () => block(failureText),
  }));
  assert.equal(failed.status, 'failed');
  const show = () => {
    const site = library(displayReport(db, id, null, store.db));
    const { batches, previews: [shown] } = site.refresh();
    assert.equal(batches.length, 0);
    assert.equal(shown.formalDeliveries, 0);
    assert.match(site.read(shown.id).html, /停派原因.*SP-API/);
    return shown.stage;
  };
  const close = () => {
    const { question } = status();
    const receipt = failed.id;
    return batchStatus(db, store.db, id, { op: 'closeStopped', question, receipt, reason: 'no deliveries' },
      undefined, undefined, { ...permit, closeStopped: { question, receipt } });
  };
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
  assert.equal(inspectMcpReceiptBilling(charged).ss_mcp, 1);
  const store = await setup(t, 3);
  using db = progress(':memory:');
  const id = 'billing';
  const grant = { ...permit, batch: id };
  openBatch(db, { id, asOf: day, target: 1, slots: 1, started: Date.now(), deadline: grant.deadline });
  const status = () => batchStatus(db, store.db, id);
  let calls = 0;
  const client = {
    supports: () => true,
    validate: () => {},
    callTool: async () => {
      calls++;
      return { ...charged, billing_status: 'unknown_not_exposed' };
    },
  };
  const read = () => readBatch(db, store, client, id, { question: status().question, route: 1 }, grant);
  await assert.rejects(read, /未明/);
  assert.equal(status().action, 'paused');
  assert.equal(pending(store.db).held, 1);
  await assert.rejects(read);
  assert.equal(calls, 1);
});

test('the single-item catalog control records the actual API version and attributes on the shared schema', async (t) => {
  const store = await setup(t);
  const asin = 'B000000001';
  const params = {
    region: 'NA',
    endpoint: 'catalogItems_getCatalogItem',
    parameters: { asin, marketplaceIds: ['ATVPDKIKX0DER'], includedData: ['dimensions'] },
  };
  const client = {
    supports: () => true,
    validate: () => {},
    callTool: async (tool, input) => {
      assert.equal(tool, 'sp_api_read_only');
      assert.deepEqual(input.parameters.includedData, ['attributes']);
      return { asin, attributes: {} };
    },
  };
  const saved = await readForStep(store, client, { provider: 'sp_api', tool: 'sp_api_read_only', params }, permit, {
    step: 'sourcing',
    asOf: day,
    asin,
  });
  assert.equal(
    store.db.prepare('SELECT tool_version version FROM api_request_ledger WHERE rowid=?').get(saved.id).version,
    '2020-12-01'
  );
});

test('跨日仅在选中后刷新同一子体，先登记后取数，旧版、错款和中断重发都被拦住', async (t) => {
  const store = await setup(t, 5);
  using db = progress(':memory:');
  const asin = 'B000000001';
  const old = '2026-12-25';
  const config = { target: 1, slots: 1, started: Date.now(), deadline: permit.deadline };
  const target = { asin, title: 'tray', price: 35, monthlySales: 100, monthlySalesScope: 'representative_variant',
    bestSellingVariant: true, reviewCount: 4, availableDate: '2026-11-15' };
  const page = (item) => ({ items: [item], dataMode: 'NEAR_30_DAYS', page: { cursor: 0, hasMore: false } });
  const status = (id, input) => batchStatus(db, store.db, id, input);
  const act = (id, op, fields) => status(id, { question: status(id).question, op, ...fields });
  const choose = (id) => act(id, 'compare', { display: status(id).display, shown: [asin], selected: [asin], reason: 'retail set' });
  openBatch(db, { ...config, id: 'before', asOf: old }, store.db);
  saveReceipt(store.db, old, 'asin_list', requestUS({ asOf: old }).params, page(target));
  act('before', 'observe', { route: 1 });
  choose('before');
  act('before', 'identify', { asin });
  const close = act('before', 'close', { reason: 'stop while evidence is incomplete' });
  act('before', 'register', { artifact: close.report });
  const id = 'after';
  openBatch(db, { ...config, id, asOf: day }, store.db);
  const grant = { ...permit, batch: id };
  let sent = 0;
  const slow = Promise.withResolvers();
  const client = {
    supports: () => true, validate() {},
    callTool(tool, request, { beforeSend }) {
      beforeSend();
      sent++;
      assert.deepEqual(request.asins, [asin]);
      assert.equal(status(id).pendingRequests[0].step, 'refresh');
      return slow.promise;
    },
  };
  const read = (task) => readBatch(db, store, client, id, {
    op: 'read', asin, question: status(id).question, request: task.request, cardQuestion: task.question,
  }, grant);
  await assert.rejects(read({ question: 'early' }), /问题/);
  const [task] = choose(id).tasks;
  assert.equal(task.step, 'refresh');
  assert.equal(task.id, undefined);
  const wrong = structuredClone(task);
  wrong.request.params.asins = ['B000000002'];
  await assert.rejects(read(wrong), /当前步骤/);
  assert.throws(() => act(id, 'identify', { asin }), /同期/);
  const first = read(task);
  assert.equal((await read(task)).status, 'held');
  slow.resolve({ ...page({ ...target, price: 37 }), billing: { chargedUnits: 1 } });
  const result = await first;
  assert.equal(status(id).reads[0].id, result.id);
  assert.equal(status(id).tasks[0].step, 'identify');
  assert.throws(() => act(id, 'identify', { asin, version: 1 }), /旧版/);
  const now = act(id, 'identify', { asin });
  assert.equal(now.tasks[0].id, asin + '-v2');
  const states = db.prepare('SELECT state FROM cases ORDER BY rowid').all().map((r) => JSON.parse(r.state));
  assert.deepEqual(states.map((c) => [c.asOf, c.target.price]), [[old, 35], [day, 37]]);
  assert.equal(states[1].quotes, undefined);
  assert.equal(states[1].review, undefined);
  assert.equal(sent, 1);
  const request = { provider: 'sp_api', tool: 'sp_api_read_only', params: {
    region: 'NA', endpoint: 'listingsRestrictions_getListingsRestrictions',
    parameters: { asin, marketplaceIds: ['ATVPDKIKX0DER'], conditionType: 'new_new' },
  } };
  client.callTool = () => ({ asin, restrictions: [{ reasons: [{ message: 'This product type is prohibited.' }] }] });
  const resultAccess = await read({ ...now.tasks[0], request });
  assert.equal(resultAccess.access, 'prohibited');
  assert.equal(status(id).tasks.length, 0);
  assert.equal(db.prepare("SELECT state ->> '$.outcome' outcome FROM cases WHERE id=?").get(now.tasks[0].id).outcome,
    'prohibited');
});
