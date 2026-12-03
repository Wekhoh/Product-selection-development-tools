import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { finite } from './utils/objects.mjs';

export function monthlySales(row) {
  const value = row?.units ?? row?.monthlySales ?? row?.sales ?? row?.units_30d?.value ?? row?.units_30d;
  return finite(value) && value >= 0 ? value : null;
}

function demandPeriod(pages, cardDay) {
  const windows = new Set(pages.map(page => {
    const start = page.periodStart ?? page.page?.periodStart;
    const end = page.periodEnd ?? page.page?.periodEnd;
    return start && end ? `${start}/${end}` : null;
  }).filter(Boolean));
  if (windows.size) return windows.size === 1 ? [...windows][0] : null;
  if (!cardDay) return null;
  const end = new Date(`${cardDay}T00:00:00Z`);
  if (!Number.isFinite(end.getTime())) return null;
  end.setUTCDate(end.getUTCDate() - 29);
  return `${end.toISOString().slice(0, 10)}/${cardDay}`;
}

function archivedSearchWindow(page) {
  const rows = page.items ?? [];
  const months = new Set([page.dataMonth, ...rows.map(row => row.dataMonth)].filter(Boolean)
    .map(month => String(month).replace('-', '')));
  if (!months.size && ![page, ...rows].some(row => row.dataMode === 'MONTHLY')) return null;
  const month = [...months][0];
  let calendarWindow = null;
  if (months.size === 1 && /^\d{4}(0[1-9]|1[0-2])$/.test(month)) {
    const start = `${month.slice(0, 4)}-${month.slice(4)}-01`;
    const end = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(4)), 0)).toISOString().slice(0, 10);
    calendarWindow = `${start}/${end}`;
  }
  const observed = demandPeriod([page], null);
  const consistent = !months.size || (calendarWindow && (!observed || observed === calendarWindow));
  return { period: consistent ? observed ?? calendarWindow : null, month };
}

/**
 * Build a verified comparable demand metric (`#4 purchase_demand_scale`), enforcing:
 *  - `supported: false` when the final page still has `hasMore === true` or intermediate cursors skip a page (M6 #5);
 *  - Parent-deduplicated aggregation (`row.parent` / `row.parentAsin`) excluding `excluded_asins` (M6 #5).
 */
export function buildVerifiedComparableDemandMetric({
  sort = null,
  pages = [],
  excluded_asins = [],
  uncertain_asins = [],
  niche = 'Comparable Niche Cohort',
  cardDay = null,
  period = demandPeriod(pages, cardDay),
  evidence = [],
} = {}) {
  const normalizedPages = pages;
  const archivedWindows = pages.map(archivedSearchWindow).filter(Boolean);
  const currentWindow = demandPeriod([], cardDay);
  const archived = archivedWindows.find(window => !window.period || window.period !== currentWindow);
  if (archivedWindows.length && !archived) period = currentWindow;
  if (normalizedPages.length === 0 || archived) {
    return {
      value: null,
      unit: 'units',
      grain: 'parent_units',
      window_days: archived ? null : 30,
      window_basis: archived ? 'monthly_archive' : 'latest_30_days',
      niche: String(niche || 'Comparable Niche Cohort').trim(),
      period: archived ? archived.period ?? archived.month ?? null : period,
      marketplace: 'US',
      coverage_supported: false,
      deduplicated: false,
      supported: false,
      reason: archived ? '月度归档记录未覆盖本卡的最近 30 天销量。' : '缺少类目或主词销量回执。',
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
  let excludedUnits = 0;

  for (const p of normalizedPages) {
    const items = Array.isArray(p?.items) ? p.items : [];
    for (const row of items) {
      const asin = String(row?.asin ?? '').trim().toUpperCase();
      if (!asin) continue;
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
  const complete = paginationComplete && !missingFamilySales;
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
      reason: missingFamilySales ? '存活同款父体缺少销量，当前只记录已核实的销量下限。'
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
