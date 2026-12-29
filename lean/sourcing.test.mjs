import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync, backup } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { markSchemaCurrent, SELECTION_SCHEMA } from '../src/sqlite-connection.mjs';
import { copyRuntime, isolatedHost } from './ledger.fixture.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { canonicalJson, sha256Hex } from '../src/utils/objects.mjs';
import { quote, sourcing } from './sourcing.mjs';
import { profitability, research, investigate } from './assessment.mjs';
import { SelectionStore } from '../src/store.mjs';
import { OpenAiBudgetLedger } from '../src/openai/budget-ledger.mjs';
import { current, progress, get, submit } from './progress.mjs';
import { priceHistory, scenarios as priceScenarios } from './prices.mjs';
import { openBatch, batchStatus, summarize, displayReport, reviewTask } from './batch.mjs';
import { requestUS } from './domestic-us.mjs';
import { digest } from './receipts.mjs';
import { packet, audit, reviewRead, verified } from './review.mjs';
import { eligible, ranked } from './delivery.mjs';
import { library } from './workbench/server.mjs';

const temp = resolve(import.meta.dirname, '../.local/tmp');
mkdirSync(temp, { recursive: true });
const spec = { asin: 'TEST000001', version: 1, components: [{ id: 'kit', perSet: 1 }] };
const specHash = (value) => sha256Hex(canonicalJson(value));
const observation = { start: '2026-12-24T11:00:00Z', end: '2026-12-24T12:00:00Z' };

function checkout(root, factory = 'shop-a', offer = factory === 'shop-a' ? '001' : factory + '-link') {
  const save = (file, bytes) => {
    writeFileSync(resolve(root, file), bytes);
    return { file, sha256: sha256Hex(bytes) };
  };
  const screen = save(
    'receipt.png',
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    )
  );
  const photo = save(
    'original.png',
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lmj8AAAAASUVORK5CYII=',
      'base64'
    )
  );
  const line = { id: 'kit', sku: 'square', qty: 200, unit: '套', unitCny: 69 };
  const selection = {
    factory,
    offer,
    grade: 'green',
    reason: 'Same material, dimensions and contents',
    coreEvidence: { sku: 'square', sameUnit: true, source: 'Selected image shows the fitted handle and rim' },
    lines: [{ ...line, photoSha256: photo.sha256 }],
  };
  const record = {
    factory,
    offer,
    screen,
    observedAt: '2026-12-24T11:14:00Z',
    ui: {
      loggedIn: true,
      selectedVisible: true,
      settlementVisible: true,
      blurred: true,
      applied: true,
      width: 1440,
      height: 900,
      destination: '广东深圳',
    },
    rows: [
      {
        ...line,
        offer,
        factory,
        pieces: 1,
        multiple: 1,
        moq: 200,
        photo,
        tiers: [
          { min: 200, unitCny: 69 },
          { min: 500, unitCny: 62 },
        ],
        regularBasis: '200–499 套',
      },
    ],
    firstOrder: true,
    firstDiscountCny: 1,
    firstDiscountBasis: '首单立减 ¥1',
    paidGoodsCny: 13799,
    otherDiscounts: false,
    includesFreight: false,
    freightCny: 12,
  };
  function read(current = spec) {
    const receipt = save(offer + '.json', JSON.stringify({ specHash: specHash(current), ...record }));
    return quote({ root, receipt, selection, spec: current, window: observation });
  }
  return { record, selection, read };
}

test('one factory SKU includes the documented kit once, with no fictitious accessory charge', () => {
  using folder = mkdtempDisposableSync(resolve(temp, 'one-sku-'));
  const { record, selection, read } = checkout(folder.path);
  const kit = { ...spec, components: [...spec.components, { id: 'holder', perSet: 1 }] };
  assert.equal(read(kit).valid, false);
  record.rows[0].included = [{ id: 'holder', pieces: 1, basis: 'fixed to the arc in this SKU photo' }];
  assert.equal(read(kit).valid, false);
  selection.lines[0].included = record.rows[0].included;
  assert.equal(read(kit).goodsCnyPerSet, 69);
  kit.components[1].perSet = 2;
  assert.equal(read(kit).valid, false);
});

