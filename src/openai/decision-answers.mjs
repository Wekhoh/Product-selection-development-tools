import { assertNonemptyString, sanitizeDiagnosticText } from '../contracts.mjs';
import { assertPlainObject, isPlainObject } from '../utils/objects.mjs';

export const DEFAULT_DECISIONS_MODEL = 'gpt-6-luna';
export const MAX_DECISIONS_QUESTIONS_PER_CALL = 400;
export const MAX_DECISIONS_CANDIDATES_PER_CHUNK = 200; // Two questions per item.
export const MAX_DECISIONS_INPUT_JSON_BYTES = 256 * 1024;

export function indexDecisionRows(rows, offset = 0) {
  return rows.map((raw, index) => ({ raw, index: offset + index }));
}

function chunkDecisionPage(entries, maxEntries, makeInput, itemLabel) {
  const chunks = [];
  let chunk = [];
  for (const entry of entries) {
    const tentative = [...chunk, entry];
    const bytes = Buffer.byteLength(JSON.stringify(makeInput(tentative)), 'utf8');
    if (bytes > MAX_DECISIONS_INPUT_JSON_BYTES && chunk.length === 0) {
      throw new RangeError(
        `Single ${itemLabel} "${entry.id}" + targetSpec exceeds 256 KiB /v1/decisions input_json limit (${bytes} bytes).`,
      );
    }
    if (tentative.length > maxEntries || bytes > MAX_DECISIONS_INPUT_JSON_BYTES) {
      chunks.push(chunk);
      chunk = [entry];
      if (Buffer.byteLength(JSON.stringify(makeInput(chunk)), 'utf8') > MAX_DECISIONS_INPUT_JSON_BYTES) {
        throw new RangeError(
          `Single ${itemLabel} "${entry.id}" + targetSpec exceeds 256 KiB /v1/decisions input_json limit.`,
        );
      }
    } else {
      chunk = tentative;
    }
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

// Bind the parsed decisions to a pre-dispatch snapshot without changing the wire request.
function attachDecisionMetadata(target, bindings, isMetadataOnly, snapshot) {
  return Object.defineProperties(target, {
    _tile_bindings: { value: Object.freeze(bindings) },
    _is_metadata_only: { value: isMetadataOnly },
    _frozen_candidates: { value: Object.freeze(snapshot) },
  });
}

export function buildDecisionRequests(task, pages, {
  targetSpec, snapshot, imageDetail, promptCacheKey, promptCacheOptions, isMetadataOnly = false, questionOptions = undefined,
}) {
  const requests = [];
  const bindings = Object.create(null);
  const seenIds = new Set();
  const makeInput = entries => ({
    target_spec: targetSpec,
    [task.inputKey]: entries.map(entry => entry.item),
  });
  for (const { rows, sheetUrl, sheetIndex = null, sheetLabel, rowPath } of pages) {
    const seenTiles = new Set();
    const entries = rows.map(({ raw, index }, localIndex) => {
      const item = task.normalizeItem(isMetadataOnly ? task.withoutTile(raw) : raw, index, {
        defaultTileIndex: isMetadataOnly ? null : localIndex + 1,
        sheetMode: !isMetadataOnly,
      });
      const id = item[task.idKey];
      if (seenIds.has(id)) {
        const location = rowPath ? `${rowPath}[${localIndex}]` : `index ${index}`;
        throw new TypeError(`Duplicate ${task.idLabel} "${id}" at ${location}.`);
      }
      if (!isMetadataOnly && seenTiles.has(item.tile_index)) {
        throw new TypeError(`Duplicate tile_index ${item.tile_index} on ${sheetLabel}.`);
      }
      seenIds.add(id);
      seenTiles.add(item.tile_index);
      const binding = Object.freeze({
        sheet_index: sheetIndex,
        tile_index: item.tile_index,
      });
      bindings[id] = binding;
      return { id, item, raw, binding };
    });
    const questionsPerItem = Number.isInteger(task.questionsPerItem) && task.questionsPerItem > 0
      ? task.questionsPerItem
      : 2;
    const maxMetadataEntries = Math.max(
      1,
      Math.min(MAX_DECISIONS_CANDIDATES_PER_CHUNK, Math.floor(MAX_DECISIONS_QUESTIONS_PER_CALL / questionsPerItem)),
    );
    const maxEntries = isMetadataOnly ? maxMetadataEntries : task.maxSheetTiles;
    for (const chunk of chunkDecisionPage(entries, maxEntries, makeInput, task.itemLabel)) {
      const content = [{ type: 'input_text', text: task.instructions.join(' ') }];
      if (sheetUrl) {
        content.push({
          type: 'input_image',
          image_url: sheetUrl,
          detail: imageDetail,
        });
      }
      content.push({ type: 'input_json', data: makeInput(chunk) });
      const questions = task.buildQuestions(chunk, questionOptions);
      if (questions.length > MAX_DECISIONS_QUESTIONS_PER_CALL) {
        throw new RangeError(`${task.chunkLabel} chunk exceeded ${MAX_DECISIONS_QUESTIONS_PER_CALL} question cap.`);
      }
      const request = {
        model: DEFAULT_DECISIONS_MODEL,
        input: [{ role: 'user', content }],
        questions,
      };
      if (promptCacheKey) request.prompt_cache_key = promptCacheKey.trim();
      if (promptCacheOptions) request.prompt_cache_options = promptCacheOptions;

      const chunkBindings = Object.create(null);
      for (const { id, binding } of chunk) {
        chunkBindings[id] = Object.freeze({ ...binding });
      }
      const chunkSnapshot = chunk.map(entry => entry.raw);
      requests.push(attachDecisionMetadata(request, chunkBindings, isMetadataOnly, chunkSnapshot));
    }
  }
  return attachDecisionMetadata(requests, bindings, isMetadataOnly, snapshot);
}

function decisionRequestParts(request) {
  const content = request?.input?.[0]?.content;
  if (!Array.isArray(content)) return null;
  return {
    image: content.find(part => part?.type === 'input_image'),
    data: content.find(part => part?.type === 'input_json')?.data,
  };
}

export function decisionRequestsAreMetadataOnly(requests) {
  if (!Array.isArray(requests)) return false;
  if (requests._is_metadata_only === true) return true;
  return requests.length > 0 && requests.every(request => {
    if (request?._is_metadata_only === true) return true;
    const parts = decisionRequestParts(request);
    return parts !== null && !parts.image;
  });
}

function extractAnswersFromDecisionResponse(resp, respIdx) {
  assertPlainObject(resp, `responses[${respIdx}]`);
  if (resp.error !== undefined && resp.error !== null) {
    throw new Error(`responses[${respIdx}] reported error: ${String(resp.error?.message || JSON.stringify(resp.error))}`);
  }
  if (typeof resp.status === 'string' && resp.status !== 'completed') {
    throw new Error(`responses[${respIdx}] did not complete cleanly (status=${resp.status}).`);
  }
  if (typeof resp.response_status === 'string' && resp.response_status !== 'completed') {
    throw new Error(`responses[${respIdx}] provider envelope did not complete cleanly (response_status=${resp.response_status}).`);
  }
  if (resp.incomplete_details !== null && resp.incomplete_details !== undefined) {
    throw new Error(`responses[${respIdx}] returned incomplete_details and cannot be adopted.`);
  }
  if (isPlainObject(resp.response)) {
    if (resp.response.error !== undefined && resp.response.error !== null) {
      throw new Error(`responses[${respIdx}].response reported error: ${String(resp.response.error?.message || JSON.stringify(resp.response.error))}`);
    }
    if (typeof resp.response.status === 'string' && resp.response.status !== 'completed') {
      throw new Error(`responses[${respIdx}].response did not complete cleanly (status=${resp.response.status}).`);
    }
    if (resp.response.incomplete_details !== null && resp.response.incomplete_details !== undefined) {
      throw new Error(`responses[${respIdx}].response returned incomplete_details and cannot be adopted.`);
    }
  }
  if (resp.content_status === 'invalid') {
    throw new Error(`responses[${respIdx}] is marked content_status="invalid" and cannot be adopted.`);
  }
  if (resp.content_status === 'incomplete') {
    throw new Error(`responses[${respIdx}] returned incomplete Decisions answers.`);
  }
  const isAllRefusedEnvelope = resp.content_status === 'refused';
  if (resp.ok === false && !isAllRefusedEnvelope) {
    const detail = resp.content_status || resp.status || 'unusable';
    throw new Error(`responses[${respIdx}] is marked ok=false (${detail}) and cannot be adopted.`);
  }
  if (resp.usable === false && !isAllRefusedEnvelope) {
    const detail = resp.content_status || resp.status || 'unusable';
    throw new Error(`responses[${respIdx}] is marked unusable (${detail}) and cannot be adopted.`);
  }
  const list = resp.answers ?? resp.decisions ?? resp.response?.answers ?? resp.response?.decisions;
  if (!Array.isArray(list)) {
    throw new TypeError(`responses[${respIdx}] must contain an answers array.`);
  }
  if (isAllRefusedEnvelope) {
    if (list.length === 0 || !list.every(a => a && typeof a === 'object' && a.type === 'refusal')) {
      throw new Error(
        `responses[${respIdx}] is marked content_status="refused" (usable=false) but contains non-refusal or empty answers.`,
      );
    }
  }
  return list;
}

function validateChoiceProbabilitiesMap(rawMap, questionLabel, allowedChoices) {
  if (Array.isArray(rawMap)) {
    const validated = {};
    for (let idx = 0; idx < rawMap.length; idx++) {
      const entry = assertPlainObject(rawMap[idx], `${questionLabel}.probabilities[${idx}]`);
      const choiceKey = typeof entry.value === 'string'
        ? entry.value.trim()
        : (typeof entry.choice === 'string' ? entry.choice.trim() : '');
      if (!allowedChoices.includes(choiceKey)) {
        throw new TypeError(
          `Invalid probabilities[${idx}].value "${choiceKey}" on "${questionLabel}"; expected one of ${allowedChoices.join(', ')}.`,
        );
      }
      if (Object.hasOwn(validated, choiceKey)) {
        throw new TypeError(`Duplicate choice "${choiceKey}" in probabilities array on "${questionLabel}".`);
      }
      const probVal = entry.probability;
      if (typeof probVal !== 'number' || !Number.isFinite(probVal) || probVal < 0 || probVal > 1) {
        throw new RangeError(
          `Invalid probabilities["${choiceKey}"] value (${String(probVal)}) on "${questionLabel}"; must be a finite number in [0, 1].`,
        );
      }
      validated[choiceKey] = probVal;
    }
    return validated;
  }
  assertPlainObject(rawMap, `${questionLabel}.choice_probabilities`);
  const validated = {};
  for (const [choiceKey, probVal] of Object.entries(rawMap)) {
    if (!allowedChoices.includes(choiceKey)) {
      throw new TypeError(
        `Invalid choice_probabilities key "${choiceKey}" on "${questionLabel}"; expected one of ${allowedChoices.join(', ')}.`,
      );
    }
    if (typeof probVal !== 'number' || !Number.isFinite(probVal) || probVal < 0 || probVal > 1) {
      throw new RangeError(
        `Invalid choice_probabilities["${choiceKey}"] value (${String(probVal)}) on "${questionLabel}"; must be a finite number in [0, 1].`,
      );
    }
    validated[choiceKey] = probVal;
  }
  return validated;
}

export function extractFrozenCandidatesFromRequests(requests) {
  if (!Array.isArray(requests) || requests.length === 0) return null;
  if (Array.isArray(requests._frozen_candidates) && requests._frozen_candidates.length > 0) {
    return requests._frozen_candidates;
  }
  const merged = [];
  for (const req of requests) {
    if (!Array.isArray(req?._frozen_candidates) || req._frozen_candidates.length === 0) {
      return null;
    }
    merged.push(...req._frozen_candidates);
  }
  return merged.length > 0 ? merged : null;
}

function addRecordedTileBindings(out, request) {
  const bindings = request._tile_bindings;
  if (!bindings || typeof bindings !== 'object') return false;
  const isMetadataOnly = request._is_metadata_only === true;
  for (const [id, binding] of Object.entries(bindings)) {
    if (binding && typeof binding === 'object') {
      out.set(id, {
        sheet_index: isMetadataOnly ? null : (binding.sheet_index ?? null),
        tile_index: isMetadataOnly ? null : (binding.tile_index ?? null),
      });
    }
  }
  return true;
}

export function extractTileBindingsFromRequests(requests) {
  if (!Array.isArray(requests)) return null;
  const out = new Map();
  addRecordedTileBindings(out, requests);
  if (out.size > 0) return out;

  let inferredSheetIdx = 0;
  for (const req of requests) {
    if (!req || typeof req !== 'object') continue;
    if (addRecordedTileBindings(out, req)) continue;
    const parts = decisionRequestParts(req);
    if (!parts) continue;
    const hasImage = Boolean(parts.image);
    if (hasImage) inferredSheetIdx += 1;
    const cands = parts.data?.candidates;
    if (Array.isArray(cands)) {
      for (const c of cands) {
        if (c && typeof c.candidate_id === 'string') {
          out.set(c.candidate_id, {
            sheet_index: hasImage ? inferredSheetIdx : null,
            tile_index: hasImage && Number.isInteger(c.tile_index) ? c.tile_index : null,
          });
        }
      }
    }
  }
  return out.size > 0 ? out : null;
}

export function extract1688RequestsMetadata(requests) {
  if (!Array.isArray(requests) || requests.length === 0) return null;
  const inMemoryFrozen = extractFrozenCandidatesFromRequests(requests);
  const inMemoryBindings = extractTileBindingsFromRequests(requests);
  const recoveredOffers = [];
  const recoveredBindings = new Map();
  const perRequestQuestionIds = [];
  let nextSheetNumber = 0;
  let tilesOnCurrentSheet = new Set();

  for (let rIdx = 0; rIdx < requests.length; rIdx++) {
    const req = requests[rIdx];
    if (!req || typeof req !== 'object') {
      throw new TypeError(`requests[${rIdx}] must be a request object.`);
    }
    const parts = decisionRequestParts(req);
    const imgPart = parts?.image;
    const hasImage = Boolean(imgPart && typeof imgPart.image_url === 'string' && imgPart.image_url.trim());
    const reqOffers = Array.isArray(parts?.data?.offers) ? parts.data.offers : null;
    let sheetIdx = null;
    if (hasImage) {
      // Distinguish sheets cleanly; reuse current sheet ONLY when a single sheet was split by the 256 KiB cap
      // (same image URL AND strictly disjoint tile_index values compared to earlier chunks on that sheet).
      const prevUrl = rIdx > 0 ? requests[rIdx - 1]?.input?.[0]?.content?.find(p => p?.type === 'input_image')?.image_url : null;
      const chunkTileSet = new Set(
        (reqOffers ?? [])
          .map(o => o?.tile_index)
          .filter(t => Number.isInteger(t)),
      );
      const overlapsCurrentSheetTiles = [...chunkTileSet].some(t => tilesOnCurrentSheet.has(t));
      if (rIdx > 0 && prevUrl === imgPart.image_url && nextSheetNumber > 0 && !overlapsCurrentSheetTiles) {
        sheetIdx = nextSheetNumber;
      } else {
        nextSheetNumber += 1;
        sheetIdx = nextSheetNumber;
        tilesOnCurrentSheet = new Set();
      }
      for (const t of chunkTileSet) tilesOnCurrentSheet.add(t);
    }

    if (reqOffers) {
      for (const o of reqOffers) {
        recoveredOffers.push(o);
        if (o && typeof o === 'object' && o.offer_id !== undefined && o.offer_id !== null) {
          const oid = String(o.offer_id);
          recoveredBindings.set(oid, {
            sheet_index: hasImage ? sheetIdx : null,
            tile_index: hasImage && Number.isInteger(o.tile_index) ? o.tile_index : null,
          });
        }
      }
    }

    const qSet = new Set();
    if (Array.isArray(req.questions)) {
      for (const q of req.questions) {
        const qid = typeof q?.id === 'string' && q.id.trim() ? q.id.trim() : (typeof q?.name === 'string' && q.name.trim() ? q.name.trim() : null);
        if (qid) qSet.add(qid);
      }
    }
    perRequestQuestionIds.push(qSet);
  }

  return {
    offers: inMemoryFrozen ?? (recoveredOffers.length > 0 ? recoveredOffers : null),
    bindingsMap: (inMemoryBindings && inMemoryBindings.size > 0) ? inMemoryBindings : (recoveredBindings.size > 0 ? recoveredBindings : null),
    perRequestQuestionIds,
  };
}

export function indexDecisionResponses(responses, expectedQuestionIds, {
  offerRanking = false, perRequestQuestionIds = null,
} = {}) {
  const answerByKey = new Map();
  for (let responseIndex = 0; responseIndex < responses.length; responseIndex++) {
    const answers = extractAnswersFromDecisionResponse(responses[responseIndex], responseIndex);
    const chunkExpected = perRequestQuestionIds?.[responseIndex];
    const chunkSeen = new Set();
    for (let answerIndex = 0; answerIndex < answers.length; answerIndex++) {
      const label = `responses[${responseIndex}].answers[${answerIndex}]`;
      const answer = assertPlainObject(answers[answerIndex], label);
      const explicitId = answer.id != null
        ? assertNonemptyString(answer.id, label + '.id', { maxLength: 128 })
        : (answer.question_id != null
          ? assertNonemptyString(answer.question_id, label + '.question_id', { maxLength: 128 })
          : null);
      const explicitName = answer.name != null
        ? assertNonemptyString(answer.name, label + '.name', { maxLength: 128 })
        : null;
      if (explicitId === null && explicitName === null) {
        throw new TypeError(`${label} is missing required question id/name.`);
      }
      if (explicitId !== null && explicitName !== null && explicitId !== explicitName) {
        throw new TypeError(`${label} has conflicting id and name values.`);
      }

      const key = explicitId ?? explicitName;
      if (!expectedQuestionIds.has(key)) {
        const kind = offerRanking ? '1688 Decisions' : 'Decisions';
        throw new TypeError(`Unexpected or foreign ${kind} answer key in ${label}.`);
      }
      if (chunkExpected?.size > 0 && !chunkExpected.has(key)) {
        throw new TypeError(`Cross-chunk mismatch: ${label} does not belong to requests[${responseIndex}].`);
      }
      if (answerByKey.has(key)) {
        const message = offerRanking
          ? `Duplicate 1688 Decisions answer in ${label}.`
          : `Duplicate Decisions answer "${key}" across responses.`;
        throw new TypeError(message);
      }
      chunkSeen.add(key);
      answerByKey.set(key, answer);
    }
    if (chunkExpected?.size > 0 && chunkSeen.size !== chunkExpected.size) {
      throw new TypeError(
        `Incomplete chunk response: responses[${responseIndex}] answered ${chunkSeen.size}/${chunkExpected.size} questions issued by requests[${responseIndex}].`,
      );
    }
  }
  return answerByKey;
}

export function parseDecisionChoice(answer, questionId, { allowedChoices, refusedValue, label }) {
  if (answer.type === 'refusal') {
    return { value: refusedValue, refused: true, probabilities: null };
  }
  if (answer.type !== 'choice') {
    throw new TypeError(`Unexpected answer type "${String(answer.type)}" for choice "${questionId}".`);
  }
  let probabilities = null;
  if (answer.choice_probabilities != null) {
    probabilities = validateChoiceProbabilitiesMap(answer.choice_probabilities, questionId, allowedChoices);
  }
  if (answer.probabilities != null) {
    const validated = validateChoiceProbabilitiesMap(answer.probabilities, questionId, allowedChoices);
    if (!probabilities) probabilities = validated;
  }
  let value = answer.value ?? answer.choice ?? null;
  if (value === null && probabilities) {
    let bestProbability = -1;
    for (const [choice, probability] of Object.entries(probabilities)) {
      if (probability > bestProbability) {
        value = choice;
        bestProbability = probability;
      }
    }
  }
  if (!allowedChoices.includes(value)) {
    throw new TypeError(
      `Invalid ${label} choice "${String(value)}" on "${questionId}"; expected one of ${allowedChoices.join(', ')}.`,
    );
  }
  return { value, refused: false, probabilities };
}

export function parseDecisionPredicate(answer, questionId, { offerRanking = false } = {}) {
  if (answer.type === 'refusal') {
    return { value: null, probability: null, refused: true };
  }
  if (answer.type !== 'predicate') {
    throw new TypeError(`Unexpected answer type "${String(answer.type)}" for predicate "${questionId}".`);
  }
  const probability = answer.probability ?? null;
  const value = answer.value ?? null;
  if (probability !== null) {
    const finite = typeof probability === 'number' && Number.isFinite(probability);
    if (!finite || probability < 0 || probability > 1) {
      if (offerRanking) {
        throw new RangeError(`Invalid predicate probability on "${questionId}"; must be finite in [0, 1].`);
      }
      if (!finite) {
        throw new TypeError(`Invalid non-finite predicate probability on "${questionId}".`);
      }
      throw new RangeError(`Invalid predicate probability (${probability}) on "${questionId}"; must be in [0, 1].`);
    }
  }
  if (value !== null && typeof value !== 'boolean') {
    throw new TypeError(`Predicate answer "${questionId}" value must be a boolean when provided.`);
  }
  if (value === null && probability === null) {
    const detail = offerRanking ? 'requires value or probability' : 'is missing both boolean value and numeric probability';
    throw new TypeError(`Predicate answer "${questionId}" ${detail}.`);
  }
  return { value, probability, refused: false };
}

function validateDecisionAnswerAgainstQuestion(item, matchedEntry) {
  if (item.type !== matchedEntry.questionType) {
    return `Decision answer "${matchedEntry.canonicalId}" returned type="${String(item.type)}", expected "${matchedEntry.questionType}".`;
  }

  if (item.probability !== undefined && item.probability !== null) {
    if (typeof item.probability !== 'number' || !Number.isFinite(item.probability) || item.probability < 0 || item.probability > 1) {
      return `Decision answer "${matchedEntry.canonicalId}" has invalid probability (${String(item.probability)}); expected [0, 1].`;
    }
  }

  if (matchedEntry.questionType === 'predicate') {
    if (item.choice_probabilities !== undefined || item.probabilities !== undefined) {
      return `Predicate answer "${matchedEntry.canonicalId}" must not include choice_probabilities.`;
    }
    if (item.value !== undefined && item.value !== null && typeof item.value !== 'boolean') {
      return `Predicate answer "${matchedEntry.canonicalId}" value must be boolean (got ${typeof item.value}).`;
    }
    const hasBool = typeof item.value === 'boolean';
    const hasProb = typeof item.probability === 'number';
    if (!hasBool && !hasProb) {
      return `Predicate answer "${matchedEntry.canonicalId}" requires boolean value or [0, 1] probability.`;
    }
    return null;
  }

  if (matchedEntry.questionType === 'choice') {
    const checkProbCollection = (probCollection, fieldName) => {
      if (Array.isArray(probCollection)) {
        const seenChoices = new Set();
        let sum = 0;
        for (let idx = 0; idx < probCollection.length; idx++) {
          const entry = probCollection[idx];
          if (!isPlainObject(entry)) {
            return `Choice answer "${matchedEntry.canonicalId}" ${fieldName}[${idx}] must be an object.`;
          }
          const choiceVal = typeof entry.value === 'string'
            ? entry.value.trim()
            : (typeof entry.choice === 'string' ? entry.choice.trim() : '');
          if (!choiceVal || !matchedEntry.allowedChoices.has(choiceVal)) {
            return `Choice answer "${matchedEntry.canonicalId}" ${fieldName}[${idx}] contains unrequested choice "${sanitizeDiagnosticText(choiceVal)}".`;
          }
          if (seenChoices.has(choiceVal)) {
            return `Choice answer "${matchedEntry.canonicalId}" ${fieldName} contains duplicate choice "${sanitizeDiagnosticText(choiceVal)}".`;
          }
          seenChoices.add(choiceVal);
          const pv = entry.probability;
          if (typeof pv !== 'number' || !Number.isFinite(pv) || pv < 0 || pv > 1) {
            return `Choice answer "${matchedEntry.canonicalId}" ${fieldName}["${sanitizeDiagnosticText(choiceVal)}"] is out of [0, 1].`;
          }
          sum += pv;
        }
        if (sum > 1.05) {
          return `Choice answer "${matchedEntry.canonicalId}" ${fieldName} probabilities sum to ${sum} (> 1.05).`;
        }
        return { count: seenChoices.size, error: null };
      }
      if (!isPlainObject(probCollection)) {
        return { count: 0, error: `Choice answer "${matchedEntry.canonicalId}" ${fieldName} must be an array or object.` };
      }
      const keys = Object.keys(probCollection);
      let sum = 0;
      for (const k of keys) {
        if (!matchedEntry.allowedChoices.has(k)) {
          return { count: 0, error: `Choice answer "${matchedEntry.canonicalId}" ${fieldName} contains unrequested choice "${sanitizeDiagnosticText(k)}".` };
        }
        const pv = probCollection[k];
        if (typeof pv !== 'number' || !Number.isFinite(pv) || pv < 0 || pv > 1) {
          return { count: 0, error: `Choice answer "${matchedEntry.canonicalId}" ${fieldName}["${sanitizeDiagnosticText(k)}"] is out of [0, 1].` };
        }
        sum += pv;
      }
      if (sum > 1.05) {
        return { count: 0, error: `Choice answer "${matchedEntry.canonicalId}" ${fieldName} probabilities sum to ${sum} (> 1.05).` };
      }
      return { count: keys.length, error: null };
    };

    let hasAnyChoiceProb = false;
    if (item.choice_probabilities !== undefined && item.choice_probabilities !== null) {
      const resCheck = checkProbCollection(item.choice_probabilities, 'choice_probabilities');
      if (typeof resCheck === 'string') return resCheck;
      if (resCheck.error) return resCheck.error;
      hasAnyChoiceProb = resCheck.count > 0;
    }
    if (item.probabilities !== undefined && item.probabilities !== null) {
      const resCheck = checkProbCollection(item.probabilities, 'probabilities');
      if (typeof resCheck === 'string') return resCheck;
      if (resCheck.error) return resCheck.error;
      hasAnyChoiceProb = hasAnyChoiceProb || resCheck.count > 0;
    }

    const selected = item.value ?? item.choice ?? null;
    if (selected !== null) {
      if (typeof selected !== 'string' || !matchedEntry.allowedChoices.has(selected.trim())) {
        return `Choice answer "${matchedEntry.canonicalId}" selected invalid option "${sanitizeDiagnosticText(String(selected))}".`;
      }
    } else if (!hasAnyChoiceProb) {
      return `Choice answer "${matchedEntry.canonicalId}" omitted both value and choice_probabilities.`;
    }
    return null;
  }

  if (matchedEntry.questionType === 'score') {
    const numVal = item.value ?? item.score;
    if (typeof numVal !== 'number' || !Number.isFinite(numVal)) {
      return `Score answer "${matchedEntry.canonicalId}" requires a finite numeric value.`;
    }
    if (matchedEntry.scoreMin !== null && numVal < matchedEntry.scoreMin) {
      return `Score answer "${matchedEntry.canonicalId}" (${numVal}) is below min (${matchedEntry.scoreMin}).`;
    }
    if (matchedEntry.scoreMax !== null && numVal > matchedEntry.scoreMax) {
      return `Score answer "${matchedEntry.canonicalId}" (${numVal}) exceeds max (${matchedEntry.scoreMax}).`;
    }
    return null;
  }

  return null;
}

// Both POST results and stored receipts must resolve the same question aliases and refusals.
export function mapDecisionAnswers(sanitizedBody, { aliasToEntry, questionEntries }, inspectAnswers, cleanRefusal) {
  const rawItems = Array.isArray(sanitizedBody.decisions)
    ? sanitizedBody.decisions
    : (Array.isArray(sanitizedBody.answers)
      ? sanitizedBody.answers
      : (Array.isArray(sanitizedBody.output) ? sanitizedBody.output : []));

  let refusalCount = 0;
  let mappingInvalidReason = null;
  const seenCanonicalIds = new Set();
  const byQuestionId = Object.create(null);
  const decisions = [];

  if (inspectAnswers) {
    for (let idx = 0; idx < rawItems.length; idx++) {
      const item = rawItems[idx];
      if (!item || typeof item !== 'object') {
        mappingInvalidReason = `Decision answer[${idx}] is not an object.`;
        break;
      }
      const itemAliases = [item.id, item.question_id, item.name]
        .filter(v => typeof v === 'string' && v.trim().length > 0)
        .map(v => v.trim());
      if (itemAliases.length === 0) {
        mappingInvalidReason = `Decision answer[${idx}] is missing explicit id/question_id/name.`;
        break;
      }

      let matchedEntry = null;
      for (const alias of itemAliases) {
        if (!Object.hasOwn(aliasToEntry, alias)) {
          mappingInvalidReason = `Decision response contained foreign question identifier "${sanitizeDiagnosticText(alias)}".`;
          break;
        }
        const candidateEntry = aliasToEntry[alias];
        if (matchedEntry && matchedEntry.canonicalId !== candidateEntry.canonicalId) {
          mappingInvalidReason = `Decision answer[${idx}] carried conflicting question identifiers.`;
          break;
        }
        matchedEntry = candidateEntry;
      }
      if (mappingInvalidReason || !matchedEntry) break;

      if (seenCanonicalIds.has(matchedEntry.canonicalId)) {
        mappingInvalidReason = `Decision response contained duplicate answer for question "${matchedEntry.canonicalId}".`;
        break;
      }
      seenCanonicalIds.add(matchedEntry.canonicalId);

      const isRefusal = item.type === 'refusal' || item.status === 'refused' ||
        (typeof item.refusal === 'string' && item.refusal.length > 0);
      const normalizedDecision = Object.assign(Object.create(null), item);
      normalizedDecision.id = matchedEntry.canonicalId;
      normalizedDecision.name = matchedEntry.canonicalName;
      if (isRefusal) {
        refusalCount++;
        normalizedDecision.type = 'refusal';
        normalizedDecision.refusal = cleanRefusal(item.refusal ?? item.reason ?? 'Question refused by model.');
      } else {
        const ansErr = validateDecisionAnswerAgainstQuestion(item, matchedEntry);
        if (ansErr) {
          mappingInvalidReason = ansErr;
          break;
        }
      }

      decisions.push(normalizedDecision);
      byQuestionId[matchedEntry.canonicalId] = normalizedDecision;
      if (matchedEntry.canonicalName !== matchedEntry.canonicalId) {
        byQuestionId[matchedEntry.canonicalName] = normalizedDecision;
      }
    }

    if (!mappingInvalidReason && seenCanonicalIds.size !== questionEntries.length) {
      mappingInvalidReason = `Decision response answered ${seenCanonicalIds.size} of ${questionEntries.length} requested questions.`;
    }
  }
  return { decisions, byQuestionId, mappingInvalidReason, refusalCount };
}
