import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from './receipts.mjs';
import { pool, applyStops, observe, opportunities, purchase, classification, shortlist, compare, reserve } from './pool.mjs';

const row = (i) => ({
  asin: 'B' + String(i).padStart(9, '0'),
  title: 'pair of panels ' + i,
  sku: 'pair',
  monthlySales: 1,
  monthlySalesScope: 'representative_variant',
  bestSellingVariant: true,
  price: 29.99,
});
const scope = { batch: 'new' };
const add = (p, i, opts = {}) =>
  observe(p, { ...scope, route: 1, rows: [row(i)], ref: { hash: String(i) }, at: i, ...opts });
const shown = (p) => shortlist(p, scope).map((item) => item.row.asin);

test('only relevant semantic changes produce a new classification, even across routes', () => {
  const p = pool();
  const original = [row(1), { keyword: ' panels ', context: 'wood' }];
  const changed = [
    { ...row(1), price: 60, monthlySales: 50 },
    { keyword: 'Panels', context: 'wood', rank: 1 },
  ];
  const keys = classification([...original, ...changed], p.classes);
  assert.equal(keys.length, 2);
  p.classes[keys[0].key] = { pending: 1 };
  p.classes[keys[1].key] = { use: 'unknown' };
  assert.equal(classification(changed, p.classes).length, 0);
  assert.equal(
    classification(
      [
        { ...row(1), sku: 'set of four' },
        { keyword: 'panels', context: 'solar' },
      ],
      p.classes
    ).length,
    2
  );
  assert.ok(!purchase({ ...row(1), monthlySales: 0 }));
  assert.ok(!purchase({ ...row(1), monthlySalesScope: 'parent' }));
  assert.ok(!purchase({ ...row(1), price: 29.98 }));
  assert.ok(purchase({ ...row(1), monthlySales: null, conversion: { asin: row(1).asin, share: 0.01, ref: 1 } }));
});

test('same need counts once, unknown and different kits remain, historical stops never seed a pool', () => {
  const p = pool();
  const stops = [
    { asin: row(5).asin, reason: 'delivered' },
    { asin: row(6).asin, reason: 'paused_external' },
  ];
  assert.deepEqual(shown(p), []);
  const decisions = {};
  for (const i of [1, 2, 3])
    decisions[row(i).asin] = { quote: 'panels', unit: 'pack', opportunity: i < 3 ? 'two' : 'four', reason: 'package count' };
  observe(
    p,
    {
      ...scope,
      route: 1,
      ref: { hash: 'a' },
      rows: [1, 2, 3, 4, 5, 6].map(row),
      at: 1,
      decisions,
    },
    stops
  );
  add(p, 2, { route: 5 });
  assert.equal(p.items[row(2).asin].sources.length, 2);
  assert.equal(shown(p).length, 3);
  assert.ok(shown(p).includes(row(1).asin));
  p.classes[p.items[row(1).asin].fingerprint] = { use: 'unconfirmed' };
  assert.ok(shortlist(p, scope).every((r) => !('classification' in r)));
  assert.equal(shortlist(p, { ...scope, prefer: (r) => r.asin === row(2).asin })[0].row.asin, row(2).asin);
  assert.equal(shown(p)[0], row(1).asin);
  assert.throws(() => add(p, 7, { decisions: { [row(7).asin]: { exclude: '服装', quote: 'shirt', reason: 'text' } } }));
  assert.equal(shortlist(p, { ...scope, permit: (r) => r.asin === row(2).asin }).length, 1);
});

test('five routes, cross-batch 2+3, unused slots and an actual comparison', () => {
  const p = pool();
  for (let i = 1; i <= 14; i++) add(p, i, { batch: 'old' });
  const chosen = [row(1).asin];
  compare(
    p,
    { batch: 'old' },
    {
      shown: shown(p),
      selected: chosen,
      backup: [row(9).asin, row(10).asin],
      slots: 1,
      at: 20,
      reason: 'lower ratings',
    }
  );
  add(p, 9, { at: 21, route: 3 });
  for (let i = 21; i <= 32; i++) add(p, i, { route: i < 29 ? 1 : i - 27 });
  const ids = shown(p);
  assert.deepEqual(
    ids,
    [21, 29, 30, 31, 32, 9, 10, 11, 12, 13].map((i) => row(i).asin)
  );
  assert.deepEqual(shown(p), ids);
  assert.equal(p.groups[row(9).asin].compared, 20);
  compare(p, scope, { shown: ids, selected: [ids[0]], backup: [ids[5]], slots: 1, at: 40, reason: 'different uses' });
  assert.equal(p.groups[row(9).asin].recommended, false);
  assert.equal(p.groups[row(9).asin].shown, 2);
  assert.equal(p.groups[row(9).asin].backups, 1);
  assert.equal(p.groups[ids[0]].selected, 1);
  assert.ok(!shown(p).includes(ids[0]));
  assert.equal(shortlist(p, { ...scope, onlyNew: true }).length, 10);
});

