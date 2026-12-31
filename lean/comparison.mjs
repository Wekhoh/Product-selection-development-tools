import { digest, evidencePages, ordinaryPage, readStatus } from './receipts.mjs';
import { priceFromOriginals, purchaseEvidence, sifPurchase } from './prices.mjs';
import { familyRow } from './domestic-us.mjs';
import { wordKey } from './research-evidence.mjs';
import { nonemptyStr } from '../src/utils/objects.mjs';

export function marketPages(ledger, ids, day) {
  const pages = ids.map((id) => ordinaryPage(ledger, id));
  const words = new Set(pages.map(p => wordKey(p.keyword)));
  if (words.size !== ids.length || !pages.every((p) => p.ref.day === (day ?? pages[0].ref.day)))
    throw Error('产品词重复或观察日不同');
  return pages;
}

// A third term needs the same documented gap on dispatch and on replay.
export function checkThirdTerm(state, previous, gap) {
  const unidentified =
    gap?.kind === 'unidentified' && !previous.some((page) => page.rows.some((row) => row.asin === state.asin));
  const unpriced = gap?.kind === 'unpriced' && state.priceRetry &&
    !state.prices?.options?.length && !state.prices?.peers?.some((row) => row.usd != null);
  if (previous.length !== 2 || (!unidentified && !unpriced) || !gap.reason?.trim() || !gap.source?.trim())
    throw Error('补第三词须有同类或定价缺口');
}

// Once requested for this product an ordinary page cannot disappear because
// the answer omits its ID. Supplementary newcomer pages have a different use.
export function unattachedPages(ledger, state) {
  return (state.reads ?? [])
    .filter((r) => r.tool === 'asin_list' && ['pricing', 'sourcing'].includes(r.step) &&
      !state.pages.some((p) => p.id === r.id))
    .map((r) => ({ ...r, status: readStatus(ledger, r.id, r.provider ?? 'sellersprite') }))
    .filter((r) => ['completed', 'requested', 'held'].includes(r.status));
}

// Before the first peer history, a narrowly material purchase gap can
// still change the draw. A documented lack of provider support ends it.
export function purchaseGaps(state) {
  return state.sifUnavailable ? [] : state.prices?.sifCandidates ?? [];
}

export function attachPages(ledger, state, answer = {}) {
  const ids = state.pages.map((p) => p.id);
  const extra = answer.pages ?? [];
  if (new Set(extra).size !== extra.length || extra.some((id) => ids.includes(id))) throw Error('产品词重复');
  let gap = state.extraTerm;
  for (const entry of unattachedPages(ledger, state)) {
    if (entry.status !== 'completed') throw Error('普通产品词首页未决，先核原登记');
    if (ids.includes(entry.id)) continue;
    ids.push(entry.id);
    if (ids.length === 3) gap = entry.gap;
  }
  for (const id of extra) if (!ids.includes(id)) ids.push(id);
  if (ids.length > 3) throw Error('产品词用尽');
  if (ids.length === state.pages.length) return state;
  const pages = marketPages(ledger, ids, state.asOf);
  if (ids.length === 3) checkThirdTerm(state, pages.slice(0, 2), gap ?? answer.gap);
  return { ...state, pages: pages.map((p) => p.ref), extraTerm: gap ?? answer.gap };
}

export function choose(row, choice) {
  if (!row || !nonemptyStr(choice.text) || !row.title?.includes(choice.text)) throw Error('选项与原文不符');
  if (!nonemptyStr(choice.reason)) throw Error('缺少原文或判断依据');
  return row;
}

// Use one observation for each fact. Never pair a bucket with a sibling's
// date, or a monthly number with a representative flag from a different row.
function mergeChild(rows, day, supporting) {
  const current = rows[0];
  const common = { ...current, clearance: rows.some((r) => r.clearance === true) };
  // A sole observation already binds its own price, date and demand source.
  if (rows.length === 1 && !supporting.length && nonemptyStr(current.parent)) return common;
  const parents = new Set(rows.map((r) => r.parent).filter(nonemptyStr));
  if (parents.size > 1) return { ...common, parent: null, conflict: 'parent' };
  const variants = rows.filter((r) => r.sku != null);
  if (new Set(variants.map((r) => digest(r.sku))).size > 1) return { ...common, conflict: 'sku' };
  const price = rows.find((r) => Number.isFinite(r.price) && r.price > 0);
  const birth = rows.find((r) => r.availableDate);
  const purchases = [...rows, ...supporting].map((row) => ({ row, ...purchaseEvidence(row, day) }));
  const bucket = purchases.filter((p) => p.source === 'amzUnit').sort((a, b) => b.day.localeCompare(a.day))[0];
  const estimate = bucket ? null : purchases.find((p) => p.source === 'representative_variant');
  const identity = (bucket ?? estimate)?.row ?? current;
  return {
    ...common, parent: [...parents][0], availableDate: birth?.availableDate, sku: variants[0]?.sku,
    bestSellingVariant: identity.bestSellingVariant, variations: identity.variations,
    price: price?.price, priceOrigin: price?.origin,
    amzUnit: bucket?.units, amzUnitDate: bucket?.row.amzUnitDate, amzOrigin: bucket?.origin,
    observedAt: identity.observedAt,
    monthlySales: estimate?.units, monthlySalesScope: estimate?.source, salesOrigin: estimate?.origin,
  };
}

