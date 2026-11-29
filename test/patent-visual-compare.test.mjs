import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { containsSecretToken } from '../src/contracts.mjs';
import {
  PATENT_VISUAL_VERDICTS,
  PATENT_VISUAL_COMPARE_JSON_SCHEMA,
  normalizeUsDesignPatentId,
  fetchPublicUsDesignPatentDrawings,
  buildPatentVisualCompareRequest,
  parsePatentVisualCompareResult,
} from '../src/openai/patent-visual-compare.mjs';
import { WORKFLOW_RESPONSES_TASKS, buildWorkflowTaskRequest, parseWorkflowTaskResult } from '../src/openai/workflow-tasks.mjs';
import { ingestTrialSpecification, resolveStage1QualitativeJudgments } from '../src/raw-ingest.mjs';
import { scoreBatch } from '../src/scoring.mjs';
import { renderReport } from '../src/report.mjs';
import { runPhase2Cli } from '../src/phase2-cli.mjs';
import { makeActivatedTestBudgetDb } from './helpers/test-fixtures.mjs';

const TINY_PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const r59Profile = JSON.parse(
  readFileSync(new URL('../docs/design/reference-profile.r59.draft.json', import.meta.url), 'utf8'),
);
const synBatch = JSON.parse(
  readFileSync(new URL('../fixtures/synthetic-batch.json', import.meta.url), 'utf8'),
);

function wrapResponsesEnvelope(parsedObj) {
  return {
    id: 'resp_pat_vis_001',
    status: 'completed',
    model: 'gpt-6.1-terra',
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: JSON.stringify(parsedObj) }],
      },
    ],
  };
}

test('drawing download uses full-size page links in figure order and never sends thumbnail URLs', async () => {
  const root = 'https://patentimages.storage.googleapis.com/';
  const cover = root + 'a/SYN-D00000.png';
  const one = root + 'b/SYN-D00001.png';
  const two = root + 'c/SYN-D00002.png';
  const thumbnail = root + 'd/SYN-D00001.png';
  const fallback = root + 'e/SYN-D00003.png';
  const shared = `<meta itemprop="image" content="${fallback}">
    <img src='${thumbnail}' itemprop='thumbnail'>
    <meta itemprop="image" content="${thumbnail}">`;
  const download = async html => {
    const requested = [];
    const fig = Buffer.from(TINY_PNG_DATA_URI.split(',')[1], 'base64');
    const result = await fetchPublicUsDesignPatentDrawings('D123456', {
      maxFigures: 6,
      fetchImpl: async url => {
        if (url.startsWith('https://patents.google.com/')) return { ok: true, text: async () => html };
        requested.push(url);
        return { ok: true, arrayBuffer: async () => fig };
      },
    });
    assert.deepEqual(requested, result.figure_urls);
    return requested;
  };
  assert.deepEqual(await download(shared + `<meta itemprop="full" content="${cover}">
    <a href="${two}" itemprop='full'></a><img itemprop="full" src="${one}">
    <meta content="${one}" itemprop="full">`), [one, two, cover]);
  assert.deepEqual(await download(shared), [fallback]);
  await assert.rejects(download(shared + '<meta itemprop="full" content="">'), /No public patent drawing/);
});

test('an applicable patent collision independently excludes the card while preserving unrelated judgments', () => {
  const candidate = structuredClone(synBatch.candidates[0]);
  const { batch, scored } = ingestTrialSpecification({
    allow_synthetic_without_receipts: true,
    candidates: [{ candidate, patent_visual_comparisons: [{
      patent_id: 'USD123456S1', form_id: candidate.id, verdict: 'high_similarity_eliminate', applies_to_target_spec: true,
    }] }],
  }, r59Profile);
  const judgments = batch.candidates[0].judgments;
  assert.equal(judgments.specific_design_rights.anchor, 0);
  assert.equal(judgments.specific_design_rights.proven_conflict, true);
  assert.equal(scored.candidates[0].screening.status, 'excluded');
  assert.deepEqual(judgments.applicable_public_requirements, candidate.judgments.applicable_public_requirements);
});

