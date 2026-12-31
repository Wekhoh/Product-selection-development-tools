import { costFacts, scenarioCost } from './cost.mjs';
import { profitable, quote, sourcing } from './sourcing.mjs';
import { score, launches, trafficSource, childTraffic, categoryScope, categorySample, categoryFields } from './score.mjs';
import { isRepresentative } from './domestic-us.mjs';
import { BUSINESS_THRESHOLDS as limits } from '../src/business-thresholds.mjs';
import { digest, receipt, evidencePages, newcomerQuery } from './receipts.mjs';
import { bindsSelection, exposureTool, researchSources, selectedWords, wordKey, providerFor } from './research-evidence.mjs';
import { observation } from '../src/provider-lookups.mjs';
import { coverageIssue } from '../src/adapters/mcp-envelope.mjs';
import { collectCatalogItemNodes, US } from '../src/adapters/sp-api.mjs';
import { evidenceDay, validIsoDate } from '../src/utils/dates.mjs';
import { nonemptyStr } from '../src/utils/objects.mjs';
import { reviewBelongsToChild } from '../src/provider-guards.mjs';

export function profitability(prices, offers, facts, options) {
  return compareQuotes(priceScenarios(prices, facts), offers, options);
}

function priceScenarios(prices, facts) {
  return prices.options.map(price => ({ asins: price.asins, estimate: scenarioCost(price, facts) }));
}

function compareQuotes(prices, offers, options) {
  if (!prices.length) throw Error('尚无达标售价');
  const evaluated = offers.map((offer) => {
    if (!offer.valid) return offer;
    const scenarios = prices.map((price) => {
      const result = price.estimate(offer);
      const objection = offer.selection?.priceConflicts?.find((c) => price.asins?.includes(c.asin));
      // Keep the original price and its economics visible. Never redraw a
      // median after learning that this particular SKU lacks a selling point.
      return objection ? { ...result, applicable: false, objection } : result;
    });
    return { ...offer, scenarios };
  });
  const result = sourcing(evaluated, { ...options, scenarioCount: prices.length });
  return { offers: evaluated, ...result };
}

// Keep the other offers when a second supplier replies or an unrelated price
// changes. A different SKU on the same link is a different quote.
function quoteInputs(state, answer) {
  const saved =
    state.quoteInputs ?? state.supply?.offers.map(({ selection, receipt }) => ({ selection, receipt })) ?? [];
  const key = (s) => digest([s.offer, s.lines?.map((row) => row.sku).sort() ?? []]);
  const entries = new Map(saved.map((q) => [key(q.selection), q]));
  for (const { selection, receipt, supersedes } of answer.quotes ?? []) {
    if (!nonemptyStr(selection?.offer)) throw Error('缺少货源链接标识');
    if (Array.isArray(selection.priceConflicts) && selection.priceConflicts.some((c) =>
      !state.prices.options.some((p) => p.asins?.includes(c?.asin)))) throw Error('售价反证须对应当前定价子体');
    const id = key(selection);
    const old = supersedes ? saved.find((q) => q.receipt?.sha256 === supersedes) : entries.get(id);
    if (supersedes && old?.selection.offer !== selection.offer) throw Error('报价纠正对象不符');
    if (old && digest([old.selection, old.receipt]) === digest([selection, receipt])) continue;
    const supplement = old && old.receipt?.sha256 !== receipt?.sha256;
    if (old && (old.selection.grade || supplement) && !nonemptyStr(answer.reason)) throw Error('须注明报价纠正依据');
    if (supplement && (old.rechecked || !receipt?.sha256)) throw Error('同一报价只允许凭新证据补核一次');
    if (old) entries.delete(key(old.selection));
    entries.set(id, { selection, receipt, rechecked: Boolean(old?.rechecked || supplement) });
  }
  return [...entries.values()];
}

// A later visit can add evidence, but cannot erase another page or supplier.
export function supplyMaterial(state, incoming) {
  const saved = state.material;
  const merge = (key) =>
    Array.from(
      new Map(
        [...(saved?.[key] ?? []), ...(incoming?.[key] ?? []),
          ...(key === 'results' ? (state.offerPages ?? []).map(p => p.ref).filter(Boolean) : [])]
          .map(ref => [digest([ref.offer, ref.sha256]), ref])
      ).values()
    );
  return { target: incoming?.target ?? saved?.target, results: merge('results'), details: merge('details') };
}

export function investigate(state, answer, ledger, root) {
  const { spec, prices, target } = state;
  const window = answer.window ?? state.window;
  if (state.window && (window.start !== state.window.start || Date.parse(window.end) < Date.parse(state.window.end)))
    throw Error('不能倒退采购观察窗口');
  const terms = { ...state.terms, ...answer.terms };
  const exhaustion = answer.exhaustion ?? state.exhaustion;
  const thirdLead = state.thirdLead ?? answer.thirdLead;
  const priceGaps = { ...state.priceGaps, ...answer.priceGaps };
  const facts = costFacts(ledger, { ...terms, asin: spec.asin, nodeIdPath: target.nodeIdPath }, state);
  const base = { facts, window, terms, priceGaps, scenarios: [], supply: null, score: null, review: null, risk: null };
  if (facts.restriction?.status === 'prohibited')
    return { ...base, step: 'closed', outcome: 'prohibited', missing: [] };
  const pricesClosed = prices.missing.every((asin) => {
    const row = [prices.target, ...prices.peers].find((price) => price?.asin === asin);
    return (
      (['failed', 'insufficient', 'truncated'].includes(row?.status) ||
        (row?.status === 'not_requested' && state.unavailablePrices?.includes(asin))) &&
      nonemptyStr(priceGaps[asin])
    );
  });
  // Calculate the physical upper limit without manufacturing a zero-cost offer.
  // One unresolved price, parcel or fee keeps the investigation open.
  const scenarios = priceScenarios(prices, facts);
  base.bounds = scenarios.map((p) => p.estimate());
  if (pricesClosed && base.bounds.length && base.bounds.every((b) => b.meetsFloor === false))
    return { ...base, step: 'closed', outcome: 'below_margin_bound', missing: [] };
  const quotes = quoteInputs(state, answer);
  const material = supplyMaterial(state, answer.material);
  const cache = new Map();
  const offers = quotes.map(({ selection, receipt }) => {
    for (const doc of selection.documents ?? [])
      if (!material.details.some(ref => ref.offer === selection.offer && ref.sha256 === doc.image))
        throw Error('请引用本款货源的资料原图');
    const result = quote({ selection, receipt, root, spec, window }, cache);
    // A rejected judgment must not consume the still-unanswered capture.
    if (state.mode === 'selection' && result.status === 'pending' && selection.grade &&
        answer.quotes?.some(q => q.receipt?.sha256 === receipt?.sha256)) throw Error('报价未核实 · ' + result.issue);
    return result;
  });
  const supply = compareQuotes(scenarios, offers, {
    spec,
    pricesClosed,
    exhaustion,
    thirdLead,
    material,
    knownOffers: state.knownOffers,
    offerPages: state.offerPages,
    root,
  });
  if (supply.checkedFactories === limits.max_1688_factories_to_check && !state.thirdLead)
    throw Error('第三家须事先说明可能改变结论的依据');
  Object.assign(base, {
    material,
    supply,
    quoteInputs: quotes,
    exhaustion,
    thirdLead: supply.action === 'check_third' ? thirdLead : state.thirdLead,
    scenarios: supply.selected?.scenarios ?? [],
    outcome: null,
  });
  if (supply.action === 'lead') return {
    ...base, step: 'closed', outcome: 'pending_value',
    missing: supply.unsupported.map((c) => '待核售价依据 ' + c.asin + ' · ' + c.feature + ' · ' + c.impact),
  };
  if (supply.action === 'stop') return { ...base, step: 'closed', outcome: 'below_margin', missing: [] };
  if (supply.action === 'continue') return { ...base, step: 'research', missing: ['评分资料及公开初查'] };
  const gaps = {
    wait_quote: supply.estimateUnresolved ? '高成本估算未过线，待核常规复购价' : '缺可核同套报价',
    wait_cost: '核准售价与费用',
    check_second: '核第二家独立供应商',
    check_third: '核具体第三家线索',
  };
  const missing = [gaps[supply.action], ...base.bounds.flatMap((b) => b.missing ?? []),
    ...base.scenarios.flatMap((s) => s.missing ?? [])];
  for (const item of offers) if (!item.valid && item.issue) missing.push(item.issue);
  return { ...base, step: 'sourcing', missing: [...new Set(missing)], outcome: 'pending' };
}

