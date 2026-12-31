import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { digest, discoveryTarget, ledgerFile, readResults } from './receipts.mjs';
import { historyOpened, pricesChanged } from './prices.mjs';
import { attachPages, choose, marketPages, comparisonRows, purchaseGaps, resolveComparisons, reprice, unattachedPages } from './comparison.mjs';
import { investigate, research, assessListing } from './assessment.mjs';
import { context, audit, researchClaims } from './review.mjs';
import { catalogDetails, feeRefs, isUnitCatalog, listingAllowed, ownerMeasurement, restrictionFacts } from './fees/evidence.mjs';
import { evidenceDay } from '../src/utils/dates.mjs';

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

const specQuestion = '按美站实物逐项填 perSet，分清件数和包装数。有目录计数的混合套装或不同口径用 catalogCounts 说明';

function createCase(db, input) {
  const state = { ...input, author: context(), revision: 1, step: 'spec', missing: [specQuestion], delivered: false };
  const saved = JSON.stringify(state);
  db.prepare('INSERT INTO cases VALUES (?,?,?)').run(state.id, state.revision, saved);
  return JSON.parse(saved);
}

export function begin(db, ledger, { asin, pages = [], version = 1, origin }, binding) {
  if (!/^[A-Z0-9]{10}$/.test(asin) || !Number.isSafeInteger(version) || version < 1) throw Error('无效子体或规格版本');
  if (!Array.isArray(pages) || pages.length > 2) throw Error('普通首页先用一至两个有出处的产品词');
  const [discovery, ...others] = [origin ?? []].flat().map((id) => discoveryTarget(ledger, id, asin));
  if (others.some(({ ref }) => ref.day !== discovery.ref.day)) throw Error('发现原件观察日不一致');
  const originals = marketPages(ledger, pages, discovery?.ref.day);
  const target = discovery?.row ?? originals.flatMap((p) => p.rows).find((row) => row.asin === asin);
  if (!target?.title) throw Error('找不到同期目标子体');
  const id = asin + '-v' + version;
  const day = discovery?.ref.day ?? originals[0].ref.day;
  const conversion = binding?.conversion;
  const state = {
    id, asin, version,
    mode: binding?.mode ?? 'replay',
    ...(binding && { batch: binding.batch }),
    origin: discovery?.ref,
    ...(others.length && { otherOrigins: others.map(({ ref }) => ref) }),
    asOf: day,
    pages: originals.map((page) => page.ref),
    target: conversion?.ref?.day === day ? { ...target, conversion } : target,
  };
  // The batch allocates the next unused version in its write transaction.
  const prior = !binding && get(db, id);
  if (prior) {
    const refs = (s) => digest([s.pages, s.origin, s.otherOrigins ?? []]);
    if (refs(prior) !== refs(state)) throw Error('该版已绑定不同原件');
    return prior;
  }
  return createCase(db, state);
}

export function get(db, id, ledger) {
  const row = db.prepare('SELECT state FROM cases WHERE id=?').get(id);
  return resolveCard(row ? JSON.parse(row.state) : null, ledger);
}

// One snapshot per decision. A queued dispatch and a post-write projection
// always start again. Stop checks need the links, not all the case evidence.
export function caseStates(db, batch, linksOnly = false, focus = null) {
  const ids = Object.values(batch.members).map(m => m.id).filter(Boolean);
  if (!ids.length || batch.final) return new Map();
  const rows = db.prepare(`SELECT id, CASE WHEN ? AND id IS NOT ? THEN json_object('reads', state->'$.reads') ELSE state END raw
    FROM cases WHERE id IN (SELECT value FROM json_each(?))`).all(+linksOnly, focus, JSON.stringify(ids));
  return new Map(rows.map(({ id, raw }) => [id, JSON.parse(raw)]));
}

