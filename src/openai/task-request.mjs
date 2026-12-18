import { DEFAULT_TERRA_MAX_OUTPUT_TOKENS } from './pricing.mjs';
import { assertNonemptyString, sanitizeWorkflowEvidence } from '../contracts.mjs';
import { assertPlainObject } from '../utils/objects.mjs';

export const DEFAULT_RESPONSES_MODEL = 'gpt-6.1-terra';

// The field order is part of the wire contract for previously submitted requests.
export function strictObjectSchema(properties) {
  return {
    type: 'object',
    additionalProperties: false,
    required: Object.keys(properties),
    properties,
  };
}

export const DETERMINISTIC_MATH_KEYS = Object.freeze([
  'fba_fee',
  'fba_fee_usd',
  'fulfillment_usd',
  'placement_usd',
  'referral_fee_usd',
  'pre_ad_margin',
  'margin',
  'margin_pct',
  'unit_contribution_usd',
  'carton_lcm',
  'order_plan',
  'allocated_sets',
  'actual_sets',
  'actual_complete_sets',
  'goods_cny_total',
  'domestic_freight_cny_total',
  'unit_price_cny',
  'cny_total',
  'rmb_total',
  'landed_domestic_cap_cny',
  'proposed_score',
  'score',
  'scores',
  'item_score',
  'points',
  'earned_points',
  'total_score',
  'covered_weight',
]);

// Check the raw response before any conversion can discard an invented number.
export function assertNoForbiddenKeysDeep(value, forbiddenSet, label, kind = 'cost', depth = 0) {
  if (value === null || value === undefined || typeof value !== 'object' || depth > 8) return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoForbiddenKeysDeep(value[i], forbiddenSet, `${label}[${i}]`, kind, depth + 1);
    }
    return;
  }
  assertPlainObject(value, label);
  for (const [k, v] of Object.entries(value)) {
    if (forbiddenSet.has(k.toLowerCase())) {
      throw new TypeError(`${label}.${k} is a forbidden deterministic calculation/${kind} field.`);
    }
    assertNoForbiddenKeysDeep(v, forbiddenSet, `${label}.${k}`, kind, depth + 1);
  }
}

// Strict outputs require the schema's fields. Older receipts can require a
// subset while still allowing the fields added in later versions.
export function responseKeyCheck(forbidden, description) {
  return function assertAllowedObjectKeys(obj, shape, label, required = shape.required ?? shape, forbiddenKeys = forbidden) {
    assertPlainObject(obj, label);
    const allowed = new Set(Array.isArray(shape) ? shape : Object.keys(shape.properties));
    for (const key of Object.keys(obj)) {
      if (forbiddenKeys.has(key.toLowerCase())) {
        throw new TypeError(`${label} contains forbidden ${description} field "${key}".`);
      }
      if (!allowed.has(key)) throw new TypeError(`${label} contains unexpected property "${key}".`);
    }
    for (const key of required) {
      if (!Object.hasOwn(obj, key) || obj[key] === undefined) {
        throw new TypeError(`${label} is missing required property "${key}".`);
      }
    }
  };
}

export function validateResponsesModelOptions(options, taskLabel = 'Responses task') {
  const model = options.model ?? DEFAULT_RESPONSES_MODEL;
  const reasoningEffort = options.reasoningEffort ?? 'xhigh';
  const maxOutputTokens = options.maxOutputTokens ?? DEFAULT_TERRA_MAX_OUTPUT_TOKENS;
  const trimmedModel = assertNonemptyString(model, 'model', { maxLength: 96 });
  if (/astra/i.test(trimmedModel)) {
    throw new TypeError(
      `Model "${trimmedModel}" is blocked on paid OpenAI Responses/Batches; route flagship Astra tasks to local subscription Codex CLI.`,
    );
  }
  if (!['medium', 'high', 'xhigh'].includes(reasoningEffort)) {
    throw new TypeError(`Unsupported reasoningEffort "${String(reasoningEffort)}" for ${taskLabel}.`);
  }
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1024) {
    throw new RangeError('maxOutputTokens must be a safe integer >= 1024.');
  }
  if (reasoningEffort === 'xhigh' && maxOutputTokens < 4096) {
    throw new RangeError('reasoningEffort "xhigh" requires maxOutputTokens >= 4096 so reasoning tokens do not starve JSON output.');
  }
  const promptCacheOptions = options.promptCacheOptions ?? options.prompt_cache_options;
  if (promptCacheOptions != null) assertPlainObject(promptCacheOptions, 'prompt_cache_options');
  return {
    model: trimmedModel,
    serviceTier: options.serviceTier,
    reasoningEffort,
    maxOutputTokens,
    ...(promptCacheOptions == null ? {} : { promptCacheOptions: sanitizeWorkflowEvidence(promptCacheOptions, 'prompt_cache_options') }),
  };
}

