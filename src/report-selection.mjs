import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { nonemptyStr } from './utils/objects.mjs';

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
  const count = key => format(ledger?.[key]);
  const dispositions = ledger ? ledger.dispositions : result.summary?.dispositions;
  const holdings = Object.entries(pools).map(([key, label]) =>
    label + ' ' + format(dispositions?.[key]));
  const channels = (ledger?.waves?.length ? ledger.waves : [{}]).map(wave => {
    const directions = channelLabels.map((label, index) => {
      const state = wave.directions?.[index + 1];
      const status = Object.hasOwn(channelStates, state) ? channelStates[state] : '未收到回执';
      return '<li><strong>' + label + '</strong> ' + status + '</li>';
    });
    const waveName = wave.wave_id ? '<p>' + escape(wave.wave_id) + '</p>' : '';
    return waveName + '<ul class="wave-directions">' + directions.join('') + '</ul>';
  });
  return '<section class="selection-ledger"><h2>本批蓄水池进出与五路渠道底账</h2>' +
    '<p>目标净合格 ' + count('target') + ' 张 ／ 实交 ' + count('delivered') +
    ' 张（新挖 ' + count('new_delivered') + '，蓄水池存货 ' + count('stock_delivered') + '）</p>' +
    '<p>实查 ' + count('inspected') + ' 款，池内余 ' + count('remaining') +
    ' 款，入选深究夹在研 ' + count('deep_research') + ' 款</p>' +
    '<p>' + holdings.join(' ／ ') + '</p>' + channels.join('') + '</section>';
}

export function renderCardChecks(scored, candidate, snapshot, { diagnosis, inquiry }) {
  const checks = candidate.selection_checks ?? {};
  const gaps = [];
  const skips = [];
  if (checks.main_entry !== true) gaps.push('缺少主买词回执，需求与精准竞价待核。');
  if (checks.pagination !== true) gaps.push('缺少连续翻页见底回执，同款总销量待核。');
  if (checks.visual_peers !== true) gaps.push('同款拼图或逐款规格比对缺回执，价格带待核。');
  if (checks.price_band === false) gaps.push('同款售价缺少可核对的价格历史，价格带待核。');
  if (checks.q31_leaf_page === false) gaps.push('缺少小类前 100 名的完整单页，新品起步样板待核。');
  if (checks.vision !== true) gaps.push('缺少 Terra 验图，工厂所选规格是否齐套待核。');
  if (checks.readback !== true) gaps.push('缺少 1688 页面五项回读，百套结算数量或所选规格待核。');
  else if (!candidate.presentation?.selected_sku_screenshot_data_uri) {
    gaps.push('已收到 1688 页面五项回读，已核实报价的脱敏结算截图待补。');
  }
  if (candidate.sp_api_calibration?.finalist_calibration_complete !== true) {
    gaps.push('缺少完整 SP-API 校准，待核官方包装、费用或美国站销售限制。');
  }
  if (checks.needs_another_before_cost_kill && checks.checked_factories === 1 &&
      ['fail', 'cross'].includes(snapshot.marginFloorStatus)) {
    gaps.push('目前仅核实一家齐套源头厂，继续核第 2–3 家报价后再定。');
  }
  if (checks.dispute || snapshot.pendingPeerCount) gaps.push('终审对同款规格仍有异议，暂不计入合格张数。');
  else if (snapshot.aiDisputeCount) gaps.push('独立复核发现同款规格有异议，等待正式裁定。');

  const crossing = candidate.selection_hold === 'crossing_30pct_interval' ||
    scored.effective_disposition === 'crossing_30pct_interval';
  if (candidate.selection_hold === 'crossing_30pct_interval' ||
      (crossing && !diagnosis && !inquiry && !candidate.design_figures_rule_skipped)) {
    skips.push('毛利跨 30% 待核 · 暂未跑差评/专利付费深挖');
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
    skips.push('首家源头厂毛利稳过 30% · 按防滑块规则停翻第 2 家');
  }
  const group = (label, rows) => rows.length
    ? '<div><strong>' + label + '</strong><ul>' + rows.map(line => '<li>' + line + '</li>').join('') + '</ul></div>'
    : '';
  if (!gaps.length && !skips.length) return '<p class="checks-complete">本卡已核对主买词、同款、货源和官方费用。</p>';
  return '<aside class="card-checks" aria-label="缺口与规则免跑">' +
    group('待补证', gaps) + group('按规则暂缓或免跑', skips) + '</aside>';
}

