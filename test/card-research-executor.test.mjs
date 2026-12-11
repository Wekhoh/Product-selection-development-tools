import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseWorkflowTaskResult } from '../src/openai/workflow-tasks.mjs';
import { prepareLiveBatch } from '../src/live-assembly.mjs';
import { runSelectionAgentLoop } from '../src/selection-agent-loop.mjs';
import { SelectionRunJournal } from '../src/selection-loop-journal.mjs';
import { applyCardReview, createSelectionExecutors, readCardStep5Receipts } from '../src/selection-review.mjs';
import { openSelectionStore } from '../src/store.mjs';
import { openOpenAiBudgetLedger } from '../src/openai/budget-ledger.mjs';
import { canonicalJson, sha256Hex } from '../src/utils/objects.mjs';
import { completedInvestigation, day, deepReceipts, investigation, reviewed, storeLead, synthesisOutput, taskLine } from './helpers/card-receipts.mjs';
import { buildCardReviewPacket } from '../src/card-review-packet.mjs';
import { configureTestBudget, makeActivatedTestBudgetDb, runCliMem, makePeerPngDataUri, TINY_PNG_B64, withTempDirAsync } from './helpers/test-fixtures.mjs';

const profile = JSON.parse(readFileSync(new URL('../docs/design/reference-profile.r59.draft.json', import.meta.url)));
const tasks = ['review-judge', 'return-cause-diagnosis', 'rights-prescreen', 'factory-inquiry-1688'];
const image = 'data:image/png;base64,' + TINY_PNG_B64;

async function withCard(fn, { savedCoreRubrics = true } = {}) {
  return withTempDirAsync('card-research-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = investigation(store, dir, 'synthetic-research');
      if (!savedCoreRubrics) entry.raw_receipt_files = entry.raw_receipt_files.filter(file => !file.startsWith('rubric-'));
      const form = store.getCandidateForm(entry.form.form_id);
      const originals = deepReceipts(form);
      if (savedCoreRubrics) readCardStep5Receipts(Object.fromEntries(Object.entries(originals)
        .filter(([task]) => ['existing_solution_fit', 'storage_tolerance', 'transport_tolerance', 'routine_complexity'].includes(task.split(':')[1]))),
      form, dir, { store });
      entry.return_cause_diagnosis_input = originals['return-cause-diagnosis'].input;
      const sku = entry.return_cause_diagnosis_input.target_variant_sku;
      const judge = originals['review-judge'].input;
      entry.review_judge_input = { ...judge, target_variant_sku: sku, reviews: judge.reviews.map(row => ({ ...row, variant_sku: sku })) };
      entry.rights_prescreen_input = originals['rights-prescreen'].input;
      entry.factory_inquiry_input = originals['factory-inquiry-1688'].input;
      const prepare = () => prepareLiveBatch({ store, spec: { candidates: [entry], as_of_date: day }, specBaseDir: dir,
        profile, deferReview: true }).boundBatch.candidates[0];
      const journal = { batchId: 'synthetic-run', beforeDispatch() {} };
      const score = { queue: 'qualifying', qualification: { counts_toward_target: true } };
      const args = { candidate: prepare(), entry, form, score, claim: { reservoir_id: 'synthetic-lead' }, journal,
        missing_tasks: tasks, specBaseDir: dir, reassess: () => ({ candidate: prepare(), score }) };
      const outputs = Object.fromEntries(tasks.map(task => [task, originals[task].receipt.result]));
      const executor = (providers, extra = {}) => createSelectionExecutors({ store, providers, journal,
        receiptStoreDir: dir, serviceTier: 'ultrafast', profile, ...extra });
      await fn({ store, dir, args, outputs, originals, executor });
    } finally {
      store.close();
    }
  });
}

test('finalist lookups inspect the physical ASIN and estimate its fees at the pricing comparable’s price', async () => {
  await withCard(async ({ dir, args, executor }) => {
    const physicalAsin = 'B0PHYS0001';
    const pricingAsin = 'B0PRICE001';
    const calls = [];
    const result = await executor({}).providers.observe({
      action: 'sp_api_finalist', baseDir: dir, asOfDate: day,
      claim: { form_id: args.form.form_id, merge_provenance_json: '[]' },
      entry: { form: args.entry.form }, physicalCalibrationAsin: physicalAsin,
      candidate: { screening: { reference_price_usd: { target_variant_asin: pricingAsin, value: 50, price_reference_only: true } } },
      lookup(request) {
        const { endpoint, parameters } = request.params;
        calls.push(parameters);
        const payload = { endpoint };
        return { completed: true, payload, payload_sha256: sha256Hex(canonicalJson(payload)) };
      },
    });
    assert.deepEqual([calls[0].path.asin, calls[1].path.Asin, calls[2].query.asin], Array(3).fill(physicalAsin));
    assert.equal(calls[1].body.FeesEstimateRequest.PriceToEstimateFees.ListingPrice.Amount, 50);
    assert.equal(result.sp_api_calibration_inputs.asin, physicalAsin);
  });
});

test('a successful rights receipt survives an interrupted synthesis and resume sends only the missing synthesis', async () => {
  await withCard(async ({ store, args, outputs, executor }) => {
    const waiting = Promise.withResolvers();
    const started = [];
    let first = true;
    const { executeTasks } = executor({ workflowTask: async ({ task, input, policy }) => {
      started.push(task);
      assert.equal(policy.selectionBatchId, args.journal.batchId);
      assert.equal(policy.selectionReservoirId, args.claim.reservoir_id);
      assert.equal(policy.selectionTask, task);
      if (first && task === 'card-qualitative-synthesis') {
        await waiting.promise;
        throw new Error('review connection interrupted');
      }
      return taskLine(task, input, task === 'card-qualitative-synthesis' ? synthesisOutput(input) : outputs[task]);
    } });
    const firstRun = executeTasks(args);
    firstRun.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([...started].sort(), ['card-qualitative-synthesis', 'rights-prescreen']);
    assert.deepEqual(store.getCardWorkflowReceipts(args.form).map(row => row.task), ['rights-prescreen']);
    waiting.resolve();
    await assert.rejects(firstRun, /review connection interrupted/);
    first = false;
    started.length = 0;
    await executeTasks(args);
    assert.deepEqual(started, ['card-qualitative-synthesis']);
    assert.deepEqual(readCardStep5Receipts(null, args.form, args.specBaseDir, { store }).missing, []);
  }, { savedCoreRubrics: false });
});