test('an old sighting is not a ban, a deferred kit with no ASIN is held, alternatives never duplicate a preview', () => {
  const list = pool(),
    same = 'same';
  const decisions = Object.fromEntries(
    [1, 2].map((i) => [row(i).asin, { quote: 'pair', reason: 'only colour', opportunity: same, unit: 'pair' }])
  );
  decisions[row(3).asin] = { match: 'held-kit' };
  observe(
    list,
    {
      ...scope,
      route: 3,
      at: 1,
      ref: { hash: 'original', day: '2026-12-24' },
      decisions,
      rows: [{ ...row(1), sellerId: 'seller' }, row(2), row(3)],
    },
    [{ hash: 'held-kit', reason: 'paused_external' }]
  );
  assert.deepEqual(shown(list), [row(1).asin]);
  add(list, 1, { ref: { hash: 'latest', day: '2026-12-24' } });
  assert.equal(list.items[row(1).asin].row.sellerId, 'seller');
  for (const status of ['preview', 'registered']) {
    list.items[row(1).asin].status = status;
    assert.deepEqual(shown(list), []);
  }
});

test('a shop mismatch stays an independent lead and cannot reserve the second route', () => {
  const list = pool();
  add(list, 1, { route: 2, independent: [row(1).asin] });
  for (let i = 2; i <= 5; i++) add(list, i, { route: i });
  add(list, 2, { route: 1 });
  add(list, 6, { route: 1 });
  assert.equal(list.items[row(1).asin].sources[0].independent, true);
  assert.deepEqual(shown(list), [6, 2, 3, 4, 5, 1].map((i) => row(i).asin));
});

test('one storage basket cannot occupy the same seat when new candidates are waiting', () => {
  const list = pool();
  add(list, 1, { route: 5, rows: [{ ...row(1), title: 'storage basket' }] });
  for (let i = 2; i <= 27; i++) add(list, i);
  const ids = shown(list);
  assert.ok(ids.includes(row(1).asin));
  const unavailable = { shown: ids, selected: [], backup: [ids[0]], slots: 1, at: 30, reason: 'no evidence' };
  assert.throws(() => compare(list, scope, unavailable));
  assert.deepEqual(shown(list), ids);
  compare(list, scope, { ...unavailable, backup: [] });
  assert.equal(shown(list).length, 10);
  assert.ok(!shown(list).some((id) => ids.includes(id)));
  assert.throws(() => compare(list, scope, { ...unavailable, backup: [] }));
  for (const n of [10, 7]) {
    assert.equal(shown(list).length, n);
    compare(list, scope, { ...unavailable, shown: shown(list), backup: [] });
  }
  assert.deepEqual(shown(list), []);
  assert.equal(Object.keys(list.items).length, 27);
  assert.equal(opportunities(list, scope).length, 0);
  assert.equal(opportunities(list, { ...scope, slots: 0 }).length, 0);
  assert.equal(opportunities(list, { ...scope, slots: 2 }).length, 27);
  assert.equal(shortlist(list, { ...scope, slots: 2 }).length, 10);
  add(list, 1, { route: 4, rows: [{ ...row(1), title: 'storage basket' }] });
  assert.deepEqual(shown(list), []);
  add(list, 1, { ref: { hash: 'changed' }, rows: [{ ...row(1), title: 'storage basket', price: 48 }] });
  assert.deepEqual(shown(list), [row(1).asin]);
  assert.equal(shortlist(list, { batch: 'later' }).length, 10);
});

