import { sanitizeDiagnosticText, scrubLocalUserPaths } from './contracts.mjs';
import { evaluateGate0CategoryBoundary } from './price-band.mjs';
import { canonicalJson, sha256Hex } from './store.mjs';
import {
  OpenAiAmbiguousOutcomeError,
  SCHEMA_VERSION as EVIDENCE_REVIEW_SCHEMA_VERSION,
  stage1DecisionBuilders, previousPeerTriageRequest,
  build1688SearchRankingDecisionsRequests, buildArchived1688SearchRankingDecisionsRequests,
  buildArchivedSupplier1688RankingRequests, parse1688SearchRankingDecisionsResponses,
  parseStage1DecisionsResponses,
  ARCHIVED_WORKFLOW_RESPONSES_TASKS, prepareWorkflowTaskRequest,
  executeIdempotentTask,
  parseWorkflowTaskResult,
  freezeEvidenceReviewPacket,
  isEvidenceReviewStale,
  validateEvidenceReviewOutput,
  stageAndHashReviewAttachments,
} from './openai/index.mjs';
import { verifySavedCodexReceipt } from './receipt-verifier.mjs';
import { workflowProgressDiagnostic } from './openai/background.mjs';
import { legacyLunaTriageId, workflowLogicalRequestId, workflowScope } from './openai/idempotent-executor.mjs';
import { workflowFactDigest } from './adapters/task-receipt.mjs';

function answeredPage(requests, answers) {
  const ids = new Set(answers?.map(a => a.name ?? a.id ?? a.question_id));
  return requests.find(req => req && req.questions.length === ids.size && req.questions.every(q => ids.has(q.id)));
}

/** Both the foreground loop and the CLI produce the same verifiable Decisions packets. */
export async function runSelectionDecision(task, input, { client, policy = {}, images = [], detail = 'high',
  maxFactories, readSpend, beforeDispatch, recordAttempt } = {}) {
  const accountScope = policy.accountScope ?? client.defaultAccountScope;
  const receipts = [];
  const bytes = images.map(uri => Buffer.from(uri.slice(uri.indexOf(',') + 1), 'base64'));
  const sheets = images.length > 1 ? { contactSheetDataUrls: images } : { contactSheetDataUrl: images[0] ?? null };
  const targetSpec = input.target_spec ?? input.form_spec;
  const dispatch = async (request, archived, index, legacy, replayOnly = false) => {
    beforeDispatch?.();
    const response = await executeIdempotentTask({ client, task, input, request, archivedRequests: archived,
      policy: replayOnly ? { ...policy, cacheOnly: true } : policy, legacyIds: legacy ? [legacy + '-chunk-' + (index + 1)] : [] });
    if (replayOnly && response.status === 'pending_evidence') return response;
    if (response.attempt_id) recordAttempt?.(response.attempt_id);
    const receipt = readSpend?.(response.attempt_id) ?? { attempt_id: response.attempt_id, logical_request_id: response.logical_request_id,
      status: response.status, content_status: response.content_status, provider_response_id: response.provider_response_id };
    receipts.push({ ...receipt, reused_from_ledger: response.reused_from_ledger === true });
    return response;
  };
  let result;
  if (task === 'luna-triage') {
    const candidates = (Array.isArray(input) ? input : input.listings ?? input.candidates ?? input.items).map((row, i) => ({
      ...row, candidate_id: row.candidate_id ?? row.asin ?? row.id,
      ...(images.length && { tile_index: row.tile_index ?? row.idx ?? i % 16 + 1 }) }));
    const legacy = legacyLunaTriageId({ accountScope, candidates, input, sheetBytes: bytes, detail });
    const ledger = policy.ledger ?? client.ledger;
    const scope = policy.accountScope ?? policy.account_scope ?? client.defaultAccountScope;
    const savedPage = (request, i) => {
      const id = workflowLogicalRequestId(task, input, request, scope);
      if (ledger.getAttemptByLogicalId(id, { accountScope: scope })) return true;
      // Old CLI IDs identify the wave and page number, not their boundaries.
      const prior = ledger.getAttemptByLogicalId(legacy + '-chunk-' + (i + 1), { accountScope: scope });
      return prior && (!prior.raw_receipt?.answers || Boolean(answeredPage([request], prior.raw_receipt.answers)));
    };
    result = await runOptionalStage12LunaTriage({ candidates, ...sheets, targetSpec, imageDetail: detail, gate0Config: input.gate0_options,
      enabled: true, savedPage, decisionExecutor: (req, i, oldest, split, replayOnly) =>
        dispatch(req, [oldest, split, () => previousPeerTriageRequest(req)].filter(Boolean), i, legacy, replayOnly) });
  } else if (task === 'luna-1688-rank') {
    const offers = input.offers ?? input.items ?? input.listings;
    const params = { offers, targetSpec, ...sheets, offersPerSheet: input.offers_per_sheet, imageDetail: detail };
    const requests = build1688SearchRankingDecisionsRequests(params);
    const archives = [buildArchived1688SearchRankingDecisionsRequests(params), buildArchivedSupplier1688RankingRequests(params)];
    if (!images.length) archives.push(buildArchivedSupplier1688RankingRequests(params, { metadataOnly: true }));
    const legacy = images.length > 1 ? null : 'luna-1688-' + sha256Hex(canonicalJson([accountScope, offers, targetSpec,
      bytes.length ? sha256Hex(bytes[0]) : null, detail])).slice(0, 32);
    const responses = [], used = [];
    for (const [i, request] of requests.entries()) {
      const older = archives.filter(group => group.length === requests.length).map(group => group[i]);
      const response = await dispatch(request, older, i, legacy);
      if (response.status !== 'completed' || (response.usable === false && response.content_status !== 'refused')) {
        result = { status: response.status, reason: response.reason ?? response.status, candidate_eliminated: false,
          comparable_offers_exhausted: false };
        break;
      }
      const ids = new Set((response.decisions ?? response.answers).map(ans => ans.name ?? ans.id ?? ans.question_id));
      used.push([request, ...older].find(req => req.questions.length === ids.size && req.questions.every(q => ids.has(q.id))) ?? request);
      responses.push(response);
    }
    result ??= { ...parse1688SearchRankingDecisionsResponses(offers, responses, { requests: used, ...sheets,
      searchPages: input.search_pages, maxFactoriesToOpen: maxFactories }), target_scope: workflowScope(input), request_count: requests.length };
  } else throw new TypeError('Unknown Decisions task ' + task);
  return { ...result, receipts };
}

