import { resolve } from 'node:path';
import { DEFAULT_CODEX_MODEL, runCodexEvidenceReview } from './openai/codex-runner.mjs';
import { freezeEvidenceReviewPacket } from './openai/evidence-review.mjs';
import { readFileSync } from 'node:fs';
import { designPatentIds, designPatentScope } from './design-patent-scope.mjs';
import { buildCardReviewPacket, cardEconomicsSha256 } from './card-review-packet.mjs';
import { bindPatentDrawingManifest, fetchPublicUsDesignPatentDrawings } from './openai/patent-visual-compare.mjs';
import { resolveFactoryInquiryEligibility } from './openai/stage5-return-inquiry.mjs';
import { executeProviderLookup } from './provider-lookups.mjs';
import { applyPeerComparabilityRulings, collectPrimaryContainersForChecks, normalizeComparabilityTargetKey, primaryPricingAsins } from './peer-comparability-rulings.mjs';
import { attachCandidateEvidenceReview, runOptionalFactoryInquiryChecklist, runOptionalTerraWorkflowTask } from './pipeline.mjs';
import { BUSINESS_THRESHOLDS, gate4SubjectAction } from './business-thresholds.mjs';
import { parseMcpReceiptText, resolveReceiptFile, unwrapMcpEnvelope } from './adapters/mcp-envelope.mjs';
import { readSelectionWorkflowLine } from './selection-evidence.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';
import { scoreCandidate } from './scoring.mjs';

const STEP5_FIELDS = {
  'review-judge': 'review_judge',
  'review-judge:supported_opportunity': 'supported_opportunity',
  'review-judge:purchase_entry_match': 'purchase_entry_match',
  'return-cause-diagnosis': 'return_cause_diagnosis',
  'rights-prescreen': 'rights_prescreen',
  'factory-inquiry-1688': 'factory_inquiry_1688',
};

export function isIncompleteRightsPrescreen(output) {
  if (!output || typeof output !== 'object') return false;
  return ['specific_design_rights', 'utility_patent_conflicts', 'trademark_conflicts', 'applicable_public_requirements']
    .some(key => {
      const sec = output[key];
      return sec && typeof sec === 'object' && (sec.prescreen_completed === false || sec.registry_unavailable === true);
    });
}

export function readCardStep5Receipts(packets, form, baseDir, {
  store, receiptLedger = store, publicDesignPatents, sources, currentScore = null, expectedInputShas = null,
} = {}) {
  const facts = new Map();
  const records = [];
  const read = (task, packet, sourceDir, stored = null) => {
    const nativeTask = task.split(':')[0];
    const line = readSelectionWorkflowLine(packet, nativeTask, { form, baseDir: sourceDir ?? baseDir, receiptLedger });
    const inputSha = line && sha256Hex(canonicalJson(line.input));
    if (!line || (stored && (line.receipt_sha256 !== stored.receipt_sha256 || inputSha !== stored.input_sha256))) {
      throw new Error('Step 5 缺少当前规格的有效回执：' + task);
    }
    if (stored && task === 'factory-inquiry-1688' && currentScore &&
        line.input.effective_disposition !== undefined && line.input.effective_disposition !== currentScore.effective_disposition) {
      return;
    }
    let output = line.result.output ?? line.result;
    if (stored && expectedInputShas?.has(task) && inputSha !== expectedInputShas.get(task) &&
        ((task.startsWith('review-judge:') && output?.status === 'unknown') ||
         (task === 'rights-prescreen' && isIncompleteRightsPrescreen(output)))) {
      return;
    }
    if (nativeTask === 'review-judge') {
      const item = task === 'review-judge' ? 'feasible_light_differentiation' : STEP5_FIELDS[task];
      if (output.item_id !== item) throw new Error('Step 5 评分项与回执不符：' + task);
      if (task !== nativeTask && ((output.status !== 'unknown' && !output.evidence_refs?.length) ||
          (sources && (output.evidence_refs ?? []).some(ref => !sources.has(ref))))) return;
    }
    if (task === 'patent-visual-compare') {
      const viewGaps = new Set(output.view_gaps ?? []);
      if (!line.input.patent_drawing_images?.length) viewGaps.add('official_patent_views');
      if (!line.input.factory_1688_images?.length) viewGaps.add('factory_1688_views');
      output = { ...output, patent_legal_status: line.input.patent_legal_status ?? 'unknown', view_gaps: [...viewGaps] };
    }
    const subjectId = task === 'patent-visual-compare' ? output.patent_id + ':' + inputSha : form.form_id;
    const resolvedRoute = output?.route ?? line.result?.route ?? line.input.candidate_spec?.route ?? null;
    facts.set(task + ':' + subjectId, { task, output, route: resolvedRoute, sha: line.receipt_sha256 });
    if (!stored) {
      records.push({ task, subject_id: subjectId, input_sha256: inputSha, receipt_sha256: line.receipt_sha256, packet,
        source_dir: Object.keys(packet).some(key => key.endsWith('_file')) ? resolve(sourceDir) : null });
    }
  };
  for (const task of Object.keys(STEP5_FIELDS)) {
    if (packets?.[task]) read(task, packets[task], baseDir);
  }
  for (const packet of packets?.patents ?? []) read('patent-visual-compare', packet, baseDir);
  for (const stored of store?.getCardWorkflowReceipts(form) ?? []) {
    if (!facts.has(stored.task + ':' + stored.subject_id)) read(stored.task, stored.packet, stored.source_dir, stored);
  }
  if (records.length && store) store.recordCardWorkflowReceipts(form, records);
  const entries = [...facts.keys()].sort().map(key => facts.get(key));
  const rawPatComparisons = entries.filter(fact => fact.task === 'patent-visual-compare').map(fact => fact.output);
  const completePatentOfferKeys = new Set(
    rawPatComparisons
      .filter(row => !row.view_gaps?.length && row.verdict !== 'insufficient_figures_needs_check')
      .flatMap(row => designPatentIds(row.patent_id).map(id => `${id}:${row.factory_offer_id ?? ''}`)),
  );
  const dedupedPatComparisons = rawPatComparisons.filter(row => {
    const isIncompleteNonCollision = (row.view_gaps?.length > 0 || row.verdict === 'insufficient_figures_needs_check') &&
      row.verdict !== 'high_similarity_eliminate';
    if (!isIncompleteNonCollision) return true;
    return !designPatentIds(row.patent_id).some(id => completePatentOfferKeys.has(`${id}:${row.factory_offer_id ?? ''}`));
  });
  const attachments = {
    qualitative_inputs: { evidence: entries.filter(fact => !fact.task.includes(':')).map(fact => fact.sha) },
    rubrics: entries.filter(fact => fact.task.startsWith('review-judge:')),
    patent_visual_comparisons: dedupedPatComparisons,
  };
  for (const { task, output } of entries) {
    if (task === 'patent-visual-compare' || task.startsWith('review-judge:')) continue;
    const target = ['rights-prescreen', 'review-judge'].includes(task) ? attachments.qualitative_inputs : attachments;
    target[STEP5_FIELDS[task]] = output;
  }
  const missing = Object.keys(STEP5_FIELDS).filter(task => !facts.has(task + ':' + form.form_id));
  const cited = designPatentScope(attachments.qualitative_inputs.rights_prescreen?.specific_design_rights, publicDesignPatents).applicable;
  const compared = new Set(attachments.patent_visual_comparisons
    .filter(row => !row.view_gaps?.length && row.verdict !== 'insufficient_figures_needs_check')
    .flatMap(row => designPatentIds(row.patent_id)));
  const missingPatents = [...cited].filter(([id]) => !compared.has(id));
  if (missingPatents.length) missing.push('patent-visual-compare');
  return { attachments, missing, missingPatents };
}

