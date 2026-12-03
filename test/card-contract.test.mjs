import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { scoreBatch } from '../src/scoring.mjs';
import { openSelectionStore } from '../src/store.mjs';
import { completedInvestigation, day, observedFactoryPrice, taskLine } from './helpers/card-receipts.mjs';
import { loadR59Profile, loadSyntheticBatch, runCliMem, withTempDirAsync } from './helpers/test-fixtures.mjs';

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const id = 'synthetic-complete';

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
      output.specific_design_rights.status = 'proven_conflict';
      output.specific_design_rights.summary = 'The cited active registration covers the target specification.';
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
