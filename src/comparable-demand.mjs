import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { calendarDayDiff, calendarMonthWindow, toUsSiteCalendarDate, trailing30DayWindow } from './observations.mjs';
import { finite } from './utils/objects.mjs';

export function monthlySales(row) {
  const value = row?.units ?? row?.monthlySales ?? row?.sales ?? row?.units_30d?.value ?? row?.units_30d;
  return finite(value) && value >= 0 ? value : null;
}

export function comparablePageObservation(page, current) {
  const items = Array.isArray(page.items) ? page.items : [];
  const layers = [page, page.page, ...items].filter(Boolean);
  const start = page.periodStart ?? page.page?.periodStart;
  const end = page.periodEnd ?? page.page?.periodEnd;
  const explicit = start && end ? `${start}/${end}` : null;
  const months = new Set(layers.map(row => row.dataMonth).filter(Boolean).map(month => String(month).replace('-', '')));
  const monthly = months.size > 0 || layers.some(row => row.dataMode === 'MONTHLY');
  const month = months.size === 1 ? calendarMonthWindow([...months][0]) : null;
  const cutoffs = [page.amzUnitDate, page.page?.amzUnitDate, page.observation_cutoff_date, page.ledger_cutoff_date]
    .filter(value => value != null);
  const observed = page.observed_at ?? page.as_of_date;
  if (!start && !end && !cutoffs.length && observed) cutoffs.push(observed);
  // An individual badge can predate the current estimates. Only a whole page of old badge dates dates the page.
  const badgeDays = items.map(row => row.amzUnitDate);
  const startDay = start ? toUsSiteCalendarDate(start) : null;
  const endDay = end ? toUsSiteCalendarDate(end) : null;
  const explicitFullSpan = !start && !end
    ? true
    : Boolean(
      startDay &&
      endDay &&
      (
        calendarDayDiff(endDay, startDay) + 1 === BUSINESS_THRESHOLDS.monthly_sales_days_basis ||
        calendarMonthWindow(startDay.slice(0, 7))?.period === `${startDay}/${endDay}`
      ),
    );
  const datesCurrent = !current || (explicitFullSpan && (!start && !end || current.includes(start ?? end, end ?? start)) &&
    cutoffs.every(day => current.includes(day)) &&
    (!badgeDays.length || badgeDays.some(day => day == null || current.includes(day))));
  if (monthly) {
    const calendarPeriod = explicit ?? month?.period ?? null;
    const consistent = !months.size || (month && (!explicit || month.period === explicit));
    return { current: datesCurrent && consistent && calendarPeriod != null && calendarPeriod === current?.period,
      period: calendarPeriod, basis: 'monthly_archive' };
  }
  const staleDay = datesCurrent ? null : end ?? [...cutoffs, ...badgeDays].filter(day => day && !current.includes(day)).sort().at(-1);
  const period = explicit ?? (datesCurrent ? current?.period : trailing30DayWindow(staleDay)?.period) ?? null;
  return { current: datesCurrent, period, basis: 'rolling_30_days' };
}

/** Select pages once, before visual coverage, newcomer cohorts and parent-deduplicated totals diverge. */
export function comparableSearchAt(pages, window) {
  const inspected = pages.map(page => ({ page, observation: comparablePageObservation(page, window) }));
  const admitted = inspected.filter(record => record.observation.current);
  const periods = new Set(admitted.map(record => record.observation.period).filter(Boolean));
  const currentPages = periods.size > 1 ? [] : admitted.map(record => record.page);
  const period = periods.size === 1 ? [...periods][0] : window?.period;
  const rejected = !currentPages.length && inspected.map(record => record.observation)
    .sort((a, b) => String(b.period ?? '').localeCompare(String(a.period ?? '')))[0];
  return { pages: currentPages, demand: options => summarizeDemand(currentPages, period, rejected, options) };
}