test('synthetic discovery to isolated export, with two distinct review phases and no production credit', async (t) => {
  using folder = mkdtempDisposableSync(resolve(temp, 'kit-'));
  using db = progress(':memory:');
  const store = new SelectionStore(':memory:');
  const budget = new OpenAiBudgetLedger(store, { testMode: true });
  const ledger = store.db;
  const previous = process.env.CODEX_THREAD_ID;
  t.after(() => {
    budget.close();
    store.close();
    if (previous) process.env.CODEX_THREAD_ID = previous;
    else delete process.env.CODEX_THREAD_ID;
  });
  process.env.CODEX_THREAD_ID = 'synthetic-author';
  const day = '2026-12-24',
    { asin } = spec;
  const save = (tool, params, body, provider = 'sellersprite') => {
    const { attempt_id } = store.reserveRequestAttempt({
      tool_name: tool,
      provider,
      account_scope: 'selection',
      observation_cutoff_date: day,
      params: { marketplace: 'US', ...params },
    });
    store.markAttemptInFlight(attempt_id);
    store.completeAttempt(attempt_id, { payload: body });
    return ledger.prepare('SELECT rowid id FROM api_request_ledger WHERE attempt_id=?').get(attempt_id).id;
  };
  const sp = (endpoint, params, body) =>
    save('sp_api_read_only', { endpoint, parameters: { asin, ...params } }, body, 'sp_api');
  const title = 'Square tray with handle';
  const listing = {
    asin,
    title,
    price: 50,
    availableDate: '2025-01-01',
    parent: 'P001000001',
    nodeIdPath: '12:34:56',
    bestSellingVariant: true,
    monthlySalesScope: 'representative_variant',
    monthlySales: 320,
    reviewCount: 10,
  };
  const peer = { ...listing, asin: 'TEST000003', parent: 'TEST000003', fulfillment: 'FBA' };
  save('asin_list', requestUS({ asOf: day, group: 'D' }).params, {
    items: [listing, peer],
    dataMode: 'NEAR_30_DAYS',
    page: { cursor: 0, hasMore: false },
  });
  const page = save(
    'asin_list',
    { keyword: 'tray', desc: true, orderfield: 'total_units', page: { size: 100, cursor: '0' } },
    { items: [listing, { ...listing, asin: 'TEST000002', title: 'Unselected round tray' }, peer],
      page: { cursor: 0, hasMore: true } }
  );
  const trend = save(
    'keepa_trend',
    { asin },
    { asin, ts: [89, 1, 0].map((d) => Date.parse(day) / 1000 - d * 86400), series: { buybox: [50, 50, 50] } }
  );
  const leaf = save(
    'category_demand_report',
    { days: 365, categoryId: '12:34:56' },
    { dataStatus: 'NO_DATA', days: null }
  );
  const department = save(
    'category_demand_report',
    { days: 365, categoryId: '12:34' },
    { days: 365, nodePath: '12:34', ratioComparison: { avgReturnRatio: 10 } }
  );
  const returns = [leaf, department];
  const cm = (value) => ({ unit: 'centimeters', value });
  const catalog = sp(
    'catalogItems_getCatalogItem',
    {},
    {
      asin,
      attributes: {
        bullet_point: [{ value: 'square fitted rim' }],
        item_package_dimensions: [{ length: cm(22), width: cm(14), height: cm(5) }],
        item_package_weight: [{ unit: 'kilograms', value: 0.35 }],
      },
    }
  );
  const usd = (Amount) => ({ CurrencyCode: 'USD', Amount });
  const feeFor = (saleUsd) => {
    const estimate = {
      MarketplaceId: 'ATVPDKIKX0DER',
      IsAmazonFulfilled: true,
      PriceToEstimateFees: { ListingPrice: usd(saleUsd) },
    };
    return sp(
      'productFees_getMyFeesEstimateForASIN',
      { body: { FeesEstimateRequest: estimate } },
      {
        FeesEstimateResult: {
          FeesEstimateIdentifier: { ...estimate, IdValue: asin, SellerId: 'secret-store' },
          Status: 'Success',
          FeesEstimate: {
            FeeDetailList: [
              { FeeType: 'ReferralFee', FinalFee: usd(saleUsd * 0.15) },
              { FeeType: 'FBAFees', FinalFee: usd(4) },
            ],
          },
        },
      }
    );
  };
  const fees = feeFor(50);
  const restrictions = sp(
    'listingsRestrictions_getListingsRestrictions',
    { conditionType: 'new_new' },
    { asin, restrictions: [] }
  );
  const id = 'fixture';
  openBatch(db, { id, asOf: day, target: 5, slots: 2, started: 1, deadline: 100 });
  let clock = 10;
  const read = (input, at = clock) => batchStatus(db, ledger, id, input, at, folder.path);
  let plan = read();
  const act = (op, fields = {}, at) => (plan = read({ op, question: plan.question, ...fields }, at));
  act('observe', { route: 1, group: 'D' });
  act('compare', { display: plan.display, shown: plan.choices.map((item) => item.row.asin), selected: [asin], reason: 'one tray' });
  save('asin_list', requestUS({ asOf: day, route: 3 }).params, {
    items: [{ ...listing, rating: 3.9 }],
    dataMode: 'NEAR_30_DAYS',
    page: { cursor: 0, hasMore: false },
  });
  act('observe', { route: 3 });
  act('identify', { asin, pages: [page] });
  let card = get(db, plan.tasks[0].id);
  const answer = (data) => {
    act('answer', { asin, answer: { id: card.id, question: current(card).question, ...data } });
    card = get(db, card.id);
  };
  answer({ text: title, description: title, buyerNeed: 'carry drinks', core: 'square tray with handle',
    components: spec.components, reason: 'one tray' });
  const pricing = {
    comparables: [{ asin: peer.asin, tier: 'direct', text: 'Square', reason: 'same kit' },
      { asin: 'TEST000002', tier: 'excluded', text: 'round tray', reason: 'round tray is smaller' }],
    packaging: [],
    records: { [asin]: trend },
    reason: 'round tray is smaller',
  };
  answer(pricing);
  assert.deepEqual(card.prices.missing, [peer.asin]);
  const offers = [
    { offer: '002', title: 'tray spare' },
    { offer: '001', title: 'square tray', position: 59 },
  ];
  act('offerPage', { asin, cardQuestion: current(card).question, offers });
  card = get(db, card.id);
  assert.equal(plan.decisions, undefined);
  assert.deepEqual(card.offerPages[0].rows.map(({ position, sent }) => [position, sent]), [[1, false], [59, false]]);
  for (const page of [offers, offers.toReversed()]) {
    act('prepareOffers', { asin, reason: 'distinguish bundled parts', cardQuestion: current(card).question, offers: page });
    card = get(db, card.id);
    assert.equal(Object.keys(read().decisions).length, 1);
  }
  const [reserved] = read().assistance;
  assert.equal(reserved.status, 'prepared');
  ledger.prepare('INSERT INTO openai_request_ledger(status, logical_request_id) VALUES (?,?)')
    .run('pending_recovery', reserved.key);
  assert.equal(read().assistance[0].status, 'pending_recovery');
  assert.throws(() => act('prepareOffers', { asin, reason: 'distinguish bundled parts', cardQuestion: current(card).question, offers, positions: [59] }), /重组/);
  assert.equal(read(null, 100).action, 'settle');
  ledger.prepare("UPDATE openai_request_ledger SET status='failed_known' WHERE logical_request_id=?").run(reserved.key);
  // The optional tool was unavailable when this fixture entered sourcing.
  const priceGaps = { [peer.asin]: 'no supported endpoint' };
  assert.equal(investigate(card, { priceGaps }, ledger, folder.path).supply.action, 'wait_quote');
  const terms = {
    catalog, returns, fees, restrictions, feeCategory: 'Home and Kitchen', materialClasses: ['wood'],
    fx: { cnyPerUsd: 7, source: 'test', observedAt: observation.start },
  };
  const bulky = { ...terms, catalog: null, package: {
    source: 'owner_confirmed_sample', asin, version: 1, evidence: 'synthetic', kg: 0.35, cm: [42, 29, 25],
  } };
  const beforeQuote = (changes, values = bulky) => investigate({ ...card, ...changes }, { terms: values, priceGaps }, ledger);
  assert.equal(beforeQuote({}).step, 'sourcing'); // Another selected price could change the result.
  const complete = { unavailablePrices: [peer.asin] };
  const cap = beforeQuote(complete);
  assert.equal((cap.bounds[0].margin * 100).toFixed(2), '29.26');
  assert.deepEqual([cap.outcome, cap.scenarios, cap.supply], ['below_margin_bound', [], null]);
  assert.equal(beforeQuote(complete, { ...bulky, fees: null }).step, 'sourcing');
  assert.equal(beforeQuote({ ...complete, pendingComparison: true }).step, 'sourcing');
  assert.equal(beforeQuote({ ...complete, prices: { ...card.prices, options: [...card.prices.options, { saleUsd: 60 }] } },
    { ...bulky, fees: [fees, feeFor(60)] }).step, 'sourcing');
  db.prepare("UPDATE cases SET state=json_set(state,'$.unavailablePrices',json_array(?)) WHERE id=?").run(
    peer.asin,
    card.id
  );
  const checkoutPage = checkout(folder.path);
  const [search] = card.offerPages;
  assert.throws(() => act('take', { asin, binding: {
    loggedIn: true, tabId: 't1', targetId: 'synthetic', offer: checkoutPage.record.offer,
  } }), /重复货号/);
  act('take', {
    asin,
    page: search.key,
    position: 59,
    binding: { loggedIn: true, tabId: 't1', targetId: 'synthetic', offer: checkoutPage.record.offer },
  });
  assert.deepEqual(plan.tasks[0].offerPages.map((p) => [p.sent, p.inspected]), [[0, 1], [0, 0]]);
  checkoutPage.record.ui.binding = plan.browser.binding;
  checkoutPage.record.aliases = ['shared-fixture-id'];
  checkoutPage.record.attributes = [
    { name: '是否有第三方检测报告', value: '没有', unverifiedDocument: true, advice: 'author-only advice' },
  ];
  const q = checkoutPage.read(card.spec);
  const material = {
    target: { ...q.rows[0].photo, asin },
    results: [q.screen],
    details: [{ ...q.screen, offer: q.offer }],
  };
  answer({
    quotes: [{ selection: q.selection, receipt: q.receipt }],
    window: { ...observation, end: '2026-12-25T01:00:00+13:00' }, // Dec 24 at 12:00 UTC
    material,
    priceGaps,
    terms,
  });
  assert.equal(card.step, 'research', JSON.stringify(card.missing));
  assert.equal(card.scenarios[0].fees.couponUsd, null);
  answer({ correct: 'pricing', reason: 'recheck against the original after restart' });
  assert.equal(card.supply, null);
  assert.equal(card.quoteInputs.length, 1);
  answer(pricing);
  answer({ priceGaps });
  assert.equal(card.supply.selected.regularGoodsCny, 13800);
  await t.test('status can preview the required supplement without requesting it or changing the question', async () => {
    using copy = mkdtempDisposableSync(resolve(tmpdir(), 'selection-host-'));
    const run = isolatedHost(copy.path);
    const dest = resolve(copy.path, '.local/lean');
    mkdirSync(dest);
    await backup(ledger, resolve(dest, '../synthetic.sqlite'));
    await backup(db, resolve(dest, 'selection.sqlite'));
    const args = ['--import', './lean/host.fixture.mjs', 'lean/cli.mjs', 'status', card.id, '--selection'];
    const draft = JSON.parse(run([...args, '--evidence'], {
      typePages: [page], sameType: [asin, peer.asin], marketComplete: true,
    }));
    assert.deepEqual(draft.research.cohort.supplement, ['tray']);
    const plain = JSON.parse(run(args));
    assert.deepEqual(plain.research.cohort.supplement, []);
    assert.equal(plain.question, draft.question);
    assert.deepEqual(plain.pendingRequests, draft.pendingRequests);
  });
  const source = { day, url: 'https://example.org/', kind: 'design', locator: 'Fig 1', text: 'tray' };
  answer({
    checks: {
      asin,
      version: 1,
      rights: {
        status: 'suspected',
        kind: 'design',
        highlySimilar: true,
        complete: true,
        feature: 'rim',
        points: 0,
        inapplicable: { function: 'simple tray', mark: 'plain' },
        risk: 'shape',
        identifier: 'test',
        check: 'review',
        sources: [source],
      },
      access: { complete: true, feature: 'tray', status: 'clear', points: 2, sources: [source] },
    },
    entryReason: 'synthetic opportunity',
    counterEvidence: 'synthetic concern',
  });
  assert.equal(card.step, 'blind');
  // Explicit test contexts, confined to this memory database.
  const author = card.author;
  const bundle = packet(card, ledger, folder.path);
  assert.equal(bundle.origin.rows.length, 1);
  assert.equal(bundle.otherOrigins[0].rows[1].asin, peer.asin);
  for (const ref of returns) assert.ok(bundle.records.some((row) => row.ref.id === ref));
  assert.equal(bundle.pages[0].rows.length, 3);
  assert.equal(bundle.records.find((r) => r.ref.id === fees).fees[0].FinalFee.Amount, 7.5);
  assert.equal(bundle.records.find((r) => r.ref.id === catalog).items[0].attributes.item_package_weight[0].value, 0.35);
  assert.equal(bundle.records.find((r) => r.ref.id === catalog).items[0].attributes.bullet_point[0].value, 'square fitted rim');
  assert.equal(bundle.supplier.images.length, 2);
  assert.equal(bundle.supplier.receipts[0].rows[0].image, bundle.supplier.product);
  assert.deepEqual(bundle.supplier.receipts[0].attributes, [{ name: '是否有第三方检测报告', value: '没有' }]);
  const linked = checkout(folder.path, 'shop-z', '002');
  linked.record.aliases = [' SHARED-fixture-id '];
  const twin = linked.read(card.spec);
  const receipts = packet({ ...card, supply: { ...card.supply, offers: [...card.supply.offers, twin] },
    material: { ...material, details: [...material.details, { ...twin.screen, offer: twin.offer }] } }, ledger, folder.path)
    .supplier.receipts;
  assert.notEqual(receipts[0].factory, receipts[1].factory);
  assert.equal(receipts[0].aliases.length, 1);
  assert.deepEqual(receipts[0].aliases, receipts[1].aliases);
  assert.doesNotMatch(JSON.stringify(receipts), /shared-fixture|shop-a|shop-z|unverifiedDocument|持有情况/i);
  assert.equal(bundle.supplier.listings[0].rows[1].position, 59);
  assert.equal(bundle.supplier.pages[0], bundle.supplier.variants[0].image);
  const picture = reviewRead(card, ledger, folder.path, { image: bundle.supplier.product });
  assert.match(picture.data, /^data:image\/png;base64,/);
  assert.equal(picture.sha256, q.rows[0].photo.sha256);
  const other = { ...card, material: { ...card.material,
    target: { ...card.material.target, file: 'unavailable.png' } } };
  const second = reviewRead(other, ledger, folder.path, { image: 2 });
  assert.equal(second.sha256, bundle.supplier.images[1].sha256);
  assert.throws(() => reviewRead(other, ledger, folder.path, { image: 1 }));
  assert.throws(() => packet(other, ledger, folder.path));
  assert.throws(() => reviewRead(card, ledger, folder.path, { image: 0 }), /图号/);
  assert.doesNotMatch(
    JSON.stringify(bundle),
    /round tray is smaller|synthetic opportunity|receipt.png|score|grade|secret-store|base64|regularBasis|firstDiscountBasis|inspected|advice/
  );
  const facts = {
    asin,
    version: 1,
    kit: 'square tray',
    alternatives: 'different unit',
    pricing: 'history',
    fees: 'catalog',
    risk: 'rim',
    concerns: 'shape',
    offer: q.offer,
    sets: 200,
    basis: 'reconstructed',
    regularGoodsCny: 13800,
    lines: [{ sku: 'square', qty: 200, unit: '套' }],
  };
  const record = (findings) => ({ hash: digest(bundle), findings });
  const check = (s, input, actor = 'test-reviewer') => ({ ...s, ...audit(s, input, ledger, folder.path, actor) });
  assert.throws(() => check(card, record(facts), author), /独立/);
  const approval = { agrees: true, comparison: 'same set', sampleNote: '核对色差' };
  assert.throws(() => check(card, record({ ...facts, version: 2 })), /本版/);
  const first = check(card, record(facts));
  assert.throws(() => check(first, approval, 'another-reviewer'), /人员/);
  assert.throws(() => check({ ...first, counterEvidence: 'changed' }, approval), /依据/);
  assert.throws(() => check(first, { ...approval, agrees: false }), /矛盾/);
  const issue = { stage: 'pricing', impact: 'smaller peer lowers the comparison price' };
  assert.equal(check(first, { ...approval, agrees: false, conflict: issue }).review.conflict.stage, 'pricing');
  const conflict = check(check(card, record({ ...facts, sets: 100 })), approval);
  assert.equal(conflict.step, 'disputed');
  const { sets, regularGoodsCny, ...observations } = facts;
  assert.equal(check(check(card, record(observations)), approval).step, 'preview');
  for (const changed of [{ regularGoodsCny: 1 }, { estimatedGoodsCny: 13800 },
    { lines: [{ sku: 'round', qty: 200, unit: '套' }] }]) {
    assert.equal(check(check(card, record({ ...observations, ...changed })), approval).step, 'disputed');
  }
  assert.throws(() => answer(record(facts)), /独立/);
  const taskPacket = (options) => reviewTask(db, ledger, card.id, { at: clock, root: folder.path, ...options });
  assert.throws(() => taskPacket(), /独立/);
  process.env.CODEX_THREAD_ID = 'synthetic-reviewer';
  const blind = taskPacket();
  assert.deepEqual(blind.bundle, bundle);
  assert.deepEqual([blind.id, blind.step, blind.version, blind.batchQuestion, blind.question],
    [card.id, 'blind', card.version, plan.question, current(card).question]);
  assert.doesNotMatch(JSON.stringify(blind), /synthetic concern|synthetic opportunity|round tray is smaller|13800|goodsCnyPerSet|scenarios|receipt\.png|secret-store|score|advice/);
  assert.equal(taskPacket({ image: 1 }).sha256, bundle.supplier.images[0].sha256);
  assert.throws(() => taskPacket({ contrast: true }), /先提交/);
  await t.test('case-only packet and host accept facts before comparison without an operator handoff', async () => {
    using copy = mkdtempDisposableSync(resolve(tmpdir(), 'selection-host-'));
    const run = isolatedHost(copy.path);
    const dest = resolve(copy.path, '.local/lean');
    mkdirSync(dest);
    for (const { file } of [q.screen, q.rows[0].photo, q.receipt]) {
      cpSync(resolve(folder.path, file), resolve(dest, file));
    }
    markSchemaCurrent(ledger, SELECTION_SCHEMA);
    await backup(ledger, resolve(dest, '../synthetic.sqlite'));
    await backup(db, resolve(dest, 'selection.sqlite'));
    {
      using local = new DatabaseSync(resolve(dest, 'selection.sqlite'));
      local.prepare("UPDATE rehearsals SET state=json_set(state,'$.mode','selection','$.started',?,'$.deadline',?)")
        .run(Date.parse(observation.start), Date.parse(observation.end));
      local.exec("UPDATE cases SET state=json_set(state,'$.mode','selection')");
    }
    const call = (args, action) => JSON.parse(run(args, action, 'synthetic-reviewer'));
    const readPacket = (...flags) => call(['--import', './lean/host.fixture.mjs', 'lean/cli.mjs',
      'packet', card.id, '--selection', ...flags]);
    const host = ['lean/host.fixture.mjs', 'review'];
    const respond = (p, data) => call(host, {
      op: 'answer', question: p.batchQuestion, asin: p.asin, answer: { id: p.id, question: p.question, ...data },
    });
    const a = readPacket();
    assert.deepEqual(a, JSON.parse(JSON.stringify(blind)));
    assert.throws(() => readPacket('--contrast'), /先提交/);
    assert.throws(() => call(host, { op: 'status' }), /独审授权/);
    assert.deepEqual(respond(a, { hash: a.hash, findings: observations }), { id: a.id, step: 'contrast' });
    assert.equal(readPacket().procurement, undefined);
    const b = readPacket('--contrast');
    assert.equal(b.hash, a.hash);
    assert.equal(b.version, a.version);
    assert.equal(b.procurement.regularGoodsCny, 13800);
    assert.throws(() => respond(a, approval), /问题已变化/);
    assert.deepEqual(respond(b, approval), { id: a.id, step: 'preview' });
  });
  answer(record(facts));
  const comparison = reviewRead(card, ledger, folder.path);
  assert.equal(taskPacket().procurement, undefined);
  assert.equal(taskPacket({ contrast: true }).procurement.regularGoodsCny, 13800);
  assert.equal(comparison.procurement.offer, q.offer);
  assert.equal(comparison.procurement.factory, receipts[0].factory);
  assert.deepEqual(comparison.procurement.alternatives[0].aliases, receipts[0].aliases);
  assert.doesNotMatch(JSON.stringify(comparison.procurement), /shared-fixture|shop-a/);
  assert.match(comparison.procurement.documentNotes[0], /自述.*没有.*本次未取得证明.*实际持有情况未知/);
  assert.equal(comparison.hash, digest(bundle));
  assert.equal(comparison.counterEvidence, 'synthetic concern');
  assert.doesNotMatch(JSON.stringify(comparison), /receipt.png|base64|"score"/);
  process.env.CODEX_THREAD_ID = 'other-reviewer';
  assert.throws(() => reviewRead(card, ledger, folder.path), /人员/);
  assert.throws(() => taskPacket({ contrast: true }), /人员/);
  process.env.CODEX_THREAD_ID = 'synthetic-reviewer';
  answer(approval);
  assert.throws(() => taskPacket(), /版本/);
  let reviewed = card;
  assert.equal(reviewed.review.sampleNote, '核对色差');
  assert.equal(verified(reviewed, ledger, folder.path).images.length, 3);
  const window = {
    mode: 'selection',
    id,
    asOf: day,
    started: Date.parse(observation.start),
    deadline: Date.parse(observation.end),
  };
  const observed = { ...reviewed, mode: 'selection' };
  const verifyWindow = () => verified(observed, ledger, folder.path, window, window.deadline);
  assert.throws(() => verified(reviewed, ledger, folder.path, window), /批次/);
  assert.throws(() => verified(observed, ledger, folder.path, { ...window, started: window.deadline + 1 }), /有效期/);
  assert.equal(verifyWindow().images.length, 3);
  ledger.prepare("UPDATE api_request_ledger SET mode='historical_replay' WHERE rowid=?").run(catalog);
  assert.throws(verifyWindow, /业务原件/);
  ledger.prepare("UPDATE api_request_ledger SET mode='fresh_observation' WHERE rowid=?").run(catalog);
  assert.throws(() => verified({ ...reviewed, score: { ...reviewed.score, lower: 100 } }, ledger, folder.path), /签审/);
  act('preview', {}, 20);
  let artifact = plan.report;
  assert.equal(artifact.red, 1);
  assert.equal(artifact.shortfall, 4);
  const brief = () => batchStatus(db, ledger, id, null, 20, folder.path, null, true);
  assert.equal(brief().report.cards[0].images, undefined);
  const display = (prior) => displayReport(db, id, prior, ledger, 20, folder.path);
  const shown = display();
  assert.equal(digest(shown), digest(artifact));
  assert.equal(display(shown).cards[0].images, shown.cards[0].images);
  assert.equal(summarize(brief()).report.artifact, undefined);
  assert.equal(summarize(plan).report.artifact, digest(artifact));
  act('withdraw', { asin, reason: 'recheck image rendering' }, 21);
  assert.equal(display(shown).cards.length, 0);
  assert.deepEqual([plan.report.cards.length, plan.supply.remaining], [0, 5]);
  act('restore', { asin, reason: 'same originals restored' }, 22);
  assert.deepEqual([plan.report.cards.length, plan.supply.remaining], [1, 4]);
  assert.equal(plan.report.timing.firstReviewed, artifact.timing.firstReviewed);
  assert.equal(plan.report.timing.firstVisible, null);
  assert.throws(() => act('preview', { artifact: digest(artifact) }, 23), /可见报告/);
  act('preview', { artifact: digest(plan.report) }, 23);
  assert.equal(plan.report.timing.firstVisible, 23);
  assert.deepEqual(get(db, card.id).review, reviewed.review);
  clock = 24;
  process.env.CODEX_THREAD_ID = author;
  answer({ correct: 'research', reason: 'correct risk evidence' });
  assert.equal(plan.previews, 0);
  assert.equal(card.review, null);
  assert.equal(card.quoteInputs.length, 1);
  assert.throws(() => answer({ reuse: card.pricingQuestion }), /复用/);
  answer({ reuse: card.researchQuestion, counterEvidence: 'corrected risk' });
  assert.equal(card.step, 'blind');
  assert.equal(card.counterEvidence, 'corrected risk');
  assert.deepEqual(card.score, reviewed.score);
  process.env.CODEX_THREAD_ID = 'synthetic-reviewer';
  answer(record(facts));
  answer(approval);
  reviewed = card;
  clock = 25;
  act('preview', { artifact: digest(plan.report) });
  artifact = plan.report;
  assert.deepEqual([artifact.timing.firstReviewed, artifact.timing.firstVisible], [24, 25]);
  const moveLeaf = (day) =>
    ledger.prepare('UPDATE api_request_ledger SET observation_cutoff_date=? WHERE rowid=?').run(day, leaf);
  moveLeaf('2025-12-01');
  assert.equal(read().previews, 0);
  moveLeaf(day);
  assert.equal(read().previews, 1);
  // A later price is attached to the original child after sign-off. The
  // stale gap note cannot survive, and the original factory is still counted.
  const low = save(
    'keepa_trend',
    { asin: peer.asin },
    { asin: peer.asin, ts: [89, 1, 0].map((d) => Date.parse(day) / 1000 - d * 86400), series: { buybox: [31, 31, 31] } }
  );
  const late = { ...reviewed, reads: [{ id: low, tool: 'keepa_trend', provider: 'sellersprite', step: 'sourcing' }] };
  const setCard = (value) => db.prepare('UPDATE cases SET state=? WHERE id=?').run(JSON.stringify(value), card.id);
  setCard(late);
  assert.throws(() => verified(late, ledger, folder.path), /新增历史价/);
  assert.equal(read().previews, 0);
  assert.equal(read().tasks[0].step, 'sourcing');
  assert.throws(() => act('register', { artifact }, 101), /报告/);
  const branch = resolve(folder.path, 'price-change.sqlite');
  await backup(db, branch);
  using correction = new DatabaseSync(branch);
  const corrected = get(correction, card.id, ledger);
  assert.equal(corrected.review, null);
  assert.deepEqual(
    corrected.prices.options.map((p) => p.saleUsd),
    [50, 31]
  );
  const again = submit(
    correction,
    ledger,
    { id: card.id, question: current(corrected).question, priceGaps, terms: { fees: [fees, feeFor(31)] } },
    folder.path,
    id
  );
  assert.deepEqual([again.supply.action, again.supply.factories, again.supply.crossing], ['check_second', 1, true]);
  // A real correction reaches the same report and restores the vacancy.
  // Both offers fit the basic kit but neither supports the premium price.
  const secondPage = checkout(folder.path, 'shop-b', '003');
  const offer = secondPage.record.offer;
  let revised = batchStatus(correction, ledger, id, null, clock, folder.path);
  const change = (op, data) => revised = batchStatus(correction, ledger, id,
    { op, asin, question: revised.question, ...data }, clock, folder.path);
  change('offerPage', { cardQuestion: revised.tasks[0].question, offers: [{ offer, title: 'square tray' }] });
  change('take', { binding: { loggedIn: true, tabId: 't2', targetId: 'synthetic', offer } });
  secondPage.record.ui.binding = revised.browser.binding;
  const alt = secondPage.read(again.spec);
  const objection = (quote, child = asin) => ({ receipt: quote.receipt, selection: { ...quote.selection,
    priceConflicts: [{ scope: 'price', asin: child, feature: 'missing insulated cover', impact: 'cannot support the premium tier' }] } });
  const revise = (...quotes) => change('answer', { answer: { id: again.id, question: revised.tasks[0].question,
    quotes, reason: 'both lack the premium cover' } });
  assert.throws(() => revise(objection(alt, 'unrelated')), /定价子体/);
  revise(objection(q), objection(alt));
  const held = get(correction, again.id, ledger);
  assert.deepEqual([held.step, held.outcome, held.supply.factories], ['closed', 'pending_value', 2]);
  assert.deepEqual([revised.previews, revised.report.shortfall, revised.supply.remaining], [0, 5, 5]);
  const lead = revised.report.unfinished.find((r) => r.asin === asin).lead;
  assert.match(lead.reason, /insulated cover/);
  assert.deepEqual(lead.scenarios.map((s) => [s.saleUsd, s.applicable]), [[50, false], [31, true]]);
  assert.equal(held.review, null);
  change('reconsider', { change: { kind: 'correction', addresses: lead.reason, quote: 'insulated cover',
    reason: 'cover applies to the other variant', reference: 'variant comparison' } });
  const reopened = JSON.parse(correction.prepare('SELECT state FROM rehearsals WHERE id=?').get(id).state);
  assert.equal(reopened.events.at(-1).correct, 'sourcing');
  setCard(reviewed);
  const pool = db.prepare('SELECT state FROM candidate_pool').get().state;
  db.prepare("UPDATE candidate_pool SET state=json_set(state,?,json_object('exclude','禁售'))").run(
    '$.items.' + asin + '.exclusion'
  );
  assert.equal(read().previews, 0);
  assert.throws(() => act('register', { artifact }, 101), /报告/);
  db.prepare('UPDATE candidate_pool SET state=?').run(pool);
  const path = resolve(folder.path, q.screen.file);
  const image = readFileSync(path);
  writeFileSync(path, 'changed');
  assert.equal(brief().previews, 0);
  assert.equal(display(shown).cards.length, 0);
  assert.equal(read().previews, 0);
  assert.equal(read().missing.length, 1);
  writeFileSync(path, image);
  assert.throws(() => act('register', { artifact: { ...artifact, red: 0 } }, 101), /报告/);
  act('register', { artifact: digest(artifact) }, 101);
  assert.equal(plan.report.formalDeliveries, 0);
  assert.equal(plan.report.firstVisible, 25);
  assert.equal(plan.report.afterDeadline, 1);
  assert.equal(read(null, 103).report.checkedAt, 101);
  assert.equal(get(db, card.id).frozen, true);
  const workbench = library(plan.report);
  const [book] = workbench.refresh().batches;
  const { details } = workbench.item(book.id, 1);
  assert.ok(details.samples.includes('核对色差'));
  assert.ok(details.reviewNotes.includes(comparison.procurement.documentNotes[0]));
  const cited = (id) => details.scores[id - 1].refs.map((n) => details.evidence[n - 1]);
  assert.ok(cited(1).some((r) => r.sha && /keepa_trend.*series.buybox/.test(r.source) && r.cited.includes(2)));
  assert.ok(cited(1).some((r) => r.sha && /sp_api_read_only.*FeeDetailList/.test(r.source)));
  assert.ok(cited(16).some((r) => r.sha && /category_demand_report.*dataStatus/.test(r.source)));
  assert.equal(cited(20)[0].url, source.url);
  assert.equal(cited(20)[0].excerpt, source.text);
  assert.doesNotMatch(JSON.stringify(details), /synthetic-reviewer|secret-store|receipt\.png/);
  const savedBatch = JSON.parse(db.prepare('SELECT state FROM rehearsals WHERE id=?').get(id).state);
  assert.equal(savedBatch.decisions, undefined);
  assert.equal(savedBatch.unapplied[0].status, 'failed_known');
  writeFileSync(path, 'changed');
  assert.equal(read(null, 104).report.red, 1);
  assert.equal(displayReport(db, id).hash, plan.report.hash);
  await t.test('真实 CLI 在无 Git 和共享账本的目录读取原定稿并提供同版工作台', async () => {
    const cwd = resolve(folder.path, 'clean');
    const dest = resolve(cwd, '.local/lean');
    mkdirSync(dest, { recursive: true });
    copyRuntime(cwd);
    await backup(db, resolve(dest, 'replay.sqlite'));
    const run = (op) => JSON.parse(execFileSync(process.execPath, ['lean/cli.mjs', op, id],
      { cwd, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    assert.equal(run('report').hash, plan.report.hash);
    const times = run('timing');
    assert.equal(times.registeredAt, plan.report.checkedAt);
    assert.deepEqual(times.outcomes.spending, plan.report.spending);
    assert.equal(times.outcomes.perRegistered, null);
    const host = spawn(process.execPath, ['lean/cli.mjs', 'serve-report', id],
      { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const exit = once(host, 'exit');
    try {
      const [chunk] = await once(host.stdout, 'data', { signal: AbortSignal.timeout(10000) });
      const { url, registered } = JSON.parse(chunk);
      assert.equal(registered, true);
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
      const { batches: [served] } = await (await fetch(url + 'api/library')).json();
      assert.deepEqual([served.id, served.cards.length, served.formalDeliveries], [book.id, 1, 0]);
      const details = await (await fetch(url + 'api/card/' + served.id + '/1')).json();
      assert.equal(details.scores.length, 21);
      assert.match(details.reviewNotes.join(''), /自述.*没有.*本次未取得证明.*实际持有情况未知/);
      assert.match(details.checkout.sources, /适用独立货源 1 家/);
      assert.equal((await fetch(new URL(served.cards[0].img, url))).status, 200);
    } finally {
      host.kill();
      await exit;
    }
  });
});

test('receiving a later quote retains the original and a correction cannot refresh the same evidence allowance', () => {
  using folder = mkdtempDisposableSync(resolve(temp, 'followup-'));
  const read = (fixture) => {
    const { selection, receipt } = fixture.read();
    return { selection, receipt };
  };
  const first = read(checkout(folder.path));
  const next = read(checkout(folder.path, 'shop-b'));
  const state = {
    target: { asin: spec.asin },
    asin: spec.asin,
    version: 1,
    spec,
    prices: { missing: [], options: [{ saleUsd: 50 }] },
  };
  const accept = (answer) => Object.assign(state, investigate(state, answer, null, folder.path));
  accept({ quotes: [first], window: observation });
  accept({ quotes: [next] });
  assert.equal(state.supply.factories, 2);
  assert.equal(state.supply.selected.factory, 'shop-a');
  assert.equal(state.supply.action, 'wait_cost');
  const third = read(checkout(folder.path, 'shop-c'));
  assert.throws(() => accept({ quotes: [third] }), /第三家/);
  const corrected = { ...first, receipt: { file: 'unknown.png', sha256: 'x' } };
  assert.throws(() => accept({ quotes: [corrected] }), /纠正依据/);
  accept({ quotes: [corrected], reason: 'last page disappeared' });
  assert.equal(state.supply.selected.factory, 'shop-b');
  assert.throws(() => accept({ quotes: [first], reason: 'another reread' }), /补核一次/);
});

test('restored checkout reaches both tariff calculations, correction revokes the stop, missing does not score', () => {
  using folder = mkdtempDisposableSync(resolve(temp, 'two-prices-'));
  const first = checkout(folder.path).read();
  const second = checkout(folder.path, 'shop-b').read();
  const { asin } = spec;
  const facts = {
    asin,
    package: { asin, source: 'sp_api_catalog', kg: 0.35, cm: [22, 14, 5], evidence: 'catalog' },
    feeCategory: 'Home and Kitchen',
    materialClasses: ['wood'],
    returnRate: 0.1,
    returnEvidence: 'leaf',
    fx: { cnyPerUsd: 7, source: 'central_parity', observedAt: observation.start },
    referral: [30, 50].map((saleUsd) => ({ asin, saleUsd, feeUsd: saleUsd * 0.15, evidence: 'fees-' + saleUsd })),
    restriction: { asin, status: 'clear', evidence: 'restrictions' },
  };
  const run = (values, offers, changes) =>
    profitability(
      { options: values.map((saleUsd) => ({ saleUsd })) },
      offers,
      { ...facts, ...changes },
      { spec, pricesClosed: true }
    );
  const one = run([50], [first]);
  assert.equal(one.action, 'continue');
  assert.equal(one.selected.scenarios[0].goodsCnyPerSet, 69);
  assert.equal(run([30, 50], [first]).action, 'check_second');
  const both = run([30, 50], [first, second]);
  assert.equal(both.action, 'continue');
  assert.equal(both.crossing, true);
  const stop = run([30], [first, second]);
  assert.equal(stop.action, 'stop');
  const wait = run([50], [first], { returnRate: null });
  const asOf = '2026-12-24';
  const option = (asin, gross, discount) => {
    const history = priceHistory(
      { asin, availableDate: '2025-01-01' },
      {
        asin,
        ts: [89, 1, 0].map((d) => Date.parse(asOf) / 1000 - d * 86400),
        series: { buybox: Array(3).fill(gross), couponHistory: Array(3).fill(discount) },
      },
      asOf
    );
    return { asin, history, ref: { id: asin }, usd: history.selected.medianUsd };
  };
  const dual = (peer, offers, withFee = true) =>
    profitability(
      priceScenarios(option(asin, 52, 2), [peer]),
      offers.map((q) => ({ ...q, goodsCnyPerSet: 120 })),
      withFee ? { ...facts, referral: [...facts.referral, { asin, saleUsd: 50.01, feeUsd: 7.5, evidence: 'fees-50.01' }] } : facts,
      { spec, pricesClosed: true }
    );
  const unpromoted = option('peer', 50.01, null);
  const corrected = dual(unpromoted, [first, second]);
  assert.equal(dual(unpromoted, [first]).action, 'check_second');
  assert.equal(corrected.action, 'continue');
  assert.deepEqual(
    corrected.selected.scenarios.map((s) => (s.margin * 100).toFixed(2)),
    ['29.62', '32.50']
  );
  assert.equal(dual(option('peer', 52.01, 2), [first, second]).action, 'stop');
  const unsupported = { ...first, selection: { ...first.selection, priceConflicts: [
    { scope: 'price', asin: 'peer', feature: 'basic lining', impact: 'premium lining not supplied' },
  ] } };
  const lead = dual(unpromoted, [unsupported, { ...unsupported, factory: 'other', offer: 'other' }]);
  assert.equal(lead.action, 'lead');
  assert.equal(lead.selected.scenarios[1].applicable, false);
  assert.equal(dual(unpromoted, [unsupported, second], false).action, 'wait_cost');
  assert.partialDeepStrictEqual(dual(unpromoted, [unsupported, second]), { action: 'continue', selected: { factory: 'shop-b' } });
  assert.throws(() => research({ step: 'research', supply: lead, scenarios: lead.selected.scenarios }, {}), /盈利/);
  assert.equal(wait.action, 'wait_cost');
  for (const supply of [stop, wait]) assert.throws(() => research({ step: 'research', supply }, {}), /盈利/);
});

test('first-order discount restores the witnessed tier only, preserving paid amount and real MOQ', () => {
  using folder = mkdtempDisposableSync(resolve(temp, 'settlement-'));
  const { record, read } = checkout(folder.path);
  assert.partialDeepStrictEqual(read(), {
    valid: true,
    sets: 200,
    regularGoodsCny: 13800,
    goodsCnyPerSet: 69,
    firstOrder: true,
    paidGoodsCny: 13799,
    firstDiscountCny: 1,
    reconstructed: true,
  });
  for (const change of [
    { paidGoodsCny: 13799.01 },
    { firstDiscountBasis: '' },
    { firstOrder: false },
    { otherDiscounts: true },
    { includesFreight: true },
    { firstDiscountCny: null },
  ]) {
    const other = checkout(folder.path);
    Object.assign(other.record, change);
    assert.equal(other.read().valid, false);
  }
  record.rows[0].tiers = [{ min: 500, unitCny: 69 }];
  assert.equal(read().issue, 'regular_tier');
  const direct = checkout(folder.path);
  Object.assign(direct.record, { regularGoodsCny: 13799, regularBasis: '单行常规价' });
  assert.equal(direct.read().issue, 'single_total');
  direct.record.regularGoodsCny = 13800;
  assert.equal(direct.read().reconstructed, false);
});

test('SKU, supplier, actual view, binding, attachments and observation must all agree before adoption', () => {
  using folder = mkdtempDisposableSync(resolve(temp, 'binding-'));
  for (const mutate of [
    (row) => (row.rows[0].sku = 'round'),
    (row) => (row.rows[0].factory = 'another'),
    (row) => (row.rows[0].unit = '袋'),
    (row) => (row.rows[0].qty = 199),
    (row) => (row.ui.blurred = false),
    (row) => (row.ui.destination = '上海'),
    (row) => (row.observedAt = '2026-12-23T12:00:00Z'),
    (row) => (row.specHash = specHash({ ...spec, version: 2 })),
    (row) => (row.screen.file = 'missing.png'),
    (row) => (row.rows[0].photo.file = 'receipt.png'),
    (row) => (row.rows[0].photo = row.screen),
  ]) {
    const { record, read } = checkout(folder.path);
    mutate(record);
    assert.partialDeepStrictEqual(read(), { valid: false, status: 'pending', sets: 0, goodsCnyPerSet: null });
  }
  const { selection, read } = checkout(folder.path);
  selection.coreEvidence.sku = 'not-selected';
  assert.equal(read().issue, 'core_evidence');
  selection.coreEvidence.sku = 'square';
  Object.assign(selection, { grade: 'yellow', difference: 'rim stitching', check: 'measure clearance' });
  assert.equal(read().issue, 'yellow_basis');
  selection.adverse = 'the narrowest measured rim still fits the same tray';
  assert.equal(read().valid, true);
  selection.grade = 'red';
  assert.equal(read().status, 'pending');
  selection.mismatch = 'Wrong size';
  assert.equal(read().status, 'mismatch');
});

test('mixed checkout uses the actual settlement, records component sum and does not invent minimums', () => {
  using folder = mkdtempDisposableSync(resolve(temp, 'basket-'));
  const { record, selection, read } = checkout(folder.path);
  const mixed = { ...spec, components: [...spec.components, { id: 'insert', perSet: 2 }] };
  record.firstOrder = false;
  delete record.paidGoodsCny;
  delete record.firstDiscountCny;
  Object.assign(record, { regularGoodsCny: 385, regularBasis: '常规商品金额 ¥385' });
  for (const [index, id, qty, unitCny] of [
    [0, 'kit', 100, 2],
    [1, 'insert', 200, 1],
  ]) {
    const line = { id, sku: id, qty, unitCny };
    selection.lines[index] = { ...selection.lines[0], ...line };
    record.rows[index] = { ...record.rows[0], ...line, moq: null, tiers: [{ min: 1, unitCny }], regularBasis: '单价' };
  }
  record.rows.reverse();
  selection.coreEvidence.sku = 'kit';
  const q = read(mixed);
  assert.partialDeepStrictEqual(q, { sets: 100, regularGoodsCny: 385, lineTotalCny: 400, goodsCnyPerSet: 3.85 });
  assert.equal(q.rows[0].moq, null);
  record.rows[0].qty = selection.lines[1].qty = 199;
  assert.equal(read(mixed).valid, false);
});

test('two matching singles form one unit only from the actual same-factory quantity and checkout tier', () => {
  using folder = mkdtempDisposableSync(resolve(temp, 'tray-'));
  const { selection, record, read } = checkout(folder.path);
  const pair = { ...spec, description: 'two matching shell trays', components: [{ id: 'kit', perSet: 2 }] };
  const single = { unit: '只', qty: 200, unitCny: 69 };
  Object.assign(record.rows[0], single, { moq: 1, tiers: [{ min: 1, unitCny: 83 }, { min: 200, unitCny: 69 }] });
  Object.assign(selection.lines[0], single);
  assert.partialDeepStrictEqual(read(pair), {
    selfAssembly: true, factoryComplete: true, sets: 100, goodsCnyPerSet: 138, freightCny: 12,
  });
  record.rows[0].qty = selection.lines[0].qty = 100;
  assert.equal(read(pair).valid, false);
  record.rows[0].qty = selection.lines[0].qty = 200;
  selection.coreEvidence.sameUnit = false; // A smaller single, even in sufficient quantity.
  assert.equal(read(pair).valid, false);
  delete selection.coreEvidence.sameUnit;
  assert.equal(read(pair).status, 'pending');
});

test('individual pieces, sale packs and pack multiples are each converted once', () => {
  using folder = mkdtempDisposableSync(resolve(temp, 'pack-'));
  const { record, selection, read } = checkout(folder.path);
  const ten = { ...spec, components: [{ id: 'kit', perSet: 10 }] };
  Object.assign(record, { regularGoodsCny: 1260, regularBasis: '整单常规价', firstOrder: false });
  delete record.paidGoodsCny;
  delete record.firstDiscountCny;
  const sale = { qty: 126, unitCny: 10, unit: '袋' };
  Object.assign(selection.lines[0], sale);
  Object.assign(record.rows[0], sale, { pieces: 8, multiple: 2, moq: null, tiers: [{ min: 100, unitCny: 10 }] });
  assert.partialDeepStrictEqual(read(ten), { sets: 100, goodsCnyPerSet: 12.6 });
  for (const qty of [124, 125, 500]) {
    record.rows[0].qty = selection.lines[0].qty = qty;
    assert.equal(read(ten).valid, false);
  }
});

const options = { spec, pricesClosed: true, scenarioCount: 2 };
const scenarios = (...values) => values.map((margin) => ({ saleUsd: 40, margin, contributionUsd: margin * 40 }));

test('a single higher reference may fill the fifth slot only for a matching retail kit', () => {
  const cases = [{ saleUsd: 44.99, margin: 0.2373, meetsFloor: false, contributionUsd: 10.68 },
    { saleUsd: 69, margin: 0.4386, meetsFloor: true, contributionUsd: 30.26 }];
  const base = { step: 'preview', review: { passed: true }, scenarios: cases, score: { lower: 50 } };
  const cards = Array.from({ length: 5 }, (_, i) => ({ ...base, id: String(i), asin: 'sample-' + i }));
  const batch = { target: 5, members: Object.fromEntries(cards.map(({ asin, id }) => [asin, { id, key: asin }])) };
  assert.equal(ranked(batch, cards).length, 5);
  assert.equal(eligible({ conservative: true, minMargin: 0.3 }, {}, base), false);
  cards[4].scenarios = [cases[0], { ...cases[1], applicable: false, objection: { feature: 'lining' } }];
  assert.equal(ranked(batch, cards).length, 4);
});

test('a paid smaller variant is not an XL source, while a dearer same-unit offer counts even below margin', () => {
  using folder = mkdtempDisposableSync(resolve(temp, 'size-'));
  const kit = { ...spec, core: 'XL length with tray and cover' };
  const original = checkout(folder.path);
  const first = { ...original.read(kit), scenarios: scenarios(0.42, 0.21) };
  const second = checkout(folder.path, 'shop-b');
  const decide = (...more) => sourcing([first, ...more], { ...options, spec: kit });
  const small = second.selection;
  small.coreEvidence = { ...small.coreEvidence, source: 'small, 48 cm', sameUnit: false };
  const q = second.read(kit);
  assert.equal(q.status, 'mismatch');
  assert.partialDeepStrictEqual(decide(q), { checkedFactories: 2, factories: 1, action: 'check_second' });
  const thirdLead = { specHash: first.specHash, factory: 'shop-c', offer: '003', reason: 'XL cover', ref: 'page 1' };
  assert.equal(sourcing([first, q], { ...options, spec: kit, thirdLead }).action, 'check_third');
  const wrong = { ...first, valid: false, status: 'mismatch' };
  const neither = (hint) => sourcing([wrong, q], { ...options, spec: kit, thirdLead: hint });
  assert.equal(neither({ ...thirdLead, factory: q.factory }).action, 'wait_quote');
  assert.partialDeepStrictEqual(neither(thirdLead), { action: 'check_third', factories: 0, selected: null });
  const third = checkout(folder.path, 'shop-c', '003');
  const expensive = { ...third.read(kit), scenarios: scenarios(0.25, 0.12) };
  assert.partialDeepStrictEqual(sourcing([first, q, expensive], { ...options, spec: kit, thirdLead }),
    { factories: 2, checkedFactories: 3, crossing: true, action: 'continue', selected: { factory: first.factory } });
  assert.equal(decide({ ...expensive, scenarios: expensive.scenarios.map((s) => ({ ...s, applicable: false })) }).action,
    'check_second');
});

test('recalculate stop after correction, keep lower quote and distinguish a lead from a checked supplier', () => {
  using folder = mkdtempDisposableSync(resolve(temp, 'stop-'));
  const first = { ...checkout(folder.path).read(), scenarios: scenarios(0.3, 0.33) };
  assert.equal(sourcing([first], options).action, 'continue');
  assert.equal(sourcing([first], { ...options, pricesClosed: false }).action, 'wait_cost');
  first.scenarios = scenarios(0.33);
  assert.equal(sourcing([first], options).action, 'wait_cost');
  first.scenarios = scenarios(0.27, 0.33);
  assert.equal(sourcing([first], options).action, 'check_second');
  const second = checkout(folder.path, 'shop-b');
  Object.assign(second.record, { firstOrder: false, regularGoodsCny: 13000, regularBasis: '常规整单' });
  second.record.rows[0].unitCny = second.selection.lines[0].unitCny = 65;
  second.record.rows[0].tiers = [{ min: 200, unitCny: 65 }];
  delete second.record.firstDiscountCny;
  delete second.record.paidGoodsCny;
  const other = { ...second.read(), scenarios: scenarios(0.29, 0.35) };
  assert.equal(sourcing([first, { ...other, aliases: [first.factory] }], options).action, 'check_second');
  assert.equal(sourcing([first, { ...other, offer: first.offer }], options).factories, 1);
  assert.partialDeepStrictEqual(sourcing([first, other], options), {
    action: 'continue',
    lower: 0.29,
    upper: 0.35,
    crossing: true,
    selected: { factory: 'shop-b' },
  });
  const thirdLead = {
    specHash: first.specHash,
    ref: 'page-1/3',
    factory: 'shop-c',
    offer: 'new',
    reason: 'Lower complete-kit offer',
  };
  assert.equal(sourcing([first, other], { ...options, thirdLead }).action, 'check_third');
  const third = { ...checkout(folder.path, 'shop-c').read(), scenarios: scenarios(0.3, 0.34) };
  assert.throws(() => sourcing([first, other, third], { ...options, thirdLead }), /线索/);
  assert.equal(
    sourcing([first, other, third], { ...options, thirdLead: { ...thirdLead, offer: third.offer } }).factories,
    3
  );
  assert.equal(sourcing([first, other], { ...options, thirdLead: { ...thirdLead, reason: '' } }).action, 'continue');
  other.scenarios = scenarios(0.26, 0.28);
  first.scenarios = scenarios(0.23, 0.27);
  assert.equal(sourcing([first, other], options).action, 'stop');
  const rejected = (margin) => sourcing([first, other, { ...third, scenarios: scenarios(margin, margin).map((s) =>
    ({ ...s, applicable: false, objection: { asin: 'peer', feature: 'lining', impact: 'price unsupported' } })) }],
    { ...options, thirdLead: { ...thirdLead, offer: third.offer } });
  assert.equal(rejected(0.25).action, 'stop');
  assert.partialDeepStrictEqual(rejected(0.35), { action: 'lead', factories: 2, selected: { factory: third.factory } });
  const exhaustion = {
    specHash: first.specHash,
    pages: [
      { ref: 'page-1', number: 1, more: false, count: 1, rows: [{ offer: first.offer, factory: first.factory }] },
    ],
  };
  const proof = {
    ...options,
    exhaustion,
    root: folder.path,
    material: { results: [first.screen], details: [{ offer: first.offer }] },
  };
  assert.equal(sourcing([first], proof).action, 'check_second');
  exhaustion.pages[0].ref = first.screen.sha256;
  assert.equal(sourcing([first], proof).action, 'stop');
  assert.equal(sourcing([first], { ...proof, knownOffers: [first.offer, other.offer] }).action, 'check_second');
  assert.equal(sourcing([first, { ...other, valid: false, status: 'pending' }], proof).action, 'check_second');
  exhaustion.pages[0].more = true;
  assert.equal(sourcing([first], proof).action, 'check_second');
});

test('a minor approved estimate never creates a complete kit or exempts a second check', () => {
  using folder = mkdtempDisposableSync(resolve(temp, 'extra-'));
  const { selection, read } = checkout(folder.path);
  const kit = {
    ...spec,
    components: [...spec.components, { id: 'loop', perSet: 2, accessory: true, approval: 'owner approval ref' }],
  };
  Object.assign(selection, {
    grade: 'yellow',
    difference: 'missing loops',
    adverse: 'Replacement cost included per set, the purchased kit still holds the load',
    check: 'check loop fit',
    extras: [{ id: 'loop', unitCny: 1, qty: 2, basis: 'observed unit price' }],
  });
  const offer = { ...read(kit), scenarios: scenarios(0.31, 0.34) };
  assert.partialDeepStrictEqual(offer, { factoryComplete: false, goodsCnyPerSet: 71, regularGoodsCny: 13800 });
  assert.equal(sourcing([offer], { ...options, spec: kit }).action, 'check_second');
  kit.components[1].accessory = false;
  assert.equal(read(kit).valid, false);
});

test('a promotional 120 L offer needs an evidenced high tier and cannot waive another independent source', () => {
  using folder = mkdtempDisposableSync(resolve(temp, 'estimate-'));
  const pack = { ...spec, description: '120 L bag with separate shoe compartment' };
  const first = checkout(folder.path);
  Object.assign(first.record, { firstOrder: false, otherDiscounts: true, paidGoodsCny: 12000 });
  assert.equal(first.read(pack).valid, false);
  first.record.estimateBasis = 'Selected size, upper non-promo tier for 200 pieces';
  assert.equal(first.read(pack).issue, 'conservative_basis');
  first.record.rows[0].nonPromotional = true;
  const q = { ...first.read(pack), scenarios: scenarios(0.31, 0.33) };
  assert.partialDeepStrictEqual(q, {
    valid: true, status: 'estimated', basis: 'conservative', estimatedGoodsCny: 13800,
    paidGoodsCny: 12000, freightCny: 12, goodsCnyPerSet: 69,
  });
  assert.equal(q.regularGoodsCny, undefined);
  const decision = (...others) => sourcing([q, ...others], { ...options, spec: pack });
  assert.equal(decision().action, 'check_second');
  const second = checkout(folder.path, 'shop-b');
  const red = quote({ selection: {
    ...second.selection, grade: 'red', mismatch: 'shoe compartment', reason: 'separate compartment not shown',
  } });
  assert.equal(decision(red).factories, 1);
  assert.equal(decision(red).action, 'check_second');
  const verified = { ...second.read(pack), scenarios: scenarios(0.31, 0.33) };
  assert.equal(decision(red, verified).action, 'continue');
  assert.equal(decision(verified).selected.factory, 'shop-b'); // equal price, confirmed amount
  q.scenarios = scenarios(0.21, 0.27);
  assert.equal(decision({ ...verified, scenarios: q.scenarios }).action, 'wait_quote');
  first.record.paidGoodsCny = 13800.01;
  assert.equal(first.read(pack).valid, false);
});
