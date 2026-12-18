import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as spApi from '../src/adapters/sp-api.mjs';
import { parseMcpReceiptText } from '../src/adapters/mcp-envelope.mjs';
import { spApiObservationSpec, validateProviderCall } from '../src/provider-guards.mjs';
import { executeProviderLookup } from '../src/provider-lookups.mjs';
import { assertNoRawPii } from '../src/contracts.mjs';
import { selectionRunStatus } from '../src/cli/selection-run.mjs';
import { openOpenAiBudgetLedger } from '../src/openai/budget-ledger.mjs';
import { openSelectionStore } from '../src/store.mjs';
import { sha256Hex } from '../src/utils/objects.mjs';
import { makeActivatedTestBudgetDb, withTempDirAsync } from './helpers/test-fixtures.mjs';

const scope = { account_scope: 'offline', observation_cutoff_date: '2026-12-03', marketplace: 'US' };

test('overlapping same-day Keepa reads join the original reservation and replay immediately from SQLite', async t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  const spec = { ...scope, provider: 'sellersprite', tool_name: 'keepa_info', params: { asin: 'B0SYNPEER1' } };
  const reply = Promise.withResolvers();
  let calls = 0;
  const transport = () => { calls++; return reply.promise; };
  const a = executeProviderLookup(store, spec, transport);
  const b = executeProviderLookup(store, { ...spec, params: { asin: 'b0synpeer1', country: 'US' } }, transport);
  reply.resolve({ data: { price: 49.99 } });
  const [first, second] = await Promise.all([a, b]);
  assert.equal(second.completed, true);
  assert.deepEqual(second.payload, first.payload);
  assert.equal(second.attempt_id, first.attempt_id);
  assert.equal((await executeProviderLookup(store, spec, transport)).reused, true);
  assert.equal(calls, 1);
});

test('SP-API Markdown receipts expose the JSON in the Response Body section', () => {
  const body = { payload: { FeesEstimateResult: { Status: 'Success', TotalFeesEstimate: { Amount: 4.25 } } } };
  const text = [
    '## SP-API response', '### Request Body', '```json', '{"request":true}', '```',
    '### Response Body', '```json', JSON.stringify(body, null, 2), '```', '### Response Headers',
  ].join('\r\n');
  assert.deepEqual(parseMcpReceiptText(text, 'fees.md'), body);
  for (const invalid of [
    text.replace('### Response Body', '### Request Example'),
    text.replace(JSON.stringify(body, null, 2), '{"payload":}'),
    text.slice(0, text.lastIndexOf('```')),
  ]) {
    assert.throws(() => parseMcpReceiptText(invalid, 'fees.md'), /Invalid JSON receipt fees\.md/);
  }
});

