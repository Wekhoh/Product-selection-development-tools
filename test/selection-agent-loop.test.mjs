import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { openSelectionStore, sha256Hex } from '../src/store.mjs';
import { runCodexEvidenceReview } from '../src/openai/codex-runner.mjs';
import { freezeEvidenceReviewPacket } from '../src/openai/evidence-review.mjs';
import { buildStage1DecisionsRequests, parseStage1DecisionsResponses } from '../src/openai/workflow-tasks.mjs';
import { workflowLogicalRequestId } from '../src/openai/idempotent-executor.mjs';
import { runSelectionAgentLoop } from '../src/selection-agent-loop.mjs';
import {
  DEFAULT_R59_UI_READBACK,
  loadR59Profile,
  loadSyntheticBatch,
  withTempDirAsync,
} from './helpers/test-fixtures.mjs';
import { selectionEvidenceFixture, selectionTaskReceipt } from './helpers/selection-evidence.mjs';

const day = '2026-11-28';
const physical = { material: 'wood', structure: 'rigid', size: 'S', bundle: [1] };
const recorded = JSON.parse(readFileSync(new URL('../fixtures/terra-real-redacted.json', import.meta.url)));

function investigation(store, dir, id) {
  const candidate = loadSyntheticBatch().candidates[0];
  candidate.id = id;
  candidate.judgments.existing_solution_fit.complete_set_verified = true;
  const form = {
    form_id: id,
    label: id,
    buyer_task: 'Store small parts',
    saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }],
  };
  const saved = store.upsertCandidateForm(form).form;
  const proof = selectionEvidenceFixture({ dir, form: saved, candidate, asOfDate: day });
  const quote = {
    quote_id: 'quote-' + id,
    factory_id: 'factory-' + id,
    spec_variant_key: 'synthetic-rigid-kit',
    unit_price_cny: 8.317 * 7.2,
    fx_cny_per_usd: 7.2,
    pkg: { length_in: 10, width_in: 6, height_in: 2, weight_lb: 1 },
    raw_readback_ref: 'syn-readback',
    ui_readback: DEFAULT_R59_UI_READBACK,
    vision_inspection: { spec_match_verdict: 'match', component_gaps: [] },
    observed_at: day,
  };
  const scenario = candidate.economics.scenarios[0];
  scenario.quote_id = quote.quote_id;
  scenario.price_anchor = { ...candidate.screening.reference_price_usd };
  return { ...proof, form, candidate, physical_spec: physical, quotes_1688: [quote], as_of_date: day };
}

function taskLine(task, input, output) {
  return { input, receipt: selectionTaskReceipt(task, input, output) };
}

function storeLead(store, id) {
  return store.reservoir.upsertReservoirItem({
    wave_id: 'earlier-wave',
    lead_id: id,
    form_id: id,
    synonym_cluster_key: id,
    source_channel: 'keyword_library',
    primary_direction: 1,
    physical_spec: physical,
    canonical_label: id,
  });
}

function deepReceipts(form) {
  const identity = { form_id: form.form_id, spec_version: form.spec_version, spec_sha256: form.spec_sha256 };
  const rebased = (task, name) => {
    const sample = recorded[name];
    return taskLine(
      task,
      { ...structuredClone(sample.task_input), ...identity },
      { ...structuredClone(sample.raw_model_output), form_id: form.form_id },
    );
  };
  const reference = {
    title: 'Synthetic register',
    url: 'https://www.uspto.gov/',
    identifier: 'Synthetic registry',
    applies_to_target_spec: true,
    legal_status: 'active',
  };
  const clean = {
    status: 'no_public_hit_observed',
    summary: 'Completed a synthetic registry search.',
    citations: [reference],
  };
  const rights = {
    schema_version: 1,
    contract: 'RightsAndCompliancePreScreener',
    specific_design_rights: clean,
    trademark_conflicts: clean,
    applicable_public_requirements: { ...clean, frameworks_checked: ['CPSC'] },
    trade_duty_alerts: { ...clean },
    disclaimer: recorded.rights_prescreen_u0002f_slash_escape.raw_model_output.disclaimer,
  };
  const review = {
    review_id: 'synthetic-review',
    text: 'The latch wiggles',
    variant_sku: 'SKU-1',
    sku_verified: true,
    stars: 2,
  };
  const judge = {
    schema_version: 1,
    contract: 'PainPointAndRubricJudge',
    item_id: 'feasible_light_differentiation',
    status: 'supported',
    support_level: 'strong',
    reason: 'Tighten the latch',
    evidence_refs: [review.review_id],
    counter_evidence: [],
    review_citations: [
      { review_id: review.review_id, sku_verified: true, variant_sku: review.variant_sku, excerpt: review.text },
    ],
  };
  return {
    evidence: ['synthetic-evidence'],
    'review-judge': taskLine(
      'review-judge',
      {
        ...identity,
        item_id: judge.item_id,
        target_variant_sku: review.variant_sku,
        candidate_spec: form.label,
        evidence_refs: [review.review_id],
        reviews: [review],
      },
      judge,
    ),
    'rights-prescreen': taskLine(
      'rights-prescreen',
      { ...identity, label: form.label, buyer_task: form.buyer_task },
      rights,
    ),
    'return-cause-diagnosis': rebased('return-cause-diagnosis', 'return_cause_saddened_to_return'),
    'factory-inquiry-1688': rebased('factory-inquiry-1688', 'factory_inquiry_negated_freight_excluded'),
  };
}

