import { readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { sanitizeWorkflowEvidence } from '../src/contracts.mjs';
import { sha256Hex } from '../src/utils/objects.mjs';

// A presentation is an immutable historical reference. Never pass it through
// current scoring, discovery, signing or registration.
export function presentations(db, id) {
  const fields = 'rowid id,form_id,spec_version,spec_sha256,delivery_kind,presented_at';
  if (id == null) return db.prepare('SELECT ' + fields + ' FROM candidate_presentations ORDER BY rowid').all();
  if (!Number.isSafeInteger(id) || id < 1) throw Error('历史登记编号无效');
  const stored = db
    .prepare(
      'SELECT ' +
        fields +
        ',report_html_path,report_html_sha256,result_json_sha256,receipt_json_sha256,astra_review_id FROM candidate_presentations WHERE rowid=?'
    )
    .get(id);
  if (!stored) throw Error('没有该历史登记');
  const { report_html_path, report_html_sha256, result_json_sha256, receipt_json_sha256, astra_review_id, ...entry } =
    stored;
  if (entry.delivery_kind === 'legacy') return { ...entry, status: 'metadata_only' };
  if (entry.delivery_kind !== 'report_verified' || !astra_review_id || !report_html_path)
    throw Error('历史签审或报告索引不完整');
  const root = resolve(dirname(db.location()), '..', 'trials');
  const path = resolve(report_html_path);
  const underRoot = relative(root, path);
  const parts = underRoot.split(sep);
  if (isAbsolute(underRoot) || parts[0] === '..' || parts.at(-1) !== 'index.html') throw Error('历史报告路径不符');
  const read = (file, expected) => {
    const name = resolve(dirname(path), file);
    if (realpathSync(name) !== name) throw Error('历史报告路径已变化');
    const bytes = readFileSync(name);
    if (sha256Hex(bytes) !== expected) throw Error(file + ' 历史文件摘要不符');
    return bytes;
  };
  const receipt = JSON.parse(read('receipt.json', receipt_json_sha256));
  if (receipt.status !== 'complete') throw Error('历史回执不完整');
  const output = (name, expected, declared) => {
    const binding = receipt.outputs?.[name];
    const bytes = read(name, expected);
    if (
      binding?.sha256 !== expected ||
      (declared != null && declared !== expected) ||
      (binding.bytes != null && binding.bytes !== bytes.length)
    )
      throw Error('历史回执未绑定该文件');
    return bytes;
  };
  output('index.html', report_html_sha256, receipt.html_sha256);
  const result = JSON.parse(output('result.json', result_json_sha256, receipt.result_sha256));
  const spec = receipt.presentation_specs?.find(
    (s) => s.form_id === entry.form_id && s.spec_version === entry.spec_version && s.spec_sha256 === entry.spec_sha256
  );
  const ordered = result.qualifying_order;
  const cards = result.candidates.filter((card) => card.candidate_id === spec?.candidate_id);
  if (
    !spec ||
    !Array.isArray(ordered) ||
    !ordered.includes(spec.candidate_id) ||
    cards.length !== 1 ||
    result.profile_revision !== receipt.profile_revision
  )
    throw Error('历史套装、名次或版本不符');
  return sanitizeWorkflowEvidence(
    {
      ...entry,
      status: 'original_verified',
      artifact: receipt_json_sha256,
      review: astra_review_id,
      profile: receipt.profile_revision,
      position: ordered.indexOf(spec.candidate_id) + 1,
      card: cards[0],
    },
    'historical card'
  );
}
