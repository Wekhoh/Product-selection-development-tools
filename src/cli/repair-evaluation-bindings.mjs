import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { getFba2027RateTableSnapshot } from '../fba-calculator.mjs';
import { canonicalJson, computeEvidenceBundleHash, sha256Hex, stripAdvisoryAttachmentsForBundleHash } from '../store.mjs';

function requireEvidence(condition, message) {
  if (!condition) throw new Error(`Cannot repair historical evaluations: ${message}`);
}

const serializedReview = c => c.evidence_review == null ? null : canonicalJson(c.evidence_review);
const reportKey = (resultHash, htmlHash) => `${resultHash}/${htmlHash}`;
const bundleKey = (row, sha) => canonicalJson([row.form_id, row.period_id, row.profile_revision, sha]);

function loadPublications(manifestPath, profile) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  requireEvidence(Array.isArray(manifest.reports) && manifest.reports.length, 'the report index is empty');
  const bytes = path => readFileSync(resolve(dirname(manifestPath), path));
  const reports = new Map();
  for (const files of manifest.reports) {
    const receipt = JSON.parse(bytes(files.receipt));
    const resultBytes = bytes(files.result);
    const batchBytes = bytes(files.batch);
    const batch = JSON.parse(batchBytes);
    const result = JSON.parse(resultBytes);
    requireEvidence(receipt.kind === 'canonical_live_batch_assembly' && receipt.as_of_date &&
      [receipt, batch, result].every(x => x.profile_revision === profile.revision), 'inconsistent receipt type, date or revision');
    requireEvidence(sha256Hex(resultBytes) === receipt.result_sha256 && sha256Hex(bytes(files.html)) === receipt.html_sha256,
      'the archived result or HTML does not match its published receipt');
    const key = reportKey(receipt.result_sha256, receipt.html_sha256);
    const batchSha = sha256Hex(batchBytes);
    if (reports.has(key)) {
      requireEvidence(reports.get(key).batchSha === batchSha, 'ambiguous bound inputs for one published report');
      continue;
    }
    const inputById = new Map(batch.candidates.map(c => [c.id, c]));
    const scored = new Map();
    for (const [i, sc] of result.candidates.entries()) {
      const id = sc.candidate_id ?? sc.id;
      const correct = inputById.get(id);
      requireEvidence(correct && !scored.has(id) && (!correct.evidence_review?.candidate_id || correct.evidence_review.candidate_id === id),
        'archived candidate or review identity is ambiguous');
      const periods = sc.operating_periods?.length ? sc.operating_periods.map(p => p.id) : ['annual'];
      scored.set(id, { indexed: batch.candidates[i], correct, sc, periods });
    }
    requireEvidence(scored.size === batch.candidates.length && scored.size === inputById.size, 'bound and scored candidate sets differ');
    reports.set(key, { receipt, batchSha, scored, ordinal: reports.size, visible: new Set() });
  }
  return reports;
}

function resolveBinding(row, receipt, entry, report, profile, feeTable) {
  const evidence = report.scored.get(row.form_id);
  requireEvidence(evidence?.periods.includes(row.period_id) && receipt.form_spec_sha256 === evidence.correct.spec_sha256,
    `form, specification or period mismatch for ${row.evaluation_id}`);
  const { correct, indexed, sc } = evidence;
  const old = entry.previous_binding ?? {
    evaluation_id: row.evaluation_id, created_at: row.created_at, evidence_bundle_sha256: row.evidence_bundle_sha256,
    result_sha256: row.result_sha256, source_candidate_id: indexed.id,
  };
  const digest = (candidate, manifest) => computeEvidenceBundleHash({
    form_spec_sha256: receipt.form_spec_sha256, candidate_input: stripAdvisoryAttachmentsForBundleHash(candidate),
    discovery_manifest: manifest, profile_snapshot: profile, fee_table_snapshot: feeTable,
  });
  // The original undated protocol hashed the entire candidate result. Its successor added the date
  // to the input bundle and removed advisory attachments from the result hash.
  const protocols = [
    { manifest: null, result: sc },
    { manifest: { as_of_date: report.receipt.as_of_date }, result: stripAdvisoryAttachmentsForBundleHash(sc) },
  ];
  const matching = protocols.find(p => digest(indexed, p.manifest) === old.evidence_bundle_sha256 &&
    sha256Hex(canonicalJson(p.result)) === old.result_sha256);
  requireEvidence(matching && old.source_candidate_id === indexed.id, `original input/result hash mismatch for ${row.evaluation_id}`);
  const bundle = digest(correct, matching.manifest);
  const review = serializedReview(correct);
  if (entry.previous_binding) {
    requireEvidence(bundle === row.evidence_bundle_sha256 && review === (entry.evidence_review_json ?? null),
      `previously repaired evidence no longer matches ${row.evaluation_id}`);
  } else {
    requireEvidence(serializedReview(indexed) === (entry.evidence_review_json ?? null), `original review mismatch for ${row.evaluation_id}`);
  }
  report.visible.add(canonicalJson([row.form_id, row.period_id]));
  return { row, receipt, report, bundle, entry: { ...entry, evidence_review_json: review, previous_binding: old } };
}

