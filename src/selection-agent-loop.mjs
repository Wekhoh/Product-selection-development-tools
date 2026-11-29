import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { extractSpApiFinalistCalibration } from './adapters/sp-api.mjs';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { assertNonemptyString } from './contracts.mjs';
import { attachStoreDiscoveryProvenance } from './discovery.mjs';
import { publishPreparedLiveBatch } from './live-assembly.mjs';
import { readHandoff, refillReservoir } from './selection-loop-intake.mjs';
import { investigate } from './selection-loop-investigation.mjs';
import { SelectionRunJournal } from './selection-loop-journal.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';

function disposition({ score }) {
  return score.effective_disposition ?? score.qualification?.mode ?? 'pending_evidence';
}

function buildLedger(journal, processed, limit) {
  const records = processed.filter(r => !r.duplicate);
  const waves = journal.waves().map(row => ({ wave_id: row.wave_id, ...JSON.parse(row.channel_outcomes_json) }));
  const waveIds = new Set(waves.map(w => w.wave_id));
  const qualifying = records.filter(r => r.score.qualification.counts_toward_target);
  const newlyDelivered = qualifying.filter(r =>
    waveIds.has(JSON.parse(r.claim.merge_provenance_json)[0].wave_id),
  ).length;
  const dispositions = {
    crossing_30pct_interval: 0,
    packaging_redesign_shortlist: 0,
    private_mold_reserved: 0,
    pending_evidence: 0,
    hard_excluded: 0,
  };
  const scratched = waves.flatMap(w =>
    (w.gate0_skipped ?? []).map(hit => ({ label: hit.label, step: 'Gate 0', reason: hit.reason })),
  );
  for (const r of records) {
    const bucket = disposition(r);
    if (Object.hasOwn(dispositions, bucket)) dispositions[bucket]++;
    if (bucket === 'hard_excluded' || bucket === 'deferred') {
      const failed = (r.score.screening?.conditions ?? []).filter(c => ['fail', 'defer'].includes(c.status));
      scratched.push({
        form_id: r.form.form_id,
        label: r.score.label,
        step: r.review ? 'Gate 4' : '筛查',
        reason: failed.map(c => c.reason).join('，') || r.score.qualification.reasons.join('，'),
        target_goods_cny_for_30pct: r.gate?.target_goods_cny_for_30pct ?? null,
      });
    }
  }
  return {
    target: limit,
    delivered: qualifying.length,
    new_delivered: newlyDelivered,
    stock_delivered: qualifying.length - newlyDelivered,
    inspected: records.length,
    dispositions,
    scratched,
    waves,
    remaining: journal.db.prepare("SELECT COUNT(*) AS n FROM reservoir_items WHERE status='queued'").get().n,
    deep_research: journal.store.reservoir.listDeepResearchFolder().length,
  };
}

function closeClaim(store, r) {
  const id = r.claim.reservoir_id;
  if (!r.duplicate && !r.review && ['hard_excluded', 'deferred'].includes(disposition(r))) {
    const ban = store.reservoir.productExclusionReason(r.form.form_id);
    store.reservoir.scratchReservoirItem(id, {
      ...r.form,
      scratch_scope: ban ? 'product_permanent' : 'spec_version_only',
      scratch_reason_code: ban ?? disposition(r),
    });
    return;
  }
  store.db
    .prepare('UPDATE reservoir_items SET status=?,updated_at=? WHERE reservoir_id=?')
    .run(
      !r.duplicate && r.score.qualification.counts_toward_target ? 'promoted_qualifying' : 'parked_pending_pool',
      store._now(),
      id,
    );
}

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
    .prepare("UPDATE surface_pause_state SET status='active', updated_at=? WHERE surface_id=?")
    .run(store._now(), verified.surface_id);
  return store.reservoir.getActivePause();
}

