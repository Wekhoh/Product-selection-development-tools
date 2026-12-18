import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { formFromBatchCandidate } from '../src/candidate-specification.mjs';
import { openSelectionStore } from '../src/store.mjs';
import { scoreBatch } from '../src/scoring.mjs';
import { REPO_ROOT, loadR59Profile, loadSyntheticBatch, runCliMem, withTempDir, withTempDirAsync } from './helpers/test-fixtures.mjs';

function lead(key, options = {}) {
  return {
    synonym_cluster_key: key, canonical_label: key, primary_direction: 1,
    wave_id: 'syn-wave-1', lead_id: key, source_channel: 'syn-source-a',
    physical_spec: { material: 'A', structure: 'rigid', size: 'S', bundle: [1], color: 'blue' },
    ...options,
  };
}

function formInput(id, material = 'A') {
  return {
    form_id: id, label: id, buyer_task: 'Synthetic task', grade_or_material: material,
    saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }],
  };
}

function evaluation(store, form, qualification, revision = 59) {
  return store.recordEvaluation({
    form_id: form.form_id, profile_revision: revision, period_id: 'annual',
    evidence_bundle_sha256: form.spec_sha256, result_sha256: 'c'.repeat(64),
    qualification, queue_bucket: 'excluded', covered_weight: 0, supported_range: [0, 0],
  }).evaluation;
}

test('upgrading a form retargets active and queued leads atomically without binding an uninspected claim', t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  const pool = store.reservoir;
  const v1 = store.upsertCandidateForm(formInput('revision')).form;
  const binding = { form_id: v1.form_id, proposed_form_id: v1.form_id, proposed_spec_version: 1 };
  pool.upsertReservoirItem(lead('active', binding));
  const claim = pool.claimNextReservoirItem('in-progress');
  pool.expandInvestigatedLead(claim, [{ form: formInput('revision'), card_as_of_date: '2026-12-01' }]);
  pool.upsertReservoirItem(lead('queued', { ...binding, physical_spec: null }));
  const v2 = store.upsertCandidateForm(formInput('revision', 'B')).form;
  const rows = store.db.prepare('SELECT * FROM reservoir_items ORDER BY synonym_cluster_key').all();
  assert.deepEqual(rows.map(row => [row.target_spec_version, row.inspected_spec_sha256]), [[2, v2.spec_sha256], [2, null]]);
  assert.equal(JSON.parse(rows[0].merge_provenance_json)[0].proposed_spec_version, 1);
});

test('an active 1688 queue cannot inherit another paused surface or its form', t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  store.db.prepare("INSERT INTO surface_pause_state VALUES('reddit','LOGIN_EXPIRED_PAUSED','elsewhere','other login',?)").run(store._now());
  const queue = { status: 'CAPTCHA_PAUSED', paused_sku_hint: 'test' };
  const pause = store.reservoir.getActivePause(queue);
  assert.equal(pause.surface_id, '1688');
  assert.equal(pause.paused_form_id ?? null, null);
  assert.equal(pause.pause_reason ?? null, null);
  assert.equal(store.reservoir.getActivePause(null).surface_id, 'reddit');
});

test('a split lead resumes each form once and rejects a conflicting sibling without revising the stored forms', t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  store.reservoir.upsertReservoirItem(lead('generic-organizer', { physical_spec: null }));
  const claim = store.reservoir.claimNextReservoirItem('split-queue');
  const specifications = ['single', 'pair'].map(id => ({ form: formInput(id), card_as_of_date: '2026-11-28' }));
  assert.throws(() => store.reservoir.expandInvestigatedLead(claim, [specifications[0], specifications[0]]), /distinct form_id/);
  assert.equal(claim.form_id, null);
  store.reservoir.expandInvestigatedLead(claim, specifications);
  const rows = () => store.db.prepare('SELECT reservoir_id, form_id, target_spec_version, inspected_spec_sha256, card_as_of_date FROM reservoir_items ORDER BY form_id').all();
  const before = rows();
  store.reservoir.expandInvestigatedLead(claim, specifications.toReversed());
  assert.deepEqual(rows(), before);
  assert.throws(() => store.reservoir.expandInvestigatedLead(claim, [{ ...specifications[0] }, {
    ...specifications[1], form: formInput('pair', 'different material'),
  }]), /specification changed/);
  assert.deepEqual(rows(), before);
  assert.equal(store.getCandidateForm('pair').spec_version, 1);
});

test('unseen and pending pulls follow the presented specification through a restart', () => {
  withTempDir(dir => {
    const path = join(dir, 'queue.sqlite');
    const store = openSelectionStore(path);
    try {
      const input = formInput('syn-presented');
      store.upsertCandidateForm(input);
      store.markFormsPresented([input.form_id]);
      store.upsertCandidateForm(input);
      assert.equal(store.selectNextStoreBatch().selected_count, 0);
      assert.deepEqual(store.selectNextStoreBatch({ pendingPool: true }).pending_pool_form_ids, [input.form_id]);
      store.upsertCandidateForm({ ...input, grade_or_material: 'B' });
      assert.deepEqual(store.selectNextStoreBatch().selected.map(f => f.spec_version), [2]);
    } finally { store.close(); }
    const reopened = openSelectionStore(path);
    try {
      assert.equal(reopened.selectNextStoreBatch().pending_pool_total_count, 0);
      assert.deepEqual(reopened.db.prepare('SELECT spec_version FROM candidate_presentations').all().map(r => r.spec_version), [1]);
    } finally { reopened.close(); }
  });
});

