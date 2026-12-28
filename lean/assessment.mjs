import { cost, costFacts, goodsBound, packagingRescue } from './cost.mjs';
import { quote, sourcing } from './sourcing.mjs';
import { score, launches } from './score.mjs';
import { isRepresentative } from './domestic-us.mjs';
import { BUSINESS_THRESHOLDS as limits } from '../src/business-thresholds.mjs';
import { digest, receipt, optionalReceipt, evidencePages, newcomerQuery } from './receipts.mjs';
import { collectCatalogItemNodes, US } from '../src/adapters/sp-api.mjs';
import { validIsoDate, validEvidenceDate } from '../src/utils/dates.mjs';
import { nonemptyStr } from '../src/utils/objects.mjs';
import { reviewBelongsToChild } from '../src/provider-guards.mjs';

export function profitability(prices, offers, facts, options) {
  if (!prices.options.length) throw Error('尚无达标售价');
  const evaluated = offers.map((offer) => {
    if (!offer.valid) return offer;
    const scenarios = prices.options.map((price) => cost(price.saleUsd, offer.goodsCnyPerSet, facts, price.coupon));
    return { ...offer, scenarios };
  });
  const result = sourcing(evaluated, { ...options, scenarioCount: prices.options.length });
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
    const id = key(selection);
    const old = supersedes ? saved.find((q) => q.receipt?.sha256 === supersedes) : entries.get(id);
    if (supersedes && old?.selection.offer !== selection.offer) throw Error('报价纠正对象不符');
    if (old && digest([old.selection, old.receipt]) === digest([selection, receipt])) continue;
    if (old && !nonemptyStr(answer.reason)) throw Error('须注明报价纠正依据');
    const supplement = old && old.receipt?.sha256 !== receipt?.sha256;
    if (supplement && (old.rechecked || !receipt?.sha256)) throw Error('同一报价只允许凭新证据补核一次');
    if (old) entries.delete(key(old.selection));
    entries.set(id, { selection, receipt, rechecked: Boolean(old?.rechecked || supplement) });
  }
  return [...entries.values()];
}