function qualitativeRubricAnchors(profile, itemId) {
  const item = profile?.group_budgets?.flatMap(group => group.items ?? []).find(row => row.id === itemId);
  const mapping = item?.mapping;
  if (!mapping || !Array.isArray(mapping.anchors)) return null;
  const tierLabels = mapping.anchors.length === 3
    ? ['none', 'moderate', 'strong']
    : ['none', 'weak', 'moderate', 'strong'];
  return {
    ...(Array.isArray(mapping.routes) ? { routes: mapping.routes } : {}),
    ...(mapping.aggregation ? { aggregation: mapping.aggregation } : {}),
    ...(mapping.evidence_requirement ? { evidence_requirement: mapping.evidence_requirement } : {}),
    tiers: mapping.anchors.map((anchor, index) => ({
      support_level: tierLabels[index] ?? `tier_${index}`,
      meaning: anchor.meaning ?? anchor.evidence ?? '',
    })),
  };
}

function summarizeMultiMonthKeepaForRubric(keepaFactsByAsin, keepaMonthlyByAsin = null) {
  if (!keepaFactsByAsin || typeof keepaFactsByAsin !== 'object') return null;
  const entries = Object.entries(keepaFactsByAsin);
  if (!entries.length) return null;
  return entries.slice(0, 12).map(([asin, facts]) => {
    const extra = keepaMonthlyByAsin?.get(asin.trim().toUpperCase()) ?? null;
    return {
      asin,
      date_window: facts?.date_window
        ? { from: facts.date_window.from, through: facts.date_window.through, sampled_days: facts.date_window.sampled_days }
        : null,
      window_90d: facts?.window_90d
        ? {
            from: facts.window_90d.from,
            through: facts.window_90d.through,
            sampled_days: facts.window_90d.sampled_days,
            median_usd: facts.window_90d.median_usd,
            low_usd: facts.window_90d.low_usd,
            high_usd: facts.window_90d.high_usd,
          }
        : null,
      keepa_90d_steady: facts?.keepa_90d_steady ?? null,
      ...(extra?.monthly_sold_by_month?.length ? { monthly_sold_by_month: extra.monthly_sold_by_month } : {}),
      ...(extra?.bsr_median_by_month?.length ? { bsr_median_by_month: extra.bsr_median_by_month } : {}),
      review_trajectory: facts?.review_trajectory
        ? {
            start_reviews: facts.review_trajectory.start_reviews ?? null,
            end_reviews: facts.review_trajectory.end_reviews ?? null,
            dated_events: (facts.review_trajectory.events ?? []).slice(-8).map(ev => ({
              at: ev.at ?? ev.date_to ?? null,
              delta: ev.delta ?? null,
              to_count: ev.to_count ?? null,
            })),
          }
        : null,
    };
  });
}

