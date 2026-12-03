import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openSelectionStore } from '../src/store.mjs';
import { runSelectionAgentLoop } from '../src/selection-agent-loop.mjs';
import { buildStage1DecisionsRequests, parseStage1DecisionsResponses } from '../src/openai/workflow-tasks.mjs';
import { workflowLogicalRequestId } from '../src/openai/idempotent-executor.mjs';
import { canonicalJson, sha256Hex } from '../src/utils/objects.mjs';
import { day, physical, taskLine } from './helpers/card-receipts.mjs';
import { loadR59Profile, withTempDirAsync } from './helpers/test-fixtures.mjs';

function sourceWave(dir) {
  const sources = [], receipts = [];
  for (const id of ['first', 'second']) {
    const title = 'Synthetic ' + id + ' kit';
    const file = id + '.json';
    const bytes = JSON.stringify({ items: [{ lead_id: id, phrase_or_title: title, physical_spec: physical }],
      page: { hasMore: false, truncated: false } });
    writeFileSync(join(dir, file), bytes);
    sources.push({ source_id: id, channel_id: 'keyword_library', provider: 'sellersprite',
      kind: 'ranking_entry', value: title, receipt_ref: 'receipt-' + id });
    receipts.push({ attempt_id: 'receipt-' + id, raw_artifact_path: file, payload_sha256: sha256Hex(bytes),
      account_scope: 'synthetic-wave', provider: 'sellersprite', tool_name: 'ranking', observation_cutoff_date: day });
  }
  return { wave_id: 'owner-wave-id', sources, sources_exhausted: true, discovery_source_receipts: receipts };
}

function planWave(input) {
  const plans = input.sources.map(source => ({ source_id: source.source_id, channel_id: source.channel_id, query: source.value }));
  return taskLine('discovery-wave-planner', input, { contract: 'DiscoveryWavePlanner', plans });
}

function gate0Receipt(waveId, candidates) {
  const requests = buildStage1DecisionsRequests({ candidates });
  const input = { wave_id: waveId, listings: candidates };
  const responses = [{ decisions: candidates.flatMap(row => [
    { id: 'gate0_prohibited_' + row.candidate_id, type: 'predicate', probability: 0 },
    { id: 'visual_peer_' + row.candidate_id, type: 'choice', value: 'exact_peer' },
  ]) }];
  const receipt = {
    status: 'ready', content_status: 'usable',
    triage: parseStage1DecisionsResponses(candidates, responses, { requests }),
    receipts: requests.map(request => ({ status: 'completed', content_status: 'usable',
      logical_request_id: workflowLogicalRequestId('luna-triage', input, request) })),
  };
  return { input, receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
}

function curated(input) {
  const items = input.leads.map((lead, i) => ({
    lead_id: lead.lead_id, synonym_cluster_key: lead.lead_id, canonical_label: lead.title,
    promotion_track: 'track_c_steady_sample', potential_rank: i + 1, potential_rationale_zh: '合成夹具',
  }));
  return taskLine('reservoir-curator', input, { contract: 'ReservoirCurator', items });
}

for (const [channel, sampleRows] of [
  ['ss_supply_gap_low_rating', [
    { lead_id: 'good', title: 'Matched row', price: 29.99, rating: 4.1 },
    { lead_id: 'high-star', title: 'High star', price: 39, rating: 4.8 },
    { lead_id: 'low-price', title: 'Low price', price: 20, rating: 3.5 },
    { lead_id: 'missing', title: 'Missing row', price: 39, rating: 3.5, resultStatus: 'no_data' },
  ]],
  ['ss_us_seller_high_ticket', [
    { lead_id: 'good', title: 'Verified US row', price: 29.99, sellerNation: 'US' },
    { lead_id: 'foreign', title: 'Foreign seller', price: 39, sellerNation: 'CA' },
    { lead_id: 'low-price', title: 'Low price', price: 20, sellerNation: 'US' },
    { lead_id: 'unknown', title: 'Unknown country', price: 39 },
  ]],
]) test(channel + ' admits only qualifying original rows of a discovery page', async () => {
  await withTempDirAsync('row-scoped-intake-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const rows = sampleRows;
      const payload = JSON.stringify({ data: { items: rows, page: { hasMore: false } } });
      writeFileSync(join(dir, 'intake.json'), payload);
      const wave = { wave_id: 'row-check', sources_exhausted: true,
        sources: [{ source_id: 'registered', provider: 'sellersprite', channel_id: channel,
          kind: 'ranking_entry', value: rows[0].title, receipt_ref: 'intake' }],
        discovery_source_receipts: [{ attempt_id: 'intake', raw_artifact_path: 'intake.json', payload_sha256: sha256Hex(payload),
          account_scope: 'synthetic', provider: 'sellersprite', tool_name: 'asin_list', observation_cutoff_date: day }],
        channel_results: [{ source_id: 'registered', attempt_id: 'intake',
          leads: rows.map(row => ({ ...row, price: 39, rating: 3.5, physical_spec: physical })) }] };
      const admitted = [];
      await runSelectionAgentLoop({ store, batchId: 'row-check', reportDir: join(dir, 'report'), asOfDate: day,
        specBaseDir: dir, profile: loadR59Profile(), limit: 1, maxWaves: 1, manifest: { waves: [wave] },
        providers: { plan: planWave, curate: curated, gate0(candidates) {
          admitted.push(...candidates.map(row => row.candidate_id));
          return gate0Receipt(wave.wave_id, candidates);
        } } });
      assert.deepEqual(admitted, ['good']);
      assert.deepEqual(store.db.prepare('SELECT lead_id FROM raw_leads').all().map(row => row.lead_id), ['good']);
    } finally { store.close(); }
  });
});

