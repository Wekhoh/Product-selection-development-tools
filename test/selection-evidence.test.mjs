import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindQuoteEvidence, packedSpecReply, selectionEvidenceFixture, selectionTaskReceipt } from './helpers/selection-evidence.mjs';
import { deepReceipts, reviewed, taskLine } from './helpers/card-receipts.mjs';
import { assembleAndCommitLiveBatch, preflightCandidateForPaidOpenAi, prepareLiveBatch } from '../src/live-assembly.mjs';
import { createForegroundProviders } from '../src/selection-foreground.mjs';
import { runOptionalTerraWorkflowTask } from '../src/pipeline.mjs';
import { packSpecMatcherInputs, runPackedSpecMatches } from '../src/openai/peer-spec-matches.mjs';
import { openSelectionStore } from '../src/store.mjs';
import { BUSINESS_THRESHOLDS } from '../src/business-thresholds.mjs';
import {
  DEFAULT_R59_UI_READBACK, loadR59Profile, loadSyntheticBatch, makeActivatedTestBudgetDb, makeDatedKeepaReceipt,
  makePeerPngDataUri, makeSpApiCatalogItem, makeSpApiFeesEstimate, runCliMem, TINY_PNG_DATA_URI,
} from './helpers/test-fixtures.mjs';
import { buildVerifiedComparableDemandMetric } from '../src/comparable-demand.mjs';
import { buildStage1DecisionsRequests, parseWorkflowTaskResult, prepareWorkflowTaskRequest } from '../src/openai/workflow-tasks.mjs';
import { workflowLogicalRequestId } from '../src/openai/idempotent-executor.mjs';
import { buildBatchJsonl, OpenAiClient, parseBatchOutputJsonl } from '../src/openai/client.mjs';
import { openOpenAiBudgetLedger } from '../src/openai/budget-ledger.mjs';
import { canonicalJson, sha256Hex } from '../src/utils/objects.mjs';
import { extractKeepaFactsByAsinFromPayloads, readSelectionWorkflowLine, readSelectionEvidence,
  deriveSelectionReference, selectionUnitInputs } from '../src/selection-evidence.mjs';
import { deriveSelectionPricing } from '../src/raw-ingest.mjs';
import { CanonicalEvidenceReader } from '../src/canonical-evidence-reader.mjs';
import { rebaseCardEvidence, renderListingSheets, resolveWorkflowImages, serializeCardArtifact } from '../src/selection-artifacts.mjs';
import { designPatentScope } from '../src/design-patent-scope.mjs';
import { mergeCardObservation } from '../src/selection-loop-investigation.mjs';
import { validateSifCall } from '../src/provider-guards.mjs';
import { renderCardChecks } from '../src/report-selection.mjs';
import { extractSifThreeTierBidPlan } from '../src/adapters/sif.mjs';
import { ingestSellerSpriteMonthlyArchiveMarket } from '../src/adapters/sellersprite.mjs';

const profile = loadR59Profile();
const template = loadSyntheticBatch().candidates[0];

test('a free public design grant attaches before the first factory and requests comparison against this specification', async t => {
  const { entry, savedForm, run, readProof } = trial(t);
  const receipt = {
    command: 'fetch-patent-drawings', canonical_id: 'USD1234567S1',
    patent_url: 'https://patents.google.com/patent/USD1234567S1/en', legal_status_hint: 'active',
  };
  const input = { form_id: savedForm.form_id, spec_version: savedForm.spec_version, spec_sha256: savedForm.spec_sha256 };
  const packet = { input, receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
  entry.selection_evidence.public_design_patents = [packet];
  const read = () => readProof().public_design_patents;
  assert.deepEqual(read(), [{ patent_id: 'USD1234567S1', patent_url: receipt.patent_url,
    legal_status_hint: 'active', receipt_sha256: packet.receipt_sha256, next_action: 'compare_official_views' }]);
  entry.candidate.public_design_patents = [{ patent_id: 'unverified manual input' }];
  assert.deepEqual((await run()).batch.candidates[0].public_design_patents, read());
  receipt.canonical_id = 'USD7654321S1';
  assert.deepEqual(read(), []);
  receipt.canonical_id = 'USD1234567S1';
  input.spec_version += 1;
  assert.deepEqual(read(), []);
  assert.equal((await run()).batch.candidates[0].public_design_patents, undefined);
});

test('nine visual peers use bounded packs while the price band and Q31 retain each individual verdict', async t => {
  const rows = Array.from({ length: 10 }, (_, index) => ({
    asin: index === 0 ? 'B0SYNPEER1' : 'B0SYNX' + String(index).padStart(4, '0'),
    availableDate: '2026-11-11', price: 40 + index, monthlySales: 150 - index,
  }));
  const { entry, run } = trial(t, rows, [], 40);
  const singles = entry.selection_evidence.spec_matches;
  for (const packet of singles.slice(0, 9)) {
    packet.input.evidence_refs = ['shared-page', 'photo-' + packet.input.peer_listing.asin];
    packet.input.images = [singles[0].input.images[0], singles[0].input.images[1]];
  }
  let requests = 0;
  const reply = content => {
    const result = packedSpecReply(content);
    for (const row of result.matches.reverse()) {
      row.evidence_refs = row.evidence_refs.slice(1);
      if (row.asin === rows[8].asin) Object.assign(row, { verdict: 'mismatch', variant_role: 'size_or_bundle_variant',
        comparable_for_q31: false, comparable_for_price: false, comparable_for_demand: false, comparable_for_package: false });
    }
    return result;
  };
  const matched = await runPackedSpecMatches(singles.slice(0, 9).map(row => row.input), runOptionalTerraWorkflowTask, {
    enabled: true, packSize: 10, concurrency: 4,
    responseExecutor: async request => {
      requests++;
      const content = request.input.find(message => message.role === 'user').content;
      assert.equal(
        content.filter(part => part.type === 'input_text' && part.text.startsWith('[Target Candidate Reference Photo')).length,
        1,
        'shared target photo supplied once',
      );
      return reply(content);
    },
  });
  assert.equal(requests, 2);
  assert.equal(matched.status, 'ready');
  for (const packet of matched.packets) for (const row of packet.receipt.result.matches) {
    assert.deepEqual(row.evidence_refs, ['photo-' + row.asin]);
    assert.equal(row.buyer_task, entry.form.buyer_task);
  }
  entry.selection_evidence.spec_matches = [...matched.packets, singles[9]];
  const card = (await run()).batch.candidates[0];
  assert.equal(card.selection_checks.visual_peers, true);
  assert.equal(card.price_band_analysis.input_count, 9);
  assert.ok(!card.newcomer_cohort.members.some(peer => peer.asin === rows[8].asin));
  assert.equal(card.newcomer_cohort.members.find(peer => peer.asin === rows[9].asin).status, 'qualified');
  const corrupt = await runPackedSpecMatches(singles.slice(0, 9).map(row => row.input), runOptionalTerraWorkflowTask, {
    enabled: true, packSize: 10,
    responseExecutor: async request => {
      const result = reply(request.input[1].content);
      result.matches[0].evidence_refs = result.matches[1].evidence_refs;
      return result;
    },
  });
  assert.equal(corrupt.packets[0].receipt.content_status, 'invalid');
});

test('adaptive packs retain every peer main image, preserve one-photo peers and bound real wire image parts', async () => {
  const make = (count, views, complex) => Array.from({ length: count }, (_, i) => ({
    peer_listing: { asin: 'B0PACK' + String(i).padStart(4, '0') }, buyer_task: 'organize',
    target_spec: { components: complex ? ['tray','divider'] : ['tray'] },
    peer_images: Array.from({ length: views }, (_, view) => makePeerPngDataUri(i * views + view)),
    target_images: complex ? [TINY_PNG_DATA_URI] : [],
  }));
  for (const [peers, sizes] of [[make(11, 7, true), [4, 4, 3]], [make(8, 2, false), [4, 4]], [make(7, 1, false), [7]]]) {
    const run = await runPackedSpecMatches(peers, async (task, input) => {
      const { request } = prepareWorkflowTaskRequest(task, input);
      const photos = request.input.flatMap(row => row.content).filter(c => c.type === 'input_image');
      assert.ok(photos.length <= 16 && photos.length > 0);
      for (const row of input.peers) {
        const source = peers.find(p => p.peer_listing.asin === row.asin);
        assert.equal(input.images[row.peer_image_indices[0]], source.peer_images[0]);
      }
      return { status: 'ready' };
    });
    assert.deepEqual(run.packets.map(p => p.input.peers.length), sizes);
  }
  let submitted = 0;
  const stopped = await runPackedSpecMatches(make(11, 7, true), async () =>
    ({ status: ++submitted === 1 ? 'pending_recovery' : 'ready' }), { concurrency: 2 });
  assert.equal(submitted, 2);
  assert.deepEqual(stopped.packets.map(p => p.receipt.status), ['pending_recovery', 'ready']);
  assert.equal(stopped.peer_count, 11);
});

test('an archived eight-peer receipt is reused before adaptive multi-component splitting', async t => {
  const { dir } = trial(t);
  const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
  const ledger = openOpenAiBudgetLedger(dbPath, ledgerOpts);
  const inputs = Array.from({ length: 8 }, (_, index) => ({
    buyer_task: 'organize tiles', target_spec: { components: ['tray', 'divider'] },
    peer_listing: { asin: 'B0KITX' + String(index).padStart(4, '0') },
    peer_images: [TINY_PNG_DATA_URI, makePeerPngDataUri(index)], evidence_refs: ['photo-' + index],
  }));
  const task = 'spec-matcher-pack';
  const legacyPageRefs = inputs.flatMap(input => input.evidence_refs);
  const prepared = prepareWorkflowTaskRequest(task, packSpecMatcherInputs(inputs.map(input => ({ ...input, evidence_refs: legacyPageRefs }))));
  const request = prepared.archivedRequests.map(build => build(prepared.input))
    .find(wire => wire.text.format.name === 'spec_matcher_pack_v1');
  const logicalRequestId = workflowLogicalRequestId(task, prepared.input, request);
  const matches = prepared.input.peers.map(({ asin, scope, evidence_refs }) => ({ asin, scope, evidence_refs,
    buyer_task: inputs[0].buyer_task, verdict: 'exact_match', comparable_for_q31: true, reason: 'Matching kit photos.' }));
  let calls = 0;
  try {
    const client = new OpenAiClient({ ledger, credentialFile: credPath, testMode: true, fetchImpl: () => {
      calls++;
      return Response.json({ id: 'resp_syn_archived_pack', status: 'completed', model: request.model,
        usage: { input_tokens: 15, output_tokens: 10 }, output: [{ type: 'message', content: [{
          type: 'output_text', text: JSON.stringify({ contract: 'SpecMatcherPack', schema_version: 1, matches }),
        }] }] });
    } });
    const old = await client.createResponse(request, { logicalRequestId });
    const replay = await runPackedSpecMatches(inputs, runOptionalTerraWorkflowTask, { enabled: true, client, legacyPageRefs, policy: { cacheOnly: true } });
    assert.equal(replay.status, 'ready');
    assert.deepEqual(replay.packets.map(packet => packet.input.peers.length), [8]);
    assert.equal(replay.packets[0].receipt.attempt_id, old.attempt_id);
    assert.equal(replay.packets[0].receipt.reused_from_ledger, true);
    assert.equal(calls, 1);
  } finally { ledger.close(); }
});

test('narrowing page references preserves paid and unresolved adaptive packs, leaving new peers scoped', async t => {
  const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(workspace(t).dir);
  const ledger = openOpenAiBudgetLedger(dbPath, ledgerOpts);
  const legacyPageRefs = ['page-1', 'page-2'];
  const inputs = Array.from({ length: 10 }, (_, i) => ({
    buyer_task: 'organize tiles', target_spec: { components: ['tray', 'divider'] },
    peer_listing: { asin: 'B0KITX' + String(i).padStart(4, '0') },
    peer_images: [makePeerPngDataUri(i)], evidence_refs: ['page-1'],
  }));
  let calls = 0;
  const client = new OpenAiClient({ ledger, credentialFile: credPath, testMode: true, fetchImpl: (_, init) => {
    if (++calls > 1) throw new Error('offline disconnect after dispatch');
    const reply = packedSpecReply(JSON.parse(init.body).input[1].content);
    for (const match of reply.matches) match.evidence_refs = [2];
    return Response.json({ id: 'resp_syn_adaptive', status: 'completed', model: 'gpt-6.1-terra',
      usage: { input_tokens: 10, output_tokens: 10 }, output: [{ type: 'message', content: [{ type: 'output_text',
        text: JSON.stringify(reply) }] }] });
  } });
  const run = (peers, options) => runPackedSpecMatches(peers, runOptionalTerraWorkflowTask,
    { enabled: true, client, concurrency: 1, ...options });
  try {
    const original = await run(inputs.slice(0, 7).map(row => ({ ...row, evidence_refs: legacyPageRefs })));
    const replay = await run(inputs, { legacyPageRefs, policy: { cacheOnly: true } });
    assert.deepEqual(replay.packets.map(p => p.input.peers.length), [4, 3, 3]);
    const [paid, unknown, fresh] = replay.packets;
    assert.equal(paid.receipt.attempt_id, original.packets[0].receipt.attempt_id);
    assert.deepEqual(paid.receipt.result.matches[0].evidence_refs, ['page-2']);
    assert.equal(unknown.receipt.attempt_id, original.packets[1].receipt.attempt_id);
    assert.equal(unknown.receipt.status, 'pending_recovery');
    assert.deepEqual(fresh.input.peers[0].evidence_refs, ['page-1']);
    assert.equal(calls, 2);
  } finally { ledger.close(); }
});

test('packed SpecMatcher limits active calls to four and isolates a failed group until recovery', async t => {
  const { entry } = trial(t);
  const target = entry.selection_evidence.spec_matches[0].input;
  const peers = Array.from({ length: 41 }, (_, index) => ({
    ...target, peer_listing: { asin: 'B0SYNX' + String(index).padStart(4, '0') },
  }));
  let finishFirstWave;
  const gate = new Promise(resolve => { finishFirstWave = resolve; });
  const sizes = [];
  let active = 0;
  let maximum = 0;
  const running = runPackedSpecMatches(peers, runOptionalTerraWorkflowTask, { enabled: true, responseExecutor: async request => {
    const reply = packedSpecReply(request.input[1].content);
    const callIndex = sizes.length;
    sizes.push(reply.matches.length);
    maximum = Math.max(maximum, ++active);
    await gate;
    --active;
    if (callIndex === 2) throw new Error('offline dropped receipt');
    return reply;
  } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(active, 4);
  finishFirstWave();
  const result = await running;
  assert.deepEqual(sizes, [7, 7, 7, 7, 7, 6]);
  assert.equal(maximum, 4);
  assert.equal(result.status, 'pending_evidence');
  assert.equal(result.packets.filter(packet => packet.receipt.status === 'ready').length, 5);
  assert.equal(result.packets[2].receipt.status, 'unavailable');
});

test('openai-task groups peer inputs on the CLI and replays the signed groups without copying their HD images', async t => {
  const rows = Array.from({ length: 9 }, (_, index) => ({
    asin: index ? 'B0SYNE' + String(index).padStart(4, '0') : 'B0SYNPEER1', price: 40, monthlySales: 100 - index,
  }));
  const { dir, entry, run } = trial(t, rows);
  const inputDir = join(dir, 'inputs');
  mkdirSync(inputDir);
  const input = join(inputDir, 'ordered-inputs.json');
  const output = join(dir, 'pack-results.json');
  writeFileSync(input, JSON.stringify(entry.selection_evidence.spec_matches.map(packet => packet.input)));
  const { dbPath, credPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
  const sizes = [];
  const hooks = { testLedgerOptions: ledgerOpts, openAiClientOptions: { testMode: true, fetchImpl: async (_, init) => {
    assert.equal(init.method, 'POST');
    const reply = packedSpecReply(JSON.parse(init.body).input[1].content);
    sizes.push(reply.matches.length);
    return Response.json({ id: 'resp_syn_pack_' + sizes.length, status: 'completed', model: 'gpt-6.1-terra',
      usage: { input_tokens: 10, output_tokens: 10 }, output: [{ type: 'message', content: [{ type: 'output_text',
        text: JSON.stringify(reply) }] }] });
  } } };
  const args = ['openai-task', '--task', 'spec-matcher', '--db', dbPath, '--credential-file', credPath,
    '--input', input, '--output', output, '--pack-size', '8', '--peer-concurrency', '2'];
  for (const expectedReuse of [false, true]) {
    if (expectedReuse) {
      const compact = entry.selection_evidence.spec_matches.map(({ input }) => ({ ...input,
        images: input.images.map(uri => {
          const bytes = Buffer.from(uri.split(',')[1], 'base64');
          const sha256 = sha256Hex(bytes), file = sha256 + '.png';
          writeFileSync(join(inputDir, file), bytes);
          return { file, sha256 };
        }) }));
      writeFileSync(input, JSON.stringify(compact));
      assert.equal(readFileSync(input, 'utf8').includes('data:image/'), false);
    }
    const cli = await runCliMem(args, hooks);
    assert.equal(cli.code, 0, cli.stderr);
    const bytes = readFileSync(output, 'utf8');
    assert.equal(bytes.includes('data:image/'), false);
    assert.equal(JSON.parse(bytes).reused_from_ledger, expectedReuse);
  }
  assert.deepEqual(sizes, [6, 3]);
  entry.selection_evidence.spec_matches = [{ pack_file: 'pack-results.json' }];
  assert.equal((await run()).batch.candidates[0].price_band_analysis.input_count, 9);
  const ref = JSON.parse(readFileSync(input))[0].images[0];
  writeFileSync(join(inputDir, ref.file), Buffer.from(makePeerPngDataUri(56).split(',')[1], 'base64'));
  await assert.rejects(run(), /image SHA-256/i);
});

test('card-scoped original and image handles retain their byte identity across aliases', t => {
  const { dir, store } = workspace(t);
  const path = join(dir, 'receipt.json');
  const data = { asin: 'B0SYNPEER1', items: [{ value: 0 }] };
  const payload = { content: [{ type: 'text', text: JSON.stringify({ data }) }] };
  const bytes = Buffer.from(JSON.stringify(payload, null, 2));
  writeFileSync(path, bytes);
  const reader = new CanonicalEvidenceReader(dir);
  const original = reader.read('receipt.json');
  writeFileSync(path, JSON.stringify({ items: [] }));
  assert.equal(reader.readJson(path), original.payload);
  assert.equal(reader.read(path).bytes, original.bytes);
  assert.equal(reader.read(path).body, original.body);
  assert.deepEqual(original.body, data);
  assert.equal(original.rawFileSha, sha256Hex(bytes));
  assert.equal(original.canonicalSha, sha256Hex(canonicalJson(payload)));
  assert.notEqual(new CanonicalEvidenceReader(dir).read(path).canonicalSha, original.canonicalSha);
  const packed = JSON.parse(serializeCardArtifact(store.db, { images: [TINY_PNG_DATA_URI, TINY_PNG_DATA_URI] }));
  const sha = packed.images[0].sqlite_image_sha256;
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM selection_evidence_images').get().n, 1);
  assert.deepEqual(resolveWorkflowImages({ images: [packed.images[1], 'sha256:' + sha] }, dir, { db: store.db }).images,
    [TINY_PNG_DATA_URI, TINY_PNG_DATA_URI]);
});

test('ASIN-keyed photo and Keepa dictionaries resolve files and SQLite references with their original MIME and hash', t => {
  const { dir, store } = workspace(t);
  const bytes = Buffer.from(TINY_PNG_DATA_URI.split(',')[1], 'base64');
  writeFileSync(join(dir, 'peer.png'), bytes);
  const stored = JSON.parse(serializeCardArtifact(store.db, TINY_PNG_DATA_URI));
  const file = { file: 'peer.png', sha256: sha256Hex(bytes) };
  const resolve = input => resolveWorkflowImages(input, dir, { db: store.db });
  assert.deepEqual(resolve({ peer_images: { B0SYNPEER1: file }, keepa_images: { B0SYNPEER1: stored } }),
    { peer_images: { B0SYNPEER1: TINY_PNG_DATA_URI }, keepa_images: { B0SYNPEER1: TINY_PNG_DATA_URI } });
  assert.throws(() => resolve({ peer_images: { B0SYNPEER1: { ...file, sha256: '0'.repeat(64) } } }), /SHA-256 mismatch/);
  assert.throws(() => resolve({ keepa_images: { B0SYNPEER1: { ...stored, data_uri_prefix: 'data:image/jpeg;base64,' } } }), /MIME mismatch/);
});

test('a free image slot continues to page three while page one waits, preserving listing order', async t => {
  const { dir } = workspace(t);
  const rows = Array.from({ length: 33 }, (_, i) => ({ asin: 'B0' + String(i).padStart(8, '0'), image: makePeerPngDataUri(i) }));
  const first = Promise.withResolvers(), order = [];
  let started = 0;
  const imagePool = { size: 2, async run(work) {
    const page = ++started;
    order.push(page);
    if (page === 1) await first.promise;
    try { return await work(); }
    finally {
      order.push(-page);
      if (page === 2) setImmediate(first.resolve);
    }
  } };
  const result = await renderListingSheets(rows, 'amazon', { directory: dir, imagePool });
  assert.deepEqual(order.slice(0, 4), [1, 2, -2, 3]);
  assert.equal(result.sheets.length, 3);
  assert.deepEqual([...result.originals], rows.map(row => [row.asin, [row.image]]));
  const last = await renderListingSheets(rows.slice(32), 'amazon', { directory: dir });
  assert.equal(result.sheets[2], last.sheets[0]);
});

test('a SQLite-backed contact sheet verifies in the peer cohort', async t => {
  const { entry, store, run } = trial(t);
  const sheet = entry.selection_evidence.stage1_sheets[0];
  sheet.sheet_images = JSON.parse(serializeCardArtifact(store.db, sheet.sheet_images));
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, true);
});

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'selection-receipts-'));
  const store = openSelectionStore(':memory:');
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  return { dir, store };
}

function registeredEvidence(t, fields, { items, excluded, referencePrice, returnRatio }) {
  const { dir, store } = workspace(t);
  const candidate = structuredClone(template);
  candidate.id = fields.form_id;
  if (referencePrice !== undefined) candidate.screening.reference_price_usd.value = referencePrice;
  const form = { ...fields, saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }] };
  const savedForm = store.upsertCandidateForm(form).form;
  const evidence = selectionEvidenceFixture({ dir, candidate, form: savedForm, items, excluded, returnRatio });
  return { dir, store, candidate, form, savedForm, evidence };
}

function writeSearchPages(entry, dir, prefix) {
  const source = structuredClone(entry);
  source.demand_pages.page_files = source.demand_pages.pages.map((page, index) => {
    const name = prefix + (index + 1) + '.json';
    writeFileSync(join(dir, name), JSON.stringify(page));
    return name;
  });
  delete source.demand_pages.pages;
  source.raw_receipt_files = [...new Set([...source.raw_receipt_files, ...source.demand_pages.page_files])];
  return source;
}
function trial(t, items, excluded, referencePrice) {
  const { dir, store, candidate, form, savedForm, evidence } = registeredEvidence(t, {
    form_id: template.id, buyer_task: 'Organize synthetic tiles', label: 'Synthetic kit',
  }, { items, excluded, referencePrice });
  const entry = { candidate, form, ...evidence };
  function addReceipt(file, body) {
    writeFileSync(join(dir, file), JSON.stringify(body));
    entry.raw_receipt_files.push(file);
  }
  async function run(targetStore = store) {
    const source = writeSearchPages(entry, dir, 'search-page-');
    if (source.q31_page) {
      source.q31_page_file = 'leaf-ranking.json';
      writeFileSync(join(dir, source.q31_page_file), JSON.stringify(source.q31_page));
      delete source.q31_page;
    }
    return assembleAndCommitLiveBatch({ store: targetStore, profile, specBaseDir: dir, receiptStoreDir: dir,
      testHooks: { allowTestDoubleReceipt: true },
      spec: { as_of_date: '2026-11-28', allow_synthetic_ids: true, candidates: [source] } });
  }
  async function recordReview(asin) {
    entry.step5_receipts = deepReceipts(savedForm);
    const preview = openSelectionStore(':memory:');
    let candidate;
    try { candidate = (await run(preview)).batch.candidates[0]; }
    finally { preview.close(); }
    const { packet, envelope } = await reviewed(savedForm, dir, asin, 'included', { candidate });
    entry.evidence_review_packet = packet;
    entry.gate4_receipt = envelope;
  }
  function readProof(asOfDate = '2026-11-28') {
    return readSelectionEvidence(entry, savedForm, dir, asOfDate);
  }
  return { entry, run, dir, recordReview, addReceipt, readProof, savedForm, store };
}

