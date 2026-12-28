import { deepFreeze } from './utils/objects.mjs';

// Approved inputs for the current path. See docs/SPEC.md for the business rules.
export const BUSINESS_THRESHOLDS = deepFreeze({
  // 2026-11-26 · Approved Kaiqi nationwide sea-truck carrier bond, ADR-0001.
  kaiqi_carrier_bond_cny_per_kg: 1,
  // 2026-11-26 · Approved Kaiqi wood or bamboo surcharge, ADR-0001.
  kaiqi_wood_or_bamboo_surcharge_cny_per_kg: 1,
  // 2026-11-26 · Approved magnetic inspection estimate, ADR-0001.
  kaiqi_magnetic_surcharge_cny_per_kg: 1,
  // 2026-12-26 · Owner blueprint, 正式费用. Estimated net disbursement collection charge.
  collection_rate: 0.006,
  // 2026-12-23 · Owner blueprint, 常态售价与近期价格风险. Daily effective US quote history.
  pricing_history_days: 90,
  // 2026-12-23 · Owner blueprint, 常态售价与近期价格风险. Risk disclosure only.
  pricing_recent_days: 30,
  // 2026-12-23 · Owner blueprint, 价格可比性与竞品数量. Exclude the target parent.
  pricing_competitor_limit: 5,
  // 2026-11-24 · DECISIONS.md + 2026-11-24 4-hard-kill-lines closure (matched-spec price >= $29.99)
  minimum_reference_price_usd: 29.99,
  // 2026-11-24 · DECISIONS.md + 2026-11-12/2026-11-24 single-factory complete-kit refund-adjusted pre-ad margin >= 30%
  pre_ad_margin_floor: 0.3,
  // 2026-11-16 · DECISIONS.md >= 100 complete saleable sets regular non-first-order repeat quote to Shenzhen
  min_order_units: 100,
  // 2026-11-12 · DECISIONS.md 45-day average FBA stock / 30-day monthly sales (1.5 months)
  average_inventory_days: 45,
  // 2026-11-12 · DECISIONS.md 30-day monthly sales denominator for storage turnover
  monthly_sales_days_basis: 30,
  // 2026-11-12 · DECISIONS.md visible 15% of selling price ad sensitivity view (never folded into primary pre-ad margin)
  ad_sensitivity_fraction: 0.15,
  // 2026-11-23 · AGENTS.md >= 1440 px CSS viewport required for 1688 SKU + regular settlement bar readback
  min_1688_viewport_width_px: 1440,
  // 2026-12-03 · Owner Step 3 browser brief §1.3.2 requires a settlement readback at 1440 × 900 or larger.
  min_1688_viewport_height_px: 900,
  // 2026-11-24 · Owner blueprint, 采购调查怎样收口. A third supplier requires a concrete lead.
  max_1688_factories_to_check: 3,
  // 2026-11-28 · Owner blueprint, 采购调查怎样收口. Check a second supplier when any scenario falls short unless the offers are demonstrably exhausted.
  min_1688_factories_before_cost_kill: 2,
  // 2026-11-24 · US FBA 2027 Amazon-optimized $0 inbound placement requires >= 5 identical cartons + multi-warehouse headhaul basis
  amazon_optimized_min_cartons: 5,
  // 2026-11-24 · Owner 2026-11-24 item #5: single-side compression > 0 mm && <= 10 mm (1 cm) crossing FBA tier to >= 30% margin
  borderline_package_rescue_max_mm: 10,
  // 2026-11-24 · Owner 2026-11-24 item #1: sole default 2027 off-peak fulfillment/sales window
  fba_2027_off_peak_sales_window: { from: '2027-02-01', through: '2027-10-14' },
  // 2026-11-24 · Official Amazon 2027 off-peak monthly storage schedule (Feb–Sep $0.78/$0.56; Oct–Dec peak storage)
  fba_2027_off_peak_storage_window: { from: '2027-02-01', through: '2027-09-30' },
  // 2026-11-24 · Owner 2026-11-24 item #3: 2027 Q4 peak fulfillment margin left blank until Amazon publishes official rates
  fba_2027_unpublished_q4_peak_window: { from: '2027-10-15', through: '2028-01-14' },
  // 2026-11-24 · Official 2027 US FBA +3.5% fuel surcharge applied to base fulfillment rate only (never to non-SIPP packaging fee)
  fba_2027_fuel_multiplier: 1.035,
  // 2026-11-18 · Official US FBA <$10 Low-Price FBA boundary
  fba_2027_price_band_low_max_usd: 10,
  // 2026-11-24 · Official US FBA $10-$50 vs >$50 tier boundary (evaluated on list_price_usd when ongoing coupon is active)
  fba_2027_price_band_mid_max_usd: 50,
  // 2026-11-24 · Official Amazon ongoing coupon fee $5 per campaign / 100 units ($0.05/unit default) + 2.5% of net sales
  coupon_2027_campaign_flat_usd_per_100: 5,
  // 2026-11-24 · Official Amazon ongoing coupon variable redemption fee 2.5% of coupon-attributed sales
  coupon_2027_redemption_variable_fraction: 0.025,
  // 2026-11-24 · Audited Kaiqi US West A4 tariff: < 50 kg small-shipment surcharge threshold
  freight_a4_small_shipment_threshold_kg: 50,
  // 2026-11-20 · Audited Kaiqi US West A4 tariff: volumetric weight = L_cm * W_cm * H_cm / 6000
  freight_a4_volumetric_divisor: 6000,
  // 2026-11-26 · Owner 2026-11-26 confirmed (ADR-0001): Kaiqi 2026-10-19 SVIP Guangdong 50KG+ tax-included nationwide multi-warehouse sea-truck base rate before +¥1/kg bond & material surcharge, paired with steady-state >= 5 cartons $0 amazon_optimized placement
  kaiqi_nationwide_sea_truck_base_cny_per_kg: 10,
  // 2026-11-24 · Owner blueprint, 上架时间与定价资格 and 新品评分. Ordinary historical pricing starts on day 91.
  newcomer_max_age_days: 90,
  // 2026-11-24 · Owner blueprint, 竞品定价资格. Minimum representative monthly units for comparable offers only.
  zombie_min_monthly_sales: 10,
  // 2026-11-24 · Owner blueprint, 优惠券与每日有效售价. A promotion warning only.
  heavy_single_coupon_pct_threshold: 0.2,
  // 2026-11-18 · DECISIONS.md T_eff = max(T, 10) for verified non-empty T >= 0
  q31_min_effective_all_age_median_units: 10,
  // 2026-11-24 · Shared UTC calendar month ceiling including pending exposure, AGENTS.md.
  openai_monthly_limit_cents: 20000,
  // 2026-11-29 · Owner 2026-11-29 final upgrade sign-off: Direction 3 ss_supply_gap_low_rating aligned to 3.2-4.1 stars and >= $29.99
  supply_gap_low_rating_min_stars: 3.2,
  // 2026-11-29 · Owner 2026-11-29 final upgrade sign-off: Direction 3 ss_supply_gap_low_rating aligned to 3.2-4.1 stars and >= $29.99
  supply_gap_low_rating_max_stars: 4.1,
  // 2026-11-26 · Owner blueprint, 第二路选店依据. Breakout shop selection.
  boutique_breakout_max_age_days: 180,
});

export const BARE_GOODS_DISCLOSURE_ZH =
  '当前按 1688 裸货价算，未含国内到深圳运费（常规约占 0.5%～1.5%，超大超重抛货拿样下单前实询）';
