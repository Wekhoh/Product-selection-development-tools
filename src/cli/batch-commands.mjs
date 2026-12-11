/**
 * Surgically extracted Batch API (`openai-batch-build`, `openai-batch-poll`) and
 * daily workflow batch (`daily-batch`, `single-product`, `single-dive`)
 * command handlers for `src/phase2-cli.mjs`.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { dirname, resolve } from 'node:path';
import { BUSINESS_THRESHOLDS } from '../business-thresholds.mjs';
import { sha256Hex } from '../store.mjs';
import { resolveWorkflowImages } from '../selection-artifacts.mjs';
import { sanitizeWorkflowEvidence } from '../contracts.mjs';
import { toUsSiteCalendarDate } from '../observations.mjs';
import { assembleAndCommitLiveBatch, isSelectionReceiptBatch } from '../live-assembly.mjs';
import { withSelectionWorkflowHooks } from './selection-run.mjs';
import {
  batchWorkflowTask, findBatchAttempt, workflowRequestsFromManifest,
} from '../openai/batch-workflow.mjs';
import {
  WORKFLOW_RESPONSES_TASKS,
  buildBatchJsonl,
  parseBatchInputJsonl,
} from '../openai/index.mjs';

async function publishQueueOutput(stdout, json) {
  if (!(stdout instanceof Writable)) {
    // Embedded callers can supply a synchronous or promise-returning sink.
    await stdout.write(json);
    return;
  }
  await new Promise((resolve, reject) => {
    stdout.once('error', reject);
    stdout.write(json, error => {
      if (error) return reject(error); // Node emits 'error' after the write callback.
      stdout.off('error', reject);
      resolve();
    });
  });
}

function summarizeBatchPollOutput(polled, {
  mode = 'polled',
  batchId,
  attemptId = null,
  receipt = null,
  downloadRequested = false,
  extra = {},
} = {}) {
  const parsedOutput = polled?.parsed_output ?? null;
  const parsedError = polled?.parsed_error ?? null;
  const reconciliation = polled?.reconciliation ?? null;
  const parsedOutputCount = parsedOutput
    ? (Number.isSafeInteger(parsedOutput.total_lines)
      ? parsedOutput.total_lines
      : (Array.isArray(parsedOutput.results) ? parsedOutput.results.length : 0))
    : (downloadRequested ? 0 : undefined);
  const parsedErrorCount = parsedError
    ? (Number.isSafeInteger(parsedError.total_lines)
      ? parsedError.total_lines
      : (Array.isArray(parsedError.results) ? parsedError.results.length : 0))
    : (downloadRequested ? 0 : undefined);
  const inputFileId = polled?.batch?.input_file_id ?? null;

  const batchErrors = Array.isArray(polled?.batch_errors) && polled.batch_errors.length > 0
    ? polled.batch_errors
    : (Array.isArray(polled?.batch?.errors?.data) && polled.batch.errors.data.length > 0 ? polled.batch.errors.data : null);

  return {
    mode,
    batch_id: polled?.batch_id ?? batchId ?? null,
    batch_status: polled?.batch_status ?? polled?.status ?? null,
    already_settled: polled?.already_settled === true,
    fenced: polled?.fenced === true,
    ...(attemptId ? { attempt_id: attemptId } : {}),
    ...(inputFileId ? { input_file_id: inputFileId, file_id: inputFileId } : {}),
    ...(polled?.output_file_id !== undefined ? { output_file_id: polled.output_file_id } : {}),
    ...(polled?.error_file_id !== undefined ? { error_file_id: polled.error_file_id } : {}),
    ...(batchErrors ? { batch_errors: batchErrors } : {}),
    ...(polled?.output_file_error ? { output_file_error: polled.output_file_error } : {}),
    ...(polled?.error_file_error ? { error_file_error: polled.error_file_error } : {}),
    ...(parsedOutputCount !== undefined ? { parsed_output_count: parsedOutputCount } : {}),
    ...(parsedErrorCount !== undefined ? { parsed_error_count: parsedErrorCount } : {}),
    ...(parsedOutput ? { parsed_output: parsedOutput } : {}),
    ...(parsedError ? { parsed_error: parsedError } : {}),
    ...(reconciliation ? {
      reconciliation,
      known_usage_cost_micros: reconciliation.known_usage_cost_micros,
      has_unknown_usage: reconciliation.has_unknown_usage,
    } : {}),
    ...(polled?.reused_workflow_lines ? { reused_workflow_lines: polled.reused_workflow_lines } : {}),
    ...(receipt ? { receipt } : {}),
    ...extra,
  };
}

/**
 * Stateless `openai-batch-build` handler.
 */