test('investigating an old merged lead recovers only the primary kit and retains all search terms', async t => {
  const { dir, store } = workspace(t);
  const { observe } = createForegroundProviders({ store, journal: { batchId: 'resume' }, providers: {}, specBaseDir: dir });
  const primary = { lead_id: 'B0SYNPEER1', buyer_task: 'align a rail', saleable_components: ['square'],
    gate0_disposition: 'allowed', contains_magnet: 'unknown' };
  const other = { ...primary, lead_id: 'B0SYNPEER2', buyer_task: 'extend a rail',
    saleable_components: ['orange square'], contains_magnet: true };
  store.upsertRawLead({ lead_id: primary.lead_id, source_channel: 'ss_boutique_storefront_mining',
    source_ref: 'https://example.org/square', phrase_or_title: 'Rail square', observed_at: '2026-11-28' });
  const terms = ['rail square', 'track square'];
  const claim = { canonical_label: 'Rail square', synonym_cluster_key: 'square', physical_spec_json: '{}',
    merge_provenance_json: JSON.stringify([primary, other].map(({ lead_id }) => ({ wave_id: 'origin', lead_id }))),
    curator_hints_json: JSON.stringify({ buyer_task: other.buyer_task, saleable_components: ['square', 'orange square'],
      contains_magnet: true, search_term_hints: terms }) };
  store.db.prepare(`INSERT INTO selection_runs (batch_id,as_of_date,target,status,report_dir,updated_at)
    VALUES ('prior','2026-11-28',1,'complete',?,'2026-11-28T12:00:00Z')`).run(dir);
  store.db.prepare(`INSERT INTO selection_wave_artifacts (batch_id,wave_id,step,subject,artifact_json)
    VALUES ('prior','origin','ReservoirCurator','group',?)`).run(JSON.stringify({ status: 'verified', facts: [other, primary] }));
  const card = await observe({ action: 'investigate', claim, asOfDate: '2026-11-29' });
  assert.equal(card.form.target_child_asin, primary.lead_id);
  assert.deepEqual(card.form.saleable_set_composition.components, primary.saleable_components);
  assert.equal(card.form.buyer_task, primary.buyer_task);
  assert.equal(card.curator_hints.contains_magnet, 'unknown');
  assert.deepEqual(card.curator_hints.search_term_hints, terms);
});

test('current SellerSprite tools receive an individual child for search terms, price history and total ratings', async t => {
  const { entry, dir, store } = trial(t);
  const asin = 'B0SYNPEER1';
  const claim = { form_id: 'native-lookup', merge_provenance_json: '[{"source_channel":"asin"}]' };
  const providers = {
    supports: (provider, tool) => provider === 'sellersprite' && ['keyword_asin_list', 'keepa_trend', 'asin_detail'].includes(tool),
    workflowTask: ({ input }) => input,
  };
  const { observe } = createForegroundProviders({ store, journal: { batchId: 'native' }, specBaseDir: dir, receiptStoreDir: dir, providers });
  const context = { claim, entry: { form: { ...entry.form, form_id: claim.form_id, target_child_asin: asin } },
    marketPeers: [{ asin: 'B0SYNPEER2', fulfillment: 'MFN' }, { asin, fulfillment: 'FBA' }],
    candidate: { newcomer_cohort: { members: [{ asin, status: 'qualified' }] } },
    lookup: async ({ provider, tool_name, params }) => {
      assert.ok(providers.supports(provider, tool_name), tool_name);
      assert.equal(params.marketplace, 'US');
      if (tool_name === 'keepa_trend') {
        assert.equal(params.asin, asin);
        assert.ok(params.metrics.includes('buybox'));
      } else assert.deepEqual(params.asins, [asin]);
      const payload = { items: [{ keyword: 'tile organizer', searchVolume: 84 }] };
      return { completed: true, payload, payload_sha256: sha256Hex(canonicalJson(payload)) };
    } };
  const patch = await observe({ ...context, action: 'main_entry' });
  assert.equal(patch.selection_evidence.main_purchase_entry.reverse_receipts[0].terms[0].monthly_searches, 84);
  for (const action of ['price_band', 'total_rating_count']) assert.equal((await observe({ ...context, action })).raw_receipt_files.length, 1);
  const facts = { ...context, action: 'price_band', asOfDate: '2026-11-28',
    marketPeers: [{ asin, price: 39.96, sku: 'Size: 4 pack', monthlySalesScope: 'representative_variant',
      monthlySales: 155655, amzSales: 7992, amzUnitDate: '2026-11-27' }, context.marketPeers[0]],
    candidate: { keepa_peer_facts_by_asin: { [asin]: { window_90d: { sampled_days: 1 } } } } };
  const input = (await observe(facts)).selection_evidence.market_observation;
  assert.deepEqual(input.peers.map(p => p.asin), [asin, 'B0SYNPEER2']);
  const { request } = prepareWorkflowTaskRequest('market-observation', input);
  const peer = JSON.parse(request.input.flatMap(row => row.content).find(p => p.text?.startsWith('{')).text).peers[0];
  assert.equal(peer.representative_variant_estimate, true);
  assert.equal(peer.child_units_floor, 200);
  assert.equal(peer.variant_attributes, 'Size: 4 pack');
  await assert.rejects(observe({ ...facts, marketPeers: [context.marketPeers[0]] }),
    { code: 'PENDING_EVIDENCE', wait_reason: 'wait_price_band' });
  const withoutPrices = { status: 'parsed', receipt_sha256: 'a'.repeat(64), window_90d: null };
  const checked = { ...facts, candidate: { keepa_peer_facts_by_asin: { [asin]: withoutPrices },
    market_observation: { verdict: 'reviewed' }, selection_checks: { price_band: false } },
    lookup: () => assert.fail('Already inspected the original price receipt') };
  await assert.rejects(observe(checked), { code: 'PENDING_EVIDENCE', wait_reason: 'wait_price_band', message: /价格历史/ });
});

test('built-in peer comparison binds the target title, variation and image across packs and resume', async t => {
  const { entry, dir, store } = trial(t);
  const asin = 'B0SYNTARG1', peer = 'B0SYNPEER2', other = 'B0SYNPEER3', target = makePeerPngDataUri(7);
  const claim = { form_id: 'built-in-photo', merge_provenance_json: '[]' };
  const listing = { asin, title: 'Filter for Type A rails', variant_attributes: 'Pack: 1' };
  let comparisons = 0;
  let saved;
  const journal = { batchId: 'photos', progress(_claim, action, step) {
    assert.equal(action, 'visual_peers');
    saved = step.entry.selection_evidence.stage1_sheets;
  } };
  const { observe } = createForegroundProviders({ store, journal, specBaseDir: dir, receiptStoreDir: dir,
    providers: { workflowTask: ({ task, input, images }) => {
      if (task === 'luna-triage') {
        const [request] = buildStage1DecisionsRequests({ candidates: input.listings,
          targetSpec: input.target_spec, contactSheetDataUrls: images });
        const first = request.input[0].content.find(part => part.type === 'input_json').data.candidates[0];
        assert.equal(first.variant_attributes, 'Count: 4');
        assert.equal(first.price_usd, 39.96);
        assert.equal(first.category_path, 'Home:Filters');
        assert.equal(saved, undefined);
        const { choices } = request.questions.find(q => q.type === 'choice');
        assert.match(choices.find(c => c.value === 'unclear_needs_zoom').description, /substitut/i);
        const item = (candidate_id, visual_cluster) => ({ candidate_id, gate0_status: 'allowed', visual_cluster,
          visual_probabilities: { different_mechanism: 0.5, unclear_needs_zoom: 0.5 } });
        return { input, receipt: { triage: { items: [
          item(peer, 'unclear_needs_zoom'), item(other, 'different_mechanism'),
        ] } } };
      }
      assert.deepEqual(input.peers.map(p => p.asin), [peer]);
      const match = input.peers[0];
      assert.deepEqual(input.target_spec.target_listing, listing);
      const packed = prepareWorkflowTaskRequest(task, input);
      assert.deepEqual(JSON.parse(packed.request.input.find(message => message.role === 'user').content[0].text).target_spec.target_listing, listing);
      assert.equal(match.peer_listing.brandUrl, undefined);
      assert.equal(match.peer_listing.brand, 'Test');
      assert.equal(saved[0].receipt.triage.items[0].candidate_id, peer);
      assert.equal(input.images[match.target_image_indices[0]], target);
      assert.equal(input.images[match.peer_image_indices[0]], TINY_PNG_DATA_URI);
      comparisons++;
      return { receipt: { result: { matches: [{ asin: peer }] } } };
    } } });
  const base = {
    form: { ...entry.form, form_id: claim.form_id, target_child_asin: asin },
    sheet_images: [TINY_PNG_DATA_URI],
    demand_pages: { pages: [{ items: [
      { asin: peer, imageUrl: TINY_PNG_DATA_URI, sku: 'Count: 4', price: 39.96, nodeLabelPath: 'Home:Filters',
        brand: 'Test', brandUrl: '/Test/b/ref=bl_dp_s_web_01?node=' + ['138', '1234', '5678'].join('') },
      { asin: other, imageUrl: makePeerPngDataUri(8), title: 'Incompatible rail filter' },
      { asin, imageUrl: target, title: listing.title, sku: listing.variant_attributes, brandUrl: 'https://example.org/brand' },
    ] }] },
  };
  const patch = await observe({ action: 'visual_peers', claim, entry: base });
  const photo = patch.target_variant_main_image;
  assert.equal(photo.asin, asin);
  assert.equal(photo.sha256, sha256Hex(readFileSync(join(dir, photo.file))));
  assert.equal(patch.target_images[0].sha256, photo.sha256);
  // A restart after the sheet was saved must retain the exact same target even without its listing on this page.
  base.demand_pages.pages[0].items.pop();
  await observe({ action: 'visual_peers', claim, entry: { ...base, target_images: patch.target_images,
    selection_evidence: { stage1_sheets: saved } } });
  assert.equal(comparisons, 2);
});

test('supplementing an incomplete market keeps prior comparisons and screens only the additional listings', async t => {
  const { entry, dir, store } = trial(t);
  const old = 'B0SYNPEER1', added = 'B0SYNTARG1';
  const rows = [old, added].map(asin => ({ asin, imageUrl: TINY_PNG_DATA_URI }));
  const asOfDate = '2026-11-28', query = 'bench holdfast';
  const claim = { form_id: 'additional', merge_provenance_json: '[{"lead_id":"initial"}]' };
  store.upsertRawLead({ lead_id: 'initial', source_channel: 'specialist_forums_catalogs', source_ref: 'https://example.org/holdfast',
    phrase_or_title: query, observed_at: asOfDate, metadata: { amazon_searches: [{ query }] } });
  const page = items => ({ items, page: { cursor: 0, hasMore: false, truncated: false } });
  const token = store.reserveRequestAttempt({ account_scope: 'selection', provider: 'sellersprite', tool_name: 'asin_list',
    marketplace: 'US', observation_cutoff_date: asOfDate,
    params: { marketplace: 'US', keyword: query, orderField: 'total_units', desc: true, page: { cursor: 0, size: 100 } } });
  store.markAttemptInFlight(token.attempt_id);
  store.completeAttempt(token.attempt_id, { payload: page(rows) });
  const item = candidate_id => ({ candidate_id, gate0_status: 'allowed', visual_cluster: 'exact_peer' });
  const previous = { receipt: { result: { matches: [{ asin: old }] } } };
  const { observe } = createForegroundProviders({ store, journal: { batchId: 'additional-page' }, specBaseDir: dir, receiptStoreDir: dir,
    providers: { workflowTask: ({ task, input }) => {
      assert.deepEqual((input.listings ?? input.peers).map(row => row.asin), [added]);
      if (task === 'spec-matcher-pack') assert.deepEqual(input.peers[0].evidence_refs, [sha256Hex(canonicalJson(page(rows)))]);
      return task === 'luna-triage' ? { receipt: { triage: { items: [item(added)] } } }
        : { receipt: { result: { matches: [{ asin: added }] } } };
    } } });
  const form = { ...entry.form, form_id: claim.form_id, target_child_asin: added };
  const collect = day => observe({ action: 'pagination', claim, asOfDate: day,
    entry: { form, selection_evidence: { market_search_terms: ['dog hole clamp'] } },
    lookup: async ({ params }) => {
      assert.equal(params.keyword, 'dog hole clamp');
      const payload = page(rows.slice(0, 1));
      return { completed: true, payload, payload_sha256: sha256Hex(canonicalJson(payload)) };
    } });
  const supplement = await collect(asOfDate);
  assert.equal(supplement.demand_pages.page_files.length, 2);
  assert.equal((await collect('2026-11-29')).demand_pages.page_files.length, 1);
  const { selection_evidence } = await observe({ action: 'visual_peers', claim, evidenceReader: new CanonicalEvidenceReader(dir),
    entry: { ...supplement, form, target_images: [TINY_PNG_DATA_URI],
      selection_evidence: { stage1_sheets: [{ receipt: { triage: { items: [item(old)] } } }], spec_matches: [previous] } } });
  assert.equal(selection_evidence.stage1_sheets.length, 2);
  assert.equal(selection_evidence.spec_matches.length, 2);
  assert.equal(selection_evidence.spec_matches[0], previous);
});

test('an excluded magnetic peer cannot overwrite target material before the verified card is assembled', async t => {
  const { entry, run, dir, store, savedForm: form } = trial(t, [
    { asin: 'B0SYNPEER1', price: 44, monthlySales: 120 },
    { asin: 'B0SYNPEER2', price: 45, monthlySales: 180 },
  ]);
  entry.spec_match_inputs = entry.selection_evidence.spec_matches.map(p => p.input);
  const { observe } = createForegroundProviders({ store, journal: { batchId: 'physical' }, specBaseDir: dir,
    providers: { workflowTask: async ({ task, input }) => {
      const matches = input.peers.map(peer => {
        const foreign = peer.asin === 'B0SYNPEER2';
        return { asin: peer.asin, scope: peer.scope, buyer_task: form.buyer_task,
          verdict: foreign ? 'mismatch' : 'exact_match', comparable_for_price: !foreign, comparable_for_q31: !foreign,
          variant_role: foreign ? 'unrelated_hijack' : 'target_complete_kit', sub_form_id: null, visual_mold_cluster_id: null,
          contains_wood_or_bamboo: 'no', contains_magnet: foreign ? 'yes' : 'unknown', fba_rate_card_family: 'standard',
          reason: 'Checked kit and materials.', evidence_refs: peer.evidence_refs };
      });
      const result = parseWorkflowTaskResult(task, { contract: 'SpecMatcherPack', schema_version: 1, matches }, input);
      return { receipt: selectionTaskReceipt(task, input, result) };
    } } });
  const patch = await observe({ action: 'visual_peers', entry, claim: { form_id: form.form_id, merge_provenance_json: '[]' } });
  assert.equal(store.getCandidateForm(form.form_id).contains_magnet, null);
  Object.assign(entry.selection_evidence, patch.selection_evidence);
  assert.equal(readSelectionEvidence(entry, form, dir, '2026-11-28').contains_magnet, null);
  await run();
  assert.equal(store.getCandidateForm(form.form_id).contains_magnet, null);
  assert.equal(store.getCandidateForm(form.form_id).contains_wood_or_bamboo, 0);
});

test('a settled Batch image comparison binds its original peer and images during formal card assembly', async t => {
  const { entry, run, dir } = trial(t);
  const { input, receipt: original } = entry.selection_evidence.spec_matches[0];
  const task = 'spec-matcher', custom_id = 'confirmed-peer';
  const { request } = prepareWorkflowTaskRequest(task, input);
  const batch = buildBatchJsonl([{ custom_id, body: request, workflow_context: { task, input } }]);
  const { dbPath, ledgerOpts } = makeActivatedTestBudgetDb(dir);
  const store = openSelectionStore(dbPath);
  try {
    const ledger = openOpenAiBudgetLedger(store, ledgerOpts);
    const attempt = ledger.reserveBillableRequest({ logicalRequestId: 'settled-batch', endpoint: '/v1/batches',
      model: request.model, reservedCents: batch.estimated_reservation_cents, payloadSha256: batch.jsonl_sha256,
      batchManifest: batch.batch_manifest });
    const wireOutput = { ...original.result.output, comparable_for_price: true, comparable_for_demand: true, comparable_for_package: true };
    const response = { status_code: 200, body: { id: 'resp_offline_peer', model: request.model, status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(wireOutput) }] }],
      usage: { input_tokens: 20, output_tokens: 30 } } };
    const reconciliation = parseBatchOutputJsonl(JSON.stringify({ custom_id, response }), { lineSpecs: batch.line_specs });
    assert.equal(reconciliation.usable_count, 1);
    const receipt = { attempt_id: attempt.attempt_id, reconciliation };
    ledger.recordTerminalOutcome(attempt.attempt_id, { status: 'completed', contentStatus: reconciliation.content_status,
      usageCostMicros: reconciliation.total_usage_cost_micros, rawReceipt: receipt });
    const manifest = { task, items: [{ custom_id, input: structuredClone(input) }] };
    entry.selection_evidence.spec_matches[0] = { manifest, custom_id, receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
    assert.equal((await run(store)).batch.candidates[0].selection_checks.visual_peers, true);
    const supplied = manifest.items[0].input;
    supplied.images[1] = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
    assert.equal((await run(store)).batch.candidates[0].selection_checks.visual_peers, false);
    supplied.images[1] = input.images[1];
    supplied.peer_listing.asin = 'B0SYNPEER3';
    assert.equal((await run(store)).batch.candidates[0].selection_checks.visual_peers, false);
  } finally { store.close(); }
});

function completeKitQuote({ dir, savedForm }, fields) {
  const { offer_id, sku_id, unit_price_cny, redacted_screenshot_path = 'kit.png' } = fields;
  writeFileSync(join(dir, redacted_screenshot_path), Buffer.from(TINY_PNG_DATA_URI.split(',')[1], 'base64'));
  return bindQuoteEvidence({
    observed_at: '2026-11-28', fx_cny_per_usd: 7.2, ui_readback: DEFAULT_R59_UI_READBACK, redacted_screenshot_path,
    order_units: 100, goods_cny_total: unit_price_cny * 100,
    sku_lines: [{ offer_id, sku_id, component_id: 'unit', qty_per_saleable_set: 1,
      pack_multiple: 1, moq_qty: 100, ordered_qty: 100, unit_price_cny, regular_goods_promo_false: true }],
    ...fields,
  }, savedForm, { baseDir: dir });
}

function pricedTrial(t, items, excluded = [], unitPriceCny = 54) {
  const setup = trial(t, items, excluded, items[0].price);
  const { entry } = setup;
  entry.quotes_1688 = [completeKitQuote(setup, {
    quote_id: 'complete-kit', factory_id: 'kit-factory', unit_price_cny: unitPriceCny,
    pkg: { length_in: 12, width_in: 8, height_in: 4, unit_weight_lb: 2 }, offer_id: 'sample-kit', sku_id: 'kit',
  })];
  entry.scenario_builders = [{ id: 'regular', target_variant_asin: items[0].asin, quote_id: 'complete-kit' }];
  return setup;
}

function attachMacroReport(entry, dir, overrides = {}) {
  const file = entry.raw_receipt_files.find(name => name.startsWith('market-'));
  const row = { categoryId: '100000:111111', nodePath: ['Tools', 'Organizers'], dataRange: 'LAST_30_DAYS',
    periodStart: '2026-10-30', periodEnd: '2026-11-28', sampleProducts: 100, newCount: 19,
    competition: 0.28, brandConcentration: 0.35, sellerConcentration: 0.31, newSalesRatio: 0.12, avgSales: 163,
    ...overrides };
  writeFileSync(join(dir, file), JSON.stringify(row));
  return file;
}

function signMain(main, changes = {}) {
  Object.assign(main, taskLine('main-purchase-entry', main.input, { ...main.receipt.result, ...changes }));
}

test('native exact CPC volume follows the specified month and its bound keyword row', async t => {
  const { entry, addReceipt, run } = trial(t);
  const main = entry.selection_evidence.main_purchase_entry;
  const terms = [{ query: 'storage boxes', exact_bid_usd: 2.5 }, { query: 'storage trays', exact_bid_usd: 1.5 }];
  const sources = [{ provider: 'sellersprite', dataMonth: '202610', receipt_ref: 'oct.json',
    terms: terms.map((term, i) => ({ ...term, exact_bid_usd: 0.5, monthly_searches: i ? 9000 : 1000 })) },
  { provider: 'sellersprite', receipt_ref: 'nov.json', terms: [terms[0], { ...terms[1], searches: 1000 }] }];
  const result = { main_entries: terms.map(term => term.query), evidence_refs: sources.map(source => source.receipt_ref) };
  addReceipt('oct.json', { month: '202610', items: [{ keyword: 'storage boxes', searchVolume: 1000 }] });
  addReceipt('nov.json', { month: '202611', items: [
    { keyword: 'other box', searchVolume: 1 }, { keyword: 'Storage Boxes', searchVolume: 9000 }, { keyword: 'storage trays' },
  ] });
  for (const order of [sources, sources.toReversed()]) {
    main.input.reverse_receipts = order;
    signMain(main, result);
    for (const period of ['202611', 202611]) {
      entry.cpc_common_period = period;
      const { batch, scored } = await run();
      assert.deepEqual(batch.candidates[0].bids.entries.map(row => row.volume?.value), [9000, 1000]);
      assert.equal(scored.candidates[0].items.find(row => row.id === 'relevant_purchase_entry_bid').reference_bid_usd, 2.4);
    }
  }
  entry.cpc_common_period = '202609';
  const unmatched = (await run()).batch.candidates[0].bids.entries;
  assert.deepEqual(unmatched.map(row => row.query), terms.map(row => row.query));
  assert.ok(unmatched.every(row => row.volume == null && row.sellersprite == null));
});

test('a model can use a representative exact quote only after the other selected term has real fallback receipts', async t => {
  const { entry, run, addReceipt } = trial(t);
  const main = entry.selection_evidence.main_purchase_entry;
  const terms = ['storage boxes', 'extra long storage trays for garage shelving'];
  const primary = 'reverse-exact.json';
  main.input.reverse_receipts = [{ provider: 'sellersprite', receipt_ref: primary, terms: terms.map(query => ({ query })) }];
  signMain(main, { main_entries: terms, evidence_refs: [primary] });
  addReceipt(primary, { items: terms.map((keyword, i) => ({ keyword, searchVolume: i ? 80 : 8000, ppc: { exact: i ? {} : { value: 1 } } })) });
  addReceipt('supplement.json', { currency: 'USD', data_notice: '2026-11-28', assessments: [
    { keyword: terms[1], supporting_signals: { cpc_fixed_exact: null, cpc_raise_exact: null } },
  ] });
  entry.selection_evidence.bid_coverage = { representative: true, missing_queries: [terms[1]],
    reason: '多个同款的主要流量来自带报价的购买词，缺失词覆盖的用途已包括在内。' };
  const bid = async () => (await run()).scored.candidates[0].items.find(row => row.id === 'relevant_purchase_entry_bid');
  assert.equal((await bid()).score, null);
  addReceipt('web-bids.json', { channel: 'ss_web', currency: 'USD', marketplace: 'US', observed_at: '2026-11-28',
    items: [{ query: terms[1], match_type: 'exact', strategy: 'fixed', bid_status: 'unbid' }] });
  const result = await bid();
  assert.equal(result.score, 12);
  assert.equal(result.entries.length, 2);
  assert.equal(result.entries[1].combined_point, null);
  assert.ok(result.evidence.includes('web-bids.json'));
  entry.selection_evidence.bid_coverage.representative = false;
  assert.equal((await bid()).score, null);
});

test('a relocated manifest still binds source filenames inside signed bid and rubric receipts', t => {
  const { entry, savedForm, dir, store } = trial(t);
  const workingDir = join(dir, 'saved');
  mkdirSync(workingDir);
  const assemble = (card, directory) => prepareLiveBatch({ store, profile, specBaseDir: directory, deferReview: true,
    spec: { as_of_date: '2026-11-28', candidates: [card] } }).boundBatch.candidates[0];
  const original = assemble(entry, dir);
  const moved = rebaseCardEvidence(entry, dir, workingDir);
  const rebuilt = assemble(moved, workingDir);
  assert.deepEqual(rebuilt.bids.entries.map(row => row.volume), original.bids.entries.map(row => row.volume));
  assert.equal(rebuilt.id, savedForm.form_id);
  for (const item of ['supported_opportunity', 'purchase_entry_match']) {
    assert.ok(original.judgments[item].anchor != null);
    assert.equal(rebuilt.judgments[item].anchor, original.judgments[item].anchor);
  }
});