test('a new material releases specification verdicts, while current evidence still excludes', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  for (const status of ['gate1a_rejected', 'gate1b_rejected', 'excluded', 'deferred', 'private_mold_reserved']) {
    const input = formInput('syn-' + status);
    const v1 = store.upsertCandidateForm(input).form;
    store.updateFormLifecycle(input.form_id, status, {
      gate1a_result: { gate_status: 'gate1a_rejected', specific_rights_conflict_proven: true },
      gate1b_result: { status: 'gate1b_rejected' }, sourcing_disposition: 'private_mold_reserved',
    });
    evaluation(store, v1, { mode: 'hard_excluded' });
    assert.equal(store.selectNextStoreBatch().selected_count, 0);
    const v2 = store.upsertCandidateForm({ ...input, grade_or_material: 'B' }).form;
    assert.equal(v2.lifecycle_status, 'discovered', status);
    assert.equal(v2.sourcing_disposition, null);
    assert.deepEqual(store.selectNextStoreBatch().selected.map(f => f.form_id), [input.form_id]);
    evaluation(store, v2, { mode: 'hard_excluded' });
    assert.equal(store.selectNextStoreBatch().selected_count, 0);
  }
});

test('legacy and mismatched evaluation receipts cannot archive or exclude another version', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  for (const revision of [58, 59]) {
    const input = formInput('syn-legacy-' + revision);
    const v1 = store.upsertCandidateForm(input).form;
    const ev = evaluation(store, v1, { mode: 'hard_excluded' }, revision);
    const setReceipt = receipt => store.db.prepare('UPDATE evaluations SET receipt_json = ? WHERE evaluation_id = ?')
      .run(JSON.stringify(receipt), ev.evaluation_id);
    const eligible = () => store.selectNextStoreBatch().selected.some(f => f.form_id === input.form_id);
    setReceipt({});
    assert.equal(eligible(), false);
    setReceipt({ form_spec_sha256: '0'.repeat(64) });
    assert.equal(eligible(), true);
    setReceipt({ form_spec_sha256: v1.spec_sha256 });
    assert.equal(eligible(), false);
    const v2 = store.upsertCandidateForm({ ...input, grade_or_material: 'B' }).form;
    assert.equal(eligible(), true);
    for (const mismatch of [{}, { spec_version: 1, form_spec_sha256: v2.spec_sha256 },
      { spec_version: 2, form_spec_sha256: v1.spec_sha256 }]) {
      setReceipt(mismatch);
      assert.equal(eligible(), true);
    }
    for (const version of [null, 2]) {
      setReceipt({ spec_version: version, form_spec_sha256: v2.spec_sha256 });
      assert.equal(eligible(), false, 'A matching hash still identifies v2 when the receipt has no version.');
    }
  }
});

test('a stored v1 decision cannot leave a revised form blocked by its unversioned lifecycle mirror', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  for (const status of ['gate1a_rejected', 'gate1b_rejected', 'excluded', 'deferred', 'private_mold_reserved']) {
    const input = formInput('syn-old-' + status);
    const v1 = store.upsertCandidateForm(input).form;
    const decision = { gate_status: 'gate1a_rejected', spec_sha256: v1.spec_sha256, specific_rights_conflict_proven: true };
    // Pre-Slice-1 databases kept the projection and the old, explicitly bound ruling after an upgrade.
    store.updateFormLifecycle(v1.form_id, status, { gate1a_result: decision, sourcing_disposition: 'private_mold_reserved' });
    store.db.prepare("UPDATE candidate_forms SET spec_version = 2, grade_or_material = 'B', lifecycle_spec_version = NULL, spec_sha256 = ? WHERE form_id = ?")
      .run('b'.repeat(64), v1.form_id);
    const v2 = store.getCandidateForm(v1.form_id);
    assert.ok(store.selectNextStoreBatch().selected.some(row => row.form_id === v2.form_id), status);
    assert.equal(v2.lifecycle_status, 'discovered', 'the form passed to the next gate must also be reopened');
    assert.equal(v2.effective_lifecycle_status, 'discovered');
    evaluation(store, v2, { mode: 'hard_excluded' });
    assert.ok(!store.selectNextStoreBatch().selected.some(row => row.form_id === v2.form_id), status);
  }
});

test('a deliberate current terminal lifecycle still blocks a form with older excluded evaluations', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  const input = formInput('syn-current-terminal');
  const v1 = store.upsertCandidateForm(input).form;
  evaluation(store, v1, { mode: 'hard_excluded' });
  store.upsertCandidateForm({ ...input, grade_or_material: 'B', lifecycle_status: 'deferred' });
  assert.equal(store.selectNextStoreBatch().selected_count, 0);
  store.upsertCandidateForm({ ...input, grade_or_material: 'C' });
  assert.equal(store.selectNextStoreBatch().selected_count, 1);
  store.updateFormLifecycle(v1.form_id, 'gate1b_rejected');
  assert.equal(store.selectNextStoreBatch().selected_count, 0);
});

