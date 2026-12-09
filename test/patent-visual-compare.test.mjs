import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { containsSecretToken } from '../src/contracts.mjs';
import { designPatentScope } from '../src/design-patent-scope.mjs';
import {
  PATENT_VISUAL_VERDICTS,
  PATENT_VISUAL_COMPARE_JSON_SCHEMA,
  normalizeUsDesignPatentId,
  bindPatentDrawingManifest,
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

test('all 16 official drawings reach the saved manifest and the high-detail comparison request', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'patent-all-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const urls = Array.from({ length: 16 }, (_, i) =>
    `https://patentimages.storage.googleapis.com/aa/bb/SYN-D${String(i + 1).padStart(5, '0')}.png`);
  const png = Buffer.from(TINY_PNG_DATA_URI.split(',')[1], 'base64');
  const fetchImpl = async url => url.startsWith('https://patents.google.com/')
    ? new Response(urls.map(view => `<meta itemprop="full" content="${view}">`).join(''))
    : new Response(png);
  const manifestPath = join(dir, 'manifest.json');
  let log = '';
  const sink = { write: text => { log += text; } };
  assert.equal(await runPhase2Cli(['fetch-patent-drawings', '--patent', 'D123456', '--dir', dir,
    '--output', manifestPath], { stdout: sink, stderr: sink }, { fetchImpl }), 0, log);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.ok(Number.isFinite(Date.parse(manifest.observed_at)), 'Public verification needs its own observation date.');
  assert.deepEqual(manifest.figure_urls, urls);
  const { input } = bindPatentDrawingManifest({
    form_id: 'syn-all', product_label: '测试器具', target_spec: '测试手柄', patent_id: 'D123456',
    factory_1688_images: [TINY_PNG_DATA_URI],
  }, manifest, manifestPath);
  const user = buildPatentVisualCompareRequest(input).input.find(message => message.role === 'user');
  const images = user.content.filter(part => part.type === 'input_image');
  assert.equal(images.length, 17);
  assert.ok(images.every(part => part.detail === 'high'));
  writeFileSync(join(dir, 'USD123456S1-fig11.png'), Buffer.concat([png, Buffer.from('changed')]));
  assert.throws(() => bindPatentDrawingManifest(input, manifest, manifestPath), /SHA-256/);
});

// Each drawing has a distinct original width. The text cover contains a raster too.
function fixtureDrawingPdf({ scanOnly = false } = {}) {
  const objects = [];
  const add = data => objects.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add('');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pages = [];
  for (let index = 0; index <= 16; index++) {
    const page = objects.length + 1;
    pages.push(page);
    const header = index ? `Sheet ${index} of 16` : 'Design Patent Claim - 16 Drawing Sheets';
    const width = 10 + index;
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800]
      /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 ${page + 2} 0 R >> >>
      /Contents ${page + 1} 0 R >>`);
    const content = (scanOnly ? '' : `BT /F1 12 Tf 20 790 Td (${header}) Tj ET\n`) + 'q 200 0 0 160 0 0 cm /Im1 Do Q';
    add(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
    const samples = Buffer.alloc(width * 8, index);
    add(Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${width} /Height 8
      /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${samples.length} >>\nstream\n`),
    samples, Buffer.from('\nendstream')]));
  }
  objects[1] = Buffer.from(`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map(page => `${page} 0 R`).join(' ')}] >>`);
  const chunks = [Buffer.from('%PDF-1.5\n')];
  const offsets = [0];
  let offset = chunks[0].length;
  for (const [index, object] of objects.entries()) {
    offsets.push(offset);
    const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), object, Buffer.from('\nendobj\n')]);
    chunks.push(chunk);
    offset += chunk.length;
  }
  chunks.push(Buffer.from(`xref\n0 ${offsets.length}\n0000000000 65535 f \n` +
    offsets.slice(1).map(position => `${String(position).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF`));
  return Buffer.concat(chunks);
}

