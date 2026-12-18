import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { extractSpApiFinalistCalibration } from './adapters/sp-api.mjs';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { assertNonemptyString } from './contracts.mjs';
import { attachStoreDiscoveryProvenance } from './discovery.mjs';
import { publishPreparedLiveBatch } from './live-assembly.mjs';
import { batchFxSnapshot, toUsSiteCalendarDate } from './observations.mjs';
import { with1688BrowserGuards } from './selection-foreground.mjs';
import { collectDiscoverySources, discoveryWaveProgress, readHandoff, refillReservoir } from './selection-loop-intake.mjs';
import { cardCapabilities, investigate } from './selection-loop-investigation.mjs';
import { createSelectionExecutors } from './selection-review.mjs';
import { buildRunLedger } from './selection-ledger.mjs';
import { compareQualifyingScores } from './scoring.mjs';
import { SelectionRunJournal, selectionRunScope } from './selection-loop-journal.mjs';
import { resourcePool } from './utils/concurrency.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';


function resumeBlockedSurface(store, handoff, baseDir) {
  const previous = store.reservoir.getActivePause();
  if (!previous || !handoff) return previous;
  const verified = readHandoff(handoff, baseDir, 'resume_surface');
  if (
    verified.surface_id !== previous.surface_id ||
    (previous.paused_form_id && verified.form_id !== previous.paused_form_id)
  ) {
    throw new Error('The resume receipt belongs to another surface or specification.');
  }
  if (verified.surface_id === 'sp_api') {
    if (!extractSpApiFinalistCalibration(verified.sp_api_calibration_inputs).finalist_calibration_complete) {
      throw new Error('SP-API resume receipt still lacks finalist calibration.');
    }
  } else if (verified.login_verified !== true || !verified.receipt_ref) {
    throw new Error('A resumed browser surface needs its login verification receipt.');
  } else if (verified.surface_id === '1688' && previous.queue_name === 'gate1b_1688_queue') {
    if (previous.paused_sku_hint || previous.paused_form_id) {
      store.resumeQueue(previous.queue_name, verified);
    } else {
      // Older homepage challenges also created a queue record with no SKU.
      const now = store._now();
      store.db.prepare(`UPDATE queue_state SET status='active', pause_reason=NULL, paused_at=NULL,
        paused_min_qty=NULL, paused_destination_hint=NULL, resumed_at=?, updated_at=?, resume_verification_json=?
        WHERE queue_name=? AND status='CAPTCHA_PAUSED' AND paused_sku_hint IS NULL AND paused_form_id IS NULL`)
        .run(now, now, canonicalJson({ login_verified: true }), previous.queue_name);
    }
  }
  store.db
    .prepare("UPDATE surface_pause_state SET status='active', paused_form_id=NULL, pause_reason=NULL, updated_at=? WHERE surface_id=?")
    .run(store._now(), verified.surface_id);
  return store.reservoir.getActivePause();
}

