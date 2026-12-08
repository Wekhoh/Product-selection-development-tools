import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scoreCandidate } from '../src/scoring.mjs';
import { calculateEconomics } from '../src/economics.mjs';
import { loadR59Profile, loadSyntheticBatch } from './helpers/test-fixtures.mjs';
import { STATES as REPORT_STATES } from '../src/report.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const LIVE_SRC = join(REPO_ROOT, 'src');
let liveSourceModules;

// Baseline count of residual r50-r58 dead branches/fallbacks in src/ (cleared to 0 in M2 PR A2).
// Ratchet rule: this ceiling may only decrease (prune dead branches), never increase.
const RESIDUAL_R50_R58_MAX = 0;

// Baseline allowlist of chronicle test files in test/ (cleared to 0 in M3 PR A3).
// Ratchet rule: new issue-*/batch-*/stage*/r59-* files anywhere under test/ are forbidden.
const CHRONICLE_TEST_ALLOWLIST = new Set();

// Shared utility declarations belong in their canonical modules; no duplicate declarations are grandfathered.
const DUPLICATE_UTIL_ALLOWLIST = new Set();

// Per-file ceiling of duplicate email redaction regexes in src/ outside src/contracts.mjs: 0 allowed.
const DUPLICATE_EMAIL_REGEX_ALLOWLIST = Object.freeze({});

const R1_GOVERNANCE_FILES = Object.freeze([
  'AGENTS.md',
  'docs/DEVELOPMENT.md',
  'docs/SPEC.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
  'docs/API-MIGRATION.md',
]);

// Frozen SHA-256 + byte-length manifest of all 22 files under docs/archive/ (PR #40 merged main).
// Embedded directly so immutability is enforced even under shallow CI checkouts (fetch-depth: 1).
const FROZEN_ARCHIVE_MANIFEST = Object.freeze({
  'DECISIONS.md': Object.freeze({
    bytes: 215614,
    sha256: '253b93678c10747c45b92ce92e0041dd028964c213fd51587563c16ebb784960',
  }),
  'MIGRATION.md': Object.freeze({
    bytes: 3018,
    sha256: '00c337a824885801bba71114b4a65dd5741faad2cb94b061f2d9d5e50e1547a1',
  }),
  'PRODUCT.md': Object.freeze({
    bytes: 98156,
    sha256: '3a238705d242881f1c96d6e7e9beb34182b83f59494596a0860cf6f819449a4c',
  }),
  'api/EVIDENCE-REVIEW-CONTRACT.draft.md': Object.freeze({
    bytes: 20776,
    sha256: 'd5099b08b850cea9633765acda1d2ad40012548b007aed22e2aeb22de6e95eb9',
  }),
  'api/OFFICIAL-OPENAI-OPTIONS.2026-11-14.md': Object.freeze({
    bytes: 13722,
    sha256: 'e69aad72b1a8d1fb33694b9c848ca066d5b819aa8da1c90fdc75cbeabd6b04f5',
  }),
  'design/COMPETITION.draft.md': Object.freeze({
    bytes: 13679,
    sha256: 'c99a56de6314cd40563cd9d2a979503f25649be805312a060c2770bd5ba7b72e',
  }),
  'design/DEMAND.draft.md': Object.freeze({
    bytes: 9808,
    sha256: '2a820bce0a030e397ca50082b0b844ae6d72086b4918bb87fb3bf325ff90ed4e',
  }),
  'design/FIRST-RELEASE.draft.md': Object.freeze({
    bytes: 76512,
    sha256: '28422ca12e701eb8795741d1d23855c9a33d4442b01bbba714fc6c215be961f7',
  }),
  'design/PROFITABILITY.draft.md': Object.freeze({
    bytes: 56922,
    sha256: '2e79be3e0aeeafe0229f3ee00fcf8dff09fe1bf54715ba2b0c512716d06eebe7',
  }),
  'design/Q31-NORMAL-NEWCOMER.draft.md': Object.freeze({
    bytes: 143158,
    sha256: '93dd41ccc94d2014974f6dd0e223e7fe852a163ca5c51e2072d8b1571de6bb4f',
  }),
  'design/SUGGESTED-BID.draft.md': Object.freeze({
    bytes: 11471,
    sha256: '2c54dd0dd294f92a9009e033481cb9d270a7c3abb057dc6132ede72c3ad93cf1',
  }),
  'design/TRIAL-INPUT.md': Object.freeze({
    bytes: 40650,
    sha256: '35bd58f272ec4cf87db84ea9216e68dd532134cbbb99eca2e1dd7596b6c1fe28',
  }),
  'design/reference-profile.r58.archived.json': Object.freeze({
    bytes: 100134,
    sha256: '801192a2840288fe016935a0cff089887c2c793327724fbb587ff62ae8d3ceef',
  }),
  'research/20261113-1688-mcp-cli-research.zh-CN.md': Object.freeze({
    bytes: 11581,
    sha256: '73f7927a4f1a6673ece76f6da0763eabafb0410bf1db21d2bb3c2771d72056f9',
  }),
  'research/20261114-discovery-methods-reuse.md': Object.freeze({
    bytes: 7090,
    sha256: '4e7c7cde07e329a28db452af325bc92f287985567f8321832f6e47b77fa4306c',
  }),
  'research/20261114-discovery-opportunity-brainstorm.md': Object.freeze({
    bytes: 17115,
    sha256: 'ca4191976b7a8a8ef745637a357fdd4afd942095506e3e9e1d235a23ce8fcfca',
  }),
  'research/newcomer-brand-support-evidence-20261111.md': Object.freeze({
    bytes: 46276,
    sha256: '4e1c8e63b6a05f7a89290036a8e00c3d72b7b93ef0358450128b2ed7d75cca91',
  }),
  'research/reuse-and-workbench-20261111.md': Object.freeze({
    bytes: 24196,
    sha256: '647791088c1ca4dbae69041554d1474b236927544db048954ec202befec663e0',
  }),
  'research/us-fba-fee-basis-20261114.md': Object.freeze({
    bytes: 17169,
    sha256: '54c37a74abc10c914c3086794f982e59bb306abde9c409edc18bd9a96f55d9fe',
  }),
  'reviews/20261113-scoring-overlap.md': Object.freeze({
    bytes: 18055,
    sha256: 'af8f1c5964ae558ce3211487d340510365d2f2ccdf8bfb5d59a1de23fe1e6944',
  }),
  'reviews/20261113-scoring-pretrial.md': Object.freeze({
    bytes: 14566,
    sha256: 'c5d8831f2cad9f28f516967bd811c6f547f8a1ce2d57c7216127fc3cf6ef6df2',
  }),
  'reviews/design-continuity-20261111.md': Object.freeze({
    bytes: 5097,
    sha256: '70e5d82290dd3f9bee2aefca292b989fa1385c2717d5d8ab0bd8582d3d6d6b43',
  }),
});

