import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryLedger, saveReceipt } from './ledger.fixture.mjs';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { progress, get } from './progress.mjs';
import { requestUS } from './domestic-us.mjs';
import { digest } from './receipts.mjs';
import { openBatch, batchStatus, inspectPage, schedule, rehearsal, freshStart, checkUnsentCatalog, summarize } from './batch.mjs';
import { externalStart } from './external.mjs';
import { eligible, ranked, publish, report, register } from './delivery.mjs';
import { pool, observe, registeredStops } from './pool.mjs';

const config = { id: 'sample', asOf: '2026-12-24', target: 5, slots: 2, started: 1, deadline: 1000 };
const rows = [1, 2, 3].map((i) => ({
  asin: 'B00000000' + i,
  title: 'tray ' + i,
  parent: 'P00000000' + i,
  availableDate: '2026-11-07',
  price: 35,
  monthlySales: 100,
  reviewCount: i,
  monthlySalesScope: 'representative_variant',
  bestSellingVariant: true,
  fulfillment: 'FBA',
}));
const tray = {
  text: 'tray', description: 'tray', buyerNeed: 'single tray', core: 'one rigid tray', components: [{ id: 'tray', perSet: 1 }],
};
const otherSizes = (asin) => [
  { asins: rows.filter((row) => row.asin !== asin).map((row) => row.asin), tier: 'excluded', reason: 'Other sizes' },
];

function mock(items = rows) {
  const db = memoryLedger();
  const add = (tool, params, body) => saveReceipt(db, config.asOf, tool, params, body);
  const body = { items, page: { cursor: 0, hasMore: false }, dataMode: 'NEAR_30_DAYS' };
  add('asin_list', requestUS(config).params, body);
  add('asin_list', { keyword: 'tray', desc: true, orderfield: 'total_units', page: { size: 100, cursor: '0' } }, body);
  for (const { asin } of rows)
    add(
      'keepa_trend',
      { asin },
      { asin, ts: [89, 1, 0].map((d) => Date.parse(config.asOf) / 1000 - d * 86400), series: { buybox: [35, 35, 35] } }
    );
  return db;
}

test('restart uses persisted comparisons and questions, one browser, a slow case yields, global stop and deadlines', () => {
  using folder = mkdtempDisposableSync(join(tmpdir(), 'rehearsal-'));
  using ledger = mock();
  const path = join(folder.path, 'cases.sqlite');
  function read(input, at = 10) {
    using db = progress(path);
    return batchStatus(db, ledger, config.id, input, at);
  }
  {
    using db = progress(path);
    openBatch(db, config);
  }
  let plan = read();
  const act = (op, fields = {}) => (plan = read({ question: plan.question, op, ...fields }));
  assert.equal(plan.action, 'discover');
  const first = { question: plan.question, op: 'observe', route: 1 };
  plan = read(first);
  assert.equal(plan.choices.length, 3);
  assert.equal(read(first).attempts.length, 1);
  const shown = plan.choices.map((r) => r.row.asin);
  const page = summarize(plan);
  assert.ok(page.display && page.choices.every((r) => !r.sources && !r.key && r.row.availableDate && r.row.fulfillment));
  const selection = { shown, selected: shown.slice(0, 2), reason: 'sets differ' };
  assert.throws(() => act('compare', selection), /完整比较/);
  assert.throws(() => act('compare', { ...selection, display: page.display, shown: shown.slice(0, 2) }), /名单/);
  assert.equal(read().display, page.display);
  act('compare', { ...selection, display: page.display });
  {
    using db = progress(path);
    const event = JSON.parse(db.prepare('SELECT state FROM rehearsals').get().state).events.at(-1);
    assert.deepEqual(event.origins.map(([s]) => s[0]), [1, 1, 1]);
  }
  assert.equal(plan.slots, 0);
  const answer = (asin, payload) => {
    const task = plan.tasks.find((t) => t.asin === asin);
    act('answer', { asin, answer: { id: task.id, question: task.question, ...payload } });
  };
  for (const asin of shown.slice(0, 2)) {
    act('identify', { asin, pages: [2] });
    answer(asin, { ...tray, reason: 'one' });
    assert.equal(plan.tasks.find((task) => task.asin === asin).evidenceCommand, `node lean/cli.mjs status ${asin}-v1`);
    answer(asin, {
      comparables: otherSizes(asin),
      packaging: [],
      records: { [asin]: rows.findIndex((r) => r.asin === asin) + 3 },
      reason: 'no peer',
    });
  }
  const binding = { loggedIn: true, targetId: 'fixture', tabId: 't1', offer: 'tray' };
  assert.throws(() => act('take', { asin: shown[0] }), /绑定/);
  act('take', { asin: shown[0], binding });
  const oldBinding = plan.browser.binding;
  assert.throws(() => act('take', { asin: shown[1] }), /窗口/);
  act('release', { asin: shown[0] });
  act('wait', { asin: shown[0], reason: 'missing kit', resumeWhen: 'confirmed pack count' });
  assert.equal(plan.slots, 1);
  assert.equal(plan.tasks[0].asin, shown[1]);
  act('take', { asin: shown[1], binding });
  assert.throws(
    () => answer(shown[1], { quotes: [{ selection: { offer: 'tray', binding: oldBinding } }] }),
    /页面绑定/
  );
  act('release', { asin: shown[1] });
  assert.equal(read(undefined, 1000).action, 'report');
  ledger.exec("INSERT INTO queue_state VALUES('CAPTCHA_PAUSED')");
  assert.equal(read(undefined, 1000).action, 'paused');
  assert.throws(() => act('resume', { asin: shown[0] }), /暂停/);
});

test('only the verified camera pause resumes once, on the original clock with no other holds', () => {
  using db = progress(':memory:');
  using ledger = mock();
  openBatch(db, config);
  const reason = 'CAPTCHA_PAUSED · 1688 t31 · verified screenshot';
  const pause = { question: 'sample/1', op: 'pause', reason };
  const plan = batchStatus(db, ledger, config.id, pause, 100);
  const tab = { tabId: 't31', targetId: 'original' };
  const binding = { ...tab, loggedIn: true, home: true };
  const recovery = { question: plan.question, confirmedAt: 101, tab, pauseHash: digest(reason), settled: () => true };
  const input = { question: plan.question, op: 'recover1688', binding, reason: 'owner confirmed on t31' };
  const run = (change, options, at = 102) =>
    batchStatus(db, ledger, config.id, { ...input, ...change }, at, undefined, {
      fixture: true, deadline: config.deadline, recovery: { ...recovery, ...options },
    });
  assert.throws(() => batchStatus(db, ledger, config.id, input, 102), /手动验证/);
  assert.throws(() => run({ op: 'resume' }), /暂停/);
  assert.throws(() => run({ op: 'pause' }), /暂停/);
  assert.throws(() => run({ binding: { ...binding, targetId: 'other' } }), /绑定/);
  assert.throws(() => run({}, { confirmedAt: 99 }), /记录/);
  assert.throws(() => run({}, { pauseHash: digest('other') }), /手动验证/);
  assert.throws(() => run({}, { settled: () => false }), /账务/);
  assert.throws(() => run({}, { reopened: { tabId: 't1', targetId: 'other' } }), /窗口/);
  assert.throws(() => run({}, {}, config.deadline), /手动验证/);
  ledger.exec("INSERT INTO queue_state VALUES('CAPTCHA_PAUSED')");
  assert.throws(() => run(), /手动验证/);
  ledger.exec("UPDATE queue_state SET status='active'");
  assert.equal(run().action, 'discover');
  assert.equal(run().question, 'sample/3');
  const saved = JSON.parse(db.prepare('SELECT state FROM rehearsals').get().state);
  assert.equal(saved.deadline, config.deadline);
  assert.equal(saved.started, config.started);
  assert.deepEqual(saved.events.map((e) => e.op), ['pause', 'recover1688']);
  assert.equal(saved.events[0].reason, reason);
  assert.equal(saved.attempts.length, 0);
});

