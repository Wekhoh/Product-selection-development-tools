import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ledgerFile } from '../../lean/receipts.mjs';
import { BUSINESS_THRESHOLDS } from '../business-thresholds.mjs';
import { BUDGET_SCHEMA, hasCurrentSchema, markSchemaCurrent } from '../sqlite-connection.mjs';
import { canonicalJson, nonemptyStr, sha256Hex } from '../utils/objects.mjs';
import { sanitizeWorkflowEvidence } from '../contracts.mjs';
import { DEFAULT_DECISIONS_MODEL, MICROS_PER_CENT, ceilingCents, estimateCents } from './pricing.mjs';

export const MAX_MONTHLY_LIMIT_CENTS = BUSINESS_THRESHOLDS.openai_monthly_limit_cents;
export const ACCOUNT = 'openai-default';
export const ORIGIN = 'https://api.openai.com';
export const DECISIONS = '/v1/decisions';
const hash = /^[a-f0-9]{64}$/;
const today = () => new Date().toISOString();
const currentMonth = () => today().slice(0, 7);

// Only synthetic in-memory databases can ever receive a schema or policy.
// A production database is borrowed as-is from the host.
function initializeMemory(db) {
  db.exec(`CREATE TABLE openai_budget_policy (
    account_scope TEXT PRIMARY KEY, enabled, monthly_limit_cents, auto_recharge_off_confirmed,
    hard_monthly_limit_confirmed, credential_fingerprint_sha256, legacy_reconciled_month_utc,
    legacy_carryover_cents DEFAULT 0, updated_at);
    CREATE TABLE openai_legacy_carryover (account_scope, month_utc, carryover_cents,
      PRIMARY KEY (account_scope, month_utc));
    CREATE TABLE openai_request_ledger (
      attempt_id TEXT PRIMARY KEY, logical_request_id TEXT NOT NULL UNIQUE, account_scope, month_utc,
      endpoint, model, service_tier DEFAULT 'standard', origin, api_base_url, credential_fingerprint_sha256,
      payload_sha256, status, content_status, reserved_cents DEFAULT 0, estimated_input_tokens,
      max_output_tokens, max_web_search_calls DEFAULT 0, usage_cost_micros, provisional_usage_cost_micros,
      background_usage_floor_micros, posted_billed_cents, confirmed_zero_charge DEFAULT 0,
      usage_json, provisional_usage_json, provider_response_id, provider_model, http_status,
      batch_manifest_json, raw_receipt_json, raw_receipt_sha256, original_body_sha256,
      diagnostic_reason, domain_validation_status, reconciliation_note, cleanup_status,
      created_at, updated_at, finished_at, UNIQUE(endpoint, provider_response_id));
    CREATE TABLE openai_private_payloads (
      attempt_id, stage, raw_bytes, raw_sha256, byte_length, created_at, PRIMARY KEY(attempt_id, stage))`);
  markSchemaCurrent(db, BUDGET_SCHEMA);
}

