import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { assertNoRawPii, containsSecretToken } from './contracts.mjs';
import { bindDiscoverySourceReceipts } from './live-assembly.mjs';
import { containsCompanionQuery } from './discovery.mjs';
import { DISCOVERY_CHANNELS, goesToReservoirCurator, isStorefrontChannel, resolveChannelMeta, storefrontObservation, storefrontStatus } from './discovery-channels.mjs';
import { googleTrendRequests } from './selection-foreground.mjs';
import { assert1688Session, domestic1688RankingKind } from './sourcing-browser.mjs';
import { cosineSimilarity, EMBEDDING_MODEL, semanticText, storedVector } from './openai/embeddings.mjs';
import { extractStructuredResponsePayload } from './openai/response-envelope.mjs';
import { reservoirPhysicalIdentity } from './candidate-specification.mjs';
import { curatorWireEvidence, historicalPlannerSources } from './openai/selection-agent-tasks.mjs';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { hasEnvelopeFailureMarkers, resolveReceiptFile, receiptPagination, terminalReceiptPage, unwrapMcpEnvelope } from './adapters/mcp-envelope.mjs';
import { CanonicalEvidenceReader } from './canonical-evidence-reader.mjs';
import { evaluateGoogleTrendsSeries, googleTrendsInterest } from './observations.mjs';
import { boundContactSheets, readSelectionWorkflowLine } from './selection-evidence.mjs';
import { readCardArtifact, serializeCardArtifact } from './selection-artifacts.mjs';
import { canonicalJson, normalizeQueryKey, sha256Hex } from './utils/objects.mjs';
import { mapConcurrent } from './utils/concurrency.mjs';

export function readHandoff(value, baseDir, step) {
  const data = typeof value === 'string' ? JSON.parse(readFileSync(resolve(baseDir, value), 'utf8')) : value;
  if (data == null) throw new Error(step + ' 缺少回执，请补入本批输入后继续。');
  if (data.pause) {
    const pause = data.pause;
    throw Object.assign(new Error(pause.reason || step + ' 已暂停。'), {
      code: pause.status,
      surface_id: pause.surface_id,
      paused_sku_hint: pause.paused_sku_hint ?? pause.sku_id,
    });
  }
  if (typeof data.wait_reason === 'string' && /^wait_[a-z0-9_]+$/.test(data.wait_reason)) {
    throw Object.assign(new Error(data.reason ?? data.wait_reason), { wait_reason: data.wait_reason, code: 'PENDING_EVIDENCE' });
  }
  return data;
}

export function readDirectoryCard(root, claim) {
  for (const key of new Set([claim.reservoir_id, claim.form_id])) {
    if (!key || basename(key) !== key || key === '.' || key === '..') continue;
    const directory = resolve(root, 'cards', key);
    let entry;
    try {
      entry = readHandoff('card.json', directory, 'investigate');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (containsSecretToken(entry)) throw new Error('单卡清单含有凭据标记，请使用已脱敏的数据。');
    assertNoRawPii(entry, 'card.json');
    return { entry, directory };
  }
  return null;
}

function sourceArtifact(store, ref, sources, reader) {
  const binding = sources.find(s => s.raw_artifact_path === ref || s.attempt_id === ref);
  const id = binding?.attempt_id ?? ref;
  const row = store.getAttempt(id);
  if (row?.status !== 'completed' || !row.payload_sha256) {
    throw new Error('渠道回执未在 api_request_ledger 核实完成：' + ref);
  }
  if (row.response_payload_json != null) {
    const data = JSON.parse(row.response_payload_json);
    if (sha256Hex(canonicalJson(data)) === row.payload_sha256) return { row, data };
  }
  if (!row.raw_artifact_path) throw new Error('渠道缺少可核对的原始回执：' + ref);
  const original = reader.read(resolveReceiptFile(binding?.base_dir ?? reader.baseDir, row.raw_artifact_path));
  if (![original.rawFileSha, original.canonicalSha].includes(row.payload_sha256)) throw new Error('Discovery source receipt SHA-256 mismatch: ' + id);
  return { row, data: original.payload };
}

function containsLiteral(row, value) {
  if (typeof row === 'string') return row === value;
  if (!row || typeof row !== 'object' || row.resultStatus === 'no_data') return false;
  return Object.values(row).some(child => containsLiteral(child, value));
}

const redditMethods = new Set(['social_reddit_search', 'social_reddit_post_detail', 'social_reddit_comments', 'social_reddit_post_comments']);

function sellerSpriteMethod(row, params) {
  const tool = row.canonical_tool.replaceAll('.', '_');
  return tool === 'external_call' ? params.tool ?? params.tool_name ?? params.toolname ?? params.api ?? params.api_name ??
    params.apiname ?? params.api_id ?? params.apiid ?? params.name ?? params.action : tool;
}

function redditRows(body, requestedPost) {
  const rows = [];
  function visit(node, parentId = null, postId = null) {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, parentId, postId);
      return;
    }
    if (!node || typeof node !== 'object' || node.kind === 'more' || hasEnvelopeFailureMarkers(node)) return;
    const item = node.data ?? node;
    const title = item.title ?? item.body ?? item.selftext ?? item.text;
    const permalink = item.permalink ?? item.url;
    const url = permalink?.startsWith('/') ? 'https://www.reddit.com' + permalink : permalink;
    const id = item.id ?? item.commentId ?? item.name ?? (item.title ? item.postId : null) ?? url;
    if (id && typeof title === 'string' && title.trim()) {
      const comment = node.kind === 't1' || Boolean(item.parentId ?? item.parent_id ?? parentId) || !item.title;
      const kind = comment ? 'comment' : 'post';
      if (!comment) postId = id;
      const thread = item.postId ?? item.link_id ?? postId;
      rows.push({ lead_id: 'reddit:' + kind + ':' + id, title, source_url: url ?? null,
        metadata: { kind, id, post_id: thread,
          parent_id: item.parentId ?? item.parent_id ?? parentId ?? (comment ? thread : null), text: item.selftext ?? item.body ?? item.text ?? null,
          subreddit: item.subreddit ?? null, upvotes: item.ups ?? item.upvotes ?? item.upvoteCount ?? null, score: item.score ?? null,
          comment_count: item.commentCount ?? item.num_comments ?? item.numComments ?? item.comment_count ?? null } });
      parentId = id;
      postId = thread;
    }
    for (const key of ['post', 'item', 'posts', 'items', 'results', 'comments', 'replies', 'children']) {
      if (item[key]) visit(item[key], parentId, postId ?? item.post?.id ?? null);
    }
  }
  visit(body, null, requestedPost ?? null);
  return rows;
}

function googleTrendRows(body, params) {
  const keyword = body?.keyword ?? params.keyword;
  if (!keyword || (params.keyword && normalizeQueryKey(keyword) !== normalizeQueryKey(params.keyword))) return [];
  const normalizeProp = prop => String(prop).toUpperCase().replace(/^(SHOPPINGCART|FROOGLE)$/, 'SHOPPING');
  const requested = params.gprop ?? params.googleprop;
  const gprop = normalizeProp(body.gprop ?? body.googleProp ?? requested ?? 'WEB');
  if (!['WEB', 'SHOPPING'].includes(gprop) || (requested && normalizeProp(requested) !== gprop)) return [];
  const points = googleTrendsInterest(body);
  if (!points.some(point => point.date && Number.isFinite(point.value))) return [];
  const coverage = evaluateGoogleTrendsSeries({ gprop, coverageRate: body.coverageRate }, points);
  return [{ lead_id: 'google-trends:' + gprop + ':' + keyword, title: keyword,
    metadata: { gprop, interest: points, requested_start: body.requestedStartDate ?? null,
      requested_end: body.requestedEndDate ?? null, coverage } }];
}

function observedRows(result, data, ledgerRow, channelId) {
  let body = unwrapMcpEnvelope(data);
  if (!body || hasEnvelopeFailureMarkers(body)) return [];
  const params = JSON.parse(ledgerRow.normalized_params_json);
  const tool = sellerSpriteMethod(ledgerRow, params);
  if (channelId === '1688_rising_potential_lists' && ledgerRow.provider === '1688_browser') {
    if (!['read_ranking', 'ranking', '1688_new_arrivals_ranking', '1688_domestic_ranking_inspect'].includes(tool)) {
      throw new TypeError('1688 榜单线索必须来自榜单读取回执。');
    }
    assert1688Session(body);
    const chartUrl = body.source_url ?? body.url ?? body.ranking_url;
    const kind = result.ranking_kind ?? params.ranking_kind ?? body.ranking_kind ?? domestic1688RankingKind(chartUrl);
    const urls = [params.ranking_url, params.url, chartUrl, result.source_url].filter(Boolean);
    if (urls.some(url => domestic1688RankingKind(url) !== kind) ||
        [body.ranking_kind, params.ranking_kind].some(value => value && value !== kind)) {
      throw new TypeError('1688 榜单地址或榜单类型与来源不符。');
    }
    if (chartUrl && Array.isArray(body.items)) {
      return body.items.map(item => ({ ...item, source_url: chartUrl, ranking_kind: item.ranking_kind ?? kind }));
    }
  }
  if (channelId === 'reddit' && ledgerRow.provider === 'sellersprite') {
    if (!redditMethods.has(tool)) {
      throw new Error('Reddit source requires a recorded Reddit tool call.');
    }
    body = body.result ?? body.response ?? body;
    const request = params.parameters ?? params.arguments ?? params.params ?? params;
    return redditRows(body.data ?? body, request.postId ?? request.postid ?? request.post_id);
  }
  if (channelId === 'google_trends') {
    if (ledgerRow.provider !== 'sellersprite' || ledgerRow.marketplace !== 'US' ||
        !['keyword_google_trend', 'google_trend'].includes(tool)) return [];
    const trend = body.data ?? body;
    if ((trend.marketplace ?? params.marketplace ?? 'US') !== 'US') return [];
    return googleTrendRows(trend, params);
  }
  if (result.rows_pointer) {
    if (!result.rows_pointer.startsWith('/')) throw new TypeError('rows_pointer must be a JSON Pointer.');
    return result.rows_pointer
      .slice(1)
      .split('/')
      .reduce((node, key) => node?.[key.replaceAll('~1', '/').replaceAll('~0', '~')], data);
  }
  return Array.isArray(body) ? body : body?.leads ?? body?.items ?? body?.rows ?? body?.records ?? body?.queries ?? body?.keywords ??
    body?.results ?? body?.posts ?? body?.listings ?? body?.projects ?? body?.catalog;
}

function discoveryRowPrice(raw) {
  const row = raw?.data ?? raw;
  return row?.price ?? row?.avgPrice ?? row?.reference_price_usd ?? row?.price_usd;
}

