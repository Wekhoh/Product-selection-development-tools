// Standalone transport retained from the verified local adapter at 9940a280.
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { basename, resolve } from 'node:path';
import { homedir } from 'node:os';
import timers from 'node:timers/promises';
import {
  assertNoRawPii,
  containsRawEmail,
  containsSecretToken,
  detectRawPii,
  redactRawEmails,
  scrubLocalUserPaths,
} from '../src/contracts.mjs';
import { inspectMcpReceiptBilling, mcpTextBlockJson } from '../src/adapters/mcp-envelope.mjs';

// Read only the selected local registrations. Never put credentials in a
// manifest, command argument, child diagnostic, or redirected HTTP request.
const remote = {
  sellersprite: ['https://mcp.sellersprite.com/v2/mcp', 'secret-key'],
  sif: ['https://mcp.sif.com/mcp', 'Authorization'],
};

// Shared by the connection, dispatcher and evidence reader. The estimate
// reserves units only. Balances and the child purchase fallback have their
// own exact request checks and no general-purpose dispatch permission.
const method = (provider, units, ...purposes) => ({ provider, units, purposes });
const reads = new Map([
  ['quota_remaining', method('sellersprite', 0)],
  ['asin_detail', method('sellersprite', 1, 'cost')],
  ['asin_list', method('sellersprite', 1, 'discovery', 'research')],
  ['asin_review_list', method('sellersprite', ({ size }) => Math.ceil((size ?? 100) / 20), 'research')],
  ['keyword_aba_list', method('sellersprite', 1, 'discovery')],
  ['keyword_asin_list', method('sellersprite', 1, 'research')],
  ['keyword_batch_info', method('sellersprite', 1, 'discovery', 'research')],
  ['keyword_google_trend', method('sellersprite', 1, 'research')],
  ['keyword_trend', method('sellersprite', 1, 'research')],
  ['keepa_trend', method('sellersprite', 1, 'cost')],
  ['category_report_detail', method('sellersprite', 1, 'research')],
  ['category_stats_list', method('sellersprite', 1, 'discovery')],
  ['category_demand_report', method('sellersprite', 1, 'cost')],
  ['category_search', method('sellersprite', 1, 'discovery')],
  ['external_call', method('sellersprite', 2, 'discovery')],
  ['query_quota', method('sif', 0)],
  ['market_get_asin_keyword_signals', method('sif', 3, 'research')],
  ['market_assess_keyword_promotion', method('sif', 4, 'research')],
  ['ops_get_listing_traffic_overview', method('sif', 3, 'research')],
  ['ops_get_asin_sales_list', method('sif', 1)],
  ['sp_api_read_only', method('sp_api', null, 'cost')],
]);
const providers = new Set([...reads.values()].map(m => m.provider));
const browserMethods = new Set([
  'agent_browser_session_info',
  'agent_browser_tab_list',
  'agent_browser_snapshot',
  'agent_browser_eval',
  'agent_browser_hover',
  'agent_browser_mouse_move',
]);

export const providerFor = tool => reads.get(tool)?.provider;
export const supportsRead = (provider, tool) => reads.has(tool) && providerFor(tool) === provider;
export const allowsRead = (tool, purpose) => reads.get(tool)?.purposes.includes(purpose) ?? false;
export function readUnits(tool, params) {
  const { units } = reads.get(tool);
  return typeof units === 'function' ? units(params) : units;
}

function registrations(names) {
  const select = `import json,sys,tomllib
with open(sys.argv[1],"rb") as f:
 servers=tomllib.load(f)["mcp_servers"]
def select(name):
 s=servers.get("sp-api" if name=="sp_api" else name,{})
 if not s or s.get("enabled",True) is not True: return None
 keys=("command","args","cwd") if name=="sp_api" else ("url","http_headers")
 return {k:s[k] for k in (*keys,"enabled_tools","disabled_tools") if k in s}
print(json.dumps({k:select(k) for k in sys.argv[2:]}))`;
  try {
    return JSON.parse(
      execFileSync(
        'python',
        [
          '-I',
          '-X',
          'utf8',
          '-c',
          select,
          resolve(process.env.CODEX_HOME || resolve(homedir(), '.codex'), 'config.toml'),
          ...names,
        ],
        {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
          env: { ...process.env, PYTHONUTF8: '1' },
        }
      )
    );
  } catch {
    throw new Error('Cannot read enabled local MCP registrations with Python 3.11+.');
  }
}