test('wrapped listingsRestrictions Markdown retains the requested ASIN and the NOT_ELIGIBLE reason', () => {
  const asin = 'B0SYNBOUND';
  const markdown = [
    'GET /listings/2021-08-01/restrictions?asin=' + asin + '&marketplaceIds=ATVPDKIKX0DER',
    '### Response Body', '```json', JSON.stringify({ restrictions: [{ marketplaceId: 'ATVPDKIKX0DER',
      reasons: [{ reasonCode: 'NOT_ELIGIBLE', message: 'Approval to list this product is required.' }] }] }), '```',
  ].join('\n');
  const blocks = [{ type: 'text', text: markdown }];
  for (const original of [blocks, { content: blocks }, { content: blocks, asin }]) {
    const parsed = parseMcpReceiptText(JSON.stringify(original), 'restrictions.json');
    assert.equal(spApi.extractSpApiFinalistCalibration({ asin, restrictionsRaw: parsed }).restrictions.restriction_scope,
      'category_or_product_approval');
    assert.throws(() => spApi.extractSpApiFinalistCalibration({ asin: 'B0SYNOTHER', restrictionsRaw: original }), /ASIN/);
  }
  assert.throws(() => spApi.extractSpApiFinalistCalibration({ asin, restrictionsRaw: { asin: 'B0SYNOTHER', content: blocks } }), /ASIN/);
  const rows = { restrictions: [] };
  const restrictionScope = original => {
    const restrictionsRaw = parseMcpReceiptText(JSON.stringify(original), 'restrictions.json');
    return spApi.extractSpApiFinalistCalibration({ asin, restrictionsRaw }).restrictions.restriction_scope;
  };
  const empty = { type: 'text', text: JSON.stringify(rows) };
  const error = '# SP-API Request Error\n### Response Body\n```json\n' + empty.text + '\n```';
  for (const restrictionsRaw of [error, parseMcpReceiptText(error, 'restrictions.md')]) {
    assert.throws(() => spApi.extractSpApiFinalistCalibration({ asin, restrictionsRaw }), /upstream error/);
  }
  for (const wrap of [block => [block], block => ({ content: [block] })]) {
    assert.equal(restrictionScope(wrap(empty)), 'clear');
    assert.throws(() => restrictionScope(wrap({ ...empty, is_error: true })), /upstream error/);
    assert.throws(() => restrictionScope(wrap({ ...empty, isError: true })), /upstream error/);
    assert.throws(() => restrictionScope(wrap({ type: 'text', text: error })), /upstream error/);
  }
  for (const wrapper of [{ asin: 'B0SYNOTHER', data: rows }, { asin: 'B0SYNOTHER', structuredContent: { data: rows } },
    { asin, content: [{ type: 'text', text: JSON.stringify({ ...rows, asin: 'B0SYNOTHER' }) }] }]) {
    assert.throws(() => spApi.extractSpApiFinalistCalibration({ asin, restrictionsRaw: wrapper }), /ASIN/);
  }
  assert.throws(() => spApi.extractSpApiFinalistCalibration({ asin, restrictionsRaw: [{ type: 'text', text: 'Not a response body' }] }), /restrictions|JSON/i);
});

test('catalogue IDs survive the SellerSprite cache while contact fields and free text stay private', async t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  const id = '13861693011';
  const item = { nodeIdPath: '101:' + id, categoryId: Number(id), subcategories: [{ code: id }],
    productId: id, id, order_id: id, timestamp: Number(id) };
  const wrap = (row, truncated = false) => ({ content: [{ type: 'text',
    text: JSON.stringify({ items: [row], page: { hasMore: false, truncated }, billing: { chargedUnits: 1 } }) }] });
  const spec = { ...scope, provider: 'sellersprite', tool_name: 'asin_list', params: { keyword: 'synthetic kit' } };
  let requests = 0;
  const fetch = async () => { requests++; return wrap(item); };
  const first = await executeProviderLookup(store, spec, fetch);
  const repeat = await executeProviderLookup(store, spec, fetch);
  assert.equal(repeat.reused, true);
  assert.deepEqual(repeat.payload, first.payload);
  assert.equal(requests, 1);
  assert.equal(store.getAttempt(first.attempt_id).ss_mcp_units, 1);
  assert.equal(store.getAttempt(first.attempt_id).pagination_complete, 1);
  const partial = await executeProviderLookup(store, { ...spec, params: { keyword: 'partial kit' } }, async () => wrap(item, true));
  assert.equal(store.getAttempt(partial.attempt_id).pagination_complete, 0);
  for (const row of [{ ...item, phone: id }, { ...item, title: '联系人 ' + id }, { code: id }, { [id]: 'free text key' }]) {
    assert.throws(() => assertNoRawPii(wrap(row)), /unredacted PII/);
  }
});

