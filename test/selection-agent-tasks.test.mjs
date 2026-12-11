import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBatchJsonl, buildWorkflowTaskRequest, parseWorkflowTaskResult } from '../src/openai/index.mjs';
import { openSelectionStore } from '../src/store.mjs';
import { extractSifThreeTierBidPlan } from '../src/adapters/sif.mjs';
import { reservoirPhysicalIdentity } from '../src/candidate-specification.mjs';

const paidAccessory = 'desk stand compatible with SynthDock Pro';
const unbidAccessory = 'small adjustable desktop bracket for organizer';
const reverseInput = {
  form_id: 'synthetic-bracket', spec_version: 2, source_channel: 'reddit',
  third_party_brands: ['SynthDock'],
  reverse_receipts: [
    { provider: 'sellersprite', receipt_ref: 'synthetic:reverse/1', terms: [
      { query: paidAccessory, exact_bid_usd: 1.25 }, { query: unbidAccessory, bid_status: 'unbid' },
      { query: 'SynthDock official store' }, { query: 'adjustable desktop bracket for twin screens' },
      { query: 'small bracket', bid_status: 'unbid' },
    ] },
  ],
};

test('reverse receipts share bid evidence and preserve literal spellings across both purchase paths', () => {
  const other = 'travel stand for my screen';
  const unknown = 'small metal holder for portable panels';
  const rows = [
    { query: paidAccessory, bid_status: 'unbid' },
    { query: paidAccessory.toUpperCase(), exactPpc: 1.4 },
    { query: paidAccessory.replace(' ', '  '), cpc_fixed_exact: 1.2 },
    { query: other, cpc_raise_exact: 0.8 },
    { query: unknown, bid_status: 'unbid' },
    { query: unknown.toUpperCase() },
  ];
  const receipts = rows.map((row, index) => ({
    provider: index === 1 ? 'sellersprite' : 'sif', receipt_ref: 'synthetic:bid-' + index, terms: [row],
  }));
  const result = parseWorkflowTaskResult('main-purchase-entry', {
    contract: 'MainPurchaseEntrySelector', entry_scope: 'direct', main_entries: [paidAccessory],
    long_tail_opportunistic_terms: [paidAccessory.toUpperCase(), other, unknown],
  }, { ...reverseInput, reverse_receipts: receipts });
  assert.deepEqual(result.main_entries, [paidAccessory, other, unknown]);
  assert.deepEqual(result.long_tail_opportunistic_terms, []);
  assert.deepEqual(new Set(result.evidence_refs), new Set(receipts.map(row => row.receipt_ref)));
  const plan = extractSifThreeTierBidPlan({ queries: rows });
  assert.deepEqual(plan.entries.map(row => row.query), result.main_entries);
  assert.equal(plan.entries[0].sellersprite.value, 1.4);
  assert.equal(plan.entries[0].sif.value, 1.2);
  assert.equal(plan.entries[1].sif.cpc_raise_exact, 0.8);
});

test('an all-unbid niche keeps its selected core entries before routing other long terms', () => {
  const queries = ['small oak stand for a monitor', 'short steel stand for small monitors',
    'brass stand for a portable screen', 'folding stand for a second screen'];
  const terms = queries.map(query => ({ query, all_tiers_exhausted: true }));
  const result = parseWorkflowTaskResult('main-purchase-entry', {
    contract: 'MainPurchaseEntrySelector', entry_scope: 'direct',
    main_entries: [queries[0]], long_tail_opportunistic_terms: queries.slice(1),
  }, { ...reverseInput, reverse_receipts: [{ provider: 'sif', receipt_ref: 'synthetic:all-unbid', terms }] });
  assert.deepEqual(result.main_entries, [queries[0]]);
  assert.deepEqual(result.long_tail_opportunistic_terms, queries.slice(1));
  const plan = extractSifThreeTierBidPlan({ queries: terms });
  assert.ok(plan.entries.length >= 1 && plan.entries.length <= 3);
  assert.equal(plan.unbid_after_all_tiers, true);
  assert.equal(plan.entries.length + plan.long_tail_opportunistic_terms.length, queries.length);
});

