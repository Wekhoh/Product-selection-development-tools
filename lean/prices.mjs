import { BUSINESS_THRESHOLDS as limits } from '../src/business-thresholds.mjs';
import { calendarDaysBetweenIso as days, validIsoDate } from '../src/utils/dates.mjs';
import { optionalReceipt } from './receipts.mjs';

const positive = (value) => Number.isFinite(value) && value > 0;
const usd = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
const iso = (time) => new Date(time).toISOString().slice(0, 10);
const dayMs = 86400000;

function center(values, value) {
  const ordered = values.toSorted((a, b) => value(a) - value(b));
  const mid = Math.floor(ordered.length / 2);
  return ordered.slice(mid - (ordered.length % 2 === 0 ? 1 : 0), mid + 1);
}

function median(values) {
  if (!values.length) return null;
  const ordered = center(values, (n) => n);
  if (ordered.length === 1) return ordered[0];
  return (Math.round(ordered[0] * 10000) + Math.round(ordered[1] * 10000)) / 20000;
}

function recordedDiscount(value, gross) {
  // Keepa signed percent or dollar amount. Never reuse a current listing coupon.
  if (typeof value === 'string') {
    const match = /^\s*\$?(\d+(?:\.\d+)?)\s*(%|USD)?\s*$/i.exec(value);
    if (!match) return null;
    return match[2] === '%' ? (gross * Number(match[1])) / 100 : Number(match[1]);
  }
  if (value && typeof value === 'object') {
    const pct = value.discountPct ?? value.percent ?? value.pct;
    if (positive(pct)) return gross * (pct > 1 ? pct / 100 : pct);
    return value.discountUsd ?? value.amount ?? value.usd;
  }
  if (!Number.isFinite(value) || value === -1 || value <= -100 || value === 0) return null;
  if (value < 0) return (-value * gross) / 100;
  return value < 1 ? value * gross : value;
}

function effective(series, index, key) {
  const amount = series[key][index];
  if (!positive(amount)) return null;
  const list = series.priceList?.[index];
  const coupon = series.couponHistory?.[index] ?? series.oneTimeCouponHistory?.[index];
  const alreadyNet = list > amount && usd(list - recordedDiscount(coupon, list)) === amount;
  const gross = alreadyNet ? list : amount;
  const discount = recordedDiscount(coupon, gross);
  const applied = positive(discount) && discount < gross;
  const net = applied ? usd(gross - discount) : amount;
  return positive(net)
    ? { gross, net, coupon: applied ? true : coupon === 0 ? false : null,
        heavy: applied && discount / gross >= limits.heavy_single_coupon_pct_threshold }
    : null;
}