export async function runOpenAiBatchBuildCommand({ values, streams, helpers }) {
  const {
    Phase2CliError,
    requireOption,
    readJsonFileSafe,
    preflightSingleFileDestination,
    commitStagedSingleFile,
    cleanupStagedSingleFile,
    writeSingleFileSafe,
    sanitizeCliDisplayPath,
    workflowSearchOptions,
  } = helpers;
  const command = 'openai-batch-build';
  const task = requireOption(values.task, 'task');
  if (!Object.hasOwn(WORKFLOW_RESPONSES_TASKS, task)) {
    throw new Phase2CliError(
      `不支持的 --task "${task}"；可选值：${Object.keys(WORKFLOW_RESPONSES_TASKS).join(' | ')}。`,
    );
  }
  const inputPath = resolve(requireOption(values.input, 'input'));
  const outputPath = resolve(requireOption(values.output, 'output'));
  const rawPayload = await readJsonFileSafe(inputPath, 'OpenAI Batch 任务输入文件');
  const rawItems = Array.isArray(rawPayload)
    ? rawPayload
    : (Array.isArray(rawPayload?.items)
      ? rawPayload.items
      : (Array.isArray(rawPayload?.requests) ? rawPayload.requests : null));
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new Phase2CliError('Batch 输入 JSON 必须为非空数组，或包含非空 items[] 数组的对象。');
  }

  const options = { model: 'gpt-6.1-terra', reasoningEffort: 'xhigh', ...workflowSearchOptions(task, values['max-tool-calls']) };
  const items = rawItems.map((rawItem, idx) => {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new Phase2CliError(`Batch 第 ${idx + 1} 项必须为 JSON 对象。`);
    }
    const customId = typeof rawItem.custom_id === 'string' && rawItem.custom_id.trim()
      ? rawItem.custom_id.trim()
      : (typeof rawItem.customId === 'string' && rawItem.customId.trim()
        ? rawItem.customId.trim()
        : `${task}-${idx + 1}`);
    const taskPayload = rawItem.input && typeof rawItem.input === 'object' && !Array.isArray(rawItem.input)
      ? rawItem.input
      : (() => {
        const { custom_id: _c1, customId: _c2, ...rest } = rawItem;
        return rest;
      })();
    return { custom_id: customId, input: taskPayload };
  });

  const manifest = sanitizeWorkflowEvidence({ task, options, items }, 'workflow Batch manifest');
  const built = buildBatchJsonl(workflowRequestsFromManifest(resolveWorkflowImages(manifest, dirname(inputPath), { dbPath: values.db })), {
    endpoint: '/v1/responses',
    allowAstraApi: false,
  });
  const manifestPath = outputPath + '.workflow.json';
  const outputStage = await preflightSingleFileDestination(outputPath, [inputPath, manifestPath]);
  try {
    const portable = resolveWorkflowImages(manifest, dirname(inputPath), { relativeTo: dirname(manifestPath) });
    await writeSingleFileSafe(manifestPath, Buffer.from(JSON.stringify(portable)), [inputPath, outputPath]);
    await commitStagedSingleFile(outputStage, Buffer.from(built.jsonl, 'utf8'));
  } finally {
    await cleanupStagedSingleFile(outputStage);
  }

  const out = {
    ok: true,
    command,
    task,
    endpoint: '/v1/responses',
    model: 'gpt-6.1-terra',
    reasoning_effort: 'xhigh',
    service_tier: 'batch',
    output_path: sanitizeCliDisplayPath(outputPath),
    manifest_path: sanitizeCliDisplayPath(manifestPath),
    line_count: built.line_count,
    custom_ids: built.custom_ids,
    jsonl_sha256: built.jsonl_sha256,
    estimated_micros: built.estimated_micros,
    estimated_reservation_cents: built.estimated_reservation_cents,
  };
  streams.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  return 0;
}

/**
 * Live `openai-batch-poll` handler (submit JSONL via structured `requests[]`, read-only GET
 * recovery on existing/known batch IDs, zero duplicate POSTs on unknown submissions, and
 * full output/error file reconciliation by `custom_id`).
 */