export async function runSelectionAgentLoop({
  store, profile, batchId, reportDir, dbPath = store.dbPath, specBaseDir,
  asOfDate, limit, maxWaves = null, intakeOnly = false, apiConcurrency, step5Concurrency, gate4Concurrency, stopRequested = false, takeover = false,
  evidenceDir, stage1Cards, investigateCards, ownerSampleChecks,
  manifest = {}, batchStartedAt = manifest.batch_started_at, batchCompletedAt = manifest.batch_completed_at,
  providers = {}, testHooks = {}, receiptStoreDir = manifest.receipt_store_dir ?? null, serviceTier,
  openaiHooks, batchOutPath = null, enrichBatchFn = null, resumeSurface = manifest.resume_surface,
}) {
  assertNonemptyString(batchId, 'batchId');
  const prior = store.db.prepare('SELECT * FROM selection_runs WHERE batch_id=?').get(batchId);
  const storedContext = JSON.parse(prior?.context_json ?? '{}');
  if ([intakeOnly, stage1Cards, investigateCards].filter(Boolean).length > 1) {
    throw new Error('入池、点名查市场、点名完整调查需要分步运行。');
  }
  // Resume the same scope. Never fan out to the entire queue after a targeted run.
  if (stage1Cards === undefined && investigateCards === undefined) {
    ({ stage1Cards, investigateCards } = storedContext);
  }
  if (!stage1Cards?.length) stage1Cards = null;
  if (!investigateCards?.length) investigateCards = null;
  const { mode, named } = selectionRunScope({ intakeOnly, stage1Cards, investigateCards });
  const requestedCards = named && new Set(named);
  apiConcurrency = apiConcurrency ?? storedContext.apiConcurrency ?? 6;
  evidenceDir = evidenceDir ? resolve(evidenceDir) : storedContext.evidenceDir;
  step5Concurrency = step5Concurrency ?? storedContext.step5Concurrency ?? 2;
  gate4Concurrency = gate4Concurrency ?? storedContext.gate4Concurrency ?? 2;
  serviceTier = serviceTier ?? storedContext.serviceTier ?? 'default';
  reportDir = reportDir ?? prior?.report_dir;
  assertNonemptyString(reportDir, 'reportDir');
  profile = profile ?? storedContext.profile;
  if (!profile || (storedContext.profile && canonicalJson(profile) !== canonicalJson(storedContext.profile))) {
    throw new Error('续跑必须沿用同一份评分配置。');
  }
  const fxSnapshot = batchFxSnapshot(manifest.fx_snapshot, storedContext.fxSnapshot);
  ownerSampleChecks = { ...storedContext.ownerSampleChecks, ...ownerSampleChecks };
  const nowIso = store._now();
  asOfDate = asOfDate ?? prior?.as_of_date ?? toUsSiteCalendarDate(nowIso) ?? nowIso.slice(0, 10);
  limit = limit ?? prior?.target ?? BUSINESS_THRESHOLDS.default_qualifying_card_limit;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('limit must be a positive integer >= 1.');
  if (!Number.isSafeInteger(step5Concurrency) || step5Concurrency < 1) throw new TypeError('step5-concurrency must be a positive integer.');
  if (!Number.isSafeInteger(apiConcurrency) || apiConcurrency < 1) throw new TypeError('api-concurrency must be a positive integer.');
  if (!Number.isSafeInteger(gate4Concurrency) || gate4Concurrency < 1) throw new TypeError('gate4-concurrency must be a positive integer.');
  if (maxWaves != null && (!Number.isSafeInteger(maxWaves) || maxWaves < 0)) throw new TypeError('maxWaves must be a nonnegative integer.');
  const journal = new SelectionRunJournal(store, batchId, asOfDate, limit, reportDir, {
    startedAt: batchStartedAt, completedAt: batchCompletedAt,
  });
  specBaseDir = specBaseDir != null ? resolve(specBaseDir) : (storedContext.specBaseDir ?? process.cwd());
  receiptStoreDir = receiptStoreDir ? resolve(specBaseDir,receiptStoreDir) : storedContext.receiptStoreDir;
  const run = prior?.delivery_json ? prior : journal.acquire({ limit, stop: stopRequested, takeover,
    context: { profile, fxSnapshot, ownerSampleChecks, specBaseDir, evidenceDir, receiptStoreDir, stage1Cards, investigateCards,
      intakeOnly: stopRequested ? storedContext.intakeOnly : intakeOnly, apiConcurrency, step5Concurrency, gate4Concurrency, serviceTier } });
  if (run.delivery_json) {
    const saved = JSON.parse(run.delivery_json);
    for (const [name, hash] of Object.entries(saved.outputs)) {
      if (sha256Hex(readFileSync(resolve(reportDir, name))) !== hash) throw new Error('Previously delivered report changed: ' + name);
    }
    return { ...saved, replayed: true };
  }
  if (!journal.token) return { status: run.status, batch_id: batchId };
  const host = providers;
  providers = with1688BrowserGuards(providers);
  const apiPool = resourcePool(apiConcurrency);
  const browser1688Pool = resourcePool(1);
  const cloudModelPool = resourcePool(step5Concurrency);
  const gate4Pool = resourcePool(gate4Concurrency);
  let cursor = { stepId: 'reservoir', waveId: null, claim: null };
  let surfacePause;
  const stopSurface = (at, error) => {
    if (error.status === 'pending_recovery') error.code = 'PENDING_RECOVERY';
    const emergency = ['CAPTCHA_PAUSED', 'LOGIN_EXPIRED_PAUSED', 'SP_API_UNAVAILABLE_PAUSED',
      'MONTHLY_BUDGET_EXCEEDED', 'PENDING_RECOVERY'].includes(error.code);
    if (emergency && journal.isOwner()) surfacePause = journal.pause(at, error);
  };
  const runStage = (pool, at, work) => pool(async () => {
    try { journal.beforeDispatch(); }
    catch (error) { throw Object.assign(error, { not_dispatched: true }); }
    try {
      return await work();
    } catch (error) {
      stopSurface(at, error);
      throw error;
    }
  });
  const runModel = (work, at = cursor) => runStage(cloudModelPool, at, work);
  const options = {
    store, profile, batchId, asOfDate, dbPath, specBaseDir, manifest, fxSnapshot, providers, testHooks, journal,
    enrichBatchFn, receiptStoreDir, serviceTier, evidenceDir, ownerSampleChecks, galleryAttempts: new Set(),
    ...createSelectionExecutors({ store, providers, journal, testHooks, receiptStoreDir, openaiHooks, serviceTier, profile, specBaseDir, runModel, apiConcurrency }),
  };
  providers = options.providers;
  providers.wave ??= async context => {
    const declared = typeof providers.discoverySources === 'function'
      ? await providers.discoverySources({ asOfDate: journal.cardObservationDate(), ...store.reservoir.discoveryContext() })
      : providers.discoverySources ?? manifest.discovery_sources;
    return collectDiscoverySources(store, context, declared, specBaseDir, { connected: Boolean(providers.callTool || providers.providerLookup),
      accountScope: providers.accountScope, supports: providers.supports });
  };
  const working = new Map();
  // One local comparison at a work-window boundary. No live connector or CLI switch.
  let explore = mode === 'default' && store.dbPath === ':memory:' ? host.exploreNext : null;
  let atCheckpoint = Boolean(prior);
  let preference;
  let firstWait;
  let sourceWait;
  const customWaveSteps = { wave_sources: host.wave, channel_intake: host.collect,
    DiscoveryWavePlanner: host.plan, Stage1Decisions: host.gate0, ReservoirCurator: host.curate };
  const transportPool = provider => provider === '1688_browser' ? browser1688Pool : apiPool;
  const waveLookup = options.lookupFor(null, (provider, work) => runStage(transportPool(provider), cursor, work));
  const customLookup = options.lookupFor(null);
  if (providers.embed) {
    const embed = providers.embed;
    providers.embed = value => runModel(() => embed(value));
  }
  const launch = claim => {
    const next = { claim, stepId: 'investigate', waveId: null };
    const id = claim.reservoir_id;
    const runObservation = (usesBrowser, work) => runStage(usesBrowser ? browser1688Pool : apiPool, next, work);
    const task = investigate(claim, { ...options, runObservation, marketOnly: mode === 'named_market',
      runModel: work => runStage(cloudModelPool, next, work), runGate4: work => runStage(gate4Pool, next, work),
      imagePool: { size: apiConcurrency, run: work => runObservation(false, work) },
      runTransport: (provider, work) => runObservation(provider === '1688_browser', work) }, next)
      .then(result => {
        if (result.waitReason) {
          const checkpoint = journal.waitCard(next, result.waitReason, result.reason);
          firstWait ??= checkpoint;
        } else if (!result.continueForeground) journal.finishCard(result);
        else if (mode === 'named_investigation') requestedCards.add(id);
      })
      .catch(error => {
        stopSurface(next, error);
        if (journal.isOwner()) {
          const checkpoint = journal.waitCard(next, error.wait_reason, error.message, error.code, error.step_id);
          firstWait ??= checkpoint;
        }
      })
      .finally(() => {
        working.delete(id);
        atCheckpoint = true;
      });
    working.set(id, task);
  };
  const savedPublication = JSON.parse(run.checkpoint_json ?? 'null')?.publish_outcome;
  let stop = run.dispatch_frozen ? (savedPublication ?? 'owner_stopped') : 'complete';
  if (stopRequested || (prior && limit < prior.target)) stop = 'owner_stopped';
  try {
    const blocked = !run.dispatch_frozen && resumeBlockedSurface(store, resumeSurface, specBaseDir);
    if (blocked) {
      const priorCheckpoint = JSON.parse(run.checkpoint_json ?? '{}');
      return journal.pause({ claim: journal.claims().find(item => item.reservoir_id === priorCheckpoint.reservoir_id),
        stepId: priorCheckpoint.step_id ?? 'resume_surface' }, Object.assign(new Error(blocked.pause_reason ?? '外部通道暂停'),
        { code: blocked.status, surface_id: blocked.surface_id ?? '1688' }));
    }
    if (!run.dispatch_frozen && !intakeOnly) {
      // A receipt-only handoff needs the last worker's possible steps, never its access.
      options.cardCapabilities = cardCapabilities(options, storedContext.cardCapabilities);
      if (canonicalJson(storedContext.cardCapabilities ?? null) !== canonicalJson(options.cardCapabilities)) {
        store.db.prepare(`UPDATE selection_runs SET context_json=json_set(context_json,'$.cardCapabilities',json(?))
          WHERE batch_id=? AND worker_token=?`).run(JSON.stringify(options.cardCapabilities), batchId, journal.token);
      }
      if (prior) store.reservoir.resumeWaiting({ batchId, onlyIds: named });
    }
    while (!run.dispatch_frozen && journal.isOwner()) {
      if (working.size >= apiConcurrency + 1 + step5Concurrency + gate4Concurrency) {
        await Promise.race(working.values());
        continue;
      }
      const passed = journal.approvedCount();
      if (explore && atCheckpoint && passed < limit) {
        const window = journal.explorationWindow(working);
        if (window) {
          // Send only the checkpoint by default. The host can inspect any alternative locally.
          const { choices, ...checkpoint } = window;
          const next = choices[0];
          const decision = await explore({ ...checkpoint, next, available: choices.length }, choices);
          explore = null;
          if (typeof decision?.reason === 'string' && decision.reason.trim() && decision.reservoir_id !== next.reservoir_id &&
              choices.some(o => o.reservoir_id === decision.reservoir_id)) {
            preference = { sequence: window.sequence, head: next.reservoir_id, reservoir_id: decision.reservoir_id };
          }
          // Other cards may have finished during the decision.
          continue;
        }
      }
      // Once the requested roster exists, finish the claimed buffer and all its
      // recalculations. A same-day signed reserve can therefore deliver immediately.
      const claim = intakeOnly ? null : journal.nextClaim(working, {
        allowNew: Boolean(requestedCards) || passed < limit, requestedCards, preference,
      });
      preference = null;
      if (!claim) {
        if (requestedCards) {
          if (working.size) { await Promise.race(working.values()); continue; }
          return journal.awaitEvidence(firstWait ?? { step_id: mode === 'named_market' ? 'stage1_handoff' : 'investigation_handoff',
            reason: '本次点名调查结束，已保存逐卡结果和断点。',
            unclaimed: [...requestedCards] });
        }
        if (passed >= limit && !intakeOnly) {
          if (!working.size) break;
          await Promise.race(working.values());
          continue;
        }
        const progress = discoveryWaveProgress(journal);
        const { completed, waitingWave, exhausted } = progress;
        const atMaxWaves = maxWaves != null && completed.length >= maxWaves;
        const refillReady = providers.wave || manifest.waves?.[completed.length] || waitingWave;
        if (working.size && (sourceWait || passed + working.size >= limit || exhausted || atMaxWaves || !refillReady)) {
          await Promise.race(working.values());
          continue;
        }
        if (sourceWait) return journal.awaitEvidence(firstWait ?? sourceWait);
        if (exhausted || atMaxWaves) {
          if (intakeOnly) return journal.awaitEvidence({ step_id: 'investigate', reason: '发现波次已结束，可按规格领卡。' });
          if (firstWait && !working.size) return journal.awaitEvidence(firstWait);
          stop = exhausted ? 'sources_exhausted' : 'max_waves';
          break;
        }
        cursor = { stepId: 'reservoir', waveId: null, claim: null };
        try {
          const wave = await refillReservoir({ store, manifest, providers, journal, cursor, progress, specBaseDir, day: journal.cardObservationDate(),
            modelConcurrency: step5Concurrency,
            providerLookup: (spec, step) => (customWaveSteps[step] ? customLookup : waveLookup)(spec),
            runProvider: (provider, work, step) => customWaveSteps[step] || !step
              ? runStage(provider ? transportPool(provider) : cloudModelPool, cursor, work) : work() });
          if (wave.waitingForSources) sourceWait = journal.checkpoint(cursor, wave.waitingForSources);
          else if (intakeOnly) return journal.awaitEvidence({ step_id: 'investigate', wave_id: cursor.waveId,
            reason: `本波核实完毕，新增 ${wave.new_items} 条候选。`, queued_leads: wave.queued, new_items: wave.new_items });
        } catch (error) {
          stopSurface(cursor, error);
          if (!journal.isOwner()) break;
          sourceWait = journal.checkpoint(cursor, error);
        }
        continue;
      }
      cursor = { claim, stepId: 'investigate', waveId: null };
      requestedCards?.delete(claim.reservoir_id);
      if (journal.useUnpresentedApproval(claim)) continue;
      launch(claim);
    }
    if (working.size) await Promise.allSettled(working.values());
    if (surfacePause) return surfacePause;
    journal.assertOwner();
    cursor = { stepId: 'publish_report', publishOutcome: stop, waveId: null, claim: null };
    return await publishSelectionRun(journal, { store, profile, asOfDate, batchId, reportDir, limit, stop, batchOutPath });
  } catch (error) {
    stopSurface(cursor, error);
    if (working.size) await Promise.allSettled(working.values());
    if (surfacePause) return surfacePause;
    if (!journal.isOwner()) return { status: 'superseded', batch_id: batchId };
    return journal.awaitEvidence(journal.checkpoint(cursor, error));
  }
}

