import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BARE_GOODS_DISCLOSURE_ZH,
  BUSINESS_THRESHOLDS,
  BUSINESS_THRESHOLD_AUDIT_REGISTRY,
} from '../src/business-thresholds.mjs';
import { MAX_MONTHLY_LIMIT_CENTS } from '../src/openai/budget-ledger.mjs';
import { DEFAULT_CODEX_SERVICE_TIER } from '../src/openai/codex-runner.mjs';
import {
  FBA_2027_DEFAULT_OFF_PEAK_STORAGE_WINDOW,
  FBA_2027_DEFAULT_OFF_PEAK_WINDOW,
  FBA_2027_UNPUBLISHED_PEAK_WINDOW,
} from '../src/rates/index.mjs';
import { scoreNumericValue } from '../src/scoring.mjs';
import { validIsoDate } from '../src/utils/dates.mjs';
import { gate4SubjectAction } from '../src/business-thresholds.mjs';
import { buildEvidenceReviewPrompt, EVIDENCE_REVIEW_JSON_SCHEMA, freezeEvidenceReviewPacket,
  validateEvidenceReviewOutput } from '../src/openai/evidence-review.mjs';

const r59Profile = JSON.parse(
  readFileSync(new URL('../docs/design/reference-profile.r59.draft.json', import.meta.url), 'utf8'),
);

test('Gate-4 sends only the five documented contradictions back for recalculation', () => {
  const entry = BUSINESS_THRESHOLD_AUDIT_REGISTRY.gate4_recalculation_findings;
  assert.equal(entry?.confirmed_at, '2026-12-03T08:33:19+08:00');
  const hard = ['missing_accessory', 'wrong_dimensions', 'false_material_claim',
    'different_structure_or_function', 'incorrect_price_or_margin'];
  assert.deepEqual(entry.value, hard);
  const packet = freezeEvidenceReviewPacket({
    review_id: 'synthetic-gate-four', candidate: { subject_id: 'target', intended_use: 'Store glassware', saleable_spec: 'Glass jar' },
    subjects: [{ subject_id: 'peer', spec: 'Glass jar' }],
    criteria: { criteria_version: 'current', rules: [{ id: 'fit', description: 'Comparable sale unit' }] },
    questions: [{ id: 'spec', text: 'Does the sale unit match?', subject_ids: ['peer'], criterion_ids: ['fit'] }],
    evidence: [{ id: 'listing', subject_ids: ['peer'], summary: 'Observed listing and supplier package.',
      kind: 'fact', source_ref: 'synthetic-listing', observed_at: '2026-12-01', window: 'observed', grain: 'SKU',
      units: 'set', limitations: null }],
  });
  const prompt = buildEvidenceReviewPrompt(packet);
  assert.match(prompt, /borosilicate/i);
  assert.match(prompt, /stainless|steel/i);
  const kinds = EVIDENCE_REVIEW_JSON_SCHEMA.properties.subjects.items.properties.finding_kind.enum;
  for (const [kind, action] of [...hard.map(kind => [kind, 'recompute']), ['sample_confirmation', 'sample_confirmation']]) {
    assert.ok(kinds.includes(kind));
    const raw = { schema_version: packet.schema_version, review_id: packet.review_id, packet_sha256: packet.packet_sha256,
      subjects: [{ subject_id: 'peer', disposition: 'excluded', finding_kind: kind,
        criterion_ids: ['fit'], evidence_ids: ['listing'], reason: '商品材质标签与实际可见规格需要核对。' }],
      answers: [{ question_id: 'spec', status: 'answered', basis: 'fact', evidence_ids: ['listing'], explanation: '见商品细节。' }],
      contradictions: [], gaps: [], conclusion: '以同规格证据作为判断依据。' };
    const checked = validateEvidenceReviewOutput(packet, raw);
    assert.deepEqual(checked.review, raw, 'The signed review body remains verifiable');
    assert.equal(gate4SubjectAction(checked.subjects[0]), action);
  }
  assert.equal(gate4SubjectAction({ disposition: 'pending', reason: 'Listing has no stainless grade.' }), 'sample_confirmation');
  const historical = { disposition: 'excluded', evidence_ids: ['measured-peer'], reason: 'The documented size does not fit.' };
  assert.equal(gate4SubjectAction(historical), 'recompute');
  assert.equal(Object.hasOwn(historical, 'finding_kind'), false);
  assert.equal(gate4SubjectAction({ ...historical, finding_kind: 'sample_confirmation' }), 'sample_confirmation');
});

