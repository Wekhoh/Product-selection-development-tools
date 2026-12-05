/**
 * SIF adapter: 3-Tier Progressive Suggested Bid plan extraction & long-tail opportunistic routing.
 */
import { normalizeQueryKey } from '../utils/objects.mjs';
import { BUSINESS_THRESHOLDS } from '../business-thresholds.mjs';

const finite = v => typeof v === 'number' && Number.isFinite(v);
// A real CPC exact bid in USD is strictly positive (`> 0`); `$0` / `0` means unbid and must never count as an active bid!
const bidPoint = value => finite(value) && value > 0;

/**
 * Separate parent-ASIN vs child-ASIN SIF traffic lookup keys so `isListingSearch: true` (parent family)
 * and `isListingSearch: false` (child ASIN) receipts never overwrite one another in lookup maps.
 */
export function buildSifTrafficLookupKey(asin, { isListingSearch = false, viewGrain = null } = {}) {
  const cleanAsin = typeof asin === 'string' ? asin.trim().toUpperCase() : '';
  if (!cleanAsin) return null;
  const isParent = isListingSearch === true || viewGrain === 'parent_asin' || viewGrain === 'listing_family';
  return `${isParent ? 'parent' : 'child'}:${cleanAsin}`;
}

function sellerSpritePoint(row) {
  const ss = row.ss_row ?? row;
  return [ss.exactPpc, ss.ppc?.exact?.value, row.ss_exact_usd,
    row.provider !== 'sif' ? ss.exact_bid_usd : null].find(bidPoint) ?? null;
}

function sifSignals(row) {
  return row.sif_row?.supporting_signals ?? row.sif_row ?? row.supporting_signals ?? row;
}

function sifFixedPoint(row) {
  const fixed = sifSignals(row).cpc_fixed_exact;
  if (bidPoint(fixed)) return fixed;
  return row.provider === 'sif' && bidPoint(row.exact_bid_usd) ? row.exact_bid_usd : null;
}

export function exactBidStatus(row) {
  const signals = sifSignals(row);
  const prices = [row.exact_bid_usd, sellerSpritePoint(row), sifFixedPoint(row), signals.cpc_raise_exact];
  if (row.bid_status === 'bid' || prices.some(bidPoint)) return 'bid';
  const observedEmptySifBids = signals.cpc_fixed_exact === null && signals.cpc_raise_exact === null;
  if (row.bid_status === 'unbid' || row.unbid_after_all_tiers === true || row.all_tiers_exhausted === true ||
      observedEmptySifBids) return 'unbid';
  return 'unknown';
}

export function isOpportunisticTerm(query, bidStatus) {
  return bidStatus === 'unbid' && query.trim().split(/\s+/).length >= BUSINESS_THRESHOLDS.cpc_opportunistic_min_words;
}

export function aggregatePurchaseQueries(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = normalizeQueryKey(row?.query);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, { key, query: row.query, rows: [], spellings: new Set() });
    const group = groups.get(key);
    group.rows.push(row);
    group.spellings.add(row.query);
  }
  for (const group of groups.values()) {
    const statuses = group.rows.map(exactBidStatus);
    group.bid_status = statuses.includes('bid') ? 'bid' : statuses.every(s => s === 'unbid') ? 'unbid' : 'unknown';
  }
  return groups;
}

// Preserve the selected core of an all-unbid niche. A receipt-only caller
// supplies its ordered queries; the selector also supplies its preferred core.
export function partitionPurchaseQueries(groups, { preferredCore } = {}) {
  const main = groups.filter(group => !isOpportunisticTerm(group.query, group.bid_status));
  if (!main.length) {
    const preferred = preferredCore && groups.filter(group => preferredCore.has(group.key));
    const fallback = preferredCore ? groups.slice(0, 1) : groups;
    main.push(...(preferred?.length ? preferred : fallback).slice(0, BUSINESS_THRESHOLDS.cpc_tier1_max_core_entries));
  }
  const retained = new Set(main.map(group => group.key));
  return { main, opportunistic: groups.filter(group => !retained.has(group.key)) };
}

/**
 * Build a Revision 59 3-Tier Progressive Bid payload from raw SIF & SellerSprite rows:
 *  - Tier 1: keeps 1–3 searched mid-core purchase terms in `entries`; moves unbid 5+-word ultra-long-tail terms to `long_tail_opportunistic_terms[]`.
 *  - Tier 2: prefers SIF `cpc_fixed_exact`, automatically falling back to SIF `cpc_raise_exact` (`up_and_down`) when fixed exact is absent.
 *  - Tier 3: supports `entry_scope: 'parent_functional_proxy'` or `unbid_after_all_tiers: true`.
 */