// Dated material comes from the host. It decides which rights apply and compares
// features, while a score, a red warning and a mandatory stop remain distinct.
function publicSource(source, day) {
  const url = URL.parse(source?.url);
  return (
    url?.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    nonemptyStr(source.text) &&
    validIsoDate(source.day) &&
    (!day || source.day === day)
  );
}

// The GET concerns this seller listing an existing ASIN in new condition.
export function assessListing(state, { id, status, reason, path, source }) {
  const raw = state.access;
  if (raw?.status !== 'pending' || raw.evidence?.id !== id || !nonemptyStr(reason) ||
      !['own_label', 'conditional', 'prohibited', 'no_path'].includes(status))
    throw Error('须对照本款新品限制原件说明自有品牌新链接适用性');
  const needsSource = status !== 'own_label' || raw.restrictions.some((s) =>
    !['competitor_brand_only', 'existing_listing'].includes(s));
  if ((source || needsSource) && !publicSource(source, state.asOf)) throw Error('缺同日适用的公开准入依据');
  if (status === 'conditional' && !nonemptyStr(path)) throw Error('缺认证或审批的可行路径');
  return { ...raw, status, decision: { id, version: state.version, status, reason, path, source } };
}

export function clearance({ rights, access, asin, version } = {}, state) {
  if (state && (asin !== state.asin || version !== state.version)) return 'pending';
  const evidenced = (check) =>
    nonemptyStr(check?.feature) &&
    Array.isArray(check.sources) &&
    check.sources.length &&
    check.sources.every((source) => publicSource(source, state?.asOf));
  if ((rights?.status === 'confirmed' && evidenced(rights)) || (['prohibited', 'no_path'].includes(access?.status) && evidenced(access)))
    return 'excluded';
  if (
    ![rights, access].every((c) => evidenced(c) && c.complete === true) ||
    !['clear', 'conditional'].includes(access.status) ||
    (access.status === 'conditional' && !nonemptyStr(access.path)) ||
    (state?.facts?.restriction?.status === 'conditional' && access.status !== 'conditional') ||
    access.unresolvedMandatory === true
  )
    return 'pending';
  // A non-applicable issue needs an explanation, not a fabricated citation.
  for (const kind of ['design', 'function', 'mark']) {
    const relevant = rights.sources.filter((source) => source.kind === kind);
    if (!relevant.length && !nonemptyStr(rights.inapplicable?.[kind])) return 'pending';
    if (kind !== 'mark' && relevant.some((s) => !nonemptyStr(s.locator) && !nonemptyStr(s.noMatch))) return 'pending';
  }
  const mark = rights.removableMark;
  if (mark != null && ![mark.feature, mark.source, mark.check].every(nonemptyStr)) return 'pending';
  if (rights.status === 'clear') return 'ordinary';
  // Evaluate what remains on the proposed own-label product. A supplier
  // logo or a locator for an unrelated patent cannot establish that link.
  const { kind } = rights;
  const retained = kind === 'design' || kind === 'function' ||
    (['mark', 'artwork'].includes(kind) && nonemptyStr(rights.retained));
  if (
    rights.status === 'suspected' && retained &&
    nonemptyStr(rights.identifier) &&
    nonemptyStr(rights.check) &&
    nonemptyStr(rights.risk) &&
    rights.sources.some((s) => s.kind === kind && nonemptyStr(s.locator))
  )
    return 'red';
  return 'pending';
}

function publicGrades({ rights, access }) {
  const points = rights.points;
  const resolved = rights.status === 'clear' && !rights.removableMark;
  const allowed =
    (points === 3 && resolved && !rights.remaining) ||
    (points === 1 && resolved &&
      ['internal_structure', 'neutral_packaging'].includes(rights.remaining) &&
      nonemptyStr(rights.check)) ||
    (points === 0 && rights.status === 'suspected' && rights.kind === 'design' && rights.highlySimilar === true);
  return {
    20: { points: allowed ? points : null, source: rights.feature },
    21: { points: access.points, source: access.feature },
  };
}

const lowStars = [1, 2, 3];
const coversLowStars = ({ star }) => star == null ||
  (Array.isArray(star) && lowStars.every((value) => star.includes(value)));

function feedbackFor(state, ids, { history, find, read, gap }) {
  const tool = 'asin_review_list';
  if (!ids?.length) ids = history.filter((r) => r.tool === tool).map((r) => r.id);
  if (!ids.length) {
    const matches = find(tool, (p) => p.asin === state.asin && coversLowStars(p));
    if (matches.length > 1)
      gap([14, 15, 17, 18, 19], 'ambiguous', '同子体多份评论，须确认首次及补查顺序', { ids: matches });
    else ids = matches;
  }
  const rows = new Map(), pages = [];
  if (ids.length > 2) throw Error('评论只能补一次');
  for (const [index, id] of ids.entries()) {
    if (index && (pages[0].status !== 'incomplete_empty' || id === ids[0])) throw Error('不满足评论补查条件');
    const { params, body, issue } = read(id, tool);
    if (params.asin !== state.asin && !(index && state.target.parent && params.asin === state.target.parent))
      throw Error('评论页不属于目标款');
    if (!coversLowStars(params)) throw Error('评论未覆盖 1～3 星');
    const reviews = Array.isArray(body.reviews) ? body.reviews : null;
    let status = !reviews ? 'missing' : body.allStarsDone === false ? 'incomplete_empty'
      : body.allStarsDone === true ? 'empty' : 'unknown_empty';
    for (const [i, r] of (reviews ?? []).entries()) {
      const { star, reviewId, date, skus } = r;
      if (!lowStars.includes(star) || !nonemptyStr(r.content)) continue;
      status = 'observed';
      const day = date && evidenceDay(date);
      if (!reviewBelongsToChild(r, state.asin, state.target.sku, state.target.parent) ||
          r.market !== 'US' || !nonemptyStr(reviewId) || rows.has(reviewId) || (date && (!day || day > state.asOf)))
        continue;
      let purchase = 'unknown';
      if (r.vine === true) purchase = 'vine';
      else if (r.vine === false && typeof r.verified === 'boolean') purchase = r.verified ? 'verified' : 'direct';
      // Leave usernames, profile links and full review text in the protected original.
      rows.set(reviewId, { id, path: 'reviews[' + i + ']', reviewId, star, date, asin: state.asin, skus, purchase });
    }
    pages.push({ id, asin: params.asin, status: issue ?? status });
  }
  const last = pages.at(-1)?.status ?? 'not_requested';
  return {
    pages,
    rows: [...rows.values()],
    canSupplement: pages.length === 1 && pages[0].status === 'incomplete_empty',
    status: rows.size ? 'observed' : last === 'observed' ? 'unattributed' : last,
  };
}

