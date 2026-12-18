import { createHash } from 'node:crypto';
import { canonicalJson, sha256Hex } from '../utils/objects.mjs';
import { verifiedCachedLookup } from '../provider-lookups.mjs';
import { spApiObservationSpec, validateSpApiCall } from '../provider-guards.mjs';

function normalizedUserContent(message) {
  if (message?.role !== 'user' || !Array.isArray(message.content)) return message;
  const content = message.content.map(part => {
    if (part.type !== 'input_text' || typeof part.text !== 'string') return part;
    const first = part.text.trimStart()[0];
    if (first !== '{' && first !== '[') return part;
    try {
      return { ...part, text: canonicalJson(JSON.parse(part.text)) };
    } catch {
      // Some builders append a verbatim source excerpt after a JSON header.
      return part;
    }
  });
  return { ...message, content };
}

export function workflowScope(input) {
  const target = input?.target_spec ?? input?.form_spec ?? input?.form;
  return {
    wave_id: input?.wave_id,
    form_id: input?.form_id ?? input?.candidate_id ?? target?.form_id,
    spec_version: input?.spec_version ?? input?.target_spec_version ?? target?.spec_version,
    spec_sha256: input?.spec_sha256 ?? input?.target_spec_sha256 ?? input?.form_spec_sha256 ?? target?.spec_sha256,
  };
}

export function acceptsUnversionedWorkflow(input) {
  const { spec_version, spec_sha256 } = workflowScope(input);
  return (spec_version == null || spec_version === 1) && spec_sha256 == null;
}

// A legacy wire-only id is also conclusive when the original user payload
// explicitly identifies this revision. Only the subject can attest its scope.
export function legacyWireBindsWorkflow(input, request) {
  if (acceptsUnversionedWorkflow(input)) return true;
  const wanted = workflowScope(input);
  const messages = Array.isArray(request?.input) ? request.input : [];
  return messages.some(message => message.role === 'user' && Array.isArray(message.content) &&
    message.content.some(part => {
      let payload = part.type === 'input_json' ? part.data : null;
      if (part.type === 'input_text') {
        try { payload = JSON.parse(part.text); } catch { return false; }
      }
      if (!payload) return false;
      const bound = workflowScope(payload);
      return bound.form_id === wanted.form_id && bound.spec_version === wanted.spec_version &&
        bound.spec_sha256 === wanted.spec_sha256;
    }));
}

export function sameWorkflowScope(first, second) {
  return canonicalJson(workflowScope(first)) === canonicalJson(workflowScope(second));
}

export function batchNeverDispatched(row, manifest = row?.batch_manifest) {
  return Boolean(row && ['rejected', 'failed_known'].includes(row.status) &&
    (row.confirmed_zero_charge === true || row.confirmed_zero_charge === 1) &&
    !row.provider_response_id && !manifest?.batch_post_sha256);
}

// Transport switches do not create a new business request. Wire arrays
// retain their order because changing image tiles changes the question.
export function workflowLogicalRequestId(task, input, request, accountScope = 'openai-default') {
  const { background, ...content } = request;
  if (content.service_tier === 'default') delete content.service_tier;
  if (!Array.isArray(content.questions)) delete content.prompt_cache_options;
  if (Array.isArray(content.input)) content.input = content.input.map(normalizedUserContent);
  return 'wf:' + task + ':' + sha256Hex(canonicalJson([accountScope, workflowScope(input), content]));
}

export function legacyResponseRequestIds(task, input, request, accountScope = 'openai-default') {
  if (Array.isArray(request.questions) || !legacyWireBindsWorkflow(input, request)) return [];
  const { background: transportBackground, ...legacyRequest } = request;
  if (legacyRequest.service_tier === 'default') delete legacyRequest.service_tier;
  if (task === 'rights-prescreen') legacyRequest.background = true;
  // The four old CLI IDs differ only in their final [background, cleanup] flags.
  // Hash the common JSON (including the images) once, leaving the array open.
  const prefix = createHash('sha256').update(canonicalJson([accountScope, task, legacyRequest]).slice(0, -1));
  return ['false,false', 'false,true', 'true,false', 'true,true'].map(flags =>
    'cli-task-' + prefix.copy().update(',' + flags + ']').digest('hex'));
}

export function legacyLunaTriageId({ accountScope = 'openai-default', candidates, input, sheetBytes, detail }) {
  if (sheetBytes.length > 1) return null;
  return 'cli-triage-' + sha256Hex(canonicalJson([accountScope, candidates, input.target_spec ?? null,
    sheetBytes.length ? sha256Hex(sheetBytes[0]) : null, detail, input.gate0_options ?? {}]));
}

