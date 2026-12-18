import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readCardArtifact, serializeCardArtifact } from './selection-artifacts.mjs';
import { sanitizeDiagnosticText } from './contracts.mjs';
import { selectionObservationWindow, toUsSiteCalendarDate } from './observations.mjs';
import { activeSelectionClaim, assertBatchDispatchOpen } from './store.mjs';
import { canonicalJson } from './utils/objects.mjs';
import { selectionWaitReason } from './selection-holds.mjs';
import { compareQualifyingScores } from './scoring.mjs';
import { syncFormGate1BLifecycle } from './live-assembly.mjs';

export { activeSelectionClaim, assertBatchDispatchOpen };

// Intake temporarily hides a saved target list. A later plain resume still needs it.
export function selectionRunScope({ intakeOnly, stage1Cards, investigateCards }) {
  if (intakeOnly) return { mode: 'intake_only', named: null };
  if (stage1Cards?.length) return { mode: 'named_market', named: stage1Cards };
  if (investigateCards?.length) return { mode: 'named_investigation', named: investigateCards };
  return { mode: 'default', named: null };
}

export class SelectionRunJournal {
  constructor(store, batchId, day, limit, reportDir, { startedAt, completedAt, existingRun } = {}) {
    this.store = store;
    this.batchId = batchId;
    this.db = store.db;
    const directory = resolve(reportDir);
    const now = store._now();
    const previous = existingRun ?? this.db.prepare('SELECT * FROM selection_runs WHERE batch_id = ?').get(batchId);
    if (previous && (previous.as_of_date !== day || previous.report_dir !== directory || limit > previous.target)) {
      throw new Error('The existing batch has a different observation day, report directory or a lower agreed target.');
    }
    if ((previous?.batch_started_at && startedAt && Date.parse(previous.batch_started_at) !== Date.parse(startedAt)) ||
        (previous?.batch_completed_at && completedAt && Date.parse(previous.batch_completed_at) !== Date.parse(completedAt))) {
      throw new Error('The resumed batch has a different observation window.');
    }
    const nowUsDay = toUsSiteCalendarDate(now) ?? now.slice(0, 10);
    const isCurrentBatchDay = day === nowUsDay || day === now.slice(0, 10);
    const start = previous?.batch_started_at ?? startedAt ?? (isCurrentBatchDay ? now : day + 'T00:00:00Z');
    // Only historical manifests without timestamps use their declared observation day.
    // A paused live run keeps its open end even when resumed on a later calendar date.
    const historicalDayOnly = !previous?.batch_started_at && startedAt == null && day < nowUsDay && day < now.slice(0, 10);
    const end = previous?.batch_completed_at ?? completedAt ?? (historicalDayOnly ? day + 'T23:59:59.999Z' : null);
    selectionObservationWindow({ startedAt: start, completedAt: end ?? now, now, allowCrossDayAdvance: end === null });
    this.run = previous;
    if (!previous?.batch_started_at || (!previous.batch_completed_at && end != null)) {
      this.db.prepare(`INSERT INTO selection_runs(batch_id, as_of_date, target, report_dir, status, updated_at, batch_started_at, batch_completed_at)
        VALUES(?, ?, ?, ?, 'active', ?, ?, ?) ON CONFLICT(batch_id) DO UPDATE SET
          batch_started_at=COALESCE(selection_runs.batch_started_at, excluded.batch_started_at),
          batch_completed_at=COALESCE(selection_runs.batch_completed_at, excluded.batch_completed_at)`)
        .run(batchId, day, limit, directory, now, start, end);
      this.run = this.db.prepare('SELECT * FROM selection_runs WHERE batch_id = ?').get(batchId);
    }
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
      // An unfinished legacy batch can receive its first supported FX quote on takeover.
      // Reuse the original observations. A changed ledger invalidates the signed review.
      const saved = JSON.parse(run.context_json ?? '{}');
      this.db.prepare(`UPDATE selection_runs SET target=?,dispatch_frozen=?,worker_token=?,context_json=?,
        status=?,updated_at=? WHERE batch_id=?`)
        .run(limit, Number(frozen), this.token, JSON.stringify({ ...saved, ...context }),
          frozen ? 'closing' : 'active', this.store._now(), this.batchId);
      if (!frozen && context.fxSnapshot && !saved.fxSnapshot) {
        const reopen = this.db.prepare(`UPDATE reservoir_items SET status='investigating',scratch_reason_code=NULL,updated_at=?
          WHERE claim_batch_id=? AND status IN ('promoted_qualifying','parked_pending_pool')
            AND reservoir_id IN (SELECT reservoir_id FROM selection_run_cards
              WHERE batch_id=? AND next_action='sealed' AND (sourcing_passed=1 OR disposition='crossing_30pct_interval')
                AND disposition NOT IN ('hard_excluded','deferred','private_mold_reserved'))
          RETURNING reservoir_id`).all(this.store._now(), this.batchId, this.batchId);
        for (const claim of reopen) {
          if (!this.card(claim)?.entry_json) throw new Error('重新核算需要原卡调查记录。');
          this.progress(claim, 'investigate', { sourced: false, prequalified: false });
        }
      }
      // A takeover can find the stopped card still in an active slot. Park just
      // that card, without changing its next action, evidence or payment record.
      for (const id of this.store.reservoir.unresolvedChargeCards(this.batchId)) {
        this.db.prepare(`UPDATE reservoir_items SET status='parked_pending_pool',
          scratch_reason_code='wait_request_reconciliation',updated_at=?
          WHERE claim_batch_id=? AND reservoir_id=? AND status IN ('investigating','paused_external')`)
          .run(this.store._now(), this.batchId, id);
      }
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
    this.store.runInTransaction(() => {
      if (this.token) this.assertOwner();
      const encoded = entry == null ? null : serializeCardArtifact(this.db, entry);
      this.db.prepare(`INSERT INTO selection_run_cards(batch_id,reservoir_id,next_action,entry_json,source_dir,
        sourcing_passed,step5_prequalified,updated_at) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(batch_id,reservoir_id) DO UPDATE SET next_action=excluded.next_action,
        entry_json=COALESCE(excluded.entry_json,selection_run_cards.entry_json),
        source_dir=COALESCE(excluded.source_dir,selection_run_cards.source_dir),
        sourcing_passed=COALESCE(?,selection_run_cards.sourcing_passed),
        step5_prequalified=COALESCE(?,selection_run_cards.step5_prequalified),
        decision_json=CASE WHEN excluded.next_action='investigate' THEN NULL ELSE selection_run_cards.decision_json END,
        disposition=CASE WHEN excluded.next_action='investigate' THEN NULL ELSE selection_run_cards.disposition END,
        gate4_delivered=CASE WHEN excluded.next_action='investigate' THEN 0 ELSE selection_run_cards.gate4_delivered END,
        updated_at=excluded.updated_at`)
      .run(this.batchId, claim.reservoir_id, nextAction, encoded, sourceDir ?? null, Number(!!sourced),
        Number(!!prequalified), this.store._now(), sourced == null ? null : Number(sourced),
        prequalified == null ? null : Number(prequalified));
    });
  }

