import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { diagnosticPrefix, ledgerFile, unlistedTrend } from '../lean/receipts.mjs';
import { lookup, pauses } from '../lean/locks.mjs';
import { hasCurrentSchema, SELECTION_SCHEMA } from './sqlite-connection.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';
import { assertNoRawPii, containsRawEmail, containsSecretToken, sanitizeDiagnosticText } from './contracts.mjs';
import { requestKeys } from './provider-lookups.mjs';
import { freeBalanceRead, spApiObservationSpec, validateProviderCall } from './provider-guards.mjs';
import { inspectMcpReceiptBilling, isPayloadUpstreamFailure, terminalReceiptPage, unwrapMcpEnvelope } from './adapters/mcp-envelope.mjs';
import { hasSpApiResult } from './adapters/sp-api.mjs';

// Only the columns the connector and the offline integration tests actually
// touch. No DDL, settings migration or automatic reconciliation on disk.
const fixture = `
  CREATE TABLE api_request_ledger (
    attempt_id TEXT PRIMARY KEY, logical_request_key TEXT NOT NULL, semantic_lock_key TEXT NOT NULL,
    account_scope TEXT NOT NULL, provider TEXT NOT NULL, tool_name TEXT NOT NULL, canonical_tool TEXT NOT NULL,
    tool_version TEXT NOT NULL, marketplace TEXT NOT NULL, mode TEXT NOT NULL, observation_cutoff_date TEXT NOT NULL,
    page_or_cursor TEXT NOT NULL, normalized_params_json TEXT NOT NULL,
    stage TEXT NOT NULL CHECK(stage IN ('discovery','general')),
    status TEXT NOT NULL CHECK(status IN ('reserved','in_flight','completed','failed','unknown_needs_reconciliation','permanently_locked')),
    repeat_submission_allowed INTEGER NOT NULL CHECK(repeat_submission_allowed IN (0,1)),
    billing_status TEXT NOT NULL DEFAULT 'known' CHECK(billing_status IN ('known','unknown_not_exposed')),
    ss_mcp_units REAL NOT NULL DEFAULT 0 CHECK(ss_mcp_units>=0), sif_units REAL NOT NULL DEFAULT 0 CHECK(sif_units>=0),
    estimated_ss_mcp_units REAL NOT NULL DEFAULT 0 CHECK(estimated_ss_mcp_units>=0),
    estimated_sif_units REAL NOT NULL DEFAULT 0 CHECK(estimated_sif_units>=0),
    unknown_reserved_ss_mcp_units REAL NOT NULL DEFAULT 0 CHECK(unknown_reserved_ss_mcp_units>=0),
    unknown_reserved_sif_units REAL NOT NULL DEFAULT 0 CHECK(unknown_reserved_sif_units>=0),
    payload_sha256 TEXT, response_payload_json TEXT, pagination_complete INTEGER, reconciliation_note TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT
  );
  CREATE TABLE surface_pause_state(status TEXT);
  CREATE TABLE queue_state(status TEXT);
  CREATE TABLE candidate_forms(form_id, target_child_asin, label, spec_sha256, saleable_set_composition_json, lifecycle_status);
  CREATE TABLE candidate_presentations(form_id);
  CREATE TABLE reservoir_items(form_id, canonical_label, inspected_spec_sha256, physical_spec_json, scratch_reason_code, status);
`;

function safe(value) {
  assertNoRawPii(value, 'Connector data');
  if (containsSecretToken(value) || containsRawEmail(value)) throw Error('连接器资料未脱敏');
}

// Keep the digest and any confirmed meter even if the original is unsafe to
// cache. An incomplete or withheld receipt can never become a reusable result.
function original(payload) {
  if (payload == null) return {};
  let hash;
  try {
    const json = canonicalJson(payload);
    hash = sha256Hex(json);
    safe(payload);
    const terminal = terminalReceiptPage(payload);
    return { hash, json, page: terminal == null ? null : Number(terminal) };
  } catch {
    return { hash, withheld: true };
  }
}

