/**
 * Embedded Point ④ (`DesignPatentVisualComparator` — `patent-visual-compare`):
 * Side-by-side HD visual comparison between official active US design patent line drawings (`USD...`)
 * and 1688 source-factory product photos (`gpt-6.1-terra`, `detail: "high"`), outputting 100% Simplified Chinese.
 *
 * Strict Product-P3 & Legal Boundary:
 *  - Deterministic code blocks expired/abandoned patents before spending vision tokens, verifies raster magic bytes,
 *    and enforces Hard Kill Line ③ (`proven_conflict: true`, `anchor: 0`) when verdict is `high_similarity_eliminate`.
 *  - Initial visual screening alert only; never constitutes final non-infringement legal opinion.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { buildStructuredTaskRequest, DETERMINISTIC_MATH_KEYS, validateResponsesModelOptions } from './task-request.mjs';
import { deepFreeze, isPlainObject, assertPlainObject } from '../utils/objects.mjs';
import { assertNonemptyString, assertNoRawPii, containsRawEmail, containsSecretToken } from '../contracts.mjs';
import { extractStructuredResponsePayload } from './response-envelope.mjs';

export const PATENT_VISUAL_VERDICTS = Object.freeze([
  'high_similarity_eliminate',
  'partial_similarity_verify_diff',
  'distinct_appearance_low_risk',
  'insufficient_figures_needs_check',
]);

export const PATENT_VISUAL_VERDICT_LABELS_ZH = Object.freeze({
  high_similarity_eliminate: '高度撞脸（直接淘汰）',
  partial_similarity_verify_diff: '局部相似（需确认改款点）',
  distinct_appearance_low_risk: '外观结构明显不同（低风险可跟进）',
  insufficient_figures_needs_check: '附图不全（待补图核对）',
});

export const PATENT_LEGAL_STATUS_INPUTS = Object.freeze([
  'active',
  'reexamination',
  'pending',
  'unknown',
]);

const DATA_IMAGE_URI_RE = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/]+={0,2})$/i;
const MAX_INLINE_IMAGE_BYTES = 25 * 1024 * 1024;
const CJK_CHAR_RE = /[\u4e00-\u9fff]/;
const NON_CLEARANCE_ZH_RE = /(?:不构成(?:最终)?(?:不侵权)?(?:法律意见|法律放行|法律清关)|非最终法律(?:意见|放行|清关)|律师复核)/;
const FORBIDDEN_MATH_KEYS = new Set([
  ...DETERMINISTIC_MATH_KEYS,
  'weight',
]);

export const PATENT_VISUAL_COMPARE_JSON_SCHEMA = deepFreeze({
  type: 'object',
  additionalProperties: false,
  required: [
    'schema_version',
    'contract',
    'form_id',
    'patent_id',
    'verdict',
    'applies_to_target_spec',
    'solid_line_claimed_features_zh',
    'visual_similarities_zh',
    'visual_differences_zh',
    'actionable_conclusion_zh',
    'disclaimer_zh',
  ],
  properties: {
    schema_version: { type: 'integer', enum: [1] },
    contract: { type: 'string', enum: ['DesignPatentVisualComparator'] },
    form_id: { type: 'string', minLength: 1, maxLength: 128 },
    patent_id: { type: 'string', minLength: 4, maxLength: 64 },
    verdict: { type: 'string', enum: [...PATENT_VISUAL_VERDICTS] },
    applies_to_target_spec: { type: 'boolean' },
    solid_line_claimed_features_zh: { type: 'string', minLength: 6, maxLength: 1200 },
    visual_similarities_zh: {
      type: 'array',
      maxItems: 8,
      items: { type: 'string', minLength: 2, maxLength: 500 },
    },
    visual_differences_zh: {
      type: 'array',
      maxItems: 8,
      items: { type: 'string', minLength: 2, maxLength: 500 },
    },
    actionable_conclusion_zh: { type: 'string', minLength: 6, maxLength: 1200 },
    disclaimer_zh: { type: 'string', minLength: 10, maxLength: 600 },
  },
});

function hasValidRasterMagicBytes(buf, rawFormat) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  const fmt = String(rawFormat || '').toLowerCase();
  if (fmt === 'png') {
    return (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (fmt === 'jpeg' || fmt === 'jpg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (fmt === 'webp') {
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

function detectRasterMimeFromBuffer(buf) {
  if (hasValidRasterMagicBytes(buf, 'png')) return { mime: 'image/png', ext: 'png' };
  if (hasValidRasterMagicBytes(buf, 'jpeg')) return { mime: 'image/jpeg', ext: 'jpg' };
  if (hasValidRasterMagicBytes(buf, 'webp')) return { mime: 'image/webp', ext: 'webp' };
  return null;
}

function assertInlineDataImageUri(uri, label) {
  const trimmed = assertNonemptyString(uri, label, { maxLength: 36 * 1024 * 1024 });
  const match = DATA_IMAGE_URI_RE.exec(trimmed);
  if (!match) {
    throw new TypeError(`${label} must be an inline base64 data:image/(png|jpeg|webp) URI.`);
  }
  const [, rawSubtype, b64] = match;
  if (b64.length === 0 || b64.length % 4 !== 0) {
    throw new TypeError(`${label} has invalid base64 length or padding.`);
  }
  const decoded = Buffer.from(b64, 'base64');
  if (decoded.length === 0 || decoded.length > MAX_INLINE_IMAGE_BYTES) {
    throw new RangeError(`${label} decoded raster payload (${decoded.length} bytes) is empty or exceeds 25 MiB.`);
  }
  if (!hasValidRasterMagicBytes(decoded, rawSubtype)) {
    throw new TypeError(`${label} failed raster magic-byte check for image/${rawSubtype.toLowerCase()}.`);
  }
  return trimmed;
}

function assertSafeObject(value, label) {
  assertNoRawPii(value, label);
  if (containsRawEmail(value, { skipDataImageUri: true })) {
    throw new TypeError(`${label} contains raw email PII; redact before sending or persisting.`);
  }
  if (containsSecretToken(value)) {
    throw new TypeError(`${label} contains a secret or credential token.`);
  }
}

function sanitizeEmDashZh(str) {
  return String(str).replace(/\s*—+\s*/g, '：').trim();
}