export function comparisonRows(ledger, state) {
  const { discoveries, pages } = evidencePages(ledger, state);
  const market = new Map();
  function add(row, { ref, observedAt }, path) {
    if (!nonemptyStr(row.asin)) throw Error('普通页商品缺少子体身份');
    if (!market.has(row.asin)) market.set(row.asin, { rows: [], supporting: [] });
    market.get(row.asin).rows.push({ ...row, origin: { id: ref.id, path }, observedAt });
  }
  for (const page of pages) page.rows.forEach((row, index) => add(row, page, 'items[' + index + ']'));
  for (const page of discoveries) add(page.row, page, page.path);
  // Discovery can fill demand for a child the ordinary search already
  // contains. It cannot add a peer or replace its observed price.
  for (const { rows, ref, observedAt, dataMode } of discoveries) {
    if (dataMode !== 'NEAR_30_DAYS') continue;
    rows.forEach((row, index) => {
      const child = market.get(row.asin);
      if (!child || row.asin === state.asin || !row.parent || familyRow(row)) return;
      if (!child.rows.every((p) => p.parent === row.parent &&
          (p.sku != null && row.sku != null ? digest(p.sku) === digest(row.sku) : p.title === row.title))) return;
      child.supporting.push({ ...row, origin: { id: ref.id, path: 'items[' + index + ']' }, observedAt });
    });
  }
  for (const [asin, { rows, supporting }] of market) {
    rows.sort((a, b) => (Date.parse(b.observedAt) || 0) - (Date.parse(a.observedAt) || 0) || b.origin.id - a.origin.id);
    market.set(asin, mergeChild(rows, state.asOf, supporting));
  }
  // A parent rollup may appear as a priced row alongside the actual colours.
  // Keep it traceable without presenting it as a purchasable child.
  const summaries = new Set();
  for (const row of market.values()) {
    if (familyRow(row) || (row.asin !== row.parent && market.has(row.parent))) summaries.add(row.parent);
  }
  if (summaries.has(state.asin)) throw Error('目标是父体汇总行，须先核实实际子体');
  for (const id of summaries) market.delete(id);
  const all = new Map(market);
  for (const { rows } of discoveries) for (const row of rows) {
    if (summaries.has(row.asin) || familyRow(row)) continue;
    if (!all.has(row.asin)) all.set(row.asin, row);
    else if (row.clearance === true) all.set(row.asin, { ...all.get(row.asin), clearance: true });
  }
  return { market, all, summaries: [...summaries] };
}

function families(market, target) {
  const rows = [...market.values()].filter((row) => row.asin !== target)
    .sort((a, b) => a.asin.localeCompare(b.asin));
  return Map.groupBy(rows, (row) => row.parent || null);
}

export function comparisonTask(ledger, state, full = false) {
  const attached = attachPages(ledger, state);
  const { market, summaries } = comparisonRows(ledger, attached);
  const groups = [];
  let count = 0;
  for (const [parent, rows] of families(market, state.asin)) {
    const children = rows.map(({ asin, title, sku, dimensions, itemDimensions, weight, conflict, imageUrl, origin }) =>
      ({ asin, title, sku, dimensions, itemDimensions, weight, conflict, ...(full && { imageUrl, origin }) }));
    const group = { parent, children };
    if (parent && children.length > 1) {
      for (const field of ['title', 'sku', 'dimensions', 'itemDimensions', 'weight']) {
        const first = children[0][field];
        if (first == null || !children.every((row) => JSON.stringify(row[field]) === JSON.stringify(first))) continue;
        group[field] = first;
        for (const row of children) delete row[field];
      }
    }
    groups.push(group);
    count += children.length;
  }
  return { pages: attached.pages, count, families: groups, summaries };
}

