import { realpathSync } from 'node:fs';
import { inspectMcpReceiptBilling, unwrapMcpEnvelope } from '../src/adapters/mcp-envelope.mjs';
import { spApiObservationSpec, validateProviderCall } from '../src/provider-guards.mjs';
import { executeIdempotentTask } from '../src/openai/idempotent-executor.mjs';
import { hasCurrentSchema, BUDGET_SCHEMA, SELECTION_SCHEMA } from '../src/sqlite-connection.mjs';
import { digest, ledgerFile, quotaBody, receipt, refreshIssue, pricingFields, ordinaryFields, ordinaryQuery,
  ordinaryPage, newcomerQuery, readStatus, spReadStatus } from './receipts.mjs';
import { lookup, pending } from './locks.mjs';
import { allowsRead, connectLocalMcp, readUnits, supportsRead } from './local-mcp.mjs';
import { readDecision } from './luna.mjs';
import { batchStatus as batch, dispatchGrant, inspectPage, matchesQuestion, spUnavailable } from './batch.mjs';
import { listingFields, refreshTarget } from './domestic-us.mjs';
import { accessReady, current, get, batchResearch, supplyLead } from './progress.mjs';
import { checkThirdTerm, purchaseGaps, unattachedPages } from './comparison.mjs';
import { matureForPricing, peerHistoryAllowed } from './prices.mjs';
import { checkResearchRead } from './assessment.mjs';
import { bindsSelection, wordKey } from './research-evidence.mjs';
import { isUnitCatalog, unitRequest, unitStatus } from './fees/evidence.mjs';
import { profitable } from './sourcing.mjs';

const batchStatus = (db, ledger, id, input, grant) => batch(db, ledger, id, input, undefined, undefined, grant, true);

// Only a future authorized host can supply an open shared store and the
// dispatch check. The replay CLI deliberately has neither a grant nor a sender.
function assertOpen(db, grant, sendingTool) {
  if (
    !grant ||
    grant.mode !== 'authorized' ||
    !(Date.now() < grant.deadline) ||
    typeof grant.check !== 'function' ||
    grant.check(sendingTool) !== true
  )
    throw Error('无有效派发许可或已停机');
  if (
    db.location() &&
    (grant.fixture ||
      process.env.CI ||
      process.env.NODE_TEST_CONTEXT ||
      realpathSync(db.location()) !== realpathSync(ledgerFile()))
  )
    throw Error('必须使用主仓共享账本');
  if (!db.location() && !grant.fixture) throw Error('开发样本不可用于正式派发');
}

function callTool(db, grant, client, provider, tool, params) {
  const send = () => client.callTool(tool, params, { provider, beforeSend: () => assertOpen(db, grant, tool) });
  return grant.measure ? grant.measure('api', send) : send();
}

export async function connectReads(store, providers, grant) {
  const check = () => assertOpen(store.db, grant);
  check();
  if (!store.db.location() || store.readOnly || !hasCurrentSchema(store.db, SELECTION_SCHEMA))
    throw Error('真实连接必须使用已核的原登记，禁止初始化或迁库');
  return connectLocalMcp(providers, undefined, { sellerSpriteIntervalMs: 2000, beforeSellerSend: check });
}

// Only these two native operations have a known free tariff. A successful
// same-day reading is already the anchor for later reservations. A missing
// or disputed response stays under its original identity.
export async function refreshBalances(store, client, grant) {
  assertOpen(store.db, grant);
  const summary = pending(store.db);
  if (summary.pauses.length) throw Error('共享账本已暂停');
  for (const [provider, tool, version, field, params] of [
    ['sellersprite', 'quota_remaining', 'v2', 'remainingUnits', {}],
    ['sif', 'query_quota', 'v1', 'remainingTotal', { returnFields: ['remainingTotal', 'costThisCall'] }],
  ]) {
    if (grant.balanceAfter !== undefined && provider !== 'sellersprite') break;
    const prior = lookup(store.db, { provider, tool, params, day: grant.day });
    if (grant.balanceAfter !== undefined) {
      if (prior.status !== 'reuse' || prior.id !== grant.balanceAfter?.anchor ||
          summary[provider].day !== grant.day || summary[provider].net == null)
        throw Error('不能复核已变化或缺失的余额起点');
    } else {
      if (prior.status === 'reuse' && summary[provider].day === grant.day && summary[provider].net != null) continue;
      if (prior.status !== 'absent') throw Error(provider + ' 额度查询已占用或不可用');
    }
    if (typeof client === 'function') client = await client(grant);
    if (!client.supports(provider, tool))
      throw Error(provider + ' 额度查询已占用或不可用');
    const spec = {
      provider,
      tool_name: tool,
      tool_version: version,
      params,
      marketplace: 'US',
      account_scope: 'selection',
      observation_cutoff_date: grant.day,
      estimated_ss_mcp_units: 0,
      estimated_sif_units: 0,
      balanceAfter: grant.balanceAfter,
      beforeReserve: () => assertOpen(store.db, grant),
    };
    client.validate(spec);
    const result = await store.executeGuardedRequest(spec, async ({ attempt_id }) => {
      grant.reserved?.(attempt_id, provider, 'balance');
      assertOpen(store.db, grant);
      const payload = await callTool(store.db, grant, client, provider, tool, params);
      const bill = inspectMcpReceiptBilling(payload);
      const body = tool === 'quota_remaining' ? quotaBody(payload) : unwrapMcpEnvelope(payload);
      const known =
        Number.isSafeInteger(body?.[field]) &&
        body[field] >= 0 &&
        !bill.is_error &&
        !bill.uncertain &&
        !bill.invalid_ss_mcp &&
        !bill.invalid_sif &&
        !bill.ss_mcp &&
        !bill.sif;
      return known ? { payload, ss_mcp_units: 0, sif_units: 0 } : { payload, isError: true };
    });
    if (!result.completed) throw Error(provider + ' 额度或扣费未明，保留原登记');
  }
  return pending(store.db);
}

