import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { openSelectionStore, sha256Hex } from '../src/store.mjs';
import { bindQuoteEvidence, selectionEvidenceFixture } from './helpers/selection-evidence.mjs';
import { specificationSha256 } from '../src/candidate-specification.mjs';
import { deepReceipts, investigation, reviewed, taskLine } from './helpers/card-receipts.mjs';
import { runCliMem, SYNTHETIC_QUOTE_IMAGE, TINY_PNG_B64, withTempDirAsync } from './helpers/test-fixtures.mjs';
import { runPhase2Cli } from '../src/phase2-cli.mjs';
import { extractItemCategoryRoot } from '../src/adapters/sellersprite.mjs';
import {
  computeSteadyStateVolumetricHeadhaul2027,
  normalizeCanonical1688QuoteInput,
  buildVerifiedComparableDemandMetric,
  buildCanonicalEvergreenScenario2027,
  preflightCandidateForPaidOpenAi,
  prepareLiveBatch,
  assembleAndCommitLiveBatch,
} from '../src/live-assembly.mjs';

const electronicsScenario = {
  id: 'electronics-fixture', quote_id: 'synthetic-quote', price_usd: 39.99,
  pkg_cm: { length_cm: 33.5, width_cm: 32, height_cm: 8.5, unit_weight_kg: 2.88 },
  fx_cny_per_usd: 7.2, goods_cny_per_unit: 53.9, is_wood_or_magnetic: true,
  fee_category: 'Consumer Electronics', referral_fraction: 0.08, return_ratio: 0.070543,
};

const fixtureProfile = JSON.parse(readFileSync(resolve('docs/design/reference-profile.r59.draft.json')));
const fixtureProduct = JSON.parse(readFileSync(resolve('fixtures/synthetic-batch.json'))).candidates[0];
function syntheticEntry(id) {
  return { candidate: { ...structuredClone(fixtureProduct), id } };
}
function runSyntheticBatch(store, entries, options = {}) {
  return assembleAndCommitLiveBatch({ store, profile: fixtureProfile,
    spec: { as_of_date: '2026-11-28', allow_synthetic_ids: true, candidates: entries }, ...options });
}

test('direct assembly uses the card cutoff across local midnight and checks raw observation times before writing quotes', async () => {
  await withTempDirAsync('direct-card-window-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = investigation(store, dir, 'local-midnight-card');
      entry.as_of_date = '2026-11-27';
      entry.observed_at = '2026-11-27T23:59:00+08:00';
      entry.card_as_of_date = '2026-11-28';
      const quote = entry.quotes_1688[0];
      quote.observed_at = '2026-11-27T16:02:00Z';
      const batch = { candidates: [entry], as_of_date: '2026-11-27',
        batch_started_at: '2026-11-27T23:55:00+08:00', batch_completed_at: '2026-11-28T00:03:00+08:00' };
      const prepare = () => prepareLiveBatch({ store, profile: fixtureProfile, spec: batch, specBaseDir: dir, deferReview: true });
      const prepared = prepare();
      const card = prepared.boundBatch.candidates[0];
      assert.equal(card.card_as_of_date, '2026-11-28');
      const recorded = store.getQuotesForForm(entry.form.form_id)[0];
      assert.equal(recorded.observed_at, quote.observed_at);
      assert.equal(card.evidence.find(item => item.id === recorded.vision_receipt_sha256)?.observed_at, quote.observed_at);
      assert.equal(store.getQuotesForForm(entry.form.form_id)[0].expires_at, null);
      entry.card_as_of_date = '2026-11-27';
      assert.throws(prepare, /截止日/);
      entry.card_as_of_date = '2026-11-28';
      quote.observed_at = '2026-11-27T16:03:01Z';
      assert.throws(prepare, /实采|实查/);
      delete quote.observed_at;
      assert.throws(prepare, /实采|实查/);
      assert.equal(store.getQuotesForForm(entry.form.form_id)[0].observed_at, '2026-11-27T16:02:00Z');
    } finally { store.close(); }
  });
});

test('without a declared batch interval an undated quote stays pending and future observations are rejected', async () => {
  await withTempDirAsync('open-card-cutoff-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = investigation(store, dir, 'unknown-observation');
      const quote = entry.quotes_1688[0];
      const prepare = () => prepareLiveBatch({ store, profile: fixtureProfile, spec: { as_of_date: entry.as_of_date,
        candidates: [entry] }, specBaseDir: dir, deferReview: true });
      delete quote.observed_at;
      entry.candidate.evidence.push('unbound-note');
      const card = prepare().boundBatch.candidates[0];
      assert.equal(card.evidence.find(item => item.id === 'unbound-note')?.observed_at ?? null, null);
      assert.equal(card.selection_checks.vision, false);
      assert.equal(store.getQuotesForForm(entry.form.form_id).length, 0);
      quote.observed_at = '2026-11-29';
      assert.throws(prepare, /截止日/);
      entry.card_as_of_date = '2999-01-02';
      assert.throws(prepare, /截止日|未来/);
      quote.observed_at = '2999-01-01T03:05:00Z';
      assert.throws(prepare, /未来|实采/);
      assert.equal(store.getQuotesForForm(entry.form.form_id).length, 0);
    } finally { store.close(); }
  });
});

async function reviewedEntry(store, dir, id, imagePaths = []) {
  const entry = investigation(store, dir, id);
  const form = store.getCandidateForm(id);
  const subject = entry.candidate.screening.reference_price_usd.target_variant_asin;
  const { envelope, packet } = await reviewed(form, dir, subject, 'included', { imagePaths });
  return { ...entry, step5_receipts: deepReceipts(form), gate4_receipt: envelope,
    evidence_review_packet: packet, evidence_review_attachment_files: imagePaths.map(file => relative(dir, file)) };
}