const primaryScope = (p, asin) => Array.isArray(p.asins) && p.asins.includes(asin) &&
  p.variationscope === 'CURRENT' && (!p.datarange || p.datarange === 'LAST_30_DAYS') && !p.month &&
  !p.trafficwordtype?.length && Number(p.page?.cursor ?? 0) === 0;
const fallbackScope = (p, asin) => p.asin === asin && p.listing_search === false &&
  p.time_type === 'lately' && Number(p.time_value) === limits.monthly_sales_days_basis && p.page_num === 1;
const exposureScope = (p, asin) => p.asin === asin && p.listing_search === false &&
  p.window_type === 'latelyday' && Number(p.window_value) === limits.monthly_sales_days_basis;
const selectedExposure = (p, selected) => exposureScope(p, p.asin) && selected.some((row) => row.asin === p.asin);
const childView = (body, asin) => (!body.asin || body.asin === asin) &&
  ![body.listing_search, body.listingSearch, body.isListingSearch].includes(true);
const signalsView = (body, asin) => childView(body, asin) && (body.time_type ?? 'lately') === 'lately' &&
  Number(body.time_value ?? limits.monthly_sales_days_basis) === limits.monthly_sales_days_basis;
const exposureView = (body, asin) => childView(body, asin) &&
  String(body.timePieceType ?? body.window_type ?? 'latelyday').toLowerCase() === 'latelyday' &&
  Number(body.timePieceValue ?? body.window_value ?? limits.monthly_sales_days_basis) === limits.monthly_sales_days_basis;
const needsFallback = (status) => ['no_snapshot', 'empty', 'zero', 'missing_share'].includes(status);

function trafficFor(asin, answer, sources, terms) {
  const { pick, gap } = sources;
  const snapshot = (body) => body.summary?.asins?.find((row) => row.asin === asin);
  const target = (body) => (!body.summary?.asins || (Array.isArray(body.summary.asins) && body.summary.asins.some((r) => r.asin === asin))) &&
    (!body.asins || (Array.isArray(body.asins) && body.asins.includes(asin))) && (!body.asin || body.asin === asin) &&
    (!body.dataRange || body.dataRange === 'LAST_30_DAYS');
  const primary = pick([6], 'keyword_asin_list', (p) => primaryScope(p, asin), answer.reverse, '反查子体或范围',
    ({ params, body }) => target(body) && snapshot(body)?.analyzed !== false &&
      trafficSource({ asin, traffic: { sellerSprite: { ...params, items: body.items, dataRange: body.dataRange } } }));
  const traffic = {}, entries = [], portions = [];
  const result = { traffic, entries, portions, status: primary?.issue ?? 'not_requested' };
  if (!primary || primary.issue) {
    if (!primary && sources.own.some((r) => r.tool === 'keyword_asin_list')) result.status = 'scope';
    if (answer.fallback != null) throw Error('未确认同一子体的有效补反查条件');
    return result;
  }
  const { body } = primary;
  if (!target(body)) {
    if (answer.reverse != null) throw Error('反查子体或范围不符');
    return { ...result, status: 'scope' };
  }
  // A word can support a bid even without a usable share. Retain its
  // original coordinates and never renormalize around positive entries.
  function collect({ params, body, ref }, field) {
    const seller = field === 'items';
    if (!Array.isArray(body[field]) || (seller && body.dataRange !== 'LAST_30_DAYS')) return 'missing';
    const rows = [];
    if (seller) traffic.sellerSprite = { ...params, dataRange: body.dataRange, items: rows };
    else traffic.sif = { ...params, top_keywords: rows };
    if (seller && snapshot(body)?.analyzed === false) return 'no_snapshot';
    let allZero = true;
    for (const [i, row] of body[field].entries()) {
      if (!nonemptyStr(row?.keyword)) continue;
      const child = seller ? childTraffic(row, asin, params.asins.length === 1)
        : { share: row.traffic_share, path: 'traffic_share' };
      if (!child) continue;
      rows.push(row);
      terms?.add(row.keyword);
      if (child.share !== 0) allZero = false;
      if (!positive(child.share) || child.share > 1) continue;
      entries.push({ id: ref.id, path: field + '[' + i + '].' + child.path, asin, keyword: row.keyword });
      portions.push({ keyword: row.keyword, share: child.share });
    }
    return !rows.length ? 'empty' : allZero ? 'zero' : entries.length ? 'observed' : 'missing_share';
  }
  result.status = collect(primary, 'items');
  if (result.status !== 'observed') result.status = coverageIssue(body) ?? result.status;
  if (!needsFallback(result.status)) {
    if (answer.fallback != null) throw Error('已有可用结构或未确认补反查条件，不能混用 SIF');
    return result;
  }
  const fallback = pick([6], 'market_get_asin_keyword_signals', (p) => fallbackScope(p, asin),
    answer.fallback, 'SIF 反查子体或范围', ({ body }) => signalsView(body, asin) && Array.isArray(body.top_keywords) &&
      body.top_keywords.some((r) => nonemptyStr(r?.keyword) && positive(r.traffic_share) && r.traffic_share <= 1));
  result.fallbackStatus = fallback?.issue ?? 'not_requested';
  if (!fallback) gap([6], 'not_requested', '目标子体缺有效入口结构，授权和额度允许时补一次 SIF 近 30 天反查');
  if (!fallback || fallback.issue) return result;
  if (!signalsView(fallback.body, asin)) {
    if (answer.fallback != null) throw Error('SIF 反查子体或范围不符');
    return { ...result, fallbackStatus: 'scope' };
  }
  result.fallbackStatus = collect(fallback, 'top_keywords');
  return result;
}

