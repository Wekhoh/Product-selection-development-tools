import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { invalid1688ReadbackField } from './contracts.mjs';
import {
  extractNormalizedFactoryIdentityKeys,
  FACTORY_IDENTITY_FIELDS,
  resolveVerifiedFactoryKey,
} from './fba-calculator.mjs';

export const PASSED_1688_VISION_VERDICTS = Object.freeze(['match', 'exact_match', 'approximate_match', 'comparable']);

class DisjointSet {
  constructor(size) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }
  find(i) {
    let root = i;
    while (this.parent[root] !== root) root = this.parent[root];
    let cur = i;
    while (cur !== root) {
      const next = this.parent[cur];
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }
  union(a, b) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      if (ra < rb) this.parent[rb] = ra;
      else this.parent[ra] = rb;
    }
  }
}

const SUPPLIER_IDENTITY_PREFIXES = ['supplier_id:', 'seller_member_id:', 'company_name:'];

function listingIds(source) {
  let lines = source?.sku_lines;
  if (!Array.isArray(lines) && typeof source?.sku_lines_json === 'string') {
    try { lines = JSON.parse(source.sku_lines_json); } catch { /* legacy row without usable SKU lines */ }
  }
  return [source?.offer_id, ...(Array.isArray(lines) ? lines.map(line => line?.offer_id) : [])]
    .filter(id => id != null && String(id).trim())
    .map(id => String(id).trim());
}

function conflictsOnLegalIdentity(left, right) {
  const leftKeys = [...left];
  const rightKeys = [...right];
  const leftCreditCode = leftKeys.find(key => key.startsWith('credit_code:'));
  const rightCreditCode = rightKeys.find(key => key.startsWith('credit_code:'));
  // One registered company can operate several storefronts and seller accounts.
  if (leftCreditCode && rightCreditCode) return leftCreditCode !== rightCreditCode;
  return SUPPLIER_IDENTITY_PREFIXES.some(prefix => {
    const observedAliases = leftKeys.filter(key => key.startsWith(prefix));
    return observedAliases.length > 0 && rightKeys.some(key => key.startsWith(prefix)) &&
      !observedAliases.some(key => right.has(key));
  });
}

// Keep the input order for ranked offers. An observed shared identity or listing
// can connect aliases, subject to the recorded legal identities of the whole group.
export function group1688FactoryAliases(offers = []) {
  const aliases = offers.map(offer => new Set([
    ...extractNormalizedFactoryIdentityKeys(offer),
    ...listingIds(offer).map(id => `offer:${id}`),
  ]));
  const keysByRoot = aliases.map(keys => new Set(keys));
  const dsu = new DisjointSet(offers.length);
  const priorByAlias = new Map();

  for (const [index, keys] of aliases.entries()) {
    for (const key of keys) {
      const previous = priorByAlias.get(key) ?? [];
      for (const priorIndex of previous) {
        const first = dsu.find(priorIndex);
        const second = dsu.find(index);
        if (first === second || conflictsOnLegalIdentity(keysByRoot[first], keysByRoot[second])) continue;
        const root = Math.min(first, second);
        for (const otherKey of keysByRoot[Math.max(first, second)]) keysByRoot[root].add(otherKey);
        dsu.union(first, second);
      }
      previous.push(index);
      priorByAlias.set(key, previous);
    }
  }

  const groups = new Map();
  for (const [index, offer] of offers.entries()) {
    const root = dsu.find(index);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(offer);
  }
  return [...groups.values()];
}

