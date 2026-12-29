/**
 * Shared MCP envelope unwrapping & upstream error/empty-receipt guards across SellerSprite, SIF, and SP-API.
 */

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
    try {
      value = JSON.parse(text);
    } catch {
      /* Tool text can be prose. */
    }
  }
  parsedTextBlocks.set(block, { text: block.text, value });
  return value;
}

export function coversNewListingCondition(condition) {
  return !String(condition ?? '').trim() || /^(?:new|new_new)$/i.test(String(condition).trim());
}

function requestScope(request) {
  const params = request?.params ?? request;
  const parameters = params?.parameters ?? params;
  const query = parameters?.query ?? parameters;
  return {
    asin: query?.asin ?? parameters?.asin ?? parameters?.Asin ?? params?.asin,
    sellerId: query?.sellerId ?? parameters?.sellerId,
    marketplaceIds: query?.marketplaceIds ?? query?.marketplaceId ?? parameters?.marketplaceIds,
    conditionType:
      query?.conditionType ??
      query?.conditiontype ??
      parameters?.conditionType ??
      parameters?.conditiontype ??
      params?.conditionType ??
      params?.conditiontype,
  };
}

function bindRestrictionsScope(body, ...wrappers) {
  if (!Array.isArray(body?.restrictions) && !Array.isArray(body?.listings_restrictions)) return body;
  const scopes = [body, ...wrappers]
    .filter(Boolean)
    .flatMap((scope) => (scope.request ? [scope, requestScope(scope.request)] : [scope]));
  const asins = new Set(
    scopes
      .map((scope) => scope.asin)
      .filter(Boolean)
      .map((value) => String(value).trim().toUpperCase())
  );
  if (asins.size > 1) throw new TypeError('Conflicting ASINs in SP-API listingsRestrictions receipt.');
  const conditions = scopes.map((scope) => scope.conditionType).filter(Boolean);
  const conditionType = conditions.find((value) => !coversNewListingCondition(value)) ?? conditions[0];
  return { ...body, ...(asins.size ? { asin: [...asins][0] } : {}), ...(conditionType ? { conditionType } : {}) };
}

