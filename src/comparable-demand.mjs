import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import {
  calendarDayDiff, calendarMonthWindow, NON_COMPARABLE_VARIANT_ROLES, reportedVariationCount,
  toUsSiteCalendarDate, trailing30DayWindow, verifiedChildFloorUnits,
} from './observations.mjs';
import { finite } from './utils/objects.mjs';

export function monthlySales(row) {
  const value = row?.units ?? row?.monthlySales ?? row?.sales ?? row?.units_30d?.value ?? row?.units_30d;
  return finite(value) && value >= 0 ? value : null;
}

// Prefer a measured family to a color estimate, then count one observation per family.
export function preferredSalesRow(best, row) {
  const units = monthlySales(row);
  if (monthlySales(best) == null) return row;
  if (units == null) return best;
  const estimated = row.monthlySalesScope === 'representative_variant';
  if (estimated !== (best.monthlySalesScope === 'representative_variant')) return estimated ? best : row;
  return units > monthlySales(best) ? row : best;
}

export function nextComparableCursor(page, cursor) {
  return page.page?.nextCursor ?? page.nextCursor ?? cursor + (page.items?.length || 100);
}

function pageStreamSignature(page) {
  const meta = page?.page ?? page ?? {};
  const rawQuery = page?.keyword ?? page?.query ?? meta?.keyword ?? meta?.query ?? page?.request?.keyword ?? page?.request?.query ?? '';
  const queryKey = String(rawQuery ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const rawFilter = page?.filters ?? page?.filter ?? meta?.filters ?? meta?.filter ?? page?.request?.filters ?? null;
  const filterKey = rawFilter && typeof rawFilter === 'object' && !Array.isArray(rawFilter)
    ? JSON.stringify(Object.keys(rawFilter).sort().reduce((acc, k) => {
      acc[k] = rawFilter[k];
      return acc;
    }, {}))
    : String(rawFilter ?? '');
  return `${queryKey}||${filterKey}`;
}

export function comparablePageObservation(page, current) {
  const items = Array.isArray(page.items) ? page.items : [];
  const layers = [page, page.page, ...items].filter(Boolean);
  const start = page.periodStart ?? page.page?.periodStart;
  const end = page.periodEnd ?? page.page?.periodEnd;
  const startDay = start ? toUsSiteCalendarDate(start) : null;
  const endDay = end ? toUsSiteCalendarDate(end) : null;
  const explicit = start && end ? `${startDay ?? start}/${endDay ?? end}` : null;
  const months = new Set(layers.map(row => row.dataMonth).filter(Boolean).map(month => String(month).replace('-', '')));
  const monthly = months.size > 0 || layers.some(row => row.dataMode === 'MONTHLY');
  const month = months.size === 1 ? calendarMonthWindow([...months][0]) : null;
  const cutoffs = [page.amzUnitDate, page.page?.amzUnitDate, page.observation_cutoff_date, page.ledger_cutoff_date]
    .filter(value => value != null);
  const observed = page.observed_at ?? page.as_of_date;
  if (!start && !end && !cutoffs.length && observed) cutoffs.push(observed);
  // An individual badge can predate the current estimates. Only a whole page of old badge dates dates the page.
  const badgeDays = items.map(row => row.amzUnitDate);
  const explicitFullSpan = !start && !end
    ? true
    : Boolean(
      startDay &&
      endDay &&
      (monthly
        ? calendarMonthWindow(startDay.slice(0, 7))?.period === `${startDay}/${endDay}`
        : calendarDayDiff(endDay, startDay) + 1 === BUSINESS_THRESHOLDS.monthly_sales_days_basis),
    );
  const datesCurrent = explicitFullSpan && (!current || (
    (!start && !end || current.includes(start ?? end, end ?? start)) &&
    cutoffs.every(day => current.includes(day)) &&
    (!badgeDays.length || badgeDays.some(day => day == null || current.includes(day)))
  ));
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
  return { pages: currentPages, demand: options => summarizeDemand(currentPages, period, rejected, window, options) };
}

/**
 * Build a verified comparable demand metric (`#4 purchase_demand_scale`), enforcing:
 *  - `supported: false` when the final page still has `hasMore === true` or intermediate cursors skip a page (M6 #5);
 *  - Parent-deduplicated aggregation (`row.parent` / `row.parentAsin`) excluding `excluded_asins` (M6 #5).
 */
export function buildVerifiedComparableDemandMetric({ pages = [], cardDay = null, ...options } = {}) {
  return comparableSearchAt(pages, trailing30DayWindow(cardDay)).demand(options);
}

function summarizeDemand(normalizedPages, observedPeriod, rejected, window, {
  sort = null,
  excluded_asins = [],
  uncertain_asins = [],
  comparable_asins = new Set(),
  target_sub_form_id = null,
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

  // Group pages by `(query_key, filter_signature)` so cross-keyword fragments cannot masquerade as one contiguous cursor stream,
  // while multiple complete keyword streams merge cleanly with ASIN deduplication.
  const streams = new Map();
  for (const page of normalizedPages) {
    const sig = pageStreamSignature(page);
    if (!streams.has(sig)) streams.set(sig, []);
    streams.get(sig).push(page);
  }
  let paginationComplete = streams.size > 0;
  for (const streamPages of streams.values()) {
    let contiguous = true;
    let descending = true;
    let previousSales = Infinity;
    let expectedCursor = 0;
    for (const [i, page] of streamPages.entries()) {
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
      if (i < streamPages.length - 1) {
        expectedCursor = nextComparableCursor(page, meta.cursor);
        if (meta.hasMore !== true || !Number.isSafeInteger(expectedCursor) || expectedCursor <= meta.cursor) {
          contiguous = false;
        }
      }
    }
    const last = streamPages.at(-1);
    const meta = last.page ?? last;
    const tail = monthlySales(last.items?.at(-1));
    const streamComplete = contiguous && descending &&
      (meta.hasMore === false || (tail != null && tail < BUSINESS_THRESHOLDS.comparable_demand_tail_stop_monthly_sales));
    if (!streamComplete) paginationComplete = false;
  }

  const cleanTargetSubForm = typeof target_sub_form_id === 'string' && target_sub_form_id.trim()
    ? target_sub_form_id.trim()
    : null;
  const excludedSet = new Set(excluded_asins.map(a => String(a || '').trim().toUpperCase()).filter(Boolean));
  const uncertainSet = new Set(uncertain_asins.map(asin => String(asin).trim().toUpperCase()));
  const uncertainParents = new Set();
  const bestByParent = new Map();
  const excludedParents = new Set();
  const excludedUnitsByParent = new Map();
  const unmeasuredExcludedParents = new Set();
  const comparableAsinsByParent = new Map();
  const verifiedChildFloorByAsin = new Map();
  const parentByComparableAsin = new Map();
  const variationsByParent = new Map();
  const unmeasuredParents = new Set();
  let missingAsinRow = false;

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
      const repVars = reportedVariationCount(row);
      if (repVars !== null) {
        variationsByParent.set(parentKey, Math.max(variationsByParent.get(parentKey) ?? 0, repVars));
      }
      const rowSubForm = typeof row?.sub_form_id === 'string' && row.sub_form_id.trim() ? row.sub_form_id.trim() : null;
      const isRoleOrSubFormExcluded = !comparable_asins.has(asin) && (
        NON_COMPARABLE_VARIANT_ROLES.includes(row?.variant_role) ||
        Boolean(cleanTargetSubForm && rowSubForm && rowSubForm !== cleanTargetSubForm));
      if (excludedSet.has(asin) || isRoleOrSubFormExcluded) {
        excludedParents.add(parentKey);
        if (units != null) {
          excludedUnitsByParent.set(parentKey, Math.max(excludedUnitsByParent.get(parentKey) ?? 0, units));
        } else {
          unmeasuredExcludedParents.add(parentKey);
        }
        continue;
      }
      if (units == null) unmeasuredParents.add(parentKey);
      if (uncertainSet.has(asin)) uncertainParents.add(parentKey);
      let compSet = comparableAsinsByParent.get(parentKey);
      if (!compSet) {
        compSet = new Set();
        comparableAsinsByParent.set(parentKey, compSet);
      }
      compSet.add(asin);
      parentByComparableAsin.set(asin, parentKey);
      // A purchase badge confirms units for this child, not that the child is a substitute.
      const childFloor = uncertainSet.has(asin) ? null : verifiedChildFloorUnits(row, window);
      if (childFloor !== null) {
        verifiedChildFloorByAsin.set(asin, Math.max(verifiedChildFloorByAsin.get(asin) ?? 0, childFloor));
      }
      if (units != null) bestByParent.set(parentKey, preferredSalesRow(bestByParent.get(parentKey), row));
    }
  }

  // Only count pure-excluded parents into `excluded_non_comparable_units` so mixed parents never double-count
  // their shared parent sales pool into both `excluded_non_comparable_units` and `highSum`.
  let excludedUnits = 0;
  for (const exParent of excludedParents) {
    if (bestByParent.has(exParent)) continue;
    if (!excludedUnitsByParent.has(exParent) && unmeasuredExcludedParents.has(exParent)) {
      excludedUnits = null;
      break;
    }
    excludedUnits += excludedUnitsByParent.get(exParent) ?? 0;
  }

  const verifiedChildFloorByParent = new Map();
  for (const [asin, floorUnits] of verifiedChildFloorByAsin.entries()) {
    const pKey = parentByComparableAsin.get(asin);
    if (pKey) verifiedChildFloorByParent.set(pKey, (verifiedChildFloorByParent.get(pKey) ?? 0) + floorUnits);
  }

  let lowSum = 0;
  let highSum = 0;
  let estimatedFamilyCount = 0;
  for (const [parentKey, row] of bestByParent.entries()) {
    const units = monthlySales(row);
    highSum += units;
    const hasExcludedSibling = excludedParents.has(parentKey);
    const totalVars = variationsByParent.get(parentKey) ?? null;
    const compCount = comparableAsinsByParent.get(parentKey)?.size ?? 0;
    const estimate = row.monthlySalesScope === 'representative_variant';
    if (estimate) estimatedFamilyCount++;
    const isMultiVariantParent = Number.isInteger(totalVars) && totalVars > 1;
    const allVariantsComparable = !hasExcludedSibling && !uncertainParents.has(parentKey) &&
      (estimate || !isMultiVariantParent || compCount >= totalVars);
    if (allVariantsComparable) {
      lowSum += units;
    } else {
      lowSum += Math.min(units, verifiedChildFloorByParent.get(parentKey) ?? 0);
    }
  }
  const cleanNiche = String(niche || 'Comparable Niche Cohort').trim();
  const missingFamilySales = [...unmeasuredParents].some(parent => comparableAsinsByParent.has(parent) && !bestByParent.has(parent));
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

  const hasRange = lowSum < highSum;
  return {
    pagination_stopped_at_tail_floor: complete,
    value: hasRange ? null : highSum,
    ...(hasRange ? {
      value_range: [lowSum, highSum],
      coherent: true,
      range_basis: estimatedFamilyCount ? '含代表变体估算，混规及仍存疑的竞品仅纳入区间上沿' : '已核纯同款父体销量下界至含混规或未全展开多变体父体总销量上界',
      observed_partial_floor_units: lowSum,
      parent_upper_bound_units: highSum,
    } : {}),
    comparable_family_count: bestByParent.size,
    ...(estimatedFamilyCount ? { estimated_family_count: estimatedFamilyCount, estimate_basis: 'representative_variant' } : {}),
    excluded_non_comparable_units: excludedUnits,
    unit: 'units',
    grain: estimatedFamilyCount ? 'family_units' : 'parent_units',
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
