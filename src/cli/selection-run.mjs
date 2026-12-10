import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openOpenAiBudgetLedger } from '../openai/budget-ledger.mjs';

const actionNames = {
  investigate: '定型并绑定主买词', main_entry: '核主买词', pagination: '核搜索停页',
  visual_peers: '核同规格同行', price_band: '核价格带', first_factory: '核第一家工厂',
  next_complete_factory: '续核下一家齐套工厂', sp_api_finalist: '补只读 SP-API 校准',
  total_rating_count: '补同行总评数', factory_1688_views: '补原 1688 报价的详情图',
  reframe_image: '重框目标变体图片', supplement_keyword: '补查一个品类词', inspect_factories: '核源头工厂',
  pending_evidence: '补本次实查原件',
  Step5: '续办缺失的 Step 5 回执', Gate4: '完成本卡 Astra 终审', adjudicate: '据现有事实裁决', sealed: '已封存',
};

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
    const hasCards = store._hasTable('selection_run_cards');
    if (!hasCards || (run.delivery_json && !db.prepare('SELECT 1 FROM selection_run_cards WHERE batch_id=? LIMIT 1').get(run.batch_id))) {
      const previous = JSON.parse(run.delivery_json ?? 'null')?.selection_ledger;
      board.counts = { sourcing_passed: null, step5_prequalified: null, gate4_delivered: previous?.delivered ?? null };
      Object.assign(board.dispositions, previous?.dispositions);
      board.checkpoint = JSON.parse(run.checkpoint_json ?? 'null');
      board.next_action = run.delivery_json ? '已发布，可读既有报告' : board.checkpoint?.step_id ?? '续办历史批次';
      return board;
    }
    const counts = db.prepare(`SELECT SUM(sourcing_passed) AS sourcing_passed,SUM(step5_prequalified) AS step5_prequalified,
      SUM(gate4_delivered) AS gate4_delivered FROM selection_run_cards WHERE batch_id=?`).get(run.batch_id);
    for (const key of Object.keys(board.counts)) board.counts[key] = counts[key] ?? 0;
    const published = JSON.parse(run.delivery_json ?? 'null')?.selection_ledger;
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
    const rows = db.prepare(`SELECT r.reservoir_id,r.form_id,r.target_spec_version AS spec_version,r.inspected_spec_sha256 AS spec_sha256,
      r.card_as_of_date,c.next_action,r.scratch_reason_code AS wait_reason FROM reservoir_items r LEFT JOIN selection_run_cards c ON c.batch_id=r.claim_batch_id AND c.reservoir_id=r.reservoir_id
      WHERE r.claim_batch_id=? AND (r.status IN ('investigating','paused_external') OR
        (r.status='parked_pending_pool' AND c.decision_json IS NULL AND r.scratch_reason_code GLOB 'wait_*')) ORDER BY claim_sequence`).all(run.batch_id);
    const remote = store._hasTable('openai_request_ledger')
      ? "SELECT attempt_id,provider_response_id FROM openai_request_ledger WHERE status IN ('in_progress','pending_recovery')"
      : 'SELECT NULL AS attempt_id,NULL AS provider_response_id WHERE 0';
    const attempts = db.prepare(`WITH pending AS (SELECT attempt_id,NULL AS provider_response_id FROM api_request_ledger
      WHERE status IN ('reserved','in_flight','unknown_needs_reconciliation') UNION ALL ${remote})
      SELECT a.task,a.attempt_id,p.provider_response_id,
      CASE WHEN p.provider_response_id IS NULL THEN '原请求待核对，禁止重发' ELSE '凭已存单号查询原请求' END AS recovery_action
      FROM selection_card_attempts a JOIN pending p USING(attempt_id) WHERE a.batch_id=? AND a.reservoir_id=?`);
    const factories = db.prepare("SELECT quote_id,factory_id,json_extract(sku_lines_json,'$[0].offer_id') AS offer_id,quote_status FROM sourcing_quotes_1688 WHERE form_id=? AND spec_version=?");
    board.in_flight = rows.map(row => {
      const action = row.next_action ?? 'investigate';
      return { ...row, next_action: action, action_zh: actionNames[action] ?? action,
        factories: row.form_id ? factories.all(row.form_id, row.spec_version) : [],
        attempts: attempts.all(run.batch_id, row.reservoir_id) };
    });
    board.checkpoint = JSON.parse(run.checkpoint_json ?? 'null');
    const wave = db.prepare("SELECT wave_id,channel_outcomes_json FROM discovery_waves WHERE batch_id=? AND status IN ('active','paused_error') ORDER BY rowid DESC LIMIT 1").get(run.batch_id);
    if (wave) board.wave = { wave_id: wave.wave_id, next_action: JSON.parse(wave.channel_outcomes_json ?? '{}').next_action ?? null };
    board.next_action = run.delivery_json ? '已发布，可读既有报告' : run.dispatch_frozen ? '仅用已存回执发布' :
      board.in_flight[0]?.action_zh ?? board.wave?.next_action?.step ?? (board.reservoir_remaining ? '领下一张线索' : '续查发现渠道');
    return board;
  } finally {
    db.exec('ROLLBACK');
    budget.close();
  }
}

