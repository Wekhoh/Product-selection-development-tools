import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from './utils/objects.mjs';
import { hasValidRasterMagicBytes } from './utils/raster.mjs';

const imageFields = new Set(['images', 'image_urls', 'target_images', 'peer_images', 'subject_images',
  'factory_1688_images', 'patent_drawing_images', 'sheet_images']);

// Resolve only workflow attachment slots. A peer's own spec, evidence refs and
// indices keep their original order even when several peers use the same bytes.
export function resolveWorkflowImages(input, baseDir, { db, dbPath, paths, relativeTo } = {}) {
  const files = new Map(), images = new Map();
  let imageStore;
  function resolveImage(ref) {
    if (typeof ref === 'string' && /^(?:data:|https?:\/\/)/i.test(ref)) return ref;
    const handle = typeof ref === 'string' && /^sha256:([a-f0-9]{64})$/.exec(ref);
    const name = typeof ref === 'string' ? (handle ? null : ref) : ref?.file ?? ref?.path;
    const expected = handle?.[1] ?? ref?.sha256 ?? ref?.sqlite_image_sha256;
    if (!name && !expected) return ref;
    const file = name ? resolve(baseDir, name) : null;
    if (relativeTo) return file ? { file: relative(relativeTo, file), ...(expected && { sha256: expected }) } : ref;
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
      if (imageFields.has(key) && Array.isArray(item)) result[key] = item.map(resolveImage);
      else if (['input', 'items', 'peers', 'prior_factory_reference_images', 'detail'].includes(key)) result[key] = visit(item);
    }
    return result;
  }
  try { return visit(input); } finally { imageStore?.close(); }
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