function walkFiles(dir, predicate = () => true) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const out = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, predicate));
    } else if (entry.isFile() && predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function toPosixRel(rootDir, filePath) {
  return relative(rootDir, filePath).replace(/\\/g, '/');
}

function stripSingleAndDoubleStrings(line) {
  return line
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

function scanResidualR50ToR58(srcDir) {
  const hits = [];
  for (const file of sourceModules(srcDir)) {
    const rel = file.relativePath;
    const lines = file.source.split(/\r?\n/);
    let inBlockComment = false;
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (inBlockComment) {
        if (trimmed.includes('*/')) inBlockComment = false;
        continue;
      }
      if (!trimmed || trimmed.startsWith('//')) continue;
      if (trimmed.startsWith('/*')) {
        if (!trimmed.includes('*/')) inBlockComment = true;
        continue;
      }
      if (trimmed.startsWith('*')) continue;

      // Preserve SQLite schema >= 50 / < 50 backwards-compatibility checks in store.mjs
      if (rel === 'store.mjs' && /(?:CHECK\(profile_revision\s*>=\s*50\)|ev\.profile_revision\s*<\s*50)/.test(trimmed)) {
        continue;
      }

      const code = stripSingleAndDoubleStrings(trimmed);

      const hasR50To58ComparisonOrDefault =
        /(?:\b(?:rev|revision|profileRevision|profile_revision|effectiveRev|pbRev|preRev|effPreRev|specRev|g1aProfileRev|g1bProfileRev)\b(?:\s*\?\?\s*\d+)?\)?\s*(?:[<>]=?|[!=]==?)\s*5[0-8]\b|\b(?:profile_revision|profileRevision|revision|rev)\s*\?\?\s*5[0-8]\b|\bisR5[0-8]\s*=\s*false\b)/.test(code);

      const hasLt59Check =
        /(?:\b(?:rev|revision|profileRevision|profile_revision|effectiveRev|pbRev|preRev|effPreRev|specRev|g1aProfileRev|g1bProfileRev)\b(?:\s*\?\?\s*59)?\)?\s*<\s*59\b|\bprofile\.revision\b(?:\s*\?\?\s*59)?\)?\s*<\s*59\b)/.test(code);

      let matched = hasR50To58ComparisonOrDefault;
      if (!matched && hasLt59Check) {
        // Legitimate retirement validation guards throw an Error within the next few lines
        const lookahead = lines.slice(i, Math.min(lines.length, i + 7)).join('\n');
        const isThrowingGuard = /\bthrow\s+new\s+[A-Za-z0-9_]*Error\b/.test(lookahead);
        if (!isThrowingGuard) matched = true;
      }

      if (matched) {
        hits.push({ file: rel, line: i + 1, text: trimmed });
      }
    }
  }
  return hits;
}

function assertResidualR50ToR58Ratchet(srcDir, maxAllowed = RESIDUAL_R50_R58_MAX) {
  const hits = scanResidualR50ToR58(srcDir);
  assert.ok(
    hits.length <= maxAllowed,
    `src/ residual r50-r58 dead-branch count ${hits.length} exceeds ratchet ceiling ${maxAllowed}:\n` +
      hits.map(h => `  - ${h.file}:${h.line}: ${h.text}`).join('\n'),
  );
  return hits;
}

