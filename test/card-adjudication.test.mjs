import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { openSelectionStore } from '../src/store.mjs';
import { prepareLiveBatch } from '../src/live-assembly.mjs';
import { readSelectionEvidence, readSelectionWorkflowLine } from '../src/selection-evidence.mjs';
import { scoreCandidate } from '../src/scoring.mjs';
import { prepareWorkflowTaskRequest } from '../src/openai/workflow-tasks.mjs';
import { workflowLogicalRequestId } from '../src/openai/idempotent-executor.mjs';
import { buildBatchJsonl } from '../src/openai/client.mjs';
import { planWorkflowBatch, workflowRequestsFromManifest } from '../src/openai/batch-workflow.mjs';
import { canonicalJson, sha256Hex } from '../src/utils/objects.mjs';
import { completedInvestigation, day, deepReceipts, investigation, observedFactoryPrice, reviewed, storeLead, taskLine } from './helpers/card-receipts.mjs';
import { bindQuoteEvidence } from './helpers/selection-evidence.mjs';
import { loadR59Profile, runCliMem, TINY_PNG_B64, withTempDirAsync } from './helpers/test-fixtures.mjs';

const id = 'synthetic-parity-card';
const profile = 'docs/design/reference-profile.r59.draft.json';

test('a routine coupon stays in the realized price band and the pre-coupon FBA price survives raw card assembly', async t => {
  await withTempDirAsync('routine-keepa-coupon-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const asin = 'B0SYNPEER1';
      for (const [label, price, regular, historicalCoupon, net, currentCoupon = '10%'] of [
        ['same list at the FBA boundary', 50, 50, '10%', 45],
        ['same list above the FBA boundary', 52, 52, '10%', 46.8],
        ['recent list increase', 60, 52, '10%', 46.8],
        ['historical coupon differs from today', 60, 52, '15%', 44.2],
        ['realized median between two historical coupons', 60, 52, ['5%', '13%'], 47.32],
        ['coupon history not returned', 60, 52, null, 46.8],
        ['today’s computed checkout only happens to equal the historical list', 60, 52, null, 44, '$8'],
      ]) await t.test(label, () => {
        const entry = investigation(store, dir, 'regular-' + net, { items: [
          { asin, price, coupon: currentCoupon, monthlySales: 100, availableDate: '2023-01-01' },
        ] });
        const keepaFile = join(dir, 'keepa-' + asin + '.json');
        const keepa = JSON.parse(readFileSync(keepaFile));
        keepa.keepa_trend.series.price.fill(regular);
        keepa.keepa_trend.series.buybox.fill(regular);
        if (Array.isArray(historicalCoupon)) {
          keepa.keepa_trend.series.couponHistory = keepa.keepa_trend.ts.map((_, i, dates) =>
            i < dates.length / 2 ? historicalCoupon[0] : historicalCoupon[1]);
        } else if (historicalCoupon) keepa.keepa_trend.series.couponHistory.fill(historicalCoupon);
        else delete keepa.keepa_trend.series.couponHistory;
        writeFileSync(keepaFile, JSON.stringify(keepa));
        for (const files of [entry.raw_receipt_files, entry.raw_receipt_files.toReversed()]) {
          const result = prepareLiveBatch({ store, spec: { as_of_date: day, candidates: [{ ...entry, raw_receipt_files: files }] },
            specBaseDir: dir, profile: loadR59Profile(), deferReview: true });
          const card = result.boundBatch.candidates[0];
          const peer = card.price_band_analysis.mainstream_pool[0];
          assert.deepEqual([peer.list_price_usd, peer.net_price_usd, card.screening.reference_price_usd.value],
            [price, net, net]);
          const ledger = card.economics.scenarios[0].cost_ledger;
          assert.deepEqual([ledger.list_price_usd, ledger.net_effective_price_usd], [regular, net]);
          assert.equal(card.selection_checks.price_band, true);
        }
      });
    } finally { store.close(); }
  });
});

