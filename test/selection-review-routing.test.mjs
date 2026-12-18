import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openSelectionStore } from '../src/store.mjs';
import { runSelectionAgentLoop } from '../src/selection-agent-loop.mjs';
import { readCardArtifact } from '../src/selection-artifacts.mjs';
import { recordSelectionCardStep } from '../src/selection-loop-investigation.mjs';
import { canonicalJson, sha256Hex } from '../src/utils/objects.mjs';
import { applyPeerComparabilityRulings } from '../src/peer-comparability-rulings.mjs';
import { completedInvestigation, day, deepReceipts, investigation, observedFactoryPrice, reviewed, storeLead } from './helpers/card-receipts.mjs';
import { loadR59Profile, makePeerPngDataUri, makeSpApiFeesEstimate, runCliMem, withTempDirAsync } from './helpers/test-fixtures.mjs';
import { bindQuoteEvidence, selectionEvidenceFixture, selectionTaskReceipt, setQuoteDimensions } from './helpers/selection-evidence.mjs';

test('excluding the price anchor rebuilds the band, the reference and the finalist binding together', () => {
  const pool = [['B0SYNPEER1', 31.99], ['B0SYNPEER2', 49.99]].map(([asin, net_price_usd]) =>
    ({ asin, net_price_usd, quantile_weight_units: 1, fulfillment: 'FBA' }));
  const source = { id: 'drill-guide', selection_checks: { price_band: true, finalist_calibrated: true },
    screening: { reference_price_usd: { target_variant_asin: pool[0].asin, value: 31.99, supported_price_range: [31.99, 49.99] } },
    sp_api_calibration: { asin: pool[0].asin, finalist_calibration_complete: true },
    price_band_analysis: { mainstream_pool: pool, band: { p25_usd: 31.99, p50_usd: 31.99, p75_usd: 49.99 } },
    economics: { scenarios: pool.map(peer => ({ id: peer.asin, target_variant_asin: peer.asin, coherent: true,
      cost_ledger: { price_usd: peer.net_price_usd } })) } };
  const updated = applyPeerComparabilityRulings(source, { peer_asin: pool[0].asin, status: 'confirmed_excluded',
    source: 'owner', reason: 'Different drill support structure' });
  const band = updated.price_band_analysis.band;
  assert.deepEqual([band.p25_usd, band.p50_usd, band.p75_usd], [49.99, 49.99, 49.99]);
  assert.equal(updated.screening.reference_price_usd.target_variant_asin, pool[1].asin);
  assert.deepEqual(updated.screening.reference_price_usd.supported_price_range, [49.99, 49.99]);
  assert.equal(updated.sp_api_calibration.finalist_calibration_complete, false);
  assert.equal(updated.selection_checks.uncovered_band_low_usd, undefined);
  assert.equal(source.price_band_analysis.band.p25_usd, 31.99);
  const remaining = { peer_asin: pool[1].asin, source: 'owner', reason: 'Updated comparable evidence' };
  const empty = applyPeerComparabilityRulings(updated, { ...remaining, status: 'confirmed_excluded' });
  assert.equal(empty.price_band_analysis.band.p25_usd, null);
  const restored = applyPeerComparabilityRulings(empty, { ...remaining, status: 'confirmed_comparable' });
  assert.equal(restored.selection_checks.price_band, true);
  assert.equal(restored.selection_hold, undefined);
  assert.equal(restored.price_band_analysis.band.p25_usd, 49.99);
});

test('a signed Gate-4 request for the factory back view returns to that offer and closes the audit', async () => {
  await withTempDirAsync('gate4-gallery-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = investigation(store, dir, 'factory-view'), form = store.getCandidateForm(entry.form.form_id);
      entry.step5_receipts = deepReceipts(form);
      const photo = makePeerPngDataUri(75);
      const bytes = Buffer.from(photo.split(',')[1], 'base64');
      const imagePath = join(dir, 'back.png');
      writeFileSync(imagePath, bytes);
      const sequence = [];
      storeLead(store, form.form_id);
      const result = await runSelectionAgentLoop({ store, profile: loadR59Profile(), batchId: 'gallery', limit: 1, maxWaves: 0,
        specBaseDir: dir, reportDir: join(dir, 'report'), receiptStoreDir: dir, asOfDate: day, testHooks: { allowTestDoubleReceipt: true },
        manifest: { investigations: { [form.form_id]: entry } }, providers: {
          fetchFactoryViews({ quote }) {
            sequence.push('gallery');
            assert.equal(quote.offer_id, entry.quotes_1688[0].offer_id);
            return { offer_id: quote.offer_id, factory_1688_images: [photo] };
          },
          async review({ candidate, entry: observed }) {
            const subject = candidate.screening.reference_price_usd.target_variant_asin;
            const hasView = observed.quotes_1688[0].factory_1688_images?.includes(photo);
            sequence.push(hasView ? 'verified' : 'requested');
            const audit = await reviewed(form, dir, subject, 'included', { candidate, reviewId: hasView ? 'audit-with-back-view' : 'audit-front-view',
              imagePaths: hasView ? [imagePath] : [], gaps: hasView ? [] : [{ subject_ids: [subject],
              criterion_ids: ['pieces'], question_ids: ['match'], evidence_ids: ['photo'],
              missing_information: '背面图', why_it_matters: '核对安装孔', resolution_evidence: 'factory_1688_views' }] });
            return hasView ? { ...audit, attachmentFiles: [{ file: 'back.png', sha256: sha256Hex(bytes) }] } : audit;
          },
        } });
      assert.deepEqual(sequence, ['requested', 'gallery', 'verified'], JSON.stringify(result.checkpoint));
      assert.equal(result.status, 'complete', JSON.stringify(result.checkpoint));
      assert.equal(result.selection_ledger.delivered, 1);
    } finally { store.close(); }
  });
});