export function renderSpecPair(presentation, imagePool, imageUri, cardId) {
  const figures = [
    ['amazon', '亚马逊目标变体主图', presentation.target_variant_image_data_uri],
    ['factory', '1688 选定规格与百套结算截图', presentation.selected_sku_screenshot_data_uri],
  ].map(([side, label, source]) => {
    const uri = imageUri(source);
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

function sameRevision(a, b) {
  const hashA = a?.form_spec_sha256 ?? a?.spec_sha256;
  const hashB = b?.form_spec_sha256 ?? b?.spec_sha256;
  return (a?.spec_version == null || b?.spec_version == null || a.spec_version === b.spec_version) &&
    (!hashA || !hashB || hashA === hashB);
}

export function packagingRescues(cards, originals, snapshots, saved) {
  const states = new Map(snapshots.map(s => [s.candidateId, s]));
  const owners = new Map();
  const attached = [];
  for (const card of cards) {
    if (!card?.candidate_id) continue;
    const original = originals.get(card.candidate_id);
    const snapshot = states.get(card.candidate_id);
    const owner = { card, original, snapshot };
    owners.set(card.candidate_id, owner);
    if (snapshot?.formId) owners.set(snapshot.formId, owner);
    if (card.packaging_redesign_shortlist) {
      attached.push({ ...card.packaging_redesign_shortlist, form_id: snapshot?.formId ?? card.candidate_id, label: card.label });
    }
  }
  const rescued = new Map();
  for (const row of [...attached, ...saved]) {
    if (row?.eligible !== true || row.specific_rights_conflict || row.rights_conflict || row.specific_rights_conflict_proven ||
        row.needs_another_before_cost_kill || (row.margin_interval_verdict && row.margin_interval_verdict !== 'all_below_30pct')) continue;
    const price = row.price_usd ?? row.effective_price_usd;
    const originalMargin = row.original_margin ?? row.current_margin;
    const improvedMargin = row.redesigned_margin ?? row.trimmed_margin;
    if (!Number.isFinite(row.overshoot_mm) || row.overshoot_mm <= 0 ||
        row.overshoot_mm > BUSINESS_THRESHOLDS.borderline_package_rescue_max_mm ||
        !Number.isFinite(improvedMargin) || improvedMargin < BUSINESS_THRESHOLDS.pre_ad_margin_floor ||
        (Number.isFinite(originalMargin) && originalMargin >= BUSINESS_THRESHOLDS.pre_ad_margin_floor) ||
        (Number.isFinite(price) && price < BUSINESS_THRESHOLDS.minimum_reference_price_usd)) continue;

    const id = row.form_id ?? row.candidate_id ?? row.id;
    const owner = owners.get(id);
    if (owner) {
      const modern = owner.card.effective_disposition === 'packaging_redesign_shortlist';
      const historical = owner.card.effective_disposition === 'hard_excluded' ||
        (!owner.card.effective_disposition && owner.card.queue === 'excluded');
      const needsFactory = owner.original?.selection_checks?.needs_another_before_cost_kill;
      if ((!modern && !historical) || !owner.snapshot?.marginOnlyRejection ||
          needsFactory === true || (modern && needsFactory !== false) ||
          !sameRevision(row, owner.original) || owner.original?.judgments?.specific_design_rights?.proven_conflict) continue;
    }
    const key = owner?.snapshot?.formId ?? id ?? row.label;
    if (!rescued.has(key)) rescued.set(key, { ...row, form_id: key, redesigned_margin: improvedMargin,
      ...(owner?.original?.spec_version != null ? { spec_version: owner.original.spec_version } : {}) });
  }
  return [...rescued.values()].sort((a, b) => a.overshoot_mm - b.overshoot_mm ||
    b.redesigned_margin - a.redesigned_margin || String(a.form_id).localeCompare(String(b.form_id), 'en'));
}

export function renderHoldingLedger(result, snapshots, packaging, { escape, reasonText, rangeText }) {
  const cards = result.candidates ?? [];
  const crossing = cards.flatMap((card, i) => card.effective_disposition === 'crossing_30pct_interval'
    ? ['<li><a href="#candidate-' + (i + 1) + '">' + escape(card.label ?? card.candidate_id) + '</a></li>'] : []);
  const runLedger = result.selection_ledger?.scratched;
  const snapshotById = new Map(snapshots.map(s => [runLedger ? s.formId : s.candidateId, s]));
  const scratched = runLedger ?? cards.flatMap(card => {
    if (!['excluded', 'deferred'].includes(card.queue) &&
        !['hard_excluded', 'deferred'].includes(card.effective_disposition)) return [];
    const primary = card.operating_periods?.find(p => p.id === card.qualification?.display_period_id) ?? card;
    const failed = primary.screening?.conditions?.filter(c => ['fail', 'defer'].includes(c.status)) ?? [];
    const steps = {
      strong_date_dependency: '发现初筛', reference_price: '同款价格核验', margin: '1688 核价',
      specific_form_rights: '权利预查', public_compliance_or_category_ban: '合规核验',
    };
    return [{
      form_id: card.candidate_id, label: card.label ?? card.candidate_id, step: steps[failed[0]?.id] ?? '筛查',
      reason: failed.map(check => reasonText(check.reason)).join('，'),
      target_goods_cny_for_30pct: primary.diagnostics?.economics?.target_goods_cny_for_30pct,
    }];
  });
  const rescued = new Map(packaging.map(item => [item.form_id, item]));
  const rows = scratched.filter(row => {
    const key = snapshotById.get(row.form_id)?.formId ?? row.form_id;
    return !rescued.has(key) || !sameRevision(row, rescued.get(key));
  }).map(row => {
    const snapshot = snapshotById.get(row.form_id);
    const costOnly = snapshot?.marginOnlyRejection ?? row.margin_interval_verdict === 'all_below_30pct';
    let target = '';
    if (costOnly) {
      const amount = Number.isFinite(row.target_goods_cny_for_30pct) ? row.target_goods_cny_for_30pct.toFixed(2) :
        (snapshot?.targetGoodsCnyAt30Pct ? rangeText(snapshot.targetGoodsCnyAt30Pct) : null);
      target = amount ? '，需把拿货价压到 ¥' + amount + ' 才达标' : '，达到 30% 毛利所需拿货价待核';
    }
    return '<li><strong>' + escape(row.label) + '</strong> · ' + escape(row.step) + ' · ' +
      escape(row.reason || '原因待补证') + target + '</li>';
  });
  const empty = runLedger ? '本轮没有划掉或暂缓的款式。' : '本批未提供完整的逐款淘汰记录。';
  const count = runLedger || rows.length ? '（' + rows.length + '）' : '';
  return (crossing.length ? '<section class="method-section"><h2>跨 30% 待核区</h2><ul>' + crossing.join('') + '</ul></section>' : '') +
    '<details class="scratched-ledger"><summary>本轮划掉与暂缓' + count + '</summary>' +
    (rows.length ? '<ul>' + rows.join('') + '</ul>' : '<p>' + empty + '</p>') + '</details>';
}