test('one synthesis restores all grounded judgments, target-variant returns and five manual inquiry questions', async () => {
  await withCard(async ({ store, args, outputs, executor }) => {
    const weekly = Array.from({ length: 260 }, (_, i) => ({
      time: String(Date.UTC(2021, 0, 4 + 7 * i) / 1000), value: [i < 208 ? 20 : 40],
    }));
    const snippets = [{ source: 'Reddit', text: 'Mounting screws can split.' }];
    const mainKeyword = args.entry.selection_evidence.main_purchase_entry.input.reverse_receipts[0].terms[0].query;
    const keepaAsin = args.candidate.screening.reference_price_usd.target_variant_asin;
    for (const [file, data] of Object.entries({
      'keyword-months.json': { keyword: mainKeyword, series: { searchVolume: [{ date: '2026-06-01', value: 12 }] } },
      'category-months.json': { monthlyList: [{ statMonth: '202606', totalSales: 45 }] },
      'reverse-traffic.json': { items: [{ keyword: mainKeyword, matchedAsins: [{ asin: keepaAsin, trafficShare: 0.3 }] }] },
    })) {
      writeFileSync(join(args.specBaseDir, file), JSON.stringify(data));
      args.entry.raw_receipt_files.push(file);
    }
    const patentId = 'USD123456S1';
    const grant = { canonical_id: patentId, patent_url: 'https://patents.google.com/patent/' + patentId + '/en', legal_status_hint: 'active' };
    const { form_id, spec_version, spec_sha256 } = args.form;
    args.entry.selection_evidence.public_design_patents = [{ input: { form_id, spec_version, spec_sha256 },
      receipt: grant, receipt_sha256: sha256Hex(canonicalJson(grant)) }];
    const factoryImage = makePeerPngDataUri(20);
    const quote = args.entry.quotes_1688[0];
    const vision = quote.vision_receipt;
    vision.input.images.push(factoryImage);
    vision.input.listing_attributes.material = 'stainless steel';
    quote.vision_receipt = taskLine('1688-vision', vision.input, vision.receipt.result);
    quote.vision_receipt.receipt.receipt.model = 'gpt-6.1-terra';
    quote.vision_receipt.receipt_sha256 = sha256Hex(canonicalJson(quote.vision_receipt.receipt));
    args.entry.return_cause_diagnosis_input.external_snippets = snippets;
    args.entry.supported_opportunity_input = { candidate_spec: { owner_observation: 'check early demand' } };
    for (const channel of ['WEB', 'SHOPPING']) {
      const file = 'keyword_google_trend-' + channel + '.json';
      const body = channel === 'WEB' ? { keyword: 'drawer pull', gprop: 'WEB', series: {
        interest: weekly.map(p => ({ timestamp: Number(p.time), value: p.value[0] })) } }
        : { query: 'drawer pull', property: 'froogle', default: { timelineData: weekly } };
      writeFileSync(join(args.specBaseDir, file), JSON.stringify(body));
      args.entry.raw_receipt_files.push(file);
    }
    writeFileSync(join(args.specBaseDir, 'google-trend-sparse.json'), JSON.stringify({ query: 'drawer pull',
      gprop: 'WEB', default: { timelineData: [weekly[0], weekly.at(-1)] } }));
    args.entry.raw_receipt_files.push('google-trend-sparse.json');
    args.entry.return_cause_diagnosis_input.target_sku_tokens = ['Black', 'Square'];
    const [review] = args.entry.review_judge_input.reviews;
    review.skus = ['Color: Black', 'Shape: Square'];
    args.entry.review_judge_input.reviews.push({ ...review, review_id: 'round-sibling', skus: ['Color: Black', 'Shape: Round'] });
    const originalReviews = [...args.entry.review_judge_input.reviews, ...args.entry.return_cause_diagnosis_input.reviews];
    const originalLowStarIds = new Set(originalReviews.filter(r => (r.stars ?? r.star) <= 3).map(r => r.review_id ?? r.id));
    const fill = 30 - originalLowStarIds.size;
    const pageReviews = Array.from({ length: fill }, (_, index) => ({
      review_id: 'page-review-' + index, stars: 1, skus: review.skus,
      text: (index === fill - 1 ? 'The mounting screw snapped.' : 'Wobbly mounting. ') + 'x'.repeat(550),
    }));
    writeFileSync(join(args.specBaseDir, 'written-page.json'), JSON.stringify({ asin: keepaAsin, reviews: pageReviews }));
    args.entry.raw_receipt_files.push('written-page.json');
    const calls = [];
    const { executeTasks } = executor({
      fetchPatentDrawings: async () => ({ ...grant, drawing_set_complete: true, data_uris: [image],
        figure_sha256s: [sha256Hex(Buffer.from(TINY_PNG_B64, 'base64'))] }),
      async workflowTask({ task, input, policy }) {
        calls.push(policy.selectionTask);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(new Set(calls).size, 3, 'all three requests start before the first receipt settles');
        if (task === 'patent-visual-compare') {
          assert.deepEqual(input.factory_1688_images, [factoryImage]);
          return taskLine(task, input, { schema_version: 1, contract: 'DesignPatentVisualComparator', form_id,
            patent_id: patentId, verdict: 'distinct_appearance_low_risk', applies_to_target_spec: false, view_gaps: [],
            solid_line_claimed_features_zh: '图示保护转轴。', visual_similarities_zh: [], visual_differences_zh: ['工厂件无转轴。'],
            actionable_conclusion_zh: '外观结构不同。', disclaimer_zh: '仅作初筛。' });
        }
        if (task === 'card-qualitative-synthesis') {
          assert.deepEqual(input.external_snippets, snippets);
          const defects = input.reviews.filter(r => r.stars >= 1 && r.stars <= 3);
          assert.equal(defects.length, 30);
          assert.ok(defects.every(r => [...r.text].length <= 500));
          assert.match(defects.at(-1).text, /mounting screw snapped/);
          for (const group of ['keepa_multi_month_peer_history', 'google_trends_5y', 'keyword_monthly_trends',
            'category_report_24m_monthly', 'reverse_keyword_peer_traffic', 'search_page_top_peers']) {
            const block = input.market_evidence[group];
            const rows = Array.isArray(block) ? block : [block];
            assert.ok(rows.length && rows.every(row => row?.evidence_ref && input.evidence_refs.includes(row.evidence_ref)), group);
          }
          assert.equal(input.market_evidence.owner_observation, 'check early demand');
          const trends = input.market_evidence.google_trends_5y;
          assert.deepEqual(trends.map(row => row.channel).sort(), ['SHOPPING', 'WEB']);
          for (const row of trends) {
            assert.equal(row.points_count, 260);
            assert.equal(row.recent_52w_mean, 40);
            assert.equal(row.recent_12m_points.length, 12);
            assert.ok(input.evidence_refs.includes(row.evidence_ref));
          }
          assert.deepEqual(input.target_sku_tokens, ['Black', 'Square']);
          assert.equal(input.reviews.find(row => row.review_id === 'synthetic-review').sku_verified, true);
          assert.equal(input.reviews.find(row => row.review_id === 'round-sibling').sku_verified, false);
          assert.equal(input.quotes_1688.length, 1);
          assert.match(input.quotes_1688[0].receipt_sha256, /^[a-f0-9]{64}$/);
          assert.ok(input.quotes_1688[0].package);
          const missingCheck = synthesisOutput(input);
          delete missingCheck.storage_tolerance.pre_checks.strongest_counterevidence_zh;
          assert.throws(() => parseWorkflowTaskResult(task, missingCheck, input), /pre_checks/);
          const missingItem = synthesisOutput(input);
          delete missingItem.transport_tolerance;
          assert.throws(() => parseWorkflowTaskResult(task, missingItem, input), /transport_tolerance/);
        } else if (task === 'rights-prescreen') {
          assert.equal(input.images.length, 2);
          assert.ok(input.image_sources.includes('Amazon ' + keepaAsin));
          assert.ok(input.images.includes(factoryImage));
          assert.ok(input.listings_restrictions);
          assert.equal(input.factory_material_details[0].listing_material, 'stainless steel');
          assert.equal(input.sensitive_freebie_flags[0].flags.strong_magnet, 'none');
        }
        return taskLine(task, input, task === 'card-qualitative-synthesis' ? synthesisOutput(input) : outputs[task]);
      },
    });
    args.candidate = args.reassess().candidate;
    await executeTasks(args);
    const updated = args.reassess().candidate;
    assert.deepEqual(calls.sort(), ['card-qualitative-synthesis', 'patent-visual-compare', 'rights-prescreen']);
    assert.equal(updated.return_cause_diagnosis.target_variant_sku, args.entry.review_judge_input.target_variant_sku);
    assert.equal(updated.factory_inquiry_1688.auto_send_prohibited, true);
    assert.equal(updated.factory_inquiry_1688.wangwang_questions.length, 5);
    assert.match(updated.factory_inquiry_1688.wangwang_questions[0], /1688 问厂/);
    assert.match(updated.factory_inquiry_1688.wangwang_questions[1], /100 套.*300 套.*深圳.*含运.*交期/);
    for (const key of ['supported_opportunity', 'purchase_entry_match']) {
      assert.equal(updated.judgments[key].anchor, 6);
    }
    for (const [item, anchor] of Object.entries({ feasible_light_differentiation: 1, existing_solution_fit: 3,
      storage_tolerance: 2, transport_tolerance: null, routine_complexity: 1 })) {
      assert.equal(updated.judgments[item].anchor, anchor, item);
      assert.ok(updated.judgments[item].pre_checks.strongest_counterevidence_zh);
      assert.deepEqual(updated.judgments[item].counter_evidence, []);
    }
    assert.equal(updated.judgments.transport_tolerance.sample_check_required, true);
    calls.length = 0;
    await executeTasks(args);
    assert.deepEqual(calls, []);
  }, { savedCoreRubrics: false });
});