export function extractSifThreeTierBidPlan({
  queries = [],
  evidence = [],
  marketplace = 'US',
  currency = 'USD',
  volume_period = null,
  selection_reason = '3-Tier Progressive Suggested Bid auto-extracted from raw receipts.',
  entry_scope = null,
  proxy_reason = null,
  unbid_after_all_tiers = null,
  unbid_reason = null,
} = {}) {
  const entries = [];
  const opportunistic = [];
  const mainQueriesMeta = [];
  const groups = aggregatePurchaseQueries(Array.isArray(queries) ? queries : []);
  const partition = partitionPurchaseQueries([...groups.values()]);
  for (const group of partition.opportunistic) {
    opportunistic.push({
      query: group.query.trim(),
      volume: group.rows.find(row => finite(row.monthly_searches))?.monthly_searches ?? null,
      note: '超长尾蓝海捡漏词（同行未单独建精准词组，不锁死主词竞价 15 分）',
    });
  }
  for (const group of partition.main) {
    const { rows } = group;
    const queryText = group.query.trim();
    const monthlySearches = rows.find(row => finite(row.monthly_searches))?.monthly_searches;
    const ssRow = rows.find(row => row.ss_channel !== 'ss_web' && sellerSpritePoint(row) !== null)
      ?? rows.find(row => sellerSpritePoint(row) !== null) ?? {};
    const ssExact = sellerSpritePoint(ssRow);
    const ss = ssRow.ss_row ?? ssRow;
    const ssLow = [ss.minExactPpc, ss.ppc?.exact?.min].find(bidPoint) ?? null;
    const ssHigh = [ss.maxExactPpc, ss.ppc?.exact?.max].find(bidPoint) ?? null;
    const ssStrategy = ssRow.ss_strategy ?? 'unspecified';

    const fixedRow = rows.find(row => sifFixedPoint(row) !== null) ?? {};
    const fixed = sifSignals(fixedRow);
    const raise = sifSignals(rows.find(row => bidPoint(sifSignals(row).cpc_raise_exact)) ?? {});
    const sifFixed = sifFixedPoint(fixedRow);
    const sifFixedLow = finite(fixed.cpc_fixed_exact_low) ? fixed.cpc_fixed_exact_low : null;
    const sifFixedHigh = finite(fixed.cpc_fixed_exact_high) ? fixed.cpc_fixed_exact_high : null;
    const sifRaise = bidPoint(raise.cpc_raise_exact) ? raise.cpc_raise_exact : null;
    const sifRaiseLow = finite(raise.cpc_raise_exact_low) ? raise.cpc_raise_exact_low : null;
    const sifRaiseHigh = finite(raise.cpc_raise_exact_high) ? raise.cpc_raise_exact_high : null;

    const hasSifTier1Or2 = sifFixed !== null || sifRaise !== null;
    // Tier 3a (`ss_web`) is strictly a fallback when Tier 1/2 lack exact bids; ignore ss_web when SIF Tier 1/2 already returned an exact point!
    const effectiveSsExact = (ssRow.ss_channel === 'ss_web' && hasSifTier1Or2) ? null : ssExact;
    const hasAnyExactBid = effectiveSsExact !== null || hasSifTier1Or2;

    const rowHasPositiveBid = row => [row.exact_bid_usd, sellerSpritePoint(row), sifFixedPoint(row), sifSignals(row).cpc_raise_exact].some(bidPoint);
    // Only mark `exhausted` when ALL rows in the group are unbid, OR when the VERY SAME row self-contradicts by declaring
    // `all_tiers_exhausted: true` alongside a positive bid; a secondary unbid source's `all_tiers_exhausted: true` NEVER wipes a primary positive bid!
    const selfContradictoryRow = rows.some(
      row => (row.unbid_after_all_tiers === true || row.all_tiers_exhausted === true) && rowHasPositiveBid(row),
    );
    const exhausted = selfContradictoryRow || (
      !hasAnyExactBid &&
      rows.some(row => row.unbid_after_all_tiers === true || row.all_tiers_exhausted === true)
    );

    const entry = {
      query: queryText,
      ...(finite(monthlySearches) && volume_period ? {
        volume: {
          value: monthlySearches,
          unit: 'searches_per_month',
          period: volume_period,
          evidence,
        },
      } : {}),
      sellersprite: effectiveSsExact !== null ? {
        value: effectiveSsExact,
        ...(ssLow !== null && ssHigh !== null ? { low: ssLow, high: ssHigh } : {}),
        unit: 'USD',
        match_type: 'exact',
        strategy: ssStrategy,
        ...(ssRow.ss_channel ? { channel: ssRow.ss_channel } : {}),
        evidence,
      } : null,
      sif: sifFixed !== null ? {
        value: sifFixed,
        ...(sifFixedLow !== null && sifFixedHigh !== null ? { low: sifFixedLow, high: sifFixedHigh } : {}),
        unit: 'USD',
        match_type: 'exact',
        strategy: 'fixed',
        evidence,
      } : sifRaise !== null ? {
        value: null,
        cpc_raise_exact: sifRaise,
        ...(sifRaiseLow !== null && sifRaiseHigh !== null ? {
          cpc_raise_exact_low: sifRaiseLow,
          cpc_raise_exact_high: sifRaiseHigh,
        } : {}),
        unit: 'USD',
        match_type: 'exact',
        strategy: 'up_and_down',
        evidence,
      } : null,
      ...(exhausted ? { all_tiers_exhausted: true } : {}),
    };
    entries.push(entry);
    mainQueriesMeta.push({ hasAnyExactBid, exhausted });
  }

  const allMainQueriesExhausted = mainQueriesMeta.length > 0 &&
    mainQueriesMeta.every(m => !m.hasAnyExactBid && m.exhausted);
  const anyContradictoryExhausted = mainQueriesMeta.some(m => m.hasAnyExactBid && m.exhausted);
  const resolvedUnbidAfterAllTiers = unbid_after_all_tiers === true || allMainQueriesExhausted || anyContradictoryExhausted;

  return {
    marketplace,
    currency,
    match_type: 'exact',
    ...(volume_period ? { volume_period } : {}),
    selection_reason,
    evidence,
    ...(entry_scope ? { entry_scope } : {}),
    ...(proxy_reason ? { proxy_reason } : {}),
    ...(resolvedUnbidAfterAllTiers ? { unbid_after_all_tiers: true } : {}),
    ...(unbid_reason ? { unbid_reason } : {}),
    entries,
    ...(opportunistic.length > 0 ? { long_tail_opportunistic_terms: opportunistic } : {}),
  };
}