function restrictionRead(request, card) {
  const { provider, params } = request;
  return provider === 'sp_api' && params?.endpoint === 'listingsRestrictions_getListingsRestrictions' &&
    params.parameters?.asin === card?.asin && params.parameters?.conditionType === 'new_new';
}

function targetCatalog({ provider, tool, params }, card) {
  return provider === 'sp_api' && params?.endpoint === 'catalogItems_getCatalogItem' &&
    isUnitCatalog(spApiObservationSpec({ provider, tool_name: tool, params }).params, card.asin);
}

function readIssue(request, card) {
  const { provider, tool, params } = request ?? {};
  if (!supportsRead(provider, tool)) return '只读方法与来源不符';
  const issue = validateProviderCall(provider, tool, params).issues[0];
  if (issue) return issue;
  if (tool === 'asin_list' && card?.step === 'pricing' && !ordinaryFields(params))
    return '核对普通页的产品词、销量降序和首页参数';
}

function requiredStage(request, card, ledger) {
  const { tool, provider, params } = request;
  if (!card && request.route >= 1 && request.route <= 5 && allowsRead(tool, 'discovery')) return 'discovery';
  if (card?.step === 'refresh' && digest(request) === digest(refreshTarget(card.asin))) return 'refresh';
  if (card && ['spec', 'pricing', 'sourcing'].includes(card.step) && restrictionRead(request, card)) {
    if (card.access?.status === 'prohibited') throw Error('商品已禁售，停止派发');
    return card.step;
  }
  // A group may put this GET immediately after restrictions in the same
  // provider lane. Check the actual result at dispatch, even for local reuse.
  if (card?.step === 'spec' && targetCatalog(request, card)) return 'spec';
  if (card && !accessReady(card)) throw Error('先核准美国站新品商品准入');
  if (provider === 'sp_api' && params?.endpoint === 'listingsRestrictions_getListingsRestrictions')
    throw Error('准入必须对应目标子体和新品');
  if (card && tool === 'keepa_trend' && params.asin !== card.asin &&
       (!card.prices?.peers.some((p) => p.asin === params.asin) || purchaseGaps(card).length ||
       !peerHistoryAllowed(ledger, card, params.asin) ||
       (card.reads?.some((r) => r.tool === 'ops_get_asin_sales_list') && !card.prices.sif)))
    throw Error('先锁定同版可比样本，不能另选子体查询历史');
  if (tool === 'ops_get_asin_sales_list') {
    const child = params.asins?.[0];
    if (provider !== 'sif' || card?.step !== 'pricing' ||
        !purchaseGaps(card).includes(child) || !request.gap?.reason?.trim() ||
        card.reads?.some((r) => r.tool === tool) || !peerHistoryAllowed(ledger, card) ||
        !Array.isArray(params.asins) || params.asins.length !== 1 ||
        params.country !== 'US' || params.dimension !== 'asin' || params.timePieceType !== 'latelyDay' ||
        params.timePieceValue !== '30' || params.pageNum !== 1 || params.pageSize !== 100 ||
        Object.keys(params).some((key) => !['asins','country','dimension','timePieceType','timePieceValue','pageNum','pageSize'].includes(key)))
      throw Error('仅在历史取样前，对缺少购买证据且会改变取样的子体补一次');
    return card.step;
  }
  if (card?.step === 'research' && profitable(card) && allowsRead(tool, 'research')) return 'research';
  if (['pricing', 'sourcing'].includes(card?.step) && allowsRead(tool, 'cost')) return card.step;
  if (tool === 'asin_list' && card?.step === 'pricing' && ordinaryQuery(params)) return 'pricing';
  throw Error('当前步骤不能发起该查询');
}