test('a patent’s latest verified status survives receipt permutation at prescreen and scope', t => {
  const { entry, savedForm, readProof } = trial(t);
  const id = 'USD1234567S1';
  const input = { form_id: savedForm.form_id, spec_version: savedForm.spec_version, spec_sha256: savedForm.spec_sha256 };
  const packet = (status, day) => {
    const receipt = { canonical_id: id, patent_url: 'https://patents.google.com/patent/' + id,
      legal_status_hint: status, ...(day && { observed_at: day }) };
    return { input, receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
  };
  for (const [active, inactive, expected] of [
    ['2026-11-04', '2026-11-28', 'expired'], ['2026-11-28', '2026-11-04', 'active'],
    ['2026-11-28', '2026-11-28', 'expired'], [null, null, 'expired'],
    ['2026-11-28', null, 'active'], [null, '2026-11-28', 'expired'],
  ]) {
    const packets = [packet('active', active), packet('expired', inactive)];
    for (const order of [packets, packets.toReversed()]) {
      entry.selection_evidence.public_design_patents = order;
      const led = readProof().public_design_patents;
      assert.deepEqual(led.map(grant => grant.legal_status_hint), [expected]);
      const grants = order.map(({ receipt }) => ({ ...receipt, patent_id: id }));
      const scope = designPatentScope({ citations: [{ identifier: id, legal_status: 'active' }] }, grants);
      assert.equal(scope.applicable.has(id), expected === 'active');
      assert.equal(scope.outOfScopeIds.has(id), expected === 'expired');
    }
  }
});

test('a dated category report survives older and identical reports but conflicting current figures are unknown', t => {
  const { entry, dir, readProof } = trial(t);
  const file = attachMacroReport(entry, dir);
  const row = JSON.parse(readFileSync(join(dir, file)));
  const others = entry.raw_receipt_files.filter(name => name !== file);
  const read = files => {
    entry.raw_receipt_files = [...others, ...files];
    return readProof().categoryReport;
  };
  const old = 'january.json', copy = 'november-copy.json';
  writeFileSync(join(dir, old), JSON.stringify({ ...row, competition: 0.8, periodStart: '2026-01-02', periodEnd: '2026-01-31' }));
  writeFileSync(join(dir, copy), JSON.stringify({ ...row, label: 'second download' }));
  assert.equal(read([old]), null);
  for (const order of [[old, file, copy], [copy, file, old]]) assert.equal(read(order)?.row.competition, 0.28);
  writeFileSync(join(dir, copy), JSON.stringify({ ...row, competition: 0.7 }));
  for (const order of [[file, copy], [copy, file]]) assert.equal(read(order), null);
});

test('a completed category_stats_list page must still contain a complete leaf sample', t => {
  const { entry, dir, readProof } = trial(t);
  const file = attachMacroReport(entry, dir);
  for (const [totalProducts, complete] of [[1050, false], [12, true]]) {
    const raw = { dataMonth: '202611', page: { hasMore: false }, items: [
      { categoryId: '100000:111111', topProducts: 12, totalProducts, top10ProductCrn: 31 },
    ] };
    writeFileSync(join(dir, file), JSON.stringify(raw));
    const proof = readProof();
    assert.equal(proof.categoryReport !== null, complete);
    if (complete) assert.equal(ingestSellerSpriteMonthlyArchiveMarket(raw).concentrations.product.value, 0.31);
    else assert.throws(() => ingestSellerSpriteMonthlyArchiveMarket(raw), /sample/i);
  }
});

test('an explicit rolling window or page-wide sales cutoff must belong to the card’s current demand window', t => {
  const { entry, readProof } = trial(t, [{ asin: 'B0SYNPEER1', monthlySales: 75 }]);
  const base = entry.demand_pages.pages[0];
  for (const [start, end, current] of [
    ['2026-09-02', '2026-10-01', false], ['2026-10-30', '2026-11-28', true],
  ]) {
    for (const dates of [{ periodStart: start, periodEnd: end }, { amzUnitDate: end },
      { items: base.items.map(row => ({ ...row, amzUnitDate: end })) }]) {
      entry.demand_pages.pages = [{ ...base, ...dates, dataMode: 'NEAR_30_DAYS', observed_at: '2026-11-28' }];
      const { demand } = readProof();
      assert.deepEqual([demand.supported, demand.value], [current, current ? 75 : null]);
    }
  }
});

test('mixed per-listing purchase-badge dates do not date the entire SellerSprite sales page', () => {
  const pages = [{ dataMode: 'NEAR_30_DAYS', page: { cursor: 0, hasMore: false }, items: [
    { asin: 'B0SYNPEER1', monthlySales: 75, amzUnitDate: '2026-10-01' },
    { asin: 'B0SYNPEER2', monthlySales: 50, amzUnitDate: '2026-11-28' },
  ] }];
  const read = () => buildVerifiedComparableDemandMetric({ sort: 'monthly_sales_desc', cardDay: '2026-11-28', pages });
  assert.equal(read().value, 125);
  pages[0].items[1].amzUnitDate = '2026-09-28';
  assert.equal(read().supported, false);
});

test('natural exposure uses the latest in-window SIF receipt even when comparable demand carries an old window', t => {
  const asin = 'B0SYNPEER1';
  const { entry, dir, readProof } = trial(t, [{ asin, monthlySales: 75, availableDate: '2026-10-05' }]);
  const others = entry.raw_receipt_files;
  const request = { tool: 'ops_get_listing_traffic_overview', params: { asin, timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: true } };
  for (const [file, day, ratio] of [['old.json', '2026-10-01', 0.2], ['mid.json', '2026-11-04', 0.4], ['new.json', '2026-11-27', 0.7]]) {
    writeFileSync(join(dir, file), JSON.stringify({ request, data: { overview: { nf: { ratio } }, data_notice: 'Through ' + day } }));
  }
  const share = files => {
    entry.raw_receipt_files = [...others, ...files];
    return readProof().cohort.members[0]?.natural?.value;
  };
  for (const files of [['old.json', 'mid.json', 'new.json'], ['new.json', 'mid.json', 'old.json']]) assert.equal(share(files), 0.7);
  Object.assign(entry.demand_pages.pages[0], { dataMode: 'NEAR_30_DAYS', periodStart: '2026-09-02', periodEnd: '2026-10-01' });
  assert.equal(share(['old.json']), undefined);
});

test('replaying historical search pages cannot change current peer coverage or the demand evidence list', t => {
  const { entry, readProof } = trial(t, [{ asin: 'B0SYNPEER1', monthlySales: 75, availableDate: '2026-10-05' }]);
  const current = entry.demand_pages.pages[0];
  const stale = { ...current, periodStart: '2026-09-02', periodEnd: '2026-10-01',
    items: current.items.map(row => ({ ...row, monthlySales: 400 })) };
  for (const pages of [[current, stale], [stale, current]]) {
    entry.demand_pages.pages = pages;
    const proof = readProof();
    assert.equal(proof.peers.complete, true);
    assert.deepEqual(proof.listings.map(row => row.monthlySales), [75]);
    assert.deepEqual(proof.cohort.members.map(row => row.units_30d.value), [75]);
    assert.deepEqual(proof.demand.evidence, [sha256Hex(canonicalJson(current))]);
  }
});

test('a stale bound cutoff cannot be refreshed by copying a current date into SIF or category data', t => {
  const asin = 'B0SYNPEER1';
  const { entry, addReceipt, savedForm, dir, store } = trial(t, [{ asin, monthlySales: 75, availableDate: '2026-10-05' }]);
  const market = attachMacroReport(entry, dir);
  const params = { asin, country: 'US', timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: true };
  const tool = 'ops_get_listing_traffic_overview', file = 'bound-traffic.json';
  addReceipt(file, { request: { tool, params },
    data: { overview: { nf: { ratio: 0.8 } }, data_notice: 'Through 2026-11-28' } });
  for (const [provider, tool_name, request, source] of [['sif', tool, params, file],
    ['sellersprite', 'category_report_detail', { categoryId: '100000:111111' }, market]]) {
    const path = join(dir, source);
    writeFileSync(path, JSON.stringify(JSON.parse(readFileSync(path)), null, 2) + '\n');
    store.recordHistoricalAttempt({ provider, tool_name, params: request, account_scope: 'synthetic',
      raw_artifact_path: source, payload_sha256: sha256Hex(readFileSync(path)), observation_cutoff_date: '2026-10-01' });
  }
  const payloads = entry.raw_receipt_files.map(source_id => {
    const bytes = readFileSync(join(dir, source_id));
    const payload = JSON.parse(bytes);
    return { source_id, payload, source_sha256: sha256Hex(bytes), canonical_payload_sha256: sha256Hex(canonicalJson(payload)) };
  });
  for (const inputs of [{}, { payloads }]) {
    const proof = readSelectionEvidence(entry, savedForm, dir, '2026-11-28', null, store, inputs);
    assert.deepEqual([proof.cohort.members[0].natural?.value, proof.categoryReport?.row.competition], [undefined, undefined]);
  }
  const page = entry.demand_pages.pages[0];
  for (const [native, ledger] of [['2026-10-01', '2026-11-28'], ['2026-11-28', '2026-10-01']]) {
    page.observation_cutoff_date = native;
    const bytes = JSON.stringify(page);
    const source = 'window-' + native + '.json';
    writeFileSync(join(dir, source), bytes);
    entry.demand_pages = { sort: 'monthly_sales_desc', page_files: [source] };
    store.recordHistoricalAttempt({ provider: 'sellersprite', tool_name: 'asin_list', params: {}, account_scope: 'synthetic',
      raw_artifact_path: source, payload_sha256: sha256Hex(bytes), observation_cutoff_date: ledger });
    assert.equal(readSelectionEvidence(entry, savedForm, dir, '2026-11-28', null, store).demand.supported, false);
  }
});

test('a historical ASIN ranking cannot benchmark current newcomer sales', t => {
  const { entry, readProof } = trial(t, [{ asin: 'B0SYNPEER1', monthlySales: 75, availableDate: '2026-10-05' }]);
  const { filterSub, pageSize, pageNum, node, order } = entry.q31_page;
  entry.q31_page.request = { tool: 'asin_list', params: { filterSub, pageSize, pageNum, node, order } };
  assert.equal(readProof().q31, true);
  Object.assign(entry.q31_page, { dataMode: 'NEAR_30_DAYS', periodStart: '2026-09-02', periodEnd: '2026-10-01' });
  const proof = readProof();
  assert.equal(proof.q31, false);
  assert.equal(proof.cohort.market_reference.scope, 'matched_spec_search_all_ages');
});

test('the registered form leaf identifies its category even when the peer lists elsewhere', t => {
  const { entry, savedForm, dir } = trial(t);
  const read = form => readSelectionEvidence(entry, form, dir, '2026-11-28');
  assert.deepEqual(read({ ...savedForm, leaf_node_path: '100000:222222' }).leafPath, ['100000', '222222']);
  entry.form.leaf_node_path = '100000:222222';
  assert.deepEqual(read(savedForm).leafPath, ['100000', '222222']);
});

test('partial or ASIN-filtered category reports cannot supply the macro scores', async t => {
  const { entry, savedForm, dir, store } = trial(t);
  const file = attachMacroReport(entry, dir);
  const row = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const read = () => readSelectionEvidence(entry, savedForm, dir, '2026-11-28', null, store);
  for (const payload of [
    { ...row, request: { asins: ['B0SYNPEER1'] } },
    { ...row, request: { asin: 'B0SYNPEER1' } },
    { ...row, sampleProducts: 1, productCount: 1050 },
  ]) {
    writeFileSync(join(dir, file), JSON.stringify(payload));
    assert.equal(read().categoryReport, null);
  }
  const body = JSON.stringify(row);
  writeFileSync(join(dir, file), body);
  store.recordHistoricalAttempt({ provider: 'sellersprite', tool_name: 'category_report_detail', account_scope: 'synthetic',
    params: { categoryId: row.categoryId, asins: ['B0SYNPEER1'] }, observation_cutoff_date: '2026-11-28',
    raw_artifact_path: file, payload_sha256: sha256Hex(body) });
  assert.equal(read().categoryReport, null);
  writeFileSync(join(dir, file), JSON.stringify({ ...row, sampleProducts: 4, productCount: 4, page: { hasMore: false } }));
  assert.ok(read().categoryReport);
});

test('direct SellerSprite archive import enforces the same category sample as card assembly', t => {
  const { entry, dir, readProof } = trial(t);
  const file = attachMacroReport(entry, dir);
  const row = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  for (const raw of [
    { query: { asins: ['B0SYNPEER1'] }, data: { stat: row } },
    { data: { request: { params: { asin: 'B0SYNPEER1' } }, stat: row } },
    { productCount: 2000, data: { stat: { ...row, sampleProducts: 1 } } },
  ]) {
    assert.throws(() => ingestSellerSpriteMonthlyArchiveMarket(raw), /sample|样本/i);
    writeFileSync(join(dir, file), JSON.stringify(raw));
    assert.equal(readProof().categoryReport, null);
  }
  const valid = { data: { page: { hasMore: false }, stat: { ...row, sampleProducts: 4, productCount: 4 } } };
  assert.equal(ingestSellerSpriteMonthlyArchiveMarket(valid).concentrations.product.value, 0.28);
});

test('a monthly search covering exactly the card’s trailing 30 days supplies demand without live Keepa corroboration', t => {
  const asin = 'B0SYNPEER1';
  const { entry, dir, savedForm } = trial(t, [{ asin, price: 48, monthlySales: 75 }]);
  const page = entry.demand_pages.pages[0];
  Object.assign(page, { dataMode: 'MONTHLY', dataMonth: '202611', periodStart: '2026-11-01', periodEnd: '2026-11-30',
    observed_at: '2026-11-30' });
  writeFileSync(join(dir, 'keepa-' + asin + '.json'), JSON.stringify({ asin, ts: ['2026-06-01', '2026-11-24'], series: { price: [60, 60] } }));
  const read = day => readSelectionEvidence(entry, savedForm, dir, day);
  const november = read('2026-11-30');
  assert.equal(november.demand.value, 75);
  assert.equal(november.demand.period, '2026-11-01/2026-11-30');
  assert.equal(november.keepaHistory.get(asin).window_90d.through, '2026-11-24');
  assert.equal(read('2026-12-01').demand.supported, false);
  page.observation_cutoff_date = '2026-10-01';
  assert.equal(read('2026-11-30').demand.supported, false);
});

test('native category_stats_list supplies all five macro measurements and the family sample count', async t => {
  const { entry, dir, run } = trial(t);
  const file = entry.raw_receipt_files.find(name => name.startsWith('market-'));
  writeFileSync(join(dir, file), JSON.stringify({ dataMonth: '202610', items: [{ categoryId: '100000:111111', topProducts: 100,
    top10ProductCrn: 31, top10BrandCrn: 42, top10SellerCrn: 50, newRatio: 18, newSalesRatio: 12 }] }));
  const market = (await run()).batch.candidates[0].market;
  assert.deepEqual([market?.concentrations?.product?.value, market?.concentrations?.brand?.value, market?.concentrations?.seller?.value,
    market?.newcomer?.count_share?.value, market?.newcomer?.unit_sales_share?.value], [0.31, 0.42, 0.50, 0.18, 0.12]);
});

test('retrieving a monthly ASIN query today preserves its historical grain for demand and Keepa', t => {
  const asin = 'B0SYNPEER1';
  const { entry, savedForm, dir, store } = trial(t, [{ asin, price: 40, monthlySales: 90 }]);
  const pageFile = 'monthly-search.json';
  const page = { items: entry.demand_pages.pages[0].items, page: { cursor: 0, hasMore: false } };
  const keepaFile = 'keepa-' + asin + '.json';
  writeFileSync(join(dir, keepaFile), JSON.stringify({ asin, ts: ['2026-06-01', '2026-11-24'], series: { price: [60, 60] } }));
  entry.raw_receipt_files = [pageFile, keepaFile];
  entry.demand_pages = { sort: 'monthly_sales_desc', page_files: [pageFile] };
  for (const [index, params] of [{ dataMode: 'MONTHLY' }, { dataMonth: '202601' }].entries()) {
    const body = JSON.stringify({ ...page, observed_at: '2026-11-28', case_id: index });
    writeFileSync(join(dir, pageFile), body);
    store.recordHistoricalAttempt({ provider: 'sellersprite', tool_name: 'asin_list', account_scope: 'synthetic',
      params, observation_cutoff_date: '2026-11-28', raw_artifact_path: pageFile, payload_sha256: sha256Hex(body) });
    const proof = readSelectionEvidence(entry, savedForm, dir, '2026-11-28', null, store);
    assert.equal(proof.demand.supported, false);
    assert.equal(proof.keepaHistory.get(asin).window_90d.through, '2026-11-24');
  }
});

test('SIF natural exposure must have a data or ledger date inside the card observation window', t => {
  const asin = 'B0SYNPEER1';
  const { entry, savedForm, dir, store } = trial(t, [{ asin, price: 40, monthlySales: 90, availableDate: '2026-10-05', reviewCount: 5 }]);
  const file = 'traffic-dated.json';
  entry.raw_receipt_files.push(file);
  const params = { asin, country: 'US', timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: true };
  const tool = 'ops_get_listing_traffic_overview';
  const share = () => readSelectionEvidence(entry, savedForm, dir, '2026-11-28', null, store).cohort.members[0].natural?.value;
  const write = (data, request) => writeFileSync(join(dir, file), JSON.stringify({ data, ...(request ? { request } : {}) }));
  const body = { overview: { nf: { ratio: 0.65 } } };
  write({ ...body, data_notice: 'Data updated through 2026-10-25' }, { tool, params });
  assert.equal(share(), undefined);
  write({ ...body, data_notice: 'Data updated through 2026-11-27' }, { tool, params });
  assert.equal(share(), 0.65);
  write(body);
  store.recordHistoricalAttempt({ provider: 'sif', tool_name: tool, account_scope: 'synthetic', params, observation_cutoff_date: '2026-10-25',
    raw_artifact_path: file, payload_sha256: sha256Hex(readFileSync(join(dir, file))) });
  assert.equal(share(), undefined);
});

test('a native macro report scores its five items while a completed vertical search with no newcomers scores zero', async t => {
  const { entry, dir, run, recordReview } = pricedTrial(t, [{ asin: 'B0SYNPEER1', price: 49.99, monthlySales: 173 }]);
  delete entry.q31_page;
  const file = attachMacroReport(entry, dir);
  await recordReview('B0SYNPEER1');
  const { batch, scored } = await run();
  const card = batch.candidates[0], items = scored.candidates[0].items;
  assert.equal(card.market?.report_id, file);
  assert.deepEqual([card.market.period, card.market.newcomer_sales_window], ['2026-10-30/2026-11-28', 'latest_30_days']);
  assert.deepEqual([card.market.concentrations.product.value, card.market.concentrations.brand.value,
    card.market.concentrations.seller.value, card.market.newcomer.count_share.value, card.market.newcomer.unit_sales_share.value],
    [0.28, 0.35, 0.31, 0.19, 0.12]);
  for (const id of ['product_dispersion', 'brand_dispersion', 'seller_dispersion', 'new_product_count_share', 'new_product_sales_share']) {
    assert.equal(items.find(row => row.id === id).status, 'scored', id);
  }
  assert.deepEqual(card.newcomer_cohort.members, []);
  assert.equal(card.newcomer_cohort.query_complete, true);
  assert.equal(card.newcomer_cohort.reference_supported, true);
  assert.notEqual(card.selection_hold, 'pending_evidence');
  assert.equal(preflightCandidateForPaidOpenAi(card).eligible_for_paid_openai, true);
  assert.doesNotMatch(renderCardChecks(scored.candidates[0], card, {}, {}), /新品起步样板待补证/);
  for (const id of ['low_rating_sales_performance', 'natural_visibility_development']) {
    assert.equal(items.find(row => row.id === id).score, 0, id);
  }
});

test('newcomers use the all-age substitute median and their own 30-day SIF overview', async t => {
  const { entry, dir, run, store } = trial(t, [
    { asin: 'B0SYNPEER1', price: 49.99, monthlySales: 200, availableDate: '2026-10-05', reviewCount: 10 },
    { asin: 'B0SYNSEED1', price: 49.99, monthlySales: 180, availableDate: '2026-10-10', seed_merged_reviews: true },
    { asin: 'B0SYNOTHER', price: 49.99, monthlySales: 40, availableDate: '2026-10-01' },
  ], ['B0SYNOTHER']);
  delete entry.q31_page;
  attachMacroReport(entry, dir, { avgSales: 0 });
  const file = 'sif-overview.json';
  entry.raw_receipt_files.push(file);
  const request = { tool: 'ops_get_listing_traffic_overview', params: { country: 'US', asin: 'B0SYNPEER1',
    timePieceType: 'latelyDay', timePieceValue: '30', isListingSearch: true } };
  for (const overview of [{ nf: { ratio: 0.75 } }, [{ name: '自然流量', ratio: 0.75 }]]) {
    writeFileSync(join(dir, file), JSON.stringify({ request, data: { overview, data_notice: 'Data updated through 2026-11-27' } }));
    const { batch, scored } = await run();
    const cohort = batch.candidates[0].newcomer_cohort;
    assert.deepEqual(cohort.members.filter(row => row.status === 'qualified').map(row => row.asin), ['B0SYNPEER1']);
    assert.equal(cohort.members.find(row => row.asin === 'B0SYNPEER1').natural.value, 0.75);
    const score = scored.candidates[0];
    assert.ok(score.items.find(item => item.id === 'natural_visibility_development').score > 0);
    assert.deepEqual([score.diagnostics.newcomers.references.sales_median, score.diagnostics.newcomers.references.effective_sales_median], [190, 190]);
  }
  request.params.timePieceValue = '7';
  writeFileSync(join(dir, file), JSON.stringify({ request, data: { overview: { nf: { ratio: 0.75 } } } }));
  const weekly = (await run()).batch.candidates[0].newcomer_cohort;
  assert.equal(weekly.members.find(row => row.asin === 'B0SYNPEER1').natural?.value ?? null, null);
  const body = { data: { overview: { nf: { ratio: 0.55 } } } };
  const bytes = JSON.stringify(body);
  writeFileSync(join(dir, file), bytes);
  store.recordHistoricalAttempt({ provider: 'sif', account_scope: 'synthetic', tool_name: request.tool,
    observation_cutoff_date: '2026-11-28', params: { ...request.params, timePieceValue: '30' },
    payload_sha256: sha256Hex(bytes), raw_artifact_path: file });
  const restored = (await run()).batch.candidates[0].newcomer_cohort;
  assert.equal(restored.members.find(row => row.asin === 'B0SYNPEER1').natural?.value, 0.55);
});

test('re-exporting a row-only SellerSprite page binds the Keepa spot to its ledger observation day', t => {
  const asin = 'B0SYNPEER1';
  const { entry, dir, savedForm, store } = trial(t, [{ asin, price: 48, fulfillment: 'FBA', monthlySales: 90 }]);
  const page = { dataMode: 'NEAR_30_DAYS', items: [{ asin, price: 48, fulfillment: 'FBA', monthlySales: 90 }], page: { hasMore: false } };
  const pageFile = 'ss-search-page.json';
  const bytes = JSON.stringify(page, null, 2);
  writeFileSync(join(dir, pageFile), bytes);
  entry.demand_pages = { page_files: [pageFile], sort: 'monthly_sales_desc' };
  const keepaFile = 'keepa-' + asin + '.json';
  writeFileSync(join(dir, keepaFile), JSON.stringify({ asin, ts: ['2026-06-01', '2026-11-24'], series: { price: [60, 60] } }));
  entry.raw_receipt_files = [keepaFile, pageFile];
  const window = day => readSelectionEvidence(entry, savedForm, dir, day, null, store).keepaHistory.get(asin).window_90d;
  for (const [tool, day, nextDay] of [['asin_list', '2026-11-27', '2026-11-28'],
    ['sellersprite_mcp_receipt', '2026-11-28', '2026-11-29']]) {
    store.recordHistoricalAttempt({ account_scope: 'offline', provider: 'sellersprite', tool_name: tool,
      observation_cutoff_date: day, params: { dataMode: 'NEAR_30_DAYS' }, raw_artifact_path: pageFile, payload_sha256: sha256Hex(bytes) });
    assert.equal(window(day).through, day);
    assert.equal(window(nextDay).through, '2026-11-24');
  }
});

test('visually uncertain peers contribute only to the upper comparable demand bound at the observed cutoff', t => {
  const { entry, readProof } = trial(t, [
    { asin: 'B0SYNPEER1', price: 40, monthlySales: 90 }, { asin: 'B0SYNPEER2', price: 40, monthlySales: 60 },
  ]);
  const packet = entry.selection_evidence.spec_matches[1];
  Object.assign(packet.receipt.result.output, { verdict: 'unknown', comparable_for_q31: 'unknown' });
  packet.receipt_sha256 = sha256Hex(canonicalJson(packet.receipt));
  const proof = readProof('2026-12-03');
  assert.deepEqual(proof.demand.value_range, [90, 150]);
  assert.equal(proof.demand.period, '2026-11-04/2026-12-03');
  assert.ok(proof.peers.uncertain.has('B0SYNPEER2'));
});

test('bound exact bids keep their common observation period and nested exact range; SIF signals enforce a month', t => {
  const { entry, addReceipt, readProof } = trial(t);
  const main = entry.selection_evidence.main_purchase_entry;
  main.input.reverse_receipts[0].dataMonth = '202610';
  signMain(main);
  const bids = readProof().bids;
  assert.ok(bids.entries.every(row => row.volume?.period === '202610' && row.volume.value > 0));
  delete main.input.reverse_receipts[0].dataMonth;
  const reverseRef = 'reverse-monthly.json';
  main.input.reverse_receipts[0].receipt_ref = reverseRef;
  signMain(main, { evidence_refs: [reverseRef] });
  addReceipt(reverseRef, { data: { dataMonth: '202611',
    items: main.input.reverse_receipts[0].terms.map(t => ({ query: t.query, searchVolume: t.monthly_searches })) } });
  assert.equal(readProof().bids.volume_period, '202611');
  const plan = extractSifThreeTierBidPlan({ queries: [
    { query: 'synthetic box', ss_row: { ppc: { exact: { min: 0.4, value: 0.6, max: 0.9 } } } },
    { query: 'synthetic broad', ss_row: { bid: { value: 3 } } },
  ] });
  const exact = plan.entries[0].sellersprite;
  assert.deepEqual([exact.low, exact.value, exact.high], [0.4, 0.6, 0.9]);
  assert.equal(plan.entries[1].sellersprite, null);
  assert.equal(validateSifCall('market_get_asin_keyword_signals', { time_type: 'lately', time_value: '7' }).valid, false);
  assert.equal(validateSifCall('market_get_asin_keyword_signals', { time_type: 'lately', time_value: '30' }).valid, true);
  assert.equal(validateSifCall('market_assess_keyword_promotion', { keywords: ['synthetic box'] }).valid, true);
});

test('only owner-confirmed sample measurements override a catalog package and retain the official referral rate', async t => {
  const { entry, run } = pricedTrial(t, [{ asin: 'B0SYNPEER1', price: 49.99, monthlySales: 100 }]);
  const pkg = { length_in: 20, width_in: 13, height_in: 8, unit_weight_lb: 4.2 };
  entry.quotes_1688[0].pkg = pkg;
  entry.quotes_1688[0].pkg_confirmed_by_factory = true;
  Object.assign(entry.scenario_builders[0], { package_source: 'factory_quote', referral_fraction: 0.08 });
  const automatic = (await run()).batch.candidates[0].economics.scenarios[0];
  assert.equal(automatic.package_source, 'sp_api_catalog');
  assert.notDeepEqual(automatic.cost_ledger.pkg, pkg);
  Object.assign(entry.quotes_1688[0], { manual_owner_entry: true, package_confirmation_source: 'owner_confirmed' });
  const card = (await run()).batch.candidates[0];
  const [scenario] = card.economics.scenarios;
  assert.equal(scenario.package_source, 'owner_confirmed_sample');
  assert.equal(scenario.cost_ledger.fee_context.package_ref, 'owner-confirmed-sample-pkg');
  assert.deepEqual(scenario.cost_ledger.pkg, pkg);
  assert.equal(scenario.cost_ledger.lines.find(row => row.id === 'fulfillment').amount_usd.toFixed(2), '15.39');
  assert.equal(scenario.cost_ledger.referral_terms.referral_fraction, 0.15);
});

test('seasonal cards build both operating periods from observed prices and quotes', async t => {
  const { entry, run } = pricedTrial(t, [{ asin: 'B0SYNPEER1', price: 49.99, monthlySales: 100 }]);
  entry.candidate.product_seasonality = 'seasonal';
  entry.paired_seasonal = { off_peak_scenarios: [{ price_usd: 999 }] };
  const card = (await run()).batch.candidates[0];
  assert.equal(card.product_seasonality, 'seasonal');
  assert.deepEqual(card.economics.operating_periods.map(period => period.id), ['off_peak', 'peak']);
  for (const period of card.economics.operating_periods) {
    assert.deepEqual(period.scenarios.map(scenario => scenario.price_anchor.value), [49.99]);
  }
});

test('Amazon evidence locks material and fee flags on the same spec before the first 1688 quote', async t => {
  const { entry, run, savedForm, store, dir, readProof } = trial(t, [
    { asin: 'B0SYNPEER1', price: 49.99, monthlySales: 150 },
    { asin: 'B0SYNPEER2', price: 49.99, monthlySales: 100 },
    { asin: 'B0SYNPEER3', price: 49.99, monthlySales: 80 },
  ], ['B0SYNPEER3'], 49.99);
  const match = entry.selection_evidence.spec_matches[1];
  Object.assign(match.receipt.result.output, { contains_magnet: 'yes', fba_rate_card_family: 'shoes' });
  match.receipt_sha256 = sha256Hex(canonicalJson(match.receipt));
  const catalog = entry.sp_api_calibration_inputs.catalogItemRaw;
  catalog.attributes = { material: [{ marketplace_id: 'ATVPDKIKX0DER', value: 'Bamboo' }] };
  writeFileSync(join(dir, savedForm.form_id + '-catalogItemRaw.json'), JSON.stringify(catalog));
  const proof = readProof();
  assert.equal(proof.contains_magnet, true);
  assert.equal(proof.contains_wood_or_bamboo, true);
  assert.equal(proof.wood_or_magnet_status, 'verified_true');
  assert.equal(proof.fba_rate_card_family, 'shoes');
  assert.equal(proof.is_shoes, true);
  assert.notEqual(proof.is_apparel, true);
  await run();
  const saved = store.getCandidateForm(savedForm.form_id);
  assert.equal(saved.spec_version, savedForm.spec_version);
  assert.equal(saved.contains_wood_or_bamboo, 1);
  assert.equal(saved.contains_magnet, 1);
  assert.equal(store.getQuotesForForm(saved.form_id).length, 0);
});

test('SP-API calibration charges standard fulfillment and shoe returns for shoes', async t => {
  const { entry, run, dir } = pricedTrial(t, [{ asin: 'B0SYNPEER1', price: 49.99, monthlySales: 150 }]);
  const category = entry.raw_receipt_files.find(file => file.startsWith('category-demand-'));
  writeFileSync(join(dir, category), JSON.stringify({ nodePath: '111111', ratioComparison: { returnRatio: 4 } }));
  const match = entry.selection_evidence.spec_matches[0];
  const ledgerFor = async family => {
    match.receipt.result.output.fba_rate_card_family = family;
    match.receipt_sha256 = sha256Hex(canonicalJson(match.receipt));
    const [scenario] = (await run()).batch.candidates[0].economics.scenarios;
    assert.equal(scenario.package_source, 'sp_api_catalog');
    return scenario.cost_ledger;
  };
  const standard = await ledgerFor('standard');
  const shoes = await ledgerFor('shoes');
  const fee = (ledger, id) => ledger.lines.find(line => line.id === id);
  assert.equal(shoes.is_shoes, true);
  assert.notEqual(shoes.is_apparel, true);
  assert.equal(fee(shoes, 'fulfillment').amount_usd, fee(standard, 'fulfillment').amount_usd);
  assert.equal(fee(shoes, 'returns_processing').fee_basis.is_apparel_or_shoes, true);
  assert.equal(shoes.return_threshold, null);
  const returns = fee(shoes, 'returns_processing');
  assert.ok(returns.amount_usd > 0);
  assert.ok(Math.abs(returns.amount_usd - shoes.physical_return_fraction * returns.per_return_fee_usd) < 1e-6);
});

test('each price uses the evidenced Kaiqi product tariff plus Bond without assuming stacking', async t => {
  const peers = [{ asin: 'B0SYNPEER1', price: 50, monthlySales: 100 }, { asin: 'B0SYNPEER2', price: 30, monthlySales: 90 }];
  for (const [physicalSpec, surcharge, uncertainStack = false, inspectedClasses] of [
    [{ material: 'aluminum_alloy', contains_magnet: true }, 1, true],
    [{ material: 'solid_olivewood', contains_wood_or_bamboo: true }, 1],
    [{ contains_wood_or_bamboo: true, contains_magnet: true }, 1, true],
    [{ material: 'stainless_steel', contains_wood_or_bamboo: false, contains_magnet: false }, 1],
    [{ material: 'textile' }, 1],
    [{ material: 'textile', kaiqi_product_classes: ['us_bedding'] }, 0.5],
    [{ material: 'ABS' }, 0],
    [{ material: 'waterproof_pleather_tech_fabric' }, 1, false, ['textile']],
    [{ contains_wood_or_bamboo: true }, 1, true, ['steel_or_aluminum']],
  ]) {
    const { entry, run, savedForm, dir } = pricedTrial(t, peers);
    if (inspectedClasses) {
      entry.quotes_1688[0] = bindQuoteEvidence(entry.quotes_1688[0], savedForm, { baseDir: dir, kaiqiClasses: inspectedClasses });
    }
    entry.form.physical_spec = { ...physicalSpec };
    if (physicalSpec.kaiqi_product_classes) {
      // The investigator can add a more specific tariff after the form has been saved.
      entry.physical_spec = { ...physicalSpec };
      delete entry.form.physical_spec.kaiqi_product_classes;
    }
    const scenarios = (await run()).batch.candidates[0].economics.scenarios;
    assert.equal(scenarios.length, 2);
    for (const { cost_ledger } of scenarios) {
      const freight = cost_ledger.lines.find(line => line.id === 'headhaul');
      assert.equal(cost_ledger.headhaul.surcharge_cny_per_kg, surcharge, JSON.stringify(physicalSpec));
      assert.equal(cost_ledger.headhaul.bond_cny_per_kg, 1);
      assert.equal(freight.components.includes('wood_surcharge'), Boolean(physicalSpec.contains_wood_or_bamboo));
      assert.equal(cost_ledger.assumptions.some(line => line.includes('叠加')), uncertainStack);
    }
  }
});

test('a verified category referral rule prices every peer using the single rate or its applicable tier', async t => {
  const peers = [{ asin: 'B0SYNPEER1', price: 50, monthlySales: 100 }, { asin: 'B0SYNPEER2', price: 30, monthlySales: 90 }];
  const { entry, addReceipt, run, dir } = pricedTrial(t, peers);
  entry.fee_category = 'Consumer Electronics';
  const estimate = (price, rate) => makeSpApiFeesEstimate({ asin: peers[0].asin, priceUsd: price, referralUsd: price * rate, fbaUsd: 4 });
  function setEstimate(fees) {
    entry.sp_api_calibration_inputs.feesEstimateRaw = fees;
    const file = entry.raw_receipt_files.find(name => name.endsWith('-feesEstimateRaw.json'));
    writeFileSync(join(dir, file), JSON.stringify(fees));
  }
  for (const [fees, expectedLow] of [
    [estimate(50, 0.08), 0.08],
    [{ FeesEstimateResultList: [estimate(50, 0.08).FeesEstimateResult, estimate(30, 0.12).FeesEstimateResult] }, 0.12],
  ]) {
    setEstimate(fees);
    const card = (await run()).batch.candidates[0];
    assert.equal(card.sp_api_calibration.fee_calibration_status, 'verified');
    assert.deepEqual(card.economics.scenarios.map(({ cost_ledger }) => [cost_ledger.price_usd, cost_ledger.referral_terms.referral_fraction]),
      [[30, expectedLow], [50, 0.08]]);
    for (const scenario of card.economics.scenarios) {
      const referral = scenario.cost_ledger.lines.find(row => row.id === 'referral');
      assert.equal(scenario.calculation.lines.find(row => row.id === 'referral').amount_usd, referral.amount_usd);
      assert.equal(scenario.margin.value, scenario.calculation.margin);
    }
  }
  // At the reference price, the first $30 costs 5% and the remaining $20 costs 12.5% ($4 in total).
  // At $30, the same published schedule charges only the first tier.
  delete entry.fee_category;
  delete entry.sp_api_calibration_inputs.catalogItemRaw.productTypes;
  setEstimate(estimate(50, 0.08));
  const name = 'verified-category-rate.json';
  const rule = { fee_category: 'Everything Else', comparable_asin: peers[0].asin, sp_api_verified: true,
    official_source_url: 'https://sell.amazon.com/pricing', effective_from: '2027-02-01',
    referral_schedule: { type: 'tiered', tiers: [{ up_to_usd: 30, rate: 0.05 }, { up_to_usd: null, rate: 0.125 }] } };
  addReceipt(name, { ok: true, command: 'rate-lookup', mode: 'verified_rule_registered', rule });
  assert.deepEqual((await run()).batch.candidates[0].economics.scenarios.map(({ cost_ledger }) => cost_ledger.referral_terms.referral_fraction),
    [0.05, 0.08]);
  entry.raw_receipt_files.pop();
  setEstimate({ FeesEstimateResultList: [estimate(50, 0.16).FeesEstimateResult, estimate(20, 0.20).FeesEstimateResult] });
  const unmatched = (await run()).batch.candidates[0].economics.scenarios.find(scenario => scenario.cost_ledger.price_usd === 30);
  assert.equal(unmatched.cost_ledger.lines.find(row => row.id === 'referral').status, 'pending');
  assert.equal(unmatched.margin.value, null);
});

test('Q31 requires the unfiltered leaf in both the captured request and its native request ledger', async t => {
  for (const filter of [{ launchDateStart: '2026-09-01' }, { maxPrice: 50 }, { includeKeywords: ['organizer'] },
    { filters: { ratingMin: 4, reviewsMax: 50 } }]) {
    for (const native of [false, true]) {
      const { entry, store, run } = trial(t);
      const { items, page, ...query } = entry.q31_page;
      Object.assign(query, filter);
      if (native) {
        const response = { items, page };
        entry.q31_page = { structuredContent: { data: response } };
        const attempt = store.reserveRequestAttempt({ account_scope: 'test-filter', provider: 'sellersprite',
          tool_name: 'asin_list', observation_cutoff_date: '2026-11-28', params: query });
        store.markAttemptInFlight(attempt.attempt_id);
        store.completeAttempt(attempt.attempt_id, { payload: response });
      } else {
        Object.assign(entry.q31_page, filter);
      }
      const checks = (await run()).batch.candidates[0].selection_checks;
      assert.deepEqual([checks.q31_leaf_page, checks.complete_leaf_count], [false, null], JSON.stringify(filter));
    }
  }
});

test('truncation on an earlier page and unknown sales on a surviving family each leave demand incomplete', () => {
  const pages = [
    { page: { cursor: 0, nextCursor: 2, hasMore: true }, items: [{ asin: 'A', monthlySales: 12 }, { asin: 'B', monthlySales: 0 }] },
    { page: { cursor: 2, hasMore: false }, items: [{ asin: 'C', monthlySales: 0 }] },
  ];
  const metric = (records, excluded = []) => buildVerifiedComparableDemandMetric({ sort: 'monthly_sales_desc', pages: records, excluded_asins: excluded });
  assert.equal(metric(pages).value, 12);
  for (const change of [
    records => { records[0].page.truncated = true; },
    records => { records[1].items[0].monthlySales = null; },
  ]) {
    const records = structuredClone(pages);
    change(records);
    const demand = metric(records);
    assert.deepEqual([demand.value, demand.supported, demand.coverage_supported, demand.observed_partial_floor_units], [null, false, false, 12]);
  }
  pages[1].items[0].monthlySales = null;
  assert.equal(metric(pages, ['C']).value, 12);
});

test('routine coupons preserve the list-price FBA tier and redemption fee through assembly and scoring', async t => {
  for (const source of ['peer', 'recipe']) {
    const terms = { list_price_usd: 52, ongoing_coupon_usd: 4 };
    const peer = { asin: 'B0SYNPEER1', price: 48, monthlySales: 100, ...(source === 'peer' ? terms : {}) };
    const { entry, run } = pricedTrial(t, [peer]);
    if (source === 'recipe') Object.assign(entry.scenario_builders[0], terms, { package_source: 'factory_quote' });
    const { batch, scored } = await run();
    const [sc] = batch.candidates[0].economics.scenarios;
    if (source === 'recipe') {
      assert.notEqual(sc.cost_ledger.list_price_usd, terms.list_price_usd);
      assert.notEqual(sc.cost_ledger.ongoing_coupon_usd, terms.ongoing_coupon_usd);
      assert.equal(sc.price_anchor.value, peer.price);
      assert.ok(Number.isFinite(sc.calculation.margin));
      continue;
    }
    for (const record of [sc, sc.cost_ledger]) {
      assert.equal(record.list_price_usd, 52, source);
      assert.equal(record.ongoing_coupon_usd, 4, source);
    }
    assert.equal(sc.price_anchor.value, 48);
    for (const lines of [sc.cost_ledger.lines, scored.candidates[0].diagnostics.economics.scenarios[0].input.calculation.lines]) {
      assert.equal(lines.find(row => row.id === 'fulfillment').amount_usd.toFixed(2), '7.67');
      assert.equal(lines.find(row => row.id === 'other_applicable').amount_usd, 1.25);
    }
    entry.demand_pages.pages[0].items[0].coupon_campaign_units = 50;
    const updated = (await run()).batch.candidates[0].economics.scenarios[0].cost_ledger;
    assert.equal(updated.coupon_campaign_units, 50);
    assert.equal(updated.lines.find(row => row.id === 'other_applicable').amount_usd, 1.30);
  }
});

for (const example of [
  { name: 'mixed coupon endpoint', plain: 49.01, list: 54, coupon: 1, prime: 0, cliffList: 50.01, marginPct: '28.26' },
  { name: 'Prime plus coupon breakpoint', plain: 49.99, list: 55.99, coupon: 2, prime: 1, cliffList: 53.01, marginPct: '29.33' },
]) {
  test(`${example.name} includes redemption fees in the scored margin interval`, async t => {
    const { plain, list, coupon, prime, cliffList, marginPct } = example;
    const peers = [
      { asin: 'B0SYNPEER1', price: plain, monthlySales: 140 },
      { asin: 'B0SYNPEER2', price: list - coupon - prime, list_price_usd: list, monthlySales: 140,
        ongoing_coupon_usd: coupon, prime_exclusive_discount_usd: prime },
    ];
    const { entry, dir, run } = pricedTrial(t, peers, [], 110.56);
    entry.fee_category = 'Home and Kitchen';
    entry.quotes_1688[0].pkg_confirmed_by_factory = true;
    const category = entry.raw_receipt_files.find(name => name.startsWith('category-demand-'));
    writeFileSync(join(dir, category), JSON.stringify({ nodePath: '111111', ratioComparison: { returnRatio: 5 } }));
    const { batch, scored } = await run();
    const cliff = batch.candidates[0].economics.scenarios.find(row => row.list_price_usd === cliffList);
    assert.ok(cliff, `expected the $${cliffList} list-price scenario`);
    const payable = cliffList - coupon - prime;
    assert.equal(cliff.price_anchor.value, payable);
    assert.equal(cliff.ongoing_coupon_usd, coupon);
    assert.equal(cliff.prime_exclusive_discount_usd ?? 0, prime);
    assert.equal(cliff.cost_ledger.lines.find(line => line.id === 'other_applicable').amount_usd,
      Number((0.05 + payable * 0.025).toFixed(6)));
    assert.equal((cliff.margin.value * 100).toFixed(2), marginPct);
    const evaluated = scored.candidates[0].diagnostics.economics.scenarios.find(row => row.id === cliff.id);
    assert.equal(evaluated.coherence_supported, true);
    assert.equal((evaluated.margin.value * 100).toFixed(2), marginPct);
    assert.equal(evaluated.margin_eligible, false);
    assert.equal(scored.candidates[0].qualification.counts_toward_target, false);
  });
}

test('seasonal scoring retains fixed and percentage coupons at the same list and payable prices', async t => {
  const { entry, run } = pricedTrial(t, [
    { asin: 'B0SYNPEER1', price: 43.01, list_price_usd: 48, ongoing_coupon_usd: 4.99, monthlySales: 140 },
    { asin: 'B0SYNPEER2', price: 46.81, list_price_usd: 52, ongoing_coupon_pct: 0.0999, monthlySales: 140 },
  ]);
  entry.candidate.product_seasonality = 'seasonal';
  const { batch } = await run();
  for (const period of batch.candidates[0].economics.operating_periods) {
    const pair = period.scenarios.filter(row => row.price_anchor.value === 45.01 && row.list_price_usd === 50);
    assert.equal(new Set(pair.map(row => row.id)).size, 2);
    assert.deepEqual(pair.map(row => row.ongoing_coupon_usd ?? row.ongoing_coupon_pct).sort(), [0.0999, 4.99]);
  }
});

test('lower and upper scenario margins derive from both surviving peers even when only the high-priced recipe is supplied', async t => {
  const high = { asin: 'B0SYNPEER1', price: 49.99, monthlySales: 100 };
  const low = { asin: 'B0SYNPEER2', price: 29.99, monthlySales: 90 };
  const { entry, run } = pricedTrial(t, [high, low]);
  for (const recipes of [[entry.scenario_builders[0]], [], [{ id: 'invented', price_usd: 95, quote_id: 'complete-kit' }]]) {
    entry.scenario_builders = recipes;
    const { batch, scored } = await run();
    assert.equal(batch.candidates[0].selection_checks.price_band, true);
    const scenarios = batch.candidates[0].economics.scenarios;
    assert.deepEqual(scenarios.map(row => row.price_anchor.value).sort((a, b) => a - b), [29.99, 49.99]);
    const margins = scored.candidates[0].diagnostics.economics.margin_range;
    assert.ok(margins[0] < 0.30 && margins[1] > 0.30);
    assert.equal(scored.candidates[0].qualification.counts_toward_target, false);
  }
});

test('official assembly selects comparable ASINs from the full visual cohort and resolves mixed Batch lines by custom_id', async t => {
  const rows = Array.from({ length: 17 }, (_, i) => ({
    asin: i === 0 ? 'B0SYNPEER1' : 'B0SYNT' + String(i).padStart(4, '0'), price: 40, monthlySales: 200 - i,
  }));
  const excluded = rows.slice(1, -1).map(row => row.asin);
  const { entry, run } = trial(t, rows, excluded);
  const proof = entry.selection_evidence;
  const [first, last] = proof.spec_matches;
  const manifest = { task: 'spec-matcher', items: [{ custom_id: 'fresh', input: last.input }, { custom_id: 'cached', input: first.input }] };
  const receipt = { reused_workflow_lines: { cached: { reused_from_ledger: true, usage_cost_micros: 0,
    workflow_request_id: first.receipt.receipt.logical_request_id, workflow_result: first.receipt.result } },
    reconciliation: { items: [{ custom_id: 'fresh', usable: true, workflow_request_id: last.receipt.receipt.logical_request_id,
      workflow_result: last.receipt.result }] } };
  proof.spec_matches = ['fresh', 'cached'].map(custom_id => ({ manifest, receipt, custom_id,
    receipt_sha256: sha256Hex(canonicalJson(receipt)) }));
  const result = await run();
  const card = result.batch.candidates[0];
  assert.equal(card.selection_checks.visual_peers, true);
  assert.equal(card.selection_checks.price_band, true);
  assert.equal(card.metrics.purchase_demand_scale.value, 384);
  assert.equal(card.price_band_analysis.input_count, 2);
  receipt.reused_workflow_lines.cached.workflow_request_id = receipt.reconciliation.items[0].workflow_request_id;
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, false);
  receipt.reused_workflow_lines.cached.workflow_request_id = first.receipt.receipt.logical_request_id;
  proof.stage1_sheets.pop();
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, false);
});