test('business-thresholds: every registered cutoff is deep-frozen with a verified confirmation date or zoned timestamp and provenance', () => {
  assert.equal(Object.isFrozen(BUSINESS_THRESHOLD_AUDIT_REGISTRY), true);
  assert.equal(Object.isFrozen(BUSINESS_THRESHOLDS), true);

  const keys = Object.keys(BUSINESS_THRESHOLD_AUDIT_REGISTRY);
  assert.ok(keys.length >= 30, 'Registry must cover all owner-confirmed business cutoffs');

  for (const key of keys) {
    const entry = BUSINESS_THRESHOLD_AUDIT_REGISTRY[key];
    assert.equal(Object.isFrozen(entry), true, `Registry entry "${key}" must be frozen`);
    assert.equal(
      validIsoDate(entry.confirmed_at) || (
        validIsoDate(entry.confirmed_at.slice(0, 10)) &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(entry.confirmed_at) &&
        Number.isFinite(Date.parse(entry.confirmed_at))
      ),
      true,
      `Registry entry "${key}" requires a valid YYYY-MM-DD confirmed_at date (fix in src/business-thresholds.mjs after owner confirmation).`,
    );
    assert.equal(
      typeof entry.provenance === 'string' && entry.provenance.trim().length >= 12,
      true,
      `Registry entry "${key}" requires explicit provenance citing owner decision / official source.`,
    );
    assert.equal(
      typeof entry.unit === 'string' && entry.unit.trim().length > 0,
      true,
      `Registry entry "${key}" requires an explicit unit.`,
    );
    assert.deepEqual(BUSINESS_THRESHOLDS[key], entry.value);
  }
});

test('business-thresholds: selection pull, sourcing and discovery parameters retain their signed values, units and dates', () => {
  const expected = [
    ['default_qualifying_card_limit', 10, 'cards', '2026-11-28'],
    ['comparable_demand_tail_stop_monthly_sales', 10, 'units_per_month', '2026-11-28'],
    ['min_1688_factories_before_cost_kill', 2, 'factories', '2026-11-28'],
    ['max_1688_factories_to_check', 3, 'factories', '2026-11-24'],
    ['kaiqi_carrier_bond_cny_per_kg', 1.0, 'CNY_per_kg', '2026-11-26'],
    ['kaiqi_wood_or_bamboo_surcharge_cny_per_kg', 1.0, 'CNY_per_kg', '2026-11-26'],
    ['kaiqi_magnetic_surcharge_cny_per_kg', 1.0, 'CNY_per_kg', '2026-11-26'],
    ['amazon_retail_share_low_max', 0.10, 'fraction', '2026-11-24'],
    ['amazon_retail_share_mid_max', 0.30, 'fraction', '2026-11-24'],
    ['amazon_retail_share_high_warning_min', 0.50, 'fraction', '2026-11-24'],
    ['category_bsr_sample_count', 100, 'products', '2026-12-03'],
    ['specific_design_rights_sample_pending_score', 1, 'points', '2026-12-12'],
    ['allow_crossing_auto_paid_step5', true, 'boolean', '2026-12-16'],
    ['supply_gap_low_rating_min_stars', 3.2, 'stars', '2026-11-29'],
    ['supply_gap_low_rating_max_stars', 4.1, 'stars', '2026-11-29'],
    ['boutique_storefront_min_parents', 5, 'parent_listings', '2026-11-26'],
    ['boutique_storefront_max_parents', 50, 'parent_listings', '2026-11-26'],
    ['boutique_storefront_min_active_share', 0.50, 'fraction', '2026-11-26'],
    ['boutique_storefront_min_monthly_revenue_usd', 30000, 'USD_per_month', '2026-11-26'],
    ['boutique_breakout_max_age_days', 180, 'days', '2026-11-26'],
    ['boutique_breakout_min_price_usd', 30.00, 'USD', '2026-11-26'],
    ['boutique_breakout_min_monthly_revenue_usd', 5000, 'USD_per_month', '2026-11-26'],
    ['etsy_handmade_reference_min_usd', 50.00, 'USD', '2026-11-26'],
    ['etsy_handmade_reference_max_usd', 120.00, 'USD', '2026-11-26'],
  ];
  for (const [key, value, unit, confirmedAt] of expected) {
    const entry = BUSINESS_THRESHOLD_AUDIT_REGISTRY[key];
    assert.ok(entry, `Register the signed threshold ${key} in src/business-thresholds.mjs.`);
    assert.deepEqual([entry.value, entry.unit, entry.confirmed_at], [value, unit, confirmedAt], key);
  }
});

