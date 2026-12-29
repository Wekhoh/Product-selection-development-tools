import { optionalReceipt, readStatus } from './receipts.mjs';
import { BUSINESS_THRESHOLDS as limits } from '../src/business-thresholds.mjs';
import { calendarDaysBetweenIso, evidenceDay, sellerSnapshotAge } from '../src/utils/dates.mjs';
import { coverageIssue } from '../src/adapters/mcp-envelope.mjs';
import { nonemptyStr } from '../src/utils/objects.mjs';

export const wordKey = (word) => nonemptyStr(word) ? word.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ') : '';
export const providerFor = (tool) => /^(market|ops)_/.test(tool) ? 'sif' : 'sellersprite';
const bids = ['keyword_batch_info', 'market_assess_keyword_promotion'];
const trends = ['keyword_trend', 'keyword_google_trend'];
export const bindsSelection = (tool) => bids.includes(tool) || trends.includes(tool) || tool === 'ops_get_listing_traffic_overview';

// The host supplies the batch membership. Match the request before opening
// the payload, so other cases' originals never enter this case by proximity.
export function researchSources(ledger, state, reuseId) {
  const history = (state.reads ?? []).filter((e) => (!e.batch || e.batch === state.batch) && (!e.step || e.step === 'research'));
  const own = history.filter((e) => e.version == null || e.version === state.version);
  const rows = [...history, ...(state.batchReads ?? [])].filter((e) =>
    (!e.batch || e.batch === state.batch) && (!e.step || e.step === 'research' ||
      (e.step === 'discovery' && e.tool === 'keyword_batch_info')));
  const query = ledger.prepare(`SELECT provider, tool_name tool, marketplace, account_scope account, mode,
    observation_cutoff_date day, normalized_params_json params FROM api_request_ledger WHERE rowid=?`);
  const requests = new Map(), originals = new Map(), refs = [], researchGaps = [], pending = new Set();
  const gap = (items, status, reason, extra) => researchGaps.push({ items, status, reason, ...extra });
  function request(id, tool) {
    const provider = providerFor(tool);
    if (!Number.isSafeInteger(id) || id < 1 || (state.batch && id !== reuseId && !rows.some((r) =>
      r.id === id && r.tool === tool && (!r.provider || r.provider === provider)))) throw Error('评分原件不属于本批次');
    if (!requests.has(id)) {
      const row = query.get(id);
      if (!row || row.marketplace !== 'US' || row.account !== 'selection' || row.mode !== 'fresh_observation' ||
        row.day !== state.asOf) throw Error('评分原件日期或站点不符 ' + id);
      requests.set(id, { ...row, params: JSON.parse(row.params) });
    }
    const row = requests.get(id);
    if (row.tool !== tool || row.provider !== provider || row.params.marketplace !== 'US') throw Error('评分原件来源不符 ' + id);
    return row.params;
  }
  function find(tool, match, pool = rows) {
    return [...new Set(pool.filter((r) => r.tool === tool && r.id !== reuseId && match(request(r.id, tool))).map((r) => r.id))];
  }
  function original(id, tool) {
    const params = request(id, tool);
    if (originals.has(id)) return originals.get(id);
    const provider = providerFor(tool);
    const status = readStatus(ledger, id, provider);
    // Only a request matched to this case can defer its evidence handoff.
    // A provisional status has no receipt digest and cannot be signed.
    if (status === 'requested' || status === 'held') pending.add(id);
    if (!['completed', 'failed'].includes(status))
      return { ref: { id, tool, provider, status }, params, body: {}, failed: true, issue: status };
    const raw = optionalReceipt(ledger, id, tool, provider);
    const { body } = raw;
    if ((body.marketplace && body.marketplace !== 'US') || (body.country && body.country !== 'US'))
      throw Error('评分原件站点不符 ' + id);
    const end = evidenceDay(body.periodEnd);
    const category = tool === 'category_report_detail';
    if (raw.failed) raw.issue = 'failed';
    else if (body.dataStatus === 'NO_DATA') raw.issue = coverageIssue(body) ?? 'NO_DATA';
    else if (category ? !raw.observedAt ||
        sellerSnapshotAge(body.periodEnd, raw.observedAt, state.asOf) !== 0 ||
        calendarDaysBetweenIso(evidenceDay(body.periodStart), end) !== limits.monthly_sales_days_basis - 1
      : body.periodEnd != null && (!end || end > state.asOf || (tool === 'keyword_asin_list' && end !== state.asOf) ||
        (raw.observedAt && body.periodEnd.includes('T') && Date.parse(body.periodEnd) > Date.parse(raw.observedAt)))) {
      raw.issue = 'period';
      raw.period = { periodStart: body.periodStart, periodEnd: body.periodEnd, observedAt: raw.observedAt };
      raw.body = {};
    }
    originals.set(id, raw);
    return raw;
  }
  function read(id, tool) {
    const raw = original(id, tool);
    if (raw.ref.request && !refs.some((ref) => ref.id === id)) refs.push(raw.ref);
    return raw;
  }
  function pick(items, tool, match, explicit, label, usable = () => true) {
    const ids = find(tool, match);
    if (explicit != null && !match(request(explicit, tool))) throw Error(label + '不符');
    if (explicit != null && !ids.includes(explicit)) ids.push(explicit);
    if (!ids.length) return;
    const valid = ids.filter((id) => {
      const raw = original(id, tool);
      return !raw.issue && usable(raw);
    });
    if (explicit != null && valid.length && !valid.includes(explicit))
      throw Error(label + '已有可用原件，不能改用不适用结果');
    if (explicit != null) return read(explicit, tool);
    if (valid.length > 1) {
      gap(items, 'ambiguous', label + '有多份适用原件，须指定依据', { ids: valid });
      return { issue: 'ambiguous', body: {}, params: {} };
    }
    return read(valid[0] ?? ids[0], tool);
  }
  return { own, history, refs, researchGaps, pending, gap, request, find, read, pick };
}

