import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readCardArtifact, serializeCardArtifact } from './selection-artifacts.mjs';
import { sanitizeDiagnosticText } from './contracts.mjs';
import { selectionObservationWindow } from './observations.mjs';
import { canonicalJson } from './utils/objects.mjs';

export function assertBatchDispatchOpen(store, batchId) {
  if (batchId == null) return;
  const run = store.db.prepare('SELECT dispatch_frozen,delivery_json FROM selection_runs WHERE batch_id=?').get(batchId);
  if (!run || run.dispatch_frozen || run.delivery_json) {
    throw Object.assign(new Error('本批次已停止新请求。'), { code: 'SELECTION_DISPATCH_FROZEN' });
  }
}

export class SelectionRunJournal {
  constructor(store, batchId, day, limit, reportDir, { startedAt, completedAt } = {}) {
    this.store = store;
    this.batchId = batchId;
    this.db = store.db;
    const directory = resolve(reportDir);
    const now = store._now();
    const previous = this.db.prepare('SELECT * FROM selection_runs WHERE batch_id = ?').get(batchId);
    if (previous && (previous.as_of_date !== day || previous.report_dir !== directory || limit > previous.target)) {
      throw new Error('The existing batch has a different observation day, report directory or a lower agreed target.');
    }
    if ((previous?.batch_started_at && startedAt && Date.parse(previous.batch_started_at) !== Date.parse(startedAt)) ||
        (previous?.batch_completed_at && completedAt && Date.parse(previous.batch_completed_at) !== Date.parse(completedAt))) {
      throw new Error('The resumed batch has a different observation window.');
    }
    const start = previous?.batch_started_at ?? startedAt ?? (day === now.slice(0, 10) ? now : day + 'T00:00:00Z');
    // Only historical manifests without timestamps use their declared observation day.
    // A paused live run keeps its open end even when resumed on a later calendar date.
    const historicalDayOnly = !previous?.batch_started_at && startedAt == null && day < now.slice(0, 10);
    const end = previous?.batch_completed_at ?? completedAt ?? (historicalDayOnly ? day + 'T23:59:59.999Z' : null);
    selectionObservationWindow({ startedAt: start, completedAt: end ?? now, now });
    this.db
      .prepare(`INSERT INTO selection_runs(batch_id, as_of_date, target, report_dir, status, updated_at, batch_started_at, batch_completed_at)
      VALUES(?, ?, ?, ?, 'active', ?, ?, ?) ON CONFLICT(batch_id) DO UPDATE SET
        batch_started_at=COALESCE(selection_runs.batch_started_at, excluded.batch_started_at),
        batch_completed_at=COALESCE(selection_runs.batch_completed_at, excluded.batch_completed_at)`)
      .run(batchId, day, limit, directory, now, start, end);
    this.run = this.db.prepare('SELECT * FROM selection_runs WHERE batch_id = ?').get(batchId);
    this.startedAt = this.run.batch_started_at;
    this.completedAt = this.run.batch_completed_at;
  }

  acquire({ limit, stop, takeover, context }) {
    return this.store.runInTransaction(() => {
      const run = this.db.prepare('SELECT * FROM selection_runs WHERE batch_id=?').get(this.batchId);
      if (run.delivery_json || (run.status === 'publishing' && run.worker_token && !takeover)) return run;
      const frozen = !!(run.dispatch_frozen || stop || limit < run.target);
      if (limit > run.target) throw new Error('The batch target has already been reduced.');
      if (run.worker_token && !takeover && !frozen) throw new Error('此批次已有人续办；status 可直读在途动作。');
      this.token = randomUUID();
      this.db.prepare(`UPDATE selection_runs SET target=?,dispatch_frozen=?,worker_token=?,context_json=COALESCE(context_json,?),
        status=?,updated_at=? WHERE batch_id=?`)
        .run(limit, Number(frozen), this.token, JSON.stringify(context), frozen ? 'closing' : 'active', this.store._now(), this.batchId);
      this.run = this.db.prepare('SELECT * FROM selection_runs WHERE batch_id=?').get(this.batchId);
      return this.run;
    });
  }

  isOwner() {
    return this.db.prepare('SELECT worker_token FROM selection_runs WHERE batch_id=?').get(this.batchId)?.worker_token === this.token;
  }

  assertOwner() {
    if (!this.isOwner()) throw Object.assign(new Error('批次已交接给收口或恢复进程。'), { code: 'BATCH_TAKEN_OVER' });
  }

  beforeDispatch() {
    this.assertOwner();
    assertBatchDispatchOpen(this.store, this.batchId);
  }

