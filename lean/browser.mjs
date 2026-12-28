// Verified, read-only parts of the dedicated Agent Browser adapter. No tab
// switching, navigation, pointer operation, login or supplier message.
import { stdioRpc, openMcpTools } from './local-mcp.mjs';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';

function unavailable(message, code = 'PENDING_EVIDENCE') {
  throw Object.assign(new Error(message), { code, surface_id: '1688' });
}

// Never auto-discover a browser. A host can instead explicitly register the
// already connected, owner-authorized daily session for a single batch.
export function checkBrowserBinding(binding = {}) {
  const { session, namespace, profile_dir, tabId, targetId, verifiedWindow, daily } = binding;
  const named = (value) =>
    typeof value === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_-]*$/u.test(value) && !/^default$/i.test(value);
  if (daily != null) {
    const { batch, daemonPid, chromePid, port, check } = daily;
    if (
      !named(session) || !named(namespace) || profile_dir != null || verifiedWindow != null ||
      !named(batch) || ![daemonPid, chromePid, port].every((n) => Number.isSafeInteger(n) && n > 0) ||
      port > 65535 || !/^t[1-9]\d*$/.test(tabId) || !/^[0-9A-F]{32}$/.test(targetId) ||
      typeof check !== 'function' || check({ tabId, targetId, offer: binding.offer }) !== true
    ) unavailable('本次日常 Chrome 的授权或任务页不符。');
    return;
  }
  if (
    !named(session) ||
    !named(namespace) ||
    !profile_dir ||
    typeof profile_dir !== 'string' ||
    !isAbsolute(profile_dir) ||
    basename(dirname(resolve(profile_dir))) !== 'private' ||
    basename(dirname(dirname(resolve(profile_dir)))) !== '.local'
  ) {
    unavailable('请先指定独立的 Agent Browser 命名空间、会话和 .local/private 下的专用资料目录。');
  }
  if (
    (tabId != null || targetId != null) &&
    (!/^t[1-9]\d*$/.test(tabId) || typeof targetId !== 'string' || !targetId)
  ) {
    unavailable('专用页绑定必须同时提供 tabId 和 targetId。');
  }
  if (verifiedWindow != null) {
    const { daemonPid, chromePid, sameAccount, check } = verifiedWindow;
    if (![daemonPid, chromePid].every((id) => Number.isSafeInteger(id) && id > 0) ||
        sameAccount !== true || typeof check !== 'function' || check() !== true)
      unavailable('缺本次专用窗口与同一账号的人工确认。');
  }
}