test('Gate-4 replaces an excluded primary ASIN and calibrates its surviving profitable peer once', async () => {
  await withTempDirAsync('surviving-peer-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const id = 'drill-guide', first = 'B0SYNPEER1', survivor = 'B0SYNPEER2';
      const entry = investigation(store, dir, id, { items: [first, survivor].map((asin, i) =>
        ({ asin, price: 40 + i, monthlySales: 1500, title: 'Synthetic desktop organizer' })) });
      const peer = entry.selection_evidence.spec_matches[0];
      Object.assign(peer.receipt.result.output, { comparable_for_price: true, comparable_for_demand: true, comparable_for_package: true });
      peer.receipt = selectionTaskReceipt('spec-matcher', peer.input, peer.receipt.result);
      peer.receipt_sha256 = sha256Hex(canonicalJson(peer.receipt));
      const form = store.getCandidateForm(id);
      entry.step5_receipts = deepReceipts(form);
      storeLead(store, id);
      const actions = [];
      const result = await runSelectionAgentLoop({ store, profile: loadR59Profile(), batchId: id, limit: 1, maxWaves: 0, apiConcurrency: 1,
        asOfDate: day, specBaseDir: dir, receiptStoreDir: dir, reportDir: join(dir, 'report'),
        manifest: { investigations: { [id]: entry } }, testHooks: { allowTestDoubleReceipt: true }, providers: {
          callTool(tool, params) {
            assert.equal(tool, 'keepa_info');
            assert.equal(params.asin, survivor);
            return { asin: survivor };
          },
          async review({ candidate }) {
            const asin = candidate.screening.reference_price_usd.target_variant_asin;
            actions.push('review:' + asin);
            return reviewed(form, dir, asin, asin === first ? 'excluded' : 'included',
              { candidate, findingKind: asin === first ? 'wrong_dimensions' : 'none',
                otherFinding: asin === first && { subject_id: survivor, disposition: 'included', finding_kind: 'none' } });
          },
          async calibrate({ candidate, lookup }) {
            const ref = candidate.screening.reference_price_usd;
            actions.push('calibrate:' + ref.target_variant_asin);
            assert.equal(candidate.price_band_analysis.band.p25_usd, 41);
            assert.equal(candidate.metrics.purchase_demand_scale.value, 3000, 'wrong dimensions do not revoke an independent purchase-substitute finding');
            const observation = await lookup({ provider: 'sellersprite', tool_name: 'keepa_info', account_scope: 'fixture',
              marketplace: 'US', params: { asin: survivor }, observation_cutoff_date: day });
            assert.equal(observation.payload.asin, survivor);
            const calibration = { ...entry.sp_api_calibration_inputs, asin: survivor, price_usd: ref.value,
              catalogItemRaw: { ...entry.sp_api_calibration_inputs.catalogItemRaw, asin: survivor },
              feesEstimateRaw: makeSpApiFeesEstimate({ asin: survivor, priceUsd: ref.value, referralUsd: ref.value * 0.15, fbaUsd: 4 }) };
            const raw_receipt_files = ['catalogItemRaw', 'feesEstimateRaw', 'restrictionsRaw'].map(key => {
              const file = survivor + '-' + key + '.json';
              writeFileSync(join(dir, file), JSON.stringify(calibration[key]));
              return file;
            });
            return { sp_api_calibration_inputs: calibration, raw_receipt_files };
          },
        } });
      assert.deepEqual(actions, ['review:' + first, 'calibrate:' + survivor, 'review:' + survivor], JSON.stringify(result.checkpoint));
      assert.equal(result.selection_ledger?.delivered, 1, JSON.stringify(result.checkpoint));
    } finally { store.close(); }
  });
});

