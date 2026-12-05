/**
 * Phase 2 operational CLI for the local SQLite store (Core 5 business objects),
 * multi-channel discovery planning & anti-convergence coverage audit, Stage-1 price-band
 * denoising, Stage-2 contact-sheet rendering, Gate 1A/1B local evaluation, unknown-attempt
 * reconciliation, historical ledger/lock import, frozen replay & report export, queue resume,
 * and lineage trace.
 * Read-only inspection commands (status, trace, coverage, plan-discovery) open SQLite strictly
 * read-only without mutating active in-flight requests. Leaves legacy src/cli.mjs untouched.
 */
import { createServer } from 'node:http';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { attachAssemblyLedger } from './selection-ledger.mjs';
import { readExportReviewImages } from './review-attachments.mjs';
import { parseArgs } from 'node:util';
import { BUSINESS_THRESHOLDS, CALCULATOR_1688_FLOOR_PRICE_NAME_ZH } from './business-thresholds.mjs';
import { canonicalJson, computeEvidenceBundleHash, openSelectionPreviewStore, openSelectionStore, sha256Hex, stripAdvisoryAttachmentsForBundleHash } from './store.mjs';
import {
  buildOutOfTableLookupDirective,
  getFba2027RateTableSnapshot,
  registerSupplementalOutOfTableRule2027,
  solveMinPriceForMargin2027,
} from './fba-calculator.mjs';
import { buildFunnelLedger, checkFormDuplicates } from './funnel-ledger.mjs';
import {
  attachGate1APriceCliffStress,
  doesReviewPacketMatchDbFormSpec,
  runFastProfitHealthcheck2027,
  runGate1AForForm,
  runOptionalStage12LunaTriage,
  runOptionalTerraWorkflowTask,
} from './pipeline.mjs';
import {
  evaluateGate0CategoryBoundary,
  analyzeMainstreamPriceBand,
  tightenClusterBands,
} from './price-band.mjs';
import {
  auditDiscoveryCoverage,
  planDiscoveryBatch,
} from './discovery-channels.mjs';
import { attachDiscovery, attachStoreDiscoveryProvenance, prepareDiscovery } from './discovery.mjs';
import { scoreBatch } from './scoring.mjs';
import { extractSpApiFinalistCalibration, ingestTrialSpecification, mergeKeepaPayloadsIntoPeerListings } from './raw-ingest.mjs';
import { assertNoRawPii, containsSecretToken, sanitizeDiagnosticText, serializeRedactedResultBytes } from './contracts.mjs';
import { LIFECYCLE_DEFERRAL_REASON, qualifyingPresentationSpecs } from './candidate-specification.mjs';
import {
  DEFAULT_CODEX_MODEL,
  DEFAULT_CODEX_SERVICE_TIER,
  MAX_CONTACT_SHEET_TILES,
  WORKFLOW_RESPONSES_TASKS,
  OpenAiClient,
  assertSafeOpenAiAccountScope,
  assertValidMonthUtc,
  bindPatentDrawingManifest,
  build1688SearchRankingDecisionsRequests,
  buildArchived1688SearchRankingDecisionsRequests,
  currentMonthUtc,
  executeIdempotentTask,
  legacyLunaTriageId,
  workflowScope,
  fetchPublicUsDesignPatentDrawings,
  inspectLegacyAutopilotBudget,
  openOpenAiBudgetLedger,
  parse1688SearchRankingDecisionsResponses,
  resolveCodexCommand,
  runCodexEvidenceReview,
} from './openai/index.mjs';
import { verifySavedCodexReceipt } from './receipt-verifier.mjs';
import {
  assembleAndCommitLiveBatch,
  isSelectionReceiptBatch,
  prepareLiveBatch,
  preflightCandidateForPaidOpenAi,
} from './live-assembly.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_R59_PROFILE_PATH = resolve(THIS_DIR, '..', 'docs', 'design', 'reference-profile.r59.draft.json');
export function resolveCanonicalRepoBudgetDbPath(startDir = THIS_DIR) {
  let dir = resolve(startDir);
  while (true) {
    const marker = join(dir, '.git');
    const stat = statSync(marker, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return join(dir, '.local', 'state', 'selection.sqlite');
    if (stat?.isFile()) {
      const pointer = /^gitdir:\s*(.+)$/i.exec(readFileSync(marker, 'utf8').trim());
      if (!pointer) throw new Error('Invalid Git worktree pointer for the primary budget ledger.');
      const gitDir = resolve(dir, pointer[1]);
      const common = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
      if (!common) throw new Error('Missing Git common directory for the primary budget ledger.');
      return join(dirname(resolve(gitDir, common)), '.local', 'state', 'selection.sqlite');
    }
    const parent = dirname(dir);
    if (parent === dir) return resolve(THIS_DIR, '..', '.local', 'state', 'selection.sqlite');
    dir = parent;
  }
}
const CONTACT_SHEET_SCRIPT = resolve(THIS_DIR, '..', 'scripts', 'render_contact_sheet.py');
const stringifyCliJson = value => JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
const ioCode = error => (typeof error?.code === 'string' && /^[A-Z_]+$/.test(error.code) ? error.code : 'IO_ERROR');
const pathKey = value => (process.platform === 'win32' ? value.toLowerCase() : value);

const USAGE = [
  '用法：node src/phase2-cli.mjs <command> [options]',
  '命令：',
  '  init            --db <sqlite-path> [--reconcile-crashed]',
  '  import-history  --db <sqlite-path> [--recovery <file>...] [--ledger <file>...] [--assets <manifest.json>]',
  '  replay          --db <sqlite-path> --batch <batch.json> --profile <profile.json> [--profile-revision <n>] [--discovery <bundle.json>] [--verify-result <sha256>] [--verify-html <sha256>] [--output <dir>]',
  '  export-report   --db <sqlite-path> --batch <batch.json> --profile <profile.json> --output <dir> [--profile-revision <n>] [--discovery <bundle.json>]',
  '  status | resume [--db <sqlite-path>] [--batch-id <id>]  (只读盘面和唯一下一步)',
  '  resume [--run | --stop | --limit <N>] [--reconcile-crashed] [--step5-concurrency <N>]',
  '  record-card-step --db <sqlite> --batch-id <id> --reservoir-id <id> --step <action> --input <本步实查原件.json>',
  '  trace           --db <sqlite-path> --form <form-id>  (只读，不干扰在途请求)',
  '  coverage        --db <sqlite-path>  (只读，输出多通道反同质化覆盖审计)',
  '  plan-discovery  --db <sqlite-path> [--budget <n>]  (只读，按 5 路径配额生成下一批挖掘任务)',
  '  gate1a          --db <sqlite-path> --input <gate1a-spec.json>',
  '  gate1b          --db <sqlite-path> --input <gate1b-spec.json> [--as-of <YYYY-MM-DD>]',
  '  reconcile       --db <sqlite-path> --attempt <id> --status <completed|failed|permanently_locked> [--note <text>] [--sif-units <n>] [--ss-mcp-units <n>] [--ss-web-units <n>] [--exa-calls <n>] [--confirmed-zero-charge]',
  '  resume-1688     --db <sqlite-path> --login-verified --city <city> --quantity <n> --sku <sku> --validity <YYYY-MM-DD> [--form <paused-form-id>] [--as-of <YYYY-MM-DD>]',
  '  price-band         --input <listings.json> [--output <out.json>]  (无状态，执行 Gate-0 边界 + Stage-1 主流价位带去噪)',
  '  contact-sheet      --input <items.json> --output <sheet.png> [--manifest-out <out.json>] [--title <text>] [--mode auto|amazon|1688] [--cols <n>] [--rows <n>] [--offline]',
  '  prepare-peer-sheets --input <receipt.json> --target <target.json> --dir <sheets-dir>',
  '  prepare-peer-spec-match --input <sheet.json> --asin <asin> --target-photo <file>... --peer-photo <file>... --output <task.json>',
  '  openai-status      --db <sqlite> [--legacy-budget <sqlite>] [--account-scope <scope>] [--month <YYYY-MM>]  (只读)',
  '  openai-reconcile   --db <sqlite> [--legacy-budget <sqlite>] [--enable --confirm-auto-recharge-off --confirm-hard-limit | --disable] [--monthly-limit-cents <0..20000>] [--same-month-pending-buffer-cents <0..2000>] [--account-scope <scope>] [--attempt <id> --status <completed|failed_known|pending_recovery> --note <text> (--usage-cost-micros <n> | --posted-billed-cents <n> | --confirmed-zero-charge)]',
  '  luna-triage        --db <sqlite> --credential-file <json> --listings <listings.json> [--contact-sheet <png> ...] [--detail <low|high|auto>] --output <out.json>',
  '  luna-1688-rank     --db <sqlite> --credential-file <json> --input <offers.json> [--contact-sheet <png>] [--detail <low|high|auto>] [--max-factories <1..3>] --output <out.json>  (1688 搜索页 20-40 家源头厂排序，绝不淘汰候选品)',
  '  fetch-patent-drawings --patent <USD...> --dir <output-dir> [--output <manifest.json>]  (拉取美国外观专利全部官方附图)',
  `  openai-task        --db <sqlite> --credential-file <json> --task <${Object.keys(WORKFLOW_RESPONSES_TASKS).join('|')}> --input <task.json> --output <out.json> [--patent-manifest <manifest.json>] [--background] [--progress-file <progress.json>] [--max-tool-calls <n>] [--delete-after]`,
  '  openai-task --task spec-matcher accepts an ordered array of peers [--pack-size 8] [--peer-concurrency 4].',
  '  openai-cancel      --db <sqlite> --credential-file <json> --attempt <id> [--output <out.json>]',
  '  solve-min-price    --input <spec.json> [--output <out.json>]  (无状态，按 1688 成本算保底定价：求解美亚 30% 毛利最低零售价)',
  '  dedupe-forms       --db <sqlite> --input <leads-or-forms.json> [--output <out.json>]',
  '  funnel-ledger      --db <sqlite> [--since <ISO-timestamp>] [--output <out.json>]',
  `  openai-batch-build --task <${Object.keys(WORKFLOW_RESPONSES_TASKS).join('|')}> --input <items.json> --output <batch.jsonl> [--max-tool-calls <n>]`,
  '  openai-preflight   --input <candidate-spec.json> [--output <out.json>]  (无状态，调用付费 OpenAI 前硬拦截 <30% 毛利与禁售冲突)',
  '  ingest-trial       --input <spec.json> --profile <profile.json> [--output <out.batch.json>]  (无状态，校验原始回执 ASIN 溯源并生成 r59 双季批次)',
  '  selection-agent-loop --db <sqlite> --batch-id <id> --report-dir <dir> [--limit <N>] [--step5-concurrency <N>] [--input <历史回执清单.json>] [--max-waves <N>] [--profile <profile.json>]',
  '  prune-local [--scratch-dir <dir>]... [--dry-run] | --apply --allow-path <file>...  (按具体文件核对引用)',
  '  assemble-live-batch --db <sqlite> --spec <live-spec.json> (alias --input) [--profile <profile.json>] [--report-dir <dir>] [--batch-out <batch.json>] [--batch-id <id>] [--as-of <YYYY-MM-DD>] [--output <summary.json>]  (正式实时组装入库、单次同源评分导出与校准落账)',
  '  repair-evaluation-bindings --db <sqlite> --input <historical-report-index.json> [--profile <profile.json>] [--dry-run]  (按原始发布回执校正历史评估绑定)',
  '  sp-api-calibrate   --input <sp-api-bundle.json> [--output <out.json>]  (无状态，从只读 SP-API 终审回执提取官方包装尺寸、佣金比例与限售状态)',
  '  serve-report       --dir <report-dir> [--port <port>] [--check | --once]  (无状态，在 127.0.0.1 启动本地 HTML 报告渲染预览服务)',
  '  redteam-review     --packet <packet.json> --output <review.json> [--db <sqlite>] [--input <当前单卡原始回执.json>] [--effort <xhigh|max>] [--service-tier <default|ultrafast>] [--image <file>...] [--dry-run | --offline]',
  '  daily-batch        --db <sqlite> (--input <daily-batch.json> [--limit <n>] | --from-store [--limit <n>] [--pending-pool | --include-shown] [--dry-run]) [--profile <profile.json>] [--batch-id <id>] [--output <out.json>] [--as-of <YYYY-MM-DD>]  (日常第三方工具关键词/榜单主挖 + 社媒辅助 + 1688 源头厂批量入口，或按需从 SQLite 拉取未确认队列；支持滑块暂停续跑)',
  '  daily-batch        --db <sqlite> --recheck <reservoir-id> [--dry-run]  (把指定的已划掉规格重新排入待查蓄水池)',
  '  single-product     --db <sqlite> --input <asin-or-post.json> [--rescan] [--profile <profile.json>] [--report-dir <dir>] [--output <out.json>] [--as-of <YYYY-MM-DD>]  (单品登记、实查和报告导出；--rescan 重新核对原件；兼容别名 single-dive)',
  '  reverse-1688       --db <sqlite> --input <1688-spec.json> [--profile <profile.json>] [--output <out.json>] [--as-of <YYYY-MM-DD>]  (按 1688 成本算保底定价：1688 源头厂裸货价测美亚 30% 保底零售价与深挖)',
  '  profit-check       --input <profit-spec.json> [--output <out.json>]  (无状态，快速 2027 淡季利润体检 + 非 SIPP 合并费 + <=10mm 改盒可救检测)',
  '  openai-recover     --db <sqlite> --credential-file <json> --attempt-id <id> (alias --attempt) [--task <task> --input <original.json> [--patent-manifest <manifest.json>]] [--output <out.json>]  (GET 恢复原请求，可重建后台任务回执)',
  '  openai-batch-poll  --db <sqlite> --credential-file <json> (--batch-id <id> | --submit-jsonl <batch.jsonl>) [--workflow-manifest <file>] [--attempt <id>] [--download-output] [--output <out.json>]  (Batch API 提交/轮询)',
  '  rate-lookup        --input <rate-spec.json> [--persist-file <supplemental-rates.json>] [--output <out.json>]  (无状态，表外官网费率查证指令与落库助手)',
  '  calibration-track  --db <sqlite> [--input <tracking.json>] [--confirm-owner | --exclude-demo] [--list] [--summary] [--batch-id <id>] [--form <form-id>] [--output <out.json>]  (记录/查询校准追踪与主人回顾摘要)',
  '',
].join('\n');

const STATELESS_COMMANDS = new Set([
  'price-band',
  'solve-min-price',
  'profit-check',
  'rate-lookup',
  'contact-sheet',
  'prepare-peer-sheets',
  'prepare-peer-spec-match',
  'fetch-patent-drawings',
  'openai-preflight',
  'openai-batch-build',
  'ingest-trial',
  'sp-api-calibrate',
  'serve-report',
  'redteam-review',
]);
const LIVE_COMMANDS = new Set(['luna-triage', 'luna-1688-rank', 'openai-task', 'openai-cancel', 'openai-recover', 'openai-batch-poll']);
const OPENAI_DB_COMMANDS = new Set(['openai-status', 'openai-reconcile', ...LIVE_COMMANDS]);
const READ_ONLY_DB_COMMANDS = new Set(['status', 'trace', 'coverage', 'plan-discovery', 'openai-status', 'dedupe-forms', 'funnel-ledger']);

class Phase2CliError extends Error {}

function requireOption(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Phase2CliError(`缺少必填参数 --${label}。`);
  }
  return value.trim();
}

function parseOptionalNonNegNumber(value, label) {
  if (value === undefined) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new Phase2CliError(`参数 --${label} 必须为非负数字。`);
  }
  return n;
}

function parseOptionalNonNegSafeInt(value, label) {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(String(value).trim())) {
    throw new Phase2CliError(`参数 --${label} 必须为非负整数。`);
  }
  const n = Number(String(value).trim());
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Phase2CliError(`参数 --${label} 必须为安全非负整数。`);
  }
  return n;
}

function sanitizeCliDisplayPath(rawPath) {
  if (!rawPath || rawPath === ':memory:') return ':memory:';
  const abs = resolve(String(rawPath));
  const rel = relative(resolve(process.cwd()), abs).replace(/\\/g, '/');
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
    return sanitizeDiagnosticText(rel);
  }
  return `[REDACTED_PATH]/${sanitizeDiagnosticText(basename(abs))}`;
}

function isSamePhysicalFileCli(pathA, pathB) {
  if (!pathA || !pathB || pathA === ':memory:' || pathB === ':memory:') return false;
  const absA = resolve(String(pathA));
  const absB = resolve(String(pathB));
  if (pathKey(absA) === pathKey(absB)) return true;

  const resolveExistingOrParent = p => {
    try { return realpathSync(p); }
    catch {
      try { return join(realpathSync(dirname(p)), basename(p)); }
      catch { return p; }
    }
  };
  const realA = resolveExistingOrParent(absA);
  const realB = resolveExistingOrParent(absB);
  if (pathKey(realA) === pathKey(realB)) return true;

  try {
    if (existsSync(absA) && existsSync(absB)) {
      const stA = statSync(absA, { bigint: true });
      const stB = statSync(absB, { bigint: true });
      if (stA.ino !== 0n && stA.dev === stB.dev && stA.ino === stB.ino) {
        return true;
      }
    }
  } catch { /* ignore stat errors on missing paths */ }
  return false;
}