function transaction(db, operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function blocked(code) {
  throw Object.assign(Error(code), { code, not_dispatched: true });
}

function held(row) {
  return (
    ['in_progress', 'pending_recovery'].includes(row.status) ||
    (row.status === 'rejected' && !row.confirmed_zero_charge && row.usage_cost_micros == null && !(row.posted > 0))
  );
}

function observedMicros(row) {
  if (!held(row) && row.usage_cost_micros != null) return row.usage_cost_micros;
  return Math.max(
    row.usage_cost_micros ?? 0,
    row.provisional_usage_cost_micros ?? 0,
    row.background_usage_floor_micros ?? 0
  );
}

export function verifiedPayload(db, attemptId, stage) {
  const row = db
    .prepare(`SELECT p.raw_bytes, p.raw_sha256, p.byte_length, l.original_body_sha256
    FROM openai_private_payloads p JOIN openai_request_ledger l ON p.attempt_id=l.attempt_id
    WHERE p.attempt_id=? AND p.stage=? AND l.account_scope=?`)
    .get(attemptId, stage, ACCOUNT);
  if (!row) return null;
  const bytes = Buffer.from(row.raw_bytes);
  if (
    bytes.length !== row.byte_length ||
    sha256Hex(bytes) !== row.raw_sha256 ||
    (stage === 'decision_post' && row.original_body_sha256 !== row.raw_sha256)
  )
    throw Error('原始回执校验失败');
  return bytes;
}

export class OpenAiBudgetLedger {
  #owns;
  #billed;

  constructor(store, { testMode = store === ':memory:' } = {}) {
    this.#owns = store === ':memory:';
    this.db = this.#owns ? new DatabaseSync(':memory:') : store.db;
    if (!(this.db instanceof DatabaseSync) || testMode !== !this.db.location()) throw Error('测试仅限内存账本');
    if (!testMode && realpathSync(this.db.location()) !== realpathSync(ledgerFile()))
      throw Error('必须使用主仓共享账本');
    this.testMode = testMode;
    if (!hasCurrentSchema(this.db, BUDGET_SCHEMA)) {
      if (!this.testMode) throw Error('现有共享账本版本不符，未迁库');
      initializeMemory(this.db);
    }
    const legacy = this.db
      .prepare("SELECT 1 FROM pragma_table_info('openai_request_ledger') WHERE name='settled_cents'")
      .get();
    this.#billed = legacy
      ? 'COALESCE(MAX(posted_billed_cents,settled_cents),posted_billed_cents,settled_cents)'
      : 'posted_billed_cents';
  }

  close() {
    if (this.#owns) this.db.close();
  }

  configurePolicy({
    enabled,
    autoRechargeOffConfirmed,
    hardMonthlyLimitConfirmed,
    monthlyLimitCents = MAX_MONTHLY_LIMIT_CENTS,
  }) {
    if (!this.testMode) throw Error('禁止修改共享预算');
    this.db
      .prepare(`INSERT INTO openai_budget_policy(account_scope,enabled,monthly_limit_cents,
      auto_recharge_off_confirmed,hard_monthly_limit_confirmed) VALUES(?,?,?,?,?)`)
      .run(
        ACCOUNT,
        Number(enabled === true),
        monthlyLimitCents,
        Number(autoRechargeOffConfirmed === true),
        Number(hardMonthlyLimitConfirmed === true)
      );
  }

  #policy() {
    return (
      this.db
        .prepare(`SELECT enabled,monthly_limit_cents,auto_recharge_off_confirmed,
      hard_monthly_limit_confirmed,credential_fingerprint_sha256,legacy_reconciled_month_utc,legacy_carryover_cents
      FROM openai_budget_policy WHERE account_scope=?`)
        .get(ACCOUNT) ?? {}
    );
  }

  getMonthlySummary({ monthUtc = currentMonth() } = {}) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthUtc)) throw Error('月份无效');
    const policy = this.#policy();
    const limit = policy.monthly_limit_cents ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_MONTHLY_LIMIT_CENTS)
      blocked('MONTHLY_LIMIT_EXCEEDS_CEILING');
    const carry =
      this.db
        .prepare(`SELECT carryover_cents FROM openai_legacy_carryover
      WHERE account_scope=? AND month_utc=?`)
        .get(ACCOUNT, monthUtc)?.carryover_cents ??
      (policy.legacy_reconciled_month_utc === monthUtc ? policy.legacy_carryover_cents : 0);
    let posted = 0,
      pooled = 0,
      additional = 0,
      unpriced = 0;
    const pending = [],
      previous = [];
    // Read the meters, never the model verdicts. Old attempts remain locked
    // after rollover, but only the selected UTC month consumes its allowance.
    const rows = this.db
      .prepare(`SELECT attempt_id,month_utc,status,confirmed_zero_charge,
      ${this.#billed} AS posted,usage_cost_micros,provisional_usage_cost_micros,background_usage_floor_micros,
      endpoint,model,service_tier,reserved_cents,estimated_input_tokens,max_output_tokens,
      max_web_search_calls,batch_manifest_json FROM openai_request_ledger WHERE account_scope=?
      AND (month_utc=? OR status IN ('in_progress','pending_recovery','rejected'))`)
      .iterate(ACCOUNT, monthUtc);
    for (const row of rows) {
      if (row.status === 'not_submitted') continue;
      const open = held(row);
      if (row.month_utc !== monthUtc) {
        if (open) previous.push(row.attempt_id);
        continue;
      }
      const micros = observedMicros(row);
      const cents = Math.max(row.posted ?? 0, ceilingCents(micros));
      const billed = row.posted > 0 || (row.posted != null && (open || row.status === 'completed'));
      if (billed) posted += cents;
      else pooled += micros;
      if (!open) continue;
      pending.push(row.attempt_id);
      let estimate;
      try {
        estimate = estimateCents(row);
      } catch {
        /* Missing tariff or invalid bounds block admission. */
      }
      if (estimate == null) unpriced++;
      else additional += Math.max(0, estimate * MICROS_PER_CENT - (billed ? cents * MICROS_PER_CENT : micros));
    }
    // Pool unposted micros before rounding, including the part already observed
    // on pending requests. Never count the same bill and reservation twice.
    const committed = carry + posted + ceilingCents(pooled);
    const exposure = unpriced ? null : ceilingCents(pooled + additional) - ceilingCents(pooled);
    return {
      account_scope: ACCOUNT,
      month_utc: monthUtc,
      monthly_limit_cents: limit,
      legacy_carryover_cents: carry,
      effective_committed_cents: committed,
      pending_exposure_cents: exposure,
      remaining_cents: unpriced ? 0 : Math.max(0, limit - committed - exposure),
      active_attempt_count: pending.length,
      unpriced_pending_count: unpriced,
      pending_attempt_ids: pending,
      archived_prior_month_timeouts: previous,
    };
  }

  getAttemptById(id) {
    return this.db
      .prepare(`SELECT attempt_id,logical_request_id,endpoint,model,account_scope,status,provider_response_id,
      origin,api_base_url,credential_fingerprint_sha256,payload_sha256,content_status,reserved_cents,usage_cost_micros,
      provisional_usage_cost_micros,background_usage_floor_micros,${this.#billed} AS posted,confirmed_zero_charge,
      raw_receipt_sha256,original_body_sha256,month_utc FROM openai_request_ledger
      WHERE attempt_id=? AND account_scope=?`)
      .get(id, ACCOUNT);
  }

  getAttemptByLogicalId(id) {
    return this.db
      .prepare(`SELECT attempt_id,logical_request_id,endpoint,model,status,payload_sha256,content_status,
      credential_fingerprint_sha256,origin,api_base_url FROM openai_request_ledger
      WHERE logical_request_id=? AND account_scope=?`)
      .get(id, ACCOUNT);
  }

  #checkCredential(fingerprint, policy) {
    if (!hash.test(fingerprint)) blocked('CREDENTIAL_FINGERPRINT_REQUIRED');
    if (policy.credential_fingerprint_sha256 && policy.credential_fingerprint_sha256 !== fingerprint)
      blocked('CREDENTIAL_SCOPE_MISMATCH');
    const conflict = this.db
      .prepare(`SELECT 1 FROM openai_budget_policy
      WHERE account_scope!=? AND credential_fingerprint_sha256=?
      UNION ALL SELECT 1 FROM openai_request_ledger WHERE ? IS NULL AND credential_fingerprint_sha256 IS NOT NULL AND
      ((account_scope=? AND credential_fingerprint_sha256!=?) OR
       (account_scope!=? AND credential_fingerprint_sha256=?)) LIMIT 1`)
      .get(ACCOUNT, fingerprint, policy.credential_fingerprint_sha256, ACCOUNT, fingerprint, ACCOUNT, fingerprint);
    if (conflict) blocked('CREDENTIAL_SCOPE_MISMATCH');
    if (!policy.credential_fingerprint_sha256)
      this.db
        .prepare(`UPDATE openai_budget_policy SET credential_fingerprint_sha256=?,updated_at=?
        WHERE account_scope=? AND credential_fingerprint_sha256 IS NULL`)
        .run(fingerprint, today(), ACCOUNT);
  }

  reserveBillableRequest(request) {
    const { logicalRequestId, payloadSha256, estimatedInputTokens, maxOutputTokens, authorize } = request;
    const fingerprint = request.credentialFingerprintSha256 ?? (this.testMode ? sha256Hex('fixture') : null);
    if (
      request.endpoint !== DECISIONS ||
      request.model !== DEFAULT_DECISIONS_MODEL ||
      (request.accountScope ?? ACCOUNT) !== ACCOUNT ||
      !/^wf:lean-(use|offer):[0-9a-f]{64}$/.test(logicalRequestId) ||
      !hash.test(payloadSha256) ||
      !Number.isSafeInteger(estimatedInputTokens) ||
      estimatedInputTokens < 1 ||
      !Number.isSafeInteger(maxOutputTokens) ||
      maxOutputTokens < 1 ||
      request.monthUtc != null
    )
      blocked('INVALID_DECISION_REQUEST');
    const cost = estimateCents({
      model: request.model,
      endpoint: DECISIONS,
      service_tier: 'auto',
      estimated_input_tokens: estimatedInputTokens,
      max_output_tokens: maxOutputTokens,
      max_web_search_calls: 0,
      reserved_cents: request.reservedCents ?? 0,
    });

    return transaction(this.db, () => {
      const now = today();
      const month = now.slice(0, 7);
      const policy = this.#policy();
      if (policy.enabled !== 1) blocked('BUDGET_DISABLED');
      if (policy.auto_recharge_off_confirmed !== 1 || policy.hard_monthly_limit_confirmed !== 1)
        blocked('PLATFORM_BILLING_CONTROLS_UNVERIFIED');
      if (this.db.prepare('SELECT 1 FROM openai_request_ledger WHERE logical_request_id=?').get(logicalRequestId))
        blocked('DUPLICATE_LOGICAL_REQUEST');
      if (
        this.db
          .prepare(`SELECT 1 FROM openai_request_ledger WHERE endpoint=? AND payload_sha256=?
        AND status!='not_submitted' LIMIT 1`)
          .get(DECISIONS, payloadSha256)
      )
        blocked('DUPLICATE_PENDING_PAYLOAD');
      // Read old manifest locks without activating any Batch operation.
      if (
        this.db
          .prepare(`SELECT 1 FROM openai_request_ledger l,json_each(l.batch_manifest_json,'$.locked_logical_ids') i
        WHERE l.batch_manifest_json IS NOT NULL AND l.status!='not_submitted' AND i.value=? LIMIT 1`)
          .get(logicalRequestId)
      )
        blocked('DUPLICATE_LOGICAL_REQUEST');
      this.#checkCredential(fingerprint, policy);
      const summary = this.getMonthlySummary({ monthUtc: month });
      if (cost == null || summary.pending_exposure_cents == null || cost > summary.remaining_cents)
        blocked('MONTHLY_BUDGET_EXCEEDED');

      if (!this.testMode) {
        if (process.env.CI || process.env.NODE_TEST_CONTEXT) blocked('OFFLINE_ONLY');
        if (
          this.db
            .prepare(`SELECT 1 FROM surface_pause_state WHERE status!='active'
          UNION ALL SELECT 1 FROM queue_state WHERE status!='active' LIMIT 1`)
            .get()
        )
          blocked('SELECTION_PAUSED');
      }
      if ((!this.testMode || authorize != null) && authorize?.() !== true) blocked('NOT_AUTHORIZED');
      if (currentMonth() !== month) blocked('UTC_MONTH_CHANGED');
      const id = randomUUID();
      this.db
        .prepare(`INSERT INTO openai_request_ledger(attempt_id, logical_request_id, account_scope, month_utc,
        endpoint, model, service_tier, origin, api_base_url, credential_fingerprint_sha256, payload_sha256,
        status, reserved_cents, estimated_input_tokens, max_output_tokens, cleanup_status, created_at, updated_at)
        VALUES(?,?,?,?,?,?,'auto',?,?,?,?,'in_progress',?,?,?,'not_requested',?,?)`)
        .run(
          id,
          logicalRequestId,
          ACCOUNT,
          month,
          DECISIONS,
          request.model,
          ORIGIN,
          ORIGIN,
          fingerprint,
          payloadSha256,
          cost,
          estimatedInputTokens,
          maxOutputTokens,
          now,
          now
        );
      return this.getAttemptById(id);
    });
  }

  // Keep a remote ID even if inspecting or saving the private receipt later fails.
  recordProviderResponseId(id, providerId) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,127}$/.test(providerId)) throw Error('响应编号无效');
    sanitizeWorkflowEvidence(providerId, 'providerId');
    const result = this.db
      .prepare(`UPDATE openai_request_ledger SET provider_response_id=?,updated_at=?
      WHERE account_scope=? AND attempt_id=? AND endpoint=? AND status='in_progress'
      AND provider_response_id IS NULL`)
      .run(providerId, today(), ACCOUNT, id, DECISIONS);
    if (result.changes !== 1) throw Error('已有响应或记录不可写');
  }

  markPendingRecovery(id) {
    this.db
      .prepare(`UPDATE openai_request_ledger SET status='pending_recovery',updated_at=?
      WHERE account_scope=? AND attempt_id=? AND endpoint=? AND status='in_progress'`)
      .run(today(), ACCOUNT, id, DECISIONS);
  }

  recordDecision(id, { status, contentStatus, response, bytes, originalHash, httpStatus, usage, micros }) {
    return transaction(this.db, () => {
      const now = today();
      const receipt = response == null ? null : canonicalJson(response);
      const usageJson = usage == null ? null : canonicalJson(usage);
      const pending = status === 'pending_recovery';
      if (bytes) {
        if (sha256Hex(bytes) !== originalHash) throw Error('回执原件摘要不符');
        this.db
          .prepare(`INSERT INTO openai_private_payloads(attempt_id,stage,raw_bytes,raw_sha256,byte_length,created_at)
          VALUES(?,'decision_post',?,?,?,?)`)
          .run(id, bytes, originalHash, bytes.length, now);
      }
      const saved = this.db
        .prepare(`UPDATE openai_request_ledger SET status=?,content_status=?,http_status=?,
        raw_receipt_json=?,raw_receipt_sha256=?,original_body_sha256=?,provider_model=?,
        usage_cost_micros=?,usage_json=?,provisional_usage_cost_micros=?,provisional_usage_json=?,
        updated_at=?,finished_at=? WHERE account_scope=? AND attempt_id=? AND status='in_progress' AND endpoint=?`)
        .run(
          status,
          contentStatus,
          httpStatus,
          receipt,
          receipt && sha256Hex(receipt),
          originalHash,
          response?.model ?? null,
          pending ? null : micros,
          pending ? null : usageJson,
          pending ? micros : null,
          pending ? usageJson : null,
          now,
          pending ? null : now,
          ACCOUNT,
          id,
          DECISIONS
        );
      if (saved.changes !== 1) throw Error('请求已结算或不可写');
      return this.getAttemptById(id);
    });
  }

  // Explicit evidence for one held attempt. Reconciliation never sends, deletes,
  // resets the original identity or turns a payment into a usable decision.
  reconcileAttempt(
    id,
    { matchedPayloadSha256, status, note, postedBilledCents, confirmedZeroCharge = false, authorize }
  ) {
    return transaction(this.db, () => {
      const row = this.getAttemptById(id);
      if (
        !row ||
        !held(row) ||
        matchedPayloadSha256 !== row.payload_sha256 ||
        !hash.test(matchedPayloadSha256) ||
        !nonemptyStr(note) ||
        !['failed_known', 'completed'].includes(status)
      )
        throw Error('对账依据或身份不符');
      if (!this.testMode && (process.env.CI || process.env.NODE_TEST_CONTEXT || authorize?.(id) !== true))
        blocked('NOT_AUTHORIZED');
      if (
        !Number.isSafeInteger(postedBilledCents) ||
        postedBilledCents < Math.max(0, row.posted ?? 0, ceilingCents(observedMicros(row))) ||
        (postedBilledCents === 0) !== confirmedZeroCharge ||
        (confirmedZeroCharge && status !== 'failed_known')
      )
        throw Error('缺少有效金额或与已知账务冲突');
      const now = today();
      this.db
        .prepare(`UPDATE openai_request_ledger SET status=?,posted_billed_cents=?,confirmed_zero_charge=?,
        reconciliation_note=?,updated_at=?,finished_at=? WHERE attempt_id=? AND account_scope=?`)
        .run(
          status,
          postedBilledCents,
          Number(confirmedZeroCharge),
          sanitizeWorkflowEvidence(note, 'note'),
          now,
          now,
          id,
          ACCOUNT
        );
      return this.getAttemptById(id);
    });
  }
}