export function sourcingQuoteFromRow(row) {
  const { pkg_json, fx_cny_per_usd, ...quote } = row;
  if (pkg_json != null) quote.pkg = JSON.parse(pkg_json);
  if (fx_cny_per_usd != null) quote.fx_cny_per_usd = fx_cny_per_usd;
  if (typeof quote.sensitive_freebie_flags_json === 'string' && quote.sensitive_freebie_flags_json.trim()) {
    try {
      const parsedFlags = JSON.parse(quote.sensitive_freebie_flags_json);
      if (parsedFlags && typeof parsedFlags === 'object' && !Array.isArray(parsedFlags)) {
        quote.sensitive_freebie_flags = parsedFlags;
      }
    } catch { /* ignore */ }
  }
  if (quote.order_plan_json) {
    try {
      const parsedPlan = JSON.parse(quote.order_plan_json);
      if (Number.isFinite(parsedPlan?.regular_goods_cny_total) && parsedPlan.regular_goods_cny_total >= 0) {
        quote.regular_goods_cny_total = parsedPlan.regular_goods_cny_total;
        quote.goods_cny_total = parsedPlan.regular_goods_cny_total;
      }
      if (parsedPlan?.carton_pack_unverified_stage1 === true) {
        quote.carton_pack_unverified_stage1 = true;
        quote.carton_verification_tag = parsedPlan.carton_verification_tag ?? '整箱装箱率待向客服核实';
      }
      if (parsedPlan?.vision_receipt_sha256) quote.vision_receipt_sha256 = parsedPlan.vision_receipt_sha256;
      if (parsedPlan?.vision_inspection) quote.vision_inspection = parsedPlan.vision_inspection;
      if (parsedPlan?.pkg_confirmed_by_factory === true) quote.pkg_confirmed_by_factory = true;
      if (parsedPlan?.bare_product_set_weight_g > 0) quote.bare_product_set_weight_g = parsedPlan.bare_product_set_weight_g;
      if (parsedPlan?.package_clamped_to_bare_envelope) {
        quote.pkg_confirmed_by_factory = false;
        quote.package_clamped_to_bare_envelope = true;
        quote.outer_dimensions_mm = parsedPlan.outer_dimensions_mm;
      }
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
      for (const v2Key of [
        ...FACTORY_IDENTITY_FIELDS,
        'visual_mold_or_photo_cluster_id',
        'code_image_cluster_id',
        'cloned_from_prior_cluster_id',
        'supplier_role_signal',
        'destination_province',
        'destination_city',
        'bare_product_pkg',
        'packaging_trim_feasibility',
      ]) {
        if (quote[v2Key] === undefined && parsedPlan?.[v2Key] !== undefined) {
          quote[v2Key] = parsedPlan[v2Key];
        }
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
  if (!Array.isArray(pages) || !pages.length || !Array.isArray(rankedOffers)) return false;
  const observedIds = new Set();
  for (const [index, page] of pages.entries()) {
    if (page?.page !== index + 1 || page.has_more !== (index < pages.length - 1) ||
        typeof page.receipt_ref !== 'string' || !page.receipt_ref.trim() || !Array.isArray(page.offer_ids)) return false;
    for (const id of page.offer_ids) observedIds.add(String(id));
  }
  if (observedIds.size !== rankedOffers.length || rankedOffers.some(row => !observedIds.has(String(row?.offer_id ?? '')))) {
    return false;
  }

  const comparable = [];
  let matched = false;
  for (const row of rankedOffers) {
    if (row.predicate_refused || row.choice_refused) return false;
    const clearlyNonComparableSpec = row.complete_kit_likely === false &&
      (row.demoted === true || ['demote_bare_part_or_incomplete', 'demote_wrong_spec_or_material', 'demote_trading_or_low_fit'].includes(row.rank_tier));
    if (clearlyNonComparableSpec) continue;
    // Never skip a `complete_kit_likely: true` offer merely because Luna guessed `demote_trading_or_low_fit` or `demoted: true`!
    comparable.push(row);
    if (row.rank_tier === 'priority_complete_kit_factory' && row.complete_kit_likely === true) matched = true;
  }
  if (!matched || comparable.length === 0) return false;

  return comparable.every(row => extractNormalizedFactoryIdentityKeys(row).length > 0) &&
    group1688FactoryAliases(comparable).length === 1;
}

export function isQuoteBareGoods(quote) {
  return Boolean(
    quote?.pricing_basis === 'bare_goods_1688' ||
    quote?.bare_goods_screening === true ||
    quote?.domestic_freight_cny_total === null ||
    quote?.domestic_freight_cny_total === undefined,
  );
}

function checkedRankedListing(quote, offer) {
  if (!listingIds(quote).includes(String(offer.offer_id))) return false;
  const checkedKeys = new Set(extractNormalizedFactoryIdentityKeys(quote));
  const rankedKeys = new Set(extractNormalizedFactoryIdentityKeys(offer));
  if (conflictsOnLegalIdentity(checkedKeys, rankedKeys)) return false;
  return !checkedKeys.isDisjointFrom(rankedKeys) || resolveVerifiedFactoryKey(quote) === resolveVerifiedFactoryKey(offer);
}

export function factorySearchState(quotes, form, rankReceipt = null, asOf = null) {
  const checked = quotes.filter(q => q.form_id === form.form_id && q.spec_version === form.spec_version &&
    (!asOf || !q.expires_at || q.expires_at.slice(0, 10) >= asOf.slice(0, 10)) &&
    q.goods_first_order_promotion === 0 && (isQuoteBareGoods(q) || q.freight_first_order_promotion === 0) &&
    q.ui_readback_verified === true && q.actual_complete_sets >= BUSINESS_THRESHOLDS.min_order_units &&
    ['verified', 'superseded_uncompetitive'].includes(q.quote_status));

  const scope = rankReceipt?.target_scope;
  const bound = scope?.form_id === form.form_id && scope.spec_version === form.spec_version &&
    scope.spec_sha256 === form.spec_sha256;
  const validEntries = checked.filter(quote => extractNormalizedFactoryIdentityKeys(quote).length > 0);
  const factories = group1688FactoryAliases(validEntries);

  const exhausted = Boolean(
    bound &&
    factories.length === 1 &&
    rankReceipt.contract === 'SearchOfferRanker1688' &&
    rankReceipt.valid === true &&
    rankReceipt.comparable_offers_exhausted === true &&
    Array.isArray(rankReceipt.ranked_offers) &&
    soleComparableFactory(rankReceipt.ranked_offers, rankReceipt.search_pages) &&
    rankReceipt.ranked_offers.some(offer =>
      offer.rank_tier === 'priority_complete_kit_factory' &&
      factories[0].some(quote => checkedRankedListing(quote, offer)),
    ),
  );
  return {
    checked_factory_quotes_count: factories.length,
    checked_independent_factories_count: factories.length,
    total_verified_quote_rows: validEntries.length,
    comparable_offers_exhausted: exhausted,
    needs_another_before_cost_kill: !exhausted && factories.length < BUSINESS_THRESHOLDS.min_1688_factories_before_cost_kill,
  };
}
