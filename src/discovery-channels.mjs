/**
 * Multi-channel anti-convergence discovery registry, Track A/B/C promotion classifier,
 * discovery batch planner, and coverage auditor (docs/PRODUCT.md & 04 section 2.6 / 6.1).
 * Purely diagnostic anti-convergence reporting — NEVER imposes artificial category or source quotas.
 */
import { validEvidenceDate } from './observations.mjs';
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

function readTableColumns(db, tableName) {
  return new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map(c => c.name));
}

/**
 * Audit actual discovery coverage across routes, channels, opportunity types, promotion tracks,
 * and non-keyword origins from the SQLite store (strictly read-only).
 * Reports anti-convergence alerts as diagnostics — NEVER imposes forced quotas.
 */
export function auditDiscoveryCoverage(store, {
  as_of_date = new Date().toISOString().slice(0, 10),
  profile_revision = 59,
} = {}) {
  if (!store || !store.db) throw new TypeError('A SelectionStore instance is required.');
  const leadCols = readTableColumns(store.db, 'raw_leads');
  const formCols = readTableColumns(store.db, 'candidate_forms');

  const leads = store.db.prepare('SELECT * FROM raw_leads ORDER BY created_at ASC').all();
  const forms = store.db.prepare('SELECT * FROM candidate_forms ORDER BY created_at ASC').all();
  const links = store.db.prepare('SELECT * FROM lead_form_links').all();

  const byChannel = {};
  const byRoute = Object.fromEntries(DISCOVERY_ROUTES.map(r => [r, { leads: 0, forms: new Set(), channels: new Set() }]));
  const byEntryGroup = {};
  const byOpportunityType = Object.fromEntries(OPPORTUNITY_TYPES.map(t => [t, 0]));
  const byDisposition = {};
  let nonKeywordLeadCount = 0;

  const leadMetaById = new Map();
  for (const row of leads) {
    const meta = resolveChannelMeta(
      row.source_channel,
      leadCols.has('route') ? row.route : null,
      row.entry_group,
    );
    const oppType = leadCols.has('opportunity_type') && OPPORTUNITY_TYPES.includes(row.opportunity_type)
      ? row.opportunity_type
      : 'unclassified';
    leadMetaById.set(row.lead_id, { ...meta, opportunity_type: oppType });

    const isActiveKnownChannel = meta.known_channel === true && meta.active !== false && meta.retired !== true;
    if (isActiveKnownChannel && meta.non_keyword_origin) nonKeywordLeadCount++;
    byChannel[meta.channel_id] = (byChannel[meta.channel_id] ?? 0) + 1;
    if (!byRoute[meta.route]) byRoute[meta.route] = { leads: 0, forms: new Set(), channels: new Set() };
    if (isActiveKnownChannel || DISCOVERY_ROUTES.includes(meta.route)) {
      if (meta.active !== false && meta.retired !== true) {
        byRoute[meta.route].leads++;
        byRoute[meta.route].channels.add(meta.channel_id);
      }
    }
    if (meta.active !== false && meta.retired !== true) {
      byEntryGroup[meta.entry_group] = (byEntryGroup[meta.entry_group] ?? 0) + 1;
    }
    byOpportunityType[oppType] = (byOpportunityType[oppType] ?? 0) + 1;
    byDisposition[row.disposition] = (byDisposition[row.disposition] ?? 0) + 1;
  }

  for (const link of links) {
    const meta = leadMetaById.get(link.lead_id);
    if (meta && byRoute[meta.route]) {
      byRoute[meta.route].forms.add(link.form_id);
    }
  }

  const byPromotionTrack = Object.fromEntries([...PROMOTION_TRACKS, 'unassigned'].map(t => [t, 0]));
  const activeCooldowns = [];
  const formStatuses = {};
  const byLeafCategory = {};
  let categorizedLeadsOrForms = 0;

  // Extract leaf/category identifiers from lead metadata and candidate_forms (including leaf_node_path)
  // to detect cross-channel single-leaf convergence.
  const extractLeafTag = obj => {
    if (!obj || typeof obj !== 'object') return null;
    for (const k of ['leaf_node_path', 'leaf_node_id', 'leaf_category', 'node_id', 'category_id', 'category_path', 'category']) {
      const val = obj[k];
      if (typeof val === 'string' && val.trim().length > 0) return val.trim();
      if (typeof val === 'number' && Number.isSafeInteger(val)) return String(val);
    }
    return null;
  };
  const leafByFormId = new Map();
  for (const f of forms) {
    formStatuses[f.lifecycle_status] = (formStatuses[f.lifecycle_status] ?? 0) + 1;
    const track = formCols.has('promotion_track') && PROMOTION_TRACKS.includes(f.promotion_track)
      ? f.promotion_track
      : 'unassigned';
    byPromotionTrack[track]++;
    if (formCols.has('cooldown_until') && f.cooldown_until && validEvidenceDate(f.cooldown_until) && f.cooldown_until >= as_of_date) {
      activeCooldowns.push({
        form_id: f.form_id,
        cooldown_until: f.cooldown_until,
        cooldown_reason: formCols.has('cooldown_reason') ? f.cooldown_reason : null,
      });
    }
    const leafTag = extractLeafTag(f);
    if (leafTag) {
      leafByFormId.set(f.form_id, leafTag);
    }
  }
  const leadLeafRows = store.db.prepare('SELECT lead_id, metadata_json FROM raw_leads').all();
  const formsTaggedByLeads = new Set();
  const formsByLeadId = new Map();
  for (const lk of links) {
    if (!formsByLeadId.has(lk.lead_id)) formsByLeadId.set(lk.lead_id, []);
    formsByLeadId.get(lk.lead_id).push(lk.form_id);
  }
  for (const r of leadLeafRows) {
    let metaObj = null;
    try { metaObj = r.metadata_json ? JSON.parse(r.metadata_json) : null; } catch { /* ignore */ }
    const leafTag = extractLeafTag(metaObj);
    if (leafTag) {
      byLeafCategory[leafTag] = (byLeafCategory[leafTag] ?? 0) + 1;
      categorizedLeadsOrForms++;
      for (const fid of formsByLeadId.get(r.lead_id) ?? []) formsTaggedByLeads.add(fid);
    }
  }
  for (const [fid, leafTag] of leafByFormId.entries()) {
    if (formsTaggedByLeads.has(fid)) continue;
    byLeafCategory[leafTag] = (byLeafCategory[leafTag] ?? 0) + 1;
    categorizedLeadsOrForms++;
  }

  const investigatedChannels = Object.keys(byChannel).filter(id => Object.hasOwn(DISCOVERY_CHANNELS, id)).sort();
  const retiredChannels = Object.keys(DISCOVERY_CHANNELS).filter(id => DISCOVERY_CHANNELS[id].retired === true).sort();
  const deferredChannels = Object.keys(DISCOVERY_CHANNELS).filter(id => DISCOVERY_CHANNELS[id].active === false && DISCOVERY_CHANNELS[id].retired !== true).sort();
  const availableUntestedChannels = Object.keys(DISCOVERY_CHANNELS)
    .filter(id => DISCOVERY_CHANNELS[id].active !== false && DISCOVERY_CHANNELS[id].retired !== true && !byChannel[id])
    .sort();
  const totalLeads = leads.length;
  const nonKeywordShare = totalLeads > 0 ? Math.round(((nonKeywordLeadCount / totalLeads) + Number.EPSILON) * 10000) / 10000 : 0;

  // Anti-convergence diagnostics (advisory only; never blocks or enforces quotas).
  const alerts = [];
  if (totalLeads === 0) {
    alerts.push({ code: 'empty_lead_pool', message: 'No raw_leads persisted yet; sweep multiple non-Amazon and in-site routes.' });
  } else {
    const activeRoutes = DISCOVERY_ROUTES.filter(r => byRoute[r].leads > 0);
    if (totalLeads >= 3 && activeRoutes.length < 2) {
      alerts.push({
        code: 'single_route_concentration',
        message: `All ${totalLeads} leads come from only 1 route (${activeRoutes.join(', ')}); add cross-platform social, supply-gap, or trend discovery.`,
      });
    }
    if ((byEntryGroup.social ?? 0) === 0) {
      alerts.push({
        code: 'missing_non_amazon_social',
        message: 'Zero non-Amazon social/community leads recorded (Reddit/Pinterest/Etsy/YouTube/forums).',
      });
    }
    if ((byOpportunityType.supply_gap ?? 0) === 0) {
      alerts.push({
        code: 'missing_supply_gap_signals',
        message: 'Zero supply_gap leads tagged (low-rating high-sales or FBM/low-LQS mismatch).',
      });
    }
  }

  return {
    as_of_date,
    totals: {
      raw_leads: totalLeads,
      candidate_forms: forms.length,
      lead_form_links: links.length,
      non_keyword_origin_leads: nonKeywordLeadCount,
      non_keyword_origin_share: nonKeywordShare,
      active_cooldowns: activeCooldowns.length,
    },
    routes: Object.fromEntries(
      Object.entries(byRoute).map(([r, info]) => [r, {
        leads: info.leads,
        forms: info.forms.size,
        channels: [...info.channels].sort(),
      }]),
    ),
    channels: byChannel,
    leaf_categories: byLeafCategory,
    entry_groups: byEntryGroup,
    opportunity_types: byOpportunityType,
    promotion_tracks: byPromotionTrack,
    dispositions: byDisposition,
    form_lifecycle_statuses: formStatuses,
    investigated_channels: investigatedChannels,
    available_untested_channels: availableUntestedChannels,
    deferred_channels: deferredChannels,
    retired_channels: retiredChannels,
    active_cooldowns: activeCooldowns,
    anti_convergence_alerts: alerts,
  };
}

