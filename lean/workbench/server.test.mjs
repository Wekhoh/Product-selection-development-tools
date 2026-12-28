import { test } from 'node:test';
import assert from 'node:assert/strict';
import { score } from '../score.mjs';
import { library, startWorkbench } from './server.mjs';

// Synthetic display inputs, never a signature, candidate or registration.
const image =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const asOf = '2026-12-26';
const sample = {
  categoryId: '12:34',
  dataRange: 'LAST_30_DAYS',
  periodStart: '2026-11-27',
  periodEnd: asOf,
  sampleStatus: 'OK',
  sampleProducts: 100,
  totalSales: 100000,
  competition: 0.513,
  brandConcentration: 0.5709,
  sellerConcentration: 0.5706,
  newCount: 6,
  newSalesRatio: 0.0292,
  newAvgSales: 487,
  raw: 'never-export',
};
function demo(registered, category = sample) {
  const bids = [{ keyword: 'test kit', exactPpc: 0.7, searchVolume: 310, month: '202611' }];
  const market = {
    asOf,
    complete: true,
    ordinary: [
      { asin: 'TEST000002', sameType: true, availableDate: '2025-10-19', monthlySales: 100 },
      { asin: 'TEST000003', sameType: true, availableDate: '2026-10-19', monthlySales: 85, reviewCount: 1 },
    ],
  };
  const scenarios = [40, 35].map((saleUsd, i) => ({
    saleUsd,
    margin: i ? 0.29 : 0.34,
    contributionUsd: i ? 10.15 : 13.6,
    netRevenueUsd: saleUsd,
    meetsFloor: !i,
    afterAdsMargin: i ? 0.14 : 0.19,
    fees: { goodsUsd: 4 },
  }));
  const selected = {
    sets: 200,
    goodsCnyPerSet: 30,
    paidGoodsCny: 5999,
    firstDiscountCny: 1,
    reconstructed: true,
    regularGoodsCny: 6000,
    freightCny: 80,
    rows: [{ sku: 'KIT-1', qty: 200, unit: '件', unitCny: 30 }],
    selection: { grade: 'yellow', difference: '手柄颜色不同', reason: '同一规格', check: '核色' },
  };
  const card = {
    asOf,
    id: 'case-test',
    asin: 'TEST000001',
    version: 2,
    step: 'preview',
    review: { passed: true, reviewer: 'never-export' },
    spec: { description: '样品 <script>测试</script>' },
    target: { title: 'Sample' },
    bids,
    scenarios,
    prices: {
      options: [
        { kind: 'target', saleUsd: 40 },
        { kind: 'competitor', single: true, saleUsd: 35 },
      ],
      note: '1 款有效参照中，1 款达到售价门槛',
      peers: [
        {
          asin: 'TEST000002',
          usd: 35,
          history: {
            selected: {
              from: '2026-09-28',
              through: asOf,
              count: 89,
              recentUsd: 32,
              heavy: true,
            },
          },
        },
      ],
    },
    pages: [{ id: 3, day: asOf, tool: 'asin_list' }],
    refs: [{ id: 2, day: asOf, tool: 'category_report_detail' }],
    evidenceRefs: {
      3: [{ id: 1, path: 'items[].exactPpc' }],
      4: [{ id: 2, path: 'totalSales' }],
      9: [{ id: 2, path: 'sellerConcentration' }],
      12: [{ id: 3, path: 'items[1]' }],
    },
    facts: {},
    supply: { selected, crossing: true },
    entryReason: '实物成套',
    counterEvidence: '定价不稳',
    missing: [],
    risk: 'red',
    checks: {
      rights: { feature: '特定图案', identifier: '标记', risk: '疑似', sources: [] },
      access: { feature: '已初查', sources: [] },
    },
    images: ['target', 'factory', 'factory'].map((type, i) => ({
      type,
      label: ['目标', '款式', '结算'][i],
      data: image,
    })),
    score: score(scenarios, { bids, category, nodeIdPath: sample.categoryId, market }),
  };
  return { mode: 'replay', batch: 'synthetic', asOf, cards: [card], registered, shortfall: 4 };
}

