import profile from './profile.json' with { type: 'json' };
import { BUSINESS_THRESHOLDS as limits } from '../src/business-thresholds.mjs';
import { calendarDaysBetweenIso, evidenceDay, validEvidenceDate, validIsoDate } from '../src/utils/dates.mjs';
import { deepFreeze, nonemptyStr } from '../src/utils/objects.mjs';
import {
  addBigRat as add,
  subBigRat as subtract,
  mulBigRat as multiply,
  divBigRat as divide,
  toBigRat as rational,
  normBigRat,
  ratMin,
  ratMax,
  ratCmp,
  ratToNumber,
} from '../src/utils/rational.mjs';

deepFreeze(profile);
const definition = (id) => profile.items[id - 1];
const zero = rational(0);
const sum = (values) => values.reduce(add, zero);
const ratio = (value) => Number.isFinite(value) && value >= 0 && value <= 1;
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const us = (row) => !row.marketplace || row.marketplace === 'US';
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const fraction = (value) => value.n + '/' + value.d;

function exact(value) {
  if (Number.isFinite(value)) return rational(value);
  if (typeof value !== 'string' || !/^-?\d+\/[1-9]\d*$/.test(value)) throw Error('无效的精确数值');
  const [numerator, denominator] = value.split('/');
  return normBigRat(BigInt(numerator), BigInt(denominator));
}

// All numerical curves saturate at the endpoints and interpolate between knots.
function interpolate(value, anchors) {
  let [left, base] = anchors[0].map(rational);
  if (ratCmp(value, left) <= 0) return base;
  for (const anchor of anchors.slice(1)) {
    const [right, top] = anchor.map(rational);
    if (ratCmp(value, right) <= 0) {
      const progress = divide(subtract(value, left), subtract(right, left));
      return add(base, multiply(progress, subtract(top, base)));
    }
    left = right;
    base = top;
  }
  return base;
}

const points = (id, value) => interpolate(value, definition(id).curve);

function bidEvidence({ bids = [], remainingRepresentative }) {
  const priced = [],
    missing = [],
    seen = new Set();
  for (const row of bids) {
    if (row.sellerStatus === 'ambiguous' || row.sifStatus === 'ambiguous') return null;
    if (!nonemptyStr(row.keyword) || !us(row) || (row.currency && row.currency !== 'USD')) return null;
    const key = row.keyword.trim().toLowerCase();
    if (seen.has(key)) return null;
    seen.add(key);
    const offers = [row.exactPpc, row.supporting_signals?.cpc_fixed_exact].filter(
      (value) => Number.isFinite(value) && value > 0
    );
    if (!offers.length) {
      missing.push(row.keyword);
      continue;
    }
    const price = divide(sum(offers.map(rational)), rational(offers.length));
    priced.push({ ...row, price });
  }
  if (!priced.length || (missing.length && remainingRepresentative !== true)) return { missing };
  if (priced.length === 1) return { missing, price: priced[0].price, method: 'single' };
  const volumes = priced.filter((row) => row.searchVolume != null);
  if (
    !volumes.length ||
    volumes.some((row) => !count(row.searchVolume) || !/^[0-9]{4}(0[1-9]|1[0-2])$/.test(row.month)) ||
    new Set(volumes.map((row) => String(row.month))).size !== 1
  )
    return { missing };
  const volume = sum(volumes.map((row) => rational(row.searchVolume)));
  if (volume.n === 0n) return { missing };
  if (volumes.length !== priced.length) {
    const price = divide(sum(priced.map((row) => row.price)), rational(priced.length));
    return { missing, price, method: 'equal' };
  }
  const weighted = priced.map((row) => multiply(row.price, rational(row.searchVolume)));
  return { missing, price: divide(sum(weighted), volume), method: 'monthly' };
}

// The outer share can round a small positive child share to zero.
export function childTraffic(row, asin, single) {
  if (!row || (row.asin && row.asin !== asin)) return;
  const matches = row.matchedAsins;
  if (matches == null) return single ? { share: row.trafficShare, path: 'trafficShare' } : undefined;
  if (!Array.isArray(matches)) return;
  const i = matches.findIndex((entry) => entry?.asin === asin);
  if (i < 0 || matches.findLastIndex((entry) => entry?.asin === asin) !== i) return;
  return { share: matches[i].trafficShare, path: 'matchedAsins[' + i + '].trafficShare' };
}