function stripFencedCodeBlocks(markdown) {
  const lines = markdown.split(/\r?\n/);
  const out = [];
  let fenceChar = null;
  let fenceLen = 0;
  for (const line of lines) {
    const trimmed = line.trimStart();
    const m = /^(`{3,}|~{3,})/.exec(trimmed);
    if (m) {
      const ch = m[1][0];
      const len = m[1].length;
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = len;
        out.push('');
        continue;
      }
      if (ch === fenceChar && len >= fenceLen && trimmed.slice(len).trim() === '') {
        fenceChar = null;
        fenceLen = 0;
        out.push('');
        continue;
      }
    }
    out.push(fenceChar ? '' : line);
  }
  return out.join('\n');
}

function scanBrokenRelativeMdLinksForFiles(mdFiles, baseRoot) {
  const broken = [];
  let checkedCount = 0;
  const inlineLinkRe = /\[([^\]]+)\]\(([^)\n]+)\)/g;
  for (const mdFile of mdFiles) {
    const raw = readFileSync(mdFile, 'utf8');
    const cleaned = stripFencedCodeBlocks(raw).replace(/`[^`\n]+`/g, '');
    let match;
    while ((match = inlineLinkRe.exec(cleaned)) !== null) {
      const rawTarget = match[2].replace(/\s+"[^"]*"$/, '').trim();
      if (!rawTarget || /^(?:https?:\/\/|mailto:|file:\/\/|#)/i.test(rawTarget)) continue;
      const hashIdx = rawTarget.indexOf('#');
      const withoutHash = hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget;
      const queryIdx = withoutHash.indexOf('?');
      const filePart = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
      if (!filePart.toLowerCase().endsWith('.md')) continue;
      checkedCount++;
      const resolved = resolve(dirname(mdFile), filePart);
      if (!existsSync(resolved) || !statSync(resolved).isFile()) {
        broken.push({
          from: toPosixRel(baseRoot, mdFile),
          target: rawTarget,
        });
      }
    }
  }
  return { mdFilesCount: mdFiles.length, checkedCount, broken };
}

function scanBrokenRelativeMdLinks(docsDir) {
  const mdFiles = walkFiles(docsDir, (_, name) => name.endsWith('.md'));
  return scanBrokenRelativeMdLinksForFiles(mdFiles, docsDir);
}

function assertNoBrokenRelativeMdLinks(docsDir) {
  const result = scanBrokenRelativeMdLinks(docsDir);
  assert.deepEqual(
    result.broken,
    [],
    `Broken relative .md links under docs/: ${result.broken.map(b => `${b.from} -> ${b.target}`).join('; ')}`,
  );
  return result;
}

function assertNoBrokenRelativeMdLinksInFiles(mdFiles, baseRoot) {
  const result = scanBrokenRelativeMdLinksForFiles(mdFiles, baseRoot);
  assert.deepEqual(
    result.broken,
    [],
    `Broken relative .md links in root docs: ${result.broken.map(b => `${b.from} -> ${b.target}`).join('; ')}`,
  );
  return result;
}

function verifyFrozenArchive(archiveDir, manifest = FROZEN_ARCHIVE_MANIFEST) {
  const actualFiles = walkFiles(archiveDir);
  const actualByRel = new Map();
  for (const file of actualFiles) {
    const rel = toPosixRel(archiveDir, file);
    const buf = readFileSync(file);
    actualByRel.set(rel, {
      bytes: buf.length,
      sha256: createHash('sha256').update(buf).digest('hex'),
    });
  }

  const unexpected = [];
  const missing = [];
  const modified = [];

  for (const rel of actualByRel.keys()) {
    if (!(rel in manifest)) unexpected.push(rel);
  }
  for (const [rel, expected] of Object.entries(manifest)) {
    const actual = actualByRel.get(rel);
    if (!actual) {
      missing.push(rel);
      continue;
    }
    if (actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256) {
      modified.push({ rel, expected, actual });
    }
  }

  assert.deepEqual(unexpected, [], `Unexpected new file(s) added to frozen archive: ${unexpected.join(', ')}`);
  assert.deepEqual(missing, [], `Frozen archive file(s) missing: ${missing.join(', ')}`);
  assert.deepEqual(
    modified,
    [],
    `Frozen archive file(s) modified or appended: ${modified.map(m => `${m.rel} (${m.actual.bytes}B != ${m.expected.bytes}B)`).join(', ')}`,
  );
  return actualByRel.size;
}

test('hygiene rule 1 (live): src/ residual r50-r58 dead-branch count stays at or below ratchet ceiling without false-positiving on <59 guards, store compat, or domain constants', () => {
  const hits = assertResidualR50ToR58Ratchet(LIVE_SRC, RESIDUAL_R50_R58_MAX);
  assert.equal(hits.length, RESIDUAL_R50_R58_MAX);
});

test('hygiene rule 1 (negative & boundary): synthetic r50-r58 fallback fails while <59 throwing guard, store.mjs >=50 compat, and unrelated 50..58 constants pass', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hygiene-r1-'));
  try {
    writeFileSync(
      join(dir, 'store.mjs'),
      [
        'const ddl = "CHECK(profile_revision >= 50)";',
        'if (!Number.isInteger(ev.profile_revision) || ev.profile_revision < 50) throw new TypeError("compat");',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(dir, 'clean.mjs'),
      [
        '// if (revision <= 58) return legacy;',
        '/* if (profileRevision >= 57) {} */',
        'export function validateRevision(revision) {',
        '  if (revision < 59) {',
        '    throw new RangeError("r50-r58 retired");',
        '  }',
        '  return revision;',
        '}',
        'export function unrelatedConstants(status, badgeNum, timeoutMs, maxEvaluatedPrice) {',
        '  return status >= 500 || badgeNum >= 50 || timeoutMs >= 50 || maxEvaluatedPrice >= 50.00;',
        '}',
      ].join('\n'),
      'utf8',
    );

    // Boundary: legitimate throwing < 59 guard + store.mjs compat + unrelated 50..58 constants -> 0 hits
    assert.equal(assertResidualR50ToR58Ratchet(dir, 0).length, 0);

    // Negative 1: adding a synthetic if (revision <= 58) fallback triggers ratchet failure
    writeFileSync(
      join(dir, 'legacy-fallback.mjs'),
      'export function legacyBranch(revision) { if (revision <= 58) return 1; return 2; }\n',
      'utf8',
    );
    assert.throws(
      () => assertResidualR50ToR58Ratchet(dir, 0),
      /exceeds ratchet ceiling 0/,
    );

    // Negative 2: non-throwing < 59 branch also triggers ratchet failure
    rmSync(join(dir, 'legacy-fallback.mjs'));
    writeFileSync(
      join(dir, 'silent-lt59.mjs'),
      'export function silentBranch(revision) { if (revision < 59) return null; return 59; }\n',
      'utf8',
    );
    assert.throws(
      () => assertResidualR50ToR58Ratchet(dir, 0),
      /exceeds ratchet ceiling 0/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hygiene rule 2 (live): docs/ contains zero broken relative .md links', () => {
  const res = assertNoBrokenRelativeMdLinks(join(REPO_ROOT, 'docs'));
  assert.ok(res.mdFilesCount >= 30);
  assert.ok(res.checkedCount >= 150);
});

test('hygiene rule 2 (negative & boundary): catches broken relative .md link while accepting .md#section and skipping URLs, mailto, and fenced code blocks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hygiene-r2-'));
  try {
    mkdirSync(join(dir, 'sub'), { recursive: true });
    writeFileSync(join(dir, 'sub', 'target.md'), '# Section One\n', 'utf8');
    writeFileSync(
      join(dir, 'index.md'),
      [
        '# Index',
        '',
        '- Valid anchor link: [Target](sub/target.md#section-one)',
        '- External URL: [OpenAI](https://example.com/missing.md)',
        '- Mailto: [Owner](mailto:owner@example.com)',
        '- Same-file anchor: [Top](#index)',
        '- Inline code: `[ignored](no-such-inline.md)`',
        '',
        '```markdown',
        '[Ignored fenced](no-such-fenced.md)',
        '```',
      ].join('\n'),
      'utf8',
    );

    const ok = assertNoBrokenRelativeMdLinks(dir);
    assert.equal(ok.checkedCount, 1);

    writeFileSync(
      join(dir, 'broken.md'),
      'See [Missing](sub/does-not-exist.md#intro) for details.\n',
      'utf8',
    );
    assert.throws(
      () => assertNoBrokenRelativeMdLinks(dir),
      /Broken relative \.md links under docs\/: broken\.md -> sub\/does-not-exist\.md#intro/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hygiene rule 3 (live): docs/archive/ matches exact 22-file frozen SHA-256 and byte-length manifest', () => {
  const count = verifyFrozenArchive(join(REPO_ROOT, 'docs', 'archive'));
  assert.equal(count, 22);
});

test('hygiene rule 3 (negative & boundary): appending body text or adding an unexpected file to frozen archive fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hygiene-r3-'));
  try {
    mkdirSync(join(dir, 'sub'), { recursive: true });
    const aBuf = Buffer.from('# Frozen Doc A\n\nBody.\n', 'utf8');
    const bBuf = Buffer.from('# Frozen Doc B\n', 'utf8');
    writeFileSync(join(dir, 'A.md'), aBuf);
    writeFileSync(join(dir, 'sub', 'B.md'), bBuf);

    const manifest = {
      'A.md': { bytes: aBuf.length, sha256: createHash('sha256').update(aBuf).digest('hex') },
      'sub/B.md': { bytes: bBuf.length, sha256: createHash('sha256').update(bBuf).digest('hex') },
    };

    assert.equal(verifyFrozenArchive(dir, manifest), 2);

    // Negative 1: appending body text fails
    writeFileSync(join(dir, 'A.md'), Buffer.concat([aBuf, Buffer.from('\nAppended line\n', 'utf8')]));
    assert.throws(
      () => verifyFrozenArchive(dir, manifest),
      /Frozen archive file\(s\) modified or appended: A\.md/,
    );

    // Restore A.md, then Negative 2: adding an unexpected new file fails
    writeFileSync(join(dir, 'A.md'), aBuf);
    writeFileSync(join(dir, 'unexpected.md'), 'new file\n', 'utf8');
    assert.throws(
      () => verifyFrozenArchive(dir, manifest),
      /Unexpected new file\(s\) added to frozen archive: unexpected\.md/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Rule 2 extension: root README.md, AGENTS.md, GLOSSARY.md relative .md link check ---

test('hygiene rule 2b (live): root README.md, AGENTS.md, and GLOSSARY.md contain zero broken relative .md links', () => {
  const rootFiles = ['README.md', 'AGENTS.md', 'GLOSSARY.md'].map(f => join(REPO_ROOT, f));
  const res = assertNoBrokenRelativeMdLinksInFiles(rootFiles, REPO_ROOT);
  assert.equal(res.mdFilesCount, 3);
  assert.ok(res.checkedCount >= 20);
});

test('hygiene rule 2b (negative & boundary): catches broken relative .md links in root docs without false-positiving on valid links', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hygiene-r2b-'));
  try {
    mkdirSync(join(dir, 'docs'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'SPEC.md'), '# Spec\n', 'utf8');
    const readme = join(dir, 'README.md');
    const agents = join(dir, 'AGENTS.md');
    const glossary = join(dir, 'GLOSSARY.md');
    writeFileSync(readme, 'See [Spec](docs/SPEC.md#top) and [Site](https://example.com/a.md).\n', 'utf8');
    writeFileSync(agents, 'Read [Glossary](GLOSSARY.md).\n', 'utf8');
    writeFileSync(glossary, '# Glossary\n', 'utf8');

    const ok = assertNoBrokenRelativeMdLinksInFiles([readme, agents, glossary], dir);
    assert.equal(ok.checkedCount, 2);

    writeFileSync(agents, 'Broken [Missing](docs/NOPE.md).\n', 'utf8');
    assert.throws(
      () => assertNoBrokenRelativeMdLinksInFiles([readme, agents, glossary], dir),
      /Broken relative \.md links in root docs: AGENTS\.md -> docs\/NOPE\.md/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Rule 4: Chronicle test anti-fragmentation ratchet ---

const CHRONICLE_TEST_NAME_RE = /^(?:issue-|batch-|stage|r59-).*\.test\.mjs$/i;

function assertChronicleTestAllowlist(testDir, allowlist = CHRONICLE_TEST_ALLOWLIST) {
  const matching = walkFiles(testDir, (_, name) => CHRONICLE_TEST_NAME_RE.test(name))
    .map(f => toPosixRel(testDir, f))
    .sort();
  const matchingSet = new Set(matching);

  const unexpected = matching.filter(name => !allowlist.has(name));
  const stale = [...allowlist].filter(name => !matchingSet.has(name)).sort();

  assert.deepEqual(
    unexpected,
    [],
    `Unexpected new chronicle test file(s) detected (consolidate into domain test files instead): ${unexpected.join(', ')}`,
  );
  assert.deepEqual(
    stale,
    [],
    `Stale entry(ies) in CHRONICLE_TEST_ALLOWLIST (remove retired files to ratchet debt down): ${stale.join(', ')}`,
  );
  return matching.length;
}

test('hygiene rule 4 (live): test/ contains 0 allowlisted chronicle test files', () => {
  const count = assertChronicleTestAllowlist(join(REPO_ROOT, 'test'));
  assert.equal(count, 0);
});

test('hygiene rule 4 (negative & boundary): forbids new issue-/batch-/stage/r59- test files (including nested) and catches stale allowlist entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hygiene-r4-'));
  try {
    writeFileSync(join(dir, 'scoring.test.mjs'), '// domain test\n', 'utf8');
    writeFileSync(join(dir, 'issue-5-carton-weight-headhaul.test.mjs'), '// allowlisted\n', 'utf8');
    const allowlist = new Set(['issue-5-carton-weight-headhaul.test.mjs']);

    assert.equal(assertChronicleTestAllowlist(dir, allowlist), 1);

    for (const badName of ['issue-99-new.test.mjs', 'batch-b1-new.test.mjs', 'stage6-new.test.mjs', 'r59-extra.test.mjs']) {
      const badPath = join(dir, badName);
      writeFileSync(badPath, '// fragmented test\n', 'utf8');
      assert.throws(
        () => assertChronicleTestAllowlist(dir, allowlist),
        new RegExp(`Unexpected new chronicle test file\\(s\\) detected.*${badName.replace('.', '\\.')}`),
      );
      rmSync(badPath);
    }

    mkdirSync(join(dir, 'sub'), { recursive: true });
    const nestedBadPath = join(dir, 'sub', 'issue-99-new.test.mjs');
    writeFileSync(nestedBadPath, '// nested fragmented test\n', 'utf8');
    assert.throws(
      () => assertChronicleTestAllowlist(dir, allowlist),
      /Unexpected new chronicle test file\(s\) detected.*sub\/issue-99-new\.test\.mjs/,
    );
    rmSync(nestedBadPath);

    rmSync(join(dir, 'issue-5-carton-weight-headhaul.test.mjs'));
    assert.throws(
      () => assertChronicleTestAllowlist(dir, allowlist),
      /Stale entry\(ies\) in CHRONICLE_TEST_ALLOWLIST.*issue-5-carton-weight-headhaul\.test\.mjs/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Rule 5: Duplicate utility definitions & email regex ratchets in src/ ---

const DUPLICATE_UTIL_DECL_RE =
  /\b(?:function|const|let|var)\s+(isPlainObject|assertPlainObject|assertNonemptyString|deepFreeze|generatePiiSafeUuid|canonicalJson|sha256Hex|gcdBig|validIsoWindow|monthsInIsoWindow)\b/g;

const MATH_AND_DATE_HOMES = {
  gcdBig: 'utils/rational.mjs',
  validIsoWindow: 'utils/dates.mjs',
  monthsInIsoWindow: 'utils/dates.mjs',
};

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'delete', 'void', 'await', 'yield', 'else',
]);
const EMAIL_REGEX_BODY_RE = /(?:\[[^\]]*\]|[^\s@])+\+?@[^\r\n]*\\\./;

function scanJsLexical(source) {
  let codeWithoutCommentsOrStrings = '';
  const regexLiterals = [];
  let i = 0;
  let line = 1;
  let prevSig = '';
  let prevWord = '';
  let prevIsPostfix = false;
  const templateBraceStack = [];
  const n = source.length;

  const scanTemplateSegment = () => {
    while (i < n) {
      const tc = source[i];
      if (tc === '\\') {
        if (source[i + 1] === '\n') {
          codeWithoutCommentsOrStrings += '\n';
          line++;
        }
        i += 2;
        continue;
      }
      if (tc === '`') {
        i++;
        codeWithoutCommentsOrStrings += '`';
        prevSig = '`';
        prevWord = '';
        prevIsPostfix = false;
        return;
      }
      if (tc === '$' && source[i + 1] === '{') {
        i += 2;
        codeWithoutCommentsOrStrings += ' ';
        templateBraceStack.push(0);
        prevSig = '{';
        prevWord = '';
        prevIsPostfix = false;
        return;
      }
      if (tc === '\n') {
        codeWithoutCommentsOrStrings += '\n';
        line++;
      }
      i++;
    }
  };

  while (i < n) {
    const ch = source[i];
    if (ch === '\n') {
      codeWithoutCommentsOrStrings += '\n';
      line++;
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      codeWithoutCommentsOrStrings += ch;
      i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') {
          codeWithoutCommentsOrStrings += '\n';
          line++;
        }
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const q = ch;
      codeWithoutCommentsOrStrings += q;
      i++;
      while (i < n && source[i] !== q) {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') {
            codeWithoutCommentsOrStrings += '\n';
            line++;
          }
          i += 2;
        } else {
          if (source[i] === '\n') {
            codeWithoutCommentsOrStrings += '\n';
            line++;
          }
          i++;
        }
      }
      if (i < n) i++;
      codeWithoutCommentsOrStrings += q;
      prevSig = q;
      prevWord = '';
      prevIsPostfix = false;
      continue;
    }
    if (ch === '`') {
      codeWithoutCommentsOrStrings += '`';
      i++;
      scanTemplateSegment();
      continue;
    }
    if (
      ch === '/' &&
      !prevIsPostfix &&
      (!prevSig || '=(,[!&|?:;{}~^+-*%<>!'.includes(prevSig) || REGEX_PREV_KEYWORDS.has(prevWord))
    ) {
      const startLine = line;
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n && source[j] !== '\n' && source[j] !== '\r') {
        const c = source[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { closed = true; break; }
        j++;
      }
      if (closed && j > i + 1) {
        const body = source.slice(i + 1, j);
        regexLiterals.push({ line: startLine, body });
        codeWithoutCommentsOrStrings += '//';
        i = j + 1;
        while (i < n && /[gimsuvy]/.test(source[i])) i++;
        prevSig = '/';
        prevWord = '';
        prevIsPostfix = false;
        continue;
      }
    }
    if ((ch === '+' || ch === '-') && source[i + 1] === ch) {
      const isOperandBefore = Boolean(
        prevSig &&
        !'=(,[!&|?:;{}~^+-*%<>!'.includes(prevSig) &&
        !REGEX_PREV_KEYWORDS.has(prevWord),
      );
      codeWithoutCommentsOrStrings += source.slice(i, i + 2);
      prevSig = ch;
      prevWord = '';
      prevIsPostfix = isOperandBefore;
      i += 2;
      continue;
    }
    if (ch === '{' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] += 1;
    } else if (ch === '}' && templateBraceStack.length > 0) {
      const depth = templateBraceStack[templateBraceStack.length - 1];
      if (depth === 0) {
        templateBraceStack.pop();
        codeWithoutCommentsOrStrings += ' ';
        i++;
        scanTemplateSegment();
        continue;
      }
      templateBraceStack[templateBraceStack.length - 1] = depth - 1;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let k = i;
      while (k < n && /[A-Za-z0-9_$]/.test(source[k])) k++;
      prevWord = source.slice(i, k);
      codeWithoutCommentsOrStrings += prevWord;
      prevSig = source[k - 1];
      prevIsPostfix = false;
      i = k;
      continue;
    }
    codeWithoutCommentsOrStrings += ch;
    prevSig = ch;
    prevWord = '';
    prevIsPostfix = false;
    i++;
  }
  return { codeWithoutCommentsOrStrings, regexLiterals };
}

function sourceModules(srcDir) {
  // Live rules inspect the same tree. Negative fixtures keep reading afresh
  // because their cases add and remove source files.
  if (srcDir === LIVE_SRC && liveSourceModules) return liveSourceModules;
  const modules = walkFiles(srcDir, (_, name) => name.endsWith('.mjs')).map(file => {
    const source = readFileSync(file, 'utf8');
    let lexical;
    return {
      absolutePath: file,
      relativePath: toPosixRel(srcDir, file),
      source,
      get lexical() {
        return lexical ??= scanJsLexical(source);
      },
    };
  });
  if (srcDir === LIVE_SRC) liveSourceModules = modules;
  return modules;
}

function scanDuplicateUtils(srcDir) {
  const pairs = [];
  for (const file of sourceModules(srcDir)) {
    const { relativePath: rel, lexical: { codeWithoutCommentsOrStrings } } = file;
    for (const match of codeWithoutCommentsOrStrings.matchAll(DUPLICATE_UTIL_DECL_RE)) {
      const symbol = match[1];
      const canonicalHome = MATH_AND_DATE_HOMES[symbol];
      if (rel.startsWith('utils/') && (!canonicalHome || rel === canonicalHome)) continue;
      if (rel === 'contracts.mjs' && symbol === 'assertNonemptyString') continue;
      pairs.push(`${rel}:${symbol}`);
    }
  }
  return pairs.sort();
}

function assertDuplicateUtilsRatchet(srcDir, allowlist = DUPLICATE_UTIL_ALLOWLIST) {
  const found = scanDuplicateUtils(srcDir);
  const foundSet = new Set(found);
  const unexpected = found.filter(pair => !allowlist.has(pair));
  const stale = [...allowlist].filter(pair => !foundSet.has(pair)).sort();

  assert.deepEqual(
    unexpected,
    [],
    `Unexpected duplicate utility declaration(s) outside their canonical modules: ${unexpected.join(', ')}`,
  );
  assert.deepEqual(
    stale,
    [],
    `Stale entry(ies) in DUPLICATE_UTIL_ALLOWLIST (remove consolidated entries to ratchet debt down): ${stale.join(', ')}`,
  );
  return found;
}

function scanDuplicateEmailRegexes(srcDir) {
  const counts = {};
  const hits = [];
  for (const file of sourceModules(srcDir)) {
    const rel = file.relativePath;
    if (rel === 'contracts.mjs') continue;
    const { regexLiterals } = file.lexical;
    for (const r of regexLiterals) {
      if (EMAIL_REGEX_BODY_RE.test(r.body)) {
        counts[rel] = (counts[rel] ?? 0) + 1;
        hits.push({ file: rel, line: r.line, body: r.body });
      }
    }
  }
  return { counts, hits };
}

function assertDuplicateEmailRegexesRatchet(srcDir, allowlist = DUPLICATE_EMAIL_REGEX_ALLOWLIST) {
  const { counts, hits } = scanDuplicateEmailRegexes(srcDir);
  const violations = [];
  for (const [file, actualCount] of Object.entries(counts)) {
    const allowed = allowlist[file] ?? 0;
    if (actualCount > allowed) {
      violations.push(`${file}: ${actualCount} > allowed ${allowed}`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Unexpected duplicate email regex(es) outside src/contracts.mjs (use canonical redaction helper): ${violations.join('; ')}`,
  );
  const stale = [];
  for (const [file, allowed] of Object.entries(allowlist)) {
    const actual = counts[file] ?? 0;
    if (!Number.isInteger(allowed) || allowed <= 0 || actual < allowed) {
      stale.push(`${file}: actual ${actual} vs allowlist ${allowed}`);
    }
  }
  assert.deepEqual(
    stale,
    [],
    `Stale entry(ies) in DUPLICATE_EMAIL_REGEX_ALLOWLIST (remove or tighten allowlist): ${stale.join(', ')}`,
  );
  return { counts, hits };
}

test('hygiene rule 5 (live): zero duplicate utility definitions or email regexes remain outside canonical modules', () => {
  const utilsFound = assertDuplicateUtilsRatchet(LIVE_SRC);
  assert.equal(utilsFound.length, 0);

  const emailRes = assertDuplicateEmailRegexesRatchet(LIVE_SRC);
  assert.equal(emailRes.hits.length, 0);
});

test('hygiene rule 5 (negative & boundary): catches new duplicate utils and email regexes while ignoring canonical homes, comments, SAFE_API_BASE_URL_RE, and NEAR_30_DAYS', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hygiene-r5-'));
  try {
    mkdirSync(join(dir, 'utils'), { recursive: true });
    writeFileSync(
      join(dir, 'utils', 'objects.mjs'),
      'export function isPlainObject(v) { return Boolean(v); }\nexport function deepFreeze(v) { return v; }\n',
      'utf8',
    );
    writeFileSync(
      join(dir, 'contracts.mjs'),
      'export function assertNonemptyString(v) { return v; }\nexport const EMAIL_RE = /\\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}\\b/gi;\n',
      'utf8',
    );
    writeFileSync(
      join(dir, 'clean.mjs'),
      [
        '// function isPlainObject() {}',
        'const SAFE_API_BASE_URL_RE = /^https?:\\/\\/[A-Za-z0-9._:\\-[\\]]{1,255}(?:\\/[A-Za-z0-9._~:@!$&\'()*+,;=-]+)*$/i;',
        'const NEAR_30 = /^NEAR_30_DAYS(?:@\\d{4}-\\d{2}-\\d{2})?$/i;',
        'const str = "function assertPlainObject() {} foo@bar.com";',
        'export function ok(a, b) { return a++ / b + a-- / b; }',
      ].join('\n'),
      'utf8',
    );

    assert.equal(assertDuplicateUtilsRatchet(dir, new Set()).length, 0);
    assert.equal(assertDuplicateEmailRegexesRatchet(dir, {}).hits.length, 0);

    // Boundary: postfix ++ / -- before / must NOT open a regex literal and hide subsequent declarations
    const postfixFile = join(dir, 'postfix-div.mjs');
    writeFileSync(
      postfixFile,
      'export function div(a, b) { const q = a++ / b; const r = a-- / b; function isPlainObject(v) { return !!v; } return [q, r, isPlainObject]; }\n',
      'utf8',
    );
    assert.throws(
      () => assertDuplicateUtilsRatchet(dir, new Set()),
      /Unexpected duplicate utility declaration.*postfix-div\.mjs:isPlainObject/,
    );
    rmSync(postfixFile);

    // Negative 1: duplicate utility outside src/utils/ and contracts.mjs
    const badUtil = join(dir, 'bad-util.mjs');
    writeFileSync(badUtil, 'function isPlainObject(x) { return !!x; }\n', 'utf8');
    assert.throws(
      () => assertDuplicateUtilsRatchet(dir, new Set()),
      /Unexpected duplicate utility declaration.*bad-util\.mjs:isPlainObject/,
    );
    rmSync(badUtil);

    const duplicateMath = join(dir, 'utils', 'duplicate.mjs');
    writeFileSync(duplicateMath, 'function gcdBig() {}\nconst validIsoWindow = () => true;\nfunction monthsInIsoWindow() {}\n');
    assert.deepEqual(scanDuplicateUtils(dir), [
      'utils/duplicate.mjs:gcdBig', 'utils/duplicate.mjs:monthsInIsoWindow', 'utils/duplicate.mjs:validIsoWindow',
    ]);
    rmSync(duplicateMath);

    const badStr = join(dir, 'bad-str.mjs');
    writeFileSync(badStr, 'const assertNonemptyString = v => v;\n', 'utf8');
    assert.throws(
      () => assertDuplicateUtilsRatchet(dir, new Set()),
      /Unexpected duplicate utility declaration.*bad-str\.mjs:assertNonemptyString/,
    );
    rmSync(badStr);

    // Negative 2: stale allowlist entry (both util and email regex)
    assert.throws(
      () => assertDuplicateUtilsRatchet(dir, new Set(['missing.mjs:isPlainObject'])),
      /Stale entry\(ies\) in DUPLICATE_UTIL_ALLOWLIST/,
    );
    assert.throws(
      () => assertDuplicateEmailRegexesRatchet(dir, { 'missing.mjs': 1 }),
      /Stale entry\(ies\) in DUPLICATE_EMAIL_REGEX_ALLOWLIST/,
    );

    // Negative 3: duplicate email regex (including return /.../ and template ${ /.../ } interpolation + nested backticks)
    const badEmail = join(dir, 'bad-email.mjs');
    writeFileSync(badEmail, 'export function hasEmail(s) { return /[^\\s@]+@[^\\s@]+\\.[^\\s@]+/.test(s); }\n', 'utf8');
    assert.throws(
      () => assertDuplicateEmailRegexesRatchet(dir, {}),
      /Unexpected duplicate email regex.*bad-email\.mjs: 1 > allowed 0/,
    );
    rmSync(badEmail);

    const tplEmail = join(dir, 'tpl-email.mjs');
    writeFileSync(
      tplEmail,
      'export const render = s => `prefix ${`inner ${/[^\\s@]+@[^\\s@]+\\.[^\\s@]+/.test(s)}`}`;\n',
      'utf8',
    );
    assert.throws(
      () => assertDuplicateEmailRegexesRatchet(dir, {}),
      /Unexpected duplicate email regex.*tpl-email\.mjs: 1 > allowed 0/,
    );
    rmSync(tplEmail);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Rule 6 (GPT-6.2 aligned): Single Rule-to-Enforcer table, 3-mode GPT-6.2 prompting & Two-Bucket Gate in docs/DEVELOPMENT.md ---

const R1_BANNED_PATTERNS = [
  { label: '自由发挥', re: /自由发挥/ },
  { label: '3 rounds / 3轮', re: /\b3\s*rounds?\b|3\s*轮/i },
  { label: '<= 2 calls', re: /<=\s*2\s*calls/i },
  { label: 'retired 1-sentence gag (长篇改造方案)', re: /严禁[^\r\n]*长篇改造方案/ },
  { label: 'retired %-deletion ban', re: /never\s+(?:halt\s+work\s+for[\s\S]{0,40}|impose\s+arbitrary\s+)"?%?-?deletion|delete\s+X%\s+lines/i },
];

function assertR1GovernanceDocs(repoRoot, files = R1_GOVERNANCE_FILES, singleTableDoc = 'docs/DEVELOPMENT.md') {
  const failures = [];
  for (const rel of files) {
    const content = readFileSync(join(repoRoot, rel), 'utf8');
    for (const { label, re } of R1_BANNED_PATTERNS) {
      if (re.test(content)) {
        failures.push(`${rel}: contains retired multi-round/gag/anti-slimming pattern (${label}); see ${singleTableDoc}`);
      }
    }
  }
  const devAbs = join(repoRoot, singleTableDoc);
  if (!existsSync(devAbs)) {
    failures.push(`${singleTableDoc}: missing single Rule-to-Enforcer governance document`);
  } else {
    const devContent = readFileSync(devAbs, 'utf8');
    if (!devContent.includes('| Active Rule / Invariant | Automated Enforcer | Scope & Ratchet Ceiling |')) {
      failures.push(`${singleTableDoc}: missing single Rule-to-Enforcer table header`);
    }
    for (const requiredMarker of ['Execution Mode', 'Review Mode', 'Brainstorming & Architecture Mode', 'code-golfing']) {
      if (!devContent.includes(requiredMarker)) {
        failures.push(`${singleTableDoc}: missing official GPT-6.2 standard marker "${requiredMarker}"`);
      }
    }
    if (!/strictly\s+ZERO\s+(?:post-review\s+)?code\s+edits/i.test(devContent) || !/桶\s*A/.test(devContent) || !/桶\s*B/.test(devContent)) {
      failures.push(`${singleTableDoc}: missing Zero-Edit Owner Two-Bucket Approval Gate (桶 A / 桶 B)`);
    }
  }
  assert.deepEqual(
    failures,
    [],
    `Governance & Rule-to-Enforcer invariant failure(s) (fix in ${singleTableDoc} or remove retired pattern):\n${failures.map(f => `  - ${f}`).join('\n')}`,
  );
  return files.length;
}

test('hygiene rule 6 (live): slimmed governance check points to single Rule-to-Enforcer table & 3-mode GPT-6.2 prompting in docs/DEVELOPMENT.md', () => {
  assert.equal(assertR1GovernanceDocs(REPO_ROOT), 5);
});

test('hygiene rule 6 (negative & boundary): detects banned retired patterns or missing 3-mode GPT-6.2 / Rule-to-Enforcer markers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hygiene-r6-'));
  try {
    mkdirSync(join(dir, 'docs'), { recursive: true });
    const devPath = join(dir, 'docs', 'DEVELOPMENT.md');
    const peerPath = join(dir, 'AGENTS.md');
    const validDev = [
      '| Active Rule / Invariant | Automated Enforcer | Scope & Ratchet Ceiling |',
      'Modes: Execution Mode, Review Mode, Brainstorming & Architecture Mode; forbid code-golfing.',
      'Strictly ZERO code edits after ANY GPT review until owner approves 桶 A / 桶 B.',
    ].join('\n');
    writeFileSync(devPath, validDev, 'utf8');
    writeFileSync(peerPath, ' concise pointer to docs/DEVELOPMENT.md\n', 'utf8');
    assert.equal(assertR1GovernanceDocs(dir, ['AGENTS.md', 'docs/DEVELOPMENT.md'], 'docs/DEVELOPMENT.md'), 2);

    for (const badLine of [
      'Add + 自由发挥',
      'Max 3 rounds allowed',
      'Capped at <= 2 calls',
      '严禁预先输出长篇改造方案',
      'never impose arbitrary "delete X% lines" quotas',
    ]) {
      writeFileSync(peerPath, `${badLine}\n`, 'utf8');
      assert.throws(
        () => assertR1GovernanceDocs(dir, ['AGENTS.md', 'docs/DEVELOPMENT.md'], 'docs/DEVELOPMENT.md'),
        /contains retired multi-round\/gag\/anti-slimming pattern/,
      );
    }

    writeFileSync(peerPath, 'clean\n', 'utf8');
    writeFileSync(devPath, 'Missing table header\n', 'utf8');
    assert.throws(
      () => assertR1GovernanceDocs(dir, ['AGENTS.md', 'docs/DEVELOPMENT.md'], 'docs/DEVELOPMENT.md'),
      /missing single Rule-to-Enforcer table header/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Rule 8: Active-docs stale src/, test/, scripts/ path scanner ---

function collectActiveDocMarkdownFiles(repoRoot) {
  const rootCandidates = ['README.md', 'AGENTS.md', 'GLOSSARY.md', '.github/PULL_REQUEST_TEMPLATE.md']
    .map(rel => join(repoRoot, rel))
    .filter(abs => existsSync(abs));
  const docsDir = join(repoRoot, 'docs');
  if (!existsSync(docsDir)) return rootCandidates;
  const archiveDirNorm = toPosixRel(repoRoot, join(docsDir, 'archive'));
  const docFiles = walkFiles(docsDir, (full, name) => {
    if (!name.endsWith('.md')) return false;
    const rel = toPosixRel(repoRoot, full);
    return rel !== archiveDirNorm && !rel.startsWith(`${archiveDirNorm}/`);
  });
  return [...rootCandidates, ...docFiles];
}

function scanStaleCodePathsInActiveDocs(repoRoot) {
  const mdFiles = collectActiveDocMarkdownFiles(repoRoot);
  const pathRefRe = /(?:^|[\s`("'\[\]])((?:\.\.\/|\.\/)?(?:src|test|scripts)\/[A-Za-z0-9_./*{},-]+)/g;
  const missing = [];
  let checkedCount = 0;

  for (const mdFile of mdFiles) {
    const raw = readFileSync(mdFile, 'utf8');
    const relMd = toPosixRel(repoRoot, mdFile);
    let match;
    while ((match = pathRefRe.exec(raw)) !== null) {
      const token = match[1]
        .replace(/[.,;:!?)'"`\]>]+$/, '')
        .replace(/:L?\d+(?:[-..]+\d+)?$/i, '')
        .replace(/#L\d+.*$/i, '');
      if (!token) continue;

      const braceMatch = /^(.*)\{([^{}]+)\}(.*)$/.exec(token);
      const expanded = braceMatch
        ? braceMatch[2].split(',').map(part => `${braceMatch[1]}${part.trim()}${braceMatch[3]}`)
        : [token];

      for (const candidateRel of expanded) {
        if (candidateRel.includes('*')) {
          const prefix = candidateRel.split('*')[0].replace(/\/+$/, '');
          if (!prefix) continue;
          checkedCount += 1;
          const fromDoc = resolve(dirname(mdFile), prefix);
          const fromRoot = resolve(repoRoot, prefix.replace(/^(?:\.\.\/|\.\/)+/, ''));
          if (!existsSync(fromDoc) && !existsSync(fromRoot)) {
            missing.push({ from: relMd, reference: token, missing_target: prefix });
          }
          continue;
        }
        checkedCount += 1;
        const fromDoc = resolve(dirname(mdFile), candidateRel);
        const fromRoot = resolve(repoRoot, candidateRel.replace(/^(?:\.\.\/|\.\/)+/, ''));
        if (!existsSync(fromDoc) && !existsSync(fromRoot)) {
          missing.push({ from: relMd, reference: token, missing_target: candidateRel });
        }
      }
    }
  }
  return { mdFilesCount: mdFiles.length, checkedCount, missing };
}

function assertNoStaleCodePathsInActiveDocs(repoRoot) {
  const res = scanStaleCodePathsInActiveDocs(repoRoot);
  assert.deepEqual(
    res.missing,
    [],
    'Stale src/, test/, or scripts/ path(s) found in active docs (update or remove outdated path references):\n' +
      res.missing.map(m => `  - ${m.from}: "${m.reference}" -> missing "${m.missing_target}"`).join('\n'),
  );
  return res;
}

test('hygiene rule 8 (live): active docs contain zero stale src/, test/, or scripts/ paths without false-positiving on docs/ names', () => {
  const res = assertNoStaleCodePathsInActiveDocs(REPO_ROOT);
  assert.ok(res.checkedCount >= 100);
});

test('hygiene rule 8 (negative & boundary): catches deleted src/test/scripts paths in active docs while ignoring docs/archive/ and planned docs/ names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hygiene-r8-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'test'), { recursive: true });
    mkdirSync(join(dir, 'docs', 'archive'), { recursive: true });
    writeFileSync(join(dir, 'src', 'real.mjs'), 'export const x = 1;\n', 'utf8');
    writeFileSync(join(dir, 'test', 'real.test.mjs'), 'export const t = 1;\n', 'utf8');
    // Frozen archive may mention retired paths without triggering Rule 8
    writeFileSync(join(dir, 'docs', 'archive', 'OLD.md'), 'Retired `test/revision58.test.mjs`.\n', 'utf8');
    // Planned docs/ARCHITECTURE.md & docs/RUNBOOK.md must NOT trigger Rule 8
    writeFileSync(
      join(dir, 'docs', 'STATE.md'),
      'See `src/real.mjs:12`, `../test/real.test.mjs`, and planned `docs/ARCHITECTURE.md` / `docs/RUNBOOK.md`.\n',
      'utf8',
    );
    assert.equal(assertNoStaleCodePathsInActiveDocs(dir).missing.length, 0);

    writeFileSync(
      join(dir, 'docs', 'STATE.md'),
      'Broken pointer to `src/deleted-shadow-helper.mjs`.\n',
      'utf8',
    );
    assert.throws(
      () => assertNoStaleCodePathsInActiveDocs(dir),
      /Stale src\/, test\/, or scripts\/ path[\s\S]*src\/deleted-shadow-helper\.mjs/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Rule 9 exercises the same screening decisions and translation table as a rendered card.
function observedScreeningStates() {
  const profile = loadR59Profile();
  const batch = loadSyntheticBatch();
  const base = batch.candidates[0];
  const deferred = structuredClone(base);
  deferred.screening.strong_date_dependency.value = true;
  const below = structuredClone(base.economics.scenarios[0]);
  below.id = below.cost_ledger.id = 'synthetic-below-floor';
  below.cost_ledger.lines.find(line => line.id === 'procurement').amount_usd += 12;
  const economics = calculateEconomics(below.cost_ledger);
  below.margin.value = economics.margin;
  below.contribution_usd.value = economics.contribution_usd;
  const failed = structuredClone(base);
  failed.economics.scenarios = [below];
  const crossing = structuredClone(base);
  crossing.economics.scenarios.push(below);
  const cases = [...batch.candidates, deferred, failed, crossing];
  return new Set(cases.flatMap(candidate =>
    scoreCandidate(candidate, profile).screening.conditions.map(condition => condition.status)));
}

function assertScreeningTranslations(statuses, translations) {
  for (const status of statuses) {
    assert.match(translations[status] ?? '', /[\u3400-\u9fff]/u, 'Missing Chinese screening label for ' + status);
  }
}

test('hygiene rule 9: the report translates every screening state emitted by scored cases', () => {
  const statuses = observedScreeningStates();
  assert.deepEqual([...statuses].sort(), ['crossing_pass', 'defer', 'fail', 'pass', 'pending']);
  assertScreeningTranslations(statuses, REPORT_STATES);
  assert.throws(() => assertScreeningTranslations(statuses, { ...REPORT_STATES, crossing_pass: 'crossing_pass' }), /crossing_pass/);
});

function misplacedTrackedScripts(paths) {
  const executable = /\.(?:[cm]?[jt]sx?|py|ps1|sh|bash|bat|cmd)$/i;
  return paths.filter(path => executable.test(path) &&
    !['src/', 'test/', 'scripts/'].some(dir => path.startsWith(dir)));
}

test('tracked executable scripts live only in maintained code, test and script directories', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8' }).split('\0');
  assert.deepEqual(misplacedTrackedScripts(tracked), [], 'Move the maintained script to its standard directory or untrack the scratch file.');
  assert.deepEqual(misplacedTrackedScripts(['test/helpers/fixture.mjs', 'scripts/contact_sheet.py', 'notes/probe.ps1', 'once.sh']),
    ['notes/probe.ps1', 'once.sh']);
});

// --- Rule 10: Five-Layer Unidirectional Architecture (L5 -> L4 -> L3 -> L2 -> L1) & Zero Layer-1 I/O ---

const EXPLICIT_MODULE_LAYERS = new Map([
  ['business-thresholds.mjs', 1],
  ['contracts.mjs', 1],
  ['candidate-specification.mjs', 1],
  ['observations.mjs', 1],
  ['discovery-channels.mjs', 1],
  ['design-patent-scope.mjs', 1],
  ['sourcing-factories.mjs', 1],
  ['fba-calculator.mjs', 1],
  ['economics.mjs', 1],
  ['price-band.mjs', 1],
  ['comparable-demand.mjs', 1],
  ['selection-packaging.mjs', 1],
  ['selection-holds.mjs', 1],
  ['scoring.mjs', 1],
  ['peer-comparability-rulings.mjs', 1],
  ['adapters/keepa.mjs', 1],
  ['adapters/mcp-envelope.mjs', 1],
  ['provider-guards.mjs', 2],
  ['provider-lookups.mjs', 2],
  ['canonical-evidence-reader.mjs', 2],
  ['selection-artifacts.mjs', 2],
  ['store.mjs', 2],
  ['sqlite-connection.mjs', 2],
  ['reservoir-store.mjs', 2],
  ['receipt-verifier.mjs', 2],
  ['selection-evidence.mjs', 3],
  ['selection-review.mjs', 3],
  ['selection-presentation.mjs', 3],
  ['selection-ledger.mjs', 3],
  ['card-review-packet.mjs', 3],
  ['sourcing-browser.mjs', 3],
  ['live-assembly.mjs', 3],
  ['pipeline.mjs', 3],
  ['discovery.mjs', 3],
  ['evergreen-scenario.mjs', 3],
  ['review-attachments.mjs', 3],
  ['raw-ingest.mjs', 3],
  ['report.mjs', 3],
  ['report-selection.mjs', 3],
  ['report-studio-css.mjs', 3],
  ['report-fonts.mjs', 3],
  ['selection-agent-loop.mjs', 4],
  ['selection-loop-intake.mjs', 4],
  ['selection-loop-investigation.mjs', 4],
  ['selection-loop-journal.mjs', 4],
  ['history-import.mjs', 4],
  ['funnel-ledger.mjs', 4],
  ['cli.mjs', 5],
  ['phase2-cli.mjs', 5],
]);

function resolveModuleLayer(relPosix) {
  if (EXPLICIT_MODULE_LAYERS.has(relPosix)) return EXPLICIT_MODULE_LAYERS.get(relPosix);
  if (relPosix.startsWith('rates/') || relPosix.startsWith('utils/')) return 1;
  if (relPosix.startsWith('adapters/') || relPosix.startsWith('openai/')) return 2;
  if (relPosix.startsWith('cli/')) return 5;
  return null;
}

function stripJsCommentsKeepStrings(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const sc = source[i];
        out += sc;
        if (sc === '\\') {
          if (i + 1 < n) out += source[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (sc === quote) break;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function scanModuleLayerViolations(srcRoot, layerResolver = resolveModuleLayer) {
  const files = sourceModules(srcRoot);
  const unmapped = [];
  const upwardImports = [];
  const layer1Io = [];
  const staticOrReexportRe = /\b(?:import|export)\s+(?:[\s\S]*?\bfrom\s+)?['"](\.[^'"]+)['"]/g;
  const dynamicImportRe = /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g;
  const nodeIoSpecRe = /\b(?:from\s+|import\s*\(\s*|import\s+)['"]node:(?:fs|fs\/promises|sqlite|http|https|net|tls|child_process)['"]/;
  const fetchCallRe = /\bfetch\s*\(/;

  for (const file of files) {
    const { absolutePath: absFile, relativePath: relFrom, source } = file;
    const fromLayer = layerResolver(relFrom);
    if (fromLayer == null) {
      unmapped.push(relFrom);
      continue;
    }
    const uncommented = stripJsCommentsKeepStrings(source);
    if (fromLayer === 1 && (nodeIoSpecRe.test(uncommented) || fetchCallRe.test(file.lexical.codeWithoutCommentsOrStrings))) {
      layer1Io.push(relFrom);
    }
    const specs = [];
    staticOrReexportRe.lastIndex = 0;
    let m;
    while ((m = staticOrReexportRe.exec(uncommented)) !== null) {
      specs.push(m[1]);
    }
    dynamicImportRe.lastIndex = 0;
    while ((m = dynamicImportRe.exec(uncommented)) !== null) {
      specs.push(m[1]);
    }
    for (const spec of specs) {
      const targetAbs = resolve(dirname(absFile), spec);
      const relTo = toPosixRel(srcRoot, targetAbs);
      const toLayer = layerResolver(relTo);
      if (toLayer != null && toLayer > fromLayer) {
        upwardImports.push(`${relFrom} (L${fromLayer}) -> ${relTo} (L${toLayer})`);
      }
    }
  }
  return { fileCount: files.length, unmapped, upwardImports, layer1Io };
}

test('hygiene rule 10 (live): all src/ modules strictly obey unidirectional L5 -> L4 -> L3 -> L2 -> L1 layering with zero Layer-1 I/O', () => {
  const res = scanModuleLayerViolations(LIVE_SRC);
  assert.deepEqual(res.unmapped, [], `Assign every new src/ module to a layer in docs/ARCHITECTURE.md & Rule 10: ${res.unmapped.join(', ')}`);
  assert.deepEqual(res.layer1Io, [], `Layer-1 pure domain modules must not perform filesystem/SQLite/network/process I/O: ${res.layer1Io.join(', ')}`);
  assert.deepEqual(res.upwardImports, [], `Forbidden upward cross-layer import(s) (move shared primitive downward): ${res.upwardImports.join('; ')}`);
});

test('hygiene rule 10 (negative & boundary): catches single-line, multi-line, and dynamic upward imports, Layer-1 I/O, and unmapped modules', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hygiene-r10-'));
  try {
    writeFileSync(join(dir, 'contracts.mjs'), "import {\n  readFileSync,\n} from 'node:fs';\nexport const x = readFileSync;\n", 'utf8');
    writeFileSync(
      join(dir, 'store.mjs'),
      "import {\n  SelectionRunJournal,\n} from './selection-loop-journal.mjs';\nexport async function dyn() { return import(\n  './cli.mjs'\n); }\nexport const s = SelectionRunJournal;\n",
      'utf8',
    );
    writeFileSync(join(dir, 'selection-loop-journal.mjs'), '// import { x } from "./cli.mjs"\nexport const SelectionRunJournal = 1;\n', 'utf8');
    writeFileSync(join(dir, 'cli.mjs'), 'export const c = 1;\n', 'utf8');
    writeFileSync(join(dir, 'mystery.mjs'), 'export const m = 2;\n', 'utf8');
    const bad = scanModuleLayerViolations(dir);
    assert.deepEqual(bad.layer1Io, ['contracts.mjs']);
    assert.deepEqual(bad.upwardImports, [
      'store.mjs (L2) -> selection-loop-journal.mjs (L4)',
      'store.mjs (L2) -> cli.mjs (L5)',
    ]);
    assert.deepEqual(bad.unmapped, ['mystery.mjs']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Rule 11: Semantic-Wordlist & Deleted Prose-Regex Regression Ratchet ---

const FORBIDDEN_SEMANTIC_IDENTIFIERS_RE =
  /\b(?:NEGATIVE_OR_PENDING_VERDICT_RE|NON_ENFORCEABLE_RIGHTS_TEXT_RE|UNKNOWN_RIGHTS_SCOPE_RE|woodOrMagneticFreight|extractPieceCountFromTextHint|CHILD_KEYWORDS|ADULT_EXEMPTION_PHRASES|FALSE_CLEARANCE_CLAIM_RE|PENDING_TOLERANCE_CUE)\b/;

const FORBIDDEN_SEMANTIC_REGEX_PATTERNS = [
  { id: 'wood_species_prose_regex', re: /(?:olivewood|walnut|acacia)[\s\S]{0,120}(?:bamboo|mahogany|rosewood)/i },
  { id: 'verdict_substring_regex', re: /exclude\|reject\|drop\|fail\|kill/i },
  { id: 'rights_prose_status_regex', re: /expired\|abandoned\|lapsed\|invalidated/i },
];

function scanSemanticWordlistViolations(srcRoot) {
  const violations = [];
  for (const file of sourceModules(srcRoot)) {
    const { relativePath: rel, lexical: lex } = file;
    const idMatch = FORBIDDEN_SEMANTIC_IDENTIFIERS_RE.exec(lex.codeWithoutCommentsOrStrings);
    if (idMatch) {
      violations.push(`${rel}: forbidden retired semantic helper/regex identifier "${idMatch[0]}"`);
    }
    for (const rx of lex.regexLiterals) {
      for (const rule of FORBIDDEN_SEMANTIC_REGEX_PATTERNS) {
        if (rule.re.test(rx.body)) {
          violations.push(`${rel}:${rx.line}: forbidden semantic regex (${rule.id})`);
        }
      }
    }
  }
  return violations;
}

test('hygiene rule 11 (live): retired semantic wordlists and prose-guessing regexes stay at zero in src/', () => {
  const violations = scanSemanticWordlistViolations(LIVE_SRC);
  assert.deepEqual(
    violations,
    [],
    `Do not re-introduce English/CJK semantic wordlists in deterministic code (route open-world semantics through structured v2 contracts): ${violations.join('; ')}`,
  );
});

test('hygiene rule 11 (negative): catches re-introduced wood-species, verdict-substring, or rights-prose regexes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hygiene-r11-'));
  try {
    writeFileSync(
      join(dir, 'bad-wood.mjs'),
      'export const w = /\\b(?:olivewood|walnut|acacia|bamboo)\\b/i;\nexport const NEGATIVE_OR_PENDING_VERDICT_RE = /drop/;\n',
      'utf8',
    );
    const found = scanSemanticWordlistViolations(dir);
    assert.equal(found.length, 2);
    assert.match(found[0], /NEGATIVE_OR_PENDING_VERDICT_RE/);
    assert.match(found[1], /wood_species_prose_regex/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
