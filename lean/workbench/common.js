// Read-only subset of the workbench. Comparisons live only in the current document.
const paths = {
  check: 'm4 12 5 5L20 6',
  down: 'm6 9 6 6 6-6',
  next: 'm9 5 7 7-7 7',
  back: 'm15 5-7 7 7 7',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0ZM15.5 15.5l5 5',
};
const el = (tag, cl = '', text = '') => {
  const e = document.createElement(tag);
  e.className = cl;
  e.textContent = text;
  return e;
};
function icon(k, size = 17) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [name, v] of Object.entries({
    class: 'ic',
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    stroke: 'currentColor',
    'stroke-width': 1.7,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    fill: 'none',
    'aria-hidden': 'true',
  }))
    s.setAttribute(name, v);
  const p = document.createElementNS(s.namespaceURI, 'path');
  p.setAttribute('d', paths[k]);
  s.append(p);
  return s;
}
const btn = (cl, word, run) => {
  const e = el('button', cl, word);
  e.type = 'button';
  e.onclick = run;
  return e;
};
const jump = (word, dest, cl) => {
  const a = el('a', cl, word);
  a.href = dest;
  return a;
};
export const J = {el, icon, btn, jump};
const notice = el('div', 'actionNotice');
notice.hidden = true;
notice.setAttribute('role', 'status');
document.body.append(notice);
let timer;
export function tell(message, undo) {
  clearTimeout(timer);
  const close = () => {
    notice.hidden = true;
    notice.replaceChildren();
  };
  notice.replaceChildren(el('span', '', message));
  if (undo)
    notice.append(
      btn('noticeUndo', '撤销', () => {
        close();
        undo();
      }),
    );
  notice.hidden = false;
  timer = setTimeout(close, undo ? 9200 : 2400);
  notice.onpointerenter = notice.onfocusin = () => clearTimeout(timer);
  notice.onpointerleave = notice.onfocusout = () => {
    clearTimeout(timer);
    timer = setTimeout(close, undo ? 6000 : 1700);
  };
}
// The destination depends on the last read item and the current filters.
// Keep an early click instead of sending it to a temporary home link.
const itemLink = document.querySelector('.bookItem');
const gridLink = document.querySelector('.bookGrid');
let requested;
document.querySelector('header').addEventListener('click', (event) => {
  const link = event.target.closest('a');
  if (link) requested = link.matches('.bookItem:not([href]), .bookGrid:not([href])') &&
    !link.hasAttribute('aria-disabled') ? link : null;
});
function readerLinks(item, grid, count) {
  itemLink.href = item;
  gridLink.href = grid;
  gridLink.querySelector('em').textContent = count;
  if (requested) {
    const link = requested;
    requested = null;
    queueMicrotask(() => link.click());
  }
}
function copy(name, value, small = false) {
  const button = btn('takeText' + (small ? ' smallCopy' : ''), '', async () => {
    const text = typeof value === 'function' ? value() : value;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      tell(name + '已复制');
    } catch {
      const modal = el('dialog', 'copyFallback'),
        field = el('textarea');
      field.value = text;
      field.readOnly = true;
      modal.append(
        el('h3', '', '选中后手动复制' + name),
        field,
        btn('readMore', '完成', () => modal.close()),
      );
      document.body.append(modal);
      modal.onclose = () => modal.remove();
      modal.showModal();
      field.select();
    }
  });
  button.title = '复制' + name;
  button.setAttribute('aria-label', button.title);
  const glyph = icon('check', 16);
  glyph.querySelector('path').setAttribute('d', 'M8 8h12v13H8zM15 5V3H3v13h2');
  button.append(glyph);
  if (!small) button.append(button.title);
  return button;
}
export const X = {copy, tell, readerLinks};
// Dialogs and undo callbacks live outside the reader. They also belong to the
// old version and must not put its images or controls back after a refresh.
export function resetReader(available) {
  if (!available) requested = null;
  clearTimeout(timer);
  notice.hidden = true;
  notice.replaceChildren();
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  for (const link of [itemLink, gridLink]) {
    link.removeAttribute('href');
    link.removeAttribute('aria-current');
    if (available) link.removeAttribute('aria-disabled');
    else link.setAttribute('aria-disabled', 'true');
  }
  gridLink.firstChild.nodeValue = '整批对比';
  gridLink.querySelector('em').textContent = '';
  document.title = '美国站 · 选品图鉴';
  document.querySelector('.edition').replaceChildren();
}

export async function readJSON(path, signal) {
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetch(path, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    cache: 'no-store',
  });
  if (!response.ok) throw Error('report');
  return response.json();
}

export async function loadCatalog() {
  const status = document.querySelector('.catalogStatus');
  let catalog;
  try {
    catalog = await readJSON('/api/library');
  } catch {
    status.hidden = false;
    status.replaceChildren(
      el('p', '', '暂时无法读取本机报告。请检查连接后重试。'),
      btn('journalRetry', '重新读取', () => location.reload()),
    );
    return { books: [], cards: [], unavailable: true };
  }
  const { batches, previews, issues } = catalog;
  status.replaceChildren(...issues.map((message) => el('p', '', message)));
  status.hidden = !issues.length;
  const counts = new Map(),
    ordinal = new Map();
  for (const { date } of [...batches, ...previews]) counts.set(date, (counts.get(date) || 0) + 1);
  const books = [...batches, ...previews]
    .toSorted((a, b) => b.date.localeCompare(a.date))
    .map((batch) => {
      const { id, date } = batch;
      const number = (ordinal.get(date) || 0) + 1;
      ordinal.set(date, number);
      const suffix = counts.get(date) > 1 ? ' · ' + number + '/' + counts.get(date) : '';
      const displayDate = date + suffix;
      const cards = batch.cards.map((card) => ({ ...card, batch: id, date, displayDate }));
      return { ...batch, displayDate, suffix, cards };
    });
  const cards = books.flatMap((book) => book.cards);
  return { books, cards, previews: catalog.previews, live: catalog.live };
}

// Displayed ranges are ordered by the first endpoint, never treating missing
// values as zero. The underlying report order remains untouched.
export function metricSort(key, direction = ['cost', 'price'].includes(key) ? 1 : -1) {
  const number = (c) => {
    if (key === 'pending') return c.pending.length;
    return parseFloat(
      String(c[key]).normalize('NFKC').replace(/^[¥$]/, '').replaceAll(',', '').replace(/^−/, '-'),
    );
  };
  return (left, right) => {
    const a = number(left),
      b = number(right);
    if (!Number.isFinite(a)) return Number.isFinite(b) ? 1 : 0;
    if (!Number.isFinite(b)) return -1;
    return (a - b) * direction;
  };
}
export const known = (value) => value != null && value !== '' && value !== '—' && value !== '未列';
const missingImage = (c) => !c.img || c.img === '/assets/empty.svg';
export function photo(c) {
  const img = el('img', 'watchPhoto');
  const source = c.ref ? '定价参照图' : '美亚主图';
  img.alt = c.title + ' · ' + (missingImage(c) ? '缺图' : source);
  img.decoding = 'async';
  img.src = c.img || '/assets/empty.svg';
  img.loading = 'lazy';
  return img;
}
