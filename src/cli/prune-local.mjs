import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync,
  readSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { is1688WalkthroughCapture } from '../sourcing-browser.mjs';

const slash = path => path.replaceAll('\\', '/');
const key = path => process.platform === 'win32' ? slash(path).toLowerCase() : slash(path);
const mb = bytes => Number((bytes / 1_000_000).toFixed(6));
const id = name => '"' + name.replaceAll('"', '""') + '"';
const sha256 = '[a-f0-9]{64}';
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const receiptFile = new RegExp(`^(?:receipt-(${sha256})\\.json|retained-(${uuid})\\..+)$`);
const receiptToken = new RegExp(`(?<![a-z0-9])(?:${sha256}|${uuid})(?![a-z0-9])`, 'gi');
const frozen = /^\.local\/(?:(?:secrets|backups)(?:\/|$)|state\/(?:selection\.sqlite[^/]*|candidate-progress\.md|owner-operating-notes\.md)$|trials\/(?:20261118-r57-closure(?:\/|$)|20261116-next-cards\/(?:.*\/)?[^/]*request[^/]*\.json$|20261115-next-cards\/request-recovery\.json$))/i;
const reportFiles = ['index.html', 'result.json', 'receipt.json'];

function within(dir, file) {
  const rel = relative(dir, file);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function displayPath(root, file) {
  return slash(within(root, file) ? relative(root, file) : file);
}

function checkedScratchDirectories(root, dirs) {
  const names = new Set();
  for (const dir of dirs) {
    const path = resolve(root, dir);
    if (!lstatSync(path).isDirectory() || realpathSync(path) !== path || within(path, root)) {
      throw new Error('请指定真实的会话临时目录，不能是仓库根、其上级目录或符号链接。');
    }
    names.add(path);
  }
  return [...names];
}

function inventory(root, scratchDirs) {
  const rows = new Map();
  const visit = (path, scratch) => {
    const name = displayPath(root, path);
    const stat = lstatSync(path);
    if (frozen.test(name) || stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) visit(join(path, entry), scratch);
    } else if (stat.isFile()) {
      rows.set(key(name), { name, path, scratch, size: stat.size, modified: stat.mtimeMs });
    }
  };
  const local = join(root, '.local');
  if (existsSync(local)) visit(local, false);
  for (const scratch of scratchDirs) visit(scratch, true);
  return rows;
}

function contentDigest(row) {
  if (row.digest) return row.digest;
  const digest = createHash('sha256');
  const buffer = Buffer.allocUnsafe(128 * 1024);
  const file = openSync(row.path, 'r');
  try {
    let count;
    while ((count = readSync(file, buffer)) > 0) digest.update(buffer.subarray(0, count));
  } finally { closeSync(file); }
  row.digest = digest.digest('hex');
  return row.digest;
}

