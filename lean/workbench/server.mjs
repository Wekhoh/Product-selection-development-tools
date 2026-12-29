import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { R58_FONT_FACE_CSS } from '../../src/report-fonts.mjs';
import { sanitizeDiagnosticText } from '../../src/contracts.mjs';
import { sha256Hex, canonicalJson, nonemptyStr } from '../../src/utils/objects.mjs';
import { validIsoDate } from '../../src/utils/dates.mjs';
import { project, original, pendingLeads } from './view.mjs';

const chinaTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23',
});
const time = (ms) => Number.isSafeInteger(ms) ? chinaTime.format(ms) : '未知';
const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n + ' 张' : '未知';

// Only recorded first-pass states speak for a route. Older reports did
// not distinguish a dormant plan from an entry awaiting its first read.
function discovery(coverage) {
  const names = {
    '1:A': '站内商品', '2:shop': '店铺', '3:A': '低星商品', '3:B': '成交分散词', '3:C': '自发货',
    '4:0': '1688 入口一', '4:1': '1688 入口二', '5:0': 'Reddit', '5:1': 'Pinterest', '5:2': 'Etsy',
  };
  const status = {
    not_started: '未启动', missing_prerequisite: '缺前提未查', not_requested: '未查', absent: '无原件',
    requested: '待回执', held: '未决', failed: '失败', not_sent: '未发送', blocked: '受阻', unauthorized: '无权限',
    unavailable: '不可用', unusable: '原件不可用', empty: '空页', no_match: '未匹配', missing: '缺字段',
    ok: '有结果', observed: '有结果', reused: '已复用',
  };
  const keys = Object.keys(names).filter((key) => coverage?.[key]);
  if (!keys.length) return;
  if (keys.length === Object.keys(names).length && keys.every((key) => coverage[key] === 'not_started'))
    return '五路发现均未启动';
  const groups = Object.groupBy(keys, (key) => Object.hasOwn(status, coverage[key]) ? status[coverage[key]] : '待核');
  return '来源首查 · ' + Object.entries(groups)
    .map(([label, ids]) => label + ' ' + ids.map((id) => names[id]).join('、')).join('。');
}

// The old firstVerified/fifthVerified fields recorded registration, not review.
function milestones(report) {
  const t = report.timing ?? { firstVisible: report.firstVisible };
  const formal = report.registered && report.mode === 'selection';
  const ss = (report.spending ?? report.aborted?.spending)?.sellersprite;
  return [
    '北京时间 · 首张签审 ' + time(t.firstReviewed) + '，可见 ' + time(t.firstVisible),
    '第五张签审 ' + time(t.fifthReviewed) + '，可见 ' + time(t.fifthVisible),
    '120 分钟有效 ' + count(t.validAt120) + '（观察点 ' + time(t.observationAt) + '）',
    '授权截止 ' + time(report.deadline),
    formal && '正式登记 ' + time(report.checkedAt) + '，共 ' + count(report.formalDeliveries) +
      '，其中 120 分钟后登记 ' + count(report.formalAfter120) + '，授权截止后登记 ' + count(report.afterDeadline),
    ss && ('卖家精灵已核 ' + ss.known + ' 点，其中发现 ' + ss.discovery + ' 点' +
      (ss.held ? '，另有 ' + ss.held + ' 笔待核' : formal && report.formalDeliveries
        ? '，平均每张登记卡 ' + Number((ss.known / report.formalDeliveries).toFixed(2)) + ' 点' : '')),
    nonemptyStr(report.closeReason) && '收口原因 · ' + sanitizeDiagnosticText(report.closeReason),
    nonemptyStr(report.pause) && '停派原因 · ' + sanitizeDiagnosticText(report.pause),
    report.aborted && '中止时间 · ' + time(report.aborted.at) + '，' + sanitizeDiagnosticText(report.aborted.reason),
    report.unexaminedAtClose && '收口时仍可查 ' + report.unexaminedAtClose.opportunities + ' 个方向，首查尚缺 ' +
      report.unexaminedAtClose.first.length + ' 项',
  ];
}

// Readers only consume already reviewed snapshots. GET never registers a delivery.
export function library(report) {
  return snapshot(report);
}