export class SelectionStore {
  constructor(dbPath) {
    this.dbPath = dbPath;
    this.readOnly = false;
    if (dbPath === ':memory:') {
      this.db = new DatabaseSync(dbPath);
      this.db.exec(fixture);
      return;
    }
    if (process.env.CI || process.env.NODE_TEST_CONTEXT || realpathSync(dbPath) !== realpathSync(ledgerFile()))
      throw Error('必须使用主仓共享账本');
    const db = new DatabaseSync(pathToFileURL(dbPath).href + '?mode=rw', { timeout: 5000 });
    try {
      if (!hasCurrentSchema(db, SELECTION_SCHEMA)) throw Error('现有共享账本版本不符，未迁库');
      db.exec('PRAGMA synchronous=FULL');
      this.db = db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  reserveRequestAttempt(spec, diagnosticGrant) {
    const { db } = this;
    const {
      provider,
      account_scope,
      tool_name,
      params,
      observation_cutoff_date: day,
      stage = 'general',
      estimated_ss_mcp_units: seller = 0,
      estimated_sif_units: sif = 0,
    } = spec;
    if (
      account_scope !== 'selection' ||
      (spec.marketplace ?? 'US') !== 'US' ||
      (spec.mode ?? 'fresh_observation') !== 'fresh_observation' ||
      !['sellersprite', 'sif', 'sp_api'].includes(provider) ||
      !['general', 'discovery'].includes(stage)
    )
      throw Error('请求不在当前美站选品授权范围内');
    if (
      ![seller, sif].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      (provider !== 'sellersprite' && seller) ||
      (provider !== 'sif' && sif)
    )
      throw Error('请求额度或计量单位不符');
    if (db.location() && typeof spec.beforeReserve !== 'function') throw Error('缺当前派发授权');
    safe({ tool_name, tool_version: spec.tool_version, params });
    const keys = requestKeys(spec);
    db.exec('BEGIN IMMEDIATE');
    try {
      const units = seller + sif;
      const prior = lookup(db, {
        provider,
        tool: tool_name,
        day,
        params,
        ...(spec.beforeReserve && units > 0 ? { authorized: true, units } : {}),
      });
      if (diagnosticGrant) {
        // Recheck the one explicit permission and uniqueness under the same
        // writer lock as the new reservation. Never update the original row.
        const exact = requestKeys(diagnosticRequest(db, diagnosticGrant));
        if (prior.status !== 'held' || prior.id !== diagnosticGrant.diagnostic.id ||
            exact.logical_request_key !== keys.logical_request_key) throw Error('复查与原请求不符');
      } else if (prior.status !== 'absent') {
        const row = prior.id && db.prepare('SELECT attempt_id FROM api_request_ledger WHERE rowid=?').get(prior.id);
        db.exec('COMMIT');
        const reused = prior.status === 'reuse';
        return { allowed: false, reused, completed: reused, status: prior.status, attempt_id: row?.attempt_id };
      }
      // The host rechecks the current batch, quota and deadline under this
      // write lock. All other readers see the reservation before dispatch.
      spec.beforeReserve?.(db);
      const attempt_id = randomUUID();
      db.prepare(`INSERT INTO api_request_ledger (
        attempt_id, logical_request_key, semantic_lock_key, account_scope,
        provider, tool_name, canonical_tool, tool_version, marketplace, mode,
        observation_cutoff_date, page_or_cursor, normalized_params_json, stage,
        status, repeat_submission_allowed, estimated_ss_mcp_units, estimated_sif_units, created_at, updated_at
      ) VALUES (
        :attempt_id, :logical_request_key, :semantic_lock_key, :account_scope,
        :provider, :tool_name, :canonical_tool, :tool_version, :marketplace, 'fresh_observation',
        :observation_cutoff_date, :page_or_cursor, :normalized_params_json, :stage,
        'reserved', 0, :seller, :sif, :now, :now
      )`).run({ ...keys, attempt_id, tool_name, stage, seller, sif, now: new Date().toISOString() });
      db.exec('COMMIT');
      return { allowed: true, attempt_id };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  markAttemptInFlight(id) {
    const result = this.db
      .prepare(`UPDATE api_request_ledger SET status='in_flight', updated_at=?
      WHERE attempt_id=? AND status='reserved'`)
      .run(new Date().toISOString(), id);
    if (result.changes !== 1) throw Error('请求未预留，禁止重复派发');
  }

  // Statement totals replace the uncertain balance once. Do not add a
  // provider's reported charge again or turn a payment into a usable page.
  reconcileUnknownAttempt(
    id,
    { matchedRequestKey, evidenceSha256, note, units, confirmedZeroCharge = false, authorize }
  ) {
    const { db } = this;
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db
        .prepare(`SELECT provider,logical_request_key,status,billing_status,
        ss_mcp_units,sif_units FROM api_request_ledger
        WHERE attempt_id=? AND account_scope='selection'`)
        .get(id);
      if (
        !row ||
        row.logical_request_key !== matchedRequestKey ||
        !['sellersprite', 'sif'].includes(row.provider) ||
        !(
          row.status === 'unknown_needs_reconciliation' ||
          (row.status === 'completed' && row.billing_status === 'unknown_not_exposed')
        ) ||
        !/^[0-9a-f]{64}$/.test(evidenceSha256) ||
        typeof note !== 'string' ||
        !note.trim()
      )
        throw Error('对账依据或原请求身份不符');
      const seller = row.provider === 'sellersprite';
      if (
        !Number.isSafeInteger(units) ||
        units < 0 ||
        (units === 0) !== confirmedZeroCharge ||
        units < (seller ? row.ss_mcp_units : row.sif_units) ||
        (seller ? row.sif_units : row.ss_mcp_units) > 0
      )
        throw Error('对账总额与已知计费不符');
      const reason = sanitizeDiagnosticText(note);
      if (!reason || authorize?.(id, { matchedRequestKey, evidenceSha256, units }) !== true)
        throw Error('缺本笔对账授权');
      const now = new Date().toISOString();
      db.prepare(`UPDATE api_request_ledger SET
        status=CASE WHEN status='completed' THEN status ELSE 'failed' END,
        repeat_submission_allowed=0,billing_status='known',ss_mcp_units=?,sif_units=?,
        unknown_reserved_ss_mcp_units=0,unknown_reserved_sif_units=0,reconciliation_note=?,
        updated_at=?,finished_at=coalesce(finished_at,?) WHERE attempt_id=?`).run(
        seller ? units : 0,
        seller ? 0 : units,
        evidenceSha256 + ' ' + reason,
        now,
        now,
        id
      );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  #finish(id, status, bill, evidence, note, noRepeat = false) {
    const held = status === 'unknown_needs_reconciliation';
    const saved = this.db
      .prepare(`UPDATE api_request_ledger SET
      status=:status, repeat_submission_allowed=:repeat, billing_status=:billing,
      ss_mcp_units=:seller, sif_units=:sif,
      unknown_reserved_ss_mcp_units=CASE WHEN :held THEN max(unknown_reserved_ss_mcp_units,estimated_ss_mcp_units) ELSE 0 END,
      unknown_reserved_sif_units=CASE WHEN :held THEN max(unknown_reserved_sif_units,estimated_sif_units) ELSE 0 END,
      payload_sha256=:hash, response_payload_json=:json, pagination_complete=:page,
      reconciliation_note=:note, updated_at=:now, finished_at=:now
      WHERE attempt_id=:id AND status='in_flight'`)
      .run({
        id,
        status,
        held: Number(held),
        repeat: Number(!held && !noRepeat),
        billing: held ? 'unknown_not_exposed' : 'known',
        seller: bill.ss_mcp ?? 0,
        sif: bill.sif ?? 0,
        hash: evidence.hash ?? null,
        json: evidence.json ?? null,
        page: evidence.page ?? null,
        note,
        now: new Date().toISOString(),
      });
    if (saved.changes !== 1) throw Error('保留原请求，状态已变化');
    return { allowed: true, completed: status === 'completed', status, attempt_id: id };
  }

  // The offline walkthrough supplies an existing synthetic original without
  // a transport. It cannot complete or release an outstanding real attempt.
  completeAttempt(id, { payload }) {
    if (this.db.location()) throw Error('仅允许在内存样本中写入模拟回执');
    const evidence = original(payload);
    if (!evidence.json) throw Error('模拟原件不可用');
    return this.#finish(id, 'completed', {}, evidence, null);
  }

  async executeGuardedRequest(input, executor, diagnosticGrant) {
    if (typeof executor !== 'function') throw Error('缺只读连接器');
    const spec = spApiObservationSpec(input);
    validateProviderCall(spec.provider, spec.tool_name, spec.params, { throwOnError: true });
    const free = freeBalanceRead(spec);
    const seller = spec.estimated_ss_mcp_units ?? 0;
    const sif = spec.estimated_sif_units ?? 0;
    if (free || spec.provider === 'sp_api' ? seller || sif : !(seller || sif)) throw Error('请求额度与操作不符');
    const reservation = this.reserveRequestAttempt(spec, diagnosticGrant);
    if (!reservation.allowed) return reservation;
    const { attempt_id: id } = reservation;
    this.markAttemptInFlight(id);
    let outcome, thrown;
    try {
      outcome = await executor({ attempt_id: id });
    } catch (error) {
      thrown = error;
    }

    // local-mcp attaches only metering from an RPC error with this exact ID.
    // Preserve that charge AND the unresolved estimate. An upstream message
    // cannot claim that the operator blocked a dispatch locally.
    const bill = inspectMcpReceiptBilling(thrown ?? outcome);
    const evidence = original(outcome?.payload);
    const invalid = bill.uncertain || bill.invalid_ss_mcp || bill.invalid_sif;
    const stopped = thrown?.not_dispatched === true && !invalid && !bill.ss_mcp && !bill.sif;
    const charge = spec.provider === 'sellersprite' ? bill.ss_mcp : bill.sif;
    const unmetered = !free && spec.provider !== 'sp_api' && !Number.isSafeInteger(charge);
    const upstream = isPayloadUpstreamFailure(outcome?.payload);
    // A returned, unmetered SP-API error is a known failed read. A lost RPC,
    // withheld original or uncertain charge still needs reconciliation.
    const serviceFailure = spec.provider === 'sp_api' && !thrown && evidence.json && upstream &&
      !invalid && !bill.ss_mcp && !bill.sif;
    const trendGap = spec.provider === 'sellersprite' && spec.tool_name === 'keyword_trend' &&
      evidence.json && !thrown && !outcome.error && unlistedTrend(outcome.payload, spec.params, bill);
    const failed = thrown || !evidence.json || outcome?.error || bill.is_error || upstream ||
      (spec.provider === 'sp_api' && !hasSpApiResult(unwrapMcpEnvelope(outcome.payload), spec.params, outcome.payload));
    const unknown = invalid || unmetered || bill.ss_mcp > seller || bill.sif > sif || failed;
    const status = stopped || serviceFailure || trendGap ? 'failed' : unknown ? 'unknown_needs_reconciliation' : 'completed';
    let note = null;
    if (stopped) note = 'Stopped locally before dispatch.';
    else if (serviceFailure) note = 'SP-API returned an error. No business result. Do not resend.';
    else if (trendGap) note = 'Monthly trend not listed. Zero units. Do not resend.';
    else if (evidence.withheld) note = 'Original withheld after validation. Reconcile before use.';
    else if (unknown)
      note =
        sanitizeDiagnosticText(thrown?.message || outcome?.reconciliation_note) ||
        'Verify original and billing before use.';
    if (diagnosticGrant) note = (diagnosticPrefix + diagnosticGrant.diagnostic.id + '. ' + (note ?? '')).trim();
    const saved = this.#finish(id, status, bill, evidence, note, serviceFailure || trendGap || !!diagnosticGrant);
    if (thrown) throw thrown;
    return trendGap ? { ...saved, trendGap: true } : saved;
  }
}

// Only a separately authorized, same-day US restriction GET with the local
// tool's explicit pre-TLS error. Build exclusively from the original, never
// from action JSON. The normal lookup and all other request locks still apply.
export function diagnosticRequest(db, grant) {
  const { id, hash, requestKey } = grant.diagnostic ?? {};
  const refuse = () => { throw Error('缺单笔授权、同日唯一原件或明确未计费的建连前失败'); };
  if (!Number.isSafeInteger(id) || grant.mode !== 'authorized' || grant.batch ||
      grant.check?.() !== true || !(grant.deadline > Date.now()) || pauses(db).length ||
      (db.location() && (grant.fixture || grant.day !== new Date().toISOString().slice(0, 10)))) refuse();
  const row = db.prepare(`SELECT * FROM api_request_ledger WHERE rowid=? AND status='completed'
    AND billing_status='known' AND repeat_submission_allowed=1 AND finished_at IS NOT NULL
    AND mode='fresh_observation' AND stage='general' AND provider='sp_api' AND tool_name='sp_api_read_only'
    AND ss_mcp_units=0 AND sif_units=0 AND estimated_ss_mcp_units=0 AND estimated_sif_units=0
    AND unknown_reserved_ss_mcp_units=0 AND unknown_reserved_sif_units=0`).get(id);
  if (!row || row.logical_request_key !== requestKey || row.payload_sha256 !== hash ||
      db.prepare('SELECT count(*) n FROM api_request_ledger WHERE semantic_lock_key=? OR logical_request_key=?')
        .get(row.semantic_lock_key, requestKey).n !== 1) refuse();
  const raw = JSON.parse(row.response_payload_json);
  const { marketplace, ...params } = JSON.parse(row.normalized_params_json);
  const spec = spApiObservationSpec({ provider: 'sp_api', tool_name: 'sp_api_read_only', params,
    account_scope: 'selection', marketplace, observation_cutoff_date: grant.day });
  const q = params.parameters;
  if (Object.entries(requestKeys(spec)).some(([key, value]) => row[key] !== value) ||
      params.method !== 'GET' || params.region !== 'NA' || params.endpoint !== 'listingsRestrictions_getListingsRestrictions' ||
      !q?.sellerId || !/^[A-Z0-9]{10}$/.test(q.asin) || q.conditionType !== 'new_new' ||
      q.marketplaceIds?.length !== 1 || q.marketplaceIds[0] !== 'ATVPDKIKX0DER') refuse();
  const message = raw?.content?.[0]?.text;
  if (sha256Hex(canonicalJson(raw)) !== hash || Object.keys(raw).length !== 1 || !Array.isArray(raw.content) ||
      raw.content.length !== 1 || raw.content[0].type !== 'text' || Object.keys(raw.content[0]).length !== 2 ||
      typeof message !== 'string') refuse();
  const text = message.replaceAll('\r\n', '\n').trim();
  const request = /### Parameters\n\x60{3}json\n([\s\S]*?)\n\x60{3}\n\n## Response\n/.exec(text);
  if (!text.startsWith('# SP-API Error\n\n❌ **Status**: undefined undefined\n\n## Request Details\n' +
        '- **Endpoint**: ' + params.endpoint + '\n- **Method**: GET\n') ||
      !request || canonicalJson(JSON.parse(request[1])) !== canonicalJson(q) ||
      !text.slice(request.index + request[0].length).startsWith('### Error\n- **Code**: ECONNRESET\n' +
        '- **Message**: Client network socket disconnected before secure TLS connection was established\n\n### Recommendations') ||
      /\b(?:401|403|429)\b|unauthori[sz]ed|forbidden|access denied|quotaexceeded|too many requests|throttl|Response Body/i.test(text))
    refuse();
  return spec;
}