// Keep an ordinary first page and its optional newcomer supplement separate.
// Changing the requested projection or size cannot buy another page.
function priorPage(ledger, card, request, reads, db) {
  if (request.tool !== 'asin_list') return;
  const { params } = request;
  const supplement = card.step === 'research';
  if (supplement && !newcomerQuery(params, card.asOf)) throw Error('只能补同词新品页');
  const pages = card.pages.map((ref) => ordinaryPage(ledger, ref.id));
  const keyword = wordKey(params.keyword);
  const page = pages.find(p => wordKey(p.keyword) === keyword);
  if (supplement && (!page?.page?.hasMore || page.keyword !== params.keyword))
    throw Error('新品页必须对应未到末页的同词普通页');
  if (!supplement && page) return { status: 'reuse', id: page.ref.id };
  const relevant = reads.filter((item) => item.tool === 'asin_list' &&
    (supplement ? item.step === 'research' : ['pricing', 'sourcing'].includes(item.step)));
  const history = relevant.filter((item) => item.asin === card.asin);
  const matches = item => wordKey(item.keyword) === keyword;
  const other = relevant.find(item => item.asin !== card.asin && matches(item));
  const prior = history.find(matches) ?? (supplement && other);
  if (prior) {
    if (prior.status === 'completed') receipt(ledger, prior.id, prior.tool, prior.provider);
    return { status: prior.status === 'completed' ? 'reuse' : 'held', id: prior.id };
  }
  if (supplement) return;
  const existing = new Map(pages.map(p => [wordKey(p.keyword), p.ref.id]));
  for (const item of history) existing.set(wordKey(item.keyword), item.id);
  if (existing.size >= 3) throw Error('产品词用尽');
  if (existing.size === 2)
    checkThirdTerm(
      card,
      [...existing.values()].map((id) => ordinaryPage(ledger, id)),
      request.gap
    );
  if (other && other.status !== 'completed') return { status: 'held', id: other.id };
  // Include initial pages attached during identification as well as reads
  // issued later, even if their first consumer has already left the queue.
  const ids = new Set(other ? [other.id] : []);
  const pagesInBatch = db
    .prepare(`SELECT DISTINCT json_extract(p.value,'$.id') id
    FROM cases c,json_each(c.state,'$.pages') p WHERE json_extract(c.state,'$.batch')=?`)
    .all(card.batch);
  for (const row of pagesInBatch) ids.add(row.id);
  for (const id of ids) {
    const saved = ordinaryPage(ledger, id);
    if (saved.ref.day === card.asOf && wordKey(saved.keyword) === keyword) return { status: 'reuse', id };
  }
}

// A new kit inherits the receipt but must choose its own words and cohort.
function recorded(card, id) {
  return card.reads?.some((r) => r.id === id &&
    (!bindsSelection(r.tool) || r.version == null || r.version === card.version));
}

// Persist the shared ledger identity between reservation and the actual
// connector call. An interruption leaves enough information to fetch the
// original without resending or exposing the connector's private arguments.
function recordRead(db, card, request, id, question) {
  if (recorded(card, id)) return;
  const { provider, tool } = request;
  const entry = { id, question, version: card.version, step: card.step, provider, tool, at: Date.now() };
  if (card.step === 'refresh') {
    // Append once for the whole group. A proved pre-send cancellation
    // stays in the trace when the surviving children next request data.
    const append = db.prepare(`UPDATE rehearsals SET state=json_insert(
      json_insert(state,?,json_array()),?,json(?))
      WHERE id=? AND state->'$.final' IS NULL AND json_extract(state,?) IS NULL AND json_extract(state,?) IS ?`);
    db.exec('SAVEPOINT refresh');
    try {
      for (const t of card.targets) {
        const path = '$.members.' + t.asin;
        const saved = append.run(path + '.reads', path + '.reads[#]', JSON.stringify({ ...entry, question: t.cardQuestion }),
          card.batch, path + '.id', path + '.reads[#-1].id', t.prior ?? null);
        if (!saved.changes) throw Object.assign(Error('已有目标原件或选款问题已变，保留原登记'),
          { code: 'READ_STOPPED', not_dispatched: true });
      }
    } catch (error) {
      db.exec('ROLLBACK TO refresh');
      throw error;
    } finally {
      db.exec('RELEASE refresh');
    }
    card.reads = [entry];
    return;
  }
  if (tool === 'asin_list') Object.assign(entry, { keyword: request.params.keyword, gap: request.gap });
  if (tool === 'ops_get_asin_sales_list') Object.assign(entry, { child: request.params.asins[0], reason: request.gap.reason });
  if (card.step === 'research' && request.evidence) {
    const keys = ['keywords', 'mainKeyword', 'brandKeywords', 'trendGap', 'typePages', 'sameType', 'inherited', 'marketComplete'];
    entry.evidence = Object.fromEntries(keys.filter((key) => request.evidence[key] !== undefined)
      .map((key) => [key, request.evidence[key]]));
  }
  if (restrictionRead(request, card)) entry.restrictions = true;
  if (targetCatalog(request, card)) entry.catalog = true;
  const saved = db
    .prepare(`UPDATE cases SET state=json_insert(
    json_insert(state,'$.reads',json_array()),'$.reads[#]',json(?)) WHERE id=? AND revision=?`)
    .run(JSON.stringify(entry), card.id, card.revision);
  if (!saved.changes) throw Error('商品问题已变化，保留原登记');
}