// Only these two 30-day traffic views support item 6. Search hits and bid terms do not.
export function trafficSource({ asin, traffic }) {
  if (!nonemptyStr(asin)) return null;
  const primary = traffic?.sellerSprite;
  if (
    !Array.isArray(primary?.asins) ||
    !primary.asins.includes(asin) ||
    !us(primary) ||
    primary.variationscope !== 'CURRENT' ||
    primary.dataRange !== 'LAST_30_DAYS' ||
    !Array.isArray(primary.items)
  )
    return null;
  const positive = primary.items.some((row) => {
    const share = childTraffic(row, asin, primary.asins.length === 1)?.share;
    return ratio(share) && share > 0;
  });
  if (positive) return 'sellerSprite';
  const fallback = traffic?.sif;
  if (
    fallback?.asin === asin &&
    us(fallback) &&
    fallback.listing_search === false &&
    fallback.time_type === 'lately' &&
    Number(fallback.time_value) === limits.monthly_sales_days_basis &&
    fallback.top_keywords?.some((row) => ratio(row.traffic_share) && row.traffic_share > 0)
  )
    return 'sif';
  return null;
}

export function categoryScope(p, nodeIdPath) {
  const request = profile.category;
  return p.marketplace === 'US' && !p.currentmonth && (p.datarange ?? request.dataRange) === request.dataRange &&
    p.samplecount === request.sampleCount &&
    p.topn === request.topN && p.newreleasenum === request.newReleaseNum && p.node_paths?.length === 1 &&
    p.node_paths[0] === nodeIdPath && p.familymerge !== true && !p.asins?.length;
}

export const categoryFields = Object.freeze({
  4: 'totalSales', 7: 'competition', 8: 'brandConcentration', 9: 'sellerConcentration', 10: 'newCount', 11: 'newSalesRatio',
});

export function categorySample(report, nodeIdPath) {
  const request = profile.category;
  return nodeIdPath && report?.categoryId === nodeIdPath && us(report) &&
    !report.truncated && !report.page?.truncated && !['NO_DATA', 'PARTIAL', 'TRUNCATED'].includes(report.dataStatus) &&
    report.dataRange === request.dataRange && count(report.sampleProducts) && report.sampleProducts > 0 &&
    report.sampleProducts <= request.sampleCount &&
    (report.fullCoverage === true || (report.sampleProducts === request.sampleCount && report.sampleStatus === 'OK'));
}

function categoryItems({ category: report, nodeIdPath }, put) {
  const request = profile.category;
  if (!categorySample(report, nodeIdPath)) return;

  // Carry only the fields accepted for this cohort. A missing field cannot
  // erase another metric, and a zero denominator cannot support a sales share.
  const category = {
    categoryId: nodeIdPath,
    periodStart: report.periodStart,
    periodEnd: report.periodEnd,
    observedAt: report.observedAt,
    days: limits.monthly_sales_days_basis,
    topN: request.topN,
    newReleaseNum: request.newReleaseNum,
    sampleProducts: report.sampleProducts,
    totalSales: count(report.totalSales) ? report.totalSales : null,
    newCount: count(report.newCount) && report.newCount <= report.sampleProducts ? report.newCount : null,
  };
  if (category.totalSales != null) put(4, points(4, rational(category.totalSales)));
  for (const id of [7, 8, 9, 11]) {
    const key = categoryFields[id];
    category[key] = category.totalSales !== 0 && ratio(report[key]) ? report[key] : null;
    if (category[key] != null) put(id, points(id, rational(category[key])));
  }
  if (category.newCount != null) {
    const share = divide(rational(category.newCount), rational(category.sampleProducts));
    category.newCountRatio = ratToNumber(share);
    put(10, points(10, share));
  }
  const average = report.newAvgSales;
  return { category, newAvgSales: category.newCount > 0 && Number.isFinite(average) && average >= 0 ? average : null };
}

function launchPoints(units, ratings, reference) {
  const { ratings: curve, sales } = definition(12);
  const [threshold, end] = curve.at(-1);
  const ratingScore =
    ratings <= threshold ? interpolate(rational(ratings), curve) : divide(rational(threshold * end), rational(ratings));
  return ratMin(ratingScore, interpolate(divide(rational(units), reference), sales));
}

function medianReference(baseline, family) {
  const units = baseline.filter((row) => row.family !== family).map((row) => row.monthlySales);
  if (!units.length) return null;
  const mid = Math.floor(units.length / 2);
  const median =
    units.length % 2 ? rational(units[mid]) : divide(add(rational(units[mid - 1]), rational(units[mid])), rational(2));
  return ratMax(median, rational(limits.q31_min_effective_all_age_median_units));
}

function exposureShare(exposure, asin) {
  const values = new Set(
    exposure
      .filter(
        (row) =>
          row.asin === asin &&
          row.listing_search === false &&
          row.window_type === 'latelyday' &&
          Number(row.window_value) === limits.monthly_sales_days_basis &&
          us(row)
      )
      .map((row) => row.overview?.nf?.ratio)
      .filter(ratio)
  );
  return values.size === 1 ? [...values][0] : null;
}

