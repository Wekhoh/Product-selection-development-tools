import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openOpenAiBudgetLedger } from '../openai/budget-ledger.mjs';
import { saveEvidenceFile, screeningAnswer } from '../selection-foreground.mjs';
import { selectionRunScope } from '../selection-loop-journal.mjs';
import { canonicalJson, sha256Hex } from '../utils/objects.mjs';

const actionNames = {
  investigate: '定型并绑定主买词', main_entry: '核主买词', pagination: '核搜索停页',
  visual_peers: '核同规格同行', price_band: '核价格带', first_factory: '核第一家工厂',
  representative_package: '选择真实同款包装', third_supplier: '判断第三家是否值得核实', bid_coverage: '核实已取竞价的代表性',
  next_complete_factory: '续核下一家齐套工厂', sp_api_finalist: '补只读 SP-API 校准',
  total_rating_count: '补同行总评数', factory_1688_views: '补原 1688 报价的详情图',
  reframe_image: '重框目标变体图片', supplement_keyword: '补查一个品类词', inspect_factories: '核对齐套供应商',
  pending_evidence: '补本次实查原件', category_return: '补类目退货率', newcomer_traffic: '补新品流量结构',
  Step5: '续办缺失的 Step 5 回执', Gate4: '完成本卡 Astra 终审', adjudicate: '据现有事实裁决', sealed: '已封存',
};

function nextAction(board, named) {
  const { mode } = board.scope;
  const checkpoint = board.status === 'waiting_for_evidence' ? board.checkpoint : null;
  const wave = board.wave?.next_action?.step;
  if (mode === 'intake_only') return wave ?? (checkpoint ? '查看本波入池结果与断点' : '续查发现渠道');
  // Keep every claim visible. A market-only handoff can already have a sourcing
  // step saved for later, but the current run cannot dispatch that step.
  const first = board.in_flight.find(card => card.wait_reason !== 'wait_request_reconciliation'
    && (!named || named.includes(card.reservoir_id))
    && (mode !== 'named_market' || card.attempts.length ||
      (card.reservoir_id === checkpoint?.reservoir_id && card.next_action === checkpoint.step_id)));
  if (first?.work_state === 'request_pending') return '等待原请求返回，不重复派发';
  if (first) return first.attempts[0]?.recovery_action ?? first.action_zh;
  if (named) return '查看点名调查结果与断点';
  return wave ?? (board.reservoir_remaining ? '领下一张线索' : '续查发现渠道');
}

