import { BUSINESS_THRESHOLDS as limits } from '../src/business-thresholds.mjs';
import { calendarDaysBetweenIso as days, evidenceDay, sellerSnapshotAge, validIsoDate } from '../src/utils/dates.mjs';
import { digest, optionalReceipt, readStatus } from './receipts.mjs';
import { isRepresentative } from './domestic-us.mjs';
import { coverageIssue } from '../src/adapters/mcp-envelope.mjs';

const positive = (value) => Number.isFinite(value) && value > 0;
const usd = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
const iso = (time) => new Date(time).toISOString().slice(0, 10);
const dayMs = 86400000;
const isTruncated = (body) => coverageIssue(body) === 'truncated';
export const listingAge = (row, asOf) => days(evidenceDay(row?.availableDate), asOf);
export const matureForPricing = (row, asOf) => listingAge(row, asOf) > limits.newcomer_max_age_days;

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

// Move all missing days below, then above, the observed prices. If a
// middle rank itself could be missing there is no finite two-sided bound.
function medianBounds(daily, windowDays) {
  const missing = windowDays - daily.length;
  const left = Math.floor((windowDays - 1) / 2);
  const right = Math.floor(windowDays / 2);
  if (left < missing) return null;
  const prices = daily.map((row) => row.net).sort((a, b) => a - b);
  return [missing, 0].map((shift) => median(prices.slice(left - shift, right + 1 - shift)));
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
  if (body?.asin !== listing.asin || (body.dataAsin && body.dataAsin !== listing.asin))
    throw Error('价格记录与子体不符');
  // Keep the child's receipt and draw position, but use none of the disputed series.
  if (body.parentAsin && listing.parent && body.parentAsin !== listing.parent)
    return { parentConflict: true, selected: null, snapshots: [] };
  const age = listingAge(listing, asOf);
  if (age == null || age < 0 || age <= limits.newcomer_max_age_days !== temporary) return null;
  const { ts, series } = body;
  if (!Array.isArray(ts) || !ts.length || !series) return null;
  const aligned = Object.fromEntries(
    Object.entries(series).filter(([, v]) => Array.isArray(v) && v.length === ts.length)
  );
  const events = new Map();
  for (const [index, time] of ts.entries()) {
    if (!Number.isSafeInteger(time) || time < 1e9 || time > 1e13) throw Error('历史日期单位不明');
    const ms = time >= 1e12 ? time : time * 1000;
    const day = iso(ms);
    if (day <= asOf && (!events.has(day) || events.get(day).ms < ms)) events.set(day, { index, ms });
  }
  const windowDays = Math.min(age + 1, limits.pricing_history_days);
  const start = iso(Date.parse(asOf) - (windowDays - 1) * dayMs);
  const recentStart = iso(Date.parse(asOf) - (limits.pricing_recent_days - 1) * dayMs);
  const dates = [...events.keys()].sort();
  const last = dates.at(-1);
  if (!last) return null;
  const opening = events.get(dates.findLast((day) => day <= start));
  const end = Date.parse(last);
  const truncated = isTruncated(body);
  const snapshots = [];
  for (const key of ['buybox', 'price']) {
    if (!aligned[key]) continue;
    let daily = [];
    let point;
    for (let time = Date.parse(start); time <= end; time += dayMs) {
      const day = iso(time);
      const event = day === start ? opening : events.get(day);
      if (event) point = effective(aligned, event.index, key);
      if (point) daily.push({ day, ...point });
    }
    // A contemporaneous quote may confirm the tail, never fill an absent history.
    if (last < asOf && daily.at(-1)?.day === last && daily.at(-1).gross === listing.price && dates[0] <= start)
      daily.push({ day: asOf, gross: listing.price, net: listing.price, coupon: null, heavy: false });
    // The endpoints permit carrying a quote between events. An explicit
    // missing price inside that span still interrupts the quote.
    const spans = daily.length > 1 && daily[0].day === start && daily.at(-1).day === asOf;
    if (!spans) daily = daily.filter((row) => events.has(row.day));
    const missingDays = windowDays - daily.length;
    const boundsUsd = !truncated && missingDays ? medianBounds(daily, windowDays) : null;
    const recovered = boundsUsd != null && boundsUsd[0] === boundsUsd[1];
    const reliable = !truncated && ((spans && !missingDays) || recovered);
    const recent = daily.filter((row) => row.day >= recentStart);
    const pricingDays = reliable ? center(daily, (row) => row.net) : [];
    snapshots.push({
      key,
      reliable,
      recovered,
      boundsUsd,
      windowDays,
      missingDays,
      from: daily[0]?.day,
      through: daily.at(-1)?.day,
      count: daily.length,
      medianUsd: median(pricingDays.map((row) => row.net)),
      pricingDays,
      recentUsd: median(recent.map((row) => row.net)),
      recentDays: recent.length,
      couponHistory: daily.some((row) => row.coupon) ? 'observed' :
        !missingDays && daily.every((row) => row.coupon === false) ? 'absent' : 'unknown',
      heavy: daily.some((row) => row.heavy),
    });
  }
  const selected = snapshots.find((row) => row.reliable);
  return { temporary, truncated, selected: selected ?? null, snapshots };
}

