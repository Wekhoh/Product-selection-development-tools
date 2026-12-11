import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { receiptPagination, unwrapMcpEnvelope } from './adapters/mcp-envelope.mjs';
import { listingPhotoSources, renderListingSheets, resolveWorkflowImages } from './selection-artifacts.mjs';
import { runOptionalTerraWorkflowTask, runSelectionDecision } from './pipeline.mjs';
import { runPackedSpecMatches } from './openai/peer-spec-matches.mjs';
import { embedText } from './openai/embeddings.mjs';
import { isStorefrontChannel } from './discovery-channels.mjs';
import { monthlySales, nextComparableCursor } from './comparable-demand.mjs';
import { resolveCategoryReturnWithFallback } from './observations.mjs';
import { calibrationAsinForReference } from './selection-evidence.mjs';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { specificationSha256 } from './candidate-specification.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';

function pending(subject) {
  throw Object.assign(new Error('待补实查原件：' + subject), { code: 'PENDING_EVIDENCE' });
}

function packet(input, receipt, options, images) {
  return { input, receipt, options, account_scope: receipt.account_scope, receipt_sha256: sha256Hex(canonicalJson(receipt)),
    ...(images?.length && { sheet_images: images }) };
}

// Existing evidence consumers use a file reference plus its original digest.
function originalFile(result, directory) {
  if (result.raw_artifact_path) return relative(result.artifact_base_dir, resolve(result.artifact_base_dir, result.raw_artifact_path));
  const data = canonicalJson(result.payload);
  const hash = sha256Hex(data);
  if (hash !== result.payload_sha256) throw new Error('连接器原件摘要不符。');
  mkdirSync(directory, { recursive: true });
  const file = resolve(directory, hash + '.json');
  try { writeFileSync(file, data, { flag: 'wx' }); }
  catch (error) {
    if (error.code !== 'EEXIST' || sha256Hex(readFileSync(file)) !== hash) throw error;
  }
  return relative(result.artifact_base_dir, file);
}

