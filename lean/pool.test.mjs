import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from './receipts.mjs';
import { pool, applyStops, observe, opportunities, purchase, classification, shortlist, compare, reserve } from './pool.mjs';

const child = (i) => 'B' + String(i).padStart(9, '0');
const row = (i) => ({
  asin: child(i),
  title: 'pair of panels ' + i,
  sku: 'pair',
  monthlySales: 1,
  monthlySalesScope: 'representative_variant',
  bestSellingVariant: true,
  price: 29.99,
});
const scope = { batch: 'new' };
function add(list, i, { rows = [row(i)], ...options } = {}, stops) {
  observe(list, { ...scope, route: 1, rows, ref: { hash: String(i) }, at: i, ...options }, stops);
}
const shown = (p) => shortlist(p, scope).map((item) => item.row.asin);
function pick(list, ids, asin, at, { backup, batch = scope.batch } = {}) {
  compare(list, { batch }, { shown: ids, selected: [asin], slots: 1, at, backup, reason: 'new demand' });
}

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
  const different = [
    { ...row(1), sku: 'set of four' },
    { keyword: 'panels', context: 'solar' },
  ];
  assert.equal(classification(different, p.classes).length, 2);
  assert.ok(!purchase({ ...row(1), monthlySales: 0 }));
  assert.ok(!purchase({ ...row(1), monthlySalesScope: 'parent' }));
  assert.ok(!purchase({ ...row(1), price: 29.98 }));
  assert.ok(purchase({ ...row(1), monthlySales: null, conversion: { asin: child(1), share: 0.01, ref: 1 } }));
});

test('same need counts once, unknown and different kits remain, historical stops never seed a pool', () => {
  const p = pool();
  const stops = [
    { asin: child(5), reason: 'delivered' },
    { asin: child(6), reason: 'paused_external' },
  ];
  assert.deepEqual(shown(p), []);
  const decisions = {};
  for (const i of [1, 2, 3])
    decisions[child(i)] = { quote: 'panels', unit: 'pack', opportunity: i < 3 ? 'two' : 'four', reason: 'package count' };
  add(p, 1, { ref: { hash: 'a' }, rows: [1, 2, 3, 4, 5, 6].map(row), decisions }, stops);
  add(p, 2, { route: 5 });
  assert.equal(p.items[child(2)].sources.length, 2);
  assert.deepEqual(shown(p), [1, 3, 4].map(child));
  p.classes[p.items[child(1)].fingerprint] = { use: 'unconfirmed' };
  assert.ok(shortlist(p, scope).every((r) => !('classification' in r)));
  assert.equal(shortlist(p, { ...scope, prefer: (r) => r.asin === child(2) })[0].row.asin, child(2));
  assert.equal(shown(p)[0], child(1));
  assert.throws(() => add(p, 7, { decisions: { [child(7)]: { exclude: '服装', quote: 'shirt', reason: 'text' } } }));
  assert.equal(shortlist(p, { ...scope, permit: (r) => r.asin === child(2) }).length, 1);
});

test('five routes, cross-batch 2+3, unused slots and an actual comparison', () => {
  const p = pool();
  for (let i = 1; i <= 14; i++) add(p, i, { batch: 'old' });
  pick(p, shown(p), child(1), 20, { batch: 'old', backup: [child(9), child(10)] });
  add(p, 9, { at: 21, route: 3 });
  for (let i = 21; i <= 32; i++) add(p, i, { route: i < 29 ? 1 : i - 27 });
  const ids = shown(p);
  assert.deepEqual(ids, [21, 29, 30, 31, 32, 9, 10, 11, 12, 13].map(child));
  assert.deepEqual(shown(p), ids);
  assert.equal(p.groups[child(9)].compared, 20);
  pick(p, ids, ids[0], 40, { backup: [ids[5]] });
  assert.partialDeepStrictEqual(p.groups[child(9)], { recommended: false, shown: 2, backups: 1 });
  assert.equal(p.groups[ids[0]].selected, 1);
  assert.ok(!shown(p).includes(ids[0]));
  assert.equal(shortlist(p, { ...scope, onlyNew: true }).length, 10);
});

test('an old sighting is not a ban, a deferred kit with no ASIN is held, alternatives never duplicate a preview', () => {
  const list = pool();
  const same = { quote: 'pair', reason: 'only colour', opportunity: 'same', unit: 'pair' };
  const held = { hash: 'held-kit', reason: 'paused_external' };
  add(list, 1, {
    route: 3, ref: { hash: 'original', day: '2026-12-24' },
    decisions: { [child(1)]: same, [child(2)]: same, [child(3)]: { match: held.hash } },
    rows: [{ ...row(1), sellerId: 'seller' }, row(2), row(3)],
  }, [held]);
  assert.deepEqual(shown(list), [child(1)]);
  add(list, 1, { ref: { hash: 'latest', day: '2026-12-24' } });
  assert.equal(list.items[child(1)].row.sellerId, 'seller');
  for (const status of ['preview', 'registered']) {
    list.items[child(1)].status = status;
    assert.deepEqual(shown(list), []);
  }
});

test('a shop mismatch stays an independent lead and cannot reserve the second route', () => {
  const list = pool();
  add(list, 1, { route: 2, independent: [child(1)] });
  for (let i = 2; i <= 5; i++) add(list, i, { route: i });
  add(list, 2, { route: 1 });
  add(list, 6, { route: 1 });
  assert.equal(list.items[child(1)].sources[0].independent, true);
  assert.deepEqual(shown(list), [6, 2, 3, 4, 5, 1].map(child));
});

