import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openSelectionStore } from '../src/store.mjs';
import { estimateGate1A2027 } from '../src/fba-calculator.mjs';
import { buildWorkflowTaskRequest, openOpenAiBudgetLedger, OpenAiClient } from '../src/openai/index.mjs';
import { canonicalJson, sha256Hex } from '../src/utils/objects.mjs';
import { renderReport } from '../src/report.mjs';
import { scoreBatch } from '../src/scoring.mjs';
import { formFromBatchCandidate } from '../src/candidate-specification.mjs';
import {
  TINY_PNG_B64,
  REPO_ROOT,
  loadR59Profile,
  loadSyntheticBatch,
  makeActivatedTestBudgetDb,
  makeBatchErrorLine,
  makeBatchOutputLine,
  makeJsonResponse,
  runCliMem,
  withTempDirAsync,
} from './helpers/test-fixtures.mjs';
import { resolveCanonicalRepoBudgetDbPath, runPhase2Cli } from '../src/phase2-cli.mjs';

import { completedInvestigation, day, deepReceipts, investigation, observedFactoryPrice, reviewed } from './helpers/card-receipts.mjs';
import { bindQuoteEvidence } from './helpers/selection-evidence.mjs';

const r59Profile = loadR59Profile();
const syntheticFixture = loadSyntheticBatch();

async function cliJson(args, hooks) {
  const result = await runCliMem(args, hooks);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('queue publication waits for both the output file and stdout before recording the selected versions', async () => {
  await withTempDirAsync('queue-publish-', async dir => {
    const path = join(dir, 'queue.sqlite'), output = join(dir, 'published.json');
    const store = openSelectionStore(path);
    try {
      for (let i = 1; i <= 12; i++) {
        store.upsertCandidateForm({
          form_id: 'syn-q-' + i, label: 'Synthetic ' + i, buyer_task: 'Task',
          saleable_set_composition: { components: ['unit'] },
        });
      }
      const args = ['daily-batch', '--db', path, '--from-store', '--limit', '12'];
      const invoke = (...extra) => spawnSync(process.execPath, [join(REPO_ROOT, 'src', 'phase2-cli.mjs'), ...args, ...extra],
        { encoding: 'utf8', windowsHide: true });
      const state = () => ({
        receipts: store.db.prepare('SELECT * FROM candidate_presentations ORDER BY form_id').all(),
        forms: store.db.prepare('SELECT form_id, last_presented_at, presentation_count FROM candidate_forms ORDER BY form_id').all(),
      });
      const ids = json => JSON.parse(json).selected_forms.map(f => f.form_id);
      const before = state();
      const preview = invoke('--dry-run');
      assert.equal(preview.status, 0, preview.stderr);
      assert.equal(ids(preview.stdout).length, 12);
      assert.notEqual(invoke('--output', dir).status, 0);
      assert.deepEqual(state(), before);

      const broken = new Writable({ write(chunk, encoding, done) { setImmediate(done, new Error('synthetic stdout failure')); } });
      broken.on('error', () => {});
      assert.notEqual(await runPhase2Cli(args, { stdout: broken, stderr: { write() {} } }), 0);
      assert.deepEqual(state(), before);

      for (const [surface, pause] of [['reddit', 'LOGIN_EXPIRED_PAUSED'], ['sp_api', 'SP_API_UNAVAILABLE_PAUSED']]) {
        store.db.prepare('INSERT INTO surface_pause_state(surface_id,status,updated_at) VALUES (?,?,?)')
          .run(surface, pause, '2026-01-01');
        const paused = invoke();
        assert.equal(paused.status, 0, paused.stderr);
        assert.equal(JSON.parse(paused.stdout).pause_status, pause);
        assert.deepEqual(state(), before);
        store.db.prepare("UPDATE surface_pause_state SET status = 'active' WHERE surface_id = ?").run(surface);
      }
      const success = invoke('--output', output);
      assert.equal(success.status, 0, success.stderr);
      assert.deepEqual(ids(success.stdout), ids(preview.stdout));
      assert.equal(readFileSync(output, 'utf8'), success.stdout);
      const delivered = state();
      assert.equal(delivered.receipts.length, 12);
      assert.ok(delivered.receipts.every(r => r.delivery_kind === 'queue_export' && r.spec_version === 1 && r.presentation_count === 1));
      assert.ok(delivered.forms.every(r => r.last_presented_at && r.presentation_count === 1));
      const again = invoke('--pending-pool');
      assert.equal(again.status, 0, again.stderr);
      assert.ok(JSON.parse(again.stdout).selected_forms.every(f => f.presentation_count === 1));
      assert.deepEqual(state(), delivered);
    } finally { store.close(); }
  });
});

test('a linked worktree accepts only the primary budget database before credential lookup', async () => {
  await withTempDirAsync('budget-worktree-', async dir => {
    const main = join(dir, 'main repo'), linked = join(dir, 'linked checkout');
    mkdirSync(main);
    const git = (...args) => execFileSync('git', ['-C', main, ...args], { windowsHide: true, stdio: 'pipe' });
    git('init', '--template=');
    git('-c', 'user.name=Fixture', '-c', 'user.email=synthetic', '-c', 'commit.gpgSign=false',
      'commit', '--allow-empty', '-m', 'Synthetic worktree fixture');
    git('worktree', 'add', '--detach', linked);
    cpSync(join(REPO_ROOT, 'src'), join(linked, 'src'), { recursive: true });
    const canonical = join(main, '.local', 'state', 'selection.sqlite');
    assert.equal(resolveCanonicalRepoBudgetDbPath(dir), join(REPO_ROOT, '.local', 'state', 'selection.sqlite'));
    assert.equal(resolveCanonicalRepoBudgetDbPath(linked), canonical);
    const alias = join(dir, 'relative checkout');
    mkdirSync(alias);
    const gitDirectory = readFileSync(join(linked, '.git'), 'utf8').slice('gitdir:'.length).trim();
    writeFileSync(join(alias, '.git'), 'gitdir: ' + relative(alias, gitDirectory) + '\n');
    assert.equal(resolveCanonicalRepoBudgetDbPath(alias), canonical);
    const invoke = path => spawnSync(process.execPath,
      [join(linked, 'src', 'phase2-cli.mjs'), 'openai-task', '--db', ':memory:', '--budget-db', path],
      { cwd: dir, env: { ...process.env, PATH: dir }, encoding: 'utf8', windowsHide: true });
    const allowed = invoke(canonical);
    assert.match(allowed.stderr, /credential-file/);
    for (const other of [':memory:', join(linked, '.local', 'state', 'selection.sqlite'), join(dir, 'copy.sqlite')]) {
      assert.match(invoke(other).stderr, /主预算账本|持久化主账本/);
    }
    assert.equal(existsSync(canonical), false);
  });
});

for (const { owner_decision, database, form_id, source } of [
  { owner_decision: 'hold', database: 'test.sqlite', form_id: 'syn-recheck',
    source: { synonym_cluster_key: 'syn-key', source_channel: 'syn-source', wave_id: 'syn-wave', lead_id: 'syn-lead' } },
  { owner_decision: 'drop', database: 'queue.sqlite', form_id: 'syn-drop',
    source: { synonym_cluster_key: 'syn-drop', source_channel: 'fixture', wave_id: 'wave', lead_id: 'lead' } },
]) {
  test('daily-batch rechecks an owner ' + owner_decision + ' without changing the decision or marking a presentation', async () => {
    await withTempDirAsync('queue-recheck-', async dir => {
      const db = join(dir, database);
      const store = openSelectionStore(db);
      try {
        const { form } = store.upsertCandidateForm({ form_id, label: 'Synthetic', buyer_task: 'Task',
          saleable_set_composition: { components: ['unit'] } });
        const item = store.reservoir.upsertReservoirItem({ ...source, canonical_label: 'Synthetic',
          primary_direction: 1, physical_spec: { material: 'A' }, form_id });
        store.upsertCalibrationTracking({ form_id, system_verdict: 'pending_evidence',
          owner_decision, owner_decision_source: 'owner_confirmed' });
        const args = ['daily-batch', '--db', db, '--recheck', item.reservoir_id];
        if (owner_decision === 'hold') {
          store.reservoir.scratchReservoirItem(item.reservoir_id, {
            ...form, scratch_scope: 'spec_version_only', scratch_reason_code: 'below_margin',
          });
          await cliJson([...args, '--dry-run']);
        }
        assert.equal(store.reservoir.claimNextReservoirItem(), null);
        assert.equal((await cliJson(args)).reservoir_id, item.reservoir_id);
        assert.partialDeepStrictEqual(store.reservoir.claimNextReservoirItem(), { form_id, reservoir_id: item.reservoir_id });
        assert.equal(store.getCalibrationTrackingForForm(form_id, 1).owner_decision, owner_decision);
        assert.equal(store.getCandidateForm(form_id).presentation_count, 0);
      } finally { store.close(); }
    });
  });
}

function exportReport(db, input, output, hooks) {
  return cliJson(['export-report', '--db', db, '--batch', input, '--output', output,
    '--profile', join(REPO_ROOT, 'docs/design/reference-profile.r59.draft.json')], hooks);
}

test('export-report binds every qualifying card, including inputs without a prefilled revision', async () => {
  await withTempDirAsync('export-roster-', async dir => {
    const db = join(dir, 'selection.sqlite'), input = join(dir, 'batch.json'), output = join(dir, 'report');
    const store = openSelectionStore(db);
    try {
      const batch = loadSyntheticBatch();
      const [first, revised] = batch.candidates;
      const form = { form_id: revised.id, label: revised.label, buyer_task: 'Synthetic buyer task',
        saleable_set_composition: { components: ['unit'] }, grade_or_material: 'A' };
      store.upsertCandidateForm(form);
      Object.assign(revised, { ...form, grade_or_material: 'B' });
      store.upsertCandidateForm(revised);
      store.upsertCandidateForm({ form_id: first.id, label: first.label, buyer_task: first.form,
        saleable_set_composition: { components: ['unit'] } });
      const firstForm = store.getCandidateForm(first.id);
      Object.assign(first, { spec_version: firstForm.spec_version, spec_sha256: firstForm.spec_sha256 });
      writeFileSync(input, JSON.stringify(batch));
      const { exported } = await exportReport(db, input, output);
      const receipt = JSON.parse(readFileSync(join(output, 'receipt.json')));
      const expected = [first, revised].map(({ id }) => {
        const { form_id, spec_version, spec_sha256 } = store.getCandidateForm(id);
        return { candidate_id: id, form_id, spec_version, spec_sha256 };
      });
      assert.deepEqual(receipt.presentation_specs, expected);
      const saved = store.reservoir.commitVerifiedReportPresentation({ report_dir: output, forms: expected,
        astra_review_id: 'synthetic-review', report_html_sha256: exported.html_sha256,
        result_json_sha256: exported.result_sha256, receipt_json_sha256: exported.receipt_json_sha256 });
      assert.equal(saved.updated_count, 2);
    } finally { store.close(); }
  });
});

test('ordinary report receipts redact emails within presentation identifiers', async () => {
  await withTempDirAsync('redacted-roster-', async dir => {
    const db = join(dir, 'selection.sqlite'), input = join(dir, 'batch.json');
    const output = join(dir, 'report');
    const batch = loadSyntheticBatch();
    const contact = 'synthetic' + '@example.test';
    const candidate = batch.candidates[0];
    candidate.discovery = { form_id: contact, leads: [], lead_keywords: [] };
    batch.candidates = [candidate];
    const seeded = openSelectionStore(db);
    try { seeded.upsertCandidateForm(formFromBatchCandidate(candidate)); } finally { seeded.close(); }
    writeFileSync(input, JSON.stringify(batch));
    const { exported } = await exportReport(db, input, output);
    const receipt = readFileSync(join(output, 'receipt.json'), 'utf8');
    assert.ok(JSON.parse(receipt).presentation_specs.length === 1);
    assert.ok(!receipt.includes(contact));
    const store = openSelectionStore(db);
    try {
      const saved = store.reservoir.commitVerifiedReportPresentation({ report_dir: output, forms: [store.getCandidateForm(contact)],
        astra_review_id: 'syn-review', report_html_sha256: exported.html_sha256, result_json_sha256: exported.result_sha256,
        receipt_json_sha256: exported.receipt_json_sha256 });
      assert.equal(saved.updated_count, 1);
    } finally { store.close(); }
  });
});

test('an empty export database derives the same qualifying physical specifications as frozen replay', async () => {
  await withTempDirAsync('standalone-roster-', async dir => {
    const db = join(dir, 'empty.sqlite'), output = join(dir, 'report');
    const store = openSelectionStore(db);
    try {
      await exportReport(db, join(REPO_ROOT, 'fixtures/synthetic-batch.json'), output);
      const scored = JSON.parse(readFileSync(join(output, 'result.json')));
      const ledger = scored.selection_ledger;
      assert.equal(ledger.mode, 'assembly');
      assert.equal(ledger.delivered, scored.summary.qualifying);
      assert.equal(ledger.inspected, scored.candidates.length);
      assert.equal(ledger.remaining, 0);
      assert.equal(ledger.deep_research, 0);
      assert.equal(ledger.dispositions.hard_excluded, scored.summary.dispositions.hard_excluded + scored.summary.dispositions.deferred);
      assert.equal(ledger.scratched.length, ledger.dispositions.hard_excluded);
      assert.equal(ledger.dispositions.packaging_redesign_shortlist, scored.packaging_redesign_shortlist?.length ?? 0);
      assert.deepEqual(Object.values(ledger.waves[0].directions), Array(5).fill('not_scheduled'));
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM candidate_forms').get().n, 0);
      const roster = JSON.parse(readFileSync(join(output, 'receipt.json'))).presentation_specs;
      assert.deepEqual(roster.map(row => row.candidate_id), scored.qualifying_order);
      assert.ok(roster.every(row => row.spec_version === 1 && row.spec_sha256.length === 64));
    } finally { store.close(); }
  });
});

test('a read-only assembly ledger counts only this batch’s waves and exposes absent legacy pool tables', async () => {
  await withTempDirAsync('assembly-ledger-', async dir => {
    const path = join(dir, 'snapshot.sqlite'), input = join(dir, 'batch.json'), output = join(dir, 'report');
    const batch = { ...loadSyntheticBatch(), batch_id: 'current-wave' };
    const lowPrice = { ...structuredClone(batch.candidates[0]), id: 'low-price' };
    lowPrice.screening.reference_price_usd.value = 19.99;
    const seasonal = { ...structuredClone(batch.candidates[0]), id: 'fixed-holiday' };
    seasonal.screening.strong_date_dependency.value = true;
    batch.candidates.push(lowPrice, seasonal);
    batch.packaging_redesign_shortlist = [lowPrice.id, 'other-batch'].map(form_id => ({
      form_id, eligible: true, overshoot_mm: 5, original_margin: 0.2, redesigned_margin: 0.32,
    }));
    writeFileSync(input, JSON.stringify(batch));
    const exportLedger = async () => {
      await exportReport(path, input, output);
      return JSON.parse(readFileSync(join(output, 'result.json'))).selection_ledger;
    };
    // A pre-created, empty SQLite file stays empty during a read-only export.
    new DatabaseSync(path).close();
    const blank = await exportLedger();
    assert.equal(blank.remaining, 0);
    assert.deepEqual(Object.values(blank.waves[0].directions), Array(5).fill('not_scheduled'));
    assert.equal(blank.dispositions.packaging_redesign_shortlist, 0);
    assert.equal(blank.dispositions.hard_excluded, 2);
    assert.equal(blank.dispositions.deferred, 0);
    assert.deepEqual(blank.scratched.map(row => row.form_id).sort(), [seasonal.id, lowPrice.id]);
    const store = openSelectionStore(path);
    try {
      const insertWave = store.db.prepare(`INSERT INTO discovery_waves(wave_id,batch_id,trigger_reason,status,
        channel_outcomes_json,created_at) VALUES(?,?,'reservoir_empty','complete',?,'2026-11-28')`);
      const wave = { directions: { 2: 'checked_zero', 3: 'has_leads' }, gate0_skipped: [
        { lead_id: 'same-lead', label: 'Seasonal lead', reason: '只在节日能卖' },
        { lead_id: 'same-lead', label: 'Seasonal lead', reason: '只在节日能卖' },
      ] };
      insertWave.run('current', batch.batch_id, JSON.stringify(wave));
      insertWave.run('old', 'unrelated-batch', JSON.stringify({ directions: { 5: 'paused_error' } }));
      store.reservoir.upsertReservoirItem({ synonym_cluster_key: 'stock', canonical_label: 'Stock', primary_direction: 1,
        wave_id: 'old', lead_id: 'stock', source_channel: 'keyword_library', physical_spec: { material: 'steel' } });
      const form = store.upsertCandidateForm({ form_id: 'folder', label: 'Folder', buyer_task: 'Synthetic',
        saleable_set_composition: { components: ['unit'] } }).form;
      store.upsertCalibrationTracking({ ...form, system_verdict: 'pending_evidence', owner_decision: 'keep', owner_decision_source: 'owner_confirmed' });
      const ledger = await exportLedger();
      assert.equal(ledger.remaining, 1);
      assert.equal(ledger.deep_research, 1);
      assert.deepEqual(ledger.waves.map(row => row.wave_id), ['current']);
      assert.deepEqual(ledger.waves[0].directions, wave.directions);
      assert.equal(ledger.scratched.filter(row => row.lead_id === 'same-lead').length, 1);
      assert.equal(ledger.dispositions.hard_excluded, blank.dispositions.hard_excluded);
      assert.equal(ledger.dispositions.gate0_channel_skipped, 1);
      store.db.exec('DROP TABLE reservoir_items; DROP TABLE discovery_waves; DROP TABLE calibration_tracking; DROP TABLE lead_form_links; DROP TABLE raw_leads');
      const legacy = await exportLedger();
      assert.equal(legacy.remaining, null);
      assert.equal(legacy.deep_research, null);
      assert.deepEqual(legacy.waves, []);
      assert.equal(store._hasTable('reservoir_items'), false);
    } finally { store.close(); }
  });
});

test('assemble-live-batch writes a redacted receipt that can atomically deliver the qualifying revision', async () => {
  await withTempDirAsync('assembled-receipt-', async dir => {
    const db = join(dir, 'selection.sqlite'), input = join(dir, 'spec.json'), output = join(dir, 'report');
    const candidate = loadSyntheticBatch().candidates[0];
    const store = openSelectionStore(db);
    try {
      const original = { form_id: candidate.id, label: candidate.label, buyer_task: 'Synthetic task',
        saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }], grade_or_material: 'A' };
      store.upsertCandidateForm(original);
      const entry = investigation(store, dir, candidate.id, { formOverrides: { ...original, grade_or_material: 'B' } });
      const form = store.getCandidateForm(candidate.id);
      const audit = await reviewed(form, dir, entry.candidate.screening.reference_price_usd.target_variant_asin, 'included', { entry });
      writeFileSync(input, JSON.stringify({ batch_id: 'syn-live', as_of_date: day, receipt_store_dir: '.',
        candidates: [{ ...entry, step5_receipts: deepReceipts(form), evidence_review_packet: audit.packet, gate4_receipt: audit.envelope }] }));
      const batchOut = join(dir, 'assembled.json');
      const args = ['assemble-live-batch', '--db', db, '--spec', input, '--report-dir', output, '--batch-out', batchOut];
      const hooks = { allowTestDoubleReceipt: true, allowTestDoubleReceipts: true };
      await cliJson(args, hooks);
      const bytes = name => readFileSync(join(output, name));
      const digest = name => createHash('sha256').update(bytes(name)).digest('hex');
      const receipt = JSON.parse(bytes('receipt.json'));
      assert.equal(receipt.status, 'complete');
      for (const name of ['index.html', 'result.json']) {
        assert.deepEqual(receipt.outputs[name], { sha256: digest(name), bytes: bytes(name).length });
      }
      const scored = JSON.parse(bytes('result.json'));
      const assembled = JSON.parse(readFileSync(batchOut)).candidates[0];
      assert.deepEqual(scored.qualifying_order, [candidate.id], JSON.stringify({ proof: assembled.selection_checks,
        hold: assembled.selection_hold, review: assembled.evidence_review?.reason }));
      assert.deepEqual(receipt.presentation_specs, [{ candidate_id: candidate.id, form_id: form.form_id,
        spec_version: 2, spec_sha256: form.spec_sha256 }]);
      const evaluations = store.getEvaluationsForForm(candidate.id);
      assert.ok(evaluations.length);
      for (const evaluation of evaluations) {
        const binding = JSON.parse(evaluation.receipt_json);
        assert.equal(binding.spec_version, 2);
        assert.equal(binding.form_spec_sha256, form.spec_sha256);
      }
      const delivered = store.reservoir.commitVerifiedReportPresentation({ report_dir: output, forms: receipt.presentation_specs,
        astra_review_id: audit.envelope.review_id, report_html_sha256: digest('index.html'),
        result_json_sha256: digest('result.json'), receipt_json_sha256: digest('receipt.json') });
      assert.equal(delivered.updated_count, 1);
      store.updateFormLifecycle(form.form_id, 'deferred');
      assert.equal((await cliJson(args, hooks)).summary.deferred, 1);
      store.upsertCandidateForm({ ...original, grade_or_material: 'C' });
      assert.equal(store.reservoir.isProductPermanentlyExcluded(form.form_id), false, 'a lifecycle-only deferral carries no date evidence');
    } finally { store.close(); }
  });
});

