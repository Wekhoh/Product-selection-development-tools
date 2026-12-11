import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The two stores can share a file or be initialized independently. Each owns
// one half of SQLite's single user_version word. Zero means not yet migrated.
export const SELECTION_SCHEMA = { version: 2, shift: 0, table: 'candidate_presentations' };
export const BUDGET_SCHEMA = { version: 1, shift: 16, table: 'openai_request_ledger' };

export function hasCurrentSchema(db, { version, shift, table }) {
  const word = db.prepare('PRAGMA user_version').get().user_version;
  const installed = (word >>> shift) & 0xffff;
  if (installed > version) throw new Error(`Unsupported newer SQLite schema for ${table}: ${installed}`);
  return installed === version && Boolean(db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
  ).get(table));
}

// Called inside the component's last migration transaction, under its write lock.
export function markSchemaCurrent(db, { version, shift }) {
  const word = db.prepare('PRAGMA user_version').get().user_version;
  const updated = (word & ~(0xffff << shift)) | (version << shift);
  if (word !== updated) db.exec(`PRAGMA user_version = ${updated}`);
}

export function isImmutableSqliteUri(path) {
  return typeof path === 'string' && path.startsWith('file:') && new URL(path).searchParams.get('immutable') === '1';
}

export function closeOwnedSqlite(db, directory) {
  try {
    db?.close();
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 20 });
  }
}

export function openReadOnlySqlite(file, { immutable = false } = {}) {
  const walPath = `${file}-wal`;
  const journalPath = `${file}-journal`;
  const hasWal = !immutable && existsSync(walPath);
  const hasJournal = !immutable && existsSync(journalPath);
  const needsSnapshot = hasWal || hasJournal;
  let db;
  let directory;
  try {
    if (needsSnapshot) {
      // Let SQLite read and recover any sidecars on a private copy of the database.
      const projectData = fileURLToPath(new URL('../.local/', import.meta.url));
      const fromProjectData = relative(projectData, file);
      const privateData = !isAbsolute(fromProjectData) && fromProjectData.split(sep)[0] !== '..';
      directory = mkdtempSync(join(privateData ? projectData : tmpdir(), 'sqlite-readonly-'));
      const snapshot = join(directory, 'snapshot.sqlite3');
      copyFileSync(file, snapshot);
      if (hasWal) copyFileSync(walPath, `${snapshot}-wal`);
      if (hasJournal) copyFileSync(journalPath, `${snapshot}-journal`);
      // Recover a hot rollback journal only on the private copy. All handles
      // returned to the caller are opened read-only at the SQLite level.
      if (hasJournal) {
        const recovery = new DatabaseSync(snapshot);
        try { recovery.prepare('PRAGMA schema_version').get(); } finally { recovery.close(); }
      }
      db = new DatabaseSync(snapshot, { readOnly: true, timeout: 5000 });
    } else {
      db = new DatabaseSync(`${pathToFileURL(file).href}?immutable=1`, { readOnly: true, timeout: 5000 });
    }
    return { db, directory };
  } catch (error) {
    closeOwnedSqlite(db, directory);
    throw error;
  }
}
