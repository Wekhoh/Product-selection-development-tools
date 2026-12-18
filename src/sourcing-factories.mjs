import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { invalid1688ReadbackField } from './contracts.mjs';
import {
  accessoryCompletion, bindSourcingQuotePricingInputs, screeningGoodsCnyTotal,
  extractNormalizedFactoryIdentityKeys,
  FACTORY_IDENTITY_FIELDS,
  resolveVerifiedFactoryKey,
  usesBareGoodsScreening,
} from './fba-calculator.mjs';

export const PASSED_1688_VISION_VERDICTS = Object.freeze(['match', 'exact_match', 'functional_match', 'approximate_match', 'comparable']);

export function selectedSkuConflict(attributes, vision = attributes.vision_inspection, inspected = attributes) {
  return attributes.selected_sku_matches_target === false || attributes.color_price_mismatch === true ||
    Boolean(attributes.target_color && attributes.selected_color && attributes.target_color !== attributes.selected_color &&
      !(vision?.spec_match_verdict === 'functional_match' && vision.sample_check_items?.length &&
        attributes.target_color === inspected.target_color && attributes.selected_color === inspected.selected_color));
}

export function kitVisionConflict(vision) {
  return vision?.spec_match_verdict === 'mismatch' ||
    (vision?.material_defect_kind != null && !['none', 'minor_accessory'].includes(vision.material_defect_kind));
}

export function acceptedKitVision(quote) {
  const vision = quote?.vision_inspection;
  return PASSED_1688_VISION_VERDICTS.includes(vision?.spec_match_verdict) &&
    ((vision.material_defect_kind === 'none' && vision.component_gaps?.length === 0) || Boolean(accessoryCompletion(quote))) &&
    !selectedSkuConflict(quote);
}

// Match the actual order against the base BOM. An estimate never creates a supplier SKU.
export function quotedComponents(expected, completion) {
  if (!completion || !expected) return expected;
  const base = expected.filter(c => !completion.component_ids.includes(c.component_id ?? c.id));
  return base.length ? base : expected;
}

const SUPPLIER_IDENTITY_PREFIXES = ['supplier_id:', 'seller_member_id:', 'company_name:'];

