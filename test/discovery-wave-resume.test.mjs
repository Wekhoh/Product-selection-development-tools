import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openSelectionStore } from '../src/store.mjs';
import { runSelectionAgentLoop } from '../src/selection-agent-loop.mjs';
import { selectionRunStatus } from '../src/cli/selection-run.mjs';
import { collectDiscoverySources } from '../src/selection-loop-intake.mjs';
import { executeProviderLookup } from '../src/provider-lookups.mjs';
import { prepare1688BrowserAction } from '../src/sourcing-browser.mjs';
import { build1688SearchRankingDecisionsRequests, buildStage1DecisionsRequests, parseStage1DecisionsResponses, prepareWorkflowTaskRequest } from '../src/openai/workflow-tasks.mjs';
import { workflowLogicalRequestId } from '../src/openai/idempotent-executor.mjs';
import { canonicalJson, sha256Hex } from '../src/utils/objects.mjs';
import { completedInvestigation, day, deepReceipts, investigation, physical, reviewed, storeLead, taskLine, withMemoryStore } from './helpers/card-receipts.mjs';
import { bindQuoteEvidence } from './helpers/selection-evidence.mjs';
import { loadR59Profile, makeDatedKeepaReceipt, makePeerPngDataUri, runCliMem, TINY_PNG_DATA_URI, withTempDirAsync } from './helpers/test-fixtures.mjs';

function oneWave(dir, batchId) {
  return {
    batchId,
    asOfDate: day,
    limit: 1,
    maxWaves: 1,
    profile: loadR59Profile(),
    specBaseDir: dir,
    reportDir: join(dir, 'report'),
  };
}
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
  await withMemoryStore('empty-wave-', async (store, dir) => {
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

test('paid VisionInspector v4 and v5 requests replay byte for byte after adding freight classes', () => {
  const prepared = prepareWorkflowTaskRequest('1688-vision', { offer_id: 'kit', target_spec: 'fixture', images: [TINY_PNG_DATA_URI] });
  const old = prepared.archivedRequests.map(build => build(prepared.input));
  const digest = v => sha256Hex(canonicalJson(old.find(r => r.text.format.name === 'vision_inspector_1688_v' + v)));
  assert.equal(digest(4), 'ac8bc7b3238a3a19b95abb3280e9a622baee2f55f0c79eaa38bbde09fa5c39bc');
  assert.equal(digest(5), 'ae925d3bdd65477e9959c7f77c62993c709b4e5d112493481863246c791739c4');
  assert.ok(prepared.request.text.format.schema.properties.kaiqi_product_classes.items.enum.includes('steel_or_aluminum'));
});

test('listing discovery and purchase receipts can replay their former direction while new inputs use direction one', () => {
  const listing = 'ss_product_listing';
  const wave_id = 'historical-listings';
  const planner = prepareWorkflowTaskRequest('discovery-wave-planner', { wave_id,
    channel_yield_summary: [{ channel_id: listing, direction: 1 }],
    sources: [{ source_id: 'source', channel_id: listing, provider: 'sellersprite', receipt_ref: 'listing',
      kind: 'product_listing', value: 'Fitted cover' }] });
  const curator = prepareWorkflowTaskRequest('reservoir-curator', { wave_id,
    leads: [{ lead_id: 'source', title: 'Fitted cover', source_channel: listing, gate0_status: 'allowed' }] });
  const evidence = request => JSON.parse(request.input.find(item => item.role === 'user').content[0].text);
  const direction = data => data.leads[0][data.lead_fields.indexOf('primary_direction')];
  const archived = prepared => prepared.archivedRequests.map(build => evidence(build(prepared.input)));
  assert.equal(evidence(planner.request).sources[0].direction, 1);
  assert.equal(direction(evidence(curator.request)), 1);
  assert.ok(archived(planner).some(data => data.sources[0].direction === 2 && data.channel_yield_summary?.[0].direction === 2));
  assert.ok(archived(curator).some(data => data.lead_fields && direction(data) === 2));
  const purchase = prepareWorkflowTaskRequest('main-purchase-entry', { form_id: 'cover', source_channel: listing,
    reverse_receipts: [{ provider: 'sellersprite', receipt_ref: 'traffic', terms: [{ query: 'piano cover' }] }],
    market_search_context: { suggestions: ['instrument cover'] } });
  assert.equal(evidence(purchase.request).direction, 1);
  assert.ok(archived(purchase).some(data => data.channel_id === listing && data.direction === 2 && !data.market_search_context));
});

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
    let purchase, rankedTarget, detailTarget, visionHeader;
    const { vision_receipt: inspected, ...observedQuote } = investigation(store, dir, 'sample-kit').quotes_1688[0];
    observedQuote.ui_readback = { ...observedQuote.ui_readback, applied_sku_quantities: [{ sku_id: 'kit', ordered_qty: 100 }] };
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
        if (tool === 'search_offers') return { target_spec: { ...params.target_spec, visual_reference: 'Cover with two buckles' },
          sheet_images: [TINY_PNG_DATA_URI], offers: [
          { offer_id: 'other-version', title: 'Synthetic piano cover', price_cny: 10, moq: 1 },
          { offer_id: observedQuote.offer_id, title: 'Synthetic fitted piano cover', price_cny: 12, moq: 1 },
        ] };
        if (tool === 'inspect_factory_offer') {
          assert.equal(params.offer_id, observedQuote.offer_id);
          detailTarget = params.target_spec;
          const { form_id, spec_version, spec_sha256 } = detailTarget;
          return { ...observedQuote, vision_input: { ...inspected.input, form_id, spec_version, spec_sha256,
            target_spec: { form_id, spec_version, spec_sha256 } } };
        }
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
      screeningDecision({ kind, choices, sheet_images, target_spec }) {
        assert.equal(kind, 'factory_offer');
        assert.equal(sheet_images[0], TINY_PNG_DATA_URI);
        assert.equal(target_spec.visual_reference, 'Cover with two buckles');
        assert.equal(target_spec.target_child_asin, products[0].asin);
        assert.deepEqual(target_spec.target_images, [TINY_PNG_DATA_URI]);
        return { offer_id: choices.find(row => row.title.includes('fitted')).offer_id };
      },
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
          return taskLine(task, input, { contract: 'DiscoveryWavePlanner', plans: ['piano cover', 'party pack'].map(query => ({
            source_id: source.source_id, channel_id: source.channel_id, query, target_form_role: 'standalone_product',
          })) });
        }
        if (task === 'main-purchase-entry') {
          assert.equal(input.reverse_receipts[0].terms[0].monthly_searches, 220);
          purchase = prepareWorkflowTaskRequest(task, input);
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
            comparable_for_q31: true, contains_wood_or_bamboo: 'no', contains_magnet: 'yes', reason: 'Same adult piano cover.', evidence_refs: p.evidence_refs })) });
        if (task === 'market-observation') return taskLine(task, input, { schema_version: 1, contract: 'MarketObservationJudge',
          form_id: input.form_id, market_summary_zh: '同款琴罩稳定价。', peer_observations: input.peers.map(p => ({
            asin: p.asin, mandatory_facts: {}, qualitative_judgment: { bucket: 'primary_comparable', include_in_primary_band: true,
              keep_in_observation_bar: false, reason_zh: '有历史价格。' },
          })) });
        if (task === 'luna-1688-rank') {
          const requests = build1688SearchRankingDecisionsRequests({ offers: input.offers, targetSpec: input.target_spec });
          rankedTarget = requests[0].input[0].content.find(part => part.type === 'input_json').data.target_spec;
          assert.ok(requests.every(r => r.questions.every(q => !q.id.startsWith('offer1688_mold_') && !q.id.startsWith('offer1688_supplier_'))));
          const [first, fitted] = input.offers;
          return { input, receipt: { status: 'ready', target_scope: input.target_spec, shortlist_to_open: [first],
            ranked_offers: [first, { ...fitted, action: 'eligible_to_open' }] } };
        }
        if (task === '1688-vision') {
          const { request } = prepareWorkflowTaskRequest(task, input);
          visionHeader = JSON.parse(request.input.find(message => message.role === 'user').content[0].text);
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
      const evidence = request => JSON.parse(request.input.find(part => part.role === 'user').content[0].text);
      assert.deepEqual(evidence(purchase.request).market_search_context,
        { target_title: products[0].title, suggestions: ['piano cover'] });
      const prior = purchase.archivedRequests.map(build => build(purchase.input))
        .find(request => request.text.format.name === 'main_purchase_entry_v3');
      assert.equal(evidence(prior).market_search_context, undefined);
      const searchPages = calls.filter(([tool, params]) => tool === 'asin_list' && params.keyword === 'piano cover');
      assert.deepEqual(searchPages.map(([, params]) => params), [0, 1].map(cursor => ({
        marketplace: 'US', keyword: 'piano cover', orderField: 'total_units', desc: true, page: { cursor, size: 100 },
      })));
      assert.deepEqual(tasks.slice(0, 3), ['discovery-wave-planner', 'luna-triage', 'reservoir-curator'], JSON.stringify(run.checkpoint));
      assert.deepEqual(new Set(tasks), new Set(['discovery-wave-planner', 'luna-triage', 'reservoir-curator', 'main-purchase-entry',
        'spec-matcher-pack', 'market-observation', 'luna-1688-rank', '1688-vision']), JSON.stringify({ tasks, checkpoint: run.checkpoint }));
      assert.deepEqual(calls.filter(([tool]) => tool === 'product_research').map(([, p]) => p.page), [1, 2]);
      const wave = store.db.prepare('SELECT channel_outcomes_json,planned_queries_json FROM discovery_waves').get();
      const { directions, intake_counts: counts, source_access } = JSON.parse(wave.channel_outcomes_json);
      assert.equal(source_access[4], 'available');
      assert.equal(directions['2'], 'has_leads');
      assert.deepEqual([counts[2].plans, counts[2].intake_receipts, counts[2].unique_leads, counts[2].new_items], [2, 1, 3, 1]);
      assert.deepEqual([counts[4].source_rows, counts[4].plans, counts[4].intake_receipts], [1, 0, 0]);
      assert.equal(JSON.parse(wave.planned_queries_json).length, 2);
      assert.equal(store.db.prepare("SELECT count(*) n FROM selection_wave_artifacts WHERE step='channel_intake'").get().n, 1);
      const { input } = JSON.parse(store.db.prepare("SELECT artifact_json FROM selection_wave_artifacts WHERE step='curator_input'").get().artifact_json);
      assert.ok(input.leads.every(lead => !lead.metadata?.amazon_searches && lead.semantic_origins.every(origin => !origin.query)));
      const rows = store.db.prepare('SELECT * FROM reservoir_items').all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].canonical_label, products[0].title);
      assert.equal(JSON.parse(rows[0].curator_hints_json).contains_magnet, true);
      assert.deepEqual(JSON.parse(rows[0].curator_hints_json).search_term_hints, ['piano cover']);
      assert.equal(rows[0].embedding.byteLength, 8);
      const card = JSON.parse(store.db.prepare('SELECT entry_json FROM selection_run_cards WHERE reservoir_id=?').get(rows[0].reservoir_id).entry_json);
      const matched = store.getCandidateForm(rows[0].form_id);
      assert.deepEqual([matched.contains_wood_or_bamboo, matched.contains_magnet], [0, 1]);
      const vision = card.quotes_1688[0].vision_receipt.receipt.result.output;
      assert.deepEqual(rankedTarget, card.offer_rank_input.target_spec);
      assert.deepEqual(detailTarget, rankedTarget);
      assert.deepEqual(visionHeader.target_spec, rankedTarget);
      assert.deepEqual(visionHeader.listing_attributes, inspected.input.listing_attributes);
      assert.deepEqual([vision.component_gaps, vision.wangwang_questions], [['buckles'], ['是否包含卡扣？']]);
      assert.deepEqual(store.db.prepare('SELECT disposition,length(embedding) AS bytes FROM raw_leads ORDER BY lead_id').all()
        .map(row => [row.disposition, row.bytes]), [['product', 8], ['context', 8], ['context', 8]]);
      const status = await runCliMem(['status', '--db', path, '--discovery-radar']);
      assert.equal(status.code, 0, status.stderr);
      const { discovery_radar: radar, investigation_history: history } = JSON.parse(status.stdout);
      assert.deepEqual(history.map(row => row.reservoir_id), [rows[0].reservoir_id]);
      assert.equal(history[0].canonical_label, products[0].title);
      assert.deepEqual(radar.channel_yield_summary.find(row => row.channel_id === 'ss_boutique_storefront_mining').queries,
        [{ query: '店铺目录', hits: 3, observed_rows: 3 }]);
      assert.equal(radar.existing_reservoir_catalog[0].canonical_label, products[0].title);
      assert.deepEqual(radar, store.reservoir.discoveryContext());
    } finally { store.close(); }
  });
});

