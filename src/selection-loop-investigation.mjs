import { BUSINESS_THRESHOLDS, gate4SubjectAction } from './business-thresholds.mjs';
import { CanonicalEvidenceReader } from './canonical-evidence-reader.mjs';
import { readOfferRankReceipt } from './adapters/task-receipt.mjs';
import { reservoirPhysicalIdentity, sameSpecification, specificationSha256 } from './candidate-specification.mjs';
import { prepareLiveBatch } from './live-assembly.mjs';
import { scoreCandidate } from './scoring.mjs';
import { applyCardReview, dispatchMissingCardStep5, gate4CorrectedOriginals, gate4RecalculationFindings, historicalPhysicalRulings } from './selection-review.mjs';
import { readDirectoryCard, readHandoff } from './selection-loop-intake.mjs';
import { rebaseCardEvidence } from './selection-artifacts.mjs';
import { factorySearchState } from './sourcing-factories.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';
import { readSelectionWorkflowLine } from './selection-evidence.mjs';
import { SelectionRunJournal } from './selection-loop-journal.mjs';
import { applyPeerComparabilityRulings, normalizeComparabilityTargetKey, scenarioAsins } from './peer-comparability-rulings.mjs';
import { matchesReviewedEconomics } from './card-review-packet.mjs';
import { selectionWaitReason } from './selection-holds.mjs';

export function mergeCardObservation(entry, incoming, { replaceLeafRanking = false } = {}) {
  if (!entry) return incoming;
  const next = { ...entry, ...incoming };
  for (const key of ['selection_evidence','demand_pages','step5_receipts','raw_receipt_dirs']) {
    if (incoming[key] && typeof incoming[key] === 'object') next[key] = { ...entry[key], ...incoming[key] };
  }
  const collections = ['raw_receipt_files', 'discovery_source_receipts', 'quotes_1688'];
  if (!replaceLeafRanking) collections.push('q31_page_files', 'q31_companion_files');
  for (const key of collections) {
    if (!incoming[key]) continue;
    const values = new Map();
    for (const value of [...(entry[key] ?? []), ...incoming[key]]) {
      values.set(value?.quote_id ?? value?.attempt_id ?? value, value);
    }
    next[key] = [...values.values()];
  }
  if (incoming.demand_pages?.page_files) {
    next.demand_pages.page_files = [...new Set([...(entry.demand_pages?.page_files ?? []), ...incoming.demand_pages.page_files])];
  }
  return next;
}

function mergeNextFactory(entry, incoming) {
  // Collectors may return a whole card. This observation updates sourcing;
  // the calibrated fee and any signed review already belong to the saved card.
  const sourcing = {};
  for (const field of ['quotes_1688', 'raw_receipt_files', 'sourcing_search_receipt', 'offer_rank_receipt',
    'offer_rank_receipt_file', 'search_offer_rank_receipt', 'search_offer_rank_receipt_file']) {
    if (incoming[field] != null) sourcing[field] = incoming[field];
  }
  return mergeCardObservation(entry, sourcing);
}

function selectedPeriod(score) {
  return (
    score.operating_periods?.find(
      p => p.id === (score.qualification?.primary_period_id ?? score.qualification?.display_period_id),
    ) ?? score
  );
}

function needsNextFactory({ margins, factories, score, quotes }) {
  if (!factories.needs_another_before_cost_kill || score.effective_disposition === 'private_mold_reserved') return false;
  const attemptedWithoutCompleteQuote = quotes.length > 0 && factories.checked_factory_quotes_count === 0;
  return (attemptedWithoutCompleteQuote || margins?.[0] < BUSINESS_THRESHOLDS.pre_ad_margin_floor) &&
    !selectedPeriod(score).screening?.conditions?.some(condition =>
      condition.id !== 'margin' && ['fail', 'defer'].includes(condition.status));
}

function makePrepared(entry, context) {
  const history = entry.gate4_history ?? [];
  const rulings = [];
  const formId = entry.candidate?.id ?? entry.id ?? entry.form?.form_id ?? null;
  const storedForm = formId ? context.store.getCandidateForm(formId) : null;
  const preExcludedAsins = new Set(entry.excluded_peer_asins ?? []);
  if (history.length && formId) {
    const preSpecSha = storedForm?.spec_sha256 ?? (entry.form ? specificationSha256(entry.form) : entry.candidate?.spec_sha256 ?? null);
    const preSpecVer = storedForm?.spec_version ?? entry.form?.spec_version ?? entry.candidate?.spec_version ?? 1;
    if (preSpecSha) {
      const preIdentity = { id: formId, spec_version: preSpecVer, spec_sha256: preSpecSha };
      for (const prior of history) {
        for (const ruling of historicalPhysicalRulings(preIdentity, prior, context)) {
          if (ruling.status === 'confirmed_excluded' || ruling.status === 'pending_evidence') {
            const targetKey = normalizeComparabilityTargetKey(ruling.subject_id);
            if (targetKey && /^[A-Z0-9]{10}$/.test(targetKey)) preExcludedAsins.add(targetKey);
          }
        }
      }
    }
  }
  let entryForBatch = entry;
  if (preExcludedAsins.size > 0) {
    entryForBatch = structuredClone(entry);
    entryForBatch.excluded_peer_asins = [...preExcludedAsins];
    const candTarget = entryForBatch.candidate ?? entryForBatch;
    const refObj = candTarget.screening?.reference_price_usd;
    const refAsin = normalizeComparabilityTargetKey(refObj?.target_variant_asin);
    if (refAsin && preExcludedAsins.has(refAsin)) {
      candTarget.screening.reference_price_usd = { unit: 'USD', value: null };
    }
    const notExcludedScenario = sc => !scenarioAsins(sc).some(a => preExcludedAsins.has(a));
    for (const container of [entryForBatch, entryForBatch.evergreen_2027, candTarget.economics, ...(candTarget.economics?.operating_periods ?? [])]) {
      if (!container || typeof container !== 'object') continue;
      for (const key of ['scenario_builders', 'scenarios', 'off_peak_scenarios', 'stress_scenarios']) {
        if (Array.isArray(container[key])) {
          container[key] = container[key].filter(notExcludedScenario);
        }
      }
    }
  }
  const prepared = prepareLiveBatch({
    ...context,
    deferReview: true,
    readGate4FeeAmendments(form) {
      const identity = { id: form.form_id, spec_version: form.spec_version, spec_sha256: form.spec_sha256 };
      const amendments = [];
      for (const prior of history) {
        rulings.push(...historicalPhysicalRulings(identity, prior, context));
        if (prior.fee_amendment && prior.envelope.review.subjects.some(subject =>
          subject.finding_kind === 'incorrect_price_or_margin' && gate4SubjectAction(subject) === 'recompute')) {
          amendments.push(prior.fee_amendment);
        }
      }
      return amendments;
    },
    spec: {
      candidates: [entryForBatch],
      discovery_source_receipts: entry.discovery_source_receipts ?? [],
      raw_receipt_files: entry.raw_receipt_files ?? [],
      reviews: entry.gate4_history?.length ? undefined : context.manifest.reviews,
      review_packets: entry.gate4_history?.length ? undefined : context.manifest.review_packets,
      as_of_date: context.asOfDate,
      batch_started_at: context.journal.startedAt,
      batch_completed_at: context.journal.completedAt ?? context.store._now(),
      allow_cross_day_advance: context.journal.completedAt == null,
    },
  });
  if (rulings.length) {
    const apply = candidate => (prepared.boundBatch.candidates[0] = applyPeerComparabilityRulings(candidate, rulings));
    const refresh = prepared.refreshResearch;
    prepared.refreshResearch = entry => apply(refresh(entry));
    apply(prepared.boundBatch.candidates[0]);
  }
  return prepared;
}