function trafficDetails(asin, reverse, brands) {
  const { status, fallbackStatus, portions, traffic } = reverse;
  const source = trafficSource({ asin, traffic });
  const brandKeywords = portions.filter((r) => brands.includes(wordKey(r.keyword)));
  const sum = (rows) => rows.reduce((n, { share }) => n + share, 0);
  return { status, fallbackStatus, source, positive: portions.length, totalShare: source ? sum(portions) : null,
    brandKeywords, brandShare: source && brands.length ? sum(brandKeywords) : null };
}

// Preserve row coordinates from the original pages. A pricing-only term can
// support a bid but must not change the launch cohort.
function productPages(state, answer, ledger, sources) {
  const { pick, own, gap } = sources;
  const ordinary = [], supplement = [], pages = [], terms = new Set(), targets = [];
  const { discoveries, pages: ordinaryPages } = evidencePages(ledger, state);
  for (const { ref, path, row, keyword } of discoveries) {
    targets.push({ id: ref.id, path, row });
    if (nonemptyStr(keyword)) terms.add(keyword);
  }
  // Only a fresh confirmation can reuse the same kit's classification.
  // The first exposure fixes the choice made before its results were known.
  const confirms = value => value?.marketComplete === true && value.sameType === undefined &&
    value.typePages === undefined && value.inherited === undefined;
  let choice, fixed;
  for (const { tool, evidence } of own) {
    if (tool === exposureTool) {
      if (!confirms(evidence)) choice = evidence?.sameType && evidence;
      fixed = choice;
      break;
    }
    if (bindsSelection(tool) && evidence?.marketComplete === true && Array.isArray(evidence.sameType)) choice = evidence;
  }
  if (!fixed && !confirms(answer)) choice = undefined;
  const sameType = answer.sameType ?? choice?.sameType;
  const initial = choice?.typePages ?? (ordinaryPages.length === 1 && sameType ? [ordinaryPages[0].ref.id] : []);
  const typePages = answer.typePages ?? initial;
  const inherited = answer.inherited ?? choice?.inherited ?? [];
  if (!Array.isArray(typePages) || typePages.length > 3 || new Set(typePages).size !== typePages.length ||
      !typePages.every((id) => state.pages.some((p) => p.id === id))) throw Error('产品词页面不符');
  const same = (a, b) => Array.isArray(a) && Array.isArray(b) &&
    new Set(a).size === new Set(b).size && a.every((v) => b.includes(v));
  if (fixed && (!same(typePages, initial) || !same(sameType, fixed.sameType) ||
      !same(inherited, fixed.inherited ?? []))) throw Error('曝光取数后不能另选新品样本');
  const annotate = (rows, { ref: { id }, observedAt }) => rows.map((row, i) => ({
      ...row, observedAt,
      origin: { id, path: 'items[' + i + ']' },
      sameType: sameType?.includes(row.asin),
      inherited: inherited.includes(row.asin),
      monthlySales: isRepresentative(row) ? row.monthlySales : null,
    }));
  for (const page of ordinaryPages) {
    const { ref, keyword } = page;
    terms.add(keyword);
    const index = page.rows.findIndex((r) => r.asin === state.asin);
    if (index >= 0) targets.push({ id: ref.id, path: 'items[' + index + ']', row: page.rows[index] });
    if (!typePages.includes(ref.id)) continue;
    const rows = annotate(page.rows, page);
    ordinary.push(...rows);
    pages.push({ keyword, id: ref.id, hasMore: page.page?.hasMore, tailUnits: rows.at(-1)?.monthlySales });
  }
  const market = { ordinary, supplement, pages, asOf: state.asOf,
    complete: (answer.marketComplete === true || Boolean(fixed)) && ordinary.length > 0 &&
      pages.every((page) => typeof page.hasMore === 'boolean') && Array.isArray(sameType) };
  // Reuse the ordinary draw until a valid supplement, including an empty
  // final page, changes the sample or closes an outstanding request.
  let cohort;
  const sample = () => cohort ??= launches({ market });
  const required = pages.some((p) => p.hasMore) ? sample().supplement : [];
  if (Object.keys(answer.supplement ?? {}).some((word) => !required.includes(word)))
    throw Error('已到末页或无需再补同词新品页');
  for (const page of pages) {
    const { keyword } = page;
    if (!required.includes(keyword)) continue;
    const extra = pick([12, 13], 'asin_list', (p) => p.keyword === keyword && newcomerQuery(p, state.asOf),
      answer.supplement?.[keyword], '新品页与普通页');
    if (!extra) continue;
    const { body, issue } = extra;
    page.supplemented = !issue && Array.isArray(body.items) && !body.page?.truncated &&
      (body.page?.cursor == null || Number(body.page.cursor) === 0) &&
      (!body.dataMode || body.dataMode === 'NEAR_30_DAYS');
    if (page.supplemented) {
      supplement.push(...annotate(body.items, extra));
      cohort = undefined;
    } else gap([12, 13], issue ?? 'missing', '新品页已查，未取得有效同口径结果', { keyword });
  }
  return { market, terms, targets, sample };
}

function requireResearch(state) {
  if (state.step !== 'research' || !profitable(state)) throw Error('尚未通过盈利调查');
}

const monthlyMetrics = ['purchaseVolume', 'searchVolume'];
const trendScope = (keyword, channel) => (p) =>
  wordKey(p.keyword) === wordKey(keyword) &&
  (channel === 'MONTH' ? !p.granularity || p.granularity === channel : (p.gprop ?? 'WEB') === channel);

