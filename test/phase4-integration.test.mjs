import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertNoRawPii, detectRawPii, sanitizeDiagnosticText } from '../src/contracts.mjs';
import {
  EVIDENCE_REVIEW_JSON_SCHEMA,
  OpenAiClient,
  SCHEMA_VERSION,
  buildStage1DecisionsRequests,
  stage1DecisionBuilders,
  workflowLogicalRequestId,
  prepareWorkflowTaskRequest,
  freezeEvidenceReviewPacket,
  openOpenAiBudgetLedger,
  parseBatchOutputJsonl,
  parseStage1DecisionsResponses,
  parseWorkflowTaskResult,
} from '../src/openai/index.mjs';
import { runPhase2Cli } from '../src/phase2-cli.mjs';
import { attachCandidateEvidenceReview, runOptionalStage12LunaTriage, runOptionalTerraWorkflowTask, runSelectionDecision } from '../src/pipeline.mjs';
import { renderReport } from '../src/report.mjs';
import { scoreBatch } from '../src/scoring.mjs';
import { sha256Hex } from '../src/store.mjs';
import { configureTestBudget, makeCapturingStreams, makeJsonResponse, syntheticOpenAiEnv } from './helpers/test-fixtures.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SYNTHETIC_BATCH_PATH = join(REPO_ROOT, 'fixtures', 'synthetic-batch.json');
const PROFILE_PATH = join(REPO_ROOT, 'docs', 'design', 'reference-profile.r59.draft.json');

const ONE_PIXEL_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function buildSyntheticPacket(overrides = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    review_id: 'rev-phase4-synth-01',
    candidate: {
      subject_id: 'synthetic-complete',
      intended_use: 'Desktop dual-shelf cable and stationery organizer',
      saleable_spec: {
        material: 'Powder-coated carbon steel',
        set_count: 2,
      },
      unknown_fields: ['salt_spray_hours'],
    },
    subjects: [
      {
        subject_id: 'peer-synth-01',
        spec: { material: 'Powder-coated steel', set_count: 2 },
      },
      {
        subject_id: 'peer-synth-02',
        spec: { material: 'Acrylic tray', set_count: 1 },
      },
      {
        subject_id: 'peer-synth-03',
        spec: { material: 'Steel rack (unknown set count)' },
      },
    ],
    criteria: {
      criteria_version: 'r58-peer-v1',
      rules: [
        {
          criterion_id: 'crit-task-material',
          description: 'Must match dual-shelf desktop organizer task and rigid metal frame.',
          required: true,
        },
      ],
    },
    questions: [
      {
        question_id: 'q-peer-set-parity',
        question: 'Does peer-synth-03 confirm a 2-piece saleable set?',
        subject_ids: ['peer-synth-03'],
        criterion_ids: ['crit-task-material'],
      },
    ],
    evidence: [
      {
        evidence_id: 'ev-peer-01',
        subject_ids: ['peer-synth-01'],
        summary: 'Catalog specification confirms 2-piece powder-coated steel desktop organizer.',
        kind: 'fact',
        source_ref: 'local-catalog-snap-01',
        observed_at: '2026-11-20',
        window: '2026-10-22..2026-11-20',
        grain: 'child_sku',
        units: 'sets',
        limitations: null,
      },
      {
        evidence_id: 'ev-peer-02',
        subject_ids: ['peer-synth-02'],
        summary: 'Listing shows single molded acrylic pen tray without shelf tier.',
        kind: 'fact',
        source_ref: 'local-catalog-snap-02',
        observed_at: '2026-11-20',
        window: '2026-10-22..2026-11-20',
        grain: 'child_sku',
        units: 'piece',
        limitations: null,
      },
      {
        evidence_id: 'ev-peer-03-a',
        subject_ids: ['peer-synth-03'],
        summary: 'Bullet text mentions 2-pack while specification table lists package quantity = 1.',
        kind: 'fact',
        source_ref: 'local-catalog-snap-03',
        observed_at: '2026-11-20',
        window: null,
        grain: 'child_sku',
        units: 'sets',
        limitations: 'Static listing text snapshot without carton unpack photo.',
      },
    ],
    ...overrides,
  };
}

function buildValidReviewForPacket(frozenPacket) {
  return {
    schema_version: SCHEMA_VERSION,
    review_id: frozenPacket.review_id,
    packet_sha256: frozenPacket.packet_sha256,
    subjects: [
      {
        subject_id: 'peer-synth-01',
        disposition: 'included',
        finding_kind: 'none',
        criterion_ids: ['crit-task-material'],
        evidence_ids: ['ev-peer-01'],
        reason: 'Matches 2-piece powder-coated steel organizer task.',
      },
      {
        subject_id: 'peer-synth-02',
        disposition: 'excluded',
        finding_kind: 'different_structure_or_function',
        criterion_ids: ['crit-task-material'],
        evidence_ids: ['ev-peer-02'],
        reason: 'Single-piece acrylic tray lacks dual-shelf metal structure.',
      },
      {
        subject_id: 'peer-synth-03',
        disposition: 'pending',
        finding_kind: 'sample_confirmation',
        criterion_ids: ['crit-task-material'],
        evidence_ids: ['ev-peer-03-a'],
        reason: 'Bullet text and specification table conflict on set count.',
      },
    ],
    answers: [
      {
        question_id: 'q-peer-set-parity',
        status: 'pending',
        basis: 'fact',
        evidence_ids: ['ev-peer-03-a'],
        explanation: 'Set count remains unresolved due to internal listing contradiction.',
      },
    ],
    contradictions: [
      {
        subject_ids: ['peer-synth-03'],
        criterion_ids: ['crit-task-material'],
        question_ids: ['q-peer-set-parity'],
        evidence_ids: ['ev-peer-03-a'],
        disagreement: 'Bullet claims 2-pack whereas technical table states package quantity 1.',
      },
    ],
    gaps: [
      {
        subject_ids: ['peer-synth-03'],
        criterion_ids: ['crit-task-material'],
        question_ids: ['q-peer-set-parity'],
        evidence_ids: [],
        missing_information: 'Verified buyer unpack photo or carton BOM for peer-synth-03.',
        why_it_matters: 'Miscounting 1-pack vs 2-pack distorts unit price and Q31 peer comparability.',
        resolution_evidence: 'Inspect verified-purchase review gallery or supplier pack specification.',
      },
    ],
    conclusion: 'Include peer-synth-01, exclude peer-synth-02, and hold peer-synth-03 pending pack-count verification.',
  };
}

