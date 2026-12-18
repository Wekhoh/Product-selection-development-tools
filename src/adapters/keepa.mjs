/**
 * SellerSprite / Keepa historical curve & package snapshot adapter.
 *
 * Fact-first invariants (verified against 5 real SellerSprite Keepa curves / 690 sample points):
 *  1. Unwraps MCP envelopes cleanly and supports all 3 SellerSprite Keepa shapes:
 *     - Timestamped curve (`ts[]` + `series.*`)
 *     - Compact undated curve (`series.*` without `ts[]` — outputs sample indices only, never invents dates)
 *     - Keepa-sourced package snapshot (`pkgDimensionsSize`, `pkgWeightGram`, `fbaFees`)
 *  2. Explicitly distinguishes `field_not_returned` vs `observed_all_null` vs `observed_values`
 *     for every price, coupon, review, rating, BSR, seller-count, and monthly-sales series.
 *  3. Preserves `ts[]` and enumerates missing calendar dates across the observed window.
 *  4. Computes per-series `high`, `low`, `latest`, `median`, and contiguous run-length plateaus (`runs`),
 *     recording exact `current_price_source` so a 1-point undated `buybox` snapshot NEVER overwrites
 *     a multi-point `price` curve's latest observation.
 *  5. Emits structured coupon status (`< 20%` routine vs `>= 20%` heavy single coupon vs `unknown_not_returned`),
 *     veteran sustained drop / clearance watch hints, and review drop/jump facts for Terra & Q31.
 */
import { sha256Hex, fitJsonTextField } from '../utils/objects.mjs';
import { BUSINESS_THRESHOLDS } from '../business-thresholds.mjs';
import { validEvidenceDate } from '../observations.mjs';
import { calendarDaysBetweenIso, validIsoDate } from '../utils/dates.mjs';
import { isFailedOrEmptyRawReceipt, unwrapMcpEnvelope } from './mcp-envelope.mjs';

const finite = v => typeof v === 'number' && Number.isFinite(v);
const round2 = v => Math.round((v + Number.EPSILON) * 100) / 100;

export const KEEPA_PRICE_SERIES_KEYS = Object.freeze([
  'price',
  'buybox',
  'priceList',
  'dealPrice',
  'priceFBA',
  'priceFBM',
  'pricePrime',
]);

export const KEEPA_COUPON_SERIES_KEYS = Object.freeze([
  'couponHistory',
  'oneTimeCouponHistory',
]);

export const KEEPA_METRIC_SERIES_KEYS = Object.freeze([
  'reviews',
  'rating',
  'bsr',
  'sellers',
  'monthlySoldHistory',
]);

export function utcObservationDay(value) {
  return validEvidenceDate(value) ? new Date(value).toISOString().slice(0, 10) : null;
}

export function normalizeKeepaTimestampToIsoDate(rawTs) {
  if (typeof rawTs === 'string') {
    const trimmed = rawTs.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      return utcObservationDay(trimmed);
    }
    if (/^\d{8}$/.test(trimmed)) {
      const d = `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`;
      return validIsoDate(d) ? d : null;
    }
  }
  if (finite(rawTs) && rawTs > 0) {
    // Handle Unix ms, Unix seconds, or Keepa minutes since 2011-01-01T00:00:00Z (1293840000000 ms).
    let ms = null;
    if (rawTs >= 1e12) ms = rawTs;
    else if (rawTs >= 1e9) ms = rawTs * 1000;
    else if (rawTs >= 1e6) ms = 1293840000000 + rawTs * 60_000;
    if (ms !== null && Number.isFinite(ms)) {
      const iso = new Date(ms).toISOString().slice(0, 10);
      return validIsoDate(iso) ? iso : null;
    }
  }
  return null;
}

function enumerateMissingCalendarDates(sortedUniqueDates) {
  if (sortedUniqueDates.length < 2) return [];
  const present = new Set(sortedUniqueDates);
  const missing = [];
  let curMs = Date.parse(`${sortedUniqueDates[0]}T00:00:00Z`);
  const endMs = Date.parse(`${sortedUniqueDates[sortedUniqueDates.length - 1]}T00:00:00Z`);
  while (curMs + 86_400_000 < endMs) {
    curMs += 86_400_000;
    const d = new Date(curMs).toISOString().slice(0, 10);
    if (!present.has(d)) missing.push(d);
  }
  return missing;
}

function normalizeObservationValue(rawVal, { allowZero = false, isCoupon = false } = {}) {
  if (rawVal === null || rawVal === undefined) return null;
  if (isCoupon && typeof rawVal === 'string') {
    if (/\bspend(?:\s+at\s+least)?\s*(?:US\$|\$|USD)?\s*\d+|\bminimum\s+(?:purchase|order|spend)\b|\borders?\s+(?:over|above|of)\s*\$?\s*\d+|\bbuy\s+[2-9]\d*/i.test(rawVal)) {
      return null;
    }
    const mPct = rawVal.match(/(\d+(?:\.\d+)?)\s*%/);
    if (mPct) return { kind: 'pct', value: Number(mPct[1]) / 100, raw: rawVal };
    const mUsd = rawVal.match(/\$?\s*(\d+(?:\.\d+)?)/);
    if (mUsd && Number(mUsd[1]) > 0) return { kind: 'usd', value: Number(mUsd[1]), raw: rawVal };
    return null;
  }
  if (isCoupon && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
    const pct = finite(rawVal.discountPct ?? rawVal.percent ?? rawVal.pct)
      ? Number(rawVal.discountPct ?? rawVal.percent ?? rawVal.pct)
      : null;
    const usd = finite(rawVal.discountUsd ?? rawVal.amount ?? rawVal.usd)
      ? Number(rawVal.discountUsd ?? rawVal.amount ?? rawVal.usd)
      : null;
    if (pct !== null && pct > 0) return { kind: 'pct', value: pct > 1 ? pct / 100 : pct, raw: rawVal };
    if (usd !== null && usd > 0) return { kind: 'usd', value: usd, raw: rawVal };
    return null;
  }
  if (!finite(rawVal)) return null;
  if (isCoupon) {
    if (rawVal === 0 || rawVal === -1) return null;
    if (rawVal < 0) {
      const absPct = Math.abs(rawVal);
      return absPct > 0 && absPct < 100 ? { kind: 'pct', value: absPct / 100, raw: rawVal } : null;
    }
    return rawVal < 1
      ? { kind: 'pct', value: rawVal, raw: rawVal }
      : { kind: 'usd', value: rawVal, raw: rawVal };
  }
  if (rawVal < 0 || (!allowZero && rawVal === 0)) return null;
  return rawVal;
}