// Reuse the same child attribution, completeness and cohort rules that will
// score the answer. The request supplies semantic choices, never an amount,
// a precomputed rank or permission to buy a second page.
export function checkResearchRead(ledger, state, { tool, provider, params, evidence = {} }, reuseId) {
  requireResearch(state);
  const sources = researchSources(ledger, state, reuseId);
  const { find, history } = sources;
  const origin = providerFor(tool);
  if (provider && provider !== origin) throw Error('评分请求来源不符');
  const p = observation(origin, tool, params).fields;
  const prior = (match) => find(tool, match).length > 0;
  if (tool === 'asin_review_list') {
    const first = find(tool, (r) => r.asin === state.asin, history);
    if (!coversLowStars(p)) throw Error('评论必须覆盖 1～3 星');
    if (!first.length) {
      if (p.asin !== state.asin) throw Error('首次评论须查目标子体');
    } else if (first.length !== 1 || ![state.asin, state.target.parent].includes(p.asin) ||
        history.some((r) => r.tool === tool && !first.includes(r.id) && r.id !== reuseId) ||
        !feedbackFor(state, first, sources).canSupplement) throw Error('评论补查条件或次数不符');
    return;
  }
  if (tool === 'category_report_detail') {
    const match = (r) => categoryScope(r, state.target.nodeIdPath);
    if (!match(p) || prior(match)) throw Error('类目或样本口径不符或同批已查');
    return;
  }
  if (tool === 'keyword_asin_list') {
    const match = (r) => primaryScope(r, state.asin);
    if (!match(p) || (!reuseId && p.asins.length !== 1) || prior(match) ||
        (p.includefields?.length && !['keyword', p.asins.length === 1 ? 'trafficShare' : 'matchedAsins']
          .every((key) => p.includefields.includes(key)))) throw Error('反查子体、流量字段或范围不符或同批已查');
    return;
  }
  if (tool === 'market_get_asin_keyword_signals') {
    const match = (r) => fallbackScope(r, state.asin);
    if (!match(p) || prior(match) || !needsFallback(trafficFor(state.asin, { reverse: evidence.reverse }, sources).status))
      throw Error('SIF 补反查缺少同一子体的 30 天有效缺口或已查过');
    return;
  }
  const selection = { marketComplete: Array.isArray(evidence.sameType), ...evidence };
  const { market, terms, sample } = productPages(state, selection, ledger, sources);
  if (tool === 'asin_list' || tool === exposureTool) {
    if (!market.complete) throw Error('先选产品类型页并核对同类商品');
    const cohort = sample();
    if (tool === 'asin_list') {
      if (!newcomerQuery(p, state.asOf) || prior((r) => r.keyword === p.keyword && newcomerQuery(r, state.asOf)) ||
          !cohort.supplement.includes(p.keyword)) throw Error('已到末页或无需再补同词新品页');
    } else if (!selectedExposure(p, cohort.selected) ||
        prior((r) => exposureScope(r, p.asin))) throw Error('曝光只查入选新品子体近 30 天一次');
    return;
  }
  trafficFor(state.asin, evidence, sources, terms);
  const choices = selectedWords(sources, evidence, terms);
  if (tool === 'keyword_trend' || tool === 'keyword_google_trend') {
    const monthly = tool === 'keyword_trend';
    const channel = monthly ? 'MONTH' : p.gprop ?? 'WEB';
    const match = trendScope(choices.mainKeyword, channel);
    if (!choices.mainKeyword || !match(p) || (!monthly && !['WEB', 'SHOPPING'].includes(channel)) ||
        (monthly && p.metrics && !monthlyMetrics.every((v) => p.metrics.includes(v))) || prior(match))
      throw Error('需求趋势须先选通用主词，同渠道只查一次');
    if (!monthly && !reuseId) {
      const inside = trends({ mainKeyword: choices.mainKeyword }, sources, state.asOf).filter((r) => r.channel === 'MONTH');
      if (!inside.length || inside.some((r) => ['requested', 'held'].includes(r.status)) ||
          (inside.some(usableTrend) && !nonemptyStr(evidence.trendGap)))
        throw Error('先查站内主词趋势，已有站内依据须说明影响需求判断的缺口才补站外趋势');
    }
    return;
  }
  if (tool === 'keyword_batch_info' || tool === 'market_assess_keyword_promotion') {
    const seller = tool === 'keyword_batch_info';
    const quoted = bidRows({ ...evidence, ...choices }, sources, state.asOf, []);
    if (!Array.isArray(p.keywords) || !p.keywords.length || (seller && (p.keywords.length > 20 || p.month)) ||
        new Set(p.keywords.map(wordKey)).size !== p.keywords.length ||
        !p.keywords.every((k) => {
          const row = quoted.find((r) => wordKey(r.keyword) === wordKey(k));
          if (!row) return false;
          if (reuseId) return !prior((r) => asksFor(r, k));
          return seller ? row.sellerStatus === 'not_requested' && !row.supporting_signals : canQuote(row);
        })) throw Error('只查预选通用购买词，卖家精灵缺价才补 SIF 固定精准价一次');
    return;
  }
  throw Error('评分请求用途不符');
}

const positive = (n) => Number.isFinite(n) && n > 0;
const asksFor = (p, keyword) => Array.isArray(p.keywords) && p.keywords.some((v) => wordKey(v) === wordKey(keyword));
const canQuote = (row) => ['missing', 'empty', 'zero', 'NO_DATA'].includes(row.sellerStatus) &&
  row.sifStatus === 'not_requested';

function bidRows(answer, sources, asOf, citations) {
  const { pick, request, gap } = sources;
  const { keywords, bidSnapshot, bidSif } = answer;
  function quote(keyword, tool, supplied) {
    const seller = tool === 'keyword_batch_info';
    const records = seller ? 'items' : 'assessments';
    const field = seller ? 'exactPpc' : 'supporting_signals.cpc_fixed_exact';
    const rows = (body) => Array.isArray(body[records]) ? body[records] : [];
    const matches = (r) => wordKey(r?.keyword) === wordKey(keyword);
    const price = (r) => seller ? r?.exactPpc : r?.supporting_signals?.cpc_fixed_exact;
    const match = (p) => asksFor(p, keyword);
    const acceptable = (r, body) => (!r.resultStatus || r.resultStatus === 'success') &&
      (!r.currency || r.currency === 'USD') && (!r.marketplace || r.marketplace === 'US') &&
      (seller && !body.currency || body.currency === 'USD');
    const ids = [supplied ?? []].flat().filter((id) => match(request(id, tool)));
    if (ids.length > 1) throw Error('同一词报价原件不唯一');
    const raw = pick([3], tool, match, ids[0], '购买词报价 ' + keyword, ({ body }) =>
      rows(body).some((r) => matches(r) && acceptable(r, body) && positive(price(r))));
    if (!raw || raw.issue) return { status: raw?.issue ?? 'not_requested' };
    const { body, params, ref } = raw;
    const month = body.month;
    if (seller && month && (!/^\d{4}(0[1-9]|1[0-2])$/.test(month) ||
      String(month) > asOf.slice(0, 7).replace('-', '') || (params.month && String(params.month) !== String(month))))
      return { status: 'period' };
    const found = rows(body).filter(matches);
    if (found.length > 1) return { status: 'ambiguous' };
    const [row] = found;
    const cut = coverageIssue(body);
    if (!row) return { status: cut ?? (Array.isArray(body[records]) && !body[records].length ? 'empty' : 'missing') };
    if (!acceptable(row, body)) return { status: row.resultStatus === 'no_data' ? cut ?? 'NO_DATA' : 'invalid' };
    const amount = price(row);
    const path = records + '[' + rows(body).indexOf(row) + '].';
    const refFor = (key) => ({ id: ref.id, keyword, path: path + key });
    return { status: positive(amount) ? 'observed' : cut ?? (amount === 0 ? 'zero' : 'missing'),
      price: positive(amount) ? amount : undefined, month, volume: row.searchVolume,
      priceRef: refFor(field), volumeRef: refFor('searchVolume') };
  }
  for (const [tool, supplied] of [['keyword_batch_info', bidSnapshot], ['market_assess_keyword_promotion', bidSif]])
    for (const id of [supplied ?? []].flat())
      if (!keywords.some((k) => asksFor(request(id, tool), k))) throw Error('报价与已选购买词不符');
  return keywords.map((keyword) => {
    const seller = quote(keyword, 'keyword_batch_info', bidSnapshot);
    const sif = quote(keyword, 'market_assess_keyword_promotion', bidSif);
    const row = { keyword, month: seller.month, searchVolume: seller.volume, exactPpc: seller.price,
      supporting_signals: sif.price ? { cpc_fixed_exact: sif.price } : undefined,
      sellerStatus: seller.status, sifStatus: sif.status };
    if (seller.price) citations.push(seller.priceRef);
    if (seller.volume != null && (seller.price || sif.price)) citations.push({ ...seller.volumeRef, month: seller.month });
    if (sif.price) citations.push(sif.priceRef);
    if (!seller.price && !sif.price) {
      const reason = seller.status === 'not_requested' && sif.status === 'not_requested'
        ? '尚未查已选通用词的卖家精灵精准竞价' : canQuote(row)
          ? '卖家精灵缺有效精准价，授权和额度允许时补一次 SIF 固定精准价' : '已查仍无适用精准价，不重复查询';
      gap([3], canQuote(row) || sif.status !== 'not_requested' ? sif.status : seller.status, reason,
        { keyword, seller: seller.status, sif: sif.status });
    }
    return row;
  });
}

