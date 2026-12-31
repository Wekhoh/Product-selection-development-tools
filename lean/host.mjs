// One step by the authorized host. No persistent worker or
// startup answers. Permission, local credential paths and the dedicated
// browser registration are supplied by the host, never by an action payload.
import { SelectionStore } from '../src/store.mjs';
import { hasCurrentSchema, BUDGET_SCHEMA, SELECTION_SCHEMA } from '../src/sqlite-connection.mjs';
import { sanitizeWorkflowEvidence, sanitizeDiagnosticText } from '../src/contracts.mjs';
import { ledgerFile, sharedLedger, digest } from './receipts.mjs';
import { activeFile, get, progress } from './progress.mjs';
import { openBatch, batchStatus, dispatchGrant, inspectPage, recoveryTab, authorize, matchesQuestion, summarize } from './batch.mjs';
import { confirmOffer, confirmHome } from './browser.mjs';
import { context } from './review.mjs';
import { planOffers, readDecision } from './luna.mjs';
import { connectReads, decideWithLuna, readBatch, readGroup, refreshBalances } from './reads.mjs';
import { recordFeedback } from './delivery.mjs';
import { timer } from './timing.mjs';

export async function selectionStep(grant, action) {
  const result = await runStep(grant, action);
  if (!result?.report) return result;
  if (action.op === 'report') return { action: result.action, question: result.question,
    report: result.report, artifact: digest(result.report) };
  return summarize(result);
}