  card(claim) {
    return this.db.prepare('SELECT * FROM selection_run_cards WHERE batch_id=? AND reservoir_id=?')
      .get(this.batchId, claim.reservoir_id);
  }

  progress(claim, nextAction, { entry, sourceDir, sourced, prequalified } = {}) {
    this.assertOwner();
    const encoded = entry == null ? null : serializeCardArtifact(this.db, entry);
    this.store.runInTransaction(() => {
      this.assertOwner();
      this.db.prepare(`INSERT INTO selection_run_cards(batch_id,reservoir_id,next_action,entry_json,source_dir,
        sourcing_passed,step5_prequalified,updated_at) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(batch_id,reservoir_id) DO UPDATE SET next_action=excluded.next_action,
        entry_json=COALESCE(excluded.entry_json,selection_run_cards.entry_json),
        source_dir=COALESCE(excluded.source_dir,selection_run_cards.source_dir),
        sourcing_passed=COALESCE(?,selection_run_cards.sourcing_passed),
        step5_prequalified=COALESCE(?,selection_run_cards.step5_prequalified), updated_at=excluded.updated_at`)
      .run(this.batchId, claim.reservoir_id, nextAction, encoded, sourceDir ?? null, Number(!!sourced),
        Number(!!prequalified), this.store._now(), sourced == null ? null : Number(sourced),
        prequalified == null ? null : Number(prequalified));
    });
  }

  savedEntry(card) {
    return card?.entry_json ? readCardArtifact(this.db, card.entry_json) : null;
  }

  nextClaim(working) {
    return this.store.runInTransaction(() => {
      this.beforeDispatch();
      const claims = this.claims();
      const active = claims.filter(item => ['investigating','paused_external'].includes(item.status));
      const resume = active.find(item => !working.has(item.reservoir_id));
      if (resume) return resume;
      const claim = this.store.reservoir.claimNextReservoirItem(this.batchId);
      if (claim) this.progress(claim, 'investigate');
      return claim;
    });
  }

  finishCard(result) {
    this.assertOwner();
    const { claim, form, review, score, gate, prepared, duplicate } = result;
    const disposition = duplicate ? 'already_decided' : (score.effective_disposition ?? score.qualification?.mode ?? 'pending_evidence');
    const qualifying = !duplicate && score.qualification.counts_toward_target;
    if (qualifying && !review) throw new Error('交付名额需要本规格已核 Gate-4 回执。');
    const publishedCard = duplicate ? { duplicate: true } : {
      candidate: prepared.boundBatch.candidates[0],
      notes: prepared.storedNotesByFormId.get(form.form_id) ?? [],
      reviewFiles: prepared.reviewFilesByCandidateId.get(form.form_id) ?? [],
      packaging: prepared.storedPackagingShortlist, rawAsins: prepared.verifiedRawAsinCount,
      score, gate, review: review ? { reviewId: review.reviewId, receiptSha: review.receiptSha } : null,
    };
    const decision = serializeCardArtifact(this.db, publishedCard);
    this.store.runInTransaction(() => {
      this.assertOwner();
      this.progress(claim, 'sealed', result.reviewCheckpoint ?? result.checkpoint);
      if (result.reviewCheckpoint) {
        const { reviewId, receiptSha } = result.reviewCheckpoint;
        this.step(claim, 'Gate4', 'recalculation_required', { ref: reviewId, sha256: receiptSha });
      } else if (review) {
        this.step(claim, 'Gate4', 'complete', { ref: review.reviewId, sha256: review.receiptSha });
      }
      this.db.prepare(`UPDATE selection_run_cards SET decision_json=?,disposition=?,gate4_delivered=?
        WHERE batch_id=? AND reservoir_id=?`).run(decision, disposition, Number(qualifying), this.batchId, claim.reservoir_id);
      if (!duplicate && ['hard_excluded','deferred'].includes(disposition)) {
        const ban = this.store.reservoir.productExclusionReason(form.form_id);
        this.store.reservoir.scratchReservoirItem(claim.reservoir_id, { ...form,
          scratch_scope: ban ? 'product_permanent' : 'spec_version_only', scratch_reason_code: ban ?? disposition });
      } else {
        this.db.prepare('UPDATE reservoir_items SET status=?,manual_recheck_requested=0,updated_at=? WHERE reservoir_id=?')
          .run(qualifying ? 'promoted_qualifying' : 'parked_pending_pool', this.store._now(), claim.reservoir_id);
      }
    });
  }