// Only the DOM operations needed for the original workbench reader. All fetches
// below go to the actual loopback listener, including the front-end data reads.
function element(tagName) {
  return {
    tagName,
    dataset: {},
    parts: [],
    get textContent() { return this.parts.map((p) => p?.textContent ?? p).join(' '); },
    set textContent(value) { this.parts = [value]; },
    firstChild: {},
    parentElement: {},
    append(...parts) {
      this.parts.push(...parts);
    },
    replaceChildren(...parts) {
      this.parts = parts;
    },
    querySelector(selector) {
      return selector === '[data-location]' ? null : element();
    },
    prepend() {},
    add() {},
    setAttribute(key, value) { this[key] = value; },
    removeAttribute(key) { delete this[key]; },
    addEventListener() {},
  };
}

const header = new Map();
function installReader(t, location, fetch) {
  const root = element();
  const handlers = {};
  const listen = (name, fn) => { handlers[name] = fn; };
  const globals = {
    fetch,
    location,
    history: { replaceState(_state, _title, path) { location.href = new URL(path, location).href; } },
    window: {
      scrollTo() {},
      addEventListener: listen,
      setTimeout(fn) { handlers.tick = fn; },
      clearTimeout() { delete handlers.tick; },
    },
    document: {
      body: element(),
      createElement: element,
      createElementNS: element,
      querySelector(selector) {
        if (!header.has(selector)) header.set(selector, element());
        return header.get(selector);
      },
      querySelectorAll: () => [],
      getElementById: () => root,
      addEventListener: listen,
    },
    Option: class {},
    matchMedia: () => ({ matches: false }),
    scrollY: 0,
    innerWidth: 1280,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const key in globals) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else delete globalThis[key];
    }
  });
  return { root, handlers };
}