test('saved scoring and receipt evidence distinguishes a strict date from an ordinary deferral', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  const batch = loadSyntheticBatch();
  batch.candidates = [batch.candidates[0]];
  batch.candidates[0].screening.strong_date_dependency.value = true;
  const id = batch.candidates[0].id;
  const form = store.upsertCandidateForm(formInput(id)).form;
  evaluation(store, form, { mode: 'deferred' });
  store.db.exec("UPDATE evaluations SET receipt_json = json_set(receipt_json, '$.strong_date_dependency', json('true'))");
  assert.equal(store.reservoir.isProductPermanentlyExcluded(id), true, 'explicit date evidence survives replay');
  store.db.exec("UPDATE evaluations SET receipt_json = json_remove(receipt_json, '$.strong_date_dependency')");
  assert.equal(store.reservoir.isProductPermanentlyExcluded(id), false, 'the generic screening sentence cannot ban a seasonal price change');
  const item = store.reservoir.upsertReservoirItem(lead(id, { form_id: id }));
  const reopened = store.reservoir.requestReservoirRecheck(item.reservoir_id);
  assert.equal(reopened.manual_recheck_requested, 1);
  store.db.exec("UPDATE evaluations SET qualification_json = '{\"mode\":\"deferred\"}'");
  assert.equal(store.reservoir.isProductPermanentlyExcluded(id), false, 'a generic deferred queue is specification-scoped');
  const condition = { id: 'strong_date_dependency', status: 'defer', input: { value: true } };
  store.db.prepare('UPDATE evaluations SET receipt_json = ?').run(JSON.stringify({
    screening: { conditions: [{ ...condition, input: { value: false } }] },
  }));
  assert.equal(store.reservoir.isProductPermanentlyExcluded(id), false);
  for (const screening of [{ conditions: [condition] }, { strong_date_dependency: { value: true } }]) {
    store.db.prepare('UPDATE evaluations SET receipt_json = ?').run(JSON.stringify({ screening }));
    assert.equal(store.reservoir.isProductPermanentlyExcluded(id), true);
  }
});

test('a supported date screen from scoring persists across materials; an unsupported observation stays open', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  for (const supported of [true, false]) {
    const batch = loadSyntheticBatch();
    const candidate = batch.candidates[0];
    candidate.id = 'syn-date-' + supported;
    candidate.screening.strong_date_dependency = { ...candidate.screening.strong_date_dependency, value: true, supported };
    batch.candidates = [candidate];
    const result = scoreBatch(batch, loadR59Profile());
    const form = store.upsertCandidateForm(formInput(candidate.id)).form;
    evaluation(store, form, { mode: result.candidates[0].queue });
    store.db.prepare('UPDATE evaluations SET receipt_json=? WHERE form_id=?')
      .run(JSON.stringify({ screening: result.candidates[0].screening }), candidate.id);
    assert.equal(result.candidates[0].queue === 'excluded', supported);
    store.upsertCandidateForm(formInput(candidate.id, 'B'));
    assert.equal(store.reservoir.isProductPermanentlyExcluded(candidate.id), supported);
    assert.equal(store.selectNextStoreBatch().selected.some(f => f.form_id === candidate.id), !supported);
  }
});

test('a full screening receipt preserves the statutory child exclusion across materials', t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  const batch = loadSyntheticBatch();
  const candidate = batch.candidates[0];
  candidate.max_target_age_years = 12;
  batch.candidates = [candidate];
  const score = scoreBatch(batch, loadR59Profile()).candidates[0];
  const form = store.upsertCandidateForm(formInput(candidate.id)).form;
  store.recordEvaluation({
    form_id: form.form_id, profile_revision: 59, period_id: 'annual',
    evidence_bundle_sha256: form.spec_sha256, result_sha256: 'c'.repeat(64),
    qualification: score.qualification, queue_bucket: score.queue, covered_weight: score.covered_weight,
    supported_range: score.supported_range, receipt: { screening: score.screening },
  });
  store.upsertCandidateForm(formInput(candidate.id, 'B'));
  assert.equal(store.selectNextStoreBatch().selected_count, 0);
});

test('statutory child and strict date decisions survive a specification change', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  for (const [source, evidence] of [
    ['gate', { gate_status: 'gate1a_rejected', gate0: { verdict: 'excluded_childrens_product', hard_exclusion: true } }],
    ['gate', { gate_status: 'deferred', reason: 'Strong holiday/date dependency (deferred, not excluded).' }],
    ['evaluation', { mode: 'hard_excluded', reason_code: 'children_product' }],
    ['evaluation', { mode: 'deferred', strong_date_dependency: true }],
  ]) {
    const input = formInput('syn-permanent-' + evidence.gate_status + '-' + evidence.mode);
    const v1 = store.upsertCandidateForm(input).form;
    if (source === 'gate') store.updateFormLifecycle(input.form_id, evidence.gate_status, { gate1a_result: evidence });
    else evaluation(store, v1, evidence);
    store.upsertCandidateForm({ ...input, grade_or_material: 'B' });
    assert.equal(store.selectNextStoreBatch().selected_count, 0, JSON.stringify(evidence));
  }
});