test('a signed market observation survives routine rating growth in the same pricing window', async () => {
  await withTempDirAsync('current-review-judgment-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const asin = 'B0SYNPEER1';
      const entry = investigation(store, dir, 'current-reviews', { items: [
        { asin, price: 40, reviewCount: 120, monthlySales: 100, availableDate: '2026-11-01' },
      ] });
      const form = store.getCandidateForm('current-reviews');
      function read(reviewCount, price = 40, observedAt = day) {
        const facts = { observed_price_usd: price, keepa_high_usd: 40, keepa_low_usd: 40, review_count: reviewCount,
          keepa_90d_trend: null, coupon_status: null, review_curve_change: null, key_appearance_and_dims: null };
        entry.selection_evidence.market_observation = taskLine('market-observation', { form_id: form.form_id,
          buyer_task: form.buyer_task, spec_version: form.spec_version, spec_sha256: form.spec_sha256,
          observed_at: observedAt, peers: [{ asin, ...facts }] }, {
          contract: 'MarketObservationJudge', schema_version: 1, form_id: form.form_id, market_summary_zh: '评数有拆并迹象。',
          peer_observations: [{ asin, mandatory_facts: facts, qualitative_judgment: {
            bucket: 'review_anomaly_watch', include_in_primary_band: false, keep_in_observation_bar: true,
            reason_zh: '经核实有老评合并迹象。' } }] });
        return readSelectionEvidence(entry, form, dir, day);
      }
      const current = read(120);
      assert.equal(current.marketObservationResult.observed_out_of_band_peers[0].bucket, 'review_anomaly_watch');
      for (const signedCount of [119, 117]) {
        const [observation] = read(signedCount).marketObservationResult.observed_out_of_band_peers;
        assert.equal(observation.bucket, 'review_anomaly_watch');
        assert.equal(observation.mandatory_facts.review_count, signedCount);
      }
      assert.equal(read(119, 39).marketObservationResult, null);
      assert.equal(read(119, 40, '2025-01-01').marketObservationResult, null);
    } finally { store.close(); }
  });
});

test('attributed prelaunch Vine keeps both newcomer scores, a conflicting purchase prompts verification only for launch', async () => {
  await withTempDirAsync('variant-prelaunch-reviews-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const asin = 'B0SYNPEER1', sibling = 'B0SYNSIB01', parent = 'B0SYNFAM01';
      const makeEntry = (id, target_sku_tokens) => {
        const entry = investigation(store, dir, id, { items: [
          { asin, parent, price: 40, reviewCount: 12, monthlySales: 100, availableDate: '2026-11-01', target_sku_tokens },
        ] });
        entry.step5_receipts = deepReceipts(store.getCandidateForm(id));
        entry.raw_receipt_files.push('written.json', 'sif.json');
        return entry;
      };
      const blue = makeEntry('dated-reviews', ['blue']);
      const request = { tool: 'ops_get_listing_traffic_overview', params: { country: 'US', asin,
        timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: true } };
      writeFileSync(join(dir, 'sif.json'), JSON.stringify({ request,
        data: { overview: { nf: { ratio: 0.75 } }, data_notice: 'Data updated through 2026-11-27' } }));
      const early = { date: '2026-10-15', content: 'Sturdy.', purchased: true };
      const profile = loadR59Profile();
      const read = (extra, entry = blue) => {
        const rows = [
          { reviewId: 'sister', childAsin: sibling, skus: ['red'], date: '2026-10-15', content: 'Works well.' },
          { reviewId: 'other', asin: sibling, sku_verified: true, skus: ['blue'], date: '2026-10-15', content: 'Different pack.' },
          { reviewId: 'unknown', date: '2026-10-15', content: 'Parent review.' },
          { reviewId: 'stars', skus: ['blue'], date: '2026-10-12', star: 5 },
          { reviewId: 'new', skus: ['blue'], date: '2026-11-01', content: 'Matches the description.' },
          { ...early, childAsin: asin, country: 'Canada' }, { ...early, childAsin: asin, parent: sibling }, ...extra,
        ];
        writeFileSync(join(dir, 'written.json'), JSON.stringify({ asin, market: 'US', parentAsin: parent, reviews: rows }));
        const card = prepareLiveBatch({ store, spec: { as_of_date: day, candidates: [entry] },
          specBaseDir: dir, profile, deferReview: true }).boundBatch.candidates[0];
        const score = scoreCandidate(card, profile);
        const [member] = score.diagnostics.newcomers.members;
        const points = ['low_rating_sales_performance', 'natural_visibility_development'].map(id => score.items.find(item => item.id === id).score);
        return { member, points, reference: card.newcomer_cohort.market_reference, counts: score.qualification.counts_toward_target };
      };
      const normal = read([]);
      assert.equal(normal.member.effective_status, 'qualified');
      assert.ok(normal.points.every(value => value > 0));
      const vine = { ...early, childAsin: asin, vine: true, purchased: false };
      const before = read([vine]);
      assert.equal(before.member.effective_status, 'qualified');
      assert.match(before.member.review_anomaly_advisory, /Vine/);
      assert.deepEqual(before.points, normal.points);
      assert.equal(before.counts, true);
      const conflict = read([vine, { ...early, skus: ['blue'] }]);
      assert.equal(conflict.member.effective_status, 'pending');
      assert.match(conflict.member.reason, /VP.*待核/);
      assert.ok(conflict.member.evidence.includes('written.json'));
      assert.deepEqual(conflict.points, [null, null]);
      assert.equal(conflict.counts, false);
      assert.deepEqual(conflict.reference, normal.reference);
      const unknown = read([{ ...early, purchased: undefined, variant_sku: 'blue', sku_verified: true }]);
      assert.match(unknown.member.review_anomaly_advisory, /来源/);
      assert.deepEqual(unknown.points, normal.points);
      const red = { ...early, childAsin: asin, skus: ['Color: Red'] };
      assert.deepEqual(read([red]).points, normal.points, 'Known different color');
      const unlabelled = makeEntry('no-color');
      const control = read([], unlabelled);
      assert.equal(control.counts, true);
      const identified = read([red], unlabelled);
      assert.deepEqual(identified.points, conflict.points, 'No target color to contradict a matching child');
      assert.equal(identified.counts, false);
      assert.deepEqual(identified.reference, control.reference);
    } finally { store.close(); }
  });
});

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
      assert.equal(pause.status, 'waiting_for_evidence');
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
      state,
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