function summarizeRawMultiMonthDemand(entry, specBaseDir, targetCatalogAsin = null, mainEntryTerms = []) {
  const files = Array.isArray(entry?.raw_receipt_files) ? entry.raw_receipt_files : [];
  const base = specBaseDir ?? process.cwd();
  let categoryDemandHistory = null;
  let categoryReport24m = null;
  const keywordMonthlyTrends = [];
  const asinMonthlySalesTrends = [];
  const keepaMonthlyByAsin = new Map();
  let spApiCatalogDetails = null;
  const reverseKeywordPeerTraffic = [];
  const knownAsinProducts = new Map();
  const keywordSearchTopPeers = [];
  const wantedCatalogAsin = typeof targetCatalogAsin === 'string' ? targetCatalogAsin.trim().toUpperCase() : '';
  const wantedEntryKeys = new Set(
    (mainEntryTerms ?? [])
      .map(t => (typeof t === 'string' ? t : t?.query ?? t?.keyword ?? ''))
      .map(t => String(t).trim().toLowerCase())
      .filter(Boolean),
  );
  for (const file of files) {
    if (typeof file !== 'string') continue;
    let body;
    try {
      const resolved = resolveReceiptFile(base, file);
      body = unwrapMcpEnvelope(parseMcpReceiptText(readFileSync(resolved, 'utf8'), file));
    } catch {
      continue;
    }
    if (!body || typeof body !== 'object') continue;
    if (!categoryDemandHistory && (Array.isArray(body.goodsTrendItems) || Array.isArray(body.searchPerformanceItems))) {
      const goods = (body.goodsTrendItems ?? [])
        .filter(row => row?.date && (typeof row.unitSold === 'number' || typeof row.glanceViews === 'number'))
        .slice(-12)
        .map(row => ({ month: String(row.date).slice(0, 7), unit_sold: row.unitSold ?? null, glance_views: row.glanceViews ?? null }));
      const searches = (body.searchPerformanceItems ?? [])
        .filter(row => row?.date && (typeof row.searchVolume === 'number' || typeof row.clickCount === 'number'))
        .slice(-12)
        .map(row => ({ month: String(row.date).slice(0, 7), search_volume: row.searchVolume ?? null, clicks: row.clickCount ?? null }));
      if (goods.length || searches.length) {
        categoryDemandHistory = {
          source_file: file,
          ...(goods.length ? { goods_trend_monthly: goods } : {}),
          ...(searches.length ? { search_performance_monthly: searches } : {}),
        };
      }
    }
    if (!categoryReport24m && Array.isArray(body.monthlyList) && body.monthlyList.length > 0) {
      const months = body.monthlyList
        .filter(row => row && (row.statMonth != null || row.month != null))
        .slice(-24)
        .map(row => ({
          month: String(row.statMonth ?? row.month),
          total_sales: row.totalSales ?? null,
          avg_sales: row.avgSales ?? null,
          avg_price_usd: row.avgPrice ?? null,
        }));
      if (months.length) categoryReport24m = { source_file: file, months };
    }
    if (typeof body.keyword === 'string' && Array.isArray(body.series?.searchVolume)) {
      const sv = body.series.searchVolume.filter(row => row?.date && typeof row.value === 'number').slice(-24);
      const pv = Array.isArray(body.series.purchaseVolume)
        ? body.series.purchaseVolume.filter(row => row?.date && typeof row.value === 'number').slice(-24)
        : [];
      if (sv.length) {
        keywordMonthlyTrends.push({
          source_file: file,
          keyword: body.keyword,
          monthly_searches: sv,
          ...(pv.length ? { monthly_purchases: pv } : {}),
        });
      }
    }
    if (typeof body.asin === 'string' && Array.isArray(body.series?.parentSales)) {
      const ps = body.series.parentSales.filter(row => row?.date && typeof row.value === 'number').slice(-24);
      const cs = Array.isArray(body.series.childSales)
        ? body.series.childSales.filter(row => row?.date && typeof row.value === 'number').slice(-24)
        : [];
      if (ps.length) {
        asinMonthlySalesTrends.push({
          source_file: file,
          asin: body.asin.trim().toUpperCase(),
          parent_sales_monthly: ps,
          ...(cs.length ? { child_sales_monthly: cs } : {}),
        });
      }
    }
    if (!spApiCatalogDetails && typeof body.asin === 'string' && (Array.isArray(body.summaries) || body.attributes)) {
      const catAsin = body.asin.trim().toUpperCase();
      if (!wantedCatalogAsin || catAsin === wantedCatalogAsin) {
        const usSummary = (body.summaries ?? []).find(s => s?.marketplaceId === 'ATVPDKIKX0DER') ?? body.summaries?.[0] ?? null;
        const bullets = (body.attributes?.bullet_point ?? [])
          .map(b => (typeof b?.value === 'string' ? b.value.trim() : ''))
          .filter(Boolean)
          .slice(0, 6)
          .map(b => b.slice(0, 280));
        if (usSummary?.itemName || bullets.length) {
          spApiCatalogDetails = {
            source_file: file,
            asin: catAsin,
            ...(usSummary?.itemName ? { item_name: usSummary.itemName } : {}),
            ...(bullets.length ? { bullet_points: bullets } : {}),
          };
        }
      }
    }
    if (Array.isArray(body.items) && body.items.some(it => typeof it?.asin === 'string' && typeof it?.title === 'string')) {
      const topProducts = [];
      for (const it of body.items) {
        const a = typeof it?.asin === 'string' ? it.asin.trim().toUpperCase() : '';
        if (!a || typeof it.title !== 'string') continue;
        const summary = {
          title: it.title.trim().slice(0, 180),
          price_usd: it.price ?? null,
          monthly_sales: it.monthlySales ?? null,
        };
        if (!knownAsinProducts.has(a)) knownAsinProducts.set(a, summary);
        if (topProducts.length < 10) topProducts.push({ asin: a, ...summary });
      }
      if (topProducts.length && keywordSearchTopPeers.length < 4) {
        keywordSearchTopPeers.push({ source_file: file, top_products: topProducts });
      }
    }
    if (wantedEntryKeys.size > 0 && Array.isArray(body.items) && body.items.some(it => typeof it?.keyword === 'string' && Array.isArray(it?.matchedAsins))) {
      for (const it of body.items) {
        const kw = typeof it?.keyword === 'string' ? it.keyword.trim() : '';
        if (!kw || !wantedEntryKeys.has(kw.toLowerCase()) || !Array.isArray(it.matchedAsins)) continue;
        reverseKeywordPeerTraffic.push({
          source_file: file,
          query: kw,
          search_volume: it.searchVolume ?? null,
          purchases: it.purchases ?? null,
          avg_price_usd: typeof it.avgPrice === 'number' ? Number(it.avgPrice.toFixed(2)) : null,
          products_count: it.products ?? null,
          title_density: it.titleDensity ?? null,
          matched_asins: it.matchedAsins.slice(0, 6).map(m => ({
            asin: m.asin ?? null,
            rank: m.rank ?? null,
            traffic_share: m.trafficShare ?? null,
          })),
        });
      }
    }
    const kpAsin = typeof body.asin === 'string' ? body.asin.trim().toUpperCase() : '';
    const ts = Array.isArray(body.ts) ? body.ts : null;
    const series = body.series;
    if (kpAsin && ts && series && typeof series === 'object') {
      const soldSeries = Array.isArray(series.monthlySoldHistory) ? series.monthlySoldHistory : [];
      const bsrSeries = Array.isArray(series.bsr) ? series.bsr : [];
      const soldByMonth = new Map();
      const bsrByMonth = new Map();
      for (let i = 0; i < ts.length; i += 1) {
        const sec = Number(ts[i]);
        if (!Number.isFinite(sec) || sec <= 0) continue;
        const month = new Date(sec * 1000).toISOString().slice(0, 7);
        const sold = soldSeries[i];
        if (typeof sold === 'number' && Number.isFinite(sold) && sold >= 0) {
          soldByMonth.set(month, Math.max(soldByMonth.get(month) ?? 0, sold));
        }
        const bsr = bsrSeries[i];
        if (typeof bsr === 'number' && Number.isFinite(bsr) && bsr > 0) {
          if (!bsrByMonth.has(month)) bsrByMonth.set(month, []);
          bsrByMonth.get(month).push(bsr);
        }
      }
      const monthly_sold_by_month = [...soldByMonth.entries()].sort(([a], [b]) => a.localeCompare(b))
        .map(([month, monthly_sold_badge]) => ({ month, monthly_sold_badge }));
      const bsr_median_by_month = [...bsrByMonth.entries()].sort(([a], [b]) => a.localeCompare(b))
        .map(([month, vals]) => {
          const sorted = [...vals].sort((a, b) => a - b);
          return { month, median_bsr: sorted[Math.floor(sorted.length / 2)], sample_days: sorted.length };
        });
      if (monthly_sold_by_month.length || bsr_median_by_month.length) {
        keepaMonthlyByAsin.set(kpAsin, { monthly_sold_by_month, bsr_median_by_month });
      }
    }
  }
  for (const row of reverseKeywordPeerTraffic) {
    row.matched_asins = row.matched_asins.map(m => {
      const a = typeof m.asin === 'string' ? m.asin.trim().toUpperCase() : '';
      return a && knownAsinProducts.has(a) ? { ...m, ...knownAsinProducts.get(a) } : m;
    });
  }
  return {
    categoryDemandHistory,
    categoryReport24m,
    keywordMonthlyTrends,
    asinMonthlySalesTrends,
    keepaMonthlyByAsin,
    spApiCatalogDetails,
    reverseKeywordPeerTraffic,
    keywordSearchTopPeers,
  };
}

