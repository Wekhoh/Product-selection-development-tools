import { canonicalJson, sha256Hex } from '../../src/utils/objects.mjs';
import { hasValidRasterMagicBytes } from '../../src/utils/raster.mjs';
import { BARE_GOODS_DISCLOSURE_ZH, BUSINESS_THRESHOLDS as policy } from '../../src/business-thresholds.mjs';
import { sanitizeDiagnosticText } from '../../src/contracts.mjs';
import { evidenceRecords, documentNotes } from '../review.mjs';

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

function order({ selected: q, comparison, checkedFactories, factories, exhaustion }) {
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
    basis: sanitizeDiagnosticText(s.reason),
    difference: sanitizeDiagnosticText(s.difference),
    adverse: sanitizeDiagnosticText(s.adverse),
    coreEvidence: s.coreEvidence && [s.coreEvidence.sku, s.coreEvidence.source].map(sanitizeDiagnosticText).join(' · '),
    samples: [sanitizeDiagnosticText(s.check), estimate && '确认所选规格按本次数量复购的裸货金额'].filter(Boolean),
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
    sources: checkedFactories != null && `已核结算 ${checkedFactories} 家，适用独立货源 ${factories} 家` +
      (exhaustion ? '，其余同规格线索已逐项排查' : ''),
    quantities: (q.selfAssembly ? '同厂采购后自行组套，' : '') + q.sets + ' 套，每套裸货' + (estimateLabel ? '估算' : '') + ' ' + cny(q.goodsCnyPerSet),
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
      '，广告前毛利率 ' + range((comparison.scenarios ?? []).filter((s) => s.applicable !== false).map((s) => s.margin), percent),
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
const priceLabel = (option) => option.kind === 'target' ? '目标价' : option.single ? '竞品单款价' : '竞品中位价';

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
    const usable = s.applicable !== false;
    const label = priceLabel(option) + (usable ? '' : '（不适用）');
    const w = s.weightConflict;
    const notes = [
      !usable && [label + '仅作反证', s.objection?.asin, s.objection?.feature, s.objection?.impact]
        .map(sanitizeDiagnosticText).filter(Boolean).join(' · '),
      pkg?.cm && source + '包裹 ' + pkg.cm.join(' × ') + ' cm' + (Number.isFinite(pkg.kg) ? '，' + pkg.kg + ' kg' : ''),
      w && '净重 ' + w.itemKg + ' kg 高于包重 ' + w.packageKg + ' kg，' +
        (w.displayMatch && w.bracketChanged === false && w.floorChanged === false
          ? '净重显示为 ' + w.itemWeight.value + ' ' + w.itemWeight.unit + '，显示精度可解释，按包重计费。复算不改费档和过线判断，拿样复称'
          : w.feesChanged === false ? '按较重值复算费用不变，拿样复称' : '费用影响待核'),
      s.basis?.fx && '每美元兑 ' + s.basis.fx.cnyPerUsd + ' 元人民币',
      s.basis?.collectionRate && '收款费按预估净打款的 ' + percent(s.basis.collectionRate) + ' 计',
      '退货率 ' + percent(s.returnRate) + (facts.returnEvidence?.fallback_used ? '，采用上级均值' : '') +
        '，报告更新于 ' + (facts.returnEvidence?.lastUpdatedTime ?? '未知日期'),
      s.fees.couponUsd === null && '优惠券费用未知，测算暂未扣除',
    ].filter(Boolean);
    return {
      kind: option.kind,
      label,
      notes,
      usable,
      sale: s.saleUsd,
      pre: s.margin,
      take: s.contributionUsd,
      headline: [
        label,
        usd(s.saleUsd),
        '贡献 ' + usd(s.contributionUsd),
        percent(s.margin),
        usable ? (s.meetsFloor ? '达线' : '未达线') : '仅作反证',
        usable && Number.isFinite(s.costRoomUsd) && '成本余量 ' + signedUsd(s.costRoomUsd),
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
  no_data: '无数据', missing: '缺字段', insufficient: '历史不足', truncated: '数据截断', partial: '部分覆盖',
  missing_share: '缺份额', zero: '记录为零', period: '周期不适用', held: '未决', requested: '等回执',
  not_sent: '未发送', scope: '范围不符',
  not_selected: '未选定', judgement: '待判断', ambiguous: '多份依据待确认', invalid: '口径不符',
};

// Only the options are candidate selling prices. Both broader samples
// remain visible even when none of their prices reaches the threshold.
function priceSummary({ observed, historySummary, peers, temporary }, scenes) {
  const lines = [];
  if (observed) {
    const { count, below, passing, crossing, missing, parents, ungrouped } = observed;
    const amounts = parents.flatMap((p) => [p.lowUsd, p.highUsd]).filter(Number.isFinite);
    lines.push([
      '本次标价 · ' + count + ' 个可比父体，每父体计一次',
      amounts.length && '已见 ' + range(amounts, usd),
      '低于 ' + usd(policy.minimum_reference_price_usd) + ' 的有 ' + below + ' 个，达线 ' + passing +
        ' 个，跨线 ' + crossing + ' 个，缺价 ' + missing + ' 个',
      ungrouped.length && '另有 ' + ungrouped.length + ' 个子体缺父体依据，未并入统计',
    ].filter(Boolean).join('。'));
  }
  if (historySummary) {
    const { count, passing, medianUsd } = historySummary;
    lines.push('竞品历史价 · 入选 ' + peers.length + ' 款，有效 ' + count + ' 款，达线 ' + passing +
      ' 款' + (count ? '。含低价的中位数 ' + usd(medianUsd) : '。中位数待核'));
  }
  if (lines.length) {
    const price = (kind) => scenes.find((s) => s.kind === kind);
    const describe = (scene, missing) => scene ? scene.label + ' ' + usd(scene.sale) : missing;
    lines.push((temporary ? '全新品临时价' : '达线售价') + ' · ' +
      describe(price('target'), '无达线目标价') + '，' + describe(price('competitor'), '无达线竞品价'));
  }
  return lines;
}

function parentRanges(observed) {
  return (observed?.parents ?? []).filter((p) => p.lowUsd !== p.highUsd).map((p) => [
    sanitizeDiagnosticText(p.parent), range([p.lowUsd, p.highUsd], usd),
    p.band === 'crossing' && '跨线', p.band === 'missing' && '部分缺价',
  ].filter(Boolean).join(' · '));
}

function purchaseBasis(demand) {
  if (!demand) return;
  const { source, units, day, display } = demand;
  if (source === 'purchase_share')
    return [day, '目标子体有归属的购买份额 ' + percent(demand.share), '购买依据原件 ' + demand.ref.id].join(' · ');
  const provider = source === 'sif' ? 'SIF' : '卖家精灵';
  const sample = source === 'representative_variant' ? '同规格畅销代表月估销 ' + units + ' 件'
    : '本子体近 30 天购买档位' + (display ? ' ' + sanitizeDiagnosticText(display) + '，' : '') + '下限 ' + units + ' 件';
  return [provider, day, sample, demand.origin?.id && '购买依据原件 ' + demand.origin.id].filter(Boolean).join(' · ');
}

function windowBasis(window) {
  const source = { buybox: '购物车价', price: '商品价' }[window.key];
  return [
    source,
    window.from && window.through && window.from + ' 至 ' + window.through,
    '有效 ' + window.count + ' 天' + (window.windowDays ? '，窗口 ' + window.windowDays + ' 天' : ''),
    window.missingDays > 0 && '缺 ' + window.missingDays + ' 天',
    window.recovered && '缺日按高低两端复算，中位价均为 ' + usd(window.medianUsd),
    !window.recovered && window.boundsUsd && '中位价仅能确定在 ' + range(window.boundsUsd, usd) + '，未采用',
  ].filter(Boolean).join(' · ');
}

function priceEvidence(r, target) {
  const window = r.history?.selected;
  return [
    (target ? '目标 ' : '竞品 ') + r.asin,
    r.tier === 'different' && '有差异仍可比',
    usd(r.usd),
    Number.isFinite(r.usd) && r.usd < policy.minimum_reference_price_usd && '低于价线，保留作反证',
    r.ref?.id && '历史价原件 ' + r.ref.id,
    window && windowBasis(window),
    window && '近 ' + policy.pricing_recent_days + ' 天中位价 ' + usd(window.recentUsd),
    window && (window.heavy ? '有大额优惠' : window.couponHistory === 'observed' ? '有优惠'
      : window.couponHistory === 'absent' ? '未见优惠券' : '优惠情况未知'),
    !window && (statusText[r.status] ?? '缺历史依据'),
    r.history?.snapshots?.filter((s) => !window || (s.boundsUsd && !s.recovered)).map(windowBasis).join('。'),
    purchaseBasis(r.demand),
  ].filter(Boolean).join(' · ');
}

function trafficNote(data) {
  if (!data?.source) return;
  return [
    (data.source === 'sif' ? 'SIF' : '卖家精灵') + ' · 目标子体近 30 天',
    Number.isFinite(data.totalShare) && '已见 ' + data.positive + ' 个有流量的词，原始份额合计 ' + percent(data.totalShare),
    Number.isFinite(data.brandShare) ? '已识别品牌词占原始流量 ' + percent(data.brandShare) : '品牌词占比待核',
    '保留品牌词原始份额，不代表自有品牌可获得的流量',
  ].filter(Boolean).join('。');
}

function researchGap({ items, status, seller, sif, reason, keyword, asin, periodEnd }) {
  const label = (s) => statusText[s?.toLowerCase()] ?? '待核';
  return [
    '第 ' + items.join('、') + ' 项',
    seller && sif ? '卖家精灵' + label(seller) + '，SIF ' + label(sif) : status === 'pending' ? '待核' : label(status),
    sanitizeDiagnosticText(keyword ?? asin),
    periodEnd && '来源日期 ' + sanitizeDiagnosticText(periodEnd),
    sanitizeDiagnosticText(reason),
  ].filter(Boolean).join(' · ');
}

export function pendingLeads(unfinished) {
  if (!Array.isArray(unfinished)) return [];
  return unfinished.filter((row) => row.outcome === 'pending_value').map(({ asin, reason, lead }) => [
    sanitizeDiagnosticText(asin),
    sanitizeDiagnosticText(lead?.buyerNeed),
    sanitizeDiagnosticText(lead?.reason || reason),
    ...(lead?.scenarios ?? []).map((s) => (s.kind === 'target' ? '目标价 ' : '竞品价 ') +
      usd(s.saleUsd) + '，广告前毛利率 ' + percent(s.margin) + (s.applicable === false ? '（不适用）' : '')),
  ].filter(Boolean).join(' · '));
}

function researchNotes(state, id) {
  if (id === 5) {
    const issues = (state.demand ?? []).map((d) => {
      const status = statusText[d.status?.toLowerCase()];
      const kind = d.channel === 'MONTH' ? (d.metric === 'purchaseVolume' ? '月购买量' : '月搜索量')
        : d.channel === 'WEB' ? '网页趋势' : '购物趋势';
      const months = d.absentMonths ?? 0, blanks = (d.missing ?? 0) - months;
      const missing = (months ? '，缺 ' + months + ' 个月的记录' : '') + (blanks ? '，有 ' + blanks + ' 个空值' : '');
      return (status || missing) && kind + (status ?? '') + (d.through ? '（有值至 ' + d.through + '）' : '') + missing;
    });
    return issues.filter(Boolean).join('、');
  }
  if (id === 6) return [
    statusText[state.reverseStatus] && '卖家精灵反查' + statusText[state.reverseStatus],
    trafficNote(state.trafficEvidence) ?? (state.score.traffic === 'sif' && '采用 SIF 关键词流量占比'),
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
  const basis = `卖家精灵 · 美站小类 ${c.categoryId} · ${period} · 近 ${c.days} 天畅销样本 ${c.sampleProducts} 款` +
    (c.observedAt ? ' · 截止日可能未完，取得于 ' + c.observedAt : '');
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
  const mark = r.removableMark;
  const source = flagged && r.kind && r.sources.find((s) => s.kind === r.kind && s.locator && publicLink(s));
  const links = [...r.sources, ...checks.access.sources]
    .filter(publicLink)
    .map((s) => ({ url: publicLink(s), label: [s.kind, s.day, sanitizeDiagnosticText(s.locator)].filter(Boolean).join(' · ') || '查看原文' }));
  return {
    status: flagged ? '疑似侵权' : '初查未见明确冲突',
    flagged,
    tone: flagged ? 'attention' : '',
    summary: [r.feature, r.retained].filter(Boolean).map(sanitizeDiagnosticText).join(' · '),
    trademark: mark && ['可分离厂标', mark.feature, mark.source, '无标供货和成本待核'].map(sanitizeDiagnosticText).join(' · '),
    checks: [r.check, mark?.check].map(sanitizeDiagnosticText).filter(Boolean),
    links,
    flags: flagged ? [{ identifier: sanitizeDiagnosticText(r.identifier), feature: sanitizeDiagnosticText(r.feature),
      url: publicLink(source), checked_on: source?.day, locator: sanitizeDiagnosticText(source?.locator),
      risk: sanitizeDiagnosticText(r.risk), question: sanitizeDiagnosticText(r.check) }] : [],
  };
}

// Whitelist presentation fields. The raw receipt, author/reviewer identities,
// database locations and full quotation records remain outside the HTTP API.
export function project(state, batch, n) {
  const { spec, score, prices, supply, asin } = state;
  const scenarios = state.scenarios.filter((s) => s.applicable !== false);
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
    .filter((s, i) => s.usable && state.scenarios[i].meetsFloor)
    .map((s) => s.label + ' ' + usd(s.sale))
    .join('、');
  const why = [
    prices.temporary && '全新品临时价',
    scenes.length === 1 && (scenes[0].kind === 'target' ? '缺达标竞品价' : '缺达标目标价'),
    supply.crossing && '毛利跨线，仅' + passing + ' 达到 ' + floor,
    ...scenes.filter((s) => !s.usable).map((s) => s.label + '仅作反证'),
    prices.options.some((o, i) => o.single && scenes[i].usable) && '竞品达线价仅有一款支持',
    supply.onlyEstimatePasses && '仅估算方案达线，复购成本待核',
    ...scenes.filter((s, i) => s.usable && state.scenarios[i].fees.couponUsd === null).map((s) => s.label + '券费未知，暂未扣除'),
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
    priceCheck: supply.crossing && '毛利跨线，仅' + passing + ' 达线',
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
    buyerNeed: sanitizeDiagnosticText(spec.buyerNeed),
    core: sanitizeDiagnosticText(spec.core),
    lead: state.entryReason,
    conclusion: state.counterEvidence,
    samples: [...new Set(samples)],
    reviewNotes: [
      state.checks.access.feature,
      ...documentNotes(q),
      state.facts.restriction?.decision?.reason,
      state.checks.access.path && '准入路径待落实 · ' + state.checks.access.path,
      state.facts.restriction?.status === 'brand_only' && '美亚限制该品牌刊登，需另核自有品牌准入',
    ].filter(Boolean),
    gaps: state.missing,
    researchGaps: (state.researchGaps ?? []).map(researchGap),
    traffic: trafficNote(state.trafficEvidence),
    priceSummary: priceSummary(prices, scenes),
    parentRanges: parentRanges(prices.observed),
    priceNote: prices.historySummary && '本次标价、含低价的历史中位数和近 30 天价格仅供对照。竞品测算价取达线款中位数。购买档位与月估销均不代表精确订单。',
    demandBasis: category.basis,
    competition: scores
      .filter((s) => s.groupId === 'market_entry' || s.id === 10 || s.id === 11)
      .map((s) => [s.label, s.result, s.id]),
    prices: [
      !prices.historySummary && prices.note,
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
            d.buyerNeed && '买家需求 · ' + d.buyerNeed,
            d.core && '核心配置 · ' + d.core,
            d.lead,
            d.conclusion && '可能推翻判断的证据 · ' + d.conclusion,
            c.why,
            ...d.scenes.map((s) => s.headline),
            ...new Set(d.scenes.flatMap((s) => s.notes)),
            ...d.priceSummary,
            d.priceNote,
            d.parentRanges.length && '同父体标价区间 · ' + d.parentRanges.join('，'),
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
            d.scenes.length > 1 && '测算列序 · ' + d.scenes.map((s) => s.label).join(' / '),
            ...d.costRows.map((row) => row.label + ' ' + row.values.join(' / ')),
            d.checkout.sku,
            d.checkout.coreEvidence && '实物依据 · ' + d.checkout.coreEvidence,
            d.checkout.basis,
            d.checkout.quantities,
            d.checkout.money,
            d.checkout.settlement,
            d.checkout.completion,
            d.checkout.alternative,
            d.checkout.sources,
            d.checkout.difference,
            d.checkout.adverse && '不利情形 · ' + d.checkout.adverse,
            d.rights.status,
            d.rights.summary,
            d.rights.trademark,
            ...d.rights.flags.map((f) => [f.identifier, f.risk, f.checked_on, f.locator, f.url].filter(Boolean).join(' · ')),
            ...d.researchGaps,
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
    (batch.leads?.length ? '<h2>待核线索 · 不计入交付</h2>' +
      batch.leads.map((line) => '<p>' + escape(line) + '</p>').join('') : '') +
    '</main></html>'
  );
}
