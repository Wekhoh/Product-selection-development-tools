import { safeMicrosToNumber } from './pricing.mjs';

/**
 * Reconcile parsed Batch `output_file` and `error_file` results by `custom_id`, preserving
 * submitted manifest order (preventing out-of-order misalignment), surfacing partial successes,
 * error lines, missing/expired items, duplicates, unexpected IDs, and known vs unknown spend.
 */
export function reconcileBatchFilesByCustomId({
  parsedOutput = null,
  parsedError = null,
  manifestCustomIds = null,
  batchStatus = null,
  outputFileError = null,
  errorFileError = null,
} = {}) {
  const outputById = parsedOutput?.by_custom_id ?? Object.create(null);
  const errorById = parsedError?.by_custom_id ?? Object.create(null);
  const outputIds = Object.keys(outputById);
  const errorIds = Object.keys(errorById);
  const hasManifest = Array.isArray(manifestCustomIds) && manifestCustomIds.length > 0;
  const manifestSet = hasManifest ? new Set(manifestCustomIds) : null;

  const duplicateCustomIds = [];
  const unexpectedCustomIds = [];
  const missingCustomIds = [];
  const succeededCustomIds = [];
  const failedCustomIds = [];
  const items = [];
  const byCustomId = Object.create(null);

  const observedUnion = [...new Set([...outputIds, ...errorIds])];
  for (const cid of observedUnion) {
    if (Object.hasOwn(outputById, cid) && Object.hasOwn(errorById, cid)) {
      duplicateCustomIds.push(cid);
    }
    if (manifestSet && !manifestSet.has(cid)) {
      unexpectedCustomIds.push(cid);
    }
  }

  const orderedIds = hasManifest ? manifestCustomIds : observedUnion;
  let nonConflictKnownMicrosBig = 0n;
  for (const cid of orderedIds) {
    const inOut = Object.hasOwn(outputById, cid);
    const inErr = Object.hasOwn(errorById, cid);
    let entry;
    if (inOut && inErr) {
      entry = {
        custom_id: cid,
        ok: false,
        usable: false,
        status: 'duplicate_conflict',
        source_file: 'both',
        http_status: outputById[cid].http_status ?? errorById[cid].http_status ?? null,
        content_status: 'invalid',
        error: `Duplicate custom_id "${cid}" appeared in both output_file and error_file.`,
        output_entry: outputById[cid],
        error_entry: errorById[cid],
        usage: null,
        usage_cost_micros: null,
      };
      failedCustomIds.push(cid);
    } else if (inOut) {
      entry = { ...outputById[cid], source_file: 'output_file' };
      if (Number.isSafeInteger(entry.usage_cost_micros) && entry.usage_cost_micros > 0) {
        nonConflictKnownMicrosBig += BigInt(entry.usage_cost_micros);
      }
      if (entry.usable === true) {
        succeededCustomIds.push(cid);
      } else {
        failedCustomIds.push(cid);
      }
    } else if (inErr) {
      entry = { ...errorById[cid], source_file: 'error_file' };
      if (Number.isSafeInteger(entry.usage_cost_micros) && entry.usage_cost_micros > 0) {
        nonConflictKnownMicrosBig += BigInt(entry.usage_cost_micros);
      }
      failedCustomIds.push(cid);
    } else {
      missingCustomIds.push(cid);
      const missingStatus = batchStatus === 'expired'
        ? 'expired'
        : (batchStatus === 'cancelled' ? 'cancelled' : 'missing');
      entry = {
        custom_id: cid,
        ok: false,
        usable: false,
        status: missingStatus,
        source_file: null,
        http_status: null,
        content_status: 'missing',
        error: missingStatus === 'expired'
          ? 'Batch item did not complete before batch expiry.'
          : (missingStatus === 'cancelled'
            ? 'Batch item did not complete before batch cancellation.'
            : 'Batch item missing from both output_file and error_file.'),
        usage: null,
        usage_cost_micros: null,
      };
    }
    items.push(entry);
    byCustomId[cid] = entry;
  }

  // Exclude duplicate_conflict & unexpected lines from known_usage_cost_micros to prevent
  // double-counting the same response across output_file + error_file (which would trip USAGE_REDUCTION_FORBIDDEN).
  const knownUsageMicrosBig = (duplicateCustomIds.length === 0 && unexpectedCustomIds.length === 0)
    ? BigInt(parsedOutput?.known_usage_cost_micros ?? 0) + BigInt(parsedError?.known_usage_cost_micros ?? 0)
    : nonConflictKnownMicrosBig;
  const knownUsageCostMicros = safeMicrosToNumber(knownUsageMicrosBig);
  const hasUnknownUsage = Boolean(
    outputFileError ||
    errorFileError ||
    parsedOutput?.has_unknown_usage ||
    parsedError?.has_unknown_usage ||
    missingCustomIds.length > 0 ||
    duplicateCustomIds.length > 0 ||
    unexpectedCustomIds.length > 0 ||
    (!parsedOutput && !parsedError && orderedIds.length > 0),
  );
  const partialSuccess =
    succeededCustomIds.length > 0 &&
    (failedCustomIds.length > 0 || missingCustomIds.length > 0 || Boolean(parsedError) || Boolean(errorFileError));

  return {
    total_expected: hasManifest ? manifestCustomIds.length : items.length,
    output_line_count: parsedOutput?.total_lines ?? 0,
    error_line_count: parsedError?.total_lines ?? 0,
    succeeded_count: succeededCustomIds.length,
    failed_count: failedCustomIds.length,
    missing_count: missingCustomIds.length,
    partial_success: partialSuccess,
    known_usage_cost_micros: knownUsageCostMicros,
    total_usage_cost_micros: hasUnknownUsage ? null : knownUsageCostMicros,
    has_unknown_usage: hasUnknownUsage,
    ...(outputFileError ? { output_file_error: outputFileError } : {}),
    ...(errorFileError ? { error_file_error: errorFileError } : {}),
    succeeded_custom_ids: succeededCustomIds,
    failed_custom_ids: failedCustomIds,
    missing_custom_ids: missingCustomIds,
    duplicate_custom_ids: duplicateCustomIds,
    unexpected_custom_ids: unexpectedCustomIds,
    items,
    by_custom_id: byCustomId,
  };
}
