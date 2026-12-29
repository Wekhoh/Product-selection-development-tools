import { nonemptyStr as text } from '../src/utils/objects.mjs';
import { validIsoDate } from '../src/utils/dates.mjs';
import { requestKeys } from '../src/provider-lookups.mjs';
import { realpathSync } from 'node:fs';
import { accessReady, activeFile, begin, get, localRoot, current, submit } from './progress.mjs';
import { digest, receipt, ledgerFile, sharedLedger, discoveryTarget, readStatus, unlistedTrend } from './receipts.mjs';
import { lookup, pauses as sharedPauses } from './locks.mjs';
import { requestUS, salesWindows, readUS, chooseShops, shopQuestions, termLeads, fbmLeads, monthlyTerms, refreshTarget, usSampling } from './domestic-us.mjs';
import { externalPage, externalProducts, externalStart, directions, selectDirections } from './external.mjs';
import {
  pool,
  observe,
  opportunities,
  shortlist,
  slate,
  applyStops,
  reconsiderable,
  compare,
  reserve,
  historicalStops,
  registeredStops,
  inheritedPool,
  stopped,
  classification,
  semantics,
  purchase,
} from './pool.mjs';
import { spending } from './timing.mjs';
import { eligible, collect, publish, report, register } from './delivery.mjs';
import { classify, readDecision, planOffers, receivedOffers } from './luna.mjs';
import { context, reviewRead } from './review.mjs';
import { original } from './sourcing.mjs';
import { checkBrowserBinding, consumePage } from './browser.mjs';

const check = (condition, reason) => {
  if (!condition) throw Error(reason);
};
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const initial = ['1:A', '2:shop', '3:A', '3:B', '3:C', '4:0', '4:1', '5:0', '5:1', '5:2'];
const unstarted = (status) => !status || status === 'not_started';
const question = (batch) => batch.id + '/' + batch.revision;

// Supply both answer tokens without sending the reviewer through general
// status, other cases, scores or the author's assessment.
export function reviewTask(db, ledger, id, { contrast = false, image, at, root = localRoot } = {}) {
  const card = get(db, id, ledger);
  check(card && !card.frozen && !card.superseded && ['blind', 'contrast'].includes(card.step),
    '当前没有可独立核验的版本');
  check(!contrast || (card.step === 'contrast' && image == null), '须先提交本版事实，再单独对照');
  const token = current(card).question;
  let batchQuestion;
  if (card.batch) {
    const plan = batchStatus(db, ledger, card.batch, null, at, root, undefined, true);
    check(plan.tasks?.some((t) => t.id === id && t.question === token), '核验任务已停止或问题已变化');
    batchQuestion = plan.question;
  }
  const evidence = reviewRead(card, ledger, root, { image, originals: !contrast, independentOnly: true });
  return { id, asin: card.asin, version: card.version, step: card.step, question: token, batchQuestion, ...evidence };
}

export function matchesQuestion(plan, input) {
  if (!input.question) return false;
  if (input.question === plan.question) return true;
  const [batch, revision, ...rest] = String(input.question).split('/');
  if (batch !== plan.batch || rest.length || !/^[1-9]\d*$/.test(revision) ||
      Number(revision) >= Number(plan.question?.split('/')[1])) return false;
  // Procurement consumes a live one-use page binding, so it keeps the
  // stronger batch check. Only independent, unchanged cards can reply late.
  const task = plan.tasks.find((t) => t.asin === input.asin);
  if (!task || plan.browser?.asin === task.asin) return false;
  if (input.op === 'read') return task.question === input.cardQuestion;
  if (!task.id) return false;
  return input.op === 'answer' && !input.answer?.quotes?.length &&
    task.id === input.answer?.id && task.question === input.answer.question;
}
const requestKey = (request) => digest([request.provider, request.tool, request.params]);
const originIds = (item, day) => [...new Set(item.sources.filter((s) =>
  s.ref?.tool === 'asin_list' && s.ref.day === day).map((s) => s.ref.id))].reverse();
const refreshKey = (batch, member) => digest([batch.id, batch.asOf, member.key, member.row, member.last]);
const stops = (batch, ledger) => [...historicalStops(ledger), ...(batch.delivered ?? [])];
const scope = (batch) => ({
  batch: batch.id,
  onlyNew: batch.rules.onlyNew,
  prefer: (row) => batch.rules.prefer && row.inScope === true,
  permit: (row) => {
    const member = batch.members[row.asin];
    const item = batch.list.items[row.asin];
    return !batch.priorInvestigations?.includes(row.asin) && !member?.done && !member?.wait &&
      (item.status !== 'active' || member?.key === item.key) && eligible(batch.rules, row);
  },
});

export function rehearsal({ id, asOf, target, slots, started, deadline, rules = {}, round = 1 }, list = pool()) {
  check(
    text(id) &&
      /^[A-Za-z0-9_-]+$/.test(id) &&
      validIsoDate(asOf) &&
      positive(target) &&
      positive(slots) && slots <= 3 &&
      positive(started) &&
      positive(deadline) &&
      started < deadline &&
      positive(round),
    '回放参数不完整'
  );
  return {
    mode: 'replay',
    id,
    asOf,
    target,
    slots,
    rules,
    round,
    started,
    deadline,
    revision: 1,
    list,
    attempts: [],
    dispatches: [],
    external: { 4: [], 5: [] },
    plans: {},
    members: {},
    refill: {},
    first: Object.fromEntries(initial.map((name) => [name, 'not_started'])),
    events: [],
  };
}

// A card keeps ledger row IDs, never a copy of connector parameters or a
// second account of charges. Resolve status again after a restart.
function cardReads(batch, db, ledger, spOnly = false) {
  const reads = [];
  if (batch.final) return reads;
  for (const member of Object.values(batch.members)) {
    const state = member.id && get(db, member.id);
    const entries = [...(member.reads ?? []), ...(state?.reads ?? [])];
    // Count a reused receipt once per case and expose the most recent adoption.
    for (const entry of new Map(entries.map((r) => [r.id, r])).values()) {
      const provider = entry.provider ?? ledger.prepare('SELECT provider FROM api_request_ledger WHERE rowid=?')
        .get(entry.id)?.provider ?? null;
      if (spOnly && provider !== 'sp_api') continue;
      const status = readStatus(ledger, entry.id, provider);
      reads.push({ ...entry, provider, asin: member.row.asin, status, ended: !!member.done });
    }
  }
  return reads;
}

const discoveryReason = 'sellersprite/asin_list 请求异常，核对权限、原登记与实际费用';

// Ledger and batch commits are separate. A withheld page still needs its pause
// after manual settlement, unlike a native terminal failure with an agreed meter.
function discoveryStop(batch, ledger) {
  if (!ledger || !batch?.dispatches?.length) return;
  for (const { key, request, status } of batch.attempts) {
    if (status !== 'requested' || request.provider !== 'sellersprite' || request.tool !== 'asin_list') continue;
    const expected = requestKeys({ provider: request.provider, tool_name: request.tool, tool_version: 'v2',
      params: request.params, observation_cutoff_date: batch.asOf });
    const row = ledger.prepare(`SELECT rowid id, attempt_id, status, reconciliation_note note FROM api_request_ledger
      WHERE logical_request_key=? AND stage='discovery' AND payload_sha256 IS NOT NULL AND response_payload_json IS NULL
      AND status IN ('unknown_needs_reconciliation','failed') AND repeat_submission_allowed=0`)
      .get(expected.logical_request_key);
    if (row && (row.status !== 'failed' || /^[a-f0-9]{64} /.test(row.note)) &&
        batch.dispatches.some(d => d.attempt === row.attempt_id && d.provider === 'sellersprite' && d.step === 'discovery'))
      return { id: row.id, discovery: key, status: row.status === 'failed' ? 'failed' : 'held', reason: discoveryReason };
  }
}

function requiredStop(reads, batch, ledger) {
  const pause = batch?.pause;
  // Responses can finish in a different order from the batch members.
  // Honor the recorded stop only while the same receipt still supports it.
  let first;
  for (const { provider, id, asin, status } of reads) {
    if (provider !== 'sp_api' || !['failed', 'held'].includes(status)) continue;
    const reason = '必要 SP-API 原件 ' + id + (status === 'failed' ? ' 返回错误，已停派' : ' 未核清，保留占用并停派');
    const failure = { id, asin, status, reason };
    if (!pause || reason === pause) return failure;
    first ??= failure;
  }
  return first ?? discoveryStop(batch, ledger);
}

function inventory(batch, projected) {
  const previews = [...new Set(projected.cards.map((card) => batch.members[card.asin].key))];
  const active = Object.entries(batch.members).filter(
    ([asin, member]) => !member.done && !batch.list.items[asin]?.hold && !batch.list.items[asin]?.exclusion
  );
  const inProgress = active.filter(([, member]) => !member.wait && !previews.includes(member.key)).length;
  const slots = Math.max(0, Math.min(batch.slots, batch.target - previews.length) - inProgress);
  const available = opportunities(batch.list, { ...scope(batch), slots });
  return { previews, active, slots, available };
}

