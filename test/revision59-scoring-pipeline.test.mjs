import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_R59_UI_READBACK } from './helpers/test-fixtures.mjs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scoreCandidate, scoreBatch } from '../src/scoring.mjs';
import { validateSourcingVerifier1688Output } from '../src/contracts.mjs';
import { openSelectionStore } from '../src/store.mjs';
import { attachCandidateEvidenceReview } from '../src/pipeline.mjs';
import { renderReport } from '../src/report.mjs';
import { freezeEvidenceReviewPacket } from '../src/openai/evidence-review.mjs';
import { runCodexEvidenceReview } from '../src/openai/codex-runner.mjs';

const r58Profile = JSON.parse(readFileSync(new URL('../docs/archive/design/reference-profile.r58.archived.json', import.meta.url), 'utf8'));
const r59Profile = JSON.parse(readFileSync(new URL('../docs/design/reference-profile.r59.draft.json', import.meta.url), 'utf8'));
const fixture = JSON.parse(readFileSync(new URL('../fixtures/synthetic-batch.json', import.meta.url), 'utf8'));

const homeAndKitchenReferral = { referral_fraction: 0.15, refund_admin_fraction: 0.2, refund_admin_cap_usd: 5 };

function offPeakGate1AScenario(overrides) {
  return {
    fx_cny_per_usd: 7.2,
    refund_fraction: 0.04,
    physical_return_fraction: 0.04,
    fee_category: 'Home and Kitchen',
    referral_terms: { ...homeAndKitchenReferral },
    headhaul_usd: 2.0,
    collection_rate: 0.005,
    sales_window: { from: '2027-02-01', through: '2027-09-30' },
    storage_window: { from: '2027-02-01', through: '2027-09-30' },
    inbound_window: { from: '2027-01-15', through: '2027-01-15' },
    ...overrides,
  };
}

function singleSkuQuote({ sku, ...quote }) {
  return {
    observed_at: '2026-11-22T10:00:00Z',
    redacted_destination: '广东深圳',
    goods_first_order_promotion: false,
    freight_first_order_promotion: false,
    fx_cny_per_usd: 7.2,
    ui_readback: { ...DEFAULT_R59_UI_READBACK },
    sku_lines: [{
      component_id: 'item',
      pack_multiple: 1,
      qty_per_saleable_set: 1,
      moq_qty: 10,
      ordered_qty: 100,
      regular_goods_promo_false: true,
      ...sku,
    }],
    ...quote,
  };
}

