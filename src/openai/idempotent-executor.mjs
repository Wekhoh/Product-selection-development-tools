import { canonicalJson, sha256Hex } from '../utils/objects.mjs';
import { ACCOUNT, DECISIONS } from './budget-ledger.mjs';
import { DEFAULT_DECISIONS_MODEL } from './pricing.mjs';

export function workflowLogicalRequestId(task, input, request, accountScope = ACCOUNT) {
  if (
    !['lean-use', 'lean-offer'].includes(task) ||
    accountScope !== ACCOUNT ||
    request.model !== DEFAULT_DECISIONS_MODEL
  )
    throw Error('非授权 Luna 任务');
  const { form_id, spec_version, spec_sha256 } = input;
  const scope = { form_id, spec_version, spec_sha256 };
  return 'wf:' + task + ':' + sha256Hex(canonicalJson([ACCOUNT, scope, request]));
}

export const payloadHash = (request) => sha256Hex(DECISIONS + '\n' + JSON.stringify(request));

export async function executeIdempotentTask({ client, task, input, request, logicalRequestId, policy = {} }) {
  const id = workflowLogicalRequestId(task, input, request, policy.accountScope);
  if (logicalRequestId != null && logicalRequestId !== id) throw Error('Luna 请求身份不符');
  const lookup = () => client.ledger.getAttemptByLogicalId(id);
  let prior = lookup();
  if (!prior) {
    if (policy.cacheOnly) return { status: 'pending_evidence' };
    try {
      return await client.createDecision(request, { ...policy, task, input, logicalRequestId: id });
    } catch (error) {
      // Another process may have reserved the same request under BEGIN IMMEDIATE.
      if (error.code !== 'DUPLICATE_LOGICAL_REQUEST') throw error;
      prior = lookup();
      if (!prior) throw error;
    }
  }
  if (prior.endpoint !== DECISIONS || prior.model !== request.model || prior.payload_sha256 !== payloadHash(request))
    throw Error('已登记的请求载荷不一致');
  // Decisions has no GET-by-ID. The caller reads the bound receipt from SQLite.
  const status = prior.status === 'in_progress' ? 'pending_recovery' : prior.status;
  return { attempt_id: prior.attempt_id, logical_request_id: id, status, content_status: prior.content_status };
}