function snapshot(report, previous) {
  if (
    !['replay', 'selection'].includes(report?.mode) ||
    typeof report.registered !== 'boolean' ||
    !validIsoDate(report.asOf) ||
    !nonemptyStr(report.batch) ||
    !Array.isArray(report.cards) ||
    report.cards.some(
      (c) =>
        c.step !== 'preview' ||
        c.review?.passed !== true ||
        c.asOf !== report.asOf ||
        (c.review.version != null && c.review.version !== c.version) ||
        (report.mode === 'selection' && (c.mode !== 'selection' || c.batch !== report.batch))
    ) ||
    new Set(report.cards.map((c) => c.id)).size !== report.cards.length
  )
    throw Error('仅可读取同期已审的结果');
  const id = sha256Hex(canonicalJson(report));
  if (previous?.lookup(id)) return previous;
  const { registered, asOf } = report;
  const batch = {
    id,
    asOf,
    date: asOf.replaceAll('-', '.'),
    mode: report.mode,
    registered,
    formalDeliveries: report.mode === 'selection' && registered ? report.formalDeliveries : 0,
    stage: report.aborted ? '已中止 · 未登记' : report.pause ? '已暂停 · 未登记' : !registered
      ? '已审预览 · 未登记'
      : report.mode === 'selection'
        ? '正式核验 · 已登记'
        : '隔离登记 · 不计正式交付',
    href: (registered ? '/batch/' : '/preview/') + id,
    report: '/original/' + id,
  };
  const items = report.cards.map((card, index) => project(card, batch, index + 1));
  batch.cards = items.map((item) => item.summary);
  batch.card_count = items.length;
  batch.rights_flagged = batch.cards.filter((c) => c.rights.flagged).length;
  batch.ordinary = items.length - batch.rights_flagged;
  if (
    (report.red != null && report.red !== batch.rights_flagged) ||
    (report.ordinary != null && report.ordinary !== batch.ordinary) ||
    (report.target != null && report.target - report.shortfall !== items.length) ||
    (report.mode === 'selection' && registered && batch.formalDeliveries !== items.length)
  )
    throw Error('报告计数与已审名单不符');
  batch.yellow = batch.cards.filter((c) => c.grade === 'yellow').length;
  batch.leads = pendingLeads(report.unfinished);
  batch.countText = [
    '普通 ' + batch.ordinary,
    '权利红标 ' + batch.rights_flagged,
    '其中采购黄档 ' + batch.yellow,
    Number.isSafeInteger(report.shortfall) && '缺口 ' + report.shortfall,
    batch.leads.length && '待核线索 ' + batch.leads.length + ' 个，不计入交付',
    ...milestones(report),
    discovery(report.coverage),
  ]
    .filter(Boolean)
    .join(' · ');
  const catalog = { batches: registered ? [batch] : [], previews: registered ? [] : [batch], issues: [] };
  const countText = batch.countText.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return {
    refresh: () => catalog,
    lookup: (key) => (key === id ? batch : null),
    read: (key) => (key === id ? { html: original({ ...batch, countText }, items) } : null),
    item: (key, n) => (key === id ? items[n - 1] : null),
  };
}

const assets = new Set([
  'app.js',
  'board.js',
  'common.js',
  'detail.js',
  'reader.js',
  'ui.js',
  'base.css',
  'reader.css',
  'empty.svg',
]);
const mime = { css: 'text/css', js: 'text/javascript', svg: 'image/svg+xml' };
const page =
  '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>美国站 · 选品图鉴</title>' +
  '<meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/assets/base.css">' +
  '<link rel="stylesheet" href="/assets/reader.css"><script type="module" src="/assets/app.js"></script>' +
  '<body class="readerPage"><header><div class="headInner"><a class="mark" href="/"><strong>选品图鉴</strong><small>美国站</small></a>' +
  '<nav aria-label="选品图鉴"><a class="bookItem">商品详情</a><a class="bookGrid">整批对比<em></em></a></nav>' +
  '<div class="edition"></div></div></header><div class="catalogStatus rWrap" role="alert" hidden></div>' +
  '<main id="reader" aria-busy="true"></main></body></html>';

export async function startWorkbench({ port = 0, library: source, readReport }) {
  // Recheck the supplied result even for direct image and detail links. Only
  // reuse the projection when the complete report still has the same digest.
  function current() {
    if (readReport) source = snapshot(readReport(), source);
    return source;
  }
  const server = createServer((req, res) => {
    const host = '127.0.0.1:' + server.address().port;
    function send(status, body = {}, type = 'application/json', archive = false) {
      res.writeHead(status, {
        'content-type': type + (type.startsWith('image/') ? '' : '; charset=utf-8'),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'cross-origin-resource-policy': 'same-origin',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY',
        'content-security-policy':
          "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; img-src 'self' data:; font-src data:; " +
          (archive ? 'sandbox' : "style-src 'self'; script-src 'self'; connect-src 'self'"),
      });
      res.end(req.method === 'HEAD' ? undefined : type === 'application/json' ? JSON.stringify(body) : body);
    }
    try {
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host))
        return send(403);
      if (!['GET', 'HEAD'].includes(req.method)) return send(405);
      const name = req.url.split('?')[0];
      if (name === '/api/library') {
        const catalog = current().refresh();
        return send(200, readReport ? { ...catalog, live: true } : catalog);
      }
      if (name === '/') return send(200, page, 'text/html');
      const file = name.slice('/assets/'.length);
      if (name.startsWith('/assets/') && assets.has(file)) {
        const data = readFileSync(new URL(file, import.meta.url));
        return send(200, file === 'base.css' ? R58_FONT_FACE_CSS + '\n' + data : data, mime[file.split('.').at(-1)]);
      }
      const match = /^\/(batch|preview|original|image|api\/card)\/([a-f0-9]{64})(?:\/([1-9]\d*))?(?:\/(\d+))?$/.exec(
        name
      );
      if (!match) return send(404);
      const [, route, id, n, i] = match;
      const library = current();
      const book = library.lookup(id);
      if (!book && !n && ['preview', 'batch', 'original'].includes(route))
        return send(404, '<meta charset="utf-8">此版报告已失效。<a href="/">查看当前报告</a>', 'text/html');
      if (!book) return send(404);
      if (name === book.href) return send(200, page, 'text/html');
      if (name === book.report) return send(200, library.read(id).html, 'text/html', true);
      const card = library.item(id, n);
      if (!card) return send(404);
      if (route === 'api/card' && i === undefined) return send(200, { uid: card.summary.uid, ...card.details });
      const photo = card.photos[i];
      if (route === 'image' && photo) return send(200, photo.bytes, photo.mime);
      return send(404);
    } catch {
      if (!res.headersSent) send(500, { error: '暂时无法读取报告。' });
    }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server;
}
