import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openSelectionStore } from '../src/store.mjs';
import { runSelectionAgentLoop } from '../src/selection-agent-loop.mjs';
import { buildStage1DecisionsRequests, parseStage1DecisionsResponses } from '../src/openai/workflow-tasks.mjs';
import { workflowLogicalRequestId } from '../src/openai/idempotent-executor.mjs';
import { canonicalJson, sha256Hex } from '../src/utils/objects.mjs';
import { day, physical, taskLine, storeLead, investigation } from './helpers/card-receipts.mjs';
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

function waveReceipt(dir, attempt, tool, params, body, provider = 'sellersprite') {
  const file = attempt + '.json';
  const bytes = JSON.stringify(body);
  writeFileSync(join(dir, file), bytes);
  return { attempt_id: attempt, raw_artifact_path: file, payload_sha256: sha256Hex(bytes),
    account_scope: 'synthetic-wave', provider, tool_name: tool, params, observation_cutoff_date: day };
}

test('two Amazon searches from one Reddit post resume independently and retain both receipts for a shared listing', async () => {
  await withTempDirAsync('reddit-query-resume-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const title = 'My filter basket falls over when tamping';
      const queries = ['wooden tamping stand', 'espresso portafilter holder'];
      const reddit = waveReceipt(dir, 'thread', 'external_call', { api: 'social_reddit_search' },
        { data: { items: [{ id: 'post-1', title, body: 'A notched wood stand holds the portafilter level.', score: 8, commentCount: 2 }],
          nextCursor: null } });
      const amazonRows = { data: { items: [{ asin: 'B0SYNPEER1', title: 'Synthetic wood stand', physical_spec: physical }], page: { hasMore: false } } };
      const receipts = [
        waveReceipt(dir, 'market-0', 'asin_list', { keyword: queries[0] }, amazonRows),
        waveReceipt(dir, 'market-1', 'market_screen_keyword_opportunities', { keyword_root: [queries[1]] }, amazonRows, 'sif'),
      ];
      const source = { source_id: 'thread-seed', channel_id: 'reddit', provider: 'sellersprite', kind: 'community_post',
        value: title, receipt_ref: reddit.attempt_id };
      const wave = { wave_id: 'multi', sources_exhausted: true, sources: [source], discovery_source_receipts: [reddit, ...receipts],
        channel_results: [{ source_id: source.source_id, query: queries[0], attempt_id: receipts[0].attempt_id }] };
      const options = { store, batchId: 'reddit-resume', reportDir: join(dir, 'report'), specBaseDir: dir, asOfDate: day,
        profile: loadR59Profile(), limit: 1, maxWaves: 1 };
      const calls = [];
      const first = await runSelectionAgentLoop({ ...options, manifest: { waves: [wave] }, providers: {
        plan(input) {
          assert.equal(input.sources[0].observation.metadata.score, 8);
          calls.push('planner');
          return taskLine('discovery-wave-planner', input, { contract: 'DiscoveryWavePlanner',
            plans: queries.map(query => ({ source_id: source.source_id, channel_id: 'reddit', query, target_form_role: 'standalone_product' })) });
        },
      } });
      assert.equal(first.checkpoint.step_id, 'channel_intake', JSON.stringify(first.checkpoint));
      const signed = store.db.prepare("SELECT subject FROM selection_wave_artifacts WHERE step='channel_intake'").all();
      assert.deepEqual(signed.map(x => JSON.parse(x.subject)), [[source.source_id, queries[0]]]);
      let selected;
      const second = await runSelectionAgentLoop({ ...options, providers: {
        collect(plan) { calls.push(plan.query); return { source_id: plan.source_id, attempt_id: receipts[1].attempt_id }; },
        gate0(candidates) { selected = candidates; return gate0Receipt(wave.wave_id, candidates); }, curate: curated,
      } });
      assert.equal(second.checkpoint.step_id, 'investigate', JSON.stringify(second.checkpoint));
      assert.deepEqual(calls, ['planner', queries[1]]);
      assert.equal(selected.length, 1);
      assert.equal(selected[0].source_attempt_id, 'thread');
      assert.deepEqual(selected[0].metadata.amazon_searches, queries.map((query, i) => ({ query, attempt_id: receipts[i].attempt_id })));
      assert.equal(store.db.prepare('SELECT status FROM discovery_waves WHERE wave_id=?').get(wave.wave_id).status, 'exhausted');
    } finally { store.close(); }
  });
});

