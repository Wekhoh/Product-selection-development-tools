import { readOfferRankReceipt } from '../adapters/task-receipt.mjs';
import { BUSINESS_THRESHOLDS } from '../business-thresholds.mjs';
import { toUsSiteCalendarDate } from '../observations.mjs';
import { runGate1BForForm } from '../pipeline.mjs';

export function runGate1BInput(store, spec, { baseDir, asOfDate, profileRevision }) {
  const formId = spec.form_id;
  if (typeof formId !== 'string' || !formId.trim()) {
    throw new TypeError('gate1b 输入 JSON 必须包含非空 form_id。');
  }
  const g1bProfileRev = profileRevision !== undefined
    ? Number(profileRevision)
    : (spec.profile_revision ?? 59);
  if (!Number.isInteger(g1bProfileRev) || g1bProfileRev < 59) {
    throw new TypeError('--profile-revision 必须为 >= 59 的整数（r50–r58 已冻结归档至 Git 标签 archive/r50-r58-frozen-replay-20261125）。');
  }
  if (g1bProfileRev >= 59 && spec.require_ui_readback === false) {
    throw new TypeError('Revision 59 严禁关闭 1688 ui_readback 核验门禁。');
  }
  const rankReceipt = readOfferRankReceipt(spec, baseDir);
  const form = store.getCandidateForm(formId);
  if (!form) throw new TypeError(`未找到候选形态：${formId}`);
  if (Array.isArray(spec.quotes) && spec.quotes.length > 0) {
    store.recordSourcingQuotesBatch1688(spec.quotes.map(qObj => {
      if (g1bProfileRev >= 59 && qObj?.require_ui_readback === false) {
        throw new TypeError('Revision 59 严禁关闭 1688 ui_readback 核验门禁。');
      }
      return {
        ...qObj,
        ...(spec.manual_owner_entry === true && qObj?.manual_owner_entry !== false ? { manual_owner_entry: true } : {}),
        ...(g1bProfileRev >= 59 ? { require_ui_readback: true } : {}),
        form_id: formId,
        spec_version: form.spec_version,
      };
    }));
  } else if (spec.quote && typeof spec.quote === 'object') {
    if (g1bProfileRev >= 59 && spec.quote.require_ui_readback === false) {
      throw new TypeError('Revision 59 严禁关闭 1688 ui_readback 核验门禁。');
    }
    store.recordSourcingQuote1688({
      ...spec.quote,
      ...(spec.manual_owner_entry === true && spec.quote.manual_owner_entry !== false ? { manual_owner_entry: true } : {}),
      ...(g1bProfileRev >= 59 ? { require_ui_readback: true } : {}),
      form_id: formId,
      spec_version: form.spec_version,
    });
  }
  const existingQuotes = store.getQuotesForForm(formId).filter(
    q => q.quote_status === 'verified' && q.spec_version === form.spec_version,
  );
  const scenarios = Array.isArray(spec.early_screen_scenarios)
    ? spec.early_screen_scenarios
    : (spec.early_screen_scenario ? [spec.early_screen_scenario] : null);
  const manualEntryFlag =
    spec.manual_owner_entry === true ||
    spec.quote?.manual_owner_entry === true ||
    (Array.isArray(spec.quotes) && spec.quotes.some(q => q?.manual_owner_entry === true));
  return runGate1BForForm(store, {
    form_id: formId,
    existing_quote: existingQuotes[0] ?? null,
    existing_quotes: existingQuotes,
    profile_revision: g1bProfileRev,
    early_screen_builder: scenarios ? () => scenarios : undefined,
    as_of_date: asOfDate ? asOfDate.trim() : (spec.as_of_date ?? toUsSiteCalendarDate(store._now()) ?? store._now().slice(0, 10)),
    offer_rank_receipt: rankReceipt,
    allow_crossing_to_gate2_3: spec.allow_crossing_to_gate2_3 ?? BUSINESS_THRESHOLDS.allow_crossing_auto_paid_step5,
    manual_owner_entry: manualEntryFlag,
  });
}
