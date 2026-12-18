import { resolve } from 'node:path';
import { meetsMarginFloor } from './selection-holds.mjs';
import { DEFAULT_CODEX_MODEL, runCodexEvidenceReview } from './openai/codex-runner.mjs';
import { freezeEvidenceReviewPacket } from './openai/evidence-review.mjs';
import { readFileSync } from 'node:fs';
import { designPatentIds, designPatentScope } from './design-patent-scope.mjs';
import { buildCardReviewPacket, matchesReviewedEconomics } from './card-review-packet.mjs';
import { bindPatentDrawingManifest, fetchPublicUsDesignPatentDrawings } from './openai/patent-visual-compare.mjs';
import { normalizeReturnCauseInput, resolveFactoryInquiryEligibility, resolvePackageCompressionTriggered } from './openai/stage5-return-inquiry.mjs';
import { CARD_RUBRIC_ITEMS, freezeWorkflowTaskContext, prepareWorkflowTaskRequest } from './openai/workflow-tasks.mjs';
import { findWorkflowAttempt } from './openai/idempotent-executor.mjs';
import { executeProviderLookup } from './provider-lookups.mjs';
import { checkPaidOutcome, createForegroundProviders } from './selection-foreground.mjs';
import { applyPeerComparabilityRulings, collectPrimaryContainersForChecks, normalizeComparabilityTargetKey, primaryPricingAsins } from './peer-comparability-rulings.mjs';
import { attachCandidateEvidenceReview, runOptionalFactoryInquiryChecklist, runOptionalTerraWorkflowTask } from './pipeline.mjs';
import { gate4SubjectAction } from './business-thresholds.mjs';
import { CanonicalEvidenceReader, googleTrendsCheck, marketTrendQueries } from './canonical-evidence-reader.mjs';
import { peerMatchPackets, readComparableSearch, readSelectionWorkflowLine, reviewSelectionQuotes } from './selection-evidence.mjs';
import { targetListing } from './candidate-specification.mjs';
import { targetListingPhoto } from './selection-presentation.mjs';
import { specMatcherPeerPhoto } from './openai/peer-spec-matches.mjs';
import { resolveWorkflowImages } from './selection-artifacts.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';
import { lightChangeOptions, matchesLightChangeBasis, rubricMeaning, scoreCandidate } from './scoring.mjs';
import { listingAverageStars, listingRatingCount, trailing30DayWindow } from './observations.mjs';
import { monthlySales } from './comparable-demand.mjs';

const SOLUTION_FIT_TASK = 'review-judge:existing_solution_fit';
const STEP5_FIELDS = {
  'review-judge': 'review_judge',
  ...Object.fromEntries(CARD_RUBRIC_ITEMS.filter(item => item !== 'feasible_light_differentiation')
    .map(item => ['review-judge:' + item, item])),
  'return-cause-diagnosis': 'return_cause_diagnosis',
  'rights-prescreen': 'rights_prescreen',
  'factory-inquiry-1688': 'factory_inquiry_1688',
};
const SYNTHESIS = 'card-qualitative-synthesis';
const REQUIRED_STEP5_TASKS = Object.keys(STEP5_FIELDS);
const LOCAL_STEP5_TASKS = REQUIRED_STEP5_TASKS.filter(task => task !== 'rights-prescreen');

// Older investigations sometimes attached the pricing peer's listing or image to the target form.
function referencesAnotherListing(input, form) {
  const target = form.target_child_asin?.trim().toUpperCase();
  if (!target) return false;
  if ([input.target_variant_asin, input.listing_summary?.asin].some(value =>
    typeof value === 'string' && value.trim() && value.trim().toUpperCase() !== target)) return true;
  const photos = (input.image_sources ?? []).map(label => /^Amazon ([A-Z0-9]{10})$/u.exec(label)?.[1]).filter(Boolean);
  return photos.length > 0 && !photos.includes(target);
}

export function isIncompleteRightsPrescreen(output) {
  if (!output || typeof output !== 'object') return false;
  return ['specific_design_rights', 'utility_patent_conflicts', 'trademark_conflicts', 'applicable_public_requirements']
    .some(key => {
      const sec = output[key];
      return sec && typeof sec === 'object' && (sec.prescreen_completed === false || sec.registry_unavailable === true);
    });
}

export function staleRubric(task, input, digest, expected) {
  if (!expected?.has(task) || expected.get(task) === digest) return false;
  if (task !== SOLUTION_FIT_TASK) return true;
  const prior = input?.existing_solution_fit_context?.candidate_spec ?? input?.candidate_spec;
  return prior?.verified_1688_sourcing?.complete_set_verified === true && !prior.price_band_summary;
}

