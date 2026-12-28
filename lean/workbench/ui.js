import { J, X, known } from './common.js';

const { el, icon, btn, jump } = J;
export const target = (c, section = 'summary') => `#p${c.n}-${section}`;
export const chapters = { summary: '商品概览', score: '评分明细', market: '市场与竞争', money: '单套收支', sample: '采购与拿样', risk: '风险与复核', proof: '证据' };
export const metrics = {
  pre: ['广告前毛利率', 'before'], post: ['广告后毛利率', 'after'], take: ['广告前贡献', 'take'], earn: ['广告后贡献', 'earn'],
  price: ['美亚参考售价', 'price'], cost: ['1688 裸货价', 'quote'], cap: ['30% 裸货上限', 'cap'], gap: ['距上限', 'cap'],
  scored: ['得分', 'score'], demand: ['样本销量', 'sales'], bid: ['建议竞价', 'why3'], share: ['前 10 卖家占比', 'competition'],
  order: ['报价数量', 'quote'], review: ['复核状态', 'review'], pending: ['待核项', 'missing'], rights: ['专利与侵权', 'risk'],
};
export function value(c, key) {
  if (key === 'pending') return c.pending.length + ' 项';
  if (key === 'order') return c.order ? c.order + ' 套' : '—';
  if (key === 'rights') return c.rights.status;
  return c[key] ?? '—';
}
export function comparisonFields(cards, keys) {
  const titles = { take: '广告前每套贡献', earn: '扣广告后每套贡献', bid: '搜索词建议竞价' };
  const sampleSales = c => {
    if (!known(c.demand)) return '—';
    const basis = '小类 ';
    const days = known(c.days) ? ' / ' + c.days + ' 天' : ' · 周期待核';
    return basis + c.demand + ' 件' + days;
  };
  const fields = [];
  for (const key of keys) {
    const [name, section] = metrics[key];
    const read = key === 'demand' ? sampleSales : c => value(c, key);
    fields.push({ key, name: titles[key] || name, section, read });
    if (key !== 'cost') continue;
    for (const [id, label] of [['orderAlert', '下单前核查'], ['checkoutMoney', '首批预计']]) {
      if (cards.some(c => c[id])) fields.push({ key: id, name: label, section: 'sample', read: c => c[id] });
    }
  }
  return fields;
}
// Retain common risks and incomplete values in both kinds of comparison.
export function comparisonTable(cards, { diff, corner, header }) {
  const heads = [corner, ...cards.map(header)];
  for (const th of heads) th.scope = 'col';
  const body = el('tbody');
  const table = element('table', 'rMatrix',
    element('thead', '', element('tr', '', heads)), body);
  let skipped = 0;
  function row(name, read, section, cls = '', keep = false) {
    const values = cards.map(c => typeof read === 'function' ? read(c) : c[read]);
    const critical = ['before', 'after', 'risk', 'review', 'sample', 'missing'].includes(section);
    if (diff && !keep && !critical && new Set(values).size === 1 && known(values[0]) && !/待核|未知|未列|未确认/.test(values[0])) {
      skipped++;
      return;
    }
    const heading = el('th', '', name);
    heading.scope = 'row';
    const cells = cards.map((c, i) => {
      const part = typeof section === 'function' ? section(c) : section;
      return element('td', '', jump(values[i] ?? '—', target(c, part), ''));
    });
    body.append(element('tr', cls, heading, cells));
  }
  return { table, row, get skipped() { return skipped; } };
}
export function element(tag, cls, ...children) {
  const node = el(tag, cls);
  node.append(...children.flat().filter(x => x !== null && x !== undefined && x !== false && x !== ''));
  return node;
}
export const box = (cls, ...items) => element('div', cls, ...items);
export function link(c, part, label, cls = 'rLink') {
  const a = jump('', target(c, part), cls);
  a.append(label, icon('next', 14));
  return a;
}
export function external(label, url, cls = 'rLink') {
  const a = jump(label, url, cls);
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.append(el('span', 'out', '↗'));
  return a;
}
export function select(label, options, current, change, className = 'rSelect') {
  const input = el('select', className);
  input.setAttribute('aria-label', label);
  for (const [key, name] of options) input.add(new Option(name, key));
  input.value = String(current);
  input.onchange = () => change(input.value);
  return input;
}
function zoom(images, start) {
  const dialog = el('dialog', 'rZoom');
  const bar = box('zoomBar');
  const body = box('zoomImage');
  dialog.setAttribute('aria-label', '放大查看商品与采购图片');
  let current = start;
  function show(index) {
    current = (index + images.length) % images.length;
    const { src, label } = images[current];
    const img = el('img');
    img.src = src;
    img.alt = label;
    const toggle = btn('rQuiet', '原图大小', () => {
      toggle.textContent = body.classList.toggle('actual') ? '适应窗口' : '原图大小';
    });
    const close = btn('rQuiet', '关闭', () => dialog.close());
    const tabs = box('zoomTabs');
    if (images.length > 1) tabs.append(btn('rQuiet', '上一张', () => show(current - 1)),
      `${current + 1} / ${images.length}`, btn('rQuiet', '下一张', () => show(current + 1)));
    bar.replaceChildren(el('strong', '', label), tabs, toggle, close);
    img.onclick = () => toggle.click();
    body.classList.remove('actual');
    body.replaceChildren(img);
  }
  dialog.onkeydown = e => {
    if (e.key === 'ArrowRight') show(current + 1);
    if (e.key === 'ArrowLeft') show(current - 1);
  };
  dialog.onclick = e => { if (e.target === dialog) dialog.close(); };
  dialog.onclose = () => dialog.remove();
  dialog.append(bar, body);
  document.body.append(dialog);
  show(start);
  dialog.showModal();
}
export function picture(figures, i, cls = 'rFigure') {
  const fig = figures[i];
  if (!fig) return el('p', 'rAbsent', '尚缺对应图片');
  const b = btn(cls, '', () => zoom(figures, i));
  b.title = '放大查看 · ' + fig.label;
  const img = el('img');
  img.decoding = 'async';
  img.src = fig.src;
  img.alt = fig.label;
  b.append(img);
  return b;
}
export function lookup(c) {
  const query = box('rQuery');
  if (!c.en) return el('small', 'rMuted', '原卡未列出主搜索词');
  const search = term => external('去 Amazon 搜索', 'https://www.amazon.com/s?k=' + encodeURIComponent(term));
  query.append(icon('search', 16), el('b', '', c.en), X.copy('搜索词', c.en, true), search(c.en));
  if (c.terms.length > 1) {
    const rest = element('details', 'rTerms', el('summary', '', '更多词 ' + (c.terms.length - 1)),
      c.terms.slice(1).map(term => box('rLine', term, X.copy('搜索词', term, true), search(term))));
    query.append(rest);
  }
  return query;
}
export function stat(c, key, label = metrics[key][0], sub = '') {
  const a = jump('', target(c, metrics[key][1]), 'rStat');
  a.append(element('span', '', label, icon('next', 13)), el('b', '', value(c, key)));
  if (sub) a.append(el('small', '', sub));
  return a;
}
export function note(c, part, title, reason, tone = '') {
  const a = jump('', target(c, part), 'rCall ' + tone);
  a.append(box('', el('strong', '', title), reason && el('p', '', reason)), icon('next', 16));
  return a;
}
function step(href, label, direction) {
  const b = href ? jump('', href, 'rStep') : el('button', 'rStep');
  b.title = label;
  b.setAttribute('aria-label', label);
  b.append(icon(direction));
  if (!href) b.disabled = true;
  return b;
}
export function pickGroup(rows, current, url, scope = '') {
  const i = rows.indexOf(current);
  return box('rPaging', step(i > 0 && url(rows[i - 1]), '上一款', 'back'),
    el('small', '', `${scope}${i + 1} / ${rows.length}`), step(i < rows.length - 1 && url(rows[i + 1]), '下一款', 'next'));
}