test('repeated single-route observations wait behind not-yet-compared opportunities after a real pick', () => {
  const list = pool();
  for (let i = 1; i <= 30; i++) add(list, i, { route: i === 1 ? 5 : 3 });
  const seen = new Set();
  for (let i = 0; i < 3; i++) {
    const ids = shown(list);
    assert.equal(ids.length, 10);
    for (const id of ids) seen.add(id);
    compare(list, scope, { shown: ids, selected: [ids[0]], slots: 1, at: 40 + i, reason: 'new demand' });
  }
  assert.equal(seen.size, 30);
  assert.equal(opportunities(list, scope).length, 30);
});

test('a mixed second slate fills vacancies after rotation without adding seats', () => {
  const list = pool();
  for (let i = 1; i <= 18; i++) add(list, i, { batch: i <= 7 ? 'old' : 'new' });
  const first = shown(list);
  compare(list, scope, { shown: first, selected: [first[0]], slots: 1, at: 30, reason: 'first' });
  const next = shown(list);
  assert.equal(next.length, 10);
  assert.equal(new Set([...first, ...next]).size, 18);
});

test('新旧互补先于普通复看，久候的旧款交错搜索词和来源页，无位候补只优先一次', () => {
  const list = pool();
  const pages = [
    [1, 12, 'duffel bag'], [13, 24, ' Duffel Bag '], [25, 31, 'basket'], [32, 35, 'holder'],
  ];
  for (const [start, end, keyword] of pages) add(list, start, {
    batch: 'old', keyword, rows: Array.from({ length: end - start + 1 }, (_, i) => row(start + i)),
  });
  for (let i = 36; i <= 40; i++) add(list, i);
  const first = shown(list);
  assert.deepEqual(first, [36, 37, 38, 39, 40, 1, 25, 32, 13, 26].map((i) => row(i).asin));
  const pick = (ids, at, backup = []) => compare(list, scope, {
    shown: ids, selected: [ids.at(-1)], slots: 1, at, reason: 'different use', backup,
  });
  const spare = row(1).asin;
  pick(first, 41, [spare]);
  const second = shown(list);
  assert.equal(second[0], spare);
  assert.deepEqual(shown(list), second);
  assert.ok(shortlist(list, scope).every((item) => item.first === 'old'));
  pick(second, 42, [spare]);
  assert.equal(list.groups[spare].recommended, false);
  const third = shown(list);
  assert.deepEqual(third.filter((id) => first.includes(id) || second.includes(id)), []);
  pick(third, 43);
  const fourth = shown(list);
  pick(fourth, 44);
  assert.equal(new Set([...first, ...second, ...third, ...fourth, ...shown(list)]).size, 40);
  assert.equal(shown(list).length, 10);
});

test('same volume, different sale units, colour variants and replacement of a blocked representative', () => {
  const list = pool();
  const rows = ['blue', 'black', 'black'].map((colour, i) => ({
    ...row(i), title: '120 L basket ' + colour, parent: 'B000000888', sku: i === 2 ? 'two pack' : 'single',
  }));
  const decisions = Object.fromEntries(rows.map(({ asin, sku }) => [asin,
    { quote: '120 L basket', reason: 'different set cost or only colour', opportunity: 'basket', unit: sku }]));
  observe(list, { ...scope, rows, route: 3, ref: { hash: 'original' }, at: 1, decisions });
  assert.deepEqual(shown(list), [rows[0].asin]);
  assert.equal(opportunities(list, scope).length, 2);
  compare(list, scope, { shown: shown(list), selected: [rows[0].asin], slots: 1, at: 10, reason: 'first basket' });
  assert.equal(opportunities(list, scope).length, 2);
  assert.deepEqual(shown(list), [rows[2].asin]);
  list.items[rows[0].asin].status = 'blocked';
  assert.equal(opportunities(list, scope).length, 2);
  const pair = { shown: shown(list), selected: [rows[2].asin], slots: 1, at: 12, reason: 'potentially distinct' };
  assert.throws(() => compare(list, scope, pair), /实质差异/);
  assert.throws(() => compare(list, scope, { ...pair, distinct: { [rows[2].asin]:
    { quote: rows[2].asin, reason: 'new link' } } }), /实质差异/);
  compare(list, scope, { ...pair, distinct: { [rows[2].asin]: { quote: 'two pack', reason: 'separate economics' } } });
  assert.deepEqual(shown(list), [rows[1].asin]);
});

