import { J, X, photo } from './common.js';
import { element, box, link, note, stat, target, chapters, external, picture, lookup } from './ui.js';

const { el, jump, icon } = J;
const currency = v => Number.isFinite(v) ? '$' + v.toFixed(2) : '待核';
const percent = v => Number.isFinite(v) ? (v * 100).toFixed(2) + '%' : '待核';
const points = pair => pair ? [...new Set(pair.map(v => v !== 0 && Math.abs(v) < .005 ? v.toPrecision(2) : +v.toFixed(2)))].join('–') : '待核';
const para = text => text && el('p', '', text);
const small = text => el('small', 'rMuted', text);
const h2 = title => el('h2', '', title);
const h3 = title => el('h3', '', title);
const block = (title, ...body) => element('section', 'rBlock', h2(title), ...body);
const fold = (label, ...body) => element('details', 'rFold', element('summary', '', label, icon('down')), ...body);
const list = values => values?.length ? element('ul', 'rList', values.map(v => el('li', '', v))) : null;
const outLinks = links => links?.length && box('rLine', links.map(row => external(row.label, row.url)));
function focus(node, active) {
  if (active) node.dataset.location = '';
  return node;
}
function fact(label, body) {
  return body ? box('rFact', el('strong', '', label), Array.isArray(body) ? list(body) : para(body)) : null;
}
function table(labels, rows, cls = '') {
  return box('rScroll', element('table', 'rData ' + cls,
    element('thead', '', element('tr', '', labels.map(label => el('th', '', label)))),
    element('tbody', '', rows.map(row => element('tr', '', row.map((v, i) => element(i ? 'td' : 'th', '', v ?? '—')))))));
}
function sources(c) {
  return box('rLine', ...c.asin.split(' · ').filter(v => /^[A-Z0-9]{10}$/.test(v))
    .map(asin => box('rLine', external(asin, 'https://www.amazon.com/dp/' + asin), X.copy('ASIN', asin, true))));
}
function siblingList(c, rows, key) {
  if (rows.length < 2) return;
  return box('rSiblings', box('rSplit', box('rLine', h3('同批商品'), small('广告前毛利率')), jump('整批对比 →', '#focus' + c.n, 'rLink')),
    box('siblingRow', rows.map(row => {
      const a = jump('', target(row, key), 'sibling');
      a.title = row.title;
      if (row === c) a.setAttribute('aria-current', 'true');
      a.append(photo(row), box('', el('span', '', row.title), el('b', '', row.pre)));
      return a;
    })));
}
function picturePair(c, d, cover) {
  const index = d.figures.findIndex(p => p.type !== 'factory');
  const factory = d.figures.findLastIndex(p => p.type === 'factory');
  const alt = d.figures.map((_, i) => i !== index && i !== factory && picture(d.figures, i, 'thumb'));
  const target = box('rTarget', picture(d.figures, index), small(c.photoCaption), alt.some(Boolean) && box('rLine', alt));
  const panel = box('rFactory', picture(d.figures, factory, cover ? 'miniQuote' : 'rFigure'),
    box('', el('strong', '', c.factory?.label || '缺 1688 结算截图'), c.order && small(c.order + ' 套报价')));
  return element('figure', cover ? 'coverPhoto' : 'rPair', target,
    cover ? box('photoFoot', box('', small('参考商品 ASIN'), sources(c)), panel) : panel);
}
function overview(c, d, rows) {
  const title = el('h1', c.title.length > 40 ? 'longTitle' : '', c.title);
  const badges = box('rLine', el('span', 'stage', c.stage),
    c.rights.flagged && jump('权利红标 · 疑似侵权', target(c, 'risk'), 'riskFlag'),
    d.checkout && jump(d.checkout.label, target(c, 'sample'), 'grade ' + c.grade),
    c.orderAlert && jump(c.orderAlert, target(c, 'sample'), 'grade yellow'),
    link(c, 'review', c.review, 'rMuted'), small('数据截至 ' + c.asOf));
  const main = box('rHighlight', stat(c, 'pre', '广告前毛利率', '每套贡献  ' + c.take),
    stat(c, 'scored', c.missing ? '已得分 · 已评 ' + c.covered + ' 分' : '当前得分 / ' + (c.full ?? '—'),
      c.pending.length ? `${c.pending.length} 项待核，共 ${c.missing ?? '—'} 分` : '全部已评分'));
  const ad = box('adRead', small('按售价的 15% 扣广告费后'), jump('毛利率  ' + c.post, target(c, 'after'), ''),
    jump('每套贡献  ' + c.earn, target(c, 'earn'), ''));
  const stats = box('rStats', stat(c, 'price'), stat(c, 'cost', c.estimated ? '裸货 · ' + c.estimateLabel : undefined),
    stat(c, 'demand', '小类样本销量'), stat(c, 'share'));
  const risks = note(c, 'risk', '专利与侵权 · ' + c.rights.status, c.rights.summary, c.rights.tone);
  const price = c.why && note(c, 'price', '参考售价 · ' + c.basis, c.why);
  const checkout = d.checkout;
  const order = checkout && note(c, 'sample', checkout.money,
    [checkout.difference, checkout.basis, ...(checkout.grade === 'yellow' ? checkout.samples : [])].filter(Boolean).join(' · '), checkout.grade);
  const prices = box('offerPairs', d.scenes.filter(s => s.usable && s.label).map(s =>
    jump(s.headline, target(c, 'money'), 'rLink')));
  const intro = box('coverCopy', badges, title, lookup(c), main, ad, prices, stats, order,
    box('firstChecks', c.rights.tone === 'attention' ? [risks, price] : [price, risks]),
    box('rSplit', small('毛利已计退款。裸货价未含国内运费。'), external('查看原卡', c.origin)));
  return box('rOverview', box('rHero', picturePair(c, d, true), intro), siblingList(c, rows, 'summary'),
    box('rColumns', box('', block('判断与待核事项', para(d.lead),
      fact('买家需求', d.buyerNeed), fact('核心配置', d.core),
      fact('可能推翻判断的证据', d.conclusion),
      link(c, 'review', '核对意见与证据缺口')), block('下一步核实', list(d.samples.slice(0, 3)),
      d.samples.length === 0 && para('先核实销售规格与包装，再按本款问题向供应商确认。'), link(c, 'sample', '查看实物、报价与问厂清单'))),
      box('rRail', h3('本款规格'), para(c.variant), X.copy('规格', c.variant),
        c.long !== c.title && fold('原报告中的产品描述', para(c.long)), note(c, 'missing', '待核项目', c.pending.map(r => r.label).join('、') || '无待核评分', 'compared'))));
}

