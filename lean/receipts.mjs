import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { dirname, resolve, sep } from 'node:path';
import { readFileSync, realpathSync } from 'node:fs';
import { canonicalJson, sha256Hex } from '../src/utils/objects.mjs';
import { inspectMcpReceiptBilling, isPayloadUpstreamFailure, mcpTextBlockJson, parseMcpReceiptText, unwrapMcpEnvelope } from '../src/adapters/mcp-envelope.mjs';
import { calendarDaysBetweenIso } from '../src/utils/dates.mjs';
import { BUSINESS_THRESHOLDS as limits } from '../src/business-thresholds.mjs';
import { hasSpApiResult } from '../src/adapters/sp-api.mjs';

export const digest = (value) => sha256Hex(canonicalJson(value));

// Only this monthly dictionary miss has a confirmed zero-unit failure
// contract. A generic NOT_FOUND, a missing meter or a mismatched copy does not.
export function unlistedTrend(raw, params, bill = inspectMcpReceiptBilling(raw)) {
  const data = raw?.structuredContent, keyword = params?.keyword;
  if (raw?.isError !== true || raw.content?.length !== 1 || raw.content[0]?.type !== 'text' ||
      typeof data?.requestId !== 'string' || !data.requestId.trim() ||
      params?.granularity !== 'MONTH' || typeof keyword !== 'string' || !keyword.trim() ||
      bill.ss_mcp !== 0 || bill.sif != null || bill.uncertain || bill.invalid_ss_mcp || bill.invalid_sif)
    return false;
  const expected = {
    requestId: data.requestId,
    billing: { chargedUnits: 0, reason: 'NOT_FOUND' },
    error: { code: 'NOT_FOUND', retryable: false, message: '关键词未被月度统计词库收录: ' + keyword },
  };
  try {
    return Object.keys(raw).length === 3 && digest(data) === digest(expected) &&
      digest(JSON.parse(raw.content[0].text)) === digest(expected);
  } catch { return false; }
}

// Do not let envelope precedence hide contradictory native quota readings.
export function quotaBody(raw) {
  const body = unwrapMcpEnvelope(raw);
  if (!body) return;
  const blocks = Array.isArray(raw) ? raw : raw.content;
  const copies = [raw, raw.structuredContent, ...(Array.isArray(blocks) ? blocks.map(mcpTextBlockJson) : [])];
  const balances = copies.flatMap(c => [c?.remainingUnits, c?.data?.remainingUnits])
    .filter(value => value !== undefined);
  if (balances.length && balances.every(value => value === balances[0]) &&
      copies.every(c => c?.billing?.remainingUnits === undefined || c.billing.remainingUnits === balances[0]))
    return body.remainingUnits === balances[0] ? body : { ...body, remainingUnits: balances[0] };
}

// A discarded page is never evidence. Only the exact two matching meters on
// the native one-point discovery response can establish its cost without it.
export function discardedPageMeter(raw) {
  const data = raw?.structuredContent, bill = data?.billing;
  if (raw?.isError !== false || raw.content?.length !== 2 || !Array.isArray(data?.items) ||
      data.dataMode !== 'NEAR_30_DAYS' || !data.page || typeof data.page !== 'object' ||
      typeof bill?.requestId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(bill.requestId) ||
      bill.chargedUnits !== 1 || !Number.isSafeInteger(bill.remainingUnits) || bill.remainingUnits < 0)
    return;
  const body = { dataMode: data.dataMode, dataMonth: data.dataMonth, items: data.items, page: data.page };
  try {
    const meter = { requestId: bill.requestId, chargedUnits: 1, remainingUnits: bill.remainingUnits };
    if (Object.keys(raw).length === 3 && digest(data) === digest({ ...body, billing: meter }) &&
        [body, { billing: meter }].every((part, i) => {
          const block = raw.content[i];
          return block.type === 'text' && Object.keys(block).length === 2 && digest(JSON.parse(block.text)) === digest(part);
        })) return 'Withheld discovery page. Matched meter ' + digest(meter) + ', remaining ' + meter.remainingUnits;
  } catch { /* An unreadable mirror cannot establish the charge. */ }
}

