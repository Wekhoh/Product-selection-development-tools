import { DEFAULT_R59_UI_READBACK } from './test-fixtures.mjs';

export function makeSingleSkuCheckout({ sku, ...checkout }) {
  const skuLine = {
    qty_per_saleable_set: 1,
    pack_multiple: 1,
    moq_qty: 100,
    ordered_qty: 100,
    regular_goods_promo_false: true,
    ...sku,
  };
  return {
    redacted_destination: '广东深圳',
    ui_readback: { ...DEFAULT_R59_UI_READBACK },
    goods_first_order_promotion: false,
    freight_first_order_promotion: false,
    sku_lines: [skuLine],
    goods_cny_total: skuLine.unit_price_cny * skuLine.ordered_qty,
    ...checkout,
  };
}

function standardReferralTerms() {
  return {
    referral_fraction: 0.15,
    refund_admin_fraction: 0.20,
    refund_admin_cap_usd: 5.0,
    minimum_referral_usd: 0.30,
  };
}

export function makeStandardGate1AScenario(overrides = {}) {
  return {
    profile_revision: 59,
    id: 'off-peak-standard',
    pkg: { length_in: 10, width_in: 6, height_in: 2, weight_lb: 1.5 },
    price_usd: 54.99,
    fx_cny_per_usd: 7.0,
    refund_fraction: 0.04,
    physical_return_fraction: 0.04,
    fee_category: 'Tools & Home Improvement',
    referral_terms: standardReferralTerms(),
    headhaul_usd: 2.20,
    collection_rate: 0.006,
    sales_window: { from: '2027-02-01', through: '2027-09-30' },
    storage_window: { from: '2027-02-01', through: '2027-09-30' },
    inbound_window: { from: '2027-01-20', through: '2027-02-01' },
    is_apparel: false,
    is_dangerous_goods: false,
    is_sipp: false,
    ...overrides,
  };
}
