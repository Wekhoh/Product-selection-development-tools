import { canonicalizeConnectorToolName } from '../src/provider-guards.mjs';
import { isPlainObject } from '../src/utils/objects.mjs';
import { observation } from '../src/provider-lookups.mjs';
import { diagnosticPrefix, ordinaryQuery, receipt, spReadStatus } from './receipts.mjs';
import { refreshIds } from './domestic-us.mjs';

// Only the shared US connector ledger. Never write a lock, settle a charge or
// authorize a send here. A dispatcher must recheck inside its reservation.
const unsettled = "('reserved','in_flight','unknown_needs_reconciliation','permanently_locked')";
const meters = {
  sellersprite: ['quota_remaining', 'ss_mcp_units', 'remainingUnits'],
  sif: ['query_quota', 'sif_units', 'remainingTotal'],
};

function quota(db, provider) {
  const [tool, units, field] = meters[provider];
  const anchor = db
    .prepare(`SELECT rowid id, observation_cutoff_date day, created_at, status,
    billing_status, ${units} cost FROM api_request_ledger
    WHERE provider=? AND tool_name=? AND mode='fresh_observation' AND marketplace='US' AND account_scope='selection'
    ORDER BY rowid DESC LIMIT 1`)
    .get(provider, tool);
  // The remote balance may have been observed at any point after the
  // reservation. Only exclude a deduction already settled before it started.
  // Reconciliation changes updated_at without rewriting finished_at. Equal or
  // missing timestamps cannot prove that the balance included the charge.
  const { held, spent } = db
    .prepare(`SELECT
    coalesce(sum(unknown_reserved_${units} + CASE WHEN status IN ('reserved','in_flight')
      THEN estimated_${units} ELSE 0 END),0) held,
    coalesce(sum(CASE
      WHEN mode!='fresh_observation' THEN 0
      WHEN rowid<:anchor AND julianday(finished_at)<julianday(:start) AND julianday(updated_at)<julianday(:start) THEN 0
      ELSE ${units} END),0) spent
    FROM api_request_ledger WHERE provider=:provider`)
    .get({ anchor: anchor?.id ?? 0, start: anchor?.created_at ?? null, provider });
  const result = { day: anchor?.day ?? null, id: anchor?.id ?? null, remaining: null, held, spent, net: null };
  if (anchor?.status !== 'completed' || anchor.billing_status !== 'known' || anchor.cost !== 0) return result;
  const remaining = receipt(db, anchor.id, tool, provider).body[field];
  if (![remaining, held, spent].every((n) => Number.isSafeInteger(n) && n >= 0)) return result;
  return { ...result, remaining, net: remaining - held - spent };
}

export function pauses(db) {
  return db
    .prepare(`SELECT status FROM surface_pause_state WHERE status!='active'
    UNION ALL SELECT status FROM queue_state WHERE status!='active'`)
    .all()
    .map((r) => r.status);
}

export function pending(db) {
  const held = db.prepare(`SELECT count(*) n FROM api_request_ledger WHERE status IN ${unsettled}`).get().n;
  const modelHolds = db
    .prepare("SELECT count(*) n FROM openai_request_ledger WHERE status IN ('in_progress','pending_recovery')")
    .get().n;
  return { held, modelHolds, pauses: pauses(db), sellersprite: quota(db, 'sellersprite'), sif: quota(db, 'sif') };
}