function etsyIdentity(item) {
  const url = item.source_url ?? item.listing_url ?? item.url ?? item.link;
  const ids = new Set();
  for (const raw of [item.listing_id, item.listingId, item.observed_id, item.id, url]) {
    if (raw == null) continue;
    const value = String(raw).trim();
    const id = /^\d+$/.test(value) ? value : value.match(/\/listing\/(\d+)(?=[/?#]|$)/i)?.[1];
    if (id) ids.add(id);
  }
  if (ids.size > 1) throw new Error('Conflicting Etsy listing identifiers.');
  return { id: [...ids][0], url };
}

function etsyListing(rows, source) {
  const wanted = etsyIdentity({ ...source.observation, ...source });
  wanted.id ??= etsyIdentity({ id: source.value }).id;
  const entries = (rows ?? []).filter(raw => raw && raw.resultStatus !== 'no_data' && raw.data?.resultStatus !== 'no_data')
    .map(raw => raw.data ?? raw);
  const matches = entries.filter(row => {
    const listing = etsyIdentity(row);
    if (wanted.id) return wanted.id === listing.id;
    if (wanted.url) return wanted.url === listing.url;
    return [row.title, row.product_name].includes(source.value);
  });
  const title = matches[0]?.title ?? matches[0]?.product_name;
  if (typeof title !== 'string' || !title.trim() || (!wanted.id && !wanted.url && matches.length !== 1) ||
      matches.some(row => !eligibleChannelRow('etsy', row) || (row.title ?? row.product_name) !== title ||
        discoveryRowPrice(row) !== discoveryRowPrice(matches[0]))) return null;
  return matches[0];
}

function listingFacts(row) {
  return Object.fromEntries(['title', 'text', 'description', 'body', 'features', 'product_name',
    'price', 'avgPrice', 'monthlySales', 'rating', 'bsr', 'growth', 'salesGrowth', 'third_party_brands']
    .filter(key => row[key] != null).map(key => [key, row[key]]));
}

function verifiedEtsySource(source, rows) {
  const row = etsyListing(rows, source);
  if (!row) throw new Error('Etsy source lacks an eligible matching listing: ' + source.source_id);
  const { id } = etsyIdentity(row);
  return { ...source, ...(id && { listing_id: id }), value: row.title ?? row.product_name, reference_price_usd: discoveryRowPrice(row),
    observation: listingFacts(row) };
}

function eligibleChannelRow(channelId, raw) {
  if (!raw || raw.resultStatus === 'no_data') return false;
  const row = raw.data ?? raw;
  const price = discoveryRowPrice(raw);
  switch (channelId) {
    case 'ss_supply_gap_low_rating': {
      const stars = row.rating ?? row.stars ?? row.star_rating;
      return Number.isFinite(stars) && stars >= BUSINESS_THRESHOLDS.supply_gap_low_rating_min_stars &&
        stars <= BUSINESS_THRESHOLDS.supply_gap_low_rating_max_stars &&
        Number.isFinite(price) && price >= BUSINESS_THRESHOLDS.minimum_reference_price_usd;
    }
    case 'etsy':
      return Number.isFinite(price) && price >= BUSINESS_THRESHOLDS.etsy_handmade_reference_min_usd &&
        price <= BUSINESS_THRESHOLDS.etsy_handmade_reference_max_usd;
    case 'ss_us_seller_high_ticket':
      return Number.isFinite(price) && price >= BUSINESS_THRESHOLDS.minimum_reference_price_usd &&
        String(row.sellerNation ?? row.sellerCountry ?? row.seller_country ?? '').trim().toUpperCase() === 'US';
    case 'flagship_companion_accessories':
      return Number.isFinite(price) && price >= BUSINESS_THRESHOLDS.minimum_reference_price_usd;
    default:
      return true;
  }
}

// Both SellerSprite APIs can scope a catalog to one seller. A broad result
// containing just one Buy Box seller is still a product listing.
function catalogFilter(method, params) {
  const filter = method === 'product_research' ? params.includesellers :
    method === 'asin_list' ? params.sellerinclude : null;
  const seller = Array.isArray(filter) && filter.length === 1 ? filter[0] : filter;
  if (typeof seller !== 'string' || !seller.trim() || /[,;|]/.test(seller)) return null;
  if (params.keyword || params.asins || params.node_paths) return null;
  return seller.trim();
}

const storefrontId = item => item?.sellerId ?? item?.seller_id ?? item?.seller?.id;
const storefrontName = item => item?.sellerName ?? item?.seller_name ?? item?.seller?.name;

// SellerSprite filters by the displayed name. Bind every row to one seller ID,
// including older receipts whose original request used the ID itself.
function catalogOwner(filter, rows) {
  const id = storefrontId(rows?.[0]);
  return filter && id && rows.every(row => storefrontId(row) === id &&
    (filter === id || storefrontName(row) === filter)) ? id : null;
}

function storedCatalog(store, source, row, data, bindings, reader) {
  const pages = [ { row, data }, ...(source.catalog_receipts ?? []).filter(ref => ref !== row.attempt_id)
    .map(ref => sourceArtifact(store, ref, bindings, reader)) ];
  const rows = [];
  let sellerId, selector, summary, previousPage, expectedCursor = 0, complete = true;
  for (const [index, page] of pages.entries()) {
    const body = unwrapMcpEnvelope(page.data) ?? {};
    const normalized = JSON.parse(page.row.normalized_params_json);
    const params = normalized.request ?? normalized;
    // A seller echoed by a generic ASIN search does not establish the scope of a catalog.
    const method = sellerSpriteMethod(page.row, params);
    const filter = catalogFilter(method, params);
    const list = observedRows({}, page.data, page.row, source.channel_id);
    if (!filter || !Array.isArray(list) || (selector && selector !== filter)) return null;
    selector = filter;
    const seller = list.length ? catalogOwner(filter, list) : sellerId;
    if (!seller || (source.seller_id && seller !== source.seller_id) || (sellerId && seller !== sellerId) ||
        page.row.provider !== 'sellersprite' || page.row.marketplace !== 'US' || page.row.account_scope !== row.account_scope ||
        page.row.observation_cutoff_date !== row.observation_cutoff_date) return null;
    if (method === 'asin_list') {
      const pageInfo = body.page ?? body.data?.page;
      complete &&= Number(params.page?.cursor ?? 0) === expectedCursor;
      expectedCursor = pageInfo?.nextCursor ?? expectedCursor + list.length;
    } else {
      complete &&= Number(params.page_num ?? body.page?.pageNum ?? 1) === index + 1;
    }
    complete &&= previousPage !== true;
    previousPage = receiptPagination(page.data);
    sellerId = seller;
    summary ??= body.summary ?? body.data?.summary;
    rows.push(...list);
  }
  const observation = storefrontObservation(rows, { sellerId, catalogSeller: sellerId, summary,
    complete: complete && previousPage === true, observedAt: row.observation_cutoff_date });
  if (!observation) return null;
  for (const ref of source.organic_receipts ?? []) {
    const traffic = sourceArtifact(store, ref, bindings, reader);
    const params = JSON.parse(traffic.row.normalized_params_json);
    const peer = observation.newcomer_organic_observations.find(item => item.asin === params.asin);
    const payload = unwrapMcpEnvelope(traffic.data);
    const body = payload?.data ?? payload;
    const linkedAsins = String(body?.asin ?? '').match(/\b[A-Z0-9]{10}\b/g) ?? [];
    if (peer && traffic.row.provider === 'sif' && traffic.row.marketplace === 'US' &&
        traffic.row.canonical_tool === 'ops_get_asin_traffic_trend' && (params.listingsearch ?? params.listing_search) === false &&
        traffic.row.observation_cutoff_date === row.observation_cutoff_date && body && !hasEnvelopeFailureMarkers(body) &&
        (!body.asin || (linkedAsins.length && linkedAsins.every(asin => asin === peer.asin)))) {
      const series = Array.isArray(body.dates) && body.dates.length === body.nfScore?.length
        ? body.dates.flatMap((date, i) => Number.isFinite(body.nfScore[i]) && /^\d{4}-\d{2}-\d{2}$/.test(date)
          ? [{ date, score: body.nfScore[i] }] : []) : [];
      const organic = body.organic_traffic ?? body.organicTraffic ?? body.organic ?? body.natural ?? body.organicTrafficTrend ??
        (series.length ? series : null);
      if (organic != null) Object.assign(peer, { organic_traffic: organic, receipt_ref: ref });
    }
  }
  observation.observation_status = storefrontStatus(observation);
  return observation;
}

const discoveryReads = {
  sellersprite: new Set(['asin_list','product_research','category_search','category_list','keyword_research','keyword_mining',
    'keyword_miner','keyword_google_trend','google_trend','aba_search','aba_search_terms','market_research']),
  sif: new Set(['market_screen_keyword_opportunities','market_get_keyword_root_trend','ops_get_asin_traffic_trend']),
  exa: new Set(['search','web_search','search_and_contents','get_contents']),
  openai_web_search: new Set(['search','web_search']),
  local_browser: new Set(['read_page','read_storefront','read_catalog','search']),
  '1688_browser': new Set(['read_ranking','read_factory_catalog','search_offers']),
};
function isDiscoveryRead(spec) {
  if (spec.provider === 'sellersprite' && spec.tool_name === 'external_call') {
    const method = sellerSpriteMethod({ canonical_tool: 'external_call' }, spec.params ?? {});
    return redditMethods.has(method) || discoveryReads.sellersprite.has(method);
  }
  return discoveryReads[spec.provider]?.has(spec.tool_name) === true;
}

const listingFields = ['asin', 'parent', 'title', 'sku', 'sellerId', 'sellerName', 'sellers', 'price', 'rating',
  'reviewCount', 'monthlySales', 'monthlySalesScope', 'monthlyRevenue',
  'availableDate', 'imageUrl', 'fulfillment', 'pkgDimensions', 'pkgWeight'];

/** Collect the available, receipt-backed starting rows before Terra chooses a direction. */
export async function collectDiscoverySources(store, { lookup, asOfDate, waveId }, configured, baseDir, { connected, accountScope, supports } = {}) {
  const reader = new CanonicalEvidenceReader(baseDir);
  const sources = [];
  const pending = message => Object.assign(new Error(message), { code: 'PENDING_EVIDENCE' });
  const read = async ({ account_scope, provider, tool_name, params = {} }) => {
    // An unscoped listing or seller-only request requires a search anchor.
    // Bound the catalog by its observation day without imposing a price floor.
    if (tool_name === 'asin_list' && params.sellerInclude && !params.launchDateTo) {
      params = { ...params, launchDateTo: asOfDate };
    }
    const result = await lookup({ account_scope, provider, tool_name, params,
      marketplace: 'US', observation_cutoff_date: asOfDate, artifact_base_dir: baseDir });
    if (result?.attempt_id && result.completed) {
      const original = sourceArtifact(store, result.attempt_id, [], reader);
      const body = unwrapMcpEnvelope(original.data);
      if (body?.pause) readHandoff(body, baseDir, 'channel_intake');
      return original;
    }
    if (result?.status === 'unknown_needs_reconciliation' || result?.blocking_attempt_id) throw new Error('渠道原请求待核对：' + (result.blocking_attempt_id ?? result.attempt_id));
    return null;
  };
  const cached = store.db.prepare(`SELECT * FROM api_request_ledger
    WHERE marketplace='US' AND status='completed' AND observation_cutoff_date=? ORDER BY created_at DESC`).all(asOfDate);
  // Keep access diagnostics outside model inputs and business ranking.
  const sourceAccess = Object.fromEntries([1, 2, 3, 4, 5].map(direction => [direction,
    configured != null ? 'outside_scope' : connected ? 'no_source' : 'offline']));
  const requests = (configured ?? []).flatMap(spec => {
    const channel_id = resolveChannelMeta(spec.channel_id).channel_id;
    if (channel_id === 'google_trends' && !spec.receipt_ref) {
      const keyword = spec.params?.keyword ?? spec.params?.request?.keyword ?? spec.value;
      return googleTrendRequests(keyword, asOfDate).map(request => ({ ...spec, ...request, channel_id }));
    }
    if (channel_id === '1688_rising_potential_lists' && !spec.receipt_ref) {
      const ranking_kind = spec.params?.ranking_kind ?? spec.ranking_kind;
      const urls = [spec.params?.ranking_url, spec.params?.url].filter(Boolean);
      if (!DISCOVERY_CHANNELS[channel_id].ranking_kinds.includes(ranking_kind) ||
          urls.some(url => domestic1688RankingKind(url) !== ranking_kind)) {
        throw new TypeError('1688 发现只允许授权的国内榜单。');
      }
      return [{ ...spec, channel_id, provider: '1688_browser', tool_name: 'read_ranking',
        params: { ...spec.params, ranking_kind } }];
    }
    return [{ ...spec, channel_id }];
  });
  for (const row of cached) {
    const normalized = JSON.parse(row.normalized_params_json);
    const params = normalized.request ?? normalized;
    const tool = sellerSpriteMethod(row, params);
    const channel = resolveChannelMeta(tool);
    const listing = catalogFilter(tool, params) ? 'ss_boutique_storefront_mining' : 'ss_product_listing';
    const aliases = { asin_list: listing, product_research: listing, read_ranking: '1688_rising_potential_lists',
      '1688_new_arrivals_ranking': '1688_rising_potential_lists' };
    const id = channel.known_channel ? channel.channel_id : redditMethods.has(tool) ? 'reddit' : aliases[tool];
    if (id && !requests.some(spec => spec.receipt_ref === row.attempt_id) && !requests.some(spec =>
      spec.provider === row.provider && spec.channel_id === id && !spec.receipt_ref && id !== 'google_trends')) {
      requests.push({ channel_id: id, provider: row.provider, receipt_ref: row.attempt_id,
        params, ...(params.ranking_kind && { ranking_kind: params.ranking_kind }) });
    }
  }
  if (configured == null && connected) {
    // Keep supported starting surfaces available even when one channel already has a cached page.
    const market = { marketplace: 'US' };
    const products = { ...market, launchDateTo: asOfDate, orderField: 'total_units', desc: true, includeFields: listingFields };
    const seeds = [
      ['keyword_library', 'sellersprite', 'keyword_research', market],
      ['ss_product_listing', 'sellersprite', 'asin_list', products],
      ['ss_supply_gap_low_rating', 'sellersprite', 'asin_list', { ...products,
        rating: { min: BUSINESS_THRESHOLDS.supply_gap_low_rating_min_stars, max: BUSINESS_THRESHOLDS.supply_gap_low_rating_max_stars },
        price: { min: BUSINESS_THRESHOLDS.minimum_reference_price_usd } }],
      ['1688_rising_potential_lists', '1688_browser', 'read_ranking', { ranking_kind: 'new_arrival' }],
      ['reddit', 'exa', 'search', { query: 'site:reddit.com "I wish there was"', includeDomains: ['reddit.com'] }],
    ];
    for (const [channel_id, provider, tool_name, params] of seeds) {
      if (requests.some(spec => spec.channel_id === channel_id)) continue;
      if (supports && !supports(provider, tool_name)) {
        sourceAccess[DISCOVERY_CHANNELS[channel_id].direction] = 'unsupported';
        continue;
      }
      requests.push({ channel_id, provider, tool_name, params, account_scope: accountScope ?? 'selection',
        ...(params.ranking_kind && { ranking_kind: params.ranking_kind }) });
    }
  }
  for (const spec of requests) {
    const ch = DISCOVERY_CHANNELS[spec.channel_id];
    if (!ch || ch.active === false) continue;
    if (!(ch.receipt_providers ?? [ch.provider]).includes(spec.provider)) continue;
    if (!spec.receipt_ref && !isDiscoveryRead(spec)) throw new TypeError('未登记的发现只读操作：' + spec.provider + '/' + spec.tool_name);
    if (sourceAccess[ch.direction] !== 'no_eligible_rows') sourceAccess[ch.direction] = 'no_receipt';
    const original = spec.receipt_ref ? sourceArtifact(store, spec.receipt_ref, [], reader) : await read(spec);
    if (!original) continue;
    const { row, data } = original;
    const body = unwrapMcpEnvelope(data);
    if (body?.pause) readHandoff(body, baseDir, 'wave_sources');
    if (row.observation_cutoff_date !== asOfDate) continue;
    const list = observedRows(spec, data, row, ch.channel_id);
    if (!Array.isArray(list)) continue;
    sourceAccess[ch.direction] = 'no_eligible_rows';
    const storefront = isStorefrontChannel(ch.channel_id);
    const mineSellers = storefront || (configured == null && connected && !spec.params?.keyword && ch.channel_id === 'ss_product_listing');
    if (mineSellers) {
      const channel = storefront ? ch.channel_id : 'ss_boutique_storefront_mining';
      const resolvedSellers = new Set();
      const normalized = JSON.parse(row.normalized_params_json);
      const request = normalized.request ?? normalized;
      const filter = catalogFilter(sellerSpriteMethod(row, request), request);
      const scopedSeller = catalogOwner(filter, list);
      const firstPage = Number(request.page?.cursor ?? 0) === 0 && Number(request.page_num ?? 1) === 1;
      const sellers = new Map();
      for (const item of list) {
        const id = storefrontId(item);
        if (id && (!filter || id === scopedSeller)) sellers.set(id, storefrontName(item) || id);
      }
      if (!filter && spec.seller_id && !sellers.has(spec.seller_id)) sellers.set(spec.seller_id, spec.seller_id);
      for (const [seller, name] of sellers) {
        if (sources.some(source => source.channel_id === channel && source.seller_id === seller)) continue;
        const catalog = [], organic = [], catalogRows = [];
        const nativeList = row.canonical_tool === 'asin_list' && (scopedSeller || spec.seller_id || !storefront ||
          supports?.('sellersprite', 'product_research') === false);
        const tool_name = nativeList ? 'asin_list' : 'product_research';
        if (supports && !supports('sellersprite', tool_name) && !spec.receipt_ref) continue;
        const catalogSpec = { provider: 'sellersprite', tool_name, account_scope: row.account_scope };
        let cursor = 0;
        for (let page = 1; ; page++) {
          const params = nativeList
            ? { marketplace: 'US', sellerInclude: [filter ?? name], includeFields: listingFields, orderField: 'total_units', desc: true, page: { cursor, size: 100 } }
            : { marketplace: 'US', includeSellers: seller, page };
          const reuseSeed = page === 1 && firstPage && scopedSeller === seller;
          const part = reuseSeed ? original : await read({ ...catalogSpec, params });
          if (!part || catalog.includes(part.row.attempt_id)) break;
          const items = observedRows({}, part.data, part.row, channel);
          if (!Array.isArray(items) || (items.length && catalogOwner(nativeList ? filter ?? name : seller, items) !== seller)) break;
          if (!items.length) {
            if (catalog.length && receiptPagination(part.data) === true) catalog.push(part.row.attempt_id);
            break;
          }
          if (catalogRows.length && items.every(item => catalogRows.some(old => old.asin === item.asin))) break;
          catalog.push(part.row.attempt_id);
          catalogRows.push(...items);
          if (receiptPagination(part.data) !== false) break;
          if (nativeList) {
            const body = unwrapMcpEnvelope(part.data);
            const next = (body.page ?? body.data?.page)?.nextCursor;
            if (!Number.isSafeInteger(next) || next <= cursor) break;
            cursor = next;
          }
        }
        if (!catalog.length) continue;
        const observation = storefrontObservation(catalogRows, { sellerId: seller, catalogSeller: seller, observedAt: asOfDate });
        if (!observation) continue;
        for (const peer of observation.newcomer_organic_observations) {
          if (peer.organic_traffic != null || !peer.asin || supports?.('sif', 'ops_get_asin_traffic_trend') === false) continue;
          const traffic = await read({ account_scope: spec.sif_account_scope ?? row.account_scope, provider: 'sif',
            tool_name: 'ops_get_asin_traffic_trend', params: { country: 'US', asin: peer.asin, listingSearch: false, granularity: 'day', lastDays: 30 } });
          if (traffic) organic.push(traffic.row.attempt_id);
        }
        resolvedSellers.add(seller);
        sources.push({ source_id: channel + ':' + seller, channel_id: channel, provider: row.provider,
          kind: 'storefront', value: seller, seller_id: seller, receipt_ref: catalog[0], catalog_receipts: catalog, organic_receipts: organic });
      }
      if (storefront) {
        for (const item of list) {
          if (resolvedSellers.has(storefrontId(item))) continue;
          const value = item.title ?? item.product_name ?? item.asin;
          if (value) sources.push({ kind: 'product_listing', value, channel_id: 'ss_product_listing', provider: row.provider,
            source_id: 'ss_product_listing:' + sha256Hex(canonicalJson([row.attempt_id, value])), receipt_ref: row.attempt_id });
        }
        continue;
      }
    }
    for (const raw of list) {
      if (!eligibleChannelRow(ch.channel_id, raw)) continue;
      const item = raw.data ?? raw;
      const listing = ch.channel_id === 'etsy' ? etsyIdentity(item) : null;
      const term = item.query ?? item.keyword ?? item.searchTerm;
      const value = term ?? item.title ?? item.phrase_or_title ?? item.product_name;
      if (!value) continue;
      const kinds = { '1688_rising_potential_lists': 'ranking_entry', '1688_factory_cold_start': 'factory_catalog',
        crowdfunding_kickstarter_indiegogo: 'crowdfunding_project', google_trends: 'query_table' };
      const kind = spec.kind ?? kinds[ch.channel_id] ?? (term ? 'query_table' : ch.direction === 5 && ch.channel_id !== 'etsy' ? 'community_post' : ch.direction === 3 ? 'ranking_entry' : 'product_listing');
      const fields = Object.fromEntries(['ranking_kind','platform','funded','physical_early_bird','source_url','third_party_brands',
        'product_has_third_party_mark','packaging_has_third_party_mark'].filter(key => item[key] != null).map(key => [key, item[key]]));
      const rankingKind = spec.ranking_kind ?? spec.params?.ranking_kind ?? fields.ranking_kind;
      if (ch.channel_id === '1688_rising_potential_lists' && (!ch.ranking_kinds.includes(rankingKind) ||
          (fields.ranking_kind && fields.ranking_kind !== rankingKind))) continue;
      if (ch.channel_id === 'crowdfunding_kickstarter_indiegogo' && !(fields.funded && fields.physical_early_bird)) continue;
      sources.push({ ...spec.source_fields, ...fields, channel_id: ch.channel_id, provider: row.provider, receipt_ref: row.attempt_id,
        source_id: ch.channel_id + ':' + sha256Hex(canonicalJson([row.attempt_id, listing?.id ?? item.offer_id ?? value])), kind, value,
        ...(listing?.id && { listing_id: listing.id }),
        ...((item.source_url ?? item.url) && { source_url: item.source_url ?? item.url }), ...(rankingKind && { ranking_kind: rankingKind }),
        ...(item.price != null || item.avgPrice != null ? { reference_price_usd: item.price ?? item.avgPrice } : {}) });
    }
  }
  if (!sources.length) throw Object.assign(pending('五路发现待补：缺少当日榜单、店铺目录、工厂或站外实查回执，或相应只读连接器。'),
    { sourceAccess });
  for (const source of sources) sourceAccess[DISCOVERY_CHANNELS[source.channel_id].direction] = 'available';
  return { wave_id: waveId, source_access: sourceAccess, sources: [...new Map(sources.map(source => [source.source_id, source])).values()] };
}

function withoutDiscoverySpec({ physical_spec, ...lead }) {
  return lead;
}

function readGate0Triage(packet, candidates, waveId, baseDir, db) {
  const input = readHandoff(packet.input_file ?? packet.input, baseDir, 'Luna Gate-0 输入');
  const receipt = readHandoff(packet.receipt_file ?? packet.receipt, baseDir, 'Luna Gate-0 回执');
  const listings = Array.isArray(input) ? input : (input.listings ?? input.candidates ?? input.items);
  if (
    (input.wave_id && input.wave_id !== waveId) ||
    !Array.isArray(listings) || canonicalJson(listings.map(withoutDiscoverySpec)) !== canonicalJson(candidates.map(withoutDiscoverySpec)) ||
    !(receipt.status === 'ready' && receipt.content_status === 'usable' || receipt.execution_status === 'completed' && receipt.content_status === 'refused') ||
    receipt.triage?.items?.length !== candidates.length ||
    !boundContactSheets(packet, input, listings, receipt, baseDir, { allowMetadata: true, db })
  ) {
    throw new Error('Luna Gate-0 回执与本波渠道实查线索或原图不符。');
  }
  for (const [index, row] of receipt.triage.items.entries()) {
    if (
      row.candidate_id !== candidates[index].candidate_id ||
      !['allowed', 'prohibited', 'skipped_red_ocean', 'unknown'].includes(row.gate0_status)
    ) {
      throw new Error('Luna Gate-0 缺少该线索的分类回执。');
    }
  }
  return receipt.triage;
}

// A wave has one durable row for each verified operation. Record the intent
// before starting a provider. A resumed owner can attach a reconciled receipt;
// the mere absence of its response never authorizes a second submission.
class WaveArtifacts {
  constructor({ store, journal, cursor, specBaseDir, day, providerLookup, providers, runProvider, mark }) {
    Object.assign(this, { store, journal, cursor, specBaseDir, day, providerLookup, providers, runProvider, mark });
  }

  write(step, subject, record) {
    this.journal.assertOwner();
    const payload = serializeCardArtifact(this.store.db, record);
    this.store.db.prepare('INSERT INTO selection_wave_artifacts (batch_id,wave_id,step,subject,artifact_json) ' +
      'VALUES(?,?,?,?,?) ON CONFLICT(batch_id,wave_id,step,subject) DO UPDATE SET artifact_json=excluded.artifact_json')
      .run(this.journal.batchId, this.cursor.waveId, step, subject, payload);
  }

  read(step, subject = '') {
    const row = this.store.db.prepare('SELECT artifact_json FROM selection_wave_artifacts ' +
      'WHERE batch_id=? AND wave_id=? AND step=? AND subject=?')
      .get(this.journal.batchId, this.cursor.waveId, step, subject);
    return row && readCardArtifact(this.store.db, row.artifact_json);
  }

  async observe({ step, subject = '', supplied, execute, verify, publish, priorAttemptId, provider, recoveryAttemptId, requestInput }) {
    const { store, journal, cursor, specBaseDir } = this;
    journal.assertOwner();
    const saved = this.read(step, subject) ?? (priorAttemptId ? { status: 'dispatched', attempt_id: priorAttemptId } : null);
    if (saved?.status === 'verified') return saved;

    const context = { batchId: journal.batchId, waveId: cursor.waveId, step, subject, asOfDate: this.day };
    this.mark(step, subject || null);
    let result = supplied;
    if (result == null && recoveryAttemptId) {
      // The idempotent executor verifies the exact account and request signature before replay or GET.
      result = await this.providers.recoverCurator(requestInput, { ...context, recoveryAttemptId });
    } else if (result == null && saved?.status === 'dispatched' && (!this.providers.idempotentSteps?.has(step) || this.providers.recoverWaveStep)) {
      if (!this.providers.recoverWaveStep) {
        throw new Error('此波已有在途请求，请挂载已核对的回执后续办：' + step + ' ' + subject);
      }
      result = await this.runProvider(provider, () => this.providers.recoverWaveStep({
        ...context, attempt_id: saved.attempt_id ?? null, read_only: true }));
    } else if (result == null && execute) {
      const pending = { status: 'dispatched', attempt_id: saved?.attempt_id ?? null,
        ...(requestInput && { input: requestInput }) };
      const recordAttempt = attemptId => {
        if (typeof attemptId !== 'string' || !attemptId.trim()) throw new TypeError('A wave request requires its actual attempt ID.');
        if (pending.attempt_id === attemptId) return;
        pending.attempt_id = attemptId;
        store.runInTransaction(() => this.write(step, subject, pending));
      };
      const lookup = this.providerLookup && (async spec => {
        journal.beforeDispatch();
        const response = await this.providerLookup({ ...spec, onReserved: recordAttempt }, step);
        if (response?.attempt_id) recordAttempt(response.attempt_id);
        return response;
      });
      try {
        result = await this.runProvider(provider, () => {
          store.runInTransaction(() => {
            journal.beforeDispatch();
            this.write(step, subject, pending);
          });
          return execute({ ...context, lookup, recordAttempt, beforeDispatch: () => journal.beforeDispatch() });
        }, step);
      } catch (error) {
        if (error.code === 'PENDING_EVIDENCE' && !pending.attempt_id && this.providers.idempotentSteps?.has(step)) {
          store.runInTransaction(() => this.write(step, subject, { status: 'pending_evidence' }));
        }
        throw error;
      }
    }
    journal.assertOwner();
    const original = readHandoff(result, specBaseDir, cursor.stepId);
    const { facts, receipt } = verify(original);
    store.runInTransaction(() => {
      journal.assertOwner();
      publish?.(facts);
      this.write(step, subject, { status: 'verified', facts, receipt, base_dir: resolve(specBaseDir) });
    });
    return { facts, receipt };
  }
}

function verifiedSources(store, wave, waveId, reader) {
  const baseDir = reader.baseDir;
  const supplied = wave.discovery_source_receipts ?? [];
  bindDiscoverySourceReceipts(store, supplied, baseDir, reader);
  const bindings = supplied.map(source => ({
    attempt_id: source.attempt_id, raw_artifact_path: source.raw_artifact_path,
    payload_sha256: source.payload_sha256, base_dir: resolve(baseDir),
  }));
  if (!Array.isArray(wave.sources) || !wave.sources.length) throw new Error('Discovery wave requires verified source observations.');
  const sources = [];
  let exhausted = wave.sources_exhausted === true;
  for (const source of wave.sources) {
    const { data, row } = sourceArtifact(store, source.receipt_ref, bindings, reader);
    const channel = resolveChannelMeta(source.channel_id);
    let channelId = channel.channel_id;
    const listedRows = observedRows(source, data, row, channelId);
    const native = (channelId === 'reddit' && row.provider === 'sellersprite') || channelId === 'google_trends';
    let matches, observation;
    if (channelId === 'etsy') {
      if (row.provider !== source.provider) throw new Error('Etsy source provider mismatch.');
      sources.push(verifiedEtsySource(source, listedRows));
      if (!bindings.some(binding => binding.attempt_id === row.attempt_id)) bindings.push({ attempt_id: row.attempt_id,
        raw_artifact_path: row.raw_artifact_path, payload_sha256: row.payload_sha256, base_dir: resolve(baseDir) });
      continue;
    }
    if (native) {
      const observed = listedRows.find(item => [item.title, item.source_url, item.metadata.id, item.metadata.text].includes(source.value) &&
        (!source.gprop || item.metadata.gprop === source.gprop) && (!source.observed_id || item.metadata.id === source.observed_id));
      observation = observed;
      matches = Boolean(observation);
      if (channelId === 'reddit' && terminalReceiptPage(data) === false) exhausted = false;
    } else if (isStorefrontChannel(channelId)) {
      const body = unwrapMcpEnvelope(data);
      observation = storedCatalog(store, source, row, data, bindings, reader);
      matches = observation && [observation.seller_id, body.store_name, body.sellerName].includes(source.value);
      if (!matches && observation) matches = listedRows?.some(item => containsLiteral(item, source.value));
      if (!observation) {
        channelId = 'ss_product_listing';
        exhausted = false;
      } else if (!observation.pagination_complete) exhausted = false;
    } else if (channelId === 'flagship_companion_accessories') {
      matches = containsCompanionQuery(listedRows?.filter(item => item.resultStatus !== 'no_data'), source.value);
    } else if (Array.isArray(listedRows) && (channel.non_keyword_origin || ['ranking_entry', 'listing', 'product_listing'].includes(source.kind))) {
      const observed = listedRows.find(item => eligibleChannelRow(channelId, item) && containsLiteral(item, source.value));
      matches = Boolean(observed);
      if (observed && channel.non_keyword_origin && !['query_table', 'category_node'].includes(source.kind)) {
        const context = Object.fromEntries(['title', 'text', 'description', 'body', 'features', 'product_name'].filter(key => observed[key] != null)
          .map(key => [key, observed[key]]));
        if (Object.keys(context).length) observation = context;
      }
    } else {
      const body = unwrapMcpEnvelope(data);
      matches = body && !hasEnvelopeFailureMarkers(body) && containsLiteral(body, source.value);
    }
    if (!matches && isStorefrontChannel(channel.channel_id) && channelId === 'ss_product_listing' && row.provider === source.provider) {
      for (const listing of listedRows ?? []) {
        const value = listing.title ?? listing.product_name ?? listing.asin;
        if (value) sources.push({ source_id: source.source_id + ':' + (listing.asin ?? sha256Hex(value)), receipt_ref: source.receipt_ref,
          channel_id: channelId, provider: row.provider, kind: 'product_listing', value, storefront_status: '待核' });
      }
      if (!bindings.some(binding => binding.attempt_id === row.attempt_id)) bindings.push({ attempt_id: row.attempt_id,
        raw_artifact_path: row.raw_artifact_path, payload_sha256: row.payload_sha256, base_dir: resolve(baseDir) });
      continue;
    }
    if (row.provider !== source.provider || !matches) throw new Error('Planner seed is absent from the recorded source: ' + source.source_id);
    const matched = listedRows?.find?.(raw => containsLiteral(raw, source.value));
    const item = matched?.data ?? matched;
    const sourcePrice = item?.avgPrice ?? item?.price;
    const context = Object.fromEntries(['price','avgPrice','monthlySales','rating','bsr','growth','salesGrowth','third_party_brands']
      .filter(key => item?.[key] != null).map(key => [key, item[key]]));
    if (Object.keys(context).length) observation = { ...observation, ...context };
    sources.push({ ...source, ...(source.reference_price_usd == null && Number.isFinite(sourcePrice) &&
      { reference_price_usd: sourcePrice }), channel_id: channelId, ...(channelId !== channel.channel_id && { kind: 'product_listing' }),
      ...(isStorefrontChannel(channelId) && { pagination_complete: observation.pagination_complete,
        seller_id: observation.seller_id, observation_status: observation.observation_status }),
      ...(observation && { observation }) });
    if (!bindings.some(binding => binding.attempt_id === row.attempt_id)) {
      bindings.push({ attempt_id: row.attempt_id, raw_artifact_path: row.raw_artifact_path,
        payload_sha256: row.payload_sha256, base_dir: resolve(baseDir) });
    }
  }
  return { facts: { wave_id: wave.wave_id ?? waveId, sources, source_access: wave.source_access,
    sources_exhausted: exhausted, bindings }, receipt: bindings.map(row => row.attempt_id) };
}

function verifiedChannel(store, plan, result, header, reader, day) {
  const bindings = header.bindings;
  bindDiscoverySourceReceipts(store, result.discovery_source_receipts ?? [], reader.baseDir, reader);
  const { row, data } = sourceArtifact(store, result.attempt_id, bindings, reader);
  const origin = bindings.find(binding => [binding.attempt_id, binding.raw_artifact_path].includes(plan.receipt_ref));
  const normalized = JSON.parse(row.normalized_params_json);
  const params = normalized.request ?? normalized;
  const tool = sellerSpriteMethod(row, params);
  const reddit = plan.channel_id === 'reddit' && row.provider === 'sellersprite' && redditMethods.has(tool);
  const source = header.sources.find(item => item.source_id === plan.source_id);
  const searchFromSource = plan.plan_key || source?.kind === 'query_table' ||
    ['google_trends', 'reddit'].includes(plan.channel_id) || !['sellersprite', 'sif'].includes(plan.provider);
  const amazonValidation = searchFromSource && origin && row.attempt_id !== origin.attempt_id &&
    ['sellersprite', 'sif'].includes(row.provider) && !reddit;
  if ((!amazonValidation && row.provider !== plan.provider) || result.source_id !== plan.source_id ||
      (result.plan_key && result.plan_key !== plan.plan_key) ||
      (result.query && normalizeQueryKey(result.query) !== normalizeQueryKey(plan.query))) {
    throw new Error('Channel result is bound to a different provider or plan.');
  }
  if (amazonValidation) {
    const terms = [params.keyword, params.query, params.searchterm, params.search_term, params.searchterms, params.keywords, params.keyword_root].flat();
    if (redditMethods.has(tool) || ['keyword_google_trend', 'google_trend'].includes(tool) || row.marketplace !== 'US' ||
        !terms.some(term => typeof term === 'string' && normalizeQueryKey(term) === normalizeQueryKey(plan.query))) {
      throw new Error('Amazon search receipt does not bind the planned US query.');
    }
  }
  const fullStore = isStorefrontChannel(plan.channel_id) && row.attempt_id === origin?.attempt_id &&
    source?.observation?.seller_id && catalogOwner(catalogFilter(tool, params),
      observedRows({}, data, row, plan.channel_id)) === source.observation.seller_id;
  if (isStorefrontChannel(plan.channel_id) && !fullStore && !amazonValidation) {
    throw new Error('店铺反推必须对应原卖家的目录回执。');
  }
  let rows;
  if (fullStore) {
    const catalog = new Map();
    for (const ref of new Set([row.attempt_id, ...(source.catalog_receipts ?? [])])) {
      const page = sourceArtifact(store, ref, bindings, reader);
      for (const item of observedRows({}, page.data, page.row, plan.channel_id) ?? []) {
        catalog.set(item.asin ?? item.lead_id ?? item.title, { ...item, catalog_attempt_id: page.row.attempt_id });
      }
    }
    rows = [...catalog.values()];
  } else {
    rows = observedRows(result, data, row, amazonValidation ? null : plan.channel_id);
  }
  if (!Array.isArray(rows)) throw new Error('The channel receipt needs an observed row array.');
  if (reddit && origin && origin.attempt_id !== row.attempt_id) {
    const post = source?.observation?.metadata?.post_id;
    if (post && rows.some(item => String(item.metadata.post_id).replace(/^t3_/, '') !== String(post).replace(/^t3_/, ''))) {
      throw new Error('Reddit detail or comments belong to a different source post.');
    }
  }
  const eligible = rows.map((raw, index) => ({ raw, index })).filter(({ raw }) => eligibleChannelRow(amazonValidation ? null : plan.channel_id, raw));
  if (result.leads && result.leads.length !== rows.length && result.leads.length !== eligible.length) {
    throw new Error('Every channel row must be accounted for in its source receipt.');
  }
  const localIds = new Set();
  const leads = eligible.map(({ raw, index }, position) => {
    const supplied = result.leads?.[result.leads.length === rows.length ? index : position];
    const listing = supplied ?? raw;
    const term = raw.query ?? raw.keyword ?? raw.searchTerm;
    const title = listing.phrase_or_title ?? listing.title ?? term;
    const lead = { ...listing, lead_id: listing.lead_id ?? raw.asin ??
      (title && 'row:' + sha256Hex(canonicalJson([row.attempt_id, title]))) };
    // SellerSprite's public variations are separate from the title. Bind them at intake
    // so an old wave reuses its original, signed input and a handoff cannot invent a size.
    delete lead.variant_attributes;
    delete lead.variant_parent_asin;
    if (row.provider === 'sellersprite' && tool === 'asin_list' && raw.asin && typeof raw.sku === 'string' && raw.sku.trim()) {
      lead.variant_attributes = raw.sku;
      if (raw.parent) lead.variant_parent_asin = raw.parent;
    }
    if (!title || !containsLiteral(raw, title) || !lead.lead_id || localIds.has(lead.lead_id) ||
        (['post', 'comment'].includes(raw.metadata?.kind) && raw.lead_id !== lead.lead_id)) {
      throw new Error('Channel lead must have a unique ID and the title observed on its source row.');
    }
    localIds.add(lead.lead_id);
    const attempt = amazonValidation ? origin.attempt_id : fullStore ? raw.catalog_attempt_id : row.attempt_id;
    let rowChannel = plan.channel_id;
    if (rowChannel === 'flagship_companion_accessories' &&
        ![source?.value, plan.query].some(query => query && (containsCompanionQuery([raw], query) ||
          normalizeQueryKey(title).includes(normalizeQueryKey(query))))) {
      rowChannel = term ? 'keyword_library' : 'ss_product_listing';
    }
    if (isStorefrontChannel(rowChannel) && !fullStore) {
      rowChannel = 'ss_product_listing';
    }
    const { source_refs, amazon_searches, ...sourceMetadata } = raw.metadata ?? lead.metadata ?? {};
    return { ...lead, ...(lead.metadata || raw.metadata ? { metadata: sourceMetadata } : {}), title, phrase_or_title: title,
      source_channel: rowChannel, source_attempt_id: rowChannel === plan.channel_id ? attempt : row.attempt_id,
      source_ref: 'request:' + (rowChannel === plan.channel_id ? attempt : row.attempt_id),
      ...(!fullStore && (plan.plan_key || amazonValidation) && { metadata: { ...sourceMetadata,
        amazon_searches: [{ query: plan.query, attempt_id: amazonValidation ? row.attempt_id : null }] } }),
      observed_at: row.observation_cutoff_date ?? day };
  });
  const paginationComplete = fullStore ? source.observation.pagination_complete : store.recordObservedPagination(row, terminalReceiptPage(data));
  return { facts: { leads, pagination_complete: paginationComplete, ...(fullStore && { catalog: true }) },
    receipt: { attempt_id: row.attempt_id, payload_sha256: row.payload_sha256, rows_pointer: result.rows_pointer ?? null } };
}

function verifiedCurator(store, packet, input, baseDir) {
  const line = readSelectionWorkflowLine(packet, 'reservoir-curator', { baseDir, waveId: input.wave_id, receiptLedger: store });
  const allowed = new Map(input.leads.filter(goesToReservoirCurator).map(lead => [lead.lead_id, lead]));
  const comparable = leads => leads.map(({ needs_review = false, needs_terra_gate0_confirmation = false, review_reasons = [],
    semantic_neighbors, semantic_origins, ...lead }) => ({ ...lead, needs_review, needs_terra_gate0_confirmation, review_reasons }));
  if (!line || canonicalJson(comparable(line.input.leads)) !== canonicalJson(comparable(input.leads)) || line.result.items.length !== allowed.size ||
      canonicalJson(curatorWireEvidence(line.input)) !== canonicalJson(curatorWireEvidence(input))) {
    throw new Error('Curator receipt omits observed leads or binds a different input.');
  }
  for (const item of line.result.items) {
    const lead = allowed.get(item.lead_id);
    if (!lead || item.source_channel !== lead.source_channel || item.form_id !== lead.form_id ||
        (lead.promotion_track === 'track_c_steady_sample' && item.promotion_track !== lead.promotion_track)) {
      throw new Error('Curator receipt does not match the lead that passed Gate 0.');
    }
  }
  return { facts: line.result.items, receipt: packet };
}

function exactCuratorCoverage(items, allowed) {
  if (!Array.isArray(items) || items.length !== allowed.length) return false;
  const ids = new Set(allowed.map(lead => lead.lead_id));
  return items.every(item => ids.delete(item.lead_id)) && !ids.size;
}

// Only an authenticated, completed whole-wave response with incomplete coverage
// permits splitting an already paid wave. An unresolved response never authorizes a new POST.
function incompleteWholeWave(store, attemptId, allowed) {
  if (!attemptId || !store._hasTable('openai_request_ledger')) return false;
  const row = store.db.prepare('SELECT status,raw_receipt_json,raw_receipt_sha256 FROM openai_request_ledger WHERE attempt_id=?').get(attemptId);
  if (row?.status !== 'completed' || !row.raw_receipt_json || sha256Hex(row.raw_receipt_json) !== row.raw_receipt_sha256) return false;
  const result = extractStructuredResponsePayload(JSON.parse(row.raw_receipt_json), 'ReservoirCurator');
  return !exactCuratorCoverage(result.items, allowed);
}

function validateCuratorClusters(items, clusters) {
  for (const item of items) {
    if (item.gate0_disposition !== 'allowed') continue;
    const key = item.synonym_cluster_key;
    const seen = clusters.get(key) ?? {};
    const identity = item.physical_spec && reservoirPhysicalIdentity(item.physical_spec);
    if ((seen.identity && identity && seen.identity !== identity) ||
        (seen.form && item.form_id && seen.form !== item.form_id)) {
      throw new Error('Conflicting physical specification or form in synonym cluster ' + key);
    }
    seen.identity ??= identity;
    seen.form ??= item.form_id;
    clusters.set(key, seen);
  }
}

function chunkCatalog(leads, catalog, prior, vectors) {
  const keys = new Set();
  for (const lead of leads) {
    for (const neighbor of lead.semantic_neighbors ?? []) {
      const key = neighbor.cluster ?? prior.get(neighbor.lead_id)?.synonym_cluster_key;
      if (key) keys.add(key);
    }
    // The cross-channel radar omits same-channel neighbors. Compare the already paid vectors
    // with earlier chunks as well, so equivalent titles can reuse a signed key in either case.
    let best, score = -Infinity;
    for (const [id, row] of prior) {
      const similarity = cosineSimilarity(vectors.get(lead.lead_id), vectors.get(id));
      if (similarity != null && similarity > score) { best = row; score = similarity; }
    }
    if (best) keys.add(best.synonym_cluster_key);
    for (const row of catalog.values()) {
      if ((lead.form_id && row.form_id === lead.form_id) ||
          (lead.physical_spec && row.physical_spec && canonicalJson(lead.physical_spec) === canonicalJson(row.physical_spec)) ||
          row.canonical_label === (lead.title ?? lead.phrase_or_title)) keys.add(row.synonym_cluster_key);
    }
  }
  return [...keys].sort().map(key => catalog.get(key)).filter(Boolean);
}

async function curateWave(artifacts, input, handoff, providers, vectors, snapshot) {
  const { store, specBaseDir } = artifacts;
  const step = 'ReservoirCurator';
  if (snapshot) {
    // Neighbours and the catalog can evolve while another card enters the pool.
    // Actual lead changes require reconciliation, never a replay under a stale description.
    const observations = leads => canonicalJson(leads.map(({ semantic_neighbors, ...lead }) => lead));
    if (observations(input.leads) !== observations(snapshot.leads)) {
      throw new Error('Curator lead evidence changed since the first dispatch.');
    }
    input = snapshot;
  } else {
    store.runInTransaction(() => artifacts.write('curator_input', '', { input }));
  }
  const allowed = input.leads.filter(goesToReservoirCurator);
  const saved = artifacts.read(step);
  const supplied = handoff && readHandoff(handoff, specBaseDir, step);
  const packets = Array.isArray(supplied) ? supplied : supplied?.chunks;
  const clusters = new Map();
  const observe = (part, subject, packet, recoveryAttemptId = null) => artifacts.observe({
    step, subject, supplied: packet, recoveryAttemptId, requestInput: part,
    execute: providers.curate && (context => providers.curate(part, context)),
    verify(receipt) {
      const result = verifiedCurator(store, receipt, part, specBaseDir);
      validateCuratorClusters(result.facts, clusters);
      return result;
    },
  });
  const chunkSize = 30;
  let items;
  if (packets != null && !Array.isArray(packets)) throw new TypeError('Curator chunks must be an array of receipts.');
  if (allowed.length <= chunkSize && packets?.length > 1) throw new Error('Unexpected extra Curator receipts for one group.');
  const firstChunk = artifacts.read(step, 'chunk:1/' + Math.ceil(allowed.length / chunkSize));
  const explicitWhole = (supplied && !packets) || saved?.status === 'verified';
  let wholeAttempt;
  if (!explicitWhole && !firstChunk && !incompleteWholeWave(store, saved?.attempt_id, allowed)) {
    const prior = providers.findCuratorAttempt(input, saved?.attempt_id);
    if (prior && !incompleteWholeWave(store, prior.attempt_id, allowed)) wholeAttempt = prior.attempt_id;
    if (!prior && saved?.status === 'dispatched' && !providers.recoverWaveStep) {
      throw Object.assign(new Error('先核对原整波 Curator 在途回执。'), { code: 'PENDING_EVIDENCE' });
    }
  }
  if (explicitWhole || wholeAttempt || allowed.length <= chunkSize ||
      (!firstChunk && providers.recoverWaveStep && saved?.status === 'dispatched' && !incompleteWholeWave(store, saved.attempt_id, allowed))) {
    const wholePacket = packets ? (allowed.length <= chunkSize ? packets[0] : undefined) : supplied;
    items = (await observe(input, '', wholePacket, wholeAttempt)).facts;
  } else {
    const ordered = allowed.toSorted((a, b) => a.lead_id < b.lead_id ? -1 : a.lead_id > b.lead_id ? 1 : 0);
    const count = Math.ceil(ordered.length / chunkSize);
    const packetByWave = new Map();
    const partId = i => input.wave_id + '#chunk:' + (i + 1) + '/' + count;
    const expectedWaves = new Set(Array.from({ length: count }, (_, i) => partId(i)));
    for (const value of packets ?? []) {
      if (value == null) continue;
      const packet = readHandoff(value, specBaseDir, step);
      const source = packet.input_file ? readHandoff(packet.input_file, specBaseDir, step) : packet.input;
      const id = source?.wave_id;
      if (!expectedWaves.has(id) || packetByWave.has(id)) throw new Error('Unexpected or duplicate Curator chunk receipt: ' + id);
      packetByWave.set(id, packet);
    }
    const catalog = new Map(input.existing_reservoir_catalog.map(row => [row.synonym_cluster_key, row]));
    const prior = new Map();
    const readChunk = async (i, leads) => {
      const subject = 'chunk:' + (i + 1) + '/' + count;
      const operation = artifacts.read(step, subject);
      const original = operation?.input;
      if (original && (original.wave_id !== partId(i) || canonicalJson(curatorWireEvidence({ wave_id: original.wave_id, leads })) !==
          canonicalJson(curatorWireEvidence({ wave_id: original.wave_id, leads: original.leads })))) {
        throw new Error('Saved Curator chunk no longer matches the wave evidence: ' + subject);
      }
      // Rebuild the cross-chunk consistency check once from verified facts. Only
      // unfinished chunks need a request and a catalog of relevant prior leads.
      if (operation?.status === 'verified') {
        artifacts.journal.assertOwner();
        validateCuratorClusters(operation.facts, clusters);
        return operation.facts;
      }
      const part = original ?? { wave_id: partId(i), leads, existing_reservoir_catalog: chunkCatalog(leads, catalog, prior, vectors) };
      const packet = packetByWave.get(part.wave_id);
      const previous = !packet && operation?.status === 'dispatched'
        ? providers.findCuratorAttempt(part, operation.attempt_id) : null;
      if (!previous && operation?.attempt_id && !packet && !providers.recoverWaveStep) {
        throw Object.assign(new Error('先核对原分组 Curator 在途回执。'), { code: 'PENDING_EVIDENCE' });
      }
      return (await observe(part, subject, packet, previous?.attempt_id)).facts;
    };
    items = [];
    for (let i = 0; i < count; i++) {
      const leads = ordered.slice(i * chunkSize, (i + 1) * chunkSize);
      const verified = await readChunk(i, leads);
      if (!exactCuratorCoverage(verified, leads)) throw new Error('Curator chunk coverage mismatch: ' + partId(i));
      for (const row of verified.toSorted((a, b) => a.potential_rank - b.potential_rank)) {
        if (row.gate0_disposition === 'allowed') {
          prior.set(row.lead_id, row);
          catalog.set(row.synonym_cluster_key, row);
        }
        items.push({ ...row, wave_id: input.wave_id, potential_rank: items.length + 1 });
      }
    }
  }
  if (!exactCuratorCoverage(items, allowed)) throw new Error('Curator must cover every admitted lead_id exactly once across the wave.');
  return items;
}

function corroboratingSources(lead, header) {
  const links = new Map();
  const add = (attempt, channel, phrase, link_role) => {
    if (!attempt || attempt === lead.source_attempt_id) return;
    const lead_id = 'source:' + sha256Hex(canonicalJson([lead.lead_id, lead.source_attempt_id, attempt, channel]));
    if (!links.has(lead_id)) links.set(lead_id, { lead_id, source_channel: channel, phrase_or_title: phrase,
      source_attempt_id: attempt, source_ref: 'request:' + attempt, observed_at: lead.observed_at, link_role });
  };
  for (const hit of lead.metadata?.source_refs ?? []) {
    const seed = header.sources.find(row => row.source_id === hit.source_id);
    add(hit.source_attempt_id, hit.source_channel, seed?.value ?? hit.query, 'corroboration');
  }
  for (const hit of lead.metadata?.amazon_searches ?? []) add(hit.attempt_id, 'ss_product_listing', hit.query, 'station_verification');
  return [...links.values()];
}

async function semanticObservations(store, leads, embed, concurrency, targets) {
  const vectors = new Map();
  const texts = leads.map(semanticText);
  const pool = !targets.length ? [] : store.db.prepare('SELECT synonym_cluster_key,source_channels_json,physical_spec_json,embedding,embedding_model FROM reservoir_items').all()
    .map(row => ({ cluster: row.synonym_cluster_key, channels: JSON.parse(row.source_channels_json), physical: row.physical_spec_json,
      vector: row.embedding_model === EMBEDDING_MODEL ? storedVector(row.embedding) : null }));
  // Only the reads are independent. Keep the original order for equal similarities.
  const byText = new Map(await mapConcurrent([...new Set(texts)], concurrency, async text => {
    try { return [text, await embed?.(text)]; }
    catch (error) {
      if (!['PENDING_RECOVERY','ACCOUNT_FENCED_PENDING_RECOVERY','BUDGET_DISABLED','AMBIGUOUS_OUTCOME'].includes(error.code) &&
          !(error.name === 'OpenAiAmbiguousOutcomeError' || error.name === 'OpenAiHttpError')) throw error;
      // The embedding ledger retains the failure or uncertain reservation. Structured features remain usable.
      return [text, null];
    }
  }));
  for (const [i, lead] of leads.entries()) {
    const vector = byText.get(texts[i]);
    if (vector) vectors.set(lead.lead_id, vector);
    if (targets.length) pool.push({ lead_id: lead.lead_id, channels: [lead.source_channel], vector, physical: canonicalJson(lead.physical_spec ?? {}) });
  }
  for (const lead of targets) {
    const neighbors = new Map();
    const vector = vectors.get(lead.lead_id);
    const physical = lead.physical_spec && canonicalJson(lead.physical_spec);
    for (const other of pool) {
      if (other.lead_id === lead.lead_id || (other.channels.length === 1 && other.channels[0] === lead.source_channel)) continue;
      const cosine = cosineSimilarity(vector, other.vector);
      const matchingSpec = physical && physical !== '{}' && other.physical === physical;
      if (cosine == null && !matchingSpec) continue;
      for (const channel of other.channels) {
        const prior = neighbors.get(channel);
        if (channel === lead.source_channel || (prior && (cosine == null || (prior.cosine ?? -Infinity) >= cosine))) continue;
        neighbors.set(channel, { channel, cluster: other.cluster, lead_id: other.lead_id, cosine,
          basis: cosine == null ? 'matching_physical_spec' : 'embedding' });
      }
    }
    if (neighbors.size) lead.semantic_neighbors = [...neighbors.values()];
  }
  return vectors;
}

// Count inside the sealing transaction. The planner's older catalog may not reflect a
// concurrent insertion. The first allowed lead owns each new cluster's direction.
function intakeCounts(db, sources, plans, receipts, leads, allowed) {
  const counts = Object.fromEntries([...receipts].map(([direction, ids]) => [direction, {
    source_rows: sources.filter(s => resolveChannelMeta(s.channel_id).direction === direction).length,
    plans: plans.filter(p => resolveChannelMeta(p.channel_id).direction === direction).length,
    intake_receipts: ids.has(undefined) ? null : ids.size,
    unique_leads: leads.filter(l => resolveChannelMeta(l.source_channel).direction === direction).length,
    allowed_leads: 0, new_items: 0, merged_in_wave: 0, merged_existing: 0,
  }]));
  const keys = allowed.map(item => item.synonym_cluster_key.trim());
  const existing = new Set(db.prepare(`SELECT synonym_cluster_key FROM reservoir_items
    WHERE synonym_cluster_key IN (SELECT value FROM json_each(?))`).all(JSON.stringify(keys)).map(row => row.synonym_cluster_key));
  const added = new Set();
  for (const [i, item] of allowed.entries()) {
    const row = counts[item.primary_direction];
    row.allowed_leads++;
    if (existing.has(keys[i])) row.merged_existing++;
    else if (added.has(keys[i])) row.merged_in_wave++;
    else {
      added.add(keys[i]);
      row.new_items++;
    }
  }
  return { counts, newItems: added.size };
}

export function discoveryWaveProgress(journal) {
  const waves = journal.waves();
  const completed = waves.filter(wave => ['complete', 'exhausted'].includes(wave.status));
  const waitingWave = waves.find(wave => ['active', 'paused_error'].includes(wave.status));
  return { completed, waitingWave, exhausted: completed.some(wave => wave.status === 'exhausted') };
}

export async function refillReservoir({ store, manifest, providers, journal, cursor, specBaseDir, day, providerLookup,
  runProvider, modelConcurrency = 1, progress = discoveryWaveProgress(journal) }) {
  const reader = new CanonicalEvidenceReader(specBaseDir);
  const { completed, waitingWave } = progress;
  const waveNumber = completed.length;
  cursor.stepId = 'DiscoveryWavePlanner';
  cursor.waveId = waitingWave?.wave_id ?? journal.batchId + ':wave:' + (waveNumber + 1);
  const receipts = new Map([1, 2, 3, 4, 5].map(direction => [direction, new Set()]));
  const directions = Object.fromEntries([...receipts.keys()].map(direction => [direction, 'not_scheduled']));
  const outcomes = { directions, gate0_skipped: [] };
  let plans = JSON.parse(waitingWave?.planned_queries_json ?? '[]');
  let plannerAttempt = waitingWave?.planner_attempt_id ?? null;
  let activeDirection;
  const mark = (step, subject = null) => {
    store.runInTransaction(() => {
      journal.assertOwner();
      outcomes.next_action = { step, subject };
      journal.saveWave(cursor.waveId, 'active', { plans, outcomes, plannerAttempt });
    });
  };
  const artifacts = new WaveArtifacts({ store, journal, cursor, specBaseDir, day, providerLookup, providers, runProvider, mark });
  try {
    store.runInTransaction(() => {
      journal.assertOwner();
      journal.beginWave(cursor.waveId, waitingWave);
    });
    let handoff = manifest.waves?.[waveNumber];
    if (handoff != null) handoff = readHandoff(handoff, specBaseDir, cursor.stepId);
    const { facts: header } = await artifacts.observe({
      step: 'wave_sources', supplied: handoff,
      // A mixed source collector can visit the signed-in tab before it returns its list of channels.
      provider: providers.wave?.provider ?? '1688_browser',
      priorAttemptId: plannerAttempt,
      execute: providers.wave && (context => providers.wave({ ...context, index: waveNumber }, context)),
      verify(wave) {
        handoff = wave;
        return verifiedSources(store, wave, cursor.waveId, reader);
      },
      publish(header) {
        if (header.wave_id !== cursor.waveId) {
          const previous = journal.waves().find(wave => wave.wave_id === cursor.waveId);
          journal.beginWave(header.wave_id, previous);
          store.db.prepare('UPDATE selection_wave_artifacts SET wave_id=? WHERE batch_id=? AND wave_id=?')
            .run(header.wave_id, journal.batchId, cursor.waveId);
          cursor.waveId = header.wave_id;
        }
        mark('DiscoveryWavePlanner');
      },
    });
    if (handoff?.wave_id && handoff.wave_id !== header.wave_id) throw new Error('A resumed wave cannot use a different wave ID.');
    if (header.source_access) outcomes.source_access = header.source_access;
    const sourceDigest = sha256Hex(canonicalJson(header.sources));
    if (completed.some(row => row.status === 'complete' && JSON.parse(row.channel_outcomes_json).filtered_sources_sha256 === sourceDigest)) {
      delete outcomes.next_action;
      Object.assign(outcomes, { wave_filtered_empty: true, filtered_sources_sha256: sourceDigest });
      journal.saveWave(cursor.waveId, header.sources_exhausted ? 'exhausted' : 'complete', { outcomes });
      if (header.sources_exhausted) return { exhausted: true, queued: 0, new_items: 0 };
      return { waitingForSources: Object.assign(new Error('本批已过滤这组来源，等待新的发现原件。'), { code: 'PENDING_EVIDENCE' }) };
    }
    let radar;
    // Rehydrate price and description together. Already verified plans never re-enter this path.
    let plannerSources;
    const plannerInput = () => {
      plannerSources ??= header.sources.map(source => {
        if (source.channel_id !== 'etsy') return source;
        const { row, data } = sourceArtifact(store, source.receipt_ref, header.bindings, reader);
        return verifiedEtsySource(source, observedRows(source, data, row, source.channel_id));
      });
      radar ??= store.reservoir.discoveryContext();
      return { wave_id: cursor.waveId, ...radar, sources: plannerSources };
    };
    const { facts: planner } = await artifacts.observe({
      step: 'DiscoveryWavePlanner', supplied: handoff?.planner_receipt,
      priorAttemptId: plannerAttempt,
      execute: providers.plan && (context => providers.plan(plannerInput(), context)),
      verify(packet) {
        const line = readSelectionWorkflowLine(packet, 'discovery-wave-planner',
          { baseDir: specBaseDir, waveId: cursor.waveId, receiptLedger: store });
        const { sources } = plannerInput();
        const variants = [sources, historicalPlannerSources(sources),
          historicalPlannerSources(sources, { omitObservations: true }),
          historicalPlannerSources(sources, { omitObservations: true, omitListingIds: false })];
        if (!line || !variants.some(rows => canonicalJson(line.input.sources) === canonicalJson(rows))) {
          throw new Error('The planner receipt does not cover this wave and its verified sources.');
        }
        const signature = plan => canonicalJson([plan.receipt_ref, plan.channel_id, normalizeQueryKey(plan.query)]);
        const previous = new Set(completed.filter(w => w.wave_id !== cursor.waveId)
          .flatMap(w => JSON.parse(w.planned_queries_json).map(signature)));
        if (line.result.plans.length && line.result.plans.every(plan => previous.has(signature(plan)))) {
          throw Object.assign(new Error('本批已核实这些来源与查询，等待新的购买词或新来源原件。'), { code: 'PENDING_EVIDENCE' });
        }
        return { facts: { plans: line.result.plans, attempt_id: packet.receipt?.attempt_id ?? null }, receipt: packet };
      },
      publish(facts) {
        plans = facts.plans;
        plannerAttempt = facts.attempt_id;
        if (plans.length) mark('channel_intake', plans[0].plan_key ?? plans[0].source_id);
        else mark('seal_wave');
      },
    });
    if (plannerSources) header.sources = plannerSources;
    plans = planner.plans;
    plannerAttempt = planner.attempt_id;
    const observedLeads = [], seen = new Map();
    const plansBySource = Map.groupBy(plans, plan => plan.source_id);
    let exhaustive = !plans.length || plansBySource.size === header.sources.length;
    if (!plans.length) Object.assign(outcomes, { wave_filtered_empty: true, filtered_sources_sha256: sourceDigest });
    cursor.stepId = 'channel_intake';
    // A native storefront reads the verified, paginated catalog once. Keep the planner's
    // full proposal, separate search receipts and already dispatched legacy inputs intact.
    const intake = providers.nativeCatalogs && !handoff?.channel_results?.length ? plans.filter(plan =>
      !isStorefrontChannel(plan.channel_id) || plansBySource.get(plan.source_id)[0] === plan ||
      artifacts.read('channel_intake', plan.plan_key ?? plan.source_id)) : plans;
    for (const [index, plan] of intake.entries()) {
      activeDirection = resolveChannelMeta(plan.channel_id).direction;
      const markDirection = channel => {
        if (directions[activeDirection] !== 'has_leads') directions[activeDirection] = 'checked_zero';
        for (const lead of channel.leads) {
          const direction = resolveChannelMeta(lead.source_channel).direction;
          if (direction) directions[direction] = 'has_leads';
        }
      };
      const { facts: channel, receipt } = await artifacts.observe({
        step: cursor.stepId, subject: plan.plan_key ?? plan.source_id, provider: plan.provider,
        supplied: handoff?.channel_results?.find(result => result.source_id === plan.source_id &&
          (!plan.plan_key || result.plan_key === plan.plan_key || (result.query && normalizeQueryKey(result.query) === normalizeQueryKey(plan.query)) ||
           (!result.plan_key && !result.query && plansBySource.get(plan.source_id).length === 1))),
        execute: providers.collect && (context => providers.collect(plan, { ...context,
          source: header.sources.find(source => source.source_id === plan.source_id),
          sourceAttempt: header.bindings.find(row => row.attempt_id === plan.receipt_ref || row.raw_artifact_path === plan.receipt_ref)?.attempt_id })),
        verify: result => verifiedChannel(store, plan, result, header, reader, day),
        publish(facts) {
          markDirection(facts);
          const next = intake[index + 1];
          if (next) mark(cursor.stepId, next.plan_key ?? next.source_id);
          else mark(facts.leads.length || observedLeads.length ? 'Stage1Decisions' : 'seal_wave');
        },
      });
      receipts.get(activeDirection).add(receipt?.attempt_id);
      markDirection(channel);
      exhaustive &&= channel.pagination_complete;
      for (const lead of channel.leads) {
        const hit = { source_id: plan.source_id, source_channel: lead.source_channel, source_attempt_id: lead.source_attempt_id,
          receipt_ref: plan.receipt_ref, query: channel.catalog ? null : plan.query };
        const first = seen.get(lead.lead_id);
        if (!first) {
          seen.set(lead.lead_id, { lead, hit });
          observedLeads.push(lead);
          continue;
        }
        const prior = first.lead;
        const sameSource = first.hit.source_id === hit.source_id && prior.source_attempt_id === lead.source_attempt_id;
        if (!/^[A-Z0-9]{10}$/.test(lead.lead_id) && !(sameSource && prior.title === lead.title &&
            prior.metadata?.amazon_searches && lead.metadata?.amazon_searches)) {
          throw new Error('Channel lead must have a unique ID across observed source rows.');
        }
        prior.metadata ??= {};
        if (lead.metadata?.amazon_searches) (prior.metadata.amazon_searches ??= []).push(...lead.metadata.amazon_searches);
        if (!sameSource) (prior.metadata.source_refs ??= [first.hit]).push(hit);
      }
    }
    activeDirection = null;
    let leads = [], items = [];
    let vectors = new Map();
    const sourceRows = new Map();
    if (observedLeads.length) {
      cursor.stepId = 'Stage1Decisions';
      const candidates = observedLeads.map(lead => ({ ...lead, candidate_id: lead.lead_id }));
      const { facts: triage } = await artifacts.observe({
        step: cursor.stepId, supplied: handoff?.gate0_receipt,
        execute: providers.gate0 && (context => providers.gate0(candidates, context)),
        verify(packet) {
          const triage = readGate0Triage(packet, candidates, cursor.waveId, specBaseDir, store.db);
          return { facts: triage.items, receipt: packet };
        },
        publish: decisions => mark(decisions.some(goesToReservoirCurator) ? 'ReservoirCurator' : 'seal_wave'),
      });
      leads = triage.map((decision, index) => {
        const reason = (decision.review_reasons ?? []).join('，') || decision.deterministic_gate0_verdict || decision.gate0_status;
        const lead = { ...observedLeads[index], gate0_status: decision.gate0_status, disposition_reason: reason,
          needs_terra_gate0_confirmation: decision.needs_terra_gate0_confirmation === true || decision.gate0_status === 'unknown',
          needs_review: decision.needs_review === true, review_reasons: decision.review_reasons ?? [] };
        if (!goesToReservoirCurator(lead)) outcomes.gate0_skipped.push({ lead_id: lead.lead_id, reason, label: lead.title });
        return lead;
      });
      if (leads.some(goesToReservoirCurator)) {
        cursor.stepId = 'ReservoirCurator';
        for (const lead of leads) {
          const hits = lead.metadata?.source_refs ?? [seen.get(lead.lead_id).hit];
          lead.semantic_origins = hits.map(hit => {
            const source = header.sources.find(row => row.source_id === hit.source_id);
            return { channel: hit.source_channel, value: source?.value ?? lead.title, query: hit.query,
              ...(source?.observation?.metadata?.text && { text: source.observation.metadata.text }) };
          });
        }
        for (const lead of leads) sourceRows.set(lead.lead_id, corroboratingSources(lead, header));
        const snapshot = artifacts.read('curator_input')?.input;
        // A resumed wave already owns its original catalog and neighbours. Keep
        // the vectors for the final writes and any unfinished chunk comparisons.
        const catalog = snapshot ?? radar ?? store.reservoir.discoveryContext();
        vectors = await semanticObservations(store, [...leads, ...[...sourceRows.values()].flat()], providers.embed, modelConcurrency, snapshot ? [] : leads);
        const curatorInput = { wave_id: cursor.waveId, leads, existing_reservoir_catalog: catalog.existing_reservoir_catalog };
        items = await curateWave(artifacts, curatorInput, handoff?.curator_receipt ?? handoff?.curator_receipts, providers, vectors, snapshot);
        mark('seal_wave');
      }
    }
    const exhausted = header.sources_exhausted && exhaustive;
    const allowed = items.filter(item => item.gate0_disposition === 'allowed');
    const newItems = store.runInTransaction(() => {
      journal.assertOwner();
      const byId = new Map(items.map(item => [item.lead_id, item]));
      const lookupLead = new Map();
      const evidenceLinks = new Map();
      for (const lead of leads) {
        const ruling = byId.get(lead.lead_id);
        const accepted = ruling?.gate0_disposition === 'allowed';
        const prior = store.db.prepare('SELECT source_attempt_id FROM raw_leads WHERE lead_id=?').get(lead.lead_id);
        const id = prior?.source_attempt_id && prior.source_attempt_id !== lead.source_attempt_id
          ? lead.lead_id + ':' + lead.source_attempt_id : lead.lead_id;
        lookupLead.set(lead.lead_id, id);
        store.upsertRawLead({ ...lead, lead_id: id, disposition: accepted ? 'product' : 'context',
          disposition_reason: ruling?.gate0_reason || lead.disposition_reason,
          metadata: { ...lead.metadata,
            ...Object.fromEntries(['asin','buyer_task','saleable_set_composition','components','physical_spec'].filter(key => lead[key] != null).map(key => [key, lead[key]])),
            needs_review: lead.needs_review, review_reasons: lead.review_reasons,
            needs_terra_gate0_confirmation: lead.needs_terra_gate0_confirmation, luna_gate0_status: lead.gate0_status,
            terra_gate0_disposition: ruling?.gate0_disposition, terra_gate0_reason: ruling?.gate0_reason } });
        const links = [];
        for (const source of sourceRows.get(lead.lead_id) ?? corroboratingSources(lead, header)) {
          const { lead_id, source_channel, link_role } = source;
          store.upsertRawLead({ ...source, disposition: accepted ? 'product' : 'context' });
          const observation = vectors.get(lead_id);
          if (observation) store.db.prepare('UPDATE raw_leads SET embedding=?,embedding_model=? WHERE lead_id=?').run(observation, EMBEDDING_MODEL, lead_id);
          links.push({ lead_id, link_role, source_channel });
        }
        evidenceLinks.set(lead.lead_id, links);
        const vector = vectors.get(lead.lead_id);
        if (vector) store.db.prepare('UPDATE raw_leads SET embedding=?,embedding_model=? WHERE lead_id=?').run(vector, EMBEDDING_MODEL, id);
        if (ruling && !accepted) outcomes.gate0_skipped.push({ lead_id: id, label: lead.title,
          disposition: ruling.gate0_disposition, reason: ruling.gate0_reason || lead.disposition_reason });
      }
      const intake = intakeCounts(store.db, header.sources, plans, receipts, leads, allowed);
      for (const item of allowed) {
        // A source can suggest a form. The investigation binds the saleable specification.
        const { form_id, target_spec_version, ...lead } = item;
        const reservoir = store.reservoir.upsertReservoirItem({ ...lead, lead_id: lookupLead.get(item.lead_id),
          proposed_form_id: form_id, proposed_spec_version: target_spec_version, evidence_links: evidenceLinks.get(item.lead_id) });
        const vector = vectors.get(item.lead_id);
        if (vector && !reservoir.embedding) store.db.prepare('UPDATE reservoir_items SET embedding=?,embedding_model=? WHERE reservoir_id=?')
          .run(vector, EMBEDDING_MODEL, reservoir.reservoir_id);
      }
      delete outcomes.next_action;
      journal.saveWave(cursor.waveId, exhausted ? 'exhausted' : 'complete', {
        plans, outcomes: { ...outcomes, intake_counts: intake.counts }, plannerAttempt,
      });
      return intake.newItems;
    });
    return { exhausted, queued: allowed.length, new_items: newItems };
  } catch (error) {
    store.runInTransaction(() => {
      if (!journal.isOwner()) return;
      if (error.sourceAccess) outcomes.source_access = error.sourceAccess;
      if (activeDirection) directions[activeDirection] = 'paused_error';
      journal.saveWave(cursor.waveId, 'paused_error', { plans, outcomes, plannerAttempt });
    });
    throw error;
  }
}