  sealedCards() {
    const outcomes = [];
    for (const row of this.db.prepare(`SELECT r.*,c.decision_json FROM selection_run_cards c JOIN reservoir_items r USING(reservoir_id)
      WHERE c.batch_id=? AND c.next_action='sealed' ORDER BY r.claim_sequence`).iterate(this.batchId)) {
      const { decision_json, ...claim } = row;
      const decision = readCardArtifact(this.db, decision_json);
      if (decision.duplicate) continue;
      const form = this.store.getCandidateForm(claim.form_id);
      if (form?.spec_version !== claim.target_spec_version || form.spec_sha256 !== claim.inspected_spec_sha256) {
        throw new Error('封存规格已变更，不能沿用原终审交付。');
      }
      outcomes.push({ ...decision, claim, form });
    }
    return outcomes;
  }

  observationWindow() {
    const now = this.store._now();
    return selectionObservationWindow({ startedAt: this.startedAt, completedAt: this.completedAt ?? now, now });
  }

  claims() {
    return this.db
      .prepare('SELECT *, manual_recheck_requested AS recheck_requested FROM reservoir_items WHERE claim_batch_id = ? ORDER BY claim_sequence')
      .all(this.batchId);
  }

  bindForm(claim, form, cardAsOfDate) {
    if (
      (claim.form_id != null && claim.form_id !== form.form_id) ||
      (claim.target_spec_version != null && claim.target_spec_version !== form.spec_version) ||
      (claim.inspected_spec_sha256 != null && claim.inspected_spec_sha256 !== form.spec_sha256)
    ) {
      throw new Error('Investigation and claimed reservoir specification differ.');
    }
    this.db
      .prepare(`UPDATE reservoir_items SET form_id = ?, target_spec_version = ?, inspected_spec_sha256 = ?, card_as_of_date = ?
      WHERE reservoir_id = ? AND claim_batch_id = ?`)
      .run(form.form_id, form.spec_version, form.spec_sha256, cardAsOfDate, claim.reservoir_id, this.batchId);
    Object.assign(claim, {
      form_id: form.form_id,
      target_spec_version: form.spec_version,
      inspected_spec_sha256: form.spec_sha256,
      card_as_of_date: cardAsOfDate,
    });
  }

  step(claim, stepId, status, artifact = null) {
    if (!claim?.form_id || !claim.target_spec_version) return;
    this.db
      .prepare(`INSERT INTO step_checkpoints(form_id, spec_version, step_id, status, artifact_ref, artifact_sha256, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(form_id, spec_version, step_id) DO UPDATE SET
      status=excluded.status, artifact_ref=excluded.artifact_ref, artifact_sha256=excluded.artifact_sha256, updated_at=excluded.updated_at`)
      .run(
        claim.form_id,
        claim.target_spec_version,
        stepId,
        status,
        artifact?.ref ?? null,
        artifact?.sha256 ?? null,
        this.store._now(),
      );
  }

  waves() {
    return this.db.prepare('SELECT * FROM discovery_waves WHERE batch_id = ? ORDER BY rowid').all(this.batchId);
  }

  beginWave(waveId, pending) {
    if (pending && pending.wave_id !== waveId) {
      if (pending.planned_queries_json !== '[]')
        throw new Error('Resume the existing partially executed discovery wave first.');
      this.db
        .prepare('UPDATE discovery_waves SET wave_id=? WHERE wave_id=? AND batch_id=?')
        .run(waveId, pending.wave_id, this.batchId);
    }
    const prior = this.db.prepare('SELECT batch_id,status FROM discovery_waves WHERE wave_id=?').get(waveId);
    if (prior && (prior.batch_id !== this.batchId || !['active','paused_error'].includes(prior.status))) {
      throw new Error('The next discovery wave must use a fresh wave_id.');
    }
  }

  saveWave(waveId, status, { plans = [], outcomes = {}, plannerAttempt = null } = {}) {
    const previous = this.db.prepare('SELECT batch_id,status FROM discovery_waves WHERE wave_id = ?').get(waveId);
    if (previous && (previous.batch_id !== this.batchId || !['active','paused_error'].includes(previous.status))) {
      throw new Error('A completed discovery wave or a wave from another batch cannot be overwritten.');
    }
    const now = this.store._now();
    this.db
      .prepare(`INSERT INTO discovery_waves(wave_id,batch_id,trigger_reason,planner_attempt_id,
      planned_queries_json,channel_outcomes_json,status,created_at,completed_at)
      VALUES(?,?, 'reservoir_empty',?,?,?,?,?,?) ON CONFLICT(wave_id) DO UPDATE SET
      planner_attempt_id=excluded.planner_attempt_id, planned_queries_json=excluded.planned_queries_json,
      channel_outcomes_json=excluded.channel_outcomes_json,status=excluded.status,completed_at=excluded.completed_at`)
      .run(
        waveId,
        this.batchId,
        plannerAttempt,
        canonicalJson(plans),
        canonicalJson(outcomes),
        status,
        now,
        ['active','paused_error'].includes(status) ? null : now,
      );
  }

