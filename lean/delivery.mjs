import { digest } from './receipts.mjs';
import { compareCards } from './score.mjs';
import { meetsFloor } from './sourcing.mjs';
import { evidenceStamp, verified } from './review.mjs';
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

export function collect(batch, states, ledger, root, at = Date.now(), brief = false, previous) {
  const cards = [],
    pending = [];
  let stops;
  for (const member of Object.values(batch.members)) {
    const card = states.get(member.id);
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
  return { cards: ranked(batch, cards), pending, states };
}

const observation = (batch, minutes = 120) => batch.started + minutes * 60_000;
const identity = (c) => digest([c.id, c.revision, c.review?.hash, c.review?.approved]);

// Save counts before replacement. A later withdrawal must not erase what
// was valid at a past cutoff. Early closure is explicitly dated.
function checkpoints(batch, at, frozen) {
  const counts = { ...batch.checkpoints };
  for (const minutes of [30, 60, 120]) {
    const point = observation(batch, minutes);
    if (frozen && at <= point) counts[minutes] = { ...frozen, ...(at < point && { frozenAt: at }) };
    else if (point <= at && !counts[minutes]) {
      const valid = Object.values(batch.publication ?? {}).filter(
        row => row.reviewed <= point && (row.until == null || row.until >= point)
      );
      const visible = valid.filter(row => row.visible != null && row.visible <= point).length;
      counts[minutes] = { reviewed: valid.length, visible, registered: 0 };
    }
  }
  return counts;
}

export function publish(batch, cards, at, visible = false) {
  batch.checkpoints = checkpoints(batch, at - 1); // Changes at the cutoff itself still count.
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
}

export function milestones(batch, cards, at) {
  const rows = cards ? cards.map((c) => batch.publication?.[identity(c)]) : Object.values(batch.publication ?? {});
  const times = (field) => rows.map((r) => r?.[field]).filter(Number.isFinite).sort((a, b) => a - b);
  const reviewed = times('reviewed'), visible = times('visible');
  const observationAt = observation(batch);
  const counts = batch.aborted ? checkpoints(batch, batch.aborted.at, { reviewed: 0, visible: 0, registered: 0 })
    : checkpoints(batch, at);
  return {
    reviewed, visible,
    firstReviewed: reviewed[0] ?? null,
    fifthReviewed: reviewed[4] ?? null,
    firstVisible: visible[0] ?? null,
    fifthVisible: visible[4] ?? null,
    ...(!cards && { checkpoints: counts }),
    observationAt,
    validAt120: at < observationAt ? null : at === observationAt && cards ? cards.length :
      batch.at120 ?? counts[120]?.reviewed ?? null,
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
      ...(m.reenter && { standby: true }),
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
  const counts = checkpoints(batch, at, { reviewed: count, visible: projected.timing.visible.length, registered: formal });
  return {
    ...projected,
    registered: true,
    checkedAt: at,
    closeReason: projected.closeReason ?? (count >= batch.target ? '已达目标' :
      at >= batch.deadline ? '授权到期' : batch.exhausted),
    timing: { ...projected.timing, checkpoints: counts, validAt120: batch.at120 ?? counts[120].reviewed },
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
    formalAt120: counts[120].registered,
    formalAfter120: formal - counts[120].registered,
  };
}

// A later owner message is a separate answer, never a card revision or
// a rule. The same source cannot silently replace a different response.
export function recordFeedback(db, batch, input) {
  const row = db.prepare("SELECT state->'$.final' report FROM rehearsals WHERE id=?").get(batch);
  const final = row?.report && JSON.parse(row.report);
  const { report, source, id, revision, choice, correction, effort, reason } = input;
  const card = final?.cards.find((c) => c.id === id && c.revision === revision);
  const kind = effort ? 'effort' : choice ? 'choice' : 'correction';
  if (!final?.registered || final.mode !== 'selection' || final.batch !== batch || final.hash !== report ||
      !text(source) || [choice, correction, effort].filter((v) => v != null).length !== 1 ||
      (reason != null && !text(reason)) ||
      (effort ? id != null || revision != null ||
        ![effort.totalMs, effort.interventions].every((n) => Number.isSafeInteger(n) && n >= 0)
        : !card || !(text(correction) || ['值得深究', '暂时保留', '这次不考虑'].includes(choice))))
    throw Error('须有主人原话出处及匹配的正式登记，判断、事实纠错和全批人工投入分开记录');
  const value = { report, source, id, revision, choice, correction, reason,
    effort: effort && { totalMs: effort.totalMs, interventions: effort.interventions } };
  const key = 'feedback/' + batch + '/' + digest([source, id, kind]);
  const hash = digest(value);
  const saved = db.prepare('INSERT INTO answers VALUES (?,?,?,?) ON CONFLICT(question) DO NOTHING')
    .run(key, hash, JSON.stringify(value), new Date().toISOString());
  if (!saved.changes && db.prepare('SELECT decision_hash FROM answers WHERE question=?').get(key).decision_hash !== hash)
    throw Error('同一出处内容冲突，请保留原记录并核实新出处');
  return { batch, id, kind, saved: !!saved.changes };
}