test('an explicitly reopened dedicated window needs a new target, both processes and owner confirmation', () => {
  using db = progress(':memory:');
  using ledger = mock();
  openBatch(db, config);
  const reason = 'CAPTCHA_PAUSED · 1688 t31 · screenshot';
  const plan = batchStatus(db, ledger, config.id, { question: 'sample/1', op: 'pause', reason }, 100);
  const old = { tabId: 't31', targetId: 'prior' };
  const fresh = { tabId: 't1', targetId: 'replacement' };
  const run = (tab, options = {}, previousTarget = old.targetId) => {
    const recovery = {
      question: plan.question, tab: old, pauseHash: digest(reason), confirmedAt: 101,
      settled: () => true, reopened: { ...fresh, previousTarget },
    };
    const verifiedWindow = { daemonPid: 11, chromePid: 12, sameAccount: true, check: () => true, ...options };
    const browser = { session: 'fixture', namespace: 'fixture', profile_dir: join(tmpdir(), '.local/private/test'), verifiedWindow };
    return batchStatus(db, ledger, config.id, {
      question: plan.question, op: 'recover1688', reason: 'confirmed replacement',
      binding: { ...tab, loggedIn: true, home: true },
    }, 102, undefined, { fixture: true, deadline: config.deadline, recovery, browser });
  };
  assert.throws(() => run(old), /绑定/);
  assert.throws(() => run(fresh, {}, 'different'), /绑定/);
  assert.throws(() => run(fresh, { sameAccount: false }), /同一账号/);
  assert.throws(() => run(fresh, { chromePid: undefined }), /窗口/);
  assert.throws(() => run(fresh, { check: () => false }), /窗口/);
  assert.equal(run(fresh).action, 'discover');
});

test('one hard requirement needs the same price and margin, exact tie breaks before final cut', () => {
  const rules = { minPrice: 40, minMargin: 0.4 };
  const scenarios = [
    { saleUsd: 39, margin: 0.45 },
    { saleUsd: 45, margin: 0.35 },
  ];
  assert.equal(eligible(rules, {}, { scenarios }), false);
  assert.equal(eligible({}, {}, { scenarios: [{ saleUsd: 29.98, margin: 0.5 }, { saleUsd: 50, margin: 0.29 }] }), false);
  assert.equal(eligible({ ...rules, minMargin: 0.35 }, {}, { scenarios }), true);
  assert.equal(eligible({ ...rules, minMargin: 0.35, conservative: true }, {}, { scenarios }), false);
  const b = rehearsal({ ...config, target: 1 });
  const states = rows.map((row, i) => {
    const id = row.asin;
    b.members[id] = { id, key: id, row };
    return {
      id,
      asin: id,
      step: 'preview',
      review: { passed: true },
      scenarios: [{ saleUsd: 40, margin: i === 0 ? 0.3 : 0.35 }],
      score: { lower: 50, covered: i === 0 ? 100 : 40 },
    };
  });
  assert.equal(ranked(b, states.reverse())[0].asin, rows[1].asin);
  assert.equal(schedule(b, null, 5, { cards: [states[0]], pending: [] }).action, 'report');
  const split = { ...states[0], scenarios: [
    { saleUsd: 39.99, margin: 0.31, meetsFloor: true },
    { saleUsd: 40, margin: 0.28, meetsFloor: false },
  ] };
  const priceOnly = { minPrice: 40 };
  assert.deepEqual(ranked({ ...b, rules: priceOnly }, [split]), []);
  assert.equal(eligible({}, {}, split), true);
  split.scenarios[1] = { saleUsd: 40, margin: 0.30, meetsFloor: true };
  assert.equal(eligible(priceOnly, {}, split), true);
  assert.equal(eligible({ ...priceOnly, conservative: true }, {}, split), false);
  split.scenarios[1].applicable = false;
  assert.equal(eligible(priceOnly, {}, split), false);
});

test('plans exhausted with fewer previews stops without rounding up, frozen snapshot rejects late arrivals', () => {
  using db = progress(':memory:');
  using ledger = mock();
  openBatch(db, config);
  let result = batchStatus(db, ledger, config.id, null, 1000);
  assert.equal(result.report.shortfall, 5);
  result = batchStatus(
    db,
    ledger,
    config.id,
    { op: 'register', question: result.question, artifact: result.report },
    1001
  );
  const late = batchStatus(db, ledger, config.id, { op: 'observe', route: 1 }, 1002);
  assert.deepEqual(late.report, result.report);
  assert.equal(late.report.formalDeliveries, 0);
});

test('in-flight first reads postpone refill. Three previews and no remaining work report a two-card shortfall', () => {
  const batch = rehearsal(config);
  const nothing = { cards: [], pending: [] };
  for (const key of schedule(batch, null, 10, nothing).first) batch.first[key] = 'empty';
  batch.first['1:A'] = 'requested';
  batch.attempts.push({ status: 'requested', firstKey: '1:A' });
  const waiting = schedule(batch, null, 10, nothing);
  assert.equal(waiting.action, 'receive');
  assert.equal(waiting.supply.canRefill, false);
  batch.first['1:A'] = batch.attempts[0].status = 'observed';
  assert.equal(schedule(batch, null, 12, nothing).supply.canRefill, true);
  batch.exhausted = 'no more authorized directions';
  for (const row of rows) batch.members[row.asin] = { key: row.asin };
  batch.members.B000000004 = { key: 'four', wait: 'missing evidence' };
  const data = { cards: rows, pending: [] };
  assert.equal(schedule(batch, null, 13, data).action, 'report');
  assert.partialDeepStrictEqual(report(batch, data), { shortfall: 2, ordinary: 3, red: 0, registered: false });
  assert.equal(schedule(batch, null, 13, data, ['pause']).action, 'paused');
});

test('correcting a local catalog typo cannot clear a challenge, an actual dispatch or an unverified pause', () => {
  using ledger = mock();
  const pause = 'sp_api/sp_api_read_only 请求异常，核对权限、原登记与实际费用';
  const asin = rows[0].asin;
  const event = { op: 'pause', reason: pause, hash: 'exact', asin };
  const batch = { ...rehearsal(config), freshAfter: {}, pause, events: [event] };
  const plan = { action: 'paused', question: 'sample/1', pendingRequests: [] };
  const fix = { asin, eventHash: 'exact', question: plan.question, validated: () => true,
    lastRow: ledger.prepare('SELECT max(rowid) id FROM api_request_ledger').get().id };
  const run = (change = {}, option = {}) => checkUnsentCatalog({ ...batch, ...change }, plan,
    { catalogCorrection: { ...fix, ...option } }, ledger, 500);
  run();
  for (const change of [{ deadline: 500 }, { browser: {} }, { pause: 'CAPTCHA_PAUSED' }, { freshAfter: null }])
    assert.throws(() => run(change), /缺本次/);
  for (const opt of [{ eventHash: 'other' }, { validated: () => false }, { lastRow: 0 }])
    assert.throws(() => run({}, opt), /缺本次/);
  ledger.prepare("UPDATE api_request_ledger SET provider='sp_api' WHERE rowid=1").run();
  assert.throws(() => run(), /缺本次/);
});