export function listingIds(source) {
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

// Resolve registered companies before matching partial identities. Several
// accounts on the same registration can corroborate different parts of a quote.
function supplierGroups(offers) {
  const companies = new Map();
  for (const [index, offer] of offers.entries()) {
    const keys = extractNormalizedFactoryIdentityKeys(offer);
    const id = keys.find(key => key.startsWith('credit_code:')) ?? index;
    if (!companies.has(id)) companies.set(id, { keys: new Set(), rows: [] });
    const company = companies.get(id);
    for (const key of keys) company.keys.add(key);
    for (const listing of listingIds(offer)) company.keys.add(`offer:${listing}`);
    company.rows.push(index);
  }

  // Match the least ambiguous links first. Otherwise a shared account can
  // join two shops before their own listings, inventing a third supplier.
  const matches = (a, b) => !a.keys.isDisjointFrom(b.keys) && !conflictsOnLegalIdentity(a.keys, b.keys);
  const entries = [...companies.values()];
  for (const entry of entries) {
    entry.options = entries.filter(other => other !== entry && matches(entry, other)).length;
    entry.identity = JSON.stringify([...entry.keys].sort());
  }
  entries.sort((a, b) => a.options - b.options || a.identity.localeCompare(b.identity));

  const groups = new Set();
  for (const entry of entries) {
    for (const group of groups) {
      if (!matches(entry, group)) continue;
      entry.keys = entry.keys.union(group.keys);
      entry.rows.push(...group.rows);
      groups.delete(group);
    }
    groups.add(entry);
  }
  return [...groups];
}

export function group1688FactoryAliases(offers = []) {
  // Only identity resolution changes order. Preserve priority and every backup.
  return supplierGroups(offers).map(group => group.rows.sort((a, b) => a - b))
    .sort((a, b) => a[0] - b[0]).map(rows => rows.map(index => offers[index]));
}

// Conflicting records stay separate for readback and reconciliation. They do
// not prove another supplier just because they could not be merged.
export function checkedSupplierCoverage(offers) {
  const groups = supplierGroups(offers);
  if (groups.length < 2) return { count: groups.length, sole: groups.length === 1 };
  const supported = new Map();
  for (const group of groups) {
    const keys = [...group.keys];
    const identity = keys.filter(k => SUPPLIER_IDENTITY_PREFIXES.some(prefix => k.startsWith(prefix)));
    if (!keys.some(k => k.startsWith('credit_code:')) && identity.length &&
        identity.every(k => groups.some(other => other !== group && other.keys.has(k)))) continue;
    const listings = keys.filter(k => k.startsWith('offer:')).sort();
    supported.set(listings.length ? JSON.stringify(listings) : group, new Set(listings));
  }
  // A shop's backup cannot turn a conflicting label on its original listing into another check.
  const checks = [...supported.values()];
  const count = checks.filter(ids => !ids.size || !checks.some(other => other !== ids && ids.isSubsetOf(other))).length;
  return { count: Math.max(1, count), sole: false };
}

// A supplier's listing can corroborate the SKU, never its shipping measurements.
export function ownerConfirmedSamplePackage(quote) {
  if (quote?.manual_owner_entry !== true || quote.package_confirmation_source !== 'owner_confirmed' || !quote.pkg) return null;
  const { pkg } = bindSourcingQuotePricingInputs({ pkg: quote.pkg });
  if (!pkg) return null;
  const measurements = {};
  for (const axis of ['length_in', 'width_in', 'height_in', 'length_cm', 'width_cm', 'height_cm']) {
    if (pkg[axis] != null) measurements[axis] = pkg[axis];
  }
  const pounds = pkg.unit_weight_lb ?? pkg.weight_lb;
  const kg = pkg.unit_weight_kg ?? pkg.weight_kg;
  if (pounds != null) measurements.unit_weight_lb = pounds;
  if (kg != null) measurements.unit_weight_kg = kg;
  if (pounds == null && kg == null) measurements.unit_weight_lb = (pkg.unit_weight_oz ?? pkg.weight_oz) / 16;
  return Object.values(measurements).every(value => Number.isFinite(value) && value > 0) ? measurements : null;
}

export function advisoryDomesticFreight(quote) {
  return quote.domestic_freight_advisory_cny_total ?? quote.domestic_shipping_total_cny ??
    (usesBareGoodsScreening(quote) ? quote.domestic_freight_cny_total ?? null : null);
}

export function completeQuoteSets(quote) {
  const sets = quote?.actual_complete_sets;
  return Number.isSafeInteger(sets) && sets >= BUSINESS_THRESHOLDS.min_order_units &&
    (quote.actual_sets == null || quote.actual_sets === sets) ? sets : null;
}

export function quoteCompetitionKey(quote) {
  if (quote.keep_parallel_spec === true || quote.supersede_same_spec === false) return null;
  return JSON.stringify([quote.form_id, quote.spec_version, quote.spec_variant_key ?? null]);
}

export function completionDisclosure(quote, quotes) {
  const completion = accessoryCompletion(quote);
  if (!completion) return null;
  const key = quoteCompetitionKey(quote);
  const reference = key && quotes.filter(q => quoteCompetitionKey(q) === key && !q.accessory_completion &&
    ['verified', 'superseded_uncompetitive'].includes(q.quote_status) && acceptedKitVision(q) &&
    q.ui_readback_verified && q.vision_receipt_sha256 && q.redacted_webp_sha256 && completeQuoteSets(q))
    .map(q => ({ quote_id: q.quote_id, cny: q.goods_cny_total / q.actual_complete_sets }))
    .sort((a, b) => a.cny - b.cny)[0];
  const base = quote.goods_cny_total / quote.actual_complete_sets;
  const price = screeningGoodsCnyTotal(quote) / quote.actual_complete_sets;
  const cny = x => '¥' + Number(x.toFixed(4));
  const note = '主件实报 ' + cny(base) + ' ＋ 小配件 ' + cny(completion.cost_cny_per_set) +
    ' ＝ 每套 ' + cny(price) + '（估算，待确认）' + (reference ? '，已核齐套报价 ' + cny(reference.cny) : '') +
    '。补齐依据为' + completion.basis + '。';
  return { quote_id: quote.quote_id, ...completion, screening_cny_per_set: price, ...(reference && { reference }), note };
}

// Both storage and read-only assembly compare regular goods per complete saleable set.
// Ties remain verified. Only a strictly more expensive quote loses its active status.
export function uncompetitiveQuoteIds(quotes) {
  const groups = new Map();
  for (const quote of quotes) {
    const key = quoteCompetitionKey(quote);
    const sets = completeQuoteSets(quote);
    if (!key || quote.quote_status !== 'verified' || !sets) continue;
    const total = screeningGoodsCnyTotal(quote);
    if (!Number.isFinite(total) || total < 0) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ id: quote.quote_id, price: total / sets });
  }
  const losers = new Set();
  for (const group of groups.values()) {
    const lowest = Math.min(...group.map(row => row.price));
    for (const row of group) if (row.price > lowest) losers.add(row.id);
  }
  return losers;
}

