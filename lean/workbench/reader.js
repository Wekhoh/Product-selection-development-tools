import { J, X, photo, readJSON, resetReader } from './common.js';
import { element, box, select, link, target, chapters, external, pickGroup } from './ui.js';
import { filtered, board, pair } from './board.js';
import { renderDetail } from './detail.js';

const { el, btn, jump } = J;
const routes = {
  score: ['zero', 'missing'], market: ['price', 'sales', 'competition'], money: ['before', 'take', 'after', 'earn', 'cap', 'net', 'purchase', 'totalcost'],
  sample: ['quote', 'questions', 'pictures'], risk: ['review', 'patent'], proof: ['other', 'cited'],
};
function chapterFor(key) {
  if (/^why\d+$/.test(key)) return 'score';
  if (/^e\d+$/.test(key)) return 'proof';
  const name = key.replace(/^open-/, '');
  if (Object.hasOwn(chapters, name)) return name;
  return Object.keys(routes).find(group => routes[group].includes(key)) ?? 'summary';
}
function controls(ctx, c, key, chapter, queue) {
  const { cards, state: s, choose } = ctx;
  const selected = s.selected.includes(c.uid);
  const pick = btn(selected ? 'rSecondary' : 'rPrimary', selected ? '已加入本批' : '＋ 本批对比', () => choose(c));
  pick.setAttribute('aria-pressed', String(selected));
  const chooser = select('跳到本批其他商品', cards.map(row => [row.n, row.n + '. ' + row.title]), c.n, n => {
    chooser.value = String(c.n);
    ctx.go(target(cards[n - 1], key));
  });
  chooser.title = c.title;
  const title = box('currentName', chooser, el('small', c.rights.flagged ? 'riskText' : c.tags ? 'gradeText' : '', c.tags || c.en || c.variant));
  const prevNext = pickGroup(queue, c, row => target(row, key), queue.length < cards.length ? '所选 ' : '');
  const quick = box('readQuick', link(c, 'money', '广告前 ' + c.pre), link(c, 'score', '得分 ' + c.scored));
  const menu = box('rActions', pick);
  const bar = box('rWrap currentBar', photo(c), title, prevNext, quick, menu);
  const tabs = element('nav', 'rWrap rTabs');
  tabs.setAttribute('aria-label', '商品详情章节');
  for (const [id, title] of Object.entries(chapters)) {
    const tab = jump(title, target(c, id), '');
    if (id === chapter) tab.setAttribute('aria-current', 'page');
    tabs.append(tab);
  }
  return [box('currentStrip', bar), tabs];
}

function navigation(c, isDetail, s, pairView, count) {
  const item = document.querySelector('.bookItem');
  const grid = document.querySelector('.bookGrid');
  grid.firstChild.nodeValue = isDetail && s.paired ? '返回并排' : '整批对比';
  X.readerLinks(s.last?.startsWith('#p' + c.n + '-') ? s.last : target(c),
    (isDetail && s.paired ? '#pair' : '#focus') + c.n, s.paired ? s.selected.length : count);
  (isDetail ? grid : item).removeAttribute('aria-current');
  (isDetail ? item : grid).setAttribute('aria-current', 'page');
  document.title = (isDetail ? c.title : pairView ? '并排对比' : '整批对比') + ' · 选品图鉴';
}

export async function readDetail(url, previous, signal, id) {
  const n = /^#p([1-9]\d*)(?:-|$)/.exec(url.hash)?.[1];
  if (!n) return;
  const batch = id ?? url.pathname.split('/').at(-1);
  if (previous?.batch === batch && previous.n === n) return previous;
  try {
    return { batch, n, data: await readJSON('/api/card/' + batch + '/' + n, signal) };
  } catch { return null; }
}

