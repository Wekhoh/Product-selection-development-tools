import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { readOfferRankReceipt } from './adapters/task-receipt.mjs';
import { factoryOfferChoices, listingIds, rankingForSpec } from './sourcing-factories.mjs';
import { verifiedCachedLookup } from './provider-lookups.mjs';
import { hasValidRasterMagicBytes } from './utils/raster.mjs';
import { receiptPagination, unwrapMcpEnvelope } from './adapters/mcp-envelope.mjs';
import { listingPhotoSources, renderListingSheets, resolveWorkflowImages } from './selection-artifacts.mjs';
import { runOptionalTerraWorkflowTask, runSelectionDecision } from './pipeline.mjs';
import { build1688SearchRankingDecisionsRequests, prepareWorkflowTaskRequest } from './openai/workflow-tasks.mjs';
import { findWorkflowAttempt } from './openai/idempotent-executor.mjs';
import { runPackedSpecMatches } from './openai/peer-spec-matches.mjs';
import { embedText } from './openai/embeddings.mjs';
import { isStorefrontChannel } from './discovery-channels.mjs';
import { assert1688Session, domestic1688RankingKind, prepare1688BrowserAction, prepare1688SettlementQuantities } from './sourcing-browser.mjs';
import { detectRawPii, matches1688AppliedSkuQuantities } from './contracts.mjs';
import { monthlySales, nextComparableCursor } from './comparable-demand.mjs';
import { resolveCategoryReturnWithFallback, trailing30DayWindow, verifiedChildFloorUnits } from './observations.mjs';
import { resolveFulfillment } from './price-band.mjs';
import { calibrationAsinForReference, demandPageReceipts, readSelectionWorkflowLine } from './selection-evidence.mjs';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { investigationTarget } from './candidate-specification.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';
import { mapConcurrent } from './utils/concurrency.mjs';

export function googleTrendRequests(keyword, asOfDate) {
  if (typeof keyword !== 'string' || !keyword.trim()) throw new TypeError('Google Trends 需要有来源的关键词。');
  const start = new Date(asOfDate + 'T00:00:00Z');
  start.setUTCFullYear(start.getUTCFullYear() - 5);
  const dateRange = { startDate: start.toISOString().slice(0, 10), endDate: asOfDate };
  return ['WEB', 'SHOPPING'].map(gprop => ({
    provider: 'sellersprite', tool_name: 'keyword_google_trend',
    params: { marketplace: 'US', keyword, gprop, dateRange },
  }));
}

function pending(subject) {
  throw Object.assign(new Error('待补实查原件：' + subject), { code: 'PENDING_EVIDENCE' });
}

function sourcingTask({ target_spec: spec, offer_id, ranking_kind } = {}) {
  return {
    ...(spec && { form_id: spec.form_id, spec_version: spec.spec_version, spec_sha256: spec.spec_sha256 }),
    ...(offer_id != null && { offer_id: String(offer_id) }),
    ...(ranking_kind && { ranking_kind }),
  };
}

async function current1688Tab(call, session, task) {
  const command = prepare1688BrowserAction(session, { tool: 'list_pages' });
  const listed = unwrapMcpEnvelope(await call(command.tool, command.params));
  assert1688Session(listed);
  const pages = listed?.pages ?? listed?.tabs ?? listed;
  if (!Array.isArray(pages)) pending('1688 标签页列表');
  const tabs = pages.filter(page => URL.parse(page.url)?.hostname.endsWith('.1688.com'));
  for (const tab of tabs) assert1688Session(tab);
  if (session.agentBrowserSession) {
    // A named Agent Browser session drives one active tab at a time. Retained
    // pages are not extra browser workers. The host knows which task owns each tab.
    const active = tabs.filter(tab => tab.active);
    const [tab] = active;
    const pageId = tab?.tabId ?? tab?.pageId ?? tab?.id;
    if (active.length !== 1 || !/^t[1-9]\d*$/.test(pageId)) pending('Agent Browser 已绑定的 1688 标签页');
    const bound = listed.task_tab;
    if (tabs.length > 1 || bound) {
      if (!bound?.targetId || bound.tabId !== pageId || bound.targetId !== tab.targetId ||
          Object.entries(task).some(([key, value]) => bound[key] !== value)) {
        pending('当前 1688 页面与商品任务的绑定');
      }
      const url = URL.parse(tab.url);
      if (url.hostname === 'detail.1688.com' && url.pathname !== '/offer/' + task.offer_id + '.html') {
        pending('当前 1688 详情页与目标货源');
      }
    }
    assert1688Session(tab, { requireLogin: true });
    session.login_verified = true;
    return { pageId, url: tab.url };
  }
  if (tabs.length > 1) pending('请通过 Agent Browser 绑定多页任务');
  return tabs[0];
}

// One browser lease covers the entire ranking read. Only the chart and its
// offer links go into the provider receipt, never the tab list.
async function readDomesticRanking(params, call, current, session) {
  const kind = params.ranking_kind;
  const execute = async action => {
    const command = prepare1688BrowserAction(session, action);
    const result = unwrapMcpEnvelope(await call(command.tool, command.params));
    if (!result) pending('1688 浏览器回读');
    assert1688Session(result);
    return result;
  };
  const home = 'https://www.1688.com/';
  const page = current ?? await execute({ tool: 'new_page', params: { url: home, background: true } });
  session.page_id = page.pageId ?? page.id;
  session.active_page_ids.push(session.page_id);
  session.url = page.url ?? home;
  const navigate = async url => {
    const opened = await execute({ tool: 'navigate_page', params: { url } });
    session.url = opened.url ?? url;
  };
  const probe = async () => {
    const result = await execute({ tool: 'evaluate_script', probe: 'domestic_ranking', ranking_kind: kind });
    const chart = result.result ?? result;
    assert1688Session(chart);
    return chart;
  };
  if (domestic1688RankingKind(session.url) !== kind) {
    let link = params.ranking_url ?? params.url;
    if (!link) {
      if (session.url !== home) await navigate(home);
      link = (await probe()).ranking_url;
    }
    if (domestic1688RankingKind(link) !== kind) pending('1688 国内榜单入口');
    await navigate(link);
  }
  const chart = await probe();
  if (domestic1688RankingKind(chart.url) !== kind) pending('1688 国内榜单当前地址');
  const offers = new Map();
  for (const item of chart.items ?? []) {
    const url = URL.parse(item.url);
    const id = url?.origin === 'https://detail.1688.com' && /^\/offer\/(\d+)\.html$/.exec(url.pathname)?.[1];
    if (!id || !item.title?.trim()) continue;
    offers.set(id, { lead_id: '1688:' + id, title: item.title.trim(), offer_id: id, url: url.origin + url.pathname,
      ranking_kind: kind, source_url: chart.url });
  }
  return { ranking_kind: kind, url: chart.url, items: [...offers.values()] };
}