// Every new result is verified and saved before its task returns. Only a
// decision needs to combine it with previously saved evidence for the card.
function bindResearchReceipts(packets, form, baseDir, {
  store, receiptLedger = store, sources, currentScore = null, expectedInputShas = null, evidenceReader = new CanonicalEvidenceReader(baseDir),
  ownerSampleChecks, candidate,
} = {}, storedReceipts = []) {
  const facts = new Map();
  const rubricInputShas = new Map();
  const records = [];
  let confirmedChecks;
  // Both packet types can contain item 15. A current cost-aware decision,
  // including an explicit unknown, supersedes a complaint-only legacy receipt.
  function acceptImprovement(line, value) {
    const key = 'review-judge:' + form.form_id;
    const prior = facts.get(key);
    const { target_variant_sku, target_variant_asin, market_evidence, candidate_spec } = line.input;
    const options = (market_evidence ?? candidate_spec)?.light_change_options;
    const output = { ...value, target_variant_sku, target_variant_asin };
    const change = output.light_change;
    if (change?.base_quote_id && options) {
      const bases = options.filter(row => row.quote_id === change.base_quote_id).map(({ package_asin, basis }) => ({ package_asin, basis }));
      const quotes = line.input.quotes_1688 ?? candidate_spec?.quotes_1688;
      const supplier = quotes?.find(row => row.receipt_sha256 === change.preference_ref);
      output.light_change = { ...change, bases, ...(supplier && { preference_quote_id: supplier.quote_id }) };
    }
    if (prior) {
      if (!options) return;
      const applies = proposal => !candidate || !proposal?.base_quote_id || collectPrimaryContainersForChecks(candidate)
        .some(period => period.scenarios.some(row => matchesLightChangeBasis(row, proposal)));
      // For an equally applicable decision the individual supplement still wins on replay.
      if (prior.costAware && (applies(prior.output.light_change) || !applies(output.light_change))) return;
    }
    facts.set(key, { task: 'review-judge', output, sha: line.receipt_sha256, costAware: Boolean(options) });
  }
  const read = (task, packet, sourceDir, stored = null) => {
    const nativeTask = task.split(':')[0];
    const line = readSelectionWorkflowLine(packet, nativeTask, { form, baseDir: sourceDir ?? baseDir, receiptLedger, evidenceReader, ownerSampleChecks });
    const inputSha = line && sha256Hex(canonicalJson(line.input));
    if (!line || (stored && (line.receipt_sha256 !== stored.receipt_sha256 || inputSha !== stored.input_sha256))) {
      throw new Error('Step 5 缺少当前规格的有效回执：' + task);
    }
    if (referencesAnotherListing(line.input, form)) return;
    if (stored && task === 'factory-inquiry-1688' && currentScore &&
        line.input.effective_disposition !== undefined && line.input.effective_disposition !== currentScore.effective_disposition) {
      return;
    }
    const unboundRef = ref => sources && !sources.has(ref) && !line.input.reviews?.some(row => row.review_id === ref);
    let output = line.result.output ?? line.result;
    if (staleRubric(task, line.input, inputSha, expectedInputShas) &&
        ((task.startsWith('review-judge:') && output?.status === 'unknown') ||
         (stored && task === 'rights-prescreen' && isIncompleteRightsPrescreen(output)))) {
      return;
    }
    if (task === 'rights-prescreen') {
      confirmedChecks = line.ownerSampleChecks;
      const section = output.specific_design_rights;
      if (line.reviewedDesignImages && section?.summary?.trim() && section.prescreen_completed === true && !section.registry_unavailable) {
        output = { ...output, specific_design_rights: { ...section, image_text_review: true } };
      }
    }
    if (nativeTask === 'review-judge') {
      const item = task === 'review-judge' ? 'feasible_light_differentiation' : STEP5_FIELDS[task];
      if (output.item_id !== item) throw new Error('Step 5 评分项与回执不符：' + task);
      if (task !== nativeTask && ((output.status !== 'unknown' && !output.evidence_refs?.length) ||
          output.evidence_refs?.some(unboundRef))) return;
    }
    if (task === 'patent-visual-compare') {
      const viewGaps = new Set(output.view_gaps ?? []);
      if (!line.input.patent_drawing_images?.length) viewGaps.add('official_patent_views');
      if (!line.input.factory_1688_images?.length) viewGaps.add('factory_1688_views');
      output = { ...output, patent_legal_status: line.input.patent_legal_status ?? 'unknown', view_gaps: [...viewGaps] };
    }
    const subjectId = task === 'patent-visual-compare' ? output.patent_id + ':' + inputSha : form.form_id;
    const resolvedRoute = output?.route ?? line.result?.route ?? line.input.candidate_spec?.route ?? null;
    if (task === 'review-judge') {
      acceptImprovement(line, output);
    } else if (task === SYNTHESIS) {
      acceptImprovement(line, output.feasible_light_differentiation);
      for (const part of LOCAL_STEP5_TASKS) {
        if (part === 'review-judge') continue;
        const key = part + ':' + subjectId;
        const field = STEP5_FIELDS[part];
        const value = output[field];
        const previous = facts.get(key);
        const rubricSha = line.input.rubric_input_shas?.[field];
        if (previous && !(previous.output.status === 'unknown' && rubricSha &&
            rubricInputShas.get(part) !== rubricSha && !packets?.[part])) continue;
        if (part.startsWith('review-judge:')) {
          if (value.evidence_refs.some(unboundRef)) continue;
          if (value.status === 'unknown' && staleRubric(part, line.input, rubricSha, expectedInputShas)) continue;
          rubricInputShas.set(part, rubricSha);
        }
        facts.set(key, { task: part, output: value, route: value.route ?? null, sha: line.receipt_sha256,
          ...(part.startsWith('review-judge:') ? { input: line.input } : {}) });
      }
    } else {
      facts.set(task + ':' + subjectId, { task, output, route: resolvedRoute, sha: line.receipt_sha256,
        ...(task.startsWith('review-judge:') ? { input: line.input } : {}) });
      if (task.startsWith('review-judge:') || task === 'rights-prescreen') rubricInputShas.set(task, inputSha);
    }
    if (!stored) {
      records.push({ task, subject_id: subjectId, input_sha256: inputSha, receipt_sha256: line.receipt_sha256, packet,
        source_dir: Object.keys(packet).some(key => key.endsWith('_file')) ? resolve(sourceDir) : null });
    }
    return true;
  };
  for (const task of Object.keys(STEP5_FIELDS)) {
    if (packets?.[task]) read(task, packets[task], baseDir);
  }
  for (const packet of packets?.patents ?? []) read('patent-visual-compare', packet, baseDir);
  for (const stored of storedReceipts) {
    if (stored.task === SYNTHESIS) continue;
    if (!facts.has(stored.task + ':' + stored.subject_id)) read(stored.task, stored.packet, stored.source_dir, stored);
  }
  const combined = storedReceipts.find(row => row.task === SYNTHESIS);
  const accepted = packets?.[SYNTHESIS] && read(SYNTHESIS, packets[SYNTHESIS], baseDir);
  if (!accepted && combined) read(SYNTHESIS, combined.packet, combined.source_dir, combined);
  if (records.length && store && !store.readOnly) store.recordCardWorkflowReceipts(form, records);
  return { facts, confirmedChecks, rubricInputShas };
}

export function readCardStep5Receipts(packets, form, baseDir, options = {}) {
  const stored = options.store?.getCardWorkflowReceipts(form) ?? [];
  const { facts, confirmedChecks, rubricInputShas } = bindResearchReceipts(packets, form, baseDir, options, stored);
  const { publicDesignPatents } = options;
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
    qualitative_inputs: { evidence: [...new Set(entries.filter(fact => !fact.task.includes(':') || fact.task === SOLUTION_FIT_TASK).map(fact => fact.sha))] },
    rubrics: entries.filter(fact => fact.task.startsWith('review-judge:')),
    patent_visual_comparisons: dedupedPatComparisons,
  };
  if (confirmedChecks) attachments.ownerSampleChecks = confirmedChecks;
  for (const { task, output } of entries) {
    if (task === 'patent-visual-compare' || task.startsWith('review-judge:')) continue;
    const target = ['rights-prescreen', 'review-judge'].includes(task) ? attachments.qualitative_inputs : attachments;
    target[STEP5_FIELDS[task]] = output;
  }
  const missing = REQUIRED_STEP5_TASKS.filter(task => !facts.has(task + ':' + form.form_id));
  const rights = attachments.qualitative_inputs.rights_prescreen;
  const cited = designPatentScope(rights?.specific_design_rights, publicDesignPatents, rights?.atomic_rights).applicable;
  const compared = new Set(attachments.patent_visual_comparisons
    .filter(row => !row.view_gaps?.length && row.verdict !== 'insufficient_figures_needs_check')
    .flatMap(row => designPatentIds(row.patent_id)));
  const missingPatents = [...cited].filter(([id]) => !compared.has(id));
  if (missingPatents.length) missing.push('patent-visual-compare');
  return { attachments, missing, missingPatents, rubricInputShas };
}

export function qualitativeRubricAnchors(profile, itemId) {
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
      score: anchor.score,
      meaning: rubricMeaning(item, anchor) ?? '',
    })),
  };
}