function validateClaimEntry(entry, claim) {
  const formId = entry.candidate?.id ?? entry.id ?? entry.form?.form_id;
  if (!formId || (claim.form_id && claim.form_id !== formId) || (entry.form && entry.form.form_id !== formId)) {
    throw new Error('The investigated form must identify the claimed reservoir item.');
  }
  const physical = entry.physical_spec ?? entry.form?.physical_spec;
  if (claim.physical_spec_json !== '{}' && (!claim.form_id || physical) &&
      reservoirPhysicalIdentity(physical) !== claim.physical_spec_json) {
    throw new Error('实查物理规格与蓄水池记录不符。');
  }
  const links = JSON.parse(claim.merge_provenance_json);
  if (links.some(hit => hit.proposed_form_id && hit.proposed_form_id !== formId)) {
    throw new Error('实查卡与入池线索指定的 form_id 不符。');
  }
  return { formId, links };
}

function decidedForm(entry, claim, { store, journal, asOfDate }, saved) {
  const { formId, links } = validateClaimEntry(entry ?? { id: claim.form_id }, claim);
  const form = store.getCandidateForm(formId);
  if (!form || (entry?.force_form_update && entry.form && specificationSha256(entry.form) !== form.spec_sha256)) return null;
  if (entry?.form?.spec_sha256 && !sameSpecification(form, entry.form.spec_version, entry.form.spec_sha256)) return null;
  if (links.some(hit => hit.proposed_spec_version != null && hit.proposed_spec_version !== form.spec_version)) {
    throw new Error('实查规格版本与入池线索不符。');
  }
  if (entry) {
    const cardDay = journal.observationWindow().cardAsOfDate(entry, asOfDate);
    if (!journal.bindFirstForm(claim, form, cardDay)) {
      claim.card_as_of_date = cardDay;
      return form;
    }
  }
  const owner = store.getCalibrationTrackingForForm(formId, form.spec_version);
  const reserved = ['keep', 'sample_check'].includes(owner?.owner_decision) || owner?.owner_decision_source === 'script_demo_excluded';
  if (!reserved) {
    if (claim.recheck_requested) return null;
    const presented = store.db.prepare(`SELECT 1 FROM candidate_presentations
      WHERE form_id=? AND spec_version=? AND delivery_kind='report_verified'`).get(formId, form.spec_version);
    const sealed = store.db.prepare(`SELECT 1 FROM reservoir_items r JOIN selection_run_cards c
      ON c.reservoir_id=r.reservoir_id AND c.batch_id=r.claim_batch_id
      WHERE r.form_id=? AND r.target_spec_version=? AND r.inspected_spec_sha256=? AND c.next_action='sealed'
        AND c.disposition IN ('hard_excluded','deferred','private_mold_reserved')`).get(formId, form.spec_version, form.spec_sha256);
    // A low first quote can temporarily reject the gate of a card still in progress.
    // Only a newly identified specification inherits that stored gate as a prior decision.
    const priorDecision = (!saved?.entry_json || saved.next_action === 'investigate') &&
      store.reservoir.specificationDecisionReason(form);
    if (!presented && !sealed && !priorDecision && owner?.owner_decision_source !== 'owner_confirmed' &&
        owner?.system_verdict !== 'private_mold_reserved' && !store.reservoir.isProductPermanentlyExcluded(formId)) return null;
  }
  return form;
}

function earlyObservation(entry, claim, context) {
  if (entry.raw_receipt_files?.length || entry.demand_pages?.page_files?.length ||
      entry.q31_page_file || entry.q31_page_files?.length) return null;
  const { formId, links } = validateClaimEntry(entry, claim);
  const form = entry.form ? context.store.upsertCandidateForm(entry.form, { preserveExisting: true }).form :
    context.store.getCandidateForm(formId);
  if (!form || links.some(hit => hit.proposed_spec_version != null && hit.proposed_spec_version !== form.spec_version)) {
    throw new Error('定型实查需要同一线索的物理规格。');
  }
  const cardDay = context.journal.observationWindow().cardAsOfDate(entry, context.asOfDate);
  context.journal.bindForm(claim, form, cardDay);
  const main = readSelectionWorkflowLine(entry.selection_evidence?.main_purchase_entry, 'main-purchase-entry',
    { form, baseDir: context.specBaseDir, receiptLedger: context.store });
  return main ? 'pagination' : 'main_entry';
}

