import { canonicalJson, sha256Hex } from '../utils/objects.mjs';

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

// Transport switches, output files and polling intervals do not create a new
// business request. Arrays in the wire body retain their order (e.g. image tiles).
export function workflowLogicalRequestId(task, input, request, accountScope = 'openai-default') {
  const target = input?.target_spec ?? input?.form_spec;
  const scope = {
    wave_id: input?.wave_id,
    form_id: input?.form_id ?? input?.candidate_id ?? target?.form_id,
    spec_version: input?.spec_version ?? input?.target_spec_version ?? target?.spec_version,
    spec_sha256: input?.spec_sha256 ?? target?.spec_sha256,
  };
  const { background, ...content } = request;
  if (Array.isArray(content.input)) content.input = content.input.map(normalizedUserContent);
  return 'wf:' + task + ':' + sha256Hex(canonicalJson([accountScope, scope, content]));
}

function existingOutcome(row, client, request, policy) {
  const ref = {
    attempt_id: row.attempt_id,
    logical_request_id: row.logical_request_id,
    provider_response_id: row.provider_response_id,
  };
  if (row.status === 'completed' && ['usable', 'refused'].includes(row.content_status)) {
    return client.replayWorkflowReceipt(row.attempt_id, request, policy);
  }
  if (!['in_progress', 'pending_recovery'].includes(row.status)) {
    return { ...ref, status: row.status, usable: false, content_status: row.content_status ?? 'invalid' };
  }
  // The Decisions create contract has no supported GET-by-decision-ID route.
  // A queued or ambiguously billed decision stays bound to its original attempt.
  if (!row.provider_response_id || row.endpoint === '/v1/decisions') {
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
  client, task, input, request, policy = {}, legacyIds = [], recoveryAttemptId = null,
}) {
  const ledger = client.ledger;
  const accountScope = policy.accountScope ?? client.defaultAccountScope;
  const logicalRequestId = workflowLogicalRequestId(task, input, request, accountScope);
  const knownIds = [logicalRequestId, ...legacyIds];
  if (recoveryAttemptId) {
    const bound = ledger.getAttemptById(recoveryAttemptId, { accountScope });
    if (!bound || !knownIds.includes(bound.logical_request_id)) throw new TypeError('原请求与此任务输入不匹配，无法恢复。');
    return existingOutcome(bound, client, request, policy);
  }
  for (const id of knownIds) {
    const prior = ledger.getAttemptByLogicalId(id, { accountScope });
    if (prior) return existingOutcome(prior, client, request, policy);
  }
  const dispatchPolicy = { ...policy, accountScope, logicalRequestId, maxRetries: 0 };
  try {
    return Array.isArray(request.questions)
      ? await client.createDecision(request, dispatchPolicy)
      : await client.createResponse(request, dispatchPolicy);
  } catch (error) {
    // Two workers can both see no row before one wins the SQLite reservation.
    if (!['DUPLICATE_LOGICAL_REQUEST', 'PAYLOAD_HASH_MISMATCH'].includes(error.code)) throw error;
    const winner = ledger.getAttemptByLogicalId(logicalRequestId, { accountScope });
    if (!winner) throw error;
    return existingOutcome(winner, client, request, policy);
  }
}

// Reserve in the existing api_request_ledger. Only an allowed reservation can
// dispatch. Reusing a withheld result requires its referenced local artifact.
export function reserveExternalLookup(store, spec) {
  if (!['sellersprite', 'sif'].includes(spec.provider)) throw new TypeError('Expected SellerSprite or SIF.');
  const reservation = store.reserveRequestAttempt({ ...spec, reuse_completed: true });
  if (reservation.reused && reservation.payload == null) {
    const reason = reservation.raw_artifact_path ? 'local_artifact_required' : 'completed_payload_unavailable';
    return { ...reservation, reused: false, reason };
  }
  return reservation;
}
