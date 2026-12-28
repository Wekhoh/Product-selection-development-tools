import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { digest, ordinaryPage, discoveryTarget, evidencePages, ledgerFile, spReadStatus } from './receipts.mjs';
import { priceFromOriginals, pricesChanged } from './prices.mjs';
import { investigate, research } from './assessment.mjs';
import { context, audit } from './review.mjs';
import { restrictionFacts } from './fees/evidence.mjs';

export const localRoot = resolve(import.meta.dirname, '../.local/lean');
export const activeFile = resolve(localRoot, 'selection.sqlite');
const replayFile = resolve(localRoot, 'replay.sqlite');

export function viewSelection(selection = true) {
  return new DatabaseSync(selection ? activeFile : replayFile, { readOnly: true, timeout: 5000 });
}

export function progress(file = replayFile) {
  if (file !== ':memory:') {
    const target = resolve(file);
    const managed = target === activeFile || target === replayFile;
    // Live paths always check the actual Git ledger, including hard links.
    // A standalone file needs no checkout. Never initialize it on top of a
    // ledger, a different application or a protected selection path.
    const protectedPaths = managed ? [ledgerFile(), target === activeFile ? replayFile : activeFile]
      : [activeFile, replayFile];
    if (!managed && /[\\/]\.local[\\/]state[\\/]selection\.sqlite$/i.test(target))
      throw Error('进度库不得接管共享账本');
    for (const other of protectedPaths) {
      if (target.toLowerCase() === other.toLowerCase()) throw Error('进度库不得接管受保护的数据库');
      if (!existsSync(target) || !existsSync(other)) continue;
      const a = statSync(target, { bigint: true }), b = statSync(other, { bigint: true });
      if (a.dev === b.dev && a.ino === b.ino) throw Error('进度库与受保护的数据库指向同一文件');
    }
    if (managed) mkdirSync(localRoot, { recursive: true });
    else if (existsSync(target)) {
      using saved = new DatabaseSync(target, { readOnly: true });
      if (saved.prepare(`SELECT 1 FROM sqlite_schema WHERE type='table'
        AND name NOT IN ('rehearsals','candidate_pool','continuing_pool','cases','answers')`).get())
        throw Error('隔离样例不得接管其他库');
    }
  }
  const db = new DatabaseSync(file, { timeout: 5000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS rehearsals (id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS candidate_pool (singleton INTEGER PRIMARY KEY CHECK(singleton=1), state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cases (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS answers (
      question TEXT PRIMARY KEY, decision_hash TEXT NOT NULL, answer TEXT NOT NULL, at TEXT NOT NULL
    );
  `);
  return db;
}

function required(text) {
  if (typeof text !== 'string' || !text.trim()) throw Error('缺少原文或判断依据');
  return text;
}

function marketPages(ledger, pages, day) {
  const originals = pages.map((id) => ordinaryPage(ledger, id));
  const words = new Set(originals.map((p) => p.keyword.trim().toLowerCase()));
  if (words.size !== pages.length || !originals.every((p) => p.ref.day === (day ?? originals[0].ref.day)))
    throw Error('产品词重复或观察日不同');
  return originals;
}

// The same conditions apply when requesting a third page and when accepting
// a page that was already on file. The assistant supplies the semantic gap.
export function checkThirdTerm(state, previous, gap) {
  const unidentified =
    gap?.kind === 'unidentified' && !previous.some((page) => page.rows.some((row) => row.asin === state.asin));
  const unpriced =
    gap?.kind === 'unpriced' &&
    state.priceRetry &&
    !state.prices?.options?.length &&
    !state.prices?.peers?.some((row) => row.usd != null);
  if (previous.length !== 2 || (!unidentified && !unpriced) || !gap.reason?.trim() || !gap.source?.trim())
    throw Error('补第三词须有同类或定价缺口');
}

export function begin(db, ledger, { asin, pages = [], version = 1, origin }) {
  if (!/^[A-Z0-9]{10}$/.test(asin) || !Number.isSafeInteger(version) || version < 1) throw Error('无效子体或规格版本');
  if (!Array.isArray(pages) || pages.length > 2) throw Error('普通首页先用一至两个有出处的产品词');
  const [discovery, ...others] = [origin ?? []].flat().map((id) => discoveryTarget(ledger, id, asin));
  if (others.some(({ ref }) => ref.day !== discovery.ref.day)) throw Error('发现原件观察日不一致');
  const originals = marketPages(ledger, pages, discovery?.ref.day);
  const target = discovery?.row ?? originals.flatMap((p) => p.rows).find((row) => row.asin === asin);
  if (!target?.title) throw Error('找不到同期目标子体');
  const id = asin + '-v' + version;
  const state = {
    id,
    mode: 'replay',
    author: context(),
    asin,
    version,
    revision: 1,
    step: 'spec',
    origin: discovery?.ref,
    ...(others.length && { otherOrigins: others.map(({ ref }) => ref) }),
    asOf: discovery?.ref.day ?? originals[0].ref.day,
    pages: originals.map((page) => page.ref),
    target,
    missing: ['核准零售套装'],
    delivered: false,
  };
  const prior = get(db, id);
  if (prior) {
    const refs = (s) => digest([s.pages, s.origin, s.otherOrigins ?? []]);
    if (refs(prior) !== refs(state)) throw Error('该版已绑定不同原件');
    return prior;
  }
  db.prepare('INSERT INTO cases VALUES (?,?,?)').run(id, state.revision, JSON.stringify(state));
  return state;
}

export function get(db, id, ledger) {
  const row = db.prepare('SELECT state FROM cases WHERE id=?').get(id);
  let state = row ? JSON.parse(row.state) : null;
  if (!ledger || !state || state.frozen || state.superseded) return state;
  if (pricesChanged(ledger, state)) state = updatedPrices(ledger, state);
  if (state.reads?.length) {
    const settled = ledger.prepare(`SELECT rowid id,status,payload_sha256 hash,billing_status billing
      FROM api_request_ledger WHERE rowid=? AND status NOT IN ('reserved','in_flight')`);
    const rows = state.reads.map((entry) => settled.get(entry.id)).filter(Boolean);
    if (rows.length) Object.defineProperty(state, 'settled', { value: digest(rows) });
    const access = state.reads.findLast((e) => e.restrictions && rows.some((r) => r.id === e.id));
    if (access) {
      // Status is also the recovery path. Never inherit an earlier clearance
      // or throw away the case just because this read has no usable result.
      try {
        state.access = restrictionFacts(ledger, state.asin, access.id, state.asOf) ?? { status: 'no_result' };
        state.terms = { ...state.terms, restrictions: access.id };
      } catch {
        const status = spReadStatus(ledger, access.id);
        state.access = { status: status === 'completed' ? 'held' : status, receipt: access.id };
      }
    }
  }
  return state;
}

export function accessReady(card) {
  const status = card.access?.status ?? card.facts?.restriction?.status;
  return status ? ['brand_only', 'clear'].includes(status) : card.mode !== 'selection';
}

function updatedPrices(ledger, state) {
  // Project the latest evidence without writing on a status read. The next
  // accepted answer persists the correction and reuses the same quotes.
  const records = Object.fromEntries(
    [state.prices.target, ...state.prices.peers].filter((p) => p?.ref).map((p) => [p.asin, p.ref.id])
  );
  const prices = reprice(ledger, state, state.comparison, records, state.clearance);
  const step = prices.status === 'qualified' ? 'sourcing' : 'pricing';
  return { ...state, ...resetAssessment(step, '新增历史价，重核停查条件'), prices, priceGaps: {} };
}

export function current(state) {
  // A question belongs to one card. Another product advancing cannot make it
  // stale, but a receipt settling without a step or revision change can.
  const basis = digest([state.origin, state.otherOrigins, state.pages, state.target, state.spec,
    state.prices, state.facts, state.supply, state.score, state.review, state.access, state.settled,
    state.offerPages?.map((p) => p.key)]);
  return {
    ...state,
    question: state.frozen || state.superseded ? null : [state.id, state.revision, state.step, basis].join('/'),
    authority: state.mode === 'selection' ? 'batch' : 'offline',
    pendingRequests: [],
    goal: state.batch ?? '历史单款回放',
    deadline: null,
  };
}

function evidenceRows(ledger, state) {
  const rows = new Map();
  const { discoveries, pages } = evidencePages(ledger, state);
  for (const page of [...discoveries, ...pages]) {
    for (const row of page.rows) {
      const saved = rows.get(row.asin);
      if (!saved) rows.set(row.asin, row);
      else if (saved.parent === row.parent || !saved.parent || !row.parent)
        rows.set(row.asin, { ...row, ...saved, clearance: row.clearance === true || saved.clearance === true });
    }
  }
  return rows;
}

function choose(row, choice) {
  if (!row || !row.title?.includes(required(choice.text))) throw Error('选项与原文不符');
  required(choice.reason);
  return row;
}

function reprice(ledger, state, comparison, records, clearance, rows = evidenceRows(ledger, state)) {
  const peers = comparison.map((p) => {
    const row = choose(rows.get(p.asin), p);
    return { ...row, clearance: row.clearance === true || p.clearance === true };
  });
  if (peers.some((p) => p.asin === state.asin) || new Set(peers.map((p) => p.asin)).size !== peers.length)
    throw Error('参照子体重复');
  const target = {
    ...state.target,
    ...rows.get(state.asin),
    clearance: clearance === true || rows.get(state.asin)?.clearance === true,
  };
  return priceFromOriginals(ledger, target, peers, state.asOf, records, state.reads);
}

function resetAssessment(step, reason) {
  const reset = {
    step,
    review: null,
    risk: null,
    score: null,
    missing: [reason],
    checks: null,
    refs: [],
    evidenceRefs: null,
    judgements: null,
    outcome: null,
    rescue: null,
    scopeConfirmed: false,
  };
  if (step !== 'research') Object.assign(reset, { supply: null, bounds: null, scenarios: [], facts: null });
  if (step === 'pricing') Object.assign(reset, { prices: null, priceGaps: {} });
  return reset;
}

function step(state, answer, ledger, root) {
  const id = answer.terms?.restrictions;
  if (id != null && id !== state.terms?.restrictions) {
    if (!['spec', 'pricing', 'sourcing'].includes(state.step) || state.reads?.some((r) => r.restrictions))
      throw Error('准入结论须使用已登记的本款原件');
    const access = restrictionFacts(ledger, state.asin, id, state.asOf) ?? { status: 'no_result' };
    state = { ...state, access, terms: { ...state.terms, restrictions: id } };
  }
  if (state.access?.status === 'prohibited')
    return { access: state.access, terms: state.terms, step: 'closed', outcome: 'prohibited', missing: [] };
  if (state.access && Object.hasOwn(answer.terms ?? {}, 'restrictions') && id == null)
    throw Error('不能取消已核的商品准入依据');
  if (state.pendingComparison && state.step === 'sourcing' && answer.pages?.length) {
    if (answer.quotes || answer.material) throw Error('先补可比售价，再核采购原件');
    state = { ...state, step: 'pricing' };
  }
  const result = advance(state, answer, ledger, root);
  if (state.access) {
    result.access = state.access;
    result.terms ??= state.terms;
  }
  return result;
}

function advance(state, answer, ledger, root) {
  if (answer.correct) {
    if (!state.spec || !['pricing', 'sourcing', 'research'].includes(answer.correct) || !required(answer.reason))
      throw Error('纠正范围无效');
    if (
      (answer.correct === 'sourcing' && state.prices?.status !== 'qualified') ||
      (answer.correct === 'research' && state.supply?.action !== 'continue')
    )
      throw Error('未具备重核前提');
    return resetAssessment(answer.correct, answer.reason);
  }
  if (state.step === 'blind' || state.step === 'contrast') return audit(state, answer, ledger, root);
  if (state.step === 'pricing' && answer.pages?.length) {
    const ids = [...state.pages.map((p) => p.id), ...answer.pages];
    const pages = marketPages(ledger, ids, state.asOf);
    if (ids.length > 3) throw Error('产品词用尽');
    if (ids.length === 3) checkThirdTerm(state, pages.slice(0, 2), answer.gap);
    state = { ...state, pages: pages.map((p) => p.ref), extraTerm: answer.gap ?? state.extraTerm };
  }
  const rows = evidenceRows(ledger, state);
  if (state.step === 'spec') {
    choose(rows.get(state.asin), answer);
    const { components } = answer;
    if (
      !components?.length ||
      !components.every((c) => required(c.id) && Number.isInteger(c.perSet) && c.perSet > 0) ||
      new Set(components.map((c) => c.id)).size !== components.length
    )
      throw Error('套装件数无效');
    const spec = { asin: state.asin, version: state.version, description: required(answer.description), components };
    if (answer.catalogCounts) {
      const { items, packages, reason } = answer.catalogCounts;
      spec.catalogCounts = { items, packages, reason: required(reason), text: answer.text };
    }
    return { spec, step: 'pricing', missing: ['分别选定价格与包装参照'] };
  }
  if (state.step === 'pricing') {
    const packaging = answer.packaging.map((p) => choose(rows.get(p.asin), p).asin);
    const clearance = answer.clearance === true || rows.get(state.asin)?.clearance === true;
    const prices = reprice(ledger, state, answer.comparables, answer.records, clearance, rows);
    const pendingComparison = !state.pages.length;
    if (pendingComparison && (prices.temporary || !prices.options.some((p) => p.kind === 'target')))
      throw Error('单边提前找货需可靠的成熟目标价，否则先核普通产品词首页');
    const common = {
      pendingComparison,
      clearance,
      prices,
      packaging,
      packagingChoices: answer.packaging,
      comparison: answer.comparables,
      pages: state.pages,
      extraTerm: state.extraTerm,
      reason: required(answer.reason),
    };
    if (prices.status === 'qualified') {
      if (answer.quotes || answer.material) throw Error('定价步骤不接收采购原件');
      if (answer.terms || state.pendingComparison)
        return { ...common, ...advance({ ...state, ...common, step: 'sourcing' }, answer, ledger, root) };
      const missing = ['核实同一可售套装的正常复购结算'];
      if (pendingComparison) missing.push('补普通产品词首页，核竞品价与包装');
      return { ...common, step: 'sourcing', missing };
    }
    if ([prices.target, ...prices.peers].some((p) => p?.status === 'pending'))
      return { ...common, step: 'pricing', missing: ['等待已登记的历史价'] };
    if (prices.status === 'below') return { ...common, step: 'closed', outcome: 'below_price', missing: [] };
    if (state.priceRetry) return { ...common, step: 'closed', outcome: 'pending_price', missing: ['定价证据不足'] };
    return { ...common, step: 'pricing', priceRetry: true, missing: ['限一次定向补证'] };
  }
  if (state.step === 'sourcing') {
    if (answer.quotes?.length && !accessReady(state)) throw Error('须先核准商品准入');
    const result = investigate(state, answer, ledger, root);
    const { facts } = result;
    const sources = [
      ...(facts.packageRefs ?? [facts.package?.evidence]),
      facts.returnEvidence?.source_id,
      facts.returnEvidence?.missing_leaf_receipt,
      facts.restriction?.evidence,
      ...facts.referral.map((f) => f.evidence),
    ].filter(Boolean);
    if (sources.some((ref) => ref.day !== state.asOf)) throw Error('费用证据与当前观察日不符');
    if (
      result.supply?.selected &&
      (result.window.start.slice(0, 10) !== state.asOf || result.window.end.slice(0, 10) !== state.asOf)
    )
      throw Error('采购观察窗口不符');
    return result;
  }
  if (state.step === 'research') return { ...research(state, answer, ledger), scopeConfirmed: answer.scopeConfirmed };
  throw Error('当前问题不能再回答');
}

export function submit(db, ledger, answer, root = localRoot, batch = null, at = Date.now()) {
  const state = get(db, answer.id, ledger);
  if (!state) throw Error('未知商品');
  if ((state.batch ?? null) !== batch) throw Error('请从所属批次接续');
  const previous = db.prepare('SELECT decision_hash FROM answers WHERE question=?').get(answer.question);
  if (previous?.decision_hash === digest(answer)) return state.superseded ? get(db, state.superseded) : state;
  if (!answer.question || current(state).question !== answer.question || previous) throw Error('问题已变更');
  const replace = answer.correct === 'spec';
  if (replace && (!state.spec || !required(answer.reason))) throw Error('须说明换套装原因');
  // Keep one answer per question. The original factual inputs of the same
  // kit may be carried forward, never the old derived score or signature.
  const pricing = state.step === 'pricing' || (state.pendingComparison && answer.pages?.length);
  const key = pricing ? 'pricingQuestion' : state.step === 'research' ? 'researchQuestion' : null;
  let applied = answer;
  if (answer.reuse) {
    if (!key || !state[key] || answer.correct || answer.reuse !== state[key]) throw Error('不可复用其他阶段或版本');
    const saved = JSON.parse(db.prepare('SELECT answer FROM answers WHERE question=?').get(state[key]).answer);
    if (saved.id !== state.id) throw Error('同版原答不存在');
    applied = { ...saved, ...answer };
    // Extra market pages already belong to the case. Reattaching them would
    // consume another query slot or mix the old observation with the new.
    if (key === 'pricingQuestion' && !answer.pages) delete applied.pages;
  }
  const update = replace ? { superseded: state.asin + '-v' + (state.version + 1) } : step(state, applied, ledger, root);
  if (key && !answer.correct) update[key] = answer.question;
  const result = { ...state, ...update, revision: state.revision + 1 };
  if (update.step === 'preview') result.review.reviewedAt = state.mode === 'selection' ? Date.now() : at;
  if (!['blind', 'contrast'].includes(state.step) || answer.correct)
    result.authors = [...new Set([...(state.authors ?? []), context()].filter(Boolean))];
  db.exec('SAVEPOINT decision');
  try {
    const write = db
      .prepare('UPDATE cases SET state=?,revision=? WHERE id=? AND revision=?')
      .run(JSON.stringify(result), result.revision, result.id, state.revision);
    if (write.changes !== 1) throw Error('问题已变更');
    if (replace) {
      if (get(db, update.superseded)) throw Error('新规格版本已存在');
      const next = {
        id: update.superseded,
        mode: state.mode,
        author: context(),
        authors: result.authors,
        asin: state.asin,
        version: state.version + 1,
        revision: 1,
        step: 'spec',
        asOf: state.asOf,
        batch: state.batch,
        pages: state.pages,
        origin: state.origin,
        otherOrigins: state.otherOrigins,
        target: state.target,
        missing: ['核准新零售套装'],
        delivered: false,
        previous: state.id,
        priceRetry: state.priceRetry,
        extraTerm: state.extraTerm,
        reads: state.reads,
      };
      db.prepare('INSERT INTO cases VALUES (?,?,?)').run(next.id, next.revision, JSON.stringify(next));
    }
    db.prepare('INSERT INTO answers VALUES (?,?,?,?)').run(
      answer.question,
      digest(answer),
      JSON.stringify(applied),
      new Date().toISOString()
    );
    db.exec('RELEASE decision');
    return replace ? get(db, update.superseded) : result;
  } catch (error) {
    db.exec('ROLLBACK TO decision; RELEASE decision');
    throw error;
  }
}