export function with1688BrowserGuards(providers) {
  if (!providers.callTool) return providers;
  const { agentBrowserSession } = providers;
  const session = () => ({ browser: agentBrowserSession ? 'agent-browser' : 'chrome-devtools', agentBrowserSession, active_page_ids: [] });
  const native = Boolean(agentBrowserSession) || providers.supports?.('1688_browser', 'list_pages') === true;
  return {
    ...providers,
    ...(native && {
      supports: (provider, tool) => (provider === '1688_browser' && tool === 'read_ranking') || providers.supports?.(provider, tool),
      async check1688Login(params) {
        const task = sourcingTask(params);
        const call = (tool, input) => providers.callTool(tool, input, { provider: '1688_browser', sourcing_task: task });
        const page = await current1688Tab(call, session(), task);
        if (!page) pending('1688 原标签页登录状态');
      },
    }),
    async callTool(tool, params, context) {
      if (context.provider !== '1688_browser') return providers.callTool(tool, params, context);
      let dispatched = false;
      const task = sourcingTask(params);
      const call = (name, input) => providers.callTool(name, input, { ...context, sourcing_task: task });
      try {
        const binding = session();
        const page = native && await current1688Tab(call, binding, task);
        if (tool === 'read_ranking' && native) {
          dispatched = true;
          return await readDomesticRanking(params, call, page, binding);
        }
        const guard = { ...context, prepare1688BrowserAction, prepare1688SettlementQuantities };
        if (page) guard.page_id = page.pageId ?? page.id;
        if (params.sku_lines?.length) guard.settlement = prepare1688SettlementQuantities(params.sku_lines);
        dispatched = true;
        const raw = await providers.callTool(tool, params, guard);
        assert1688Session(unwrapMcpEnvelope(raw));
        return raw;
      } catch (error) {
        if (['LOGIN_EXPIRED_PAUSED', 'CAPTCHA_PAUSED'].includes(error.code)) error.surface_id = '1688';
        // Local browser preflight failures have no billable request to reconcile.
        if (!dispatched && (error.surface_id === '1688' || error.code === 'PENDING_EVIDENCE')) error.not_dispatched = true;
        throw error;
      }
    },
  };
}

function packet(input, receipt, options, images) {
  return { input, receipt, options, account_scope: receipt.account_scope, receipt_sha256: sha256Hex(canonicalJson(receipt)),
    ...(images?.length && { sheet_images: images }) };
}

// Existing evidence consumers use a file reference plus its original digest.
function originalFile(result, directory, filename = null) {
  if (!filename && result.raw_artifact_path) return relative(result.artifact_base_dir, resolve(result.artifact_base_dir, result.raw_artifact_path));
  // The ledger accepts both a canonical JSON digest and an exact file digest.
  let data = canonicalJson(result.payload);
  const hash = result.payload_sha256;
  if (sha256Hex(data) !== hash) {
    if (!result.raw_artifact_path) throw new Error('连接器原件摘要不符。');
    data = readFileSync(resolve(result.artifact_base_dir, result.raw_artifact_path));
    if (sha256Hex(data) !== hash) throw new Error('连接器原件摘要不符。');
  }
  // Different observations of a catalog ASIN must never overwrite a prior card's receipt.
  const folder = filename ? resolve(directory, hash) : directory;
  return relative(result.artifact_base_dir, saveEvidenceFile(folder, filename ?? hash + '.json', data, hash));
}

export function saveEvidenceFile(folder, name, data, hash) {
  mkdirSync(folder, { recursive: true });
  const file = resolve(folder, name);
  try { writeFileSync(file, data, { flag: 'wx' }); }
  catch (error) {
    if (error.code !== 'EEXIST' || sha256Hex(readFileSync(file)) !== hash) throw error;
  }
  return file;
}

// Search results may omit the target. Reuse the original signed listing, never a sibling or a price anchor.
function intakeListing(store, original, asin, baseDir) {
  if (!original) return;
  // A non-Amazon seed and the Amazon page that validated it have separate receipts.
  const searches = JSON.parse(original.metadata_json ?? '{}').amazon_searches ?? [];
  const refs = new Set([...searches.map(item => item.attempt_id), original.source_attempt_id]);
  for (const ref of refs) {
    const attempt = ref && store.getAttempt(ref);
    if (attempt?.status !== 'completed' || attempt.provider !== 'sellersprite') continue;
    const payload = attempt.response_payload_json && JSON.parse(attempt.response_payload_json);
    const saved = verifiedCachedLookup({ ...attempt, payload, reused: true }, baseDir);
    if (!saved.payload) continue;
    const body = unwrapMcpEnvelope(saved.payload);
    const rows = body?.items ?? body?.data?.items;
    const listing = Array.isArray(rows) && rows.find(row => row.asin === asin);
    if (listing && listingPhotoSources(listing).length) return listing;
  }
}

function bindTargetImage(asin, uri, directory, baseDir) {
  const match = /^data:image\/(png|jpeg|webp);base64,(.+)$/i.exec(uri);
  if (!match) return;
  const bytes = Buffer.from(match[2], 'base64');
  const ext = match[1].toLowerCase();
  if (!hasValidRasterMagicBytes(bytes, ext)) return;
  const sha256 = sha256Hex(bytes);
  const file = relative(baseDir, saveEvidenceFile(directory, sha256 + '.' + ext, bytes, sha256));
  return { asin, file, sha256 };
}

// Check any declared identity before adding the current scope to a search or a decision.
function matchesOfferScope(scope, asin, row) {
  return (row?.target_child_asin == null || row.target_child_asin === asin) &&
    Object.keys(scope).every(key => row?.[key] == null || row[key] === scope[key]);
}

function checkOfferScope(scope, asin, ...parts) {
  if (parts.some(row => !matchesOfferScope(scope, asin, row))) {
    pending('同款当前规格的供货排名资料');
  }
}

// Host decisions can wait for a person or a local file. They use no cloud model slot.
export async function askHost(providers, journal, question) {
  if (!providers.screeningDecision) return;
  journal.beforeDispatch();
  const result = await providers.screeningDecision(question);
  journal.assertOwner();
  return screeningAnswer(question, result);
}

export function screeningAnswer(question, result) {
  if (question.kind === 'factory_offer') {
    return question.choices.find(row => String(row.offer_id) === String(result?.offer_id));
  }
  const reason = typeof result?.reason === 'string' && result.reason.trim();
  if (!reason) return;
  if (question.kind === 'third_supplier') {
    if (result.investigate === false) return { third_supplier_skip_reason: reason };
    if (result.investigate === true) return { third_supplier_reason: reason };
    return;
  }
  if (question.kind === 'representative_package') {
    if (question.choices.some(row => row.asin === result.asin)) {
      return { selection_evidence: { representative_package: { asin: result.asin, reason } } };
    }
  } else if (typeof result.representative === 'boolean') {
    // An explicit list must reach the scorer unchanged so it can detect a different gap.
    const missing_queries = result.missing_queries ?? question.missing_queries;
    if (!Array.isArray(missing_queries)) return;
    return { selection_evidence: { bid_coverage: { representative: result.representative, reason, missing_queries } } };
  }
}

