import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { sanitizeDiagnosticText } from './contracts.mjs';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveReceiptFile } from './adapters/mcp-envelope.mjs';
import { sha256Hex } from './utils/objects.mjs';
import { hasValidRasterMagicBytes } from './utils/raster.mjs';
import { mapConcurrent } from './utils/concurrency.mjs';

const imageFields = new Set(['images', 'image_urls', 'target_images', 'peer_images', 'subject_images',
  'factory_1688_images', 'patent_drawing_images', 'sheet_images', 'keepa_images']);

// Resolve only workflow attachment slots. A peer's own spec, evidence refs and
// indices keep their original order even when several peers use the same bytes.
export function resolveWorkflowImages(input, baseDir, { db, dbPath, paths, relativeTo } = {}) {
  const files = new Map(), images = new Map();
  let imageStore;
  function resolveImage(ref) {
    if (Array.isArray(ref)) return ref.map(resolveImage);
    if (ref && typeof ref === 'object' && !('file' in ref || 'path' in ref || 'sha256' in ref || 'sqlite_image_sha256' in ref)) {
      return Object.fromEntries(Object.entries(ref).map(([key, value]) => [key, resolveImage(value)]));
    }
    if (typeof ref === 'string' && /^(?:data:|https?:\/\/)/i.test(ref)) return ref;
    const handle = typeof ref === 'string' && /^sha256:([a-f0-9]{64})$/.exec(ref);
    const name = typeof ref === 'string' ? (handle ? null : ref) : ref?.file ?? ref?.path;
    const expected = handle?.[1] ?? ref?.sha256 ?? ref?.sqlite_image_sha256;
    if (!name && !expected) return ref;
    const file = name ? resolve(baseDir, name) : null;
    if (relativeTo) return file ? { ...(typeof ref === 'object' ? ref : {}), file: relative(relativeTo, file) } : ref;
    let digest = file ? files.get(file) : expected;
    if (!digest || !images.has(digest)) {
      if (!file && !db && dbPath) imageStore ??= new DatabaseSync(dbPath, { readOnly: true });
      const bytes = file ? readFileSync(file) : (db ?? imageStore)?.prepare('SELECT bytes FROM selection_evidence_images WHERE sha256=?').get(expected)?.bytes;
      if (!bytes) throw new Error('Missing workflow image for SHA-256 ' + expected);
      const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      digest = sha256Hex(buffer);
      const type = ['png', 'jpeg', 'webp'].find(ext => hasValidRasterMagicBytes(buffer, ext));
      if (!type) throw new TypeError('Workflow image must contain PNG, JPEG or WebP bytes.');
      if (!images.has(digest)) images.set(digest, 'data:image/' + type + ';base64,' + buffer.toString('base64'));
      if (file) files.set(file, digest);
    }
    if (expected && expected !== digest) throw new Error('Workflow image SHA-256 mismatch.');
    let uri = images.get(digest);
    if (ref?.data_uri_prefix) {
      const prefix = uri.slice(0, uri.indexOf(',') + 1);
      if (ref.data_uri_prefix.toLowerCase().replace('image/jpg;', 'image/jpeg;') !== prefix) throw new Error('Workflow image MIME mismatch.');
      uri = ref.data_uri_prefix + uri.slice(prefix.length);
    }
    if (file && paths) paths.set(uri, file);
    return uri;
  }
  function visit(value) {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== 'object') return value;
    const result = { ...value };
    for (const [key, item] of Object.entries(value)) {
      if (imageFields.has(key)) result[key] = resolveImage(item);
      else if (['input', 'items', 'peers', 'prior_factory_reference_images', 'detail'].includes(key)) result[key] = visit(item);
    }
    return result;
  }
  try { return visit(input); } finally { imageStore?.close(); }
}

