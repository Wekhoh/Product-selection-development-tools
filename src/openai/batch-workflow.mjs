import { canonicalJson } from '../utils/objects.mjs';
import {
  WORKFLOW_RESPONSES_TASKS, buildWorkflowTaskRequest, freezeWorkflowTaskContext, parseWorkflowTaskResult,
} from './workflow-tasks.mjs';

const tasksByContract = new Map(Object.entries(WORKFLOW_RESPONSES_TASKS).map(([task, descriptor]) =>
  [descriptor.schema.properties.contract.enum[0], task]));

export function batchWorkflowTask(schema) {
  return tasksByContract.get(schema?.properties?.contract?.enum?.[0]) ?? null;
}

export function bindBatchWorkflowContext(context, wire, normalizeBody) {
  const task = batchWorkflowTask(wire.text?.format?.schema);
  if (!task || context.task !== task) throw new TypeError('Workflow Batch source input does not match the wire task.');
  const expected = buildWorkflowTaskRequest(task, context.input, context.options);
  const { service_tier, ...expectedWire } = normalizeBody(expected).wire;
  if (canonicalJson(wire) !== canonicalJson(expectedWire)) {
    throw new TypeError('Workflow Batch source input does not reproduce the submitted request.');
  }
  return { task, input: freezeWorkflowTaskContext(task, context.input) };
}

// A manifest from an earlier build may contain only a schema, or be missing
// altogether. Recognized workflow responses still require bound source evidence.
export function validateBatchWorkflowResult(lineSpec, body, outputText) {
  const context = lineSpec?.workflow_context;
  let task = batchWorkflowTask(lineSpec?.schema_json);
  if (!task && typeof outputText === 'string') {
    let payload;
    try { payload = JSON.parse(outputText); } catch { return null; }
    task = tasksByContract.get(payload?.contract);
  }
  if (!task && !context) return null;
  if (!task || context?.task !== task || !context.input) {
    throw new TypeError('Workflow batch line has no matching source input manifest.');
  }
  return parseWorkflowTaskResult(task, body, context.input);
}
