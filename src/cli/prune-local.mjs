import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const slash = path => path.replaceAll('\\', '/');
const key = path => slash(path).toLowerCase();
const mb = bytes => Number((bytes / 1_000_000).toFixed(6));
const id = name => '"' + name.replaceAll('"', '""') + '"';
const sha256 = '[a-f0-9]{64}';
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const receiptFile = new RegExp(`^(?:receipt-(${sha256})\\.json|retained-(${uuid})\\..+)$`);
const receiptToken = new RegExp(`(?<![a-z0-9])(?:${sha256}|${uuid})(?![a-z0-9])`, 'gi');
const frozen = /^\.local\/(?:secrets(?:\/|$)|state\/(?:selection\.sqlite[^/]*|candidate-progress\.md|owner-operating-notes\.md)$|trials\/(?:20261118-r57-closure(?:\/|$)|20261116-next-cards\/(?:.*\/)?[^/]*request[^/]*\.json$|20261115-next-cards\/request-recovery\.json$))/i;

function inventory(root) {
  const rows = new Map();
  const visit = path => {
    const name = slash(relative(root, path));
    const stat = lstatSync(path);
    if (frozen.test(name) || stat.isSymbolicLink()) return;
    rows.set(key(name), { name, dir: stat.isDirectory(), size: stat.size, modified: stat.mtimeMs });
    if (stat.isDirectory()) for (const entry of readdirSync(path)) visit(join(path, entry));
  };
  const local = join(root, '.local');
  if (existsSync(local)) visit(local);
  return rows;
}

// Historical providers wrote paths relative to their trial spec. Resolve the longest
// matching suffix and protect every match when the original base is ambiguous.
function referenceIndex(rows) {
  const suffixes = new Map();
  const receiptPaths = new Map();
  function add(index, token, path) {
    if (!index.has(token)) index.set(token, []);
    index.get(token).push(path);
  }
  for (const [path, row] of rows) {
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) add(suffixes, parts.slice(i).join('/'), path);
    if (!row.dir && path.startsWith('.local/receipts/')) {
      const address = receiptFile.exec(parts.at(-1));
      if (address) add(receiptPaths, address[1] ?? address[2], path);
    }
  }
  const refs = new Set();
  function matchReceiptTokens(text) {
    for (const [token] of text.matchAll(receiptToken)) {
      for (const path of receiptPaths.get(token.toLowerCase()) ?? []) refs.add(path);
    }
  }
  function match(raw, docDir) {
    matchReceiptTokens(raw);
    let path = key(raw.trim()).replace(/(?:#[^/]*|:\d+(?:-\d+)?)$/, '').replace(/\/+$/, '');
    if (!path || path.length > 4096) return;
    try { path = decodeURIComponent(path); } catch { /* literal filenames can contain % */ }
    const local = path.lastIndexOf('.local/');
    if (local >= 0) {
      path = key(posix.normalize(path.slice(local)));
      if (rows.has(path)) refs.add(path);
      return;
    }
    if (docDir && rows.has(posix.normalize(docDir + '/' + path))) {
      refs.add(posix.normalize(docDir + '/' + path));
      return;
    }
    path = path.replace(/^(?:\.{1,2}\/)+/, '');
    if (path && suffixes.has(path)) for (const item of suffixes.get(path)) refs.add(item);
  }
  function scan(value, docDir) {
    if (typeof value !== 'string') return;
    const source = value.trim();
    if (source.startsWith('{') || source.startsWith('[')) {
      try {
        const visit = obj => {
          if (Array.isArray(obj)) obj.forEach(visit);
          else if (obj && typeof obj === 'object') {
            for (const [name, nested] of Object.entries(obj)) { match(name, docDir); visit(nested); }
          } else if (typeof obj === 'string') scan(obj, docDir);
        };
        visit(JSON.parse(source));
        return;
      } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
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
  }
  function isReferenced(path) {
    for (let part = path; part !== '.local' && part !== '.'; part = posix.dirname(part)) {
      if (refs.has(part)) return true;
    }
    return false;
  }
  function scanReport(file, dir) {
    const contents = readFileSync(file, 'utf8');
    scan(contents, dir);
    if (receiptPaths.size) matchReceiptTokens(contents);
  }
  return { scan, refs, isReferenced, scanReport };
}

function collectReferences(root, index) {
  const path = join(root, '.local/state/selection.sqlite');
  function readDocs(dir) {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, ent.name);
      if (ent.isDirectory() && ent.name !== 'archive') readDocs(path);
      else if (ent.isFile() && /\.(md|json|ya?ml|txt)$/i.test(ent.name)) {
        index.scan(readFileSync(path, 'utf8'), key(relative(root, dir)));
      }
    }
  }
  if (existsSync(join(root, 'docs'))) readDocs(join(root, 'docs'));
  if (!existsSync(path)) return false;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
      const statement = db.prepare('SELECT * FROM ' + id(name));
      statement.setReadBigInts(true);
      for (const row of statement.iterate()) {
        for (const value of Object.values(row)) index.scan(value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : value);
      }
    }
  } finally { db.close(); }
  return true;
}