test('a fresh grant isolates an expired challenge, leaving prior work, holds and the shared pool untouched', () => {
  using db = progress(':memory:');
  using ledger = mock();
  const pause = 'CAPTCHA_PAUSED · 1688 t2 · saved';
  const previous = { ...rehearsal(config), mode: 'selection', pause, events: [{ op: 'pause', reason: pause }] };
  previous.members[rows[0].asin] = { done: 'waiting' };
  const opts = { ...config, id: 'new', started: 1000, deadline: 2000, rules: { onlyNew: true } };
  const freshAfter = { question: 'sample/1', pauseHash: digest(pause), batch: 'new' };
  const grant = { freshAfter, batch: 'new', check: () => true };
  const fresh = freshStart(previous, opts, grant, []);
  for (const change of [{ deadline: 1001 }, { pause: 'other' }, { revision: 2 }, { browser: {} }, { firstVisible: 1 }])
    assert.throws(() => freshStart({ ...previous, ...change }, opts, grant, []), /新批授权/);
  assert.throws(() => freshStart(previous, opts, { ...grant, check: () => false }, []), /新批授权/);
  assert.throws(() => freshStart(previous, opts, grant, [{ status: 'held' }]), /新批授权/);
  assert.throws(() => freshStart(previous, { ...opts, id: 'extra' }, grant, []), /新批授权/);
  const oldPool = JSON.stringify({ ...previous.list, items: { prior: { status: 'active' } } });
  db.prepare('INSERT INTO candidate_pool VALUES (1,?)').run(oldPool);
  db.prepare('INSERT INTO rehearsals VALUES (?,?)').run('sample', JSON.stringify(previous));
  assert.throws(() => openBatch(db, opts, ledger), /先接续/);
  db.prepare('INSERT INTO rehearsals VALUES (?,?)').run('new', JSON.stringify({ ...rehearsal(opts), ...fresh }));
  const read = (input) => batchStatus(db, ledger, 'new', input, 1100);
  assert.deepEqual(read().choices, []);
  read({ op: 'observe', route: 1, question: 'new/1' });
  assert.deepEqual(read().choices.map((v) => v.row.asin), rows.slice(1).map((v) => v.asin));
  assert.equal(db.prepare('SELECT state FROM candidate_pool').get().state, oldPool);
  assert.equal(db.prepare("SELECT state FROM rehearsals WHERE id='sample'").get().state, JSON.stringify(previous));
});

test('one pool across restarts, actual domestic rounds, prerequisite gaps and first routes survive a full reserve', () => {
  using db = progress(':memory:');
  using ledger = mock();
  const options = { ...config, target: 1 };
  openBatch(db, options);
  const read = (op, fields = {}, at = 30) =>
    batchStatus(db, ledger, options.id, op ? { op, question: plan.question, ...fields } : null, at);
  let plan = read();
  const act = (op, fields) => (plan = read(op, fields));
  const items = [...rows, { ...rows[0], asin: 'B000000004', parent: 'P000000004' }];
  const body = { items, page: { cursor: 0, hasMore: false }, dataMode: 'NEAR_30_DAYS' };
  ledger
    .prepare('UPDATE api_request_ledger SET response_payload_json=?,payload_sha256=? WHERE rowid=1')
    .run(JSON.stringify(body), digest(body));
  act('observe', { route: 1 });
  assert.equal(plan.supply.optional, false);
  assert.throws(() => act('observe', { route: 1, group: 'D' }), /扩搜/);
  assert.throws(() => act('observe', { route: 1, group: 'D', product: 0 }), /反查/);
  act('observe', { route: 3 });
  assert.equal(plan.coverage['3:A'], 'absent');
  for (const name of ['2:shop', '3:B', '3:C']) act('dependency', { name, reason: 'no matching upstream yet' });
  const page = { status: 'blocked', ref: { hash: 'chart', day: config.asOf } };
  for (const index of [0, 1]) act('observe', { route: 4, index, page });
  for (const index of [0, 1, 2]) act('observe', { route: 5, index, page });
  assert.equal(plan.first.length, 0);
  assert.equal(plan.coverage['4:0'], 'blocked');
  assert.equal(plan.choices.length, 4);
  const shown = plan.choices.map((item) => item.row.asin);
  act('compare', { display: plan.display, shown, selected: [shown[0]], backup: [shown[1]], reason: 'spec' });
  plan = read(null, {}, 1000);
  read('register', { artifact: plan.report }, 1001);
  options.id = 'second';
  assert.equal(openBatch(db, options).round, 2);
  plan = read();
  assert.equal(plan.choices[0].row.asin, shown[1]);
  assert.deepEqual(plan.first, []);
  assert.ok(Object.values(plan.report.coverage).every((v) => v === 'not_started'));
  assert.equal(plan.supply.discovery, false);
  for (const op of ['observe', 'prepare', 'dependency', 'prepareUses'])
    assert.throws(() => act(op, { route: 1, name: '3:C', reason: 'no evidence' }), /未启动/);
  assert.deepEqual(read().attempts, []);
  assert.equal(db.prepare('SELECT count(*) n FROM candidate_pool').get().n, 1);
  assert.equal(
    db.prepare("SELECT count(*) n FROM rehearsals WHERE json_extract(state,'$.list') IS NOT NULL").get().n,
    0
  );
  act('close', { reason: 'operator requested an early stop' });
  assert.equal(act('register', { artifact: plan.report }).report.coverage['4:0'], 'not_started');
  options.id = 'third';
  assert.equal(openBatch(db, { ...options, rules: { onlyNew: true } }).round, 2);
  plan = read();
  assert.equal(plan.action, 'discover');
  assert.equal(plan.choices.length, 0);
  assert.equal(act('observe', { route: 1 }).choices.length, 0);
  const next = { ...rows[0], asin: 'B000000005', title: 'tray pair', parent: 'P000000005', monthlySales: 550 };
  const request = inspectPage(db, ledger, options.id, { route: 1, group: 'B' }).request;
  saveReceipt(ledger, options.asOf, 'asin_list', request.params, { ...body, items: [next, { ...rows[0], monthlySales: 550 }] });
  act('observe', { route: 1, group: 'B' });
  assert.deepEqual(summarize(plan).choices.map((r) => r.row.asin), [next.asin]);
  act('compare', { display: plan.display, shown: [next.asin], selected: [next.asin], reason: 'new retail set' });
  assert.equal(act('identify', { asin: next.asin }).tasks[0].step, 'spec');
  act('close', { reason: 'end sample' });
  act('register', { artifact: plan.report });
  options.id = 'ordinary';
  openBatch(db, options, ledger);
  assert.deepEqual(new Set(read().choices.map((r) => r.row.asin)), new Set([...shown, next.asin]));
});

