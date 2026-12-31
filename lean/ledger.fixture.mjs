import { randomUUID } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { SelectionStore } from '../src/store.mjs';
import { OpenAiBudgetLedger } from '../src/openai/budget-ledger.mjs';
import { requestKeys } from '../src/provider-lookups.mjs';
import { digest } from './receipts.mjs';
import { sha256Hex } from '../src/utils/objects.mjs';

export function receiptImage(root) {
  const file = 'receipt.png';
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  writeFileSync(resolve(root, file), bytes);
  return { file, sha256: sha256Hex(bytes) };
}

export function copyRuntime(cwd, includeFixtures = false) {
  for (const part of ['src', 'lean']) {
    const from = resolve(import.meta.dirname, '..', part);
    cpSync(from, resolve(cwd, part), { recursive: true, filter(path) {
      const file = lstatSync(path);
      if (file.isDirectory()) return !path.slice(from.length).includes('.');
      if (!file.isFile()) return false;
      if (/[\\/](?:profile|isolated-1688)\.json$/.test(path)) return true;
      return /\.(?:m?js|css|svg)$/.test(path) && (includeFixtures || !/\.(?:fixture|test)\./.test(path));
    } });
  }
}

// Only the child can see this synthetic tree. No credentials, shared path
// or subprocess access is passed through to the real host entry.
export function isolatedHost(cwd) {
  copyRuntime(cwd, true);
  const local = resolve(cwd, '.local');
  mkdirSync(local);
  return (args, input, actor = 'synthetic-host') => execFileSync(process.execPath, [
    '--permission', '--allow-fs-read=' + cwd, '--allow-fs-write=' + local, ...args,
  ], {
    windowsHide: true, cwd, env: { CODEX_THREAD_ID: actor }, timeout: 20000,
    encoding: 'utf8', stdio: 'pipe', input: input && JSON.stringify(input),
  });
}

// Historical and failure examples use the same in-memory columns as dispatch.
// No files, provider configuration, billing policy or old samples are loaded.
export function memoryStore() {
  const store = new SelectionStore(':memory:');
  new OpenAiBudgetLedger(store, { testMode: true });
  return store;
}

export function memoryLedger() {
  return memoryStore().db;
}

// Simulate only the connector. Queue tests choose exactly when to run beforeSend.
export function mockClient(callTool, methods) {
  return { supports: () => true, validate() {}, close() {}, callTool, ...methods };
}

// A normal response counts as sent only after the real dispatch check.
export function immediateClient(reply, methods) {
  const sent = [];
  return mockClient((tool, params, { beforeSend }) => {
    beforeSend();
    sent.push(tool);
    return reply(tool, params, sent.length);
  }, { sent, ...methods });
}

export function saveReceipt(db, day, tool, params, body, { provider = 'sellersprite', date = day, ...extra } = {}) {
  if (db.location()) throw Error('synthetic records require an in-memory database');
  const stamped = date + 'T00:00:00.000Z';
  const row = {
    ...requestKeys({
      provider,
      tool_name: tool,
      tool_version: extra.tool_version ?? (provider === 'sellersprite' ? 'v2' : 'v1'),
      observation_cutoff_date: date,
      params,
    }),
    attempt_id: randomUUID(),
    tool_name: tool,
    mode: 'fresh_observation',
    stage: 'general',
    status: 'completed',
    repeat_submission_allowed: 1,
    created_at: stamped,
    finished_at: stamped,
    updated_at: stamped,
    response_payload_json: JSON.stringify(body),
    payload_sha256: digest(body),
    ...extra,
  };
  const names = Object.keys(row);
  if (!names.every((name) => /^[a-z_0-9]+$/.test(name))) throw Error('invalid fixture column');
  return db
    .prepare(`INSERT INTO api_request_ledger (${names}) VALUES (${names.map(() => '?')})`)
    .run(...Object.values(row)).lastInsertRowid;
}