test('a completed standalone return receipt replays and only the missing individual assessments run', async () => {
  await withCard(async ({ args, originals, outputs, executor }) => {
    args.entry.review_judge_input = originals['review-judge'].input;
    const calls = [];
    const ledger = { getAttemptByLogicalId: id => id.startsWith('wf:return-cause-diagnosis:') ?
      { status: 'completed', attempt_id: 'old-return' } : null };
    const { executeTasks } = executor({ workflowTask: ({ task, input, policy }) => {
      calls.push([task, policy.recoveryAttemptId]);
      return taskLine(task, input, task === 'card-qualitative-synthesis' ? synthesisOutput(input) : outputs[task]);
    } }, { openaiHooks: { workflow: { policy: { ledger } } } });
    await executeTasks(args);
    assert.deepEqual(calls[0], ['return-cause-diagnosis', 'old-return']);
    assert.deepEqual(calls.slice(1).map(([task]) => task).sort(), ['factory-inquiry-1688', 'review-judge', 'rights-prescreen']);
  });
});

test('partial historical Step 5 receipts survive resume without their original top-level inputs', async () => {
  await withCard(async ({ store, args, originals, outputs, executor }) => {
    const completed = Object.fromEntries(['review-judge', 'return-cause-diagnosis'].map(task => [task, originals[task]]));
    readCardStep5Receipts(completed, args.form, args.specBaseDir, { store });
    delete args.entry.review_judge_input;
    delete args.entry.return_cause_diagnosis_input;
    const calls = [];
    await executor({ workflowTask({ task, input, policy }) {
      calls.push(policy.selectionTask);
      const result = task === 'review-judge' ? { contract: 'PainPointAndRubricJudge',
        schema_version: 1, item_id: input.item_id, status: 'unknown', support_level: 'unknown', route: null,
        reason: 'Fixture has insufficient evidence.', evidence_refs: [], counter_evidence: [], review_citations: [] } : outputs[task];
      return taskLine(task, input, result);
    } }).executeTasks(args);
    assert.deepEqual(calls.sort(), ['factory-inquiry-1688', 'review-judge:existing_solution_fit', 'review-judge:purchase_entry_match',
      'review-judge:routine_complexity', 'review-judge:storage_tolerance', 'review-judge:supported_opportunity',
      'review-judge:transport_tolerance', 'rights-prescreen']);
    for (const [task, packet] of Object.entries(completed)) {
      assert.equal(store.getCardWorkflowReceipts(args.form).find(row => row.task === task).receipt_sha256, packet.receipt_sha256);
    }
  }, { savedCoreRubrics: false });
});