test('the assembled batch retains its explicit delivery ledger for a later read-only export', async () => {
  await withTempDirAsync('explicit-selection-ledger-', async dir => {
    const db = join(dir, 'selection.sqlite'), output = join(dir, 'report'), batchOutPath = join(dir, 'batch.json');
    const store = openSelectionStore(db);
    const selectionLedger = { target: 7, delivered: 0, inspected: 1, new_delivered: 0, stock_delivered: 0,
      remaining: 3, deep_research: 1, dispositions: { pending_evidence: 1 }, waves: [], scratched: [] };
    try {
      const entry = investigation(store, dir, 'explicit-ledger');
      const form = store.getCandidateForm(entry.form.form_id);
      entry.step5_receipts = deepReceipts(form);
      const image = 'data:image/png;base64,' + TINY_PNG_B64;
      const patentInput = { form_id: form.form_id, spec_version: form.spec_version, spec_sha256: form.spec_sha256,
        product_label: form.label, target_spec: form.buyer_task, patent_id: 'USD900001S1',
        patent_drawing_images: [image], factory_1688_images: [image] };
      entry.step5_receipts.patents = [taskLine('patent-visual-compare', patentInput, {
        schema_version: 1, contract: 'DesignPatentVisualComparator', form_id: form.form_id, patent_id: patentInput.patent_id,
        verdict: 'distinct_appearance_low_risk', applies_to_target_spec: false, view_gaps: [],
        solid_line_claimed_features_zh: '实线保护收纳盒侧面的拉环。', visual_similarities_zh: [],
        visual_differences_zh: ['样品无拉环。'], actionable_conclusion_zh: '外观结构明显不同，拟继续核验。',
        disclaimer_zh: '公开视图比对提示，相关权利需专业复核。',
      })];
      const assembled = await runSyntheticBatch(store, [entry], { batchId: 'confirmed-batch', batchOutPath,
        reportDir: output, selectionLedger, specBaseDir: dir });
      const saved = JSON.parse(readFileSync(batchOutPath));
      assert.equal(saved.batch_id, 'confirmed-batch');
      assert.deepEqual(saved.selection_ledger, selectionLedger);
      const replayArgs = ['export-report', '--db', db, '--batch', batchOutPath, '--output', join(dir, 'copy'),
        '--profile', 'docs/design/reference-profile.r59.draft.json'];
      const replay = await runCliMem(replayArgs);
      assert.equal(replay.code, 0, replay.stderr);
      const mirror = JSON.parse(readFileSync(join(dir, 'copy', 'result.json')));
      assert.deepEqual(mirror.selection_ledger, selectionLedger);
      for (const key of ['return_cause_diagnosis', 'factory_inquiry_1688', 'patent_visual_comparisons']) {
        assert.ok(assembled.scored.candidates[0][key], key);
        assert.deepEqual(mirror.candidates[0][key], assembled.scored.candidates[0][key], key);
      }
      assert.deepEqual(readFileSync(join(dir, 'copy', 'result.json')), readFileSync(join(output, 'result.json')));
      assert.deepEqual(readFileSync(join(dir, 'copy', 'index.html')), readFileSync(join(output, 'index.html')));
      delete saved.selection_ledger;
      writeFileSync(batchOutPath, JSON.stringify(saved));
      store.db.prepare(`INSERT INTO selection_runs(batch_id,as_of_date,target,status,report_dir,delivery_json,updated_at)
        VALUES(?, '2026-11-28', 7, 'complete', ?, ?, '2026-11-28')`).run(saved.batch_id, output,
        JSON.stringify({ selection_ledger: selectionLedger, outputs: { 'result.json': assembled.result_sha256 } }));
      assert.equal((await runCliMem(replayArgs)).code, 0);
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'copy', 'result.json'))).selection_ledger, selectionLedger);
      writeFileSync(join(output, 'result.json'), '{}');
      assert.equal((await runCliMem(replayArgs)).code, 0);
      assert.equal(JSON.parse(readFileSync(join(dir, 'copy', 'result.json'))).selection_ledger.mode, 'assembly');
    } finally { store.close(); }
  });
});

test('a retained form replays its verified specification revision into an empty database', async t => {
  const existing = openSelectionStore(':memory:');
  const empty = openSelectionStore(':memory:');
  t.after(() => { existing.close(); empty.close(); });
  const entry = syntheticEntry('form-retained-version');
  const form = { form_id: entry.candidate.id, label: 'Synthetic rack', buyer_task: 'Hold tiles',
    saleable_set_composition: [{ component_id: 'rack', qty_per_saleable_set: 1 }] };
  existing.upsertCandidateForm(form);
  const revised = { ...form, grade_or_material: 'wood' };
  const saved = existing.upsertCandidateForm(revised).form;
  entry.form = { ...revised, spec_version: saved.spec_version, spec_sha256: saved.spec_sha256 };
  await runSyntheticBatch(empty, [entry]);
  await runSyntheticBatch(existing, [entry]);
  assert.equal(empty.getCandidateForm(form.form_id).spec_version, 2);
  const bundle = db => db.db.prepare('SELECT evidence_bundle_sha256 FROM evaluations').get().evidence_bundle_sha256;
  assert.equal(bundle(empty), bundle(existing));
  await assert.rejects(runSyntheticBatch(existing, [{ ...entry, form: { ...entry.form, grade_or_material: 'steel' } }]), /specification snapshot/i);
});

test('ranked evaluations retain the input and independent review of their own form', async () => {
  await withTempDirAsync('ranked-evaluations-', async dir => {
    const store = openSelectionStore(':memory:');
    const options = { specBaseDir: dir, receiptStoreDir: dir, testHooks: { allowTestDoubleReceipt: true } };
    try {
      const entries = await Promise.all(['form-z', 'form-a'].map(id => reviewedEntry(store, dir, id)));
      const batch = await runSyntheticBatch(store, entries, options);
      assert.deepEqual(batch.scored.candidates.map(c => c.candidate_id), ['form-a', 'form-z']);
      const rows = store.db.prepare('SELECT form_id, evidence_review_json, evidence_bundle_sha256 FROM evaluations').all();
      for (const row of rows) {
        const review = JSON.parse(row.evidence_review_json);
        assert.equal(review.candidate_id, row.form_id);
        assert.equal(review.validated_envelope, true);
        const single = openSelectionStore(':memory:');
        try {
          await runSyntheticBatch(single, entries.filter(entry => entry.candidate.id === row.form_id), options);
          assert.equal(row.evidence_bundle_sha256, single.db.prepare('SELECT evidence_bundle_sha256 FROM evaluations').get().evidence_bundle_sha256);
        } finally { single.close(); }
      }
      const crossed = { ...entries[0], gate4_receipt: entries[1].gate4_receipt, evidence_review_packet: entries[1].evidence_review_packet };
      await assert.rejects(runSyntheticBatch(store, [crossed], options), /Gate-4|candidate_id/);
    } finally { store.close(); }
  });
});