// The handed-off daemon must already be attached to this exact local Chrome.
// Never initiate a connection or request access on behalf of the owner.
function checkAttached({ daemonPid, chromePid, port }, env) {
  const proof = String.raw`$ErrorActionPreference='Stop'
$chrome = Get-Process -Id ([int]$args[1])
if ($chrome.ProcessName -ne 'chrome' -or !$chrome.MainWindowHandle) { exit 1 }
$file = Join-Path $env:LOCALAPPDATA 'Google/Chrome/User Data/DevToolsActivePort'
if ((Get-Content -LiteralPath $file -TotalCount 1) -ne $args[2]) { exit 1 }
$connections = @(Get-NetTCPConnection -LocalPort ([int]$args[2]) -LocalAddress 127.0.0.1 -OwningProcess $chrome.Id)
if (!($connections | Where-Object State -eq Listen)) { exit 1 }
$pipe = Get-NetTCPConnection -RemoteAddress 127.0.0.1 -RemotePort ([int]$args[2]) -State Established -OwningProcess ([int]$args[0])
if (!($connections | Where-Object { $_.State -eq 'Established' -and $_.RemotePort -in $pipe.LocalPort })) { exit 1 }
'attached'`;
  try {
    const args = ['-NoProfile', '-NonInteractive', '-CommandWithArgs', proof, ...[daemonPid, chromePid, port].map(String)];
    if (execFileSync('pwsh', args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' })
      .trim() === 'attached') return;
  } catch { /* A disconnected browser needs a new explicit check. */ }
  unavailable('未确认原 Agent Browser 正连接指定的本机 Chrome。');
}

// Verify the daemon and browser before enumerating tabs. Never return process arguments.
function checkProcess(binding, info, version, env) {
  const { session, namespace, profile_dir } = binding;
  const runtime = info.runtime;
  if (
    !info.active ||
    info.namespace !== namespace ||
    info.session !== session ||
    !version ||
    info.version !== version ||
    !Number.isSafeInteger(info.pid) ||
    info.pid <= 0 ||
    (binding.verifiedWindow && info.pid !== binding.verifiedWindow.daemonPid) ||
    (binding.daily && (info.pid !== binding.daily.daemonPid || runtime?.restoreSave !== 'never')) ||
    runtime?.backgroundPid !== info.pid ||
    runtime.namespace !== namespace ||
    runtime.session !== session ||
    runtime.compatibilityStatus !== 'current' ||
    runtime.browserLaunched !== true ||
    runtime.effectiveLaunch?.browserLaunched !== true ||
    runtime.engine !== 'chrome' ||
    runtime.restoreStatus !== 'not_configured'
  ) {
    unavailable('1688 独立进程未就绪或版本已变，请核实原专用会话。');
  }
  if (binding.daily) return checkAttached(binding.daily, env);
  const proof = String.raw`$ErrorActionPreference='Stop'
$children = @(Get-CimInstance -ClassName Win32_Process -Filter ("ParentProcessId = " + [int]$args[0] + " AND Name = 'chrome.exe'"))
if ($children.Count -ne 1) { exit 1 }
$chrome = Get-Process -Id $children[0].ProcessId
$approved = [int]$args[2]
if ($approved -eq 0) {
  if ($chrome.MainWindowHandle -ne 0) { exit 1 }
} elseif ($chrome.Id -ne $approved -or $chrome.MainWindowHandle -eq 0 -or $children[0].CommandLine -match '--headless') { exit 1 }
$match = [regex]::Match($children[0].CommandLine, '(?:^|\s)(?:"--user-data-dir=([^"]+)"|--user-data-dir="([^"]+)"|--user-data-dir=(\S+))(?=\s|$)')
if (!$match.Success) { exit 1 }
$path = ($match.Groups[1..3] | Where-Object Success).Value
if ([IO.Path]::GetFullPath($path) -ne $args[1]) { exit 1 }
'isolated'`;
  try {
    const profile = realpathSync.native(profile_dir);
    if (
      !relative(profile, profile_dir) &&
      process.platform === 'win32' &&
      execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-CommandWithArgs', proof, String(info.pid), profile,
        String(binding.verifiedWindow?.chromePid ?? 0)], {
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf8',
      }).trim() === 'isolated'
    )
      return;
  } catch {
    /* A missing or inaccessible profile cannot authorize a fallback. */
  }
  unavailable('未核实 1688 专用进程与资料目录，已保留进度。');
}