function researchInput(task, { entry, form, candidate, score, profile, specBaseDir, store, allow_on_demand_pending: ownerRequested }) {
  const identity = { form_id: form.form_id, spec_version: form.spec_version, spec_sha256: form.spec_sha256 };
  const verifiedSourcing = {
    complete_set_verified: Boolean(candidate.selection_checks?.vision && candidate.selection_checks?.readback),
    checked_factories: candidate.selection_checks?.checked_factories ?? 0,
  };
  const cleanPhysical = { ...entry.physical_spec };
  if (verifiedSourcing.complete_set_verified && typeof cleanPhysical.structure === 'string' &&
      /^unverified_1688_offer_/i.test(cleanPhysical.structure)) {
    cleanPhysical.structure = form.product_family_key ?? form.form_id;
  }
  const saleableSpec = {
    product_label: form.label,
    ...(form.summary ? { form_summary: form.summary } : {}),
    buyer_task: form.buyer_task,
    components: candidate.saleable_set_composition,
    material: form.grade_or_material,
    ...cleanPhysical,
    verified_1688_sourcing: verifiedSourcing,
  };
  const reviews = entry.review_judge_input?.reviews ?? entry.return_cause_diagnosis_input?.reviews ?? entry.reviews;
  const targetSku = entry.review_judge_input?.target_variant_sku ?? entry.return_cause_diagnosis_input?.target_variant_sku ??
    candidate.screening?.reference_price_usd?.target_variant_sku ?? null;
  const targetAsin = candidate.screening?.reference_price_usd?.target_variant_asin;
  if (task.startsWith('review-judge:')) {
    const item = STEP5_FIELDS[task];
    const seenEvidenceShas = new Set();
    const evidenceRows = candidate.evidence.filter(row => {
      if (!row.receipt_sha256 || row.source === row.receipt_sha256 || String(row.source).startsWith('review-judge:')) return false;
      if (seenEvidenceShas.has(row.receipt_sha256)) return false;
      seenEvidenceShas.add(row.receipt_sha256);
      return true;
    });
    const evidenceRefs = evidenceRows.map(row => row.receipt_sha256);
    const evidenceManifest = evidenceRows.map(row => ({
      evidence_ref: row.receipt_sha256,
      source: row.source,
      verified_on: row.verified_on ?? row.observed_at ?? null,
    }));
    const match = candidate.screening?.reference_price_usd;
    const main = entry.selection_evidence?.main_purchase_entry && readSelectionWorkflowLine(entry.selection_evidence.main_purchase_entry,
      'main-purchase-entry', { form, baseDir: specBaseDir, receiptLedger: store });
    const pba = candidate.price_band_analysis;
    const mainEntries = main?.result?.main_entries ?? candidate.screening?.main_entries ?? [];
    const catalogTargetAsin = candidate.sp_api_calibration?.asin ?? match?.target_variant_asin ?? null;
    const rawContext = summarizeRawMultiMonthDemand(entry, specBaseDir, catalogTargetAsin, mainEntries);
    const grounded = item === 'supported_opportunity'
      ? {
          discovery: entry.leads ?? form.label,
          evidence_manifest: evidenceManifest,
          demand: candidate.metrics?.purchase_demand_scale,
          market: candidate.market,
          ...(rawContext.categoryDemandHistory ? { category_demand_multi_month_history: rawContext.categoryDemandHistory } : {}),
          ...(rawContext.categoryReport24m ? { category_report_24m_monthly: rawContext.categoryReport24m } : {}),
          ...(rawContext.keywordMonthlyTrends.length ? { keyword_monthly_trends: rawContext.keywordMonthlyTrends } : {}),
          ...(rawContext.asinMonthlySalesTrends.length ? { asin_monthly_sales_trends: rawContext.asinMonthlySalesTrends } : {}),
          keepa_multi_month_peer_history: summarizeMultiMonthKeepaForRubric(candidate.keepa_peer_facts_by_asin, rawContext.keepaMonthlyByAsin),
          price_band_summary: pba
            ? {
                age_tier_counts: pba.age_tier_counts ?? null,
                keepa_dated_90d_verified: pba.keepa_dated_90d_verified ?? null,
                mainstream_count: pba.mainstream_count ?? null,
              }
            : null,
          bids_summary: (candidate.bids?.entries ?? []).map(row => ({
            query: row.query,
            monthly_searches: row.volume?.value ?? null,
            period: row.volume?.period ?? null,
          })),
          newcomer_cohort_summary: candidate.newcomer_cohort
            ? {
                member_count: candidate.newcomer_cohort.members?.length ?? 0,
                benchmark: candidate.newcomer_cohort.market_reference?.benchmark ?? null,
              }
            : null,
          pain_point_reviews_sample: (Array.isArray(reviews) ? reviews.slice(0, 8) : []).map(row => ({
            review_id: row.review_id ?? row.reviewId ?? row.id ?? null,
            stars: row.stars ?? row.star ?? null,
            sku_verified: row.sku_verified ?? null,
            variant_sku: row.variant_sku ?? row.skus ?? null,
            observed_at: row.observed_at ?? row.date ?? null,
            text: String(row.text ?? row.content ?? '').slice(0, 280),
          })),
        }
      : {
          buyer_task: form.buyer_task,
          evidence_manifest: evidenceManifest,
          main_purchase_entry: mainEntries,
          entry_scope: main?.result?.entry_scope ?? candidate.bids?.entry_scope ?? 'direct',
          bids_and_volumes: (candidate.bids?.entries ?? []).map(row => ({
            query: row.query,
            monthly_searches: row.volume?.value ?? null,
          })),
          ...(rawContext.reverseKeywordPeerTraffic.length ? { reverse_keyword_peer_traffic: rawContext.reverseKeywordPeerTraffic } : {}),
          ...(rawContext.keywordSearchTopPeers.length ? { search_page_top_peers: rawContext.keywordSearchTopPeers } : {}),
          matched_peers: [...primaryPricingAsins(candidate)],
          reference_asin: match?.target_variant_asin,
          price_band_peers: (pba?.mainstream_pool ?? []).slice(0, 10).map(peer => ({
            asin: peer.asin,
            title: peer.title ?? null,
            age_days: peer.age_days ?? null,
            monthly_units: peer.monthly_units ?? null,
          })),
          sp_api_catalog_summary: (candidate.sp_api_calibration || rawContext.spApiCatalogDetails)
            ? {
                asin: candidate.sp_api_calibration?.asin ?? rawContext.spApiCatalogDetails?.asin ?? null,
                finalist_calibration_complete: candidate.sp_api_calibration?.finalist_calibration_complete === true,
                ...(rawContext.spApiCatalogDetails?.item_name ? { item_name: rawContext.spApiCatalogDetails.item_name } : {}),
                ...(rawContext.spApiCatalogDetails?.bullet_points?.length ? { bullet_points: rawContext.spApiCatalogDetails.bullet_points } : {}),
              }
            : null,
          buyer_usage_reviews_sample: (Array.isArray(reviews) ? reviews.slice(0, 5) : []).map(row => ({
            stars: row.stars ?? row.star ?? null,
            variant_sku: row.variant_sku ?? row.skus ?? null,
            text: String(row.text ?? row.content ?? '').slice(0, 240),
          })),
        };
    return {
      reviews: [],
      evidence_refs: evidenceRefs,
      rubric_anchors: qualitativeRubricAnchors(profile, item),
      candidate_spec: { ...saleableSpec, ...grounded },
      ...entry[item + '_input'],
      item_id: item,
      ...identity,
    };
  }
  if (task === 'review-judge') {
    if (!entry.review_judge_input && !Array.isArray(reviews)) throw new Error('缺当前规格的差评取样回执。');
    return {
      item_id: 'feasible_light_differentiation',
      rubric_anchors: qualitativeRubricAnchors(profile, 'feasible_light_differentiation'),
      candidate_spec: saleableSpec,
      reviews,
      evidence_refs: (reviews ?? []).map(row => row.reviewId ?? row.review_id ?? row.id).filter(Boolean),
      target_variant_sku: targetSku,
      ...entry.review_judge_input,
      ...identity,
    };
  }
  if (task === 'return-cause-diagnosis') {
    if (!entry.return_cause_diagnosis_input && !Array.isArray(reviews)) throw new Error('缺差评或 Q&A 采样回执。');
    return { product_label: form.label, target_spec: saleableSpec, target_variant_sku: targetSku,
      target_variant_asin: targetAsin, reviews, ...entry.return_cause_diagnosis_input, ...identity };
  }
  if (task === 'rights-prescreen') {
    return { label: form.label, buyer_task: form.buyer_task, saleable_spec: saleableSpec,
      search_terms: entry.search_terms ?? [], ...entry.rights_prescreen_input, ...identity };
  }
  return { ...entry.factory_inquiry_input, ...identity, product_label: form.label, target_spec: saleableSpec,
    qualification: score.qualification, queue: score.queue, effective_disposition: score.effective_disposition,
    screening: score.screening, sample_check_items: score.sample_check_items ?? [],
    packaging_redesign_shortlist: score.packaging_redesign_shortlist, return_cause_diagnosis: candidate.return_cause_diagnosis,
    allow_on_demand_pending: ownerRequested === true };
}

