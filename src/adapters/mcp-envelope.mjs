/**
 * Shared MCP envelope unwrapping & upstream error/empty-receipt guards across SellerSprite, SIF, and SP-API.
 */
import { isAbsolute, normalize, relative, resolve, sep } from 'node:path';

// MCP may carry the JSON business response as text. Billing, error inspection
// and body extraction all inspect that same block for different fields.
const parsedTextBlocks = new WeakMap();
export function mcpTextBlockJson(block) {
  if (typeof block?.text !== 'string') return null;
  const cached = parsedTextBlocks.get(block);
  if (cached?.text === block.text) return cached.value;
  const text = block.text.trim();
  let value = null;
  if (text.startsWith('{') || text.startsWith('[')) {
    try { value = JSON.parse(text); } catch { /* Tool text can be prose. */ }
  }
  parsedTextBlocks.set(block, { text: block.text, value });
  return value;
}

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
    conditionType: query?.conditionType ?? query?.conditiontype ?? parameters?.conditionType ?? parameters?.conditiontype ??
      params?.conditionType ?? params?.conditiontype };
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

const spApiErrorHeading = /^\s*# SP-API Request Error(?:\s|$)/i;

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

export function parseMcpReceiptText(rawText, filePath, parseDocument = JSON.parse) {
  const text = rawText.replace(/^(?:Created At:[^\r\n]*\r?\n|Completed At:[^\r\n]*\r?\n|Command exited[^\r\n]*\r?\n|Command output:\r?\n|\s)+/, '').trim();
  if (spApiErrorHeading.test(text)) return text;
  try {
    const decoded = /^[\[{]/.test(text) ? parseDocument(text) : markdownResponse(text) ?? parseDocument(text);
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
    if (value.text != null) visit(mcpTextBlockJson(value), depth + 1);
    for (const key of ['billing', '_billing', '_quota', 'quota', 'structuredContent', 'content', 'response', 'result', 'data']) {
      if (value[key] != null) visit(value[key], depth + 1);
    }
  };
  let measuredDelta = null;
  visit(payload, 0);
  result.ss_mcp ??= measuredDelta;
  return result;
}

function isBusinessItemOrPromoRecord(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return Boolean(
    obj.asin !== undefined ||
    obj.rank !== undefined ||
    obj.discount !== undefined ||
    obj.discountPct !== undefined ||
    obj.discountUsd !== undefined ||
    obj.promo !== undefined ||
    obj.coupon !== undefined ||
    obj.keyword !== undefined ||
    obj.offer_id !== undefined,
  );
}

export function hasUpstreamErrorMarkers(obj, { isEnvelopeLevel = true } = {}) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.isError === true || obj.is_error === true) return true;
  if (obj.error !== undefined && obj.error !== null && obj.error !== false && obj.error !== '') return true;
  if (Array.isArray(obj.errors) && obj.errors.length > 0) return true;
  if (obj.status === 'failed' || obj.status === 'error') return true;
  if (isEnvelopeLevel && !isBusinessItemOrPromoRecord(obj) && obj.code !== undefined && obj.code !== null) {
    const normCode = typeof obj.code === 'string' ? obj.code.trim().toUpperCase() : obj.code;
    if (!['OK', 'SUCCESS', '0', '200', 0, 200].includes(normCode)) {
      return true;
    }
  }
  return false;
}

export function isPayloadUpstreamFailure(rawPayload, depth = 0, seen = new Set()) {
  if (typeof rawPayload === 'string') return spApiErrorHeading.test(rawPayload);
  if (!rawPayload || typeof rawPayload !== 'object' || depth > 5 || seen.has(rawPayload)) return false;
  seen.add(rawPayload);
  if (!Array.isArray(rawPayload) && hasUpstreamErrorMarkers(rawPayload, { isEnvelopeLevel: true })) return true;
  for (const key of ['structuredContent', 'data', 'result', 'response', 'payload']) {
    const child = rawPayload[key];
    if (child && typeof child === 'object' && !Array.isArray(child) && isPayloadUpstreamFailure(child, depth + 1, seen)) {
      return true;
    }
  }
  const blocks = Array.isArray(rawPayload) ? rawPayload : rawPayload.content;
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (block?.isError === true || block?.is_error === true || spApiErrorHeading.test(block?.text ?? '')) return true;
      if (isPayloadUpstreamFailure(mcpTextBlockJson(block), depth + 1, seen)) return true;
    }
  }
  return false;
}

export function hasEnvelopeFailureMarkers(obj, options = {}) {
  if (!obj || typeof obj !== 'object') return false;
  if (hasUpstreamErrorMarkers(obj, options)) return true;
  if (obj.dataStatus === 'NO_DATA') return true;
  return false;
}