export async function useBrowser(binding, work) {
  checkBrowserBinding(binding);
  if (process.platform !== 'win32') unavailable('此主机未提供独立 Chrome 进程核验。');
  const { session, namespace } = binding;
  // An explicit config also excludes the host MCP's auto-connect and pin-tab
  // defaults. Pass only OS paths/settings, no provider secrets or state flags.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(?:APPDATA|LOCALAPPDATA|USERPROFILE|TEMP|TMP|SYSTEMROOT|WINDIR|COMSPEC|PATH|PATHEXT|PROGRAMFILES(?:\(X86\))?|PSModulePath|HOMEDRIVE|HOMEPATH)$/i.test(
        key
      )
    )
  );
  env.AGENT_BROWSER_NO_VERSION_CHECK = '1';
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-CommandWithArgs',
    'agent-browser @args; exit $LASTEXITCODE',
    '--config',
    resolve(import.meta.dirname, 'isolated-1688.json'),
    '--namespace',
    namespace,
    '--session',
    session,
    '--no-auto-connect',
    '--no-pin-tab',
    '--restore-save',
    'never',
    'mcp',
    '--tools',
    'all',
  ];
  const send = stdioRpc({ command: 'pwsh', args, env });
  try {
    const browser = await openMcpTools('agent-browser', send).catch(() => unavailable('Agent Browser 本机连接失败。'));
    const invoke = async (name, params) => {
      const raw = await browser
        .call('agent_browser_' + name, { ...params, session })
        .catch(() => unavailable('Agent Browser 读取失败：' + name));
      const result = raw.structuredContent?.response;
      if (raw.isError || !result?.success || result.data == null) unavailable('Agent Browser 读取失败：' + name);
      return result.data;
    };
    const info = await invoke('session_info');
    checkProcess(binding, info, browser.version, env);
    const call = async (name, params = {}) => {
      if (binding.daily) checkBrowserBinding(binding);
      if (binding.verifiedWindow && binding.verifiedWindow.check() !== true) unavailable('本次专用窗口许可已结束。');
      const data = await invoke(name, params);
      const { lifecycle } = data;
      if (
        lifecycle?.reused !== true ||
        lifecycle.relaunchedBrowser ||
        lifecycle.restartedBackground ||
        lifecycle.effectiveLaunch?.launchHash !== info.runtime.launchHash
      ) {
        unavailable('1688 专用浏览器已更换，停止操作并保留已发出的请求。');
      }
      return data;
    };
    return await work(call);
  } finally {
    send.close();
  }
}

function checkLogin(snapshot) {
  if (/^\s*- (?:StaticText|link|button|text|generic) "(?:请|立即|免费|马上)?登录"/m.test(snapshot)) {
    unavailable('1688 专用页已显示登录，请在原页恢复登录。', 'LOGIN_EXPIRED_PAUSED');
  }
  if (/请完成验证|按住滑块|滑动验证|please slide to verify/i.test(snapshot))
    unavailable('1688 页面显示验证提示，请先核对滑块与截图。', 'CAPTCHA_PAUSED');
  const lines = snapshot.split('\n');
  const orders = lines.findIndex((line) => line.includes('全部订单'));
  const account =
    orders > 0 &&
    lines
      .slice(Math.max(0, orders - 9), orders)
      .some((line) => /[" ](?:[a-zA-Z_]+[0-9][a-zA-Z0-9._*-]{2,}|[\w.*-]*\*{2,}[\w.*-]*)(?:[" ]|$)/.test(line));
  return (
    account ||
    /退出登录/.test(snapshot) ||
    /- link "[a-zA-Z0-9_]{6,}" \[ref=e\d+, url=https:\/\/work\.1688\.com\//.test(snapshot)
  );
}

function challengeProbe() {
  const selectors = [
    '.captcha-tips:has(#nocaptcha)',
    '#nocaptcha',
    '#nc_1_wrapper',
    '.nc-container',
    '.baxia-dialog',
    'iframe[src*="sec.1688.com"]',
    'iframe[src*="punish"]',
    'iframe[src*="captcha"]',
  ];
  return (
    selectors.find((selector) => {
      const nodes = document.querySelectorAll(selector);
      const node = nodes[0];
      if (nodes.length !== 1 || !node.getClientRects().length) return false;
      const { width, height, top, left } = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return (
        style.display !== 'none' &&
        style.visibility === 'visible' &&
        width > 0 &&
        height > 0 &&
        node.contains(document.elementFromPoint(left + width / 2, top + height / 2))
      );
    }) ?? null
  );
}

async function ready(call) {
  const { result } = await call('eval', {
    script:
      "document.visibilityState==='visible' && document.readyState==='complete' && " +
      'document.elementFromPoint(innerWidth/2,innerHeight/2)!==null && ((' +
      challengeProbe.toString() +
      ')() || true)',
  });
  if (typeof result === 'string' && result) unavailable('1688 任务页出现验证控件。', 'CAPTCHA_PAUSED');
  if (result !== true) unavailable('当前页未就绪或疑似验证，暂停页面操作。');
}