function needsPackageCheck(ledger, tool, card) {
  return (tool === 'keepa_trend' || tool === 'category_demand_report') && unitStatus(ledger, card)?.weightConflict;
}

function pricePrerequisite(ledger, { tool, params }, card) {
  const target = tool === 'keepa_trend' && params.asin === card.asin;
  const returns = tool === 'category_demand_report';
  if (needsPackageCheck(ledger, tool, card))
    return '先核当前销售单位的美站包裹与净重矛盾，有新依据后再查';
  if ((returns || (tool === 'keepa_trend' && !target)) &&
      card.step === 'sourcing' && card.prices?.options.length && !supplyLead(card))
    return '已有可支持的达线价，先核具体货源规格与销售单位，再补竞品历史和退货率';
  if (!target && !returns) return;
  if (card.prices?.temporary && unattachedPages(ledger, card).length)
    return '先核新增普通页，确认仍适用全新品临时价';
  if (returns) return card.step === 'sourcing' && card.prices?.options.length ? null : '先锁可比名单，同套有可靠达线价后再查退货率';
  if (card.prices) return card.prices.target ? null : '本版目标不参与定价，仅查已选竞品';
  if (!matureForPricing(card.target, card.asOf)) return '先核普通页可比范围，确认目标是否参与定价';
}

// Reuse the original transport, validator and metering transaction. A thrown
// or unmetered response is never treated as an empty page or retried here.
export async function readForStep(store, client, request, grant, card) {
  const reason = readIssue(request, card);
  if (reason) return { status: 'not_sent', reason };
  return executeRead(store, client, request, grant, card, requiredStage(request, card, store.db));
}

async function executeRead(store, client, request, grant, card, stage) {
  const { db } = store;
  const { provider, tool, params } = request;
  if (stage === 'spec' && !restrictionRead(request, card) && !['clear', 'brand_only'].includes(card.access?.status))
    return { status: 'not_sent', reason: '先核准美国站新品商品准入' };
  const day = card?.asOf ?? request.asOf ?? grant?.day;
  if (day !== grant?.day || (card && card.frozen)) throw Error('当前版本或查询日期不符');
  assertOpen(db, grant);
  if (store.readOnly) throw Error('共享账本只读');
  // The shared ledger has a fixed stage vocabulary. Detailed steps belong to
  // the versioned case, never to an obsolete gate or a schema migration.
  const spec = spApiObservationSpec({
    provider,
    tool_name: tool,
    params,
    stage: stage === 'discovery' ? 'discovery' : 'general',
    marketplace: 'US',
    account_scope: 'selection',
    observation_cutoff_date: day,
  });
  // The currently installed single-item operation supplies the package under
  // attributes. The dimensions projection is unavailable there (control 3873).
  if (provider === 'sp_api' && spec.params.endpoint === 'catalogItems_getCatalogItem') {
    const fields = spec.params.parameters.includedData ?? [];
    spec.tool_version = '2020-12-01';
    spec.params.parameters.includedData = [...new Set(['attributes', ...fields.filter((k) => k !== 'dimensions')])];
  }
  const units = readUnits(tool, params);
  if (provider === 'sellersprite') {
    if (stage === 'pricing' && tool === 'asin_list') {
      const { includeFields, includefields, ...query } = params;
      const fields = includeFields ?? includefields ?? listingFields;
      spec.params = { ...query, includeFields: [...new Set([...fields, ...pricingFields])] };
    }
    spec.tool_version = 'v2';
    spec.estimated_ss_mcp_units = units;
  } else if (provider === 'sif') spec.estimated_sif_units = units;
  else if (provider !== 'sp_api') throw Error('未授权此来源');
  if (units != null && (!Number.isSafeInteger(units) || units < 1)) throw Error('未核准请求额度');
  // Existing receipts and holds win even when a new paid read would be premature.
  const wait = pricePrerequisite(db, request, card);
  const prior = lookup(db, { provider, tool, day, params: spec.params, ...(units && !wait && { units, authorized: true }) });
  if (stage === 'research' && ['absent', 'reuse'].includes(prior.status)) {
    try {
      checkResearchRead(db, card, request, prior.id);
    } catch (error) {
      throw Object.assign(error, { code: 'INELIGIBLE_READ' });
    }
  }
  if (prior.status !== 'absent') return prior;
  // A later attributes-only read is covered by the earlier full unit request.
  // Resolve both through the ledger. An exact hold must win over a wider hit.
  if (targetCatalog(request, card) && spec.params.parameters.includedData.length === 1 &&
      card.reads?.some(r => r.catalog)) {
    const full = lookup(db, { ...unitRequest(card.asin), day });
    if (full.status !== 'absent') return full;
  }
  if (wait) return { status: 'not_sent', reason: wait };
  // A single card's connection and the transport must observe the same
  // permission, including the receipt this read is about to reserve.
  let available = false;
  try {
    if (typeof client === 'function') client = await client(grant, provider);
    available = client.supports(provider, tool);
    if (!available) throw Object.assign(Error('当前连接不支持此方法'), { code: 'UNSUPPORTED_READ_SCHEMA' });
    client.validate(spec);
  } catch (error) {
    if (card && error.code === 'INVALID_READ_FIELDS')
      return { status: 'not_sent', reason: '本次参数与已连接的方法不符，请核对字段' };
    if (!available && provider === 'sp_api' && !error.not_dispatched) error.serviceUnavailable = true;
    throw error;
  }
  spec.beforeReserve = () => assertOpen(db, grant, tool);
  const row = db.prepare('SELECT rowid id FROM api_request_ledger WHERE attempt_id=?');
  const result = await store.executeGuardedRequest(spec, async ({ attempt_id }) => {
    grant.reserved?.(attempt_id, provider, stage);
    assertOpen(db, grant);
    if (card && grant.recordRead) grant.recordRead(row.get(attempt_id).id);
    const payload = await callTool(db, grant, client, provider, tool, spec.params);
    return { payload };
  });
  // Another reader can win the reservation while this provider connects.
  // No request went out from here, and the existing owner still has its row.
  if (!result.allowed && result.status === 'held') return { status: 'held', id: row.get(result.attempt_id).id };
  if (result.gap)
    return { status: 'failed', id: row.get(result.attempt_id).id, reason: '资料不可用，计量已核实，保留缺口不重发' };
  if (provider === 'sp_api' && result.status === 'failed') throw Error('必要 SP-API 返回错误，保留原件并停派');
  if (!result.completed) throw Error('请求在途或结果未明，请保留登记并暂停');
  const { id } = row.get(result.attempt_id);
  const original = receipt(db, id, tool, provider);
  return { status: 'reuse', id, ref: original.ref };
}

