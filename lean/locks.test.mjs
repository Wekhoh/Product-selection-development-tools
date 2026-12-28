import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryLedger as fixture, saveReceipt } from './ledger.fixture.mjs';
import { digest } from './receipts.mjs';
import { pending, lookup } from './locks.mjs';

const day = '2026-12-26';
const request = {
  provider: 'sellersprite',
  tool: 'asin_list',
  day,
  params: { keyword: 'test product', page: { cursor: 0, size: 100 } },
};
const normalized = { marketplace: 'US', keyword: 'test product', page: { cursor: '0', size: 100 } };
function add(
  db,
  { provider = 'sellersprite', tool = 'asin_list', params = normalized, body = { items: [] }, ...extra } = {}
) {
  return saveReceipt(db, day, tool, params, body, {
    provider,
    logical_request_key: 'legacy',
    semantic_lock_key: 'legacy',
    ...extra,
  });
}

test('SIF permanent lock survives default page size, normalized spelling and connector aliases', () => {
  using db = fixture();
  const provider = 'sif',
    tool = 'ops_get_listing_keyword_distribution';
  const core = {
    asin: 'B9SYNTH101',
    marketplace: 'US',
    window_type: 'latelyday',
    window_value: '30',
    dimension: 'asin',
    page_num: 1,
    show_type: 1,
  };
  const params = { ...core, page_size: 100 };
  const id = add(db, {
    provider,
    tool,
    params,
    mode: 'historical_replay',
    status: 'permanently_locked',
    semantic_lock_key: digest({ provider, canonical_tool: tool, core }),
    unknown_reserved_sif_units: 2,
  });
  const check = (params) =>
    lookup(db, { provider, tool: 'mcp__codex_apps__sif_mcp_' + tool, params, day: '2027-01-01' });
  for (const value of [
    params,
    { asin: core.asin, lastDays: 30 },
    { request: { asin: 'b9synth101', timePieceValue: 30, pageSize: 50, country: 'us', returnFields: ['title'] } },
  ])
    assert.deepEqual(check(value), { status: 'held', id });
  assert.equal(check({ ...params, page_num: 2 }).status, 'absent');
  assert.equal(check({ ...params, window_value: '7' }).status, 'absent');
});

test('reuse requires a matching observation, exact fields and verifiable original', () => {
  using db = fixture();
  const id = add(db);
  const check = () =>
    lookup(db, {
      ...request,
      tool: 'mcp__codex_apps__sellersprite_mcp_v2_asin_list',
      params: { request: { keyword: ' test  product ', page: { cursor: 0, size: 100 } } },
    });
  assert.deepEqual(check(), { status: 'reuse', id });
  assert.equal(lookup(db, { ...request, day: '2026-12-27' }).status, 'absent');
  assert.equal(lookup(db, { ...request, params: { ...normalized, includeFields: ['title'] } }).status, 'absent');
  db.exec("UPDATE api_request_ledger SET response_payload_json='{}'");
  assert.deepEqual(check(), { status: 'held', id });
});

test('active, uncertain and permanent holds outrank completed data across days and page sizes', () => {
  for (const status of ['reserved', 'in_flight', 'unknown_needs_reconciliation', 'permanently_locked']) {
    using db = fixture();
    const id = add(db, {
      status,
      observation_cutoff_date: '2026-11-15',
      params: { ...normalized, page: { cursor: '0', size: 25 }, includefields: ['title'] },
    });
    add(db);
    assert.deepEqual(lookup(db, request), { status: 'held', id });
    assert.equal(lookup(db, { ...request, params: { ...normalized, page: { cursor: 25 } } }).status, 'absent');
  }
});

test('offline authorization, pauses and net balances count completed unknowns and in-flight estimates once', () => {
  using db = fixture();
  const check = (authorized, units) => lookup(db, { ...request, authorized, units });
  assert.equal(check(true, 1).status, 'paused');
  const id = add(db, { tool: 'quota_remaining', params: {}, body: { remainingUnits: 12 } });
  add(db, { tool: 'asin_detail', unknown_reserved_ss_mcp_units: 3, billing_status: 'unknown_not_exposed' });
  add(db, { tool: 'asin_detail', status: 'reserved', estimated_ss_mcp_units: 2 });
  add(db, { tool: 'keepa_trend', ss_mcp_units: 1 });
  db.exec("INSERT INTO openai_request_ledger(status,logical_request_id) VALUES ('pending_recovery','prior')");
  const before = db.prepare('SELECT total_changes() AS n').get();
  const summary = pending(db);
  assert.deepEqual(summary.sellersprite, { id, day, remaining: 12, held: 5, spent: 1, net: 6 });
  assert.equal(summary.sif.net, null);
  assert.equal(summary.held, 1);
  assert.equal(summary.modelHolds, 1);
  assert.equal(check(false, 1).status, 'paused');
  assert.equal(check(true, 7).status, 'paused');
  assert.equal(check(true, 6).status, 'absent');
  assert.deepEqual(db.prepare('SELECT total_changes() AS n').get(), before);
  db.exec("INSERT INTO queue_state VALUES ('paused')");
  assert.equal(lookup(db, request).status, 'paused');
  assert.equal(check(true, 1).status, 'paused');
});

test('reservations spanning a balance read still cost quota when they finish, including late settlements', () => {
  for (const [provider, tool, field, units] of [
    ['sellersprite', 'quota_remaining', 'remainingUnits', 'ss_mcp_units'],
    ['sif', 'query_quota', 'remainingTotal', 'sif_units'],
  ]) {
    using db = fixture();
    const earlier = day + 'T00:00:00.000Z';
    const observed = day + 'T00:01:00.000Z';
    const later = day + 'T00:02:00.000Z';
    const business = { provider, tool: 'other_read', created_at: earlier, observation_cutoff_date: '2026-12-25' };
    add(db, { ...business, finished_at: earlier, updated_at: earlier, [units]: 7 });
    const active = add(db, { ...business, status: 'in_flight', ['estimated_' + units]: 1 });
    const id = add(db, { provider, tool, created_at: observed, finished_at: observed, body: { [field]: 10 } });
    const summary = () => pending(db)[provider];
    assert.deepEqual(summary(), { id, day, remaining: 10, held: 1, spent: 0, net: 9 });
    db.prepare(
      `UPDATE api_request_ledger SET status='completed', ${units}=1, finished_at=?, updated_at=? WHERE rowid=?`
    ).run(later, later, active);
    assert.deepEqual(summary(), { id, day, remaining: 10, held: 0, spent: 1, net: 9 });
    assert.equal(lookup(db, { ...request, provider, authorized: true, units: 10 }).status, 'paused');
    assert.equal(lookup(db, { ...request, provider, authorized: true, units: 9 }).status, 'absent');
    // A later reconciliation updates updated_at, preserving the earlier finished_at.
    db.prepare('UPDATE api_request_ledger SET finished_at=? WHERE rowid=?').run(earlier, active);
    assert.equal(summary().net, 9);
  }
});