test('selection status counts active requests in the current budget month', async () => {
  await withTempDirAsync('status-budget-', async dir => {
    const { dbPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
    const store = openSelectionStore(dbPath);
    try {
      const ledger = openOpenAiBudgetLedger(store, ledgerOpts);
      const reserve = logicalRequestId => ledger.reserveBillableRequest({ endpoint: '/v1/responses', model: 'gpt-6.1-terra',
        reservedCents: 1, payloadSha256: sha256Hex(logicalRequestId), logicalRequestId });
      reserve('in-progress');
      const outstanding = reserve('awaiting-recovery');
      ledger.markPendingRecovery(outstanding.attempt_id, { diagnosticReason: 'offline transport interruption' });
      const prior = reserve('previous-month');
      store.db.prepare("UPDATE openai_request_ledger SET month_utc='2020-01' WHERE attempt_id=?").run(prior.attempt_id);
      assert.equal(selectionRunStatus(store).openai.pending, 2);
    } finally { store.close(); }
  });
});

test('native SP-API calibration permits the five host operation IDs and caches a successful observation', async t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  const parameters = { asin: 'B0SYNPEER1', marketplaceIds: ['ATVPDKIKX0DER'] };
  for (const [endpoint, method, version] of [
    ['catalogItems_getCatalogItem', 'GET', '2022-04-01'],
    ['catalogItems_searchCatalogItems', 'GET', '2022-04-01'],
    ['productFees_getMyFeesEstimateForASIN', 'POST', 'v0'],
    ['productFees_getMyFeesEstimates', 'POST', 'v0'],
    ['listingsRestrictions_getListingsRestrictions', 'GET', '2021-08-01'],
  ]) {
    const spec = spApiObservationSpec({ ...scope, tool_name: 'sp_api_read_only', params: { endpoint, parameters } });
    assert.equal(spec.tool_version, version);
    assert.equal(spec.params.method, method);
    assert.equal(validateProviderCall('sp_api', spec.tool_name, spec.params).valid, true);
  }
  const spec = { ...scope, provider: 'sp_api', tool_name: 'sp_api_read_only', tool_version: '2022-04-01', params: { endpoint: 'catalogItems_getCatalogItem', method: 'GET', parameters } };
  let upstream = 0;
  const executor = async ({ attempt_id }) => {
    assert.equal(store.getAttempt(attempt_id).status, 'in_flight');
    ++upstream;
    return { payload: { asin: parameters.asin, dimensions: [] } };
  };
  const first = await store.executeGuardedRequest(spec, executor);
  const cached = await store.executeGuardedRequest({
    ...spec, form_id: 'another-card',
    tool_name: 'mcp__codex_apps__amz_spapi_sp_api_read_only',
    params: { parameters: { marketplaceIds: parameters.marketplaceIds, asin: parameters.asin.toLowerCase() }, endpoint: spec.params.endpoint },
  }, executor);
  assert.equal(cached.attempt_id, first.attempt_id);
  assert.deepEqual(cached.payload, first.payload);
  assert.equal(cached.reused, true);
  assert.equal(upstream, 1);
  for (const svc of [
    { endpoint: 'productFees_getMyFeesEstimateForSKU' },
    { endpoint: '/catalog/2026-12-03/items/B0SYNPEER1' },
    { endpoint: 'listingsItems_putListingsItem', method: 'PUT' },
    { endpoint: 'catalogItems_getCatalogItem', method: 'POST' },
  ]) {
    await assert.rejects(store.executeGuardedRequest({ ...spec, params: svc }, executor));
  }
  assert.equal(validateProviderCall('sp_api', 'sp_api_execute', { method: 'GET', path: '/catalog/guessed/items/B0SYNPEER1' }).valid, false);
  assert.equal(upstream, 1);
});