test('live CLI validates review images for the named form and emits an identified unavailable review when needed', async () => {
  await withTempDirAsync('assembly-review-', async dir => {
    const db = join(dir, 'selection.sqlite');
    const bytes = Buffer.from(TINY_PNG_B64, 'base64');
    writeFileSync(join(dir, 'original.png'), bytes);
    writeFileSync(join(dir, 'different.png'), Buffer.concat([bytes, Buffer.from('different')]));
    const entries = [];
    const store = openSelectionStore(db);
    try {
      for (const [id, image] of [['matched', 'original.png'], ['changed', 'different.png'], ['missing', 'gone.png'], ['unreviewed', null]]) {
        const form = { form_id: id, label: id, buyer_task: 'Hold a sample', saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }] };
        const { form: saved } = store.upsertCandidateForm(form);
        const entry = { ...syntheticEntry(id), form };
        entry.candidate.screening.reference_price_usd = { value: null, matched_spec: false };
        if (image) {
          entry.evidence_review_attachment_files = [image];
          entry.evidence_review = { candidate_id: id, form_spec_sha256: saved.spec_sha256, attachment_sha256s: [sha256Hex(bytes)], status: 'ready' };
        }
        entries.push(entry);
      }
    } finally { store.close(); }
    const spec = join(dir, 'spec.json');
    writeFileSync(spec, JSON.stringify({ as_of_date: '2026-11-28', candidates: entries }));
    const out = await runCliMem(['assemble-live-batch', '--spec', spec, '--db', db, '--allow-synthetic', '--report-dir', join(dir, 'report')]);
    assert.equal(out.code, 0, out.stderr);
    const stored = openSelectionStore(db);
    try {
      const rows = stored.db.prepare('SELECT form_id, evidence_review_json FROM evaluations').all();
      const reviews = new Map(rows.map(row => [row.form_id, JSON.parse(row.evidence_review_json)]));
      assert.equal(reviews.get('matched')?.execution_status, 'not_submitted');
      assert.equal(reviews.get('changed')?.execution_status, 'not_submitted');
      assert.equal(reviews.get('missing')?.execution_status, 'stale_packet_mismatch');
      assert.equal(reviews.get('unreviewed')?.execution_status, 'not_submitted');
      assert.equal(reviews.size, entries.length);
      for (const [id, review] of reviews) {
        assert.equal(review.candidate_id, id);
        assert.equal(review.validated_envelope, false);
      }
    } finally { stored.close(); }
  });
});

test('unverified old review-judge spellings cannot overwrite the current verified Step 5 receipt', async () => {
  await withTempDirAsync('review-alias-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const judge = { status: 'inspected_none', reason: 'Unsupported legacy assertion.' };
      writeFileSync(join(dir, 'judge.json'), JSON.stringify({ result: judge }));
      const keys = ['review_judgment_file', 'review_judge_file', 'review_judgment', 'review_judge'];
      const entries = keys.map(key => {
        const entry = investigation(store, dir, key);
        const packets = deepReceipts(store.getCandidateForm(key));
        return { ...entry, step5_receipts: packets, qualitative_inputs: {
          [key]: key.endsWith('_file') ? 'judge.json' : { result: judge },
        } };
      });
      const { batch } = await runSyntheticBatch(store, entries, { specBaseDir: dir });
      for (const cand of batch.candidates) {
        const observed = cand.judgments.feasible_light_differentiation;
        assert.equal(observed.anchor, 1);
        assert.match(observed.reason, /Tighten the latch/);
      }
    } finally { store.close(); }
  });
});

test('a private batch export rereads each review image before checking its saved execution receipt', async () => {
  await withTempDirAsync('assembly-review-export-', async dir => {
    const dbPath = join(dir, 'selection.sqlite');
    const batchOutPath = join(dir, 'snapshots', 'batch.json');
    const store = openSelectionStore(dbPath);
    const entries = [];
    try {
      for (const id of ['first', 'second']) {
        const bytes = Buffer.concat([Buffer.from(TINY_PNG_B64, 'base64'), Buffer.from(id)]);
        const file = join(dir, `private-${id}.png`);
        writeFileSync(file, bytes);
        entries.push(await reviewedEntry(store, dir, id, [file]));
      }
      await runSyntheticBatch(store, entries, { specBaseDir: dir, receiptStoreDir: dir, testHooks: { allowTestDoubleReceipt: true },
        batchOutPath, reportDir: join(dir, 'original') });
    } finally { store.close(); }
    const args = ['export-report', '--db', dbPath, '--batch', batchOutPath, '--output', join(dir, 'report'),
      '--profile', 'docs/design/reference-profile.r59.draft.json'];
    const verified = [];
    const hooks = { verifyReceiptFn: envelope => {
      verified.push(envelope.candidate_id);
      return { verified: true };
    } };
    const first = await runCliMem(args, hooks);
    assert.equal(first.code, 0, first.stderr);
    assert.deepEqual(verified.sort(), ['first', 'second'], 'both intact images reached the execution-receipt verifier');
    for (const name of ['result.json', 'index.html', 'receipt.json']) {
      assert.doesNotMatch(readFileSync(join(dir, 'report', name), 'utf8'), /private-(?:first|second)\.png/);
    }
    writeFileSync(join(dir, 'private-first.png'), readFileSync(join(dir, 'private-second.png')));
    verified.length = 0;
    const changed = await runCliMem(args, hooks);
    assert.equal(changed.code, 0, changed.stderr);
    assert.deepEqual(verified, ['second'], 'replacing one image does not invalidate its neighbouring card');
    assert.match(readFileSync(join(dir, 'report', 'index.html'), 'utf8'), /matching current per-candidate attachment digests/);
  });
});

test('provider receipts reconcile historical units by content, including explicit zero and missing billing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'billing-'));
  const store = openSelectionStore(':memory:');
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  const receipts = {
    'sif-overview.json': { data: { _quota: { costThisCall: 3 } } },
    'ss-free.json': { _billing: { chargedUnits: 0 } },
    'ss-legacy.json': { billing: { billing: { chargedUnits: 4 } } },
    'ss-missing.json': { data: { items: [] } },
    'ss-trailer.json': JSON.stringify({ items: [] }) + '\n' + JSON.stringify({ _billing: { chargedUnits: 2 } }),
  };
  for (const [name, value] of Object.entries(receipts)) writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
  const entries = [{ ...syntheticEntry('form-usage'), raw_receipt_files: Object.keys(receipts) }];
  const run = () => runSyntheticBatch(store, entries, { specBaseDir: dir });
  await run();
  store.db.exec("UPDATE api_request_ledger SET ss_mcp_units=1, sif_units=0, billing_status='known' WHERE account_scope='live-assembly'");
  // The next replay has fewer input files. Only the original content may reconcile an older row.
  entries[0].raw_receipt_files = ['ss-free.json', 'ss-missing.json'];
  const original = store.db.prepare("SELECT payload_sha256 FROM api_request_ledger WHERE raw_artifact_path = 'ss-free.json'").get();
  store.recordHistoricalAttempt({ account_scope: 'other-scope', provider: 'sellersprite', tool_name: 'test_receipt',
    observation_cutoff_date: '2026-11-28', params: {}, payload_sha256: original.payload_sha256, ss_mcp_units: 7 });
  await run();
  const rows = store.db.prepare("SELECT raw_artifact_path, billing_status, ss_mcp_units, sif_units FROM api_request_ledger WHERE account_scope='live-assembly' ORDER BY raw_artifact_path").all();
  assert.deepEqual(rows.map(Object.values), [
    ['sif-overview.json', 'known', 0, 3], ['ss-free.json', 'known', 0, 0], ['ss-legacy.json', 'known', 4, 0],
    ['ss-missing.json', 'unknown_not_exposed', 0, 0], ['ss-trailer.json', 'known', 2, 0],
  ]);
  assert.equal(store.db.prepare("SELECT ss_mcp_units FROM api_request_ledger WHERE account_scope='other-scope'").get().ss_mcp_units, 7);
  writeFileSync(join(dir, 'ss-trailer.json'), JSON.stringify({ _billing: { chargedUnits: 8 } }));
  await run();
  assert.equal(store.db.prepare("SELECT ss_mcp_units FROM api_request_ledger WHERE raw_artifact_path='ss-trailer.json'").get().ss_mcp_units, 2);
});