// Read only the original, still-active camera homepage after a manual check.
export async function inspectHome(call, { tabId, targetId }) {
  const bound = async () => {
    const tabs = (await call('tab_list')).tabs.filter((page) => page.active);
    const page = tabs[0];
    if (tabs.length !== 1 || page.tabId !== tabId || page.targetId !== targetId || page.url !== 'https://www.1688.com/')
      unavailable('验证前后非原专用首页。');
  };
  await bound();
  await ready(call);
  await bound();
  const { snapshot } = await call('snapshot', { compact: true, interactive: false, includeUrls: true });
  if (!checkLogin(snapshot)) unavailable('未确认原页登录。');
  await bound();
  await ready(call);
  await bound();
  return { tabId, targetId, loggedIn: true, home: true };
}

// A successful observation never contains an account name or a profile path.
// The operator supplies the exact active task tab, never a fuzzy title match.
export async function inspectOffer(call, { tabId, targetId, offer }) {
  if (!/^t[1-9]\d*$/.test(tabId) || !targetId || !/^\d+$/.test(offer)) unavailable('缺少已登记的供应商页与商品编号。');
  const active = async () => {
    const { tabs } = await call('tab_list');
    const pages = tabs.filter((page) => page.active);
    const page = pages[0];
    const url = URL.parse(page?.url);
    if (
      pages.length !== 1 ||
      page.tabId !== tabId ||
      page.targetId !== targetId ||
      url?.origin !== 'https://detail.1688.com' ||
      url.username ||
      url.password ||
      url.pathname !== '/offer/' + offer + '.html'
    )
      unavailable('当前页不属于指定的货源，须重看。');
    return page.url;
  };
  const url = await active();
  await ready(call);
  if ((await active()) !== url) unavailable('采购页面已变化。');
  const signedIn = async () => {
    if ((await active()) !== url) unavailable('取证前后页面不同。');
    const { snapshot } = await call('snapshot', { compact: true, interactive: false, includeUrls: true });
    return checkLogin(snapshot);
  };
  if (!(await signedIn())) {
    // On detail pages the authenticated controls may exist only inside the avatar menu.
    const selector = 'div[class*="avatarLogo"] img';
    if ((await active()) !== url) unavailable('取证前后页面不同。');
    const { result: visible } = await call('eval', {
      script: `(()=>{const nodes=document.querySelectorAll('${selector}');
        if(nodes.length!==1)return false;
        const r=nodes[0].getBoundingClientRect();
        return r.width>0 && r.height>0 && document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===nodes[0]})()`,
    });
    if (visible !== true || (await active()) !== url) unavailable('缺已登录控件，暂停采购操作。');
    await call('hover', { selector });
    await new Promise((resolve) => setTimeout(resolve, 750));
    const confirmed = await signedIn();
    if ((await active()) === url) await call('mouse_move', { x: 1, y: 1 });
    if (!confirmed) unavailable('缺已登录控件，暂停采购操作。');
  }
  if ((await active()) !== url) unavailable('取证前后页面不同。');
  return { tabId, targetId, offer, loggedIn: true };
}

// This object is handed back directly to the batch, never serialized as
// authority. A restart requires another inspection of the controlled page.
const proofs = new WeakMap();
async function confirm(binding, question, inspect) {
  if (binding.daily && !question?.startsWith(binding.daily.batch + '/')) unavailable('日常 Chrome 仅限已授权批次。');
  const page = await useBrowser(binding, (call) => inspect(call, binding));
  proofs.set(page, question);
  return Object.freeze(page);
}

export const confirmOffer = (binding, question) => confirm(binding, question, inspectOffer);
export const confirmHome = (binding, question) => confirm(binding, question, inspectHome);

export function consumePage(page, question) {
  if (!page || !question || proofs.get(page) !== question) unavailable('请在原专用浏览器重新核对当前页面。');
  proofs.delete(page);
}
