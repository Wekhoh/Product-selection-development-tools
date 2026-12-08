import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openOpenAiBudgetLedger } from '../src/openai/budget-ledger.mjs';
import {
  validateSocialBridgeOutput,
  validateSpecMatcherOutput,
  validateSourcingVerifier1688Output,
  validatePainPointAndRubricJudgeOutput,
  assertNoRawPii,
  validateRedactedDestination,
} from '../src/contracts.mjs';
import { openSelectionStore, computeEvidenceBundleHash, sha256Hex } from '../src/store.mjs';
import {
  importRecoveryLockFile,
  importRequestLedgerFile,
  replayBatchIntoStore,
} from '../src/history-import.mjs';
import { runPhase2Cli } from '../src/phase2-cli.mjs';
import { ingestTrialSpecification } from '../src/raw-ingest.mjs';
import { extractSpApiFinalistCalibration } from '../src/adapters/index.mjs';
import { buildCanonicalEvergreenScenario2027 } from '../src/evergreen-scenario.mjs';
import { makeSpApiCatalogItem, makeSpApiFeesEstimate } from './helpers/stage4-fixtures.mjs';
import { getFba2027RateTableSnapshot } from '../src/fba-calculator.mjs';
import {
  DEFAULT_R59_UI_READBACK,
  runCliMem,
  withTempDir as _withTempDir,
  withTempDirAsync as _withTempDirAsync,
} from './helpers/test-fixtures.mjs';
import { makeSingleSkuCheckout } from './helpers/checkout-fixtures.mjs';

const profile = JSON.parse(readFileSync(new URL('../docs/design/reference-profile.r59.draft.json', import.meta.url), 'utf8'));
const fixture = JSON.parse(readFileSync(new URL('../fixtures/synthetic-batch.json', import.meta.url), 'utf8'));

const withTempDir = fn => _withTempDir('phase2-test-', fn);
const withTempDirAsync = fn => _withTempDirAsync('phase2-test-', fn);

