import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertNoRawPii, assertNonemptyString, containsRawEmail, containsSecretToken, redactRawEmails } from './contracts.mjs';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { reservoirPhysicalIdentity, sameSpecification, scoredProductExclusions } from './candidate-specification.mjs';
import { DISCOVERY_CHANNELS, isStorefrontChannel, PROMOTION_TRACKS } from './discovery-channels.mjs';
import { cosineSimilarity, storedVector } from './openai/embeddings.mjs';
import { toUsSiteCalendarDate, validEvidenceDate } from './observations.mjs';
import { assertPlainObject, canonicalJson, nonemptyStr, sha256Hex } from './utils/objects.mjs';
import { readCardArtifact } from './selection-artifacts.mjs';
import { meetsMarginFloor, selectionWaitReason } from './selection-holds.mjs';

const TERMINAL = new Set(['gate1a_rejected', 'gate1b_rejected', 'excluded', 'deferred', 'private_mold_reserved']);
const READY = new Set(['discovered', 'gate1a_passed', 'gate1b_passed', 'gate1b_queued']);
const DECIDED = new Set(['keep', 'drop', 'sample_check', 'hold']);
const OWNER_FOLDER = "owner_decision_source = 'owner_confirmed' AND owner_decision IN ('keep','sample_check')";
const BAN_CODES = ['children_product', 'strong_date_dependency'];
const SQL_BAN_CODES = "('" + BAN_CODES.join("','") + "')";
const STEADY = 'track_c_steady_sample';

// The legacy Gate 1A writer recorded the strict-date verdict as a fixed sentence.
// Only explicit decisions carry across revisions, never a general rejection or a pending screen.
const PRODUCT_BANS = `decisions AS (
  SELECT form_id, gate1a_result_json AS evidence FROM candidate_forms
  UNION ALL SELECT form_id, qualification_json FROM evaluations
  UNION ALL SELECT form_id, receipt_json FROM evaluations
), ban_codes(code) AS (VALUES ${BAN_CODES.map(code => "('" + code + "')").join(', ')}),
product_bans(form_id, code) AS (
  SELECT form_id, scratch_reason_code FROM reservoir_items WHERE scratch_scope = 'product_permanent'
  UNION ALL SELECT form_id, code FROM decisions CROSS JOIN ban_codes WHERE json_valid(evidence) AND (
    code IN (evidence ->> '$.reason_code', evidence ->> '$.reason', evidence ->> '$.mode')
    OR json_type(evidence, '$.' || code) = 'true'
    OR EXISTS (SELECT 1 FROM json_each(evidence, '$.reasons') WHERE value = code)
    OR EXISTS (SELECT 1 FROM json_each(evidence, '$.reason_codes') WHERE value = code)
    OR (code = 'children_product' AND (
      evidence ->> '$.gate0.verdict' = 'excluded_childrens_product'
      OR EXISTS (SELECT 1 FROM json_each(evidence, '$.screening.conditions')
        WHERE value ->> '$.status' = 'fail' AND value ->> '$.reason_code' = code)
    ))
    OR (code = 'strong_date_dependency' AND (
      (evidence ->> '$.gate_status' = 'deferred' AND evidence ->> '$.reason' = 'Strong holiday/date dependency (deferred, not excluded).')
      OR (json_type(evidence, '$.screening.strong_date_dependency.value') = 'true'
        AND json_type(evidence, '$.screening.strong_date_dependency.supported') IS NOT 'false'
        AND json_type(evidence, '$.screening.strong_date_dependency.material_conflict') IS NOT 'true')
      OR EXISTS (SELECT 1 FROM json_each(evidence, '$.screening.conditions')
        WHERE value ->> '$.id' = code AND value ->> '$.status' IN ('defer', 'fail')
          AND json_type(value, '$.input.value') = 'true'
          AND json_type(value, '$.input.supported') IS NOT 'false'
          AND json_type(value, '$.input.material_conflict') IS NOT 'true')
    ))
  )
)`;

function parseStoredJson(value) {
  try { return JSON.parse(value); } catch { return null; }
}

const EVALUATION_COLUMNS = 'form_id, profile_revision, evidence_bundle_sha256, receipt_json, qualification_json, queue_bucket';
const EVALUATION_ORDER = 'ORDER BY created_at DESC, rowid DESC';

function rejectedGate(gate) {
  return gate && (TERMINAL.has(gate.gate_status ?? gate.status) || gate.specific_rights_conflict_proven === true ||
    gate.specific_rights_conflict === true || gate.sourcing_disposition === 'private_mold_reserved');
}

function rejectedEvaluation(row) {
  return ['excluded', 'deferred'].includes(row.queue_bucket) ||
    ['private_mold_reserved', 'hard_excluded', 'deferred'].includes(parseStoredJson(row.qualification_json)?.mode);
}

function terminalLifecycle(form) {
  return TERMINAL.has(form.lifecycle_status) || form.sourcing_disposition === 'private_mold_reserved';
}

// The gate results and evaluation receipts carry a version; older form rows
// only mirrored the terminal status. A bound old rejection can outlive that mirror.
function specificationDecision(form, rows) {
  const gates = [form.gate1a_result_json, form.gate1b_result_json].map(parseStoredJson);
  const [a, b] = gates.map(g => g && sameSpecification(form, g.spec_version, g.spec_sha256) ? g : null);
  let staleRejection = gates.some(g => rejectedGate(g) && (g.spec_version != null || g.spec_sha256 != null) &&
    !sameSpecification(form, g.spec_version, g.spec_sha256));
  const evals = rows.filter(row => {
    const r = parseStoredJson(row.receipt_json);
    if (!r) return false;
    if (sameSpecification(form, r.spec_version, r.form_spec_sha256)) return true;
    if ((r.spec_version != null || r.form_spec_sha256 != null) && rejectedEvaluation(row)) staleRejection = true;
    return false;
  });
  const active = evals.filter(e => e.profile_revision >= 59);
  const latest = active.filter(e => e.evidence_bundle_sha256 === active[0].evidence_bundle_sha256);
  const modes = latest.map(e => parseStoredJson(e.qualification_json)?.mode).filter(Boolean);
  const mode = modes[0] ?? null;
  const terminal = terminalLifecycle(form);
  const staleMirror = terminal && form.spec_version > 1 &&
    (form.lifecycle_spec_version == null ? staleRejection : form.lifecycle_spec_version !== form.spec_version);
  let reason = null;
  if (terminal && !staleMirror) reason = 'terminal_lifecycle_or_private_mold';
  else if (rejectedGate(a)) reason = 'gate1a_rejected_json';
  else if (rejectedGate(b)) reason = 'gate1b_rejected_json';
  else if (evals.length && !active.length) reason = 'legacy_pre_r59_archived';
  else if (modes.includes('private_mold_reserved') || ['hard_excluded', 'deferred'].includes(mode) ||
    (latest.length && latest.every(e => ['excluded', 'deferred'].includes(e.queue_bucket)))) reason = 'evaluation_reserved_or_excluded';
  return { a, b, evals, latest, mode, reason, lifecycle: staleMirror ? 'discovered' : form.lifecycle_status };
}

// Read-only inspection of a pre-migration database projects the same legacy rows
// that the next writable open will backfill. No tables or files are changed.
function legacyQueueSources(store) {
  if (!store.readOnly || store._hasTable('candidate_presentations')) return '';
  const cols = store._tableColumns('candidate_forms');
  const cal = store._tableColumns('calibration_tracking');
  const stamp = cols.has('last_presented_at') ? 'last_presented_at' : 'NULL';
  const count = cols.has('presentation_count') ? 'MAX(1,presentation_count)' : '1';
  return `candidate_presentations(form_id,spec_version,presented_at,presentation_count) AS (
    SELECT form_id,spec_version,${stamp},${count} FROM candidate_forms WHERE ${stamp} IS NOT NULL),
    reservoir_items(form_id,target_spec_version,scratch_scope,scratch_reason_code,inspected_spec_sha256) AS (SELECT NULL,NULL,NULL,NULL,NULL WHERE 0),
    calibration_tracking(form_id,spec_version,system_verdict,owner_decision,owner_decision_source) AS (
      ${cal.size ? `SELECT form_id,spec_version,system_verdict,owner_decision,${cal.has('owner_decision_source')
        ? 'owner_decision_source' : "CASE WHEN owner_decision IS NOT NULL THEN 'legacy_unknown' END"} FROM main.calibration_tracking`
        : 'SELECT NULL,NULL,NULL,NULL,NULL WHERE 0'}),`;
}