test('a resumed discovery wave advances only its missing query and curator after the handoff is removed', async () => {
  await withTempDirAsync('discovery-resume-', async dir => {
    const file = join(dir, 'state.sqlite');
    const options = { batchId: 'resume-wave', reportDir: join(dir, 'report'), specBaseDir: dir,
      asOfDate: day, limit: 1, profile: loadR59Profile(), maxWaves: 1 };
    const wave = sourceWave(dir);
    wave.channel_results = [{ source_id: 'first', attempt_id: 'receipt-first' }];
    const charged = [];
    let store = openSelectionStore(file);
    try {
      // The second page was recorded before native pagination flags were persisted.
      const historical = wave.discovery_source_receipts.pop();
      store.recordHistoricalAttempt(historical);
      assert.equal(store.getAttempt(historical.attempt_id).pagination_complete, null);
      const initial = await runSelectionAgentLoop({ store, ...options, manifest: { waves: [wave] },
        providers: { plan(input) { charged.push('plan'); return planWave(input); } } });
      assert.equal(initial.checkpoint.step_id, 'channel_intake', JSON.stringify(initial));
      store.close();
      store = openSelectionStore(file);
      const continued = await runSelectionAgentLoop({ store, ...options, specBaseDir: process.cwd(), providers: {
        collect(plan, context) {
          assert.equal(typeof context.lookup, 'function');
          charged.push(plan.source_id);
          return { source_id: plan.source_id, attempt_id: 'receipt-' + plan.source_id };
        },
        gate0(candidates) { charged.push('gate0'); return gate0Receipt(wave.wave_id, candidates); },
      } });
      assert.equal(continued.checkpoint.step_id, 'ReservoirCurator', JSON.stringify(continued));
      store.close();
      store = openSelectionStore(file);
      const completed = await runSelectionAgentLoop({ store, ...options, specBaseDir: process.cwd(), providers: {
        curate(input) { charged.push('curator'); return curated(input); },
      } });
      assert.equal(completed.checkpoint.step_id, 'investigate', JSON.stringify(completed));
      assert.equal(completed.checkpoint.wave_id, null);
      assert.deepEqual(charged, ['plan', 'second', 'gate0', 'curator']);
      assert.equal(store.db.prepare('SELECT status FROM discovery_waves WHERE wave_id=?').get(wave.wave_id).status, 'exhausted');
      assert.deepEqual(wave.sources.map(source => store.getAttempt(source.receipt_ref).pagination_complete), [1, 1]);
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM reservoir_items').get().n, 2);
    } finally { store.close(); }
  });
});