function factoryViews(source, { entry, form, store, specBaseDir }) {
  const originals = entry.quotes_1688 ?? entry.quotes ?? [];
  for (const quote of store.getQuotesForForm(form.form_id)) {
    if (quote.spec_version !== form.spec_version || quote.quote_status !== 'verified') continue;
    const offers = new Set(JSON.parse(quote.sku_lines_json).map(line => line.offer_id));
    if (source.factory_offer_id && !offers.has(source.factory_offer_id)) continue;
    if (source.factory_offer_id && source.factory_1688_images?.length) {
      return { factory_offer_id: source.factory_offer_id, factory_1688_images: source.factory_1688_images };
    }
    const original = originals.find(row => row.quote_id === quote.quote_id && offers.has(row.offer_id));
    if (!original) continue;
    if (original.factory_1688_images?.length) return { factory_offer_id: original.offer_id, factory_1688_images: original.factory_1688_images };
    const vision = original.vision_receipt && readSelectionWorkflowLine(original.vision_receipt, '1688-vision',
      { form, baseDir: specBaseDir, receiptLedger: store });
    if (vision?.receipt_sha256 !== quote.vision_receipt_sha256 || vision?.input.offer_id !== original.offer_id) continue;
    const gallery = (vision.input.images ?? vision.input.image_urls ?? []).filter(uri => {
      const match = /^data:image\/[a-z]+;base64,(.+)$/i.exec(uri);
      return match && sha256Hex(Buffer.from(match[1], 'base64')) !== quote.redacted_webp_sha256;
    });
    if (gallery.length) return { factory_offer_id: original.offer_id, factory_1688_images: gallery };
  }
  return null;
}

