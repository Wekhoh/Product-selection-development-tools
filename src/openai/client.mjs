import { readFileSync } from 'node:fs';
import { containsRawEmail, containsSecretToken, sanitizeWorkflowEvidence } from '../contracts.mjs';
import { sha256Hex } from '../utils/objects.mjs';
import { OpenAiBudgetLedger, ACCOUNT, DECISIONS, ORIGIN } from './budget-ledger.mjs';
import { decisionAnswers, decisionBounds } from './decision-answers.mjs';
import { canonicalModel, DEFAULT_DECISIONS_MODEL, usageCostMicros } from './pricing.mjs';
import { workflowLogicalRequestId, payloadHash } from './idempotent-executor.mjs';

function credential(path) {
  try {
    const raw = readFileSync(path, 'utf8').trim();
    const record = raw.startsWith('{') ? JSON.parse(raw) : { api_key: raw };
    const token = (record.api_key ?? record.apiKey ?? record.OPENAI_API_KEY).trim();
    if (token && !/[\s\0]/.test(token)) return token;
  } catch {
    /* Do not expose a path or any part of the credential. */
  }
  throw Error('无法读取已授权的 OpenAI 凭据');
}

function checkPrivate(value, key) {
  if (JSON.stringify(value).includes(key) || containsRawEmail(value) || containsSecretToken(value))
    throw Error('请求或回执含未脱敏信息');
  sanitizeWorkflowEvidence(value, 'OpenAI');
}

async function responseBytes(response) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 16 * 1024 * 1024) throw Error('回执超限');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function inspectDecision(response, questions, httpStatus) {
  const usage = response.usage ?? response.error?.usage ?? null;
  let micros = null;
  try {
    micros = usageCostMicros(response.model || DEFAULT_DECISIONS_MODEL, response.service_tier, usage);
  } catch {
    /* Keep the estimate for missing or incompatible meters. */
  }
  const result = { status: 'pending_recovery', contentStatus: 'invalid', usage, micros };
  const state = response.status ?? 'completed';
  if (
    httpStatus < 200 ||
    httpStatus >= 300 ||
    !['completed', 'failed', 'cancelled', 'incomplete'].includes(state) ||
    canonicalModel(response.model) !== DEFAULT_DECISIONS_MODEL ||
    micros == null ||
    !response.usage
  )
    return result;
  if (response.error || state === 'failed' || state === 'cancelled') {
    if (micros > 0) result.status = 'failed_known';
    return result;
  }
  result.status = 'completed';
  if (state === 'incomplete' || response.incomplete_details) result.contentStatus = 'incomplete';
  else {
    try {
      result.contentStatus = decisionAnswers(response, questions).status;
    } catch {
      /* A malformed answer can still have a verified charge. */
    }
  }
  return result;
}

export class OpenAiClient {
  #fetch;
  #key;

  constructor({ ledger, credentialFile, testMode = false, fetchImpl, testKey = 'synthetic_nonproduction_credential' }) {
    if (!(ledger instanceof OpenAiBudgetLedger) || ledger.testMode !== testMode)
      throw Error('必须使用符合当前运行方式的共享账本');
    this.ledger = ledger;
    if (testMode) {
      if (typeof fetchImpl !== 'function' || fetchImpl === globalThis.fetch || credentialFile)
        throw Error('内存测试只能使用模拟传输');
      this.#key = testKey;
      this.#fetch = fetchImpl;
    } else {
      if (process.env.CI || process.env.NODE_TEST_CONTEXT || fetchImpl || !credentialFile)
        throw Error('禁用真实 OpenAI HTTP');
      this.#key = credential(credentialFile);
      this.#fetch = globalThis.fetch;
    }
  }

  async #send(path, signal, body) {
    const headers = { Authorization: 'Bearer ' + this.#key };
    if (body) headers['Content-Type'] = 'application/json';
    const timeout = AbortSignal.timeout(480_000);
    const reply = await this.#fetch(ORIGIN + path, {
      method: body ? 'POST' : 'GET',
      body,
      headers,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const bytes = await responseBytes(reply);
    const originalHash = sha256Hex(bytes);
    let response = null;
    try {
      const data = JSON.parse(bytes.toString('utf8'));
      checkPrivate(data, this.#key);
      response = data;
    } catch {
      /* Keep only the original digest if the bytes cannot safely be stored. */
    }
    return { httpStatus: reply.status, response, bytes: response ? bytes : null, originalHash };
  }

  async createDecision(request, policy) {
    const { task, input, logicalRequestId, accountScope = ACCOUNT, authorize, signal } = policy;
    if (
      (policy.maxRetries ?? 0) !== 0 ||
      policy.cacheOnly ||
      logicalRequestId !== workflowLogicalRequestId(task, input, request, accountScope)
    )
      throw Error('Luna 请求身份或重试设置不符');
    const bounds = decisionBounds(task, input, request);
    checkPrivate(request, this.#key);
    const body = JSON.stringify(request);
    signal?.throwIfAborted();
    const row = this.ledger.reserveBillableRequest({
      ...bounds,
      endpoint: DECISIONS,
      model: DEFAULT_DECISIONS_MODEL,
      accountScope,
      logicalRequestId,
      payloadSha256: payloadHash(request),
      credentialFingerprintSha256: sha256Hex(this.#key),
      authorize,
    });
    try {
      policy.onReserved?.(row.attempt_id);
      const receipt = await this.#send(DECISIONS, signal, body);
      const { response, httpStatus } = receipt;
      if (response?.id != null) this.ledger.recordProviderResponseId(row.attempt_id, response.id);
      const outcome = inspectDecision(response ?? {}, request.questions, httpStatus);
      const saved = this.ledger.recordDecision(row.attempt_id, { ...receipt, ...outcome });
      if (saved.status === 'pending_recovery') throw Error('账务待核');
      return saved;
    } catch {
      this.ledger.markPendingRecovery(row.attempt_id);
      throw Object.assign(Error('Luna 请求未确认，保留原占用，禁止重发'), {
        code: 'PENDING_RECOVERY',
        attempt_id: row.attempt_id,
      });
    }
  }

  // A single read under the original connection. No POST, polling loop,
  // request mutation or release. The operator reconciles only on evidence.
  async recoverPendingResponse(attemptId, { authorize, signal } = {}) {
    const row = this.ledger.getAttemptById(attemptId);
    const id = row?.provider_response_id;
    if (
      row?.endpoint !== '/v1/responses' ||
      !['pending_recovery', 'in_progress'].includes(row.status) ||
      !/^resp_[a-zA-Z0-9_-]+$/.test(id) ||
      row.origin !== ORIGIN ||
      row.api_base_url !== ORIGIN ||
      row.credential_fingerprint_sha256 !== sha256Hex(this.#key)
    )
      throw Error('原请求没有可核的响应身份和连接');
    if (!this.ledger.testMode && (process.env.CI || process.env.NODE_TEST_CONTEXT || authorize?.(attemptId) !== true))
      throw Error('缺原请求查询授权');
    let readback;
    try {
      readback = await this.#send('/v1/responses/' + id, signal);
    } catch {
      throw Error('原请求查询未完成，保留占用');
    }
    const { httpStatus, response, originalHash } = readback;
    if (httpStatus !== 200 || response?.id !== id || canonicalModel(response.model) !== canonicalModel(row.model))
      throw Error('未能确认原请求，保留占用');
    return { attempt_id: attemptId, payload_sha256: row.payload_sha256, response, original_body_sha256: originalHash };
  }
}