test('Q31 keeps the whole leaf Top 100 when comparable search legitimately stops below ten units per month', async t => {
  const { entry, run } = trial(t);
  const last = entry.demand_pages.pages.at(-1);
  last.items[0].monthlySales = 9;
  last.page.hasMore = true;
  const complete = (await run()).batch.candidates[0];
  assert.equal(complete.selection_checks.pagination, true);
  assert.equal(complete.selection_checks.q31_leaf_page, true);
  entry.q31_page.items.pop();
  const skipped = (await run()).batch.candidates[0];
  assert.equal(skipped.selection_checks.q31_leaf_page, false);
  assert.equal(skipped.newcomer_cohort.query_complete, true);
});

test('an unrelated BSR row contributes only to category coverage, never the substitute median', async t => {
  const { entry, run } = trial(t, [{ asin: 'B0SYNPEER1', price: 40, monthlySales: 175, availableDate: '2026-10-01' }]);
  entry.q31_page.items[0].bsr = 10;
  const extra = { ...entry.q31_page.items[0], asin: 'B0SYNQ3101', units: 80, bsr: 20, subcategories: [{ code: '111111', rank: 2 }] };
  entry.q31_page.items.push(extra);
  entry.candidate.newcomer_cohort.members = [{ asin: extra.asin, comparability_verdict: 'excluded_different_task', units_30d: { value: 9999 } }];
  const { batch } = await run();
  const card = batch.candidates[0];
  assert.equal(card.selection_checks.q31_leaf_page, true);
  assert.equal(card.selection_checks.complete_leaf_count, 2);
  const cohort = card.newcomer_cohort;
  assert.deepEqual(cohort.members.map(row => [row.asin, row.comparability_verdict, row.units_30d.value]), [
    ['B0SYNPEER1', 'comparable', 175],
  ]);
  assert.deepEqual(cohort.market_reference.families.map(row => row.units_30d.value), [175]);
  entry.q31_page.items.reverse();
  const reversed = (await run()).batch.candidates[0];
  assert.equal(reversed.selection_checks.q31_leaf_page, false);
  assert.equal(reversed.newcomer_cohort.query_complete, true);
});

test('representative sales are estimated once per comparable family, even if multiple colors appear', async t => {
  const { entry, run } = pricedTrial(t, [{ asin: 'B0SYNPEER1', parent: 'B0SYNPAR01',
    price: 49.99, monthlySales: 100, monthlySalesScope: 'representative_variant' }]);
  const { batch, scored } = await run();
  const card = batch.candidates[0];
  assert.equal(card.selection_checks.pagination, true);
  assert.equal(card.metrics.purchase_demand_scale.value, 100);
  assert.equal(card.metrics.purchase_demand_scale.estimated_family_count, 1);
  assert.equal(card.newcomer_cohort.grain, 'family_representative');
  assert.equal(card.metrics.purchase_demand_scale.supported, true);
  assert.equal((scored.candidates[0].items ?? scored.candidates[0].operating_periods[0].items)
    .find(item => item.id === 'purchase_demand_scale').status, 'scored');
  assert.equal(card.screening.reference_price_usd.value, 49.99);
  assert.ok(scored.candidates[0].diagnostics.economics.margin_range[0] > 0);

  // Pure comparable variants (all 2 variations observed & comparable) + trailing null-after-0 row + full small leaf (<100 items, hasMore: false)
  const { entry: pureEntry, run: runPure } = pricedTrial(t, [
    { asin: 'B0SYNPEER1', parent: 'B0SYNPAR02', variations: 2, price: 49.99, monthlySales: 120, monthlySalesScope: 'representative_variant' },
    { asin: 'B0SYNPEER2', parent: 'B0SYNPAR02', variations: 2, price: 49.99, monthlySales: 120, monthlySalesScope: 'representative_variant' },
    { asin: 'B0SYNZERO1', parent: 'B0SYNZERO1', variations: 1, price: 49.99, monthlySales: 0, monthlySalesScope: 'representative_variant' },
    { asin: 'B0SYNNULL1', parent: 'B0SYNNULL1', variations: 1, price: 49.99, monthlySales: null, monthlySalesScope: 'representative_variant' },
  ], ['B0SYNNULL1', 'B0SYNZERO1']);
  pureEntry.q31_page.page = { cursor: 0, size: 100, hasMore: false, truncated: false };
  const pureRes = await runPure();
  assert.equal(pureRes.batch.candidates[0].selection_checks.pagination, true);
  assert.equal(pureRes.batch.candidates[0].selection_checks.q31_leaf_page, true);
  assert.equal(pureRes.batch.candidates[0].selection_checks.complete_leaf_count, 3);
  assert.equal(pureRes.batch.candidates[0].metrics.purchase_demand_scale.value, 120);

  const mixed = pricedTrial(t, [
    { asin: 'B0SYNPEER1', parent: 'B0SYNPAR01', price: 49.99, monthlySales: 151, monthlySalesScope: 'representative_variant' },
    { asin: 'B0SYNPEER2', parent: 'B0SYNPAR01', price: 49.99, monthlySales: 150 },
    { asin: 'B0SYNPEER3', parent: 'B0SYNPAR02', price: 49.99, monthlySales: 60, monthlySalesScope: 'representative_variant' },
  ]);
  const resolved = (await mixed.run()).batch.candidates[0];
  assert.equal(resolved.metrics.purchase_demand_scale.value, 210);
  assert.equal(resolved.metrics.purchase_demand_scale.estimated_family_count, 1);
  assert.deepEqual(resolved.newcomer_cohort.market_reference.families.map(row => row.units_30d.value), [150, 60]);

  entry.demand_pages.pages[0].page.hasMore = true;
  assert.equal((await run()).batch.candidates[0].selection_checks.pagination, false);
});