test('a pending historical rubric fences synthesis and recovers the original single request', async () => {
  await withCard(async ({ store, dir, args, executor }) => {
    const ledger = openOpenAiBudgetLedger(store, { testMode: true, nowFn: () => new Date(day + 'T18:00:00Z') });
    const journal = new SelectionRunJournal(store, args.journal.batchId, day, 1, dir);
    journal.acquire({ limit: 1, context: {} });
    storeLead(store, args.form.form_id);
    args.claim = journal.nextClaim(new Map());
    configureTestBudget(ledger);
    const attempt = ledger.reserveBillableRequest({ logicalRequestId: 'synthetic-interrupted-rubric', model: 'gpt-6.1-terra',
      endpoint: '/v1/responses', payloadSha256: '3'.repeat(64), reservedCents: 1, selectionTask: 'review-judge',
      selectionReservoirId: args.claim.reservoir_id, selectionBatchId: journal.batchId });
    ledger.markPendingRecovery(attempt.attempt_id);
    const seen = new Map();
    const { executeTasks } = executor({ workflowTask({ task, policy }) {
      seen.set(policy.selectionTask, policy.recoveryAttemptId);
      throw new Error('fixture transport suspended');
    } });
    await assert.rejects(executeTasks(args), /fixture transport suspended/);
    assert.equal(seen.get('review-judge'), attempt.attempt_id);
    assert.equal(seen.has('card-qualitative-synthesis'), false);
    assert.equal(ledger.getAttemptById(attempt.attempt_id).status, 'pending_recovery');
    ledger.close();
  });
});

test('confirmed design requires all official figures and current factory photos before comparing, then a hard exclusion stops inquiry', async () => {
  await withCard(async ({ store, args, outputs, originals, executor }) => {
    const id = 'USD123456S1';
    const rights = structuredClone(outputs['rights-prescreen']);
    Object.assign(rights.specific_design_rights, { status: 'needs_verification', citations: [{
      title: 'Public grant', identifier: id, url: 'https://patents.google.com/patent/' + id + '/en',
      applies_to_target_spec: true, legal_status: 'active',
    }] });
    readCardStep5Receipts({ 'review-judge': originals['review-judge'], 'return-cause-diagnosis': originals['return-cause-diagnosis'],
      'rights-prescreen': taskLine('rights-prescreen', originals['rights-prescreen'].input, rights) }, args.form, args.specBaseDir, { store });
    assert.ok(readCardStep5Receipts(null, args.form, args.specBaseDir, { store }).missing.includes('patent-visual-compare'));
    const dispatched = [];
    const gallery = Array.from({ length: 9 }, (_, index) =>
      '<meta itemprop="full" content="https://patentimages.storage.googleapis.com/a/b/c/US-D0123456-D' +
      String(index + 1).padStart(5, '0') + '.png">').join('');
    const providers = { fetchPatentDrawings: async (_, options) => {
      const { fetchPublicUsDesignPatentDrawings } = await import('../src/openai/patent-visual-compare.mjs');
      return fetchPublicUsDesignPatentDrawings(id, { ...options, fetchImpl: async url =>
        url.endsWith('/en') ? new Response(gallery) : new Response(Buffer.from(TINY_PNG_B64, 'base64')) });
    }, workflowTask: async ({ task, input }) => {
      dispatched.push(task);
      assert.equal(input.patent_drawing_images.length, 9);
      assert.deepEqual(input.factory_1688_images, [image]);
      return taskLine(task, input, { schema_version: 1, contract: 'DesignPatentVisualComparator', form_id: args.form.form_id,
        patent_id: id, verdict: 'high_similarity_eliminate', applies_to_target_spec: true,
        solid_line_claimed_features_zh: '保护转轴。', visual_similarities_zh: ['转轴轮廓一致。'],
        visual_differences_zh: [], actionable_conclusion_zh: '本规格命中专利，淘汰。', disclaimer_zh: '仅作初筛。' });
    } };
    assert.deepEqual(await executor(providers).executeTasks(args), { patent_view_gaps: ['factory_1688_views'] });
    assert.deepEqual(dispatched, []);
    args.entry.patent_visual_inputs = [{ patent_id: id, factory_offer_id: args.entry.quotes_1688[0].offer_id, factory_1688_images: [image] }];
    const offline = executor({ ...providers, fetchPatentDrawings: () => assert.fail('Offline public patent download') },
      { openaiHooks: { workflow: { policy: { cacheOnly: true } } } });
    assert.deepEqual(await offline.executeTasks(args), { patent_view_gaps: ['official_patent_views'] });
    await executor(providers).executeTasks(args);
    assert.deepEqual(dispatched, ['patent-visual-compare']);
    assert.deepEqual(readCardStep5Receipts(null, args.form, args.specBaseDir, { store }).missing, ['factory-inquiry-1688']);
  });
});