test('V4 Gate-4 delivers a receipt-backed card with unfinished physical sample checks', async () => {
  await withTempDirAsync('gate4-unfinished-sample-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const id = 'kit-without-sample';
      const entry = await completedInvestigation(store, dir, id);
      delete entry.candidate.judgments.storage_tolerance;
      entry.candidate.judgments.transport_tolerance = null;
      delete entry.candidate.judgments.routine_complexity;
      storeLead(store, id);
      const result = await runSelectionAgentLoop({ store, batchId: 'sample-pending', reportDir: join(dir, 'report'),
        asOfDate: day, specBaseDir: dir, receiptStoreDir: dir, profile: loadR59Profile(), limit: 1,
        testHooks: { allowTestDoubleReceipt: true }, manifest: { investigations: { [id]: entry } } });
      assert.equal(result.status, 'complete');
      const report = JSON.parse(readFileSync(join(dir, 'report', 'result.json'), 'utf8'));
      const card = report.candidates.find(row => row.candidate_id === id);
      assert.equal(card.qualification.mode, 'sample_pending_qualifying');
      const presentation = store.db.prepare('SELECT astra_review_id FROM candidate_presentations WHERE form_id=?').get(id);
      assert.equal(presentation.astra_review_id, entry.evidence_review_packet.review_id);
      assert.deepEqual(card.sample_check_items.map(row => row.id),
        ['existing_solution_fit', 'storage_tolerance', 'transport_tolerance', 'routine_complexity']);
      assert.deepEqual(report.qualifying_order, [id]);
    } finally { store.close(); }
  });
});

test('lowering a batch limit carries a signed unshown card into the next delivery without another lookup', async () => {
  await withTempDirAsync('selection-unshown-', async dir => {
    const db = join(dir, 'ledger.sqlite');
    const store = openSelectionStore(db);
    try {
      const ids = ['kit-one', 'kit-two', 'kit-three'];
      const investigations = {};
      for (const id of ids) {
        investigations[id] = await completedInvestigation(store, dir, id);
        storeLead(store, id);
      }
      const initial = { store, batchId: 'first', reportDir: join(dir, 'first'), asOfDate: day,
        specBaseDir: dir, receiptStoreDir: dir, profile: loadR59Profile(), testHooks: { allowTestDoubleReceipt: true } };
      const waiting = await runSelectionAgentLoop({ ...initial, limit: 4, manifest: { investigations } });
      assert.equal(waiting.status, 'waiting_for_evidence');
      const stop = await runCliMem(['resume', '--db', db, '--batch-id', 'first', '--limit', '2']);
      assert.equal(stop.code, 0, stop.stderr);
      const first = JSON.parse(readFileSync(join(dir, 'first', 'result.json')));
      assert.deepEqual(first.qualifying_order, ['kit-one', 'kit-three']);
      const ledger = JSON.parse(stop.stdout).selection_ledger;
      assert.deepEqual([ledger.inspected, ledger.delivered, ledger.remaining], [3, 2, 1]);
      const counts = async batchId => {
        const response = await runCliMem(['status', '--db', db, '--batch-id', batchId]);
        assert.equal(response.code, 0, response.stderr);
        return JSON.parse(response.stdout).counts;
      };
      assert.deepEqual(await counts('first'), { sourcing_passed: 3, step5_prequalified: 3, gate4_delivered: 2 });

      // The fresh queued lead should wait while one already-reviewed specification is available.
      storeLead(store, 'unseen-lead');
      let calls = 0;
      const unexpected = () => { calls++; throw new Error('another provider call was attempted'); };
      const saved = await runCliMem(['selection-agent-loop', '--db', db, '--batch-id', 'next',
        '--report-dir', join(dir, 'next'), '--as-of', day, '--limit', '1'], { selectionProviders: {
        observe: unexpected, investigate: unexpected, step5: unexpected, review: unexpected, wave: unexpected } });
      assert.equal(saved.code, 0, saved.stderr);
      assert.equal(JSON.parse(saved.stdout).status, 'complete', saved.stdout);
      assert.deepEqual(await counts('next'), { sourcing_passed: 1, step5_prequalified: 1, gate4_delivered: 1 });
      assert.equal(calls, 0);
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'next', 'result.json'))).qualifying_order, ['kit-two']);
      const signatures = store.db.prepare('SELECT form_id,presentation_count,astra_review_id FROM candidate_presentations ORDER BY form_id').all();
      assert.deepEqual(signatures.map(row => row.presentation_count), [1, 1, 1]);
      assert.equal(signatures.find(row => row.form_id === 'kit-two').astra_review_id, investigations['kit-two'].evidence_review_packet.review_id);
    } finally { store.close(); }
  });
});

function withInvestigation(id, check, evidence) {
  return withTempDirAsync('routing-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = investigation(store, dir, id, evidence);
      const form = store.getCandidateForm(id);
      const { reservoir_id: reservoirId } = storeLead(store, id);
      const testHooks = { allowTestDoubleReceipt: true };
      const run = (source, providers) => runSelectionAgentLoop({ store, batchId: id, profile: loadR59Profile(),
        asOfDate: day, limit: 1, maxWaves: 0, specBaseDir: dir, receiptStoreDir: dir, reportDir: join(dir, 'report'),
        testHooks, providers, manifest: { investigations: { [id]: source } } });
      const record = (step, fragment) => recordSelectionCardStep(store, {
        batchId: id, reservoirId, sourceDir: dir, step, fragment, testHooks }).next_action;
      const card = () => store.db.prepare('SELECT * FROM selection_run_cards WHERE batch_id=?').get(id);
      await check({ dir, store, form, entry, run, record, card });
    } finally { store.close(); }
  });
}