function comparePriority(a, b) {
  return a.priority_tier - b.priority_tier ||
    Number(b.gate1b_status === 'gate1b_passed' || b.lifecycle_status === 'gate1b_passed') -
      Number(a.gate1b_status === 'gate1b_passed' || a.lifecycle_status === 'gate1b_passed') ||
    Number(b.promotion_track === 'track_a_resonance') - Number(a.promotion_track === 'track_a_resonance') ||
    b.created_at.localeCompare(a.created_at) || a.form_id.localeCompare(b.form_id);
}

export const RESERVOIR_ADDITIVE_COLUMNS = {
  discovery_waves: { batch_id: 'TEXT' },
  reservoir_items: { claim_batch_id: 'TEXT', origin_reservoir_id: 'TEXT', card_as_of_date: 'TEXT',
    embedding: 'BLOB', embedding_model: 'TEXT', curator_hints_json: "TEXT NOT NULL DEFAULT '{}'" },
  selection_runs: {
    batch_started_at: 'TEXT', batch_completed_at: 'TEXT', context_json: 'TEXT', worker_token: 'TEXT',
    dispatch_frozen: 'INTEGER NOT NULL DEFAULT 0',
  },
};

const additiveColumnsSql = table => Object.entries(RESERVOIR_ADDITIVE_COLUMNS[table])
  .map(([column, type]) => `${column} ${type}`).join(', ');

const LEGACY_PRESENTATIONS = `SELECT f.form_id, f.spec_version, f.spec_sha256, 'legacy', MAX(1, f.presentation_count), f.last_presented_at
  FROM candidate_forms f WHERE f.last_presented_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM candidate_presentations p WHERE p.form_id=f.form_id AND p.spec_version=f.spec_version)`;
const LEGACY_UNFROZEN_RUN = `dispatch_frozen = 0
  AND (delivery_json IS NOT NULL OR status IN ('complete', 'owner_stopped', 'sources_exhausted', 'max_waves'))`;
const LEGACY_PAUSE = `SELECT '1688', 'CAPTCHA_PAUSED', paused_form_id, pause_reason, updated_at
  FROM queue_state WHERE queue_name = 'gate1b_1688_queue' AND status = 'CAPTCHA_PAUSED'
    AND NOT EXISTS (SELECT 1 FROM surface_pause_state WHERE surface_id='1688')`;

export const RESERVOIR_SCHEMA_SQL = `
      CREATE TABLE IF NOT EXISTS discovery_waves (
        wave_id TEXT NOT NULL PRIMARY KEY, trigger_reason TEXT NOT NULL, planner_attempt_id TEXT,
        planned_queries_json TEXT, channel_outcomes_json TEXT, status TEXT NOT NULL,
        created_at TEXT NOT NULL, completed_at TEXT, ${additiveColumnsSql('discovery_waves')}
      );
      CREATE TABLE IF NOT EXISTS reservoir_items (
        reservoir_id TEXT NOT NULL PRIMARY KEY, synonym_cluster_key TEXT NOT NULL UNIQUE,
        canonical_label TEXT NOT NULL, primary_direction INTEGER NOT NULL CHECK(primary_direction BETWEEN 1 AND 5),
        source_channels_json TEXT NOT NULL, corroboration_count INTEGER NOT NULL DEFAULT 1,
        physical_spec_json TEXT NOT NULL DEFAULT '{}', merge_provenance_json TEXT NOT NULL DEFAULT '[]',
        promotion_track TEXT, form_id TEXT REFERENCES candidate_forms(form_id), target_spec_version INTEGER,
        potential_rank INTEGER, potential_rationale_zh TEXT, ranker_attempt_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('queued','investigating','scratched_banned','scratched_spec',
          'parked_pending_pool','promoted_qualifying','paused_external')),
        scratch_scope TEXT CHECK(scratch_scope IN ('product_permanent','spec_version_only') OR scratch_scope IS NULL),
        scratch_reason_code TEXT, inspected_spec_sha256 TEXT, manual_recheck_requested INTEGER NOT NULL DEFAULT 0,
        claim_sequence INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        ${additiveColumnsSql('reservoir_items')},
        CHECK(scratch_scope IS NOT 'product_permanent' OR
          (scratch_reason_code IS NOT NULL AND scratch_reason_code IN ${SQL_BAN_CODES}))
      );
      CREATE INDEX IF NOT EXISTS idx_reservoir_form ON reservoir_items(form_id, target_spec_version);
      CREATE TABLE IF NOT EXISTS candidate_presentations (
        form_id TEXT NOT NULL REFERENCES candidate_forms(form_id), spec_version INTEGER NOT NULL,
        spec_sha256 TEXT NOT NULL, delivery_kind TEXT NOT NULL DEFAULT 'report_verified',
        report_html_path TEXT, report_html_sha256 TEXT, result_json_sha256 TEXT, receipt_json_sha256 TEXT,
        astra_review_id TEXT, presentation_count INTEGER NOT NULL DEFAULT 1,
        presented_at TEXT NOT NULL, PRIMARY KEY(form_id, spec_version)
      );
      CREATE TABLE IF NOT EXISTS step_checkpoints (
        form_id TEXT NOT NULL REFERENCES candidate_forms(form_id), spec_version INTEGER NOT NULL, step_id TEXT NOT NULL,
        status TEXT NOT NULL, artifact_ref TEXT, artifact_sha256 TEXT, ledger_attempt_id TEXT,
        updated_at TEXT NOT NULL, PRIMARY KEY(form_id, spec_version, step_id)
      );
      CREATE TABLE IF NOT EXISTS surface_pause_state (
        surface_id TEXT NOT NULL PRIMARY KEY CHECK(surface_id IN ('1688','reddit','pinterest','etsy','sp_api')),
        status TEXT NOT NULL CHECK(status IN ('active','CAPTCHA_PAUSED','SP_API_UNAVAILABLE_PAUSED','LOGIN_EXPIRED_PAUSED')),
        paused_form_id TEXT, pause_reason TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS selection_runs (
        batch_id TEXT PRIMARY KEY, as_of_date TEXT NOT NULL, target INTEGER NOT NULL,
        status TEXT NOT NULL, checkpoint_json TEXT, report_dir TEXT NOT NULL,
        delivery_json TEXT, updated_at TEXT NOT NULL, ${additiveColumnsSql('selection_runs')}
      );
      CREATE TABLE IF NOT EXISTS selection_run_cards (
        batch_id TEXT NOT NULL REFERENCES selection_runs(batch_id),
        reservoir_id TEXT NOT NULL REFERENCES reservoir_items(reservoir_id),
        next_action TEXT NOT NULL, source_dir TEXT, entry_json TEXT, decision_json TEXT,
        sourcing_passed INTEGER NOT NULL DEFAULT 0, step5_prequalified INTEGER NOT NULL DEFAULT 0,
        gate4_delivered INTEGER NOT NULL DEFAULT 0, disposition TEXT, updated_at TEXT NOT NULL,
        PRIMARY KEY(batch_id,reservoir_id)
      );
      CREATE TABLE IF NOT EXISTS selection_card_attempts (
        batch_id TEXT NOT NULL REFERENCES selection_runs(batch_id),
        reservoir_id TEXT NOT NULL REFERENCES reservoir_items(reservoir_id), attempt_id TEXT NOT NULL,
        task TEXT NOT NULL, PRIMARY KEY(batch_id,reservoir_id,attempt_id)
      );
      CREATE TABLE IF NOT EXISTS selection_evidence_images (sha256 TEXT PRIMARY KEY, bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS selection_wave_artifacts (
        batch_id TEXT NOT NULL REFERENCES selection_runs(batch_id), wave_id TEXT NOT NULL,
        step TEXT NOT NULL, subject TEXT NOT NULL, artifact_json TEXT NOT NULL,
        PRIMARY KEY(batch_id,wave_id,step,subject)
      );
      CREATE INDEX IF NOT EXISTS idx_reservoir_claim_batch ON reservoir_items(status, claim_sequence);
`;