// The host records the exact request before dispatch. After an interruption,
// "receive" only reads that request from the shared ledger. It never sends.
export async function readBatch(db, store, client, id, input, grant) {
  return readItem(db, store, client, id, input, grant);
}

function readPlan(db, ledger, id, input, grant) {
  assertOpen(ledger, grant);
  const plan = batchStatus(db, ledger, id);
  if (plan.batch !== grant.batch || plan.asOf !== grant.day || !matchesQuestion(plan, input) ||
      (plan.mode === 'replay' && (!grant.fixture || ledger.location())) ||
      !plan.remainingMs || ['paused', 'registered', 'settle', 'report'].includes(plan.action))
    throw Error('批次、许可或问题不符');
  return plan;
}

async function readItem(db, store, client, id, input, grant, group) {
  const plan = readPlan(db, store.db, id, { ...input, op: 'read' }, grant);
  let permission = dispatchGrant(db, store.db, grant, input.asin, input.cardQuestion);
  let attempt, card, stage, refresh;
  if (input.asin) {
    const task = plan.tasks.find((t) => t.asin === input.asin);
    if ((!task?.id && task?.step !== 'refresh') || task.question !== input.cardQuestion) throw Error('商品问题已变化');
    if (task.step === 'refresh' && input.request === undefined) input = { ...input, request: refreshTarget(input.asin) };
    const binding = task.id && (group ?? readCard(db, store.db, task));
    card = task.id ? binding.original ?? get(db, task.id, store.db) :
      { step: 'refresh', batch: id, asin: input.asin, asOf: plan.asOf };
    if (!group) {
      const reason = readIssue(input.request, card);
      if (reason) return { status: 'not_sent', reason };
    }
    stage = requiredStage(input.request, card, store.db);
    if (usesPeerSample(input.request, card.asin) && unattachedPages(store.db, card).length)
      throw Error('先判断已取得的普通页，再锁定竞品取样');
    if (card.step === 'research') card.batchReads = batchResearch(card, plan);
    if (binding) permission.check = groupGuard(tool => dispatchGrant(db, store.db, grant, input.asin, binding.question(tool)));
    permission.recordRead = (row) => {
      recordRead(db, card, input.request, row, input.cardQuestion);
      (binding || group)?.record(row);
    };
    if (card.step === 'refresh') {
      const prior = task.refresh;
      if (prior && prior.status !== 'not_sent') return { status: prior.status === 'requested' ? 'held' : prior.status, id: prior.id };
      card.targets = (group?.targets ?? [input]).map(t => {
        const current = plan.tasks.find(row => row.asin === t.asin);
        if (current?.question !== t.cardQuestion || !current.request) throw Error('刷新任务已变化');
        return { ...t, prior: current.refresh?.id };
      });
      const checks = card.targets.map((t, i) => i
        ? dispatchGrant(db, store.db, grant, t.asin, t.cardQuestion).check : permission.check);
      permission.check = groupGuard(() => checks.every(check => check()));
      refresh = refreshTarget(...card.targets.map(t => t.asin));
    }
    const prior = card.id && priorPage(store.db, card, input.request, plan.reads, db);
    if (prior) {
      if (card.step === 'research' && prior.status === 'reuse')
        checkResearchRead(store.db, card, input.request, prior.id);
      if (prior.status === 'reuse') permission.recordRead(prior.id);
      return prior;
    }
  } else {
    const page = inspectPage(db, store.db, id, input);
    if (page.status !== 'absent') {
      if (page.ref) return { status: 'reuse', id: page.ref.id };
      if (page.status === 'held') return { status: 'held', id: page.id };
      throw Error('仅可派发尚未取得的接口页');
    }
    if (!plan.supply.discovery || (page.optional && !plan.supply.optional))
      return { status: 'not_sent', reason: '已停止可选扩搜' };
    const reason = readIssue(page.request);
    if (reason) return { status: 'not_sent', reason };
    stage = requiredStage(page.request, null, store.db);
    // A connection failure must not strand an unsent discovery page as requested.
    if (typeof client === 'function') client = await client(permission, page.request.provider);
    const draft = batchStatus(db, store.db, id, { ...input, op: 'prepare' }, grant);
    attempt = draft.attempts.at(-1);
    if (attempt.status !== 'requested') throw Error('请求已存在');
  }
  const request = attempt?.request ?? refresh ?? input.request;
  try {
    if (attempt?.optional) permission = dispatchGrant(db, store.db, grant, null, null, true);
    const result = await executeRead(store, client, request, permission, card, stage);
    if (result.status === 'paused') throw Error('权限、额度或暂停状态不允许派发');
    if (request.provider === 'sp_api' && result.status === 'held' &&
        ['failed', 'held'].includes(spReadStatus(store.db, result.id))) {
      permission.recordRead(result.id);
      throw Error('必要 SP-API 已有失败或未决原件，不重发');
    }
    if (card && result.status === 'reuse' && !recorded(card.id ? get(db, card.id) : card, result.id)) {
      permission.check();
      permission.recordRead(result.id);
    }
    if (card && result.status === 'reuse' && restrictionRead(request, card)) {
      const latest = batchStatus(db, store.db, id);
      const task = latest.tasks.find((t) => t.id === card.id);
      if (task?.next === 'stop_prohibited')
        batchStatus(db, store.db, id, { op: 'answer', question: latest.question, asin: card.asin,
          answer: { id: card.id, question: task.question } }, grant);
      return { ...result, access: task?.access };
    }
    if (stage === 'refresh' && result.status === 'reuse')
      result.issue = refreshIssue(store.db, result.id, card.asin, grant.day);
    return { ...result, key: attempt?.key };
  } catch (error) {
    if (attempt?.optional && error.code === 'DISCOVERY_FULL' && error.not_dispatched) {
      const current = batchStatus(db, store.db, id);
      batchStatus(db, store.db, id, { question: current.question, op: 'unavailable', key: attempt.key,
        cancelled: true, reason: '已停止可选扩搜' }, grant);
      return { status: 'not_sent', key: attempt.key, reason: '已停止可选扩搜' };
    }
    if (error.code === 'INELIGIBLE_READ' || (error.not_dispatched && error.code === 'READ_STOPPED')) throw error;
    // The tool list or its schema rejected this request before a reservation.
    // Preserve the gap without treating it as zero results or a billing stop.
    if (['UNSUPPORTED_READ_SCHEMA', 'INVALID_READ_FIELDS'].includes(error.code) && request.provider !== 'sp_api') {
      if (card && request.tool === 'ops_get_asin_sales_list')
        db.prepare("UPDATE cases SET state=json_set(state,'$.sifUnavailable',json('true')) WHERE id=? AND revision=?")
          .run(card.id, card.revision);
      if (card && request.tool === 'keepa_trend') {
        db.prepare(`UPDATE cases SET state=json_insert(json_insert(state,'$.unavailablePrices',json_array()),
          '$.unavailablePrices[#]',?) WHERE id=? AND revision=?`).run(request.params.asin, card.id, card.revision);
      }
      const latest = batchStatus(db, store.db, id);
      if (attempt && !['paused', 'report', 'registered'].includes(latest.action))
        batchStatus(db, store.db, id, { question: latest.question, op: 'unavailable', key: attempt.key }, grant);
      return {
        status: 'unavailable',
        key: attempt?.key,
        tool: request.tool,
        reason: '当前接口缺方法或参数不符，未发送',
      };
    }
    // Preserve the original request under its old identity. Do not allow a
    // fresh worker to keep dispatching after a new billing or access incident.
    const latest = batchStatus(db, store.db, id);
    const service = error.serviceUnavailable && request.provider === 'sp_api';
    const incident = latest.failure && latest.reason === latest.failure.reason;
    if (latest.action !== 'registered' && (latest.action !== 'paused' ||
        (incident && (!latest.pauseRecorded || (service && latest.failure.provider))))) {
      batchStatus(db, store.db, id, {
        question: latest.question, op: 'pause', asin: !service && latest.failure ? latest.failure.asin : input.asin,
        reason: service ? spUnavailable : latest.failure?.reason ??
          request.provider + '/' + request.tool + ' 请求异常，核对权限、原登记与实际费用',
      }, grant);
    }
    throw error;
  }
}