test('manual observations and automatic investigation both continue past an unverified factory', async () => {
  for (const [route, status] of [['manual', 'pending'], ['automatic', 'rejected_spec']]) {
    await withInvestigation('unverified-' + route, async ({ dir, store, form, entry, run, record, card }) => {
      const first = entry.quotes_1688[0];
      entry.quotes_1688 = [status === 'pending' ? { ...first, redacted_screenshot_path: null } :
        bindQuoteEvidence(first, form, { baseDir: dir, verdict: 'mismatch', gaps: ['规格尺寸不符'] })];
      if (route === 'manual') {
        await run();
        assert.equal(record('investigate', entry), 'next_complete_factory');
      } else await run(entry);
      assert.equal(store.getQuotesForForm(form.form_id)[0].quote_status, status);
      assert.deepEqual([card().next_action, card().disposition], ['next_complete_factory', null]);
      let calls = 0;
      await run(null, { nextFactory() {
        calls++;
        return { quotes_1688: [observedFactoryPrice(first, form, dir, 'complete-' + route, first.unit_price_cny)] };
      } });
      assert.equal(calls, 1);
      assert.ok(store.getQuotesForForm(form.form_id).some(row => row.quote_status === 'verified'));
      assert.equal(card().next_action, 'Step5');
    });
  }
});

test('a second quote from a collector, manual intake or a resumed manifest produces the same reviewed card', async () => {
  let baseline;
  for (const route of ['automatic', 'manual', 'resume']) {
    await withInvestigation('same-kit', async ({ dir, store, form, entry, run, record, card }) => {
      const second = { quotes_1688: entry.quotes_1688 };
      entry.quotes_1688 = [observedFactoryPrice(second.quotes_1688[0], form, dir, 'costly', 158.4)];
      entry.selected_quote_id = entry.quotes_1688[0].quote_id;
      entry.step5_receipts = deepReceipts(form);
      const calls = [];
      const providers = {
        nextFactory() { calls.push('factory'); return route === 'automatic' ? second : null; },
        review({ candidate }) { calls.push('review'); return reviewed(form, dir, 'B0SYNPEER1', 'included', { candidate }); },
      };
      let result = await run(entry, providers);
      if (route !== 'automatic') {
        assert.equal(result.checkpoint?.step_id, 'next_complete_factory');
        if (route === 'manual') assert.equal(record('next_complete_factory', second), 'Gate4');
        result = await run(route === 'resume' ? second : null, providers);
      }
      assert.deepEqual(calls, ['factory', 'review'], route);
      assert.equal(result.selection_ledger?.delivered, 1, JSON.stringify(result.checkpoint));
      const { candidate, score } = readCardArtifact(store.db, card().decision_json);
      assert.equal(candidate.selected_quote_id, second.quotes_1688[0].quote_id);
      const facts = [candidate.economics, score.diagnostics.economics.margin_range, score.total_range, score.qualification];
      baseline ??= facts;
      assert.deepEqual(facts, baseline, route);
    });
  }
});

test('recording and resuming need the same market evidence without dispatching on intake', () =>
  withInvestigation('young-peer', async ({ entry, run, record }) => {
    const returns = entry.raw_receipt_files.find(name => name.startsWith('category-demand-'));
    entry.raw_receipt_files = entry.raw_receipt_files.filter(name => name !== returns);
    const calls = [];
    const providers = {
      supports: (_, tool) => ['category_demand_report', 'ops_get_listing_traffic_overview'].includes(tool),
      observe({ action }) { calls.push(action); },
    };
    await run({ form: entry.form }, providers);
    calls.length = 0;
    assert.equal(record('investigate', entry), 'category_return');
    assert.deepEqual(calls, []);
    assert.equal((await run(null, providers)).checkpoint.step_id, 'category_return');
    assert.equal(record('category_return', { raw_receipt_files: [returns] }), 'newcomer_traffic');
    assert.deepEqual(calls, ['category_return']);
    assert.equal((await run(null, providers)).checkpoint.step_id, 'newcomer_traffic');
    assert.equal((await run()).checkpoint.step_id, 'Step5', 'a disconnected worker must recheck its current capabilities');
    assert.deepEqual(calls, ['category_return', 'newcomer_traffic']);
  }, { items: [{ asin: 'B0SYNPEER1', price: 40, monthlySales: 1500,
    monthlySalesScope: 'representative_variant', availableDate: '2026-10-10', reviewCount: 8 }] }));