export function selectionRunStatus(store, batchId, accountScope, { discoveryRadar = false } = {}) {
  const { db } = store;
  const budget = openOpenAiBudgetLedger(store, { readOnly: true });
  db.exec('BEGIN');
  try {
    const run = store._hasTable('selection_runs') && (batchId
      ? db.prepare('SELECT * FROM selection_runs WHERE batch_id=?').get(batchId)
      : db.prepare('SELECT * FROM selection_runs ORDER BY updated_at DESC,rowid DESC LIMIT 1').get());
    if (!run && batchId) throw new Error('找不到指定的选品批次。');
    const { policy, monthly } = budget.getStatus({ accountScope });
    const summary = store.getSummary();
    const quota = summary.quota;
    const board = { batch_id: run?.batch_id ?? null, status: run?.status ?? 'no_batch', target: run?.target ?? null,
      dispatch_frozen: Boolean(run?.dispatch_frozen), counts: { sourcing_passed: 0, step5_prequalified: 0, gate4_delivered: 0 },
      in_flight: [], dispositions: { hard_excluded: 0, deferred: 0, crossing_30pct_interval: 0, private_mold_reserved: 0,
        pending_evidence: 0, packaging_redesign_shortlist: 0 },
      reservoir_remaining: store._hasTable('reservoir_items') ? db.prepare("SELECT COUNT(*) AS n FROM reservoir_items WHERE status='queued'").get().n : 0,
      openai: { enabled: policy.enabled, month: monthly.month_utc, monthly_limit_cents: policy.monthly_limit_cents,
        committed_cents: monthly.current_month_committed_cents ?? monthly.committed_cents, pending: monthly.active_attempt_count },
      third_party: quota.by_lane, summary };
    if (discoveryRadar) board.discovery_radar = store.reservoir.discoveryContext();
    if (!run) return board;
    const context = JSON.parse(run.context_json ?? '{}') ?? {};
    const published = JSON.parse(run.delivery_json ?? 'null')?.selection_ledger;
    const { mode, named } = selectionRunScope(context);
    board.scope = {
      mode: run.context_json ? mode : 'unknown',
      named_count: named?.length ?? 0,
      limits: { api: context.apiConcurrency ?? null, model: context.step5Concurrency ?? null, review: context.gate4Concurrency ?? null },
    };
    board.progress = { reviewed_qualifying: null, verified_delivered: published?.delivered ?? (run.delivery_json ? null : 0) };
    board.checkpoint = JSON.parse(run.checkpoint_json ?? 'null');
    const stop = run.status === 'owner_stopped' ? '主人已停止，保留原记录，不再派发' :
      run.delivery_json ? '已发布，可读既有报告' : run.dispatch_frozen ? '仅用已存回执发布' :
      run.status === 'paused' ? '批次已暂停，先核对暂停断点' : null;
    const hasCards = store._hasTable('selection_run_cards');
    // The reservoir catalog spans batches. Show which products this batch actually touched,
    // in first-recorded order, without sending a second catalog to the planner.
    if (discoveryRadar && hasCards) {
      board.investigation_history = db.prepare(`SELECT c.reservoir_id,r.canonical_label,r.primary_direction,
        json_extract(r.merge_provenance_json,'$[0].wave_id') AS origin_wave,c.next_action,c.disposition
        FROM selection_run_cards c JOIN reservoir_items r USING(reservoir_id)
        WHERE c.batch_id=? ORDER BY c.rowid`).all(run.batch_id);
    }
    if (!hasCards || (run.delivery_json && !db.prepare('SELECT 1 FROM selection_run_cards WHERE batch_id=? LIMIT 1').get(run.batch_id))) {
      board.counts = { sourcing_passed: null, step5_prequalified: null, gate4_delivered: published?.delivered ?? null };
      Object.assign(board.dispositions, published?.dispositions);
      board.next_action = stop ?? board.checkpoint?.step_id ?? '续办历史批次';
      return board;
    }
    const counts = db.prepare(`SELECT SUM(sourcing_passed) AS sourcing_passed,SUM(step5_prequalified) AS step5_prequalified,
      SUM(gate4_delivered) AS gate4_delivered,
      SUM(gate4_delivered=1 OR next_action IN ('ready_for_delivery','carried_forward')) AS reviewed_qualifying
      FROM selection_run_cards WHERE batch_id=?`).get(run.batch_id);
    for (const key of Object.keys(board.counts)) board.counts[key] = counts[key] ?? 0;
    board.progress.reviewed_qualifying = counts.reviewed_qualifying ?? 0;
    // The original counters are retained for existing consumers of the status command.
    if (published) board.counts.gate4_delivered = published.delivered;
    for (const row of db.prepare('SELECT disposition,COUNT(*) AS n FROM selection_run_cards WHERE batch_id=? GROUP BY disposition').all(run.batch_id)) {
      if (row.disposition in board.dispositions) board.dispositions[row.disposition] = row.n;
    }
    board.dispositions.hard_excluded = db.prepare(`SELECT COUNT(DISTINCT r.form_id) AS n
      FROM selection_run_cards c JOIN reservoir_items r USING(reservoir_id)
      WHERE c.batch_id=? AND c.disposition='hard_excluded'`).get(run.batch_id).n;
    const gate0SkippedCount = db.prepare(`SELECT COUNT(DISTINCT COALESCE(json_extract(lead.value,'$.form_id'), json_extract(lead.value,'$.lead_id'))) AS n
      FROM discovery_waves w, json_each(w.channel_outcomes_json,'$.gate0_skipped') lead
      WHERE w.batch_id=?`).get(run.batch_id).n;
    if (gate0SkippedCount > 0) board.dispositions.gate0_channel_skipped = gate0SkippedCount;
    const rows = db.prepare(`SELECT r.reservoir_id,r.canonical_label,r.primary_direction,r.source_channels_json,
      r.form_id,r.target_spec_version AS spec_version,r.inspected_spec_sha256 AS spec_sha256,
      r.status AS claim_status,r.card_as_of_date,c.next_action,r.scratch_reason_code AS wait_reason FROM reservoir_items r LEFT JOIN selection_run_cards c ON c.batch_id=r.claim_batch_id AND c.reservoir_id=r.reservoir_id
      WHERE r.claim_batch_id=? AND (r.status IN ('investigating','paused_external') OR
        (r.status='parked_pending_pool' AND c.decision_json IS NULL AND r.scratch_reason_code GLOB 'wait_*')) ORDER BY claim_sequence`).all(run.batch_id);
    const remote = store._hasTable('openai_request_ledger')
      ? "SELECT attempt_id,status,provider_response_id FROM openai_request_ledger WHERE status IN ('in_progress','pending_recovery')"
      : 'SELECT NULL,NULL,NULL WHERE 0';
    const attempts = db.prepare(`WITH pending AS (SELECT attempt_id,status,NULL AS provider_response_id FROM api_request_ledger
      WHERE status IN ('reserved','in_flight','unknown_needs_reconciliation') UNION ALL ${remote})
      SELECT a.reservoir_id,a.task,a.attempt_id,p.status,p.provider_response_id,
      CASE WHEN p.provider_response_id IS NULL THEN '原请求待核对，禁止重发' ELSE '凭已存单号查询原请求' END AS recovery_action
      FROM selection_card_attempts a JOIN pending p USING(attempt_id) WHERE a.batch_id=?`).all(run.batch_id);
    const byCard = Map.groupBy(attempts, attempt => attempt.reservoir_id);
    const open = new Set(attempts.map(row => row.attempt_id));
    const reconcile = new Set(attempts.filter(row => ['unknown_needs_reconciliation', 'pending_recovery'].includes(row.status))
      .map(row => row.attempt_id));
    board.progress.open_card_requests = open.size;
    board.progress.reconciliation_required = reconcile.size;
    const factories = db.prepare("SELECT quote_id,factory_id,json_extract(sku_lines_json,'$[0].offer_id') AS offer_id,quote_status FROM sourcing_quotes_1688 WHERE form_id=? AND spec_version=?");
    board.in_flight = rows.map(({ source_channels_json, ...row }) => {
      const action = row.next_action ?? 'investigate';
      const pending = byCard.get(row.reservoir_id) ?? [];
      const work_state = pending.some(p => reconcile.has(p.attempt_id)) ? 'reconcile'
        : pending.length ? 'request_pending'
        : row.claim_status !== 'investigating' || run.status !== 'active' ? 'waiting' : 'assigned';
      return { ...row, channels: JSON.parse(source_channels_json), work_state, next_action: action, action_zh: actionNames[action] ?? action,
        factories: row.form_id ? factories.all(row.form_id, row.spec_version) : [], attempts: pending };
    });
    const wave = db.prepare(`SELECT wave_id,status,channel_outcomes_json FROM discovery_waves
      WHERE batch_id=? ORDER BY rowid DESC LIMIT 1`).get(run.batch_id);
    if (wave) {
      const { next_action, directions, source_access, intake_counts } = JSON.parse(wave.channel_outcomes_json ?? '{}');
      board.latest_wave = { wave_id: wave.wave_id, status: wave.status, source_access, directions, intake_counts };
      if (['active', 'paused_error'].includes(wave.status)) board.wave = { wave_id: wave.wave_id, next_action: next_action ?? null };
    }
    board.next_action = stop ?? nextAction(board, named);
    return board;
  } finally {
    db.exec('ROLLBACK');
    budget.close();
  }
}