export async function runOpenAiBatchPollCommand({
  values,
  accountScope,
  client,
  ledger,
  policy,
  submitJsonlPath,
  helpers,
}) {
  const { Phase2CliError, requireOption, checkOperatorPayload, spendReceipt } = helpers;
  const downloadOutput = values['download-output'] === true;

  if (submitJsonlPath && values['batch-id']) {
    throw new Phase2CliError('--submit-jsonl 与 --batch-id 不能同时传入；请二选一。');
  }

  const manifestPath = values['workflow-manifest'] ?? (submitJsonlPath && submitJsonlPath + '.workflow.json');
  const companion = manifestPath && (values['workflow-manifest'] || existsSync(manifestPath))
    ? resolveWorkflowImages(await helpers.readJsonFileSafe(manifestPath, 'Batch 原始任务输入清单'), dirname(resolve(manifestPath)), { db: ledger.db })
    : null;
  if (submitJsonlPath) {
    const jsonlText = await readFile(submitJsonlPath, 'utf8');
    checkOperatorPayload(jsonlText);
    const parsedInput = parseBatchInputJsonl(jsonlText, { defaultEndpoint: '/v1/responses' });
    const wireRequests = parsedInput.requests.map(({ workflow_context, ...request }) => request);
    const boundRequests = companion ? workflowRequestsFromManifest(companion, wireRequests) : wireRequests;
    const built = buildBatchJsonl(boundRequests, {
      endpoint: parsedInput.endpoint, accountScope,
      allowAstraApi: false,
    });
    const { logicalId, prior } = findBatchAttempt(ledger, accountScope, parsedInput.endpoint, built);
    if (prior) {
      if (prior.provider_response_id) {
        const polled = await client.retrieveBatch(prior.provider_response_id, {
          ...policy,
          maxRetries: 0,
          attemptId: prior.attempt_id,
          workflowManifest: companion,
          downloadOutput,
        });
        const receipt = spendReceipt(ledger, prior.attempt_id, accountScope);
        const result = summarizeBatchPollOutput(polled, {
          mode: 'recovered_existing_batch',
          batchId: prior.provider_response_id,
          attemptId: prior.attempt_id,
          receipt,
          downloadRequested: downloadOutput,
          extra: {
            reused_existing_attempt: true,
            duplicate_post_prevented: true,
            logical_request_id: logicalId,
            request_count: built.line_count,
            custom_ids: built.custom_ids,
          },
        });
        return { result, ok: polled.ok !== false };
      }

      const uploadedFileId = prior.batch_manifest?.uploaded_file_id ?? prior.batch_manifest?.input_file_id ?? null;
      const receipt = spendReceipt(ledger, prior.attempt_id, accountScope);
      const isRejected = prior.status === 'rejected';
      const result = {
        mode: isRejected ? 'prior_attempt_rejected' : 'pending_recovery_blocked',
        reused_existing_attempt: true,
        duplicate_post_prevented: true,
        fenced: prior.status === 'pending_recovery' || prior.status === 'in_progress',
        attempt_id: prior.attempt_id,
        logical_request_id: logicalId,
        input_file_id: uploadedFileId,
        file_id: uploadedFileId,
        batch_id: null,
        batch_status: prior.status,
        request_count: built.line_count,
        custom_ids: built.custom_ids,
        reason: isRejected
          ? 'Existing Batch submission attempt was previously rejected; fix input before submitting a new batch.'
          : 'Existing Batch submission attempt has no confirmed batch_id; refusing duplicate POST. Reconcile or inspect provider state before retrying.',
        receipt,
      };
      return { result, ok: false };
    }

    if (!companion && Object.values(built.line_specs).some(spec => batchWorkflowTask(spec.schema_json))) {
      throw new Phase2CliError('工作流 Batch 需要与 JSONL 同源的 .workflow.json 清单。');
    }
    const submitted = await client.submitBatch({
      requests: boundRequests,
      endpoint: parsedInput.endpoint,
      completion_window: '24h',
    }, { ...policy, maxRetries: 0, logicalRequestId: logicalId });
    if (submitted.reused_from_ledger) {
      return { ok: true, result: { ...submitted, mode: 'reused_from_ledger', request_count: built.line_count } };
    }
    const resolvedAttemptId = submitted.attempt_id ?? ledger.getAttemptByLogicalId(logicalId, { accountScope })?.attempt_id ?? null;
    if (downloadOutput && submitted.batch_id) {
      const polled = await client.retrieveBatch(submitted.batch_id, {
        ...policy, maxRetries: 0, attemptId: resolvedAttemptId, downloadOutput: true,
      });
      return {
        result: summarizeBatchPollOutput(polled, {
          mode: 'submitted', batchId: submitted.batch_id, attemptId: resolvedAttemptId, downloadRequested: true,
          receipt: spendReceipt(ledger, resolvedAttemptId, accountScope),
          extra: { logical_request_id: logicalId, request_count: built.line_count, custom_ids: built.custom_ids },
        }),
        ok: polled.ok !== false,
      };
    }
    const receipt = resolvedAttemptId ? spendReceipt(ledger, resolvedAttemptId, accountScope) : null;
    const inputFileId = submitted.input_file_id ?? null;
    const result = {
      mode: 'submitted',
      input_file_id: inputFileId,
      file_id: inputFileId,
      batch_id: submitted.batch_id ?? null,
      batch_status: submitted.batch_status ?? submitted.status ?? null,
      attempt_id: resolvedAttemptId,
      logical_request_id: submitted.logical_request_id ?? logicalId,
      request_count: built.line_count,
      custom_ids: built.custom_ids,
      receipt,
      ...(submitted.batch_manifest?.reused_workflow_lines
        ? { reused_workflow_lines: submitted.batch_manifest.reused_workflow_lines } : {}),
    };
    return { result, ok: Boolean(result.batch_id) };
  }

  const batchId = requireOption(values['batch-id'], 'batch-id');
  const explicitAttemptId = typeof values.attempt === 'string' && values.attempt.trim()
    ? values.attempt.trim()
    : null;
  const autoBoundAttempt = explicitAttemptId
    ? null
    : ledger.getAttemptByProviderResponseId(batchId, { accountScope, endpoint: '/v1/batches' });
  const resolvedAttemptId = explicitAttemptId ?? autoBoundAttempt?.attempt_id ?? null;

  const pollPolicy = {
    ...policy,
    maxRetries: 0,
    ...(resolvedAttemptId ? { attemptId: resolvedAttemptId } : { bindPendingRecoveryByManifest: true }),
    downloadOutput,
    workflowManifest: companion,
  };
  const polled = await client.retrieveBatch(batchId, pollPolicy);
  const finalAttemptId = resolvedAttemptId ?? polled?.attempt_id ?? null;
  const receipt = finalAttemptId ? spendReceipt(ledger, finalAttemptId, accountScope) : null;
  const result = summarizeBatchPollOutput(polled, {
    mode: 'polled',
    batchId,
    attemptId: finalAttemptId,
    receipt,
    downloadRequested: downloadOutput,
  });
  return { result, ok: polled.ok !== false };
}

