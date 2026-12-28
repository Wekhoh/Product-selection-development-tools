import { digest } from './receipts.mjs';
import { compareCards } from './score.mjs';
import { meetsFloor } from './sourcing.mjs';
import { evidenceStamp, verified } from './review.mjs';
import { get } from './progress.mjs';
import { historicalStops, stopped } from './pool.mjs';
import { nonemptyStr as text } from '../src/utils/objects.mjs';

// Preferences travel to the operator. Only hard conditions can remove a row.
// Missing values stay eligible until the corresponding evidence is due.
export function eligible(rules = {}, row, card) {
  const { minSales, minPrice, minMargin, conservative, only } = rules;
  if (only && (row.inScope === false || (card && card.scopeConfirmed !== true))) return false;
  if (minSales != null && !(row.monthlySalesScope === 'representative_variant' && row.monthlySales >= minSales))
    return false;
  if (!card) return minPrice == null || row.price >= minPrice;
  const meets = (s) => (minPrice == null || s.saleUsd >= minPrice) && (minMargin == null || s.margin >= minMargin);
  const applicable = card.scenarios?.filter((s) => s.applicable !== false);
  return !!applicable?.some((s) => meetsFloor(s) && meets(s)) && (!conservative || applicable.every(meets));
}

export function ranked(batch, states) {
  const seen = new Set(),
    cards = [];
  const previews = states.filter((card) => card.step === 'preview' && card.review?.passed &&
    card.scenarios?.some((s) => s.applicable !== false));
  for (const card of previews.toSorted(compareCards)) {
    const member = batch.members[card.asin];
    if (
      !member ||
      member.done || member.wait ||
      batch.list?.items[card.asin]?.exclusion ||
      batch.list?.items[card.asin]?.hold ||
      member.id !== card.id ||
      !text(member.key) ||
      seen.has(member.key) ||
      !eligible(batch.rules, member.row, card)
    )
      continue;
    seen.add(member.key);
    cards.push(card);
    if (cards.length === batch.target) break;
  }
  return cards;
}

export function collect(batch, db, ledger, root, at = Date.now(), brief = false, previous) {
  const cards = [],
    pending = [];
  let stops;
  for (const member of Object.values(batch.members)) {
    const card = member.id && get(db, member.id);
    if (!card || card.step !== 'preview' || member.wait) continue;
    try {
      const item = batch.list.items[card.asin];
      if (member.done || item?.hold || item?.exclusion)
        throw Error(item?.exclusion?.exclude ?? item?.hold ?? member.done);
      if (!eligible(batch.rules, member.row, card)) throw Error('未证实本批要求');
      stops ??= [...historicalStops(ledger), ...(batch.delivered ?? [])];
      if (stopped(stops, card.asin, member.key, member.match))
        throw Error('已命中交付、冻结或淘汰记录');
      const saved = batch.publication?.[identity(card)];
      const stamp = evidenceStamp(card, ledger, root);
      const unchanged = stamp && stamp === saved?.stamp && (saved.until == null || saved.until >= at);
      const images = unchanged && previous?.find((c) => c.id === card.id && c.evidenceStamp === stamp)?.images;
      const result = unchanged && (brief || images) ? card : verified(card, ledger, root, batch, at);
      if (images) result.images = images;
      Object.defineProperty(result, 'evidenceStamp', { value: stamp });
      cards.push(result);
    } catch (e) {
      pending.push({ id: card.id, reason: e.message });
    }
  }
  return { cards: ranked(batch, cards), pending };
}

const observation = (batch) => batch.started + 120 * 60_000;
const identity = (c) => digest([c.id, c.revision, c.review?.hash, c.review?.approved]);

// Keep the active versions and one observation point. A new approval can
// never borrow an earlier version's first display. Reads alone do not mark
// an entry as seen. A withdrawn revision no longer fills a slot.
function countAt120(batch, at) {
  const point = observation(batch);
  if (at < point) return null;
  return batch.at120 ?? Object.values(batch.publication ?? {}).filter(
    (row) => row.reviewed <= point && (row.until == null || row.until >= point)
  ).length;
}

export function publish(batch, cards, at, visible = false) {
  if (at > observation(batch)) batch.at120 ??= countAt120(batch, at);
  const next = {};
  for (const card of cards) {
    const key = identity(card);
    const expires = card.supply?.offers.filter((q) => q.valid && q.expiresAt).map((q) => Date.parse(q.expiresAt)) ?? [];
    const row = batch.publication?.[key] ??
      { reviewed: card.review?.reviewedAt ?? at, until: expires.length ? Math.min(...expires) : null };
    if (card.evidenceStamp) row.stamp = card.evidenceStamp;
    if (visible) row.visible ??= at;
    next[key] = row;
  }
  batch.publication = next;
  if (at === observation(batch)) batch.at120 = cards.length;
}