// A read's own reservation or reply can change the projected price.
// Allow only this invocation's extra records on this version. Check the original answers
// and every pre-existing receipt, including one settling after a restart.
function readCard(db, ledger, task) {
  const original = get(db, task.id, ledger);
  if (current(original).question !== task.question) throw Error('商品问题已变化');
  const added = new Set();
  const version = (card) => digest([card.revision, card.frozen, card.superseded, card.offerPages?.map((p) => p.key),
    (card.reads ?? []).flatMap((r, i) => r.version === original.version && added.has(r.id) ? [] : [[r, card.receipts?.[i]]])]);
  const expected = version(original);
  return {
    original,
    record(row) {
      if (!recorded(original, row)) added.add(row);
    },
    question(sendingTool) {
      const card = get(db, task.id, ledger);
      // A qualifying history in this group opens sourcing while the rest of the locked draw is still due.
      const priced = added.size && task.step === 'pricing' && card?.step === 'sourcing';
      if (!card || (!priced && card.step !== task.step) || version(card) !== expected) throw Error('商品依据已变化');
      // A parallel catalog may settle while connecting or queued. Reuse
      // and existing holds do not reserve or send, so they still pass.
      if (needsPackageCheck(ledger, sendingTool, card)) throw Error('先核美站包重');
      return current(card).question;
    },
  };
}