test('工作台读取同版七章、非空竞价、双售价、评分和必要图，不写个人或交付记录', async (t) => {
  const input = demo(true);
  const fixture = input.cards[0];
  fixture.judgements = { 17: { quote: 'powder coated', condition: '室内干燥仓库' } };
  fixture.facts.packageRefs = [{ id: 5, tool: 'sp_api_read_only', hash: 'original-hash', day: asOf }];
  fixture.evidenceRefs[17] = [
    { id: 5, asin: fixture.asin, path: 'attributes.finish_type[0].value' },
    { url: 'https://example.org/finish', text: 'Factual source', day: asOf },
  ];
  fixture.evidenceRefs[12][0].fields = ['parent', 'monthlySales'];
  fixture.evidenceRefs[3][0].keyword = 'test kit';
  const source = library(input);
  const server = await startWorkbench({ library: source, port: 0 });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const host = 'http://127.0.0.1:' + server.address().port;
  const request = globalThis.fetch;
  const get = (path, options) => request(host + path, options);
  const {
    batches: [batch],
    previews,
  } = await (await get('/api/library')).json();
  assert.deepEqual(previews, []);
  assert.equal(batch.rights_flagged, 1);
  assert.equal(batch.yellow, 1);
  const [card] = batch.cards;
  assert.deepEqual([card.demand, card.days, card.share], ['100,000', 30, '57.06%']);
  assert.equal(card.scored, input.cards[0].score.lower.toFixed(2) + '–' + input.cards[0].score.upper.toFixed(2));
  assert.equal(card.cost, '¥30.00');
  assert.equal(card.pre, '29.00%–34.00%');
  const detail = await (await get('/api/card/' + batch.id + '/1')).json();
  assert.equal(detail.uid, card.uid);
  assert.equal(detail.scores.length, 21);
  assert.deepEqual(
    detail.groups.map((g) => g.weight),
    [30, 10, 21, 10, 10, 5, 9, 5]
  );
  assert.deepEqual(
    detail.newcomers.map((m) => [m.asin, m.days]),
    [['TEST000003', 68]]
  );
  assert.match(detail.evidence[detail.scores[8].refs[0] - 1].source, /category_report_detail.*sellerConcentration/);
  assert.match(detail.evidence[detail.scores[11].refs[0] - 1].source, /asin_list.*items\[1\]/);
  assert.match(detail.evidence[detail.scores[11].refs[0] - 1].source, /parent、monthlySales/);
  assert.equal(detail.evidence[detail.scores[16].refs[0] - 1].sha, 'original-hash');
  assert.match(detail.evidence[detail.scores[2].refs[0] - 1].source, /test kit/);
  assert.deepEqual(
    detail.scenes.map((s) => s.sale),
    [40, 35]
  );
  assert.doesNotMatch(JSON.stringify([detail, batch]), /never-export|NaN|undefined/);
  for (const fig of detail.figures) {
    const response = await get(fig.src);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await response.arrayBuffer()).toString('base64'), image.split(',')[1]);
  }
  const original = await (await get(batch.report)).text();
  assert.match(original, /&lt;script&gt;/);
  assert.match(original, /毛利跨线，仅目标价 \$40.00 达到 30%/);
  assert.match(original, /有效 89 天.*近 30 天中位价 \$32.00.*有大额优惠/);
  assert.match(original, /未含国内到深圳运费/);
  assert.match(original, /100,000 件/);
  assert.match(original, /57\.06%/);
  assert.equal(original.match(/<li>/g).length, 21);
  assert.match(original, /powder coated.*室内干燥仓库.*attributes.finish_type.*example.org\/finish/);
  assert.doesNotMatch(original, /<script>|never-export/);
  assert.match(await (await get(batch.href)).text(), /assets\/app.js/);
  for (const asset of [
    'app.js',
    'common.js',
    'board.js',
    'detail.js',
    'reader.js',
    'ui.js',
    'base.css',
    'reader.css',
  ]) {
    const response = await get('/assets/' + asset);
    assert.equal(response.status, 200);
    assert.ok((await response.arrayBuffer()).byteLength);
  }
  assert.equal((await get('/personal', { method: 'POST' })).status, 405);
  assert.equal((await get('/assets/server.mjs')).status, 404);
  assert.equal((await get('/api/library', { headers: { origin: 'https://example.org' } })).status, 403);
  assert.equal((await get('/preview/' + batch.id)).status, 404);

  const { root } = installReader(t, new URL(batch.href, host), get);
  const { loadCatalog } = await import('./common.js');
  const { comparisonFields, comparisonTable } = await import('./ui.js');
  assert.deepEqual(
    comparisonFields([card], ['demand', 'share']).map((f) => f.read(card)),
    ['小类 100,000 件 / 30 天', '57.06%']
  );
  const matrix = comparisonTable([card, { ...card, n: 2 }], {
    diff: false,
    corner: element('th'),
    header: (c) => ({ ...element('th'), textContent: c.title }),
  });
  assert.ok(matrix.table.textContent.includes(card.title));
  const { readDetail, mountReader } = await import('./reader.js');
  const view = {};
  const render = mountReader(await loadCatalog(), view);
  render();
  assert.match(root.textContent, /隔离登记/);
  assert.match(root.textContent, /缺口 4/);
  assert.match(root.textContent, /首张签审 未知，可见 未知.*120 分钟有效 未知/);
  for (const [key, pattern] of Object.entries({
    summary: /实物成套/,
    score: /全部 21/,
    market: /\$0\.70/,
    money: /竞品单款价/,
    sample: /还原常规裸货价/,
    risk: /特定图案/,
    proof: /items\[\].exactPpc/,
  })) {
    location.hash = '#p1-' + key;
    view.detail = await readDetail(location, view.detail);
    render();
    assert.match(root.textContent, pattern);
    if (key === 'market') {
      assert.match(root.textContent, /100,000 件.*12:34.*2026-11-27 至 2026-12-26.*100 款/);
      assert.match(root.textContent, /51\.30%.*57\.09%.*57\.06%.*6\.00%.*2\.92%.*487 件/);
      assert.match(root.textContent, /TEST000003.*68/);
      assert.doesNotMatch(root.textContent, /销量待核/);
    }
    if (key === 'score') assert.match(root.textContent, /powder coated.*仓储条件.*室内干燥仓库/);
    if (key === 'proof') assert.match(root.textContent, /sp_api_read_only.*original-hash.*Factual source.*查看公开原件/);
    assert.doesNotMatch(root.textContent, /无法打开|undefined|NaN/);
  }
});