test('physical identity requires a substantive attribute after removing color', () => {
  for (const physical_spec of [{ material: null, pack_count: null }, { material: '   ', color: 'blue' },
    { dimensions: { width: null }, parts: [null, {}] }, { pack_count: 0 }]) {
    assert.throws(() => reservoirPhysicalIdentity(physical_spec), /physical/i);
    assert.throws(() => buildWorkflowTaskRequest('reservoir-curator', { wave_id: 'synthetic', leads: [
      { lead_id: 'sample', source_channel: 'reddit', gate0_status: 'allowed', physical_spec },
    ] }), /physical/i);
  }
  assert.notEqual(reservoirPhysicalIdentity({ components: [{ count: 2 }] }),
    reservoirPhysicalIdentity({ components: [{ count: 4 }] }));
});

test('reverse receipts govern verbatim main terms, paid long queries, unknown bids and brand navigation', () => {
  const request = buildWorkflowTaskRequest('main-purchase-entry', reverseInput);
  assert.equal(buildBatchJsonl([{ custom_id: 'entry', body: request }]).line_count, 1);
  const swapped = { ...reverseInput, form_id: 'other-form' };
  assert.throws(() => buildBatchJsonl([{ custom_id: 'entry', body: request,
    workflow_context: { task: 'main-purchase-entry', input: swapped } }]), /source input/i);
  const select = (main_entries, long_tail_opportunistic_terms = []) =>
    parseWorkflowTaskResult('main-purchase-entry', {
      contract: 'MainPurchaseEntrySelector', entry_scope: 'direct', main_entries, long_tail_opportunistic_terms,
    }, reverseInput);
  const plan = select(['SynthDock official store', unbidAccessory], [paidAccessory, 'small bracket']);
  assert.deepEqual(plan.main_entries, [unbidAccessory, paidAccessory, 'small bracket']);
  assert.deepEqual(plan.long_tail_opportunistic_terms, []);
  const splitPlan = select(['SynthDock official store', paidAccessory, 'small bracket'], [unbidAccessory]);
  assert.deepEqual(splitPlan.main_entries, [paidAccessory, 'small bracket']);
  assert.deepEqual(splitPlan.long_tail_opportunistic_terms, [unbidAccessory]);
  const unknown = 'adjustable desktop bracket for twin screens';
  assert.deepEqual(select([paidAccessory], [unknown]).main_entries, [paidAccessory, unknown]);
  assert.throws(() => select([paidAccessory.toLowerCase()]), /verbatim|reverse/i);
  assert.throws(() => select(['SynthDock official store']), /main/i);
  const sole = { ...reverseInput, reverse_receipts: [{ provider: 'sif', receipt_ref: 'synthetic:sole',
    terms: [{ query: unbidAccessory, bid_status: 'unbid' }] }] };
  const onlyEntry = parseWorkflowTaskResult('main-purchase-entry', { contract: 'MainPurchaseEntrySelector',
    entry_scope: 'direct', main_entries: [unbidAccessory], long_tail_opportunistic_terms: [] }, sole);
  assert.deepEqual(onlyEntry.main_entries, [unbidAccessory]);
  const tooMany = structuredClone(reverseInput);
  tooMany.reverse_receipts[0].terms.push({ query: 'another bracket' });
  assert.throws(() => parseWorkflowTaskResult('main-purchase-entry', {
    contract: 'MainPurchaseEntrySelector', entry_scope: 'direct', long_tail_opportunistic_terms: [],
    main_entries: ['another bracket', unknown, 'small bracket', paidAccessory],
  }, tooMany), /main/i);
});