export async function runSelectionAgentLoop({
  store,
  profile,
  batchId,
  reportDir,
  dbPath = store.dbPath,
  specBaseDir = process.cwd(),
  asOfDate = store._now().slice(0, 10),
  limit = BUSINESS_THRESHOLDS.default_qualifying_card_limit,
  maxWaves = null,
  manifest = {},
  providers = {},
  testHooks = {},
  receiptStoreDir = null,
  batchOutPath = null,
  enrichBatchFn = null,
  resumeSurface = manifest.resume_surface,
}) {
  assertNonemptyString(batchId, 'batchId');
  assertNonemptyString(reportDir, 'reportDir');
  if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('limit must be a positive integer >= 1.');
  if (maxWaves != null && (!Number.isSafeInteger(maxWaves) || maxWaves < 0))
    throw new TypeError('maxWaves must be a nonnegative integer.');
  const journal = new SelectionRunJournal(store, batchId, asOfDate, limit, reportDir);
  if (journal.run.delivery_json) {
    const saved = JSON.parse(journal.run.delivery_json);
    for (const [name, hash] of Object.entries(saved.outputs)) {
      if (sha256Hex(readFileSync(resolve(reportDir, name))) !== hash)
        throw new Error('Previously delivered report changed: ' + name);
    }
    return { ...saved, replayed: true };
  }
  const options = {
    store,
    profile,
    batchId,
    asOfDate,
    dbPath,
    specBaseDir,
    manifest,
    providers,
    testHooks,
    journal,
    enrichBatchFn,
    receiptStoreDir: receiptStoreDir ? resolve(specBaseDir, receiptStoreDir) : null,
  };
  const cursor = { stepId: 'reservoir', waveId: null, claim: null };
  const processed = [],
    unprocessed = journal.claims();
  let stop = 'complete';
  try {
    const blocked = resumeBlockedSurface(store, resumeSurface, specBaseDir);
    if (blocked)
      return {
        status: 'paused',
        batch_id: batchId,
        checkpoint: {
          ...JSON.parse(journal.run.checkpoint_json ?? '{}'),
          surface_id: blocked.surface_id ?? '1688',
          code: blocked.status,
          form_id: blocked.paused_form_id,
          reason: blocked.pause_reason,
        },
      };
    let count = 0;
    while (count < limit) {
      cursor.waveId = null;
      cursor.claim = unprocessed.shift() ?? store.reservoir.claimNextReservoirItem(batchId);
      if (!cursor.claim) {
        const waves = journal.waves();
        if (waves.some(w => w.status === 'exhausted')) {
          stop = 'sources_exhausted';
          break;
        }
        if (maxWaves != null && waves.filter(w => w.status !== 'paused_error').length >= maxWaves) {
          stop = 'max_waves';
          break;
        }
        await refillReservoir({ store, manifest, providers, journal, cursor, specBaseDir, day: asOfDate });
        continue;
      }
      const result = await investigate(cursor.claim, options, cursor);
      processed.push(result);
      if (result.score?.qualification.counts_toward_target === true) count++;
    }
    cursor.claim = null;
    cursor.stepId = 'publish_report';
    const ledger = buildLedger(journal, processed, limit);
    const cards = processed.filter(r => !r.duplicate);
    const assembled = cards.map(r => r.prepared);
    const prepared = {
      effectiveBatchId: batchId,
      effectiveAsOf: asOfDate,
      boundBatch: attachStoreDiscoveryProvenance(
        {
          ...(assembled[0]?.boundBatch ?? {}),
          schema_version: 1,
          profile_revision: profile.revision,
          candidates: assembled.flatMap(p => p.boundBatch.candidates),
        },
        store,
      ),
      storedNotesByFormId: new Map(assembled.flatMap(p => [...p.storedNotesByFormId])),
      storedPackagingShortlist: assembled.flatMap(p => p.storedPackagingShortlist),
      verifiedRawAsinCount: assembled.reduce((sum, p) => sum + p.verifiedRawAsinCount, 0),
    };
    const published = await publishPreparedLiveBatch({
      store,
      profile,
      prepared,
      reportDir,
      batchOutPath,
      selectionLedger: ledger,
    });
    const delivered = cards.filter(r => r.score.qualification.counts_toward_target);
    const forms = delivered.map(r => ({
      form_id: r.form.form_id,
      spec_version: r.form.spec_version,
      spec_sha256: r.form.spec_sha256,
    }));
    const ids = new Set(published.scored.qualifying_order);
    if (
      ids.size !== delivered.length ||
      published.scored.qualifying_order.length !== ids.size ||
      delivered.some(r => !r.review || !ids.has(r.form.form_id))
    )
      throw new Error('Published qualifying roster differs from the Gate-4 set.');
    const attestation = delivered.map(r => [r.form.form_id, r.review.receiptSha]);
    const recorded = {
      status: stop,
      batch_id: batchId,
      selection_ledger: ledger,
      outputs: {
        'index.html': published.html_sha256,
        'result.json': published.result_sha256,
        'receipt.json': published.receipt_json_sha256,
      },
    };
    store.runInTransaction(() => {
      store.reservoir.commitVerifiedReportPresentation({
        report_dir: reportDir,
        forms,
        report_html_sha256: published.html_sha256,
        result_json_sha256: published.result_sha256,
        receipt_json_sha256: published.receipt_json_sha256,
        astra_review_id: delivered.length === 1 ? delivered[0].review.reviewId : sha256Hex(canonicalJson(attestation)),
      });
      for (const r of processed) closeClaim(store, r);
      journal.complete(recorded);
    });
    return recorded;
  } catch (error) {
    return journal.pause(cursor, error);
  }
}
