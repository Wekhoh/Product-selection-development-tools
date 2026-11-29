import { resolve } from 'node:path';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { invalid1688ReadbackField } from './contracts.mjs';
import { validateImageAttachments } from './openai/codex-runner.mjs';
import { factorySearchState } from './sourcing-factories.mjs';

const mime = { '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

// Legacy screenshot paths are repo-relative, while a capture supplied with a spec
// can be relative to that spec's directory. Read the same bytes we authenticate.
function verifiedPicture(file, expectedHash, baseDir) {
  if (typeof file !== 'string' || !file.trim()) return null;
  const path = resolve(/^[.]local[/\\]/.test(file) ? process.cwd() : baseDir, file);
  try {
    const [image] = validateImageAttachments([path]);
    if (!mime[image.ext] || (expectedHash != null && image.sha256 !== expectedHash)) return null;
    return 'data:' + mime[image.ext] + ';base64,' + image.bytesBuffer.toString('base64');
  } catch {
    // A missing or unreadable exhibit must still leave the card and its other evidence visible.
    return null;
  }
}

function quotationForCard(entry, candidate, quotes) {
  const scenarios = [
    ...(entry.evergreen_2027?.off_peak_scenarios ?? []),
    ...(entry.paired_seasonal?.off_peak_scenarios ?? []),
    ...(candidate.economics?.scenarios ?? []),
    ...(candidate.economics?.operating_periods ?? []).flatMap(period => period.scenarios ?? []),
  ];
  const ids = new Set(scenarios.map(s => s.quote_id ?? s.cost_ledger?.source_inputs?.quote_id).filter(Boolean));
  const relevant = ids.size ? quotes.filter(q => ids.has(q.quote_id)) : quotes;
  if (entry.selected_quote_id) return relevant.find(q => q.quote_id === entry.selected_quote_id);
  const verified = relevant.filter(q => q.quote_status === 'verified');
  if (verified.length === 1) return verified[0];
  if (verified.length === 0 && relevant.length === 1) return relevant[0];
  return null;
}

/** Assemble the report exhibits from the admitted form/version and its quotations.
 * A gallery hero, a sheet of peers, or a previous version's screenshot has no
 * authority to stand in for the selected target or the 100-set settlement.
 */
export function attachSelectionPresentation(candidate, { entry, form, quotes, baseDir }) {
  const presentation = { ...candidate.presentation };
  delete presentation.target_variant_image_data_uri;
  delete presentation.selected_sku_screenshot_data_uri;
  const target = candidate.screening?.reference_price_usd?.target_variant_asin ?? form.target_child_asin;
  const photo = entry.target_variant_main_image;
  if (target && photo?.asin?.toUpperCase() === target.toUpperCase() && photo.sha256) {
    const uri = verifiedPicture(photo.file, photo.sha256, baseDir);
    if (uri) presentation.target_variant_image_data_uri = uri;
  }

  const current = quotes.filter(q => q.form_id === form.form_id && q.spec_version === form.spec_version);
  const selected = quotationForCard(entry, candidate, current);
  const raw = (entry.quotes_1688 ?? entry.quotes ?? []).find(q => q.quote_id === selected?.quote_id);
  const inspection = raw?.vision_inspection ?? selected?.vision_inspection;
  const vision = ['match', 'exact_match', 'comparable'].includes(inspection?.spec_match_verdict) &&
    Array.isArray(inspection.component_gaps) && inspection.component_gaps.length === 0;
  const checkedUi = Boolean(selected?.ui_readback_verified &&
    !invalid1688ReadbackField(selected.ui_readback, { allowQuantityAlias: true }));
  const screenshot = checkedUi && verifiedPicture(selected.redacted_screenshot_path, selected.redacted_webp_sha256, baseDir);
  if (screenshot && selected.quote_status === 'verified' && selected.actual_complete_sets >= BUSINESS_THRESHOLDS.min_order_units) {
    presentation.selected_sku_screenshot_data_uri = screenshot;
  }
  const search = factorySearchState(current, form, entry.offer_rank_receipt ?? entry.search_offer_rank_receipt);
  const gate = form.gate1b_result_json ? JSON.parse(form.gate1b_result_json) : null;
  const firstFactoryPassed = gate?.spec_sha256 === form.spec_sha256 && gate?.spec_version === form.spec_version &&
    gate.margin_interval_verdict === 'all_ge_30pct' && gate.second_factory_quote_needed === false &&
    search.checked_factory_quotes_count === 1;
  candidate.selection_checks = {
    ...candidate.selection_checks, vision, readback: checkedUi,
    checked_factories: search.checked_factory_quotes_count,
    needs_another_before_cost_kill: search.needs_another_before_cost_kill,
    first_factory_passed: firstFactoryPassed,
  };
  candidate.presentation = presentation;
  return candidate;
}