// A later visit can add evidence, but cannot erase another page or supplier.
function combineMaterial(saved, incoming) {
  if (!incoming || !saved) return incoming ?? saved;
  const merge = (key) =>
    Array.from(
      new Map(
        [...(saved[key] ?? []), ...(incoming[key] ?? [])].map((ref) => [digest([ref.offer, ref.sha256]), ref])
      ).values()
    );
  return { target: incoming.target ?? saved.target, results: merge('results'), details: merge('details') };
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
  const pricesClosed = !state.pendingComparison && prices.missing.every((asin) => {
    const row = [prices.target, ...prices.peers].find((price) => price?.asin === asin);
    return (
      (['failed', 'insufficient', 'truncated'].includes(row?.status) ||
        (row?.status === 'not_requested' && state.unavailablePrices?.includes(asin))) &&
      nonemptyStr(priceGaps[asin])
    );
  });
  // Calculate the physical upper limit without manufacturing a zero-cost offer.
  // One unresolved price, parcel or fee keeps the investigation open.
  base.bounds = prices.options.map((p) => goodsBound(p.saleUsd, facts, p.coupon));
  if (pricesClosed && base.bounds.length && base.bounds.every((b) => b.meetsFloor === false))
    return { ...base, step: 'closed', outcome: 'below_margin_bound', missing: [] };
  const quotes = quoteInputs(state, answer);
  const cache = new Map();
  const offers = quotes.map(({ selection, receipt }) => quote({ selection, receipt, root, spec, window }, cache));
  const results = state.offerPages?.map((p) => p.ref).filter(Boolean);
  const pages = results?.length ? { results } : null;
  const material = combineMaterial(combineMaterial(state.material, pages), answer.material);
  const supply = profitability(prices, offers, facts, {
    spec,
    pricesClosed,
    exhaustion,
    thirdLead,
    material,
    knownOffers: state.knownOffers,
    offerPages: state.offerPages,
    root,
  });
  if (supply.factories === limits.max_1688_factories_to_check && !state.thirdLead)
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
  if (supply.action === 'stop') {
    const rescue = packagingRescue(base.scenarios, facts, answer.trim);
    return {
      ...base,
      step: 'closed',
      rescue,
      outcome: rescue.eligible ? 'pending_packaging' : 'below_margin',
      missing: [],
    };
  }
  if (supply.action === 'continue') return { ...base, step: 'research', missing: ['评分资料及公开初查'] };
  const gaps = {
    wait_quote: supply.estimateUnresolved ? '高成本估算未过线，待核常规复购价' : '缺可核同套报价',
    wait_cost: '核准售价与费用',
    check_second: '核第二家独立供应商',
    check_third: '核具体第三家线索',
  };
  const missing = [gaps[supply.action], ...base.bounds.flatMap((b) => b.missing ?? []),
    ...base.scenarios.flatMap((s) => s.missing ?? [])];
  if (state.pendingComparison) missing.push('补普通产品词首页，核竞品价与包装');
  for (const item of offers) if (!item.valid && item.selection?.reason) missing.push(item.selection.reason);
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

export function clearance({ rights, access, asin, version } = {}, state) {
  if (state && (asin !== state.asin || version !== state.version)) return 'pending';
  const evidenced = (check) =>
    nonemptyStr(check?.feature) &&
    Array.isArray(check.sources) &&
    check.sources.length &&
    check.sources.every((source) => publicSource(source, state?.asOf));
  if ((rights?.status === 'confirmed' && evidenced(rights)) || (access?.status === 'prohibited' && evidenced(access)))
    return 'excluded';
  if (
    ![rights, access].every((c) => evidenced(c) && c.complete === true) ||
    access.status !== 'clear' ||
    access.unresolvedMandatory === true
  )
    return 'pending';
  // A non-applicable issue needs an explanation, not a fabricated citation.
  for (const kind of ['design', 'function', 'mark']) {
    const relevant = rights.sources.filter((source) => source.kind === kind);
    if (!relevant.length && !nonemptyStr(rights.inapplicable?.[kind])) return 'pending';
    if (kind !== 'mark' && relevant.some((s) => !nonemptyStr(s.locator) && !nonemptyStr(s.noMatch))) return 'pending';
  }
  if (rights.status === 'clear') return 'ordinary';
  if (
    rights.status === 'suspected' &&
    nonemptyStr(rights.identifier) &&
    nonemptyStr(rights.check) &&
    nonemptyStr(rights.risk) &&
    rights.sources.some((s) => nonemptyStr(s.locator))
  )
    return 'red';
  return 'pending';
}

function publicGrades({ rights, access }) {
  const points = rights.points;
  const allowed =
    (points === 3 && rights.status === 'clear' && !rights.remaining) ||
    (points === 1 &&
      ['internal_structure', 'neutral_packaging'].includes(rights.remaining) &&
      nonemptyStr(rights.check)) ||
    (points === 0 && rights.status === 'suspected');
  return {
    20: { points: allowed ? points : null, source: rights.feature },
    21: { points: access.points, source: access.feature },
  };
}

// A failed optional read is different from an empty response. Other failures
// (wrong account, corrupted evidence, pending dispatch) must not look like either.
function readResearch(ledger, asOf, refs) {
  return (id, tool, provider = 'sellersprite') => {
    if (id == null) return;
    const result = optionalReceipt(ledger, id, tool, provider);
    const { ref, params, body } = result;
    if (
      ref.day !== asOf ||
      params.marketplace !== 'US' ||
      (body.marketplace && body.marketplace !== 'US') ||
      (body.periodEnd && (!validEvidenceDate(body.periodEnd) || body.periodEnd.slice(0, 10) > asOf))
    )
      throw Error('评分原件日期或站点不符 ' + id);
    refs.push(ref);
    return result;
  };
}

function feedbackFor(state, ids, read) {
  const rows = new Map(),
    pages = [];
  if (ids.length > 2) throw Error('评论只能补一次');
  for (const [index, id] of ids.entries()) {
    if (index && (pages[0].status !== 'incomplete_empty' || id === ids[0])) throw Error('不满足评论补查条件');
    const { params, body, failed } = read(id, 'asin_review_list');
    if (params.asin !== state.asin && !(index && state.target.parent && params.asin === state.target.parent))
      throw Error('评论页不属于目标款');
    const low = [1, 2, 3];
    if (params.star != null && (!Array.isArray(params.star) || !low.every((star) => params.star.includes(star))))
      throw Error('评论未覆盖 1～3 星');
    const reviews = body.reviews;
    let hasText = false;
    for (const [i, r] of (Array.isArray(reviews) ? reviews : []).entries()) {
      if (!low.includes(r.star) || !nonemptyStr(r.content)) continue;
      hasText = true;
      if (
        !reviewBelongsToChild(r, state.asin, state.target.sku, state.target.parent) ||
        r.market !== 'US' ||
        !nonemptyStr(r.reviewId) ||
        rows.has(r.reviewId) ||
        (r.date && (!validEvidenceDate(r.date) || r.date.slice(0, 10) > state.asOf))
      )
        continue;
      const purchase =
        r.vine === true
          ? 'vine'
          : r.vine !== false
            ? 'unknown'
            : r.verified === true
              ? 'verified'
              : r.verified === false
                ? 'direct'
                : 'unknown';
      // Leave usernames, profile links and full review text in the protected original.
      rows.set(r.reviewId, {
        id,
        path: 'reviews[' + i + ']',
        reviewId: r.reviewId,
        star: r.star,
        date: r.date,
        asin: state.asin,
        skus: r.skus,
        purchase,
      });
    }
    const status = failed
      ? 'failed'
      : !Array.isArray(reviews)
        ? 'missing'
        : hasText
          ? 'observed'
          : body.allStarsDone === false
            ? 'incomplete_empty'
            : body.allStarsDone === true
              ? 'empty'
              : 'unknown_empty';
    pages.push({ id, asin: params.asin, status });
  }
  return {
    pages,
    rows: [...rows.values()],
    canSupplement: pages.length === 1 && pages[0].status === 'incomplete_empty',
    status: rows.size
      ? 'observed'
      : !pages.length
        ? 'not_requested'
        : pages.at(-1).status === 'observed'
          ? 'unattributed'
          : pages.at(-1).status,
  };
}

function trafficFor(asin, answer, read) {
  const primary = read(answer.reverse, 'keyword_asin_list');
  const traffic = {};
  if (!primary) return { traffic, status: 'not_requested', terms: [], entries: [] };
  const { params, body, failed } = primary;
  const { asins } = params;
  if (
    !Array.isArray(asins) ||
    !asins.includes(asin) ||
    params.variationscope !== 'CURRENT' ||
    (body.summary?.asins && !body.summary.asins.some((r) => r.asin === asin)) ||
    (body.asins && !body.asins.includes(asin)) ||
    (body.asin && body.asin !== asin) ||
    (body.dataRange && body.dataRange !== 'LAST_30_DAYS')
  )
    throw Error('反查子体或范围不符');
  const rows = [], shares = [], entries = [];
  const single = asins.length === 1;
  const validShare = (n) => Number.isFinite(n) && n > 0 && n <= 1;
  for (const [i, row] of (Array.isArray(body.items) ? body.items : []).entries()) {
    if (!nonemptyStr(row?.keyword)) continue;
    const j = !single && Array.isArray(row.matchedAsins) ? row.matchedAsins.findIndex((m) => m.asin === asin) : -1;
    if (!single && j < 0) continue;
    const share = single ? row.trafficShare : row.matchedAsins[j].trafficShare;
    rows.push(row);
    shares.push(share);
    if (validShare(share)) {
      const path = 'items[' + i + ']' + (single ? '' : '.matchedAsins[' + j + ']') + '.trafficShare';
      entries.push({ id: primary.ref.id, path, asin, keyword: row.keyword });
    }
  }
  const snapshot = body.summary?.asins?.find((row) => row.asin === asin);
  const status = failed
    ? 'failed'
    : body.dataRange !== 'LAST_30_DAYS' || !Array.isArray(body.items)
      ? 'missing'
      : snapshot?.analyzed === false
        ? 'no_snapshot'
        : !rows.length
          ? 'empty'
          : shares.every((v) => v === 0)
            ? 'zero'
            : entries.length
              ? 'observed'
              : 'missing_share';
  const terms = [];
  if (status !== 'observed') entries.length = 0;
  if (!['failed', 'missing'].includes(status)) {
    traffic.sellerSprite = { ...params, dataRange: body.dataRange, items: status === 'no_snapshot' ? [] : rows };
    terms.push(...traffic.sellerSprite.items.map((row) => row.keyword));
    if (status !== 'observed' && answer.fallback) {
      const { params: p, body: b } = read(answer.fallback, 'market_get_asin_keyword_signals', 'sif');
      if (
        p.asin !== asin ||
        (b.asin && b.asin !== asin) ||
        p.listing_search !== false ||
        b.listing_search === true ||
        p.time_type !== 'lately' ||
        Number(p.time_value) !== limits.monthly_sales_days_basis
      )
        throw Error('SIF 反查子体或范围不符');
      const top_keywords = [];
      for (const [i, row] of (Array.isArray(b.top_keywords) ? b.top_keywords : []).entries()) {
        if (!nonemptyStr(row?.keyword)) continue;
        top_keywords.push(row);
        if (validShare(row.traffic_share))
          entries.push({ id: answer.fallback, path: 'top_keywords[' + i + '].traffic_share', asin, keyword: row.keyword });
      }
      traffic.sif = { ...p, top_keywords };
      terms.push(...top_keywords.map((row) => row.keyword));
    }
  }
  return { traffic, status, terms, entries };
}

// Preserve row coordinates from the original pages. A pricing-only term can
// support a bid but must not change the launch cohort.
function productPages(state, answer, ledger, read) {
  const ordinary = [],
    supplement = [],
    pages = [],
    terms = new Set(),
    targets = [];
  const { discoveries, pages: ordinaryPages } = evidencePages(ledger, state);
  for (const { ref, path, row } of discoveries) targets.push({ id: ref.id, path, row });
  const typePages = answer.typePages ?? [];
  if (typePages.length > 3 || !typePages.every((id) => state.pages.some((p) => p.id === id)))
    throw Error('产品词页面不符');
  const annotate = (rows, id) =>
    rows.map((row, i) => ({
      ...row,
      origin: { id, path: 'items[' + i + ']' },
      sameType: answer.sameType?.includes(row.asin),
      inherited: answer.inherited?.includes(row.asin),
      monthlySales: isRepresentative(row) ? row.monthlySales : null,
    }));
  for (const page of ordinaryPages) {
    const { ref } = page;
    terms.add(page.keyword);
    const index = page.rows.findIndex((r) => r.asin === state.asin);
    if (index >= 0) targets.push({ id: ref.id, path: 'items[' + index + ']', row: page.rows[index] });
    if (!typePages.includes(ref.id)) continue;
    const keyword = page.keyword;
    const rows = annotate(page.rows, ref.id);
    ordinary.push(...rows);
    const extra = page.page?.hasMore === true && answer.supplement?.[keyword];
    let supplemented = false;
    if (extra) {
      const { params, body } = read(extra, 'asin_list');
      if (params.keyword !== keyword || !newcomerQuery(params, state.asOf)) throw Error('新品页与普通页不符');
      supplemented =
        Array.isArray(body.items) &&
        !body.page?.truncated &&
        (body.page?.cursor == null || Number(body.page.cursor) === 0) &&
        (!body.dataMode || body.dataMode === 'NEAR_30_DAYS');
      if (supplemented) supplement.push(...annotate(body.items, extra));
    }
    pages.push({
      keyword,
      id: ref.id,
      hasMore: page.page?.hasMore,
      tailUnits: rows.at(-1)?.monthlySales,
      supplemented,
    });
  }
  const market = {
    ordinary,
    supplement,
    pages,
    asOf: state.asOf,
    complete:
      answer.marketComplete === true &&
      ordinary.length > 0 &&
      pages.every((page) => typeof page.hasMore === 'boolean') &&
      Array.isArray(answer.sameType),
  };
  return { market, terms, targets };
}

// Reuse the same child attribution, completeness and cohort rules that will
// score the answer. The request supplies semantic choices, never an amount,
// a precomputed rank or permission to buy a second page.
export function checkResearchRead(ledger, state, { tool, params, evidence = {} }) {
  const read = readResearch(ledger, state.asOf, []);
  const ids = (name) => (state.reads ?? []).filter((row) => row.tool === name).map((row) => row.id);
  const prior = ids(tool);
  if (tool === 'asin_review_list') {
    if (params.star != null && (!Array.isArray(params.star) || ![1, 2, 3].every((star) => params.star.includes(star))))
      throw Error('评论必须覆盖 1～3 星');
    if (!prior.length) {
      if (params.asin !== state.asin) throw Error('首次评论须查目标子体');
    } else if (
      prior.length !== 1 ||
      ![state.asin, state.target.parent].includes(params.asin) ||
      !feedbackFor(state, prior, read).canSupplement
    )
      throw Error('评论补查条件或次数不符');
  }
  if (tool === 'market_get_asin_keyword_signals') {
    const [reverse] = ids('keyword_asin_list');
    if (
      prior.length ||
      params.asin !== state.asin ||
      params.listingSearch !== false ||
      !['no_snapshot', 'empty', 'zero', 'missing_share'].includes(trafficFor(state.asin, { reverse }, read).status)
    )
      throw Error('SIF 补反查缺少同一子体的有效缺口或已查过');
  }
  if (tool === 'asin_list' || tool === 'ops_get_listing_traffic_overview') {
    const { typePages, sameType, inherited } = evidence;
    if (!typePages?.length || !Array.isArray(sameType)) throw Error('先选产品类型页并核对同类商品');
    const supplement = {};
    for (const item of state.reads ?? [])
      if (item.step === 'research' && item.tool === 'asin_list') supplement[item.keyword] = item.id;
    const { market } = productPages(
      state,
      { typePages, sameType, inherited, marketComplete: true, supplement },
      ledger,
      read
    );
    const cohort = launches({ market });
    if (tool === 'asin_list') {
      if (
        !newcomerQuery(params, state.asOf) ||
        supplement[params.keyword] ||
        !cohort?.supplement.includes(params.keyword)
      )
        throw Error('已到末页或无需再补同词新品页');
    } else if (
      params.isListingSearch !== false ||
      !cohort?.selected.some((row) => row.asin === params.asin) ||
      prior.some((id) => read(id, tool, 'sif').params.asin === params.asin)
    )
      throw Error('曝光只查入选新品子体一次');
  }
}

function bidRows(answer, terms, read, asOf, citations) {
  const keywords = answer.keywords ?? [];
  if (!keywords.every((word) => nonemptyStr(word) && terms.has(word))) throw Error('购买词缺少出处');
  if (!keywords.length) return [];
  const snapshots = read(answer.bidSnapshot, 'keyword_batch_info');
  const promotion = read(answer.bidSif, 'market_assess_keyword_promotion', 'sif');
  const quote = (raw, rows, keyword) => {
    if (!raw || !Array.isArray(raw.params.keywords) || !raw.params.keywords.includes(keyword)) return;
    const matches = rows?.filter((r) => r.keyword === keyword) ?? [];
    if (matches.length > 1) throw Error('同一词报价冲突');
    const [row] = matches;
    if (
      row &&
      (!row.resultStatus || row.resultStatus === 'success') &&
      (!row.currency || row.currency === 'USD') &&
      (!row.marketplace || row.marketplace === 'US') &&
      (!raw.body.currency || raw.body.currency === 'USD')
    )
      return row;
  };
  const month = snapshots?.body.month;
  if (
    month &&
    (String(month) > asOf.slice(0, 7).replace('-', '') ||
      (snapshots.params.month && String(snapshots.params.month) !== String(month)))
  )
    throw Error('月搜日期不符');
  const priced = (n) => Number.isFinite(n) && n > 0;
  return keywords.map((keyword) => {
    const seller = quote(snapshots, snapshots?.body.items, keyword);
    const sif = quote(promotion, promotion?.body.assessments, keyword);
    const signals = promotion?.body.currency === 'USD' ? sif?.supporting_signals : null;
    if (seller) {
      const path = 'items[' + snapshots.body.items.indexOf(seller) + '].';
      if (priced(seller.exactPpc)) citations.push({ id: snapshots.ref.id, keyword, path: path + 'exactPpc' });
      if (seller.searchVolume != null && (priced(seller.exactPpc) || priced(signals?.cpc_fixed_exact)))
        citations.push({ id: snapshots.ref.id, keyword, month, path: path + 'searchVolume' });
    }
    if (priced(signals?.cpc_fixed_exact))
      citations.push({
        id: promotion.ref.id,
        keyword,
        path: 'assessments[' + promotion.body.assessments.indexOf(sif) + '].supporting_signals.cpc_fixed_exact',
      });
    return {
      keyword,
      month,
      exactPpc: seller?.exactPpc,
      searchVolume: seller?.searchVolume,
      supporting_signals: signals,
    };
  });
}

// Compare observed complete months with the same month last year. A missing
// month is not zero. A zero baseline never yields a growth percentage.
function trends(answer, terms, read, asOf) {
  const result = [];
  for (const [id, channel] of [
    [answer.trend, 'MONTH'],
    [answer.web, 'WEB'],
    [answer.shopping, 'SHOPPING'],
  ]) {
    if (!id) continue;
    const monthly = channel === 'MONTH';
    const { params, body, failed } = read(id, monthly ? 'keyword_trend' : 'keyword_google_trend');
    const keyword = answer.mainKeyword;
    if (
      !terms.has(keyword) ||
      params.keyword !== keyword ||
      (!failed && body.keyword !== keyword) ||
      (!failed && (monthly ? body.granularity : body.gprop) !== channel) ||
      (!monthly && params.gprop !== channel)
    )
      throw Error('需求趋势词或渠道不符');
    const from = String(Number(asOf.slice(0, 4)) - 3) + asOf.slice(4);
    for (const metric of monthly ? ['purchaseVolume', 'searchVolume'] : ['interest']) {
      const series = body.series?.[metric] ?? [];
      const points = series.filter(
        ({ date, value }) =>
          Number.isFinite(value) &&
          value >= 0 &&
          (monthly
            ? validIsoDate(date + '-01') && date < asOf.slice(0, 7)
            : validIsoDate(date) && date >= from && date <= asOf)
      );
      const samples = new Map(points.map((p) => [p.date, p.value]));
      if (samples.size !== points.length) throw Error('需求趋势时间重复');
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
        yoy,
        status: failed ? 'failed' :
          body.truncated === true || body.page?.truncated === true || body.dataStatus === 'TRUNCATED'
            ? 'truncated' : (body.dataStatus ?? (samples.size ? 'observed' : 'missing')),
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
      citations = demand.filter((d) => d.count > 0 && !['truncated', 'failed', 'NO_DATA'].includes(d.status))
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

export function research(state, answer, ledger) {
  if (state.supply?.action !== 'continue' || state.step !== 'research' || !state.scenarios?.some((s) => s.meetsFloor))
    throw Error('尚未通过盈利调查');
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

  const refs = [];
  const read = readResearch(ledger, asOf, refs);
  const { market, terms, targets } = productPages(state, answer, ledger, read);
  const category = read(answer.category, 'category_report_detail');
  const report = category?.body;
  if (
    (report?.periodEnd && report.periodEnd.slice(0, 10) !== asOf) ||
    (report?.categoryId && report.categoryId !== target.nodeIdPath) ||
    (category && (category.params.node_paths?.length !== 1 || category.params.node_paths[0] !== target.nodeIdPath))
  )
    throw Error('类目或报告日期不符');
  const reverse = trafficFor(asin, answer, read);
  for (const keyword of reverse.terms) terms.add(keyword);
  const quotes = [];
  const bids = bidRows(answer, terms, read, asOf, quotes);
  const demand = trends(answer, terms, read, asOf);
  const feedback = feedbackFor(state, answer.reviews ?? [], read);
  const traffic = reverse.traffic;
  const product = productEvidence(state, ledger, targets, feedback);
  const { judgements, evidenceRefs } = sourcedGrades(answer, product, demand, reverse.entries);
  const exposure = (answer.exposure ?? []).map((id) => {
    const { params, body } = read(id, 'ops_get_listing_traffic_overview', 'sif');
    if (
      (body.asin && body.asin !== params.asin) ||
      params.listing_search !== false ||
      body.listing_search === true ||
      params.window_type !== 'latelyday' ||
      Number(params.window_value) !== limits.monthly_sales_days_basis
    )
      throw Error('曝光子体或周期不符');
    return { id, ...params, overview: body.overview };
  });
  const rate = facts.returnEvidence;
  const evidence = {
    asin,
    nodeIdPath: target.nodeIdPath,
    returnRate: rate?.source_id?.id && rate.source_field && rate.value === facts.returnRate ? rate.value : null,
    category: report,
    categoryParams: category?.params,
    judgements,
    bids,
    remainingRepresentative: nonemptyStr(answer.remainingReason),
    traffic,
    exposure,
    market,
  };
  const assessment = score(state.scenarios, evidence);
  const selected = assessment.market?.selected ?? [];
  if (
    exposure.some((row) => !selected.some((sample) => sample.asin === row.asin)) ||
    new Set(exposure.map((row) => row.asin)).size !== exposure.length
  )
    throw Error('曝光必须对应入选的同一新品子体且不重复');

  const profit = profitSources(state, assessment.scenarios[0].index);
  evidenceRefs[1] = profit('margin');
  evidenceRefs[2] = profit('contributionUsd');
  evidenceRefs[3] = quotes.filter(({ path }) => assessment.bid.method !== 'single' || !path.endsWith('.searchVolume'));
  const fields = {
    4: 'totalSales',
    7: 'competition',
    8: 'brandConcentration',
    9: 'sellerConcentration',
    10: 'newCount',
    11: 'newSalesRatio',
  };
  if (category) {
    for (const [item, path] of Object.entries(fields)) evidenceRefs[item] = [{ id: category.ref.id, path }];
    evidenceRefs[10].push({ id: category.ref.id, path: 'sampleProducts' });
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
    step: 'blind',
    missing: ['独立核验原件'],
  };
}