  savedEntry(card) {
    return card?.entry_json ? readCardArtifact(this.db, card.entry_json) : null;
  }

  approvedCount() {
    return this.db.prepare('SELECT COUNT(*) AS n FROM selection_run_cards WHERE batch_id=? AND gate4_delivered=1').get(this.batchId).n;
  }

  explorationWindow(working) {
    const rows = this.claims();
    if (!rows.length || rows.some(r => ['investigating', 'paused_external'].includes(r.status) && !working.has(r.reservoir_id))) return null;
    this.readyOrder ??= this.currentApprovals().map(card => card.reservoir_id);
    const window = this.store.reservoir.explorationChoices(this.batchId, this.readyOrder);
    if (!window) return null;
    const history = rows.map(({ reservoir_id, canonical_label, primary_direction, curator_hints_json, status }) => {
      const { buyer_task, saleable_components: kit } = JSON.parse(curator_hints_json);
      return { reservoir_id, canonical_label, primary_direction, buyer_task, kit, status };
    });
    return { batch_id: this.batchId, history, ...window };
  }

  nextClaim(working, { allowNew = true, requestedCards = null, preference } = {}) {
    return this.store.runInTransaction(() => {
      this.assertOwner();
      if (requestedCards?.size === 0) return null;
      const active = this.claims({ activeOnly: true });
      const resume = active.find(item => !working.has(item.reservoir_id) && (!requestedCards || requestedCards.has(item.reservoir_id)));
      if (resume) return resume;
      if (!allowNew) return null;
      this.readyOrder ??= this.currentApprovals().map(card => card.reservoir_id);
      const claim = this.store.reservoir.claimNextReservoirItem(this.batchId, this.readyOrder, requestedCards && [...requestedCards], preference);
      if (claim) {
        const previous = this.db.prepare(`SELECT c.* FROM selection_run_cards c JOIN selection_runs r USING(batch_id)
          WHERE c.reservoir_id=? AND COALESCE(json_extract(c.entry_json,'$.card_as_of_date'),
            json_extract(c.decision_json,'$.candidate.card_as_of_date'),json_extract(c.entry_json,'$.as_of_date'),r.as_of_date)=? AND c.entry_json IS NOT NULL
          AND c.next_action NOT IN ('ready_for_delivery','carried_forward') AND c.batch_id<>?
          AND (c.decision_json IS NULL OR c.disposition='pending_evidence') ORDER BY c.updated_at DESC,c.rowid DESC LIMIT 1`)
          .get(claim.reservoir_id, this.cardObservationDate(), this.batchId);
        if (previous && !this.card(claim)?.entry_json) {
          this.progress(claim, previous.next_action === 'sealed' ? 'investigate' : previous.next_action,
            { entry: this.savedEntry(previous), sourceDir: previous.source_dir, sourced: previous.sourcing_passed });
        } else this.progress(claim, 'investigate');
      }
      return claim;
    });
  }

