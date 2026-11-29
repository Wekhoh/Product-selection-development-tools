import { assertNoRawPii, containsSecretToken, sanitizeDiagnosticText, sanitizeWorkflowEvidence } from '../contracts.mjs';
import { canonicalJson } from '../utils/objects.mjs';
import { OpenAiPolicyError } from './pricing.mjs';

const SHA256_HEX_WORD_RE = /\b[0-9a-f]{64}\b/gi;
const UUID_HEX_WORD_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

function maskHexIdsForPiiScan(value, seen = new Map(), depth = 0) {
  if (value === null || value === undefined || depth > 6) return value;
  if (typeof value === 'string') {
    return value
      .replace(SHA256_HEX_WORD_RE, '0'.repeat(64))
      .replace(UUID_HEX_WORD_RE, '00000000-0000-0000-0000-000000000000');
  }
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const arr = [];
    seen.set(value, arr);
    for (let i = 0; i < value.length; i++) {
      arr.push(maskHexIdsForPiiScan(value[i], seen, depth + 1));
    }
    return arr;
  }
  const copy = Object.create(null);
  seen.set(value, copy);
  for (const [k, v] of Object.entries(value)) {
    Object.defineProperty(copy, k, {
      value: maskHexIdsForPiiScan(v, seen, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

export function assertSafeStoredValue(value, label) {
  if (value === null || value === undefined) return;
  assertNoRawPii(maskHexIdsForPiiScan(value), label);
  if (containsSecretToken(value)) {
    throw new OpenAiPolicyError(
      `${label} contains a credential or secret token; redact before persisting to SQLite.`,
      { code: 'SECRET_TOKEN_DETECTED' },
    );
  }
}

export function sanitizeSafeNote(text, label = 'note') {
  if (text === null || text === undefined) return null;
  let cleaned = sanitizeDiagnosticText(String(text));
  cleaned = cleaned.replace(/\bBearer\s+\S+/gi, '[REDACTED_BEARER]').trim();
  if (!cleaned) return null;
  assertSafeStoredValue(cleaned, label);
  return cleaned;
}

export function serializeBatchManifest(manifest) {
  return canonicalJson(sanitizeWorkflowEvidence(manifest, 'batchManifest'));
}