function computeMedianSorted(sortedNums) {
  if (sortedNums.length === 0) return null;
  const mid = Math.floor(sortedNums.length / 2);
  return sortedNums.length % 2 === 1
    ? sortedNums[mid]
    : round2((sortedNums[mid - 1] + sortedNums[mid]) / 2);
}

function summarizeNumericSeries(seriesObj, key, tsDates, { allowZero = false } = {}) {
  if (!seriesObj || !Object.hasOwn(seriesObj, key) || seriesObj[key] === undefined) {
    return {
      field_status: 'field_not_returned',
      raw_length: 0,
      observed_count: 0,
      null_count: 0,
      high: null,
      low: null,
      latest: null,
      median: null,
      first_at: null,
      latest_at: null,
      runs: [],
    };
  }
  const rawArr = Array.isArray(seriesObj[key])
    ? seriesObj[key]
    : (finite(seriesObj[key]) ? [seriesObj[key]] : []);
  const hasAlignedTs = Array.isArray(tsDates) && tsDates.length === rawArr.length && tsDates.some(Boolean);

  const validVals = [];
  let latest = null;
  let latestAt = null;
  let firstAt = null;
  let high = null;
  let low = null;
  let nullCount = 0;
  const runs = [];

  for (let i = 0; i < rawArr.length; i++) {
    const v = normalizeObservationValue(rawArr[i], { allowZero });
    const loc = hasAlignedTs && tsDates[i] ? tsDates[i] : `sample_${i + 1}`;
    if (v === null) {
      nullCount += 1;
      if (runs.length > 0 && runs[runs.length - 1].value === null) {
        runs[runs.length - 1].count += 1;
        runs[runs.length - 1].end = loc;
        runs[runs.length - 1].end_index = i + 1;
      } else {
        runs.push({ value: null, count: 1, start: loc, end: loc, start_index: i + 1, end_index: i + 1 });
      }
      continue;
    }
    validVals.push(v);
    if (firstAt === null) firstAt = loc;
    latest = v;
    latestAt = loc;
    if (high === null || v > high) high = v;
    if (low === null || v < low) low = v;
    if (runs.length > 0 && runs[runs.length - 1].value === v) {
      runs[runs.length - 1].count += 1;
      runs[runs.length - 1].end = loc;
      runs[runs.length - 1].end_index = i + 1;
    } else {
      runs.push({ value: v, count: 1, start: loc, end: loc, start_index: i + 1, end_index: i + 1 });
    }
  }

  if (validVals.length === 0) {
    return {
      field_status: 'observed_all_null',
      raw_length: rawArr.length,
      observed_count: 0,
      null_count: nullCount,
      high: null,
      low: null,
      latest: null,
      median: null,
      first_at: null,
      latest_at: null,
      runs,
    };
  }

  const sorted = [...validVals].sort((a, b) => a - b);
  return {
    field_status: 'observed_values',
    raw_length: rawArr.length,
    observed_count: validVals.length,
    null_count: nullCount,
    high,
    low,
    latest,
    median: computeMedianSorted(sorted),
    first_at: firstAt,
    latest_at: latestAt,
    runs,
  };
}

function summarizeCouponSeries(seriesObj, key, tsDates, referencePriceUsd = null) {
  if (!seriesObj || !Object.hasOwn(seriesObj, key) || seriesObj[key] === undefined) {
    return {
      field_status: 'field_not_returned',
      raw_length: 0,
      observed_count: 0,
      latest_coupon: null,
      max_discount_fraction: null,
    };
  }
  const rawArr = Array.isArray(seriesObj[key]) ? seriesObj[key] : [seriesObj[key]];
  const hasAlignedTs = Array.isArray(tsDates) && tsDates.length === rawArr.length && tsDates.some(Boolean);
  let observedCount = 0;
  let latestCoupon = null;
  let maxFraction = null;

  for (let i = 0; i < rawArr.length; i++) {
    const parsed = normalizeObservationValue(rawArr[i], { isCoupon: true });
    if (!parsed) continue;
    observedCount += 1;
    const loc = hasAlignedTs && tsDates[i] ? tsDates[i] : `sample_${i + 1}`;
    let frac = null;
    if (parsed.kind === 'pct') frac = parsed.value;
    else if (parsed.kind === 'usd' && finite(referencePriceUsd) && referencePriceUsd > 0 && parsed.value < referencePriceUsd) {
      frac = parsed.value / referencePriceUsd;
    }
    latestCoupon = { ...parsed, at: loc, estimated_fraction: frac !== null ? round2(frac * 100) / 100 : null };
    if (frac !== null && (maxFraction === null || frac > maxFraction)) maxFraction = frac;
  }

  if (observedCount === 0) {
    return {
      field_status: 'observed_all_null',
      raw_length: rawArr.length,
      observed_count: 0,
      latest_coupon: null,
      max_discount_fraction: null,
    };
  }
  return {
    field_status: 'observed_values',
    raw_length: rawArr.length,
    observed_count: observedCount,
    latest_coupon: latestCoupon,
    max_discount_fraction: maxFraction !== null ? Math.round(maxFraction * 10000) / 10000 : null,
  };
}