test('two saturated A pages shift only the next search windows, including after an intervening pool-only batch', () => {
  using db = progress(':memory:');
  using ledger = memoryLedger();
  let id = 'initial';
  const status = (input, at = 10) => batchStatus(db, ledger, id, input, at);
  const act = (op, input) => status({ op, question: status().question, ...input });
  const inspect = (route) => inspectPage(db, ledger, id, { route, windows: { [route]: 61 } }).request;
  const finish = () => act('register', { artifact: act('close', { reason: 'sample' }).report });
  openBatch(db, { ...config, id }, ledger);
  for (const route of [1, 3]) {
    const request = inspect(route);
    const items = Array.from({ length: 100 }, (_, i) => ({ ...rows[0],
      asin: 'B' + route + String(i).padStart(8, '0'), parent: 'P' + route + String(i).padStart(8, '0'),
      rating: 3.9, monthlySales: request.params.sales.max - i % (route === 1 ? 5 : 8),
      sellerId: 'shop', sellerName: 'Sample', fulfillment: 'FBM',
    }));
    saveReceipt(ledger, config.asOf, 'asin_list', request.params,
      { items, dataMode: 'NEAR_30_DAYS', page: { cursor: 0, hasMore: true, nextCursor: 100 } });
    act('observe', { route, decisions: Object.fromEntries(items.map(({ asin }) => [asin, { inScope: true }])) });
  }
  finish();
  id = 'pool';
  openBatch(db, { ...config, id }, ledger);
  assert.equal(status().first.length, 0);
  finish();
  id = 'new';
  const { salesWindows } = openBatch(db, { ...config, id, rules: { onlyNew: true } }, ledger);
  assert.deepEqual(salesWindows, { 1: 280, 3: 530 });
  assert.deepEqual([status().first.length, status().supply.available], [10, 0]);
  assert.equal(inspectPage(db, ledger, id, { route: 2 }).shops.length, 0);
  assert.throws(() => act('fbm'), /FBM/);
  for (const route of [1, 3]) assert.deepEqual(inspect(route).params.sales, { min: 60, max: salesWindows[route] });
  const first = inspect(1);
  const following = requestUS({ asOf: config.asOf, previous: { request: first, nextCursor: 100 } }, [first], salesWindows);
  assert.deepEqual(following.params.sales, first.params.sales);
  assert.equal(following.params.page.cursor, 100);
  assert.throws(() => requestUS({ asOf: config.asOf }, [first, following, following], salesWindows), /次数/);
  for (const route of [1, 3]) {
    const items = Array.from({ length: 40 }, (_, i) => ({ ...rows[0], rating: 3.9,
      asin: 'C' + route + String(i).padStart(8, '0'), parent: 'Q' + route + String(i).padStart(8, '0') }));
    saveReceipt(ledger, config.asOf, 'asin_list', inspect(route).params,
      { items, dataMode: 'NEAR_30_DAYS', page: { cursor: 0, hasMore: route === 3 } });
    act('observe', { route });
  }
  finish();
  id = 'next';
  assert.deepEqual(openBatch(db, { ...config, id, rules: { onlyNew: true } }, ledger).salesWindows, { 1: 390, 3: 530 });
});

test('2R 开局保留在查，缺证让位后才开放首查，单页仍可比较', () => {
  using db = progress(':memory:');
  using ledger = mock();
  const list = pool();
  const unowned = { ...rows[2], asin: 'B000000004' };
  observe(list, { batch: 'old', route: 3, ref: { hash: 'earlier' }, rows: [...rows, unowned], at: 1 });
  list.items[rows[2].asin].status = 'registered';
  list.items[unowned.asin].status = 'active';
  db.prepare('INSERT INTO candidate_pool VALUES (1,?)').run(JSON.stringify(list));
  openBatch(db, { ...config, target: 1 }, ledger);
  let plan = batchStatus(db, ledger, config.id, null, 10);
  const act = (op, data) => (plan = batchStatus(db, ledger, config.id, { op, question: plan.question, ...data }, 11));
  assert.deepEqual([plan.supply.available, plan.supply.discovery], [2, false]);
  const shown = plan.choices.map((item) => item.row.asin);
  act('compare', { display: plan.display, shown, selected: [shown[0]], reason: 'retail set' });
  assert.deepEqual([plan.slots, plan.supply.available, plan.first.length], [0, 2, 0]);
  act('wait', { asin: shown[0], reason: 'unknown quantity', resumeWhen: 'retail unit count' });
  assert.deepEqual([plan.slots, plan.supply.available, plan.first.length], [1, 1, 10]);
  assert.equal(plan.choices[0].row.asin, shown[1]);
  assert.equal(plan.supply.canRefill, false);
  assert.throws(() => act('exhausted', { reason: 'untrue' }), /首查/);
});

test('整轮跳过不虚增 E，首查和同一缺口只补一轮，用尽后可据实登记', () => {
  using db = progress(':memory:');
  using ledger = memoryLedger();
  const list = pool();
  const items = Array.from({ length: 10 }, (_, i) => ({ ...rows[0], asin: 'B00000000' + i, parent: 'P00000000' + i }));
  observe(list, { batch: 'prior', route: 5, ref: { hash: 'prior' }, rows: items, at: 1 });
  db.prepare('INSERT INTO candidate_pool VALUES (1,?)').run(JSON.stringify(list));
  openBatch(db, config, ledger);
  const read = (input) => batchStatus(db, ledger, config.id, input, 20);
  const act = (op, data) => read({ op, question: read().question, ...data });
  const plan = read();
  assert.deepEqual([plan.supply.available, plan.supply.optional, plan.first.length], [10, false, 0]);
  act('compare', { display: plan.display, shown: plan.choices.map((item) => item.row.asin), selected: [], reason: 'all unsuitable' });
  assert.deepEqual([read().action, read().supply.available, read().first.length], ['discover', 0, 10]);
  const empty = (route, group = 'A') => {
    const { request } = inspectPage(db, ledger, config.id, { route, group });
    saveReceipt(ledger, config.asOf, request.tool, request.params,
      { items: [], page: { cursor: 0 }, dataMode: 'NEAR_30_DAYS' });
    return act('observe', { route, group });
  };
  empty(1);
  empty(3);
  for (const name of ['2:shop', '3:B', '3:C']) act('dependency', { name, reason: 'no prerequisite' });
  const page = { status: 'blocked', ref: { hash: 'unavailable', day: config.asOf } };
  for (const route of [4, 5])
    for (const index of externalStart(route, 1).keys()) act('observe', { route, index, page });
  assert.equal(read().action, 'refill');
  assert.equal(act('refill', { reason: 'no actionable leads' }).action, 'discover');
  empty(1, 'B');
  const used = empty(1, 'C');
  assert.equal(used.action, 'blocked');
  assert.match(used.reason, /exhausted/);
  assert.throws(() => act('refill', { reason: 'same gap' }), /不得重复/);
  assert.throws(() => act('observe', { route: 1, group: 'D' }), /次数/);
  const done = act('exhausted', { reason: 'remaining authorized directions have no leads' });
  assert.equal(done.action, 'report');
  const result = act('register', { artifact: done.report });
  assert.deepEqual([result.action, result.report.shortfall, result.report.coverage['3:B']],
    ['registered', 5, 'missing_prerequisite']);
  assert.equal(Object.keys(JSON.parse(db.prepare('SELECT state FROM candidate_pool').get().state).items).length, 10);
});

test('a missing prerequisite can arrive later. A wait or an unstarted case is not a permanent exclusion', () => {
  using db = progress(':memory:');
  using ledger = mock();
  openBatch(db, config);
  const body = JSON.parse(
    ledger.prepare('SELECT response_payload_json FROM api_request_ledger WHERE rowid=1').get().response_payload_json
  );
  body.items[0].fulfillment = 'FBM';
  ledger
    .prepare('UPDATE api_request_ledger SET response_payload_json=?,payload_sha256=? WHERE rowid=1')
    .run(JSON.stringify(body), digest(body));
  let plan = batchStatus(db, ledger, config.id, null, 10);
  const act = (op, fields) =>
    (plan = batchStatus(db, ledger, config.id, { question: plan.question, op, ...fields }, 11));
  act('dependency', { name: '3:C', reason: 'no source yet' });
  act('observe', { route: 1 });
  act('fbm', {});
  assert.equal(plan.coverage['3:C'], 'reused');
  const shown = plan.choices.map((item) => item.row.asin);
  act('compare', { display: plan.display, shown, selected: [shown[0]], reason: 'tray' });
  act('finish', { asin: shown[0], reason: 'not enough time' });
  const { items, groups } = JSON.parse(db.prepare('SELECT state FROM candidate_pool').get().state);
  assert.equal(items[shown[0]].status, 'waiting');
  assert.equal(groups[shown[0]].closed, undefined);
  assert.ok(!plan.choices.some((c) => c.row.asin === shown[0]));
});

