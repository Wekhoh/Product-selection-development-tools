import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { assertNoRawPii, containsSecretToken } from './contracts.mjs';
import { bindDiscoverySourceReceipts } from './live-assembly.mjs';
import { containsCompanionQuery } from './discovery.mjs';
import { resolveChannelMeta } from './discovery-channels.mjs';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { hasEnvelopeFailureMarkers, resolveReceiptFile, terminalReceiptPage, unwrapMcpEnvelope } from './adapters/mcp-envelope.mjs';
import { CanonicalEvidenceReader } from './canonical-evidence-reader.mjs';
import { evaluateGoogleTrendsSeries, googleTrendsInterest } from './observations.mjs';
import { boundContactSheets, readSelectionWorkflowLine } from './selection-evidence.mjs';
import { readCardArtifact, serializeCardArtifact } from './selection-artifacts.mjs';
import { canonicalJson, normalizeQueryKey, sha256Hex } from './utils/objects.mjs';

export function readHandoff(value, baseDir, step) {
  const data = typeof value === 'string' ? JSON.parse(readFileSync(resolve(baseDir, value), 'utf8')) : value;
  if (data == null) throw new Error(step + ' 缺少回执，请补入本批输入后继续。');
  if (data.pause) {
    const pause = data.pause;
    throw Object.assign(new Error(pause.reason || step + ' 已暂停。'), {
      code: pause.status,
      surface_id: pause.surface_id,
    });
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
  if (channelId === 'reddit' && ledgerRow.provider === 'sellersprite') {
    if (!redditMethods.has(tool)) {
      throw new Error('Reddit source requires a recorded Reddit tool call.');
    }
    body = body.result ?? body.response ?? body;
    const request = params.parameters ?? params.arguments ?? params.params ?? params;
    return redditRows(body.data ?? body, request.postId ?? request.postid ?? request.post_id);
  }
  if (channelId === 'google_trends' && ['keyword_google_trend', 'google_trend'].includes(tool)) {
    return googleTrendRows(body.data ?? body, params);
  }
  if (result.rows_pointer) {
    if (!result.rows_pointer.startsWith('/')) throw new TypeError('rows_pointer must be a JSON Pointer.');
    return result.rows_pointer
      .slice(1)
      .split('/')
      .reduce((node, key) => node?.[key.replaceAll('~1', '/').replaceAll('~0', '~')], data);
  }
  return Array.isArray(body) ? body : body?.leads ?? body?.items ?? body?.rows ?? body?.records ?? body?.queries ?? body?.keywords ??
    body?.results ?? body?.posts ?? body?.listings ?? body?.projects;
}

function eligibleChannelRow(channelId, raw) {
  if (!raw || raw.resultStatus === 'no_data') return false;
  const row = raw.data ?? raw;
  const price = row.price ?? row.reference_price_usd ?? row.price_usd;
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

function readGate0Triage(packet, candidates, waveId, baseDir, db) {
  const input = readHandoff(packet.input_file ?? packet.input, baseDir, 'Luna Gate-0 输入');
  const receipt = readHandoff(packet.receipt_file ?? packet.receipt, baseDir, 'Luna Gate-0 回执');
  const listings = Array.isArray(input) ? input : (input.listings ?? input.candidates ?? input.items);
  if (
    (input.wave_id && input.wave_id !== waveId) ||
    canonicalJson(listings) !== canonicalJson(candidates) ||
    receipt.status !== 'ready' ||
    receipt.content_status !== 'usable' ||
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

  async observe({ step, subject = '', supplied, execute, verify, publish, priorAttemptId, provider }) {
    const { store, journal, cursor, specBaseDir } = this;
    journal.assertOwner();
    const row = store.db.prepare('SELECT artifact_json FROM selection_wave_artifacts ' +
      'WHERE batch_id=? AND wave_id=? AND step=? AND subject=?')
      .get(journal.batchId, cursor.waveId, step, subject);
    const saved = row ? readCardArtifact(store.db, row.artifact_json)
      : (priorAttemptId ? { status: 'dispatched', attempt_id: priorAttemptId } : null);
    if (saved?.status === 'verified') return saved.facts;

    const context = { batchId: journal.batchId, waveId: cursor.waveId, step, subject, asOfDate: this.day };
    this.mark(step, subject || null);
    let result = supplied;
    if (result == null && saved?.status === 'dispatched') {
      if (!this.providers.recoverWaveStep) {
        throw new Error('此波已有在途请求，请挂载已核对的回执后续办：' + step + ' ' + subject);
      }
      result = await this.runProvider(provider, () => this.providers.recoverWaveStep({
        ...context, attempt_id: saved.attempt_id ?? null, read_only: true }));
    } else if (result == null && execute) {
      const pending = { status: 'dispatched', attempt_id: null };
      const recordAttempt = attemptId => {
        if (typeof attemptId !== 'string' || !attemptId.trim()) throw new TypeError('A wave request requires its actual attempt ID.');
        if (pending.attempt_id === attemptId) return;
        pending.attempt_id = attemptId;
        store.runInTransaction(() => this.write(step, subject, pending));
      };
      const lookup = this.providerLookup && (async spec => {
        journal.beforeDispatch();
        const response = await this.providerLookup({ ...spec, onReserved: recordAttempt });
        if (response?.attempt_id) recordAttempt(response.attempt_id);
        return response;
      });
      result = await this.runProvider(provider, () => {
        store.runInTransaction(() => {
          journal.beforeDispatch();
          this.write(step, subject, pending);
        });
        return execute({ ...context, lookup, recordAttempt, beforeDispatch: () => journal.beforeDispatch() });
      });
    }
    journal.assertOwner();
    const original = readHandoff(result, specBaseDir, cursor.stepId);
    const { facts, receipt } = verify(original);
    store.runInTransaction(() => {
      journal.assertOwner();
      publish?.(facts);
      this.write(step, subject, { status: 'verified', facts, receipt, base_dir: resolve(specBaseDir) });
    });
    return facts;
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
    const channelId = channel.channel_id;
    const listedRows = observedRows(source, data, row, channelId);
    const native = (channelId === 'reddit' && row.provider === 'sellersprite') ||
      (channelId === 'google_trends' && ['google_trend', 'keyword_google_trend'].includes(row.canonical_tool.replaceAll('.', '_')));
    let matches, observation;
    if (native) {
      const observed = listedRows.find(item => [item.title, item.source_url, item.metadata.id, item.metadata.text].includes(source.value) &&
        (!source.gprop || item.metadata.gprop === source.gprop) && (!source.observed_id || item.metadata.id === source.observed_id));
      observation = observed;
      matches = Boolean(observation);
      if (channelId === 'reddit' && terminalReceiptPage(data) === false) exhausted = false;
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
    if (row.provider !== source.provider || !matches) throw new Error('Planner seed is absent from the recorded source: ' + source.source_id);
    sources.push(observation ? { ...source, observation } : source);
    if (!bindings.some(binding => binding.attempt_id === row.attempt_id)) {
      bindings.push({ attempt_id: row.attempt_id, raw_artifact_path: row.raw_artifact_path,
        payload_sha256: row.payload_sha256, base_dir: resolve(baseDir) });
    }
  }
  return { facts: { wave_id: wave.wave_id ?? waveId, sources,
    sources_exhausted: exhausted, bindings }, receipt: bindings.map(row => row.attempt_id) };
}

function verifiedChannel(store, plan, result, header, reader, day) {
  const bindings = header.bindings;
  bindDiscoverySourceReceipts(store, result.discovery_source_receipts ?? [], reader.baseDir, reader);
  const { row, data } = sourceArtifact(store, result.attempt_id, bindings, reader);
  const origin = bindings.find(binding => [binding.attempt_id, binding.raw_artifact_path].includes(plan.receipt_ref));
  const params = JSON.parse(row.normalized_params_json);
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
  const rows = observedRows(result, data, row, amazonValidation ? null : plan.channel_id);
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
    const lead = amazonValidation && !listing.lead_id && /^[A-Z0-9]{10}$/.test(raw.asin)
      ? { ...listing, lead_id: raw.asin } : listing;
    const title = lead.phrase_or_title ?? lead.title;
    if (!title || !containsLiteral(raw, title) || !lead.lead_id || localIds.has(lead.lead_id) ||
        (['post', 'comment'].includes(raw.metadata?.kind) && raw.lead_id !== lead.lead_id)) {
      throw new Error('Channel lead must have a unique ID and the title observed on its source row.');
    }
    localIds.add(lead.lead_id);
    const attempt = amazonValidation ? origin.attempt_id : row.attempt_id;
    return { ...lead, ...(raw.metadata && { metadata: raw.metadata }), title, phrase_or_title: title,
      source_channel: plan.channel_id, source_attempt_id: attempt, source_ref: 'request:' + attempt,
      ...((plan.plan_key || amazonValidation) && { metadata: { ...(raw.metadata ?? lead.metadata),
        amazon_searches: [{ query: plan.query, attempt_id: amazonValidation ? row.attempt_id : null }] } }),
      observed_at: row.observation_cutoff_date ?? day };
  });
  const paginationComplete = store.recordObservedPagination(row, terminalReceiptPage(data));
  return { facts: { leads, pagination_complete: paginationComplete },
    receipt: { attempt_id: row.attempt_id, payload_sha256: row.payload_sha256, rows_pointer: result.rows_pointer ?? null } };
}

function verifiedCurator(store, packet, input, baseDir) {
  const line = readSelectionWorkflowLine(packet, 'reservoir-curator', { baseDir, waveId: input.wave_id, receiptLedger: store });
  const allowed = new Map(input.leads.filter(lead => lead.gate0_status === 'allowed').map(lead => [lead.lead_id, lead]));
  if (!line || canonicalJson(line.input.leads) !== canonicalJson(input.leads) || line.result.items.length !== allowed.size) {
    throw new Error('Curator receipt omits observed leads or binds a different input.');
  }
  for (const item of line.result.items) {
    const lead = allowed.get(item.lead_id);
    if (!lead || item.source_channel !== lead.source_channel || item.form_id !== lead.form_id ||
        canonicalJson(item.physical_spec) !== canonicalJson(lead.physical_spec) ||
        (lead.promotion_track === 'track_c_steady_sample' && item.promotion_track !== lead.promotion_track)) {
      throw new Error('Curator receipt does not match the lead that passed Gate 0.');
    }
  }
  return { facts: line.result.items, receipt: packet };
}

export async function refillReservoir({ store, manifest, providers, journal, cursor, specBaseDir, day, providerLookup, runProvider }) {
  const reader = new CanonicalEvidenceReader(specBaseDir);
  const waves = journal.waves();
  const waveNumber = waves.filter(wave => ['complete', 'exhausted'].includes(wave.status)).length;
  const waitingWave = waves.find(wave => ['active', 'paused_error'].includes(wave.status));
  cursor.stepId = 'DiscoveryWavePlanner';
  cursor.waveId = waitingWave?.wave_id ?? journal.batchId + ':wave:' + (waveNumber + 1);
  const directions = Object.fromEntries([1, 2, 3, 4, 5].map(direction => [direction, 'not_scheduled']));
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
    const header = await artifacts.observe({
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
    const input = { wave_id: cursor.waveId, sources: header.sources };
    const planner = await artifacts.observe({
      step: 'DiscoveryWavePlanner', supplied: handoff?.planner_receipt,
      priorAttemptId: plannerAttempt,
      execute: providers.plan && (context => providers.plan(input, context)),
      verify(packet) {
        const line = readSelectionWorkflowLine(packet, 'discovery-wave-planner',
          { baseDir: specBaseDir, waveId: cursor.waveId, receiptLedger: store });
        const historicalSources = input.sources.map(({ observation, ...source }) => source);
        if (!line || ![input.sources, historicalSources].some(sources => canonicalJson(line.input.sources) === canonicalJson(sources))) {
          throw new Error('The planner receipt does not cover this wave and its verified sources.');
        }
        if (!line.result.plans.length) throw new Error('本波没有可查询的带出处计划，尚未证实渠道穷尽。');
        return { facts: { plans: line.result.plans, attempt_id: packet.receipt?.attempt_id ?? null }, receipt: packet };
      },
      publish(facts) {
        plans = facts.plans;
        plannerAttempt = facts.attempt_id;
        mark('channel_intake', plans[0].plan_key ?? plans[0].source_id);
      },
    });
    plans = planner.plans;
    plannerAttempt = planner.attempt_id;
    const observedLeads = [], seen = new Map();
    const plansBySource = Map.groupBy(plans, plan => plan.source_id);
    let exhaustive = plansBySource.size === header.sources.length;
    cursor.stepId = 'channel_intake';
    for (const [index, plan] of plans.entries()) {
      activeDirection = plan.direction;
      const markDirection = channel => {
        if (directions[plan.direction] !== 'has_leads') directions[plan.direction] = channel.leads.length ? 'has_leads' : 'checked_zero';
      };
      const channel = await artifacts.observe({
        step: cursor.stepId, subject: plan.plan_key ?? plan.source_id, provider: plan.provider,
        supplied: handoff?.channel_results?.find(result => result.source_id === plan.source_id &&
          (!plan.plan_key || result.plan_key === plan.plan_key || (result.query && normalizeQueryKey(result.query) === normalizeQueryKey(plan.query)) ||
           (!result.plan_key && !result.query && plansBySource.get(plan.source_id).length === 1))),
        execute: providers.collect && (context => providers.collect(plan, context)),
        verify: result => verifiedChannel(store, plan, result, header, reader, day),
        publish(facts) {
          markDirection(facts);
          const next = plans[index + 1];
          if (next) mark(cursor.stepId, next.plan_key ?? next.source_id);
          else mark(facts.leads.length || observedLeads.length ? 'Stage1Decisions' : 'seal_wave');
        },
      });
      markDirection(channel);
      exhaustive &&= channel.pagination_complete;
      for (const lead of channel.leads) {
        const hit = { source_id: plan.source_id, source_channel: lead.source_channel, source_attempt_id: lead.source_attempt_id,
          receipt_ref: plan.receipt_ref, query: plan.query };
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
    if (observedLeads.length) {
      cursor.stepId = 'Stage1Decisions';
      const candidates = observedLeads.map(lead => ({ ...lead, candidate_id: lead.lead_id }));
      const triage = await artifacts.observe({
        step: cursor.stepId, supplied: handoff?.gate0_receipt,
        execute: providers.gate0 && (context => providers.gate0(candidates, context)),
        verify(packet) {
          const triage = readGate0Triage(packet, candidates, cursor.waveId, specBaseDir, store.db);
          if (triage.items.some(item => item.gate0_status === 'unknown')) throw new Error('Gate 0 对本波线索缺少有效判断。');
          return { facts: triage.items, receipt: packet };
        },
        publish: decisions => mark(decisions.some(item => item.gate0_status === 'allowed') ? 'ReservoirCurator' : 'seal_wave'),
      });
      leads = triage.map((decision, index) => {
        const reason = (decision.review_reasons ?? []).join('，') || decision.deterministic_gate0_verdict || decision.gate0_status;
        const lead = { ...observedLeads[index], gate0_status: decision.gate0_status, disposition_reason: reason };
        if (lead.gate0_status !== 'allowed') outcomes.gate0_skipped.push({ lead_id: lead.lead_id, reason, label: lead.title });
        return lead;
      });
      if (leads.some(lead => lead.gate0_status === 'allowed')) {
        cursor.stepId = 'ReservoirCurator';
        const curatorInput = { wave_id: cursor.waveId, leads };
        items = await artifacts.observe({
          step: cursor.stepId, supplied: handoff?.curator_receipt,
          execute: providers.curate && (context => providers.curate(curatorInput, context)),
          verify: packet => verifiedCurator(store, packet, curatorInput, specBaseDir),
          publish: () => mark('seal_wave'),
        });
      }
    }
    const exhausted = header.sources_exhausted && exhaustive;
    store.runInTransaction(() => {
      journal.assertOwner();
      for (const lead of leads) store.upsertRawLead({ ...lead, disposition: lead.gate0_status === 'allowed' ? 'product' : 'context' });
      for (const item of items) {
        // A source can suggest a form. The investigation binds the saleable specification.
        const { form_id, target_spec_version, ...lead } = item;
        store.reservoir.upsertReservoirItem(lead);
      }
      delete outcomes.next_action;
      journal.saveWave(cursor.waveId, exhausted ? 'exhausted' : 'complete', { plans, outcomes, plannerAttempt });
    });
    return { exhausted, queued: items.length };
  } catch (error) {
    store.runInTransaction(() => {
      if (!journal.isOwner()) return;
      if (activeDirection) directions[activeDirection] = 'paused_error';
      journal.saveWave(cursor.waveId, 'paused_error', { plans, outcomes, plannerAttempt });
    });
    throw error;
  }
}
