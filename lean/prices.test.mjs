import test from 'node:test';
import assert from 'node:assert/strict';
import { pricePlan, priceHistory, scenarios } from './prices.mjs';
import { begin, progress, current, submit, get } from './progress.mjs';
import { digest, field, ordinaryPage, receipt } from './receipts.mjs';
import { memoryLedger, saveReceipt } from './ledger.fixture.mjs';

const asOf = '2026-12-19';
const day = (offset) => new Date(Date.parse(asOf) - offset * 86400000).toISOString().slice(0, 10);
const listing = (id, age = 91) => ({
  asin: id,
  parent: id,
  availableDate: day(age),
  price: 48,
  title: 'Large bowl with lid',
  fulfillment: 'FBA',
  monthlySales: 10,
  monthlySalesScope: 'representative_variant',
});
const target = listing('B000000001');
const history = (row, series, offsets = [89, 1, 0]) => ({
  asin: row.asin,
  ts: offsets.map((n) => Date.parse(day(n)) / 1000),
  series,
});

test('eligible on day 91, new exception before truncation, one per eligible FBA parent', () => {
  const young = listing('new', 90);
  const peers = Array.from({ length: 6 }, (_, index) => listing('young' + index, 60));
  assert.equal(pricePlan(young, peers, asOf).allNew, true);
  assert.equal(pricePlan(young, [...peers, { ...target, fulfillment: 'FBM' }], asOf).allNew, false);
  assert.equal(pricePlan(young, [...peers, { ...target, availableDate: null }], asOf).allNew, false);
  const plan = pricePlan(
    young,
    [
      ...peers,
      target,
      { ...target, asin: 'other', title: 'Different structure, two pack', monthlySales: 200 },
      { ...target, asin: 'clearance', monthlySales: 350, clearance: true },
      { ...listing('FBM'), fulfillment: 'FBM' },
      listing('veteran', 500),
    ],
    asOf
  );
  assert.deepEqual(
    plan.selected.map((x) => x.asin),
    [target.asin, 'veteran']
  );
  assert.equal(plan.targetEligible, false);
  const result = priceHistory(young, history(young, { price: [32, 34] }, [89, 0]), asOf, true);
  assert.equal(result.selected.medianUsd, 32);
});

test('price floor applied per child before an unweighted median and no mixing with the target', () => {
  const option = scenarios(
    { asin: 't', usd: 29 },
    [29.99, 45, 24, null].map((usd, i) => ({ asin: String(i), usd }))
  );
  assert.equal(option.note, '3 款有效参照中，2 款达到售价门槛');
  assert.deepEqual(
    option.options.map((o) => o.saleUsd),
    [37.495]
  );
  assert.equal(scenarios({ usd: null }, []).options.length, 0);
  assert.equal(scenarios({ usd: 29.99 }, [{ usd: 33 }]).options.length, 2);
});

test('one source per series, gaps and actual coupon days, launch history and recent risk', () => {
  const series = {
    buybox: [null, null, 99],
    price: [50, 40, 40],
    priceList: [50, 50, 50],
    couponHistory: [null, -20, -20],
  };
  const result = priceHistory(target, history(target, series, [89, 29, 0]), asOf).selected;
  assert.deepEqual([result.key, result.medianUsd, result.recentUsd, result.heavy], ['price', 50, 40, true]);
  assert.equal(priceHistory(target, history(target, { price: [50] }, [0]), asOf).selected, null);
  assert.equal(priceHistory(target, history(target, { price: [50, null, 40] }), asOf).selected.count, 89);
  const option = (coupons) => {
    const data = history(target, { price: [50, 50, 50], couponHistory: coupons });
    const row = { ...target, usd: 50, history: priceHistory(target, data, asOf) };
    return scenarios(row, []).options[0].coupon;
  };
  assert.deepEqual(option([null, null, null]), { unknown: true });
  assert.deepEqual(option([0, 0, 0]), null);
  assert.deepEqual(option(undefined), { unknown: true });
  assert.equal(priceHistory(target, { ...history(target, series), truncated: true }, asOf).selected, null);
  assert.throws(() => priceHistory(target, { asin: 'wrong' }, asOf));
});

function ledger() {
  const db = memoryLedger();
  const add = (tool, body, params, status = 'completed') => saveReceipt(db, asOf, tool, params, body, { status });
  const params = { keyword: 'bowl with lid', page: { cursor: '0', size: 100 }, orderfield: 'total_units', desc: true };
  add('asin_list', { items: [target] }, params);
  add('keepa_trend', history(target, { buybox: [45, 46, 47] }), { asin: target.asin });
  add('asin_list', { items: [] }, params);
  add('asin_list', { items: [] }, params, 'failed');
  add('asin_list', { items: [target] }, { ...params, sales: { min: 50 } });
  return db;
}

test('request failure, valid empty, filtered discovery, tampering, missing fields and zero', () => {
  using db = ledger();
  assert.deepEqual(ordinaryPage(db, 3).rows, []);
  assert.throws(() => ordinaryPage(db, 4), /未成功/);
  assert.throws(() => ordinaryPage(db, 5), /无发现筛选/);
  db.exec("UPDATE api_request_ledger SET response_payload_json='{}' WHERE rowid=1");
  assert.throws(() => receipt(db, 1, 'asin_list'), /摘要/);
  assert.deepEqual(field({ a: 0 }, 'a', true), { status: 'observed', value: 0 });
  assert.equal(field({}, 'a', true).status, 'missing');
  assert.equal(field({}, 'a', false).status, 'not_requested');
});

