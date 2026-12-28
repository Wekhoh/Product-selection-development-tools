import { canonicalJson, sha256Hex } from '../../src/utils/objects.mjs';
import { hasValidRasterMagicBytes } from '../../src/utils/raster.mjs';
import { BARE_GOODS_DISCLOSURE_ZH, BUSINESS_THRESHOLDS as policy } from '../../src/business-thresholds.mjs';
import { sanitizeDiagnosticText } from '../../src/contracts.mjs';
import { evidenceRecords } from '../review.mjs';

const number = (v) => (Number.isFinite(v) ? v.toFixed(2) : '—');
const usd = (v) => (Number.isFinite(v) ? '$' + number(v) : '—');
const cny = (v) => (Number.isFinite(v) ? '¥' + number(v) : '—');
const percent = (v) => (Number.isFinite(v) ? number(v * 100) + '%' : '—');
const signedUsd = (v) => !Number.isFinite(v) ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '') + usd(Math.abs(v));
const floor = policy.pre_ad_margin_floor * 100 + '%';
function range(values, fmt) {
  if (!values.length || !values.every(Number.isFinite)) return '—';
  return [...new Set([fmt(Math.min(...values)), fmt(Math.max(...values))])].join('–');
}

function photo({ type, label, data }) {
  const parts = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+=*)$/.exec(data);
  const bytes = parts && Buffer.from(parts[2], 'base64');
  if (
    !['target', 'factory'].includes(type) ||
    !parts ||
    !hasValidRasterMagicBytes(bytes, parts[1]) ||
    bytes.toString('base64') !== parts[2]
  )
    throw Error('仅可读取已核对的本地商品图和结算图');
  return { type, label, bytes, mime: 'image/' + parts[1] };
}

function order({ selected: q, comparison }) {
  const { selection: s } = q;
  const optional = q.extraCnyPerSet > 0;
  const estimate = q.basis === 'conservative';
  const restored = q.basis === 'reconstructed' || (!q.basis && q.reconstructed);
  const estimateLabel = [estimate && '按高成本估算', optional && '含补件估算'].filter(Boolean).join('、');
  const cost = estimate
    ? '按高成本估算裸货 ' + cny(q.estimatedGoodsCny) + '，复购价待核。' + sanitizeDiagnosticText(q.estimateBasis)
    : restored
      ? '还原常规裸货价 ' + cny(q.paidGoodsCny) + ' ＋ 首单减免 ' + cny(q.firstDiscountCny) + ' ＝ ' + cny(q.regularGoodsCny)
      : '厂家常规裸货实结 ' + cny(q.regularGoodsCny);
  return {
    grade: s.grade,
    label: s.grade === 'yellow' ? '采购黄档' : '采购绿档',
    basis: s.reason,
    difference: s.difference,
    samples: [s.check, estimate && '确认所选规格按本次数量复购的裸货金额'].filter(Boolean),
    estimateLabel,
    sku: q.rows
      .map(
        (r) =>
          r.sku +
          ' · ' +
          r.qty +
          r.unit +
          ' × ' +
          cny(r.unitCny) +
          (r.moq ? '，起订 ' + r.moq + r.unit : '，最低起订量未确认')
      )
      .join('；'),
    quantities: q.sets + ' 套，每套裸货' + (estimateLabel ? '估算' : '') + ' ' + cny(q.goodsCnyPerSet),
    settlementLabel: estimate ? '保守估算' : restored ? '首单还原' : '厂家实结',
    settlement: [
      cost,
      !estimate && q.rows.length > 1 && Number.isFinite(q.lineTotalCny) &&
        q.lineTotalCny !== q.regularGoodsCny && '逐行合计 ' + cny(q.lineTotalCny) + '，采用整笔实结',
      !restored && Number.isFinite(q.paidGoodsCny) && q.paidGoodsCny !== q.regularGoodsCny &&
        '页面实付商品金额 ' + cny(q.paidGoodsCny) + '，未用作复购价',
      '国内运费另列 ' + (Number.isFinite(q.freightCny) ? cny(q.freightCny) : '待核'),
      BARE_GOODS_DISCLOSURE_ZH,
    ].filter(Boolean).join('。'),
    completion: optional ? '每套含小辅件估算 ' + cny(q.extraCnyPerSet) + '，待核。' : '',
    alternative: comparison && '厂家齐套每套裸货 ' + cny(comparison.goodsCnyPerSet) +
      '，广告前毛利率 ' + range((comparison.scenarios ?? []).map((s) => s.margin), percent),
    money: '首批 ' + q.sets + ' 套裸货 ' + cny(q.goodsCnyPerSet * q.sets) + (estimateLabel ? '（' + estimateLabel + '）' : ''),
  };
}