function isPendingRecoveryOpenAiError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.code === 'ACCOUNT_FENCED_PENDING_RECOVERY') return false;
  if (err instanceof OpenAiAmbiguousOutcomeError) return true;
  return err.status === 'pending_recovery' || err.code === 'PENDING_RECOVERY';
}

function isAccountFencedPreDispatchError(err) {
  return Boolean(err && typeof err === 'object' && err.code === 'ACCOUNT_FENCED_PENDING_RECOVERY');
}

function assertStrictOptionalBoolean(value, label, defaultValue = false) {
  if (value === undefined) return defaultValue;
  if (typeof value !== 'boolean') {
    const err = new TypeError(`${label} must be a boolean (received ${typeof value}).`);
    err.code = 'INVALID_BOOLEAN_OPTION';
    err.not_dispatched = true;
    throw err;
  }
  return value;
}

// Every page has already been admitted against its frozen questions and tiles.
// Fold counts once, retaining the public items/results alias and refusal semantics.
function combineTriagePages(pages, expected) {
  if (pages.length === 1) return pages[0];
  const items = pages.flatMap(page => page.items);
  // Old and current metadata pages can be valid separately but omit or repeat rows together.
  if (items.length !== expected.length || items.some((row, i) => row.candidate_id !== expected[i].candidate_id.trim())) {
    throw new TypeError('Decisions pages must cover the original candidate list once and in order.');
  }
  const summary = { ...pages[0].summary };
  for (const key of Object.keys(summary)) {
    summary[key] = key === 'all_refused'
      ? pages.every(page => page.all_refused)
      : pages.reduce((total, page) => total + page.summary[key], 0);
  }
  return { items, results: items, all_refused: summary.all_refused, summary };
}
/**
 * Optional Stage 1–2 `gpt-6-luna` `/v1/decisions` visual & Gate-0 peer triage helper.
 * Preserves deterministic `evaluateGate0CategoryBoundary` (`Product-P3`) and degrades
 * gracefully to `status: 'unavailable'` when `enabled === false`, offline, or given invalid optional inputs.
 */