// The original SP-API response, corrected response, factory readbacks and Gate-4
// envelopes all take the production validators. All transports here are offline.
async function runCorrection(dir, { secondPrice, feeRate, secondInFile = false, unbound = false, screeningDecision,
  missingRaw = false, rescue = false, savedReview = false, exhausted = false, findingKind = 'incorrect_price_or_margin' }) {
  const store = openSelectionStore(':memory:');
  try {
    const id = 'fee-recheck';
    const entry = investigation(store, dir, id);
    const form = store.getCandidateForm(id);
    if (rescue) {
      const pkg = { length_in: 16.5, width_in: 12, height_in: 8.3, unit_weight_lb: 4.2 };
      entry.canonical_fee_category = 'Consumer Electronics';
      entry.candidate.economics.scenarios[0].cost_ledger.pkg = pkg;
      entry.candidate.screening.reference_price_usd.value = 49.99;
      Object.assign(entry, selectionEvidenceFixture({ dir, form, candidate: entry.candidate, asOfDate: day, returnRatio: 0.04 }));
      const original = entry.sp_api_calibration_inputs;
      original.feesEstimateRaw = makeSpApiFeesEstimate({ asin: original.asin, priceUsd: 49.99, referralUsd: 4, fbaUsd: 4 });
      writeFileSync(join(dir, id + '-feesEstimateRaw.json'), JSON.stringify(original.feesEstimateRaw));
      entry.quotes_1688 = [50, 52].map((unitPrice, index) =>
        observedFactoryPrice({ ...entry.quotes_1688[0], pkg, keep_parallel_spec: true }, form, dir, 'carton-' + index, unitPrice));
    }
    storeLead(store, id);
    entry.step5_receipts = deepReceipts(form);
    const old = entry.sp_api_calibration_inputs;
    const fees = makeSpApiFeesEstimate({ asin: old.asin, priceUsd: old.price_usd,
      referralUsd: old.price_usd * feeRate, fbaUsd: 4 });
    const file = 'corrected-fees.json';
    writeFileSync(join(dir, file), JSON.stringify(fees));
    const corrections = { form_id: id, spec_sha256: unbound ? 'f'.repeat(64) : form.spec_sha256,
      spec_version: form.spec_version, raw_receipt_files: missingRaw ? [] : [file],
      sp_api_calibration_inputs: { ...old, feesEstimateRaw: fees } };
    const second = secondPrice == null ? null : observedFactoryPrice(entry.quotes_1688[0], form, dir, 'second-factory', secondPrice);
    if (secondInFile) entry.quotes_1688.push({ ...second, spec_variant_key: 'alternative-finish' });
    if (exhausted) {
      const { offer_id, factory_id } = entry.quotes_1688[0];
      entry.offer_rank_receipt_file = 'exhausted-offers.json';
      writeFileSync(join(dir, entry.offer_rank_receipt_file), JSON.stringify({ result: {
        contract: 'SearchOfferRanker1688', valid: true, comparable_offers_exhausted: true,
        target_scope: { form_id: id, spec_version: form.spec_version, spec_sha256: form.spec_sha256 },
        ranked_offers: [{ offer_id, factory_id, canonical_factory_key: factory_id,
          rank_tier: 'priority_complete_kit_factory', complete_kit_likely: true }],
        search_pages: [{ page: 1, has_more: false, receipt_ref: 'last-page', offer_ids: [offer_id] }],
      } }));
    }
    let factoryCalls = 0;
    const reviews = [];
    if (savedReview) {
      const signed = await reviewed(form, dir, old.asin, 'pending', { entry, findingKind: 'incorrect_price_or_margin' });
      entry.gate4_receipt = { envelope: signed.envelope, corrections };
      entry.evidence_review_packet = signed.packet;
      reviews.push({ sha: signed.envelope.receipt_sha256 });
    }
    const result = await runSelectionAgentLoop({
      store, profile: loadR59Profile(), batchId: 'review-routing', asOfDate: day, limit: 1, maxWaves: 0,
      specBaseDir: dir, receiptStoreDir: dir, reportDir: join(dir, 'report'), testHooks: { allowTestDoubleReceipt: true },
      manifest: { investigations: { [id]: entry } },
      providers: {
        screeningDecision,
        nextFactory: ({ entry: saved }) => {
          factoryCalls++;
          assert.equal(saved.gate4_history.length, 1);
          assert.ok(saved.gate4_history[0].envelope.receipt_sha256);
          assert.equal(saved.gate4_receipt, undefined);
          assert.equal(saved.sp_api_calibration_inputs.feesEstimateRaw.FeesEstimateResult.FeesEstimate.FeeDetailList[0].FinalFee.Amount,
            fees.FeesEstimateResult.FeesEstimate.FeeDetailList[0].FinalFee.Amount);
          assert.ok(second, 'no new factory lookup was expected');
          // An existing operator adapter may return the whole old handoff along
          // with the newly observed factory. Its old fee estimate is superseded.
          return { ...entry, quotes_1688: [second] };
        },
        review: async ({ candidate, score }) => {
          const first = !reviews.length;
          const disposition = first ? (findingKind === 'wrong_dimensions' ? 'excluded' : 'pending') : 'included';
          const answer = await reviewed(form, dir, first ? old.asin : 'peer-' + old.asin,
            disposition, { candidate, findingKind: first ? findingKind : 'none' });
          assert.ok(candidate.sp_api_calibration?.finalist_calibration_complete);
          reviews.push({ sha: answer.envelope.receipt_sha256, margin: score.diagnostics.economics.margin_range });
          return first ? { ...answer, corrections } : answer;
        },
      },
    });
    const row = store.db.prepare('SELECT * FROM selection_run_cards WHERE batch_id=?').get('review-routing');
    assert.equal(row.next_action, 'sealed', JSON.stringify(result.checkpoint));
    const card = readCardArtifact(store.db, row.decision_json);
    const saved = readCardArtifact(store.db, row.entry_json);
    const status = store.db.prepare('SELECT status FROM reservoir_items WHERE form_id=?').get(id).status;
    return { card, saved, disposition: row.disposition, status, reviews, factoryCalls, gate4: row.gate4_delivered };
  } finally { store.close(); }
}

