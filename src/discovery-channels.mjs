// Discovery sources and promotion tracks used by the reservoir.
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';

const EXTERNAL_RECEIPT_PROVIDERS = Object.freeze(['exa', 'openai_web_search', 'local_browser']);

export const OPPORTUNITY_TYPES = Object.freeze([
  'growth',
  'steady',
  'supply_gap',
  'unclassified',
]);

export const PROMOTION_TRACKS = Object.freeze([
  'track_a_resonance',
  'track_b_breakout',
  'track_c_steady_sample',
]);

export const DISCOVERY_ROUTES = Object.freeze([
  'social_cross_platform',
  'demand_signals_trends',
  'supply_factory_cold_start',
  'in_site_product_market',
  'competitor_keyword_expansion',
]);

export const DISCOVERY_CHANNELS = Object.freeze({
  ss_product_listing: Object.freeze({
    channel_id: 'ss_product_listing', direction: 2, label: 'Observed Amazon Product Listings',
    route: 'in_site_product_market', entry_group: 'in_site', provider: 'sellersprite',
    non_keyword_origin: true, default_opportunity_types: Object.freeze(['unclassified']),
  }),
  ss_boutique_storefront_mining: Object.freeze({
    channel_id: 'ss_boutique_storefront_mining',
    direction: 2,
    label: 'Boutique Multi-Product Storefront Mining',
    route: 'in_site_product_market',
    entry_group: 'in_site',
    provider: 'sellersprite',
    tool_hint: 'Paginate parent listings and verify organic breakout sales with SIF. Trial observations only.',
    trial_baseline: Object.freeze({
      min_parents: BUSINESS_THRESHOLDS.boutique_storefront_min_parents,
      max_parents: BUSINESS_THRESHOLDS.boutique_storefront_max_parents,
      min_active_share: BUSINESS_THRESHOLDS.boutique_storefront_min_active_share,
      min_monthly_revenue_usd: BUSINESS_THRESHOLDS.boutique_storefront_min_monthly_revenue_usd,
      breakout_max_age_days: BUSINESS_THRESHOLDS.boutique_breakout_max_age_days,
      breakout_min_price_usd: BUSINESS_THRESHOLDS.boutique_breakout_min_price_usd,
      breakout_min_monthly_revenue_usd: BUSINESS_THRESHOLDS.boutique_breakout_min_monthly_revenue_usd,
    }),
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['steady', 'growth']),
  }),
  '1688_rising_potential_lists': Object.freeze({
    channel_id: '1688_rising_potential_lists',
    direction: 4,
    label: '1688 Domestic Rising & Potential Lists',
    route: 'supply_factory_cold_start',
    entry_group: 'factory_catalog',
    provider: '1688_browser',
    ranking_kinds: Object.freeze(['domestic_rising', 'new_arrival', 'potential_sourcing', 'source_factory_new_release']),
    tool_hint: 'Domestic trend, sourcing and factory new-release rankings',
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['growth', 'supply_gap']),
  }),
  crowdfunding_kickstarter_indiegogo: Object.freeze({
    channel_id: 'crowdfunding_kickstarter_indiegogo',
    direction: 5,
    label: 'Kickstarter & Indiegogo Funded Physical Rewards',
    route: 'social_cross_platform',
    entry_group: 'social',
    provider: 'exa',
    receipt_providers: EXTERNAL_RECEIPT_PROVIDERS,
    tool_hint: 'Funded physical early-bird rewards on Kickstarter or Indiegogo',
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['growth', 'supply_gap']),
  }),
  flagship_companion_accessories: Object.freeze({
    channel_id: 'flagship_companion_accessories',
    direction: 5,
    label: 'Flagship Companion Accessories',
    route: 'social_cross_platform',
    entry_group: 'social',
    provider: 'exa',
    receipt_providers: Object.freeze([...EXTERNAL_RECEIPT_PROVIDERS, 'sellersprite', 'sif']),
    minimum_reference_price_usd: BUSINESS_THRESHOLDS.minimum_reference_price_usd,
    tool_hint: 'Real search-query tables for companion accessories, disambiguated by LLM with third-party marks excluded from product and packaging',
    non_keyword_origin: false,
    extract_purchase_phrase: true,
    default_opportunity_types: Object.freeze(['steady', 'supply_gap']),
  }),
  reddit: Object.freeze({
    channel_id: 'reddit',
    direction: 5,
    receipt_providers: Object.freeze([...EXTERNAL_RECEIPT_PROVIDERS, 'sellersprite']),
    label: 'Reddit Niche Communities',
    route: 'social_cross_platform',
    entry_group: 'social',
    provider: 'exa',
    tool_hint: 'SellerSprite external_call: social_reddit_search, social_reddit_post_detail, social_reddit_comments; Exa site:reddit.com',
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['supply_gap', 'growth', 'steady']),
  }),
  pinterest: Object.freeze({
    channel_id: 'pinterest',
    direction: 5,
    receipt_providers: EXTERNAL_RECEIPT_PROVIDERS,
    label: 'Pinterest Visual & DIY Trends',
    route: 'social_cross_platform',
    entry_group: 'social',
    provider: 'exa',
    tool_hint: 'web_search_exa (site:pinterest.com)',
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['growth', 'steady']),
  }),
  x_twitter: Object.freeze({
    channel_id: 'x_twitter',
    label: 'X (Twitter) Product Requests & Threads (Deferred)',
    route: 'social_cross_platform',
    entry_group: 'social',
    provider: 'none',
    tool_hint: 'Deferred: X login wall & crawler restriction; Exa MCP lacks tweet search index (re-enable only if paid X Search API is added)',
    active: false,
    status: 'deferred_blocked',
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['growth', 'supply_gap']),
  }),
  etsy: Object.freeze({
    channel_id: 'etsy',
    direction: 5,
    receipt_providers: EXTERNAL_RECEIPT_PROVIDERS,
    label: 'Etsy Specialty & Handmade Demand',
    route: 'social_cross_platform',
    entry_group: 'social',
    provider: 'exa',
    tool_hint: 'web_search_exa (site:etsy.com)',
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['supply_gap', 'steady', 'growth']),
  }),
  youtube: Object.freeze({
    channel_id: 'youtube',
    direction: 5,
    receipt_providers: EXTERNAL_RECEIPT_PROVIDERS,
    label: 'YouTube Gear, Workflow & DIY Reviews',
    route: 'social_cross_platform',
    entry_group: 'social',
    provider: 'exa',
    tool_hint: 'web_search_exa (site:youtube.com)',
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['growth', 'supply_gap']),
  }),
  specialist_forums_catalogs: Object.freeze({
    channel_id: 'specialist_forums_catalogs',
    direction: 5,
    receipt_providers: EXTERNAL_RECEIPT_PROVIDERS,
    label: 'Specialist Vertical Forums & Catalogs',
    route: 'social_cross_platform',
    entry_group: 'social',
    provider: 'exa',
    tool_hint: 'web_search_exa (hobbyist forums / trade catalogs)',
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['steady', 'supply_gap']),
  }),
  google_trends: Object.freeze({
    channel_id: 'google_trends',
    direction: 1,
    label: 'Google Trends (Web + Shopping 5-Yr)',
    route: 'demand_signals_trends',
    entry_group: 'trends',
    provider: 'sellersprite',
    tool_hint: 'keyword_google_trend_4965528d (WEB + SHOPPING 5yr)',
    non_keyword_origin: false,
    default_opportunity_types: Object.freeze(['growth', 'steady']),
  }),
  '1688_factory_cold_start': Object.freeze({
    channel_id: '1688_factory_cold_start',
    direction: 4,
    label: '1688 Source Factory Cold Start',
    route: 'supply_factory_cold_start',
    entry_group: 'factory_catalog',
    provider: '1688_browser',
    tool_hint: '1688 read-only factory catalog sweep',
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['supply_gap', 'steady']),
  }),
  ss_supply_gap_low_rating: Object.freeze({
    channel_id: 'ss_supply_gap_low_rating',
    direction: 3,
    label: 'SellerSprite Low-Rating High-Sales Pain-Point Screen',
    route: 'in_site_product_market',
    entry_group: 'in_site',
    provider: 'sellersprite',
    tool_hint: 'asin_list (rating 3.2-4.1, steady organic sales, price >= $29.99)',
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['supply_gap']),
  }),
  ss_supply_gap_fbm_low_lqs: Object.freeze({
    channel_id: 'ss_supply_gap_fbm_low_lqs',
    direction: 3,
    label: 'SellerSprite FBM High-Sales / Low-LQS Mismatch Screen',
    route: 'in_site_product_market',
    entry_group: 'in_site',
    provider: 'sellersprite',
    tool_hint: 'asin_list (fulfillment=FBM or low LQS with steady sales, price >= $30)',
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['supply_gap']),
  }),
  amz_opportunity_explorer: Object.freeze({
    channel_id: 'amz_opportunity_explorer',
    direction: 3,
    label: 'Amazon Opportunity Explorer / Category Demand Report',
    route: 'in_site_product_market',
    entry_group: 'in_site',
    provider: 'sellersprite',
    tool_hint: 'category_demand_report_aa94816b',
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['growth', 'steady', 'supply_gap']),
  }),
  ss_category_steady: Object.freeze({
    channel_id: 'ss_category_steady',
    direction: 3,
    label: 'SellerSprite Steady Category / Leaf BSR Sweep',
    route: 'in_site_product_market',
    entry_group: 'in_site',
    provider: 'sellersprite',
    tool_hint: 'category_stats_list / category_top_list',
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['steady']),
  }),
  ss_related_expansion: Object.freeze({
    channel_id: 'ss_related_expansion',
    direction: 1,
    label: 'SellerSprite Sourced Competitor & Related Expansion',
    route: 'competitor_keyword_expansion',
    entry_group: 'in_site',
    provider: 'sellersprite',
    tool_hint: 'keyword_related_list / keyword_asin_list',
    non_keyword_origin: false,
    default_opportunity_types: Object.freeze(['steady', 'growth']),
  }),
  sif_root_opportunities: Object.freeze({
    channel_id: 'sif_root_opportunities',
    direction: 1,
    label: 'SIF Root & Keyword Opportunity Screen',
    route: 'competitor_keyword_expansion',
    entry_group: 'in_site',
    provider: 'sif',
    tool_hint: 'market_screen_keyword_opportunities',
    non_keyword_origin: false,
    default_opportunity_types: Object.freeze(['growth', 'steady', 'supply_gap']),
  }),
  keyword_library: Object.freeze({
    channel_id: 'keyword_library',
    direction: 1,
    label: 'Keyword Libraries & Demand Records',
    route: 'competitor_keyword_expansion',
    entry_group: 'in_site',
    provider: 'sellersprite',
    tool_hint: 'keyword_research / keyword_mining',
    non_keyword_origin: false,
    default_opportunity_types: Object.freeze(['growth', 'steady']),
  }),
  ss_aba_six_modes: Object.freeze({
    channel_id: 'ss_aba_six_modes',
    direction: 1,
    label: 'SellerSprite ABA 6-Mode Rank/Surge/Longtail Screen',
    route: 'demand_signals_trends',
    entry_group: 'in_site',
    provider: 'sellersprite',
    tool_hint: 'aba_research (popular / surge / sustained_growth / potential / longtail)',
    non_keyword_origin: false,
    default_opportunity_types: Object.freeze(['growth', 'steady', 'supply_gap']),
  }),
  ss_title_density_gap: Object.freeze({
    channel_id: 'ss_title_density_gap',
    direction: 1,
    label: 'SellerSprite Keyword Title-Density Supply Gap',
    route: 'competitor_keyword_expansion',
    entry_group: 'in_site',
    provider: 'sellersprite',
    tool_hint: 'keyword_research (low title density + real buyer search demand)',
    non_keyword_origin: false,
    default_opportunity_types: Object.freeze(['supply_gap', 'growth']),
  }),
  ss_newcomer_low_review: Object.freeze({
    channel_id: 'ss_newcomer_low_review',
    direction: 3,
    label: 'SellerSprite <90d Low-Review High-Sales Newcomer Screen',
    route: 'in_site_product_market',
    entry_group: 'in_site',
    provider: 'sellersprite',
    tool_hint: 'asin_list (<90d launch, low reviews, organic sales traction, price >= $30)',
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['growth', 'supply_gap']),
  }),
  ss_us_seller_high_ticket: Object.freeze({
    channel_id: 'ss_us_seller_high_ticket',
    direction: 3,
    label: 'SellerSprite US-Seller High-Ticket Arbitrage Screen',
    route: 'in_site_product_market',
    entry_group: 'in_site',
    provider: 'sellersprite',
    tool_hint: 'asin_list (sellerNation=US, steady sales, price >= $29.99)',
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['steady', 'supply_gap']),
  }),
  ss_whitehat_launchpad_storefront: Object.freeze({
    channel_id: 'ss_whitehat_launchpad_storefront',
    direction: 2,
    label: 'White-Hat Successful Newcomer Seller Storefront Mining',
    route: 'in_site_product_market',
    entry_group: 'in_site',
    provider: 'sellersprite',
    tool_hint: 'asin_list (last 180d >=$30 successful launches -> seller storefront + SIF ops_get_asin_traffic_trend listingSearch:false)',
    non_keyword_origin: true,
    default_opportunity_types: Object.freeze(['growth', 'steady']),
  }),
  ss_vine_sustained_traction: Object.freeze({
    channel_id: 'ss_vine_sustained_traction',
    label: 'Vine 2/10/30-Tier Post-Review Month-2 Sustained Traction (RETIRED — Non-Goal #3)',
    route: 'in_site_product_market',
    entry_group: 'in_site',
    provider: 'sellersprite',
    tool_hint: 'RETIRED per docs/SPEC.md §2 Non-Goal #3 (historical read-only provenance lookup only; never actively recommended)',
    non_keyword_origin: true,
    active: false,
    retired: true,
    status: 'retired_rejected',
    default_opportunity_types: Object.freeze(['growth', 'steady']),
  }),
});