test('a daily Keepa lookup accounts for the measured SellerSprite deduction and serves duplicates for free', async t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  const spec = { ...scope, provider: 'sellersprite', tool_name: 'keepa_info', params: { asin: 'B0SYNPEER1' } };
  let upstream = 0;
  const executor = async () => {
    ++upstream;
    return { payload: { data: { asin: 'B0SYNPEER1' }, billing: { remainingUnits: 117 } }, remaining_units_before: 119 };
  };
  const first = await store.executeGuardedRequest(spec, executor);
  const cached = await store.executeGuardedRequest({ ...spec, params: { asin: 'b0synpeer1', country: 'US' } }, executor);
  assert.equal(store.getAttempt(first.attempt_id).ss_mcp_units, 2);
  assert.equal(cached.reused, true);
  assert.equal(cached.attempt_id, first.attempt_id);
  assert.deepEqual(cached.payload, first.payload);
  assert.equal(upstream, 1);
  const noBill = await store.executeGuardedRequest({ ...spec, params: { asin: 'B0SYNPEER2' } }, async () => ({ payload: { data: { ok: true } } }));
  assert.equal(store.getAttempt(noBill.attempt_id).billing_status, 'unknown_not_exposed');
  const failed = await store.executeGuardedRequest({ ...spec, params: { asin: 'B0SYNPEER3' } }, async () => ({
    payload: { content: [{ type: 'text', text: '{"isError":true,"billing":{"chargedUnits":1}}' }] },
  }));
  assert.equal(failed.completed, false);
  assert.equal(store.getAttempt(failed.attempt_id).ss_mcp_units, 1);
});

test('an artifact-only lookup verifies the original receipt on cache hit and fences a damaged copy', async t => {
  const store = openSelectionStore(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'provider-cache-'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  const spec = { ...scope, provider: 'exa', tool_name: 'web_search_exa', params: { query: 'synthetic' }, artifact_base_dir: dir };
  const bytes = Buffer.from('{"results":["synthetic source"]}\n');
  writeFileSync(join(dir, 'lookup.json'), bytes);
  let calls = 0;
  const submit = async () => {
    ++calls;
    return { raw_artifact_path: 'lookup.json', payload_sha256: sha256Hex(bytes) };
  };
  await store.executeGuardedRequest(spec, submit);
  const cached = await store.executeGuardedRequest(spec, submit);
  assert.deepEqual(cached.payload, { results: ['synthetic source'] });
  writeFileSync(join(dir, 'lookup.json'), '{"results":["substitute"]}');
  const damaged = await store.executeGuardedRequest(spec, submit);
  assert.equal(damaged.completed, false);
  assert.equal(damaged.reused, false);
  assert.equal(damaged.allowed, false);
  assert.equal(calls, 1);
});

test('a native SIF receipt is reusable across cards, including a signed no-retry row', async t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  let calls = 0;
  const params = { asin: 'B0SYNPEER1', timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: true };
  const reservations = [];
  const spec = { ...scope, provider: 'sif', tool_name: 'ops_get_listing_traffic_overview', params,
    onReserved: attemptId => reservations.push(attemptId) };
  const call = async (tool, query, { attempt_id }) => {
    assert.equal(tool, spec.tool_name);
    assert.deepEqual(query, params);
    assert.equal(store.getAttempt(attempt_id).status, 'in_flight');
    assert.deepEqual(reservations, [attempt_id]);
    calls++;
    return { content: [{ type: 'text', text: '{"_quota":{"costThisCall":4},"data":{"seen":true}}' }] };
  };
  const first = await executeProviderLookup(store, spec, call);
  assert.equal(store.getAttempt(first.attempt_id).sif_units, 4);
  store.db.prepare('UPDATE api_request_ledger SET repeat_submission_allowed=0 WHERE attempt_id=?').run(first.attempt_id);
  const second = await executeProviderLookup(store, { ...spec, reuse_completed: false, form_id: 'second' }, call);
  assert.equal(second.reused, true);
  assert.equal(second.attempt_id, first.attempt_id);
  assert.deepEqual(reservations, [first.attempt_id]);
  assert.deepEqual(second.payload, first.payload);
  assert.equal(calls, 1);
});
