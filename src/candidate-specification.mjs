import { assertPlainObject, canonicalJson, sha256Hex } from './utils/objects.mjs';

export const LIFECYCLE_DEFERRAL_REASON = 'Synchronized from SQLite lifecycle_status: deferred.';

function substantiveAttribute(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0;
  return value != null && typeof value === 'object' && Object.values(value).some(substantiveAttribute);
}

export function reservoirPhysicalIdentity(spec) {
  assertPlainObject(spec, 'physical_spec');
  const { color, ...physical } = spec;
  if (!substantiveAttribute(physical)) {
    throw new TypeError('Supply a substantive physical attribute or an independent specification identifier.');
  }
  return canonicalJson(physical);
}

export function specificationSha256(form) {
  return sha256Hex(canonicalJson({
    buyer_task: form.buyer_task.trim(),
    saleable_set_composition: form.saleable_set_composition,
    grade_or_material: form.grade_or_material ?? null,
    target_child_asin: form.target_child_asin ?? null,
    leaf_node_path: form.leaf_node_path ?? null,
  }));
}

export function sameSpecification(form, version, hash) {
  if (hash != null && hash !== form.spec_sha256) return false;
  if (version != null) return version === form.spec_version;
  return hash != null || form.spec_version === 1;
}

export function hasProvenRightsConflictOnCurrentSpec(form) {
  if (!form) return false;
  return [form.gate1a_result_json, form.gate1b_result_json].some(raw => {
    try {
      const gate = JSON.parse(raw);
      return gate?.specific_rights_conflict_proven === true && gate.spec_sha256 === form.spec_sha256 &&
        sameSpecification(form, gate.spec_version, gate.spec_sha256);
    } catch { return false; }
  });
}

// Frozen batches predate candidate_forms. Reconstruct their original saleable set
// using the same fallback fields for both replay and standalone report export.
export function formFromBatchCandidate(candidate, scored) {
  const formId = candidate.discovery?.form_id ?? candidate.id;
  const label = candidate.discovery?.label || scored?.label || scored?.name || candidate.label || formId;
  const saleableUnit = candidate.saleable_unit || candidate.economics?.saleable_unit ||
    candidate.operating_periods?.[0]?.scenarios?.[0]?.saleable_unit || scored?.economics?.saleable_unit ||
    scored?.operating_periods?.[0]?.scenarios?.[0]?.saleable_unit || label;
  return {
    form_id: formId, product_family_key: candidate.id, label,
    buyer_task: (typeof candidate.buyer_task === 'string' && candidate.buyer_task.trim()) || candidate.discovery?.description || saleableUnit,
    saleable_set_composition: candidate.saleable_set_composition && typeof candidate.saleable_set_composition === 'object'
      ? candidate.saleable_set_composition : { saleable_unit: saleableUnit },
    grade_or_material: candidate.grade_or_material ?? null,
    target_child_asin: candidate.target_child_asin ?? null,
    leaf_node_path: candidate.leaf_node_path ?? null,
  };
}

function historicalVersion(store, formId, hash) {
  const versions = new Set();
  for (const row of store.getEvaluationsForForm(formId)) {
    const receipt = JSON.parse(row.receipt_json);
    if (receipt.form_spec_sha256 === hash && receipt.spec_version != null) versions.add(receipt.spec_version);
  }
  if (store._hasTable('candidate_presentations')) {
    const rows = store.db.prepare('SELECT spec_version FROM candidate_presentations WHERE form_id = ? AND spec_sha256 = ?')
      .all(formId, hash);
    for (const row of rows) versions.add(row.spec_version);
  }
  if (store._hasTable('calibration_tracking')) {
    const rows = store.db.prepare('SELECT spec_version FROM calibration_tracking WHERE form_id = ? AND form_spec_sha256 = ?')
      .all(formId, hash);
    for (const row of rows) versions.add(row.spec_version);
  }
  return versions.size === 1 ? [...versions][0] : null;
}

export function batchSpecification(store, candidate, { frozenSha, bundleHash, scored } = {}) {
  const id = candidate.discovery?.form_id ?? candidate.id;
  const current = store.getCandidateForm(id);
  let version = candidate.spec_version;
  let hash = frozenSha ?? candidate.spec_sha256;
  if (hash == null) {
    const useStored = current && (version == null || version === current.spec_version) && candidate.saleable_set_composition == null;
    hash = useStored ? current.spec_sha256 : specificationSha256(formFromBatchCandidate(candidate, scored));
  }
  if (version == null && bundleHash && current) {
    // A repeat of identical frozen evidence already belongs to a particular revision,
    // including when the live form has since returned to the original material.
    version = store.db.prepare(`SELECT receipt_json ->> '$.spec_version' AS version FROM evaluations
      WHERE form_id = ? AND evidence_bundle_sha256 = ? AND receipt_json ->> '$.form_spec_sha256' = ?
        AND receipt_json ->> '$.spec_version' IS NOT NULL LIMIT 1`).get(id, bundleHash, hash)?.version;
  }
  if (version == null) {
    if (!current) version = 1;
    else if (current.spec_sha256 === hash) version = current.spec_version;
    else version = historicalVersion(store, id, hash);
  }
  if (version != null && (!Number.isSafeInteger(version) || version < 1)) throw new TypeError('Invalid candidate spec_version.');
  return { candidate_id: candidate.id, form_id: id, spec_version: version, spec_sha256: hash };
}

export function qualifyingPresentationSpecs(store, candidates, scoredResult) {
  const inputs = new Map(candidates.map(c => [c.id, c]));
  const scores = new Map(scoredResult.candidates.map(c => [c.candidate_id, c]));
  return scoredResult.qualifying_order.map(id => {
    const spec = batchSpecification(store, inputs.get(id), { scored: scores.get(id) });
    if (!Number.isSafeInteger(spec.spec_version) || spec.spec_version < 1) {
      throw new Error('The qualifying report needs a known spec_version for ' + id + '.');
    }
    return spec;
  });
}

export function scoredEvaluationPeriods(scored, candidateId) {
  const seasonal = Array.isArray(scored.operating_periods) && scored.operating_periods.length > 0;
  const periods = seasonal ? scored.operating_periods : [scored];
  return periods.map(period => {
    const queue = period.queue ?? scored.queue;
    const coveredWeight = period.covered_weight ?? 0;
    return {
      period_id: seasonal ? period.id : 'annual',
      sort_keys: {
        queue,
        total_range: period.total_range ?? null,
        supported_range: period.supported_range ?? null,
        covered_weight: coveredWeight,
        candidate_id: candidateId,
      },
      queue_bucket: queue,
      covered_weight: coveredWeight,
      supported_range: period.supported_range ?? [0, 0],
      total_range: period.total_range ?? null,
    };
  });
}

export function evaluationSpecification(spec, scored) {
  const dateDeferrals = [scored, ...(scored.operating_periods ?? [])].flatMap(panel =>
    (panel.screening?.conditions ?? []).filter(condition => condition.id === 'strong_date_dependency' && condition.status === 'defer'));
  return {
    spec_version: spec.spec_version,
    form_spec_sha256: spec.spec_sha256,
    ...(dateDeferrals.length ? { strong_date_dependency: dateDeferrals.some(c => c.input?.reason !== LIFECYCLE_DEFERRAL_REASON) } : {}),
  };
}