function scoreEntry(c, row, next, active) {
  const unset = !row.range;
  const score = unset ? row.headline : points(row.range);
  const summary = element('summary', '', el('strong', '', row.label), el('span', '', unset ? '未计入当前得分' : row.headline),
    box('points', el('b', '', score), small(' / ' + row.weight)), icon('down'));
  const refs = row.refs.filter(Number.isInteger);
  const evidence = box('evidenceLinks', refs.map(n => jump('证据 ' + n, target(c, 'e' + n), 'rLink')),
    !refs.length && small('没有可直接对应的证据编号，请核对原卡。'));
  const checks = [fact('实查记录', row.observed), fact(row.id === 17 ? '仓储条件' : '适用条件', row.crossCheck)].filter(Boolean);
  const more = fold(checks.length ? '查看分析过程与原始依据' : `核对原始依据 · ${refs.length} 条`,
    ...checks, evidence, external('查看原卡', c.origin));
  const why = element('details', 'scoreLine' + (unset ? ' unscored' : ''), summary,
    box('explain', el('p', 'scoreConclusion', row.result),
      fact('分析依据', row.reasoning || '原报告没有单列这项判断的具体理由。'), fact('评分方法', row.basis),
      fact('限制与反证', row.caveat), fact('下一步', row.next), outLinks(row.links) || null,
      box('rSplit', row.id === 20 && link(c, 'risk', '查看权利初查'),
        next && link(next, 'why' + row.index, '看下一款的同一项')), more));
  why.open = active;
  return focus(why, active);
}