test('1688 cold starts require real reverse-lookup evidence for a functional proxy or exhausted US entries', () => {
  const term = 'tool bracket';
  const input = { ...reverseInput, source_channel: '1688_rising_potential_lists', us_entry_search_complete: true,
    reverse_receipts: [{ provider: 'sif', receipt_ref: 'synthetic:proxy', terms: [{ query: term, entry_scope: 'parent_functional_proxy' }] }] };
  const parse = (scope, terms, source) => parseWorkflowTaskResult('main-purchase-entry', {
    contract: 'MainPurchaseEntrySelector', entry_scope: scope, main_entries: terms, long_tail_opportunistic_terms: [],
  }, source);
  assert.equal(parse('parent_functional_proxy', [term], input).proxy_reason, '美亚尚无专属词 · 按上位词参考');
  assert.throws(() => parse('parent_functional_proxy', [term], { ...input, source_channel: 'reddit' }));
  assert.throws(() => parse('zero_us_entry', [], input));
  const empty = { ...input, unbid_after_all_tiers: true, reverse_receipts: [{ ...input.reverse_receipts[0], terms: [] }] };
  assert.equal(parse('zero_us_entry', [], empty).unbid_after_all_tiers, true);
  const unbidProxy = { ...empty, reverse_receipts: [{ ...empty.reverse_receipts[0], terms: [
    { query: unbidAccessory, entry_scope: 'parent_functional_proxy', bid_status: 'unbid' },
  ] }] };
  assert.throws(() => parseWorkflowTaskResult('main-purchase-entry', { contract: 'MainPurchaseEntrySelector',
    entry_scope: 'zero_us_entry', main_entries: [], long_tail_opportunistic_terms: [unbidAccessory] }, unbidProxy));
  assert.throws(() => parse('zero_us_entry', [], { ...empty, reverse_receipts: [] }));
  assert.throws(() => parse('zero_us_entry', [], { ...empty, us_entry_search_complete: false }));
});

test('the SIF ingest path preserves unknown bids and short flagged queries in the main pool', () => {
  const unknown = 'small desk stand for travel screens';
  const short = 'screen bracket';
  const plan = extractSifThreeTierBidPlan({ queries: [
    { query: paidAccessory, sif_row: { cpc_raise_exact: 1.2 } },
    { query: unknown },
    { query: short, is_long_tail_opportunistic: true, bid_status: 'unbid' },
    { query: unbidAccessory, bid_status: 'unbid' },
  ] });
  assert.deepEqual(plan.entries.map(entry => entry.query), [paidAccessory, unknown, short]);
  assert.deepEqual(plan.long_tail_opportunistic_terms.map(term => term.query), [unbidAccessory]);
});

test('curated Gate-0 leads upsert directly, merge colors and retain their physical identity and Track C', t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  const physical = { material: 'steel', structure: 'rigid', size: 'M', pieces_per_set: 2, color: 'blue' };
  const lead = { lead_id: 'blue', source_channel: 'reddit', gate0_status: 'allowed',
    promotion_track: 'track_c_steady_sample', phrase_or_title: 'Blue twin bracket', physical_spec: physical };
  const red = { ...lead, lead_id: 'red', source_channel: 'etsy', physical_spec: { ...physical, color: 'red' } };
  const item = { lead_id: 'blue', canonical_label: 'Twin bracket', synonym_cluster_key: 'twin-bracket',
    promotion_track: 'track_b_breakout', potential_rank: 1, potential_rationale_zh: '两件一套，买家长期需要。' };
  const rows = [item, { ...item, lead_id: 'red' }];
  const input = { wave_id: 'sample-wave', leads: [lead, red, { lead_id: 'skip', gate0_status: 'prohibited' }] };
  const parse = (items = rows, source = input) =>
    parseWorkflowTaskResult('reservoir-curator', { contract: 'ReservoirCurator', items }, source).items;
  assert.equal(buildBatchJsonl([{ custom_id: 'curate', body: buildWorkflowTaskRequest('reservoir-curator', input) }]).line_count, 1);
  const [blueItem, redItem] = parse();
  assert.deepEqual(blueItem.physical_spec, physical);
  assert.equal(blueItem.primary_direction, 5);
  const first = store.reservoir.upsertReservoirItem(blueItem);
  const merged = store.reservoir.upsertReservoirItem(redItem);
  assert.equal(merged.reservoir_id, first.reservoir_id);
  assert.equal(merged.promotion_track, 'track_c_steady_sample');
  assert.equal(merged.corroboration_count, 2);
  for (const changed of [{ material: 'pine' }, { structure: 'hinged' }, { size: 'L' }, { pieces_per_set: 1 }]) {
    assert.throws(() => parse(rows, { ...input, leads: [lead, { ...red, physical_spec: { ...physical, ...changed } }] }), /physical/i);
  }
  assert.throws(() => parse([item]), /cover/i);
  assert.throws(() => parse([item, item]), /duplicate/i);
  assert.throws(() => parse([...rows, { ...item, lead_id: 'skip' }]), /lead|cover/i);
  assert.throws(() => parse([{ ...item, margin: 0.4 }, rows[1]]));
  assert.throws(() => parse([{ ...item, eliminate: true }, rows[1]]));
});