const fees = {
  goodsUsd: '裸货',
  headhaulUsd: '头程',
  referralNetUsd: '净佣金',
  fulfillmentUsd: '配送',
  placementUsd: '入库',
  storageUsd: '仓储',
  excessReturnsUsd: '超额退货费',
  collectionUsd: '收款费',
  couponUsd: '优惠券费用',
};
function money({ prices, scenarios, facts }) {
  const pkg = facts.package;
  const source = {
    matched_peer: '同套参照 ' + pkg?.asin,
    owner_confirmed_sample: '拿样实测',
    sp_api_catalog: '美亚目录',
    amazon_listing: '美亚商品页',
  }[pkg?.source] ?? '美亚';
  const scenes = scenarios.map((s, i) => {
    const option = prices.options[i];
    if (s.saleUsd !== option.saleUsd) throw Error('测算与售价不一致');
    const label = option.kind === 'target' ? '目标价' : option.single ? '竞品单款价' : '竞品中位价';
    const w = s.weightConflict;
    const notes = [
      pkg?.cm && source + '包裹 ' + pkg.cm.join(' × ') + ' cm' + (Number.isFinite(pkg.kg) ? '，' + pkg.kg + ' kg' : ''),
      w && '净重 ' + w.itemKg + ' kg 高于包重 ' + w.packageKg + ' kg，' +
        (w.feesChanged === false ? '按较重值复算费用不变，拿样复称' : w.feesChanged ? '费用变化，待核' : '费用影响待核'),
      s.basis?.fx && '每美元兑 ' + s.basis.fx.cnyPerUsd + ' 元人民币',
      s.basis?.collectionRate && '收款费按预估净打款的 ' + percent(s.basis.collectionRate) + ' 计',
      '退货率 ' + percent(s.returnRate),
      s.fees.couponUsd === null && '优惠券费用未知，测算暂未扣除',
    ].filter(Boolean);
    return {
      kind: option.kind,
      label,
      notes,
      usable: true,
      sale: s.saleUsd,
      pre: s.margin,
      take: s.contributionUsd,
      headline: [
        label,
        usd(s.saleUsd),
        '贡献 ' + usd(s.contributionUsd),
        percent(s.margin),
        s.meetsFloor ? '达线' : '未达线',
        Number.isFinite(s.costRoomUsd) && '成本余量 ' + signedUsd(s.costRoomUsd),
      ].filter(Boolean).join(' · '),
    };
  });
  const row = (id, label, key, fmt = usd) => ({
    id, label,
    values: scenarios.map((s) => key === 'couponUsd' && s.fees[key] === null ? '未知，暂未扣' : fmt(s[key] ?? s.fees[key])),
  });
  const hasRoom = scenarios.some((s) => Number.isFinite(s.costRoomUsd));
  const costRows = [
    row('price', '售价', 'saleUsd'),
    row('net', '退款后净收入', 'netRevenueUsd'),
    ...Object.entries(fees).map(([key, label]) => row(key === 'goodsUsd' ? 'procurement' : key, label, key)),
    row('take', '广告前贡献', 'contributionUsd'),
    row('before', '广告前毛利率', 'margin', percent),
    ...(hasRoom ? [row('room', '每套成本余量', 'costRoomUsd', signedUsd)] : []),
    row('after', '广告后毛利率', 'afterAdsMargin', percent),
  ];
  if (hasRoom)
    scenes[0].notes.push('每套成本余量为广告前贡献减去退款后净收入的 ' + floor + '，不能当作可降价幅度');
  return { scenes, costRows };
}