test('rights prescreen requires every applicable live US design patent; unreadable drawings cannot be deferred to samples', () => {
  const candidate = structuredClone(synBatch.candidates[0]);
  const evidence = [candidate.evidence[0].id];
  const rights_prescreen = { specific_design_rights: {
    status: 'needs_verification', summary: '公开检索已完成，近似美国外观须结合附图判断。',
    citations: [
      { identifier: 'US D123,456 S', legal_status: 'active' },
      { url: 'https://patents.google.com/patent/USD123457S1/en', legal_status: 'reexamination' },
      { identifier: 'USD123458S1', legal_status: 'expired' },
      { identifier: 'USD123459S1', legal_status: 'abandoned' },
      { identifier: 'USD123460S1', applies_to_target_spec: false, legal_status: 'active' },
      { identifier: 'US123461B2', legal_status: 'active' },
    ],
  } };
  const clear = { patent_id: 'USD123456S1', verdict: 'distinct_appearance_low_risk', applies_to_target_spec: false };
  const second = { ...clear, patent_id: 'USD123457S1' };
  const check = (...patent_visual_comparisons) => resolveStage1QualitativeJudgments({
    rights_prescreen, evidence, patent_visual_comparisons,
  }).judgments.specific_design_rights;
  const missing = check(clear, clear);
  assert.equal(missing.anchor, null);
  assert.equal(missing.prescreen_completed, false);
  assert.match(missing.reason, /123457/);
  assert.equal(check(clear, second).anchor, 3);
  const partial = check(clear, { ...second, verdict: 'partial_similarity_verify_diff' });
  assert.deepEqual([partial.anchor, partial.prescreen_completed, partial.sample_check_required], [null, true, true]);
  const unreadable = check(clear, { ...second, verdict: 'insufficient_figures_needs_check' });
  assert.deepEqual([unreadable.anchor, unreadable.prescreen_completed, unreadable.sample_check_required], [null, false, false]);
  candidate.judgments.specific_design_rights = unreadable;
  const result = scoreBatch({ ...synBatch, candidates: [candidate] }, r59Profile).candidates[0];
  assert.equal(result.qualification.counts_toward_target, false);
  assert.equal(result.effective_disposition, 'pending_evidence');
  assert.equal(check({ ...clear, verdict: 'high_similarity_eliminate', applies_to_target_spec: true }).proven_conflict, true);
});

