import { dirname, relative, resolve } from 'node:path';
import { validateImageAttachments } from './openai/codex-runner.mjs';

export function readAssemblyReviewImages(files, baseDir) {
  if (!Array.isArray(files) || !files.every(path => typeof path === 'string' && path.trim())) {
    throw new TypeError('evidence_review_attachment_files must be an array of image paths.');
  }
  try {
    const images = validateImageAttachments(files.map(path => resolve(baseDir, path)));
    return images.map(image => ({ path: image.originalPath, sha256: image.sha256 }));
  } catch (error) {
    if (['CODEX_IMAGE_NOT_FOUND', 'CODEX_IMAGE_INVALID'].includes(error.code)) return null;
    throw error;
  }
}

/** Only the local batch snapshot carries the original paths. Seller artifacts are rendered without them. */
export function privateBatchWithReviewFiles(batch, filesByCandidateId, batchPath) {
  const bindings = [];
  for (const candidate of batch.candidates) {
    const files = filesByCandidateId?.get(candidate.id);
    const review = candidate.evidence_review;
    if (!files?.length || review?.status !== 'ready' || !review.receipt_sha256) continue;
    bindings.push({
      candidate_id: candidate.id,
      form_spec_sha256: candidate.spec_sha256,
      receipt_sha256: review.receipt_sha256,
      files: files.map(file => ({ path: relative(dirname(resolve(batchPath)), file.path), sha256: file.sha256 })),
    });
  }
  return bindings.length ? { ...batch, evidence_review_attachments: bindings } : batch;
}

/** Explicit images override that candidate's snapshot. A stored digest alone cannot validate the current image. */
export function readExportReviewImages(batch, batchPath, imageArgs) {
  const candidates = new Map(batch.candidates.map(candidate => [candidate.id, candidate]));
  const explicit = new Map();
  const attachmentShasByCandidateId = new Map();
  const exportImagePaths = [];
  for (const arg of imageArgs) {
    const pair = /^([A-Za-z0-9._-]+)=(.+)$/.exec(arg);
    if (!pair && candidates.size > 1) {
      throw new TypeError('多候选批次导出时，--image 必须采用 <candidate_id>=<文件路径> 逐卡绑定附件。');
    }
    const id = pair ? pair[1] : batch.candidates[0]?.id;
    const paths = explicit.get(id) ?? [];
    paths.push(resolve(pair ? pair[2] : arg));
    explicit.set(id, paths);
  }
  for (const [id, paths] of explicit) {
    attachmentShasByCandidateId.set(id, validateImageAttachments(paths).map(image => image.sha256));
    exportImagePaths.push(...paths);
  }
  for (const row of batch.evidence_review_attachments ?? []) {
    const candidate = candidates.get(row?.candidate_id);
    if (!candidate || explicit.has(candidate.id) || candidate.evidence_review?.status !== 'ready') continue;
    if (row.form_spec_sha256 !== candidate.spec_sha256 || row.receipt_sha256 !== candidate.evidence_review.receipt_sha256) continue;
    if (!Array.isArray(row.files) || !row.files.length) continue;
    try {
      const paths = row.files.map(file => resolve(dirname(batchPath), file.path));
      const hashes = validateImageAttachments(paths).map(image => image.sha256);
      attachmentShasByCandidateId.set(candidate.id, hashes.every((hash, i) => hash === row.files[i].sha256) ? hashes : []);
      exportImagePaths.push(...paths);
    } catch {
      attachmentShasByCandidateId.set(candidate.id, []);
    }
  }
  return { attachmentShasByCandidateId, exportImagePaths };
}