const statusText = {
  not_requested: '未查', pending: '等待回执', failed: '请求失败', empty: '无结果', no_snapshot: '无快照',
  no_data: '无数据', missing: '缺字段', insufficient: '历史不足', truncated: '数据截断',
  missing_share: '缺份额', zero: '份额为零',
};
function priceEvidence(r, target) {
  const window = r.history?.selected;
  return [
    (target ? '目标 ' : '竞品 ') + r.asin,
    usd(r.usd),
    Number.isFinite(r.usd) && r.usd < policy.minimum_reference_price_usd && '低于价线，保留作反证',
    window && window.from + ' 至 ' + window.through + '，有效 ' + window.count + ' 天',
    window && '近 ' + policy.pricing_recent_days + ' 天中位价 ' + usd(window.recentUsd),
    window && (window.heavy ? '有大额优惠' : window.couponHistory === 'observed' ? '有优惠'
      : window.couponHistory === 'absent' ? '未见优惠券' : '优惠情况未知'),
    !window && (statusText[r.status] ?? '缺历史依据'),
  ].filter(Boolean).join(' · ');
}

function researchNotes(state, id) {
  if (id === 5) {
    const issues = (state.demand ?? []).map((d) => {
      const status = statusText[d.status?.toLowerCase()];
      const kind = d.channel === 'MONTH' ? (d.metric === 'purchaseVolume' ? '月购买量' : '月搜索量')
        : d.channel === 'WEB' ? '网页趋势' : '购物趋势';
      return status && kind + status;
    });
    return issues.filter(Boolean).join('、');
  }
  if (id === 6) return [
    statusText[state.reverseStatus] && '卖家精灵反查' + statusText[state.reverseStatus],
    state.score.traffic === 'sif' && '采用 SIF 关键词流量占比',
  ].filter(Boolean).join('，');
  if (id === 13 && state.score.market?.selected?.length)
    return 'SIF 记录同一新品子体的自然流量占比，不能据此推算自然订单占比';
}

// Display groups follow the 21-item table. Weights and earned points come
// from the reviewed score, never from a second profile in the reader.
const scoreGroups = [
  [2, 'profit', '盈利能力'],
  [3, 'bid', '广告竞价'],
  [6, 'demand', '市场需求'],
  [9, 'market_entry', '竞争格局'],
  [13, 'newcomer', '新品表现'],
  [15, 'product', '产品与改进'],
  [19, 'operations', '退货与运营'],
  [21, 'rights', '权利与准入'],
];

function categoryFacts({ category: c, newAvgSales }) {
  if (!c) return { demand: '—', share: '—', results: {} };
  const units = (value) => value.toLocaleString('en-US');
  const demand = c.totalSales == null ? '—' : units(c.totalSales);
  const period =
    c.periodStart && c.periodEnd
      ? c.periodStart + ' 至 ' + c.periodEnd
      : c.periodEnd
        ? '截至 ' + c.periodEnd
        : '统计日期待核';
  const basis = `卖家精灵 · 美站小类 ${c.categoryId} · ${period} · 近 ${c.days} 天畅销样本 ${c.sampleProducts} 款`;
  const shareText = (value) => (value == null ? '待核' : percent(value));
  const average =
    c.newCount === 0
      ? '无新品，均值不适用'
      : newAvgSales == null
        ? '上榜新品平均月销量暂缺'
        : '上榜新品平均月销量 ' + units(newAvgSales) + ' 件／款';
  return {
    demand,
    share: percent(c.sellerConcentration),
    days: c.days,
    basis,
    results: {
      4: c.totalSales == null ? '样本销量待核' : `样本合计销量约 ${demand} 件`,
      7: `前 ${c.topN} 款商品销量占比 ${shareText(c.competition)}`,
      8: `前 ${c.topN} 个品牌销量占比 ${shareText(c.brandConcentration)}`,
      9: `前 ${c.topN} 个卖家账号销量占比 ${shareText(c.sellerConcentration)}`,
      10:
        c.newCount == null
          ? '新品数量待核'
          : `近 ${c.newReleaseNum} 个月上架 ${c.newCount} 款，占样本的 ${percent(c.newCountRatio)}`,
      11: `新品销量占比 ${shareText(c.newSalesRatio)}。${average}`,
    },
  };
}