function saveCalibration(dbPath, records, ...flags) {
  const file = dbPath + '.records.json';
  writeFileSync(file, JSON.stringify({ records }));
  return cliJson(['calibration-track', '--db', dbPath, '--input', file, ...flags]);
}

test('Issue #9 acceptance: separates system suggestion, owner-confirmed decision, and physical sample measurement end-to-end across CLI -> SQLite -> retrospective summary', async () => {
  await withTempDirAsync('issue9-cal-accept-', async dir => {
    const dbPath = join(dir, 'selection.sqlite');
    assert.equal((await runCliMem(['init', '--db', dbPath])).code, 0);

    const stInit = openSelectionStore(dbPath);
    const { form } = stInit.upsertCandidateForm({
      form_id: 'form-syn-cal-1',
      label: 'Synthetic Bamboo Desk Tray',
      buyer_task: 'Organize desktop accessories',
      saleable_set_composition: [{ component_id: 'tray', qty_per_saleable_set: 1 }],
    });
    stInit.close();

    const t1 = '2026-11-26T09:00:00Z';
    const j1 = await saveCalibration(dbPath, [{
      form_id: form.form_id,
      batch_id: 'batch-syn-cal',
      system_verdict: 'sample',
      system_suggested_at: t1,
      core_85_range: [74, 78],
      supported_range: [88, 92],
      pre_ad_margin_range: [0.34, 0.38],
    }], '--summary');
    assert.equal(j1.saved_count, 1);
    const suggestion = { system_verdict: 'sample', system_suggested_at: t1 };
    const unmeasured = { sample_measured_pkg: null, sample_measured_at: null, recalculated_margin: null };
    assert.partialDeepStrictEqual(j1.saved[0], {
      ...suggestion, ...unmeasured,
      owner_decision: null, owner_decision_source: null, owner_decision_confirmed_at: null,
    });
    assert.equal(j1.retrospective_summary.system_suggested_count, 1);
    assert.equal(j1.retrospective_summary.owner_confirmed_count, 0);
    assert.equal(j1.retrospective_summary.owner_acceptance_rate, null);
    assert.equal(j1.retrospective_summary.unconfirmed_or_legacy_unknown_count, 1);
    assert.equal(j1.retrospective_summary.sample_measured_realized_count, 0);

    const t2 = '2026-11-27T10:30:00Z';
    await saveCalibration(dbPath, [{
      form_id: form.form_id,
      owner_decision: 'hold',
      owner_decision_confirmed_at: t2,
      owner_reason: '先等工厂补齐外箱与内托实拍，暂缓拿样。',
    }], '--confirm-owner');

    const jRead = await cliJson(['calibration-track', '--db', dbPath, '--list', '--summary', '--batch-id', 'batch-syn-cal']);
    assert.equal(jRead.count, 1);
    const rec2 = jRead.records[0];
    const confirmed = { owner_decision: 'hold', owner_decision_source: 'owner_confirmed', owner_decision_confirmed_at: t2 };
    assert.partialDeepStrictEqual(rec2, { ...suggestion, ...confirmed, ...unmeasured });
    assert.ok(Date.parse(rec2.system_suggested_at) < Date.parse(rec2.owner_decision_confirmed_at));

    const sum2 = jRead.retrospective_summary;
    assert.equal(sum2.system_suggested_count, 1);
    assert.equal(sum2.owner_confirmed_count, 1);
    assert.equal(sum2.owner_accepted_count, 0);
    assert.equal(sum2.owner_acceptance_rate, 0);
    assert.equal(sum2.owner_confirmed_by_decision.hold, 1);
    assert.equal(sum2.sample_measured_realized_count, 0);
    assert.equal(sum2.records_timeline[0].has_sample_measurement, false);

    const t3 = '2026-11-28T14:15:00Z';
    const j3 = await saveCalibration(dbPath, [{
      form_id: form.form_id,
      sample_measured_pkg: { length_in: 10.5, width_in: 6.2, height_in: 2.1, weight_lb: 1.45 },
      sample_measured_at: t3,
      sample_spec_ref: `spec:${form.spec_sha256.slice(0, 12)}`,
      recalculate_profit_spec: {
        price_usd: 45.00,
        goods_cny_per_unit: 62.00,
        domestic_freight_cny_per_unit: 2.00,
        fx_cny_per_usd: 7.20,
        headhaul_usd: 2.10,
      },
    }], '--as-of', '2026-11-28', '--summary');
    const rec3 = j3.saved[0];
    assert.partialDeepStrictEqual(rec3, { ...suggestion, ...confirmed, sample_measured_at: t3 },
      'Measuring the sample must preserve the original suggestion and confirmed decision, including timestamps');
    assert.equal(rec3.sample_spec_ref, `spec:${form.spec_sha256.slice(0, 12)}`);
    assert.deepEqual(rec3.pre_ad_margin_range, [0.34, 0.38], 'Original baseline pre_ad_margin_range must remain intact');
    assert.deepEqual(rec3.recalculated_margin.baseline_pre_ad_margin_range, [0.34, 0.38]);
    assert.equal(typeof rec3.recalculated_margin.margin, 'number');
    assert.ok(Date.parse(rec3.owner_decision_confirmed_at) < Date.parse(rec3.sample_measured_at));
    assert.equal(j3.retrospective_summary.sample_measured_realized_count, 1);

    const stRead = openSelectionStore(dbPath, { readOnly: true });
    try {
      const dbRow = stRead.getCalibrationTrackingForForm(form.form_id);
      assert.equal(dbRow.system_suggested_at, t1);
      assert.equal(dbRow.owner_decision_confirmed_at, t2);
      assert.equal(dbRow.sample_measured_at, t3);
      assert.equal(dbRow.sample_measured_pkg.weight_lb, 1.45);
    } finally {
      stRead.close();
    }
  });
});

test('Issue #9 anti-pollution: legacy_unknown & script_demo_excluded never inflate owner_acceptance_rate and cannot overwrite owner_confirmed decisions', async () => {
  await withTempDirAsync('issue9-cal-guard-', async dir => {
    const dbPath = join(dir, 'selection.sqlite');
    assert.equal((await runCliMem(['init', '--db', dbPath])).code, 0);

    const jLeg = await saveCalibration(dbPath, [
      { form_id: 'form-legacy-1', batch_id: 'b-mix', system_verdict: 'sample', owner_decision: 'sample_check', owner_reason: '旧导入未标来源' },
      { form_id: 'form-await-1', batch_id: 'b-mix', system_verdict: 'sample' },
    ]);
    assert.equal(jLeg.saved.find(x => x.form_id === 'form-legacy-1').owner_decision_source, 'legacy_unknown');
    assert.equal(jLeg.saved.find(x => x.form_id === 'form-legacy-1').owner_decision_confirmed_at, null);
    assert.equal(jLeg.saved.find(x => x.form_id === 'form-await-1').owner_decision, null);

    const demo = await saveCalibration(dbPath, [
      { form_id: 'form-demo-1', batch_id: 'b-mix', system_verdict: 'sample', owner_decision: 'sample_check', owner_reason: '脚本演练预填' },
    ], '--exclude-demo');
    assert.equal(demo.saved[0].owner_decision_source, 'script_demo_excluded');

    const { retrospective_summary: sum } = await saveCalibration(dbPath, [
      { form_id: 'form-real-accept', batch_id: 'b-mix', system_verdict: 'sample', owner_decision: 'sample_check', owner_reason: '利润与差异化确认，安排拿样' },
      { form_id: 'form-real-hold', batch_id: 'b-mix', system_verdict: 'sample', owner_decision: 'hold', owner_reason: '竞品稳态价待复核' },
    ], '--confirm-owner', '--summary', '--batch-id', 'b-mix');
    assert.equal(sum.total_records, 5);
    assert.equal(sum.business_records_count, 4, 'Demo rows must be excluded before business counts');
    assert.equal(sum.system_suggested_count, 4);
    assert.equal(sum.owner_confirmed_count, 2);
    assert.equal(sum.owner_accepted_count, 1);
    assert.equal(sum.owner_acceptance_rate, 0.5);
    assert.equal(sum.unconfirmed_or_legacy_unknown_count, 2);
    assert.equal(sum.awaiting_owner_decision_count, 1);
    assert.equal(sum.legacy_unknown_decided_count, 1);
    assert.equal(sum.legacy_unknown_source_count, 1);
    assert.equal(sum.script_demo_excluded_count, 1);
    assert.equal(sum.owner_confirmed_count + sum.unconfirmed_or_legacy_unknown_count + sum.script_demo_excluded_count, sum.total_records);
    assert.equal(sum.sample_measured_realized_count, 0);

    const overwriteIn = join(dir, 'bad-overwrite.json');
    writeFileSync(overwriteIn, JSON.stringify({
      records: [
        { form_id: 'form-new-atomic', batch_id: 'b-mix', system_verdict: 'sample' },
        { form_id: 'form-real-hold', batch_id: 'b-mix', system_verdict: 'sample', owner_decision: 'sample_check' },
      ],
    }, null, 2));
    const rBadOverwrite = await runCliMem(['calibration-track', '--db', dbPath, '--input', overwriteIn]);
    assert.notEqual(rBadOverwrite.code, 0, 'Unconfirmed import must not overwrite owner_confirmed decision');

    const stCheck = openSelectionStore(dbPath, { readOnly: true });
    try {
      assert.equal(stCheck.getCalibrationTrackingForForm('form-real-hold').owner_decision, 'hold');
      assert.equal(stCheck.getCalibrationTrackingForForm('form-new-atomic'), null, 'Failed batch import must roll back atomically');
    } finally {
      stCheck.close();
    }

    const stWrite = openSelectionStore(dbPath);
    try {
      const timestamp = '2026-11-27T12:00:00Z';
      for (const [form_id, invalid, reason] of [
        ['form-bad-confirm', { owner_decision: 'pending_owner_review', owner_decision_source: 'owner_confirmed' }, /owner_confirmed/],
        ['form-bad-ts', { owner_decision: 'hold', owner_decision_source: 'legacy_unknown',
          owner_decision_confirmed_at: timestamp }, /owner_decision_confirmed_at/],
        ['form-empty-pkg', { sample_measured_pkg: {} }, /sample_measured_pkg/],
        ['form-null-sample-ts', { sample_measured_at: timestamp }, /sample_measured_at/],
      ]) {
        assert.throws(() => stWrite.upsertCalibrationTracking({ form_id, system_verdict: 'sample', ...invalid }), reason, form_id);
      }
      assert.throws(() => stWrite.upsertCalibrationTracking({
        form_id: 'form-real-hold',
        owner_reason: '脚本无权覆盖主人确认理由',
      }), /owner_reason/);
    } finally {
      stWrite.close();
    }

    const { retrospective_summary: sumAfterReclass } = await saveCalibration(dbPath,
      [{ form_id: 'form-legacy-1' }], '--exclude-demo', '--summary', '--batch-id', 'b-mix');
    assert.equal(sumAfterReclass.script_demo_excluded_count, 2);
    assert.equal(sumAfterReclass.legacy_unknown_decided_count, 0);
    assert.equal(sumAfterReclass.legacy_unknown_source_count, 0);
    assert.equal(sumAfterReclass.system_suggested_count, 3);
    assert.equal(sumAfterReclass.owner_confirmed_count, 2);
    assert.equal(sumAfterReclass.owner_acceptance_rate, 0.5);
  });
});