const CHANNEL_ALIASES = Object.freeze({
  boutique_storefront: 'ss_boutique_storefront_mining',
  '1688_domestic_rising': '1688_rising_potential_lists',
  kickstarter: 'crowdfunding_kickstarter_indiegogo',
  indiegogo: 'crowdfunding_kickstarter_indiegogo',
  flagship_accessories: 'flagship_companion_accessories',
  x: 'x_twitter',
  twitter: 'x_twitter',
  'x/twitter': 'x_twitter',
  'x-twitter': 'x_twitter',
  x_post: 'x_twitter',
  twitter_thread: 'x_twitter',
  twitter_threads: 'x_twitter',
  twitter_post: 'x_twitter',
  '1688': '1688_factory_cold_start',
  '1688_catalog': '1688_factory_cold_start',
  '1688_factory': '1688_factory_cold_start',
  factory_catalog: '1688_factory_cold_start',
  forum: 'specialist_forums_catalogs',
  forums: 'specialist_forums_catalogs',
  specialist_forum: 'specialist_forums_catalogs',
  specialist_forums: 'specialist_forums_catalogs',
  catalog: 'specialist_forums_catalogs',
  google_trend: 'google_trends',
  keyword_google_trend: 'google_trends',
  ss_google_trend: 'google_trends',
  ss_low_rating: 'ss_supply_gap_low_rating',
  low_rating_pain_point: 'ss_supply_gap_low_rating',
  ss_fbm_low_lqs: 'ss_supply_gap_fbm_low_lqs',
  fbm_low_lqs: 'ss_supply_gap_fbm_low_lqs',
  opportunity_explorer: 'amz_opportunity_explorer',
  category_demand_report: 'amz_opportunity_explorer',
  category_stats_list: 'ss_category_steady',
  category_top_list: 'ss_category_steady',
  ss_category: 'ss_category_steady',
  keyword_related_list: 'ss_related_expansion',
  competitor_expansion: 'ss_related_expansion',
  sif_keywords: 'sif_root_opportunities',
  sif_keyword_opportunity: 'sif_root_opportunities',
  market_screen_keyword_opportunities: 'sif_root_opportunities',
  sellersprite_keywords: 'keyword_library',
  keyword_research: 'keyword_library',
  keyword_mining: 'keyword_library',
  aba_research: 'ss_aba_six_modes',
  title_density_gap: 'ss_title_density_gap',
  whitehat_storefront: 'ss_whitehat_launchpad_storefront',
  vine_traction: 'ss_vine_sustained_traction',
});