test('verbatim five-year WEB and SHOPPING queries bind US search receipts and merge independent sources of one ASIN', async () => {
  await withTempDirAsync('trend-search-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const asin = 'B0SYNPEER1', sources = [], receipts = [], results = [];
      const points = Array.from({ length: 261 }, (_, i) => ({ date: new Date(Date.UTC(2021, 0, 4 + 7 * i)).toISOString().slice(0, 10), value: 32 }));
      for (const [i, gprop] of ['WEB', 'SHOPPING'].entries()) {
        const keyword = ['coffee stand', 'espresso holder'][i], source = 'origin-' + i, search = 'market-' + i;
        receipts.push(waveReceipt(dir, source, 'google_trend', { keyword, gprop }, { keyword, gprop, series: { interest: points } }));
        sources.push({ source_id: source, receipt_ref: source, provider: 'sellersprite', channel_id: 'google_trends', kind: 'query_table', value: keyword });
        receipts.push(waveReceipt(dir, search, i ? 'market_screen_keyword_opportunities' : 'asin_list',
          i ? { keyword_root: keyword } : { keyword }, { items: [{ asin, title: 'Wood stand ' + i, physical_spec: physical }] }, i ? 'sif' : 'sellersprite'));
        results.push({ source_id: source, attempt_id: search, ...(i ? { leads: [{ asin, title: 'Wood stand ' + i }] } : {}) });
      }
      let candidates;
      const wave = { wave_id: 'trends', sources, discovery_source_receipts: receipts, channel_results: results };
      await runSelectionAgentLoop({ store, batchId: 'trends', asOfDate: day, maxWaves: 1, limit: 1,
        profile: loadR59Profile(), specBaseDir: dir, reportDir: join(dir, 'report'), manifest: { waves: [wave] },
        providers: { plan: planWave, curate: curated, gate0(rows) { candidates = rows; return gate0Receipt('trends', rows); } } });
      assert.deepEqual(candidates?.map(row => [row.lead_id, row.title, row.source_attempt_id]), [[asin, 'Wood stand 0', 'origin-0']]);
      assert.deepEqual(candidates[0].metadata.amazon_searches.map(row => row.attempt_id), ['market-0', 'market-1']);
      assert.deepEqual(candidates[0].metadata.source_refs.map(row => row.source_attempt_id), ['origin-0', 'origin-1']);
      const saved = store.db.prepare('SELECT lead_id,metadata_json FROM raw_leads').all();
      assert.deepEqual(saved.map(row => row.lead_id), [asin]);
      const metadata = JSON.parse(saved[0].metadata_json);
      assert.deepEqual(metadata.amazon_searches, candidates[0].metadata.amazon_searches);
      assert.deepEqual(metadata.source_refs, candidates[0].metadata.source_refs);
    } finally { store.close(); }
  });
});

test('1688 discovery waits for factory sourcing while API planning can proceed with one API slot', async () => {
  await withTempDirAsync('one-login-tab-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = investigation(store, dir, 'factory');
      const [quote] = entry.quotes_1688;
      entry.quotes_1688 = [];
      storeLead(store, 'factory');
      const events = [];
      const factoryStarted = Promise.withResolvers(), release = Promise.withResolvers();
      const source = { source_id: 'rising', channel_id: '1688_rising_potential_lists', provider: '1688_browser',
        kind: 'ranking_entry', ranking_kind: 'new_arrival', value: 'wood stand', receipt_ref: 'chart' };
      const chart = waveReceipt(dir, 'chart', 'ranking', {}, { items: [{ lead_id: 'stand', title: 'wood stand' }] }, '1688_browser');
      const run = await runSelectionAgentLoop({ store, batchId: 'refill', limit: 2, apiConcurrency: 1, maxWaves: 1,
        asOfDate: day, profile: loadR59Profile(), specBaseDir: dir, reportDir: join(dir, 'report'),
        manifest: { investigations: { factory: entry }, waves: [{ wave_id: 'rising', sources: [source], discovery_source_receipts: [chart] }] },
        providers: {
          async observe() { events.push('factory starts'); factoryStarted.resolve(); await release.promise;
            events.push('factory finishes'); return { quotes_1688: [quote] }; },
          async plan(input) { await factoryStarted.promise; events.push('plan'); setImmediate(release.resolve); return planWave(input); },
          collect() { events.push('chart'); return { source_id: 'rising', attempt_id: 'chart' }; },
        } });
      assert.deepEqual(events, ['factory starts', 'plan', 'factory finishes', 'chart'], JSON.stringify(run.checkpoint));
    } finally { store.close(); }
  });
});