test('按高成本估算保留实付与运费，每个售价的余量、券费和反证分别可查', async (t) => {
  const report = demo(true);
  const [card] = report.cards;
  const q = card.supply.selected;
  delete q.regularGoodsCny;
  delete q.firstDiscountCny;
  Object.assign(q, {
    basis: 'conservative', reconstructed: false, estimatedGoodsCny: 6000,
    estimateBasis: '所选行常规阶梯 <200件> test@example.org', paidGoodsCny: 5432,
  });
  card.supply.onlyEstimatePasses = true;
  card.supply.comparison = { goodsCnyPerSet: 45, scenarios: [{ margin: 0.29 }, { margin: 0.23 }] };
  card.facts.restriction = { status: 'brand_only' };
  card.demand = [{ channel: 'MONTH', metric: 'purchaseVolume', status: 'truncated' }];
  card.prices.target = { ...card.prices.peers[0], asin: card.asin, usd: 40 };
  card.prices.peers.push(
    { ...card.prices.peers[0], asin: 'TEST000004', usd: 25 },
    { asin: 'TEST000005', status: 'failed' },
    { asin: 'TEST000006', status: 'truncated' }
  );
  card.prices.note = '2 款有效参照中，1 款达到售价门槛';
  card.score.market.selected[0].natural = 0;
  card.scenarios.forEach((s, i) => {
    s.costRoomUsd = i ? -0.35 : 1.6;
    s.fees.couponUsd = i ? null : 0;
    s.weightConflict = { itemKg: 0.9, packageKg: 0.35, feesChanged: false };
  });
  const book = library(report);
  const [batch] = book.refresh().batches;
  const { summary, details } = book.item(batch.id, 1);
  installReader(t, new URL('http://127.0.0.1/'), assert.fail);
  const { board } = await import('./board.js');
  const { renderDetail } = await import('./detail.js');
  const read = (part) => renderDetail(summary, details, part, part, batch.cards).textContent;
  const grid = board({ ...batch, state: { selected: [], view: 3 } }, summary, batch.cards);
  const html = book.read(batch.id).html;
  for (const output of [grid.textContent, read('summary'), read('sample'), html]) {
    assert.match(output, /按高成本估算/);
    assert.doesNotMatch(output, /补件估算|常规结算|还原常规|厂家实结|test@example|undefined|NaN/);
  }
  assert.match(html, /裸货 ¥6000.00.*&lt;200件&gt;.*实付商品金额 ¥5432.00.*国内运费另列 ¥80.00/);
  assert.match(read('money'), /每套成本余量.*\+\$1\.60.*−\$0\.35.*费用不变.*不能当作可降价幅度/);
  assert.match(read('money'), /优惠券费用.*\$0\.00.*未知，暂未扣/);
  assert.match(read('score'), /月购买量数据截断/);
  assert.match(read('market'), /\$25\.00.*低于价线.*请求失败.*数据截断.*自然流量占比.*0\.00%/);
  assert.match(read('risk'), /限制该品牌刊登/);
  assert.match(read('sample'), /齐套对照.*¥45\.00.*23\.00%–29\.00%/);
});

test('只剩目标价时披露另一侧缺口，普通实结与补件估算分别列示', () => {
  const report = demo(false);
  const [card] = report.cards;
  card.prices.options.pop();
  card.prices.peers = [{ asin: 'TEST000002', status: 'not_requested' }];
  card.prices.note = '暂无有效竞品价';
  card.scenarios.pop();
  card.score = score(card.scenarios);
  card.supply.crossing = false;
  Object.assign(card.supply.selected, { basis: 'regular', reconstructed: false, extraCnyPerSet: 1, goodsCnyPerSet: 31 });
  const book = library(report);
  const [batch] = book.refresh().previews;
  const { summary, details: { checkout } } = book.item(batch.id, 1);
  assert.match(summary.why, /缺达标竞品价/);
  assert.match(checkout.settlement, /实结 ¥6000\.00/);
  assert.match(checkout.money, /¥6200\.00.*含补件估算/);
  assert.match(book.read(batch.id).html, /TEST000002.*未查/);
});