// Validate a parent shorthand against exactly this roster. Persist concrete
// children so a later supplemental page can never inherit an unseen decision.
export function resolveComparisons(market, target, choices) {
  if (!Array.isArray(choices)) throw Error('须判断普通页全部子体');
  let groups;
  return choices.map(({ parents, except, asin, asins, tier, reason, clearance, text }) => {
    if ([asin, asins, parents].filter((v) => v != null).length !== 1 || (except && !parents))
      throw Error('按父体或子体明确指定一组判断');
    let ids = asins ?? [asin];
    if (parents != null) {
      groups ??= families(market, target);
      if (!Array.isArray(parents) || !parents.length || !parents.every((p) => nonemptyStr(p) && groups.has(p)) ||
          new Set(parents).size !== parents.length) throw Error('普通页父体无效或重复');
      ids = parents.flatMap((p) => groups.get(p).map((r) => r.asin));
      if (except != null) {
        if (!Array.isArray(except) || new Set(except).size !== except.length || !except.every((id) => ids.includes(id)))
          throw Error('例外子体须来自该组且不重复');
        ids = ids.filter((id) => !except.includes(id));
      }
    }
    return { asins: ids, tier, reason, ...(clearance === true && { clearance }), ...(text != null && { text }) };
  });
}

function judgements(choices) {
  if (!Array.isArray(choices)) throw Error('须判断普通页全部子体');
  const map = new Map();
  for (const item of choices) {
    const ids = item.asins ?? [item.asin];
    if (!Array.isArray(ids) || !ids.length || (item.asins && item.asin) ||
        !['direct', 'different', 'excluded'].includes(item.tier) || !nonemptyStr(item.reason))
      throw Error('须说明每组可比层级与依据');
    for (const asin of ids) {
      if (map.has(asin)) throw Error('参照子体重复');
      map.set(asin, item);
    }
  }
  return map;
}

export function reprice(ledger, state, comparison, records, clearance, rows = comparisonRows(ledger, state)) {
  const { market, all } = rows;
  const choices = judgements(comparison);
  const earlier = state.comparison && state.comparison !== comparison ? judgements(state.comparison) : null;
  let draw = state.prices?.peers.map((p) => p.asin) ?? state.priorDraw;
  const peers = [];
  for (const [asin, row] of market) {
    if (asin === state.asin) continue;
    const decision = choices.get(asin);
    if (!decision) throw Error('普通页尚有未判断的子体 ' + asin);
    if (decision.text) choose(row, decision);
    const prior = earlier?.get(asin);
    if (prior && (prior.tier !== decision.tier || !!prior.clearance !== !!decision.clearance)) {
      if (state.prices) throw Error('先说明实质对象纠错依据，不能按结果重选');
      draw = undefined;
    }
    if (decision.tier !== 'excluded') {
      if (!nonemptyStr(row.title)) throw Error('可比商品缺少原件标题');
      peers.push({ ...row, tier: decision.tier, clearance: row.clearance || decision.clearance === true });
    }
    choices.delete(asin);
  }
  if (choices.size) throw Error('参照必须来自普通搜索页且不能重复目标');
  const target = { ...all.get(state.asin), conversion: state.target.conversion,
    clearance: clearance || all.get(state.asin)?.clearance === true };
  const exception = state.reads?.find((r) => r.tool === 'ops_get_asin_sales_list');
  let sif;
  if (exception) {
    const { id, child, reason } = exception;
    const status = readStatus(ledger, id, 'sif');
    if (['held', 'requested'].includes(status)) throw Error('购买档位补查未决，先核原登记');
    sif = { ...sifPurchase(ledger, id, child, state.asOf), child, reason };
    if (status === 'not_sent') sif.status = status;
    const matched = peers.find((r) => r.asin === child);
    if (matched) matched.sifDemand = sif.demand;
    // A settled purchase read can change the child before the first
    // history. Rebuild the same choice on re-entry until it is saved.
    if (state.prices && !state.prices.sif) draw = undefined;
  }
  const prices = priceFromOriginals(ledger, target, peers, state.asOf, records, state.reads, {
    draw, fixed: state.step === 'sourcing' || !!state.priorDraw, peerRecords: state.peerRecords,
    purchaseResolved: !!sif || state.sifUnavailable,
  });
  if (sif) prices.sif = sif;
  return prices;
}