function nextMarketObservation(observed, marketJudgeAvailable = false, categoryLookupAvailable = false) {
  if (['excluded','deferred'].includes(observed.score.queue) || observed.score.effective_disposition === 'private_mold_reserved') return null;
  const checks = observed.candidate.selection_checks ?? {};
  const missingStep = ['main_entry','pagination','visual_peers'].find(step => !checks[step]) ??
    (!checks.price_band && !checks.keepa_peers_observed ? 'price_band' : null);
  const history = Object.values(observed.candidate.keepa_peer_facts_by_asin ?? {});
  const priceWatch = history.some(peer => peer.is_brief_tail_dip || peer.sustained_drop_or_clearance_watch ||
    peer.latest_coupon_fraction > 0 || peer.window_90d?.high_usd > peer.window_90d?.low_usd ||
    peer.price_plateaus_90d?.length > 1 || peer.window_90d_price_delta?.length > 0);
  const analysis = observed.candidate.price_band_analysis;
  const needsMarketJudge = marketJudgeAvailable && !observed.candidate.market_observation && history.length > 0 &&
    ((!observed.entry.candidate && observed.entry.curator_hints) || observed.entry.market_observation_input ||
      priceWatch || analysis?.observed_out_of_band_peers?.length || analysis?.spiral_watch?.length);
  if (missingStep) return missingStep;
  if (needsMarketJudge) return 'price_band';
  if (!checks.price_band) return null;
  const proof = observed.prepared.selectionById.get(observed.form.form_id);
  if (categoryLookupAvailable && proof?.leafPath.length && !proof.categoryReturn) return 'category_return';
  if (observed.entry.quotes_1688?.some(quote => quote.vision_input && !quote.vision_receipt)) return 'inspect_factory_images';
  return !observed.quotes.length ? observed.candidate.sourcing_search_action ?? 'first_factory' : null;
}

function archiveGate4Review(entry, archive) {
  const { gate4_receipt, evidence_review_packet, evidence_review_packet_file, evidence_review_attachment_files,
    gate4_history = [], ...source } = entry;
  const history = gate4_history.some(prior => prior.envelope.receipt_sha256 === archive.envelope.receipt_sha256)
    ? gate4_history : [...gate4_history, archive];
  return { ...source, gate4_history: history };
}

function inspectEvidence(entry, claim, context) {
  const { formId, links } = validateClaimEntry(entry, claim);
  const window = context.journal.observationWindow();
  const cardDay = window.cardAsOfDate(entry, context.asOfDate);
  const existingStep5 = entry.step5_receipts ?? context.manifest.step5_receipts?.[formId];
  const prepare = source => makePrepared({ ...source, step5_receipts: existingStep5 }, { ...context, asOfDate: cardDay });
  let prepared = prepare(entry);
  if (prepared.boundBatch.candidates[0].evidence_review?.execution_status === 'stale_economics') {
    const manifest = entry.gate4_history?.length ? {} : context.manifest;
    const receipt = entry.gate4_receipt ?? manifest.reviews?.[formId];
    const packet = entry.evidence_review_packet ?? manifest.review_packets?.[formId] ?? entry.evidence_review_packet_file;
    if (receipt && packet) {
      const prior = readHandoff(receipt, context.specBaseDir, 'Gate-4 已签回执');
      entry = archiveGate4Review(entry, { envelope: prior.envelope ?? prior,
        packet: readHandoff(packet, context.specBaseDir, 'Gate-4 原证据包'),
        attachment_files: entry.evidence_review_attachment_files ?? [],
        attachment_sha256s: prepared.attachmentShasByCandidateId.get(formId) ?? [] });
      prepared = prepare(entry);
    }
  }
  const form = context.store.getCandidateForm(formId);
  if (links.some(hit => hit.proposed_spec_version != null && hit.proposed_spec_version !== form.spec_version)) {
    throw new Error('实查规格版本与入池线索不符。');
  }
  context.journal.bindForm(claim, form, cardDay);
  const candidate = prepared.boundBatch.candidates[0];
  candidate.card_as_of_date = cardDay;
  const score = scoreCandidate(candidate, context.profile);
  const margins = selectedPeriod(score).diagnostics?.economics?.margin_range;
  const quotes = context.store
    .getQuotesForForm(formId)
    .filter(q => q.spec_version === form.spec_version && window.containsObservation(q.observed_at, cardDay));
  const factories = factorySearchState(
    quotes,
    form,
    readOfferRankReceipt(entry, context.specBaseDir),
    cardDay,
  );
  return { entry, prepared, form, candidate, score, margins, factories, quotes };
}

function canEnterStep5(candidate) {
  if (!candidate.sp_api_calibration?.finalist_calibration_complete) return false;
  if (!candidate.selection_hold) return true;
  const checks = candidate.selection_checks ?? {};
  return candidate.selection_hold === 'pending_evidence' &&
    Boolean(candidate.step5_research?.missing_tasks?.includes('patent-visual-compare')) &&
    Boolean(
      checks.main_entry &&
      checks.pagination &&
      checks.visual_peers &&
      checks.price_band &&
      candidate.sp_api_calibration?.finalist_calibration_complete,
    );
}

function nextCardAction(observed, marketJudgeAvailable = false) {
  const { candidate, score, margins, factories } = observed;
  const market = nextMarketObservation(observed, marketJudgeAvailable);
  if (market) return market;
  if (needsNextFactory(observed)) return 'next_complete_factory';
  if (['excluded','deferred'].includes(score.queue) || score.effective_disposition === 'private_mold_reserved') return 'sealed';
  if (selectionWaitReason(null, candidate) === 'wait_total_rating_count' && !score.qualification.counts_toward_target) return 'total_rating_count';
  const sourced = factories.checked_factory_quotes_count > 0 && margins?.[0] >= BUSINESS_THRESHOLDS.pre_ad_margin_floor;
  if (sourced && candidate.selection_checks?.price_band && !candidate.sp_api_calibration?.finalist_calibration_complete) return 'sp_api_finalist';
  if (sourced && canEnterStep5(candidate) && candidate.step5_research.missing_tasks.length) return 'Step5';
  if (score.qualification.counts_toward_target && !candidate.evidence_review?.validated_envelope) return 'Gate4';
  return 'sealed';
}