// Historical providers wrote paths relative to their trial spec. Resolve the longest
// matching suffix and protect every match when the original base is ambiguous.
function referenceIndex(root, rows) {
  const suffixes = new Map();
  const receiptPaths = new Map();
  const hashes = new Set();
  function add(index, token, path) {
    if (!index.has(token)) index.set(token, []);
    index.get(token).push(path);
  }
  for (const path of rows.keys()) {
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) add(suffixes, parts.slice(i).join('/'), path);
    if (path.startsWith('.local/receipts/')) {
      const address = receiptFile.exec(parts.at(-1));
      if (address) add(receiptPaths, address[1] ?? address[2], path);
    }
  }
  const refs = new Set();
  function matchReceiptTokens(text) {
    for (const [token] of text.matchAll(receiptToken)) {
      if (token.length === 64) hashes.add(token.toLowerCase());
      for (const path of receiptPaths.get(token.toLowerCase()) ?? []) refs.add(path);
    }
  }
  function match(raw, docDir) {
    if (!raw || raw.length > 4096 || /^data:/i.test(raw)) return;
    if (/^file:\/\//i.test(raw)) {
      try { raw = fileURLToPath(raw); } catch { return; }
    }
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(raw)) return;
    let path = key(raw.trim()).replace(/[?#].*$/, '').replace(/:\d+(?:-\d+)?$/, '').replace(/\/+$/, '');
    try { path = key(decodeURIComponent(path)); } catch { /* literal filenames can contain % */ }
    if (rows.has(path)) {
      refs.add(path);
      return;
    }
    const local = path.toLowerCase().lastIndexOf('.local/');
    if (local >= 0) {
      path = key(posix.normalize(path.slice(local)));
      if (rows.has(path)) refs.add(path);
      return;
    }
    if (docDir) {
      const resolved = key(displayPath(root, resolve(docDir, path)));
      if (rows.has(resolved)) {
        refs.add(resolved);
        return;
      }
    }
    if (isAbsolute(path) || (docDir && !path.includes('/'))) return;
    path = path.replace(/^(?:\.{1,2}\/)+/, '');
    if (path && suffixes.has(path)) for (const item of suffixes.get(path)) refs.add(item);
  }
  function scan(value, docDir) {
    if (typeof value !== 'string') return;
    const source = value.trim();
    if (/^data:/i.test(source)) return;
    if (source.startsWith('{') || source.startsWith('[')) {
      try {
        const visit = obj => {
          if (Array.isArray(obj)) obj.forEach(visit);
          else if (obj && typeof obj === 'object') {
            for (const [name, nested] of Object.entries(obj)) { match(name, docDir); matchReceiptTokens(name); visit(nested); }
          } else if (typeof obj === 'string') scan(obj, docDir);
        };
        visit(JSON.parse(source));
        return;
      } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
    matchReceiptTokens(source);
    match(source, docDir);
    // Unquoted paths in notes may contain spaces and end at Chinese punctuation.
    for (const marker of source.matchAll(/\.local[/\\]/gi)) {
      const line = source.slice(marker.index, marker.index + 4096).split(/[\r\n]/, 1)[0];
      for (const ending of line.matchAll(/[\s"'\x60，。；：、,;:.!?()\[\]<>#]|$/gu)) {
        const path = key(line.slice(0, ending.index));
        if (rows.has(path)) refs.add(path);
      }
    }
    for (const token of source.matchAll(/(?:\x60([^\x60\n]+)\x60|\]\(<?([^)\n>]+)>?\)|"([^"\n]+)"|((?:\.{1,2}[/\\]|\.local[/\\])[^\s'",\x60)\]>]+))/g)) {
      match(token[1] ?? token[2] ?? token[3] ?? token[4], docDir);
    }
    for (const attr of source.matchAll(/(?:src|href|poster|data-src)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)) {
      match(attr[1] ?? attr[2] ?? attr[3], docDir);
    }
    for (const url of source.matchAll(/url\(\s*['"]?([^)'"]+)['"]?\s*\)/gi)) match(url[1], docDir);
  }
  function isReferenced(path) {
    return refs.has(path) || (hashes.size > 0 && hashes.has(contentDigest(rows.get(path))));
  }
  function bindContentReferences() {
    if (!hashes.size) return;
    // When the source already identifies the actual file, its SHA verifies that
    // file. A byte-for-byte scratch copy does not acquire a second reference.
    const located = new Set([...refs].map(path => contentDigest(rows.get(path))));
    for (const [path, row] of rows) {
      if (refs.has(path)) continue;
      const digest = contentDigest(row);
      if (hashes.has(digest) && !located.has(digest)) refs.add(path);
    }
  }
  return { scan, refs, isReferenced, bindContentReferences, superseded: new Set() };
}