export function sourcingQuoteFromRow(row) {
  const { pkg_json, fx_cny_per_usd, ...quote } = row;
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
      if (parsedPlan?.accessory_completion) quote.accessory_completion = parsedPlan.accessory_completion;
      if (parsedPlan?.inspected_components?.length) quote.inspected_components = parsedPlan.inspected_components;
      if (parsedPlan?.sample_confirmation) quote.sample_confirmation = parsedPlan.sample_confirmation;
      if (parsedPlan?.keep_parallel_spec === true) quote.keep_parallel_spec = true;
      if (typeof parsedPlan?.supersede_same_spec === 'boolean') quote.supersede_same_spec = parsedPlan.supersede_same_spec;
      if (parsedPlan?.manual_owner_entry === true && parsedPlan.package_confirmation_source === 'owner_confirmed') {
        const pkg = ownerConfirmedSamplePackage({ ...parsedPlan, pkg: pkg_json ? JSON.parse(pkg_json) : parsedPlan.pkg });
        if (pkg) {
          quote.pkg = pkg;
          quote.package_confirmation_source = 'owner_confirmed';
        }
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
      quote.domestic_freight_advisory_cny_total = advisoryDomesticFreight(parsedPlan) ?? quote.domestic_freight_advisory_cny_total;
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
      ]) {
        if (quote[v2Key] === undefined && parsedPlan?.[v2Key] !== undefined) {
          quote[v2Key] = parsedPlan[v2Key];
        }
      }
    } catch { /* ignore */ }
  }
  quote.pricing_basis ??= 'bare_goods_1688';
  quote.domestic_freight_advisory_cny_total = advisoryDomesticFreight(quote);
  quote.supplier_role_signal ??= quote.vision_inspection?.supplier_role_signal;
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
  return usesBareGoodsScreening(quote ?? {});
}

function checkedRankedListing(quote, offer) {
  if (!listingIds(quote).includes(String(offer.offer_id))) return false;
  const checkedKeys = new Set(extractNormalizedFactoryIdentityKeys(quote));
  const rankedKeys = new Set(extractNormalizedFactoryIdentityKeys(offer));
  if (conflictsOnLegalIdentity(checkedKeys, rankedKeys)) return false;
  return !checkedKeys.isDisjointFrom(rankedKeys) || resolveVerifiedFactoryKey(quote) === resolveVerifiedFactoryKey(offer);
}