async function publishSelectionRun(journal, { store, profile, asOfDate, batchId, reportDir, limit, stop, batchOutPath }) {
  const locked = store.db.prepare(`UPDATE selection_runs SET status='publishing', dispatch_frozen=1, checkpoint_json=?
    WHERE batch_id=? AND worker_token=?`).run(JSON.stringify({ step_id: 'publish_report', publish_outcome: stop }), batchId, journal.token);
  if (locked.changes !== 1) throw new Error('报告发布已由接管进程负责。');
  const finished = journal.sealedCards();
  const approved = finished.filter(card => card.score.qualification.counts_toward_target === true)
    .sort((a, b) => compareQualifyingScores(a.score, b.score));
  const delivered = approved.slice(0, limit);
  const unshown = approved.slice(limit);
  const cards = [...delivered, ...finished.filter(card => !card.score.qualification.counts_toward_target)];
  const ledger = buildRunLedger(journal, cards, limit);
  ledger.inspected = finished.length;
  ledger.remaining += unshown.length;
  if (stop === 'owner_stopped') {
    ledger.unfinished_at_stop = journal.unfinishedAtStop();
    const returned = new Set(ledger.unfinished_at_stop.map(row => row.reservoir_id));
    ledger.waiting_cards = ledger.waiting_cards.filter(row => !returned.has(row.reservoir_id));
    ledger.remaining += returned.size;
  }
  const sealed = new Set(finished.map(card => card.claim.reservoir_id));
  const unfinishedWaits = ledger.waiting_cards.filter(card => !sealed.has(card.reservoir_id)).length;
  ledger.inspected += unfinishedWaits;
  ledger.dispositions.pending_evidence += unfinishedWaits;
  const prepared = {
    effectiveBatchId: batchId,
    effectiveAsOf: asOfDate,
    boundBatch: attachStoreDiscoveryProvenance({ schema_version: 1, profile_revision: profile.revision,
      as_of_date: asOfDate, candidates: cards.map(card => card.candidate) }, store),
    storedNotesByFormId: new Map(cards.map(card => [card.form.form_id, card.notes])),
    reviewFilesByCandidateId: new Map(cards.map(card => [card.form.form_id, card.reviewFiles])),
    storedPackagingShortlist: cards.flatMap(card => card.packaging),
    verifiedRawAsinCount: cards.reduce((sum, card) => sum + card.rawAsins, 0),
  };
  const published = await publishPreparedLiveBatch({ store, profile, prepared, reportDir, batchOutPath, selectionLedger: ledger });
  journal.assertOwner();
  const forms = delivered.map(({ form }) => ({ form_id: form.form_id, spec_version: form.spec_version, spec_sha256: form.spec_sha256 }));
  if (published.scored.qualifying_order.length !== forms.length ||
      delivered.some((card, index) => !card.review || published.scored.qualifying_order[index] !== card.form.form_id)) {
    throw new Error('Published qualifying roster differs from the Gate-4 set.');
  }
  const recorded = { status: stop, batch_id: batchId, selection_ledger: ledger, outputs: {
    'index.html': published.html_sha256, 'result.json': published.result_sha256, 'receipt.json': published.receipt_json_sha256,
  } };
  store.reservoir.commitVerifiedReportPresentation({
    report_dir: reportDir, forms, report_html_sha256: published.html_sha256, result_json_sha256: published.result_sha256,
    stopped_batch_id: stop === 'owner_stopped' ? batchId : null,
    receipt_json_sha256: published.receipt_json_sha256, astra_review_id: delivered.length === 1 ? delivered[0].review.reviewId :
      sha256Hex(canonicalJson(delivered.map(card => [card.form.form_id,card.review.receiptSha]))),
  }, () => {
    journal.assertOwner();
    journal.complete(recorded, unshown);
  });
  return recorded;
}