function publicLink(source) {
  const url = URL.parse(source?.url);
  if (url?.protocol !== 'https:' || url.username || url.password ||
      /(^|\.)(sellercentral|advertising|ads)\.amazon\./i.test(url.hostname)) return;
  return url.href;
}

function scoring(state, category) {
  const evidence = [];
  const records = new Map(evidenceRecords(state).map((r) => [r.id, r]));
  const indexed = new Map();
  const scores = state.score.items.map(({ id, name, weight, covered, points, status }) => {
    const refs = (state.evidenceRefs?.[id] ?? []).map((ref) => {
      const key = canonicalJson(ref);
      const prior = indexed.get(key);
      if (prior) {
        if (!prior.cited.includes(id)) prior.cited.push(id);
        return prior.n;
      }
      const record = records.get(ref.id);
      const n = evidence.length + 1;
      const source = [record?.tool, ref.id, ref.path, ref.fields?.join('、'), ref.keyword, ref.month,
        ref.kind, ref.locator, ref.asin].filter(Boolean).join(' · ');
      const url = publicLink(ref);
      const entry = { n, source: source || name, date: record?.day ?? ref.day ?? state.asOf,
        sha: record?.hash, cited: [id], url, excerpt: url && sanitizeDiagnosticText(ref.text) };
      evidence.push(entry);
      indexed.set(key, entry);
      return n;
    });
    const missing = weight - covered;
    const headline = status === 'unknown' ? '待核' : missing ? '另有 ' + missing + ' 分待核' : '已计入';
    const [, groupId, group] = scoreGroups.find(([end]) => id <= end);
    const reasoning = category.results[id]
      ? category.basis
      : (state.judgements?.[id]?.reason ?? (id <= 2 ? '按同一售价情景下的两项较低合计计分。' : null));
    return {
      id,
      index: id,
      weight,
      label: name,
      missing,
      groupId,
      group,
      headline,
      range: points == null ? null : [points, points],
      result: category.results[id] ?? headline,
      observed: sanitizeDiagnosticText(state.judgements?.[id]?.quote),
      crossCheck: sanitizeDiagnosticText(state.judgements?.[id]?.condition),
      reasoning: [reasoning, researchNotes(state, id)].filter(Boolean).join('。'),
      refs,
    };
  });
  const full = scores.reduce((t, s) => t + s.weight, 0);
  const pending = scores.filter((s) => s.missing > 0).map((s) => ({ index: s.index, label: s.label, w: s.missing }));
  const groups = Object.entries(Object.groupBy(scores, (row) => row.groupId)).map(([id, rows]) => {
    const weight = rows.reduce((total, row) => total + row.weight, 0);
    const missing = rows.reduce((total, row) => total + row.missing, 0);
    const earned = rows.filter((row) => row.range).map((row) => row.range[0]);
    const score =
      id === 'profit'
        ? range(
            state.score.scenarios.map((s) => s.first + s.second),
            number
          )
        : earned.length
          ? number(earned.reduce((sum, value) => sum + value, 0))
          : '待核';
    return { id, weight, missing, score };
  });
  return { scores, groups, evidence, full, pending };
}

function publicChecks({ risk, checks }) {
  const r = checks.rights;
  const flagged = risk === 'red';
  const links = [...r.sources, ...checks.access.sources]
    .filter(publicLink)
    .map((s) => ({ url: publicLink(s), label: [s.kind, s.day, s.locator].filter(Boolean).join(' · ') || '查看原文' }));
  return {
    status: flagged ? '疑似侵权' : '初查未见明确冲突',
    flagged,
    tone: flagged ? 'attention' : '',
    summary: r.feature,
    checks: [r.check].filter(Boolean),
    patents: [],
    links,
    flags: flagged ? [{ identifier: r.identifier, feature: r.feature, risk: r.risk, question: r.check }] : [],
  };
}