function patentComparison(entry, verdict, offer) {
  const { form_id, spec_version, spec_sha256 } = entry.step5_receipts['rights-prescreen'].input;
  const image = 'data:image/png;base64,' + TINY_PNG_B64;
  const input = { form_id, spec_version, spec_sha256, patent_id: 'USD123456S1', patent_legal_status: 'active', target_spec: entry.form.buyer_task,
    product_label: entry.form.label, patent_drawing_images: [image], factory_1688_images: [image], factory_offer_id: offer };
  const collision = verdict === 'high_similarity_eliminate';
  return taskLine('patent-visual-compare', input, {
    schema_version: 1, contract: 'DesignPatentVisualComparator', form_id, patent_id: input.patent_id,
    verdict, applies_to_target_spec: collision, solid_line_claimed_features_zh: '实线保护本款卡扣。',
    visual_similarities_zh: collision ? ['卡扣的转轴和轮廓相同。'] : [],
    visual_differences_zh: collision ? [] : ['实拍件没有受保护的转轴。'],
    actionable_conclusion_zh: collision ? '本规格命中实线保护范围，淘汰。' : '该工厂图片中的轮廓明显不同。',
    disclaimer_zh: '本次仅依据公开附图初筛，不构成法律意见。',
  });
}

test('an inspected pooled parent citation leaves item 15 open for sampling without losing the card', async () => {
  await withTempDirAsync('pooled-review-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = investigation(store, dir, id);
      const receipts = deepReceipts(store.getCandidateForm(id));
      entry.step5_receipts = receipts;
      const { input, receipt: { result } } = receipts['review-judge'];
      const judge = { ...result, schema_version: 2, status: 'not_supported', support_level: 'none', route: null,
        reason: 'No verified child complaint supports a change.',
        pre_checks: receipts['review-judge:storage_tolerance'].receipt.result.pre_checks };
      input.reviews[0].sku_verified = false;
      const citation = { ...result.review_citations[0], sku_verified: false };
      for (const reviews of [[], [citation]]) {
        receipts['review-judge'] = taskLine('review-judge', input, { ...judge, review_citations: reviews });
        const card = prepareLiveBatch({ store, profile: loadR59Profile(), deferReview: true, specBaseDir: dir,
          spec: { candidates: [entry], as_of_date: day } }).boundBatch.candidates[0];
        const score = scoreCandidate(card, loadR59Profile());
        assert.equal(score.items.find(item => item.id === judge.item_id).score, reviews.length ? null : 0);
        assert.equal(score.qualification.mode, 'sample_pending_qualifying');
        assert.equal(score.qualification.counts_toward_target, true);
        assert.deepEqual(card.judgments[judge.item_id].review_citations, reviews);
      }
    } finally { store.close(); }
  });
});

function previousRightsId(input) {
  const task = 'rights-prescreen';
  const prepared = prepareWorkflowTaskRequest(task, input);
  const prior = prepared.archivedRequests.map(build => build(prepared.input))
    .find(request => request.text.format.name === 'rights_and_compliance_prescreener_v5');
  return workflowLogicalRequestId(task, prepared.input, prior);
}

