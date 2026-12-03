import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { finite, isPlainObject, nonemptyStr } from './utils/objects.mjs';

export function monthlySales(row) {
  const value = row?.units ?? row?.monthlySales ?? row?.sales ?? row?.units_30d?.value ?? row?.units_30d;
  return finite(value) && value >= 0 ? value : null;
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
  niche = 'Comparable Niche Cohort',
  period = '2026-10-30/2026-11-28',
  evidence = [],
} = {}) {
  const normalizedPages = pages;
  if (normalizedPages.length === 0) {
    return {
      value: null,
      unit: 'units',
      grain: 'parent_units',
      window_days: 30,
      window_basis: 'latest_30_days',
      niche: String(niche || 'Comparable Niche Cohort').trim(),
      period,
      marketplace: 'US',
      coverage_supported: false,
      deduplicated: false,
      supported: false,
      reason: '缺少类目或主词销量回执。',
      evidence,
    };
  }
  let contiguous = true;
  let descending = true;
  let previousSales = Infinity;
  let expectedCursor = 0;
  for (const [i, page] of normalizedPages.entries()) {
    const meta = page.page ?? page;
    const pageSort = meta.sort ?? page.sort ?? sort;
    if (pageSort !== 'monthly_sales_desc') descending = false;
    if (!Number.isSafeInteger(meta.cursor) || meta.cursor !== expectedCursor) contiguous = false;
    for (const row of page.items ?? []) {
      const sales = monthlySales(row);
      if (sales == null) {
        if (previousSales !== 0) descending = false;
        previousSales = 0;
        continue;
      }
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
  const complete = contiguous && descending && meta.truncated !== true && Array.isArray(last.items) &&
    (meta.hasMore === false || (tail != null && tail < BUSINESS_THRESHOLDS.comparable_demand_tail_stop_monthly_sales));
  const hasUnfetchedMore = !complete;

  const excludedSet = new Set(excluded_asins.map(a => String(a || '').trim().toUpperCase()).filter(Boolean));
  const bestByParent = new Map();
  const excludedParents = new Set();
  const comparableAsinsByParent = new Map();
  const variationsByParent = new Map();
  const repScopeMultiParents = new Set();
  let excludedUnits = 0;

  for (const p of normalizedPages) {
    const items = Array.isArray(p?.items) ? p.items : [];
    for (const row of items) {
      const asin = String(row?.asin ?? '').trim().toUpperCase();
      if (!asin) continue;
      const parentKey = String(row?.parent ?? row?.parentAsin ?? row?.parent_asin ?? asin).trim().toUpperCase() || asin;
      const rawUnits = monthlySales(row);
      const units = rawUnits ?? 0;
      if (!finite(units) || units < 0) continue;
      if (excludedSet.has(asin)) {
        excludedParents.add(parentKey);
        excludedUnits += units;
        continue;
      }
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
      const prev = bestByParent.get(parentKey) ?? 0;
      if (units > prev) bestByParent.set(parentKey, units);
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
    const allVariantsComparable = !hasExcludedSibling &&
      (!isRepMulti || (Number.isInteger(totalVars) && totalVars >= 1 && compCount >= totalVars));
    if (allVariantsComparable) {
      lowSum += units;
    }
  }
  const cleanNiche = String(niche || 'Comparable Niche Cohort').trim();
  if (hasUnfetchedMore) {
    return {
      value: null,
      observed_partial_floor_units: highSum,
      pagination_stopped_at_tail_floor: complete,
      excluded_non_comparable_units: excludedUnits,
      incomplete_pagination: true,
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
      reason: '缺少按月销降序、连续游标或合法末页的回执，当前只记录已查销量。',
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