test('a Gate-4 finding on a non-pricing peer seals unchanged economics after one review', async () => {
  await withTempDirAsync('unchanged-packet-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const id = 'unchanged-card';
      const entry = investigation(store, dir, id);
      entry.step5_receipts = deepReceipts(store.getCandidateForm(id));
      storeLead(store, id);
      const packets = [];
      await runSelectionAgentLoop({ store, profile: loadR59Profile(), batchId: id, asOfDate: day, limit: 1, maxWaves: 0,
        specBaseDir: dir, receiptStoreDir: dir, reportDir: join(dir, 'report'), testHooks: { allowTestDoubleReceipt: true },
        manifest: { investigations: { [id]: entry } },
        providers: { async review({ form, candidate }) {
          const bundle = await reviewed(form, dir, entry.sp_api_calibration_inputs.asin, 'included', { candidate,
            otherFinding: { subject_id: 'B0OTHERSKU', disposition: 'pending', finding_kind: 'wrong_dimensions' } });
          packets.push(bundle.envelope.packet_sha256);
          return bundle;
        } },
      });
      assert.equal(packets.length, 1, JSON.stringify(packets));
      const row = store.db.prepare('SELECT next_action,disposition FROM selection_run_cards').get();
      assert.deepEqual([row.next_action, row.disposition], ['sealed', 'pending_evidence']);
    } finally { store.close(); }
  });
});

test('Gate-4 routes an isolated 1688 carton dispute to sampling while preserving the Amazon-only margin', async () => {
  await withTempDirAsync('carton-review-', async dir => {
    for (const scope of ['carton', 'archived-carton', 'legacy-carton', 'two-peers', 'product']) {
      const store = openSelectionStore(':memory:');
      try {
        const cartonOnly = scope !== 'product';
        const id = 'carton-scope-' + scope;
        const items = scope === 'two-peers' ? ['B0SYNPEER1', 'B0SYNPEER2'].map((asin, i) =>
          ({ asin, price: 40 + i, monthlySales: 1500, title: 'Synthetic desktop organizer' })) : undefined;
        const entry = investigation(store, dir, id, { items });
        const form = store.getCandidateForm(id);
        entry.step5_receipts = deepReceipts(form);
        if (scope === 'archived-carton') {
          const old = await reviewed(form, dir, entry.sp_api_calibration_inputs.asin, 'included', { entry });
          entry.gate4_receipt = old.envelope;
          entry.evidence_review_packet = old.packet;
        }
        storeLead(store, id);
        setQuoteDimensions(entry.quotes_1688[0], {
          bare_product_length_mm: 238, bare_product_width_mm: 100, bare_product_height_mm: 75,
          pkg_length_mm: 230, pkg_width_mm: 110, pkg_height_mm: 80, package_weight_g: 1000,
          packaging_trim_feasibility: 'not_feasible_bare_product_blocks',
        });
        let calls = 0, quoteFact;
        const result = await runSelectionAgentLoop({ store, profile: loadR59Profile(), batchId: id, asOfDate: day, limit: 1, maxWaves: 0,
          specBaseDir: dir, receiptStoreDir: dir, reportDir: join(dir, id), manifest: { investigations: { [id]: entry } },
          openaiHooks: { gate4: { enabled: true } }, testHooks: { allowTestDoubleReceipt: true,
            mockCodexExecutor({ cwd, outputFilePath }) {
              calls++;
              const packet = JSON.parse(readFileSync(join(cwd, 'packet.json'), 'utf8'));
              const peer = packet.subjects[0].subject_id;
              const sku = packet.evidence.find(row => row.source_ref.startsWith('1688 screenshot'));
              quoteFact = JSON.parse(sku.summary);
              const reason = cartonOnly ? '两款用途可比，裸品 238 × 100 × 75 mm，工厂填报外盒 230 × 110 × 80 mm。' : '同行的孔径与目标手柄不符。';
              const explicit = ['carton', 'two-peers'].includes(scope);
              const cited = { criterion_ids: explicit ? ['wrong_dimensions', 'outer_carton_only'] : ['wrong_dimensions'],
                evidence_ids: [sku.evidence_id] };
              writeFileSync(outputFilePath, JSON.stringify({ schema_version: packet.schema_version, review_id: packet.review_id,
                packet_sha256: packet.packet_sha256, subjects: packet.subjects.map(({ subject_id }) => ({ subject_id, disposition: 'pending',
                  finding_kind: 'wrong_dimensions', ...cited, reason })),
                answers: [{ question_id: 'review', status: 'pending', basis: 'fact', evidence_ids: cited.evidence_ids, explanation: reason }],
                contradictions: scope === 'carton' ? [] : [{ subject_ids: [cartonOnly ? id : peer], ...cited,
                  criterion_ids: ['wrong_dimensions'], question_ids: ['review'],
                  disagreement: explicit ? '多个对标引用了同一报价的外箱标注。' : reason }],
                gaps: [], conclusion: reason }));
              return { exitCode: 0 };
            } },
        });
        const row = store.db.prepare('SELECT * FROM selection_run_cards').get();
        assert.equal(row.next_action, 'sealed', JSON.stringify(result.checkpoint));
        const card = readCardArtifact(store.db, row.decision_json);
        assert.equal(card.score.qualification.counts_toward_target, cartonOnly);
        if (scope === 'archived-carton') {
          // A change to a supplier's carton annotations alone does not change signed economics.
          assert.equal(calls, 0);
          const saved = readCardArtifact(store.db, row.entry_json);
          assert.equal(saved.gate4_receipt.receipt_sha256, entry.gate4_receipt.receipt_sha256);
          assert.equal(saved.evidence_review_packet.economics_sha256, entry.evidence_review_packet.economics_sha256);
          continue;
        }
        assert.equal(calls, 1);
        if (cartonOnly) {
          assert.equal(quoteFact.package ?? null, null);
          assert.equal(quoteFact.outer_dimensions_mm, undefined);
          assert.equal(quoteFact.vision.dimension_weight_findings.bare_product_length_mm, 238);
          assert.match(card.candidate.gate4_sample_confirmation_items[0].reason, /拿样实测/);
          if (scope === 'two-peers') assert.deepEqual(card.candidate.gate4_sample_confirmation_items.map(row => row.subject_id).sort(),
            ['B0SYNPEER1', 'B0SYNPEER2']);
          assert.ok(card.review.receiptSha);
          const html = readFileSync(join(dir, id, 'index.html'), 'utf8');
          assert.match(html, /待拿样实测外盒/);
          assert.match(html, /请实测一套成品封盒后的外盒长、宽、高和毛重/);
          assert.doesNotMatch(html, /个对标情景提出异议/);
          const scenarios = (card.candidate.economics.operating_periods?.[0] ?? card.candidate.economics).scenarios;
          assert.ok(scenarios.length > 0 && scenarios.every(sc => sc.package_source === 'sp_api_catalog'));
          const catalogLength = entry.sp_api_calibration_inputs.catalogItemRaw.dimensions[0].package.length.value;
          assert.ok(scenarios.every(sc => sc.cost_ledger.pkg.length_in === catalogLength));
          const priced = card.score.diagnostics.economics;
          assert.deepEqual(priced.scenarios.map(sc => sc.id).sort(), scenarios.map(sc => sc.id).sort());
          assert.equal(priced.margin_range[0], Math.min(...priced.scenarios.map(sc => sc.margin.value)));
        } else {
          assert.equal(row.disposition, 'pending_evidence');
        }
      } finally { store.close(); }
    }
  });
});