test('a V5 confirmation in a shared Batch belongs to one form, factory and original custom_id', () => {
  const task = 'rights-prescreen';
  const form = { form_id: 'A', spec_version: 1, spec_sha256: 'a'.repeat(64), label: 'Knob', buyer_task: 'Set knobs' };
  const { input, receipt: { result } } = deepReceipts(form)[task];
  result.remaining_checks.trademark = 'needs_evidence';
  result.trademark_conflicts.status = 'needs_verification';
  const items = [['one', 'A', 'Alpha'], ['two', 'B', 'Beta'], ['three', 'A', 'Beta'], ['four', 'A', 'Alpha']]
    .map(([custom_id, form_id, factory]) => ({ custom_id, input: { ...input, form_id, factory_material_details: factory } }));
  const manifest = { task, items };
  const receipt = { reconciliation: { items: items.map(row => ({
    custom_id: row.custom_id, usable: true, workflow_request_id: previousRightsId(row.input), workflow_result: result,
  })) } };
  const read = (row, ownerSampleChecks) => readSelectionWorkflowLine({
    manifest, receipt, custom_id: row.custom_id, receipt_sha256: sha256Hex(canonicalJson(receipt)),
  }, task, { form: { ...form, form_id: row.input.form_id }, ownerSampleChecks });
  const approval = { form_id: form.form_id, spec_sha256: form.spec_sha256, trademark: 'neutral_supply_pending' };
  const old = { [sha256Hex(canonicalJson(receipt))]: approval };
  assert.equal(read(items[1], old).ownerSampleChecks, undefined);
  const key = read(items[0]).owner_sample_check_sha256;
  assert.match(key, /^[a-f0-9]{64}$/);
  const checks = { [key]: approval };
  assert.deepEqual(read(items[0], checks).ownerSampleChecks, approval);
  for (const row of items.slice(1)) assert.equal(read(row, checks).ownerSampleChecks, undefined, row.custom_id);
  result.trademark_conflicts.summary = 'Factory refused unmarked supply.';
  assert.equal(read(items[0], checks).ownerSampleChecks, undefined);
});

