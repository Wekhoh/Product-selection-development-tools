// Run only inside the test child's private, permission-limited directory.
// Substitute the two path bindings and transport before importing the host.
// Production authorization, SQLite schemas, timing and dispatch remain real.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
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
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    return bindings.has(result.url) ? { url: bindings.get(result.url), shortCircuit: true } : result;
  },
});

const { memoryLedger, diagnosticFixture, saveReceipt } = await import('./ledger.fixture.mjs');
const { requestUS } = await import('./domestic-us.mjs');
const { selectionStep } = await import('./host.mjs');
const { ledgerFile } = await import('./receipts.mjs');
const { activeFile } = await import('./progress.mjs');
assert.deepEqual([ledgerFile(), activeFile], [ledger, progress]);
if (!import.meta.main || process.argv[2] === 'review') {
  // CLI preload or one reviewer answer in the synthetic observation window.
  Date.now = () => Date.parse('2026-12-24T11:50:00Z');
  if (import.meta.main) {
    const grant = { mode: 'authorized', check: () => true, batch: 'fixture', day: '2026-12-24',
      target: 5, slots: 2, deadline: Date.parse('2026-12-24T12:00:00Z'), reviewCase: 'TEST000001-v1' };
    console.log(JSON.stringify(await selectionStep(grant, JSON.parse(readFileSync(0, 'utf8')))));
  }
} else {
  const day = '2026-12-26', asin = 'B000000001';
  const grant = { mode: 'authorized', check: () => true, batch: 'host', slots: 1, target: 1,
    day, deadline: Date.now() + 120000 };
  const step = (op, args, permit = grant) => selectionStep(permit, { op, ...args });
  const access = { region: 'NA', method: 'GET', endpoint: 'listingsRestrictions_getListingsRestrictions',
    parameters: { asin, marketplaceIds: ['ATVPDKIKX0DER'], conditionType: 'new_new' } };
  const peer = 'B900000001';
  let diagnostic, ordinary;
  {
    using seed = memoryLedger();
    markSchemaCurrent(seed, SELECTION_SCHEMA);
    diagnostic = { ...diagnosticFixture(seed, new Date().toISOString().slice(0, 10)), check: () => true };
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
    await backup(seed, ledger);
  }
  let calls = 0;
  const sent = Promise.withResolvers();
  globalThis.connect = async ([provider]) => {
    assert.equal(provider, 'sp_api');
    return { validate() {}, close() {}, callTool(tool, params, { beforeSend }) {
      beforeSend();
      assert.equal(tool, 'sp_api_read_only');
      assert.equal(params.parameters.sellerId, 'fixture');
      assert.equal(params.marketplace, undefined);
      calls++;
      return sent.promise;
    } };
  };
  const diagnose = () => step('diagnose', {}, diagnostic);
  await assert.rejects(step('diagnose', { diagnostic: diagnostic.diagnostic }), /诊断/);
  await assert.rejects(step('diagnose', { params: {} }, diagnostic), /诊断/);
  const once = diagnose();
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  await assert.rejects(diagnose(), /唯一原件/);
  sent.resolve({ restrictions: [] });
  assert.equal((await once).result, 'clear');
  await assert.rejects(diagnose(), /唯一原件/);
  assert.equal(calls, 1);
  assert.equal(existsSync(progress), false);
  const api = (params) => ({ provider: 'sp_api', tool: 'sp_api_read_only', params });
  const start = await step('start');
  const page = await step('observe', { question: start.question, route: 1 });
  const selected = await step('compare', { question: page.question, shown: [asin], selected: [asin], reason: 'tray' });
  const ready = await step('identify', { question: selected.question, asin });
  const query = (plan, ...requests) => ({ question: plan.question,
    items: requests.map((request) => ({ asin, cardQuestion: plan.tasks[0].question, request })) });
  assert.equal((await step('reads', query(ready, api(access))))[0].access, 'clear');
  const spec = await step('status');
  const identified = await step('answer', { asin, question: spec.question, answer: {
    id: spec.tasks[0].id, question: spec.tasks[0].question, text: 'tray', description: 'tray',
    buyerNeed: 'carry drinks', core: 'tray with rim',
    components: [{ id: 'tray', perSet: 1 }], reason: 'one',
  } });
  const draw = await step('answer', { asin, question: identified.question, answer: {
    id: identified.tasks[0].id, question: identified.tasks[0].question, pages: [ordinary], packaging: [],
    comparables: [{ asin: peer, tier: 'direct', reason: 'same set' }], reason: 'same use',
  } });
  let histories = 0;
  globalThis.connect = async ([provider], _, { beforeSellerSend }) => {
    assert.equal(provider, 'sellersprite');
    return { supports: () => true, validate() {}, close() {}, callTool(tool, params, { beforeSend }) {
      beforeSellerSend();
      beforeSend();
      assert.equal(tool, 'keepa_trend');
      assert.equal(params.asin, peer);
      histories++;
      return { asin: peer, ts: ['2026-11-15', day].map((v) => Date.parse(v) / 1000),
        series: { buybox: [19.99, 19.99] }, billing: { chargedUnits: 1 } };
    } };
  };
  const history = (p) => step('read', { asin, question: p.question, cardQuestion: p.tasks[0].question,
    request: { provider: 'sellersprite', tool: 'keepa_trend', params: { asin: peer, marketplace: 'US' } } });
  const single = await history(draw);
  const plan = await step('status');
  assert.equal(plan.pendingRequests.length, 0);
  assert.equal(single.status, 'reuse');
  assert.equal((await history(plan)).id, single.id);
  assert.equal(histories, 1);
  const catalog = (id) => api({ region: 'NA', endpoint: 'catalogItems_getCatalogItem',
    parameters: { asin: id, marketplaceIds: ['ATVPDKIKX0DER'] } });
  const demand = (categoryId) => ({ provider: 'sellersprite', tool: 'category_demand_report',
    params: { categoryId, days: 365, marketplace: 'US' } });
  const opens = [], sends = [], closes = [];
  let fail = false, available = Promise.withResolvers(), drain = Promise.withResolvers();
  globalThis.connect = async ([provider]) => {
    opens.push(provider);
    return { supports: () => true, validate() {},
      async callTool(tool, params, { beforeSend }) {
        beforeSend();
        sends.push(provider);
        if (provider === 'sellersprite') {
          await available.promise;
          return { ...params, billing: { chargedUnits: 1 } };
        }
        return fail ? { content: [{ type: 'text', text: '# SP-API Error\n### Error\nECONNRESET' }] } :
          { asin: params.parameters.asin, attributes: {} };
      },
      async close() {
        if (provider === 'sp_api') await drain.promise;
        closes.push(provider);
      },
    };
  };
  const requests = [demand('12:34'), catalog(asin), demand('12:35'), demand('12:34')];
  const work = step('reads', query(plan, ...requests));
  await new Promise(setImmediate);
  assert.deepEqual(sends, ['sellersprite', 'sp_api']);
  assert.equal((await step('status')).pendingRequests.length, 1);
  available.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(closes, ['sellersprite']);
  drain.resolve();
  const rows = await work;
  assert.deepEqual(rows.map((r) => r.status), Array(4).fill('reuse'));
  assert.deepEqual(closes, opens);
  assert.equal(rows[0].id, rows[3].id);
  assert.equal(sends.length, 3);
  const again = await step('status');
  assert.deepEqual((await step('reads', query(again, ...requests))).map((r) => r.id), rows.map((r) => r.id));
  assert.deepEqual(opens, ['sellersprite', 'sp_api']);

  fail = true;
  available = Promise.withResolvers();
  const failing = step('reads', query(again, demand('12:36'), catalog('B000000002'), demand('12:37'), catalog('B000000003')));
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
  await assert.rejects(step('close', { question: closed.question, reason: 'bypass' }), /中止/);
  await assert.rejects(step('start', {}, { ...next, check: () => false }), /授权/);
  using db = new DatabaseSync(progress);
  const original = () => db.prepare("SELECT state FROM rehearsals WHERE id='host'").get().state;
  const frozen = original();
  assert.equal(JSON.parse(frozen).spans.filter((s) => s.kind === 'api').length, 6);
  assert.equal(db.prepare('SELECT count(*) n FROM rehearsals').get().n, 1);
  assert.partialDeepStrictEqual(await step('start', {}, next), {
    batch: 'next', action: 'compare', tasks: [], reads: 0, choices: [{ row: { asin }, status: 'waiting' }],
  });
  assert.equal(original(), frozen);
  assert.equal((await step('status')).aborted.receipt, receipt);
  assert.equal(sends.length, 5);
}