async function patentInput(id, citation, args) {
  const { entry, form, providers, openaiHooks, specBaseDir } = args;
  const source = (entry.patent_visual_inputs ?? []).find(row => designPatentIds(row.patent_id).includes(id)) ?? {};
  const views = factoryViews(source, args);
  if (!views) return { view_gap: 'factory_1688_views' };
  const input = { form_id: form.form_id, spec_version: form.spec_version, spec_sha256: form.spec_sha256,
    product_label: form.label, target_spec: source.target_spec ?? { buyer_task: form.buyer_task, components: JSON.parse(form.saleable_set_composition_json) },
    patent_id: id, patent_title: citation.title, patent_legal_status: citation.legal_status ?? 'unknown', patent_url: citation.url,
    ...views };
  if (source.patent_drawing_manifest_file) {
    const file = resolve(specBaseDir, source.patent_drawing_manifest_file);
    try {
      return bindPatentDrawingManifest(input, JSON.parse(readFileSync(file, 'utf8')), file).input;
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof TypeError || error instanceof SyntaxError) return { view_gap: 'official_patent_views' };
      throw error;
    }
  }
  const fetchDrawings = providers.fetchPatentDrawings ?? (openaiHooks?.workflow?.client ? fetchPublicUsDesignPatentDrawings : null);
  if (!fetchDrawings) return { view_gap: 'official_patent_views' };
  let drawing;
  try {
    drawing = await fetchDrawings(id);
  } catch (error) {
    if (error.view_gaps?.includes('official_patent_views')) return { view_gap: 'official_patent_views' };
    throw error;
  }
  if (!drawing?.drawing_set_complete || !designPatentIds(drawing.canonical_id).includes(id) ||
    !drawing.data_uris?.length || drawing.data_uris.length !== drawing.figure_sha256s?.length ||
    drawing.data_uris.some((uri, index) => sha256Hex(Buffer.from(uri.split(',')[1], 'base64')) !== drawing.figure_sha256s[index])) {
    return { view_gap: 'official_patent_views' };
  }
  if (['expired', 'abandoned'].includes(drawing.legal_status_hint)) throw new Error(id + ' 官方法律状态与初筛不一致，待核对。');
  return { ...input, patent_url: drawing.patent_url, patent_drawing_images: drawing.data_uris };
}

export function expectedRubricInputShas(args) {
  return new Map(
    ['review-judge:supported_opportunity', 'review-judge:purchase_entry_match', 'rights-prescreen']
      .map(task => [task, sha256Hex(canonicalJson(researchInput(task, args)))]),
  );
}

