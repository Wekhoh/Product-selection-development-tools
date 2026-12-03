import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { openSelectionStore } from '../src/store.mjs';
import { completedInvestigation, day, deepReceipts, investigation, storeLead } from './helpers/card-receipts.mjs';
import { bindQuoteEvidence } from './helpers/selection-evidence.mjs';
import { runCliMem, withTempDirAsync } from './helpers/test-fixtures.mjs';

const id = 'synthetic-parity-card';
const profile = 'docs/design/reference-profile.r59.draft.json';

async function makeInput(dir, evidenceOptions = {}) {
  const setup = openSelectionStore(':memory:');
  try {
    return await completedInvestigation(setup, dir, id, evidenceOptions);
  } finally {
    setup.close();
  }
}

async function runEntrypoints(dir, entry, originalQuery = null) {
  const spec = { as_of_date: day, receipt_store_dir: '.', candidates: [entry],
    raw_receipt_files: entry.raw_receipt_files, discovery_source_receipts: entry.discovery_source_receipts ?? [] };
  const input = join(dir, 'receipts.json');
  writeFileSync(input, JSON.stringify(spec));
  const hooks = { allowTestDoubleReceipt: true, allowTestDoubleReceipts: true };
  const outcomes = new Map();
  for (const command of ['single-product', 'daily-batch', 'selection-agent-loop', 'export-report']) {
    const db = join(dir, command + '.sqlite');
    const report = join(dir, command);
    if (command !== 'export-report' || originalQuery) {
      const setup = openSelectionStore(db);
      try {
        if (originalQuery) {
          const attempt = setup.reserveRequestAttempt({ account_scope: 'test-native', provider: 'sellersprite',
            tool_name: 'asin_list', observation_cutoff_date: day, params: originalQuery });
          setup.markAttemptInFlight(attempt.attempt_id);
          setup.completeAttempt(attempt.attempt_id, { payload: entry.q31_page });
        }
        if (command === 'selection-agent-loop') storeLead(setup, id);
      } finally {
        setup.close();
      }
    }
    const args = [command, '--db', db, '--profile', profile];
    if (command === 'selection-agent-loop') {
      // The investigator has not supplied the source package yet. Close and reopen
      // the CLI on the persisted claim once it arrives, using the same run identifier.
      const manifestPath = join(dir, 'loop.json');
      const manifest = { as_of_date: day, batch_id: 'parity', receipt_store_dir: '.', investigations: {} };
      args.push('--input', manifestPath, '--report-dir', report, '--limit', '1', '--max-waves', '0');
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const first = await runCliMem(args, hooks);
      assert.equal(first.code, 0, first.stderr);
      const pause = JSON.parse(first.stdout);
      assert.equal(pause.status, 'paused');
      assert.equal(pause.checkpoint.step_id, 'investigate');
      assert.ok(pause.checkpoint.reservoir_id);
      manifest.investigations[pause.checkpoint.reservoir_id] = entry;
      writeFileSync(manifestPath, JSON.stringify(manifest));
    } else if (command === 'export-report') {
      args.push('--batch', input, '--output', report);
    } else {
      args.push('--input', input, '--report-dir', report);
      if (command === 'single-product') args.push('--rescan', '--receipt-store-dir', dir);
    }
    const run = await runCliMem(args, hooks);
    const state = run.stdout.trim() ? JSON.parse(run.stdout) : {};
    if (command === 'export-report' && !originalQuery) assert.equal(existsSync(db), false, 'Report export created a source database');
    const path = join(report, 'result.json');
    outcomes.set(command, {
      candidate: existsSync(path) ? JSON.parse(readFileSync(path)).candidates.find(candidate => candidate.candidate_id === id) : null,
      failure: run.code === 0 ? state.checkpoint?.reason : run.stderr,
    });
  }
  return outcomes;
}

