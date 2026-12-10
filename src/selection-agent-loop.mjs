import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { extractSpApiFinalistCalibration } from './adapters/sp-api.mjs';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { assertNonemptyString } from './contracts.mjs';
import { attachStoreDiscoveryProvenance } from './discovery.mjs';
import { publishPreparedLiveBatch } from './live-assembly.mjs';
import { toUsSiteCalendarDate } from './observations.mjs';
import { collectDiscoverySources, readHandoff, refillReservoir } from './selection-loop-intake.mjs';
import { investigate } from './selection-loop-investigation.mjs';
import { createSelectionExecutors } from './selection-review.mjs';
import { buildRunLedger } from './selection-ledger.mjs';
import { SelectionRunJournal } from './selection-loop-journal.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';


function resumeBlockedSurface(store, handoff, baseDir) {
  const previous = store.reservoir.getActivePause();
  if (!previous || !handoff) return previous;
  const verified = readHandoff(handoff, baseDir, 'resume_surface');
  if (!previous.surface_id) {
    store.resumeQueue('gate1b_1688_queue', verified);
    return store.reservoir.getActivePause();
  }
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
  } else if (verified.surface_id === '1688') {
    store.resumeQueue('gate1b_1688_queue', verified);
  }
  store.db
    .prepare("UPDATE surface_pause_state SET status='active', paused_form_id=NULL, pause_reason=NULL, updated_at=? WHERE surface_id=?")
    .run(store._now(), verified.surface_id);
  return store.reservoir.getActivePause();
}

function resourcePool(slots) {
  const waiting = [];
  return async work => {
    if (slots > 0) slots--;
    else await new Promise(resolve => waiting.push(resolve));
    try {
      return await work();
    } finally {
      if (waiting.length) waiting.shift()();
      else slots++;
    }
  };
}

