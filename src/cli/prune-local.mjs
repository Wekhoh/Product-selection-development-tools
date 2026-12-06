import { createHash, randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync,
  readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { is1688WalkthroughCapture } from '../sourcing-browser.mjs';

const isWindows = process.platform === 'win32';
const slash = path => path.includes('\\') ? path.replaceAll('\\', '/') : path;
const key = path => isWindows ? slash(path).toLowerCase() : slash(path);
const mb = bytes => Number((bytes / 1_000_000).toFixed(6));
const id = name => '"' + name.replaceAll('"', '""') + '"';
const sha256 = '[a-f0-9]{64}';
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const receiptFile = new RegExp(`^(?:receipt-(${sha256})\\.json|retained-(${uuid})\\..+)$`);
const receiptToken = new RegExp(`(?:^|[^a-z0-9])(${sha256}|${uuid})(?![a-z0-9])`, 'gi');
const frozen = /^\.local\/(?:(?:secrets|backups)(?:\/|$)|state\/(?:selection\.sqlite[^/]*|candidate-progress\.md|owner-operating-notes\.md|prune-digest-cache\.json(?:\.[\da-f-]+\.tmp)?)$|trials\/(?:20261118-r57-closure(?:\/|$)|20261116-next-cards\/(?:.*\/)?[^/]*request[^/]*\.json$|20261115-next-cards\/request-recovery\.json$))/i;
const reportFiles = ['index.html', 'result.json', 'receipt.json'];
const digestBuffer = Buffer.allocUnsafe(512 * 1024);
const maxCachedReferenceLength = 1024;
const maxCachedReferences = 8192;
const proseDelimiter = String.raw`[\s"'\x60“”‘’()[\]{}<>《》【】（），。；：、！？,;:!?]`;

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

function metadataKey(stat) {
  return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function readDigestCache(path) {
  try {
    const cache = JSON.parse(readFileSync(path, 'utf8'));
    if (cache?.version === 1) return cache;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return {};
}

function saveDigestCache(path, snapshot, rows, index) {
  const digests = Object.create(null);
  for (const row of rows.values()) {
    if (row.digest) digests[row.name] = [row.metadata, row.digest];
  }
  const contents = { version: 1, digests, snapshot, refs: [...index.refs], superseded: [...index.superseded] };
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(contents), { flag: 'wx' });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function inventory(root, scratchDirs, digests) {
  const rows = new Map();
  const frozenManifests = [];
  const visit = (path, name, scratch) => {
    const protectedPath = frozen.test(name);
    if (protectedPath && !/^\.local\/trials\//i.test(name)) return;
    const stat = lstatSync(path, { bigint: true });
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) visit(join(path, entry), name + '/' + entry, scratch);
    } else if (stat.isFile()) {
      if (protectedPath) {
        if (/\.json$/i.test(name)) frozenManifests.push({ path });
        return;
      }
      const metadata = metadataKey(stat);
      const cached = digests?.[name];
      const digest = cached?.[0] === metadata && /^[a-f0-9]{64}$/.test(cached[1]) ? cached[1] : null;
      rows.set(key(name), { name, path, scratch, metadata, digest, size: Number(stat.size), modified: Number(stat.mtimeNs) / 1e6 });
    }
  };
  const local = join(root, '.local');
  if (existsSync(local)) visit(local, '.local', false);
  for (const scratch of scratchDirs) visit(scratch, displayPath(root, scratch), true);
  return { rows, frozenManifests };
}

function contentDigest(row) {
  if (row.digest) return row.digest;
  const digest = createHash('sha256');
  const file = openSync(row.path, 'r');
  try {
    let count;
    while ((count = readSync(file, digestBuffer)) > 0) digest.update(digestBuffer.subarray(0, count));
  } finally { closeSync(file); }
  row.digest = digest.digest('hex');
  return row.digest;
}

// Historical providers wrote paths relative to their trial spec. Resolve the longest
// matching suffix and protect every match when the original base is ambiguous.
function referenceIndex(root, rows) {
  const suffixes = new Map();
  const siblingNames = new Map();
  const receiptPaths = new Map();
  const hashes = new Set();
  const pendingHashes = new Set();
  let longestLocalPath = 0;
  function add(index, token, path) {
    if (!index.has(token)) index.set(token, []);
    index.get(token).push(path);
  }
  for (const path of rows.keys()) {
    const parts = path.split('/');
    add(siblingNames, path.slice(0, path.lastIndexOf('/') + 1), parts.at(-1));
    for (let i = 0; i < parts.length; i++) add(suffixes, parts.slice(i).join('/'), path);
    if (/^\.local\//i.test(path)) longestLocalPath = Math.max(longestLocalPath, path.length);
    if (path.startsWith('.local/receipts/')) {
      const address = receiptFile.exec(parts.at(-1));
      if (address) add(receiptPaths, address[1] ?? address[2], path);
    }
  }
  const refs = new Set();
  // Identical strings have identical reference effects within one base
  // directory. Keep the working set small even when scanning large reports.
  let currentDir;
  let dirPrefix;
  let noteFilenamePattern;
  const scannedValues = new Set();
  const matchedPaths = new Set();
  function seen(cache, value) {
    if (value.length > maxCachedReferenceLength) return false;
    if (cache.has(value)) return true;
    if (cache.size < maxCachedReferences) cache.add(value);
    return false;
  }
  function matchReceiptTokens(text) {
    if (text.length < 36) return;
    for (const [, token] of text.matchAll(receiptToken)) {
      const address = token.toLowerCase();
      if (token.length === 64 && !hashes.has(address)) {
        hashes.add(address);
        pendingHashes.add(address);
      }
      for (const path of receiptPaths.get(address) ?? []) refs.add(path);
    }
  }
  function match(raw, docDir) {
    if (!raw || raw.length > 4096 || seen(matchedPaths, raw)) return;
    if (raw.includes(':')) {
      if (/^data:/i.test(raw)) return;
      if (/^file:\/\//i.test(raw)) {
        try { raw = fileURLToPath(raw); } catch { return; }
      }
      if (/^[a-z][a-z\d+.-]*:\/\//i.test(raw)) return;
    }
    let path = key(raw.trim());
    if (path.includes('?') || path.includes('#')) path = path.replace(/[?#].*$/, '');
    if (path.includes(':')) path = path.replace(/:\d+(?:-\d+)?$/, '');
    if (path.endsWith('/')) path = path.replace(/\/+$/, '');
    if (path.includes('%')) {
      try { path = key(decodeURIComponent(path)); } catch { /* literal filenames can contain % */ }
    }
    if (rows.has(path)) {
      refs.add(path);
      return;
    }
    const local = (isWindows ? path : path.toLowerCase()).lastIndexOf('.local/');
    if (local >= 0) {
      path = posix.normalize(path.slice(local));
      if (rows.has(path)) refs.add(path);
      return;
    }
    if (docDir) {
      if (path && path !== '.' && path !== '..' && !path.includes('/') && !path.includes(':')) {
        const resolved = dirPrefix + path;
        if (rows.has(resolved)) refs.add(resolved);
        return;
      }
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
  function scan(value, docDir, isNote = false) {
    if (typeof value !== 'string') return;
    const source = value.trim();
    if (!source || /^data:/i.test(source)) return;
    if (currentDir !== docDir) {
      currentDir = docDir;
      const base = docDir ? key(displayPath(root, docDir)) : '';
      dirPrefix = base && !base.endsWith('/') ? base + '/' : base;
      noteFilenamePattern = null;
      scannedValues.clear();
      matchedPaths.clear();
    }
    if (isNote && docDir && siblingNames.has(dirPrefix)) {
      if (!noteFilenamePattern) {
        // Prefer a complete name containing spaces over a shorter sibling with the same prefix.
        const names = siblingNames.get(dirPrefix).toSorted((a, b) => b.length - a.length).map(RegExp.escape);
        noteFilenamePattern = new RegExp(`(?:^|${proseDelimiter})(${names.join('|')})(?=\\.?(?:$|${proseDelimiter}))`, 'gu');
      }
      const prose = isWindows ? source.toLowerCase() : source;
      for (const [, filename] of prose.matchAll(noteFilenamePattern)) {
        refs.add(dirPrefix + filename);
      }
    }
    if (seen(scannedValues, source)) return;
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
    if (longestLocalPath && source.includes('.')) {
      for (const marker of source.matchAll(/\.local[/\\]/gi)) {
        const prefix = source.slice(marker.index, marker.index + Math.min(longestLocalPath + 1, 4096));
        // Keep one character after the longest path to verify its ending.
        // Preserve the full window for Unicode case conversion on Windows.
        const window = isWindows && /[^\x00-\x7f]/.test(prefix)
          ? source.slice(marker.index, marker.index + 4096) : prefix;
        const line = window.split(/[\r\n]/, 1)[0];
        for (const ending of line.matchAll(/[\s"'\x60，。；：、,;:.!?()\[\]<>#]|$/gu)) {
          const path = key(line.slice(0, ending.index));
          if (rows.has(path)) refs.add(path);
        }
      }
    }
    if (source.includes('"') || source.includes('\x60') || source.includes('](') ||
        /\.(?:local)?[/\\]/.test(source)) {
      for (const token of source.matchAll(/(?:\x60([^\x60\n]+)\x60|\]\(<?([^)\n>]+)>?\)|"([^"\n]+)"|((?:\.{1,2}[/\\]|\.local[/\\])[^\s'",\x60)\]>]+))/g)) {
        match(token[1] ?? token[2] ?? token[3] ?? token[4], docDir);
      }
    }
    if (source.includes('=')) {
      for (const attr of source.matchAll(/(?:src|href|poster|data-src)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)) {
        match(attr[1] ?? attr[2] ?? attr[3], docDir);
      }
    }
    if (source.includes('(')) {
      for (const url of source.matchAll(/url\(\s*['"]?([^)'"]+)['"]?\s*\)/gi)) match(url[1], docDir);
    }
  }
  function bindContentReferences() {
    if (!pendingHashes.size) return;
    // When the source already identifies the actual file, its SHA verifies that
    // file. A byte-for-byte scratch copy does not acquire a second reference.
    for (const path of refs) {
      pendingHashes.delete(contentDigest(rows.get(path)));
      if (!pendingHashes.size) return;
    }
    for (const [path, row] of rows) {
      if (refs.has(path)) continue;
      if (pendingHashes.has(contentDigest(row))) refs.add(path);
    }
    // References only grow. Every file with these digests is either protected
    // or a copy of a protected file, so transitive scans only bind new hashes.
    pendingHashes.clear();
  }
  return { scan, refs, bindContentReferences, superseded: new Set() };
}

function databaseFiles(path) {
  const files = [];
  for (const suffix of ['', '-wal', '-journal']) {
    const stat = lstatSync(path + suffix, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (!stat.isFile()) throw new Error('SQLite 盘点需要真实账本文件。');
    files.push({
      suffix,
      hasContent: stat.size > 0n,
      fingerprint: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/'),
    });
  }
  return files;
}

function inspectDatabaseSnapshot(path, files, scan) {
  if (!files.some(file => file.suffix === '')) return null;
  const original = JSON.stringify(files);
  const assertCurrent = () => {
    if (JSON.stringify(databaseFiles(path)) !== original) throw new Error('盘点期间 SQLite 有新写入，请按最新引用重新盘点。');
  };
  const inspect = (target, options = {}) => {
    const db = new DatabaseSync(target, options);
    try {
      db.exec('PRAGMA query_only=ON; BEGIN');
      scan(db);
    } finally { db.close(); }
  };
  if (!files.some(file => file.suffix && file.hasContent)) {
    inspect(`${pathToFileURL(path).href}?immutable=1`, { readOnly: true });
    assertCurrent();
    return assertCurrent;
  }

  // A nonempty WAL or rollback journal can hold data needed by the reader.
  // Recover those files in private; opening the original can update its SHM.
  const tempRoot = realpathSync(tmpdir());
  const scratch = mkdtempSync(join(tempRoot, 'selection-prune-'));
  try {
    const snapshot = join(scratch, 'selection.sqlite');
    for (const file of files) copyFileSync(path + file.suffix, snapshot + file.suffix);
    assertCurrent();
    inspect(snapshot);
  } finally {
    const resolved = realpathSync(scratch);
    if (resolved === scratch && dirname(resolved) === tempRoot) rmSync(resolved, { recursive: true });
  }
  return assertCurrent;
}

function referenceDocuments(root, scratchDirs) {
  const documents = [];
  function listDocs(dir) {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, ent.name);
      if (ent.isDirectory() && ent.name !== 'archive') listDocs(path);
      else if (ent.isFile() && /\.(md|json|ya?ml|txt)$/i.test(ent.name)) {
        documents.push({ path });
      }
    }
  }
  if (existsSync(join(root, 'docs'))) listDocs(join(root, 'docs'));
  for (const name of ['AGENTS.md', '.local/state/CANDIDATE-PROGRESS.md', '.local/state/OWNER-OPERATING-NOTES.md']) {
    const path = join(root, name);
    if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) documents.push({ path });
  }
  for (const dir of new Set(scratchDirs.map(dirname))) {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !/(?:final|blueprint|handoff|定稿).*\.md$/i.test(ent.name)) continue;
      documents.push({ path: join(dir, ent.name), handoff: true });
    }
  }
  return documents;
}

