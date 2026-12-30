import { readFileSync } from 'node:fs';
import { history, sharedLedger, ordinaryPage } from './receipts.mjs';
import { presentations } from './history.mjs';
import { outcomes, spending, timingStats } from './timing.mjs';
import { progress, begin, current, get, submit, localRoot, viewSelection, batchResearch } from './progress.mjs';
import { researchStatus } from './assessment.mjs';
import { unitStatus } from './fees/evidence.mjs';
import { comparisonTask } from './comparison.mjs';
import { reviewRead, context } from './review.mjs';
import { lookup, pending } from './locks.mjs';
import { historicalStops, registeredStops } from './pool.mjs';
import { openBatch, batchStatus, inspectPage, summarize, displayReport, reviewTask } from './batch.mjs';
import { requestUS } from './domestic-us.mjs';
import { planOffers, readDecision } from './luna.mjs';
import { sanitizeDiagnosticText, sanitizeWorkflowEvidence } from '../src/contracts.mjs';

async function run(command, arg) {
  if (command === 'check') {
    using db = progress(':memory:');
    return {
      mode: 'offline',
      cases: db.prepare('SELECT count(*) n FROM cases').get().n,
      start: requestUS({ asOf: new Date().toISOString().slice(0, 10) }).group,
    };
  }
  if (command === 'history') {
    using ledger = sharedLedger();
    return sanitizeWorkflowEvidence(presentations(ledger, arg == null ? null : Number(arg)), 'history');
  }
  const readSelection = process.argv.includes('--selection');
  if (arg === '--selection') arg = null;
  if (command === 'timing') {
    using db = viewSelection(readSelection);
    const row = db.prepare('SELECT state FROM rehearsals WHERE id=?').get(arg);
    if (!row) throw Error('缺有效批次编号');
    const batch = JSON.parse(row.state);
    const times = timingStats(batch);
    let costs;
    if (process.argv.includes('--full') && batch.dispatches && !batch.final && !batch.aborted) {
      using ledger = sharedLedger();
      const plan = batchStatus(db, ledger, arg);
      costs = spending(batch, ledger, plan.reads, plan.report.cards);
    }
    return { ...times, outcomes: outcomes(db, batch, times.elapsedMs, costs) };
  }
  if (readSelection && !['status', 'batch', 'inspect', 'report', 'packet', 'holds', 'serve-report'].includes(command))
    throw Error('正式结果只允许读取，不能从此处派发或登记');
  if (command === 'serve-report' || command === 'report') {
    if (!arg) throw Error('需指定固定的批次编号');
    let previous;
    const readReport = () => {
      if (previous?.registered) return previous;
      using reader = viewSelection(readSelection);
      previous = displayReport(reader, arg, previous);
      if ((previous.mode === 'selection') !== readSelection || previous.batch !== arg) throw Error('报告与批次不符');
      return previous;
    };
    const report = readReport();
    if (command === 'report') return report;
    const { startWorkbench } = await import('./workbench/server.mjs');
    const server = await startWorkbench({ readReport });
    return { url: 'http://127.0.0.1:' + server.address().port + '/', batch: arg, registered: report.registered };
  }
  using db = readSelection ? viewSelection() : progress();
  using ledger = sharedLedger();
  const input = () => sanitizeWorkflowEvidence(JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, '')), 'input');
  const status = (id, data) =>
    summarize(batchStatus(db, ledger, id, data, undefined, undefined, undefined, !process.argv.includes('--full')));
  if (command === 'rehearsal') return status(openBatch(db, input(), ledger).id);
  if (command === 'batch') return status(arg);
  if (command === 'inspect') return sanitizeWorkflowEvidence(inspectPage(db, ledger, arg, input()), 'page');
  if (command === 'decide') return status(arg, input());
  if (command === 'holds') return [...historicalStops(ledger), ...registeredStops(db)];
  if (command === 'offers') {
    const state = get(db, arg, ledger);
    if (state?.step !== 'sourcing') throw Error('未到采购步骤');
    const { ref, ...selection } = input();
    const { order: task } = planOffers(state, selection, true);
    return ref ? readDecision(ledger, task, ref) : task;
  }
  if (command === 'lookup') return lookup(ledger, input());
  if (command === 'status' && !arg)
    return {
      mode: readSelection ? 'selection' : 'replay',
      history: history(ledger),
      batches: db
        .prepare(
          "SELECT id, json_extract(state,'$.revision') revision, json_extract(state,'$.final.registered') registered FROM rehearsals ORDER BY rowid DESC"
        )
        .all(),
      cases: db.prepare('SELECT id,revision,json_extract(state,?) step FROM cases ORDER BY id').all('$.step'),
    };
  if (command === 'page') return ordinaryPage(ledger, Number(arg));
  if (command === 'packet') {
    const index = process.argv.indexOf('--image');
    return reviewTask(db, ledger, arg, {
      image: index < 0 ? null : Number(process.argv[index + 1]), contrast: process.argv.includes('--contrast'),
    });
  }
  if (command === 'status') {
    const state = get(db, arg, ledger);
    if (!state) throw Error('未知商品');
    if (['blind', 'contrast'].includes(state.step) && !state.authors?.includes(context()))
      return reviewTask(db, ledger, arg, { contrast: state.step === 'contrast' });
    const output = { ...current(state), catalog: unitStatus(ledger, state) };
    if ((state.step === 'pricing' || state.pendingComparison) && !state.frozen && !state.superseded) {
      if (process.argv.includes('--full'))
        return { ...output, roster: comparisonTask(ledger, state, true), pendingRequests: pending(ledger) };
      const { id, question, step, spec, asOf, access, missing, pricingQuestion, pendingComparison } = output;
      return { id, question, step, spec, asOf, access, missing, pricingQuestion, pendingComparison, catalog: output.catalog,
        comparison: comparisonTask(ledger, state), selected: state.prices?.peers.map((p) => p.asin),
        purchaseGaps: state.sifUnavailable ? [] : state.prices?.sifCandidates,
        priceGaps: state.prices?.missing, pendingRequests: pending(ledger) };
    }
    if (state.step === 'research' && !state.frozen && !state.superseded) {
      const plan = state.batch && batchStatus(db, ledger, state.batch, undefined, undefined, undefined, undefined, true);
      const evidence = process.argv.includes('--evidence') ? input() : {};
      output.research = researchStatus(ledger, { ...state, batchReads: batchResearch(state, plan || undefined) }, evidence);
    }
    return { ...output, pendingRequests: pending(ledger) };
  }
  if (command === 'replay' || command === 'answer') {
    const data = input();
    const state = command === 'replay' ? begin(db, ledger, data) : submit(db, ledger, data);
    if (state.step === 'contrast') return {
      id: state.id, question: current(state).question, ...reviewRead(state, ledger, localRoot),
    };
    return current(state);
  }
  throw Error(
    '请用 check、history、status、page、replay、answer、packet、offers、lookup、holds、rehearsal、batch、inspect、decide、timing、report 或 serve-report'
  );
}

try {
  console.log(JSON.stringify(await run(...process.argv.slice(2)), null, 2));
} catch (error) {
  console.error(error instanceof SyntaxError ? 'JSON 格式有误' : sanitizeDiagnosticText(error.message));
  process.exitCode = 1;
}