export function priceHistory(listing, body, asOf, temporary = false) {
  if (
    body?.asin !== listing.asin ||
    (body.dataAsin && body.dataAsin !== listing.asin) ||
    (body.parentAsin && listing.parent && body.parentAsin !== listing.parent)
  )
    throw Error('价格记录与子体或父体不符');
  if (!validIsoDate(asOf) || !validIsoDate(listing.availableDate)) return null;
  const age = days(listing.availableDate, asOf);
  if (age < 0 || age <= limits.newcomer_max_age_days !== temporary) return null;
  const { ts, series } = body;
  if (!Array.isArray(ts) || !ts.length || !series) return null;
  const aligned = Object.fromEntries(
    Object.entries(series).filter(([, v]) => Array.isArray(v) && v.length === ts.length)
  );
  const events = new Map();
  for (const [index, time] of ts.entries()) {
    if (!Number.isSafeInteger(time) || time < 1e9 || time > 1e13) throw Error('历史日期单位不明');
    const day = iso(time >= 1e12 ? time : time * 1000);
    if (day <= asOf && (!events.has(day) || ts[events.get(day)] < time)) events.set(day, index);
  }
  const start = iso(Date.parse(asOf) - Math.min(age, limits.pricing_history_days - 1) * dayMs);
  const dates = [...events.keys()].sort();
  const last = dates.at(-1);
  if (!last) return null;
  const snapshots = [];
  for (const key of ['buybox', 'price']) {
    if (!aligned[key]) continue;
    const daily = [];
    let current = events.get(dates.findLast((day) => day < start));
    for (let time = Date.parse(start); time <= Date.parse(last); time += dayMs) {
      const day = iso(time);
      current = events.get(day) ?? current;
      if (current == null) continue;
      const point = effective(aligned, current, key);
      if (point) daily.push({ day, ...point });
    }
    // A contemporaneous quote may confirm the tail, never fill an absent history.
    if (last < asOf && daily.at(-1)?.day === last && daily.at(-1).gross === listing.price && dates[0] <= start)
      daily.push({ day: asOf, gross: listing.price, net: listing.price, coupon: null, heavy: false });
    const recent = daily.filter((row) => days(row.day, asOf) < limits.pricing_recent_days);
    const reliable =
      daily[0]?.day === start &&
      daily.at(-1)?.day === asOf &&
      new Set(daily.map((row) => row.day).filter((day) => events.has(day) || day === start || day === asOf)).size > 1;
    snapshots.push({
      key,
      reliable,
      from: daily[0]?.day,
      through: daily.at(-1)?.day,
      count: daily.length,
      medianUsd: median(daily.map((row) => row.net)),
      pricingDays: center(daily, (row) => row.net),
      recentUsd: median(recent.map((row) => row.net)),
      recentDays: recent.length,
      couponHistory: daily.some((row) => row.coupon) ? 'observed' :
        daily.length && daily.every((row) => row.coupon === false) ? 'absent' : 'unknown',
      heavy: daily.some((row) => row.heavy),
    });
  }
  const truncated = body.truncated === true || body.page?.truncated === true || body.dataStatus === 'TRUNCATED';
  const selected = truncated ? null : snapshots.find((row) => row.reliable);
  return { temporary, truncated, selected: selected ?? null, snapshots };
}

export function pricePlan(target, comparables, asOf) {
  const age = (row) => days(row.availableDate, asOf);
  const allNew = [target, ...comparables].every(
    (row) => age(row) != null && age(row) >= 0 && age(row) <= limits.newcomer_max_age_days
  );
  const eligible = (row) => age(row) != null && age(row) >= 0 && (allNew || age(row) > limits.newcomer_max_age_days);
  const parents = new Map();
  // Keep assistant order of comparability. Check age against all observations before truncation.
  for (const row of comparables) {
    if (
      !target.parent ||
      !row.parent ||
      row.parent === target.parent ||
      row.asin === target.asin ||
      !eligible(row) ||
      row.fulfillment !== 'FBA' ||
      row.bestSellingVariant === false ||
      !Number.isFinite(row.monthlySales) ||
      row.monthlySales < limits.zombie_min_monthly_sales ||
      row.monthlySalesScope !== 'representative_variant' ||
      row.clearance
    )
      continue;
    // An eligible, closer sibling wins over a more popular but different kit.
    if (!parents.has(row.parent)) parents.set(row.parent, row);
  }
  const selected = [...parents.values()].slice(0, limits.pricing_competitor_limit);
  return { allNew, selected, targetEligible: eligible(target) && !target.clearance };
}

// Keep the gross amount paired with the exact days and children behind the
// net median. A calculated middle pair uses the same weights on both sides.
function coupon(rows) {
  const middle = center(rows, (row) => row.usd);
  const parts = middle.map((row) => {
    const points = row.history?.selected?.pricingDays ?? [];
    return { asin: row.asin, ref: row.ref, points, gross: median(points.map((p) => p.gross)) ?? row.usd };
  });
  if (!parts.some((p) => p.points.some((day) => day.coupon)))
    return parts.every((p) => p.points.length && p.points.every((day) => day.coupon === false)) ? null : { unknown: true };
  return {
    listUsd: median(parts.map((p) => p.gross)),
    evidence: parts.map(({ asin, ref, points }) => ({ asin, ref, points })),
  };
}

