import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openSelectionStore } from '../src/store.mjs';
import { runSelectionAgentLoop } from '../src/selection-agent-loop.mjs';
import { collectDiscoverySources } from '../src/selection-loop-intake.mjs';
import { executeProviderLookup } from '../src/provider-lookups.mjs';
import { build1688SearchRankingDecisionsRequests, buildStage1DecisionsRequests, parseStage1DecisionsResponses, prepareWorkflowTaskRequest } from '../src/openai/workflow-tasks.mjs';
import { workflowLogicalRequestId } from '../src/openai/idempotent-executor.mjs';
import { canonicalJson, sha256Hex } from '../src/utils/objects.mjs';
import { completedInvestigation, day, deepReceipts, investigation, physical, reviewed, storeLead, taskLine } from './helpers/card-receipts.mjs';
import { loadR59Profile, makeDatedKeepaReceipt, runCliMem, TINY_PNG_DATA_URI, withTempDirAsync } from './helpers/test-fixtures.mjs';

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

test('an empty filtered wave advances to the next source while an in-flight finalist can still deliver', async () => {
  await withTempDirAsync('empty-wave-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = await completedInvestigation(store, dir, 'active-kit');
      storeLead(store, entry.form.form_id);
      const observed = sourceWave(dir);
      const bothPlanned = Promise.withResolvers();
      const plans = [];
      const run = await runSelectionAgentLoop({ store, profile: loadR59Profile(), batchId: 'empty-waves', limit: 2,
        maxWaves: 2, specBaseDir: dir, receiptStoreDir: dir, asOfDate: day, reportDir: join(dir, 'report'),
        testHooks: { allowTestDoubleReceipt: true }, providers: {
          async investigate() { await bothPlanned.promise; return entry; },
          wave({ index }) { return { ...observed, wave_id: 'source-' + index, sources_exhausted: index === 1,
            sources: [observed.sources[index]], discovery_source_receipts: [observed.discovery_source_receipts[index]] }; },
          plan(input) {
            plans.push(input.wave_id);
            if (plans.length === 2) bothPlanned.resolve();
            return taskLine('discovery-wave-planner', input, { contract: 'DiscoveryWavePlanner', plans: [] });
          },
        } });
      assert.deepEqual(plans, ['source-0', 'source-1']);
      assert.equal(run.status, 'sources_exhausted', JSON.stringify(run.checkpoint));
      assert.equal(run.selection_ledger.delivered, 1);
      assert.ok(store.db.prepare('SELECT channel_outcomes_json FROM discovery_waves').all()
        .every(row => JSON.parse(row.channel_outcomes_json).wave_filtered_empty));
      assert.equal(store.reservoir.getActivePause(), null);
    } finally { store.close(); }
  });
});