// Whitelist presentation fields. The raw receipt, author/reviewer identities,
// database locations and full quotation records remain outside the HTTP API.
export function project(state, batch, n) {
  const { spec, score, prices, supply, asin, scenarios } = state;
  const q = supply.selected;
  const checkout = order(supply);
  const photos = state.images.map(photo);
  const figures = photos.map(({ type, label }, i) => ({ type, label, src: '/image/' + batch.id + '/' + n + '/' + i }));
  const target = figures.find((p) => p.type === 'target');
  const factory = figures.findLast((p) => p.type === 'factory');
  if (!target || !factory) throw Error('缺目标图或采购证据图');
  const terms = (state.bids ?? []).map((b) => b.keyword);
  const rights = publicChecks(state);
  const category = categoryFacts(score);
  const { scores, groups, evidence, full, pending } = scoring(state, category);
  const { scenes, costRows } = money(state);
  const span = (key, fmt) =>
    range(
      scenarios.map((s) => s[key]),
      fmt
    );
  const cap = span('maxGoodsCnyPerSet', cny);
  const passing = scenes
    .filter((_, i) => scenarios[i].meetsFloor)
    .map((s) => s.label + ' ' + usd(s.sale))
    .join('、');
  const why = [
    prices.temporary && '全新品临时价',
    scenes.length === 1 && (scenes[0].kind === 'target' ? '缺达标竞品价' : '缺达标目标价'),
    supply.crossing && '毛利跨线，仅' + passing + ' 达到 ' + floor,
    supply.onlyEstimatePasses && '仅估算方案达线，复购成本待核',
    ...scenes.filter((_, i) => scenarios[i].fees.couponUsd === null).map((s) => s.label + '券费未知，暂未扣除'),
  ]
    .filter(Boolean)
    .join(' · ');
  const summary = {
    uid: sha256Hex(canonicalJson([batch.id, state.id, spec])),
    batch: batch.id,
    n,
    href: batch.href,
    asOf: batch.asOf,
    revision: score.version,
    stage: batch.stage,
    origin: batch.report + '#candidate-' + n,
    asin,
    title: spec.description,
    long: state.target.title,
    variant: spec.description,
    terms,
    en: terms[0],
    review: '已独立核验 · 规格 v' + state.version,
    grade: checkout.grade,
    checkoutMoney: checkout.money,
    estimated: Boolean(checkout.estimateLabel),
    estimateLabel: checkout.estimateLabel,
    tags: [rights.flagged && '权利红标', checkout.grade === 'yellow' && checkout.label].filter(Boolean).join(' · '),
    img: target.src,
    photoCaption: target.label,
    factory,
    order: q.sets,
    cost: cny(q.goodsCnyPerSet),
    price: span('saleUsd', usd),
    pre: span('margin', percent),
    post: span('afterAdsMargin', percent),
    take: span('contributionUsd', usd),
    earn: range(
      scenarios.map((s) => s.netRevenueUsd * s.afterAdsMargin),
      usd
    ),
    scored: range([score.lower, score.upper], number),
    covered: score.covered,
    missing: full - score.covered,
    full,
    pending,
    bid: usd(score.bid?.price),
    cap,
    gap: range(
      scenarios.map((s) => s.maxGoodsCnyPerSet - q.goodsCnyPerSet),
      cny
    ),
    basis: prices.note,
    why,
    demand: category.demand,
    share: category.share,
    days: category.days,
    rights: { flagged: rights.flagged, tone: rights.tone, status: rights.status, summary: rights.summary },
  };
  const samples = [...checkout.samples, ...rights.checks];
  if (state.review?.sampleNote) samples.push(state.review.sampleNote);
  if (scenarios.some((s) => s.weightConflict)) samples.push('拿样时分别复称净重和包重');
  const details = {
    figures,
    rights,
    checkout,
    scores,
    groups,
    evidence,
    scenes,
    costRows,
    quoteTarget: '—',
    lead: state.entryReason,
    conclusion: state.counterEvidence,
    samples,
    questions: [],
    operations: { alerts: [], pending: samples, recorded: [] },
    reviewNotes: [
      state.checks.access.feature,
      state.facts.restriction?.status === 'brand_only' && '美亚限制该品牌刊登，需另核自有品牌准入',
    ].filter(Boolean),
    issues: [],
    gaps: state.missing,
    demandBasis: category.basis,
    competition: scores
      .filter((s) => s.groupId === 'market_entry' || s.id === 10 || s.id === 11)
      .map((s) => [s.label, s.result, s.id]),
    prices: [
      prices.note,
      prices.target && priceEvidence(prices.target, true),
      ...prices.peers.map((r) => priceEvidence(r, false)),
    ].filter(Boolean),
    keywords: (state.bids ?? []).map((b) => ({
      query: b.keyword,
      sprite: b.exactPpc,
      sif: b.supporting_signals?.cpc_fixed_exact,
      volume: b.searchVolume,
      month: b.month,
    })),
    newcomers: (score.market?.selected ?? []).map((m) => ({
      asin: m.asin,
      days: m.days,
      availableDate: m.availableDate,
      ratings: m.ratings,
      sales: m.sales,
      reference_units: m.reference,
      natural_share: m.natural,
    })),
  };
  return { summary, details, photos };
}

