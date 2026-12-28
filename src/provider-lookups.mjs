import { canonicalJson, isPlainObject, sha256Hex } from './utils/objects.mjs';
import { canonicalizeConnectorToolName } from './provider-guards.mjs';

function clean(v) {
  if (typeof v === 'string') return v.normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (Array.isArray(v)) return v.map(clean);
  if (isPlainObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]));
  return v;
}

// Match the historical observation vocabulary. Keep the original lock key
// authoritative. pageSize becomes page_size in storage, even when it was an
// implicit SIF default. Rehashing that saved field as business data loses the
// permanent distribution lock. Ignore both spellings for blocking only.
const transport = new Set([
  'page_size',
  'size',
  'limit',
  'includefields',
  'returnfields',
  'requestid',
  'request_id',
  'account_scope',
  'account',
  'trace_id',
  'client_id',
]);
const aliases = new Map(
  Object.entries({
    country: 'marketplace',
    pagenum: 'page_num',
    pagesize: 'page_size',
    showtype: 'show_type',
    listingsearch: 'listing_search',
    islistingsearch: 'listing_search',
    timepiecetype: 'window_type',
    timepiecevalue: 'window_value',
    lastdays: 'window_value',
    nodeidpath: 'node_paths',
    nodeidpaths: 'node_paths',
    categoryid: 'node_paths',
  })
);

export function observation(provider, tool, params) {
  const fields = Object.create(null);
  if (['sellersprite', 'sif', 'sp_api'].includes(provider)) fields.marketplace = 'US';
  if (provider === 'sif') {
    const overview = tool === 'ops_get_listing_traffic_overview';
    const keywords = tool === 'ops_get_listing_keyword_distribution';
    const structure = tool === 'ops_get_listing_traffic_structure';
    if (!overview && /^(ops|market|ads)_/.test(tool)) fields.page_num = 1;
    if (overview || keywords || structure) Object.assign(fields, { window_type: 'latelyday', window_value: '7' });
    if (overview) fields.listing_search = true;
    if (structure || keywords) Object.assign(fields, { dimension: 'asin', page_size: keywords ? 100 : 20 });
    if (keywords) fields.show_type = 1;
  }
  for (const [key, v] of Object.entries(params.request ?? params)) {
    if (v == null) continue;
    const token = key.toLowerCase(),
      k = aliases.get(token) ?? token;
    if (k === 'asin' || k === 'marketplace') fields[k] = String(v).trim().toUpperCase();
    else if (k === 'asins' || k === 'node_paths') {
      const values = [v].flat().map((x) => String(x).trim());
      fields[k] = [...new Set(k === 'asins' ? values.map((x) => x.toUpperCase()) : values)].sort();
    } else if (k === 'page' && isPlainObject(v)) {
      fields.page = {};
      if (v.cursor != null) fields.page.cursor = String(v.cursor);
      if (v.size != null) fields.page.size = Number(v.size);
    } else if (k === 'page' || k === 'page_num') fields.page_num = Number(v);
    else if (k === 'listing_search') fields[k] = Boolean(v);
    else if (k === 'page_size' || k === 'show_type') fields[k] = Number(v);
    else if (k === 'window_type' || k === 'dimension') fields[k] = String(v).trim().toLowerCase();
    else if (k === 'window_value') fields[k] = String(v).trim();
    else fields[k] = clean(v);
  }
  if (fields.marketplace != null && fields.marketplace !== 'US') throw Error('只支持美站查询');
  const core = Object.fromEntries(Object.entries(fields).filter(([key]) => !transport.has(key)));
  if (core.page) core.page = { cursor: core.page.cursor };
  return {
    fields,
    lock: sha256Hex(canonicalJson({ provider, canonical_tool: tool, core })),
    exact: canonicalJson(fields),
  };
}

// The existing ledger hashes the normalized request and the broader no-retry
// lock separately. Versions, price bodies and cursors remain part of the request.
export function requestKeys({ provider, tool_name, tool_version = 'v1', params, observation_cutoff_date }) {
  const canonical_tool = canonicalizeConnectorToolName(tool_name);
  const { fields, lock, exact } = observation(provider, canonical_tool, params);
  const key = {
    account_scope: 'selection',
    provider,
    canonical_tool,
    tool_version,
    marketplace: 'US',
    observation_cutoff_date,
    page_or_cursor: fields.page_num === undefined ? '' : 'page:' + fields.page_num,
  };
  return {
    ...key,
    normalized_params_json: exact,
    semantic_lock_key: lock,
    logical_request_key: sha256Hex(canonicalJson({ ...key, mode: 'fresh_observation', normalized_params: fields })),
  };
}