test('each component migrates its own legacy indexes in either order and stamps once', () => withTempDir(dir => {
  for (const [index, openers] of [[openSelectionStore, openOpenAiBudgetLedger], [openOpenAiBudgetLedger, openSelectionStore]].entries()) {
    const file = join(dir, 'shared-' + index + '.sqlite');
    for (const open of openers) {
      const connection = open(file);
      assert.equal(connection.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
      assert.equal(connection.db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
      connection.close();
    }
    const raw = new DatabaseSync(file);
    const version = () => raw.prepare('PRAGMA user_version').get().user_version;
    const fullVersion = version();
    const tableIndexes = ['reservoir_items', 'openai_request_ledger'].map(table => raw.prepare(
      "SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name=? AND name NOT LIKE 'sqlite_%' LIMIT 1").get(table).name);
    const present = name => Boolean(raw.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(name));
    try {
      for (const name of tableIndexes) raw.exec('DROP INDEX ' + name);
      raw.exec('PRAGMA user_version=0');
      openers[0](file).close();
      assert.ok(version() > 0 && version() !== fullVersion);
      openers[1](file).close();
      assert.equal(version(), fullVersion);
      assert.ok(tableIndexes.every(present));
      const ledger = openOpenAiBudgetLedger(raw);
      assert.equal(raw.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
      ledger.close();
    } finally { raw.close(); }
    for (const open of openers) {
      const immutable = open(pathToFileURL(file).href + '?immutable=1');
      try {
        assert.equal(immutable.readOnly, true);
        assert.equal(immutable.db.prepare('PRAGMA user_version').get().user_version, fullVersion);
        assert.throws(() => immutable.db.exec('CREATE TABLE should_fail(n)'), /readonly/i);
      } finally { immutable.close(); }
    }
    assert.ok(!existsSync(file + '-wal') && !existsSync(file + '-shm'));
  }
}));

test('read-only opening of a detached WAL sees its rows and leaves the source without SHM', () => withTempDir(dir => {
  const path = join(dir, 'active.sqlite');
  const detached = join(dir, 'detached.sqlite');
  const writer = openSelectionStore(path);
  try {
    writer.db.exec('PRAGMA wal_checkpoint(TRUNCATE); CREATE TABLE wal_only(n); INSERT INTO wal_only VALUES(7)');
    copyFileSync(path, detached);
    copyFileSync(path + '-wal', detached + '-wal');
  } finally { writer.close(); }
  for (const open of [openSelectionStore, openOpenAiBudgetLedger]) {
    const reader = open(detached, { readOnly: true });
    try {
      assert.equal(reader.db.prepare('SELECT n FROM wal_only').get().n, 7);
      assert.equal(existsSync(detached + '-shm'), false);
    } finally { reader.close(); }
  }
}));

function readCalibrationTrial(dir, originals, { inline, store, discoveryReceipts, candidateFiles, feeCategory = 'Home and Kitchen' } = {}) {
  const asin = 'B0SYNFEES1';
  const files = { 'peer.json': { items: [{ asin, price: 40 }] }, ...originals };
  for (const [name, row] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(row));
  const quote = buildCanonicalEvergreenScenario2027({ id: 'test-set', price_usd: 40, target_variant_asin: asin,
    pkg: { length_in: 9, width_in: 6, height_in: 2, unit_weight_lb: 1 }, quote_id: 'supplier', fee_category: feeCategory,
    goods_cny_per_unit: 24, fx_cny_per_usd: 7, return_ratio: 0.03 });
  const candidate = { id: 'fee-calibration-trial', form: 'Test fixture', label: 'Test fixture',
    screening: { reference_price_usd: { value: 40, target_variant_asin: asin } },
    economics: { saleable_unit: quote.saleable_unit, scenarios: [quote] } };
  return ingestTrialSpecification({ profile_revision: 59, as_of_date: '2026-12-03', raw_receipt_files: Object.keys(files),
    discovery_source_receipts: discoveryReceipts, candidates: [{ candidate, raw_receipt_files: candidateFiles, sp_api_calibration_inputs: inline }] },
  profile, { baseDir: dir, selectionStore: store, allowSyntheticWithoutReceipts: true, score: false }).batch.candidates[0];
}

test('a standalone empty restriction response needs the target ASIN in the receipt or original request', () => {
  withTempDir(dir => {
    const asin = 'B0SYNFEES1';
    const original = { restrictions: [] };
    const files = { 'restricted.json': original };
    const fee = makeSpApiFeesEstimate({ asin, priceUsd: 40, referralUsd: 3.2, fbaUsd: 4 });
    files['fees.json'] = fee;
    const scope = result => result.sp_api_calibration?.restrictions?.restriction_scope ?? null;
    assert.equal(scope(readCalibrationTrial(dir, files)), null);
    assert.equal(scope(readCalibrationTrial(dir, files, { inline: { restrictionsRaw: original } })), null);
    assert.equal(scope(readCalibrationTrial(dir, files, { inline: { asin: 'B0SYNOTHER', restrictionsRaw: original } })), null);
    assert.equal(scope(readCalibrationTrial(dir, files, { inline: { asin, restrictionsRaw: original } })), 'clear');
    const request = { provider: 'sp_api', marketplace: 'US', tool_name: 'sp_api_read_only', attempt_id: 'sp-original',
      raw_artifact_path: 'restricted.json', payload_sha256: sha256Hex(JSON.stringify(original)), observation_cutoff_date: '2026-12-03',
      params: { endpoint: 'listingsRestrictions_getListingsRestrictions', parameters: { asin } } };
    assert.equal(scope(readCalibrationTrial(dir, files, { discoveryReceipts: [request] })), 'clear');
    assert.equal(scope(readCalibrationTrial(dir, files, { discoveryReceipts: [{ ...request, payload_sha256: '0'.repeat(64) }] })), null);
    const store = openSelectionStore(':memory:');
    try {
      store.recordHistoricalAttempt({ ...request, status: 'completed' });
      assert.equal(scope(readCalibrationTrial(dir, files, { store })), 'clear');
    } finally { store.close(); }
  });
});

test('only restrictions covering new goods can complete finalist calibration', () => {
  const asin = 'B0SYNFEES1';
  const official = {
    asin, price_usd: 40,
    catalogItemRaw: makeSpApiCatalogItem({ asin, length: 9, width: 6, height: 2, weight: 1 }),
    feesEstimateRaw: makeSpApiFeesEstimate({ asin, priceUsd: 40, referralUsd: 3.2, fbaUsd: 4 }),
  };
  const decision = body => {
    const result = extractSpApiFinalistCalibration({ ...official, restrictionsRaw: body });
    return [result.finalist_calibration_complete, result.restrictions?.restriction_scope ?? null];
  };
  const ban = { conditionType: 'New', reasons: [{ reasonCode: 'NOT_ELIGIBLE', message: 'This category is prohibited.' }] };
  const used = { conditionType: 'used_good', reasons: [] };
  assert.deepEqual(decision({ asin, conditionType: 'new_new', restrictions: [] }), [true, 'clear']);
  for (const rows of [[used, ban], [ban, used]]) {
    assert.deepEqual(decision({ asin, restrictions: rows }), [true, 'hard_category_ban']);
  }
  for (const receipt of [
    { asin, conditionType: 'used_good', restrictions: [] },
    { asin, restrictions: [used] },
    { asin, conditionType: 'refurbished_refurbished', data: { restrictions: [] } },
    { request: { params: { parameters: { query: { asin, conditionType: 'used_good' } } } }, structuredContent: { data: { restrictions: [] } } },
    { request: { params: { asin, conditionType: 'club_club' } }, asin, restrictions: [] },
    { content: [{ type: 'text', text: `GET /listings/2021-08-01/restrictions?asin=${asin}&conditionType=collectible_good\n### Response Body\n\`\`\`json\n{"restrictions":[]}\n\`\`\`` }] },
  ]) assert.deepEqual(decision(receipt), [false, null]);
});

test('the recorded request condition binds even an empty or inline restrictions receipt', () => {
  withTempDir(dir => {
    const asin = 'B0SYNFEES1';
    const original = { restrictions: [] };
    const files = {
      'cat.json': makeSpApiCatalogItem({ asin, length: 9, width: 6, height: 2, weight: 1 }),
      'fees.json': makeSpApiFeesEstimate({ asin, priceUsd: 40, referralUsd: 3.2, fbaUsd: 4 }),
      'rest.json': original,
    };
    const request = conditionType => ({ provider: 'sp_api', marketplace: 'US', tool_name: 'sp_api_read_only',
      params: { endpoint: 'listingsRestrictions_getListingsRestrictions', parameters: { query: { asin, conditionType } } },
      raw_artifact_path: 'rest.json', payload_sha256: sha256Hex(JSON.stringify(original)), observation_cutoff_date: '2026-12-03' });
    const inline = { asin, restrictionsRaw: original };
    const complete = options => readCalibrationTrial(dir, files, { inline, ...options }).sp_api_calibration.finalist_calibration_complete;
    const used = request('used_good'), fresh = request('new_new');
    assert.equal(complete({ discoveryReceipts: [used] }), false);
    for (const discoveryReceipts of [[used, fresh], [fresh, used]]) assert.equal(complete({ discoveryReceipts }), true);
    const store = openSelectionStore(':memory:');
    try {
      store.recordHistoricalAttempt({ ...used, status: 'completed' });
      assert.equal(complete({ store }), false);
      store.recordHistoricalAttempt({ ...fresh, status: 'completed' });
      assert.equal(complete({ store }), true);
    } finally { store.close(); }
  });
});

test('target-bound native Catalog, Fees and Restrictions originals supersede stale inline calibration', () => {
  withTempDir(dir => {
    const asin = 'B0SYNFEES1';
    const catalog = weight => makeSpApiCatalogItem({ asin, length: 9, width: 6, height: 2, weight });
    const fees = referralUsd => makeSpApiFeesEstimate({ asin, priceUsd: 40, referralUsd, fbaUsd: 4 });
    const rest = { asin, restrictions: [{ reasons: [{ reasonCode: 'NOT_ELIGIBLE', message: 'This product is prohibited.' }] }] };
    const result = readCalibrationTrial(dir, { 'cat.json': catalog(3), 'fees.json': fees(6), 'rest.json': rest }, {
      inline: { asin, catalogItemRaw: catalog(1), feesEstimateRaw: fees(3.2), restrictionsRaw: { restrictions: [] } },
    }).sp_api_calibration;
    assert.equal(result.restrictions.restriction_scope, 'hard_category_ban');
    assert.equal(result.official_pkg.unit_weight_lb, 3);
    assert.equal(result.fee_calibration.referral_fee_usd, 6);
  });
});

test('white-label referral rules follow the scenario fee category even for the same comparable ASIN', () => {
  withTempDir(dir => {
    const asin = 'B0SYNFEES1';
    const fee = makeSpApiFeesEstimate({ asin, priceUsd: 40, referralUsd: 3.2, fbaUsd: 4 });
    const registration = feeCategory => ({ ok: true, command: 'rate-lookup', mode: 'verified_rule_registered',
      rule: { fee_category: feeCategory, comparable_asin: asin, sp_api_verified: true,
        official_source_url: 'https://sell.amazon.com/pricing', effective_from: '2027-02-01',
        referral_schedule: { type: 'flat', rate: 0.08, minimum_fee_usd: 0.30 } } });
    const files = { 'fees.json': fee, 'rule.json': registration('Consumer Electronics') };
    const rate = (feeCategory, records) => {
      const result = readCalibrationTrial(dir, records, { feeCategory });
      const scenario = result.economics.scenarios[0];
      assert.ok(scenario.cost_ledger, JSON.stringify(scenario));
      return scenario.cost_ledger.referral_terms.referral_fraction;
    };
    assert.equal(rate('Home & Kitchen', files), 0.15);
    assert.equal(rate('Consumer Electronics', files), 0.08);
    files['rule.json'] = registration('Home and Kitchen');
    files['rule.json'].rule.referral_schedule.rate = 0.16;
    assert.equal(rate('Home & Kitchen', files), 0.16);
  });
});

test('a batch shares a published white-label referral floor by fee category and retains ASIN-specific fee observations', () => {
  withTempDir(dir => {
    const files = {
      'fees.json': makeSpApiFeesEstimate({ asin: 'B0SYNFEES1', priceUsd: 40, referralUsd: 3.2, fbaUsd: 4 }),
      'published.json': { ok: true, command: 'rate-lookup', mode: 'verified_rule_registered',
        rule: { fee_category: 'Office Products', comparable_asin: 'B0SYNOTHER', sp_api_verified: true,
          official_source_url: 'https://sell.amazon.com/pricing', effective_from: '2027-02-01',
          referral_schedule: { type: 'flat', rate: 0.17, minimum_fee_usd: 0.30 } } },
    };
    const rate = (feeCategory, candidateFiles) => readCalibrationTrial(dir, files, { feeCategory, candidateFiles })
      .economics.scenarios[0].cost_ledger.referral_terms.referral_fraction;
    for (const candidateFiles of [['peer.json', ...Object.keys(files)], ['peer.json', 'fees.json']]) {
      assert.equal(rate('Office Products', candidateFiles), 0.17);
      assert.equal(rate('Consumer Electronics', candidateFiles), 0.08);
    }
    files['published.json'].rule.sp_api_verified = false;
    assert.equal(rate('Office Products', ['peer.json', 'fees.json']), 0.15);
    assert.equal(rate('Custom Unmapped Category', ['peer.json', 'fees.json']), 0.08);
  });
});

test('redteam-review on a new current spec reports missing eligibility evidence without a successful skip receipt', async () => {
  await withTempDirAsync(async dir => {
    const dbPath = join(dir, 'new-card.sqlite');
    const store = openSelectionStore(dbPath);
    const { form } = store.upsertCandidateForm({ form_id: 'fresh-glass', label: 'Glass jar',
      buyer_task: 'Store tea', saleable_set_composition: { pcs: 1 }, grade_or_material: 'Glass' });
    store.close();
    const packetPath = join(dir, 'packet.json');
    const outputPath = join(dir, 'review.json');
    writeFileSync(packetPath, JSON.stringify({
      review_id: 'fresh-review', candidate: { subject_id: form.form_id, intended_use: 'Store tea',
        saleable_spec: { pcs: 1 }, form_spec_sha256: form.spec_sha256 },
      subjects: [{ subject_id: 'peer', spec: 'Glass' }],
      criteria: { criteria_version: 'current', rules: [{ id: 'fit', description: 'Comparable sale unit' }] },
      questions: [{ id: 'q', text: 'Match?', subject_ids: ['peer'], criterion_ids: ['fit'] }], evidence: [],
    }));
    let diagnostic = '';
    let invoked = false;
    const sink = { write: text => { diagnostic += text; } };
    const code = await runPhase2Cli(['redteam-review', '--db', dbPath, '--packet', packetPath, '--output', outputPath,
      '--service-tier', 'ultrafast'], { stdout: sink, stderr: sink },
    { codexReceiptDir: join(dir, 'receipts'), codexMockExecutor: async () => { invoked = true; } });
    assert.notEqual(code, 0);
    assert.match(diagnostic, /--input/);
    assert.equal(invoked, false);
    assert.equal(existsSync(outputPath), false);
  });
});

test('Phase 2 Core 5 SQLite objects: WAL persistence, secret/date guards, and 4-way quota ledger', () => {
  withTempDir(dir => {
    const dbPath = join(dir, 'selection.sqlite');
    const store = openSelectionStore(dbPath);
    const summary = store.getSummary();
    assert.deepEqual(Object.keys(summary.counts).sort(), [
      'api_request_ledger',
      'candidate_forms',
      'evaluations',
      'lead_form_links',
      'raw_leads',
      'sourcing_quotes_1688',
    ]);
    assert.equal(summary.queues[0].queue_name, 'gate1b_1688_queue');
    assert.equal(summary.queues[0].status, 'active');

    // Secret-like account_scope and unpinned rolling dates must be rejected.
    assert.throws(() => store.reserveRequestAttempt({
      account_scope: 'sk-live-secret1234567890',
      provider: 'sif',
      tool_name: 'ops_get_listing_traffic_overview',
      observation_cutoff_date: '2026-11-19',
      params: { asin: 'B9SYNTH001' },
    }), /non-sensitive/i);

    assert.throws(() => store.reserveRequestAttempt({
      account_scope: 'default-us',
      provider: 'sellersprite',
      tool_name: 'asin_list',
      observation_cutoff_date: 'LAST_30_DAYS',
      params: { categoryId: '123:456' },
    }), /YYYY-MM-DD/);

    // Complete 2 distinct provider requests and confirm 4-way independent quota tracking.
    const r1 = store.reserveRequestAttempt({
      account_scope: 'default-us',
      provider: 'sif',
      tool_name: 'ops_get_listing_traffic_overview',
      observation_cutoff_date: '2026-11-19',
      params: { asin: 'B9SYNTH001', timePieceType: 'latelyDay', timePieceValue: '30' },
    });
    assert.equal(r1.allowed, true);
    store.markAttemptInFlight(r1.attempt_id);
    store.completeAttempt(r1.attempt_id, { sif_units: 3, payload_sha256: sha256Hex('ok-sif') });

    const r2 = store.reserveRequestAttempt({
      account_scope: 'default-us',
      provider: 'sellersprite',
      tool_name: 'keyword_batch_info',
      observation_cutoff_date: '2026-11-19',
      params: { keywords: ['router jig'] },
    });
    store.markAttemptInFlight(r2.attempt_id);
    store.completeAttempt(r2.attempt_id, { ss_mcp_units: 1, ss_web_realtime_tasks: 2, payload_sha256: sha256Hex('ok-ss') });

    // Re-requesting the exact same logical key reuses completed attempt at 0 spend.
    const r1Reuse = store.reserveRequestAttempt({
      account_scope: 'default-us',
      provider: 'sif',
      tool_name: 'mcp__sif__ops_get_listing_traffic_overview',
      observation_cutoff_date: '2026-11-19',
      params: { timePieceValue: '30', asin: 'B9SYNTH001', timePieceType: 'latelyDay' },
    });
    assert.equal(r1Reuse.allowed, false);
    assert.equal(r1Reuse.reused, true);
    assert.equal(r1Reuse.attempt_id, r1.attempt_id);

    const quota = store.getQuotaSummary();
    assert.equal(quota.sif_units, 3);
    assert.equal(quota.ss_mcp_units, 1);
    assert.equal(quota.ss_web_realtime_tasks, 2);
    assert.equal(quota.exa_calls, 0);
    store.close();

    // Reopen and verify durable WAL persistence.
    const reopened = openSelectionStore(dbPath);
    assert.equal(reopened.getQuotaSummary().completed_attempts, 2);
    reopened.close();
  });
});

test('a current SQLite store opens without disturbing a concurrent writer or unrelated schema', () => {
  withTempDir(dir => {
    const path = join(dir, 'other-writer.sqlite');
    const writer = openSelectionStore(path);
    try {
      const version = writer.db.prepare('PRAGMA user_version').get().user_version;
      assert.ok(version > 0);
      writer.db.exec(`CREATE TABLE extension_notes(note TEXT);
        BEGIN IMMEDIATE;
        INSERT INTO extension_notes VALUES ('uncommitted')`);
      const childSource = `
        import assert from 'node:assert/strict';
        import { openSelectionStore } from ${JSON.stringify(new URL('../src/store.mjs', import.meta.url).href)};
        const store = openSelectionStore(process.argv[1]);
        try {
          assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, ${version});
          assert.equal(store.getQueueState('gate1b_1688_queue').status, 'active');
          assert.equal(store.db.prepare('SELECT count(*) AS n FROM extension_notes').get().n, 0);
        } finally { store.close(); }
      `;
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', childSource, path], { encoding: 'utf8', timeout: 4000 });
      assert.equal(child.status, 0, child.error?.message ?? child.stderr);
      writer.db.exec('COMMIT');
      assert.equal(writer.db.prepare('SELECT note FROM extension_notes').get().note, 'uncommitted');
    } finally { writer.close(); }
  });
});

test('opening an unversioned legacy store repairs its index, queue state and reservation once', () => {
  withTempDir(dir => {
    const path = join(dir, 'backfill.sqlite');
    const writer = openSelectionStore(path);
    let attemptId;
    try {
      const request = writer.reserveRequestAttempt({ account_scope: 'default-us', provider: 'sellersprite',
        tool_name: 'keyword_batch_info', observation_cutoff_date: '2026-11-19', params: { keywords: ['router jig'] },
        estimated_ss_mcp_units: 0 });
      attemptId = request.attempt_id;
      writer.markAttemptInFlight(attemptId);
      writer.failAttemptUnknownOutcome(attemptId);
      assert.equal(writer.getAttempt(attemptId).unknown_reserved_ss_mcp_units, 0);
      writer.db.exec(`PRAGMA user_version=0;
        DROP INDEX idx_reservoir_claim_owner;
        INSERT INTO selection_runs(batch_id,as_of_date,target,status,report_dir,updated_at)
          VALUES ('old-complete','2026-11-19',1,'complete','report','2026-11-19T00:00:00Z');
        UPDATE queue_state SET status='CAPTCHA_PAUSED',pause_reason='synthetic old pause' WHERE queue_name='gate1b_1688_queue'`);
    } finally { writer.close(); }

    for (let reopen = 0; reopen < 2; reopen++) {
      const store = openSelectionStore(path);
      try {
        assert.equal(store.getAttempt(attemptId).unknown_reserved_ss_mcp_units, 1);
        assert.equal(store.db.prepare("SELECT dispatch_frozen FROM selection_runs WHERE batch_id='old-complete'").get().dispatch_frozen, 1);
        assert.equal(store.reservoir.getActivePause()?.pause_reason, 'synthetic old pause');
        assert.ok(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='idx_reservoir_claim_owner'").get());
      } finally { store.close(); }
    }
  });
});

test('Phase 2 Permanent Lock (SIF 101 contract) survives restarts, account aliases, wrapper renames, and pageSize/date tweaks', () => {
  withTempDir(dir => {
    const dbPath = join(dir, 'lock101.sqlite');
    const store = openSelectionStore(dbPath);
    store.recordHistoricalAttempt({
      attempt_id: '101-synth-locked',
      account_scope: 'historical-default',
      provider: 'sif',
      tool_name: 'mcp__sif__ops_get_listing_keyword_distribution',
      observation_cutoff_date: '2026-11-15',
      page_or_cursor: 'page:1',
      params: {
        asin: 'B9SYNTH101',
        country: 'US',
        dimension: 'asin',
        showType: 1,
        timePieceType: 'latelyDay',
        timePieceValue: '30',
        pageNum: 1,
        pageSize: 100,
      },
      status: 'permanently_locked',
      unknown_reserved_sif_units: 2,
      reconciliation_note: 'Permanent synthetic 101 lock',
    });
    store.close();

    // Reopen (simulated restart) and attempt bypasses across wrappers, aliases, pageSize, and date.
    const restarted = openSelectionStore(dbPath);
    // Also test exact Codex Apps registered tool name (with _mcp_) and omitted default country:"US".
    const bypassSpecs = [
      {
        account_scope: 'work-alias',
        provider: 'sif',
        tool_name: 'ops_get_listing_keyword_distribution',
        observation_cutoff_date: '2026-11-20',
        params: { asin: 'b9synth101', country: 'us', dimension: 'asin', showType: 1, timePieceType: 'latelyDay', timePieceValue: 30, pageNum: 1, pageSize: 50 },
      },
      {
        account_scope: 'codex-seat',
        provider: 'sif',
        tool_name: 'mcp__codex_apps__sif_mcp_ops_get_listing_keyword_distribution',
        observation_cutoff_date: '2026-11-25',
        params: { asin: 'B9SYNTH101', timePieceType: 'latelyDay', timePieceValue: '30' },
      },
      {
        account_scope: 'codex-seat-2',
        provider: 'sif',
        tool_name: 'mcp__sif__ops_get_listing_keyword_distribution',
        observation_cutoff_date: '2026-11-26',
        // Omitting default country:"US", dimension, showType, pageNum still hits the exact same 101 lock!
        params: { asin: 'B9SYNTH101', timePieceType: 'latelyDay', timePieceValue: '30' },
      },
    ];
    for (const spec of bypassSpecs) {
      const res = restarted.reserveRequestAttempt(spec);
      assert.equal(res.allowed, false);
      assert.equal(res.reason, 'permanently_locked');
      assert.equal(res.blocking_attempt_id, '101-synth-locked');
    }

    // Cannot unlock a permanently_locked attempt via routine reconciliation.
    assert.throws(() => restarted.reconcileUnknownAttempt('101-synth-locked', {
      resolved_status: 'failed',
      note: 'Attempt to unlock permanent lock',
    }), /permanently_locked/);

    // Genuinely distinct requests (different ASIN, different tool, or different showType) remain allowed.
    const distinctAsin = restarted.reserveRequestAttempt({
      account_scope: 'work-alias',
      provider: 'sif',
      tool_name: 'ops_get_listing_keyword_distribution',
      observation_cutoff_date: '2026-11-20',
      params: { asin: 'B9SYNTH202', country: 'US', dimension: 'asin', showType: 1, timePieceType: 'latelyDay', timePieceValue: '30', pageNum: 1 },
    });
    assert.equal(distinctAsin.allowed, true);

    const distinctTool = restarted.reserveRequestAttempt({
      account_scope: 'work-alias',
      provider: 'sif',
      tool_name: 'ops_get_listing_traffic_overview',
      observation_cutoff_date: '2026-11-20',
      params: { asin: 'B9SYNTH101', country: 'US', timePieceType: 'latelyDay', timePieceValue: '30' },
    });
    assert.equal(distinctTool.allowed, true);
    assert.equal(restarted.getQuotaSummary().unknown_reserved_sif_units, 2);
    restarted.close();
  });
});

test('Phase 2 Crash Recovery: mid-flight crash blocks duplicate paid send across restart until reconciled', () => {
  withTempDir(dir => {
    const dbPath = join(dir, 'crash.sqlite');
    const store1 = openSelectionStore(dbPath);
    const spec = {
      account_scope: 'default-us',
      provider: 'sif',
      tool_name: 'ops_get_listing_traffic_overview',
      observation_cutoff_date: '2026-11-19',
      params: { asin: 'B9CRASH001', country: 'US', timePieceType: 'latelyDay', timePieceValue: '30' },
    };
    const res1 = store1.reserveRequestAttempt(spec);
    assert.equal(res1.allowed, true);
    store1.markAttemptInFlight(res1.attempt_id);
    // Simulate sudden crash BEFORE completeAttempt() is called!
    store1.close();

    // Restart with authoritative controller recovery: marks dangling in_flight as unknown_needs_reconciliation.
    const store2 = openSelectionStore(dbPath, { reconcileOnOpen: true });
    assert.deepEqual(store2.startup_reconciled_attempts, [res1.attempt_id]);
    const attempt = store2.getAttempt(res1.attempt_id);
    assert.equal(attempt.status, 'unknown_needs_reconciliation');
    assert.equal(attempt.repeat_submission_allowed, 0);

    // Blind retry (even on a later date or different wrapper) MUST be blocked!
    const retryBlocked = store2.reserveRequestAttempt({
      ...spec,
      tool_name: 'mcp__sif__ops_get_listing_traffic_overview',
      observation_cutoff_date: '2026-11-20',
    });
    assert.equal(retryBlocked.allowed, false);
    assert.equal(retryBlocked.reason, 'in_flight_or_unknown_reconciliation_required');
    assert.equal(retryBlocked.blocking_attempt_id, res1.attempt_id);

    // After explicit reconciliation confirming the provider never billed or executed it, a fresh send is allowed.
    store2.reconcileUnknownAttempt(res1.attempt_id, {
      resolved_status: 'failed',
      note: 'Verified with provider quota history that request never reached backend.',
    });
    const retryAllowed = store2.reserveRequestAttempt({ ...spec, observation_cutoff_date: '2026-11-20' });
    assert.equal(retryAllowed.allowed, true);
    store2.close();
  });
});

test('Phase 2 Contracts & PII Redaction: rejects raw PII, promo quotes, carton/MOQ errors, and unverified parent reviews', () => {
  // Raw PII detection
  assert.throws(() => assertNoRawPii({ note: '联系手机 13812345678 发货' }), /cn_mobile_number/);
  assert.throws(() => assertNoRawPii({ receiver: '收货人：王小明' }), /receiver_contact_label/);
  assert.throws(() => assertNoRawPii({ addr: '深圳市南山区科技园路88号3栋502室' }), /detailed_street_address/);
  assert.throws(() => assertNoRawPii({ path: 'C:\\Users\\alice\\Desktop\\quote.png' }), /windows_user_path/);
  assert.throws(() => validateRedactedDestination('广东省深圳市南山区科技园路88号'), /detailed_street_address/);
  assert.equal(validateRedactedDestination('广东深圳'), '广东深圳');

  // Contract 1: SocialBridgeExtractor
  const socialValid = validateSocialBridgeOutput({
    schema_version: 1,
    contract: 'SocialBridgeExtractor',
    status: 'extracted',
    platform: 'reddit',
    source_url: 'https://www.reddit.com/r/woodworking/comments/synth123/example/',
    observed_at: '2026-11-19',
    event_dedup_key: 'reddit:synth123',
    verbatim_excerpt: 'Wish there was a cleaner magnetic miter stop gauge.',
    buyer_task: 'Repeatable miter saw stop positioning for woodworking',
    candidate_phrases: ['magnetic miter stop gauge'],
  });
  assert.equal(socialValid.valid, true);
  assert.equal(validateSocialBridgeOutput({
    schema_version: 1,
    contract: 'SocialBridgeExtractor',
    status: 'unknown',
    platform: 'reddit',
    source_ref: 'reddit:synth-unknown',
    observed_at: '2026-11-19',
    event_dedup_key: 'reddit:synth-unknown',
    candidate_phrases: [],
  }).status, 'unknown');

  // Contract 2: SpecMatcher consistency
  assert.throws(() => validateSpecMatcherOutput({
    schema_version: 1,
    contract: 'SpecMatcher',
    verdict: 'mismatch',
    comparable_for_q31: true,
    scope: 'q31_newcomer_pool',
    buyer_task: 'Static indexing block',
    reason: 'Different tool altogether',
    evidence_refs: ['ev-1'],
  }), /mismatch/);
  assert.equal(validateSpecMatcherOutput({
    schema_version: 1,
    contract: 'SpecMatcher',
    verdict: 'unknown',
    comparable_for_q31: 'unknown',
    scope: 'q31_newcomer_pool',
    buyer_task: 'Static indexing block',
    reason: 'Missing product dimensions',
    evidence_refs: [],
  }).verdict, 'unknown');

  // Contract 3: SourcingVerifier1688 carton/MOQ (24/carton MOQ 125 -> 144, not 125!) & promo rejection
  const validSkuLines = [{
    offer_id: 'offer-synth-1',
    sku_id: 'sku-a',
    qty_per_saleable_set: 1,
    pack_multiple: 24,
    moq_qty: 125,
    ordered_qty: 144,
    unit_price_cny: 35.5,
    regular_goods_promo_false: true,
  }];
  assert.throws(() => validateSourcingVerifier1688Output({
    schema_version: 1,
    contract: 'SourcingVerifier1688',
    status: 'verified',
    observed_at: '2026-11-19',
    redacted_destination: '广东深圳',
    raw_readback_ref: 'readback:synth-carton-check',
    ui_readback: DEFAULT_R59_UI_READBACK,
    goods_first_order_promotion: false,
    freight_first_order_promotion: false,
    sku_lines: [{ ...validSkuLines[0], ordered_qty: 125 }],
    actual_sets: 125,
    actual_complete_sets: 125,
    goods_cny_total: 125 * 35.5,
    domestic_freight_cny_total: 80,
  }), /144/);

  // Rejects first-order promo on verified quote
  assert.throws(() => validateSourcingVerifier1688Output({
    schema_version: 1,
    contract: 'SourcingVerifier1688',
    status: 'verified',
    observed_at: '2026-11-19',
    redacted_destination: '广东深圳',
    raw_readback_ref: 'readback:synth-promo-check',
    ui_readback: DEFAULT_R59_UI_READBACK,
    goods_first_order_promotion: false,
    freight_first_order_promotion: true,
    sku_lines: validSkuLines,
    actual_sets: 144,
    actual_complete_sets: 144,
    goods_cny_total: 144 * 35.5,
    domestic_freight_cny_total: 0,
  }), /freight_first_order_promotion: false/);

  const okQuote = validateSourcingVerifier1688Output({
    schema_version: 1,
    contract: 'SourcingVerifier1688',
    status: 'verified',
    observed_at: '2026-11-19',
    expires_at: '2026-11-30',
    redacted_destination: '广东深圳',
    redacted_webp_sha256: sha256Hex('redacted-webp-bytes'),
    sensitive_freebie_flags: { oil_or_glue: 'none', battery_type: 'none', strong_magnet: 'none' },
    lead_time_days: 7,
    goods_first_order_promotion: false,
    freight_first_order_promotion: false,
    sku_lines: validSkuLines,
    actual_sets: 144,
    actual_complete_sets: 144,
    goods_cny_total: 144 * 35.5,
    domestic_freight_cny_total: 96,
  });
  assert.equal(okQuote.valid, true);
  assert.equal(okQuote.order_plan.allocated_sets, 144);
  assert.equal(okQuote.order_plan.actual_complete_sets, 144);

  // Contract 4: PainPointAndRubricJudge parent-review anti-attribution guard
  assert.throws(() => validatePainPointAndRubricJudgeOutput({
    schema_version: 1,
    contract: 'PainPointAndRubricJudge',
    status: 'supported',
    item_id: 'feasible_light_differentiation',
    proposed_score: 0.5,
    evidence_refs: ['rev-batch-1'],
    counter_evidence: [],
    review_citations: [{ review_id: 'R123', sku_verified: 'unknown', excerpt: 'Handle slipped on another size.' }],
  }), /sku_verified: true/);

  const okJudge = validatePainPointAndRubricJudgeOutput({
    schema_version: 1,
    contract: 'PainPointAndRubricJudge',
    status: 'supported',
    item_id: 'feasible_light_differentiation',
    proposed_score: 0.5,
    evidence_refs: ['rev-batch-1'],
    counter_evidence: ['Most 5-star reviews praise stock grip'],
    review_citations: [{ review_id: 'R123', sku_verified: true, variant_sku: 'SIZE-L', excerpt: 'Thumb screw loosens quickly.' }],
  });
  assert.equal(okJudge.valid, true);
});

test('Phase 2 Lead Deduplication, Variant Coexistence, and Immutable Versioned Evaluations', () => {
  const store = openSelectionStore(':memory:');
  store.upsertCandidateForm({
    form_id: 'synth-collet-high-precision',
    product_family_key: 'synth-collet-box',
    label: 'High-precision variant',
    buyer_task: 'Hold CNC cutters at 0.0003" TIR',
    saleable_set_composition: { pieces: 18, grade: 'high' },
    grade_or_material: '0.0003-in TIR',
    lifecycle_status: 'gate1b_rejected',
  });
  store.upsertCandidateForm({
    form_id: 'synth-collet-standard-grade',
    product_family_key: 'synth-collet-box',
    label: 'Standard-precision variant',
    buyer_task: 'Hold workshop router/mill cutters at standard precision',
    saleable_set_composition: { pieces: 18, grade: 'standard' },
    grade_or_material: 'standard-grade',
    lifecycle_status: 'discovered',
  });

  // Two tools report the same discovery event -> second auto-downgrades to corroboration.
  store.upsertRawLead({
    lead_id: 'lead-reddit-1',
    event_dedup_key: 'event:woodshop-stop-42',
    source_channel: 'reddit',
    entry_group: 'social',
    source_ref: 'https://www.reddit.com/r/machinists/comments/42/',
    phrase_or_title: 'precision collet box',
    observed_at: '2026-11-19',
    disposition: 'product',
  });
  store.upsertRawLead({
    lead_id: 'lead-sellersprite-echo',
    event_dedup_key: 'event:woodshop-stop-42',
    source_channel: 'sellersprite',
    entry_group: 'in_site',
    source_ref: 'sellersprite:asin_list:echo',
    phrase_or_title: 'precision collet box',
    observed_at: '2026-11-19',
    disposition: 'product',
  });

  const l1 = store.linkLeadToForm({ lead_id: 'lead-reddit-1', form_id: 'synth-collet-standard-grade', link_role: 'primary_discovery' });
  const l2 = store.linkLeadToForm({ lead_id: 'lead-sellersprite-echo', form_id: 'synth-collet-standard-grade', link_role: 'primary_discovery' });
  assert.equal(l1.link.link_role, 'primary_discovery');
  assert.equal(l2.link.link_role, 'corroboration');

  // Immutable evaluations: same key with different result hash throws; updated fee table inserts a new version!
  const form = store.getCandidateForm('synth-collet-standard-grade');
  const h1 = computeEvidenceBundleHash({
    form_spec_sha256: form.spec_sha256,
    candidate_input: { id: form.form_id, price: 49.99 },
    profile_snapshot: { revision: 58 },
    fee_table_snapshot: { version: '2027-v1' },
  });
  const ev1 = store.recordEvaluation({
    form_id: form.form_id,
    period_id: 'off_peak',
    profile_revision: 59,
    evidence_bundle_sha256: h1,
    qualification: { counts_toward_target: false, mode: 'none' },
    queue_bucket: 'pending',
    covered_weight: 50,
    supported_range: [30, 30],
    total_range: [30, 80],
    result_sha256: sha256Hex('result-v1'),
    html_sha256: sha256Hex('html-v1'),
  });
  assert.equal(ev1.inserted, true);

  // Identical replay is idempotent.
  const ev1Dup = store.recordEvaluation({
    form_id: form.form_id,
    period_id: 'off_peak',
    profile_revision: 59,
    evidence_bundle_sha256: h1,
    qualification: { counts_toward_target: false, mode: 'none' },
    queue_bucket: 'pending',
    covered_weight: 50,
    supported_range: [30, 30],
    total_range: [30, 80],
    result_sha256: sha256Hex('result-v1'),
    html_sha256: sha256Hex('html-v1'),
  });
  assert.equal(ev1Dup.inserted, false);
  assert.equal(ev1Dup.identical, true);

  // Different result hash on identical bundle throws immutability error!
  assert.throws(() => store.recordEvaluation({
    form_id: form.form_id,
    period_id: 'off_peak',
    profile_revision: 59,
    evidence_bundle_sha256: h1,
    qualification: { counts_toward_target: true, mode: 'seasonal_eligible' },
    queue_bucket: 'comparable',
    covered_weight: 100,
    supported_range: [70, 70],
    total_range: [70, 70],
    result_sha256: sha256Hex('mutated-result'),
    html_sha256: sha256Hex('html-v1'),
  }), /immutability violation/i);

  // Fee table update produces a new evidence_bundle_sha256 and preserves both evaluations side by side!
  const h2 = computeEvidenceBundleHash({
    form_spec_sha256: form.spec_sha256,
    candidate_input: { id: form.form_id, price: 49.99 },
    profile_snapshot: { revision: 58 },
    fee_table_snapshot: { version: '2027-v2' },
  });
  assert.notEqual(h1, h2);
  store.recordEvaluation({
    form_id: form.form_id,
    period_id: 'off_peak',
    profile_revision: 59,
    evidence_bundle_sha256: h2,
    qualification: { counts_toward_target: false, mode: 'none' },
    queue_bucket: 'pending',
    covered_weight: 50,
    supported_range: [31, 31],
    total_range: [31, 81],
    result_sha256: sha256Hex('result-v2'),
    html_sha256: sha256Hex('html-v2'),
  });
  assert.equal(store.getEvaluationsForForm(form.form_id).length, 2);
  store.close();
});


test('Phase 2 CLI real entry point: init, replay synthetic r58 batch, status, trace, and resume-1688', async () => {
  await withTempDirAsync(async dir => {
    const dbPath = join(dir, 'cli.sqlite');
    const initOut = await runCliMem(['init', '--db', dbPath]);
    assert.equal(initOut.code, 0, initOut.stderr);
    assert.equal(JSON.parse(initOut.stdout).ok, true);

    const replayOut = await runCliMem([
      'replay',
      '--db', dbPath,
      '--batch', 'fixtures/synthetic-batch.json',
      '--profile', 'docs/design/reference-profile.r59.draft.json',
    ]);
    assert.equal(replayOut.code, 0, replayOut.stderr);
    const replayJson = JSON.parse(replayOut.stdout);
    assert.equal(replayJson.evaluations_recorded, 3);

    const statusOut = await runCliMem(['status', '--db', dbPath]);
    assert.equal(statusOut.code, 0, statusOut.stderr);
    assert.equal(JSON.parse(statusOut.stdout).summary.counts.evaluations, 3);

    const traceOut = await runCliMem(['trace', '--db', dbPath, '--form', fixture.candidates[0].id]);
    assert.equal(traceOut.code, 0, traceOut.stderr);
    assert.equal(JSON.parse(traceOut.stdout).lineage.evaluations.length, 1);

    const resumeOut = await runCliMem([
      'resume-1688',
      '--db', dbPath,
      '--login-verified',
      '--city', '广东深圳',
      '--quantity', '100',
      '--sku', 'sku-cli-1',
      '--validity', '2027-12-31',
      '--as-of', '2026-11-19',
    ]);
    assert.equal(resumeOut.code, 0, resumeOut.stderr);
    assert.equal(JSON.parse(resumeOut.stdout).queue_state.status, 'active');
  });
});

function verifyRecoveryAfterRestart(dir, recoveryPath, ledgerPath, minimumEntries) {
  const raw = JSON.parse(readFileSync(recoveryPath, 'utf8'));
  const dbPath = join(dir, 'recovery.sqlite');
  const store = openSelectionStore(dbPath);
  try {
    const lock = importRecoveryLockFile(store, recoveryPath);
    assert.equal(lock.status, 'permanently_locked');
    assert.equal(lock.unknown_reserved_sif_units, 2);
    assert.ok(importRequestLedgerFile(store, ledgerPath).total_entries >= minimumEntries);
    assert.equal(importRequestLedgerFile(store, ledgerPath).inserted, 0);
  } finally {
    store.close();
  }
  const reopened = openSelectionStore(dbPath);
  try {
    const blocked = reopened.reserveRequestAttempt({
      account_scope: 'alt-account-alias', provider: 'sif',
      tool_name: 'mcp__codex_apps__sif_mcp_ops_get_listing_keyword_distribution',
      observation_cutoff_date: '2026-11-19',
      params: { ...raw.original_request.args, country: undefined, pageSize: 20 },
    });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'permanently_locked');
    assert.equal(blocked.blocking_attempt_id, raw.original_request.id);
  } finally {
    reopened.close();
  }
}

test('a synthetic recovery file survives ledger re-import, restart, wrapper and account changes', () => {
  withTempDir(dir => {
    const original = { id: 'synthetic-recovery', tool: 'mcp__sif__ops_get_listing_keyword_distribution',
      started_at: '2026-11-15T08:00:00Z',
      args: { asin: 'B9SYNTEST1', country: 'US', timePieceType: 'latelyDay', timePieceValue: '30', pageNum: 1 } };
    const recoveryPath = join(dir, 'recovery.json');
    const ledgerPath = join(dir, 'ledger.json');
    writeFileSync(recoveryPath, JSON.stringify({ original_request: original, provider: 'sif',
      repeat_submission_allowed: false, execution_outcome: 'unknown', billing_outcome: 'unknown',
      distinct_batch_reconciliation_20261116: { extra_unknown_reservation_points: 2 } }));
    writeFileSync(ledgerPath, JSON.stringify({ requests: [{ ...original, status: 'unknown' }] }));
    verifyRecoveryAfterRestart(dir, recoveryPath, ledgerPath, 1);
  });
});

const privateRecovery = new URL('../.local/trials/20261115-next-cards/request-recovery.json', import.meta.url);
const privateLedger = new URL('../.local/trials/20261116-next-cards/request-ledger.json', import.meta.url);
test('the private historical recovery and request ledger survive restart', {
  skip: existsSync(privateRecovery) && existsSync(privateLedger) ? false : 'Private historical recovery or ledger unavailable',
}, () => withTempDir(dir => verifyRecoveryAfterRestart(dir, privateRecovery, privateLedger, 100)));



test('Round-1 Codex Regressions #2, #3, #5, #6: default pagination dedup, cached payload return, error status, crash reserve preservation, read-only status, and forced fresh_observation', async () => {
  await withTempDirAsync(async dir => {
    const dbPath = join(dir, 'r1-ledger.sqlite');
    const store = openSelectionStore(dbPath);
    let calls = 0;

    // #2a: Omitting default pageNum:1 vs supplying pageNum:1 must bill ONCE and return cached payload (40) + artifact path!
    const specNoPage = {
      account_scope: 'default-us',
      provider: 'sif',
      tool_name: 'ops_get_listing_keyword_distribution',
      observation_cutoff_date: '2026-11-19',
      params: { asin: 'B9DEDUP001', timePieceType: 'latelyDay', timePieceValue: '30', showType: 1 },
    };
    const first = await store.executeGuardedRequest(specNoPage, async () => {
      calls++;
      return { payload: { total: 40 }, sif_units: 2, raw_artifact_path: '.local/tmp/ok.json' };
    });
    assert.equal(first.completed, true);
    assert.equal(first.payload.total, 40);

    const second = await store.executeGuardedRequest({
      ...specNoPage,
      params: { ...specNoPage.params, country: 'US', dimension: 'asin', pageNum: 1 },
    }, async () => {
      calls++;
      return { payload: { total: 999 }, sif_units: 2 };
    });
    assert.equal(calls, 1);
    assert.equal(second.reused, true);
    assert.equal(second.payload.total, 40);
    assert.equal(second.raw_artifact_path, '.local/tmp/ok.json');
    assert.equal(store.getQuotaSummary().sif_units, 2);

    // #2b: Executor returning { isError: true } must NOT be recorded as completed!
    const errOut = await store.executeGuardedRequest({
      account_scope: 'default-us',
      provider: 'sellersprite',
      tool_name: 'keyword_trend',
      observation_cutoff_date: '2026-11-19',
      params: { keyword: 'synth test err' },
    }, async () => ({ isError: true, error: 'Rate limit reached for 13812345678' }));
    assert.equal(errOut.completed, false);
    assert.equal(errOut.status, 'unknown_needs_reconciliation');
    const errAttempt = store.getAttempt(errOut.attempt_id);
    assert.equal(errAttempt.status, 'unknown_needs_reconciliation');
    // #15: Phone number in error message must be scrubbed from reconciliation_note!
    assert.equal(errAttempt.reconciliation_note.includes('13812345678'), false);

    // #6: historical_replay mode must NEVER invoke live executor when uncached!
    let liveInvoked = false;
    await assert.rejects(() => store.executeGuardedRequest({
      account_scope: 'default-us',
      provider: 'sif',
      mode: 'historical_replay',
      tool_name: 'ops_get_listing_traffic_overview',
      observation_cutoff_date: '2026-11-19',
      params: { asin: 'B9REPLAY01' },
    }, async () => {
      liveInvoked = true;
      return { payload: { x: 1 } };
    }), /historical_replay/);
    assert.equal(liveInvoked, false);

    // #3: Pre-reserved estimated_sif_units (5) survives crash recovery, AND read-only CLI status does NOT disturb an active in_flight request!
    const inflightRes = store.reserveRequestAttempt({
      account_scope: 'default-us',
      provider: 'sif',
      tool_name: 'ops_get_listing_traffic_overview',
      observation_cutoff_date: '2026-11-19',
      estimated_sif_units: 5,
      params: { asin: 'B9INFLIGHT1', timePieceType: 'latelyDay', timePieceValue: '30' },
    });
    store.markAttemptInFlight(inflightRes.attempt_id);

    // Read-only CLI status & trace MUST NOT flip in_flight to unknown_needs_reconciliation!
    let statusStdout = '';
    const statusCode = await runPhase2Cli(['status', '--db', dbPath], {
      stdout: { write: s => { statusStdout += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(statusCode, 0);
    assert.equal(JSON.parse(statusStdout).summary.quota.active_attempts, 1);
    assert.equal(store.getAttempt(inflightRes.attempt_id).status, 'in_flight');
    store.close();

    // Now simulate actual controller crash recovery on reopen -> unknown_reserved_sif_units MUST be 5!
    const recovered = openSelectionStore(dbPath, { reconcileOnOpen: true });
    assert.deepEqual(recovered.startup_reconciled_attempts, [inflightRes.attempt_id]);
    assert.equal(recovered.getAttempt(inflightRes.attempt_id).unknown_reserved_sif_units, 5);
    assert.equal(recovered.getQuotaSummary().unknown_reserved_sif_units, 5);
    recovered.close();
  });
});

test('component-complete checkout, exact cent parity, queue resume and discovery URL deduplication', async () => {
  const store = openSelectionStore(':memory:');

  // #9: Component completeness, exact cent parity (199.99 vs 200.00), and pending quote nullable freight
  store.upsertCandidateForm({
    form_id: 'f-two-comp',
    product_family_key: 'fam-two',
    label: 'Two-component set',
    buyer_task: 'Task',
    saleable_set_composition: {
      components: [
        { component_id: 'comp-A', qty_per_saleable_set: 1 },
        { component_id: 'comp-B', qty_per_saleable_set: 1 },
      ],
    },
  });
  assert.throws(() => store.recordSourcingQuote1688(makeSingleSkuCheckout({
    form_id: 'f-two-comp',
    observed_at: '2026-11-19',
    raw_readback_ref: 'readback:synth-two-comp',
    sku: { offer_id: 'oA', sku_id: 'comp-A', component_id: 'comp-A', pack_multiple: 10, unit_price_cny: 2 },
    actual_sets: 100, actual_complete_sets: 100,
    domestic_freight_cny_total: 10,
  })), /missing required saleable-set component "comp-B"/);

  // Rejects 199.99 when exact 100 * 2.00 = 200.00
  assert.throws(() => validateSourcingVerifier1688Output(makeSingleSkuCheckout({
    schema_version: 1,
    contract: 'SourcingVerifier1688',
    status: 'verified',
    observed_at: '2026-11-19',
    raw_readback_ref: 'readback:synth-parity',
    sku: { offer_id: 'oA', sku_id: 'sA', pack_multiple: 10, unit_price_cny: 2 },
    actual_sets: 100, actual_complete_sets: 100,
    goods_cny_total: 199.99,
    domestic_freight_cny_total: 10,
  })), /disagrees/);

  // Pending quote with domestic_freight_cny_total: null succeeds cleanly!
  const pendingQ = store.recordSourcingQuote1688({
    form_id: 'f-two-comp',
    quote_status: 'pending',
    observed_at: '2026-11-19',
    redacted_destination: '广东深圳',
    goods_first_order_promotion: false,
    freight_first_order_promotion: false,
    sku_lines: [{ offer_id: 'oA', sku_id: 'comp-A', qty_per_saleable_set: 1, pack_multiple: 10, moq_qty: 100, ordered_qty: 100, unit_price_cny: 2, regular_goods_promo_false: true }],
    goods_cny_total: 200,
    domestic_freight_cny_total: null,
  });
  assert.equal(pendingQ.quote.quote_status, 'pending');
  assert.equal(pendingQ.quote.domestic_freight_cny_total, null);

  // A paused queue only resumes for its original form with an unexpired quote.
  store.pauseQueue('gate1b_1688_queue', 'captcha', { paused_form_id: 'f-two-comp', paused_sku_hint: 's2' });
  assert.throws(() => store.resumeQueue('gate1b_1688_queue', {
    login_verified: true,
    form_id: 'f-two-comp',
    destination_city: '广东深圳',
    quantity: 100,
    sku_id: 's2',
    quote_validity: '2001-01-01',
  }, { as_of_date: '2026-11-19' }), /expired/);
  assert.throws(() => store.resumeQueue('gate1b_1688_queue', {
    login_verified: true,
    form_id: 'wrong-form',
    destination_city: '广东深圳',
    quantity: 100,
    sku_id: 's2',
    quote_validity: '2027-01-01',
  }, { as_of_date: '2026-11-19' }), /paused_form_id/);
  store.resumeQueue('gate1b_1688_queue', {
    login_verified: true,
    form_id: 'f-two-comp',
    destination_city: '广东深圳',
    quantity: 100,
    sku_id: 's2',
    quote_validity: '2027-01-01',
  }, { as_of_date: '2026-11-19' });

  // #12: Same source_ref URL with rewritten titles deduplicates to 1 primary_discovery + 1 corroboration!
  store.upsertRawLead({
    lead_id: 'url-lead-1',
    source_channel: 'reddit',
    source_ref: 'https://www.reddit.com/r/tools/comments/abc999/?utm_source=share',
    phrase_or_title: 'first tool title',
    observed_at: '2026-11-19',
    disposition: 'product',
  });
  store.upsertRawLead({
    lead_id: 'url-lead-2',
    source_channel: 'exa',
    source_ref: 'https://www.reddit.com/r/tools/comments/abc999/#top',
    phrase_or_title: 'completely rewritten title',
    observed_at: '2026-11-19',
    disposition: 'product',
  });
  const lk1 = store.linkLeadToForm({ lead_id: 'url-lead-1', form_id: 'f-two-comp', link_role: 'primary_discovery' });
  const lk2 = store.linkLeadToForm({ lead_id: 'url-lead-2', form_id: 'f-two-comp', link_role: 'primary_discovery' });
  assert.equal(lk1.link.link_role, 'primary_discovery');
  assert.equal(lk2.link.link_role, 'corroboration');

  store.close();
});

test('Round-1 Codex Regressions #13, #14, #15: live FBA table hash, single-vs-batch replay parity, non-destructive replay, and expanded PII/token guards', () => {
  // #15: Expanded PII & credential guards
  assert.throws(() => assertNoRawPii({ mobile: 13812345678 }), /mobile/);
  assert.throws(() => assertNoRawPii({ note: 13812345678 }), /cn_mobile_number/);
  assert.throws(() => assertNoRawPii({ note: '深圳座机 0755 88888888' }), /cn_landline_number/);
  assert.throws(() => assertNoRawPii({ receiver_name: '张伟' }), /receiver_name/);
  assert.throws(() => assertNoRawPii({ addr: '南山区科技园路八十八号' }), /detailed_street_address/);

  const store = openSelectionStore(':memory:');
  assert.throws(() => store.reserveRequestAttempt({
    account_scope: 'ghp_1234567890abcdef1234567890abcdef',
    provider: 'sif',
    tool_name: 'ping',
    observation_cutoff_date: '2026-11-19',
  }), /non-sensitive/i);

  store.upsertCandidateForm({
    form_id: 'f-pii-quote-id',
    product_family_key: 'fam-pii',
    label: 'PII test',
    buyer_task: 'Task',
    saleable_set_composition: { qty: 1 },
  });
  assert.throws(() => store.recordSourcingQuote1688(makeSingleSkuCheckout({
    quote_id: 'C:\\Users\\alice\\quote.json',
    form_id: 'f-pii-quote-id',
    observed_at: '2026-11-19',
    raw_readback_ref: 'readback:synth-pii',
    sku: { offer_id: 'o1', sku_id: 's1', pack_multiple: 10, unit_price_cny: 10 },
    actual_sets: 100, actual_complete_sets: 100,
    domestic_freight_cny_total: 50,
  })), /windows_user_path/);

  // #13a: Live FBA rate table snapshot changes hash immediately when any rate cell changes!
  const snap1 = structuredClone(getFba2027RateTableSnapshot());
  const snap2 = structuredClone(getFba2027RateTableSnapshot());
  snap2.small_standard_2027_oz[0]['10_to_50'] = 3.85;
  const hash1 = computeEvidenceBundleHash({ form_spec_sha256: 'abc', candidate_input: { id: 'x' }, profile_snapshot: { revision: 58 }, fee_table_snapshot: snap1 });
  const hash2 = computeEvidenceBundleHash({ form_spec_sha256: 'abc', candidate_input: { id: 'x' }, profile_snapshot: { revision: 58 }, fee_table_snapshot: snap2 });
  assert.notEqual(hash1, hash2);

  // #13b & #14: Replaying candidate #2 alone then the full 3-card fixture succeeds without immutability error,
  // AND preserves pre-existing live candidate_forms grade/lifecycle untouched!
  const secondCandId = fixture.candidates[1].id;
  store.upsertCandidateForm({
    form_id: secondCandId,
    product_family_key: secondCandId,
    label: 'Live spec preserved',
    buyer_task: 'Live buyer task',
    saleable_set_composition: { qty: 1 },
    grade_or_material: 'hardened-steel',
    target_child_asin: 'B9LIVE0001',
    lifecycle_status: 'gate1a_rejected',
  });
  const singleBatch = { ...structuredClone(fixture), candidates: [structuredClone(fixture.candidates[1])] };
  replayBatchIntoStore(store, { batch: singleBatch, profile });
  replayBatchIntoStore(store, { batch: structuredClone(fixture), profile });
  assert.equal(store.getEvaluationsForForm(secondCandId).length, 1);
  const preserved = store.getCandidateForm(secondCandId);
  assert.equal(preserved.grade_or_material, 'hardened-steel');
  assert.equal(preserved.target_child_asin, 'B9LIVE0001');
  assert.equal(preserved.lifecycle_status, 'gate1a_rejected');
  store.close();
});

test('Round-2 Codex Regressions #1, #2, #3: receipt charge extraction, CLI format rejection, SIF defaults, no_retry on completed, order-invariant recovery ID, non-interfering open, unknown-billing reserve, null outcome, and incremental count', async () => {
  await withTempDirAsync(async dir => {
    // R2-1: Unrecognized ledger format (e.g. passing a recovery lock file to --ledger) MUST fail cleanly!
    const fakeRecPath = join(dir, 'fake-recovery.json');
    const fakeRawDir = join(dir, 'raw');
    const fakeLedgerPath = join(dir, 'fake-ledger.json');
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(fakeRawDir, { recursive: true });
    writeFileSync(fakeRecPath, JSON.stringify({
      original_request: {
        id: '101-synth-rec',
        tool: 'mcp__sif__ops_get_listing_keyword_distribution',
        started_at: '2026-11-15T10:00:00Z',
        args: { asin: 'B9REC101', country: 'US', timePieceType: 'latelyDay', timePieceValue: '30', pageNum: 1 },
      },
      provider: 'sif',
      repeat_submission_allowed: false,
      execution_outcome: 'unknown',
      billing_outcome: 'unknown',
      distinct_batch_reconciliation_20261116: { extra_unknown_reservation_points: 2 },
    }), 'utf8');
    // Raw receipts: 1 SIF (costThisCall: 3 inside MCP text JSON), 1 SS MCP (chargedUnits: 4), 1 raw isError:true
    writeFileSync(join(fakeRawDir, 'r-sif.json'), JSON.stringify({
      content: [{ type: 'text', text: JSON.stringify({ _quota: { costThisCall: 3 }, data: { ok: true } }) }],
    }), 'utf8');
    writeFileSync(join(fakeRawDir, 'r-ss.json'), JSON.stringify({
      content: [{ type: 'text', text: JSON.stringify({ billing: { chargedUnits: 4 }, items: [] }) }],
    }), 'utf8');
    writeFileSync(join(fakeRawDir, 'r-err.json'), JSON.stringify({
      isError: true,
      content: [{ type: 'text', text: 'Upstream validation failed' }],
    }), 'utf8');
    writeFileSync(fakeLedgerPath, JSON.stringify({
      requests: [
        { id: 'r-sif', tool: 'mcp__sif__ops_get_listing_traffic_overview', status: 'response_saved', started_at: '2026-11-15T11:00:00Z', args: { asin: 'B9CH01', timePieceType: 'latelyDay', timePieceValue: '30' }, no_retry: true },
        { id: 'r-ss', tool: 'mcp__sellersprite__asin_list', status: 'returned_saved', started_at: '2026-11-15T11:01:00Z', args: { marketplace: 'US', categoryId: '999' } },
        { id: 'r-web', provider: 'sellersprite', tool: 'sellersprite_web_realtime', status: 'response_saved', started_at: '2026-11-15T11:02:00Z', billing: { unit: 'website new-task opportunity', quantity: 1 }, args: { keyword: 'synth' } },
        { id: 'r-err', tool: 'mcp__sellersprite__keyword_trend', status: 'response_received', started_at: '2026-11-15T11:03:00Z', args: { keyword: 'bad' } },
        { id: '101-synth-rec', tool: 'mcp__sif__ops_get_listing_keyword_distribution', status: 'unknown', started_at: '2026-11-15T10:00:00Z', args: { asin: 'B9REC101', country: 'US', timePieceType: 'latelyDay', timePieceValue: '30', pageNum: 1 } },
      ],
    }), 'utf8');

    const dbPath = join(dir, 'r2-1.sqlite');
    let cliStderr = '';
    const badCliCode = await runPhase2Cli(['import-history', '--db', dbPath, '--ledger', fakeRecPath], {
      stdout: { write: () => {} },
      stderr: { write: s => { cliStderr += s; } },
    });
    assert.equal(badCliCode, 2);
    assert.match(cliStderr, /Unrecognized request ledger format/i);

    // R2-1 & R2-2: Import ledger FIRST then recovery SECOND vs recovery FIRST then ledger SECOND must yield identical physical attempt_id, source_ledger_ref, and charges!
    const sFwd = openSelectionStore(':memory:');
    importRecoveryLockFile(sFwd, fakeRecPath, { repoRoot: dir });
    importRequestLedgerFile(sFwd, fakeLedgerPath, { repoRoot: dir });

    const sRev = openSelectionStore(':memory:');
    importRequestLedgerFile(sRev, fakeLedgerPath, { repoRoot: dir });
    importRecoveryLockFile(sRev, fakeRecPath, { repoRoot: dir });

    assert.equal(sFwd.getQuotaSummary().total_attempts, 5);
    assert.equal(sRev.getQuotaSummary().total_attempts, 5);
    assert.equal(sFwd.getQuotaSummary().sif_units, 3);
    assert.equal(sFwd.getQuotaSummary().ss_mcp_units, 4);
    assert.equal(sFwd.getQuotaSummary().ss_web_realtime_tasks, 1);
    assert.equal(sFwd.getQuotaSummary().unknown_reserved_sif_units, 2);
    assert.equal(sRev.getQuotaSummary().sif_units, 3);
    assert.equal(sRev.getQuotaSummary().ss_mcp_units, 4);
    assert.equal(sRev.getQuotaSummary().ss_web_realtime_tasks, 1);
    assert.equal(sRev.getQuotaSummary().unknown_reserved_sif_units, 2);

    // Both import orders MUST expose the permanent lock under its canonical recovery ID & source_ledger_ref!
    const fwdLock = sFwd.getAttempt('101-synth-rec');
    const revLock = sRev.getAttempt('101-synth-rec');
    assert.ok(fwdLock && revLock);
    assert.equal(fwdLock.status, 'permanently_locked');
    assert.equal(revLock.status, 'permanently_locked');
    assert.equal(fwdLock.source_ledger_ref, revLock.source_ledger_ref);

    // Raw isError:true receipt marked unknown_needs_reconciliation (NOT completed!)
    const errRows = sFwd.db.prepare("SELECT status FROM api_request_ledger WHERE attempt_id LIKE '%:r-err'").all();
    assert.equal(errRows.length, 1);
    assert.equal(errRows[0].status, 'unknown_needs_reconciliation');

    // R2-2: Completed historical row with no_retry:true MUST block fresh_observation reservation on same date!
    const blockedNoRetry = sFwd.reserveRequestAttempt({
      account_scope: 'historical-default',
      provider: 'sif',
      tool_name: 'mcp__sif__ops_get_listing_traffic_overview',
      observation_cutoff_date: '2026-11-15',
      params: { asin: 'B9CH01', timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: true },
    });
    assert.equal(blockedNoRetry.allowed, false);
    assert.equal(blockedNoRetry.reason, 'no_retry_locked_historical_attempt');

    // R2-2: Explicit SIF default pageSize:100 (keyword_distribution) and isListingSearch:true (traffic_overview) must NOT double-bill!
    let kdCalls = 0;
    const kd1 = await sFwd.executeGuardedRequest({
      account_scope: 'default-us',
      provider: 'sif',
      tool_name: 'ops_get_listing_keyword_distribution',
      observation_cutoff_date: '2026-11-19',
      params: { asin: 'B9DEF10000', timePieceType: 'latelyDay', timePieceValue: '30' },
    }, async () => { kdCalls++; return { payload: { total: 40 }, sif_units: 2 }; });
    const kd2 = await sFwd.executeGuardedRequest({
      account_scope: 'default-us',
      provider: 'sif',
      tool_name: 'ops_get_listing_keyword_distribution',
      observation_cutoff_date: '2026-11-19',
      params: { asin: 'B9DEF10000', timePieceType: 'latelyDay', timePieceValue: '30', pageNum: 1, pageSize: 100, country: 'US', dimension: 'asin', showType: 1 },
    }, async () => { kdCalls++; return { payload: { total: 99 }, sif_units: 2 }; });
    assert.equal(kdCalls, 1);
    assert.equal(kd1.payload.total, 40);
    assert.equal(kd2.reused, true);
    assert.equal(kd2.payload.total, 40);

    let ovCalls = 0;
    await sFwd.executeGuardedRequest({
      account_scope: 'default-us',
      provider: 'sif',
      tool_name: 'ops_get_listing_traffic_overview',
      observation_cutoff_date: '2026-11-19',
      enforce_provider_guards: false, // explicitly testing legacy server-default 7-day key dedup
      params: { asin: 'B9OV01' },
    }, async () => { ovCalls++; return { payload: { ratio: 0.6 }, sif_units: 3 }; });
    const ov2 = await sFwd.executeGuardedRequest({
      account_scope: 'default-us',
      provider: 'sif',
      tool_name: 'ops_get_listing_traffic_overview',
      observation_cutoff_date: '2026-11-19',
      enforce_provider_guards: false, // explicitly testing legacy server-default 7-day key dedup
      params: { asin: 'B9OV01', country: 'US', timePieceType: 'latelyDay', timePieceValue: '7', isListingSearch: true },
    }, async () => { ovCalls++; return { payload: { ratio: 0.9 }, sif_units: 3 }; });
    assert.equal(ovCalls, 1);
    assert.equal(ov2.reused, true);
    sFwd.close();
    sRev.close();

    // R2-3: Secondary default writable open MUST NOT hijack active in_flight 5-pt request;
    // unknown_not_exposed completion preserves 5-pt reserve; null outcome becomes unknown_needs_reconciliation;
    // reserveRequestAttempt rejects historical_replay; pre-dispatch failed is excluded from incremental count!
    const liveDb = join(dir, 'r2-3.sqlite');
    const c1 = openSelectionStore(liveDb);
    const rActive = c1.reserveRequestAttempt({
      account_scope: 'default-us',
      provider: 'sif',
      tool_name: 'ops_get_listing_traffic_overview',
      observation_cutoff_date: '2026-11-19',
      estimated_sif_units: 5,
      form_id: 'f-inc',
      stage: 'gate2_3',
      params: { asin: 'B9ACTIVE5' },
    });
    c1.markAttemptInFlight(rActive.attempt_id);

    // Secondary default writable connection does NOT trigger crash reconciliation!
    const c2 = openSelectionStore(liveDb);
    assert.deepEqual(c2.startup_reconciled_attempts, []);
    c2.close();

    // Delayed 5-pt receipt succeeds cleanly!
    const okHash = sha256Hex('delayed-receipt');
    c1.completeAttempt(rActive.attempt_id, { sif_units: 5, payload_sha256: okHash });
    assert.equal(c1.getAttempt(rActive.attempt_id).sif_units, 5);
    assert.equal(c1.getAttempt(rActive.attempt_id).payload_sha256, okHash);

    // Unknown-billing completion preserves estimated 5-pt reserve!
    const rUnkBill = c1.reserveRequestAttempt({
      account_scope: 'default-us',
      provider: 'sif',
      tool_name: 'ops_get_listing_traffic_overview',
      observation_cutoff_date: '2026-11-19',
      estimated_sif_units: 5,
      params: { asin: 'B9UNKBILL5' },
    });
    c1.markAttemptInFlight(rUnkBill.attempt_id);
    c1.completeAttempt(rUnkBill.attempt_id, { billing_status: 'unknown_not_exposed', payload: { ok: true } });
    assert.equal(c1.getAttempt(rUnkBill.attempt_id).unknown_reserved_sif_units, 5);

    // Null executor outcome becomes unknown_needs_reconciliation (NEVER completed/0)!
    const nullRes = await c1.executeGuardedRequest({
      account_scope: 'default-us',
      provider: 'sif',
      tool_name: 'ops_get_listing_traffic_overview',
      observation_cutoff_date: '2026-11-19',
      estimated_sif_units: 3,
      params: { asin: 'B9NULLOUT1', country: 'US', timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: true },
    }, async () => null);
    assert.equal(nullRes.completed, false);
    assert.equal(nullRes.status, 'unknown_needs_reconciliation');
    assert.equal(c1.getAttempt(nullRes.attempt_id).unknown_reserved_sif_units, 3);

    // Low-level reserveRequestAttempt rejects mode:'historical_replay'!
    assert.throws(() => c1.reserveRequestAttempt({
      account_scope: 'default-us',
      provider: 'sif',
      mode: 'historical_replay',
      tool_name: 'ops_get_listing_traffic_overview',
      observation_cutoff_date: '2026-11-19',
      params: { asin: 'B9HISTNO' },
    }), /historical_replay/);

    // Pre-dispatch local failure MUST NOT be counted as an incremental request!
    const rPreFail = c1.reserveRequestAttempt({
      account_scope: 'default-us',
      provider: 'sif',
      tool_name: 'ops_get_listing_traffic_overview',
      observation_cutoff_date: '2026-11-19',
      form_id: 'f-prefail-only',
      stage: 'gate2_3',
      params: { asin: 'B9PREFAIL' },
    });
    c1.failAttemptBeforeDispatch(rPreFail.attempt_id, 'Local validation failed before dispatch');
    assert.equal(c1.countIncrementalRequestsForForm('f-prefail-only', ['gate2_3']), 0);
    c1.close();
  });
});

test('Shenzhen checkout, remainder quantities, exclusive sourcing lease, crash recovery and CAPTCHA resume', async () => {
  await withTempDirAsync(async dir => {
    const dbPath = join(dir, 'r2-gates.sqlite');
    const store = openSelectionStore(dbPath);

    // R2-6: Array-form saleable_set_composition, Shanghai rejected, missing readback rejected, and allow_remainder 120/100 plan preserved verbatim!
    store.upsertCandidateForm({
      form_id: 'f-arr-comp',
      product_family_key: 'fam-arr',
      label: 'Array component form',
      buyer_task: 'Task',
      saleable_set_composition: [
        { component_id: 'part-A', qty_per_saleable_set: 1 },
        { component_id: 'part-B', qty_per_saleable_set: 1 },
      ],
    });
    assert.throws(() => store.recordSourcingQuote1688(makeSingleSkuCheckout({
      form_id: 'f-arr-comp',
      observed_at: '2026-11-19',
      raw_readback_ref: 'readback:arr-missing',
      sku: { offer_id: 'oA', sku_id: 'part-A', component_id: 'part-A', pack_multiple: 10, unit_price_cny: 10 },
      actual_sets: 100, actual_complete_sets: 100,
      domestic_freight_cny_total: 20,
    })), /missing required saleable-set component "part-B"/);

    // Non-Shenzhen destination (上海) rejected on verified quote!
    assert.throws(() => store.recordSourcingQuote1688({
      form_id: 'f-arr-comp',
      observed_at: '2026-11-19',
      redacted_destination: '上海',
      raw_readback_ref: 'readback:shanghai',
      ui_readback: DEFAULT_R59_UI_READBACK,
      goods_first_order_promotion: false,
      freight_first_order_promotion: false,
      sku_lines: [
        { offer_id: 'oA', sku_id: 'part-A', component_id: 'part-A', qty_per_saleable_set: 1, pack_multiple: 60, moq_qty: 60, ordered_qty: 120, unit_price_cny: 1, regular_goods_promo_false: true },
        { offer_id: 'oB', sku_id: 'part-B', component_id: 'part-B', qty_per_saleable_set: 1, pack_multiple: 50, moq_qty: 50, ordered_qty: 100, unit_price_cny: 1, regular_goods_promo_false: true },
      ],
      allow_remainder: true,
      actual_sets: 100,
      actual_complete_sets: 100,
      goods_cny_total: 220,
      domestic_freight_cny_total: 0,
    }), /Shenzhen/i);

    // Missing readback/screenshot proof rejected on verified quote!
    assert.throws(() => store.recordSourcingQuote1688({
      form_id: 'f-arr-comp',
      observed_at: '2026-11-19',
      redacted_destination: '广东深圳',
      goods_first_order_promotion: false,
      freight_first_order_promotion: false,
      sku_lines: [
        { offer_id: 'oA', sku_id: 'part-A', component_id: 'part-A', qty_per_saleable_set: 1, pack_multiple: 60, moq_qty: 60, ordered_qty: 120, unit_price_cny: 1, regular_goods_promo_false: true },
        { offer_id: 'oB', sku_id: 'part-B', component_id: 'part-B', qty_per_saleable_set: 1, pack_multiple: 50, moq_qty: 50, ordered_qty: 100, unit_price_cny: 1, regular_goods_promo_false: true },
      ],
      allow_remainder: true,
      actual_sets: 100,
      actual_complete_sets: 100,
      goods_cny_total: 220,
      domestic_freight_cny_total: 0,
    }), /readback or redacted screenshot reference/i);

    // Valid allow_remainder 120/100 quote persists order_plan_json and preserves 120/100 (NOT 200/200) on cached reuse!
    const remRec = store.recordSourcingQuote1688({
      form_id: 'f-arr-comp',
      observed_at: '2026-11-19',
      redacted_destination: '广东深圳',
      raw_readback_ref: 'readback:rem-120-100',
      ui_readback: DEFAULT_R59_UI_READBACK,
      goods_first_order_promotion: false,
      freight_first_order_promotion: false,
      sku_lines: [
        { offer_id: 'oA', sku_id: 'part-A', component_id: 'part-A', qty_per_saleable_set: 1, pack_multiple: 60, moq_qty: 60, ordered_qty: 120, unit_price_cny: 1, regular_goods_promo_false: true },
        { offer_id: 'oB', sku_id: 'part-B', component_id: 'part-B', qty_per_saleable_set: 1, pack_multiple: 50, moq_qty: 50, ordered_qty: 100, unit_price_cny: 1, regular_goods_promo_false: true },
      ],
      allow_remainder: true,
      actual_sets: 100,
      actual_complete_sets: 100,
      goods_cny_total: 220,
      domestic_freight_cny_total: 20,
    });
    const storedPlan = JSON.parse(store.getQuoteById(remRec.quote.quote_id).order_plan_json);
    assert.deepEqual(storedPlan.sku_lines.map(line => line.ordered_qty), [120, 100]);

    // R2-7a: Same lease_owner cannot double-acquire serial 1688 lease (max concurrent = 1)!
    const lA = store.acquireQueueLease('gate1b_1688_queue', 'shared-controller');
    const lB = store.acquireQueueLease('gate1b_1688_queue', 'shared-controller');
    assert.equal(lA.acquired, true);
    assert.equal(lB.acquired, false);
    assert.equal(lB.reason, 'busy_serial_lease_held');

    // R2-7b: Crashed controller leaves stale lease -> authoritative reopen ({ reconcileOnOpen: true }) clears it so new controller proceeds!
    store.close();
    const crashedReopen = openSelectionStore(dbPath, { reconcileOnOpen: true });
    assert.equal(crashedReopen.getQueueState('gate1b_1688_queue').active_lease_owner, null);
    const lAfterCrash = crashedReopen.acquireQueueLease('gate1b_1688_queue', 'new-controller');
    assert.equal(lAfterCrash.acquired, true);
    crashedReopen.releaseQueueLease('gate1b_1688_queue', lAfterCrash.lease_token);

    // R2-7c: CAPTCHA resume rejects non-Shenzhen city, < paused_min_qty, and unrelated SKU when form has declared components!
    crashedReopen.pauseQueue('gate1b_1688_queue', '1688 slider', {
      paused_form_id: 'f-arr-comp',
      paused_min_qty: 144,
    });
    assert.throws(() => crashedReopen.resumeQueue('gate1b_1688_queue', {
      login_verified: true,
      form_id: 'f-arr-comp',
      destination_city: '上海',
      quantity: 144,
      sku_id: 'part-A',
      quote_validity: '2027-01-01',
    }, { as_of_date: '2026-11-19' }), /Shenzhen/i);
    assert.throws(() => crashedReopen.resumeQueue('gate1b_1688_queue', {
      login_verified: true,
      form_id: 'f-arr-comp',
      destination_city: '广东深圳',
      quantity: 100,
      sku_id: 'part-A',
      quote_validity: '2027-01-01',
    }, { as_of_date: '2026-11-19' }), /144/);
    assert.throws(() => crashedReopen.resumeQueue('gate1b_1688_queue', {
      login_verified: true,
      form_id: 'f-arr-comp',
      destination_city: '广东深圳',
      quantity: 144,
      sku_id: 'unrelated-sku',
      quote_validity: '2027-01-01',
    }, { as_of_date: '2026-11-19' }), /known SKUs\/components/i);
    const okResume = crashedReopen.resumeQueue('gate1b_1688_queue', {
      login_verified: true,
      form_id: 'f-arr-comp',
      destination_city: '广东深圳',
      quantity: 144,
      sku_id: 'part-A',
      quote_validity: '2027-01-01',
    }, { as_of_date: '2026-11-19' });
    assert.equal(okResume.status, 'active');
    crashedReopen.close();
  });
});

test('Round-2 Codex Regressions #8, #9, #10: primary_discovery admissibility & cross-key URL dedup, live storage rate hash, batch receipt & attempt backfill, preserved lead disposition, and full PII/token redaction across all write paths', async () => {
  const store = openSelectionStore(':memory:');

  // R2-8a: Two tools citing same original URL with DIFFERENT custom event_dedup_keys still deduplicate to 1 primary_discovery!
  store.upsertCandidateForm({
    form_id: 'f-url-dedup',
    product_family_key: 'fam-url',
    label: 'URL dedup item',
    buyer_task: 'Task',
    saleable_set_composition: { qty: 1 },
  });
  store.upsertRawLead({
    lead_id: 'ld-tool-1',
    event_dedup_key: 'toolA:custom-key-1',
    source_channel: 'reddit',
    source_ref: 'https://www.reddit.com/r/tools/comments/samepost/?utm_medium=web',
    phrase_or_title: 'Tool post',
    observed_at: '2026-11-19',
    disposition: 'product',
  });
  store.upsertRawLead({
    lead_id: 'ld-tool-2',
    event_dedup_key: 'toolB:custom-key-2',
    source_channel: 'exa',
    source_ref: 'https://www.reddit.com/r/tools/comments/samepost/#comments',
    phrase_or_title: 'Same tool post via exa',
    observed_at: '2026-11-19',
    disposition: 'product',
  });
  const dl1 = store.linkLeadToForm({ lead_id: 'ld-tool-1', form_id: 'f-url-dedup', link_role: 'primary_discovery' });
  const dl2 = store.linkLeadToForm({ lead_id: 'ld-tool-2', form_id: 'f-url-dedup', link_role: 'primary_discovery' });
  assert.equal(dl1.link.link_role, 'primary_discovery');
  assert.equal(dl2.link.link_role, 'corroboration');

  // R2-9a: Storage rate in getFba2027RateTableSnapshot is deep-frozen and computeEvidenceBundleHash tracks fee_table_snapshot changes!
  const liveSnap = getFba2027RateTableSnapshot();
  const origOffPeak = liveSnap.storage_usd_per_cuft_month.off_peak;
  assert.equal(origOffPeak, 0.78);
  assert.throws(() => { liveSnap.storage_usd_per_cuft_month.off_peak = 0.88; }, TypeError);
  const hashBefore = computeEvidenceBundleHash({ form_spec_sha256: 'abc', candidate_input: { id: 'x' }, profile_snapshot: { revision: 59 }, fee_table_snapshot: liveSnap });
  const modifiedSnap = { ...liveSnap, storage_usd_per_cuft_month: { ...liveSnap.storage_usd_per_cuft_month, off_peak: 0.88 } };
  const hashAfter = computeEvidenceBundleHash({ form_spec_sha256: 'abc', candidate_input: { id: 'x' }, profile_snapshot: { revision: 59 }, fee_table_snapshot: modifiedSnap });
  assert.notEqual(hashBefore, hashAfter);

  // R2-9b & R2-9c: Replaying 3-card batch then 1-card batch records BOTH batch receipts AND merges new source_attempt_ids!
  const cand0Id = fixture.candidates[0].id;
  const fullOut = replayBatchIntoStore(store, { batch: structuredClone(fixture), profile, source_attempt_ids: ['att-initial'] });
  const oneOut = replayBatchIntoStore(store, {
    batch: { ...structuredClone(fixture), candidates: [structuredClone(fixture.candidates[0])] },
    profile,
    source_attempt_ids: ['att-backfilled'],
  });
  const evAfter = store.getEvaluationsForForm(cand0Id)[0];
  const parsedReceipt = JSON.parse(evAfter.receipt_json);
  const parsedAttempts = JSON.parse(evAfter.source_attempt_ids_json);
  assert.ok(parsedReceipt.batch_receipts.some(r => r.batch_result_sha256 === fullOut.result_sha256 && r.batch_html_sha256 === fullOut.html_sha256));
  assert.ok(parsedReceipt.batch_receipts.some(r => r.batch_result_sha256 === oneOut.result_sha256 && r.batch_html_sha256 === oneOut.html_sha256));
  assert.deepEqual(parsedAttempts, ['att-backfilled', 'att-initial']);

  // R2-9d: Replaying a batch with discovery preserves a later reviewed disposition ('delivery_only') on an existing raw_lead!
  const synthDiscovery = JSON.parse(readFileSync(new URL('../fixtures/synthetic-discovery.json', import.meta.url), 'utf8'));
  replayBatchIntoStore(store, { batch: structuredClone(fixture), profile, discovery: synthDiscovery });
  const discLead = store.db.prepare("SELECT lead_id, source_channel, source_ref, phrase_or_title, disposition FROM raw_leads WHERE normalized_key = 'synthetic rack'").get();
  assert.equal(discLead.disposition, 'product');
  // Reviewer updates lead to delivery_only
  store.upsertRawLead({
    lead_id: discLead.lead_id,
    source_channel: discLead.source_channel,
    source_ref: discLead.source_ref,
    phrase_or_title: discLead.phrase_or_title,
    observed_at: '2026-11-19',
    disposition: 'delivery_only',
  });
  // Old batch replay MUST preserve delivery_only!
  replayBatchIntoStore(store, { batch: structuredClone(fixture), profile, discovery: synthDiscovery });
  assert.equal(store.db.prepare('SELECT disposition FROM raw_leads WHERE lead_id = ?').get(discLead.lead_id).disposition, 'delivery_only');

  // (b) Request exception credential scrubbed from reconciliation_note
  await assert.rejects(() => store.executeGuardedRequest({
    account_scope: 'default-us',
    provider: 'sif',
    tool_name: 'ops_get_listing_traffic_overview',
    observation_cutoff_date: '2026-11-19',
    params: { asin: 'B9TOKERR01', country: 'US', timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: true },
  }, async () => { throw new Error('401 Unauthorized ghp_1234567890abcdef123456 Bearer secret_abc_999'); }));
  const tokAttempt = store.db.prepare("SELECT reconciliation_note FROM api_request_ledger WHERE normalized_params_json LIKE '%B9TOKERR01%'").get();
  assert.equal(tokAttempt.reconciliation_note.includes('ghp_1234567890'), false);
  assert.equal(tokAttempt.reconciliation_note.includes('secret_abc_999'), false);

  // (c) Successful response payload containing PII or token is withheld from response_payload_json while preserving spent quota!
  const piiResp = await store.executeGuardedRequest({
    account_scope: 'default-us',
    provider: 'sif',
    tool_name: 'ops_get_listing_traffic_overview',
    observation_cutoff_date: '2026-11-19',
    params: { asin: 'B9PIIRESP1', country: 'US', timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: true },
  }, async () => ({
    payload: { receiver_name: '张三', phone: '13800138000', ok: true },
    sif_units: 3,
  }));
  assert.equal(piiResp.completed, true);
  const piiRow = store.getAttempt(piiResp.attempt_id);
  assert.equal(piiRow.sif_units, 3);
  assert.equal(piiRow.response_payload_json, null);
  assert.match(piiRow.reconciliation_note, /withheld/i);

  // R3 final surgical checks:
  // (1) { payload: null } is treated as unknown_needs_reconciliation (preserving reserve), NOT completed/0!
  const nullPayloadRes = await store.executeGuardedRequest({
    account_scope: 'default-us',
    provider: 'sif',
    tool_name: 'ops_get_listing_traffic_overview',
    observation_cutoff_date: '2026-11-19',
    estimated_sif_units: 5,
    params: { asin: 'B9NULLPAY1', country: 'US', timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: true },
  }, async () => ({ payload: null }));
  assert.equal(nullPayloadRes.completed, false);
  assert.equal(store.getAttempt(nullPayloadRes.attempt_id).unknown_reserved_sif_units, 5);

  // (2) Completed attempt with billing_status:'unknown_not_exposed' can be settled via reconcileUnknownAttempt!
  const unkBillComp = store.reserveRequestAttempt({
    account_scope: 'default-us',
    provider: 'sif',
    tool_name: 'ops_get_listing_traffic_overview',
    observation_cutoff_date: '2026-11-19',
    estimated_sif_units: 5,
    params: { asin: 'B9SETTLE05', country: 'US', timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: true },
  });
  store.markAttemptInFlight(unkBillComp.attempt_id);
  store.completeAttempt(unkBillComp.attempt_id, { billing_status: 'unknown_not_exposed', payload: { ok: true } });
  const settled = store.reconcileUnknownAttempt(unkBillComp.attempt_id, {
    resolved_status: 'completed',
    sif_units: 3,
    note: 'Confirmed 3 pts via SIF quota log.',
  });
  assert.equal(settled.sif_units, 3);
  assert.equal(settled.unknown_reserved_sif_units, 0);
  assert.equal(settled.billing_status, 'known');

  // (3) Auto-extracts SIF _quota.costThisCall and blocks MCP content[].text stringified JSON PII/tokens!
  const mcpTextPii = await store.executeGuardedRequest({
    account_scope: 'default-us',
    provider: 'sif',
    tool_name: 'ops_get_listing_traffic_overview',
    observation_cutoff_date: '2026-11-19',
    params: { asin: 'B9MCPPII01', country: 'US', timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: true },
  }, async () => ({
    payload: {
      content: [{ type: 'text', text: JSON.stringify({ _quota: { costThisCall: 6 }, receiver_name: '李四', token: 'ghp_1234567890abcdef' }) }],
    },
  }));
  const mcpRow = store.getAttempt(mcpTextPii.attempt_id);
  assert.equal(mcpRow.sif_units, 6);
  assert.equal(mcpRow.response_payload_json, null);

  // (4) Lead metadata PII/token rejected, paused_sku_hint PII scrubbed.
  assert.throws(() => store.upsertRawLead({
    lead_id: 'ld-meta-secret',
    source_channel: 'reddit',
    source_ref: 'https://www.reddit.com/r/tools/comments/metasec/',
    phrase_or_title: 'meta secret test',
    observed_at: '2026-11-19',
    metadata: { api_key: 'sk-secret123456789' },
  }), /credential or token/i);

  store.pauseQueue('gate1b_1688_queue', 'slider', { paused_sku_hint: 'contact 13800138000' });
  assert.equal(store.getQueueState('gate1b_1688_queue').paused_sku_hint.includes('13800138000'), false);

  store.close();
});

test('store migration and daily selection preserve decided exclusions, priority order and the pending pool', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  await withTempDirAsync(async dir => {
    const dbPath = join(dir, 'step2.sqlite');

    // 1. Simulate legacy candidate_forms schema lacking presentation tracking columns, then verify additive _migrateSchema()
    const seedStore = openSelectionStore(dbPath);
    seedStore.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      PRAGMA user_version=0;
      CREATE TABLE candidate_forms_old AS SELECT
        form_id, product_family_key, spec_version, spec_sha256, label, buyer_task,
        saleable_set_composition_json, grade_or_material, target_child_asin, leaf_node_path,
        lifecycle_status, sourcing_disposition, gate1a_result_json, gate1b_result_json,
        negotiation_shortlist_json, packaging_redesign_shortlist_json, landed_domestic_cap_cny,
        cooldown_until, cooldown_reason, promotion_track, created_at, updated_at
      FROM candidate_forms;
      DROP TABLE candidate_forms;
      CREATE TABLE candidate_forms (
        form_id TEXT PRIMARY KEY,
        product_family_key TEXT NOT NULL,
        spec_version INTEGER NOT NULL DEFAULT 1 CHECK(spec_version >= 1),
        spec_sha256 TEXT NOT NULL,
        label TEXT NOT NULL,
        buyer_task TEXT NOT NULL,
        saleable_set_composition_json TEXT NOT NULL,
        grade_or_material TEXT,
        target_child_asin TEXT,
        leaf_node_path TEXT,
        lifecycle_status TEXT NOT NULL DEFAULT 'discovered',
        sourcing_disposition TEXT,
        gate1a_result_json TEXT,
        gate1b_result_json TEXT,
        negotiation_shortlist_json TEXT,
        packaging_redesign_shortlist_json TEXT,
        landed_domestic_cap_cny REAL,
        cooldown_until TEXT,
        cooldown_reason TEXT,
        promotion_track TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      DROP TABLE candidate_forms_old;
    `);
    raw.close();

    const store = openSelectionStore(dbPath);
    try {
      const formCols = store._tableColumns('candidate_forms');
      assert.equal(formCols.has('last_presented_at'), true);
      assert.equal(formCols.has('presentation_count'), true);

      // 3. Seed exclusion buckets + 3 priority tiers for selectNextStoreBatch
      const addForm = (id, status, opts = {}) => {
        store.upsertCandidateForm({
          form_id: id,
          product_family_key: id,
          label: `Form ${id}`,
          buyer_task: 'Task',
          saleable_set_composition: [{ component_id: 'item', qty_per_saleable_set: 1 }],
          lifecycle_status: status,
          ...(opts.promotion_track ? { promotion_track: opts.promotion_track } : {}),
          ...(opts.cooldown_until ? { cooldown_until: opts.cooldown_until, cooldown_reason: 'cooling' } : {}),
        });
        if (opts.gate1a_result || opts.gate1b_result || opts.sourcing_disposition) {
          store.updateFormLifecycle(id, status, {
            ...(opts.gate1a_result ? { gate1a_result: opts.gate1a_result } : {}),
            ...(opts.gate1b_result ? { gate1b_result: opts.gate1b_result } : {}),
            ...(opts.sourcing_disposition ? { sourcing_disposition: opts.sourcing_disposition } : {}),
          });
        }
      };

      for (const [formId, decision, source] of [
        ['owner-kept', 'keep', 'owner_confirmed'],
        ['legacy-sample', 'sample_check', 'legacy_unknown'],
      ]) {
        addForm(formId, 'evaluated');
        store.upsertCalibrationTracking({ form_id: formId, spec_version: 1,
          system_verdict: 'pending_evidence', owner_decision: decision, owner_decision_source: source });
      }

      // Exclusions
      addForm('squirrel-basic', 'discovered');
      addForm('form-hist-custom', 'discovered');
      store.upsertRawLead({
        lead_id: 'ld-hist-1',
        source_channel: 'historical_trial_r57',
        source_ref: 'https://example.com/hist1',
        phrase_or_title: 'hist trial',
        observed_at: '2026-11-19',
      });
      store.linkLeadToForm({ lead_id: 'ld-hist-1', form_id: 'form-hist-custom', link_role: 'primary_discovery' });
      addForm('form-excl-g1a', 'gate1a_rejected');
      addForm('form-excl-g1b-json', 'gate1a_needs_verification', { gate1b_result: { status: 'gate1b_rejected' } });
      addForm('form-excl-cooldown', 'discovered', { cooldown_until: '2099-12-31' });
      addForm('form-excl-private-eval', 'gate1b_pending');
      store.recordEvaluation({
        form_id: 'form-excl-private-eval',
        period_id: 'annual',
        profile_revision: 59,
        evidence_bundle_sha256: 'a'.repeat(64),
        qualification: { counts_toward_target: false, mode: 'private_mold_reserved' },
        queue_bucket: 'pending',
        covered_weight: 80,
        supported_range: [70, 75],
        result_sha256: 'b'.repeat(64),
        receipt: { spec_version: 1 },
      });
      addForm('form-excl-r57-only', 'evaluated');
      store.recordEvaluation({
        form_id: 'form-excl-r57-only',
        period_id: 'annual',
        profile_revision: 57,
        evidence_bundle_sha256: 'c'.repeat(64),
        qualification: { counts_toward_target: true, mode: 'complete' },
        queue_bucket: 'comparable',
        covered_weight: 100,
        supported_range: [80, 82],
        result_sha256: 'd'.repeat(64),
        receipt: { spec_version: 1 },
      });

      // Eligible Tier 1 & Tier 2 & Tier 3
      addForm('form-elig-t1-g1b', 'gate1a_needs_verification', { gate1b_result: { status: 'gate1b_passed' } });
      addForm('form-elig-t1-disc', 'discovered', { promotion_track: 'track_a_resonance' });
      addForm('form-elig-t2-uneval', 'gate1a_needs_verification');
      addForm('form-elig-t3-pending-rev', 'evaluated');
      store.recordEvaluation({
        form_id: 'form-elig-t3-pending-rev',
        period_id: 'annual',
        profile_revision: 59,
        evidence_bundle_sha256: 'e'.repeat(64),
        qualification: { counts_toward_target: false, mode: 'none' },
        queue_bucket: 'pending',
        covered_weight: 60,
        supported_range: [50, 55],
        result_sha256: 'f'.repeat(64),
        receipt: { spec_version: 1 },
      });
      store.upsertCalibrationTracking({
        form_id: 'form-elig-t3-pending-rev',
        spec_version: 1,
        system_verdict: 'pending_evidence',
        owner_decision: 'pending_owner_review',
      });

      const pull1 = store.selectNextStoreBatch({ limit: 10, asOfDate: '2026-11-27' });
      assert.deepEqual(
        pull1.selected.map(x => x.form_id),
        [
          'form-elig-t1-g1b',
          'form-elig-t1-disc',
          'form-elig-t2-uneval',
          'form-elig-t3-pending-rev',
        ],
      );
      assert.equal(pull1.excluded_counts.historical_trial_drill, 2);
      assert.equal(pull1.excluded_counts.terminal_lifecycle_or_private_mold, 1);
      assert.equal(pull1.excluded_counts.cooldown_active, 1);
      assert.equal(pull1.excluded_counts.gate1b_rejected_json, 1);
      assert.equal(pull1.excluded_counts.evaluation_reserved_or_excluded, 1);
      assert.equal(pull1.excluded_counts.legacy_pre_r59_archived, 1);
      assert.equal(pull1.excluded_counts.calibration_decided_or_excluded, 2);

      // Pending-pool isolation ("待拍板池")
      store.markFormsPresented(['form-elig-t1-g1b', 'form-elig-t1-disc'], '2026-11-27T10:00:00Z');
      const pull2 = store.selectNextStoreBatch({ limit: 10, asOfDate: '2026-11-27' });
      assert.deepEqual(pull2.selected.map(x => x.form_id), ['form-elig-t2-uneval', 'form-elig-t3-pending-rev']);
      assert.equal(pull2.pending_pool_skipped_count, 2);
      assert.deepEqual(pull2.pending_pool_form_ids, ['form-elig-t1-g1b', 'form-elig-t1-disc']);

      const pullPending = store.selectNextStoreBatch({ limit: 10, pendingPool: true, asOfDate: '2026-11-27' });
      assert.deepEqual(pullPending.selected.map(x => x.form_id), ['form-elig-t1-g1b', 'form-elig-t1-disc']);

      const pullInclude = store.selectNextStoreBatch({ limit: 5, includeShown: true, asOfDate: '2026-11-27' });
      assert.deepEqual(
        pullInclude.selected.map(x => x.form_id),
        ['form-elig-t2-uneval', 'form-elig-t3-pending-rev', 'form-elig-t1-g1b', 'form-elig-t1-disc'],
      );
      assert.equal(pullInclude.pending_pool_skipped_count, 0);
    } finally {
      store.close();
    }
  });
});
