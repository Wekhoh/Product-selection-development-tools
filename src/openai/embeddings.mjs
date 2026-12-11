import { assertNoRawPii, containsSecretToken, redactContactText } from '../contracts.mjs';
import { canonicalJson, sha256Hex } from '../utils/objects.mjs';

export const EMBEDDING_MODEL = 'text-embedding-3-small';
// A shortened v3 embedding occupies one KiB per lead in SQLite.
export const EMBEDDING_DIMENSIONS = 256;

export function cosineSimilarity(left, right) {
  if (!(left instanceof Float32Array) || !(right instanceof Float32Array) || !left.length || left.length !== right.length) return null;
  let dot = 0, leftNorm = 0, rightNorm = 0;
  for (let i = 0; i < left.length; i++) {
    dot += left[i] * right[i];
    leftNorm += left[i] * left[i];
    rightNorm += right[i] * right[i];
  }
  const value = dot / Math.sqrt(leftNorm * rightNorm);
  return Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : null;
}

export function embeddingVector(body, request) {
  const values = body?.data?.[0]?.embedding;
  if (body?.model !== request.model || body?.data?.length !== 1 || body.data[0].index !== 0 ||
      !Array.isArray(values) || values.length !== request.dimensions || !values.every(Number.isFinite)) return null;
  const vector = Float32Array.from(values);
  return cosineSimilarity(vector, vector) == null ? null : vector;
}

export function storedVector(bytes) {
  if (!bytes?.byteLength || bytes.byteLength % Float32Array.BYTES_PER_ELEMENT) return null;
  return new Float32Array(Uint8Array.from(bytes).buffer);
}

export function semanticText(row) {
  const fields = [row.title ?? row.phrase_or_title ?? row.canonical_label, row.buyer_task,
    row.raw_excerpt ?? row.metadata?.text, row.physical_spec, row.semantic_origins];
  const text = fields.filter(value => value != null && value !== '').map(value =>
    typeof value === 'string' ? value.trim() : canonicalJson(value)).join('\n');
  return redactContactText(text);
}

export async function embedText(input, { client, enabled = false, policy = {}, dimensions = EMBEDDING_DIMENSIONS } = {}) {
  if (typeof input !== 'string' || !input.trim()) return null;
  if (containsSecretToken(input)) throw new TypeError('Embedding input contains a credential.');
  const text = redactContactText(input.trim());
  assertNoRawPii(text, 'embedding input');
  if (!Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > 1536) throw new RangeError('Invalid small embedding dimensions.');
  if (!client) return null;
  const request = { model: EMBEDDING_MODEL, input: text, dimensions, encoding_format: 'float' };
  const accountScope = policy.accountScope ?? client.defaultAccountScope;
  const logicalRequestId = 'embedding:' + sha256Hex(canonicalJson([accountScope, request]));
  const ledger = policy.ledger ?? client.ledger;
  const cached = () => ledger.getAttemptByLogicalId(logicalRequestId, { accountScope });
  const read = row => row.status === 'completed' && row.content_status === 'usable'
    ? client.replayWorkflowReceipt(row.attempt_id, request, { ...policy, accountScope }).vector : null;
  const prior = cached();
  if (prior) return read(prior);
  if (!enabled || policy.cacheOnly === true) return null;
  try {
    return await client.createEmbedding(request, { ...policy, accountScope, logicalRequestId, maxRetries: 0 });
  } catch (error) {
    if (error.code === 'DUPLICATE_LOGICAL_REQUEST' && cached()) return read(cached());
    throw error;
  }
}