// Check the current request first. Historical prompts can include the same
// large contact sheets, so construct them only while looking for an older ID.
function* requestVersions({ task, input, request, archivedRequests, legacyIds, accountScope }) {
  yield { id: workflowLogicalRequestId(task, input, request, accountScope), request, isArchived: false };

  let firstArchive;
  for (const candidate of archivedRequests ?? []) {
    let prior;
    try { prior = typeof candidate === 'function' ? candidate(input) : candidate; }
    catch { continue; } // Some past contracts cannot represent the current evidence.
    if (!prior || typeof prior !== 'object') continue;
    firstArchive ??= prior;
    yield { id: workflowLogicalRequestId(task, input, prior, accountScope), request: prior, isArchived: true };
    for (const id of legacyResponseRequestIds(task, input, prior, accountScope)) {
      yield { id, request: prior, isArchived: true };
    }
  }
  for (const alias of Array.isArray(legacyIds) ? legacyIds : []) {
    const named = typeof alias?.id === 'string';
    const id = named ? alias.id : alias;
    if (typeof id !== 'string' || !id.trim()) continue;
    const bound = (named ? alias.request : null) ?? firstArchive ?? request;
    if (Array.isArray(bound.questions) || legacyWireBindsWorkflow(input, bound)) {
      yield { id, request: bound, isArchived: named || Boolean(firstArchive) };
    }
  }
  for (const id of legacyResponseRequestIds(task, input, request, accountScope)) {
    yield { id, request, isArchived: false };
  }
}

function* distinctRequests(options) {
  const seen = new Set();
  for (const version of requestVersions(options)) {
    if (seen.has(version.id)) continue;
    seen.add(version.id);
    yield version;
  }
}

export function workflowCandidateRequestIds(options) {
  const entries = [...distinctRequests(options)];
  return { logicalRequestId: entries[0].id, entries, knownIds: entries.map(entry => entry.id) };
}

export function findWorkflowAttempt({ ledger, recoveryAttemptId, recoveryBatchId = null, recoveryCustomId = null, ...options }) {
  const { accountScope } = options;
  const batchOnly = recoveryBatchId !== null || recoveryCustomId !== null;
  if (batchOnly && [recoveryBatchId, recoveryCustomId].some(id => id !== null && !id.trim())) {
    throw new TypeError('指定的 Batch 批次或行号不能为空。');
  }
  const recovery = recoveryAttemptId && ledger.getAttemptById(recoveryAttemptId, { accountScope });
  const entries = new Map();
  let current;
  const result = (prior, matched, batchMatch = null) => ({
    logicalRequestId: current.id, prior, matchedRequest: matched.request, isArchivedMatch: matched.isArchived, batchMatch,
  });
  for (const entry of distinctRequests(options)) {
    current ??= entry;
    entries.set(entry.id, entry);
    if (batchOnly) continue;
    if (recoveryAttemptId) {
      if (recovery?.logical_request_id === entry.id) return result(recovery, entry);
    } else {
      const prior = ledger.getAttemptByLogicalId(entry.id, { accountScope });
      if (prior) return result(prior, entry);
    }
  }
  if (recoveryAttemptId && !batchOnly) throw new TypeError('原请求与此任务输入不匹配，无法恢复。');

  const batch = ledger.findBatchLineAttemptByWorkflowId?.([...entries.keys()], {
    accountScope, batchId: recoveryBatchId, customId: recoveryCustomId,
  });
  if (!batch && !batchOnly) return result(null, current);
  // An explicit recovery miss must not fall through to a new submission.
  const matched = entries.get(batch?.matchedLogicalRequestId);
  if (!matched || (recoveryAttemptId && recovery?.attempt_id !== batch.batchAttempt.attempt_id)) {
    throw new TypeError('未找到与此任务输入匹配的指定 Batch 记录，已停止恢复。');
  }
  return result(batch.batchAttempt, matched, batch);
}

function existingOutcome(row, client, request, policy, batchMatch = null) {
  const ref = {
    attempt_id: row.attempt_id,
    logical_request_id: row.logical_request_id,
    provider_response_id: row.provider_response_id,
    billing_status: row.billing_status ?? row.status,
  };
  if (row.domain_validation_status === 'invalid') {
    return {
      ...ref,
      status: row.status,
      usable: false,
      content_status: 'invalid',
      domain_validation_status: 'invalid',
      domain_validation_error: row.domain_validation_error ?? null,
      reused_from_ledger: true,
    };
  }
  if (batchMatch && typeof client?.recoverWorkflowBatchLine === 'function') {
    return client.recoverWorkflowBatchLine(batchMatch.batchAttempt, batchMatch.customId, request, policy);
  }
  if (row.status === 'completed' && ['usable', 'refused'].includes(row.content_status)) {
    return client.replayWorkflowReceipt(row.attempt_id, request, policy);
  }
  if (!['in_progress', 'pending_recovery'].includes(row.status)) {
    return { ...ref, status: row.status, usable: false, content_status: row.content_status ?? 'invalid' };
  }
  // The Decisions create contract has no supported GET-by-decision-ID route.
  // A queued or ambiguously billed decision stays bound to its original attempt.
  if (policy.cacheOnly || !row.provider_response_id || row.endpoint === '/v1/decisions') {
    return {
      ...ref,
      status: 'pending_recovery',
      usable: false,
      fenced: true,
      reason: row.provider_response_id ? 'decision_requires_reconciliation' : 'missing_provider_response_id',
    };
  }
  const recoveryPolicy = { ...policy, attemptId: row.attempt_id };
  if (row.background_mode) return client.pollBackgroundResponse(recoveryPolicy);
  return client.recoverPendingResponse(row.attempt_id, recoveryPolicy).then(recovery =>
    recovery.response ?? { ...ref, status: recovery.status, usable: false, fenced: recovery.fenced });
}