// Keep all cards visible in a bounded number of lines even for large batches.
export function formatSelectionBoard(command, board) {
  const labels = '采购毛利达标（含部分售价达标） / 初筛预入围 / 终审通过';
  const entries = Object.entries({ ok: true, command, count_labels_zh: labels, ...board });
  const fields = entries.map(([key,value]) => {
    if (key !== 'in_flight' || !value.length) return JSON.stringify(key) + ': ' + JSON.stringify(value);
    const groupSize = Math.ceil(value.length / 48);
    const lines = [];
    for (let i = 0; i < value.length; i += groupSize) lines.push(value.slice(i,i + groupSize).map(card => JSON.stringify(card)).join(', '));
    return '"in_flight": [\n' + lines.join(',\n') + '\n]';
  });
  return '{\n' + fields.join(',\n') + '\n}\n';
}

export async function withSelectionWorkflowHooks(values, { store, dbPath, assertLiveBudgetPath, testHooks }, execute) {
  const offline = values.offline || values['dry-run'];
  const wantPaidWorkflow = !offline && Boolean(values.enable);
  const wantGate4 = !offline && Boolean(values.gate4 || values.enable);
  const credentialFile = values['credential-file'];
  const readCache = store._hasTable('openai_request_ledger') &&
    store.db.prepare('SELECT 1 FROM openai_request_ledger LIMIT 1').get();
  if (!wantPaidWorkflow && !wantGate4 && !readCache) return execute(testHooks?.openaiHooks);
  const gate4Hook = wantGate4
    ? { enabled: true, ...(values['codex-bin'] ? { codexBin: values['codex-bin'] } : {}) }
    : undefined;
  // Local subscription Astra Gate-4 ($0 API spend) runs without requiring paid OpenAI --enable or --credential-file.
  if (!wantPaidWorkflow && !readCache) {
    return execute({ ...(testHooks?.openaiHooks ?? {}), gate4: gate4Hook });
  }
  if (wantPaidWorkflow) assertLiveBudgetPath(dbPath, testHooks);
  if (wantPaidWorkflow && !credentialFile) throw new Error('启用付费工作流需要 --credential-file。');
  const { OpenAiClient } = await import('../openai/client.mjs');
  const ledger = openOpenAiBudgetLedger(store, { ...testHooks?.testLedgerOptions, readOnly: !wantPaidWorkflow });
  try {
    const client = new OpenAiClient({ ...testHooks?.openAiClientOptions, ledger, ...(credentialFile ? { credentialFile: resolve(credentialFile) } : {}) });
    const policy = {
      accountScope: values['account-scope'], cacheOnly: !wantPaidWorkflow,
      ...(values.background === false ? { background: false } : {}),
    };
    return await execute({ workflow: { enabled: wantPaidWorkflow, client, policy },
      gate4: gate4Hook });
  } finally { ledger.close(); }
}