function advanceRecordedObservation(claim, observed, options, submittedReview) {
  const { score, form, prepared, candidate, factories, margins, entry } = observed;
  const { journal, specBaseDir } = options;
  const floor = BUSINESS_THRESHOLDS.pre_ad_margin_floor;
  const checked = candidate.evidence_review;
  const review = checked?.validated_envelope ? { candidate, reviewId: checked.review_id, receiptSha: checked.receipt_sha256 } : null;
  if (review && (gate4RecalculationFindings(candidate).length || reviewNeedsFactoryViews(candidate))) {
    const reviewed = { receipt: submittedReview ?? readHandoff(entry.gate4_receipt, specBaseDir, 'Gate-4 已签回执'),
      packet: readHandoff(entry.evidence_review_packet ?? entry.evidence_review_packet_file, specBaseDir, 'Gate-4 当前证据包'),
      attachments: prepared.attachmentShasByCandidateId.get(form.form_id) ?? [] };
    const routed = routeGate4Finding({ reviewed, review, claim, observed, options });
    if (routed.continueForeground) return routed.nextAction;
    if (routed.waitReason) {
      journal.waitCard({ claim, stepId: routed.nextAction }, routed.waitReason);
      return routed.nextAction;
    }
    journal.finishCard(routed);
    return 'sealed';
  }
  const sourced = factories.checked_factory_quotes_count > 0 && margins?.[0] >= floor;
  const next = nextCardAction(observed);
  const checkpoint = { entry, sourceDir: specBaseDir, sourced,
    prequalified: score.qualification.counts_toward_target && !candidate.step5_research.missing_tasks.length };
  if (next === 'sealed') {
    journal.finishCard({ claim, form, prepared, score, review, checkpoint, gate: JSON.parse(form.gate1b_result_json ?? 'null') });
  } else {
    journal.progress(claim, next, checkpoint);
  }
  return next;
}

// Host/operator intake uses the same evidence verifier as automatic collection.
// One call records one observed fragment; no provider or background executor is opened.
export function recordSelectionCardStep(store, { batchId, reservoirId, step, fragment, sourceDir, testHooks, enrichBatchFn }) {
  const recordable = ['investigate', 'adjudicate', 'main_entry', 'pagination', 'visual_peers', 'price_band', 'category_return',
    'reframe_image', 'supplement_keyword', 'inspect_factories', 'inspect_factory_images', 'pending_evidence',
    'first_factory', 'next_complete_factory', 'factory_1688_views', 'total_rating_count', 'sp_api_finalist', 'Step5', 'Gate4'];
  if (!recordable.includes(step)) throw new TypeError('未知的单卡实查步骤：' + step);
  return store.runInTransaction(() => {
    const run = store.db.prepare('SELECT * FROM selection_runs WHERE batch_id=?').get(batchId);
    if (!run?.context_json || run.delivery_json || run.dispatch_frozen) throw new Error('批次未开始实查或已收口。');
    const claim = store.db.prepare(`SELECT *,manual_recheck_requested AS recheck_requested FROM reservoir_items
      WHERE reservoir_id=? AND claim_batch_id=? AND (status IN ('investigating','paused_external','promoted_qualifying') OR
        (status='parked_pending_pool' AND scratch_reason_code GLOB 'wait_*'))`).get(reservoirId, batchId);
    if (!claim) throw new Error('该规格没有本批在途领卡。');
    const journal = new SelectionRunJournal(store, batchId, run.as_of_date, run.target, run.report_dir, { existingRun: run });
    const card = journal.card(claim);
    const expected = card?.next_action ?? 'investigate';
    let entry = journal.savedEntry(card);
    // A built-in investigation may already have bound the form before its operator receipt arrives.
    const repeatForm = step === 'investigate' && expected === 'main_entry' && entry?.curator_hints &&
      fragment?.form?.form_id === claim.form_id &&
      specificationSha256(fragment.form) === claim.inspected_spec_sha256;
    // Receipts determine the furthest reachable action. Only a signed audit or
    // standalone Step 5 packet needs its specific envelope parser.
    if (['Gate4','Step5'].includes(step) && step !== expected && !entry) throw new Error('当前缺少规格及市场原件。');
    const context = JSON.parse(run.context_json);
    const specBaseDir = repeatForm ? sourceDir : card?.source_dir ?? sourceDir;
    fragment = rebaseCardEvidence(fragment, sourceDir, specBaseDir);
    const options = { store, journal, profile: context.profile, batchId, asOfDate: journal.cardObservationDate(claim, entry), dbPath: store.dbPath,
      specBaseDir, manifest: {}, receiptStoreDir: context.receiptStoreDir, testHooks, enrichBatchFn };
    if (repeatForm) {
      const { curator_hints, ...draft } = entry;
      entry = rebaseCardEvidence(draft, card.source_dir, specBaseDir);
    }
    if (step === 'Step5') entry = mergeCardObservation(entry,{ step5_receipts: fragment });
    else if (step === 'Gate4') entry = { ...entry, gate4_receipt: fragment.corrections && fragment.envelope
      ? { envelope: fragment.envelope, corrections: fragment.corrections } : fragment.envelope ?? fragment,
      evidence_review_packet: fragment.packet ?? fragment.packet_file ?? entry.evidence_review_packet,
      ...(fragment.attachmentFiles ? { evidence_review_attachment_files: fragment.attachmentFiles.map(attachment => attachment.file) } : {}) };
    else entry = mergeCardObservation(entry,fragment);
    if (card?.entry_json && canonicalJson(entry) === canonicalJson(journal.savedEntry(card))) {
      return { batch_id: batchId, reservoir_id: reservoirId, form_id: claim.form_id, next_action: expected };
    }
    if (claim.status === 'promoted_qualifying') throw new Error('此卡终审已经封存。');
    if (claim.status === 'parked_pending_pool') {
      store.db.prepare("UPDATE reservoir_items SET status='investigating',scratch_reason_code=NULL WHERE reservoir_id=?").run(reservoirId);
      if (card?.decision_json) journal.progress(claim, 'investigate', { entry, sourceDir: specBaseDir });
    }
    const decided = decidedForm(entry, claim, options, card);
    if (decided) {
      journal.finishCard({ claim, form: decided, duplicate: true });
      return { batch_id: batchId, reservoir_id: reservoirId, form_id: claim.form_id, next_action: 'sealed' };
    }
    let next = earlyObservation(entry,claim,options);
    if (!next) {
      const observed = inspectEvidence(entry,claim,options);
      next = advanceRecordedObservation(claim, observed, options, step === 'Gate4' ? fragment : null);
    } else {
      journal.progress(claim,next,{entry,sourceDir:specBaseDir});
    }
    return { batch_id: batchId, reservoir_id: reservoirId, form_id: claim.form_id, next_action: next };
  });
}