export async function runOptionalStage12LunaTriage({
  candidates,
  targetSpec = null,
  contactSheetDataUrl = null,
  contactSheetDataUrls = null,
  imageDetail = 'high',
  prohibitedThreshold = 0.7,
  gate0Config = {},
  enabled = false,
  client = null,
  policy = {},
  decisionExecutor = null,
  savedPage = null,
  beforeDispatchGuard = null,
} = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new TypeError('runOptionalStage12LunaTriage requires a nonempty candidates array.');
  }
  const frozenCandidates = structuredClone(candidates);
  const frozenGate0Config = gate0Config && typeof gate0Config === 'object' ? structuredClone(gate0Config) : {};
  const deterministicGate0 = frozenCandidates.map((cand, idx) => ({
    candidate_id: String(cand?.candidate_id ?? cand?.asin ?? cand?.id ?? `cand_${idx + 1}`),
    gate0: evaluateGate0CategoryBoundary(cand ?? {}, frozenGate0Config),
  }));

  let requests = [];
  const completedChunks = [];
  const outcome = fields => ({
    status: 'unavailable', execution_status: 'not_submitted',
    request_count: requests.length, completed_chunks: completedChunks,
    deterministic_gate0: deterministicGate0, triage: null, ...fields,
  });

  let isEnabled;
  try {
    isEnabled = assertStrictOptionalBoolean(enabled, 'enabled', false);
    if (typeof prohibitedThreshold !== 'number' || !Number.isFinite(prohibitedThreshold) || prohibitedThreshold <= 0 || prohibitedThreshold >= 1) {
      const err = new RangeError('prohibitedThreshold must be a finite number strictly between 0 and 1.');
      err.code = 'INVALID_PROHIBITED_THRESHOLD';
      err.not_dispatched = true;
      throw err;
    }
  } catch (optErr) {
    return outcome({
      error_code: optErr?.code ?? 'INVALID_OPTION',
      reason: sanitizeDiagnosticText(String(optErr?.message || optErr)),
    });
  }

  let archivedRequests = [];
  let archivedSplit = [];
  let replayOnly = false;
  try {
    const builders = stage1DecisionBuilders({
      candidates: frozenCandidates, targetSpec, contactSheetDataUrl, contactSheetDataUrls: contactSheetDataUrls || null, imageDetail,
    });
    requests = builders.current();
    if (isEnabled) {
      try {
        archivedRequests = builders.combined();
        archivedSplit = builders.split();
      } catch {
        archivedRequests = [];
      }
      // Gate 0 binds the entire metadata wave to one set of questions. Even a
      // later saved page can overlap the first new one. Never buy an old layout.
      if (savedPage && decisionExecutor && requests.length > 1 && !contactSheetDataUrl && !contactSheetDataUrls) {
        const savedLayouts = [archivedSplit, archivedRequests].filter(pages => pages.some(savedPage));
        if (savedLayouts.length) {
          requests = [requests, ...savedLayouts].find(pages => pages.every(savedPage)) ?? savedLayouts[0];
          archivedRequests = [];
          archivedSplit = [];
          replayOnly = true;
        }
      }
    }
  } catch (admErr) {
    return outcome({
      error_code: admErr?.code ?? 'ADMISSION_ERROR',
      reason: sanitizeDiagnosticText(String(admErr?.message || admErr)),
    });
  }

  if (isEnabled !== true) {
    return outcome({ reason: 'Stage 1–2 Luna Decisions triage is disabled (enabled=false).' });
  }

  if (typeof decisionExecutor !== 'function' && (!client || typeof client.createDecision !== 'function')) {
    return outcome({ reason: 'No OpenAiClient or decisionExecutor supplied for Stage 1–2 Luna Decisions triage.' });
  }

  let activeChunkIdx = 0;
  let activeLogicalId = null;
  try {
    const pages = [];
    for (let i = 0; i < requests.length; i++) {
      activeChunkIdx = i;
      const baseId = policy?.logicalRequestId ? `${policy.logicalRequestId}-chunk-${i + 1}` : undefined;
      activeLogicalId = baseId ?? null;
      if (typeof beforeDispatchGuard === 'function') {
        const guardRes = await beforeDispatchGuard(i);
        if (guardRes && guardRes.allowed === false) {
          return outcome({
            execution_status: completedChunks.length > 0 ? 'partial_aborted_by_guard' : 'not_submitted',
            error_code: guardRes.status ?? 'DISPATCH_GUARD_BLOCKED',
            reason: sanitizeDiagnosticText(String(guardRes.reason || 'Live form guard blocked Stage 1–2 Luna dispatch.')),
          });
        }
      }
      const chunkPolicy = baseId ? { ...policy, logicalRequestId: baseId } : policy;
      const archivedReq = archivedRequests.length === requests.length ? archivedRequests[i] : null;
      const splitReq = archivedSplit.length === requests.length ? archivedSplit[i] : null;
      const resp = typeof decisionExecutor === 'function'
        ? await decisionExecutor(requests[i], i, archivedReq, splitReq, replayOnly)
        : await client.createDecision(requests[i], chunkPolicy);
      if (replayOnly && resp?.status === 'pending_evidence') {
        return outcome({
          execution_status: completedChunks.length ? 'partial_completed' : 'not_submitted',
          reason: '初筛回执不足以覆盖同一版本的全部候选，已停止跨版本补发。',
        });
      }
      if (resp?.status === 'pending_recovery') {
        const currentChunk = {
          chunk_index: i,
          attempt_id: resp.attempt_id ?? null,
          logical_request_id: resp.logical_request_id ?? baseId ?? null,
          provider_response_id: resp.provider_response_id ?? resp.response_id ?? resp.id ?? null,
          content_status: resp.content_status ?? null,
        };
        return outcome({
          status: 'pending_recovery',
          execution_status: 'pending_recovery',
          attempt_id: currentChunk.attempt_id,
          logical_request_id: currentChunk.logical_request_id,
          provider_response_id: currentChunk.provider_response_id,
          current_chunk: currentChunk,
          reason: sanitizeDiagnosticText('POST /v1/decisions response requires recovery/reconciliation.'),
        });
      }
      const chunkRec = {
        chunk_index: i,
        attempt_id: resp?.attempt_id ?? null,
        logical_request_id: resp?.logical_request_id ?? baseId ?? null,
        provider_response_id: resp?.provider_response_id ?? resp?.response_id ?? resp?.id ?? null,
        content_status: resp?.content_status ?? 'usable',
      };
      completedChunks.push(chunkRec);
      // P1-12: Reject invalid/incomplete responses immediately, while letting `refused` chunks pass into
      // `parseStage1DecisionsResponses` so safe per-candidate `'unknown'` / `'unclear_needs_zoom'` mappings are preserved!
      const isRefusalOnlyChunk = resp?.content_status === 'refused';
      if (
        resp &&
        !isRefusalOnlyChunk &&
        (resp.usable === false || (typeof resp.content_status === 'string' && resp.content_status !== 'usable'))
      ) {
        return outcome({
          execution_status: resp.status ?? 'completed',
          content_status: resp.content_status ?? 'invalid',
          attempt_id: resp.attempt_id ?? null,
          provider_response_id: chunkRec.provider_response_id,
          current_chunk: chunkRec,
          reason: sanitizeDiagnosticText(
            `POST /v1/decisions chunk ${i + 1} returned unusable content_status=${resp.content_status ?? 'invalid'}.`,
          ),
        });
      }
      const ansList = resp?.answers ?? resp?.decisions ?? resp?.response?.answers ?? resp?.response?.decisions;
      const sent = answeredPage([requests[i], splitReq, archivedReq], ansList) ?? requests[i];
      // Admit each page before another dispatch, including a restored answer.
      const page = parseStage1DecisionsResponses(frozenCandidates, [resp], {
        prohibitedThreshold, gate0Config: frozenGate0Config, requests: [sent],
        contactSheetDataUrl, contactSheetDataUrls: contactSheetDataUrls || null,
      });
      if (i + 1 < requests.length && page.items.some(item => item.visual_refused)) {
        throw new Error('Missing visual decision on page ' + (i + 1));
      }
      pages.push(page);
    }

    const triage = combineTriagePages(pages, deterministicGate0);
    const anyRefusedChunk = completedChunks.some(c => c.content_status === 'refused');
    if (triage?.all_refused === true || (anyRefusedChunk && triage?.summary?.refusal_count === frozenCandidates.length * 2)) {
      return outcome({
        execution_status: 'completed', content_status: 'refused', triage,
        reason: 'All Stage 1–2 Luna Decisions questions were refused by the model.',
      });
    }
    return outcome({ status: 'ready', execution_status: 'completed', content_status: 'usable', reason: null, triage });
  } catch (err) {
    const currentChunk = {
      chunk_index: activeChunkIdx,
      attempt_id: err?.attempt_id ?? completedChunks[activeChunkIdx]?.attempt_id ?? null,
      logical_request_id: err?.logical_request_id ?? completedChunks[activeChunkIdx]?.logical_request_id ?? activeLogicalId,
      provider_response_id: err?.provider_response_id ?? err?.response_id ?? completedChunks[activeChunkIdx]?.provider_response_id ?? null,
    };
    if (isAccountFencedPreDispatchError(err)) {
      return outcome({
        execution_status: completedChunks.length > 0 ? 'partial_completed' : 'not_submitted',
        error_code: err.code,
        blocking_attempt_id: err.blocking_attempt_id ?? err.attempt_id ?? null,
        current_chunk: currentChunk,
        reason: sanitizeDiagnosticText(String(err?.message || 'Account fenced by prior pending_recovery attempt.')),
      });
    }
    const pendingRec = isPendingRecoveryOpenAiError(err);
    return outcome({
      status: pendingRec ? 'pending_recovery' : 'unavailable',
      execution_status: pendingRec
        ? 'pending_recovery'
        : (err?.not_dispatched ? (completedChunks.length > 0 ? 'partial_completed' : 'not_submitted') : 'failed_known'),
      error_code: err?.code ?? null,
      attempt_id: currentChunk.attempt_id,
      logical_request_id: currentChunk.logical_request_id,
      provider_response_id: currentChunk.provider_response_id,
      blocking_attempt_id: err?.blocking_attempt_id ?? null,
      current_chunk: currentChunk,
      reason: sanitizeDiagnosticText(String(err?.message || 'Stage 1–2 Luna triage unavailable.')),
    });
  }
}