export async function executeIdempotentTask({
  client,
  task,
  input,
  request,
  archivedRequests = [],
  validateOutput = null,
  policy = {},
  legacyIds = [],
  recoveryAttemptId = null,
  recoveryBatchId = null,
  recoveryCustomId = null,
}) {
  const ledger = policy.ledger ?? client.ledger;
  const accountScope = policy.accountScope ?? policy.account_scope ?? client.defaultAccountScope;
  const recordDomainCheck = (outcome) => {
    if (typeof validateOutput !== 'function' || !outcome?.usable) return outcome;
    const targetAttemptId = outcome.attempt_id ?? null;
    try {
      const parsed = validateOutput(outcome);
      if (targetAttemptId && !ledger.readOnly && typeof ledger?.recordDomainValidationOutcome === 'function') {
        ledger.recordDomainValidationOutcome(targetAttemptId, { valid: true, accountScope });
      }
      return { ...outcome, domain_validation_status: 'valid', parsed_workflow_output: parsed };
    } catch (err) {
      if (targetAttemptId && !ledger.readOnly && typeof ledger?.recordDomainValidationOutcome === 'function') {
        ledger.recordDomainValidationOutcome(targetAttemptId, {
          valid: false,
          reason: err?.message ?? String(err),
          accountScope,
        });
      }
      throw err;
    }
  };

  const { logicalRequestId, prior, matchedRequest, batchMatch } = findWorkflowAttempt({
    ledger,
    accountScope,
    task,
    input,
    request,
    archivedRequests,
    legacyIds,
    recoveryAttemptId,
    recoveryBatchId,
    recoveryCustomId,
  });
  if (prior) {
    const resolved = await existingOutcome(prior, client, matchingQuestions(prior, matchedRequest, [request, ...archivedRequests]), policy, batchMatch);
    return recordDomainCheck(resolved);
  }
  if (policy.cacheOnly) return { status: 'pending_evidence', usable: false, reason: '缺少此输入的已付回执。' };
  const dispatchPolicy = { ...policy, accountScope, logicalRequestId, maxRetries: 0 };
  try {
    const created = Array.isArray(request.questions)
      ? await client.createDecision(request, dispatchPolicy)
      : await client.createResponse(request, dispatchPolicy);
    return recordDomainCheck(created);
  } catch (error) {
    // Two workers can both see no row before one wins the SQLite reservation.
    if (!['DUPLICATE_LOGICAL_REQUEST', 'PAYLOAD_HASH_MISMATCH'].includes(error.code)) throw error;
    const raceHit = findWorkflowAttempt({
      ledger,
      accountScope,
      task,
      input,
      request,
      archivedRequests,
      legacyIds,
    });
    if (!raceHit.prior) throw error;
    const resolved = await existingOutcome(raceHit.prior, client, raceHit.matchedRequest, policy, raceHit.batchMatch);
    return recordDomainCheck(resolved);
  }
}

function matchingQuestions(row, matched, requests) {
  if (row.endpoint !== '/v1/decisions' || !row.raw_receipt?.answers || !matched?.questions) return matched;
  const ids = new Set(row.raw_receipt.answers.map(ans => ans.name ?? ans.id));
  return [matched, ...requests].find(req => req?.questions?.length === ids.size && req.questions.every(q => ids.has(q.id))) ?? matched;
}

// Reserve in the existing api_request_ledger. Only an allowed reservation can
// dispatch. Reusing a withheld result requires its referenced local artifact.
export function reserveExternalLookup(store, spec) {
  if (!['sellersprite', 'sif', 'sp_api', 'sp-api', 'exa'].includes(spec.provider)) throw new TypeError('Unknown external lookup provider.');
  if (spec.provider === 'sp_api' || spec.provider === 'sp-api') validateSpApiCall(spec.tool_name, spec.params, { throwOnError: true });
  const reservation = store.reserveRequestAttempt({ ...spApiObservationSpec(spec), reuse_completed: true });
  return verifiedCachedLookup(reservation, spec.artifact_base_dir);
}