function hasNoDataSentinel(rawPayload) {
  if (!rawPayload || typeof rawPayload !== 'object') return false;
  return (
    rawPayload.dataStatus === 'NO_DATA' ||
    rawPayload.structuredContent?.dataStatus === 'NO_DATA' ||
    rawPayload.structuredContent?.data?.dataStatus === 'NO_DATA' ||
    rawPayload.data?.dataStatus === 'NO_DATA'
  );
}

function attachNoDataSentinel(body, outerNoData) {
  if (!outerNoData || !body || typeof body !== 'object' || Array.isArray(body)) return body;
  return body.dataStatus === 'NO_DATA' ? body : { ...body, dataStatus: 'NO_DATA' };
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
  if (isPayloadUpstreamFailure(rawPayload)) return null;
  if (typeof rawPayload === 'string') return markdownResponse(rawPayload);
  if (!rawPayload || typeof rawPayload !== 'object') return rawPayload;
  const outerNoData = hasNoDataSentinel(rawPayload);
  const body = wrappedMarkdown(rawPayload);
  if (body !== null) return attachNoDataSentinel(body, outerNoData);
  if (rawPayload.structuredContent?.data !== undefined) {
    const inner = bindRestrictionsScope(rawPayload.structuredContent.data, rawPayload, rawPayload.structuredContent);
    return attachNoDataSentinel(inner, outerNoData);
  }
  if (rawPayload.data !== undefined && typeof rawPayload.data === 'object') {
    return attachNoDataSentinel(bindRestrictionsScope(rawPayload.data, rawPayload), outerNoData);
  }
  const blocks = Array.isArray(rawPayload) && rawPayload.some(block => block?.type === 'text') ? rawPayload : rawPayload.content;
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (typeof block?.text === 'string') {
        const s = block.text.trim();
        if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
          const parsed = mcpTextBlockJson(block);
          if (!parsed) continue;
          if (isPayloadUpstreamFailure(parsed)) return null;
          const parsedNoData = outerNoData || parsed?.dataStatus === 'NO_DATA' || parsed?.data?.dataStatus === 'NO_DATA';
          if (parsed?.data !== undefined && typeof parsed.data === 'object') {
            return isPayloadUpstreamFailure(parsed.data)
              ? null
              : attachNoDataSentinel(bindRestrictionsScope(parsed.data, parsed, rawPayload), parsedNoData);
          }
          return attachNoDataSentinel(bindRestrictionsScope(parsed, rawPayload), parsedNoData);
        }
      }
    }
    if (Array.isArray(rawPayload)) return null;
  }
  const structured = rawPayload.structuredContent;
  const demandReport = structured?.dataStatus === 'NO_DATA' ||
    (structured?.dataStatus === 'OK' && ('ratioComparison' in structured || 'nodePath' in structured));
  if (demandReport || (Array.isArray(structured?.items) && structured.page)) {
    return attachNoDataSentinel(structured, outerNoData);
  }
  return attachNoDataSentinel(bindRestrictionsScope(rawPayload), outerNoData);
}

export function isFailedUnwrappedBody(unwrapped) {
  if (!unwrapped || typeof unwrapped !== 'object') return true;
  if (Array.isArray(unwrapped)) return unwrapped.length === 0;
  if (hasEnvelopeFailureMarkers(unwrapped)) return true;
  return false;
}

// Some providers report page counts rather than a cursor. An absent marker leaves a partial catalog.
export function receiptPagination(raw) {
  const body = unwrapMcpEnvelope(raw);
  const page = body?.data?.page ?? body?.page ?? body;
  if (!page || isFailedOrEmptyRawReceipt(raw)) return null;
  if (page.hasMore === true || page.nextCursor || page.truncated === true) return false;
  const terminal = terminalReceiptPage(raw);
  if (terminal === true) return true;
  const current = Number(page.pageNum ?? page.pageNumber ?? page.currentPage);
  const total = Number(page.totalPages ?? page.pages);
  if (current > 0 && total >= current) return current === total;
  return null;
}

export function terminalReceiptPage(raw) {
  if (isFailedOrEmptyRawReceipt(raw)) return false;
  const body = unwrapMcpEnvelope(raw);
  const page = body?.page ?? body?.data?.page ?? body;
  if (page?.truncated === true || body?.truncated === true) return false;
  if (page && Object.hasOwn(page, 'nextCursor')) return !page.nextCursor && page.hasMore !== true;
  // Pages with more rows may still have a separately verified sales-floor stop.
  return page?.hasMore === false ? true : null;
}

