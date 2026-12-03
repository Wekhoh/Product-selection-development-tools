import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { invalid1688ReadbackField } from './contracts.mjs';
import { evaluateSingleFactoryCompleteKit, resolveVerifiedFactoryKey } from './fba-calculator.mjs';

export const PASSED_1688_VISION_VERDICTS = Object.freeze(['match', 'exact_match', 'approximate_match', 'comparable']);

export function sourcingQuoteFromRow(row) {
  const { pkg_json, fx_cny_per_usd, ...quote } = row;
  if (pkg_json != null) quote.pkg = JSON.parse(pkg_json);
  if (fx_cny_per_usd != null) quote.fx_cny_per_usd = fx_cny_per_usd;
  if (quote.order_plan_json) {
    try {
      const parsedPlan = JSON.parse(quote.order_plan_json);
      if (parsedPlan?.carton_pack_unverified_stage1 === true) {
        quote.carton_pack_unverified_stage1 = true;
        quote.carton_verification_tag = parsedPlan.carton_verification_tag ?? '整箱装箱率待向客服核实';
      }
      if (parsedPlan?.vision_receipt_sha256) quote.vision_receipt_sha256 = parsedPlan.vision_receipt_sha256;
      if (parsedPlan?.vision_inspection) quote.vision_inspection = parsedPlan.vision_inspection;
      if (parsedPlan?.pkg_confirmed_by_factory === true) quote.pkg_confirmed_by_factory = true;
      if (parsedPlan?.ui_readback && typeof parsedPlan.ui_readback === 'object') {
        quote.ui_readback = parsedPlan.ui_readback;
        quote.ui_readback_verified = !invalid1688ReadbackField(parsedPlan.ui_readback, { allowQuantityAlias: true });
      } else if (parsedPlan?.ui_readback_verified === false) {
        quote.ui_readback_verified = false;
      }
      if (parsedPlan?.pricing_basis === 'bare_goods_1688' || parsedPlan?.pricing_basis === 'landed_domestic_explicit') {
        quote.pricing_basis = parsedPlan.pricing_basis;
      }
      if (parsedPlan?.domestic_freight_advisory_cny_total !== undefined) {
        quote.domestic_freight_advisory_cny_total = parsedPlan.domestic_freight_advisory_cny_total;
      }
      if (parsedPlan?.manual_owner_entry === true) {
        quote.manual_owner_entry = true;
      }
    } catch { /* ignore */ }
  }
  if (!quote.pricing_basis) {
    quote.pricing_basis = quote.domestic_freight_cny_total == null ? 'bare_goods_1688' : 'landed_domestic_explicit';
  }
  if (quote.domestic_freight_advisory_cny_total === undefined) {
    quote.domestic_freight_advisory_cny_total = null;
  }
  return quote;
}

// A shortlist is capped and may cover only one photograph or page. Exhaustion
// requires the complete observed page sequence and all of its ranked offers.
export function soleComparableFactory(rankedOffers, pages) {
  if (!Array.isArray(pages) || !pages.length) return false;
  const observedIds = new Set();
  for (const [index, page] of pages.entries()) {
    if (page?.page !== index + 1 || page.has_more !== (index < pages.length - 1) ||
        typeof page.receipt_ref !== 'string' || !page.receipt_ref.trim() || !Array.isArray(page.offer_ids)) return false;
    for (const id of page.offer_ids) observedIds.add(String(id));
  }
  if (observedIds.size !== rankedOffers.length || rankedOffers.some(row => !observedIds.has(row.offer_id))) return false;

  const comparable = [];
  let matched = false;
  for (const row of rankedOffers) {
    if (row.predicate_refused || row.choice_refused) return false;
    if (row.demoted === true && row.rank_tier !== 'priority_complete_kit_factory') continue;
    if (row.complete_kit_likely === false &&
        ['demote_bare_part_or_incomplete', 'demote_wrong_spec_or_material', 'demote_trading_or_low_fit'].includes(row.rank_tier)) continue;
    if (!row.canonical_factory_key) return false;
    comparable.push(row);
    if (row.rank_tier === 'priority_complete_kit_factory' && row.complete_kit_likely === true) matched = true;
  }
  return matched && evaluateSingleFactoryCompleteKit({ sku_lines: comparable }).is_single_factory_complete_kit;
}

export function isQuoteBareGoods(quote) {
  return Boolean(
    quote?.pricing_basis === 'bare_goods_1688' ||
    quote?.bare_goods_screening === true ||
    quote?.domestic_freight_cny_total === null ||
    quote?.domestic_freight_cny_total === undefined,
  );
}

export function factorySearchState(quotes, form, rankReceipt = null, asOf = null) {
  const checked = quotes.filter(q => q.form_id === form.form_id && q.spec_version === form.spec_version &&
    (!asOf || !q.expires_at || q.expires_at.slice(0, 10) >= asOf.slice(0, 10)) &&
    q.goods_first_order_promotion === 0 && (isQuoteBareGoods(q) || q.freight_first_order_promotion === 0) &&
    q.ui_readback_verified === true && q.actual_complete_sets >= BUSINESS_THRESHOLDS.min_order_units &&
    ['verified', 'superseded_uncompetitive'].includes(q.quote_status));
  // A factory can have several listings and the same listing can carry different factory aliases.
  let factories = [];
  for (const quote of checked) {
    const key = resolveVerifiedFactoryKey(quote);
    if (!key) continue;
    const identifiers = new Set([`factory:${key}`]);
    for (const line of JSON.parse(quote.sku_lines_json)) {
      if (line.offer_id != null) identifiers.add(`offer:${line.offer_id}`);
    }
    const overlapping = factories.filter(factory => !factory.isDisjointFrom(identifiers));
    factories = factories.filter(factory => !overlapping.includes(factory));
    factories.push(overlapping.reduce((merged, factory) => merged.union(factory), identifiers));
  }
  const scope = rankReceipt?.target_scope;
  const bound = scope?.form_id === form.form_id && scope.spec_version === form.spec_version &&
    scope.spec_sha256 === form.spec_sha256;
  const exhausted = bound && factories.length === 1 && rankReceipt.contract === 'SearchOfferRanker1688' &&
    rankReceipt.valid === true && rankReceipt.comparable_offers_exhausted === true &&
    Array.isArray(rankReceipt.ranked_offers) && soleComparableFactory(rankReceipt.ranked_offers, rankReceipt.search_pages) &&
    rankReceipt.ranked_offers.some(offer => offer.rank_tier === 'priority_complete_kit_factory' &&
      factories[0].has(`factory:${offer.canonical_factory_key}`) && factories[0].has(`offer:${offer.offer_id}`));
  return {
    checked_factory_quotes_count: factories.length,
    comparable_offers_exhausted: exhausted,
    needs_another_before_cost_kill: !exhausted && factories.length < BUSINESS_THRESHOLDS.min_1688_factories_before_cost_kill,
  };
}