function scoring(c, d, key, next) {
  const zero = d.scores.filter(row => !row.missing && row.range?.every(v => v === 0));
  const filters = [['score', '全部 ' + d.scores.length], ['missing', '待核 ' + c.pending.length], ['zero', '零分 ' + zero.length]];
  const nav = box('rFilters', filters.map(([id, title]) => jump(title, target(c, id),
    (filters.some(([k]) => k === key) ? key === id : id === 'score') ? 'on' : '')));
  const scores = key === 'missing' ? d.scores.filter(row => row.missing > 0) : key === 'zero' ? zero : d.scores;
  const content = box('scoreGroups', nav);
  if (d.researchGaps?.length) content.append(fact('证据缺口', d.researchGaps));
  if (!scores.length) content.append(el('p', 'rEmpty', key === 'missing' ? '没有待核的评分项。' : '没有明确计为零分的项目。'));
  for (const [id, entries] of Object.entries(Object.groupBy(scores, row => row.groupId))) {
    const group = d.groups.find(g => g.id === id);
    const heading = box('rSplit', h3(entries[0].group), group && box('groupScore', group.missing > 0 && small(group.missing + ' 分待核'),
      el('b', '', group.score), small(' / ' + group.weight + ' 分')));
    content.append(box('scoreGroup', heading, entries.map(row => scoreEntry(c, row, next, key === 'why' + row.index))));
  }
  return content;
}

function pricing(c, d) {
  return block('目标价与竞品中位价', sources(c), list(d.priceSummary),
    para(d.priceNote || '竞品按独立父体计，逐款过价线后取中位价。近 30 天和当日价格只作风险提示。'),
    d.parentRanges?.length > 0 && fold('同父体标价区间', list(d.parentRanges)),
    d.priceNote && h3('逐款取价与购买依据'), list(d.prices) || para('尚缺可靠计价依据。'),
    link(c, 'money', '核对同一套商品在各售价下的费用和贡献'));
}
function market(c, d, key) {
  const keywordTable = d.keywords.length && table(['购买搜索词', '数据月份', '月搜索量', '卖家精灵', 'SIF'],
    d.keywords.map(k => [box('rLine', k.query, X.copy('搜索词', k.query, true)), k.month,
      k.volume?.toLocaleString('en-US'), currency(k.sprite), currency(k.sif)]));
  const peers = d.newcomers.length && table(['新品 ASIN', '上架日期', '上架天数', '评分人数', '销量', '对照销量', 'SIF 自然流量占比'],
    d.newcomers.map(m => [m.asin, m.availableDate, m.days ?? '待核', m.ratings, m.sales, m.reference_units, percent(m.natural_share)]));
  return box('', focus(pricing(c, d), key === 'price'),
    focus(block('小类近 30 天畅销样本', para(c.demand === '—' ? '销量待核。'
      : '小类样本' + `合计销量约 ${c.demand} 件。单个新品能卖多少仍需独立验证。`),
      fact('样本与估算', d.demandBasis), link(c, 'why4', '查看样本与销量评分')), key === 'sales'),
    block('买家怎么搜', lookup(c), keywordTable || para('未提供逐词竞价明细。'),
      small('采用竞价 ' + c.bid + '。竞价单位为美元，缺报价不按零成本处理。'), link(c, 'why3', '查看建议竞价如何汇总'),
      fact('品牌词流量', d.traffic), d.traffic && link(c, 'why6', '查看购买意图判断')),
    focus(block('竞争集中在哪', d.competition.map(([label, result, id]) =>
      note(c, 'why' + id, label, result, 'compared'))), key === 'competition'),
    block('普通新品能否站稳', para(d.newcomerNote), peers || para('本卡未提供可直接列出的新品样本。'), link(c, 'why12', '核对新品样本与评分依据')));
}
function money(c, d, key) {
  const scenes = d.scenes;
  if (!scenes.length) return block('单套成本', para('缺少可展示的费用明细，请查看原始测算。'));
  const rows = d.costRows.map(({ id, label, bases, values }) => {
    const name = bases?.length ? fold(label, bases.map(para)) : el('span', '', label);
    return [focus(name, id && (id === 'procurement' ? 'purchase' : id) === key), ...values];
  });
  const labels = scenes.map((s, i) => s.label || (s.asin || '情景') + (scenes.length > 1 ? ' · ' + (i + 1) : ''));
  return box('', c.why && note(c, 'price', '定价提醒', c.why),
    block('每卖出一套', para('退款后净收入减去单套净成本，得到广告前贡献。贡献除以净收入得到毛利率。各项单独取整，点击费用名查看原始口径。'),
      table(['每套 · 美元', ...labels], rows, 'costTable')),
    focus(block('采购预算', fact('30% 毛利线', c.cap !== '—' ? `保留 30% 广告前毛利时，每套裸货上限为 ${c.cap}。当前裸货 ${c.cost}，距上限 ${c.gap}。` : '原卡未提供可核实的采购上限。'),
      d.quoteTarget !== '—' && d.quoteTarget !== c.cap && fact('按分询价', '原报告封顶金额四舍五入展示。询价目标向下取到分，为 ' + d.quoteTarget + ' / 套。'),
      d.checkout && fact(d.checkout.label, [d.checkout.money, d.checkout.quantities, d.checkout.completion].filter(Boolean)),
      link(c, 'sample', '看报价与结算截图')), key === 'cap'),
    block('包装、物流与测算前提', list([...new Set(scenes.flatMap(s => s.notes))])));
}