test('Issue #9 migration: pre-PR SQLite DB reads safely read-only and migrates idempotently with legacy_unknown backfill', async () => {
  await withTempDirAsync('issue9-cal-migrate-', async dir => {
    const dbPath = join(dir, 'legacy-pre-issue9.sqlite');
    const stInit = openSelectionStore(dbPath);
    stInit.close();

    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      PRAGMA user_version=0;
      DROP TABLE calibration_tracking;
      CREATE TABLE calibration_tracking (
        tracking_id TEXT PRIMARY KEY,
        form_id TEXT NOT NULL,
        spec_version INTEGER NOT NULL DEFAULT 1,
        form_spec_sha256 TEXT,
        batch_id TEXT,
        system_verdict TEXT NOT NULL,
        core_85_range_json TEXT,
        supported_range_json TEXT,
        pre_ad_margin_range_json TEXT,
        owner_decision TEXT CHECK(owner_decision IS NULL OR owner_decision IN ('keep', 'drop', 'sample_check', 'hold', 'pending_owner_review')),
        owner_reason TEXT,
        sample_measured_pkg_json TEXT,
        recalculated_margin_json TEXT,
        calibration_note TEXT,
        near_miss_spot_check_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(form_id, spec_version)
      );
      INSERT INTO calibration_tracking (
        tracking_id, form_id, spec_version, batch_id, system_verdict,
        owner_decision, owner_reason, sample_measured_pkg_json, recalculated_margin_json, created_at, updated_at
      ) VALUES
        ('cal-leg-1', 'form-leg-1', 1, 'b-old', 'full_annual_qualifying', 'sample_check', '旧脚本写入', NULL, NULL, '2026-11-25T08:00:00Z', '2026-11-25T08:00:00Z'),
        ('cal-leg-2', 'form-leg-2', 1, 'b-old', 'sample_pending_qualifying', 'pending_owner_review', '待主人复核', NULL, NULL, '2026-11-25T08:05:00Z', '2026-11-25T08:05:00Z'),
        ('cal-leg-3', 'form-leg-3', 1, 'b-old', 'full_annual_qualifying', 'keep', '旧记录含实测', '{"length_in":10,"width_in":6,"height_in":2,"weight_lb":1.2}', '{"margin":0.36,"meets_30pct_floor":true}', '2026-11-25T08:10:00Z', '2026-11-25T09:00:00Z');
    `);
    rawDb.close();

    const jRo = await cliJson(['calibration-track', '--db', dbPath, '--list', '--summary', '--batch-id', 'b-old']);
    assert.equal(jRo.count, 3);
    assert.ok(jRo.records.every(r => r.owner_decision_source === 'legacy_unknown'));
    assert.ok(jRo.records.every(r => r.owner_decision_confirmed_at === null));
    assert.equal(jRo.retrospective_summary.owner_confirmed_count, 0);
    assert.equal(jRo.retrospective_summary.owner_acceptance_rate, null);
    assert.equal(jRo.retrospective_summary.unconfirmed_or_legacy_unknown_count, 3);
    assert.equal(jRo.retrospective_summary.legacy_unknown_source_count, 3);
    assert.equal(jRo.retrospective_summary.legacy_unknown_decided_count, 2);
    assert.equal(jRo.retrospective_summary.awaiting_owner_decision_count, 1);
    assert.equal(jRo.retrospective_summary.sample_measured_realized_count, 1);
    assert.equal(jRo.records.find(r => r.form_id === 'form-leg-1').system_suggested_at, null, 'Pre-PR unknown suggestion timestamp must stay null');
    assert.equal(jRo.records.find(r => r.form_id === 'form-leg-3').sample_measured_at, null, 'Pre-PR unknown measurement timestamp must stay null');

    const stMig1 = openSelectionStore(dbPath);
    const s1 = stMig1.getCalibrationRetrospectiveSummary({ batch_id: 'b-old' });
    const row1 = stMig1.getCalibrationTrackingForForm('form-leg-1');
    const row3 = stMig1.getCalibrationTrackingForForm('form-leg-3');
    stMig1.close();

    assert.equal(row1.system_suggested_at, null);
    assert.equal(row1.owner_decision_source, 'legacy_unknown');
    assert.equal(row1.owner_decision_confirmed_at, null);
    assert.equal(row1.sample_measured_at, null);
    assert.equal(row3.sample_measured_at, null);
    assert.equal(s1.owner_confirmed_count, 0);
    assert.equal(s1.sample_measured_realized_count, 1);

    const stMig2 = openSelectionStore(dbPath);
    const s2 = stMig2.getCalibrationRetrospectiveSummary({ batch_id: 'b-old' });
    stMig2.close();
    assert.deepEqual(s2, s1, 'Repeated migration opens must be strictly idempotent');
  });
});

test('Issue #9 Round-1 Astra regressions (#1-#12): margin SSOT, email PII, stale margin invalidation, verdict-aware acceptance, demo/scope/baseline isolation & legacy compat', async () => {
  await withTempDirAsync('issue9-r1-reg-', async dir => {
    const ghostDb = join(dir, 'should-not-exist.sqlite');
    assert.notEqual((await runCliMem(['calibration-track', '--db', ghostDb, '--confirm-owner', '--exclude-demo'])).code, 0);
    assert.notEqual((await runCliMem(['calibration-track', '--db', ghostDb, '--list', '--as-of', 'not-a-date'])).code, 0);
    assert.equal(existsSync(ghostDb), false, 'Invalid calibration-track flags must fail before creating SQLite file');

    const dbPath = join(dir, 'reg.sqlite');
    assert.equal((await runCliMem(['init', '--db', dbPath])).code, 0);

    const st = openSelectionStore(dbPath);
    try {
      const pkg = { length_in: 10, width_in: 6, height_in: 2, weight_lb: 1.2 };
      st.upsertCalibrationTracking({ form_id: 'f-m1', batch_id: 'b-m', system_verdict: 'sample', sample_measured_pkg: pkg, recalculated_margin: { margin: 0.18, meets_30pct_floor: true } });
      st.upsertCalibrationTracking({ form_id: 'f-m2', batch_id: 'b-m', system_verdict: 'sample', sample_measured_pkg: pkg, recalculated_margin: { pre_ad_margin: 0.36 } });
      st.upsertCalibrationTracking({ form_id: 'f-m3', batch_id: 'b-m', system_verdict: 'sample', sample_measured_pkg: pkg, recalculated_margin: { pre_ad_margin_range: [0.35, 0.40] } });
      st.upsertCalibrationTracking({ form_id: 'f-recalc-only', batch_id: 'b-m', system_verdict: 'sample', recalculated_margin: { margin: 0.38 } });
      const sumM = st.getCalibrationRetrospectiveSummary({ batch_id: 'b-m' });
      assert.equal(sumM.sample_recalculated_meets_30pct_count, 2, 'Numeric margin must override stale meets_30pct_floor=true and honor pre_ad_margin + range');
      assert.equal(sumM.sample_physical_measured_count, 3);
      assert.equal(sumM.sample_recalculated_count, 4);
      const roRec = sumM.records_timeline.find(r => r.form_id === 'f-recalc-only');
      assert.equal(roRec.has_sample_measurement, false);
      assert.equal(roRec.has_recalculated_margin, true);
      assert.equal(roRec.sample_measured_at, null);

      assert.throws(() => st.upsertCalibrationTracking({
        form_id: 'f-email',
        system_verdict: 'sample',
        sample_spec_ref: 'contact: supplier@example-factory.com',
      }), /email/i);
      st.db.prepare("UPDATE calibration_tracking SET sample_spec_ref = 'legacy supplier@example-factory.com' WHERE form_id = 'f-m1'").run();
      const scrubbed = st.getCalibrationRetrospectiveSummary({ form_id: 'f-m1' });
      assert.equal(JSON.stringify(scrubbed).includes('supplier@example-factory.com'), false);
      assert.match(scrubbed.records_timeline[0].sample_spec_ref, /\[REDACTED_EMAIL\]/);

      st.upsertCalibrationTracking({ form_id: 'f-excl', batch_id: 'b-v', system_verdict: 'hard_excluded', owner_decision: 'keep', owner_decision_source: 'owner_confirmed' });
      st.upsertCalibrationTracking({ form_id: 'f-chg', batch_id: 'b-v', system_verdict: 'sample', owner_decision: 'sample_check', owner_decision_source: 'owner_confirmed' });
      st.upsertCalibrationTracking({ form_id: 'f-chg', batch_id: 'b-v', system_verdict: 'hard_excluded' });
      const sumV = st.getCalibrationRetrospectiveSummary({ batch_id: 'b-v' });
      assert.equal(sumV.owner_acceptance_rate, null, 'keep on hard_excluded & stale verdict confirmation must never inflate acceptance rate');
      assert.equal(sumV.verdict_x_decision.hard_excluded.keep, 1);
      assert.equal(sumV.owner_confirmed_stale_verdict_count, 1);

      st.upsertCalibrationTracking({ form_id: 'f-demo-null', batch_id: 'b-d', system_verdict: 'sample', owner_decision_source: 'script_demo_excluded', sample_measured_pkg: pkg, recalculated_margin: { margin: 0.42 } });
      st.upsertCalibrationTracking({ form_id: 'f-demo-null', batch_id: 'b-d', system_verdict: 'sample', owner_decision: 'sample_check' });
      assert.equal(st.getCalibrationTrackingForForm('f-demo-null').owner_decision_source, 'script_demo_excluded');
      const sumD = st.getCalibrationRetrospectiveSummary({ batch_id: 'b-d' });
      assert.equal(sumD.script_demo_excluded_count, 1);
      assert.equal(sumD.system_suggested_count, 0);
      assert.equal(sumD.sample_measured_realized_count, 0);
      assert.equal(sumD.sample_recalculated_meets_30pct_count, 0);

      st.upsertCalibrationTracking({ form_id: 'f-demo-null', owner_decision: 'hold', owner_decision_source: 'owner_confirmed' });
      assert.equal(st.getCalibrationTrackingForForm('f-demo-null').owner_reason, null);
      assert.throws(() => st.upsertCalibrationTracking({ form_id: 'f-demo-null', owner_decision_confirmed_at: '2026-11-27T12:00:00Z' }), /owner_confirmed/);

      const { form: fV1 } = st.upsertCandidateForm({ form_id: 'f-ver', label: 'V1', buyer_task: 'Task', saleable_set_composition: [{ component_id: 'a', qty_per_saleable_set: 1 }] });
      st.upsertCalibrationTracking({ form_id: 'f-ver', spec_version: 1, system_verdict: 'sample', pre_ad_margin_range: [0.70, 0.72] });
      const { form: fV2 } = st.upsertCandidateForm({ form_id: 'f-ver', label: 'V2', buyer_task: 'Task', saleable_set_composition: [{ component_id: 'a', qty_per_saleable_set: 2 }] });
      assert.equal(fV2.spec_version, 2);
      const backV1 = st.upsertCalibrationTracking({ form_id: 'f-ver', spec_version: 1, sample_measured_pkg: pkg });
      assert.notEqual(backV1.sample_spec_ref, fV2.spec_sha256, 'v1 backfill must not stamp v2 spec_sha256');
      assert.equal(backV1.form_spec_sha256, fV1.spec_sha256);
    } finally {
      st.close();
    }

    const version = { form_id: 'f-ver', spec_version: 2 };
    const missingFx = { price_usd: 45, goods_cny_per_unit: 60, headhaul_usd: 2 };
    const costs = { ...missingFx, domestic_freight_cny_per_unit: 2, fx_cny_per_usd: 7.2 };
    const jPkg1 = await saveCalibration(dbPath, [{
      ...version, batch_id: 'b-cli', system_verdict: 'sample', pre_ad_margin_range: null,
      sample_measured_pkg: { length_in: 10, width_in: 6, height_in: 2, weight_oz: 20 },
      recalculate_profit_spec: costs,
    }], '--as-of', '2026-11-27');
    assert.equal(jPkg1.saved[0].recalculated_margin.baseline_pre_ad_margin_range, undefined, 'v2 must not inherit v1 70-72% baseline');
    assert.equal(jPkg1.saved[0].recalculated_margin.meets_30pct_floor, true);

    const jPkg2 = await saveCalibration(dbPath, [{
      ...version,
      sample_measured_pkg: { length_in: 12, width_in: 9, height_in: 5, weight_g: 1928 },
      recalculate_profit_spec: missingFx,
    }]);
    assert.equal(jPkg2.saved[0].recalculated_margin, null, 'Changed pkg with failed recalc must invalidate stale margin');
    assert.equal(jPkg2.recalculation_pending[0].reason, 'incomplete_recalculate_profit_spec');

    const corrected = await saveCalibration(dbPath, [{
      ...version, recalculated_margin: null, recalculate_profit_spec: costs,
    }]);
    assert.equal(typeof corrected.saved[0].recalculated_margin.margin, 'number');

    const legacy = await saveCalibration(dbPath, [{
      form_id: 'f-leg-ph', batch_id: 'b-cli', system_verdict: 'sample',
      recalculated_margin: { size_tier: 'Small Standard', margin: null, margin_pct: null, meets_30pct_floor: null },
    }]);
    assert.equal(legacy.saved[0].recalculated_margin, null);

    const fScope = join(dir, 'scope-mixed.json');
    writeFileSync(fScope, JSON.stringify({
      records: [
        { form_id: 'f-scope-a', batch_id: 'b-a', system_verdict: 'sample', owner_decision: 'sample_check' },
        { form_id: 'f-scope-b', batch_id: 'b-b', system_verdict: 'sample', owner_decision: 'sample_check' },
      ],
    }));
    assert.notEqual((await runCliMem(['calibration-track', '--db', dbPath, '--input', fScope, '--confirm-owner', '--form', 'f-scope-a', '--batch-id', 'b-a'])).code, 0);
    const fMalformed = join(dir, 'malformed.json');
    writeFileSync(fMalformed, JSON.stringify({ records: [{ form_id: 'f-ok', system_verdict: 'sample' }, 'not-an-object'] }));
    assert.notEqual((await runCliMem(['calibration-track', '--db', dbPath, '--input', fMalformed])).code, 0);
  });
});

function makeBatchPoll({ dbPath, credPath, ledgerOpts }, clientOptions, ...dbFlags) {
  const hooks = { testLedgerOptions: ledgerOpts, openAiClientOptions: { testMode: true, ...clientOptions } };
  return (...flags) => runCliMem([
    'openai-batch-poll', '--db', dbPath, ...dbFlags, '--credential-file', credPath, ...flags,
  ], hooks);
}

function batchResponse(id, input_file_id, details) {
  return makeJsonResponse(200, { id, object: 'batch', endpoint: '/v1/responses', input_file_id, ...details });
}

// A single provider job. Record every method and path, including failed requests.
const BATCH_POSTS = ['POST /v1/files', 'POST /v1/batches'];

function makeBatchJob(db, label, reply, ...dbFlags) {
  const id = 'batch_' + label + '_1';
  const inputFile = 'file_' + label + '_in';
  const outputFile = 'file_' + label + '_out';
  const errorFile = 'file_' + label + '_err';
  const calls = [];
  const fetchImpl = (url, { method, body }) => {
    const route = method + ' ' + new URL(url).pathname;
    calls.push(route);
    switch (route) {
      case 'POST /v1/files':
        return makeJsonResponse(200, { id: inputFile, object: 'file', purpose: 'batch' });
      case 'POST /v1/batches': {
        const request = JSON.parse(body);
        assert.equal(request.input_file_id, inputFile);
        assert.equal(request.endpoint, '/v1/responses');
        if (reply.disconnect) throw new Error('ECONNRESET after batch creation');
        return batchResponse(id, inputFile, { status: reply.onSubmit ?? 'validating' });
      }
      case 'GET /v1/batches/' + id:
        return batchResponse(id, inputFile, {
          status: reply.status ?? 'completed', request_counts: reply.counts,
          output_file_id: reply.output && outputFile, error_file_id: reply.errors && errorFile,
        });
      case 'GET /v1/files/' + outputFile + '/content':
        return makeJsonResponse(200, reply.output.join('\n') + '\n');
      case 'GET /v1/files/' + errorFile + '/content':
        return makeJsonResponse(200, reply.errors.join('\n') + '\n');
      default:
        throw new Error('Unexpected request ' + route);
    }
  };
  const poll = makeBatchPoll(db, { fetchImpl, baseUrl: 'https://api.openai.com' }, ...dbFlags);
  return { id, inputFile, poll, calls };
}

function writeBatchRequests(dir, name, entries, max_output_tokens) {
  const file = join(dir, name + '.jsonl');
  const lines = entries.map(([custom_id, input]) => JSON.stringify({
    custom_id, method: 'POST', url: '/v1/responses',
    body: { model: 'gpt-6.1-terra', input, max_output_tokens },
  }));
  writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

async function submitAndDownload({ id, poll }, file) {
  const submitted = await poll('--submit-jsonl', file);
  assert.equal(submitted.code, 0, submitted.stderr);
  const download = () => poll('--batch-id', id, '--download-output');
  const first = await download();
  return {
    attempt: JSON.parse(submitted.stdout).attempt_id,
    code: first.code, report: JSON.parse(first.stdout), download,
  };
}

function purchaseAnswer(query, main = query) {
  return {
    contract: 'MainPurchaseEntrySelector', entry_scope: 'direct',
    main_entries: [main], long_tail_opportunistic_terms: [], excluded_brand_terms: [],
    market_search_terms: [query], selection_reason: 'Observed traffic.',
  };
}

test('Batch A3.1: real CLI openai-batch-build -> openai-batch-poll submit -> GET recovery -> out-of-order custom_id alignment', async () => {
  await withTempDirAsync('batch-a3-cli-e2e-', async dir => {
    const db = makeActivatedTestBudgetDb(dir);
    const itemsPath = join(dir, 'items.json');
    const jsonlPath = join(dir, 'batch.jsonl');
    const submitOutPath = join(dir, 'submit-out.json');

    const input = (id, term) => ({ custom_id: id, input: { form_id: id, source_channel: 'reddit',
      reverse_receipts: [{ provider: 'sif', receipt_ref: id, terms: [{ query: term }] }] } });
    writeFileSync(itemsPath, JSON.stringify({ items: [
      input('lead-alpha', 'wood paint rack'), input('lead-beta', 'bamboo drawer tray'),
    ] }));

    const builtMeta = await cliJson([
      'openai-batch-build',
      '--task', 'main-purchase-entry',
      '--input', itemsPath,
      '--output', jsonlPath,
    ]);
    assert.equal(builtMeta.line_count, 2);
    assert.deepEqual(builtMeta.custom_ids, ['lead-alpha', 'lead-beta']);

    const reply = { status: 'in_progress', counts: { total: 2, completed: 1, failed: 0 } };
    const { id, inputFile, poll, calls } = makeBatchJob(db, 'syn', reply);
    const getBatch = 'GET /v1/batches/' + id;

    const submitRes = await poll('--submit-jsonl', jsonlPath, '--output', submitOutPath);
    assert.equal(submitRes.code, 0, submitRes.stderr);
    assert.deepEqual(calls, BATCH_POSTS);
    const submitPayload = JSON.parse(readFileSync(submitOutPath, 'utf8'));
    assert.equal(submitPayload.mode, 'submitted');
    assert.equal(submitPayload.input_file_id, inputFile);
    assert.equal(submitPayload.file_id, inputFile);
    assert.equal(submitPayload.batch_id, id);
    assert.equal(submitPayload.batch_status, 'validating');
    assert.equal(submitPayload.request_count, 2);
    assert.ok(submitPayload.attempt_id);
    assert.equal(submitPayload.receipt.provider_response_id, id);

    const retrySubmitRes = await poll('--submit-jsonl', jsonlPath);
    assert.equal(retrySubmitRes.code, 2, 'An active attempt is still pending');
    assert.deepEqual(calls, [...BATCH_POSTS, getBatch], 'A repeated submission may only poll');
    const retrySubmitPayload = JSON.parse(retrySubmitRes.stdout);
    assert.equal(retrySubmitPayload.mode, 'recovered_existing_batch');
    assert.equal(retrySubmitPayload.batch_id, id);
    assert.equal(retrySubmitPayload.batch_status, 'in_progress');
    assert.equal(retrySubmitPayload.fenced, true);

    reply.status = 'completed';
    reply.counts = { total: 2, completed: 2, failed: 0 };
    reply.errors = null;
    reply.output = [
      makeBatchOutputLine('lead-beta', JSON.stringify(purchaseAnswer('bamboo drawer tray'))),
      makeBatchOutputLine('lead-alpha', JSON.stringify(purchaseAnswer('wood paint rack'))),
    ];
    const pollRes = await poll('--batch-id', id, '--download-output');
    assert.equal(pollRes.code, 0, pollRes.stderr);
    assert.deepEqual(calls, [...BATCH_POSTS, getBatch, getBatch, 'GET /v1/files/file_syn_out/content']);
    const pollPayload = JSON.parse(pollRes.stdout);
    assert.equal(pollPayload.mode, 'polled');
    assert.equal(pollPayload.batch_id, id);
    assert.equal(pollPayload.batch_status, 'completed');
    assert.equal(pollPayload.parsed_output_count, 2);
    assert.equal(pollPayload.parsed_output.total_lines, 2);
    assert.deepEqual(
      pollPayload.reconciliation.items.map(i => i.custom_id),
      ['lead-alpha', 'lead-beta'],
      'Out-of-order Batch responses must align to submitted manifest custom_id order',
    );
    assert.match(pollPayload.reconciliation.by_custom_id['lead-alpha'].output_text, /wood paint rack/);
    assert.match(pollPayload.reconciliation.by_custom_id['lead-beta'].output_text, /bamboo drawer tray/);
    assert.deepEqual(pollPayload.reconciliation.by_custom_id['lead-beta'].workflow_result.main_entries, ['bamboo drawer tray']);
    assert.equal(pollPayload.receipt.status, 'completed');
    assert.ok(pollPayload.receipt.usage_cost_micros > 0);

    const settledPoll = await poll('--batch-id', id);
    assert.equal(settledPoll.code, 0, settledPoll.stderr);
    assert.equal(JSON.parse(settledPoll.stdout).already_settled, true);
  });
});

test('workflow Batch verifies quotes and reverse terms after the build files move', async () => {
  const main = { form_id: 'synthetic-tray', source_channel: 'reddit',
    reverse_receipts: [{ provider: 'sif', receipt_ref: 'synthetic:terms', terms: [{ query: 'desk tray' }] }] };
  const peers = [{ asin: 'B0SYNTH001', price_usd: 40 }];
  const market = { form_id: main.form_id, buyer_task: 'organize a desk', peers,
    spiral_watch: [{ asin: 'B0SYNTH002', list_price_usd: 32, watch_reasons: ['young_heavy_coupon_outlier'] }] };
  const rawAddress = 'fixture' + '@example.invalid';
  for (const [task, input, answer, immediate, usable = false] of [
    ['main-purchase-entry', { ...main, buyer_task: 'Contact ' + rawAddress }, purchaseAnswer('desk tray'), false, true],
    ['main-purchase-entry', main, purchaseAnswer('desk tray', 'invented drawer keyword'), false],
    ['main-purchase-entry', main, purchaseAnswer('desk tray', 'invented drawer keyword'), true],
    ['market-observation', market, { schema_version: 1, contract: 'MarketObservationJudge', form_id: main.form_id,
      market_summary_zh: '仅记录第一款。', peer_observations: [{ asin: peers[0].asin, mandatory_facts: {
        keepa_90d_trend: null, coupon_status: null, review_curve_change: null, key_appearance_and_dims: null,
      }, qualitative_judgment: { bucket: 'primary_comparable', include_in_primary_band: true,
        keep_in_observation_bar: false, confirmed_abnormal_review_manipulation: false, reason_zh: '同款可比。' } }] }, false],
  ]) {
    await withTempDirAsync(async dir => {
      const db = makeActivatedTestBudgetDb(dir);
      const source = join(dir, 'items.json');
      const wire = join(dir, 'requests.jsonl');
      writeFileSync(source, JSON.stringify([{ custom_id: 'item', input }]));
      const built = await runCliMem(['openai-batch-build', '--task', task, '--input', source, '--output', wire]);
      assert.equal(built.code, 0, built.stderr);
      assert.ok(!readFileSync(wire, 'utf8').includes(rawAddress));
      assert.ok(!readFileSync(wire + '.workflow.json', 'utf8').includes(rawAddress));
      const { id, poll, calls } = makeBatchJob(db, 'domain', {
        output: [makeBatchOutputLine('item', JSON.stringify(answer))],
        counts: { total: 1, completed: 1, failed: 0 },
      });
      let result = await poll('--submit-jsonl', wire, ...(immediate ? ['--download-output'] : []));
      if (!immediate) {
        assert.equal(result.code, 0, result.stderr);
        renameSync(source, source + '.moved');
        renameSync(wire, wire + '.moved');
        renameSync(wire + '.workflow.json', wire + '.workflow.moved');
        result = await poll('--batch-id', id, '--download-output');
      }
      assert.equal(result.code === 0, usable, result.stderr || result.stdout);
      const report = JSON.parse(result.stdout);
      const row = report.reconciliation.by_custom_id.item;
      assert.equal(row.usable, usable);
      assert.equal(row.content_status, usable ? 'usable' : 'invalid');
      if (!usable) assert.match(row.domain_validation_error, /verbatim|reverse receipts|without silent deletion/);
      assert.ok(row.usage_cost_micros > 0);
      assert.equal(report.receipt.status, 'completed');
      assert.equal(report.receipt.content_status, row.content_status);
      assert.deepEqual(calls, [...BATCH_POSTS, 'GET /v1/batches/' + id, 'GET /v1/files/file_domain_out/content']);
    });
  }
});

async function withPurchaseBatch(check, { rejectFirstUpload = false } = {}) {
  await withTempDirAsync(async dir => {
    const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
    const ledger = openOpenAiBudgetLedger(dbPath, ledgerOpts);
    const task = 'main-purchase-entry';
    const input = { form_id: 'synthetic-tray', spec_version: 1, source_channel: 'reddit', reverse_receipts: [
      { provider: 'sif', receipt_ref: 'synthetic:reverse', terms: [{ query: 'desk tray' }] }] };
    const payload = purchaseAnswer('desk tray');
    const source = join(dir, 'input.json');
    const wire = join(dir, 'batch.jsonl');
    const manifest = wire + '.workflow.json';
    const calls = [];
    let uploads = 0;
    const fetchImpl = (url, init) => {
      const path = new URL(url).pathname;
      calls.push([init.method, path]);
      if (path === '/v1/responses') return makeJsonResponse(200,
        JSON.parse(makeBatchOutputLine('line', JSON.stringify(payload))).response.body);
      if (path === '/v1/files') {
        uploads++;
        if (rejectFirstUpload && uploads === 1) return makeJsonResponse(400, { error: { message: 'invalid file' } });
        return makeJsonResponse(200, { id: 'file_input_' + uploads, purpose: 'batch' });
      }
      const index = path === '/v1/batches' ? uploads : Number(path.match(/_(\d+)/)?.[1]);
      const batch = { id: 'batch_test_' + index, input_file_id: 'file_input_' + index, endpoint: '/v1/responses' };
      if (path === '/v1/batches') return makeJsonResponse(200, { ...batch, status: 'validating' });
      if (path.startsWith('/v1/batches/')) return makeJsonResponse(200, { ...batch, status: 'completed',
        output_file_id: 'file_output_' + index, request_counts: { total: 1, completed: 1, failed: 0 } });
      return makeJsonResponse(200, makeBatchOutputLine('line', JSON.stringify(payload)) + '\n');
    };
    const hooks = { testLedgerOptions: ledgerOpts, openAiClientOptions: { testMode: true, fetchImpl } };
    const live = (command, ...args) =>
      runCliMem([command, '--db', dbPath, '--credential-file', credPath, ...args], hooks);
    const build = async data => {
      writeFileSync(source, JSON.stringify([{ custom_id: 'line', input: data }]));
      const result = await runCliMem(['openai-batch-build', '--task', task, '--input', source, '--output', wire]);
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(readFileSync(wire, 'utf8'));
    };
    try {
      await check({ task, input, payload, source, wire, manifest, calls, build, live, ledger,
        client: new OpenAiClient({ ledger, credentialFile: credPath, ...hooks.openAiClientOptions }) });
    } finally { ledger.close(); }
  });
}

test('Batch reuses an existing single-task receipt and submits distinct versions or hashes independently', async () => {
  await withPurchaseBatch(async ({ task, input, source, wire, calls, build, live }) => {
    writeFileSync(source, JSON.stringify(input));
    const single = await live('openai-task', '--task', task, '--input', source, '--output', source + '.result');
    assert.equal(single.code, 0, single.stderr || single.stdout);
    const submit = async data => {
      await build(data);
      const result = await live('openai-batch-poll', '--submit-jsonl', wire, '--download-output');
      assert.equal(result.code, 0, result.stderr || result.stdout);
      return JSON.parse(result.stdout);
    };
    assert.equal((await submit(input)).reused_from_ledger, true);
    assert.deepEqual(calls.map(([method]) => method), ['POST']);
    const second = await submit({ ...input, spec_version: 2, spec_sha256: 'a'.repeat(64) });
    const third = await submit({ ...input, spec_version: 2, spec_sha256: 'b'.repeat(64) });
    assert.notEqual(second.batch_id, third.batch_id);
    assert.equal((await submit({ ...input, spec_version: 2, spec_sha256: 'a'.repeat(64) })).batch_id, second.batch_id);
    assert.equal(calls.filter(([method]) => method === 'POST').length, 5);
  });
});

test('rebuilt source manifests recover legacy Batch attempts through either polling entry point', async () => {
  for (const standalone of [false, true]) {
    await withPurchaseBatch(async ({ input, wire, manifest, calls, build, live, client, ledger, payload }) => {
      const request = await build(input);
      const legacy = 'cli-batch-' + sha256Hex(canonicalJson(['openai-default', '/v1/responses',
        sha256Hex(readFileSync(wire))]));
      const old = await client.submitBatch({ requests: [request] }, { logicalRequestId: legacy });
      const before = calls.length;
      let settledCost;
      if (standalone) {
        const detached = await client.retrieveBatch(old.batch_id, { downloadOutput: true });
        assert.equal(detached.reconciliation.by_custom_id.line.content_status, 'invalid');
        settledCost = ledger.getAttemptById(old.attempt_id).usage_cost_micros;
      }
      const flags = standalone ? ['--batch-id', old.batch_id, '--workflow-manifest', manifest] : ['--submit-jsonl', wire];
      const result = await live('openai-batch-poll', ...flags, '--download-output');
      assert.equal(result.code, 0, result.stderr || result.stdout);
      const receipt = JSON.parse(result.stdout);
      assert.equal(receipt.reconciliation.by_custom_id.line.workflow_result.main_entries[0], payload.main_entries[0]);
      assert.equal(receipt.receipt.content_status, 'usable');
      if (standalone) assert.equal(receipt.receipt.usage_cost_micros, settledCost);
      assert.ok(calls.slice(before).every(([method]) => method === 'GET'));
      const next = await live('openai-batch-poll', '--batch-id', old.batch_id, '--download-output');
      assert.equal(next.code, 0, next.stderr || next.stdout);
      await build({ ...input, spec_version: 2 });
      const upgraded = await live('openai-batch-poll', '--submit-jsonl', wire);
      assert.equal(upgraded.code, 0, upgraded.stderr || upgraded.stdout);
      assert.notEqual(JSON.parse(upgraded.stdout).batch_id, old.batch_id);
    });
  }
});

test('generic programmatic Batch output does not acquire a workflow contract from its text', async () => {
  await withPurchaseBatch(async ({ client }) => {
    const job = await client.submitBatch({ requests: [{ custom_id: 'line', body: {
      model: 'gpt-6.1-terra', input: 'Return a sample JSON object.', max_output_tokens: 4096,
    } }] });
    const result = await client.retrieveBatch(job.batch_id, { attemptId: job.attempt_id, downloadOutput: true });
    assert.equal(result.reconciliation.by_custom_id.line.usable, true);
  });
});

test('an operator can bind the original hashed spec to an explicit legacy Batch only once', async () => {
  await withPurchaseBatch(async ({ input, manifest, calls, build, live, client, ledger }) => {
    const original = { ...input, spec_version: 2, spec_sha256: 'a'.repeat(64) };
    const request = await build(original);
    const submitted = await client.submitBatch({ requests: [request] });
    const recover = () => live('openai-batch-poll', '--batch-id', submitted.batch_id,
      '--workflow-manifest', manifest, '--download-output');
    const restored = await recover();
    assert.equal(restored.code, 0, restored.stderr || restored.stdout);
    assert.equal(ledger.getAttemptById(submitted.attempt_id).batch_manifest.line_specs.line.workflow_context.input.spec_sha256,
      original.spec_sha256);
    await build({ ...original, spec_sha256: 'b'.repeat(64) });
    assert.notEqual((await recover()).code, 0);
    assert.equal(calls.filter(([method]) => method === 'POST').length, 2);
  });
});

test('a confirmed zero-charge upload failure leaves its workflow lines eligible for a new batch', async () => {
  await withPurchaseBatch(async ({ input, wire, build, live, calls }) => {
    await build(input);
    const submit = () => live('openai-batch-poll', '--submit-jsonl', wire);
    assert.notEqual((await submit()).code, 0);
    const retry = await submit();
    assert.equal(retry.code, 0, retry.stdout || retry.stderr);
    assert.equal(calls.filter(([, path]) => path === '/v1/batches').length, 1);
  }, { rejectFirstUpload: true });
});

test('repeating a programmatic workflow Batch resumes its reserved scope with no second POST', async () => {
  await withPurchaseBatch(async ({ task, input, calls, build, client }) => {
    const request = await build(input);
    const params = { requests: [{ ...request, workflow_context: { task, input } }] };
    const first = await client.submitBatch(params);
    const resumed = await client.submitBatch(params, { downloadOutput: true });
    assert.equal(resumed.batch_id, first.batch_id);
    assert.equal(resumed.reconciliation.by_custom_id.line.usable, true);
    assert.equal((await client.submitBatch(params)).already_settled, true);
    assert.deepEqual(calls.map(([method]) => method), ['POST', 'POST', 'GET', 'GET']);
  });
});

test('a mixed Batch uploads only missing work and preserves the local line on standalone polling', async () => {
  await withPurchaseBatch(async ({ task, input, source, wire, manifest, calls, live, ledger }) => {
    writeFileSync(source, JSON.stringify(input));
    const single = await live('openai-task', '--task', task, '--input', source, '--output', source + '.result');
    assert.equal(single.code, 0, single.stderr);
    writeFileSync(source, JSON.stringify([{ custom_id: 'cached', input }, { custom_id: 'line', input: { ...input, spec_version: 2 } }]));
    const built = await runCliMem(['openai-batch-build', '--task', task, '--input', source, '--output', wire]);
    assert.equal(built.code, 0, built.stderr);
    const submit = await live('openai-batch-poll', '--submit-jsonl', wire);
    assert.equal(submit.code, 0, submit.stderr);
    const { batch_id, attempt_id } = JSON.parse(submit.stdout);
    assert.deepEqual(ledger.getAttemptById(attempt_id).batch_manifest.custom_ids, ['line']);
    for (const flags of [['--batch-id', batch_id], ['--submit-jsonl', wire]]) {
      const readback = await live('openai-batch-poll', ...flags, '--download-output');
      assert.equal(readback.code, 0, readback.stderr || readback.stdout);
      const result = JSON.parse(readback.stdout);
      assert.equal(result.reused_workflow_lines.cached.usage_cost_micros, 0);
      assert.equal(result.reconciliation.by_custom_id.line.usable, true);
      const remoteId = result.reconciliation.by_custom_id.line.workflow_request_id;
      assert.equal(remoteId, ledger.getAttemptById(attempt_id).batch_manifest.line_specs.line.workflow_context.logical_request_id);
      assert.notEqual(remoteId, result.reused_workflow_lines.cached.workflow_request_id);
    }
    assert.equal(calls.filter(([method]) => method === 'POST').length, 3);
    const swapped = JSON.parse(readFileSync(manifest, 'utf8'));
    swapped.items[0].input.spec_version = 3;
    writeFileSync(manifest, JSON.stringify(swapped));
    const wrong = await live('openai-batch-poll', '--batch-id', batch_id, '--workflow-manifest', manifest, '--download-output');
    assert.notEqual(wrong.code, 0, 'A cached Batch line cannot be rebound to another specification.');
  });
});

test('the Batch sidecar and SQLite retain the same scrubbed source used to validate literal output', async () => {
  await withPurchaseBatch(async ({ task, input, manifest, build, client, ledger }) => {
    const address = 'fixture' + '@' + 'example.invalid';
    const data = { ...input, buyer_task: 'Contact ' + address, private_note: address };
    const request = await build(data);
    const sidecar = readFileSync(manifest, 'utf8');
    assert.ok(!sidecar.includes(address));
    assert.ok(JSON.stringify(request.body).includes('[REDACTED_EMAIL]'));
    const job = await client.submitBatch({ requests: [{ ...request, workflow_context: { task, input: data } }] });
    const stored = ledger.getAttemptById(job.attempt_id).batch_manifest;
    assert.ok(!JSON.stringify(stored).includes(address));
    assert.equal(stored.line_specs.line.workflow_context.input.buyer_task, JSON.parse(sidecar).items[0].input.buyer_task);
    const cleanBody = buildWorkflowTaskRequest(task, input);
    await assert.rejects(client.submitBatch({ requests: [{ custom_id: 'secret', body: cleanBody,
      workflow_context: { task, input: { ...input, notes: 'sk-' + 'syntheticsecret'.repeat(4) } } }] }));
  });
});

test('detached or cross-wired workflow Batch inputs fail before the first upload', async () => {
  await withTempDirAsync(async dir => {
    const db = makeActivatedTestBudgetDb(dir);
    const source = join(dir, 'sources.json');
    const wire = join(dir, 'terms.jsonl');
    const manifest = wire + '.workflow.json';
    const input = { form_id: 'synthetic-tray', source_channel: 'reddit', reverse_receipts: [
      { provider: 'sif', receipt_ref: 'synthetic:original', terms: [{ query: 'small tray' }] }] };
    writeFileSync(source, JSON.stringify([{ custom_id: 'lead', input }]));
    assert.equal((await runCliMem(['openai-batch-build', '--task', 'main-purchase-entry',
      '--input', source, '--output', wire])).code, 0);
    assert.equal(Object.keys(JSON.parse(readFileSync(wire))).includes('workflow_context'), false);
    renameSync(manifest, manifest + '.original');
    let networkCalls = 0;
    const poll = makeBatchPoll(db, {
      fetchImpl() { networkCalls++; throw new Error('unexpected upload'); },
    });
    const submit = () => poll('--submit-jsonl', wire);
    assert.notEqual((await submit()).code, 0);
    const swapped = JSON.parse(readFileSync(manifest + '.original'));
    swapped.items[0].input.reverse_receipts[0].terms[0].query = 'unrelated';
    writeFileSync(manifest, JSON.stringify(swapped));
    assert.notEqual((await submit()).code, 0);
    assert.equal(networkCalls, 0);
  });
});

test('Batch A3.1b: partial success + error_file_id reconciliation, expired partial output, and unknown submission 0-duplicate-POST guard', async () => {
  await withTempDirAsync('batch-a3-partial-', async dir => {
    const db = makeActivatedTestBudgetDb(dir);

    const writeBatch = (name, ids) => writeBatchRequests(dir, name, ids.map(id => [id, 'Synthetic task for ' + id]));
    async function reconcile(name, ids, reply) {
      const result = await submitAndDownload(makeBatchJob(db, name, reply), writeBatch(name, ids));
      assert.equal(result.code, 2, name + ' batch with unresolved cost stays fenced');
      const batch = result.report;
      assert.equal(batch.parsed_error_count, 1);
      assert.ok(batch.reconciliation.known_usage_cost_micros > 0);
      assert.equal(batch.reconciliation.has_unknown_usage, true);
      assert.equal(batch.fenced, true);
      assert.equal(batch.receipt.status, 'pending_recovery');
      return batch;
    }

    // One failed line can arrive in a separate file between two successes.
    // Changing the order of those successes must not move the error or change the bill.
    const knownCosts = new Set();
    for (const order of [[3, 1], [1, 3]]) {
      const name = 'partial' + order[0];
      const ids = [1, 2, 3].map(n => name + '-' + n);
      const batch = await reconcile(name, ids, {
        counts: { total: 3, completed: 2, failed: 1 },
        output: order.map(n => makeBatchOutputLine(ids[n - 1], 'ok-' + n)),
        errors: [makeBatchErrorLine(ids[1], 'Upstream rate limit')],
      });
      const { items, by_custom_id: byId, partial_success, known_usage_cost_micros } = batch.reconciliation;
      assert.equal(batch.parsed_output_count, 2);
      assert.equal(partial_success, true);
      assert.deepEqual(items.map(row => row.custom_id), ids);
      assert.deepEqual(items, ids.map(id => byId[id]));
      assert.deepEqual(items.map(row => row.source_file), ['output_file', 'error_file', 'output_file']);
      assert.equal(items[0].output_text, 'ok-1');
      assert.match(items[1].error, /Upstream rate limit/);
      assert.equal(items[2].output_text, 'ok-3');
      knownCosts.add(known_usage_cost_micros);
    }
    assert.equal(knownCosts.size, 1);

    const expiredOut = await reconcile('expired', ['exp-1', 'exp-2', 'exp-3'], {
      status: 'expired', counts: { total: 3, completed: 1, failed: 1 },
      output: [makeBatchOutputLine('exp-1', 'ok-exp-1')],
      errors: [makeBatchErrorLine('exp-2', 'Item failed before expiry', 500)],
    });
    assert.equal(expiredOut.batch_status, 'expired');
    assert.equal(expiredOut.parsed_output_count, 1);
    assert.deepEqual(expiredOut.reconciliation.missing_custom_ids, ['exp-3']);
    assert.equal(expiredOut.reconciliation.by_custom_id['exp-1'].usable, true);
    assert.equal(expiredOut.reconciliation.by_custom_id['exp-2'].source_file, 'error_file');
    assert.equal(expiredOut.reconciliation.by_custom_id['exp-3'].status, 'expired');

    const { poll, calls, inputFile } = makeBatchJob(db, 'ambig', { disconnect: true });
    const ambigJsonl = writeBatch('ambig', ['amb-1']);
    const submit = () => poll('--submit-jsonl', ambigJsonl);
    assert.equal((await submit()).code, 2);
    assert.deepEqual(calls, BATCH_POSTS);
    const second = await submit();
    assert.equal(second.code, 2);
    assert.deepEqual(calls, BATCH_POSTS, 'Unknown submission must not repeat either POST');
    const ambigSecondPayload = JSON.parse(second.stdout);
    assert.equal(ambigSecondPayload.mode, 'pending_recovery_blocked');
    assert.equal(ambigSecondPayload.duplicate_post_prevented, true);
    assert.equal(ambigSecondPayload.input_file_id, inputFile);
    assert.equal(ambigSecondPayload.batch_id, null);
    assert.equal(ambigSecondPayload.receipt.status, 'pending_recovery');
  });
});


test('Batch A3.4: Round 1 Batch CLI/Client regressions (#1-#5, #10-#12)', async () => {
  await withTempDirAsync('batch-a3-r1-cli-', async dir => {
    const writeRequests = (name, entries) => writeBatchRequests(dir, name, entries, 4096);

    {
      const db = makeActivatedTestBudgetDb(dir, 'pii.sqlite');
      const emailJsonl = writeRequests('email-in', [['pii-1', 'Contact vendor at alice.vendor@example-supplier.com for quote']]);
      let netCalls = 0;
      const pollBlocked = makeBatchPoll(db, {
        fetchImpl: async () => { netCalls += 1; return makeJsonResponse(200, {}); },
      }, '--budget-db', db.dbPath);
      const blockedRes = await pollBlocked('--submit-jsonl', emailJsonl);
      assert.notEqual(blockedRes.code, 0, 'Outgoing raw email must be blocked');
      assert.equal(netCalls, 0, 'Outgoing raw email must fail before any network POST');

      const cleanJsonl = writeRequests('pii-clean', [['pii-out-1', 'Summarize wooden desktop rack specs']]);
      const { id, poll } = makeBatchJob(db, 'pii', {
        onSubmit: 'in_progress', counts: { total: 1, completed: 1, failed: 0 },
        output: [makeBatchOutputLine('pii-out-1', 'Supplier contact: bob.factory@example-mail.org')],
      }, '--budget-db', db.dbPath);
      const subPii = await poll('--submit-jsonl', cleanJsonl);
      assert.equal(subPii.code, 0, subPii.stderr);
      const pollPii = await poll('--batch-id', id, '--download-output');
      assert.equal(pollPii.code, 0, pollPii.stderr);
      assert.equal(pollPii.stdout.includes('bob.factory@example-mail.org'), false, 'Polled output must redact raw email');
      assert.match(pollPii.stdout, /\[REDACTED_EMAIL\]/);
    }

    {
      const db = makeActivatedTestBudgetDb(dir, 'order-rec.sqlite');
      const entries = [['cid-1', 'Item one'], ['cid-2', 'Item two']];
      const { id, poll, calls } = makeBatchJob(db, 'rec', {
        disconnect: true,
        counts: { total: 2, completed: 2, failed: 0 },
        output: [makeBatchOutputLine('cid-1', '{"ok":1}'), makeBatchOutputLine('cid-2', '{"ok":2}')],
      }, '--budget-db', db.dbPath);
      const first = await poll('--submit-jsonl', writeRequests('a', entries));
      assert.notEqual(first.code, 0);
      assert.deepEqual(calls, BATCH_POSTS);
      const swapped = await poll('--submit-jsonl', writeRequests('b', entries.toReversed()));
      assert.notEqual(swapped.code, 0);
      assert.deepEqual(calls, BATCH_POSTS, 'Swapping JSONL order must not trigger another POST');
      const { attempt_id: origAttemptId, duplicate_post_prevented } = JSON.parse(swapped.stdout);
      assert.equal(duplicate_post_prevented, true);

      const wrongJob = makeBatchPoll(db, {
        fetchImpl: (url, init) => {
          assert.equal(init.method, 'GET');
          assert.equal(new URL(url).pathname, '/v1/batches/batch_wrong_file');
          return batchResponse('batch_wrong_file', 'file_other_999', {
            status: 'completed', output_file_id: 'file_rec_out',
            request_counts: { total: 2, completed: 2, failed: 0 },
          });
        },
      }, '--budget-db', db.dbPath);
      const wrongBind = await wrongJob('--batch-id', 'batch_wrong_file', '--attempt', origAttemptId, '--download-output');
      assert.notEqual(wrongBind.code, 0, 'Mismatched input_file_id must refuse to bind onto pending_recovery attempt');

      assert.match(wrongBind.stderr + wrongBind.stdout, /BATCH_MANIFEST_MISMATCH|refusing to bind/);
      const recPoll = await poll('--batch-id', id, '--download-output');
      assert.equal(recPoll.code, 0, recPoll.stderr);
      const recJson = JSON.parse(recPoll.stdout);
      assert.equal(recJson.attempt_id, origAttemptId);
      assert.equal(recJson.receipt.status, 'completed');
      assert.ok(recJson.receipt.usage_cost_micros > 0);
      const ledgerCheck = openOpenAiBudgetLedger(db.dbPath, db.ledgerOpts);
      try {
        const row = ledgerCheck.getAttemptById(origAttemptId);
        assert.equal(row.provider_response_id, id);
        assert.equal(row.status, 'completed');
        assert.ok(row.usage_cost_micros > 0);
      } finally {
        ledgerCheck.close();
      }
    }

    {
      const db = makeActivatedTestBudgetDb(dir, 'retry403.sqlite');
      const jPath = writeRequests('retry403', [['r403-1', 'Retry after 403 test']]);
      let allowUpload = false;
      let batchPosts = 0;
      const poll = makeBatchPoll(db, {
        fetchImpl: async (url, init = {}) => {
          const m = String(init.method || 'GET').toUpperCase();
          if (m === 'POST' && url.endsWith('/v1/files')) {
            if (!allowUpload) return makeJsonResponse(403, { error: { message: 'Forbidden upload' } });
            return makeJsonResponse(200, { id: 'file_403_ok' });
          }
          if (m === 'POST' && url.endsWith('/v1/batches')) {
            batchPosts += 1;
            return makeJsonResponse(200, { id: 'batch_403_ok', status: 'in_progress', endpoint: '/v1/responses', input_file_id: 'file_403_ok' });
          }
          throw new Error(`Unexpected ${m} ${url}`);
        },
      }, '--budget-db', db.dbPath);
      const rejectedRun = await poll('--submit-jsonl', jPath);
      assert.notEqual(rejectedRun.code, 0);
      assert.equal(batchPosts, 0);

      allowUpload = true;
      const retriedRun = await poll('--submit-jsonl', jPath);
      assert.equal(retriedRun.code, 0, retriedRun.stderr);
      assert.equal(batchPosts, 1);
      assert.equal(JSON.parse(retriedRun.stdout).batch_id, 'batch_403_ok');
    }

    {
      const db = makeActivatedTestBudgetDb(dir, 'reconcile-edges.sqlite');

      function reconcile(label, entries, reply) {
        const job = makeBatchJob(db, label, { onSubmit: 'in_progress', ...reply }, '--budget-db', db.dbPath);
        return submitAndDownload(job, writeRequests(label, entries));
      }

      function billedError(id, custom_id, message, input_tokens, output_tokens) {
        return JSON.stringify({
          id, custom_id, error: null,
          response: {
            status_code: 500,
            body: { status: 'failed', model: 'gpt-6.1-terra', error: { message }, usage: { input_tokens, output_tokens } },
          },
        });
      }

      const { attempt: dupAttemptId, report: dupPollJson } = await reconcile('dup', [['dup-1', 'Single item duplicated']], {
        counts: { total: 1, completed: 1, failed: 1 },
        output: [makeBatchOutputLine('dup-1', '{"ok":true}', { inputTokens: 1000, outputTokens: 200 })],
        errors: [billedError('br_dup_err', 'dup-1', 'Internal error', 1000, 200)],
      });
      assert.deepEqual(dupPollJson.reconciliation.duplicate_custom_ids, ['dup-1']);
      assert.equal(dupPollJson.known_usage_cost_micros, 0, 'Conflicted duplicate item must not inflate known_usage_cost_micros');
      assert.equal(dupPollJson.has_unknown_usage, true);
      const dupLedger = openOpenAiBudgetLedger(db.dbPath, db.ledgerOpts);
      try {
        const settled = dupLedger.reconcileAttempt(dupAttemptId, {
          accountScope: 'openai-default',
          status: 'completed',
          usageCostMicros: 1750,
          note: 'Verified single charge for duplicate custom_id',
        });
        assert.equal(settled.status, 'completed');
        assert.equal(settled.usage_cost_micros, 1750);
      } finally {
        dupLedger.close();
      }

      const { report: corJson } = await reconcile('cor', [['cor-ok', 'Item A'], ['cor-bad', 'Item B']], {
        counts: { total: 2, completed: 1, failed: 1 },
        output: [makeBatchOutputLine('cor-ok', '{"delivered":true}')],
        errors: ['NOT_VALID_JSON'],
      });
      assert.equal(corJson.parsed_output_count, 1, 'Valid output_file item must still be delivered');
      assert.ok(corJson.error_file_error, 'error_file_error must be surfaced');
      assert.equal(corJson.has_unknown_usage, true);
      assert.ok(corJson.known_usage_cost_micros > 0);
      assert.ok(corJson.receipt.provisional_usage_cost_micros > 0);

      const known = await reconcile('ke', [['ke-ok', 'Good item'], ['ke-err', 'Known-usage error item']], {
        counts: { total: 2, completed: 1, failed: 1 },
        output: [makeBatchOutputLine('ke-ok', '{"ok":1}')],
        errors: [billedError('br_ke_err', 'ke-err', 'Server fault', 100, 10)],
      });
      assert.equal(known.code, 0);
      assert.equal(known.report.receipt.status, 'completed', 'Known-cost terminal errors settle');
      assert.equal(known.report.has_unknown_usage, false);
      const kePoll2 = await known.download();
      assert.equal(kePoll2.code, 0, 'Re-downloading settled batch with error_file_id must succeed without digest mismatch');
      assert.equal(JSON.parse(kePoll2.stdout).already_settled, true);

      const refusal = JSON.parse(makeBatchOutputLine('ref-no', '', { inputTokens: 100, outputTokens: 20 }));
      refusal.id = 'br_ref_no';
      refusal.response.body.id = 'resp_ref_no';
      refusal.response.body.output[0].content = [{ type: 'refusal', refusal: 'Cannot comply.' }];
      const { report: refJson } = await reconcile('ref', [['ref-ok', 'Normal item'], ['ref-no', 'Refused item']], {
        counts: { total: 2, completed: 2, failed: 0 },
        output: [makeBatchOutputLine('ref-ok', '{"ok":true}'), JSON.stringify(refusal)],
      });
      assert.equal(refJson.reconciliation.succeeded_count, 1);
      assert.equal(refJson.reconciliation.failed_count, 1, 'Refusal must be counted in failed_count');
      assert.equal(refJson.reconciliation.partial_success, true, 'Refusal must set partial_success=true');

      const pollFailed = makeBatchPoll(db, {
        fetchImpl: async (url, init) => {
          assert.equal(init.method, 'GET');
          assert.ok(url.includes('/v1/batches/batch_errdata_1'));
          return batchResponse('batch_errdata_1', 'file_errdata_in', {
            status: 'failed',
            errors: { data: [{ code: 'invalid_json_line', message: 'Line 1 invalid schema' }] },
          });
        },
      }, '--budget-db', db.dbPath);
      const errDataPoll = await pollFailed('--batch-id', 'batch_errdata_1', '--download-output');
      const errDataJson = JSON.parse(errDataPoll.stdout);
      assert.equal(errDataJson.batch_errors[0].code, 'invalid_json_line');
    }
  });
});

test('single-product applies the current review to the export and rejects price changes under the same quote ID', async () => {
  await withTempDirAsync('single-product-quote-', async dir => {
    const cliDbPath = join(dir, 'single-prod.sqlite');
    const reportDir = join(dir, 'single-report');
    const specPath = join(dir, 'single-spec.json');
    const conflictSpecPath = join(dir, 'single-spec-conflict.json');
    const profilePath = join(dir, 'profile.json');
    writeFileSync(profilePath, JSON.stringify(r59Profile));
    await runCliMem(['init', '--db', cliDbPath]);

    const stPre = openSelectionStore(cliDbPath);
    let entry, form;
    try {
      entry = investigation(stPre, dir, 'form-sp-a3');
      form = stPre.getCandidateForm(entry.form.form_id);
      entry.step5_receipts = deepReceipts(form);
    } finally {
      stPre.close();
    }
    const subject = entry.candidate.screening.reference_price_usd.target_variant_asin;
    const ruling = await reviewed(form, dir, subject, 'excluded', { entry, findingKind: 'missing_accessory' });
    entry.gate4_receipt = ruling.envelope;
    entry.evidence_review_packet = ruling.packet;
    const origin = { as_of_date: day, receipt_store_dir: '.', candidates: [entry] };
    writeFileSync(specPath, JSON.stringify(origin));
    const hooks = { allowTestDoubleReceipt: true, allowTestDoubleReceipts: true };
    const spRes = await cliJson(['single-product', '--db', cliDbPath, '--input', specPath, '--profile', profilePath,
      '--report-dir', reportDir], hooks);
    const exportedResult = JSON.parse(readFileSync(join(reportDir, 'result.json'), 'utf8'));
    assert.equal(spRes.summary.qualifying, 0, JSON.stringify({ review: ruling.envelope.review?.subjects,
      qualification: exportedResult.candidates[0].qualification }));
    assert.equal(exportedResult.candidates[0].qualification.counts_toward_target, false);
    const base = entry.quotes_1688[0];
    const changed = { ...base, unit_price_cny: 42, goods_cny_total: 4200,
      sku_lines: base.sku_lines.map(line => ({ ...line, unit_price_cny: 42 })) };
    entry.quotes_1688[0] = bindQuoteEvidence(changed, form, { baseDir: dir });
    writeFileSync(conflictSpecPath, JSON.stringify(origin));
    const conflictRes = await runCliMem(['single-product', '--db', cliDbPath, '--input', conflictSpecPath, '--profile', profilePath], hooks);
    assert.notEqual(conflictRes.code, 0, 'Conflicting price under same quote_id must fail instead of silently reusing old quote');
  });
});

test('Step 3.1: profit-check & rate-lookup stateless CLI entrypoints verify 2027 off-peak profit, <=10mm rescue, and official rate lookup/persistence', async () => {
  await withTempDirAsync('r59-step3-stateless-', async dir => {
    const profitSpecPath = join(dir, 'profit-spec.json');
    const profitOutPath = join(dir, 'profit-out.json');
    writeFileSync(profitSpecPath, JSON.stringify({
      price_usd: 42.99,
      pkg: { length_in: 16.0, width_in: 12.0, height_in: 8.20, weight_lb: 3.5 },
      goods_cny_per_unit: 92.0,
      domestic_freight_cny_per_unit: 3.0,
      fx_cny_per_usd: 7.20,
      headhaul_usd: 3.10,
      fee_category: 'Home and Kitchen',
      refund_fraction: 0.04,
      collection_rate: 0.006,
    }, null, 2));
    const parsedProfit = await cliJson(['profit-check', '--input', profitSpecPath, '--output', profitOutPath]);
    assert.equal(parsedProfit.healthcheck.window.unpublished_2027_q4_peak_note, '2027 Q4 旺季费率待亚马逊公布');
    assert.equal(parsedProfit.healthcheck.window.q4_peak_margin, null);
    assert.equal(parsedProfit.healthcheck.advisory_gate1a_cap.advisory_only_never_pre_kills, true);
    assert.ok(Number.isFinite(parsedProfit.healthcheck.forward_breakeven_30pct.feasible_min_price_usd));
    assert.ok(Number.isFinite(parsedProfit.healthcheck.realized_2027_off_peak.margin));

    const dirLookupPath = join(dir, 'lookup-req.json');
    writeFileSync(dirLookupPath, JSON.stringify({
      fee_category: 'Fine Art',
      asin: 'B0SYNART01',
      reason: 'Tiered referral schedule check',
    }, null, 2));
    const rDir = await cliJson(['rate-lookup', '--input', dirLookupPath]);
    assert.equal(rDir.mode, 'lookup_directive');

    const regPath = join(dir, 'register-tiered.json');
    const persistRegPath = join(dir, 'supplemental-rates.json');
    writeFileSync(regPath, JSON.stringify({
      fee_category: 'Fine Art Synthetic Tiered',
      official_source_url: 'https://sellercentral.amazon.com/help/hub/reference/GTG4BAWSY39Z98Z3',
      effective_from: '2027-01-15',
      effective_through: '2027-12-31',
      sp_api_verified: true,
      comparable_asin: 'B0SYNART01',
      referral_schedule: {
        type: 'tiered',
        minimum_fee_usd: 0.30,
        tiers: [
          { up_to_usd: 100, rate: 0.20 },
          { up_to_usd: null, rate: 0.15 },
        ],
      },
      return_threshold_fraction: 0.05,
      test_price_usd: 150,
    }, null, 2));
    const parsedReg = await cliJson(['rate-lookup', '--input', regPath, '--persist-file', persistRegPath]);
    assert.equal(parsedReg.mode, 'verified_rule_registered');
    assert.equal(parsedReg.sample_referral_calculation.referral_fee_usd, 27.50);
    const persistedDisk = JSON.parse(readFileSync(persistRegPath, 'utf8'));
    assert.ok(persistedDisk.rules.fine_art_synthetic_tiered);

    const badUrlPath = join(dir, 'bad-url.json');
    writeFileSync(badUrlPath, JSON.stringify({
      fee_category: 'Fake Blog',
      official_source_url: 'https://random-blog.example.com/fba-rates',
      effective_from: '2027-01-15',
      sp_api_verified: true,
      referral_schedule: { type: 'flat', rate: 0.15 },
    }, null, 2));
    const rBad = await runCliMem(['rate-lookup', '--input', badUrlPath]);
    assert.equal(rBad.code, 2);
  });
});

test('calibration-track records an owner sample decision and recalculates its margin', async () => {
  await withTempDirAsync('r59-step3-workflow-', async dir => {
    const dbPath = join(dir, 'workflow.sqlite');
    await runCliMem(['init', '--db', dbPath]);

    const selection = openSelectionStore(dbPath);
    selection.upsertCandidateForm({ form_id: 'form-daily-1', label: 'Daily 1', buyer_task: 'Task 1',
      saleable_set_composition: [{ component_id: 'main', qty_per_saleable_set: 1 }] });
    selection.close();
    const parsedCalWrite = await saveCalibration(dbPath, [{
      form_id: 'form-daily-1',
      batch_id: 'batch-step3-test',
      system_verdict: 'full_annual_qualifying',
      core_85_range: [85, 85],
      supported_range: [100, 100],
      pre_ad_margin_range: [0.49, 0.49],
      owner_decision: 'sample_check',
      owner_reason: '核心85分满分且毛利超45%，拿样实测外盒与木料细节。',
      sample_measured_pkg: { length_in: 10.2, width_in: 6.1, height_in: 2.0, weight_lb: 1.25 },
      recalculate_profit_spec: {
        price_usd: 45.00,
        goods_cny_per_unit: 50.00,
        domestic_freight_cny_per_unit: 1.50,
        fx_cny_per_usd: 7.20,
        headhaul_usd: 1.80,
      },
      calibration_note: 'CALIBRATION_NOTE: Batch-1 Terra vs Astra Keepa 1-year curve reading aligned on steady band.',
      near_miss_spot_check: {
        terra_vs_astra_keepa_audit: { aligned: true, delta_usd: 0 },
        near_miss_forms_checked: ['form-bad-kill'],
      },
    }]);
    assert.equal(parsedCalWrite.saved_count, 1);
    assert.equal(parsedCalWrite.saved[0].owner_decision, 'sample_check');
    assert.equal(parsedCalWrite.saved[0].recalculated_margin.meets_30pct_floor, true);

    const rCalList = await cliJson(['calibration-track', '--db', dbPath, '--list', '--batch-id', 'batch-step3-test']);
    assert.equal(rCalList.count, 1);
  });
});

test('Step 3.3: openai-recover & openai-batch-poll CLI commands recover GET /v1/responses/{id} and poll Batch API without duplicate POST', async () => {
  await withTempDirAsync('r59-step3-openai-cli-', async dir => {
    const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
    const ledger = openOpenAiBudgetLedger(dbPath, ledgerOpts);
    const dropClient = new OpenAiClient({
      ledger,
      credentialFile: credPath,
      testMode: true,
      baseUrl: 'https://api.openai.com',
      fetchImpl: async (url, init = {}) => {
        if (String(init.method || 'GET').toUpperCase() === 'POST') {
          return makeJsonResponse(200, {
            id: 'resp_step3_rec_001', object: 'response', status: 'in_progress', model: 'gpt-6.1-terra',
          });
        }
        throw new Error('Simulated network drop during background poll');
      },
    });
    let droppedAttemptId = null;
    await assert.rejects(async () => {
      await dropClient.createResponse(
        { model: 'gpt-6.1-terra', input: 'test prompt' },
        { accountScope: 'openai-default', logicalRequestId: 'step3-rec-req-1', background: true, pollIntervalMs: 1 },
      );
    }, err => {
      droppedAttemptId = err?.attempt_id ?? ledger.getAttemptByLogicalId('step3-rec-req-1', { accountScope: 'openai-default' })?.attempt_id ?? null;
      return true;
    });
    assert.ok(droppedAttemptId);
    ledger.close();

    let postCount = 0;
    let getCount = 0;
    const mockFetch = async (url, init = {}) => {
      const m = String(init.method || 'GET').toUpperCase();
      if (m === 'POST') postCount++;
      if (m === 'GET') getCount++;
      const u = String(url);
      if (u.endsWith('/v1/responses/resp_step3_rec_001')) {
        return makeJsonResponse(200, {
          id: 'resp_step3_rec_001',
          object: 'response',
          status: 'completed',
          model: 'gpt-6.1-terra',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"ok":true}' }] }],
          usage: { input_tokens: 1200, output_tokens: 300, output_tokens_details: { reasoning_tokens: 100 } },
        });
      }
      if (u.endsWith('/v1/batches/batch_step3_001')) {
        return makeJsonResponse(200, {
          id: 'batch_step3_001',
          object: 'batch',
          endpoint: '/v1/responses',
          status: 'in_progress',
          request_counts: { total: 2, completed: 1, failed: 0 },
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const hooks = {
      testLedgerOptions: ledgerOpts,
      openAiClientOptions: { testMode: true, fetchImpl: mockFetch, baseUrl: 'https://api.openai.com' },
    };

    const parsedRec = await cliJson([
      'openai-recover',
      '--db', dbPath,
      '--credential-file', credPath,
      '--attempt-id', droppedAttemptId,
    ], hooks);
    assert.equal(postCount, 0, 'openai-recover must NEVER issue a POST');
    assert.equal(getCount, 1);
    assert.equal(parsedRec.recovered, true);
    assert.equal(parsedRec.receipt.status, 'completed');
    assert.ok(parsedRec.receipt.usage_cost_micros > 0);

    const pending = await cliJson([
      'openai-batch-poll', '--db', dbPath, '--credential-file', credPath, '--batch-id', 'batch_step3_001',
    ], hooks);
    assert.equal(pending.batch_status, 'in_progress');
    assert.equal(postCount, 0);
    assert.equal(getCount, 2);
  });
});

test('single-product registers a seed and exports receipt-backed and deferred cards', async () => {
  await withTempDirAsync('step4-cli-guards-', async dir => {
    const dbPath = join(dir, 'cli-e2e.sqlite');
    await runCliMem(['init', '--db', dbPath]);

    const cand = structuredClone(syntheticFixture.candidates[0]);
    cand.id = 'form-single-prod-1';
    const pkgObj = { length_in: 10, width_in: 6, height_in: 2, weight_lb: 1.2 };
    const est = estimateGate1A2027({
      price_usd: 45.00, pkg: pkgObj, fx_cny_per_usd: 7.20, refund_fraction: 0, physical_return_fraction: 0, fee_category: 'Home and Kitchen',
      referral_terms: { referral_fraction: 0.15, minimum_referral_usd: 0.30, refund_admin_fraction: 0.20, refund_admin_cap_usd: 5.00 },
      headhaul_usd: 1.80, collection_rate: 0.006,
      sales_window: { from: '2027-02-01', through: '2027-10-14' }, storage_window: { from: '2027-02-01', through: '2027-09-30' }, inbound_window: { from: '2027-01-15', through: '2027-10-14' }, profile_revision: 59,
    });
    cand.screening.reference_price_usd.value = 45.00;
    const sc = cand.economics.scenarios[0];
    const pkgRef = sc.cost_ledger.fee_context.package_ref;
    cand.economics.packages = [{ id: pkgRef, ...pkgObj }];
    sc.id = sc.cost_ledger.id = 'sc-sp1';
    sc.quote_id = 'q-sp1';
    sc.cost_ledger.price_usd = 45.00; sc.cost_ledger.fx_cny_per_usd = 7.20; sc.cost_ledger.refund_fraction = 0; sc.cost_ledger.physical_return_fraction = 0;
    sc.cost_ledger.source_inputs = { quote_id: 'q-sp1', fx_cny_per_usd: 7.20, order_units: 100, goods_cny_total: 5000, domestic_freight_cny_total: 150 };
    sc.cost_ledger.fee_context = { marketplace: 'US', currency: 'USD', package_ref: pkgRef, sales: { from: '2027-02-01', through: '2027-10-14' }, storage: { from: '2027-02-01', through: '2027-09-30' }, inbound: { from: '2027-01-15', through: '2027-10-14' } };
    for (const line of sc.cost_ledger.lines) {
      if (line.id === 'procurement') { line.amount_usd = Number((50 / 7.20).toFixed(6)); line.order_units = 100; line.fx_cny_per_usd = 7.20; line.status = 'sourced'; }
      else if (line.id === 'domestic_freight') { line.amount_usd = Number((1.5 / 7.20).toFixed(6)); line.order_units = 100; line.fx_cny_per_usd = 7.20; line.status = 'sourced'; }
      else if (line.id === 'headhaul') line.amount_usd = 1.80;
      else if (line.id === 'referral') { line.amount_usd = est.components.referral.net_usd; if (line.fee_basis) { line.fee_basis.effective_from = '2027-01-15'; line.fee_basis.effective_through = '2027-12-31'; line.fee_basis.referral_fraction = 0.15; line.fee_basis.minimum_referral_usd = 0.30; line.fee_basis.refund_admin_fraction = 0.20; line.fee_basis.refund_admin_cap_usd = 5.00; } }
      else if (line.id === 'fulfillment') { line.amount_usd = est.components.fulfillment.total_usd; if (line.fee_basis) { line.fee_basis.effective_from = '2027-01-15'; line.fee_basis.effective_through = '2027-10-14'; } }
      else if (line.id === 'placement') { line.amount_usd = est.components.placement.selected_usd; if (line.fee_basis) { line.fee_basis.effective_from = '2027-01-15'; line.fee_basis.effective_through = '2027-10-14'; } }
      else if (line.id === 'storage') { line.amount_usd = est.components.storage.per_unit_usd; if (line.fee_basis) { line.fee_basis.effective_from = '2027-02-01'; line.fee_basis.effective_through = '2027-09-30'; line.fee_basis.cubic_feet_per_unit = est.components.storage.cubic_feet; line.fee_basis.rate_usd_per_cuft_month = est.components.storage.rate_usd_per_cuft_month; line.fee_basis.average_inventory_days = 45; } }
      else if (line.id === 'returns_processing') { line.amount_usd = 0; line.return_threshold = 0.081; if (line.fee_basis) { line.fee_basis.effective_from = '2027-02-01'; line.fee_basis.effective_through = '2027-12-31'; line.fee_basis.fee_category = 'Home and Kitchen'; line.fee_basis.return_threshold = 0.081; } }
      else if (line.id === 'collection') { line.amount_usd = est.components.collection.collection_usd; line.rate = 0.006; }
    }
    delete sc.margin;
    delete sc.contribution_usd;

    const singleProdPath = join(dir, 'single-product-in.json');
    const inputs = openSelectionStore(dbPath);
    let source;
    try {
      source = await completedInvestigation(inputs, dir, 'form-single-prod-1');
    } finally {
      inputs.close();
    }
    writeFileSync(singleProdPath, JSON.stringify({ as_of_date: day, receipt_store_dir: '.', candidates: [source] }));
    const rSingle = await cliJson(['single-product', '--db', dbPath, '--input', singleProdPath], { allowTestDoubleReceipt: true });
    assert.equal(rSingle.summary.qualifying, 1);
    assert.equal(rSingle.evaluations_recorded, 1);

    const reportOutDir = join(dir, 'single-report');
    await exportReport(dbPath, singleProdPath, reportOutDir, { allowTestDoubleReceipt: true });
    assert.equal(JSON.parse(readFileSync(join(reportOutDir, 'result.json'), 'utf8')).candidates[0].candidate_id, 'form-single-prod-1');
    assert.ok(readFileSync(join(reportOutDir, 'index.html'), 'utf8').length > 10_000);

    const cliDb = join(dir, 'cli-r2.sqlite');
    await runCliMem(['init', '--db', cliDb]);
    const bareAsinPath = join(dir, 'bare-asin.json');
    writeFileSync(bareAsinPath, JSON.stringify({ asin: 'B0SYNV400D' }), 'utf8');
    const bareJson = await cliJson(['single-product', '--db', cliDb, '--input', bareAsinPath]);
    assert.equal(bareJson.mode, 'seed_registered');
    assert.equal(bareJson.form_id, 'form-b0synv400d');

    writeFileSync(join(dir, 'sp-raw-r1.json'), JSON.stringify({ code: 'OK', items: [{ asin: 'B000000001', price: 40.00 }] }), 'utf8');
    const stLedger = openSelectionStore(cliDb);
    const att = stLedger.reserveRequestAttempt({ account_scope: 'r3-test', provider: 'sellersprite', tool_name: 'product_research', observation_cutoff_date: '2026-11-24', params: { asin: 'B000000001' }, estimated_ss_mcp_units: 1 });
    stLedger.markAttemptInFlight(att.attempt_id);
    stLedger.completeAttempt(att.attempt_id, { payload: { code: 'OK', items: [{ asin: 'B000000001', price: 40.00 }] }, ss_mcp_units: 1 });
    stLedger.close();

    const spRawCand = structuredClone(syntheticFixture.candidates[0]);
    spRawCand.id = 'form-sp-raw-1';
    spRawCand.screening.reference_price_usd.target_variant_asin = 'B000000001';
    const spRawSpecPath = join(dir, 'sp-raw-spec.json');
    writeFileSync(spRawSpecPath, JSON.stringify({ profile_revision: 59, raw_receipt_files: ['sp-raw-r1.json'], candidates: [{ candidate: spRawCand, raw_receipt_files: ['sp-raw-r1.json'] }] }), 'utf8');
    const spRawRepDir = join(dir, 'sp-raw-report');
    const rawArgs = ['single-product', '--db', cliDb, '--input', spRawSpecPath, '--report-dir', spRawRepDir];
    const incomplete = await cliJson(rawArgs);
    assert.equal(incomplete.summary.qualifying, 0);
    assert.equal(JSON.parse(readFileSync(join(spRawRepDir, 'result.json'))).candidates[0].effective_disposition, 'pending_evidence');
    const sources = openSelectionStore(cliDb);
    try {
      const entry = investigation(sources, dir, spRawCand.id);
      const form = sources.getCandidateForm(spRawCand.id);
      const audit = await reviewed(form, dir, entry.candidate.screening.reference_price_usd.target_variant_asin, 'included', { entry });
      writeFileSync(spRawSpecPath, JSON.stringify({ profile_revision: 59, as_of_date: day, receipt_store_dir: '.',
        candidates: [{ ...entry, step5_receipts: deepReceipts(form), evidence_review_packet: audit.packet, gate4_receipt: audit.envelope }] }));
    } finally {
      sources.close();
    }
    const spRawRes = await cliJson(rawArgs, { allowTestDoubleReceipt: true });
    assert.equal(spRawRes.summary.qualifying, 1);
    assert.equal(existsSync(join(spRawRepDir, 'index.html')), true);

    const stDefer = openSelectionStore(cliDb);
    stDefer.updateFormLifecycle('form-sp-raw-1', 'deferred', {});
    stDefer.close();
    const defRepDir = join(dir, 'def-report');
    const defExpJson = await exportReport(cliDb, spRawSpecPath, defRepDir, { allowTestDoubleReceipt: true });
    assert.equal(defExpJson.summary.qualifying, 0, 'Deferred SQLite form must NOT export as qualifying');
    assert.equal(defExpJson.summary.deferred, 1);
  });
});

test('Phase-2 CLI & replay: serve-report --check, contact-sheet UNKNOWN default, non-canonical --db guard, redteam-review skip, coupon Gate 1A/1B, and replaySpecSha preservation', async () => {
  await withTempDirAsync('phase2-cli-r1-r3-', async dir => {
    const html = renderReport(scoreBatch({ schema_version: 1, profile_revision: 59, candidates: [syntheticFixture.candidates[0]] }, r59Profile), { candidates: [syntheticFixture.candidates[0]] });
    writeFileSync(join(dir, 'index.html'), html, 'utf8');
    const parsedServe = await cliJson(['serve-report', '--dir', dir, '--check']);
    assert.equal(parsedServe.verified_http_status, 200);
    assert.match(parsedServe.url, /^http:\/\/127\.0\.0\.1:\d+\/index\.html$/);

    const csIn = join(dir, 'cs-unknown.json');
    const csOut = join(dir, 'cs-unknown.png');
    const csMan = join(dir, 'cs-unknown-manifest.json');
    writeFileSync(csIn, JSON.stringify({
      title: 'Unknown Fulfillment Check',
      items: [{ asin: 'B0SYNUNK01', title: 'Synthetic Stand', price_usd: 45.99, monthly_units: 90 }],
    }), 'utf8');
    const csCli = await runCliMem(['contact-sheet', '--input', csIn, '--output', csOut, '--manifest-out', csMan, '--offline']);
    assert.equal(csCli.code, 0, csCli.stderr);
    const csManJson = JSON.parse(readFileSync(csMan, 'utf8'));
    assert.equal(csManJson.rows[0].fulfillment, 'UNKNOWN');

    const trialDbPath = join(dir, 'trial-custom.sqlite');
    const credPath = join(dir, 'synth-cred.json');
    const peersPath = join(dir, 'synth-peers.json');
    writeFileSync(credPath, JSON.stringify({ api_key: ['mock', 'cred'].join('-') }), 'utf8');
    writeFileSync(peersPath, JSON.stringify([{ candidate_id: 'B0SYNPEER1', title: 'Organizer', fulfillment: 'FBA', price_usd: 42 }]), 'utf8');
    const liveGuardRes = await runCliMem([
      'luna-triage',
      '--db', trialDbPath,
      '--credential-file', credPath,
      '--listings', peersPath,
      '--output', join(dir, 'triage-blocked.json'),
    ]);
    assert.equal(liveGuardRes.code, 2);
    assert.match(liveGuardRes.stderr, /budget-db|selection\.sqlite/);

    const m4Store = openSelectionStore(trialDbPath);
    m4Store.upsertCandidateForm({ form_id: 'cand-1', label: 'Eliminated Form', buyer_task: 'Hold tools', saleable_set_composition: [{ component_id: 'c', qty_per_saleable_set: 1 }] });
    m4Store.updateFormLifecycle('cand-1', 'gate1b_rejected');
    m4Store.close();
    const m4PacketPath = join(dir, 'm4-packet.json');
    const m4OutPath = join(dir, 'm4-out.json');
    writeFileSync(m4PacketPath, JSON.stringify({
      schema_version: 'evidence-review-draft-v1',
      review_id: 'rev-m4-skip',
      execution_policy_ref: 'local-policy-only',
      candidate: { subject_id: 'cand-1', intended_use: 'Hold tools', saleable_spec: { pcs: 1 }, unknown_fields: [] },
      subjects: [{ subject_id: 'sub-1', spec: { pcs: 1 } }],
      criteria: { criteria_version: 'v1', rules: [{ criterion_id: 'c1', description: 'Match', required: true }] },
      questions: [{ question_id: 'q1', question: 'Match?', subject_ids: ['sub-1'], criterion_ids: ['c1'] }],
      evidence: [{ evidence_id: 'e1', subject_ids: ['sub-1'], summary: 'Fact', kind: 'fact', source_ref: 'ref-1', observed_at: '2026-11-24', window: '30d', grain: 'sku', units: 'pc', limitations: null }],
    }), 'utf8');
    let m4CodexCalled = false;
    const m4Cli = await cliJson(
      ['redteam-review', '--db', trialDbPath, '--packet', m4PacketPath, '--output', m4OutPath],
      { codexMockExecutor: async () => { m4CodexCalled = true; return { exitCode: 0 }; } },
    );
    assert.equal(m4CodexCalled, false);
    assert.equal(m4Cli.skipped_non_qualifying, true);

  });
});

test('Issue #55 & Step 2 CLI: daily-batch supports uncapped --input vs explicit --limit, --from-store --limit 10 with pending-pool isolation, --dry-run, CAPTCHA_PAUSED guard, and README smoke example', async () => {
  await withTempDirAsync('issue55-daily-batch-', async dir => {
    const mkInputItem = idx => ({
      form: {
        form_id: `form-i55-${String(idx).padStart(2, '0')}`,
        product_family_key: `fam-i55-${idx}`,
        label: `Synthetic Item ${idx}`,
        buyer_task: 'Sort workshop tools',
        saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }],
      },
      asin: `B0I55000${String(idx).padStart(2, '0')}`,
    });

    const elevenPath = join(dir, 'eleven.json');
    writeFileSync(elevenPath, JSON.stringify({
      as_of_date: '2026-11-27',
      items: Array.from({ length: 11 }, (_, i) => mkInputItem(i + 1)),
    }, null, 2));

    for (const limit of [null, 10]) {
      const flags = limit === null ? [] : ['--limit', String(limit)];
      const batch = await cliJson(['daily-batch', '--db', ':memory:', '--input', elevenPath, ...flags]);
      const selected = limit ?? 11;
      assert.equal(batch.mode, 'seed_registered');
      assert.equal(batch.input_item_count, 11);
      assert.equal(batch.limit_applied, limit);
      assert.equal(batch.selected_count, selected);
      assert.equal(batch.truncated_by_limit, selected < 11);
      assert.equal(batch.seeds.length, selected);
    }

    // Invalid flags & flag combos exit 2
    for (const badArgs of [
      ['daily-batch', '--db', ':memory:', '--input', elevenPath, '--limit', '0'],
      ['daily-batch', '--db', ':memory:', '--input', elevenPath, '--limit', 'abc'],
      ['daily-batch', '--db', ':memory:', '--from-store', '--input', elevenPath],
      ['daily-batch', '--db', ':memory:', '--pending-pool'],
      ['daily-batch', '--db', ':memory:', '--include-shown'],
      ['daily-batch', '--db', ':memory:', '--from-store', '--pending-pool', '--include-shown'],
      ['single-product', '--db', ':memory:', '--from-store'],
      ['single-product', '--db', ':memory:', '--input', elevenPath, '--limit', '1'],
    ]) {
      const rBad = await runCliMem(badArgs);
      assert.equal(rBad.code, 2, `Expected exit 2 for ${badArgs.join(' ')}`);
    }

    // Queue pulling, pending-pool isolation, --dry-run, and CAPTCHA_PAUSED
    const storeDbPath = join(dir, 'store-queue.sqlite');
    const st = openSelectionStore(storeDbPath);
    for (let i = 1; i <= 12; i++) {
      st.upsertCandidateForm({
        form_id: `form-q-${String(i).padStart(2, '0')}`,
        product_family_key: `fam-q-${i}`,
        label: `Queue Form ${i}`,
        buyer_task: 'Task',
        saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }],
        lifecycle_status: i <= 2 ? 'discovered' : 'gate1a_needs_verification',
      });
    }
    st.upsertCandidateForm({
      form_id: 'form-q-rejected',
      product_family_key: 'fam-q-rej',
      label: 'Rejected',
      buyer_task: 'Task',
      saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }],
      lifecycle_status: 'gate1a_rejected',
    });
    st.close();

    const pull = (...flags) => cliJson(['daily-batch', '--db', storeDbPath, '--from-store', ...flags]);
    const jDry = await pull('--dry-run');
    assert.equal(jDry.limit, 10);
    assert.equal(jDry.dry_run, true);
    assert.equal(jDry.marked_presented, false);
    assert.equal(jDry.selected_count, 10);

    // Real pull 1 marks first 10
    const jPull1 = await pull();
    assert.equal(jPull1.marked_presented, true);
    assert.equal(jPull1.selected_count, 10);
    assert.equal(jPull1.unseen_eligible_count, 12);

    // Real pull 2 skips the 10 shown undecided cards -> returns remaining 2 unseen
    const jPull2 = await pull('--limit', '10');
    assert.equal(jPull2.selected_count, 2);
    assert.equal(jPull2.pending_pool_skipped_count, 10);
    assert.equal(jPull2.pending_pool_form_ids.length, 10);

    // Confirm 8 of the 10 from pull 1. The other two and both from pull 2 remain pending.
    const stConf = openSelectionStore(storeDbPath);
    for (const s of jPull1.selected_forms.slice(0, 8)) {
      stConf.upsertCalibrationTracking({
        form_id: s.form_id,
        system_verdict: 'pending_evidence',
        owner_decision: 'drop',
        owner_decision_source: 'owner_confirmed',
      });
    }
    stConf.close();

    const jPending = await pull('--pending-pool', '--limit', '10');
    assert.equal(jPending.selected_count, 4);
    assert.deepEqual(
      jPending.selected_forms.map(x => x.form_id).sort(),
      [...jPull1.selected_forms.slice(8, 10), ...jPull2.selected_forms].map(x => x.form_id).sort(),
    );

    // CAPTCHA_PAUSED blocks marking presented on non-dry-run --from-store
    const stPause = openSelectionStore(storeDbPath);
    stPause.upsertCandidateForm({
      form_id: 'form-q-unseen-after-pause',
      product_family_key: 'fam-q-p',
      label: 'Unseen Paused',
      buyer_task: 'Task',
      saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }],
      lifecycle_status: 'discovered',
    });
    stPause.pauseQueue('gate1b_1688_queue', '1688 slider active');
    stPause.close();

    const jPaused = await pull('--limit', '10');
    assert.equal(jPaused.batch_paused, true);
    assert.equal(jPaused.pause_status, 'CAPTCHA_PAUSED');
    assert.equal(jPaused.marked_presented, false);
    const stVerifyPause = openSelectionStore(storeDbPath, { readOnly: true });
    assert.equal(stVerifyPause.getCandidateForm('form-q-unseen-after-pause').last_presented_at, null);
    stVerifyPause.close();

  });
});

test('M6 Bucket A CLI & PII regressions (#11 output failure atomicity, #13 Gate 1B excluded summary on missing bids, #14 all 5 result.json email redactions, and 3层交叉胶合板 non-PII)', async () => {
  const { detectRawPii, sanitizeDiagnosticText } = await import('../src/contracts.mjs');

  // Live Bug 3: "3层交叉胶合板" must NOT be flagged or redacted as a building floor unit
  assert.equal(detectRawPii('是否为至少18 mm厚的3层交叉胶合板？'), null);
  assert.equal(sanitizeDiagnosticText('是否为至少18 mm厚的3层交叉胶合板？'), '是否为至少18 mm厚的3层交叉胶合板？');
  assert.equal(sanitizeDiagnosticText('5层椴木夹板与2层亚克力隔板'), '5层椴木夹板与2层亚克力隔板');
  assert.equal(detectRawPii('收件地址：科技路88号3栋5层'), 'detailed_street_address');
  assert.equal(detectRawPii('科技大厦5层办公区'), 'detailed_street_address');
  assert.match(sanitizeDiagnosticText('科技大厦5层办公区'), /\[REDACTED_UNIT\]/);

  await withTempDirAsync('m6-cli-pii-', async dir => {
    // #11: daily-batch --from-store --output <existing-dir> must fail WITHOUT marking 10 cards presented
    const qDbPath = join(dir, 'q11.sqlite');
    const st11 = openSelectionStore(qDbPath);
    for (let i = 1; i <= 11; i++) {
      st11.upsertCandidateForm({
        form_id: `form-q11-${String(i).padStart(2, '0')}`,
        product_family_key: `fam-q11-${i}`,
        label: `Card ${i}`,
        buyer_task: 'Task',
        saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }],
        lifecycle_status: 'discovered',
      });
    }
    st11.close();

    const existingOutDir = join(dir, 'already-a-dir');
    mkdirSync(existingOutDir, { recursive: true });
    const failPull = await runCliMem(['daily-batch', '--db', qDbPath, '--from-store', '--limit', '10', '--output', existingOutDir]);
    assert.notEqual(failPull.code, 0, '--output pointing to an existing directory must fail');

    const nextPullJson = await cliJson(['daily-batch', '--db', qDbPath, '--from-store', '--limit', '10', '--dry-run']);
    assert.equal(nextPullJson.selected_count, 10, 'Failed --output must leave all 11 cards unpresented');

    // #13: single-product --report-dir rejected at Gate 1B (< 30% margin) with missing bid data exports 0 pending / 1 excluded
    const spDbPath = join(dir, 'sp13.sqlite');
    const baseCand = loadSyntheticBatch().candidates[0];
    baseCand.id = 'form-sp13-highcost';
    baseCand.label = 'High Cost Rejected Press';
    delete baseCand.metrics.relevant_purchase_entry_bid;
    const syntheticEmail = ['qa-supplier', 'example.test'].join('@');
    baseCand.evidence = [
      ...(baseCand.evidence ?? []),
      { id: 'ev-email-pii', source: `Supplier contact ${syntheticEmail} quote sheet`, observed_at: '2026-11-27' },
    ];
    const sourcingDb = openSelectionStore(spDbPath);
    let cost;
    try {
      cost = investigation(sourcingDb, dir, baseCand.id);
      const form = sourcingDb.getCandidateForm(baseCand.id);
      const base = cost.quotes_1688[0];
      cost.quotes_1688 = ['expensive-source-one', 'expensive-source-two', 'expensive-source-three']
        .map(factory => observedFactoryPrice(base, form, dir, factory, 900));
      cost.candidate.evidence = structuredClone(baseCand.evidence);
    } finally {
      sourcingDb.close();
    }
    const spSpecPath = join(dir, 'highcost.json'), spReportDir = join(dir, 'sp13-report');
    writeFileSync(spSpecPath, JSON.stringify({ as_of_date: day, candidates: [cost] }));
    const rSp13 = await runCliMem(['single-product', '--db', spDbPath, '--input', spSpecPath, '--report-dir', spReportDir]);
    assert.equal(rSp13.code, 0, rSp13.stderr);
    const sp13ResRaw = readFileSync(join(spReportDir, 'result.json'), 'utf8');
    const sp13Res = JSON.parse(sp13ResRaw);
    assert.equal(sp13Res.summary.pending, 0, 'Gate 1B rejected candidate must not export as pending');
    assert.equal(sp13Res.summary.excluded, 1, 'Gate 1B rejected candidate must export as excluded');
    assert.equal(sp13ResRaw.includes(syntheticEmail), false, '#14 write point 1 (batch-commands single-product) must redact email');
    assert.match(sp13ResRaw, /\[REDACTED_EMAIL\]/);

    // Compare the exported scores with historical replay and receipt-backed publication.
    const piiBatchPath = join(dir, 'pii-batch.json');
    const piiBatchObj = { schema_version: 1, profile_revision: 59, candidates: [baseCand] };
    writeFileSync(piiBatchPath, JSON.stringify(piiBatchObj, null, 2));

    // Write point 2: phase2-cli export-report
    const expReportDir = join(dir, 'exp-report');
    await exportReport(':memory:', piiBatchPath, expReportDir);
    const expResRaw = readFileSync(join(expReportDir, 'result.json'), 'utf8');
    assert.equal(expResRaw.includes(syntheticEmail), false, '#14 write point 2 (export-report) must redact email');
    assert.match(expResRaw, /\[REDACTED_EMAIL\]/);

    // A receipt-backed single-product export persists the digest of the published, redacted bytes.
    const pipeDbPath = join(dir, 'pipe-exp.sqlite');
    const sourceStore = openSelectionStore(pipeDbPath);
    let verified;
    try {
      verified = await completedInvestigation(sourceStore, dir, 'form-pipe-pii');
      verified.candidate.evidence.push({ id: 'ev-pipe-email', source: `Factory email ${syntheticEmail}`, observed_at: day });
    } finally {
      sourceStore.close();
    }
    const pipeSpecPath = join(dir, 'pipe-input.json');
    writeFileSync(pipeSpecPath, JSON.stringify({ as_of_date: day, receipt_store_dir: '.', candidates: [verified] }));
    const pipeRepDir = join(dir, 'pipe-check');
    const rPipe = await runCliMem(['single-product', '--db', pipeDbPath, '--input', pipeSpecPath, '--report-dir', pipeRepDir],
      { allowTestDoubleReceipt: true });
    assert.equal(rPipe.code, 0, rPipe.stderr);
    const pipeReadStore = openSelectionStore(pipeDbPath, { readOnly: true });
    const evalRow = pipeReadStore.db.prepare('SELECT receipt_json FROM evaluations WHERE form_id = ?').get('form-pipe-pii');
    pipeReadStore.close();
    const batchResultSha = evalRow?.receipt_json ? JSON.parse(evalRow.receipt_json).batch_result_sha256 : null;
    const redactedPipeBytes = readFileSync(join(pipeRepDir, 'result.json'));
    assert.ok(batchResultSha, 'The live single-product evaluation must persist its batch result hash');
    assert.equal(redactedPipeBytes.toString('utf8').includes(syntheticEmail), false);
    assert.equal(
      batchResultSha,
      sha256Hex(redactedPipeBytes),
      'Live single-product publication must hash serializeRedactedResultBytes(scoredResult) identically to redacted result.json',
    );
  });
});

test('prune-local protects state, historical receipts, linked evidence and the latest report before any deletion', async () => {
  await withTempDirAsync('prune-manifest-', async root => {
    const local = join(root, '.local');
    function save(file, bytes = '{}') {
      const path = join(local, file);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, bytes);
      return '.local/' + file;
    }
    const receiptDir = 'receipts/codex-evidence-review';
    function saveReceipt(reviewId) {
      const body = JSON.stringify({ review_id: reviewId });
      const hash = sha256Hex(body);
      return { hash, path: save(`${receiptDir}/receipt-${hash}.json`, body) };
    }
    const stored = saveReceipt('stored'), reported = saveReceipt('reported'), orphan = saveReceipt('orphan');
    const retainedId = '01234567-89ab-4cde-8fab-0123456789ab';
    const productImage = save('captures/selected-sku.webp'), quoteImage = save('captures/factory quote.webp');
    const protectedPaths = [
      save('secrets/one'), save('state/CANDIDATE-PROGRESS.md'), save('state/OWNER-OPERATING-NOTES.md'),
      save('trials/20261118-r57-closure/proof'), save('trials/20261116-next-cards/new-request-log.json'),
      save('trials/20261115-next-cards/request-recovery.json'), save('trials/demo/raw/with spaces.png'),
      save('trials/demo/cited.txt'), save('trials/last/report/index.html', '<img src="attachment.png">'),
      save('trials/last/report/result.json', JSON.stringify({ candidates: [{ image: productImage, evidence_review: { receipt_sha256: reported.hash } }] })),
      save('trials/last/report/receipt.json', JSON.stringify({ image: quoteImage, private_retained_ref: 'codex-retained:' + retainedId })),
      save('trials/last/report/attachment.png'), stored.path, reported.path,
      save(`${receiptDir}/retained/retained-${retainedId}.meta.json`), save(`${receiptDir}/retained/retained-${retainedId}.bin`),
      productImage, quoteImage, save('trials/demo/a documented file.png'),
    ];
    const history = save('trials/old/investigate.mjs');
    const temp = save('trials/old/.index.html.00000000-0000-4000-8000-000000000001.tmp', '');
    const db = new DatabaseSync(join(local, 'state/selection.sqlite'));
    db.exec('CREATE TABLE old_notes(uncatalogued TEXT)');
    const insert = db.prepare('INSERT INTO old_notes VALUES (?)');
    insert.run(JSON.stringify({ evidence: ['../raw/with spaces.png'] }));
    insert.run(stored.hash);
    insert.run(orphan.hash + 'f');
    db.close();
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs', 'now.md'), 'Active evidence in ' + protectedPaths[7] +
      '\n另有截图 ' + protectedPaths.at(-1) + '，仍需保留。');
    const run = args => runCliMem(['prune-local', ...args], { repoRoot: root });
    const dry = await run([]);
    assert.equal(dry.code, 0, dry.stderr);
    const result = JSON.parse(dry.stdout);
    assert.equal(result.mode, 'dry-run');
    assert.deepEqual(result.confirmed.files.map(f => f.path), [temp]);
    assert.deepEqual(result.uncertain.files.map(f => f.path).sort(), [history, orphan.path].sort());
    for (const path of [...protectedPaths, '.local/state/selection.sqlite', '../other']) {
      assert.notEqual((await run(['--apply', '--allow-path', path])).code, 0, path);
    }
    assert.notEqual((await run(['--apply'])).code, 0);
    assert.equal((await run(['--apply', '--allow-path', temp])).code, 0);
    assert.equal(existsSync(join(root, temp)), false);
    assert.equal(existsSync(join(root, history)), true);
  });
});

test('prune-local verifies individual files across a trial and explicitly named session scratch directories', async () => {
  await withTempDirAsync('prune-references-', async workspace => {
    const root = join(workspace, 'repo');
    function save(path, content) {
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, content);
      return path;
    }
    const stored = '.local/trials/example';
    const scratch = join(workspace, 'brain', 'session a', 'scratch');
    const secondScratch = join(workspace, 'brain', 'session b', 'scratch');
    const oldFile = save(join(scratch, 'assemble-once.mjs'), 'export {};');
    const secondFile = save(join(secondScratch, 'capture-once.ps1'), 'Write-Output 1');
    const keptScript = save(join(scratch, 'keep.py'), '# evidence');
    const abandonedDraft = save(join(scratch, 'early.md'), '---\nstatus: superseded\nsuperseded_by: ../final.md\n---');
    const replacedByFinal = save(join(scratch, 'prior-design.md'), '# Earlier layout');
    save(join(scratch, '..', 'final.md'), '---\nsupersedes: scratch/prior-design.md\n---\n# Approved handoff');
    const unresolvedDraft = save(join(secondScratch, 'draft.md'), '# An early draft with no replacement decision');
    const visited = stored + '/step_12.png';
    const foreground = stored + '/captured image.png';
    const retainedByDb = stored + '/step_7.txt';
    const retainedByNote = stored + '/step_8.txt';
    const temporary = stored + '/partial.tmp';
    const duplicate = stored + '/input.copy.json';
    for (const name of [visited, foreground, retainedByDb, retainedByNote, temporary, stored + '/report/step_1.png']) {
      save(join(root, name), name);
    }
    for (const name of [duplicate, stored + '/input.json']) save(join(root, name), '{"value":17}');
    const receipt = { status: 'complete', completed_primary_outputs_at: '2026-12-02T12:00:00Z' };
    save(join(root, stored, 'report', 'receipt.json'), JSON.stringify(receipt));
    save(join(root, stored, 'report', 'result.json'), '{"cards":[]}');
    save(join(root, stored, 'report', 'index.html'), "<img src='../captured%20image.png?view=original'>");
    save(join(root, stored, 'newer-incomplete', 'receipt.json'), '{"status":"writing","as_of_date":"2026-12-03"}');
    save(join(root, stored, 'newer-incomplete', 'index.html'), 'partial');
    save(join(root, stored, 'newer-incomplete', 'result.json'), '{}');
    save(join(root, 'docs', 'work.md'), 'Inspect the trial folder: `' + stored + '/`');
    save(join(root, '.local/state/OWNER-OPERATING-NOTES.md'), 'Keep `' + retainedByNote + '`');
    const db = new DatabaseSync(join(root, '.local/state/selection.sqlite'));
    db.exec('CREATE TABLE unknown_to_pruner (nested BLOB, saved_script TEXT)');
    db.prepare('INSERT INTO unknown_to_pruner VALUES (?, ?)').run(
      Buffer.from(JSON.stringify({ sources: [retainedByDb, { path: stored + '/input.json', sha256: sha256Hex('{"value":17}') }] })), keptScript,
    );
    db.close();
    const run = args => runCliMem(['prune-local', ...args], { repoRoot: root });
    const parentOnly = await run(['--dry-run']);
    assert.equal(parentOnly.code, 0, parentOnly.stderr);
    assert.ok(JSON.parse(parentOnly.stdout).confirmed.files.some(file => file.path === visited),
      'a parent directory mentioned in Markdown is not a reference to an unreferenced walk-through capture');
    const scratchArgs = ['--scratch-dir', scratch, '--scratch-dir', secondScratch];
    const dry = await run([...scratchArgs, '--dry-run']);
    assert.equal(dry.code, 0, dry.stderr);
    const manifest = JSON.parse(dry.stdout);
    const names = group => group.files.map(item => item.path.replaceAll('\\', '/')).sort();
    const normalized = paths => paths.map(item => item.replaceAll('\\', '/')).sort();
    assert.deepEqual(names(manifest.confirmed), normalized([
      visited, temporary, duplicate, stored + '/report/step_1.png', oldFile, secondFile, abandonedDraft, replacedByFinal,
    ]));
    assert.ok(names(manifest.uncertain).includes(normalized([unresolvedDraft])[0]));
    assert.equal(manifest.deleted, 0);
    assert.ok(manifest.confirmed.files.every(item => item.mb > 0));
    for (const name of [foreground, retainedByDb, retainedByNote, keptScript, stored + '/report/receipt.json']) {
      assert.notEqual((await run([...scratchArgs, '--apply', '--allow-path', oldFile, '--allow-path', name])).code, 0);
      assert.ok(existsSync(oldFile), 'validate every allow-list item before any deletion');
    }
    assert.notEqual((await run(['--apply', '--allow-path', oldFile])).code, 0);
    const applied = await run([...scratchArgs, '--apply', '--allow-path', oldFile]);
    assert.equal(applied.code, 0, applied.stderr);
    assert.equal(JSON.parse(applied.stdout).deleted, 1);
    assert.ok(existsSync(secondFile));
  });
});

test('prune follows SQLite and report manifests through relative files, digests and cycles', async () => {
  await withTempDirAsync('prune-manifest-chain-', async root => {
    const trial = join(root, '.local', 'trials', 'source');
    const report = join(trial, 'report');
    const inputs = join(trial, 'inputs');
    const alternate = join(trial, 'alternate');
    mkdirSync(report, { recursive: true });
    mkdirSync(inputs);
    mkdirSync(alternate);
    mkdirSync(join(root, '.local', 'state'));
    const database = new DatabaseSync(join(root, '.local', 'state', 'selection.sqlite'));
    database.exec('CREATE TABLE saved_receipt(path TEXT)');
    database.prepare('INSERT INTO saved_receipt VALUES(?)').run('.local/trials/source/pack-results.json');
    database.close();
    writeFileSync(join(trial, 'pack-results.json'), JSON.stringify({ input_file: 'inputs/pack.json' }));
    writeFileSync(join(inputs, 'pack.json'), JSON.stringify({ receipt_file: '../pack-results.json', screenshot: 'step_2.png' }));
    writeFileSync(join(inputs, 'step_2.png'), 'SQLite evidence');
    const supplementalEvidence = 'evidence identified by a digest in a digest-linked manifest';
    const workflow = JSON.stringify({
      screenshot: 'step_3.png', evidence_sha256: sha256Hex(supplementalEvidence), 'step_6.png': true,
    });
    writeFileSync(join(inputs, 'workflow.json'), workflow);
    writeFileSync(join(alternate, 'workflow.copy.json'), workflow);
    writeFileSync(join(inputs, 'step_3.png'), 'report evidence');
    writeFileSync(join(alternate, 'step_3.png'), 'other evidence next to the indistinguishable manifest');
    writeFileSync(join(alternate, 'step_5.png'), supplementalEvidence);
    writeFileSync(join(inputs, 'step_6.png'), 'evidence referenced by a JSON property name');
    writeFileSync(join(trial, 'batch-companion.json'), JSON.stringify({ workflow_sha256: sha256Hex(workflow) }));
    writeFileSync(join(report, 'receipt.json'), '{"status":"complete"}');
    writeFileSync(join(report, 'result.json'), '{"receipt_file":"../batch-companion.json"}');
    writeFileSync(join(report, 'index.html'), '<main>Batch result</main>');
    writeFileSync(join(inputs, 'step_4.png'), 'unreferenced');

    const inventory = await cliJson(['prune-local', '--dry-run'], { repoRoot: root });
    assert.deepEqual(inventory.confirmed.files.map(row => row.path), ['.local/trials/source/inputs/step_4.png']);
    assert.deepEqual(inventory.uncertain.files, []);
    assert.equal(inventory.deleted, 0);
    const erase = await runCliMem(['prune-local', '--apply', '--allow-path', join(inputs, 'step_3.png')], { repoRoot: root });
    assert.notEqual(erase.code, 0);
    assert.ok(existsSync(join(inputs, 'step_3.png')));
  });
});

test('prune reads frozen trial JSON as reference sources and refreshes edited ledgers', async () => {
  await withTempDirAsync('prune-frozen-', async root => {
    const trials = join(root, '.local', 'trials');
    const state = join(root, '.local', 'state');
    mkdirSync(state, { recursive: true });
    new DatabaseSync(join(state, 'selection.sqlite')).close();
    const sources = [
      ['20261116-next-cards/request-ledger.json', 'SET01.receipt.json'],
      ['20261115-next-cards/request-recovery.json', 'recovered.json'],
      ['20261118-r57-closure/nested/batch.json', 'closure.json'],
    ];
    const receipts = join(trials, 'receipts');
    mkdirSync(receipts, { recursive: true });
    for (const [source, receipt] of sources) {
      const path = join(trials, source);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(join(receipts, receipt), '{}');
      writeFileSync(path, JSON.stringify({ requests: [{ receipt_path: join(receipts, receipt) }] }));
    }
    writeFileSync(join(receipts, 'later.json'), '{}');
    const remaining = async () => {
      const { confirmed, uncertain } = await cliJson(['prune-local', '--dry-run'], { repoRoot: root });
      assert.deepEqual(confirmed.files, []);
      return uncertain.files.map(row => row.path);
    };
    assert.deepEqual(await remaining(), ['.local/trials/receipts/later.json']);
    writeFileSync(join(trials, sources[0][0]), JSON.stringify({ receipts: ['../receipts/SET01.receipt.json', '../receipts/later.json'] }));
    assert.deepEqual(await remaining(), []);
  });
});

test('prune follows a progress note through Markdown, text, YAML and HTML evidence', async () => {
  await withTempDirAsync('prune-note-chain-', async root => {
    const state = join(root, '.local', 'state');
    const trial = join(root, '.local', 'trials', 'example');
    mkdirSync(state, { recursive: true });
    mkdirSync(trial, { recursive: true });
    mkdirSync(join(trial, 'other'));
    new DatabaseSync(join(state, 'selection.sqlite')).close();
    writeFileSync(join(state, 'CANDIDATE-PROGRESS.md'), '[Sourcing](../trials/example/sourcing-notes.md)');
    for (const [file, body] of [
      ['sourcing-notes.md', '[Capture](step_7.png) and [details](sources.txt)\n原件见 manifest.json；另见 missing/uncited.json。'],
      ['sources.txt', 'Capture files\ncapture.yaml\n绘图见 drawing-text-readback.json。运单（freight proof.json）。另见 old-unused.json 和 draft.json.bak。'],
      ['manifest.json', '{}'], ['drawing-text-readback.json', '{}'], ['other/manifest.json', '{}'],
      ['uncited.json', '{}'], ['unused.json', '{}'], ['draft.json', '{}'],
      ['freight', 'uncited'], ['freight proof.json', '{}'], ['capture.yaml', 'receipt: details.yml'],
      ['details.yml', "view: 'view.html' # local evidence"], ['view.html', '<img src="step_8.png">'],
      ['step_7.png', 'factory'], ['step_8.png', 'offer'], ['step_9.png', 'unreferenced'],
    ]) writeFileSync(join(trial, file), body);
    const manifest = await cliJson(['prune-local', '--dry-run'], { repoRoot: root });
    assert.deepEqual(manifest.confirmed.files.map(row => row.path), ['.local/trials/example/step_9.png']);
    assert.deepEqual(manifest.uncertain.files.map(row => row.path).sort(), [
      'draft.json', 'freight', 'other/manifest.json', 'uncited.json', 'unused.json',
    ].map(name => '.local/trials/example/' + name));
  });
});

test('prune digest cache invalidates same-size rewrites with restored mtime and changed reference documents', async () => {
  await withTempDirAsync('prune-digests-', async root => {
    const state = join(root, '.local', 'state');
    mkdirSync(state, { recursive: true });
    const db = new DatabaseSync(join(state, 'selection.sqlite'));
    db.exec('CREATE TABLE evidence(digest TEXT)');
    db.prepare('INSERT INTO evidence VALUES(?)').run(sha256Hex('kept'));
    db.close();
    const image = join(root, '.local', 'step_7.png');
    const other = '.local/step_8.png';
    writeFileSync(image, 'temp');
    writeFileSync(join(root, other), 'else');
    const stamp = new Date('2026-01-01T00:00:00Z');
    utimesSync(image, stamp, stamp);
    const original = statSync(image, { bigint: true });
    const run = async () => {
      const dry = await runCliMem(['prune-local', '--dry-run'], { repoRoot: root });
      assert.equal(dry.code, 0, dry.stderr);
      return dry.stdout;
    };
    const cold = await run();
    assert.equal(JSON.parse(cold).confirmed.files.length, 2);
    assert.equal(await run(), cold);
    const cache = join(state, 'prune-digest-cache.json');
    assert.ok(readFileSync(cache, 'utf8').includes(sha256Hex('temp')));
    // Ensure the second write actually crosses a filesystem clock tick on Windows.
    if (process.platform === 'win32') await new Promise(resolve => setTimeout(resolve, 32));
    writeFileSync(image, 'kept');
    utimesSync(image, stamp, stamp);
    const changed = statSync(image, { bigint: true });
    assert.equal(changed.mtimeNs, original.mtimeNs);
    assert.notEqual(changed.ctimeNs, original.ctimeNs);
    assert.deepEqual(JSON.parse(await run()).confirmed.files.map(row => row.path), [other]);
    writeFileSync(join(root, 'AGENTS.md'), `[Retain](${other})`);
    assert.deepEqual(JSON.parse(await run()).confirmed.files, []);
  });
});

test('a dry prune leaves a WAL-mode source directory untouched and includes committed evidence still in the WAL', async () => {
  await withTempDirAsync('prune-wal-', async root => {
    const state = join(root, '.local', 'state');
    mkdirSync(state, { recursive: true });
    const path = join(state, 'selection.sqlite');
    let writer = new DatabaseSync(path);
    writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE notes (evidence TEXT)');
    writer.close();
    assert.equal(existsSync(path + '-wal'), false);
    assert.equal(existsSync(path + '-shm'), false);
    const image = '.local/step_9.png';
    writeFileSync(join(root, image), 'synthetic capture');
    const run = () => cliJson(['prune-local', '--dry-run'], { repoRoot: root });
    const before = readFileSync(path);
    assert.deepEqual((await run()).confirmed.files.map(file => file.path), [image]);
    assert.deepEqual(readFileSync(path), before);
    assert.equal(existsSync(path + '-wal'), false, 'a read-only SQLite open can create this zero-byte companion');
    assert.equal(existsSync(path + '-shm'), false, 'the source must acquire no SHM read marks');
    writer = new DatabaseSync(path);
    try {
      writer.exec('PRAGMA wal_autocheckpoint=0');
      writer.prepare('INSERT INTO notes VALUES(?)').run(image);
      assert.ok(readFileSync(path + '-wal').length > 0);
      const original = ['','-wal','-shm'].map(suffix => readFileSync(path + suffix));
      assert.equal((await run()).confirmed.files.length, 0, 'the uncheckpointed reference protects the file');
      for (const [index, suffix] of ['','-wal','-shm'].entries()) assert.deepEqual(readFileSync(path + suffix), original[index]);
    } finally { writer.close(); }
  });
});

test('the selection loop CLI distinguishes a missing intake receipt from an explicitly bounded empty run', async () => {
  await withTempDirAsync('selection-loop-cli-', async dir => {
    const db = join(dir, 'blank.sqlite');
    const input = join(dir, 'handoff.json');
    writeFileSync(input, JSON.stringify({ batch_id: 'syn-intake', as_of_date: '2026-11-29' }));
    const args = ['selection-agent-loop', '--input', input, '--db', db, '--report-dir', join(dir, 'report')];
    assert.notEqual((await runCliMem([...args, '--limit', '0'])).code, 0);
    assert.equal((await cliJson(args)).checkpoint.step_id, 'DiscoveryWavePlanner');
    const bounded = [...args, '--batch-id', 'syn-bounded', '--limit', '17', '--max-waves', '0'];
    const completed = await cliJson(bounded);
    assert.equal(completed.status, 'max_waves', JSON.stringify(completed));
    assert.equal(completed.selection_ledger.target, 17);
    assert.equal(completed.selection_ledger.delivered, 0);
    for (const [name, digest] of Object.entries(completed.outputs)) {
      assert.equal(sha256Hex(readFileSync(join(dir, 'report', name))), digest);
    }
    assert.equal((await cliJson(bounded)).replayed, true);
    const store = openSelectionStore(db, { readOnly: true });
    try { assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM candidate_presentations').get().n, 0); }
    finally { store.close(); }
  });
});

test('Astra #1: 1688-search-rank and luna-triage CLI replay archived v1 wf: logical request IDs at $0 without calling createDecision', async () => {
  const { buildArchived1688SearchRankingDecisionsRequests, buildArchivedStage1DecisionsRequests } = await import('../src/openai/workflow-tasks.mjs');
  const { workflowLogicalRequestId } = await import('../src/openai/idempotent-executor.mjs');

  await withTempDirAsync('astra-1-archived-luna-cli-', async dir => {
    const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);

    // 1) Seed an archived v1 `wf:1688-search-rank:...` receipt (2 questions per offer)
    const rankInput = {
      form_id: 'form-v1-rank',
      spec_version: 1,
      target_spec: { form_id: 'form-v1-rank', buyer_task: 'Stainless steel cabinet pull 12-pack', spec_version: 1 },
      offers: [{ offer_id: 'off-1001', factory_id: 'fac-1', title: '304不锈钢拉手12支装', price_cny: 36, moq: 20 }],
    };
    const v1RankReq = buildArchived1688SearchRankingDecisionsRequests({
      offers: rankInput.offers,
      targetSpec: rankInput.target_spec,
    })[0];
    const v1RankLogicalId = workflowLogicalRequestId('luna-1688-rank', rankInput, v1RankReq, 'openai-default');
    const v1RankResp = {
      id: 'dec_v1_rank_1',
      model: 'gpt-6-luna',
      usage: { input_tokens: 120, output_tokens: 20 },
      decisions: v1RankReq.questions.map(q => {
        const firstOpt = q.options?.[0] ?? q.choices?.[0];
        return {
          ...(q.id ? { id: q.id } : {}),
          ...(q.name ? { name: q.name } : {}),
          type: q.type,
          value: q.type === 'predicate' ? true : (typeof firstOpt === 'object' ? (firstOpt.value ?? firstOpt.id) : firstOpt),
        };
      }),
    };

    // 2) Seed an archived v1 `wf:luna-triage:...` receipt (2 questions per candidate)
    const sheetPath = join(dir, 'sheet.png');
    const sheetBytes = Buffer.from(TINY_PNG_B64, 'base64');
    writeFileSync(sheetPath, sheetBytes);
    const sheetDataUrl = 'data:image/png;base64,' + TINY_PNG_B64;
    const triageInput = {
      target_spec: { form_id: 'form-v1-triage', buyer_task: 'Store kitchen utensils', spec_version: 1 },
      listings: [{ asin: 'B0V1PEER01', candidate_id: 'B0V1PEER01', tile_index: 1, title: 'Utensil Holder', price: 39.99 }],
    };
    const v1TriageReq = buildArchivedStage1DecisionsRequests({
      candidates: triageInput.listings,
      targetSpec: triageInput.target_spec,
      contactSheetDataUrl: sheetDataUrl,
      imageDetail: 'high',
    })[0];
    const v1TriageLogicalId = workflowLogicalRequestId('luna-triage', triageInput, v1TriageReq, 'openai-default');
    const v1TriageResp = {
      id: 'dec_v1_triage_1',
      model: 'gpt-6-luna',
      usage: { input_tokens: 150, output_tokens: 20 },
      decisions: v1TriageReq.questions.map(q => ({
        ...(q.id ? { id: q.id } : {}),
        ...(q.name ? { name: q.name } : {}),
        type: q.type,
        value: q.type === 'predicate' ? false : 'exact_peer',
      })),
    };

    const ledger = openOpenAiBudgetLedger(dbPath, ledgerOpts);
    try {
      const seedQueue = [v1RankResp, v1TriageResp];
      const seedClient = new OpenAiClient({
        enabled: true,
        testMode: true,
        credentialFile: credPath,
        ledger,
        defaultAccountScope: 'openai-default',
        fetchImpl: async () => {
          const next = seedQueue.shift();
          return makeJsonResponse(200, next);
        },
      });
      await seedClient.createDecision(v1RankReq, { logicalRequestId: v1RankLogicalId, accountScope: 'openai-default' });
      await seedClient.createDecision(v1TriageReq, { logicalRequestId: v1TriageLogicalId, accountScope: 'openai-default' });
    } finally {
      ledger.close();
    }

    let postCount = 0;
    const failFetch = async () => { postCount++; throw new Error('Must NOT dispatch live HTTP POST when archived v1 receipt exists!'); };

    const cliHooks = {
      testLedgerOptions: ledgerOpts,
      openAiClientOptions: { testMode: true, fetchImpl: failFetch },
    };
    for (const [task, input, flag, extra] of [
      ['luna-1688-rank', rankInput, '--input', []],
      ['luna-triage', triageInput, '--listings', ['--contact-sheet', sheetPath]],
    ]) {
      const path = join(dir, task + '-in.json');
      const output = join(dir, task + '-out.json');
      writeFileSync(path, JSON.stringify(input));
      const replay = await runCliMem([
        task, '--db', dbPath, flag, path, ...extra, '--credential-file', credPath, '--output', output,
      ], cliHooks);
      assert.equal(replay.code, 0, replay.stderr || replay.stdout);
      assert.equal(JSON.parse(readFileSync(output, 'utf8')).reused_from_ledger, true, task);
      assert.equal(postCount, 0, task);
    }
  });
});