const protocolVersion = '2025-06-18';
const networkCodes = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);
function redirectClass(url, location) {
  if (!location || !URL.canParse(location, url)) return 'invalid';
  const next = new URL(location, url);
  const here = new URL(url);
  const domain = here.hostname.slice(4);
  const origin =
    next.origin === here.origin
      ? 'same'
      : next.hostname === domain || next.hostname.endsWith('.' + domain)
        ? 'vendor'
        : 'external';
  // Preserve only categories useful for deciding when to stop. Never store
  // the destination, its query string, or any vendor/session identifiers.
  const path = next.pathname;
  const page = /login|sign-?in|captcha|challenge|verify|punish|blocked|waf|auth|security-?check/i.test(
    next.hostname + path
  )
    ? 'access'
    : path === here.pathname
      ? 'mcp'
      : /^\/(?:en|cn|zh(?:-cn)?)?\/?$/i.test(path)
        ? 'home'
        : /(?:^|\/)(?:429|rate[-_]?limit|too[-_]?many)(?:[./_-]|$)/i.test(path)
          ? 'limit'
          : /(?:^|\/)(?:[45]\d\d|error|unavailable|timeout|maintenance)(?:[./_-]|$)/i.test(path)
            ? 'error'
            : 'other';
  return origin + '_' + page;
}

// Use actual POST starts, so overdue timers cannot cause a burst.
// Waiting for a reply must not block the next permitted send.
function sellerDispatch(options) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let last = -Infinity,
    queue = Promise.resolve();
  const dispatch = (method, post, trace) => {
    let reply;
    const turn = queue.then(async () => {
      try {
        let remaining;
        while ((remaining = last + (options.sellerSpriteIntervalMs ?? 0) - performance.now()) > 0) {
          await timers.setTimeout(Math.ceil(remaining), null, { signal });
        }
        signal.throwIfAborted();
        options.beforeSellerSend?.(method);
        trace.beforeSend?.();
      } catch (error) {
        trace.blocked = true;
        throw error;
      }
      try {
        reply = post();
      } finally {
        last = performance.now();
      }
    });
    queue = turn.catch(() => {});
    return turn.then(() => reply);
  };
  dispatch.close = () => lifetime.abort();
  return dispatch;
}

function httpRpc(name, config, options) {
  const [url, key] = remote[name];
  const secret = config.http_headers?.[key];
  if (config.url !== url || !secret) throw new Error(name + ': expected local authenticated endpoint unavailable.');
  const headers = { [key]: secret, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const seller = name === 'sellersprite' && sellerDispatch(options);
  const send = async (message, trace) => {
    // Never follow a redirect or log its Location. Node masks 3xx as a
    // generic fetch failure with redirect:error, obscuring upstream outages.
    const body = JSON.stringify(message);
    const post = () => fetch(url, { method: 'POST', headers, body, redirect: 'manual' });
    const response = await (seller ? seller(message.method, post, trace) : post());
    if (seller) {
      const id = response.headers.get('eagleid');
      if (
        /^[a-f0-9]{24,32}$/i.test(id) &&
        /[a-f]/i.test(id) &&
        ![secret, headers['mcp-session-id'], response.headers.get('mcp-session-id')].some(
          (value) => String(value).toLowerCase() === id.toLowerCase()
        )
      ) {
        trace.eagleId = id;
      }
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const suffix =
        response.status >= 300 && response.status < 400
          ? '_' + redirectClass(url, response.headers.get('location'))
          : '';
      trace.status = response.status + suffix;
      throw new Error(name + ' HTTP ' + trace.status);
    }
    if (message.method === 'initialize') {
      const session = response.headers.get('mcp-session-id');
      if (session) headers['mcp-session-id'] = session;
      headers['mcp-protocol-version'] = protocolVersion;
    }
    if (message.id == null) {
      await response.body?.cancel();
      return;
    }
    const stream = response.headers.get('content-type')?.includes('text/event-stream');
    if (!stream) {
      try {
        return await response.json();
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw Object.assign(new Error('Invalid MCP JSON'), { code: 'MCP_INVALID_JSON_' + response.status });
      }
    }
    let event = '',
      missing = 'MCP_SSE_NO_REPLY';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      event += chunk;
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(event))) {
        const lines = event.slice(0, boundary.index).split(/\r?\n/);
        event = event.slice(boundary.index + boundary[0].length);
        const type = lines
          .findLast((line) => line.startsWith('event:'))
          ?.slice(6)
          .trim();
        if (type && type !== 'message') continue;
        const data = lines
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''))
          .join('\n');
        if (!data.trim()) continue;
        const result = JSON.parse(data);
        if (result.id === message.id) return result;
        if (result.error && result.id == null) missing = 'MCP_SSE_UNBOUND_ERROR';
        else if (result.id != null) missing = 'MCP_SSE_ID_MISMATCH';
      }
    }
    throw Object.assign(new Error(name + ': missing response.'), {
      code: event.trim() ? 'MCP_SSE_TRUNCATED' : missing,
    });
  };
  if (seller) send.close = seller.close;
  return send;
}