// Resolve a repeated child *before* comparing representatives. A later
// attachment is not a later observation. Never borrow the missing rating
// count from another row, or let a supplement change the ordinary median.
function observation(rows) {
  if (!rows.length) return;
  const complete = rows.filter((r) => count(r.reviewCount) && validIsoDate(r.availableDate));
  const pool = complete.length ? complete : rows;
  const time = (r) => validEvidenceDate(r.observedAt) && r.observedAt.includes('T') ? Date.parse(r.observedAt) : null;
  const newest = pool.every((r) => time(r) != null) ? Math.max(...pool.map(time)) : null;
  const latest = newest == null ? pool : pool.filter((r) => time(r) === newest);
  const [row] = latest;
  if (latest.some((r) => r.monthlySales !== row.monthlySales || r.reviewCount !== row.reviewCount)) return;
  return row;
}

// sameType is the assistant's determination from the ordinary and supplemental pages.
// Keep excluded siblings for ancestry checks. Only ordinary observations form the reference.
export function launches({ market, exposure = [] }, put = () => {}) {
  if (!validIsoDate(market?.asOf) || !Array.isArray(market.ordinary) || !us(market)) return null;
  const candidates = [],
    baseline = [],
    pending = [],
    qualified = [];
  const clean = (list) => list.filter((row) => nonemptyStr(row.asin) && us(row))
    .map((row) => ({ ...row, availableDate: evidenceDay(row.availableDate) }));
  const ordinary = new Set(clean(market.ordinary));
  const rows = [...ordinary, ...clean(market.supplement ?? [])];
  // Resolve date conflicts per child before looking for an independently old sibling.
  const disputed = new Set(), conflicts = new Set();
  for (const [asin, observations] of Map.groupBy(rows, (row) => row.asin)) {
    if (new Set(observations.map((row) => row.parent || row.asin)).size > 1 ||
        new Set(observations.map((row) => row.monthlySalesScope).filter(Boolean)).size > 1) conflicts.add(asin);
    const dates = new Set(observations.map((row) => row.availableDate).filter(validIsoDate));
    if (dates.size > 1 || observations.some((row) => row.dateConflict)) disputed.add(asin);
  }
  const groups = Map.groupBy(rows, (row) => row.parent || row.asin);
  for (const [family, siblings] of groups) {
    const relevant = siblings.filter((row) => row.sameType === true);
    if (!relevant.length) continue;
    const eligibleRows = relevant.filter(
      (row) =>
        count(row.monthlySales) && (row.bestSellingVariant !== false || row.asin === family || row.standalone === true)
    );
    const representatives = [], originals = [];
    for (const [asin, observations] of Map.groupBy(eligibleRows, (r) => r.asin)) {
      if (conflicts.has(asin)) continue;
      const base = observation(observations.filter((r) => ordinary.has(r)));
      if (base) originals.push(base);
      const row = observation(observations);
      if (row) representatives.push(row);
      else disputed.add(asin);
    }
    const rank = (a, b) => b.monthlySales - a.monthlySales || compare(a.asin, b.asin);
    const base = originals.sort(rank)[0];
    if (base) baseline.push({ family, monthlySales: base.monthlySales });
    const age = (row) => calendarDaysBetweenIso(row.availableDate, market.asOf);
    const old = (row) => !conflicts.has(row.asin) && !disputed.has(row.asin) && age(row) > limits.newcomer_max_age_days;
    if (siblings.some((row) => row.inherited === true || old(row))) continue;
    const measured = representatives.sort(rank).find((row) => age(row) != null && age(row) >= 0);
    if (
      !measured || !count(measured.reviewCount) ||
      siblings.some((row) => conflicts.has(row.asin) || disputed.has(row.asin) || age(row) < 0)
    ) {
      pending.push(family);
      continue;
    }
    candidates.push({
      family,
      asin: measured.asin,
      availableDate: measured.availableDate,
      days: age(measured),
      sales: measured.monthlySales,
      ratings: measured.reviewCount,
      ...(measured.origin && { origin: measured.origin, observedAt: measured.observedAt }),
    });
  }

  baseline.sort((a, b) => a.monthlySales - b.monthlySales);
  for (const row of candidates) {
    const reference = medianReference(baseline, row.family);
    if (!reference) pending.push(row.family);
    else
      qualified.push({
        ...row,
        reference: ratToNumber(reference),
        score: launchPoints(row.sales, row.ratings, reference),
      });
  }
  qualified.sort((a, b) => ratCmp(b.score, a.score) || compare(a.family, b.family) || compare(a.asin, b.asin));
  const examples = definition(12).examples;
  const selected = qualified.slice(0, examples);
  const supplement = [];
  for (const page of market.pages ?? []) {
    if (page.hasMore !== true || page.supplemented) continue;
    const reference = medianReference(baseline);
    if (
      selected.length === examples &&
      reference &&
      count(page.tailUnits) &&
      ratCmp(launchPoints(page.tailUnits, 0, reference), selected.at(-1).score) <= 0
    )
      continue;
    supplement.push(page.keyword);
  }
  const details = { pending, supplement, selected: [] };
  if (!market.complete || supplement.length || !baseline.length || (!selected.length && pending.length)) return details;
  const divisor = rational(examples);
  const missingSlots = Math.min(pending.length, examples - selected.length);
  put(
    12,
    divide(sum(selected.map((row) => row.score)), divisor),
    (definition(12).weight * (examples - missingSlots)) / examples
  );
  const shares = [];
  for (const { score, ...row } of selected) {
    const natural = exposureShare(exposure, row.asin);
    if (natural != null) shares.push(points(13, rational(natural)));
    details.selected.push({ ...row, points: ratToNumber(divide(score, divisor)), natural });
  }
  const partial = missingSlots || shares.length !== selected.length;
  if (!partial || shares.length) {
    put(13, divide(sum(shares), divisor), definition(13).weight * (partial ? shares.length / examples : 1));
  }
  return details;
}