function sample(c, d, key) {
  const order = d.checkout;
  const { alerts, pending, recorded } = d.operations;
  const questions = d.questions;
  return box('', alerts.length > 0 && block('下单前预警', list(alerts)),
    focus(block('核对商品与结算截图', picturePair(c, d, false), fact('目标规格', c.title),
      c.variant !== c.title && fact('参照变体', c.variant),
    order ? [
      fact('核心配置', d.core), fact('实物依据', order.coreEvidence),
      fact(order.label, [order.difference, order.basis].filter(Boolean)),
      fact('不利情形', order.adverse),
      fact('起订与套数', order.quantities), fact('生效规格', order.sku),
      fact(order.settlementLabel, order.settlement), fact('补件估算', order.completion),
      fact('齐套对照', order.alternative), fact('首批备货', order.money),
    ] : fact('报价口径', `1688 裸货价 ${c.cost} / 套，${c.order ? '按 ' + c.order + ' 套报价' : '报价数量待核'}，未计国内运费。`),
    link(c, 'cap', '核对采购预算与单套收支')), ['quote', 'pictures'].includes(key)),
    (pending.length > 0 || recorded.length > 0) && block('下单前核查',
      pending.length > 0 && fact('待核事项', pending),
      recorded.length > 0 && fold('已核对与已披露的事项', list(recorded))),
    block('拿样时重点确认', list(d.samples) || para('未列出单独的拿样事项。请核对下方清单。'),
      c.pending.map(row => link(c, 'why' + row.index, row.label + ' · ' + row.w + ' 分待核'))),
    focus(block('发给工厂前', questions.length ? box('rSplit', small('仅复制文字，由你确认后自行发送。'),
      X.copy('问厂清单', questions.join('\n\n'))) : para('原卡缺少可核对的问厂清单。'), questions.map(para)), key === 'questions'));
}
function patentInfo(p, expanded) {
  const entry = fold(p.id + '　' + p.label, small(p.legalStatus || '法律状态待核'), fact('附图保护特征', p.features),
    fact('相似在哪里', p.similarities), fact('具体差异', p.differences), fact('还缺什么', p.gaps), fact('核实建议', p.action),
    para(p.limitation), p.url && external('查看专利原文与附图', p.url));
  entry.open = expanded;
  return entry;
}
function risks(c, d, key) {
  const r = d.rights;
  const urgent = r.patents.filter(p => p.needsCheck);
  const feedback = d.returns;
  const checks = [...new Set([r.action, ...r.checks].filter(Boolean))];
  return box('', focus(block('专利与侵权风险',
    box('rightsRead ' + r.tone, h3(r.status), para(r.summary)),
    (r.flags ?? []).map(f => box('rightsEvidence', box('rLine', f.url ? external(f.identifier, f.url) : h3(f.identifier),
      small([f.checked_on, f.locator].filter(Boolean).join(' · '))), fact('对应特征', f.feature), fact('疑似风险', f.risk), fact('待核问题', f.question))),
    fact('原报告判断', r.detail),
    fact('技术专利待办', r.utility), fact('商标与标识', r.trademark),
    fact('下一步', checks), para(r.limitation), outLinks(r.links) || null,
    link(c, 'why20', '核对权利风险评分')), key === 'patent'),
    r.patents.length > 0 && block('逐份比对外观附图', para('以下结论仅限本次比对的专利附图。局部相似需要进一步核查，外观不同也不能排除其他权利风险。'),
      [...urgent, ...r.patents.filter(p => !urgent.includes(p))].map(p => patentInfo(p, urgent.includes(p)))),
    block('产品准入与材料', link(c, 'why21', '查看适用条件和合规依据'), list(d.reviewNotes), list(d.gaps)),
    focus(block('核验与反证', el('strong', '', c.review), para(d.conclusion),
      d.issues.map(({ label, items }) => fold(label, items.map(para))),
      external('查看原卡复核记录与冲突项', c.origin)), key === 'review'),
    block('投诉与退货线索', para(feedback?.summary || '原报告缺少可核对的退货原因分析。'),
      feedback?.causes.map(row => fold(row.summary, fact('反证与限制', row.counter), fact('向工厂核实', row.action),
        row.quotes.map(q => box('rQuote', small([q.verified ? '已核规格' : '规格待核', q.sku, q.stars && q.stars + ' 星'].filter(Boolean).join(' · ')), para(q.excerpt))))),
      fact('缺口', feedback?.missing), para(feedback?.note), link(c, 'questions', '查看问厂清单')));
}
function evidence(c, d, key) {
  const refs = d.evidence;
  const count = refs.filter(r => r.cited.length).length;
  const filters = [['proof', '全部 ' + refs.length], ['cited', '评分引用 ' + count], ['other', '其他 ' + (refs.length - count)]];
  const links = filters.map(([k, title]) => jump(title, target(c, k), k === key || (k === 'proof' && !['other', 'cited'].includes(key)) ? 'on' : ''));
  const rows = refs.filter(r => key === 'other' ? !r.cited.length : key === 'cited' ? r.cited.length : true);
  return box('', box('rFilters', links), !rows.length && para('本组没有证据记录。'),
    rows.map(r => {
      const cited = r.cited.map(n => d.scores[n - 1]);
      const title = [...new Set(cited.map(row => row.label))].join('、');
      const node = fold(`证据 ${r.n}　${title || '补充记录'}　${r.date || '时间待核'}`,
        fact('来源', r.source || r.id), r.sha && fact('回执 SHA-256', r.sha),
        fact('原文摘录', r.excerpt), r.url && external('查看公开原件', r.url),
        box('rLine', cited.map(row => link(c, 'why' + row.index, row.label))), external('回到原卡', c.origin));
      node.open = key === 'e' + r.n;
      return focus(node, node.open);
    }));
}