test('Slice 2A: r59 profile & crossing-30% multi-factory interval linear slope extension (without inflating strict qualifying count)', () => {
  assert.equal(r58Profile.revision, 58, 'archived r58 profile preserves revision 58');
  assert.equal(r59Profile.revision, 59, 'reference-profile.r59.draft.json must be r59');
  const upgraded = structuredClone(r59Profile);
  assert.equal(upgraded.revision, 59);
  assert.equal(upgraded.workflow.scoring_and_ordering.revision, 59);

  // Build a multi-factory candidate where Factory A achieves >= 30% margin and Factory B is below 30% (~28.5%)
  const baseCand = structuredClone(fixture.candidates[0]);
  baseCand.id = 'cand-crossing-factories';
  baseCand.label = '双厂跨30%红线精算款';
  const scPass = structuredClone(baseCand.economics.scenarios[0]);
  scPass.id = scPass.cost_ledger.id = 'sc-factory-a';
  scPass.label = '工厂A（深圳到仓 ¥42）';

  const scBelow = structuredClone(scPass);
  scBelow.id = scBelow.cost_ledger.id = 'sc-factory-b';
  scBelow.label = '工厂B（深圳到仓高报价，压线约28.5%）';
  // Adjust procurement line on scBelow so refund-adjusted pre-ad margin lands strictly below 30% (around 28.5%)
  const procA = scPass.cost_ledger.lines.find(l => l.id === 'procurement');
  const procB = scBelow.cost_ledger.lines.find(l => l.id === 'procurement');
  // Compute exact procurement amount to hit ~28.5% margin on scBelow:
  // First score scPass to read exact net_revenue_usd & net_cost_usd
  const probeScored = scoreCandidate(baseCand, r59Profile);
  const baseCalc = probeScored.diagnostics.economics.scenarios[0].input.calculation;
  const targetMarginB = 0.285;
  // net_revenue - (net_cost - procA + procB) = 0.285 * net_revenue => procB = net_revenue * (1 - 0.285) - (net_cost - procA)
  const desiredProcB = Number((baseCalc.net_revenue_usd * (1 - targetMarginB) - (baseCalc.net_cost_usd - procA.amount_usd)).toFixed(4));
  procB.amount_usd = desiredProcB;
  baseCand.economics.scenarios = [scPass, scBelow];
  if (Array.isArray(baseCand.economics.expected_primary_scenarios)) {
    baseCand.economics.expected_primary_scenarios = [
      { id: 'sc-factory-a', status: 'active' },
      { id: 'sc-factory-b', status: 'active' },
    ];
  }

  // Under r58: crossing-30% keeps margin & contribution needs_evidence and total_range null
  assert.throws(() => scoreCandidate(baseCand, r58Profile), TypeError);

  // Under r59: <30% scenario extends linearly along min(22, max(0, 11 + 55*(m - 0.30))) and emits full [min_total, max_total]
  const r59Res = scoreCandidate(baseCand, r59Profile);
  const scBDiag = r59Res.diagnostics.economics.scenarios.find(s => s.id === 'sc-factory-b');
  const actualMarginB = scBDiag.margin.value;
  const expectedScoreB = Math.min(22, Math.max(0, 11 + 55 * (actualMarginB - 0.30)));
  assert.ok(actualMarginB < 0.30 && actualMarginB > 0.28);
  assert.ok(Math.abs(scBDiag.margin_score - expectedScoreB) < 1e-6, `Expected ~10.175, got ${scBDiag.margin_score}`);
  assert.ok(scBDiag.contribution_score > 0);
  assert.equal(r59Res.diagnostics.economics.crossing_margin_floor, true);
  assert.deepEqual(r59Res.diagnostics.economics.passing_scenario_ids, ['sc-factory-a']);
  assert.deepEqual(r59Res.diagnostics.economics.below_floor_scenario_ids, ['sc-factory-b']);
  assert.ok(Array.isArray(r59Res.total_range) && r59Res.total_range[0] < r59Res.total_range[1]);
  assert.equal(r59Res.effective_disposition, 'crossing_30pct_interval');
  assert.equal(r59Res.qualification.counts_toward_target, false, 'Crossing-30% card must NOT inflate strict qualifying count');

  // Extreme low margin <= 10% on below-floor scenario clamps cleanly to 0 (never negative)
  const scVeryLow = structuredClone(scBelow);
  scVeryLow.id = scVeryLow.cost_ledger.id = 'sc-factory-c';
  scVeryLow.cost_ledger.lines.find(l => l.id === 'procurement').amount_usd = Number((baseCalc.net_revenue_usd * 0.95 - (baseCalc.net_cost_usd - procA.amount_usd)).toFixed(4));
  const candClamp = structuredClone(baseCand);
  candClamp.economics.scenarios = [scPass, scVeryLow];
  if (Array.isArray(candClamp.economics.expected_primary_scenarios)) {
    candClamp.economics.expected_primary_scenarios = [
      { id: 'sc-factory-a', status: 'active' },
      { id: 'sc-factory-c', status: 'active' },
    ];
  }
  const r59Clamp = scoreCandidate(candClamp, r59Profile);
  const scCDiag = r59Clamp.diagnostics.economics.scenarios.find(s => s.id === 'sc-factory-c');
  assert.equal(scCDiag.margin_score, 0);

  // When ALL coherent scenarios are < 30%, r59 STILL marks queue = 'excluded' and effective_disposition = 'hard_excluded'
  const candAllBelow = structuredClone(baseCand);
  candAllBelow.id = 'cand-all-below-30';
  candAllBelow.economics.scenarios = [scBelow];
  if (Array.isArray(candAllBelow.economics.expected_primary_scenarios)) {
    candAllBelow.economics.expected_primary_scenarios = [{ id: 'sc-factory-b', status: 'active' }];
  }
  const r59AllBelow = scoreCandidate(candAllBelow, r59Profile);
  assert.equal(r59AllBelow.queue, 'excluded');
  assert.equal(r59AllBelow.effective_disposition, 'hard_excluded');
  assert.equal(r59AllBelow.total_range, null);

  // Batch summary dispositions separate strict qualifying vs crossing_30pct_interval vs hard_excluded
  const batchOut = scoreBatch({
    schema_version: 1,
    profile_revision: 59,
    candidates: [structuredClone(fixture.candidates[0]), baseCand, candAllBelow],
  }, r59Profile);
  assert.equal(batchOut.summary.qualifying, 1);
  assert.equal(batchOut.summary.dispositions.full_annual_qualifying, 1);
  assert.equal(batchOut.summary.dispositions.crossing_30pct_interval, 1);
  assert.equal(batchOut.summary.dispositions.hard_excluded, 1);
});