// A saved card has a single working directory. Relocate only the incoming manifest's file handles.
// Files referenced by an external workflow input or pack continue to resolve beside that file.
export function rebaseCardEvidence(entry, fromDir, toDir) {
  if (!entry || !fromDir || resolve(fromDir) === resolve(toDir)) return entry;
  function visit(value, key) {
    if (imageFields.has(key) || key === 'input') return resolveWorkflowImages({ [key]: value }, fromDir, { relativeTo: toDir })[key];
    if (Array.isArray(value)) return value.map(item => visit(item, key));
    if (typeof value === 'string' && (/_files?$/.test(key) || ['file', 'raw_artifact_path', 'redacted_screenshot_path',
      'gate4_receipt', 'evidence_review_packet', 'followup_factories'].includes(key))) {
      return relative(toDir, resolveReceiptFile(fromDir, value));
    }
    if (!value || typeof value !== 'object' || ['receipt', 'envelope', 'gate4_receipt', 'evidence_review_packet'].includes(key)) return value;
    return Object.fromEntries(Object.entries(value).map(([field, child]) => [field, visit(child, field)]));
  }
  const rebased = visit(entry, '');
  const main = rebased.selection_evidence?.main_purchase_entry;
  if (main) main.receipt_ref_dir = relative(toDir, resolve(fromDir, main.receipt_ref_dir ?? '.'));
  if (Array.isArray(entry.raw_receipt_files)) {
    rebased.raw_receipt_dirs = Object.fromEntries(entry.raw_receipt_files.map((file, i) => [
      rebased.raw_receipt_files[i], relative(toDir, resolve(fromDir, entry.raw_receipt_dirs?.[file] ?? '.')),
    ]));
  }
  return rebased;
}

// Card inputs, workflow receipts and sealed report inputs can all refer to the
// same photograph. Keep its original bytes once, hydrating only the active card.
export function serializeCardArtifact(db, value) {
  const images = new Map();
  const references = new Map();
  const json = JSON.stringify(value, (_key, item) => {
    if (typeof item !== 'string' || !item.startsWith('data:image/')) return item;
    const existing = references.get(item);
    if (existing) return existing;
    const separator = item.indexOf(';base64,');
    if (separator < 0) return item;
    const encoded = item.slice(separator + 8);
    const bytes = Buffer.from(encoded, 'base64');
    if (!bytes.length || bytes.toString('base64') !== encoded) return item;
    const digest = sha256Hex(bytes);
    images.set(digest, bytes);
    const reference = { sqlite_image_sha256: digest, data_uri_prefix: item.slice(0, separator + 8) };
    references.set(item, reference);
    return reference;
  });
  if (images.size) {
    const insert = db.prepare('INSERT OR IGNORE INTO selection_evidence_images(sha256,bytes) VALUES(?,?)');
    for (const [sha, bytes] of images) insert.run(sha, bytes);
  }
  return json;
}

export function readCardArtifact(db, json) {
  const images = new Map();
  let selectImage;
  return JSON.parse(json, (_key, item) => {
    if (!item?.sqlite_image_sha256 || !item?.data_uri_prefix) return item;
    const digest = item.sqlite_image_sha256;
    if (!images.has(digest)) {
      selectImage ??= db.prepare('SELECT bytes FROM selection_evidence_images WHERE sha256=?');
      const image = selectImage.get(digest);
      const bytes = image ? Buffer.from(image.bytes) : null;
      if (!bytes || sha256Hex(bytes) !== digest) throw new Error('Stored selection image SHA-256 mismatch.');
      images.set(digest, bytes.toString('base64'));
    }
    return item.data_uri_prefix + images.get(digest);
  });
}

const runFile = promisify(execFile);
const CONTACT_SHEET_SCRIPT = fileURLToPath(new URL('../scripts/render_contact_sheet.py', import.meta.url));

// Only a verified inline image or a public image URL can come from a product listing.
// Local paths supplied by a connector never reach the Python renderer.
export function listingPhotoSources(row) {
  const sources = [row.main_image, row.image_url, row.imageUrl, row.image,
    ...(Array.isArray(row.peer_images) ? row.peer_images : []), ...(Array.isArray(row.images) ? row.images : [])];
  return [...new Set(sources.filter(value => typeof value === 'string' && /^(https?:\/\/|data:image\/)/i.test(value)))];
}