// One host invocation always runs in the same checkout. Reuse its Git path,
// never the balance, holds or open-state decision.
let mainLedger;
export function ledgerFile() {
  if (mainLedger) return mainLedger;
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: import.meta.dirname,
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  mainLedger = resolve(dirname(common), '.local/state/selection.sqlite');
  return mainLedger;
}

export function sharedLedger() {
  return new DatabaseSync(ledgerFile(), { readOnly: true });
}

export function history(db) {
  const count = (sql) => db.prepare(sql).get().n;
  return {
    delivered: count('SELECT count(*) n FROM candidate_presentations'),
    ownerHeld: count(
      "SELECT count(*) n FROM reservoir_items WHERE scratch_reason_code='owner_deferred_duplicate_pull_bundle'"
    ),
    frozenRuns: count('SELECT count(*) n FROM selection_runs WHERE dispatch_frozen=1'),
    unresolved: db
      .prepare(
        "SELECT provider,count(*) n FROM api_request_ledger WHERE status IN ('reserved','in_flight','unknown_needs_reconciliation','permanently_locked') GROUP BY provider"
      )
      .all(),
    modelHolds: count("SELECT count(*) n FROM openai_request_ledger WHERE status='pending_recovery'"),
    pauses: db
      .prepare(
        "SELECT status FROM surface_pause_state WHERE status!='active' UNION ALL SELECT status FROM queue_state WHERE status!='active'"
      )
      .all(),
  };
}

export const diagnosticPrefix = 'Independent SP-API diagnostic of ';

function settledFreeRead(row) {
  return row?.billing_status === 'known' && !row.ss_mcp_units && !row.sif_units &&
    !row.unknown_reserved_ss_mcp_units && !row.unknown_reserved_sif_units;
}

function unmeteredOriginal(raw) {
  const bill = inspectMcpReceiptBilling(raw);
  return !bill.uncertain && !bill.invalid_ss_mcp && !bill.invalid_sif && !bill.ss_mcp && !bill.sif;
}

// Read originals only. An old run, a model decision or an exported card cannot be a source.
export function receipt(db, id, tool, provider = 'sellersprite') {
  if (!Number.isSafeInteger(id) || id < 1) throw Error('原件编号无效');
  const row = db
    .prepare(`SELECT tool_name,provider,marketplace,observation_cutoff_date day,finished_at observedAt,
    status,payload_sha256 hash,response_payload_json,normalized_params_json,reconciliation_note,
    billing_status,ss_mcp_units,sif_units,unknown_reserved_ss_mcp_units,unknown_reserved_sif_units
    FROM api_request_ledger WHERE rowid=?`)
    .get(id);
  if (!row || row.tool_name !== tool || row.provider !== provider || row.marketplace !== 'US')
    throw Error('原件来源、站点或工具不符 ' + id);
  if (row.status !== 'completed') throw Error('请求未成功 ' + id);
  if (row.reconciliation_note?.startsWith(diagnosticPrefix)) throw Error('独立诊断不得用作选品原件');
  let content = row.response_payload_json;
  if (!content && db.location()) {
    const file = db.prepare('SELECT raw_artifact_path file FROM api_request_ledger WHERE rowid=?').get(id).file;
    if (file && /^\.local[\\/]trials[\\/][\w-]+[\\/]raw[\\/][\w-]+\.json$/.test(file)) {
      const base = resolve(dirname(db.location()), '../..');
      const path = realpathSync(resolve(base, file));
      if (!path.startsWith(resolve(base, '.local', 'trials') + sep) || path !== resolve(base, file))
        throw Error('原件路径越界');
      content = readFileSync(path, 'utf8');
    }
  }
  if (!content) throw Error('缺原件 ' + id);
  let raw;
  try {
    raw = JSON.parse(content);
  } catch {
    // Some archived responses append a standalone billing object on the last line.
    try {
      raw = parseMcpReceiptText(content, String(id));
    } catch {
      throw Error('原件格式无效 ' + id);
    }
  }
  const body = tool === 'quota_remaining' ? quotaBody(raw) : unwrapMcpEnvelope(raw);
  // The first file-backed receipts used the exact UTF-8 bytes before canonical storage.
  if (!body || (digest(raw) !== row.hash && digest(body) !== row.hash && sha256Hex(content) !== row.hash))
    throw Error('原件内容或摘要无效 ' + id);
  const params = JSON.parse(row.normalized_params_json);
  if (provider === 'sp_api') {
    if (!settledFreeRead(row) || !unmeteredOriginal(raw)) throw Error('SP-API 费用或占用待核 ' + id);
    if (!hasSpApiResult(body, params, raw)) throw Error('SP-API 子体、站点或业务结果未核实 ' + id);
  }
  return { ref: { id, tool, provider, day: row.day, hash: row.hash, request: digest(params) }, observedAt: row.observedAt, params, body };
}