export function resolveCard(state, ledger, records) {
  if (!ledger || !state || state.frozen || state.superseded) return state;
  state = { ...state };
  records ??= readResults(ledger, (state.reads ?? []).map(r => r.id));
  const extra = state.prices && !state.prices.sif &&
    records.get(state.reads?.find(r => r.tool === 'ops_get_asin_sales_list')?.id);
  const unavailable = state.sifUnavailable && state.step === 'pricing' &&
    state.prices?.status === 'qualified' && state.prices.sifCandidates.length;
  if (unavailable || (extra?.provider === 'sif' && ['completed', 'failed', 'not_sent'].includes(extra.status)) ||
      pricesChanged(ledger, state))
    state = updatedPrices(ledger, state);
  if (state.reads?.length) {
    const receipts = state.reads.map(r => records.get(r.id)?.identity);
    Object.defineProperty(state, 'receipts', { value: receipts });
    const rows = receipts.filter(r => r && !['reserved', 'in_flight'].includes(r.status));
    for (const [index, entry] of state.reads.entries()) {
      const { params, status } = records.get(entry.id) ?? {};
      // An exact reuse adds no new read. Recover its role from the same ledger row.
      if (params && status !== 'requested' && !entry.catalog && !entry.restrictions && isUnitCatalog(params, state.asin))
        state.reads = state.reads.with(index, { ...entry, catalog: true });
    }
    if (rows.length) Object.defineProperty(state, 'settled', { value: digest(rows) });
    const access = state.reads.findLast((e) => e.restrictions && rows.some((r) => r.id === e.id));
    if (access) {
      // Status is also the recovery path. Never inherit an earlier clearance
      // or throw away the case just because this read has no usable result.
      try {
        state.access = restrictionFacts(ledger, state.asin, access.id, state.asOf, state) ?? { status: 'no_result' };
        state.terms = { ...state.terms, restrictions: access.id };
      } catch {
        const status = records.get(access.id)?.status;
        state.access = { status: status === 'completed' ? 'held' : status, receipt: access.id };
      }
    }
    const catalog = state.reads.findLast(e => e.catalog && rows.some(r => r.id === e.id && r.status === 'completed'));
    if (catalog && !state.terms?.catalog && ['spec', 'pricing', 'sourcing'].includes(state.step)) {
      let details;
      try {
        details = catalogDetails(ledger, state, catalog.id);
        if (details && !details.status) state.terms = { ...state.terms, catalog: catalog.id };
      } catch {
        // The shared stop check owns failed receipts. Keep status readable.
      }
      Object.defineProperty(state, 'catalog', { value: details ?? { id: catalog.id, status: 'unknown' } });
    }
  }
  return state;
}

export function accessReady(card) {
  const access = card.access ?? card.facts?.restriction;
  return access ? listingAllowed(access) : card.mode !== 'selection';
}

// A lead permits parallel cost work, never supplier credit. Seeing a result
// or inspecting a title alone gives no evidence of the particular SKU.
export function supplyLead(card) {
  const quotes = card.quoteInputs ?? [];
  return card.thirdLead?.offer || quotes.some(({ receipt, selection }) =>
    receipt?.sha256 && selection.grade !== 'red' && selection.coreEvidence?.sameUnit !== false) ||
    card.offerPages?.some(page => page.rows.some(row =>
      row.inspected && row.variant?.trim?.() && row.unit?.trim?.() &&
      !quotes.some(q => q.selection.offer === row.offer)));
}