/**
 * Optional `gpt-6.1-terra` (`effort: 'xhigh'`) `/v1/responses` structured workflow task runner.
 * Validates inputs & builds strict Structured Output wire payloads offline first; degrades
 * gracefully to `unavailable` or `pending_recovery` without paid auto-repair.
 */
export async function runOptionalTerraWorkflowTask(taskName, taskInput, {
  enabled = false,
  client = null,
  policy = {},
  responseExecutor = null,
  requestOptions = {},
} = {}) {
  let isEnabled = false;
  try {
    isEnabled = assertStrictOptionalBoolean(enabled, 'enabled', false);
  } catch (boolErr) {
    return {
      status: 'unavailable',
      execution_status: 'not_submitted',
      content_status: null,
      task: taskName,
      error_code: boolErr?.code ?? 'INVALID_BOOLEAN_OPTION',
      request: null,
      result: null,
      reason: sanitizeDiagnosticText(String(boolErr?.message || boolErr)),
    };
  }

  let prepared;
  let builtRequest;
  try {
    prepared = prepareWorkflowTaskRequest(taskName, taskInput, requestOptions);
    builtRequest = prepared.request;
    if (prepared.task === 'rights-prescreen') {
      const background = policy?.background ?? requestOptions.background ?? true;
      builtRequest.background = assertStrictOptionalBoolean(background, 'background');
    }
  } catch (admErr) {
    return {
      status: 'unavailable',
      execution_status: 'not_submitted',
      content_status: null,
      task: taskName,
      error_code: admErr?.code ?? 'ADMISSION_ERROR',
      request: null,
      result: null,
      reason: sanitizeDiagnosticText(String(admErr?.message || admErr)),
    };
  }

  if (!isEnabled && !(client && policy?.cacheOnly === true)) {
    return {
      status: 'unavailable',
      execution_status: 'not_submitted',
      content_status: null,
      task: taskName,
      request: builtRequest,
      result: null,
      reason: `Terra "${taskName}" enhancement is disabled (enabled=false).`,
    };
  }

  if (policy?.cacheOnly === true) responseExecutor = null;
  if (typeof responseExecutor !== 'function' && (!client || typeof client.createResponse !== 'function')) {
    return {
      status: 'unavailable',
      execution_status: 'not_submitted',
      content_status: null,
      task: taskName,
      request: builtRequest,
      result: null,
      reason: `No OpenAiClient or responseExecutor supplied for Terra "${taskName}".`,
    };
  }

  const sourceInputSha = sha256Hex(canonicalJson(taskInput));
  let resp;
  try {
    if (Object.hasOwn(ARCHIVED_WORKFLOW_RESPONSES_TASKS, prepared.task)) {
      if (!client?.ledger && !policy.ledger) throw new TypeError('This archived task requires an existing receipt.');
      policy = { ...policy, cacheOnly: true };
      responseExecutor = null;
    }
    resp = typeof responseExecutor === 'function'
      ? await responseExecutor(builtRequest)
      : await executeIdempotentTask({
        ...prepared, client, policy, recoveryAttemptId: policy.recoveryAttemptId,
      });
  } catch (err) {
    if (isAccountFencedPreDispatchError(err)) {
      return {
        status: 'unavailable',
        execution_status: 'not_submitted',
        content_status: null,
        task: taskName,
        error_code: err.code,
        blocking_attempt_id: err.blocking_attempt_id ?? err.attempt_id ?? null,
        ...workflowProgressDiagnostic(err),
        result: null,
        reason: sanitizeDiagnosticText(String(err?.message || `Account fenced prior to Terra "${taskName}" dispatch.`)),
      };
    }
    const pendingRec = isPendingRecoveryOpenAiError(err);
    return {
      status: pendingRec ? 'pending_recovery' : 'unavailable',
      execution_status: pendingRec ? 'pending_recovery' : (err?.status === 'rejected' ? 'rejected' : (err?.not_dispatched ? 'not_submitted' : 'failed_known')),
      content_status: null,
      task: taskName,
      error_code: err?.code ?? null,
      attempt_id: err?.attempt_id ?? null,
      blocking_attempt_id: err?.blocking_attempt_id ?? null,
      ...workflowProgressDiagnostic(err),
      result: null,
      reason: sanitizeDiagnosticText(String(err?.message || `Terra "${taskName}" call failed.`)),
    };
  }

  if (resp?.status === 'pending_recovery') {
    return {
      status: 'pending_recovery',
      execution_status: 'pending_recovery',
      content_status: resp.content_status ?? null,
      task: taskName,
      attempt_id: resp.attempt_id ?? null,
      ...workflowProgressDiagnostic(resp),
      result: null,
      reason: sanitizeDiagnosticText('OpenAI /v1/responses attempt is pending recovery.'),
    };
  }

  if (resp && (resp.usable === false || (typeof resp.content_status === 'string' && resp.content_status !== 'usable'))) {
    return {
      status: 'unavailable',
      execution_status: resp.status ?? 'completed',
      content_status: resp.content_status ?? 'invalid',
      task: taskName,
      attempt_id: resp.attempt_id ?? null,
      usage_cost_micros: resp.usage_cost_micros ?? null,
      ...workflowProgressDiagnostic(resp),
      result: null,
      reason: sanitizeDiagnosticText(
        resp.refusal || resp.incomplete_details?.reason || resp.reason || `OpenAI response unusable (content_status=${resp.content_status ?? 'invalid'}).`,
      ),
    };
  }

  try {
    const accountScope = policy.accountScope ?? policy.account_scope ?? client?.defaultAccountScope ?? 'openai-default';
    const requestId = resp.logical_request_id ?? workflowLogicalRequestId(prepared.task, prepared.input, builtRequest, accountScope);
    const archived = prepared.usesArchivedInput(requestId, accountScope);
    const source = archived ? prepared.archivedInput() : prepared.input;
    const parsed = parseWorkflowTaskResult(taskName, resp, source, { archived });
    return {
      status: 'ready',
      execution_status: 'completed',
      content_status: 'usable',
      task: taskName,
      workflow_request_id: requestId,
      account_scope: accountScope,
      workflow_fact_sha256: workflowFactDigest({
        task: prepared.task, accountScope, inputSha256: sourceInputSha, requestId, model: builtRequest.model, result: parsed,
      }),
      model: builtRequest.model,
      attempt_id: resp?.attempt_id ?? null,
      usage_cost_micros: resp?.usage_cost_micros ?? null,
      ...workflowProgressDiagnostic(resp),
      result: parsed,
      reused_from_ledger: resp?.reused_from_ledger === true,
      reason: null,
    };
  } catch (parseErr) {
    return {
      status: 'unavailable',
      execution_status: resp?.status ?? 'completed',
      content_status: 'invalid',
      task: taskName,
      error_code: 'WORKFLOW_TASK_VALIDATION_FAILED',
      attempt_id: resp?.attempt_id ?? null,
      usage_cost_micros: resp?.usage_cost_micros ?? null,
      ...workflowProgressDiagnostic(resp),
      result: null,
      reason: sanitizeDiagnosticText(String(parseErr?.message || parseErr)),
    };
  }
}