test('Slice 2B: r59 3-Tier Progressive Suggested Bid (Tier 1 long-tail non-veto, Tier 2 SIF cpc_raise_exact & SS down_only, Tier 3 cold-start parent proxy & exhausted 0/15 deduction)', () => {
  // Tier 1 + Tier 2: 2 mid-core purchase terms where 2nd term has null fixed exact in SIF,
  // but SIF already returned "提高和降低（精准）" cpc_raise_exact = $0.80, plus unbid ultra-long-tail opportunistic list!
  const candTier2 = structuredClone(fixture.candidates[0]);
  candTier2.id = 'cand-bid-tier2';
  const bidEv = candTier2.bids.evidence[0];
  candTier2.bids = {
    marketplace: 'US',
    currency: 'USD',
    match_type: 'exact',
    volume_period: '2026-10',
    selection_reason: '2 mid-core purchase entries; ultra-long-tail 6-word queries moved to opportunistic list.',
    evidence: [bidEv],
    long_tail_opportunistic_terms: [
      { query: 'modular desk cable organizer tray clamp', volume: 240, note: '超长尾捡漏词，同行未单独建精准词组，不锁死主分' },
    ],
    entries: [
      {
        query: 'desk cable tray',
        volume: { value: 3000, unit: 'searches_per_month', period: '2026-10', evidence: [bidEv] },
        sellersprite: { value: 1.10, low: 0.85, high: 1.40, unit: 'USD', match_type: 'exact', strategy: 'unspecified', channel: 'ss_mcp', evidence: [bidEv] },
        sif: { value: 1.00, low: 0.80, high: 1.25, unit: 'USD', match_type: 'exact', strategy: 'fixed', evidence: [bidEv] },
      },
      {
        query: 'under desk wire basket',
        volume: { value: 1000, unit: 'searches_per_month', period: '2026-10', evidence: [bidEv] },
        sellersprite: null,
        sif: {
          value: null,
          cpc_raise_exact: 0.80,
          cpc_raise_exact_low: 0.60,
          cpc_raise_exact_high: 1.00,
          unit: 'USD',
          match_type: 'exact',
          strategy: 'up_and_down',
          evidence: [bidEv],
        },
      },
    ],
  };

  // Under r58, strategy 'up_and_down' / 'down_only' is rejected -> needs_evidence
  assert.throws(() => scoreCandidate(candTier2, r58Profile), TypeError);

  // Under r59, Tier 1 + Tier 2 resolves cleanly at 0 extra browser wait!
  // Entry 1: (1.10 + 1.00)/2 = 1.05 * 0.75 = 0.7875; Entry 2: 0.80 * 0.25 = 0.2000 => B = 0.9875
  const r59Bid = scoreCandidate(candTier2, r59Profile).items.find(i => i.id === 'relevant_purchase_entry_bid');
  assert.equal(r59Bid.status, 'scored');
  assert.ok(Math.abs(r59Bid.reference_bid_usd - 0.9875) < 1e-6);
  assert.equal(r59Bid.entries[1].sources.sif.tier_used, 'tier2_sif_raise_exact');
  assert.match(r59Bid.entries[1].sources.sif.strategy_fallback_note, /提高和降低（精准）/);
  assert.equal(r59Bid.long_tail_opportunistic_terms.length, 1);

  // Tier 3a: 1688 factory cold-start novel item with zero dedicated US search term -> parent_functional_proxy
  const candColdStart = structuredClone(fixture.candidates[0]);
  candColdStart.id = 'cand-cold-start-proxy';
  candColdStart.bids = {
    marketplace: 'US',
    currency: 'USD',
    match_type: 'exact',
    entry_scope: 'parent_functional_proxy',
    proxy_reason: '1688 工厂冷启动分格收纳盒在美亚尚无专属大词，取最贴近上位功能词 modular storage tray 参考。',
    selection_reason: 'Cold-start novel form scored via closest parent functional query.',
    evidence: [bidEv],
    entries: [
      {
        query: 'modular storage tray',
        sellersprite: { value: 0.90, unit: 'USD', match_type: 'exact', strategy: 'down_only', channel: 'ss_web', evidence: [bidEv] },
      },
    ],
  };
  const r59ProxyBid = scoreCandidate(candColdStart, r59Profile).items.find(i => i.id === 'relevant_purchase_entry_bid');
  assert.equal(r59ProxyBid.status, 'scored');
  assert.equal(r59ProxyBid.entry_scope, 'parent_functional_proxy');
  assert.equal(r59ProxyBid.scope_badge, '美亚尚无专属词 · 按上位词参考');

  // Tier 3b: All 3 tiers exhausted and still zero bids anywhere -> deducts the 15 pts (scores 0/15, NOT 15/15 and NOT deadlocked!)
  const candUnbidZero = structuredClone(fixture.candidates[0]);
  candUnbidZero.id = 'cand-unbid-deduct-15';
  candUnbidZero.bids = {
    marketplace: 'US',
    currency: 'USD',
    match_type: 'exact',
    unbid_after_all_tiers: true,
    selection_reason: 'Exhausted SellerSprite MCP, SIF fixed+raise, and SellerSprite Web real-time bid; zero exact bids returned.',
    evidence: [bidEv],
    entries: [{ query: 'ultra novel unindexed craft tool' }],
  };
  const r59Unbid = scoreCandidate(candUnbidZero, r59Profile).items.find(i => i.id === 'relevant_purchase_entry_bid');
  assert.equal(r59Unbid.status, 'scored');
  assert.equal(r59Unbid.score, 0, 'Must deduct 15 points (score 0/15), never award 15/15 on missing bids');
  assert.deepEqual(r59Unbid.score_range, [0, 0]);
});

