import { sameRevision, scratchRecord } from './selection-ledger.mjs';
export { packagingRescues } from './selection-ledger.mjs';
import { sanitizeDiagnosticText } from './contracts.mjs';
import { nonemptyStr } from './utils/objects.mjs';

const US_PHONE_FALLBACK_RE = /(?<!\d)(?:\+?1[-.\s]?)?(?:\([2-9]\d{2}\)[-.\s]?|[2-9]\d{2}[-.\s])\d{3}[-.\s]\d{4}(?!\d)/g;
const HTML_FALLBACK_CHARS = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function defaultEscapeCardText(value) {
  const cleaned = sanitizeDiagnosticText(String(value ?? ''))
    .replace(/\u65fa\u65fa/g, '1688 问厂')
    .replace(US_PHONE_FALLBACK_RE, '[REDACTED_PHONE]');
  return cleaned.replace(/[&<>"']/g, ch => HTML_FALLBACK_CHARS[ch]);
}

const channelLabels = ['关键词榜单', '精品店与新品店铺', '类目供给缺口', '1688 站内上升榜', '站外真实需求'];
const channelStates = {
  has_leads: '查到线索', checked_zero: '已查，零线索',
  not_scheduled: '本轮未安排', paused_error: '遇阻暂停',
};
const pools = {
  crossing_30pct_interval: '跨 30% 待核', packaging_redesign_shortlist: '改包装可救',
  private_mold_reserved: '私模留存', pending_evidence: '待补证', hard_excluded: '已划掉',
};

function cardAttachment(result, original, key, contract) {
  const raw = result?.[key] ?? original?.[key] ?? original?.presentation?.[key];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.contract !== contract || !nonemptyStr(raw.form_id)) return null;
  const id = result?.candidate_id ?? original?.id;
  return !nonemptyStr(id) || raw.form_id.trim() === id.trim() ? raw : null;
}

export function resolveR59ReturnCauseDiagnosis(result, original) {
  const raw = cardAttachment(result, original, 'return_cause_diagnosis', 'ReturnCauseDiagnosis');
  return ['verified_variant_quotes', 'partial_or_unverified_variant', 'insufficient_evidence'].includes(raw?.evidence_status) ? raw : null;
}

export function resolveR59FactoryInquiryChecklist(result, original) {
  const raw = cardAttachment(result, original, 'factory_inquiry_1688', 'FactoryInquiryChecklist1688');
  if (raw?.auto_send_prohibited !== true) return null;
  const structured = Array.isArray(raw.structured_items) ? raw.structured_items.filter(it => it && typeof it === 'object') : [];
  const questions = Array.isArray(raw.wangwang_questions) ? raw.wangwang_questions.filter(nonemptyStr) : [];
  return (structured.length || questions.length) === 5 ? raw : null;
}

export function renderSelectionLedger(result, format, escape) {
  const ledger = result.selection_ledger;
  const assembly = ledger?.mode === 'assembly';
  const count = key => format(ledger?.[key]);
  const dispositions = ledger ? ledger.dispositions : result.summary?.dispositions;
  const current = result.profile_revision >= 59;
  const holdings = Object.entries(pools).filter(([key]) => !assembly || Number.isFinite(dispositions?.[key]))
    .filter(([key]) => !current || key !== 'crossing_30pct_interval' || dispositions?.[key] !== 0)
    .map(([key, label]) => label + ' ' + format(dispositions?.[key]));
  const waves = ledger?.waves?.length ? ledger.waves : assembly ? [] : [{}];
  const channels = waves.map(wave => {
    const directions = channelLabels.map((label, index) => {
      const state = wave.directions?.[index + 1];
      const status = Object.hasOwn(channelStates, state) ? channelStates[state] : '未收到回执';
      return '<li><strong>' + label + '</strong> ' + status + '</li>';
    });
    const waveName = wave.wave_id ? '<p>' + escape(wave.wave_id) + '</p>' : '';
    return waveName + '<ul class="wave-directions">' + directions.join('') + '</ul>';
  });
  const headline = assembly
    ? '本批组装实查 ' + count('inspected') + ' 款 ／ 净合格 ' + count('delivered') + ' 张'
    : '目标净合格 ' + count('target') + ' 张 ／ 实交 ' + count('delivered') +
      ' 张（新挖 ' + count('new_delivered') + '，蓄水池存货 ' + count('stock_delivered') + '）';
  const balances = [];
  if (!assembly) balances.push('实查 ' + count('inspected') + ' 款');
  if (!assembly || Number.isFinite(ledger.remaining)) balances.push('池内余 ' + count('remaining') + ' 款');
  if (!assembly || Number.isFinite(ledger.deep_research)) balances.push('入选深究夹在研 ' + count('deep_research') + ' 款');
  const title = '本批蓄水池进出与五路渠道底账';
  const body = (current ? '<p>' + headline + '</p><details><summary>' + title + '</summary>'
    : '<h2>' + title + '</h2><p>' + headline + '</p>') +
    (balances.length ? '<p>' + balances.join('，') + '</p>' : '') +
    (holdings.length ? '<p>' + holdings.join(' ／ ') + '</p>' : '') +
    (channels.length ? channels.join('') : '<p>本批未附五路渠道发现回执。</p>');
  return '<section class="selection-ledger">' + body + (current ? '</details>' : '') + '</section>';
}

const visionBanners = {
  gaps_found: 'Terra 已验图 · 发现配件或材质细节待向工厂确认（暂按未齐套留待补证）。',
  mismatch: 'Terra 已验图 · 判定当前工厂规格与目标款不符。',
  missing: '缺少 Terra 验图，工厂所选规格是否齐套待核。',
};

export function renderCardChecks(scored, candidate, snapshot, { diagnosis, inquiry, escape } = {}) {
  const escapeItem = typeof escape === 'function' ? escape : defaultEscapeCardText;
  const checks = candidate.selection_checks ?? {};
  const gaps = [];
  const skips = [];
  const samples = [];
  const patentGaps = candidate.patent_view_gaps ?? [];
  if (patentGaps.includes('official_patent_views')) gaps.push('缺官方专利视图，待补同一专利的官方附图。');
  if (patentGaps.includes('factory_1688_views')) gaps.push('缺 1688 工厂实物侧面／背面／拆件图，待核当前 SKU。');
  if (Number.isSafeInteger(checks.complete_leaf_count)) skips.push('该小类全榜共 ' + checks.complete_leaf_count + ' 款');
  const estimates = new Set(checks.completion_estimates?.map(row => row.note));
  for (const detail of candidate.sample_confirmation ?? []) {
    if (!estimates.has(detail)) samples.push(escapeItem(detail));
  }
  for (const note of estimates) skips.push(escapeItem(note));
  for (const item of candidate.gate4_sample_confirmation_items ?? []) {
    const rawReason = String(item?.reason ?? '').trim();
    if (!rawReason) continue;
    const reason = escapeItem(rawReason);
    if (reason) samples.push(reason);
  }
  const specObj = candidate.physical_spec ?? candidate.form ?? {};
  const allScenarios = [
    ...(candidate.economics?.scenarios ?? []),
    ...(candidate.economics?.operating_periods ?? []).flatMap(p => p?.scenarios ?? []),
  ];
  const hasUnknownWoodOrMagnet =
    candidate.contains_wood_or_bamboo === 'unknown' ||
    candidate.contains_magnet === 'unknown' ||
    specObj?.contains_wood_or_bamboo === 'unknown' ||
    specObj?.contains_magnet === 'unknown' ||
    candidate.wood_or_magnet_status === 'unknown' ||
    checks.wood_or_magnet_unknown === true ||
    allScenarios.some(sc =>
      sc?.wood_or_magnet_sensitivity_crosses_30pct === true ||
      sc?.cost_ledger?.wood_or_magnet_status === 'unknown' ||
      sc?.cost_ledger?.source_inputs?.wood_or_magnet_status === 'unknown',
    );
  if (hasUnknownWoodOrMagnet && !samples.some(line => line.includes('±¥1/kg'))) {
    samples.push('木竹／磁吸属性待核实（海卡头程存在 ±¥1/kg 附加费浮动，拿样须实测确认是否含木竹或磁铁）');
  }
  if (checks.main_entry !== true) gaps.push('缺少主买词回执，需求与精准竞价待核。');
  if (checks.pagination !== true) gaps.push('缺少连续翻页见底回执，同款总销量待核。');
  if (checks.visual_peers !== true) gaps.push('同款拼图或逐款规格比对缺回执，价格带待核。');
  if (checks.price_band === false) gaps.push('同款售价缺少可核对的价格历史，价格带待核。');
  if (candidate.newcomer_cohort?.query_complete === false || candidate.newcomer_cohort?.reference_supported === false) {
    gaps.push('同规格同行搜索、上架时间或全龄销量基准待核，新品起步样板待补证。');
  }
  const vision = checks.vision_status ?? (checks.vision ? 'passed' : 'missing');
  if (Object.hasOwn(visionBanners, vision)) gaps.push(visionBanners[vision]);
  if (checks.readback !== true) gaps.push('缺少 1688 页面五项回读，百套结算数量或所选规格待核。');
  else if (!candidate.presentation?.selected_sku_screenshot_data_uri) {
    gaps.push('已收到 1688 页面五项回读，所选报价的脱敏截图待补。');
  }
  if (candidate.sp_api_calibration?.finalist_calibration_complete !== true) {
    gaps.push('缺少完整 SP-API 校准，待核官方包装、费用或美国站销售限制。');
  }
  if (checks.needs_another_before_cost_kill && checks.checked_factories === 1 &&
      ['fail', 'cross'].includes(snapshot.marginFloorStatus)) {
    gaps.push('目前仅核实一家可用供应商，继续核对第二家报价。');
  }
  if (checks.dispute || snapshot.pendingPeerCount) gaps.push('终审对同款规格仍有异议，暂不计入合格张数。');
  else if (snapshot.aiDisputeCount) gaps.push('独立复核发现同款规格有异议，等待正式裁定。');

  if (candidate.step5_research?.owner_requested && !inquiry) {
    gaps.push('主人已点名深究，1688 问厂清单待生成。');
  } else if (scored.qualification?.counts_toward_target || diagnosis || inquiry) {
    if (!diagnosis) gaps.push('缺少差评与退货原因核对。');
    if (!candidate.judgments?.specific_design_rights?.prescreen_completed) gaps.push('缺少针对本规格的权利预查回执。');
    if (!inquiry) gaps.push('缺少按本规格整理的 1688 问厂清单。');
  }
  if (candidate.design_figures_rule_skipped === true) {
    skips.push('未检出相关在期 USD 外观附图 · 按规则免跑附图比对');
  }
  if ((checks.first_factory_passed || checks.checked_factories === 1) && checks.vision && checks.readback &&
      snapshot.marginFloorStatus === 'pass' && !snapshot.pendingPeerCount && !snapshot.aiDisputeCount) {
    skips.push('首家供应商毛利稳定达标，已停止比价');
  }
  const group = (label, rows) => rows.length
    ? '<div>' + (label ? '<strong>' + label + '</strong>' : '') + '<ul>' + rows.map(line => '<li>' + line + '</li>').join('') + '</ul></div>'
    : '';
  if (samples.length) {
    const details = '<details><summary>拿样或询价时确认（' + samples.length + ' 项）</summary>' +
      group('', samples) + '</details>';
    return '<aside class="card-checks" aria-label="待核事项">' + group('待补证', gaps) +
      group('调查说明', skips) + details + '</aside>';
  }
  if (!gaps.length && !skips.length) return '<p class="checks-complete">本卡已核对主买词、同款、货源和官方费用。</p>';
  return '<aside class="card-checks" aria-label="缺口与规则免跑">' +
    group('待补证', gaps) + group('按规则暂缓或免跑', skips) + '</aside>';
}

export function renderSpecPair(presentation, imagePool, imageUri, cardId, orderUnitsRange) {
  const target = imageUri(presentation.target_variant_image_data_uri);
  const reference = target ? null : imageUri(presentation.hero_image_data_uri) ?? imageUri(presentation.image_data_uri);
  const quotation = imageUri(presentation.selected_sku_screenshot_data_uri);
  // Historical signed cards lack the per-image quantity. Only use an unambiguous batch size.
  const sets = presentation.selected_sku_sets ??
    (orderUnitsRange && orderUnitsRange[0] === orderUnitsRange[1] ? orderUnitsRange[0] : null);
  const quantity = sets === 100 ? '百套' : Number.isSafeInteger(sets) && sets > 0 ? ' ' + sets + ' 套' : '';
  const labels = {
    verified: presentation.selected_sku_base_only ? '1688 主件' + quantity + '结算截图（不含补齐配件）'
      : '1688 选定规格与' + quantity + '结算截图', mismatch: '1688 实拍报价截图（规格不符留档）',
    pending: '1688 实拍报价截图（待补五项回读或齐套核实）',
  };
  const status = presentation.selected_sku_screenshot_status ?? 'pending';
  const figures = [
    ['amazon', reference ? '亚马逊参考主图（待单绑目标变体）' : '亚马逊目标变体主图', target ?? reference],
    ['factory', Object.hasOwn(labels, status) ? labels[status] : labels.pending, quotation],
  ].map(([side, label, uri]) => {
    const caption = '<figcaption>' + label + '</figcaption>';
    if (!uri) return '<figure>' + caption + '<p class="muted">缺少对应图片</p></figure>';
    const zoomId = cardId + '-' + side + '-zoom';
    const media = imagePool.renderImage(uri, { alt: label });
    return '<figure>' + caption + '<a class="zoom-trigger" href="#' + zoomId + '" aria-label="放大' + label + '">' + media + '</a>' +
      '<div class="css-lightbox" id="' + zoomId + '" role="dialog" aria-label="' + label + '">' +
      '<a class="lb-backdrop" href="#' + cardId + '" aria-label="关闭大图"></a><div class="lb-sheet">' +
      '<div class="lb-head"><strong>' + label + '</strong><a class="lb-close" href="#' + cardId + '">关闭返回</a></div>' +
      media + '</div></div></figure>';
  });
  return '<section class="spec-pair" aria-label="同规格图片核对">' + figures.join('') + '</section>';
}

export function goodsTargetText([low, high]) {
  const floor = '¥' + low.toFixed(2);
  const range = low === high ? floor : floor + '–¥' + high.toFixed(2);
  if (high < 0) return '30% 毛利对应拿货价上限 ' + range + '，即使货价为零也未达标';
  if (low === high) return '需把拿货价压到 ' + floor + ' 才达标';
  if (low < 0) return '各售价情景的拿货价上限 ' + range + '，部分情景即使货价为零也未达标';
  return '各售价情景的拿货价上限 ' + range + '，整张卡达标需把拿货价压到 ' + floor + ' 或更低';
}

export function renderHoldingLedger(result, snapshots, packaging, { escape, reasonText }) {
  const cards = result.candidates ?? [];
  const crossing = cards.flatMap((card, i) => card.effective_disposition === 'crossing_30pct_interval'
    ? ['<li><a href="#candidate-' + (i + 1) + '">' + escape(card.label ?? card.candidate_id) + '</a></li>'] : []);
  const runLedger = result.selection_ledger?.scratched;
  const snapshotById = new Map(snapshots.map(s => [runLedger ? s.formId : s.candidateId, s]));
  const scratched = runLedger ?? cards.flatMap(card => {
    if (!['excluded', 'deferred'].includes(card.queue) &&
        !['hard_excluded', 'deferred'].includes(card.effective_disposition)) return [];
    return [scratchRecord({ score: card, form: { form_id: card.candidate_id } })];
  });
  const rescued = new Map(packaging.map(item => [item.form_id, item]));
  const rows = scratched.filter(row => {
    const key = snapshotById.get(row.form_id)?.formId ?? row.form_id;
    return !rescued.has(key) || !sameRevision(row, rescued.get(key));
  }).map(row => {
    const snapshot = snapshotById.get(row.form_id);
    const marginFailed = row.margin_failed ?? snapshot?.marginFailed ??
      (row.margin_interval_verdict === 'all_below_30pct' || Number.isFinite(row.target_goods_cny_for_30pct));
    let target = '';
    if (marginFailed) {
      const cap = row.target_goods_cny_for_30pct;
      const snapshotRange = snapshot?.targetGoodsCnyAt30Pct;
      // Older ledger rows may carry only the most favorable scenario's ceiling.
      let caps = snapshotRange;
      if (Object.hasOwn(row, 'target_goods_cny_range_for_30pct')) caps = row.target_goods_cny_range_for_30pct;
      else if (Number.isFinite(cap) && snapshotRange?.[0] === snapshotRange?.[1]) caps = [cap, cap];
      const known = Array.isArray(caps) && caps.length === 2 && caps.every(Number.isFinite);
      target = '，' + (known ? goodsTargetText(caps) : '达到 30% 毛利所需拿货价待核');
    }
    const reasons = Array.isArray(row.reasons) ? row.reasons.map(reasonText) : [];
    return '<li><strong>' + escape(row.label) + '</strong> · ' + escape(row.step) + ' · ' +
      escape(reasons.join('，') || reasonText(row.reason || '原因待补证')) + target + '</li>';
  });
  const empty = runLedger ? '本轮没有划掉或暂缓的款式。' : '本批未提供完整的逐款淘汰记录。';
  const count = runLedger || rows.length ? '（' + rows.length + '）' : '';
  return (crossing.length ? '<section class="method-section"><h2>跨 30% 待核区</h2><ul>' + crossing.join('') + '</ul></section>' : '') +
    '<details class="scratched-ledger"><summary>本轮划掉与暂缓' + count + '</summary>' +
    (rows.length ? '<ul>' + rows.join('') + '</ul>' : '<p>' + empty + '</p>') + '</details>';
}