test('wave plans bind every query and channel to an admitted receipt row', () => {
  const seed = {
    source_id: 'syn-1', receipt_ref: 'synthetic:query-table/1', channel_id: 'flagship_accessories',
    provider: 'local_browser', kind: 'query_table', value: 'desk stand for SynthDock',
    reference_price_usd: 185, product_has_third_party_mark: false, packaging_has_third_party_mark: false,
  };
  const input = { wave_id: 'syn-wave', sources: [seed] };
  const plan = { source_id: 'syn-1', channel_id: 'flagship_companion_accessories', query: seed.value };
  const parse = (row, source = seed) => parseWorkflowTaskResult('discovery-wave-planner',
    { contract: 'DiscoveryWavePlanner', plans: [row] }, { ...input, sources: [source] });
  const request = buildWorkflowTaskRequest('discovery-wave-planner', input);
  const filtered = parse({ ...plan, target_form_role: 'flagship_host_exclude' });
  assert.deepEqual(filtered, { contract: 'DiscoveryWavePlanner', wave_id: input.wave_id, plans: [], wave_filtered_empty: true });
  assert.equal(request.model, 'gpt-6.1-terra');
  assert.equal(request.reasoning.effort, 'xhigh');
  assert.equal(request.max_output_tokens, 65536);
  assert.throws(() => buildWorkflowTaskRequest('discovery-wave-planner', input, { reasoningEffort: 'medium' }));
  assert.throws(() => buildWorkflowTaskRequest('discovery-wave-planner', input, { maxOutputTokens: 4096 }));
  assert.equal(buildBatchJsonl([{ custom_id: 'wave', body: request }]).line_count, 1);
  assert.equal(parse(plan).plans[0].receipt_ref, seed.receipt_ref);
  assert.throws(() => parse({ ...plan, query: 'cheap desk stand for SynthDock' }), /source|verbatim/i);
  assert.throws(() => parse({ ...plan, channel_id: 'reddit' }), /channel/i);
  for (const channel_id of ['tiktok', 'x', 'vine_traction', '1688_cross_border_hot', 'movers_and_shakers']) {
    assert.throws(() => parse({ ...plan, channel_id }, { ...seed, channel_id }), /channel/i);
  }
  for (const overrides of [{ receipt_ref: '' }, { reference_price_usd: 28 }, { kind: 'community_post' },
    { product_has_third_party_mark: true }, { packaging_has_third_party_mark: true }]) {
    assert.throws(() => parse(plan, { ...seed, ...overrides }));
  }
  const planSource = (channel_id, overrides) => {
    const row = { ...seed, channel_id, ...overrides };
    return parse({ source_id: row.source_id, query: row.value, channel_id }, row).plans[0];
  };
  const boutique = { kind: 'storefront', provider: 'sellersprite', pagination_complete: false, shared_buy_box: false };
  assert.equal(planSource('ss_boutique_storefront_mining', boutique).observation_status, '待核');
  assert.equal(planSource('ss_boutique_storefront_mining', { ...boutique, pagination_complete: true, shared_buy_box: true }).observation_status, '待核');
  const list = { kind: 'ranking_entry', provider: '1688_browser', ranking_kind: 'new_arrival' };
  assert.equal(planSource('1688_rising_potential_lists', list).direction, 4);
  assert.throws(() => planSource('1688_rising_potential_lists', { ...list, ranking_kind: 'cross_border_hot' }));
  const node = { kind: 'category_node', provider: 'sellersprite', verified: true, value: 'synthetic-node' };
  assert.equal(planSource('ss_category_steady', node).query, 'synthetic-node');
  assert.throws(() => planSource('ss_category_steady', { ...node, verified: false }));
  const project = { kind: 'crowdfunding_project', platform: 'kickstarter', funded: true, physical_early_bird: true };
  assert.equal(planSource('crowdfunding_kickstarter_indiegogo', project).direction, 5);
  assert.throws(() => planSource('crowdfunding_kickstarter_indiegogo', { ...project, funded: false }));
  assert.throws(() => planSource('crowdfunding_kickstarter_indiegogo',
    { ...project, source_url: 'https://example.org/mislabeled-campaign' }));
  for (const platform of ['TikTok', 'X', 'Vine 次月']) {
    assert.throws(() => planSource('reddit', { kind: 'community_post', platform }));
  }
  const post = { kind: 'community_post', value: 'Saw it on TikTok yesterday. I need a removable stand.' };
  assert.equal(planSource('reddit', post).query, post.value);
  const extracted = (queries, source) => parseWorkflowTaskResult('discovery-wave-planner', {
    contract: 'DiscoveryWavePlanner', plans: queries.map(query => ({ source_id: seed.source_id, channel_id: source.channel_id, query })),
  }, { ...input, sources: [{ ...seed, ...source }] }).plans;
  for (const source of [{ ...post, channel_id: 'reddit', provider: 'sellersprite' },
    { ...post, channel_id: 'pinterest' }, { ...post, channel_id: 'youtube' },
    { ...project, channel_id: 'crowdfunding_kickstarter_indiegogo' }, { ...boutique, channel_id: 'ss_boutique_storefront_mining' },
    { ...list, channel_id: '1688_rising_potential_lists', value: '可拆式桌面支架' },
    { kind: 'listing', channel_id: 'etsy', reference_price_usd: 70 },
    { kind: 'product_listing', channel_id: 'ss_supply_gap_low_rating', provider: 'sellersprite' }]) {
    const queries = ['removable desk stand', 'folding monitor stand', 'tabletop holder', 'clamp-on desk stand'];
    const plans = extracted(queries, source);
    assert.deepEqual(plans.map(row => row.query), queries);
    assert.equal(new Set(plans.map(row => row.plan_key)).size, queries.length);
    assert.ok(plans.every(row => row.receipt_ref === seed.receipt_ref));
    assert.throws(() => extracted([queries[0], 'Removable   DESK stand'], source), /duplicate/i);
    assert.throws(() => extracted(['桌面支架'], source), /English/);
  }
  assert.throws(() => planSource('reddit', { ...post, source_url: 'https://www.tiktok.com/example' }));
  for (const kind of ['product_listing', 'listing', 'ranking_entry']) {
    for (const reference_price_usd of [50, 120]) {
      assert.equal(planSource('etsy', { kind, reference_price_usd }).direction, 5);
    }
    for (const reference_price_usd of [12, 121, null]) {
      assert.throws(() => planSource('etsy', { kind, reference_price_usd }));
    }
  }
  for (const provider of ['sif', 'sellersprite']) {
    assert.equal(planSource('flagship_companion_accessories', { provider }).provider, provider);
  }
});

test('accessory intent survives brand-first, article and unmarked compatibility wording', () => {
  for (const query of ['SynthDock Pro compatible desk stand', 'desk stand that fits the SynthDock Pro', 'kitchenaid mixer attachment']) {
    const input = { ...reverseInput, third_party_brands: ['SynthDock', 'kitchenaid'],
      reverse_receipts: [{ provider: 'sif', receipt_ref: 'reverse', terms: [{ query }] }] };
    const output = { contract: 'MainPurchaseEntrySelector', entry_scope: 'direct',
      main_entries: [query], long_tail_opportunistic_terms: [], excluded_brand_terms: [] };
    assert.deepEqual(parseWorkflowTaskResult('main-purchase-entry', output, input).main_entries, [query]);
  }
});
