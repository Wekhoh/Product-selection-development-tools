import { canonicalJson, sha256Hex } from '../utils/objects.mjs';
import { reuseReservedProviderLookup } from '../provider-lookups.mjs';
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
  const ids = [];
  for (const background of [false, true]) {
    for (const cleanup of [false, true]) {
      ids.push('cli-task-' + sha256Hex(canonicalJson([accountScope, task, legacyRequest, background, cleanup])));
    }
  }
  return ids;
}

export function legacyLunaTriageId({ accountScope = 'openai-default', candidates, input, sheetBytes, detail }) {
  if (sheetBytes.length > 1) return null;
  return 'cli-triage-' + sha256Hex(canonicalJson([accountScope, candidates, input.target_spec ?? null,
    sheetBytes.length ? sha256Hex(sheetBytes[0]) : null, detail, input.gate0_options ?? {}]));
}

export function workflowCandidateRequestIds({
  task,
  input,
  request,
  archivedRequests = [],
  legacyIds = [],
  accountScope = 'openai-default',
}) {
  const logicalRequestId = workflowLogicalRequestId(task, input, request, accountScope);
  const seen = new Set();
  const entries = [];
  const pushEntry = (id, boundRequest, isArchived) => {
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) return;
    seen.add(id);
    entries.push({ id, request: boundRequest, isArchived });
  };

  pushEntry(logicalRequestId, request, false);

  const resolvedArchived = [];
  for (const candidate of archivedRequests ?? []) {
    let archReq = null;
    try {
      archReq = typeof candidate === 'function' ? candidate(input) : candidate;
    } catch {
      archReq = null;
    }
    if (archReq && typeof archReq === 'object') {
      resolvedArchived.push(archReq);
      pushEntry(workflowLogicalRequestId(task, input, archReq, accountScope), archReq, true);
      for (const legId of legacyResponseRequestIds(task, input, archReq, accountScope)) {
        pushEntry(legId, archReq, true);
      }
    }
  }

  if (Array.isArray(legacyIds) && legacyIds.length > 0) {
    const fallbackArchRequest = resolvedArchived[0] ?? request;
    for (const item of legacyIds) {
      if (!item) continue;
      if (typeof item === 'object' && typeof item.id === 'string') {
        const itemReq = item.request ?? fallbackArchRequest;
        if (Array.isArray(itemReq?.questions) || legacyWireBindsWorkflow(input, itemReq)) {
          pushEntry(item.id, itemReq, true);
        }
      } else if (typeof item === 'string') {
        if (Array.isArray(fallbackArchRequest?.questions) || legacyWireBindsWorkflow(input, fallbackArchRequest)) {
          pushEntry(item, fallbackArchRequest, resolvedArchived.length > 0);
        }
      }
    }
  }

  for (const legId of legacyResponseRequestIds(task, input, request, accountScope)) {
    pushEntry(legId, request, false);
  }

  return {
    logicalRequestId,
    entries,
    knownIds: entries.map(entry => entry.id),
  };
}

export function findWorkflowAttempt({
  ledger,
  accountScope,
  task,
  input,
  request,
  archivedRequests = [],
  legacyIds = [],
  recoveryAttemptId = null,
  recoveryBatchId = null,
  recoveryCustomId = null,
}) {
  const { logicalRequestId, entries, knownIds } = workflowCandidateRequestIds({
    task,
    input,
    request,
    archivedRequests,
    legacyIds,
    accountScope,
  });

  if (recoveryAttemptId) {
    const prior = ledger.getAttemptById(recoveryAttemptId, { accountScope });
    const matched = prior ? entries.find(entry => entry.id === prior.logical_request_id) : null;
    if (!prior || !matched) {
      throw new TypeError('原请求与此任务输入不匹配，无法恢复。');
    }
    return {
      logicalRequestId,
      prior,
      matchedRequest: matched.request,
      isArchivedMatch: matched.isArchived,
      batchMatch: null,
    };
  }

  for (const entry of entries) {
    const prior = ledger.getAttemptByLogicalId(entry.id, { accountScope });
    if (prior) {
      return {
        logicalRequestId,
        prior,
        matchedRequest: entry.request,
        isArchivedMatch: entry.isArchived,
        batchMatch: null,
      };
    }
  }

  if (typeof ledger?.findBatchLineAttemptByWorkflowId === 'function') {
    const batchMatch = ledger.findBatchLineAttemptByWorkflowId(knownIds, {
      accountScope,
      batchId: recoveryBatchId,
      customId: recoveryCustomId,
    });
    if (batchMatch) {
      const matched = entries.find(entry => entry.id === batchMatch.matchedLogicalRequestId) ?? entries[0];
      return {
        logicalRequestId,
        prior: batchMatch.batchAttempt,
        matchedRequest: matched.request,
        isArchivedMatch: matched.isArchived,
        batchMatch,
      };
    }
  }

  return {
    logicalRequestId,
    prior: null,
    matchedRequest: request,
    isArchivedMatch: false,
    batchMatch: null,
  };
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
  const recoveryPolicy = { ...policy, readOnlyRecovery: true, deleteAfterPersist: false, attemptId: row.attempt_id };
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
  return reuseReservedProviderLookup(store, reservation, spec.artifact_base_dir);
}