/**
 * Build a verified comparable demand metric (`#4 purchase_demand_scale`), enforcing:
 *  - `supported: false` when the final page still has `hasMore === true` or intermediate cursors skip a page (M6 #5);
 *  - Parent-deduplicated aggregation (`row.parent` / `row.parentAsin`) excluding `excluded_asins` (M6 #5).
 */
export function buildVerifiedComparableDemandMetric({ pages = [], cardDay = null, ...options } = {}) {
  return comparableSearchAt(pages, trailing30DayWindow(cardDay)).demand(options);
}

function summarizeDemand(normalizedPages, observedPeriod, rejected, {
  sort = null,
  excluded_asins = [],
  uncertain_asins = [],
  niche = 'Comparable Niche Cohort',
  period = null,
  evidence = [],
}) {
  period = observedPeriod ?? period;
  if (!normalizedPages.length) {
    return {
      value: null,
      unit: 'units',
      grain: 'parent_units',
      window_days: rejected ? null : 30,
      window_basis: rejected?.basis ?? 'latest_30_days',
      niche: String(niche || 'Comparable Niche Cohort').trim(),
      period: rejected ? rejected.period : period,
      marketplace: 'US',
      coverage_supported: false,
      deduplicated: false,
      supported: false,
      reason: rejected ? '销量回执的观测期未覆盖本卡的最近 30 天。' : '缺少类目或主词销量回执。',
      evidence,
    };
  }
  let contiguous = true;
  let descending = true;
  let previousSales = Infinity;
  let expectedCursor = 0;
  for (const [i, page] of normalizedPages.entries()) {
    const meta = page.page ?? page;
    if (page.truncated === true || meta.truncated === true || !Array.isArray(page.items)) contiguous = false;
    const pageSort = meta.sort ?? page.sort ?? sort;
    if (pageSort !== 'monthly_sales_desc') descending = false;
    if (!Number.isSafeInteger(meta.cursor) || meta.cursor !== expectedCursor) contiguous = false;
    for (const row of page.items ?? []) {
      const sales = monthlySales(row);
      if (sales == null) continue;
      if (sales > previousSales) descending = false;
      previousSales = sales;
    }
    if (i < normalizedPages.length - 1 &&
        (meta.hasMore !== true || !Number.isSafeInteger(meta.nextCursor) || meta.nextCursor <= meta.cursor)) contiguous = false;
    expectedCursor = meta.nextCursor;
  }
  const last = normalizedPages.at(-1);
  const meta = last.page ?? last;
  const tail = monthlySales(last.items?.at(-1));
  const paginationComplete = contiguous && descending &&
    (meta.hasMore === false || (tail != null && tail < BUSINESS_THRESHOLDS.comparable_demand_tail_stop_monthly_sales));

  const excludedSet = new Set(excluded_asins.map(a => String(a || '').trim().toUpperCase()).filter(Boolean));
  const uncertainSet = new Set(uncertain_asins.map(asin => String(asin).trim().toUpperCase()));
  const uncertainParents = new Set();
  const bestByParent = new Map();
  const excludedParents = new Set();
  const comparableAsinsByParent = new Map();
  const variationsByParent = new Map();
  const repScopeMultiParents = new Set();
  const unmeasuredParents = new Set();
  let missingAsinRow = false;
  let excludedUnits = 0;

  for (const p of normalizedPages) {
    const items = Array.isArray(p?.items) ? p.items : [];
    for (const row of items) {
      const asin = String(row?.asin ?? '').trim().toUpperCase();
      if (!asin) {
        missingAsinRow = true;
        continue;
      }
      const parentKey = String(row?.parent ?? row?.parentAsin ?? row?.parent_asin ?? asin).trim().toUpperCase() || asin;
      const units = monthlySales(row);
      if (excludedSet.has(asin)) {
        excludedParents.add(parentKey);
        excludedUnits = units != null && excludedUnits != null ? excludedUnits + units : null;
        continue;
      }
      if (units == null) unmeasuredParents.add(parentKey);
      if (uncertainSet.has(asin)) uncertainParents.add(parentKey);
      if (row?.monthlySalesScope === 'representative_variant' && parentKey !== asin) {
        repScopeMultiParents.add(parentKey);
      }
      let compSet = comparableAsinsByParent.get(parentKey);
      if (!compSet) {
        compSet = new Set();
        comparableAsinsByParent.set(parentKey, compSet);
      }
      compSet.add(asin);
      if (Number.isInteger(row?.variations) && row.variations >= 1) {
        const prevVars = variationsByParent.get(parentKey) ?? 0;
        if (row.variations > prevVars) variationsByParent.set(parentKey, row.variations);
      }
      if (units != null) bestByParent.set(parentKey, Math.max(bestByParent.get(parentKey) ?? 0, units));
    }
  }

  let lowSum = 0;
  let highSum = 0;
  for (const [parentKey, units] of bestByParent.entries()) {
    highSum += units;
    const hasExcludedSibling = excludedParents.has(parentKey);
    const isRepMulti = repScopeMultiParents.has(parentKey);
    const totalVars = variationsByParent.get(parentKey) ?? null;
    const compCount = comparableAsinsByParent.get(parentKey)?.size ?? 0;
    const allVariantsComparable = !hasExcludedSibling && !uncertainParents.has(parentKey) &&
      (!isRepMulti || (Number.isInteger(totalVars) && totalVars >= 1 && compCount >= totalVars));
    if (allVariantsComparable) {
      lowSum += units;
    }
  }
  const cleanNiche = String(niche || 'Comparable Niche Cohort').trim();
  const missingFamilySales = [...unmeasuredParents].some(parent => comparableAsinsByParent.has(parent));
  const complete = paginationComplete && !missingFamilySales && !missingAsinRow;
  if (!complete) {
    return {
      value: null,
      observed_partial_floor_units: lowSum,
      pagination_stopped_at_tail_floor: complete,
      excluded_non_comparable_units: excludedUnits,
      incomplete_pagination: !paginationComplete,
      unit: 'units',
      grain: 'parent_units',
      window_days: 30,
      window_basis: 'latest_30_days',
      niche: cleanNiche,
      marketplace: 'US',
      period,
      coverage_supported: false,
      deduplicated: true,
      supported: false,
      reason: missingAsinRow
        ? '搜索回执存在缺失 ASIN 的商品行，当前只记录已核实的销量下限。'
        : missingFamilySales
          ? '存活同款父体缺少销量，当前只记录已核实的销量下限。'
          : '缺少完整的月销降序分页回执，当前只记录已核实的销量下限。',
      evidence,
    };
  }

  if (lowSum < highSum) {
    return {
      pagination_stopped_at_tail_floor: complete,
      value: null,
      value_range: [lowSum, highSum],
      coherent: true,
      range_basis: '已核纯同款父体销量下界至含混规或未全展开多变体父体总销量上界',
      observed_partial_floor_units: lowSum,
      parent_upper_bound_units: highSum,
      comparable_family_count: bestByParent.size,
      excluded_non_comparable_units: excludedUnits,
      unit: 'units',
      grain: 'parent_units',
      window_days: 30,
      window_basis: 'latest_30_days',
      niche: cleanNiche,
      marketplace: 'US',
      period,
      coverage_supported: true,
      deduplicated: true,
      supported: true,
      evidence,
    };
  }

  return {
    pagination_stopped_at_tail_floor: complete,
    value: highSum,
    comparable_family_count: bestByParent.size,
    excluded_non_comparable_units: excludedUnits,
    unit: 'units',
    grain: 'parent_units',
    window_days: 30,
    window_basis: 'latest_30_days',
    niche: cleanNiche,
    marketplace: 'US',
    period,
    coverage_supported: true,
    deduplicated: true,
    supported: true,
    evidence,
  };
}