test('native SellerSprite observations retain Reddit reply ancestry and independent five-year WEB and SHOPPING series', async () => {
  await withTempDirAsync('native-wave-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const keyword = 'coffee stand', title = 'Keeping coffee tools tidy';
      const parent = { id: 'first', parentId: 'post', postId: 'post', body: 'The holder tips over', ups: 0,
        replies: [{ id: 'second', body: 'A wider base helped', score: 3 }] };
      const dates = Array.from({ length: 261 }, (_, i) => new Date(Date.UTC(2021, 0, 4) + i * 604800000));
      const records = [
        waveReceipt(dir, 'detail', 'external_call', { toolName: 'social_reddit_post_detail' },
          { data: { item: { id: 'post', title, body: 'Some compact holders wobble', commentCount: 2, author: 'private-author' } } }),
        waveReceipt(dir, 'comments', 'social_reddit_comments', {}, { data: { comments: [parent], nextCursor: 'following' } }),
        waveReceipt(dir, 'web', 'keyword_google_trend', { keyword, gprop: 'WEB' }, { data: { keyword, gprop: 'WEB',
          series: { interest: dates.map((d, i) => ({ date: d.toISOString().slice(0, 10), value: i === 2 ? null : 0 })) } } }),
        waveReceipt(dir, 'shopping', 'google_trend', { keyword, googleProp: 'shoppingCart' },
          { data: { keyword, items: dates.map(d => ({ time: d.getTime(), value: 43 })) } }),
      ];
      const values = [title, parent.replies[0].body, keyword, keyword];
      const sources = records.map((record, i) => ({ source_id: record.attempt_id, receipt_ref: record.attempt_id,
        provider: 'sellersprite', channel_id: i < 2 ? 'reddit' : 'google_trends', kind: i < 2 ? 'community_post' : 'query_table', value: values[i] }));
      const options = { store, batchId: 'native-wave', asOfDate: day, specBaseDir: dir, reportDir: join(dir, 'report'),
        profile: loadR59Profile(), limit: 1, maxWaves: 1 };
      let seeds;
      const run = await runSelectionAgentLoop({ ...options, manifest: { waves: [{ sources, discovery_source_receipts: records }] },
        providers: { plan(input) { seeds = input.sources.map(s => s.observation); return planWave(input); } } });
      assert.equal(run.checkpoint.step_id, 'channel_intake', JSON.stringify(run.checkpoint));
      assert.equal(seeds[0].metadata.comment_count, 2);
      assert.equal(JSON.stringify(seeds).includes('private-author'), false);
      assert.deepEqual([seeds[1].metadata.post_id, seeds[1].metadata.parent_id, seeds[1].metadata.score], ['post', 'first', 3]);
      assert.deepEqual(seeds.slice(2).map(row => [row.metadata.gprop, row.metadata.interest.length]), [['WEB', 261], ['SHOPPING', 261]]);
      assert.deepEqual(seeds[2].metadata.interest.slice(1, 3).map(p => p.value), [0, null]);
      assert.equal(seeds[2].metadata.coverage.unique_weeks, 260);
      assert.equal(seeds[3].metadata.interest[0].value, 43);
      assert.equal(store.getAttempt('comments').pagination_complete, 0);
    } finally { store.close(); }
  });
});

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
