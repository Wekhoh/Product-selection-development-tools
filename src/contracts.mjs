import { hasValidRasterMagicBytes } from './utils/raster.mjs';
import { sha256Hex } from './utils/objects.mjs';
const NON_PHONE_MACHINE_TOKEN_RE =
  /\b(?:resp|msg|ws|rs|batch|file|dec|call|req)_[A-Za-z0-9_-]{16,128}\b|\bfile-[A-Za-z0-9_-]{16,128}\b|\bgAAAAAB[A-Za-z0-9_-]{32,}={0,2}\b|(?<=^|[^A-Za-z0-9])(?:[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{64}|[0-9a-f]{96}|[0-9a-f]{128})(?=$|[^A-Za-z0-9])|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\bdata:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+/gi;

// A room, size or numbered tier in a product description is not a street address.
// Match a named locality/street/building and its contiguous door, block, floor and room details together.
const CHINESE_ADDRESS_CONTEXT =
  /(?<=[\u3400-\u9fff])(?:省|市|县|镇|乡|街道|大道|路|街|巷|弄|工业园|科技园|产业园|创业园|物流园|园区|大厦|广场|商务中心|写字楼|商城|花园|小区|公寓|(?<!分|展示|工作|办公|收纳|陈列|功能)区)/;
const CHINESE_NUMBERED_UNIT =
  /(?:[A-Za-z\d零〇一二两三四五六七八九十百千-]+\s*(?:号楼|单元|号|栋|幢|座|层|楼|室)|(?:楼层|单元|栋|幢|室|号楼)\s*[:：]?\s*[\d零〇一二两三四五六七八九十百千]+)/;
const CHINESE_BUILDING_UNIT_RE = new RegExp(
  `${CHINESE_ADDRESS_CONTEXT.source}(?:\\s*${CHINESE_NUMBERED_UNIT.source})+`
);
const CHINESE_BUILDING_UNIT_GLOBAL_RE = new RegExp(CHINESE_BUILDING_UNIT_RE.source, 'g');

const PII_PATTERNS = [
  { name: 'cn_mobile_number', re: /(?<!\d)1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?!\d)/, maskMachineTokens: true },
  { name: 'cn_landline_number', re: /(?<!\d)0\d{2,3}[\s-]\d{7,8}(?!\d)/, maskMachineTokens: true },
  { name: 'receiver_contact_label', re: /(收货人|收件人|联系人)\s*[:：]\s*[^\s,，;；]+/ },
  { name: 'detailed_street_address', re: CHINESE_BUILDING_UNIT_RE },
  { name: 'windows_user_path', re: /[A-Za-z]:\\Users\\[^\\\s"'<>]+/i },
  { name: 'posix_user_path', re: /(?:^|[\s"'(=/])(?:file:\/\/\/)?(?:Users|home)\/[^/\s"'<>]+/i },
];

const SENSITIVE_PII_KEYS = new Set([
  'receiver_name',
  'recipient_name',
  'contact_name',
  'receiver_phone',
  'recipient_phone',
  'contact_phone',
  'mobile',
  'mobile_phone',
  'phone',
  'phone_number',
  'tel',
  'telephone',
  'street_address',
  'full_address',
  'detailed_address',
]);

const BROWSE_NODE_PATH_RE = /^\d+(?::\d+)+$/;
const NUMERIC_ID_FIELDS = new Set([
  'node',
  'nodeid',
  'nodeids',
  'nodepath',
  'nodepaths',
  'nodeidpath',
  'nodeidpaths',
  'leafnodeid',
  'browsenodeid',
  'browsenodeids',
  'categoryid',
  'categoryids',
  'rootcategoryid',
  'subcategoryid',
  'productid',
  'itemid',
  'offerid',
  'skuid',
  'orderid',
  'amazonorderid',
  'timestamp',
  'createdat',
  'updatedat',
]);

const RAW_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const RAW_EMAIL_GLOBAL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const CN_PHONE_IN_TEXT = /(?<!\d)(?:1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}|0\d{2,3}[\s-]\d{7,8})(?!\d)/;
const NANP_PHONE_IN_TEXT =
  /(?<![a-z\d_.])(?:\+?1[ .-]?)?(?:\([2-9]\d{2}\)[ .-]?|[2-9]\d{2}[ .-]?)[2-9]\d{2}[ .-]?\d{4}(?![a-z\d_]|\.\d)/;
const NUMERIC_ASIN_IN_TEXT = /(?:(?:\b|_)asin["']?\s*[:=]?\s*["']?|\/(?:dp|gp\/product)\/)\d{10}\b/;
// Scan identifiers, node paths and decimal measurements as whole tokens before matching telephone numbers.
const IDENTIFIER_OR_PHONE_RE = new RegExp(
  [
    NON_PHONE_MACHINE_TOKEN_RE.source,
    NUMERIC_ASIN_IN_TEXT.source,
    /\b\d+(?::\d+)+\b/.source,
    /\b\d+\.\d+(?!\d|[.-]\d)/.source,
    '(' + CN_PHONE_IN_TEXT.source + '|' + NANP_PHONE_IN_TEXT.source + ')',
  ].join('|'),
  'gi'
);
const STRICT_EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const DATA_IMAGE_URI_FULL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/i;
const USER_PATH_PREFIX = String.raw`(?:file:\/\/\/)?[a-z]:[\\/]+Users[\\/]+|(?:file:\/\/\/|(?<![a-z0-9._:/-])\/|(?<=^|[\s"'(=]))(?:Users|home)\/`;
// A space can be part of a Windows account, folder or filename. Quotes, list
// separators and the start of a second absolute path delimit source references.
const USER_PATH_TAIL = String.raw`(?:(?![a-z]:[\\/]|[ \t]+(?:[a-z]:[\\/]|file:\/\/\/|\/(?:Users|home)\/))[^"'<>()[\]{},，;；\r\n])+`;
const LOCAL_USER_PATH_RE = new RegExp('(?:' + USER_PATH_PREFIX + ')' + USER_PATH_TAIL, 'gi');

function scrubLocalUserPathString(text) {
  return text.replace(LOCAL_USER_PATH_RE, (match) => {
    const path = match.trimEnd();
    const identifier = sha256Hex(path);
    return '[REDACTED_PATH:' + identifier + ']' + match.slice(path.length);
  });
}

function scrubLocalUserPathValue(value, _maxDepth, seen, _depth) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return DATA_IMAGE_URI_FULL_RE.test(value.trim()) ? value : scrubLocalUserPathString(value);
  }
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const outArr = [];
    seen.set(value, outArr);
    for (const item of value) {
      outArr.push(scrubLocalUserPathValue(item, _maxDepth, seen, _depth + 1));
    }
    return outArr;
  }
  const out = {};
  seen.set(value, out);
  for (const [k, v] of Object.entries(value)) {
    const cleanKey = DATA_IMAGE_URI_FULL_RE.test(k.trim()) ? k : scrubLocalUserPathString(k);
    Object.defineProperty(out, cleanKey, {
      value: scrubLocalUserPathValue(v, _maxDepth, seen, _depth + 1),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

export function scrubLocalUserPaths(value, maxDepth = 512) {
  return scrubLocalUserPathValue(value, maxDepth, new Map(), 0);
}

function scanRawEmailValue(value, re, skipDataImageUri, _maxDepth, seen, _depth) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') {
    if (skipDataImageUri && DATA_IMAGE_URI_FULL_RE.test(value.trim())) return false;
    return re.test(value);
  }
  if (typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => scanRawEmailValue(item, re, skipDataImageUri, _maxDepth, seen, _depth + 1));
  }
  for (const k of Object.keys(value)) {
    if (
      scanRawEmailValue(k, re, skipDataImageUri, _maxDepth, seen, _depth + 1) ||
      scanRawEmailValue(value[k], re, skipDataImageUri, _maxDepth, seen, _depth + 1)
    ) {
      return true;
    }
  }
  return false;
}

export function containsRawEmail(value, { strict = false, skipDataImageUri = true, maxDepth = 512 } = {}) {
  const re = strict ? STRICT_EMAIL_RE : RAW_EMAIL_RE;
  return scanRawEmailValue(value, re, skipDataImageUri, maxDepth, new Set(), 0);
}

function scrubRawEmailValue(value, _maxDepth, seen, _depth) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (DATA_IMAGE_URI_FULL_RE.test(value.trim())) return value;
    return value.replace(RAW_EMAIL_GLOBAL_RE, '[REDACTED_EMAIL]');
  }
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const outArr = [];
    seen.set(value, outArr);
    for (const item of value) {
      outArr.push(scrubRawEmailValue(item, _maxDepth, seen, _depth + 1));
    }
    return outArr;
  }
  const out = {};
  seen.set(value, out);
  for (const [k, v] of Object.entries(value)) {
    const cleanKey = DATA_IMAGE_URI_FULL_RE.test(k.trim()) ? k : k.replace(RAW_EMAIL_GLOBAL_RE, '[REDACTED_EMAIL]');
    Object.defineProperty(out, cleanKey, {
      value: scrubRawEmailValue(v, _maxDepth, seen, _depth + 1),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

export function redactRawEmails(value, maxDepth = 512) {
  return scrubRawEmailValue(value, maxDepth, new Map(), 0);
}

export function sanitizeWorkflowEvidence(value, label) {
  assertNoRawPii(value, label);
  if (containsSecretToken(value)) throw new TypeError(label + ' contains a credential or secret token.');
  return containsRawEmail(value) ? redactRawEmails(value) : value;
}

/**
 * Check whether a string or numeric value contains raw PII
 * (phone numbers, receiver names, street addresses, or local user paths).
 */
export function detectRawPii(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const asStr = String(value);
    if (/^1[3-9]\d{9}$/.test(asStr)) return 'cn_mobile_number';
    return null;
  }
  if (typeof value !== 'string' || !value) return null;
  let phoneScrubbed = null;
  for (const { name, re, maskMachineTokens } of PII_PATTERNS) {
    const candidate = maskMachineTokens ? (phoneScrubbed ??= value.replace(NON_PHONE_MACHINE_TOKEN_RE, '_')) : value;
    if (re.test(candidate)) return name;
  }
  return null;
}

function redactContactText(text) {
  return text
    .replace(RAW_EMAIL_GLOBAL_RE, '[REDACTED_EMAIL]')
    .replace(IDENTIFIER_OR_PHONE_RE, (match, phone) => (phone ? '[REDACTED_PHONE]' : match))
    .replace(
      /(?<![A-Za-z0-9.])(?:\+\d{1,3}[-.\s]?(?:\(\d{1,4}\)[-.\s]?)?(?:\d[-.\s]?){6,13}\d|\b(?:tel|telephone|phone|mobile|cell|fax)\s*[:=]?\s*\+?\d[\d\s().-]{6,18}\d)(?!(?:\.\d|[A-Za-z0-9]))/gi,
      '[REDACTED_PHONE]'
    );
}

/**
 * Scrub PII and credential/token patterns from diagnostic/error strings before recording them into ledger or form notes.
 */
export function sanitizeDiagnosticText(text) {
  if (typeof text !== 'string' || !text) return '';
  let out = redactContactText(text);
  out = out.replace(/(收货人|收件人|联系人)\s*[:：]\s*[^\n\r,，;；"'}]+/g, '$1:[REDACTED_NAME]');
  out = out.replace(
    /(?:"(receiver_name|recipient_name|contact_name|registrant_name)"\s*:\s*"[^"]*"|\b(receiver_name|recipient_name|contact_name|registrant_name)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\n\r,，;；"'}]+))/gi,
    (_, qk, bk) => (qk ? `"${qk}":"[REDACTED_NAME]"` : `${bk}=[REDACTED_NAME]`)
  );
  out = out.replace(CHINESE_BUILDING_UNIT_GLOBAL_RE, '[REDACTED_UNIT]');
  out = scrubLocalUserPathString(out);
  const machineSpans = Array.from(out.matchAll(NON_PHONE_MACHINE_TOKEN_RE), (m) => [m.index, m.index + m[0].length]);
  out = out.replace(
    /\b(?:sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,}|xox[bpas]-[A-Za-z0-9-]{6,}|pk_live_[A-Za-z0-9_-]{6,}|rk_live_[A-Za-z0-9_-]{6,}|ya29\.[A-Za-z0-9._-]{8,}|1\/\/[0-9A-Za-z_-]{12,}|oauth_[A-Za-z0-9._-]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9._-]{6,})/gi,
    (match, offset) =>
      machineSpans.some(([start, end]) => offset >= start && offset + match.length <= end) ? match : '[REDACTED_TOKEN]'
  );
  out = out.replace(/\b(?:AIza[A-Za-z0-9_-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{10,})/g, '[REDACTED_TOKEN]');
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED_TOKEN]');
  out = out.replace(
    /(\\+)"(api[_-]?key|access[_-]?token|refresh[_-]?token|oauth[_-]?token|client[_-]?secret|id[_-]?token|secret[_-]?key|token|authorization|cookie|set-cookie|password)\1"\s*:\s*\1"[\s\S]*?\1"/gi,
    (_, bs, qk) => `${bs}"${qk}${bs}":${bs}"[REDACTED_SECRET]${bs}"`
  );
  out = out.replace(
    /"(api[_-]?key|access[_-]?token|refresh[_-]?token|oauth[_-]?token|client[_-]?secret|id[_-]?token|secret[_-]?key|token|authorization|cookie|set-cookie|password)"\s*:\s*"(?:\\.|[^"\\])*"/gi,
    (_, qk) => `"${qk}":"[REDACTED_SECRET]"`
  );
  out = out.replace(
    /\b((?:Proxy-)?Authorization)\s*:\s*(?!\[REDACTED_SECRET\])(?:Bearer|Basic|Digest|Token|AWS4-HMAC-SHA256)?\s*[^\r\n]+/gi,
    '$1: [REDACTED_SECRET]'
  );
  out = out.replace(/\b(Set-Cookie|Cookie)\s*:\s*(?!\[REDACTED_SECRET\])[^\r\n]+/gi, '$1: [REDACTED_SECRET]');
  out = out.replace(
    /(?:__Host-|__Secure-)?[A-Za-z0-9_.-]*(?:session|session_id|sessionid|sid|phpsessid|jsessionid|connect\.sid|auth_token|csrf_token)[A-Za-z0-9_.-]*\s*=\s*[^\s,;"'}]+/gi,
    '[REDACTED_COOKIE]=[REDACTED_SECRET]'
  );
  out = out.replace(
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|oauth[_-]?token|client[_-]?secret|id[_-]?token|secret[_-]?key|token|authorization|cookie|password)\s*[:=]\s*(?!\[REDACTED_SECRET\])(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi,
    (_, bk) => `${bk}=[REDACTED_SECRET]`
  );
  return out;
}

const DEDICATED_RASTER_DATA_URI_RE = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/]+={0,2})$/i;
const DEDICATED_RASTER_IMAGE_KEYS = new Set([
  'images',
  'image_url',
  'image_urls',
  'image_data_uri',
  'image_data_uris',
  'contact_sheet_data_uri',
  'hero_image_data_uri',
  'target_variant_image_data_uri',
  'selected_sku_screenshot_data_uri',
  'sheet_data_uri',
  'screenshot_data_uri',
  'screenshot_data_uris',
  'patent_drawing_images',
  'factory_1688_images',
  'patent_drawing_data_uris',
  'patent_drawings',
  'product_photo_data_uris',
  'product_photos',
]);
function isVerifiedDedicatedRasterDataUri(value) {
  const match = DEDICATED_RASTER_DATA_URI_RE.exec(value.trim());
  if (!match || match[2].length % 4 !== 0) return false;
  return hasValidRasterMagicBytes(Buffer.from(match[2].slice(0, 16), 'base64'), match[1]);
}

const SECRET_CASE_INSENSITIVE_RE =
  /\b(?:sk-[a-z0-9_-]{6,}|gh[pousr]_[a-z0-9_]{6,}|github_pat_[a-z0-9_]{6,}|xox[bpas]-[a-z0-9-]{6,}|pk_live_[a-z0-9_-]{6,}|rk_live_[a-z0-9_-]{6,}|ya29\.[a-z0-9._-]{8,}|1\/\/[0-9a-z_-]{12,}|oauth_[a-z0-9._-]{8,}|eyj[a-z0-9_-]{10,}\.[a-z0-9._-]{6,})|\bbearer\s+(?!\[redacted)[a-z0-9._~+/=-]{6,}|\b(?:proxy-)?authorization\s*:\s*(?:bearer|basic|digest|token)\s+(?!\[redacted)[a-z0-9._~+/=-]{6,}|\b(?:set-cookie|cookie)\s*:\s*(?!\[redacted)[^\r\n]{6,}|\b(?:session|session_id|sessionid|connect\.sid|phpsessid|jsessionid|auth_token|csrf_token)\s*=\s*(?!\[redacted)[a-z0-9._~+/=-]{8,}|\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|oauth[_-]?token|client[_-]?secret|id[_-]?token|secret[_-]?key|password|cookie)\b(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?(?!\[redacted)[a-z0-9._~+/=-]{8,}/i;
const SECRET_CASE_EXACT_RE = /\b(?:(?:AKIA|ASIA)[0-9A-Z]{10,}|AIza[0-9A-Za-z_-]{10,})/;
const SENSITIVE_SECRET_KEYS = new Set([
  'api_key',
  'apikey',
  'access_token',
  'refresh_token',
  'oauth_token',
  'client_secret',
  'id_token',
  'secret_key',
  'authorization',
  'cookie',
  'password',
]);
const DEDICATED_FERNET_CIPHERTEXT_KEYS = new Set(['encrypted_content']);
const FERNET_CIPHERTEXT_RE = /^gAAAAAB[A-Za-z0-9_-]{32,}={0,2}$/;

function matchesSecretText(text) {
  return SECRET_CASE_INSENSITIVE_RE.test(text) || SECRET_CASE_EXACT_RE.test(text);
}

export function containsSecretToken(value, seen = new Set(), depth = 0, dedicatedFieldKind = false) {
  if (value === null || value === undefined || depth > 8) return false;
  if (typeof value === 'string') {
    if ((dedicatedFieldKind === true || dedicatedFieldKind === 'image') && isVerifiedDedicatedRasterDataUri(value)) {
      return false;
    }
    if (dedicatedFieldKind === 'fernet' && FERNET_CIPHERTEXT_RE.test(value.trim())) {
      return false;
    }
    const s = value.trim();
    if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
      try {
        return containsSecretToken(JSON.parse(s), seen, depth + 1, false);
      } catch {
        /* fall through to line/plain-text scan on invalid or multi-line JSON */
      }
    }
    if (s.includes('\n')) {
      for (const rawLine of s.split(/\r?\n/)) {
        const ln = rawLine.trim();
        if (!ln) continue;
        if ((ln.startsWith('{') && ln.endsWith('}')) || (ln.startsWith('[') && ln.endsWith(']'))) {
          try {
            if (containsSecretToken(JSON.parse(ln), seen, depth + 1, false)) return true;
            continue;
          } catch {
            /* fall through */
          }
        }
        if (matchesSecretText(ln)) return true;
      }
    }
    return matchesSecretText(value);
  }
  if (typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => containsSecretToken(item, seen, depth + 1, dedicatedFieldKind));
  }
  for (const [k, v] of Object.entries(value)) {
    const kl = k.toLowerCase();
    if (SENSITIVE_SECRET_KEYS.has(kl) && v !== null && v !== undefined && String(v).trim() !== '') {
      return true;
    }
    const childKind = DEDICATED_RASTER_IMAGE_KEYS.has(kl)
      ? 'image'
      : DEDICATED_FERNET_CIPHERTEXT_KEYS.has(kl)
        ? 'fernet'
        : false;
    if (containsSecretToken(v, seen, depth + 1, childKind)) return true;
  }
  return false;
}

/**
 * Recursively assert that no string, JSON-encoded MCP text block, number, or dedicated PII field
 * inside value contains raw PII. Never echoes the offending PII value in the error message.
 */
export function assertNoRawPii(value, label = 'payload', seen = new Set(), field = '') {
  if (value === null || value === undefined) return;
  if (typeof value === 'string' || typeof value === 'number') {
    if (typeof value === 'string') {
      const s = value.trim();
      if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
        let parsed;
        try {
          parsed = JSON.parse(s);
        } catch {
          /* Inspect malformed text below. */
        }
        if (parsed) return assertNoRawPii(parsed, `${label}<json>`, seen, field);
      }
    }
    if (NUMERIC_ID_FIELDS.has(field) && /^\d+(?:[:/>]\d+)*$/.test(String(value))) return;
    const match = detectRawPii(value);
    if (match)
      throw new TypeError(`${label} contains unredacted PII or local user path (${match}); redact before persisting.`);
    return;
  }
  if (typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertNoRawPii(value[i], `${label}[${i}]`, seen, field);
  } else {
    for (const [key, entry] of Object.entries(value)) {
      const categoryKey = (field === 'leafcategories' || field === 'categorycounts') && BROWSE_NODE_PATH_RE.test(key);
      if (!categoryKey && detectRawPii(key)) throw new TypeError(`${label} contains an unredacted PII field name.`);
      const keyLower = key.toLowerCase();
      if (SENSITIVE_PII_KEYS.has(keyLower) && entry !== null && entry !== undefined && String(entry).trim() !== '') {
        throw new TypeError(
          `${label}.${key} carries unredacted PII field (${keyLower}); remove or redact before persisting.`
        );
      }
      const categoryCode = keyLower === 'code' && ['categories', 'subcategories'].includes(field);
      const itemId =
        keyLower === 'id' && ['items', 'products', 'orders', 'offers', 'categories', 'subcategories'].includes(field);
      const childField = categoryCode || itemId ? 'itemid' : keyLower.replaceAll('_', '');
      assertNoRawPii(entry, `${label}.${key}`, seen, childField);
    }
  }
  seen.delete(value);
}