test('discovery replays bind leads to original byte-verified request IDs and account for the receipt once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'discovery-replay-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = 'sif-discovery.json';
  const bytes = JSON.stringify({ rows: [], _quota: { costThisCall: 3 } }, null, 2) + '\n';
  writeFileSync(join(dir, file), bytes);
  const source = { attempt_id: 'original-discovery', raw_artifact_path: file, payload_sha256: sha256Hex(Buffer.from(bytes)),
    provider: 'sif', tool_name: 'keyword_opportunities', account_scope: 'synthetic-source', observation_cutoff_date: '2026-11-27',
    billing_status: 'known', sif_units: 3 };
  const lead = { lead_id: 'source-lead', source_channel: 'keyword_library', source_ref: 'synthetic discovery source',
    phrase_or_title: 'synthetic storage kit', observed_at: '2026-11-27', disposition: 'product' };
  const entry = { ...syntheticEntry('form-discovery-source'), raw_receipt_files: [file], leads: [{ ...lead, source_attempt_id: source.attempt_id }] };
  const run = (store, receipt = source) => runSyntheticBatch(store, [entry], { specBaseDir: dir,
    spec: { as_of_date: '2026-11-28', allow_synthetic_ids: true, discovery_source_receipts: [receipt], candidates: [entry] } });
  for (const hasProxy of [false, true]) {
    const store = openSelectionStore(':memory:');
    t.after(() => store.close());
    let untouched;
    if (hasProxy) {
      store.recordHistoricalAttempt({ ...source, attempt_id: 'other-scope-proxy', account_scope: 'another-scope',
        payload_sha256: sha256Hex(JSON.stringify({ _quota: { costThisCall: 3 }, rows: [] })) });
      untouched = store.getAttempt('other-scope-proxy');
      store.upsertRawLead(lead);
    }
    const assembly = await run(store);
    assert.equal(assembly.scored.selection_ledger.mode, 'assembly');
    assert.equal(assembly.scored.selection_ledger.inspected, 1);
    assert.deepEqual(assembly.scored.selection_ledger.waves, [{ directions: {
      1: 'has_leads', 2: 'not_scheduled', 3: 'not_scheduled', 4: 'not_scheduled', 5: 'not_scheduled',
    } }]);
    const original = store.getAttempt(source.attempt_id);
    assert.equal(original.payload_sha256, source.payload_sha256);
    assert.equal(original.sif_units, hasProxy ? 0 : 3);
    assert.equal(store.getLeadsForForm(entry.candidate.id)[0].source_attempt_id, source.attempt_id);
    await run(store);
    assert.deepEqual(store.getAttempt(source.attempt_id), original);
    if (hasProxy) assert.deepEqual(store.getAttempt('other-scope-proxy'), untouched);
    assert.equal(store.db.prepare('SELECT sum(sif_units) AS n FROM api_request_ledger').get().n, 3);
    await assert.rejects(run(store, { ...source, payload_sha256: 'a'.repeat(64) }), /hash|sha256/i);
    store.recordHistoricalAttempt({ ...source, attempt_id: 'conflicting-source', payload_sha256: 'b'.repeat(64) });
    await assert.rejects(run(store, { ...source, attempt_id: 'conflicting-source' }), /hash|sha256/i);
    assert.throws(() => store.upsertRawLead({ ...lead, source_attempt_id: 'conflicting-source' }), /source_attempt_id/);
  }
});

test('the saleable-unit ledger applies the explicit electronics referral and freight terms and unsigned preflight stays closed', () => {
  for (const scenario of [electronicsScenario, { ...electronicsScenario,
    surcharge_cny_per_kg: 2, order_units: 200, carton_count: 20, weight_per_carton_kg: 31, collection_rate: 0.01,
  }]) {
    const { calculation } = buildCanonicalEvergreenScenario2027(scenario);
    const preflight = preflightCandidateForPaidOpenAi({ reference_price_usd: 39.99, scenarios: [scenario] });
    if (scenario === electronicsScenario) {
      assert.equal((calculation.margin * 100).toFixed(2), '34.35');
      assert.equal(preflight.eligible_for_paid_openai, false);
    } else {
      assert.equal(buildCanonicalEvergreenScenario2027(scenario).cost_ledger.headhaul.weight_per_carton_kg, 31);
    }
    assert.equal(preflight.stop_reason, 'missing_source_receipts');
    assert.ok(Number.isFinite(calculation.margin));
  }
});

test('missing category returns leave revenue, return fees and paid preflight pending', () => {
  for (const return_ratio of [null, undefined]) {
    const scenario = { ...electronicsScenario, return_ratio };
    const { cost_ledger, calculation } = buildCanonicalEvergreenScenario2027(scenario);
    assert.equal(cost_ledger.refund_fraction, null);
    assert.equal(cost_ledger.physical_return_fraction, null);
    const returns = cost_ledger.lines.find(line => line.id === 'returns_processing');
    assert.deepEqual([returns.status, returns.amount_usd], ['pending', null]);
    assert.equal(calculation.net_revenue_usd, null);
    assert.equal(calculation.margin, null);
    const preflight = preflightCandidateForPaidOpenAi({ reference_price_usd: 39.99, scenarios: [scenario] });
    assert.equal(preflight.eligible_for_paid_openai, false);
    assert.equal(preflight.stop_reason, 'missing_source_receipts');
  }
});

