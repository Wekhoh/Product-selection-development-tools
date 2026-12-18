import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { scoreBatch } from '../src/scoring.mjs';
import { runOptionalTerraWorkflowTask } from '../src/pipeline.mjs';
import { readSelectionWorkflowLine } from '../src/selection-evidence.mjs';
import { openSelectionStore } from '../src/store.mjs';
import { canonicalJson, sha256Hex } from '../src/utils/objects.mjs';
import { completedInvestigation, day, deepReceipts, observedFactoryPrice, taskLine } from './helpers/card-receipts.mjs';
import { loadR59Profile, loadSyntheticBatch, runCliMem, TINY_PNG_DATA_URI, withTempDirAsync } from './helpers/test-fixtures.mjs';

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const id = 'synthetic-complete';

const archiveForm = {
  form_id: 'synthetic-archive', spec_version: 1, spec_sha256: 'a'.repeat(64),
  label: 'Synthetic kit', buyer_task: 'Store parts',
};

test('historical signed workflows preserve their specification and patent identity after wire-schema upgrades', () => {
  const rights = deepReceipts(archiveForm)['rights-prescreen'];
  const output = structuredClone(rights.receipt.result);
  output.schema_version = 1;
  delete output.remaining_checks;
  for (const section of ['specific_design_rights', 'trademark_conflicts', 'applicable_public_requirements', 'trade_duty_alerts']) {
    delete output[section].prescreen_completed;
    delete output[section].registry_unavailable;
  }
  const patentInput = { ...archiveForm, product_label: archiveForm.label, target_spec: 'One kit',
    patent_id: 'USD123456S1', factory_offer_id: 'test-offer', patent_drawing_images: [TINY_PNG_DATA_URI],
    factory_1688_images: [TINY_PNG_DATA_URI] };
  const patentOutput = { schema_version: 1, contract: 'DesignPatentVisualComparator',
    form_id: archiveForm.form_id, patent_id: patentInput.patent_id, verdict: 'high_similarity_eliminate',
    applies_to_target_spec: true, solid_line_claimed_features_zh: '专利实线覆盖该器具手柄。',
    visual_similarities_zh: ['手柄形状一致'], visual_differences_zh: [],
    actionable_conclusion_zh: '实物与实线手柄高度相似。', disclaimer_zh: '此比对是外观初筛，请按实物进一步核对。' };
  // These original submission IDs came from the previous wire contract. They
  // pin the compatibility reader independently of today's request builder.
  for (const [task, input, original, signedId] of [
    ['rights-prescreen', rights.input, output, 'wf:rights-prescreen:00bd10ef6aed6e64fe300e6e61575557c8e273faf8dbc97e1e374df8b7776eab'],
    ['patent-visual-compare', patentInput, patentOutput, 'wf:patent-visual-compare:db5ed4fe17a3c1496ec37dc467370b93888e3b25e4e3f888631b6550da777266'],
  ]) {
    const receipt = { task, result: original, status: 'ready', content_status: 'usable', receipt: { logical_request_id: signedId } };
    const packet = { input, receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
    assert.equal(readSelectionWorkflowLine(packet, task, { form: archiveForm })?.result.valid, true);
    assert.equal(readSelectionWorkflowLine({ ...packet, input: { ...input, form_id: 'other-card' } }, task), null);
    assert.equal(readSelectionWorkflowLine(packet, task, { form: { ...archiveForm, spec_sha256: 'b'.repeat(64) } }), null);
    assert.equal(readSelectionWorkflowLine({ ...packet, receipt_sha256: '0'.repeat(64) }, task), null);
    if (task === 'patent-visual-compare') {
      assert.equal(readSelectionWorkflowLine({ ...packet, input: { ...input, patent_id: 'USD123457S1' } }, task), null);
    }
  }
  const { spec_sha256, spec_version, ...firstVersion } = rights.input;
  const legacy = { ...rights.receipt, result: output, receipt: {
    logical_request_id: 'cli-task-e71d3195bcf4313c899f192ad79690c782b0a82d0dab8296cf326b0b76ebb922',
  } };
  const packet = { input: firstVersion, receipt: legacy, receipt_sha256: sha256Hex(canonicalJson(legacy)) };
  assert.equal(readSelectionWorkflowLine(packet, 'rights-prescreen', { form: archiveForm })?.result.valid, true);
  assert.equal(readSelectionWorkflowLine({ ...packet, input: { ...firstVersion, spec_version: 2 } }, 'rights-prescreen'), null);
});

test('a persisted workflow keeps its original input and result binding when dispatch settings change', async () => {
  const task = 'rights-prescreen';
  const sample = deepReceipts(archiveForm)[task];
  const receipt = await runOptionalTerraWorkflowTask(task, sample.input, { enabled: true, responseExecutor: async () => ({
    status: 'completed', content_status: 'usable', usable: true,
    output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(sample.receipt.result) }] }],
  }) });
  assert.equal(receipt.status, 'ready', receipt.reason);
  const packet = { input: sample.input, receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)), options: { maxOutputTokens: 8192 } };
  assert.equal(readSelectionWorkflowLine(packet, task, { form: archiveForm })?.result.valid, true);
  assert.equal(readSelectionWorkflowLine({ ...packet, input: { ...sample.input, label: 'Another product' } }, task), null);
  const changed = structuredClone(receipt);
  changed.result.output.disclaimer = 'Changed after the response was accepted.';
  assert.equal(readSelectionWorkflowLine({ ...packet, receipt: changed, receipt_sha256: sha256Hex(canonicalJson(changed)) }, task), null);
});