function mergeBindings(group, id) {
  group.sort((a, b) => a.report.ordinal - b.report.ordinal || a.row.created_at.localeCompare(b.row.created_at));
  const latest = group.findLast(x => x.entry.evidence_review_json !== null) ?? group.at(-1);
  const { row, receipt, entry, report, bundle } = latest;
  const scores = ['qualification_json', 'sort_keys_json', 'queue_bucket', 'covered_weight', 'supported_range_json', 'total_range_json'];
  requireEvidence(group.every(x => scores.every(k => x.row[k] === row[k])), 'distinct scoring outcomes share a corrected bundle');
  const notes = new Map();
  const attempts = new Set();
  for (const x of group) {
    for (const n of JSON.parse(x.row.review_notes_json ?? '[]')) notes.set(canonicalJson(n), n);
    for (const a of JSON.parse(x.row.source_attempt_ids_json)) attempts.add(a);
  }
  const receipts = group.map(x => x.entry);
  return { ...row, evaluation_id: id, evidence_bundle_sha256: bundle,
    created_at: group.map(x => x.entry.previous_binding.created_at).sort()[0],
    result_sha256: entry.previous_binding.result_sha256, html_sha256: entry.batch_html_sha256,
    evidence_review_json: entry.evidence_review_json,
    source_attempt_ids_json: canonicalJson([...attempts].sort()),
    review_notes_json: notes.size ? canonicalJson([...notes.values()]) : null,
    receipt_json: canonicalJson({ ...receipt, batch_result_sha256: entry.batch_result_sha256,
      batch_html_sha256: entry.batch_html_sha256, summary: report.receipt.summary, batch_receipts: receipts }),
  };
}

/** Correct the original positional join only when the published bytes, input digest, result and
 * individual receipt agree. A physical evaluation can split or merge across multiple publications.
 * Source receipts retain each original ID, creation date and immutable hash through regrouping. */
export function repairEvaluationBindings(db, manifestPath, profile, { dryRun = false } = {}) {
  const reports = loadPublications(manifestPath, profile);
  const feeTable = getFba2027RateTableSnapshot({ profileRevision: profile.revision });
  db.exec(dryRun ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    const rows = db.prepare(`SELECT e.* FROM evaluations e WHERE EXISTS (
      SELECT 1 FROM json_each(e.receipt_json, '$.batch_receipts') b
      WHERE json_extract(b.value, '$.batch_html_sha256') IN (SELECT value FROM json_each(?))) ORDER BY created_at, evaluation_id`)
      .all(JSON.stringify([...reports.values()].map(r => r.receipt.html_sha256)));
    const groups = new Map();
    let count = 0;
    let allRepaired = true;
    let otherPublications = false;
    for (const row of rows) {
      const receipt = JSON.parse(row.receipt_json);
      const rowBundles = new Set();
      const activeReview = row.evidence_review_json && JSON.parse(row.evidence_review_json);
      const activeReceiptMatches = receipt.batch_receipts.some(b => b.batch_html_sha256 === row.html_sha256 &&
        (b.evidence_review_json ?? null) === (row.evidence_review_json ?? null));
      allRepaired &&= activeReceiptMatches && (!activeReview?.candidate_id || activeReview.candidate_id === row.form_id);
      for (const entry of receipt.batch_receipts) {
        const report = reports.get(reportKey(entry.batch_result_sha256, entry.batch_html_sha256));
        if (!report) { otherPublications = true; continue; }
        allRepaired &&= !!entry.previous_binding;
        const binding = resolveBinding(row, receipt, entry, report, profile, feeTable);
        const key = bundleKey(row, binding.bundle);
        rowBundles.add(key);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(binding);
        count++;
      }
      requireEvidence(rowBundles.size <= 1 || (!row.review_notes_json && !JSON.parse(row.source_attempt_ids_json).length),
        'unattributed review notes or source attempts cannot be assigned to a split evaluation');
    }
    for (const report of reports.values()) {
      requireEvidence([...report.scored.values()].every(x => x.periods.every(p => report.visible.has(canonicalJson([x.correct.id, p])))),
        'a published candidate or period has no matching evaluation');
    }
    // A later normal assembly may append its own valid review and HTML to an already repaired
    // bundle. Authenticate the archived subset without displacing the later active publication.
    if (allRepaired) {
      db.exec(dryRun ? 'ROLLBACK' : 'COMMIT');
      return { reports: reports.size, batch_receipts: count, previous_rows: rows.length, restored_rows: rows.length,
        changed: false, dry_run: dryRun };
    }
    requireEvidence(!otherPublications, 'an uncorrected evaluation also occurs in another publication; include all its reports');
    // Reserve unchanged primary keys before assigning old IDs to splits.
    const used = new Set();
    const ids = new Map();
    for (const [key, group] of groups) {
      const same = group.find(x => x.row.evidence_bundle_sha256 === x.bundle);
      if (same) { ids.set(key, same.row.evaluation_id); used.add(same.row.evaluation_id); }
    }
    const restored = [];
    for (const [key, group] of groups) {
      const id = ids.get(key) ?? group.find(x => !used.has(x.row.evaluation_id))?.row.evaluation_id ?? randomUUID();
      used.add(id);
      restored.push(mergeBindings(group, id));
    }
    const previous = new Map(rows.map(r => [r.evaluation_id, canonicalJson(r)]));
    const changed = rows.length !== restored.length || restored.some(r => previous.get(r.evaluation_id) !== canonicalJson(r));
    if (changed && !dryRun) {
      const columns = Object.keys(rows[0]);
      const remove = db.prepare('DELETE FROM evaluations WHERE evaluation_id = ?');
      const insert = db.prepare(`INSERT INTO evaluations (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
      for (const row of rows) remove.run(row.evaluation_id);
      for (const row of restored) insert.run(...columns.map(k => row[k]));
    }
    db.exec(dryRun ? 'ROLLBACK' : 'COMMIT');
    return { reports: reports.size, batch_receipts: count, previous_rows: rows.length, restored_rows: restored.length, changed, dry_run: dryRun };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