function monthGaps(series, first, last) {
  const index = (m) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5));
  const present = new Set(series.map((r) => r.date).filter((m) => m >= first && m <= last && validIsoDate(m + '-01')));
  return index(last) - index(first) + 1 - present.size;
}

// Compare observed complete months with the same month last year. A missing
// month is not zero. A zero baseline never yields a growth percentage.
const usableTrend = (d) => d.count > 0 && ['observed', 'zero'].includes(d.status);
function trends(answer, sources, asOf) {
  const result = [];
  const keyword = answer.mainKeyword;
  const requests = { MONTH: answer.trend, WEB: answer.web, SHOPPING: answer.shopping };
  if (!keyword && Object.values(requests).some((r) => r != null))
    throw Error('先选有出处的需求趋势主词');
  if (!keyword) return result;
  const from = String(Number(asOf.slice(0, 4)) - 3) + asOf.slice(4);
  for (const [channel, supplied] of Object.entries(requests)) {
    const monthly = channel === 'MONTH';
    const field = monthly ? 'granularity' : 'gprop';
    const verified = (body) => wordKey(body.keyword) === wordKey(keyword) && body[field] === channel;
    const raw = sources.pick([5], monthly ? 'keyword_trend' : 'keyword_google_trend',
      trendScope(keyword, channel), supplied, '需求趋势词或渠道',
      ({ body }) => verified(body) && !coverageIssue(body) && body.series);
    if (!raw) continue;
    const { body, issue } = raw;
    const id = raw.ref?.id;
    if (supplied && !issue && ((body.keyword && wordKey(body.keyword) !== wordKey(keyword)) ||
        (body[field] && body[field] !== channel)))
      throw Error('需求趋势词或渠道不符');
    const valid = verified(body) && !issue;
    const problem = issue ?? (valid ? coverageIssue(body) : 'scope');
    const inRange = monthly ? (date) => validIsoDate(date + '-01') && date < asOf.slice(0, 7)
      : (date) => validIsoDate(date) && date >= from && date <= asOf;
    for (const metric of monthly ? monthlyMetrics : ['interest']) {
      const data = body.series?.[metric];
      const series = valid && Array.isArray(data) ? data : [];
      const points = series.filter(({ date, value }) => Number.isFinite(value) && value >= 0 && inRange(date));
      const samples = new Map(points.map((p) => [p.date, p.value]));
      const dates = [...samples.keys()].sort();
      const status = problem ??
        (samples.size !== points.length ? 'ambiguous' : samples.size ?
          points.every((p) => p.value === 0) ? 'zero' : 'observed' :
          Array.isArray(data) && !data.length ? 'empty' : 'missing');
      const absentMonths = monthly && dates.length > 1 ? monthGaps(series, dates[0], dates.at(-1)) : 0;
      const yoy = monthly
        ? points.map(({ date, value }) => {
            const prior = samples.get(String(Number(date.slice(0, 4)) - 1) + date.slice(4));
            return { date, value, prior: prior ?? null, change: prior > 0 ? value / prior - 1 : null };
          })
        : undefined;
      result.push({
        id,
        path: 'series.' + metric,
        keyword,
        channel,
        metric,
        count: samples.size,
        from: dates[0], through: dates.at(-1),
        missing: absentMonths + series.filter((p) => p.value == null).length,
        ...(absentMonths && { absentMonths }),
        requestedThrough: body.requestedEndDate,
        observedAt: raw.observedAt,
        yoy,
        status,
      });
    }
  }
  return result;
}

// Resolve a short product quote against a verified target original. A peer's
// package, a supplier's description and an unsupported material label cannot
// establish the design or protection of the US retail item.
function productEvidence(state, ledger, targets, feedback) {
  const { asin, asOf } = state;
  const reviews = new Map(feedback.rows.map((row) => [row.reviewId, row]));
  const saved = state.facts.packageRefs?.find((r) => r.id === state.terms?.catalog);
  let attributes;
  function catalog() {
    if (!saved) return {};
    const { ref, body, params } = receipt(ledger, saved.id, 'sp_api_read_only', 'sp_api');
    if (ref.day !== asOf || digest(ref) !== digest(saved)) throw Error('目标目录原件已变化');
    const requested = params.parameters?.includedData;
    if (requested && !requested.includes('attributes')) return {};
    const nodes = collectCatalogItemNodes(body).filter((node) => node.asin === asin);
    return nodes.length === 1 ? nodes[0].attributes ?? {} : {};
  }
  function locate({ source, quote }, id) {
    if (!nonemptyStr(quote) || !['target', 'catalog', 'material'].includes(source)) return;
    const durability = id === 17 || id === 18;
    if (source !== 'target' || durability) attributes ??= catalog();
    // A material label repeated in the title is still only a label.
    if (durability && Array.isArray(attributes.material) && attributes.material.some((r) =>
      nonemptyStr(r?.value) && r.value.trim().toLowerCase() === quote.trim().toLowerCase()
    )) return;
    if (source === 'target' || source === 'material') {
      for (const { id: page, path, row } of targets)
        for (const key of ['title', 'sku'])
          if (nonemptyStr(row[key]) && row[key].includes(quote)) return { id: page, path: path + '.' + key, asin };
    }
    if (source === 'target') return;
    for (const key of [
      'bullet_point', 'product_description', 'special_feature', 'included_components', 'item_name',
      'finish_type', 'care_instructions', 'specific_uses_for_product', 'material',
    ]) {
      if (key === 'material' && durability) continue;
      const values = attributes[key];
      if (!Array.isArray(values)) continue;
      const index = values.findIndex((row) =>
        (row?.marketplace_id ?? row?.marketplaceId ?? US) === US && nonemptyStr(row?.value) && row.value.includes(quote)
      );
      if (index >= 0) return { id: saved.id, path: 'attributes.' + key + '[' + index + '].value', asin };
    }
  }
  return (id, grade, material) => {
    if (id === 17 && !nonemptyStr(grade.condition)) return [];
    const ids = grade.reviewIds ?? [];
    if (!Array.isArray(ids)) return [];
    const rows = [...new Set(ids)].map((key) => reviews.get(key));
    if (!rows.every(Boolean)) return [];
    const feedbackRefs = rows.map(({ id, path, asin, reviewId }) => ({ id, path, asin, reviewId, fields: ['content'] }));
    if (grade.source === 'reviews') return feedbackRefs;
    const product = locate(grade, id);
    if (!product) return [];
    if (grade.source !== 'material') return [product, ...feedbackRefs];
    if (![17, 18].includes(id) || !publicSource(material, asOf) || !nonemptyStr(material.question)) return [];
    return [product, ...feedbackRefs, material];
  };
}