function summarizeMultiMonthKeepaForRubric({ candidate, entry, evidenceReader, store }, monthly, manifest) {
  const factsByAsin = candidate.keepa_peer_facts_by_asin;
  if (!factsByAsin) return [];
  const window = trailing30DayWindow(candidate.card_as_of_date);
  const { pages } = readComparableSearch(entry.demand_pages, evidenceReader, null, store, window);
  const refs = new Set(manifest.map(row => row.evidence_ref));
  const listings = new Map();
  for (const page of pages) {
    if (!refs.has(page.receipt_sha256)) continue;
    for (const item of page.items ?? []) {
      const asin = item.asin?.toUpperCase();
      const facts = factsByAsin[asin];
      if (!facts || (facts.spot_receipt_sha256 && facts.spot_receipt_sha256 !== page.receipt_sha256)) continue;
      const observed = item.observed_at ?? item.as_of_date;
      if (!observed || !window?.includes(observed) || listings.get(asin)?.observed_at >= observed) continue;
      listings.set(asin, { evidence_ref: page.receipt_sha256, observed_at: observed,
        average_star_rating: listingAverageStars(item), total_rating_count: listingRatingCount(item),
        monthly_units: monthlySales(item), sales_scope: item.monthlySalesScope ?? null,
        sales_window: candidate.metrics?.purchase_demand_scale?.period ?? window.period });
    }
  }
  return Object.entries(factsByAsin ?? {}).flatMap(([asin, facts]) => {
    const extra = monthly.get(asin);
    if (!refs.has(facts.receipt_sha256)) return [];
    const row = { asin, evidence_ref: facts.receipt_sha256, period: facts.period ?? [facts.window_90d?.from, facts.window_90d?.through],
      regular_median_usd: facts.regular_median_usd ?? facts.keepa_90d_median_usd,
      price_plateaus_90d: facts.price_plateaus_90d ?? [], window_90d_price_delta: facts.window_90d_price_delta ?? [],
      aligned_review_events: facts.aligned_review_events ?? [], coupon_summary: facts.coupon_summary };
    if (listings.has(asin)) row.listing = listings.get(asin);
    const monthlyRef = extra && manifest.find(source => source.evidence_ref === extra.evidence_ref || source.source === extra.source_file)?.evidence_ref;
    if (monthlyRef) Object.assign(row, { monthly_evidence_ref: monthlyRef,
      monthly_sold_by_month: extra.monthly_sold_by_month, bsr_median_by_month: extra.bsr_median_by_month });
    return [row];
  });
}

function researchSources(candidate) {
  const seen = new Set();
  return candidate.evidence.filter(row => {
    if (!row.receipt_sha256 || row.source === row.receipt_sha256 || String(row.source).startsWith('review-judge:') ||
        seen.has(row.receipt_sha256)) return false;
    seen.add(row.receipt_sha256);
    return true;
  }).map(row => ({ evidence_ref: row.receipt_sha256, source: row.source, verified_on: row.verified_on ?? row.observed_at ?? null }));
}

function boundRows(rows, manifest) {
  return rows.flatMap(row => {
    const ref = manifest.find(source => source.evidence_ref === row.evidence_ref || source.source === row.source_file);
    return ref ? [{ ...row, evidence_ref: ref.evidence_ref }] : [];
  });
}

function factoryEvidence(args) {
  const { entry, form, store, specBaseDir, evidenceReader } = args;
  const originals = entry.quotes_1688 ?? entry.quotes ?? [];
  // Material facts and photos need different checks but can read the same
  // original packet. A different listing from the same seller has its own key.
  const lines = new Map();
  function inspection(original) {
    if (!original?.vision_receipt) return;
    if (!lines.has(original)) {
      lines.set(original, readSelectionWorkflowLine(original.vision_receipt, '1688-vision',
        { form, baseDir: specBaseDir, receiptLedger: store, evidenceReader }));
    }
    return lines.get(original);
  }
  return { originals, inspection, verified: reviewSelectionQuotes(args) };
}

function inspectedFactoryFacts(candidate, { originals, inspection, verified }) {
  const admitted = new Map(candidate.evidence.map(row => [row.source, row.receipt_sha256]));
  return verified.flatMap(quote => {
    const digest = quote.vision_receipt_sha256;
    const named = admitted.get(quote.quote_id);
    if (!digest || (named ?? admitted.get(digest)) !== digest) return [];
    const original = originals.find(row => row.quote_id === quote.quote_id);
    const line = inspection(original);
    // Older cards sometimes registered just the hash. Require the exact signed
    // inspection of this quote before using such a receipt as evidence.
    if (!named && line?.receipt_sha256 !== digest) return [];
    const vision = line?.receipt_sha256 === quote.vision_receipt_sha256 ? line.result : quote.vision_inspection;
    return [{ quote_id: quote.quote_id, receipt_sha256: quote.vision_receipt_sha256, observed_at: quote.observed_at,
      ...(quote.accessory_completion ? { base_sets: quote.actual_complete_sets, accessory_completion: quote.accessory_completion }
        : { actual_complete_sets: quote.actual_complete_sets }),
      goods_cny_total: quote.goods_cny_total,
      domestic_freight_cny_total: quote.domestic_freight_cny_total, pack_multiple: quote.pack_multiple,
      package: quote.pkg ?? null, lead_time_days: quote.lead_time_days, sensitive_freebie_flags: vision?.sensitive_freebie_flags ?? quote.sensitive_freebie_flags,
      material_details: { contains_wood_or_bamboo: vision?.contains_wood_or_bamboo, contains_magnet: vision?.contains_magnet,
        spec_match_verdict: vision?.spec_match_verdict, component_gaps: vision?.component_gaps, wangwang_questions: vision?.wangwang_questions,
        material_defect_kind: vision?.material_defect_kind, sample_check_items: vision?.sample_check_items,
        ...(vision?.kaiqi_product_classes && { kaiqi_product_classes: vision.kaiqi_product_classes }),
        evidence_notes: vision?.dimension_weight_findings?.evidence_notes ?? vision?.evidence_notes,
        listing_material: line?.input.listing_attributes?.material, selected_sku: original?.sku_label } }];
  });
}

function amazonProductPhoto(entry, form, asin, baseDir, store, evidenceReader) {
  const main = targetListingPhoto(entry, asin, baseDir);
  if (main) return main;
  for (const { packet, directory, inputBaseDir } of peerMatchPackets(entry.selection_evidence ?? {}, baseDir, evidenceReader)) {
    const line = readSelectionWorkflowLine(packet, ['spec-matcher', 'spec-matcher-pack'],
      { form, baseDir: directory, inputBaseDir, receiptLedger: store, evidenceReader });
    if (!line) continue;
    const packed = line.result.contract === 'SpecMatcherPack';
    for (const peer of packed ? line.input.peers : [line.input]) {
      const listing = peer.peer_listing ?? peer.subject_spec;
      if (listing?.asin !== asin) continue;
      const photo = specMatcherPeerPhoto(line.input, packed ? peer : null);
      if (photo) return photo;
    }
  }
  return null;
}

function mergedReviews(...groups) {
  const reviews = new Map();
  for (const rows of groups) {
    for (const row of rows ?? []) {
      const id = row.reviewId ?? row.review_id ?? row.id;
      if (id && !reviews.has(id)) reviews.set(id, row);
    }
  }
  return [...reviews.values()];
}

// A follow-up factory question needs the current kit and inspections only.
function sourcingFacts(args) {
  const { entry, form, candidate } = args;
  const identity = { form_id: form.form_id, spec_version: form.spec_version, spec_sha256: form.spec_sha256 };
  const verifiedSourcing = {
    ...(candidate.selection_checks?.completion_estimates
      ? { completion_estimates: candidate.selection_checks.completion_estimates }
      : { complete_set_verified: Boolean(candidate.selection_checks?.vision && candidate.selection_checks?.readback) }),
    checked_factories: candidate.selection_checks?.checked_factories ?? 0,
  };
  const cleanPhysical = { ...entry.physical_spec };
  if ((verifiedSourcing.complete_set_verified || verifiedSourcing.completion_estimates) && typeof cleanPhysical.structure === 'string' &&
      /^unverified_1688_offer_/i.test(cleanPhysical.structure)) {
    cleanPhysical.structure = form.product_family_key ?? form.form_id;
  }
  const curatorHints = entry.curator_hints ?? JSON.parse(args.claim?.curator_hints_json ?? '{}');
  const saleableSpec = {
    ...(Object.keys(curatorHints).length && { preliminary_curator_observations: curatorHints }),
    product_label: form.label,
    ...(form.summary ? { form_summary: form.summary } : {}),
    buyer_task: form.buyer_task,
    components: candidate.saleable_set_composition,
    material: form.grade_or_material,
    ...cleanPhysical,
    verified_1688_sourcing: verifiedSourcing,
  };
  const factory = factoryEvidence(args);
  return { args, identity, saleableSpec, curatorHints, factory, quotes: inspectedFactoryFacts(candidate, factory) };
}