test('the next batch can regroup unsent uses but reconnects to the exact already reserved task', () => {
  using db = progress(':memory:');
  using ledger = mock();
  const items = rows.map((row) => ({ ...row, sellerId: 'S1', sellerName: 'shop' }));
  const body = { items, page: { cursor: 0 }, dataMode: 'NEAR_30_DAYS' };
  ledger.prepare('UPDATE api_request_ledger SET response_payload_json=?,payload_sha256=? WHERE rowid=1')
    .run(JSON.stringify(body), digest(body));
  const decisions = Object.fromEntries(rows.map(({ asin }) => [asin, { inScope: true }]));
  let original;
  for (const id of ['first', 'unsent', 'reserved']) {
    openBatch(db, { ...config, id }, ledger);
    const read = (input, at = 10) => batchStatus(db, ledger, id, input, at);
    const act = (op, fields, at) => read({ question: read().question, op, ...fields }, at);
    const plan = act('observe', { route: 1, decisions });
    assert.equal(plan.attempts[0].classify, undefined);
    assert.equal(plan.decisions, undefined);
    const { keys } = inspectPage(db, ledger, id, { route: 2 });
    if (id === 'reserved') {
      assert.deepEqual(act('prepareUses', { keys, uses: ['changed'] }).decisions, original);
      break;
    }
    assert.equal(keys.length, 3);
    original = act('prepareUses', { keys, uses: ['tray'] }).decisions;
    if (id === 'unsent')
      ledger
        .prepare('INSERT INTO openai_request_ledger(status,logical_request_id) VALUES (?,?)')
        .run('in_progress', Object.keys(original)[0]);
    if (id === 'unsent') {
      assert.equal(read(null, 1000).action, 'settle');
      assert.throws(() => act('register', { artifact: read(null, 1000).report }, 1001), /在途/);
      ledger.prepare("UPDATE openai_request_ledger SET status='completed' WHERE logical_request_id=?")
        .run(Object.keys(original)[0]);
    }
    act('register', { artifact: read(null, 1000).report }, 1001);
  }
});

test('3B can finish the selected term at 4R. Only an exact positive conversion supplies purchase evidence', () => {
  using db = progress(':memory:');
  using ledger = mock();
  openBatch(db, { ...config, target: 1 });
  const step = (fields, body) => {
    const { request } = inspectPage(db, ledger, config.id, fields);
    const id = saveReceipt(ledger, config.asOf, request.tool, request.params, body);
    const current = batchStatus(db, ledger, config.id, null, 10);
    return {
      plan: batchStatus(db, ledger, config.id, { question: current.question, op: 'observe', ...fields }, 11),
      id,
    };
  };
  const month = '202611',
    keyword = 'tray',
    seed = { keyword, source: 'title' };
  const input = { route: 3, group: 'B', seed, month };
  const page = { cursor: 0 };
  const first = step(input, {
    page,
    date: month,
    dateType: 'MONTH',
    items: [
      {
        keyword,
        purchases: 100,
        cvsShareRate: 0.2,
        top3Asins: [
          { asin: rows[0].asin, conversionShare: 0.08 },
          { asin: rows[1].asin, conversionShare: 0 },
        ],
      },
    ],
  });
  const stock = step({ route: 1, group: 'C' }, {
    page, dataMode: 'NEAR_30_DAYS',
    items: [4, 5, 6, 7].map((i) => ({ ...rows[0], asin: 'B00000000' + i, parent: 'P00000000' + i, price: 100 })),
  }).plan;
  assert.equal(stock.supply.optional, false);
  assert.throws(() => batchStatus(db, ledger, config.id, {
    ...input, op: 'observe', question: stock.question, action: 'products', monthly: first.id,
    seed: { ...seed, keyword: 'other' },
  }, 11), /扩搜/);
  const { plan } = step(
    { ...input, action: 'products', monthly: first.id },
    { page, dataMode: 'NEAR_30_DAYS', items: rows.map(({ monthlySales, ...row }) => ({ ...row, price: 39.99 })) }
  );
  assert.deepEqual(
    plan.choices.filter((item) => item.sources.some((s) => s.route === 3)).map((item) => item.row.asin),
    [rows[0].asin]
  );
  assert.equal(plan.choices.find((item) => item.row.asin === rows[0].asin).row.conversion.ref.id, first.id);
  assert.equal(plan.attempts.at(-1).qualified, 1);
  const { asin } = rows[0];
  let next = plan;
  const act = (op, data) => next = batchStatus(db, ledger, config.id, { op, question: next.question, ...data }, 12);
  act('compare', { display: plan.display, shown: plan.choices.map((r) => r.row.asin), selected: [asin], reason: 'actual purchases' });
  const ordinary = saveReceipt(ledger, config.asOf, 'asin_list', {
    keyword: 'tray set', orderField: 'total_units', desc: true, page: { cursor: 0, size: 100 },
  }, { items: [{ asin, title: 'tray 1' }] });
  act('identify', { asin, pages: [ordinary] });
  const answer = (data) => act('answer', { asin, answer: { ...data, id: next.tasks[0].id, question: next.tasks[0].question } });
  answer({ ...tray, reason: 'same set' });
  answer({ comparables: [], packaging: [], reason: 'no other comparable' });
  const demand = get(db, next.tasks[0].id).prices.target.demand;
  assert.deepEqual([demand.source, demand.asin, demand.share, demand.ref.id], ['purchase_share', asin, 0.08, first.id]);
});

test('one page at a time. External reuse reduces new lookups and the monthly screen feeds the product pool', () => {
  using db = progress(':memory:');
  using ledger = mock();
  openBatch(db, { ...config, target: 1 });
  const insert = (request, body) => saveReceipt(ledger, config.asOf, request.tool, request.params, body);
  const inspect = (fields) => inspectPage(db, ledger, config.id, fields);
  let plan = batchStatus(db, ledger, config.id, null, 10);
  const act = (op, fields) =>
    (plan = batchStatus(db, ledger, config.id, { question: plan.question, op, ...fields }, 11));
  const ref = { day: config.asOf, hash: 'public' };
  const url = externalStart(5, 1)[1].params.url;
  const page = {
    ref,
    body: {
      url,
      view: 'shopping',
      order: 'outbound_clicks',
      items: Array.from({ length: 7 }, (_, i) => ({ category: 'tray ' + i })),
    },
  };
  act('observe', { route: 5, index: 0 });
  act('observe', { route: 5, index: 1, page });
  act('observe', { route: 5, index: 2, page: { status: 'blocked', ref } });
  const choices = inspect({ key: plan.attempts[1].key }).page.rows.map((row) => ({
    need: row.title,
    keyword: row.title,
    refs: [row.id],
    reason: 'same use',
  }));
  const product = { route: 5, product: 0 };
  const earlier = inspect({ route: 1 }).request;
  const { marketplace, bestSellingVariant, price, orderField, desc, page: first, includeFields } = earlier.params;
  const terms = {
    marketplace,
    bestSellingVariant,
    price,
    orderField,
    desc,
    page: first,
    includeFields,
    keyword: 'tray 0',
    sales: { min: 60 },
  };
  const body = (row) => ({ items: [row], dataMode: 'NEAR_30_DAYS', page: { cursor: 0 } });
  insert({ tool: 'asin_list', params: terms }, body({ ...rows[0], asin: 'B000000004', parent: 'P000000004' }));
  act('directions', { route: 5, choices, month: '202611' });
  assert.equal(plan.plans[5].reused.length, 1);
  assert.equal(plan.choices.length, 1);
  const screen = inspect(product).request;
  assert.equal(screen.tool, 'keyword_batch_info');
  assert.equal(screen.params.keywords.length, 6);
  act('observe', { route: 1 });
  assert.equal(plan.supply.optional, false);
  const key = act('prepare', product).pendingRequests[0].key;
  assert.ok(!plan.locations.some((t) => t.op === 'screen'));
  insert(screen, { month: '202611', items: [{ keyword: 'tray 1', avgPrice: 35, purchaseVolume: 100 }] });
  assert.equal(inspect(product).page.rows[0].purchaseVolume, 100);
  act('receive', { key });
  assert.ok(plan.locations.some((t) => t.op === 'screen'));
  act('screen', { choices: [{ need: 'tray 1', reason: 'popular' }] });
  const locate = inspect(product).request;
  assert.equal(locate.params.keyword, 'tray 1');
  insert(locate, body({ ...rows[1], asin: 'B000000005', parent: 'P000000005' }));
  assert.equal(inspect(product).page.rows[0].asin, 'B000000005');
  act('observe', product);
  assert.equal(plan.choices.length, 5);
  assert.equal(plan.choices.find((c) => c.row.asin === 'B000000005').sources[0].keyword, 'tray 1');
  assert.equal(plan.attempts.at(-1).classify, undefined);
  assert.equal(inspect({ key: plan.attempts.at(-1).key }).ref.id, plan.attempts.at(-1).ref.id);
});

