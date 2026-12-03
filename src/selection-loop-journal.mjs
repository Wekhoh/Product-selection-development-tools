import { resolve } from 'node:path';
import { sanitizeDiagnosticText } from './contracts.mjs';
import { selectionObservationWindow } from './observations.mjs';
import { canonicalJson } from './utils/objects.mjs';

export class SelectionRunJournal {
  constructor(store, batchId, day, limit, reportDir, { startedAt, completedAt } = {}) {
    this.store = store;
    this.batchId = batchId;
    this.db = store.db;
    const directory = resolve(reportDir);
    const now = store._now();
    const previous = this.db.prepare('SELECT * FROM selection_runs WHERE batch_id = ?').get(batchId);
    if (previous && (previous.as_of_date !== day || previous.target !== limit || previous.report_dir !== directory)) {
      throw new Error('The existing batch_id has a different as_of_date, limit or report directory.');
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
    if (prior && (prior.batch_id !== this.batchId || prior.status !== 'paused_error')) {
      throw new Error('The next discovery wave must use a fresh wave_id.');
    }
  }

  saveWave(waveId, status, { plans = [], outcomes = {}, plannerAttempt = null } = {}) {
    const previous = this.db.prepare('SELECT batch_id,status FROM discovery_waves WHERE wave_id = ?').get(waveId);
    if (previous && (previous.batch_id !== this.batchId || previous.status !== 'paused_error')) {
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
        status === 'paused_error' ? null : now,
      );
  }

  pause({ claim, stepId: activeStep, waveId }, error) {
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
    };
    this.store.runInTransaction(() => {
      this.step(claim, stepId, 'paused');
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
        .prepare("UPDATE selection_runs SET status='paused', checkpoint_json=?, updated_at=? WHERE batch_id=?")
        .run(canonicalJson(checkpoint), this.store._now(), this.batchId);
    });
    return { status: 'paused', batch_id: this.batchId, checkpoint };
  }

  complete(outcome) {
    this.db
      .prepare(
        'UPDATE selection_runs SET status=?, checkpoint_json=NULL, delivery_json=?, updated_at=?, batch_completed_at=COALESCE(batch_completed_at, ?) WHERE batch_id=?',
      )
      .run(outcome.status, canonicalJson(outcome), this.store._now(), this.store._now(), this.batchId);
  }
}
