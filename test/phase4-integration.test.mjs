import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertNoRawPii, detectRawPii, sanitizeDiagnosticText } from '../src/contracts.mjs';
import {
  EVIDENCE_REVIEW_JSON_SCHEMA,
  OpenAiClient,
  SCHEMA_VERSION,
  buildStage1DecisionsRequests,
  buildWorkflowTaskRequest,
  freezeEvidenceReviewPacket,
  openOpenAiBudgetLedger,
  parseBatchOutputJsonl,
  parseStage1DecisionsResponses,
  parseWorkflowTaskResult,
} from '../src/openai/index.mjs';
import { runPhase2Cli } from '../src/phase2-cli.mjs';
import { attachCandidateEvidenceReview, runOptionalStage12LunaTriage, runOptionalTerraWorkflowTask } from '../src/pipeline.mjs';
import { renderReport } from '../src/report.mjs';
import { scoreBatch } from '../src/scoring.mjs';
import { openSelectionStore, sha256Hex } from '../src/store.mjs';
import { makeCapturingStreams, makeJsonResponse, syntheticOpenAiEnv } from './helpers/test-fixtures.mjs';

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
    ledger.reconcileLegacySummary({
      recognized_schema: true,
      month_utc: '2026-11',
      total_rows: 2,
      status_counts: { complete: 2 },
      unresolved_count: 0,
      has_unresolved_holds: false,
      same_month_reserved_cents: 620,
      file_sha256: 'a'.repeat(64),
    }, {
      enable: true,
      autoRechargeOffConfirmed: true,
      hardMonthlyLimitConfirmed: true,
      allowSyntheticSummaryForTests: true,
    });

    const testKey = ['test', 'token', 'alpha99'].join('_');
    const candidates = [
      { candidate_id: 'SYNTH-PEER-1', title: 'Powder Coated Steel Desk Shelf 2-Pack', price_usd: 39.99 },
      { candidate_id: 'SYNTH-BABY-2', title: 'Infant Crib Toy Organizer', price_usd: 32.00, is_childrens_product: true },
    ];
    const decReqs = buildStage1DecisionsRequests({ candidates });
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

    const sbReq = buildWorkflowTaskRequest('social-bridge', {
      platform: 'reddit',
      source_url: 'https://example.com/post/1',
      observed_at: '2026-11-20',
      event_dedup_key: 'dedup-1',
      post_text: 'Looking for a steel desktop organizer.',
    });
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

  it('supports openai-status & openai-reconcile on canonical legacy requests(cents, status=complete) schema without touching legacy bytes', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'p4-cli-budget-'));
    try {
      const legacyDbPath = join(tempDir, 'legacy-budget.sqlite3');
      const targetDbPath = join(tempDir, 'selection.sqlite');

      // Seed SelectionStore DB first (without openai_* tables yet)
      const selStore = openSelectionStore(targetDbPath);
      selStore.close();

      // Build canonical legacy requests(request_id, cents, status, started_at, ended_at, evidence) SQLite DB
      const legDb = new DatabaseSync(legacyDbPath);
      legDb.exec(`
        CREATE TABLE requests (
          request_id TEXT PRIMARY KEY,
          cents INTEGER NOT NULL,
          status TEXT NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          evidence TEXT
        );
      `);
      const ins = legDb.prepare('INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?)');
      ins.run('selection-oct-01', 310, 'complete', '2026-10-30T05:52:20+00:00', '2026-10-30T05:52:24+00:00', '{}');
      ins.run('selection-nov-01', 310, 'complete', '2026-11-05T10:08:38+00:00', '2026-11-05T10:08:40+00:00', '{}');
      ins.run('selection-nov-02', 310, 'complete', '2026-11-09T02:16:06+00:00', '2026-11-09T02:16:33+00:00', '{}');
      legDb.close();
      // Ensure no leftover -wal/-shm sidecars
      assert.equal(existsSync(`${legacyDbPath}-wal`), false);
      const legacyShaBefore = sha256Hex(readFileSync(legacyDbPath));
      const targetShaBefore = sha256Hex(readFileSync(targetDbPath));

      // 1) Read-only `openai-status` touches ZERO bytes on BOTH targetDbPath and legacyDbPath!
      const s1 = makeCapturingStreams();
      const code1 = await runPhase2Cli([
        'openai-status',
        '--db', targetDbPath,
        '--legacy-budget', legacyDbPath,
        '--month', '2026-11',
      ], s1);
      assert.equal(code1, 0, s1.getErr());
      assert.equal(sha256Hex(readFileSync(legacyDbPath)), legacyShaBefore);
      assert.equal(sha256Hex(readFileSync(targetDbPath)), targetShaBefore);
      assert.equal(existsSync(`${legacyDbPath}-wal`), false);
      assert.equal(existsSync(`${legacyDbPath}-shm`), false);

      const statusPayload = JSON.parse(s1.getOut());
      assert.equal(statusPayload.status.read_only, true);
      assert.equal(statusPayload.status.policy.enabled, false);
      assert.equal(statusPayload.legacy_budget.total_rows, 3);
      assert.equal(statusPayload.legacy_budget.unresolved_count, 0);
      assert.equal(statusPayload.legacy_budget.same_month_reserved_cents, 620);
      assert.equal(statusPayload.legacy_budget.total_reserved_cents_all_months, 930);
      assert.equal(s1.getOut().includes(legacyShaBefore), false, 'CLI stdout must not leak raw legacy DB fingerprint');
      assert.equal(detectRawPii(s1.getOut()), null);

      // P0-11: Reject hardlink & directory-junction aliases pointing `--db` at canonical `--legacy-budget` BEFORE writable open!
      const hardlinkAlias = join(tempDir, 'hardlink-alias.sqlite3');
      linkSync(legacyDbPath, hardlinkAlias);
      const junctionParent = join(tempDir, 'real-leg-dir');
      mkdirSync(junctionParent, { recursive: true });
      const realLegInDir = join(junctionParent, 'budget.sqlite3');
      writeFileSync(realLegInDir, readFileSync(legacyDbPath));
      const realLegSha = sha256Hex(readFileSync(realLegInDir));
      const junctionAliasDir = join(tempDir, 'junction-leg-dir');
      symlinkSync(junctionParent, junctionAliasDir, 'junction');

      const sHardlink = makeCapturingStreams();
      const codeHardlink = await runPhase2Cli([
        'openai-reconcile',
        '--db', hardlinkAlias,
        '--legacy-budget', legacyDbPath,
      ], sHardlink);
      assert.equal(codeHardlink, 2);
      assert.equal(sha256Hex(readFileSync(legacyDbPath)), legacyShaBefore);
      assert.equal(existsSync(`${legacyDbPath}-wal`), false);
      assert.equal(existsSync(`${legacyDbPath}-shm`), false);
      // Remove temporary hardlink alias after P0-11 check so legacyDbPath returns to nlink=1 for P0-12 strict inspection!
      rmSync(hardlinkAlias, { force: true });

      const sJunction = makeCapturingStreams();
      const codeJunction = await runPhase2Cli([
        'openai-reconcile',
        '--db', join(junctionAliasDir, 'budget.sqlite3'),
        '--legacy-budget', realLegInDir,
      ], sJunction);
      assert.equal(codeJunction, 2);
      assert.equal(sha256Hex(readFileSync(realLegInDir)), realLegSha);
      assert.equal(existsSync(`${realLegInDir}-wal`), false);
      assert.equal(existsSync(`${realLegInDir}-shm`), false);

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
        '--legacy-budget', legacyDbPath,
        '--enable',
        '--month', '2026-11',
      ], sNoBillingConfirm);
      assert.equal(codeNoBillingConfirm, 2);

      const sOverLimit = makeCapturingStreams();
      const codeOverLimit = await runPhase2Cli([
        'openai-reconcile',
        '--db', targetDbPath,
        '--legacy-budget', legacyDbPath,
        '--monthly-limit-cents', '20001',
        '--month', '2026-11',
      ], sOverLimit);
      assert.equal(codeOverLimit, 2);

      // 3) Reconcile legacy baseline + enable + set monthly limit, then settle a pending_recovery fence
      const s2 = makeCapturingStreams();
      const code2 = await runPhase2Cli([
        'openai-reconcile',
        '--db', targetDbPath,
        '--legacy-budget', legacyDbPath,
        '--enable',
        '--confirm-auto-recharge-off',
        '--confirm-hard-limit',
        '--monthly-limit-cents', '20000',
        '--month', '2026-11',
        '--note', 'Reconciled clean historical baseline',
      ], s2);
      assert.equal(code2, 0, s2.getErr());
      assert.equal(sha256Hex(readFileSync(legacyDbPath)), legacyShaBefore);
      const recPayload = JSON.parse(s2.getOut());
      assert.equal(recPayload.status.policy.enabled, true);
      assert.equal(recPayload.status.policy.legacy_reconciled, true);
      assert.equal(recPayload.status.monthly.legacy_carryover_cents, 620);
      assert.equal(recPayload.status.monthly.remaining_cents, 19380);

      // Insert an ambiguous pending_recovery attempt and verify reconciliation guardrails via CLI
      const ledger = openOpenAiBudgetLedger(targetDbPath, {
        testMode: true,
        canonicalRegistryPath: join(tempDir, 'canonical-registry.sqlite'),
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
      assert.equal(sSettleOk.getOut().includes(legacyShaBefore), false);
      assert.equal(typeof settledJson.private_receipt_ref, 'string');
      assert.equal(settledJson.reconciled_attempt.attempt_id, attempt.attempt_id);
      assert.equal(settledJson.status.monthly.effective_committed_cents, 620);

      // P0-09: Newly discovered legacy hold combined with nonexistent `--attempt` MUST revoke enabled policy BEFORE exiting!
      const holdLegPath = join(tempDir, 'legacy-with-hold.sqlite3');
      const holdLegDb = new DatabaseSync(holdLegPath);
      holdLegDb.exec(`
        CREATE TABLE requests (
          request_id TEXT PRIMARY KEY,
          cents INTEGER NOT NULL,
          status TEXT NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          evidence TEXT
        );
      `);
      holdLegDb.prepare('INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?)').run(
        'selection-nov-hold', 400, 'pending_recovery', '2026-11-12T01:00:00+00:00', null, '{}',
      );
      holdLegDb.close();

      const sHoldPlusMissingAttempt = makeCapturingStreams();
      const codeHoldPlusMissing = await runPhase2Cli([
        'openai-reconcile',
        '--db', targetDbPath,
        '--legacy-budget', holdLegPath,
        '--month', '2026-11',
        '--attempt', 'nonexistent-attempt-id',
        '--status', 'failed_known',
        '--confirmed-zero-charge',
        '--note', 'Unrelated missing attempt',
      ], sHoldPlusMissingAttempt);
      assert.equal(codeHoldPlusMissing, 2);
      const sCheckRevoked = makeCapturingStreams();
      await runPhase2Cli(['openai-status', '--db', targetDbPath, '--month', '2026-11'], sCheckRevoked);
      const revokedStatus = JSON.parse(sCheckRevoked.getOut());
      assert.equal(revokedStatus.status.policy.enabled, false, 'discovered legacy hold must durably revoke enabled policy before exiting');
      assert.equal(revokedStatus.status.policy.legacy_reconciled, false);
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
      assert.equal(drySummary.reviewer_label, 'GPT-6.2 Astra · max');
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
            decisions: req.questions.map(q => ({
              id: q.id,
              type: q.type,
              value: q.type === 'predicate' ? false : 'exact_peer',
            })),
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
        decisions: req.questions.map(q => ({
          id: q.id,
          type: q.type,
          value: q.type === 'predicate' ? false : 'exact_peer',
        })),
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