test('takeover of a discovery wave with a submitted planner cannot submit a second request or accept the former worker', async () => {
  await withTempDirAsync('discovery-takeover-', async dir => {
    const path = join(dir, 'state.sqlite'), old = openSelectionStore(path), replacement = openSelectionStore(path);
    const options = { batchId: 'takeover-wave', reportDir: join(dir, 'report'), specBaseDir: dir,
      asOfDate: day, limit: 1, profile: loadR59Profile(), maxWaves: 1 };
    const wave = sourceWave(dir), started = Promise.withResolvers(), remote = Promise.withResolvers();
    let calls = 0;
    const first = runSelectionAgentLoop({ store: old, ...options, manifest: { waves: [wave] }, providers: {
      async plan(input) { calls++; started.resolve(); await remote.promise; return planWave(input); },
    } });
    try {
      await started.promise;
      const takeover = await runSelectionAgentLoop({ store: replacement, ...options, takeover: true, providers: {
        wave() { calls++; return wave; }, plan(input) { calls++; return planWave(input); },
      } });
      assert.match(takeover.checkpoint.reason, /回执|recovery/i);
      assert.equal(calls, 1, 'a paid intent left by the first worker must be reconciled before further dispatch');
      remote.resolve();
      assert.equal((await first).status, 'superseded');
      const saved = replacement.db.prepare('SELECT status, planned_queries_json FROM discovery_waves WHERE wave_id=?').get(wave.wave_id);
      assert.equal(saved.status, 'paused_error');
      assert.equal(saved.planned_queries_json, '[]');
    } finally {
      remote.resolve();
      await first;
      replacement.close();
      old.close();
    }
  });
});

test('a mismatched planner receipt stays unresolved until the original signed response is retrieved', async () => {
  await withTempDirAsync('discovery-signature-', async dir => {
    const store = openSelectionStore(':memory:');
    const wave = sourceWave(dir);
    const options = { store, batchId: 'wave-signature', reportDir: join(dir, 'report'), specBaseDir: dir,
      asOfDate: day, limit: 1, profile: loadR59Profile() };
    let dispatches = 0, original;
    try {
      const rejected = await runSelectionAgentLoop({ ...options, manifest: { waves: [wave] }, providers: {
        plan(input, context) {
          dispatches++;
          context.recordAttempt('submitted-planner-request');
          original = planWave(input);
          return { ...original, receipt_sha256: '0'.repeat(64) };
        },
      } });
      assert.equal(rejected.checkpoint.step_id, 'DiscoveryWavePlanner', JSON.stringify(rejected));
      const channel = { source_id: 'first', attempt_id: 'receipt-first' };
      const resumed = await runSelectionAgentLoop({ ...options, manifest: { waves: [{
        wave_id: wave.wave_id, channel_results: [channel],
      }] }, providers: {
        plan() { dispatches++; throw new Error('original submission repeated'); },
        recoverWaveStep(context) {
          assert.equal(context.read_only, true);
          assert.equal(context.attempt_id, 'submitted-planner-request');
          return original;
        },
      } });
      assert.equal(dispatches, 1);
      assert.equal(resumed.checkpoint.step_id, 'channel_intake', JSON.stringify(resumed));
      const progress = store.db.prepare('SELECT channel_outcomes_json FROM discovery_waves WHERE wave_id=?').get(wave.wave_id);
      assert.deepEqual(JSON.parse(progress.channel_outcomes_json).next_action, { step: 'channel_intake', subject: 'second' });
    } finally { store.close(); }
  });
});