test('all-young pricing uses the retained ASIN and its real observed history even before its ninetieth day', async t => {
  const { entry, run, dir } = trial(t);
  const peer = entry.demand_pages.pages[0].items[0];
  peer.availableDate = '2026-11-12';
  const file = entry.raw_receipt_files.find(name => name.startsWith('keepa-'));
  writeFileSync(join(dir, file), JSON.stringify(makeDatedKeepaReceipt({
    asin: peer.asin, priceUsd: peer.price, startDate: peer.availableDate, days: 17,
  })));
  const young = (await run()).batch.candidates[0];
  assert.equal(young.price_band_analysis.all_under_90d_blue_ocean, true);
  assert.equal(young.selection_checks.price_band, true);
  entry.raw_receipt_files = entry.raw_receipt_files.filter(name => name !== file);
  assert.equal((await run()).batch.candidates[0].selection_checks.price_band, false);
});

test('native multi-sheet Luna input preserves tile order across two raw pages and a final short sheet', async t => {
  const rows = Array.from({ length: 17 }, (_, i) => ({ asin: i ? 'B0SYNT' + String(i).padStart(4, '0') : 'B0SYNPEER1',
    monthlySales: 100 - i, price: 40 }));
  const { entry, run } = trial(t, rows, rows.slice(1).map(row => row.asin));
  const packets = entry.selection_evidence.stage1_sheets;
  const target = packets[0].input.target_spec;
  assert.deepEqual(packets.map(packet => packet.input.listings.length), [16, 1]);
  const input = { target_spec: target, listings: packets.flatMap(packet => packet.input.listings) };
  const sheet_images = [TINY_PNG_DATA_URI, TINY_PNG_DATA_URI];
  const requests = buildStage1DecisionsRequests({ candidates: input.listings, targetSpec: target, contactSheetDataUrls: sheet_images });
  const items = packets.flatMap((packet, idx) => packet.receipt.triage.items.map(row => ({ ...row, sheet_index: idx + 1 })));
  const receipt = { status: 'ready', content_status: 'usable', triage: { items }, receipts: requests.map(request => ({
    status: 'completed', content_status: 'usable', logical_request_id: workflowLogicalRequestId('luna-triage', input, request),
  })) };
  entry.selection_evidence.stage1_sheets = [{ input, receipt, sheet_images, receipt_sha256: sha256Hex(canonicalJson(receipt)) }];
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, true);
  receipt.triage.items.at(-1).sheet_index = 1;
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, false);
  receipt.triage.items.at(-1).sheet_index = 2;
  const firstImage = Buffer.from(sheet_images[0].split(',')[1], 'base64');
  const oldFirstSheetKey = sha256Hex(canonicalJson(['openai-default', input.listings, target, sha256Hex(firstImage), 'high', {}]));
  receipt.receipts.forEach((line, i) => { line.logical_request_id = 'cli-triage-' + oldFirstSheetKey + '-chunk-' + (i + 1); });
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, false);
});

test('a missing purchase selector blocks bid and demand even with prefabricated metrics and a complete visual and Keepa packet', async t => {
  const { entry, run } = trial(t);
  delete entry.selection_evidence.main_purchase_entry;
  const result = await run();
  const card = result.batch.candidates[0];
  assert.equal(card.selection_checks.main_entry, false);
  assert.equal(card.selection_hold, 'pending_evidence');
  const panel = result.scored.candidates[0];
  for (const id of ['purchase_demand_scale', 'relevant_purchase_entry_bid']) {
    assert.equal((panel.items ?? panel.operating_periods[0].items).find(item => item.id === id).status, 'needs_evidence');
  }
});

test('a missing reference value is derived from the surviving ASIN and an unverified scenario leaves that price intact', async t => {
  const { entry, run } = trial(t);
  entry.candidate.screening.reference_price_usd = { target_variant_asin: 'B0SYNPEER1' };
  entry.scenario_builders = [{ id: 'pending-factory', quote_id: 'awaiting-quote', target_variant_asin: 'B0SYNPEER1' }];
  const card = (await run()).batch.candidates[0];
  assert.equal(card.screening.reference_price_usd.value, 40);
  assert.equal(card.selection_checks.price_band, true);
  assert.ok((card.economics?.scenarios ?? []).every(row => row.id !== 'pending-factory'));
  assert.ok((card.economics?.scenarios ?? []).every(row => row.margin?.value == null));
  assert.equal(card.selection_hold, 'pending_evidence');
});

test('formal assembly rejects a visually excluded ASIN used by a scenario including stress cases', async t => {
  const other = 'B0SYNOTH01';
  const { entry, run } = trial(t, [{ asin: 'B0SYNPEER1', price: 40, monthlySales: 100 }, { asin: other, price: 52, monthlySales: 70 }], [other]);
  const scenario = structuredClone(entry.candidate.economics.scenarios[0]);
  entry.candidate.economics.stress_scenarios = [{ ...scenario, id: 'mismatch', price_anchor: { value: 52, target_variant_asin: other } }];
  await assert.rejects(run, /visually excluded.*B0SYNOTH01/i);
});

test('formal assembly can reject an evidenced low regular price before paid steps, independently of seasonality', async t => {
  const { dir, store } = workspace(t);
  const asin = 'B0SYNFLO01';
  const rawFile = 'curve.json';
  const detailFile = 'detail.json';
  const prices = [...Array(4).fill(19), ...Array(41).fill(20), 22, ...Array(24).fill(25), ...Array(20).fill(33)];
  const raw = makeDatedKeepaReceipt({ asin, startDate: '2026-08-31', prices });
  writeFileSync(join(dir, detailFile), JSON.stringify({ items: [{ asin, price: 33, fulfillment: 'FBA' }] }));
  const candidate = { id: 'form-synthetic-price', form: 'Synthetic kit', target_child_asin: asin,
    evidence: [rawFile], screening: { strong_date_dependency: { value: true, unit: 'boolean', evidence: [rawFile] } } };
  const reference = { value: 20, unit: 'USD', target_variant_asin: asin, matched_spec: true,
    fulfillment_channel: 'FBA', sales_history_supported: true, supported_price_range: [19, 21], evidence: [rawFile] };
  async function replay(curve = raw, overrides = {}) {
    writeFileSync(join(dir, rawFile), JSON.stringify(curve));
    const source = structuredClone(candidate);
    source.screening.reference_price_usd = { ...reference, ...overrides };
    const entry = { candidate: source, raw_receipt_files: [rawFile, detailFile] };
    const result = await assembleAndCommitLiveBatch({ store, profile, specBaseDir: dir,
      spec: { as_of_date: '2026-11-28', candidates: [entry] } });
    return { card: result.batch.candidates[0], score: result.scored.candidates[0] };
  }
  const { card, score } = await replay();
  assert.equal(score.effective_disposition, 'hard_excluded');
  assert.equal(score.screening.conditions.find(row => row.id === 'reference_price').status, 'fail');
  assert.equal(score.screening.conditions.find(row => row.id === 'strong_date_dependency').status, 'fail');
  assert.equal(card.screening.reference_price_usd.value, 20);
  assert.equal(card.selection_checks.price_band, false);
  assert.equal(card.selection_checks.price_floor_keepa.upper_bound_usd, 21);
  const arithmeticMedian = await replay(raw, { value: 21 });
  assert.equal(arithmeticMedian.card.screening.reference_price_usd.value, 21);
  assert.equal(arithmeticMedian.score.effective_disposition, 'hard_excluded');
  const withinObservedInterval = await replay(raw, { supported_price_range: [19.5, 21.5] });
  assert.equal(withinObservedInterval.score.effective_disposition, 'hard_excluded');
  assert.equal(withinObservedInterval.card.selection_checks.price_floor_keepa.upper_bound_usd, 21.5);
  const belowFloor = makeDatedKeepaReceipt({ asin, startDate: '2026-08-31',
    prices: [...Array(30).fill(19), ...Array(40).fill(23), ...Array(20).fill(25)] });
  const observed = await replay(belowFloor, { value: 25, supported_price_range: [19, 25] });
  assert.equal(observed.card.screening.reference_price_usd.value, 25);
  assert.equal(observed.score.effective_disposition, 'hard_excluded');
  const undated = structuredClone(raw);
  delete undated.keepa_trend.ts;
  for (const [curve, override] of [
    [{ ...raw, asin: 'B0SYNOTH01' }, {}], [undated, {}],
    [raw, { supported_price_range: [19, 29.99] }], [raw, { supported_price_range: [19, 20.25] }],
    [raw, { value_range: [19, 33] }], [raw, { supported_price_range: [19, 20] }],
    [raw, { supported_price_range: [21, 19] }], [raw, { value: 19 }],
    [makeDatedKeepaReceipt({ asin, startDate: '2026-08-31', prices: [...Array(1).fill(20), ...Array(89).fill(33)] }), {}],
    [makeDatedKeepaReceipt({ asin, startDate: '2026-08-31', priceUsd: 33 }), { value: 33, supported_price_range: [33, 33] }],
  ]) {
    const held = await replay(curve, override);
    assert.equal(held.score.screening.conditions.find(row => row.id === 'reference_price').status, 'pending');
    assert.equal(held.card.selection_checks.price_floor_keepa, undefined);
    assert.equal(held.score.qualification.counts_toward_target, false);
  }
});

test('verified mixed regular prices advance only qualifying offers and preserve low-price risk', async t => {
  for (const targetPrice of [31.59, 23.99]) {
    const rows = [
      { asin: 'B0SYNPEER1', price: targetPrice, monthlySales: 170 },
      { asin: 'B0SYNPEER2', price: targetPrice === 31.59 ? 23.99 : 31.59, monthlySales: 100 },
      { asin: 'B0SYNPEER3', price: 29.99, monthlySales: 40 },
    ];
    const { entry, run } = trial(t, rows, [], targetPrice);
    entry.candidate.screening.reference_price_usd = { target_variant_asin: rows[0].asin };
    const { batch, scored } = await run();
    const card = batch.candidates[0];
    assert.equal(scored.candidates[0].screening.conditions.find(row => row.id === 'reference_price').status, 'pass');
    assert.equal(card.selection_checks.price_band, true);
    const analysis = card.price_band_analysis;
    assert.deepEqual(analysis.mainstream_pool.map(row => row.net_price_usd).sort(), [29.99, 31.59]);
    const low = rows.find(row => row.price === 23.99);
    const risk = analysis.observed_out_of_band_peers.find(row => row.asin === low.asin);
    assert.equal(risk.net_price_usd, 23.99);
    assert.match(risk.reason_zh, /低价风险/);
    if (targetPrice === 23.99) assert.equal(card.screening.reference_price_usd.price_reference_only, true);
    assert.ok(card.screening.reference_price_usd.value >= 29.99);
    assert.ok(card.screening.reference_price_usd.supported_price_range.every(price => price >= 29.99));
  }
});

test('same-parent regular prices qualify once even when the bestseller is one cent below the floor', async t => {
  const family = { parent: 'B0SYNPARNT', monthlySales: 169 };
  const items = [
    { ...family, asin: 'B0SYNPEER1', price: 29.99 },
    { ...family, asin: 'B0SYNSIB01', price: 29.98, amzUnit: 50, amzUnitDate: '2026-11-27' },
    { ...family, asin: 'B0SYNSIB02', price: 29.99 },
  ];
  const { entry, run } = trial(t, items, [], 29.99);
  entry.candidate.screening.reference_price_usd = { target_variant_asin: items[0].asin };
  const card = (await run()).batch.candidates[0];
  const band = card.price_band_analysis;
  assert.deepEqual(band.mainstream_pool.map(row => row.net_price_usd), [29.99]);
  assert.equal(card.screening.reference_price_usd.value, 29.99);
  assert.equal(band.deduplicated_parent_siblings.length, 2);
  const risk = band.observed_out_of_band_peers.filter(row => row.asin === items[1].asin);
  assert.deepEqual(risk.map(row => row.reason_code), ['below_selection_price_floor']);
});

test('formal assembly rules out a fully matched below-floor search without Keepa medians', async t => {
  const items = [
    { asin: 'B0SYNPEER1', price: 24.99, monthlySales: 70 },
    { asin: 'B0SYNPEER2', price: 27.99, monthlySales: 40 },
  ];
  const { entry, dir, run } = trial(t, items, [], 24.99);
  entry.raw_receipt_files = entry.raw_receipt_files.filter(file => !file.startsWith('keepa-'));
  const rejected = await run();
  assert.equal(rejected.scored.candidates[0].screening.conditions.find(row => row.id === 'reference_price').status, 'fail');
  assert.equal(rejected.scored.candidates[0].effective_disposition, 'hard_excluded');
  assert.equal(rejected.batch.candidates[0].selection_checks.price_floor_current_prices.upper_bound_usd, 27.99);

  const historical = 'prior-above-floor.json';
  writeFileSync(join(dir, historical), JSON.stringify({ asin: items[1].asin, keepa_trend: {
    ts: ['2026-11-20', '2026-11-28'], series: { price: [30, 27.99] },
  } }));
  entry.raw_receipt_files.push(historical);
  const held = await run();
  assert.equal(held.scored.candidates[0].screening.conditions.find(row => row.id === 'reference_price').status, 'pending');
  assert.equal(held.batch.candidates[0].selection_checks.price_floor_current_prices, undefined);
});

test('a coupon below the price floor waits for dated Keepa before a regular-price exclusion', async t => {
  const asin = 'B0SYNPEER1';
  const item = { asin, price: 24.99, list_price_usd: 49.99, coupon: '$25', monthlySales: 70 };
  const { entry, addReceipt, run } = trial(t, [item], [], 24.99);
  const keepaFile = 'keepa-' + asin + '.json';
  entry.raw_receipt_files = entry.raw_receipt_files.filter(file => file !== keepaFile);
  async function checkPending() {
    const { batch, scored } = await run();
    assert.equal(scored.candidates[0].screening.conditions.find(row => row.id === 'reference_price').status, 'pending');
    assert.equal(batch.candidates[0].selection_checks.price_floor_current_prices, undefined);
    assert.equal(batch.candidates[0].selection_checks.keepa_peers_observed, false);
  }
  await checkPending();
  addReceipt(keepaFile, makeDatedKeepaReceipt({
    asin, startDate: '2026-08-31', priceUsd: 49.99,
  }));
  const regular = (await run()).batch.candidates[0];
  assert.equal(regular.screening.reference_price_usd.value, 49.99);
  entry.raw_receipt_files.pop();
  const offer = entry.demand_pages.pages[0].items[0];
  delete offer.list_price_usd;
  delete offer.price;
  offer.net_price_usd = 24.99;
  await checkPending();

  addReceipt(keepaFile, makeDatedKeepaReceipt({
    asin, startDate: '2026-08-31', priceUsd: 24.99,
  }));
  assert.equal((await run()).scored.candidates[0].effective_disposition, 'hard_excluded');
});

test('one below-floor offer does not establish the price of an incompletely priced comparable cohort', async t => {
  const low = { asin: 'B0SYNPEER1', price: 24.99, monthlySales: 70 };
  const unknown = { asin: 'B0SYNPEER2', price: null, monthlySales: 40 };
  const { entry, run } = trial(t, [low, unknown], [], low.price);
  entry.raw_receipt_files = entry.raw_receipt_files.filter(file => !file.startsWith('keepa-'));
  async function assertHeld() {
    const result = await run();
    assert.equal(result.scored.candidates[0].screening.conditions.find(row => row.id === 'reference_price').status, 'pending');
    assert.equal(result.batch.candidates[0].selection_checks.price_floor_current_prices, undefined);
  }
  await assertHeld();
  const unknownRow = entry.demand_pages.pages[0].items[1];
  unknownRow.price = 27.99;
  unknownRow.fulfillment = null;
  await assertHeld();
  unknownRow.fulfillment = 'FBA';
  unknownRow.price = 39.99;
  entry.raw_receipt_files.push('keepa-B0SYNPEER1.json');
  await assertHeld();

  unknownRow.price = 27.99;
  const second = entry.selection_evidence.spec_matches[1];
  const output = { ...second.receipt.result.output, verdict: 'unknown', comparable_for_q31: 'unknown', variant_role: 'unknown' };
  signSpecMatch(second, { output });
  await assertHeld();
});

test('formal Keepa completeness checks only the peers actually selected for pricing', async t => {
  const items = [
    { asin: 'B0SYNPEER1', price: 49.99, monthlySales: 120 },
    { asin: 'B0SYNPEER2', price: 49.99, monthlySales: 100 },
    { asin: 'B0SYNGRWTH', price: 50.99, monthlySales: 50, availableDate: '2026-05-10' },
    { asin: 'B0SYNZOMBI', price: 30.99, monthlySales: 5 },
  ];
  const { entry, run } = trial(t, items, [], 49.99);
  entry.raw_receipt_files = entry.raw_receipt_files.filter(file => !['keepa-B0SYNGRWTH.json', 'keepa-B0SYNZOMBI.json'].includes(file));
  const card = (await run()).batch.candidates[0];
  assert.deepEqual(card.price_band_analysis.mainstream_pool.map(row => row.asin), ['B0SYNPEER1', 'B0SYNPEER2']);
  assert.equal(card.selection_checks.keepa_peers_observed, true);
  assert.equal(card.selection_checks.price_band, true);
});

test('a visually removed sibling still identifies a mixed parent for price weighting', async t => {
  const parent = 'B0SYNPARNT';
  const items = [
    { asin: 'B0SYNPEER1', parent, price: 49.99, monthlySales: 103, amzUnit: 100, amzUnitDate: '2026-10-01' },
    { asin: 'B0SYNSIB01', parent, price: 29.99, monthlySales: 103 },
  ];
  const { run } = trial(t, items, [items[1].asin], 49.99);
  const card = (await run()).batch.candidates[0];
  assert.deepEqual(card.price_band_analysis.mainstream_pool.map(row => [row.asin, row.quantile_weight_units]),
    [[items[0].asin, 52]]);
});

test('a mixed family uses its comparable US child sales in both demand and price weighting', async t => {
  const parent = 'B0SYNPARNT';
  for (const badge of [
    { amzUnit: 100 }, { amzSales: 4999, monthlySalesScope: 'representative_variant' },
  ]) {
    const rows = [
      { asin: 'B0SYNPEER1', parent, price: 49.99, monthlySales: 437, amzUnitDate: '2026-11-27', ...badge },
      { asin: 'B0SYNSIB01', parent, price: 29.99, monthlySales: 437, amzUnit: 200, amzUnitDate: '2026-11-27' },
    ];
    const { run } = trial(t, rows, [rows[1].asin], 49.99);
    const card = (await run()).batch.candidates[0];
    assert.equal(card.price_band_analysis.mainstream_pool[0].quantile_weight_units, 100);
    assert.deepEqual(card.metrics.purchase_demand_scale.value_range, [100, 437]);
  }
});

test('the all-zombie cohort keeps dated observations visible without weighting the price band', async t => {
  const items = [
    { asin: 'B0SYNPEER1', price: 49.99, monthlySales: 5 },
    { asin: 'B0SYNPEER2', price: 49.99, monthlySales: 4 },
  ];
  const { entry, run } = trial(t, items, [], 49.99);
  const complete = (await run()).batch.candidates[0];
  assert.equal(complete.selection_checks.keepa_peers_observed, true);
  assert.equal(complete.price_band_analysis.mainstream_count, 0);
  entry.raw_receipt_files = entry.raw_receipt_files.filter(file => file !== 'keepa-B0SYNPEER2.json');
  assert.equal((await run()).batch.candidates[0].selection_checks.keepa_peers_observed, false);
});

test('an entirely mismatched inspected cohort can park without a Keepa receipt', async t => {
  const asin = 'B0SYNOTHER';
  const { entry, run } = trial(t, [{ asin, price: 49.99, monthlySales: 120 }], [asin], 49.99);
  const inspected = (await run()).batch.candidates[0];
  assert.equal(inspected.selection_checks.visual_peers, true);
  assert.equal(inspected.selection_checks.keepa_peers_observed, true);
  assert.equal(inspected.selection_checks.price_band, false);

  entry.selection_evidence.stage1_sheets = [];
  const uncovered = (await run()).batch.candidates[0];
  assert.equal(uncovered.selection_checks.visual_peers, false);
  assert.equal(uncovered.selection_checks.keepa_peers_observed, false);
});

test('a dated newcomer price survives a mixed cohort whose veteran lacks dated pricing', async t => {
  const items = [
    { asin: 'B0SYNPEER1', price: 49.99, monthlySales: 120 },
    { asin: 'B0SYNYOUNG', price: 48.99, monthlySales: 40, availableDate: '2026-11-08' },
  ];
  const { entry, dir, run, readProof } = trial(t, items, [], 49.99);
  entry.raw_receipt_files = entry.raw_receipt_files.filter(file => file !== 'keepa-B0SYNPEER1.json');
  writeFileSync(join(dir, 'keepa-B0SYNYOUNG.json'), JSON.stringify({ asin: items[1].asin, keepa_trend: {
    ts: ['2026-11-08', '2026-11-28'], series: { price: [48.99, 48.99] },
  } }));
  const card = (await run()).batch.candidates[0];
  assert.equal(card.screening.reference_price_usd.target_variant_asin, items[1].asin);
  assert.equal(card.price_band_analysis.all_under_90d_blue_ocean, false);
  assert.equal(card.selection_checks.price_band, true);

  const proof = readProof();
  const candidate = structuredClone(entry.candidate);
  proof.pricing = deriveSelectionPricing(proof.listings, [], '2026-11-28', proof.keepaHistory);
  deriveSelectionReference(candidate, proof, items[0].asin);
  const scenario = selectionUnitInputs(proof, candidate, {
    quote_id: 'newcomer-quote', pkg_ref: 'factory-quote-pkg', weight_per_carton_kg: 900, bare_product_length_mm: 520,
    goods_cny_total: 2000, actual_complete_sets: 100, fx_cny_per_usd: 7,
  });
  assert.equal(scenario.package_source, 'sp_api_catalog');
  assert.equal(scenario.pkg.asin, items[0].asin);
  assert.equal(scenario.pkg_ref, undefined);
  assert.equal(scenario.weight_per_carton_kg, undefined);
  assert.equal(scenario.bare_product_length_mm, undefined);
});

test('original single CLI image and Terra receipt hashes bind their exact input, account and revision', async t => {
  const { entry, run } = trial(t);
  const proof = entry.selection_evidence;
  const luna = proof.stage1_sheets[0], terra = proof.spec_matches[0];
  const imageBytes = Buffer.from(luna.sheet_images[0].split(',')[1], 'base64');
  const triageKey = sha256Hex(canonicalJson(['openai-default', luna.input.listings, luna.input.target_spec,
    sha256Hex(imageBytes), 'high', {}]));
  luna.receipt.receipts[0].logical_request_id = 'cli-triage-' + triageKey + '-chunk-1';
  const prepared = prepareWorkflowTaskRequest('spec-matcher', terra.input);
  const { service_tier, ...historicalWire } = prepared.request;
  assert.equal(service_tier, 'default');
  const id = 'cli-task-' + sha256Hex(canonicalJson(['openai-default', 'spec-matcher', historicalWire, false, true]));
  terra.receipt.receipt.logical_request_id = id;
  luna.receipt_sha256 = sha256Hex(canonicalJson(luna.receipt));
  terra.receipt_sha256 = sha256Hex(canonicalJson(terra.receipt));
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, true);
  assert.equal(readSelectionWorkflowLine(terra, 'spec-matcher', { form: { ...entry.form, spec_version: 2 } }), null);
  assert.equal(readSelectionWorkflowLine({ ...terra, account_scope: 'different' }, 'spec-matcher'), null);
  const otherInput = structuredClone(terra.input);
  otherInput.peer_listing.title = 'Changed the actual comparison';
  assert.equal(readSelectionWorkflowLine({ ...terra, input: otherInput }, 'spec-matcher'), null);
  const custom_id = 'one';
  const batch = { manifest: { task: 'spec-matcher', items: [{ custom_id, input: terra.input }] }, custom_id,
    receipt: { reconciliation: { items: [{ custom_id, usable: true, workflow_request_id: id, workflow_result: terra.receipt.result }] } } };
  assert.equal(readSelectionWorkflowLine(batch, 'spec-matcher'), null);
  luna.sheet_images[0] = 'data:image/png;base64,' + Buffer.concat([imageBytes, Buffer.from([1])]).toString('base64');
  assert.equal((await run()).batch.candidates[0].selection_checks.visual_peers, false);
});

function signSpecMatch(packet, result) {
  Object.assign(packet, taskLine('spec-matcher', packet.input, result));
}

test('approximate_match passes the visual gates but cannot supply a physical package for a new form', async t => {
  const { entry, run, dir, recordReview, savedForm } = pricedTrial(t, [{ asin: 'B0SYNPEER1', variations: 1, price: 49.99, monthlySales: 100 }]);
  const match = entry.selection_evidence.spec_matches[0];
  const approxOut = { ...match.receipt.result.output, verdict: 'approximate_match', comparable_for_q31: true };
  signSpecMatch(match, { output: approxOut });
  entry.quotes_1688[0] = bindQuoteEvidence(entry.quotes_1688[0], savedForm, { baseDir: dir, verdict: 'approximate_match' });
  await recordReview('B0SYNPEER1');
  const res = await run();
  assert.equal(res.batch.candidates[0].selection_checks.visual_peers, true);
  assert.equal(res.batch.candidates[0].selection_hold, 'pending_evidence');
  assert.equal(res.batch.candidates[0].peer_package_calibration?.median_pkg ?? null, null);
  assert.equal(res.batch.candidates[0].screening.reference_price_usd.flexible_comparable_pricing, true);
  assert.equal(res.batch.candidates[0].screening.reference_price_usd.label_zh, '微升级款·参考同功能款定价');
  const score = res.scored.candidates[0];
  assert.equal(score.qualification.counts_toward_target, false);
});

