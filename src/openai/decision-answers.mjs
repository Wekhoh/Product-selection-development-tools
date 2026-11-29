import { sanitizeDiagnosticText } from '../contracts.mjs';
import { isPlainObject } from '../utils/objects.mjs';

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