function gate0Receipt(waveId, candidates, probability = 0) {
  const requests = buildStage1DecisionsRequests({ candidates });
  const input = { wave_id: waveId, listings: candidates };
  const responses = requests.map(request => ({ decisions: request.questions.map(({ id }) =>
    ({ id, type: 'predicate', probability })) }));
  const receipt = {
    status: 'ready', content_status: 'usable',
    triage: parseStage1DecisionsResponses(candidates, responses, { requests }),
    receipts: requests.map(request => ({ status: 'completed', content_status: 'usable',
      logical_request_id: workflowLogicalRequestId('luna-triage', input, request) })),
  };
  return { input, receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
}

test('native five-direction intake mines a paginated seller, passes radar to Terra and seals only an allowed adult kit', async () => {
  await withTempDirAsync('native-seller-', async dir => {
    const path = join(dir, 'selection.sqlite');
    const store = openSelectionStore(path);
    const seller = 'SYNTH-SELLER';
    const products = ['Baby Grand piano cover', 'Activity kit', 'Decorative party pack'].map((title, i) => ({
      asin: 'B0NATIVE0' + i, parentAsin: 'B0PARENT0' + i, sellerId: seller, title, age_days: i ? 195 : 180,
      monthlySales: i, monthlyRevenue: 100 * i, price: 70,
    }));
    const config = (provider, tool_name, channel_id, params) => ({ provider, tool_name, channel_id, params, account_scope: 'synthetic-native' });
    const calls = [], tasks = [];
    const { vision_receipt: inspected, ...observedQuote } = investigation(store, dir, 'sample-kit').quotes_1688[0];
    const provider = {
      accountScope: 'synthetic-native',
      discoverySources: [
        config('sellersprite', 'keyword_research', 'keyword_library', { marketplace: 'US' }),
        config('sellersprite', 'asin_list', 'ss_boutique_storefront_mining', { marketplace: 'US', keyword: 'piano' }),
        config('sellersprite', 'asin_list', 'ss_supply_gap_low_rating', { marketplace: 'US', keyword: 'desk' }),
        config('1688_browser', 'read_ranking', '1688_rising_potential_lists', { ranking_kind: 'new_arrival' }),
        config('sellersprite', 'external_call', 'reddit', { api: 'social_reddit_search', query: 'practice room' }),
      ],
      async callTool(tool, params) {
        calls.push([tool, params]);
        if (tool === 'product_research') {
          assert.equal(params.includeSellers, seller);
          return { data: { items: params.page === 1 ? products.slice(0, 2) : products.slice(2), page: { hasMore: params.page === 1 } } };
        }
        if (tool === 'ops_get_asin_traffic_trend') {
          assert.equal(params.asin, products[0].asin);
          assert.equal(params.listingSearch, false);
          return { asin: '[' + params.asin + '](https://www.amazon.com/dp/' + params.asin + ')', dates: [day], nfScore: [0], adScore: [4] };
        }
        if (tool === 'asin_list' && params.keyword === 'piano cover') {
          const cursor = params.page?.cursor ?? 0;
          return { content: [], structuredContent: { items: [{ ...products[0], fulfillment: 'FBA', monthlySales: 100, availableDate: '2023-06-01',
            nodeIdPath: '100000:111111', ratings: 100, main_image: TINY_PNG_DATA_URI }],
            page: { cursor, hasMore: cursor === 0 } } };
        }
        if (tool === 'search_offers') return { offers: [{ offer_id: observedQuote.offer_id, title: 'Synthetic fitted piano cover', price_cny: 12, moq: 1 }] };
        if (tool === 'inspect_factory_offer') return { ...observedQuote, vision_input: inspected.input };
        if (tool === 'keepa_info') return makeDatedKeepaReceipt({ asin: params.asin, startDate: '2026-08-31', priceUsd: 70 });
        if (tool === 'category_demand_report') return { dataStatus: 'OK', nodePath: 'Instrument Accessories', ratioComparison: { returnRatio: 3 } };
        if (tool === 'asin_list') return { items: params.keyword === 'piano' ? [products[0]] :
          [{ title: 'Desk stand', rating: 3.5, price: 72 }], page: { hasMore: false } };
        if (tool === 'traffic_keyword') return { items: [{ keyword: 'piano cover', searchVolume: 220, ppc: { exact: { value: 0.5 } } }] };
        if (tool === 'keyword_research') return { items: [{ keyword: 'workbench cover', avgPrice: 71, monthlySales: 20, bsr: 100, growth: 0 }] };
        if (tool === 'read_ranking') return { items: [{ title: '琴罩', ranking_kind: 'new_arrival' }] };
        if (tool === 'external_call') return { items: [{ id: 'p1', title: 'Dust collects on my piano keys', body: 'A fitted cover would help.' }] };
        return null;
      },
      embed: async () => new Float32Array([0.6, 0.8]),
      workflowTask({ task, input, images }) {
        tasks.push(task);
        if (task === 'discovery-wave-planner') {
          assert.equal(new Set(input.sources.map(source => source.channel_id)).size, 5);
          assert.equal(new Set(input.channel_yield_summary.map(channel => channel.direction)).size, 5);
          assert.deepEqual(input.existing_reservoir_catalog, []);
          assert.deepEqual(input.reservoir_crowding_summary, []);
          const keyword = input.sources.find(s => s.kind === 'query_table');
          assert.equal(keyword.observation.avgPrice, 71);
          assert.equal(keyword.observation.growth, 0);
          const source = input.sources.find(s => s.kind === 'storefront');
          const catalog = source.observation;
          assert.equal(catalog.parent_count, 3);
          assert.equal(catalog.active_share, 2 / 3);
          assert.equal(catalog.monthly_revenue_usd, 300);
          assert.equal(catalog.observation_status, '试跑观测', JSON.stringify({ catalog, traffic: store.db.prepare("SELECT canonical_tool,normalized_params_json FROM api_request_ledger WHERE provider='sif'").all() }));
          assert.deepEqual(catalog.newcomer_organic_observations[0].organic_traffic, [{ date: day, score: 0 }]);
          return taskLine(task, input, { contract: 'DiscoveryWavePlanner', plans: [{
            source_id: source.source_id, channel_id: source.channel_id, query: 'piano cover', target_form_role: 'standalone_product',
          }] });
        }
        if (task === 'main-purchase-entry') {
          assert.equal(input.reverse_receipts[0].terms[0].monthly_searches, 220);
          return taskLine(task, input, { contract: 'MainPurchaseEntrySelector', entry_scope: 'direct', main_entries: ['piano cover'],
            excluded_brand_terms: [], long_tail_opportunistic_terms: [], evidence_refs: [input.reverse_receipts[0].receipt_ref] });
        }
        if (task === 'luna-triage' && input.wave_id) return gate0Receipt(input.wave_id, input.candidates, 0.8);
        if (task === 'luna-triage') {
          const candidates = input.listings.map((row, i) => ({ ...row, candidate_id: row.asin, tile_index: i + 1 }));
          const requests = buildStage1DecisionsRequests({ candidates, targetSpec: input.target_spec, contactSheetDataUrl: images[0] });
          const answers = requests.map(request => ({ decisions: request.questions.map(q => q.id.startsWith('visual_peer_')
            ? { id: q.id, type: 'choice', value: 'exact_peer' } : { id: q.id, type: 'predicate', probability: 0 }) }));
          const receipt = { status: 'ready', content_status: 'usable', triage: parseStage1DecisionsResponses(candidates, answers, { requests }),
            receipts: requests.map(r => ({ status: 'completed', content_status: 'usable', logical_request_id: workflowLogicalRequestId(task, input, r) })) };
          return { input, receipt, sheet_images: images, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
        }
        if (task === 'spec-matcher-pack') return taskLine(task, input, { schema_version: 1, contract: 'SpecMatcherPack',
          matches: input.peers.map(p => ({ asin: p.asin, scope: p.scope, buyer_task: input.buyer_task, verdict: 'exact_match',
            comparable_for_q31: true, reason: 'Same adult piano cover.', evidence_refs: p.evidence_refs })) });
        if (task === 'market-observation') return taskLine(task, input, { schema_version: 1, contract: 'MarketObservationJudge',
          form_id: input.form_id, market_summary_zh: '同款琴罩稳定价。', peer_observations: input.peers.map(p => ({
            asin: p.asin, mandatory_facts: {}, qualitative_judgment: { bucket: 'primary_comparable', include_in_primary_band: true,
              keep_in_observation_bar: false, reason_zh: '有历史价格。' },
          })) });
        if (task === 'luna-1688-rank') {
          const requests = build1688SearchRankingDecisionsRequests({ offers: input.offers, targetSpec: input.target_spec });
          assert.ok(requests.every(r => r.questions.every(q => !q.id.startsWith('offer1688_mold_') && !q.id.startsWith('offer1688_supplier_'))));
          return { input, receipt: { status: 'ready', shortlist_to_open: input.offers } };
        }
        if (task === '1688-vision') {
          const { request } = prepareWorkflowTaskRequest(task, input);
          assert.ok(request.input.some(message => message.content.some(part => part.type === 'input_image')));
          return taskLine(task, input, { output: { ...inspected.receipt.result.output, component_gaps: ['buckles'],
            wangwang_questions: ['是否包含卡扣？'] } });
        }
        if (task === 'reservoir-curator') {
          assert.equal(input.leads.length, 3);
          assert.ok(input.leads.every(row => row.needs_terra_gate0_confirmation && row.needs_review && row.review_reasons.length));
          return taskLine(task, input, { contract: 'ReservoirCurator', items: input.leads.map((lead, i) => ({
            lead_id: lead.lead_id, canonical_label: lead.title, synonym_cluster_key: 'form-' + i,
            gate0_disposition: ['allowed', 'prohibited', 'deferred'][i],
            gate0_reason: ['成年乐手使用的三角钢琴罩', '来源确认适用八岁儿童', '一次性节庆消耗品'][i],
            buyer_task: 'Protect an adult instrument', saleable_components: ['fitted fabric cover'],
            contains_wood_or_bamboo: 'no', contains_magnet: 'yes', fba_rate_card_family: 'standard', search_term_hints: ['piano cover'],
            potential_rank: i + 1, promotion_track: 'track_c_steady_sample', potential_rationale_zh: '合成实查',
          })) });
        }
        return null;
      },
    };
    try {
      const run = await runSelectionAgentLoop({ store, batchId: 'native-store', asOfDate: day, profile: loadR59Profile(),
        specBaseDir: dir, receiptStoreDir: dir, reportDir: join(dir, 'report'), limit: 1, maxWaves: 1, providers: provider });
      const searchPages = calls.filter(([tool, params]) => tool === 'asin_list' && params.keyword === 'piano cover');
      assert.deepEqual(searchPages.map(([, params]) => params), [0, 1].map(cursor => ({
        marketplace: 'US', keyword: 'piano cover', orderField: 'total_units', desc: true, page: { cursor, size: 100 },
      })));
      assert.deepEqual(tasks.slice(0, 3), ['discovery-wave-planner', 'luna-triage', 'reservoir-curator'], JSON.stringify(run.checkpoint));
      assert.deepEqual(new Set(tasks), new Set(['discovery-wave-planner', 'luna-triage', 'reservoir-curator', 'main-purchase-entry',
        'spec-matcher-pack', 'market-observation', 'luna-1688-rank', '1688-vision']), JSON.stringify({ tasks, checkpoint: run.checkpoint }));
      assert.deepEqual(calls.filter(([tool]) => tool === 'product_research').map(([, p]) => p.page), [1, 2]);
      const rows = store.db.prepare('SELECT * FROM reservoir_items').all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].canonical_label, products[0].title);
      assert.equal(JSON.parse(rows[0].curator_hints_json).contains_magnet, true);
      assert.deepEqual(JSON.parse(rows[0].curator_hints_json).search_term_hints, ['piano cover']);
      assert.equal(rows[0].embedding.byteLength, 8);
      const card = JSON.parse(store.db.prepare('SELECT entry_json FROM selection_run_cards WHERE reservoir_id=?').get(rows[0].reservoir_id).entry_json);
      const vision = card.quotes_1688[0].vision_receipt.receipt.result.output;
      assert.deepEqual([vision.component_gaps, vision.wangwang_questions], [['buckles'], ['是否包含卡扣？']]);
      assert.deepEqual(store.db.prepare('SELECT disposition,length(embedding) AS bytes FROM raw_leads ORDER BY lead_id').all()
        .map(row => [row.disposition, row.bytes]), [['product', 8], ['context', 8], ['context', 8]]);
      const status = await runCliMem(['status', '--db', path, '--discovery-radar']);
      assert.equal(status.code, 0, status.stderr);
      const radar = JSON.parse(status.stdout).discovery_radar;
      assert.equal(radar.channel_yield_summary.find(row => row.channel_id === 'ss_boutique_storefront_mining').queries[0].hits, 3);
      assert.equal(radar.existing_reservoir_catalog[0].canonical_label, products[0].title);
      assert.deepEqual(radar, store.reservoir.discoveryContext());
    } finally { store.close(); }
  });
});