test('a saved active public grant remains due after rights prescreen returned no hit', async () => {
  await withCard(async ({ args, originals, executor }) => {
    const id = 'USD123456S1';
    const receipt = { canonical_id: id, patent_url: 'https://patents.google.com/patent/' + id + '/en', legal_status_hint: 'active' };
    const { form_id, spec_version, spec_sha256 } = args.form;
    args.entry.selection_evidence.public_design_patents = [{ input: { form_id, spec_version, spec_sha256 },
      receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) }];
    args.entry.step5_receipts = originals;
    const { candidate } = args.reassess();
    assert.deepEqual(candidate.public_design_patents.map(patent => patent.patent_id), [id]);
    assert.deepEqual(candidate.step5_research.missing_tasks, ['patent-visual-compare']);
    assert.equal(candidate.judgments.specific_design_rights.anchor, null);
    assert.equal(candidate.design_figures_rule_skipped, false);
    args.entry.patent_visual_inputs = [{ patent_id: id, factory_offer_id: args.entry.quotes_1688[0].offer_id, factory_1688_images: [image] }];
    const { executeTasks } = executor({
      fetchPatentDrawings: async () => ({ ...receipt, drawing_set_complete: true, data_uris: [image],
        figure_sha256s: [sha256Hex(Buffer.from(TINY_PNG_B64, 'base64'))] }),
      workflowTask: ({ task, input }) => {
        assert.equal(task, 'patent-visual-compare');
        assert.equal(input.patent_id, id);
        return taskLine(task, input, { schema_version: 1, contract: 'DesignPatentVisualComparator', form_id,
          patent_id: id, verdict: 'distinct_appearance_low_risk', applies_to_target_spec: false, view_gaps: [],
          solid_line_claimed_features_zh: '实线保护转轴。', visual_similarities_zh: [], visual_differences_zh: ['实物没有转轴。'],
          actionable_conclusion_zh: '当前候选明显不同。', disclaimer_zh: '仅作初筛。' });
      },
    });
    await executeTasks({ ...args, candidate });
    assert.deepEqual(args.reassess().candidate.step5_research.missing_tasks, []);
  });
});

test('Step 5 fetches the missing side view from the verified offer and Gate-4 receives the new photograph', async () => {
  await withCard(async ({ store, dir, args, originals }) => {
    const patent = 'USD123456S1';
    const grant = { canonical_id: patent, legal_status_hint: 'active', patent_url: 'https://patents.google.com/patent/' + patent + '/en' };
    const { form_id, spec_version, spec_sha256 } = args.form;
    args.entry.selection_evidence.public_design_patents = [{ input: { form_id, spec_version, spec_sha256 },
      receipt: grant, receipt_sha256: sha256Hex(canonicalJson(grant)) }];
    args.entry.step5_receipts = originals;
    const side = makePeerPngDataUri(88);
    const sideHash = sha256Hex(Buffer.from(side.split(',')[1], 'base64'));
    const stages = [];
    storeLead(store, form_id);
    const run = await runSelectionAgentLoop({ store, profile, specBaseDir: dir, asOfDate: day, receiptStoreDir: dir,
      reportDir: join(dir, 'report'), batchId: 'gallery', limit: 1, maxWaves: 0, testHooks: { allowTestDoubleReceipt: true },
      providers: { investigate: () => args.entry, fetchFactoryViews({ offer_id, quote }) {
        assert.equal(offer_id, args.entry.quotes_1688[0].offer_id);
        assert.equal(quote.offer_id, offer_id);
        stages.push('gallery');
        return { offer_id, factory_1688_images: [side] };
      }, fetchPatentDrawings: () => ({ ...grant, drawing_set_complete: true, data_uris: [image],
        figure_sha256s: [sha256Hex(Buffer.from(TINY_PNG_B64, 'base64'))] }),
      workflowTask({ task, input }) {
        assert.equal(task, 'patent-visual-compare');
        assert.ok(input.factory_1688_images.includes(side));
        stages.push(task);
        return taskLine(task, input, { schema_version: 1, contract: 'DesignPatentVisualComparator', form_id,
          patent_id: patent, verdict: 'distinct_appearance_low_risk', applies_to_target_spec: false, view_gaps: [],
          solid_line_claimed_features_zh: '实线保护转轴。', visual_similarities_zh: [], visual_differences_zh: ['侧面无转轴。'],
          actionable_conclusion_zh: '已核对侧面结构。', disclaimer_zh: '仅作初筛。' });
      }, async review({ form, candidate, entry }) {
        const audit = buildCardReviewPacket({ form, candidate, entry, store, specBaseDir: dir, receiptDir: dir });
        assert.ok(audit.packet.attachment_sha256s.includes(sideHash), 'Gate-4 must see the same side view');
        stages.push('Gate4');
        return reviewed(form, dir, candidate.screening.reference_price_usd.target_variant_asin, 'included', { candidate });
      } } });
    assert.deepEqual(stages, ['gallery', 'patent-visual-compare', 'Gate4'], JSON.stringify(run.checkpoint));
    assert.equal(run.selection_ledger.delivered, 1);
  });
});

for (const gap of ['factory_1688_views', 'official_patent_views']) {
  test('missing ' + gap + ' parks one candidate and delivers its replacement', async () => {
    await withCard(async ({ store, dir, args, originals, outputs }) => {
      const id = 'USD123456S1';
      const rights = structuredClone(outputs['rights-prescreen']);
      Object.assign(rights.specific_design_rights, { status: 'needs_verification', citations: [{
        title: 'Public grant', identifier: id, url: 'https://patents.google.com/patent/' + id + '/en',
        applies_to_target_spec: true, legal_status: 'active',
      }] });
      args.entry.step5_receipts = { ...originals, 'rights-prescreen': taskLine('rights-prescreen', originals['rights-prescreen'].input, rights) };
      delete args.entry.step5_receipts['factory-inquiry-1688'];
      if (gap === 'official_patent_views') {
        args.entry.patent_visual_inputs = [{ patent_id: id, factory_offer_id: args.entry.quotes_1688[0].offer_id, factory_1688_images: [image] }];
      }
      const replacement = await completedInvestigation(store, dir, 'replacement');
      storeLead(store, args.form.form_id);
      storeLead(store, replacement.form.form_id);
      const run = await runSelectionAgentLoop({ store, profile, specBaseDir: dir, asOfDate: day, receiptStoreDir: dir,
        reportDir: join(dir, 'report'), batchId: 'gap', limit: 1, maxWaves: 0, testHooks: { allowTestDoubleReceipt: true },
        providers: { investigate: claim => claim.form_id === args.form.form_id ? args.entry : replacement,
          fetchPatentDrawings: async () => ({ canonical_id: id, drawing_set_complete: false }),
          workflowTask: () => assert.fail('Incomplete drawings must never be submitted.') } });
      assert.equal(run.status, 'complete', JSON.stringify(run.checkpoint));
      assert.equal(run.selection_ledger.dispositions.pending_evidence, 1);
      const held = store.db.prepare(`SELECT c.decision_json, r.scratch_reason_code FROM selection_run_cards c
        JOIN reservoir_items r USING(reservoir_id) WHERE c.batch_id=? AND r.form_id=?`).get('gap', args.form.form_id);
      if (gap === 'factory_1688_views') {
        assert.equal(held.decision_json, null);
        assert.equal(held.scratch_reason_code, 'wait_1688_gallery');
      } else {
        assert.deepEqual(JSON.parse(held.decision_json).candidate.patent_view_gaps, [gap]);
      }
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'report', 'result.json'))).qualifying_order, ['replacement']);
    });
  });
}