// A historical "completed" receipt can be a tool error. Only a verified,
// unmetered error original proves a terminal failure. Never repair the row.
export function spReadStatus(db, id) {
  return readStatus(db, id, 'sp_api');
}

export function readStatus(db, id, provider) {
  const row = db.prepare(`SELECT status,billing_status,repeat_submission_allowed,reconciliation_note,
    payload_sha256 hash,response_payload_json IS NULL missing,
    CASE WHEN provider='sp_api' THEN response_payload_json END raw,ss_mcp_units,sif_units,
    unknown_reserved_ss_mcp_units,unknown_reserved_sif_units
    FROM api_request_ledger WHERE rowid=? AND provider=? AND (provider!='sp_api' OR
      (tool_name='sp_api_read_only' AND marketplace='US' AND account_scope='selection' AND mode='fresh_observation'))`)
    .get(id, provider);
  if (['reserved', 'in_flight'].includes(row?.status)) return 'requested';
  if (row?.billing_status !== 'known' || !['completed', 'failed'].includes(row.status)) return 'held';
  if (row.status === 'failed' && row.repeat_submission_allowed && row.missing && !row.hash && settledFreeRead(row) &&
      row.reconciliation_note === 'Stopped locally before dispatch.') return 'not_sent';
  if (provider !== 'sp_api') return row.status;
  if (!settledFreeRead(row)) return 'held';
  try {
    receipt(db, id, 'sp_api_read_only', 'sp_api');
    return 'completed';
  } catch {
    try {
      const raw = JSON.parse(row.raw);
      if (digest(raw) === row.hash && isPayloadUpstreamFailure(raw) && unmeteredOriginal(raw)) return 'failed';
    } catch { /* unverified original */ }
    return 'held';
  }
}

export function field(row, key, requested) {
  if (row[key] != null) return { status: 'observed', value: row[key] };
  return { status: requested ? 'missing' : 'not_requested' };
}

// Optional data can be absent after a recorded failure. A wrong object, a
// missing original or an unresolved request must keep its distinct state.
export function optionalReceipt(db, id, tool, provider = 'sellersprite') {
  try {
    return receipt(db, id, tool, provider);
  } catch (error) {
    const row = db
      .prepare(`SELECT normalized_params_json,observation_cutoff_date day FROM api_request_ledger
      WHERE rowid=? AND tool_name=? AND provider=? AND marketplace='US' AND status='failed'`)
      .get(id, tool, provider);
    if (!row || !Number.isSafeInteger(id) || id < 1) throw error;
    const params = JSON.parse(row.normalized_params_json);
    return {
      ref: { id, tool, provider, day: row.day, status: 'failed', request: digest(params) },
      params,
      body: {},
      failed: true,
    };
  }
}