test('missing PNG falls back to all official PDF drawing sheets at original resolution, excluding the cover', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'patent-pdf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pdfUrl = 'https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/D123456';
  for (const scanOnly of [false, true]) {
    const pdf = fixtureDrawingPdf({ scanOnly });
    const result = await fetchPublicUsDesignPatentDrawings('D123456', {
      outputDir: dir,
      fetchImpl: async url => {
        if (url.startsWith('https://patents.google.com/')) {
          return new Response('<meta itemprop="full" content="https://patentimages.storage.googleapis.com/a/SYN-D00001.png">' +
            (scanOnly ? '<dd>16 Drawing Sheets</dd>' : ''));
        }
        return url === pdfUrl ? new Response(pdf) : new Response('', { status: 404 });
      },
    });
    assert.equal(result.pdf_url, pdfUrl);
    assert.equal(result.saved_paths.length, 16);
    assert.deepEqual(result.saved_paths.map(file => readFileSync(file).readUInt32BE(16)),
      Array.from({ length: 16 }, (_, index) => index + 11));
    assert.ok(result.figure_urls.every((url, index) => url === pdfUrl + '#page=' + (index + 2)));
  }
});

test('PDF fallback selects the requested grant and can run when the Google publication page is unavailable', async () => {
  const references = 'https://patentimages.storage.googleapis.com/aa/USD999999S1.pdf';
  const publication = 'https://patentimages.storage.googleapis.com/bb/USD123456S1.pdf';
  const uspto = 'https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/D123456';
  const pdf = fixtureDrawingPdf();
  const requested = [];
  const fromGoogle = await fetchPublicUsDesignPatentDrawings('D123456', { fetchImpl: async url => {
    requested.push(url);
    if (url.startsWith('https://patents.google.com/')) {
      return new Response(`<a href="${references}">Cited grant</a><meta name="citation_pdf_url" content="${publication}">`);
    }
    return url === uspto ? new Response('', { status: 404 }) : new Response(pdf);
  } });
  assert.equal(fromGoogle.pdf_url, publication);
  assert.ok(!requested.includes(references));
  const fromUspto = await fetchPublicUsDesignPatentDrawings('D123456', { fetchImpl: async url => {
    if (url.startsWith('https://patents.google.com/')) throw new Error('synthetic outage');
    assert.equal(url, uspto);
    return new Response(pdf);
  } });
  assert.equal(fromUspto.figure_urls.length, 16);
});

test('a gap in numbered PNGs requires the official PDF even when every listed image loads', async () => {
  const root = 'https://patentimages.storage.googleapis.com/aa/D';
  const html = [1, 3, 4].map(n => '<meta itemprop="full" content="' + root + String(n).padStart(5, '0') + '.png">').join('');
  const source = { fetchImpl: async url => {
    if (url.startsWith('https://patents.google.com/')) return new Response(html);
    if (url.startsWith(root)) return new Response(Buffer.from(TINY_PNG_DATA_URI.split(',')[1], 'base64'));
    return new Response('', { status: 404 });
  } };
  await assert.rejects(fetchPublicUsDesignPatentDrawings('D123456', source), error =>
    error.drawing_set_complete === false && error.view_gaps?.includes('official_patent_views'));
  const pdf = fixtureDrawingPdf();
  const recovered = await fetchPublicUsDesignPatentDrawings('D123456', {
    fetchImpl: url => url.startsWith('https://image-ppubs.uspto.gov/') ? new Response(pdf) : source.fetchImpl(url),
  });
  assert.equal(recovered.figure_urls.length, 16);
  assert.ok(recovered.figure_urls.every(url => url.startsWith(recovered.pdf_url + '#page=')));
});