export function scenarios(target, peers) {
  const usable = peers.filter((row) => positive(row.usd));
  const passing = usable.filter((row) => row.usd >= limits.minimum_reference_price_usd);
  const options = [];
  if (target?.usd >= limits.minimum_reference_price_usd)
    options.push({ kind: 'target', saleUsd: target.usd, asins: [target.asin], coupon: coupon([target]) });
  if (passing.length)
    options.push({
      kind: 'competitor',
      coupon: coupon(passing),
      saleUsd: median(passing.map((row) => row.usd)),
      asins: passing.map((row) => row.asin),
      single: passing.length === 1,
      calculated: passing.length % 2 === 0,
    });
  const note = usable.length
    ? usable.length + ' 款有效参照中，' + passing.length + ' 款达到售价门槛'
    : '暂无有效竞品价';
  return { target, peers, options, note };
}

// A recorded request takes precedence over a stale answer, including while
// the provider has yet to return. The original request defines its child.
function trackedPrices(db, asOf, reads) {
  const byAsin = new Map();
  for (const entry of reads ?? []) {
    if (entry.tool !== 'keepa_trend') continue;
    const row = db
      .prepare(`SELECT normalized_params_json, status FROM api_request_ledger
      WHERE rowid=? AND provider='sellersprite' AND marketplace='US' AND tool_name='keepa_trend'
      AND observation_cutoff_date=?`)
      .get(entry.id, asOf);
    if (!row) throw Error('历史价登记与观察日不符');
    const { asin } = JSON.parse(row.normalized_params_json);
    if (!asin) throw Error('历史价请求缺子体');
    byAsin.set(asin, { id: entry.id, status: row.status });
  }
  return byAsin;
}

export function priceFromOriginals(db, target, comparables, asOf, records = {}, reads) {
  const plan = pricePlan(target, comparables, asOf);
  const tracked = trackedPrices(db, asOf, reads);
  const read = (row) => {
    const entry = tracked.get(row.asin);
    const id = entry?.id ?? records[row.asin];
    if (entry && !['completed', 'failed'].includes(entry.status))
      return { asin: row.asin, usd: null, status: 'pending', id };
    if (!id) return { asin: row.asin, usd: null, status: 'not_requested' };
    const { body, params, ref, failed } = optionalReceipt(db, id, 'keepa_trend');
    if (
      ref.day !== asOf ||
      params.asin !== row.asin ||
      (params.marketplace && params.marketplace !== 'US') ||
      (body.currency && body.currency !== 'USD')
    )
      throw Error('日期、币种或取价对象不符');
    if (failed) return { asin: row.asin, usd: null, status: 'failed', ref };
    const history = priceHistory(row, body, asOf, plan.allNew);
    return {
      asin: row.asin,
      ref,
      history,
      usd: history?.selected?.medianUsd ?? null,
      status: history?.selected ? 'observed' : history?.truncated ? 'truncated' : 'insufficient',
    };
  };
  const self = plan.targetEligible ? read(target) : null;
  const peers = plan.selected.map(read);
  const missing = [self, ...peers].filter((row) => row && row.usd == null).map((row) => row.asin);
  const result = scenarios(self, peers);
  const status = result.options.length ? 'qualified' : missing.length || !self ? 'unknown' : 'below';
  return { ...result, status, temporary: plan.allNew, missing };
}

export function pricesChanged(db, state) {
  if (!state.prices || state.frozen || state.superseded) return false;
  const tracked = trackedPrices(db, state.asOf, state.reads);
  return [state.prices.target, ...state.prices.peers].some((row) => {
    const entry = row && tracked.get(row.asin);
    if (!entry) return false;
    if (row.status === 'pending') return entry.id !== row.id || ['completed', 'failed'].includes(entry.status);
    return row.ref?.id !== entry.id || entry.status !== (row.ref?.status ?? 'completed');
  });
}
