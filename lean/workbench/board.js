import { J, X, known, metricSort, photo } from './common.js';
import { element, box, link, metrics, target, value, note, stat, select, pickGroup, picture, lookup } from './ui.js';

const { el, jump, btn } = J;
const views = [
  ['选品概览', 'pre', 'earn', 'demand', 'scored', 'alert'],
  ['利润与成本', 'pre', 'post', 'price', 'cost', 'earn'],
  ['市场与竞争', 'demand', 'share', 'bid', 'price', 'scored'],
  ['采购与拿样', 'cost', 'order', 'cap', 'pending', 'rights'],
];

export function filtered(cards, s) {
  const selected = cards.filter(c => !s.filter || c.rights.flagged);
  if (s.sort) selected.sort(metricSort(s.sort, s.direction));
  return selected;
}

function quickLook(c, rows, ctx) {
  const { state: s } = ctx;
  const selected = rows.filter(item => s.selected.includes(item.uid));
  const scoped = selected.length > 1 && selected.includes(c);
  const figures = [{ src: c.img, label: c.photoCaption }, c.factory];
  const image = picture(figures, 0, 'peekPhoto');
  image.append(el('small', '', c.photoCaption));
  const info = box('peekInfo', link(c, 'summary', c.title, 'peekTitle'),
    pickGroup(scoped ? selected : rows, c, row => '#focus' + row.n, scoped ? '已选 ' : ''));
  const actions = box('peekActions', picture(figures, 1, 'miniQuote'),
    link(c, 'summary', '商品详情', 'rPrimary'));
  const panel = element('aside', 'rPeek', info, lookup(c), image,
    box('rStats', stat(c, 'price', '美亚参考价'), stat(c, 'cost', c.estimateLabel ? '裸货 · ' + c.estimateLabel : '裸货价'), stat(c, 'scored', '当前得分')),
    c.why && note(c, 'price', c.basis, c.why), note(c, 'risk', '专利与商标 · ' + c.rights.status, c.rights.summary, c.rights.tone),
    box('peekTools', link(c, 'missing', `${c.pending.length} 项待核`)), actions);
  panel.setAttribute('aria-label', '商品预览');
  return panel;
}

function field(c, key) {
  if (key === 'alert') {
    return box('priority', c.priceCheck ? jump(c.priceCheck, target(c, 'price'), '') : jump(c.review, target(c, 'review'), ''),
      jump('权利 · ' + c.rights.status, target(c, 'risk'), c.rights.tone));
  }
  const a = jump(value(c, key), target(c, metrics[key][1]), 'rMetric ' + key);
  if (key === 'pre') a.append(el('small', '', '广告后 ' + c.post));
  if (key === 'cost' && c.estimateLabel) a.append(el('small', '', c.estimateLabel));
  if (key === 'scored') a.append(el('small', '', c.pending.length ? `${c.pending.length} 项待核` : '已全部评分'));
  if (key === 'rights') a.title = c.rights.summary;
  return a;
}

export function board(ctx, current, rows) {
  const { cards, state: s, redraw, choose } = ctx;
  const focus = rows.length ? current : null;
  const selected = cards.filter(c => s.selected.includes(c.uid));
  const checked = selected.length;
  const isSmall = matchMedia('(max-width: 1010px)').matches;
  const show = !!focus && (s.preview ?? !isSmall);
  const title = box('rRow', el('h1', '', '整批对比'), el('span', 'rMuted', cards[0].stage));
  const filters = [['', '全部商品'], ['risk', '权利红标']];
  const update = props => { Object.assign(s, props); redraw(); };
  title.append(select('筛选本批商品', filters, s.filter, filter => update({ filter })));
  const actions = box('rActions');
  if (checked) actions.append(btn('rQuiet', '清除选择', () => {
    const old = s.selected;
    update({ selected: [] });
    X.tell('已清除本批选择', () => s.selected.length ? X.tell('保留新的选择') : update({ selected: old }));
  }));
  if (focus) actions.append(btn('rSecondary', show ? '收起预览' : '展开预览', () => update({ preview: !show })));
  const compare = btn('rPrimary', '并排对比' + (checked ? '  ' + checked : ''), () => {
    if (checked < 2) return X.tell('请勾选至少两款商品，可以跨筛选条件选择。');
    ctx.go('#pair' + (selected.includes(focus) ? focus : selected[0]).n);
  });
  actions.append(compare);
  const modes = box('boardModes');
  views.forEach(([name], k) => {
    const b = btn('', name, () => update({ view: k, sort: '' }));
    b.setAttribute('aria-pressed', String(s.view === k));
    modes.append(b);
  });
  if (s.sort) modes.append(btn('rLink', '恢复原序', () => update({ sort: '' })));
  const columns = views[s.view].slice(1);
  const head = element('tr', '', el('th', '', '商品与规格'));
  for (const key of columns) {
    const label = key === 'alert' ? '优先核实' : key === 'scored' ? '得分 / ' + (cards[0].full ?? '—') : metrics[key][0];
    const field = el('th', key);
    if (['rights', 'alert'].includes(key)) field.textContent = label;
    else {
      const sorted = s.sort === key;
      const button = btn('', label + (sorted ? s.direction > 0 ? ' ↑' : ' ↓' : ' ↕'), () =>
        update({ sort: key, direction: sorted ? -s.direction : ['cost', 'price', 'bid', 'share', 'pending'].includes(key) ? 1 : -1 }));
      if (sorted) field.setAttribute('aria-sort', s.direction === 1 ? 'ascending' : 'descending');
      field.append(button);
    }
    head.append(field);
  }
  const body = el('tbody');
  const table = element('table', 'boardTable', element('thead', '', head), body);
  for (const c of rows) {
    const input = el('input');
    input.type = 'checkbox';
    input.checked = selected.includes(c);
    input.setAttribute('aria-label', '选择对比 ' + c.title);
    input.onchange = () => choose(c);
    const open = jump('', target(c), 'rowHeading');
    open.title = c.title;
    open.append(el('strong', '', c.title), el('small', '', c.en || c.title));
    if (c.tags) open.prepend(el('span', c.rights.flagged ? 'riskText' : 'gradeText', c.tags));
    const thumb = btn('thumb', '', () => {
      s.preview = true;
      if (location.hash === '#focus' + c.n) redraw();
      else ctx.go('#focus' + c.n);
    });
    thumb.title = '预览 ' + c.title;
    thumb.append(photo(c));
    const row = element('tr', [show && c === focus ? 'focused' : '', input.checked ? 'picked' : ''].join(' '),
      element('th', '', box('rowProduct', input, thumb, open)), columns.map(k => element('td', k, field(c, k))));
    row.onclick = e => { if (!e.target.closest('button, a, input, label')) thumb.click(); };
    body.append(row);
  }
  const content = rows.length ? box('rScroll', table) : box('rEmpty', el('p', '', '当前条件下没有商品。'), btn('rLink', '查看全部商品', () => update({ filter: '' })));
  const caption = el('p', 'rCaption', ctx.countText + '。点击表头排序，区间按下限排列。广告费按售价的 15% 估算，贡献按每套计算。' +
    '销量取小类近 30 天畅销样本合计。');
  const layout = box('boardLayout' + (show ? ' hasPeek' : ''), box('rGrid', modes, content, caption), show && quickLook(focus, rows, ctx));
  return box('rWrap boardPage', box('boardHeading', title, actions), layout);
}

