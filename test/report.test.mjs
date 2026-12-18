import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { scoreBatch, isUsableActivePricingScenario } from '../src/scoring.mjs';
import { applyPeerComparabilityRulings } from '../src/peer-comparability-rulings.mjs';
import { attachCandidateEvidenceReview } from '../src/pipeline.mjs';
import { freezeEvidenceReviewPacket, runCodexEvidenceReview } from '../src/openai/index.mjs';
import { renderReport, safeHttpUrl } from '../src/report.mjs';
import { attachSelectionPresentation } from '../src/selection-presentation.mjs';
import { attachAssemblyLedger, buildRunLedger } from '../src/selection-ledger.mjs';
import { openSelectionStore } from '../src/store.mjs';
import { normalizeCanonical1688QuoteInput } from '../src/live-assembly.mjs';
import { bindQuoteEvidence } from './helpers/selection-evidence.mjs';
import {
  loadR59Profile,
  loadSyntheticBatch,
  TINY_PNG_DATA_URI,
  makeSeasonalCandidate,
  makeStage4OrganizerTrayCandidate,
  withTempDir,
  withTempDirAsync,
} from './helpers/test-fixtures.mjs';

const profile = loadR59Profile();
const fixture = loadSyntheticBatch();
const embeddedPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFz8AAAAASUVORK5CYII=';

test('Chinese cards distinguish complete point/range totals from supported partial points and all 21 rows', () => {
  const result = scoreBatch(fixture, profile);
  const html = renderReport(result, fixture);
  assert.match(html, /lang="zh-CN"/);
  assert.match(html, /完整总分/);
  assert.match(html, /已支持分数/);
  assert.match(html, /证据覆盖权重/);
  assert.match(html, /完整总分待补证/);
  assert.match(html, /89\.75[–—-]90\.5/);
  assert.equal((html.match(/data-item-id=/g) ?? []).length, 63);
  assert.equal((html.match(/data-group-id=/g) ?? []).length, 24);
  assert.match(html, /正常新品：固定示例/);
  assert.match(html, /满30天同任务正常起步新品强制纳入/);
  assert.match(html, /独立类目参照/);
  assert.doesNotMatch(html, /相对数量分|包含弱表现与仍合格的退出样本/);
  assert.match(html, /原始精确竞价/);
});

test('cards display a supported demand interval and its basis rather than an unknown or midpoint input', () => {
  const batch = structuredClone(fixture);
  Object.assign(batch.candidates[0].metrics.purchase_demand_scale, {
    value: null, value_range: [100, 500], coherent: true,
    range_basis: '同一合成样本的有据范围 <bound>',
  });
  const html = renderReport(scoreBatch(batch, profile), batch);
  const row = html.match(/data-item-id="purchase_demand_scale"[\s\S]*?<p class="source">/)?.[0];
  assert.match(row, /1–2 \/ 4 分/);
  assert.match(row, /100–500 件/);
  assert.match(row, /同一合成样本的有据范围 &lt;bound&gt;/);
  assert.doesNotMatch(row, /输入：未知|输入：300/);
});