test('Embedded Point ④ (DesignPatentVisualComparator): patent ID normalization, public figure fetcher, strict Chinese schema, scoring kill-line linkage, HTML rendering, and CLI luna-1688-rank + fetch-patent-drawings', async () => {
  // 1. Patent ID normalization across D1,081,148 / USD1081148S1 / US-D981457-S
  assert.deepEqual(normalizeUsDesignPatentId('D1,081,148'), {
    patent_number_digits: '1081148',
    display_id: 'USD1081148S1',
    google_candidates: ['USD1081148S1', 'USD1081148S'],
  });
  assert.deepEqual(normalizeUsDesignPatentId('US D981,457 S'), {
    patent_number_digits: '981457',
    display_id: 'USD981457S',
    google_candidates: ['USD981457S', 'USD981457S1'],
  });
  assert.throws(() => normalizeUsDesignPatentId('US10993532B1'), /design patent/i);

  // 2. Public figure fetcher extracts PNGs, verifies magic bytes, converts to inline base64 data URI
  const tinyPngUri = TINY_PNG_DATA_URI;
  const tinyPngBuf = Buffer.from(tinyPngUri.split(',')[1], 'base64');
  const tmpDir = mkdtempSync(join(tmpdir(), 'pat-vis-'));
  try {
    const mockFetch = async url => {
      const u = String(url);
      if (u.includes('patents.google.com/patent/USD1081148S1/en')) {
        return {
          ok: true,
          status: 200,
          text: async () => `
            <html><body>
              <dd itemprop="status">Active</dd>
              <meta itemprop="image" content="https://patentimages.storage.googleapis.com/aa/bb/cc/USD1081148-20250101-D00001.png">
              <meta itemprop="image" content="https://patentimages.storage.googleapis.com/aa/bb/cc/USD1081148-20250101-D00002.png">
            </body></html>
          `,
        };
      }
      if (u.startsWith('https://patentimages.storage.googleapis.com/')) {
        return {
          ok: true,
          status: 200,
          headers: { get: k => (String(k).toLowerCase() === 'content-type' ? 'image/png' : null) },
          arrayBuffer: async () => tinyPngBuf.buffer.slice(tinyPngBuf.byteOffset, tinyPngBuf.byteOffset + tinyPngBuf.byteLength),
        };
      }
      return { ok: false, status: 404, text: async () => 'Not found' };
    };

    const fetched = await fetchPublicUsDesignPatentDrawings('D1,081,148', {
      outputDir: join(tmpDir, 'figs'),
      maxFigures: 2,
      fetchImpl: mockFetch,
    });
    assert.equal(fetched.canonical_id, 'USD1081148S1');
    assert.equal(fetched.legal_status_hint, 'active');
    assert.equal(fetched.data_uris.length, 2);
    assert.equal(fetched.saved_paths.length, 2);
    assert.match(fetched.data_uris[0], /^data:image\/png;base64,/);

    // 3. Request builder & schema registration in WORKFLOW_RESPONSES_TASKS
    assert.ok(Object.hasOwn(WORKFLOW_RESPONSES_TASKS, 'patent-visual-compare'));
    assert.equal(Object.isFrozen(PATENT_VISUAL_COMPARE_JSON_SCHEMA), true);
    assert.deepEqual(PATENT_VISUAL_VERDICTS, [
      'high_similarity_eliminate',
      'partial_similarity_verify_diff',
      'distinct_appearance_low_risk',
      'insufficient_figures_needs_check',
    ]);

    const taskInput = {
      form_id: 'form-syn-pottery-tote',
      product_label: '合成帆布陶艺工具手提包',
      target_spec: 'Heavy canvas upright multi-pocket pottery tool tote bag without rigid plastic base',
      patent_id: 'USD1081148S1',
      patent_title: 'Tool Tote Bag',
      patent_url: 'https://patents.google.com/patent/USD1081148S1/en',
      patent_legal_status: 'active',
      patent_drawing_images: fetched.data_uris,
      factory_1688_images: [tinyPngUri],
      factory_offer_id: 'SYN1688_TOTE_01',
    };

    // Expired design patents must be blocked before wasting paid vision tokens
    assert.throws(
      () => buildPatentVisualCompareRequest({ ...taskInput, patent_legal_status: 'expired' }),
      /expired|abandoned/i,
    );

    const req = buildWorkflowTaskRequest('patent-visual-compare', taskInput);
    assert.equal(req.model, 'gpt-6.1-terra');
    assert.match(JSON.stringify(req), /高度撞脸（直接淘汰）/);

    // 4. Parse valid pure-Chinese distinct_appearance_low_risk output & high_similarity_eliminate output
    const distinctRaw = {
      schema_version: 1,
      contract: 'DesignPatentVisualComparator',
      form_id: 'form-syn-pottery-tote',
      patent_id: 'USD1081148S1',
      verdict: 'distinct_appearance_low_risk',
      applies_to_target_spec: false,
      solid_line_claimed_features_zh: '专利实线主张箱式硬壳翻盖包体、顶部一体成型塑胶提手握把与前侧双卡扣对称几何轮廓。',
      visual_similarities_zh: ['均为竖立敞口手提式工具收纳包。'],
      visual_differences_zh: [
        '1688 工厂款为软质帆布敞口托特包配织带双提手，无硬壳翻盖与顶部塑胶提把；',
        '外侧插袋排布为环绕式等宽软布袋，无前侧双卡扣几何块面。',
      ],
      actionable_conclusion_zh: '外观结构明显不同（低风险可跟进）：1688 帆布软包与专利实线主张的硬壳翻盖双卡扣包体在整体轮廓与关键视觉特征上明显不同。',
      disclaimer_zh: '本结论仅为公开专利附图初步视觉比对提示，不构成最终不侵权法律意见；大货下单前须由专业知识产权律师复核。',
    };
    const parsedDistinct = parseWorkflowTaskResult('patent-visual-compare', wrapResponsesEnvelope(distinctRaw), taskInput);
    assert.equal(parsedDistinct.valid, true);
    assert.equal(parsedDistinct.verdict_label_zh, '外观结构明显不同（低风险可跟进）');

    const collisionRaw = {
      ...distinctRaw,
      verdict: 'high_similarity_eliminate',
      applies_to_target_spec: true,
      actionable_conclusion_zh: '高度撞脸（直接淘汰）：1688 样品与在期美国外观专利实线轮廓、开槽比例高度近似，普通买家极易混淆，直接按外观侵权高危淘汰。',
    };
    const parsedCollision = parsePatentVisualCompareResult(wrapResponsesEnvelope(collisionRaw), taskInput);
    assert.equal(parsedCollision.verdict_label_zh, '高度撞脸（直接淘汰）');
    assert.equal(parsedCollision.applies_to_target_spec, true);

    // 5. Linkage into resolveStage1QualitativeJudgments & scoreBatch + Chinese HTML report rendering
    const resolvedKill = resolveStage1QualitativeJudgments({
      evidence: ['synthetic-evidence'],
      rights_prescreen: {
        specific_design_rights: {
          status: 'needs_verification',
          summary: '检索到近似在期美国外观专利 USD1081148S1 待附图核对。',
          citations: [{ title: 'Tool Tote Bag', url: 'https://patents.google.com/patent/USD1081148S1/en', identifier: 'USD1081148S1', applies_to_target_spec: null, legal_status: 'active' }],
        },
        trademark_conflicts: { status: 'no_public_hit_observed', summary: '无商标冲突。', citations: [] },
        applicable_public_requirements: { status: 'no_public_hit_observed', frameworks_checked: ['Other'], summary: '常规纺织品标签。', citations: [{ title: 'FTC', url: 'https://www.ftc.gov/', identifier: 'FTC', applies_to_target_spec: true, legal_status: 'active' }] },
      },
      patent_visual_comparisons: [parsedCollision],
    });
    assert.equal(resolvedKill.judgments.specific_design_rights.proven_conflict, true);
    assert.equal(resolvedKill.judgments.specific_design_rights.anchor, 0);

    const candForHtml = structuredClone(synBatch.candidates[0]);
    candForHtml.id = 'form-syn-pottery-tote';
    candForHtml.patent_visual_comparisons = [parsedDistinct];
    const batchForHtml = { schema_version: 1, profile_revision: 59, candidates: [candForHtml] };
    const scoredHtml = scoreBatch(batchForHtml, r59Profile);
    const html = renderReport(scoredHtml, batchForHtml);
    assert.match(html, /data-section="patent-visual-compare"/);
    assert.match(html, /外观结构明显不同（低风险可跟进）/);
    assert.match(html, /USD1081148S1/);
    assert.equal(html.includes('<script'), false);
    assert.equal(html.includes('—'), false);

    // 6. CLI subcommand luna-1688-rank (PR #29 wired to phase2-cli.mjs)
    const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(tmpDir, 'luna1688.sqlite');
    const manifestPath = join(tmpDir, 'figs', 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify({
      ok: true, command: 'fetch-patent-drawings', canonical_id: fetched.canonical_id,
      legal_status_hint: 'active', figure_urls: fetched.figure_urls, figure_count: fetched.saved_paths.length,
      saved_files: fetched.saved_paths.map(p => '[REDACTED_PATH]/' + p.split(/[\\/]/).at(-1)),
    }));
    const compareInput = join(tmpDir, 'compare.json');
    const compareOutput = join(tmpDir, 'compared.json');
    const runCompare = async (patentId, recoveryId = null) => {
      writeFileSync(compareInput, JSON.stringify({ ...taskInput, patent_id: patentId, patent_drawing_images: [] }));
      let log = '';
      const rc = await runPhase2Cli([
        ...(recoveryId ? ['openai-recover', '--attempt-id', recoveryId] : ['openai-task', '--background']),
        '--task', 'patent-visual-compare', '--db', dbPath, '--budget-db', dbPath,
        '--credential-file', credPath, '--input', compareInput, '--output', compareOutput, '--patent-manifest', manifestPath,
      ], { stdout: { write: s => { log += s; } }, stderr: { write: s => { log += s; } } }, {
        testLedgerOptions: ledgerOpts,
        openAiClientOptions: { testMode: true, fetchImpl: async (_url, options) => {
          assert.ok(!recoveryId, 'A settled background task must rehydrate the local receipt without submitting again');
          const user = JSON.parse(options.body).input.find(msg => msg.role === 'user');
          assert.deepEqual(user.content.filter(b => b.type === 'input_image').map(b => b.image_url),
            [...fetched.data_uris, ...taskInput.factory_1688_images]);
          return Response.json({ ...wrapResponsesEnvelope(distinctRaw), usage: { input_tokens: 10, output_tokens: 5 } });
        } },
      });
      return { rc, log };
    };
    const wrong = await runCompare('D123456');
    assert.notEqual(wrong.rc, 0);
    assert.match(wrong.log, /patent ID|专利号/);
    const compared = await runCompare(fetched.canonical_id);
    assert.equal(compared.rc, 0, compared.log);
    const original = JSON.parse(readFileSync(compareOutput));
    assert.equal(original.result.verdict, 'distinct_appearance_low_risk');
    const recovered = await runCompare(fetched.canonical_id, original.receipt.attempt_id);
    assert.equal(recovered.rc, 0, recovered.log);
    assert.deepEqual(JSON.parse(readFileSync(compareOutput)).result, original.result);
    const unrelated = await runCompare(fetched.canonical_id, 'unrelated-attempt');
    assert.notEqual(unrelated.rc, 0);
    const offersInPath = join(tmpDir, 'offers-1688.json');
    const sheetPath = join(tmpDir, 'sheet-1688.png');
    const rankOutPath = join(tmpDir, 'ranked-1688.json');
    writeFileSync(sheetPath, tinyPngBuf);
    writeFileSync(offersInPath, JSON.stringify({
      target_spec: {
        form_id: 'form-syn-pottery-tote',
        label: 'Heavy canvas pottery tool tote',
        required_components: ['canvas tote', 'inner divider'],
      },
      offers: [
        { offer_id: '900101', tile_index: 1, title: '重磅帆布陶艺工具收纳包源头工厂整套', price_cny: 36, moq: 50, factory_id: 'fac-tote-1', company_name: '东莞某箱包厂' },
        { offer_id: '900102', tile_index: 2, title: '单卖替换肩带配件不含包', price_cny: 4.5, moq: 100, factory_id: 'fac-strap-2', company_name: '义乌配件商行' },
      ],
    }, null, 2));

    let lunaStdout = '';
    let lunaStderr = '';
    const lunaCode = await runPhase2Cli(
      ['luna-1688-rank', '--db', dbPath, '--budget-db', dbPath, '--credential-file', credPath, '--input', offersInPath, '--contact-sheet', sheetPath, '--output', rankOutPath],
      { stdout: { write: s => { lunaStdout += s; } }, stderr: { write: s => { lunaStderr += s; } } },
      {
        testLedgerOptions: ledgerOpts,
        openAiClientOptions: {
          testMode: true,
          fetchImpl: async url => {
            assert.match(String(url), /\/v1\/decisions$/);
            return new Response(JSON.stringify({
              id: 'dec_1688_001',
              model: 'gpt-6-luna',
              status: 'completed',
              usage: { input_tokens: 1200, output_tokens: 80, total_tokens: 1280 },
              answers: [
                { id: 'offer1688_complete_kit_900101', type: 'predicate', value: true, probability: 0.94 },
                { id: 'offer1688_rank_900101', type: 'choice', value: 'priority_complete_kit_factory' },
                { id: 'offer1688_complete_kit_900102', type: 'predicate', value: false, probability: 0.05 },
                { id: 'offer1688_rank_900102', type: 'choice', value: 'demote_bare_part_or_incomplete' },
              ],
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          },
        },
      },
    );
    assert.equal(lunaCode, 0, lunaStderr || lunaStdout);
    const rankedOut = JSON.parse(readFileSync(rankOutPath, 'utf8'));
    assert.equal(rankedOut.ok, true);
    assert.equal(rankedOut.candidate_eliminated, false);
    assert.equal(rankedOut.shortlist_to_open.length, 1);
    assert.equal(rankedOut.shortlist_to_open[0].offer_id, '900101');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('containsSecretToken exempts verified raster data URIs under images and patent visual compare keys', () => {
  const pngChunk = (typeStr, dataBuf) => {
    const typeBuf = Buffer.from(typeStr, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(dataBuf.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, dataBuf])) >>> 0, 0);
    return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
  };
  // 1x8 RGB PNG (24 pixel bytes + 8 filter bytes = 32 scanline bytes) stored uncompressed (level 0)
  // embedding bytes whose base64 contains "1//abcdefghijklm" at a 3-byte aligned offset.
  const triggerBytes = Buffer.from('+1//abcdefghijkl', 'base64'); // 12 bytes with '+' (\W) so \b1// matches
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(8, 0); // width = 8
  ihdr.writeUInt32BE(1, 4); // height = 1
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colorType RGB (24 bytes/row)
  const rawScanline = Buffer.alloc(1 + 24, 0);
  // Find alignment (0, 1, or 2) inside IDAT so triggerBytes lands on a 3-byte boundary of the full PNG buffer
  let craftedUri = null;
  for (let shift = 0; shift < 3; shift += 1) {
    const sl = Buffer.from(rawScanline);
    triggerBytes.copy(sl, 1 + shift);
    const idat = deflateSync(sl, { level: 0 });
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', idat),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    const candidateUri = `data:image/png;base64,${png.toString('base64')}`;
    if (/\+1\/\/[0-9A-Za-z_-]{12,}/.test(candidateUri)) {
      craftedUri = candidateUri;
      break;
    }
  }
  assert.ok(craftedUri, 'Expected store-mode PNG to contain base64 1//... sequence');
  // Arbitrary text fields still flag secret-like tokens:
  assert.equal(containsSecretToken({ arbitrary_note: craftedUri }), true);
  // Canonical raster image array keys must NOT false-positive on verified raster pixels:
  assert.equal(containsSecretToken({
    images: [craftedUri],
    patent_drawing_images: [craftedUri],
    factory_1688_images: [craftedUri],
    patent_drawing_data_uris: [craftedUri],
    product_photo_data_uris: [craftedUri],
  }), false);
});
