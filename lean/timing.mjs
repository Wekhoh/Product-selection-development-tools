import { readResults } from './receipts.mjs';
import { MICROS_PER_CENT } from '../src/openai/pricing.mjs';
import { evidenceRecords } from './review.mjs';
import { milestones } from './delivery.mjs';
import { BUSINESS_THRESHOLDS } from '../src/business-thresholds.mjs';

// Spans are observations, not workflow decisions. A finished call can arrive
// after another card advanced. Append locally without changing either question.
export function timer(db, id) {
  return async (kind, operation) => {
    const start = Date.now();
    try {
      return await operation();
    } finally {
      const span = JSON.stringify({ kind, start, end: Date.now() });
      try {
        db.prepare(`UPDATE rehearsals SET state=json_insert(json_insert(state,'$.spans',json_array()),
          '$.spans[#]',json(?)) WHERE id=? AND json_extract(state,'$.final') IS NULL`).run(span, id);
      } catch {
        // Never turn a successful external response into an uncertain charge.
        process.emitWarning('本次操作耗时未记录，保留原调用结果');
      }
    }
  };
}

function union(spans) {
  let ms = 0, last = -Infinity;
  for (const { start, end } of spans.toSorted((a, b) => a.start - b.start)) {
    ms += Math.max(0, end - Math.max(last, start));
    last = Math.max(last, end);
  }
  return ms;
}

// The batch pause is global, even when the event carries a product ID.
// Keep reading closed runs with their original recovery names.
const recovered = new Set(['recoverRead', 'recoverDiscovery', 'recoverTrend', 'correctUnsentCatalog', 'recover1688']);

// A wait, investigation or browser lease describes a window. None proves
// continuous human effort or replaces observed call/page operation durations.
export function timingStats(batch, until = Date.now()) {
  const observedAt = batch.final?.checkedAt ?? until;
  const end = batch.aborted?.at ?? observedAt;
  const elapsedMs = end - batch.started;
  if (!Number.isSafeInteger(elapsedMs) || elapsedMs < 0) throw Error('计时窗口无效');
  let unknown = 0;
  const calls = [], windows = [], open = new Map();
  function add(bucket, kind, start, stop) {
    if (![start, stop].every(Number.isSafeInteger) || stop < start) {
      unknown++;
      return;
    }
    if (start <= end && stop >= batch.started)
      bucket.push({ kind, start: Math.max(start, batch.started), end: Math.min(stop, end) });
  }
  for (const { kind, start, end } of batch.spans ?? []) add(calls, kind, start, end);
  for (const { asin, op, at, step, correct, done, queued, admitted, reopened, selected, comparisonOnly } of batch.events) {
    if (at > end) continue;
    const begin = (kind, key = asin) => {
      if (!open.has(kind + key)) open.set(kind + key, { kind, start: at });
    };
    const endWindow = (kind, subject = asin) => {
      const key = kind + subject;
      if (open.has(key)) add(windows, kind, open.get(key).start, at);
      open.delete(key);
    };
    const finish = (...kinds) => kinds.forEach(kind => endWindow(kind));
    if (op === 'pause') begin('pause', '');
    if (recovered.has(op) || op === 'closeStopped') endWindow('pause', '');
    if (op === 'take') begin('lease');
    if (op === 'release' || op === 'answer' || op === 'wait') finish('lease');
    // New comparisons also cover implicit identification. A change alone
    // restores eligibility only. Older resume events started work at once.
    for (const subject of [...(reopened ? selected : []), ...(admitted ?? [])]) {
      endWindow('wait', subject);
      begin('investigation', subject);
      if (admitted?.includes(subject) || reopened?.[subject]) begin('rework', subject);
    }
    if (comparisonOnly) continue;
    if (op === 'identify' || op === 'resume') {
      finish('wait');
      begin('investigation');
    }
    if (queued) {
      finish('review');
      begin('wait');
    } else if (correct) {
      finish('review');
      begin('investigation');
      begin('rework');
    }
    if (step === 'blind') {
      finish('investigation', 'rework');
      begin('review');
    }
    if (step === 'disputed') finish('review');
    if (op === 'wait' || op === 'withdraw' || op === 'finish' || done || step === 'preview' || step === 'closed')
      finish('investigation', 'rework', 'review');
    if (op === 'wait' || op === 'withdraw') begin('wait');
    if (op === 'restore' || op === 'finish' || done) finish('wait');
  }
  const summarize = (rows) =>
    Object.fromEntries(Object.entries(Object.groupBy(rows, (r) => r.kind)).map(([kind, group]) =>
      [kind, { count: group.length, unionMs: union(group), cumulativeMs: group.reduce((n, r) => n + r.end - r.start, 0) }]
    ));
  const measuredMs = union(calls);
  const coveredMs = union(calls.concat(windows.filter((w) => w.kind === 'lease')));
  return {
    elapsedMs,
    operations: summarize(calls),
    windows: summarize(windows),
    measuredMs,
    overlappingMs: calls.reduce((n, r) => n + r.end - r.start, 0) - measuredMs,
    coveredWithLeasesMs: coveredMs,
    unattributedMs: elapsedMs - coveredMs,
    open: [...open.values()],
    unknown,
    ...(batch.final?.timing ?? (batch.publication || batch.aborted ? milestones(batch, null, observedAt) :
      { firstVisible: batch.firstVisible ?? batch.final?.firstVisible ?? null })),
    registeredAt: batch.final?.checkedAt ?? null,
  };
}