function listing(row, id) {
  if ((row.currency && row.currency !== 'USD') || (row.marketplace && row.marketplace !== 'US'))
    throw Error('商品币种或站点不符 ' + id);
  const keys = [
    'asin',
    'parent',
    'title',
    'availableDate',
    'fulfillment',
    'monthlySales',
    'monthlySalesScope',
    'amzUnit',
    'amzUnitDate',
    'rating',
    'reviewCount',
    'price',
    'pkgDimensions',
    'pkgWeight',
    'nodeIdPath',
    'imageUrl',
    'bestSellingVariant',
    'variations',
    'sku',
    'sellerId',
    'marketplace',
    'currency',
    'itemDimensions',
    'dimensions',
    'weight',
    'clearance',
  ];
  return Object.fromEntries(keys.filter((key) => row[key] != null).map((key) => [key, row[key]]));
}

export function discoveryTarget(db, id, asin) {
  const { ref, body, params, observedAt } = receipt(db, id, 'asin_list');
  const found = body.items?.filter((row) => row.asin === asin);
  if (found?.length !== 1 || body.page?.truncated || (body.marketplace && body.marketplace !== 'US'))
    throw Error('来源未唯一命中该子体');
  const index = body.items.indexOf(found[0]);
  const rows = body.items.map((row) => listing(row, id));
  return { ref, observedAt, dataMode: body.dataMode, keyword: params.keyword, row: rows[index], rows, path: 'items[' + index + ']' };
}

// Discovery pages preserve comparable products and counterevidence, but only
// ordinary search pages define the product-term market sample.
export function evidencePages(db, state) {
  const verify = (saved, page) => {
    if (page.ref.day !== state.asOf || digest(page.ref) !== digest(saved))
      throw Error((page.row ? '发现原件' : '普通搜索原件') + '或观察日已变化');
    return page;
  };
  const discoveries = [state.origin, ...(state.otherOrigins ?? [])]
    .filter(Boolean)
    .map((ref) => verify(ref, discoveryTarget(db, ref.id, state.asin)));
  const pages = state.pages.map((ref) => verify(ref, ordinaryPage(db, ref.id)));
  return { discoveries, pages };
}

export function ordinaryQuery(params) {
  const allowed = ['marketplace', 'keyword', 'page', 'orderfield', 'desc', 'includefields'];
  return (
    Boolean(params.keyword?.trim()) &&
    (params.orderField ?? params.orderfield) === 'total_units' &&
    params.desc === true &&
    String(params.page?.cursor) === '0' &&
    Number.isInteger(params.page.size) &&
    params.page.size >= 1 &&
    params.page.size <= 100 &&
    (params.marketplace ?? 'US') === 'US' &&
    Object.keys(params).every((key) => allowed.includes(key.toLowerCase()))
  );
}

export function newcomerQuery(params, asOf) {
  const { launchdatefrom, launchdateto, ...base } = Object.fromEntries(
    Object.entries(params).map(([key, value]) => [key.toLowerCase(), value])
  );
  return (
    ordinaryQuery(base) &&
    calendarDaysBetweenIso(launchdatefrom, asOf) === limits.newcomer_max_age_days &&
    (!launchdateto || launchdateto === asOf)
  );
}

export function ordinaryPage(db, id) {
  const { ref, body, params, observedAt } = receipt(db, id, 'asin_list');
  if (
    !ordinaryQuery(params) ||
    (body.page?.cursor != null && Number(body.page.cursor) !== 0) ||
    body.page?.truncated ||
    (body.marketplace && body.marketplace !== 'US') ||
    (body.dataMode && body.dataMode !== 'NEAR_30_DAYS') ||
    !Array.isArray(body.items)
  )
    throw Error('需要无发现筛选的销量降序普通首页 ' + id);
  const rows = body.items.map((row) => listing(row, id));
  return { ref, observedAt, keyword: params.keyword, rows, page: body.page };
}