test('样本缺项不借用其他集中度，真实零、无适用均值与无效类目分开', () => {
  function projected(category) {
    const book = library(demo(true, category));
    return book.item(book.refresh().batches[0].id, 1);
  }
  const missing = projected({ ...sample, sellerConcentration: null, newAvgSales: null });
  assert.equal(missing.summary.share, '—');
  assert.equal(missing.summary.demand, '100,000');
  assert.equal(missing.details.scores[8].range, null);
  assert.match(missing.details.scores[10].result, /平均月销量暂缺/);
  const empty = projected({ ...sample, totalSales: 0, newCount: 0, newAvgSales: 0 });
  assert.deepEqual([empty.summary.demand, empty.summary.share], ['0', '—']);
  assert.deepEqual(empty.details.scores[9].range, [0, 0]);
  assert.match(empty.details.scores[10].result, /无新品/);
  const other = projected({ ...sample, categoryId: 'other' });
  assert.deepEqual([other.summary.demand, other.summary.share], ['—', '—']);
  assert.doesNotMatch(JSON.stringify(other.details.competition), /57\.06%/);
});

test('预览只在预览入口出现，缺图或不受信的图源不可显示', async (t) => {
  const report = demo(false);
  const server = await startWorkbench({ library: library(report) });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const get = (path) => fetch('http://127.0.0.1:' + server.address().port + path);
  const {
    batches,
    previews: [book],
  } = await (await get('/api/library')).json();
  assert.deepEqual(batches, []);
  assert.equal((await get(book.href)).status, 200);
  assert.equal((await get('/batch/' + book.id)).status, 404);
  assert.match(await (await get(book.report)).text(), /已审预览 · 未登记/);
  report.cards[0].review.passed = false;
  assert.throws(() => library(report), /已审/);
  report.cards[0].review.passed = true;
  report.cards[0].images[0].data = 'https://example.org/photo';
  assert.throws(() => library(report), /本地商品图/);
  report.cards[0].images.shift();
  assert.throws(() => library(report), /缺目标图/);
});