function facts(candidate) {
  const periodId = candidate.qualification.primary_period_id ?? candidate.qualification.display_period_id;
  const period = candidate.operating_periods?.find(row => row.id === periodId) ?? candidate;
  return {
    mode: candidate.qualification.mode,
    counts: candidate.qualification.counts_toward_target,
    total: candidate.total,
    total_range: candidate.total_range,
    core: candidate.core_85_range,
    margin: period.diagnostics.economics.margin_range,
    leaf: candidate.target_leaf_node,
  };
}

test('single, daily, interrupted/resumed loop and fresh report export adjudicate one verified card identically', async () => {
  await withTempDirAsync('card-equivalence-', async dir => {
    const outcomes = await runEntrypoints(dir, await makeInput(dir));
    const snapshots = [];
    for (const [name, { candidate, failure }] of outcomes) {
      assert.ok(candidate, name + ': ' + (failure ?? 'No card was published'));
      const result = facts(candidate);
      assert.equal(result.counts, true, name + ': ' + JSON.stringify(candidate.qualification));
      assert.ok(result.core?.length === 2 && result.core[0] > 0, name);
      assert.ok(result.margin?.length === 2 && result.margin[0] >= 0.30, name);
      assert.equal(result.leaf, '111111', name);
      snapshots.push(result);
    }
    for (const snapshot of snapshots.slice(1)) assert.deepEqual(snapshot, snapshots[0]);
  });
});

test('all four entry points recover the query of a row-only provider response by its digest', async () => {
  await withTempDirAsync('card-native-ranking-', async dir => {
    const entry = await makeInput(dir);
    const { page, items } = entry.q31_page;
    entry.q31_page = { page, items };
    const file = entry.raw_receipt_files.find(path => path.startsWith('leaf-ranking-'));
    writeFileSync(join(dir, file), JSON.stringify(entry.q31_page));
    const query = { marketplace: 'US', filtersub: true, node_paths: ['100000:111111'],
      page: { cursor: '0', size: 100 }, orderfield: 'bsr' };
    let reference;
    for (const [command, { candidate, failure }] of await runEntrypoints(dir, entry, query)) {
      assert.ok(candidate, failure);
      assert.equal(candidate.complete_leaf_count, 1, command);
      assert.equal(candidate.qualification.counts_toward_target, true, command);
      reference ??= facts(candidate);
      assert.deepEqual(facts(candidate), reference, command);
    }
  });
});

test('a published private batch cannot re-export a changed fact using its original SQLite receipt', async () => {
  await withTempDirAsync('card-export-receipt-', async dir => {
    const entry = await makeInput(dir);
    const input = join(dir, 'original.json');
    const snapshot = join(dir, 'assembled.json');
    const db = join(dir, 'selection.sqlite');
    const output = join(dir, 'preview');
    writeFileSync(input, JSON.stringify({ as_of_date: day, receipt_store_dir: '.', candidates: [entry] }));
    const hooks = { allowTestDoubleReceipt: true, allowTestDoubleReceipts: true };
    const built = await runCliMem(['assemble-live-batch', '--input', input, '--db', db,
      '--profile', profile, '--receipt-store-dir', dir, '--batch-out', snapshot], hooks);
    assert.equal(built.code, 0, built.stderr);
    const args = ['export-report', '--db', db, '--batch', snapshot, '--profile', profile,
      '--receipt-store-dir', dir, '--output', output];
    const original = await runCliMem(args, hooks);
    assert.equal(original.code, 0, original.stderr);
    const edited = JSON.parse(readFileSync(snapshot, 'utf8'));
    edited.candidates[0].selection_checks.target_leaf_node = '999999';
    writeFileSync(snapshot, JSON.stringify(edited));
    const forged = await runCliMem(args, hooks);
    assert.notEqual(forged.code, 0);
    assert.match(forged.stderr, /原始回执|入账/);
  });
});