test('business-thresholds: locked 4 hard kill lines, 21-item 100-pt rubric, 15-pt USD CPC anchors, 2027 windows, and normal-speed Codex default match active runtime', () => {
  // 4 hard kill lines
  assert.equal(BUSINESS_THRESHOLDS.minimum_reference_price_usd, 29.99);
  assert.equal(BUSINESS_THRESHOLDS.pre_ad_margin_floor, 0.30);
  assert.equal(BUSINESS_THRESHOLDS.children_statutory_max_age_years, 12);
  assert.equal(BUSINESS_THRESHOLDS.allow_strong_date_dependency, false);

  // Profile alignment (21 items, 100 points, 85 core + 15 post-sample, CPC anchors)
  const items = r59Profile.group_budgets.flatMap(g => g.items);
  assert.equal(items.length, BUSINESS_THRESHOLDS.scoring_item_count);
  assert.equal(r59Profile.total_budget, BUSINESS_THRESHOLDS.scoring_total_weight);
  assert.equal(
    BUSINESS_THRESHOLDS.scoring_objective_core_weight + BUSINESS_THRESHOLDS.scoring_remaining_post_sample_weight,
    BUSINESS_THRESHOLDS.scoring_total_weight,
  );
  assert.equal(r59Profile.reference_screening.comparable_reference_price.minimum_inclusive, BUSINESS_THRESHOLDS.minimum_reference_price_usd);
  assert.equal(r59Profile.reference_screening.margin.minimum, BUSINESS_THRESHOLDS.pre_ad_margin_floor);

  const bidItem = items.find(i => i.id === 'relevant_purchase_entry_bid');
  assert.equal(bidItem.weight, 15);
  assert.equal(bidItem.mapping.full_score_at_or_below, BUSINESS_THRESHOLDS.cpc_absolute_usd_anchors[0].max_bid_usd);
  assert.equal(
    bidItem.mapping.zero_score_at_or_above,
    BUSINESS_THRESHOLDS.cpc_absolute_usd_anchors[BUSINESS_THRESHOLDS.cpc_absolute_usd_anchors.length - 1].min_bid_usd,
  );
  assert.deepEqual(BUSINESS_THRESHOLDS.cpc_absolute_usd_anchors, [
    { max_bid_usd: 0.50, points: 15 },
    { bid_usd: 1.00, points: 12 },
    { bid_usd: 1.50, points: 9 },
    { bid_usd: 2.00, points: 6 },
    { bid_usd: 2.50, points: 3 },
    { min_bid_usd: 3.00, points: 0 },
  ]);
  for (const anchor of BUSINESS_THRESHOLDS.cpc_absolute_usd_anchors) {
    const bidVal = anchor.max_bid_usd ?? anchor.bid_usd ?? anchor.min_bid_usd;
    assert.ok(
      Math.abs(scoreNumericValue('relevant_purchase_entry_bid', bidVal, r59Profile) - anchor.points) < 1e-9,
      `CPC anchor $${bidVal} must score ${anchor.points} pts via scoreNumericValue`,
    );
  }
  // Also verify intermediate points $0.80 -> 13.2 pts and $2.50 -> 3.0 pts
  assert.ok(Math.abs(scoreNumericValue('relevant_purchase_entry_bid', 0.80, r59Profile) - 13.2) < 1e-9);
  assert.ok(Math.abs(scoreNumericValue('relevant_purchase_entry_bid', 2.50, r59Profile) - 3.0) < 1e-9);

  // Runtime wiring parity
  assert.equal(MAX_MONTHLY_LIMIT_CENTS, BUSINESS_THRESHOLDS.openai_monthly_limit_cents);
  assert.deepEqual(FBA_2027_DEFAULT_OFF_PEAK_WINDOW, BUSINESS_THRESHOLDS.fba_2027_off_peak_sales_window);
  assert.deepEqual(FBA_2027_DEFAULT_OFF_PEAK_STORAGE_WINDOW, BUSINESS_THRESHOLDS.fba_2027_off_peak_storage_window);
  assert.deepEqual(FBA_2027_UNPUBLISHED_PEAK_WINDOW, BUSINESS_THRESHOLDS.fba_2027_unpublished_q4_peak_window);
  assert.equal(BUSINESS_THRESHOLDS.codex_default_service_tier, 'default');
  assert.equal(DEFAULT_CODEX_SERVICE_TIER, 'default');
  assert.equal(BUSINESS_THRESHOLDS.codex_default_reasoning_effort, 'max');
  assert.equal(BUSINESS_THRESHOLDS.kaiqi_nationwide_sea_truck_base_cny_per_kg, 10.0);
  assert.equal(BUSINESS_THRESHOLD_AUDIT_REGISTRY.kaiqi_nationwide_sea_truck_base_cny_per_kg.confirmed_at, '2026-11-26');
  assert.equal(
    BARE_GOODS_DISCLOSURE_ZH,
    '当前按 1688 裸货价算，未含国内到深圳运费（常规约占 0.5%～1.5%，超大超重抛货拿样下单前实询）',
  );
});