async function runStep(grant, action) {
  if (
    process.env.CI ||
    process.env.NODE_TEST_CONTEXT ||
    grant?.fixture ||
    grant?.mode !== 'authorized' || !grant.batch ||
    grant.check?.() !== true
  )
    throw Error('缺当前正式授权');
  const input = sanitizeWorkflowEvidence(action, 'selection');
  const reviewing = Object.hasOwn(grant, 'reviewCase');
  if (reviewing && (!grant.reviewCase || input.op !== 'answer' || grant.reviewCase !== input.answer?.id ||
      input.answer?.correct || input.answer?.capture || input.answer?.quotes || input.answer?.listing || input.answer?.terms || input.answer?.reuse))
    throw Error('独审授权仅限本款事实及同版对照');
  if (grant.closeStopped && !['status', 'report', 'closeStopped'].includes(input.op))
    throw Error('中止授权仅可核对并中止原批');
  if (grant.recoverTrend || grant.recoverDiscovery || grant.catalogCorrection)
    throw Error('旧恢复许可已停用');
  if (grant.recoverRead && !['status', 'report', 'recoverRead'].includes(input.op))
    throw Error('恢复授权仅可核对并接回原请求');
  const { batch: id, day: asOf, target, slots, deadline, rules } = grant;
  if (Object.hasOwn(grant, 'feedback') || input.op === 'feedback') {
    if (!grant.feedback || input.op !== 'feedback' || Object.keys(input).length !== 1)
      throw Error('仅限主人单独确认的原反馈');
    using db = progress(activeFile);
    return recordFeedback(db, id, sanitizeWorkflowEvidence(grant.feedback, 'feedback'));
  }
  if (grant.browser?.daily && (grant.browser.daily.batch !== id ||
      input.op === 'recover1688')) throw Error('日常 Chrome 只用于本次授权新批，不能恢复暂停。');
  // Fail before constructing either writable component if it would initialize
  // or migrate the owner's ledger.
  {
    using ledger = sharedLedger();
    if (!hasCurrentSchema(ledger, SELECTION_SCHEMA) || !hasCurrentSchema(ledger, BUDGET_SCHEMA))
      throw Error('现有共享账本版本不符，未迁库');
  }
  using resources = new globalThis.DisposableStack();
  const store = resources.adopt(new SelectionStore(ledgerFile()), (value) => value.close());
  using db = progress(activeFile);
  const measure = timer(db, id);
  grant = { ...grant, measure };
  const status = (answer) => batchStatus(db, store.db, id, answer, undefined, undefined, grant,
    input.op !== 'report' && !input.full);
  if (input.op === 'start') {
    openBatch(db, { id, asOf, target, slots, deadline, rules }, store.db, grant);
    return status();
  }
  // Ordinary local writes already validate the live question and shared stops
  // inside the batch transaction. Preflight only operations that need its plan.
  const sending = ['read', 'reads', 'balances', 'uses', 'offers', 'take'].includes(input.op);
  const checkout = input.op === 'answer' && (input.answer?.capture || input.answer?.quotes?.some(q => !q.capture));
  if (!reviewing && !sending && !checkout && !['status', 'report', 'inspect', 'recover1688', 'answers'].includes(input.op))
    return status(input);
  const plan = status();
  if (reviewing) {
    const task = plan.tasks?.find((t) => t.id === grant.reviewCase && t.asin === input.asin);
    if (!task || !['blind', 'contrast'].includes(task.step) || task.question !== input.answer.question)
      throw Error('已停派或独审问题已变化');
    status(input);
    return { id: task.id, step: get(db, task.id).step };
  }
  if (input.op === 'status' || input.op === 'report' || plan.action === 'registered') return plan;
  if (input.op === 'inspect') return sanitizeWorkflowEvidence(inspectPage(db, store.db, id, input), 'page');
  if (!matchesQuestion(plan, input)) throw Error('请按最新批次问题接续');
  if (input.op === 'recover1688') {
    const saved = JSON.parse(db.prepare('SELECT state FROM rehearsals WHERE id=?').get(id).state);
    authorize(db, store.db, saved, grant);
    const { tabId, targetId } = recoveryTab(saved, plan, grant, store.db);
    const binding = await measure('pageCheck', () => confirmHome({ ...grant.browser, tabId, targetId }, plan.question));
    return status({ op: input.op, question: plan.question, binding, reason: input.reason });
  }
  const stop = (reason) => {
    const latest = status();
    if (!['registered', 'paused'].includes(latest.action)) status({ op: 'pause', reason, question: latest.question });
  };
  const canSend = plan.remainingMs > 0 && !['settle', 'report', 'paused'].includes(plan.action);
  if (sending && !canSend) throw Error('本批已停止派发');
  if ((input.op === 'uses' || (input.op === 'read' && !input.asin)) && plan.supply?.discovery === false)
    throw Error('当前储备足够，尚未开放发现');
  // Keep both using scopes open through the last response and client close.
  if (input.op === 'reads') {
    const results = await readGroup(db, store, id, input, grant);
    return input.progress ? { ...status(), results } : results;
  }
  if (input.op === 'answers') {
    const { items, question } = input;
    if (!Array.isArray(items) || !items.length || items.some(i => !i?.asin) || new Set(items.map(i => i.asin)).size !== items.length)
      throw Error('仅可合交不同款的独立判断');
    let updated = plan;
    const results = items.map(({ asin, answer }) => {
      const task = updated.tasks?.find(t => t.asin === asin);
      if (!task || task.id !== answer?.id || task.question !== answer?.question || answer.capture ||
          (answer.quotes != null && (!Array.isArray(answer.quotes) || answer.quotes.some(q => !q?.capture))) ||
          updated.browser?.asin === asin ||
          !['spec', 'pricing', 'sourcing', 'research'].includes(task.step))
        return { asin, status: 'rejected', reason: '核对当前单款问题，取证与独审单交' };
      try {
        updated = status({ op: 'answer', question, asin, answer });
        return { asin, status: 'applied' };
      } catch (error) {
        if (error.code || error.name !== 'Error' || grant.check() !== true) throw error;
        updated = status();
        if (updated.action === 'paused') throw error;
        return { asin, status: 'rejected', reason: sanitizeDiagnosticText(error.message) };
      }
    });
    return { ...updated, results };
  }
  if (input.op === 'read' || input.op === 'balances') {
    const balances = input.op === 'balances';
    let client, connecting = false;
    const open = async (permission, provider) => {
      const providers = balances ? ['sellersprite', 'sif'] : [provider];
      connecting = true;
      client = await measure('connection', () => connectReads(store, providers, permission));
      connecting = false;
      return client;
    };
    try {
      if (balances) return await refreshBalances(store, open, dispatchGrant(db, store.db, grant));
      return await readBatch(db, store, open, id, input, grant);
    } catch (error) {
      if (balances || connecting) stop('连接或可用额度待核实');
      throw error;
    } finally {
      await client?.close();
    }
  }
  if (input.op === 'uses' || input.op === 'offers') {
    const permission = dispatchGrant(db, store.db, grant, input.asin, input.cardQuestion);
    const uses = input.op === 'uses';
    const task = plan.tasks.find((t) => t.asin === input.asin);
    const card = !uses && task?.id && get(db, task.id, store.db);
    if (!uses && (task?.question !== input.cardQuestion || !task.canTake))
      throw Error('未到本版货源查看步骤');
    const next = !uses && (input.offers || input.page) && planOffers(card, input, true).order;
    const request = next?.logicalRequestId ?? input.request;
    const prepared = next ? status({ ...input, op: 'prepareOffers' }) : plan;
    const order = prepared.decisions?.[request];
    if (
      !order ||
      (uses ? order.task !== 'lean-use' : order.task !== 'lean-offer' || order.input.spec_sha256 !== digest(card.spec))
    )
      throw Error('缺本轮新增归类或货源');
    if (next) {
      const current = prepared.tasks.find((t) => t.id === task.id);
      if (!current) throw Error('货源查看任务已变化');
      Object.assign(permission, dispatchGrant(db, store.db, grant, input.asin, current.question));
    }
    if (uses) {
      const { review } = inspectPage(db, store.db, id, { route: 2 });
      const needed = new Set(review.filter((r) => r.request === request && !r.advice).map((r) => r.key));
      if (!order.request.input[0].content.at(-1).data.entries.every((r) => needed.has(r.key)))
        throw Error('店铺资格已变化，不再派发此归类');
    }
    let rows;
    try {
      rows = readDecision(store.db, order);
      if (!rows) {
        const { OpenAiBudgetLedger } = await import('../src/openai/budget-ledger.mjs');
        const { OpenAiClient } = await import('../src/openai/client.mjs');
        const ledger = resources.adopt(new OpenAiBudgetLedger(store), (value) => value.close());
        const client = new OpenAiClient({ ledger, credentialFile: grant.credentialFile });
        rows = await measure('model', () => decideWithLuna(client, order, { ...permission, card }));
      }
    } catch (error) {
      stop('Luna 请求未完成，请核对原回执及占用');
      throw error;
    }
    const latest = status();
    if (latest.decisions?.[request] && !['paused', 'report', 'registered', 'settle'].includes(latest.action)) {
      const receive = { request, ref: rows[0].ref, question: latest.question };
      if (uses) return status({ ...receive, op: 'classify' });
      const current = latest.tasks.find((t) => t.id === task.id);
      if (current?.step === 'sourcing' && current.question === prepared.tasks.find((t) => t.id === task.id)?.question)
        status({ ...receive, op: 'receiveOffers', asin: input.asin, cardQuestion: current.question });
    }
    return uses ? latest : rows;
  }
  const taking = input.op === 'take';
  const onPage = checkout && (input.answer.capture || plan.browser?.asin === input.asin);
  if (taking || onPage) {
    if (!canSend || !context()) throw Error('不能继续取证');
    const task = plan.tasks.find(t => t.asin === input.asin);
    if (taking ? !task?.canTake || task.question !== input.cardQuestion :
        plan.browser?.asin !== input.asin || plan.browser?.actor !== context() ||
        task?.step !== 'sourcing' || task.question !== input.answer.question || input.answer.correct ||
        ['stop_prohibited', 'check_access', 'check_package'].includes(task.next))
      throw Error('未到采购步骤或窗口占用');
    dispatchGrant(db, store.db, grant, input.asin, taking ? input.cardQuestion : input.answer.question);
    const { tabId, targetId, offer } = taking ? input.binding : plan.browser;
    try {
      const binding = await measure('pageCheck', () =>
        confirmOffer({ ...grant.browser, tabId, targetId, offer }, input.question));
      return status({ ...input, binding });
    } catch (error) {
      if (error.code === 'LOGIN_EXPIRED_PAUSED') stop('1688 登录失效');
      if (error.code === 'CAPTCHA_PAUSED') stop('CAPTCHA_PAUSED · 1688 ' + tabId + ' · 请保留当前页，待本人核实');
      throw error;
    }
  }
  return status(input);
}