test('reopening an old queue backfills its actual version and historical count exactly once', () => {
  withTempDir(dir => {
    const path = join(dir, 'migration.sqlite');
    const old = openSelectionStore(path);
    const input = formInput('syn-before-migration');
    old.upsertCandidateForm(input);
    const current = old.upsertCandidateForm({ ...input, grade_or_material: 'B' }).form;
    old.db.exec("DROP TABLE candidate_presentations; UPDATE candidate_forms SET last_presented_at = '2025-01-01', presentation_count = 4");
    old.close();
    const readOnly = openSelectionStore(path, { readOnly: true });
    try {
      assert.equal(readOnly.selectNextStoreBatch({ pendingPool: true }).selected[0].presentation_count, 4);
      assert.equal(readOnly.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'candidate_presentations'").get(), undefined);
    } finally { readOnly.close(); }
    for (let run = 0; run < 2; run++) {
      const migrated = openSelectionStore(path);
      try {
        const [row] = migrated.selectNextStoreBatch({ pendingPool: true }).selected;
        assert.equal(row.spec_version, 2);
        assert.equal(row.spec_sha256, current.spec_sha256);
        assert.equal(row.presentation_count, 4);
        assert.equal(migrated.markFormsPresented([input.form_id]).updated_count, 0);
        assert.equal(migrated.db.prepare('SELECT count(*) AS n FROM candidate_presentations').get().n, 1);
      } finally { migrated.close(); }
    }
  });
});

test('independent waves merge color evidence once and retain separate physical variants', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  const pool = store.reservoir;
  const base = { ...lead('syn-cluster'), buyer_task: 'align a rail', saleable_components: ['blue square'],
    search_term_hints: ['rail square'], contains_wood_or_bamboo: 'unknown' };
  const first = pool.upsertReservoirItem(base);
  const other = { ...base, wave_id: 'syn-wave-2', lead_id: 'syn-other', source_channel: 'syn-source-b',
    canonical_label: 'Synthetic synonym', physical_spec: { ...base.physical_spec, color: 'teal' },
    buyer_task: 'align a saw', saleable_components: ['teal square'], contains_wood_or_bamboo: true,
    search_term_hints: ['rail square', 'track square'] };
  pool.upsertReservoirItem(other);
  const merged = pool.upsertReservoirItem(other);
  assert.equal(merged.reservoir_id, first.reservoir_id);
  assert.equal(merged.corroboration_count, 2);
  assert.deepEqual(JSON.parse(merged.curator_hints_json), {
    buyer_task: 'align a rail', saleable_components: ['blue square'], contains_wood_or_bamboo: 'unknown',
    search_term_hints: ['rail square', 'track square'],
  });
  assert.deepEqual(JSON.parse(merged.source_channels_json), ['syn-source-a', 'syn-source-b']);
  assert.deepEqual(JSON.parse(merged.merge_provenance_json).map(p => [p.wave_id, p.color]),
    [['syn-wave-1', 'blue'], ['syn-wave-2', 'teal']]);
  for (const [field, value] of Object.entries({ material: 'B', structure: 'folding', size: 'L', bundle: [2] })) {
    assert.throws(() => pool.upsertReservoirItem({ ...other, physical_spec: { ...other.physical_spec, [field]: value } }), /physical spec/i);
  }
  assert.equal(pool.claimNextReservoirItem().reservoir_id, first.reservoir_id);
  assert.equal(pool.claimNextReservoirItem(), null);
});

test('Track C retains a turn across restarts while higher-ranked discoveries continue to arrive', () => {
  withTempDir(dir => {
    const path = join(dir, 'fairness.sqlite');
    let store = openSelectionStore(path);
    try {
      const add = (key, rank, track) => store.reservoir.upsertReservoirItem(lead(key, { potential_rank: rank, promotion_track: track }));
      add('syn-high-1', 1, 'track_a_resonance');
      add('syn-steady', 999, 'track_c_steady_sample');
      assert.equal(store.reservoir.claimNextReservoirItem().canonical_label, 'syn-high-1');
      store.close();
      store = openSelectionStore(path);
      add('syn-high-2', 1, 'track_a_resonance');
      assert.equal(store.reservoir.claimNextReservoirItem().canonical_label, 'syn-steady');
      add('syn-steady-2', 999, 'track_c_steady_sample');
      assert.equal(store.reservoir.claimNextReservoirItem().canonical_label, 'syn-high-2');
    } finally { store.close(); }
  });
});