function recentPurchase(age) {
  return age != null && age >= 0 && age < limits.monthly_sales_days_basis;
}

export function sifPurchase(db, id, asin, asOf) {
  const { ref, params, body, failed, observedAt } = optionalReceipt(db, id, 'ops_get_asin_sales_list', 'sif');
  const gap = (status) => ({ ref, status, demand: null });
  if (failed) return gap('failed');
  if (ref.day !== asOf || params.marketplace !== 'US' || params.dimension !== 'asin' ||
      params.window_type !== 'latelyday' || params.window_value !== String(limits.monthly_sales_days_basis) ||
      params.page_num !== 1 ||
      !Array.isArray(params.asins) || params.asins.length !== 1 || params.asins[0] !== asin ||
      (body.timePieceType && body.timePieceType !== 'latelyDay') ||
      (body.timePieceValue != null && String(body.timePieceValue) !== params.window_value) ||
      body.isParentAsin === true || (body.country && body.country !== 'US') ||
      (body.marketplace && body.marketplace !== 'US') || (body.dimension && body.dimension !== 'asin'))
    return gap('mismatch');
  if (body.dataStatus === 'NO_DATA') return gap('empty');
  const rows = body.asins;
  if (!Array.isArray(rows)) return gap(isTruncated(body) ? 'truncated' : 'missing');
  // A single-child query can return an entire family across several pages.
  // Other rows and later pages cannot substitute for this child's evidence.
  const matches = rows.filter((row) => row?.asin === asin);
  if (!matches.length && (isTruncated(body) || body.hasMore || body.total > rows.length ||
      Object.keys(body.list_notices ?? {}).length)) return gap('truncated');
  if (!rows.length) return gap('empty');
  if (matches.length !== 1 || matches[0].isParentAsin === true) return gap('mismatch');
  const row = matches[0];
  if (isTruncated(row)) return gap('truncated');
  const display = row.boughtInPastMonth;
  if (display == null) return gap('missing');
  const update = /\bData updated through\s+(\d{4}-\d{2}-\d{2})\b/i.exec(body.data_notice)?.[1];
  const day = evidenceDay(row.snapshotUpdateTime || update);
  if (!day) return gap('unclear');
  if ((observedAt && Date.parse(row.snapshotUpdateTime) > Date.parse(observedAt)) ||
      !recentPurchase(days(day, asOf))) return gap('mismatch');
  // Amazon's displayed tier is a lower bound. Never infer exact orders
  // from a parent series, calendar-month estimate or abbreviated text.
  if (typeof display !== 'string' || !/^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)\+$/.test(display.trim()))
    return gap('unclear');
  const units = Number(display.trim().slice(0, -1).replaceAll(',', ''));
  if (!Number.isSafeInteger(units)) return gap('unclear');
  const origin = { id, path: 'asins[' + rows.indexOf(row) + '].boughtInPastMonth' };
  return { ref, status: 'observed', demand: { source: 'sif', units, day, display, origin } };
}

export function purchaseEvidence(row, asOf) {
  const age = sellerSnapshotAge(row.amzUnitDate, row.observedAt, asOf);
  // Without a receipt time the UTC+8 source day could already be the next date.
  if (Number.isSafeInteger(row.amzUnit) && row.amzUnit >= 0 && recentPurchase(age) &&
      (row.observedAt || !validIsoDate(row.amzUnitDate) || recentPurchase(age + 1)))
    return { source: 'amzUnit', units: row.amzUnit, day: evidenceDay(row.amzUnitDate),
      ...(row.observedAt && { observedAt: row.observedAt }), origin: row.amzOrigin ?? row.origin };
  if (isRepresentative(row) && Number.isFinite(row.monthlySales) && row.monthlySales >= 0)
    return { source: 'representative_variant', units: row.monthlySales, day: asOf, origin: row.salesOrigin ?? row.origin };
  const sif = row.sifDemand;
  return sif?.source === 'sif' && recentPurchase(days(sif.day, asOf)) && Number.isSafeInteger(sif.units) && sif.units >= 0 ? sif : null;
}