test('all four entrypoints hold an unrelated return rate, a sales-ranked small category and a quote missing its checkout image', async () => {
  await withTempDirAsync('card-holds-', async root => {
    for (const [reason, options] of [
      ['foreign-category', { returnLeafNode: '999999' }],
      ['sales-ranking', { bsrOrderField: 'total_units' }],
      ['missing-settlement', {}],
    ]) {
      const dir = join(root, reason);
      mkdirSync(dir);
      const entry = await makeInput(dir, options);
      if (reason === 'missing-settlement') delete entry.quotes_1688[0].redacted_screenshot_path;
      for (const [name, { candidate, failure }] of await runEntrypoints(dir, entry)) {
        const label = name + ' for ' + reason;
        assert.ok(candidate, label + ': ' + failure);
        assert.equal(candidate.qualification.counts_toward_target, false, label);
        assert.equal(candidate.effective_disposition, 'pending_evidence', label);
        assert.equal(candidate.target_leaf_node, '111111', label);
        if (reason === 'sales-ranking') {
          assert.equal(candidate.complete_leaf_count, null, label);
          assert.ok(facts(candidate).margin?.[0] >= 0.30, label);
        } else {
          assert.equal(candidate.complete_leaf_count, 1, label);
          assert.equal(facts(candidate).margin, null, label);
        }
      }
    }
  });
});

test('first Gate-4 for a new qualifying card uses the source receipts and the selected Codex service tier', async () => {
  await withTempDirAsync('fresh-review-', async dir => {
    const entry = await makeInput(dir);
    const { gate4_receipt: priorMock, evidence_review_packet: packet, ...unreviewed } = entry;
    const origin = join(dir, 'unreviewed.json'), packetPath = join(dir, 'packet.json');
    writeFileSync(origin, JSON.stringify({ as_of_date: day, candidates: [unreviewed], raw_receipt_files: entry.raw_receipt_files }));
    writeFileSync(packetPath, JSON.stringify(packet));
    const db = join(dir, 'current.sqlite');
    const store = openSelectionStore(db);
    try {
      store.upsertCandidateForm(entry.form);
      assert.equal(store.getEvaluationsForForm(id).length, 0);
    } finally {
      store.close();
    }
    for (const tier of ['default', 'ultrafast']) {
      const receiptDir = join(dir, tier);
      mkdirSync(receiptDir);
      const output = join(dir, tier + '.json');
      const used = [];
      const run = await runCliMem(['redteam-review', '--db', db, '--input', origin, '--packet', packetPath,
        '--output', output, '--receipt-store-dir', receiptDir, '--service-tier', tier], {
        codexMockExecutor: async ({ outputFilePath, serviceTier }) => {
          used.push(serviceTier);
          writeFileSync(outputFilePath, JSON.stringify(priorMock.review));
          return { exitCode: 0 };
        },
      });
      assert.equal(run.code, 0, run.stderr);
      assert.deepEqual(used, [tier], run.stdout);
      const result = JSON.parse(readFileSync(output));
      assert.equal(result.status, 'ready');
      assert.equal(result.form_spec_sha256, priorMock.form_spec_sha256);
    }
  });
});