function profit(scenario, index) {
  const value = (key) => exact(scenario.exact?.[key] ?? scenario[key]);
  const margin = value('margin');
  const first = points(1, margin);
  const second = points(2, value('contributionUsd'));
  return { index, margin, first, second, combined: add(first, second) };
}

// Only supported points vary across price scenarios. Unknown weights never inflate the range.
// All eligibility, public research completeness and red flags stay separate from the score.
export function score(scenarios, evidence = {}) {
  if (!Array.isArray(scenarios) || !scenarios.length) throw Error('缺少已核算的售价情景');
  const scenariosByPoints = scenarios.flatMap((s, i) => s.applicable === false ? [] : [profit(s, i)])
    .sort((a, b) => ratCmp(a.combined, b.combined));
  if (!scenariosByPoints.length) throw Error('缺少适用于同套的售价情景');
  const lowest = scenariosByPoints[0];
  const rows = new Map();
  const put = (id, value, covered = definition(id).weight) => rows.set(id, { value, covered });
  put(1, lowest.first);
  put(2, lowest.second);
  const bid = bidEvidence(evidence);
  if (bid?.price) put(3, points(3, bid.price));
  const { category = null, newAvgSales = null } = categoryItems(evidence, put) ?? {};
  const traffic = trafficSource(evidence);
  const market = launches(evidence, put);
  if (ratio(evidence.returnRate)) put(16, points(16, rational(evidence.returnRate)));
  for (const { id, grades, levels } of profile.items) {
    const judgement = evidence.judgements?.[id];
    if (!nonemptyStr(judgement?.source)) continue;
    if (grades?.includes(judgement.points)) put(id, rational(judgement.points));
    if (id === 6 && traffic && count(judgement.level) && judgement.level < levels.length) {
      put(id, exact(levels[judgement.level]));
    }
  }
  const items = profile.items.map(({ id, weight, name }) => {
    const row = rows.get(id);
    const status = !row ? 'unknown' : row.covered < weight ? 'partial' : 'known';
    return { id, name, weight, status, covered: row?.covered ?? 0, points: row ? ratToNumber(row.value) : null };
  });
  const covered = items.reduce((total, item) => total + item.covered, 0);
  const lower = sum([...rows.values()].map((row) => row.value));
  const upper = add(lower, subtract(scenariosByPoints.at(-1).combined, lowest.combined));
  const marginLower = scenariosByPoints.map((row) => row.margin).reduce(ratMin);
  return {
    version: profile.version,
    lower: ratToNumber(lower),
    upper: ratToNumber(upper),
    covered,
    items,
    exact: { lower: fraction(lower), upper: fraction(upper), marginLower: fraction(marginLower) },
    scenarios: scenariosByPoints.map((row) => ({
      index: row.index,
      first: ratToNumber(row.first),
      second: ratToNumber(row.second),
      total: ratToNumber(add(subtract(lower, lowest.combined), row.combined)),
    })),
    bid: { price: bid?.price ? ratToNumber(bid.price) : null, method: bid?.method, missing: bid?.missing },
    traffic,
    category,
    newAvgSales,
    market,
  };
}

export function compareCards(a, b) {
  const lower = (card) => exact(card.score.exact?.lower ?? card.score.lower);
  const margin = (card) =>
    card.score.exact?.marginLower
      ? exact(card.score.exact.marginLower)
      : card.scenarios.filter((row) => row.applicable !== false).map((row) => exact(row.exact?.margin ?? row.margin)).reduce(ratMin);
  return ratCmp(lower(b), lower(a)) || ratCmp(margin(b), margin(a)) || compare(a.id, b.id);
}