test('同版有效审核、可见、120 分钟和实际登记分别计时，晚到的第五张不挪回观察点', () => {
  const at = (minute) => config.started + minute * 60_000;
  const batch = { ...rehearsal({ ...config, deadline: at(130) }), mode: 'selection' };
  using db = progress(':memory:');
  const cards = [];
  for (let i = 1; i <= 5; i++) {
    const id = 'sample-' + i, asin = 'B00000000' + i;
    const card = { id, asin, revision: 1, review: { passed: true, hash: id }, risk: i % 2 ? 'red' : 'clear' };
    cards.push(card);
    batch.members[asin] = { id, key: asin };
    db.prepare('INSERT INTO cases VALUES (?,?,?)').run(id, 1, JSON.stringify(card));
  }
  const show = (n, minute, visible = false) => {
    const data = { cards: cards.slice(0, n), pending: [] };
    publish(batch, data.cards, at(minute), visible);
    return report(batch, data, at(minute));
  };
  show(1, 40);
  show(1, 43, true);
  show(3, 99);
  const preview = show(3, 100, true);
  assert.equal(preview.registered, false);
  assert.deepEqual([preview.red, preview.ordinary, preview.shortfall], [2, 1, 2]);
  assert.partialDeepStrictEqual(preview.timing, {
    firstReviewed: at(40), firstVisible: at(43), fifthReviewed: null, fifthVisible: null, validAt120: null,
  });
  assert.equal(show(2, 102).shortfall, 3);
  cards[2].revision++;
  db.prepare('UPDATE cases SET revision=2 WHERE id=?').run(cards[2].id);
  show(4, 112, true);
  const atPoint = report(batch, { cards: cards.slice(0, 4), pending: [] }, at(120));
  assert.equal(atPoint.timing.validAt120, 4);
  show(5, 127);
  const ready = show(5, 128, true);
  assert.partialDeepStrictEqual(ready.timing, { validAt120: 4, fifthReviewed: at(127), fifthVisible: at(128) });
  assert.throws(() => register(db, batch, ready, preview, at(129)), /报告/);
  batch.final = register(db, batch, ready, digest(ready), at(129));
  assert.partialDeepStrictEqual(batch.final, {
    checkedAt: at(129), formalDeliveries: 5, formalAfter120: 5, formalAt120: 0, afterDeadline: 0,
    onTimeRed: 3, onTimeOrdinary: 2, firstVisible: at(43), fifthVerified: at(129),
  });
  assert.strictEqual(register(db, batch, ready, null, at(140)), batch.final);
  const hard = rehearsal({ ...config, deadline: at(120) });
  assert.equal(schedule(hard, db, at(120), { cards: [] }).action, 'report');
});

test('提前收口须说明未查尽，原请求和采购窗口未收尾不能登记或再派', () => {
  using db = progress(':memory:');
  using ledger = mock();
  openBatch(db, config, ledger);
  const read = (input) => batchStatus(db, ledger, config.id, input, 20);
  const act = (op, fields) => read({ question: read().question, op, ...fields });
  act('observe', { route: 1 });
  assert.throws(() => act('close', {}), /收口原因/);
  assert.throws(() => act('register', { artifact: read().report }), /可执行/);
  const requested = act('prepare', { route: 3 });
  const plan = act('close', { reason: '本轮人工判断提前结束，备用方向未查' });
  assert.equal(plan.action, 'settle');
  assert.throws(() => act('register', { artifact: plan.report }), /在途/);
  assert.throws(() => act('observe', { route: 1, group: 'B' }), /停派/);
  const ready = act('unavailable', { key: requested.pendingRequests[0].key });
  assert.equal(ready.action, 'report');
  assert.equal(ready.report.stopped, null);
  const closed = act('register', { artifact: ready.report });
  assert.match(closed.report.closeReason, /备用方向未查/);
  assert.equal(closed.report.shortfall, 5);
  const other = { ...rehearsal(config), browser: { tab: 'open' } };
  assert.equal(schedule(other, db, config.deadline, { cards: [] }).action, 'settle');
});