/**
 * Resolve any raw source_channel string into canonical { channel_id, route, entry_group, non_keyword_origin }.
 * Eliminates hardcoded 'in_site' defaults across store/import/pipeline.
 */
export function resolveChannelMeta(sourceChannel, explicitRoute = null, explicitEntryGroup = null) {
  const raw = String(sourceChannel || '').trim();
  const norm = raw.toLowerCase().replace(/\s+/g, '_');
  const directKey = Object.hasOwn(DISCOVERY_CHANNELS, norm)
    ? norm
    : (Object.hasOwn(CHANNEL_ALIASES, norm) ? CHANNEL_ALIASES[norm] : null);

  if (directKey) {
    const ch = DISCOVERY_CHANNELS[directKey];
    return {
      channel_id: ch.channel_id,
      direction: ch.direction ?? null,
      route: explicitRoute && DISCOVERY_ROUTES.includes(explicitRoute) ? explicitRoute : ch.route,
      entry_group: explicitEntryGroup && String(explicitEntryGroup).trim() ? String(explicitEntryGroup).trim() : ch.entry_group,
      provider: ch.provider,
      ...(ch.receipt_providers ? { receipt_providers: ch.receipt_providers } : {}),
      non_keyword_origin: ch.non_keyword_origin,
      known_channel: true,
      ...(ch.active === false ? { active: false } : {}),
      ...(ch.retired === true ? { retired: true } : {}),
    };
  }

  // Strict enum lookup: unknown source IDs stay explicitly unclassified without substring guessing.
  return {
    channel_id: norm || 'unknown_channel',
    direction: null,
    route: explicitRoute && DISCOVERY_ROUTES.includes(explicitRoute) ? explicitRoute : 'unclassified',
    entry_group: explicitEntryGroup && String(explicitEntryGroup).trim() ? String(explicitEntryGroup).trim() : 'unclassified',
    provider: 'unknown',
    non_keyword_origin: false,
    known_channel: false,
  };
}