export function schedule(batch, db, at, projected, pauses = [], reads = [], ledger) {
  if (batch.final) return { action: 'registered', result: batch.final };
  const due = initial.filter((name) => unstarted(batch.first[name]));
  const locations = [];
  for (const route of [4, 5]) {
    const sources = externalStart(route, batch.round);
    if (sources.some((_, index) => unstarted(batch.first[route + ':' + index])) ||
        batch.external[route].length !== sources.length)
      continue;
    const plan = batch.plans[route];
    if (!plan && batch.external[route].some((page) => page.rows.some((r) => r.usable))) {
      locations.push({ route, op: 'directions' });
    } else if (plan) {
      let ready = true;
      for (const [product, request] of plan.requests.entries()) {
        const key = requestKey(request);
        const attempt = batch.attempts.find((t) => t.key === key);
        if (!attempt) locations.push({ route, op: 'observe', product });
        if (!attempt || ['requested', 'held'].includes(attempt.status)) ready = false;
      }
      if (plan.needsChoice && ready) locations.push({ route, op: 'screen' });
    }
  }
  const { active, previews, slots, available } = inventory(batch, projected);
  const tasks = [];
  const pendingRequests = [...batch.attempts, ...reads].filter((item) =>
    ['held', 'requested'].includes(item.status));
  const assistance = [];
  if (ledger && batch.decisions) {
    const model = ledger.prepare('SELECT status FROM openai_request_ledger WHERE logical_request_id=?');
    for (const [key, { task, page, positions }] of Object.entries(batch.decisions)) {
      const status = model.get(key)?.status ?? 'prepared';
      // Sent counts require a verified response. Preserve the positions and
      // precise ledger state of any pending or unapplied decision separately.
      assistance.push({ key, task, page, positions, status });
      if (['in_progress', 'pending_recovery'].includes(status))
        pendingRequests.push({ key, status: status === 'in_progress' ? 'requested' : 'held' });
    }
  }
  const failure = requiredStop(reads, batch, ledger);
  const paused = pauses.length || batch.pause || failure;
  const supply = reserve({
    target: batch.target,
    previews,
    opportunities: available,
    refill: batch.refill,
    started: batch.attempts.length > 0 || due.length < initial.length,
    onlyNew: batch.rules.onlyNew,
    stopped: paused || batch.exhausted || at >= batch.deadline || batch.closeReason,
    firstDone: !due.length && !locations.length && !pendingRequests.length,
  });
  const first = supply.discovery ? due : [];
  const result = {
    mode: batch.mode,
    authority: batch.mode === 'selection' ? 'batch' : 'offline',
    batch: batch.id,
    question: question(batch),
    asOf: batch.asOf,
    target: batch.target,
    rules: batch.rules,
    remainingMs: Math.max(0, batch.deadline - at),
    registered: 0,
    previews: previews.length,
    first,
    coverage: batch.first,
    locations,
    supply,
    pendingRequests,
    assistance,
    reads,
    tasks,
    browser: batch.browser ?? null,
    missing: projected.pending,
  };
  // Check the persisted read before projecting a card, even after expiry or
  // interruption between ledger settlement and the explicit pause event.
  if (paused) return {
    ...result, action: 'paused', reason: batch.pause ?? (pauses.length ? pauses : failure.reason),
    failure, aborted: batch.aborted, pauseRecorded: !!batch.pause,
  };
  if (!supply.remaining || at >= batch.deadline || batch.closeReason)
    return { ...result, action: pendingRequests.length || batch.browser ? 'settle' : 'report' };
  for (const [asin, member] of active) {
    const card = member.id && get(db, member.id, ledger);
    if (previews.includes(member.key) || member.wait) continue;
    const refresh = !card && !originIds(batch.list.items[asin], batch.asOf).length &&
      !reads.some((r) => r.asin === asin && r.step === 'refresh' && r.status === 'completed');
    const step = card?.step ?? (refresh ? 'refresh' : 'identify');
    tasks.push({
      asin,
      step,
      canTake: step === 'sourcing' && accessReady(card) && !batch.browser,
      access: card?.access?.status,
      question: card ? current(card).question : refresh ? refreshKey(batch, member) : question(batch),
      request: refresh ? refreshTarget(asin) : undefined,
      id: member.id,
      last: member.last,
      missing: projected.pending.find((p) => p.id === member.id)?.reason ?? card?.missing,
      reuse: step === 'research' ? card.researchQuestion : step === 'pricing' ? card.pricingQuestion : undefined,
      evidenceCommand: ['pricing', 'research'].includes(step)
        ? `node lean/cli.mjs status ${card.id}${batch.mode === 'selection' ? ' --selection' : ''}` : undefined,
      version: card?.version,
      previous: member.previous,
      change: member.change,
      evidence: member.sources,
      spec: card?.spec,
      next: card && !accessReady(card) ? (card.access?.status === 'prohibited' ? 'stop_prohibited' : 'check_access') :
        card?.supply?.action,
      offerPages: card?.offerPages?.map(({ key, rows }) => ({
        key, seen: rows.length, loaded: rows.filter((r) => r.loaded === true).length,
        unknown: rows.filter((r) => r.loaded == null).length,
        sent: rows.filter((r) => r.sent).length, inspected: rows.filter((r) => r.inspected).length,
      })),
      priceGaps: card?.prices?.missing,
    });
  }
  const rank = (t) => (['blind', 'contrast'].includes(t.step) ? 0 : 1);
  tasks.sort((a, c) => rank(a) - rank(c) || a.last - c.last);
  const choices = slots > 0 ? shortlist(batch.list, scope(batch), available) : [];
  let action = 'blocked';
  if (tasks.length) action = 'advance';
  else if (choices.length) action = 'compare';
  else if (first.length || locations.length) action = 'discover';
  else if (pendingRequests.length) action = 'receive';
  else if (batch.exhausted) action = batch.browser ? 'settle' : 'report';
  else if (supply.canRefill) action = 'refill';
  else if (supply.optional && batch.refill.used && batch.attempts.filter((t) =>
    t.request.route === 1 && t.request.round === batch.refill.round).length < usSampling.refill) action = 'discover';
  else result.reason = '当前无可接手机会，请核对剩余方向。计划确已用尽时提交 exhausted 并注明原因';
  const waiting = active
    .filter(([, member]) => member.wait)
    .map(([asin, member]) => ({ asin, id: member.id, reason: member.wait, resumeWhen: member.resumeWhen }));
  const deferred = Object.values(batch.list.items)
    .filter((item) => item.previous && reconsiderable(batch.list, item) &&
      !batch.members[item.row.asin] && !item.hold && !item.exclusion && !batch.rules.onlyNew)
    .map((item) => ({ asin: item.row.asin, status: item.status, ...item.previous,
      update: item.update?.batch === batch.id ? item.update : undefined }));
  const display = choices.length ? digest([result.question, slate(choices)]) : undefined;
  return { ...result, action, choices, slots, waiting, deferred, display };
}

function saveOffers(db, id, pages) {
  db.prepare("UPDATE cases SET state=json_set(state,'$.offerPages',json(?)) WHERE id=?")
    .run(JSON.stringify(pages), id);
}

// No persistent browser credentials. A fresh inspection of the controlled tab
// creates a one-question binding. Releasing the window makes old captures stale.
function take(batch, state, binding, location) {
  check(state?.step === 'sourcing' && accessReady(state) && !batch.browser, '采购窗口占用或未到采购步骤');
  if (batch.mode === 'selection') consumePage(binding, question(batch));
  check(
    binding?.loggedIn === true && text(binding.targetId) && /^t[1-9]\d*$/.test(binding.tabId) && text(binding.offer),
    '缺当前采购页绑定'
  );
  const pages = state.offerPages ?? [];
  const hits = pages.filter((p) => !location.page || p.key === location.page)
    .flatMap((p) => p.rows.filter((r) => r.offer === binding.offer &&
      (location.position == null || r.position === location.position)).map((row) => ({ page: p.key, row })));
  if (batch.mode === 'selection' || pages.length)
    check(hits.length === 1, '须先登记货源，重复货号须指定原页与位置');
  const selected = hits[0];
  if (selected) {
    check(selected.row.loaded !== false, '货源尚未加载，请核实实际页面');
    selected.row.inspected = true;
  }
  return {
    asin: state.asin,
    page: selected?.page,
    position: selected?.row.position,
    offer: binding.offer,
    actor: context(),
    tabId: binding.tabId,
    targetId: binding.targetId,
    binding: digest([question(batch), current(state).question, binding.tabId, binding.targetId, binding.offer]),
  };
}

function checkWindow(batch, state, answer, root, page) {
  const fresh = (answer.quotes ?? []).filter(
    (q) =>
      !state.quoteInputs?.some(
        (saved) => saved.receipt?.sha256 === q.receipt?.sha256 && saved.selection.offer === q.selection.offer
      )
  );
  if (!fresh.length) return;
  const lease = batch.browser;
  if (batch.mode === 'selection') {
    consumePage(page, question(batch));
    check(
      lease && page.tabId === lease.tabId && page.targetId === lease.targetId && page.offer === lease.offer,
      '采购窗口已变化，请核对原件'
    );
  }
  check(
    fresh.length === 1 &&
      lease?.asin === state.asin &&
      lease.actor === context() &&
      fresh[0].selection.offer === lease.offer,
    '未取得本次采购窗口'
  );
  const { receipt, selection } = fresh[0];
  const binding = receipt ? JSON.parse(original(root, receipt)).ui?.binding : selection.binding;
  check(lease.binding === binding, '页面绑定已变化，须重看当前页');
}

// Only a specific store enquiry can request advisory use labels. A model
// answer stays separate from the operator's finding about the actual listing.
function shopInquiry(batch, ledger, preferred = []) {
  const prior = batch.attempts.filter((t) => t.request.route === 2);
  const left = usSampling.shops - prior.length;
  const rows = [], pages = new Map();
  if (left > 0) for (const item of Object.values(batch.list.items)) {
    if (item.exclusion || item.hold || item.day !== batch.asOf || !item.row.sellerId ||
        (batch.rules.onlyNew && item.first !== batch.id)) continue;
    const source = item.sources.findLast((s) => s.route !== 2 && s.ref.day === batch.asOf &&
      s.ref.tool === 'asin_list' && s.sellerId === item.row.sellerId);
    if (!source?.inScope) continue;
    // Never create a seller lead by joining one page's seller to another's
    // title, qualifying sales, scope decision or breakout date.
    const { id } = source.ref;
    if (!pages.has(id)) pages.set(id, receipt(ledger, id, 'asin_list'));
    const { ref, body } = pages.get(id);
    check(ref.hash === source.ref.hash, '卖家原件已变化');
    const found = body.items.filter((r) => r.asin === item.row.asin);
    const row = found[0];
    if (found.length !== 1 || row.sellerId !== source.sellerId || row.sellerName !== item.row.sellerName ||
        semantics(row).key !== item.fingerprint) continue;
    const checked = batch.list.classes[item.fingerprint]?.confirmed;
    const used = prior.some((p) => p.request.sellerId === row.sellerId ||
      p.request.params.sellerInclude[0].trim().toLowerCase() === row.sellerName?.trim().toLowerCase());
    rows.push({ ...row, use: checked?.use, opportunity: item.display ?? item.key, inScope: true,
      route: used ? 2 : source.route, ref });
  }
  const shops = chooseShops(rows, batch.asOf, preferred).slice(0, Math.max(0, left));
  const queries = shopQuestions(rows, batch.asOf).flatMap(({ items }) => items);
  const needed = classification(queries, batch.list.classes).filter(({ key }) => !batch.list.classes[key]?.confirmed);
  const review = queries.map(({ asin, sellerId, title, ref }) => {
    const key = batch.list.items[asin].fingerprint;
    const prior = batch.list.classes[key];
    return { key, asin, sellerId, title, ref, advice: prior?.use, receipt: prior?.ref, request: prior?.request };
  });
  return { shops, review, needed };
}