test('Gate-4 cost correction below the floor checks a second actual factory and seals the recalculated outcome', async () => {
  await withTempDirAsync('review-factory-', async dir => {
    const actual = await runCorrection(dir, { feeRate: 0.4, secondPrice: 65 });
    assert.equal(actual.factoryCalls, 1);
    assert.equal(actual.reviews.length, 1);
    assert.equal(actual.gate4, 0);
    assert.equal(actual.disposition, 'hard_excluded');
    assert.equal(actual.status, 'scratched_spec');
    assert.ok(actual.card.score.diagnostics.economics.margin_range[1] < 0.3);
  });
});

test('a third supplier refusal survives unchanged evidence but not a correction below the floor', async () => {
  await withTempDirAsync('review-supplier-', async dir => {
    const decisions = [];
    const actual = await runCorrection(dir, { feeRate: 0.4, secondPrice: 158.4, secondInFile: true,
      screeningDecision({ kind, margin_range }) {
        assert.equal(kind, 'third_supplier');
        decisions.push(margin_range[1] >= 0.30);
        return { investigate: false, reason: '已核同款，剩余是重复链接' };
      } });
    assert.deepEqual(decisions, [true, false]);
    assert.equal(actual.disposition, 'hard_excluded');
    assert.equal(actual.factoryCalls, 0);
  });
});

test('a Gate-4 recalculation crossing 30 percent triggers a new evidence-bound review', async () => {
  await withTempDirAsync('review-crossing-', async dir => {
    const actual = await runCorrection(dir, { feeRate: 0.4, secondPrice: 20, secondInFile: true });
    assert.equal(actual.disposition, 'full_annual_qualifying', JSON.stringify({
      reviews: actual.reviews, margins: actual.card.score.diagnostics.economics.margin_range,
      screening: actual.card.score.screening.conditions.map(condition => [condition.id,condition.status]) }));
    assert.deepEqual([actual.factoryCalls, actual.reviews.length, actual.gate4], [0, 2, 1]);
    assert.notEqual(actual.reviews[0].sha, actual.reviews[1].sha);
    const [low, high] = actual.card.score.diagnostics.economics.margin_range;
    assert.ok(low < 0.3 && high >= 0.3);
  });
});

