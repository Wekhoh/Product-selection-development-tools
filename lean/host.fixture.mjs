// Run only inside the test child's private, permission-limited directory.
// Substitute the two path bindings and transport before importing the host.
// Production authorization, SQLite schemas, timing and dispatch remain real.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { markSchemaCurrent, SELECTION_SCHEMA } from '../src/sqlite-connection.mjs';

const ledger = resolve('.local/synthetic.sqlite'), progress = resolve('.local/lean/selection.sqlite');
assert.match(basename(process.cwd()), /^selection-host-/);
assert.equal(resolve(import.meta.dirname, '..'), process.cwd());
assert.ok(process.permission && !process.permission.has('child') && !process.permission.has('fs.write', import.meta.filename));
const bindings = new Map();
function bind(name, exports) {
  const url = new URL(name, import.meta.url).href;
  bindings.set(url, 'data:text/javascript,' + encodeURIComponent('export * from "' + url + '?source";' + exports));
}
bind('./receipts.mjs', `
  import { DatabaseSync } from 'node:sqlite';
  export const ledgerFile = () => ${JSON.stringify(ledger)};
  export const sharedLedger = () => new DatabaseSync(ledgerFile(), { readOnly: true });`);
bind('./local-mcp.mjs', 'export const connectLocalMcp = (...args) => globalThis.connect(...args)');
registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url !== new URL('./browser.mjs', import.meta.url).href) return result;
    // Keep the real tab, login and single-use proof checks. Substitute only I/O.
    const source = result.source.toString();
    assert.match(source, /await useBrowser\(binding,/);
    return { ...result, source: source.replace('await useBrowser(binding,', 'await globalThis.inspectTab(binding,') };
  },
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    return bindings.has(result.url) ? { url: bindings.get(result.url), shortCircuit: true } : result;
  },
});