function confirmUses(batch, ledger, entries) {
  check(Array.isArray(entries) && entries.length, '缺待核商品');
  const review = new Map(shopInquiry(batch, ledger).review.map((row) => [row.asin, row]));
  for (const { asin, use, quote, reason } of entries) {
    const row = review.get(asin);
    check(row && text(quote) && text(reason) && text(use), '缺本轮待核用途或依据');
    const { ref, body } = receipt(ledger, row.ref.id, 'asin_list');
    check(ref.hash === row.ref.hash && body.items.some((item) => item.asin === asin &&
      item.sellerId === row.sellerId && item.title === row.title && item.title.includes(quote)), '用途与原件不符');
    (batch.list.classes[row.key] ??= {}).confirmed = { use, quote, reason, ref };
    review.delete(asin);
  }
}

// Same-day identity may resolve a missing ID, never a conflicting one.
function shopEvidence(batch, ledger, request, raw, originalIds) {
  if (request.route !== 2 || !raw.body.items?.some((row) => !text(row.sellerId))) return [];
  const children = new Set(raw.body.items.filter((r) => !text(r.sellerId)).map((r) => r.asin));
  const evidence = [];
  for (const { ref: prior, received } of batch.attempts) {
    if (!received || prior?.tool !== 'asin_list' || prior.day !== batch.asOf || prior.id === raw.ref.id) continue;
    if (originalIds && !originalIds.includes(prior.id)) continue;
    const { ref, body } = receipt(ledger, prior.id, 'asin_list');
    check(digest(ref) === digest(prior), '店铺同期身份证据已变更');
    for (const row of body.items) if (children.has(row.asin)) evidence.push({ ...row, ref });
  }
  return evidence;
}

function source(batch, input, ledger) {
  const { route, index } = input;
  const round = route === 1 ? (batch.refill.round ?? 'initial') : 'initial';
  if (route === 4 || route === 5) {
    if (input.product != null) {
      const plan = batch.plans[route];
      check(plan && Number.isSafeInteger(input.product), '需先完成方向选择');
      return plan.requests[input.product];
    }
    check(Number.isInteger(index) && index >= 0, '缺本轮首查入口');
    return externalStart(route, batch.round)[index];
  }
  const options = { ...input, round, asOf: batch.asOf };
  if (input.previous) {
    const previous = batch.attempts.find((t) => t.key === input.previous);
    check(previous?.nextCursor != null, '没有可续的原页');
    options.previous = previous;
  }
  if (route === 3 && input.group === 'B' && input.action === 'products') {
    check(batch.attempts.some((t) => t.request.route === 3 && t.request.group === 'B' &&
      t.request.tool === 'keyword_aba_list' && t.ref?.id === input.monthly && t.status === 'observed'),
      '须先经本批成交词入口取得月表');
    const original = receipt(ledger, input.monthly, 'keyword_aba_list');
    check(original.ref.day === batch.asOf, '月表时点不符');
    options.monthly = original.body;
    const terms = monthlyTerms(original.body, input.month).filter(
      (row) => row.keyword.trim().toLowerCase() === input.seed.keyword.trim().toLowerCase()
    );
    options.purchases = termLeads(terms, original.ref)
      .filter((lead) => lead.conversion?.share > 0)
      .map((lead) => lead.conversion);
  }
  if (route === 2) {
    const { shops } = shopInquiry(batch, ledger, [input.sellerId]);
    options.shop = shops.find((row) => row.id === input.sellerId);
  }
  const request = requestUS(options, batch.attempts.map((t) => t.request), batch.salesWindows);
  if (options.purchases && route === 3 && input.group === 'B' && input.action === 'products')
    request.purchases = options.purchases;
  return request;
}

function intake(batch, ledger, input, at, schedule) {
  if (input.op === 'receive' || input.op === 'unavailable') {
    const prior = batch.attempts.find((t) => t.key === input.key);
    check(prior && ['held', 'requested'].includes(prior.status), '没有对应的在途或未决查询');
    const result = lookup(ledger, { ...prior.request, day: batch.asOf });
    if (input.op === 'unavailable') {
      check(result.status === 'absent' && prior.status === 'requested', '已有登记，不能视作未发送');
      prior.status = 'unavailable';
      if (prior.firstKey) batch.first[prior.firstKey] = prior.status;
      if (prior.request.route >= 4 && prior.product == null)
        batch.external[prior.request.route].push({ ...prior.request, rows: [], status: prior.status });
      return;
    }
    if (result.status === 'held' && result.id) {
      const row = ledger.prepare('SELECT status,billing_status FROM api_request_ledger WHERE rowid=?').get(result.id);
      if (row.status === 'failed' && row.billing_status === 'known') {
        prior.ref = { id: result.id };
        return unavailablePage(batch, prior, 'failed', '原请求已失败，保留计费记录', at);
      }
    }
    check(result.status === 'reuse' && (!prior.ref || prior.ref === result.id), '未取得原请求的有效结果，不能重发');
    const page = acceptPage(batch, ledger, prior, result, input, at);
    if (prior.firstKey) batch.first[prior.firstKey] = prior.status;
    return page;
  }
  const { route, index, group = 'A', product, decisions } = input;
  // Route one has one initial opportunity. Its default group is A, while
  // the actual group remains on the request (including a D-first start).
  const firstKey = route === 1 ? '1:A' : route === 2 ? '2:shop' : route + ':' + (route === 3 ? group : index);
  check(product == null || route === 4 || route === 5, '反查仅限本轮外部方向');
  const first = product == null && initial.includes(firstKey) &&
    (unstarted(batch.first[firstKey]) || batch.first[firstKey] === 'missing_prerequisite');
  // Finishing a previously selected keyword or external idea is a lookup
  // within the first pass, even when another source has already filled 4R.
  const monthly = route === 3 && group === 'B' && input.action === 'products' && text(input.seed?.keyword) &&
    batch.attempts.some((a) => a.request.route === 3 && a.request.group === 'B' &&
      a.request.tool === 'keyword_aba_list' && a.ref?.id === input.monthly && a.status === 'observed' &&
      a.request.params.keyword.trim().toLowerCase() === input.seed.keyword.trim().toLowerCase());
  check(first || product != null || monthly || schedule.supply.optional, '已停止可选扩搜');
  if (route === 4) check(!batch.browser, '采购窗口占用');
  const request = source(batch, input, ledger);
  check(request, '缺少方向或首查入口');
  const key = requestKey(request);
  const existing = batch.attempts.find((t) => t.key === key);
  if (existing) {
    check(existing.request.route !== route && product != null, '已登记的请求不能再发');
    existing.reusedBy ??= [];
    existing.reusedBy.push(route);
    return;
  }
  const attempt = { key, request, at, firstKey: first ? firstKey : null, product };
  const browser = request.provider === 'assistant';
  const result = browser ? input.page : lookup(ledger, { ...request, day: batch.asOf });
  if (input.op === 'prepare') {
    check(!browser && result.status === 'absent', '仅可准备尚未登记的接口查询');
    attempt.status = 'requested';
  } else if (!browser && result.status !== 'reuse') {
    attempt.status = result.status;
    attempt.ref = result.id;
    if (route >= 4 && product == null) batch.external[route].push({ ...request, rows: [], status: result.status });
  } else acceptPage(batch, ledger, attempt, result, { decisions }, at);
  batch.attempts.push(attempt);
  if (attempt.firstKey) batch.first[firstKey] = attempt.status;
}

function parsePage(request, product, raw, evidence) {
  if (request.route < 4) return readUS(request, raw.body, evidence);
  if (product == null) return externalPage(request, raw);
  if (request.tool === 'keyword_batch_info') {
    const { items, month } = raw.body;
    check(Array.isArray(items) && /^\d{6}$/.test(month), '缺批量词表或月份');
    return { status: items.length ? 'observed' : 'empty', month, rows: items };
  }
  return externalProducts(request, raw);
}

// A completed receipt can be unusable. Surface the same diagnosis while
// inspecting and accepting it, without swallowing an invalid user decision.
function readPage(request, product, raw, evidence) {
  try {
    return { page: parsePage(request, product, raw, evidence) };
  } catch (error) {
    if (request.provider === 'assistant') throw error;
    const reason = error.constructor === Error ? error.message : '返回内容与页面格式不符';
    return { status: 'unusable', issues: [reason] };
  }
}

function unavailablePage(batch, attempt, status, reason, at) {
  attempt.status = status;
  attempt.issues = [reason];
  attempt.received = at;
  if (attempt.firstKey) batch.first[attempt.firstKey] = status;
  if (attempt.request.route >= 4 && attempt.product == null)
    batch.external[attempt.request.route].push({ ...attempt.request, rows: [], status });
}