test('answer binds version, literal and same originals, duplicate returns present state', () => {
  using main = ledger();
  using db = progress(':memory:');
  const first = current(begin(db, main, { asin: target.asin, pages: [1] }));
  const spec = {
    id: first.id,
    question: first.question,
    description: 'bowl + lid',
    components: [{ id: 'bowl', perSet: 1 }],
    text: 'with lid',
    reason: 'matched',
  };
  assert.throws(() => submit(db, main, { ...spec, text: 'three bowls' }));
  const next = current(submit(db, main, spec));
  assert.throws(() => submit(db, main, { ...spec, description: 'new' }));
  const result = submit(db, main, {
    id: first.id,
    question: next.question,
    comparables: [],
    packaging: [],
    reason: 'none',
    records: { [target.asin]: 2 },
  });
  assert.equal(result.step, 'sourcing');
  assert.equal(result.prices.options[0].saleUsd, 45);
  assert.deepEqual(submit(db, main, spec), get(db, first.id));
  assert.equal(db.prepare('SELECT count(*) n FROM answers').get().n, 2);
});

test('a clearance target cannot be used for the sale price, whether marked on the original or identified later', () => {
  for (const fromPage of [true, false]) {
    using main = ledger();
    using db = progress(':memory:');
    if (fromPage) {
      const body = { items: [{ ...target, clearance: true }] };
      main
        .prepare('UPDATE api_request_ledger SET response_payload_json=?, payload_sha256=? WHERE rowid=5')
        .run(JSON.stringify(body), digest(body));
    }
    const { id, question } = current(begin(db, main, { asin: target.asin, pages: [1], origin: 5 }));
    const priced = current(
      submit(db, main, {
        id,
        question,
        description: 'bowl',
        components: [{ id: 'bowl', perSet: 1 }],
        text: 'bowl',
        reason: 'one',
      })
    );
    const next = submit(db, main, {
      id,
      question: priced.question,
      comparables: [],
      packaging: [],
      records: { [target.asin]: 2 },
      clearance: !fromPage,
      reason: 'clearance',
    });
    assert.deepEqual(next.prices.options, []);
    assert.equal(next.step, 'pricing');
  }
});

test('a discovery target can be absent from the ordinary page, a new kit cannot inherit its quotation', () => {
  using main = ledger();
  using db = progress(':memory:');
  const start = { asin: target.asin, origin: 5 };
  const card = current(begin(db, main, start));
  const bind = {
    id: card.id,
    question: card.question,
    description: 'bowl + lid',
    components: [{ id: 'bowl', perSet: 1 }],
    text: 'with lid',
    reason: 'one',
  };
  const price = current(submit(db, main, bind));
  const data = {
    id: card.id,
    question: price.question,
    comparables: [],
    packaging: [],
    records: { [target.asin]: 2 },
    reason: 'none',
  };
  assert.throws(() => submit(db, main, { ...data, pages: [1, 3] }), /重复/);
  const ordered = current(submit(db, main, { ...data, pages: [3] }));
  assert.equal(ordered.step, 'sourcing');
  const change = { id: card.id, question: ordered.question, correct: 'spec', reason: 'different kit' };
  const replacement = submit(db, main, change);
  assert.equal(replacement.version, 2);
  assert.equal(replacement.step, 'spec');
  assert.equal(replacement.prices, undefined);
  assert.deepEqual(submit(db, main, change), replacement);
  assert.equal(current(get(db, card.id)).question, null);
  assert.equal(get(db, card.id).prices.options[0].saleUsd, 45);
});

test('a confirmed product prohibition ends immediately, brand approval permits early target sourcing with open comparison', () => {
  for (const ban of [true, false]) {
    using main = ledger();
    using db = progress(':memory:');
    const { asin } = target;
    const message = ban ? 'This product is prohibited.' : 'Brand approval required.';
    const restrictions = saveReceipt(main, asOf, 'sp_api_read_only',
      { endpoint: 'listingsRestrictions_getListingsRestrictions', parameters: { asin, conditionType: 'new_new' } },
      { restrictions: [{ reasons: [{ message }] }] }, { provider: 'sp_api' });
    let card = begin(db, main, { asin, origin: 5 });
    const reply = (data) => card = submit(db, main, { id: card.id, question: current(card).question, ...data });
    reply({ text: 'Large bowl', description: target.title, reason: 'matching lid', components: [{ id: 'kit', perSet: 1 }],
      terms: { restrictions } });
    if (ban) {
      assert.deepEqual([card.step, card.outcome, card.prices], ['closed', 'prohibited', undefined]);
      continue;
    }
    assert.equal(card.access.status, 'brand_only');
    const pricing = { comparables: [], packaging: [], records: { [asin]: 2 }, reason: 'target only' };
    reply(pricing);
    assert.deepEqual([card.step, card.pendingComparison], ['sourcing', true]);
    reply({});
    assert.ok(card.missing.some((gap) => gap.includes('普通产品词')));
    reply({ pages: [3], reuse: card.pricingQuestion, reason: 'empty page' });
    assert.deepEqual([card.step, card.pendingComparison, card.terms.restrictions], ['sourcing', false, restrictions]);
  }
});
