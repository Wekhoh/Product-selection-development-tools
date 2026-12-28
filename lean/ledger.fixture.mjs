import { randomUUID } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { SelectionStore } from '../src/store.mjs';
import { OpenAiBudgetLedger } from '../src/openai/budget-ledger.mjs';
import { requestKeys } from '../src/provider-lookups.mjs';
import { digest } from './receipts.mjs';

// Only the child can see this synthetic tree. No credentials, shared path
// or subprocess access is passed through to the real host entry.
export function isolatedHost(cwd) {
  for (const part of ['src', 'lean']) {
    const from = resolve(import.meta.dirname, '..', part);
    cpSync(from, resolve(cwd, part), { recursive: true, filter(path) {
      const file = lstatSync(path);
      if (file.isDirectory()) return !path.slice(from.length).includes('.');
      return file.isFile() && (/\.mjs$/.test(path) || /[\\/](?:profile|isolated-1688)\.json$/.test(path));
    } });
  }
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
export function memoryLedger() {
  const store = new SelectionStore(':memory:');
  new OpenAiBudgetLedger(store, { testMode: true });
  return store.db;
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

// A redacted local-tool envelope. No live IDs, credentials or response data.
export function diagnosticFixture(db, day) {
  const parameters = { asin: 'B000000099', conditionType: 'new_new', marketplaceIds: ['ATVPDKIKX0DER'],
    sellerId: 'fixture' };
  const params = { region: 'NA', method: 'GET', endpoint: 'listingsRestrictions_getListingsRestrictions', parameters };
  const text = '# SP-API Error\n\n❌ **Status**: undefined undefined\n\n## Request Details\n' +
    '- **Endpoint**: ' + params.endpoint + '\n- **Method**: GET\n\n### Parameters\n```json\n' +
    JSON.stringify(parameters) + '\n```\n\n## Response\n### Error\n- **Code**: ECONNRESET\n' +
    '- **Message**: Client network socket disconnected before secure TLS connection was established\n\n### Recommendations';
  const payload = { content: [{ type: 'text', text }] };
  const id = saveReceipt(db, day, 'sp_api_read_only', params, payload, {
    provider: 'sp_api', tool_version: '2021-08-01', finished_at: day + 'T00:01:00.000Z',
  });
  const { requestKey } = db.prepare('SELECT logical_request_key requestKey FROM api_request_ledger WHERE rowid=?').get(id);
  return { day, mode: 'authorized', deadline: Date.now() + 120000,
    diagnostic: { id, hash: digest(payload), requestKey } };
}