export async function runSelectionAgentLoop({
  store, profile, batchId, reportDir, dbPath = store.dbPath, specBaseDir,
  asOfDate, limit, maxWaves = null, apiConcurrency, step5Concurrency, stopRequested = false, takeover = false,
  evidenceDir,
  manifest = {}, batchStartedAt = manifest.batch_started_at, batchCompletedAt = manifest.batch_completed_at,
  providers = {}, testHooks = {}, receiptStoreDir = manifest.receipt_store_dir ?? null, serviceTier,
  openaiHooks, batchOutPath = null, enrichBatchFn = null, resumeSurface = manifest.resume_surface,
}) {
  assertNonemptyString(batchId, 'batchId');
  const prior = store.db.prepare('SELECT * FROM selection_runs WHERE batch_id=?').get(batchId);
  const storedContext = JSON.parse(prior?.context_json ?? '{}');
  apiConcurrency = apiConcurrency ?? storedContext.apiConcurrency ?? 4;
  evidenceDir = evidenceDir ? resolve(evidenceDir) : storedContext.evidenceDir;
  step5Concurrency = step5Concurrency ?? storedContext.step5Concurrency ?? 2;
  serviceTier = serviceTier ?? storedContext.serviceTier ?? 'default';
  reportDir = reportDir ?? prior?.report_dir;
  assertNonemptyString(reportDir, 'reportDir');
  profile = profile ?? storedContext.profile;
  if (!profile || (storedContext.profile && canonicalJson(profile) !== canonicalJson(storedContext.profile))) {
    throw new Error('续跑必须沿用同一份评分配置。');
  }
  const nowIso = store._now();
  asOfDate = asOfDate ?? prior?.as_of_date ?? toUsSiteCalendarDate(nowIso) ?? nowIso.slice(0, 10);
  limit = limit ?? prior?.target ?? BUSINESS_THRESHOLDS.default_qualifying_card_limit;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('limit must be a positive integer >= 1.');
  if (!Number.isSafeInteger(step5Concurrency) || step5Concurrency < 1) throw new TypeError('step5-concurrency must be a positive integer.');
  if (!Number.isSafeInteger(apiConcurrency) || apiConcurrency < 1) throw new TypeError('api-concurrency must be a positive integer.');
  if (maxWaves != null && (!Number.isSafeInteger(maxWaves) || maxWaves < 0)) throw new TypeError('maxWaves must be a nonnegative integer.');
  const journal = new SelectionRunJournal(store, batchId, asOfDate, limit, reportDir, {
    startedAt: batchStartedAt, completedAt: batchCompletedAt,
  });
  specBaseDir = specBaseDir != null ? resolve(specBaseDir) : (storedContext.specBaseDir ?? process.cwd());
  receiptStoreDir = receiptStoreDir ? resolve(specBaseDir,receiptStoreDir) : storedContext.receiptStoreDir;
  const run = prior?.delivery_json ? prior : journal.acquire({ limit, stop: stopRequested, takeover,
    context: { profile, specBaseDir, evidenceDir, receiptStoreDir, apiConcurrency, step5Concurrency, serviceTier } });
  if (run.delivery_json) {
    const saved = JSON.parse(run.delivery_json);
    for (const [name, hash] of Object.entries(saved.outputs)) {
      if (sha256Hex(readFileSync(resolve(reportDir, name))) !== hash) throw new Error('Previously delivered report changed: ' + name);
    }
    return { ...saved, replayed: true };
  }
  if (!journal.token) return { status: run.status, batch_id: batchId };
  const options = {
    store, profile, batchId, asOfDate, dbPath, specBaseDir, manifest, providers, testHooks, journal,
    enrichBatchFn, receiptStoreDir, serviceTier, evidenceDir,
    ...createSelectionExecutors({ store, providers, journal, testHooks, receiptStoreDir, openaiHooks, serviceTier, profile, specBaseDir }),
  };
  providers = options.providers;
  providers.wave ??= async context => {
    const declared = typeof providers.discoverySources === 'function'
      ? await providers.discoverySources({ asOfDate, ...store.reservoir.discoveryContext() })
      : providers.discoverySources ?? manifest.discovery_sources;
    return collectDiscoverySources(store, context, declared, specBaseDir, { connected: Boolean(providers.callTool || providers.providerLookup),
      accountScope: providers.accountScope, supports: providers.supports });
  };
  let cursor = { stepId: 'reservoir', waveId: null, claim: null };
  const working = new Map();
  let backgroundFailure;
  let surfacePause;
  const stopSurface = (at, error) => {
    if (error.surface_id && journal.isOwner()) surfacePause = journal.pause(at, error);
  };
  const apiPool = resourcePool(apiConcurrency);
  const browser1688Pool = resourcePool(1);
  const deepAuditPool = resourcePool(step5Concurrency);
  const runStage = (pool, at, work) => pool(async () => {
    journal.beforeDispatch();
    try {
      return await work();
    } catch (error) {
      stopSurface(at, error);
      throw error;
    }
  });
  const launch = claim => {
    const next = { claim, stepId: 'investigate', waveId: null };
    const id = claim.reservoir_id;
    const runObservation = (usesBrowser, work) => runStage(usesBrowser ? browser1688Pool : apiPool, next, work);
    const task = investigate(claim, { ...options, runObservation }, next)
      .then(async result => {
        if (result.background) result = await runStage(deepAuditPool, next, result.background);
        if (!result.continueForeground) journal.finishCard(result);
      })
      .catch(error => {
        stopSurface(next, error);
        backgroundFailure ??= { cursor: next, error };
      })
      .finally(() => working.delete(id));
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
    while (!run.dispatch_frozen && journal.isOwner() && !backgroundFailure) {
      if (working.size >= apiConcurrency + 1 + step5Concurrency) {
        await Promise.race(working.values());
        continue;
      }
      const claim = journal.nextClaim(working);
      if (!claim) {
        const passed = store.db.prepare('SELECT COUNT(*) AS n FROM selection_run_cards WHERE batch_id=? AND gate4_delivered=1').get(batchId).n;
        if (passed >= limit) break;
        const waves = journal.waves();
        const exhausted = waves.some(wave => wave.status === 'exhausted');
        const completedWaves = waves.filter(wave => ['complete','exhausted'].includes(wave.status)).length;
        const atMaxWaves = maxWaves != null && completedWaves >= maxWaves;
        const refillReady = providers.wave || manifest.waves?.[completedWaves] || waves.some(wave => ['active','paused_error'].includes(wave.status));
        if (working.size && (passed + working.size >= limit || exhausted || atMaxWaves || !refillReady)) {
          await Promise.race(working.values());
          continue;
        }
        if (exhausted || atMaxWaves) { stop = exhausted ? 'sources_exhausted' : 'max_waves'; break; }
        cursor = { stepId: 'reservoir', waveId: null, claim: null };
        await refillReservoir({ store, manifest, providers, journal, cursor, specBaseDir, day: asOfDate,
          providerLookup: options.lookupFor?.(),
          runProvider: (provider, work) => runStage(provider === '1688_browser' ? browser1688Pool : apiPool, cursor, work) });
        continue;
      }
      cursor = { claim, stepId: 'investigate', waveId: null };
      if (journal.useUnpresentedApproval(claim)) continue;
      launch(claim);
    }
    if (working.size) await Promise.allSettled(working.values());
    if (backgroundFailure) { cursor = backgroundFailure.cursor; throw backgroundFailure.error; }
    journal.assertOwner();
    cursor = { stepId: 'publish_report', publishOutcome: stop, waveId: null, claim: null };
    return await publishSelectionRun(journal, { store, profile, asOfDate, batchId, reportDir, limit, stop, batchOutPath });
  } catch (error) {
    stopSurface(cursor, error);
    if (working.size) await Promise.allSettled(working.values());
    if (surfacePause) return surfacePause;
    if (backgroundFailure && !cursor.claim) ({ cursor, error } = backgroundFailure);
    if (!journal.isOwner()) return { status: 'superseded', batch_id: batchId };
    return journal.pause(cursor, error);
  }
}

async function publishSelectionRun(journal, { store, profile, asOfDate, batchId, reportDir, limit, stop, batchOutPath }) {
  const locked = store.db.prepare(`UPDATE selection_runs SET status='publishing', dispatch_frozen=1, checkpoint_json=?
    WHERE batch_id=? AND worker_token=?`).run(JSON.stringify({ step_id: 'publish_report', publish_outcome: stop }), batchId, journal.token);
  if (locked.changes !== 1) throw new Error('报告发布已由接管进程负责。');
  const finished = journal.sealedCards();
  const approved = finished.filter(card => card.score.qualification.counts_toward_target);
  const delivered = approved.slice(0, limit);
  const unshown = approved.slice(limit);
  const cards = finished.filter(card => !card.score.qualification.counts_toward_target || delivered.includes(card));
  const ledger = buildRunLedger(journal, cards, limit);
  ledger.inspected = finished.length;
  ledger.remaining += unshown.length;
  if (stop === 'owner_stopped') {
    ledger.unfinished_at_stop = journal.unfinishedAtStop();
    for (const row of ledger.unfinished_at_stop) {
      if (row.destination === 'queued') ledger.remaining++;
      else ledger.dispositions.pending_evidence++;
    }
  }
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
  const ids = new Set(published.scored.qualifying_order);
  if (ids.size !== forms.length || published.scored.qualifying_order.length !== ids.size ||
      delivered.some(card => !card.review || !ids.has(card.form.form_id))) {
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