function researchFacts(args) {
  const { entry, form, store, candidate, specBaseDir, evidenceReader } = args;
  const target = targetListing(candidate, form);
  const targetAsin = target.asin;
  const targetSku = entry.review_judge_input?.target_variant_sku ?? entry.return_cause_diagnosis_input?.target_variant_sku ?? target.sku;
  const targetTokens = entry.review_judge_input?.target_sku_tokens ?? entry.return_cause_diagnosis_input?.target_sku_tokens ?? target.tokens;
  // Use the verified search terms from the outset. Only reverse traffic depends on them.
  const main = entry.selection_evidence?.main_purchase_entry && readSelectionWorkflowLine(entry.selection_evidence.main_purchase_entry,
    'main-purchase-entry', { form, baseDir: specBaseDir, receiptLedger: store, evidenceReader });
  const mainEntries = marketTrendQueries(main?.result ?? candidate.screening);
  const raw = evidenceReader.researchContext(entry.raw_receipt_files ?? [], targetAsin, mainEntries);
  const reviewGroups = [entry.review_judge_input?.reviews, entry.return_cause_diagnosis_input?.reviews, entry.reviews];
  if (raw.targetWrittenReviews.length) reviewGroups.push(raw.targetWrittenReviews);
  const reviews = reviewGroups.some(Array.isArray) ? mergedReviews(...reviewGroups) : undefined;
  const facts = sourcingFacts(args);
  const rubric = rubricEvidence(args, raw, mainEntries);
  const sampled = normalizeReturnCauseInput({ ...facts.identity, target_variant_sku: targetSku, target_variant_asin: targetAsin,
    target_sku_tokens: targetTokens, reviews }).reviews.filter(row => row.stars !== null && row.stars <= 3 && row.text);
  return { ...facts, targetAsin, targetSku, targetTokens, reviews, raw, main, mainEntries, rubric, sampled };
}

function rubricEvidence(args, raw, mainEntries) {
  const { candidate } = args;
  const evidenceManifest = researchSources(candidate);
  for (const source of evidenceManifest) {
    if (raw.reviewPageRefs.has(source.evidence_ref)) source.review_page = true;
  }
  const evidenceRefs = evidenceManifest.map(row => row.evidence_ref);
  const pba = candidate.price_band_analysis;
  const siteEvidence = {
    demand: candidate.metrics?.purchase_demand_scale,
    category_return_rate: candidate.metrics?.low_return_preference ?? null,
    price_band_summary: pba ? {
      age_tier_counts: pba.age_tier_counts ?? null,
      keepa_dated_90d_verified: pba.keepa_dated_90d_verified ?? null,
      mainstream_count: pba.mainstream_count ?? null,
    } : null,
    keepa_multi_month_peer_history: summarizeMultiMonthKeepaForRubric(args, raw.keepaMonthlyByAsin, evidenceManifest),
  };
  const { rows: trends, ...trendCheck } = googleTrendsCheck(raw.googleTrends5y, mainEntries, evidenceManifest);
  const marketContext = {
    ...siteEvidence,
    google_trends_check: trendCheck,
    google_trends_5y: trends,
    category_demand_multi_month_history: boundRows([raw.categoryDemandHistory].filter(Boolean), evidenceManifest)[0] ?? null,
    category_report_24m_monthly: boundRows([raw.categoryReport24m].filter(Boolean), evidenceManifest)[0] ?? null,
  };
  return { evidenceManifest, evidenceRefs, siteEvidence, marketContext };
}