test('a scan-only grant uses the publication’s complete numbered drawing index and PDF page count to separate the cover', async () => {
  const base = 'https://patentimages.storage.googleapis.com/aa/bb/USD123456S1-D';
  const full = number => `<meta itemprop="full" content="${base}${String(number).padStart(5, '0')}.png">`;
  const pdf = fixtureDrawingPdf({ scanOnly: true });
  const extract = html => fetchPublicUsDesignPatentDrawings('D123456', { fetchImpl: async url => {
    if (url.startsWith('https://patents.google.com/')) return new Response(html);
    if (url.startsWith('https://image-ppubs.uspto.gov/')) return new Response(pdf);
    return new Response('', { status: 404 });
  } });
  const drawings = await extract(Array.from({ length: 16 }, (_, index) => full(index + 1)).join(''));
  assert.equal(drawings.figure_urls.length, 16);
  assert.ok(drawings.figure_urls.every((url, index) => url.endsWith('#page=' + (index + 2))));
  await assert.rejects(extract(full(1)), error => error.view_gaps?.includes('official_patent_views'));
});

test('an exhausted official drawing fetch records the official source gap in its CLI manifest', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'patent-gap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifestPath = join(dir, 'result.json');
  let stdout = '', stderr = '';
  const exitCode = await runPhase2Cli(['fetch-patent-drawings', '--patent', 'D123456', '--dir', dir,
    '--output', manifestPath], { stdout: { write(value) { stdout += value; } }, stderr: { write(value) { stderr += value; } } },
  { fetchImpl: async () => new Response('', { status: 404 }) });
  assert.equal(exitCode, 2);
  assert.match(stderr, /缺官方专利视图/);
  const manifest = JSON.parse(readFileSync(manifestPath));
  assert.deepEqual(JSON.parse(stdout), manifest);
  assert.ok(Number.isFinite(Date.parse(manifest.observed_at)), 'Retain the public lookup date even when drawings are missing.');
  assert.equal(manifest.ok, false);
  assert.equal(manifest.canonical_id, 'USD123456S1');
  assert.equal(manifest.drawing_set_complete, false);
  assert.deepEqual(manifest.view_gaps, ['official_patent_views']);
});

test('drawing download uses full-size page links in figure order and never sends thumbnail URLs', async () => {
  const root = 'https://patentimages.storage.googleapis.com/';
  const cover = root + 'a/SYN-D00000.png';
  const one = root + 'b/SYN-D00001.png';
  const two = root + 'c/SYN-D00002.png';
  const thumbnail = root + 'd/SYN-D00001.png';
  const fallback = root + 'e/SYN-D00001.png';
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
      patent_id: 'USD123456S1', patent_legal_status: 'active', form_id: candidate.id, verdict: 'high_similarity_eliminate', applies_to_target_spec: true,
    }] }],
  }, r59Profile);
  const judgments = batch.candidates[0].judgments;
  assert.equal(judgments.specific_design_rights.anchor, 0);
  assert.equal(judgments.specific_design_rights.proven_conflict, true);
  assert.equal(scored.candidates[0].screening.status, 'excluded');
  assert.deepEqual(judgments.applicable_public_requirements, candidate.judgments.applicable_public_requirements);
});

test('a US design grant requires active status, target scope and a completed visual comparison to eliminate', () => {
  const collision = { patent_id: 'USD123456S1', verdict: 'high_similarity_eliminate', applies_to_target_spec: true, view_gaps: [] };
  const evaluate = (status, comparisons) => resolveStage1QualitativeJudgments({
    evidence: ['public-grant'], patent_visual_comparisons: comparisons,
    rights_prescreen: { specific_design_rights: { status: 'proven_conflict', summary: 'Target design cited.',
      citations: [{ identifier: collision.patent_id, legal_status: status, applies_to_target_spec: true }] },
      applicable_public_requirements: { status: 'no_public_hit_observed', frameworks_checked: ['CPSC'], summary: 'No applicable filing.' } },
  }).judgments;
  for (const [status, comparisons] of [['active', []], ['unknown', [collision]], ['active', [{ ...collision, view_gaps: ['factory_1688_views'] }]]]) {
    const rights = evaluate(status, comparisons).specific_design_rights;
    assert.equal(rights.anchor, null);
    assert.equal(rights.prescreen_completed, false);
  }
  const confirmed = evaluate('active', [collision]);
  assert.equal(confirmed.specific_design_rights.proven_conflict, true);
  assert.equal(confirmed.applicable_public_requirements.anchor, 2);
  const cleared = evaluate('active', [{ ...collision, verdict: 'distinct_appearance_low_risk', applies_to_target_spec: false }]);
  assert.equal(cleared.specific_design_rights.anchor, 3);
});