async function reviewed(form, dir, subject, disposition) {
  const id = 'audit-' + form.form_id;
  const packet = {
    schema_version: 'evidence-review-draft-v1',
    review_id: id,
    candidate: {
      subject_id: form.form_id,
      intended_use: form.buyer_task,
      saleable_spec: { pieces: 1 },
      unknown_fields: [],
    },
    subjects: [{ subject_id: subject, spec: { pieces: 1 } }],
    criteria: {
      criteria_version: 'synthetic',
      rules: [{ criterion_id: 'pieces', description: 'Match kit', required: true }],
    },
    questions: [
      { question_id: 'match', question: 'Are kits alike?', subject_ids: [subject], criterion_ids: ['pieces'] },
    ],
    evidence: [
      {
        evidence_id: 'photo',
        subject_ids: [subject],
        summary: 'Photographed set',
        kind: 'fact',
        source_ref: 'fixture',
        observed_at: day,
        window: day,
        grain: 'sku',
        units: 'piece',
        limitations: null,
      },
    ],
  };
  const hash = freezeEvidenceReviewPacket(packet).packet_sha256;
  const envelope = await runCodexEvidenceReview(packet, {
    enabled: true,
    testMode: true,
    model: 'gpt-6.2-astra',
    reasoningEffort: 'max',
    candidateId: form.form_id,
    formSpecSha256: form.spec_sha256,
    receiptDir: dir,
    mockExecutor: async ({ outputFilePath }) => {
      writeFileSync(
        outputFilePath,
        JSON.stringify({
          schema_version: packet.schema_version,
          review_id: id,
          packet_sha256: hash,
          subjects: [
            {
              subject_id: subject,
              disposition,
              criterion_ids: ['pieces'],
              evidence_ids: ['photo'],
              reason: 'Checked photo',
            },
          ],
          answers: [
            {
              question_id: 'match',
              status: 'answered',
              basis: 'fact',
              evidence_ids: ['photo'],
              explanation: 'Compared both kits',
            },
          ],
          gaps: [],
          contradictions: [],
          conclusion: 'Recorded the comparison.',
        }),
      );
      return { exitCode: 0 };
    },
  });
  return { packet, envelope };
}

test('an empty waiting reservoir asks for a discovery wave and records exactly where to resume', async () => {
  await withTempDirAsync('selection-loop-', async dir => {
    const store = openSelectionStore(join(dir, 'empty.sqlite'));
    try {
      const run = await runSelectionAgentLoop({
        store,
        batchId: 'shortage',
        profile: loadR59Profile(),
        reportDir: join(dir, 'report'),
        manifest: {},
      });
      assert.equal(run.status, 'paused');
      assert.equal(run.checkpoint.step_id, 'DiscoveryWavePlanner');
      assert.equal(store.reservoir.getActivePause(), null);
      assert.equal(store.db.prepare('SELECT status FROM discovery_waves').get().status, 'paused_error');
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM candidate_presentations').get().n, 0);
    } finally {
      store.close();
    }
  });
});