test('a follow-up supplier choice retains the assessed gap and the original kit without reoffering the checked link', async () => {
  await withMemoryStore('supplier-evidence-', async (store, dir) => {
    const id = 'dowel-kit';
    const asin = 'B0SYNPEER1';
    const entry = investigation(store, dir, id, { formOverrides: { target_child_asin: asin, grade_or_material: 'aluminium' } });
    const form = store.getCandidateForm(id);
    storeLead(store, id);
    const first = bindQuoteEvidence(entry.quotes_1688[0], form, { baseDir: dir, verdict: 'unknown', gaps: ['plate'] });
    entry.quotes_1688 = [first];
    const scope = { form_id: id, spec_version: form.spec_version, spec_sha256: form.spec_sha256 };
    entry.offer_rank_receipt = { target_scope: scope, shortlist_to_open: [{ offer_id: first.offer_id }],
      ranked_offers: [{ offer_id: 'alternate', action: 'eligible_to_open' }] };
    entry.offer_rank_input = { target_spec: { ...scope, saleable_components: ['plate'] }, sheet_images: ['kit.png'] };
    const main = { asin, file: 'kit.png', sha256: sha256Hex(Buffer.from(TINY_PNG_DATA_URI.split(',')[1], 'base64')) };
    const back = makePeerPngDataUri(4);
    entry.target_variant_main_image = main;
    entry.target_images = [main, back, { ...main, asin: 'B0OTHERKIT', file: 'foreign.png' }];
    let question;
    const run = await runSelectionAgentLoop({ store, batchId: id, asOfDate: day, profile: loadR59Profile(), maxWaves: 0,
      specBaseDir: dir, receiptStoreDir: dir, reportDir: join(dir, 'report'), testHooks: { allowTestDoubleReceipt: true },
      manifest: { investigations: { [id]: entry } }, providers: { screeningDecision(q) { question = q; } } });
    assert.equal(question?.kind, 'factory_offer', JSON.stringify(run.checkpoint));
    assert.deepEqual(question.choices.map(offer => offer.offer_id), ['alternate']);
    assert.deepEqual(question.target_spec.saleable_components, ['plate']);
    assert.equal(question.target_spec.grade_or_material, 'aluminium');
    assert.deepEqual(question.target_spec.target_images, [TINY_PNG_DATA_URI, back]);
    assert.deepEqual(question.sheet_images, [TINY_PNG_DATA_URI]);
    const [checked] = question.checked_quotes;
    assert.equal(checked.offer_id, first.offer_id);
    assert.equal(checked.quote_status, 'pending');
    assert.deepEqual(checked.vision_inspection.component_gaps, ['plate']);
  });
});

test('a finalist with no return receipt fetches the exact leaf and uses its department once if the leaf has no rate', async () => {
  for (const status of ['rate', 'NO_DATA', 'missing-ratios', 'department-no-data']) {
    await withMemoryStore('native-return-', async (store, dir) => {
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
    });
  }
});