function parseKeepaPackageSnapshot(node) {
  if (!node || typeof node !== 'object') return null;
  const dimStr = typeof node.pkgDimensionsSize === 'string' ? node.pkgDimensionsSize.trim() : '';
  const wtGram = finite(node.pkgWeightGram) && node.pkgWeightGram > 0 ? node.pkgWeightGram : null;
  let dimsIn = null;
  if (dimStr) {
    const m = dimStr.match(/(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(in|inch|inches|cm|mm)?/i);
    if (m) {
      const unit = (m[4] || 'in').toLowerCase();
      const factor = unit === 'cm' ? 1 / 2.54 : unit === 'mm' ? 1 / 25.4 : 1;
      const sides = [Number(m[1]) * factor, Number(m[2]) * factor, Number(m[3]) * factor].sort((a, b) => b - a);
      dimsIn = {
        length_in: Math.round(sides[0] * 1000) / 1000,
        width_in: Math.round(sides[1] * 1000) / 1000,
        height_in: Math.round(sides[2] * 1000) / 1000,
      };
    }
  }
  if (!dimsIn && wtGram === null && !finite(node.fbaFees)) return null;
  return {
    ...(dimsIn ?? {}),
    ...(wtGram !== null ? { unit_weight_lb: Math.round((wtGram / 453.59237) * 10000) / 10000, pkg_weight_gram: wtGram } : {}),
    ...(finite(node.fbaFees) && node.fbaFees > 0 ? { keepa_cached_fba_fee_usd: node.fbaFees } : {}),
  };
}

function detectReviewTrajectoryEvents(reviewsSummary, { ageDays, asin, explicitAnomaly }) {
  const isNewcomer = finite(ageDays) && ageDays >= 0 && ageDays <= BUSINESS_THRESHOLDS.newcomer_max_age_days;
  if (!reviewsSummary || reviewsSummary.field_status !== 'observed_values') {
    return {
      asin,
      review_series_status: reviewsSummary?.field_status ?? 'field_not_returned',
      events: [],
      has_drop_event: false,
      has_jump_event: false,
      max_single_step_increase: 0,
      max_single_step_drop: 0,
      newcomer_review_anomaly_hint: isNewcomer && explicitAnomaly,
    };
  }
  const nonNullRuns = reviewsSummary.runs.filter(r => r.value !== null);
  const events = [];
  let hasDrop = false;
  let hasIncrease = false;
  let maxSingleStepIncrease = 0;
  let maxSingleStepDrop = 0;
  for (let i = 1; i < nonNullRuns.length; i++) {
    const prev = nonNullRuns[i - 1];
    const curr = nonNullRuns[i];
    const delta = curr.value - prev.value;
    const dateFrom = validIsoDate(prev.end) ? prev.end : null;
    const dateTo = validIsoDate(curr.start) ? curr.start : null;
    if (delta < 0) {
      hasDrop = true;
      if (delta < maxSingleStepDrop) maxSingleStepDrop = delta;
      events.push({
        kind: 'review_count_drop',
        direction: 'drop',
        from_count: prev.value,
        to_count: curr.value,
        delta,
        date_from: dateFrom,
        date_to: dateTo,
        at: curr.start,
        asin,
      });
    } else if (delta > 0) {
      hasIncrease = true;
      if (delta > maxSingleStepIncrease) maxSingleStepIncrease = delta;
      events.push({
        kind: 'review_count_increase',
        direction: 'jump',
        from_count: prev.value,
        to_count: curr.value,
        delta,
        date_from: dateFrom,
        date_to: dateTo,
        at: curr.start,
        asin,
      });
    }
  }
  return {
    asin,
    review_series_status: 'observed_values',
    start_reviews: nonNullRuns[0]?.value ?? null,
    end_reviews: nonNullRuns[nonNullRuns.length - 1]?.value ?? null,
    events,
    has_drop_event: hasDrop,
    has_jump_event: hasIncrease,
    max_single_step_increase: maxSingleStepIncrease,
    max_single_step_drop: maxSingleStepDrop,
    newcomer_review_anomaly_hint: isNewcomer && (hasDrop || explicitAnomaly),
  };
}

/**
 * Parse a raw SellerSprite Keepa MCP payload or unwrapped Keepa object into verified factual statistics.
 */
export function parseSellerSpriteKeepaPayload(rawPayload, {
  age_days = null, as_of_date = null, liveActiveAtCutoff = false, liveObservedPriceUsd = null,
  liveObservedNetPriceUsd = null,
} = {}) {
  if (isFailedOrEmptyRawReceipt(rawPayload)) {
    return { status: 'failed_or_empty_receipt', ok: false };
  }
  const unwrapped = unwrapMcpEnvelope(rawPayload);
  if (!unwrapped || typeof unwrapped !== 'object') {
    return { status: 'invalid_payload', ok: false };
  }

  const root = unwrapped.data && typeof unwrapped.data === 'object' && !Array.isArray(unwrapped.data)
    ? unwrapped.data
    : unwrapped;
  const trendNode = root.keepa_trend && typeof root.keepa_trend === 'object'
    ? root.keepa_trend
    : (root.keepa && typeof root.keepa === 'object' ? root.keepa : root);
  const seriesObj = trendNode.series && typeof trendNode.series === 'object'
    ? trendNode.series
    : (root.series && typeof root.series === 'object' ? root.series : null);

  const asinCandidate = root.asin ?? trendNode.asin ?? unwrapped.asin ?? null;
  const asin = typeof asinCandidate === 'string' && /^[A-Z0-9]{10}$/i.test(asinCandidate.trim())
    ? asinCandidate.trim().toUpperCase()
    : null;

  const packageSnapshot = parseKeepaPackageSnapshot(root) ?? parseKeepaPackageSnapshot(trendNode);

  const rawTsFull = Array.isArray(trendNode.ts)
    ? trendNode.ts
    : (Array.isArray(root.ts) ? root.ts : null);
  const tsDatesFull = rawTsFull ? rawTsFull.map(normalizeKeepaTimestampToIsoDate) : null;
  const cutoffIso = utcObservationDay(as_of_date) ?? new Date().toISOString().slice(0, 10);

  let rawTs = rawTsFull;
  let tsDates = tsDatesFull;
  let effectiveSeriesObj = seriesObj;
  if (rawTsFull && tsDatesFull && seriesObj) {
    const keptIdx = [];
    for (let i = 0; i < tsDatesFull.length; i++) {
      if (!tsDatesFull[i] || tsDatesFull[i] <= cutoffIso) keptIdx.push(i);
    }
    rawTs = keptIdx.map(i => rawTsFull[i]);
    tsDates = keptIdx.map(i => tsDatesFull[i]);
    const slicedSeries = {};
    for (const [sKey, sVal] of Object.entries(seriesObj)) {
      if (Array.isArray(sVal) && sVal.length === rawTsFull.length) {
        slicedSeries[sKey] = keptIdx.map(i => sVal[i]);
      } else {
        slicedSeries[sKey] = sVal;
      }
    }
    effectiveSeriesObj = slicedSeries;
  }

  const validDates = tsDates ? [...new Set(tsDates.filter(Boolean))].sort() : [];
  const hasTimestamps = validDates.length > 0;
  const calendarSpanDays = hasTimestamps && validDates.length >= 2
    ? calendarDaysBetweenIso(validDates[0], validDates[validDates.length - 1]) + 1
    : (validDates.length === 1 ? 1 : null);
  const missingCalendarDates = hasTimestamps ? enumerateMissingCalendarDates(validDates) : [];

  if (!effectiveSeriesObj) {
    return {
      ok: Boolean(packageSnapshot),
      status: packageSnapshot ? 'package_snapshot_only' : 'no_keepa_series',
      asin,
      shape: packageSnapshot ? 'package_snapshot' : 'unknown',
      has_timestamps: false,
      ts: null,
      package_snapshot: packageSnapshot,
    };
  }

  const priceSeries = {};
  for (const key of KEEPA_PRICE_SERIES_KEYS) {
    priceSeries[key] = summarizeNumericSeries(effectiveSeriesObj, key, tsDates, { allowZero: false });
  }

  const metricSeries = {};
  for (const key of KEEPA_METRIC_SERIES_KEYS) {
    metricSeries[key] = summarizeNumericSeries(effectiveSeriesObj, key, tsDates, {
      allowZero: key === 'reviews' || key === 'monthlySoldHistory',
    });
  }

  // Determine authoritative current price & source WITHOUT letting a 1-point undated buybox override a multi-point price curve!
  const priceStat = priceSeries.price;
  const buyboxStat = priceSeries.buybox;
  let currentPriceUsd = null;
  let currentPriceSource = null;

  const buyboxAlignedOrLonger =
    buyboxStat.field_status === 'observed_values' &&
    (
      priceStat.field_status !== 'observed_values' ||
      (buyboxStat.raw_length > 1 && buyboxStat.raw_length >= priceStat.raw_length)
    );

  if (buyboxAlignedOrLonger) {
    currentPriceUsd = buyboxStat.latest;
    currentPriceSource = 'buybox';
  } else if (priceStat.field_status === 'observed_values') {
    currentPriceUsd = priceStat.latest;
    currentPriceSource = 'price';
  } else if (buyboxStat.field_status === 'observed_values') {
    currentPriceUsd = buyboxStat.latest;
    currentPriceSource = 'buybox_single_snapshot';
  } else if (priceSeries.priceFBA.field_status === 'observed_values') {
    currentPriceUsd = priceSeries.priceFBA.latest;
    currentPriceSource = 'priceFBA';
  }

  // Primary trajectory line for regular-price plateau analysis: aligned buybox when multi-point, else price.
  const primaryLineKey = buyboxAlignedOrLonger ? 'buybox' : 'price';
  const primaryLine = priceSeries[primaryLineKey];
  const nonNullRuns = primaryLine.runs.filter(r => r.value !== null);
  const latestRun = nonNullRuns.length > 0 ? nonNullRuns[nonNullRuns.length - 1] : null;
  const dominantPriceCounts = new Map();
  for (const r of nonNullRuns) {
    dominantPriceCounts.set(r.value, (dominantPriceCounts.get(r.value) ?? 0) + r.count);
  }
  let dominantPriceUsd = null;
  let dominantPriceSamples = 0;
  for (const [val, cnt] of dominantPriceCounts.entries()) {
    if (cnt > dominantPriceSamples) {
      dominantPriceUsd = val;
      dominantPriceSamples = cnt;
    }
  }

  const couponFractionAtIndex = (idx, refPrice) => {
    if (!finite(refPrice) || refPrice <= 0) return 0;
    let best = 0;
    for (const ck of KEEPA_COUPON_SERIES_KEYS) {
      const arr = effectiveSeriesObj[ck];
      if (!Array.isArray(arr) || idx >= arr.length) continue;
      const parsed = normalizeObservationValue(arr[idx], { isCoupon: true });
      if (!parsed) continue;
      let frac = 0;
      if (parsed.kind === 'pct') frac = parsed.value;
      else if (parsed.kind === 'usd' && parsed.value < refPrice) frac = parsed.value / refPrice;
      if (frac > 0 && frac < 1 && frac > best) best = frac;
    }
    return best;
  };

  // Slice timestamped series strictly to the trailing owner-confirmed 90-day window (`newcomer_max_age_days = 90`).
  // Undated or sub-90d curves never claim a verified 90-day steady plateau.
  let window90dPrimary = null;
  let window90dRange = null;
  let unpricedSpanDays = 0;
  let heavyCouponDays90d = 0;
  const couponDays = new Map();
  const couponAtDate = new Map();
  const couponReturned = KEEPA_COUPON_SERIES_KEYS.some(key => Object.hasOwn(effectiveSeriesObj, key));
  const regularPrice90dVals = [];
  const realizedNet90dVals = [];
  let latestCouponFraction = 0;
  const rawPrimaryArr = Array.isArray(effectiveSeriesObj[primaryLineKey])
    ? effectiveSeriesObj[primaryLineKey]
    : (finite(effectiveSeriesObj[primaryLineKey]) ? [effectiveSeriesObj[primaryLineKey]] : []);
  if (rawPrimaryArr.length > 0) {
    for (let i = rawPrimaryArr.length - 1; i >= 0; i--) {
      const pv = normalizeObservationValue(rawPrimaryArr[i], { allowZero: false });
      if (pv !== null) {
        latestCouponFraction = Math.round(couponFractionAtIndex(i, pv) * 10000) / 10000;
        break;
      }
    }
  }
  if (hasTimestamps && Array.isArray(tsDates) && tsDates.length === rawPrimaryArr.length) {
    const windowEndIso = cutoffIso;
    const windowDays = BUSINESS_THRESHOLDS.newcomer_max_age_days;
    const endMs = Date.parse(`${windowEndIso}T00:00:00Z`);
    const startMs = endMs - (windowDays - 1) * 86_400_000;
    const windowStartIso = new Date(startMs).toISOString().slice(0, 10);
    const lastTrackingDate = validDates.at(-1);
    // A dated live offer corroborates the quiet tail only if the series covers the
    // window opening and its last dated event was in stock.
    const lastTrackedPrice = normalizeObservationValue(rawPrimaryArr[tsDates.lastIndexOf(lastTrackingDate)], { allowZero: false });
    const liveTail = liveActiveAtCutoff === true && finite(liveObservedPriceUsd) && liveObservedPriceUsd > 0 &&
      validDates[0] <= windowStartIso && lastTrackedPrice !== null;
    const lastTrackingMs = Date.parse(`${lastTrackingDate}T00:00:00Z`);
    const coveredEndMs = liveTail || lastTrackingMs === endMs - 86_400_000 ? endMs : lastTrackingMs;
    const slicedVals = [];
    const slicedDates = [];
    let sampledDays = 0;
    let priceObservationCount = 0;
    if (coveredEndMs >= startMs) {
      const eventsByDate = new Map();
      for (let i = 0; i < rawPrimaryArr.length; i++) {
        const d = tsDates[i];
        if (d && d <= windowEndIso) eventsByDate.set(d, i);
      }
      let activeIdx = eventsByDate.get(validDates.findLast(d => d < windowStartIso));
      if (!eventsByDate.has(windowStartIso) && normalizeObservationValue(rawPrimaryArr[activeIdx]) !== null) {
        priceObservationCount++;
      }
      for (let curMs = startMs; curMs <= coveredEndMs; curMs += 86_400_000) {
        const d = new Date(curMs).toISOString().slice(0, 10);
        activeIdx = eventsByDate.get(d) ?? activeIdx;
        if (activeIdx == null) continue;
        // Keepa's final event owns this day's sample. A current FBA offer can fill a silent cutoff day.
        const useLiveOffer = liveTail && d === windowEndIso && !eventsByDate.has(d);
        const rawVal = useLiveOffer ? liveObservedPriceUsd : rawPrimaryArr[activeIdx];
        slicedVals.push(rawVal);
        slicedDates.push(d);
        const pv = normalizeObservationValue(rawVal, { allowZero: false });
        if (pv !== null) {
          sampledDays++;
          if (useLiveOffer || eventsByDate.has(d)) priceObservationCount++;
          const cf = couponFractionAtIndex(activeIdx, pv);
          if (couponReturned) {
            couponAtDate.set(d, cf);
            couponDays.set(cf, (couponDays.get(cf) ?? 0) + 1);
          }
          const net = useLiveOffer && finite(liveObservedNetPriceUsd) && liveObservedNetPriceUsd > 0
            ? liveObservedNetPriceUsd : round2(pv * (1 - cf));
          realizedNet90dVals.push(net);
          if (cf >= BUSINESS_THRESHOLDS.heavy_single_coupon_pct_threshold) {
            heavyCouponDays90d += 1;
          } else {
            regularPrice90dVals.push(pv);
          }
        }
      }
    }
    if (sampledDays > 0) {
      window90dPrimary = summarizeNumericSeries({ [primaryLineKey]: slicedVals }, primaryLineKey, slicedDates, { allowZero: false });
      window90dRange = {
        from: window90dPrimary.first_at,
        through: window90dPrimary.latest_at,
        sampled_days: sampledDays,
        price_observation_count: priceObservationCount,
        calendar_span_days: calendarDaysBetweenIso(window90dPrimary.first_at, window90dPrimary.latest_at) + 1,
        window_days: windowDays,
      };
    } else if (slicedVals.every(value => value === null)) {
      // An explicitly empty price series has coverage, but no usable pricing window.
      unpricedSpanDays = slicedVals.length;
    }
  }

  const coversFull90dWindow = Boolean(
    window90dRange?.calendar_span_days >= BUSINESS_THRESHOLDS.newcomer_max_age_days &&
    window90dRange.price_observation_count >= 2,
  );
  const continuousHeavyCoupon90d = heavyCouponDays90d > 0 && regularPrice90dVals.length === 0;
  const realizedNet90dMedianUsd = realizedNet90dVals.length > 0
    ? (() => {
        const s = [...realizedNet90dVals].sort((a, b) => a - b);
        const m = Math.floor(s.length / 2);
        return s.length % 2 === 1 ? s[m] : round2((s[m - 1] + s[m]) / 2);
      })()
    : null;

  const fullCurveMedianUsd = primaryLine.median;
  const regularMedianUsd = hasTimestamps && coversFull90dWindow && !continuousHeavyCoupon90d
    ? computeMedianSorted(regularPrice90dVals.sort((a, b) => a - b))
    : null;
  const undatedSampleMedianUsd = !hasTimestamps ? fullCurveMedianUsd : null;

  // Price steps and quiet gaps remain visible alongside the dated regular-price median.
  const isTailBelowDominant =
    latestRun !== null &&
    dominantPriceUsd !== null &&
    nonNullRuns.length >= 2 &&
    latestRun.value < dominantPriceUsd;
  const nonNullRuns90d = window90dPrimary ? window90dPrimary.runs.filter(r => r.value !== null) : [];
  const window90dTransitions = [];
  for (let i = 1; i < nonNullRuns90d.length; i++) {
    const prev = nonNullRuns90d[i - 1];
    const curr = nonNullRuns90d[i];
    window90dTransitions.push({
      from_price_usd: prev.value,
      to_price_usd: curr.value,
      delta_usd: round2(curr.value - prev.value),
      date_from: validIsoDate(prev.end) ? prev.end : null,
      date_to: validIsoDate(curr.start) ? curr.start : null,
    });
  }
  const window90dPriceDelta = window90dRange && window90dPrimary && finite(window90dPrimary.low) && finite(window90dPrimary.high)
    ? {
      observed_price_min_usd: window90dPrimary.low,
      observed_price_max_usd: window90dPrimary.high,
      observed_date_start: window90dRange.from,
      observed_date_end: window90dRange.through,
      delta_usd: round2(window90dPrimary.high - window90dPrimary.low),
      first_price_usd: nonNullRuns90d[0]?.value ?? null,
      latest_price_usd: nonNullRuns90d[nonNullRuns90d.length - 1]?.value ?? null,
      signed_change_usd: nonNullRuns90d.length >= 2
        ? round2(nonNullRuns90d[nonNullRuns90d.length - 1].value - nonNullRuns90d[0].value)
        : 0,
      transitions: window90dTransitions,
    }
    : null;
  const priceFloor = BUSINESS_THRESHOLDS.minimum_reference_price_usd;
  const belowFloorTail = regularMedianUsd >= priceFloor && window90dPrimary.latest < priceFloor;
  const sustainedDropWatch = belowFloorTail || [root, trendNode].some(node =>
    node.sustained_drop_or_clearance_watch === true || node.keepa_clearance === true ||
    node.keepa_price_war === true || node.keepa_sustained_drop === true || node.terminal_price_crash === true);
  const keepaSteadyVerified = regularMedianUsd !== null && !sustainedDropWatch;

  const refListForCoupon = priceSeries.priceList.latest ?? window90dPrimary?.median ?? fullCurveMedianUsd ?? currentPriceUsd;
  const couponSeries = {};
  for (const key of KEEPA_COUPON_SERIES_KEYS) {
    couponSeries[key] = summarizeCouponSeries(effectiveSeriesObj, key, tsDates, refListForCoupon);
  }
  const allCouponsNotReturned = KEEPA_COUPON_SERIES_KEYS.every(k => couponSeries[k].field_status === 'field_not_returned');
  const anyCouponObserved = KEEPA_COUPON_SERIES_KEYS.some(k => couponSeries[k].field_status === 'observed_values');
  const maxCouponFrac = KEEPA_COUPON_SERIES_KEYS.reduce((mx, k) => {
    const f = couponSeries[k].max_discount_fraction;
    return f !== null && (mx === null || f > mx) ? f : mx;
  }, null);
  const couponStatus = allCouponsNotReturned
    ? 'unknown_not_returned'
    : !anyCouponObserved
      ? 'none_observed'
      : (maxCouponFrac !== null && maxCouponFrac >= BUSINESS_THRESHOLDS.heavy_single_coupon_pct_threshold
        ? 'heavy_ge_20pct'
        : 'routine_under_20pct');

  const reviewTrajectory = detectReviewTrajectoryEvents(metricSeries.reviews, {
    ageDays: age_days ?? root.age_days ?? trendNode.age_days,
    asin,
    explicitAnomaly: [root, trendNode].some(node => node.seed_merged_reviews === true ||
      node.old_reviews_predate_launch === true || node.confirmed_abnormal_review_manipulation === true ||
      node.review_anomaly_watch === true),
  });

  return {
    ok: true,
    status: 'parsed',
    asin,
    coupon_summary: {
      current_fraction: couponReturned && currentPriceUsd !== null ? latestCouponFraction : null,
      regular_fraction_90d: [...couponDays].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
    },
    aligned_review_events: reviewTrajectory.events.filter(event => validIsoDate(event.date_to) &&
      event.date_to >= window90dRange?.from && event.date_to <= window90dRange?.through &&
      (event.delta < 0 || event.delta > 1)).map(event => ({
        date: event.date_to, delta: event.delta,
        price_usd: window90dPrimary?.runs.find(run => run.start <= event.date_to && run.end >= event.date_to)?.value ?? null,
        coupon_fraction: couponAtDate.get(event.date_to) ?? null,
      })),
    shape: hasTimestamps ? 'timestamped_keepa_curve' : 'undated_compact_curve',
    has_timestamps: hasTimestamps,
    ts: rawTs ? [...rawTs] : null,
    ts_iso_dates: tsDates,
    date_window: hasTimestamps
      ? {
        from: validDates[0],
        through: validDates[validDates.length - 1],
        calendar_span_days: calendarSpanDays,
        sampled_days: validDates.length,
        missing_calendar_days_count: missingCalendarDates.length,
        missing_calendar_dates: missingCalendarDates,
      }
      : null,
    ...(unpricedSpanDays && { unpriced_span_days: unpricedSpanDays }),
    window_90d: window90dRange
      ? {
        ...window90dRange,
        high_usd: window90dPrimary.high,
        low_usd: window90dPrimary.low,
        median_usd: window90dPrimary.median,
        realized_net_median_usd: realizedNet90dMedianUsd,
        latest_usd: window90dPrimary.latest,
        observed_count: window90dPrimary.observed_count,
        runs: window90dPrimary.runs,
        ...(window90dPriceDelta ?? {}),
      }
      : null,
    window_90d_price_delta: window90dPriceDelta,
    current_price_usd: currentPriceUsd,
    current_price_source: currentPriceSource,
    primary_trajectory_line: primaryLineKey,
    regular_median_usd: regularMedianUsd,
    keepa_90d_median_usd: regularMedianUsd,
    realized_net_90d_median_usd: realizedNet90dMedianUsd,
    continuous_heavy_coupon_90d: continuousHeavyCoupon90d,
    latest_coupon_fraction: latestCouponFraction > 0 ? latestCouponFraction : null,
    full_window_median_usd: fullCurveMedianUsd,
    undated_sample_median_usd: undatedSampleMedianUsd,
    dominant_plateau_usd: dominantPriceUsd,
    dominant_plateau_samples: dominantPriceSamples,
    tail_run_samples: latestRun?.count ?? 0,
    is_brief_tail_dip: isTailBelowDominant,
    keepa_90d_steady: keepaSteadyVerified,
    sustained_drop_or_clearance_watch: sustainedDropWatch,
    coupon_status: couponStatus,
    max_coupon_discount_fraction: maxCouponFrac,
    price_series: priceSeries,
    coupon_series: couponSeries,
    metric_series: metricSeries,
    review_trajectory: reviewTrajectory,
    package_snapshot: packageSnapshot,
  };
}

// The pricing engine needs dated coverage and settlement medians. They remain independent
// of the text budget for a model request.
export function keepaPricingEvidence(parsed) {
  return {
    asin: parsed.asin, status: parsed.status, has_timestamps: parsed.has_timestamps,
    window_90d: parsed.window_90d ?? null,
    ...(parsed.unpriced_span_days && { unpriced_span_days: parsed.unpriced_span_days }),
    keepa_90d_median_usd: parsed.keepa_90d_median_usd ?? null,
    undated_sample_median_usd: parsed.undated_sample_median_usd ?? null,
    keepa_90d_steady: parsed.keepa_90d_steady === true,
    continuous_heavy_coupon_90d: parsed.continuous_heavy_coupon_90d,
    realized_net_90d_median_usd: parsed.realized_net_90d_median_usd,
  };
}

export const MARKET_PEER_FACT_BYTES = 1200;

function largestChanges(rows, amount) {
  return [...rows].sort((a, b) => Math.abs(amount(b)) - Math.abs(amount(a))).slice(0, 12);
}

// Allocate space to the largest review and price changes and the longest price plateaus.
// Dates stay paired with their observations even if the pack budget admits fewer rows.
export function buildKeepaPeerFactsForMarketJudge(parsed, context = {}, maxBytes = MARKET_PEER_FACT_BYTES) {
  if (!parsed || parsed.ok === false) return null;
  const window = parsed.window_90d;
  const days = new Map();
  const coverage = context.price_coverage && window?.runs?.length ? { priced: 0, span: 0, max_gap: 0 } : null;
  for (const run of window?.runs ?? []) {
    if (finite(run.value)) days.set(run.value, (days.get(run.value) ?? 0) + run.count);
    if (coverage) {
      coverage.span += run.count;
      if (finite(run.value)) coverage.priced += run.count;
      if (run.value === null) coverage.max_gap = Math.max(coverage.max_gap, run.count);
    }
  }
  const plateaus = parsed.price_plateaus_90d ?? [...days].sort((a, b) => b[1] - a[1]).slice(0, 6)
    .map(([price_usd, count]) => ({ price_usd, days: count, share_pct: round2(100 * count / window.sampled_days) }));
  const transitions = parsed.window_90d_price_delta;
  const changes = Array.isArray(transitions) ? transitions.filter(row => row.from !== row.to && validIsoDate(row.date)) : (transitions?.transitions ?? window?.transitions ?? [])
    .filter(row => row.delta_usd !== 0).map(row => ({ date: row.date_to, from: row.from_price_usd, to: row.to_price_usd }));
  const reviewEvents = parsed.aligned_review_events ?? (parsed.review_trajectory?.events ?? [])
    .filter(row => (row.delta < 0 || row.delta > 1) && validIsoDate(row.date_to) &&
      row.date_to >= window?.from && row.date_to <= window?.through)
    .map(row => ({
      date: row.date_to, delta: row.delta,
      price_usd: window.runs?.find(run => run.start <= row.date_to && run.end >= row.date_to)?.value ?? null,
      coupon_fraction: parsed.coupon_status === 'none_observed' ? 0 : null,
    }));
  const facts = {
    asin: parsed.asin,
    ...(window ? { period: [window.from, window.through] } : parsed.period ? { period: parsed.period } : {}),
    regular_median_usd: parsed.regular_median_usd ?? parsed.keepa_90d_median_usd ?? null,
    low_usd: window?.low_usd ?? parsed.low_usd ?? null, high_usd: window?.high_usd ?? parsed.high_usd ?? null,
    ...(parsed.current_price_usd != null && { current_price_usd: parsed.current_price_usd }),
    price_plateaus_90d: [], window_90d_price_delta: [], aligned_review_events: [],
    coupon_summary: parsed.coupon_summary ?? {
      current_fraction: parsed.coupon_status === 'unknown_not_returned' ? null :
        parsed.latest_coupon_fraction ?? (parsed.coupon_status === 'none_observed' ? 0 : null),
      regular_fraction_90d: parsed.coupon_status === 'none_observed' && window ? 0 : null,
    },
    total_rating_count: context.total_rating_count ?? parsed.total_rating_count ?? parsed.review_trajectory?.end_reviews ?? null,
    written_review_origin_sample: context.written_review_origin_sample ?? parsed.written_review_origin_sample ?? null,
    ...(context.category_velocity_context && { category_velocity_context: context.category_velocity_context }),
    ...(context.prior_visual_verdict && { prior_visual_verdict: context.prior_visual_verdict.verdict ?? context.prior_visual_verdict }),
    ...(context.main_image_ref && { main_image_ref: context.main_image_ref }),
    ...(parsed.undated_sample_median_usd != null && { undated_sample_median_usd: parsed.undated_sample_median_usd }),
    ...(parsed.status === 'package_snapshot_only' && { status: parsed.status, package_snapshot: parsed.package_snapshot }),
  };
  // Reserve space for actual observations instead of an omitted null field.
  if (context.omit_unknown_review_origin && facts.written_review_origin_sample === null) delete facts.written_review_origin_sample;
  const bytes = () => Buffer.byteLength(JSON.stringify(facts));
  if (bytes() > maxBytes && facts.main_image_ref) {
    facts.main_image_ref = 'sha256:' + sha256Hex(String(facts.main_image_ref));
  }
  if (bytes() > maxBytes && facts.written_review_origin_sample) {
    const sample = facts.written_review_origin_sample;
    facts.written_review_origin_sample = { evidence_sha256: sha256Hex(JSON.stringify(sample)),
      ...(Number.isInteger(sample.count) && { count: sample.count }) };
  }
  const excerpts = [];
  for (const [key, value] of Object.entries(context.listing_facts ?? {})) {
    if (key === 'observed_price_usd' && value === null) facts[key] = null;
    if (value == null || value === '') continue;
    if (typeof value === 'string') excerpts.push([key, value]);
    else if (finite(value) || typeof value === 'boolean') facts[key] = value;
  }
  const groups = [
    [facts.aligned_review_events, largestChanges(reviewEvents, row => row.delta)],
    [facts.price_plateaus_90d, plateaus.slice(0, 6)],
    [facts.window_90d_price_delta, largestChanges(changes, row => row.to - row.from)],
  ];
  // Price eligibility depends on the actual retail set. Keep the strongest dated
  // changes and the listing before spending the rest of the budget on history.
  const listingLimit = context.listing_limit;
  for (let i = 0; i < 12; i++) {
    for (const [output, candidates] of groups) {
      if (!candidates[i]) continue;
      output.push(candidates[i]);
      if (bytes() > (i === 0 && listingLimit ? listingLimit : maxBytes)) output.pop();
    }
    if (i === 0 && listingLimit) {
      for (const [key, value] of excerpts) {
        // Ordinary complete fields can exceed the small-pack history target.
        // Oversize descriptions use only the remaining excerpt allowance.
        const limit = Buffer.byteLength(value) > listingLimit ? maxBytes : listingLimit;
        fitJsonTextField(facts, key, value, limit);
      }
    }
  }
  if (!listingLimit) for (const [key, value] of excerpts) fitJsonTextField(facts, key, value, maxBytes);
  for (const rows of [facts.aligned_review_events, facts.window_90d_price_delta]) rows.sort((a, b) => a.date.localeCompare(b.date));
  // Fit the same evidence first. Two coupon fractions in wire order free the bytes for coverage.
  if (context.price_coverage) {
    facts.coupon = [facts.coupon_summary.current_fraction, facts.coupon_summary.regular_fraction_90d];
    delete facts.coupon_summary;
    if (coverage) facts.price_days = coverage;
    else if (parsed.unpriced_span_days) {
      facts.price_days = { priced: 0, span: parsed.unpriced_span_days, max_gap: parsed.unpriced_span_days };
    }
  }
  return facts;
}