// Older cards sometimes kept the detailed kit only in the signed SKU inspection.
function* inspectedTargets({ form, entry, quotesForSpec, baseDir, store }) {
  for (const quote of entry.quotes_1688 ?? []) {
    const assessed = quotesForSpec?.find(row => row.quote_id === quote.quote_id);
    if (!assessed?.vision_receipt_sha256 || !quote.vision_receipt) continue;
    const line = readSelectionWorkflowLine(quote.vision_receipt, '1688-vision', { form, baseDir, receiptLedger: store });
    if (line?.receipt_sha256 === assessed.vision_receipt_sha256 && String(line.input.offer_id) === String(quote.offer_id) &&
        line.input.sku_label === quote.sku_label && typeof line.input.target_spec === 'object') yield line.input;
  }
}

// The form identifies the kit. A search or a bound inspection can describe
// additional parts. Never infer what a supplier ships from these requirements.
function supplierTarget(context, ...inputs) {
  const { form, entry } = context;
  const { scope, target } = investigationTarget(form, entry);
  const asin = form.target_child_asin;
  const base = { ...target, ...(asin && { target_child_asin: asin }),
    ...(form.grade_or_material && { grade_or_material: form.grade_or_material }) };
  const result = { ...base };
  for (const input of inputs) {
    const detail = input?.target_spec ?? input?.form_spec;
    checkOfferScope(scope, asin, input, input?.target_scope, detail);
    if (!detail || typeof detail !== 'object') continue;
    for (const [key, value] of Object.entries(detail)) {
      if (value == null || key === 'target_images' || canonicalJson(value) === canonicalJson(base[key] ?? null)) continue;
      if (result[key] == null) result[key] = value;
      else if (canonicalJson(result[key]) !== canonicalJson(value)) {
        // Preserve different descriptions for comparison, without adding quantities together.
        if (key === 'saleable_set_composition' && result[key] === base[key]) {
          result.registered_saleable_set_composition = base[key];
          result[key] = value;
        } else {
          (result.other_target_details ??= []).push({ [key]: value });
        }
      }
    }
  }
  return result;
}

// Keep the actual target photos with the host and outside the supplier's own photos.
export function sourcingDecisionEvidence(context, kit) {
  const { form, entry, ranking, baseDir, store } = context;
  const { scope } = investigationTarget(form, entry);
  const source = ranking === null ? null : entry.offer_rank_input ?? entry.search_offer_rank_input;
  const asin = form.target_child_asin;
  const photo = entry.target_variant_main_image;
  checkOfferScope(scope, asin, ranking?.target_scope);
  const images = [...(photo?.sha256 && photo.asin === asin ? [photo] : []), ...(entry.target_images ?? [])];
  const { sheet_images, target_images } = resolveWorkflowImages({
    sheet_images: source?.sheet_images ?? [],
    target_images: images.filter(ref => (ref?.asin == null || ref.asin === asin) && matchesOfferScope(scope, asin, ref)),
  }, baseDir, { db: store.db });
  return {
    target_spec: { ...(kit ?? supplierTarget(context, ...inspectedTargets(context), source)), target_images: [...new Set(target_images)] },
    sheet_images,
  };
}

// Brand navigation links can contain phone-shaped browse IDs. Drop the
// flagged link only, keeping the product fields and unaffected paid inputs.
function comparisonListing(row) {
  if (!detectRawPii(row.brandUrl)) return row;
  const { brandUrl, ...product } = row;
  return product;
}

// Bind public US listing fields when assembling a new observation. Saved packets keep
// their original fields so visual decisions and price judgments replay byte for byte.
function visualListing(row) {
  return { ...comparisonListing(row),
    ...(row.price_usd === undefined && Number.isFinite(row.price) && { price_usd: row.price }),
    ...(row.category_path == null && row.nodeLabelPath && { category_path: row.nodeLabelPath }),
    ...(typeof row.sku === 'string' && row.sku.trim() && { variant_attributes: row.sku.trim() }),
  };
}

export function checkPaidOutcome(receipt) {
  if (receipt?.status === 'pending_recovery') {
    throw Object.assign(new Error('请求费用未明，暂停新增付费并核对原请求。'), {
      code: 'PENDING_RECOVERY', attempt_id: receipt.attempt_id,
    });
  }
}