const { immediateClient, memoryLedger, mockClient, saveReceipt, receiptImage } = await import('./ledger.fixture.mjs');
const { requestUS } = await import('./domestic-us.mjs');
const { selectionStep } = await import('./host.mjs');
const { ledgerFile } = await import('./receipts.mjs');
const { activeFile } = await import('./progress.mjs');
assert.deepEqual([ledgerFile(), activeFile], [ledger, progress]);
function simulatedOffer(active, pages = []) {
  globalThis.inspectTab = async ({ tabId, targetId, offer }, work) => {
    assert.deepEqual({ tabId, targetId, offer }, active);
    pages.push(offer);
    const page = { ...active, active: true, url: 'https://detail.1688.com/offer/' + offer + '.html' };
    return work(async name => ({
      tab_list: { tabs: [page] }, eval: { result: true }, snapshot: { snapshot: '- link "退出登录"' },
    })[name]);
  };
}
if (!import.meta.main || ['operator', 'review'].includes(process.argv[2])) {
  Date.now = () => Date.parse('2026-12-24T11:50:00Z');
  if (import.meta.main) {
    const { action, active, prices, now } = JSON.parse(readFileSync(0, 'utf8'));
    if (action.op === 'start') Date.now = () => Date.parse('2026-12-24T11:00:00Z');
    else if (now) Date.now = () => Date.parse(now);
    const pages = [], sends = [];
    simulatedOffer(active, pages);
    globalThis.connect = async ([provider], _, { beforeSellerSend }) => mockClient((tool, { asin }, { beforeSend }) => {
      assert.equal(provider, 'sellersprite');
      assert.equal(tool, 'keepa_trend');
      const price = prices[asin];
      assert.ok(price);
      beforeSellerSend();
      beforeSend();
      sends.push(asin);
      return { asin, ts: [89, 1, 0].map(d => Date.parse('2026-12-24') / 1000 - d * 86400),
        series: { buybox: [price, price, price] }, billing: { chargedUnits: 1 } };
    });
    const grant = { mode: 'authorized', check: () => true, batch: 'fixture', day: '2026-12-24',
      target: 5, slots: 2, deadline: Date.parse('2026-12-24T12:00:00Z') };
    if (process.argv[2] === 'review') grant.reviewCase = 'TEST000001-v1';
    console.log(JSON.stringify({ result: await selectionStep(grant, action), pages, sends }));
  }
} else {
  const day = '2026-12-26', asin = 'B000000001';
  const grant = { mode: 'authorized', check: () => true, batch: 'host', slots: 1, target: 1,
    day, deadline: Date.now() + 120000 };
  const step = (op, args, permit = grant) => selectionStep(permit, { op, ...args });
  const access = { region: 'NA', method: 'GET', endpoint: 'listingsRestrictions_getListingsRestrictions',
    parameters: { asin, marketplaceIds: ['ATVPDKIKX0DER'], conditionType: 'new_new' } };
  const peer = 'B900000001';
  let ordinary;
  {
    using seed = memoryLedger();
    markSchemaCurrent(seed, SELECTION_SCHEMA);
    saveReceipt(seed, day, 'quota_remaining', {}, { remainingUnits: 20 });
    saveReceipt(seed, day, 'asin_list', requestUS({ asOf: day }).params, {
      items: [{ asin, title: 'tray', price: 35, monthlySales: 100, monthlySalesScope: 'representative_variant',
        bestSellingVariant: true, reviewCount: 4, availableDate: '2026-11-15' }],
      dataMode: 'NEAR_30_DAYS', page: { cursor: 0, hasMore: false },
    });
    saveReceipt(seed, day, 'sp_api_read_only', access, { restrictions: [] }, { provider: 'sp_api' });
    ordinary = saveReceipt(seed, day, 'asin_list',
      { keyword: 'tray', desc: true, orderfield: 'total_units', page: { size: 100, cursor: 0 } },
      { items: [asin, peer].map((id) => ({ asin: id, parent: id, title: 'tray', fulfillment: 'FBA',
        availableDate: '2026-11-15', amzUnit: 50, amzUnitDate: day })) });
    saveReceipt(seed, '2026-11-01', 'asin_list', { keyword: 'older' }, {}, {
      status: 'permanently_locked', billing_status: 'unknown_not_exposed', unknown_reserved_ss_mcp_units: 1,
    });
    await backup(seed, ledger);
  }
  const api = (params) => ({ provider: 'sp_api', tool: 'sp_api_read_only', params });
  const start = await step('start');
  // No transport has been installed yet. Discovery must find the saved page locally.
  assert.equal((await step('read', { question: start.question, route: 1 })).status, 'reuse');
  const page = await step('observe', { question: start.question, route: 1 });
  const ready = await step('compare', { question: page.question, display: page.display, shown: [asin], selected: [asin], reason: 'tray' });
  const item = (plan, request) => ({ asin, cardQuestion: plan.tasks[0].question, request });
  const single = (plan, request) => step('read', { question: plan.question, ...item(plan, request) });
  const group = (plan, ...requests) => step('reads', {
    question: plan.question, items: requests.map(request => item(plan, request)),
  });
  const answer = (plan, fields) => {
    const { id, question } = plan.tasks[0];
    return step('answer', { asin, question: plan.question, answer: { id, question, ...fields } });
  };
  const typo = api({ ...access, marketplace: 'US' });
  const catalog = (id, extra) => api({ region: 'NA', endpoint: 'catalogItems_getCatalogItem',
    parameters: { asin: id, marketplaceIds: ['ATVPDKIKX0DER'], ...extra } });
  const target = ready.tasks[0].catalog.request;
  assert.equal(ready.tasks[0].title, 'tray');
  const one = await single(ready, typo);
  assert.equal(one.status, 'not_sent');
  assert.equal((await single(ready, target)).status, 'not_sent');
  const contents = 'tray with a removable rack';
  globalThis.connect = async ([provider]) => immediateClient((tool, params) => {
    assert.equal(provider, 'sp_api');
    assert.equal(tool, 'sp_api_read_only');
    assert.deepEqual(params.parameters.includedData, ['attributes', 'summaries']);
    assert.equal(params.parameters.asin, asin);
    return { asin, summaries: null, attributes: { number_of_items: [{ value: 2 }], item_package_quantity: [{ value: 1 }],
      unit_count: [{ value: 1, type: { value: 'Count' } }], included_components: [{ value: 'one tray' }],
      bullet_point: [{ value: contents }, { value: 'other market', marketplace_id: 'OTHER' }] } };
  }, { validate: spec => assert.equal(spec.tool_version, '2020-12-01') });
  const lower = catalog(asin.toLowerCase(), { includedData: target.params.parameters.includedData });
  const [invalid, allowed, savedCatalog] = await group(ready, typo, api(access), lower);
  delete globalThis.connect;
  assert.equal(invalid.reason, one.reason);
  assert.equal(invalid.id, undefined);
  assert.equal(allowed.access, 'clear');
  const spec = await step('status');
  assert.equal(savedCatalog.status, 'reuse');
  const unit = spec.tasks[0].catalog;
  assert.equal(unit.id, savedCatalog.id);
  assert.deepEqual([unit.items, unit.packages, unit.unit_count, unit.included_components, unit.bullet_point],
    [[2], [1], [{ value: 1, unit: 'Count' }], ['one tray'], [contents]]);
  assert.equal((await single(spec, target)).id, savedCatalog.id);
  await assert.rejects(single(ready, target), /问题/);
  for (const other of [catalog(peer), catalog(asin, { marketplaceIds: ['ATVPDKIKX0DER','OTHER'] }),
    catalog(asin, { identifiers: [peer] }), api({ ...target.params, region: 'EU' })])
    await assert.rejects(single(spec, other), /当前步骤/);
  const identified = await answer(spec, {
    text: 'tray', description: 'tray', buyerNeed: 'carry drinks', core: 'tray with rim',
    components: [{ id: 'tray', perSet: 1 }, { id: 'rack', perSet: 1 }], reason: 'one kit',
    catalogCounts: { items: 2, packages: 1, reason: contents },
  });
  const history = (asin) => ({ provider: 'sellersprite', tool: 'keepa_trend', params: { asin, marketplace: 'US' } });
  const demand = (categoryId) => ({ provider: 'sellersprite', tool: 'category_demand_report',
    params: { categoryId, days: 365, marketplace: 'US' } });
  // Transport is absent. Reuse the same catalog and leave premature paid calls unsent.
  assert.equal((await single(identified, catalog(asin, { includedData: ['dimensions'] }))).id, savedCatalog.id);
  assert.equal((await single(identified, history(asin))).status, 'not_sent');
  const pageQuery = (desc = true, cursor = 0) => ({ provider: 'sellersprite', tool: 'asin_list',
    params: { keyword: 'tray', page: { size: 100, cursor }, orderField: 'total_units', desc } });
  const early = await group(identified, history(asin), demand('12:34'),
    pageQuery('true'), pageQuery(true, 'abc'), api(access));
  assert.equal(early.at(-1).id, allowed.id);
  assert.ok(early.slice(0, -1).every(r => r.status === 'not_sent' && r.reason && !r.id));
  const draw = await answer(identified, {
    pages: [ordinary], packaging: [],
    terms: { package: { source: 'owner_confirmed_sample', asin, version: 1, kg: 0.5, cm: [30, 20, 4], evidence: 'sample' } },
    comparables: [{ asin: peer, tier: 'direct', reason: 'same set' }], reason: 'same use', singleTerm: 'only tray is sourced',
  });
  let histories = 0;
  globalThis.connect = async ([provider], _, { beforeSellerSend }) => {
    assert.equal(provider, 'sellersprite');
    return mockClient((tool, params, { beforeSend }) => {
      beforeSellerSend();
      beforeSend();
      assert.equal(tool, 'keepa_trend');
      histories++;
      const price = params.asin === asin ? 35 : 19.99;
      return { asin: params.asin, ts: ['2026-11-15', day].map((v) => Date.parse(v) / 1000),
        series: { buybox: [price, price] }, billing: { chargedUnits: 1 } };
    });
  };
  // An all-new draw admits the target even after a low peer.
  const low = await single(draw, history(peer));
  assert.equal(low.status, 'reuse');
  const nextRead = await step('status');
  const pair = await group(nextRead, history(asin), history(peer));
  assert.deepEqual(pair.map((r) => r.status), ['reuse', 'reuse']);
  assert.equal(pair[1].id, low.id);
  let plan = await step('status');
  assert.equal(plan.pendingRequests.length, 0);
  assert.equal(plan.tasks[0].step, 'sourcing');
  assert.equal((await single(plan, history(peer))).id, pair[1].id);
  assert.equal(histories, 2);
  assert.equal((await single(plan, demand('12:34'))).status, 'not_sent');
  const binding = { tabId: 't1', targetId: 'synthetic', offer: '123' };
  simulatedOffer(binding);
  const act = async (op, data) => plan = await step(op, { asin, question: plan.question,
    cardQuestion: plan.tasks[0].question, ...data });
  await act('offerPage', { ref: receiptImage(resolve('.local/lean')),
    offers: [{ offer: binding.offer, variant: contents, unit: 'tray with rack' }] });
  await act('take', { binding });
  await act('release', { binding: plan.browser.binding });
  const opens = [], sends = [], closes = [];
  let fail = false, available = Promise.withResolvers(), drain = Promise.withResolvers();
  globalThis.connect = async ([provider]) => {
    opens.push(provider);
    return immediateClient(async (_tool, params) => {
      sends.push(provider);
      if (provider === 'sellersprite') {
        await available.promise;
        return { ...params, billing: { chargedUnits: 1 } };
      }
      return fail ? { content: [{ type: 'text', text: '# SP-API Error\n### Error\nECONNRESET' }] } :
        { asin: params.parameters.asin, attributes: {} };
    }, { async close() {
      if (provider === 'sp_api') await drain.promise;
      closes.push(provider);
    } });
  };
  const malformed = catalog(asin, { includedData: 'dimensions' });
  const requests = [demand('12:34'), catalog(peer), demand('12:35'), demand('12:34'),
    malformed, demand('12'), catalog([asin]), { ...demand('12:34'), provider: 'sif' },
    { provider: 'sellersprite', tool: 'asin_list', params: { keyword: 'tray', page: { size: '100' } } }];
  await assert.rejects(group(plan, pageQuery()), /当前步骤/);
  const work = group(plan, ...requests);
  await new Promise(setImmediate);
  assert.deepEqual(sends, ['sellersprite', 'sp_api']);
  assert.equal((await step('status')).pendingRequests.length, 1);
  available.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(closes, ['sellersprite']);
  drain.resolve();
  const rows = await work;
  assert.equal(rows.length, requests.length);
  assert.ok(rows.slice(0, 4).every(r => r.status === 'reuse'));
  assert.ok(rows.slice(4).every(r => r.status === 'not_sent' && r.reason && !r.id));
  assert.deepEqual(closes, opens);
  assert.equal(rows[0].id, rows[3].id);
  assert.equal(sends.length, 3);
  const again = await step('status');
  assert.deepEqual((await group(again, ...requests)).map((r) => r.id), rows.map((r) => r.id));
  assert.deepEqual(opens, ['sellersprite', 'sp_api']);

  fail = true;
  available = Promise.withResolvers();
  const failing = group(again, demand('12:36'), catalog('B000000002'), demand('12:37'), catalog('B000000003'));
  await new Promise(setImmediate);
  const paused = await step('status');
  assert.equal(paused.action, 'paused');
  assert.equal(paused.pauseRecorded, true);
  assert.equal(paused.pendingRequests.length, 1);
  const { question, failure: { id: receipt } } = paused;
  const close = { question, receipt, reason: 'confirmed service failure, no delivery' };
  const stop = { ...grant, closeStopped: { question, receipt } };
  const next = { ...grant, batch: 'next' };
  await assert.rejects(step('closeStopped', close, stop), /在途/);
  available.resolve();
  assert.deepEqual((await failing).map((r) => r.status), ['reuse', 'failed', 'not_sent', 'not_sent']);
  assert.equal(sends.length, 5);
  assert.equal(closes.length, 4);
  assert.equal((await step('status')).pendingRequests.length, 0);
  const report = await step('report');
  assert.equal(report.report.pause, paused.reason);
  await assert.rejects(step('register', { question, artifact: report.artifact }), /暂停/);
  await assert.rejects(step('start', {}, next), /接续/);
  await assert.rejects(step('closeStopped', close), /中止授权/);
  await assert.rejects(step('closeStopped', { ...close, receipt: receipt - 1 }, stop), /中止授权/);
  await assert.rejects(step('start', {}, stop), /中止授权/);
  const closed = await step('closeStopped', close, stop);
  assert.equal(closed.report.registered, false);
  assert.equal(closed.report.formalDeliveries, 0);
  assert.equal(closed.aborted.receipt, receipt);
  const usage = closed.aborted.spending;
  assert.partialDeepStrictEqual(usage.sellersprite, { attempts: 5, known: 5, reused: 1, discovery: 0 });
  assert.partialDeepStrictEqual(usage.sp_api, { attempts: 3, failed: 1, completed: 2, reused: 1 });
  await assert.rejects(step('close', { question: closed.question, reason: 'bypass' }), /中止/);
  await assert.rejects(step('start', {}, { ...next, check: () => false }), /授权/);
  using db = new DatabaseSync(progress);
  const original = () => db.prepare("SELECT state FROM rehearsals WHERE id='host'").get().state;
  const frozen = original();
  assert.equal(JSON.parse(frozen).spans.filter((s) => s.kind === 'api').length, 8);
  using log = new DatabaseSync(ledger, { readOnly: true });
  assert.equal(log.prepare('SELECT tool_version v FROM api_request_ledger WHERE rowid=?').get(unit.id).v, '2020-12-01');
  assert.equal(db.prepare('SELECT count(*) n FROM rehearsals').get().n, 1);
  assert.partialDeepStrictEqual(await step('start', {}, next), {
    batch: 'next', action: 'compare', tasks: [], reads: 0, choices: [{ row: { asin } }],
  });
  const feedback = { report: 'signed', source: 'owner-line', id: 'item', revision: 1, choice: '暂时保留' };
  const permit = { mode: grant.mode, check: grant.check, batch: 'evaluated', feedback };
  const final = { batch: permit.batch, mode: 'selection', registered: true, hash: feedback.report,
    cards: [{ id: feedback.id, revision: 1 }] };
  db.prepare('INSERT INTO rehearsals VALUES (?,?)').run(permit.batch, JSON.stringify({ final }));
  await assert.rejects(step('feedback', {}, grant), /单独确认/);
  await assert.rejects(step('feedback', { choice: '值得深究' }, permit), /单独确认/);
  await assert.rejects(step('status', {}, permit), /单独确认/);
  assert.equal((await step('feedback', {}, permit)).saved, true);
  assert.equal(original(), frozen);
  assert.equal((await step('status')).aborted.receipt, receipt);
  assert.equal(sends.length, 5);

  // A completed page and a locked failed page both await the third route's recovery.
  // The new batch must keep its own clock and cannot borrow a prior result.
  const { SelectionStore } = await import('../src/store.mjs');
  const { digest } = await import('./receipts.mjs');
  const discovery = (op, args, patch) => step(op, args, { ...next, ...patch });
  const snapshot = () => JSON.parse(db.prepare("SELECT state FROM rehearsals WHERE id='next'").get().state);
  const clock = snapshot().started;
  const client = immediateClient((tool, params, sent) => {
    assert.equal(tool, 'asin_list');
    const items = sent === 1 ? [] : [{ contact_name: 'not stored' }];
    const body = { items, page: { cursor: 0 }, dataMode: 'NEAR_30_DAYS' };
    if (sent !== 2) return { ...body, billing: { chargedUnits: 1 } };
    const billing = { chargedUnits: 1, requestId: '00000000-0000-0000-0000-000000000018', remainingUnits: 15 };
    const content = [body, { billing }].map(part => ({ type: 'text', text: JSON.stringify(part) }));
    return { isError: false, structuredContent: { ...body, billing }, content };
  });
  globalThis.connect = async () => client;
  const discover = async (route, group) => discovery('read', { question: (await discovery('status')).question, route, group });
  const first = await discover(1, 'B');
  const failed = await discover(1, 'D');
  assert.equal(failed.status, 'failed');
  await assert.rejects(discover(3), /未明/);
  let interrupted = await discovery('status');
  assert.equal(interrupted.action, 'paused');
  assert.equal(interrupted.pendingRequests.length, 3);
  const key = interrupted.pendingRequests.at(-1).key;
  const store = new SelectionStore(ledger);
  const withheld = store.db.prepare("SELECT rowid,* FROM api_request_ledger WHERE status='unknown_needs_reconciliation'").get();
  // Recreate a process loss between the two commits, only in the synthetic checkout.
  const beforePause = snapshot();
  const pauseEvent = beforePause.events.pop();
  assert.equal(pauseEvent.op, 'pause');
  delete beforePause.pause;
  beforePause.revision--;
  db.prepare("UPDATE rehearsals SET state=? WHERE id='next'").run(JSON.stringify(beforePause));
  const restart = await discovery('status');
  assert.equal(restart.action, 'paused');
  assert.equal(restart.pauseRecorded, false);
  assert.equal(restart.report.pause, pauseEvent.reason);
  await assert.rejects(discovery('read', { question: restart.question, route: 5, index: 0 }), /停止派发/);
  const { dispatchGrant } = await import('./batch.mjs');
  assert.throws(() => dispatchGrant(db, store.db, next), /停止派发/);
  interrupted = await discovery('pause', { question: restart.question, reason: restart.reason });

  // An independent free balance check conflicts. It has no entry in batch.attempts.
  const { refreshBalances } = await import('./reads.mjs');
  const balanceAfter = { anchor: 1, receipt: withheld.rowid, requestKey: withheld.logical_request_key,
    hash: withheld.payload_sha256 };
  const quota = immediateClient(() => ({
    structuredContent: { remainingUnits: 14, billing: { chargedUnits: 0 } },
    content: [{ type: 'text', text: '{"remainingUnits":15}' }],
  }));
  await assert.rejects(refreshBalances(store, quota, { ...next, balanceAfter }), /未明/);
  const other = store.db.prepare("SELECT * FROM api_request_ledger WHERE tool_name='quota_remaining' ORDER BY rowid DESC").get();
  assert.equal(other.status, 'unknown_needs_reconciliation');
  const evidenceSha256 = digest('independent statement'), recoverRead = {
    question: interrupted.question, eventHash: snapshot().events.at(-1).hash, receipt: withheld.rowid,
    attempt: withheld.attempt_id, requestKey: withheld.logical_request_key, hash: withheld.payload_sha256,
    units: 1, evidenceSha256,
  };
  const resume = (patch, more) => discovery('recoverRead', {
    question: interrupted.question, receipt: withheld.rowid, key,
    completed: { [first.key]: { id: first.id }, [failed.key]: { id: failed.id } }, reason: 'specific verified settlement', ...more,
  }, { recoverRead: { ...recoverRead, ...patch } });
  await assert.rejects(resume(), /未核清/);
  store.reconcileUnknownAttempt(withheld.attempt_id, { matchedRequestKey: withheld.logical_request_key,
    evidenceSha256, units: 1, note: 'independently matched', authorize: () => true });
  await assert.rejects(discovery('receive', { question: interrupted.question, key }), /暂停/);
  await assert.rejects(resume(), /未核清/);
  store.reconcileUnknownAttempt(other.attempt_id, { matchedRequestKey: other.logical_request_key,
    evidenceSha256: digest('separate check'), units: 0, confirmedZeroCharge: true, note: 'test zero', authorize: () => true });
  await assert.rejects(discovery('start', {}, { recoverRead }), /恢复授权/);
  await assert.rejects(discovery('start', {}, { recoverDiscovery: recoverRead }), /旧恢复/);
  await assert.rejects(resume({ eventHash: 'other' }), /暂停/);
  await assert.rejects(resume({ attempt: other.attempt_id }), /暂停/);
  await assert.rejects(resume({ requestKey: other.logical_request_key }), /原件/);
  await assert.rejects(resume({ evidenceSha256: digest('other') }), /未核清/);
  await assert.rejects(resume({ units: 2 }), /未核清/);
  await assert.rejects(resume({}, { completed: {} }), /待接/);
  await assert.rejects(resume({}, { completed: { [first.key]: { id: first.id }, [failed.key]: { id: first.id } } }), /待接/);
  assert.equal((await discovery('status')).pendingRequests.length, 3);
  const actualTime = Date.now;
  try {
    // The host and transaction admit the action. Time expires during recovery.
    let checks = 0;
    next.check = () => { if (++checks === 3) Date.now = () => next.deadline; return true; };
    await assert.rejects(resume(), /截止时间/);
  } finally {
    Date.now = actualTime;
    next.check = grant.check;
  }
  assert.equal(snapshot().pause, pauseEvent.reason);
  assert.equal((await discovery('status')).pendingRequests.length, 3);
  const back = await resume();
  assert.equal(store.db.prepare("SELECT count(*) n FROM api_request_ledger WHERE status='permanently_locked'").get().n, 1);
  assert.equal(back.pendingRequests.length, 0);
  assert.equal(back.coverage['1:A'], 'empty');
  assert.equal(back.coverage['3:A'], 'failed');
  assert.equal(snapshot().attempts.find(a => a.key === failed.key).status, 'failed');
  assert.notEqual(back.action, 'paused');
  assert.deepEqual([snapshot().started, snapshot().deadline], [clock, next.deadline]);
  assert.equal((await discovery('inspect', { key })).status, 'held');
  await assert.rejects(discovery('read', { question: back.question, route: 3 }), /只取首页/);
  assert.equal(client.sent.length, 3);
  store.close();
}
