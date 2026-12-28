import { milestones } from './delivery.mjs';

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
  for (const { asin, op, at, step, correct, done } of batch.events) {
    if (at > end) continue;
    const begin = (kind) => {
      if (!open.has(kind + asin)) open.set(kind + asin, { kind, start: at });
    };
    const finish = (...kinds) => {
      for (const kind of kinds) {
        const key = kind + asin;
        if (open.has(key)) add(windows, kind, open.get(key).start, at);
        open.delete(key);
      }
    };
    if (op === 'take') begin('lease');
    if (op === 'release' || op === 'answer') finish('lease');
    if (op === 'identify' || op === 'resume') {
      finish('wait');
      begin('investigation');
    }
    if (correct) {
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
    if (op === 'restore') finish('wait');
    if (op === 'finish' || done) finish('wait');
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