function sourcedGrades(answer, product, demand, traffic) {
  const out = publicGrades(answer.checks);
  const evidenceRefs = { 20: answer.checks.rights.sources, 21: answer.checks.access.sources };
  for (const id of [5, 6, 14, 15, 17, 18, 19]) {
    const grade = answer.judgements?.[id];
    if (!nonemptyStr(grade?.source) || !nonemptyStr(grade.reason)) continue;
    let citations = [];
    if (id === 5 && grade.source === 'demand')
      citations = demand.filter(usableTrend)
        .map(({ id, path, keyword }) => ({ id, path, keyword }));
    else if (id === 6 && grade.source === 'traffic') citations = traffic;
    else if (id === 5 || id === 6) continue;
    else citations = product(id, grade, answer.material);
    if (citations.length) {
      const { quote, ...judgement } = grade;
      out[id] = ['target', 'catalog', 'material'].includes(grade.source) ? grade : judgement;
      evidenceRefs[id] = citations;
    }
  }
  return { judgements: out, evidenceRefs };
}

// Both economics items come from the same lowest combined scenario. Keep the
// original price series and fee observation tied to that scenario only.
function profitSources(state, index) {
  const scenario = state.scenarios[index];
  const option = state.prices?.options[index];
  const common = [];
  if (option) {
    common.push({ path: 'prices.options[' + index + ']' });
    for (const row of [state.prices.target, ...state.prices.peers]) {
      if (row?.ref && option.asins.includes(row.asin) && row.history?.selected)
        common.push({ id: row.ref.id, path: 'series.' + row.history.selected.key, asin: row.asin });
    }
  }
  if (state.supply.selected?.receipt) common.push({ path: 'supply.selected.receipt' });
  if (state.facts.package) common.push({ path: 'facts.package' });
  const fee = state.facts.referral?.find((r) => r.asin === state.asin && r.saleUsd === scenario.saleUsd);
  if (fee?.evidence?.id)
    common.push({ id: fee.evidence.id, asin: fee.asin, path: 'FeesEstimateResult.FeesEstimate.FeeDetailList' });
  const path = 'scenarios[' + index + '].';
  if (scenario.basis) common.push({ path: path + 'basis' });
  return (field) => [{ path: path + (scenario.exact?.[field] != null ? 'exact.' : '') + field }, ...common];
}

function exposures(selected, supplied, sources) {
  const requested = new Map(), rows = [];
  for (const id of supplied ?? []) {
    const p = sources.request(id, exposureTool);
    if (!selectedExposure(p, selected) || requested.has(p.asin))
      throw Error('曝光必须对应入选的同一新品子体且不重复');
    requested.set(p.asin, id);
  }
  for (const { asin } of selected) {
    const valid = (n) => Number.isFinite(n) && n >= 0 && n <= 1;
    const raw = sources.pick([13], exposureTool, (p) => exposureScope(p, asin), requested.get(asin), '新品子体曝光',
      ({ body }) => exposureView(body, asin) && valid(body.overview?.nf?.ratio));
    if (!raw) {
      sources.gap([13], 'not_requested', '入选新品尚缺同一子体近 30 天自然曝光', { asin });
      continue;
    }
    const { ref, body, params, issue } = raw;
    if (!exposureView(body, asin)) {
      if (requested.has(asin)) throw Error('曝光子体或周期不符');
      sources.gap([13], 'scope', '已查曝光，返回的子体或统计周期不符', { asin });
    } else if (issue || !valid(body.overview?.nf?.ratio))
      sources.gap([13], issue ?? 'missing', '已查该子体，未取得有效自然曝光占比', { asin });
    else rows.push({ id: ref.id, ...params, overview: body.overview });
  }
  return rows;
}

// Both the operator's progress view and the final assessment use the same
// request scope, selected words and launch sample. Gaps do not dispatch reads.
function researchData(ledger, state, answer) {
  const { asin, asOf, target } = state;
  const sources = researchSources(ledger, state);
  const { pick, gap, refs, researchGaps } = sources;
  const { market, terms, targets, sample } = productPages(state, answer, ledger, sources);
  const items = Object.keys(categoryFields).map(Number);
  const tool = 'category_report_detail';
  const usable = ({ body }) => categorySample(body, target.nodeIdPath) &&
    Object.values(categoryFields).some((key) => Number.isFinite(body[key]));
  const report = pick(items, tool, (p) => categoryScope(p, target.nodeIdPath), answer.category, '类目或统计口径', usable);
  if (answer.category && report.body.categoryId && report.body.categoryId !== target.nodeIdPath) throw Error('类目不符');
  const category = report && !report.issue && usable(report) ? report : null;
  if (!report && !sources.own.some((r) => r.tool === tool)) gap(items, 'not_requested', '尚未查同类目近 30 天报告');
  else if (!category && report?.issue !== 'ambiguous') gap(items, report?.issue ?? 'scope',
    report?.issue === 'period' ? '类目报告日期不适用，保留来源日' : '已查，类目、样本或统计口径未核实',
    { id: report?.ref.id, ...report?.period });

  const reverse = trafficFor(asin, answer, sources, terms);
  const words = selectedWords(sources, answer, terms);
  const chosen = { ...answer, ...words };
  const trafficEvidence = trafficDetails(asin, reverse, words.brandKeywords);
  if (!trafficEvidence.source && !needsFallback(reverse.status) && reverse.status !== 'ambiguous')
    gap([6], reverse.status, reverse.status === 'not_requested' ? '尚未查目标子体近 30 天实际入口' : '已查，缺有效的同子体入口结构');
  if (reverse.fallbackStatus && reverse.fallbackStatus !== 'not_requested' && !trafficEvidence.source)
    gap([6], reverse.fallbackStatus, 'SIF 已补查，仍缺有效入口结构，不再补查');
  if (trafficEvidence.source && !answer.judgements?.[6]) gap([6], 'judgement', '已有流量结构，待结合品牌依赖与泛词判断购买意图');
  const quotes = [];
  const bids = bidRows(chosen, sources, asOf, quotes);
  const missing = bids.filter((row) => !row.exactPpc && !row.supporting_signals);
  const checked = missing.every((r) => [r.sellerStatus, r.sifStatus].every((status) =>
    ['empty', 'zero', 'missing', 'NO_DATA', 'failed'].includes(status)));
  const remainingRepresentative = checked && nonemptyStr(answer.remainingReason) && answer.remainingRepresentative !== false;
  if (!bids.length) gap([3], 'not_selected', '先按购买意图选择有出处的通用购买词，再查精准竞价');
  else if (missing.length && missing.length < bids.length && checked && !nonemptyStr(answer.remainingReason))
    gap([3], 'judgement', '部分词已补查仍缺价，待说明其余词能否代表主要购买需求');
  const demand = trends(chosen, sources, asOf);
  if (!words.mainKeyword) gap([5], 'not_selected', '先选有出处的通用主词');
  else if (!demand.length) gap([5], 'not_requested', '尚未查主词月购买量与搜索量');
  else if (!demand.some(usableTrend))
    gap([5], demand[0].status, '已有趋势记录，缺有效主词序列');
  else if (!answer.judgements?.[5]) gap([5], 'judgement', '已有主词趋势，待判断需求机会');

  const cohort = market.complete ? sample() : null;
  if (!market.complete) gap([12, 13], 'not_selected', '待确认普通产品词页面、同类商品和继承旧评价的子体');
  else {
    for (const keyword of cohort.supplement)
      if (!researchGaps.some((g) => g.items.includes(12) && g.keyword === keyword))
        gap([12, 13], 'not_requested', '普通页仍有后续且末位销量未排除更优新品，待补同词新品页', { keyword });
    if (cohort.pending.length) gap([12, 13], 'pending', '部分新品身份、估销、评分人数或基准待核', { families: cohort.pending });
  }
  const exposure = exposures(cohort?.selected ?? [], answer.exposure, sources);
  const feedback = feedbackFor(state, answer.reviews, sources);
  return { refs, researchGaps, pending: [...sources.pending], category, reverse, trafficEvidence, words, quotes, bids, remainingRepresentative,
    demand, feedback, exposure, market, sample, targets };
}