/**
 * Build a concrete anti-convergence next-batch discovery plan from current SQLite coverage,
 * prioritizing untested routes/channels, balancing growth/steady/supply_gap hypotheses,
 * and preserving Track C steady-niche slots without enforcing artificial quotas.
 */
export function planDiscoveryBatch(store, {
  as_of_date = new Date().toISOString().slice(0, 10),
  max_channels = 6,
  task_slots = null,
  include_1688_cold_start = true,
  include_deferred = false,
} = {}) {
  const coverage = auditDiscoveryCoverage(store, { as_of_date });
  const totalSlots = Number.isInteger(task_slots) && task_slots > 0 ? task_slots : max_channels;
  const isStationOrigin = ch => ch.entry_group === 'in_site' || ch.entry_group === 'trends';
  const allChannels = Object.values(DISCOVERY_CHANNELS)
    .filter(ch => ch.retired !== true && (include_deferred || ch.active !== false) && (include_1688_cold_start || ch.channel_id !== '1688_factory_cold_start'));

  // Count independent primary-discovery leads only (excluding station_verification links used to verify off-site leads,
  // including legacy migrated databases where station_verification lives in verification_subrole).
  const linkCols = new Set(store.db.prepare("PRAGMA table_info('lead_form_links')").all().map(r => r.name));
  const stationSql = linkCols.has('verification_subrole')
    ? "SELECT lead_id FROM lead_form_links WHERE link_role = 'station_verification' OR verification_subrole = 'station_verification'"
    : "SELECT lead_id FROM lead_form_links WHERE link_role = 'station_verification'";
  const stationVerificationLeadIds = new Set(
    store.db.prepare(stationSql).all().map(r => r.lead_id),
  );
  const primaryDiscoveryLeadIds = new Set(
    store.db.prepare("SELECT lead_id FROM lead_form_links WHERE link_role = 'primary_discovery'").all().map(r => r.lead_id),
  );
  const primaryCountByChannel = {};
  for (const row of store.db.prepare('SELECT lead_id, source_channel FROM raw_leads').all()) {
    if (stationVerificationLeadIds.has(row.lead_id) && !primaryDiscoveryLeadIds.has(row.lead_id)) continue;
    const m = resolveChannelMeta(row.source_channel);
    primaryCountByChannel[m.channel_id] = (primaryCountByChannel[m.channel_id] ?? 0) + 1;
  }

  // Rank purely by observed coverage facts (untested routes -> lowest observed channel leads -> station origin -> non-keyword/supply-gap tie-break) with zero magic weights.
  const compareCoverageTuple = (a, b) => {
    const aRouteTested = a.route_observed_leads > 0 ? 1 : 0;
    const bRouteTested = b.route_observed_leads > 0 ? 1 : 0;
    if (aRouteTested !== bRouteTested) return aRouteTested - bRouteTested;
    if (a.observed_leads !== b.observed_leads) return a.observed_leads - b.observed_leads;
    if (a.route_observed_leads !== b.route_observed_leads) return a.route_observed_leads - b.route_observed_leads;
    const aOffSite = a.station_origin === 'in_site' ? 0 : 1;
    const bOffSite = b.station_origin === 'in_site' ? 0 : 1;
    if (aOffSite !== bOffSite) return aOffSite - bOffSite;
    const aNonKw = a.non_keyword_origin ? 0 : 1;
    const bNonKw = b.non_keyword_origin ? 0 : 1;
    if (aNonKw !== bNonKw) return aNonKw - bNonKw;
    const aGap = a.default_opportunity_types.includes('supply_gap') ? 0 : 1;
    const bGap = b.default_opportunity_types.includes('supply_gap') ? 0 : 1;
    if (aGap !== bGap) return aGap - bGap;
    return a.channel_id.localeCompare(b.channel_id);
  };

  const ranked = allChannels.map(ch => {
    const chCount = primaryCountByChannel[ch.channel_id] ?? 0;
    const routeCount = coverage.routes[ch.route]?.leads ?? 0;
    return {
      ...ch,
      station_origin: isStationOrigin(ch) ? 'in_site' : 'off_site',
      observed_leads: chCount,
      route_observed_leads: routeCount,
    };
  }).sort(compareCoverageTuple);

  const selected = [];
  const inSitePool = ranked.filter(ch => ch.station_origin === 'in_site');
  const offSitePool = ranked.filter(ch => ch.station_origin === 'off_site');
  // Cover distinct off-site routes (Direction 4 factory_catalog + Direction 5 social_cross_platform) without starving either or letting off-site exceed primary in-site tools.
  const distinctOffSiteRepresentatives = [];
  const seenOffSiteRoutes = new Set();
  for (const ch of offSitePool) {
    if (!seenOffSiteRoutes.has(ch.route)) {
      seenOffSiteRoutes.add(ch.route);
      distinctOffSiteRepresentatives.push(ch);
    }
  }
  for (const ch of offSitePool) {
    if (!distinctOffSiteRepresentatives.includes(ch)) distinctOffSiteRepresentatives.push(ch);
  }
  const orderedDistinct = [...inSitePool, ...distinctOffSiteRepresentatives];
  if (totalSlots >= 2 && inSitePool.length > 0 && distinctOffSiteRepresentatives.length > 0 && totalSlots <= orderedDistinct.length) {
    const maxOffSiteMajorityCap = Math.max(1, Math.floor((totalSlots - 1) / 2));
    const desiredOffSiteCount = Math.min(
      distinctOffSiteRepresentatives.length,
      Math.max(1, seenOffSiteRoutes.size),
      maxOffSiteMajorityCap,
    );
    const desiredInSiteCount = Math.min(inSitePool.length, totalSlots - desiredOffSiteCount);
    for (let i = 0; i < desiredInSiteCount; i++) selected.push(inSitePool[i]);
    for (let i = 0; i < totalSlots - selected.length && i < distinctOffSiteRepresentatives.length; i++) {
      selected.push(distinctOffSiteRepresentatives[i]);
    }
    for (let i = desiredInSiteCount; selected.length < totalSlots && i < inSitePool.length; i++) {
      selected.push(inSitePool[i]);
    }
  } else if (orderedDistinct.length > 0) {
    for (let i = 0; i < totalSlots; i++) {
      selected.push(orderedDistinct[i % orderedDistinct.length]);
    }
  }

  return {
    as_of_date,
    policy_note: 'Keyword & third-party tool discovery primary (SellerSprite / SIF), off-site social/crowdfunding auxiliary (no fixed percentage quota; station_verification calls on off-site leads do not inflate primary discovery counts).',
    gate0_defaults: {
      exclude_childrens_products: true,
      avoid_red_ocean: { apparel: true, consumer_electronics_3c: true, red_ocean_furniture: false },
      allow_low_risk_powered_non_3c: true,
    },
    recommended_tracks: {
      track_a_resonance: 'Promote forms corroborated across >=2 routes/channels.',
      track_b_breakout: 'Promote single-source breakout growth or acute supply-gap leads.',
      track_c_steady_sample: 'Reserve steady low-hype niche slots so stable profitable forms are never starved.',
    },
    recommended_channels: selected.map(ch => ({
      channel_id: ch.channel_id,
      direction: ch.direction ?? null,
      ...(ch.trial_baseline ? { trial_baseline: ch.trial_baseline } : {}),
      label: ch.label,
      route: ch.route,
      entry_group: ch.entry_group,
      station_origin: ch.station_origin,
      provider: ch.provider,
      ...(ch.receipt_providers ? { receipt_providers: ch.receipt_providers } : {}),
      tool_hint: ch.tool_hint,
      non_keyword_origin: ch.non_keyword_origin,
      target_opportunity_types: [...ch.default_opportunity_types],
      observed_leads: ch.observed_leads,
    })),
    primary_discovery_counts_by_channel: { ...primaryCountByChannel },
    deferred_channels: coverage.deferred_channels,
    retired_channels: coverage.retired_channels,
    active_cooldown_forms: coverage.active_cooldowns,
    anti_convergence_alerts: coverage.anti_convergence_alerts,
  };
}