test('冻结交付名单覆盖单卡预览。暂停池、独立批和后续正常批分离，确认换链接同套不重交', () => {
  using db = progress(':memory:');
  using ledger = mock();
  const prior = pool(), separate = pool();
  const seed = (list, id, products, route) => observe(list, {
    batch: id, rows: products, at: route, route, ref: { hash: id, day: config.asOf },
  });
  seed(prior, 'paused', rows.slice(0, 2), 1);
  prior.items[rows[0].asin].status = 'active';
  seed(separate, 'independent', rows.slice(1), 3);
  const asin = rows[2].asin;
  const approved = { id: asin + '-v2', asin, spec: { components: [{ id: 'tray', perSet: 2 }] }, delivered: false };
  const frozen = { ...rehearsal({ ...config, id: 'independent' }, separate), mode: 'selection',
    freshAfter: { batch: 'independent' }, priorInvestigations: [rows[0].asin],
    members: { [asin]: { id: approved.id, key: 'kit' } },
    final: { registered: true, formalDeliveries: 1, cards: [approved] } };
  const insert = db.prepare('INSERT INTO rehearsals VALUES (?,?)');
  insert.run('paused', JSON.stringify({ ...config, revision: 105, pause: 'CAPTCHA_PAUSED' }));
  insert.run(frozen.id, JSON.stringify(frozen));
  db.prepare('INSERT INTO candidate_pool VALUES (1,?)').run(JSON.stringify(prior));
  const saved = () => db.prepare("SELECT state FROM rehearsals WHERE id IN ('paused','independent')").all();
  const before = saved();
  const [stop] = registeredStops(db);
  assert.equal(stop.asin, asin);
  const next = openBatch(db, config, ledger);
  assert.deepEqual(next.members, {});
  assert.equal(next.list, undefined);
  const status = batchStatus(db, ledger, config.id, null, 10);
  assert.deepEqual(status.choices.map((c) => c.row.asin), [rows[1].asin]);
  assert.equal(status.choices[0].sources.length, 2);
  const effective = () => JSON.parse(db.prepare('SELECT state FROM continuing_pool').get().state);
  const list = effective();
  const alias = { ...rows[2], asin: 'B000000007' };
  const choice = { match: stop.hash, quote: 'tray', reason: 'confirmed same retail set on replacement link' };
  observe(list, { batch: 'next', rows: [alias], at: 10, route: 1, ref: { hash: 'alternative' },
    decisions: { [alias.asin]: choice } }, [stop]);
  assert.equal(list.items[alias.asin].hold, 'delivered');
  const close = batchStatus(db, ledger, config.id, null, 1000);
  batchStatus(db, ledger, config.id, { question: close.question, op: 'register', artifact: close.report }, 1001);
  for (const id of ['following', 'third']) {
    assert.equal(openBatch(db, { ...config, id }, ledger).continuing, true);
    const plan = batchStatus(db, ledger, id, null, 1000);
    batchStatus(db, ledger, id, { question: plan.question, op: 'register', artifact: plan.report }, 1001);
    assert.equal(effective().items[rows[1].asin].sources.length, 2);
  }
  assert.equal(db.prepare("SELECT count(*) n FROM rehearsals WHERE json_extract(state,'$.list') IS NOT NULL").get().n, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM continuing_pool').get().n, 1);
  assert.deepEqual(saved(), before);
  assert.equal(db.prepare('SELECT state FROM candidate_pool').get().state, JSON.stringify(prior));
});

test('同方向换代表，旧款迟回不可抢占；真实新证据才恢复，空位与缺口分离', () => {
  using db = progress(':memory:');
  using ledger = mock([rows[0], { ...rows[1], sku: 'one tray per pack' }, rows[2]]);
  openBatch(db, config);
  const read = (input) => batchStatus(db, ledger, config.id, input, 15);
  const act = (op, fields) => read({ question: read().question, op, ...fields });
  const [a, b, c] = rows.map((r) => r.asin);
  const relation = { quote: 'tray', opportunity: 'same size', unit: 'one', reason: 'colour only' };
  act('observe', { route: 1, decisions: { [a]: relation, [b]: relation } });
  const compare = (selected, distinct) => act('compare', {
    display: read().display, shown: read().choices.map((item) => item.row.asin), selected, distinct, reason: 'compare alternative',
  });
  compare([a]);
  const gap = { asin: a, reason: 'unclear set count', resumeWhen: 'pack count' };
  assert.throws(() => act('wait', { asin: a, reason: 'later' }), /恢复条件/);
  const waiting = act('wait', gap);
  assert.equal(waiting.supply.available, 2);
  assert.deepEqual(waiting.choices.map((v) => v.row.asin).sort(), [b, c]);
  const change = { addresses: gap.resumeWhen, quote: 'tray', reason: 'now shows quantity', kind: 'supports', id: 1 };
  assert.throws(() => act('resume', { asin: a, change }), /同一依据/);
  change.id = saveReceipt(ledger, config.asOf, 'asin_list', { asins: [a] }, {
    items: [{ ...rows[0], title: 'tray pack of 2' }], dataMode: 'NEAR_30_DAYS', page: { cursor: 0 },
  });
  change.quote = 'pack of 2';
  assert.throws(() => compare([b]), /实质差异/);
  assert.equal(waiting.choices.find((r) => r.row.asin === b).related[0].gap, gap.resumeWhen);
  compare([b], { [b]: { quote: 'one tray per pack', reason: 'alternate explicitly confirms pack count' } });
  assert.throws(() => act('resume', { asin: a, change }), /已有代表/);
  act('finish', { asin: b, reason: 'could not investigate before switch' });
  const resumed = act('resume', { asin: a, change });
  assert.equal(resumed.tasks[0].previous.reason, gap.reason);
  assert.equal(resumed.tasks[0].change.ref.id, change.id);
  assert.equal(resumed.slots, 1);
});

test('别款先答不影响同版迟回，同款新回执即使步骤不变也拒收旧答案', () => {
  using db = progress(':memory:');
  using ledger = mock();
  openBatch(db, config);
  const read = (input) => batchStatus(db, ledger, config.id, input, 15);
  const act = (op, fields) => read({ question: read().question, op, ...fields });
  const shown = act('observe', { route: 1 }).choices.map((item) => item.row.asin);
  act('compare', { display: read().display, shown, selected: shown.slice(0, 2), reason: 'different sets' });
  for (const asin of shown.slice(0, 2)) act('identify', { asin, pages: [2] });
  const plan = read();
  const [one, two] = plan.tasks.map(({ id, asin, question }) => ({
    op: 'answer', question: plan.question, asin, answer: {
      id, question, ...tray, reason: 'single',
    },
  }));
  read(two);
  assert.throws(() => read({ ...one, question: 'foreign/1' }), /批次问题/);
  const accepted = read(one);
  assert.ok(accepted.tasks.every((t) => t.step === 'pricing'));
  const first = accepted.tasks.find((t) => t.asin === one.asin);
  const pricing = { id: first.id, question: first.question, comparables: otherSizes(first.asin), packaging: [], reason: 'target' };
  db.prepare("UPDATE cases SET state=json_set(state,'$.reads',json(?)) WHERE id=?")
    .run(JSON.stringify([{ id: 3, tool: 'keepa_trend', step: 'pricing' }]), first.id);
  const newer = read().tasks.find((t) => t.asin === one.asin);
  assert.equal(newer.step, 'pricing');
  assert.notEqual(newer.question, pricing.question);
  assert.throws(() => act('answer', { asin: one.asin, answer: pricing }), /问题已变更/);
  act('answer', { asin: one.asin, answer: { ...pricing, question: newer.question } });
});

test('待外部变化的方向不算储备，下一批展示旧结论，仅凭指向缺口的新原件重入比较', () => {
  using db = progress(':memory:');
  using ledger = mock();
  const asin = rows[0].asin;
  let id = 'prior';
  const read = (input) => batchStatus(db, ledger, id, input, 10);
  const act = (op, fields) => read({ question: read().question, op, ...fields });
  openBatch(db, { ...config, id }, ledger);
  const shown = act('observe', { route: 1 }).choices.map((r) => r.row.asin);
  act('compare', { display: read().display, shown, selected: [asin], reason: 'inspect' });
  act('wait', { asin, reason: 'unspecified count', resumeWhen: 'retail pack count' });
  const closing = act('close', { reason: 'operator stopped discovery' });
  assert.equal(closing.report.unexaminedAtClose.opportunities, 2);
  act('register', { artifact: closing.report });
  id = 'new';
  openBatch(db, { ...config, id }, ledger);
  assert.equal(read().deferred[0].reason, 'unspecified count');
  const brief = () => summarize(batchStatus(db, ledger, id, null, 10, undefined, undefined, true));
  assert.deepEqual([brief().deferred, brief().changes], [1, []]);
  act('observe', { route: 1 });
  assert.deepEqual(brief().changes, []);
  const query = { route: 1, group: 'B' };
  saveReceipt(ledger, config.asOf, 'asin_list', requestUS({ ...query, asOf: config.asOf }).params, {
    items: [{ ...rows[0], monthlySales: 550, title: 'tray pack of four' }],
    dataMode: 'NEAR_30_DAYS', page: { cursor: 0 },
  });
  act('observe', query);
  assert.equal(brief().changes[0].asin, asin);
  assert.ok(brief().changes[0].fields.includes('title'));
  assert.equal(brief().changes[0].resumeWhen, 'retail pack count');
  assert.equal(brief().supply.available, 2);
  assert.equal(brief().changes[0].seen, undefined);
  assert.ok(summarize(read()).deferred[0].seen.length);
  const change = { kind: 'refutes', quote: 'pack of four', reason: 'old single was not sold', addresses: 'retail pack count' };
  change.id = saveReceipt(ledger, config.asOf, 'asin_list', { asins: [asin] }, {
    items: [{ ...rows[0], title: 'tray pack of four' }], dataMode: 'NEAR_30_DAYS', page: { cursor: 0 },
  });
  assert.throws(() => act('reconsider', { asin, change: { ...change, addresses: 'price' } }), /缺口/);
  const updated = act('reconsider', { asin, change });
  const found = updated.choices.find((r) => r.row.asin === asin);
  assert.equal(found.previous.reason, 'unspecified count');
  assert.equal(found.change.kind, 'refutes');
  assert.equal(updated.supply.available, 3);
  assert.throws(() => act('reconsider', { asin, change }), /待证/);
});

test('an older economic decision can be found and corrected without releasing a separate hold', () => {
  using db = progress(':memory:');
  using ledger = mock();
  const prior = rehearsal(config);
  const [a, b, c] = rows.map((r) => r.asin);
  observe(prior.list, { batch: config.id, route: 1, ref: { hash: 'old' }, rows, at: 1 });
  prior.list.items[c].status = 'ended';
  prior.list.items[c].previous = { reason: 'excluded' };
  prior.list.groups[c].closed = 'excluded';
  for (const asin of [a, b]) {
    prior.list.items[asin].status = 'ended';
    prior.list.groups[asin].closed = 'below_margin';
  }
  prior.list.items[b].hold = 'paused_external';
  db.prepare('INSERT INTO candidate_pool VALUES(1,?)').run(JSON.stringify(prior.list));
  const id = 'after';
  const sealed = JSON.stringify({ ...prior, list: undefined, final: { registered: true } });
  db.prepare('INSERT INTO rehearsals VALUES(?,?)').run(config.id, sealed);
  openBatch(db, { ...config, id }, ledger);
  const read = (input) => batchStatus(db, ledger, id, input, 12);
  const plan = read();
  assert.deepEqual(plan.deferred.map((r) => [r.asin, r.status, r.reason]), [[a, 'ended', 'below_margin']]);
  const change = { addresses: 'below_margin', quote: 'tray', kind: 'correction', reason: 'wrong set', reference: 'original pack' };
  const restore = (asin) => read({ op: 'reconsider', question: plan.question, asin, change });
  assert.throws(() => restore(b), /冻结/);
  assert.throws(() => read({ op: 'reconsider', question: plan.question, asin: c,
    change: { ...change, addresses: 'excluded' } }), /可纠正/);
  assert.ok(restore(a).choices.some((item) => item.row.asin === a));
  assert.equal(db.prepare('SELECT state FROM rehearsals WHERE id=?').get(config.id).state, sealed);
});

test('判断纠正与规则变化须对应本款原缺口，不能伪造新回执或解除另一款的等待', () => {
  using db = progress(':memory:');
  using ledger = mock();
  openBatch(db, config, ledger);
  const read = (input) => batchStatus(db, ledger, config.id, input, 10);
  const act = (op, fields) => read({ question: read().question, op, ...fields });
  const shown = act('observe', { route: 1 }).choices.map((r) => r.row.asin);
  const [a, b] = shown;
  act('compare', { display: read().display, shown, selected: [a, b], reason: 'different kits' });
  for (const asin of [a, b]) act('wait', { asin, reason: 'retail carton', resumeWhen: 'pack size' });
  const change = { addresses: 'pack size', quote: 'carton', kind: 'rule', reason: 'use US box only' };
  assert.throws(() => act('resume', { asin: a, change }), /原件位置/);
  change.reference = 'owner decision on US packaging';
  assert.throws(() => act('resume', { asin: a, change: { ...change, quote: 'other product' } }), /原文/);
  const resolved = act('resume', { asin: a, change });
  assert.deepEqual(resolved.waiting.map((r) => r.asin), [b]);
  assert.equal(resolved.tasks[0].change.ref.id, undefined);
  act('wait', { asin: a, reason: 'retail carton', resumeWhen: 'pack size' });
  assert.throws(() => act('resume', { asin: a, change }), /同一依据/);
  change.kind = 'correction';
  change.reference = 'US box in item dimensions, receipt 1';
  assert.equal(act('resume', { asin: a, change }).tasks[0].change.kind, 'correction');
});

test('第二路仅核会影响资格的独立商品，辅助答案不能直接归店，未归店保留独立线索', () => {
  using db = progress(':memory:');
  using ledger = memoryLedger();
  const { asOf, id } = config;
  openBatch(db, config);
  const act = (op, fields) => batchStatus(db, ledger, id, {
    question: batchStatus(db, ledger, id, null, 10).question, op, ...fields }, 11);
  const inquiry = () => inspectPage(db, ledger, id, { route: 2 });
  const sample = { route: 1, group: 'D' };
  const items = rows.map((r) => ({
    ...r, sellerName: 'Tray maker', sellerId: 'S1', availableDate: '2025-03-01', monthlySales: 350,
  }));
  items[2].parent = items[1].parent;
  const save = (request, items) => saveReceipt(ledger, asOf, 'asin_list', request.params,
    { items, page: { cursor: 0 }, dataMode: 'NEAR_30_DAYS' });
  save(requestUS({ ...sample, asOf }), items);
  const decisions = Object.fromEntries(items.map(({ asin }) => [asin, { inScope: true }]));
  const page = act('observe', { ...sample, decisions });
  assert.equal(page.coverage['1:A'], 'observed');
  assert.equal(page.attempts[0].request.group, 'D');
  assert.ok(!page.first.includes('1:A'));
  assert.equal(page.decisions, undefined);
  const { keys, shops } = inquiry();
  assert.deepEqual([keys.length, shops.length], [2, 0]);
  assert.throws(() => act('prepareUses', { keys: [...keys, 'foreign'], uses: ['tray'] }), /未明/);
  const pool = JSON.parse(db.prepare('SELECT state FROM candidate_pool').get().state);
  for (const key of keys) pool.classes[key] = { use: 'tentative-' + key, ref: 'synthetic' };
  db.prepare('UPDATE candidate_pool SET state=?').run(JSON.stringify(pool));
  assert.deepEqual(inquiry().keys, []);
  assert.equal(inquiry().shops.length, 0);
  const entries = items.slice(0, 2).map(({ asin, title }, i) => ({
    asin, use: ['drain', 'display'][i], quote: title, reason: 'different retail uses',
  }));
  assert.throws(() => act('confirmUses', { entries: [{ ...entries[0], quote: 'not visible' }] }), /原件/);
  act('confirmUses', { entries });
  assert.equal(inquiry().shops[0].id, 'S1');
  const query = { route: 2, sellerId: 'S1' };
  const { request } = inspectPage(db, ledger, id, query);
  const other = { ...items[0], asin: 'B000000099', parent: 'P000000099', sellerId: 'S2' };
  save(request, [{ ...items[0], sellerId: null }, other, { ...other, asin: 'B000000098', parent: 'P000000098', sellerId: null }]);
  const result = act('observe', query);
  const last = result.attempts.at(-1);
  assert.deepEqual(last.identity, { matched: 0, verified: 1, mismatched: 1, missing: 1 });
  assert.deepEqual([last.qualified, last.independent], [1, 2]);
  assert.equal(last.identityRefs.length, 1);
  const later = { route: 1, group: 'A' };
  save(requestUS({ ...later, asOf }), [{ ...items[0], asin: 'B000000098' }]);
  act('observe', later);
  assert.deepEqual(inspectPage(db, ledger, id, { key: last.key }).page.identity, last.identity);
  assert.ok(result.choices.find((c) => c.row.asin === other.asin));
  assert.equal(inquiry().shops.length, 0);
});