/**
 * Normalize a US design patent identifier (`D1,081,148`, `USD1081148S1`, `US D981,457 S`)
 * and reject non-design utility patents (`US10993532B1`).
 */
export function normalizeUsDesignPatentId(rawPatentId) {
  const raw = assertNonemptyString(rawPatentId, 'patent_id', { maxLength: 64 });
  const compact = raw.toUpperCase().replace(/[\s,._-]+/g, '');
  const match = /^(?:US)?D(\d{5,8})(S1|S)?$/.exec(compact);
  if (!match) {
    throw new TypeError(
      `patent_id "${raw}" is not a valid US design patent identifier (expected USDxxxxxxS1 / Dxxxxxx format, not a utility patent).`,
    );
  }
  const digits = match[1];
  const explicitKind = match[2] || null;
  const displayId = `USD${digits}${explicitKind || 'S1'}`;
  const googleCandidates = explicitKind === 'S'
    ? [`USD${digits}S`, `USD${digits}S1`]
    : [`USD${digits}S1`, `USD${digits}S`];
  return {
    patent_number_digits: digits,
    display_id: displayId,
    google_candidates: googleCandidates,
  };
}

/**
 * Fetch official public line-drawing figures for a US design patent (`USD...`) from Google Patents /
 * `patentimages.storage.googleapis.com`, verify raster magic bytes, optionally save local copies,
 * and return inline `data:image/...;base64,...` URIs ready for `DesignPatentVisualComparator`.
 */