test('a publicly verified inactive US design grant supersedes its earlier active prescreen and visual collision', () => {
  const id = 'USD123456S1';
  const other = 'USD123457S1';
  const section = { status: 'needs_verification', citations: [id, other].map(identifier => ({
    identifier, legal_status: 'active', applies_to_target_spec: true,
  })) };
  const collision = { patent_id: id, patent_legal_status: 'active', verdict: 'high_similarity_eliminate',
    applies_to_target_spec: true, view_gaps: [] };
  const decide = (grants, comparison = collision) => resolveStage1QualitativeJudgments({
    rights_prescreen: { specific_design_rights: section }, public_design_patents: grants,
    patent_visual_comparisons: [comparison], evidence: ['signed-prescreen', 'public-grant'],
  }).judgments.specific_design_rights;
  for (const grant of [{ legal_status_hint: 'expired' }, { legal_status_hint: 'abandoned' }, { next_action: 'record_inactive_grant' }]) {
    const grants = [{ patent_id: 'US D123,456 S1', ...grant }];
    const scope = designPatentScope(section, grants);
    assert.deepEqual([...scope.applicable.keys()], [other]);
    assert.deepEqual([...scope.outOfScopeIds], [id]);
    assert.notEqual(decide(grants).proven_conflict, true);
  }
  assert.notEqual(decide([], { ...collision, patent_legal_status: 'expired' }).proven_conflict, true);
  assert.equal(decide([]).proven_conflict, true);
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
      { identifier: 'US123461B2', applies_to_target_spec: false, legal_status: 'active' },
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
  // Active applicable utility patent (US123461B2) must NEVER be wiped out to 3/3 by low-risk USD visual comparisons.
  const withActiveUtility = resolveStage1QualitativeJudgments({
    rights_prescreen: {
      specific_design_rights: {
        ...rights_prescreen.specific_design_rights,
        citations: [
          ...rights_prescreen.specific_design_rights.citations.slice(0, 5),
          { identifier: 'US123461B2', legal_status: 'active' },
        ],
      },
    },
    evidence,
    patent_visual_comparisons: [clear, second],
  }).judgments.specific_design_rights;
  assert.equal(withActiveUtility.anchor, null);
  assert.equal(withActiveUtility.sample_check_required, true);
  for (const gap of ['official_patent_views', 'factory_1688_views']) {
    const result = resolveStage1QualitativeJudgments({ rights_prescreen, evidence,
      patent_visual_comparisons: [clear, { ...second, view_gaps: [gap] }] });
    const rights = result.judgments.specific_design_rights;
    assert.deepEqual([rights.anchor, rights.prescreen_completed, result.patent_view_gaps], [null, false, [gap]]);
  }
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
      view_gaps: [],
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
    for (const viewGaps of [['official_patent_views'], ['factory_1688_views'], ['official_patent_views', 'factory_1688_views']]) {
      const incomplete = { ...distinctRaw, verdict: 'insufficient_figures_needs_check', view_gaps: viewGaps,
        disclaimer_zh: '这里只做公开图样的初筛，最终权利判断请另行确认。' };
      assert.deepEqual(parsePatentVisualCompareResult(wrapResponsesEnvelope(incomplete), taskInput).view_gaps, viewGaps);
    }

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
      drawing_set_complete: true, figure_sha256s: fetched.figure_sha256s,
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
                { id: 'offer1688_supplier_role_900101', type: 'choice', value: 'source_factory' },
                { id: 'offer1688_mold_cluster_900101', type: 'choice', value: 'unique_mold' },
                { id: 'offer1688_complete_kit_900102', type: 'predicate', value: false, probability: 0.05 },
                { id: 'offer1688_rank_900102', type: 'choice', value: 'demote_bare_part_or_incomplete' },
                { id: 'offer1688_supplier_role_900102', type: 'choice', value: 'uncertain' },
                { id: 'offer1688_mold_cluster_900102', type: 'choice', value: 'unique_mold' },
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

test('undated inactive grant hint never overrides a dated active design patent verification', () => {
  const scope = designPatentScope(
    { citations: [{ identifier: 'USD879584S1', legal_status: 'active', verified_at: '2026-12-04' }] },
    [{ patent_id: 'USD879584S1', legal_status_hint: 'abandoned', next_action: 'record_inactive_grant' }],
  );
  assert.equal(scope.applicable.has('USD879584S1'), true);
  assert.equal(scope.outOfScopeIds.has('USD879584S1'), false);
});

test('Google Patents "Inactive" status maps to abandoned (never substring "active") and designPatentScope ignores model numbers like "Model D-10500"', async () => {
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const res = await fetchPublicUsDesignPatentDrawings('USD879584S1', {
    fetchImpl: async url => {
      if (String(url).includes('patents.google.com')) {
        return {
          ok: true,
          text: async () =>
            '<span itemprop="status">Inactive</span>' +
            '<meta itemprop="full" content="https://patentimages.storage.googleapis.com/aa/USD879584-D00001.png">',
        };
      }
      return { ok: true, arrayBuffer: async () => png1x1 };
    },
  });
  assert.notEqual(res.legal_status_hint, 'active');
  assert.equal(res.legal_status_hint, 'abandoned');

  const scope = designPatentScope({
    citations: [
      {
        identifier: 'USD987654S1',
        title: 'Desktop Organizer Rack Model D-10500',
        url: 'https://patents.google.com/patent/USD987654S1/en',
        applies_to_target_spec: true,
        legal_status: 'active',
      },
    ],
  });
  assert.deepEqual([...scope.applicable.keys()], ['USD987654S1']);
});

test('2026 USPTO design patent with 403 GCS PNGs and 403 legacy image-ppubs recovers via public ppubs session PDF without leaking requestToken', async () => {
  const pdf = fixtureDrawingPdf();
  const requested = [];
  const res = await fetchPublicUsDesignPatentDrawings('USD1110770S1', {
    fetchImpl: async (url, options) => {
      const u = String(url);
      requested.push({ url: u, method: options?.method ?? 'GET' });
      if (u.startsWith('https://patents.google.com/')) {
        return new Response(
          '<span itemprop="status">Active</span>' +
          Array.from({ length: 16 }, (_, idx) =>
            `<meta itemprop="full" content="https://patentimages.storage.googleapis.com/USD1110770S1/USD1110770-20260203-D${String(idx + 1).padStart(5, '0')}.png">`,
          ).join(''),
        );
      }
      if (u.startsWith('https://patentimages.storage.googleapis.com/')) {
        return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
      }
      if (u.startsWith('https://image-ppubs.uspto.gov/')) {
        return new Response('<html>Forbidden</html>', { status: 403 });
      }
      if (u === 'https://ppubs.uspto.gov/api/users/me/session') {
        assert.equal(options?.method, 'POST');
        return new Response('{}', {
          status: 200,
          headers: { 'x-access-token': 'synthetic_guest_session_tok_123' },
        });
      }
      if (u === 'https://ppubs.uspto.gov/api/pdf/downloadPdf/US-D1110770-S?source=USPAT&requestToken=synthetic_guest_session_tok_123') {
        return new Response(pdf, { status: 200 });
      }
      return new Response('', { status: 404 });
    },
  });
  assert.equal(res.drawing_set_complete, true);
  assert.equal(res.figure_urls.length, 16);
  assert.equal(res.pdf_url, 'https://ppubs.uspto.gov/api/pdf/downloadPdf/US-D1110770-S');
  assert.ok(res.figure_urls.every(u => u.startsWith('https://ppubs.uspto.gov/api/pdf/downloadPdf/US-D1110770-S#page=') && !u.includes('requestToken')));
});