test('the owner-picked single-product rescan renders five factory questions on a crossing margin card and preserves them on export', async () => {
  await withTempDirAsync('owner-crossing-', async dir => {
    const db = join(dir, 'owner.sqlite'), input = join(dir, 'receipts.json');
    const store = openSelectionStore(db);
    try {
      const entry = investigation(store, dir, id);
      const form = store.getCandidateForm(id);
      assert.equal(form.gate1a_result_json, null);
      const first = entry.quotes_1688[0];
      const second = { ...first, quote_id: 'alternative-finish', factory_id: 'finishing-factory', offer_id: 'finishing-offer',
        spec_variant_key: 'alternative-finish', unit_price_cny: 158.4, goods_cny_total: 15840 };
      second.sku_lines = first.sku_lines.map(line => ({ ...line, offer_id: second.offer_id, unit_price_cny: second.unit_price_cny }));
      entry.quotes_1688.push(bindQuoteEvidence(second, form, { baseDir: dir }));
      entry.step5_receipts = deepReceipts(form);
      writeFileSync(input, JSON.stringify({ as_of_date: day, candidates: [entry], raw_receipt_files: entry.raw_receipt_files }));
      const questions = entry.step5_receipts['factory-inquiry-1688'].receipt.result.wangwang_questions;
      const scan = async folder => {
        const report = join(dir, folder);
        const run = await runCliMem(['single-product', '--rescan', '--db', db, '--input', input,
          '--profile', profile, '--report-dir', report]);
        assert.equal(run.code, 0, run.stderr);
        const card = JSON.parse(readFileSync(join(report, 'result.json'))).candidates[0];
        assert.equal(card.effective_disposition, 'crossing_30pct_interval');
        assert.equal(card.qualification.counts_toward_target, false);
        return readFileSync(join(report, 'index.html'), 'utf8');
      };
      const before = await scan('automatic');
      assert.ok(questions.every(question => !before.includes(question)));
      store.upsertCalibrationTracking({ form_id: id, spec_version: form.spec_version, system_verdict: 'crossing_30pct_interval',
        owner_decision: 'sample_check', owner_decision_source: 'owner_confirmed', owner_decision_confirmed_at: day + 'T12:00:00Z' });
      const selected = await scan('named');
      assert.equal(questions.length, 5);
      assert.ok(questions.every(question => selected.includes(question)), 'Owner-picked rescan lost the factory checklist');
      const exported = join(dir, 'reexport');
      const run = await runCliMem(['export-report', '--db', db, '--batch', input, '--profile', profile, '--output', exported]);
      assert.equal(run.code, 0, run.stderr);
      const html = readFileSync(join(exported, 'index.html'), 'utf8');
      assert.ok(questions.every(question => html.includes(question)), 'Export lost the owner decision or factory checklist');
    } finally {
      store.close();
    }
  });
});

test('legacy single and daily inputs cannot publish caller-scored cards or verify a factory without its source images', async () => {
  await withTempDirAsync('untrusted-workflow-', async dir => {
    const seed = openSelectionStore(':memory:');
    const entry = investigation(seed, dir, id);
    seed.close();
    const quote = { ...entry.quotes_1688[0], quote_status: 'verified', actual_complete_sets: 100,
      goods_first_order_promotion: false, freight_first_order_promotion: false };
    delete quote.vision_receipt;
    delete quote.redacted_screenshot_path;
    for (const cmd of ['single-product', 'daily-batch']) {
      const path = join(dir, cmd + '.json'), db = join(dir, cmd + '.sqlite');
      const item = { form: entry.form, quote, allow_forward_price_discovery: true };
      const save = value => writeFileSync(path, JSON.stringify(cmd === 'daily-batch' ? { items: [value] } : value));
      const args = [cmd, '--db', db, '--input', path, '--as-of', day];
      for (const field of ['scored_batch', 'research_out']) {
        const batch = { schema_version: 1, profile_revision: 59, candidates: [entry.candidate] };
        save({ ...item, [field]: field === 'research_out' ? { batch } : batch });
        const run = await runCliMem(args);
        assert.equal(run.code, 2, cmd + ' accepted ' + field);
        assert.match(run.stderr, /原始回执/);
      }
      save(item);
      const run = await runCliMem(args);
      assert.equal(run.code, 0, run.stderr);
      const store = openSelectionStore(db, { readOnly: true });
      try {
        const saved = store.getQuoteById(quote.quote_id);
        assert.deepEqual([saved?.quote_status, saved?.actual_complete_sets], ['pending', 0]);
        assert.equal(store.getEvaluationsForForm(id).length, 0);
      } finally {
        store.close();
      }
      if (cmd === 'single-product') {
        save({ form_id: id });
        const rescan = await runCliMem([...args, '--rescan']);
        assert.equal(rescan.code, 2);
        assert.match(rescan.stderr, /原始回执/);
      }
    }
  });
});