test('a single seller’s scoped first page needs no second lookup to count a standalone ASIN', async t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  const seller = 'SYNTH-STANDALONE', sellerName = 'Workshop Supplies';
  let calls = 0;
  const lookup = spec => executeProviderLookup(store, spec, (tool, params) => {
    calls++;
    assert.equal(tool, 'asin_list');
    assert.deepEqual(params.sellerInclude, [sellerName]);
    assert.equal(params.launchDateTo, day);
    assert.equal(params.price, undefined);
    return { items: [{ asin: 'B0SINGLE01', sellerId: seller, sellerName, title: 'Single cover', monthlySales: 4, monthlyRevenue: 140 }],
      page: { hasMore: false } };
  });
  const wave = await collectDiscoverySources(store, { lookup, waveId: 'standalone', asOfDate: day }, [{
    channel_id: 'ss_boutique_storefront_reverse', provider: 'sellersprite', tool_name: 'asin_list', account_scope: 'synthetic',
    params: { marketplace: 'US', sellerInclude: [sellerName], page: { cursor: 0, size: 100 } },
  }], '.');
  assert.equal(calls, 1);
  assert.equal(wave.sources.length, 1);
  assert.equal(wave.sources[0].seller_id, seller);
  assert.deepEqual(wave.sources[0].catalog_receipts, [wave.sources[0].receipt_ref]);
  assert.equal(wave.source_access[4], 'outside_scope');
});