// A successful transport and a cache hit both return "reuse". Only the
// exact reservation IDs made here own spend. A receipt can support several
// cases. Count each consumer once, even after a reprice or a correction.
export function spending(batch, ledger, reads, cards = []) {
  if (!batch.dispatches) return null;
  const bookings = new Map(batch.dispatches.map((row) => [row.attempt, row]));
  const meter = (unit) => ({ unit, attempts: 0, completed: 0, failed: 0, held: 0, not_sent: 0,
    known: 0, discovery: 0, reused: 0 });
  const result = { sellersprite: meter('points'), sif: meter('units'), sp_api: meter('free'),
    luna: meter('USD micros'), balances: 0, sent: 0 };
  const owned = new Set();
  const api = readResults(ledger, [...bookings.keys()].filter(key => bookings.get(key).provider !== 'luna'), true);
  const model = batch.dispatches.some(d => d.provider === 'luna') && ledger.prepare(`SELECT attempt_id id,
    CASE status WHEN 'completed' THEN 'completed' WHEN 'failed_known' THEN 'failed'
      WHEN 'not_submitted' THEN 'not_sent' ELSE 'held' END status,
    coalesce(usage_cost_micros,nullif(posted_billed_cents,0) * ?,
      CASE WHEN confirmed_zero_charge OR status='not_submitted' THEN 0 END) units,
    http_status IS NOT NULL OR provider_response_id IS NOT NULL OR original_body_sha256 IS NOT NULL received,
    CASE WHEN json_valid(usage_json) THEN usage_json->>'$.output_tokens_details.reasoning_tokens' END reasoning
    FROM openai_request_ledger WHERE attempt_id=?`);
  for (const [attempt, { provider, step }] of bookings) {
    const current = result[provider];
    const row = provider === 'luna' ? model.get(MICROS_PER_CENT, attempt) :
      api.get(attempt)?.provider === provider ? api.get(attempt) : null;
    if (row) owned.add(row.id);
    const { status: recorded, units, reasoning, received } = row ?? {};
    if (Number.isSafeInteger(reasoning)) {
      current.reasoningTokens = (current.reasoningTokens ?? 0) + reasoning;
      current.meteredResponses = (current.meteredResponses ?? 0) + 1;
    }
    const valid = Number.isSafeInteger(units) && units >= 0;
    const status = valid && recorded !== 'requested' ? recorded : 'held';
    // A reply or bound debit proves a send even while its total cost is disputed.
    // A reservation or zero-cost settlement alone leaves the send unknown.
    if (status !== 'not_sent' && result.sent != null)
      result.sent = received || recorded === 'completed' || (valid && units > 0) ? result.sent + 1 : null;
    if (step === 'balance') {
      result.balances++;
      if (status !== 'held' && units === 0) continue;
    }
    current.attempts++;
    current[status]++;
    if (status !== 'held') {
      current.known += units;
      if (step === 'discovery' || step === 'lean-use') current.discovery += units;
    }
  }
  const seen = new Set();
  const use = (id, provider, consumer) => {
    if (id == null || !Object.hasOwn(result, provider) || seen.has(id + '/' + consumer)) return;
    seen.add(id + '/' + consumer);
    if (!owned.delete(id)) result[provider].reused++;
  };
  for (const { ref, request, reusedBy } of batch.attempts) {
    if (!ref?.hash || request.provider === 'assistant') continue;
    for (const route of [request.route, ...(reusedBy ?? [])]) use(ref.id, request.provider, route);
  }
  for (const r of reads) if (r.status === 'completed') use(r.id, r.provider, r.asin);
  for (const card of cards) if (card.facts) for (const ref of evidenceRecords(card))
    if (ref.status !== 'failed') use(ref.id, ref.provider, card.asin);
  for (const e of batch.events) if (e.decision) use(e.decision, 'luna', e.asin ?? e.op);
  return result;
}