test('one storage basket cannot occupy the same seat when new candidates are waiting', () => {
  const list = pool();
  const basket = { ...row(1), title: 'storage basket' };
  add(list, 1, { route: 5, rows: [basket] });
  for (let i = 2; i <= 27; i++) add(list, i);
  const ids = shown(list);
  assert.ok(ids.includes(child(1)));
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
  add(list, 1, { route: 4, rows: [basket] });
  assert.deepEqual(shown(list), []);
  add(list, 1, { ref: { hash: 'changed' }, rows: [{ ...basket, price: 48 }] });
  assert.deepEqual(shown(list), [child(1)]);
  assert.equal(shortlist(list, { batch: 'later' }).length, 10);
});

for (const [mix, count, options] of [
  ['one sparse route', 30, i => ({ route: i === 1 ? 5 : 3 })],
  ['old and new', 18, i => ({ batch: i <= 7 ? 'old' : 'new' })],
]) {
  test(mix + ' fills each slate and shows all unseen opportunities before repeats', () => {
    const list = pool();
    for (let i = 1; i <= count; i++) add(list, i, options(i));
    const seen = new Set();
    for (let i = 0; i < Math.ceil(count / 10); i++) {
      const ids = shown(list);
      assert.equal(ids.length, 10);
      for (const id of ids) seen.add(id);
      assert.equal(seen.size, Math.min(count, (i + 1) * 10));
      pick(list, ids, ids[0], 40 + i);
    }
    assert.equal(opportunities(list, scope).length, count);
  });
}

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
  assert.deepEqual(first, [36, 37, 38, 39, 40, 1, 25, 32, 13, 26].map(child));
  const spare = child(1);
  pick(list, first, first.at(-1), 41, { backup: [spare] });
  const second = shown(list);
  assert.equal(second[0], spare);
  assert.deepEqual(shown(list), second);
  assert.ok(shortlist(list, scope).every((item) => item.first === 'old'));
  pick(list, second, second.at(-1), 42, { backup: [spare] });
  assert.equal(list.groups[spare].recommended, false);
  const third = shown(list);
  assert.deepEqual(third.filter((id) => first.includes(id) || second.includes(id)), []);
  pick(list, third, third.at(-1), 43);
  const fourth = shown(list);
  pick(list, fourth, fourth.at(-1), 44);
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
  add(list, 1, { rows, route: 3, ref: { hash: 'original' }, decisions });
  assert.deepEqual(shown(list), [rows[0].asin]);
  assert.equal(opportunities(list, scope).length, 2);
  pick(list, shown(list), rows[0].asin, 10);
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
  add(list, 1, { rows, decisions, route: 5, ref: { hash: 'initial' } });
  assert.equal(opportunities(list, scope).length, 1);
  const pass = () => compare(list, scope, { shown: shown(list), slots: 1, selected: [], at: 2, reason: 'not now' });
  pass();
  assert.deepEqual(shown(list), [large.asin]);
  pass();
  pass();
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
  const available = opportunities(list, scope);
  for (let i = 0; i < 2; i++) assert.equal(shortlist(list, scope, available)[0].related.length, 2);
  assert.equal(opportunities(list, { ...scope, onlyNew: true, permit: assert.fail }).length, 0);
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
  const after = (before, n, changes) => count(n, { before, refill: before.refill, ...changes });
  assert.equal(count(9, { firstDone: false }).canRefill, false);
  assert.equal(count(9).canRefill, true);
  assert.equal(count(10).canRefill, false);
  assert.equal(count(20).optional, false);
  const used = { used: true, threshold: 10 };
  const before = count(10, { refill: used, before: count(9), observed: true });
  const invalidated = after(before, 9);
  assert.equal(invalidated.canRefill, false);
  assert.equal(after(before, 9, { consumed: 0 }).canRefill, false);
  assert.equal(after(before, 9, { consumed: 9 }).canRefill, true);
  const unchanged = after(invalidated, 10);
  assert.equal(after(unchanged, 9, { consumed: 9 }).canRefill, false);
  const resumed = count(10, { before: count(9), refill: used });
  assert.equal(after(resumed, 9, { consumed: 9 }).canRefill, false);
  const preview = count(9, { refill: used, before: count(9), previews: [8] });
  assert.equal(after(preview, 9).canRefill, false);
  const withdrawn = after(preview, 9, { consumed: 9 });
  assert.equal(withdrawn.canRefill, false);
  assert.equal(after(withdrawn, 9, { consumed: 9 }).canRefill, false);
  const full = count(4, { previews: [4, 5, 6, 7], refill: { used: true, round: 'gap-9' } });
  assert.deepEqual([full.remaining, full.available, full.optional], [1, 4, false]);
  const expired = after(full, 4, { previews: [4, 5] });
  assert.deepEqual([expired.remaining, expired.available, expired.optional, expired.canRefill], [3, 4, true, false]);
  assert.equal(expired.refill.round, 'gap-9');
  assert.equal(count(8, { before: count(9), refill: before.refill, consumed: 8 }).canRefill, false);
  const result = count(8, { registered: [1], previews: [1] });
  assert.deepEqual([result.available, result.remaining], [7, 4]);
});