test('a cached keyword page leaves every supported discovery direction available without repeat connector calls', async () => {
  const store = openSelectionStore(':memory:');
  const calls = [];
  const seller = 'SYNTH-WARM';
  const sales = [0, 1].map(i => ({ asin: 'B0WARM000' + i,
    sellerId: seller, sellerName: 'Workshop Supplies', title: 'Instrument cover ' + i, price: 70, rating: 3.8, age_days: 210, monthlySales: i, monthlyRevenue: i * 70 }));
  const callTool = (tool, params) => {
    calls.push(tool);
    const page = { hasMore: false };
    if (tool === 'keyword_research') return { items: [{ keyword: 'instrument cover', avgPrice: 70 }], page };
    if (tool === 'asin_list') {
      if (params.sellerInclude) assert.deepEqual(params.sellerInclude, ['Workshop Supplies']);
      if (!params.rating) assert.equal(params.launchDateTo, day);
      assert.ok(params.includeFields.includes('sku'));
      assert.equal(params.orderField, 'total_units');
      assert.equal(params.desc, true);
      assert.equal(params.order, undefined);
      assert.equal(params.sort, undefined);
      if (params.rating) {
        assert.deepEqual(params.rating, { min: 3.2, max: 4.1 });
        assert.deepEqual(params.price, { min: 29.99 });
      } else assert.equal(params.minRating, undefined);
      return { items: sales, page };
    }
    if (tool === 'product_research') return { items: sales, page };
    if (tool === 'read_ranking') return { items: [{ title: '琴罩', ranking_kind: params.ranking_kind }], page };
    if (tool === 'search') {
      assert.equal(params.query, 'site:reddit.com "I wish there was"');
      assert.deepEqual(params.includeDomains, ['reddit.com']);
      return { results: [{ title: 'My instrument collects dust', url: 'https://www.reddit.com/r/piano/' }], page };
    }
    assert.fail(tool);
  };
  try {
    const lookup = spec => executeProviderLookup(store, spec, callTool);
    await lookup({ provider: 'sellersprite', tool_name: 'keyword_research', params: { marketplace: 'US' },
      account_scope: 'synthetic', marketplace: 'US', observation_cutoff_date: day });
    const collect = supports => collectDiscoverySources(store, { lookup, asOfDate: day, waveId: 'warm' }, null, '.', {
      connected: true, accountScope: 'synthetic', supports,
    });
    const limited = await collect(provider => provider !== '1688_browser');
    assert.equal(limited.source_access[4], 'unsupported');
    const wave = await collect();
    assert.equal(wave.source_access[4], 'available');
    assert.ok(wave.sources.some(row => row.channel_id === 'ss_product_listing'));
    const reverse = wave.sources.find(row => row.kind === 'storefront');
    const scoped = JSON.parse(store.getAttempt(reverse.receipt_ref).normalized_params_json);
    assert.deepEqual(scoped.sellerinclude, ['Workshop Supplies']);
    assert.equal(reverse.seller_id, seller);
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
  await withMemoryStore('partial-store-', async (store, dir) => {
    const mixed = Array.from({ length: 4 }, (_, i) => ({ title: 'Listing ' + i, asin: 'B0STORE00' + i,
      sellerId: 'seller' + i, parentAsin: 'B0PAREN00' + i }));
    const receipts = [waveReceipt(dir, 'singles', 'asin_list', {}, { items: mixed, page: { hasMore: false } }),
      waveReceipt(dir, 'partial', 'product_research', { includeSellers: 'one-seller', page: 1 },
        { items: mixed.slice(0, 2).map(row => ({ ...row, sellerId: 'one-seller' })), page: { hasMore: true } })];
    const sources = receipts.map((ref, i) => ({ source_id: ref.attempt_id, receipt_ref: ref.attempt_id,
      provider: 'sellersprite', channel_id: i ? 'ss_whitehat_launchpad_storefront' : 'ss_boutique_storefront_mining',
      kind: 'storefront', value: i ? 'one-seller' : 'mixed sellers' }));
    let seeds;
    await runSelectionAgentLoop({ store, ...oneWave(dir, 'partial'),
      manifest: { waves: [{ wave_id: 'shops', sources, discovery_source_receipts: receipts }] },
      providers: { plan(input) { seeds = input.sources; return planWave(input); } } });
    assert.deepEqual(seeds.filter(s => s.channel_id === 'ss_product_listing').map(s => s.value), mixed.map(r => r.title));
    const shop = seeds.find(s => s.kind === 'storefront');
    assert.equal(shop.observation_status, '待核');
    assert.equal(shop.observation.observed_parents, 2);
    assert.equal(shop.observation.parent_count, null);
  });
});

test('companion discovery extracts a brand-free buying query and attributes each returned product to its supported channel', async () => {
  await withMemoryStore('companion-row-', async (store, dir) => {
    const value = 'Acme case for booster box', query = 'case for booster box';
    const seed = waveReceipt(dir, 'words', 'keyword_research', {}, { items: [{ keyword: value, avgPrice: 65, third_party_brands: ['Acme'] }] });
    const market = waveReceipt(dir, 'rows', 'asin_list', { keyword: query }, { items: [
      { asin: 'B0WORD0001', title: 'Storage case for booster box', price: 45,
        parent: 'B0PARENT01', sku: 'Size: Medium | Color: Green' },
      { asin: 'B0WORD0002', title: 'Titanium frying pan', price: 65 }], page: { hasMore: false } });
    const channel = 'flagship_companion_accessories';
    const source = { source_id: 'words', value, receipt_ref: seed.attempt_id, kind: 'query_table', provider: 'sellersprite',
      third_party_brands: ['Acme'], channel_id: channel };
    let observed, wire;
    const run = await runSelectionAgentLoop({ store, ...oneWave(dir, 'accessory'), manifest: { waves: [{
        wave_id: 'accessories', sources: [source], discovery_source_receipts: [seed, market],
        channel_results: [{ source_id: 'words', query, attempt_id: market.attempt_id }],
      }] }, providers: { plan(input) { return taskLine('discovery-wave-planner', input, { contract: 'DiscoveryWavePlanner',
        plans: [{ source_id: 'words', channel_id: channel, query, target_form_role: 'companion_accessory' }] }); },
        gate0(rows) { observed = rows; return gate0Receipt('accessories', rows); },
        curate(input) {
          const { request } = prepareWorkflowTaskRequest('reservoir-curator', input);
          wire = JSON.parse(request.input.find(item => item.role === 'user').content[0].text);
          return curated(input);
        } } });
    assert.deepEqual(observed?.map(r => [r.source_channel, r.source_attempt_id]), [[channel, 'words'], ['ss_product_listing', 'rows']],
      JSON.stringify(run.checkpoint));
    const field = name => wire.leads.map(row => row[wire.lead_fields.indexOf(name)]);
    assert.deepEqual(field('variant_parent_asin'), ['B0PARENT01', null]);
    assert.deepEqual(field('variant_attributes'), ['Size: Medium | Color: Green', null]);
    const yieldRow = store.reservoir.discoveryContext().channel_yield_summary.find(c => c.channel_id === channel);
    assert.deepEqual(yieldRow.queries, [{ query, hits: 1, observed_rows: 2 }]);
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
test('a broad multi-seller page cannot produce storefront leads even when handed in as reverse mining', async () => {
  await withMemoryStore('broad-seller-', async (store, dir) => {
    const items = ['A', 'B'].map(sellerId => ({ sellerId, asin: 'B0SELL000' + sellerId, title: 'Fitted cover ' + sellerId }));
    const receipt = waveReceipt(dir, 'broad', 'asin_list', { marketplace: 'US' }, { items, page: { hasMore: false } });
    const wave = { wave_id: 'broad', discovery_source_receipts: [receipt],
      sources: [{ source_id: 'mislabelled', channel_id: 'ss_boutique_storefront_reverse', kind: 'storefront',
        provider: 'sellersprite', value: 'A', seller_id: 'A', receipt_ref: 'broad' }] };
    const run = await runSelectionAgentLoop({ store, ...oneWave(dir, 'broad'), manifest: { waves: [wave] },
      providers: { plan(input) {
        assert.ok(input.sources.every(s => s.channel_id === 'ss_product_listing'));
        return planWave(input);
      }, gate0: candidates => gate0Receipt('broad', candidates), curate: curated } });
    const row = store.db.prepare('SELECT channel_outcomes_json FROM discovery_waves').get();
    const { directions } = JSON.parse(row.channel_outcomes_json);
    assert.equal(directions['1'], 'has_leads', JSON.stringify(run.checkpoint));
    assert.equal(directions['2'], 'not_scheduled');
  });
});

test('configured Google demand uses five years of US WEB and SHOPPING without a SIF substitution', async t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  const calls = [];
  const lookup = spec => executeProviderLookup(store, spec, (tool, params, context) => {
    assert.equal(context.provider, 'sellersprite');
    assert.equal(tool, 'keyword_google_trend');
    assert.deepEqual(params.dateRange, { startDate: '2021-11-28', endDate: day });
    assert.equal(params.marketplace, 'US');
    calls.push(params.gprop);
    return { keyword: params.keyword, gprop: params.gprop, series: { interest: [{ date: day, value: 0 }] } };
  });
  const wave = await collectDiscoverySources(store, { lookup, asOfDate: day, waveId: 'trends' }, [{
    channel_id: 'google_trends', provider: 'sif', tool_name: 'keyword_trend', account_scope: 'test',
    params: { keyword: 'instrument cover' },
  }], '.');
  assert.deepEqual(calls, ['WEB', 'SHOPPING']);
  assert.equal(new Set(wave.sources.map(row => row.receipt_ref)).size, 2);
});

test('1688 camera rejects the conversation upload and allows a single repeat on results', () => {
  const bytes = Buffer.from(TINY_PNG_DATA_URI.split(',')[1], 'base64');
  const image = { asin: 'B0SYNTH001', bytes, path: join(process.cwd(), 'synthetic.png') };
  const session = { browser: 'chrome-devtools', page_id: 7, active_page_ids: [7], target_asin: image.asin,
    url: 'https://www.1688.com/', image_sha256: sha256Hex(bytes),
    file_inputs: [{ uid: 'ai', multiple: true }, { uid: 'camera', multiple: false }] };
  const upload = uid => prepare1688BrowserAction(session, { tool: 'upload_file', image, target_kind: 'native_file_input',
    params: { uid, filePaths: [image.path] } });
  const bound = { ...session, browser: 'agent-browser', agentBrowserSession: 'sourcing',
    page_id: 't7', active_page_ids: ['t7'], logged_in: true, camera_input_uid: 'camera' };
  const prepare = action => prepare1688BrowserAction(bound, action);
  const camera = prepare({ tool: 'upload_file', image, target_kind: 'native_file_input',
    params: { uid: 'camera', filePaths: [image.path] } });
  assert.equal(camera.tool, 'agent_browser_upload');
  assert.deepEqual(camera.params, { session: 'sourcing', selector: 'camera', files: [image.path] });
  const newTab = url => prepare({ tool: 'new_page', params: { url } });
  assert.deepEqual(newTab('https://www.1688.com/').params, { session: 'sourcing', url: 'https://www.1688.com/' });
  const detail = { tool: 'new_page', params: { url: 'https://detail.1688.com/offer/101.html' } };
  assert.equal(prepare1688BrowserAction({ ...bound, known_offer_ids: ['101'] }, detail).tool, 'agent_browser_tab_new');
  assert.throws(() => prepare1688BrowserAction({ ...bound, known_offer_ids: [] }, detail));
  assert.throws(() => newTab('https://air.1688.com/kapp/1688-search/pc-image-search/'));
  assert.throws(() => prepare1688BrowserAction({ ...bound, logged_in: false, known_offer_ids: ['101'] }, detail), { code: 'LOGIN_EXPIRED_PAUSED' });
  assert.throws(() => prepare({ tool: 'navigate_page', params: { url: 'https://s.1688.com/' } }));
  assert.throws(() => prepare({ tool: 'evaluate_script', params: { function: '() => window.focus()' } }));
  assert.throws(() => prepare({ tool: 'click', params: { pageId: 't8', uid: '@e12' } }), /one bound/);
  assert.throws(() => prepare1688BrowserAction({ ...bound, logged_in: false },
    { tool: 'click', params: { uid: '@e12' } }), { code: 'LOGIN_EXPIRED_PAUSED' });
  assert.throws(() => upload('ai'), /single-image/);
  // The current home page has one camera input marked multiple and a separate single-file feedback widget.
  const nativeUid = '.cgf-image-search-panel .cgf-image-search-panel__upload input[type="file"][accept="image/*"]';
  const native = { ...bound, camera_input_uid: nativeUid, file_inputs: [
    { uid: nativeUid, multiple: true, camera_panel_visible: true }, { uid: 'feedback', multiple: false },
  ] };
  const uploadOne = (uid, files = [image.path]) => prepare1688BrowserAction(native,
    { tool: 'upload_file', image, target_kind: 'native_file_input', params: { uid, filePaths: files } });
  assert.deepEqual(uploadOne(nativeUid).params, { session: 'sourcing', selector: nativeUid, files: [image.path] });
  assert.throws(() => uploadOne('feedback'));
  assert.throws(() => uploadOne(nativeUid, [image.path, image.path]));
  native.file_inputs[0].camera_panel_visible = false;
  assert.throws(() => uploadOne(nativeUid));
  const inline = '[class*="imageSearchBtn"] input[type="file"][aria-label="以图搜款"]';
  native.camera_input_uid = inline;
  native.file_inputs[0] = { uid: inline, multiple: true, camera_panel_visible: true };
  assert.deepEqual(uploadOne(inline).params.files, [image.path]);
  delete native.camera_input_uid;
  assert.throws(() => uploadOne('feedback'));
  const result = 'https://air.1688.com/kapp/1688-global/sales/search?tab=imageSearch&imageId=123&imageIdList=123';
  const follow = url => prepare1688BrowserAction({ ...bound, search_progress: upload('camera').search_progress },
    { tool: 'navigate_page', params: { url } });
  assert.equal(follow(result).params.url, result);
  assert.throws(() => follow(result.replace('imageIdList=123', 'imageIdList=123,124')));
  assert.throws(() => follow(result.replace('imageSearch', 'offerSearch')));
  assert.throws(() => follow(result + '&keywords=toy'));
  session.search_progress = upload('camera').search_progress;
  session.url = 'https://air.1688.com/kapp/1688-search/pc-image-search';
  session.search_progress = upload('camera').search_progress;
  assert.throws(() => upload('camera'), /already used/);
  const open = url => prepare1688BrowserAction(session, { tool: 'navigate_page', params: { url } });
  for (const kind of ['domestic_rising', 'new_arrival', 'potential_sourcing', 'source_factory_new_release']) {
    assert.equal(open('https://air.1688.com/rank/' + kind).params.pageId, 7);
  }
  assert.throws(() => open('https://s.1688.com/selloffer/offer_search.htm?keywords=cover'));
  assert.throws(() => open('https://air.1688.com/kapp/1688-global/sales/ranking?rankingName=New_Arrivals&countryCode=US&platform=cbu'));
  assert.throws(() => open('https://air.1688.com/kapp/1688-global/sales/ranking?rankingName=Hot&countryCode=CN&platform=cbu'));
  assert.throws(() => open('https://air.1688.com/rank/cross-border/hot/new_arrival'));
  assert.throws(() => open('https://sec.1688.com/'), { code: 'CAPTCHA_PAUSED', surface_id: '1688' });
});

test('1688 domestic ranking resumes on login alone, reuses its only tab and records real chart and offer links', async () => {
  await withMemoryStore('ranking-', async (store, dir) => {
    const home = 'https://www.1688.com/';
    const chart = 'https://air.1688.com/kapp/1688-global/sales/ranking?rankingName=New_Arrivals&countryCode=CN&platform=cbu';
    const offer = 'https://detail.1688.com/offer/123456.html';
    let url = home, signedIn = false, sources;
    const calls = [];
    const providers = {
      supports: (provider, tool) => provider === '1688_browser' && ['list_pages', 'navigate_page', 'evaluate_script'].includes(tool),
      callTool(tool, params) {
        calls.push(tool);
        if (tool === 'list_pages') return { pages: [{ pageId: 8, url, logged_in: signedIn }] };
        assert.equal(params.session, 'attached-1688');
        // Agent Browser reports tabId. The signed-in provider adds the login readback separately.
        if (tool === 'agent_browser_tab_list') return { tabs: [{ tabId: 't8', url, active: true, logged_in: signedIn }] };
        if (tool === 'agent_browser_open') {
          assert.equal(params.url, chart);
          url = chart;
          return { url };
        }
        assert.equal(tool, 'agent_browser_eval');
        assert.match(params.script, /新品榜/);
        return { result: url === home ? { url, ranking_url: chart } : { url, items: [{ title: 'Fitted cover', url: offer }] } };
      },
      plan(input) { sources = input.sources; return planWave(input); },
    };
    const options = { store, ...oneWave(dir, 'ranking'), providers };
    const first = await runSelectionAgentLoop(options);
    assert.equal(first.checkpoint.code, 'LOGIN_EXPIRED_PAUSED', JSON.stringify(first.checkpoint));
    assert.match(selectionRunStatus(store, options.batchId).next_action, /暂停/);
    assert.deepEqual(calls, ['list_pages']);
    signedIn = true;
    const resumed = await runSelectionAgentLoop({ ...options, providers: { ...providers, agentBrowserSession: 'attached-1688' },
      resumeSurface: { surface_id: '1688', login_verified: true, receipt_ref: 'signed-in-again' } });
    assert.equal(store.reservoir.getActivePause(), null, JSON.stringify(resumed.checkpoint));
    assert.deepEqual(calls, ['list_pages', 'agent_browser_tab_list', 'agent_browser_eval', 'agent_browser_open', 'agent_browser_eval']);
    assert.equal(sources[0].source_url, chart);
    const receipt = store.getAttempt(sources[0].receipt_ref);
    assert.equal(receipt.canonical_tool, 'read_ranking');
    assert.equal(receipt.status, 'completed');
    assert.equal(JSON.parse(receipt.response_payload_json).items[0].url, offer);
  });
});

test('two Amazon searches from one Reddit post resume independently and retain both receipts for a shared listing', async () => {
  await withMemoryStore('reddit-query-resume-', async (store, dir) => {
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
    const options = { store, ...oneWave(dir, 'reddit-resume') };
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
    const result = store.db.prepare('SELECT status,channel_outcomes_json FROM discovery_waves WHERE wave_id=?').get(wave.wave_id);
    assert.equal(result.status, 'exhausted');
    const counts = JSON.parse(result.channel_outcomes_json).intake_counts[5];
    assert.deepEqual([counts.intake_receipts, counts.unique_leads, counts.new_items], [2, 1, 1]);
  });
});

test('verbatim five-year WEB and SHOPPING queries bind US search receipts and merge independent sources of one ASIN', async () => {
  await withMemoryStore('trend-search-', async (store, dir) => {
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
    let candidates, neighbors, active = 0, peak = 0;
    const wave = { wave_id: 'trends', sources, discovery_source_receipts: receipts, channel_results: results };
    await runSelectionAgentLoop({ store, ...oneWave(dir, 'trends'), step5Concurrency: 2,
      manifest: { waves: [wave] },
      providers: { plan: planWave,
        async embed() {
          peak = Math.max(peak, ++active);
          await new Promise(resolve => setImmediate(resolve));
          active--;
          return new Float32Array([0.6, 0.8]);
        },
        curate(input) { neighbors = input.leads[0].semantic_neighbors; return curated(input); },
        gate0(rows) { candidates = rows; return gate0Receipt('trends', rows); } } });
    assert.equal(peak, 2);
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
  });
});

test('1688 discovery waits for factory sourcing while API planning can proceed with one API slot', async () => {
  await withMemoryStore('one-login-tab-', async (store, dir) => {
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
  });
});

test('native SellerSprite observations retain Reddit reply ancestry and independent five-year WEB and SHOPPING series', async () => {
  await withMemoryStore('native-wave-', async (store, dir) => {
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
    const options = { store, ...oneWave(dir, 'native-wave') };
    let seeds;
    const run = await runSelectionAgentLoop({ ...options, manifest: { waves: [{ sources, discovery_source_receipts: records }] },
      providers: { plan(input) { seeds = input.sources.map(s => s.observation); return planWave(input); } } });
    assert.equal(run.checkpoint.step_id, 'Stage1Decisions', JSON.stringify(run.checkpoint));
    assert.equal(seeds[0].metadata.comment_count, 2);
    assert.equal(JSON.stringify(seeds).includes('private-author'), false);
    assert.deepEqual([seeds[1].metadata.post_id, seeds[1].metadata.parent_id, seeds[1].metadata.score], ['post', 'first', 3]);
    assert.deepEqual(seeds.slice(2).map(row => [row.metadata.gprop, row.metadata.interest.length]), [['WEB', 261], ['SHOPPING', 261]]);
    assert.deepEqual(seeds[2].metadata.interest.slice(1, 3).map(p => p.value), [0, null]);
    assert.equal(seeds[2].metadata.coverage.unique_weeks, 260);
    assert.equal(seeds[3].metadata.interest[0].value, 43);
    assert.equal(store.getAttempt('comments').pagination_complete, 0);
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
  await withMemoryStore('row-scoped-intake-', async (store, dir) => {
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
    await runSelectionAgentLoop({ store, ...oneWave(dir, 'row-check'), manifest: { waves: [wave] },
      providers: { plan: planWave, curate: curated, gate0(candidates) {
        admitted.push(...candidates.map(row => row.candidate_id));
        return gate0Receipt(wave.wave_id, candidates);
      } } });
    assert.deepEqual(admitted, ['good']);
    assert.deepEqual(store.db.prepare('SELECT lead_id FROM raw_leads').all().map(row => row.lead_id), ['good']);
  });
});

test('a paid Etsy plan with observations predating listing IDs resumes without another dispatch', async () => {
  await withMemoryStore('etsy-paid-', async (store, dir) => {
    const receipt = waveReceipt(dir, 'etsy-page', 'search', {}, { items: [
      { title: 'Binding kit', listing_id: '222', description: 'six pieces', price: 52.45 },
    ] }, 'exa');
    const wave = { wave_id: 'etsy-paid', discovery_source_receipts: [receipt], sources: [
      { source_id: 'kit', kind: 'product_listing', provider: 'exa', channel_id: 'etsy',
        receipt_ref: 'etsy-page', value: 'Binding kit' },
    ] };
    const options = { store, ...oneWave(dir, 'etsy-paid') };
    let paid, current;
    await runSelectionAgentLoop({ ...options, manifest: { waves: [wave] }, providers: {
      plan(input, ctx) {
        ctx.recordAttempt('paid-etsy');
        current = input;
        paid = planWave({ ...input, sources: input.sources.map(({ listing_id, ...source }) => source) });
        throw new Error('interrupted before verification');
      },
    } });
    const resumed = await runSelectionAgentLoop({ ...options, providers: {
      recoverWaveStep(ctx) { assert.equal(ctx.attempt_id, 'paid-etsy'); return paid; },
    } });
    assert.equal(resumed.checkpoint.step_id, 'channel_intake', JSON.stringify(resumed.checkpoint));
    const task = 'discovery-wave-planner';
    const prior = prepareWorkflowTaskRequest(task, paid.input);
    const next = prepareWorkflowTaskRequest(task, current);
    const originalId = workflowLogicalRequestId(task, prior.input, prior.request);
    assert.ok(next.archivedRequests.some(build => workflowLogicalRequestId(task, next.input, build(next.input)) === originalId));
  });
});

test('Etsy listing ID binds the actual title and price together before planning', async () => {
  await withMemoryStore('etsy-title-', async (store, dir) => {
    const receipt = waveReceipt(dir, 'listings', 'search', {}, { items: [
      { listing_id: '111', title: 'Bump jig', price: 95 },
      { listing_id: '222', title: 'Prism jig', price: 69 },
    ] }, 'exa');
    const wave = { wave_id: 'titles', discovery_source_receipts: [receipt], sources: [
      { source_id: 'jig', channel_id: 'etsy', provider: 'exa', kind: 'product_listing',
        listing_id: '222', value: 'Bump jig', receipt_ref: 'listings' },
    ] };
    let observed;
    await runSelectionAgentLoop({ store, ...oneWave(dir, 'titles'), manifest: { waves: [wave] },
      providers: { plan(input) { observed = input.sources[0]; return planWave(input); } } });
    assert.deepEqual([observed.value, observed.observation.title, observed.reference_price_usd], ['Prism jig', 'Prism jig', 69]);
    assert.throws(() => prepareWorkflowTaskRequest('discovery-wave-planner', {
      wave_id: 'titles', sources: [{ ...observed, value: 'Bump jig' }],
    }), /Etsy/);
  });
});

test('a resumed Etsy wave recovers both the original price and description from a stale same-title cache', async () => {
  await withMemoryStore('etsy-planner-', async (store, dir) => {
    const bytes = JSON.stringify({ items: [
      { title: 'Binding kit', source_url: 'https://www.etsy.com/listing/111/first', reference_price_usd: 95 },
      { title: 'Binding kit', id: 'https://www.etsy.com/listing/222/second', description: 'six pieces', reference_price_usd: 52.45 },
    ] });
    writeFileSync(join(dir, 'etsy.json'), bytes);
    const wave = { sources_exhausted: true, sources: [{ source_id: 'etsy-kit', kind: 'product_listing',
      provider: 'exa', channel_id: 'etsy', receipt_ref: 'etsy-page', value: 'Binding kit',
      source_url: 'https://www.etsy.com/listing/222/another-slug' }],
      discovery_source_receipts: [{ attempt_id: 'etsy-page', account_scope: 'synthetic', provider: 'exa',
        tool_name: 'search', observation_cutoff_date: day, raw_artifact_path: 'etsy.json', payload_sha256: sha256Hex(bytes) }] };
    const options = { store, ...oneWave(dir, 'etsy-replay') };
    await runSelectionAgentLoop({ ...options, manifest: { waves: [wave] } });
    store.db.prepare(`UPDATE selection_wave_artifacts SET artifact_json=json_set(artifact_json,
        '$.facts.sources[0].reference_price_usd',95,'$.facts.sources[0].observation.description','wrong kit')
        WHERE step='wave_sources'`).run();
    const prices = [];
    await runSelectionAgentLoop({ ...options, specBaseDir: process.cwd(), providers: {
      plan(input) {
        assert.equal(input.sources[0].observation.description, 'six pieces');
        prices.push(input.sources[0].reference_price_usd);
        return planWave(input);
      },
    } });
    assert.deepEqual(prices, [52.45]);
    writeFileSync(join(dir, 'etsy.json'), 'old original is no longer available');
    const continued = await runSelectionAgentLoop({ ...options });
    assert.equal(continued.checkpoint.step_id, 'channel_intake', JSON.stringify(continued.checkpoint));
  });
});

test('a large wave resumes only its missing chunk and merges its shared form under the parent wave', async () => {
  await withMemoryStore('curator-chunk-', async (store, dir) => {
    const rows = Array.from({ length: 31 }, (_, i) => ({ lead_id: 'lead-' + String(i).padStart(2, '0'),
      title: 'Steel bracket ' + i, physical_spec: physical }));
    const wave = keywordRanking(dir, rows, 'wide', 'ranking');
    const options = { store, ...oneWave(dir, 'big-wave') };
    const calls = [];
    const packet = input => taskLine('reservoir-curator', input, { contract: 'ReservoirCurator',
      items: input.leads.map((lead, i) => ({ lead_id: lead.lead_id, synonym_cluster_key: 'steel-bracket',
        canonical_label: 'Steel bracket', promotion_track: 'track_b_breakout', potential_rank: i + 1, potential_rationale_zh: '钢夹具' })) });
    let last;
    const initial = await runSelectionAgentLoop({ ...options, manifest: { waves: [wave] }, providers: {
      plan: planWave, gate0: candidates => gate0Receipt(wave.wave_id, candidates),
      curate(input) {
        calls.push([input.wave_id, input.leads.length]);
        if (input.leads.length === 30) return packet(input);
        last = packet(input);
        throw new Error('operator paused before attaching chunk two');
      },
    } });
    assert.equal(initial.checkpoint.step_id, 'ReservoirCurator', JSON.stringify(initial.checkpoint));
    assert.deepEqual(calls, [['wide#chunk:1/2', 30], ['wide#chunk:2/2', 1]]);
    assert.deepEqual(last.input.existing_reservoir_catalog.map(row => row.synonym_cluster_key), ['steel-bracket']);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM reservoir_items').get().n, 0);
    const resumed = await runSelectionAgentLoop({ ...options, intakeOnly: true, manifest: { waves: [{ wave_id: 'wide', curator_receipt: { chunks: [last] } }] } });
    assert.equal(resumed.checkpoint.step_id, 'investigate', JSON.stringify(resumed.checkpoint));
    assert.deepEqual([resumed.checkpoint.queued_leads, resumed.checkpoint.new_items], [31, 1]);
    const counts = JSON.parse(store.db.prepare('SELECT channel_outcomes_json FROM discovery_waves').get().channel_outcomes_json).intake_counts[1];
    assert.deepEqual([counts.allowed_leads, counts.new_items, counts.merged_in_wave, counts.merged_existing], [31, 1, 30, 0]);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM selection_run_cards').get().n, 0);
    const [item] = store.db.prepare('SELECT merge_provenance_json,corroboration_count FROM reservoir_items').all();
    const provenance = JSON.parse(item.merge_provenance_json);
    assert.equal(new Set(provenance.map(hit => hit.lead_id)).size, 31);
    assert.deepEqual([...new Set(provenance.map(hit => hit.wave_id))], ['wide']);
    assert.equal(item.corroboration_count, 1);
  });
});

test('fresh evidence for an existing cluster adds provenance without reporting a new candidate', async () => {
  await withMemoryStore('corroboration-', async (store, dir) => {
    const wave = sourceWave(dir);
    for (const source of wave.sources) storeLead(store, source.source_id);
    const options = rankingOptions(store, dir, wave);
    options.providers.curate = curated;
    const { checkpoint } = await runSelectionAgentLoop(options);
    assert.deepEqual([checkpoint.queued_leads, checkpoint.new_items], [2, 0], JSON.stringify(checkpoint));
    const counts = JSON.parse(store.db.prepare('SELECT channel_outcomes_json FROM discovery_waves').get().channel_outcomes_json).intake_counts[1];
    assert.deepEqual([counts.intake_receipts, counts.merged_existing, counts.merged_in_wave], [2, 2, 0]);
    assert.equal(store.db.prepare('SELECT count(*) n FROM reservoir_items WHERE json_array_length(merge_provenance_json) = 2').get().n, 2);
  });
});

test('a resumed discovery wave advances only its missing query and curator after the handoff is removed', async () => {
  await withTempDirAsync('discovery-resume-', async dir => {
    const file = join(dir, 'state.sqlite');
    const options = oneWave(dir, 'resume-wave');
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
    const options = oneWave(dir, 'takeover-wave');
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

for (const [count, limit] of [[1, 1], [8, 5]]) {
  test(`resume respects named scope (${count} for ${limit})`, () => withMemoryStore('market-handoff-', async (store, dir) => {
    const investigations = {};
    const other = storeLead(store, 'outside');
    const ids = Array.from({ length: count }, (_, i) => {
      const id = 'market-' + i;
      const entry = investigation(store, dir, id);
      entry.quotes_1688 = [];
      entry.candidate.economics.scenarios = [];
      investigations[id] = entry;
      return storeLead(store, id).reservoir_id;
    });
    const calls = [];
    const options = { store, batchId: 'named', asOfDate: day, limit, maxWaves: 0, profile: loadR59Profile(),
      specBaseDir: dir, reportDir: join(dir, 'report'), testHooks: { allowTestDoubleReceipt: true },
      manifest: { investigations }, providers: { observe({ action }) { calls.push(action); throw new Error(action); } } };
    const status = () => selectionRunStatus(store, options.batchId);
    const waiting = storeLead(store, 'earlier').reservoir_id;
    await runSelectionAgentLoop({ ...options, investigateCards: [waiting], providers: { observe: () => null } });
    for (const scope of [{ stage1Cards: ids }, {}]) {
      await runSelectionAgentLoop({ ...options, ...scope });
      const board = status();
      const handedOff = board.in_flight.filter(card => card.next_action === 'first_factory');
      assert.deepEqual(new Set(handedOff.map(card => card.reservoir_id)), new Set(ids));
      assert.match(board.next_action, /查看点名/);
    }
    assert.deepEqual(calls, []);
    await runSelectionAgentLoop({ ...options, investigateCards: [ids.at(-1)] });
    assert.deepEqual(calls, ['first_factory']);
    await runSelectionAgentLoop({ ...options, intakeOnly: true });
    assert.match(status().next_action, /入池/);
    await runSelectionAgentLoop(options);
    const board = status();
    assert.equal(board.in_flight[0].reservoir_id, waiting);
    assert.equal(board.checkpoint.reservoir_id, ids.at(-1));
    assert.equal(board.next_action, '核第一家工厂');
    assert.deepEqual(calls, ['first_factory', 'first_factory']);
    assert.equal(store.db.prepare('SELECT status FROM reservoir_items WHERE reservoir_id=?').get(other.reservoir_id).status, 'queued');
  }));
}

test('resume-all and the following plain resume both retry a waiting investigation', async () => {
  await withMemoryStore('resume-waiting-', async (store, dir) => {
    const lead = storeLead(store, 'waiting');
    const actions = [];
    const options = { store, batchId: 'resume-waiting', asOfDate: day, limit: 1, maxWaves: 0,
      profile: loadR59Profile(), reportDir: join(dir, 'report'),
      providers: { observe({ action }) { actions.push(action); return null; } } };
    await runSelectionAgentLoop({ ...options, stage1Cards: [lead.reservoir_id] });
    assert.deepEqual(actions, ['investigate']);
    assert.equal(selectionRunStatus(store, options.batchId).next_action, '定型并绑定主买词');
    await runSelectionAgentLoop({ ...options, stage1Cards: [] });
    const saved = store.db.prepare('SELECT context_json FROM selection_runs WHERE batch_id=?').get(options.batchId);
    assert.equal(JSON.parse(saved.context_json).stage1Cards, null);
    assert.equal(selectionRunStatus(store, options.batchId).scope.mode, 'default');
    await runSelectionAgentLoop(options);
    assert.deepEqual(actions, ['investigate', 'investigate', 'investigate']);
    const next = storeLead(store, 'unnamed');
    assert.equal(store.reservoir.claimNextReservoirItem(options.batchId, [], [])?.reservoir_id, next.reservoir_id);
  });
});

test('a named signed approval seals its decision and can publish on stop', async () => {
  await withMemoryStore('market-signed-', async (store, dir) => {
    const entry = await completedInvestigation(store, dir, 'signed');
    const lead = storeLead(store, 'signed');
    const options = { store, batchId: 'signed', asOfDate: day, limit: 1, specBaseDir: dir, receiptStoreDir: dir,
      profile: loadR59Profile(), reportDir: join(dir, 'report'), testHooks: { allowTestDoubleReceipt: true } };
    const run = await runSelectionAgentLoop({ ...options, stage1Cards: [lead.reservoir_id], manifest: { investigations: { signed: entry } } });
    const row = store.db.prepare('SELECT * FROM selection_run_cards').get();
    assert.equal(row.next_action, 'sealed', JSON.stringify(run.checkpoint));
    assert.ok(JSON.parse(row.decision_json)?.review.receiptSha);
    assert.equal((await runSelectionAgentLoop({ ...options, stopRequested: true })).selection_ledger.delivered, 1);
  });
});

test('curator signature binds intended users, components, and original text even with identical titles', () => {
  const sign = extra => {
    const input = { wave_id: 'same', leads: [{ lead_id: 'id', title: 'Activity kit', source_channel: 'keyword_library',
      gate0_status: 'allowed', ...extra }] };
    const prepared = prepareWorkflowTaskRequest('reservoir-curator', input);
    return workflowLogicalRequestId(prepared.task, prepared.input, prepared.request);
  };
  for (const facts of [{ buyer_task: 'child teaching' }, { saleable_components: ['toy'] }, { text: 'ages 6-8' },
    { metadata: { text: 'school activity' } }, { semantic_origins: [{ channel: 'reddit', query: 'kit', text: '6 year olds' }] }]) {
    assert.notEqual(sign(facts), sign({}));
  }
});

function rankingWave(dir, n = 31) {
  const rows = Array.from({ length: n }, (_, i) => ({ lead_id: 'lead-' + String(i).padStart(2, '0'),
    title: 'Tool ' + i, physical_spec: { ...physical, pack_count: i + 2 }, form_id: 'tool-' + i }));
  return keywordRanking(dir, rows, 'ordered', 'ranked');
}

function keywordRanking(dir, rows, wave_id, attempt) {
  const receipt = waveReceipt(dir, attempt, 'ranking', {}, { items: rows, page: { hasMore: false } });
  return { wave_id, sources_exhausted: true, discovery_source_receipts: [receipt],
    sources: [{ source_id: 'rank', channel_id: 'keyword_library', provider: 'sellersprite',
      kind: 'ranking_entry', value: rows[0].title, receipt_ref: receipt.attempt_id }],
    channel_results: [{ source_id: 'rank', attempt_id: receipt.attempt_id }] };
}

function rankingOptions(store, dir, wave) {
  return { store, ...oneWave(dir, 'ordering'), intakeOnly: true, manifest: { waves: [wave] },
    providers: { plan: planWave, gate0: candidates => gate0Receipt(wave.wave_id, candidates) } };
}

test('a curator receipt for the same ID and title must also match the pack and original buyer context', async () => {
  for (const [field, change] of [
    ['original', null],
    ['pack', row => { row.physical_spec.pack_count = 10; }],
    ['origin', row => { row.semantic_origins = [{ channel: 'reddit', query: 'school kit', text: 'A kit for young children' }]; }],
  ]) {
    await withMemoryStore('market-' + field + '-', async (store, dir) => {
      const options = rankingOptions(store, dir, rankingWave(dir, 1));
      options.providers.curate = input => {
        const signed = structuredClone(input);
        change?.(signed.leads[0]);
        return curated(signed);
      };
      const run = await runSelectionAgentLoop(options);
      assert.equal(run.checkpoint.step_id, change ? 'ReservoirCurator' : 'investigate', field);
      assert.equal(store.db.prepare('SELECT COUNT(*) n FROM reservoir_items').get().n, change ? 0 : 1, field);
    });
  }
});

test('cross-chunk conflicts remain correctable, file packets match by ID, ranks span the wave', async () => {
  await withMemoryStore('market-order-', async (store, dir) => {
    const wave = rankingWave(dir);
    const options = rankingOptions(store, dir, wave);
    let corrected;
    options.providers.curate = input => {
      if (input.leads.length > 1) return curated(input);
      corrected = curated(input);
      return taskLine('reservoir-curator', input, { contract: 'ReservoirCurator', items: [{
        lead_id: input.leads[0].lead_id, synonym_cluster_key: 'lead-00', canonical_label: 'Tool',
        promotion_track: 'track_c_steady_sample', potential_rank: 1, potential_rationale_zh: '夹具' }] });
    };
    const failed = await runSelectionAgentLoop(options);
    assert.equal(failed.checkpoint.step_id, 'ReservoirCurator', JSON.stringify(failed.checkpoint));
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM selection_wave_artifacts WHERE step='ReservoirCurator' AND json_extract(artifact_json,'$.status')='verified'").get().n, 1);
    writeFileSync(join(dir, 'chunk.json'), JSON.stringify(corrected.input));
    delete corrected.input;
    corrected.input_file = 'chunk.json';
    wave.curator_receipt = { chunks: [corrected] };
    storeLead(store, 'Tool 30');
    const resumed = await runSelectionAgentLoop(options);
    assert.equal(resumed.checkpoint.step_id, 'investigate', JSON.stringify(resumed.checkpoint));
    const rows = store.db.prepare("SELECT potential_rank FROM reservoir_items WHERE potential_rank IS NOT NULL ORDER BY potential_rank").all();
    assert.deepEqual(rows.map(row => row.potential_rank), Array.from({ length: 31 }, (_, i) => i + 1));
  });
});

test('whole-wave ledger replay and original response recovery precede chunk dispatch', async () => {
  for (const status of ['completed', 'pending_recovery', 'no_id', 'settled_chunk']) {
    await withMemoryStore('paid-wave-', async (store, dir) => {
      const wave = rankingWave(dir);
      const options = rankingOptions(store, dir, wave);
      const leads = [];
      let second;
      options.providers.curate = input => {
        leads.push(...input.leads);
        if (leads.length === 31) {
          second = input;
          throw new Error('snapshot fixture');
        }
        return curated(input);
      };
      await runSelectionAgentLoop(options);
      assert.equal(leads.length, 31);
      const chunk = status === 'settled_chunk';
      if (chunk) {
        // Simulate a completed second request that never reached the wave journal.
        store.db.prepare("DELETE FROM selection_wave_artifacts WHERE step='ReservoirCurator' AND subject='chunk:2/2'").run();
        storeLead(store, 'Tool 30');
        assert.ok(store.reservoir.discoveryContext().existing_reservoir_catalog.some(row => row.canonical_label === 'Tool 30'));
      } else {
        store.db.prepare("DELETE FROM selection_wave_artifacts WHERE step LIKE 'ReservoirCurator%'").run();
      }
      const input = chunk ? second : { wave_id: wave.wave_id, leads, existing_reservoir_catalog: [] };
      const { request } = prepareWorkflowTaskRequest('reservoir-curator', input);
      const id = workflowLogicalRequestId('reservoir-curator', input, request);
      const body = { contract: 'ReservoirCurator', items: input.leads.map((row, i) => ({
        lead_id: row.lead_id, canonical_label: row.title, synonym_cluster_key: row.lead_id,
        promotion_track: 'track_b_breakout', potential_rank: i + 1, potential_rationale_zh: '原单已查' })) };
      const attempt = { attempt_id: 'paid-whole', logical_request_id: id, endpoint: '/v1/responses',
        status: chunk || status === 'completed' ? 'completed' : 'pending_recovery', content_status: 'usable',
        provider_response_id: status === 'no_id' ? null : 'response', raw_receipt: body };
      if (attempt.status === 'pending_recovery') store.db.prepare("INSERT INTO selection_wave_artifacts VALUES(?,?,'ReservoirCurator','',?)")
        .run(options.batchId, wave.wave_id, JSON.stringify({ status: 'dispatched', attempt_id: attempt.attempt_id }));
      const calls = [];
      const result = { ...attempt, status: 'completed', usable: true, output_text: JSON.stringify(body) };
      const client = { defaultAccountScope: 'openai-default',
        ledger: { getAttemptByLogicalId: key => key === id ? attempt : null, getAttemptById: key => key === attempt.attempt_id ? attempt : null },
        createResponse() { calls.push('POST'); throw new Error('unexpected dispatch'); },
        replayWorkflowReceipt() { calls.push('replay'); return result; },
        async recoverPendingResponse(key) { calls.push('GET ' + key); return { response: result }; } };
      delete options.providers.curate;
      options.providers.embed = () => null;
      const run = await runSelectionAgentLoop({ ...options, openaiHooks: { workflow: { enabled: true, client } } });
      assert.deepEqual(calls, status === 'no_id' ? [] : [attempt.status === 'completed' ? 'replay' : 'GET paid-whole'], JSON.stringify(run.checkpoint));
      assert.equal(store.db.prepare('SELECT count(*) n FROM reservoir_items').get().n, status === 'no_id' ? 0 : chunk ? 32 : 31, JSON.stringify(run.checkpoint));
    });
  }
});

test('Etsy collection retains distinct same-title listing IDs and ignores wrapped no-data prices', async () => {
  await withMemoryStore('etsy-id-', async (store, dir) => {
    const { bindDiscoverySourceReceipts } = await import('../src/live-assembly.mjs');
    const receipt = waveReceipt(dir, 'etsy', 'search', {}, { items: [
      { title: 'Tool', listing_id: 111, price: 95 },
      { title: 'Tool', id: 'https://www.etsy.com/listing/222/old', price: 52.45 },
      { title: 'Tool', url: 'https://www.etsy.com/listing/222/new', price: 52.45 },
      { resultStatus: 'no_data', data: { title: 'Other', listing_id: 333, price: 65 } },
      { title: 'Other', listing_id: 333, price: 150 },
    ] }, 'exa');
    bindDiscoverySourceReceipts(store, [receipt], dir);
    const wave = await collectDiscoverySources(store, { waveId: 'etsy', asOfDate: day },
      [{ channel_id: 'etsy', provider: 'exa', receipt_ref: 'etsy' }], dir);
    assert.deepEqual(wave.sources.map(row => row.listing_id).sort(), ['111', '222']);
    const run = await runSelectionAgentLoop({ ...rankingOptions(store, dir, wave), providers: {
      plan(input) {
        assert.deepEqual(input.sources.map(row => row.reference_price_usd), [95, 52.45]);
        return planWave(input);
      },
    } });
    assert.equal(run.checkpoint.step_id, 'channel_intake', JSON.stringify(run.checkpoint));
  });
});
