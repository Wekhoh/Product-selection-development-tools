import { resolve } from 'node:path';
import { readOfferRankReceipt } from './adapters/task-receipt.mjs';
import { invalid1688ReadbackField } from './contracts.mjs';
import { validateImageAttachments } from './openai/codex-runner.mjs';
import { verifiedSelectionQuote } from './selection-evidence.mjs';
import { factorySearchState } from './sourcing-factories.mjs';

const mime = { '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

// Legacy screenshot paths are repo-relative, while a capture supplied with a spec
// can be relative to that spec's directory. Read the same bytes we authenticate.
export function readSelectionImage(file, baseDir = process.cwd(), ...expectedHashes) {
  if (typeof file !== 'string' || !file.trim()) return null;
  const name = file.trim();
  const path = resolve(/^[.]local[/\\]/.test(name) ? process.cwd() : baseDir, name);
  try {
    const [image] = validateImageAttachments([path]);
    if (!mime[image.ext] || expectedHashes.some(hash => hash != null && image.sha256 !== hash)) return null;
    return image;
  } catch {
    // A missing or unreadable exhibit must still leave the card and its other evidence visible.
    return null;
  }
}

function verifiedPicture(file, baseDir, ...expectedHashes) {
  const image = readSelectionImage(file, baseDir, ...expectedHashes);
  return image ? 'data:' + mime[image.ext] + ';base64,' + image.bytesBuffer.toString('base64') : null;
}

function quotationExhibit(entry, candidate, quotes, baseDir) {
  const scenarios = [
    ...(entry.evergreen_2027?.off_peak_scenarios ?? []),
    ...(entry.paired_seasonal?.off_peak_scenarios ?? []),
    ...(candidate.economics?.scenarios ?? []),
    ...(candidate.economics?.operating_periods ?? []).flatMap(period => period.scenarios ?? []),
  ];
  const ids = new Set(scenarios.map(s => s.quote_id ?? s.cost_ledger?.source_inputs?.quote_id ?? s.cost_ledger?.quote_id).filter(Boolean));
  const relevant = quotes.filter(q => (!ids.size || ids.has(q.quote_id)) &&
    (!entry.selected_quote_id || q.quote_id === entry.selected_quote_id));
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
    const inspection = quote.vision_inspection ?? (uri && raw?.vision_receipt == null ? raw?.vision_inspection : null);
    const exhibit = { quote, uri, inspection };
    first ??= exhibit;
    if (uri) return exhibit;
  }
  return first ?? {};
}

function visionStatus(inspection) {
  if (!inspection?.spec_match_verdict) return 'missing';
  if (inspection.spec_match_verdict === 'mismatch') return 'mismatch';
  if (['match', 'exact_match', 'comparable'].includes(inspection.spec_match_verdict) &&
      Array.isArray(inspection.component_gaps) && inspection.component_gaps.length === 0) return 'passed';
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
  const target = candidate.screening?.reference_price_usd?.target_variant_asin ?? form.target_child_asin;
  const photo = entry.target_variant_main_image;
  if (typeof target === 'string' && target.trim() && typeof photo?.asin === 'string' &&
      photo.asin.trim().toUpperCase() === target.trim().toUpperCase() && photo.sha256) {
    const uri = verifiedPicture(photo.file, baseDir, photo.sha256);
    if (uri) presentation.target_variant_image_data_uri = uri;
  }
  const reference = entry.reference_main_image;
  if (reference?.file && reference.sha256) {
    const uri = verifiedPicture(reference.file, baseDir, reference.sha256);
    if (uri) presentation.hero_image_data_uri = uri;
  }

  const current = quotes.filter(q => q.form_id === form.form_id && q.spec_version === form.spec_version);
  const { quote: selected, uri, inspection } = quotationExhibit(entry, candidate, current, baseDir);
  const vision = visionStatus(inspection);
  const checkedUi = Boolean(selected?.ui_readback_verified &&
    !invalid1688ReadbackField(selected.ui_readback, { allowQuantityAlias: true }));
  if (selected) {
    const verified = checkedUi && verifiedSelectionQuote({ ...selected, vision_inspection: inspection });
    presentation.selected_sku_screenshot_status = selected.quote_status === 'rejected_spec' || vision === 'mismatch'
      ? 'mismatch' : verified ? 'verified' : 'pending';
    if (uri) presentation.selected_sku_screenshot_data_uri = uri;
  }
  const search = factorySearchState(current, form, readOfferRankReceipt(entry, baseDir));
  const gate = form.gate1b_result_json ? JSON.parse(form.gate1b_result_json) : null;
  const firstFactoryPassed = gate?.spec_sha256 === form.spec_sha256 && gate?.spec_version === form.spec_version &&
    gate.margin_interval_verdict === 'all_ge_30pct' && gate.second_factory_quote_needed === false &&
    search.checked_factory_quotes_count === 1;
  candidate.selection_checks = {
    ...candidate.selection_checks, vision_status: vision, vision: vision === 'passed', readback: checkedUi,
    checked_factories: search.checked_factory_quotes_count,
    needs_another_before_cost_kill: search.needs_another_before_cost_kill,
    first_factory_passed: firstFactoryPassed,
  };
  candidate.presentation = presentation;
  return candidate;
}