test('an already attached card receipt is read from its admitted input and output digests', t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  const form = store.upsertCandidateForm({ form_id: 'synthetic-stored-fact', label: 'Box',
    buyer_task: 'Store parts', leaf_node_path: '111111', saleable_set_composition: [
      { component_id: 'box', qty_per_saleable_set: 1 },
    ] }).form;
  const task = 'rights-prescreen', source = deepReceipts(form)[task];
  const admitted = readSelectionWorkflowLine(source, task, { form });
  assert.equal(admitted.result.valid, true);
  store.recordCardWorkflowReceipts(form, [{ task, subject_id: form.form_id, packet: source,
    receipt_sha256: admitted.receipt_sha256, input_sha256: sha256Hex(canonicalJson(admitted.input)),
    source_dir: process.cwd() }]);
  const reexport = { ...source, options: { maxOutputTokens: 12288 } };
  assert.equal(readSelectionWorkflowLine(reexport, task, { form, receiptLedger: store })?.result.valid, true);
  assert.equal(readSelectionWorkflowLine({ ...reexport, account_scope: 'other' }, task, { form, receiptLedger: store }), null);
  assert.equal(readSelectionWorkflowLine({ ...reexport, input: { ...source.input, buyer_task: 'A new use' } },
    task, { form, receiptLedger: store }), null);
});

test('Control: the original single-candidate evidence qualifies in standalone scoring', () => {
  const batch = loadSyntheticBatch();
  batch.candidates = batch.candidates.filter(candidate => candidate.id === id);
  assert.equal(batch.candidates.length, 1);
  assert.equal(scoreBatch(batch, loadR59Profile()).summary.qualifying, 1);
});

async function exportWithEvidence(dir, adjust) {
  const store = openSelectionStore(':memory:');
  let entry;
  try {
    entry = await completedInvestigation(store, dir, id);
    adjust(entry, store.getCandidateForm(id));
  } finally {
    store.close();
  }
  const report = join(dir, 'report'), input = join(dir, 'inputs.json');
  mkdirSync(report);
  writeFileSync(join(report, 'index.html'), '<html>stale</html>');
  for (const output of ['result.json', 'receipt.json']) {
    writeFileSync(join(report, output), JSON.stringify({ summary: { qualifying: 1 } }));
  }
  writeFileSync(input, JSON.stringify({ as_of_date: day, receipt_store_dir: '.', candidates: [entry] }));
  const run = await runCliMem(['single-product', '--db', ':memory:', '--input', input, '--report-dir', report],
    { allowTestDoubleReceipt: true, allowTestDoubleReceipts: true });
  assert.equal(run.code, 0, run.stderr);
  const result = readJson(join(report, 'result.json'));
  const receipt = readJson(join(report, 'receipt.json'));
  assert.deepEqual(receipt.summary, result.summary);
  assert.equal(result.summary.qualifying, 0);
  assert.deepEqual(result.qualifying_order, []);
  assert.equal(result.comparable_leader, null);
  assert.deepEqual(result.order.comparable, []);
  assert.deepEqual(result.order.excluded, [id]);
  assert.notEqual(readFileSync(join(report, 'index.html'), 'utf8'), '<html>stale</html>');
  const card = result.candidates.find(item => item.candidate_id === id);
  assert.equal(card.qualification.counts_toward_target, false);
  assert.equal(card.effective_disposition, 'hard_excluded');
  assert.equal(card.queue, 'excluded');
  return card;
}

test('a documented rights conflict on this specification replaces stale qualifying output and receipts', async () => {
  await withTempDirAsync('rights-card-', async dir => {
    const card = await exportWithEvidence(dir, entry => {
      const record = entry.step5_receipts['rights-prescreen'];
      const output = structuredClone(record.receipt.result);
      output.trademark_conflicts.status = 'proven_conflict';
      output.trademark_conflicts.citations = [{
        right_type: 'us_trademark', jurisdiction: 'US', identifier: 'TEST-1',
        title: 'Synthetic active trademark', url: 'https://www.uspto.gov/',
        applies_to_target_spec: true, legal_status: 'active',
      }];
      output.trademark_conflicts.summary = 'The cited active trademark registration covers the target specification.';
      entry.step5_receipts['rights-prescreen'] = taskLine('rights-prescreen', record.input, output);
    });
    assert.equal(card.screening.conditions.find(row => row.id === 'specific_form_rights').status, 'fail');
  });
});

test('observed high prices at two complete factories exclude the card throughout its report', async () => {
  await withTempDirAsync('factory-cost-card-', async dir => {
    const card = await exportWithEvidence(dir, (entry, form) => {
      const base = entry.quotes_1688[0];
      entry.quotes_1688 = ['source-one', 'source-two'].map(factory => observedFactoryPrice(base, form, dir, factory, 380));
    });
    assert.equal(card.screening.conditions.find(row => row.id === 'margin').status, 'fail');
  });
});