export async function fetchPublicUsDesignPatentDrawings(rawPatentId, {
  outputDir = null,
  maxFigures = 3,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('fetchPublicUsDesignPatentDrawings requires a fetch implementation.');
  }
  if (!Number.isInteger(maxFigures) || maxFigures < 1 || maxFigures > 6) {
    throw new RangeError('maxFigures must be an integer between 1 and 6.');
  }
  const norm = normalizeUsDesignPatentId(rawPatentId);
  let html = null;
  let canonicalId = norm.display_id;
  let patentUrl = null;

  for (const candId of norm.google_candidates) {
    const tryUrl = `https://patents.google.com/patent/${candId}/en`;
    const res = await fetchImpl(tryUrl, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; ProductSelectionPatentFigureCheck/1.0)' },
    });
    if (res && res.ok) {
      html = await res.text();
      canonicalId = candId;
      patentUrl = tryUrl;
      break;
    }
  }
  if (!html) {
    throw new Error(`Unable to fetch public US design patent page for ${norm.display_id} on Google Patents.`);
  }

  let legalStatusHint = 'unknown';
  const statusMatch = /itemprop=["']status["'][^>]*>([^<]+)</i.exec(html);
  if (statusMatch) {
    const st = statusMatch[1].trim().toLowerCase();
    if (st.includes('expired')) legalStatusHint = 'expired';
    else if (st.includes('abandoned') || st.includes('lapsed')) legalStatusHint = 'abandoned';
    else if (st.includes('active')) legalStatusHint = 'active';
    else if (st.includes('pending')) legalStatusHint = 'pending';
  }

  const full = new Set();
  const thumbnails = new Set();
  const fallback = new Set();
  let hasFullTag = false;
  for (const [tag] of html.matchAll(/<[a-z][^<>]*\sitemprop\s*=[^<>]*>/gi)) {
    const attrs = new Map();
    for (const [, name, double, single, bare] of tag.matchAll(/\s+([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))/g)) {
      attrs.set(name.toLowerCase(), double ?? single ?? bare);
    }
    const prop = attrs.get('itemprop')?.toLowerCase();
    if (prop === 'full') hasFullTag = true;
    const urls = prop === 'full' ? full : prop === 'thumbnail' ? thumbnails
      : prop === 'image' && /^<meta\b/i.test(tag) ? fallback : null;
    if (!urls) continue;
    for (const name of ['content', 'href', 'src']) {
      const url = attrs.get(name);
      if (/^https:\/\/patentimages\.storage\.googleapis\.com\/[\w/.-]+\.(?:png|jpe?g|webp)$/i.test(url)) urls.add(url);
    }
  }
  const drawingOrder = url => Number(/-D(\d+)\./i.exec(url)?.[1]) || Infinity;
  const prioritizedUrls = [...(hasFullTag ? full : fallback)].filter(url => !thumbnails.has(url))
    .sort((a, b) => drawingOrder(a) - drawingOrder(b)).slice(0, maxFigures);
  if (prioritizedUrls.length === 0) {
    throw new Error(`No public patent drawing image URLs found on ${patentUrl}.`);
  }

  if (outputDir) {
    mkdirSync(resolve(outputDir), { recursive: true });
  }

  const figureUrls = [];
  const dataUris = [];
  const savedPaths = [];
  for (let i = 0; i < prioritizedUrls.length; i += 1) {
    const figUrl = prioritizedUrls[i];
    const figRes = await fetchImpl(figUrl, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; ProductSelectionPatentFigureCheck/1.0)' },
    });
    if (!figRes || !figRes.ok) continue;
    const arrBuf = await figRes.arrayBuffer();
    const buf = Buffer.from(arrBuf);
    const raster = detectRasterMimeFromBuffer(buf);
    if (!raster || buf.length === 0 || buf.length > MAX_INLINE_IMAGE_BYTES) continue;
    figureUrls.push(figUrl);
    dataUris.push(`data:${raster.mime};base64,${buf.toString('base64')}`);
    if (outputDir) {
      const filePath = join(resolve(outputDir), `${canonicalId}-fig${i + 1}.${raster.ext}`);
      writeFileSync(filePath, buf);
      savedPaths.push(filePath);
    }
  }

  if (dataUris.length === 0) {
    throw new Error(`Downloaded 0 valid raster patent figures for ${canonicalId}.`);
  }

  return {
    patent_id: rawPatentId,
    canonical_id: canonicalId,
    patent_url: patentUrl,
    legal_status_hint: legalStatusHint,
    figure_urls: figureUrls,
    data_uris: dataUris,
    saved_paths: savedPaths,
  };
}