test('an Astra dispute parks the first form and another verified specification fills the delivery slot', async () => {
  await withTempDirAsync('selection-replacement-', async dir => {
    const store = openSelectionStore(join(dir, 'blank.sqlite'));
    try {
      const investigations = {};
      for (const [index, id] of ['first', 'second'].entries()) {
        investigations[id] = investigation(store, dir, id);
        store.reservoir.upsertReservoirItem({
          wave_id: 'old',
          lead_id: id,
          form_id: id,
          synonym_cluster_key: id,
          source_channel: 'keyword_library',
          primary_direction: 1,
          physical_spec: physical,
          canonical_label: id,
          potential_rank: index + 1,
        });
      }
      const reviews = [];
      const options = {
        store,
        profile: loadR59Profile(),
        reportDir: join(dir, 'report'),
        batchId: 'replacements',
        asOfDate: day,
        limit: 1,
        specBaseDir: dir,
        receiptStoreDir: dir,
        manifest: { investigations },
        testHooks: { allowTestDoubleReceipt: true },
        providers: {
          step5: ({ form }) => deepReceipts(form),
          review: async ({ form, candidate }) => {
            reviews.push(form.form_id);
            return reviewed(
              form,
              dir,
              candidate.screening.reference_price_usd.target_variant_asin,
              form.form_id === 'first' ? 'pending' : 'included',
            );
          },
        },
      };
      const result = await runSelectionAgentLoop(options);
      assert.equal(result.status, 'complete', JSON.stringify(result));
      assert.deepEqual(reviews, ['first', 'second']);
      assert.equal(result.selection_ledger.inspected, 2);
      assert.equal(result.selection_ledger.stock_delivered, 1);
      assert.equal(result.selection_ledger.dispositions.pending_evidence, 1);
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'report', 'result.json'))).qualifying_order, ['second']);
      assert.deepEqual(
        store.db
          .prepare('SELECT form_id FROM candidate_presentations')
          .all()
          .map(r => r.form_id),
        ['second'],
      );
      const replay = await runSelectionAgentLoop(options);
      assert.equal(replay.replayed, true);
      assert.deepEqual(reviews, ['first', 'second']);
    } finally {
      store.close();
    }
  });
});