export function renderDetail(c, d, chapter, key, rows) {
  if (chapter === 'summary') return overview(c, d, rows);
  const next = rows[rows.indexOf(c) + 1];
  const headings = {
    score: [`当前 ${c.scored} 分`, `满分 ${c.full ?? '—'} 分。已覆盖 ${c.covered} 分的指标${c.missing ? `，另有 ${c.missing} 分待核，暂未计入。` : '。'}${c.scored.includes('–') ? '区间来自已评分项的输入范围。' : ''}`],
    market: ['市场与竞争', '从可比商品的定价、需求和广告成本，判断新品可参考的空间。'],
    money: ['单套收支', '按原报告的销售规格逐套测算。广告后是情景值，实际投放结果未知。'],
    sample: ['采购与拿样', '先核对图片中的规格、数量和包装，再确认打样要求。'],
    risk: ['风险与复核', '权利初筛、准入检查与复核意见分开列示。原报告的判断只适用于当时的规格与证据。'],
    proof: ['证据目录', '从评分项可以查看引用，打开一条证据也能回到引用它的评分项。'],
  };
  const render = { score: scoring, market, money, sample, risk: risks, proof: evidence };
  const [headline, description] = headings[chapter];
  const group = {
    score: ['pre', 'scored'], market: ['price', 'demand', 'share', 'bid'], money: ['pre', 'post', 'take', 'earn'],
    sample: ['cost', 'order', 'cap', 'gap'], risk: ['rights', 'review'], proof: ['scored', 'review'],
  }[chapter];
  const rail = element('aside', 'rRail', h3('本款速览'), box('railStats', group.map(k => stat(c, k))),
    chapter !== 'risk' && note(c, 'risk', '专利与商标 · ' + c.rights.status, c.rights.summary, c.rights.tone),
    c.why && chapter !== 'market' && note(c, 'price', c.basis, c.why),
    c.pending.length > 0 && box('railPending', link(c, 'missing', '待核评分 · ' + c.pending.length),
      c.pending.map(r => link(c, 'why' + r.index, r.label, 'pendingLink'))),
    external('回到原始商品卡', c.origin));
  const index = Object.keys(chapters).indexOf(chapter);
  const nextChapter = Object.keys(chapters)[index + 1] ?? 'summary';
  return box('rColumns', box('rArticle', box('articleHead', el('h1', '', headline), para(description)),
    render[chapter](c, d, key, next), box('chapterEnd', link(c, nextChapter, chapters[nextChapter], 'rPrimary'),
      next && link(next, chapter, '下一款 · ' + chapters[chapter]))), rail);
}
