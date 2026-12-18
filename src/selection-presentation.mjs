import { resolve } from 'node:path';
import { targetListing } from './candidate-specification.mjs';
import { invalid1688ReadbackField } from './contracts.mjs';
import { validateImageAttachments } from './openai/codex-runner.mjs';
import { verifiedSelectionQuote } from './selection-evidence.mjs';
import { acceptedKitVision, kitVisionConflict } from './sourcing-factories.mjs';

const mime = { '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

// Legacy screenshot paths are repo-relative, while a capture supplied with a spec
// can be relative to that spec's directory. Read the same bytes we authenticate.
export function readSelectionImage(file, baseDir = process.cwd(), ...expectedHashes) {
  if (typeof file !== 'string' || !file.trim()) return null;
  const name = file.trim();
  const paths = new Set([resolve(/^[.]local[/\\]/.test(name) ? process.cwd() : baseDir, name)]);
  if (expectedHashes.some(Boolean)) paths.add(resolve(name));
  for (const path of paths) {
    try {
      const [image] = validateImageAttachments([path]);
      if (mime[image.ext] && expectedHashes.every(hash => hash == null || image.sha256 === hash)) return image;
    } catch {
      // A stored quote's original image can live outside the current handoff directory.
    }
  }
  return null;
}

function verifiedPicture(file, baseDir, ...expectedHashes) {
  const image = readSelectionImage(file, baseDir, ...expectedHashes);
  return image ? 'data:' + mime[image.ext] + ';base64,' + image.bytesBuffer.toString('base64') : null;
}

export function targetListingPhoto(entry, asin, baseDir) {
  const photo = entry.target_variant_main_image;
  if (!asin || typeof photo?.asin !== 'string' || photo.asin.trim().toUpperCase() !== asin || !photo.sha256) return null;
  return verifiedPicture(photo.file, baseDir, photo.sha256);
}

function quotationExhibit(entry, candidate, quotes, baseDir) {
  const bound = [
    ...(candidate.economics?.scenarios ?? []),
    ...(candidate.economics?.operating_periods ?? []).flatMap(period => period.scenarios ?? []),
  ];
  const scenarios = bound.length ? bound : entry.evergreen_2027?.off_peak_scenarios ?? entry.paired_seasonal?.off_peak_scenarios ?? [];
  const ids = new Set(scenarios.map(s => s.quote_id ?? s.cost_ledger?.source_inputs?.quote_id ?? s.cost_ledger?.quote_id).filter(Boolean));
  const selected = candidate.selected_quote_id ?? entry.selected_quote_id;
  const relevant = quotes.filter(q => (!ids.size || ids.has(q.quote_id)) && (!selected || selected === q.quote_id));
  const supplied = entry.quotes_1688 ?? entry.quotes ?? [];
  const order = new Map(supplied.map((row, index) => [row.quote_id, index]));
  const priority = q => q.quote_status === 'verified' ? 0 : q.quote_status === 'pending' ? 1 : 2;
  relevant.sort((a, b) => priority(a) - priority(b) ||
    (order.get(a.quote_id) ?? supplied.length) - (order.get(b.quote_id) ?? supplied.length) ||
    a.quote_id.localeCompare(b.quote_id, 'en'));
  let first;
  for (const quote of relevant) {
    const raw = supplied.find(q => q.quote_id === quote.quote_id &&
      (q.form_id == null || q.form_id === quote.form_id) && (q.spec_version == null || q.spec_version === quote.spec_version));
    const uri = verifiedPicture(quote.redacted_screenshot_path ?? raw?.redacted_screenshot_path, baseDir,
      quote.redacted_webp_sha256, raw?.redacted_webp_sha256);
    const inspection = quote.vision_inspection;
    const exhibit = { quote, uri, inspection };
    first ??= exhibit;
    if (uri) return exhibit;
  }
  return first ?? {};
}

function visionStatus(quote) {
  const inspection = quote?.vision_inspection;
  if (!inspection?.spec_match_verdict) return 'missing';
  if (kitVisionConflict(inspection) || quote.quote_status === 'rejected_spec') return 'mismatch';
  if (acceptedKitVision(quote)) return 'passed';
  return 'gaps_found';
}

/** Bind pictured exhibits to the admitted form/version. A readable quotation
 * screenshot documents the factory visit even when its price cannot be used.
 */
export function attachSelectionPresentation(candidate, { entry, form, quotes, baseDir }) {
  const presentation = { ...candidate.presentation };
  delete presentation.target_variant_image_data_uri;
  delete presentation.selected_sku_screenshot_data_uri;
  delete presentation.selected_sku_screenshot_status;
  delete presentation.selected_sku_sets;
  delete presentation.selected_sku_base_only;
  const photo = targetListingPhoto(entry, targetListing(candidate, form).asin, baseDir);
  if (photo) presentation.target_variant_image_data_uri = photo;
  const reference = entry.reference_main_image;
  if (reference?.file && reference.sha256) {
    const uri = verifiedPicture(reference.file, baseDir, reference.sha256);
    if (uri) presentation.hero_image_data_uri = uri;
  }

  const current = quotes.filter(q => q.form_id === form.form_id && q.spec_version === form.spec_version);
  const { quote: selected, uri, inspection } = quotationExhibit(entry, candidate, current, baseDir);
  const vision = visionStatus(selected);
  const checkedUi = Boolean(selected?.ui_readback_verified &&
    !invalid1688ReadbackField(selected.ui_readback, { allowQuantityAlias: true }));
  if (selected) {
    const verified = checkedUi && verifiedSelectionQuote({ ...selected, vision_inspection: inspection });
    presentation.selected_sku_screenshot_status = selected.quote_status === 'rejected_spec' || vision === 'mismatch'
      ? 'mismatch' : verified && uri ? 'verified' : 'pending';
    if (presentation.selected_sku_screenshot_status === 'verified') presentation.selected_sku_sets = selected.actual_complete_sets;
    if (verified && selected.accessory_completion) presentation.selected_sku_base_only = true;
    if (uri) presentation.selected_sku_screenshot_data_uri = uri;
  }
  candidate.presentation = presentation;
  return candidate;
}