// Read just one page before deciding how to group it. This never consumes a
// page, spends quota or reveals the candidate pool. Browser pages are the
// operator's current observation and stay in the recorded route sources.
export function inspectPage(db, ledger, id, input) {
  const saved = db.prepare('SELECT state FROM rehearsals WHERE id=?').get(id);
  check(saved, '未知批次');
  const batch = JSON.parse(saved.state);
  if (input.route === 2 && !input.key && !input.sellerId) {
    check(!batch.final, '已定稿，不能再选店');
    const { shops, review, needed } = shopInquiry({ ...batch, list: readPool(db, batch) }, ledger);
    return { shops, review, keys: needed.map(({ key }) => key) };
  }
  const attempt = input.key && batch.attempts.find((t) => t.key === input.key);
  check(!input.key || attempt, '未知页面');
  const request = attempt?.request ?? source({ ...batch, list: readPool(db, batch) }, input, ledger);
  check(request, '没有对应入口');
  if (request.provider === 'assistant')
    return { request, page: batch.external[request.route].find((page) => page.source === request.source) };
  const result = lookup(ledger, { ...request, day: batch.asOf });
  if (result.status !== 'reuse') return { request, ...result };
  const raw = receipt(ledger, result.id, request.tool, request.provider);
  if (attempt?.ref?.hash) check(digest(attempt.ref) === digest(raw.ref), '已登记原件变化');
  if (attempt?.status === 'unusable') return { request, ref: raw.ref, status: attempt.status, issues: attempt.issues };
  return { request, ref: raw.ref,
    ...readPage(request, attempt?.product ?? input.product, raw, shopEvidence(batch, ledger, request, raw, attempt?.identityRefs)) };
}

function acceptPage(batch, ledger, attempt, result, { decisions }, at) {
  const { request, product } = attempt;
  const { route } = request;
  const raw =
    request.provider === 'assistant'
      ? result
      : receipt(ledger, result.id, result.tool ?? request.tool, request.provider);
  check(raw?.ref?.hash && raw.ref.day === batch.asOf, '缺本期来源');
  attempt.ref = raw.ref;
  const evidence = shopEvidence(batch, ledger, request, raw);
  if (route === 2) attempt.identityRefs = [...new Set(evidence.map((r) => r.ref.id))];
  const { page, issues } = readPage(request, product, raw, evidence);
  if (!page) return unavailablePage(batch, attempt, 'unusable', issues[0], at);
  attempt.status = page.status;
  attempt.observed = page.observed ?? page.leads?.length ?? page.rows.length;
  attempt.qualified = page.rows.length;
  if (page.covered) attempt.covered = true;
  attempt.nextCursor = page.nextCursor;
  attempt.identity = page.identity;
  attempt.issues = page.issues;
  if (route >= 4 && product == null) {
    const prior = batch.external[route].findIndex((p) => p.source === page.source);
    if (prior < 0) batch.external[route].push(page);
    else batch.external[route][prior] = page;
  } else if (request.tool === 'asin_list') {
    const conversions = new Map((request.purchases ?? []).map((row) => [row.asin, row]));
    const independent = page.independent?.map((row) => row.asin) ?? [];
    if (page.independent) attempt.independent = independent.length;
    const rows = [...page.rows, ...(page.awaitingPurchase ?? []), ...(page.independent ?? [])].map((row) => ({
      ...row,
      conversion: conversions.get(row.asin) ?? batch.conversions?.[row.asin],
      inScope: decisions?.[row.asin]?.inScope,
    }));
    // An already-selected child can be disqualified even on a page whose
    // sampling thresholds it no longer meets.
    for (const row of raw.body.items ?? []) {
      if (decisions?.[row.asin]?.exclude && batch.list.items[row.asin] && !rows.some((r) => r.asin === row.asin))
        rows.push(row);
    }
    attempt.qualified = rows.filter((row) => purchase(row) && !independent.includes(row.asin)).length;
    if (attempt.qualified && page.awaitingPurchase?.length) attempt.status = 'observed';
    observe(
      batch.list,
      { batch: batch.id, route, ref: raw.ref, keyword: request.params.keyword, rows, decisions, independent, at },
      stops(batch, ledger)
    );
    if (route !== 2) for (const row of rows) {
      if (!text(row.sellerId)) continue;
      const origin = batch.list.items[row.asin]?.sources.find((s) => s.ref.id === raw.ref.id && s.route === route);
      if (origin) Object.assign(origin, { sellerId: row.sellerId, inScope: row.inScope === true });
    }
  } else if (request.tool === 'keyword_aba_list') {
    const leads = termLeads(page.leads, raw.ref);
    for (const lead of leads) if (lead.conversion?.share > 0) (batch.conversions ??= {})[lead.asin] = lead.conversion;
    attempt.related = leads.length;
    const enriched = leads
      .filter((lead) => lead.conversion?.share > 0 && batch.list.items[lead.asin]?.day === batch.asOf &&
        (!batch.rules.onlyNew || batch.list.items[lead.asin].first === batch.id))
      .map((lead) => ({ ...batch.list.items[lead.asin].row, conversion: lead.conversion }));
    if (enriched.length)
      observe(batch.list, { batch: batch.id, route, ref: raw.ref, rows: enriched, at }, stops(batch, ledger));
  }
  for (const [asin, member] of Object.entries(batch.members)) {
    const item = batch.list.items[asin];
    if (member.done || !(item?.exclusion || item?.hold)) continue;
    member.done = item.exclusion?.exclude ?? item.hold;
    member.stop = item.exclusion ?? { reason: item.hold };
    delete member.wait;
    item.status = 'ended';
    if (batch.browser?.asin === asin) batch.browser = null;
  }
  attempt.received = at;
}

// The host supplies a one-pause grant outside action JSON. Recheck it inside
// the write transaction after the read-only inspection of the original tab.
export function recoveryTab(batch, plan, grant, ledger, at = Date.now()) {
  const recovery = grant?.recovery;
  const last = batch.events.at(-1);
  check(
    plan.action === 'paused' && !plan.failure &&
      recovery?.question === plan.question &&
      question(batch) === plan.question &&
      /^t[1-9]\d*$/.test(recovery.tab?.tabId) &&
      text(recovery.tab.targetId) &&
      typeof plan.reason === 'string' &&
      plan.reason.startsWith('CAPTCHA_PAUSED · 1688 ' + recovery.tab.tabId + ' · ') &&
      digest(plan.reason) === recovery.pauseHash &&
      positive(recovery.confirmedAt) &&
      recovery.confirmedAt <= at &&
      last?.op === 'pause' &&
      last.reason === batch.pause &&
      last.at < recovery.confirmedAt &&
      !batch.browser &&
      at < batch.deadline &&
      at < grant.deadline &&
      !plan.pendingRequests.length &&
      !sharedPauses(ledger).length &&
      recovery.settled?.(ledger) === true,
    '原暂停记录、手动验证授权或账务未核准'
  );
  if (!grant.browser?.verifiedWindow && !recovery.reopened) return recovery.tab;
  const replacement = recovery.reopened;
  check(
    grant.browser?.verifiedWindow &&
      replacement?.previousTarget === recovery.tab.targetId &&
      replacement.targetId !== recovery.tab.targetId &&
      text(replacement.targetId) && text(replacement.tabId),
    '新旧专用窗口绑定不符'
  );
  const tab = { tabId: replacement.tabId, targetId: replacement.targetId };
  checkBrowserBinding({ ...grant.browser, ...tab });
  return tab;
}

// A local input rejected before reservation is distinct from a failed
// service request. A host must reproduce that rejection and validate the
// corrected request without dispatching. Never unlock any existing attempt.
export function checkUnsentCatalog(batch, plan, grant, ledger, at) {
  const fix = grant?.catalogCorrection;
  const last = batch.events.at(-1);
  check(
    batch.freshAfter && plan.action === 'paused' && !plan.failure && !batch.browser && !batch.final &&
      last?.op === 'pause' && last.reason === batch.pause &&
      batch.pause === 'sp_api/sp_api_read_only 请求异常，核对权限、原登记与实际费用' &&
      last.hash === fix?.eventHash && last.asin === fix?.asin && fix.question === question(batch) &&
      fix.question === plan.question && at < batch.deadline && !plan.pendingRequests.length &&
      !sharedPauses(ledger).length &&
      ledger.prepare('SELECT max(rowid) id FROM api_request_ledger').get().id === fix.lastRow &&
      !ledger.prepare("SELECT 1 FROM api_request_ledger WHERE provider='sp_api' AND observation_cutoff_date=?")
        .get(batch.asOf) && fix.validated?.() === true,
    '缺本次目录参数发送前拒绝的证明或已有请求'
  );
}

function checkRepresentative(batch, item, ledger) {
  check(!batch.rules.onlyNew || item.first === batch.id, '全新批不恢复旧方向');
  check(!item.hold && !item.exclusion && !stopped(stops(batch, ledger), item.row.asin, item.key, item.match?.match),
    '有适用的冻结、排除或交付');
  check(!Object.values(batch.list.items).some((other) => other !== item && other.key === item.key &&
    ['active', 'preview', 'registered'].includes(other.status)), '这一方向已有代表');
}

// A change restores an opportunity for scrutiny. It never supplies a price,
// a clearance, or a new copy of a frozen case.
function changedEvidence(batch, item, change, ledger, root) {
  const prior = item.previous;
  check(prior && text(change?.addresses) && change.addresses === (prior.resumeWhen ?? prior.reason) &&
    text(change.reason) && text(change.quote), '须说明原缺口、变化及其影响');
  const asin = item.row.asin;
  if (['rule', 'correction'].includes(change.kind)) {
    const { kind, reference, reason, quote, addresses } = change;
    check(text(reference) && [prior.reason, prior.resumeWhen, item.row.title, item.row.sku]
      .some((s) => text(s) && s.includes(quote)), '须给出决定或纠错原件位置及对应原文');
    const hash = digest([asin, kind, reference, addresses]);
    check(!prior.seen?.includes(hash) && hash !== item.change?.ref.hash, '仍是同一依据');
    return { kind, reason, quote, addresses, ref: { reference, hash, day: batch.asOf } };
  }
  check(['supports', 'refutes'].includes(change.kind), '变化依据类型不符');
  let ref, source;
  if (change.file) {
    source = JSON.parse(original(root, change.file));
    check(source.asin === asin && source.day === batch.asOf, '新证据与目标或本期不符');
    ref = { file: change.file.file, hash: change.file.sha256, day: source.day };
  } else if (change.tool === 'keepa_trend' || change.tool === 'sp_api_read_only') {
    const provider = change.tool === 'keepa_trend' ? 'sellersprite' : 'sp_api';
    const current = receipt(ledger, change.id, change.tool, provider);
    const params = current.params.parameters ?? current.params;
    check(params.asin === asin && current.ref.day === batch.asOf, '变更原件与目标或日期不符');
    ref = current.ref;
    source = current.body;
  } else {
    const row = discoveryTarget(ledger, change.id, asin);
    ref = row.ref;
    source = row.row;
    check(ref.day === batch.asOf, '新证据与观察日不符');
  }
  check(JSON.stringify(source).includes(change.quote) && !prior.seen?.includes(ref.hash) &&
    ref.hash !== item.change?.ref.hash, '缺少对应新原件或仍是同一依据');
  return { addresses: change.addresses, reason: change.reason, kind: change.kind, quote: change.quote, ref };
}