test('a finalist with no return receipt fetches the exact leaf and uses its department once if the leaf has no rate', async () => {
  for (const status of ['rate', 'NO_DATA', 'missing-ratios', 'department-no-data']) {
    await withTempDirAsync('native-return-', async dir => {
      const store = openSelectionStore(':memory:');
      try {
        const id = 'kit-' + status;
        const entry = investigation(store, dir, id);
        entry.raw_receipt_files = entry.raw_receipt_files.filter(file => !file.startsWith('category-demand-'));
        storeLead(store, id);
        const requests = [];
        let step5Rate;
        const run = await runSelectionAgentLoop({ store, batchId: id, limit: 1, maxWaves: 0, asOfDate: day,
          profile: loadR59Profile(), specBaseDir: dir, receiptStoreDir: dir, reportDir: join(dir, 'report'),
          testHooks: { allowTestDoubleReceipt: true }, manifest: { investigations: { [id]: entry } }, providers: {
            supports: (provider, tool) => provider === 'sellersprite' && tool === 'category_demand_report',
            callTool(tool, params) {
              assert.equal(tool, 'category_demand_report');
              requests.push(params);
              if (params.categoryId === '100000') {
                if (status === 'department-no-data') return { dataStatus: 'NO_DATA', ratioComparison: { avgReturnRatio: 0 } };
                return { dataStatus: 'OK', nodePath: 'Office Products', ratioComparison: { returnRatio: 9, avgReturnRatio: 4 } };
              }
              const leaf = status === 'NO_DATA' ? { dataStatus: status, nodePath: null, ratioComparison: null } : {
                dataStatus: 'OK', nodePath: 'Office Products > Storage',
                ...(status === 'rate' && { ratioComparison: { returnRatio: 2, avgReturnRatio: 8 } }),
              };
              return { content: [], structuredContent: leaf };
            },
            step5({ form, candidate }) {
              step5Rate = candidate.selection_checks.category_return_source;
              return deepReceipts(form);
            },
            review: ({ form, candidate }) => reviewed(form, dir, candidate.screening.reference_price_usd.target_variant_asin, 'included', { candidate }),
          } });
        const expected = status === 'rate' ? ['100000:111111'] : ['100000:111111', '100000'];
        assert.deepEqual(requests, expected.map(categoryId => ({ marketplace: 'US', categoryId, days: 365 })));
        if (status === 'department-no-data') {
          assert.equal(run.checkpoint?.wait_reason, 'wait_category_return');
          assert.equal(step5Rate, undefined);
          return;
        }
        assert.equal(run.status, 'complete', JSON.stringify(run.checkpoint));
        assert.equal(step5Rate.value, status === 'rate' ? 0.02 : 0.04);
        assert.equal(step5Rate.source_node, status === 'rate' ? '111111' : '100000');
        assert.equal(step5Rate.target_leaf_node, '111111');
        const saved = JSON.parse(store.db.prepare('SELECT entry_json FROM selection_run_cards WHERE batch_id=?').get(id).entry_json);
        assert.ok(saved.raw_receipt_files.includes(step5Rate.source_id));
        if (status !== 'rate') assert.ok(saved.raw_receipt_files.includes(step5Rate.missing_leaf_receipt));
      } finally { store.close(); }
    });
  }
});