export function milestones(batch, cards, at) {
  const rows = cards ? cards.map((c) => batch.publication?.[identity(c)]) : Object.values(batch.publication ?? {});
  const times = (field) => rows.map((r) => r?.[field]).filter(Number.isFinite).sort((a, b) => a - b);
  const reviewed = times('reviewed'), visible = times('visible');
  return {
    firstReviewed: reviewed[0] ?? null,
    fifthReviewed: reviewed[4] ?? null,
    firstVisible: visible[0] ?? null,
    fifthVisible: visible[4] ?? null,
    observationAt: observation(batch),
    validAt120: at === observation(batch) && cards ? cards.length : countAt120(batch, at),
  };
}

export function report(batch, { cards, pending }, at = batch.started, failure) {
  const red = cards.filter((card) => card.risk === 'red').length;
  const selected = new Set(cards.map((c) => c.asin));
  const unfinished = Object.entries(batch.members)
    .filter(([asin]) => !selected.has(asin))
    .map(([asin, m]) => ({
      asin,
      id: m.id ?? null,
      outcome: m.done ?? (m.wait ? 'waiting' : 'unfinished'),
      reason: m.wait ?? m.lead?.reason ?? pending.find((p) => p.id === m.id)?.reason ?? null,
      ...(m.lead && { lead: m.lead }),
      resumeWhen: m.resumeWhen ?? null,
    }));
  return {
    mode: batch.mode ?? 'replay',
    batch: batch.id,
    asOf: batch.asOf,
    registered: false,
    ...(batch.aborted && { aborted: batch.aborted, formalDeliveries: 0 }),
    ...((batch.pause || failure) && { pause: batch.pause ?? failure.reason }),
    target: batch.target,
    shortfall: batch.target - cards.length,
    ordinary: cards.length - red,
    red,
    pending,
    cards,
    coverage: batch.first ?? {},
    stopped: batch.exhausted ?? null,
    closeReason: batch.closeReason ?? null,
    unexaminedAtClose: batch.unexaminedAtClose ?? null,
    timing: milestones(batch, cards, at),
    unfinished,
    started: batch.started,
    deadline: batch.deadline,
  };
}

// The caller holds the transaction. Registration compares the artifact to a
// fresh projection and freezes exactly the approved versions.
export function register(db, batch, projected, artifact, at) {
  if (batch.final) return batch.final;
  const expected = digest(projected);
  if (
    typeof artifact === 'string'
      ? artifact !== expected
      : artifact?.registered !== false || digest(artifact) !== expected
  )
    throw Error('报告与当前名单或证据不符');
  for (const card of projected.cards) {
    const update = db
      .prepare("UPDATE cases SET state=json_set(state,'$.frozen',json('true')) WHERE id=? AND revision=?")
      .run(card.id, card.revision);
    if (update.changes !== 1) throw Error('商品版本已变化');
  }
  const count = projected.cards.length;
  const formal = projected.mode === 'selection' ? count : 0;
  // The durable host samples the clock after checking the signed versions.
  // A slow read must not backdate registration to the start of the request.
  if (projected.mode === 'selection' && db.location()) at = Date.now();
  if (projected.cards.some((c) => c.supply?.offers.some((q) =>
    q.valid && q.expiresAt && Date.parse(q.expiresAt) < at))) throw Error('登记时采购证据已失效');
  const onTime = at <= batch.deadline;
  const withinObservation = at <= observation(batch);
  return {
    ...projected,
    registered: true,
    checkedAt: at,
    closeReason: projected.closeReason ?? (count >= batch.target ? '已达目标' :
      at >= batch.deadline ? '授权到期' : batch.exhausted),
    timing: { ...projected.timing, validAt120: withinObservation ? count : countAt120(batch, at) },
    firstVisible: projected.timing.firstVisible,
    elapsedMs: at - batch.started,
    firstVerified: formal ? at : null,
    fifthVerified: formal >= 5 ? at : null,
    hash: expected,
    withinDeadline: onTime ? count : 0,
    afterDeadline: onTime ? 0 : count,
    onTimeRed: onTime ? projected.red : 0,
    onTimeOrdinary: onTime ? projected.ordinary : 0,
    formalDeliveries: formal,
    formalAt120: withinObservation ? formal : 0,
    formalAfter120: withinObservation ? 0 : formal,
  };
}
