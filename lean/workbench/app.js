import { loadCatalog } from './common.js';
import { mountReader, readDetail } from './reader.js';

const root = document.getElementById('reader');
const view = { go(hash) { location.hash = hash; } };
let book, render, pending, timer, loading, finished;

async function visit() {
  pending?.abort();
  pending = null;
  if (render) {
    const request = new AbortController();
    pending = request;
    root.setAttribute('aria-busy', 'true');
    const detail = await readDetail(location, view.detail, request.signal, book.id);
    if (request.signal.aborted) return;
    pending = null;
    view.detail = detail;
    render();
  }
  root.removeAttribute('aria-busy');
}

// Rankings can change. Follow the same product or return to the overview,
// never the old row number in a different version.
function followProduct(next) {
  const route = /^#(p|focus|pair)(\d+)(.*)$/.exec(location.hash);
  const previous = route && book.cards[Number(route[2]) - 1];
  const card = previous?.asin && next?.cards.find(c => c.asin === previous.asin);
  const hash = !card ? '' : route[1] === 'p' ? '#p' + card.n + route[3] : '#focus' + card.n;
  history.replaceState(null, '', '/' + hash);
}

async function refresh() {
  window.clearTimeout(timer);
  if (loading || finished || document.hidden) return;
  loading = true;
  const catalog = await loadCatalog();
  loading = false;
  const next = catalog.books[0];
  finished = !catalog.unavailable && (!catalog.live || next?.registered);
  if (!finished && !document.hidden) timer = window.setTimeout(refresh, 15_000);
  if (book && next?.id === book.id) {
    if (render && !pending && view.detail === null) await visit();
    return;
  }
  if (book && (location.pathname === '/' || location.pathname === book.href)) followProduct(next);
  book = next;
  view.detail = null;
  render = mountReader(catalog, view);
  await visit();
}

window.addEventListener('hashchange', visit);
document.addEventListener('visibilitychange', refresh);
await refresh();