function spRpc(config) {
  if (
    basename(config.command).toLowerCase() !== 'node.exe' ||
    config.args?.length !== 1 ||
    basename(config.args[0]) !== 'codex-sp-api.mjs'
  )
    throw new Error('Missing guarded SP-API launcher.');
  return stdioRpc(config);
}

export function stdioRpc(config) {
  const child = spawn(config.command, config.args, {
    cwd: config.cwd,
    env: config.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const pending = new Map();
  let closed = false;
  const stop = () => {
    closed = true;
    for (const task of pending.values()) task.reject(new Error('MCP transport disconnected.'));
    pending.clear();
    child.stdin.end();
  };
  child.once('error', stop);
  child.once('exit', stop);
  child.stdin.on('error', stop);
  createInterface({ input: child.stdout }).on('line', (line) => {
    let reply;
    try {
      reply = JSON.parse(line);
    } catch {
      stop();
      return;
    }
    pending.get(reply.id)?.resolve(reply);
    pending.delete(reply.id);
  });
  const send = (message) =>
    new Promise((resolve, reject) => {
      if (closed) return reject(new Error('MCP offline.'));
      if (message.id != null) pending.set(message.id, { resolve, reject });
      child.stdin.write(JSON.stringify(message) + '\n');
      if (message.id == null) resolve();
    });
  send.close = stop;
  return send;
}

// Discard author identifiers and unrelated brand tracking URLs at intake,
// including their JSON text mirrors. Preserve the product, brand and billing.
function omitFields(raw, fields) {
  const clean = (value) =>
    JSON.parse(
      JSON.stringify(value, (key, row) =>
        fields.includes(key) ? undefined : key === 'title' && detectRawPii(row) ? scrubLocalUserPaths(row) : row
      )
    );
  const result = clean(raw);
  for (const block of result.content ?? []) {
    const body = mcpTextBlockJson(block);
    if (body) block.text = JSON.stringify(clean(body));
  }
  return result;
}

export async function openMcpTools(name, send, config = {}) {
  let sequence = 0;
  const request = async (method, params, beforeSend) => {
    const notification = method === 'notifications/initialized';
    const message = notification ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', id: ++sequence, method, params };
    const trace = { beforeSend };
    const failure = (detail) => {
      const stamp =
        name === 'sellersprite'
          ? ' at=' + new Date().toISOString() + (trace.eagleId ? ' EagleId=' + trace.eagleId : '')
          : '';
      const error = new Error(name + ' ' + method + ' ' + detail + stamp);
      if (name === 'sellersprite' && trace.status?.endsWith('_access')) {
        Object.assign(error, { access_redirect: true, surface_id: name });
      }
      return error;
    };
    let reply;
    try {
      reply = await send(message, trace);
    } catch (error) {
      if (trace.blocked)
        throw Object.assign(failure('dispatch stopped'), {
          not_dispatched: true,
          code: error?.code,
          surface_id: error?.surface_id,
        });
      // Diagnostics can include credentials and endpoint URLs. Only keep a
      // categorical failure and the allowlisted SellerSprite trace above.
      const cause = error?.cause?.message ?? '';
      const fetchFailure = /redirect/i.test(cause)
        ? 'redirect_blocked'
        : /socket|closed|reset|disconnect/i.test(cause)
          ? 'connection_closed'
          : /timed? ?out/i.test(cause)
            ? 'timeout'
            : 'fetch_failed';
      const networkCode = error?.cause?.code;
      const status =
        trace.status ??
        (/^MCP_(?:INVALID_JSON_\d{3}|SSE_(?:TRUNCATED|NO_REPLY|ID_MISMATCH|UNBOUND_ERROR))$/.test(error?.code)
          ? error.code
          : null) ??
        (networkCodes.has(networkCode) ? networkCode : null) ??
        (error instanceof SyntaxError
          ? 'invalid_json'
          : error?.message === 'fetch failed'
            ? fetchFailure
            : 'unavailable');
      const interrupted = failure('transport: ' + status);
      if (
        name === 'sellersprite' &&
        method === 'tools/call' &&
        !interrupted.access_redirect &&
        (networkCodes.has(status) ||
          ['connection_closed', 'timeout', 'fetch_failed'].includes(status) ||
          /^30[12378]_(?:same|vendor|external)_(?:mcp|home|error|other)$/.test(status) ||
          /^5\d\d$/.test(status))
      ) {
        interrupted.seller_interruption = true;
      }
      throw interrupted;
    }
    if (notification) return;
    if (reply?.id !== message.id || reply.error || reply.result == null) {
      const error = failure('missing or failed response.');
      // Keep only metering facts from a bound error, never provider text,
      // credentials or a remote claim that we did not dispatch.
      if (reply?.id === message.id && reply.error && method === 'tools/call') {
        const bill = inspectMcpReceiptBilling(reply.error);
        if (bill.ss_mcp != null) error.ss_mcp_units = bill.ss_mcp;
        if (bill.sif != null) error.sif_units = bill.sif;
        if (bill.uncertain || bill.invalid_ss_mcp || bill.invalid_sif) error.billing_status = 'unknown_not_exposed';
      }
      throw error;
    }
    return reply.result;
  };
  const info = await request('initialize', {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: 'selection', version: '1' },
  });
  const server = info.serverInfo?.name;
  await request('notifications/initialized');
  const enabled = (tool) =>
    (name === 'agent-browser' ? browserMethods.has(tool) : supportsRead(name, tool)) &&
    !config.disabled_tools?.includes(tool) &&
    (!config.enabled_tools || config.enabled_tools.includes(tool));
  // Use the actual registered schemas, including paginated catalogs.
  const methods = new Map(),
    seen = new Set();
  let params = {};
  for (;;) {
    const { tools, nextCursor } = await request('tools/list', params);
    for (const tool of tools) if (enabled(tool.name)) methods.set(tool.name, tool.inputSchema);
    if (nextCursor == null) break;
    if (typeof nextCursor !== 'string' || seen.has(nextCursor)) throw new Error(name + ' invalid tools/list cursor.');
    seen.add(nextCursor);
    params = { cursor: nextCursor };
  }
  return {
    server,
    methods,
    version: info.serverInfo?.version,
    async call(tool, params, beforeSend) {
      if (!methods.has(tool)) throw Object.assign(new Error(name + ': unavailable method.'), { not_dispatched: true });
      if (name !== 'sellersprite') beforeSend?.();
      return request('tools/call', { name: tool, arguments: params }, beforeSend);
    },
  };
}

async function connect(name, config, send) {
  const { server, methods, call } = await openMcpTools(name, send, config);
  if (name === 'sellersprite' && methods.get('asin_detail')?.properties?.asins?.type !== 'array') {
    throw new Error('SellerSprite V2 batch schema unavailable. Legacy connection refused.');
  }
  const validate = (tool, params) => {
    const schema = methods.get(tool);
    if (!schema) throw new Error(name + '/' + tool + ' unavailable on this connection.');
    for (const key of schema.required ?? []) {
      if (params[key] == null)
        throw Object.assign(new Error(tool + ' requires ' + key), { code: 'INVALID_READ_FIELDS' });
    }
    if (schema.properties && Object.keys(params).some((k) => !Object.hasOwn(schema.properties, k))) {
      throw Object.assign(new Error(tool + ' received an unsupported field.'), { code: 'INVALID_READ_FIELDS' });
    }
    if ((params.marketplace ?? params.country ?? 'US') !== 'US') throw new Error('US observations only.');
    assertNoRawPii(params, 'MCP request');
    if (containsSecretToken(params) || containsRawEmail(params)) throw new Error('Unsafe request.');
  };
  return {
    server,
    methods,
    validate,
    async call(tool, params, beforeSend) {
      const raw = await call(tool, params, beforeSend);
      const receipt = ['external_call', 'asin_review_list'].includes(tool)
        ? omitFields(raw, ['author', 'authorId', 'authorLink', 'authorLabels', 'name'])
        : ['asin_list', 'asin_detail'].includes(tool)
          ? omitFields(raw, ['brandUrl'])
          : raw;
      return containsRawEmail(receipt) ? redactRawEmails(receipt) : receipt;
    },
  };
}

export async function connectLocalMcp(names, load = registrations, options = {}) {
  if (names.some((name) => !providers.has(name)))
    throw new Error('No enabled local operator for this provider.');
  const config = names.length ? load(names) : {};
  const clients = new Map(),
    transports = [];
  const close = () => transports.forEach((rpc) => rpc.close?.());
  try {
    const connections = names.map((name) => {
      if (!config[name]) throw new Error('Disabled or missing operator: ' + name);
      const rpc = name === 'sp_api' ? spRpc(config[name]) : httpRpc(name, config[name], options);
      transports.push(rpc);
      return [name, rpc];
    });
    await Promise.all(
      connections.map(async ([name, rpc]) => clients.set(name, await connect(name, config[name], rpc)))
    );
    return {
      close,
      supports: (provider, tool) => clients.get(provider)?.methods.has(tool) ?? false,
      capabilities: Object.fromEntries(
        [...clients].map(([name, client]) => [
          name,
          {
            server: client.server,
            methods: [...client.methods.keys()],
          },
        ])
      ),
      validate: ({ provider, tool_name, params }) => clients.get(provider).validate(tool_name, params),
      callTool: (tool, params, context) => clients.get(context.provider).call(tool, params, context.beforeSend),
    };
  } catch (error) {
    close();
    throw error;
  }
}