const byId = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const byTier = (a, b) => Number(a.tier === 'different') - Number(b.tier === 'different');
const purchaseFloor = (row) => row.demand.source === 'representative_variant' ? 0 : row.demand.units;
const hasSlot = (used, asin) => used.has(asin) || used.size < limits.pricing_competitor_limit;

// Peer history is sampled independently of today's quoted prices. Keep the
// full observed range, including children without demand or price evidence.
function observedParent(parent, siblings) {
  const quotes = siblings.map((row) => ({
    asin: row.asin, usd: positive(row.price) ? row.price : null, origin: row.priceOrigin ?? row.origin,
  }));
  const prices = quotes.map((q) => q.usd).filter(positive);
  const lowUsd = prices.length ? Math.min(...prices) : null;
  const highUsd = prices.length ? Math.max(...prices) : null;
  const floor = limits.minimum_reference_price_usd;
  const band = lowUsd < floor && highUsd >= floor ? 'crossing'
    : prices.length < quotes.length ? 'missing' : highUsd < floor ? 'below' : 'passing';
  return { parent, lowUsd, highUsd, band, asins: quotes.map((q) => q.asin), quotes };
}

export function pricePlan(target, comparables, asOf, { checked = new Set(), locked } = {}) {
  const peers = comparables.filter((row) => row.tier !== 'excluded');
  const allNew = [target, ...peers].every((row) => {
    const age = listingAge(row, asOf);
    return age != null && age >= 0 && age <= limits.newcomer_max_age_days;
  });
  const eligible = (row) => allNew || matureForPricing(row, asOf);
  const children = new Map();
  for (const row of peers) {
    if (!row.asin || row.asin === target.asin || (target.parent && row.parent === target.parent)) continue;
    if (row.tier != null && !['direct', 'different'].includes(row.tier)) throw Error('未核实参照可比层级');
    children.set(row.asin, { ...row, tier: row.tier ?? 'direct' });
  }
  const observed = { count: 0, below: 0, passing: 0, crossing: 0, missing: 0, parents: [], ungrouped: [] };
  const candidates = [];
  const gaps = [];
  const rows = [...children.values()].sort((a, b) => byId(a.asin, b.asin));
  for (const [parent, siblings] of Map.groupBy(rows, (row) => row.parent)) {
    const sample = observedParent(parent, siblings);
    if (!target.parent || !parent) {
      observed.ungrouped.push(...sample.quotes);
      continue;
    }
    observed.parents.push(sample);
    observed.count++;
    observed[sample.band]++;
    // Extra pages still count for observed prices and the all-new test.
    // Once history is opened they cannot replace even an unpriced sibling.
    const qualified = siblings
      .filter((row) => !locked || locked.has(row.asin))
      .filter((row) => eligible(row) && row.fulfillment === 'FBA' && !row.clearance && !row.conflict)
      .map((row) => ({ ...row, demand: purchaseEvidence(row, asOf) }));
    const first = qualified
      .filter((row) => row.demand?.units >= limits.zombie_min_monthly_sales)
      .sort((a, b) => byTier(a, b) || purchaseFloor(b) - purchaseFloor(a) ||
        Number(b.bestSellingVariant === true) - Number(a.bestSellingVariant === true) || byId(a.asin, b.asin))[0];
    if (first) candidates.push({ row: first, key: digest([target.asin, parent]) });
    for (const row of qualified)
      if (!row.demand && row.asin !== parent && (!first || byTier(row, first) < 0)) gaps.push(row);
  }
  // A correction can remove a bad match, never refund its history slot.
  const used = new Set(checked);
  const selected = [];
  candidates.sort((a, b) => byTier(a.row, b.row) || byId(a.key, b.key));
  for (const { row } of candidates) {
    if (!hasSlot(used, row.asin)) continue;
    used.add(row.asin);
    selected.push(row);
    if (selected.length === limits.pricing_competitor_limit) break;
  }
  // At a full draw only the first direct peer can matter. It always
  // precedes the alternatives, regardless of the within-tier order.
  const direct = selected.some((row) => row.tier === 'direct');
  const sifCandidates = checked.size ? [] : gaps
    .filter((row) => !selected.length || (!direct && row.tier === 'direct') ||
      (selected.length === 1 && row.parent !== selected[0].parent && byTier(row, selected[0]) <= 0))
    .map((row) => row.asin);
  const own = purchaseEvidence(target, asOf);
  const conversion = target.conversion;
  // The discovery rule allows a positive conversion share on the target.
  // It never supplies the ten-unit peer floor or a sibling's purchase count.
  const demand = own?.units > 0 ? own :
    conversion?.asin === target.asin && conversion.share > 0 && conversion.share <= 1 && conversion.ref?.day === asOf
      ? { source: 'purchase_share', ...conversion, day: asOf } : null;
  return { allNew, selected, observed, sifCandidates, demand,
    targetEligible: eligible(target) && !target.clearance && !target.conflict && !!demand };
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
  const historySummary = { count: usable.length, passing: passing.length, medianUsd: median(usable.map((row) => row.usd)) };
  return { target, peers, historySummary, options, note };
}