describe('Phase 4 Integration: src/openai barrel, client<->task seams, CLI subcommands, pipeline hooks & r58 HTML', () => {
  it('re-exports unified barrel cleanly and bridges OpenAiClient envelopes with workflow-tasks parsers', async () => {
    assert.equal(SCHEMA_VERSION, 'evidence-review-draft-v1');
    assert.equal(EVIDENCE_REVIEW_JSON_SCHEMA.additionalProperties, false);

    const ledger = openOpenAiBudgetLedger(':memory:');
    configureTestBudget(ledger, { monthUtc: '2026-11', carryoverCents: 620 });

    const testKey = ['test', 'token', 'alpha99'].join('_');
    const candidates = [
      { candidate_id: 'SYNTH-PEER-1', title: 'Powder Coated Steel Desk Shelf 2-Pack', price_usd: 39.99 },
      { candidate_id: 'SYNTH-BABY-2', title: 'Infant Crib Toy Organizer', price_usd: 32.00, is_childrens_product: true },
    ];
    const decReqs = buildStage1DecisionsRequests({ candidates, targetSpec: 'Steel desk shelf',
      contactSheetDataUrl: 'data:image/png;base64,' + ONE_PIXEL_PNG_B64 });
    assert.equal(decReqs.length, 1);

    // P1-12: Provider returns `id` (without `name`) AND swaps candidate answer order — client + parser bridge must match by verified ID, never array index!
    const [q0Child, q0Holiday, q0Vis, q1Child, q1Holiday, q1Vis] = decReqs[0].questions;
    const client = new OpenAiClient({
      ledger,
      ...syntheticOpenAiEnv('TEST_OPENAI_KEY', testKey),
      fetchImpl: async (url) => {
        if (String(url).endsWith('/v1/decisions')) {
          return makeJsonResponse(200, {
            id: 'dec_resp_01',
            model: 'gpt-6-luna',
            decisions: [
              { id: q1Child.id, type: 'refusal', refusal: 'Ambiguous safety scope' },
              { id: q1Holiday.id, type: 'refusal', refusal: 'Ambiguous safety scope' },
              { id: q1Vis.id, type: 'refusal', refusal: 'Ambiguous thumbnail' },
              { id: q0Child.id, type: 'predicate', value: false, probability: 0.02 },
              { id: q0Holiday.id, type: 'predicate', value: false, probability: 0.01 },
              { id: q0Vis.id, type: 'choice', value: 'exact_peer' },
            ],
            usage: { input_tokens: 400, output_tokens: 60 },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const decEnvelope = await client.createDecision(decReqs[0], { monthUtc: '2026-11', allowTestClockOverride: true });
    const parsedTriage = parseStage1DecisionsResponses(candidates, [decEnvelope]);
    assert.equal(parsedTriage.items[0].visual_cluster, 'exact_peer');
    assert.equal(parsedTriage.items[0].gate0_status, 'allowed');
    // Deterministic Gate-0 hard-excludes Infant/Crib even when model refused predicate!
    assert.equal(parsedTriage.items[1].gate0_status, 'prohibited');
    assert.equal(parsedTriage.items[1].visual_cluster, 'unclear_needs_zoom');

    // Verify client.createResponse incomplete envelope (`status: 'completed'`, `response_status: 'incomplete'`, `usable: false`)
    // is rejected by `parseWorkflowTaskResult` rather than accepted!
    const incompleteClient = new OpenAiClient({
      ledger,
      ...syntheticOpenAiEnv('TEST_OPENAI_KEY', testKey),
      fetchImpl: async () => makeJsonResponse(200, {
        id: 'resp_inc_01',
        object: 'response',
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        model: 'gpt-6.1-terra',
        output_text: JSON.stringify({
          schema_version: 1,
          contract: 'SocialBridgeExtractor',
          status: 'no_buyable_product',
          platform: 'reddit',
          source_url: 'https://example.com/post/1',
          source_ref: null,
          observed_at: '2026-11-20',
          event_dedup_key: 'dedup-1',
          verbatim_excerpt: 'incomplete test',
          buyer_task: null,
          candidate_phrases: [],
          notes: null,
        }),
        usage: { input_tokens: 500, output_tokens: 4096, output_tokens_details: { reasoning_tokens: 4000 } },
      }),
    });

    const sbReq = prepareWorkflowTaskRequest('social-bridge', {
      platform: 'reddit',
      source_url: 'https://example.com/post/1',
      observed_at: '2026-11-20',
      event_dedup_key: 'dedup-1',
      post_text: 'Looking for a steel desktop organizer.',
    }).request;
    const incEnv = await incompleteClient.createResponse(sbReq, { monthUtc: '2026-11', allowTestClockOverride: true });
    assert.equal(incEnv.status, 'completed');
    assert.equal(incEnv.usable, false);
    assert.equal(incEnv.content_status, 'incomplete');
    assert.throws(() => parseWorkflowTaskResult('social-bridge', incEnv), /incomplete|not usable/i);

    // Also verify Batch output JSONL incomplete item is rejected by parseWorkflowTaskResult
    const batchOut = parseBatchOutputJsonl(JSON.stringify({
      id: 'batch_req_1',
      custom_id: 'sb-1',
      response: {
        status_code: 200,
        body: {
          id: 'resp_batch_inc',
          object: 'response',
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          model: 'gpt-6.1-terra',
          output_text: '{}',
          usage: { input_tokens: 200, output_tokens: 4096 },
        },
      },
    }));
    assert.equal(batchOut.results[0].usable, false);
    assert.throws(() => parseWorkflowTaskResult('social-bridge', batchOut.results[0]), /incomplete|not usable/i);

    ledger.close();
  });

  it('reads persisted carryover and atomically reconciles budget policy and pending requests', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'p4-cli-budget-'));
    try {
      const targetDbPath = join(tempDir, 'selection.sqlite');
      const seed = openOpenAiBudgetLedger(targetDbPath, { testMode: true });
      configureTestBudget(seed, { monthUtc: '2026-11', carryoverCents: 620, enabled: false,
        autoRechargeOffConfirmed: false, hardMonthlyLimitConfirmed: false });
      seed.close();
      const targetShaBefore = sha256Hex(readFileSync(targetDbPath));

      const s1 = makeCapturingStreams();
      const code1 = await runPhase2Cli([
        'openai-status',
        '--db', targetDbPath,
        '--month', '2026-11',
      ], s1);
      assert.equal(code1, 0, s1.getErr());
      assert.equal(sha256Hex(readFileSync(targetDbPath)), targetShaBefore);
      for (const suffix of ['-wal', '-shm', '-journal']) assert.equal(existsSync(targetDbPath + suffix), false);

      const statusPayload = JSON.parse(s1.getOut());
      assert.equal(statusPayload.status.read_only, true);
      assert.equal(statusPayload.status.policy.enabled, false);
      assert.equal(statusPayload.status.monthly.legacy_carryover_cents, 620);
      assert.equal(detectRawPii(s1.getOut()), null);

      // 2) Enabling directly on a fresh blank DB succeeds once billing controls are confirmed (no legacy deadlock!)
      const blankEnableDbPath = join(tempDir, 'blank-enable.sqlite');
      const sDirectEnable = makeCapturingStreams();
      const codeDirectEnable = await runPhase2Cli([
        'openai-reconcile',
        '--db', blankEnableDbPath,
        '--enable',
        '--confirm-auto-recharge-off',
        '--confirm-hard-limit',
      ], sDirectEnable);
      assert.equal(codeDirectEnable, 0, sDirectEnable.getErr());
      assert.equal(JSON.parse(sDirectEnable.getOut()).status.policy.enabled, true);

      // P0-06: `--enable` without platform billing control confirmations or with limit > 20000 must fail!
      const sNoBillingConfirm = makeCapturingStreams();
      const codeNoBillingConfirm = await runPhase2Cli([
        'openai-reconcile',
        '--db', targetDbPath,
        '--enable',
        '--month', '2026-11',
      ], sNoBillingConfirm);
      assert.equal(codeNoBillingConfirm, 2);

      const sOverLimit = makeCapturingStreams();
      const codeOverLimit = await runPhase2Cli([
        'openai-reconcile',
        '--db', targetDbPath,
        '--monthly-limit-cents', '20001',
        '--month', '2026-11',
      ], sOverLimit);
      assert.equal(codeOverLimit, 2);

      // 3) Enable and set the monthly limit, then settle a pending_recovery fence
      const s2 = makeCapturingStreams();
      const code2 = await runPhase2Cli([
        'openai-reconcile',
        '--db', targetDbPath,
        '--enable',
        '--confirm-auto-recharge-off',
        '--confirm-hard-limit',
        '--monthly-limit-cents', '20000',
        '--month', '2026-11',
        '--note', 'Confirmed platform billing controls',
      ], s2);
      assert.equal(code2, 0, s2.getErr());
      const recPayload = JSON.parse(s2.getOut());
      assert.equal(recPayload.status.policy.enabled, true);
      assert.equal(recPayload.status.policy.legacy_reconciled, true);
      assert.equal(recPayload.status.monthly.legacy_carryover_cents, 620);
      assert.equal(recPayload.status.monthly.remaining_cents, 19380);

      // Insert an ambiguous pending_recovery attempt and verify reconciliation guardrails via CLI
      const ledger = openOpenAiBudgetLedger(targetDbPath, {
        testMode: true,

      });
      const attempt = ledger.reserveBillableRequest({
        logicalRequestId: 'cli-test-fence-01',
        monthUtc: '2026-11',
        allowTestClockOverride: true,
        endpoint: '/v1/responses',
        model: 'gpt-6.1-terra',
        payloadSha256: 'b'.repeat(64),
        reservedCents: 25,
      });
      ledger.markPendingRecovery(attempt.attempt_id, { reason: 'Simulated network timeout' });
      ledger.configurePolicy({ accountScope: 'openai-default', enabled: false });
      ledger.close();

      // P1-05: Valid `--enable` combined with invalid `--month` must fail BEFORE committing policy mutation!
      const sInvalidMonth = makeCapturingStreams();
      const codeInvalidMonth = await runPhase2Cli([
        'openai-reconcile',
        '--db', targetDbPath,
        '--enable',
        '--confirm-auto-recharge-off',
        '--confirm-hard-limit',
        '--month', '2026-13',
      ], sInvalidMonth);
      assert.equal(codeInvalidMonth, 2);
      const sAfterBadMonth = makeCapturingStreams();
      await runPhase2Cli(['openai-status', '--db', targetDbPath, '--month', '2026-11'], sAfterBadMonth);
      assert.equal(JSON.parse(sAfterBadMonth.getOut()).status.policy.enabled, false);

      // P1-05: Combined `--enable` + invalid `--attempt` settlement must roll back atomically (leaving enabled=false)!
      const sFailAtomic = makeCapturingStreams();
      const codeFailAtomic = await runPhase2Cli([
        'openai-reconcile',
        '--db', targetDbPath,
        '--month', '2026-11',
        '--enable',
        '--confirm-auto-recharge-off',
        '--confirm-hard-limit',
        '--attempt', attempt.attempt_id,
        '--status', 'failed_known',
        '--note', 'Attempted unlock without evidence',
      ], sFailAtomic);
      assert.equal(codeFailAtomic, 2);
      assert.match(sFailAtomic.getErr(), /confirmedZeroCharge|evidence/i);

      const sCheckStillDisabled = makeCapturingStreams();
      await runPhase2Cli(['openai-status', '--db', targetDbPath, '--month', '2026-11'], sCheckStillDisabled);
      assert.equal(JSON.parse(sCheckStillDisabled.getOut()).status.policy.enabled, false);

      // P1-05: Reconciling an attempt under the wrong `--account-scope` must fail!
      const sWrongScope = makeCapturingStreams();
      const codeWrongScope = await runPhase2Cli([
        'openai-reconcile',
        '--db', targetDbPath,
        '--account-scope', 'other-scope',
        '--attempt', attempt.attempt_id,
        '--status', 'failed_known',
        '--confirmed-zero-charge',
        '--note', 'Wrong scope attempt',
      ], sWrongScope);
      assert.equal(codeWrongScope, 2);

      // With --confirmed-zero-charge + --enable, combined atomic transaction succeeds cleanly!
      const sSettleOk = makeCapturingStreams();
      const codeSettleOk = await runPhase2Cli([
        'openai-reconcile',
        '--db', targetDbPath,
        '--month', '2026-11',
        '--enable',
        '--confirm-auto-recharge-off',
        '--confirm-hard-limit',
        '--attempt', attempt.attempt_id,
        '--status', 'failed_known',
        '--confirmed-zero-charge',
        '--note', 'Verified zero upstream dispatch in firewall log',
      ], sSettleOk);
      assert.equal(codeSettleOk, 0, sSettleOk.getErr());
      const settledJson = JSON.parse(sSettleOk.getOut());
      assert.equal(settledJson.status.policy.enabled, true);
      assert.equal(settledJson.status.monthly.fenced, false);
      // P1-20: Narrow projected CLI output omits source fingerprints, unrelated row arrays, and raw receipts across the ENTIRE response!
      assert.equal(Object.hasOwn(settledJson.reconciled_attempt, 'raw_receipt'), false);
      assert.equal(Object.hasOwn(settledJson.reconciled_attempt, 'raw_body_text'), false);
      assert.equal(Object.hasOwn(settledJson.status.policy, 'legacy_budget_sha256'), false);
      assert.equal(Object.hasOwn(settledJson.status.monthly, 'blocking_attempt_ids'), false);
      assert.equal(Object.hasOwn(settledJson.status, 'active_fences'), false);
      assert.equal(typeof settledJson.private_receipt_ref, 'string');
      assert.equal(settledJson.reconciled_attempt.attempt_id, attempt.attempt_id);
      assert.equal(settledJson.status.monthly.effective_committed_cents, 620);

    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('builds offline Terra xhigh Batch JSONL via openai-batch-build and enforces collision & cap rules', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'p4-cli-batch-'));
    try {
      const itemsPath = join(tempDir, 'rights-items.json');
      const outJsonlPath = join(tempDir, 'rights-batch.jsonl');
      writeFileSync(itemsPath, JSON.stringify([
        {
          custom_id: 'rights-card-01',
          form_id: 'form-synth-organizer',
          label: 'Powder-Coated Steel Desktop Organizer',
          buyer_task: 'Organize desktop cables and notebooks on two rigid tiers',
          materials: 'Carbon steel with silicone feet',
          search_terms: ['desktop shelf organizer', 'dual tier desk rack'],
        },
      ], null, 2), 'utf8');

      // Collision check: --output === --input must fail without corrupting input
      const sColl = makeCapturingStreams();
      const collCode = await runPhase2Cli([
        'openai-batch-build',
        '--task', 'rights-prescreen',
        '--input', itemsPath,
        '--output', itemsPath,
      ], sColl);
      assert.equal(collCode, 2);

      const sOk = makeCapturingStreams();
      const okCode = await runPhase2Cli([
        'openai-batch-build',
        '--task', 'rights-prescreen',
        '--input', itemsPath,
        '--output', outJsonlPath,
      ], sOk);
      assert.equal(okCode, 0, sOk.getErr());
      const summary = JSON.parse(sOk.getOut());
      assert.equal(summary.model, 'gpt-6.1-terra');
      assert.equal(summary.reasoning_effort, 'xhigh');
      assert.equal(summary.service_tier, 'batch');
      assert.equal(summary.line_count, 1);
      assert.ok(summary.estimated_reservation_cents >= 4); // includes 3x $0.01 web_search cap + batch tokens
      assert.equal(detectRawPii(sOk.getOut()), null);

      const lines = readFileSync(outJsonlPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      assert.equal(lines.length, 1);
      assert.equal(lines[0].custom_id, 'rights-card-01');
      assert.equal(lines[0].url, '/v1/responses');
      assert.equal(lines[0].body.model, 'gpt-6.1-terra');
      assert.deepEqual(lines[0].body.reasoning, { effort: 'xhigh' });
      assert.ok(!Object.hasOwn(lines[0].body, 'max_tool_calls'));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('executes redteam-review CLI in both --dry-run and mock codex exec modes, then renders r58 HTML cleanly', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'p4-cli-redteam-'));
    try {
      const packetPath = join(tempDir, 'packet.json');
      const dryOutPath = join(tempDir, 'review-dry.json');
      const liveOutPath = join(tempDir, 'review-live.json');
      const imgPath = join(tempDir, 'sample.png');

      const packet = buildSyntheticPacket();
      writeFileSync(packetPath, JSON.stringify(packet, null, 2), 'utf8');
      writeFileSync(imgPath, Buffer.from(ONE_PIXEL_PNG_B64, 'base64'));

      // 1) --dry-run mode validates & freezes packet without spawning codex
      const sDry = makeCapturingStreams();
      const dryCode = await runPhase2Cli([
        'redteam-review',
        '--packet', packetPath,
        '--output', dryOutPath,
        '--effort', 'max',
        '--image', imgPath,
        '--dry-run',
      ], sDry);
      assert.equal(dryCode, 0, sDry.getErr());
      const drySummary = JSON.parse(sDry.getOut());
      assert.equal(drySummary.dry_run, true);
      assert.equal(drySummary.status, 'unavailable');
      assert.equal(drySummary.execution_status, 'not_submitted');
      assert.equal(drySummary.reviewer_label, 'GPT-6.3 Astra · max');
      assert.equal(detectRawPii(sDry.getOut()), null);

      const dryFile = JSON.parse(readFileSync(dryOutPath, 'utf8'));
      assert.equal(
        dryFile.cli_args_preview.includes('service_tier="default"'),
        true,
        'redteam-review without --service-tier must pass -c service_tier="default" (normal/default speed, overriding host ~/.codex/config.toml)',
      );

      const optInOutPath = join(tempDir, 'review-dry-ultrafast.json');
      const sOptIn = makeCapturingStreams();
      const optInCode = await runPhase2Cli([
        'redteam-review',
        '--packet', packetPath,
        '--output', optInOutPath,
        '--effort', 'max',
        '--service-tier', 'ultrafast',
        '--dry-run',
      ], sOptIn);
      assert.equal(optInCode, 0, sOptIn.getErr());
      const optInFile = JSON.parse(readFileSync(optInOutPath, 'utf8'));
      assert.equal(optInFile.cli_args_preview.includes('service_tier="ultrafast"'), true);

      // 1b) P0-25 & P2-11: `--offline` and colliding `--output` must NEVER spawn codex!
      const sentinelPath = join(tempDir, 'must-not-spawn.txt');
      const sentinelCodexScript = join(tempDir, 'sentinel-codex.mjs');
      writeFileSync(sentinelCodexScript, [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(sentinelPath)}, 'spawned', 'utf8');`,
        'process.exit(1);',
      ].join('\n'), 'utf8');

      const offlineOutPath = join(tempDir, 'review-offline.json');
      const sOffline = makeCapturingStreams();
      const offlineCode = await runPhase2Cli([
        'redteam-review',
        '--packet', packetPath,
        '--output', offlineOutPath,
        '--offline',
        '--codex-bin', sentinelCodexScript,
      ], sOffline);
      assert.equal(offlineCode, 0, sOffline.getErr());
      assert.equal(existsSync(sentinelPath), false, '--offline must perform zero codex spawns');

      // P0-26: Public CLI MUST REJECT `--test-mode` flag (test doubles are in-process programmatic hooks only, never OS spawns!)
      const sCliTestModeRejected = makeCapturingStreams();
      const cliTestModeCode = await runPhase2Cli([
        'redteam-review',
        '--packet', packetPath,
        '--output', join(tempDir, 'rejected-test-mode.json'),
        '--test-mode',
      ], sCliTestModeRejected);
      assert.equal(cliTestModeCode, 2);
      assert.equal(existsSync(sentinelPath), false);

      // P2-11: Directory `--output`, `--packet` collision, and `--codex-bin` collision must all fail BEFORE spawning codex!
      const existingDirOut = join(tempDir, 'existing-out-dir');
      mkdirSync(existingDirOut, { recursive: true });
      const sDirOut = makeCapturingStreams();
      const dirOutCode = await runPhase2Cli([
        'redteam-review',
        '--packet', packetPath,
        '--output', existingDirOut,
        '--codex-bin', sentinelCodexScript,
      ], sDirOut);
      assert.equal(dirOutCode, 2);
      assert.equal(existsSync(sentinelPath), false, 'directory --output must fail preflight before spawning codex');

      const sCollideBin = makeCapturingStreams();
      const collideBinCode = await runPhase2Cli([
        'redteam-review',
        '--packet', packetPath,
        '--output', sentinelCodexScript,
        '--codex-bin', sentinelCodexScript,
      ], sCollideBin);
      assert.equal(collideBinCode, 2);
      assert.equal(existsSync(sentinelPath), false, '--output colliding with --codex-bin must fail before spawning codex');

      const packetBytesBefore = readFileSync(packetPath);
      const sCollide = makeCapturingStreams();
      const collideCode = await runPhase2Cli([
        'redteam-review',
        '--packet', packetPath,
        '--output', packetPath,
        '--codex-bin', sentinelCodexScript,
      ], sCollide);
      assert.equal(collideCode, 2);
      assert.equal(existsSync(sentinelPath), false, 'output collision must be caught BEFORE spawning codex');
      assert.deepEqual(readFileSync(packetPath), packetBytesBefore);

      // 2) In-process programmatic test double (`codexMockExecutor`) writes valid evidence-review-draft-v1 JSON + atomic receipt (zero OS spawns!)
      const testReceiptStore = join(tempDir, 'receipts');
      mkdirSync(testReceiptStore, { recursive: true });
      const frozen = freezeEvidenceReviewPacket(packet);
      const validReview = buildValidReviewForPacket(frozen);
      validReview.answers[0].evidence_ids.push('C:/Users/alice/.gemini/antigravity/brain/sandbox/outputs/step_1.json');
      validReview.contradictions[0].evidence_ids.push('C:\\Users\\alice\\AppData\\Local\\Temp\\step_2.json');

      const sLive = makeCapturingStreams();
      const liveCode = await runPhase2Cli([
        'redteam-review',
        '--packet', packetPath,
        '--output', liveOutPath,
        '--effort', 'max',
        '--image', imgPath,
      ], sLive, {
        codexReceiptDir: testReceiptStore,
        codexMockExecutor: async ({ outputFilePath }) => {
          writeFileSync(outputFilePath, `${JSON.stringify(validReview)}\n`, 'utf8');
          return { exitCode: 0 };
        },
      });
      assert.equal(liveCode, 0, sLive.getErr());
      const liveSummary = JSON.parse(sLive.getOut());
      assert.equal(liveSummary.ok, true);
      assert.equal(liveSummary.status, 'ready');
      assert.equal(liveSummary.execution_provenance, 'synthetic_test_double');
      assert.deepEqual(liveSummary.disposition_counts, { included: 1, excluded: 1, pending: 1 });

      // 3) Attach liveOutPath review envelope + concept image to synthetic r58 batch -> score & render HTML
      const reviewEnvelope = JSON.parse(readFileSync(liveOutPath, 'utf8'));
      const rawBatch = JSON.parse(readFileSync(SYNTHETIC_BATCH_PATH, 'utf8'));
      const profile = JSON.parse(readFileSync(PROFILE_PATH, 'utf8'));

      const baselineScored = scoreBatch(structuredClone(rawBatch), profile);
      const baselineSha = sha256Hex(Buffer.from(`${JSON.stringify(baselineScored, null, 2)}\n`, 'utf8'));

      // P1-07: Mutated OR explicitly empty `[]` attachment digest list marks an image-backed review stale!
      const staleByImg = attachCandidateEvidenceReview({ id: 'synthetic-complete' }, reviewEnvelope, frozen, {
        attachmentSha256s: ['f'.repeat(64)],
        receiptStoreDir: testReceiptStore,
        allowTestDoubleReceipt: true,
      });
      assert.equal(staleByImg.status, 'unavailable');
      assert.equal(staleByImg.execution_status, 'stale_packet_mismatch');

      const staleByEmptyList = attachCandidateEvidenceReview({ id: 'synthetic-complete' }, reviewEnvelope, frozen, {
        attachmentSha256s: [],
        receiptStoreDir: testReceiptStore,
        allowTestDoubleReceipt: true,
      });
      assert.equal(staleByEmptyList.status, 'unavailable');
      assert.equal(staleByEmptyList.execution_status, 'stale_packet_mismatch');

      const enrichedBatch = structuredClone(rawBatch);
      attachCandidateEvidenceReview(enrichedBatch.candidates[0], reviewEnvelope, frozen, {
        currentImagePaths: [imgPath],
        receiptStoreDir: testReceiptStore,
        allowTestDoubleReceipt: true,
      });
      assert.equal(enrichedBatch.candidates[0].evidence_review.validated_envelope, true);
      assert.doesNotThrow(() => assertNoRawPii(enrichedBatch.candidates[0].evidence_review, 'evaluation.evidence_review'));
      enrichedBatch.candidates[0].concept_images = [
        {
          data_uri: `data:image/png;base64,${ONE_PIXEL_PNG_B64}`,
          title: '加厚硅胶防滑底垫改款示意',
          caption: '针对桌面滑动痛点的轻改进概念图。',
        },
      ];

      const enrichedScored = scoreBatch(enrichedBatch, profile);
      const enrichedSha = sha256Hex(Buffer.from(`${JSON.stringify(enrichedScored, null, 2)}\n`, 'utf8'));
      // Product-P3 invariant: attaching advisory evidence_review & concept_images changes ZERO 21-item scores!
      assert.equal(enrichedSha, baselineSha);

      const html = renderReport(enrichedScored, enrichedBatch, {
        receiptStoreDir: testReceiptStore,
        allowTestDoubleReceipts: true,
      });
      assert.match(html, /独立红队复核 · Red-Team Audit/);
      assert.match(html, /已复核/);
      assert.match(html, /Synthetic Test Double · max/);
      assert.match(html, /ev-peer-03-a/);
      assert.match(html, /补证路径：Inspect verified-purchase review gallery or supplier pack specification\./);
      assert.match(html, /微创新改款概念 · Concept Plinth/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('optional research tasks return an offline receipt when disabled', async () => {
    // 1) Standalone pipeline stage helpers degrade to `unavailable` when disabled (default)
    const lunaOff = await runOptionalStage12LunaTriage({
      candidates: [{ candidate_id: 'SYNTH-01', title: 'Steel Desktop Shelf', price_usd: 39.99 }],
    });
    assert.equal(lunaOff.status, 'unavailable');
    assert.equal(lunaOff.execution_status, 'not_submitted');
    assert.equal(lunaOff.deterministic_gate0[0].gate0.passed, true);

    const visionOff = await runOptionalTerraWorkflowTask('1688-vision', {
      target_spec: { material: '304 stainless steel' },
      images: [`data:image/png;base64,${ONE_PIXEL_PNG_B64}`],
    });
    assert.equal(visionOff.status, 'unavailable');
    assert.equal(visionOff.request.model, 'gpt-6.1-terra');

    const rightsOff = await runOptionalTerraWorkflowTask('rights-prescreen', {
      form_id: 'form-synth-01',
      label: 'Steel Desktop Organizer',
      buyer_task: 'Desktop storage',
    });
    assert.equal(rightsOff.status, 'unavailable');
    assert.ok(!Object.hasOwn(rightsOff.request, 'max_tool_calls'));

    const judgeOff = await runOptionalTerraWorkflowTask('review-judge', {
      item_id: 'clear_pain_point',
      candidate_spec: { label: 'Steel Desktop Organizer' },
      reviews: [],
    });
    assert.equal(judgeOff.status, 'unavailable');

    // P2-01 & P2-02: Invalid Luna threshold fails BEFORE dispatch, and ACCOUNT_FENCED_PENDING_RECOVERY preserves completed chunks!
    let lunaBadThreshCalls = 0;
    const lunaBadThresh = await runOptionalStage12LunaTriage({
      candidates: [{ candidate_id: 'SYNTH-01', title: 'Steel Desktop Shelf', price_usd: 39.99 }],
      prohibitedThreshold: 1.2,
      enabled: true,
      decisionExecutor: async () => { lunaBadThreshCalls += 1; return {}; },
    });
    assert.equal(lunaBadThresh.status, 'unavailable');
    assert.equal(lunaBadThresh.execution_status, 'not_submitted');
    assert.equal(lunaBadThreshCalls, 0);

    const manyCands = Array.from({ length: 205 }, (_, idx) => ({
      candidate_id: `SYNTH-M-${idx + 1}`,
      title: `Steel Desktop Shelf ${idx + 1}`,
      price_usd: 39.99,
    }));
    const decisionsFor = req => req.questions.map(({ id, type }) => ({
      id, type, value: type === 'predicate' ? false : 'exact_peer',
    }));
    const lunaFencedChunk2 = await runOptionalStage12LunaTriage({
      candidates: manyCands,
      enabled: true,
      decisionExecutor: async (req, chunkIdx) => {
        if (chunkIdx === 0) {
          return {
            status: 'completed',
            usable: true,
            content_status: 'usable',
            attempt_id: 'att-chunk-01',
            logical_request_id: 'log-chunk-01',
            provider_response_id: 'dec-resp-chunk-01',
            decisions: decisionsFor(req),
          };
        }
        const fencedErr = new Error('Account fenced by older attempt');
        fencedErr.code = 'ACCOUNT_FENCED_PENDING_RECOVERY';
        fencedErr.not_dispatched = true;
        fencedErr.blocking_attempt_id = 'att-older-unresolved';
        throw fencedErr;
      },
    });
    assert.equal(lunaFencedChunk2.status, 'unavailable');
    assert.equal(lunaFencedChunk2.execution_status, 'partial_completed');
    assert.equal(lunaFencedChunk2.blocking_attempt_id, 'att-older-unresolved');
    assert.equal(lunaFencedChunk2.completed_chunks.length, 1);
    assert.equal(lunaFencedChunk2.completed_chunks[0].attempt_id, 'att-chunk-01');
    assert.equal(lunaFencedChunk2.completed_chunks[0].provider_response_id, 'dec-resp-chunk-01');

    // New and old metadata pages can have different boundaries. Answers may arrive in any order.
    for (const versions of [['current', 'current'], ['v1', 'v1'], ['current', 'v1'], ['v1', 'current']]) {
      const result = await runOptionalStage12LunaTriage({
        candidates: manyCands,
        enabled: true,
        decisionExecutor: (request, index, archived) => ({
          status: 'completed', content_status: 'usable', usable: true,
          decisions: decisionsFor(versions[index] === 'v1' ? archived : request).reverse(),
        }),
      });
      if (versions[0] === versions[1]) {
        assert.equal(result.status, 'ready');
        assert.deepEqual(result.triage.items.map(c => c.candidate_id), manyCands.map(c => c.candidate_id));
      } else {
        assert.equal(result.status, 'unavailable');
        assert.equal(result.triage, null);
      }
    }

    // P1-12: Invalid (`usable: false`) or all-refused (`content_status: 'refused'`) Decisions responses must NOT become `ready`!
    const lunaInvalidTrailing = await runOptionalStage12LunaTriage({
      candidates: [{ candidate_id: 'SYNTH-01', title: 'Steel Desktop Shelf', price_usd: 39.99 }],
      enabled: true,
      decisionExecutor: async (req) => ({
        status: 'completed',
        usable: false,
        content_status: 'invalid',
        attempt_id: 'att-invalid-dec',
        provider_response_id: 'dec-invalid-01',
        decisions: decisionsFor(req),
      }),
    });
    assert.equal(lunaInvalidTrailing.status, 'unavailable');
    assert.equal(lunaInvalidTrailing.content_status, 'invalid');

    const lunaAllRefused = await runOptionalStage12LunaTriage({
      candidates: [{ candidate_id: 'SYNTH-01', title: 'Steel Desktop Shelf', price_usd: 39.99 }],
      enabled: true,
      decisionExecutor: async (req) => ({
        status: 'completed',
        usable: false,
        content_status: 'refused',
        attempt_id: 'att-refused-dec',
        provider_response_id: 'dec-refused-01',
        decisions: req.questions.map(q => ({
          id: q.id,
          type: 'refusal',
          refusal: 'Insufficient information',
        })),
      }),
    });
    assert.equal(lunaAllRefused.status, 'unavailable');
    assert.equal(lunaAllRefused.content_status, 'refused');

  });

  it('checks metadata coverage before paying for any part of a resumed wave', async () => {
    const task = 'luna-triage';
    for (const size of [205, 134]) {
      const input = { candidates: Array.from({ length: size }, (_, i) => ({ candidate_id: 'shelf-' + i, title: 'Desk shelf' })) };
      const versions = stage1DecisionBuilders(input);
      const old = versions.combined(), split = versions.split(), current = versions.current();
      const key = request => workflowLogicalRequestId(task, input, request);
      const answer = req => ({ status: 'completed', content_status: 'usable', logical_request_id: key(req),
        answers: req.questions.map(({ id, type }) => ({ id, type, value: type === 'choice' ? 'exact_peer' : false })) });
      async function resume(saved, expected, sends) {
        const paid = [];
        const rows = new Map(saved.map(answer).map(row => [row.logical_request_id, { ...row, attempt_id: row.logical_request_id }]));
        const ledger = { getAttemptByLogicalId: id => rows.get(id) };
        const result = await runSelectionDecision(task, input, { client: { ledger,
          replayWorkflowReceipt: id => ({ ...rows.get(id), reused_from_ledger: true }),
          createDecision(req) { paid.push(key(req)); return answer(req); },
        } });
        assert.deepEqual(paid, sends.map(key));
        assert.equal(result.status, expected);
        if (expected === 'ready') {
          assert.deepEqual(result.triage.items.map(x => x.candidate_id), input.candidates.map(x => x.candidate_id));
        } else {
          assert.match(result.reason, /停止跨版本补发/);
          assert.equal(result.receipts.length, result.completed_chunks.length);
        }
      }
      if (old.length > 1) {
        await resume([old[0]], 'unavailable', []);
        await resume([old[1]], 'unavailable', []);
      }
      await resume(old, 'ready', []);
      await resume([split[0]], 'unavailable', []);
      await resume(split, 'ready', []);
      await resume([old[0], ...current], 'ready', []);
      await resume([current[0]], 'ready', current.slice(1));
    }
  });

  it('checks a visual decision before the next paid page, including when resuming', async () => {
    const image = 'data:image/png;base64,' + ONE_PIXEL_PNG_B64;
    for (const [replay, explicit] of [[false, false], [true, false], [true, true]]) {
      const calls = [];
      const result = await runOptionalStage12LunaTriage({
        enabled: true, targetSpec: 'Desk shelf', contactSheetDataUrls: [image, image],
        candidates: Array.from({ length: 17 }, (_, i) => ({ candidate_id: 'shelf-' + i, title: 'Desk shelf' })),
        decisionExecutor: (req, page) => {
          calls.push(page);
          return { status: 'completed', content_status: 'usable', attempt_id: 'first-' + page,
            reused_from_ledger: replay && page === 0, answers: req.questions.map(q => q.type === 'choice'
              ? { id: q.id, type: q.type, choice_probabilities: { exact_peer: 0.5, different_mechanism: 0.5 },
                ...(explicit && { value: 'different_mechanism' }) }
              : { id: q.id, type: q.type, value: false }) };
        },
      });
      assert.deepEqual(calls, explicit ? [0, 1] : [0]);
      assert.equal(result.completed_chunks[0].attempt_id, 'first-0');
      if (explicit) assert.equal(result.triage.summary.different_mechanism_count, 17);
      else {
        assert.equal(result.status, 'unavailable');
        assert.equal(result.current_chunk.chunk_index, 0);
        assert.equal(result.current_chunk.attempt_id, 'first-0');
        assert.match(result.reason, /tied probabilities/);
      }
    }
  });

  it('exempts canonical SHA-256 digests, UUIDs, and raster data URIs from phone-digit false positives while catching supplier vx/tel phone strings', () => {
    const collidingSha256 = 'a13812345678f0123456789abcdef0123456789abcdef0123456789abcdef012';
    const collidingUuid = '550e8400-e29b-41d4-0755-88888888a1b2';
    const collidingDataUri = 'data:image/png;base64,iVBORw0KGgoA13912345678B+/==';

    assert.equal(detectRawPii(collidingSha256), null);
    assert.equal(detectRawPii(collidingUuid), null);
    assert.equal(detectRawPii(collidingDataUri), null);
    assert.doesNotThrow(() => assertNoRawPii({
      receipt_sha256: collidingSha256,
      request_uuid: collidingUuid,
      image_data_uri: collidingDataUri,
    }, 'hash_collision_envelope'));

    assert.equal(detectRawPii('厂家联系 vx13812345678 拿样'), 'cn_mobile_number');
    assert.equal(detectRawPii(`附哈希 ${collidingSha256} 手机 13812345678`), 'cn_mobile_number');
    assert.equal(
      sanitizeDiagnosticText(`receipt=${collidingSha256} uuid=${collidingUuid} contact=vx13812345678 tel=0755-88888888`),
      `receipt=${collidingSha256} uuid=${collidingUuid} contact=vx[REDACTED_PHONE] tel=[REDACTED_PHONE]`,
    );
  });
});