// Use the choices made at dispatch, never another case's choices. The
// original request is also the evidence for older reads without annotations.
export function selectedWords(sources, input, terms) {
  const { own, request } = sources;
  const choices = own.filter((r) => bids.includes(r.tool) || trends.includes(r.tool));
  const locked = own.find((r) => r.evidence?.keywords?.length)?.evidence.keywords;
  const prior = choices.find((r) => trends.includes(r.tool));
  const mainKeyword = own.find((r) => r.evidence?.mainKeyword)?.evidence.mainKeyword ??
    (prior && request(prior.id, prior.tool).keyword);
  const known = new Set([...terms].map(wordKey));
  const brandKeywords = [...new Set([...own.flatMap((r) => r.evidence?.brandKeywords ?? []),
    ...(input.brandKeywords ?? [])].map(wordKey))];
  const generic = (word) => known.has(wordKey(word)) && !brandKeywords.includes(wordKey(word));
  const inferred = choices.filter((r) => bids.includes(r.tool))
    .flatMap((r) => request(r.id, r.tool).keywords ?? []).filter(generic);
  const keywords = input.keywords ?? locked ?? [...new Set(inferred)];
  const primary = input.mainKeyword ?? mainKeyword;
  if (!Array.isArray(keywords) || !keywords.every(generic) || new Set(keywords.map(wordKey)).size !== keywords.length)
    throw Error('购买词缺少出处、重复或属于竞品品牌词');
  if (locked && (keywords.length !== locked.length ||
      !keywords.every((k) => locked.some((v) => wordKey(v) === wordKey(k))))) throw Error('不得在取价后改变已选购买词');
  if ((primary != null && !generic(primary)) || (mainKeyword && wordKey(primary) !== wordKey(mainKeyword)))
    throw Error('需求趋势主词缺少出处、属于品牌词或与原选择不符');
  return { keywords, mainKeyword: primary, brandKeywords };
}