test('only a new specification or an explicit recheck releases a scratched specification', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  const pool = store.reservoir;
  for (const reason of ['below_margin', 'children_product', 'strong_date_dependency']) {
    const input = formInput('syn-' + reason);
    const v1 = store.upsertCandidateForm(input).form;
    const item = pool.upsertReservoirItem(lead(input.form_id, { form_id: input.form_id }));
    const claim = pool.claimNextReservoirItem();
    assert.equal(claim.reservoir_id, item.reservoir_id);
    const scratch = (scope, code) => pool.scratchReservoirItem(claim.reservoir_id, {
      scratch_scope: scope, scratch_reason_code: code, form_id: v1.form_id, spec_version: 1, spec_sha256: v1.spec_sha256,
    });
    if (reason === 'below_margin') {
      assert.throws(() => scratch('product_permanent', reason), /permanent/i);
      scratch('spec_version_only', reason);
      assert.equal(pool.claimNextReservoirItem(), null);
      assert.equal(store.selectNextStoreBatch().selected_count, 0);
      pool.requestReservoirRecheck(item.reservoir_id);
      assert.equal(pool.claimNextReservoirItem().target_spec_version, 1);
      scratch('spec_version_only', reason);
      const v2 = store.upsertCandidateForm({ ...input, grade_or_material: 'B' }).form;
      assert.deepEqual(store.selectNextStoreBatch().selected.map(f => f.spec_version), [2]);
      pool.upsertReservoirItem(lead(input.form_id, { form_id: input.form_id, wave_id: 'syn-later' }));
      const unchanged = store.db.prepare('SELECT * FROM reservoir_items WHERE reservoir_id = ?').get(item.reservoir_id);
      assert.equal(unchanged.target_spec_version, 1);
      assert.equal(unchanged.status, 'scratched_spec');
      assert.equal(pool.claimNextReservoirItem(), null);
      const newItem = pool.upsertReservoirItem(lead('syn-revised', { form_id: input.form_id, physical_spec: { material: 'B' } }));
      assert.equal(pool.claimNextReservoirItem().reservoir_id, newItem.reservoir_id);
      assert.equal(pool.claimNextReservoirItem(), null);
      assert.throws(() => scratch('spec_version_only', reason), /specification/i);
      pool.scratchReservoirItem(newItem.reservoir_id, { scratch_scope: 'spec_version_only', scratch_reason_code: reason,
        form_id: v2.form_id, spec_version: 2, spec_sha256: v2.spec_sha256 });
    } else {
      scratch('product_permanent', reason);
      store.upsertCandidateForm({ ...input, grade_or_material: 'B' });
      assert.throws(() => pool.requestReservoirRecheck(item.reservoir_id), /permanent/i);
      assert.equal(pool.claimNextReservoirItem(), null);
      assert.equal(store.selectNextStoreBatch().selected_count, 0);
    }
  }
});

test('reservoir claims honor current decisions and never dispatch an old physical lead for a newer form', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  const pool = store.reservoir;
  for (const source of ['gate1a', 'gate1b', 'lifecycle', 'evaluation', 'old-lead']) {
    const input = formInput('syn-claim-' + source);
    const form = store.upsertCandidateForm(input).form;
    pool.upsertReservoirItem(lead(input.form_id, { form_id: input.form_id }));
    const binding = { spec_version: 1, spec_sha256: form.spec_sha256 };
    if (source === 'gate1a') store.updateFormLifecycle(form.form_id, 'discovered', {
      gate1a_result: { ...binding, specific_rights_conflict_proven: true },
    });
    if (source === 'gate1b') store.updateFormLifecycle(form.form_id, 'discovered', {
      gate1b_result: { ...binding, status: 'gate1b_rejected' },
    });
    if (source === 'lifecycle') store.updateFormLifecycle(form.form_id, 'gate1a_rejected');
    if (source === 'evaluation') evaluation(store, form, { mode: 'hard_excluded' });
    if (source === 'old-lead') store.upsertCandidateForm({ ...input, grade_or_material: 'B' });
    assert.equal(pool.claimNextReservoirItem(), null, source);
  }
});

test('a reservoir lead containing a credential is rejected before it can be persisted', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  const pool = store.reservoir;
  for (const secret of ['Bearer ' + 'x'.repeat(32), 'sk-' + 'y'.repeat(40)]) {
    assert.throws(() => pool.upsertReservoirItem(lead('syn-secret', { potential_rationale_zh: secret })), /credential|secret|token/i);
  }
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM reservoir_items').get().n, 0);
});

test('the owner folder reads confirmed decisions live and consumes no claim or new-card slot', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  for (const decision of ['keep', 'sample_check', 'drop', 'pending_owner_review']) {
    const input = formInput('syn-' + decision);
    store.upsertCandidateForm(input);
    store.reservoir.upsertReservoirItem(lead(input.form_id, { form_id: input.form_id }));
    store.upsertCalibrationTracking({ form_id: input.form_id, system_verdict: 'pending_evidence',
      owner_decision: decision, owner_decision_source: decision === 'pending_owner_review' ? null : 'owner_confirmed' });
  }
  assert.deepEqual(store.reservoir.listDeepResearchFolder().map(r => r.owner_decision), ['keep', 'sample_check']);
  assert.deepEqual(store.selectNextStoreBatch({ limit: 1 }).selected.map(f => f.form_id), ['syn-pending_owner_review']);
  assert.equal(store.reservoir.claimNextReservoirItem().form_id, 'syn-pending_owner_review');
  assert.equal(store.reservoir.claimNextReservoirItem(), null);
  store.upsertCalibrationTracking({ form_id: 'syn-pending_owner_review', system_verdict: 'pending_evidence',
    owner_decision: 'keep', owner_decision_source: 'legacy_unknown' });
  store.upsertCalibrationTracking({ form_id: 'syn-keep', system_verdict: 'pending_evidence',
    owner_decision: 'drop', owner_decision_source: 'owner_confirmed' });
  assert.deepEqual(store.reservoir.listDeepResearchFolder().map(r => r.form_id), ['syn-sample_check']);
});