// Path resolution depends on the entire inventory. A new file can satisfy an old
// reference even if every document and the database still have the same contents.
function referenceSnapshot(rows, documents, database, scratchDirs) {
  const hash = createHash('sha256');
  const stamp = path => metadataKey(lstatSync(path, { bigint: true }));
  hash.update(JSON.stringify(['reference-scan-v2', stamp(fileURLToPath(import.meta.url)), database, scratchDirs]));
  for (const row of rows.values()) hash.update(JSON.stringify([row.name, row.metadata]));
  for (const { path } of documents) hash.update(JSON.stringify([path, stamp(path)]));
  return hash.digest('hex');
}

function collectReferences(root, index, scratchDirs, documents, databasePath, database) {
  for (const { path, handoff } of documents) {
    const dir = dirname(path);
    let contents = readFileSync(path, 'utf8');
    if (handoff) {
      contents = contents.replace(/^supersedes:[ \t]*(.+?)[ \t]*\r?$/gim, (_, draft) => {
        const previous = resolve(dir, draft.trim().replace(/^['"]|['"]$/g, ''));
        if (scratchDirs.some(scratch => within(scratch, previous))) index.superseded.add(key(displayPath(root, previous)));
        return '';
      });
    }
    index.scan(contents, dir, /\.(?:md|txt)$/i.test(path));
  }
  return inspectDatabaseSnapshot(databasePath, database, db => {
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
      const statement = db.prepare('SELECT * FROM ' + id(name));
      statement.setReadBigInts(true);
      statement.setReturnArrays(true);
      for (const values of statement.iterate()) {
        for (const value of values) {
          if (typeof value === 'string') index.scan(value);
          else if (value instanceof Uint8Array) {
            index.scan(Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8'));
          }
        }
      }
    }
  });
}

function scanLinkedDocument(file, scan) {
  const dir = dirname(file.path);
  const contents = readFileSync(file.path, 'utf8');
  scan(contents, dir, /\.(?:md|txt)$/i.test(file.name));
  const yaml = /\.ya?ml$/i.test(file.name);
  if (!yaml && !/\.txt$/i.test(file.name)) return;
  for (let value of contents.split(/\r?\n/)) {
    if (yaml) {
      // A simple YAML scalar can be a bare filename, with an optional trailing comment.
      value = value.trim().replace(/^-\s+/, '').replace(/^[^:#]+:\s+/, '');
      value = value.replace(/\s+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2');
    }
    scan(value, dir);
  }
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
  const reportByFile = new Map();
  for (const report of reports) {
    for (const file of report.files) reportByFile.set(key(file.name), report);
  }
  const visited = new Set();
  function followDocuments(extensions) {
    for (;;) {
      // Set iteration visits newly linked paths. A cycle never reads the same document twice.
      for (const path of index.refs) {
        if (visited.has(path)) continue;
        const report = reportByFile.get(path);
        if (!report && !extensions.test(path)) continue;
        visited.add(path);
        if (report) for (const sibling of report.files) index.refs.add(key(sibling.name));
        scanLinkedDocument(rows.get(path), index.scan);
      }
      const count = index.refs.size;
      index.bindContentReferences();
      if (index.refs.size === count) break;
    }
  }
  // Finish the original report and JSON closure before adding paths mentioned only in notes.
  followDocuments(/\.json$/i);
  followDocuments(/\.(?:json|md|txt|ya?ml|html)$/i);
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
    const original = rowsBySize.get(row.size)?.find(other => other !== row &&
      (other.name < row.name || !isIntermediateInput(other.name)) && contentDigest(row) === contentDigest(other));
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
  const state = join(local, 'state');
  // Deletion always checks the source bytes and references afresh.
  const cachePath = !apply && lstatSync(state, { throwIfNoEntry: false })?.isDirectory()
    ? join(state, 'prune-digest-cache.json') : null;
  const cache = cachePath ? readDigestCache(cachePath) : {};
  const { rows, frozenManifests } = inventory(root, scratch, cache.digests);
  const documents = [...referenceDocuments(root, scratch), ...frozenManifests];
  const databasePath = join(state, 'selection.sqlite');
  const database = databaseFiles(databasePath);
  const verified = database.some(file => file.suffix === '');
  const snapshot = cachePath ? referenceSnapshot(rows, documents, database, scratch) : null;
  const reuse = snapshot && snapshot === cache.snapshot && Array.isArray(cache.refs) && Array.isArray(cache.superseded);
  let index, assertCurrentDatabase;
  if (reuse) {
    index = { refs: new Set(cache.refs), superseded: new Set(cache.superseded) };
  } else {
    index = referenceIndex(root, rows);
    assertCurrentDatabase = collectReferences(root, index, scratch, documents, databasePath, database);
    reportIndex(rows, index);
  }
  const rowsBySize = new Map();
  for (const row of rows.values()) {
    if (!verified || !/\.json$/i.test(row.name)) continue;
    if (!rowsBySize.has(row.size)) rowsBySize.set(row.size, []);
    rowsBySize.get(row.size).push(row);
  }

  const confirmed = { title: '确认零引用 · 过期废图/一次性脚本/已推翻旧稿', files: [], mb: 0 };
  const uncertain = { title: '拿不准是否有用 · 请主人定夺', files: [], mb: 0 };
  const eligible = new Set();
  for (const [path, row] of rows) {
    if (index.refs.has(path)) continue;
    const reason = verified ? obsoleteReason(row, rowsBySize, index.superseded) : null;
    const group = reason ? confirmed : uncertain;
    group.files.push({ path: row.name, mb: mb(row.size), reason,
      references: verified ? 'SQLite 全列、活动文档与已发布报告零引用' : '缺少 SQLite，无法核实' });
    group.mb += row.size;
    if (apply && verified) eligible.add(path);
  }
  for (const group of [confirmed, uncertain]) group.mb = mb(group.mb);
  if (cachePath && !reuse) saveDigestCache(cachePath, snapshot, rows, index);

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