// File handoff for coding clients without an in-process decision callback. One
// reply map covers all ready items. A changed question gets a different key.
function localDecisions(dir, batchId, answers, pending) {
  return question => {
    const data = JSON.stringify({ batch_id: batchId, ...question }, (_, value) => {
      if (typeof value !== 'string' || !value.startsWith('data:image/')) return value;
      const match = /^data:image\/(png|jpeg|webp);base64,/.exec(value);
      if (!match) return value;
      const bytes = Buffer.from(value.slice(match[0].length), 'base64');
      const sha256 = sha256Hex(bytes), file = sha256 + '.' + match[1];
      saveEvidenceFile(dir, file, bytes, sha256);
      return { file, sha256 };
    });
    const body = canonicalJson(JSON.parse(data));
    const id = sha256Hex(body);
    const file = id + '.json';
    saveEvidenceFile(dir, file, body, id);
    if (!screeningAnswer(question, answers[id])) {
      pending.push({ id, file, kind: question.kind, form_id: question.target_spec.form_id });
    }
    return answers[id];
  };
}

export async function executeSelectionRun(command, values, { store, dbPath, defaultProfile, receiptDirectory,
  readJsonFileSafe, checkOperatorPayload, assertLiveBudgetPath, enrichBatchFn, testHooks = {} }) {
  const inputPath = values.input && resolve(values.input);
  const evidenceDir = values['evidence-dir'] && resolve(values['evidence-dir']);
  const manifest = inputPath ? await readJsonFileSafe(inputPath, '历史回执清单') : {};
  if (inputPath) checkOperatorPayload(manifest);
  const batchId = values['batch-id'] ?? manifest.batch_id ??
    (command === 'resume' && store.db.prepare('SELECT batch_id FROM selection_runs ORDER BY updated_at DESC,rowid DESC LIMIT 1').get()?.batch_id);
  if (command === 'record-card-step') {
    const reservoirId = values['reservoir-id'];
    if (!batchId || !reservoirId || !values.step) throw new Error('逐步入账需要批次、线索、当前步骤和本步原件。');
    let source = inputPath && { entry: manifest, directory: dirname(inputPath) };
    if (!source && evidenceDir && values.step === 'investigate') {
      const { readDirectoryCard } = await import('../selection-loop-intake.mjs');
      const claim = store.db.prepare('SELECT reservoir_id,form_id FROM reservoir_items WHERE reservoir_id=? AND claim_batch_id=?')
        .get(reservoirId, batchId);
      if (claim) source = readDirectoryCard(evidenceDir, claim);
    }
    if (!source) throw new Error('缺少本步原件，请提供 --input，定型时也可使用 --evidence-dir。');
    const { recordSelectionCardStep } = await import('../selection-loop-investigation.mjs');
    return recordSelectionCardStep(store, { batchId, reservoirId, step: values.step,
      fragment: source.entry, sourceDir: source.directory, testHooks, enrichBatchFn });
  }
  const prior = store.db.prepare('SELECT * FROM selection_runs WHERE batch_id=?').get(batchId || '');
  if (values['resume-all'] && (command !== 'resume' || !values.run || values['stage1-card'] || values['investigate-card'] || values['intake-only'])) {
    throw new Error('--resume-all requires resume --run without --stage1-card, --investigate-card or --intake-only.');
  }
  if (command === 'resume' && !values.run && !values.stop && !values['reconcile-crashed'] && values.limit != null) {
    const requestedLimit = Number(values.limit);
    if (!prior || !Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit >= prior.target) {
      throw new Error('不带 --run 时，resume --limit <N> 仅用于将已有批次目标缩减至小于原目标数；继续实盘执行请显式传入 --run。');
    }
  }
  const { runSelectionAgentLoop } = await import('../selection-agent-loop.mjs');
  const profile = values.profile || !prior?.context_json ? await readJsonFileSafe(values.profile ?? defaultProfile, '评分配置文件') : undefined;
  const frozen = Boolean(values.stop || prior?.dispatch_frozen || (prior && values.limit != null && Number(values.limit) < prior.target));
  let connectors = {};
  if (values['connector-module'] && !values.offline && !values['dry-run'] && !frozen && !prior?.delivery_json) {
    const module = await import(pathToFileURL(resolve(values['connector-module'])).href);
    if (typeof module.callTool !== 'function') throw new Error('只读连接器模块需要导出 callTool(tool, params, context)。');
    connectors = { callTool: module.callTool, discoverySources: module.discoverySources, supports: module.supports,
      agentBrowserSession: module.agentBrowserSession, sellerId: module.sellerId, screeningDecision: module.screeningDecision };
  }
  const pending = [];
  if (values['host-dir'] && !connectors.screeningDecision && !values['dry-run'] && !frozen && !prior?.delivery_json) {
    const dir = resolve(values['host-dir']);
    const file = resolve(dir, 'answers.json');
    const answers = existsSync(file) ? await readJsonFileSafe(file, '主控判断') : {};
    checkOperatorPayload(answers);
    connectors.screeningDecision = localDecisions(dir, batchId, answers, pending);
  }
  const result = await withSelectionWorkflowHooks({
    ...values,
    enable: Boolean(values.enable && !frozen && !prior?.delivery_json),
    gate4: Boolean(values.gate4 && !frozen && !prior?.delivery_json),
  },
    { store, dbPath, assertLiveBudgetPath, testHooks }, hooks => {
    if (!values['intake-only'] && (hooks?.workflow?.enabled || connectors.callTool) &&
        !manifest.fx_snapshot && !JSON.parse(prior?.context_json ?? '{}').fxSnapshot) {
      throw new Error('实查前请提供本批汇率 fx_snapshot。优先实际结汇报价，否则用最新人民币中间价。');
    }
    return runSelectionAgentLoop({ store, dbPath, profile, manifest, batchId, evidenceDir, ownerSampleChecks: values.ownerSampleChecks,
      ...(inputPath ? { specBaseDir: dirname(inputPath) } : {}),
      asOfDate: values['as-of'] ?? manifest.as_of_date, reportDir: values['report-dir'], stopRequested: values.stop,
      takeover: command === 'resume' && (values.run || values['reconcile-crashed']), limit: values.limit == null ? undefined : Number(values.limit),
      maxWaves: values['max-waves'] == null ? undefined : Number(values['max-waves']),
      intakeOnly: values['intake-only'] === true,
      stage1Cards: values['resume-all'] ? null : values['stage1-card'],
      investigateCards: values['investigate-card'],
      apiConcurrency: values['api-concurrency'] == null ? undefined : Number(values['api-concurrency']),
      step5Concurrency: values['step5-concurrency'] == null ? undefined : Number(values['step5-concurrency']),
      gate4Concurrency: values['gate4-concurrency'] == null ? undefined : Number(values['gate4-concurrency']),
      serviceTier: values['service-tier'], resumeSurface: values['resume-surface'], enrichBatchFn,
      providers: { accountScope: values['account-scope'], ...connectors, ...testHooks?.selectionProviders }, openaiHooks: hooks, testHooks,
      receiptStoreDir: receiptDirectory(values, manifest, inputPath, testHooks) });
  });
  return pending.length ? { ...result, pending_decisions: pending } : result;
}