function defer(batch, member, item, reason, resumeWhen, card) {
  const originals = [card?.prices?.target?.ref, card?.facts?.restriction?.evidence, card?.facts?.package?.evidence];
  item.status = 'blocked';
  item.previous = {
    batch: batch.id, id: member.id, reason, resumeWhen,
    seen: [...new Set([...item.sources.map((s) => s.ref.hash), item.change?.ref.hash,
      ...originals.map((ref) => ref?.hash), ...(card?.quoteInputs ?? []).map((q) => q.receipt?.sha256)].filter(Boolean))],
  };
}

function attachChange(batch, item, input, ledger, root, at) {
  item.change = changedEvidence(batch, item, input.change, ledger, root);
  if (item.change.ref.tool !== 'asin_list') return;
  const { row, ref } = discoveryTarget(ledger, item.change.ref.id, item.row.asin);
  const page = digest([batch.id, ref.hash]);
  if (!item.sources.some((s) => s.page === page)) item.sources.push({ ref, at, page });
  Object.assign(item, { row, day: ref.day });
}

function checkStopped(batch, plan, ledger, receiptId) {
  check(plan.failure?.status === 'failed' && plan.failure.id === receiptId &&
    (!batch.pause || batch.pause === plan.failure.reason) && !sharedPauses(ledger).length &&
    !plan.pendingRequests.length && !batch.browser && !plan.previews && !plan.missing.length &&
    !Object.keys(batch.publication ?? {}).length,
    '必须核实必要 SP-API 错误、其他暂停、全部在途、窗口及零交付');
}

// A historical pause survives billing reconciliation. Resume only its own
// settled, unlisted monthly keyword, never an arbitrary zero-cost failure.
function recoverTrend(batch, plan, ledger, input, grant, at) {
  const permit = grant?.recoverTrend, last = batch.events.at(-1);
  const read = plan.reads.find((r) => r.id === input.receipt && r.asin === input.asin);
  check(plan.action === 'paused' && !plan.failure && !plan.pendingRequests.length && !batch.browser &&
    !sharedPauses(ledger).length && !batch.closeReason && !batch.exhausted && at < batch.deadline &&
    grant?.check?.() === true && permit?.question === plan.question && permit.receipt === input.receipt &&
    last?.op === 'pause' && last.hash === permit.eventHash && last.asin === input.asin && last.reason === batch.pause &&
    batch.pause === 'sellersprite/keyword_trend 请求异常，核对权限、原登记与实际费用' &&
    text(input.reason) && read?.step === 'research' && read.tool === 'keyword_trend' &&
    read.provider === 'sellersprite' && read.status === 'failed' && !read.ended,
    '未核清原趋势暂停、派发许可或其他在途');
  const row = ledger.prepare(`SELECT response_payload_json raw, normalized_params_json params
    FROM api_request_ledger WHERE rowid=? AND logical_request_key=? AND payload_sha256=?
      AND observation_cutoff_date=? AND marketplace='US' AND account_scope='selection' AND mode='fresh_observation'
      AND provider='sellersprite' AND tool_name='keyword_trend' AND status='failed' AND billing_status='known'
      AND repeat_submission_allowed=0 AND ss_mcp_units=0 AND sif_units=0
      AND unknown_reserved_ss_mcp_units=0 AND unknown_reserved_sif_units=0`)
    .get(input.receipt, permit.requestKey, permit.hash, batch.asOf);
  const raw = row && JSON.parse(row.raw), params = row && JSON.parse(row.params);
  check(raw && digest(raw) === permit.hash && params.keyword === read.evidence?.mainKeyword &&
    unlistedTrend(raw, params), '趋势原件、主词或零扣费证据不符');
  delete batch.pause;
}

// Only a separate settlement can clear the old withheld-discovery stop.
// Consume the other finished pages in this same transaction or stay paused.
function recoverDiscovery(batch, plan, ledger, input, grant, at) {
  const permit = grant?.recoverDiscovery, last = batch.events.at(-1);
  const held = batch.attempts.find(t => t.key === input.key && t.status === 'requested');
  check(plan.action === 'paused' && plan.failure?.discovery === input.key && plan.failure?.id === input.receipt &&
    !batch.browser && !batch.closeReason && !batch.exhausted &&
    !sharedPauses(ledger).length && at < batch.deadline && grant?.check?.() === true &&
    permit?.question === plan.question && permit.receipt === input.receipt && text(input.reason) &&
    last?.op === 'pause' && last.hash === permit.eventHash && last.reason === batch.pause && !last.asin &&
    batch.pause === discoveryReason && held,
    '发现请求或原暂停不符');
  const row = ledger.prepare(`SELECT reconciliation_note note FROM api_request_ledger
    WHERE rowid=? AND attempt_id=? AND logical_request_key=? AND payload_sha256=? AND response_payload_json IS NULL
    AND observation_cutoff_date=? AND marketplace='US' AND account_scope='selection' AND mode='fresh_observation'
    AND provider='sellersprite' AND stage='discovery' AND tool_name='asin_list' AND status='failed'
    AND billing_status='known' AND repeat_submission_allowed=0 AND ss_mcp_units=? AND sif_units=0
    AND unknown_reserved_ss_mcp_units=0 AND unknown_reserved_sif_units=0
    AND NOT EXISTS (SELECT 1 FROM api_request_ledger WHERE status IN ('reserved','in_flight')
      OR (account_scope='selection' AND marketplace='US' AND created_at>=?
        AND (billing_status!='known' OR status IN ('unknown_needs_reconciliation','permanently_locked')
          OR unknown_reserved_ss_mcp_units>0 OR unknown_reserved_sif_units>0)))`)
    .get(input.receipt, permit.attempt, permit.requestKey, permit.hash, batch.asOf, permit.units,
      new Date(batch.started).toISOString());
  check(positive(permit.units) &&
    /^[a-f0-9]{64}$/.test(permit.evidenceSha256) &&
    row?.note?.startsWith(permit.evidenceSha256 + ' '), '未核清该笔费用、失败锁或在途');
  for (const page of plan.pendingRequests) {
    check(page.request && page.status === 'requested', '仍有其他在途');
    const hit = lookup(ledger, { ...page.request, day: batch.asOf });
    check(page === held ? hit.status === 'held' && hit.id === input.receipt :
      hit.status === 'reuse' && hit.id === input.completed?.[page.key]?.id, '待接原件不符');
    intake(batch, ledger, { op: 'receive', key: page.key, decisions: input.completed?.[page.key]?.decisions }, at, plan);
  }
  check(held.status === 'failed' && held.ref.id === input.receipt, '发现失败未保留');
  delete batch.pause;
}