/**
 * Classify a candidate form into Track A (multi-entry resonance), Track B (single breakout),
 * or Track C (single-signal steady niche sample — prevents starving steady low-hype niches).
 */
export function goesToReservoirCurator(lead) {
  return lead.gate0_status === 'allowed' || lead.gate0_status === 'unknown' || lead.needs_terra_gate0_confirmation === true;
}

export function isStorefrontChannel(id) {
  return id === 'ss_boutique_storefront_mining' || id === 'ss_whitehat_launchpad_storefront';
}

export function storefrontObservation(rows, { sellerId, catalogSeller, summary = {}, complete, observedAt }) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const seller = row => row.seller_id ?? row.sellerId ?? row.seller?.id;
  const identity = sellerId ?? catalogSeller;
  if (!identity || rows.some(row => (seller(row) ?? catalogSeller) !== identity)) return null;
  const families = Map.groupBy(rows, row => row.parentAsin ?? row.parent_asin ?? row.parent ??
    (row.is_parent === true || row.variation_type === 'parent' ? row.asin : undefined));
  if (families.has(undefined) || (complete === true && families.size < 2)) return null;
  const catalog = [...families].map(([parent, group]) => {
    const row = group[0];
    // Child-ASIN rows cannot silently stand in for their entire parent's revenue.
    const units = row.parentMonthlySales ?? (group.length === 1 ? row.monthlySales ?? row.monthly_sales ?? row.totalUnits ?? row.units : null);
    const revenue = row.parentMonthlyRevenue ?? (group.length === 1 ? row.monthlyRevenue ?? row.monthly_revenue_usd ?? row.totalAmount ?? row.totalRevenue ?? row.revenue : null);
    return { parent_asin: parent, asin: row.asin, title: row.title ?? row.product_name, monthly_sales: units,
      monthly_revenue_usd: revenue, price_usd: row.price ?? null };
  });
  const sales = catalog.map(row => row.monthly_sales);
  const revenue = catalog.map(row => row.monthly_revenue_usd);
  const newcomers = rows.flatMap(row => {
    const date = row.availableDate ?? row.listing_date;
    const days = row.age_days ?? row.daysOnMarket ?? Math.floor((Date.parse(observedAt) - Date.parse(date)) / 86400000);
    if (!Number.isFinite(days) || days < 0 || days > BUSINESS_THRESHOLDS.boutique_breakout_max_age_days) return [];
    return [{ asin: row.asin, age_days: days, organic_traffic: row.organic_traffic ?? row.organicTraffic ?? null }];
  });
  const whole = complete === true;
  const observed = { seller_id: identity, observed_parents: families.size, pagination_complete: whole,
    parent_count: summary.parent_count ?? (whole ? families.size : null),
    active_share: summary.active_share ?? (whole && sales.every(Number.isFinite) ? sales.filter(n => n > 0).length / sales.length : null),
    monthly_revenue_usd: summary.monthly_revenue_usd ?? (whole && revenue.every(Number.isFinite) ? revenue.reduce((a,b) => a + b, 0) : null),
    parent_catalog: catalog, newcomer_organic_observations: newcomers,
    age_coverage_complete: rows.every(row => Number.isFinite(row.age_days ?? row.daysOnMarket) || Number.isFinite(Date.parse(row.availableDate ?? row.listing_date))) };
  return { ...observed, observation_status: storefrontStatus(observed) };
}

