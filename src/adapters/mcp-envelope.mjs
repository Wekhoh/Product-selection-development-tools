/**
 * Shared MCP envelope unwrapping & upstream error/empty-receipt guards across SellerSprite, SIF, and SP-API.
 */
import { isAbsolute, normalize, relative, resolve, sep } from 'node:path';

export function resolveReceiptFile(baseDir, file) {
  const basePrefix = relative(process.cwd(), resolve(baseDir));
  if (isAbsolute(file) || /^[.]local[/\\]/.test(file) ||
      (basePrefix && normalize(file).startsWith(basePrefix + sep))) return resolve(file);
  return resolve(baseDir, file);
}

export function coversNewListingCondition(condition) {
  return !String(condition ?? '').trim() || /^(?:new|new_new)$/i.test(String(condition).trim());
}

export function listingRestrictionRequestScope(request) {
  const params = request?.params ?? request;
  const parameters = params?.parameters ?? params;
  const query = parameters?.query ?? parameters;
  return { asin: query?.asin ?? parameters?.asin ?? params?.asin,
    conditionType: query?.conditionType ?? parameters?.conditionType ?? params?.conditionType };
}

function bindRestrictionsScope(body, ...wrappers) {
  if (!Array.isArray(body?.restrictions) && !Array.isArray(body?.listings_restrictions)) return body;
  const scopes = [body, ...wrappers].filter(Boolean).flatMap(scope =>
    scope.request ? [scope, listingRestrictionRequestScope(scope.request)] : [scope]);
  const asins = new Set(scopes.map(scope => scope.asin).filter(Boolean).map(value => String(value).trim().toUpperCase()));
  if (asins.size > 1) throw new TypeError('Conflicting ASINs in SP-API listingsRestrictions receipt.');
  const conditions = scopes.map(scope => scope.conditionType).filter(Boolean);
  const conditionType = conditions.find(value => !coversNewListingCondition(value)) ?? conditions[0];
  return { ...body, ...(asins.size ? { asin: [...asins][0] } : {}), ...(conditionType ? { conditionType } : {}) };
}

function markdownResponse(text, wrapper) {
  const section = /^### Response Body\s*```json\s*([\s\S]*?)```[ \t]*\r?$/m.exec(text);
  if (!section) return null;
  const request = text.slice(0, section.index);
  return bindRestrictionsScope(JSON.parse(section[1]), wrapper, {
    asin: /[?&]asin=([A-Z0-9]{10})\b/i.exec(request)?.[1],
    conditionType: /[?&]conditionType=([\w-]+)/i.exec(request)?.[1],
  });
}

function wrappedMarkdown(payload) {
  const blocks = Array.isArray(payload) ? payload : payload?.content;
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      const body = typeof block?.text === 'string' ? markdownResponse(block.text, payload) : null;
      if (body !== null) return body;
    }
  }
  return null;
}

export function parseMcpReceiptText(rawText, filePath) {
  const text = rawText.replace(/^(?:Created At:[^\r\n]*\r?\n|Completed At:[^\r\n]*\r?\n|Command exited[^\r\n]*\r?\n|Command output:\r?\n|\s)+/, '').trim();
  try {
    const decoded = /^[\[{]/.test(text) ? JSON.parse(text) : markdownResponse(text) ?? JSON.parse(text);
    return isPayloadUpstreamFailure(decoded) ? decoded : wrappedMarkdown(decoded) ?? decoded;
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
  if (typeof rawPayload === 'string') return markdownResponse(rawPayload);
  if (!rawPayload || typeof rawPayload !== 'object') return rawPayload;
  if (isFailedOrEmptyRawReceipt(rawPayload)) return null;
  const body = wrappedMarkdown(rawPayload);
  if (body !== null) return body;
  if (rawPayload.structuredContent?.data !== undefined) {
    return bindRestrictionsScope(rawPayload.structuredContent.data, rawPayload, rawPayload.structuredContent);
  }
  if (rawPayload.data !== undefined && typeof rawPayload.data === 'object') return bindRestrictionsScope(rawPayload.data, rawPayload);
  const blocks = Array.isArray(rawPayload) && rawPayload.some(block => block?.type === 'text') ? rawPayload : rawPayload.content;
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (typeof block?.text === 'string') {
        const s = block.text.trim();
        if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
          let parsed;
          try { parsed = JSON.parse(s); } catch { continue; }
          if (hasEnvelopeFailureMarkers(parsed)) return null;
          if (parsed?.data !== undefined && typeof parsed.data === 'object') {
            return hasEnvelopeFailureMarkers(parsed.data) ? null : bindRestrictionsScope(parsed.data, parsed, rawPayload);
          }
          return bindRestrictionsScope(parsed, rawPayload);
        }
      }
    }
    if (Array.isArray(rawPayload)) return null;
  }
  return bindRestrictionsScope(rawPayload);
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