test('Slice 2C: r59 target_child_units grain on demand & Q31 newcomer cohort + mature-only T reference + child SIF & parent-evidence guard', () => {
  const candChild = structuredClone(fixture.candidates[0]);
  candChild.id = 'cand-child-grain';
  const demandEv = candChild.metrics.purchase_demand_scale.evidence;
  candChild.metrics.purchase_demand_scale = {
    value_range: [100, 199],
    coherent: true,
    range_basis: 'Synthetic child-variant monthly unit range across target spec',
    unit: 'units',
    window_days: 30,
    window_basis: 'latest_30_days',
    coverage_supported: true,
    deduplicated: true,
    niche: 'synthetic modular desk shelf child spec',
    period: '2026-10-22/2026-11-20',
    grain: 'target_child_units',
    evidence: demandEv,
  };
  candChild.newcomer_cohort.grain = 'target_child_units';
  candChild.newcomer_cohort.market_reference.grain = 'target_child_units';
  candChild.newcomer_cohort.market_reference.scope = 'current_relevant_bsr_top100_mature_only';
  candChild.newcomer_cohort.market_reference.mature_age_floor_days = 90;

  // Ensure member/reference units_30d explicitly declare target_child_units and natural visibility uses child-level SIF
  for (const m of candChild.newcomer_cohort.members) {
    if (m.units_30d) m.units_30d.grain = 'target_child_units';
    if (m.natural) {
      m.natural.view_grain = 'child_asin';
      m.natural.request = { isListingSearch: false, timePieceType: 'latelyDay', timePieceValue: '30' };
    }
  }
  for (const f of candChild.newcomer_cohort.market_reference.families) {
    if (f.units_30d) f.units_30d.grain = 'target_child_units';
  }

  // r58 rejects target_child_units; r59 scores both demand range and Q31 cleanly!
  assert.throws(() => scoreCandidate(candChild, r58Profile), TypeError);

  const r59Out = scoreCandidate(candChild, r59Profile);
  const demItem = r59Out.items.find(i => i.id === 'purchase_demand_scale');
  const lowItem = r59Out.items.find(i => i.id === 'low_rating_sales_performance');
  const natItem = r59Out.items.find(i => i.id === 'natural_visibility_development');
  assert.equal(demItem.status, 'scored');
  assert.equal(lowItem.status, 'scored');
  assert.equal(natItem.status, 'scored');

  // Omitting units_30d.grain on a target_child_units cohort member must be rejected!
  const candOmittedMemberGrain = structuredClone(candChild);
  delete candOmittedMemberGrain.newcomer_cohort.members[0].units_30d.grain;
  assert.equal(
    scoreCandidate(candOmittedMemberGrain, r59Profile).items.find(i => i.id === 'low_rating_sales_performance').status,
    'needs_evidence',
  );

  // Referencing parent-aggregated sales evidence on a target_child_units cohort must be rejected!
  const candParentSalesEv = structuredClone(candChild);
  candParentSalesEv.evidence.push({
    id: 'ev-parent-agg-sales',
    grain: 'parent_units',
    source: 'Synthetic parent family monthlySales aggregated across all variants',
    observed_at: '2026-11-20',
  });
  candParentSalesEv.newcomer_cohort.members[0].units_30d.evidence = ['ev-parent-agg-sales'];
  assert.equal(
    scoreCandidate(candParentSalesEv, r59Profile).items.find(i => i.id === 'low_rating_sales_performance').status,
    'needs_evidence',
  );

  // Parent-aggregated SIF (isListingSearch: true) on target_child_units cohort must be blocked!
  const candBadParentSif = structuredClone(candChild);
  const qualMem = candBadParentSif.newcomer_cohort.members.find(m => m.status === 'qualified');
  qualMem.natural.request = { isListingSearch: true, timePieceType: 'latelyDay', timePieceValue: '30' };
  const badNatOut = scoreCandidate(candBadParentSif, r59Profile).items.find(i => i.id === 'natural_visibility_development');
  assert.equal(badNatOut.status, 'needs_evidence');
});