function updatedPrices(ledger, state) {
  if (unattachedPages(ledger, state).length) return state;
  // Project the latest evidence without writing on a status read. The next
  // accepted answer persists the correction and reuses the same quotes.
  const records = Object.fromEntries(
    [state.prices.target, ...state.prices.peers].filter((p) => p?.ref).map((p) => [p.asin, p.ref.id])
  );
  const prices = reprice(ledger, state, state.comparison, records, state.clearance);
  const step = prices.status === 'qualified' && state.pages.length && !purchaseGaps({ ...state, prices }).length
    ? 'sourcing' : 'pricing';
  const next = { ...state, ...resetAssessment(step, '新增定价证据，重核停查条件'), prices, priceGaps: {} };
  // A waiting checkout already has a decision. Complete its arithmetic
  // with the last history in the same projection, without an empty answer.
  if (state.mode === 'selection' && step === 'sourcing' && state.supply?.action === 'wait_cost' && !prices.missing.length) {
    const assessment = advance(next, {}, ledger, localRoot);
    if (assessment.step !== 'closed') Object.assign(next, assessment);
  }
  return next;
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

function resetAssessment(step, reason) {
  const reset = {
    ...Object.fromEntries(researchClaims.map(key => [key, null])),
    step,
    review: null,
    missing: [reason],
    refs: [],
    reverseStatus: null,
    outcome: null,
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
  if (['spec', 'pricing'].includes(state.step) && answer.terms?.package?.source === 'owner_confirmed_sample') {
    const sample = ownerMeasurement(answer.terms.package, state.asin, state.version);
    state = { ...state, terms: { ...state.terms, package: sample } };
  }
  if (answer.listing) {
    if (!['spec', 'pricing'].includes(state.step) || state.prices || answer.correct || answer.reuse)
      throw Error('在本版定价前核实准入');
    state = { ...state, access: assessListing(state, answer.listing) };
    if (state.step === 'pricing' && accessReady(state))
      return { access: state.access, terms: state.terms, missing: ['分别选定价格与包装参照'] };
  }
  if (['prohibited', 'no_path'].includes(state.access?.status))
    return { access: state.access, terms: state.terms, step: 'closed', outcome: state.access.status, missing: [] };
  if (state.step === 'pricing' && !answer.correct && !accessReady(state)) throw Error('先核准新品准入适用性');
  if (state.access && Object.hasOwn(answer.terms ?? {}, 'restrictions') && id == null)
    throw Error('不能取消已核的商品准入依据');
  if (state.step === 'sourcing' && !answer.correct &&
      state.reads?.some((r) => r.tool === 'ops_get_asin_sales_list' && !state.prices.sif))
    throw Error('购买档位补查未决，先核原登记');
  if (state.step === 'sourcing' && !answer.correct && (answer.pages || answer.comparables))
    throw Error('可比名单已锁，须先按原件说明更正依据');
  const result = advance(state, answer, ledger, root);
  if (state.access) result.access = state.access;
  if (state.terms) result.terms ??= state.terms;
  return result;
}

function advance(state, answer, ledger, root) {
  if (answer.correct) {
    if (!state.spec || !['pricing', 'sourcing', 'research'].includes(answer.correct) || !required(answer.reason))
      throw Error('纠正范围无效');
    if (
      (answer.correct === 'sourcing' && (state.step === 'pricing' || state.prices?.status !== 'qualified')) ||
      (answer.correct === 'research' && state.supply?.action !== 'continue')
    )
      throw Error('未具备重核前提');
    const reset = resetAssessment(answer.correct, answer.reason);
    if (answer.correct === 'sourcing' && answer.quotes?.length)
      return { ...reset, ...advance({ ...state, ...reset }, { ...answer, correct: undefined }, ledger, root) };
    if (answer.correct === 'pricing' && state.prices) reset.priorDraw = state.prices.peers.map((p) => p.asin);
    return reset;
  }
  if (state.step === 'blind' || state.step === 'contrast') return audit(state, answer, ledger, root);
  if (state.step === 'spec') {
    choose(state.target, answer);
    const { components } = answer;
    if (
      !components?.length ||
      !components.every((c) => required(c.id) && Number.isInteger(c.perSet) && c.perSet > 0) ||
      new Set(components.map((c) => c.id)).size !== components.length
    )
      throw Error('套装件数无效');
    const spec = { asin: state.asin, version: state.version, description: required(answer.description), components,
      buyerNeed: required(answer.buyerNeed), core: required(answer.core) };
    if (answer.catalogCounts) {
      const { items, packages, reason } = answer.catalogCounts;
      spec.catalogCounts = { items, packages, reason: required(reason), text: answer.text };
    }
    return { spec, step: 'pricing', missing: ['分别选定价格与包装参照'] };
  }
  if (state.step === 'pricing') {
    state = attachPages(ledger, state, answer);
    if (!state.pages.length) throw Error('采购前须核普通产品词首页并锁定可比名单');
    const singleTerm = state.pages.length === 1 ? answer.singleTerm ?? state.singleTerm : undefined;
    if (state.pages.length === 1 && !singleTerm?.trim()) throw Error('补有依据的第二词，没有则说明单词依据 singleTerm');
    if (answer.quotes || answer.material || answer.capture) throw Error('定价步骤不接收采购原件');
    const rows = comparisonRows(ledger, state);
    const packaging = answer.packaging.map((p) => choose(rows.all.get(p.asin), p).asin);
    const clearance = answer.clearance === true || rows.all.get(state.asin)?.clearance === true;
    if (state.prices && state.clearance !== clearance) throw Error('须先明确纠正目标清仓依据');
    const comparison = resolveComparisons(rows.market, state.asin, answer.comparables);
    const prices = reprice(ledger, state, comparison, answer.records, clearance, rows);
    // An explicitly reused original can enter without a dispatch on this
    // card. Retain only adopted peer references not already in its reads.
    const peerRecords = { ...state.peerRecords };
    for (const { asin, ref } of prices.peers)
      if (historyOpened(ledger, ref) && !state.reads?.some((r) => r.id === ref.id)) peerRecords[asin] = ref.id;
    const common = {
      singleTerm,
      clearance,
      prices,
      priorDraw: undefined,
      ...(Object.keys(peerRecords).length && { peerRecords }),
      packaging,
      packagingChoices: answer.packaging,
      comparison,
      pages: state.pages,
      extraTerm: state.extraTerm,
      reason: required(answer.reason),
    };
    if (purchaseGaps({ ...state, prices }).length)
      return { ...common, step: 'pricing', missing: ['核会改变取样的子体购买档位，限一次'] };
    if (prices.status === 'qualified') {
      if (answer.terms)
        return { ...common, ...advance({ ...state, ...common, step: 'sourcing' }, answer, ledger, root) };
      return { ...common, step: 'sourcing', missing: ['核实同一可售套装的正常复购结算'] };
    }
    if (prices.missing.length && [prices.target, ...prices.peers].some((p) => p?.status === 'not_requested' &&
        !state.unavailablePrices?.includes(p.asin)))
      return { ...common, step: 'pricing', missing: ['已定对象，核指定子体历史价'] };
    if ([prices.target, ...prices.peers].some((p) => p?.status === 'pending'))
      return { ...common, step: 'pricing', missing: ['等待已登记的历史价'] };
    if (prices.status === 'below') {
      return { ...common, step: 'closed', outcome: 'below_price', missing: [] };
    }
    if (state.priceRetry) return { ...common, step: 'closed', outcome: 'pending_price', missing: ['定价证据不足'] };
    return { ...common, step: 'pricing', priceRetry: true, missing: ['限一次定向补证'] };
  }
  if (state.step === 'sourcing') {
    if (answer.quotes?.length && !accessReady(state)) throw Error('须先核准商品准入');
    const result = investigate(state, answer, ledger, root);
    if (feeRefs(result.facts).some((ref) => ref.day !== state.asOf)) throw Error('费用证据与当前观察日不符');
    if (
      result.supply?.selected &&
      (evidenceDay(result.window.start) !== state.asOf || evidenceDay(result.window.end) !== state.asOf)
    )
      throw Error('采购观察窗口不符');
    return result;
  }
  if (state.step === 'research') return { ...research(state, answer, ledger), scopeConfirmed: answer.scopeConfirmed };
  throw Error('当前问题不能再回答');
}

// Use the active batch's existing ledger references only. This view is never
// persisted on the case or inherited by the next batch.
export function batchResearch(state, { reads = [], attempts = [] } = {}) {
  const shared = reads.filter((r) => r.asin !== state.asin && r.step === 'research');
  for (const { request, ref, received } of attempts) {
    if (request?.tool !== 'keyword_batch_info' || !ref) continue;
    if (ref.day && ref.day !== state.asOf) continue;
    shared.push({ id: ref.id ?? ref, step: 'discovery', provider: request.provider,
      tool: request.tool, status: received ? 'completed' : 'held' });
  }
  return shared;
}

export function submit(db, ledger, answer, root = localRoot, batch = null, at = Date.now(), plan) {
  const state = get(db, answer.id, ledger);
  if (!state) throw Error('未知商品');
  if ((state.batch ?? null) !== batch) throw Error('请从所属批次接续');
  const hash = digest(answer);
  const previous = db.prepare('SELECT decision_hash FROM answers WHERE question=?').get(answer.question);
  if (previous?.decision_hash === hash) return state.superseded ? get(db, state.superseded, ledger) : state;
  if (!answer.question || current(state).question !== answer.question || previous) throw Error('问题已变更');
  // A fresh measurement must name its set. Reading an older answer supplies no new evidence.
  const sample = answer.terms?.package;
  if (sample?.source === 'owner_confirmed_sample' && sample.version !== state.version)
    throw Error('主人实测必须明确对应当前规格版本');
  const replace = answer.correct === 'spec';
  if (replace && (!state.spec || !required(answer.reason))) throw Error('须说明换套装原因');
  // Keep one answer per question. The original factual inputs of the same
  // kit may be carried forward, never the old derived score or signature.
  const key = state.step === 'pricing' ? 'pricingQuestion' : state.step === 'research' ? 'researchQuestion' : null;
  let applied = answer;
  if (answer.reuse) {
    if (!key || !state[key] || answer.correct || answer.reuse !== state[key]) throw Error('不可复用其他阶段或版本');
    const saved = JSON.parse(db.prepare('SELECT answer FROM answers WHERE question=?').get(state[key]).answer);
    if (saved.id !== state.id) throw Error('同版原答不存在');
    applied = { ...saved, ...answer };
    // Extra market pages already belong to the case. Reattaching them would
    // consume another query slot or mix the old observation with the new.
    if (key === 'pricingQuestion') {
      if (!answer.pages) delete applied.pages;
      if (!answer.comparables) applied.comparables = state.comparison;
    }
  }
  const source = state.step === 'research' ? { ...state, batchReads: batchResearch(state, plan) } : state;
  const update = replace ? { superseded: state.asin + '-v' + (state.version + 1) } : step(source, applied, ledger, root);
  if (key && !answer.correct && !answer.listing) update[key] = answer.question;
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
    let next;
    if (replace) {
      if (get(db, update.superseded)) throw Error('新规格版本已存在');
      const { mode, asin, version, asOf, pages, origin, otherOrigins, target, priceRetry, sifUnavailable, extraTerm, peerRecords } = state;
      next = createCase(db, {
        id: update.superseded,
        mode, asin, version: version + 1, asOf, batch: state.batch, pages, origin, otherOrigins, target,
        authors: result.authors,
        previous: state.id,
        priceRetry, sifUnavailable, extraTerm, peerRecords,
        reads: state.reads?.map((r) => ({ ...r, version: r.version ?? version })),
      });
    }
    db.prepare('INSERT INTO answers VALUES (?,?,?,?)').run(
      answer.question,
      hash,
      JSON.stringify(applied),
      new Date().toISOString()
    );
    db.exec('RELEASE decision');
    return next ?? result;
  } catch (error) {
    db.exec('ROLLBACK TO decision; RELEASE decision');
    throw error;
  }
}