// Keep all cards visible in a bounded number of lines even for large batches.
export function formatSelectionBoard(command, board) {
  const labels = '1688 稳过 / Step 5 预入围 / Gate-4 实过交付';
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
  const defaultCacheKey = resolve('.local/secrets/openai-credentials.json');
  const credentialFile = values['credential-file'] ?? (!wantPaidWorkflow && existsSync(defaultCacheKey) ? defaultCacheKey : null);
  const readCache = credentialFile && store._hasTable('openai_request_ledger') &&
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
  if (!credentialFile) throw new Error('启用付费工作流需要 --credential-file。');
  const { OpenAiClient } = await import('../openai/client.mjs');
  const ledger = openOpenAiBudgetLedger(store, { ...testHooks?.testLedgerOptions, readOnly: !wantPaidWorkflow });
  try {
    const client = new OpenAiClient({ ...testHooks?.openAiClientOptions, ledger, credentialFile: resolve(credentialFile) });
    const policy = {
      accountScope: values['account-scope'],
      ...(values.background === false ? { background: false } : {}),
    };
    return await execute({ workflow: { enabled: wantPaidWorkflow, client, policy },
      gate4: gate4Hook });
  } finally { ledger.close(); }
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
    connectors = { callTool: module.callTool, discoverySources: module.discoverySources, supports: module.supports, sellerId: module.sellerId };
  }
  return withSelectionWorkflowHooks({
    ...values,
    enable: Boolean(values.enable && !frozen && !prior?.delivery_json),
    gate4: Boolean(values.gate4 && !frozen && !prior?.delivery_json),
  },
    { store, dbPath, assertLiveBudgetPath, testHooks }, hooks =>
    runSelectionAgentLoop({ store, dbPath, profile, manifest, batchId, evidenceDir,
      ...(inputPath ? { specBaseDir: dirname(inputPath) } : {}),
      asOfDate: values['as-of'] ?? manifest.as_of_date, reportDir: values['report-dir'], stopRequested: values.stop,
      takeover: command === 'resume' && (values.run || values['reconcile-crashed']), limit: values.limit == null ? undefined : Number(values.limit),
      maxWaves: values['max-waves'] == null ? undefined : Number(values['max-waves']),
      apiConcurrency: values['api-concurrency'] == null ? undefined : Number(values['api-concurrency']),
      step5Concurrency: values['step5-concurrency'] == null ? undefined : Number(values['step5-concurrency']),
      gate4Concurrency: values['gate4-concurrency'] == null ? undefined : Number(values['gate4-concurrency']),
      serviceTier: values['service-tier'], resumeSurface: values['resume-surface'], enrichBatchFn,
      providers: { accountScope: values['account-scope'], ...connectors, ...testHooks?.selectionProviders }, openaiHooks: hooks, testHooks,
      receiptStoreDir: receiptDirectory(values, manifest, inputPath, testHooks) }));
}
