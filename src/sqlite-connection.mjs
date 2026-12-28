// Read the two schema flags in place. Only in-memory fixtures may initialize them.
export const SELECTION_SCHEMA = { version: 2, shift: 0, table: 'candidate_presentations' };
export const BUDGET_SCHEMA = { version: 1, shift: 16, table: 'openai_request_ledger' };

export function hasCurrentSchema(db, { version, shift, table }) {
  const word = db.prepare('PRAGMA user_version').get().user_version;
  const installed = (word >>> shift) & 0xffff;
  if (installed > version) throw new Error(`Unsupported newer SQLite schema for ${table}: ${installed}`);
  return (
    installed === version && Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))
  );
}

export function markSchemaCurrent(db, { version, shift }) {
  if (db.location()) throw Error('禁止迁移真实账本');
  const word = db.prepare('PRAGMA user_version').get().user_version;
  const updated = (word & ~(0xffff << shift)) | (version << shift);
  if (word !== updated) db.exec(`PRAGMA user_version = ${updated}`);
}