export function bindPatentDrawingManifest(input, manifest, manifestPath) {
  const canonical = normalizeUsDesignPatentId(manifest.canonical_id);
  if (canonical.patent_number_digits !== normalizeUsDesignPatentId(input.patent_id).patent_number_digits) {
    throw new TypeError('Drawing manifest patent ID differs from task patent ID.');
  }
  if (manifest.ok !== true || manifest.command !== 'fetch-patent-drawings' ||
      !Array.isArray(manifest.saved_files) || manifest.saved_files.length !== manifest.figure_count ||
      !Array.isArray(manifest.figure_urls) || manifest.figure_urls.length !== manifest.figure_count ||
      manifest.figure_count < 1 || manifest.figure_count > 6) {
    throw new TypeError('Incomplete fetch-patent-drawings manifest.');
  }
  const files = manifest.saved_files.map(p => {
    if (typeof p !== 'string' || !basename(p).startsWith(canonical.display_id + '-fig') ||
        !/-fig\d+\.(?:png|jpe?g|webp)$/i.test(basename(p))) throw new TypeError('Unexpected patent figure filename in manifest.');
    return p.startsWith('[REDACTED_PATH]/') ? join(dirname(manifestPath), basename(p)) : resolve(p);
  });
  const images = files.map(file => {
    const bytes = readFileSync(file);
    const raster = detectRasterMimeFromBuffer(bytes);
    if (!raster || bytes.length > MAX_INLINE_IMAGE_BYTES) throw new TypeError('Invalid raster in patent drawing manifest.');
    return `data:${raster.mime};base64,${bytes.toString('base64')}`;
  });
  return { files, input: { ...input, patent_drawing_images: images,
    ...(['expired', 'abandoned'].includes(manifest.legal_status_hint) ? { patent_legal_status: manifest.legal_status_hint } : {}) } };
}

export function buildPatentVisualCompareRequest(input, options = {}) {
  assertPlainObject(input, 'PatentVisualCompare input');
  assertSafeObject(input, 'PatentVisualCompare input');

  const formId = assertNonemptyString(input.form_id, 'input.form_id', { maxLength: 128 });
  const productLabel = assertNonemptyString(input.product_label ?? input.label, 'input.product_label', { maxLength: 512 });
  const targetSpec = input.target_spec ?? input.saleable_spec;
  if (!targetSpec || (typeof targetSpec === 'string' && !targetSpec.trim())) {
    throw new TypeError('PatentVisualCompare input requires target_spec.');
  }

  const normPat = normalizeUsDesignPatentId(input.patent_id);
  const rawLegalStatus = input.patent_legal_status ?? 'active';
  if (rawLegalStatus === 'expired' || rawLegalStatus === 'abandoned') {
    throw new TypeError(
      `PatentVisualCompare refuses to spend paid vision tokens on ${rawLegalStatus} design patent "${normPat.display_id}".`,
    );
  }
  if (!PATENT_LEGAL_STATUS_INPUTS.includes(rawLegalStatus)) {
    throw new TypeError(
      `input.patent_legal_status must be one of ${PATENT_LEGAL_STATUS_INPUTS.join(', ')}.`,
    );
  }

  const rawPatImgs = input.patent_drawing_images ?? [];
  const rawFacImgs = input.factory_1688_images ?? [];
  if (!Array.isArray(rawPatImgs) || rawPatImgs.length === 0 || rawPatImgs.length > 6) {
    throw new TypeError('PatentVisualCompare requires 1..6 inline patent_drawing_images.');
  }
  if (!Array.isArray(rawFacImgs) || rawFacImgs.length === 0 || rawFacImgs.length > 6) {
    throw new TypeError('PatentVisualCompare requires 1..6 inline factory_1688_images.');
  }
  const patentImages = rawPatImgs.map((u, idx) => assertInlineDataImageUri(u, `input.patent_drawing_images[${idx}]`));
  const factoryImages = rawFacImgs.map((u, idx) => assertInlineDataImageUri(u, `input.factory_1688_images[${idx}]`));

  const imageDetail = options.imageDetail ?? 'high';
  if (!['high', 'original'].includes(imageDetail)) {
    throw new TypeError('PatentVisualCompare requires imageDetail "high" or "original" to distinguish solid vs broken patent lines.');
  }
  const settings = validateResponsesModelOptions(options);

  const userContent = [
    {
      type: 'input_text',
      text: JSON.stringify({
        form_id: formId,
        product_label: productLabel,
        target_spec: targetSpec,
        patent_id: normPat.display_id,
        patent_title: input.patent_title ?? null,
        patent_url: input.patent_url ?? null,
        patent_legal_status: rawLegalStatus,
        factory_offer_id: input.factory_offer_id ?? null,
        patent_figure_count: patentImages.length,
        factory_photo_count: factoryImages.length,
        image_order_note: `前 ${patentImages.length} 张图为美国外观设计专利（${normPat.display_id}）官方线条附图，随后 ${factoryImages.length} 张图为 1688 工厂候选实物图。`,
      }),
    },
    ...patentImages.map(url => ({
      type: 'input_image',
      image_url: url,
      detail: imageDetail,
    })),
    ...factoryImages.map(url => ({
      type: 'input_image',
      image_url: url,
      detail: imageDetail,
    })),
  ];

  return buildStructuredTaskRequest(settings, {
    instructions: [
      '请按美国外观设计专利一般观察者标准（Ordinary Observer Test），逐项比对所附美国外观专利官方线条图（区分实线主张保护范围与虚线不主张环境特征）与 1688 工厂候选实物图，输出严格符合 DesignPatentVisualComparator (schema_version: 1) 的纯简体中文结论。',
      '规则：',
      '1. 全程只输出自然简体中文（禁止夹杂英文段落或破折号“—”）：',
      '   - 若 1688 实物与专利实线主张的整体视觉轮廓、关键比例与标志性装饰面高度一致、一般买家容易混淆，verdict 填 "high_similarity_eliminate"（对应中文“高度撞脸（直接淘汰）”，applies_to_target_spec = true）；',
      '   - 若整体或局部存在相似特征、需要确认实物细节或做外观改款避让，verdict 填 "partial_similarity_verify_diff"（对应中文“局部相似（需确认改款点）”）；',
      '   - 若整体结构轮廓、核心装饰特征与专利实线主张明显不同，verdict 填 "distinct_appearance_low_risk"（对应中文“外观结构明显不同（低风险可跟进）”，applies_to_target_spec = false）；',
      '   - 若附图或实物图遮挡严重无法判断关键面，verdict 填 "insufficient_figures_needs_check"（对应中文“附图不全（待补图核对）”）。',
      '2. solid_line_claimed_features_zh 说明专利附图实线部分主张的核心外观特征；visual_similarities_zh 与 visual_differences_zh 用简明大白话列出具体相同点与不同点；actionable_conclusion_zh 以对应中文结论词开头给出给卖家的明确操作建议。',
      '3. disclaimer_zh 必须使用简体中文写明：“本结论仅为公开专利附图初步视觉比对提示，不构成最终不侵权法律意见；大货下单前须由专业知识产权律师复核。”',
      '4. Product-P3 边界：严禁输出任何分数、权重、FBA 费用或毛利率字段。',
    ],
    userContent,
    schemaName: 'design_patent_visual_comparator_v1',
    schema: PATENT_VISUAL_COMPARE_JSON_SCHEMA,
  });
}