// Without transport context this answers only whether an observation exists.
// A supplied authorization must cover this request and its estimated units.
// No OpenAI budget decisions, browser actions or paid retries are performed.
export function lookup(db, { provider, tool, params, day, authorized, units }) {
  if (
    !isPlainObject(params) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    !Number.isFinite(Date.parse(day)) ||
    new Date(day).toISOString().slice(0, 10) !== day
  )
    throw Error('请求参数或观察日无效');
  provider = provider
    .trim()
    .toLowerCase()
    .replace(/^(sp-api|amazon_sp_api)$/, 'sp_api');
  tool = canonicalizeConnectorToolName(tool);
  const wanted = observation(provider, tool, params);
  const targets = provider === 'sellersprite' && tool === 'asin_list' && refreshIds(wanted.fields);
  const rows = db
    .prepare(`SELECT rowid id,status,tool_name,tool_version,account_scope,normalized_params_json,semantic_lock_key,
    mode,repeat_submission_allowed,billing_status,ss_mcp_units,sif_units,reconciliation_note
    FROM api_request_ledger WHERE provider=? AND canonical_tool=?
    AND marketplace='US' AND (status IN ${unsettled} OR billing_status!='known' OR observation_cutoff_date=?)
    ORDER BY rowid DESC`)
    .all(provider, tool, day);
  let reuse, diagnostic;
  for (const row of rows) {
    const { id, status } = row;
    const original = JSON.parse(row.normalized_params_json);
    const saved = observation(provider, tool, original);
    const group = targets && refreshIds(saved.fields);
    const overlaps = group && targets.some(asin => group.includes(asin));
    if (!overlaps && row.semantic_lock_key !== wanted.lock && saved.lock !== wanted.lock) continue;
    const compatible = overlaps && row.tool_version === 'v2' && row.tool_name === tool &&
      row.account_scope === 'selection' && row.mode === 'fresh_observation' &&
      wanted.fields.includefields.every(f => saved.fields.includefields.includes(f));
    // An independent diagnostic does not replace the failed business read.
    // A legacy failure may have a repeat bit despite returning a real error.
    if (provider === 'sp_api' && status === 'completed' && row.billing_status === 'known' &&
        row.reconciliation_note?.startsWith(diagnosticPrefix)) {
      diagnostic ??= { status: 'held', id };
      continue;
    }
    if (provider === 'sp_api' && !reuse && status === 'failed' && spReadStatus(db, id) !== 'not_sent')
      return { status: 'held', id };
    if (
      status === 'completed' &&
      row.account_scope === 'selection' &&
      row.mode === 'fresh_observation' &&
      row.billing_status === 'known' &&
      (saved.exact === wanted.exact || (compatible && targets.every(asin => group.includes(asin))) ||
        (saved.lock === wanted.lock &&
        ((provider === 'sellersprite' && tool === 'asin_list' && ordinaryQuery(params) && ordinaryQuery(original)) ||
         (provider === 'sif' && tool === 'ops_get_asin_sales_list'))))
    ) {
      if (!reuse) reuse = { status: 'reuse', id, tool: row.tool_name };
    } else if (
      // Another worker covered part of this group during connection.
      // Keep the old lock. The next call will request just the missing rows.
      (compatible && status === 'completed') || !['completed', 'failed'].includes(status) ||
      !row.repeat_submission_allowed ||
      (status === 'completed' && row.billing_status !== 'known') ||
      (status === 'failed' && (row.billing_status !== 'known' || row.ss_mcp_units > 0 || row.sif_units > 0))
    ) {
      return { status: 'held', id };
    }
  }
  if (reuse) {
    // A lost or damaged original must never trigger a billable replay.
    try {
      receipt(db, reuse.id, reuse.tool, provider);
    } catch {
      return { status: 'held', id: reuse.id };
    }
    return { status: 'reuse', id: reuse.id };
  }
  if (diagnostic) return diagnostic;
  if (pauses(db).length || (authorized !== undefined && authorized !== true)) return { status: 'paused' };
  if (authorized !== undefined || units !== undefined) {
    if (authorized !== true || !Object.hasOwn(meters, provider) || !Number.isSafeInteger(units) || units <= 0)
      return { status: 'paused' };
    const balance = quota(db, provider);
    if (balance.day !== day || balance.net == null || balance.net < units) return { status: 'paused' };
  }
  return { status: 'absent' };
}