/**
 * Stateful `daily-batch`, `single-product` and `single-dive` handler.
 */
export async function runDailyWorkflowBatchCommand({
  command,
  values,
  streams,
  store,
  dbPath,
  testHooks,
  defaultProfilePath,
  helpers,
}) {
  const {
    Phase2CliError,
    requireOption,
    readJsonFileSafe,
    readScoringProfile,
    writeSingleFileSafe,
    sanitizeCliDisplayPath,
    enrichBatchAndResultFromStore,
    checkOperatorPayload,
    stringifyCliJson,
    sqlitePaths,
  } = helpers;

  const hasFromStore = values['from-store'] === true;
  const hasPendingPool = values['pending-pool'] === true;
  const hasIncludeShown = values['include-shown'] === true;
  const hasDryRun = values['dry-run'] === true;
  if (values['resume-wait'] !== undefined) {
    if (values.recheck || values.input || values.output || hasFromStore || hasPendingPool || hasIncludeShown || values.limit !== undefined)
      throw new Phase2CliError('--resume-wait 只恢复指定原因的待核卡。');
    const waitReason = values['resume-wait'];
    const ids = store.reservoir.resumeWaiting({ waitReason, dryRun: hasDryRun });
    streams.stdout.write(stringifyCliJson({ ok: true, mode: 'resume_wait', wait_reason: waitReason, dry_run: hasDryRun, reservoir_ids: ids }) + '\n');
    return 0;
  }
  if (values.recheck !== undefined) {
    if (values.input || values.output || hasIncludeShown || hasPendingPool || values.limit !== undefined) {
      throw new Phase2CliError('--recheck 是单款重查，不能同时导入、导出或拉取新卡。');
    }
    const item = store.reservoir.requestReservoirRecheck(values.recheck, { dryRun: hasDryRun });
    streams.stdout.write(`${stringifyCliJson({ ok: true, command, mode: 'reservoir_recheck', dry_run: hasDryRun,
      reservoir_id: item.reservoir_id, status: item.status })}\n`);
    return 0;
  }
  let explicitLimit;
  if (values.limit !== undefined) {
    const rawLim = String(values.limit).trim();
    if (!/^\d+$/.test(rawLim)) {
      throw new Phase2CliError('参数 --limit 必须为 >= 1 的整数。');
    }
    const parsedLim = Number(rawLim);
    if (!Number.isSafeInteger(parsedLim) || parsedLim < 1) {
      throw new Phase2CliError('参数 --limit 必须为 >= 1 的整数。');
    }
    explicitLimit = parsedLim;
  }
  if (command !== 'daily-batch' && (hasFromStore || hasPendingPool || hasIncludeShown || explicitLimit !== undefined)) {
    throw new Phase2CliError(`参数 --from-store / --limit / --pending-pool / --include-shown 仅适用于 daily-batch 命令。`);
  }
  if (hasFromStore && values.input) {
    throw new Phase2CliError('--from-store 与 --input 不能同时使用。');
  }
  if (hasPendingPool && hasIncludeShown) {
    throw new Phase2CliError('--pending-pool 与 --include-shown 不能同时使用。');
  }
  if ((hasPendingPool || hasIncludeShown) && !hasFromStore) {
    throw new Phase2CliError('--pending-pool 与 --include-shown 必须与 --from-store 一起使用。');
  }

  const profilePath = values.profile ? resolve(values.profile) : defaultProfilePath;
  const profile = await readScoringProfile(profilePath, values['profile-revision']);

  if (hasFromStore) {
    const nowIso = store._now();
    const asOfDate = values['as-of'] ? values['as-of'].trim() : (toUsSiteCalendarDate(nowIso) ?? nowIso.slice(0, 10));
    const limit = explicitLimit ?? BUSINESS_THRESHOLDS.default_qualifying_card_limit;
    const queueState = store.getQueueState('gate1b_1688_queue');
    const selection = store.selectNextStoreBatch({
      limit,
      pendingPool: hasPendingPool,
      includeShown: hasIncludeShown,
      asOfDate,
    });
    const pause = store.reservoir.getActivePause(queueState);
    const shouldMarkPresented = !hasDryRun && !pause && selection.selected.some(f => !f.last_presented_at);
    if (shouldMarkPresented) store._assertWritable();
    const plannedPresentedAt = shouldMarkPresented ? new Date().toISOString() : null;
    const selectedForms = shouldMarkPresented
      ? selection.selected.map(s => ({
          ...s,
          last_presented_at: s.last_presented_at ?? plannedPresentedAt,
          presentation_count: s.last_presented_at ? s.presentation_count : 1,
        }))
      : selection.selected;
    const { selected: _ignoredSelected, ...selectionMeta } = selection;
    const outStore = {
      ok: true,
      command,
      mode: hasPendingPool ? 'from_store_pending_pool' : (hasIncludeShown ? 'from_store_include_shown' : 'from_store_queue'),
      limit,
      pending_pool: hasPendingPool,
      include_shown: hasIncludeShown,
      dry_run: hasDryRun,
      ...(!hasDryRun && pause ? {
        batch_paused: true,
        pause_status: pause.status,
        pause_reason: pause.pause_reason ?? pause.status,
        paused_surface_id: pause.surface_id ?? '1688',
        paused_form_id: pause.paused_form_id ?? null,
        resumable: true,
      } : {}),
      queue_state: queueState,
      marked_presented: shouldMarkPresented,
      presented_at: plannedPresentedAt,
      ...selectionMeta,
      selected_forms: selectedForms,
    };
    checkOperatorPayload(outStore);
    const jsonStore = `${stringifyCliJson(outStore)}\n`;
    if (values.output) {
      await writeSingleFileSafe(
        resolve(values.output),
        Buffer.from(jsonStore, 'utf8'),
        [...sqlitePaths(dbPath), profilePath],
      );
    }
    await publishQueueOutput(streams.stdout, jsonStore);
    if (shouldMarkPresented) store.markFormsPresented(selection.selected, plannedPresentedAt);
    return 0;
  }

  const inputPath = resolve(requireOption(values.input, 'input'));
  const spec = await readJsonFileSafe(inputPath, `${command} 输入文件`);
  checkOperatorPayload(spec);
  const nowIso = store._now();
  const asOfDate = values['as-of']
    ? values['as-of'].trim()
    : (spec.as_of_date ?? toUsSiteCalendarDate(nowIso) ?? nowIso.slice(0, 10));
  const requestedReportDir = values['report-dir']
    ? resolve(values['report-dir'])
    : (typeof spec.report_dir === 'string' && spec.report_dir.trim() ? resolve(dirname(inputPath), spec.report_dir.trim()) : null);

  const receiptBatch = isSelectionReceiptBatch(spec) ? spec : (spec.selection_evidence || spec.form?.form_id && spec.demand_pages)
    ? { as_of_date: asOfDate, candidates: [spec] } : null;
  if (receiptBatch) {
    if (command !== 'daily-batch' && receiptBatch.candidates.length !== 1) throw new Phase2CliError('单品原始回执模式每次仅支持 1 个候选。');
    const sourceBatch = command === 'daily-batch' && explicitLimit !== undefined
      ? { ...receiptBatch, candidates: receiptBatch.candidates.slice(0, explicitLimit) } : receiptBatch;
    const rescan = command !== 'daily-batch' && values.rescan === true;
    const assembled = await withSelectionWorkflowHooks({ ...values, enable: rescan && values.enable },
      { store, dbPath, testHooks, assertLiveBudgetPath: helpers.assertLiveBudgetPath }, openaiHooks =>
      assembleAndCommitLiveBatch({ store, dbPath, profile, specBaseDir: dirname(inputPath), singleProduct: command !== 'daily-batch',
      rescan, dispatchBatchId: values['batch-id'], serviceTier: values['service-tier'] ?? 'default',
      ownerRescanGate4: rescan && !values.offline && !hasDryRun
        ? { enabled: true, ...(values['codex-bin'] && { codexBin: values['codex-bin'] }) } : null,
      providers: testHooks?.selectionProviders, openaiHooks,
      spec: sourceBatch, asOfDate, batchId: values['batch-id'] ?? spec.batch_id, reportDir: requestedReportDir,
      receiptStoreDir: values['receipt-store-dir'] ? resolve(values['receipt-store-dir'])
        : spec.receipt_store_dir ? resolve(dirname(inputPath), spec.receipt_store_dir)
        : testHooks?.codexReceiptDir ?? testHooks?.receiptStoreDir, testHooks, enrichBatchFn: enrichBatchAndResultFromStore }));
    const first = assembled.batch.candidates[0];
    const outIngest = { ok: true, command, mode: 'ingested_and_scored', candidate_id: first?.id,
      ...(command !== 'daily-batch' ? { step5: first.step5_research } : {}),
      ...(rescan && first.step5_research.owner_requested && { gate4: {
        status: first.evidence_review?.validated_envelope ? 'complete' : first.step5_research.missing_tasks.length ? 'waiting_for_step5' : 'pending',
        review_id: first.evidence_review?.review_id ?? null,
      } }),
      result_sha256: assembled.result_sha256, html_sha256: assembled.html_sha256, summary: assembled.scored.summary,
      evaluations_recorded: assembled.scored.candidates.reduce((sum, card) => sum + (card.operating_periods?.length || 1), 0),
      ...(requestedReportDir ? { exported: { report_dir: sanitizeCliDisplayPath(requestedReportDir), result_sha256: assembled.result_sha256, html_sha256: assembled.html_sha256 } } : {}) };
    checkOperatorPayload(outIngest);
    const jsonIngest = `${stringifyCliJson(outIngest)}\n`;
    if (values.output) {
      await writeSingleFileSafe(resolve(values.output), Buffer.from(jsonIngest, 'utf8'), [...sqlitePaths(dbPath), inputPath, profilePath]);
    }
    streams.stdout.write(jsonIngest);
    return 0;
  }
  if (values.rescan) {
    throw new Phase2CliError('--rescan 需要 --input 提供当前规格的原始回执清单，才能重新核验报价、同行、毛利和终审。');
  }

  if (requestedReportDir) throw new Phase2CliError('生成本规格报告需要原始回执清单，请通过 --input 指定。');
  const items = command === 'daily-batch' ? (spec.items ?? (Array.isArray(spec) ? spec : [spec])) : [spec.item ?? spec];
  const selected = explicitLimit === undefined ? items : items.slice(0, explicitLimit);
  const seeds = selected.map(item => {
    if (!item || typeof item !== 'object' || item.scored_batch || item.research_out || item.objective_candidate ||
        item.deep_research_executor || item.scenarios || item.gate1a_scenarios || item.early_screen_scenarios ||
        item.quote || item.quotes || item.quotes_1688) {
      throw new Phase2CliError('当前规格评分、报价和研究结论需要原始回执。请提供选品原件清单。');
    }
    const { asin, keyword, post_url: url, form } = item;
    let formId = form?.form_id ?? item.form_id;
    if (!formId && asin) formId = 'form-' + String(asin).trim().toLowerCase();
    if (!formId && keyword) {
      const slug = keyword.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
      formId = 'form-kw-' + (slug || sha256Hex(keyword).slice(0, 10));
    }
    if (!formId && url) formId = 'form-post-' + sha256Hex(url).slice(0, 10);
    requireOption(formId, 'form_id');
    const label = form?.label ?? item.label ?? keyword ?? asin ?? formId;
    const leads = item.leads ?? (asin || keyword || url || item.social_bridge ? [{
      lead_id: item.lead_id ?? 'ld-dive-' + formId,
      source_channel: item.source_channel ?? (url || item.social_bridge ? 'reddit' : 'sellersprite_supply_gap'),
      source_ref: item.source_ref ?? url ?? (asin ? 'https://www.amazon.com/dp/' + asin : 'search://keyword/' + formId),
      phrase_or_title: label,
      observed_at: asOfDate,
      disposition: 'product',
      social_bridge: item.social_bridge,
    }] : []);
    return { form: {
      ...form, form_id: formId, label, product_family_key: form?.product_family_key ?? item.product_family_key ?? formId,
      buyer_task: form?.buyer_task ?? item.buyer_task ?? label,
      saleable_set_composition: form?.saleable_set_composition ?? item.saleable_set_composition ?? [{ component_id: 'unit', qty_per_saleable_set: 1 }],
      target_child_asin: form?.target_child_asin ?? item.target_child_asin ?? asin ?? null,
      grade_or_material: form?.grade_or_material ?? item.grade_or_material ?? null,
      leaf_node_path: form?.leaf_node_path ?? item.leaf_node_path ?? null,
    }, preserveExisting: !(form || item.saleable_set_composition || item.buyer_task || item.grade_or_material), leads };
  });
  const registered = store.runInTransaction(() => seeds.map(seed => {
    const { form } = store.upsertCandidateForm(seed.form, { preserveExisting: seed.preserveExisting });
    const leadIds = seed.leads.map(lead => {
      const link = { form_id: form.form_id, link_role: lead.link_role ?? 'primary_discovery', note: lead.link_note ?? null };
      if (lead.social_bridge) return store.ingestSocialBridgeLead(lead.social_bridge, { ...lead, ...link }).lead.lead_id;
      const saved = store.upsertRawLead(lead).lead;
      store.linkLeadToForm({ ...link, lead_id: saved.lead_id });
      return saved.lead_id;
    });
    return { form_id: form.form_id, lifecycle_status: form.lifecycle_status, leads_registered: leadIds };
  }));
  const result = { ok: true, command, mode: 'seed_registered', next_step: '提供当版选品原始回执以核算和评分。',
    ...(command === 'daily-batch' ? { input_item_count: items.length, selected_count: registered.length, limit_applied: explicitLimit ?? null, truncated_by_limit: items.length > registered.length, seeds: registered } : registered[0]) };
  checkOperatorPayload(result);
  const json = stringifyCliJson(result) + '\n';
  if (values.output) await writeSingleFileSafe(resolve(values.output), Buffer.from(json), [...sqlitePaths(dbPath), inputPath, profilePath]);
  streams.stdout.write(json);
  return 0;
}