export async function investigate(claim, options, cursor) {
  const { providers, manifest, journal, store } = options;
  const saved = journal.card(claim);
  cursor.stepId = 'investigate';
  const records = manifest.investigations ?? {};
  const manifestCard = records[claim.reservoir_id] ?? records[claim.form_id] ?? records[claim.synonym_cluster_key] ??
      records[claim.origin_reservoir_id] ?? (claim.origin_reservoir_id &&
        records[store.db.prepare('SELECT synonym_cluster_key FROM reservoir_items WHERE reservoir_id=?').get(claim.origin_reservoir_id)?.synonym_cluster_key]);
  const localCard = manifestCard == null && options.evidenceDir ?
    readDirectoryCard(options.evidenceDir, claim) : null;
  const imported = manifestCard ?? localCard?.entry;
  const savedEntry = journal.savedEntry(saved);
  const isOwnerRecheck = claim.recheck_requested === 1 || claim.manual_recheck_requested === 1;
  const asOfDate = journal.cardObservationDate(claim, savedEntry);
  const freshRecheck = isOwnerRecheck && claim.card_as_of_date && claim.card_as_of_date !== asOfDate;
  let record = freshRecheck ? imported : savedEntry ?? imported;
  const importedDir = localCard?.directory ?? options.specBaseDir;
  const specBaseDir = (isOwnerRecheck && imported ? importedDir : saved?.source_dir) ?? importedDir;
  options = { ...options, specBaseDir, asOfDate };
  if (!freshRecheck && savedEntry && imported && (isOwnerRecheck || (!savedEntry.gate4_history?.length && saved.next_action !== 'next_complete_factory'))) {
    const source = readHandoff(imported, importedDir, 'investigate');
    const forms = Array.isArray(source) ? source : source.specifications;
    const supplement = forms ? forms.find(entry => entry.form?.form_id === claim.form_id) : source;
    // An owner-named recheck supplies a replacement evidence set for this version.
    // Ordinary replay can fill gaps in the stored record while preserving observations already made.
    if (supplement) record = isOwnerRecheck ? supplement : mergeCardObservation(rebaseCardEvidence(supplement, importedDir, specBaseDir), savedEntry);
  }
  const providerContext = { asOfDate, batchId: journal.batchId, reservoirId: claim.reservoir_id, baseDir: specBaseDir,
    evidenceReader: new CanonicalEvidenceReader(specBaseDir),
    lookup: options.lookupFor?.(claim), beforeDispatch: () => journal.beforeDispatch() };
  const observe = async (action, entry, observed, usesBrowser = false) => {
    cursor.stepId = action;
    journal.progress(claim, action);
    journal.beforeDispatch();
    const observer = action === 'price_band' && options.marketJudgeAvailable ? options.marketObserver : providers.observe;
    if (!observer) throw new Error('等待本步实查原件：' + action);
    const native = options.nativeObserve || observer !== providers.observe;
    const lookup = native ? options.lookupFor?.(claim, options.runTransport) : providerContext.lookup;
    const market = observed?.prepared.selectionById.get(observed.form.form_id);
    const collect = async () => readHandoff(await observer({ ...providerContext, lookup, claim, action, entry,
        candidate: observed?.candidate, marketPeers: market?.listings, leafPath: market?.leafPath,
        public_design_patents: observed?.candidate.public_design_patents ?? [] }), specBaseDir, action);
    const fragment = native ? await collect() : await options.runObservation(usesBrowser, collect);
    journal.assertOwner();
    const combined = action === 'next_complete_factory' ? mergeNextFactory(entry, fragment) : mergeCardObservation(entry, fragment);
    if (entry && canonicalJson(combined) === canonicalJson(entry)) throw new Error('本次实查未提供新的原始回执。');
    journal.progress(claim, action, { entry: combined, sourceDir: specBaseDir });
    return combined;
  };
  if (!record) {
    if (claim.form_id) {
      const decided = decidedForm(null, claim, options, saved);
      if (decided) return { claim, form: decided, duplicate: true };
    }
    journal.beforeDispatch();
    if (providers.investigate && (!providers.observe || options.nativeObserve)) record = await options.runObservation(false, async () =>
      readHandoff(await providers.investigate(claim, providerContext), specBaseDir, cursor.stepId));
    else if (providers.observe) record = await observe('investigate', null);
  }
  const handoff = readHandoff(record, specBaseDir, cursor.stepId);
  const specs = Array.isArray(handoff) ? handoff : handoff.specifications;
  const inspectedClaim = { ...claim };
  journal.assertOwner();
  const window = journal.observationWindow();
  let selected = handoff;
  if (specs) {
    const dated = specs.map(entry => ({ ...entry, card_as_of_date: window.cardAsOfDate(entry, asOfDate) }));
    selected = store.runInTransaction(() => {
      const primary = store.reservoir.expandInvestigatedLead(inspectedClaim, dated);
      journal.progress(inspectedClaim, 'investigate', { entry: primary, sourceDir: specBaseDir });
      if (!inspectedClaim.origin_reservoir_id) {
        const byId = new Map(dated.map(entry => [entry.form.form_id, entry]));
        const siblings = store.db.prepare('SELECT * FROM reservoir_items WHERE origin_reservoir_id=?').all(claim.reservoir_id);
        for (const sibling of siblings) {
          if (!journal.card(sibling)?.entry_json) {
            journal.progress(sibling, 'investigate', { entry: byId.get(sibling.form_id), sourceDir: specBaseDir });
          }
        }
      }
      return primary;
    });
  }
  const decided = decidedForm(selected, inspectedClaim, options, saved);
  Object.assign(claim, inspectedClaim);
  if (decided) return { claim, form: decided, duplicate: true };
  let early;
  while ((early = earlyObservation(selected,inspectedClaim,options)) != null) {
    Object.assign(claim,inspectedClaim);
    journal.progress(claim,early,{entry:selected,sourceDir:specBaseDir});
    selected = await observe(early,selected);
  }
  let observed = inspectEvidence(selected, inspectedClaim, options);
  Object.assign(claim, inspectedClaim);
  journal.progress(claim, 'adjudicate', { entry: selected, sourceDir: specBaseDir });
  const { form } = observed,
    formId = form.form_id;
  const floor = BUSINESS_THRESHOLDS.pre_ad_margin_floor;
  const categoryLookupAvailable = providers.supports?.('sellersprite', 'category_demand_report') ??
    Boolean(providers.callTool || providers.providerLookup);
  let next;
  while ((next = nextMarketObservation(observed, options.marketJudgeAvailable, categoryLookupAvailable)) != null) {
    const usesBrowser = !['main_entry', 'pagination', 'visual_peers', 'price_band', 'category_return'].includes(next);
    if (next === 'price_band' && providers.marketObservationJudge) {
      cursor.stepId = next;
      const packet = await options.runModel(() => providers.marketObservationJudge({ ...providerContext, claim, form, lookup: options.lookupFor?.(claim, options.runTransport),
        entry: observed.entry, candidate: observed.candidate, marketPeers: observed.prepared.selectionById.get(formId)?.listings }));
      const entry = mergeCardObservation(observed.entry, { selection_evidence: { market_observation: readHandoff(packet, specBaseDir, next) } });
      observed = inspectEvidence(entry, claim, options);
      journal.progress(claim, next, { entry, sourceDir: specBaseDir });
      if (!observed.candidate.market_observation) return { waitReason: 'wait_market_observation' };
    } else {
      observed = inspectEvidence(await observe(next, observed.entry, observed, usesBrowser), claim, options);
      if (next === 'category_return' && !observed.prepared.selectionById.get(formId)?.categoryReturn) {
        return { waitReason: 'wait_category_return', reason: '类目回执未能核实可用于本卡的退货率。' };
      }
    }
  }
  const followups = [...(observed.entry.followup_factories ?? manifest.followup_factories?.[formId] ?? [])];
  while (needsNextFactory(observed)) {
    cursor.stepId = 'next_complete_factory';
    journal.progress(claim, cursor.stepId, { entry: observed.entry, sourceDir: specBaseDir });
    journal.beforeDispatch();
    const addition = providers.nextFactory
      ? await options.runObservation(true, async () => readHandoff(await providers.nextFactory({
        ...providerContext, claim, form, entry: observed.entry, factories: observed.factories,
      }), specBaseDir, cursor.stepId))
      : followups.length ? followups.shift() : providers.observe && await observe(cursor.stepId, observed.entry, observed, true);
    if (!addition) return { waitReason: 'wait_second_factory', reason: '等待下一家齐套源头厂的完整报价或已核实的穷尽回执。' };
    journal.assertOwner();
    const received = readHandoff(addition, specBaseDir, cursor.stepId);
    const updated = inspectEvidence(mergeNextFactory(observed.entry, received), claim, options);
    journal.progress(claim, needsNextFactory(updated) ? 'next_complete_factory' : 'adjudicate',
      { entry: updated.entry, sourceDir: specBaseDir });
    const acquiredRanking = !readOfferRankReceipt(observed.entry, specBaseDir) && readOfferRankReceipt(updated.entry, specBaseDir);
    if (!acquiredRanking && needsNextFactory(updated) && updated.quotes.length <= observed.quotes.length &&
        updated.factories.checked_factory_quotes_count <= observed.factories.checked_factory_quotes_count) {
      return { waitReason: 'wait_second_factory', reason: '缺少新的有效报价或已核实的穷尽证据。' };
    }
    observed = updated;
  }
  const action = nextCardAction(observed);
  if (action === 'total_rating_count') {
    const updated = await observe(action, observed.entry, observed);
    observed = inspectEvidence(updated, claim, options);
    if (nextCardAction(observed) === action) return { waitReason: 'wait_total_rating_count' };
  }
  if (nextCardAction(observed) === 'sp_api_finalist') {
    cursor.stepId = 'sp_api_finalist';
    journal.progress(claim, cursor.stepId, { sourced: true });
    const nativeCalibration = options.nativeObserve && !providers.calibrate;
    const calibrate = async () => {
      const lookup = nativeCalibration ? options.lookupFor?.(claim, options.runTransport) : providerContext.lookup;
      const context = { ...providerContext, claim, form, lookup, entry: observed.entry, candidate: observed.candidate,
        physicalCalibrationAsin: observed.prepared.selectionById.get(formId)?.physicalCalibrationAsin };
      const additional = providers.calibrate ? await providers.calibrate(context) :
        await providers.observe?.({ ...context, action: cursor.stepId, public_design_patents: observed.candidate.public_design_patents ?? [] });
      journal.assertOwner();
      if (additional) {
        observed = inspectEvidence(mergeCardObservation(observed.entry, readHandoff(additional, specBaseDir, cursor.stepId)), claim, options);
        journal.progress(claim, 'adjudicate', { entry: observed.entry, sourceDir: specBaseDir });
      }
    };
    if (nativeCalibration) await calibrate();
    else await options.runObservation(false, calibrate);
    if (!observed.candidate.sp_api_calibration?.finalist_calibration_complete) return { waitReason: 'wait_sp_api' };
    if (needsNextFactory(observed)) {
      journal.progress(claim, 'next_complete_factory', { entry: observed.entry, sourceDir: specBaseDir, sourced: false });
      return { claim, continueForeground: true };
    }
  }
  journal.progress(claim, nextCardAction(observed), { sourced: observed.factories.checked_factory_quotes_count > 0 && observed.margins?.[0] >= floor });
  const waitingGallery = saved?.next_action === 'factory_1688_views' ? savedEntry : null;
  return completeResearch(claim, options, cursor, { ...observed, waitingGallery });
}