test('a cached keyword page leaves every supported discovery direction available without repeat connector calls', async () => {
  const store = openSelectionStore(':memory:');
  const calls = [];
  const seller = 'SYNTH-WARM';
  const sales = [0, 1].map(i => ({ asin: 'B0WARM000' + i, parentAsin: 'B0POLD000' + i,
    sellerId: seller, title: 'Instrument cover ' + i, price: 70, rating: 3.8, age_days: 210, monthlySales: i, monthlyRevenue: i * 70 }));
  const callTool = (tool, params) => {
    calls.push(tool);
    const page = { hasMore: false };
    if (tool === 'keyword_research') return { items: [{ keyword: 'instrument cover', avgPrice: 70 }], page };
    if (tool === 'asin_list' || tool === 'product_research') return { items: sales, page };
    if (tool === 'read_ranking') return { items: [{ title: '琴罩', ranking_kind: params.ranking_kind }], page };
    if (tool === 'search') return { results: [{ title: 'My instrument collects dust', url: 'https://www.reddit.com/r/piano/' }], page };
    assert.fail(tool);
  };
  try {
    const lookup = spec => executeProviderLookup(store, spec, callTool);
    await lookup({ provider: 'sellersprite', tool_name: 'keyword_research', params: { marketplace: 'US' },
      account_scope: 'synthetic', marketplace: 'US', observation_cutoff_date: day });
    const collect = () => collectDiscoverySources(store, { lookup, asOfDate: day, waveId: 'warm' }, null, '.', {
      connected: true, accountScope: 'synthetic',
    });
    const wave = await collect();
    for (const channel of ['keyword_library', 'ss_boutique_storefront_mining', 'ss_supply_gap_low_rating', '1688_rising_potential_lists', 'reddit']) {
      assert.ok(wave.sources.some(row => row.channel_id === channel), channel);
    }
    assert.equal(calls.filter(tool => tool === 'keyword_research').length, 1);
    const requests = calls.length;
    await collect();
    assert.equal(calls.length, requests);
  } finally { store.close(); }
});