test('a real slider during a historical rights top-up stops the following single factory inquiry', async () => {
  await withCard(async ({ store, dir, args, outputs, originals, executor }) => {
    readCardStep5Receipts({ 'review-judge': originals['review-judge'],
      'return-cause-diagnosis': originals['return-cause-diagnosis'] }, args.form, dir, { store });
    const journal = new SelectionRunJournal(store, 'paused-step5', day, 1, dir);
    journal.acquire({ limit: 1, context: {} });
    const submitted = [];
    const { executeTasks } = executor({ workflowTask: ({ task, input }) => {
      submitted.push(task);
      if (task === 'rights-prescreen') store.pauseQueue('gate1b_1688_queue', 'Visible slider on checkout.');
      return taskLine(task, input, outputs[task]);
    } }, { journal });
    await assert.rejects(executeTasks(args), { code: 'CAPTCHA_PAUSED' });
    assert.deepEqual(submitted, ['rights-prescreen']);
  });
});

test('packed SpecMatcher CLI stops before the next billable pack when its batch freezes', async () => {
  await withCard(async ({ dir, args }) => {
    const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
    const store = openSelectionStore(dbPath);
    try {
      const batchId = 'peer-stop';
      const journal = new SelectionRunJournal(store, batchId, day, 2, dir);
      journal.acquire({ limit: 2, context: {} });
      const form = store.upsertCandidateForm(args.entry.form).form;
      storeLead(store, form.form_id);
      journal.bindForm(journal.nextClaim(new Set()), form, day);
      const input = join(dir, 'peers.json');
      const peer = args.entry.selection_evidence.spec_matches[0].input;
      writeFileSync(input, JSON.stringify([peer, { ...peer, peer_listing: { ...peer.peer_listing, asin: 'B0SYNPEER2' } }]));
      let submitted = 0;
      const hooks = { testLedgerOptions: ledgerOpts, openAiClientOptions: { testMode: true, fetchImpl: async (_, init) => {
        assert.equal(init.method, 'POST');
        submitted++;
        store.db.prepare('UPDATE selection_runs SET dispatch_frozen=1 WHERE batch_id=?').run(batchId);
        const content = JSON.parse(init.body).input[1].content;
        const { buyer_task } = JSON.parse(content[0].text);
        const peers = content
          .filter(part => part.type === 'input_text' && part.text.startsWith('{'))
          .map(part => JSON.parse(part.text))
          .filter(obj => typeof obj.asin === 'string');
        const matches = peers.map(row => ({ asin: row.asin, scope: row.scope, buyer_task,
          verdict: 'exact_match', comparable_for_q31: true, variant_role: 'target_complete_kit',
          sub_form_id: null, visual_mold_cluster_id: null, contains_wood_or_bamboo: 'unknown',
          contains_magnet: 'unknown', fba_rate_card_family: 'standard',
          reason: 'Synthetic kit.', evidence_refs: row.evidence_refs }));
        return Response.json({ id: 'resp_peer_' + submitted, status: 'completed', model: 'gpt-6.1-terra',
          usage: { input_tokens: 10, output_tokens: 10 }, output: [{ type: 'message', content: [{ type: 'output_text',
            text: JSON.stringify({ contract: 'SpecMatcherPack', schema_version: 1, matches }) }] }] });
      } } };
      const options = ['openai-task', '--task', 'spec-matcher', '--db', dbPath, '--credential-file', credPath,
        '--input', input, '--output', join(dir, 'matches.json'), '--pack-size', '1', '--peer-concurrency', '1'];
      for (const scope of [[], ['--batch-id', batchId]]) {
        const cli = await runCliMem([...options, ...scope], hooks);
        assert.equal(submitted, 1, cli.stderr);
        assert.notEqual(cli.code, 0);
        assert.match(cli.stderr, /本批次已停止新请求/);
      }
    } finally {
      store.close();
    }
  });
});

test('default Astra max Gate-4 submits a reproducible packet with source-bound peer, SKU, calibration and margin facts', async () => {
  await withCard(async ({ dir, args, executor }) => {
    let recorded;
    const review = executor({}, { openaiHooks: { gate4: { enabled: true } }, testHooks: {
      mockCodexExecutor({ cwd, serviceTier, outputFilePath }) {
        assert.equal(serviceTier, 'ultrafast');
        const packet = JSON.parse(readFileSync(join(cwd, 'packet.json'), 'utf8'));
        recorded = packet;
        writeFileSync(outputFilePath, JSON.stringify({ schema_version: packet.schema_version, review_id: packet.review_id,
          packet_sha256: packet.packet_sha256, subjects: packet.subjects.map(subject => ({
            subject_id: subject.subject_id, disposition: 'included', finding_kind: 'sample_confirmation',
            criterion_ids: packet.criteria.rules.map(rule => rule.criterion_id), evidence_ids: [packet.evidence[0].evidence_id],
            reason: '未标细分牌号，拿样确认。' })),
          answers: packet.questions.map(question => ({ question_id: question.question_id, status: 'answered', basis: 'fact',
            evidence_ids: [packet.evidence[0].evidence_id], explanation: '核对原回执。' })), gaps: [], contradictions: [],
          conclusion: '已逐项复核。' }));
        return { exitCode: 0 };
      },
    } }).reviewCard;
    const checked = await review(args);
    assert.equal(checked.envelope.status, 'ready', checked.envelope.reason);
    const source = JSON.stringify(recorded.evidence);
    assert.ok(source.includes(args.entry.selection_evidence.spec_matches[0].receipt_sha256));
    assert.ok(source.includes(args.entry.quotes_1688[0].redacted_webp_sha256));
    assert.ok(source.includes('59.8824'));
    assert.ok(source.includes('referral_fraction'));
    assert.match(recorded.economics_sha256, /^[a-f0-9]{64}$/);
    for (const edit of [
      scenario => { scenario.cost_ledger.price_usd += 1; },
      scenario => { scenario.cost_ledger.lines.find(line => line.id === 'procurement').amount_usd += 1; },
      scenario => { scenario.cost_ledger.pkg = { ...scenario.cost_ledger.pkg, weight_lb: 11 }; },
      scenario => { scenario.quote_id += '-replacement'; },
      scenario => { scenario.cost_ledger.refund_fraction = 0.2; },
      scenario => { scenario.cost_ledger.referral_terms.referral_fraction = 0.11; },
      scenario => { scenario.cost_ledger.lines.find(line => line.id === 'fulfillment').amount_usd += 1; },
    ]) {
      const changed = structuredClone(args.candidate);
      edit((changed.economics.operating_periods?.[0] ?? changed.economics).scenarios[0]);
      assert.throws(() => applyCardReview(changed, checked, checked.packet, recorded.attachment_sha256s, {
        allowTestDoubleReceipt: true, receiptStoreDir: dir,
      }), /economics|经济|成本|毛利/);
      assert.notEqual(changed.evidence_review?.validated_envelope, true);
    }
    assert.equal(recorded.criteria.rules.length, 5);
    assert.ok(checked.attachmentFiles.length);
    assert.deepEqual(checked.attachmentFiles.map(file => file.sha256), recorded.attachment_sha256s);
    assert.equal(applyCardReview(args.candidate, checked, checked.packet, recorded.attachment_sha256s, {
      allowTestDoubleReceipt: true, receiptStoreDir: dir,
    }).candidate.gate4_sample_confirmation_items.length, 1);
  });
});