export const RESERVOIR_CLAIM_INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_reservoir_claim_owner
  ON reservoir_items(claim_batch_id,claim_sequence)`;

const TARGET_HINT_FIELDS = ['contains_wood_or_bamboo', 'contains_magnet', 'fba_rate_card_family', 'buyer_task', 'saleable_components'];

export class ReservoirStore {
  constructor(store) {
    this.store = store;
  }

  migrate({ fresh = false } = {}) {
    const { db } = this.store;
    db.exec(RESERVOIR_SCHEMA_SQL);
    if (!fresh) {
      for (const [table, definitions] of Object.entries(RESERVOIR_ADDITIVE_COLUMNS)) {
        const columns = this.store._tableColumns(table);
        for (const [column, type] of Object.entries(definitions)) {
          if (!columns.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
        }
      }
      this.backfillLegacyState();
    }
    db.exec(RESERVOIR_CLAIM_INDEX_SQL);
  }

  backfillLegacyState() {
    const { db } = this.store;
    const pending = db.prepare(`SELECT
      EXISTS(${LEGACY_PRESENTATIONS}) AS presentations,
      EXISTS(SELECT 1 FROM selection_runs WHERE ${LEGACY_UNFROZEN_RUN}) AS unfrozen_run,
      EXISTS(${LEGACY_PAUSE}) AS sourcing_pause`).get();
    if (pending.presentations) {
      db.exec(`INSERT INTO candidate_presentations(form_id, spec_version, spec_sha256, delivery_kind, presentation_count, presented_at)
        ${LEGACY_PRESENTATIONS} ON CONFLICT(form_id, spec_version) DO NOTHING`);
    }
    if (pending.unfrozen_run) db.exec(`UPDATE selection_runs SET dispatch_frozen = 1 WHERE ${LEGACY_UNFROZEN_RUN}`);
    if (pending.sourcing_pause) {
      db.exec(`INSERT INTO surface_pause_state(surface_id, status, paused_form_id, pause_reason, updated_at)
        ${LEGACY_PAUSE} ON CONFLICT(surface_id) DO NOTHING`);
    }
  }

  productExclusionReason(formId, score = null) {
    // A card can be sealed before publication writes the batch's evaluation receipts.
    if (score) {
      const exclusions = scoredProductExclusions(score);
      const reason = BAN_CODES.find(code => exclusions[code] === true);
      if (reason) return reason;
    }
    return this.store.db.prepare(`WITH ${legacyQueueSources(this.store)} ${PRODUCT_BANS}
      SELECT code FROM product_bans WHERE form_id = ? ORDER BY code LIMIT 1`).get(formId)?.code ?? null;
  }

  isProductPermanentlyExcluded(formId) {
    return this.productExclusionReason(formId) !== null;
  }

  #evaluationsFor(formId) {
    return this.store.db.prepare(`SELECT ${EVALUATION_COLUMNS} FROM evaluations WHERE form_id = ? ${EVALUATION_ORDER}`).all(formId);
  }

  specificationDecisionReason(form) {
    return specificationDecision(form, this.#evaluationsFor(form.form_id)).reason;
  }

  getCandidateForm(formId) {
    const form = this.store.db.prepare('SELECT * FROM candidate_forms WHERE form_id = ?').get(formId);
    if (!form) return null;
    if (terminalLifecycle(form) && form.spec_version > 1 && form.lifecycle_spec_version !== form.spec_version) {
      const decision = specificationDecision(form, this.#evaluationsFor(formId));
      if (!decision.reason && !this.isProductPermanentlyExcluded(formId)) {
        form.lifecycle_status = decision.lifecycle;
        form.sourcing_disposition = null;
      }
    }
    const lifecycle = form.sourcing_disposition === 'private_mold_reserved' ? 'private_mold_reserved' : form.lifecycle_status;
    return { ...form, effective_lifecycle_status: lifecycle };
  }

  // Called inside the same write transaction as the candidate_forms version increment.
  prepareSpecificationUpgrade(previous) {
    const db = this.store.db;
    const banned = this.isProductPermanentlyExcluded(previous.form_id);
    // The caller supplies the new hash in its following UPDATE. Bind only live leads,
    // leaving past reviews, scratches and delivered versions at their original identity.
    // An uninspected lead explicitly describing the old material needs fresh evidence.
    db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS sync_reservoir_specification
      AFTER UPDATE OF spec_version ON main.candidate_forms
      WHEN NEW.spec_version > OLD.spec_version
      BEGIN
        UPDATE reservoir_items SET target_spec_version=NEW.spec_version,
          inspected_spec_sha256=CASE WHEN inspected_spec_sha256 IS NOT NULL THEN NEW.spec_sha256 END,
          status=CASE WHEN status='queued' AND inspected_spec_sha256 IS NULL
              AND OLD.grade_or_material IS NOT NULL AND OLD.grade_or_material IS NOT NEW.grade_or_material
              AND json_extract(physical_spec_json,'$.material') IS OLD.grade_or_material
            THEN 'parked_pending_pool' ELSE status END,
          updated_at=NEW.updated_at
        WHERE form_id=NEW.form_id AND target_spec_version=OLD.spec_version
          AND status IN ('queued','investigating','paused_external','parked_pending_pool');
      END`);
    const resetStatus = !banned && terminalLifecycle(previous);
    db.prepare(`UPDATE candidate_forms SET last_presented_at = NULL, presentation_count = 0,
      lifecycle_status = CASE WHEN ? THEN 'discovered' ELSE lifecycle_status END,
      gate1a_result_json = CASE WHEN ? THEN gate1a_result_json END, gate1b_result_json = NULL,
      sourcing_disposition = NULL, landed_domestic_cap_cny = NULL,
      negotiation_shortlist_json = NULL, packaging_redesign_shortlist_json = NULL WHERE form_id = ?`)
      .run(Number(resetStatus), Number(banned), previous.form_id);
  }

  discoveryContext() {
    const db = this.store.db;
    // Read-only status also supports sealed catalogs created before embeddings were stored.
    const columns = db.prepare('PRAGMA table_info(reservoir_items)').all().map(row => row.name);
    const vectorsProjection = columns.includes('embedding') ? ',embedding_model,embedding' : '';
    const rows = columns.length ? db.prepare(`SELECT synonym_cluster_key,canonical_label,form_id,physical_spec_json,
      source_channels_json,merge_provenance_json${vectorsProjection} FROM reservoir_items ORDER BY synonym_cluster_key`).all() : [];
    const catalog = rows.map(row => ({ synonym_cluster_key: row.synonym_cluster_key, canonical_label: row.canonical_label,
      form_id: row.form_id, physical_spec: JSON.parse(row.physical_spec_json), channels: JSON.parse(row.source_channels_json) }));
    const vectors = rows.map(row => storedVector(row.embedding));
    const physicalGroups = Map.groupBy(rows.filter(row => row.physical_spec_json !== '{}'), row => row.physical_spec_json);
    const clusters = rows.map((row, i) => ({ cluster: row.synonym_cluster_key,
      lead_count: JSON.parse(row.merge_provenance_json).length, channels: catalog[i].channels,
      same_physical_spec_clusters: physicalGroups.get(row.physical_spec_json)?.length ?? null, nearest_semantic_cluster: null }));
    for (let i = 0; i < rows.length; i++) {
      if (!vectors[i]) continue;
      for (let j = i + 1; j < rows.length; j++) {
        if (!vectors[j] || rows[i].embedding_model !== rows[j].embedding_model) continue;
        const cosine = cosineSimilarity(vectors[i], vectors[j]);
        if (cosine == null) continue;
        for (const [from, to] of [[i, j], [j, i]]) {
          if (cosine > (clusters[from].nearest_semantic_cluster?.cosine ?? -Infinity)) {
            clusters[from].nearest_semantic_cluster = { cluster: clusters[to].cluster, cosine };
          }
        }
      }
    }
    // The most recent wave that actually observed each channel supplies its yield window.
    const recent = this.store._hasTable('selection_wave_artifacts') && this.store._hasTable('discovery_waves') ? db.prepare(`WITH observed AS (
      SELECT w.wave_id, w.rowid AS wave_order, a.rowid AS artifact_id,
        p.value->>'channel_id' AS channel, p.value->>'query' AS query, p.value->>'receipt_ref' AS receipt
      FROM discovery_waves w JOIN json_each(w.planned_queries_json) p
      JOIN selection_wave_artifacts a ON a.wave_id=w.wave_id AND a.step='channel_intake'
        AND a.subject=COALESCE(p.value->>'plan_key', p.value->>'source_id')
      WHERE json_extract(a.artifact_json,'$.status')='verified'
    ), ranked AS (SELECT *, MAX(wave_order) OVER (PARTITION BY channel) AS latest FROM observed)
    SELECT r.channel, r.wave_id, r.query, r.receipt, a.artifact_json->'receipt'->>'attempt_id' AS attempt, COUNT(lead.key) AS observed_rows,
      SUM(CASE WHEN lead.value->>'source_channel'=r.channel THEN 1 ELSE 0 END) AS hits
    FROM ranked r JOIN selection_wave_artifacts a ON a.rowid=r.artifact_id
    LEFT JOIN json_each(a.artifact_json, '$.facts.leads') lead ON true
    WHERE r.wave_order=r.latest GROUP BY r.artifact_id ORDER BY r.artifact_id`).all() : [];
    const yields = new Map(), catalogs = new Set();
    for (const row of recent) {
      const observations = yields.get(row.channel) ?? { wave_id: row.wave_id, queries: [] };
      // Older waves saved the same seller page under every proposed phrase.
      const catalog = isStorefrontChannel(row.channel) && (row.hits > 0 || row.attempt === row.receipt);
      if (catalog) {
        const key = canonicalJson([row.channel, row.attempt ?? row.receipt]);
        if (catalogs.has(key)) continue;
        catalogs.add(key);
      }
      observations.queries.push({ query: catalog ? '店铺目录' : row.query, hits: row.hits, observed_rows: row.observed_rows });
      yields.set(row.channel, observations);
    }
    const channels = Object.values(DISCOVERY_CHANNELS).filter(c => c.direction && c.active !== false);
    const channelYield = channels.map(channel => {
      const recent = yields.get(channel.channel_id);
      const queries = recent?.queries ?? [];
      return { direction: channel.direction, channel_id: channel.channel_id, wave_id: recent?.wave_id ?? null,
        queries, hit_rate: queries.length ? queries.filter(q => q.hits > 0).length / queries.length : null, unexplored: !recent };
    });
    return { existing_reservoir_catalog: catalog, reservoir_crowding_summary: clusters, channel_yield_summary: channelYield };
  }

  // Old queues pooled physical observations across variants. Restore them only when binding a new form.
  primaryCuratorHints(origin, raw, hints) {
    const suffix = raw?.source_attempt_id && ':' + raw.source_attempt_id;
    const leadId = suffix && origin.lead_id.endsWith(suffix) ? origin.lead_id.slice(0, -suffix.length) : origin.lead_id;
    const row = this.store.db.prepare(`SELECT item.value AS facts
      FROM selection_wave_artifacts a, json_each(a.artifact_json, '$.facts') item
      WHERE a.wave_id=? AND a.step='ReservoirCurator' AND json_extract(a.artifact_json,'$.status')='verified'
        AND json_extract(item.value,'$.lead_id')=? AND json_extract(item.value,'$.gate0_disposition')='allowed'`)
      .get(origin.wave_id, leadId);
    if (!row) return hints;
    const target = JSON.parse(row.facts);
    return { ...hints, ...Object.fromEntries(TARGET_HINT_FIELDS.map(key => [key, target[key]])) };
  }

  upsertReservoirItem(input) {
    assertPlainObject(input, 'reservoir lead');
    assertNoRawPii(input, 'reservoir lead');
    if (containsSecretToken(input)) throw new TypeError('Reservoir lead contains a credential or token.');
    const key = assertNonemptyString(input.synonym_cluster_key, 'synonym_cluster_key');
    const label = assertNonemptyString(input.canonical_label, 'canonical_label');
    const identity = input.physical_spec == null ? '{}' : reservoirPhysicalIdentity(input.physical_spec);
    const color = input.physical_spec?.color;
    const hit = {
      wave_id: assertNonemptyString(input.wave_id, 'wave_id'), lead_id: assertNonemptyString(input.lead_id, 'lead_id'),
      source_channel: assertNonemptyString(input.source_channel, 'source_channel'), label, color: color ?? null,
      ...(input.proposed_form_id ? { proposed_form_id: input.proposed_form_id, proposed_spec_version: input.proposed_spec_version ?? null } : {}),
    };
    if (!Number.isInteger(input.primary_direction) || input.primary_direction < 1 || input.primary_direction > 5) {
      throw new TypeError('primary_direction must be an integer between 1 and 5.');
    }
    if (input.potential_rank != null && (!Number.isSafeInteger(input.potential_rank) || input.potential_rank < 1)) {
      throw new TypeError('potential_rank must be a positive integer.');
    }
    if (input.promotion_track != null && !PROMOTION_TRACKS.includes(input.promotion_track)) throw new TypeError('Unknown promotion_track.');

    const db = this.store.db;
    return this.store.runInTransaction(() => {
      const old = db.prepare('SELECT * FROM reservoir_items WHERE synonym_cluster_key = ?').get(key);
      if (old && ((identity !== '{}' && old.physical_spec_json !== '{}' && old.physical_spec_json !== identity) ||
          (old.form_id && input.form_id && old.form_id !== input.form_id))) {
        throw new Error('Conflicting physical specification or form in synonym cluster; use a separate cluster key.');
      }
      const formId = old?.form_id ?? input.form_id ?? null;
      const form = formId == null ? null : this.store.getCandidateForm(formId);
      const targetVersion = old?.target_spec_version ?? form?.spec_version ?? null;
      if ((formId != null && !form) || (input.target_spec_version != null && targetVersion !== input.target_spec_version)) {
        throw new Error('Reservoir lead does not match the linked candidate specification.');
      }
      const provenance = JSON.parse(old?.merge_provenance_json ?? '[]');
      const channels = JSON.parse(old?.source_channels_json ?? '[]');
      const corroborates = !provenance.some(p => p.wave_id === hit.wave_id && p.source_channel === hit.source_channel);
      for (const channel of [hit.source_channel, ...(input.evidence_links ?? []).filter(link => link.link_role === 'corroboration').map(link => link.source_channel)]) {
        if (!channels.includes(channel)) channels.push(channel);
      }
      const duplicate = provenance.some(p => p.wave_id === hit.wave_id && p.source_channel === hit.source_channel && p.lead_id === hit.lead_id);
      if (!duplicate) provenance.push({ ...hit, link_role: input.link_role ?? (provenance.length ? 'corroboration' : 'primary_discovery'),
        ...(input.evidence_links?.length ? { evidence_links: input.evidence_links } : {}) });
      const hints = { ...JSON.parse(old?.curator_hints_json ?? '{}') };
      for (const field of ['search_term_hints', ...TARGET_HINT_FIELDS]) {
        // The investigation targets the first lead. Other variants contribute searches, never extra kit parts.
        if (field !== 'search_term_hints' && hit.lead_id !== provenance[0].lead_id) continue;
        if (Array.isArray(input[field])) {
          hints[field] = [...new Set([...(hints[field] ?? []), ...input[field]])];
        } else if (input[field] != null && !(input[field] === 'unknown' && hints[field] != null)) hints[field] = input[field];
      }
      const track = [old?.promotion_track, input.promotion_track].includes(STEADY) ? STEADY
        : channels.length > 1 ? 'track_a_resonance' : input.promotion_track ?? old?.promotion_track ?? null;
      const now = this.store._now();
      return db.prepare(`INSERT INTO reservoir_items(reservoir_id, synonym_cluster_key, canonical_label, primary_direction,
        physical_spec_json, merge_provenance_json, source_channels_json, corroboration_count, promotion_track,
        form_id, target_spec_version, potential_rank, potential_rationale_zh, ranker_attempt_id, status, created_at, updated_at,curator_hints_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
        ON CONFLICT(synonym_cluster_key) DO UPDATE SET merge_provenance_json = excluded.merge_provenance_json,
          source_channels_json = excluded.source_channels_json, corroboration_count = excluded.corroboration_count,
          physical_spec_json = CASE WHEN physical_spec_json = '{}' THEN excluded.physical_spec_json ELSE physical_spec_json END,
          promotion_track = excluded.promotion_track, form_id = excluded.form_id, target_spec_version = excluded.target_spec_version,
          potential_rank = excluded.potential_rank, potential_rationale_zh = excluded.potential_rationale_zh,
          ranker_attempt_id = excluded.ranker_attempt_id, updated_at = excluded.updated_at,curator_hints_json=excluded.curator_hints_json RETURNING *`)
        .get(old?.reservoir_id ?? randomUUID(), key, label, input.primary_direction, identity,
          canonicalJson(provenance), canonicalJson(channels), (old?.corroboration_count ?? 0) + Number(corroborates),
          track, formId, targetVersion, input.potential_rank ?? old?.potential_rank ?? null,
          input.potential_rationale_zh ?? old?.potential_rationale_zh ?? null, input.ranker_attempt_id ?? old?.ranker_attempt_id ?? null, now, now, canonicalJson(hints));
    });
  }

  *#claimable(batchId, readyOrder, onlyIds) {
    const db = this.store.db;
    const selected = onlyIds?.length ? JSON.stringify(onlyIds) : null;
    if (this.getActivePause()) return null;
    const slot = db.prepare(`SELECT dispatch_frozen, target,
      (SELECT COUNT(*) FROM selection_run_cards WHERE batch_id=r.batch_id AND gate4_delivered=1) +
      (SELECT COUNT(*) FROM reservoir_items WHERE claim_batch_id=r.batch_id AND status IN ('investigating','paused_external')) AS occupied
      FROM selection_runs r WHERE batch_id=?`).get(batchId);
    if (slot) {
      const buffer = Math.min(3, Math.ceil(slot.target * 0.4));
      if (slot.dispatch_frozen || (!selected && slot.occupied >= slot.target + buffer)) return null;
    }
    const last = db.prepare('SELECT promotion_track, claim_sequence FROM reservoir_items WHERE claim_sequence IS NOT NULL ORDER BY claim_sequence DESC LIMIT 1').get();
    // Alternate protected and ordinary turns when both lanes have stock.
    // FIFO in the protected lane also serves older, low-ranked steady leads.
    const protectSteady = Number(Boolean(last) && last.promotion_track !== STEADY);
    const candidates = db.prepare(`WITH ${PRODUCT_BANS}
      SELECT r.reservoir_id, r.manual_recheck_requested, r.promotion_track AS lane, f.*
      FROM reservoir_items r LEFT JOIN candidate_forms f ON f.form_id = r.form_id
      WHERE r.status = 'queued' AND (r.form_id IS NULL OR r.target_spec_version = f.spec_version)
        AND (? IS NULL OR r.reservoir_id IN (SELECT value FROM json_each(?)))
        AND COALESCE(r.scratch_reason_code,'') NOT GLOB 'owner_deferred_duplicate*'
        AND NOT EXISTS (SELECT 1 FROM product_bans b WHERE b.form_id = r.form_id)
        AND NOT EXISTS (SELECT 1 FROM reservoir_items claimed WHERE (claimed.claim_batch_id = ? OR claimed.status IN ('investigating','paused_external'))
          AND claimed.form_id = r.form_id AND claimed.target_spec_version = r.target_spec_version)
        AND (r.manual_recheck_requested OR NOT EXISTS (SELECT 1 FROM candidate_presentations p WHERE p.form_id = r.form_id
          AND p.spec_version = r.target_spec_version AND p.delivery_kind = 'report_verified'))
        AND (r.manual_recheck_requested OR NOT EXISTS (SELECT 1 FROM selection_run_cards c
          JOIN reservoir_items sealed ON sealed.reservoir_id=c.reservoir_id AND sealed.claim_batch_id=c.batch_id
          WHERE c.next_action='sealed' AND sealed.form_id=r.form_id AND sealed.target_spec_version=r.target_spec_version
            AND sealed.inspected_spec_sha256=f.spec_sha256))
        AND NOT EXISTS (SELECT 1 FROM calibration_tracking c WHERE c.form_id = r.form_id AND c.spec_version = r.target_spec_version
          AND (c.owner_decision_source = 'script_demo_excluded' OR c.owner_decision IN ('keep','sample_check')
            OR (NOT r.manual_recheck_requested AND (c.owner_decision_source = 'owner_confirmed' OR c.owner_decision IN ('drop','hold')
              OR c.system_verdict = 'private_mold_reserved'))))
        AND (r.manual_recheck_requested OR NOT EXISTS (SELECT 1 FROM reservoir_items s WHERE s.form_id = r.form_id
          AND s.target_spec_version = f.spec_version AND s.inspected_spec_sha256 = f.spec_sha256 AND s.scratch_scope = 'spec_version_only'))
      ORDER BY r.manual_recheck_requested DESC,
        (SELECT key FROM json_each(?) WHERE value=r.reservoir_id) ASC NULLS LAST,
        EXISTS (SELECT 1 FROM selection_run_cards ready
        WHERE ready.reservoir_id=r.reservoir_id AND ready.next_action='ready_for_delivery') DESC,
        ((r.promotion_track IS ?) = ?) DESC,
        CASE WHEN r.promotion_track = ? THEN r.rowid END, r.potential_rank ASC NULLS LAST,
        r.corroboration_count DESC, r.rowid`);
    for (const candidate of candidates.iterate(selected, selected, batchId, JSON.stringify(readyOrder), STEADY, protectSteady, STEADY)) {
      if (candidate.form_id && !candidate.manual_recheck_requested &&
        this.specificationDecisionReason(candidate)) continue;
      yield { reservoir_id: candidate.reservoir_id, sequence: (last?.claim_sequence ?? 0) + 1,
        ordinary: !candidate.form_id && !candidate.manual_recheck_requested && candidate.lane !== STEADY };
    }
  }

  // Only unbound ordinary leads can trade places in the offline comparison.
  // Use the claim query itself so a visible catalog entry need not be eligible.
  explorationChoices(batchId, readyOrder) {
    const options = [];
    for (const row of this.#claimable(batchId, readyOrder)) {
      if (!row.ordinary && !options.length) return null;
      if (row.ordinary) options.push(row);
    }
    if (options.length < 2) return null;
    const choices = this.store.db.prepare(`SELECT r.reservoir_id,r.canonical_label,r.primary_direction,
      json_extract(r.curator_hints_json,'$.buyer_task') AS buyer_task,
      json_extract(r.merge_provenance_json,'$[0].lead_id') AS lead_id, r.potential_rationale_zh,
      json_extract(r.curator_hints_json,'$.saleable_components') AS kit
      FROM json_each(?) q JOIN reservoir_items r ON r.reservoir_id=q.value ORDER BY q.key`)
      .all(JSON.stringify(options.map(row => row.reservoir_id)));
    for (const row of choices) row.kit = JSON.parse(row.kit ?? 'null');
    return { sequence: options[0].sequence, choices };
  }

  claimNextReservoirItem(batchId = null, readyOrder = [], onlyIds = null, preference = null) {
    const db = this.store.db;
    return this.store.runInTransaction(() => {
      const trial = preference && !onlyIds && this.store.dbPath === ':memory:';
      let selected;
      for (const row of this.#claimable(batchId, readyOrder, onlyIds)) {
        selected ??= row;
        if (!trial || !selected.ordinary || selected.sequence !== preference.sequence ||
            selected.reservoir_id !== preference.head) break;
        if (row.ordinary && row.reservoir_id === preference.reservoir_id) {
          selected = row;
          break;
        }
      }
      if (!selected) return null;
      const item = db.prepare(`UPDATE reservoir_items SET status = 'investigating', claim_sequence = ?, claim_batch_id = ?,
        scratch_reason_code = NULL, updated_at = ? WHERE reservoir_id = ? RETURNING *, manual_recheck_requested AS recheck_requested`)
        .get(selected.sequence, batchId, this.store._now(), selected.reservoir_id);
      return { ...item, target_form: item.form_id ? this.store.getCandidateForm(item.form_id) : null };
    });
  }

  // One observed lead can reveal several distinct sale units. Reuse the existing queue
  // for each child so target limits, scratches and retry checkpoints still apply per form.
  expandInvestigatedLead(claim, entries) {
    if (!Array.isArray(entries) || !entries.length) throw new Error('A lead investigation needs at least one specification.');
    const ids = entries.map(entry => assertNonemptyString(entry.form?.form_id, 'investigated form_id'));
    if (new Set(ids).size !== ids.length) throw new Error('Each investigated sale unit needs a distinct form_id.');
    const primaryId = claim.form_id ?? ids[0];
    const primary = entries[ids.indexOf(primaryId)];
    if (!primary) throw new Error('The resumed investigation omits its bound form.');
    if (claim.origin_reservoir_id) return primary;

    const boundPrimary = this.store.runInTransaction(() => {
      const now = this.store._now();
      const siblings = this.store.db.prepare('SELECT * FROM reservoir_items WHERE origin_reservoir_id = ?').all(claim.reservoir_id);
      const recorded = new Map(siblings.map(row => [row.form_id, row]));
      if (siblings.some(row => !ids.includes(row.form_id))) throw new Error('The resumed investigation omits a derived specification.');
      let first;
      for (const entry of entries) {
        const { form } = this.store.upsertCandidateForm(entry.form);
        const identity = entry.physical_spec == null ? '{}' : reservoirPhysicalIdentity(entry.physical_spec);
        const previous = form.form_id === primaryId ? claim : recorded.get(form.form_id);
        if ((previous?.inspected_spec_sha256 && previous.inspected_spec_sha256 !== form.spec_sha256) ||
            (previous?.target_spec_version && previous.target_spec_version !== form.spec_version)) {
          throw new Error('The previously investigated specification changed during this batch.');
        }
        if (form.form_id === primaryId) {
          this.store.db.prepare(`UPDATE reservoir_items SET form_id=?, target_spec_version=?, inspected_spec_sha256=?,
            card_as_of_date=?, physical_spec_json=CASE WHEN physical_spec_json='{}' THEN ? ELSE physical_spec_json END WHERE reservoir_id=?`)
            .run(form.form_id, form.spec_version, form.spec_sha256, entry.card_as_of_date, identity, claim.reservoir_id);
          first = { form_id: form.form_id, target_spec_version: form.spec_version, inspected_spec_sha256: form.spec_sha256,
            card_as_of_date: entry.card_as_of_date };
          continue;
        }
        if (previous) continue;
        const key = canonicalJson(['derived_spec', claim.reservoir_id, form.form_id, form.spec_version]);
        this.store.db.prepare(`INSERT INTO reservoir_items(
          reservoir_id, origin_reservoir_id, synonym_cluster_key, canonical_label, primary_direction, source_channels_json,
          corroboration_count, physical_spec_json, merge_provenance_json, promotion_track, potential_rank,
          form_id, target_spec_version, inspected_spec_sha256, card_as_of_date, status, created_at, updated_at, curator_hints_json)
          SELECT ?, reservoir_id, ?, ?, primary_direction, source_channels_json, corroboration_count, ?, merge_provenance_json,
            promotion_track, potential_rank, ?, ?, ?, ?, 'queued', ?, ?, curator_hints_json FROM reservoir_items WHERE reservoir_id=?
          ON CONFLICT(synonym_cluster_key) DO NOTHING`)
          .run(randomUUID(), key, form.label, identity, form.form_id, form.spec_version, form.spec_sha256,
            entry.card_as_of_date, now, now, claim.reservoir_id);
      }
      return first;
    });
    Object.assign(claim, boundPrimary);
    return primary;
  }

  scratchReservoirItem(id, { scratch_scope: scope, scratch_reason_code: reason, form_id, spec_version, spec_sha256 }) {
    assertNonemptyString(reason, 'scratch_reason_code');
    if (!['spec_version_only', 'product_permanent'].includes(scope) || (scope === 'product_permanent') !== BAN_CODES.includes(reason)) {
      throw new TypeError('Product-permanent exclusions are restricted to statutory children and strict date-dependent products.');
    }
    return this.store.runInTransaction(() => {
      const row = this.store.db.prepare('SELECT * FROM reservoir_items WHERE reservoir_id = ?').get(id);
      if (!row) throw new Error('Unknown reservoir item.');
      if (row.scratch_scope === 'product_permanent' && scope !== row.scratch_scope) throw new Error('Permanent exclusion cannot be reopened.');
      const formId = row.form_id ?? form_id ?? null;
      const form = formId && this.store.getCandidateForm(formId);
      if ((form_id && form_id !== formId) || (scope === 'spec_version_only' && !form) ||
          (row.target_spec_version != null && row.target_spec_version !== spec_version) ||
          (formId && (!form || spec_version !== form.spec_version || spec_sha256 !== form.spec_sha256))) {
        throw new Error('Scratch requires the inspected candidate specification.');
      }
      return this.store.db.prepare(`UPDATE reservoir_items SET status = ?, scratch_scope = ?, scratch_reason_code = ?,
        form_id = ?, target_spec_version = ?, inspected_spec_sha256 = ?, manual_recheck_requested = 0, updated_at = ?
        WHERE reservoir_id = ? RETURNING *`).get(scope === 'product_permanent' ? 'scratched_banned' : 'scratched_spec',
          scope, reason, formId, form?.spec_version ?? null, form?.spec_sha256 ?? null, this.store._now(), id);
    });
  }

  requestReservoirRecheck(id, { dryRun = false } = {}) {
    return this.store.runInTransaction(() => {
      const row = this.store.db.prepare('SELECT * FROM reservoir_items WHERE reservoir_id = ?').get(id);
      if (!row) throw new Error('Unknown reservoir item.');
      if (row.scratch_scope === 'product_permanent' || this.isProductPermanentlyExcluded(row.form_id)) throw new Error('Permanent exclusion cannot be reopened.');
      const form = row.form_id && this.store.getCandidateForm(row.form_id);
      if (!form || row.target_spec_version !== form.spec_version) throw new Error('Recheck needs the current candidate specification.');
      const calibration = this.store.getCalibrationTrackingForForm(row.form_id, row.target_spec_version);
      if (['keep', 'sample_check'].includes(calibration?.owner_decision) || calibration?.owner_decision_source === 'script_demo_excluded') {
        throw new Error('This calibration decision is outside the investigation queue.');
      }
      if (row.manual_recheck_requested) return row;
      if (row.status !== 'parked_pending_pool' && row.scratch_scope !== 'spec_version_only' &&
        !['drop', 'hold'].includes(calibration?.owner_decision) &&
        !this.specificationDecisionReason(form)) {
        throw new Error('Only a scratched or excluded specification can be requeued for recheck.');
      }
      if (dryRun) return row;
      return this.store.db.prepare(`UPDATE reservoir_items SET status = 'queued', scratch_scope = NULL, claim_batch_id = NULL,
        manual_recheck_requested = 1, updated_at = ? WHERE reservoir_id = ? RETURNING *`).get(this.store._now(), id);
    });
  }

  // Only a Responses ID supports read-only recovery. No decision can be fetched
  // by ID. Keep the original card and every attempt intact until reconciliation.
  unresolvedChargeCards(batchId = null) {
    if (!this.store._hasTable('openai_request_ledger')) return new Set();
    const held = this.store.db.prepare(`SELECT DISTINCT a.reservoir_id FROM selection_card_attempts a
      JOIN openai_request_ledger p USING(attempt_id)
      WHERE (? IS NULL OR a.batch_id=?) AND p.status='pending_recovery'
        AND (p.provider_response_id IS NULL OR p.endpoint='/v1/decisions')`).all(batchId, batchId);
    return new Set(held.map(row => row.reservoir_id));
  }

  resumeWaiting({ waitReason, batchId, onlyIds, dryRun = false }) {
    if (!batchId && !/^wait_[a-z0-9_]+$/.test(waitReason ?? '')) throw new TypeError('需要明确的 wait_* 原因。');
    const resume = () => {
      const db = this.store.db;
      const rows = db.prepare(`SELECT r.*,c.next_action,c.decision_json FROM reservoir_items r
        LEFT JOIN selection_run_cards c ON c.reservoir_id=r.reservoir_id AND c.batch_id=r.claim_batch_id
        LEFT JOIN candidate_forms f ON f.form_id=r.form_id
        WHERE r.status='parked_pending_pool' AND COALESCE(r.scratch_reason_code,'') NOT GLOB 'owner_deferred_duplicate*'
          AND (r.form_id IS NULL OR (f.spec_version=r.target_spec_version AND (r.inspected_spec_sha256 IS NULL OR f.spec_sha256=r.inspected_spec_sha256)))
          AND NOT EXISTS (SELECT 1 FROM calibration_tracking o WHERE o.form_id=r.form_id AND o.spec_version=r.target_spec_version
            AND (o.owner_decision IN ('keep','sample_check') OR o.owner_decision_source='script_demo_excluded'
              OR (o.owner_decision IN ('drop','hold') AND (? IS NULL OR r.manual_recheck_requested=0))))
          AND (? IS NULL OR (r.claim_batch_id=? AND c.decision_json IS NULL))`).all(batchId ?? null, batchId ?? null, batchId ?? null);
      const ids = [];
      const held = this.unresolvedChargeCards(batchId);
      for (const row of rows) {
        if (held.has(row.reservoir_id) || (onlyIds?.length && !onlyIds.includes(row.reservoir_id))) continue;
        let reason = row.scratch_reason_code;
        if (!reason || reason === 'pending_evidence') {
          const saved = row.decision_json && readCardArtifact(db, row.decision_json);
          const checks = saved?.candidate?.selection_checks;
          reason = selectionWaitReason(row.next_action, saved?.candidate);
          const score = saved?.score;
          const primary = score?.operating_periods?.find(period =>
            period.id === (score.qualification?.primary_period_id ?? score.qualification?.display_period_id)) ?? score;
          const range = primary?.diagnostics?.economics?.margin_range;
          const passed = range ? meetsMarginFloor(range) : checks?.first_factory_passed;
          if (!reason && checks?.price_band && passed && !saved.candidate.sp_api_calibration?.finalist_calibration_complete) reason = 'wait_sp_api';
          if (!reason && checks?.checked_factories && checks.needs_another_before_cost_kill && !checks.first_factory_passed) reason = 'wait_second_factory';
        }
        if ((waitReason && reason !== waitReason) || !reason?.startsWith('wait_') || this.isProductPermanentlyExcluded(row.form_id)) continue;
        ids.push(row.reservoir_id);
        if (dryRun) continue;
        db.prepare(`UPDATE reservoir_items SET status=?,claim_batch_id=?,manual_recheck_requested=?,scratch_reason_code=NULL,updated_at=?
          WHERE reservoir_id=?`).run(batchId ? 'investigating' : 'queued', batchId ?? null, batchId ? row.manual_recheck_requested : 1, this.store._now(), row.reservoir_id);
      }
      return ids;
    };
    return dryRun ? resume() : this.store.runInTransaction(resume);
  }

  listDeepResearchFolder() {
    return this.store.db.prepare(`SELECT * FROM calibration_tracking WHERE ${OWNER_FOLDER} ORDER BY form_id, spec_version`)
      .all().map(row => this.store._deserializeCalibrationRow(row));
  }

  getActivePause(queue = this.store.getQueueState('gate1b_1688_queue')) {
    if (queue?.status === 'CAPTCHA_PAUSED') return { ...queue, surface_id: '1688' };
    return this.store.db.prepare(
      "SELECT * FROM surface_pause_state WHERE status <> 'active' ORDER BY updated_at, surface_id LIMIT 1",
    ).get() ?? null;
  }

  selectNextStoreBatch({
    limit = BUSINESS_THRESHOLDS.default_qualifying_card_limit, pendingPool = false, includeShown = false,
    asOfDate = toUsSiteCalendarDate(this.store._now()) ?? this.store._now().slice(0, 10),
  } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('limit must be a positive integer >= 1.');
    if (pendingPool && includeShown) throw new TypeError('pendingPool and includeShown cannot both be true.');
    const fallbackNow = this.store._now();
    const day = asOfDate != null
      ? String(asOfDate).slice(0, 10)
      : (toUsSiteCalendarDate(fallbackNow) ?? String(fallbackNow).slice(0, 10));
    if (!validEvidenceDate(day)) throw new TypeError('asOfDate must be a valid calendar date (YYYY-MM-DD).');

    const db = this.store.db;
    const forms = db.prepare(`WITH ${legacyQueueSources(this.store)} ${PRODUCT_BANS}
      SELECT f.*, p.presented_at, p.presentation_count AS shown_count,
        c.system_verdict, c.owner_decision, c.owner_decision_source,
        EXISTS(SELECT 1 FROM product_bans b WHERE b.form_id = f.form_id) AS banned,
        EXISTS(SELECT 1 FROM reservoir_items r WHERE r.form_id = f.form_id AND r.scratch_scope = 'spec_version_only'
          AND r.target_spec_version = f.spec_version AND r.inspected_spec_sha256 = f.spec_sha256) AS scratched,
        EXISTS(SELECT 1 FROM lead_form_links l JOIN raw_leads rl USING(lead_id)
          WHERE l.form_id = f.form_id AND rl.source_channel GLOB 'historical_trial_*') AS drill_lead,
        (SELECT COUNT(*) FROM sourcing_quotes_1688 q WHERE q.form_id = f.form_id
          AND q.spec_version = f.spec_version AND q.quote_status = 'verified') AS verified_quotes
      FROM candidate_forms f LEFT JOIN candidate_presentations p USING(form_id, spec_version)
      LEFT JOIN calibration_tracking c USING(form_id, spec_version)`).all();
    const evaluations = Map.groupBy(db.prepare(`SELECT ${EVALUATION_COLUMNS} FROM evaluations ${EVALUATION_ORDER}`).all(), e => e.form_id);
    const excluded = {
      historical_trial_drill: 0, terminal_lifecycle_or_private_mold: 0, cooldown_active: 0,
      gate1a_rejected_json: 0, gate1b_rejected_json: 0, legacy_pre_r59_archived: 0,
      evaluation_reserved_or_excluded: 0, calibration_decided_or_excluded: 0, reservoir_scratched: 0,
    };
    const unseen = [], pending = [];
    for (const f of forms) {
      const { a, b, evals, latest, mode, lifecycle, reason: specReason } = specificationDecision(f, evaluations.get(f.form_id) ?? []);
      let reason;
      if (f.banned || f.scratched) reason = 'reservoir_scratched';
      else if (f.drill_lead) reason = 'historical_trial_drill';
      else if (specReason === 'terminal_lifecycle_or_private_mold') reason = specReason;
      else if (f.cooldown_until > day) reason = 'cooldown_active';
      else if (specReason) reason = specReason;
      else if (['owner_confirmed','script_demo_excluded'].includes(f.owner_decision_source) || DECIDED.has(f.owner_decision) ||
        f.system_verdict === 'private_mold_reserved') reason = 'calibration_decided_or_excluded';
      if (reason) {
        excluded[reason]++;
        continue;
      }

      const tier1 = READY.has(lifecycle) || (!evals.length && b?.status === 'gate1b_passed');
      (f.presented_at ? pending : unseen).push({
        form_id: f.form_id, spec_version: f.spec_version, spec_sha256: f.spec_sha256,
        label: f.label, target_child_asin: f.target_child_asin, lifecycle_status: lifecycle,
        promotion_track: f.promotion_track, priority_tier: tier1 ? 1 : (evals.length ? 3 : 2),
        gate1a_status: a?.gate_status ?? null, gate1b_status: b?.status ?? null, eval_count: evals.length,
        max_eval_rev: evals.length ? Math.max(...evals.map(e => e.profile_revision)) : null,
        latest_qualification_mode: mode, latest_queue_bucket: latest[0]?.queue_bucket ?? null,
        verified_quotes_count: f.verified_quotes, calibration_status: f.system_verdict ? {
          system_verdict: f.system_verdict, owner_decision: f.owner_decision, owner_decision_source: f.owner_decision_source,
        } : null,
        last_presented_at: f.presented_at, presentation_count: f.shown_count ?? 0, created_at: f.created_at,
      });
    }
    unseen.sort(comparePriority);
    pending.sort((a, b) => a.last_presented_at.localeCompare(b.last_presented_at) || comparePriority(a, b));
    const pool = pendingPool ? pending : (includeShown ? unseen.concat(pending) : unseen);
    const selected = pool.slice(0, limit);
    return {
      limit, as_of_date: day, pool_mode: pendingPool ? 'pending_pool_only' : (includeShown ? 'unseen_then_pending_pool' : 'unseen_only'),
      selected, selected_count: selected.length, total_eligible_count: unseen.length + pending.length,
      unseen_eligible_count: unseen.length, pending_pool_total_count: pending.length,
      pending_pool_skipped_count: pendingPool ? 0 : pending.length - selected.filter(f => f.last_presented_at).length,
      pending_pool_form_ids: pending.map(f => f.form_id), excluded_counts: excluded,
    };
  }

  commitVerifiedReportPresentation({ report_dir, forms, report_html_sha256, result_json_sha256, receipt_json_sha256, astra_review_id,
    stopped_batch_id = null }, completeRun) {
    if (!Array.isArray(forms)) throw new TypeError('A verified delivery needs its selected specifications.');
    if (forms.length) assertNonemptyString(astra_review_id, 'astra_review_id');
    const readVerified = (name, expected) => {
      const bytes = readFileSync(resolve(report_dir, name));
      if (sha256Hex(bytes) !== expected) throw new Error(name + ' SHA-256 mismatch.');
      return bytes;
    };
    const html = readVerified('index.html', report_html_sha256);
    const resultBytes = readVerified('result.json', result_json_sha256);
    const receipt = JSON.parse(readVerified('receipt.json', receipt_json_sha256));
    if (receipt.status !== 'complete') throw new Error('Report receipt is incomplete.');
    for (const [name, hash, size, declared] of [
      ['index.html', report_html_sha256, html.length, receipt.html_sha256],
      ['result.json', result_json_sha256, resultBytes.length, receipt.result_sha256],
    ]) {
      const binding = receipt.outputs?.[name];
      if (binding?.sha256 !== hash || (declared !== undefined && declared !== hash) || (binding.bytes !== undefined && binding.bytes !== size)) {
        throw new Error('Report receipt ' + name + ' binding differs from verified disk bytes.');
      }
    }
    const result = JSON.parse(resultBytes);
    assertNoRawPii(result, 'redacted result.json');
    if (containsRawEmail(result) || containsSecretToken(result)) throw new Error('result.json is not redacted.');
    if (!Array.isArray(result.qualifying_order)) throw new Error('The report lacks its qualifying order.');
    const qualifyingIds = new Set(result.qualifying_order);
    if (qualifyingIds.size !== result.qualifying_order.length || qualifyingIds.size !== forms.length) {
      throw new Error('Selected specifications must cover the complete qualifying report exactly once.');
    }
    const selectedIds = new Set();
    for (const f of forms) {
      assertNonemptyString(f?.form_id, 'presentation form_id');
      const reportId = redactRawEmails(f.form_id);
      const spec = receipt.presentation_specs?.find(s =>
        s.form_id === reportId && s.spec_version === f.spec_version && s.spec_sha256 === f.spec_sha256);
      if (receipt.presentation_specs && !spec) {
        throw new Error('Delivered specification differs from the report receipt.');
      }
      const selectedId = spec?.candidate_id ?? reportId;
      if (!qualifyingIds.has(selectedId) || selectedIds.has(selectedId)) throw new Error('Selected form is missing or repeated in the qualifying report.');
      selectedIds.add(selectedId);
      // Older report receipts do not contain a roster. A reissued form needs a
      // version-bound evaluation receipt linking these exact report bytes to it.
      if (!spec && f.spec_version > 1 && !this.store.getEvaluationsForForm(f.form_id).some(e => {
        const r = JSON.parse(e.receipt_json);
        return sameSpecification(f, r.spec_version, r.form_spec_sha256) &&
          [r, ...(r.batch_receipts ?? [])].some(b => b.batch_html_sha256 === report_html_sha256 && b.batch_result_sha256 === result_json_sha256);
      })) throw new Error('Report has no binding for this specification.');
    }
    return this.store.runInTransaction(() => {
      const committed = this.#commitPresentations(forms, this.store._now(), {
        report_html_path: resolve(report_dir, 'index.html'), report_html_sha256, result_json_sha256, receipt_json_sha256, astra_review_id,
        allow_paused_delivery: stopped_batch_id != null && receipt.batch_id === stopped_batch_id &&
          !!this.store.db.prepare("SELECT 1 FROM selection_runs WHERE batch_id=? AND report_dir=? AND dispatch_frozen=1 AND status='publishing'")
            .get(stopped_batch_id,resolve(report_dir)),
      });
      if (completeRun) completeRun();
      return committed;
    });
  }

  markFormsPresented(forms, presentedAt = this.store._now()) {
    return this.#commitPresentations(forms, presentedAt, null);
  }

  #commitPresentations(forms, presentedAt, report) {
    if (!Array.isArray(forms)) throw new TypeError('formIds must be an array.');
    const ts = this.store._normalizeOptionalIsoTimestamp(presentedAt, 'presentedAt') ?? this.store._now();
    const recordBatch = () => {
      if (!report?.allow_paused_delivery && this.getActivePause()) throw new Error('Presentation paused before delivery could be recorded.');
      const record = this.store.db.prepare(`INSERT INTO candidate_presentations
        (form_id, spec_version, spec_sha256, presented_at, delivery_kind, report_html_path, report_html_sha256,
         result_json_sha256, receipt_json_sha256, astra_review_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(form_id, spec_version) DO UPDATE SET delivery_kind = excluded.delivery_kind,
          presented_at = excluded.presented_at, report_html_path = excluded.report_html_path,
          report_html_sha256 = excluded.report_html_sha256, result_json_sha256 = excluded.result_json_sha256,
          receipt_json_sha256 = excluded.receipt_json_sha256, astra_review_id = excluded.astra_review_id
        WHERE excluded.delivery_kind = 'report_verified' AND candidate_presentations.receipt_json_sha256 IS NOT excluded.receipt_json_sha256
        RETURNING presentation_count`);
      const project = this.store.db.prepare('UPDATE candidate_forms SET last_presented_at = ?, presentation_count = ? WHERE form_id = ?');
      const ids = new Set();
      let updated = 0;
      for (const input of forms) {
        // String IDs are the original synchronous SelectionStore API. Publishers pass their selected snapshot.
        const legacyId = !report && typeof input === 'string';
        const id = legacyId ? input.trim() : input?.form_id;
        if (!nonemptyStr(id)) continue;
        ids.add(id);
        const form = this.store.getCandidateForm(id);
        if (!form && legacyId) continue;
        if (!form || (!legacyId && (form.spec_version !== input.spec_version || form.spec_sha256 !== input.spec_sha256))) {
          throw new Error('Presentation specification changed before delivery could be recorded.');
        }
        const recorded = record.get(id, form.spec_version, form.spec_sha256, ts, report ? 'report_verified' : 'queue_export',
          report?.report_html_path ?? null, report?.report_html_sha256 ?? null, report?.result_json_sha256 ?? null,
          report?.receipt_json_sha256 ?? null, report?.astra_review_id ?? null);
        if (recorded) {
          project.run(ts, recorded.presentation_count, id);
          updated++;
        }
      }
      return { updated_count: updated, presented_at: ids.size ? ts : null, form_ids: [...ids] };
    };
    if (!this.store.db.isTransaction) return this.store.runInTransaction(recordBatch);
    // The caller may handle a failed delivery and still commit its surrounding work.
    const db = this.store.db;
    db.exec('SAVEPOINT presentation_batch');
    try {
      const recorded = recordBatch();
      db.exec('RELEASE presentation_batch');
      return recorded;
    } catch (error) {
      db.exec('ROLLBACK TO presentation_batch; RELEASE presentation_batch');
      throw error;
    }
  }
}