function assertNoForbiddenMathKeysDeep(value, label, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 8) return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenMathKeysDeep(value[i], `${label}[${i}]`, depth + 1);
    }
    return;
  }
  assertPlainObject(value, label);
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_MATH_KEYS.has(k.toLowerCase())) {
      throw new TypeError(`${label}.${k} is a forbidden deterministic calculation/score field.`);
    }
    assertNoForbiddenMathKeysDeep(v, `${label}.${k}`, depth + 1);
  }
}

export function parsePatentVisualCompareResult(rawResponse, taskInput = null) {
  if (taskInput !== null && taskInput !== undefined) {
    assertPlainObject(taskInput, 'DesignPatentVisualComparator taskInput');
  }
  const payload = extractStructuredResponsePayload(rawResponse, 'DesignPatentVisualComparator');
  assertNoForbiddenMathKeysDeep(payload, 'DesignPatentVisualComparator');
  assertPlainObject(payload, 'DesignPatentVisualComparator');
  assertSafeObject(payload, 'DesignPatentVisualComparator');

  const allowedKeys = new Set(Object.keys(PATENT_VISUAL_COMPARE_JSON_SCHEMA.properties));
  for (const k of Object.keys(payload)) {
    if (!allowedKeys.has(k)) {
      throw new TypeError(`DesignPatentVisualComparator contains unexpected property "${k}".`);
    }
  }
  for (const reqKey of PATENT_VISUAL_COMPARE_JSON_SCHEMA.required) {
    if (!Object.hasOwn(payload, reqKey) || payload[reqKey] === undefined) {
      throw new TypeError(`DesignPatentVisualComparator is missing required property "${reqKey}".`);
    }
  }

  if (payload.schema_version !== 1 || payload.contract !== 'DesignPatentVisualComparator') {
    throw new TypeError('DesignPatentVisualComparator requires schema_version: 1 and contract: "DesignPatentVisualComparator".');
  }

  const formId = assertNonemptyString(payload.form_id, 'form_id', { maxLength: 128 });
  if (taskInput?.form_id && formId !== String(taskInput.form_id).trim()) {
    throw new TypeError(`DesignPatentVisualComparator form_id ("${formId}") does not match taskInput.form_id ("${taskInput.form_id}").`);
  }
  const normPat = normalizeUsDesignPatentId(payload.patent_id);
  if (taskInput?.patent_id) {
    const expectedPat = normalizeUsDesignPatentId(taskInput.patent_id);
    if (normPat.patent_number_digits !== expectedPat.patent_number_digits) {
      throw new TypeError(
        `DesignPatentVisualComparator patent_id ("${payload.patent_id}") does not match taskInput.patent_id ("${taskInput.patent_id}").`,
      );
    }
  }

  if (!PATENT_VISUAL_VERDICTS.includes(payload.verdict)) {
    throw new TypeError(`DesignPatentVisualComparator.verdict must be one of ${PATENT_VISUAL_VERDICTS.join(', ')}.`);
  }
  if (typeof payload.applies_to_target_spec !== 'boolean') {
    throw new TypeError('DesignPatentVisualComparator.applies_to_target_spec must be boolean.');
  }
  const effectiveApplies = payload.verdict === 'high_similarity_eliminate'
    ? true
    : (payload.verdict === 'distinct_appearance_low_risk' ? false : payload.applies_to_target_spec);

  const solidLineZh = sanitizeEmDashZh(assertNonemptyString(payload.solid_line_claimed_features_zh, 'solid_line_claimed_features_zh', { maxLength: 1200 }));
  const conclusionZh = sanitizeEmDashZh(assertNonemptyString(payload.actionable_conclusion_zh, 'actionable_conclusion_zh', { maxLength: 1200 }));
  const disclaimerZh = sanitizeEmDashZh(assertNonemptyString(payload.disclaimer_zh, 'disclaimer_zh', { maxLength: 600 }));

  for (const [field, textVal] of [
    ['solid_line_claimed_features_zh', solidLineZh],
    ['actionable_conclusion_zh', conclusionZh],
    ['disclaimer_zh', disclaimerZh],
  ]) {
    if (!CJK_CHAR_RE.test(textVal)) {
      throw new TypeError(`DesignPatentVisualComparator.${field} must be written in Simplified Chinese.`);
    }
  }
  if (!NON_CLEARANCE_ZH_RE.test(disclaimerZh)) {
    throw new TypeError('DesignPatentVisualComparator.disclaimer_zh must state that initial visual comparison is not final legal opinion.');
  }

  if (!Array.isArray(payload.visual_similarities_zh) || !Array.isArray(payload.visual_differences_zh)) {
    throw new TypeError('DesignPatentVisualComparator visual_similarities_zh and visual_differences_zh must be arrays.');
  }
  const similaritiesZh = payload.visual_similarities_zh
    .map((s, i) => sanitizeEmDashZh(assertNonemptyString(s, `visual_similarities_zh[${i}]`, { maxLength: 500 })));
  const differencesZh = payload.visual_differences_zh
    .map((s, i) => sanitizeEmDashZh(assertNonemptyString(s, `visual_differences_zh[${i}]`, { maxLength: 500 })));

  const labelZh = PATENT_VISUAL_VERDICT_LABELS_ZH[payload.verdict];
  return {
    valid: true,
    contract: 'DesignPatentVisualComparator',
    schema_version: 1,
    form_id: formId,
    patent_id: normPat.display_id,
    ...(taskInput?.patent_url ? { patent_url: String(taskInput.patent_url) } : {}),
    ...(taskInput?.factory_offer_id ? { factory_offer_id: String(taskInput.factory_offer_id) } : {}),
    verdict: payload.verdict,
    verdict_label_zh: labelZh,
    applies_to_target_spec: effectiveApplies,
    solid_line_claimed_features_zh: solidLineZh,
    visual_similarities_zh: similaritiesZh,
    visual_differences_zh: differencesZh,
    actionable_conclusion_zh: conclusionZh,
    disclaimer_zh: disclaimerZh,
  };
}