export function pruneLocal(rootPath, { apply = false, dryRun = false, allowPaths = [] } = {}) {
  const root = realpathSync(rootPath);
  const local = join(root, '.local');
  if (existsSync(local) && realpathSync(local) !== local) throw new Error('.local 必须是仓库内的真实目录。');
  if (apply && (dryRun || !allowPaths.length)) throw new Error('逐项删除需同时指定 --apply 与 --allow-path。');
  const rows = inventory(root);
  const index = referenceIndex(rows);
  const verified = collectReferences(root, index);
  const reports = [...rows.entries()].filter(([path]) => basename(path) === 'receipt.json' &&
    rows.has(posix.join(posix.dirname(path), 'index.html')) && rows.has(posix.join(posix.dirname(path), 'result.json')));
  // Protect the most recently written report and the most recent recorded delivery.
  // A copied archive can have a new filesystem timestamp despite its older contents.
  let latestWrite = -Infinity, latestDelivery = -Infinity;
  for (const [, row] of reports) {
    latestWrite = Math.max(latestWrite, row.modified);
    try {
      const receipt = JSON.parse(readFileSync(resolve(root, row.name), 'utf8'));
      const recorded = Date.parse(receipt.completed_primary_outputs_at ?? receipt.presented_at ?? receipt.as_of_date);
      row.delivered = Number.isFinite(recorded) ? recorded : null;
      if (row.delivered !== null) latestDelivery = Math.max(latestDelivery, row.delivered);
    } catch {
      // An unreadable triplet still contains possible delivery evidence.
      index.refs.add(posix.dirname(key(row.name)));
    }
  }
  for (const [path, row] of reports) {
    const dir = posix.dirname(path);
    if (row.modified === latestWrite || row.delivered === latestDelivery ||
        ['index.html', 'result.json', 'receipt.json'].some(name => index.refs.has(dir + '/' + name))) index.refs.add(dir);
    if (index.isReferenced(dir)) {
      for (const name of ['result.json', 'receipt.json']) {
        index.scanReport(join(root, rows.get(dir + '/' + name).name), dir);
      }
    }
  }

  const confirmed = { title: '确认零引用 · 已作废建议删', files: [], mb: 0 };
  const uncertain = { title: '拿不准以后有没有用 · 请主人定夺留还是删', files: [], mb: 0 };
  const eligible = new Map();
  for (const [path, row] of rows) {
    if (row.dir || index.isReferenced(path)) continue;
    // Only an empty atomic-write staging file can have no surviving evidence.
    const obsolete = verified && !row.size && /^\..+\.[a-f0-9-]{36}\.tmp$/i.test(basename(path));
    const group = obsolete ? confirmed : uncertain;
    group.files.push({ path: row.name, mb: mb(row.size), references: verified ? 'SQLite 全列与活动文档零引用' : '缺少 SQLite，无法核实' });
    group.mb += row.size;
    if (verified) eligible.set(path, row.name);
  }
  for (const group of [confirmed, uncertain]) group.mb = mb(group.mb);

  const selected = [...new Set(allowPaths.map(p => resolve(root, p)))];
  if (apply) {
    for (const file of selected) {
      const rel = relative(local, file);
      if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) ||
          !eligible.has(key(relative(root, file))) || !lstatSync(file).isFile() || realpathSync(file) !== file) {
        throw new Error('清理项受保护、未完成零引用核验或超出仓库 .local。');
      }
    }
    for (const file of selected) unlinkSync(file);
  }
  return { mode: apply ? 'apply' : 'dry-run', confirmed, uncertain, deleted: apply ? selected.length : 0 };
}