export function buildStructuredTaskRequest(settings, {
  instructions, userContent, schemaName, schema, tools = [], maxToolCalls,
}) {
  return {
    model: settings.model,
    service_tier: settings.serviceTier ?? 'default',
    reasoning: { effort: settings.reasoningEffort },
    max_output_tokens: settings.maxOutputTokens,
    tools,
    ...(settings.promptCacheOptions ? { prompt_cache_options: settings.promptCacheOptions } : {}),
    ...(maxToolCalls == null ? {} : { max_tool_calls: maxToolCalls }),
    input: [
      { role: 'developer', content: [{ type: 'input_text', text: instructions.join('\n') }] },
      { role: 'user', content: typeof userContent === 'string' ? [{ type: 'input_text', text: userContent }] : userContent },
    ],
    text: {
      format: {
        type: 'json_schema',
        name: schemaName,
        strict: true,
        schema,
      },
    },
  };
}

export function archivedTransportRequest(request) {
  if (request.service_tier === 'default') delete request.service_tier;
  return request;
}

export function defineResponsesTask({
  schemaName,
  archivedSchemaName = null,
  schema,
  archivedSchema = null,
  archivedSchemas = [],
  archivedRequests = [],
  instructions,
  archivedInstructions = null,
  prepareInput,
  archivedPrepareInput = null,
  parseResult,
  upcastV1ToV2 = null,
}) {
  const builder = (outputSchema, targetSchemaName = schemaName, targetInstructions = instructions, targetPrepare = prepareInput) => (input, options = {}) => {
    const { settings, userContent, tools, maxToolCalls, instructionContext } = targetPrepare(input, options);
    return buildStructuredTaskRequest(settings, {
      instructions: typeof targetInstructions === 'function' ? targetInstructions(instructionContext) : targetInstructions,
      userContent,
      schemaName: targetSchemaName,
      schema: outputSchema,
      tools,
      maxToolCalls,
    });
  };
  const archive = (build, projection) => {
    const replay = (input, options) => archivedTransportRequest(build(input, options));
    if (projection) replay.inputProjection = projection;
    return replay;
  };
  const resolvedArchivedRequests = [
    ...archivedRequests.filter(fn => typeof fn === 'function').map(fn => archive(fn)),
    ...(archivedSchema
      ? [archive(builder(archivedSchema, archivedSchemaName ?? schemaName, archivedInstructions ?? instructions, archivedPrepareInput ?? prepareInput))]
      : []),
    ...archivedSchemas.map(entry => archive(
      typeof entry === 'function'
        ? entry
        : builder(
          entry.schema ?? entry,
          entry.schemaName ?? archivedSchemaName ?? schemaName,
          entry.instructions ?? archivedInstructions ?? instructions,
          // archivedPrepareInput belongs only to the single archivedSchema above.
          entry.prepareInput ?? prepareInput,
        ),
      entry.inputProjection,
    )),
  ];
  const resolvedArchivedSchemaObjects = [
    ...(archivedSchema ? [archivedSchema] : []),
    ...archivedSchemas
      .map(entry => (typeof entry === 'function' ? null : (entry?.schema ?? entry)))
      .filter(entry => entry && typeof entry === 'object'),
  ];
  return {
    buildRequest: builder(schema, schemaName, instructions, prepareInput),
    ...(resolvedArchivedRequests.length > 0 ? {
      archivedRequest: resolvedArchivedRequests[0],
      archivedRequests: Object.freeze([...resolvedArchivedRequests]),
    } : {}),
    ...(archivedSchema ? { archivedSchema } : {}),
    ...(resolvedArchivedSchemaObjects.length > 0 ? {
      archivedSchemas: Object.freeze(resolvedArchivedSchemaObjects),
    } : {}),
    ...(typeof upcastV1ToV2 === 'function' ? { upcastV1ToV2 } : {}),
    parseResult,
    schema,
  };
}