test('business-thresholds: guard check blocks re-introduction of purged AI-invented cutoffs in src/', () => {
  const priceBandSrc = readFileSync(new URL('../src/price-band.mjs', import.meta.url), 'utf8');
  const wtSrc = readFileSync(new URL('../src/openai/workflow-tasks.mjs', import.meta.url), 'utf8');
  const discSrc = readFileSync(new URL('../src/discovery-channels.mjs', import.meta.url), 'utf8');
  const assemblySrc = readFileSync(new URL('../src/live-assembly.mjs', import.meta.url), 'utf8');
  const keepaSrc = readFileSync(new URL('../src/adapters/keepa.mjs', import.meta.url), 'utf8');
  const fbaSrc = readFileSync(new URL('../src/fba-calculator.mjs', import.meta.url), 'utf8');
  const econSrc = readFileSync(new URL('../src/economics.mjs', import.meta.url), 'utf8');

  assert.equal(
    /domestic_freight_rate_cny_per_kg|DOMESTIC_LTL_TABLE|domestic_freight_cap_cny_per_kg\s*=\s*(?:2\.5|3(?:\.0)?)\b/i.test(`${fbaSrc}\n${econSrc}`),
    false,
    'ADR-0002 forbids inventing a China domestic LTL rate table or ¥2.5/¥3/kg domestic-freight cutoffs in src/.',
  );

  assert.equal(
    /observed_count\s*>=\s*1[45]|latestRun\.count\s*>=\s*1[45]|regularMedianUsd\s*\*\s*0\.92|1\.12/.test(keepaSrc),
    false,
    'Unconfirmed 14/15-point or 8%/12% heuristic cutoffs must never appear in src/adapters/keepa.mjs.',
  );
  assert.equal(
    /\bB0[A-Z0-9]{8}\b/.test(keepaSrc),
    false,
    'Tracked src/adapters/keepa.mjs must never contain literal B0xxxxxxxx ASIN identifiers.',
  );

  assert.equal(
    /spiral_max_age_days\s*=\s*120|mature_peers_ge_120d|max_margin_spread_pp\s*=\s*12/.test(priceBandSrc),
    false,
    'Purged 120d newcomer / 12pp spread cutoffs must never reappear in src/price-band.mjs; use BUSINESS_THRESHOLDS.',
  );
  assert.equal(
    /veteranEligible\.length\s*>=\s*\d+/.test(priceBandSrc),
    false,
    'src/price-band.mjs must read min_veterans_before_growth_supplement from BUSINESS_THRESHOLDS instead of hardcoding veteranEligible.length >= 2 (Issue #11).',
  );
  assert.equal(
    /prohibitedThreshold\s*=\s*0\.5\b/.test(wtSrc),
    false,
    'Luna prohibitedThreshold must use BUSINESS_THRESHOLDS.luna_prohibited_threshold (0.70), never 0.5.',
  );
  assert.equal(
    /single_leaf_concentration/.test(discSrc),
    false,
    'Forced per-batch single_leaf_concentration alerts are retired; keep zero forced category dispersion caps.',
  );
  assert.equal(
    /\bsingle_channel_concentration\b/.test(discSrc),
    false,
    'Remove the retired single_channel_concentration warning from discovery coverage. No channel-share cutoff was approved.',
  );
  assert.equal(
    /\breturn_ratio\s*(?:=|:|\?\?|\|\|)\s*0?\.040*\b/.test(assemblySrc),
    false,
    'Remove the 4% return_ratio default from live assembly. An unobserved category return rate must stay null.',
  );
  assert.equal(
    Object.hasOwn(BUSINESS_THRESHOLDS, 'discovery_in_site_share') ||
      Object.hasOwn(BUSINESS_THRESHOLD_AUDIT_REGISTRY, 'discovery_in_site_share') ||
      /discovery_in_site_share|80%\s*station-internal|totalSlots\s*\*\s*0\.20/.test(discSrc),
    false,
    'Owner never approved an 80/20 discovery percentage quota; keep keyword-first + social-auxiliary qualitative without numeric 80/20 splits.',
  );
});