export function createForegroundProviders({ store, journal, providers, openaiHooks, serviceTier, receiptStoreDir, specBaseDir, runModel = work => work() }) {
  const workflow = openaiHooks?.workflow ?? {};
  const options = { ...workflow.requestOptions, serviceTier: serviceTier ?? 'default' };
  const directory = resolve(receiptStoreDir ?? '.local/receipts', 'selection-providers');
  const account = providers.accountScope ?? 'selection';
  const dispatch = (task, input, context, images = []) => runModel(async () => {
    context.beforeDispatch?.();
    const policy = { ...workflow.policy, cacheOnly: workflow.policy?.cacheOnly === true || workflow.enabled !== true, selectionBatchId: journal.batchId,
      selectionReservoirId: context.reservoirId, selectionTask: task };
    if (providers.workflowTask && !(workflow.client && policy.cacheOnly)) {
      const result = await providers.workflowTask({ task, input, options, policy, claim: context.claim, images });
      if (!result) pending(task);
      return result;
    }
    if (!workflow.client) pending(task + ' 的已付回执或已启用的 OpenAI 连接');
    const decision = task === 'luna-triage' || task === 'luna-1688-rank';
    const receipt = decision ? await runSelectionDecision(task, input, { client: workflow.client, policy, images,
      beforeDispatch: context.beforeDispatch, recordAttempt: context.recordAttempt }) :
      await runOptionalTerraWorkflowTask(task, input, { ...workflow, enabled: true, policy, requestOptions: options });
    if (receipt.attempt_id) context.recordAttempt?.(receipt.attempt_id);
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
    if (body.pause) throw Object.assign(new Error(body.pause.reason ?? body.pause.status), { code: body.pause.status, surface_id: body.pause.surface_id });
    return { ...result, artifact_base_dir: context.baseDir ?? specBaseDir, body };
  };
  const lookupMarket = (context, keyword, cursor = 0) => lookup(context, 'sellersprite', 'asin_list', {
    marketplace: 'US', keyword, orderField: 'total_units', desc: true, page: { cursor, size: 100 },
  });

  async function observe(context) {
    const { claim, entry, action } = context;
    const links = JSON.parse(claim.merge_provenance_json);
    const origin = links[0];
    const hints = JSON.parse(claim.curator_hints_json ?? '{}');
    const baseDir = context.baseDir ?? specBaseDir;
    const hydrate = input => resolveWorkflowImages(input, baseDir, { db: store.db });
    const original = store.db.prepare('SELECT * FROM raw_leads WHERE lead_id=?').get(origin?.lead_id ?? '');
    const metadata = JSON.parse(original?.metadata_json ?? '{}');
    const makeSheets = (rows, mode) => renderListingSheets(rows, mode, { directory, online: typeof providers.callTool === 'function' });
    if (action === 'investigate') {
      const saved = claim.form_id && store.getCandidateForm(claim.form_id);
      if (saved) return { id: saved.form_id, as_of_date: context.asOfDate, form: { ...saved, saleable_set_composition: JSON.parse(saved.saleable_set_composition_json) },
        physical_spec: JSON.parse(claim.physical_spec_json), curator_hints: hints };
      const physical = JSON.parse(claim.physical_spec_json);
      const asin = metadata.asin ?? (/^[A-Z0-9]{10}$/.test(original?.lead_id) ? original.lead_id : null);
      let product = metadata;
      if (!(product.saleable_set_composition ?? physical.saleable_set_composition ?? product.components ?? physical.components) && !hints.saleable_components?.length && asin) {
        product = (await lookup(context, 'sellersprite', 'asin_detail', { asin, marketplace: 'US' })).body;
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
    const scope = { form_id: form.form_id, spec_version: form.spec_version ?? 1, spec_sha256: form.spec_sha256 ?? specificationSha256(form) };
    const target = { ...entry.physical_spec, ...scope, buyer_task: form.buyer_task,
      saleable_set_composition: entry.form?.saleable_set_composition ?? JSON.parse(form.saleable_set_composition_json ?? 'null') };
    const proof = entry.selection_evidence ?? {};
    const receiptOf = item => item?.receipt ?? (item?.receipt_file && context.evidenceReader.readJson(item.receipt_file));
    if (action === 'main_entry') {
      let input = entry.main_purchase_entry_input;
      let files = [];
      if (!input) {
        const asin = form.target_child_asin ?? metadata.asin;
        const term = hints.search_term_hints?.[0] ?? metadata.amazon_searches?.[0]?.query;
        if (!asin && !term) pending('反查 ASIN 或已观察的购买词');
        const source = asin ? await lookup(context, 'sellersprite', 'traffic_keyword', { marketplace: 'US', asin }) :
          await lookup(context, 'sif', 'market_screen_keyword_opportunities', { country: 'US', keyword_root: [term] });
        const body = source.body.data ?? source.body;
        const rows = body.items ?? body.assessments ?? body.keywords ?? [];
        const ref = originalFile(source, directory);
        files = [ref];
        input = { source_channel: origin.source_channel, buyer_task: form.buyer_task, physical_spec: target,
          reverse_receipts: [{ provider: asin ? 'sellersprite' : 'sif', receipt_ref: source.payload_sha256, terms: rows.filter(r => r.keyword ?? r.query)
            .map(row => ({ ...row, query: row.keyword ?? row.query, monthly_searches: row.searchVolume ?? row.monthly_searches ?? row.searches })) }] };
      }
      return { raw_receipt_files: files, selection_evidence: { main_purchase_entry: await dispatch('main-purchase-entry', { ...input, ...scope }, context) } };
    }
    if (action === 'pagination') {
      const saved = receiptOf(proof.main_purchase_entry)?.result;
      const main = saved?.output ?? saved;
      const terms = main?.main_entries?.map(row => row.query ?? row) ?? hints.search_term_hints;
      if (!terms?.length) pending('已核实的主购买词');
      const files = [];
      for (const term of terms) {
        const receipts = new Set();
        let cursor = 0;
        while (true) {
          const found = await lookupMarket(context, term, cursor);
          if (receipts.has(found.payload_sha256)) pending('查询重复返回同一页 · ' + term);
          receipts.add(found.payload_sha256);
          files.push(originalFile(found, directory));
          const body = found.body.data ?? found.body;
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
      return { raw_receipt_files: files, demand_pages: { sort: 'monthly_sales_desc', page_files: files } };
    }
    const reader = context.evidenceReader;
    const pages = [...(entry.demand_pages?.page_files ?? []).map(file => reader.read(file).payload), ...(entry.demand_pages?.pages ?? [])];
    const listingRows = pages.flatMap(page => {
      const body = unwrapMcpEnvelope(page);
      return body?.items ?? body?.data?.items ?? [];
    });
    const listings = [...new Map(listingRows.map(row => [row.asin, row])).values()];
    if (action === 'visual_peers') {
      const supplied = entry.stage1_inputs ?? [];
      const stage1 = [...(proof.stage1_sheets ?? [])];
      let originals = new Map();
      if (!stage1.length) {
        let sheets = hydrate({ sheet_images: entry.sheet_images ?? [] }).sheet_images;
        if (!sheets.length && !supplied.length && listings.length) {
          const rendered = makeSheets(listings, 'amazon');
          sheets = rendered.sheets;
          originals = rendered.originals;
        }
        const inputs = supplied.length ? supplied : [{ listings, sheet_images: sheets }];
        for (const group of inputs) {
          const images = hydrate({ sheet_images: group.sheet_images ?? [] }).sheet_images;
          if (!images.length || !group.listings?.length) pending('对应同行的原图拼图');
          stage1.push(await dispatch('luna-triage', { ...scope, target_spec: target, listings: group.listings }, context, images));
        }
      }
      const survivors = new Set(stage1.flatMap(p => {
        const items = receiptOf(p)?.triage?.items;
        if (!Array.isArray(items)) pending('同行初筛的逐款视觉回执');
        return items.filter(item => item.gate0_status === 'allowed' && ['exact_peer','unclear_needs_zoom'].includes(item.visual_cluster))
          .map(item => item.candidate_id);
      }));
      if (!entry.spec_match_inputs && !originals.size) {
        const remote = listings.filter(row => survivors.has(row.asin) && listingPhotoSources(row).some(url => /^https?:\/\//i.test(url)));
        if (remote.length) originals = makeSheets(remote, 'amazon').originals;
      }
      const refs = (entry.demand_pages?.page_files ?? []).map(file => reader.read(file).canonicalSha);
      const fromListing = row => {
        const images = originals.get(row.asin) ?? listingPhotoSources(row).filter(image => image.startsWith('data:image/'));
        return { peer_listing: row, target_spec: target, buyer_task: form.buyer_task, peer_images: images,
          target_images: entry.target_images ?? [], evidence_refs: refs };
      };
      const peers = (entry.spec_match_inputs ?? listings.map(fromListing))
        .filter(input => survivors.has(input.peer_listing?.asin)).map(input => hydrate({ ...scope, ...input }));
      if (new Set(peers.map(p => p.peer_listing.asin)).size !== survivors.size || peers.some(p => !(p.peer_images?.length || p.images?.length))) pending('入围同行的主图');
      const packed = await runPackedSpecMatches(peers, async (task, input) => (await dispatch(task, input, context)).receipt,
        { client: workflow.client, policy: workflow.policy, requestOptions: options });
      return { selection_evidence: { stage1_sheets: stage1, spec_matches: packed.packets.map(p => ({ ...p, options,
        account_scope: workflow.policy?.accountScope ?? workflow.client?.defaultAccountScope })) } };
    }
    if (action === 'price_band') {
      const history = context.candidate?.keepa_peer_facts_by_asin ?? {};
      const peers = entry.market_observation_input?.peers ?? context.marketPeers ?? listings;
      if (!peers.length) pending('带 ASIN 的市场观察同行');
      if (!entry.market_observation_input) {
        const files = [];
        for (const peer of peers) {
          if (history[peer.asin]?.window_90d?.sampled_days > 0) continue;
          const found = await lookup(context, 'sellersprite', 'keepa_info', { marketplace: 'US', asin: peer.asin, dailyLatest: true });
          const ref = originalFile(found, directory);
          if (!entry.raw_receipt_files?.includes(ref)) files.push(ref);
        }
        if (files.length) return { raw_receipt_files: files };
      }
      const input = entry.market_observation_input ?? { buyer_task: form.buyer_task, target_spec: target,
        peers: peers.map(peer => ({ ...peer, keepa_facts: history[peer.asin], observed_price_usd: peer.price_usd ?? peer.price })) };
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
    const inspectQuote = async quote => {
      if (!quote?.offer_id || !quote.vision_input || !quote.ui_readback) pending('工厂规格图、SKU 与深圳结算回读');
      const input = hydrate({ ...quote.vision_input, ...scope, offer_id: quote.offer_id, target_spec: target });
      if (!(input.images?.length || input.image_urls?.length)) pending('该工厂所选 SKU 的实拍原图');
      return { quotes_1688: [{ ...quote, vision_receipt: await dispatch('1688-vision', input, context) }] };
    };
    if (action === 'inspect_factory_images') {
      return inspectQuote(entry.quotes_1688?.find(quote => quote.vision_input && !quote.vision_receipt));
    }
    if (action === 'factory_1688_views') {
      const { offer_id } = context.quote;
      return (await lookup(context, '1688_browser', 'inspect_factory_offer', { offer_id, action, target_spec: target })).body;
    }
    if (action === 'total_rating_count') {
      const files = [];
      for (const member of context.candidate.newcomer_cohort.members) {
        if (member.status !== 'qualified' || member.ratings?.value != null) continue;
        const found = await lookup(context, 'sellersprite', 'asin_detail', { asin: member.asin, marketplace: 'US' });
        files.push(originalFile(found, directory));
      }
      return { raw_receipt_files: files };
    }
    if (action === 'sp_api_finalist') {
      const ref = context.candidate?.screening?.reference_price_usd;
      const asin = calibrationAsinForReference(ref, context.physicalCalibrationAsin) ?? form.target_child_asin;
      if (!asin || !Number.isFinite(ref?.value) || ref.value <= 0) return null;
      const marketplace = 'ATVPDKIKX0DER';
      const operations = [
        ['catalogItemRaw', 'catalogItems_getCatalogItem', { path: { asin }, query: { marketplaceIds: [marketplace],
          includedData: ['attributes', 'dimensions', 'summaries', 'salesRanks'] } }],
        ['feesEstimateRaw', 'productFees_getMyFeesEstimateForASIN', { path: { Asin: asin }, body: { FeesEstimateRequest: {
          MarketplaceId: marketplace, IsAmazonFulfilled: true, Identifier: asin,
          PriceToEstimateFees: { ListingPrice: { CurrencyCode: 'USD', Amount: ref.value } },
        } } }],
        ['restrictionsRaw', 'listingsRestrictions_getListingsRestrictions', { query: { asin, conditionType: 'new_new',
          marketplaceIds: [marketplace], ...(providers.sellerId && { sellerId: providers.sellerId }) } }],
      ];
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
        files.push(originalFile(observation, directory));
        calibration[field] = observation.payload;
      }
      return { raw_receipt_files: files, sp_api_calibration_inputs: calibration };
    }
    const source = entry.offer_rank_input ?? entry.search_offer_rank_input;
    if (!entry.offer_rank_receipt && !entry.search_offer_rank_receipt && !entry.offer_rank_receipt_file && !entry.search_offer_rank_receipt_file) {
      const search = source ?? (await lookup(context, '1688_browser', 'search_offers', { target_spec: target,
        target_asin: form.target_child_asin, action })).body;
      if (!search?.offers?.length) pending('1688 同款搜索结果');
      const supplied = hydrate({ sheet_images: search.sheet_images ?? [] }).sheet_images;
      const hasPhotos = search.offers.some(row => row.images?.length || row.peer_images?.length || row.image_url || row.main_image || row.imageUrl);
      const images = supplied.length || !hasPhotos ? supplied : makeSheets(search.offers, '1688').sheets;
      const rank = await dispatch('luna-1688-rank', { ...search, ...scope, target_spec: target,
        ...(images.length && { offers_per_sheet: search.offers_per_sheet ?? 24 }) }, context, images);
      return { offer_rank_receipt: rank.receipt };
    }
    const ranked = entry.offer_rank_receipt ?? entry.search_offer_rank_receipt ??
      reader.readJson(entry.offer_rank_receipt_file ?? entry.search_offer_rank_receipt_file);
    const checked = new Set((entry.quotes_1688 ?? []).flatMap(row => [row.offer_id, ...(row.sku_lines ?? []).map(sku => sku.offer_id)]));
    const offer = (ranked.shortlist_to_open ?? ranked.shortlist ?? ranked.ranked_offers ?? ranked.offers ?? []).find(row => !checked.has(row.offer_id));
    const quote = entry.factory_observations?.find(row => !checked.has(row.offer_id)) ??
      (offer && (await lookup(context, '1688_browser', 'inspect_factory_offer', { offer_id: offer.offer_id, target_spec: target })).body);
    return inspectQuote(quote);
  }
  return {
    plan: (input, ctx) => dispatch('discovery-wave-planner', input, ctx),
    gate0: (candidates, ctx) => dispatch('luna-triage', { wave_id: ctx.waveId, candidates }, ctx),
    curate: (input, ctx) => dispatch('reservoir-curator', input, ctx),
    collect: async (plan, ctx) => {
      const source = ctx.source;
      const nativePage = isStorefrontChannel(plan.channel_id) || (!plan.plan_key && source?.kind !== 'query_table' &&
        ['sellersprite','sif'].includes(plan.provider));
      const attempt = nativePage ? ctx.sourceAttempt : (await lookupMarket(ctx, plan.query)).attempt_id;
      return { source_id: plan.source_id, plan_key: plan.plan_key, query: plan.query, attempt_id: attempt };
    },
    observe,
    embed: text => { journal.beforeDispatch(); return embedText(text, workflow); },
  };
}