async function preflightSingleFileDestination(outputPath, protectedPaths = []) {
  const absOut = resolve(outputPath);
  if (existsSync(absOut)) {
    let lstOut;
    let stOut;
    try {
      lstOut = lstatSync(absOut);
      stOut = statSync(absOut);
    } catch (error) {
      throw new Phase2CliError(`无法检查输出路径状态（${ioCode(error)}）。`);
    }
    if (lstOut.isDirectory() || stOut.isDirectory()) {
      throw new Phase2CliError('输出路径指向已存在的目录；请指定具体输出文件路径。');
    }
    if (!stOut.isFile()) {
      throw new Phase2CliError('输出路径不能指向特殊设备、管道或非普通文件。');
    }
  }
  const outDir = dirname(absOut);
  try {
    await mkdir(outDir, { recursive: true });
  } catch (error) {
    throw new Phase2CliError(`无法创建输出目录（${ioCode(error)}）。`);
  }
  const canonicalOutDir = await realpath(outDir);
  let targetKey = pathKey(join(canonicalOutDir, basename(absOut)));
  try {
    targetKey = pathKey(await realpath(absOut));
  } catch { /* file may not exist yet */ }

  for (const p of protectedPaths) {
    if (!p || p === ':memory:') continue;
    if (isSamePhysicalFileCli(absOut, p)) {
      throw new Phase2CliError('输出路径不能覆盖输入、数据包、可执行脚本或图片文件；请选择不同的 --output 路径。');
    }
    let pKey;
    try { pKey = pathKey(await realpath(p)); }
    catch { pKey = pathKey(resolve(p)); }
    if (pKey === targetKey) {
      throw new Phase2CliError('输出路径不能覆盖输入、数据包、可执行脚本或图片文件；请选择不同的 --output 路径。');
    }
  }

  const tmp = join(canonicalOutDir, `.${basename(absOut)}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(tmp, 'wx', 0o600);
  } catch (error) {
    throw new Phase2CliError(`无法创建受保护的临时输出文件（${ioCode(error)}）。`);
  }
  return { absOut, tmp, handle, closed: false, cleaned: false };
}

async function cleanupStagedSingleFile(stageState) {
  if (!stageState || stageState.cleaned) return;
  stageState.cleaned = true;
  if (stageState.handle && !stageState.closed) {
    stageState.closed = true;
    try { await stageState.handle.close(); } catch { /* ignore */ }
  }
  if (stageState.tmp) {
    try { await unlink(stageState.tmp); } catch { /* ignore */ }
  }
}

async function commitStagedSingleFile(stageState, bytes) {
  const expectedSha = sha256Hex(bytes);
  try {
    try {
      await stageState.handle.writeFile(bytes);
    } finally {
      if (!stageState.closed) {
        stageState.closed = true;
        await stageState.handle.close();
      }
    }
    await rename(stageState.tmp, stageState.absOut);
    stageState.cleaned = true;
    const readback = await readFile(stageState.absOut);
    const actualSha = sha256Hex(readback);
    if (actualSha !== expectedSha) {
      throw new Error('Output readback SHA-256 mismatch.');
    }
    return actualSha;
  } catch (error) {
    await cleanupStagedSingleFile({ ...stageState, cleaned: false });
    throw new Phase2CliError(`写入输出文件失败（${ioCode(error)}）。`);
  }
}

async function writeSingleFileSafe(outputPath, bytes, protectedPaths = []) {
  const stageState = await preflightSingleFileDestination(outputPath, protectedPaths);
  return commitStagedSingleFile(stageState, bytes);
}

/**
 * Safely read and parse a UTF-8 JSON file without EVER echoing raw file bytes/content in error messages.
 */
async function readJsonFileSafe(absPath, label) {
  let bytes;
  try {
    bytes = await readFile(absPath);
  } catch (error) {
    throw new Phase2CliError(`${label}无法读取（${ioCode(error)}，文件：${basename(absPath)}）。`);
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Phase2CliError(`${label}不是有效的 UTF-8 编码文件（文件：${basename(absPath)}）。`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Phase2CliError(`${label}不是有效的 JSON 格式（文件：${basename(absPath)}）；请修正后重新运行。`);
  }
}

/**
 * Collision-safe, staged publication matching src/cli.mjs:
 *  - Verifies no output file collides with any input/profile/discovery/db file.
 *  - Stages temp files with 'wx', invalidates older receipt via status:'writing',
 *    atomically renames, verifies readback SHA-256 of both result.json and index.html,
 *    and writes a failure receipt if publication fails mid-way.
 */
async function writeReportArtifacts(outputDir, {
  resultBytes,
  htmlBytes,
  resultSha,
  htmlSha,
  summary,
  profileRevision,
  presentationSpecs,
  protectedInputPaths = [],
}) {
  const absOut = resolve(outputDir);
  try {
    await mkdir(absOut, { recursive: true });
  } catch (error) {
    throw new Phase2CliError(`无法创建输出目录（${ioCode(error)}）。`);
  }
  const canonicalOut = await realpath(absOut);
  const protectedKeys = new Set();
  for (const p of protectedInputPaths) {
    if (!p || p === ':memory:') continue;
    try {
      protectedKeys.add(pathKey(await realpath(p)));
    } catch {
      protectedKeys.add(pathKey(resolve(p)));
    }
  }
  for (const name of ['result.json', 'index.html', 'receipt.json']) {
    if (protectedKeys.has(pathKey(join(canonicalOut, name)))) {
      throw new Phase2CliError('输出文件会覆盖输入、评分配置、发现记录或数据库文件；请选择另一个输出目录。');
    }
  }

  const runId = randomUUID();
  const pending = new Set();
  const published = [];
  const files = { 'result.json': resultBytes, 'index.html': htmlBytes };
  const expected = {
    'result.json': { sha256: resultSha, bytes: resultBytes.length },
    'index.html': { sha256: htmlSha, bytes: htmlBytes.length },
  };
  const baseReceipt = {
    schema_version: 1,
    kind: 'phase2_report_export',
    run_id: runId,
    started_at: new Date().toISOString(),
    profile_revision: profileRevision,
    result_sha256: resultSha,
    html_sha256: htmlSha,
    presentation_specs: presentationSpecs,
    summary,
  };

  const stage = async (name, bytes) => {
    const tmp = join(canonicalOut, `.${name}.${runId}.tmp`);
    const handle = await open(tmp, 'wx');
    pending.add(tmp);
    try { await handle.writeFile(bytes); }
    finally { await handle.close(); }
    return tmp;
  };
  const commit = async (tmp, name) => {
    await rename(tmp, join(canonicalOut, name));
    pending.delete(tmp);
  };
  const writeReceipt = async value => {
    const bytes = serializeRedactedResultBytes(value);
    const tmp = await stage('receipt.json', bytes);
    await commit(tmp, 'receipt.json');
    return sha256Hex(bytes);
  };
  const cleanup = async () => {
    for (const tmp of [...pending]) {
      try { await unlink(tmp); pending.delete(tmp); }
      catch (err) { if (err.code === 'ENOENT') pending.delete(tmp); }
    }
  };

  try {
    const staged = [];
    for (const [name, bytes] of Object.entries(files)) {
      staged.push([name, await stage(name, bytes)]);
    }
    await writeReceipt({ ...baseReceipt, status: 'writing', expected_outputs: expected });
    for (const [name, tmp] of staged) {
      await commit(tmp, name);
      published.push(name);
    }
    const outputs = {};
    for (const name of Object.keys(files)) {
      const actual = await readFile(join(canonicalOut, name));
      outputs[name] = { sha256: sha256Hex(actual), bytes: actual.length };
      if (outputs[name].sha256 !== expected[name].sha256) {
        throw new Error('Output readback SHA-256 does not match staged bytes.');
      }
    }
    const receiptSha = await writeReceipt({
      ...baseReceipt,
      status: 'complete',
      completed_at: new Date().toISOString(),
      outputs,
    });
    return {
      output_dir: sanitizeDiagnosticText(canonicalOut),
      result_sha256: resultSha,
      html_sha256: htmlSha,
      receipt_json_sha256: receiptSha,
    };
  } catch (error) {
    await cleanup();
    let failedReceiptWritten = false;
    try {
      await writeReceipt({
        ...baseReceipt,
        status: 'failed',
        failed_at: new Date().toISOString(),
        error_code: ioCode(error),
        published_outputs: published,
        expected_outputs: expected,
        temporary_files_remaining: [...pending].map(p => basename(p)),
      });
      failedReceiptWritten = true;
    } catch {
      await cleanup();
    }
    throw new Phase2CliError(
      `输出未完整写入（${ioCode(error)}）。已发布：${published.join('、') || '无'}；${failedReceiptWritten ? 'receipt.json 已记录失败状态' : '失败收据未能写入，请核对输出目录'}。`,
    );
  }
}

const PUBLIC_LEGACY_STATUS_LABELS = new Set([
  'complete',
  'completed',
  'failed',
  'failed_known',
  'rejected',
  'cancelled',
  'in_progress',
  'pending',
  'pending_recovery',
  'unknown_needs_reconciliation',
  'error',
  'expired',
  'not_submitted',
]);

function sanitizePublicStatusHistogram(rawCounts) {
  const safe = Object.create(null);
  if (!rawCounts || typeof rawCounts !== 'object') return safe;
  for (const [k, v] of Object.entries(rawCounts)) {
    const count = typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
    if (count === 0) continue;
    const normKey = String(k).trim().toLowerCase();
    const bucket = PUBLIC_LEGACY_STATUS_LABELS.has(normKey) ? normKey : 'unknown';
    safe[bucket] = (safe[bucket] ?? 0) + count;
  }
  return safe;
}

function formatNarrowLegacySummary(leg) {
  if (!leg || typeof leg !== 'object') return null;
  return {
    recognized_schema: Boolean(leg.recognized_schema),
    month_utc: leg.month_utc,
    total_rows: leg.total_rows,
    status_counts: sanitizePublicStatusHistogram(leg.status_counts),
    unresolved_count: leg.unresolved_count,
    has_unresolved_holds: Boolean(leg.has_unresolved_holds),
    same_month_reserved_cents: leg.same_month_reserved_cents,
    total_reserved_cents_all_months: leg.total_reserved_cents_all_months,
  };
}

function formatNarrowLedgerStatus(st) {
  if (!st || typeof st !== 'object') return st;
  const pol = st.policy ?? {};
  const mon = st.monthly ?? {};
  const activeFences = Array.isArray(st.active_fences) ? st.active_fences : [];
  const computedCrossMonthCents = activeFences
    .filter(f => f && f.month_utc && mon.month_utc && f.month_utc !== mon.month_utc)
    .reduce((sum, f) => sum + (Number.isSafeInteger(f.reserved_cents) && f.reserved_cents > 0 ? f.reserved_cents : 0), 0);
  const crossMonthFencedCents = mon.cross_month_fenced_cents ?? mon.prior_month_fenced_cents ?? computedCrossMonthCents;
  const currentMonthCommitted = mon.current_month_committed_cents ?? mon.committed_cents ?? 0;
  const blockingCount = Array.isArray(mon.blocking_attempt_ids)
    ? mon.blocking_attempt_ids.length
    : activeFences.length;

  return {
    read_only: Boolean(st.read_only),
    policy: {
      account_scope: pol.account_scope,
      enabled: Boolean(pol.enabled),
      monthly_limit_cents: pol.monthly_limit_cents,
      same_month_pending_buffer_cents: pol.same_month_pending_buffer_cents ?? 0,
      allow_stage4_media: Boolean(pol.allow_stage4_media),
      auto_recharge_off_confirmed: Boolean(pol.auto_recharge_off_confirmed),
      hard_monthly_limit_confirmed: Boolean(pol.hard_monthly_limit_confirmed),
      legacy_reconciled: Boolean(pol.legacy_reconciled),
      legacy_carryover_cents: pol.legacy_carryover_cents ?? 0,
      legacy_carryover_month: pol.legacy_carryover_month ?? pol.reconciled_snapshot_month_utc ?? null,
      updated_at: pol.updated_at ?? null,
    },
    monthly: {
      account_scope: mon.account_scope,
      month_utc: mon.month_utc,
      monthly_limit_cents: mon.monthly_limit_cents,
      legacy_carryover_cents: mon.legacy_carryover_cents ?? 0,
      current_month_committed_cents: currentMonthCommitted,
      cross_month_fenced_cents: crossMonthFencedCents,
      effective_committed_cents: mon.effective_committed_cents ?? 0,
      same_month_pending_recovery_cents: mon.same_month_pending_recovery_cents ?? 0,
      remaining_cents: mon.remaining_cents ?? 0,
      active_attempt_count: mon.active_attempt_count ?? activeFences.length,
      fenced: Boolean(mon.fenced ?? (activeFences.length > 0)),
      blocking_attempt_count: blockingCount,
    },
  };
}

function qualifiesForEconomicShortlist(row, { allowPackagingHold = false } = {}) {
  let g1b = null;
  try {
    g1b = row.gate1b_result_json ? JSON.parse(row.gate1b_result_json) : null;
  } catch { g1b = null; }
  if (!g1b || g1b.margin_interval_verdict !== 'all_below_30pct') return false;
  const heldForPackaging = allowPackagingHold && row.lifecycle_status === 'gate1b_pending' &&
    g1b.disposition === 'packaging_redesign_shortlist' && g1b.second_factory_quote_needed === false &&
    g1b.spec_sha256 === row.spec_sha256;
  if (row.lifecycle_status !== 'gate1b_rejected' && !heldForPackaging) return false;
  if (g1b.spec_sha256 && g1b.spec_sha256 !== row.spec_sha256) return false;
  let hasRights = false;
  for (const raw of [row.gate1a_result_json, row.gate1b_result_json]) {
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.specific_rights_conflict_proven === true && (!parsed.spec_sha256 || parsed.spec_sha256 === row.spec_sha256)) {
        hasRights = true;
      }
    } catch { /* ignore */ }
  }
  return !hasRights;
}

function enrichBatchAndResultFromStore(boundBatch, store, options = {}) {
  const {
    profileRevision = null,
    profile = null,
    manifest = null,
    feeTableSnapshot = null,
    expectedHtmlSha256 = null,
    currentAttachmentSha256s = null,
    attachmentShasByCandidateId = null,
    verifyReceiptFn = null,
  } = typeof options === 'number' ? { profileRevision: options } : (options ?? {});
  const effectiveRevForSnap = Number(profile?.revision ?? profileRevision ?? boundBatch?.profile_revision ?? 59);
  const effectiveFeeSnapshot = feeTableSnapshot ?? (profile ? getFba2027RateTableSnapshot({ profileRevision: effectiveRevForSnap }) : null);

  const notesByFormId = new Map();
  const hasEvaluations = store._hasTable('evaluations');
  if (Array.isArray(boundBatch?.candidates)) {
    for (const cand of boundBatch.candidates) {
      if (!cand?.id) continue;
      const form = store.getCandidateForm(cand.id);
      if (form?.spec_sha256) {
        cand.spec_sha256 = form.spec_sha256;
      }
      if (Number.isInteger(form?.spec_version) && form.spec_version > 0) {
        cand.spec_version = form.spec_version;
      }
      if (form?.lifecycle_status === 'deferred' && cand.screening?.strong_date_dependency?.value !== true &&
        !expectedHtmlSha256 && effectiveRevForSnap >= 59) {
        if (!Array.isArray(cand.evidence) || cand.evidence.length === 0) {
          cand.evidence = [{
            id: 'sqlite-lifecycle-deferred',
            source: 'SQLite candidate_forms lifecycle',
            observed_at: (form.updated_at ?? '2026-11-25').slice(0, 10),
          }];
        }
        cand.screening = {
          ...(cand.screening && typeof cand.screening === 'object' ? cand.screening : {}),
          strong_date_dependency: {
            value: true,
            unit: 'boolean',
            evidence: [cand.evidence[0].id],
            reason: LIFECYCLE_DEFERRAL_REASON,
          },
        };
      }
      if (form?.gate1a_result_json) {
        try {
          attachGate1APriceCliffStress(cand, JSON.parse(form.gate1a_result_json));
        } catch { /* ignore malformed historical JSON */ }
      }
      const evals = hasEvaluations ? store.getEvaluationsForForm(cand.id) : [];

      let expectedBundleSha = null;
      if (form?.spec_sha256 && profile && effectiveFeeSnapshot) {
        try {
          const deterministicCandInput = stripAdvisoryAttachmentsForBundleHash(cand);
          expectedBundleSha = computeEvidenceBundleHash({
            form_spec_sha256: form.spec_sha256,
            candidate_input: deterministicCandInput,
            discovery_manifest: manifest,
            profile_snapshot: profile,
            fee_table_snapshot: effectiveFeeSnapshot,
          });
        } catch {
          expectedBundleSha = null;
        }
      }

      const matchingBundleEvals = expectedBundleSha
        ? evals.filter(ev => ev.evidence_bundle_sha256 === expectedBundleSha)
        : evals;
      // P1-17: Never fall back to unrelated evidence bundles' review notes when expectedBundleSha was computed!
      const noteSourceEvals = expectedBundleSha ? matchingBundleEvals : evals;

      const seen = new Set();
      const notes = [];
      for (const n of Array.isArray(cand.review_notes) ? cand.review_notes : []) {
        const key = JSON.stringify(n);
        if (!seen.has(key)) { seen.add(key); notes.push(n); }
      }
      for (const ev of noteSourceEvals) {
        if (!ev.review_notes_json) continue;
        try {
          for (const n of JSON.parse(ev.review_notes_json)) {
            const key = JSON.stringify(n);
            if (!seen.has(key)) { seen.add(key); notes.push(n); }
          }
        } catch { /* ignore */ }
      }
      if (notes.length > 0) {
        cand.review_notes = notes;
        notesByFormId.set(cand.id, notes);
      }

      const perCandSuppliedShas = attachmentShasByCandidateId instanceof Map && attachmentShasByCandidateId.has(cand.id)
        ? attachmentShasByCandidateId.get(cand.id)
        : (Array.isArray(currentAttachmentSha256s) ? currentAttachmentSha256s : null);

      const allowStaleSpecR59 = (profileRevision ?? 59) >= 59;
      const verifyAndSanitizeCandidateReview = (parsedEvRev, { fromHistoricalBundle = false } = {}) => {
        if (!parsedEvRev || typeof parsedEvRev !== 'object' || Array.isArray(parsedEvRev)) return null;
        const reviewedSpecSha = typeof parsedEvRev.form_spec_sha256 === 'string' && parsedEvRev.form_spec_sha256.trim()
          ? parsedEvRev.form_spec_sha256.trim()
          : (typeof parsedEvRev.spec_sha256 === 'string' && parsedEvRev.spec_sha256.trim() ? parsedEvRev.spec_sha256.trim() : null);
        const specChanged = Boolean(form?.spec_sha256 && (!reviewedSpecSha || reviewedSpecSha !== form.spec_sha256));
        if (
          parsedEvRev.candidate_id !== cand.id ||
          (specChanged && (!allowStaleSpecR59 || !reviewedSpecSha))
        ) {
          return {
            status: 'unavailable',
            execution_status: 'stale_packet_mismatch',
            advisory_only: true,
            validated_envelope: false,
            candidate_id: cand.id,
            reason: 'Evidence review candidate_id or form_spec_sha256 does not match current candidate specification.',
          };
        }
        const boundShas = Array.isArray(parsedEvRev.attachment_sha256s) ? parsedEvRev.attachment_sha256s : [];
        const attachmentMismatch = boundShas.length > 0
          ? (!perCandSuppliedShas || perCandSuppliedShas.length !== boundShas.length || boundShas.some((h, idx) => h !== perCandSuppliedShas[idx]))
          : (perCandSuppliedShas !== null && perCandSuppliedShas.length > 0);
        if (attachmentMismatch) {
          return {
            status: 'unavailable',
            execution_status: 'stale_packet_mismatch',
            advisory_only: true,
            validated_envelope: false,
            candidate_id: cand.id,
            reason: 'Evidence review requires matching current per-candidate attachment digests on export.',
          };
        }
        let recCheck = null;
        if (typeof verifyReceiptFn === 'function' && parsedEvRev.status === 'ready') {
          recCheck = verifyReceiptFn(parsedEvRev, {
            allowStaleSpec: allowStaleSpecR59,
            currentFormSpecSha256: form?.spec_sha256 ?? null,
            expectedCandidateId: cand.id,
          });
          if (!recCheck || recCheck.verified !== true) {
            return {
              status: 'unavailable',
              execution_status: 'unverified_execution_provenance',
              advisory_only: true,
              validated_envelope: false,
              candidate_id: cand.id,
              reason: sanitizeDiagnosticText(recCheck?.reason || 'Evidence review lacks a verified saved execution receipt.'),
            };
          }
        }
        const stampValidated = recCheck?.verified === true ? { validated_envelope: true } : {};
        if (allowStaleSpecR59 && (specChanged || fromHistoricalBundle || recCheck?.stale_spec || parsedEvRev.stale_spec === true)) {
          return {
            ...parsedEvRev,
            ...stampValidated,
            stale_spec: true,
            reviewed_spec_sha256: recCheck?.reviewed_spec_sha256 ?? reviewedSpecSha,
            ...(reviewedSpecSha ? { spec_sha256: reviewedSpecSha } : {}),
            ...(recCheck?.reviewed_at || parsedEvRev.reviewed_at
              ? { reviewed_at: recCheck?.reviewed_at ?? parsedEvRev.reviewed_at }
              : {}),
          };
        }
        return recCheck?.verified === true ? { ...parsedEvRev, ...stampValidated } : parsedEvRev;
      };

      if (cand.evidence_review !== undefined && cand.evidence_review !== null) {
        // P1-17: Inline `evidence_review` already present in batch.json MUST undergo the exact same binding, attachment, and receipt checks!
        cand.evidence_review = verifyAndSanitizeCandidateReview(cand.evidence_review);
      } else {
        const pickReviewFromEvals = (evalRows) => {
          let foundJson = undefined;
          for (const ev of evalRows) {
            if (expectedHtmlSha256 && ev.receipt_json) {
              try {
                const rec = JSON.parse(ev.receipt_json);
                const matchedReceipt = Array.isArray(rec.batch_receipts)
                  ? rec.batch_receipts.find(b => b.batch_html_sha256 === expectedHtmlSha256)
                  : null;
                if (matchedReceipt && Object.hasOwn(matchedReceipt, 'evidence_review_json')) {
                  foundJson = matchedReceipt.evidence_review_json;
                  continue;
                }
              } catch { /* ignore */ }
            }
            if (ev.evidence_review_json) {
              foundJson = ev.evidence_review_json;
            }
          }
          return foundJson;
        };

        const candidateEvals = (expectedBundleSha ? matchingBundleEvals : evals).filter(
          ev => profileRevision === null || profileRevision === undefined || ev.profile_revision === profileRevision,
        );
        let selectedReviewJson = pickReviewFromEvals(candidateEvals);
        let fromHistoricalBundle = false;
        if (!selectedReviewJson && allowStaleSpecR59 && !expectedHtmlSha256 && evals.length > 0) {
          selectedReviewJson = pickReviewFromEvals(evals);
          if (selectedReviewJson) fromHistoricalBundle = true;
        }

        if (selectedReviewJson) {
          try {
            const parsedEvRev = JSON.parse(selectedReviewJson);
            const verified = verifyAndSanitizeCandidateReview(parsedEvRev, { fromHistoricalBundle });
            if (verified) cand.evidence_review = verified;
          } catch { /* ignore */ }
        }
      }
    }
  }
  const packagingForms = store._tableColumns('candidate_forms').has('packaging_redesign_shortlist_json') ? store.db.prepare(`
    SELECT form_id, lifecycle_status, spec_sha256, label, gate1a_result_json, gate1b_result_json, packaging_redesign_shortlist_json
    FROM candidate_forms
    WHERE packaging_redesign_shortlist_json IS NOT NULL
    ORDER BY form_id ASC
  `).all() : [];
  const storedPackagingShortlist = [];
  for (const row of packagingForms) {
    if (!qualifiesForEconomicShortlist(row, { allowPackagingHold: true })) continue;
    try {
      const pkg = JSON.parse(row.packaging_redesign_shortlist_json);
      const trimM = pkg?.redesigned_margin ?? pkg?.trimmed_margin;
      if (
        pkg &&
        pkg.eligible === true &&
        typeof pkg.overshoot_mm === 'number' &&
        Number.isFinite(pkg.overshoot_mm) &&
        pkg.overshoot_mm > 0 &&
        pkg.overshoot_mm <= 10.0001 &&
        typeof trimM === 'number' &&
        Number.isFinite(trimM) &&
        trimM >= 0.30
      ) {
        storedPackagingShortlist.push({
          ...pkg,
          redesigned_margin: trimM,
          trimmed_margin: trimM,
          form_id: row.form_id,
          label: row.label,
          spec_sha256: row.spec_sha256,
        });
      }
    } catch { /* ignore */ }
  }
  return { notesByFormId, storedPackagingShortlist };
}

function runPythonContactSheet({ inputPath, outputPath, manifestOut, title, offline, mode, cols, rows }) {
  const pyArgs = [
    CONTACT_SHEET_SCRIPT,
    '--input', resolve(inputPath),
    '--output', resolve(outputPath),
  ];
  if (manifestOut) pyArgs.push('--manifest-out', resolve(manifestOut));
  if (title) pyArgs.push('--title', title);
  if (mode) pyArgs.push('--mode', mode);
  if (cols !== undefined && cols !== null) pyArgs.push('--cols', String(cols));
  if (rows !== undefined && rows !== null) pyArgs.push('--rows', String(rows));
  if (offline) pyArgs.push('--offline');

  const env = { ...process.env, PYTHONUTF8: '1' };
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  let lastRes = null;
  for (const bin of candidates) {
    const res = spawnSync(bin, pyArgs, { encoding: 'utf8', env });
    if (!res.error || res.error.code !== 'ENOENT') {
      lastRes = res;
      break;
    }
  }
  if (!lastRes) {
    throw new Phase2CliError('未找到可用的 Python 3 解释器（python / python3）。');
  }
  if (lastRes.status !== 0) {
    const detail = sanitizeDiagnosticText((lastRes.stderr || lastRes.stdout || 'contact-sheet 脚本执行失败').trim());
    throw new Phase2CliError(`contact-sheet 渲染失败：${detail}`);
  }
  const stdoutText = (lastRes.stdout || '').trim();
  try {
    return JSON.parse(stdoutText);
  } catch {
    return { ok: true, raw_output: sanitizeDiagnosticText(stdoutText) };
  }
}

function sqlitePaths(path) {
  return path && path !== ':memory:' ? [path, path + '-wal', path + '-shm', path + '-journal'] : [];
}

function checkOperatorPayload(value) {
  if (containsSecretToken(value)) throw new Phase2CliError('输入或回执含有凭据标记，请使用已脱敏的数据。');
  assertNoRawPii(value, 'operator data');
}

// Prepare live receipts in a private SQLite store. Reports and standalone reviews
// can use the same current spec without importing forms or quotes into the owner's DB.
function receiptDirectory(values, spec, path, testHooks) {
  if (values['receipt-store-dir']) return resolve(values['receipt-store-dir']);
  if (spec?.receipt_store_dir) return resolve(dirname(path), spec.receipt_store_dir);
  return testHooks?.codexReceiptDir ?? testHooks?.reportOptions?.receiptStoreDir ?? null;
}

async function prepareReceiptPreview(source, spec, path, profile, values, testHooks, { deferReview = false } = {}) {
  const memory = await openSelectionPreviewStore(source);
  try {
    return prepareLiveBatch({ store: memory, profile, spec, specBaseDir: dirname(path),
      asOfDate: values['as-of'], batchId: values['batch-id'],
      receiptStoreDir: receiptDirectory(values, spec, path, testHooks), testHooks, deferReview });
  } finally {
    memory.close();
  }
}

function workflowSearchOptions(task, rawCap) {
  const maxToolCalls = parseOptionalNonNegSafeInt(rawCap, 'max-tool-calls');
  if (maxToolCalls === undefined) return {};
  if (maxToolCalls < 1 || task !== 'rights-prescreen') throw new Phase2CliError('--max-tool-calls 仅适用于权利预筛，且必须大于零。');
  return { maxToolCalls };
}

function spendReceipt(ledger, attemptId, accountScope) {
  const row = ledger.getAttemptById(attemptId, { accountScope });
  if (!row) return null;
  return {
    attempt_id: row.attempt_id, logical_request_id: row.logical_request_id, provider_response_id: row.provider_response_id,
    model: row.model, status: row.status, content_status: row.content_status, cleanup_status: row.cleanup_status,
    reserved_cents: row.reserved_cents, usage_cost_micros: row.usage_cost_micros,
    provisional_usage_cost_micros: row.provisional_usage_cost_micros ?? null, posted_billed_cents: row.posted_billed_cents,
    input_tokens: row.usage?.input_tokens ?? null, output_tokens: row.usage?.output_tokens ?? null,
    reasoning_tokens: row.usage?.output_tokens_details?.reasoning_tokens ?? null,
    web_search_calls: row.usage?.web_search_calls ?? (row.endpoint === '/v1/decisions' ? 0 : null),
  };
}

function assertLiveBudgetPath(budgetDbPath, testHooks) {
  const isTestRun = Boolean(
    testHooks?.testLedgerOptions?.testMode === true ||
    testHooks?.openAiClientOptions?.testMode === true,
  );
  if (!isTestRun) {
    if (budgetDbPath === ':memory:') {
      throw new Phase2CliError('实时付费 OpenAI 命令禁止使用 :memory: 临时预算账本；请绑定仓库唯一持久化主账本 .local/state/selection.sqlite。');
    }
    const canonicalBudgetDb = resolveCanonicalRepoBudgetDbPath();
    if (pathKey(budgetDbPath) !== pathKey(canonicalBudgetDb)) {
      throw new Phase2CliError(
        `实时付费 OpenAI 命令必须绑定账户唯一主预算账本（${sanitizeDiagnosticText(canonicalBudgetDb)}），禁止使用其他目录或副账本重置 $200 自然月累计额度；如需将选品结果写入独立候选库，请同时传入 --budget-db 指向上述主预算账本。`,
      );
    }
  }
}

async function runLiveCommand(command, values, streams, dbPath, budgetDbPath, accountScope, testHooks) {
  if (values.offline || values['dry-run']) throw new Phase2CliError('该命令执行实时请求，不能与离线参数一起使用。');
  assertLiveBudgetPath(budgetDbPath, testHooks);
  const credentialFile = resolve(requireOption(values['credential-file'], 'credential-file'));
  const submitJsonlPath = command === 'openai-batch-poll' && values['submit-jsonl']
    ? resolve(values['submit-jsonl'])
    : null;
  const recoverTask = command === 'openai-recover' && Boolean(values.task);
  const inputPath = (command === 'openai-cancel' || (command === 'openai-recover' && !recoverTask) || command === 'openai-batch-poll')
    ? null
    : command === 'luna-triage'
      ? resolve(requireOption(values.listings, 'listings'))
      : command === 'luna-1688-rank'
        ? resolve(requireOption(values.input ?? values.listings, 'input'))
        : resolve(requireOption(values.input, 'input'));
  const output = (command === 'openai-cancel' || command === 'openai-recover' || command === 'openai-batch-poll')
    ? values.output
    : requireOption(values.output, 'output');
  const sheets = [values['contact-sheet'] ?? []].flat().map(path => resolve(path));
  const sheet = sheets[0];
  const patentManifest = values['patent-manifest'] && resolve(values['patent-manifest']);
  if (patentManifest && ((!recoverTask && command !== 'openai-task') || values.task !== 'patent-visual-compare')) throw new Phase2CliError('--patent-manifest 仅适用于专利附图比对。');
  const progress = values['progress-file'] && resolve(values['progress-file']);
  const dataInputs = [
    inputPath, submitJsonlPath, submitJsonlPath && submitJsonlPath + '.workflow.json',
    values['workflow-manifest'] && resolve(values['workflow-manifest']), ...sheets, patentManifest,
  ].filter(Boolean);
  const inputs = [credentialFile, ...dataInputs];
  const allProtectedSqlitePaths = [...new Set([...sqlitePaths(dbPath), ...sqlitePaths(budgetDbPath)])];
  if (inputs.some(p => allProtectedSqlitePaths.some(s => isSamePhysicalFileCli(p, s))) ||
      dataInputs.some(p => isSamePhysicalFileCli(p, credentialFile))) throw new Phase2CliError('凭据、输入与数据库需要各自独立的路径。');
  let input = inputPath && await readJsonFileSafe(inputPath, '任务输入文件');
  if (patentManifest) {
    const bound = bindPatentDrawingManifest(input, await readJsonFileSafe(patentManifest, '专利附图清单'), patentManifest,
      { historicalRecovery: Boolean(recoverTask) });
    input = bound.input;
    inputs.push(...bound.files);
  }
  if (input) checkOperatorPayload(input);
  const ledger = openOpenAiBudgetLedger(budgetDbPath, testHooks?.testLedgerOptions);
  let selectionStore;
  let stage;
  try {
    const protectedPaths = [...allProtectedSqlitePaths, ...sqlitePaths(ledger._effectiveRegistryPath), ...inputs];
    if (output) stage = await preflightSingleFileDestination(output, [...protectedPaths, progress]);
    if (progress) {
      const progressStage = await preflightSingleFileDestination(progress, [...protectedPaths, output]);
      await cleanupStagedSingleFile(progressStage);
    }
    const client = new OpenAiClient({ ...testHooks?.openAiClientOptions, ledger, credentialFile });
    const policy = { accountScope, maxRetries: 0 };
    let result, receipts, ok;
    if (command === 'openai-recover' && !recoverTask) {
      const attemptRef = requireOption(values['attempt-id'] ?? values.attempt, 'attempt-id');
      const recovered = await client.recoverPendingResponse(attemptRef, policy);
      const resolvedAttemptId = recovered?.attempt?.attempt_id ?? attemptRef;
      const receipt = spendReceipt(ledger, resolvedAttemptId, accountScope);
      result = {
        recovered: recovered.recovered === true,
        already_settled: recovered.already_settled === true,
        fenced: recovered.fenced === true,
        response_status: recovered.status ?? receipt?.status ?? null,
        receipt,
      };
      ok = recovered.recovered === true && ['completed', 'failed_known', 'rejected'].includes(receipt?.status ?? recovered.status);
    } else if (command === 'openai-batch-poll') {
      const { runOpenAiBatchPollCommand } = await import('./cli/batch-commands.mjs');
      const batchOutcome = await runOpenAiBatchPollCommand({
        values,
        accountScope,
        client,
        ledger,
        policy,
        submitJsonlPath,
        helpers: { Phase2CliError, requireOption, readJsonFileSafe, checkOperatorPayload, spendReceipt },
      });
      result = batchOutcome.result;
      ok = batchOutcome.ok;
    } else if (command === 'openai-cancel') {
      const attemptId = requireOption(values.attempt, 'attempt');
      let response;
      try {
        response = await client.cancelResponse(attemptId, policy);
      } catch (error) {
        if (error.attempt_id !== attemptId || error.not_dispatched ||
            ledger.getAttemptById(attemptId, { accountScope })?.status !== 'pending_recovery') throw error;
        response = { status: 'pending_recovery', error_code: error.code };
      }
      const receipt = spendReceipt(ledger, attemptId, accountScope);
      result = { response_status: response.response_status ?? response.status, receipt,
        ...(response.error_code ? { error_code: response.error_code } : {}) };
      ok = ['completed','failed_known'].includes(receipt?.status);
    } else if (command === 'openai-task' && values.task === 'spec-matcher' && Array.isArray(input)) {
      if (progress) throw new Phase2CliError('打包同行比对通过 SQLite 跟踪各笔单号。');
      selectionStore = openSelectionStore(dbPath, { readOnly: true });
      const { runPeerMatchPacks } = await import('./cli/peer-visual-inputs.mjs');
      result = await runPeerMatchPacks(input, {
        inputPath, output, enabled: true, client, store: selectionStore, batchId: values['batch-id'], sharedLedger: dbPath === budgetDbPath,
        policy: { ...policy, background: values.background !== false, deleteAfterPersist: values['delete-after'] === true },
        readSpend: attempt => spendReceipt(ledger, attempt, accountScope),
        packSize: values['pack-size'] == null ? undefined : Number(values['pack-size']),
        concurrency: values['peer-concurrency'] == null ? undefined : Number(values['peer-concurrency']),
      });
      receipts = result.packets.flatMap(({ receipt }) => receipt.receipt
        ? [{ ...receipt.receipt, reused_from_ledger: receipt.reused_from_ledger === true }] : []);
      ok = result.status === 'ready';
    } else if (command === 'openai-task' || recoverTask) {
      const task = requireOption(values.task, 'task');
      if (!Object.hasOwn(WORKFLOW_RESPONSES_TASKS, task)) throw new Phase2CliError('未知 Terra 任务。');
      const requestOptions = workflowSearchOptions(task, values['max-tool-calls']);
      const recoveryId = recoverTask ? requireOption(values['attempt-id'] ?? values.attempt, 'attempt-id') : null;
      const background = recoverTask || values.background !== false;
      if (progress && !background) throw new Phase2CliError('--progress-file 需要后台任务。');
      Object.assign(policy, { background, deleteAfterPersist: values['delete-after'] === true,
        ...(progress ? { progressFile: progress } : {}) });
      const taskResult = await runOptionalTerraWorkflowTask(task, input, {
        enabled: true, client, requestOptions, policy: { ...policy, recoveryAttemptId: recoveryId },
      });
      if (recoverTask && taskResult.attempt_id !== recoveryId) throw new Phase2CliError('无法将原请求与恢复输入绑定。');
      result = { ...taskResult, reused_from_ledger: taskResult.reused_from_ledger === true,
        receipt: taskResult.attempt_id ? spendReceipt(ledger, taskResult.attempt_id, accountScope) : null };
      ok = taskResult.status === 'ready';
    } else if (command === 'luna-1688-rank') {
      const offers = Array.isArray(input) ? input : (input?.offers ?? input?.items ?? input?.listings);
      if (!Array.isArray(offers) || offers.length === 0 || offers.length > (sheet ? 40 : 200)) {
        throw new Phase2CliError('luna-1688-rank 需要 1 至 200 条 1688 搜索候选（传入 --contact-sheet 时单张最多 40 条）。');
      }
      const targetSpec = input?.target_spec ?? input?.form_spec;
      if (!targetSpec || typeof targetSpec !== 'object') {
        throw new Phase2CliError('luna-1688-rank 输入必须包含 target_spec 对象。');
      }
      const detail = values.detail ?? 'high';
      if (!['low', 'high', 'auto'].includes(detail)) throw new Phase2CliError('--detail 必须为 low、high 或 auto。');
      const cap = BUSINESS_THRESHOLDS.max_1688_factories_to_check;
      const maxFactories = values['max-factories'] !== undefined ? Number(values['max-factories']) : cap;
      if (!Number.isInteger(maxFactories) || maxFactories < 1 || maxFactories > cap) {
        throw new Phase2CliError(`--max-factories 必须为 1..${cap} 的整数。`);
      }
      const sheetBytes = sheet ? await readFile(sheet) : null;
      const sheetMime = sheet && /\.jpe?g$/i.test(sheet) ? 'image/jpeg' : (sheet && /\.webp$/i.test(sheet) ? 'image/webp' : 'image/png');
      const sheetDataUrl = sheetBytes ? `data:${sheetMime};base64,${sheetBytes.toString('base64')}` : undefined;
      const reqs = build1688SearchRankingDecisionsRequests({
        offers,
        targetSpec,
        ...(sheetDataUrl ? { contactSheetDataUrl: sheetDataUrl } : {}),
        imageDetail: detail,
      });
      const archivedReqs = buildArchived1688SearchRankingDecisionsRequests({
        offers,
        targetSpec,
        ...(sheetDataUrl ? { contactSheetDataUrl: sheetDataUrl } : {}),
        imageDetail: detail,
      });
      const baseLogicalId = 'luna-1688-' + sha256Hex(canonicalJson([
        accountScope,
        offers,
        targetSpec,
        sheetBytes ? sha256Hex(sheetBytes) : null,
        detail,
      ])).slice(0, 32);
      const rawResponses = [];
      const usedRequests = [];
      receipts = [];
      for (let i = 0; i < reqs.length; i += 1) {
        const archivedReq = reqs.length === archivedReqs.length ? archivedReqs[i] : null;
        const response = await executeIdempotentTask({
          client,
          task: command,
          input,
          request: reqs[i],
          archivedRequests: archivedReq ? [archivedReq] : [],
          policy,
          legacyIds: [`${baseLogicalId}-chunk-${i + 1}`],
        });
        receipts.push({ ...spendReceipt(ledger, response.attempt_id, accountScope), reused_from_ledger: response.reused_from_ledger === true });
        if (response.status !== 'completed' || (response.usable === false && response.content_status !== 'refused')) {
          result = { status: response.status, reason: response.reason ?? response.status, receipts, candidate_eliminated: false,
            comparable_offers_exhausted: false };
          break;
        }
        const ansList = response?.answers ?? response?.decisions ?? response?.response?.answers ?? response?.response?.decisions;
        const matchedArchived = archivedReq && Array.isArray(ansList) && ansList.length === archivedReq.questions.length &&
          ansList.length !== reqs[i].questions.length;
        usedRequests.push(matchedArchived ? archivedReq : reqs[i]);
        rawResponses.push(response);
      }
      if (!result) {
        const ranked = parse1688SearchRankingDecisionsResponses(offers, rawResponses, {
          requests: usedRequests, contactSheetDataUrl: sheetDataUrl ?? null, searchPages: input.search_pages,
          maxFactoriesToOpen: maxFactories,
        });
        result = { ...ranked, target_scope: workflowScope(input), request_count: reqs.length, receipts };
      }
      ok = result.valid === true;
    } else {
      const listings = Array.isArray(input) ? input : input?.listings ?? input?.candidates ?? input?.items;
      if (!Array.isArray(listings) || !listings.length ||
          (sheets.length ? sheets.length !== Math.ceil(listings.length / MAX_CONTACT_SHEET_TILES) : listings.length > 200)) {
        throw new Phase2CliError('按列表顺序为每组最多 16 行提供一张 4×4 拼图。无拼图的元数据模式支持 1 至 200 行。');
      }
      const detail = values.detail ?? 'high';
      if (!['low','high','auto'].includes(detail)) throw new Phase2CliError('--detail 必须为 low、high 或 auto。');
      const sheetBytes = await Promise.all(sheets.map(path => readFile(path)));
      const images = sheetBytes.map(bytes => 'data:image/png;base64,' + bytes.toString('base64'));
      const candidates = listings.map((row, i) => ({
        ...row, candidate_id: row.candidate_id ?? row.asin ?? row.id,
        ...(sheet ? { tile_index: row.tile_index ?? row.idx ?? (i % MAX_CONTACT_SHEET_TILES) + 1 } : {}),
      }));
      const legacyTriageId = legacyLunaTriageId({ accountScope, candidates, input, sheetBytes, detail });
      receipts = [];
      const triage = await runOptionalStage12LunaTriage({ enabled: true, client, policy, candidates,
        decisionExecutor: async (request, index, archivedRequest = null) => {
          const response = await executeIdempotentTask({
            client,
            task: command,
            input,
            request,
            archivedRequests: archivedRequest ? [archivedRequest] : [],
            policy,
            legacyIds: sheets.length > 1 ? [] : [`${legacyTriageId}-chunk-${index + 1}`],
          });
          receipts.push({ ...spendReceipt(ledger, response.attempt_id, accountScope), reused_from_ledger: response.reused_from_ledger === true });
          return response;
        },
        ...(images.length > 1 ? { contactSheetDataUrls: images } : { contactSheetDataUrl: images[0] ?? null }),
        imageDetail: detail, targetSpec: input.target_spec, gate0Config: input.gate0_options });
      const peerIds = new Set(triage.triage?.items.filter(r => r.gate0_status === 'allowed' && r.visual_cluster === 'exact_peer')
        .map(r => r.candidate_id));
      const peers = candidates.filter(r => peerIds.has(r.candidate_id)).map(r => ({ ...r, asin: r.asin ?? r.candidate_id }));
      const bandOptions = { ...input.options, gate0_config: input.gate0_options ?? input.options?.gate0_config };
      const analysis = analyzeMainstreamPriceBand(peers, bandOptions);
      const tightened_clusters = peers.length ? tightenClusterBands(analysis, [{ cluster_id: 'exact_peer', asins: peers.map(p => p.asin) }], bandOptions) : null;
      if (triage.current_chunk?.attempt_id && !receipts.some(row => row.attempt_id === triage.current_chunk.attempt_id)) {
        receipts.push(spendReceipt(ledger, triage.current_chunk.attempt_id, accountScope));
      }
      result = { ...triage, analysis, tightened_clusters, receipts };
      ok = triage.status === 'ready';
    }
    if (Array.isArray(receipts) && receipts.length) {
      result.reused_from_ledger = receipts.every(receipt => receipt?.reused_from_ledger === true);
      if (result.reused_from_ledger) result.usage_cost_micros = 0;
    }
    const out = { ok, command, ...result };
    checkOperatorPayload(out);
    if (stage) await commitStagedSingleFile(stage, Buffer.from(JSON.stringify(out, null, 2) + '\n'));
    streams.stdout.write(JSON.stringify(output ? { ok, command, output: sanitizeCliDisplayPath(output),
      ...(result.receipt ? { receipt: result.receipt } : {}), ...(receipts ? { receipts } : {}),
      ...(result.progress_error ? { progress_error: result.progress_error } : {}),
      ...(result.reason ? { reason: result.reason } : {}) } : out, null, 2) + '\n');
    return ok ? 0 : 2;
  } finally {
    await cleanupStagedSingleFile(stage);
    selectionStore?.close();
    ledger.close();
  }
}

export async function runPhase2Cli(
  args = process.argv.slice(2),
  streams = { stdout: process.stdout, stderr: process.stderr },
  testHooks = null,
) {
  try {
    const command = args[0];
    if (!command || command === '--help' || command === '-h') {
      streams.stdout.write(USAGE);
      return 0;
    }

    const rest = args.slice(1);
    let parsed;
    try {
      parsed = parseArgs({
        args: rest,
        strict: true,
        allowNegative: true,
        allowPositionals: false,
        options: {
          db: { type: 'string' },
          input: { type: 'string' },
          ...(command === 'assemble-live-batch' ? { spec: { type: 'string' } } : {}),
          output: { type: 'string' },
          'manifest-out': { type: 'string' },
          title: { type: 'string' },
          ...(command === 'prepare-peer-sheets' ? { target: { type: 'string' } } : {}),
          ...(command === 'prepare-peer-spec-match' ? {
            asin: { type: 'string' }, 'target-photo': { type: 'string', multiple: true }, 'peer-photo': { type: 'string', multiple: true },
          } : {}),
          offline: { type: 'boolean' },
          mode: { type: 'string' },
          cols: { type: 'string' },
          rows: { type: 'string' },
          budget: { type: 'string' },
          recovery: { type: 'string', multiple: true },
          ledger: { type: 'string', multiple: true },
          assets: { type: 'string' },
          batch: { type: 'string' },
          profile: { type: 'string' },
          discovery: { type: 'string' },
          'verify-result': { type: 'string' },
          'verify-html': { type: 'string' },
          'login-verified': { type: 'boolean' },
          'reconcile-crashed': { type: 'boolean' },
          city: { type: 'string' },
          quantity: { type: 'string' },
          sku: { type: 'string' },
          validity: { type: 'string' },
          'as-of': { type: 'string' },
          form: { type: 'string' },
          'profile-revision': { type: 'string' },
          attempt: { type: 'string' },
          ...(command === 'openai-recover' ? { 'attempt-id': { type: 'string' } } : {}),
          status: { type: 'string' },
          note: { type: 'string' },
          'sif-units': { type: 'string' },
          'ss-mcp-units': { type: 'string' },
          'ss-web-units': { type: 'string' },
          'exa-calls': { type: 'string' },
          'exa-units': { type: 'string' },
          'confirmed-zero-charge': { type: 'boolean' },
          'legacy-budget': { type: 'string' },
          enable: { type: 'boolean' },
          gate4: { type: 'boolean' },
          disable: { type: 'boolean' },
          'confirm-auto-recharge-off': { type: 'boolean' },
          'confirm-hard-limit': { type: 'boolean' },
          'monthly-limit-cents': { type: 'string' },
          'same-month-pending-buffer-cents': { type: 'string' },
          'credential-file': { type: 'string' },
          'contact-sheet': { type: 'string', multiple: command === 'luna-triage' },
          'patent-manifest': { type: 'string' },
          'progress-file': { type: 'string' },
          'max-tool-calls': { type: 'string' },
          'delete-after': { type: 'boolean' },
          background: { type: 'boolean' },
          detail: { type: 'string' },
          listings: { type: 'string' },
          since: { type: 'string' },
          'account-scope': { type: 'string' },
          month: { type: 'string' },
          'usage-cost-micros': { type: 'string' },
          'posted-billed-cents': { type: 'string' },
          'provider-response-id': { type: 'string' },
          task: { type: 'string' },
          ...(command === 'openai-task' ? {
            'pack-size': { type: 'string' },
            'peer-concurrency': { type: 'string' },
          } : {}),
          packet: { type: 'string' },
          model: { type: 'string' },
          effort: { type: 'string' },
          'service-tier': { type: 'string' },
          'form-spec-sha256': { type: 'string' },
          image: { type: 'string', multiple: true },
          ...(command === 'prune-local' ? {
            apply: { type: 'boolean' }, 'allow-path': { type: 'string', multiple: true }, 'scratch-dir': { type: 'string', multiple: true },
          } : {}),
          'dry-run': { type: 'boolean' },
          'allow-synthetic': { type: 'boolean' },
          'codex-bin': { type: 'string' },
          'budget-db': { type: 'string' },
          force: { type: 'boolean' },
          dir: { type: 'string' },
          port: { type: 'string' },
          once: { type: 'boolean' },
          check: { type: 'boolean' },
          'batch-id': { type: 'string' },
          'submit-jsonl': { type: 'string' },
          'workflow-manifest': { type: 'string' },
          'download-output': { type: 'boolean' },
          'persist-file': { type: 'string' },
          'report-dir': { type: 'string' },
          'receipt-store-dir': { type: 'string' },
          list: { type: 'boolean' },
          summary: { type: 'boolean' },
          'confirm-owner': { type: 'boolean' },
          'exclude-demo': { type: 'boolean' },
          'from-store': { type: 'boolean' },
          ...(command === 'daily-batch' ? { recheck: { type: 'string' } } : {}),
          ...(['single-product', 'single-dive'].includes(command) ? { rescan: { type: 'boolean' } } : {}),
          limit: { type: 'string' },
          ...(['selection-agent-loop','resume','record-card-step'].includes(command) ? {
            'max-waves': { type: 'string' },
            'resume-surface': { type: 'string' },
            'step5-concurrency': { type: 'string' }, stop: { type: 'boolean' }, run: { type: 'boolean' },
            'reservoir-id': { type: 'string' }, step: { type: 'string' },
          } : {}),
          'pending-pool': { type: 'boolean' },
          'include-shown': { type: 'boolean' },
          patent: { type: 'string' },
          'max-figures': { type: 'string' },
          'max-factories': { type: 'string' },
          'batch-out': { type: 'string' },
        },
      });
    } catch {
      throw new Phase2CliError(`参数无效。\n${USAGE.trim()}`);
    }

    const { values } = parsed;

    if (command === 'prune-local') {
      const { pruneLocal } = await import('./cli/prune-local.mjs');
      const result = pruneLocal(testHooks?.repoRoot ?? resolve(THIS_DIR, '..'), {
        apply: values.apply, dryRun: values['dry-run'], allowPaths: values['allow-path'], scratchDirs: values['scratch-dir'],
      });
      streams.stdout.write(JSON.stringify(result, null, 2) + '\n');
      return 0;
    }

    // Stateless commands that do not require SQLite.
    if (STATELESS_COMMANDS.has(command)) {
      if (command === 'prepare-peer-sheets' || command === 'prepare-peer-spec-match') {
        const { runPreparePeerInputsCommand } = await import('./cli/peer-visual-inputs.mjs');
        const result = await runPreparePeerInputsCommand(command, values, { requireOption, readJsonFileSafe, writeSingleFileSafe, checkOperatorPayload });
        streams.stdout.write(`${stringifyCliJson({ ok: true, command, ...result })}\n`);
        return 0;
      }
      if (command === 'fetch-patent-drawings') {
        const patentId = requireOption(values.patent, 'patent');
        const outDir = resolve(requireOption(values.dir, 'dir'));
        // Old invocations may still supply this hint. Every comparison receives all official views.
        if (values['max-figures'] !== undefined &&
            !(Number.isSafeInteger(Number(values['max-figures'])) && Number(values['max-figures']) > 0)) {
          throw new Phase2CliError('--max-figures 必须为正整数。');
        }
        let fetched;
        const observedAt = new Date().toISOString();
        try {
          fetched = await fetchPublicUsDesignPatentDrawings(patentId, {
            outputDir: outDir,
            ...(typeof testHooks?.fetchImpl === 'function' ? { fetchImpl: testHooks.fetchImpl } : {}),
          });
        } catch (error) {
          if (!error.view_gaps?.includes('official_patent_views')) throw error;
          const gap = { ok: false, command, observed_at: observedAt, patent_id: error.patent_id, canonical_id: error.canonical_id,
            patent_url: error.patent_url, legal_status_hint: error.legal_status_hint, drawing_set_complete: false,
            figure_count: 0, figure_urls: [], figure_sha256s: [], saved_files: [], view_gaps: error.view_gaps };
          const json = `${stringifyCliJson(gap)}\n`;
          if (values.output) await writeSingleFileSafe(resolve(values.output), Buffer.from(json, 'utf8'), []);
          streams.stdout.write(json);
          streams.stderr.write(`${sanitizeDiagnosticText(error.message)}\n`);
          return 2;
        }
        const manifestOut = {
          ok: true,
          command,
          observed_at: observedAt,
          patent_id: fetched.patent_id,
          canonical_id: fetched.canonical_id,
          patent_url: fetched.patent_url,
          legal_status_hint: fetched.legal_status_hint,
          figure_count: fetched.figure_urls.length,
          figure_urls: fetched.figure_urls,
          figure_sha256s: fetched.figure_sha256s,
          drawing_set_complete: true,
          ...(fetched.pdf_url ? { pdf_url: fetched.pdf_url } : {}),
          saved_files: fetched.saved_paths.map(p => sanitizeCliDisplayPath(p)),
        };
        checkOperatorPayload(manifestOut);
        const json = `${stringifyCliJson(manifestOut)}\n`;
        if (values.output) {
          await writeSingleFileSafe(resolve(values.output), Buffer.from(json, 'utf8'), fetched.saved_paths);
        }
        streams.stdout.write(json);
        return 0;
      }

      if (command === 'profit-check') {
        const inputPath = resolve(requireOption(values.input, 'input'));
        const spec = await readJsonFileSafe(inputPath, '快速利润体检输入文件');
        checkOperatorPayload(spec);
        const healthcheck = runFastProfitHealthcheck2027(spec);
        const out = { ok: true, command, healthcheck };
        checkOperatorPayload(out);
        const json = `${stringifyCliJson(out)}\n`;
        if (values.output) {
          await writeSingleFileSafe(resolve(values.output), Buffer.from(json, 'utf8'), [inputPath]);
        }
        streams.stdout.write(json);
        return 0;
      }

      if (command === 'openai-preflight') {
        const inputPath = resolve(requireOption(values.input, 'input'));
        const spec = await readJsonFileSafe(inputPath, '付费 OpenAI 预检输入文件');
        checkOperatorPayload(spec);
        let items = Array.isArray(spec?.candidates) ? spec.candidates : [spec];
        if (isSelectionReceiptBatch(spec)) {
          const profile = await readJsonFileSafe(values.profile ?? DEFAULT_R59_PROFILE_PATH, '评分配置文件');
          const source = values.db && values.db !== ':memory:'
            ? openSelectionStore(resolve(values.db), { readOnly: true, useImmutableSnapshot: true })
            : null;
          try {
            items = (await prepareReceiptPreview(source, spec, inputPath, profile, values, testHooks)).boundBatch.candidates;
          } finally {
            source?.close();
          }
        }
        const results = items.map(item => preflightCandidateForPaidOpenAi(item));
        const out = {
          ok: true,
          command,
          all_eligible: results.every(r => r.eligible_for_paid_openai === true),
          results,
        };
        checkOperatorPayload(out);
        const json = `${stringifyCliJson(out)}\n`;
        if (values.output) {
          await writeSingleFileSafe(resolve(values.output), Buffer.from(json, 'utf8'), [inputPath]);
        }
        streams.stdout.write(json);
        return 0;
      }

      if (command === 'rate-lookup') {
        const inputPath = resolve(requireOption(values.input, 'input'));
        const spec = await readJsonFileSafe(inputPath, '表外官网费率查证输入文件');
        checkOperatorPayload(spec);
        const persistPath = values['persist-file'] ? resolve(values['persist-file']) : null;
        let out;
        if (typeof spec?.official_source_url === 'string' && spec.official_source_url.trim()) {
          const registered = registerSupplementalOutOfTableRule2027(spec, {
            test_price_usd: spec.test_price_usd ?? null,
          });
          let persistedFileSha = null;
          if (persistPath) {
            let existingRegistry = { schema_version: 1, rules: {} };
            if (existsSync(persistPath)) {
              const rawPrev = await readJsonFileSafe(persistPath, '表外费率沉淀文件');
              if (rawPrev && typeof rawPrev === 'object' && !Array.isArray(rawPrev)) {
                existingRegistry = {
                  schema_version: 1,
                  rules: rawPrev.rules && typeof rawPrev.rules === 'object' ? { ...rawPrev.rules } : {},
                };
              }
            }
            existingRegistry.rules[registered.rule.canonical_key] = registered.rule;
            persistedFileSha = await writeSingleFileSafe(
              persistPath,
              Buffer.from(`${JSON.stringify(existingRegistry, null, 2)}\n`, 'utf8'),
              [inputPath],
            );
          }
          out = {
            ok: true,
            command,
            mode: 'verified_rule_registered',
            rule: registered.rule,
            ...(registered.sample_referral_calculation ? { sample_referral_calculation: registered.sample_referral_calculation } : {}),
            ...(persistPath ? {
              persisted_file: sanitizeCliDisplayPath(persistPath),
              persisted_sha256: persistedFileSha,
            } : {}),
          };
        } else {
          out = {
            ok: true,
            command,
            mode: 'lookup_directive',
            directive: buildOutOfTableLookupDirective({
              reason: spec?.reason ?? 'Category or tiered referral schedule not yet in local 2027 rate table.',
              fee_category: spec?.fee_category ?? null,
              asin: spec?.asin ?? spec?.comparable_asin ?? null,
            }),
          };
        }
        checkOperatorPayload(out);
        const json = `${JSON.stringify(out, null, 2)}\n`;
        if (values.output) {
          await writeSingleFileSafe(
            resolve(values.output),
            Buffer.from(json, 'utf8'),
            [inputPath, ...(persistPath ? [persistPath] : [])],
          );
        }
        streams.stdout.write(json);
        return 0;
      }
      if (command === 'ingest-trial') {
        const inputPath = resolve(requireOption(values.input, 'input'));
        const profilePath = resolve(requireOption(values.profile, 'profile'));
        const spec = await readJsonFileSafe(inputPath, '试跑摄入规格文件');
        const profile = await readJsonFileSafe(profilePath, '评分配置文件');
        const {
          raw_receipt_files: _rf,
          expected_raw_sha256s: _er,
          non_ledger_auxiliary_files: _na,
          ledger_db_path: _ld,
          ...specBodyRaw
        } = spec ?? {};
        const sanitizedCandidates = Array.isArray(specBodyRaw.candidates)
          ? specBodyRaw.candidates.map(entry => {
              if (!entry || typeof entry !== 'object') return entry;
              const { raw_receipt_files: _crf, ...restEntry } = entry;
              return restEntry;
            })
          : specBodyRaw.candidates;
        checkOperatorPayload({ ...specBodyRaw, candidates: sanitizedCandidates });
        const rawReceiptPaths = Array.isArray(spec?.raw_receipt_files)
          ? spec.raw_receipt_files.map(fp => resolve(dirname(inputPath), String(fp)))
          : [];
        const optLedgerDb = values.db && values.db !== ':memory:' ? resolve(values.db) : null;
        const {
          batch,
          scored,
          verified_raw_asin_count,
          per_candidate_verified_asin_counts,
          verified_receipt_sha256s,
          isolated_candidates,
        } = ingestTrialSpecification(
          spec,
          profile,
          {
            baseDir: dirname(inputPath),
            allowSyntheticWithoutReceipts: values['allow-synthetic'] === true,
            ledgerDbPath: optLedgerDb,
          },
        );
        checkOperatorPayload(batch);
        let outSha = null;
        if (values.output) {
          const outPath = resolve(values.output);
          outSha = await writeSingleFileSafe(
            outPath,
            Buffer.from(`${JSON.stringify(batch, null, 2)}\n`, 'utf8'),
            [inputPath, profilePath, ...(optLedgerDb ? [optLedgerDb] : []), ...rawReceiptPaths],
          );
        }
        const out = {
          ok: true,
          command,
          profile_revision: scored.profile_revision,
          verified_raw_asin_count,
          per_candidate_verified_asin_counts,
          verified_receipt_count: Object.keys(verified_receipt_sha256s ?? {}).length,
          isolated_candidates: Array.isArray(isolated_candidates) ? isolated_candidates : [],
          summary: scored.summary,
          ...(values.output ? {
            output_path: sanitizeCliDisplayPath(values.output),
            output_sha256: outSha,
          } : {}),
        };
        streams.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
        return 0;
      }

      if (command === 'solve-min-price') {
        const inputPath = resolve(requireOption(values.input, 'input'));
        const spec = await readJsonFileSafe(inputPath, '定价输入文件');
        const { quote, mature_price_band, ...assumptions } = spec;
        if (quote && assumptions.fx_cny_per_usd != null && quote.fx_cny_per_usd != null &&
            assumptions.fx_cny_per_usd !== quote.fx_cny_per_usd) throw new Phase2CliError('场景汇率与报价汇率不一致。');
        const solution = solveMinPriceForMargin2027({ ...assumptions,
          min_retail_price_usd: Math.max(29.99, assumptions.min_retail_price_usd ?? 29.99),
          ...(quote ? { landed_domestic_quote: quote, fx_cny_per_usd: quote.fx_cny_per_usd ?? assumptions.fx_cny_per_usd } : {}),
        });
        const price = solution.feasible_min_price_usd ?? null;
        const band = mature_price_band?.regular_band_reference ?? mature_price_band?.band ?? mature_price_band;
        const comparable = Number.isFinite(price) && Number.isFinite(band?.p25_usd) &&
          Number.isFinite(band?.p75_usd) && band.p25_usd > 0 && band.p25_usd <= band.p75_usd;
        const comparison = comparable ? (price < band.p25_usd ? 'below_band' : price > band.p75_usd ? 'above_band' : 'within_band') : null;
        const out = {
          ok: true,
          command,
          calculator_name_zh: solution.calculator_name_zh ?? CALCULATOR_1688_FLOOR_PRICE_NAME_ZH,
          ...(solution.cost_basis ? { cost_basis: solution.cost_basis } : {}),
          ...(solution.bare_goods_disclosure ? { bare_goods_disclosure: solution.bare_goods_disclosure } : {}),
          ...(solution.advisory_replenishment_note ? { advisory_replenishment_note: solution.advisory_replenishment_note } : {}),
          solution,
          min_retail_price_for_30pct_usd: solution.margin_floor === 0.30 ? price : null,
          mature_band_comparison: comparison,
        };
        const json = JSON.stringify(out, null, 2) + '\n';
        if (values.output) await writeSingleFileSafe(values.output, Buffer.from(json), [inputPath]);
        streams.stdout.write(json);
        return 0;
      }
      if (command === 'price-band') {
        const inputPath = resolve(requireOption(values.input, 'input'));
        const payload = await readJsonFileSafe(inputPath, '价位带输入文件');
        const rawListings = Array.isArray(payload) ? payload : payload.listings;
        let extraKeepaPayloads = Array.isArray(payload?.keepa_receipts) ? [...payload.keepa_receipts] : [];
        if (Array.isArray(payload?.raw_receipt_files)) {
          for (const relFp of payload.raw_receipt_files) {
            extraKeepaPayloads.push(await readJsonFileSafe(resolve(dirname(inputPath), String(relFp)), 'Keepa 原始回执'));
          }
        }
        const listings = extraKeepaPayloads.length > 0
          ? mergeKeepaPayloadsIntoPeerListings(rawListings, extraKeepaPayloads, { as_of_date: payload?.options?.as_of_date ?? null })
          : rawListings;
        const pbRev = values['profile-revision'] !== undefined
          ? Number(values['profile-revision'])
          : (payload?.profile_revision ?? payload?.options?.profile_revision);
        if (pbRev !== undefined && (!Number.isInteger(pbRev) || pbRev < 59)) {
          throw new Phase2CliError('--profile-revision 必须为 >= 59 的整数（r50–r58 已冻结归档至 Git 标签 archive/r50-r58-frozen-replay-20261125）。');
        }
        const gate0Opts = {
          ...(payload?.gate0_options ?? payload?.options?.gate0_config ?? {}),
          ...(pbRev !== undefined ? { profile_revision: pbRev } : {}),
        };
        const bandOpts = {
          ...(payload?.options ?? {}),
          ...(pbRev !== undefined ? { profile_revision: pbRev } : {}),
        };
        const gate0 = payload?.category_check
          ? evaluateGate0CategoryBoundary(payload.category_check, gate0Opts)
          : null;
        const analysis = analyzeMainstreamPriceBand(listings, bandOpts);
        const tightened = Array.isArray(payload?.clusters) && payload.clusters.length > 0
          ? tightenClusterBands(analysis, payload.clusters, bandOpts)
          : null;
        const out = {
          ok: true,
          command,
          ...(gate0 ? { gate0 } : {}),
          analysis,
          ...(tightened ? { tightened_clusters: tightened } : {}),
        };
        if (values.output) {
          const outPath = resolve(values.output);
          await writeSingleFileSafe(outPath, Buffer.from(`${JSON.stringify(out, null, 2)}\n`, 'utf8'), [inputPath]);
        }
        streams.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
        return 0;
      }

      if (command === 'contact-sheet') {
        const inputPath = resolve(requireOption(values.input, 'input'));
        const outputPath = resolve(requireOption(values.output, 'output'));
        const manifestOut = values['manifest-out'] ? resolve(values['manifest-out']) : null;
        if (pathKey(outputPath) === pathKey(inputPath) || (manifestOut && pathKey(manifestOut) === pathKey(inputPath))) {
          throw new Phase2CliError('联系表输出或清单路径不能覆盖输入文件；请选择不同的输出路径。');
        }
        const sheetMode = values.mode ? values.mode.trim().toLowerCase() : null;
        if (sheetMode !== null && !['auto', 'amazon', '1688'].includes(sheetMode)) {
          throw new Phase2CliError('--mode 仅支持 auto、amazon 或 1688。');
        }
        const parsePositiveGridInt = (rawVal, flag) => {
          if (rawVal === undefined) return null;
          if (!/^\d+$/.test(String(rawVal).trim())) throw new Phase2CliError(`--${flag} 必须为正整数。`);
          const n = Number(rawVal);
          if (!Number.isSafeInteger(n) || n < 1) throw new Phase2CliError(`--${flag} 必须为正整数。`);
          return n;
        };
        const cols = parsePositiveGridInt(values.cols, 'cols');
        const rows = parsePositiveGridInt(values.rows, 'rows');
        const rendered = runPythonContactSheet({
          inputPath,
          outputPath,
          manifestOut,
          title: values.title ?? null,
          offline: values.offline === true,
          mode: sheetMode,
          cols,
          rows,
        });
        streams.stdout.write(`${JSON.stringify({ ok: true, command, rendered }, null, 2)}\n`);
        return 0;
      }

      if (command === 'sp-api-calibrate') {
        const inputPath = resolve(requireOption(values.input, 'input'));
        const spec = await readJsonFileSafe(inputPath, 'SP-API 终审校参输入文件');
        const calibration = extractSpApiFinalistCalibration({
          asin: spec.asin ?? null,
          marketplace_id: spec.marketplace_id ?? spec.marketplaceId ?? 'ATVPDKIKX0DER',
          currency: spec.currency ?? 'USD',
          catalogItemRaw: spec.catalogItemRaw ?? spec.catalog_item ?? spec.catalogItem ?? null,
          feesEstimateRaw: spec.feesEstimateRaw ?? spec.fees_estimate ?? spec.feesEstimate ?? null,
          restrictionsRaw: spec.restrictionsRaw ?? spec.listings_restrictions ?? spec.listingsRestrictions ?? null,
          conditionType: spec.conditionType,
          sellerSpriteCachedRow: spec.sellerSpriteCachedRow ?? spec.seller_sprite_pkg ?? spec.sellerSpritePkg ?? null,
          price_usd: spec.price_usd ?? spec.priceUsd ?? null,
          expected_package_quantity: spec.expected_package_quantity ?? spec.expectedPackageQuantity ?? null,
          target_is_own_white_label: spec.target_is_own_white_label !== false,
          is_apparel: spec.is_apparel,
          is_shoes: spec.is_shoes,
          is_apparel_or_shoes: spec.is_apparel_or_shoes,
          is_dangerous_goods: spec.is_dangerous_goods,
          is_sipp: spec.is_sipp,
          fee_category: spec.fee_category ?? null,
        });
        const out = { ok: true, command, calibration };
        const json = `${JSON.stringify(out, null, 2)}\n`;
        if (values.output) {
          await writeSingleFileSafe(resolve(values.output), Buffer.from(json, 'utf8'), [inputPath]);
        }
        streams.stdout.write(json);
        return 0;
      }

      if (command === 'serve-report') {
        const rawDir = values.dir ?? values['report-dir'] ?? values.input;
        const rootDir = resolve(requireOption(rawDir, 'dir'));
        let rootReal;
        try {
          const st = statSync(rootDir);
          if (!st.isDirectory()) throw new Phase2CliError('--dir 必须指向已导出的报告目录。');
          rootReal = realpathSync(rootDir);
        } catch (err) {
          if (err instanceof Phase2CliError) throw err;
          throw new Phase2CliError(`无法读取报告目录（${ioCode(err)}）。`);
        }
        const requestedPort = values.port !== undefined
          ? Number(values.port)
          : (values.check === true || values.once === true ? 0 : 4178);
        if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
          throw new Phase2CliError('--port 必须为 0..65535 的整数。');
        }
        const mimeByExt = {
          '.html': 'text/html; charset=utf-8',
          '.json': 'application/json; charset=utf-8',
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.webp': 'image/webp',
          '.svg': 'image/svg+xml',
          '.css': 'text/css; charset=utf-8',
        };
        let servedCount = 0;
        const server = createServer((req, res) => {
          try {
            const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
            const relPath = decodeURIComponent(urlObj.pathname === '/' ? '/index.html' : urlObj.pathname).replace(/^\/+/, '');
            const candidatePath = resolve(rootReal, relPath || 'index.html');
            const realTarget = realpathSync(candidatePath);
            const relCheck = relative(rootReal, realTarget);
            if (relCheck.startsWith('..') || isAbsolute(relCheck) || !statSync(realTarget).isFile()) {
              res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
              res.end('Not Found');
              return;
            }
            const ext = extname(realTarget).toLowerCase();
            const body = readFileSync(realTarget);
            res.writeHead(200, {
              'Content-Type': mimeByExt[ext] ?? 'application/octet-stream',
              'Cache-Control': 'no-store',
            });
            res.end(body);
          } catch {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not Found');
          } finally {
            servedCount += 1;
            if (values.once === true && servedCount >= 1) {
              setImmediate(() => server.close());
            }
          }
        });
        await new Promise((resolveListen, rejectListen) => {
          server.once('error', rejectListen);
          server.listen(requestedPort, '127.0.0.1', () => {
            server.removeListener('error', rejectListen);
            resolveListen();
          });
        });
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
        const previewUrl = `http://127.0.0.1:${actualPort}/index.html`;
        if (values.check === true) {
          try {
            const resp = await fetch(previewUrl);
            const textBody = await resp.text();
            if (resp.status !== 200 || !textBody.includes('<html')) {
              throw new Phase2CliError(`本地预览自检失败（HTTP ${resp.status}）。`);
            }
            streams.stdout.write(`${JSON.stringify({
              ok: true,
              command,
              url: previewUrl,
              port: actualPort,
              verified_http_status: resp.status,
              byte_length: Buffer.byteLength(textBody, 'utf8'),
            }, null, 2)}\n`);
            return 0;
          } finally {
            await new Promise(r => server.close(() => r()));
          }
        }
        streams.stdout.write(`${JSON.stringify({
          ok: true,
          command,
          url: previewUrl,
          port: actualPort,
          root_dir: sanitizeCliDisplayPath(rootDir),
        }, null, 2)}\n`);
        await new Promise(resolveClose => {
          const shutdown = () => server.close(() => resolveClose());
          process.once('SIGINT', shutdown);
          process.once('SIGTERM', shutdown);
          server.once('close', resolveClose);
        });
        return 0;
      }

      if (command === 'openai-batch-build') {
        const { runOpenAiBatchBuildCommand } = await import('./cli/batch-commands.mjs');
        return await runOpenAiBatchBuildCommand({
          values,
          streams,
          helpers: {
            Phase2CliError,
            requireOption,
            readJsonFileSafe,
            preflightSingleFileDestination,
            commitStagedSingleFile,
            cleanupStagedSingleFile,
            writeSingleFileSafe,
            sanitizeCliDisplayPath,
            workflowSearchOptions,
          },
        });
      }

      if (command === 'redteam-review') {
        const packetPath = resolve(requireOption(values.packet, 'packet'));
        const outputPath = resolve(requireOption(values.output, 'output'));
        const effort = values.effort ? values.effort.trim() : 'max';
        if (effort !== null && !['xhigh', 'max'].includes(effort)) {
          throw new Phase2CliError('--effort 必须为 xhigh 或 max。');
        }
        const imagePaths = (values.image ?? []).map(p => resolve(p));
        const isOffline = values.offline === true;
        const isDryRun = values['dry-run'] === true || isOffline;
        const mockExecutor = typeof testHooks?.codexMockExecutor === 'function' ? testHooks.codexMockExecutor : null;
        const testReceiptDir = receiptDirectory(values, null, packetPath, testHooks) ?? undefined;
        const codexBin = values['codex-bin'] ? values['codex-bin'].trim() : undefined;
        const protectedCodexPaths = [];
        if (codexBin && (codexBin.includes('/') || codexBin.includes('\\') || existsSync(resolve(codexBin)))) {
          protectedCodexPaths.push(resolve(codexBin));
        }
        if (!isDryRun && !mockExecutor) {
          try {
            const resolvedTarget = resolveCodexCommand(codexBin ?? 'codex', { env: process.env, testMode: false });
            if (resolvedTarget?.command) protectedCodexPaths.push(resolvedTarget.command);
            if (resolvedTarget?.resolvedShimPath) protectedCodexPaths.push(resolvedTarget.resolvedShimPath);
            if (resolvedTarget?.resolvedTargetPath) protectedCodexPaths.push(resolvedTarget.resolvedTargetPath);
            for (const arg of resolvedTarget?.prefixArgs ?? []) {
              if (typeof arg === 'string' && existsSync(arg)) protectedCodexPaths.push(resolve(arg));
            }
          } catch {
            // Let runCodexEvidenceReview produce the canonical resolution/install diagnostic if binary is missing/untrusted.
          }
        }

        const packet = await readJsonFileSafe(packetPath, '红队复核数据包');

        const packetSubjectId = typeof packet?.candidate?.subject_id === 'string' && packet.candidate.subject_id.trim()
          ? packet.candidate.subject_id.trim()
          : undefined;
        const explicitFormArg = typeof values.form === 'string' && values.form.trim() ? values.form.trim() : undefined;
        if (explicitFormArg && packetSubjectId && explicitFormArg !== packetSubjectId) {
          throw new Phase2CliError(
            `--form ("${sanitizeDiagnosticText(explicitFormArg)}") 与数据包 candidate.subject_id ("${sanitizeDiagnosticText(packetSubjectId)}") 不一致。`,
          );
        }
        const boundCandidateId = packetSubjectId ?? explicitFormArg;
        let boundFormSpecSha256 = values['form-spec-sha256'] ? values['form-spec-sha256'].trim() : undefined;
        let skipNonQualifyingReason = null;
        const optDbPaths = [];
        const sourcePath = values.db && values.db !== ':memory:' ? resolve(values.db) : null;
        const rawInputPath = values.input ? resolve(values.input) : null;
        if (sourcePath) optDbPaths.push(...sqlitePaths(sourcePath));
        if (rawInputPath) optDbPaths.push(rawInputPath);
        if (sourcePath && !existsSync(sourcePath)) throw new Phase2CliError('复核所指定的数据库不存在。');
        const source = sourcePath ? openSelectionStore(sourcePath, { readOnly: true, useImmutableSnapshot: true }) : null;
        try {
          const form = boundCandidateId && source?.getCandidateForm(boundCandidateId);
          if (form?.spec_sha256 && boundFormSpecSha256 && boundFormSpecSha256 !== form.spec_sha256) {
            throw new Phase2CliError('--form-spec-sha256 与当前入账规格不一致。');
          }
          const specMatch = form && doesReviewPacketMatchDbFormSpec(packet, form);
          if (specMatch && !specMatch.matches) {
            if (!isDryRun && !values.force) skipNonQualifyingReason = '复核包与数据库当前规格不一致，请重新生成。';
            boundFormSpecSha256 = specMatch.pktDeclaredSha ?? boundFormSpecSha256;
          } else if (form) boundFormSpecSha256 = form.spec_sha256;

          if (!isDryRun && !values.force && !skipNonQualifyingReason) {
            const lifecycle = form?.effective_lifecycle_status ?? form?.lifecycle_status;
            if (['deferred', 'excluded', 'private_mold_reserved', 'gate1a_rejected', 'gate1b_rejected'].includes(lifecycle)) {
              skipNonQualifyingReason = `当前入账规格处于 ${lifecycle}，跳过终审。`;
            } else if (rawInputPath) {
              const origin = await readJsonFileSafe(rawInputPath, '当前单卡证据包');
              if (!isSelectionReceiptBatch(origin)) throw new Phase2CliError('--input 必须使用含原始回执的选品包。');
              const profile = await readJsonFileSafe(values.profile ?? DEFAULT_R59_PROFILE_PATH, '评分配置文件');
              const { boundBatch } = await prepareReceiptPreview(source, origin, rawInputPath, profile, values, testHooks,
                { deferReview: true });
              const current = boundBatch.candidates.find(candidate => candidate.id === boundCandidateId);
              if (!current || (form?.spec_sha256 && form.spec_sha256 !== current.spec_sha256) ||
                  !doesReviewPacketMatchDbFormSpec(packet, current).matches) {
                throw new Phase2CliError('--input 的规格与当前终审数据包不一致。');
              }
              boundFormSpecSha256 = current.spec_sha256;
              const scored = scoreBatch({ ...boundBatch, candidates: [current] }, profile).candidates[0];
              if (!scored.qualification?.counts_toward_target) {
                skipNonQualifyingReason = `当前原件重算后未入围，状态为 ${scored.effective_disposition}。`;
              }
            } else if (source || values.db || !mockExecutor) {
              const rows = form ? source.getEvaluationsForForm(form.form_id).filter(row => {
                const binding = JSON.parse(row.receipt_json || '{}').form_spec_sha256;
                return binding ? binding === form.spec_sha256 : form.spec_version === 1;
              }) : [];
              if (!rows.length) {
                throw new Phase2CliError('当前规格尚无可核实的入围评估。请用 --input 提供当批原始回执，按单卡规则计算本次资格。');
              }
              const latestBundle = rows.at(-1).evidence_bundle_sha256;
              const qualifies = rows.some(row => row.evidence_bundle_sha256 === latestBundle &&
                JSON.parse(row.qualification_json).counts_toward_target === true);
              if (!qualifies) skipNonQualifyingReason = '当前规格的最新评估未入围，跳过终审。';
            }
          }
        } finally {
          source?.close();
        }
        const serviceTier = values['service-tier']?.trim() || DEFAULT_CODEX_SERVICE_TIER;
        const skippedForNonQualifying = Boolean(skipNonQualifyingReason);

        // P2-11: Preflight and stage protected destination (including directory, special-file, PATH/shim/JS target & --codex-bin checks) BEFORE invoking Codex CLI!
        const stageState = await preflightSingleFileDestination(outputPath, [
          packetPath,
          ...imagePaths,
          ...protectedCodexPaths,
          ...optDbPaths,
        ]);
        let reviewEnvelope;
        let outSha;
        try {
          reviewEnvelope = await runCodexEvidenceReview(packet, {
            model: values.model?.trim() || DEFAULT_CODEX_MODEL,
            reasoningEffort: effort,
            ...(serviceTier ? { serviceTier } : {}),
            ...(boundCandidateId ? { candidateId: boundCandidateId } : {}),
            ...(boundFormSpecSha256 ? { formSpecSha256: boundFormSpecSha256 } : {}),
            imagePaths,
            dryRun: isDryRun,
            enabled: !isDryRun && !skippedForNonQualifying,
            ...(skippedForNonQualifying ? { disabledReason: skipNonQualifyingReason } : {}),
            ...(mockExecutor ? { testMode: true, mockExecutor } : {}),
            ...(testReceiptDir ? { receiptDir: testReceiptDir } : {}),
            ...(codexBin ? { codexBin } : {}),
          });

          const serialized = Buffer.from(`${JSON.stringify(reviewEnvelope, null, 2)}\n`, 'utf8');
          outSha = await commitStagedSingleFile(stageState, serialized);
        } finally {
          await cleanupStagedSingleFile(stageState);
        }

        const summary = {
          ok: isDryRun || skippedForNonQualifying || reviewEnvelope.status === 'ready',
          command,
          dry_run: isDryRun,
          ...(skippedForNonQualifying ? { skipped_non_qualifying: true } : {}),
          ...(isOffline ? { offline: true } : {}),
          status: reviewEnvelope.status,
          execution_status: reviewEnvelope.execution_status,
          content_status: reviewEnvelope.content_status,
          review_id: reviewEnvelope.review_id,
          packet_sha256: reviewEnvelope.packet_sha256,
          payload_sha256: reviewEnvelope.payload_sha256,
          ...(Array.isArray(reviewEnvelope.attachment_sha256s) ? { attachment_sha256s: reviewEnvelope.attachment_sha256s } : {}),
          ...(reviewEnvelope.execution_provenance ? { execution_provenance: reviewEnvelope.execution_provenance } : {}),
          ...(reviewEnvelope.private_receipt_ref ? { private_receipt_ref: reviewEnvelope.private_receipt_ref } : {}),
          reviewer_label: reviewEnvelope.reviewer_label,
          service_tier: reviewEnvelope.effective_service_tier ?? serviceTier,
          disposition_counts: reviewEnvelope.disposition_counts,
          output_path: sanitizeCliDisplayPath(outputPath),
          output_sha256: outSha,
          ...(reviewEnvelope.reason ? { reason: reviewEnvelope.reason } : {}),
        };

        if (!isDryRun && !skippedForNonQualifying && reviewEnvelope.status !== 'ready') {
          streams.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
          streams.stderr.write(
            `Phase 2 CLI 失败：红队复核未生成可用结果（${sanitizeDiagnosticText(reviewEnvelope.reason || reviewEnvelope.status)}）；已将不可用回执保存至输出文件。\n`,
          );
          return 2;
        }
        streams.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
        return 0;
      }
    }

    if (OPENAI_DB_COMMANDS.has(command)) {
      const rawPrimaryDb = values.db ?? values['budget-db'];
      if (!rawPrimaryDb) requireOption(values.db, 'db');
      const dbPath = rawPrimaryDb === ':memory:' ? ':memory:' : resolve(rawPrimaryDb);
      const rawBudgetDb = values['budget-db'] ?? process.env.OPENAI_BUDGET_LEDGER_DB ?? rawPrimaryDb;
      const budgetDbPath = rawBudgetDb === ':memory:' ? ':memory:' : resolve(rawBudgetDb);
      const accountScope = assertSafeOpenAiAccountScope(
        values['account-scope'] ? values['account-scope'].trim() : 'openai-default',
      );
      const monthUtc = assertValidMonthUtc(
        values.month ? values.month.trim() : currentMonthUtc(),
      );
      const legacyPath = values['legacy-budget'] ? resolve(values['legacy-budget']) : null;
      const testLedgerOpts = testHooks?.testLedgerOptions && typeof testHooks.testLedgerOptions === 'object'
        ? testHooks.testLedgerOptions
        : {};

      if (LIVE_COMMANDS.has(command)) return await runLiveCommand(command, values, streams, dbPath, budgetDbPath, accountScope, testHooks);

      if (command === 'openai-status') {
        const ledger = openOpenAiBudgetLedger(budgetDbPath, { readOnly: true, ...testLedgerOpts });
        try {
          const status = ledger.getStatus({ accountScope, monthUtc });
          const legacySummary = legacyPath
            ? inspectLegacyAutopilotBudget(legacyPath, { monthUtc })
            : null;
          streams.stdout.write(`${JSON.stringify({
            ok: true,
            command,
            private_receipt_ref: `sqlite:${sanitizeCliDisplayPath(budgetDbPath)}#scope:${accountScope}`,
            status: formatNarrowLedgerStatus(status),
            ...(legacySummary ? { legacy_budget: formatNarrowLegacySummary(legacySummary) } : {}),
          }, null, 2)}\n`);
          return 0;
        } finally {
          ledger.close();
        }
      }

      if (command === 'openai-reconcile') {
        if (values.enable === true && values.disable === true) {
          throw new Phase2CliError('--enable 与 --disable 不能同时传入。');
        }
        // P0-11: Physical file-identity collision check (resolving junctions, symlinks, and hard links) BEFORE writable open!
        if (legacyPath && budgetDbPath !== ':memory:' && isSamePhysicalFileCli(legacyPath, budgetDbPath)) {
          throw new Phase2CliError('--legacy-budget 不能与目标可写 --db 指向同一物理数据库文件（含软硬链接/目录联接）。');
        }

        const enableFlag = values.enable === true ? true : (values.disable === true ? false : undefined);
        const confirmAutoRechargeOff = values['confirm-auto-recharge-off'] === true ? true : undefined;
        const confirmHardLimit = values['confirm-hard-limit'] === true ? true : undefined;
        const monthlyLimitCents = parseOptionalNonNegSafeInt(values['monthly-limit-cents'], 'monthly-limit-cents');
        const sameMonthPendingBufferCents = parseOptionalNonNegSafeInt(values['same-month-pending-buffer-cents'], 'same-month-pending-buffer-cents');
        if (sameMonthPendingBufferCents > 2000) throw new Phase2CliError('--same-month-pending-buffer-cents 不能超过 2000。');
        if (monthlyLimitCents !== undefined && monthlyLimitCents > 20_000) {
          throw new Phase2CliError('--monthly-limit-cents 不能超过 20000（$200.00/月封顶）。');
        }
        const usageCostMicros = parseOptionalNonNegSafeInt(values['usage-cost-micros'], 'usage-cost-micros');
        const postedBilledCents = parseOptionalNonNegSafeInt(values['posted-billed-cents'], 'posted-billed-cents');
        const attemptId = values.attempt ? values.attempt.trim() : null;
        const noteText = values.note ? values.note.trim() : undefined;

        let targetStatus = null;
        let reqNote = null;
        if (attemptId) {
          targetStatus = requireOption(values.status, 'status');
          if (!['completed', 'failed_known', 'pending_recovery'].includes(targetStatus)) {
            throw new Phase2CliError('--status 必须为 completed、failed_known 或 pending_recovery。');
          }
          reqNote = requireOption(values.note, 'note');
        }

        const hasPolicyAction = Boolean(
          legacyPath ||
          enableFlag !== undefined ||
          confirmAutoRechargeOff !== undefined ||
          confirmHardLimit !== undefined ||
          monthlyLimitCents !== undefined ||
          sameMonthPendingBufferCents !== undefined,
        );
        if (!hasPolicyAction && !attemptId) {
          throw new Phase2CliError(
            'openai-reconcile 需要提供 --legacy-budget、策略开关（--enable / --disable / --monthly-limit-cents）或请求核销参数（--attempt --status --note）。',
          );
        }

        // Inspect legacy DB BEFORE opening target DB writable so unrecognized/missing legacy DB never creates/mutates target DB!
        const legacySummary = legacyPath
          ? inspectLegacyAutopilotBudget(legacyPath, { monthUtc })
          : null;

        const ledger = openOpenAiBudgetLedger(budgetDbPath, { readOnly: false, ...testLedgerOpts });
        try {
          let reconciledAttempt = null;
          const hasLegacyHolds = Boolean(
            legacySummary && (legacySummary.unresolved_count > 0 || legacySummary.has_unresolved_holds === true),
          );

          if (hasLegacyHolds) {
            // P0-09: Persist discovered legacy hold & durably revoke enabled/legacy_reconciled BEFORE any unrelated attempt validation can exit!
            ledger.reconcileLegacySummary(legacySummary, {
              accountScope,
              enable: enableFlag,
              autoRechargeOffConfirmed: confirmAutoRechargeOff,
              hardMonthlyLimitConfirmed: confirmHardLimit,
              monthlyLimitCents,
              sameMonthPendingBufferCents,
              note: !attemptId ? (noteText ?? null) : null,
            });
          } else {
            // P1-05: Validate attempt ownership and execute combined policy + attempt mutation atomically in ONE transaction!
            ledger._withImmediateTx(() => {
              if (attemptId) {
                const existingAttempt = typeof ledger.getAttemptById === 'function'
                  ? ledger.getAttemptById(attemptId)
                  : ledger.getAttempt(attemptId);
                if (!existingAttempt) {
                  throw new Phase2CliError(`未找到待核销请求记录 "${sanitizeDiagnosticText(attemptId)}"。`);
                }
                if (existingAttempt.account_scope !== accountScope) {
                  throw new Phase2CliError(
                    `请求 "${sanitizeDiagnosticText(attemptId)}" 归属作用域 "${sanitizeDiagnosticText(existingAttempt.account_scope)}"，与所选 --account-scope "${sanitizeDiagnosticText(accountScope)}" 不一致。`,
                  );
                }
              }

              if (legacySummary) {
                ledger.reconcileLegacySummary(legacySummary, {
                  accountScope,
                  enable: enableFlag,
                  autoRechargeOffConfirmed: confirmAutoRechargeOff,
                  hardMonthlyLimitConfirmed: confirmHardLimit,
                  monthlyLimitCents,
                  sameMonthPendingBufferCents,
                      note: !attemptId ? (noteText ?? null) : null,
                });
              } else if (hasPolicyAction) {
                ledger.configurePolicy({
                  accountScope,
                  enabled: enableFlag,
                  autoRechargeOffConfirmed: confirmAutoRechargeOff,
                  hardMonthlyLimitConfirmed: confirmHardLimit,
                  monthlyLimitCents,
                  sameMonthPendingBufferCents,
                      note: !attemptId ? noteText : undefined,
                });
              }

              if (attemptId) {
                reconciledAttempt = ledger.reconcileAttempt(attemptId, {
                  accountScope,
                  status: targetStatus,
                  note: reqNote,
                  confirmedZeroCharge: values['confirmed-zero-charge'] === true,
                  usageCostMicros,
                  postedBilledCents,
                  providerResponseId: values['provider-response-id'] ? values['provider-response-id'].trim() : undefined,
                });
              }
            });
          }

          // P1-20: Project ENTIRE CLI response onto narrow operator fields + private receipt reference (omitting source fingerprints, unrelated row IDs, and raw receipts).
          const narrowAttemptSummary = reconciledAttempt
            ? {
                attempt_id: reconciledAttempt.attempt_id,
                logical_request_id: reconciledAttempt.logical_request_id,
                account_scope: reconciledAttempt.account_scope,
                month_utc: reconciledAttempt.month_utc,
                endpoint: reconciledAttempt.endpoint,
                model: reconciledAttempt.model,
                status: reconciledAttempt.status,
                cleanup_status: reconciledAttempt.cleanup_status,
                reserved_cents: reconciledAttempt.reserved_cents,
                usage_cost_micros: reconciledAttempt.usage_cost_micros,
                posted_billed_cents: reconciledAttempt.posted_billed_cents,
                confirmed_zero_charge: reconciledAttempt.confirmed_zero_charge,
                reconciliation_note: reconciledAttempt.reconciliation_note,
                updated_at: reconciledAttempt.updated_at,
                private_receipt_ref: `sqlite:${sanitizeCliDisplayPath(budgetDbPath)}#attempt:${reconciledAttempt.attempt_id}`,
              }
            : null;

          streams.stdout.write(`${JSON.stringify({
            ok: true,
            command,
            private_receipt_ref: `sqlite:${sanitizeCliDisplayPath(budgetDbPath)}#scope:${accountScope}`,
            ...(legacySummary ? { legacy_budget: formatNarrowLegacySummary(legacySummary) } : {}),
            ...(narrowAttemptSummary ? { reconciled_attempt: narrowAttemptSummary } : {}),
            status: formatNarrowLedgerStatus(ledger.getStatus({ accountScope, monthUtc })),
          }, null, 2)}\n`);
          return 0;
        } finally {
          ledger.close();
        }
      }
    }

    const rawDb = ['status','resume'].includes(command) ? values.db ?? resolve(THIS_DIR,'..','.local','state','selection.sqlite') : requireOption(values.db, 'db');
    const dbPath = rawDb === ':memory:' ? ':memory:' : resolve(rawDb);
    if (values['profile-revision'] !== undefined) {
      const preRev = Number(values['profile-revision']);
      if (!Number.isInteger(preRev) || preRev < 59) {
        throw new Phase2CliError('--profile-revision 必须为 >= 59 的整数（r50–r58 已冻结归档至 Git 标签 archive/r50-r58-frozen-replay-20261125）。');
      }
    }
    if (values.profile && ['selection-agent-loop', 'replay', 'export-report', 'daily-batch', 'single-product', 'single-dive', 'reverse-1688'].includes(command)) {
      const preProf = await readJsonFileSafe(resolve(values.profile), '评分配置文件');
      const effPreRev = values['profile-revision'] !== undefined ? Number(values['profile-revision']) : (preProf?.revision ?? 59);
      if (!Number.isInteger(effPreRev) || effPreRev < 59) {
        throw new Phase2CliError('当前主线仅运行 Revision 59+（r50–r58 已冻结归档至 Git 标签 archive/r50-r58-frozen-replay-20261125）。');
      }
    }
    if (values.input && ['gate1a', 'gate1b', 'daily-batch', 'single-product', 'single-dive', 'reverse-1688'].includes(command)) {
      const preSpec = await readJsonFileSafe(resolve(values.input), `${command} 输入文件`);
      if (preSpec && typeof preSpec === 'object' && !Array.isArray(preSpec) && preSpec.profile_revision !== undefined && values['profile-revision'] === undefined) {
        const specRev = Number(preSpec.profile_revision);
        if (!Number.isInteger(specRev) || specRev < 59) {
          throw new Phase2CliError('--profile-revision 必须为 >= 59 的整数（r50–r58 已冻结归档至 Git 标签 archive/r50-r58-frozen-replay-20261125）。');
        }
      }
    }
    if (command === 'calibration-track') {
      const hasInput = Boolean(values.input);
      const wantList = values.list === true;
      const wantSummary = values.summary === true;
      const confirmOwnerFlag = values['confirm-owner'] === true;
      const excludeDemoFlag = values['exclude-demo'] === true;
      if (confirmOwnerFlag && excludeDemoFlag) {
        throw new Phase2CliError('--confirm-owner 与 --exclude-demo 不能同时传入。');
      }
      if ((confirmOwnerFlag || excludeDemoFlag) && !hasInput) {
        throw new Phase2CliError('--confirm-owner / --exclude-demo 必须与 --input <tracking.json> 一起使用。');
      }
      if (!hasInput && !wantList && !wantSummary) {
        throw new Phase2CliError('calibration-track 需要传入 --input <tracking.json> 写入，或传入 --list / --summary 查询。');
      }
      if (values['as-of'] !== undefined) {
        const rawAsOf = String(values['as-of'] ?? '').trim();
        let validAsOf = /^\d{4}-\d{2}-\d{2}$/.test(rawAsOf);
        if (validAsOf) {
          const [y, m, d] = rawAsOf.split('-').map(Number);
          const dt = new Date(Date.UTC(y, m - 1, d));
          validAsOf = dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
        }
        if (!validAsOf) {
          throw new Phase2CliError('--as-of 必须为有效 YYYY-MM-DD 日期。');
        }
      }
    }
    const resumeReadOnly = command === 'resume' && !values.run && !values.stop && values.limit == null && !values['reconcile-crashed'];
    const isReadOnlyCmd = READ_ONLY_DB_COMMANDS.has(command) || resumeReadOnly || (command === 'repair-evaluation-bindings' && values['dry-run']) ||
      (command === 'calibration-track' && (values.list === true || values.summary === true) && !values.input);
    const openReadOnly = (isReadOnlyCmd || (command === 'export-report' && existsSync(dbPath))) && dbPath !== ':memory:';
    const reconcileOnOpen = ['init','resume'].includes(command) && values['reconcile-crashed'] === true;

    const storePath = command === 'export-report' && !existsSync(dbPath) ? ':memory:' : dbPath;
    let store = openSelectionStore(storePath, {
      readOnly: openReadOnly,
      useImmutableSnapshot: openReadOnly,
      reconcileOnOpen,
    });
    try {
      if (reconcileOnOpen && store._hasTable('openai_request_ledger')) {
        openOpenAiBudgetLedger(store, { reconcileOnOpen: true }).close();
      }
      if (command === 'export-report' && openReadOnly && !store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get()) {
        store.close();
        store = openSelectionStore(':memory:');
      }
      if (command === 'repair-evaluation-bindings') {
        const { repairEvaluationBindings } = await import('./cli/repair-evaluation-bindings.mjs');
        const profile = await readJsonFileSafe(values.profile ?? DEFAULT_R59_PROFILE_PATH, '评分配置文件');
        const summary = repairEvaluationBindings(store.db, resolve(requireOption(values.input, 'input')), profile, { dryRun: !!values['dry-run'] });
        streams.stdout.write(`${JSON.stringify({ ok: true, command, ...summary }, null, 2)}\n`);
        return 0;
      }
      if (command === 'dedupe-forms' || command === 'funnel-ledger') {
        const inputPath = command === 'dedupe-forms' ? resolve(requireOption(values.input, 'input')) : null;
        const input = inputPath && await readJsonFileSafe(inputPath, '去重输入文件');
        if (input) checkOperatorPayload(input);
        // All counts and comparisons use a single read snapshot, including in WAL mode.
        store.db.exec('BEGIN');
        let out;
        try {
          out = inputPath ? { ok: true, command, proposals: checkFormDuplicates(store.db, input) }
            : { ok: true, command, ...buildFunnelLedger(store.db, values.since) };
        } finally {
          store.db.exec('ROLLBACK');
        }
        checkOperatorPayload(out);
        const json = JSON.stringify(out, null, 2) + '\n';
        if (values.output) await writeSingleFileSafe(values.output, Buffer.from(json), [...sqlitePaths(dbPath), inputPath]);
        streams.stdout.write(json);
        return 0;
      }
      if (command === 'init') {
        streams.stdout.write(`${JSON.stringify({ ok: true, command, summary: store.getSummary() }, null, 2)}\n`);
        return 0;
      }

      if (command === 'status' || resumeReadOnly) {
        const { selectionRunStatus, formatSelectionBoard } = await import('./cli/selection-run.mjs');
        streams.stdout.write(formatSelectionBoard(command, selectionRunStatus(store, values['batch-id'], values['account-scope'])));
        return 0;
      }

      if (command === 'coverage') {
        const covProfileRev = values['profile-revision'] !== undefined ? Number(values['profile-revision']) : 59;
        const audit = auditDiscoveryCoverage(store, { profile_revision: covProfileRev });
        streams.stdout.write(`${JSON.stringify({ ok: true, command, audit }, null, 2)}\n`);
        return 0;
      }

      if (command === 'plan-discovery') {
        const budget = values.budget !== undefined ? Number(values.budget) : 6;
        if (!Number.isInteger(budget) || budget < 1) {
          throw new Phase2CliError('--budget 必须为正整数。');
        }
        const plan = planDiscoveryBatch(store, { max_channels: budget, task_slots: budget });
        streams.stdout.write(`${JSON.stringify({ ok: true, command, plan }, null, 2)}\n`);
        return 0;
      }

      if (command === 'import-history') {
        const { importRecoveryLockFile, importRequestLedgerFile, importRetainedAssetsManifest } = await import('./history-import.mjs');
        const imported = { recovery: [], ledgers: [], assets: null };
        for (const recFile of values.recovery ?? []) {
          imported.recovery.push(importRecoveryLockFile(store, resolve(recFile)));
        }
        for (const ledFile of values.ledger ?? []) {
          imported.ledgers.push(importRequestLedgerFile(store, resolve(ledFile)));
        }
        if (values.assets) {
          const manifest = await readJsonFileSafe(resolve(values.assets), '资产清单文件');
          imported.assets = importRetainedAssetsManifest(store, manifest);
        }
        streams.stdout.write(`${JSON.stringify({ ok: true, command, imported, summary: store.getSummary() }, null, 2)}\n`);
        return 0;
      }

      if (command === 'replay') {
        const batchPath = resolve(requireOption(values.batch, 'batch'));
        const profilePath = resolve(requireOption(values.profile, 'profile'));
        const discoveryPath = values.discovery ? resolve(values.discovery) : null;
        const batch = await readJsonFileSafe(batchPath, '批次输入文件');
        const profile = await readJsonFileSafe(profilePath, '评分配置文件');
        if (values['profile-revision']) {
          const rev = Number(values['profile-revision']);
          if (!Number.isInteger(rev) || rev < 59) throw new Phase2CliError('--profile-revision 必须为 >= 59 的整数（r50–r58 已冻结归档至 Git 标签 archive/r50-r58-frozen-replay-20261125）。');
          profile.revision = rev;
          if (profile.workflow?.scoring_and_ordering) profile.workflow.scoring_and_ordering.revision = rev;
        }
        if ((profile.revision ?? 59) < 59) {
          throw new Phase2CliError('当前主线仅运行 Revision 59+（r50–r58 已冻结归档至 Git 标签 archive/r50-r58-frozen-replay-20261125）。');
        }
        const discovery = discoveryPath ? await readJsonFileSafe(discoveryPath, '发现记录文件') : null;
        const { replayBatchIntoStore } = await import('./history-import.mjs');
        const out = replayBatchIntoStore(store, {
          batch,
          profile,
          discovery,
          expected_result_sha256: values['verify-result'] ?? null,
          expected_html_sha256: values['verify-html'] ?? null,
        });
        let exported = null;
        if (values.output) {
          exported = await writeReportArtifacts(values.output, {
            resultBytes: out.result_bytes,
            htmlBytes: out.html_bytes,
            presentationSpecs: out.presentation_specs,
            resultSha: out.result_sha256,
            htmlSha: out.html_sha256,
            summary: out.summary,
            profileRevision: profile.revision,
            protectedInputPaths: [batchPath, profilePath, discoveryPath, dbPath],
          });
        }
        streams.stdout.write(`${JSON.stringify({
          ok: true,
          command,
          result_sha256: out.result_sha256,
          html_sha256: out.html_sha256,
          evaluations_recorded: out.evaluations_recorded,
          summary: out.summary,
          ...(exported ? { exported } : {}),
        }, null, 2)}\n`);
        return 0;
      }

      if (command === 'export-report') {
        const batchPath = resolve(requireOption(values.batch, 'batch'));
        const profilePath = resolve(requireOption(values.profile, 'profile'));
        const discoveryPath = values.discovery ? resolve(values.discovery) : null;
        const outputDir = requireOption(values.output, 'output');
        const batch = await readJsonFileSafe(batchPath, '批次输入文件');
        const profile = await readJsonFileSafe(profilePath, '评分配置文件');
        if (values['profile-revision']) {
          const rev = Number(values['profile-revision']);
          if (!Number.isInteger(rev) || rev < 59) throw new Phase2CliError('--profile-revision 必须为 >= 59 的整数（r50–r58 已冻结归档至 Git 标签 archive/r50-r58-frozen-replay-20261125）。');
          profile.revision = rev;
          if (profile.workflow?.scoring_and_ordering) profile.workflow.scoring_and_ordering.revision = rev;
        }
        if ((profile.revision ?? 59) < 59) {
          throw new Phase2CliError('当前主线仅运行 Revision 59+（r50–r58 已冻结归档至 Git 标签 archive/r50-r58-frozen-replay-20261125）。');
        }
        const discoveryBundle = discoveryPath ? await readJsonFileSafe(discoveryPath, '发现记录文件') : null;
        const manifest = discoveryBundle ? prepareDiscovery(discoveryBundle.pool, discoveryBundle.decisions) : null;
        const prepared = isSelectionReceiptBatch(batch) ? await prepareReceiptPreview(store, batch, batchPath, profile, values, testHooks) : null;
        if (!prepared) {
          for (const card of batch.candidates ?? []) {
            const saved = store._hasTable('evaluations') && card.id
              ? store.getEvaluationsForForm(card.id).map(row => JSON.parse(row.receipt_json)) : [];
            const receipts = saved.flatMap(receipt => [receipt, ...(receipt.batch_receipts ?? [])])
              .filter(receipt => receipt.adjudicated_card_sha256);
            if (!card.selection_checks && !batch.selection_ledger && !receipts.length) continue;
            const digest = sha256Hex(canonicalJson(card));
            if (!receipts.some(receipt => receipt.adjudicated_card_sha256 === digest)) {
              throw new Phase2CliError('单卡与已入账的裁决不符，请用当版原始回执清单重新导出。');
            }
          }
        }
        const sourceBatch = prepared?.boundBatch ?? batch;
        const withManifest = manifest ? attachDiscovery(sourceBatch, manifest) : structuredClone(sourceBatch);
        const { attachmentShasByCandidateId, exportImagePaths } = readExportReviewImages(withManifest, batchPath, values.image ?? []);
        const boundBatch = store._hasTable('raw_leads') && store._hasTable('lead_form_links')
          ? attachStoreDiscoveryProvenance(withManifest, store) : withManifest;
        const testReceiptStoreDir = receiptDirectory(values, batch, batchPath, testHooks);
        const allowTestDoubleReceipts = Boolean(
          testHooks?.allowTestDoubleReceipts === true || testHooks?.reportOptions?.allowTestDoubleReceipts === true,
        );
        const reportRenderOpts = {
          ...(testHooks?.reportOptions && typeof testHooks.reportOptions === 'object' ? testHooks.reportOptions : {}),
          ...(testReceiptStoreDir ? { receiptStoreDir: testReceiptStoreDir } : {}),
          ...(allowTestDoubleReceipts ? { allowTestDoubleReceipts: true } : {}),
        };
        const defaultVerifyReceiptFn = (ev, opts = {}) => verifySavedCodexReceipt(ev, {
          receiptStoreDir: testReceiptStoreDir,
          allowTestDouble: allowTestDoubleReceipts,
          allowStaleSpec: Boolean(opts?.allowStaleSpec),
          expectedFormSpecSha256: opts?.currentFormSpecSha256 ?? null,
          expectedCandidateId: opts?.expectedCandidateId ?? null,
        });
        const { notesByFormId, storedPackagingShortlist } = enrichBatchAndResultFromStore(boundBatch, store, {
          profileRevision: profile.revision,
          profile,
          manifest,
          expectedHtmlSha256: values['verify-html'] ?? null,
          attachmentShasByCandidateId: prepared?.attachmentShasByCandidateId ?? attachmentShasByCandidateId,
          verifyReceiptFn: typeof testHooks?.verifyReceiptFn === 'function' ? testHooks.verifyReceiptFn : defaultVerifyReceiptFn,
        });
        const scoredResult = scoreBatch(boundBatch, profile);
        if (manifest) scoredResult.discovery = { ...manifest, summary: boundBatch.discovery_summary };
        attachAssemblyLedger(scoredResult, { store, batch: boundBatch, batchId: values['batch-id'] ?? batch.batch_id,
          storedPackagingShortlist, storedNotesByFormId: notesByFormId });

        const { renderReport } = await import('./report.mjs');
        const resultBytes = serializeRedactedResultBytes(scoredResult);
        const htmlBytes = Buffer.from(renderReport(scoredResult, boundBatch, reportRenderOpts), 'utf8');
        const resultSha = sha256Hex(resultBytes);
        const htmlSha = sha256Hex(htmlBytes);
        if (values['verify-result'] && resultSha !== values['verify-result']) {
          throw new Phase2CliError(`导出结果摘要不匹配：期望 ${values['verify-result']}，实际 ${resultSha}。`);
        }
        if (values['verify-html'] && htmlSha !== values['verify-html']) {
          throw new Phase2CliError(`导出 HTML 摘要不匹配：期望 ${values['verify-html']}，实际 ${htmlSha}。`);
        }
        const exported = await writeReportArtifacts(outputDir, {
          resultBytes,
          htmlBytes,
          presentationSpecs: qualifyingPresentationSpecs(store, boundBatch.candidates, scoredResult),
          resultSha,
          htmlSha,
          summary: scoredResult.summary,
          profileRevision: profile.revision,
          protectedInputPaths: [batchPath, profilePath, discoveryPath, dbPath, ...exportImagePaths],
        });
        streams.stdout.write(`${JSON.stringify({
          ok: true,
          command,
          exported,
          summary: scoredResult.summary,
        }, null, 2)}\n`);
        return 0;
      }

      if (command === 'gate1a') {
        const specPath = resolve(requireOption(values.input, 'input'));
        const spec = await readJsonFileSafe(specPath, 'Gate 1A 输入文件');
        const g1aProfileRev = values['profile-revision'] !== undefined
          ? Number(values['profile-revision'])
          : (spec.profile_revision ?? 59);
        if (!Number.isInteger(g1aProfileRev) || g1aProfileRev < 59) {
          throw new Phase2CliError('--profile-revision 必须为 >= 59 的整数（r50–r58 已冻结归档至 Git 标签 archive/r50-r58-frozen-replay-20261125）。');
        }
        if (g1aProfileRev >= 59 && spec.disallow_pre1688_cost_guess_kill === false) {
          throw new Phase2CliError('Revision 59 严禁启用 Gate 1A 倒推价前置砍品（disallow_pre1688_cost_guess_kill 不可为 false）。');
        }
        let formId = spec.form_id;
        if (spec.form && typeof spec.form === 'object') {
          const { form } = store.upsertCandidateForm(spec.form);
          formId = form.form_id;
        }
        for (const leadSpec of spec.leads ?? []) {
          if (leadSpec && leadSpec.social_bridge) {
            store.ingestSocialBridgeLead(leadSpec.social_bridge, {
              ...leadSpec,
              form_id: formId,
              link_role: leadSpec.link_role ?? 'primary_discovery',
              link_note: leadSpec.link_note ?? null,
            });
          } else {
            const { lead } = store.upsertRawLead(leadSpec);
            store.linkLeadToForm({
              lead_id: lead.lead_id,
              form_id: formId,
              link_role: leadSpec.link_role ?? 'primary_discovery',
              note: leadSpec.link_note ?? null,
            });
          }
        }
        let g1aPriceBandAnalysis = spec.price_band_analysis ?? null;
        if (!g1aPriceBandAnalysis && Array.isArray(spec.peer_listings) && spec.peer_listings.length > 0) {
          const g1aKeepaPayloads = Array.isArray(spec.keepa_receipts) ? [...spec.keepa_receipts] : [];
          if (Array.isArray(spec.raw_receipt_files)) {
            for (const relFp of spec.raw_receipt_files) {
              g1aKeepaPayloads.push(await readJsonFileSafe(resolve(dirname(specPath), String(relFp)), 'Gate 1A Keepa 原始回执'));
            }
          }
          const mergedPeers = g1aKeepaPayloads.length > 0
            ? mergeKeepaPayloadsIntoPeerListings(spec.peer_listings, g1aKeepaPayloads, { as_of_date: spec.as_of_date ?? null })
            : spec.peer_listings;
          g1aPriceBandAnalysis = analyzeMainstreamPriceBand(mergedPeers, {
            ...(spec.as_of_date ? { as_of_date: spec.as_of_date } : {}),
            ...(spec.price_band_options ?? {}),
          });
        }
        const result = runGate1AForForm(store, {
          form_id: formId,
          scenarios: spec.scenarios ?? spec.gate1a_scenarios,
          minimum_price_usd: spec.minimum_price_usd ?? 29.99,
          specific_rights_conflict: spec.specific_rights_conflict ?? 'unknown',
          strong_date_dependency: spec.strong_date_dependency ?? 'unknown',
          category_check: spec.category_check ?? null,
          gate0_options: spec.gate0_options ?? {},
          price_band_analysis: g1aPriceBandAnalysis,
          cluster_bands: spec.cluster_bands ?? null,
          profile_revision: g1aProfileRev,
          allow_forward_price_discovery: spec.allow_forward_price_discovery,
          disallow_pre1688_cost_guess_kill: spec.disallow_pre1688_cost_guess_kill,
        });
        streams.stdout.write(`${stringifyCliJson({ ok: true, command, form_id: formId, result })}\n`);
        return 0;
      }

      if (command === 'gate1b') {
        const { runGate1BInput } = await import('./cli/gate1b.mjs');
        const specPath = resolve(requireOption(values.input, 'input'));
        const spec = await readJsonFileSafe(specPath, 'Gate 1B 输入文件');
        const result = await runGate1BInput(store, spec, {
          baseDir: dirname(specPath), asOfDate: values['as-of'], profileRevision: values['profile-revision'],
        });
        streams.stdout.write(`${JSON.stringify({ ok: true, command, result }, null, 2)}\n`);
        return 0;
      }

      if (command === 'reconcile') {
        const attemptId = requireOption(values.attempt, 'attempt');
        const rawStatus = requireOption(values.status, 'status');
        const resolvedStatus = rawStatus === 'succeeded' ? 'completed' : rawStatus;
        const hasExplicitChargeFlag =
          values['sif-units'] !== undefined ||
          values['ss-mcp-units'] !== undefined ||
          values['ss-web-units'] !== undefined ||
          values['exa-calls'] !== undefined ||
          values['exa-units'] !== undefined ||
          values['confirmed-zero-charge'] === true;
        if (resolvedStatus === 'failed' && !hasExplicitChargeFlag) {
          throw new Phase2CliError(
            '核销为 failed 时必须显式提供扣费结算参数（--sif-units / --ss-mcp-units / --ss-web-units / --exa-calls）或明确传入 --confirmed-zero-charge，防止省略参数误解锁重复扣费请求。',
          );
        }
        const out = store.reconcileUnknownAttempt(attemptId, {
          resolved_status: resolvedStatus,
          note: values.note ? values.note.trim() : `CLI reconciled as ${resolvedStatus}`,
          sif_units: parseOptionalNonNegNumber(values['sif-units'], 'sif-units'),
          ss_mcp_units: parseOptionalNonNegNumber(values['ss-mcp-units'], 'ss-mcp-units'),
          ss_web_realtime_tasks: parseOptionalNonNegNumber(values['ss-web-units'], 'ss-web-units'),
          exa_calls: parseOptionalNonNegNumber(values['exa-calls'] ?? values['exa-units'], 'exa-calls'),
        });
        streams.stdout.write(`${JSON.stringify({ ok: true, command, reconciled: out, quota_summary: store.getQuotaSummary() }, null, 2)}\n`);
        return 0;
      }

      if (command === 'resume-1688') {
        const qty = Number(requireOption(values.quantity, 'quantity'));
        const state = store.resumeQueue('gate1b_1688_queue', {
          login_verified: values['login-verified'] === true,
          form_id: values.form ? values.form.trim() : undefined,
          destination_city: requireOption(values.city, 'city'),
          quantity: qty,
          sku_id: requireOption(values.sku, 'sku'),
          quote_validity: requireOption(values.validity, 'validity'),
        }, values['as-of'] ? { as_of_date: values['as-of'].trim() } : {});
        streams.stdout.write(`${JSON.stringify({ ok: true, command, queue_state: state }, null, 2)}\n`);
        return 0;
      }

      if (command === 'trace') {
        const formId = requireOption(values.form, 'form');
        const lineage = store.traceFormLineage(formId);
        if (!lineage) throw new Phase2CliError(`未找到候选形态：${formId}`);
        streams.stdout.write(`${JSON.stringify({ ok: true, command, lineage }, null, 2)}\n`);
        return 0;
      }

      if (command === 'calibration-track') {
        const inputPath = values.input ? resolve(values.input) : null;
        const wantList = values.list === true;
        const wantSummary = values.summary === true;
        const confirmOwnerFlag = values['confirm-owner'] === true;
        const excludeDemoFlag = values['exclude-demo'] === true;
        const scopedFormId = values.form ? values.form.trim() : null;
        const scopedBatchId = values['batch-id'] ? values['batch-id'].trim() : null;
        let saved = [];
        const recalculationPending = [];
        if (inputPath) {
          const payload = await readJsonFileSafe(inputPath, '校准追踪输入文件');
          checkOperatorPayload(payload);
          const rawRows = Array.isArray(payload)
            ? payload
            : (Array.isArray(payload?.records) ? payload.records : [payload]);
          if (rawRows.length === 0) {
            throw new Phase2CliError('校准追踪输入文件不包含任何记录。');
          }
          for (let i = 0; i < rawRows.length; i++) {
            if (!rawRows[i] || typeof rawRows[i] !== 'object' || Array.isArray(rawRows[i])) {
              throw new Phase2CliError(`校准追踪输入记录第 ${i + 1} 项不是有效的 JSON 对象。`);
            }
          }
          if (confirmOwnerFlag && !rawRows.some(r => r.owner_decision !== undefined && r.owner_decision !== null)) {
            throw new Phase2CliError('--confirm-owner 要求输入记录中至少包含一条非空 owner_decision（keep / sample_check / hold / drop）。');
          }
          const normalizePkgUnitsForHealthcheck = pkg => {
            if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return pkg;
            const outPkg = { ...pkg };
            if (typeof outPkg.weight_g === 'number' && Number.isFinite(outPkg.weight_g) &&
                outPkg.weight_kg === undefined && outPkg.weight_lb === undefined && outPkg.unit_weight_lb === undefined) {
              outPkg.weight_kg = outPkg.weight_g / 1000;
            }
            if (typeof outPkg.weight_oz === 'number' && Number.isFinite(outPkg.weight_oz) &&
                outPkg.weight_lb === undefined && outPkg.unit_weight_lb === undefined && outPkg.weight_kg === undefined) {
              outPkg.weight_lb = outPkg.weight_oz / 16;
            }
            if (typeof outPkg.unit_weight_oz === 'number' && Number.isFinite(outPkg.unit_weight_oz) &&
                outPkg.weight_lb === undefined && outPkg.unit_weight_lb === undefined && outPkg.weight_kg === undefined) {
              outPkg.weight_lb = outPkg.unit_weight_oz / 16;
            }
            return outPkg;
          };
          store.runInTransaction(() => {
            for (const rawRow of rawRows) {
              const target = store.resolveCalibrationTarget(rawRow.form_id, rawRow.spec_version);
              const priorCal = store.getCalibrationTrackingForForm(target.formId, target.specVersion);

              // Enforce --form / --batch-id scope BEFORE mutating when --confirm-owner or --exclude-demo is active.
              if (confirmOwnerFlag || excludeDemoFlag) {
                if (scopedFormId && target.formId !== scopedFormId) {
                  throw new Phase2CliError(
                    `输入记录 "${sanitizeDiagnosticText(target.formId)}" 超出 --form "${sanitizeDiagnosticText(scopedFormId)}" 作用域，已拒绝写入。`,
                  );
                }
                if (scopedBatchId) {
                  const rowBatch = rawRow.batch_id !== undefined
                    ? (typeof rawRow.batch_id === 'string' && rawRow.batch_id.trim() ? rawRow.batch_id.trim() : null)
                    : (priorCal?.batch_id ?? scopedBatchId);
                  if (rowBatch !== scopedBatchId) {
                    throw new Phase2CliError(
                      `输入记录 "${sanitizeDiagnosticText(target.formId)}" 所属批次 "${sanitizeDiagnosticText(String(rowBatch ?? ''))}" 超出 --batch-id "${sanitizeDiagnosticText(scopedBatchId)}" 作用域，已拒绝写入。`,
                    );
                  }
                }
              }

              if (confirmOwnerFlag && rawRow.owner_decision_source && rawRow.owner_decision_source !== 'owner_confirmed') {
                throw new Phase2CliError(
                  `输入记录 "${sanitizeDiagnosticText(target.formId)}" 显式声明了 owner_decision_source="${sanitizeDiagnosticText(String(rawRow.owner_decision_source))}"，与 --confirm-owner 冲突。`,
                );
              }
              if (excludeDemoFlag && rawRow.owner_decision_source && rawRow.owner_decision_source !== 'script_demo_excluded') {
                throw new Phase2CliError(
                  `输入记录 "${sanitizeDiagnosticText(target.formId)}" 显式声明了 owner_decision_source="${sanitizeDiagnosticText(String(rawRow.owner_decision_source))}"，与 --exclude-demo 冲突。`,
                );
              }

              let computedMargin = rawRow.recalculated_margin;
              const shouldAutoRecalc = rawRow.recalculate_profit_spec &&
                (rawRow.recalculated_margin === undefined || rawRow.recalculated_margin === null);
              if (shouldAutoRecalc) {
                const effectivePkg = rawRow.sample_measured_pkg !== undefined
                  ? rawRow.sample_measured_pkg
                  : (priorCal?.sample_measured_pkg ?? null);
                if (!effectivePkg) {
                  computedMargin = null;
                  recalculationPending.push({
                    form_id: target.formId,
                    spec_version: target.specVersion,
                    reason: 'missing_sample_measured_pkg',
                  });
                } else {
                  const hc = runFastProfitHealthcheck2027({
                    ...rawRow.recalculate_profit_spec,
                    pkg: normalizePkgUnitsForHealthcheck(effectivePkg),
                  });
                  const hasRealizedHc = Number.isFinite(hc.realized_2027_off_peak?.margin) ||
                    Number.isFinite(hc.realized_2027_off_peak?.margin_pct);
                  if (hasRealizedHc) {
                    const baselineMarginRange = rawRow.pre_ad_margin_range !== undefined
                      ? rawRow.pre_ad_margin_range
                      : (priorCal?.pre_ad_margin_range ?? null);
                    computedMargin = {
                      margin: hc.realized_2027_off_peak?.margin ?? null,
                      margin_pct: hc.realized_2027_off_peak?.margin_pct ?? null,
                      meets_30pct_floor: hc.realized_2027_off_peak?.meets_30pct_floor ?? null,
                      size_tier: hc.size_tier_2027?.size_tier ?? null,
                      fulfillment_usd: hc.advisory_gate1a_cap?.fulfillment_usd ?? null,
                      ...(baselineMarginRange ? { baseline_pre_ad_margin_range: baselineMarginRange } : {}),
                      recalculated_at: values['as-of'] ? values['as-of'].trim() : new Date().toISOString().slice(0, 10),
                    };
                  } else {
                    computedMargin = null;
                    recalculationPending.push({
                      form_id: target.formId,
                      spec_version: target.specVersion,
                      reason: 'incomplete_recalculate_profit_spec',
                      ...(Array.isArray(hc.missing_inputs) && hc.missing_inputs.length > 0 ? { missing_inputs: hc.missing_inputs } : {}),
                    });
                  }
                }
              }

              const { recalculate_profit_spec: _ignoredSpec, ...cleanRow } = rawRow;
              const flagSourceOverride = confirmOwnerFlag && cleanRow.owner_decision !== undefined && cleanRow.owner_decision !== null
                ? { owner_decision_source: 'owner_confirmed' }
                : (excludeDemoFlag ? { owner_decision_source: 'script_demo_excluded' } : {});
              saved.push(store.upsertCalibrationTracking({
                ...cleanRow,
                spec_version: target.specVersion,
                ...flagSourceOverride,
                ...(scopedBatchId && cleanRow.batch_id === undefined ? { batch_id: scopedBatchId } : {}),
                ...(computedMargin !== undefined ? { recalculated_margin: computedMargin } : {}),
              }));
            }
          });
        }
        const filterOpts = {
          batch_id: scopedBatchId,
          form_id: scopedFormId,
        };
        const listed = wantList || (!inputPath && !wantSummary)
          ? store.listCalibrationTracking(filterOpts)
          : null;
        const summary = wantSummary
          ? store.getCalibrationRetrospectiveSummary(filterOpts)
          : null;
        const out = {
          ok: true,
          command,
          ...(saved.length > 0 ? { saved_count: saved.length, saved } : {}),
          ...(recalculationPending.length > 0 ? { recalculation_pending: recalculationPending } : {}),
          ...(listed ? { count: listed.length, records: listed } : {}),
          ...(summary ? { retrospective_summary: summary } : {}),
        };
        checkOperatorPayload(out);
        const json = `${JSON.stringify(out, null, 2)}\n`;
        if (values.output) {
          await writeSingleFileSafe(
            resolve(values.output),
            Buffer.from(json, 'utf8'),
            [...sqlitePaths(dbPath), ...(inputPath ? [inputPath] : [])],
          );
        }
        streams.stdout.write(json);
        return 0;
      }

      if (['selection-agent-loop','resume','record-card-step'].includes(command)) {
        const { executeSelectionRun } = await import('./cli/selection-run.mjs');
        const result = await executeSelectionRun(command, values, { store, dbPath, defaultProfile: DEFAULT_R59_PROFILE_PATH,
          receiptDirectory, readJsonFileSafe, checkOperatorPayload, assertLiveBudgetPath,
          enrichBatchFn: enrichBatchAndResultFromStore, testHooks });
        checkOperatorPayload(result);
        streams.stdout.write(stringifyCliJson(result) + '\n');
        return 0;
      }

      if (command === 'assemble-live-batch') {
        if (values.spec && values.input && resolve(values.spec) !== resolve(values.input)) throw new Phase2CliError('--spec 与 --input 指向不同文件。');
        const inputPath = resolve(requireOption(values.spec ?? values.input, 'spec'));
        const profilePath = values.profile ? resolve(values.profile) : DEFAULT_R59_PROFILE_PATH;
        const spec = await readJsonFileSafe(inputPath, '实时批次组装规格文件');
        const profile = await readJsonFileSafe(profilePath, '评分配置文件');
        if ((profile.revision ?? 59) < 59) {
          throw new Phase2CliError('当前主线仅运行 Revision 59+（r50–r58 已冻结归档至 Git 标签 archive/r50-r58-frozen-replay-20261125）。');
        }
        const reportDir = values['report-dir'] ? resolve(values['report-dir']) : null;
        const batchOutPath = values['batch-out'] ? resolve(values['batch-out']) : null;
        const assembled = await assembleAndCommitLiveBatch({
          store,
          dbPath,
          spec: {
            ...spec,
            ...(values['allow-synthetic'] === true ? { allow_synthetic_without_receipts: true } : {}),
          },
          specBaseDir: dirname(inputPath),
          profile,
          reportDir,
          batchOutPath,
          batchId: values['batch-id'] ? values['batch-id'].trim() : null,
          asOfDate: values['as-of'] ? values['as-of'].trim() : null,
          receiptStoreDir: receiptDirectory(values, spec, inputPath, testHooks), testHooks,
          enrichBatchFn: enrichBatchAndResultFromStore,
        });
        const out = {
          ok: true,
          command,
          batch_id: assembled.batch_id,
          as_of_date: assembled.as_of_date,
          candidate_count: assembled.scored.candidates.length,
          summary: assembled.scored.summary,
          result_sha256: assembled.result_sha256,
          html_sha256: assembled.html_sha256,
          verified_raw_asin_count: assembled.verified_raw_asin_count,
          ...(reportDir ? { report_dir: sanitizeCliDisplayPath(reportDir) } : {}),
          ...(batchOutPath ? { batch_out: sanitizeCliDisplayPath(batchOutPath) } : {}),
        };
        checkOperatorPayload(out);
        const json = `${stringifyCliJson(out)}\n`;
        if (values.output) {
          await writeSingleFileSafe(
            resolve(values.output),
            Buffer.from(json, 'utf8'),
            [...sqlitePaths(dbPath), inputPath, profilePath, ...(batchOutPath ? [batchOutPath] : [])],
          );
        }
        streams.stdout.write(json);
        return 0;
      }

      if (command === 'daily-batch' || command === 'single-product' || command === 'single-dive' || command === 'reverse-1688') {
        const { runDailyWorkflowBatchCommand } = await import('./cli/batch-commands.mjs');
        return await runDailyWorkflowBatchCommand({
          command,
          values,
          streams,
          store,
          dbPath,
          testHooks,
          helpers: {
            assertLiveBudgetPath,
            Phase2CliError,
            requireOption,
            readJsonFileSafe,
            writeSingleFileSafe,
            writeReportArtifacts,
            enrichBatchAndResultFromStore,
            checkOperatorPayload,
            sanitizeCliDisplayPath,
            stringifyCliJson,
            sqlitePaths,
          },
        });
      }

      throw new Phase2CliError(`未知命令：${command}\n${USAGE.trim()}`);
    } finally {
      store.close();
    }
  } catch (error) {
    const rawMsg = error instanceof Phase2CliError || error instanceof TypeError || error instanceof Error
      ? error.message
      : '执行失败。';
    const message = sanitizeDiagnosticText(rawMsg);
    streams.stderr.write(`Phase 2 CLI 失败：${message}\n`);
    return 2;
  }
}

const isDirectPhase2CliEntry = (() => {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  if (resolve(process.argv[1]) === selfPath) return true;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(selfPath);
  } catch {
    return false;
  }
})();
if (isDirectPhase2CliEntry) {
  process.exitCode = await runPhase2Cli();
}