test('mixed ASIN results stay individual and an incomplete same-seller catalog stays pending', async () => {
  await withTempDirAsync('partial-store-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const mixed = Array.from({ length: 4 }, (_, i) => ({ title: 'Listing ' + i, asin: 'B0STORE00' + i,
        sellerId: 'seller' + i, parentAsin: 'B0PAREN00' + i }));
      const receipts = [waveReceipt(dir, 'singles', 'asin_list', {}, { items: mixed, page: { hasMore: false } }),
        waveReceipt(dir, 'partial', 'product_research', { includeSellers: 'one-seller', page: 1 },
          { items: mixed.slice(0, 2).map(row => ({ ...row, sellerId: 'one-seller' })), page: { hasMore: true } })];
      const sources = receipts.map((ref, i) => ({ source_id: ref.attempt_id, receipt_ref: ref.attempt_id,
        provider: 'sellersprite', channel_id: i ? 'ss_whitehat_launchpad_storefront' : 'ss_boutique_storefront_mining',
        kind: 'storefront', value: i ? 'one-seller' : 'mixed sellers' }));
      let seeds;
      await runSelectionAgentLoop({ store, batchId: 'partial', asOfDate: day, maxWaves: 1, limit: 1,
        profile: loadR59Profile(), specBaseDir: dir, reportDir: join(dir, 'report'),
        manifest: { waves: [{ wave_id: 'shops', sources, discovery_source_receipts: receipts }] },
        providers: { plan(input) { seeds = input.sources; return planWave(input); } } });
      assert.deepEqual(seeds.filter(s => s.channel_id === 'ss_product_listing').map(s => s.value), mixed.map(r => r.title));
      const shop = seeds.find(s => s.kind === 'storefront');
      assert.equal(shop.observation_status, '待核');
      assert.equal(shop.observation.observed_parents, 2);
      assert.equal(shop.observation.parent_count, null);
    } finally { store.close(); }
  });
});