test('only the requested waiting reason resumes and owner holds, drops and deferred duplicates stay parked', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  const rows = new Map();
  for (const [id, reason, decision] of [['ready', 'wait_second_factory'], ['gallery', 'wait_1688_gallery'],
    ['held', 'wait_second_factory', 'hold'], ['dropped', 'wait_second_factory', 'drop'], ['duplicate', 'owner_deferred_duplicate']]) {
    const { form } = store.upsertCandidateForm(formInput(id));
    const row = store.reservoir.upsertReservoirItem(lead(id, { form_id: id, target_spec_version: form.spec_version }));
    rows.set(id, row.reservoir_id);
    store.db.prepare("UPDATE reservoir_items SET status='parked_pending_pool', scratch_reason_code=? WHERE reservoir_id=?").run(reason, row.reservoir_id);
    if (decision) store.upsertCalibrationTracking({ form_id: id, system_verdict: 'pending_evidence', owner_decision: decision,
      owner_decision_source: 'owner_confirmed' });
  }
  const filter = { waitReason: 'wait_second_factory' };
  assert.deepEqual(store.reservoir.resumeWaiting({ ...filter, dryRun: true }), [rows.get('ready')]);
  assert.equal(store.db.prepare("SELECT count(*) n FROM reservoir_items WHERE status='parked_pending_pool'").get().n, 5);
  assert.deepEqual(store.reservoir.resumeWaiting(filter), [rows.get('ready')]);
  assert.deepEqual(store.db.prepare("SELECT form_id FROM reservoir_items WHERE status='queued'").all().map(row => row.form_id), ['ready']);
});

test('a verified report stamps the whole delivered set only after all three bytestrings and receipt bindings match', t => {
  const store = openSelectionStore();
  t.after(() => store.close());
  const forms = ['syn-report-a', 'syn-report-b'].map(id => store.upsertCandidateForm(formInput(id)).form);
  const snapshots = forms.map(({ form_id, spec_version, spec_sha256 }) => ({ form_id, spec_version, spec_sha256 }));
  withTempDir(dir => {
    const hash = bytes => createHash('sha256').update(bytes).digest('hex');
    const html = '<html lang="zh">合成卡</html>\n';
    const result = JSON.stringify({ candidates: snapshots.map(f => ({ candidate_id: f.form_id })),
      qualifying_order: snapshots.map(f => f.form_id) });
    const receipt = {
      status: 'complete', html_sha256: hash(html), result_sha256: hash(result), presentation_specs: snapshots,
      outputs: { 'index.html': { sha256: hash(html), bytes: Buffer.byteLength(html) },
        'result.json': { sha256: hash(result), bytes: Buffer.byteLength(result) } },
    };
    const files = { 'index.html': html, 'result.json': result, 'receipt.json': JSON.stringify(receipt) };
    for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
    const expected = {
      report_dir: dir, forms: snapshots, report_html_sha256: hash(html), result_json_sha256: hash(result),
      receipt_json_sha256: hash(files['receipt.json']), astra_review_id: 'syn-review',
    };
    const deliver = (overrides = {}) => store.reservoir.commitVerifiedReportPresentation({ ...expected, ...overrides });
    const empty = () => {
      assert.equal(store.db.prepare('SELECT count(*) AS n FROM candidate_presentations').get().n, 0);
      assert.ok(forms.every(f => store.getCandidateForm(f.form_id).last_presented_at === null));
    };
    for (const [name, bytes] of Object.entries(files)) {
      const path = join(dir, name);
      unlinkSync(path);
      assert.throws(() => deliver(), /ENOENT|missing/i);
      empty();
      writeFileSync(path, bytes + ' ');
      assert.throws(() => deliver(), /SHA-256/);
      empty();
      writeFileSync(path, bytes);
    }
    for (const bad of [
      { ...receipt, html_sha256: 'a'.repeat(64) },
      { ...receipt, outputs: { ...receipt.outputs, 'result.json': { sha256: 'b'.repeat(64) } } },
      { ...receipt, status: 'incomplete' },
    ]) {
      const bytes = JSON.stringify(bad);
      writeFileSync(join(dir, 'receipt.json'), bytes);
      assert.throws(() => deliver({ receipt_json_sha256: hash(bytes) }), /receipt/i);
      empty();
    }
    writeFileSync(join(dir, 'receipt.json'), files['receipt.json']);
    // A failure on the second insert must also roll back the first and its legacy projection.
    store.db.exec(`CREATE TRIGGER refuse_last BEFORE INSERT ON candidate_presentations
      WHEN NEW.form_id = 'syn-report-b' BEGIN SELECT RAISE(ABORT, 'synthetic second insert failure'); END`);
    assert.throws(() => deliver(), /second insert/);
    empty();
    store.runInTransaction(() => {
      assert.throws(() => deliver(), /second insert/);
    });
    empty();
    store.db.exec('DROP TRIGGER refuse_last');
    store.markFormsPresented([forms[0].form_id]); // A plain queue export can subsequently acquire verified proof.
    const makeLead = (form, key) => store.reservoir.upsertReservoirItem(lead(key, { form_id: form.form_id }));
    const queued = makeLead(forms[0], 'syn-exported-lead');
    assert.equal(store.reservoir.claimNextReservoirItem()?.reservoir_id, queued.reservoir_id);
    const reviewed = makeLead(forms[1], 'syn-verified-lead');
    deliver();
    assert.equal(store.reservoir.claimNextReservoirItem(), null);
    deliver();
    store.markFormsPresented(snapshots);
    const rows = store.db.prepare('SELECT * FROM candidate_presentations ORDER BY form_id').all();
    assert.equal(rows.length, 2);
    for (const [i, row] of rows.entries()) {
      assert.equal(row.spec_sha256, snapshots[i].spec_sha256);
      assert.equal(row.delivery_kind, 'report_verified');
      assert.equal(row.astra_review_id, 'syn-review');
      assert.equal(row.presentation_count, 1);
      assert.equal(hash(readFileSync(row.report_html_path)), row.report_html_sha256);
      assert.equal(row.receipt_json_sha256, expected.receipt_json_sha256);
      assert.equal(store.getCandidateForm(row.form_id).presentation_count, 1);
    }
    store.upsertCalibrationTracking({ form_id: reviewed.form_id, system_verdict: 'pending_evidence',
      owner_decision: 'drop', owner_decision_source: 'owner_confirmed' });
    store.reservoir.requestReservoirRecheck(reviewed.reservoir_id);
    assert.equal(store.reservoir.claimNextReservoirItem()?.reservoir_id, reviewed.reservoir_id);
    const changed = store.upsertCandidateForm(formInput(forms[1].form_id, 'B')).form;
    assert.throws(() => deliver(), /specification/i);
    assert.throws(() => deliver({ forms: [snapshots[0], changed] }), /specification/i);
    assert.deepEqual(store.selectNextStoreBatch().selected.map(f => f.spec_version), [2]);
  });
});