// Compare request details separately from the public body. A tool may omit
// the URL, and the seller identity in the echo must stay in the original.
export function matchesSpApiEcho(raw, parameters) {
  const blocks = typeof raw === 'string' ? [{ text: raw }] : Array.isArray(raw) ? raw : raw?.content;
  if (!Array.isArray(blocks)) return true;
  const expected = requestScope(parameters);
  for (const block of blocks) {
    if (typeof block?.text !== 'string') continue;
    const header = block.text.split(/^### Response Body\s*$/m, 1)[0];
    if (!/^### Parameters\s*$/m.test(header)) continue;
    const match = /^### Parameters\s*```json\s*([\s\S]*?)```[ \t]*\r?$/m.exec(header);
    if (!match) return false;
    let echo;
    try { echo = requestScope(JSON.parse(match[1])); } catch { return false; }
    if (echo.asin && expected.asin && String(echo.asin).toUpperCase() !== String(expected.asin).toUpperCase()) return false;
    if (echo.sellerId && expected.sellerId && echo.sellerId !== expected.sellerId) return false;
    if (echo.conditionType && expected.conditionType && !coversNewListingCondition(echo.conditionType)) return false;
    if (echo.marketplaceIds && expected.marketplaceIds &&
        ![echo.marketplaceIds].flat().some((site) => [expected.marketplaceIds].flat().includes(site))) return false;
  }
  return true;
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
  const text = rawText
    .replace(
      /^(?:Created At:[^\r\n]*\r?\n|Completed At:[^\r\n]*\r?\n|Command exited[^\r\n]*\r?\n|Command output:\r?\n|\s)+/,
      ''
    )
    .trim();
  try {
    const decoded = /^[\[{]/.test(text) ? JSON.parse(text) : (markdownResponse(text) ?? JSON.parse(text));
    return isPayloadUpstreamFailure(decoded) ? decoded : (wrappedMarkdown(decoded) ?? decoded);
  } catch {
    const split = text.lastIndexOf('\n');
    if (split !== -1) {
      try {
        const head = JSON.parse(text.slice(0, split));
        const trailer = JSON.parse(text.slice(split + 1));
        const [key] = Object.keys(trailer);
        if (
          head &&
          typeof head === 'object' &&
          !Array.isArray(head) &&
          Object.keys(trailer).length === 1 &&
          ['billing', '_billing', '_quota'].includes(key) &&
          trailer[key] &&
          typeof trailer[key] === 'object'
        ) {
          return { ...trailer, ...head };
        }
      } catch {
        /* Report the original parse error with its source file. */
      }
    }
    throw new TypeError('Invalid JSON receipt ' + filePath);
  }
}

export function inspectMcpReceiptBilling(payload) {
  const result = { sif: null, ss_mcp: null, is_error: false };
  const units = (raw) => {
    const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  // A missing meter is common. An explicit invalid count cannot certify
  // that a failed request was never charged, even inside a nested receipt.
  const charge = (lane, raw) => {
    if (raw == null) return;
    const count = units(raw);
    if (count === null) result['invalid_' + lane] = true;
    // The same receipt can be wrapped more than once. Never add its copies
    // or let an outer zero hide a reported charge.
    else {
      if (result[lane] != null && result[lane] !== count) result.uncertain = true;
      result[lane] = Math.max(result[lane] ?? 0, count);
    }
  };
  // Compare only meter copies. IDs on unrelated business objects belong to
  // the result, not necessarily to the billed request.
  const meters = ['billing', '_billing', '_quota', 'quota'], observed = {};
  const visit = (value, depth, meter = false) => {
    if (value == null || depth > 6) return;
    if (typeof value === 'string') {
      if (/^\s*[\[{]/.test(value)) {
        try {
          visit(JSON.parse(value), depth + 1, meter);
        } catch {
          /* Non-JSON tool text. */
        }
      } else if (value.includes('### Response Body')) {
        try {
          const body = markdownResponse(value);
          if (body == null) result.uncertain = true;
          else visit(body, depth + 1);
        } catch {
          result.uncertain = true;
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const block of value) visit(block, depth + 1, meter);
      return;
    }
    if (typeof value !== 'object') return;
    if (value.isError === true || value.is_error === true) result.is_error = true;
    if (value.billing_status === 'unknown_not_exposed') result.uncertain = true;
    if (meter || value.chargedUnits != null) {
      for (const field of ['requestId', 'remainingUnits']) {
        if (value[field] === undefined) continue;
        if (Object.hasOwn(observed, field) && observed[field] !== value[field]) result.uncertain = true;
        observed[field] = value[field];
      }
    }
    charge('sif', value.sif_units);
    charge('ss_mcp', value.ss_mcp_units);
    // Wrappers are visited below. Inspect each spelling on its own node.
    charge('sif', value.costThisCall);
    charge('sif', value.costPoints);
    charge('ss_mcp', value.chargedUnits);
    if (typeof value.text === 'string') visit(mcpTextBlockJson(value) ?? value.text, depth + 1);
    for (const key of [
      ...meters,
      'structuredContent',
      'content',
      'response',
      'result',
      'data',
      'payload',
      'error',
      'errors',
    ]) {
      if (value[key] != null) visit(value[key], depth + 1, meters.includes(key));
    }
  };
  // A difference between account balances cannot settle a particular
  // attempt when other requests may have been charged concurrently.
  visit(payload, 0);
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
      obj.offer_id !== undefined
  );
}

export function feeEstimateFailed(result) {
  return !!((result?.Status && String(result.Status).toLowerCase() !== 'success') ||
    result?.Error?.Code || result?.Error?.Message);
}

function hasUpstreamErrorMarkers(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.isError === true || obj.is_error === true) return true;
  if (feeEstimateFailed(obj.FeesEstimateResult)) return true;
  if (obj.error !== undefined && obj.error !== null && obj.error !== false && obj.error !== '') return true;
  if (Array.isArray(obj.errors) && obj.errors.length > 0) return true;
  if (obj.status === 'failed' || obj.status === 'error') return true;
  if (!isBusinessItemOrPromoRecord(obj) && obj.code !== undefined && obj.code !== null) {
    const normCode = typeof obj.code === 'string' ? obj.code.trim().toUpperCase() : obj.code;
    if (!['OK', 'SUCCESS', '0', '200', 0, 200].includes(normCode)) {
      return true;
    }
  }
  return false;
}

// The local SP-API tool can return an ordinary MCP text block on a transport
// failure. Match its error headings, never arbitrary words in listing text.
function responseFailed(text, depth, seen) {
  if (typeof text !== 'string') return false;
  if (/^\s*(?:#{1,6}\s*)?(?:❌\s*)?\*{0,2}SP[- ]?API\s+(?:request\s+)?(?:errors?|fail(?:ed|ure)|fault)\b/i.test(text) ||
      (/^#{2,3}\s+Response\s*$/im.test(text) && /^#{2,4}\s+Error\s*$/im.test(text) &&
        /^\s*[-*]?\s*\*{0,2}(?:Code|Message)\*{0,2}\s*:/im.test(text))) return true;
  if (!text.includes('### Response Body')) return false;
  try {
    return isPayloadUpstreamFailure(markdownResponse(text), depth + 1, seen);
  } catch {
    return true;
  }
}

export function isPayloadUpstreamFailure(rawPayload, depth = 0, seen = new Set()) {
  if (!rawPayload || depth > 5 || seen.has(rawPayload)) return false;
  if (typeof rawPayload === 'string') return responseFailed(rawPayload, depth, seen);
  if (typeof rawPayload !== 'object') return false;
  seen.add(rawPayload);
  if (!Array.isArray(rawPayload) && hasUpstreamErrorMarkers(rawPayload)) return true;
  for (const key of ['structuredContent', 'data', 'result', 'response', 'payload']) {
    const child = rawPayload[key];
    if (
      child &&
      (typeof child === 'object' || typeof child === 'string') &&
      !Array.isArray(child) &&
      isPayloadUpstreamFailure(child, depth + 1, seen)
    ) {
      return true;
    }
  }
  const blocks = Array.isArray(rawPayload) ? rawPayload : rawPayload.content;
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (block?.isError === true || responseFailed(block?.text, depth, seen)) return true;
      if (isPayloadUpstreamFailure(mcpTextBlockJson(block), depth + 1, seen)) return true;
    }
  }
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
  const blocks =
    Array.isArray(rawPayload) && rawPayload.some((block) => block?.type === 'text') ? rawPayload : rawPayload.content;
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (typeof block?.text === 'string') {
        const s = block.text.trim();
        if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
          const parsed = mcpTextBlockJson(block);
          if (!parsed) continue;
          if (isPayloadUpstreamFailure(parsed)) return null;
          const parsedNoData =
            outerNoData || parsed?.dataStatus === 'NO_DATA' || parsed?.data?.dataStatus === 'NO_DATA';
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
  const demandReport =
    structured?.dataStatus === 'NO_DATA' ||
    (structured?.dataStatus === 'OK' && ('ratioComparison' in structured || 'nodePath' in structured));
  if (demandReport || (Array.isArray(structured?.items) && structured.page)) {
    return attachNoDataSentinel(structured, outerNoData);
  }
  return attachNoDataSentinel(bindRestrictionsScope(rawPayload), outerNoData);
}

// Missing fields on a cut response do not establish a business data gap.
export function coverageIssue(body) {
  if (body.truncated === true || body.page?.truncated === true || body.dataStatus === 'TRUNCATED') return 'truncated';
  if (body.dataStatus === 'PARTIAL') return 'partial';
}

export function terminalReceiptPage(raw) {
  const body = unwrapMcpEnvelope(raw);
  if (!body || typeof body !== 'object' || body.dataStatus === 'NO_DATA') return false;
  const page = body?.page ?? body?.data?.page ?? body;
  if (page?.truncated === true || body?.truncated === true) return false;
  if (page && Object.hasOwn(page, 'nextCursor')) return !page.nextCursor && page.hasMore !== true;
  // Pages with more rows may still have a separately verified sales-floor stop.
  return page?.hasMore === false ? true : null;
}