export function storefrontStatus(observation) {
  return observation.pagination_complete && observation.active_share != null && observation.monthly_revenue_usd != null &&
    observation.age_coverage_complete && observation.newcomer_organic_observations.every(row => row.organic_traffic != null) ? '试跑观测' : '待核';
}

export function classifyPromotionTrack({
  leads = [],
  opportunity_type = 'unclassified',
  is_breakout_signal = false,
} = {}) {
  const channels = new Set();
  const routes = new Set();
  for (const lead of leads) {
    const meta = resolveChannelMeta(lead?.source_channel ?? lead?.channel_id, lead?.route, lead?.entry_group);
    channels.add(meta.channel_id);
    routes.add(meta.route);
  }
  if (routes.size >= 2 || channels.size >= 2) {
    return {
      promotion_track: 'track_a_resonance',
      distinct_routes: routes.size,
      distinct_channels: channels.size,
      reason: `Multi-entry resonance across ${channels.size} channel(s) and ${routes.size} route(s).`,
    };
  }
  if (is_breakout_signal === true || opportunity_type === 'growth' || opportunity_type === 'supply_gap') {
    return {
      promotion_track: 'track_b_breakout',
      distinct_routes: routes.size,
      distinct_channels: channels.size,
      reason: `Single-source high-signal breakout (${opportunity_type}).`,
    };
  }
  return {
    promotion_track: 'track_c_steady_sample',
    distinct_routes: routes.size,
    distinct_channels: channels.size,
    reason: 'Single-signal steady niche sample preserved under Track C so steady markets are not starved.',
  };
}