test('the phase2 report publisher supplies the digests and specifications required to record its qualifying cards', async () => {
  await withTempDirAsync('verified-replay-', async dir => {
    const path = join(dir, 'test.sqlite'), report = join(dir, 'report');
    const original = openSelectionStore(path);
    try {
      for (const candidate of loadSyntheticBatch().candidates) original.upsertCandidateForm(formFromBatchCandidate(candidate));
    } finally { original.close(); }
    const replay = await runCliMem(['export-report', '--db', path, '--batch', join(REPO_ROOT, 'fixtures', 'synthetic-batch.json'),
      '--profile', join(REPO_ROOT, 'docs', 'design', 'reference-profile.r59.draft.json'), '--output', report]);
    assert.equal(replay.code, 0, replay.stderr);
    const { exported } = JSON.parse(replay.stdout);
    const receipt = JSON.parse(readFileSync(join(report, 'receipt.json')));
    const store = openSelectionStore(path);
    try {
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM candidate_presentations').get().n, 0);
      const result = store.reservoir.commitVerifiedReportPresentation({
        report_dir: report, forms: receipt.presentation_specs, astra_review_id: 'synthetic-gate-4',
        receipt_json_sha256: exported.receipt_json_sha256, report_html_sha256: exported.html_sha256, result_json_sha256: exported.result_sha256,
      });
      assert.equal(result.updated_count, 2);
      const stored = store.db.prepare("SELECT form_id FROM candidate_presentations WHERE delivery_kind = 'report_verified' ORDER BY form_id").all();
      assert.deepEqual(stored.map(r => r.form_id), ['synthetic-complete', 'synthetic-range']);
    } finally { store.close(); }
  });
});