const escape = (text) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export function original(batch, items) {
  return (
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>选品报告</title><main><h1>' +
    batch.stage +
    ' · ' +
    batch.asOf +
    '</h1><p>' +
    batch.countText +
    '</p>' +
    items
      .map(
        ({ summary: c, details: d, photos }) =>
          '<article id="candidate-' +
          c.n +
          '"><h2>' +
          escape(c.title) +
          ' · ' +
          escape(c.asin) +
          '</h2>' +
          [
            c.review,
            c.tags,
            c.scored + ' 分 · ' + c.missing + ' 分待核',
            d.lead,
            d.conclusion,
            c.why,
            ...d.scenes.map((s) => s.headline),
            ...new Set(d.scenes.flatMap((s) => s.notes)),
            ...d.prices,
            d.demandBasis,
            ...d.newcomers.map((m) =>
              [
                m.asin,
                m.availableDate,
                m.days != null && '上架 ' + m.days + ' 天',
                '近 30 天销量 ' + m.sales + ' 件',
                'SIF 自然流量占比 ' + percent(m.natural_share),
              ]
                .filter(Boolean)
                .join(' · ')
            ),
            ...d.costRows.map((row) => row.label + ' ' + row.values.join(' / ')),
            d.checkout.sku,
            d.checkout.quantities,
            d.checkout.money,
            d.checkout.settlement,
            d.checkout.completion,
            d.checkout.alternative,
            d.checkout.difference,
            d.rights.status,
            d.rights.summary,
            ...d.samples,
            ...d.reviewNotes,
          ]
            .filter(Boolean)
            .map((text) => '<p>' + escape(text) + '</p>')
            .join('') +
          '<ol>' +
          d.scores
            .map(
              (s) =>
                '<li>' +
                escape(
                  [
                    s.label,
                    s.range ? number(s.range[0]) + ' 分' : '待核',
                    s.missing && s.range ? s.missing + ' 分待核' : '',
                    s.result !== s.headline && s.result,
                    s.reasoning !== d.demandBasis && s.reasoning,
                    s.observed, s.crossCheck,
                    s.refs.length && '证据 ' + s.refs.join('、'),
                  ]
                    .filter(Boolean)
                    .join(' · ')
                ) +
                '</li>'
            )
            .join('') +
          '</ol>' +
          d.evidence.map((e) => '<p>' + escape(['证据 ' + e.n, e.source, e.date, e.excerpt, e.url]
            .filter(Boolean).join(' · ')) + '</p>').join('') +
          d.figures
            .map(
              (f, i) =>
                '<figure><img width="360" src="data:' +
                photos[i].mime +
                ';base64,' +
                photos[i].bytes.toString('base64') +
                '"><figcaption>' +
                escape(f.label) +
                '</figcaption></figure>'
            )
            .join('') +
          '</article>'
      )
      .join('') +
    '</main></html>'
  );
}