export function createForegroundProviders({ store, journal, providers, openaiHooks, serviceTier, receiptStoreDir, specBaseDir, runModel = work => work(), apiConcurrency = 1 }) {
  const workflow = openaiHooks?.workflow ?? {};
  const options = { ...workflow.requestOptions, serviceTier: serviceTier ?? 'default' };
  const directory = resolve(receiptStoreDir ?? '.local/receipts', 'selection-providers');
  const account = providers.accountScope ?? 'selection';
  const ledger = workflow.policy?.ledger ?? workflow.client?.ledger;
  const accountScope = workflow.policy?.accountScope ?? workflow.policy?.account_scope ?? workflow.client?.defaultAccountScope;
  const dispatch = (task, input, context, images = []) => runModel(async () => {
    context.beforeDispatch?.();
    const policy = { ...workflow.policy, cacheOnly: context.replayOnly || workflow.policy?.cacheOnly === true || workflow.enabled !== true, selectionBatchId: journal.batchId,
      selectionReservoirId: context.reservoirId, selectionTask: task,
      ...(context.recoveryAttemptId && { recoveryAttemptId: context.recoveryAttemptId }) };
    if (!context.recoveryAttemptId && providers.workflowTask && !(workflow.client && policy.cacheOnly)) {
      const result = await providers.workflowTask({ task, input, options, policy, claim: context.claim, images });
      if (!result) pending(task);
      checkPaidOutcome(result.receipt ?? result);
      return result;
    }
    if (!workflow.client) pending(task + ' 的已付回执或已启用的 OpenAI 连接');
    const decision = task === 'luna-triage' || task === 'luna-1688-rank';
    const receipt = decision ? await runSelectionDecision(task, input, { client: workflow.client, policy, images,
      beforeDispatch: context.beforeDispatch, recordAttempt: context.recordAttempt }) :
      await runOptionalTerraWorkflowTask(task, input, { ...workflow, enabled: true, policy, requestOptions: options,
        ...(context.recoveryAttemptId && { responseExecutor: null }) });
    if (receipt.attempt_id) context.recordAttempt?.(receipt.attempt_id);
    checkPaidOutcome(receipt);
    if (!(receipt.status === 'ready' || receipt.valid || (task === 'luna-triage' && receipt.triage && receipt.content_status === 'refused'))) {
      if (receipt.error_code === 'MONTHLY_BUDGET_EXCEEDED') throw Object.assign(new Error(receipt.reason), { code: receipt.error_code });
      pending(task + ' · ' + (receipt.reason ?? receipt.status));
    }
    return { ...packet(input, receipt, options, images), account_scope: policy.accountScope ?? workflow.client.defaultAccountScope };
  }, { claim: context.claim, stepId: context.action ?? context.step ?? task, waveId: context.waveId ?? null });
  const lookup = async (context, provider, tool, params, guardContext) => {
    context.beforeDispatch?.();
    const result = await context.lookup({ account_scope: account, provider, tool_name: tool, params, provider_guard_context: guardContext,
      marketplace: 'US', observation_cutoff_date: context.asOfDate, artifact_base_dir: context.baseDir ?? specBaseDir });
    if (!result?.completed || result.payload == null) pending(provider + '/' + tool + ' · ' + (result?.reason ?? result?.status ?? '缺少回执'));
    const body = unwrapMcpEnvelope(result.payload);
    if (body == null) pending(provider + '/' + tool + ' · 原件未返回可用数据');
    if (provider === '1688_browser') assert1688Session(body);
    if (body.pause) throw Object.assign(new Error(body.pause.reason ?? body.pause.status), { code: body.pause.status, surface_id: body.pause.surface_id });
    return { ...result, artifact_base_dir: context.baseDir ?? specBaseDir, body };
  };
  // Select a supported schema before reserving a lookup. A failed call must never be retried under a second name.
  const nativeOnly = (tool, legacy) => providers.supports?.('sellersprite', tool) === true &&
    providers.supports('sellersprite', legacy) === false;
  const nativeKeywords = nativeOnly('keyword_asin_list', 'traffic_keyword');
  const asinDetail = (context, asin) => lookup(context, 'sellersprite', 'asin_detail',
    nativeKeywords ? { marketplace: 'US', asins: [asin] } : { asin, marketplace: 'US' });
  const reverseKeywords = (context, asin) => nativeKeywords
    ? lookup(context, 'sellersprite', 'keyword_asin_list', {
      marketplace: 'US', asins: [asin], variationScope: 'CURRENT',
      includeFields: ['keyword', 'searchVolume', 'trafficShare', 'trafficWordTypes', 'purchases', 'ppc', 'bestRank', 'bestAdRank'],
    })
    : lookup(context, 'sellersprite', 'traffic_keyword', { marketplace: 'US', asin });
  const priceHistory = (context, asin) => nativeOnly('keepa_trend', 'keepa_info')
    ? lookup(context, 'sellersprite', 'keepa_trend', {
      marketplace: 'US', asin, metrics: ['price', 'buybox', 'priceFBA', 'dealPrice', 'bsr', 'reviews', 'rating', 'sellers', 'couponHistory'],
    })
    : lookup(context, 'sellersprite', 'keepa_info', { marketplace: 'US', asin, dailyLatest: true });
  const marketParams = (keyword, cursor = 0) => ({
    marketplace: 'US', keyword, orderField: 'total_units', desc: true, page: { cursor, size: 100 },
  });
  const lookupMarket = (context, keyword, cursor) => lookup(context, 'sellersprite', 'asin_list', marketParams(keyword, cursor));
  const readFiles = (rows, read) => mapConcurrent(rows, apiConcurrency, async row => originalFile(await read(row), directory));

  async function observe(context) {
    const { claim, entry, action } = context;
    const links = JSON.parse(claim.merge_provenance_json);
    const origin = links[0];
    let hints = JSON.parse(claim.curator_hints_json ?? '{}');
    const baseDir = context.baseDir ?? specBaseDir;
    const hydrate = input => resolveWorkflowImages(input, baseDir, { db: store.db });
    const original = store.db.prepare('SELECT * FROM raw_leads WHERE lead_id=?').get(origin?.lead_id ?? '');
    const metadata = JSON.parse(original?.metadata_json ?? '{}');
    // Older catalog waves copied planner suggestions onto every SKU. Keep real cross-channel searches.
    if (metadata.amazon_searches && isStorefrontChannel(original.source_channel)) {
      metadata.amazon_searches = metadata.amazon_searches.filter(hit => hit.attempt_id);
    }
    const makeSheets = (rows, mode) => renderListingSheets(rows, mode, {
      directory, online: typeof providers.callTool === 'function', imagePool: context.imagePool,
    });
    if (action === 'investigate') {
      const saved = claim.form_id && store.getCandidateForm(claim.form_id);
      if (saved) return { id: saved.form_id, as_of_date: context.asOfDate, form: { ...saved, saleable_set_composition: JSON.parse(saved.saleable_set_composition_json) },
        physical_spec: JSON.parse(claim.physical_spec_json), curator_hints: hints };
      if (links.length > 1) hints = store.reservoir.primaryCuratorHints(origin, original, hints);
      const physical = JSON.parse(claim.physical_spec_json);
      const asin = metadata.asin ?? (/^[A-Z0-9]{10}$/.test(original?.lead_id) ? original.lead_id : null);
      let product = metadata;
      if (!(product.saleable_set_composition ?? physical.saleable_set_composition ?? product.components ?? physical.components) && !hints.saleable_components?.length && asin) {
        product = (await asinDetail(context, asin)).body;
      }
      const components = product.saleable_set_composition ?? physical.saleable_set_composition ?? product.components ?? physical.components ??
        (hints.saleable_components?.length ? { components: hints.saleable_components } : null);
      const buyer = product.buyer_task ?? physical.buyer_task ?? metadata.buyer_task ?? hints.buyer_task;
      if (!buyer || !components) pending('买家用途与完整销售套装 · ' + claim.canonical_label);
      const form_id = origin.proposed_form_id ?? 'form-' + sha256Hex(canonicalJson([claim.synonym_cluster_key, physical])).slice(0, 24);
      return { id: form_id, as_of_date: context.asOfDate, physical_spec: physical, curator_hints: hints, form: { form_id, label: claim.canonical_label,
        buyer_task: buyer, saleable_set_composition: components, target_child_asin: asin, grade_or_material: physical.material } };
    }
    const form = store.getCandidateForm(claim.form_id) ?? entry.form;
    const { scope, target } = investigationTarget(form, entry);
    const proof = entry.selection_evidence ?? {};
    const receiptOf = item => item?.receipt ?? (item?.receipt_file && context.evidenceReader.readJson(item.receipt_file));
    if (action === 'main_entry') {
      let input = entry.main_purchase_entry_input;
      let files = [];
      const asin = form.target_child_asin ?? metadata.asin;
      if (!input) {
        const term = hints.search_term_hints?.[0] ?? metadata.amazon_searches?.[0]?.query;
        if (!asin && !term) pending('反查 ASIN 或已观察的购买词');
        const source = asin ? await reverseKeywords(context, asin) :
          await lookup(context, 'sif', 'market_screen_keyword_opportunities', { country: 'US', keyword_root: term });
        const body = source.body.data ?? source.body;
        const rows = body.items ?? body.assessments ?? body.keywords ?? [];
        const ref = originalFile(source, directory);
        files = [ref];
        input = { source_channel: origin.source_channel, buyer_task: form.buyer_task, physical_spec: target,
          reverse_receipts: [{ provider: asin ? 'sellersprite' : 'sif', receipt_ref: source.payload_sha256, terms: rows.filter(r => r.keyword ?? r.query)
            .map(row => ({ ...row, query: row.keyword ?? row.query, monthly_searches: row.searchVolume ?? row.monthly_searches ?? row.searches })) }] };
      }
      // Both collected and supplied reverse receipts can use the original discovery context.
      // Never add these suggestions to the observed traffic terms.
      const title = asin && (metadata.asin === asin || original?.lead_id === asin) ? original?.phrase_or_title : null;
      const discovered = (metadata.amazon_searches ?? []).filter(hit => hit.attempt_id).map(hit => hit.query);
      const suggestions = [...new Set([...(hints.search_term_hints ?? []), ...discovered])];
      if (!input.market_search_context && (title || suggestions.length)) {
        input = { ...input, market_search_context: { ...(title && { target_title: title }), ...(suggestions.length && { suggestions }) } };
      }
      return { raw_receipt_files: files, selection_evidence: { main_purchase_entry: await dispatch('main-purchase-entry', { ...input, ...scope }, context) } };
    }
    if (action === 'pagination') {
      const saved = receiptOf(proof.main_purchase_entry)?.result;
      const main = saved?.output ?? saved;
      const terms = [proof.market_search_terms, main?.market_search_terms, hints.search_term_hints,
        main?.main_entries?.slice(0, 1).map(row => row.query ?? row)].find(list => list?.length);
      if (!terms) pending('能够覆盖同一购买需求的竞品搜索词');
      const files = [];
      let sawTarget = false;
      for (const term of terms) {
        const receipts = new Set();
        let cursor = 0;
        while (true) {
          const found = await lookupMarket(context, term, cursor);
          if (receipts.has(found.payload_sha256)) pending('查询重复返回同一页 · ' + term);
          receipts.add(found.payload_sha256);
          files.push(originalFile(found, directory));
          const body = found.body.data ?? found.body;
          sawTarget ||= body.items?.some(row => row.asin === form.target_child_asin);
          const tail = monthlySales(body.items?.at(-1));
          const end = receiptPagination(found.payload);
          const meta = body.page ?? body;
          if (meta.truncated && meta.hasMore === false) pending('搜索已达到分页深度上限 · ' + term);
          if (end === true || (!meta.truncated && tail != null && tail < BUSINESS_THRESHOLDS.comparable_demand_tail_stop_monthly_sales)) break;
          const next = nextComparableCursor(body, cursor);
          if ((end !== false && body.nextCursor == null) || !Number.isSafeInteger(next) || next <= cursor) {
            pending('缺少能够核实搜索下一页的游标 · ' + term);
          }
          cursor = next;
        }
      }
      // The discovery query may have found the exact SKU that the follow-up
      // searches missed. Reuse a complete, same-day result for visual comparison.
      // This adds no search, bid term or automatic price anchor.
      if (!sawTarget && form.target_child_asin) {
        for (const { query } of metadata.amazon_searches ?? []) {
          const prior = store.completedProviderLookup({ account_scope: account, provider: 'sellersprite', tool_name: 'asin_list',
            marketplace: 'US', params: marketParams(query), observation_cutoff_date: context.asOfDate, artifact_base_dir: baseDir });
          if (!prior?.payload || receiptPagination(prior.payload) !== true) continue;
          const body = unwrapMcpEnvelope(prior.payload);
          const page = body.data ?? body;
          if (page.page?.truncated || !page.items?.some(row => row.asin === form.target_child_asin)) continue;
          files.push(originalFile({ ...prior, artifact_base_dir: baseDir }, directory));
          break;
        }
      }
      return { raw_receipt_files: files, demand_pages: { sort: 'monthly_sales_desc', page_files: files } };
    }
    const reader = context.evidenceReader;
    function readListings(pages, refsByAsin) {
      const listings = new Map();
      for (const { body, canonicalSha } of pages) {
        for (const row of body?.items ?? body?.data?.items ?? []) {
          listings.set(row.asin, row);
          if (!refsByAsin) continue;
          if (!refsByAsin.has(row.asin)) refsByAsin.set(row.asin, new Set());
          refsByAsin.get(row.asin).add(canonicalSha);
        }
      }
      return [...listings.values()];
    }
    if (action === 'visual_peers') {
      const pages = demandPageReceipts(entry.demand_pages, reader);
      const refsByAsin = new Map();
      const listings = readListings(pages, refsByAsin);
      const supplied = entry.stage1_inputs ?? [];
      const stage1 = [...(proof.stage1_sheets ?? [])];
      const asin = form.target_child_asin;
      // A peer pack may not contain the target. Keep its exact public child label alongside the shared photo.
      // On resume the original sheet fixes the comparison context, including legacy sheets without a label.
      if (stage1.length) {
        const saved = stage1[0].input?.target_spec?.target_listing;
        if (asin && saved?.asin === asin) target.target_listing = saved;
      } else if (asin && !supplied.length && !entry.spec_match_inputs) {
        const source = listings.find(item => item.asin === asin) ?? intakeListing(store, original, asin, baseDir);
        if (source) {
          const { title, variant_attributes } = visualListing(source);
          target.target_listing = { asin, ...(title && { title }), ...(variant_attributes && { variant_attributes }) };
        }
      }
      const seen = new Set(stage1.flatMap(p => receiptOf(p)?.triage?.items?.map(item => item.candidate_id) ?? []));
      const fresh = listings.filter(row => !seen.has(row.asin));
      let originals = new Map();
      if (!stage1.length || (fresh.length && !supplied.length && !entry.spec_match_inputs)) {
        let sheets = stage1.length ? [] : hydrate({ sheet_images: entry.sheet_images ?? [] }).sheet_images;
        if (!sheets.length && !supplied.length && fresh.length) {
          const rendered = await makeSheets(fresh, 'amazon');
          sheets = rendered.sheets;
          originals = rendered.originals;
        }
        const inputs = supplied.length ? supplied : [{ listings: fresh.map(visualListing), sheet_images: sheets }];
        for (const group of inputs) {
          const images = hydrate({ sheet_images: group.sheet_images ?? [] }).sheet_images;
          if (!images.length || !group.listings?.length) pending('对应同行的原图拼图');
          stage1.push(await dispatch('luna-triage', { ...scope, target_spec: target, listings: group.listings }, context, images));
        }
        // Resume from the signed contact sheets even if detailed matching fails.
        journal.progress?.(claim, action, { sourceDir: baseDir,
          entry: { ...entry, selection_evidence: { ...proof, stage1_sheets: stage1 } } });
      }
      const survivors = new Set(stage1.flatMap(p => {
        const items = receiptOf(p)?.triage?.items;
        if (!Array.isArray(items)) pending('同行初筛的逐款视觉回执');
        return items.filter(item => item.gate0_status === 'allowed' && ['exact_peer','unclear_needs_zoom'].includes(item.visual_cluster))
          .map(item => item.candidate_id);
      }));
      // An added search page must not turn an already paid match into a
      // different request just because the list of evidence references grew.
      const retained = entry.spec_match_inputs ? [] : proof.spec_matches ?? [];
      for (const packet of retained) {
        for (const match of receiptOf(packet)?.result?.matches ?? []) survivors.delete(match.asin);
      }
      const toCompare = entry.spec_match_inputs
        ? entry.spec_match_inputs.filter(input => survivors.has(input.peer_listing?.asin))
        : listings.filter(row => survivors.has(row.asin));
      if (!entry.spec_match_inputs && !originals.size) {
        const remote = toCompare.filter(row => listingPhotoSources(row).some(url => /^https?:\/\//i.test(url)));
        if (remote.length) originals = (await makeSheets(remote, 'amazon')).originals;
      }
      let photo = entry.target_variant_main_image, targetImages = entry.target_images;
      if (!entry.spec_match_inputs && !targetImages?.length && asin) {
        if (!photo) {
          const row = listings.find(item => item.asin === asin && listingPhotoSources(item).length) ??
            intakeListing(store, original, asin, baseDir);
          const main = row && listingPhotoSources(row)[0];
          const uri = originals.get(asin)?.[0] ?? (main?.startsWith('data:image/') ? main :
            main && providers.callTool && (await makeSheets([row], 'amazon')).originals.get(asin)?.[0]);
          photo = bindTargetImage(asin, uri, directory, baseDir);
        }
        if (photo?.asin === asin && photo.file && photo.sha256) targetImages = [{ file: photo.file, sha256: photo.sha256 }];
      }
      // The previous automatic request cited every file. Only ledger recovery uses that exact list.
      const legacyPageRefs = entry.spec_match_inputs ? undefined :
        pages.slice(0, entry.demand_pages?.page_files?.length ?? 0).map(page => page.canonicalSha);
      const fromListing = row => {
        const images = originals.get(row.asin) ?? listingPhotoSources(row).filter(image => image.startsWith('data:image/'));
        return { peer_listing: comparisonListing(row), target_spec: target, buyer_task: form.buyer_task, peer_images: images,
          target_images: targetImages ?? [], evidence_refs: [...refsByAsin.get(row.asin)] };
      };
      // One resolver shares the target image across this card and verifies each reference.
      const peers = hydrate(toCompare.map(row => ({ ...scope, ...(entry.spec_match_inputs ? row : fromListing(row)) })));
      if (new Set(peers.map(p => p.peer_listing.asin)).size !== survivors.size || peers.some(p => !(p.peer_images?.length || p.images?.length))) pending('入围同行的主图');
      const packed = await runPackedSpecMatches(peers, async (task, input) => (await dispatch(task, input, context)).receipt,
        { client: workflow.client, policy: workflow.policy, requestOptions: options, legacyPageRefs });
      const matches = packed.packets.map(p => ({ ...p, options,
        account_scope: workflow.policy?.accountScope ?? workflow.client?.defaultAccountScope }));
      // The assembly step binds physical facts only after validating the peer's role.
      return { selection_evidence: { stage1_sheets: stage1, spec_matches: [...retained, ...matches] },
        ...(photo && !entry.target_variant_main_image && { target_variant_main_image: photo }),
        ...(targetImages?.length && !entry.target_images?.length && { target_images: targetImages }) };
    }
    if (action === 'price_band') {
      const history = context.candidate?.keepa_peer_facts_by_asin ?? {};
      const recheck = context.candidate?.selection_checks?.market_recheck;
      const supplied = entry.market_observation_input;
      const peers = (!recheck && supplied?.peers) || context.marketPeers || readListings(demandPageReceipts(entry.demand_pages, reader));
      if (!peers.length) pending('带 ASIN 的市场观察同行');
      if (!supplied) {
        // Merchant-fulfilled listings inform demand but never anchor the selling price.
        const pricePeers = peers.filter(peer => resolveFulfillment(peer) !== 'FBM');
        if (!pricePeers.length) throw Object.assign(new Error('同款均为自发货，缺少主流售价依据。'),
          { code: 'PENDING_EVIDENCE', wait_reason: 'wait_price_band' });
        // A valid Keepa response may have ratings but no dated prices. Replaying
        // that observation and the same market judgment cannot complete the band.
        if (!recheck && context.candidate?.market_observation && context.candidate.selection_checks?.price_band === false &&
            pricePeers.every(({ asin }) => history[asin]?.receipt_sha256 && history[asin].status === 'parsed')) {
          throw Object.assign(new Error('已检查同款价格历史，仍缺少可核实的主流售价，暂缓核算毛利。'),
            { code: 'PENDING_EVIDENCE', wait_reason: 'wait_price_band' });
        }
        const missing = [...new Set(pricePeers.map(peer => peer.asin))]
          .filter(asin => !(history[asin]?.window_90d?.sampled_days > 0));
        const refs = await readFiles(missing, asin => priceHistory(context, asin));
        const files = refs.filter(ref => !entry.raw_receipt_files?.includes(ref));
        if (files.length) return { raw_receipt_files: files };
      }
      const window = trailing30DayWindow(context.asOfDate);
      const input = supplied && !recheck ? supplied : { buyer_task: form.buyer_task, target_spec: target, ...supplied,
        peers: peers.map(peer => ({ ...visualListing(peer), keepa_facts: history[peer.asin], observed_price_usd: peer.price_usd ?? peer.price,
          ...(peer.availableDate && !peer.available_date && { available_date: peer.availableDate }),
          ...(peer.monthlySalesScope === 'representative_variant' && { representative_variant_estimate: true,
            child_units_floor: verifiedChildFloorUnits(peer, window), variant_parent_asin: peer.parent ?? null }),
        })) };
      return { selection_evidence: { market_observation: await dispatch('market-observation', { ...input, ...scope, observed_at: context.asOfDate }, context) } };
    }
    if (action === 'category_return') {
      const path = context.leafPath;
      const demandReport = (nodes, guardContext) => lookup(context, 'sellersprite', 'category_demand_report', {
        marketplace: 'US', categoryId: nodes.join(':'), days: 365,
      }, guardContext);
      const leaf = await demandReport(path);
      const files = [originalFile(leaf, directory)];
      if (path.length > 1 && (leaf.body.dataStatus === 'NO_DATA' || resolveCategoryReturnWithFallback(leaf.body.ratioComparison).value == null)) {
        const parent = await demandReport(path.slice(0, -1), { allow_root_category: path.length === 2 });
        files.push(originalFile(parent, directory));
      }
      return { raw_receipt_files: files };
    }
    if (action === 'supplement_bids') {
      const terms = context.candidate.bids.entries.filter(row => row.needs_sif).map(row => row.query);
      const files = [];
      // SIF accepts at most 20 terms per lookup. These are not competitor-search pages.
      for (let i = 0; i < terms.length; i += 20) {
        const found = await lookup(context, 'sif', 'market_assess_keyword_promotion', { country: 'US', keywords: terms.slice(i, i + 20) });
        files.push(originalFile(found, directory));
      }
      return { raw_receipt_files: files };
    }
    if (action === 'newcomer_traffic') {
      const cohort = context.candidate.newcomer_cohort;
      const missing = context.newcomerExamples.map(({ asin }) => ({ asin, member: cohort.members.find(row => row.asin === asin) }))
        .filter(({ member }) => !member?.natural);
      return { raw_receipt_files: await readFiles(missing, ({ asin, member }) =>
        lookup(context, 'sif', 'ops_get_listing_traffic_overview', {
          country: 'US', asin, timePieceType: 'latelyDay', timePieceValue: '30',
          isListingSearch: (member?.units_30d?.observed_grain ?? cohort.grain) === 'family',
        })) };
    }
    if (action === 'total_rating_count') {
      const missing = context.candidate.newcomer_cohort.members.filter(row => row.status === 'qualified' && row.ratings?.value == null);
      return { raw_receipt_files: await readFiles(missing, row => asinDetail(context, row.asin)) };
    }
    if (action === 'sp_api_finalist') {
      const ref = context.candidate?.screening?.reference_price_usd;
      const priceOnly = ref?.price_reference_only || ref?.flexible_comparable_pricing;
      const physical = context.physicalCalibrationAsin ?? form.target_child_asin;
      const asin = priceOnly ? physical : calibrationAsinForReference(ref, physical) ?? physical;
      if (!/^[A-Z0-9]{10}$/.test(asin) || !Number.isFinite(ref?.value) || ref.value <= 0) return null;
      const marketplace = 'ATVPDKIKX0DER';
      // The read-only MCP takes path and query fields directly. Only the fee estimate uses a nested body.
      const catalog = id => ['catalogItemRaw', 'catalogItems_getCatalogItem', { asin: id,
        marketplaceIds: [marketplace], includedData: ['attributes', 'dimensions', 'summaries', 'salesRanks'] }];
      const operations = [
        catalog(asin),
        ['feesEstimateRaw', 'productFees_getMyFeesEstimateForASIN', { Asin: asin, body: { FeesEstimateRequest: {
          MarketplaceId: marketplace, IsAmazonFulfilled: true, Identifier: asin,
          PriceToEstimateFees: { ListingPrice: { CurrencyCode: 'USD', Amount: ref.value } },
        } } }],
        ['restrictionsRaw', 'listingsRestrictions_getListingsRestrictions', { asin, conditionType: 'new_new',
          marketplaceIds: [marketplace], ...(providers.sellerId && { sellerId: providers.sellerId }) }],
      ];
      // Reuse the same physical matches as selectionPackages. Older standalone calls only carry pricing peers.
      const packagePeers = context.packagePeerAsins ?? (context.candidate.price_band_analysis?.mainstream_pool ?? [])
        .filter(peer => peer.fulfillment === 'FBA' && !peer.flexible_comparable_pricing && !peer.price_reference_only)
        .map(peer => peer.asin);
      for (const id of new Set(packagePeers)) {
        if (id !== asin && /^[A-Z0-9]{10}$/.test(id)) operations.push(catalog(id));
      }
      const calibration = { asin, price_usd: ref.value };
      const files = [];
      for (const [field, endpoint, parameters] of operations) {
        let observation;
        try {
          observation = await lookup(context, 'sp_api', 'sp_api_read_only', { endpoint, parameters });
        } catch (error) {
          if (error.wait_reason || ['MONTHLY_BUDGET_EXCEEDED', 'SELECTION_DISPATCH_FROZEN', 'BATCH_TAKEN_OVER',
            'SP_API_UNAVAILABLE_PAUSED', 'CAPTCHA_PAUSED', 'LOGIN_EXPIRED_PAUSED'].includes(error.code)) throw error;
          const connected = (providers.providerLookup || providers.callTool) && (providers.supports?.('sp_api', 'sp_api_read_only') ?? true);
          if (!connected) throw Object.assign(error, { wait_reason: 'wait_sp_api' });
          throw Object.assign(new Error('终审缺同款只读 SP-API 原件 · ' + endpoint + ' · ' + error.message),
            { code: 'SP_API_UNAVAILABLE_PAUSED', surface_id: 'sp_api' });
        }
        const catalogAsin = field === 'catalogItemRaw' ? parameters.asin : null;
        files.push(originalFile(observation, directory, catalogAsin && 'spapi-cat-' + catalogAsin + '.json'));
        if (!catalogAsin || catalogAsin === asin) calibration[field] = observation.payload;
      }
      return { raw_receipt_files: files, sp_api_calibration_inputs: calibration };
    }
    const ranked = readOfferRankReceipt(entry, baseDir);
    const source = ranked && !rankingForSpec(ranked, scope) ? null : entry.offer_rank_input ?? entry.search_offer_rank_input;
    const sourcing = { form, entry, baseDir, store, quotesForSpec: context.quotesForSpec };
    const previous = [...inspectedTargets(sourcing)];
    const targetFor = extra => supplierTarget(sourcing, ...previous, source, extra);
    const kit = targetFor();

    // Recover the original target as recorded. Never send a fresh part of an old request.
    function supplierTask(task, input, supplied, images = []) {
      const attempted = data => {
        if (task === '1688-vision') {
          const prepared = prepareWorkflowTaskRequest(task, data, options);
          return findWorkflowAttempt({ ...prepared, ledger, accountScope }).prior;
        }
        const requests = build1688SearchRankingDecisionsRequests({
          offers: data.offers, targetSpec: data.target_spec, offersPerSheet: data.offers_per_sheet,
          ...(images.length > 1 ? { contactSheetDataUrls: images } : { contactSheetDataUrl: images[0] }),
        });
        return requests.some(request => findWorkflowAttempt({ task, request, input: data, ledger, accountScope }).prior);
      };
      if (ledger && workflow.client) {
        const prior = [supplied, target].filter(spec => spec && canonicalJson(spec) !== canonicalJson(input.target_spec));
        const saved = prior.length && !attempted(input) && prior.map(target_spec => ({ ...input, target_spec })).find(attempted);
        if (saved) return dispatch(task, saved, { ...context, replayOnly: true }, images);
      }
      return dispatch(task, input, context, images);
    }

    const inspectQuote = async quote => {
      assert1688Session(quote, { requireLogin: true });
      if (!quote?.offer_id || !quote.vision_input || !quote.ui_readback) pending('工厂规格图、SKU 与深圳结算回读');
      if (quote.sku_lines?.length) {
        const plan = prepare1688SettlementQuantities(quote.sku_lines);
        if (!matches1688AppliedSkuQuantities(quote.ui_readback.applied_sku_quantities, plan.sku_lines)) {
          pending('1688 已选 SKU 数量与整套起订量核对');
        }
      }
      const detail = quote.vision_input;
      if (detail.offer_id != null && String(detail.offer_id) !== String(quote.offer_id)) pending('与所选货源一致的验图资料');
      const target_spec = targetFor(detail);
      const input = hydrate({ ...detail, ...scope, offer_id: quote.offer_id, target_spec });
      if (!(input.images?.length || input.image_urls?.length)) pending('该工厂所选 SKU 的实拍原图');
      if (providers.check1688Login) {
        const checkLogin = () => providers.check1688Login({ offer_id: quote.offer_id, target_spec });
        if (context.runBrowser) await context.runBrowser(checkLogin);
        else await checkLogin();
      }
      const vision_receipt = await supplierTask('1688-vision', input, detail.target_spec);
      return { quotes_1688: [{ ...quote, vision_receipt }] };
    };
    if (action === 'inspect_factory_images') {
      return inspectQuote(entry.quotes_1688?.find(quote => quote.vision_input && !quote.vision_receipt));
    }
    if (action === 'factory_1688_views') {
      const { offer_id } = context.quote;
      return (await lookup(context, '1688_browser', 'inspect_factory_offer', { offer_id, action, target_spec: kit,
        ...(context.quote.sku_lines?.length && { sku_lines: context.quote.sku_lines }) })).body;
    }
    if (!ranked) {
      const search = source ?? (await lookup(context, '1688_browser', 'search_offers', { target_spec: kit,
        target_asin: form.target_child_asin, action })).body;
      assert1688Session(search);
      if (!search?.offers?.length) pending('1688 同款搜索结果');
      const target_spec = source ? kit : targetFor(search);
      const supplied = hydrate({ sheet_images: search.sheet_images ?? [] }).sheet_images;
      const hasPhotos = search.offers.some(row => row.images?.length || row.peer_images?.length || row.image_url || row.main_image || row.imageUrl);
      const images = supplied.length || !hasPhotos ? supplied : (await makeSheets(search.offers, '1688')).sheets;
      const rank = await supplierTask('luna-1688-rank', { ...search, ...scope, target_spec,
        ...(images.length && { offers_per_sheet: search.offers_per_sheet ?? 24 }) }, search.target_spec, images);
      return { offer_rank_receipt: rank.receipt, offer_rank_input: {
        ...source, ...scope, target_spec: rank.input?.target_spec ?? target_spec,
        sheet_images: source?.sheet_images?.length ? source.sheet_images : images,
      } };
    }
    const checked = entry.quotes_1688 ?? [];
    const ready = entry.factory_observations?.find(row => !checked.some(q => listingIds(q).includes(String(row.offer_id))));
    if (ready) return inspectQuote(ready);
    const choices = factoryOfferChoices(ranked, scope, checked, context.quotesForSpec);
    const shortlist = ranked.shortlist_to_open ?? ranked.shortlist;
    let offer = choices.find(row => row.action !== 'cluster_backup_hold' && (!shortlist || shortlist.includes(row)));
    if ((context.hostDecisions || providers.screeningDecision) && choices.length && (!offer || choices.length > 1)) {
      const checkedQuotes = checked.map(quote => {
        const assessed = context.quotesForSpec?.find(row => row.quote_id === quote.quote_id);
        if (!assessed) return quote;
        const { quote_status, actual_complete_sets, vision_inspection } = assessed;
        return { ...quote, quote_status, actual_complete_sets, vision_inspection };
      });
      const question = {
        kind: 'factory_offer', choices, checked_quotes: checkedQuotes,
        ...sourcingDecisionEvidence({ ...sourcing, ranking: ranked }, kit),
      };
      offer = await askHost(providers, journal, question);
    }
    if (!offer) pending(choices.length
      ? '当前还有 ' + choices.length + ' 个可核实货源，请结合原图选择同款并补入详情回读。'
      : '需补充同规格货源或有依据的穷尽记录。');
    const quote = (await lookup(context, '1688_browser', 'inspect_factory_offer', { offer_id: offer.offer_id, target_spec: kit,
      ...(offer.sku_lines?.length && { sku_lines: offer.sku_lines }) })).body;
    if (String(quote?.offer_id) !== String(offer.offer_id)) pending('1688 详情回读与所选货源不符');
    return inspectQuote(quote);
  }
  return {
    plan: (input, ctx) => dispatch('discovery-wave-planner', input, ctx),
    gate0: (candidates, ctx) => dispatch('luna-triage', { wave_id: ctx.waveId, candidates }, ctx),
    findCuratorAttempt(input, recoveryAttemptId) {
      if (!ledger) return null;
      const prepared = prepareWorkflowTaskRequest('reservoir-curator', input, options);
      return findWorkflowAttempt({ ...prepared, ledger, accountScope, recoveryAttemptId }).prior;
    },
    recoverCurator: (input, ctx) => dispatch('reservoir-curator', input, ctx),
    curate: (input, ctx) => dispatch('reservoir-curator', input, ctx),
    nativeCatalogs: !providers.collect,
    collect: async (plan, ctx) => {
      const source = ctx.source;
      // The wave already contains the verified trend or ranking. An extracted
      // Amazon query gets a separate station-verification receipt.
      const nativePage = isStorefrontChannel(plan.channel_id) || (!plan.plan_key &&
        (plan.channel_id === 'google_trends' || plan.channel_id === '1688_rising_potential_lists' ||
          (source?.kind !== 'query_table' && ['sellersprite', 'sif'].includes(plan.provider))));
      const attempt = nativePage ? ctx.sourceAttempt : (await lookupMarket(ctx, plan.query)).attempt_id;
      return { source_id: plan.source_id, plan_key: plan.plan_key, query: plan.query, attempt_id: attempt };
    },
    observe,
    embed: text => { journal.beforeDispatch(); return embedText(text, workflow); },
  };
}