test('Slice 3 store invariants: live readOnly sees --stop immediately, V2 candidate_forms columns persist, exact verdict Set holds, and queue_state syncs surface_pause_state', () => {
  withTempDir('slice3-store-', dir => {
    const dbFile = join(dir, 'live-stop.sqlite');
    const writer = openSelectionStore(dbFile);
    let liveReader = null;
    try {
      writer.db.prepare(`INSERT INTO selection_runs(batch_id,as_of_date,target,status,report_dir,dispatch_frozen,updated_at)
        VALUES('live-run','2026-12-05',3,'running','unused-report',0,'2026-12-05T16:00:00Z')`).run();
      liveReader = openSelectionStore(dbFile, { readOnly: true });
      assert.equal(liveReader.db.prepare('SELECT dispatch_frozen FROM selection_runs WHERE batch_id=?').get('live-run').dispatch_frozen, 0);
      writer.db.prepare('UPDATE selection_runs SET dispatch_frozen=1 WHERE batch_id=?').run('live-run');
      assert.equal(
        liveReader.db.prepare('SELECT dispatch_frozen FROM selection_runs WHERE batch_id=?').get('live-run').dispatch_frozen,
        1,
        'Long-running readOnly connection without useImmutableSnapshot must observe --stop (dispatch_frozen=1) immediately',
      );

      const savedForm = writer.upsertCandidateForm({
        form_id: 'v2-struct-form',
        label: 'Walnut Magnetic Knife Strip',
        buyer_task: 'Hold kitchen knives on wall',
        saleable_set_composition: [{ component_id: 'strip', qty_per_saleable_set: 1 }],
        contains_wood_or_bamboo: 'yes',
        contains_magnet: true,
        fba_rate_card_family: 'standard',
        canonical_fee_category: 'Home and Kitchen',
        physical_dimensions_mm: { length_mm: 400, width_mm: 45, height_mm: 20 },
      }).form;
      assert.equal(savedForm.contains_wood_or_bamboo, 1);
      assert.equal(savedForm.contains_magnet, 1);
      assert.equal(savedForm.fba_rate_card_family, 'standard');
      assert.equal(savedForm.canonical_fee_category, 'Home and Kitchen');
      assert.match(savedForm.physical_dimensions_mm_json, /400/);

      // Exact POSITIVE/NEGATIVE verdict Sets never substring-misclassify custom positive labels containing "drop" or "hold"
      writer.upsertCalibrationTracking({
        form_id: 'v2-struct-form',
        spec_sha256: savedForm.spec_sha256,
        spec_version: savedForm.spec_version,
        system_verdict: 'qualifying',
        owner_decision: 'keep',
        owner_decision_source: 'owner_confirmed',
      });
      assert.equal(writer.getCalibrationRetrospectiveSummary().owner_accepted_count, 1);

      writer.pauseQueue('gate1b_1688_queue', 'Slider verification required', {
        paused_form_id: 'v2-struct-form',
        paused_sku_hint: 'strip',
      });
      const activePause = writer.reservoir.getActivePause();
      assert.equal(activePause?.surface_id, '1688');
      assert.equal(activePause?.status, 'CAPTCHA_PAUSED');
      writer.resumeQueue('gate1b_1688_queue', {
        login_verified: true,
        destination_city: '广东深圳',
        quantity: 100,
        form_id: 'v2-struct-form',
        sku_id: 'strip',
        quote_validity: '2026-12-31',
      });
      assert.equal(writer.reservoir.getActivePause(), null);
    } finally {
      liveReader?.close();
      writer.close();
    }
  });
});

test('requestReservoirRecheck reopens a parked_pending_pool card for same-batch reclaim and clears stale sealed disposition on investigate', async () => {
  const { SelectionRunJournal } = await import('../src/selection-loop-journal.mjs');
  const store = openSelectionStore(':memory:');
  try {
    const rawForm = formInput('syn-pending-recheck');
    const form = store.upsertCandidateForm(rawForm).form;
    const item = store.reservoir.upsertReservoirItem(lead(form.form_id, { form_id: form.form_id }));
    const journal = new SelectionRunJournal(store, 'batch-pending-recheck', '2026-12-07', 2, 'unused-report');
    journal.acquire({ limit: 2, context: { profile: { revision: 59 } } });

    const claim1 = journal.nextClaim(new Set());
    assert.equal(claim1?.reservoir_id, item.reservoir_id);
    store.reservoir.expandInvestigatedLead(claim1, [{ form: rawForm, card_as_of_date: '2026-12-07' }]);
    journal.finishCard({
      claim: claim1,
      form,
      review: null,
      score: {
        effective_disposition: 'pending_evidence',
        qualification: { mode: 'pending_evidence', counts_toward_target: false },
      },
      gate: {},
      prepared: {
        boundBatch: { candidates: [{ id: form.form_id }] },
        storedNotesByFormId: new Map(),
        reviewFilesByCandidateId: new Map(),
        storedPackagingShortlist: [],
        verifiedRawAsinCount: 1,
      },
      duplicate: false,
    });

    const parked = store.db.prepare('SELECT status, claim_batch_id FROM reservoir_items WHERE reservoir_id=?').get(item.reservoir_id);
    assert.equal(parked.status, 'parked_pending_pool');
    assert.equal(parked.claim_batch_id, 'batch-pending-recheck');
    assert.equal(journal.nextClaim(new Set()), null);

    const reopened = store.reservoir.requestReservoirRecheck(item.reservoir_id);
    assert.equal(reopened.status, 'queued');
    assert.equal(reopened.claim_batch_id, null);
    assert.equal(reopened.manual_recheck_requested, 1);

    const claim2 = journal.nextClaim(new Set());
    assert.equal(claim2?.reservoir_id, item.reservoir_id);
    assert.equal(claim2.scratch_reason_code, null, 'live status must not show an obsolete wait or exclusion');
    const activeRow = journal.card(claim2);
    assert.equal(activeRow.next_action, 'investigate');
    assert.equal(activeRow.disposition, null);
    assert.equal(activeRow.decision_json, null);
    assert.equal(activeRow.gate4_delivered, 0);
  } finally {
    store.close();
  }
});