function reviewNeedsFactoryViews(candidate) {
  return candidate.patent_view_gaps?.includes('factory_1688_views') || candidate.evidence_review?.review?.gaps?.some(
    gap => gap.criterion_ids?.includes('factory_1688_views') || gap.resolution_evidence === 'factory_1688_views');
}

function routeGate4Finding({ reviewed, review, claim, observed, options }) {
  const { journal, profile } = options;
  const { form, entry } = observed;
  const archive = { envelope: reviewed.receipt.envelope ?? reviewed.receipt, packet: reviewed.packet,
    attachment_files: entry.evidence_review_attachment_files ?? [], attachment_sha256s: reviewed.attachments };
  const previouslyChecked = entry.gate4_history?.some(prior => prior.envelope.packet_sha256 === archive.envelope.packet_sha256);
  const original = archiveGate4Review(entry, archive);
  const corrections = gate4CorrectedOriginals(entry, form, reviewed.receipt.corrections);
  const amended = corrections ? mergeCardObservation(original, corrections, { replaceLeafRanking: true }) : original;
  const findings = gate4RecalculationFindings(review.candidate);
  const priceFinding = findings.some(subject => subject.finding_kind === 'incorrect_price_or_margin');
  const proposed = corrections?.sp_api_calibration_inputs?.feesEstimateRaw;
  const superseded = observed.candidate.sp_api_calibration?.fee_receipt_sha256s;
  if (priceFinding && proposed && corrections.raw_receipt_files?.length && superseded?.length) {
    archive.fee_amendment = { superseded, replacement: sha256Hex(canonicalJson(proposed)), files: corrections.raw_receipt_files };
  }
  const rebuilt = inspectEvidence(amended, claim, options);
  const { candidate, margins } = rebuilt;
  let score = rebuilt.score;
  // Compare against what was signed, before a finding suspended any pricing peer.
  const changedEconomics = !matchesReviewedEconomics(candidate, reviewed.packet.economics_sha256, options);
  const hasVerifiedCorrection = corrections && Object.keys(corrections).some(key =>
    canonicalJson(amended[key]) !== canonicalJson(original[key] ?? null)) &&
    (!corrections.sp_api_calibration_inputs || candidate.sp_api_calibration?.finalist_calibration_complete);
  const galleryGap = reviewNeedsFactoryViews(review.candidate);
  const stillPending = previouslyChecked || margins == null || (!galleryGap && !hasVerifiedCorrection && !changedEconomics) ||
    (priceFinding && (!hasVerifiedCorrection || !changedEconomics));
  if (stillPending) {
    candidate.selection_hold = 'pending_evidence';
    score = scoreCandidate(candidate, profile);
  }
  const floor = BUSINESS_THRESHOLDS.pre_ad_margin_floor;
  let nextAction = stillPending ? 'sealed' : nextCardAction(rebuilt);
  if (galleryGap && !stillPending && margins?.[0] >= floor) nextAction = 'factory_1688_views';
  const waitingForGallery = galleryGap && nextAction === 'sealed';
  if (waitingForGallery) nextAction = 'factory_1688_views';
  const reviewCheckpoint = { entry: amended, sourceDir: options.specBaseDir, sourced: !stillPending && margins[0] >= floor,
    prequalified: nextAction === 'Gate4', reviewId: review.reviewId, receiptSha: review.receiptSha };
  if (nextAction !== 'sealed') {
    options.store.runInTransaction(() => {
      journal.progress(claim, nextAction, reviewCheckpoint);
      journal.step(claim, 'Gate4', 'recalculation_required', { ref: review.reviewId, sha256: review.receiptSha });
      options.store.db.prepare('UPDATE reservoir_items SET manual_recheck_requested=0, updated_at=? WHERE reservoir_id=?')
        .run(options.store._now(), claim.reservoir_id);
    });
    if (waitingForGallery) return { waitReason: 'wait_1688_gallery', nextAction };
    return { claim, continueForeground: true, nextAction };
  }
  return { claim, form, prepared: rebuilt.prepared, score, review: null, reviewCheckpoint,
    gate: JSON.parse(form.gate1b_result_json ?? 'null') };
}