test('a completed visual triage keeps an unknown peer out of pricing and vertical examples while bounding demand', async t => {
  const { entry, run, recordReview } = pricedTrial(t, [
    { asin: 'B0SYNPEER1', variations: 1, price: 49.99, monthlySales: 100 },
    { asin: 'B0SYNTAIL2', variations: 1, price: 39.99, monthlySales: 15 },
  ]);
  const tailMatch = entry.selection_evidence.spec_matches[1];
  const unkOut = { ...tailMatch.receipt.result.output, verdict: 'unknown', comparable_for_q31: 'unknown' };
  signSpecMatch(tailMatch, { output: unkOut });
  await recordReview('B0SYNPEER1');
  const res = await run();
  assert.equal(res.batch.candidates[0].selection_checks.visual_peers, true);
  assert.deepEqual(res.batch.candidates[0].price_band_analysis.mainstream_pool.map(peer => peer.asin), ['B0SYNPEER1']);
  assert.ok(!res.batch.candidates[0].newcomer_cohort.members.some(peer => peer.asin === 'B0SYNTAIL2'));
  assert.deepEqual(res.batch.candidates[0].metrics.purchase_demand_scale.value_range, [100, 115]);
  const score = res.scored.candidates[0];
  assert.equal(score.qualification.counts_toward_target, true, score.qualification.reasons.join(' '));
});

test('a signed substitute can inform demand without setting the price, package or newcomer result', t => {
  const asin = 'B0SYNPEER2';
  const primary = { asin: 'B0SYNPEER1', price: 49.99, monthlySales: 120, availableDate: '2025-11-08' };
  const substitute = { asin, monthlySales: 60, availableDate: '2026-10-08' };

  function compare(setup, fields, format) {
    const [first, packet] = setup.entry.selection_evidence.spec_matches;
    const output = { ...packet.receipt.result.output, comparable_for_price: false, ...fields };
    const wire = format === 'output_text' ? { output_text: JSON.stringify(output) } : output;
    signSpecMatch(packet, parseWorkflowTaskResult('spec-matcher', wire, packet.input));
    const proof = setup.readProof();
    assert.deepEqual(proof.listings.map(row => row.asin), [primary.asin]);
    assert.equal(proof.listings[0].prior_visual_reason, first.receipt.result.output.reason);
    return proof;
  }

  const low = trial(t, [primary, { ...substitute, price: 20 }]);
  const kit = trial(t, [primary, { ...substitute, price: 32, fulfillment: 'FBA' }]);
  const pack = trial(t, [primary, { ...substitute, price: 82, amzUnit: 50, amzUnitDate: '2026-11-27' }]);
  const kitVerdict = {
    verdict: 'approximate_match', variant_role: 'target_complete_kit',
    comparable_for_q31: false, comparable_for_demand: true,
    reason: 'The same kit has a minor measurement difference. The inherited reviews and sale price are not representative.',
  };
  const packVerdict = {
    verdict: 'mismatch', variant_role: 'size_or_bundle_variant',
    comparable_for_q31: false, comparable_for_package: false, comparable_for_demand: true,
    reason: 'Same buyer task and filter size, but 12 pieces instead of 4.',
  };

  // Vary only the packaging decision on the same signed kit. Demand, price and launch eligibility stay put.
  const eligible = compare(low, { comparable_for_q31: true }, 'output_text');
  const sameKit = compare(kit, { ...kitVerdict, comparable_for_package: true });
  const unsuitableKit = compare(kit, { ...kitVerdict, comparable_for_package: false });
  const differentPack = compare(pack, packVerdict);
  for (const proof of [eligible, sameKit, unsuitableKit, differentPack]) {
    assert.equal(proof.demand.value, 180);
    assert.equal(proof.cohort.market_reference.families.length, 2);
  }
  assert.deepEqual(eligible.cohort.members.map(row => row.asin), [asin]);
  assert.equal(sameKit.peers.physicalFlags.has(asin), true);
  for (const proof of [sameKit, unsuitableKit, differentPack]) assert.deepEqual(proof.cohort.members, []);
  for (const proof of [unsuitableKit, differentPack]) assert.equal(proof.peers.physicalFlags.has(asin), false);
  const possible = compare(pack, { ...packVerdict, verdict: 'approximate_match', comparable_for_demand: 'unknown' });
  assert.deepEqual(possible.demand.value_range, [120, 180]);
  assert.equal(possible.cohort.market_reference.families.length, 1);
});

test('a signed same-grade price comparable crosses subforms without supplying the physical package or Q31', async t => {
  const asin = 'B0SYNPEER1';
  const { entry, run, readProof } = trial(t, [{ asin, price: 49.99, monthlySales: 120, availableDate: '2026-11-08' }], [], 49.99);
  entry.sp_api_calibration_inputs.fba_rate_card_family = 'dangerous_goods';
  const match = entry.selection_evidence.spec_matches[0];
  const output = { ...match.receipt.result.output, verdict: 'functional_comparable', comparable_for_price: true,
    comparable_for_q31: false, variant_role: 'size_or_bundle_variant', sub_form_id: 'independent-micro-upgrade-base' };
  const signMatch = verdict => {
    const result = parseWorkflowTaskResult('spec-matcher', { output_text: JSON.stringify(verdict) }, match.input);
    signSpecMatch(match, result);
  };
  signMatch(output);
  const card = (await run()).batch.candidates[0];
  assert.equal(card.selection_checks.price_band, true);
  assert.equal(card.screening.reference_price_usd.flexible_comparable_pricing, true);
  assert.equal(card.screening.reference_price_usd.price_reference_only, true);
  assert.equal(card.price_band_analysis.mature_regular_band.flexible_comparable_pricing, true);
  assert.deepEqual(card.newcomer_cohort.members, []);
  const proof = readProof();
  assert.equal(proof.catalogPackage, null);
  assert.equal(proof.matchedPeerPackage, null);
  assert.equal(proof.fba_rate_card_family, null);
  assert.equal(proof.is_dangerous_goods, undefined);

  const readPeers = () => readProof().peers;
  signMatch({ ...output, verdict: 'approximate_match', comparable_for_q31: true, comparable_for_price: undefined });
  assert.equal(readPeers().q31Selected.has(asin), true);
  assert.equal(readPeers().selected.has(asin), false);
  signMatch({ ...output, variant_role: 'accessory_or_refill_decoy' });
  assert.equal(readPeers().excluded.has(asin), true);
});

test('SP-API calibrates the physical peer at the price of the separately bound flexible comparable', async t => {
  const physical = 'B0SYNPEER1';
  const comparable = 'B0SYNPEER2';
  const { entry, dir, run, readProof } = trial(t, [
    { asin: comparable, price: 50, monthlySales: 120 },
    { asin: physical, price: 39.99, monthlySales: 5 },
  ], [], 50);
  delete entry.candidate.screening.reference_price_usd;
  const match = entry.selection_evidence.spec_matches[0];
  const original = match.receipt.result.output;
  for (const verdict of ['functional_comparable', 'approximate_match']) {
    const output = { ...original, verdict, comparable_for_price: true, comparable_for_q31: verdict === 'approximate_match' };
    signSpecMatch(match, parseWorkflowTaskResult('spec-matcher', { output_text: JSON.stringify(output) }, match.input));
    const card = (await run()).batch.candidates[0];
    assert.equal(card.screening.reference_price_usd.target_variant_asin, comparable);
    assert.equal(card.sp_api_calibration.asin, physical);
    assert.equal(card.sp_api_calibration.fee_calibration.listing_price_usd, 50);
    assert.equal(card.sp_api_calibration.finalist_calibration_complete, true, verdict);
    assert.equal(card.selection_checks.finalist_calibrated, true, verdict);
    const proof = readProof();
    proof.pricing = deriveSelectionPricing(proof.listings, [], '2026-11-28', proof.keepaHistory);
    deriveSelectionReference(structuredClone(entry.candidate), proof, proof.target_child_asin);
    assert.equal(proof.catalogPackage?.asin, physical, 'the scenario builder needs the physical carton for ' + verdict);
  }
  const calibration = entry.sp_api_calibration_inputs;
  calibration.price_usd = 39.99;
  calibration.feesEstimateRaw = makeSpApiFeesEstimate({ asin: physical, priceUsd: 39.99, referralUsd: 6, fbaUsd: 4 });
  writeFileSync(join(dir, entry.form.form_id + '-feesEstimateRaw.json'), JSON.stringify(calibration.feesEstimateRaw));
  const stale = (await run()).batch.candidates[0];
  assert.equal(stale.sp_api_calibration.finalist_calibration_complete, false);
  assert.equal(stale.selection_checks.finalist_calibrated, false);
});

test('an inline SpecMatcher decision without a receipt hash or original file cannot supply a comparable peer', async t => {
  const { entry, run } = trial(t);
  const match = entry.selection_evidence.spec_matches[0];
  const signed = (await run()).batch.candidates[0];
  assert.equal(signed.selection_checks.visual_peers, true);
  delete match.receipt_sha256;
  const unsigned = (await run()).batch.candidates[0];
  assert.equal(unsigned.selection_checks.visual_peers, false);
  assert.equal(unsigned.selection_hold, 'pending_evidence');
});

test('sales-order receipts cannot certify a complete BSR leaf even when the page ends', async t => {
  const { entry, run } = trial(t);
  entry.q31_page.order = { field: 'total_units', desc: true };
  entry.q31_page.page = { cursor: 0, size: 100, hasMore: false };
  assert.equal((await run()).batch.candidates[0].selection_checks.q31_leaf_page, false);
});

test('a full first page of variants belonging to one parent with more pages is not a 100-family leaf ranking', async t => {
  const { entry, run } = trial(t);
  const source = entry.q31_page.items[0];
  entry.q31_page.items = Array.from({ length: 100 }, (_, index) => ({
    ...source, asin: 'B0SYN' + String(index).padStart(5, '0'), parent: 'B0SYNFAM01',
    subcategories: [{ code: entry.q31_page.node, rank: index + 1 }],
  }));
  entry.q31_page.page.hasMore = true;
  const { batch } = await run();
  assert.equal(batch.candidates[0].selection_checks.q31_leaf_page, false);
  assert.equal(batch.candidates[0].selection_checks.complete_leaf_count, null);
});

test('Q31 follows consecutive department BSR pages and returns the best 100 distinct leaf families', async t => {
  const { entry, savedForm, dir, store, run } = trial(t);
  const node = '111111';
  const files = ['first.json', 'second.json'];
  const rows = Array.from({ length: 200 }, (_, index) => {
    const family = index < 100 ? Math.floor(index / 2) : index - 50;
    const rank = family === 2 ? 1 : family === 0 ? 3 : family + 1;
    return { asin: index === 1 ? 'B0SYNPEER1' : 'B0SYN' + String(index).padStart(5, '0'),
      parent: 'FAMILY' + family, availableDate: '2026-11-01', monthlySales: 15, reviewCount: 7,
      bsr: 10 + index, subcategories: [{ code: node, rank: index === 2 ? 10 : rank }] };
  });
  const pages = files.map((file, index) => {
    const cursor = index * 100;
    const request = { filterSub: true, nodeIdPaths: ['100000:' + node], orderField: 'bsr',
      desc: false, bestSellingVariant: true, page: { cursor, size: 100 } };
    const result = { page: { cursor, size: 100, nextCursor: cursor + 100, hasMore: true, truncated: false },
      items: rows.slice(cursor, cursor + 100) };
    const bytes = JSON.stringify(result);
    writeFileSync(join(dir, file), bytes);
    store.recordHistoricalAttempt({ account_scope: 'offline', provider: 'sellersprite', tool_name: 'asin_list',
      observation_cutoff_date: '2026-11-28', params: request, raw_artifact_path: file, payload_sha256: sha256Hex(bytes) });
    return { request, ...result };
  });
  delete entry.q31_page;
    const firstStep = { q31_page_files: [files[0]], q31_companion_files: ['peers-a.json'] };
    const secondStep = { q31_page_files: [files[1]], q31_companion_files: ['peers-b.json'] };
    const recorded = mergeCardObservation(firstStep, secondStep);
    assert.deepEqual(recorded.q31_page_files, files);
    assert.deepEqual(recorded.q31_companion_files, ['peers-a.json', 'peers-b.json']);
    const corrected = mergeCardObservation(recorded, firstStep, { replaceLeafRanking: true });
    assert.deepEqual(corrected.q31_page_files, firstStep.q31_page_files);
    entry.q31_page_files = recorded.q31_page_files;
  const read = () => readSelectionEvidence(entry, savedForm, dir, '2026-11-28', null, store);
  const proof = read();
  assert.equal(proof.q31, true);
  const ranked = [...proof.ranking.families.values()].map(([{ row }]) => [row.parent, row.asin]);
  assert.equal(ranked.length, 100);
  assert.deepEqual(ranked.slice(0, 3),
    [['FAMILY2', 'B0SYN00004'], ['FAMILY1', 'B0SYN00003'], ['FAMILY0', 'B0SYNPEER1']]);
  assert.equal(ranked.at(-1)[0], 'FAMILY99');
  assert.deepEqual(proof.ranking.evidence, files);
  const families = proof.cohort.market_reference.families;
  assert.deepEqual(families.map(row => row.asin), ['B0SYNPEER1']);
  assert.equal(proof.complete_leaf_count, null);
  const card = (await run()).batch.candidates[0];
  assert.deepEqual(card.newcomer_cohort.market_reference.families.map(row => row.asin), families.map(row => row.asin));
  assert.ok(files.every(file => card.evidence.some(source => source.id === file && source.receipt_sha256)));
  const outside = structuredClone(pages[1]);
  delete outside.items.at(-1).availableDate;
  writeFileSync(join(dir, files[1]), JSON.stringify(outside));
  assert.equal(read().q31, true, 'a date missing below the ranked 100 families does not invalidate the actual sample');
  writeFileSync(join(dir, files[1]), JSON.stringify(pages[1]));
  entry.q31_page_files = [files[0]];
  assert.equal(read().q31, false, 'a nonterminal page contains only 50 families');
  entry.q31_page_files = files;
  const withResponseCursor = structuredClone(pages[1]);
  delete withResponseCursor.request.page.cursor;
  writeFileSync(join(dir, files[1]), JSON.stringify(withResponseCursor));
  assert.equal(read().q31, true, 'the response itself identifies the cursor of the verified request');
  for (const change of [
    page => { page.page.cursor = 200; },
    page => { page.items[0].bsr = 1; },
    page => { page.request.orderField = 'total_units'; },
    page => { page.request.maxPrice = 50; },
    page => { page.page.truncated = true; },
  ]) {
    const next = structuredClone(pages[1]);
    change(next);
    writeFileSync(join(dir, files[1]), JSON.stringify(next));
    assert.equal(read().q31, false);
  }
});

test('a native product top list binds leaf and launch dates for its benchmark independently of the search cohort', t => {
  const { entry, savedForm, dir, store } = trial(t);
  const node = '111111';
  const list = { dimension: 'product', topN: 100, items: [
    { ranking: 1, asin: 'B0SYNPEER1', sales: 60, reviews: 5, avgPrice: 50 },
    { ranking: 2, asin: 'B0SYNCHLD2', sales: 20, reviews: 3, avgPrice: 49 },
  ] };
  const companion = { items: list.items.map((row, index) => ({ asin: row.asin, parentAsin: 'FAMILY' + index,
    availableDate: index ? '2024-11-01' : '2026-11-01', sellerName: 'Synthetic seller', subcategories: [{ code: node, rank: index + 8 }] })) };
  const path = join(dir, 'companion.json');
  const saveCompanion = value => writeFileSync(path, JSON.stringify(value));
  saveCompanion(companion);
  delete entry.q31_page;
  entry.q31_page_file = 'native-top.json';
  entry.q31_companion_files = ['companion.json'];
  const saveList = value => writeFileSync(join(dir, entry.q31_page_file), JSON.stringify(value));
  saveList(list);
  const read = () => readSelectionEvidence(entry, savedForm, dir, '2026-11-28', null, store);
  const observed = read();
  assert.equal(observed.q31, true);
  assert.equal(observed.complete_leaf_count, 2);
  assert.deepEqual(observed.cohort.members, []);
  assert.deepEqual([...observed.ranking.families.keys()], ['FAMILY0', 'FAMILY1']);
  assert.deepEqual(observed.ranking.evidence, [entry.q31_page_file, 'companion.json']);
  assert.deepEqual(observed.cohort.market_reference.families.map(row => [row.asin, row.units_30d.value]), [['B0SYNPEER1', 1500]]);
  const { topN, ...unbounded } = list;
  saveList(unbounded);
  assert.equal(read().q31, false, 'a short native page requires an observed 100-product request or explicit end of leaf');
  saveList({ ...unbounded, page: { hasMore: false } });
  assert.equal(read().q31, true);
  for (const capped of [
    { ...list, topN: 2 },
    { ...list, request: { categoryId: node, topN: 2 } },
    { request: { categoryId: node, topN: 2 }, structuredContent: { data: list } },
  ]) {
    saveList(capped);
    assert.equal(read().q31, false, 'reaching a requested head-count cap does not exhaust the leaf');
  }
  const cappedReceipt = { ...list, dataMonth: '202611' };
  saveList(cappedReceipt);
  store.recordHistoricalAttempt({ account_scope: 'offline-capped', provider: 'sellersprite', tool_name: 'category_top_list',
    observation_cutoff_date: '2026-11-28', params: { categoryId: node, dimension: 'product', topN: 2 },
    raw_artifact_path: entry.q31_page_file, payload_sha256: sha256Hex(JSON.stringify(cappedReceipt)) });
  assert.equal(read().q31, false, 'a historical request can disclose the same cap');
  saveList({ ...list, request: { categoryId: node, topN: 100 } });
  assert.equal(read().complete_leaf_count, 2);
  saveList(list);
  saveCompanion({ items: companion.items.slice(0, 1) });
  assert.equal(read().q31, false, 'a missing launch date cannot be inferred from the ranked row');
  saveCompanion({ items: companion.items.map(({ subcategories, ...row }) => row) });
  assert.equal(read().q31, false, 'without request metadata the companions must identify the target leaf');
  store.recordHistoricalAttempt({ account_scope: 'offline-top', provider: 'sellersprite', tool_name: 'category_top_list',
    observation_cutoff_date: '2026-11-28', params: { dimension: 'product', categoryId: '100000:' + node },
    raw_artifact_path: entry.q31_page_file, payload_sha256: sha256Hex(JSON.stringify(list)) });
  assert.equal(read().q31, true, 'the completed request can establish the leaf');
  saveCompanion(companion);
  saveList({ ...list, request: { categoryId: '100000:999999' } });
  assert.equal(read().q31, false);
  saveList({ ...list, items: [list.items[1], list.items[0]] });
  assert.equal(read().q31, false);
  const fullList = Array.from({ length: 100 }, (_, index) => ({
    ...list.items[0], ranking: index + 1, asin: 'B0SYN' + String(index).padStart(5, '0'),
  }));
  saveList({ ...list, items: fullList });
  saveCompanion({ items: fullList.map(row => ({ ...companion.items[0], asin: row.asin, parentAsin: row.asin })) });
  assert.equal(read().ranking.families.size, 100);
  saveCompanion({ items: fullList.map(row => ({ ...companion.items[0], asin: row.asin })) });
  assert.equal(read().q31, false, '100 ranked variants of a single family cannot certify 100 families');
});

test('an older sibling in a leaf companion anchors the family launch, and every ranked listing needs a date', t => {
  const asin = 'B0SYNPEER1';
  const { entry, dir, readProof } = trial(t, [{ asin, parent: 'B0SYNPAREN', price: 48, monthlySales: 100,
    availableDate: '2026-11-01', reviewCount: 7 }]);
  const read = () => readProof();
  const list = { dimension: 'product', page: { hasMore: false }, request: { categoryId: '111111', topN: 100 },
    items: [{ asin, ranking: 1, sales: 100, reviews: 7 }] };
  entry.q31_page = list;
  entry.q31_companion_files = ['family-launches.json'];
  const siblings = [{ asin, parent: 'B0SYNPAREN', availableDate: '2026-11-01' },
    { asin: 'B0SYNOLDER', parent: 'B0SYNPAREN', availableDate: '2023-05-01' }];
  writeFileSync(join(dir, entry.q31_companion_files[0]), JSON.stringify({ items: siblings }));
  assert.equal(read().q31, true);
  assert.deepEqual(read().cohort.members, []);
  entry.q31_page = { filterSub: true, page: { cursor: 0, size: 100, hasMore: false },
    node: '111111', orderField: 'bsr', items: [{ asin, parent: 'B0SYNPAREN',
      subcategories: [{ code: '111111', rank: 1 }] }] };
  assert.equal(read().q31, false);
});

test('the macro report supplies seller concentration independently of leaf rows and unbound rubrics supply no points', async t => {
  const { entry, run } = trial(t);
  const firstStore = openSelectionStore(':memory:');
  t.after(() => firstStore.close());
  const native = (await run(firstStore)).batch.candidates[0];
  assert.ok(Number.isFinite(native.market.concentrations.seller.value));
  const family = entry.q31_page.items[0];
  delete family.sellerId;
  family.brand = 'Synthetic brand used by different sellers';
  entry.raw_receipt_files = entry.raw_receipt_files.filter(path => !path.startsWith('rubric-'));
  for (const item of ['supported_opportunity', 'purchase_entry_match']) {
    entry.candidate.judgments[item] = { anchor: 6, reason: 'Unsupported full points.', evidence: ['synthetic-evidence'] };
  }
  const { batch, scored } = await run();
  assert.deepEqual(batch.candidates[0].market.concentrations.seller, native.market.concentrations.seller);
  for (const item of ['supported_opportunity', 'purchase_entry_match']) {
    assert.equal(batch.candidates[0].judgments[item].anchor, null);
    assert.equal(scored.candidates[0].items.find(row => row.id === item).score, null);
  }
});

test('a hand-entered BSR request cannot certify a page with no original sort evidence', async t => {
  const setup = trial(t, [{ asin: 'B0SYNPEER1', price: 49.99, monthlySales: 100 }]);
  const { entry } = setup;
  entry.q31_request = { ...entry.q31_page };
  delete entry.q31_request.items;
  delete entry.q31_page.order;
  const card = (await setup.run()).batch.candidates[0];
  assert.equal(card.selection_checks.q31_leaf_page, false);
  assert.equal(card.newcomer_cohort.query_complete, true);
});

test('a response-only ranking uses the sort and node of its completed native request', async t => {
  for (const [sort, accepted] of [['bsr', true], ['total_units', false]]) {
    const { entry, run, store } = trial(t, [{ asin: 'B0SYNPEER1', price: 49.99, monthlySales: 100 }]);
    const { items, page } = entry.q31_page;
    const response = { dataMode: 'NEAR_30_DAYS', items, page };
    entry.q31_page = { structuredContent: { data: response } };
    entry.q31_request = { filterSub: 'Y', pageSize: 100, pageNum: 1, node: '111111', order: { field: 'bsr' } };
    const attempt = store.reserveRequestAttempt({ account_scope: 'test-native', provider: 'sellersprite',
      tool_name: 'asin_list', observation_cutoff_date: '2026-11-28',
      params: { marketplace: 'US', filtersub: true, node_paths: ['100000:111111'],
        page: { cursor: '0', size: 100 }, orderfield: sort } });
    store.markAttemptInFlight(attempt.attempt_id);
    store.completeAttempt(attempt.attempt_id, { payload: response });
    const card = (await run()).batch.candidates[0];
    assert.equal(card.selection_checks.q31_leaf_page, accepted, sort);
    assert.equal(card.selection_checks.complete_leaf_count, accepted ? 1 : null);
  }
});

test('a different leaf cannot supply returns by changing the card label or its requested BSR node', async t => {
  const { entry, run, dir } = pricedTrial(t, [{ asin: 'B0SYNPEER1', price: 49.99, monthlySales: 100, nodeIdPath: '100000:111111' }]);
  entry.sp_api_calibration_inputs.catalogItemRaw.summaries = [{ marketplaceId: 'ATVPDKIKX0DER', browseNode: '111111' }];
  entry.candidate.newcomer_cohort.relevant_bsr_node = '222222';
  entry.candidate.metrics.low_return_preference.category = 'Skillets leaf 222222';
  entry.candidate.metrics.low_return_preference.value = 0.04;
  const file = entry.raw_receipt_files.find(name => name.startsWith('category-demand'));
  writeFileSync(join(dir, file), JSON.stringify({ nodePath: '100000:222222', ratioComparison: { returnRatio: 4 } }));
  const result = await run();
  assert.equal(result.batch.candidates[0].selection_checks.target_leaf_node, '111111');
  assert.equal(result.scored.candidates[0].diagnostics.economics.margin_range, null);
});