test('a genuine ranking wave runs planner, channel, Luna and curator before consuming its new lead', async () => {
  await withTempDirAsync('selection-intake-', async dir => {
    const store = openSelectionStore(join(dir, 'blank.sqlite'));
    try {
      const title = 'Synthetic desk organizer';
      const lead = { lead_id: 'fresh', phrase_or_title: title, physical_spec: physical };
      const source = {
        source_id: 'rank',
        channel_id: 'keyword_library',
        provider: 'sellersprite',
        kind: 'ranking_entry',
        value: title,
        receipt_ref: 'wave-receipt',
      };
      const path = join(dir, 'ranking.json');
      const bytes = JSON.stringify({ items: [lead] });
      writeFileSync(path, bytes);
      const wave = {
        wave_id: 'verified-wave',
        sources_exhausted: true,
        sources: [source],
        discovery_source_receipts: [
          {
            attempt_id: 'wave-receipt',
            raw_artifact_path: path,
            payload_sha256: sha256Hex(bytes),
            account_scope: 'synthetic',
            provider: 'sellersprite',
            tool_name: 'ranking',
            observation_cutoff_date: day,
            pagination_complete: true,
          },
        ],
      };
      const touched = [];
      const result = await runSelectionAgentLoop({
        store,
        profile: loadR59Profile(),
        reportDir: join(dir, 'report'),
        batchId: 'intake',
        asOfDate: day,
        limit: 4,
        specBaseDir: dir,
        providers: {
          wave: () => wave,
          plan: input => {
            touched.push('planner');
            return taskLine('discovery-wave-planner', input, {
              contract: 'DiscoveryWavePlanner',
              plans: [
                {
                  source_id: 'rank',
                  channel_id: 'keyword_library',
                  query: title,
                },
              ],
            });
          },
          collect: () => {
            touched.push('channel');
            return { source_id: 'rank', attempt_id: 'wave-receipt' };
          },
          gate0: candidates => {
            touched.push('Luna');
            const responses = [
              {
                decisions: [
                  { id: 'gate0_prohibited_fresh', type: 'predicate', probability: 0 },
                  { id: 'visual_peer_fresh', type: 'choice', value: 'exact_peer' },
                ],
              },
            ];
            const input = { wave_id: wave.wave_id, listings: candidates };
            const requests = buildStage1DecisionsRequests({ candidates });
            return {
              input,
              receipt: {
                status: 'ready',
                content_status: 'usable',
                triage: parseStage1DecisionsResponses(candidates, responses, { requests }),
                receipts: requests.map(request => ({
                  status: 'completed',
                  content_status: 'usable',
                  logical_request_id: workflowLogicalRequestId('luna-triage', input, request),
                })),
              },
            };
          },
          curate: input => {
            touched.push('curator');
            return taskLine('reservoir-curator', input, {
              contract: 'ReservoirCurator',
              items: [
                {
                  lead_id: 'fresh',
                  synonym_cluster_key: 'synthetic kit',
                  canonical_label: title,
                  promotion_track: 'track_c_steady_sample',
                  potential_rank: 1,
                  potential_rationale_zh: '小众用途长期稳定',
                },
              ],
            });
          },
          investigate: () => {
            touched.push('investigate');
            return { pause: { status: 'CAPTCHA_PAUSED', surface_id: '1688', reason: '请恢复登录' } };
          },
        },
      });
      assert.deepEqual(touched, ['planner', 'channel', 'Luna', 'curator', 'investigate'], JSON.stringify(result));
      assert.equal(result.checkpoint.code, 'CAPTCHA_PAUSED');
      assert.equal(store.reservoir.getActivePause().surface_id, '1688');
      assert.equal(store.db.prepare('SELECT status FROM reservoir_items').get().status, 'paused_external');
      const see = store.db.prepare('SELECT status, channel_outcomes_json FROM discovery_waves').get();
      assert.equal(see.status, 'exhausted');
      assert.equal(JSON.parse(see.channel_outcomes_json).directions['1'], 'has_leads');
      const held = investigation(store, dir, 'fresh-form');
      delete held.selection_evidence.main_purchase_entry;
      const resume = await runSelectionAgentLoop({
        store,
        profile: loadR59Profile(),
        reportDir: join(dir, 'report'),
        batchId: 'intake',
        asOfDate: day,
        limit: 4,
        specBaseDir: dir,
        manifest: { investigations: { 'synthetic kit': held } },
        resumeSurface: {
          surface_id: '1688',
          receipt_ref: 'new-login',
          login_verified: true,
          destination_city: '广东深圳',
          quantity: 100,
          sku_id: 'unit',
        },
      });
      assert.equal(resume.status, 'sources_exhausted', JSON.stringify(resume));
      assert.equal(resume.selection_ledger.delivered, 0);
      assert.equal(resume.selection_ledger.inspected, 1);
      assert.equal(resume.selection_ledger.dispositions.pending_evidence, 1);
      assert.equal(store.reservoir.getActivePause(), null);
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM candidate_presentations').get().n, 0);
    } finally {
      store.close();
    }
  });
});

test('a low first quote requests a second factory and a missing finalist calibration resumes on the same claim', async () => {
  await withTempDirAsync('selection-factories-', async dir => {
    const store = openSelectionStore(join(dir, 'selection.sqlite'));
    try {
      const good = investigation(store, dir, 'two-factories');
      const initial = structuredClone(good);
      const raw = initial.quotes_1688[0];
      raw.quote_id = 'high-cost';
      raw.factory_id = 'expensive-factory';
      raw.unit_price_cny = 22 * 7.2;
      const sc = initial.candidate.economics.scenarios[0];
      sc.quote_id = raw.quote_id;
      sc.cost_ledger.lines.find(line => line.id === 'procurement').amount_usd = 22;
      const claim = storeLead(store, 'two-factories');
      let requests = 0;
      const cal = good.sp_api_calibration_inputs;
      const uncalibrated = structuredClone(good);
      delete uncalibrated.sp_api_calibration_inputs;
      const options = {
        store,
        profile: loadR59Profile(),
        reportDir: join(dir, 'report'),
        asOfDate: day,
        batchId: 'factory',
        limit: 1,
        specBaseDir: dir,
        receiptStoreDir: dir,
        testHooks: { allowTestDoubleReceipt: true },
        manifest: { investigations: { 'two-factories': initial } },
        providers: {
          nextFactory: () => {
            requests++;
            return uncalibrated;
          },
        },
      };
      const paused = await runSelectionAgentLoop(options);
      assert.equal(requests, 1, JSON.stringify(paused));
      assert.equal(paused.checkpoint.code, 'SP_API_UNAVAILABLE_PAUSED', JSON.stringify(paused));
      assert.equal(paused.checkpoint.reservoir_id, claim.reservoir_id);
      assert.equal(store.reservoir.getActivePause().surface_id, 'sp_api');
      const resume = await runSelectionAgentLoop({
        ...options,
        manifest: { investigations: { 'two-factories': good } },
        resumeSurface: { surface_id: 'sp_api', form_id: 'two-factories', sp_api_calibration_inputs: cal },
        providers: {
          step5: ({ form }) => deepReceipts(form),
          review: ({ form, candidate }) =>
            reviewed(form, dir, candidate.screening.reference_price_usd.target_variant_asin, 'included'),
        },
      });
      assert.equal(resume.status, 'complete', JSON.stringify(resume));
      assert.equal(resume.selection_ledger.inspected, 1);
      assert.equal(store.reservoir.getActivePause(), null);
    } finally {
      store.close();
    }
  });
});