test('single rescan and batch approve a pending rights screen only through Gate-4', async () => {
  await withTempDirAsync('sample-gate4-', async dir => {
    const db = join(dir, 'batch.sqlite');
    const store = openSelectionStore(db);
    const entry = investigation(store, dir, id);
    const form = store.getCandidateForm(id);
    entry.step5_receipts = deepReceipts(form);
    const lead = storeLead(store, id);
    store.close();
    const task = 'rights-prescreen';
    const packet = entry.step5_receipts[task];
    const screen = packet.receipt.result;
    screen.trademark_conflicts.status = 'needs_verification';
    screen.applicable_public_requirements.status = 'needs_verification';
    screen.remaining_checks.trademark = 'needs_evidence';
    screen.remaining_checks.compliance = 'needs_evidence';
    packet.receipt.receipt.logical_request_id = previousRightsId(packet.input);
    packet.receipt_sha256 = sha256Hex(canonicalJson(packet.receipt));
    const confirmation = { form_id: form.form_id, spec_sha256: form.spec_sha256, trademark: 'neutral_supply_pending', compliance: 'material_scope_pending' };
    const key = readSelectionWorkflowLine(packet, task, { form }).owner_sample_check_sha256;
    const checks = { [key]: confirmation };
    const read = options => {
      const preview = openSelectionStore(':memory:');
      try {
        const card = prepareLiveBatch({ store: preview, profile: loadR59Profile(), deferReview: true,
          spec: { candidates: [entry], as_of_date: day }, specBaseDir: dir, ownerSampleChecks: options }).boundBatch.candidates[0];
        return scoreCandidate(card, loadR59Profile()).qualification.counts_toward_target;
      } finally { preview.close(); }
    };
    assert.equal(read(), false);
    assert.equal(read({ ['0'.repeat(64)]: confirmation }), false);
    assert.equal(read({ [key]: { ...confirmation, spec_sha256: '0'.repeat(64) } }), false);
    assert.equal(read({ [key]: { ...confirmation, form_id: 'other' } }), false);
    assert.equal(read(checks), true);
    const current = taskLine(task, packet.input, screen);
    entry.step5_receipts[task] = current;
    assert.equal(read({ [current.receipt_sha256]: confirmation }), false);
    assert.equal(read(checks), false, 'a fresh V6 result cannot use the V5 approval');
    const manifest = { task, items: [{ custom_id: 'wrapped', input: packet.input }] };
    const requests = workflowRequestsFromManifest(manifest);
    const prior = { ...packet.receipt.receipt, attempt_id: 'v5', status: 'completed', content_status: 'usable' };
    const ledger = { getAttemptByLogicalId: id => id === prior.logical_request_id ? prior : null };
    const plan = planWorkflowBatch(requests, buildBatchJsonl(requests),
      { replayWorkflowReceipt: () => screen }, { ledger, accountScope: 'openai-default' }, '/v1/responses');
    assert.equal(plan.remaining.length, 0);
    assert.equal(plan.reused.wrapped.usage_cost_micros, 0);
    const receipt = { reused_workflow_lines: plan.reused };
    entry.step5_receipts[task] = { manifest, custom_id: 'wrapped', receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
    assert.equal(read(), false);
    assert.equal(read(checks), true, 'same original V5 result reused in a V6 Batch');
    const clarified = structuredClone(screen);
    clarified.remaining_checks.trademark = 'neutral_supply_pending';
    clarified.remaining_checks.compliance = 'material_scope_pending';
    entry.step5_receipts[task] = taskLine(task, packet.input, clarified);
    assert.equal(read(), true);
    const fit = entry.step5_receipts['review-judge:existing_solution_fit'];
    delete entry.step5_receipts['review-judge:existing_solution_fit'];
    assert.equal(read(), false, 'kit evidence alone cannot replace a missing solution-fit assessment');
    entry.step5_receipts['review-judge:existing_solution_fit'] = fit;
    entry.step5_receipts[task] = packet;
    const checkFile = join(dir, 'owner.json');
    writeFileSync(checkFile, JSON.stringify(checks));
    const input = join(dir, 'card.json');
    for (const single of [true, false]) {
      const command = single ? 'single-product' : 'selection-agent-loop';
      const report = join(dir, command);
      const database = single ? join(dir, 'single.sqlite') : db;
      const spec = single ? entry : { batch_id: 'sample-gate', as_of_date: day, investigations: { [lead.reservoir_id]: entry } };
      writeFileSync(input, JSON.stringify(spec));
      const calls = [];
      const args = [command, '--db', database, '--input', input, '--profile', profile,
        '--report-dir', report, '--receipt-store-dir', dir, '--owner-sample-checks', checkFile];
      if (!single) {
        const pause = await runCliMem([...args, '--limit', '1', '--max-waves', '0', '--stage1-card', lead.reservoir_id],
          { allowTestDoubleReceipt: true });
        assert.equal(pause.code, 0, pause.stderr);
        assert.equal(JSON.parse(pause.stdout).status, 'waiting_for_evidence');
      }
      const run = await runCliMem(single ? [...args, '--gate4', '--rescan'] :
        ['resume', '--run', '--db', database, '--batch-id', spec.batch_id, '--resume-all', '--gate4', '--max-waves', '0'],
      { allowTestDoubleReceipt: true, selectionProviders: { async review({ candidate, score }) {
        calls.push([score.screening.status, score.qualification.mode, score.qualification.counts_toward_target]);
        return reviewed(form, dir, candidate.screening.reference_price_usd.target_variant_asin, 'included',
          { candidate, reviewId: 'review-' + command });
      } } });
      assert.equal(run.code, 0, run.stderr);
      assert.deepEqual(calls, [['pending', 'sample_pending_qualifying', true]], run.stdout);
      const result = JSON.parse(readFileSync(join(report, 'result.json')));
      assert.deepEqual(result.qualifying_order, [id]);
      const pending = result.candidates[0].qualification.sample_check_items.map(row => row.id);
      assert.ok(pending.includes('specific_design_rights') && pending.includes('applicable_public_requirements'));
    }
    const status = await runCliMem(['status', '--db', db, '--batch-id', 'sample-gate']);
    assert.equal(status.code, 0, status.stderr);
    assert.deepEqual(JSON.parse(status.stdout).counts, { sourcing_passed: 1, step5_prequalified: 1, gate4_delivered: 1 });
  });
});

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

test('the cheapest same-spec kit alone determines margins through single, daily, resumed loop and export', async () => {
  await withTempDirAsync('same-spec-parity-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = await completedInvestigation(store, dir, id);
      const form = store.getCandidateForm(id);
      const cheap = entry.quotes_1688[0];
      const costly = observedFactoryPrice(cheap, form, dir, 'expensive-factory', 158.4);
      const baseline = prepareLiveBatch({ store, profile: loadR59Profile(), specBaseDir: dir, deferReview: true,
        spec: { as_of_date: day, candidates: [{ ...entry, gate4_receipt: undefined }] } });
      const expected = facts(scoreCandidate(baseline.boundBatch.candidates[0], loadR59Profile())).margin;
      assert.ok(expected[0] >= 0.30);
      const outcomes = await runEntrypoints(dir, { ...entry, quotes_1688: [costly, cheap] });
      for (const [name, { candidate, failure }] of outcomes) {
        assert.ok(candidate, name + ': ' + (failure ?? 'No card was published'));
        assert.deepEqual(facts(candidate).margin, expected, name);
        assert.equal(candidate.qualification.counts_toward_target, true, name);
      }
    } finally { store.close(); }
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

test('the four entrypoints reject foreign returns and incomplete quotes and use vertical evidence independently of a sales-ranked table', async () => {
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
      for (const [name, { candidate, failure, state }] of await runEntrypoints(dir, entry)) {
        const label = name + ' for ' + reason;
        if (reason === 'missing-settlement' && name === 'selection-agent-loop') {
          assert.equal(candidate, null, label);
          assert.equal(state.status, 'waiting_for_evidence', label);
          assert.equal(state.checkpoint.step_id, 'next_complete_factory', label);
          continue;
        }
        assert.ok(candidate, label + ': ' + failure);
        assert.equal(candidate.target_leaf_node, '111111', label);
        if (reason === 'sales-ranking') {
          assert.equal(candidate.complete_leaf_count, null, label);
          assert.equal(candidate.qualification.counts_toward_target, true, label);
          assert.ok(facts(candidate).margin?.[0] >= 0.30, label);
        } else {
          assert.equal(candidate.qualification.counts_toward_target, false, label);
          assert.equal(candidate.effective_disposition, 'pending_evidence', label);
          assert.equal(candidate.complete_leaf_count, 1, label);
          assert.equal(facts(candidate).margin, null, label);
        }
      }
    }
  });
});