// Only an acknowledged slate can establish a natural revisit. Matching
// by child deliberately misses relistings rather than guessing equivalence.
function earlierPasses(db, batch, delivered) {
  if (!delivered.size) return [];
  const hits = new Map();
  for (const { id, event } of db.prepare(`SELECT r.id, e.value event
    FROM rehearsals r, json_each(r.state,'$.events') e
    WHERE r.rowid <= (SELECT rowid FROM rehearsals WHERE id=?) AND r.state->>'$.mode'=?
      AND e.value->>'$.op'='compare' AND e.value->>'$.display' IS NOT NULL
    ORDER BY r.rowid, e.key`).iterate(batch.id, batch.mode)) {
    const { shown, selected, at } = JSON.parse(event);
    for (const asin of shown) {
      if (!delivered.has(asin) || hits.has(asin)) continue;
      hits.set(asin, selected.includes(asin) ? null : { asin, batch: id, at });
    }
  }
  return [...hits.values()].filter(Boolean);
}

export function outcomes(db, batch, elapsedMs, costs = batch.final?.spending ?? batch.aborted?.spending) {
  const final = batch.final;
  const formal = final?.mode === 'selection' && final.registered;
  const cards = formal ? final.cards : [];
  const delivered = new Set(cards.map((c) => c.asin));
  const notes = db.prepare('SELECT answer FROM answers WHERE question GLOB ? ORDER BY rowid')
    .all('feedback/' + batch.id + '/*').map(({ answer }) => JSON.parse(answer))
    .filter((note) => formal && note.report === final.hash);
  const choices = new Map(notes.filter((n) => n.choice).map((n) => [n.id, n.choice]));
  const pursue = choices.size ? [...choices.values()].filter((v) => v === '值得深究').length : null;
  const corrections = notes.filter((n) => n.correction);
  const feedback = { choices: Object.fromEntries(choices), unlabelled: cards.length - choices.size,
    coverage: cards.length ? choices.size / cards.length : null,
    corrections, effort: notes.findLast((n) => n.effort)?.effort ?? null };
  const resolvedOutcome = (done) => done && !done.startsWith('pending_');
  const shown = new Set(), started = new Map(), ended = new Map(), routes = new Map(), ages = new Map(), pool = new Map();
  const add = (groups, key, asin) => {
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key).add(asin);
  };
  let unconfirmed = 0, rework = 0, resumptions = 0;
  for (const e of batch.events) {
    for (const child of Object.keys(e.reopened ?? {})) {
      rework++;
      ended.delete(child);
    }
    if (e.correct || (e.op === 'reconsider' && !e.comparisonOnly && ended.has(e.asin))) {
      rework++;
      ended.delete(e.asin);
    }
    if (recovered.has(e.op) || e.op === 'restore' || (!e.comparisonOnly && ['resume', 'reconsider'].includes(e.op)))
      resumptions++;
    if (e.reopened) resumptions += e.selected.filter(child => started.has(child)).length;
    if (e.op === 'compare') {
      if (!e.display) { unconfirmed++; continue; }
      for (const [i, asin] of e.shown.entries()) {
        if (!shown.has(asin)) {
          const [age, fresh] = e.cohort?.[i] ?? [];
          add(ages, age == null || age < 0 ? 'unknown' :
            age <= BUSINESS_THRESHOLDS.newcomer_max_age_days ? 'newcomer' : 'mature', asin);
          add(pool, fresh == null ? 'unknown' : fresh ? 'fresh' : 'reserve', asin);
          shown.add(asin);
        }
        if (e.selected.includes(asin) && !started.has(asin)) started.set(asin, e.at);
        for (const [route, , independent] of e.origins[i]) if (!independent) add(routes, route, asin);
      }
    }
    if (e.step === 'closed' && resolvedOutcome(e.done)) ended.set(e.asin, e.at);
  }
  for (const card of cards) ended.set(card.asin, card.review.reviewedAt);
  const resolved = new Set(), investigations = [];
  for (const [asin, at] of ended) {
    const member = batch.members[asin];
    if (!started.has(asin) || !Number.isFinite(at) || at < started.get(asin) ||
        !(delivered.has(asin) || resolvedOutcome(member?.done))) continue;
    resolved.add(member.key);
    investigations.push({ asin, elapsedMs: at - started.get(asin), result: delivered.has(asin) ? 'verified' : member.done });
  }
  const coverage = groups => Object.fromEntries([...groups].map(([key, items]) => [key, {
    shown: items.size, selected: items.intersection(started).size, registered: items.intersection(delivered).size,
  }]));
  const registered = formal ? cards.length : 0;
  const timing = final?.timing ?? (batch.publication && milestones(batch));
  const fromStart = (rows) => rows?.map((at) => at - batch.started) ?? null;
  // A factual dispute needs resolution outside this feedback channel.
  // Do not silently rescore an earlier release or convert silence into approval.
  const qualified = formal && costs && !corrections.length ? registered : null;
  const rate = (n) => n == null || !elapsedMs ? null : n * 3_600_000 / elapsedMs;
  const per = (n) => !costs || !n ? null : Object.fromEntries(['sellersprite', 'sif', 'luna'].map((name) =>
    [name, costs[name].held ? null : costs[name].known / n]));
  return {
    mode: batch.mode, onlyNew: batch.rules ? batch.rules.onlyNew === true : null,
    coverage: { unit: 'child', shown: shown.size, selected: started.size, unconfirmed,
      byRoute: coverage(routes), byAge: coverage(ages), byPool: coverage(pool),
      previouslyPassed: earlierPasses(db, batch, delivered) },
    milestonesMs: { reviewed: fromStart(timing?.reviewed), visible: fromStart(timing?.visible),
      registered: formal ? final.checkedAt - batch.started : null },
    investigations, resolved: resolved.size, rework, resumptions, feedback, registered, qualified, pursue, pursuitUnit: 'card',
    perHour: { qualified: rate(qualified), resolved: unconfirmed ? null : rate(resolved.size),
      pursue: rate(pursue) },
    spending: costs ?? null, perRegistered: per(registered), perQualified: per(qualified), perPursue: per(pursue),
  };
}