test('a verified Astra envelope for the same specification cannot deliver an earlier evidence packet', async () => {
  await withTempDirAsync('selection-review-replay-', async dir => {
    const store = openSelectionStore(join(dir, 'selection.sqlite'));
    try {
      const entry = investigation(store, dir, 'repriced');
      storeLead(store, 'repriced');
      const form = store.getCandidateForm('repriced');
      const bundle = await reviewed(
        form,
        dir,
        entry.candidate.screening.reference_price_usd.target_variant_asin,
        'included',
      );
      entry.evidence_review_packet = structuredClone(bundle.packet);
      entry.evidence_review_packet.evidence[0].summary = 'Newly observed factory quote';
      const result = await runSelectionAgentLoop({
        store,
        profile: loadR59Profile(),
        reportDir: join(dir, 'report'),
        batchId: 'repricing',
        asOfDate: day,
        limit: 1,
        specBaseDir: dir,
        receiptStoreDir: dir,
        testHooks: { allowTestDoubleReceipt: true },
        manifest: { investigations: { repriced: entry }, reviews: { repriced: bundle } },
        providers: { step5: ({ form }) => deepReceipts(form) },
      });
      assert.equal(result.status, 'paused');
      assert.equal(result.checkpoint.step_id, 'Gate4');
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM candidate_presentations').get().n, 0);
    } finally {
      store.close();
    }
  });
});

test('a margin interval crossing 30% runs objective scoring and is reported without Step 5 or Gate 4', async () => {
  await withTempDirAsync('selection-crossing-', async dir => {
    const store = openSelectionStore(join(dir, 'selection.sqlite'));
    try {
      const id = 'crossing';
      const entry = investigation(store, dir, id);
      const costly = {
        ...entry.quotes_1688[0],
        quote_id: 'finishing-option',
        factory_id: 'finish-factory',
        spec_variant_key: 'choice-of-finish',
        unit_price_cny: 22 * 7.2,
      };
      const option = structuredClone(entry.candidate.economics.scenarios[0]);
      option.id = 'alternate-finish';
      option.cost_ledger.id = option.id;
      option.quote_id = costly.quote_id;
      option.cost_ledger.lines.find(line => line.id === 'procurement').amount_usd = 22;
      entry.quotes_1688.push(costly);
      entry.candidate.economics.scenarios.push(option);
      storeLead(store, id);
      const result = await runSelectionAgentLoop({
        store,
        profile: loadR59Profile(),
        reportDir: join(dir, 'report'),
        asOfDate: day,
        batchId: id,
        limit: 1,
        maxWaves: 0,
        specBaseDir: dir,
        manifest: { investigations: { [id]: entry } },
        providers: { step5: assert.fail, review: assert.fail },
      });
      assert.equal(result.status, 'max_waves', JSON.stringify(result));
      assert.equal(
        result.selection_ledger.dispositions.crossing_30pct_interval,
        1,
        JSON.stringify(result.selection_ledger),
      );
      assert.equal(result.selection_ledger.delivered, 0);
      const rendered = readFileSync(join(dir, 'report', 'index.html'), 'utf8');
      assert.match(rendered, /毛利跨 30% 待核 · 暂未跑差评\/专利付费深挖/);
      const scored = JSON.parse(readFileSync(join(dir, 'report', 'result.json')));
      assert.deepEqual(scored.qualifying_order, []);
      assert.equal(scored.candidates[0].effective_disposition, 'crossing_30pct_interval');
      assert.equal(store.getEvaluationsForForm(id).length, 1);
      assert.equal(store.getCalibrationTrackingForForm(id, 1).system_verdict, 'crossing_30pct_interval');
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM candidate_presentations').get().n, 0);
    } finally {
      store.close();
    }
  });
});