function researchInput(task, facts) {
  const { args, identity, saleableSpec, curatorHints, targetAsin, targetSku, targetTokens, reviews, raw, quotes } = facts;
  const { entry, form, candidate, score, profile, specBaseDir, store, evidenceReader } = args;
  if (task.startsWith('review-judge:')) {
    const item = STEP5_FIELDS[task];
    const { evidenceManifest, evidenceRefs, siteEvidence } = facts.rubric;
    if (!['supported_opportunity', 'purchase_entry_match'].includes(item)) {
      const kitEvidence = candidate.judgments?.existing_solution_fit?.evidence ?? [];
      return {
        ...entry[item + '_input'],
        target_variant_sku: targetSku,
        target_variant_asin: targetAsin,
        reviews,
        target_sku_tokens: targetTokens,
        evidence_refs: [...new Set([...kitEvidence, ...evidenceRefs])],
        rubric_anchors: qualitativeRubricAnchors(profile, item),
        candidate_spec: { ...saleableSpec, quotes_1688: quotes,
          ...(item === 'existing_solution_fit' && siteEvidence) },
        item_id: item,
        ...identity,
      };
    }
    const match = candidate.screening?.reference_price_usd;
    const pba = candidate.price_band_analysis;
    const { main, mainEntries, sampled } = facts;
    const { marketContext } = facts.rubric;
    const catalog = raw.spApiCatalogDetails;
    const calibration = candidate.sp_api_calibration;
    const grounded = item === 'supported_opportunity'
      ? {
          discovery: entry.leads ?? form.label,
          evidence_manifest: evidenceManifest,
          market: candidate.market,
          ...(raw.keywordMonthlyTrends.length ? { keyword_monthly_trends: boundRows(raw.keywordMonthlyTrends, evidenceManifest) } : {}),
          ...(raw.asinMonthlySalesTrends.length ? { asin_monthly_sales_trends: boundRows(raw.asinMonthlySalesTrends, evidenceManifest) } : {}),
          bids_summary: (candidate.bids?.entries ?? []).map(row => ({
            query: row.query,
            monthly_searches: row.volume?.value ?? null,
            period: row.volume?.period ?? null,
          })),
          newcomer_cohort_summary: candidate.newcomer_cohort
            ? {
                member_count: candidate.newcomer_cohort.members?.length ?? 0,
                benchmark: candidate.newcomer_cohort.market_reference?.scope ?? null,
                family_count: candidate.newcomer_cohort.market_reference?.families?.length ?? null,
                estimated_family_count: candidate.newcomer_cohort.market_reference?.estimated_family_count ?? null,
              }
            : null,
          pain_point_reviews_sample: sampled,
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
          ...(raw.reverseKeywordPeerTraffic.length ? { reverse_keyword_peer_traffic: boundRows(raw.reverseKeywordPeerTraffic, evidenceManifest) } : {}),
          ...(raw.keywordSearchTopPeers.length ? { search_page_top_peers: boundRows(raw.keywordSearchTopPeers, evidenceManifest) } : {}),
          matched_peers: [...primaryPricingAsins(candidate)],
          reference_asin: match?.target_variant_asin,
          price_band_peers: (pba?.mainstream_pool ?? []).slice(0, 10).map(peer => ({
            asin: peer.asin,
            title: peer.title ?? null,
            age_days: peer.age_days ?? null,
            monthly_units: peer.monthly_units ?? null,
          })),
          sp_api_catalog_summary: (catalog || calibration)
            ? {
                asin: catalog?.asin ?? calibration?.asin ?? null,
                ...(catalog && calibration?.asin && catalog.asin !== calibration.asin && { calibration_asin: calibration.asin }),
                finalist_calibration_complete: calibration?.finalist_calibration_complete === true,
                ...(catalog?.item_name ? { item_name: catalog.item_name } : {}),
                ...(catalog?.bullet_points?.length ? { bullet_points: catalog.bullet_points } : {}),
              }
            : null,
          buyer_usage_reviews_sample: sampled,
        };
    const supplied = entry[item + '_input'] ?? {};
    return {
      reviews: [],
      ...supplied,
      evidence_refs: [...new Set([...evidenceRefs, ...(supplied.evidence_refs ?? [])])],
      rubric_anchors: qualitativeRubricAnchors(profile, item),
      candidate_spec: { ...saleableSpec, ...supplied.candidate_spec, ...marketContext, ...grounded },
      item_id: item,
      ...identity,
    };
  }
  if (task === 'review-judge') {
    const { evidenceRefs, evidenceManifest, siteEvidence } = facts.rubric;
    const supplied = entry.review_judge_input ?? {};
    const period = score?.operating_periods?.find(row => row.id === score.qualification?.primary_period_id);
    const options = lightChangeOptions((period ?? score)?.diagnostics?.economics);
    return {
      ...supplied,
      item_id: 'feasible_light_differentiation',
      rubric_anchors: qualitativeRubricAnchors(profile, 'feasible_light_differentiation'),
      candidate_spec: { ...(typeof supplied.candidate_spec === 'object' && supplied.candidate_spec), ...saleableSpec,
        target_variant_asin: targetAsin, quotes_1688: quotes,
        keepa_multi_month_peer_history: siteEvidence.keepa_multi_month_peer_history,
        search_page_top_peers: boundRows(raw.keywordSearchTopPeers, evidenceManifest),
        light_change_options: options },
      evidence_refs: [...new Set([...evidenceRefs.filter(ref => !raw.reviewPageRefs.has(ref)), ...quotes.map(q => q.receipt_sha256),
        ...(reviews ?? []).map(row => row.reviewId ?? row.review_id ?? row.id).filter(Boolean)])],
      target_variant_sku: targetSku, target_variant_asin: targetAsin,
      ...(targetTokens && { target_sku_tokens: targetTokens }),
      reviews,
      ...identity,
    };
  }
  if (task === 'return-cause-diagnosis') {
    if (!entry.return_cause_diagnosis_input && !Array.isArray(reviews)) throw new Error('缺当前规格的差评取样回执。');
    const catalog = raw.spApiCatalogDetails;
    const listing = candidate.price_band_analysis?.mainstream_pool?.find(peer => peer.asin === targetAsin);
    const ref = targetAsin && candidate.keepa_peer_facts_by_asin?.[targetAsin];
    return { product_label: form.label, target_spec: saleableSpec, target_variant_sku: targetSku,
      ...(targetTokens && { target_sku_tokens: targetTokens }),
      listing_summary: { asin: targetAsin, title: catalog?.item_name ?? listing?.title ?? form.label,
        bullet_points: catalog?.bullet_points ?? [], main_image_ref: ref?.main_image_ref,
        visual_verdict: ref?.prior_visual_verdict, selling_points: entry.selling_points ?? form.summary },
      external_snippets: entry.external_snippets,
      target_variant_asin: targetAsin, ...entry.return_cause_diagnosis_input, reviews, ...identity };
  }
  if (task === 'rights-prescreen') {
    const supplied = entry.rights_prescreen_input ?? {};
    const amazon = amazonProductPhoto(entry, form, targetAsin, specBaseDir, store, evidenceReader);
    const factory = factoryViews({}, facts.factory);
    const factoryImages = factory ? resolveWorkflowImages(factory, specBaseDir, { db: store.db }).factory_1688_images : [];
    const suppliedImages = resolveWorkflowImages({ images: supplied.images ?? [] }, specBaseDir, { db: store.db }).images;
    const visuals = new Map(suppliedImages.map((uri, i) => [uri, supplied.image_sources?.[i] ?? 'supplied']));
    if (amazon) visuals.set(amazon, 'Amazon ' + targetAsin);
    for (const image of factoryImages) visuals.set(image, '1688 ' + factory.factory_offer_id);
    return { label: form.label, buyer_task: form.buyer_task, saleable_spec: saleableSpec, search_terms: entry.search_terms ?? curatorHints.search_term_hints ?? [],
      ...supplied, listings_restrictions: candidate.sp_api_calibration?.restrictions ?? supplied.listings_restrictions ?? null,
      ...(candidate.public_design_patents?.length && { design_publications: candidate.public_design_patents.map(row =>
        ({ id: row.patent_id, url: row.patent_url, status: row.legal_status_hint })) }),
      factory_material_details: quotes.map(q => ({ evidence_ref: q.receipt_sha256, ...q.material_details })),
      sensitive_freebie_flags: quotes.map(q => ({ evidence_ref: q.receipt_sha256, flags: q.sensitive_freebie_flags ?? null })),
      images: [...visuals.keys()], image_sources: [...visuals.values()], ...identity };
  }
  return factoryInquiry(facts);
}

function factoryInquiry({ args, saleableSpec, quotes }) {
  const { candidate, entry, form, score, allow_on_demand_pending } = args;
  const inspected = quotes?.map(quote => quote.material_details);
  return {
    ...(inspected && {
      vision_component_gaps: [...new Set([...inspected.flatMap(vision => vision.component_gaps ?? []),
        ...(candidate.sample_confirmation ?? [])])],
      existing_wangwang_questions: inspected.flatMap(vision => vision.wangwang_questions ?? []),
    }),
    ...entry?.factory_inquiry_input, form_id: form.form_id, spec_version: form.spec_version,
    spec_sha256: form.spec_sha256, product_label: form.label, target_spec: saleableSpec,
    qualification: score.qualification, queue: score.queue, effective_disposition: score.effective_disposition,
    screening: score.screening, sample_check_items: score.sample_check_items ?? [],
    packaging_redesign_shortlist: score.packaging_redesign_shortlist, return_cause_diagnosis: candidate.return_cause_diagnosis,
    allow_on_demand_pending: allow_on_demand_pending === true };
}