test('an unverified size rotates without inheriting a delivery, an exact historical match still stops', () => {
  const list = pool();
  const [small, large, relisted] = [24, 32, 33].map((n) => ({
    ...row(n), title: 'magnetic tumbler ' + (n === 32 ? 32 : 24) + 'oz', parent: 'P' + n,
  }));
  const rows = [small, large, relisted];
  const opportunity = 'magnetic tumbler';
  const legacy = digest(['need', opportunity]);
  const decisions = Object.fromEntries(rows.map(({ asin }) => [asin, { opportunity, quote: 'magnetic', reason: 'same use' }]));
  observe(list, { ...scope, rows, decisions, route: 5, at: 1, ref: { hash: 'initial' } });
  assert.equal(opportunities(list, scope).length, 1);
  const pass = () => compare(list, scope, { shown: shown(list), slots: 1, selected: [], at: 2, reason: 'not now' });
  pass();
  assert.deepEqual(shown(list), [large.asin]);
  pass(); pass();
  assert.deepEqual(shown(list), []);
  // Recreate the predecessor's broad key and inherited holds.
  list.groups[legacy] = { first: 'old', entered: 1, last: { asin: small.asin } };
  for (const item of Object.values(list.items)) {
    Object.assign(item, { key: legacy, first: 'old', hold: 'delivered' });
    delete item.display;
    delete item.last;
  }
  list.items[small.asin].status = 'registered';
  list.items[relisted.asin].match = { match: 'delivered-kit' };
  applyStops(list, [{ asin: small.asin, opportunity: legacy, reason: 'delivered', hash: 'delivered-kit' }]);
  assert.deepEqual(shown(list), [large.asin]);
  assert.equal(shortlist(list, scope)[0].related.length, 2);
  assert.equal(opportunities(list, { ...scope, onlyNew: true }).length, 0);
  assert.equal(list.items[relisted.asin].hold, 'delivered');
});

test('reserve credits previews once, caps optional expansion and reopens only on an actual crossing', () => {
  const count = (n, options = {}) =>
    reserve({
      target: 5,
      firstDone: true,
      opportunities: Array.from({ length: n }, (_, key) => ({ key })),
      ...options,
    });
  assert.equal(count(9, { firstDone: false }).canRefill, false);
  assert.equal(count(9).canRefill, true);
  assert.equal(count(10).canRefill, false);
  assert.equal(count(20).optional, false);
  const used = { used: true, threshold: 10 };
  const before = count(10, { refill: used, before: count(9), observed: true });
  const { refill } = before;
  assert.equal(count(9, { refill, before }).canRefill, false);
  assert.equal(count(9, { refill, before, consumed: 0 }).canRefill, false);
  assert.equal(count(9, { refill, before, consumed: 9 }).canRefill, true);
  const invalidated = count(9, { refill, before });
  const unchanged = count(10, { before: invalidated, refill: invalidated.refill });
  assert.equal(count(9, { before: unchanged, refill: unchanged.refill, consumed: 9 }).canRefill, false);
  const resumed = count(10, { before: count(9), refill: used });
  assert.equal(count(9, { before: resumed, refill: resumed.refill, consumed: 9 }).canRefill, false);
  const preview = count(9, { refill: used, before: count(9), previews: [8] });
  assert.equal(count(9, { before: preview, refill: preview.refill }).canRefill, false);
  const withdrawn = count(9, { before: preview, refill: preview.refill, consumed: 9 });
  assert.equal(withdrawn.canRefill, false);
  assert.equal(count(9, { before: withdrawn, refill: withdrawn.refill, consumed: 9 }).canRefill, false);
  const full = count(4, { previews: [4, 5, 6, 7], refill: { used: true, round: 'gap-9' } });
  assert.deepEqual([full.remaining, full.available, full.optional], [1, 4, false]);
  const expired = count(4, { previews: [4, 5], before: full, refill: full.refill });
  assert.deepEqual([expired.remaining, expired.available, expired.optional, expired.canRefill], [3, 4, true, false]);
  assert.equal(expired.refill.round, 'gap-9');
  assert.equal(count(8, { before: count(9), refill, consumed: 8 }).canRefill, false);
  const result = count(8, { registered: [1], previews: [1] });
  assert.deepEqual([result.available, result.remaining], [7, 4]);
});