test('two low-margin complete factories enter packaging redesign when a 7.62 mm trim crosses the fee boundary', async () => {
  await withTempDirAsync('selection-packaging-', async dir => {
    const store = openSelectionStore(join(dir, 'selection.sqlite'));
    try {
      const id = 'packaging-rescue';
      const entry = investigation(store, dir, id);
      const pkg = { length_in: 16.5, width_in: 12, height_in: 8.3, unit_weight_lb: 4.2 };
      const price = entry.candidate.screening.reference_price_usd;
      price.value = 49.99;
      entry.candidate.economics.scenarios[0].cost_ledger.pkg = pkg;
      const form = store.getCandidateForm(id);
      Object.assign(
        entry,
        selectionEvidenceFixture({ dir, form, candidate: entry.candidate, asOfDate: day, returnRatio: 0.04 }),
      );
      const first = entry.quotes_1688[0];
      entry.quotes_1688 = [50, 52].map((unitPrice, index) => ({
        ...first,
        quote_id: 'kit-' + index,
        factory_id: 'independent-' + index,
        keep_parallel_spec: true,
        unit_price_cny: unitPrice,
        pkg,
      }));
      entry.selected_quote_id = 'kit-0';
      entry.scenario_builders = entry.quotes_1688.map(quote => ({
        id: quote.quote_id,
        quote_id: quote.quote_id,
        target_variant_asin: price.target_variant_asin,
        fee_category: 'Home and Kitchen',
      }));
      storeLead(store, id);
      const reportDir = join(dir, 'report');
      const run = await runSelectionAgentLoop({
        store,
        profile: loadR59Profile(),
        reportDir,
        specBaseDir: dir,
        asOfDate: day,
        batchId: id,
        limit: 1,
        maxWaves: 0,
        manifest: { investigations: { [id]: entry } },
        providers: { step5: assert.fail, review: assert.fail },
      });
      assert.equal(run.status, 'max_waves', JSON.stringify(run));
      assert.equal(store.getQuotesForForm(id).filter(quote => quote.quote_status === 'verified').length, 2);
      const result = JSON.parse(readFileSync(join(reportDir, 'result.json')));
      const card = result.candidates[0];
      const original =
        card.diagnostics?.economics?.margin_range ?? card.operating_periods?.[0].diagnostics.economics.margin_range;
      const marginReasons = card.diagnostics?.economics?.scenarios.map(row => row.margin?.reason);
      assert.ok(original, JSON.stringify(marginReasons));
      assert.ok(original[0] > 0 && original[1] < 0.3, JSON.stringify(original));
      assert.equal(run.selection_ledger.delivered, 0);
      assert.deepEqual(result.qualifying_order, []);
      assert.equal(
        run.selection_ledger.dispositions.packaging_redesign_shortlist,
        1,
        JSON.stringify(run.selection_ledger),
      );
      assert.equal(run.selection_ledger.dispositions.hard_excluded, 0);
      assert.deepEqual(run.selection_ledger.scratched, []);
      assert.equal(card.effective_disposition, 'packaging_redesign_shortlist');
      const rescue = result.packaging_redesign_shortlist.find(item => item.form_id === id);
      assert.equal(rescue.overshoot_mm, 7.62);
      assert.ok(rescue.original_margin < 0.3 && rescue.redesigned_margin >= 0.3);
      const evaluations = store.getEvaluationsForForm(id);
      assert.ok(evaluations.length > 0);
      assert.ok(evaluations.every(row => JSON.parse(row.qualification_json).mode === 'packaging_redesign_shortlist'));
      assert.equal(store.getCalibrationTrackingForForm(id, 1).system_verdict, 'packaging_redesign_shortlist');
      const html = readFileSync(join(reportDir, 'index.html'), 'utf8');
      assert.match(html, /本轮划掉与暂缓（0）/);
      assert.equal(
        store.db.prepare('SELECT status FROM reservoir_items WHERE form_id=?').get(id).status,
        'parked_pending_pool',
      );
    } finally {
      store.close();
    }
  });
});