function factoryViews(source, { originals, inspection, verified }) {
  for (const quote of verified) {
    const offers = new Set(JSON.parse(quote.sku_lines_json).map(line => line.offer_id));
    if (source.factory_offer_id && !offers.has(source.factory_offer_id)) continue;
    const original = originals.find(row => row.quote_id === quote.quote_id && offers.has(row.offer_id));
    if (source.factory_offer_id && source.factory_1688_images?.length) {
      const supplement = original?.offer_id === source.factory_offer_id ? original.factory_1688_images ?? [] : [];
      return { factory_offer_id: source.factory_offer_id, factory_1688_images: [...new Set([...source.factory_1688_images, ...supplement])] };
    }
    if (!original) continue;
    if (original.factory_1688_images?.length) return { factory_offer_id: original.offer_id, factory_1688_images: original.factory_1688_images };
    const vision = inspection(original);
    if (!vision || vision.receipt_sha256 !== quote.vision_receipt_sha256 || vision.input.offer_id !== original.offer_id) continue;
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
  const views = factoryViews(source, factoryEvidence(args));
  if (!views) return { view_gap: 'factory_1688_views' };
  const input = { form_id: form.form_id, spec_version: form.spec_version, spec_sha256: form.spec_sha256,
    product_label: form.label, target_spec: source.target_spec ?? { buyer_task: form.buyer_task, components: JSON.parse(form.saleable_set_composition_json) },
    ...(source.patent_text && { patent_text: source.patent_text }),
    patent_id: id, patent_title: citation.title, patent_legal_status: citation.legal_status ?? 'unknown', patent_url: citation.url,
    ...resolveWorkflowImages(views, specBaseDir, { db: args.store.db }) };
  if (source.patent_drawing_manifest_file) {
    const file = resolve(specBaseDir, source.patent_drawing_manifest_file);
    try {
      return bindPatentDrawingManifest(input, JSON.parse(readFileSync(file, 'utf8')), file).input;
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof TypeError || error instanceof SyntaxError) return { view_gap: 'official_patent_views' };
      throw error;
    }
  }
  if (openaiHooks?.workflow?.policy?.cacheOnly === true) return { view_gap: 'official_patent_views' };
  const fetchDrawings = providers.fetchPatentDrawings ?? (openaiHooks?.workflow?.client ? fetchPublicUsDesignPatentDrawings : null);
  if (!fetchDrawings) return { view_gap: 'official_patent_views' };
  let drawing;
  try {
    drawing = args.runApi ? await args.runApi(() => fetchDrawings(id)) : await fetchDrawings(id);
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
  return { ...input, patent_url: drawing.patent_url, patent_drawing_images: drawing.data_uris,
    ...(drawing.patent_text && { patent_text: drawing.patent_text }) };
}

function researchInputs(args) {
  const inputs = new Map();
  const facts = researchFacts({ ...args, evidenceReader: args.evidenceReader ?? new CanonicalEvidenceReader(args.specBaseDir) });
  return task => {
    if (!inputs.has(task)) inputs.set(task, researchInput(task, facts));
    return inputs.get(task);
  };
}

export function expectedRubricInputShas(args, input = researchInputs(args)) {
  const tasks = ['review-judge:supported_opportunity', 'review-judge:purchase_entry_match', 'rights-prescreen'];
  const { candidate } = args;
  if (candidate.price_band_analysis?.age_tier_counts?.veteran_ge_365d > 0 &&
      Number.isFinite(candidate.metrics?.low_return_preference?.value)) tasks.push(SOLUTION_FIT_TASK);
  return new Map(tasks.map(task => [task, sha256Hex(canonicalJson(input(task)))]));
}

function synthesisInput(args, localInput) {
  const judge = localInput('review-judge');
  const solutionFit = localInput(SOLUTION_FIT_TASK);
  const returns = localInput('return-cause-diagnosis');
  const skuTokens = judge.target_sku_tokens ?? returns.target_sku_tokens;
  const inquiry = localInput('factory-inquiry-1688');
  const market = { light_change_options: judge.candidate_spec.light_change_options };
  const anchors = { feasible_light_differentiation: judge.rubric_anchors };
  const rubricInputShas = {};
  const refs = new Set(judge.candidate_spec.quotes_1688.map(quote => quote.receipt_sha256));
  for (const item of CARD_RUBRIC_ITEMS.filter(item => item !== 'feasible_light_differentiation')) {
    const rubric = localInput('review-judge:' + item);
    anchors[item] = rubric.rubric_anchors;
    rubricInputShas[item] = sha256Hex(canonicalJson(rubric));
    for (const ref of rubric.evidence_refs) refs.add(ref);
    if (!['supported_opportunity', 'purchase_entry_match'].includes(item)) continue;
    for (const [key, value] of Object.entries(rubric.candidate_spec)) {
      if (!Object.hasOwn(inquiry.target_spec, key) && !['pain_point_reviews_sample','buyer_usage_reviews_sample'].includes(key)) market[key] = value;
    }
  }
  const reviews = mergedReviews(judge.reviews, returns.reviews, args.entry.reviews);
  const quotes = solutionFit.candidate_spec.quotes_1688;
  return freezeWorkflowTaskContext(SYNTHESIS, { form_id: args.form.form_id, spec_version: args.form.spec_version, spec_sha256: args.form.spec_sha256,
    product_label: args.form.label, target_spec: inquiry.target_spec, target_variant_sku: judge.target_variant_sku,
    ...(skuTokens == null ? {} : { target_sku_tokens: skuTokens }),
    target_variant_asin: judge.target_variant_asin ?? returns.target_variant_asin, reviews,
    listing_summary: returns.listing_summary, external_snippets: returns.external_snippets,
    total_review_count: returns.total_review_count ?? returns.reviews_count, review_count_only: returns.review_count_only,
    rubric_anchors: anchors, rubric_input_shas: rubricInputShas, evidence_refs: [...refs], market_evidence: market, quotes_1688: quotes,
    existing_solution_fit_context: { evidence_refs: solutionFit.evidence_refs, candidate_spec: solutionFit.candidate_spec },
    inquiry_context: { sample_check_items: inquiry.sample_check_items, vision_component_gaps: inquiry.vision_component_gaps,
      existing_wangwang_questions: inquiry.existing_wangwang_questions,
      packaging_redesign_shortlist: inquiry.packaging_redesign_shortlist, borderline_overshoot_mm: inquiry.borderline_overshoot_mm,
      package_compression_triggered: resolvePackageCompressionTriggered(inquiry) } });
}

async function runCardResearchTasks(args) {
  args = { ...args, evidenceReader: args.evidenceReader ?? new CanonicalEvidenceReader(args.specBaseDir) };
  const { form, store, entry, specBaseDir, providers, openaiHooks, claim, journal, reassess } = args;
  const sources = new Set(args.candidate.evidence.filter(row => row.receipt_sha256)
    .flatMap(row => [row.id, row.source, row.receipt_sha256]));
  const localInput = researchInputs(args);
  const expectedInputShas = expectedRubricInputShas(args, localInput);
  const context = ({ candidate = args.candidate, score = args.score } = {}) => ({
    store, evidenceReader: args.evidenceReader, sources, candidate, publicDesignPatents: candidate.public_design_patents,
    currentScore: score ?? null, expectedInputShas,
  });
  const load = (packets, state) => readCardStep5Receipts(packets, form, specBaseDir, context(state));
  const hook = openaiHooks?.workflow ?? {};
  const ledger = hook.policy?.ledger ?? hook.client?.ledger;
  const recovery = new Map();
  const runModel = args.runModel ?? (work => work());
  const dispatch = (task, input, attemptId = recovery.get(task)) => runModel(async () => {
    if (referencesAnotherListing(input, form)) throw new Error('调查资料与目标子体不符，请核对评论和商品图。');
    const nativeTask = task.split(':')[0];
    const policy = { ...hook.policy, selectionBatchId: journal.batchId, selectionReservoirId: claim?.reservoir_id, selectionTask: task,
      ...(attemptId && { recoveryAttemptId: attemptId }) };
    journal.beforeDispatch();
    let packet;
    if (providers.workflowTask && !(hook.client && policy.cacheOnly === true)) {
      packet = await providers.workflowTask({ task: nativeTask, input, options: hook.requestOptions, policy, claim, form });
      checkPaidOutcome(packet?.receipt ?? packet);
    } else {
      const receipt = await runOptionalTerraWorkflowTask(nativeTask, input, { ...hook, policy });
      checkPaidOutcome(receipt);
      if (policy.cacheOnly === true && receipt.execution_status === 'pending_evidence') return;
      if (receipt.status !== 'ready') throw Object.assign(new Error(task + '：' + receipt.reason),
        { code: receipt.error_code, attempt_id: receipt.attempt_id });
      packet = { input, options: hook.requestOptions, account_scope: receipt.account_scope,
        receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
    }
    if (!packet) throw new Error(task + ' 缺少执行回执。');
    const result = task === 'patent-visual-compare' ? { patents: [packet] } : { [task]: packet };
    bindResearchReceipts(result, form, specBaseDir, context());
  });
  const facts = load(entry.step5_receipts);
  let local = facts.missing.filter(task => LOCAL_STEP5_TASKS.includes(task));
  if (local.includes('review-judge:supported_opportunity') &&
      localInput('review-judge:supported_opportunity').candidate_spec.google_trends_check.status === 'missing') {
    throw new Error('缺当前主词五年 Google Trends WEB 和 SHOPPING 实查原件。');
  }
  if (store._hasTable('openai_request_ledger')) {
    const attempts = store.db.prepare(`SELECT a.task, a.attempt_id FROM selection_card_attempts a
      JOIN openai_request_ledger paid USING(attempt_id) JOIN reservoir_items r USING(reservoir_id)
      WHERE (a.reservoir_id=? OR (r.form_id=? AND r.target_spec_version=? AND r.inspected_spec_sha256=?))
        AND paid.status IN ('in_progress','pending_recovery')`).all(claim?.reservoir_id ?? null, form.form_id, form.spec_version, form.spec_sha256);
    for (const row of attempts) {
      if (LOCAL_STEP5_TASKS.includes(row.task) || row.task === SYNTHESIS) recovery.set(row.task, row.attempt_id);
    }
  }
  let legacyInFlight = [...recovery.keys()].some(task => task !== SYNTHESIS);
  // Standalone and Batch receipts can predate selection_card_attempts. Give
  // their exact original request IDs first claim on recovery or free replay.
  if (local.length >= 2 && ledger && !recovery.size) {
    const accountScope = hook.policy?.accountScope ?? hook.policy?.account_scope ?? hook.client?.defaultAccountScope;
    for (const task of local) {
      const input = localInput(task);
      if (task === 'factory-inquiry-1688' && !resolveFactoryInquiryEligibility(input).eligible) continue;
      const { prior, batchMatch } = findWorkflowAttempt({ ledger, accountScope,
        ...prepareWorkflowTaskRequest(task.split(':')[0], input, hook.requestOptions) });
      if (prior?.status === 'completed') await dispatch(task, input, batchMatch ? null : prior.attempt_id);
      if (['in_progress','pending_recovery'].includes(prior?.status)) legacyInFlight = true;
    }
    local = load(null).missing.filter(task => LOCAL_STEP5_TASKS.includes(task));
  }
  const useSynthesis = local.length > 0 && (recovery.has(SYNTHESIS) ||
    (['review-judge', 'return-cause-diagnosis', 'factory-inquiry-1688'].every(task => local.includes(task)) && !legacyInFlight));
  const viewGaps = new Set();
  const compare = async missingPatents => {
    for (const [id, citation] of missingPatents) {
      journal.beforeDispatch();
      const input = await patentInput(id, citation, args);
      if (input.view_gap) {
        viewGaps.add(input.view_gap);
        continue;
      }
      await dispatch('patent-visual-compare', input);
      const current = reassess();
      if (['excluded','deferred'].includes(current.score.queue) || current.candidate.judgments?.specific_design_rights?.proven_conflict) return;
    }
  };
  const tasks = useSynthesis ? [dispatch(SYNTHESIS, synthesisInput(args, localInput))] :
    local.filter(task => task !== 'factory-inquiry-1688').map(async task => dispatch(task, localInput(task)));
  // Decide relevance before starting paid comparisons. An uncertain design stays in scope.
  if (facts.missing.includes('rights-prescreen')) tasks.push((async () => {
    await dispatch('rights-prescreen', localInput('rights-prescreen'));
    const current = reassess();
    if (!['excluded','deferred'].includes(current.score.queue)) await compare(load(null, current).missingPatents);
  })());
  else tasks.push(compare(facts.missingPatents));
  const settled = await Promise.allSettled(tasks);
  const current = reassess();
  if (['excluded', 'deferred'].includes(current.score.queue) || current.candidate.judgments?.specific_design_rights?.proven_conflict) return {};
  const failure = settled.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  if (viewGaps.size) return { patent_view_gaps: [...viewGaps] };
  const read = load(null, current);
  if (read.missing.includes('factory-inquiry-1688')) {
    const input = factoryInquiry(sourcingFacts({ ...args, ...current }));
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
  const input = factoryInquiry({ args: { entry, form, candidate, score, allow_on_demand_pending: true }, saleableSpec });
  const received = await runOptionalFactoryInquiryChecklist(input, inquiryHook);
  if (received.status !== 'ready') {
    candidate.step5_research.execution_status = received.execution_status;
    candidate.step5_research.reason = received.reason;
    return null;
  }
  return { 'factory-inquiry-1688': { input, options: inquiryHook.requestOptions, account_scope: received.account_scope,
    receipt: received, receipt_sha256: sha256Hex(canonicalJson(received)) } };
}

export function createSelectionExecutors({ store, providers = {}, journal, testHooks, receiptStoreDir, serviceTier, openaiHooks, profile, specBaseDir, runModel, apiConcurrency }) {
  const foreground = createForegroundProviders({ store, providers, journal, openaiHooks, serviceTier, receiptStoreDir, specBaseDir, runModel, apiConcurrency });
  const lookupFor = (claim, runTransport = (_provider, work) => work()) => spec => {
    const request = { ...spec, batch_id: journal.batchId, reservoir_id: claim?.reservoir_id, form_id: claim?.form_id ?? spec.form_id };
    const transport = providers.supports && !providers.supports(request.provider, request.tool_name) ? undefined : providers.callTool;
    if (providers.providerLookup) return runTransport(request.provider, () => providers.providerLookup(request));
    return executeProviderLookup(store, request, transport && ((...args) => runTransport(request.provider, () => transport(...args))));
  };
  const workflow = openaiHooks?.workflow;
  const enabled = providers.workflowTask || workflow?.enabled === true || (workflow?.client && workflow.policy?.cacheOnly === true);
  const executeTasks = enabled ? args => runCardResearchTasks({ runModel, ...args, journal, store, providers, openaiHooks, profile }) : null;
  const reviewOptions = openaiHooks?.gate4;
  const reviewCard = reviewOptions?.enabled ? async ({ form, candidate, entry, specBaseDir, evidenceReader }) => {
    const provided = entry.evidence_review_packet ?? entry.evidence_review_packet_file;
    const receiptDir = receiptStoreDir ?? reviewOptions.receiptStoreDir ?? reviewOptions.receiptDir ??
      resolve(testHooks?.mockCodexExecutor ? specBaseDir : '.local/receipts', 'codex-evidence-review');
    const built = provided ? null : buildCardReviewPacket({ form, candidate, entry, store, specBaseDir, receiptDir, evidenceReader,
      observationWindow: journal?.observationWindow?.() });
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
  const steps = { plan: 'DiscoveryWavePlanner', curate: 'ReservoirCurator', gate0: 'Stage1Decisions', collect: 'channel_intake', wave: 'wave_sources' };
  const idempotentSteps = new Set(Object.entries(steps).filter(([key]) => !providers[key] &&
    (!providers.workflowTask || ['wave','collect'].includes(key))).map(([, step]) => step));
  const marketObserver = providers.observe ?? foreground.observe;
  if (providers.investigate && !providers.observe && !providers.callTool && !providers.providerLookup) delete foreground.observe;
  return { providers: { ...foreground, ...providers, idempotentSteps }, marketObserver, nativeObserve: !providers.observe && Boolean(foreground.observe),
    marketJudgeAvailable: Boolean(enabled || providers.marketObservationJudge),
    lookupFor, executeTasks, reviewCard };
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
  const readback = sku.vision?.dimension_weight_findings ?? sku.factory_readback;
  const reported = axes.map(axis => readback?.['pkg_' + axis + '_mm']).sort((a, b) => b - a);
  const quotedInches = axes.map(axis => sku.package?.[axis + '_in']).sort((a, b) => b - a);
  const box = triples.find(sides => sides.every((mm, i) => mm === reported[i]) ||
    sides.every((mm, i) => Number((mm / 25.4).toFixed(4)) === quotedInches[i]));
  return box && triples.some(bare => bare.some((mm, i) => mm > box[i]));
}

function factoryCartonFindings(review, packet) {
  const findings = review.subjects.filter(subject => gate4SubjectAction(subject) === 'recompute');
  if (!findings.length || review.subjects.some(subject => subject.disposition === 'excluded') ||
      findings.some(finding => finding.disposition !== 'pending' || finding.finding_kind !== 'wrong_dimensions')) return null;

  const screenshots = (packet.evidence ?? []).filter(row => row.source_ref.startsWith('1688 screenshot '));
  let quoteId;
  function citedCarton(ids) {
    const cited = screenshots.filter(row => ids.includes(row.evidence_id));
    if (!cited.length) return null;
    let sku;
    for (const row of cited) {
      try { sku = JSON.parse(row.summary); } catch { return null; }
      if (!sku?.quote_id || (quoteId && quoteId !== sku.quote_id)) return null;
      quoteId = sku.quote_id;
    }
    return sku;
  }
  // Older signed reviews express the same carton conflict on the candidate rather than on each peer.
  const conflicts = review.contradictions ?? [];
  const covered = new Set();
  const relevant = new Set([packet.candidate.subject_id, ...findings.map(row => row.subject_id)]);
  const allCartonOnly = findings.every(finding => finding.criterion_ids.includes('outer_carton_only'));
  for (const conflict of conflicts) {
    const sku = citedCarton(conflict.evidence_ids);
    const candidateCarton = allCartonOnly && conflict.subject_ids.every(id => id === packet.candidate.subject_id);
    if (!sku || !conflict.subject_ids.every(id => relevant.has(id)) || !conflict.criterion_ids.includes('wrong_dimensions') ||
        !conflict.criterion_ids.every(id => ['wrong_dimensions', 'incorrect_price_or_margin', 'outer_carton_only'].includes(id)) ||
        (!candidateCarton && !conflict.criterion_ids.includes('outer_carton_only') && !describesCartonConflict(conflict.disagreement, sku))) return null;
    for (const id of conflict.subject_ids) covered.add(id);
  }
  for (const finding of findings) {
    if (!citedCarton(finding.evidence_ids) || (!finding.criterion_ids.includes('outer_carton_only') &&
        !covered.has(packet.candidate.subject_id) && !covered.has(finding.subject_id))) return null;
  }
  return { subjects: new Set(findings), quoteId };
}

function passesWithVerifiedPackage(candidate, quoteId, { score, profile }) {
  if (!candidate.selection_checks?.price_band || candidate.selection_hold ||
      !candidate.sp_api_calibration?.finalist_calibration_complete) return false;
  const periods = collectPrimaryContainersForChecks(candidate);
  const scored = score ?? (profile && scoreCandidate(candidate, profile));
  return periods.length > 0 && periods.every(({ container_id, scenarios }) => {
    const period = scored?.operating_periods?.find(row => row.id === container_id) ?? scored;
    const margins = period?.diagnostics?.economics?.margin_range;
    const quoted = scenarios.filter(sc => sc.quote_id === quoteId);
    return quoted.length > 0 && quoted.every(sc =>
      ['sp_api_catalog', 'matched_peer', 'matched_peer_median', 'owner_confirmed_sample'].includes(sc.package_source)) &&
      meetsMarginFloor(margins);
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
  const carton = factoryCartonFindings(checked.review, prior.packet);
  return checked.review.subjects.filter(subject => gate4SubjectAction(subject) === 'recompute' &&
    !carton?.subjects.has(subject) && subject.finding_kind !== 'incorrect_price_or_margin').map(subject => reviewRuling(subject, checked.review_id));
}

export function applyCardReview(candidate, receipt, packet, attachmentDigests, options) {
  const checked = verifiedCardReview({ ...candidate }, receipt, packet, attachmentDigests, options);
  const subjects = checked.review.subjects;
  const reviewedKeys = new Set(subjects.map(subject => normalizeComparabilityTargetKey(subject.subject_id)));
  for (const asin of primaryPricingAsins(candidate)) {
    if (!reviewedKeys.has(asin)) throw new Error('Gate-4 终审未覆盖当前定价对标 ASIN ' + asin);
  }
  if (!matchesReviewedEconomics(candidate, packet.economics_sha256, options)) {
    throw Object.assign(new Error('Gate-4 终审回执与当前报价、成本及毛利场景不符，需按当前原件复核。'), { code: 'STALE_ECONOMICS_REVIEW' });
  }
  candidate.evidence_review = checked;
  const carton = factoryCartonFindings(checked.review, packet);
  const samples = carton && !gate4CorrectedOriginals(options.entry, candidate, receipt.corrections) &&
    passesWithVerifiedPackage(candidate, carton.quoteId, options) ? carton.subjects : new Set();
  candidate.gate4_sample_confirmation_items = subjects
    .filter(subject => samples.has(subject) || gate4SubjectAction(subject) === 'sample_confirmation')
    .map(subject => ({ subject_id: subject.subject_id, evidence: subject.evidence_ids,
      ...(samples.has(subject) ? { finding_kind: 'sample_confirmation', quote_id: carton.quoteId, receipt_sha256: checked.receipt_sha256 } : {}),
      reason: samples.has(subject) ? '待拿样实测外盒三边和毛重。' + subject.reason : subject.reason }));
  const findings = gate4RecalculationFindings(candidate);
  // A disputed price or margin holds the card. Removing its ASIN would change the
  // comparison band on replay even when the corrected receipt gives identical costs.
  const physicalFindings = findings.filter(subject => subject.finding_kind !== 'incorrect_price_or_margin');
  const updated = physicalFindings.length
    ? applyPeerComparabilityRulings(candidate, physicalFindings.map(subject => reviewRuling(subject, checked.review_id)),
      { currentSpecSha: candidate.spec_sha256, currentSpecVersion: candidate.spec_version })
    : candidate;
  if (findings.length) updated.selection_hold = 'pending_evidence';
  return { candidate: updated, reviewId: checked.review_id, receiptSha: checked.receipt_sha256 };
}