test('selectedBids prefers newer dated period 2026-12-01 over 202610 and undated rolling labels', t => {
  const { entry, addReceipt, readProof } = trial(t);
  const main = entry.selection_evidence.main_purchase_entry;
  const term = main.input.reverse_receipts[0].terms[0].query;
  for (const [name, body] of [
    ['oct.json', { dataMonth: '2026-10', items: [{ keyword: term, searchVolume: 9000, ppc: { exact: { value: 0.5 } } }] }],
    ['dec.json', { periodEnd: '2026-12-01', items: [{ keyword: term, searchVolume: 1200, ppc: { exact: { value: 2.4 } } }] }],
    ['rolling.json', { dataMonth: 'NEAR_30_DAYS', items: [{ keyword: term, searchVolume: 5000, ppc: { exact: { value: 0.2 } } }] }],
  ]) addReceipt(name, body);
  main.input.reverse_receipts = [
    { provider: 'sellersprite', receipt_ref: 'oct.json', dataMonth: '2026-10', terms: [{ query: term, exact_bid_usd: 0.5, monthly_searches: 9000 }] },
    { provider: 'sellersprite', receipt_ref: 'dec.json', periodEnd: '2026-12-01', terms: [{ query: term, exact_bid_usd: 2.4, monthly_searches: 1200 }] },
    { provider: 'sellersprite', receipt_ref: 'rolling.json', dataMonth: 'NEAR_30_DAYS', terms: [{ query: term, exact_bid_usd: 0.2, monthly_searches: 5000 }] },
    { provider: 'sellersprite', receipt_ref: 'unbound-model-input.json', periodEnd: '2026-12-15', terms: [{ query: term, exact_bid_usd: 9.9, monthly_searches: 99999 }] },
  ];
  signMain(main, { main_entries: [term], long_tail_opportunistic_terms: [], evidence_refs: ['oct.json', 'dec.json', 'rolling.json'] });
  const bids = readProof('2026-12-03').bids;
  assert.equal(bids.volume_period, '2026-12-01');
  assert.equal(bids.entries[0].sellersprite.value, 2.4);
  assert.equal(bids.entries[0].volume.value, 1200);
});

test('demand rejects 7-day partial slices and missing-ASIN rows, Keepa breaks same-day ties by ISO timestamp, and wood species trigger Kaiqi surcharge', t => {
  const shortSlice = buildVerifiedComparableDemandMetric({
    cardDay: '2026-11-28',
    sort: 'monthly_sales_desc',
    pages: [{
      periodStart: '2026-11-22',
      periodEnd: '2026-11-28',
      page: { cursor: 0, hasMore: false, sort: 'monthly_sales_desc' },
      items: [{ asin: 'B0SYNPEER1', monthlySales: 120 }],
    }],
  });
  assert.equal(shortSlice.supported, false);

  const missingAsin = buildVerifiedComparableDemandMetric({
    cardDay: '2026-11-28',
    sort: 'monthly_sales_desc',
    pages: [{
      periodStart: '2026-10-30',
      periodEnd: '2026-11-28',
      page: { cursor: 0, hasMore: false, sort: 'monthly_sales_desc' },
      items: [
        { asin: '', monthlySales: 500 },
        { asin: 'B0SYNPEER2', monthlySales: 40 },
      ],
    }],
  });
  assert.equal(missingAsin.coverage_supported, false);
  assert.equal(missingAsin.supported, false);

  const ts90 = Array.from({ length: 90 }, (_, idx) => new Date(Date.UTC(2026, 8, 5 + idx)).toISOString().slice(0, 10));
  const eveningCrash = {
    observed_at: '2026-12-03T20:30:00Z',
    payload: { asin: 'B0SYNTIE01', keepa_trend: { ts: ts90, series: { price: [...Array(89).fill(59.99), 24.99] } } },
  };
  const morningHighPlacedLaterInArray = {
    observed_at: '2026-12-03T08:15:00Z',
    payload: { asin: 'B0SYNTIE01', keepa_trend: { ts: ts90, series: { price: Array(90).fill(59.99) } } },
  };
  const keepaMap = extractKeepaFactsByAsinFromPayloads([eveningCrash, morningHighPlacedLaterInArray], { asOfDate: '2026-12-03' });
  assert.equal(keepaMap.get('B0SYNTIE01').current_price_usd, 24.99);

  const { entry, dir, savedForm } = trial(t);
  for (const [flags, expected] of [
    [{ contains_wood_or_bamboo: true }, true],
    [{ contains_magnet: true }, true],
    [{ contains_wood_or_bamboo: 'yes' }, true],
    [{ contains_wood_or_bamboo: false, contains_magnet: false }, false],
    [{ contains_wood_or_bamboo: 'no', contains_magnet: 'no' }, false],
  ]) {
    const e = structuredClone(entry);
    e.physical_spec = { material: 'synthetic_composite', ...flags };
    assert.equal(readSelectionEvidence(e, savedForm, dir, '2026-11-28').is_wood_or_magnetic, expected, JSON.stringify(flags));
  }
  const unknownWood = structuredClone(entry);
  unknownWood.physical_spec = { material: 'ABS 仿木纹' };
  const unknownProof = readSelectionEvidence(unknownWood, savedForm, dir, '2026-11-28');
  assert.equal(unknownProof.is_wood_or_magnetic, false);
  assert.equal(unknownProof.wood_or_magnet_status, 'unknown');
});

test('untagged reviews on a multi-variant parent never falsify Q31 child launch', t => {
  const { entry, savedForm, dir, store } = trial(t, [{
    asin: 'B0SYNPEER1',
    parentAsin: 'B0SYNPAR99',
    variations: 4,
    availableDate: '2026-10-15',
    price: 40,
    monthlySales: 1500,
    title: 'Synthetic desktop organizer',
  }]);
  const parentReviewsFile = 'parent-untagged-reviews.json';
  writeFileSync(join(dir, parentReviewsFile), JSON.stringify({
    asin: 'B0SYNPAR99',
    parentAsin: 'B0SYNPAR99',
    reviews: [{ reviewId: 'R-UNTAGGED-1', date: '2024-01-05', stars: 5, content: 'Great older color sibling!' }],
  }));
  const mvEntry = structuredClone(entry);
  mvEntry.raw_receipt_files = [...mvEntry.raw_receipt_files, parentReviewsFile];
  const mvProof = readSelectionEvidence(mvEntry, savedForm, dir, '2026-11-28', null, store);
  const newcomerIds = (mvProof.cohort?.members ?? []).filter(r => r.status === 'qualified').map(r => r.asin);
  assert.ok(newcomerIds.includes('B0SYNPEER1'), 'Untagged parent review must not falsely disqualify a young child ASIN as prelaunch review hijacking');
});

// Exercise fee changes through the original market, signed checkout and assembly paths.
function feeTrial(t, { id, label, buyerTask, referencePrice, items, unitPrice, supplier, quoteId,
  readback, weightLb, returnRatio, batchId, rateFamily }) {
  const setup = registeredEvidence(t, {
    form_id: id, label, buyer_task: buyerTask, leaf_node_path: '111111',
    contains_wood_or_bamboo: false, contains_magnet: false, canonical_fee_category: 'Home and Kitchen',
    ...(rateFamily && { fba_rate_card_family: rateFamily }),
  }, { items, referencePrice, returnRatio });
  const { store, dir, evidence, form, candidate } = setup;
  const quote = completeKitQuote(setup, {
    quote_id: quoteId, factory_id: 'fac-' + supplier, spec_variant_key: 'default', unit_price_cny: unitPrice,
    pkg: { length_in: 10, width_in: 6, height_in: 2, weight_lb: weightLb },
    pkg_confirmed_by_factory: true, raw_readback_ref: readback,
    offer_id: 'off-' + supplier, sku_id: 's1', sku_label: '齐套',
  });
  const spec = {
    batch_id: batchId, as_of_date: '2026-11-28', allow_synthetic_ids: true,
    candidates: [{ ...evidence, form, candidate, quotes_1688: [quote] }],
  };
  function scenarios() {
    const prepared = prepareLiveBatch({ store, profile, specBaseDir: dir, deferReview: true, spec });
    return prepared.boundBatch.candidates[0].economics.scenarios;
  }
  return { scenarios, quote, match: evidence.selection_evidence.spec_matches[0] };
}

test('intra-band $50.00/$50.01 fee cliff preserves both sides of the margin threshold', t => {
  const { scenarios } = feeTrial(t, {
    id: 'form-cliff-50', batchId: 'cliff-batch', label: 'Cliff 50 Test', buyerTask: 'Store small parts',
    supplier: 'cliff', quoteId: 'q-cliff', readback: 'syn-rb', unitPrice: 130, weightLb: 1.2,
    rateFamily: 'standard', referencePrice: 52,
    items: [
      { asin: 'B0CLIFLOW1', price: 48, monthlySales: 120, availableDate: '2025-05-01' },
      { asin: 'B0SYNPEER1', price: 52, monthlySales: 150, availableDate: '2025-05-01' },
      { asin: 'B0CLIFHIG2', price: 54, monthlySales: 120, availableDate: '2025-05-01' },
    ],
  });
  const margins = new Map(scenarios().map(row => [row.cost_ledger.price_usd, row.margin.value]));
  assert.ok(margins.get(50) >= 0.30, 'the $50.00 scenario clears the margin floor');
  assert.ok(Number.isFinite(margins.get(50.01)) && margins.get(50.01) < 0.30, 'the $50.01 scenario falls below the margin floor');
});

test('a $4 coupon cliff at a $50.01 list price keeps the fee and payable price together', t => {
  const { scenarios } = feeTrial(t, {
    id: 'form-cpn-cliff', batchId: 'cpn-cliff-batch', label: 'Coupon Cliff Test', buyerTask: 'Store kitchen tools',
    supplier: 'cpn', quoteId: 'q-cpn-cliff', readback: 'syn-cpn', unitPrice: 124, weightLb: 0.8,
    rateFamily: 'standard', referencePrice: 46, returnRatio: 0.04,
    items: [
      { asin: 'B0CPNLOW50', price: 46, list_price_usd: 50, ongoing_coupon_usd: 4, monthlySales: 140, availableDate: '2025-05-01' },
      { asin: 'B0SYNPEER1', price: 48, list_price_usd: 52, ongoing_coupon_usd: 4, monthlySales: 140, availableDate: '2025-05-01' },
    ],
  });
  const cliff = scenarios().find(row => row.cost_ledger.price_usd === 46.01);
  assert.ok(Number.isFinite(cliff?.margin.value) && cliff.margin.value < 0.30);
  assert.equal(cliff.cost_ledger.list_price_usd, 50.01);
  assert.equal(cliff.cost_ledger.ongoing_coupon_usd, 4);
  assert.equal(cliff.cost_ledger.lines.find(line => line.id === 'other_applicable').amount_usd, 1.20025);
});

test('a hazmat quote cannot override Amazon’s physical fee family, and confirmed dangerous goods use both schedules', t => {
  const { scenarios, quote, match } = feeTrial(t, {
    id: 'form-dg-quote', batchId: 'dg-quote-batch', label: 'Hazmat Quote Test', buyerTask: 'Clean kitchen grill',
    supplier: 'dg', quoteId: 'q-dg', readback: 'syn-dg', unitPrice: 107, weightLb: 0.8,
    referencePrice: 39.99, returnRatio: 0.04,
    items: [{ asin: 'B0SYNPEER1', price: 39.99, monthlySales: 140, availableDate: '2025-05-01' }],
  });
  const inspection = quote.vision_receipt;
  inspection.receipt.result.output.fba_rate_card_family = 'dangerous_goods';
  inspection.receipt = selectionTaskReceipt('1688-vision', inspection.input, inspection.receipt.result);
  inspection.receipt.receipt.model = 'gpt-6.1-terra';
  inspection.receipt_sha256 = sha256Hex(canonicalJson(inspection.receipt));
  const [standard] = scenarios();
  assert.ok(Number.isFinite(standard.margin.value) && standard.margin.value < 0.30);
  assert.notEqual(standard.cost_ledger.is_dangerous_goods, true);
  match.receipt.result.output.fba_rate_card_family = 'dangerous_goods';
  match.receipt_sha256 = sha256Hex(canonicalJson(match.receipt));
  const [hazmat] = scenarios();
  assert.equal(hazmat.cost_ledger.is_dangerous_goods, true);
  assert.ok(hazmat.margin.value < standard.margin.value);
  const amount = (row, code) => row.cost_ledger.lines.find(line => line.id === code).amount_usd;
  for (const code of ['fulfillment', 'storage']) assert.ok(amount(hazmat, code) > amount(standard, code), code);
});

test('archived sheet and pack replay, Gate-4 peer exclusion completeness, and sub-form demand isolation', async t => {
  const { buildArchivedStage1DecisionsRequests } = await import('../src/openai/workflow-tasks.mjs');
  const { packSpecMatcherInputs } = await import('../src/openai/peer-spec-matches.mjs');
  const { boundContactSheets } = await import('../src/selection-evidence.mjs');

  // #7a: packSpecMatcherInputs on legacy images[] array does NOT add target_image_indices or peer_image_indices
  const packedLegacy = packSpecMatcherInputs([{
    form_id: 'f-pack-v1',
    spec_version: 1,
    target_spec: { form_id: 'f-pack-v1', buyer_task: 'Pull cabinet door' },
    buyer_task: 'Pull cabinet door',
    peer_listing: { asin: 'B07BFVCHC7' },
    scope: 'stage2_peer_comparability_B07BFVCHC7',
    evidence_refs: ['amz.jpg'],
    images: [TINY_PNG_DATA_URI, makePeerPngDataUri(1)],
  }]);
  assert.equal(Object.hasOwn(packedLegacy.peers[0], 'target_image_indices'), false);
  assert.equal(Object.hasOwn(packedLegacy.peers[0], 'peer_image_indices'), false);

  // #7b: boundContactSheets accepts archived v1 wf:luna-triage:... logical_request_id
  const { entry: baseEntry, dir: baseDir } = trial(t);
  const v1SheetPacket = structuredClone(baseEntry.selection_evidence.stage1_sheets[0]);
  const v1SheetReqs = buildArchivedStage1DecisionsRequests({
    candidates: v1SheetPacket.input.listings,
    targetSpec: v1SheetPacket.input.target_spec,
    contactSheetDataUrl: v1SheetPacket.sheet_images[0],
  });
  v1SheetPacket.receipt.receipts = v1SheetReqs.map(req => ({
    status: 'completed',
    content_status: 'usable',
    logical_request_id: workflowLogicalRequestId('luna-triage', v1SheetPacket.input, req),
  }));
  v1SheetPacket.receipt_sha256 = sha256Hex(canonicalJson(v1SheetPacket.receipt));
  assert.equal(boundContactSheets(v1SheetPacket, v1SheetPacket.input, v1SheetPacket.input.listings, v1SheetPacket.receipt, baseDir), true);

  // #10: excludedPeerAsins keeps peers.complete === true and derives reference price from surviving peer B
  const { entry: exEntry, savedForm: exForm, dir: exDir, store: exStore } = trial(t, [
    { asin: 'B0PEERAAA1', price: 42.00, monthlySales: 140, availableDate: '2025-05-01' },
    { asin: 'B0PEERBBB2', price: 46.00, monthlySales: 130, availableDate: '2025-05-01' },
  ]);
  const exProof = readSelectionEvidence(exEntry, exForm, exDir, '2026-11-28', null, exStore, { excludedPeerAsins: ['B0PEERAAA1'] });
  assert.equal(exProof.peers.complete, true, 'peers.complete must remain true when Gate-4 excludes one peer');
  assert.deepEqual([...exProof.peers.selected], ['B0PEERBBB2']);

  // #11: sub_form_definitions excludes sibling sub-form B's 99 units from sub-form A's 100-unit demand
  const { dir, store, savedForm, evidence } = registeredEvidence(t, {
    form_id: 'sub-form-a', label: 'Sub Form A', buyer_task: 'Store small parts A', leaf_node_path: '111111',
  }, {
    items: [{ asin: 'B0SUBFORMA', parent: 'B0PARENTA1', price: 42, monthlySales: 100, availableDate: '2025-05-01', title: 'Form A Organizer' }],
  });
  // Add sibling sub-form B (99 sales) onto the same complete search page
  evidence.demand_pages.pages[0].items.push({
    asin: 'B0SUBFORMB', parent: 'B0PARENTB2', fulfillment: 'FBA', nodeIdPath: '100000:111111',
    price: 55, monthlySales: 99, availableDate: '2025-05-01', title: 'Form B Organizer',
    subcategories: [{ code: '111111', rank: 2 }], sellerId: 'seller-b',
  });
  evidence.sub_form_definitions = [
    { sub_form_id: 'sub-form-a', label: 'A', asins: ['B0SUBFORMA'] },
    { sub_form_id: 'sub-form-b', label: 'B', asins: ['B0SUBFORMB'] },
  ];
  const subProof = readSelectionEvidence(evidence, savedForm, dir, '2026-11-28', null, store);
  assert.equal(subProof.demand.value, 100);
  assert.equal(subProof.demand.comparable_family_count, 1);
});

function marketObservation(savedForm, peers, market_summary_zh, peer_observations) {
  const { form_id, spec_version, spec_sha256, buyer_task } = savedForm;
  const input = { form_id, spec_version, spec_sha256, buyer_task, peers };
  const wire = { schema_version: 1, contract: 'MarketObservationJudge', form_id, market_summary_zh, peer_observations };
  const result = parseWorkflowTaskResult('market-observation', { output_text: JSON.stringify(wire) }, input);
  return taskLine('market-observation', input, result);
}

test('dated Keepa curves with BSR/review timestamps and zero Buy Box price samples plus out-of-stock search rows do not invalidate active peer price bands', t => {
  const items = [
    { asin: 'B0SYNPEER1', price: 54.99, monthlySales: 180, availableDate: '2025-04-01', reviewCount: 120 },
    { asin: 'B0SYNOOS02', price: null, monthlySales: 15, availableDate: '2026-09-10', reviewCount: null },
  ];
  const { dir, store, savedForm, form, candidate, evidence } = registeredEvidence(t, {
    form_id: 'form-oos-keepa-band', label: 'OOS Sibling Keepa Band Test',
    buyer_task: 'Support travel seat comfort', leaf_node_path: '1069194',
  }, { items, referencePrice: 54.99, returnRatio: 0.04 });
  // The fixture already has 90 days of active-peer prices. Only the unavailable sibling lacks prices.
  const ts30 = Array.from({ length: 30 }, (_, i) => Math.floor(Date.parse('2026-10-29T00:00:00Z') / 1000) + i * 86400);
  writeFileSync(join(dir, 'keepa-B0SYNOOS02.json'), JSON.stringify({
    asin: 'B0SYNOOS02',
    keepa_trend: {
      ts: ts30,
      series: {
        price: Array(30).fill(null),
        buybox: Array(30).fill(null),
        bsr: Array(30).fill(42000),
        reviews: Array(30).fill(5),
      },
    },
  }));
  const peers = items.map(({ asin, price, reviewCount }) => ({
    asin, observed_price_usd: price, keepa_high_usd: price, keepa_low_usd: price, coupon_text: '', review_count: reviewCount,
  }));
  const facts = { keepa_90d_trend: null, coupon_status: '无优惠券。', review_curve_change: null, key_appearance_and_dims: null };
  evidence.selection_evidence.market_observation = marketObservation(savedForm, peers, '主竞品价格稳定，缺货款仅作观察。', [
    {
      asin: 'B0SYNPEER1',
      mandatory_facts: { ...facts, keepa_90d_trend: '90天稳定在54.99美元。' },
      qualitative_judgment: { bucket: 'primary_comparable', include_in_primary_band: true,
        keep_in_observation_bar: true, reason_zh: '同规格在售主竞品。' },
    },
    {
      asin: 'B0SYNOOS02',
      mandatory_facts: facts,
      qualitative_judgment: { bucket: 'newcomer_launch_reference', include_in_primary_band: false,
        keep_in_observation_bar: true, reason_zh: '当前无报价缺货款。' },
    },
  ]);

  function prepare(batch_id, overrides = {}) {
    const spec = { batch_id, as_of_date: '2026-11-28', allow_synthetic_ids: true,
      candidates: [{ ...evidence, ...overrides, form, candidate }] };
    return prepareLiveBatch({ store, profile, specBaseDir: dir, deferReview: true, spec }).boundBatch.candidates[0];
  }
  const outCand = prepare('oos-keepa-band-batch');
  assert.equal(outCand.selection_checks.keepa_peers_observed, true);
  assert.equal(outCand.selection_checks.price_band, true);
  assert.equal(outCand.market_observation?.peer_observations?.length, 2);
  const outCandExcl = prepare('oos-keepa-band-batch-excl', { excluded_peer_asins: ['B0SYNOOS02'] });
  assert.equal(outCandExcl.selection_checks.price_band, true,
    'Gate-4 exclusion of one peer must retain MarketObservationJudge on surviving observed peers');
  assert.equal(outCandExcl.market_observation?.peer_observations?.length, 1);
});

test('SP-API calibration on matched-peer-median scenarios syncs top-level per_return_fee_usd across weight brackets and preserves amazon_optimized $0 placement_mode', async () => {
  const { ingestTrialSpecification } = await import('../src/raw-ingest.mjs');
  const { buildCanonicalEvergreenScenario2027 } = await import('../src/evergreen-scenario.mjs');
  // Peer-median package is 2.3 lb ($4.68 per-return fee in 2027 large_standard 2–2.5 lb),
  // while SP-API official package is 2.54 lb ($4.71 per-return fee in 2.5–3 lb).
  const asin = 'B0DTF4J8T6';
  const { dimensions } = makeSpApiCatalogItem({ asin, length: 14.8, width: 11.18, height: 2.05, weight: 2.539725 });
  const { FeesEstimateResult } = makeSpApiFeesEstimate({ asin, priceUsd: 39.99, referralUsd: 6, fbaUsd: 6.64 });
  const { IdType, IdValue, PriceToEstimateFees } = FeesEstimateResult.FeesEstimateIdentifier;
  const initialScenario = buildCanonicalEvergreenScenario2027({
    id: 'sc-spapi-bracket-shift',
    price_usd: 39.99,
    goods_cny_per_unit: 218,
    order_units: 100,
    fx_cny_per_usd: 7.2,
    return_ratio: 0.06041,
    fee_category: 'Office Products',
    pkg: { length_in: 14.6, width_in: 11.0, height_in: 2.0, unit_weight_lb: 2.3 },
    package_source: 'matched_peer_median',
    evidence: ['ev-peer-1'],
  });
  const ingested = ingestTrialSpecification({
    batch_id: 'spapi-ret-bracket-test',
    as_of_date: '2026-12-06',
    allow_synthetic_without_receipts: true,
    candidates: [{
      id: 'form-test-padfolio-bracket',
      product_seasonality: 'evergreen',
      is_evergreen: true,
      fee_category: 'Office Products',
      evergreen_2027: {
        saleable_unit: '1 complete set',
        cubic_feet_per_unit: 0.1859,
        size_tier: 'large_standard',
        off_peak_scenarios: [initialScenario],
      },
      sp_api_calibration_inputs: {
        asin,
        price_usd: 39.99,
        catalogItemRaw: { asin, dimensions },
        feesEstimateRaw: {
          FeesEstimateResultList: [{
            ...FeesEstimateResult,
            FeesEstimateIdentifier: { IdType, IdValue, PriceToEstimateFees },
          }],
        },
        restrictionsRaw: { restrictions: [] },
      },
      candidate: {
        id: 'form-test-padfolio-bracket',
        label: 'Test Padfolio',
        form: 'Test Padfolio',
        product_seasonality: 'evergreen',
        is_evergreen: true,
        evidence: [{ id: 'ev-peer-1', source: 'ev-peer-1', observed_at: '2026-12-06' }],
        screening: {
          reference_price_usd: {
            target_variant_asin: asin,
            unit: 'USD',
            value: 39.99,
            supported_price_range: [39.99, 39.99],
            matched_spec: true,
            fulfillment_channel: 'FBA',
            sales_history_supported: true,
            evidence: ['ev-peer-1'],
          },
          strong_date_dependency: { value: false, unit: 'boolean', evidence: ['ev-peer-1'] },
        },
      },
    }],
  }, profile, { score: true, allowSyntheticWithoutReceipts: true });

  const outCand = ingested.batch.candidates[0];
  const outScenario = outCand.economics.scenarios[0];
  const placeLine = outScenario.cost_ledger.lines.find(l => l.id === 'placement');
  assert.equal(placeLine.amount_usd, 0, 'steady-state >=5 cartons amazon_optimized placement_mode must remain $0 after SP-API package calibration');
  const { collectionFromDisbursement } = await import('../src/rates/referral-schedules.mjs');
  const ledger = outScenario.cost_ledger;
  const lines = ledger.lines;
  const r = ledger.refund_fraction;
  const refAmt = lines.find(l => l.id === 'referral').amount_usd;
  const fbaSum = ['fulfillment', 'placement', 'storage', 'returns_processing', 'returns_disposal']
    .reduce((acc, k) => {
      const ln = lines.find(x => x.id === k);
      return (ln && ln.status !== 'pending' && ln.status !== 'deferred' && typeof ln.amount_usd === 'number') ? acc + ln.amount_usd : acc;
    }, 0);
  const expectedCol = collectionFromDisbursement({
    net_revenue_usd: Math.max(0, ledger.price_usd * (1 - r)),
    amazon_deductions_usd: [refAmt, fbaSum],
    rate: ledger.collection_rate,
  }).collection_usd;
  assert.equal(lines.find(l => l.id === 'collection').amount_usd, expectedCol,
    'SP-API calibration must not double-apply refund_fraction to already refund-adjusted referral line');
  assert.equal(outScenario.calculation.lines.find(line => line.id === 'collection').amount_usd, expectedCol);
  assert.equal(outScenario.calculation.pending_lines.length, 0, `expected zero pending lines, got ${JSON.stringify(outScenario.calculation.pending_lines)}`);
  assert.equal(typeof outScenario.margin.value, 'number');
  assert.ok(outScenario.margin.value < 0.3, `expected concrete <30% margin, got ${outScenario.margin.value}`);
});

