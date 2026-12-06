import { sha256Hex } from './utils/objects.mjs';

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
