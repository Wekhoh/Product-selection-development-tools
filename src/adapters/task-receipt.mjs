import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { redactRawEmails } from '../contracts.mjs';
import { canonicalJson, isPlainObject, sha256Hex } from '../utils/objects.mjs';

// This receipt identity survives request template changes. It binds the
// original paid attempt to its source input and accepted structured result.
export function workflowFactDigest({ task, accountScope, inputSha256, requestId, model, result }) {
  return sha256Hex(canonicalJson([task, accountScope, inputSha256, requestId, model, result]));
}

export function unwrapCliTaskPayload(raw, { preserveEvidenceReviewEnvelope = false } = {}) {
  if (!isPlainObject(raw)) return raw;
  const scrubbed = redactRawEmails(raw);
  if (preserveEvidenceReviewEnvelope && (scrubbed.review_id || isPlainObject(scrubbed.review))) {
    return scrubbed;
  }
  return scrubbed?.result ?? scrubbed?.ranking ?? scrubbed?.output?.parsed ?? scrubbed?.output?.result ?? scrubbed?.parsed ?? scrubbed;
}

export function loadJsonRelative(baseDir, relPath, opts = {}) {
  const abs = resolve(baseDir, String(relPath).trim());
  return unwrapCliTaskPayload(JSON.parse(readFileSync(abs, 'utf8')), opts);
}

export function readOfferRankReceipt(input, baseDir) {
  const file = input.offer_rank_receipt_file ?? input.search_offer_rank_receipt_file;
  if (typeof file === 'string' && file.trim()) return loadJsonRelative(baseDir, file);
  return unwrapCliTaskPayload(input.offer_rank_receipt ?? input.search_offer_rank_receipt);
}