test('同一入口增改、重排、撤回、故障恢复和定稿，旧详情与图片不能跨版', async (t) => {
  const sample = demo(false);
  const at = (minutes) => Date.parse('2026-12-26T00:00:00.000Z') + minutes * 60_000;
  const report = {
    ...sample, mode: 'selection', target: 5, cards: [], shortfall: 5, deadline: at(130),
    timing: { observationAt: at(120), validAt120: null },
  };
  const makeCard = (n) => ({
    ...sample.cards[0], mode: report.mode, batch: report.batch, id: 'test-' + n,
    asin: 'TEST00000' + n, spec: { description: '测试款 ' + n },
  });
  let failing = false;
  const server = await startWorkbench({
    readReport() {
      if (failing) throw Error('never-export');
      return report;
    },
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = new URL('http://127.0.0.1:' + server.address().port + '/');
  const request = globalThis.fetch;
  const get = (path, options) => request(new URL(path, url), options);
  const preview = async () => (await (await get('/api/library')).json()).previews[0];
  assert.equal((await get('/')).status, 200);

  // Hold an already returned response while the open reader changes versions.
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let delay;
  const { root, handlers } = installReader(t, url, async (path, options) => {
    const response = await get(path, options);
    if (delay && path.startsWith('/api/card/')) {
      const data = await response.json();
      started.resolve();
      await release.promise;
      return { ok: true, json: () => data };
    }
    return response;
  });
  await import('./app.js');
  assert.match(root.textContent, /暂无入选.*缺口 5/);
  assert.equal(header.get('.bookItem')['aria-disabled'], 'true');

  report.cards = [makeCard(1)];
  report.shortfall = 4;
  Object.assign(report.timing, { firstReviewed: at(30), firstVisible: at(31) });
  await handlers.tick();
  assert.equal(header.get('.bookItem')['aria-disabled'], undefined);
  assert.match(root.textContent, /未登记.*测试款 1.*首张签审 .*08:30:00.000，可见 .*08:31:00.000/);
  const before = await preview();
  assert.equal(before.formalDeliveries, 0);
  location.hash = '#p1-summary';
  failing = true;
  await handlers.hashchange();
  assert.match(root.textContent, /暂时无法打开/);
  failing = false;
  await handlers.tick();
  assert.match(root.textContent, /实物成套/);
  const { readDetail } = await import('./reader.js');
  const old = await readDetail(location, null, undefined, before.id);

  report.cards[0].entryReason = '更新后入选依据';
  report.cards[0].version++;
  for (const path of [before.href, before.report, before.cards[0].img, '/api/card/' + before.id + '/1'])
    assert.equal((await get(path)).status, 404);
  const changed = await preview();
  const detail = await readDetail(location, old, undefined, changed.id);
  assert.equal(detail.data.uid, changed.cards[0].uid);
  assert.notEqual(detail.data.uid, old.data.uid);
  await handlers.tick();
  assert.match(root.textContent, /更新后入选依据/);
  report.cards.unshift(makeCard(2));
  report.shortfall--;
  await handlers.tick();
  assert.equal(location.hash, '#p2-summary');
  assert.match(root.textContent, /更新后入选依据/);

  delay = true;
  location.hash = '#p1-summary';
  const opening = handlers.hashchange();
  await started.promise;
  report.cards = [];
  report.shortfall = 5;
  await handlers.tick();
  release.resolve();
  await opening;
  assert.equal(location.hash, '');
  assert.match(root.textContent, /暂无入选.*缺口 5/);
  assert.doesNotMatch(root.textContent, /测试款/);
  assert.equal(header.get('.edition').textContent, '');
  assert.equal(header.get('.bookItem').href, undefined);

  document.hidden = true;
  await handlers.visibilitychange();
  assert.equal(handlers.tick, undefined);
  report.cards = [1, 2, 3, 4].map(makeCard);
  report.shortfall = 1;
  report.timing.validAt120 = 4;
  document.hidden = false;
  await handlers.visibilitychange();
  assert.match(root.textContent, /测试款 4.*缺口 1.*第五张签审 未知.*120 分钟有效 4 张/);
  const four = await preview();
  failing = true;
  await handlers.tick();
  assert.match(root.textContent, /暂不可用/);
  assert.equal(header.get('.catalogStatus').hidden, false);
  assert.doesNotMatch(root.textContent, /测试款/);
  const unavailable = await get(four.cards[0].img);
  assert.equal(unavailable.status, 500);
  assert.doesNotMatch(await unavailable.text(), /never-export/);

  failing = false;
  await handlers.tick();
  assert.match(root.textContent, /测试款 4/);
  assert.equal(header.get('.catalogStatus').hidden, true);
  Object.assign(report.timing, { fifthReviewed: at(127), fifthVisible: at(128) });
  report.cards.push(makeCard(5));
  Object.assign(report, { shortfall: 0, registered: true, formalDeliveries: 5, checkedAt: at(129), afterDeadline: 0 });
  const frozen = structuredClone(report);
  await handlers.tick();
  assert.match(root.textContent, /第五张签审 .*10:07:00.000，可见 .*10:08:00.000.*120 分钟有效 4 张/);
  assert.match(root.textContent, /授权截止 .*10:10:00.000.*正式登记 .*10:09:00.000，共 5 张/);
  assert.equal(handlers.tick, undefined);
  assert.equal((await get(four.report)).status, 404);
  assert.deepEqual(report, frozen);
});

test('旧版登记不替代签审，已知零和未知分开，原报告安全展示提前收口原因', () => {
  const report = {
    ...demo(false), mode: 'selection', cards: [], shortfall: 5, registered: true, formalDeliveries: 0,
    checkedAt: 100, firstVerified: 100, fifthVerified: 100, closeReason: '尚有未查项 <script> & test@example.org',
  };
  const source = library(report);
  const [batch] = source.refresh().batches;
  const { html } = source.read(batch.id);
  assert.match(html, /首张签审 未知.*第五张签审 未知.*120 分钟有效 未知.*共 0 张.*收口原因 · 尚有未查项 &lt;script&gt; &amp;/);
  assert.doesNotMatch(html, /<script>|example\.org/);
});