export function researchStatus(ledger, state, evidence = {}) {
  requireResearch(state);
  const { researchGaps, pending, trafficEvidence, words, reverse, bids, demand, sample } = researchData(ledger, state, evidence);
  const cohort = sample();
  return { researchGaps, pending, trafficEvidence, ...words, entries: reverse.portions, bids, demand,
    cohort: { ...cohort, selected: cohort.selected.map(({ asin, family, origin }) => ({ asin, family, origin })) } };
}

export function research(state, answer, ledger) {
  requireResearch(state);
  const { asin, asOf, target, facts } = state;
  if (
    !validIsoDate(asOf) ||
    target.asin !== asin ||
    state.spec?.asin !== asin ||
    state.spec.version !== state.version ||
    facts.asin !== asin ||
    state.scenarios.some((s) => s.returnRate !== facts.returnRate)
  )
    throw Error('评分对象与利润不符');
  const risk = clearance(answer.checks, state);
  const base = { risk, checks: answer.checks };
  if (risk === 'excluded') return { ...base, step: 'closed', outcome: 'excluded', missing: [] };
  if (risk === 'pending') return { ...base, step: 'research', missing: ['权利或准入依据不完整'] };
  if (!nonemptyStr(answer.entryReason) || !nonemptyStr(answer.counterEvidence)) throw Error('缺入场理由或反证');

  const { refs, researchGaps, pending, category, reverse, trafficEvidence, words, quotes, bids, remainingRepresentative,
    demand, feedback, exposure, market, targets } = researchData(ledger, state, answer);
  if (pending.length) throw Error('本款评分原件在途或未决，核清后再提交 ' + pending.join('、'));
  const product = productEvidence(state, ledger, targets, feedback);
  const { judgements, evidenceRefs } = sourcedGrades(answer, product, demand, reverse.entries);
  const rate = facts.returnEvidence;
  const evidence = {
    asin, asOf,
    nodeIdPath: target.nodeIdPath,
    returnRate: rate?.source_id?.id && rate.source_field && rate.value === facts.returnRate ? rate.value : null,
    category: category && { ...category.body, observedAt: category.observedAt },
    judgements,
    bids,
    remainingRepresentative,
    traffic: reverse.traffic,
    exposure,
    market,
  };
  const assessment = score(state.scenarios, evidence);
  if (assessment.bid.price == null && !researchGaps.some((g) => g.items.includes(3)))
    researchGaps.push({ items: [3], status: 'missing', reason: '缺有效同月搜索量、总量为零或口径冲突，不能合价' });
  const selected = assessment.market?.selected ?? [];
  const profit = profitSources(state, assessment.scenarios[0].index);
  evidenceRefs[1] = profit('margin');
  evidenceRefs[2] = profit('contributionUsd');
  evidenceRefs[3] = quotes.filter(({ path }) => assessment.bid.method !== 'single' || !path.endsWith('.searchVolume'));
  if (category) {
    for (const [item, path] of Object.entries(categoryFields)) evidenceRefs[item] = [{ id: category.ref.id, path }];
    evidenceRefs[10].push({ id: category.ref.id, path: 'sampleProducts' });
    const unavailable = assessment.items.filter((r) => categoryFields[r.id] && r.status === 'unknown').map((r) => r.id);
    if (unavailable.length) researchGaps.push({ items: unavailable, status: 'missing', reason: '类目样本或对应指标缺有效字段' });
  }
  const cohort = [...market.ordinary, ...market.supplement];
  const families = new Set(cohort.filter((r) => r.sameType).map((r) => r.parent || r.asin));
  evidenceRefs[12] = cohort.filter((r) => families.has(r.parent || r.asin)).map((r) => ({
    ...r.origin,
    asin: r.asin,
    fields: ['parent', 'availableDate', 'monthlySales', 'reviewCount'].filter((key) => r[key] != null),
  }));
  // A verified absence of independent launches is a real zero for both
  // items. Otherwise cite only the selected children with a usable ratio.
  evidenceRefs[13] = selected.length
    ? exposure.filter((r) => selected.some((s) => s.asin === r.asin && s.natural != null))
        .map(({ id, asin }) => ({ id, asin, path: 'overview.nf.ratio' }))
    : evidenceRefs[12];
  if (evidence.returnRate != null) {
    const source = { id: rate.source_id.id, path: rate.source_field };
    evidenceRefs[16] = [source];
    if (rate.fallback_used) {
      const leaf = rate.missing_leaf_receipt ?? rate.source_id;
      const { body, ref } = receipt(ledger, leaf.id, 'category_demand_report');
      if (digest(ref) !== digest(leaf)) throw Error('退货率原件已变化');
      const path = body.dataStatus === 'NO_DATA' ? 'dataStatus'
        : body.ratioComparison === null ? 'ratioComparison' : 'ratioComparison.returnRatio';
      evidenceRefs[16].push({ id: leaf.id, path });
    }
    evidenceRefs[1].push(source);
    evidenceRefs[2].push(source);
  }
  for (const { id, status } of assessment.items) {
    if (status !== 'unknown') continue;
    delete evidenceRefs[id];
    delete judgements[id];
  }
  return {
    ...base,
    entryReason: answer.entryReason,
    counterEvidence: answer.counterEvidence,
    judgements,
    score: assessment,
    refs,
    evidenceRefs,
    bids,
    demand,
    feedback,
    reverseStatus: reverse.status,
    trafficEvidence,
    researchGaps,
    ...words,
    step: 'blind',
    missing: ['独立核验原件'],
  };
}
