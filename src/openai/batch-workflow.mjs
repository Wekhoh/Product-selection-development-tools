import { canonicalJson, sha256Hex } from '../utils/objects.mjs';
import { sanitizeWorkflowEvidence } from '../contracts.mjs';
import {
  ARCHIVED_WORKFLOW_RESPONSES_TASKS, WORKFLOW_RESPONSES_TASKS, parseWorkflowTaskResult, prepareWorkflowTaskRequest,
} from './workflow-tasks.mjs';
import {
  batchNeverDispatched,
  findWorkflowAttempt,
  legacyWireBindsWorkflow,
  sameWorkflowScope,
  workflowCandidateRequestIds,
  workflowLogicalRequestId,
} from './idempotent-executor.mjs';

const tasksByContract = new Map(Object.entries({ ...ARCHIVED_WORKFLOW_RESPONSES_TASKS, ...WORKFLOW_RESPONSES_TASKS }).flatMap(([task, descriptor]) => {
  const names = [
    descriptor.schema?.properties?.contract?.enum?.[0],
    descriptor.archivedSchema?.properties?.contract?.enum?.[0],
  ].filter(Boolean);
  return names.map(name => [name, task]);
}));

export function batchWorkflowTask(schema) {
  return tasksByContract.get(schema?.properties?.contract?.enum?.[0]) ?? null;
}

export function batchValidationInput(input, wire) {
  const photoRefs = new Map();
  for (const message of wire.input) {
    if (!Array.isArray(message?.content)) continue;
    for (const part of message.content) {
      if (part.type !== 'input_image' || !part.image_url?.startsWith('data:image/') || photoRefs.has(part.image_url)) continue;
      const encoded = part.image_url.slice(part.image_url.indexOf(',') + 1);
      photoRefs.set(part.image_url, 'sha256:' + sha256Hex(Buffer.from(encoded, 'base64')));
    }
  }
  if (!photoRefs.size) return input;
  // Output parsers need the photo slots and original evidence refs. The wire holds the image bytes.
  return JSON.parse(JSON.stringify(input, (_key, value) => photoRefs.get(value) ?? value));
}

export function bindBatchWorkflowContext(context, wire, normalizeBody, accountScope) {
  const task = batchWorkflowTask(wire.text?.format?.schema);
  if (!task || context.task !== task) throw new TypeError('Workflow Batch source input does not match the wire task.');
  const { input, request, archivedRequests, archivedInput, usesArchivedInput } = prepareWorkflowTaskRequest(task, context.input, context.options);
  const candidateRequests = [request];
  for (const buildArchived of archivedRequests) {
    try {
      candidateRequests.push(buildArchived(input));
    } catch {
      // Ignore archived builders incompatible with v2-only input shapes.
    }
  }
  const wireCanonical = canonicalJson(wire);
  let matchedRequest = null;
  for (const candidateReq of candidateRequests) {
    const { service_tier, ...expectedWire } = normalizeBody(candidateReq).wire;
    if (wireCanonical === canonicalJson(expectedWire)) {
      matchedRequest = candidateReq;
      break;
    }
  }
  if (!matchedRequest) {
    throw new TypeError('Workflow Batch source input does not reproduce the submitted request.');
  }
  const logicalRequestId = workflowLogicalRequestId(task, input, matchedRequest, accountScope);
  const archived = matchedRequest !== request && usesArchivedInput(logicalRequestId, accountScope);
  return {
    task,
    ...(archivedInput && { archived }),
    input: batchValidationInput(archived ? archivedInput() : input, wire),
    logical_request_id: logicalRequestId,
  };
}

export function validateBatchWorkflowResult(lineSpec, body, outputText) {
  const context = lineSpec?.workflow_context;
  let task = batchWorkflowTask(lineSpec?.schema_json);
  if (!lineSpec && typeof outputText === 'string') {
    // Detached provider output has no admitted schema. A claimed workflow
    // result still needs evidence; a known generic Batch keeps its own schema.
    try { task = tasksByContract.get(JSON.parse(outputText)?.contract); } catch { return null; }
  }
  if (!task && !context) return null;
  if (!task || context?.task !== task || !context.input) {
    throw new TypeError('Workflow batch line has no matching source input manifest.');
  }
  return parseWorkflowTaskResult(task, body, context.input, { archived: context.archived ?? true });
}

// The two files share custom_ids. Only source data goes into the companion,
// and only provider fields go into JSONL. Binding checks the complete wire row.
export function workflowRequestsFromManifest(rawManifest, wireRequests) {
  const { task, items, options } = sanitizeWorkflowEvidence(rawManifest, 'workflow Batch manifest');
  if (!Array.isArray(items) || !items.length) throw new TypeError('Missing workflow Batch manifest items.');
  const contexts = new Map(items.map(({ custom_id, input }) => [custom_id, { task, input, options }]));
  if (contexts.size !== items.length || (wireRequests && wireRequests.length !== items.length)) {
    throw new TypeError('Workflow Batch manifest custom_ids differ from the submitted requests.');
  }
  const requests = wireRequests ?? items.map(({ custom_id, input }) => ({
    custom_id, body: prepareWorkflowTaskRequest(task, input, options).request,
  }));
  return requests.map(request => {
    const context = contexts.get(request.custom_id);
    if (!context) throw new TypeError('No matching workflow Batch input for ' + request.custom_id);
    return { ...request, workflow_context: context };
  });
}