function advance(batch, input, db, ledger, plan, projected, at, root, grant) {
  const { op, asin, reason } = input;
  check(!batch.aborted, '原批已中止，禁止恢复或登记');
  if (op === 'recoverDiscovery') return recoverDiscovery(batch, plan, ledger, input, grant, at);
  if (op === 'recoverTrend') return recoverTrend(batch, plan, ledger, input, grant, at);
  if (op === 'closeStopped') {
    const permit = grant?.closeStopped;
    check(text(reason) && permit?.question === plan.question && permit.receipt === input.receipt &&
      grant.check?.() === true, '缺本次独立中止授权或原件不符');
    checkStopped(batch, plan, ledger, input.receipt);
    batch.pause = plan.failure.reason;
    batch.aborted = { at, question: plan.question, receipt: input.receipt, reason, spending: spending(batch, ledger, plan.reads) };
    return;
  }
  if (op === 'correctUnsentCatalog') {
    check(batch.mode === 'selection' && text(reason), '须由正式宿主记录本地错误');
    checkUnsentCatalog(batch, plan, grant, ledger, at);
    delete batch.pause;
    return;
  }
  if (op === 'recover1688') {
    const tab = recoveryTab(batch, plan, grant, ledger, at);
    const page = input.binding;
    if (batch.mode === 'selection') consumePage(page, question(batch));
    else check(grant.fixture && !ledger.location(), '仅隔离回放');
    check(
      page?.loggedIn === true && page.home === true &&
        page.tabId === tab.tabId && page.targetId === tab.targetId && text(reason) &&
        (batch.mode !== 'selection' || Date.now() < batch.deadline),
      '原暂停记录或专用首页绑定不符'
    );
    delete batch.pause;
    return;
  }
  if (op === 'pause') {
    check(text(reason), '记录停机原因');
    check(!batch.pause && !sharedPauses(ledger).length, '全局暂停');
    batch.pause = reason;
    return;
  }
  if (plan.action === 'paused') {
    // Settle pre-existing work only. No new request, page or review.
    check(plan.failure && plan.reason === plan.failure.reason &&
      (op !== 'receive' || !discoveryStop(batch, ledger)) &&
      ['receive', 'unavailable', 'release'].includes(op) && !sharedPauses(ledger).length, '全局暂停');
  }
  if (op === 'register') {
    check(plan.action === 'report', '仍有可执行工作、在途请求或未释放的页面');
    const costs = spending(batch, ledger, plan.reads, projected.cards);
    batch.final = register(db, batch, report(batch, projected, at), input.artifact, at);
    batch.final.spending = costs;
    if (plan.assistance.length) batch.unapplied = plan.assistance;
    delete batch.decisions;
    const accepted = new Set(batch.final.cards.map((card) => card.asin));
    for (const [id, member] of Object.entries(batch.members)) {
      const item = batch.list.items[id];
      if (accepted.has(id)) item.status = 'registered';
      else if (!member.done && !member.wait) item.status = 'waiting';
    }
    batch.browser = null;
    return;
  }
  if (op === 'preview') {
    check(projected.cards.length, '没有有效预览');
    if (batch.mode === 'selection' || input.artifact)
      check(input.artifact === digest(report(batch, projected, at)), '可见报告已更新');
    return;
  }
  if (op === 'close') {
    check(!batch.closeReason && at < batch.deadline && text(reason), '请明确提前收口原因');
    batch.closeReason = reason;
    batch.unexaminedAtClose = { opportunities: plan.supply.available, first: plan.first, locations: plan.locations.length };
    return;
  }
  check(
    !['settle', 'report'].includes(plan.action) || ['receive', 'unavailable', 'release', 'withdraw'].includes(op) ||
      (op === 'answer' && input.answer?.correct && at < batch.deadline),
    '到时或已够数，停派'
  );
  const member = batch.members[asin];
  if (['observe', 'prepare', 'dependency', 'fbm', 'directions', 'screen', 'prepareUses', 'confirmUses'].includes(op))
    check(plan.supply.discovery, '本批尚未启动发现或已停止扩搜');
  if (['observe', 'prepare', 'receive', 'unavailable'].includes(op)) intake(batch, ledger, input, at, plan);
  else if (op === 'dependency') {
    check(
      ['2:shop', '3:B', '3:C'].includes(input.name) && text(reason) && unstarted(batch.first[input.name]),
      '缺前提的入口不符'
    );
    batch.first[input.name] = 'missing_prerequisite';
  } else if (op === 'fbm') {
    const rows = fbmLeads(
      Object.values(batch.list.items)
        .filter((item) => item.day === batch.asOf && (!batch.rules.onlyNew || item.first === batch.id))
        .map((item) => item.row)
    );
    check((unstarted(batch.first['3:C']) || batch.first['3:C'] === 'missing_prerequisite') && rows.length, '需已有明确 FBM 证据');
    batch.first['3:C'] = 'reused';
  } else if (op === 'directions') {
    const route = input.route;
    check(
      !batch.plans[route] && batch.external[route]?.length === externalStart(route, batch.round).length,
      '本轮来源不完整或已选'
    );
    const currentReceipt = (id, tool) => {
      const row = receipt(ledger, id, tool);
      check(row.ref.day === batch.asOf, '不能沿用其他日期的反查资料');
      return row;
    };
    const plan = directions(batch.external[route], input.choices, {
      month: input.month,
      metrics: (input.metrics ?? []).map((id) => currentReceipt(id, 'keyword_batch_info')),
      findProduct: (request) => {
        const result = lookup(ledger, { ...request, day: batch.asOf });
        if (result.status === 'reuse') return currentReceipt(result.id, request.tool);
      },
    });
    for (const page of plan.reused) {
      const { request, ref } = page;
      const key = requestKey(request);
      const previous = batch.attempts.find((t) => t.key === key);
      const reused = { key, request, at, product: page.idea.keyword };
      acceptPage(batch, ledger, reused, { id: ref.id }, input, at);
      if (previous) (previous.reusedBy ??= []).push(route);
      else batch.attempts.push(reused);
    }
    plan.reused = plan.reused.map(({ idea, ref, status }) => ({ idea, ref, status }));
    batch.plans[route] = plan;
  } else if (op === 'screen') {
    const plan = batch.plans[5];
    check(plan?.needsChoice, '未到批量词预筛步骤');
    const selected = plan.requests.map((request) => batch.attempts.find((t) => t.key === requestKey(request)));
    if (input.unavailable) {
      check(
        text(reason) &&
          selected.every(Boolean) &&
          !selected.some((t) => t.status === 'requested') &&
          selected.some((t) => !t.ref?.id || ['unusable', 'failed'].includes(t.status)),
        '需注明批量词表缺失依据'
      );
      batch.plans[5] = { ...plan, needsChoice: false, requests: [], blocked: reason };
      return;
    }
    const readings = selected.map((t) => receipt(ledger, t?.ref?.id, 'keyword_batch_info'));
    check(
      readings.every((r) => r.ref.day === batch.asOf),
      '词表日期不符'
    );
    batch.plans[5] = selectDirections(plan, input.choices, readings);
  } else if (['offerPage', 'prepareOffers', 'receiveOffers'].includes(op)) {
    const task = plan.tasks.find((t) => t.asin === asin);
    check(task?.step === 'sourcing' && !['stop_prohibited', 'check_access'].includes(task.next) &&
      task.question === input.cardQuestion, '缺当版货源查看任务');
    const card = get(db, task.id, ledger);
    const pages = card.offerPages ?? [];
    if (op === 'receiveOffers') {
      const task = batch.decisions?.[input.request];
      check(task?.input.spec_sha256 === digest(card.spec), '货源辅助不属于当前套装');
      receivedOffers(ledger, task, pages.find((page) => page.key === task.page), input.ref);
      delete batch.decisions[input.request];
    } else {
      const { order, page } = planOffers(card, input, op === 'prepareOffers');
      if (batch.mode === 'selection' || page.ref) original(root, page.ref, true);
      if (!pages.some((p) => p.key === page.key)) pages.push(page);
      if (order) {
        for (const request of plan.assistance) {
          const prior = batch.decisions[request.key];
          if (prior.input.spec_sha256 === order.input.spec_sha256 &&
              ['pending_recovery', 'in_progress'].includes(request.status))
            throw Error('当前套装已有请求在途或费用待核，不得重组或重发');
        }
        (batch.decisions ??= {})[order.logicalRequestId] = order;
      }
    }
    saveOffers(db, card.id, pages);
  } else if (op === 'prepareUses') {
    const { needed } = shopInquiry(batch, ledger);
    const requested = new Set(input.keys);
    const entries = needed.filter(({ key }) => requested.has(key));
    check(entries.length && entries.length === requested.size, '只可核影响本轮店铺资格的未明用途');
    const requests = new Set(entries.map(({ key }) => batch.list.classes[key]?.request).filter(Boolean));
    const task = requests.size ? batch.list.prepared?.[[...requests][0]] : classify(entries, input.uses);
    check(task && requests.size <= 1 && (!requests.size || entries.every(({ key }) =>
      batch.list.classes[key]?.request === task.logicalRequestId)), '已登记用途须单独接续原请求');
    batch.decisions ??= {};
    batch.decisions[task.logicalRequestId] = task;
    (batch.list.prepared ??= {})[task.logicalRequestId] = task;
    for (const { key } of entries) batch.list.classes[key] = { status: 'prepared', request: task.logicalRequestId };
  } else if (op === 'classify') {
    const task = batch.decisions?.[input.request];
    check(task?.task === 'lean-use' && text(input.ref), '请指定本批归类及原回执编号');
    for (const { key, use, ref } of readDecision(ledger, task, input.ref)) {
      check(batch.list.classes[key]?.request === input.request, '不属于本次归类');
      const { confirmed } = batch.list.classes[key];
      batch.list.classes[key] = { use, ref, confirmed };
    }
    delete batch.decisions[input.request];
    delete batch.list.prepared[input.request];
  } else if (op === 'confirmUses') {
    confirmUses(batch, ledger, input.entries);
  } else if (op === 'compare') {
    check(plan.choices?.length, '须先核验待交付商品或等待空位');
    check(input.display === plan.display, '请先查看本次完整比较名单');
    const selected = compare(batch.list, scope(batch), { ...input, at, slots: plan.slots });
    for (const item of selected) {
      const { row, key, sources } = item;
      batch.members[row.asin] = { row, key, sources, last: at, previous: item.previous, change: item.change,
        distinct: input.distinct?.[row.asin] };
    }
  } else if (op === 'reconsider') {
    const item = batch.list.items[asin];
    check(reconsiderable(batch.list, item) &&
      (!member || item.status === 'ended' || member.done?.startsWith('pending_')), '须为待证项或可纠正的原结论');
    checkRepresentative(batch, item, ledger);
    attachChange(batch, item, input, ledger, root, at);
    if (member) {
      check(plan.slots > 0, '尚无空位');
      const prior = get(db, member.id, ledger);
      const correct = ['pending_price', 'below_price'].includes(member.done) ? 'pricing' : 'sourcing';
      submit(db, ledger, { id: member.id, question: current(prior).question, correct, reason: item.change.reason },
        root, batch.id, at);
      delete member.done;
      delete member.lead;
      Object.assign(member, { previous: item.previous, change: item.change, last: at });
      item.status = 'active';
      return correct;
    }
    item.status = 'waiting';
  } else if (op === 'refill') {
    check(plan.supply.canRefill && !batch.exhausted && text(reason), '同一缺口不得重复补量');
    batch.refill = { used: true, threshold: 2 * plan.supply.remaining, round: 'gap-' + batch.revision };
  } else if (op === 'exhausted') {
    check(
      !plan.first.length &&
        !plan.locations.length &&
        !plan.pendingRequests.length && !batch.browser && !plan.tasks.length && !plan.supply.available &&
        text(reason),
      '首查或在途请求尚未收口'
    );
    batch.exhausted = reason;
  } else {
    check(
      member && !member.done && !batch.list.items[asin]?.exclusion && !batch.list.items[asin]?.hold,
      '未选中或已结束'
    );
    const item = batch.list.items[asin];
    const state = member.id && get(db, member.id, ledger);
    if (op === 'identify') {
      check(!state && !member.wait, '已绑定调查对象或暂缓');
      check(!item.hold && !stopped(stops(batch, ledger), asin, item.key, input.match), '命中交付、冻结或淘汰记录');
      check(!input.match, '历史身份不存在');
      member.sources = item.sources;
      const origin = originIds(item, batch.asOf);
      const fresh = plan.reads.find((r) => r.asin === asin && r.step === 'refresh' && r.status === 'completed');
      if (fresh) {
        const raw = receipt(ledger, fresh.id, 'asin_list');
        check(raw.ref.day === batch.asOf && raw.params.asins?.length === 1 && raw.params.asins[0] === asin &&
          raw.body.dataMode === 'NEAR_30_DAYS', '当天认款的原件与目标不符');
        if (!origin.includes(fresh.id)) origin.unshift(fresh.id);
      }
      const version = db.prepare(`SELECT coalesce(max(json_extract(state,'$.version')),0)+1 version
        FROM cases WHERE id GLOB ?`).get(asin + '-v*').version;
      check(input.version == null || input.version === version, '不能复用旧版商品');
      const card = begin(db, ledger, { asin, pages: input.pages, origin, version });
      check(card.asOf === batch.asOf && card.revision === 1 && !card.batch && !card.frozen, '不能复用过期或冻结卡');
      check(eligible(batch.rules, card.target), '本期目标不满足当批限制');
      if (item.day !== batch.asOf) {
        check(purchase(card.target), '当天目标缺少有效售价或购买证据');
        item.row = member.row = card.target;
        item.day = batch.asOf;
        if (card.origin) item.sources.push({ ref: card.origin, at, page: digest([batch.id, card.origin.hash]) });
      }
      if (item.row.conversion?.ref?.day === batch.asOf) card.target.conversion = item.row.conversion;
      db.prepare('UPDATE cases SET state=? WHERE id=?').run(
        JSON.stringify({ ...card, batch: batch.id, mode: batch.mode }),
        card.id
      );
      member.id = card.id;
    } else if (op === 'answer') {
      check(!member.wait && member.id && member.id === input.answer.id, '不属于当前调查');
      if (state.step === 'sourcing' && !input.answer.correct)
        checkWindow(batch, state, input.answer, root, input.binding);
      const fx = input.answer.terms?.fx;
      if (['pricing', 'sourcing'].includes(state.step) && fx) {
        check(!batch.fx || digest(batch.fx) === digest(fx), '本批汇率或依据不一致');
        batch.fx = fx;
      }
      const next = submit(db, ledger, input.answer, root, batch.id, at, { reads: plan.reads, attempts: batch.attempts });
      member.id = next.id;
      if (batch.browser?.asin === asin) batch.browser = null;
      if (next.step === 'preview') item.status = 'preview';
      else if (item.status === 'preview') item.status = 'active';
      if (next.step === 'closed') {
        member.done = next.outcome;
        if (next.outcome === 'pending_value') member.lead = {
          buyerNeed: next.spec.buyerNeed,
          reason: next.missing.join('、'),
          scenarios: next.scenarios.map(({ saleUsd, margin, applicable }, index) =>
            ({ kind: next.prices.options[index].kind, saleUsd, margin, applicable: applicable !== false })),
        };
        const deferred = next.outcome?.startsWith('pending_');
        if (deferred) defer(batch, member, item, next.outcome, next.missing.join('、') || next.outcome, next);
        else {
          defer(batch, member, item, next.outcome, undefined, next);
          item.status = 'ended';
          batch.list.groups[item.key].closed = next.outcome;
        }
      } else if (
        (next.step === 'research' && !eligible({ ...batch.rules, only: false }, member.row, next)) ||
        (next.step === 'blind' && !eligible(batch.rules, member.row, next))
      ) {
        member.done = 'batch_requirements';
        item.status = 'waiting';
      }
    } else if (op === 'take') {
      check(!member.wait, '暂缓中');
      batch.browser = take(batch, state, input.binding, input);
      if (state.offerPages) saveOffers(db, state.id, state.offerPages);
    } else if (op === 'release') {
      check(batch.browser?.asin === asin, '窗口归属不符');
      batch.browser = null;
    } else if (op === 'wait' || op === 'finish' || op === 'withdraw') {
      check(text(reason) && batch.browser?.asin !== asin, '需释放页面并注明原因');
      check(!member.wait && (op !== 'withdraw' || state?.step === 'preview'), '只能撤回当前预览');
      if (op === 'finish') {
        check(!state || state.step === 'closed', '必须先核准结论');
        member.done = reason;
        item.status = 'waiting';
      } else {
        check(op === 'withdraw' || (state?.step !== 'preview' && text(input.resumeWhen)),
          '缺证须写明恢复条件，已审项请撤回');
        member.wait = reason;
        member.resumeWhen = input.resumeWhen;
        member.withdrawn = op === 'withdraw';
        defer(batch, member, item, reason, input.resumeWhen, state);
      }
    } else if (op === 'resume' || op === 'restore') {
      check(member.wait && plan.slots > 0, '未暂缓或尚无空位');
      checkRepresentative(batch, item, ledger);
      if (op === 'resume') {
        check(!member.withdrawn, '预览恢复需核同一版本');
        attachChange(batch, item, input, ledger, root, at);
        member.change = item.change;
        member.previous = item.previous;
        if (!member.id) member.row = item.row;
      } else check(member.withdrawn && text(reason) && state?.step === 'preview', '只能恢复原版核验预览');
      delete member.wait;
      delete member.withdrawn;
      delete member.resumeWhen;
      item.status = op === 'restore' ? 'preview' : 'active';
      if (op === 'restore') check(collect(batch, db, ledger, root, at).cards.some((c) => c.id === state.id),
        '原签审或证据已失效');
    } else throw Error('不支持此操作');
    member.last = at;
  }
}

