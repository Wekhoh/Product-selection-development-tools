import { BUSINESS_THRESHOLDS, gate4SubjectAction } from './business-thresholds.mjs';
import { readOfferRankReceipt } from './adapters/task-receipt.mjs';
import { reservoirPhysicalIdentity } from './candidate-specification.mjs';
import { prepareLiveBatch } from './live-assembly.mjs';
import { scoreCandidate } from './scoring.mjs';
import { applyCardReview, dispatchMissingCardStep5 } from './selection-review.mjs';
import { readHandoff } from './selection-loop-intake.mjs';
import { factorySearchState } from './sourcing-factories.mjs';
import { canonicalJson } from './utils/objects.mjs';
import { readSelectionWorkflowLine } from './selection-evidence.mjs';
import { SelectionRunJournal } from './selection-loop-journal.mjs';
import { applyPeerComparabilityRulings } from './peer-comparability-rulings.mjs';

export function mergeCardObservation(entry, incoming) {
  if (!entry) return incoming;
  const next = { ...entry, ...incoming };
  for (const key of ['selection_evidence','demand_pages','step5_receipts']) {
    if (incoming[key] && typeof incoming[key] === 'object') next[key] = { ...entry[key], ...incoming[key] };
  }
  for (const key of ['raw_receipt_files','discovery_source_receipts','quotes_1688']) {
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
  if (!entry?.gate4_history?.length) {
    return incoming.form && incoming.candidate ? incoming : mergeCardObservation(entry, incoming);
  }
  // Older collectors return the entire original card. For a recheck, only the
  // newly collected sourcing facts belong to this action.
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

function makePrepared(entry, context) {
  const prepared = prepareLiveBatch({
    ...context,
    deferReview: true,
    spec: {
      candidates: [entry],
      discovery_source_receipts: entry.discovery_source_receipts ?? [],
      raw_receipt_files: entry.raw_receipt_files ?? [],
      reviews: entry.gate4_history?.length ? undefined : context.manifest.reviews,
      review_packets: entry.gate4_history?.length ? undefined : context.manifest.review_packets,
      as_of_date: context.asOfDate,
      batch_started_at: context.journal.startedAt,
      batch_completed_at: context.journal.completedAt ?? context.store._now(),
    },
  });
  return replayGate4Findings(prepared, entry, context);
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

function earlyObservation(entry, claim, context) {
  if (entry.raw_receipt_files?.length || entry.demand_pages?.page_files?.length || entry.q31_page_file) return null;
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

function nextMarketObservation(observed) {
  if (['excluded','deferred'].includes(observed.score.queue) || observed.score.effective_disposition === 'private_mold_reserved') return null;
  const checks = observed.candidate.selection_checks ?? {};
  return ['main_entry','pagination','visual_peers','price_band'].find(step => !checks[step]) ??
    (!observed.quotes.length ? observed.candidate.sourcing_search_action ?? 'first_factory' : null);
}

function inspectEvidence(entry, claim, context) {
  const { formId, links } = validateClaimEntry(entry, claim);
  const window = context.journal.observationWindow();
  const cardDay = window.cardAsOfDate(entry, context.asOfDate);
  const existingStep5 = entry.step5_receipts ?? context.manifest.step5_receipts?.[formId];
  const prepared = makePrepared({ ...entry, step5_receipts: existingStep5 }, { ...context, asOfDate: cardDay });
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

function advanceRecordedObservation(claim, observed, options, submittedReview) {
  const { score, form, prepared, candidate, factories, margins, entry } = observed;
  const { journal, specBaseDir } = options;
  const floor = BUSINESS_THRESHOLDS.pre_ad_margin_floor;
  const checked = candidate.evidence_review;
  const review = checked?.validated_envelope ? { candidate, reviewId: checked.review_id, receiptSha: checked.receipt_sha256 } : null;
  if (review && checked.review.subjects.some(subject => gate4SubjectAction(subject) === 'recompute')) {
    const reviewed = { receipt: submittedReview ?? readHandoff(entry.gate4_receipt, specBaseDir, 'Gate-4 已签回执'),
      packet: readHandoff(entry.evidence_review_packet ?? entry.evidence_review_packet_file, specBaseDir, 'Gate-4 当前证据包'),
      attachments: prepared.attachmentShasByCandidateId.get(form.form_id) ?? [] };
    const routed = routeGate4Finding({ reviewed, review, claim, observed, options, alreadyAttached: true });
    if (routed.continueForeground) return routed.nextAction;
    journal.finishCard(routed);
    return 'sealed';
  }
  const sourced = factories.checked_factory_quotes_count > 0 && margins?.[0] >= floor;
  let next = nextMarketObservation(observed);
  const terminal = ['excluded','deferred'].includes(score.queue) || score.effective_disposition === 'private_mold_reserved';
  if (terminal) next = 'sealed';
  else if (!next && margins?.[0] < floor && factories.needs_another_before_cost_kill) next = 'next_complete_factory';
  else if (!next && sourced && !candidate.sp_api_calibration?.finalist_calibration_complete) next = 'sp_api_finalist';
  else if (!next && sourced && !candidate.selection_hold && candidate.step5_research.missing_tasks.length) next = 'Step5';
  else if (!next && score.qualification.counts_toward_target && !review) next = 'Gate4';
  next ??= 'sealed';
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
  const run = store.db.prepare('SELECT * FROM selection_runs WHERE batch_id=?').get(batchId);
  if (!run?.context_json || run.delivery_json || run.dispatch_frozen) throw new Error('批次未开始实查或已收口。');
  const claim = store.db.prepare(`SELECT *,manual_recheck_requested AS recheck_requested FROM reservoir_items
    WHERE reservoir_id=? AND claim_batch_id=? AND status IN ('investigating','paused_external')`).get(reservoirId,batchId);
  if (!claim) throw new Error('该规格没有本批在途领卡。');
  const journal = new SelectionRunJournal(store,batchId,run.as_of_date,run.target,run.report_dir);
  const card = journal.card(claim);
  if (step !== (card?.next_action ?? 'investigate')) throw new Error('当前唯一下一步为 ' + (card?.next_action ?? 'investigate'));
  const context = JSON.parse(run.context_json);
  const specBaseDir = card?.source_dir ?? sourceDir;
  const options = { store, journal, profile: context.profile, batchId, asOfDate: run.as_of_date, dbPath: store.dbPath,
    specBaseDir, manifest: {}, receiptStoreDir: context.receiptStoreDir, testHooks, enrichBatchFn };
  journal.acquire({ limit: run.target, context });
  try {
    let entry = journal.savedEntry(card);
    if (step === 'Step5') entry = mergeCardObservation(entry,{ step5_receipts: fragment });
    else if (step === 'Gate4') entry = { ...entry, gate4_receipt: fragment.envelope ?? fragment,
      evidence_review_packet: fragment.packet ?? fragment.packet_file ?? entry.evidence_review_packet,
      ...(fragment.attachmentFiles ? { evidence_review_attachment_files: fragment.attachmentFiles.map(attachment => attachment.file) } : {}) };
    else if (step === 'next_complete_factory') entry = mergeNextFactory(entry, fragment);
    else entry = mergeCardObservation(entry,fragment);
    let next = earlyObservation(entry,claim,options);
    if (!next) {
      const observed = inspectEvidence(entry,claim,options);
      next = advanceRecordedObservation(claim, observed, options, step === 'Gate4' ? fragment : null);
    } else {
      journal.progress(claim,next,{entry,sourceDir:specBaseDir});
    }
    const checkpoint = { reservoir_id: reservoirId, form_id: claim.form_id, spec_version: claim.target_spec_version, step_id: next };
    store.db.prepare('UPDATE selection_runs SET checkpoint_json=?,updated_at=? WHERE batch_id=? AND worker_token=?')
      .run(JSON.stringify(checkpoint),store._now(),batchId,journal.token);
    return { batch_id: batchId, reservoir_id: reservoirId, form_id: claim.form_id, next_action: next };
  } finally {
    store.db.prepare("UPDATE selection_runs SET worker_token=NULL,status='paused' WHERE batch_id=? AND worker_token=?").run(batchId,journal.token);
  }
}

export async function investigate(claim, options, cursor) {
  const { providers, manifest, journal, store, asOfDate } = options;
  const saved = journal.card(claim);
  const specBaseDir = saved?.source_dir ?? options.specBaseDir;
  options = { ...options, specBaseDir };
  cursor.stepId = 'investigate';
  const records = manifest.investigations ?? {};
  const imported = records[claim.reservoir_id] ?? records[claim.form_id] ?? records[claim.synonym_cluster_key] ??
      records[claim.origin_reservoir_id] ?? (claim.origin_reservoir_id &&
        records[store.db.prepare('SELECT synonym_cluster_key FROM reservoir_items WHERE reservoir_id=?').get(claim.origin_reservoir_id)?.synonym_cluster_key]);
  const savedEntry = journal.savedEntry(saved);
  let record = savedEntry ?? imported;
  if (savedEntry && imported && !savedEntry.gate4_history?.length && saved.next_action !== 'next_complete_factory') {
    const source = readHandoff(imported, specBaseDir, 'investigate');
    const forms = Array.isArray(source) ? source : source.specifications;
    const supplement = forms ? forms.find(entry => entry.form?.form_id === claim.form_id) : source;
    // An owner-named recheck supplies a replacement evidence set for this version.
    // Ordinary replay can fill gaps in the stored record while preserving observations already made.
    if (supplement) record = claim.recheck_requested === 1 ? supplement : mergeCardObservation(supplement, savedEntry);
  }
  const providerContext = { asOfDate, batchId: journal.batchId, reservoirId: claim.reservoir_id,
    lookup: options.lookupFor?.(claim), beforeDispatch: () => journal.beforeDispatch() };
  const observe = async (action, entry, observed) => {
    cursor.stepId = action;
    journal.progress(claim, action);
    journal.beforeDispatch();
    if (!providers.observe) throw new Error('等待本步实查原件：' + action);
    const fragment = readHandoff(await providers.observe({ ...providerContext, claim, action, entry,
      public_design_patents: observed?.candidate.public_design_patents ?? [] }), specBaseDir, action);
    journal.assertOwner();
    const combined = action === 'next_complete_factory' ? mergeNextFactory(entry, fragment) : mergeCardObservation(entry, fragment);
    if (entry && canonicalJson(combined) === canonicalJson(entry)) throw new Error('本次实查未提供新的原始回执。');
    journal.progress(claim, action, { entry: combined, sourceDir: specBaseDir });
    return combined;
  };
  if (!record) {
    journal.beforeDispatch();
    if (providers.observe) record = await observe('investigate', null);
    else if (providers.investigate) record = await providers.investigate(claim, providerContext);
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
  for (const hit of JSON.parse(claim.merge_provenance_json)) {
    if (store.db.prepare('SELECT 1 FROM raw_leads WHERE lead_id=?').get(hit.lead_id)) {
      store.linkLeadToForm({ lead_id: hit.lead_id, form_id: formId, link_role: 'primary_discovery' });
    }
  }
  const otherCopy = journal
    .claims()
    .some(
      other =>
        other.claim_sequence < claim.claim_sequence &&
        other.form_id === formId &&
        other.target_spec_version === form.spec_version,
    );
  const owner = store.getCalibrationTrackingForForm(formId, form.spec_version);
  const protectedDecision = ['keep', 'sample_check'].includes(owner?.owner_decision) ||
    owner?.owner_decision_source === 'script_demo_excluded';
  const alreadyDecided = owner?.owner_decision_source === 'owner_confirmed' || store.db
    .prepare("SELECT 1 FROM candidate_presentations WHERE form_id=? AND spec_version=? AND delivery_kind='report_verified'")
    .get(formId, form.spec_version);
  if (otherCopy || protectedDecision || (claim.recheck_requested !== 1 && alreadyDecided))
    return { claim, form, duplicate: true };

  const floor = BUSINESS_THRESHOLDS.pre_ad_margin_floor;
  let next;
  while (providers.observe && (next = nextMarketObservation(observed)) != null) {
    observed = inspectEvidence(await observe(next, observed.entry, observed), claim, options);
  }
  const followups = [...(observed.entry.followup_factories ?? manifest.followup_factories?.[formId] ?? [])];
  while (
    observed.margins?.[0] < floor &&
    observed.factories.needs_another_before_cost_kill &&
    !selectedPeriod(observed.score).screening?.conditions?.some(
      c => c.id !== 'margin' && ['fail', 'defer'].includes(c.status),
    )
  ) {
    cursor.stepId = 'next_complete_factory';
    journal.progress(claim, cursor.stepId, { entry: observed.entry, sourceDir: specBaseDir });
    journal.beforeDispatch();
    const addition = providers.nextFactory
      ? await providers.nextFactory({ ...providerContext, claim, form, entry: observed.entry, factories: observed.factories })
      : providers.observe ? await observe(cursor.stepId, observed.entry) : followups.shift();
    if (!addition) throw new Error('首家未稳过 30%，等待下一家齐套源头厂或已核实的孤品穷尽回执。');
    journal.assertOwner();
    const received = readHandoff(addition, specBaseDir, cursor.stepId);
    const updated = inspectEvidence(mergeNextFactory(observed.entry, received), claim, options);
    journal.progress(claim, 'adjudicate', { entry: updated.entry, sourceDir: specBaseDir });
    if (updated.factories.needs_another_before_cost_kill &&
        updated.factories.checked_factory_quotes_count <= observed.factories.checked_factory_quotes_count) {
      throw new Error('下一家工厂回执缺少新的有效报价或已核实的穷尽证据。');
    }
    observed = updated;
  }
  const { candidate, score, margins, factories } = observed;
  const checks = candidate.selection_checks ?? {};
  const sourced = factories.checked_factory_quotes_count > 0;
  const needsCalibration =
    checks.main_entry &&
    checks.pagination &&
    checks.visual_peers &&
    checks.price_band &&
    margins != null && margins[0] >= floor &&
    sourced &&
    !['excluded', 'deferred'].includes(score.queue) &&
    !candidate.sp_api_calibration?.finalist_calibration_complete;
  if (needsCalibration) {
    cursor.stepId = 'sp_api_finalist';
    journal.progress(claim, cursor.stepId, { sourced: true });
    if (providers.calibrate || providers.observe) {
      journal.beforeDispatch();
      const additional = providers.calibrate
        ? await providers.calibrate({ ...providerContext, claim, form, entry: observed.entry })
        : await observe(cursor.stepId, observed.entry);
      journal.assertOwner();
      if (additional) {
        observed = inspectEvidence(mergeCardObservation(observed.entry, readHandoff(additional, specBaseDir, cursor.stepId)), claim, options);
        journal.progress(claim, 'adjudicate', { entry: observed.entry, sourceDir: specBaseDir });
      }
    }
    if (!observed.candidate.sp_api_calibration?.finalist_calibration_complete) throw Object.assign(new Error('终审缺同款只读 SP-API 包规、费率或可售限制回执。'), {
      code: 'SP_API_UNAVAILABLE_PAUSED',
      surface_id: 'sp_api',
    });
  }
  const ready = observed.factories.checked_factory_quotes_count > 0 && observed.margins?.[0] >= floor &&
    !['excluded','deferred'].includes(observed.score.queue) && !observed.candidate.selection_hold;
  journal.progress(claim, ready ? 'Step5' : 'adjudicate', { sourced: sourced && observed.margins?.[0] >= floor });
  if (ready) return { background: () => completeResearch(claim, options, cursor, observed) };
  return completeResearch(claim, options, cursor, observed);
}

// An old review can establish a physical mismatch for a specific peer. It
// cannot certify the new cost ledger or remove that peer for an arithmetic error.
function replayGate4Findings(prepared, entry, options) {
  let candidate = prepared.boundBatch.candidates[0];
  for (const prior of entry.gate4_history ?? []) {
    const identity = { id: candidate.id, spec_version: candidate.spec_version, spec_sha256: candidate.spec_sha256 };
    const verified = applyCardReview(identity, prior.envelope, prior.packet, prior.attachment_sha256s, options).candidate;
    const physicalSubjects = new Set(verified.evidence_review.review.subjects.filter(subject =>
      gate4SubjectAction(subject) === 'recompute' && subject.finding_kind !== 'incorrect_price_or_margin'
    ).map(subject => subject.subject_id));
    const rulings = verified.peer_comparability_rulings?.filter(ruling => physicalSubjects.has(ruling.subject_id));
    if (rulings?.length) candidate = applyPeerComparabilityRulings(candidate, rulings);
  }
  prepared.boundBatch.candidates[0] = candidate;
  return prepared;
}

function correctedOriginals(entry, form, corrections) {
  if (corrections?.form_id !== form.form_id || corrections.spec_version !== form.spec_version ||
      corrections.spec_sha256 !== form.spec_sha256) return null;
  // Only inputs that the original card verifier consumes can amend a finding.
  const originals = {};
  for (const field of ['raw_receipt_files', 'quotes_1688', 'selection_evidence', 'demand_pages',
    'q31_page_file', 'sp_api_calibration_inputs']) {
    if (corrections[field] != null) originals[field] = corrections[field];
  }
  if (originals.sp_api_calibration_inputs) {
    originals.sp_api_calibration_inputs = { ...entry.sp_api_calibration_inputs, ...originals.sp_api_calibration_inputs };
  }
  return Object.keys(originals).length ? originals : null;
}

function routeGate4Finding({ reviewed, review, claim, observed, options, alreadyAttached = false }) {
  const { journal, profile } = options;
  const { form, entry } = observed;
  const archive = { envelope: reviewed.receipt.envelope ?? reviewed.receipt, packet: reviewed.packet,
    attachment_files: entry.evidence_review_attachment_files ?? [], attachment_sha256s: reviewed.attachments };
  const history = [...(entry.gate4_history ?? [])];
  const previouslyChecked = history.some(prior => prior.envelope.packet_sha256 === archive.envelope.packet_sha256);
  if (!history.some(prior => prior.envelope.receipt_sha256 === review.receiptSha)) history.push(archive);
  const { gate4_receipt, evidence_review_packet, evidence_review_packet_file, evidence_review_attachment_files, ...source } = entry;
  const original = { ...source, gate4_history: history };
  const corrections = correctedOriginals(entry, form, reviewed.receipt.corrections);
  const amended = corrections ? mergeCardObservation(original, corrections) : original;
  const findings = review.candidate.evidence_review.review.subjects.filter(subject => gate4SubjectAction(subject) === 'recompute');
  const priceFinding = findings.some(subject => subject.finding_kind === 'incorrect_price_or_margin');
  // Attaching an arithmetic finding may suspend its ASIN. The comparison needs
  // the original invoice/fee basis before that suspension, on the same peers.
  const originalMargin = priceFinding && corrections && (alreadyAttached || findings.length > 1)
    ? inspectEvidence(original, claim, options).margins : observed.margins;
  const rebuilt = inspectEvidence(amended, claim, options);
  const { candidate, factories, margins } = rebuilt;
  let score = rebuilt.score;
  const changedMargin = margins != null && canonicalJson(margins) !== canonicalJson(originalMargin ?? null);
  const hasVerifiedCorrection = corrections != null &&
    (!corrections.sp_api_calibration_inputs || candidate.sp_api_calibration?.finalist_calibration_complete);
  const stillPending = previouslyChecked || margins == null || (priceFinding && (!hasVerifiedCorrection || !changedMargin));
  if (stillPending) {
    candidate.selection_hold = 'pending_evidence';
    score = scoreCandidate(candidate, profile);
  }
  const floor = BUSINESS_THRESHOLDS.pre_ad_margin_floor;
  const otherHardStop = selectedPeriod(score).screening?.conditions?.some(condition =>
    condition.id !== 'margin' && ['fail', 'defer'].includes(condition.status));
  const needsFactory = !stillPending && !otherHardStop && margins[0] < floor && factories.needs_another_before_cost_kill;
  const needsReview = !stillPending && margins[0] >= floor && score.qualification.counts_toward_target;
  const reviewCheckpoint = { entry: amended, sourceDir: options.specBaseDir, sourced: !stillPending && margins[0] >= floor,
    prequalified: needsReview, reviewId: review.reviewId, receiptSha: review.receiptSha };
  if (needsFactory || needsReview) {
    const nextAction = needsFactory ? 'next_complete_factory' : 'Gate4';
    options.store.runInTransaction(() => {
      journal.progress(claim, nextAction, reviewCheckpoint);
      journal.step(claim, 'Gate4', 'recalculation_required', { ref: review.reviewId, sha256: review.receiptSha });
    });
    return { claim, continueForeground: true, nextAction };
  }
  return { claim, form, prepared: rebuilt.prepared, score, review: null, reviewCheckpoint,
    gate: JSON.parse(form.gate1b_result_json ?? 'null') };
}

async function completeResearch(claim, options, cursor, observed) {
  const { providers, manifest, journal, specBaseDir, profile } = options;
  let { form, entry, prepared, candidate, score, margins, factories } = observed;
  const formId = form.form_id;
  const floor = BUSINESS_THRESHOLDS.pre_ad_margin_floor;
  const sourced = factories.checked_factory_quotes_count > 0;
  let review = null;
  let reviewed = null;
  if (
    sourced && candidate.step5_research.missing_tasks.length &&
    !candidate.selection_hold &&
    margins?.[0] >= floor &&
    !['excluded', 'deferred'].includes(score.queue)
  ) {
    cursor.stepId = 'Step5';
    journal.progress(claim, cursor.stepId);
    journal.beforeDispatch();
    const packets = readHandoff(
      await dispatchMissingCardStep5({ claim, form, candidate, score, entry, step5: providers.step5,
        executeTasks: options.executeTasks && (input => options.executeTasks({ ...input, claim, journal, specBaseDir,
          reassess: () => {
            const current = makePrepared(entry, { ...options, asOfDate: claim.card_as_of_date }).boundBatch.candidates[0];
            return { candidate: current, score: scoreCandidate(current, profile) };
          } })) }),
      specBaseDir,
      cursor.stepId,
    );
    journal.assertOwner();
    entry = { ...entry, step5_receipts: packets };
    prepared = makePrepared(entry, { ...options, asOfDate: candidate.card_as_of_date });
    candidate = prepared.boundBatch.candidates[0];
    candidate.card_as_of_date = claim.card_as_of_date;
    score = scoreCandidate(candidate, profile);
    journal.progress(claim, 'adjudicate', { entry, sourceDir: specBaseDir });
    const awaitingInquiry = candidate.step5_research.missing_tasks.every(task => task === 'factory-inquiry-1688') &&
      !score.qualification.counts_toward_target;
    if (candidate.step5_research.missing_tasks.length && !awaitingInquiry && !['excluded','deferred'].includes(score.queue)) {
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
      providers.review
        ? await providers.review({ claim, form, candidate, score, entry, batchId: journal.batchId,
          lookup: options.lookupFor?.(claim), serviceTier: options.serviceTier })
        : savedReview ?? await options.reviewCard?.({ form, candidate, score, entry, specBaseDir }),
      specBaseDir,
      cursor.stepId,
    );
    journal.assertOwner();
    if (packet.attachmentFiles) {
      entry = { ...entry, evidence_review_attachment_files: packet.attachmentFiles.map(attachment => attachment.file) };
      prepared = makePrepared(entry, { ...options, asOfDate: claim.card_as_of_date });
      candidate = prepared.boundBatch.candidates[0];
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
    review = applyCardReview(candidate, packet, currentPacket, attachments, options);
    reviewed = { receipt: packet, packet: currentPacket, attachments };
    candidate = review.candidate;
    prepared.boundBatch.candidates[0] = candidate;
    score = scoreCandidate(candidate, profile);
  }
  if (reviewed && review.candidate.evidence_review.review.subjects.some(subject => gate4SubjectAction(subject) === 'recompute')) {
    return routeGate4Finding({ reviewed, review, claim, observed: { ...observed, entry }, options,
      alreadyAttached: finalReview?.validated_envelope === true });
  }
  if (reviewed) journal.progress(claim, 'adjudicate', { entry: { ...entry, gate4_receipt: reviewed.receipt.envelope ?? reviewed.receipt,
    evidence_review_packet: reviewed.packet } });
  return { claim, form, prepared, score, review, gate: JSON.parse(form.gate1b_result_json ?? 'null') };
}