export async function renderListingSheets(rows, mode, { directory, online = false, imagePool }) {
  mkdirSync(directory, { recursive: true });
  const sheets = [], originals = new Map();
  const pageSize = mode === '1688' ? 24 : 16;
  const pool = mode === 'amazon' ? imagePool : null;
  const width = pool?.size ?? 1;
  const offsets = Array.from({ length: Math.ceil(rows.length / pageSize) }, (_, i) => i * pageSize);
  // Release each slot as soon as its page finishes. Assemble in source order.
  let missing = false;
  const pages = await mapConcurrent(offsets, width, async offset => {
    if (missing) return;
    const draw = () => renderListingPage(rows.slice(offset, offset + pageSize), mode, directory, online, offset);
    const page = await (pool ? pool.run(draw) : draw());
    if (!page) missing = true;
    return page;
  });
  for (const page of pages) {
    if (!page) return { sheets: [], originals };
    sheets.push(page.sheet);
    for (const [asin, photos] of page.originals) originals.set(asin, photos);
  }
  return { sheets, originals };
}

async function renderListingPage(page, mode, directory, online, offset) {
  const scratch = mkdtempSync(resolve(directory, 'render-'));
  const originals = new Map();
  try {
    const items = page.map((row, i) => {
      const [data, ...gallery] = listingPhotoSources(row);
      const tile = { asin: row.asin, candidate_id: row.candidate_id, offer_id: row.offer_id,
        title: row.title, price_usd: row.price_usd ?? row.price, price_cny: row.price_cny, moq: row.moq, tile_index: i + 1,
        gallery_urls: mode === 'amazon' && online ? gallery.filter(url => /^https?:\/\//i.test(url)) : [] };
      if (typeof data !== 'string') return tile;
      if (/^https?:\/\//i.test(data)) return { ...tile, image_url: data };
      const match = /^data:image\/(png|jpeg|webp);base64,(.+)$/i.exec(data);
      if (!match) return tile;
      const bytes = Buffer.from(match[2], 'base64');
      if (!hasValidRasterMagicBytes(bytes, match[1].toLowerCase())) return tile;
      const path = resolve(scratch, String(i) + '.' + match[1]);
      writeFileSync(path, bytes);
      return { ...tile, image_path: path };
    });
    const stem = 'sheet-' + offset;
    const input = resolve(scratch, 'listings.json'), output = resolve(scratch, stem + '.png');
    writeFileSync(input, JSON.stringify(items));
    const result = await runPythonContactSheet({ inputPath: input, outputPath: output, mode, offline: !online, originalsDir: scratch });
    if (result.images_loaded !== page.length) return null;
    const sheet = 'data:image/png;base64,' + readFileSync(output).toString('base64');
    for (const [i, row] of page.entries()) {
      const [main, ...gallery] = listingPhotoSources(row);
      const base = stem + '-' + (i + 1);
      const readPhoto = name => 'data:image/png;base64,' + readFileSync(resolve(scratch, name + '.png')).toString('base64');
      const photos = [main.startsWith('data:image/') ? main : readPhoto(base), ...gallery.filter(photo => photo.startsWith('data:image/'))];
      for (const j of result.gallery_views?.[i] ?? []) photos.push(readPhoto(base + '-view-' + j));
      originals.set(row.asin ?? row.offer_id, [...new Set(photos)]);
    }
    return { sheet, originals };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function runPythonContactSheet({ inputPath, outputPath, manifestOut, title, offline, mode, cols, rows, originalsDir }) {
  const pyArgs = [
    CONTACT_SHEET_SCRIPT,
    '--input', resolve(inputPath),
    '--output', resolve(outputPath),
  ];
  if (manifestOut) pyArgs.push('--manifest-out', resolve(manifestOut));
  if (title) pyArgs.push('--title', title);
  if (mode) pyArgs.push('--mode', mode);
  if (cols !== undefined && cols !== null) pyArgs.push('--cols', String(cols));
  if (rows !== undefined && rows !== null) pyArgs.push('--rows', String(rows));
  if (originalsDir) pyArgs.push('--originals-dir', resolve(originalsDir));
  if (offline) pyArgs.push('--offline');

  const env = { ...process.env, PYTHONUTF8: '1' };
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const bin of candidates) {
    let result;
    try {
      result = await runFile(bin, pyArgs, { encoding: 'utf8', env, windowsHide: true });
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      const detail = sanitizeDiagnosticText((error.stderr || error.stdout || 'contact-sheet 脚本执行失败').trim());
      throw new Error(`contact-sheet 渲染失败：${detail}`);
    }
    return JSON.parse(result.stdout);
  }
  throw new Error('未找到可用的 Python 3 解释器（python / python3）。');
}