function readPool(db, batch) {
  if (batch?.list) return batch.list;
  const row = db.prepare(batch?.continuing
    ? 'SELECT state FROM continuing_pool WHERE singleton=1'
    : 'SELECT state FROM candidate_pool WHERE singleton=1').get();
  return row ? JSON.parse(row.state) : pool();
}

function savePool(db, batch, list) {
  db.prepare(batch.continuing
    ? 'INSERT OR REPLACE INTO continuing_pool VALUES (1,?)'
    : 'INSERT OR REPLACE INTO candidate_pool VALUES (1,?)').run(JSON.stringify(list));
}

function continuePool(db, previous, batch) {
  if (!previous.freshAfter) {
    if (previous.continuing) batch.continuing = true;
    return readPool(db, previous);
  }
  // The original singleton belongs to the paused run. All subsequent
  // ordinary runs share one active row in this same progress database.
  batch.continuing = true;
  db.exec('CREATE TABLE IF NOT EXISTS continuing_pool (singleton INTEGER PRIMARY KEY CHECK(singleton=1), state TEXT NOT NULL)');
  return inheritedPool(readPool(db), previous.list, previous.priorInvestigations);
}

// A new owner grant may leave one expired, challenged run intact. Its pool,
// receipts and questions remain readable. No authorization to resume it.
export function freshStart(previous, config, grant, reads) {
  const last = previous?.events.at(-1);
  const after = grant?.freshAfter;
  check(
    previous?.mode === 'selection' && !previous.final && !previous.aborted && !requiredStop(reads) &&
      !previous.browser && !previous.firstVisible &&
      previous.id !== config.id && previous.deadline <= config.started &&
      previous.pause?.startsWith('CAPTCHA_PAUSED · 1688 ') &&
      last?.op === 'pause' && last.reason === previous.pause &&
      after?.question === question(previous) && after.pauseHash === digest(previous.pause) &&
      after.batch === config.id && grant.batch === config.id && grant.check?.() === true &&
      config.rules?.onlyNew === true && config.deadline - config.started <= 120 * 60_000 &&
      config.target === 5 && config.slots <= 3 &&
      ![...previous.attempts, ...reads].some((r) => ['requested', 'held'].includes(r.status)),
    '新批授权、原暂停、期限或在途请求未核准'
  );
  return {
    freshAfter: { question: after.question, pauseHash: after.pauseHash, batch: config.id },
    priorInvestigations: Object.keys(previous.members),
    list: pool(),
  };
}

// An authorization is supplied separately by the host, never by CLI JSON.
// Replay and production have disjoint state, while the ledger stays shared.
export function authorize(db, ledger, batch, grant) {
  check(
    grant?.mode === 'authorized' &&
      !grant.fixture &&
      grant.batch === batch.id &&
      grant.day === batch.asOf &&
      grant.target === batch.target &&
      grant.slots === batch.slots &&
      grant.deadline === batch.deadline &&
      (!batch.freshAfter || digest(grant.freshAfter ?? {}) === digest(batch.freshAfter)) &&
      digest(grant.rules ?? {}) === digest(batch.rules ?? {}) &&
      grant.check?.() === true,
    '缺本批授权或权限已变化'
  );
  check(
    db.location() &&
      ledger?.location() &&
      realpathSync(db.location()) === activeFile &&
      realpathSync(ledger.location()) === realpathSync(ledgerFile()),
    '正式进度或共享账本位置不符'
  );
}

// Capture no authorization result. Re-read the live batch each time a
// transport leaves a queue, including during quota checks and model calls.
export function dispatchGrant(db, ledger, grant, asin, cardQuestion) {
  const checkNow = () => {
    const stored = db.prepare('SELECT state FROM rehearsals WHERE id=?').get(grant.batch);
    if (!stored) return false;
    const batch = JSON.parse(stored.state);
    if (batch.mode === 'selection') authorize(db, ledger, batch, grant);
    else if (!grant.fixture || ledger.location() || grant.check?.() !== true) return false;
    if (
      batch.pause ||
      batch.final ||
      batch.closeReason ||
      Date.now() >= batch.deadline ||
      Date.now() >= grant.deadline ||
      batch.asOf !== grant.day ||
      sharedPauses(ledger).length ||
      requiredStop(cardReads(batch, db, ledger, true), batch, ledger)
    )
      return false;
    if (Object.keys(batch.publication ?? {}).length >= batch.target) {
      batch.list = readPool(db, batch);
      if (collect(batch, db, ledger, localRoot, Date.now(), true).cards.length >= batch.target) return false;
    }
    if (asin) {
      const member = batch.members[asin];
      if (!member || member.done || member.wait) return false;
      const item = readPool(db, batch).items[asin];
      if (!item || item.hold || item.exclusion) return false;
      if (!member.id) return cardQuestion === refreshKey(batch, member) && !originIds(item, batch.asOf).length;
      if (cardQuestion && current(get(db, member.id, ledger)).question !== cardQuestion) return false;
    }
    return true;
  };
  check(checkNow(), '批次、许可或问题不符，已停止派发');
  // The guarded reservation is the only reliable indication of new spend.
  // Keep its opaque identity before send, independently of case revisions.
  const reserved = (attempt, provider, step) => {
    const result = db.prepare(`UPDATE rehearsals SET state=json_insert(state,'$.dispatches[#]',json(?))
      WHERE id=? AND state->'$.final' IS NULL AND json_type(state,'$.dispatches')='array'`)
      .run(JSON.stringify({ attempt, provider, step, asin }), grant.batch);
    if (!result.changes) throw Object.assign(Error('未能关联本批预留，停止派发'), { not_dispatched: true });
  };
  return { ...grant, check: checkNow, reserved };
}