test('Canonical src/live-assembly.mjs & CLI assemble-live-batch close M6 #1-#10 structurally with zero shadow scripts', async () => {
  // M6 #2: Volumetric weight (42 x 27 x 7 cm = 1.323 kg) beats actual weight (0.730 kg)
  const hh = computeSteadyStateVolumetricHeadhaul2027({
    pkg_cm: { length_cm: 42, width_cm: 27, height_cm: 7, unit_weight_kg: 0.730 },
    fx_cny_per_usd: 6.7152,
    order_units: 100,
    is_wood_or_magnetic: false,
  });
  assert.ok(Math.abs(hh.volumetric_kg_per_unit - 1.323) < 1e-6);
  assert.ok(Math.abs(hh.chargeable_kg_per_unit - 1.323) < 1e-6, 'Must bill volumetric 1.323 kg, never 0.730 kg actual');
  assert.ok(hh.amount_usd > (0.730 * 11.0) / 6.7152 + 0.5, 'Headhaul USD must reflect volumetric weight + bond');

  // M6 #1 & #10: Unverified accessories stay pending (0 complete sets), and undated quotes get expires_at: null
  const incompleteQuote = normalizeCanonical1688QuoteInput({
    quote_id: 'q-syn-incomplete-50pc',
    form_id: 'form-syn-press',
    factory_id: 'fac-press-1',
    supplier_name: '某木制品厂',
    unit_price_cny: 42,
    order_units: 100,
    fx_cny_per_usd: 6.7152,
    pkg: { length_in: 15, width_in: 11, height_in: 4, unit_weight_lb: 4.5 },
    observed_at: '2026-11-28',
    expires_at: '2026-12-28', // Artificial expiry without supplier_stated_expiry: true must be cleared to null!
    vision_inspection: {
      spec_match_verdict: 'mismatch',
      component_gaps: ['图示仅见 19 件与 35 件，未核实 50 件齐套配件'],
    },
  });
  assert.equal(incompleteQuote.expires_at, null, 'M6 #10: Undated 1688 quote must have expires_at: null');
  assert.equal(incompleteQuote.actual_complete_sets, 0, 'M6 #1: Unverified kit accessories cannot claim 100 complete sets');
  assert.notEqual(incompleteQuote.quote_status, 'verified');

  const toteForm = { form_id: 'form-syn-tote', product_family_key: 'syn-tote', label: '合成帆布陶艺包',
    buyer_task: 'Carry pottery tools upright', leaf_node_path: '111111',
    saleable_set_composition: [{ component_id: 'tote', qty_per_saleable_set: 1 }] };
  const toteScope = { ...toteForm, spec_version: 1, spec_sha256: specificationSha256(toteForm) };
  const observedQuote = bindQuoteEvidence({
    quote_id: 'q-syn-tote-ok',
    redacted_screenshot_path: SYNTHETIC_QUOTE_IMAGE,
    form_id: 'form-syn-tote',
    factory_id: 'fac-tote-1',
    supplier_name: '某帆布箱包厂',
    unit_price_cny: 70,
    order_units: 100,
    fx_cny_per_usd: 6.7152,
    pkg: { length_cm: 42, width_cm: 27, height_cm: 7, unit_weight_kg: 0.730 },
    observed_at: '2026-11-01',
    accessories_verified_complete: true,
    ui_readback: { logged_in: true, viewport_width_px: 1600, selected_sku_row_visible: true,
      settlement_bar_visible: true, applied_quantity_confirmed: true },
    vision_inspection: { spec_match_verdict: 'match', component_gaps: [] },
    raw_readback_ref: 'rb-syn-tote-1', offer_id: 'offer-tote', sku_label: '帆布包一套',
    goods_cny_total: 7000, sku_lines: [{ offer_id: 'offer-tote', sku_id: 'tote-single', component_id: 'tote', qty_per_saleable_set: 1,
      ordered_qty: 100, moq_qty: 100, pack_multiple: 1, unit_price_cny: 70, regular_goods_promo_false: true }],
  }, toteScope);
  const verifiedQuote = normalizeCanonical1688QuoteInput(observedQuote, { form: toteScope });
  assert.equal(verifiedQuote.expires_at, null);
  assert.equal(verifiedQuote.quote_status, 'verified');
  assert.equal(verifiedQuote.actual_complete_sets, 100);

  // M6 #5: Truncated pagination (both flat hasMore and native SellerSprite page.hasMore) stays unsupported;
  // full multi-page [P1(hasMore:true, nextCursor:40), P2(cursor:40, hasMore:false)] deduplicates row.parent and strips excluded ASINs
  const truncatedDemand = buildVerifiedComparableDemandMetric({
    pages: [{
      page: { cursor: 0, nextCursor: 40, hasMore: true },
      items: [
        { asin: 'B0SYNMAN01', parent: 'B0SYNPAR01', monthlySales: 500, title: 'Beechwood Umbrella Yarn Swift' },
      ],
    }],
    excluded_asins: [],
    evidence: ['ev-ss-1'],
  });
  assert.equal(truncatedDemand.supported, false, 'M6 #5: Unfetched page 2 (page.hasMore=true) must not claim supported full demand');

  const gappedMultiPage = buildVerifiedComparableDemandMetric({
    pages: [
      { page: { cursor: 0, nextCursor: 40, hasMore: true }, items: [{ asin: 'B0SYNMAN01', parent: 'B0SYNPAR01', monthlySales: 500 }] },
      { page: { cursor: 80, hasMore: false }, items: [{ asin: 'B0SYNMAN02', parent: 'B0SYNPAR02', monthlySales: 100 }] },
    ],
    excluded_asins: [],
    evidence: ['ev-ss-gap'],
  });
  assert.equal(gappedMultiPage.supported, false, 'M6 #5: Skipped intermediate cursor page must stay unsupported');

  const cleanDemand = buildVerifiedComparableDemandMetric({
    sort: 'monthly_sales_desc',
    pages: [
      {
        page: { cursor: 0, nextCursor: 40, hasMore: true },
        items: [
          { asin: 'B0SYNMAN01', parent: 'B0SYNPAR01', monthlySales: 900, title: 'Beechwood Umbrella Yarn Swift - Natural' },
          { asin: 'B0SYNELEC1', parent: 'B0SYNELECP', monthlySales: 391, title: 'Electric Yarn Ball Winder' },
          { asin: 'B0SYNCOMB1', parent: 'B0SYNCOMBP', monthlySales: 290, title: 'Swift and Ball Winder Combo Kit' },
        ],
      },
      {
        page: { cursor: 40, hasMore: false },
        items: [
          { asin: 'B0SYNMAN02', parent: 'B0SYNPAR01', monthlySales: 120, title: 'Beechwood Umbrella Yarn Swift - Walnut' },
          { asin: 'B0SYNMAN03', parent: 'B0SYNPAR03', monthlySales: 85, title: 'Tabletop Wooden Umbrella Swift' },
        ],
      },
    ],
    excluded_asins: ['B0SYNELEC1', 'B0SYNCOMB1'],
    evidence: ['ev-ss-full'],
  });
  assert.equal(cleanDemand.supported, true, 'Multi-page [P1(hasMore:true), P2(hasMore:false)] must be supported');
  assert.equal(cleanDemand.value, 985, 'M6 #5: Must deduplicate row.parent (max(900,120)=900 + 85 = 985) and exclude electric/combo ASINs');

  // M6 #7: < 30% Gate-1B candidate hard-blocked before paid post-Gate-1B OpenAI calls
  const gateStop = preflightCandidateForPaidOpenAi({
    form_id: 'form-syn-lowmargin',
    reference_price_usd: 35.99,
    scenarios: [{
      price_usd: 35.99,
      pkg: { length_in: 14, width_in: 10, height_in: 4, unit_weight_lb: 4.5 },
      goods_cny_per_unit: 95,
      fx_cny_per_usd: 6.7152,
      fee_category: 'Home and Kitchen',
      return_ratio: 0.04,
    }],
  });
  assert.equal(gateStop.eligible_for_paid_openai, false);
  assert.equal(gateStop.stop_reason, 'missing_source_receipts');

  const browseOnly = { ...electronicsScenario, fee_category: 'Arts, Crafts & Sewing' };
  const browseCosts = buildCanonicalEvergreenScenario2027(browseOnly).calculation;
  assert.ok(browseCosts.pending_lines.includes('returns_processing'));
  assert.equal(browseCosts.margin, null);
  assert.equal(preflightCandidateForPaidOpenAi({ reference_price_usd: 39.99, scenarios: [browseOnly] }).stop_reason, 'missing_source_receipts');

  // End-to-end assembleAndCommitLiveBatch + CLI assemble-live-batch (#3 peer ruling, #4 zero margin divergence, #6 exact bids, #8/#9 trademark & SP-API hard ban, #10 2026-12-02 re-eval)
  const tmpDir = mkdtempSync(join(tmpdir(), 'live-asm-'));
  try {
    const synBatch = JSON.parse(readFileSync(resolve('fixtures/synthetic-batch.json'), 'utf8'));
    const mkBaseCand = (id, label) => {
      const c = structuredClone(synBatch.candidates[0]);
      c.id = id;
      c.label = label;
      return c;
    };

    // Candidate 1: Viable tote with volumetric weight + peer comparability ruling excluding $66.99 birch peer (#2, #3, #4, #6, #10)
    const candTote = mkBaseCand('form-syn-tote', '合成帆布陶艺包');
    candTote.screening.reference_price_usd = {
      value: 39.99,
      supported_price_range: [39.99, 39.99],
      unit: 'USD',
      evidence: ['synthetic-evidence'],
      matched_spec: true,
      target_variant_asin: 'B0SYNTOTE1',
      fulfillment_channel: 'FBA',
      sales_history_supported: true,
    };

    // Candidate 2: Proven trademark conflict (#8) -> must be excluded
    const candTm = mkBaseCand('form-syn-tm-conflict', '合成商标冲突款');

    // Candidate 3: SP-API US category sale prohibition (#9) -> must be excluded
    const candSpBan = mkBaseCand('form-syn-sp-ban', '合成禁售限制款');

    const dbPath = join(tmpDir, 'live-asm.sqlite');
    const reportDir = join(tmpDir, 'report');
    const batchOutPath = join(tmpDir, 'assembled.batch.json');
    const specPath = join(tmpDir, 'live-spec.json');
    const photo = Buffer.from(TINY_PNG_B64, 'base64');
    writeFileSync(join(tmpDir, 'exhibit.png'), photo);
    const rawSsReceiptPath = join(tmpDir, 'raw-ss-tote.json');
    writeFileSync(rawSsReceiptPath, JSON.stringify({
      billing: { chargedUnits: 1, remainingUnits: 450 },
      data: {
        page: { cursor: 0, hasMore: false, size: 40 },
        items: [
          { asin: 'B0SYNTOTE1', parent: 'B0SYNTOTE1', price: 39.99, monthlySales: 420, title: 'Synthetic Canvas Pottery Tool Tote', availableDate: '2023-01-01', fulfillment: 'FBA' },
          { asin: 'B0SYNBIRCH', parent: 'B0SYNBIRCH', price: 66.99, monthlySales: 110, title: 'Synthetic Birch Peer', availableDate: '2023-01-01', fulfillment: 'FBA' },
          { asin: 'B0SYNSPBAN', parent: 'B0SYNSPBAN', price: 40.00, monthlySales: 50, title: 'Synthetic Restricted Item' },
        ],
      },
    }, null, 2));

    candTote.bids.entries = [{ query: 'pottery tool bag', volume: { value: 1200 }, sellersprite: { value: 0.63, low: 0.54, high: 0.72 } }];
    const toteProof = selectionEvidenceFixture({
      dir: tmpDir, candidate: candTote, form: toteScope,
      asOfDate: '2026-12-02', items: JSON.parse(readFileSync(rawSsReceiptPath, 'utf8')).data.items, excluded: ['B0SYNSPBAN', 'B0SYNBIRCH'], returnRatio: 0.0369,
    });
    const parcel = toteProof.sp_api_calibration_inputs.catalogItemRaw.dimensions[0].package;
    for (const [side, cm] of Object.entries({ length: 42, width: 27, height: 7 })) parcel[side] = { value: cm, unit: 'centimeters' };
    parcel.weight = { value: 0.73, unit: 'kilograms' };
    writeFileSync(join(tmpDir, toteForm.form_id + '-catalogItemRaw.json'), JSON.stringify(toteProof.sp_api_calibration_inputs.catalogItemRaw));
    const evidenceDb = openSelectionStore(':memory:');
    let trademarkEntry, restrictionEntry;
    try {
      trademarkEntry = investigation(evidenceDb, tmpDir, candTm.id);
      const form = evidenceDb.getCandidateForm(candTm.id);
      const packets = deepReceipts(form);
      const rights = packets['rights-prescreen'];
      const output = structuredClone(rights.receipt.result);
      output.trademark_conflicts = { status: 'proven_conflict', prescreen_completed: true, registry_unavailable: false,
        summary: '命中目标规格在期注册图形商标。', citations: [{ title: 'USPTO Reg', url: 'https://www.uspto.gov/trademarks',
          identifier: 'RN7777777', applies_to_target_spec: true, legal_status: 'active' }] };
      packets['rights-prescreen'] = taskLine('rights-prescreen', rights.input, output);
      trademarkEntry.step5_receipts = packets;
      restrictionEntry = investigation(evidenceDb, tmpDir, candSpBan.id);
      const asin = restrictionEntry.sp_api_calibration_inputs.asin;
      restrictionEntry.sp_api_calibration_inputs.restrictionsRaw = { asin, restrictions: [{ conditionType: 'new_new',
        reasons: [{ reasonCode: 'NOT_ELIGIBLE', message: 'This product type is prohibited from sale in the US marketplace.' }] }] };
      writeFileSync(join(tmpDir, candSpBan.id + '-restrictionsRaw.json'), JSON.stringify(restrictionEntry.sp_api_calibration_inputs.restrictionsRaw));
    } finally { evidenceDb.close(); }
    writeFileSync(specPath, JSON.stringify({
      as_of_date: '2026-12-02', // Tests M6 #10: quotes observed 2026-11-01 with expires_at: null remain valid on 2026-12-02!
      batch_id: 'syn-live-20261128',
      allow_synthetic_ids: true,
      raw_receipt_files: ['raw-ss-tote.json'],
      candidates: [
        {
          candidate: candTote,
          ...toteProof,
          target_variant_main_image: { asin: 'B0SYNTOTE1', file: 'exhibit.png', sha256: sha256Hex(photo) },
          raw_receipt_files: ['raw-ss-tote.json', ...toteProof.raw_receipt_files],
          form: toteForm,
          leads: [{
            lead_id: 'ld-syn-tote-kw',
            source_channel: 'keyword_library',
            source_ref: 'https://www.sellersprite.com/syn-tote',
            phrase_or_title: 'pottery tool tote bag',
            observed_at: '2026-11-28',
            disposition: 'product',
          }],
          quotes_1688: [{ ...observedQuote, redacted_screenshot_path: 'exhibit.png', redacted_webp_sha256: sha256Hex(photo) }],
          scenario_builders: [
            {
              id: 'sc-tote-3999',
              quote_id: 'q-syn-tote-ok',
              target_variant_asin: 'B0SYNTOTE1',
              fee_category: 'Home and Kitchen',
              evidence: ['synthetic-evidence'],
            },
          ],
          exact_cpc_entries: [
            { query: 'pottery tool bag', monthly_volume: 1200, exact_bid_usd: 0.63, bid_min_usd: 0.54, bid_max_usd: 0.72, source: 'sellersprite', evidence: ['synthetic-evidence'] },
          ],
          demand_pages: {
            sort: 'monthly_sales_desc',
            page_files: ['raw-ss-tote.json'],
            excluded_asins: ['B0SYNSPBAN'],
            niche: 'Synthetic Canvas Pottery Tool Tote',
            period: '2026-10-30/2026-11-28',
            evidence: ['synthetic-evidence'],
          },
          peer_comparability_rulings: [
            { peer_asin: 'B0SYNBIRCH', status: 'confirmed_excluded', source: 'owner_audit', reason: '异材质桦木款，剔除同规格定价上限' },
          ],
        },
        trademarkEntry,
        restrictionEntry,
      ],
    }, null, 2));

    let cliOut = '';
    let cliErr = '';
    const code = await runPhase2Cli(
      ['assemble-live-batch', '--db', dbPath, '--spec', specPath, '--report-dir', reportDir, '--batch-out', batchOutPath],
      { stdout: { write: s => { cliOut += s; } }, stderr: { write: s => { cliErr += s; } } },
    );
    assert.equal(code, 0, cliErr || cliOut);

    const firstReceipt = JSON.parse(readFileSync(join(reportDir, 'receipt.json')));
    const mirrorDir = join(tmpDir, 'mirror');
    const mirrored = await runCliMem(['export-report', '--db', dbPath, '--batch', batchOutPath, '--output', mirrorDir,
      '--profile', 'docs/design/reference-profile.r59.draft.json', '--verify-result', firstReceipt.result_sha256,
      '--verify-html', firstReceipt.html_sha256]);
    assert.equal(mirrored.code, 0, mirrored.stderr);
    const mirroredHtml = readFileSync(join(mirrorDir, 'index.html'), 'utf8');
    assert.match(mirroredHtml, /亚马逊目标变体主图/);
    assert.match(mirroredHtml, /1688 选定规格与百套结算截图/);
    assert.ok(mirroredHtml.includes(TINY_PNG_B64));

    const reportResult = JSON.parse(readFileSync(join(reportDir, 'result.json'), 'utf8'));
    const toteScored = reportResult.candidates.find(c => c.candidate_id === 'form-syn-tote');
    const tmScored = reportResult.candidates.find(c => c.candidate_id === 'form-syn-tm-conflict');
    const spBanScored = reportResult.candidates.find(c => c.candidate_id === 'form-syn-sp-ban');

    const marginOf = c => c.diagnostics?.economics?.margin_range ?? c.operating_periods?.[0]?.diagnostics?.economics?.margin_range ?? null;
    const toteMarginRange = marginOf(toteScored);
    assert.ok(Array.isArray(toteMarginRange), 'Expected tote margin_range array');

    // M6 #3: $66.99 birch scenario excluded from active margin upper bound (~57.5% excluded -> ~31.1% active)
    assert.ok(toteMarginRange[1] < 0.40, `M6 #3: Excluded $66.99 birch peer must not inflate margin upper bound above 40% (got ${toteMarginRange[1]})`);
    const toteExpected = buildCanonicalEvergreenScenario2027({ id: 'tote-check', quote_id: observedQuote.quote_id,
      price_usd: 39.99, pkg_cm: observedQuote.pkg, fx_cny_per_usd: 6.7152, goods_cny_per_unit: 70,
      fee_category: 'Home and Kitchen', return_ratio: 0.0369 }).calculation.margin;
    assert.equal((toteMarginRange[0] * 100).toFixed(2), (toteExpected * 100).toFixed(2));
    assert.equal(toteMarginRange[0], toteMarginRange[1], 'Only the canvas quote and its surviving visual peer set the margin.');

    // M6 #5 + #6: Demand metric scores cleanly in scoring.mjs AND exact CPC bounds preserved on canonical cand.bids
    const demandScoredItem = (toteScored.items ?? toteScored.operating_periods?.[0]?.items ?? []).find(it => it.id === 'purchase_demand_scale');
    assert.equal(demandScoredItem?.status, 'scored', `Expected purchase_demand_scale to be scored, got ${JSON.stringify(demandScoredItem)}`);
    assert.equal(demandScoredItem?.input?.value, 420);
    const assembledBatch = JSON.parse(readFileSync(batchOutPath, 'utf8'));
    const toteBuilt = assembledBatch.candidates.find(c => c.id === 'form-syn-tote');
    assert.deepEqual(toteBuilt.exact_cpc_bounds_summary[0].raw_bid_range_usd, [0.54, 0.72]);
    assert.equal(toteBuilt.bids.entries[0].sellersprite.low, 0.54);
    assert.equal(toteBuilt.bids.entries[0].sellersprite.high, 0.72);
    assert.equal(toteBuilt.bids.entries[0].sellersprite.value, 0.63);

    // M6 #8 & #9: Proven trademark conflict AND SP-API US sale prohibition both exclude the candidate
    assert.equal(tmScored.queue, 'excluded', 'M6 #8: Proven trademark conflict must exclude candidate');
    assert.equal(tmScored.qualification.counts_toward_target, false);
    assert.equal(spBanScored.queue, 'excluded', 'M6 #9: SP-API US category sale ban must exclude candidate');
    assert.equal(spBanScored.qualification.counts_toward_target, false);

    // M6 #4 & #10: SQLite calibration_tracking margin_range matches report/result.json to 1e-12, and quote expires_at is null
    const stCheck = openSelectionStore(dbPath, { readOnly: true });
    try {
      const calRows = stCheck.listCalibrationTracking({ batch_id: 'syn-live-20261128' });
      assert.equal(calRows.length, 3);
      for (const sc of reportResult.candidates) {
        const cal = calRows.find(r => r.form_id === sc.candidate_id);
        assert.ok(cal, `Missing calibration_tracking row for ${sc.candidate_id}`);
        assert.deepEqual(
          cal.pre_ad_margin_range,
          marginOf(sc),
          `M6 #4: Zero divergence required between report/result.json and calibration_tracking on ${sc.candidate_id}`,
        );
      }
      const savedQuotes = stCheck.getQuotesForForm('form-syn-tote');
      assert.equal(savedQuotes[0].expires_at, null, 'M6 #10: Persisted quote must have expires_at === null');
      assert.equal(stCheck.getSummary().quota.ss_mcp_units, 1, 'Raw SellerSprite receipt must be auto-ledgered once without shadow scripts');
    } finally {
      stCheck.close();
    }

    // M6 #1 & #10 SQLite in-place remediation: if a prior shadow script wrote a hardcoded expires_at or premature
    // verified complete-kit status on the same quote_id, re-running assemble-live-batch remediates the SQLite row.
    const stDirty = openSelectionStore(dbPath);
    try {
      stDirty.db.prepare(
        `UPDATE sourcing_quotes_1688 SET expires_at = '2026-12-01', quote_status = 'verified', actual_complete_sets = 100 WHERE quote_id = 'q-syn-tote-ok'`,
      ).run();
    } finally {
      stDirty.close();
    }
    const specRemediate = JSON.parse(readFileSync(specPath, 'utf8'));
    specRemediate.candidates[0].quotes_1688 = [{
      ...observedQuote,
      redacted_screenshot_path: 'exhibit.png',
      accessories_verified_complete: false,
      supplier_stated_expires_at: null,
    }];
    writeFileSync(specPath, JSON.stringify(specRemediate, null, 2));

    let remErr = '';
    const remCode = await runPhase2Cli(
      ['assemble-live-batch', '--db', dbPath, '--input', specPath],
      { stdout: { write: () => {} }, stderr: { write: s => { remErr += s; } } },
    );
    assert.equal(remCode, 0, remErr);

    const stVerifyRem = openSelectionStore(dbPath, { readOnly: true });
    try {
      const remQuote = stVerifyRem.getQuoteById('q-syn-tote-ok');
      assert.equal(remQuote.expires_at, null, 'M6 #10: Existing SQLite quote expires_at must be remediated to null');
      assert.equal(remQuote.quote_status, 'pending', 'M6 #1: Unverified accessories quote must be remediated to pending');
      assert.equal(remQuote.actual_complete_sets, 0);
    } finally {
      stVerifyRem.close();
    }

    // Two-line SellerSprite MCP receipt (`{payload}\n{"billing":{...}}`) + per-candidate raw_receipt_files auto-union:
    const twoLineReceiptPath = join(tmpDir, 'raw-ss-two-line.json');
    const twoLinePayload = `${JSON.stringify({
      dataMode: 'NEAR_30_DAYS',
      items: [
        { asin: 'B0SYNTTE01', parent: 'B0SYNTTP01', units: 320, price: 42.99 },
        { asin: 'B0SYNTTE02', parent: 'B0SYNTTP02', units: 210, price: 45.99 },
        { asin: 'B0SYNBIRCH', parent: 'B0SYNBIRCH', units: 100, price: 66.99 },
      ],
      page: { cursor: 1, nextCursor: null, hasMore: false },
    })}\n${JSON.stringify({ billing: { chargedUnits: 1, remainingUnits: 474, requestId: 'syn-req-2line' } })}\n`;
    writeFileSync(twoLineReceiptPath, twoLinePayload, 'utf8');

    const twoLineSpecPath = join(tmpDir, 'two-line-spec.json');
    writeFileSync(twoLineSpecPath, JSON.stringify({
      batch_id: 'syn-two-line-20261128',
      as_of_date: '2026-11-28',
      candidates: [
        {
          candidate: {
            ...candTote,
            newcomer_cohort: {
              ...(candTote.newcomer_cohort ?? {}),
              qualified_members: [],
            },
            screening: {
              ...(candTote.screening ?? {}),
              reference_price_usd: {
                value: 42.99,
                target_variant_asin: 'B0SYNTTE01',
                evidence: ['raw-ss-two-line.json'],
              },
            },
          },
          raw_receipt_files: ['raw-ss-two-line.json'],
          quotes_1688: [{ ...observedQuote, redacted_screenshot_path: 'exhibit.png' }],
          scenario_builders: [
            {
              id: 'scen-tote-2line',
              label: '同材质帆布托特包（双行回执）',
              peer_asin: 'B0SYNTTE01',
              quote_id: 'q-syn-tote-ok',
              price_usd: 42.99,
              pkg_cm: { length_cm: 42, width_cm: 27, height_cm: 7, unit_weight_kg: 0.73 },
              fx_cny_per_usd: 6.7152,
              goods_cny_per_unit: 70,
              fee_category: 'Home and Kitchen',
              return_ratio: 0.0369,
              evidence: ['raw-ss-two-line.json'],
            },
          ],
          demand_pages: {
            sort: 'monthly_sales_desc',
            page_files: ['raw-ss-two-line.json'],
            excluded_asins: ['B0SYNBIRCH'],
            niche: 'Synthetic Two-Line Tote',
            period: '2026-10-30/2026-11-28',
            evidence: ['raw-ss-two-line.json'],
          },
        },
      ],
    }, null, 2));

    let twoLineErr = '';
    const twoLineCode = await runPhase2Cli(
      ['assemble-live-batch', '--db', dbPath, '--input', twoLineSpecPath],
      { stdout: { write: () => {} }, stderr: { write: s => { twoLineErr += s; } } },
    );
    assert.equal(twoLineCode, 0, `Two-line MCP receipt must ingest cleanly without shadow scripts: ${twoLineErr}`);
    assert.equal(
      extractItemCategoryRoot({ rootCategory: '165793011', rootCategoryLabel: 'Toys & Games' }),
      extractItemCategoryRoot({ categoryId: 'toys-and-games' }),
      'SellerSprite keepa_trend numeric rootCategory + rootCategoryLabel must match asin_detail categoryId slug',
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sales-floor termination needs a sorted, contiguous monthly-sales receipt', () => {
  const get = (end, overrides = {}, sort = 'monthly_sales_desc') => buildVerifiedComparableDemandMetric({
    sort, pages: [{ page: { cursor: 0, hasMore: true, ...overrides }, items: [{ asin: 'A', monthlySales: end }] }],
  });
  assert.equal(get(9).pagination_stopped_at_tail_floor, true);
  assert.equal(get(9).value, 9);
  assert.equal(get(10).supported, false);
  assert.equal(get(null).supported, false);
  const missingTail = buildVerifiedComparableDemandMetric({
    sort: 'monthly_sales_desc',
    pages: [{ page: { cursor: 0, hasMore: true }, items: [
      { asin: 'A', monthlySales: 0 }, { asin: 'B', monthlySales: null },
    ] }],
  });
  assert.equal(missingTail.pagination_stopped_at_tail_floor, false);
  assert.equal(get(9, { cursor: 40 }).supported, false);
  assert.equal(get(9, { hasMore: false }, 'rank').supported, false);
});

test('hand-entered margins cannot authorize paid Step 5', () => {
  const result = preflightCandidateForPaidOpenAi({
    form_id: 'synthetic-form', reference_price_usd: 49.99, scenarios: [{ margin: 0.75 }],
  });
  assert.equal(result.eligible_for_paid_openai, false);
});