export function runOptionalFactoryInquiryChecklist(input, options = {}) {
  return runOptionalTerraWorkflowTask('factory-inquiry-1688', input, options);
}

export function doesReviewPacketMatchDbFormSpec(packet, formRow) {
  if (!packet || typeof packet !== 'object' || !formRow || typeof formRow !== 'object') {
    return { matches: true, reason: null, pktQty: null, dbQty: null, pktMaterial: null, dbMaterial: null, pktDeclaredSha: null };
  }
  const pktDeclaredSha = typeof packet?.form_spec_sha256 === 'string' && packet.form_spec_sha256.trim()
    ? packet.form_spec_sha256.trim()
    : (typeof packet?.candidate?.form_spec_sha256 === 'string' && packet.candidate.form_spec_sha256.trim()
      ? packet.candidate.form_spec_sha256.trim()
      : (typeof packet?.candidate?.spec_sha256 === 'string' && packet.candidate.spec_sha256.trim()
        ? packet.candidate.spec_sha256.trim()
        : null));
  const dbSpecSha = typeof formRow.spec_sha256 === 'string' && formRow.spec_sha256.trim()
    ? formRow.spec_sha256.trim()
    : null;

  const specObj = packet?.candidate?.saleable_spec ??
    packet?.candidate?.saleable_specification ??
    packet?.candidate?.spec ??
    packet?.candidate?.saleable_set_composition ??
    (packet?.subjects?.length === 1 ? packet.subjects[0]?.spec : null) ??
    null;

  const extractComponentMap = val => {
    const arr = Array.isArray(val) ? val : (Array.isArray(val?.components) ? val.components : null);
    if (!arr || arr.length === 0) return null;
    const m = new Map();
    for (const it of arr) {
      if (!it || typeof it !== 'object') continue;
      const cid = String(it.component_id ?? it.id ?? it.name ?? '').trim().toLowerCase();
      if (!cid) continue;
      const q = Number(it.qty_per_saleable_set ?? it.qty ?? it.pcs ?? 1) || 1;
      m.set(cid, (m.get(cid) ?? 0) + q);
    }
    return m.size > 0 ? m : null;
  };

  const extractStructuredPieceCount = val => {
    if (Array.isArray(val) && val.length > 0) {
      const sum = val.reduce((acc, it) => acc + (Number(it?.qty_per_saleable_set ?? it?.qty ?? it?.pcs ?? 0) || 0), 0);
      return sum > 0 ? sum : null;
    }
    if (Array.isArray(val?.components) && val.components.length > 0) {
      const sum = val.components.reduce((acc, it) => acc + (Number(it?.qty_per_saleable_set ?? it?.qty ?? it?.pcs ?? 0) || 0), 0);
      return sum > 0 ? sum : null;
    }
    if (val && typeof val === 'object') {
      for (const k of ['pack_piece_count', 'pcs', 'pieces', 'pieces_per_set', 'qty', 'qty_per_saleable_set']) {
        const num = Number(val[k]);
        if (Number.isFinite(num) && num > 0) return num;
      }
    }
    return null;
  };

  const pktQty = extractStructuredPieceCount(specObj) ?? extractStructuredPieceCount(packet?.candidate);
  const rawPktMat = (specObj && typeof specObj === 'object' ? (specObj.material ?? specObj.grade_or_material ?? specObj.grade) : null) ??
    packet?.candidate?.grade_or_material ??
    packet?.candidate?.material ??
    null;
  const pktMaterial = typeof rawPktMat === 'string' && rawPktMat.trim() ? rawPktMat.trim().toLowerCase() : null;
  const pktComponents = extractComponentMap(specObj);

  let comp = formRow.saleable_set_composition ?? null;
  if (!comp && typeof formRow.saleable_set_composition_json === 'string') {
    try { comp = JSON.parse(formRow.saleable_set_composition_json); } catch { comp = null; }
  }
  const dbQty = extractStructuredPieceCount(comp) ?? extractStructuredPieceCount(formRow);
  const rawDbMat = formRow.grade_or_material ??
    (comp && typeof comp === 'object' ? (comp.grade_or_material ?? comp.material) : null) ??
    null;
  const dbMaterial = typeof rawDbMat === 'string' && rawDbMat.trim() ? rawDbMat.trim().toLowerCase() : null;
  const dbComponents = extractComponentMap(comp);

  if (pktDeclaredSha && dbSpecSha && pktDeclaredSha !== dbSpecSha) {
    return { matches: false, reason: 'declared_spec_sha256_mismatch', pktQty, dbQty, pktMaterial, dbMaterial, pktDeclaredSha };
  }
  if (pktQty !== null && dbQty !== null && pktQty !== dbQty) {
    return { matches: false, reason: 'piece_count_mismatch', pktQty, dbQty, pktMaterial, dbMaterial, pktDeclaredSha };
  }
  if (dbComponents && pktComponents) {
    if (dbComponents.size !== pktComponents.size) {
      return { matches: false, reason: 'component_composition_mismatch', pktQty, dbQty, pktMaterial, dbMaterial, pktDeclaredSha };
    }
    for (const [cid, qty] of dbComponents.entries()) {
      if (pktComponents.get(cid) !== qty) {
        return { matches: false, reason: 'component_composition_mismatch', pktQty, dbQty, pktMaterial, dbMaterial, pktDeclaredSha };
      }
    }
    return { matches: true, reason: null, pktQty, dbQty, pktMaterial, dbMaterial, pktDeclaredSha };
  }
  if (dbComponents && !pktComponents && !(dbComponents.size === 1 && dbQty === 1 && pktQty === 1) &&
      (!pktDeclaredSha || pktDeclaredSha !== dbSpecSha)) {
    return { matches: false, reason: 'missing_components_for_component_bound_form', pktQty, dbQty, pktMaterial, dbMaterial, pktDeclaredSha };
  }
  // When form_spec_sha256 matches dbSpecSha, material equivalence is already cryptographically bound by specificationSha256
  // (preventing false rejects on "304 stainless steel" vs "sus304"). Only fall back to literal material check on unbound legacy packets.
  if ((!pktDeclaredSha || pktDeclaredSha !== dbSpecSha) && dbMaterial !== null) {
    if (pktMaterial !== null && pktMaterial !== dbMaterial) {
      return { matches: false, reason: 'material_mismatch', pktQty, dbQty, pktMaterial, dbMaterial, pktDeclaredSha };
    }
    if (pktMaterial === null) {
      return { matches: false, reason: 'missing_material_for_material_bound_form', pktQty, dbQty, pktMaterial, dbMaterial, pktDeclaredSha };
    }
  }
  return { matches: true, reason: null, pktQty, dbQty, pktMaterial, dbMaterial, pktDeclaredSha };
}