// A recorded request takes precedence over a stale answer, including while
// the provider has yet to return. The original request defines its child.
function trackedPrices(db, asOf, reads) {
  const ids = (reads ?? []).filter(r => r.tool === 'keepa_trend').map(r => r.id);
  if (!ids.length) return new Map();
  const rows = db.prepare(`SELECT i.key, r.normalized_params_json params, r.status
    FROM json_each(?) i LEFT JOIN api_request_ledger r ON r.rowid=i.value
    AND r.provider='sellersprite' AND r.marketplace='US' AND r.tool_name='keepa_trend'
    AND r.observation_cutoff_date=? ORDER BY i.key`).all(JSON.stringify(ids), asOf);
  return new Map(rows.map(({ key, params, status }) => {
    if (!params) throw Error('历史价登记与观察日不符');
    const { asin } = JSON.parse(params);
    if (!asin) throw Error('历史价请求缺子体');
    return [asin, { id: ids[key], status }];
  }));
}

export function historyOpened(db, ref) {
  return ref && (ref.status !== 'failed' || readStatus(db, ref.id, 'sellersprite') !== 'not_sent');
}

function checkedPeers(db, asin, tracked, peerRecords) {
  const checked = new Set(Object.keys(peerRecords ?? {}));
  for (const [child, entry] of tracked)
    if (child !== asin && historyOpened(db, entry)) checked.add(child);
  return checked;
}

export function peerHistoryAllowed(db, card, child) {
  const tracked = trackedPrices(db, card.asOf, card.reads);
  const checked = checkedPeers(db, card.asin, tracked, card.peerRecords);
  // The purchase exception (no history child) must precede the first look.
  return child == null ? !checked.size : hasSlot(checked, child);
}

export function priceFromOriginals(db, target, comparables, asOf, records = {}, reads,
  { draw, fixed, peerRecords, purchaseResolved } = {}) {
  const tracked = trackedPrices(db, asOf, reads);
  const checked = checkedPeers(db, target.asin, tracked, peerRecords);
  const locked = draw && (fixed || checked.size) ? new Set(draw) : null;
  const plan = pricePlan(target, comparables, asOf, { checked, locked });
  // A same-day receipt supplied directly is still a first look at that peer.
  const sifCandidates = purchaseResolved ? [] : plan.sifCandidates;
  if (sifCandidates.length && plan.selected.some(row => records[row.asin]))
    throw Error('先核会改变取样的购买档位，再复用竞品历史');
  const read = (row) => {
    const entry = tracked.get(row.asin);
    const id = entry?.id ?? records[row.asin] ?? peerRecords?.[row.asin];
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
  const self = plan.targetEligible ? { ...read(target), demand: plan.demand } : null;
  const peers = plan.selected.map((row) => ({
    ...read(row), parent: row.parent, tier: row.tier, origin: row.origin, demand: row.demand,
  }));
  const missing = [self, ...peers].filter((row) => row && row.usd == null).map((row) => row.asin);
  const result = scenarios(self, peers);
  const status = result.options.length ? 'qualified' : missing.length || !self ? 'unknown' : 'below';
  return { ...result, status, temporary: plan.allNew, observed: plan.observed, sifCandidates, missing };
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