  finishCard(result) {
    if (this.token) this.assertOwner();
    const { claim, form, review, score, prepared, duplicate } = result;
    const disposition = duplicate ? 'already_decided' : (score.effective_disposition ?? score.qualification?.mode ?? 'pending_evidence');
    const qualifying = !duplicate && score.qualification.counts_toward_target;
    if (qualifying && !review) throw new Error('交付名额需要本规格已核 Gate-4 回执。');
    const publishedCard = duplicate ? { duplicate: true } : {
      candidate: prepared.boundBatch.candidates[0],
      notes: prepared.storedNotesByFormId.get(form.form_id) ?? [],
      reviewFiles: prepared.reviewFilesByCandidateId.get(form.form_id) ?? [],
      packaging: prepared.storedPackagingShortlist, rawAsins: prepared.verifiedRawAsinCount,
      score, review: review ? { reviewId: review.reviewId, receiptSha: review.receiptSha } : null,
    };
    this.store.runInTransaction(() => {
      if (this.token) this.assertOwner();
      if (duplicate) this.bindForm(claim, form, claim.card_as_of_date);
      else publishedCard.gate = syncFormGate1BLifecycle(this.store, form, publishedCard.candidate, score);
      const decision = serializeCardArtifact(this.db, publishedCard);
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
        const ban = this.store.reservoir.productExclusionReason(form.form_id, score);
        this.store.reservoir.scratchReservoirItem(claim.reservoir_id, { ...form,
          scratch_scope: ban ? 'product_permanent' : 'spec_version_only', scratch_reason_code: ban ?? disposition });
      } else {
        const reason = result.waitReason ?? (disposition === 'pending_evidence' ? selectionWaitReason(null, publishedCard.candidate) ?? disposition : disposition);
        this.db.prepare('UPDATE reservoir_items SET status=?,scratch_reason_code=?,manual_recheck_requested=0,updated_at=? WHERE reservoir_id=?')
          .run(qualifying ? 'promoted_qualifying' : 'parked_pending_pool', qualifying ? null : reason, this.store._now(), claim.reservoir_id);
      }
    });
  }

  currentApprovals(reservoirId = null) {
    const rows = this.db.prepare(`SELECT c.batch_id,c.reservoir_id,r.context_json,json_extract(c.decision_json,'$.score') AS score_json
      FROM selection_run_cards c JOIN selection_runs r USING(batch_id) JOIN reservoir_items i USING(reservoir_id)
      WHERE c.next_action='ready_for_delivery' AND (? IS NULL OR c.reservoir_id=?)
        AND COALESCE(json_extract(c.decision_json,'$.candidate.card_as_of_date'),r.as_of_date)=?
        AND json_extract(c.decision_json,'$.candidate.spec_sha256')=i.inspected_spec_sha256
        AND json_extract(c.decision_json,'$.candidate.spec_version')=i.target_spec_version
      ORDER BY c.updated_at DESC,c.rowid DESC`).all(reservoirId, reservoirId, this.cardObservationDate());
    const { profile: currentProfile, fxSnapshot } = JSON.parse(this.run.context_json ?? '{}');
    if (!rows.length || !currentProfile) return [];
    const profile = canonicalJson(currentProfile);
    const newest = new Map();
    for (const row of rows) {
      const { profile: savedProfile, fxSnapshot: savedFx } = JSON.parse(row.context_json ?? '{}');
      if (fxSnapshot?.cny_per_usd !== savedFx?.cny_per_usd) continue;
      if (newest.has(row.reservoir_id) || !savedProfile || canonicalJson(savedProfile) !== profile) continue;
      newest.set(row.reservoir_id, { batch_id: row.batch_id, reservoir_id: row.reservoir_id, score: JSON.parse(row.score_json) });
    }
    return [...newest.values()].sort((a, b) => compareQualifyingScores(a.score, b.score));
  }

  useUnpresentedApproval(claim) {
    if (!claim.form_id || claim.recheck_requested) return false;
    return this.store.runInTransaction(() => {
      const now = this.store._now();
      const source = this.currentApprovals(claim.reservoir_id)[0];
      if (!source) return false;
      this.assertOwner();
      // Approval binds the numeric economics. Attribute an identical rate to the receiving batch.
      const { fxSnapshot } = JSON.parse(this.run.context_json);
      this.db.prepare(`UPDATE selection_run_cards AS current SET decision_json=CASE WHEN ? IS NULL THEN prior.decision_json
          ELSE json_set(prior.decision_json,'$.candidate.fx_snapshot',json(?)) END,
        entry_json=prior.entry_json,source_dir=prior.source_dir,
        disposition=prior.disposition, next_action='sealed', sourcing_passed=1, step5_prequalified=1,
        gate4_delivered=1, updated_at=? FROM selection_run_cards AS prior
        WHERE current.batch_id=? AND current.reservoir_id=? AND prior.batch_id=? AND prior.reservoir_id=current.reservoir_id`)
        .run(fxSnapshot?.cny_per_usd ?? null, JSON.stringify(fxSnapshot ?? null), now, this.batchId, claim.reservoir_id, source.batch_id);
      this.db.prepare("UPDATE selection_run_cards SET next_action='carried_forward',updated_at=? WHERE batch_id=? AND reservoir_id=?")
        .run(now, source.batch_id, claim.reservoir_id);
      this.db.prepare("UPDATE reservoir_items SET status='promoted_qualifying',updated_at=? WHERE reservoir_id=? AND claim_batch_id=?")
        .run(now, claim.reservoir_id, this.batchId);
      return true;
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

  cardObservationDate(claim, savedEntry) {
    if (savedEntry && claim?.card_as_of_date && !claim.recheck_requested) return claim.card_as_of_date;
    return this.completedAt ? this.run.as_of_date : toUsSiteCalendarDate(this.store._now());
  }

  observationWindow() {
    const now = this.store._now();
    return selectionObservationWindow({
      startedAt: this.startedAt,
      completedAt: this.completedAt ?? now,
      now,
      allowCrossDayAdvance: this.completedAt === null,
    });
  }

  claims({ activeOnly = false } = {}) {
    const active = activeOnly ? "AND status IN ('investigating','paused_external')" : '';
    return this.db.prepare(`SELECT *, manual_recheck_requested AS recheck_requested FROM reservoir_items
      WHERE claim_batch_id = ? ${active} ORDER BY claim_sequence`).all(this.batchId);
  }

  bindFirstForm(claim, form, cardDay) {
    return this.store.runInTransaction(() => {
      if (this.token) this.assertOwner();
      const owner = this.db.prepare(`SELECT 1 FROM reservoir_items r JOIN selection_run_cards c
        ON c.batch_id=r.claim_batch_id AND c.reservoir_id=r.reservoir_id
        WHERE c.batch_id=? AND r.form_id=? AND r.target_spec_version=? AND r.inspected_spec_sha256=?
          AND r.reservoir_id<>? AND c.disposition IS NOT 'already_decided' LIMIT 1`)
        .get(this.batchId, form.form_id, form.spec_version, form.spec_sha256, claim.reservoir_id);
      if (owner) return false;
      this.bindForm(claim, form, cardDay);
      return true;
    });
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
    for (const hit of JSON.parse(claim.merge_provenance_json ?? '[]')) {
      if (!this.db.prepare('SELECT 1 FROM raw_leads WHERE lead_id=?').get(hit.lead_id)) continue;
      this.store.linkLeadToForm({ lead_id: hit.lead_id, form_id: form.form_id, link_role: hit.link_role ?? 'primary_discovery' });
      for (const link of hit.evidence_links ?? []) this.store.linkLeadToForm({ ...link, form_id: form.form_id });
    }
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

  checkpoint({ claim, stepId, waveId, publishOutcome }, error) {
    const active = claim && this.card(claim);
    const current = claim && this.db.prepare('SELECT form_id,target_spec_version FROM reservoir_items WHERE reservoir_id=?').get(claim.reservoir_id);
    return { step_id: error.step_id ?? active?.next_action ?? stepId, form_id: current?.form_id ?? null,
      spec_version: current?.target_spec_version ?? null, reservoir_id: claim?.reservoir_id ?? null, wave_id: waveId ?? null,
      code: error.code ?? 'EVIDENCE_OR_TOOL_ERROR', reason: sanitizeDiagnosticText(String(error.message ?? error)),
      ...(error.surface_id && { surface_id: error.surface_id }), ...(publishOutcome && { publish_outcome: publishOutcome }) };
  }

  waitCard(cursor, reason, detail, code, stepId) {
    return this.store.runInTransaction(() => {
      if (this.token) this.assertOwner();
      const checkpoint = this.checkpoint(cursor, { step_id: stepId, code, message: detail ?? reason ?? '等待本卡实查原件' });
      if (stepId) this.progress(cursor.claim, stepId);
      const wait = reason ?? selectionWaitReason(checkpoint.step_id) ?? 'wait_card_evidence';
      this.db.prepare(`UPDATE reservoir_items SET status='parked_pending_pool',scratch_reason_code=?,updated_at=?
        WHERE reservoir_id=? AND claim_batch_id=? AND status IN ('investigating','paused_external')`)
        .run(wait, this.store._now(), checkpoint.reservoir_id, this.batchId);
      this.step(cursor.claim, checkpoint.step_id, wait);
      return { ...checkpoint, wait_reason: wait };
    });
  }

  awaitEvidence(checkpoint) {
    this.assertOwner();
    this.db.prepare("UPDATE selection_runs SET status='waiting_for_evidence',worker_token=NULL,checkpoint_json=?,updated_at=? WHERE batch_id=?")
      .run(canonicalJson(checkpoint), this.store._now(), this.batchId);
    return { status: 'waiting_for_evidence', batch_id: this.batchId, checkpoint };
  }

  pause({ claim, stepId: activeStep, waveId, publishOutcome }, error) {
    const surface = error.surface_id;
    const isSurfacePause =
      surface === 'sp_api'
        ? error.code === 'SP_API_UNAVAILABLE_PAUSED'
        : ['1688', 'reddit', 'pinterest', 'etsy'].includes(surface) &&
          ['CAPTCHA_PAUSED', 'LOGIN_EXPIRED_PAUSED'].includes(error.code);
    return this.store.runInTransaction(() => {
      if (this.token) this.assertOwner();
      const current = claim && this.db.prepare(`SELECT r.form_id,r.target_spec_version,r.status,c.next_action
        FROM reservoir_items r LEFT JOIN selection_run_cards c ON c.reservoir_id=r.reservoir_id AND c.batch_id=r.claim_batch_id
        WHERE r.reservoir_id=? AND r.claim_batch_id=?`).get(claim.reservoir_id, this.batchId);
      const stepId = error.step_id ?? current?.next_action ?? activeStep;
      const checkpoint = {
        step_id: stepId, form_id: current?.form_id ?? null, spec_version: current?.target_spec_version ?? null,
        reservoir_id: claim?.reservoir_id ?? null, wave_id: waveId ?? null,
        code: isSurfacePause || ['MONTHLY_BUDGET_EXCEEDED', 'PENDING_RECOVERY'].includes(error.code) ? error.code : 'EVIDENCE_OR_TOOL_ERROR',
        reason: sanitizeDiagnosticText(String(error.message || error)),
        ...(isSurfacePause ? { surface_id: surface } : {}),
        ...(publishOutcome ? { publish_outcome: publishOutcome } : {}),
      };
      if (current && ['investigating', 'paused_external'].includes(current.status)) {
        this.step(current, stepId, 'paused');
        if (current.next_action !== stepId) this.progress(claim, stepId);
        this.db.prepare("UPDATE reservoir_items SET status='paused_external' WHERE reservoir_id=? AND claim_batch_id=?")
          .run(claim.reservoir_id, this.batchId);
      }
      if (isSurfacePause) {
        const now = this.store._now();
        // Before an offer is selected there is no settlement to re-verify.
        const settlement = surface === '1688' && error.paused_sku_hint;
        const pausedForm = surface === '1688' && !settlement ? null : checkpoint.form_id;
        this.db
          .prepare(`INSERT INTO surface_pause_state(surface_id,status,paused_form_id,pause_reason,updated_at)
          VALUES(?,?,?,?,?) ON CONFLICT(surface_id) DO UPDATE SET status=excluded.status, paused_form_id=excluded.paused_form_id,
          pause_reason=excluded.pause_reason, updated_at=excluded.updated_at`)
          .run(surface, error.code, pausedForm, checkpoint.reason, now);
        if (settlement && this.store._hasTable('queue_state')) {
          this.store.pauseQueue('gate1b_1688_queue', checkpoint.reason, {
            paused_form_id: pausedForm, paused_sku_hint: error.paused_sku_hint,
          });
        }
      }
      this.db
        .prepare("UPDATE selection_runs SET status='paused', worker_token=NULL, checkpoint_json=?, updated_at=? WHERE batch_id=?")
        .run(canonicalJson(checkpoint), this.store._now(), this.batchId);
      return { status: 'paused', batch_id: this.batchId, checkpoint };
    });
  }

  unfinishedAtStop() {
    return this.db.prepare(`SELECT r.reservoir_id, r.form_id, r.target_spec_version AS spec_version,
      COALESCE(c.next_action,'investigate') AS next_action,
      'queued' AS destination
      FROM reservoir_items r LEFT JOIN selection_run_cards c ON c.batch_id=r.claim_batch_id AND c.reservoir_id=r.reservoir_id
      WHERE r.claim_batch_id=? AND (r.status IN ('investigating','paused_external') OR
        (r.status='parked_pending_pool' AND r.scratch_reason_code='wait_card_evidence' AND c.decision_json IS NULL))
        AND COALESCE(r.scratch_reason_code,'') NOT GLOB 'owner_deferred_duplicate*'
        AND NOT EXISTS (SELECT 1 FROM calibration_tracking o WHERE o.form_id=r.form_id AND o.spec_version=r.target_spec_version
          AND o.owner_decision IN ('drop','hold','keep','sample_check')) ORDER BY r.claim_sequence`).all(this.batchId);
  }

  complete(outcome, unshown = []) {
    for (const card of unshown) {
      const now = this.store._now();
      this.db.prepare("UPDATE selection_run_cards SET next_action='ready_for_delivery',gate4_delivered=0,updated_at=? WHERE batch_id=? AND reservoir_id=?")
        .run(now, this.batchId, card.claim.reservoir_id);
      this.db.prepare("UPDATE reservoir_items SET status='queued',claim_batch_id=NULL,updated_at=? WHERE reservoir_id=? AND claim_batch_id=?")
        .run(now, card.claim.reservoir_id, this.batchId);
    }
    const unfinished = outcome.selection_ledger?.unfinished_at_stop ?? [];
    if (unfinished.length) {
      const putBack = this.db.prepare(`UPDATE reservoir_items SET status='queued',claim_batch_id=NULL,scratch_reason_code=NULL,updated_at=?
        WHERE reservoir_id=? AND claim_batch_id=?`);
      const now = this.store._now();
      for (const row of unfinished) {
        putBack.run(now, row.reservoir_id, this.batchId);
      }
    }
    this.db
      .prepare(
        'UPDATE selection_runs SET status=?, dispatch_frozen=1, worker_token=NULL, checkpoint_json=NULL, delivery_json=?, updated_at=?, batch_completed_at=COALESCE(batch_completed_at, ?) WHERE batch_id=?',
      )
      .run(outcome.status, canonicalJson(outcome), this.store._now(), this.store._now(), this.batchId);
  }
}