test('patent comparison reuses the current factory vision receipt gallery and excludes its checkout screenshot', async () => {
  await withCard(async ({ store, args, originals, outputs, executor }) => {
    const id = 'USD123456S1';
    const factoryPhoto = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4UaEBAAN0AWnL+tDXAAAAAElFTkSuQmCC';
    const quote = args.entry.quotes_1688[0];
    const vision = quote.vision_receipt;
    const wired = taskLine('1688-vision', { ...vision.input, images: [image, factoryPhoto] }, vision.receipt.result);
    wired.receipt.receipt.model = vision.receipt.receipt.model;
    const { canonicalJson, sha256Hex } = await import('../src/utils/objects.mjs');
    wired.receipt_sha256 = sha256Hex(canonicalJson(wired.receipt));
    quote.vision_receipt = wired;
    args.reassess();
    const rights = structuredClone(outputs['rights-prescreen']);
    Object.assign(rights.specific_design_rights, { status: 'needs_verification', citations: [{
      title: 'Public grant', identifier: id, url: 'https://patents.google.com/patent/' + id + '/en',
      applies_to_target_spec: true, legal_status: 'active',
    }] });
    readCardStep5Receipts({ ...originals, 'rights-prescreen': taskLine('rights-prescreen', originals['rights-prescreen'].input, rights) },
      args.form, args.specBaseDir, { store });
    const { executeTasks } = executor({
      fetchPatentDrawings: async () => ({ canonical_id: id, drawing_set_complete: true, patent_url: 'https://www.uspto.gov/',
        data_uris: [image], figure_sha256s: [sha256Hex(Buffer.from(TINY_PNG_B64, 'base64'))] }),
      workflowTask: ({ task, input }) => {
        assert.deepEqual(input.factory_1688_images, [factoryPhoto]);
        return taskLine(task, input, { schema_version: 1, contract: 'DesignPatentVisualComparator', form_id: args.form.form_id,
          patent_id: id, verdict: 'distinct_appearance_low_risk', applies_to_target_spec: false,
          solid_line_claimed_features_zh: '实线保护转轴。', visual_similarities_zh: [], visual_differences_zh: ['实物没有转轴。'],
          actionable_conclusion_zh: '当前候选明显不同。', disclaimer_zh: '仅作初筛。' });
      },
    });
    await executeTasks(args);
    assert.deepEqual(readCardStep5Receipts(null, args.form, args.specBaseDir, { store }).missing, []);
  });
});