function batchRequestIdentity(built, accountScope, endpoint) {
  const lines = built.jsonl.trimEnd().split('\n').map((line, index) => {
    const id = built.custom_ids[index];
    return { id, line, workflow: built.line_specs[id]?.workflow_context?.logical_request_id };
  }).sort((a, b) => a.id.localeCompare(b.id));
  const wireSha = sha256Hex(lines.map(row => row.line).join('\n') + '\n');
  const identity = [accountScope, endpoint, wireSha];
  const encode = parts => 'cli-batch-' + sha256Hex(canonicalJson(parts));
  const legacyId = encode(identity);
  const logicalId = lines.some(row => row.workflow)
    ? encode([...identity, lines.map(row => [row.id, row.workflow ?? null])])
    : legacyId;
  return { logicalId, legacyId };
}

export function findBatchAttempt(ledger, accountScope, endpoint, built) {
  const { logicalId, legacyId } = batchRequestIdentity(built, accountScope, endpoint);
  function slot(baseId) {
    let id = baseId;
    let retry = 0;
    let prior = ledger.getAttemptByLogicalId(id, { accountScope });
    while (batchNeverDispatched(prior)) {
      id = baseId + '-r' + (++retry);
      prior = ledger.getAttemptByLogicalId(id, { accountScope });
    }
    return { logicalId: id, prior };
  }
  const current = slot(logicalId);
  if (current.prior || logicalId === legacyId) return current;
  const legacy = slot(legacyId);
  return legacy.prior && matchesBatchWorkflowScopes(legacy.prior.batch_manifest, built) ? legacy : current;
}

// Old CLI ids identify the wire only. Check the original scope or the
// subject in the actual wire before allowing a revised spec to claim it.
export function matchesBatchWorkflowScopes(stored, proposed, { originalCompanion = false } = {}) {
  if (!stored?.jsonl_sha256) return false;
  let lines;
  return proposed.custom_ids.every((id, index) => {
    const current = proposed.line_specs[id].workflow_context;
    const prior = stored.line_specs?.[id]?.workflow_context;
    if (!current) return !prior;
    if (!prior) {
      // Only an explicitly bound Batch recovery can supply a previously
      // unrecorded scope. Automatic wire-id lookups still require proof.
      if (originalCompanion) return true;
      lines ??= proposed.jsonl.trimEnd().split('\n');
      return legacyWireBindsWorkflow(current.input, JSON.parse(lines[index]).body);
    }
    return prior.task === current.task && sameWorkflowScope(prior.input, current.input);
  });
}

export function rebuildBatchWorkflowManifest(companion, stored, buildBatch, options) {
  const requests = options.boundRequests ?? workflowRequestsFromManifest(companion);
  const byId = new Map(requests.map(row => [(row.custom_id ?? row.customId).trim(), row]));
  const ordered = stored.custom_ids.map(id => byId.get(id));
  const cachedIds = Object.keys(stored.reused_workflow_lines ?? {});
  if (ordered.some(row => !row) || requests.length !== ordered.length + cachedIds.length ||
      cachedIds.some(id => !byId.has(id))) throw new TypeError('Companion custom_ids differ from the original batch.');
  for (const id of cachedIds) {
    const { task, input, options: taskOptions } = byId.get(id).workflow_context;
    const prepared = prepareWorkflowTaskRequest(task, input, taskOptions);
    const { knownIds } = workflowCandidateRequestIds({
      task,
      input: prepared.input,
      request: prepared.request,
      archivedRequests: prepared.archivedRequests,
      accountScope: options.accountScope,
    });
    if (!knownIds.includes(stored.reused_workflow_lines[id].workflow_request_id)) {
      throw new TypeError('Companion does not match the original locally fulfilled Batch line.');
    }
  }
  const rebuilt = buildBatch(ordered, options);
  if (rebuilt.jsonl_sha256 !== stored.jsonl_sha256 || !matchesBatchWorkflowScopes(stored, rebuilt, { originalCompanion: true })) {
    throw new TypeError('Companion does not match the original Batch wire and specification.');
  }
  return rebuilt.batch_manifest;
}

export function planWorkflowBatch(requests, built, client, policy, endpoint, requestedId) {
  const { logicalId, prior } = findBatchAttempt(policy.ledger, policy.accountScope, endpoint, built);
  if (prior && (!requestedId || logicalId === requestedId)) {
    return { logicalId, prior, remaining: requests, reused: null };
  }
  const remaining = [];
  const reused = Object.create(null);
  for (const row of requests) {
    const id = row.custom_id ?? row.customId;
    const context = built.line_specs[id.trim()].workflow_context;
    if (context) {
      const { task } = context;
      const input = row.workflow_context.input;
      const taskOptions = row.workflow_context.options;
      const prepared = prepareWorkflowTaskRequest(task, input, taskOptions);
      const { prior, matchedRequest, batchMatch, isArchivedMatch } = findWorkflowAttempt({
        ledger: policy.ledger,
        accountScope: policy.accountScope,
        ...prepared,
      });
      if (prior && !batchMatch) {
        if (prior.status !== 'completed' || prior.content_status !== 'usable' || prior.domain_validation_status === 'invalid') {
          throw new TypeError('Batch line already has a recorded workflow attempt: ' + prior.attempt_id);
        }
        const receipt = client.replayWorkflowReceipt(prior.attempt_id, matchedRequest, policy);
        const archived = isArchivedMatch && (!prepared.archivedInput || prepared.usesArchivedInput(prior.logical_request_id, policy.accountScope));
        reused[id.trim()] = {
          // The manifest signs today's request. Sample decisions follow the
          // original standalone request, which had no Batch custom_id.
          workflow_request_id: context.logical_request_id,
          attempt_id: prior.attempt_id,
          logical_request_id: prior.logical_request_id,
          workflow_result: parseWorkflowTaskResult(task, receipt, input, { archived }),
          reused_from_ledger: true,
          usage_cost_micros: 0,
        };
        continue;
      }
    }
    remaining.push(row);
  }
  return { logicalId, prior: null, remaining, reused: remaining.length < requests.length ? reused : null };
}