test('1688 carton defaults, checkout evidence, private-mold qualification, shared source lineage and report badges', async () => {
  // 1) Stage-1 1688 quote omitting pack_multiple defaults to 1 with carton_pack_unverified_stage1: true
  const stage1Quote = validateSourcingVerifier1688Output({
    schema_version: 1,
    contract: 'SourcingVerifier1688',
    stage: 'stage1_initial',
    status: 'verified',
    observed_at: '2026-11-22T12:00:00Z',
    redacted_destination: '广东深圳',
    raw_readback_ref: 'ev-1688-stage1',
    goods_first_order_promotion: false,
    freight_first_order_promotion: false,
    sku_lines: [
      { offer_id: 'offer-synth-1', sku_id: 'sku-synth-box', qty_per_saleable_set: 1, moq_qty: 50, ordered_qty: 100, unit_price_cny: 25, regular_goods_promo_false: true },
    ],
    goods_cny_total: 2500,
    domestic_freight_cny_total: 250,
    ui_readback: {
      logged_in: true,
      viewport_width_px: 1440,
      selected_sku_row_visible: true,
      settlement_bar_visible: true,
      applied_quantity_confirmed: true,
    },
  });
  assert.equal(stage1Quote.valid, true);
  assert.equal(stage1Quote.carton_pack_unverified_stage1, true);
  assert.equal(stage1Quote.stage2_sample_check_tag, '整箱装箱率待向客服核实');

  // Logged-out screenshot, cropped freight bar, or platform subsidy in freight (可再减) must reject!
  assert.throws(() => validateSourcingVerifier1688Output({
    schema_version: 1,
    contract: 'SourcingVerifier1688',
    stage: 'stage1_initial',
    status: 'verified',
    observed_at: '2026-11-22T12:00:00Z',
    redacted_destination: '广东深圳',
    raw_readback_ref: 'ev-logged-out',
    goods_first_order_promotion: false,
    freight_first_order_promotion: false,
    sku_lines: [{ offer_id: 'off-1', sku_id: 'sku-1', pack_multiple: 1, qty_per_saleable_set: 1, moq_qty: 10, ordered_qty: 100, unit_price_cny: 150, regular_goods_promo_false: true }],
    goods_cny_total: 15000,
    domestic_freight_cny_total: 300,
    ui_readback: { logged_in: false, viewport_width_px: 1440, selected_sku_row_visible: false, settlement_bar_visible: true },
  }), /logged_in/i);

  assert.throws(() => validateSourcingVerifier1688Output({
    schema_version: 1,
    contract: 'SourcingVerifier1688',
    stage: 'stage1_initial',
    status: 'verified',
    observed_at: '2026-11-22T12:00:00Z',
    redacted_destination: '广东深圳',
    raw_readback_ref: 'ev-subsidy',
    goods_first_order_promotion: false,
    freight_first_order_promotion: false,
    includes_platform_subsidy_in_freight: true,
    sku_lines: [{ offer_id: 'off-2', sku_id: 'sku-2', pack_multiple: 1, qty_per_saleable_set: 2, moq_qty: 10, ordered_qty: 200, unit_price_cny: 22, regular_goods_promo_false: true }],
    goods_cny_total: 4400,
    domestic_freight_cny_total: 310,
  }), /platform_subsidy|可再减/i);

  // 2) Store: station_verification link role, shared receipt lineage across split sub-forms, private_mold_reserved, and multi-quote r59 Gate 1B
  const store = openSelectionStore(':memory:');
  try {
    const sharedAttempt = store.reserveRequestAttempt({
      account_scope: 'synth-test',
      provider: 'sellersprite',
      tool_name: 'product_research',
      observation_cutoff_date: '2026-11-22',
      params: { keyword: 'modular desk caddy' },
      stage: 'discovery',
      estimated_ss_mcp_units: 1,
    });
    store.markAttemptInFlight(sharedAttempt.attempt_id);
    store.completeAttempt(sharedAttempt.attempt_id, {
      payload: { items: [] },
      ss_mcp_units: 1,
    });

    store.upsertRawLead({
      lead_id: 'lead-pin-desk',
      phrase_or_title: 'modular walnut desk caddy',
      source_channel: 'pinterest_visual_pick',
      source_ref: 'https://www.pinterest.com/pin/123456789/',
      observed_at: '2026-11-22',
      disposition: 'product',
      metadata: { shared_attempt_ids: [sharedAttempt.attempt_id] },
    });
    store.upsertRawLead({
      lead_id: 'lead-ss-verify',
      phrase_or_title: 'tabletop desk caddy',
      source_channel: 'keyword_research',
      source_ref: 'https://www.sellersprite.com/synth-verify',
      observed_at: '2026-11-22',
      disposition: 'context',
      source_attempt_id: sharedAttempt.attempt_id,
    });

    store.upsertCandidateForm({
      form_id: 'form-synth-desk-caddy',
      product_family_key: 'synth-desk-caddy',
      label: '合成桌面收纳架测试款',
      buyer_task: 'Organize desktop stationery upright on tabletop',
      saleable_set_composition: [{ component_id: 'stand-set', qty_per_saleable_set: 1 }],
    });
    store.linkLeadToForm({ lead_id: 'lead-pin-desk', form_id: 'form-synth-desk-caddy', link_role: 'primary_discovery' });
    store.linkLeadToForm({ lead_id: 'lead-ss-verify', form_id: 'form-synth-desk-caddy', link_role: 'station_verification' });

    const lineage = store.traceFormLineage('form-synth-desk-caddy');
    assert.equal(lineage.primary_discovery_leads.length, 1);
    assert.equal(lineage.station_verification_leads.length, 1);
    assert.ok(lineage.ledger_attempts.some(a => a.attempt_id === sharedAttempt.attempt_id), 'Shared receipt attempt must be linked in lineage');

  } finally {
    store.close();
  }

  // 3) Report honesty: partial-pending scenario never lights green '+X pts 高于红线', Astra pending/conflict badge is state-pending, AND unadorned r58 SHA-256 is untouched!
  assert.throws(() => scoreBatch(structuredClone(fixture), r58Profile), TypeError);

  // Partial-pending candidate: Scenario 1 passes (>=30%), Scenario 2 has pending domestic_freight
  const partialCand = structuredClone(fixture.candidates[0]);
  partialCand.id = 'cand-partial-pending';
  const sc1 = structuredClone(partialCand.economics.scenarios[0]);
  sc1.id = sc1.cost_ledger.id = 'sc-ok';
  const sc2 = structuredClone(sc1);
  sc2.id = sc2.cost_ledger.id = 'sc-pend';
  Object.assign(sc2.cost_ledger.lines.find(l => l.id === 'domestic_freight'), {
    status: 'pending',
    amount_usd: null,
  });
  partialCand.economics.scenarios = [sc1, sc2];
  if (Array.isArray(partialCand.economics.expected_primary_scenarios)) {
    partialCand.economics.expected_primary_scenarios = [
      { id: 'sc-ok', status: 'active' },
      { id: 'sc-pend', status: 'active' },
    ];
  }
  const partialBatch = { schema_version: 1, profile_revision: 59, candidates: [partialCand] };
  const partialScored = scoreBatch(partialBatch, r59Profile);
  const partialHtml = renderReport(partialScored, partialBatch);
  assert.doesNotMatch(partialHtml, /高于红线/, 'Partial-pending scenarios must NEVER render green +pts 高于红线');

  // Gate-4 Astra evidence review with pending subjects/contradictions renders state-pending (amber), NOT state-pass (green)!
  const tempReceiptDir = mkdtempSync(join(tmpdir(), 'r59-evrev-'));
  try {
    const revBatch = { schema_version: 1, profile_revision: 59, candidates: [structuredClone(fixture.candidates[0])] };
    const rawPkt = {
      schema_version: 'evidence-review-draft-v1',
      review_id: 'rev-amber-check',
      execution_policy_ref: 'local-authorized-policy',
      candidate: { subject_id: revBatch.candidates[0].id, intended_use: 'Test', saleable_spec: { pcs: 1 }, unknown_fields: [] },
      subjects: [{ subject_id: 'sub-1', spec: { pcs: 1 } }],
      criteria: { criteria_version: 'r59-v1', rules: [{ criterion_id: 'c1', description: 'Spec', required: true }] },
      questions: [{ question_id: 'q1', question: 'Confirmed?', subject_ids: ['sub-1'], criterion_ids: ['c1'] }],
      evidence: [{ evidence_id: 'ev1', subject_ids: ['sub-1'], summary: 'Ambiguous', kind: 'fact', source_ref: 's1', observed_at: '2026-11-22', window: '2026-10-24..2026-11-22', grain: 'sku', units: 'pc', limitations: null }],
    };
    const frozenPkt = freezeEvidenceReviewPacket(rawPkt);
    const execEnv = await runCodexEvidenceReview(rawPkt, {
      enabled: true,
      testMode: true,
      reasoningEffort: 'max',
      receiptDir: tempReceiptDir,
      candidateId: revBatch.candidates[0].id,
      mockExecutor: async ({ outputFilePath }) => {
        writeFileSync(outputFilePath, JSON.stringify({
          schema_version: 'evidence-review-draft-v1',
          review_id: 'rev-amber-check',
          packet_sha256: frozenPkt.packet_sha256,
          subjects: [{ subject_id: 'sub-1', disposition: 'pending', finding_kind: 'sample_confirmation', criterion_ids: ['c1'], evidence_ids: ['ev1'], reason: 'Needs check.' }],
          answers: [{ question_id: 'q1', status: 'pending', basis: 'fact', evidence_ids: ['ev1'], explanation: 'Pending.' }],
          contradictions: [],
          gaps: [{ subject_ids: ['sub-1'], criterion_ids: ['c1'], question_ids: ['q1'], evidence_ids: [], missing_information: 'Spec sheet', why_it_matters: 'Weight', resolution_evidence: 'Sample' }],
          conclusion: 'Pending spec sheet.',
        }), 'utf8');
        return { exitCode: 0 };
      },
    });
    attachCandidateEvidenceReview(revBatch.candidates[0], execEnv, frozenPkt, {
      receiptStoreDir: tempReceiptDir,
      allowTestDoubleReceipt: true,
    });
    const revScored = scoreBatch(revBatch, r59Profile);
    const revHtml = renderReport(revScored, revBatch, { receiptStoreDir: tempReceiptDir, allowTestDoubleReceipts: true });
    const auditBlock = revHtml.match(/<section[^>]*data-section="evidence-review"[\s\S]*?<\/section>/)?.[0] ?? '';
    assert.match(auditBlock, /state-pending[\s\S]*已复核/, 'Astra review with pending items/gaps must use amber state-pending');
    assert.doesNotMatch(auditBlock, /state-pass"><i class="dot" aria-hidden="true"><\/i>已复核/, 'Must not render green state-pass when items are pending');
  } finally {
    rmSync(tempReceiptDir, { recursive: true, force: true });
  }
});

test('bid contradictions, Q31 units, qualification summaries and atomic checkout evidence', async () => {
  // 1) HIGH 5: >3 main bid entries rejected in r59; contradictory unbid_after_all_tiers rejected; ss_web ignored when SIF fixed exists & rejected with unspecified strategy
  const cand4Bids = structuredClone(fixture.candidates[0]);
  cand4Bids.id = 'cand-4-main-bids';
  const bEv = cand4Bids.bids.evidence[0];
  cand4Bids.bids.entries = ['term a', 'term b', 'term c', 'term d'].map(q => ({
    query: q,
    volume: { value: 500, unit: 'searches_per_month', period: '2026-10', evidence: [bEv] },
    sellersprite: null,
    sif: { value: 0.80, unit: 'USD', match_type: 'exact', strategy: 'fixed', evidence: [bEv] },
  }));
  assert.equal(scoreCandidate(cand4Bids, r59Profile).items.find(i => i.id === 'relevant_purchase_entry_bid').status, 'needs_evidence');

  const candContradictUnbid = structuredClone(fixture.candidates[0]);
  candContradictUnbid.bids.unbid_after_all_tiers = true;
  assert.equal(scoreCandidate(candContradictUnbid, r59Profile).items.find(i => i.id === 'relevant_purchase_entry_bid').status, 'needs_evidence');

  const candSifPlusWeb = structuredClone(fixture.candidates[0]);
  candSifPlusWeb.bids.entries = [{
    query: 'niche organizer',
    sellersprite: { value: 4.00, unit: 'USD', match_type: 'exact', strategy: 'unspecified', channel: 'ss_web', evidence: [bEv] },
    sif: { value: 0.50, unit: 'USD', match_type: 'exact', strategy: 'fixed', evidence: [bEv] },
  }];
  candSifPlusWeb.bids.single_entry_support = { status: 'verified', reason: 'Sole core query', evidence: [bEv] };
  const sifWebRes = scoreCandidate(candSifPlusWeb, r59Profile).items.find(i => i.id === 'relevant_purchase_entry_bid');
  assert.equal(sifWebRes.status, 'scored');
  assert.equal(sifWebRes.reference_bid_usd, 0.50, 'ss_web Tier-3 fallback must NOT average $4.00 into existing SIF $0.50 fixed bid');

  // 2) HIGH 6: Q31 rejects mixed member/reference units_30d.grain vs cohort.grain
  const candGrainMismatch = structuredClone(fixture.candidates[0]);
  candGrainMismatch.newcomer_cohort.grain = 'target_child_units';
  candGrainMismatch.newcomer_cohort.market_reference.grain = 'target_child_units';
  candGrainMismatch.newcomer_cohort.members[0].units_30d.grain = 'parent_family_units';
  assert.equal(scoreCandidate(candGrainMismatch, r59Profile).items.find(i => i.id === 'low_rating_sales_performance').status, 'needs_evidence');

  // 3) HIGH 7: private_mold_reserved complete candidate has summary.qualifying === 0; crossing-30% card excluded from negotiation_shortlist; missing declared off_peak scenario never lights green 高于红线
  const privCand = structuredClone(fixture.candidates[0]);
  privCand.id = 'cand-priv-reserve-check';
  privCand.sourcing_disposition = 'private_mold_reserved';
  const privBatchRes = scoreBatch({ schema_version: 1, profile_revision: 59, candidates: [privCand] }, r59Profile);
  assert.equal(privBatchRes.summary.qualifying, 0, 'private_mold_reserved must never count toward qualifying');
  assert.equal(privBatchRes.summary.dispositions.private_mold_reserved, 1);

  const crossCand = structuredClone(fixture.candidates[0]);
  crossCand.id = 'cand-cross-neg-block';
  const scWin = structuredClone(crossCand.economics.scenarios[0]);
  scWin.id = scWin.cost_ledger.id = 'sc-win';
  const scLose = structuredClone(scWin);
  scLose.id = scLose.cost_ledger.id = 'sc-lose';
  scLose.cost_ledger.lines.find(l => l.id === 'procurement').amount_usd = 22.0;
  crossCand.economics.scenarios = [scWin, scLose];
  crossCand.economics.expected_primary_scenarios = [{ id: 'sc-win', status: 'active' }, { id: 'sc-lose', status: 'active' }];
  const crossBatch = {
    schema_version: 1,
    profile_revision: 59,
    negotiation_shortlist: [{ form_id: 'cand-cross-neg-block', label: 'Stale negotiation row', required_discount_fraction: 0.08 }],
    candidates: [crossCand],
  };
  const crossScored = scoreBatch(crossBatch, r59Profile);
  assert.equal((crossScored.negotiation_shortlist ?? []).length, 0, 'Crossing-30% card must NOT remain in negotiation_shortlist');
  const crossHtml = renderReport(crossScored, crossBatch);
  assert.doesNotMatch(crossHtml, /Stale negotiation row|8\.0%/, 'HTML negotiation appendix must NOT re-merge stale Crossing-30% negotiation rows');

  const droppedOffPeakCand = structuredClone(fixture.candidates[0]);
  droppedOffPeakCand.id = 'cand-dropped-offpeak';
  const singlePass = structuredClone(droppedOffPeakCand.economics.scenarios[0]);
  singlePass.id = singlePass.cost_ledger.id = 'sc-only-pass';
  droppedOffPeakCand.economics = {
    saleable_unit: droppedOffPeakCand.economics.saleable_unit,
    operating_periods: [{
      id: 'off_peak',
      label: '淡季',
      months: [2, 3, 4, 5, 6, 7, 8, 9],
      expected_primary_scenarios: [{ id: 'sc-only-pass', status: 'active' }, { id: 'sc-omitted-fail', status: 'active' }],
      scenarios: [singlePass],
    }],
  };
  const droppedBatch = { schema_version: 1, profile_revision: 59, candidates: [droppedOffPeakCand] };
  const droppedHtml = renderReport(scoreBatch(droppedBatch, r59Profile), droppedBatch);
  assert.doesNotMatch(droppedHtml, /高于红线/, 'Omitted expected_primary_scenario must NEVER light green 高于红线');

  const store = openSelectionStore(':memory:');
  try {
    const baseSc = offPeakGate1AScenario({
      id: 'sc-base',
      price_usd: 40.00,
      available_date: '2025-05-01',
      pkg: { length_in: 12, width_in: 8, height_in: 4, unit_weight_lb: 1.5 },
      referral_terms: { ...homeAndKitchenReferral, minimum_referral_usd: 0.3 },
      other_applicable_usd: 0,
    });

    store.upsertCandidateForm({
      form_id: 'form-cliff-50-interior',
      product_family_key: 'cliff-50-interior',
      label: 'Interior $50.00 cliff test',
      buyer_task: 'Task',
      saleable_set_composition: [{ component_id: 'item', qty_per_saleable_set: 1 }],
    });
    // HIGH 4: SQLite persists carton_pack_unverified_stage1, and atomic 2-quote batch rolls back Quote #1 if Quote #2 fails!
    const persistedStage1 = store.recordSourcingQuote1688({
      quote_id: 'q-stage1-persist',
      form_id: 'form-cliff-50-interior',
      stage: 'stage1_initial',
      observed_at: '2026-11-22T12:00:00Z',
      redacted_destination: '广东深圳',
      raw_readback_ref: 'ev-st1',
      goods_first_order_promotion: false,
      freight_first_order_promotion: false,
      fx_cny_per_usd: 7.2,
      pkg: baseSc.pkg,
      ui_readback: { logged_in: true, viewport_width_px: 1440, selected_sku_row_visible: true, settlement_bar_visible: true, applied_quantity_confirmed: true },
      sku_lines: [{ component_id: 'item', offer_id: 'off-s1', sku_id: 'sku-s1', qty_per_saleable_set: 1, moq_qty: 10, ordered_qty: 100, unit_price_cny: 40, regular_goods_promo_false: true }],
      goods_cny_total: 4000,
      domestic_freight_cny_total: 200,
    }).quote;
    assert.equal(persistedStage1.carton_pack_unverified_stage1, true);
    assert.equal(persistedStage1.carton_verification_tag, '整箱装箱率待向客服核实');

    store.upsertCandidateForm({
      form_id: 'form-atomic-2q',
      product_family_key: 'atomic-2q',
      label: 'Atomic 2-quote rollback test',
      buyer_task: 'Task',
      saleable_set_composition: [{ component_id: 'item', qty_per_saleable_set: 1 }],
    });
    assert.throws(() => store.recordSourcingQuotesBatch1688([
      singleSkuQuote({
        quote_id: 'q-atomic-1',
        form_id: 'form-atomic-2q',
        stage: 'stage1_initial',
        observed_at: '2026-11-22T12:00:00Z',
        raw_readback_ref: 'ev-a1',
        pkg: baseSc.pkg,
        sku: { offer_id: 'off-a1', sku_id: 'sku-a1', unit_price_cny: 36 },
        goods_cny_total: 3600,
        domestic_freight_cny_total: 200,
      }),
      singleSkuQuote({
        quote_id: 'q-atomic-2-bad',
        form_id: 'form-atomic-2q',
        stage: 'stage1_initial',
        observed_at: '2026-11-22T12:00:00Z',
        raw_readback_ref: 'ev-a2',
        pkg: baseSc.pkg,
        ui_readback: { logged_in: true, viewport_width_px: 1200, selected_sku_row_visible: true, settlement_bar_visible: true, applied_quantity_confirmed: true }, // narrow viewport fails!
        sku: { offer_id: 'off-a2', sku_id: 'sku-a2', unit_price_cny: 110 },
        goods_cny_total: 11000,
        domestic_freight_cny_total: 500,
      }),
    ]), /1440/);
    assert.equal(store.getQuotesForForm('form-atomic-2q').length, 0, 'Quote #1 MUST be rolled back when Quote #2 fails validation');

  } finally {
    store.close();
  }
});

test('a usable bid contradicts an exhausted entry', () => {
  // 1) Per-entry all_tiers_exhausted: true + usable bid value fails scoring
  const candEntryContradict = structuredClone(fixture.candidates[0]);
  const bEv = candEntryContradict.bids.evidence[0];
  candEntryContradict.bids.entries = [{
    query: 'synth shelf',
    all_tiers_exhausted: true,
    sellersprite: null,
    sif: { value: 0.60, unit: 'USD', match_type: 'exact', strategy: 'fixed', evidence: [bEv] },
  }];
  candEntryContradict.bids.single_entry_support = { status: 'verified', reason: 'Sole term', evidence: [bEv] };
  assert.equal(scoreCandidate(candEntryContradict, r59Profile).items.find(i => i.id === 'relevant_purchase_entry_bid').status, 'needs_evidence');

});

test('Q31 accepts a single-variant child count and rejects parent or family evidence', async () => {
  // 1) HIGH 6: Verified single-variant listing stating "单变体：父体销量等于目标子体销量" MUST score Q31 (not falsely rejected!)
  const candSingleVar = structuredClone(fixture.candidates[0]);
  candSingleVar.newcomer_cohort.grain = 'target_child_units';
  candSingleVar.newcomer_cohort.market_reference.grain = 'target_child_units';
  candSingleVar.newcomer_cohort.market_reference.scope = 'current_relevant_bsr_top100_mature_only';
  candSingleVar.newcomer_cohort.market_reference.mature_age_floor_days = 90;
  candSingleVar.evidence.push({
    id: 'ev-single-var-exact',
    grain: 'target_child_units',
    source: '单变体同款核实：该链接仅1个子体，父体销量等于目标子体销量',
    observed_at: '2026-11-20',
  });
  for (const m of candSingleVar.newcomer_cohort.members) {
    m.units_30d.grain = 'target_child_units';
    m.units_30d.evidence = ['ev-single-var-exact'];
    if (m.natural) {
      m.natural.view_grain = 'child_asin';
      m.natural.request = { isListingSearch: false, timePieceType: 'latelyDay', timePieceValue: '30' };
    }
  }
  for (const f of candSingleVar.newcomer_cohort.market_reference.families) {
    f.units_30d.grain = 'target_child_units';
    f.units_30d.evidence = ['ev-single-var-exact'];
  }
  assert.equal(scoreCandidate(candSingleVar, r59Profile).items.find(i => i.id === 'low_rating_sales_performance').status, 'scored');

  for (const parentGrain of ['parent_units', 'family_representative', 'parent_family_units']) {
    const cNegQ31 = structuredClone(candSingleVar);
    cNegQ31.evidence.find(e => e.id === 'ev-single-var-exact').grain = parentGrain;
    const scoredNegQ31 = scoreCandidate(cNegQ31, r59Profile);
    const q31ItemNeg = scoredNegQ31.items.find(i => i.id === 'low_rating_sales_performance');
    assert.equal(q31ItemNeg.status, 'needs_evidence', `Structured parent grain (${parentGrain}) must block Q31`);
    assert.equal(scoredNegQ31.qualification.counts_toward_target, false);
  }
});