export function attachCandidateEvidenceReview(
  candidate,
  reviewEnvelope,
  currentFrozenPacket = null,
  {
    formSpecSha256 = null,
    attachmentSha256s = null,
    currentImagePaths = null,
    expectedPacketSubjectId = null,
    receiptStoreDir = null,
    allowTestDoubleReceipt = false,
  } = {},
) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new TypeError('candidate must be an object.');
  }
  if (!reviewEnvelope || typeof reviewEnvelope !== 'object' || Array.isArray(reviewEnvelope)) {
    return null;
  }

  const expectedCandId = typeof (candidate.id ?? candidate.candidate_id) === 'string' && String(candidate.id ?? candidate.candidate_id).trim()
    ? String(candidate.id ?? candidate.candidate_id).trim()
    : null;
  const expectedSpecSha = typeof (formSpecSha256 ?? candidate.spec_sha256) === 'string' && String(formSpecSha256 ?? candidate.spec_sha256).trim()
    ? String(formSpecSha256 ?? candidate.spec_sha256).trim()
    : null;

  function unavailable(executionStatus, reason, status = 'unavailable') {
    const marker = {
      status, execution_status: executionStatus, validated_envelope: false, review: null,
      candidate_id: expectedCandId, form_spec_sha256: expectedSpecSha,
      reason: sanitizeDiagnosticText(String(reason)).slice(0, 512),
    };
    candidate.evidence_review = marker;
    return marker;
  }
  if (!reviewEnvelope.review && !reviewEnvelope.subjects && reviewEnvelope.status !== 'ready') {
    const pending = ['pending_recovery', 'in_progress', 'recovering', 'unknown'].includes(reviewEnvelope.status);
    return pending ? unavailable('pending_recovery', 'Evidence review is pending recovery.', 'pending_recovery')
      : unavailable('not_submitted', 'No verified evidence review is available.');
  }
  if (!currentFrozenPacket) return unavailable('unvalidated_envelope_rejected', 'Missing the current evidence review packet.');
  if (!expectedCandId) return unavailable('missing_candidate_binding', 'Missing candidate ID.');
  let effectiveAttachmentShas = attachmentSha256s;
  if (effectiveAttachmentShas === null && Array.isArray(currentImagePaths)) {
    try {
      effectiveAttachmentShas = stageAndHashReviewAttachments(currentImagePaths).attachmentSha256s;
    } catch (error) {
      return unavailable('attachment_read_failed', error.message);
    }
  }
  let frozen;
  try {
    frozen = freezeEvidenceReviewPacket(currentFrozenPacket);
  } catch (error) {
    return unavailable('invalid_packet', error.message);
  }
  const requiredPacketSubId = expectedPacketSubjectId ?? expectedCandId;
  const packetSubjectAligned = !requiredPacketSubId || frozen.candidate?.subject_id === requiredPacketSubId;
  const boundAttShas = Array.isArray(reviewEnvelope.attachment_sha256s) ? reviewEnvelope.attachment_sha256s : [];
  // P1-07: Enforce equality even when effectiveAttachmentShas is an explicit empty list `[]`!
  const explicitAttListMismatch = Array.isArray(effectiveAttachmentShas) && (
    boundAttShas.length !== effectiveAttachmentShas.length ||
    boundAttShas.some((h, idx) => h !== effectiveAttachmentShas[idx])
  );

  if (
    !packetSubjectAligned ||
    explicitAttListMismatch ||
    (reviewEnvelope.candidate_id && expectedCandId && reviewEnvelope.candidate_id !== expectedCandId) ||
    (reviewEnvelope.form_spec_sha256 && expectedSpecSha && reviewEnvelope.form_spec_sha256 !== expectedSpecSha) ||
    isEvidenceReviewStale(reviewEnvelope, frozen, effectiveAttachmentShas)
  ) {
    return unavailable('stale_packet_mismatch', 'The review no longer matches the current packet, attachments or specification.');
  }

  // The signed original contains every citation even when a historical public
  // envelope collapsed multiple private source paths to the same placeholder.
  const receiptCheck = verifySavedCodexReceipt(reviewEnvelope, {
    receiptStoreDir,
    allowTestDouble: allowTestDoubleReceipt === true,
    expectedCandidateId: expectedCandId,
    expectedFormSpecSha256: expectedSpecSha,
    expectedPacketSha256: frozen.packet_sha256,
    expectedAttachmentSha256s: Array.isArray(effectiveAttachmentShas) ? effectiveAttachmentShas : boundAttShas,
  });
  if (!receiptCheck.verified) return unavailable('unverified_execution_provenance', receiptCheck.reason);

  let validated;
  try {
    validated = scrubLocalUserPaths(validateEvidenceReviewOutput(frozen, receiptCheck.raw_review));
  } catch (error) {
    return unavailable('invalid_review_payload', error.message);
  }

  const boundEnvelope = {
    status: 'ready',
    execution_status: 'completed',
    content_status: 'usable',
    validated_envelope: true,
    execution_provenance: receiptCheck.execution_provenance,
    receipt_sha256: receiptCheck.receipt_sha256,
    private_receipt_ref: `codex-receipt:${receiptCheck.receipt_sha256}`,
    ...(typeof reviewEnvelope.raw_output_sha256 === 'string' ? { raw_output_sha256: reviewEnvelope.raw_output_sha256 } : {}),
    schema_version: EVIDENCE_REVIEW_SCHEMA_VERSION,
    review_id: frozen.review_id,
    packet_sha256: frozen.packet_sha256,
    ...(frozen.economics_sha256 ? { economics_sha256: frozen.economics_sha256 } : {}),
    attachment_sha256s: [...receiptCheck.attachment_sha256s],
    candidate_id: expectedCandId,
    ...(expectedSpecSha ? { form_spec_sha256: expectedSpecSha } : {}),
    reviewer_label: receiptCheck.reviewer_label,
    model: receiptCheck.model,
    effective_model: receiptCheck.effective_model,
    reasoning_effort: receiptCheck.reasoning_effort,
    disposition_counts: validated.disposition_counts,
    review: validated.review,
    subjects: validated.subjects,
    answers: validated.answers,
    contradictions: validated.contradictions,
    gaps: validated.gaps,
    conclusion: validated.conclusion,
    reason: null,
  };
  candidate.evidence_review = boundEnvelope;
  return boundEnvelope;
}