test('newcomer total ratings stay missing with written-review counts while SIF binds Tier-1 exact bids', async t => {
  const rows = [
    { asin: 'B0SYNPEER1', availableDate: '2025-01-10', price: 49.99, monthlySales: 120, reviewCount: 45 },
    { asin: 'B0SYNYOUNG', availableDate: '2026-11-05', price: 49.99, monthlySales: 5 },
  ];
  const { entry, addReceipt, run, readProof } = trial(t, rows, [], 49.99);
  const youngRow = rows[1];

  const revFile = 'ss-reviews-young.json';
  addReceipt(revFile, {
    asin: youngRow.asin,
    collectionStatus: 'COMPLETE',
    totalStoredReviewCount: 1,
    returnedReviewCount: 1,
    reviews: [{
      reviewId: 'USR_TEST_1',
      date: '2026-11-20',
      star: 4,
      vine: true,
      purchased: false,
      title: 'Solid build',
      content: 'Real walnut block fits 58mm portafilters cleanly.',
      skus: [],
    }],
  });

  // 2) Strip exact_bid_usd from SellerSprite reverse receipt (real unbid keyword_asin_list ppc.exact={} shape)
  // and supply a real SIF market_assess_keyword_promotion receipt in raw_receipt_files
  const main = entry.selection_evidence.main_purchase_entry;
  const ssRef = 'ss-kwasin-unbid.json';
  const query = main.receipt.result.main_entries[0];
  main.input.reverse_receipts = [{
    provider: 'sellersprite',
    receipt_ref: ssRef,
    terms: [{ query, monthly_searches: 12066, bid_status: 'unbid' }],
  }];
  signMain(main, { main_entries: [query], evidence_refs: [ssRef] });
  addReceipt(ssRef, {
    periodStart: '2026-10-29T00:00:00Z',
    periodEnd: '2026-11-28T00:00:00Z',
    items: [{ keyword: query, searchVolume: 12066, ppc: { broad: {}, exact: {}, phrase: {} } }],
  });
  const sifRef = 'sif-assess-main.json';
  addReceipt(sifRef, {
    currency: 'USD',
    data_notice: 'Data updated through 2026-11-28 (refreshes daily, 1-day delay)',
    assessments: [{
      keyword: query,
      supporting_signals: {
        search_volume: 4393,
        ctr_data_period: '2026-11-15',
        cpc_fixed_exact_low: 1.76,
        cpc_fixed_exact: 2.35,
        cpc_fixed_exact_high: 2.94,
        cpc_raise_exact_low: 1.15,
        cpc_raise_exact: 1.53,
        cpc_raise_exact_high: 1.91,
      },
    }],
  });

  const proof = readProof();
  const youngMember = proof.cohort.members.find(m => m.asin === youngRow.asin);
  assert.ok(youngMember, 'expected young newcomer in cohort');
  assert.equal(youngMember.ratings.value, null);
  assert.ok(!youngMember.ratings.evidence.includes(revFile));

  assert.equal(proof.bids.entries.length, 1);
  assert.equal(proof.bids.entries[0].volume?.value, 12066, 'monthly volume must stay SellerSprite 12066 rather than weekly SIF 4393');
  assert.equal(proof.bids.entries[0].sif?.value, 2.35, 'SIF market_assess_keyword_promotion cpc_fixed_exact must bind Tier-1 exact bid');
  assert.deepEqual([proof.bids.entries[0].sif?.low, proof.bids.entries[0].sif?.high], [1.76, 2.94]);
  assert.ok(proof.bids.evidence.includes(sifRef), 'bids evidence must include the bound SIF assessment receipt');

  const { scored } = await run();
  const bidItem = scored.candidates[0].items.find(it => it.id === 'relevant_purchase_entry_bid');
  assert.equal(bidItem.status, 'scored');
  assert.equal(bidItem.reference_bid_usd, 2.35);
});

test('Q31 takes numeric camelCase rating totals and never promotes a star mean or ambiguous written count', t => {
  const rows = [
    { asin: 'B0SYNPEER1', monthlySales: 60, totalRatingCount: 37, ratings: 5 },
    { asin: 'B0SYNPEER2', monthlySales: 50, ratings: 4.6, reviews: 12 },
    { asin: 'B0SYNPEER3', monthlySales: 40, ratingCount: 0 },
    { asin: 'B0SYNPEER4', monthlySales: 30, ratings: { value: 39, unit: 'count' } },
  ].map(row => ({ ...row, price: 49.99, availableDate: '2026-11-08' }));
  const { readProof } = trial(t, rows, [], 49.99);
  const proof = readProof();
  assert.deepEqual(proof.cohort.members.map(row => row.ratings.value), [37, null, 0, null]);
});

test('Q31 admits same-ASIN dated detail and native Keepa totals with source attribution', t => {
  const rows = ['B0SYNPEER1', 'B0SYNPEER2', 'B0SYNPEER3', 'B0SYNPEER4'].map((asin, index) =>
    ({ asin, monthlySales: 60 - index, price: 49.99, availableDate: '2026-10-15' }));
  const { addReceipt, readProof } = trial(t, rows, [], 49.99);
  const evidence = {
    'exact-detail.json': { asin: rows[0].asin, observed_at: '2026-11-25', ratings: 38 },
    'exact-catalog.json': { asin: rows[1].asin, observed_at: '2026-11-26', attributes: {
      total_rating_count: [{ marketplace_id: 'ATVPDKIKX0DER', value: 39 }],
    } },
    'exact-dated-keepa.json': { asin: rows[2].asin, keepa_trend: {
      ts: ['2026-11-10', '2026-11-27'], series: { price: [49.99, 49.99], reviews: [19, 40] },
    } },
    'old-catalog.json': { asin: rows[3].asin, observed_at: '2026-10-27', ratingCount: 90 },
    'parent-keepa.json': { asin: rows[3].asin, dataAsin: 'B0SYNFAM01', keepa_trend: {
      ts: ['2026-11-10', '2026-11-27'], series: { price: [49.99, 49.99], reviews: [41, 42] },
    } },
    'undated-keepa.json': { asin: rows[3].asin, keepa_trend: { series: { price: [49.99, 49.99], reviews: [43, 44] } } },
  };
  for (const [name, body] of Object.entries(evidence)) addReceipt(name, body);
  const proof = readProof();
  assert.deepEqual(proof.cohort.members.map(row => row.ratings.value), [38, 39, 40, null]);
  for (const [member, ref] of proof.cohort.members.map((row, index) => [row, Object.keys(evidence)[index]]).slice(0, 3)) {
    assert.ok(member.ratings.evidence.includes(ref));
  }
});

test('Q31 retains a signed review watch, excludes confirmed manipulation and separates unresolved early purchases', t => {
  const rows = [
    { asin: 'B0SYNPEER1', price: 49.99, monthlySales: 120, availableDate: '2026-11-08' },
    { asin: 'B0SYNABNRM', price: 49.99, monthlySales: 50, availableDate: '2026-11-10', rating_count: 800 },
    { asin: 'B0SYNOLDRV', price: 49.99, monthlySales: 30, availableDate: '2026-11-12', rating_count: 30 },
  ];
  const { entry, savedForm, addReceipt, readProof } = trial(t, rows, [], 49.99);
  const peers = rows.map(row => ({ asin: row.asin, observed_price_usd: row.price,
    keepa_high_usd: row.price, keepa_low_usd: row.price, review_count: row.rating_count ?? null }));
  const observations = rows.map(row => ({
    asin: row.asin,
    mandatory_facts: { keepa_90d_trend: null, coupon_status: null, review_curve_change: null, key_appearance_and_dims: null },
    qualitative_judgment: { bucket: 'review_anomaly_watch', include_in_primary_band: false, keep_in_observation_bar: true,
      reason_zh: '评论变化需区分来源。', confirmed_abnormal_review_manipulation: row.asin === 'B0SYNABNRM' },
  }));
  entry.selection_evidence.market_observation = marketObservation(savedForm, peers, '三款商品价格一致，按评论证据核立新人样本。', observations);
  const reviewFile = 'verified-old-written-review.json';
  addReceipt(reviewFile, { asin: rows[2].asin, reviews: [{ reviewId: 'old-1', childAsin: rows[2].asin,
    content: 'Observed before this listing launched.', reviewDate: '2026-11-01', purchased: true, vine: false }] });

  const proof = readProof();
  assert.equal(proof.marketObservationResult.peer_observations[0].qualitative_judgment.bucket, 'review_anomaly_watch');
  assert.deepEqual(proof.cohort.members.map(row => [row.asin, row.status, row.ratings.value]), [
    [rows[0].asin, 'qualified', null],
    [rows[1].asin, 'excluded', 800],
    [rows[2].asin, 'pending', 30],
  ]);
  assert.equal(proof.cohort.members[0].review_anomaly_advisory, '评论变化需区分来源。');
  assert.match(proof.cohort.members[1].reason, /确认异常操纵评论/);
  assert.match(proof.cohort.members[2].reason, /VP.*待核/);
  assert.match(proof.cohort.members[2].review_anomaly_advisory, /评论变化需区分来源/);
  assert.ok(proof.cohort.members[2].evidence.includes(reviewFile));
});

test('reviews bound to a later child use its own launch date within the same family', t => {
  const parent = 'B0SYNPAR01';
  const older = 'B0SYNPEER1';
  const newer = 'B0SYNPEER2';
  const common = { parent, variations: 2, price: 49.99 };
  const { entry, addReceipt, dir, readProof } = trial(t, [
    { ...common, asin: older, sku: 'Red', availableDate: '2026-11-01', monthlySales: 80 },
    { ...common, asin: newer, sku: 'Blue', availableDate: '2026-11-20', monthlySales: 60 },
  ], [], 49.99);
  const reviewFile = 'family-review.json';
  entry.raw_receipt_files.push(reviewFile);
  function statuses(ownership) {
    writeFileSync(join(dir, reviewFile), JSON.stringify({ asin: parent, parentAsin: parent, reviews: [{
      reviewId: 'between-launches', content: 'Reviewed on November 10.', reviewDate: '2026-11-10', purchased: true, ...ownership,
    }] }));
    const proof = readProof();
    return proof.cohort.members.map(member => member.status);
  }
  assert.deepEqual(statuses({ childAsin: newer }), ['qualified', 'pending']);
  assert.deepEqual(statuses({ asin: newer }), ['qualified', 'pending']);
  assert.deepEqual(statuses({ sku: 'Blue' }), ['qualified', 'pending']);
  assert.deepEqual(statuses({ childAsin: older }), ['qualified', 'qualified']);
  assert.deepEqual(statuses({}), ['qualified', 'qualified']);
  entry.demand_pages.pages[0].items[0].sku = 'Blue';
  assert.deepEqual(statuses({ sku: 'Blue' }), ['qualified', 'qualified']);

  const canada = 'A2EUQ1WTGCTBG2';
  const earlier = { asin: newer, attributes: { product_site_launch_date: [{ value: '2026-11-03' }] } };
  addReceipt('canada-item.json', { items: [{ ...earlier, marketplaceId: canada }] });
  addReceipt('canada-request.json', { request: { params: { marketplaceIds: [canada] } }, data: earlier });
  assert.deepEqual(statuses({ childAsin: newer }), ['qualified', 'pending']);

  delete entry.demand_pages.pages[0].items[1].availableDate;
  assert.deepEqual(statuses({ childAsin: newer }), ['qualified', 'qualified']);
  const catalog = 'child-launch.json';
  addReceipt(catalog, { asin: newer, attributes: {
    product_site_launch_date: [{ marketplaceId: canada, value: '2026-11-03' },
      { marketplace_id: 'ATVPDKIKX0DER', value: '2026-11-20' }],
  } });
  assert.deepEqual(statuses({ childAsin: newer }), ['qualified', 'pending']);
  const ranking = structuredClone(entry.q31_page);
  ranking.items.find(row => row.asin === newer).availableDate = '2026-11-03';
  addReceipt('earlier-child.json', ranking);
  entry.q31_page_file = 'earlier-child.json';
  assert.deepEqual(statuses({ childAsin: newer }), ['qualified', 'qualified']);

  const single = trial(t, [{ ...common, asin: newer, variations: 1, availableDate: '2026-11-20', monthlySales: 60 }], [], 49.99);
  single.entry.raw_receipt_files.push(reviewFile);
  for (const [sourceAsin, status] of [[parent, 'pending'], [older, 'qualified']]) {
    writeFileSync(join(single.dir, reviewFile), JSON.stringify({ asin: sourceAsin, parentAsin: parent, reviews: [{
      content: 'Review without a variant label.', reviewDate: '2026-11-10', verified_purchase: true,
    }] }));
    const proof = single.readProof();
    assert.equal(proof.cohort.members[0].status, status);
  }
});

test('category_report_detail monthly archive carrying matching calendar-month periodStart and periodEnd is admitted when archive end lies inside the 30-day card window', t => {
  const { entry, dir, readProof } = trial(t, [
    { asin: 'B0SYNPEER1', availableDate: '2025-01-10', price: 49.99, monthlySales: 120, reviewCount: 45 },
  ]);
  entry.raw_receipt_files = entry.raw_receipt_files.filter(file => {
    const body = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    return body?.brandConcentration == null && body?.sellerConcentration == null;
  });
  const reportFile = 'ss-catreport-archive-202611.json';
  const baseReport = {
    categoryId: '100000:111111',
    currency: 'USD',
    dataRange: 'LAST_30_DAYS',
    productCount: 1200,
    sampleProducts: 100,
    avgSales: 350,
    avgPrice: 55.0,
    avgRating: 4.5,
    avgReviews: 240,
    brandConcentration: 0.42,
    sellerConcentration: 0.48,
    competition: 0.35,
  };
  writeFileSync(join(dir, reportFile), JSON.stringify({
    ...baseReport,
    dataMonth: '202611',
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
  }));
  entry.raw_receipt_files.push(reportFile);
  entry.as_of_date = '2026-12-07';
  for (const page of entry.demand_pages.pages ?? []) {
    page.periodStart = '2026-11-08';
    page.periodEnd = '2026-12-07';
  }
  const proof = readProof('2026-12-07');
  assert.ok(proof.categoryReport, 'monthly archive 202611 with periodStart=2026-11-01 and periodEnd=2026-11-30 must bind on 2026-12-07');
  assert.equal(proof.categoryReport.row.avgSales, 350);
  assert.equal(proof.cohort.market_reference.benchmark, undefined);

  writeFileSync(join(dir, reportFile), JSON.stringify({
    ...baseReport,
    dataMonth: '202611',
    periodStart: '2026-10-01',
    periodEnd: '2026-10-31',
  }));
  assert.equal(readProof('2026-12-07').categoryReport, null);
});

test('Q31 uses the earliest verified family listing even when a search result gives a later date', t => {
  const asin = 'B0SYNPEER1';
  const { entry, dir, readProof } = trial(t, [
    { asin, availableDate: '2026-09-12', price: 49.99, monthlySales: 5 },
  ]);
  const file = 'catalog-launch.json';
  entry.raw_receipt_files.push(file);
  const observe = value => {
    writeFileSync(join(dir, file), JSON.stringify({ asin, attributes: {
      product_site_launch_date: [{ marketplace_id: 'ATVPDKIKX0DER', value }],
    } }));
    return readProof().cohort;
  };
  assert.equal(observe('2026-09-21').members[0].launch_date, '2026-09-12');
  const older = observe('2026-08-24T07:00:00Z');
  assert.deepEqual(older.members, []);
  assert.ok(older.evidence.includes(file));
  assert.equal(older.market_reference.families.length, 1);
});

test('Q31 leaf BSR ranking fills a missing SellerSprite availableDate from official SP-API product_site_launch_date and records catalog provenance', t => {
  const { entry, addReceipt, dir, readProof } = trial(t, [
    { asin: 'B0SYNPEER1', availableDate: '2025-01-10', price: 49.99, monthlySales: 120, reviewCount: 45 },
  ]);
  const q31Obj = structuredClone(entry.q31_page);
  const undatedAsin = q31Obj.items[0].asin;
  delete q31Obj.items[0].availableDate;
  delete q31Obj.items[0].launch_date;
  const q31File = 'ss-q31-spapi-fallback.json';
  writeFileSync(join(dir, q31File), JSON.stringify(q31Obj));
  delete entry.q31_page;
  delete entry.q31_page_file;
  entry.q31_page_files = [q31File];

  // Without an official SP-API launch date for the undated BSR row, fail closed
  const withoutCatalog = readProof();
  assert.equal(withoutCatalog.q31, false);
  assert.equal(withoutCatalog.ranking, null);

  // Supplying official SP-API catalogItems_getCatalogItem `product_site_launch_date` resolves the date and records provenance
  const spCatalogFile = `spapi-cat-${undatedAsin}.json`;
  addReceipt(spCatalogFile, {
    asin: undatedAsin,
    attributes: {
      product_site_launch_date: [
        { value: '2026-05-28T02:31:05.428Z', marketplace_id: 'ATVPDKIKX0DER' },
      ],
    },
  });

  const withCatalog = readProof();
  assert.equal(withCatalog.q31, true);
  assert.ok(withCatalog.ranking.evidence.includes(spCatalogFile), 'Q31 ranking evidence must cite the SP-API catalog receipt');
});

test('readSelectionEvidence selects non-excluded sp_api_calibration_inputs.asin when form.target_child_asin is excluded', t => {
  const { entry, dir } = trial(
    t,
    [
      { asin: 'B0EXCLOLD1', availableDate: '2025-01-10', price: 49.99, monthlySales: 180, reviewCount: 90 },
      { asin: 'B0CLEARWAR', availableDate: '2025-01-10', price: 35.99, monthlySales: 140, reviewCount: 60 },
      { asin: 'B0KEPTBLK1', availableDate: '2025-01-10', price: 86.99, monthlySales: 102, reviewCount: 155 },
    ],
  );
  const formWithTarget = {
    form_id: entry.candidate.id,
    buyer_task: 'Organize synthetic tiles',
    label: 'Synthetic kit',
    target_child_asin: 'B0EXCLOLD1',
    saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }],
  };
  entry.excluded_peer_asins = ['B0EXCLOLD1'];
  entry.sp_api_calibration_inputs = { asin: 'B0KEPTBLK1' };
  const proof = readSelectionEvidence(entry, formWithTarget, dir, '2026-11-28');
  assert.equal(proof.target_child_asin, 'B0KEPTBLK1', 'must pick sp_api_calibration_inputs.asin instead of falling back to listings[0]');
});

test('open cross-midnight prepareLiveBatch (batch_completed_at: null) retains prior-day in-batch search observations for quiet-tail Keepa curves', async t => {
  const { entry, dir, savedForm } = trial(
    t,
    [{ asin: 'B0SYNPEER1', fulfillment: 'FBA', availableDate: '2025-01-10', price: 86.99, monthlySales: 102, reviewCount: 155, observed_at: '2026-11-28' }],
  );
  // Replace B0QUIETMID Keepa curve with a quiet tail ending 2026-11-25 so 90-day coverage on 2026-11-29 requires liveActiveAtCutoff
  const keepaFile = 'keepa-quiet-tail.json';
  const quietReceipt = makeDatedKeepaReceipt({
    asin: 'B0SYNPEER1',
    startDate: '2026-08-25',
    days: 88,
    priceUsd: 86.99,
  });
  writeFileSync(join(dir, keepaFile), JSON.stringify(quietReceipt));
  entry.raw_receipt_files = entry.raw_receipt_files.filter(f => !f.includes('keepa')).concat(keepaFile);
  entry.as_of_date = '2026-11-28';
  delete entry.candidate.card_as_of_date;
  if (entry.candidate.screening) delete entry.candidate.screening.reference_price_usd;
  entry.quotes_1688 = [completeKitQuote({ dir, savedForm }, {
    quote_id: 'q-midnight-1', factory_id: 'fac-midnight-1', redacted_screenshot_path: 'midnight-kit.png',
    observed_at: '2026-11-29T09:20:00Z', unit_price_cny: 45,
    pkg: { length_in: 10, width_in: 6, height_in: 2, weight_lb: 1 }, pkg_confirmed_by_factory: true,
    offer_id: 'offer-midnight-1', sku_id: 'kit', sku_label: '合成齐套',
  })];
  for (const page of entry.demand_pages.pages) {
    Object.assign(page, { observed_at: '2026-11-28', periodStart: '2026-10-31', periodEnd: '2026-11-29' });
  }
  const source = writeSearchPages(entry, dir, 'open-midnight-page-');

  const openStore = openSelectionStore(':memory:', { now: () => new Date('2026-11-29T10:00:00Z') });
  t.after(() => openStore.close());
  openStore.upsertCandidateForm(entry.form);
  const prepared = await prepareLiveBatch({
    store: openStore,
    profile,
    specBaseDir: dir,
    deferReview: true,
    spec: {
      as_of_date: '2026-11-28',
      batch_started_at: '2026-11-28T16:00:00Z',
      batch_completed_at: null,
      allow_synthetic_ids: true,
      candidates: [source],
    },
  });
  const assembled = prepared.boundBatch.candidates[0];
  assert.equal(assembled.card_as_of_date, '2026-11-29');
  assert.equal(assembled.selection_checks?.price_band, true, 'open cross-midnight batch must preserve liveActiveAtCutoff from in-batch search observations');
});

test('a locked child SKU binds its fractional hole spacing and rejects a sibling screw complaint', async () => {
  const { bindNativeReviewVariant } = await import('../src/provider-guards.mjs');
  const asin = 'B0DJX9X93V';
  const sku = 'Size: 12-3/5" Hole Center（320mm） | Style: 10 Pack | Color: Brushed Brass (' + asin + ')';
  const peer = { asin, variant_sku: sku, fulfillment: 'FBA', net_price_usd: 49 };
  const proof = { peers: { complete: true }, demand: { pagination_stopped_at_tail_floor: true },
    pricing: { band: { mainstream_pool: [peer] }, history: new Map([[asin, { has_timestamps: true, window_90d: { sampled_days: 90 } }]]) } };
  const candidate = {};
  deriveSelectionReference(candidate, proof, asin);
  const reference = candidate.screening.reference_price_usd;
  assert.equal(reference.target_variant_sku, sku);
  assert.ok(reference.target_sku_tokens.length);
  const bind = text => bindNativeReviewVariant({ reviewId: 'broken-screw', text: 'The mounting screw snapped.', skus: [text] },
    reference.target_variant_sku, asin, reference.target_sku_tokens).sku_verified;
  const buyer = 'Size: 12.6" Hole Center(320mm), Style: 10 Pack, Color: Brushed Brass';
  assert.equal(bind(buyer), true);
  assert.equal(bind(buyer.replace('10 Pack', '20 Pack')), false);
  assert.equal(bind(buyer.replace('320mm', '256mm')), false);
  assert.equal(bindNativeReviewVariant({ variant_sku: buyer }, sku, asin, reference.target_sku_tokens).sku_verified, true);
  assert.equal(bindNativeReviewVariant({ child_asin: 'B0OTHER123', skus: [buyer] }, sku, asin, reference.target_sku_tokens).sku_verified, false);
});
if (process.env.SELECTION_TEST_SEALED_REPLAY === '1') {
  test('historical six-decimal Gate-4 signatures verify against current fees only while the source costs match', async t => {
    const { cardEconomicsSha256, matchesReviewedEconomics } = await import('../src/card-review-packet.mjs');
    const { settleCardEconomics } = await import('../src/scoring.mjs');
    const store = openSelectionStore(process.env.SELECTION_TEST_SEALED_DB ?? '.local/backups/selection.sqlite.bak-20261209-5of5-sealed',
      { readOnly: true, useImmutableSnapshot: true });
    t.after(() => store.close());
    const rows = store.db.prepare(`SELECT json_extract(decision_json,'$.candidate') AS original FROM selection_run_cards
      WHERE json_extract(decision_json,'$.candidate.evidence_review.validated_envelope')=1`).all();
    let matched = 0;
    for (const { original } of rows) {
      const candidate = JSON.parse(original);
      const digest = candidate.evidence_review.economics_sha256;
      if (!digest || cardEconomicsSha256(candidate) !== digest) continue;
      settleCardEconomics(candidate, profile);
      if (cardEconomicsSha256(candidate) === digest || !matchesReviewedEconomics(candidate, digest, { store, profile })) continue;
      matched++;
      const periods = candidate.economics.operating_periods ?? [candidate.economics];
      for (const scenario of periods.flatMap(period => period.scenarios)) {
        const goods = scenario.cost_ledger?.lines.find(line => line.id === 'procurement');
        if (Number.isFinite(goods?.amount_usd)) goods.amount_usd += 0.01;
      }
      assert.equal(matchesReviewedEconomics(candidate, digest, { store, profile }), false);
    }
    assert.ok(matched > 0);
  });

  test('sealed version-one opportunity decisions retain the signed route when reopened as card evidence', t => {
    const store = openSelectionStore(process.env.SELECTION_TEST_SEALED_DB ?? '.local/backups/selection.sqlite.bak-20261209-5of5-sealed', { readOnly: true, useImmutableSnapshot: true });
    t.after(() => store.close());
    const rows = store.db.prepare(`SELECT form_id,spec_version,spec_sha256 FROM card_workflow_receipts
      WHERE task='review-judge:supported_opportunity' AND json_extract(packet_json,'$.receipt.result.output.schema_version')=1
        AND json_extract(packet_json,'$.receipt.result.output.route') IS NOT NULL`).all();
    assert.ok(rows.length);
    for (const form of rows) {
      const saved = store.getCardWorkflowReceipts(form).find(row => row.task === 'review-judge:supported_opportunity');
      const replay = readSelectionWorkflowLine(saved.packet, 'review-judge', { form, receiptLedger: store, baseDir: saved.source_dir ?? '.' });
      assert.equal(replay?.result.route, saved.packet.receipt.result.route);
    }
  });
}