async function completeResearch(claim, options, cursor, observed) {
  const { providers, manifest, journal, specBaseDir, profile } = options;
  let { form, entry, prepared, candidate, score, margins, factories } = observed;
  const { evidenceReader } = prepared;
  const formId = form.form_id;
  const floor = BUSINESS_THRESHOLDS.pre_ad_margin_floor;
  const sourced = factories.checked_factory_quotes_count > 0;
  const refillGallery = async () => {
    const action = 'factory_1688_views';
    cursor.stepId = action;
    journal.progress(claim, action, { entry, sourceDir: specBaseDir, sourced });
    const checkedIds = new Set(observed.quotes.filter(row => row.quote_status === 'verified').map(row => row.quote_id));
    const quotes = (entry.quotes_1688 ?? []).filter(row => checkedIds.has(row.quote_id));
    const citedOffer = candidate.patent_visual_comparisons?.find(row => row.view_gaps?.includes(action))?.factory_offer_id;
    const quote = (citedOffer && quotes.find(row => row.offer_id === citedOffer)) ??
      quotes.find(row => row.quote_id === entry.selected_quote_id) ?? quotes[0];
    const priorQuote = observed.waitingGallery?.quotes_1688?.find(row => row.offer_id === quote?.offer_id);
    if (observed.waitingGallery && quote?.factory_1688_images?.some(image => !priorQuote?.factory_1688_images?.includes(image))) {
      journal.progress(claim, 'Step5', { entry, sourceDir: specBaseDir });
      return { claim, continueForeground: true };
    }
    const fetch = providers.fetchFactoryViews ?? providers.observe;
    const waiting = { waitReason: 'wait_1688_gallery' };
    if (!quote?.offer_id || !fetch) return waiting;
    const attempt = canonicalJson([claim.reservoir_id, quote.offer_id]);
    if (options.galleryAttempts.has(attempt)) return waiting;
    options.galleryAttempts.add(attempt);
    const context = { action, claim, form, entry, candidate, quote, offer_id: quote.offer_id, asOfDate: claim.card_as_of_date,
      lookup: options.lookupFor?.(claim), baseDir: specBaseDir, beforeDispatch: () => journal.beforeDispatch(), evidenceReader };
    let result;
    try {
      result = await options.runObservation(true, () => fetch(context));
    } catch (error) {
      if (error.code === 'PENDING_EVIDENCE') return waiting;
      throw error;
    }
    if (!result) return waiting;
    const reply = readHandoff(result, specBaseDir, action);
    const view = reply.quotes_1688?.find(row => row.offer_id === quote.offer_id) ?? reply;
    const images = view.factory_1688_images;
    if ((view.offer_id && view.offer_id !== quote.offer_id) || !Array.isArray(images) || !images.length) return waiting;
    const photos = [...new Set([...(quote.factory_1688_images ?? []), ...images])];
    if (photos.length === quote.factory_1688_images?.length) return waiting;
    const updated = mergeCardObservation(entry, { quotes_1688: [{ ...quote, factory_1688_images: photos }] });
    journal.progress(claim, 'Step5', { entry: updated, sourceDir: specBaseDir });
    return { claim, continueForeground: true };
  };
  if (observed.waitingGallery) return refillGallery();
  if (candidate.step5_research.missing_tasks.includes('patent-visual-compare') && !providers.step5 && !options.executeTasks) {
    if (candidate.patent_view_gaps?.includes('factory_1688_views')) return refillGallery();
    if (candidate.patent_view_gaps?.includes('official_patent_views')) return { waitReason: 'wait_patent_views' };
  }
  let review = null;
  let reviewed = null;
  if (
    sourced && candidate.step5_research.missing_tasks.length &&
    canEnterStep5(candidate) &&
    margins?.[0] >= floor &&
    !['excluded', 'deferred'].includes(score.queue)
  ) {
    cursor.stepId = 'Step5';
    journal.progress(claim, cursor.stepId);
    journal.beforeDispatch();
    const packets = readHandoff(
      await dispatchMissingCardStep5({ claim, form, candidate, score, entry,
        step5: providers.step5 && (args => options.runModel(() => providers.step5(args))),
        executeTasks: options.executeTasks && (input => options.executeTasks({ ...input, claim, journal, specBaseDir, evidenceReader,
          runApi: work => options.runObservation(false, work), runModel: options.runModel,
          reassess: () => {
            const current = prepared.refreshResearch(entry);
            return { candidate: current, score: scoreCandidate(current, profile) };
          } })) }),
      specBaseDir,
      cursor.stepId,
    );
    journal.assertOwner();
    entry = { ...entry, step5_receipts: packets };
    candidate = prepared.refreshResearch(entry);
    candidate.card_as_of_date = claim.card_as_of_date;
    score = scoreCandidate(candidate, profile);
    journal.progress(claim, 'adjudicate', { entry, sourceDir: specBaseDir });
    const awaitingInquiry = candidate.step5_research.missing_tasks.every(task => task === 'factory-inquiry-1688') &&
      !score.qualification.counts_toward_target;
    const awaitingViews = candidate.selection_hold === 'pending_evidence' && candidate.step5_research.missing_tasks.includes('patent-visual-compare');
    if (awaitingViews && candidate.patent_view_gaps?.includes('factory_1688_views')) return refillGallery();
    if (candidate.step5_research.missing_tasks.length && !awaitingInquiry && !awaitingViews && !['excluded','deferred'].includes(score.queue)) {
      throw new Error('Step 5 缺少回执：' + candidate.step5_research.missing_tasks.join('、'));
    }
  }
  const finalReview = candidate.evidence_review;
  const savedReview = entry.gate4_receipt ?? (entry.gate4_history?.length ? null : manifest.reviews?.[formId]);
  const savedPacket = entry.evidence_review_packet ?? (entry.gate4_history?.length ? null : manifest.review_packets?.[formId]) ??
    entry.evidence_review_packet_file;
  const prequalified = sourced && candidate.step5_research.missing_tasks.length === 0 &&
    (score.qualification?.counts_toward_target === true || !!finalReview?.validated_envelope);
  journal.progress(claim, prequalified ? 'Gate4' : 'adjudicate', { prequalified });
  if (finalReview?.validated_envelope) {
    review = { candidate, reviewId: finalReview.review_id, receiptSha: finalReview.receipt_sha256 };
    if (savedReview && savedPacket) reviewed = { receipt: readHandoff(savedReview, specBaseDir, 'Gate-4 已签回执'),
      packet: readHandoff(savedPacket, specBaseDir, 'Gate-4 原证据包'),
      attachments: prepared.attachmentShasByCandidateId.get(formId) ?? [] };
  }
  if (score.qualification?.counts_toward_target === true && !review) {
    if (!sourced || !candidate.sp_api_calibration?.finalist_calibration_complete)
      throw new Error('Finalist lacks a current complete factory or SP-API calibration.');
    cursor.stepId = 'Gate4';
    journal.beforeDispatch();
    const packet = readHandoff(
      await options.runGate4(async () => providers.review
        ? await providers.review({ claim, form, candidate, score, entry, batchId: journal.batchId,
          lookup: options.lookupFor?.(claim, options.runTransport), serviceTier: options.serviceTier })
        : savedReview ?? await options.reviewCard?.({ form, candidate, score, entry, specBaseDir, evidenceReader })),
      specBaseDir,
      cursor.stepId,
    );
    journal.assertOwner();
    if (packet.attachmentFiles) {
      entry = { ...entry, evidence_review_attachment_files: packet.attachmentFiles.map(attachment => attachment.file) };
      candidate = prepared.refreshResearch(entry);
      const checked = prepared.attachmentShasByCandidateId.get(formId) ?? [];
      if (canonicalJson(checked) !== canonicalJson(packet.attachmentFiles.map(attachment => attachment.sha256))) {
        throw new Error('终审附图原件与签名的图片哈希不符。');
      }
    }
    const fromCurrentReview = packet.packet_file ?? packet.packet;
    const currentPacket = readHandoff(savedPacket ?? fromCurrentReview, specBaseDir, 'Gate-4 当前证据包');
    const attachments = prepared.attachmentShasByCandidateId?.get(formId) ?? [];
    if (attachments.length !== (entry.evidence_review_attachment_files ?? []).length) {
      throw new Error('Gate-4 当前证据包中仍有未核实的附图。');
    }
    review = applyCardReview(candidate, packet, currentPacket, attachments, { ...options, score, entry });
    reviewed = { receipt: packet, packet: currentPacket, attachments };
    candidate = review.candidate;
    prepared.boundBatch.candidates[0] = candidate;
    score = scoreCandidate(candidate, profile);
  }
  if (reviewed && (gate4RecalculationFindings(review.candidate).length || reviewNeedsFactoryViews(review.candidate))) {
    return routeGate4Finding({ reviewed, review, claim, observed: { ...observed, entry }, options });
  }
  if (reviewed) journal.progress(claim, 'adjudicate', { entry: { ...entry, gate4_receipt: reviewed.receipt.envelope ?? reviewed.receipt,
    evidence_review_packet: reviewed.packet } });
  return { claim, form, prepared, score, review, gate: JSON.parse(form.gate1b_result_json ?? 'null') };
}