function sampleSales(c) {
  if (!known(c.demand)) return '—';
  return '小类 ' + c.demand + ' 件' + (known(c.days) ? ' / ' + c.days + ' 天' : ' · 周期待核');
}

export function pair(ctx, initial) {
  const { cards, state: s, redraw, choose } = ctx;
  const selected = cards.filter(c => s.selected.includes(c.uid));
  const first = selected.find(c => c.uid === s.base) ?? (selected.includes(initial) ? initial : selected[0]);
  s.base = first.uid;
  const order = [first, ...selected.filter(c => c !== first)];
  const toggle = btn('rSecondary', s.diff ? '显示全部项目' : '只看差异', () => { s.diff = !s.diff; redraw(); });
  const heading = box('boardHeading', box('rRow', el('h1', '', '并排对比'), el('span', 'rMuted', `已选 ${order.length} 款`)),
    box('rActions', toggle, jump('返回整批对比', '#focus' + first.n, 'rPrimary')));
  const cell = c => {
    const anchor = c === first ? el('small', 'anchorName', '对比基准') :
      btn('rLink', '设为基准', () => { s.base = c.uid; redraw(); });
    const remove = btn('rQuiet', '移出', () => choose(c));
    return element('th', '', box('pairTop', anchor, remove),
      box('pairProduct', photo(c), link(c, 'summary', c.title)));
  };
  const heads = [el('th', '', '指标'), ...order.map(cell)];
  for (const th of heads) th.scope = 'col';
  const body = el('tbody');
  const table = element('table', 'rMatrix', element('thead', '', element('tr', '', heads)), body);
  let skipped = 0;
  function row(name, read, section, cls = '', keep = false) {
    const values = order.map(read);
    const critical = ['before', 'after', 'risk', 'review', 'sample', 'missing'].includes(section);
    if (s.diff && !keep && !critical && new Set(values).size === 1 && known(values[0]) && !/待核|未知|未列|未确认/.test(values[0])) {
      skipped++;
      return;
    }
    const label = el('th', '', name);
    label.scope = 'row';
    const cells = order.map((c, i) => element('td', '', jump(values[i] ?? '—', target(c, section), '')));
    body.append(element('tr', cls, label, cells));
  }
  const titles = { take: '广告前每套贡献', earn: '扣广告后每套贡献', bid: '搜索词建议竞价' };
  const keys = ['pre', 'post', 'take', 'earn', 'scored', 'rights', 'demand', 'share', 'bid', 'price', 'cost', 'order', 'cap', 'review'];
  for (const key of keys) {
    const [name, section] = metrics[key];
    const read = key === 'demand' ? sampleSales : c => value(c, key);
    const tone = ['pre', 'scored'].includes(key) ? 'important' : '';
    row(titles[key] || name, read, section, tone, key === 'scored' || key === 'order');
    if (key === 'rights') row('专利与商标依据', c => c.rights.summary, 'risk', 'explanation');
    if (key === 'scored') row('待核分值', c => c.missing == null ? '—' : c.missing + ' 分', 'missing', 'explanation');
    if (key === 'price') row('定价提醒', c => c.why, 'price', '', true);
    if (key === 'cost' && order.some(c => c.checkoutMoney)) row('首批预计', c => c.checkoutMoney, 'sample', 'explanation');
  }
  row('待核评分', c => c.pending.map(p => p.label).join('、') || '无', 'missing');
  return box('rWrap boardPage', heading,
    el('p', 'rCaption', `首列是对比基准。点击数值可查看对应依据。${s.diff ? '已收起 ' + skipped + ' 项相同内容，缺失数据与关键风险仍保留。' : ''}`),
    box('rScroll pairScroll', table));
}