test('export from the second factory receipt retains the first verified quote and its margin', async () => {
  await withTempDirAsync('factory-history-', async dir => {
    const firstDir = join(dir, 'first-source'), secondDir = join(dir, 'second-source');
    mkdirSync(firstDir);
    mkdirSync(secondDir);
    const firstEntry = await makeInput(firstDir), secondEntry = await makeInput(secondDir);
    const db = join(dir, 'source.sqlite');
    const setup = openSelectionStore(db);
    const form = setup.upsertCandidateForm(firstEntry.form).form;
    setup.close();
    const cheaper = { ...firstEntry.quotes_1688[0], redacted_screenshot_path: 'first-factory-checkout.png' };
    writeFileSync(join(firstDir, cheaper.redacted_screenshot_path), readFileSync(join(firstDir, 'kit.png')));
    const dearer = observedFactoryPrice({ ...secondEntry.quotes_1688[0], spec_variant_key: 'other-finish' }, form, secondDir, 'second-factory', 158.4);
    const hooks = { allowTestDoubleReceipt: true, allowTestDoubleReceipts: true };
    const readCard = folder => JSON.parse(readFileSync(join(dir, folder, 'result.json'))).candidates[0];
    for (const [index, [quote, entry, sourceDir]] of [[cheaper, firstEntry, firstDir], [dearer, secondEntry, secondDir]].entries()) {
      const input = join(sourceDir, 'receipts.json');
      writeFileSync(input, JSON.stringify({ as_of_date: day, receipt_store_dir: '.', candidates: [{ ...entry, quotes_1688: [quote] }] }));
      const run = await runCliMem(['single-product', '--db', db, '--input', input, '--profile', profile,
        '--report-dir', join(dir, 'run-' + index)], hooks);
      assert.equal(run.code, 0, run.stderr);
    }
    const durable = facts(readCard('run-1'));
    assert.ok(durable.margin[0] < 0.30 && durable.margin[1] >= 0.30);
    const recorded = openSelectionStore(db, { readOnly: true });
    try {
      const gate = JSON.parse(recorded.getCandidateForm(id).gate1b_result_json);
      assert.equal(gate.checked_factory_quotes_count, 2);
      assert.equal(gate.margin_interval_verdict, 'crosses_30pct');
      assert.deepEqual(gate.margin_range, durable.margin);
    } finally { recorded.close(); }
    const before = readFileSync(db);
    const preview = await runCliMem(['export-report', '--db', db, '--batch', join(secondDir, 'receipts.json'), '--profile', profile,
      '--output', join(dir, 'preview')], hooks);
    assert.equal(preview.code, 0, preview.stderr);
    assert.deepEqual(facts(readCard('preview')), durable);
    assert.deepEqual(readFileSync(db), before);
  });
});