function matchesRankTarget(rankReceipt, form) {
  const scope = rankReceipt?.target_scope;
  return scope?.form_id === form.form_id && scope.spec_version === form.spec_version && scope.spec_sha256 === form.spec_sha256;
}

// Only the original specification can use an older shortlist without a binding.
export function rankingForSpec(ranking, form) {
  if (!ranking?.target_scope) return form.spec_version > 1 ? null : ranking;
  return matchesRankTarget(ranking, form) ? ranking : null;
}

// A failed listing rules out that link. Only a complete quote covers the supplier.
export function factoryOfferChoices(ranking, form, quotes, assessed = quotes) {
  if (!rankingForSpec(ranking, form)) return [];
  const bound = Boolean(ranking.target_scope);
  const shortlist = ranking.shortlist_to_open ?? ranking.shortlist;
  const ranked = ranking.ranked_offers ?? ranking.offers ?? [];
  const extra = bound && shortlist ? ranked.filter(row => ['eligible_to_open', 'cluster_backup_hold'].includes(row.action)) : [];
  const offers = [...(shortlist ?? ranked), ...extra].filter(row => row.offer_id && !row.demoted && row.action !== 'demoted_skip_click');
  const checked = new Set(quotes.flatMap(listingIds));
  const complete = assessed.filter(q => ['verified', 'superseded_uncompetitive'].includes(q.quote_status));
  // Older ranks can name the backup explicitly even when the two storefront IDs differ.
  const failed = checked.difference(new Set(complete.flatMap(listingIds)));
  const released = new Set((ranking.cluster_backup_offers ?? [])
    .filter(row => bound && failed.has(String(row.backup_for_offer_id))).map(row => row.offer_id));
  return group1688FactoryAliases([...complete, ...quotes, ...offers]).flatMap(group => {
    if (complete.includes(group[0])) return [];
    const remaining = group.filter(row => !quotes.includes(row) && !checked.has(String(row.offer_id)));
    if (bound && quotes.includes(group[0])) return remaining;
    return remaining.filter(row => row.action !== 'cluster_backup_hold' || released.has(row.offer_id)).slice(0, 1);
  });
}

export function factorySearchState(quotes, form, rankReceipt = null, asOf = null) {
  const checked = quotes.filter(q => q.form_id === form.form_id && q.spec_version === form.spec_version &&
    (!asOf || !q.expires_at || q.expires_at.slice(0, 10) >= asOf.slice(0, 10)) &&
    [0, false].includes(q.goods_first_order_promotion) && (isQuoteBareGoods(q) || [0, false].includes(q.freight_first_order_promotion)) &&
    q.ui_readback_verified === true && completeQuoteSets(q) &&
    ['verified', 'superseded_uncompetitive'].includes(q.quote_status));

  const validEntries = checked.filter(quote => extractNormalizedFactoryIdentityKeys(quote).length > 0);
  const { count, sole } = checkedSupplierCoverage(validEntries);

  const exhausted = Boolean(
    matchesRankTarget(rankReceipt, form) &&
    sole &&
    rankReceipt.contract === 'SearchOfferRanker1688' &&
    rankReceipt.valid === true &&
    rankReceipt.comparable_offers_exhausted === true &&
    Array.isArray(rankReceipt.ranked_offers) &&
    soleComparableFactory(rankReceipt.ranked_offers, rankReceipt.search_pages) &&
    rankReceipt.ranked_offers.some(offer =>
      offer.rank_tier === 'priority_complete_kit_factory' &&
      validEntries.some(quote => checkedRankedListing(quote, offer)),
    ),
  );
  return {
    checked_factory_quotes_count: count,
    checked_independent_factories_count: count,
    total_verified_quote_rows: validEntries.length,
    comparable_offers_exhausted: exhausted,
    needs_another_before_cost_kill: !exhausted && count < BUSINESS_THRESHOLDS.min_1688_factories_before_cost_kill,
  };
}