async function runCardResearchTasks(args) {
  const { form, store, entry, specBaseDir, providers, openaiHooks, claim, journal, reassess } = args;
  const sources = new Set(args.candidate.evidence.filter(row => row.receipt_sha256)
    .flatMap(row => [row.id, row.source, row.receipt_sha256]));
  const expectedInputShas = expectedRubricInputShas(args);
  const load = (packets, currentState = {}) => readCardStep5Receipts(packets, form, specBaseDir, {
    store,
    sources,
    publicDesignPatents: (currentState.candidate ?? args.candidate).public_design_patents,
    currentScore: currentState.score ?? args.score ?? null,
    expectedInputShas,
  });
  const dispatch = async (task, input) => {
    const nativeTask = task.split(':')[0];
    const hook = openaiHooks?.workflow ?? {};
    const policy = { ...hook.policy, selectionBatchId: journal.batchId, selectionReservoirId: claim?.reservoir_id, selectionTask: task };
    journal.beforeDispatch();
    let packet;
    if (providers.workflowTask) {
      packet = await providers.workflowTask({ task: nativeTask, input, options: hook.requestOptions, policy, claim, form });
    } else {
      const receipt = await runOptionalTerraWorkflowTask(nativeTask, input, { ...hook, policy });
      if (receipt.status !== 'ready') throw Object.assign(new Error(task + '：' + receipt.reason),
        { code: receipt.error_code, attempt_id: receipt.attempt_id });
      packet = { input, options: hook.requestOptions, account_scope: receipt.account_scope,
        receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
    }
    if (!packet) throw new Error(task + ' 缺少执行回执。');
    load(task === 'patent-visual-compare' ? { patents: [packet] } : { [task]: packet });
  };
  const facts = load(entry.step5_receipts);
  const tasks = facts.missing.filter(task => Object.hasOwn(STEP5_FIELDS, task) && task !== 'factory-inquiry-1688');
  const settled = await Promise.allSettled(tasks.map(async task => dispatch(task, researchInput(task, args))));
  const failure = settled.find(result => result.status === 'rejected');
  let current = reassess();
  if (['excluded', 'deferred'].includes(current.score.queue)) return {};
  if (failure) throw failure.reason;

  let read = load(null, current);
  const viewGaps = new Set();
  for (const [id, citation] of read.missingPatents) {
    journal.beforeDispatch();
    const input = await patentInput(id, citation, args);
    if (input.view_gap) {
      viewGaps.add(input.view_gap);
      continue;
    }
    await dispatch('patent-visual-compare', input);
    current = reassess();
    if (['excluded', 'deferred'].includes(current.score.queue) || current.candidate.judgments?.specific_design_rights?.proven_conflict) return {};
  }
  if (viewGaps.size) return { patent_view_gaps: [...viewGaps] };
  read = load(null, current);
  if (read.missing.includes('factory-inquiry-1688')) {
    const input = researchInput('factory-inquiry-1688', { ...args, ...current });
    if (resolveFactoryInquiryEligibility(input).eligible) await dispatch('factory-inquiry-1688', input);
  }
  // Each success is already durable. The caller assembles the card from SQLite.
  return {};
}

export async function dispatchMissingCardStep5({ form, candidate, score, claim, entry, step5, inquiryHook, executeTasks }) {
  const { missing_tasks: missing, owner_requested: onDemand } = candidate.step5_research;
  if (!missing.length || ['excluded', 'deferred'].includes(score.queue)) return null;
  if (step5) return step5({ claim, form, candidate, score, missing_tasks: missing, allow_on_demand_pending: onDemand });
  if (executeTasks) return executeTasks({ form, candidate, score, entry, missing_tasks: missing, allow_on_demand_pending: onDemand });
  if (!onDemand || !missing.includes('factory-inquiry-1688') || inquiryHook?.enabled !== true) return null;
  const saleableSpec = {
    buyer_task: form.buyer_task,
    components: candidate.saleable_set_composition,
    material: form.grade_or_material,
    ...entry?.physical_spec,
  };
  const input = { ...entry?.factory_inquiry_input, form_id: form.form_id, spec_version: form.spec_version,
    spec_sha256: form.spec_sha256, product_label: form.label, target_spec: saleableSpec,
    qualification: score.qualification, queue: score.queue, effective_disposition: score.effective_disposition,
    screening: score.screening, sample_check_items: score.sample_check_items ?? [],
    packaging_redesign_shortlist: score.packaging_redesign_shortlist,
    return_cause_diagnosis: candidate.return_cause_diagnosis, allow_on_demand_pending: true };
  const received = await runOptionalFactoryInquiryChecklist(input, inquiryHook);
  if (received.status !== 'ready') {
    candidate.step5_research.execution_status = received.execution_status;
    candidate.step5_research.reason = received.reason;
    return null;
  }
  return { 'factory-inquiry-1688': { input, options: inquiryHook.requestOptions, account_scope: received.account_scope,
    receipt: received, receipt_sha256: sha256Hex(canonicalJson(received)) } };
}

export function createSelectionExecutors({ store, providers, journal, testHooks, receiptStoreDir, serviceTier, openaiHooks, profile }) {
  const lookupFor = claim => spec => executeProviderLookup(store,
    { ...spec, batch_id: journal.batchId, reservoir_id: claim?.reservoir_id, form_id: claim?.form_id ?? spec.form_id }, providers.callTool);
  const enabled = providers.workflowTask || openaiHooks?.workflow?.enabled === true;
  const executeTasks = enabled ? args => runCardResearchTasks({ ...args, journal, store, providers, openaiHooks, profile }) : null;
  const reviewOptions = openaiHooks?.gate4;
  const reviewCard = reviewOptions?.enabled ? async ({ form, candidate, entry, specBaseDir }) => {
    const provided = entry.evidence_review_packet ?? entry.evidence_review_packet_file;
    const receiptDir = receiptStoreDir ?? reviewOptions.receiptStoreDir ?? reviewOptions.receiptDir ??
      resolve(testHooks?.mockCodexExecutor ? specBaseDir : '.local/receipts', 'codex-evidence-review');
    const built = provided ? null : buildCardReviewPacket({ form, candidate, entry, store, specBaseDir, receiptDir });
    const packet = built?.packet ?? (typeof provided === 'string' ? JSON.parse(readFileSync(resolve(specBaseDir, provided), 'utf8')) : provided);
    const files = built?.attachmentFiles ?? entry.evidence_review_attachment_files ?? [];
    if (entry.gate4_history?.length) {
      const digest = freezeEvidenceReviewPacket(packet).packet_sha256;
      const prior = entry.gate4_history.find(row => row.envelope.packet_sha256 === digest);
      if (prior) return { envelope: prior.envelope, packet, ...(built ? { attachmentFiles: files } : {}) };
    }
    const envelope = await runCodexEvidenceReview(packet, {
      ...reviewOptions, enabled: true, model: DEFAULT_CODEX_MODEL, reasoningEffort: 'max', serviceTier,
      candidateId: form.form_id, formSpecSha256: form.spec_sha256, receiptStoreDir: receiptDir,
      imagePaths: files.map(file => resolve(specBaseDir, file.file ?? file.path ?? file)),
      ...(testHooks?.mockCodexExecutor ? { testMode: true, mockExecutor: testHooks.mockCodexExecutor } : {}),
    });
    return { envelope, packet, ...(built ? { attachmentFiles: built.attachmentFiles } : {}) };
  } : null;
  return { lookupFor, executeTasks, reviewCard };
}

function verifiedCardReview(candidate, receipt, packet, attachmentDigests, { receiptStoreDir, testHooks, allowTestDoubleReceipt = false } = {}) {
  const envelope = receipt.envelope ?? receipt;
  const checked = attachCandidateEvidenceReview(candidate, envelope, packet, {
    receiptStoreDir,
    allowTestDoubleReceipt: allowTestDoubleReceipt || testHooks?.allowTestDoubleReceipt === true,
    formSpecSha256: candidate.spec_sha256,
    expectedPacketSubjectId: candidate.id,
    attachmentSha256s: attachmentDigests,
  });
  const effectiveModel = checked?.effective_model ?? checked?.model;
  if (
    !checked?.validated_envelope ||
    checked.stale_spec ||
    checked.reasoning_effort !== 'max' ||
    effectiveModel !== DEFAULT_CODEX_MODEL
  ) {
    throw new Error('Gate-4 缺少当前证据包和规格的 Astra max 磁盘回执：' + (checked?.reason ?? '模型或规格不符'));
  }
  return checked;
}

function reviewRuling(subject, reviewId) {
  return { subject_id: subject.subject_id, status: subject.disposition === 'excluded' ? 'confirmed_excluded' : 'pending_evidence',
    source: reviewId, reason: subject.reason, evidence: subject.evidence_ids };
}

export function gate4CorrectedOriginals(entry, form, corrections) {
  if (!corrections || corrections.form_id !== (form.form_id ?? form.id) ||
      corrections.spec_version !== form.spec_version || corrections.spec_sha256 !== form.spec_sha256) return null;
  const originals = {};
  for (const field of ['raw_receipt_files', 'quotes_1688', 'selection_evidence', 'demand_pages',
    'q31_page_file', 'q31_page_files', 'q31_companion_files', 'sp_api_calibration_inputs']) {
    const value = corrections[field];
    if (value == null) continue;
    originals[field] = field === 'sp_api_calibration_inputs' ? { ...entry?.[field], ...value } : value;
  }
  const changed = Object.entries(originals).some(([field, value]) =>
    canonicalJson(value) !== canonicalJson(entry?.[field] ?? null));
  return changed ? originals : null;
}

// Old packets have no carton-only criterion. Match the signed measurements to the cited SKU.
function describesCartonConflict(text, sku) {
  const triples = [...text.matchAll(/(\d+(?:\.\d+)?)\s*[×x*]\s*(\d+(?:\.\d+)?)\s*[×x*]\s*(\d+(?:\.\d+)?)\s*(?:mm|毫米)/gi)]
    .map(match => match.slice(1).map(Number).sort((a, b) => b - a));
  const axes = ['length', 'width', 'height'];
  const readback = sku.factory_readback;
  const reported = axes.map(axis => readback?.['pkg_' + axis + '_mm']).sort((a, b) => b - a);
  const quotedInches = axes.map(axis => sku.package?.[axis + '_in']).sort((a, b) => b - a);
  const box = triples.find(sides => sides.every((mm, i) => mm === reported[i]) ||
    sides.every((mm, i) => Number((mm / 25.4).toFixed(4)) === quotedInches[i]));
  return box && triples.some(bare => bare.some((mm, i) => mm > box[i]));
}

function factoryCartonFinding(review, packet) {
  const findings = review.subjects.filter(subject => gate4SubjectAction(subject) === 'recompute');
  if (findings.length !== 1 || review.subjects.some(subject => subject.disposition === 'excluded')) return null;
  const [finding] = findings;
  if (finding.disposition !== 'pending' || finding.finding_kind !== 'wrong_dimensions') return null;

  // Older signed reviews located the carton conflict on the candidate; a peer-side fit dispute remains material.
  const conflicts = review.contradictions ?? [];
  const cartonConflict = conflicts.length === 1 && conflicts[0].subject_ids.length === 1 &&
    conflicts[0].subject_ids[0] === packet.candidate.subject_id && conflicts[0].criterion_ids.includes('wrong_dimensions') &&
    conflicts[0].criterion_ids.every(id => ['wrong_dimensions', 'incorrect_price_or_margin', 'outer_carton_only'].includes(id));
  const explicit = finding.criterion_ids.includes('outer_carton_only');
  if (conflicts.length && !cartonConflict) return null;
  if (!explicit && !cartonConflict) return null;
  const cited = (packet.evidence ?? []).filter(row => row.source_ref.startsWith('1688 screenshot ') &&
    finding.evidence_ids.includes(row.evidence_id) && (!cartonConflict || conflicts[0].evidence_ids.includes(row.evidence_id)));
  if (cited.length !== 1) return null;
  let sku;
  try { sku = JSON.parse(cited[0].summary); } catch { return null; }
  if (!sku?.quote_id || (!explicit && !describesCartonConflict(conflicts[0].disagreement, sku))) return null;
  return { subject: finding, quoteId: sku.quote_id };
}

function passesWithBothCartons(candidate, quoteId, { score, profile }) {
  if (!candidate.selection_checks?.price_band || candidate.selection_hold ||
      !candidate.sp_api_calibration?.finalist_calibration_complete) return false;
  const periods = collectPrimaryContainersForChecks(candidate);
  const scored = score ?? (profile && scoreCandidate(candidate, profile));
  return periods.length > 0 && periods.every(({ container_id, scenarios }) => {
    const period = scored?.operating_periods?.find(row => row.id === container_id) ?? scored;
    const lowMargin = period?.diagnostics?.economics?.margin_range?.[0];
    const quoted = scenarios.filter(sc => sc.quote_id === quoteId);
    return quoted.some(sc => sc.package_source === 'bare_product_envelope') &&
      quoted.some(sc => ['sp_api_catalog', 'matched_peer_median'].includes(sc.package_source)) &&
      Number.isFinite(lowMargin) && lowMargin >= BUSINESS_THRESHOLDS.pre_ad_margin_floor;
  });
}

export function gate4RecalculationFindings(candidate) {
  const samples = candidate.gate4_sample_confirmation_items ?? [];
  return candidate.evidence_review.review.subjects.filter(subject => gate4SubjectAction(subject) === 'recompute' &&
    !samples.some(item => item.subject_id === subject.subject_id));
}

export function historicalPhysicalRulings(candidate, prior, options) {
  const identity = { id: candidate.id, spec_version: candidate.spec_version, spec_sha256: candidate.spec_sha256 };
  const checked = verifiedCardReview(identity, prior.envelope, prior.packet, prior.attachment_sha256s, options);
  const carton = factoryCartonFinding(checked.review, prior.packet);
  return checked.review.subjects.filter(subject => gate4SubjectAction(subject) === 'recompute' &&
    subject !== carton?.subject && subject.finding_kind !== 'incorrect_price_or_margin').map(subject => reviewRuling(subject, checked.review_id));
}

export function applyCardReview(candidate, receipt, packet, attachmentDigests, options) {
  const checked = verifiedCardReview({ ...candidate }, receipt, packet, attachmentDigests, options);
  const subjects = checked.review.subjects;
  const reviewedKeys = new Set(subjects.map(subject => normalizeComparabilityTargetKey(subject.subject_id)));
  for (const asin of primaryPricingAsins(candidate)) {
    if (!reviewedKeys.has(asin)) throw new Error('Gate-4 终审未覆盖当前定价对标 ASIN ' + asin);
  }
  if (!packet.economics_sha256 || packet.economics_sha256 !== cardEconomicsSha256(candidate)) {
    throw Object.assign(new Error('Gate-4 终审回执与当前报价、成本及毛利场景不符，需按当前原件复核。'), { code: 'STALE_ECONOMICS_REVIEW' });
  }
  candidate.evidence_review = checked;
  const carton = factoryCartonFinding(checked.review, packet);
  const sample = carton && !gate4CorrectedOriginals(options.entry, candidate, receipt.corrections) &&
    passesWithBothCartons(candidate, carton.quoteId, options) ? carton.subject : null;
  candidate.gate4_sample_confirmation_items = subjects
    .filter(subject => subject === sample || gate4SubjectAction(subject) === 'sample_confirmation')
    .map(subject => ({ subject_id: subject.subject_id, evidence: subject.evidence_ids,
      ...(subject === sample ? { finding_kind: 'sample_confirmation', quote_id: carton.quoteId, receipt_sha256: checked.receipt_sha256 } : {}),
      reason: subject === sample ? '待拿样实测外盒三边和毛重。' + subject.reason : subject.reason }));
  const findings = gate4RecalculationFindings(candidate);
  const updated = findings.length
    ? applyPeerComparabilityRulings(candidate, findings.map(subject => reviewRuling(subject, checked.review_id)),
      { currentSpecSha: candidate.spec_sha256, currentSpecVersion: candidate.spec_version })
    : candidate;
  if (findings.length) updated.selection_hold = 'pending_evidence';
  return { candidate: updated, reviewId: checked.review_id, receiptSha: checked.receipt_sha256 };
}