test('companion discovery extracts a brand-free buying query and attributes each returned product to its supported channel', async () => {
  await withTempDirAsync('companion-row-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const value = 'Acme case for booster box', query = 'case for booster box';
      const seed = waveReceipt(dir, 'words', 'keyword_research', {}, { items: [{ keyword: value, avgPrice: 65, third_party_brands: ['Acme'] }] });
      const market = waveReceipt(dir, 'rows', 'asin_list', { keyword: query }, { items: [
        { asin: 'B0WORD0001', title: 'Storage case for booster box', price: 45 },
        { asin: 'B0WORD0002', title: 'Titanium frying pan', price: 65 }], page: { hasMore: false } });
      const channel = 'flagship_companion_accessories';
      const source = { source_id: 'words', value, receipt_ref: seed.attempt_id, kind: 'query_table', provider: 'sellersprite',
        third_party_brands: ['Acme'], channel_id: channel };
      let observed;
      const run = await runSelectionAgentLoop({ store, batchId: 'accessory', asOfDate: day, maxWaves: 1, limit: 1,
        profile: loadR59Profile(), specBaseDir: dir, reportDir: join(dir, 'report'), manifest: { waves: [{
          wave_id: 'accessories', sources: [source], discovery_source_receipts: [seed, market],
          channel_results: [{ source_id: 'words', query, attempt_id: market.attempt_id }],
        }] }, providers: { plan(input) { return taskLine('discovery-wave-planner', input, { contract: 'DiscoveryWavePlanner',
          plans: [{ source_id: 'words', channel_id: channel, query, target_form_role: 'companion_accessory' }] }); },
          gate0(rows) { observed = rows; return gate0Receipt('accessories', rows); }, curate: curated } });
      assert.deepEqual(observed?.map(r => [r.source_channel, r.source_attempt_id]), [[channel, 'words'], ['ss_product_listing', 'rows']],
        JSON.stringify(run.checkpoint));
      const yieldRow = store.reservoir.discoveryContext().channel_yield_summary.find(c => c.channel_id === channel);
      assert.deepEqual(yieldRow.queries, [{ query, hits: 1, observed_rows: 2 }]);
    } finally { store.close(); }
  });
});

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
      const signed = store.db.prepare("SELECT subject FROM selection_wave_artifacts WHERE step='channel_intake' AND json_extract(artifact_json,'$.status')='verified'").all();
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
      let candidates, neighbors;
      const wave = { wave_id: 'trends', sources, discovery_source_receipts: receipts, channel_results: results };
      await runSelectionAgentLoop({ store, batchId: 'trends', asOfDate: day, maxWaves: 1, limit: 1,
        profile: loadR59Profile(), specBaseDir: dir, reportDir: join(dir, 'report'), manifest: { waves: [wave] },
        providers: { plan: planWave, embed: async () => new Float32Array([0.6, 0.8]),
          curate(input) { neighbors = input.leads[0].semantic_neighbors; return curated(input); },
          gate0(rows) { candidates = rows; return gate0Receipt('trends', rows); } } });
      assert.deepEqual(candidates?.map(row => [row.lead_id, row.title, row.source_attempt_id]), [[asin, 'Wood stand 0', 'origin-0']]);
      assert.deepEqual(candidates[0].metadata.amazon_searches.map(row => row.attempt_id), ['market-0', 'market-1']);
      assert.deepEqual(candidates[0].metadata.source_refs.map(row => row.source_attempt_id), ['origin-0', 'origin-1']);
      const saved = store.db.prepare('SELECT lead_id,metadata_json,length(embedding) AS bytes FROM raw_leads').all();
      assert.ok(saved.every(row => row.bytes === 8));
      assert.ok(neighbors.some(row => row.channel === 'ss_product_listing' && row.cosine > 0.999));
      assert.equal(saved.length, 4);
      const [hit] = JSON.parse(store.db.prepare('SELECT merge_provenance_json FROM reservoir_items').get().merge_provenance_json);
      assert.equal(hit.link_role, 'primary_discovery');
      assert.deepEqual(hit.evidence_links.map(link => link.link_role).sort(), ['corroboration', 'station_verification', 'station_verification']);
      const metadata = JSON.parse(saved.find(row => row.lead_id === asin).metadata_json);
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
      assert.equal(initial.checkpoint.step_id, 'Stage1Decisions', JSON.stringify(initial));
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
      assert.deepEqual(charged, ['plan', 'gate0', 'curator']); // The native collector reused the second original.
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
      assert.equal(resumed.checkpoint.step_id, 'Stage1Decisions', JSON.stringify(resumed));
      const progress = store.db.prepare('SELECT channel_outcomes_json FROM discovery_waves WHERE wave_id=?').get(wave.wave_id);
      assert.deepEqual(JSON.parse(progress.channel_outcomes_json).next_action, { step: 'Stage1Decisions', subject: null });
    } finally { store.close(); }
  });
});