test('untrusted copy is escaped, source URLs are limited to HTTP(S), and SVG or remote images are omitted', () => {
  const batch = structuredClone(fixture);
  const attack = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
  batch.presentation.title = attack;
  batch.presentation.summary = attack;
  batch.presentation.discovery = [{ label: attack, detail: attack, source: attack, url: 'javascript:alert(1)' }];
  batch.candidates[0].label = attack;
  batch.candidates[0].presentation.summary = attack;
  batch.candidates[0].presentation.image_data_uri = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=';
  batch.candidates[0].presentation.blockers = [{ problem: attack, next_step: attack }];
  batch.candidates[0].presentation.procurement = [{ label: attack, value: attack, source: attack, url: 'file:///private-record' }];
  batch.candidates[0].presentation.market_references = [{ label: attack, value: attack, note: attack, url: 'javascript:alert(1)' }];
  batch.candidates[0].evidence[0].url = 'data:text/html,<script>alert(3)</script>';
  const html = renderReport(scoreBatch(batch, profile), batch);
  assert.ok(html.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'));
  assert.doesNotMatch(html, /<script\b|<img src=x|href="(?:javascript|file|data):|data:image\/svg\+xml/);
  assert.match(html, /script-src 'none'/);
  assert.match(html, /connect-src 'none'/);
  for (const value of ['javascript:alert(1)', 'data:text/html,hello', 'file:///local', 'https://user:password@example.com/', null, {}]) assert.equal(safeHttpUrl(value), null);
  assert.equal(safeHttpUrl('https://example.com/source?q=1&v=2'), 'https://example.com/source?q=1&v=2');
  assert.equal(safeHttpUrl('http://example.com/source'), 'http://example.com/source');
});

test('optional presentation shapes are defensive and a missing total is not displayed as zero', () => {
  const batch = structuredClone(fixture);
  batch.presentation.timings = [{ label: '待测量', seconds: null }, null];
  batch.candidates[2].presentation = { summary: {}, blockers: [null, {}, { problem: '仍缺费用', next_step: 3 }], procurement: [null, 'bad'], economics_details: {} };
  const html = renderReport(scoreBatch(batch, profile), batch);
  const pendingCard = html.match(/<article\b[^>]*id="candidate-3"[\s\S]*?<\/article>/)?.[0];
  assert.ok(pendingCard);
  assert.match(pendingCard, /完整总分待补证/);
  assert.doesNotMatch(pendingCard, /完整总分\s*<strong>0/);
  assert.match(pendingCard, /已支持分数 70/);
  assert.match(pendingCard, /证据覆盖权重 70 \/ 100/);
  assert.match(html, /未测量/);
});

test('only embedded raster images with a matching file signature are rendered', () => {
  const batch = structuredClone(fixture);
  batch.candidates[0].presentation.image_data_uri = embeddedPng;
  batch.candidates[0].presentation.image_alt = '合成测试像素，非产品图';
  const result = scoreBatch(batch, profile);
  assert.ok(renderReport(result, batch).includes(`src="${embeddedPng}"`));
  for (const invalid of ['https://example.com/photo.png', 'data:image/png;base64,PHN2Zz48L3N2Zz4=']) {
    batch.candidates[0].presentation.image_data_uri = invalid;
    assert.doesNotMatch(renderReport(result, batch), /<img\b/);
  }
});

test('known exclusions and deferrals are not mislabeled as missing score evidence', () => {
  const batch = structuredClone(fixture);
  batch.candidates = [batch.candidates[0], structuredClone(batch.candidates[0])];
  batch.candidates[0].id = 'synthetic-excluded';
  Object.assign(batch.candidates[0].judgments.specific_design_rights, { anchor: 0, proven_conflict: true });
  batch.candidates[1].id = 'synthetic-deferred';
  batch.candidates[1].screening.lifecycle_deferred = true;
  const html = renderReport(scoreBatch(batch, profile), batch);
  const excluded = html.match(/<article\b[^>]*data-queue="excluded"[\s\S]*?<\/article>/)?.[0];
  const deferred = html.match(/<article\b[^>]*data-queue="deferred"[\s\S]*?<\/article>/)?.[0];
  assert.ok(excluded?.includes('当前规格已排除，不列完整总分'));
  assert.ok(deferred?.includes('本期暂缓，不列完整总分'));
  assert.doesNotMatch(excluded, /完整总分待补证/);
  assert.doesNotMatch(deferred, /完整总分待补证/);

  const belowFloor = structuredClone(fixture);
  belowFloor.candidates = [belowFloor.candidates[0]];
  for (const scenario of belowFloor.candidates[0].economics.scenarios) {
    scenario.margin.value = 0.20;
    scenario.contribution_usd.value = 8;
    scenario.cost_ledger.lines.find(line => line.id === 'procurement').amount_usd += 12;
  }
  belowFloor.candidates[0].presentation.blockers = [{ problem: '有据毛利低于硬线', next_step: '排除当前规格。' }];
  const failedMargin = renderReport(scoreBatch(belowFloor, profile), belowFloor);
  assert.match(failedMargin, /费用已算出，但该方案不满足毛利条件/);
  assert.match(failedMargin, /已计分权重 70 \/ 100/);
  assert.match(failedMargin, /不满足合格评分条件 2 项；待补证 0 项/);
  assert.match(failedMargin, /排除原因与后续处理/);
  assert.doesNotMatch(failedMargin, /需要解决的缺口|完整情景尚待补证/);

  belowFloor.candidates[0].metrics.purchase_demand_scale.value = null;
  const excludedWithGap = renderReport(scoreBatch(belowFloor, profile), belowFloor);
  assert.match(excludedWithGap, /不满足合格评分条件 2 项；待补证 1 项/);
  assert.match(excludedWithGap, /需要解决的缺口/);
});

test('unsupported economic records never display a margin pass, including stale eligibility-only diagnostics', () => {
  for (const change of [
    scenario => { scenario.coherent = false; },
    scenario => { scenario.saleable_unit = 'another synthetic bundle'; },
    scenario => { delete scenario.assumptions; },
  ]) {
    const batch = structuredClone(fixture);
    batch.candidates = [batch.candidates[0]];
    change(batch.candidates[0].economics.scenarios[0]);
    const result = scoreBatch(batch, profile);
    let html = renderReport(result, batch);
    assert.ok(!html.includes('该情景满足毛利条件。'));
    assert.ok(html.includes('费用情景的规格、可售单位、假设或编号存在未解决的问题。'));
    const savedDiagnostic = result.candidates[0].diagnostics.economics.scenarios[0];
    delete savedDiagnostic.coherence_supported;
    savedDiagnostic.margin_eligible = true;
    html = renderReport(result, batch);
    assert.ok(!html.includes('该情景满足毛利条件。'));
  }
  assert.ok(renderReport(scoreBatch(fixture, profile), fixture).includes('该情景满足毛利条件。'));
});

test('r58 curatorial studio gallery embeds offline WOFF2 fonts, Polar Rose SVG, hero plinth crops, and CSS lightbox without script or path leaks', () => {
  const batch = structuredClone(fixture);
  batch.candidates[0].presentation.hero_image_data_uri = embeddedPng;
  batch.candidates[0].presentation.short_title = '合成测试短标题';
  batch.candidates[0].presentation.next_checks = ['排产复核—请确认：周五能否出货'];
  batch.candidates[0].presentation.subtitle_en = 'Synthetic Machined Block Pair';
  batch.candidates[0].presentation.contact_sheet_data_uri = embeddedPng;
  batch.candidates[0].presentation.procurement = [
    { label: 'NestedHeroProbe', value: { hero_image_data_uri: 'file:///Users/LeakHeroProbe/secret.png' } },
  ];
  const result = scoreBatch(batch, profile);
  const html = renderReport(result, batch);
  assert.match(html, /meta name="text-scale" content="scale"/);
  assert.match(html, /font-src data:; script-src 'none'; connect-src 'none'/);
  assert.match(html, /@font-face\{font-family:"Hanken Grotesk"/);
  assert.match(html, /@font-face\{font-family:"Newsreader";font-style:italic/);
  assert.match(html, /class="exhibition-reel"/);
  assert.match(html, /class="split-stage"/);
  assert.match(html, /class="rose-svg"/);
  assert.equal((html.match(/class="rose-sector/g) ?? []).length, 24);
  assert.equal((html.match(/data-group-id=/g) ?? []).length, 24);
  assert.equal((html.match(/data-item-id=/g) ?? []).length, 63);
  assert.match(html, /合成测试短标题/);
  assert.ok(html.includes('<td class="matrix-check">排产复核 · 请确认：周五能否出货</td>'));
  assert.match(html, /Synthetic Machined Block Pair/);
  assert.match(html, /id="candidate-1-sheet-zoom" class="css-lightbox"/);
  assert.equal(html.includes('LeakHeroProbe'), false, 'nested hero_image_data_uri path must be redacted');
  assert.doesNotMatch(html, /—/, 'r58 report template must emit zero U+2014 em-dashes');

  // Invalid hero_image_data_uri must not emit <img>
  const badBatch = structuredClone(fixture);
  badBatch.candidates[0].presentation.hero_image_data_uri = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=';
  assert.doesNotMatch(renderReport(scoreBatch(badBatch, profile), badBatch), /<img\b/);
});

test('shareable report text masks contacts and user paths while keeping business details and public URLs', () => {
  const batch = structuredClone({ ...fixture, candidates: [fixture.candidates[0]] });
  const [candidate] = batch.candidates;
  const safe = '[REDACTED_EMAIL] [REDACTED_PHONE] ~/quote.txt';
  // Give each output a business label. Deleting the whole text must also fail.
  const visible = [];
  function withContact(label, since = 58) {
    visible.push({ label, since });
    return `${label} test.user@supplier.cn 415-555-0199 C:/Users/LocalProbe/quote.txt`;
  }

  Object.assign(batch.presentation, {
    title: withContact('批次标题'),
    summary: withContact('批次摘要'),
    discovery: [{ label: '线索发现', detail: withContact('发现说明'), source: withContact('线索来源') }],
    timings: [{ label: '耗时阶段', seconds: 12, note: withContact('执行人') }],
    limitations: [withContact('边界限制')],
  });
  batch.packaging_redesign_shortlist = [{
    form_id: 'pkg-rescue-probe', eligible: true, price_usd: 35, overshoot_mm: 4,
    original_margin: 0.27, redesigned_margin: 0.33,
    offending_side: 'longest',
    label: withContact('改包装候选'), summary_zh: withContact('压缩包装说明'),
  }];
  const publicDoc = 'https://example.com/Users/keepme';
  candidate.label = withContact('候选产品');
  candidate.form = withContact('可售规格');
  Object.assign(candidate.presentation, {
    summary: withContact('候选摘要') + ' 请核对公开文档 ' + publicDoc + ' 与 https://example.com/home/keepme' +
      ' 本地 /Users/alice_secret/doc.txt 共享 \\\\fileserver\\Users\\bob_secret\\quote.txt',
    subtitle_en: withContact('Subtitle'),
    image_data_uri: embeddedPng,
    one_time_lab_fee_note: withContact('一次性实验室检测费', 59) + '（不摊进单件）',
    concept_images: [{
      data_uri: embeddedPng,
      title: withContact('概念图标题'),
      caption: withContact('概念图说明'),
      alt: withContact('概念图替代文本'),
    }],
    risks: [
      '风险一：' + withContact('联系') + ' 核对报价',
      {
        label: '结构风险',
        value: withContact('风险说明'),
        note: withContact('风险附注'),
        source: withContact('风险来源'),
      },
    ],
    next_checks: [
      '下一步：向 next.check@factory.cn 要包材尺寸',
      '补查：' + withContact('确认套装'),
      { problem: withContact('待查项目'), next_step: withContact('跟进') },
    ],
    blockers: [{ problem: withContact('阻断问题') + '（通过旺旺核对）', next_step: withContact('处置') }],
    procurement: [{
      label: withContact('采购联系'),
      value: withContact('采购报价'),
      note: withContact('采购附注'),
      source: withContact('采购来源'),
    }],
  });
  candidate.evidence[0].source = withContact('来源');
  Object.assign(candidate.metrics.purchase_demand_scale, {
    value: null, value_range: [100, 500], coherent: true,
    range_basis: withContact('区间依据'),
    niche: withContact('需求市场'),
    period: withContact('需求窗口'),
  });
  Object.assign(candidate.metrics.low_return_preference, {
    niche: withContact('退货市场'),
    category: withContact('退货类目'),
    period: withContact('退货窗口'),
  });
  candidate.discovery = {
    label: '发现路径', description: '来源说明', leads: [],
    store_leads: [{
      lead_id: 'ld-url-keep', phrase_or_title: '保真链接测试', source_channel: 'reddit',
      source_ref: publicDoc, observed_at: '2026-11-26', disposition: 'product',
    }],
  };
  candidate.sp_api_calibration = {
    asin: 'B0SPAPI01', stale_dimension_alert: true, stale_dimension_note: withContact('尺寸陈旧'),
    restrictions: { status: withContact('限售') },
  };
  // Kept as leak probes. The current report does not display these two notes.
  candidate.peer_package_calibration = {
    valid: true, peer_count: 3,
    median_pkg: { length_in: 10, width_in: 6, height_in: 4, unit_weight_lb: 1.2 },
    supplier_borderline_alert: true, sample_warning_tag: '压线 warn-tag@probe.cn',
    supplier_borderline_note: '压线注 peer-note@probe.cn',
  };
  candidate.review_notes = [
    withContact('复核字符串'),
    { kind: 'CALIBRATION_NOTE', reviewer: 'Alice Reviewer', note: withContact('复核对象') },
  ];

  const scored = scoreBatch(batch, profile);
  const [card] = scored.candidates;
  const item = id => card.items.find(row => row.id === id);
  card.diagnostics.operational_disclosures = [{
    id: 'ops_probe', status: 'needs_check', label: withContact('核查项'), note: withContact('排雷备注'),
  }];
  item('purchase_demand_scale').reason = withContact('分项说明') + '（旺旺核对）';
  const bid = item('relevant_purchase_entry_bid');
  bid.unbid_after_all_tiers = true;
  bid.deduction_note = withContact('扣分说明');
  bid.long_tail_opportunistic_terms = [{ query: withContact('长尾词'), volume: 120 }];
  Object.assign(bid.entries[0], {
    query: withContact('主购买词'), combined_point: 1.15,
    low_exposure_baseline: true, low_exposure_note: withContact('低曝光'),
  });
  bid.entries.push({
    query: withContact('备用词'), volume: 200, source_label: 'sif_only', combined_point: null,
    sources: {
      sellersprite: { point: null },
      sif: { point: null, reason: withContact('SIF缺值'), strategy_fallback_note: withContact('策略回退') },
    },
  });
  Object.assign(item('low_rating_sales_performance'), {
    absence_note: withContact('无新品'),
    rolling_source_disclosure: withContact('滚动披露', 59),
    stratified_disclosure: withContact('新品分层披露'),
    stratified_note: withContact('分层附注'),
  });
  const nc = card.diagnostics.newcomers;
  Object.assign(nc, {
    no_qualifying_examples: true, absence_note: withContact('无样板'), lone_newcomer_alert: true,
    lone_newcomer_note: withContact('孤例预警'),
    stratification: {
      applied: true,
      disclosure: withContact('样本分层披露'),
      active_pool_size: 8, sampled_count: 5, unsampled_count: 3,
      stratified_bounds: [1, 3], strata: [],
      natural_stratified_note: withContact('自然分层注'),
    },
  });
  const [example] = nc.examples;
  Object.assign(example.natural, {
    score: null, reason: withContact('自然缺因'), coverage_exposure_mismatch: true,
    coverage_exposure_diagnosis: '自然诊断 nc-natdiag@probe.cn',
  });
  const member = nc.members.find(m => m.family_id === example.family_id && m.asin === example.asin);
  member.reason = withContact('纳入理由');
  member.review_origin_breakdown = { display_zh: withContact('评论构成', 59) };
  nc.members.push({
    family_id: 'fam-excl-probe', asin: 'B0EXCLPROBE',
    effective_status: 'excluded', reason: withContact('排除理由'),
  });

  const seasonalId = 'seasonal-probe-1';
  const seasonal = { ...structuredClone(candidate), id: seasonalId };
  seasonal.presentation.next_checks[0] = '请供应商确认包装尺寸和重量，报价含不含配件 415-555-0199';
  batch.candidates.push(seasonal);
  scored.candidates.push({
    ...structuredClone(card), candidate_id: seasonalId, label: '分季探测款', queue: 'seasonal_review',
    operating_periods: [{
      id: 'off_peak', label: '淡季 2–9 月', months: [2, 3, 4, 5, 6, 7, 8, 9], queue: 'comparable',
      unpublished_peak_note: withContact('旺季待定', 59),
      diagnostics: { economics: { scenarios: [] } },
      items: [], screening: { conditions: [] },
      supported_range: [50, 60], covered_weight: 80, total_range: [50, 60],
    }],
  });

  for (const revision of [59, 58]) {
    scored.profile_revision = revision;
    for (const row of scored.candidates) row.profile_revision = revision;
    const html = renderReport(scored, batch);
    const leaked = html.match(/@[\w.-]+\.[a-z]{2,}|415-555-0199|LocalProbe|alice_secret|bob_secret|Alice Reviewer|旺旺/i);
    assert.equal(leaked?.[0], undefined, `r${revision} privacy or channel text`);
    for (const { label, since } of visible) {
      if (revision >= since) assert.ok(html.includes(label + ' ' + safe), `r${revision}: ${label}`);
    }
    assert.ok(html.includes(publicDoc));
    assert.ok(html.includes('https://example.com/home/keepme'));
    assert.ok(html.includes(embeddedPng));
    assert.ok(html.includes('<strong>下一步：</strong>向 [REDACTED_EMAIL] 要包材尺寸'));
    const checks = [...html.matchAll(/<td class="matrix-check">([^<]*)<\/td>/g)].map(match => match[1]);
    assert.ok(checks.includes('下一步：向 [REDACTED_EMAIL] 要包材尺寸'));
    assert.ok(checks.includes('请供应商确认包装尺寸和重量，报价含不含配件…'));
    assert.ok(html.includes('<strong>风险一：</strong>联系 ' + safe + ' 核对报价'));
    assert.ok(html.includes('阻断问题 ' + safe + '（通过1688 问厂核对）'));
    assert.ok(html.includes('依据：<a href="#candidate-1-e0">来源 ' + safe + ' [1]</a>'));
    assert.ok(html.includes('<p class="spec-copy">可售规格 ' + safe + '</p>'));
    assert.ok(html.includes('alt="概念图替代文本 ' + safe + '"'));
    for (const region of [
      /<th scope="row"><a class="row-jump" href="#candidate-1">[\s\S]*?<\/a><\/th>/,
      /<section class="exhibition-reel"[\s\S]*?<\/section>/,
      /<article class="candidate" id="candidate-1"[\s\S]*?<h2>([\s\S]*?)<\/h2>/,
    ]) {
      const match = html.match(region);
      assert.ok((match?.[1] ?? match?.[0])?.includes('候选产品 ' + safe), String(region));
    }
  }
});

// --- Migrated from test/revision58.test.mjs (B13 pass tone, banner sync, CSS t6, price hiding, path/UNC/apostrophe redaction) ---

test('B13 & Report Notes: exact 30% HTML pass tone, banner count sync with qualification, local path redaction, CSS tabs >= t6, and root+period stress merge', () => {
  const exact30Cand = structuredClone(fixture.candidates[0]);
  exact30Cand.id = 'b13-exact-30';
  const sc = exact30Cand.economics.scenarios[0];
  sc.cost_ledger.price_usd = 29.99;
  sc.cost_ledger.refund_fraction = 0;
  sc.cost_ledger.physical_return_fraction = 0;
  exact30Cand.screening.reference_price_usd.value = 29.99;
  const lines = sc.cost_ledger.lines;
  lines.find(l => l.id === 'referral').amount_usd = 4.4985;
  lines.find(l => l.id === 'fulfillment').amount_usd = 5.0;
  lines.find(l => l.id === 'placement').amount_usd = 0.4;
  lines.find(l => l.id === 'storage').amount_usd = 0.1;
  lines.find(l => l.id === 'returns_processing').amount_usd = 0;
  sc.cost_ledger.collection_rate = 0;
  lines.find(l => l.id === 'collection').amount_usd = 0;
  lines.find(l => l.id === 'headhaul').amount_usd = 1.0;
  sc.cost_ledger.cost_basis = 'landed_domestic_explicit';
  lines.find(l => l.id === 'domestic_freight').amount_usd = 0.5;
  lines.find(l => l.id === 'procurement').amount_usd = 9.4945;
  exact30Cand.economics.scenarios = [sc];
  exact30Cand.economics.expected_primary_scenarios = [
    { id: sc.id, status: 'active' },
    { id: 'cancelled-with-path', status: 'cancelled', reason: 'Cancelled per C:/Users/AUDIT_NAME/quote.txt', evidence: ['synthetic-evidence'] },
  ];
  exact30Cand.economics.stress_scenarios = [
    {
      id: 'fbm-stress',
      label: 'Stress C:/Users/AUDIT_NAME/quote.txt <unsafe>',
      price_usd: 29.99,
      margin: 0.25,
      contribution_usd: 7.5,
      assumptions: ['Ref C:/Users/AUDIT_NAME/quote.txt'],
    },
  ];
  const exactBatch = { ...structuredClone(fixture), candidates: [exact30Cand] };
  const exactRes = scoreBatch(exactBatch, profile);
  assert.equal(exactRes.summary.qualifying, 1);
  assert.ok(exactRes.candidates[0].diagnostics.economics.scenarios[0].input.calculation.margin < 0.3);
  const exactHtml = renderReport(exactRes, exactBatch);
  const exactBody = exactHtml.split('<body>')[1];
  assert.doesNotMatch(exactBody, /低于红线/);
  assert.doesNotMatch(exactBody, /ink-fail|alloc-margin-fail|swatch-fail/);
  assert.match(exactBody, /\+0 pts 高于红线/);
  assert.equal(exactHtml.includes('AUDIT_NAME'), false);
  assert.ok(exactHtml.includes('&lt;unsafe&gt;'));

  const mutatedRes = structuredClone(exactRes);
  mutatedRes.candidates[0].qualification.counts_toward_target = false;
  const mutatedHtml = renderReport(mutatedRes, exactBatch);
  const mutatedBody = mutatedHtml.split('<body>')[1];
  assert.match(mutatedBody, /完整可比 0 个/);
  assert.match(mutatedBody, /达标可推进 0/);
  assert.match(mutatedBody, /data-eligible="false"/);
  assert.doesNotMatch(mutatedBody, /data-eligible="true"/);

  const multiPeriod = makeSeasonalCandidate('b13-six-periods');
  const pendingBase = structuredClone(multiPeriod.economics.operating_periods[1]);
  const comparableBase = structuredClone(multiPeriod.economics.operating_periods[0]);
  comparableBase.id = 'p6_comparable';
  comparableBase.label = '第6时段';
  comparableBase.months = [6, 7, 8, 9];
  comparableBase.scenarios[0].cost_ledger.fee_context.sales = { from: '2027-06-01', through: '2027-09-30' };
  comparableBase.scenarios[0].cost_ledger.fee_context.storage = { from: '2027-06-01', through: '2027-09-30' };
  comparableBase.stress_scenarios = [{ id: 'period-stress', label: 'Period stress', price_usd: 36, margin: 0.24 }];
  multiPeriod.economics.stress_scenarios = [{ id: 'root-stress', label: 'Root stress', price_usd: 35, margin: 0.22 }];
  multiPeriod.economics.operating_periods = [1, 2, 3, 4, 5].map(m => {
    const p = structuredClone(pendingBase);
    p.id = `p${m}`;
    p.label = `时段 ${m}`;
    p.months = [m];
    p.scenarios[0].cost_ledger.fee_context.sales = { from: `2027-0${m}-01`, through: `2027-0${m}-28` };
    p.scenarios[0].cost_ledger.fee_context.storage = { from: `2027-0${m}-01`, through: `2027-0${m}-28` };
    return p;
  }).concat([comparableBase]);
  const mpBatch = { ...structuredClone(fixture), candidates: [multiPeriod] };
  const mpRes = scoreBatch(mpBatch, profile);
  const p6Out = mpRes.candidates[0].operating_periods.find(p => p.id === 'p6_comparable');
  assert.equal(p6Out.diagnostics.economics.stress_scenarios.length, 2);
  const mpHtml = renderReport(mpRes, mpBatch);
  assert.match(mpHtml, /id="candidate-1-t6" checked/);
  assert.match(mpHtml, /\.card-tabs:has\(input\[id\$="-t6"\]:checked\) \.tab-p6/);
});

function fixtureCardHtml(...candidates) {
  const batch = structuredClone({ ...fixture, candidates });
  return renderReport(scoreBatch(batch, profile), batch);
}

test('unanchored, sensitivity-only and unsupported scenarios cannot supply the headline price', () => {
  for (const { id, anchored, sensitivity, missingFee } of [
    { id: 'f3-high-hidden' },
    { id: 'r3-sens-high', sensitivity: true },
    { anchored: true, sensitivity: true },
    { anchored: true, missingFee: true },
    { anchored: true, sensitivity: 'true' },
  ]) {
    const candidate = structuredClone(fixture.candidates[0]);
    if (id) candidate.id = id;
    const reference = candidate.screening.reference_price_usd;
    reference.value = 29.99;
    const scenario = candidate.economics.scenarios[0];
    const ledger = scenario.cost_ledger;
    ledger.price_usd = 59.99;
    ledger.lines.find(line => line.id === 'procurement').amount_usd = 12;
    if (sensitivity) ledger.sensitivity_only = sensitivity;
    if (anchored) scenario.price_anchor = { ...reference, value: 59.99 };
    if (missingFee) ledger.lines.find(line => line.id === 'fulfillment').fee_basis = { status: 'unavailable' };

    const body = fixtureCardHtml(candidate).split('<body>')[1];
    assert.doesNotMatch(body, /<dt>美站参照价<\/dt><dd>US\$ 59\.99/);
    assert.doesNotMatch(body, /ink-pass[^>]*>(?:<strong>)?55\.35%/);
    if (!anchored) assert.match(body, /<dt>美站参照价<\/dt><dd>US\$ 29\.99/);
    if (anchored && sensitivity === true) assert.doesNotMatch(body, /alloc-strip/);
  }
});

test('Windows, UNC and quoted paths are scrubbed from cards while public URLs survive', () => {
  const fresh = () => structuredClone(fixture.candidates[0]);
  // Round-2 Finding 7: spaced username & primary scenario label path redacted
  const f7Cand = fresh();
  f7Cand.id = 'f7-path-redact';
  f7Cand.economics.scenarios[0].label = 'Main C:/Users/AUDIT_NAME/quote.txt';
  f7Cand.economics.stress_scenarios = [{
    id: 'st-space', label: 'Stress C:/Users/Audit SurnameProof/quote.txt', price_usd: 35, margin: 0.25,
    assumptions: ['Proof C:/Users/Audit SurnameProof/quote.txt'],
  }];
  f7Cand.economics.expected_primary_scenarios = [
    { id: f7Cand.economics.scenarios[0].id, status: 'active' },
    { id: 'c-space', status: 'cancelled', reason: 'Per C:/Users/Audit SurnameProof/quote.txt', evidence: ['synthetic-evidence'] },
  ];
  assert.doesNotMatch(fixtureCardHtml(f7Cand), /SurnameProof|AUDIT_NAME/);

  const r3Path = fresh();
  r3Path.id = 'r3-path-apos-unc';
  r3Path.economics.scenarios[0].label = "Main C:/Users/Audit O'ApostropheProof/quote.txt <script>x</script>";
  r3Path.economics.stress_scenarios = [
    { id: 'st-apos', label: "Stress \\\\?\\UNC\\fileserver\\share\\Users\\Audit O'ApostropheProof\\quote.txt", price_usd: 35, margin: 0.25, assumptions: ["Note C:/Users/Audit O'ApostropheProof/quote.txt", "UNC \\\\?\\UNC\\fileserver\\c$\\Users\\Audit O'ApostropheProof\\quote.txt"] },
  ];
  r3Path.economics.expected_primary_scenarios = [
    { id: r3Path.economics.scenarios[0].id, status: 'active' },
    { id: 'c-apos', status: 'cancelled', reason: "Per \\\\?\\UNC\\fileserver\\share\\Users\\Audit O'ApostropheProof\\quote.txt", evidence: ['synthetic-evidence'] },
  ];
  assert.doesNotMatch(fixtureCardHtml(r3Path), /ApostropheProof|fileserver|<script>x<\/script>/);

  const c11 = fresh();
  c11.presentation.summary = "Summary C:/Users/Audit O'ApostropheProof/quote.txt and https://example.com/home/keepme";
  c11.economics.scenarios[0].label = "Main C:\\Users\\D' AngeloSpaceProof\\quote.txt";
  const stHi = structuredClone(c11.economics.scenarios[0]);
  stHi.id = stHi.cost_ledger.id = 's-perm';
  stHi.label = "file:////?/UNC/fileserver/share/Users/D' AngeloSpaceProof/quote.txt";
  stHi.cost_ledger.price_usd = 59.99;
  stHi.assumptions = ["file://fileserver/share/Users/Audit O'ApostropheProof/quote.txt"];
  c11.economics.stress_scenarios = [stHi];
  const html11 = fixtureCardHtml(c11);
  assert.doesNotMatch(html11, /ApostropheProof|SpaceProof|fileserver/);
  assert.equal(html11.includes('https://example.com/home/keepme'), true);

  const c11r5 = fresh();
  c11r5.presentation.summary = "Quoted 'C:\\Users\\D' AngeloProof\\quote.txt' and standalone";
  c11r5.market.average_star_rating = { value: 4.4, note: 'C:/Users/RawProof/q.txt' };
  c11r5.presentation.procurement = [
    { label: 'ObjKey', value: { 'C:/Users/KeyProof/q.txt': 'file:///home/PosixProof/q.txt' }, url: 'https://example.com/?f=C%3A%2FUsers%2FParamProof%2Fq.txt' },
  ];
  assert.doesNotMatch(fixtureCardHtml(c11r5), /AngeloProof|RawProof|KeyProof|PosixProof|ParamProof/);

  // Round-6 Finding 7: bare single-quoted directory & nested value.image_data_uri
  const cHtml = fresh();
  cHtml.presentation.summary = "Evidence 'C:\\Users\\D' FolderProbe' and 'keep' then 'C:\\Users\\D' FolderProbe2'. Also 'C:\\Users\\FolderProbe5' don't drop.";
  cHtml.presentation.procurement = [
    {
      label: 'NestedImg',
      value: { image_data_uri: 'file:///home/FolderProbe3/x' },
      url: "https://example.com/?q=Evidence%20%27C%3A%5CUsers%5CD%27%20FolderProbe4%27",
    },
  ];
  const h6 = fixtureCardHtml(cHtml);
  assert.doesNotMatch(h6, /FolderProbe/);
  assert.equal(h6.includes('Evidence &#39;~&#39; and &#39;keep&#39; then &#39;~&#39;. Also &#39;~&#39; don&#39;t drop.'), true);
});

const A2_SPEC_SHA_V1 = '1'.repeat(64);

// Real Pillow-generated, Pillow-decodable baseline JPEG (64x48, Orientation 1),
// EXIF Orientation 6 JPEG (480x120 raw -> 120x480 displayed), and WebP (160x120 VP8).
const BASE_JPEG_64X48_B64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAwAEADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDMooor6Q8AKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigD/2Q==';

const EXIF6_JPEG_480X120_B64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAB4AeADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDOooor5s+sCiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA//9k=';

const BASE_WEBP_160X120_B64 =
  'UklGRngCAABXRUJQVlA4IGwCAADwCwCdASqgAHgAPm02mUmkIqIhIGgAgA2JaG7gMFmIQD//h5wGUI4G81/gH8A/jH5G/IJwDyDdFPgH4F/YrO+wBEAaci1R0uXLcQ9qIwnHIJNoaqk2TEOqpPg9kxDsXYgnHJnGvRlvAAD+5AX/8gUQgv/QrBJHXMa16+W344AsDGTLFIHGzQc4MlWB4MZGpVXEyHownsakELYRcftdmgUfETtxYnKVuV9yEM/Kj4iduNbdX8FmaOzETy6s3Ak11PCAcX5NGwSPASd6ayqhK0aW9irLILiKdlPJP5OmarQtlauTcLvZeVR1OGJtmCFiXzl6hMTHDFi4PY69tix7nTX+7vpH6nKeOQepwYQsNWYag/tlVYz4Ym2YIWJfOYGOzn8MVWiZISVbMNNanjuHqcLIONgxTyasDFLu72vPdKcCY900KsMRrXn0g1lVCVo0t6P3PqfOYGOzn8MVWiZISVbMNNanjuHqcGELDVmGoO4q5Af/GYpsZiZS4lE2UiCTsQYk72uqbeEaRE1Jr/d30j9TlPHIPU4MIWGrMNQf2yqsZ8MTbMELEvnMDHZz+GKrh+h/y7+VGKRVQa159INZVQlaNLej9z6nzmBjs5/DFVomSElWzDTWp47h6nBhCw1ZhqD+2VVjPhibZghYl85eoTExwxYuD2OvbYse501/u76R+pynjkHqcGELDVmGoP7ZVWM+GJtmCFiXzmBjs5/DFVomSElWzDTWp47h6nCyDjYMU8mrAxS7u9rz3SnAmPdNCrDEa159INZVQlaNLej9z6nzmBjs5/DFVomSElWzDTWp47h6nBhCw1ZhqDcAAA==';

function a2PngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeDecodablePngDataUri(width, height, { seedByte = 0x2a, solid = false, compressionLevel = 0 } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y += 1) {
    const off = y * rowLen;
    raw[off] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[off + 1 + x * 3] = solid ? seedByte : ((seedByte + x * 7 + y * 13) & 0xff);
      raw[off + 2 + x * 3] = solid ? ((seedByte + 40) & 0xff) : ((seedByte * 3 + x * 11 + y * 5) & 0xff);
      raw[off + 3 + x * 3] = solid ? ((seedByte + 80) & 0xff) : ((seedByte * 5 + x * 3 + y * 17) & 0xff);
    }
  }
  const idat = deflateSync(raw, { level: compressionLevel });
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    a2PngChunk('IHDR', ihdr),
    a2PngChunk('IDAT', idat),
    a2PngChunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

function makeDecodableJpegWithComPadding(baseB64, comPadBytes = 3200) {
  const raw = Buffer.from(baseB64, 'base64');
  // Insert a valid JPEG COM segment (0xFF 0xFE) right after SOI (2B) + APP0 (18B) = offset 20.
  const com = Buffer.alloc(4 + comPadBytes, 0x41);
  com[0] = 0xff;
  com[1] = 0xfe;
  com.writeUInt16BE(comPadBytes + 2, 2);
  const combined = Buffer.concat([raw.subarray(0, 20), com, raw.subarray(20)]);
  return `data:image/jpeg;base64,${combined.toString('base64')}`;
}

function makeMalformedExifJpegDataUri(baseB64) {
  const raw = Buffer.from(baseB64, 'base64');
  // Insert a truncated/malformed APP1 "Exif\0\0" segment right after APP0 (offset 20).
  const badApp1Payload = Buffer.from('Exif\0\0BAD!', 'ascii');
  const app1 = Buffer.alloc(4 + badApp1Payload.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(badApp1Payload.length + 2, 2);
  badApp1Payload.copy(app1, 4);
  const combined = Buffer.concat([raw.subarray(0, 20), app1, raw.subarray(20)]);
  return `data:image/jpeg;base64,${combined.toString('base64')}`;
}

function makeDualPeriodCandidate(seasonality) {
  const base = makeStage4OrganizerTrayCandidate(fixture.candidates[0], {
    specSha256: A2_SPEC_SHA_V1,
    specVersion: 1,
  });
  base.product_seasonality = seasonality;
  const offScenarios = structuredClone(base.economics.scenarios);
  const peakScenarios = structuredClone(base.economics.scenarios).map(sc => {
    sc.id = `${sc.id}-peak`;
    sc.cost_ledger.id = sc.id;
    sc.cost_ledger.fee_context.sales = { from: '2027-10-15', through: '2027-12-31' };
    sc.cost_ledger.fee_context.storage = { from: '2027-10-01', through: '2027-12-31' };
    sc.cost_ledger.fee_context.inbound = { from: '2027-01-15', through: '2027-10-14' };
    const ful = sc.cost_ledger.lines.find(l => l.id === 'fulfillment');
    ful.status = 'pending';
    ful.amount_usd = null;
    ful.fee_basis = { status: 'unavailable', version: 'US-FBA-2027-peak-unpublished', marketplace: 'US', currency: 'USD', year: 2027 };
    const col = sc.cost_ledger.lines.find(l => l.id === 'collection');
    col.status = 'pending';
    col.amount_usd = null;
    return sc;
  });
  base.economics = {
    saleable_unit: base.economics.saleable_unit,
    operating_periods: [
      {
        id: 'off_peak',
        label: '2027 淡季',
        months: [2, 3, 4, 5, 6, 7, 8, 9, 10],
        expected_primary_scenarios: offScenarios.map(sc => ({ id: sc.id, status: 'active' })),
        scenarios: offScenarios,
      },
      {
        id: 'peak_q4',
        label: '2027 旺季',
        months: [10, 11, 12],
        expected_primary_scenarios: peakScenarios.map(sc => ({ id: sc.id, status: 'active' })),
        scenarios: peakScenarios,
      },
    ],
  };
  return base;
}

test('cash disclosure and the profit waterfall use the same bare cost and show the freight as a note', () => {
  const batch = structuredClone(fixture);
  const ledger = batch.candidates[0].economics.scenarios[0].cost_ledger;
  const freight = ledger.lines.find(line => line.id === 'domestic_freight');
  Object.assign(freight, { amount_usd: 1, cny_derivation: { cny_total: 700, order_units: 100, fx: 7 } });
  const scored = scoreBatch(batch, profile);
  const cash = scored.candidates[0].diagnostics.operational_disclosures.find(row => row.id === 'batch_cash_and_moq');
  assert.equal(cash.batch_cash_tie_up_usd, 1031.70);
  assert.equal(cash.cost_basis, 'bare_goods_1688');
  assert.match(renderReport(scored, batch), /页面展示国内运费参考 ¥700/);
});

test('frozen r57 waterfall still renders its archived click conversion, while current cards ignore stale diagnostics', () => {
  const archived = {
    profile_revision: 57,
    candidates: [{
      candidate_id: 'archived-box',
      label: '归档样例',
      items: [],
      diagnostics: {
        bids: { reference_bid_usd: 0.5 },
        economics: {
          scenarios: [{
            id: 'old', coherence_supported: true, price_anchor_supported: true,
            input: { calculation: { scoring_supported: true }, contribution_usd: { value: 20 } },
          }],
          break_even_click_cvr: { scenarios: [{ id: 'old', break_even_click_cvr: 0.025 }] },
        },
      },
    }],
  };
  const html = renderReport(archived);
  assert.equal(createHash('sha256').update(html).digest('hex'),
    '6de6552a75ac989fbc335d279c2e910357aeb18f8db21b58b93c22590f6c57c3');
  assert.match(html, /广告盈亏平衡所需点击转化率[\s\S]*?2\.5%<\/td>/);
  assert.doesNotMatch(renderReport({ ...archived, profile_revision: 59 }), /广告盈亏平衡|clickConvRate/);
});

function scoreReportCard(candidate) {
  const batch = { schema_version: 1, profile_revision: 59, candidates: [candidate] };
  const scored = scoreBatch(batch, profile);
  return { card: scored.candidates[0], render: () => renderReport(scored, batch) };
}

test('r59 keeps comparability and pricing labels after rulings without displaying break-even conversion', () => {
  const baseCand = makeStage4OrganizerTrayCandidate(fixture.candidates[0], {
    specSha256: A2_SPEC_SHA_V1,
    specVersion: 1,
  });

  function primaryRow(html) {
    assert.doesNotMatch(html, /广告盈亏平衡|clickConvRate/);
    const row = html.match(/<p class="muted">预声明主情景核验：[\s\S]*?<\/p>/)?.[0];
    assert.ok(row, 'expected a primary scenario disclosure');
    return row;
  }

  // 1. Undisputed scenarios retain the pre-declared status.
  const base = scoreReportCard(baseCand);
  assert.equal(base.card.diagnostics.economics.scenarios.every(isUsableActivePricingScenario), true);
  assert.equal(Object.hasOwn(base.card.diagnostics.economics, 'break_even_click_cvr'), false);
  const baseHtml = base.render();
  assert.match(baseHtml, /sc-low-no-tray（已纳入）/);
  assert.match(baseHtml, /sc-high-parts-unknown（已纳入）/);

  // 2. One exclusion and one pending ruling leave no active scenario.
  const ruledCand = applyPeerComparabilityRulings(structuredClone(baseCand), [
    {
      peer_asin: 'B0SYN8LOW1',
      status: 'confirmed_excluded',
      source: 'owner_catalog_check',
      reason: '低价对标缺少可拆托盘，排除同套售价。',
      evidence: [baseCand.evidence[0].id],
    },
    {
      peer_asin: 'B0SYN8HIG2',
      status: 'pending_evidence',
      source: 'owner_catalog_check',
      reason: '高价对标同箱配件清单待补证。',
      evidence: [baseCand.evidence[0].id],
    },
  ]);
  const ruled = scoreReportCard(ruledCand);
  const ruledEcon = ruled.card.diagnostics.economics;
  assert.equal(ruledEcon.scenarios.some(isUsableActivePricingScenario), false);
  assert.equal(ruledEcon.scenarios.find(s => s.id === 'sc-low-no-tray').excluded_from_active_pricing, true);
  assert.equal(ruledEcon.scenarios.find(s => s.id === 'sc-high-parts-unknown').comparability_linkage.status, 'pending_evidence');
  const ruledRow = primaryRow(ruled.render());
  assert.doesNotMatch(ruledRow, /已纳入/, 'excluded/pending ruled scenarios must never display stale 已纳入');
  assert.match(ruledRow, /sc-low-no-tray（[^）]*排除[^）]*）/);
  assert.match(ruledRow, /sc-high-parts-unknown（[^）]*待补证[^）]*）/);

  // 3. All-excluded scenarios retain their rulings with and without a reference bid.
  const allExclCand = applyPeerComparabilityRulings(structuredClone(baseCand), [
    { peer_asin: 'B0SYN8LOW1', status: 'confirmed_excluded', source: 'owner_check', reason: '排除低价' },
    { peer_asin: 'B0SYN8HIG2', status: 'confirmed_excluded', source: 'owner_check', reason: '排除高价' },
  ]);
  for (const dropBid of [false, true]) {
    const c = structuredClone(allExclCand);
    if (dropBid) delete c.bids;
    const { card, render } = scoreReportCard(c);
    assert.doesNotMatch(render(), /广告盈亏平衡|clickConvRate/);
    assert.equal(card.diagnostics.economics.scenarios.every(row => row.excluded_from_active_pricing), true);
  }

  // 4. Dual-period evergreen card unwrapped from unpublished Q4 companion MUST preserve off_peak period_id rulings (Astra P1 #1)
  const evgDual = applyPeerComparabilityRulings(makeDualPeriodCandidate('evergreen'), [
    { peer_asin: 'B0SYN8LOW1', period_id: 'off_peak', status: 'confirmed_excluded', source: 'owner_check', reason: '淡季低价无托盘排除' },
    { peer_asin: 'B0SYN8HIG2', period_id: 'off_peak', status: 'pending_evidence', source: 'owner_check', reason: '淡季高价配件待补证' },
  ]);
  const evergreen = scoreReportCard(evgDual);
  const evgDualCard = evergreen.card;
  assert.equal(evgDualCard.qualification.counts_toward_target, false, 'evergreen unwrapped card must respect off_peak-scoped rulings');
  assert.equal(evgDualCard.diagnostics.economics.operating_period_id, 'off_peak');
  const evgDualHtml = evergreen.render();
  assert.doesNotMatch(primaryRow(evgDualHtml), /已纳入/);
  assert.doesNotMatch(evgDualHtml, /非旺季达标/);

  // 5. Repricing restores only the confirmed high scenario.
  const repricedCand = applyPeerComparabilityRulings(structuredClone(ruledCand), [
    {
      peer_asin: 'B0SYN8HIG2',
      status: 'confirmed_comparable',
      source: 'owner_parts_verified',
      reason: '已核实同箱配件一致，确认可比。',
      evidence: [baseCand.evidence[0].id],
    },
  ]);
  const repricedReport = scoreReportCard(repricedCand);
  const repriced = repricedReport.card.diagnostics.economics.scenarios;
  assert.deepEqual(repriced.filter(isUsableActivePricingScenario).map(row => row.id), ['sc-high-parts-unknown']);
  const repExpRow = primaryRow(repricedReport.render());
  assert.doesNotMatch(repExpRow, /sc-low-no-tray（已纳入）/);
  assert.match(repExpRow, /sc-low-no-tray（[^）]*排除[^）]*）/);

  // 6. confirmed_comparable + sensitivity_only & unpublished Q4 pending scenarios must NEVER say "已纳入" (Astra P2 #8)
  const compSensCand = applyPeerComparabilityRulings(structuredClone(baseCand), [
    { peer_asin: 'B0SYN8LOW1', status: 'confirmed_comparable', source: 'owner_check', reason: '确认可比但仅作试算' },
  ]);
  compSensCand.economics.scenarios = [structuredClone(compSensCand.economics.scenarios[0])];
  compSensCand.economics.expected_primary_scenarios = [{ id: compSensCand.economics.scenarios[0].id, status: 'active' }];
  compSensCand.economics.scenarios[0].cost_ledger.sensitivity_only = true;
  const compSensExpRow = primaryRow(scoreReportCard(compSensCand).render());
  assert.match(compSensExpRow, /裁决确认可比 · 条件试算 · 不计分/);
  assert.doesNotMatch(compSensExpRow, /已纳入/);

  // Seasonal Q4 unpublished-fulfillment scenarios must also say 待补证 instead of 已纳入
  const seasDual = makeDualPeriodCandidate('seasonal');
  const seasDualHtml = scoreReportCard(seasDual).render();
  const peakSection = seasDualHtml.match(/data-operating-period="peak_q4"[\s\S]*?<\/section>/)?.[0] ?? '';
  const peakExpRow = primaryRow(peakSection);
  assert.doesNotMatch(peakExpRow, /已纳入/, 'unpublished Q4 scenarios must not claim 已纳入');
  assert.match(peakExpRow, /待补证/);

  // Crossing 30% advances the card, while each scenario keeps its own outcome.
  const crossCand = structuredClone(fixture.candidates[0]);
  crossCand.id = 'cand-a2-crossing-honest';
  const scPass = structuredClone(crossCand.economics.scenarios[0]);
  scPass.id = scPass.cost_ledger.id = 'sc-cross-pass';
  scPass.quote_id = 'q-factory-pass';
  const scFail = structuredClone(scPass);
  scFail.id = scFail.cost_ledger.id = 'sc-cross-fail';
  scFail.quote_id = 'q-factory-fail';
  delete scFail.margin;
  delete scFail.contribution_usd;
  scFail.cost_ledger.lines.find(l => l.id === 'procurement').amount_usd = 21.0;
  const r = scFail.cost_ledger.refund_fraction;
  const ref = scFail.cost_ledger.lines.find(l => l.id === 'referral').amount_usd;
  const payout = 40 * (1 - r) - (ref - r * (ref - Math.min(5, 0.2 * ref))) - 4.86 - 0.54 - 0.2925;
  scFail.cost_ledger.lines.find(l => l.id === 'collection').amount_usd = Number((payout * scFail.cost_ledger.collection_rate).toFixed(10));
  crossCand.economics.expected_primary_scenarios = [{ id: 'sc-cross-pass', status: 'active' }, { id: 'sc-cross-fail', status: 'active' }];
  crossCand.economics.scenarios = [scPass, scFail];
  const crossing = scoreReportCard(crossCand);
  assert.equal(crossing.card.qualification.counts_toward_target, true);
  const crossHtml = crossing.render();
  assert.match(crossHtml, /部分情景达标/);
  assert.doesNotMatch(crossHtml, /整卡未达标/);
  assert.doesNotMatch(crossHtml, /<span class="ink-pass">达标可做：/);
  assert.doesNotMatch(crossHtml, /—/);
});

test('Batch A2.2: single-file HTML deduplicates decodable PNG/JPEG/WebP, rotates EXIF Orientation 6, guards malformed EXIF & tiny PNG bloat', () => {
  const pngA = makeDecodablePngDataUri(80, 60, { seedByte: 0x31, compressionLevel: 0 }); // ~19 KB real PNG
  const jpegB = makeDecodableJpegWithComPadding(BASE_JPEG_64X48_B64, 3600); // ~5.7 KB real Pillow-decodable JPEG (64x48)
  const exif6Jpeg = `data:image/jpeg;base64,${EXIF6_JPEG_480X120_B64}`; // real 480x120 EXIF-6 -> displayed 120x480
  const webpC = `data:image/webp;base64,${BASE_WEBP_160X120_B64}`; // real Pillow-decodable 160x120 WebP
  const pngSingle = makeDecodablePngDataUri(32, 24, { seedByte: 0x77, compressionLevel: 0 });

  const b64A = pngA.split(',')[1];
  const b64B = jpegB.split(',')[1];
  const b64Exif6 = EXIF6_JPEG_480X120_B64;
  const b64C = BASE_WEBP_160X120_B64;

  // Build independent 1x1-placeholder baseline batch (exact same figure/lightbox/AI-CSS structure, negligible payloads)
  const tiny1x1Png = makeDecodablePngDataUri(1, 1, { seedByte: 0x11, solid: true, compressionLevel: 9 });
  const noImgBatch = structuredClone(fixture);
  for (const c of noImgBatch.candidates) {
    if (c.presentation) {
      delete c.presentation.hero_image_data_uri;
      delete c.presentation.contact_sheet_data_uri;
      delete c.presentation.image_data_uri;
    }
    delete c.concept_images;
  }
  function galleryBatch({ sharedPng, jpeg, webp, rotated, singlePng }) {
    const batch = structuredClone(noImgBatch);
    const [first, second, third] = batch.candidates;
    first.presentation.hero_image_data_uri = sharedPng;
    first.presentation.contact_sheet_data_uri = sharedPng;
    first.presentation.image_data_uri = sharedPng;
    first.concept_images = [
      { data_uri: sharedPng, title: '重复概念图 A', caption: '复用同一 PNG 载荷' },
      { data_uri: jpeg, title: '概念图 B', caption: '复用真实 JPEG 载荷' },
      { data_uri: webp, title: '概念图 C', caption: '复用真实 WebP 载荷' },
      { data_uri: rotated, title: '旋转照片 D', caption: 'EXIF Orientation 6 应按 120x480 展示' },
    ];
    second.presentation.hero_image_data_uri = sharedPng;
    second.presentation.image_data_uri = jpeg;
    second.presentation.contact_sheet_data_uri = webp;
    third.presentation.hero_image_data_uri = singlePng;
    third.presentation.image_data_uri = rotated;
    return batch;
  }

  const placeholderBatch = galleryBatch({
    sharedPng: tiny1x1Png, jpeg: tiny1x1Png, webp: tiny1x1Png, rotated: tiny1x1Png, singlePng: tiny1x1Png,
  });
  const placeholderHtml = renderReport(scoreBatch(placeholderBatch, profile), placeholderBatch);
  const placeholderBytes = Buffer.byteLength(placeholderHtml, 'utf8');

  const batch = galleryBatch({ sharedPng: pngA, jpeg: jpegB, webp: webpC, rotated: exif6Jpeg, singlePng: pngSingle });

  const scored = scoreBatch(batch, profile);
  const html = renderReport(scored, batch);
  assert.equal(html, renderReport(scored, batch), 'deduplicated HTML must be deterministic');

  // Strict single-file script-free CSP invariants
  assert.doesNotMatch(html, /<script\b/i);
  assert.match(html, /script-src 'none'; connect-src 'none'/);
  assert.match(html, /img-src data:/);
  assert.doesNotMatch(html, /—/);

  // Each repeated base64 payload appears STRICTLY ONCE in the entire standalone HTML
  const countOccurrences = (haystack, needle) => haystack.split(needle).length - 1;
  assert.equal(countOccurrences(html, b64A), 1, 'repeated PNG must appear once');
  assert.equal(countOccurrences(html, b64B), 1, 'repeated JPEG must appear once');
  assert.equal(countOccurrences(html, b64C), 1, 'repeated WebP must appear once');
  assert.equal(countOccurrences(html, b64Exif6), 1, 'repeated EXIF-6 JPEG must appear once');
  assert.equal(countOccurrences(html, pngSingle.split(',')[1]), 1, 'gallery and reference hero share one PNG payload');

  // Independent byte-savings check against 1x1-placeholder baseline HTML (no algebraic cancellation!)
  // Two additional reference-hero uses per card (paired figure and its lightbox).
  const uniquePayloadBytes = pngA.length + jpegB.length + webpC.length + exif6Jpeg.length + pngSingle.length;
  const naivePayloadBytes = 12 * pngA.length + 4 * jpegB.length + 4 * webpC.length + 4 * exif6Jpeg.length + 3 * pngSingle.length;
  const actualDeltaBytes = Buffer.byteLength(html, 'utf8') - placeholderBytes;
  assert.ok(
    actualDeltaBytes < uniquePayloadBytes + 4_000,
    `expected added bytes (${actualDeltaBytes}) within 4 KB of 1x unique payloads (${uniquePayloadBytes})`,
  );
  assert.ok(
    actualDeltaBytes < naivePayloadBytes * 0.25,
    `expected >75% payload savings vs naive multi-embed (${actualDeltaBytes} vs naive ${naivePayloadBytes})`,
  );

  // EXIF Orientation 6 (480x120 raw) MUST emit swapped display viewBox 120x480 (Astra P2 #4)
  assert.match(html, /<svg\b[^>]*class="img-defs-sprite"[^>]*><defs>/);
  assert.match(html, /<image\b[^>]*width="80"[^>]*height="60"/);
  assert.match(html, /<image\b[^>]*width="64"[^>]*height="48"/);
  assert.match(html, /<image\b[^>]*width="160"[^>]*height="120"/);
  assert.match(html, /<image\b[^>]*width="120"[^>]*height="480"/, 'EXIF Orientation 6 JPEG must swap to 120x480');
  assert.match(html, /viewBox="0 0 120 480"/, 'EXIF Orientation 6 SVG use must have 120x480 viewBox');
  assert.doesNotMatch(html, /viewBox="0 0 480 120"/, 'EXIF Orientation 6 must not use unrotated 480x120 viewBox');

  // Malformed EXIF APP1 must fall back safely to inline <img> (not mis-sized SVG)
  const badExifBatch = structuredClone(noImgBatch);
  badExifBatch.candidates = [badExifBatch.candidates[0]];
  const badExifUri = makeMalformedExifJpegDataUri(BASE_JPEG_64X48_B64);
  badExifBatch.candidates[0].presentation.hero_image_data_uri = badExifUri;
  badExifBatch.candidates[0].presentation.image_data_uri = badExifUri;
  const badExifHtml = renderReport(scoreBatch(badExifBatch, profile), badExifBatch);
  assert.doesNotMatch(badExifHtml, /img-defs-sprite/, 'malformed EXIF JPEG must not hoist into SVG sprite');
  assert.equal(countOccurrences(badExifHtml, badExifUri.split(',')[1]), 5, 'malformed EXIF JPEG stays inline in the gallery, source and paired view');

  // Small repeated 48x48 PNG (short URI) must NOT hoist and bloat HTML beyond inline baseline (Astra P2 #10)
  const tinyPng = makeDecodablePngDataUri(48, 48, { seedByte: 0x55, solid: true, compressionLevel: 9 });
  assert.ok(tinyPng.length < 350, `expected small compressed 48x48 PNG URI (<350 chars, got ${tinyPng.length})`);
  const tinyBatch = structuredClone(noImgBatch);
  tinyBatch.candidates = [tinyBatch.candidates[0]];
  tinyBatch.candidates[0].presentation.hero_image_data_uri = tinyPng;
  tinyBatch.candidates[0].presentation.image_data_uri = tinyPng;
  const tinyHtml = renderReport(scoreBatch(tinyBatch, profile), tinyBatch);
  assert.doesNotMatch(tinyHtml, /img-defs-sprite/, 'tiny repeated PNG must not incur one-time CSS/sprite overhead');
  assert.doesNotMatch(tinyHtml, /\.img-defs-sprite\{/);
});

test('Batch A2.3: honest 2027 Q4 unpublished peak copy and Coupon flat-fee switch / actual campaign denominator note', () => {
  // 1. Evergreen qualifying card on 2027-02-01..2027-10-14 off-peak window (Q4 peak unpublished)
  const evgCand = structuredClone(fixture.candidates[0]);
  evgCand.id = 'cand-a2-evergreen-q4-honest';
  evgCand.product_seasonality = 'evergreen';
  const sc0 = evgCand.economics.scenarios[0];
  sc0.cost_ledger.fee_context = {
    ...sc0.cost_ledger.fee_context,
    sales: { from: '2027-02-01', through: '2027-10-14' },
    storage: { from: '2027-02-01', through: '2027-09-30' },
    inbound: { from: '2027-01-15', through: '2027-10-14' },
  };
  for (const line of sc0.cost_ledger.lines) {
    if (line.fee_basis) {
      line.fee_basis.effective_from = '2027-01-15';
      line.fee_basis.effective_through = line.id === 'storage' ? '2027-09-30' : '2027-10-14';
    }
  }
  const evergreen = scoreReportCard(evgCand);
  assert.equal(evergreen.card.effective_disposition, 'full_annual_qualifying');
  assert.ok(evergreen.card.unpublished_2027_q4_peak_note);
  const evgHtml = evergreen.render();
  assert.match(evgHtml, /非旺季达标 · 2027 Q4 旺季费率待公布/);
  assert.doesNotMatch(evgHtml, /完整达标 · 可推进/);
  assert.doesNotMatch(evgHtml, /实际核券/);
  assert.doesNotMatch(evgHtml, /—/);

  // Helper to attach ongoing coupon fields to evgCand
  const makeCouponCand = ({ id, campaignUnits, includeFlat = true }) => {
    const c = structuredClone(evgCand);
    c.id = id;
    const sc = c.economics.scenarios[0];
    const coupon = { list_price_usd: 44, ongoing_coupon_usd: 4, net_effective_price_usd: 40, promo_basis_already_net: true };
    Object.assign(sc.cost_ledger, coupon, {
      price_usd: 40,
      coupon_campaign_units: campaignUnits,
      include_coupon_campaign_flat: includeFlat,
    });
    sc.price_anchor = {
      value: 40,
      unit: 'USD',
      matched_spec: true,
      target_variant_asin: 'B0SYNCPN01',
      fulfillment_channel: 'FBA',
      sales_history_supported: true,
      ...coupon,
      evidence: [c.evidence[0].id],
    };
    c.screening.reference_price_usd = structuredClone(sc.price_anchor);
    delete sc.margin;
    delete sc.contribution_usd;
    return c;
  };

  // A campaign fee uses its own redemption count, independent of procurement quantity.
  for (const campaignUnits of [100, 25]) {
    const candidate = makeCouponCand({ id: `cand-a2-coupon-${campaignUnits}`, campaignUnits });
    const html = scoreReportCard(candidate).render();
    assert.ok(html.includes(`$5/${campaignUnits} + 2.5%`));
    assert.ok(html.includes(`${campaignUnits} 笔核券单`));
    assert.doesNotMatch(html, /—/);
    if (campaignUnits === 100) assert.match(html, /不与 100 套采购量挂钩/);
    else assert.doesNotMatch(html, /100 笔核券单/);
  }

  // 4. Disabled $5 flat fee (include_coupon_campaign_flat: false) must NOT claim $5 flat fee was included (Astra P1 #2)
  const cpnNoFlat = makeCouponCand({ id: 'cand-a2-coupon-no-flat', campaignUnits: 100, includeFlat: false });
  const cpnNoFlatHtml = scoreReportCard(cpnNoFlat).render();
  assert.match(cpnNoFlatHtml, /已关闭单场 \$5 固定活动费|未计入单场 \$5 固定活动费/);
  assert.doesNotMatch(cpnNoFlatHtml, /\$5\/100 \+ 2\.5%/);
  assert.doesNotMatch(cpnNoFlatHtml, /—/);

  // 5. Conditional post-coupon banner & single-parent anchor warning (Board #130 addendum)
  const pbCand = structuredClone(evgCand);
  pbCand.id = 'cand-a2-conditional-post-coupon';
  pbCand.price_band_analysis = {
    all_young_niche: true,
    mature_regular_band: {
      all_under_90d_blue_ocean: true,
      conditional_post_coupon_observation: true,
      heavy_coupon_excluded: false,
      top_amber_banner_zh: '全员 90 天内新品蓝海（未剔除大额券，仅作条件观察）',
      single_parent_anchor_note_zh: '高价锚点仅由单一父体 P0SYNANCHOR1 支撑，定价上限存在集中度风险。',
    },
  };
  const pbHtml = scoreReportCard(pbCand).render();
  assert.match(pbHtml, /全员 90 天内新品蓝海（未剔除大额券，仅作条件观察）/);
  assert.doesNotMatch(pbHtml, /已按剔除 ≥20% 大额券后的在售常规价核算参考账/, 'conditional post-coupon banner must not append contradictory ex-heavy-coupon suffix');
  assert.match(pbHtml, /高价锚点集中度提醒/);
  assert.match(pbHtml, /P0SYNANCHOR1/);
  assert.doesNotMatch(pbHtml, /—/);
});

test('Batch A2.4: Keepa newcomer review-jump/drop hints gate strictly to active <=90d newcomers and scrub all PII/paths/em-dashes', () => {
  const cleanCand = structuredClone(fixture.candidates[0]);
  cleanCand.id = 'cand-a2-keepa-review-control';
  const cClean = scoreReportCard(cleanCand).card;

  const anomCand = structuredClone(cleanCand);
  const reviewChange = (asin, date_from, date_to, from_count, to_count) => ({
    asin, date_from, date_to, from_count, to_count,
    direction: to_count > from_count ? 'jump' : 'drop',
    delta: to_count - from_count,
  });
  const [m0, m1] = anomCand.newcomer_cohort.members;
  m0.keepa_review_jump_detected = true;
  m0.keepa_review_drop_detected = true;
  m0.keepa_review_anomaly_events = [
    reviewChange(m0.asin, '2026-11-10', '2026-11-12', 3, 35),
    reviewChange(m0.asin, '2026-11-18', '2026-11-19', 35, 30),
  ];
  m0.keepa_review_anomaly_summary = {
    asin: m0.asin,
    parent_asin: 'P0SYNPARENT1',
    has_jump: true,
    has_drop: true,
    event_count: 2,
    max_jump_delta: 32,
    max_drop_delta: -5,
    largest_jump: m0.keepa_review_anomaly_events[0],
    largest_drop: m0.keepa_review_anomaly_events[1],
    note_zh: `${m0.asin} 2026-11-10→2026-11-12 评论跃升 +32（3→35），2026-11-18→2026-11-19 评论骤降 -5（35→30）。`,
  };
  m1.keepa_review_jump_detected = true;
  m1.keepa_review_anomaly_events = [reviewChange(m1.asin, '2026-11-05', '2026-11-07', 6, 20)];

  const anomaly = scoreReportCard(anomCand);
  const cAnom = anomaly.card;

  // Zero score penalty & non-blocking
  assert.deepEqual(cAnom.total_range, cClean.total_range);
  assert.deepEqual(cAnom.core_85_range, cClean.core_85_range);
  assert.deepEqual(cAnom.supported_range, cClean.supported_range);
  assert.equal(cAnom.qualification.counts_toward_target, cClean.qualification.counts_toward_target);
  for (const itemId of ['low_rating_sales_performance', 'natural_visibility_development']) {
    const scores = card => card.items.find(item => item.id === itemId).score_range;
    assert.deepEqual(scores(cAnom), scores(cClean), itemId);
  }

  // Scoring diagnostics preserve both jump and drop advisories with concrete events
  const advisories = cAnom.diagnostics.newcomers.review_anomaly_advisories;
  assert.ok(Array.isArray(advisories) && advisories.length === 2);
  const adv0 = advisories.find(a => a.asin === m0.asin);
  const adv1 = advisories.find(a => a.asin === m1.asin);
  assert.equal(adv0.has_jump, true);
  assert.equal(adv0.has_drop, true);
  assert.equal(adv0.events.length, 2);
  assert.equal(adv1.has_jump, true);
  assert.equal(adv1.has_drop, false);

  // HTML renders concrete dates, before/after counts, signed deltas (+32, -5, +14), and zero em-dashes
  const html = anomaly.render();
  assert.match(html, /Keepa 评论变动提示/);
  assert.match(html, /2026-11-10→2026-11-12/);
  assert.match(html, /\+32/);
  assert.match(html, /3 → 35|3→35/);
  assert.match(html, /2026-11-18→2026-11-19/);
  assert.match(html, /-5/);
  assert.match(html, /35 → 30|35→30/);
  assert.match(html, /2026-11-05→2026-11-07/);
  assert.match(html, /\+14/);
  assert.match(html, /6 → 20|6→20/);
  assert.doesNotMatch(html, /—/);

  // Old (>90d) and excluded (old_reviews_predate_launch) members MUST NOT enter review_anomaly_advisories (Astra P2 #3)
  const gatedCand = structuredClone(cleanCand);
  gatedCand.newcomer_cohort.members.push(
    {
      ...structuredClone(gatedCand.newcomer_cohort.members[0]),
      family_id: 'fam-old-681d',
      asin: 'B0SYNOLD681',
      launch_date: '2025-01-01',
      keepa_review_drop_detected: true,
    },
    {
      ...structuredClone(gatedCand.newcomer_cohort.members[0]),
      family_id: 'fam-predate-excl',
      asin: 'B0SYNEXCL43',
      old_reviews_predate_launch: true,
      keepa_review_jump_detected: true,
    },
  );
  const gated = scoreReportCard(gatedCand);
  assert.equal(
    gated.card.diagnostics.newcomers.members.find(m => m.asin === 'B0SYNOLD681')?.age_days,
    681,
  );
  assert.equal(gated.card.diagnostics.newcomers.review_anomaly_advisories, undefined);
  const gatedHtml = gated.render();
  assert.doesNotMatch(gatedHtml, /Keepa 评论变动提示/);
  assert.doesNotMatch(gatedHtml, /90天内新品 B0SYNOLD681/);
  assert.doesNotMatch(gatedHtml, /90天内新品 B0SYNEXCL43/);

  // Unified scrubbing on BOTH free-text note AND structured events: D:\ path, email parent_asin, and em-dash (Astra P1 #6)
  const scrubCand = structuredClone(cleanCand);
  scrubCand.newcomer_cohort.members[0].keepa_review_drop_detected = true;
  scrubCand.newcomer_cohort.members[0].keepa_review_anomaly_note =
    'Keepa 骤降见 D:\\fieldwork\\private-folder\\receipt.json — contact ops@example.com';
  scrubCand.newcomer_cohort.members[1].keepa_review_jump_detected = true;
  scrubCand.newcomer_cohort.members[1].keepa_review_anomaly_summary = {
    asin: scrubCand.newcomer_cohort.members[1].asin,
    parent_asin: 'sample@example.invalid',
    has_jump: true,
  };
  scrubCand.newcomer_cohort.members[1].keepa_review_anomaly_events = [
    {
      direction: 'jump',
      delta: 19,
      from_count: 1,
      to_count: 20,
      date_from: '2026-11-01 — D:\\secret\\log.txt',
      date_to: '2026-11-03',
      asin: scrubCand.newcomer_cohort.members[1].asin,
    },
  ];
  const scrubbed = scoreReportCard(scrubCand);
  assert.equal(scrubbed.card.diagnostics.newcomers.review_anomaly_advisories.length, 2);
  assert.deepEqual(scrubbed.card.total_range, cClean.total_range);
  const scrubHtml = scrubbed.render();
  assert.match(scrubHtml, /Keepa 评论变动提示/);
  assert.doesNotMatch(scrubHtml, /fieldwork|receipt\.json|ops@example\.com|sample@example\.invalid|secret\\log\.txt/i);
  assert.doesNotMatch(scrubHtml, /—/, 'scrubbed Keepa advisories must emit zero em-dashes');
});

test('R3 closure (report PII & amber median): top-10 median 500 amber badge and registrant/reviewer/E.164 phone redaction in shareable HTML', async () => {
  const cand500 = structuredClone(fixture.candidates[0]);
  cand500.market = { ...(cand500.market ?? {}), top10_median_reviews: 500, top10_review_sample_count: 4 };
  const html500 = fixtureCardHtml(cand500);
  assert.match(html500, /500 条（黄 · 中等门槛 · 样本 4\/10 款）/);

  for (const [reviewer, note] of [['Ember Examplewood', 'Phone: +12025550147.'], ['Claude Examplewood', 'Checked.']]) {
    const candidate = structuredClone(fixture.candidates[0]);
    candidate.review_notes = [{ kind: 'CALIBRATION_NOTE', reviewer, observed_at: '2026-11-24', note }];
    const html = fixtureCardHtml(candidate);
    assert.equal(html.includes(reviewer), false);
    assert.equal(html.includes('+12025550147'), false);
  }
});

test('Report Q31 Vine/VP/直评 & compliance fee note, and shareable HTML PII scrubbing (paths, phones, street addresses, inverted names)', async () => {
  const q31VineCand = structuredClone(fixture.candidates[0]);
  q31VineCand.one_time_compliance_fee_usd = 350;
  Object.assign(q31VineCand.newcomer_cohort.members[0], {
    vine_reviews: 12,
    vp_reviews: 5,
    non_vp_direct_reviews: 1,
  });
  const vineHtml = scoreReportCard(q31VineCand).render();
  assert.match(vineHtml, /Vine\s*12/);
  assert.match(vineHtml, /VP\s*5/);
  assert.match(vineHtml, /直评\s*1/);
  assert.match(vineHtml, /一次性实验室／合规检测费提醒/);
  assert.match(vineHtml, /不摊入单件毛利/);

  await withTempDirAsync('report-h16-pii-', async dir => {
    const makeReviewPacket = (reviewId, {
      intendedUse = 'Storage',
      criteriaVersion = '1.0',
      observation = {},
    } = {}) => freezeEvidenceReviewPacket({
      schema_version: 'evidence-review-draft-v1',
      review_id: reviewId,
      candidate: { subject_id: 'synthetic-complete', intended_use: intendedUse, saleable_spec: { pcs: 1 }, unknown_fields: [] },
      subjects: [{ subject_id: 'sub-1', spec: { pcs: 1 } }],
      criteria: { criteria_version: criteriaVersion, rules: [{ criterion_id: 'c1', description: 'Fit', required: true }] },
      questions: [{ question_id: 'q1', question: 'Fit?', subject_ids: ['sub-1'], criterion_ids: ['c1'] }],
      evidence: [{
        evidence_id: 'e1',
        subject_ids: ['sub-1'],
        summary: 'Valid.',
        kind: 'fact',
        source_ref: 's1',
        observed_at: '2026-11-24',
        window: '2026-10-25..2026-11-24',
        grain: 'asin',
        units: 'count',
        limitations: null,
        ...observation,
      }],
    });

    async function renderSignedReview(receiptStoreDir, packet, {
      reason,
      conclusion,
      evidenceId = 'e1',
      explanation = 'Verified.',
      packetInput = packet,
      market = {},
    }) {
      const envelope = await runCodexEvidenceReview(packetInput, {
        enabled: true,
        testMode: true,
        candidateId: 'synthetic-complete',
        receiptStoreDir,
        mockExecutor: async ({ outputFilePath }) => {
          writeFileSync(outputFilePath, JSON.stringify({
            schema_version: 'evidence-review-draft-v1',
            review_id: packet.review_id,
            packet_sha256: packet.packet_sha256,
            subjects: [{
              subject_id: 'sub-1', disposition: 'included', finding_kind: 'none',
              criterion_ids: ['c1'], evidence_ids: [evidenceId], reason,
            }],
            answers: [{ question_id: 'q1', status: 'answered', basis: 'fact', evidence_ids: ['e1'], explanation }],
            contradictions: [],
            gaps: [],
            conclusion,
          }), 'utf8');
          return { exitCode: 0 };
        },
      });
      assert.equal(envelope.status, 'ready', envelope.reason ?? '');
      const candidate = structuredClone(fixture.candidates[0]);
      Object.assign(candidate.market, market);
      const batch = { ...structuredClone(fixture), profile_revision: 59, candidates: [candidate] };
      attachCandidateEvidenceReview(candidate, envelope, packet, { receiptStoreDir, allowTestDoubleReceipt: true });
      const html = renderReport(scoreBatch(batch, profile), batch, { receiptStoreDir, allowTestDoubleReceipts: true });
      assert.match(html, /已复核/);
      return html;
    }

    const piiRevDir = join(dir, 'pii-ev-receipts');
    mkdirSync(piiRevDir, { recursive: true });
    const dynPhone = ['138', '1234', '5678'].join('');
    const dynWinPath = ['C:', 'Users', 'synth_op', 'secret_quote.png'].join('\\');
    const sourceRef = 'https://sellercentral.amazon.com/gp/help/G2027';
    const h16Packet = makeReviewPacket('rev-h16-redact', {
      intendedUse: 'Hold items',
      criteriaVersion: 'v1',
      observation: { summary: 'Clean', source_ref: sourceRef, window: '30d', grain: 'sku', units: 'pc' },
    });
    const h16Html = await renderSignedReview(piiRevDir, h16Packet, {
      reason: `Verified at ${dynWinPath}`,
      conclusion: `Factory Tel: ${dynPhone}; official fee ref ${sourceRef}.`,
      evidenceId: sourceRef,
      explanation: 'Confirmed.',
      packetInput: { ...h16Packet, execution_policy_ref: 'local-policy-only' },
    });
    assert.equal(h16Html.includes(dynPhone), false);
    assert.equal(h16Html.includes(dynWinPath), false);
    assert.match(h16Html, /https:\/\/sellercentral\.amazon\.com\/gp\/help\/G2027/);

    const r2RevDir = join(dir, 'r2-rev-receipts');
    const usPhone = ['415', '555', '0199'].join('-');
    const usStreet = ['1234', 'Maple', 'Street,', 'Suite', '200'].join(' ');
    const fullRecip = ['Jane', 'Roe'].join(' ');
    const r2Html = await renderSignedReview(r2RevDir, makeReviewPacket('rev-r2-h16'), {
      reason: `Recipient: ${fullRecip}; Address: ${usStreet}`,
      conclusion: `Call ${usPhone}; see ${sourceRef}.`,
      market: { top10_median_reviews: 85, category_avg_reviews: 340 },
    });
    assert.equal(r2Html.includes('Roe'), false);
    assert.equal(r2Html.includes(usPhone), false);
    assert.equal(r2Html.includes('Maple Street'), false);
    assert.match(r2Html, /Top-10 评论中位数/);
    assert.match(r2Html, /类目平均评论数（参考）/);

    const r3RevDir = join(dir, 'r3-rev-receipts');
    const dotPhone = ['415', '555', '0199'].join('.');
    const invName = ['Roe,', 'Jane'].join(' ');
    const upperSt = ['1234', 'MAPLE', 'ST'].join(' ');
    const r3Html = await renderSignedReview(r3RevDir, makeReviewPacket('rev-r3-h16'), {
      reason: `Contact: ${invName} at ${upperSt}`,
      conclusion: `Tel ${dotPhone}`,
    });
    assert.equal(r3Html.includes('Roe, Jane'), false);
    assert.equal(r3Html.includes(dotPhone), false);
    assert.equal(r3Html.includes('1234 MAPLE ST'), false);
  });
});

function crossingCandidate(id) {
  const candidate = structuredClone(fixture.candidates[1]);
  candidate.id = id;
  const scenario = candidate.economics.scenarios[1];
  scenario.margin.value = 0.20;
  scenario.contribution_usd.value = 6.5;
  scenario.cost_ledger.lines.find(line => line.id === 'procurement').amount_usd += 8;
  return candidate;
}

function leftWing(html) {
  return html.match(/<div class="left-wing">([\s\S]*?)<div class="stage-hairline"/)?.[1] ?? '';
}

test('Step 2 preview dedup: folds >180-char English patent/compliance text once on left wing, escapes XSS/PII, and translates crossing_pass cleanly', () => {
  const longPatent = 'US-9999999-PATENT-DEDUP utility and design patent search shows overlapping interlocking tray dividers with flared side latches, pending OEM tooling review before final procurement clearance. Contact legal@example.com <script>alert(1)</script> '.padEnd(220, 'x');
  const longCompliance = 'LACEY-ACT-COMPLIANCE-DEDUP timber declaration and CARB Phase 2 formaldehyde composite wood labeling checks required for US import clearance and Amazon compliance review. '.padEnd(220, 'y');

  // 1. sample_pending_qualifying card: sampleIds omitted from mainGaps, screenGaps emits cross-reference, long English folded once
  const sampleBatch = structuredClone(fixture);
  const sampleCand = sampleBatch.candidates[0];
  sampleCand.id = 'syn-sample-dedup';
  sampleCand.label = '合成木质收纳盒';
  const evId = sampleCand.evidence[0].id;
  sampleCand.judgments.specific_design_rights = { anchor: null, prescreen_completed: true, sample_check_required: true, reason: longPatent, evidence: [evId] };
  sampleCand.judgments.applicable_public_requirements = { anchor: null, prescreen_completed: true, sample_check_required: true, reason: longCompliance, evidence: [evId] };
  sampleBatch.candidates = [sampleCand];
  const sampleScored = scoreBatch(sampleBatch, profile);
  assert.equal(sampleScored.candidates[0].qualification?.mode, 'sample_pending_qualifying');
  const sampleHtml = renderReport(sampleScored, sampleBatch);
  const leftSample = leftWing(sampleHtml);
  assert.ok(leftSample.includes('<details class="quiet-fold"><summary>查看英文合规/专利原文</summary>'));
  assert.equal(sampleHtml.includes('<script>alert(1)</script>'), false);
  assert.equal(sampleHtml.includes('legal@example.com'), false);
  assert.equal(leftSample.split('US-9999999-PATENT-DEDUP').length - 1, 1);
  assert.equal(leftSample.split('LACEY-ACT-COMPLIANCE-DEDUP').length - 1, 1);
  assert.equal(leftSample.includes('需要解决的缺口'), false);
  assert.ok(leftSample.includes('详情见上方拿样待核清单'));

  // 2. non-sample pending card (blockers empty) + crossing_pass + screenGaps cross-reference
  const pendingCand = crossingCandidate('syn-pending-dedup');
  pendingCand.judgments.specific_design_rights = { anchor: null, reason: longPatent.replace(/US-9999999-PATENT-DEDUP/g, 'PATENT-MAIN-GAP-DEDUP'), evidence: [] };
  const pendingHtml = fixtureCardHtml(pendingCand);
  const leftPending = leftWing(pendingHtml);
  assert.equal(leftPending.includes('需要解决的缺口'), false);
  assert.equal(leftPending.split('PATENT-MAIN-GAP-DEDUP').length - 1, 1);
  assert.ok(leftPending.includes('<details class="quiet-fold"><summary>查看英文合规/专利原文</summary>'));
  assert.ok(leftPending.includes('详情见上方缺口说明'));
  assert.ok(pendingHtml.includes('部分情景达标'));
  assert.ok(pendingHtml.includes('有据情景毛利区间跨过 30% 红线'));
  assert.ok(pendingHtml.includes('按保守情景计利润分，其余条件满足后正常计入交付'));
  assert.equal(pendingHtml.includes('crossing_pass'), false);
  assert.equal(pendingHtml.includes('Supported scenarios cross the 30% floor'), false);

  // 3. Seasonal card crossing_pass period panel & public_compliance_or_category_ban hard ban
  const seasonalCand = makeSeasonalCandidate(structuredClone(fixture.candidates[1]), 'syn-seasonal-crossing');
  const seasCross = structuredClone(pendingCand.economics.scenarios[1]);
  seasCross.cost_ledger.fee_context = structuredClone(seasonalCand.economics.operating_periods[0].scenarios[0].cost_ledger.fee_context);
  seasCross.cost_ledger.lines.forEach((l, i) => {
    const templateBasis = seasonalCand.economics.operating_periods[0].scenarios[0].cost_ledger.lines[i]?.fee_basis;
    if (l.fee_basis && templateBasis) l.fee_basis = structuredClone(templateBasis);
  });
  seasonalCand.economics.operating_periods[0].scenarios.push(seasCross);
  const banCand = structuredClone(fixture.candidates[0]);
  banCand.id = 'syn-public-ban';
  banCand.judgments.applicable_public_requirements = { anchor: 0, hard_ban: true, reason: 'Synthetic prohibited category.', evidence: ['ev1'] };
  const seasonalHtml = fixtureCardHtml(seasonalCand, banCand);
  assert.ok(seasonalHtml.includes('部分情景达标'));
  assert.ok(seasonalHtml.includes('有据情景毛利区间跨过 30% 红线'));
  assert.equal(seasonalHtml.includes('Supported scenarios cross the 30% floor'), false);
  assert.ok(seasonalHtml.includes('公开准入／禁售合规'));
});

test('non-qualifying pending_evidence and crossing_30pct_interval cards deduplicate remaining-15 blocks (1x on left wing) and fold >180-char English in screenGaps', () => {
  const longPatent = 'NONQUAL-PATENT-DEDUP patent search identifies US-D999999 design patent claims covering magnetic interlocking groove rails and beveled outer walls requiring factory tooling verification prior to ordering. '.padEnd(230, 'p');
  const longCompliance = 'NONQUAL-COMPLIANCE-DEDUP US Lacey Act timber species genus declaration and California Prop 65 surface finish verification required before commercial US customs clearance and Amazon FBA intake. '.padEnd(230, 'c');

  // 1. pending_evidence with >3 core-85 gaps + >180-char specific_design_rights & applicable_public_requirements
  const cand = structuredClone(fixture.candidates[1]);
  cand.id = 'syn-nonqual-pending-ev';
  cand.metrics.purchase_demand_scale = { value: null, reason: 'Synthetic missing demand' };
  cand.metrics.low_return_preference = { value: null, reason: 'Synthetic missing return ratio' };
  cand.bids.entries = [];
  cand.judgments.specific_design_rights = { anchor: null, reason: longPatent, evidence: [] };
  cand.judgments.applicable_public_requirements = { anchor: null, reason: longCompliance, evidence: [] };
  const left = leftWing(fixtureCardHtml(cand));
  const screenLine = left.split('<div class="muted coverage-line">筛选状态：')[1] ?? '';
  assert.equal(left.split('NONQUAL-PATENT-DEDUP').length - 1, 1);
  assert.equal(left.split('NONQUAL-COMPLIANCE-DEDUP').length - 1, 1);
  assert.ok(left.includes('需要解决的缺口'));
  assert.ok(screenLine.includes('具体款式权利待补证：详情见上方缺口说明'));
  assert.equal(screenLine.includes('NONQUAL-PATENT-DEDUP'), false);

  // 2. crossing_30pct_interval with blockers non-empty / fail fallback in screenGaps must fold >180-char English inside quiet-fold
  const failCand = crossingCandidate('syn-nonqual-fail-fold');
  failCand.judgments.specific_design_rights = { anchor: 0, proven_conflict: true, reason: longPatent.replace(/NONQUAL-PATENT-DEDUP/g, 'FAIL-FOLD-PATENT'), evidence: ['ev1'] };
  failCand.judgments.applicable_public_requirements = { anchor: 0, hard_ban: true, reason: longCompliance.replace(/NONQUAL-COMPLIANCE-DEDUP/g, 'FAIL-FOLD-COMPLIANCE'), evidence: ['ev1'] };
  const failLeft = leftWing(fixtureCardHtml(failCand));
  const failScreen = failLeft.split('<div class="muted coverage-line">筛选状态：')[1] ?? '';
  assert.ok(failScreen.includes('<details class="quiet-fold"><summary>查看英文合规/专利原文</summary><div class="fold-body">'));
  assert.ok(failScreen.includes('FAIL-FOLD-PATENT'));
  assert.ok(failScreen.includes('FAIL-FOLD-COMPLIANCE'));
  // Ensure neither long English block sits outside <details class="quiet-fold"> inside 筛选状态
  const strippedScreen = failScreen.replace(/<details class="quiet-fold">[\s\S]*?<\/details>/g, '');
  assert.equal(strippedScreen.includes('FAIL-FOLD-PATENT'), false);
  assert.equal(strippedScreen.includes('FAIL-FOLD-COMPLIANCE'), false);
});



test('selection cards disclose missing checks, crossed margins and paired specification images', () => {
  const batch = structuredClone(fixture);
  const candidate = batch.candidates[0];
  const png = TINY_PNG_DATA_URI;
  candidate.presentation = { ...candidate.presentation, target_variant_image_data_uri: png, selected_sku_screenshot_data_uri: png };
  candidate.selection_hold = 'crossing_30pct_interval';
  const result = scoreBatch(batch, profile);
  const html = renderReport(result, batch);
  assert.match(html, /本批蓄水池进出与五路渠道底账/);
  assert.doesNotMatch(html, /跨 30% 待核区|毛利跨 30% 待核/);
  assert.match(html, /缺少主买词回执/);
  assert.match(html, /缺少 Terra 验图/);
  assert.match(html, /class="spec-pair"[\s\S]*?亚马逊目标变体主图[\s\S]*?<img [\s\S]*?1688 实拍报价截图（待补五项回读或齐套核实）[\s\S]*?<img /);
  assert.doesNotMatch(html, /<figcaption>1688 选定规格与百套结算截图<\/figcaption>/);
  assert.match(html, /<details class="scratched-ledger">/);
  assert.doesNotMatch(html, /<script\b/i);
});

function photographedQuote(form, dir, file, quoteId, { verdict = 'exact_match', gaps = [], sets = 100 } = {}) {
  const offerId = 'synthetic-offer-' + quoteId;
  const source = {
    form_id: form.form_id, quote_id: quoteId, factory_id: 'sample-factory', supplier_name: '合成工厂',
    offer_id: offerId, sku_label: '合成齐套样品', order_units: sets, goods_cny_total: 30 * sets,
    sku_lines: [{ offer_id: offerId, sku_id: 'kit', component_id: 'unit', qty_per_saleable_set: 1,
      pack_multiple: 1, moq_qty: sets, ordered_qty: sets, unit_price_cny: 30, regular_goods_promo_false: true }],
    unit_price_cny: 30, redacted_screenshot_path: file,
    ui_readback: { logged_in: true, selected_sku_row_visible: true, settlement_bar_visible: true,
      applied_quantity_confirmed: true, viewport_width_px: 1440 },
  };
  const original = verdict ? bindQuoteEvidence(source, form, { baseDir: dir, verdict, gaps }) : source;
  const normalized = normalizeCanonical1688QuoteInput(original, { baseDir: dir, form });
  return { ...normalized, spec_version: form.spec_version, ui_readback_verified: normalized.quote_status === 'verified' };
}

test('the displayed photos bind to the target child ASIN and the selected verified quotation', () => {
  withTempDir('selection-report-pair-', dir => {
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const sha256 = createHash('sha256').update(image).digest('hex');
    const uri = 'data:image/png;base64,' + image.toString('base64');
    writeFileSync(join(dir, 'main.png'), image);
    writeFileSync(join(dir, 'selected.png'), image);
    const form = { form_id: 'form', spec_version: 2, spec_sha256: 'a'.repeat(64) };
    const quote = photographedQuote(form, dir, 'selected.png', 'selected');
    const entry = {
      target_variant_main_image: { asin: 'SYN-TARGET', file: 'main.png', sha256 },
      selected_quote_id: 'selected',
      quotes_1688: [{ quote_id: 'selected', redacted_webp_sha256: sha256 }],
    };
    const candidate = {
      screening: { reference_price_usd: { target_variant_asin: 'SYN-TARGET' } },
      selection_checks: { vision: true, readback: true, vision_status: 'passed' },
      presentation: { hero_image_data_uri: uri, selected_sku_screenshot_data_uri: uri },
    };
    const bind = (changes = {}, quotes = [quote]) =>
      attachSelectionPresentation(structuredClone(candidate), { entry: { ...entry, ...changes }, form, quotes, baseDir: dir });
    const bound = bind();
    assert.equal(bound.presentation.target_variant_image_data_uri, uri);
    const pricedElsewhere = structuredClone(candidate);
    pricedElsewhere.screening.reference_price_usd.target_variant_asin = 'PRICE-PEER';
    attachSelectionPresentation(pricedElsewhere, {
      entry, form: { ...form, target_child_asin: 'SYN-TARGET' }, quotes: [quote], baseDir: dir,
    });
    assert.equal(pricedElsewhere.presentation.target_variant_image_data_uri, uri);
    assert.equal(pricedElsewhere.screening.reference_price_usd.target_variant_asin, 'PRICE-PEER');
    assert.equal(bound.presentation.selected_sku_screenshot_data_uri, uri);
    assert.equal(bound.presentation.selected_sku_screenshot_status, 'verified');
    assert.equal(bound.selection_checks.vision, true);
    assert.equal(bound.selection_checks.readback, true);
    assert.equal(bind({ target_variant_main_image: { ...entry.target_variant_main_image, asin: 'OTHER' } }).presentation.target_variant_image_data_uri, undefined);
    assert.equal(bind({ target_variant_main_image: { ...entry.target_variant_main_image, asin: 7 } }).presentation.target_variant_image_data_uri, undefined);
    assert.equal(bind({ selected_quote_id: 'another' }).presentation.selected_sku_screenshot_data_uri, undefined);
    const unrelated = bind({
      selected_quote_id: 'another',
      evergreen_2027: { off_peak_scenarios: [{ quote_id: 'selected' }] },
    }, [quote, { ...quote, quote_id: 'another' }]);
    assert.equal(unrelated.presentation.selected_sku_screenshot_data_uri, undefined);
    assert.equal(bind({}, [{ ...quote, spec_version: 1 }]).presentation.selected_sku_screenshot_data_uri, undefined);
    const badScreenshot = bind({}, [{ ...quote, redacted_webp_sha256: 'f'.repeat(64) }]);
    assert.equal(badScreenshot.selection_checks.readback, true);
    assert.equal(badScreenshot.presentation.selected_sku_screenshot_data_uri, undefined);
    const incomplete = bind({}, [{ ...quote, ui_readback: { ...quote.ui_readback, settlement_bar_visible: false } }]);
    assert.deepEqual(incomplete.selection_checks, candidate.selection_checks, 'presentation must preserve the admitted scoring inputs');
    assert.equal(incomplete.presentation.selected_sku_screenshot_status, 'pending');
    assert.equal(incomplete.presentation.selected_sku_screenshot_data_uri, uri);
  });
});

test('assembly cards show the real quotation photograph and the Terra verdict separately from verified pricing', () => {
  withTempDir('report-assembly-exhibits-', dir => {
    const hero = makeDecodablePngDataUri(2, 3, { seedByte: 12 });
    const target = makeDecodablePngDataUri(3, 2, { seedByte: 18 });
    const shot = makeDecodablePngDataUri(4, 2, { seedByte: 29 });
    const save = (file, uri) => {
      const bytes = Buffer.from(uri.split(',')[1], 'base64');
      writeFileSync(join(dir, file), bytes);
      return createHash('sha256').update(bytes).digest('hex');
    };
    const targetHash = save('target.png', target);
    const shotHash = save('exhibit.png', shot);
    const base = structuredClone(fixture.candidates[0]);
    const form = { form_id: base.id, spec_version: 2, spec_sha256: 'a'.repeat(64) };
    base.presentation = { hero_image_data_uri: hero, contact_sheet_data_uri: target };
    base.screening.reference_price_usd.target_variant_asin = 'SYN-TARGET';
    const quote = photographedQuote(form, dir, 'exhibit.png', 'current');
    const entry = { selected_quote_id: 'current', target_variant_main_image: { asin: 'SYN-TARGET', file: 'target.png', sha256: targetHash } };
    const admitted = { vision_status: 'passed', vision: true, readback: true };
    const display = (changedEntry, quotes, pres = base.presentation, checks = admitted) => {
      const cand = structuredClone(base);
      cand.presentation = pres;
      cand.selection_checks = structuredClone(checks);
      attachSelectionPresentation(cand, { entry: { ...entry, ...changedEntry }, quotes, form, baseDir: dir });
      assert.deepEqual(cand.selection_checks, checks);
      const batch = { ...fixture, candidates: [cand] };
      const html = renderReport(scoreBatch(batch, profile), batch);
      const pair = html.match(/<section class="spec-pair"[^>]*>([\s\S]*?)<\/section>/)[1];
      const figures = [...pair.matchAll(/<figure>([\s\S]*?)<\/figure>/g)].map(m => m[1]);
      return { checks: cand.selection_checks, presentation: cand.presentation, figures, html };
    };
    const verified = display({}, [quote]);
    assert.equal(verified.checks.vision_status, 'passed');
    const firstPhoto = verified.html.match(/<div class="plinth-photo">([\s\S]*?)<\/div>/)?.[1] ?? '';
    assert.ok(firstPhoto.includes(target) && !firstPhoto.includes(shot) && !firstPhoto.includes(hero));
    assert.ok(verified.figures[0].includes('<figcaption>亚马逊目标变体主图</figcaption>') && verified.figures[0].includes(target));
    assert.ok(verified.figures[1].includes('<figcaption>1688 选定规格与百套结算截图</figcaption>') && verified.figures[1].includes(shot));

    const largeOrder = display({}, [photographedQuote(form, dir, 'exhibit.png', 'current', { sets: 200 })]);
    assert.equal(largeOrder.presentation.selected_sku_sets, 200);
    assert.match(largeOrder.figures[1], /1688 选定规格与 200 套结算截图/);

    const statuses = [
      ['pending', { spec_match_verdict: 'unknown', component_gaps: ['配件待核'] }, 'gaps_found',
        '1688 实拍报价截图（待补五项回读或齐套核实）', 'Terra 已验图 · 发现配件或材质细节待向工厂确认（暂按未齐套留待补证）。'],
      ['rejected_spec', { spec_match_verdict: 'mismatch', component_gaps: ['材质不符'] }, 'mismatch',
        '1688 实拍报价截图（规格不符留档）', 'Terra 已验图 · 判定当前工厂规格与目标款不符。'],
      ['pending', null, 'missing',
        '1688 实拍报价截图（待补五项回读或齐套核实）', '缺少 Terra 验图，工厂所选规格是否齐套待核。'],
    ];
    for (const [status, inspection, state, caption, banner] of statuses) {
      const current = photographedQuote(form, dir, 'exhibit.png', 'current',
        { verdict: inspection?.spec_match_verdict ?? null, gaps: inspection?.component_gaps ?? [] });
      assert.equal(current.quote_status, status);
      const archived = display({ selected_quote_id: undefined, target_variant_main_image: { ...entry.target_variant_main_image, asin: 'WRONG' } },
        [{ ...current, quote_id: 'absent-photo', redacted_screenshot_path: 'absent.png' }, current,
          { ...quote, spec_version: 1, quote_id: 'wrong-version' }], base.presentation,
        { vision_status: state, vision: false, readback: false });
      assert.equal(archived.checks.vision_status, state);
      assert.equal(archived.checks.vision, false);
      assert.equal(archived.checks.readback, false);
      assert.ok(archived.html.includes(banner));
      if (inspection) assert.doesNotMatch(archived.html, /缺少 Terra 验图/);
      assert.ok(archived.figures[0].includes('<figcaption>亚马逊参考主图（待单绑目标变体）</figcaption>') && archived.figures[0].includes(hero));
      assert.ok(archived.figures[1].includes('<figcaption>' + caption + '</figcaption>') && archived.figures[1].includes(shot));
    }
    const hashConflict = display({ quotes_1688: [{ quote_id: 'current', redacted_webp_sha256: 'f'.repeat(64) }] },
      [{ ...quote, redacted_webp_sha256: shotHash }]);
    assert.equal(hashConflict.presentation.selected_sku_screenshot_data_uri, undefined);
    assert.ok(hashConflict.figures[1].includes('缺少对应图片'));
    const noHero = display({ target_variant_main_image: { ...entry.target_variant_main_image, sha256: 'f'.repeat(64) } },
      [quote], { hero_image_data_uri: 'https://example.test/hero.png', contact_sheet_data_uri: target });
    assert.ok(noHero.figures[0].includes('缺少对应图片'));
    assert.ok(!noHero.figures[0].includes(target));
    const singleReference = display({ target_variant_main_image: null }, [quote],
      { hero_image_data_uri: 'data:image/svg+xml;base64,PHN2Zy8+', image_data_uri: hero, contact_sheet_data_uri: target });
    assert.ok(singleReference.figures[0].includes('亚马逊参考主图（待单绑目标变体）') && singleReference.figures[0].includes(hero));
    const referencedFile = display({ target_variant_main_image: null, reference_main_image: { file: 'target.png', sha256: targetHash } }, [quote], {});
    assert.ok(referencedFile.figures[0].includes('亚马逊参考主图（待单绑目标变体）') && referencedFile.figures[0].includes(target));
    assert.equal(referencedFile.presentation.target_variant_image_data_uri, undefined);
    const otherQuote = { ...quote, quote_id: 'other', redacted_screenshot_path: 'target.png', redacted_webp_sha256: targetHash };
    const ordered = { selected_quote_id: undefined, quotes_1688: [{ quote_id: quote.quote_id }, { quote_id: otherQuote.quote_id }] };
    for (const returned of [[otherQuote, quote], [quote, otherQuote]]) {
      assert.equal(display(ordered, returned).presentation.selected_sku_screenshot_data_uri, shot);
    }
    const invalidReceipt = display({ quotes_1688: [{ quote_id: 'current', vision_receipt: { invalid: true },
      vision_inspection: quote.vision_inspection }] }, [{ ...quote, vision_inspection: undefined }],
      base.presentation, { vision: false, readback: false, vision_status: 'missing' });
    assert.equal(invalidReceipt.checks.vision_status, 'missing');
    assert.ok(invalidReceipt.figures[1].includes('待补五项回读或齐套核实'));
  });
});

test('assembly reports count inspected and qualifying cards without inventing a quota or discovery history', () => {
  const result = scoreBatch(fixture, profile);
  result.selection_ledger = { mode: 'assembly', inspected: 10, delivered: 3,
    dispositions: { pending_evidence: 6, crossing_30pct_interval: 1 },
    waves: [{ directions: { 1: 'has_leads', 2: 'not_scheduled' } }], remaining: 2, deep_research: 0 };
  const ledgerSection = () => renderReport(result, fixture).match(/<section class="selection-ledger">[\s\S]*?<\/section>/)[0];
  const assembled = ledgerSection();
  assert.match(assembled, /本批组装实查 10 款 ／ 净合格 3 张/);
  assert.match(assembled, /池内余 2 款，入选深究夹在研 0 款/);
  assert.match(assembled, /跨 30% 待核 1/);
  assert.match(assembled, /关键词榜单<\/strong> 查到线索/);
  assert.match(assembled, /精品店与新品店铺<\/strong> 本轮未安排/);
  assert.match(assembled, /类目供给缺口<\/strong> 未收到回执/);
  assert.doesNotMatch(assembled, /目标净合格|蓄水池存货|新挖|未知/);
  result.selection_ledger = { mode: 'assembly', inspected: 0, delivered: 0, waves: [], dispositions: {} };
  const empty = ledgerSection();
  assert.doesNotMatch(empty, /未知|已查，零线索|本轮未安排/);
  assert.match(empty, /未收到.*渠道.*回执|未附.*渠道.*回执/);
});

test('the receipt ledger distinguishes unchecked channels and missing counts from checked zero', () => {
  const result = scoreBatch(fixture, profile);
  result.selection_ledger = {
    target: 4, delivered: 3, new_delivered: 1, stock_delivered: 2, inspected: 7, deep_research: 0,
    dispositions: { pending_evidence: 1, private_mold_reserved: 0, hard_excluded: 1 },
    waves: [{ wave_id: 'offline-wave', directions: { 1: 'has_leads', 2: 'checked_zero', 3: 'not_scheduled', 4: 'paused_error' } }],
    scratched: [{ label: '合成划掉款', step: '1688 核价', reason: '两厂全区间不足',
      margin_interval_verdict: 'all_below_30pct', target_goods_cny_for_30pct: 42 },
    { label: '合成售价与毛利未过款', step: '同款价格核验', reasons: ['Supported matched-spec reference price is below USD 29.99.',
      'The supported margin upper bound is below the existing 30% floor.'] }],
  };
  const html = renderReport(result, fixture);
  const ledger = html.match(/<section class="selection-ledger">[\s\S]*?<\/section>/)[0];
  assert.match(ledger, /目标净合格 4 张 ／ 实交 3 张（新挖 1，蓄水池存货 2）/);
  assert.match(ledger, /实查 7 款，池内余 未知 款，入选深究夹在研 0 款/);
  assert.match(ledger, /跨 30% 待核 未知/);
  assert.match(ledger, /关键词榜单<\/strong> 查到线索/);
  assert.match(ledger, /精品店与新品店铺<\/strong> 已查，零线索/);
  assert.match(ledger, /类目供给缺口<\/strong> 本轮未安排/);
  assert.match(ledger, /1688 站内上升榜<\/strong> 遇阻暂停/);
  assert.match(ledger, /站外真实需求<\/strong> 未收到回执/);
  assert.match(html, /<details class="scratched-ledger"><summary>[\s\S]*?1688 核价 · 两厂全区间不足，需把拿货价压到 ¥42\.00 才达标/);
  const scratched = html.match(/<details class="scratched-ledger">[\s\S]*?<\/details>/)[0];
  assert.match(scratched, /有据同规格参考价低于29.99美元。.*有据毛利率上界仍低于30%/);
});

test('only a cost rejection borrows its own card’s 30 percent goods-price target', () => {
  const batch = structuredClone(fixture);
  const [cost] = batch.candidates;
  const rights = structuredClone(cost);
  const unknown = structuredClone(cost);
  batch.candidates = [cost, rights, unknown];
  rights.id = 'rights-form';
  unknown.id = 'no-fx-form';
  for (const card of batch.candidates) {
    card.label = '同名规格';
    for (const scenario of card.economics.scenarios) {
      scenario.margin.value = 0.20;
      scenario.contribution_usd.value = 8;
      scenario.cost_ledger.lines.find(line => line.id === 'procurement').amount_usd += 12;
      if (card !== unknown) scenario.cost_ledger.source_inputs = { ...scenario.cost_ledger.source_inputs, fx_cny_per_usd: 7.2 };
    }
  }
  Object.assign(rights.judgments.specific_design_rights, { anchor: 0, proven_conflict: true });
  const result = scoreBatch(batch, profile);
  result.selection_ledger = { scratched: [
    { form_id: rights.id, label: rights.label, step: '终审', reason: '有已证实的权利冲突', target_goods_cny_for_30pct: 123 },
    { form_id: unknown.id, label: unknown.label, step: '核价', reason: '缺少人民币汇率' },
    { form_id: cost.id, label: cost.label, step: '核价', reason: '两厂报价均低于毛利底线' },
  ] };
  const html = renderReport(result, batch);
  const fold = html.match(/<details class="scratched-ledger">([\s\S]*?)<\/details>/)[1];
  assert.match(fold, /两厂报价均低于毛利底线，需把拿货价压到 ¥117\.48 才达标/);
  assert.match(fold, /缺少人民币汇率，达到 30% 毛利所需拿货价待核/);
  assert.match(fold, /有已证实的权利冲突，需把拿货价压到 ¥123\.00 才达标/);
  assert.equal(fold.match(/需把拿货价压到/g)?.length, 2);
});

test('the scratched ledger retains a signed or scenario-derived goods ceiling alongside other failed conditions', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  const batch = structuredClone(fixture);
  batch.candidates = [batch.candidates[0]];
  const [card] = batch.candidates;
  const lowPrice = structuredClone(card.economics.scenarios[0]);
  lowPrice.id = lowPrice.cost_ledger.id = 'low-price';
  lowPrice.cost_ledger.price_usd = 35;
  card.economics.scenarios.push(lowPrice);
  for (const scenario of card.economics.scenarios) {
    scenario.cost_ledger.lines.find(line => line.id === 'procurement').amount_usd += 12;
    scenario.cost_ledger.source_inputs = { ...scenario.cost_ledger.source_inputs, fx_cny_per_usd: 7.2 };
  }
  Object.assign(card.judgments.specific_design_rights, { anchor: 0, proven_conflict: true });
  const result = scoreBatch(batch, profile);
  const [score] = result.candidates;
  const failed = score.screening.conditions.filter(c => c.status === 'fail').map(c => c.id);
  assert.ok(failed.includes('margin') && failed.includes('specific_form_rights'));
  attachAssemblyLedger(result, { batch, store });
  const [scratched] = result.selection_ledger.scratched;
  assert.equal(scratched.target_goods_cny_for_30pct, 97.86);
  assert.deepEqual(scratched.target_goods_cny_range_for_30pct, [97.86, 117.48]);
  const passesAt = goodsCny => {
    const negotiated = structuredClone(batch);
    for (const { cost_ledger } of negotiated.candidates[0].economics.scenarios) {
      cost_ledger.lines.find(line => line.id === 'procurement').amount_usd = goodsCny / cost_ledger.source_inputs.fx_cny_per_usd;
    }
    return scoreBatch(negotiated, profile).candidates[0].diagnostics.economics.scenarios.every(s => s.margin_eligible);
  };
  assert.equal(passesAt(scratched.target_goods_cny_for_30pct), true);
  assert.equal(passesAt(scratched.target_goods_cny_for_30pct + 0.01), false);
  const rendered = renderReport(result, batch);
  assert.equal(rendered.split('¥97.86–¥117.48').length - 1, 2, 'the card and the rejection ledger show the same range');
  const run = gate => buildRunLedger({ store, waves: () => [] }, [{ score, form: { form_id: card.id }, gate }], 1);
  assert.equal(run({ target_goods_cny_for_30pct: 117.48 }).scratched[0].target_goods_cny_for_30pct, 97.86);
  score.diagnostics.economics.scenarios = [];
  for (const cap of [84.5, 0, -3.75]) {
    const ledger = run({ target_goods_cny_for_30pct: cap });
    assert.equal(ledger.scratched[0].target_goods_cny_for_30pct, cap);
    assert.deepEqual(ledger.scratched[0].target_goods_cny_range_for_30pct, [cap, cap]);
    const html = renderReport({ ...result, selection_ledger: ledger }, batch);
    assert.ok(html.match(/<details class="scratched-ledger">[\s\S]*?<\/details>/)[0].includes(cap.toFixed(2)));
  }
});

test('cards distinguish category average sales from a family median and label functional reference pricing', () => {
  const batch = structuredClone(fixture);
  const [candidate] = batch.candidates;
  batch.candidates = [candidate];
  const ref = candidate.newcomer_cohort.market_reference;
  candidate.newcomer_cohort.scope = 'matched_spec_search_peers';
  ref.scope = 'category_report_all_ages';
  ref.sample_count = 100;
  ref.benchmark = { ...ref.families[0].units_30d, value: 27 };
  ref.families = [];
  candidate.screening.reference_price_usd.flexible_comparable_pricing = true;
  const score = scoreBatch(batch, profile);
  const newcomer = score.candidates[0].diagnostics.newcomers.members[0];
  newcomer.review_anomaly_advisory = '已列入观察，暂未发现旧评合并';
  const html = renderReport(score, batch);
  assert.ok(html.includes('已列入观察，暂未发现旧评合并'));
  assert.equal(score.candidates[0].items[11].score, null);
  assert.ok(!html.includes('类目均值 T = 27'));
  assert.ok(html.includes('微升级款·参考同功能款定价'));
  assert.ok(!html.includes('销量中位数 T = 27'));
});

test('an archived Q&A count is silent on a card that still discloses missing SKU reviews', () => {
  const batch = structuredClone(fixture);
  const [card] = batch.candidates;
  card.return_cause_diagnosis = { contract: 'ReturnCauseDiagnosis', form_id: card.id, evidence_status: 'insufficient_evidence',
    missing_evidence_flags: ['missing_qa_body_text', 'missing_sku_matched_review_text'],
    missing_evidence_notes_zh: ['缺可核 Q&A 正文', '缺可核同变体原文', '缺少锁扣照片'],
    summary_zh: '已有买家反馈手柄晃动', causes: [] };
  const html = renderReport(scoreBatch(batch, profile), batch);
  assert.ok(html.includes('缺可核同变体原文'));
  assert.ok(html.includes('缺少锁扣照片') && html.includes('已有买家反馈手柄晃动'));
  assert.ok(!html.includes('缺可核 Q&amp;A 正文') && !html.includes('missing_qa_body_text'));
});

test('the packaging pool shows current and historical rescues without also scratching the current specification', () => {
  const batch = structuredClone(fixture);
  const template = batch.candidates[0];
  for (const scenario of template.economics.scenarios) {
    scenario.margin.value = 0.2;
    scenario.contribution_usd.value = 8;
    scenario.cost_ledger.lines.find(line => line.id === 'procurement').amount_usd += 12;
  }
  const rescue = { eligible: true, overshoot_mm: 6, original_margin: 0.26, redesigned_margin: 0.32 };
  batch.candidates = ['rescued', 'short', 'rights', 'cross', 'no-proof'].map(id => ({
    ...structuredClone(template), id, label: '款式-' + id, spec_version: 2,
    selection_checks: id === 'no-proof' ? {} : { needs_another_before_cost_kill: id === 'short' },
  }));
  Object.assign(batch.candidates[2].judgments.specific_design_rights, { anchor: 0, proven_conflict: true });
  const result = scoreBatch(batch, profile);
  for (const card of result.candidates) {
    card.queue = 'pending';
    card.effective_disposition = card.candidate_id === 'cross' ? 'crossing_30pct_interval' : 'packaging_redesign_shortlist';
    card.packaging_redesign_shortlist = rescue;
  }
  result.packaging_redesign_shortlist = [
    { ...rescue, form_id: 'historical', label: '历史淘汰附表' },
    { ...rescue, form_id: 'rescued', label: '过期旧规格', spec_version: 1 },
  ];
  result.selection_ledger = { scratched: [{ form_id: 'rescued', label: '款式-rescued', step: '筛查', reason: '原包装未达标' }] };
  const html = renderReport(result, batch);
  const appendix = html.match(/<section class="method-section" data-section="packaging-redesign-shortlist"[\s\S]*?<\/section>/)[0];
  assert.match(appendix, /款式-rescued/);
  assert.match(appendix, /历史淘汰附表/);
  assert.doesNotMatch(appendix, /款式-(?:short|rights|cross|no-proof)|过期旧规格/);
  assert.doesNotMatch(html.match(/<details class="scratched-ledger">[\s\S]*?<\/details>/)[0], /款式-rescued/);
});