test('recalculation retains verified sole-factory exhaustion and a signed physical peer mismatch', async () => {
  await withTempDirAsync('review-exhausted-', async dir => {
    const actual = await runCorrection(dir, { feeRate: 0.4, exhausted: true });
    assert.deepEqual([actual.disposition, actual.status, actual.reviews.length, actual.factoryCalls],
      ['hard_excluded', 'scratched_spec', 1, 0]);
  });
  await withTempDirAsync('review-size-', async dir => {
    const actual = await runCorrection(dir, { feeRate: 0.25, findingKind: 'wrong_dimensions' });
    assert.equal(actual.disposition, 'pending_evidence');
    assert.deepEqual([actual.reviews.length, actual.factoryCalls, actual.gate4], [1, 0, 0]);
    assert.ok(actual.card.candidate.peer_comparability_rulings.some(ruling => ruling.status === 'confirmed_excluded' &&
      ruling.subject_id === 'B0SYNPEER1'));
  });
});

test('verified corrected margins still over the floor need a fresh Gate-4 receipt before delivery', async () => {
  await withTempDirAsync('review-repriced-', async dir => {
    const actual = await runCorrection(dir, { feeRate: 0.25 });
    assert.equal(actual.reviews.length, 2);
    assert.equal(actual.gate4, 1);
    assert.ok(actual.reviews[1].margin[0] >= 0.3 && actual.reviews[1].margin[0] < actual.reviews[0].margin[0]);
    assert.equal(actual.saved.gate4_history[0].envelope.receipt_sha256, actual.reviews[0].sha);
    assert.equal(actual.card.review.receiptSha, actual.reviews[1].sha);
    assert.notEqual(actual.reviews[0].sha, actual.reviews[1].sha);
  });
});

test('a corrected Gate-4 cost with a measured 7.62 mm carton rescue enters packaging redesign', async () => {
  await withTempDirAsync('review-carton-', async dir => {
    const actual = await runCorrection(dir, { rescue: true, feeRate: 0.15 });
    assert.equal(actual.disposition, 'packaging_redesign_shortlist', JSON.stringify({ reviews: actual.reviews,
      margins: actual.card.score.diagnostics.economics.margin_range, rescue: actual.card.score.packaging_redesign_shortlist }));
    assert.equal(actual.status, 'parked_pending_pool');
    assert.deepEqual([actual.factoryCalls, actual.reviews.length, actual.gate4], [0, 1, 0]);
    assert.ok(actual.card.score.diagnostics.economics.margin_range[1] < 0.3);
    assert.ok(actual.card.score.packaging_redesign_shortlist);
  });
});

test('a foreign, missing or unchanged economic original leaves the signed finding pending without resubmission', async () => {
  for (const variant of [{ unbound: true, feeRate: 0.4 }, { missingRaw: true, feeRate: 0.4 }, { feeRate: 0.15 },
    { savedReview: true, feeRate: 0.15 }]) {
    await withTempDirAsync('review-pending-', async dir => {
      const actual = await runCorrection(dir, variant);
      assert.equal(actual.disposition, 'pending_evidence', JSON.stringify(variant));
      assert.deepEqual([actual.factoryCalls, actual.reviews.length, actual.gate4], [0, 1, 0]);
      assert.equal(actual.saved.gate4_history[0].envelope.receipt_sha256, actual.reviews[0].sha);
    });
  }
});

test('operator-recorded Gate-4 amendments use the same second-factory checkpoint as the asynchronous reviewer', () =>
  withInvestigation('recorded-review', async ({ dir, store, form, entry, run, record, card }) => {
    entry.step5_receipts = deepReceipts(form);
    assert.equal((await run(entry)).checkpoint?.step_id, 'Gate4');
    const { asin, price_usd } = entry.sp_api_calibration_inputs;
    const signed = await reviewed(form, dir, asin, 'pending', { entry, findingKind: 'incorrect_price_or_margin' });
    const amendedFee = makeSpApiFeesEstimate({ asin, priceUsd: price_usd, referralUsd: price_usd * 0.4, fbaUsd: 4 });
    writeFileSync(join(dir, 'amended.json'), JSON.stringify(amendedFee));
    const corrections = { form_id: form.form_id, spec_version: form.spec_version, spec_sha256: form.spec_sha256,
      raw_receipt_files: ['amended.json'], sp_api_calibration_inputs: { feesEstimateRaw: amendedFee } };
    assert.equal(record('Gate4', { ...signed, corrections }), 'next_complete_factory');
    const second = observedFactoryPrice(entry.quotes_1688[0], form, dir, 'second-manual', 65);
    const submit = () => record('next_complete_factory', { ...entry, quotes_1688: [second] });
    store.db.exec(`CREATE TEMP TRIGGER interrupted_seal BEFORE UPDATE OF decision_json ON selection_run_cards
      BEGIN SELECT RAISE(ABORT,'simulated interruption'); END`);
    assert.throws(submit, /simulated interruption/);
    assert.equal(card().next_action, 'next_complete_factory');
    store.db.exec('DROP TRIGGER interrupted_seal');
    assert.equal(submit(), 'sealed');
    const saved = card();
    assert.deepEqual([saved.gate4_delivered, saved.disposition], [0, 'hard_excluded']);
    const corrected = readCardArtifact(store.db, saved.entry_json);
    assert.equal(corrected.gate4_history[0].envelope.receipt_sha256, signed.envelope.receipt_sha256);
    assert.deepEqual(corrected.sp_api_calibration_inputs.feesEstimateRaw, amendedFee);
  }));