function databaseFiles(path) {
  const files = [];
  for (const suffix of ['', '-wal', '-journal']) {
    const stat = lstatSync(path + suffix, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (!stat.isFile()) throw new Error('SQLite 盘点需要真实账本文件。');
    files.push({ suffix, fingerprint: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/') });
  }
  return files;
}

// SQLite opened read-only in WAL mode can still create or modify the source
// SHM and WAL. Copy a stable set of database files and let SQLite recover the
// copy. SHM contains transient reader locks, not committed transactions.
function inspectDatabaseSnapshot(path, scan) {
  const files = databaseFiles(path);
  if (!files.some(file => file.suffix === '')) return null;
  const original = JSON.stringify(files);
  const assertCurrent = () => {
    if (JSON.stringify(databaseFiles(path)) !== original) throw new Error('盘点期间 SQLite 有新写入，请按最新引用重新盘点。');
  };
  const tempRoot = realpathSync(tmpdir());
  const scratch = mkdtempSync(join(tempRoot, 'selection-prune-'));
  try {
    const snapshot = join(scratch, 'selection.sqlite');
    for (const file of files) copyFileSync(path + file.suffix, snapshot + file.suffix);
    assertCurrent();
    const db = new DatabaseSync(snapshot);
    try {
      db.exec('PRAGMA query_only=ON; BEGIN');
      scan(db);
    } finally { db.close(); }
  } finally {
    const resolved = realpathSync(scratch);
    if (resolved === scratch && dirname(resolved) === tempRoot) rmSync(resolved, { recursive: true });
  }
  return assertCurrent;
}

function collectReferences(root, index, scratchDirs) {
  const path = join(root, '.local/state/selection.sqlite');
  function readNote(file) {
    if (existsSync(file) && lstatSync(file).isFile()) index.scan(readFileSync(file, 'utf8'), dirname(file));
  }
  function readDocs(dir) {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, ent.name);
      if (ent.isDirectory() && ent.name !== 'archive') readDocs(path);
      else if (ent.isFile() && /\.(md|json|ya?ml|txt)$/i.test(ent.name)) {
        readNote(path);
      }
    }
  }
  if (existsSync(join(root, 'docs'))) readDocs(join(root, 'docs'));
  for (const name of ['AGENTS.md', '.local/state/CANDIDATE-PROGRESS.md', '.local/state/OWNER-OPERATING-NOTES.md']) {
    readNote(join(root, name));
  }
  for (const dir of new Set(scratchDirs.map(dirname))) {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !/(?:final|blueprint|handoff|定稿).*\.md$/i.test(ent.name)) continue;
      const contents = readFileSync(join(dir, ent.name), 'utf8');
      const active = contents.replace(/^supersedes:[ \t]*(.+?)[ \t]*\r?$/gim, (_, draft) => {
        const previous = resolve(dir, draft.trim().replace(/^['"]|['"]$/g, ''));
        if (scratchDirs.some(scratch => within(scratch, previous))) index.superseded.add(key(displayPath(root, previous)));
        return '';
      });
      index.scan(active, dir);
    }
  }
  return inspectDatabaseSnapshot(path, db => {
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
      const statement = db.prepare('SELECT * FROM ' + id(name));
      statement.setReadBigInts(true);
      for (const row of statement.iterate()) {
        for (const value of Object.values(row)) index.scan(value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : value);
      }
    }
  });
}

function reportIndex(rows, index) {
  const reports = [];
  for (const [name, row] of rows) {
    if (basename(name) !== 'receipt.json') continue;
    const dir = posix.dirname(name);
    const files = reportFiles.map(filename => rows.get(posix.join(dir, filename)));
    if (files.some(file => !file)) continue;
    let receipt;
    try { receipt = JSON.parse(readFileSync(row.path, 'utf8')); }
    catch (error) { if (error instanceof SyntaxError) continue; throw error; }
    if (!receipt || Array.isArray(receipt) || typeof receipt !== 'object') continue;
    const time = Date.parse(receipt.completed_primary_outputs_at ?? receipt.presented_at ?? receipt.as_of_date);
    reports.push({ files, receipt, time: Number.isFinite(time) ? time : row.modified });
  }
  reports.sort((left, right) => right.time - left.time);
  // An interrupted or corrupt write cannot displace the last valid delivery.
  let latest = null;
  for (const report of reports) {
    const { files, receipt } = report;
    if (latest !== null && report.time < latest) break;
    if (receipt.status && !['complete', 'completed', 'target_met', 'exhausted', 'max_waves', 'stopped'].includes(receipt.status)) continue;
    const [html, result] = files;
    const htmlHash = receipt.html_sha256 ?? receipt.batch_html_sha256 ?? receipt.outputs?.['index.html'];
    const resultHash = receipt.result_sha256 ?? receipt.batch_result_sha256 ?? receipt.outputs?.['result.json'];
    const matches = (value, row) => value == null || (value.sha256 ?? value) === contentDigest(row);
    if (!matches(htmlHash, html) || !matches(resultHash, result)) continue;
    try { JSON.parse(readFileSync(result.path, 'utf8')); }
    catch (error) { if (error instanceof SyntaxError) continue; throw error; }
    latest = report.time;
    for (const file of files) index.refs.add(key(file.name));
  }
  // A persisted delivery can be older than the latest report. Follow its exact
  // attachments too, including files cited by HTML and other report triplets.
  let remaining = reports;
  while (remaining.length) {
    const active = remaining.filter(report => report.files.some(file => index.isReferenced(key(file.name))));
    if (!active.length) break;
    const processed = new Set(active);
    for (const report of active) {
      for (const file of report.files) {
        index.refs.add(key(file.name));
        index.scan(readFileSync(file.path, 'utf8'), dirname(file.path));
      }
    }
    remaining = remaining.filter(report => !processed.has(report));
  }
}

function isIntermediateInput(name) {
  return /(?:^|[._/-])(?:tmp|temp|temporary|copy|duplicate)(?:[._-]\d+)?(?:[._-]input)?\.json$|^(?:tmp|temp|temporary|duplicate)[._-]input[._-].+\.json$/i.test(basename(name)) ||
    /\/(?:openai-inputs|temporary-inputs|intermediate-inputs)\/.+\.json$/i.test(slash(name));
}

function obsoleteReason(row, rowsBySize, superseded) {
  const name = basename(row.path);
  if (is1688WalkthroughCapture(name)) return '浏览过程截图或快照';
  if (/\.tmp$/i.test(name)) return '临时写入残片';
  if (/^(?:montage|contact[-_]sheet)[-_]tile[-_]\d+\.(?:png|jpe?g|webp)$/i.test(name) ||
      /\/(?:intermediate[-_]tiles|montage[-_]tiles)\/(?:tile[-_])?\d+\.(?:png|jpe?g|webp)$/i.test(slash(row.path))) {
    return '中间拼图切片';
  }
  if (isIntermediateInput(row.name)) {
    const original = rowsBySize.get(row.size)?.find(other => other !== row && /\.json$/i.test(other.name) &&
      (!isIntermediateInput(other.name) || other.name < row.name) && contentDigest(row) === contentDigest(other));
    if (original) return '临时输入与保留的 JSON 字节一致';
  }
  if (!row.scratch) return null;
  if (/\.(?:mjs|py|ps1)$/i.test(name)) return '会话临时目录内的一次性脚本';
  if (/\.md$/i.test(name)) {
    if (superseded.has(key(row.name))) return '定稿已指明取代本旧稿';
    const text = readFileSync(row.path, 'utf8');
    const replacement = /^superseded_by:[ \t]*(.+?)[ \t]*\r?$/im.exec(text)?.[1];
    if (replacement && /^status:[ \t]*superseded[ \t]*\r?$/im.test(text)) {
      const final = resolve(dirname(row.path), replacement.trim().replace(/^['"]|['"]$/g, ''));
      if (final !== row.path && existsSync(final) && lstatSync(final).isFile()) return '已有可核实替代定稿的旧稿';
    }
  }
  return null;
}

export function pruneLocal(rootPath, { apply = false, dryRun = false, allowPaths = [], scratchDirs = [] } = {}) {
  const root = realpathSync(rootPath);
  const local = join(root, '.local');
  if (existsSync(local) && realpathSync(local) !== local) throw new Error('.local 必须是仓库内的真实目录。');
  if (apply && (dryRun || !allowPaths.length)) throw new Error('逐项删除需同时指定 --apply 与 --allow-path。');
  const scratch = checkedScratchDirectories(root, scratchDirs);
  const rows = inventory(root, scratch);
  const index = referenceIndex(root, rows);
  const assertCurrentDatabase = collectReferences(root, index, scratch);
  const verified = Boolean(assertCurrentDatabase);
  reportIndex(rows, index);
  index.bindContentReferences();
  const rowsBySize = new Map();
  for (const row of rows.values()) {
    if (!rowsBySize.has(row.size)) rowsBySize.set(row.size, []);
    rowsBySize.get(row.size).push(row);
  }

  const confirmed = { title: '确认零引用 · 过期废图/一次性脚本/已推翻旧稿', files: [], mb: 0 };
  const uncertain = { title: '拿不准是否有用 · 请主人定夺', files: [], mb: 0 };
  const eligible = new Map();
  for (const [path, row] of rows) {
    if (index.refs.has(path)) continue;
    const reason = verified ? obsoleteReason(row, rowsBySize, index.superseded) : null;
    const group = reason ? confirmed : uncertain;
    group.files.push({ path: row.name, mb: mb(row.size), reason,
      references: verified ? 'SQLite 全列、活动文档与已发布报告零引用' : '缺少 SQLite，无法核实' });
    group.mb += row.size;
    if (verified) eligible.set(path, row.name);
  }
  for (const group of [confirmed, uncertain]) group.mb = mb(group.mb);

  const selected = [...new Set(allowPaths.map(p => resolve(root, p)))];
  if (apply) {
    if (!verified) throw new Error('缺少 SQLite，无法核实待清理文件。');
    for (const file of selected) {
      if (![local, ...scratch].some(dir => within(dir, file)) || !eligible.has(key(displayPath(root, file))) ||
          !lstatSync(file).isFile() || realpathSync(file) !== file) {
        throw new Error('清理项受保护、未完成零引用核验或超出指定盘点目录。');
      }
    }
    for (const file of selected) {
      assertCurrentDatabase();
      unlinkSync(file);
    }
  }
  return { mode: apply ? 'apply' : 'dry-run', confirmed, uncertain, deleted: apply ? selected.length : 0 };
}