export function mountReader({ books }, view) {
  const root = document.getElementById('reader');
  const batch = books.find(book => book.href === location.pathname) ?? (location.pathname === '/' ? books[0] : null);
  const leads = !!batch?.leads?.length && element('details', 'rWrap rFold',
    element('summary', '', '待核线索 · 不计入交付', J.icon('down')),
    element('ul', 'rList', batch.leads.map(line => el('li', '', line))));
  resetReader(batch?.cards.length);
  root.replaceChildren();
  if (!batch?.cards.length) {
    root.replaceChildren(box('rWrap rEmpty', el('h1', '', batch ? '本批暂无入选商品' : '此版报告暂不可用'),
      batch && el('p', '', batch.stage + ' · ' + batch.countText),
      leads,
      batch ? external('原始报告',batch.report,'rPrimary') : jump('查看当前报告', '/', 'rPrimary')));
    return;
  }
  document.querySelector('.edition').replaceChildren(batch.displayDate, external('原始报告', batch.report, ''));
  const cards = batch.cards;
  const s = { selected: [], view: 0, filter: '', sort: '', direction: -1 };
  let current, last, reading, list = [];
  const redraw = () => render(false);
  const choose = c => {
    const old = s.selected;
    const remove = old.includes(c.uid);
    s.selected = remove ? old.filter(id => id !== c.uid) : [...old, c.uid];
    const after = s.selected.join();
    if (remove) X.tell('已移出本批对比', () => {
      if (s.selected.join() !== after) return X.tell('保留新的选择');
      s.selected = old;
      redraw();
    });
    if (reading) {
      s.paired = s.paired && s.selected.length > 1 && s.selected.includes(current.uid);
      repaintControls();
    } else redraw();
  };
  const ctx = { cards, countText:batch.countText, state: s, redraw, choose, go: view.go };
  const queue = () => {
    const selected = cards.filter(row => s.selected.includes(row.uid));
    if (s.paired && selected.includes(current)) return [selected.find(row => row.uid === s.base), ...selected.filter(row => row.uid !== s.base)].filter(Boolean);
    return list.includes(current) ? list : cards;
  };
  function repaintControls() {
    const [bar] = controls(ctx, current, last.key, last.chapter, queue());
    document.querySelector('.currentStrip')?.replaceWith(bar);
    navigation(current, true, s, false, cards.length);
  }
  function render(routed = true) {
    const hash = location.hash || '#focus1';
    const route = /^#(focus|pair|p)(\d+)(?:-([a-z0-9-]+))?$/.exec(hash);
    let c = cards[Number(route?.[2]) - 1] ?? cards[0];
    const key = route?.[3] || 'summary';
    const chapter = chapterFor(key);
    const isDetail = route?.[1] === 'p';
    const pairView = route?.[1] === 'pair' && s.selected.length > 1;
    const latest = view.detail?.data;
    // The header's detail link follows the same visible row as the preview.
    if (!isDetail || !reading) list = filtered(cards, s);
    if (!isDetail && !pairView && list.length && !list.includes(c)) c = list[0];
    const before = current;
    const wasReading = reading;
    if (isDetail && !reading && current) {
      s.top = scrollY;
      const area = root.querySelector('.rScroll');
      s.scroll = [area?.scrollLeft ?? 0, area?.scrollTop ?? 0];
    }
    current = c;
    reading = isDetail;
    if (!isDetail) s.paired = pairView;
    if (s.selected.length < 2) s.paired = false;
    if (isDetail) s.last = hash;
    last = { key, chapter };
    navigation(c, isDetail, s, pairView, cards.length);
    if (!isDetail) {
      root.replaceChildren(pairView ? pair(ctx, c) : board(ctx, c, list));
      if (!pairView && leads) root.append(leads);
      if (routed && wasReading) {
        window.scrollTo(0, s.top ?? 0);
        if (s.scroll) root.querySelector('.rScroll')?.scrollTo(...s.scroll);
      }
      if (routed && !wasReading && before && innerWidth <= 1010 && s.preview) {
        document.querySelector('.rPeek')?.scrollIntoView({ block: 'nearest' });
      }
      return;
    }
    const part = el('article', 'panel rWrap');
    part.setAttribute('aria-label', chapters[chapter]);
    const group = queue();
    try {
      if (latest?.uid !== c.uid) throw Error('report');
      part.append(renderDetail(c, latest, chapter, key, group));
    } catch {
      view.detail = null;
      part.append(box('rEmpty', el('p', '', '这款商品暂时无法打开。请刷新批次，或回到原卡核对。'),
        btn('rPrimary', '重新读取', () => location.reload()), external('查看原卡', c.origin)));
    }
    root.replaceChildren(...controls(ctx, c, key, chapter, group), part);
    const tab = root.querySelector('.rTabs [aria-current]');
    tab.parentElement.scrollLeft = tab.offsetLeft - tab.parentElement.offsetWidth / 2;
    const spot = part.querySelector('[data-location]');
    if (spot) spot.scrollIntoView({ block: 'start' });
    else if (routed) window.scrollTo(0, 0);
  }
  return render;
}