  pause({ claim, stepId: activeStep, waveId, publishOutcome }, error) {
    const stepId = error.step_id ?? activeStep;
    const surface = error.surface_id;
    const isSurfacePause =
      surface === 'sp_api'
        ? error.code === 'SP_API_UNAVAILABLE_PAUSED'
        : ['1688', 'reddit', 'pinterest', 'etsy'].includes(surface) &&
          ['CAPTCHA_PAUSED', 'LOGIN_EXPIRED_PAUSED'].includes(error.code);
    const checkpoint = {
      step_id: stepId,
      form_id: claim?.form_id ?? null,
      spec_version: claim?.target_spec_version ?? null,
      reservoir_id: claim?.reservoir_id ?? null,
      wave_id: waveId ?? null,
      code: isSurfacePause ? error.code : 'EVIDENCE_OR_TOOL_ERROR',
      reason: sanitizeDiagnosticText(String(error.message || error)),
      ...(isSurfacePause ? { surface_id: surface } : {}),
      ...(publishOutcome ? { publish_outcome: publishOutcome } : {}),
    };
    this.store.runInTransaction(() => {
      if (this.token) this.assertOwner();
      this.step(claim, stepId, 'paused');
      if (claim && this.token) this.progress(claim, stepId);
      if (isSurfacePause) {
        this.db
          .prepare(`INSERT INTO surface_pause_state(surface_id,status,paused_form_id,pause_reason,updated_at)
          VALUES(?,?,?,?,?) ON CONFLICT(surface_id) DO UPDATE SET status=excluded.status, paused_form_id=excluded.paused_form_id,
          pause_reason=excluded.pause_reason, updated_at=excluded.updated_at`)
          .run(surface, error.code, checkpoint.form_id, checkpoint.reason, this.store._now());
      }
      if (claim)
        this.db
          .prepare("UPDATE reservoir_items SET status='paused_external' WHERE reservoir_id=? AND claim_batch_id=?")
          .run(claim.reservoir_id, this.batchId);
      this.db
        .prepare("UPDATE selection_runs SET status='paused', worker_token=NULL, checkpoint_json=?, updated_at=? WHERE batch_id=?")
        .run(canonicalJson(checkpoint), this.store._now(), this.batchId);
    });
    return { status: 'paused', batch_id: this.batchId, checkpoint };
  }

  unfinishedAtStop() {
    return this.db.prepare(`SELECT r.reservoir_id, r.form_id, r.target_spec_version AS spec_version,
      COALESCE(c.next_action,'investigate') AS next_action,
      CASE WHEN r.form_id IS NOT NULL OR EXISTS
        (SELECT 1 FROM selection_card_attempts a WHERE a.batch_id=r.claim_batch_id AND a.reservoir_id=r.reservoir_id)
        THEN 'parked_pending_pool' ELSE 'queued' END AS destination
      FROM reservoir_items r LEFT JOIN selection_run_cards c ON c.batch_id=r.claim_batch_id AND c.reservoir_id=r.reservoir_id
      WHERE r.claim_batch_id=? AND r.status IN ('investigating','paused_external') ORDER BY r.claim_sequence`).all(this.batchId);
  }

  complete(outcome) {
    const unfinished = outcome.selection_ledger?.unfinished_at_stop ?? [];
    if (unfinished.length) {
      const putBack = this.db.prepare(`UPDATE reservoir_items SET status=?, claim_batch_id=?, updated_at=?
        WHERE reservoir_id=? AND claim_batch_id=? AND status IN ('investigating','paused_external')`);
      const hold = this.db.prepare(`UPDATE selection_run_cards SET disposition='pending_evidence', updated_at=?
        WHERE batch_id=? AND reservoir_id=? AND decision_json IS NULL`);
      const now = this.store._now();
      for (const row of unfinished) {
        const pending = row.destination === 'parked_pending_pool';
        putBack.run(row.destination, pending ? this.batchId : null, now, row.reservoir_id, this.batchId);
        if (pending) hold.run(now, this.batchId, row.reservoir_id);
      }
    }
    this.db
      .prepare(
        'UPDATE selection_runs SET status=?, dispatch_frozen=1, worker_token=NULL, checkpoint_json=NULL, delivery_json=?, updated_at=?, batch_completed_at=COALESCE(batch_completed_at, ?) WHERE batch_id=?',
      )
      .run(outcome.status, canonicalJson(outcome), this.store._now(), this.store._now(), this.batchId);
  }
}
