import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { digest, discoveryTarget, ledgerFile, spReadStatus, readStatus } from './receipts.mjs';
import { historyOpened, pricesChanged } from './prices.mjs';
import { attachPages, choose, marketPages, comparisonRows, needsAllNewCheck, resolveComparisons, reprice } from './comparison.mjs';
import { investigate, research, assessListing } from './assessment.mjs';
import { context, audit } from './review.mjs';
import { catalogDetails, isUnitCatalog, listingAllowed, ownerMeasurement, restrictionFacts } from './fees/evidence.mjs';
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
    missing: [specQuestion],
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
  const extra = state.prices && !state.prices.sif && state.reads?.find((r) => r.tool === 'ops_get_asin_sales_list');
  if ((extra && ['completed', 'failed', 'not_sent'].includes(readStatus(ledger, extra.id, 'sif'))) || pricesChanged(ledger, state))
    state = updatedPrices(ledger, state);
  if (state.reads?.length) {
    const settled = ledger.prepare(`SELECT rowid id,status,payload_sha256 hash,billing_status billing,
      CASE WHEN tool_name='sp_api_read_only' AND json_valid(normalized_params_json) THEN normalized_params_json END params
      FROM api_request_ledger WHERE rowid=? AND status NOT IN ('reserved','in_flight')`);
    const rows = [];
    for (const entry of state.reads) {
      const row = settled.get(entry.id);
      if (!row) continue;
      const { params, ...identity } = row;
      rows.push(identity);
      // An exact reuse adds no new read. Recover its role from the same ledger row.
      if (params && !entry.catalog && !entry.restrictions && isUnitCatalog(JSON.parse(params), state.asin))
        entry.catalog = true;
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
        const status = spReadStatus(ledger, access.id);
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

function updatedPrices(ledger, state) {
  if (needsAllNewCheck(ledger, state)) return state;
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
    researchGaps: null,
    trafficEvidence: null,
    keywords: null,
    mainKeyword: null,
    brandKeywords: null,
    bids: null,
    feedback: null,
    demand: null,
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
  if (state.pendingComparison && state.step === 'sourcing' && (answer.pages?.length || answer.comparables)) {
    if (answer.quotes || answer.material) throw Error('先补可比售价，再核采购原件');
    state = { ...state, step: 'pricing' };
  }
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
      (answer.correct === 'sourcing' && state.prices?.status !== 'qualified') ||
      (answer.correct === 'research' && state.supply?.action !== 'continue')
    )
      throw Error('未具备重核前提');
    const reset = resetAssessment(answer.correct, answer.reason);
    if (answer.correct === 'pricing' && state.prices) reset.priorDraw = state.prices.peers.map((p) => p.asin);
    return reset;
  }
  if (state.step === 'blind' || state.step === 'contrast') return audit(state, answer, ledger, root);
  if (state.step === 'pricing') state = attachPages(ledger, state, answer);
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
    const pendingComparison = !state.pages.length;
    if (pendingComparison && (prices.temporary || !prices.options.some((p) => p.kind === 'target')))
      throw Error('单边提前找货需可靠的成熟目标价，否则先核普通产品词首页');
    const common = {
      pendingComparison,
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
    if (prices.status === 'qualified') {
      if (answer.quotes || answer.material) throw Error('定价步骤不接收采购原件');
      if (answer.terms || state.pendingComparison)
        return { ...common, ...advance({ ...state, ...common, step: 'sourcing' }, answer, ledger, root) };
      const missing = ['核实同一可售套装的正常复购结算'];
      if (pendingComparison) missing.push('补普通产品词首页，核竞品价与包装');
      return { ...common, step: 'sourcing', missing };
    }
    if (prices.missing.length && [prices.target, ...prices.peers].some((p) => p?.status === 'not_requested' &&
        !state.unavailablePrices?.includes(p.asin)))
      return { ...common, step: 'pricing', missing: ['已定对象，核指定子体历史价'] };
    if ([prices.target, ...prices.peers].some((p) => p?.status === 'pending'))
      return { ...common, step: 'pricing', missing: ['等待已登记的历史价'] };
    if (prices.status === 'below') {
      if (!state.priceRetry && !state.sifUnavailable && prices.sifCandidates.length && !prices.peers.length)
        return { ...common, step: 'pricing', priceRetry: true, missing: ['仅余可能改变取样的购买缺口，可补一次或按现有证据结束'] };
      return { ...common, step: 'closed', outcome: 'below_price', missing: [] };
    }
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
  const previous = db.prepare('SELECT decision_hash FROM answers WHERE question=?').get(answer.question);
  if (previous?.decision_hash === digest(answer)) return state.superseded ? get(db, state.superseded) : state;
  if (!answer.question || current(state).question !== answer.question || previous) throw Error('问题已变更');
  // A fresh measurement must name its set. Reading an older answer supplies no new evidence.
  const sample = answer.terms?.package;
  if (sample?.source === 'owner_confirmed_sample' && sample.version !== state.version)
    throw Error('主人实测必须明确对应当前规格版本');
  const replace = answer.correct === 'spec';
  if (replace && (!state.spec || !required(answer.reason))) throw Error('须说明换套装原因');
  // Keep one answer per question. The original factual inputs of the same
  // kit may be carried forward, never the old derived score or signature.
  const pricing = state.step === 'pricing' || (state.pendingComparison && (answer.pages?.length || answer.comparables));
  const key = pricing ? 'pricingQuestion' : state.step === 'research' ? 'researchQuestion' : null;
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
        missing: [specQuestion],
        delivered: false,
        previous: state.id,
        priceRetry: state.priceRetry,
        sifUnavailable: state.sifUnavailable,
        extraTerm: state.extraTerm,
        reads: state.reads?.map((r) => ({ ...r, version: r.version ?? state.version })),
        peerRecords: state.peerRecords,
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