// This guard is local and runs before the reservation and again at the
// transport. A queued read cancelled here has not reached the provider.
function groupGuard(check) {
  return (tool) => {
    try {
      if (check(tool)) return true;
    } catch {
      // The card may have changed, been closed or lost authorization.
    }
    throw Object.assign(Error('当前问题或许可已失效，未发送'), { code: 'READ_STOPPED', not_dispatched: true });
  };
}

const peerHistory = ({ tool, params }, asin) => tool === 'keepa_trend' && params.asin !== asin;
const usesPeerSample = (request, asin) => request.tool === 'ops_get_asin_sales_list' || peerHistory(request, asin);

export async function readGroup(db, store, id, input, grant, connect = connectReads) {
  if (connect !== connectReads && (!grant?.fixture || db.location() || store.db.location()))
    throw Error('替身仅可用于内存样例');
  if (input.op !== 'reads' || !Array.isArray(input.items) || !input.items.length) throw Error('缺少同组任务');
  const plan = readPlan(db, store.db, id, input, grant);
  const cards = new Map();
  const results = [];
  const rows = input.items.map(({ asin, cardQuestion, request }, index) => {
    const task = plan.tasks.find((t) => t.asin === asin);
    if ((!task?.id && task?.step !== 'refresh') || task.question !== cardQuestion) {
      results[index] = { asin, provider: request?.provider, tool: request?.tool, status: 'not_sent', reason: '商品问题已变化' };
      return;
    }
    if (!cards.has(asin)) cards.set(asin, task.id ? readCard(db, store.db, task) :
      { original: task, question: () => cardQuestion });
    if (task.step === 'refresh' && request === undefined) request = refreshTarget(asin);
    return { index, asin, cardQuestion, provider: request?.provider, tool: request?.tool, request,
      reason: readIssue(request, cards.get(asin).original) };
  }).filter(Boolean);
  if (!rows.length) throw Error('商品问题已变化');
  const cases = Map.groupBy(rows, row => row.asin);
  for (const [asin, jobs] of cases) {
    const card = cards.get(asin).original;
    const pages = jobs.filter(r => r.tool === 'asin_list');
    if (pages.some(r => r.reason)) {
      for (const row of jobs) if (!row.reason && usesPeerSample(row.request, asin))
        row.reason = '先纠正同款普通页参数，再核定价样本';
    }
    const ready = jobs.filter(r => !r.reason);
    if ((pages.length && ready.some(r => usesPeerSample(r.request, asin))) ||
        (jobs.some(r => r.tool === 'ops_get_asin_sales_list') && ready.some(r => peerHistory(r.request, asin)))) {
      const reason = '同款普通页、购买缺口和竞品历史价须依次核实';
      if (cases.size === 1) throw Error(reason);
      for (const row of ready) row.reason = reason;
    }
    // For mixed cases readItem validates each stage independently.
    if (cases.size === 1) for (const row of ready) requiredStage(row.request, card, store.db);
    if (pages.length && card.prices?.temporary) {
      // Resolve each page before this provisional target, including schema
      // refusals learned only after connection. Preserve caller result order.
      const targets = ready.filter(r => r.tool === 'keepa_trend');
      for (const row of targets) row.pages = pages;
      const ordered = [...pages, ...targets];
      const slots = ordered.map(r => rows.indexOf(r)).sort((a, b) => a - b);
      slots.forEach((slot, i) => { rows[slot] = ordered[i]; });
    }
  }
  // Combine only ready, explicitly submitted single-child refresh tasks.
  // Existing originals and holds go through the ordinary single-item path.
  const refreshes = rows.filter(r => !r.reason && cards.get(r.asin).original.step === 'refresh' &&
    cards.get(r.asin).original.request && digest(r.request) === digest(refreshTarget(r.asin)) &&
    lookup(store.db, { ...r.request, day: grant.day }).status === 'absent');
  const targets = [...new Map(refreshes.map(r => [r.asin, r])).values()];
  const permission = dispatchGrant(db, store.db, grant);
  permission.check = groupGuard(permission.check);
  // One lane per provider, retaining the native SellerSprite send queue.
  // Every lane drains its outstanding call before the host can close SQLite.
  const lanes = Map.groupBy(rows, (row) => row.provider);
  const outcomes = await Promise.allSettled(Array.from(lanes, async ([provider, jobs]) => {
    let client;
    const dial = () => connect(store, [provider], permission);
    const open = async () => client ??= await (grant.measure ? grant.measure('connection', dial) : dial());
    try {
      for (const { index, asin, tool, request, reason, pages } of jobs) {
        if (results[index]) continue;
        const joined = refreshes.length > 1 && index === refreshes[0].index ? targets : undefined;
        const card = cards.get(asin);
        let row;
        const record = (receiptId) => {
          row = receiptId;
          card.record?.(receiptId);
        };
        const item = { asin, provider, tool };
        if (reason || pages?.some(p => results[p.index]?.status !== 'reuse')) {
          results[index] = { ...item, status: 'not_sent', reason: reason ?? '先核实同款补页，再用临时价' };
          continue;
        }
        try {
          const query = { asin, request, question: input.question, cardQuestion: card.question() };
          const answer = await readItem(db, store, open, id, query, grant, { question: card.question, record, targets: joined });
          results[index] = joined && !row && answer.status === 'held' &&
            lookup(store.db, { ...request, day: grant.day }).id !== answer.id
            ? { ...item, status: 'not_sent', reason: '同组其他款已有登记，核实剩余缺口' }
            : { ...item, ...answer };
        } catch (error) {
          const state = row ? readStatus(store.db, row, provider) : 'not_sent';
          const status = ['failed', 'not_sent'].includes(state) ? state : 'held';
          results[index] = { ...item, id: row, status,
            reason: status === 'failed' ? '请求已失败，保留原件不重发' : status === 'held' ? '保留原登记，核对回执与实际费用' :
              error.code === 'INELIGIBLE_READ' ? '补查条件未满足' : '请核对当前问题、连接与停机状态' };
        }
        if (joined && row) for (const child of refreshes) {
          if (child.index === index) continue;
          const reply = { ...results[index], asin: child.asin };
          if (reply.status === 'reuse') reply.issue = refreshIssue(store.db, row, child.asin, grant.day);
          results[child.index] = reply;
        }
      }
    } finally {
      await client?.close();
    }
  }));
  for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
  return results;
}

export async function decideWithLuna(client, plan, grant) {
  if (!plan) return [];
  const db = client.ledger.db;
  assertOpen(db, grant);
  const { task, input, request, logicalRequestId } = plan;
  if (!hasCurrentSchema(db, BUDGET_SCHEMA) || !logicalRequestId || !request.questions ||
      (task === 'lean-offer' && grant.card?.step !== 'sourcing'))
    throw Error('Luna 任务或步骤不符');
  // The executor verifies the task, model and exact request ID before even looking it up.
  const outcome = await executeIdempotentTask({
    client,
    task, input, request, logicalRequestId,
    policy: {
      onReserved: (attempt) => grant.reserved?.(attempt, 'luna', task),
      authorize: () => {
        assertOpen(db, grant);
        return true;
      },
      maxRetries: 0,
      signal: AbortSignal.timeout(Math.min(2147483647, Math.max(1, grant.deadline - Date.now()))),
    },
  });
  return readDecision(db, plan, outcome.attempt_id);
}