test('enabled single-product rescan runs its missing workflow and signs current economics through the configured executors', async () => {
  await withCard(async ({ dir, args, originals, outputs }) => {
    const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
    const entry = { ...args.entry, step5_receipts: { ...originals } };
    delete entry.step5_receipts['factory-inquiry-1688'];
    const manifest = join(dir, 'rescan.json');
    writeFileSync(manifest, JSON.stringify({ as_of_date: day, candidates: [entry] }));
    let posted = 0, reviews = 0;
    const { upcastFactoryInquiryChecklistV1ToV2 } = await import('../src/openai/stage5-return-inquiry.mjs');
    const v2InquiryOut = upcastFactoryInquiryChecklistV1ToV2(outputs['factory-inquiry-1688']);
    const hooks = { testLedgerOptions: ledgerOpts, allowTestDoubleReceipt: true, openAiClientOptions: { testMode: true, fetchImpl: async (_, init) => {
      assert.equal(init.method, 'POST');
      assert.equal(JSON.parse(init.body).text.format.name, 'factory_inquiry_checklist_1688_v2');
      posted++;
      return Response.json({ id: 'resp_synthetic_inquiry', status: 'completed', model: 'gpt-6.1-terra',
        usage: { input_tokens: 10, output_tokens: 10 }, output: [{ type: 'message', content: [{ type: 'output_text',
          text: JSON.stringify(v2InquiryOut) }] }] });
    } }, mockCodexExecutor({ cwd, outputFilePath }) {
      const packet = JSON.parse(readFileSync(join(cwd, 'packet.json'), 'utf8'));
      reviews++;
      assert.match(packet.economics_sha256, /^[a-f0-9]{64}$/);
      writeFileSync(outputFilePath, JSON.stringify({ schema_version: packet.schema_version, review_id: packet.review_id,
        packet_sha256: packet.packet_sha256, subjects: packet.subjects.map(subject => ({ subject_id: subject.subject_id,
          disposition: 'included', finding_kind: 'none', criterion_ids: packet.criteria.rules.map(rule => rule.criterion_id),
          evidence_ids: [packet.evidence[0].evidence_id], reason: '已核对规格。' })),
        answers: packet.questions.map(question => ({ question_id: question.question_id, status: 'answered', basis: 'fact',
          evidence_ids: [packet.evidence[0].evidence_id], explanation: '已核算成本。' })), gaps: [], contradictions: [], conclusion: '通过。' }));
      return { exitCode: 0 };
    } };
    const command = ['single-product', '--rescan', '--enable', '--credential-file', credPath,
      '--db', dbPath, '--input', manifest, '--receipt-store-dir', dir];
    const state = openSelectionStore(dbPath);
    try {
      const journal = new SelectionRunJournal(state, 'owner-stop', day, 1, dir);
      journal.acquire({ limit: 1, context: {} });
      const form = state.upsertCandidateForm(entry.form).form;
      storeLead(state, form.form_id);
      journal.bindForm(journal.nextClaim(new Set()), form, day);
      state.db.prepare('UPDATE selection_runs SET dispatch_frozen=1 WHERE batch_id=?').run(journal.batchId);
      const stopped = await runCliMem(command, hooks);
      assert.deepEqual([posted, reviews], [0, 0], 'A rescan inherits the stop on its current claim.');
      assert.match(stopped.stderr, /已停止新请求/);
      state.db.prepare('UPDATE selection_runs SET dispatch_frozen=0 WHERE batch_id=?').run(journal.batchId);
    } finally { state.close(); }
    const cli = await runCliMem(command, hooks);
    assert.equal(cli.code, 0, cli.stderr);
    assert.deepEqual([posted, reviews, JSON.parse(cli.stdout).step5.status], [1, 1, 'complete']);
    const offline = ['single-product', '--rescan', '--offline', '--db', dbPath, '--input', manifest, '--receipt-store-dir', dir];
    for (const changedInput of [false, true]) {
      // Recreate a resume with only the paid request ledger, before adoption of its inquiry receipt on the card.
      const temp = openSelectionStore(dbPath);
      try { temp.db.prepare("DELETE FROM card_workflow_receipts WHERE task='factory-inquiry-1688'").run(); }
      finally { temp.close(); }
      if (changedInput) {
        entry.factory_inquiry_input.existing_wangwang_questions = ['能否核对新规格的套装数量？'];
        writeFileSync(manifest, JSON.stringify({ as_of_date: day, candidates: [entry] }));
      }
      const resumed = await runCliMem(offline, hooks);
      assert.equal(resumed.code, 0, resumed.stderr);
      assert.deepEqual(JSON.parse(resumed.stdout).step5.missing_tasks, changedInput ? ['factory-inquiry-1688'] : []);
      assert.deepEqual([posted, reviews], [1, 1]);
    }
  });
});

test('selection loop runs native Terra request preparation, Gate-4 and report delivery using only SQLite and offline executors', async () => {
  await withCard(async ({ store, dir, args, outputs }) => {
    const lookup = {
      rights_and_compliance_prescreener_v1: 'rights-prescreen',
      rights_and_compliance_prescreener_v2: 'rights-prescreen',
      rights_and_compliance_prescreener_v3: 'rights-prescreen',
      card_qualitative_and_inquiry_synthesis_v4: 'card-qualitative-synthesis',
    };
    const submitted = [];
    storeLead(store, args.form.form_id);
    const run = await runSelectionAgentLoop({ store, profile, asOfDate: day, specBaseDir: dir, receiptStoreDir: dir,
      reportDir: join(dir, 'report'), batchId: 'native', limit: 1, maxWaves: 0,
      providers: { investigate: () => args.entry },
      openaiHooks: { workflow: { enabled: true, responseExecutor: async wire => {
        const task = lookup[wire.text.format.name];
        assert.ok(task, wire.text.format.name);
        submitted.push(task);
        if (task === 'card-qualitative-synthesis') {
          assert.equal(wire.model, 'gpt-6.1-terra');
          assert.equal(wire.reasoning.effort, 'xhigh');
          assert.equal(wire.max_output_tokens, 65_536);
          assert.deepEqual(wire.tools, []);
          const input = JSON.parse(wire.input[1].content[0].text);
          assert.ok(wire.text.format.schema.required.includes('existing_solution_fit'));
          assert.ok(input.existing_solution_fit_context.evidence_refs.length);
          assert.ok(!Object.hasOwn(input, 'qa_items'));
          return synthesisOutput(input);
        }
        return outputs[task];
      } }, gate4: { enabled: true } },
      testHooks: { allowTestDoubleReceipt: true, mockCodexExecutor({ cwd, outputFilePath, stagedImagePaths }) {
        const packet = JSON.parse(readFileSync(join(cwd, 'packet.json'), 'utf8'));
        assert.equal(stagedImagePaths.length, packet.attachment_sha256s.length);
        writeFileSync(outputFilePath, JSON.stringify({ schema_version: packet.schema_version, review_id: packet.review_id,
          packet_sha256: packet.packet_sha256, subjects: packet.subjects.map(subject => ({
            subject_id: subject.subject_id, disposition: 'included', finding_kind: 'none',
            criterion_ids: packet.criteria.rules.map(rule => rule.criterion_id), evidence_ids: [packet.evidence[0].evidence_id],
            reason: '原件核对齐套。' })),
          answers: packet.questions.map(question => ({ question_id: question.question_id, status: 'answered', basis: 'fact',
            evidence_ids: [packet.evidence[0].evidence_id], explanation: '图示结构吻合。' })), gaps: [], contradictions: [],
          conclusion: '当前规格通过。' }));
        return { exitCode: 0 };
      } },
    });
    assert.equal(run.status, 'complete', JSON.stringify(run.checkpoint));
    assert.deepEqual([...submitted].sort(), ['card-qualitative-synthesis', 'rights-prescreen']);
    const result = JSON.parse(readFileSync(join(dir, 'report', 'result.json')));
    assert.deepEqual(result.qualifying_order, [args.form.form_id]);
    const fit = result.candidates[0].items.find(item => item.id === 'existing_solution_fit');
    assert.equal(fit.score, 3);
  }, { savedCoreRubrics: false });
});
