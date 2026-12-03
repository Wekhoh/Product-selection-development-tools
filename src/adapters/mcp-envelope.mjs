/**
 * Shared MCP envelope unwrapping & upstream error/empty-receipt guards across SellerSprite, SIF, and SP-API.
 */
export function parseMcpReceiptText(rawText, filePath) {
  const text = rawText.replace(/^(?:Created At:[^\r\n]*\r?\n|Completed At:[^\r\n]*\r?\n|Command exited[^\r\n]*\r?\n|Command output:\r?\n|\s)+/, '').trim();
  try {
    return JSON.parse(text);
  } catch (error) {
    const split = text.lastIndexOf('\n');
    if (split !== -1) {
      try {
        const head = JSON.parse(text.slice(0, split));
        const trailer = JSON.parse(text.slice(split + 1));
        const [key] = Object.keys(trailer);
        if (head && typeof head === 'object' && !Array.isArray(head) && Object.keys(trailer).length === 1 &&
            ['billing', '_billing', '_quota'].includes(key) && trailer[key] && typeof trailer[key] === 'object') {
          return { ...trailer, ...head };
        }
      } catch { /* Report the original parse error with its source file. */ }
    }
    throw new TypeError('Invalid JSON receipt ' + filePath + ': ' + error.message);
  }
}

export function inspectMcpReceiptBilling(payload, { remainingUnitsBefore = null } = {}) {
  const result = { sif: null, ss_mcp: null, is_error: false };
  const units = raw => {
    const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const visit = (value, depth) => {
    if (value == null || depth > 5) return;
    if (typeof value === 'string') {
      if (/^\s*[\[{]/.test(value)) {
        try { visit(JSON.parse(value), depth + 1); } catch { /* Non-JSON tool text. */ }
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const block of value) visit(block, depth + 1);
      return;
    }
    if (typeof value !== 'object') return;
    if (value.isError === true || value.is_error === true) result.is_error = true;
    result.sif ??= units(value._quota?.costThisCall ?? value.quota?.costThisCall ?? value.billing?.costPoints ?? value.costThisCall ?? value.costPoints);
    result.ss_mcp ??= units(value._billing?.chargedUnits ?? value.billing?.chargedUnits ?? value.chargedUnits);
    const before = units(value.remainingUnitsBefore ?? remainingUnitsBefore);
    const after = units(value.remainingUnits);
    if (before !== null && after !== null && before >= after) measuredDelta ??= before - after;
    for (const key of ['billing', '_billing', '_quota', 'quota', 'structuredContent', 'content', 'response', 'result', 'data', 'text']) {
      if (value[key] != null) visit(value[key], depth + 1);
    }
  };
  let measuredDelta = null;
  visit(payload, 0);
  result.ss_mcp ??= measuredDelta;
  return result;
}

export function hasUpstreamErrorMarkers(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.isError === true) return true;
  if (obj.error !== undefined && obj.error !== null && obj.error !== false && obj.error !== '') return true;
  if (Array.isArray(obj.errors) && obj.errors.length > 0) return true;
  if (obj.status === 'failed' || obj.status === 'error') return true;
  if (obj.code !== undefined && obj.code !== null && !['OK', '0', 0, 200].includes(obj.code)) {
    return true;
  }
  return false;
}

export function isPayloadUpstreamFailure(rawPayload, depth = 0, seen = new Set()) {
  if (!rawPayload || typeof rawPayload !== 'object' || depth > 5 || seen.has(rawPayload)) return false;
  seen.add(rawPayload);
  if (hasUpstreamErrorMarkers(rawPayload)) return true;
  for (const key of ['structuredContent', 'data', 'result', 'response', 'payload']) {
    const child = rawPayload[key];
    if (child && typeof child === 'object' && isPayloadUpstreamFailure(child, depth + 1, seen)) {
      return true;
    }
  }
  if (Array.isArray(rawPayload.content)) {
    for (const block of rawPayload.content) {
      if (block?.isError === true) return true;
      if (typeof block?.text === 'string') {
        const s = block.text.trim();
        if (s.startsWith('{') && s.endsWith('}')) {
          try {
            const parsed = JSON.parse(s);
            if (isPayloadUpstreamFailure(parsed, depth + 1, seen)) return true;
          } catch { /* ignore */ }
        }
      }
    }
  }
  return false;
}

export function hasEnvelopeFailureMarkers(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (hasUpstreamErrorMarkers(obj)) return true;
  if (obj.dataStatus === 'NO_DATA') return true;
  return false;
}

export function isFailedOrEmptyRawReceipt(rawPayload) {
  if (!rawPayload || typeof rawPayload !== 'object') return true;
  if (isPayloadUpstreamFailure(rawPayload)) return true;
  if (hasEnvelopeFailureMarkers(rawPayload)) return true;
  if (hasEnvelopeFailureMarkers(rawPayload.structuredContent)) return true;
  if (hasEnvelopeFailureMarkers(rawPayload.structuredContent?.data)) return true;
  if (hasEnvelopeFailureMarkers(rawPayload.data)) return true;
  return false;
}

export function unwrapMcpEnvelope(rawPayload) {
  if (!rawPayload || typeof rawPayload !== 'object') return rawPayload;
  if (isFailedOrEmptyRawReceipt(rawPayload)) return null;
  if (rawPayload.structuredContent?.data !== undefined) return rawPayload.structuredContent.data;
  if (rawPayload.data !== undefined && typeof rawPayload.data === 'object') return rawPayload.data;
  if (Array.isArray(rawPayload.content)) {
    for (const block of rawPayload.content) {
      if (typeof block?.text === 'string') {
        const s = block.text.trim();
        if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
          try {
            const parsed = JSON.parse(s);
            if (hasEnvelopeFailureMarkers(parsed)) return null;
            if (parsed?.data !== undefined && typeof parsed.data === 'object') {
              return hasEnvelopeFailureMarkers(parsed.data) ? null : parsed.data;
            }
            return parsed;
          } catch { /* ignore */ }
        }
      }
    }
  }
  return rawPayload;
}

export function isFailedUnwrappedBody(unwrapped) {
  if (!unwrapped || typeof unwrapped !== 'object') return true;
  if (Array.isArray(unwrapped)) return unwrapped.length === 0;
  if (hasEnvelopeFailureMarkers(unwrapped)) return true;
  return false;
}

export function terminalReceiptPage(raw) {
  const body = unwrapMcpEnvelope(raw);
  const page = body?.page ?? body?.data?.page ?? body;
  if (page?.truncated === true || body?.truncated === true) return false;
  // Pages with more rows may still have a separately verified sales-floor stop.
  return page?.hasMore === false ? true : null;
}