export function openBatch(db, config, ledger, grant) {
  const mode = grant ? 'selection' : 'replay';
  if (grant) {
    authorize(db, ledger, config, grant);
    config = { ...config, started: Date.now() };
    check(!sharedPauses(ledger).length, '全局暂停');
  } else check(!db.location() || realpathSync(db.location()) !== activeFile, '回放不能写入正式进度库');
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db.prepare('SELECT state FROM rehearsals WHERE id=?').get(config.id);
    if (existing) {
      const saved = JSON.parse(existing.state);
      check(saved.mode === mode, '批次模式冲突');
      if (grant) authorize(db, ledger, saved, grant);
      db.exec('COMMIT');
      return saved;
    }
    const prior = db.prepare("SELECT json_remove(state,'$.final.cards') state FROM rehearsals ORDER BY rowid DESC LIMIT 1").get();
    const previous = prior && JSON.parse(prior.state);
    const fresh = grant?.freshAfter &&
      freshStart(previous, config, grant, previous ? cardReads(previous, db, ledger) : []);
    if (previous?.aborted) {
      check(grant && !grant.closeStopped && !grant.freshAfter && previous.mode === 'selection' &&
        previous.id !== config.id && previous.events.at(-1)?.op === 'closeStopped', '须另获独立新批授权');
      previous.list = readPool(db, previous);
      const plan = schedule(previous, db, config.started, collect(previous, db, ledger, localRoot),
        sharedPauses(ledger), cardReads(previous, db, ledger), ledger);
      checkStopped(previous, plan, ledger, previous.aborted.receipt);
    } else check(!previous || fresh || previous.final?.registered, '请先接续当前回放');
    const startedLast = previous?.attempts.some((t) => t.request.route === 4);
    const round = (previous?.round ?? 1) + Number(!!startedLast);
    const { list, ...batch } = rehearsal({ ...config, round });
    batch.mode = mode;
    batch.salesWindows = salesWindows(db, mode);
    batch.delivered = registeredStops(db).map(({ kit, ...row }) => row);
    if (fresh) Object.assign(batch, fresh);
    else if (previous) {
      const source = continuePool(db, previous, batch);
      // Regroup only unsent work. Recorded requests retain their exact key.
      for (const [key, task] of Object.entries(source.prepared ?? {})) {
        if (!ledger || ledger.prepare('SELECT 1 FROM openai_request_ledger WHERE logical_request_id=?').get(key)) continue;
        for (const entry of task.request.input[0].content.at(-1).data.entries) {
          if (source.classes[entry.key]?.request === key) {
            const { confirmed } = source.classes[entry.key];
            source.classes[entry.key] = confirmed ? { confirmed } : { status: 'needed', input: entry.input };
          }
        }
        delete source.prepared[key];
      }
      for (const [asin, member] of Object.entries(previous.members)) {
        const item = source.items[asin];
        if (!item || item.status === 'registered') continue;
        if (member.wait || member.done?.startsWith('pending_')) {
          item.status = 'blocked';
          item.previous ??= { batch: previous.id, id: member.id, reason: member.wait ?? member.done,
            resumeWhen: member.resumeWhen, seen: item.sources.map((s) => s.ref.hash) };
        } else if (item.status === 'active' || item.status === 'preview') item.status = 'waiting';
      }
      applyStops(source, ledger ? stops(batch, ledger) : batch.delivered);
      savePool(db, batch, source);
    }
    db.prepare('INSERT INTO rehearsals VALUES (?,?)').run(batch.id, JSON.stringify(batch));
    db.exec('COMMIT');
    return batch;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// The reader never schedules work. Frozen reports are self-contained.
// An unchanged active card can reuse its last checked pictures on this
// listener only. Explicit reports and registration always read the bytes.
export function displayReport(db, id, previous, ledger, at = Date.now(), root = localRoot) {
  db.exec('BEGIN');
  try {
    const row = db.prepare('SELECT state FROM rehearsals WHERE id=?').get(id);
    check(row, '未知批次');
    const batch = JSON.parse(row.state);
    if (batch.final?.registered) return batch.final;
    batch.list = readPool(db, batch);
    using original = ledger ? null : sharedLedger();
    const data = collect(batch, db, ledger ?? original, root, at, false,
      previous?.batch === id && !previous.registered ? previous.cards : undefined);
    const failure = requiredStop(cardReads(batch, db, ledger ?? original, true), batch, ledger ?? original);
    return report(batch, data, at, failure);
  } finally {
    db.exec('ROLLBACK');
  }
}

// Ordinary progress excludes previous pages, full source data and image
// payloads. Only an explicitly verified report can supply a registration hash.
export function summarize(result) {
  const { report, attempts, decisions, result: registered, plans, sources, reads, compact, deferred, ...status } = result;
  const { cards, unfinished, ...counts } = report;
  const selected = cards.map(({ id, version, asin, score, risk }) => ({ id, version, asin, score: score.lower, risk }));
  const pages = compact ? attempts.slice(-1) : attempts;
  return {
    ...status,
    choices: status.choices && slate(status.choices),
    deferred: compact ? deferred?.length : deferred,
    changes: compact ? deferred?.filter((item) => item.update)
      .map(({ asin, reason, resumeWhen, update }) => ({ asin, reason, resumeWhen, ...update })) : undefined,
    reads: compact ? reads?.length : reads,
    pages: attempts.length,
    attempts: pages.map(({ key, request, ref, status, observed, qualified, nextCursor, issues, independent, identity }) =>
      ({ key, route: request.route, group: request.group, source: request.source, tool: request.tool, ref,
        status, observed, qualified, nextCursor, issues, independent, identity })),
    prepared: Object.keys(decisions ?? {}),
    report: { ...counts, cards: selected, unfinished: compact ? unfinished?.length : unfinished,
      artifact: compact ? undefined : digest(report) },
  };
}

export function batchStatus(db, ledger, id, input, at = Date.now(), root = localRoot, grant, brief = false) {
  db.exec(input ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const saved = db.prepare('SELECT state FROM rehearsals WHERE id=?').get(id);
    check(saved, '未知回放');
    const batch = JSON.parse(saved.state);
    if (batch.mode === 'selection') {
      if (input && !batch.final) authorize(db, ledger, batch, grant);
      at = Date.now();
      root = localRoot;
    }
    if (!batch.final) batch.list = readPool(db, batch);
    const compact = brief && !['preview', 'register', 'restore'].includes(input?.op);
    const read = () => (batch.final ? batch.final : collect(batch, db, ledger, root, at, compact));
    const data = read();
    let refreshed = data;
    const pauses = sharedPauses(ledger);
    const reads = cardReads(batch, db, ledger);
    const plan = schedule(batch, db, at, data, pauses, reads, ledger);
    const hash = input && !batch.final && digest(input);
    if (hash && !batch.events.some((e) => e.hash === hash)) {
      check(matchesQuestion(plan, input), '批次问题已更新');
      const correct = advance(batch, input, db, ledger, plan, data, at, root, grant);
      if (batch.mode === 'selection') at = batch.final?.checkedAt ?? Date.now();
      if (input.op === 'recoverDiscovery') check(at < batch.deadline, '接页已到截止时间，保留暂停');
      const member = batch.members[input.asin];
      batch.events.push({
        at, op: input.op, asin: input.asin, reason: input.reason, hash,
        ...(['recoverTrend', 'recoverDiscovery'].includes(input.op) && { receipt: input.receipt }),
        ...(['receiveOffers', 'classify'].includes(input.op) && { decision: input.ref }),
        ...(input.change && { change: batch.list.items[input.asin]?.change }),
        ...(input.op === 'compare' && {
          display: input.display, shown: input.shown, selected: input.selected, backup: input.backup,
          origins: plan.choices.map(({ sources }) => sources.map(({ route, independent, ref }) =>
            [route, ref.id, independent === true])),
        }),
        step: input.op === 'answer' ? get(db, member.id)?.step : undefined,
        correct: input.op === 'answer' ? input.answer.correct : correct, done: member?.done,
      });
      batch.revision++;
      const stopping = input.op === 'pause' || input.op === 'closeStopped';
      refreshed = stopping || input.op === 'preview' ? data : read();
      if (!batch.final && !stopping) publish(batch, refreshed.cards, at, input.op === 'preview');
      if (!batch.final && !stopping && input.op !== 'refill' && input.op !== 'recover1688') {
        const { previews, available } = inventory(batch, refreshed);
        batch.refill = reserve({
          target: batch.target,
          previews,
          opportunities: available,
          refill: batch.refill,
          before: plan.supply,
          observed: ['observe', 'receive', 'directions'].includes(input.op),
          consumed: member?.id && (member.done || member.wait) && ['answer', 'wait', 'finish'].includes(input.op)
            ? member.key : null,
        }).refill;
      }
      const { list, ...state } = batch;
      if (batch.freshAfter) state.list = list;
      else if (!stopping) savePool(db, batch, list);
      if (batch.final) delete state.delivered;
      db.prepare('UPDATE rehearsals SET state=? WHERE id=?').run(JSON.stringify(state), id);
    }
    const result = input ? schedule(batch, db, at, refreshed, pauses, cardReads(batch, db, ledger), ledger) : plan;
    db.exec('COMMIT');
    return {
      ...result,
      compact: compact && !batch.final,
      report: batch.final ?? report(batch, refreshed, at, result.failure),
      attempts: batch.attempts,
      plans: batch.plans,
      sources: batch.external,
      decisions: batch.decisions,
      fx: batch.fx,
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