test('a signed similarity warning does not exclude an otherwise qualified card through any entry point', async () => {
  await withTempDirAsync('patent-before-ranking-', async dir => {
    const entry = await makeInput(dir, { bsrOrderField: 'total_units' });
    entry.step5_receipts = { ...entry.step5_receipts, patents: [patentComparison(entry, 'high_similarity_eliminate', 'target-offer')] };
    for (const [command, { candidate, failure }] of await runEntrypoints(dir, entry)) {
      assert.ok(candidate, command + ': ' + failure);
      assert.equal(candidate.complete_leaf_count, null);
      assert.equal(candidate.items.find(row => row.id === 'specific_design_rights').score, 0, command);
      assert.equal(candidate.qualification.counts_toward_target, true, command);
    }
  });
});

test('a later comparison against another offer for the same design patent preserves the target collision', async () => {
  await withTempDirAsync('patent-offers-', async dir => {
    const entry = await makeInput(dir, { bsrOrderField: 'total_units' });
    delete entry.gate4_receipt;
    const db = join(dir, 'source.sqlite'), input = join(dir, 'single.json'), report = join(dir, 'report');
    for (const [verdict, offer] of [['high_similarity_eliminate', 'target-offer'], ['distinct_appearance_low_risk', 'other-offer']]) {
      const packets = { ...entry.step5_receipts, patents: [patentComparison(entry, verdict, offer)] };
      writeFileSync(input, JSON.stringify({ as_of_date: day, candidates: [{ ...entry, step5_receipts: packets }] }));
      const run = await runCliMem(['single-product', '--db', db, '--input', input, '--report-dir', report, '--profile', profile]);
      assert.equal(run.code, 0, run.stderr);
      const card = JSON.parse(readFileSync(join(report, 'result.json'))).candidates[0];
      assert.notEqual(card.effective_disposition, 'hard_excluded', offer);
      assert.equal(card.items.find(row => row.id === 'specific_design_rights').score, 0, offer);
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
      const second = observedFactoryPrice({ ...first, spec_variant_key: 'alternative-finish' }, form, dir, 'finishing-factory', 158.4);
      second.quote_id = 'alternative-finish';
      entry.quotes_1688.push(second);
      entry.step5_receipts = deepReceipts(form);
      writeFileSync(input, JSON.stringify({ as_of_date: day, candidates: [entry], raw_receipt_files: entry.raw_receipt_files }));
      const questions = entry.step5_receipts['factory-inquiry-1688'].receipt.result.wangwang_questions;
      let reviews = 0;
      const hooks = { allowTestDoubleReceipt: true, codexReceiptDir: dir, mockCodexExecutor({ cwd, outputFilePath }) {
        const packet = JSON.parse(readFileSync(join(cwd, 'packet.json'), 'utf8'));
        const evidence_ids = [packet.evidence[0].evidence_id];
        reviews++;
        writeFileSync(outputFilePath, JSON.stringify({ schema_version: packet.schema_version, review_id: packet.review_id,
          packet_sha256: packet.packet_sha256, subjects: packet.subjects.map(({ subject_id }) => ({ subject_id, disposition: 'included',
            finding_kind: 'none', criterion_ids: packet.criteria.rules.map(rule => rule.criterion_id), evidence_ids, reason: '已核实。' })),
          answers: packet.questions.map(({ question_id }) => ({ question_id, status: 'answered', basis: 'fact', evidence_ids,
            explanation: '已逐项核对。' })), gaps: [], contradictions: [], conclusion: '通过。' }));
        return { exitCode: 0 };
      } };
      const scan = async folder => {
        const report = join(dir, folder);
        const run = await runCliMem(['single-product', '--rescan', '--db', db, '--input', input,
          '--profile', profile, '--report-dir', report], hooks);
        assert.equal(run.code, 0, run.stderr);
        const card = JSON.parse(readFileSync(join(report, 'result.json'))).candidates[0];
        assert.equal(card.diagnostics.economics.crossing_margin_floor, true);
        assert.equal(card.qualification.counts_toward_target, folder === 'named');
        return readFileSync(join(report, 'index.html'), 'utf8');
      };
      const before = await scan('automatic');
      assert.ok(questions.every(question => before.includes(question)), 'Completed receipts must attach independently of permission for new work');
      store.upsertCalibrationTracking({ form_id: id, spec_version: form.spec_version, system_verdict: 'crossing_30pct_interval',
        owner_decision: 'sample_check', owner_decision_source: 'owner_confirmed', owner_decision_confirmed_at: day + 'T12:00:00Z' });
      const selected = await scan('named');
      assert.equal(reviews, 1, 'the owner-requested crossing must dispatch the local audit on --rescan');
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

test('an owner crossing rescan reports pending offline then dispatches missing Step 5 once and re-exports the saved inquiry', async () => {
  await withTempDirAsync('owner-dispatch-', async dir => {
    const db = join(dir, 'selection.sqlite'), input = join(dir, 'receipts.json');
    const seed = openSelectionStore(db);
    const entry = investigation(seed, dir, id);
    const form = seed.getCandidateForm(id);
    const otherFinish = { ...entry.quotes_1688[0], spec_variant_key: 'other-finish' };
    entry.quotes_1688.push(observedFactoryPrice(otherFinish, form, dir, 'second-factory', 158.4));
    seed.upsertCalibrationTracking({ form_id: id, spec_version: form.spec_version, system_verdict: 'crossing_30pct_interval',
      owner_decision: 'keep', owner_decision_source: 'owner_confirmed', owner_decision_confirmed_at: day + 'T12:00:00Z' });
    seed.close();
    writeFileSync(input, JSON.stringify({ as_of_date: day, candidates: [entry] }));
    const scan = async (folder, hooks, rescan) => {
      const run = await runCliMem(['single-product', ...(rescan ? ['--rescan'] : []), '--db', db, '--input', input,
        '--profile', profile, '--report-dir', join(dir, folder)], hooks);
      assert.equal(run.code, 0, run.stderr);
      return { result: JSON.parse(run.stdout), html: readFileSync(join(dir, folder, 'index.html'), 'utf8') };
    };
    const offline = await scan('offline', {}, true);
    assert.equal(offline.result.step5?.status, 'pending');
    assert.ok(offline.result.step5.missing_tasks.includes('factory-inquiry-1688'));
    assert.match(offline.html, /问厂清单待生成/);
    const called = [];
    const packets = deepReceipts(form);
    const questions = packets['factory-inquiry-1688'].receipt.result.wangwang_questions;
    const requests = [];
    const partial = await scan('inquiry', { openaiHooks: { factory_inquiry_1688: { enabled: true, responseExecutor: async request => {
      requests.push(request);
      return { output_text: JSON.stringify(packets['factory-inquiry-1688'].receipt.result) };
    } } } }, true);
    assert.equal(requests.length, 1);
    assert.match(JSON.stringify(requests[0].input), /owner_on_demand_pending/);
    assert.equal(partial.result.step5.status, 'partial', partial.result.step5.reason);
    assert.ok(!partial.result.step5.missing_tasks.includes('factory-inquiry-1688'));
    assert.ok(questions.every(line => partial.html.includes(line)));
    let reviews = 0;
    const hooks = { allowTestDoubleReceipt: true, codexReceiptDir: dir, selectionProviders: { async review({ candidate }) {
      reviews++;
      return reviewed(form, dir, candidate.screening.reference_price_usd.target_variant_asin, 'included', { candidate });
    }, step5: async context => {
      called.push([context.form.form_id, context.allow_on_demand_pending]);
      assert.deepEqual(context.missing_tasks, partial.result.step5.missing_tasks);
      return Object.fromEntries(context.missing_tasks.map(task => [task, packets[task]]));
    } } };
    const scanned = await scan('executed', hooks, true);
    assert.deepEqual(called, [[id, true]]);
    assert.equal(scanned.result.step5.status, 'complete');
    assert.equal(scanned.result.gate4.status, 'complete');
    assert.equal(reviews, 1);
    const ownerCard = JSON.parse(readFileSync(join(dir, 'executed', 'result.json'))).candidates[0];
    assert.equal(ownerCard.diagnostics.economics.crossing_margin_floor, true);
    assert.equal(ownerCard.qualification.counts_toward_target, true);
    assert.ok(questions.every(line => scanned.html.includes(line)));
    const second = await scan('repeat', hooks, true);
    assert.equal(second.result.step5.status, 'complete');
    assert.equal(called.length, 1, 'Re-running a verified inquiry dispatched it again');
    const exported = await runCliMem(['export-report', '--db', db, '--batch', input, '--profile', profile, '--output', join(dir, 'exported')]);
    assert.equal(exported.code, 0, exported.stderr);
    assert.ok(questions.every(line => readFileSync(join(dir, 'exported', 'index.html'), 'utf8').includes(line)));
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
      assert.equal(run.code, 2);
      assert.match(run.stderr, /原始回执/);
      const store = openSelectionStore(db, { readOnly: true });
      try {
        assert.ok(!store.getQuoteById(quote.quote_id));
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
