import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertNoRawPii, containsSecretToken } from './contracts.mjs';
import { isPayloadUpstreamFailure, parseMcpReceiptText } from './adapters/mcp-envelope.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';
import { spApiObservationSpec } from './provider-guards.mjs';

function verifiedCachedLookup(reservation, baseDir = process.cwd()) {
  if (!reservation.reused) return reservation;
  const unavailable = () => ({
    ...reservation, payload: null, reused: false, completed: false,
    reason: 'completed_receipt_unavailable',
  });
  const digest = reservation.payload_sha256;
  if (!digest) return unavailable();
  if (reservation.payload != null && sha256Hex(canonicalJson(reservation.payload)) === digest) {
    return isPayloadUpstreamFailure(reservation.payload) ? unavailable() : reservation;
  }
  if (!reservation.raw_artifact_path) return unavailable();
  try {
    const bytes = readFileSync(resolve(baseDir, reservation.raw_artifact_path));
    const payload = parseMcpReceiptText(bytes.toString('utf8'), reservation.raw_artifact_path);
    if (sha256Hex(bytes) !== digest && sha256Hex(canonicalJson(payload)) !== digest) return unavailable();
    if (isPayloadUpstreamFailure(payload) || containsSecretToken(payload)) return unavailable();
    assertNoRawPii(payload, 'Cached provider receipt');
    return { ...reservation, payload };
  } catch {
    return unavailable();
  }
}

export function reuseReservedProviderLookup(store, reservation, baseDir) {
  if (reservation.reason === 'no_retry_locked_historical_attempt') {
    // A signed no-retry receipt can still be read. A broader semantic lock
    // alone never substitutes the result of different request parameters.
    const row = store.getAttempt(reservation.blocking_attempt_id);
    if (row?.status === 'completed' && row.logical_request_key === reservation.logical_request_key) {
      return verifiedCachedLookup({
        ...reservation, reason: 'cached_completed_request', reused: true, completed: true,
        attempt_id: row.attempt_id, payload: row.response_payload_json ? JSON.parse(row.response_payload_json) : null,
        raw_artifact_path: row.raw_artifact_path, payload_sha256: row.payload_sha256,
      }, baseDir);
    }
  }
  return verifiedCachedLookup(reservation, baseDir);
}

/** A provider hook supplies the host transport. SQLite owns the reservation and verified replay. */
export function executeProviderLookup(store, spec, callTool) {
  const request = spApiObservationSpec(spec);
  const cached = store.completedProviderLookup(request);
  if (cached) return cached;
  if (typeof callTool !== 'function') {
    return { completed: false, reused: false, status: 'pending_evidence',
      reason: '缺少已核实的原件或只读连接器：' + request.provider + '/' + request.tool_name };
  }
  return store.executeGuardedRequest({ ...request, reuse_completed: true, join_in_flight: true }, async ({ attempt_id }) => {
    spec.onReserved?.(attempt_id);
    const raw = await callTool(request.tool_name, request.params, { attempt_id, marketplace: request.marketplace, provider: request.provider });
    if (raw == null) return null;
    if (raw.not_dispatched === true) return raw;
    return { payload: raw, remaining_units_before: spec.remaining_units_before };
  });
}
