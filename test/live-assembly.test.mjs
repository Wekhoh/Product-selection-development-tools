import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { openSelectionStore, sha256Hex } from '../src/store.mjs';
import { bindQuoteEvidence, selectionEvidenceFixture, selectionTaskReceipt, setQuoteDimensions } from './helpers/selection-evidence.mjs';
import { canonicalJson } from '../src/utils/objects.mjs';
import { resolveReceiptFile } from '../src/adapters/mcp-envelope.mjs';
import { makeSpApiCatalogItem, makeSpApiFeesEstimate } from './helpers/stage4-fixtures.mjs';
import { specificationSha256 } from '../src/candidate-specification.mjs';
import { BUSINESS_THRESHOLDS } from '../src/business-thresholds.mjs';
import { scoreCandidate } from '../src/scoring.mjs';
import { buildCardReviewPacket } from '../src/card-review-packet.mjs';
import { deepReceipts, investigation, reviewed, storeLead, taskLine } from './helpers/card-receipts.mjs';
import { runSelectionAgentLoop } from '../src/selection-agent-loop.mjs';
import { runCliMem, SYNTHETIC_QUOTE_IMAGE, TINY_PNG_B64, withTempDirAsync } from './helpers/test-fixtures.mjs';
import { runPhase2Cli } from '../src/phase2-cli.mjs';
import { extractItemCategoryRoot } from '../src/adapters/sellersprite.mjs';
import {
  computeSteadyStateVolumetricHeadhaul2027,
  normalizeCanonical1688QuoteInput,
  buildVerifiedComparableDemandMetric,
  buildCanonicalEvergreenScenario2027,
  preflightCandidateForPaidOpenAi,
  prepareLiveBatch,
  assembleAndCommitLiveBatch,
} from '../src/live-assembly.mjs';

const electronicsScenario = {
  id: 'electronics-fixture', quote_id: 'synthetic-quote', price_usd: 39.99,
  pkg_cm: { length_cm: 33.5, width_cm: 32, height_cm: 8.5, unit_weight_kg: 2.88 },
  fx_cny_per_usd: 7.2, goods_cny_per_unit: 53.9, is_wood_or_magnetic: true,
  fee_category: 'Consumer Electronics', referral_fraction: 0.08, return_ratio: 0.070543,
};

const fixtureProfile = JSON.parse(readFileSync(resolve('docs/design/reference-profile.r59.draft.json')));
const fixtureProduct = JSON.parse(readFileSync(resolve('fixtures/synthetic-batch.json'))).candidates[0];
function syntheticEntry(id) {
  return { candidate: { ...structuredClone(fixtureProduct), id } };
}
function runSyntheticBatch(store, entries, options = {}) {
  return assembleAndCommitLiveBatch({ store, profile: fixtureProfile,
    spec: { as_of_date: '2026-11-28', allow_synthetic_ids: true, candidates: entries }, ...options });
}

test('a flat receipt manifest and nested candidate both hard-scratch a verified $14.99 form', async () => {
  await withTempDirAsync('floor-scratch-manifest-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = investigation(store, dir, 'verified-below-floor', { items: [
        { asin: 'B0SYNPEER1', price: 14.99, monthlySales: 120, title: 'Synthetic verified product form' },
      ] });
      const { candidate, ...manifest } = entry;
      const evaluate = input => {
        const assembled = prepareLiveBatch({ store, profile: fixtureProfile, specBaseDir: dir, deferReview: true,
          spec: { as_of_date: entry.as_of_date, candidates: [input] } }).boundBatch.candidates[0];
        const score = scoreCandidate(assembled, fixtureProfile);
        const price = score.screening.conditions.find(row => row.id === 'reference_price');
        return [price.input.value, price.status, score.effective_disposition, assembled.spec_sha256];
      };
      const nested = evaluate(entry);
      assert.deepEqual(nested.slice(0, 3), [14.99, 'fail', 'hard_excluded']);
      assert.deepEqual(evaluate({ ...candidate, ...manifest }), nested);
    } finally { store.close(); }
  });
});

test('a signed price-only peer never supplies the selected form package or referral rate', async () => {
  await withTempDirAsync('priced-peer-physical-terms-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = investigation(store, dir, 'proxy-terms');
      const offer = entry.sp_api_calibration_inputs;
      offer.catalogItemRaw = makeSpApiCatalogItem({ asin: offer.asin, length: 25, width: 12, height: 10, weight: 6 });
      offer.feesEstimateRaw = makeSpApiFeesEstimate({ asin: offer.asin, priceUsd: offer.price_usd, referralUsd: offer.price_usd * 0.25, fbaUsd: 7 });
      for (const name of ['catalogItemRaw', 'feesEstimateRaw']) {
        writeFileSync(join(dir, `${entry.form.form_id}-${name}.json`), JSON.stringify(offer[name]));
      }
      const evaluate = () => {
        const card = prepareLiveBatch({ store, profile: fixtureProfile, specBaseDir: dir, deferReview: true,
          spec: { as_of_date: entry.as_of_date, candidates: [entry] } }).boundBatch.candidates[0];
        return { card, scenario: card.economics.scenarios[0] };
      };
      const baseline = evaluate();
      assert.equal(baseline.scenario.cost_ledger.referral_terms.referral_fraction, 0.25);
      assert.equal(baseline.card.peer_package_calibration.median_pkg.length_in, 25);

      const match = entry.selection_evidence.spec_matches[0];
      const output = { ...match.receipt.result.output, verdict: 'functional_comparable', comparable_for_price: true,
        comparable_for_q31: false, variant_role: 'size_or_bundle_variant', sub_form_id: 'verified-functional-base' };
      entry.selection_evidence.spec_matches[0] = taskLine('spec-matcher', match.input, { output });
      const { card, scenario } = evaluate();
      assert.equal(card.screening.reference_price_usd.value, offer.price_usd);
      assert.equal(card.screening.reference_price_usd.price_reference_only, true);
      assert.equal(scenario.package_source, 'factory_quote');
      assert.equal(scenario.cost_ledger.pkg.length_in, entry.quotes_1688[0].pkg.length_in);
      assert.equal(scenario.cost_ledger.referral_terms.referral_fraction, 0.15);
      assert.equal(card.peer_package_calibration?.median_pkg ?? null, null);
      const form = store.getCandidateForm(entry.form.form_id);
      const { packet } = buildCardReviewPacket({ form, entry, candidate: card, store, specBaseDir: dir, receiptDir: dir });
      const comparison = packet.subjects.find(subject => subject.subject_id === offer.asin);
      assert.equal(comparison.spec.price_reference_only, true);
      const spObservation = packet.evidence.find(row => row.source_ref.startsWith('SP-API '));
      assert.deepEqual(spObservation.subject_ids, [offer.asin]);
      assert.equal(JSON.parse(spObservation.summary).price_reference_only, true);
    } finally { store.close(); }
  });
});

test('V4 exact 1688 vision proves the kit and a bound Step 5 judgment scores its actual fitness', async () => {
  await withTempDirAsync('step5-existing-solution-fit-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = investigation(store, dir, 'step5-fit-card');
      const form = store.getCandidateForm(entry.form.form_id);
      const drift = () => prepareLiveBatch({ store, profile: fixtureProfile, specBaseDir: dir, deferReview: true,
        spec: { as_of_date: entry.as_of_date, candidates: [entry] } }).boundBatch.candidates[0];
      const kit = drift().judgments.existing_solution_fit;
      assert.deepEqual([kit.complete_set_verified, kit.anchor, kit.sample_check_required], [true, null, true]);

      const packets = deepReceipts(form);
      const review = packets['review-judge'].input.reviews[0];
      const input = { ...packets['review-judge'].input, item_id: 'existing_solution_fit', evidence_refs: [kit.evidence[0]] };
      const rubric = { schema_version: 1, contract: 'PainPointAndRubricJudge', item_id: input.item_id,
        status: 'supported', support_level: 'moderate', route: null,
        reason: '盒内齐套，核心收纳用途可满足。买家反馈锁扣晃动，影响搬运便利。',
        evidence_refs: [kit.evidence[0]], counter_evidence: [],
        review_citations: [{ review_id: review.review_id, sku_verified: true, variant_sku: review.variant_sku, excerpt: review.text }] };
      entry.step5_receipts = { ...packets, 'review-judge:existing_solution_fit': taskLine('review-judge', input, rubric) };
      const resolved = drift();
      assert.deepEqual([resolved.judgments.existing_solution_fit.complete_set_verified, resolved.judgments.existing_solution_fit.anchor], [true, 3]);
      assert.equal(scoreCandidate(resolved, fixtureProfile).items.find(item => item.id === input.item_id).score, 3);

      entry.step5_receipts['review-judge:existing_solution_fit'] = taskLine('review-judge', input,
        { ...rubric, support_level: 'strong', review_citations: [], reason: '齐套结构与材质符合核心使用要求，已核评价中未见功能短板。' });
      const cleanFull = drift();
      assert.deepEqual([cleanFull.judgments.existing_solution_fit.complete_set_verified, cleanFull.judgments.existing_solution_fit.anchor], [true, 4]);
      assert.equal(scoreCandidate(cleanFull, fixtureProfile).items.find(item => item.id === input.item_id).score, 4);

      entry.step5_receipts['review-judge:existing_solution_fit'] = taskLine('review-judge', input,
        { ...rubric, status: 'unknown', support_level: 'unknown', reason: '搬运松脱程度待拿样核实。' });
      const pending = drift().judgments.existing_solution_fit;
      assert.deepEqual([pending.complete_set_verified, pending.anchor, pending.sample_check_required], [true, null, true]);
    } finally { store.close(); }
  });
});

test('V4 same-screenshot mixed-SKU checkout replaces list totals with the signed regular total', async () => {
  await withTempDirAsync('mixed-sku-checkout-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const components = [{ component_id: 'unit', qty_per_saleable_set: 1 }, { component_id: 'insert', qty_per_saleable_set: 1 }];
      const entry = investigation(store, dir, 'mixed-sku-actual', { formOverrides: { saleable_set_composition: components } });
      const form = store.getCandidateForm(entry.form.form_id);
      const original = entry.quotes_1688[0];
      const skuLines = [
        { ...original.sku_lines[0], unit_price_cny: 9 },
        { ...original.sku_lines[0], sku_id: 'insert', component_id: 'insert', unit_price_cny: 7 },
      ];
      const quoteFor = (total, signedTotal = total) => {
        const quote = bindQuoteEvidence({ ...original, unit_price_cny: 16, goods_cny_total: total, sku_lines: skuLines }, form, { baseDir: dir });
        const { input, receipt } = quote.vision_receipt;
        quote.vision_receipt = taskLine('1688-vision', { ...input, listing_attributes: { ...input.listing_attributes,
          goods_first_order_promotion: false, regular_goods_cny_total: signedTotal } }, receipt.result);
        quote.ui_readback = { ...original.ui_readback, viewport_height_px: 900, quantity_field_blurred: true,
          regular_goods_cny_total: total, applied_sku_quantities: skuLines.map(line => ({ sku_id: line.sku_id, ordered_qty: line.ordered_qty })) };
        return { ...quote, form_id: form.form_id, expected_components: components };
      };
      for (const total of [1100, 0]) {
        const quote = quoteFor(total);
        const normalized = normalizeCanonical1688QuoteInput(quote, { form, baseDir: dir });
        assert.equal(normalized.quote_status, 'verified');
        assert.equal(normalized.goods_cny_total, total);
        assert.equal(normalized.regular_goods_cny_total, total);
        assert.deepEqual(normalized.sku_lines.map(line => line.unit_price_cny), [9, 7]);
        entry.quotes_1688 = [quote];
        const assemblyStore = openSelectionStore(':memory:');
        try {
          const card = prepareLiveBatch({ store: assemblyStore, profile: fixtureProfile, specBaseDir: dir, deferReview: true,
            spec: { as_of_date: entry.as_of_date, candidates: [entry] } }).boundBatch.candidates[0];
          const scenarios = scoreCandidate(card, fixtureProfile).diagnostics.economics.scenarios;
          const procurement = scenarios[0].input.cost_ledger.lines.find(line => line.id === 'procurement');
          assert.ok(Number.isFinite(procurement.amount_usd));
          assert.ok(Math.abs(procurement.amount_usd - total / (100 * quote.fx_cny_per_usd)) < 0.000001);
        } finally { assemblyStore.close(); }
      }
      assert.equal(normalizeCanonical1688QuoteInput(quoteFor(1100, 1150), { form, baseDir: dir }).quote_status, 'pending');
      const promotion = quoteFor(1100);
      promotion.ui_readback.goods_first_order_promotion = true;
      assert.equal(normalizeCanonical1688QuoteInput(promotion, { form, baseDir: dir }).quote_status, 'pending');
    } finally { store.close(); }
  });
});

function marketObservationCard(store, dir) {
  const entry = investigation(store, dir, 'market-observation-card');
  const form = store.getCandidateForm(entry.form.form_id);
  const { value: spot, target_variant_asin: asin } = entry.candidate.screening.reference_price_usd;
  const median = spot + 8;
  const high = spot + 12;
  const file = join(dir, 'keepa-' + asin + '.json');
  const keepa = JSON.parse(readFileSync(file, 'utf8'));
  function setPrices(prices) {
    Object.assign(keepa.keepa_trend.series, { buybox: prices, price: prices });
    writeFileSync(file, JSON.stringify(keepa));
  }
  setPrices(keepa.keepa_trend.ts.map((_, day) => day < 20 ? high : day < 80 ? median : spot));
  function judge({ changes = {}, bucket = 'primary_comparable', task = 'market-observation' } = {}) {
    const facts = { observed_price_usd: spot, keepa_low_usd: spot, keepa_high_usd: high,
      keepa_90d_trend: null, coupon_status: null, review_count: null, review_curve_change: null,
      key_appearance_and_dims: null, ...changes };
    return taskLine(task, {
      form_id: form.form_id, spec_version: form.spec_version, spec_sha256: form.spec_sha256,
      buyer_task: form.buyer_task, peers: [{ asin, ...facts }],
    }, {
      schema_version: 1, contract: 'MarketObservationJudge', form_id: form.form_id,
      market_summary_zh: '按实际价格曲线核验。',
      peer_observations: [{ asin, mandatory_facts: facts, qualitative_judgment: {
        bucket, include_in_primary_band: bucket === 'primary_comparable',
        keep_in_observation_bar: bucket !== 'primary_comparable', reason_zh: '已核对该同行的历史价格。',
      } }],
    });
  }
  function prepare(packet) {
    entry.selection_evidence.market_observation = packet;
    return prepareLiveBatch({ store, profile: fixtureProfile, specBaseDir: dir, deferReview: true,
      spec: { as_of_date: entry.as_of_date, candidates: [entry] } }).boundBatch.candidates[0];
  }
  return { entry, asin, spot, high, median, judge, prepare, setPrices };
}

test('dated price changes trigger the market judge on an imported investigation before sourcing continues', async () => {
  await withTempDirAsync('market-watch-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const { entry, judge, asin } = marketObservationCard(store, dir);
      const form = store.getCandidateForm(entry.form.form_id);
      entry.step5_receipts = deepReceipts(form);
      storeLead(store, form.form_id);
      const calls = [];
      await runSelectionAgentLoop({ store, profile: fixtureProfile, specBaseDir: dir, asOfDate: entry.as_of_date,
        reportDir: join(dir, 'report'), receiptStoreDir: dir, batchId: 'watch', limit: 1, maxWaves: 0,
        providers: { investigate: () => entry, workflowTask({ task, input }) {
          calls.push(task);
          assert.equal(task, 'market-observation');
          assert.ok(input.peers.some(peer => peer.asin === asin));
          return judge();
        } } });
      assert.deepEqual(calls, ['market-observation']);
    } finally { store.close(); }
  });
});

test('verified MarketObservationJudge admits a multi-run peer at its dated median and preserves the observed checkout', async () => {
  await withTempDirAsync('market-observation-pricing-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const { asin, spot, high, median, judge, prepare } = marketObservationCard(store, dir);
      const admitted = card => card.price_band_analysis.mainstream_pool.find(row => row.asin === asin);
      assert.equal(admitted(prepare(null)).keepa_dated_90d_verified, true);
      const unsigned = prepare({ ...judge(), receipt_sha256: '0'.repeat(64) });
      assert.equal(unsigned.market_observation ?? null, null);
      assert.equal(admitted(unsigned).keepa_dated_90d_verified, true);
      assert.equal(admitted(prepare(judge({ bucket: 'veteran_clearance_or_war' }))), undefined);
      for (const [task, bucket] of [['market-observation', 'primary_comparable'],
        ['market-observation-judge', 'temporary_promo'], ['market-observation', 'temporary_event_promo']]) {
        const card = prepare(judge({ task, bucket }));
        const peer = card.price_band_analysis.mainstream_pool.find(row => row.asin === asin);
        assert.ok(peer?.keepa_dated_90d_verified, task);
        assert.deepEqual(peer.keepa_steady_reference, { price_usd: median, source: 'keepa_90d_median_usd', dated_verified: true });
        assert.equal(peer.keepa_steady_provenance, 'dated_90d_keepa');
        assert.deepEqual([peer.net_price_usd, peer.observed_checkout_net_price_usd], [median, spot]);
        assert.deepEqual([peer.observed_price_min_usd, peer.observed_price_max_usd], [spot, high]);
        assert.equal(card.market_observation.peer_observations[0].asin, asin);
      }
    } finally { store.close(); }
  });
});

test('stale MarketObservationJudge facts leave fresh steady and multi-run evidence intact', async () => {
  await withTempDirAsync('market-observation-facts-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const { asin, spot, high, judge, prepare, setPrices } = marketObservationCard(store, dir);
      for (const [key, changed] of Object.entries({ observed_price_usd: spot + 1, keepa_low_usd: spot - 1, keepa_high_usd: high + 1 })) {
        const card = prepare(judge({ changes: { [key]: changed } }));
        assert.equal(card.market_observation ?? null, null);
        assert.equal(card.price_band_analysis.mainstream_pool[0]?.asin, asin);
      }
      setPrices(Array(90).fill(spot));
      const stale = prepare(judge({ bucket: 'veteran_clearance_or_war' }));
      assert.equal(stale.market_observation ?? null, null);
      assert.equal(stale.price_band_analysis.mainstream_pool[0]?.asin, asin);
      const current = prepare(judge({ bucket: 'review_anomaly_watch', changes: { keepa_high_usd: spot } }));
      assert.equal(current.price_band_analysis.mainstream_pool[0]?.ai_qualitative_bucket, 'review_anomaly_watch');
      assert.equal(current.selection_checks.keepa_peers_observed, true);
    } finally { store.close(); }
  });
});

test('card assembly retains a dated median and leaves a price-floor straddle pending', async () => {
  await withTempDirAsync('dated-median-spike-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const { spot, judge, prepare, setPrices } = marketObservationCard(store, dir);
      setPrices([...Array(89).fill(24), spot]);
      const card = prepare(judge({ changes: { keepa_low_usd: 24, keepa_high_usd: spot } }));
      const peer = card.price_band_analysis.mainstream_pool[0];
      assert.equal(peer.net_price_usd, 24);
      assert.deepEqual([peer.observed_checkout_net_price_usd, peer.observed_price_min_usd, peer.observed_price_max_usd], [spot, 24, spot]);
      assert.equal(card.screening.reference_price_usd.value, null);
      assert.equal(card.selection_hold, 'pending_evidence');
    } finally { store.close(); }
  });
});

test('monthly metadata on a search page cannot corroborate a quiet Keepa tail for its rows', async () => {
  await withTempDirAsync('price-observation-window-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const { entry, asin, spot, prepare } = marketObservationCard(store, dir);
      const keepaFile = join(dir, 'keepa-' + asin + '.json');
      const raw = JSON.parse(readFileSync(keepaFile));
      raw.keepa_trend.ts = raw.keepa_trend.ts.slice(0, -4);
      raw.keepa_trend.series = { price: raw.keepa_trend.ts.map(() => spot) };
      writeFileSync(keepaFile, JSON.stringify(raw));
      const searchFile = entry.raw_receipt_files.find(file => file.startsWith('search-page-'));
      const page = entry.demand_pages.pages[0];
      entry.demand_pages.pages = [];
      entry.demand_pages.page_files = [searchFile];
      const cardWith = metadata => {
        writeFileSync(join(dir, searchFile), JSON.stringify({ ...page, ...metadata }));
        return prepare(null);
      };
      const through = card => card.keepa_peer_facts_by_asin[asin].window_90d.through;
      const old = cardWith({ dataMode: 'MONTHLY', dataMonth: '202610' });
      assert.equal(old.metrics.purchase_demand_scale.supported, false);
      assert.equal(old.price_band_analysis, undefined);
      assert.equal(through(old), '2026-11-24');

      entry.as_of_date = '2026-11-30';
      const november = cardWith({ dataMode: 'MONTHLY', dataMonth: '202611' });
      assert.equal(november.metrics.purchase_demand_scale.supported, true);
      assert.equal(november.price_band_analysis.mainstream_pool.length, 0);
      assert.equal(through(november), '2026-11-24');

      const live = cardWith({ dataMode: 'NEAR_30_DAYS', observed_at: entry.as_of_date });
      assert.ok(live.price_band_analysis.mainstream_pool.some(peer => peer.asin === asin && peer.keepa_dated_90d_verified));
      assert.equal(through(live), entry.as_of_date);
    } finally { store.close(); }
  });
});

test('direct assembly uses the card cutoff across local midnight and checks raw observation times before writing quotes', async () => {
  await withTempDirAsync('direct-card-window-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = investigation(store, dir, 'local-midnight-card');
      entry.as_of_date = '2026-11-27';
      entry.observed_at = '2026-11-27T23:59:00+08:00';
      entry.card_as_of_date = '2026-11-28';
      const quote = entry.quotes_1688[0];
      quote.observed_at = '2026-11-27T16:02:00Z';
      const batch = { candidates: [entry], as_of_date: '2026-11-27',
        batch_started_at: '2026-11-27T23:55:00+08:00', batch_completed_at: '2026-11-28T00:03:00+08:00' };
      const prepare = () => prepareLiveBatch({ store, profile: fixtureProfile, spec: batch, specBaseDir: dir, deferReview: true });
      const prepared = prepare();
      const card = prepared.boundBatch.candidates[0];
      assert.equal(card.card_as_of_date, '2026-11-28');
      const recorded = store.getQuotesForForm(entry.form.form_id)[0];
      assert.equal(recorded.observed_at, quote.observed_at);
      assert.equal(card.evidence.find(item => item.id === recorded.vision_receipt_sha256)?.observed_at, quote.observed_at);
      assert.equal(store.getQuotesForForm(entry.form.form_id)[0].expires_at, null);
      entry.card_as_of_date = '2026-11-27';
      assert.throws(prepare, /截止日/);
      entry.card_as_of_date = '2026-11-28';
      quote.observed_at = '2026-11-27T16:03:01Z';
      assert.throws(prepare, /实采|实查/);
      delete quote.observed_at;
      assert.throws(prepare, /实采|实查/);
      assert.equal(store.getQuotesForForm(entry.form.form_id)[0].observed_at, '2026-11-27T16:02:00Z');
    } finally { store.close(); }
  });
});

test('1688 checkout records pieces when a signed set-price readback reconciles to the piece order', async () => {
  await withTempDirAsync('piece-checkout-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const composition = [{ component_id: 'unit', qty_per_saleable_set: 25 }];
      const entry = investigation(store, dir, 'pieces', { formOverrides: { saleable_set_composition: composition } });
      const form = store.getCandidateForm('pieces');
      const quote = entry.quotes_1688[0];
      Object.assign(quote, { form_id: 'pieces', goods_cny_total: 11500, unit_price_cny: 115 });
      Object.assign(quote.sku_lines[0], { qty_per_saleable_set: 25, ordered_qty: 2500, unit_price_cny: 4.60, sales_unit: '支' });
      const packet = quote.vision_receipt;
      delete packet.input.listing_attributes.sku_lines;
      Object.assign(packet.input.listing_attributes, { unit_price_cny: 115, saleable_set_composition: composition });
      packet.receipt = selectionTaskReceipt('1688-vision', packet.input, packet.receipt.result);
      packet.receipt.receipt.model = 'gpt-6.1-terra';
      packet.receipt_sha256 = sha256Hex(canonicalJson(packet.receipt));
      const read = () => normalizeCanonical1688QuoteInput(quote, { baseDir: dir, form });
      setQuoteDimensions(quote, { unit_weight_g: 120 });
      const good = read();
      assert.equal(good.quote_status, 'verified');
      assert.deepEqual(good.sku_lines, quote.sku_lines);
      assert.equal(good.actual_complete_sets, 100);
      assert.equal(good.bare_product_set_weight_g, 3000);
      quote.unit_price_cny = quote.sku_lines[0].unit_price_cny;
      assert.equal(read().quote_status, 'verified');
      quote.sku_lines[0].ordered_qty = 2499;
      assert.equal(read().quote_status, 'pending');
    } finally { store.close(); }
  });
});

test('a factory package uses measured sides and weight together or an explicit whole-package confirmation', async () => {
  await withTempDirAsync('measured-package-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = investigation(store, dir, 'package-evidence');
      const quote = entry.quotes_1688[0];
      const form = store.getCandidateForm(entry.form.form_id);
      quote.form_id = form.form_id;
      delete quote.pkg_confirmed_by_factory;
      function quoteWith(dimensions, weight) {
        const packet = quote.vision_receipt;
        Object.assign(packet.receipt.result.output.dimension_weight_findings,
          { package_dimensions_mm: dimensions, package_weight_g: weight });
        packet.receipt_sha256 = sha256Hex(canonicalJson(packet.receipt));
        return normalizeCanonical1688QuoteInput(quote, { form, baseDir: dir });
      }
      assert.equal(quoteWith(null, 1000).pkg_confirmed_by_factory, false);
      const card = prepareLiveBatch({ store, profile: fixtureProfile, specBaseDir: dir, deferReview: true,
        spec: { as_of_date: entry.as_of_date, candidates: [entry] } }).boundBatch.candidates[0];
      const scenarios = card.economics.operating_periods?.[0]?.scenarios ?? card.economics.scenarios;
      assert.equal(scenarios[0].package_source, 'sp_api_catalog');
      quote.pkg_confirmed_by_factory = true;
      assert.equal(quoteWith(null, 1000).pkg_confirmed_by_factory, false, 'the draft weight conflicts with the factory readback');
      assert.equal(quoteWith(null, null).pkg_confirmed_by_factory, true);
      quote.pkg = { length_in: 10.2362, width_in: 9.8425, height_in: 4.3307, unit_weight_lb: 1 };
      assert.equal(quoteWith('260 × 250 × 110 mm', null).pkg_confirmed_by_factory, true, 'the same dimensions in the normalized imperial units');
      delete quote.pkg_confirmed_by_factory;
      for (const draft of [quote.pkg, null]) {
        quote.pkg = draft;
        const verified = quoteWith('254 × 127 × 50.8 mm', 1000);
        assert.equal(verified.pkg_confirmed_by_factory, true);
        assert.deepEqual(verified.pkg, { length_in: 10, width_in: 5, height_in: 2, unit_weight_lb: 2.2046 });
      }
    } finally { store.close(); }
  });
});

test('a rigid bare product sets the lower bound on each sorted carton axis using only the stated clearance', async () => {
  await withTempDirAsync('rigid-carton-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = investigation(store, dir, 'rigid-carton');
      const form = store.getCandidateForm(entry.form.form_id);
      const quote = entry.quotes_1688[0];
      quote.form_id = form.form_id;
      setQuoteDimensions(quote, {
        bare_product_length_mm: 100, bare_product_width_mm: 75, bare_product_height_mm: 238,
        pkg_length_mm: 80, pkg_width_mm: 230, pkg_height_mm: 110, package_weight_g: 1000,
        packaging_trim_feasibility: 'not_feasible_bare_product_blocks',
      });
      const read = () => normalizeCanonical1688QuoteInput(quote, { form, baseDir: dir });
      for (const [clearance, expected] of [[undefined, [238, 110, 80]], [10, [248, 110, 85]]]) {
        quote.min_box_wall_clearance_mm = clearance;
        const resolved = read();
        assert.equal(resolved.pkg_confirmed_by_factory, false);
        assert.equal(resolved.package_clamped_to_bare_envelope, true);
        assert.deepEqual(['length_in', 'width_in', 'height_in'].map(key => Math.round(resolved.pkg[key] * 25.4)), expected);
      }
      delete quote.min_box_wall_clearance_mm;
      setQuoteDimensions(quote, { bare_product_length_mm: null, bare_product_width_mm: null });
      assert.deepEqual(read().outer_dimensions_mm, [238, 110, 80]);
      quote.bare_product_pkg = { width_mm: 120 };
      assert.deepEqual(read().outer_dimensions_mm, [238, 120, 80]);
      delete quote.bare_product_pkg;
      setQuoteDimensions(quote, { pkg_width_mm: 238 });
      assert.equal(read().pkg_confirmed_by_factory, true, 'a rotated carton that fits exactly');
      setQuoteDimensions(quote, { pkg_width_mm: 230, packaging_trim_feasibility: 'feasible_without_structural_risk' });
      assert.equal(read().pkg_confirmed_by_factory, true);
    } finally { store.close(); }
  });
});

test('a smaller catalog carton cannot qualify a rigid SKU whose own carton crosses the margin floor', async () => {
  await withTempDirAsync('carton-fees-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const price = fixtureProduct.screening.reference_price_usd.value;
      const items = [{ asin: 'B0SYNPEER1', price, monthlySales: 1500 },
        { asin: 'B0SYNPEER2', price, monthlySales: 1500, pkgDimensions: '15 x 8 x 4 inches', pkgWeight: '4 pounds' }];
      const entry = investigation(store, dir, 'long-rigid-kit', { items });
      entry.product_seasonality = 'seasonal';
      setQuoteDimensions(entry.quotes_1688[0], {
        bare_product_length_mm: 1200, bare_product_width_mm: 400, bare_product_height_mm: 270,
        pkg_length_mm: 1190, pkg_width_mm: 410, pkg_height_mm: 280, package_weight_g: 8000,
        packaging_trim_feasibility: 'not_feasible_bare_product_blocks',
      });
      const card = prepareLiveBatch({ store, profile: fixtureProfile, specBaseDir: dir, deferReview: true,
        spec: { as_of_date: entry.as_of_date, candidates: [entry] } }).boundBatch.candidates[0];
      const score = scoreCandidate(card, fixtureProfile);
      const primary = score.operating_periods.find(period => period.id === 'off_peak');
      const [low, high] = primary.diagnostics.economics.margin_range;
      assert.ok(low < BUSINESS_THRESHOLDS.pre_ad_margin_floor && high >= BUSINESS_THRESHOLDS.pre_ad_margin_floor);
      assert.equal(score.qualification.counts_toward_target, false);
      const scenarios = (card.economics.operating_periods?.[0] ?? card.economics).scenarios;
      const fulfillment = sc => sc.cost_ledger.lines.find(line => line.id === 'fulfillment').amount_usd;
      assert.ok(fulfillment(scenarios.find(sc => sc.package_source === 'bare_product_envelope')) >
        fulfillment(scenarios.find(sc => sc.package_source === 'sp_api_catalog')));
      const median = scenarios.find(sc => sc.package_source === 'matched_peer_median_envelope');
      assert.ok(median);
      assert.notDeepEqual(median.cost_ledger.pkg, scenarios.find(sc => sc.package_source === 'sp_api_catalog').cost_ledger.pkg);
      const peak = card.economics.operating_periods.find(period => period.id === 'peak');
      const storage = source => peak.scenarios.find(sc => sc.package_source === source).cost_ledger.lines.find(line => line.id === 'storage');
      assert.ok(storage('bare_product_envelope').amount_usd > storage('sp_api_catalog').amount_usd);
      const quote = entry.quotes_1688[0];
      delete quote.pkg;
      setQuoteDimensions(quote, { package_weight_g: null, unit_weight_g: 3000, bare_product_width_mm: null, bare_product_height_mm: null });
      const withoutGross = prepareLiveBatch({ store, profile: fixtureProfile, specBaseDir: dir, deferReview: true,
        spec: { as_of_date: entry.as_of_date, candidates: [entry] } }).boundBatch.candidates[0];
      const variants = withoutGross.economics.operating_periods[0].scenarios;
      const envelope = variants.find(sc => sc.package_source === 'bare_product_envelope');
      assert.ok(envelope);
      assert.equal(Math.round(envelope.cost_ledger.pkg.length_in * 25.4), 1200);
      assert.equal(envelope.cost_ledger.pkg.unit_weight_lb, variants.find(sc => sc.package_source === 'sp_api_catalog').cost_ledger.pkg.unit_weight_lb);
    } finally { store.close(); }
  });
});

test('listing leaf, peer leaf and fee category independently bind the catalogue package and white-label rate', async () => {
  await withTempDirAsync('category-economics-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const name = 'economics-identities';
      const asin = 'B0SYNPEER1';
      const price = fixtureProduct.screening.reference_price_usd.value;
      const entry = investigation(store, dir, name, { items: [{ asin, price, monthlySales: 1000,
        nodeLabelPath: 'Tools & Home Improvement:Cabinet Hardware:Pulls', nodeIdPath: '90000:111111',
        pkgDimensions: '12 x 8 x 4 inches', pkgWeight: '5 pounds' }], returnLeafNode: '222222', returnRatio: 0.06 });
      const calibration = entry.sp_api_calibration_inputs;
      const catalog = makeSpApiCatalogItem({ asin, length: 17.5, width: 8, height: 4, weight: 5 });
      catalog.summaries = [{ marketplaceId: 'ATVPDKIKX0DER', browseNode: '111111' }];
      const fees = makeSpApiFeesEstimate({ asin, priceUsd: price, referralUsd: Number((price * 0.1125).toFixed(2)), fbaUsd: 4 });
      Object.assign(calibration, { catalogItemRaw: catalog, feesEstimateRaw: fees });
      writeFileSync(join(dir, name + '-catalogItemRaw.json'), JSON.stringify(catalog));
      writeFileSync(join(dir, name + '-feesEstimateRaw.json'), JSON.stringify(fees));
      entry.target_leaf_node = '222222';
      const quote = entry.quotes_1688[0];
      delete quote.pkg_confirmed_by_factory;
      setQuoteDimensions(quote, { unit_weight_g: 3000 });
      const read = () => prepareLiveBatch({ store, profile: fixtureProfile, specBaseDir: dir, deferReview: true,
        spec: { as_of_date: entry.as_of_date, candidates: [entry] } }).boundBatch.candidates[0];
      const scenario = card => (card.economics.operating_periods?.[0]?.scenarios ?? card.economics.scenarios)[0];
      const card = read();
      const result = scenario(card);
      assert.equal(card.selection_checks.target_leaf_node, '222222');
      assert.equal(card.selection_checks.peer_leaf_node, '111111');
      assert.equal(card.metrics.low_return_preference?.value, 0.06);
      assert.match(result.cost_ledger.fee_category, /Tools (and|&) Home Improvement/i);
      assert.equal(result.cost_ledger.referral_terms.referral_fraction, 0.15);
      assert.equal(result.package_source, 'sp_api_catalog');
      assert.equal(result.cost_ledger.pkg.length_in, 17.5);
      assert.equal(store.getQuotesForForm(name)[0].bare_product_set_weight_g, 3000);
      assert.equal(Number(result.cost_ledger.pkg.unit_weight_lb.toFixed(4)), 6.6139);
      assert.match(result.assumptions.join(' '), /拿样|问厂/);
      entry.target_is_own_white_label = false;
      assert.equal(scenario(read()).cost_ledger.referral_terms.referral_fraction, 0.1125);
      delete entry.target_is_own_white_label;
      quote.pkg_confirmed_by_factory = true;
      const factoryScenario = scenario(read());
      assert.equal(factoryScenario.package_source, 'factory_quote');
      assert.equal(factoryScenario.cost_ledger.pkg.length_in, quote.pkg.length_in);
      assert.equal(factoryScenario.cost_ledger.pkg.unit_weight_lb, quote.pkg.weight_lb);
      assert.equal(store.getQuotesForForm(name)[0].pkg_confirmed_by_factory, true);
      delete quote.pkg_confirmed_by_factory;
      delete quote.pkg;
      delete calibration.catalogItemRaw;
      entry.raw_receipt_files = entry.raw_receipt_files.filter(file => !file.endsWith('-catalogItemRaw.json'));
      const medianScenario = scenario(read());
      assert.equal(medianScenario.package_source, 'matched_peer_median');
      assert.equal(medianScenario.cost_ledger.pkg.length_in, 12);
      assert.equal(Number(medianScenario.cost_ledger.pkg.unit_weight_lb.toFixed(4)), 6.6139);
    } finally { store.close(); }
  });
});

test('a row-only restrictions receipt inherits the ASIN recorded in the request ledger', async () => {
  await withTempDirAsync('restriction-identity-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = investigation(store, dir, 'restrictions-identity');
      const registered = { restrictions: [] };
      const lookup = asin => store.recordHistoricalAttempt({ provider: 'sp_api', tool_name: 'sp_api_read_only',
        observation_cutoff_date: entry.as_of_date, params: { endpoint: 'listingsRestrictions_getListingsRestrictions',
          parameters: { asin } }, payload_sha256: sha256Hex(canonicalJson(registered)), status: 'completed' });
      const read = () => prepareLiveBatch({ store, profile: fixtureProfile, specBaseDir: dir, deferReview: true,
        spec: { as_of_date: entry.as_of_date, candidates: [entry] } }).boundBatch.candidates[0];
      lookup('B0SYNOTHER');
      assert.throws(read, /ASIN/);
      const asin = entry.sp_api_calibration_inputs.asin;
      lookup(asin);
      assert.equal(read().sp_api_calibration.restrictions.restriction_scope, 'clear');
      delete entry.sp_api_calibration_inputs.restrictionsRaw;
      assert.equal(read().sp_api_calibration.finalist_calibration_complete, false);
      const file = entry.raw_receipt_files.find(name => name.endsWith('-restrictionsRaw.json'));
      store.recordHistoricalAttempt({ provider: 'sp_api', tool_name: 'listingsRestrictions_getListingsRestrictions',
        status: 'completed', observation_cutoff_date: entry.as_of_date, params: { asin },
        payload_sha256: sha256Hex(readFileSync(join(dir, file))), raw_artifact_path: file });
      assert.equal(read().sp_api_calibration.finalist_calibration_complete, true);
    } finally { store.close(); }
  });
});

test('Gate-4 carries admitted prices, separate Shenzhen freight and a linkless ASIN-scoped restrictions receipt', async () => {
  await withTempDirAsync('review-packet-prices-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const { entry, asin, spot, median, judge } = marketObservationCard(store, dir);
      entry.selection_evidence.market_observation = judge();
      const form = store.getCandidateForm(entry.form.form_id);
      delete entry.sp_api_calibration_inputs.restrictionsRaw;
      const file = 'spapi-rest-' + asin + '.json';
      entry.raw_receipt_files = entry.raw_receipt_files.map(name => name.endsWith('-restrictionsRaw.json') ? file : name);
      const restrictions = JSON.stringify({ restrictions: [] });
      writeFileSync(join(dir, file), restrictions);
      entry.quotes_1688[0].domestic_shipping_total_cny = 203;
      const prepare = () => prepareLiveBatch({ store, profile: fixtureProfile, specBaseDir: dir, deferReview: true,
        spec: { as_of_date: entry.as_of_date, candidates: [entry] } });
      const prepared = prepare();
      const candidate = prepared.boundBatch.candidates[0];
      assert.equal(candidate.sp_api_calibration.finalist_calibration_complete, true);
      const { packet } = buildCardReviewPacket({ form, entry, candidate, store, specBaseDir: dir, receiptDir: dir,
        evidenceReader: prepared.evidenceReader });
      const peer = packet.subjects.find(row => row.subject_id === asin);
      assert.deepEqual([peer.spec.spot_price_usd, peer.spec.keepa_90d_median_usd], [spot, median]);
      const quote = JSON.parse(packet.evidence.find(row => row.source_ref.startsWith('1688 screenshot')).summary);
      assert.equal(quote.domestic_freight_advisory_cny_total, 203);
      assert.deepEqual(quote.domestic_freight, { amount_usd: 0, status: 'not_applicable' });
      assert.match(quote.pricing_basis, /ADR-0001/);
      assert.ok(packet.evidence.some(row => row.kind === 'inference' && JSON.parse(row.summary).price_basis === 'verified_keepa_90d_median_usd'));
      const restriction = { conditionType: 'new_new', reasons: [{ links: [{ resource: 'https://example.test/approval?asin=B0SYNOTHER' }] }] };
      writeFileSync(join(dir, file), JSON.stringify({ restrictions: [restriction] }));
      assert.equal(prepare().boundBatch.candidates[0].sp_api_calibration.finalist_calibration_complete, false);
      writeFileSync(join(dir, file), restrictions);
      store.recordHistoricalAttempt({ provider: 'sp_api', tool_name: 'sp_api_read_only',
        observation_cutoff_date: entry.as_of_date, params: { endpoint: 'listingsRestrictions_getListingsRestrictions', parameters: { asin: 'B0SYNOTHER' } },
        payload_sha256: sha256Hex(restrictions), status: 'completed', raw_artifact_path: file });
      assert.equal(prepare().boundBatch.candidates[0].sp_api_calibration.finalist_calibration_complete, false);
    } finally { store.close(); }
  });
});

test('a workspace-relative ranking receipt inside the spec base directory is resolved once', async () => {
  assert.equal(resolveReceiptFile('..', 'plain.json'), resolve('..', 'plain.json'));
  await withTempDirAsync('root-relative-ranking-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = investigation(store, dir, 'qualified-path');
      const name = entry.raw_receipt_files.find(file => file.startsWith('leaf-ranking-'));
      entry.q31_page_file = relative(process.cwd(), join(dir, name));
      entry.raw_receipt_files = entry.raw_receipt_files.map(file => file === name ? entry.q31_page_file : file);
      delete entry.q31_page;
      const result = prepareLiveBatch({ store, profile: fixtureProfile, deferReview: true, specBaseDir: dir,
        spec: { as_of_date: entry.as_of_date, candidates: [entry] } }).boundBatch.candidates[0];
      assert.equal(result.selection_checks.q31_leaf_page, true);
    } finally { store.close(); }
  });
});

test('without a declared batch interval an undated quote stays pending and future observations are rejected', async () => {
  await withTempDirAsync('open-card-cutoff-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const entry = investigation(store, dir, 'unknown-observation');
      const quote = entry.quotes_1688[0];
      const prepare = () => prepareLiveBatch({ store, profile: fixtureProfile, spec: { as_of_date: entry.as_of_date,
        candidates: [entry] }, specBaseDir: dir, deferReview: true });
      delete quote.observed_at;
      entry.candidate.evidence.push('unbound-note');
      const card = prepare().boundBatch.candidates[0];
      assert.equal(card.evidence.find(item => item.id === 'unbound-note')?.observed_at ?? null, null);
      assert.equal(card.selection_checks.vision, false);
      assert.equal(store.getQuotesForForm(entry.form.form_id).length, 0);
      quote.observed_at = '2026-11-29';
      assert.throws(prepare, /截止日/);
      entry.card_as_of_date = '2999-01-02';
      assert.throws(prepare, /截止日|未来/);
      quote.observed_at = '2999-01-01T03:05:00Z';
      assert.throws(prepare, /未来|实采/);
      assert.equal(store.getQuotesForForm(entry.form.form_id).length, 0);
    } finally { store.close(); }
  });
});

async function reviewedEntry(store, dir, id, imagePaths = []) {
  const entry = investigation(store, dir, id);
  const form = store.getCandidateForm(id);
  const subject = entry.candidate.screening.reference_price_usd.target_variant_asin;
  const { envelope, packet } = await reviewed(form, dir, subject, 'included', { entry, imagePaths });
  return { ...entry, step5_receipts: deepReceipts(form), gate4_receipt: envelope,
    evidence_review_packet: packet, evidence_review_attachment_files: imagePaths.map(file => relative(dir, file)) };
}

test('the assembled batch retains its explicit delivery ledger for a later read-only export', async () => {
  await withTempDirAsync('explicit-selection-ledger-', async dir => {
    const db = join(dir, 'selection.sqlite'), output = join(dir, 'report'), batchOutPath = join(dir, 'batch.json');
    const store = openSelectionStore(db);
    const selectionLedger = { target: 7, delivered: 0, inspected: 1, new_delivered: 0, stock_delivered: 0,
      remaining: 3, deep_research: 1, dispositions: { pending_evidence: 1 }, waves: [], scratched: [] };
    try {
      const entry = investigation(store, dir, 'explicit-ledger');
      const form = store.getCandidateForm(entry.form.form_id);
      entry.step5_receipts = deepReceipts(form);
      const image = 'data:image/png;base64,' + TINY_PNG_B64;
      const patentInput = { form_id: form.form_id, spec_version: form.spec_version, spec_sha256: form.spec_sha256,
        product_label: form.label, target_spec: form.buyer_task, patent_id: 'USD900001S1',
        patent_drawing_images: [image], factory_1688_images: [image] };
      entry.step5_receipts.patents = [taskLine('patent-visual-compare', patentInput, {
        schema_version: 1, contract: 'DesignPatentVisualComparator', form_id: form.form_id, patent_id: patentInput.patent_id,
        verdict: 'distinct_appearance_low_risk', applies_to_target_spec: false, view_gaps: [],
        solid_line_claimed_features_zh: '实线保护收纳盒侧面的拉环。', visual_similarities_zh: [],
        visual_differences_zh: ['样品无拉环。'], actionable_conclusion_zh: '外观结构明显不同，拟继续核验。',
        disclaimer_zh: '公开视图比对提示，相关权利需专业复核。',
      })];
      const assembled = await runSyntheticBatch(store, [entry], { batchId: 'confirmed-batch', batchOutPath,
        reportDir: output, selectionLedger, specBaseDir: dir });
      const saved = JSON.parse(readFileSync(batchOutPath));
      assert.equal(saved.batch_id, 'confirmed-batch');
      assert.deepEqual(saved.selection_ledger, selectionLedger);
      const replayArgs = ['export-report', '--db', db, '--batch', batchOutPath, '--output', join(dir, 'copy'),
        '--profile', 'docs/design/reference-profile.r59.draft.json'];
      const replay = await runCliMem(replayArgs);
      assert.equal(replay.code, 0, replay.stderr);
      const mirror = JSON.parse(readFileSync(join(dir, 'copy', 'result.json')));
      assert.deepEqual(mirror.selection_ledger, selectionLedger);
      for (const key of ['return_cause_diagnosis', 'factory_inquiry_1688', 'patent_visual_comparisons']) {
        assert.ok(assembled.scored.candidates[0][key], key);
        assert.deepEqual(mirror.candidates[0][key], assembled.scored.candidates[0][key], key);
      }
      assert.deepEqual(readFileSync(join(dir, 'copy', 'result.json')), readFileSync(join(output, 'result.json')));
      assert.deepEqual(readFileSync(join(dir, 'copy', 'index.html')), readFileSync(join(output, 'index.html')));
      delete saved.selection_ledger;
      writeFileSync(batchOutPath, JSON.stringify(saved));
      store.db.prepare(`INSERT INTO selection_runs(batch_id,as_of_date,target,status,report_dir,delivery_json,updated_at)
        VALUES(?, '2026-11-28', 7, 'complete', ?, ?, '2026-11-28')`).run(saved.batch_id, output,
        JSON.stringify({ selection_ledger: selectionLedger, outputs: { 'result.json': assembled.result_sha256 } }));
      assert.equal((await runCliMem(replayArgs)).code, 0);
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'copy', 'result.json'))).selection_ledger, selectionLedger);
      writeFileSync(join(output, 'result.json'), '{}');
      assert.equal((await runCliMem(replayArgs)).code, 0);
      assert.equal(JSON.parse(readFileSync(join(dir, 'copy', 'result.json'))).selection_ledger.mode, 'assembly');
    } finally { store.close(); }
  });
});

test('a retained form replays its verified specification revision into an empty database', async t => {
  const existing = openSelectionStore(':memory:');
  const empty = openSelectionStore(':memory:');
  t.after(() => { existing.close(); empty.close(); });
  const entry = syntheticEntry('form-retained-version');
  const form = { form_id: entry.candidate.id, label: 'Synthetic rack', buyer_task: 'Hold tiles',
    saleable_set_composition: [{ component_id: 'rack', qty_per_saleable_set: 1 }] };
  existing.upsertCandidateForm(form);
  const revised = { ...form, grade_or_material: 'wood' };
  const saved = existing.upsertCandidateForm(revised).form;
  entry.form = { ...revised, spec_version: saved.spec_version, spec_sha256: saved.spec_sha256 };
  await runSyntheticBatch(empty, [entry]);
  await runSyntheticBatch(existing, [entry]);
  assert.equal(empty.getCandidateForm(form.form_id).spec_version, 2);
  const bundle = db => db.db.prepare('SELECT evidence_bundle_sha256 FROM evaluations').get().evidence_bundle_sha256;
  assert.equal(bundle(empty), bundle(existing));
  await assert.rejects(runSyntheticBatch(existing, [{ ...entry, form: { ...entry.form, grade_or_material: 'steel' } }]), /specification snapshot/i);
});

test('ranked evaluations retain the input and independent review of their own form', async () => {
  await withTempDirAsync('ranked-evaluations-', async dir => {
    const store = openSelectionStore(':memory:');
    const options = { specBaseDir: dir, receiptStoreDir: dir, testHooks: { allowTestDoubleReceipt: true } };
    try {
      const entries = await Promise.all(['form-z', 'form-a'].map(id => reviewedEntry(store, dir, id)));
      const batch = await runSyntheticBatch(store, entries, options);
      assert.deepEqual(batch.scored.candidates.map(c => c.candidate_id), ['form-a', 'form-z']);
      const rows = store.db.prepare('SELECT form_id, evidence_review_json, evidence_bundle_sha256 FROM evaluations').all();
      for (const row of rows) {
        const review = JSON.parse(row.evidence_review_json);
        assert.equal(review.candidate_id, row.form_id);
        assert.equal(review.validated_envelope, true);
        const single = openSelectionStore(':memory:');
        try {
          await runSyntheticBatch(single, entries.filter(entry => entry.candidate.id === row.form_id), options);
          assert.equal(row.evidence_bundle_sha256, single.db.prepare('SELECT evidence_bundle_sha256 FROM evaluations').get().evidence_bundle_sha256);
        } finally { single.close(); }
      }
      const crossed = { ...entries[0], gate4_receipt: entries[1].gate4_receipt, evidence_review_packet: entries[1].evidence_review_packet };
      await assert.rejects(runSyntheticBatch(store, [crossed], options), /Gate-4|candidate_id/);
    } finally { store.close(); }
  });
});

test('live CLI validates review images for the named form and emits an identified unavailable review when needed', async () => {
  await withTempDirAsync('assembly-review-', async dir => {
    const db = join(dir, 'selection.sqlite');
    const bytes = Buffer.from(TINY_PNG_B64, 'base64');
    writeFileSync(join(dir, 'original.png'), bytes);
    writeFileSync(join(dir, 'different.png'), Buffer.concat([bytes, Buffer.from('different')]));
    const entries = [];
    const store = openSelectionStore(db);
    try {
      for (const [id, image] of [['matched', 'original.png'], ['changed', 'different.png'], ['missing', 'gone.png'], ['unreviewed', null]]) {
        const form = { form_id: id, label: id, buyer_task: 'Hold a sample', saleable_set_composition: [{ component_id: 'unit', qty_per_saleable_set: 1 }] };
        const { form: saved } = store.upsertCandidateForm(form);
        const entry = { ...syntheticEntry(id), form };
        entry.candidate.screening.reference_price_usd = { value: null, matched_spec: false };
        if (image) {
          entry.evidence_review_attachment_files = [image];
          entry.evidence_review = { candidate_id: id, form_spec_sha256: saved.spec_sha256, attachment_sha256s: [sha256Hex(bytes)], status: 'ready' };
        }
        entries.push(entry);
      }
    } finally { store.close(); }
    const spec = join(dir, 'spec.json');
    writeFileSync(spec, JSON.stringify({ as_of_date: '2026-11-28', candidates: entries }));
    const out = await runCliMem(['assemble-live-batch', '--spec', spec, '--db', db, '--allow-synthetic', '--report-dir', join(dir, 'report')]);
    assert.equal(out.code, 0, out.stderr);
    const stored = openSelectionStore(db);
    try {
      const rows = stored.db.prepare('SELECT form_id, evidence_review_json FROM evaluations').all();
      const reviews = new Map(rows.map(row => [row.form_id, JSON.parse(row.evidence_review_json)]));
      assert.equal(reviews.get('matched')?.execution_status, 'not_submitted');
      assert.equal(reviews.get('changed')?.execution_status, 'not_submitted');
      assert.equal(reviews.get('missing')?.execution_status, 'stale_packet_mismatch');
      assert.equal(reviews.get('unreviewed')?.execution_status, 'not_submitted');
      assert.equal(reviews.size, entries.length);
      for (const [id, review] of reviews) {
        assert.equal(review.candidate_id, id);
        assert.equal(review.validated_envelope, false);
      }
    } finally { stored.close(); }
  });
});

test('unverified old review-judge spellings cannot overwrite the current verified Step 5 receipt', async () => {
  await withTempDirAsync('review-alias-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      const judge = { status: 'inspected_none', reason: 'Unsupported legacy assertion.' };
      writeFileSync(join(dir, 'judge.json'), JSON.stringify({ result: judge }));
      const keys = ['review_judgment_file', 'review_judge_file', 'review_judgment', 'review_judge'];
      const entries = keys.map(key => {
        const entry = investigation(store, dir, key);
        const packets = deepReceipts(store.getCandidateForm(key));
        return { ...entry, step5_receipts: packets, qualitative_inputs: {
          [key]: key.endsWith('_file') ? 'judge.json' : { result: judge },
        } };
      });
      const { batch } = await runSyntheticBatch(store, entries, { specBaseDir: dir });
      for (const cand of batch.candidates) {
        const observed = cand.judgments.feasible_light_differentiation;
        assert.equal(observed.anchor, 1);
        assert.match(observed.reason, /Tighten the latch/);
      }
    } finally { store.close(); }
  });
});

test('a private batch export rereads each review image before checking its saved execution receipt', async () => {
  await withTempDirAsync('assembly-review-export-', async dir => {
    const dbPath = join(dir, 'selection.sqlite');
    const batchOutPath = join(dir, 'snapshots', 'batch.json');
    const store = openSelectionStore(dbPath);
    const entries = [];
    try {
      for (const id of ['first', 'second']) {
        const bytes = Buffer.concat([Buffer.from(TINY_PNG_B64, 'base64'), Buffer.from(id)]);
        const file = join(dir, `private-${id}.png`);
        writeFileSync(file, bytes);
        entries.push(await reviewedEntry(store, dir, id, [file]));
      }
      await runSyntheticBatch(store, entries, { specBaseDir: dir, receiptStoreDir: dir, testHooks: { allowTestDoubleReceipt: true },
        batchOutPath, reportDir: join(dir, 'original') });
    } finally { store.close(); }
    const args = ['export-report', '--db', dbPath, '--batch', batchOutPath, '--output', join(dir, 'report'),
      '--profile', 'docs/design/reference-profile.r59.draft.json'];
    const verified = [];
    const hooks = { verifyReceiptFn: envelope => {
      verified.push(envelope.candidate_id);
      return { verified: true };
    } };
    const first = await runCliMem(args, hooks);
    assert.equal(first.code, 0, first.stderr);
    assert.deepEqual(verified.sort(), ['first', 'second'], 'both intact images reached the execution-receipt verifier');
    for (const name of ['result.json', 'index.html', 'receipt.json']) {
      assert.doesNotMatch(readFileSync(join(dir, 'report', name), 'utf8'), /private-(?:first|second)\.png/);
    }
    writeFileSync(join(dir, 'private-first.png'), readFileSync(join(dir, 'private-second.png')));
    verified.length = 0;
    const changed = await runCliMem(args, hooks);
    assert.equal(changed.code, 0, changed.stderr);
    assert.deepEqual(verified, ['second'], 'replacing one image does not invalidate its neighbouring card');
    assert.match(readFileSync(join(dir, 'report', 'index.html'), 'utf8'), /matching current per-candidate attachment digests/);
  });
});

test('provider receipts reconcile historical units by content, including explicit zero and missing billing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'billing-'));
  const store = openSelectionStore(':memory:');
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  const receipts = {
    'sif-overview.json': { data: { _quota: { costThisCall: 3 } } },
    'ss-free.json': { _billing: { chargedUnits: 0 } },
    'ss-legacy.json': { billing: { billing: { chargedUnits: 4 } } },
    'ss-missing.json': { data: { items: [] } },
    'ss-trailer.json': JSON.stringify({ items: [] }) + '\n' + JSON.stringify({ _billing: { chargedUnits: 2 } }),
  };
  for (const [name, value] of Object.entries(receipts)) writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
  const entries = [{ ...syntheticEntry('form-usage'), raw_receipt_files: Object.keys(receipts) }];
  const run = () => runSyntheticBatch(store, entries, { specBaseDir: dir });
  await run();
  store.db.exec("UPDATE api_request_ledger SET ss_mcp_units=1, sif_units=0, billing_status='known' WHERE account_scope='live-assembly'");
  // The next replay has fewer input files. Only the original content may reconcile an older row.
  entries[0].raw_receipt_files = ['ss-free.json', 'ss-missing.json'];
  const original = store.db.prepare("SELECT payload_sha256 FROM api_request_ledger WHERE raw_artifact_path = 'ss-free.json'").get();
  store.recordHistoricalAttempt({ account_scope: 'other-scope', provider: 'sellersprite', tool_name: 'test_receipt',
    observation_cutoff_date: '2026-11-28', params: {}, payload_sha256: original.payload_sha256, ss_mcp_units: 7 });
  await run();
  const rows = store.db.prepare("SELECT raw_artifact_path, billing_status, ss_mcp_units, sif_units FROM api_request_ledger WHERE account_scope='live-assembly' ORDER BY raw_artifact_path").all();
  assert.deepEqual(rows.map(Object.values), [
    ['sif-overview.json', 'known', 0, 3], ['ss-free.json', 'known', 0, 0], ['ss-legacy.json', 'known', 4, 0],
    ['ss-missing.json', 'unknown_not_exposed', 0, 0], ['ss-trailer.json', 'known', 2, 0],
  ]);
  assert.equal(store.db.prepare("SELECT ss_mcp_units FROM api_request_ledger WHERE account_scope='other-scope'").get().ss_mcp_units, 7);
  writeFileSync(join(dir, 'ss-trailer.json'), JSON.stringify({ _billing: { chargedUnits: 8 } }));
  await run();
  assert.equal(store.db.prepare("SELECT ss_mcp_units FROM api_request_ledger WHERE raw_artifact_path='ss-trailer.json'").get().ss_mcp_units, 2);
});

test('discovery replays bind leads to original byte-verified request IDs and account for the receipt once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'discovery-replay-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = 'sif-discovery.json';
  const bytes = JSON.stringify({ rows: [], _quota: { costThisCall: 3 } }, null, 2) + '\n';
  writeFileSync(join(dir, file), bytes);
  const source = { attempt_id: 'original-discovery', raw_artifact_path: file, payload_sha256: sha256Hex(Buffer.from(bytes)),
    provider: 'sif', tool_name: 'keyword_opportunities', account_scope: 'synthetic-source', observation_cutoff_date: '2026-11-27',
    billing_status: 'known', sif_units: 3 };
  const lead = { lead_id: 'source-lead', source_channel: 'keyword_library', source_ref: 'synthetic discovery source',
    phrase_or_title: 'synthetic storage kit', observed_at: '2026-11-27', disposition: 'product' };
  const entry = { ...syntheticEntry('form-discovery-source'), raw_receipt_files: [file], leads: [{ ...lead, source_attempt_id: source.attempt_id }] };
  const run = (store, receipt = source) => runSyntheticBatch(store, [entry], { specBaseDir: dir,
    spec: { as_of_date: '2026-11-28', allow_synthetic_ids: true, discovery_source_receipts: [receipt], candidates: [entry] } });
  for (const hasProxy of [false, true]) {
    const store = openSelectionStore(':memory:');
    t.after(() => store.close());
    let untouched;
    if (hasProxy) {
      store.recordHistoricalAttempt({ ...source, attempt_id: 'other-scope-proxy', account_scope: 'another-scope',
        payload_sha256: sha256Hex(JSON.stringify({ _quota: { costThisCall: 3 }, rows: [] })) });
      untouched = store.getAttempt('other-scope-proxy');
      store.upsertRawLead(lead);
    }
    const assembly = await run(store);
    assert.equal(assembly.scored.selection_ledger.mode, 'assembly');
    assert.equal(assembly.scored.selection_ledger.inspected, 1);
    assert.deepEqual(assembly.scored.selection_ledger.waves, [{ directions: {
      1: 'has_leads', 2: 'not_scheduled', 3: 'not_scheduled', 4: 'not_scheduled', 5: 'not_scheduled',
    } }]);
    const original = store.getAttempt(source.attempt_id);
    assert.equal(original.payload_sha256, source.payload_sha256);
    assert.equal(original.sif_units, hasProxy ? 0 : 3);
    assert.equal(store.getLeadsForForm(entry.candidate.id)[0].source_attempt_id, source.attempt_id);
    await run(store);
    assert.deepEqual(store.getAttempt(source.attempt_id), original);
    if (hasProxy) assert.deepEqual(store.getAttempt('other-scope-proxy'), untouched);
    assert.equal(store.db.prepare('SELECT sum(sif_units) AS n FROM api_request_ledger').get().n, 3);
    await assert.rejects(run(store, { ...source, payload_sha256: 'a'.repeat(64) }), /hash|sha256/i);
    store.recordHistoricalAttempt({ ...source, attempt_id: 'conflicting-source', payload_sha256: 'b'.repeat(64) });
    await assert.rejects(run(store, { ...source, attempt_id: 'conflicting-source' }), /hash|sha256/i);
    assert.throws(() => store.upsertRawLead({ ...lead, source_attempt_id: 'conflicting-source' }), /source_attempt_id/);
  }
});

test('the saleable-unit ledger applies the explicit electronics referral and freight terms and unsigned preflight stays closed', () => {
  for (const scenario of [electronicsScenario, { ...electronicsScenario,
    surcharge_cny_per_kg: 2, order_units: 200, carton_count: 20, weight_per_carton_kg: 31, collection_rate: 0.01,
  }]) {
    const { calculation } = buildCanonicalEvergreenScenario2027(scenario);
    const preflight = preflightCandidateForPaidOpenAi({ reference_price_usd: 39.99, scenarios: [scenario] });
    if (scenario === electronicsScenario) {
      assert.equal((calculation.margin * 100).toFixed(2), '34.35');
      assert.equal(preflight.eligible_for_paid_openai, false);
    } else {
      assert.equal(buildCanonicalEvergreenScenario2027(scenario).cost_ledger.headhaul.weight_per_carton_kg, 31);
    }
    assert.equal(preflight.stop_reason, 'missing_source_receipts');
    assert.ok(Number.isFinite(calculation.margin));
  }
});

test('missing category returns leave revenue, return fees and paid preflight pending', () => {
  for (const return_ratio of [null, undefined]) {
    const scenario = { ...electronicsScenario, return_ratio };
    const { cost_ledger, calculation } = buildCanonicalEvergreenScenario2027(scenario);
    assert.equal(cost_ledger.refund_fraction, null);
    assert.equal(cost_ledger.physical_return_fraction, null);
    const returns = cost_ledger.lines.find(line => line.id === 'returns_processing');
    assert.deepEqual([returns.status, returns.amount_usd], ['pending', null]);
    assert.equal(calculation.net_revenue_usd, null);
    assert.equal(calculation.margin, null);
    const preflight = preflightCandidateForPaidOpenAi({ reference_price_usd: 39.99, scenarios: [scenario] });
    assert.equal(preflight.eligible_for_paid_openai, false);
    assert.equal(preflight.stop_reason, 'missing_source_receipts');
  }
});

test('Canonical src/live-assembly.mjs & CLI assemble-live-batch close M6 #1-#10 structurally with zero shadow scripts', async () => {
  // M6 #2: Volumetric weight (42 x 27 x 7 cm = 1.323 kg) beats actual weight (0.730 kg)
  const hh = computeSteadyStateVolumetricHeadhaul2027({
    pkg_cm: { length_cm: 42, width_cm: 27, height_cm: 7, unit_weight_kg: 0.730 },
    fx_cny_per_usd: 6.7152,
    order_units: 100,
    is_wood_or_magnetic: false,
  });
  assert.ok(Math.abs(hh.volumetric_kg_per_unit - 1.323) < 1e-6);
  assert.ok(Math.abs(hh.chargeable_kg_per_unit - 1.323) < 1e-6, 'Must bill volumetric 1.323 kg, never 0.730 kg actual');
  assert.ok(hh.amount_usd > (0.730 * 11.0) / 6.7152 + 0.5, 'Headhaul USD must reflect volumetric weight + bond');

  // M6 #1 & #10: Unverified accessories stay pending (0 complete sets), and undated quotes get expires_at: null
  const incompleteQuote = normalizeCanonical1688QuoteInput({
    quote_id: 'q-syn-incomplete-50pc',
    form_id: 'form-syn-press',
    factory_id: 'fac-press-1',
    supplier_name: '某木制品厂',
    unit_price_cny: 42,
    order_units: 100,
    fx_cny_per_usd: 6.7152,
    pkg: { length_in: 15, width_in: 11, height_in: 4, unit_weight_lb: 4.5 },
    observed_at: '2026-11-28',
    expires_at: '2026-12-28', // Artificial expiry without supplier_stated_expiry: true must be cleared to null!
    vision_inspection: {
      spec_match_verdict: 'mismatch',
      component_gaps: ['图示仅见 19 件与 35 件，未核实 50 件齐套配件'],
    },
  });
  assert.equal(incompleteQuote.expires_at, null, 'M6 #10: Undated 1688 quote must have expires_at: null');
  assert.equal(incompleteQuote.actual_complete_sets, 0, 'M6 #1: Unverified kit accessories cannot claim 100 complete sets');
  assert.notEqual(incompleteQuote.quote_status, 'verified');

  const toteForm = { form_id: 'form-syn-tote', product_family_key: 'syn-tote', label: '合成帆布陶艺包',
    buyer_task: 'Carry pottery tools upright', leaf_node_path: '111111',
    saleable_set_composition: [{ component_id: 'tote', qty_per_saleable_set: 1 }] };
  const toteScope = { ...toteForm, spec_version: 1, spec_sha256: specificationSha256(toteForm) };
  const observedQuote = bindQuoteEvidence({
    quote_id: 'q-syn-tote-ok',
    redacted_screenshot_path: SYNTHETIC_QUOTE_IMAGE,
    form_id: 'form-syn-tote',
    factory_id: 'fac-tote-1',
    supplier_name: '某帆布箱包厂',
    unit_price_cny: 70,
    order_units: 100,
    fx_cny_per_usd: 6.7152,
    pkg: { length_cm: 42, width_cm: 27, height_cm: 7, unit_weight_kg: 0.730 },
    pkg_confirmed_by_factory: true,
    observed_at: '2026-11-01',
    accessories_verified_complete: true,
    ui_readback: { logged_in: true, viewport_width_px: 1600, selected_sku_row_visible: true,
      settlement_bar_visible: true, applied_quantity_confirmed: true },
    vision_inspection: { spec_match_verdict: 'match', component_gaps: [] },
    raw_readback_ref: 'rb-syn-tote-1', offer_id: 'offer-tote', sku_label: '帆布包一套',
    goods_cny_total: 7000, sku_lines: [{ offer_id: 'offer-tote', sku_id: 'tote-single', component_id: 'tote', qty_per_saleable_set: 1,
      ordered_qty: 100, moq_qty: 100, pack_multiple: 1, unit_price_cny: 70, regular_goods_promo_false: true }],
  }, toteScope);
  const verifiedQuote = normalizeCanonical1688QuoteInput(observedQuote, { form: toteScope });
  assert.equal(verifiedQuote.expires_at, null);
  assert.equal(verifiedQuote.quote_status, 'verified');
  assert.equal(verifiedQuote.actual_complete_sets, 100);

  // M6 #5: Truncated pagination (both flat hasMore and native SellerSprite page.hasMore) stays unsupported;
  // full multi-page [P1(hasMore:true, nextCursor:40), P2(cursor:40, hasMore:false)] deduplicates row.parent and strips excluded ASINs
  const truncatedDemand = buildVerifiedComparableDemandMetric({
    pages: [{
      page: { cursor: 0, nextCursor: 40, hasMore: true },
      items: [
        { asin: 'B0SYNMAN01', parent: 'B0SYNPAR01', monthlySales: 500, title: 'Beechwood Umbrella Yarn Swift' },
      ],
    }],
    excluded_asins: [],
    evidence: ['ev-ss-1'],
  });
  assert.equal(truncatedDemand.supported, false, 'M6 #5: Unfetched page 2 (page.hasMore=true) must not claim supported full demand');

  const gappedMultiPage = buildVerifiedComparableDemandMetric({
    pages: [
      { page: { cursor: 0, nextCursor: 40, hasMore: true }, items: [{ asin: 'B0SYNMAN01', parent: 'B0SYNPAR01', monthlySales: 500 }] },
      { page: { cursor: 80, hasMore: false }, items: [{ asin: 'B0SYNMAN02', parent: 'B0SYNPAR02', monthlySales: 100 }] },
    ],
    excluded_asins: [],
    evidence: ['ev-ss-gap'],
  });
  assert.equal(gappedMultiPage.supported, false, 'M6 #5: Skipped intermediate cursor page must stay unsupported');

  const cleanDemand = buildVerifiedComparableDemandMetric({
    sort: 'monthly_sales_desc',
    pages: [
      {
        page: { cursor: 0, nextCursor: 40, hasMore: true },
        items: [
          { asin: 'B0SYNMAN01', parent: 'B0SYNPAR01', monthlySales: 900, title: 'Beechwood Umbrella Yarn Swift - Natural' },
          { asin: 'B0SYNELEC1', parent: 'B0SYNELECP', monthlySales: 391, title: 'Electric Yarn Ball Winder' },
          { asin: 'B0SYNCOMB1', parent: 'B0SYNCOMBP', monthlySales: 290, title: 'Swift and Ball Winder Combo Kit' },
        ],
      },
      {
        page: { cursor: 40, hasMore: false },
        items: [
          { asin: 'B0SYNMAN02', parent: 'B0SYNPAR01', monthlySales: 120, title: 'Beechwood Umbrella Yarn Swift - Walnut' },
          { asin: 'B0SYNMAN03', parent: 'B0SYNPAR03', monthlySales: 85, title: 'Tabletop Wooden Umbrella Swift' },
        ],
      },
    ],
    excluded_asins: ['B0SYNELEC1', 'B0SYNCOMB1'],
    evidence: ['ev-ss-full'],
  });
  assert.equal(cleanDemand.supported, true, 'Multi-page [P1(hasMore:true), P2(hasMore:false)] must be supported');
  assert.equal(cleanDemand.value, 985, 'M6 #5: Must deduplicate row.parent (max(900,120)=900 + 85 = 985) and exclude electric/combo ASINs');

  // M6 #7: < 30% Gate-1B candidate hard-blocked before paid post-Gate-1B OpenAI calls
  const gateStop = preflightCandidateForPaidOpenAi({
    form_id: 'form-syn-lowmargin',
    reference_price_usd: 35.99,
    scenarios: [{
      price_usd: 35.99,
      pkg: { length_in: 14, width_in: 10, height_in: 4, unit_weight_lb: 4.5 },
      goods_cny_per_unit: 95,
      fx_cny_per_usd: 6.7152,
      fee_category: 'Home and Kitchen',
      return_ratio: 0.04,
    }],
  });
  assert.equal(gateStop.eligible_for_paid_openai, false);
  assert.equal(gateStop.stop_reason, 'missing_source_receipts');

  const browseOnly = { ...electronicsScenario, fee_category: 'Arts, Crafts & Sewing' };
  const browseCosts = buildCanonicalEvergreenScenario2027(browseOnly).calculation;
  assert.ok(browseCosts.pending_lines.includes('returns_processing'));
  assert.equal(browseCosts.margin, null);
  assert.equal(preflightCandidateForPaidOpenAi({ reference_price_usd: 39.99, scenarios: [browseOnly] }).stop_reason, 'missing_source_receipts');

  // End-to-end assembleAndCommitLiveBatch + CLI assemble-live-batch (#3 peer ruling, #4 zero margin divergence, #6 exact bids, #8/#9 trademark & SP-API hard ban, #10 2026-12-02 re-eval)
  const tmpDir = mkdtempSync(join(tmpdir(), 'live-asm-'));
  try {
    const synBatch = JSON.parse(readFileSync(resolve('fixtures/synthetic-batch.json'), 'utf8'));
    const mkBaseCand = (id, label) => {
      const c = structuredClone(synBatch.candidates[0]);
      c.id = id;
      c.label = label;
      return c;
    };

    // Candidate 1: Viable tote with volumetric weight + peer comparability ruling excluding $66.99 birch peer (#2, #3, #4, #6, #10)
    const candTote = mkBaseCand('form-syn-tote', '合成帆布陶艺包');
    candTote.screening.reference_price_usd = {
      value: 39.99,
      supported_price_range: [39.99, 39.99],
      unit: 'USD',
      evidence: ['synthetic-evidence'],
      matched_spec: true,
      target_variant_asin: 'B0SYNTOTE1',
      fulfillment_channel: 'FBA',
      sales_history_supported: true,
    };

    // Candidate 2: Proven trademark conflict (#8) -> must be excluded
    const candTm = mkBaseCand('form-syn-tm-conflict', '合成商标冲突款');

    // Candidate 3: SP-API US category sale prohibition (#9) -> must be excluded
    const candSpBan = mkBaseCand('form-syn-sp-ban', '合成禁售限制款');

    const dbPath = join(tmpDir, 'live-asm.sqlite');
    const reportDir = join(tmpDir, 'report');
    const batchOutPath = join(tmpDir, 'assembled.batch.json');
    const specPath = join(tmpDir, 'live-spec.json');
    const photo = Buffer.from(TINY_PNG_B64, 'base64');
    writeFileSync(join(tmpDir, 'exhibit.png'), photo);
    const rawSsReceiptPath = join(tmpDir, 'raw-ss-tote.json');
    writeFileSync(rawSsReceiptPath, JSON.stringify({
      billing: { chargedUnits: 1, remainingUnits: 450 },
      data: {
        page: { cursor: 0, hasMore: false, size: 40 },
        items: [
          { asin: 'B0SYNTOTE1', parent: 'B0SYNTOTE1', price: 39.99, monthlySales: 420, title: 'Synthetic Canvas Pottery Tool Tote', availableDate: '2023-01-01', fulfillment: 'FBA' },
          { asin: 'B0SYNBIRCH', parent: 'B0SYNBIRCH', price: 66.99, monthlySales: 110, title: 'Synthetic Birch Peer', availableDate: '2023-01-01', fulfillment: 'FBA' },
          { asin: 'B0SYNSPBAN', parent: 'B0SYNSPBAN', price: 40.00, monthlySales: 50, title: 'Synthetic Restricted Item' },
        ],
      },
    }, null, 2));

    candTote.bids.entries = [{ query: 'pottery tool bag', volume: { value: 1200 }, sellersprite: { value: 0.63, low: 0.54, high: 0.72 } }];
    const toteProof = selectionEvidenceFixture({
      dir: tmpDir, candidate: candTote, form: toteScope,
      asOfDate: '2026-12-02', items: JSON.parse(readFileSync(rawSsReceiptPath, 'utf8')).data.items, excluded: ['B0SYNSPBAN', 'B0SYNBIRCH'], returnRatio: 0.0369,
    });
    const parcel = toteProof.sp_api_calibration_inputs.catalogItemRaw.dimensions[0].package;
    for (const [side, cm] of Object.entries({ length: 42, width: 27, height: 7 })) parcel[side] = { value: cm, unit: 'centimeters' };
    parcel.weight = { value: 0.73, unit: 'kilograms' };
    writeFileSync(join(tmpDir, toteForm.form_id + '-catalogItemRaw.json'), JSON.stringify(toteProof.sp_api_calibration_inputs.catalogItemRaw));
    const evidenceDb = openSelectionStore(':memory:');
    let trademarkEntry, restrictionEntry;
    try {
      trademarkEntry = investigation(evidenceDb, tmpDir, candTm.id);
      const form = evidenceDb.getCandidateForm(candTm.id);
      const packets = deepReceipts(form);
      const rights = packets['rights-prescreen'];
      const output = structuredClone(rights.receipt.result);
      output.trademark_conflicts = { status: 'proven_conflict', prescreen_completed: true, registry_unavailable: false,
        summary: '命中目标规格在期注册图形商标。', citations: [{ title: 'USPTO Reg', url: 'https://www.uspto.gov/trademarks',
          identifier: 'RN7777777', applies_to_target_spec: true, legal_status: 'active' }] };
      packets['rights-prescreen'] = taskLine('rights-prescreen', rights.input, output);
      trademarkEntry.step5_receipts = packets;
      restrictionEntry = investigation(evidenceDb, tmpDir, candSpBan.id);
      const asin = restrictionEntry.sp_api_calibration_inputs.asin;
      restrictionEntry.sp_api_calibration_inputs.restrictionsRaw = { asin, restrictions: [{ conditionType: 'new_new',
        reasons: [{ reasonCode: 'NOT_ELIGIBLE', message: 'This product type is prohibited from sale in the US marketplace.' }] }] };
      writeFileSync(join(tmpDir, candSpBan.id + '-restrictionsRaw.json'), JSON.stringify(restrictionEntry.sp_api_calibration_inputs.restrictionsRaw));
    } finally { evidenceDb.close(); }
    writeFileSync(specPath, JSON.stringify({
      as_of_date: '2026-12-02', // Tests M6 #10: quotes observed 2026-11-01 with expires_at: null remain valid on 2026-12-02!
      batch_id: 'syn-live-20261128',
      allow_synthetic_ids: true,
      raw_receipt_files: ['raw-ss-tote.json'],
      candidates: [
        {
          candidate: candTote,
          ...toteProof,
          target_variant_main_image: { asin: 'B0SYNTOTE1', file: 'exhibit.png', sha256: sha256Hex(photo) },
          raw_receipt_files: ['raw-ss-tote.json', ...toteProof.raw_receipt_files],
          form: toteForm,
          leads: [{
            lead_id: 'ld-syn-tote-kw',
            source_channel: 'keyword_library',
            source_ref: 'https://www.sellersprite.com/syn-tote',
            phrase_or_title: 'pottery tool tote bag',
            observed_at: '2026-11-28',
            disposition: 'product',
          }],
          quotes_1688: [{ ...observedQuote, redacted_screenshot_path: 'exhibit.png', redacted_webp_sha256: sha256Hex(photo) }],
          scenario_builders: [
            {
              id: 'sc-tote-3999',
              quote_id: 'q-syn-tote-ok',
              target_variant_asin: 'B0SYNTOTE1',
              fee_category: 'Home and Kitchen',
              evidence: ['synthetic-evidence'],
            },
          ],
          exact_cpc_entries: [
            { query: 'pottery tool bag', monthly_volume: 1200, exact_bid_usd: 0.63, bid_min_usd: 0.54, bid_max_usd: 0.72, source: 'sellersprite', evidence: ['synthetic-evidence'] },
          ],
          demand_pages: {
            sort: 'monthly_sales_desc',
            page_files: ['raw-ss-tote.json'],
            excluded_asins: ['B0SYNSPBAN'],
            niche: 'Synthetic Canvas Pottery Tool Tote',
            period: '2026-10-30/2026-11-28',
            evidence: ['synthetic-evidence'],
          },
          peer_comparability_rulings: [
            { peer_asin: 'B0SYNBIRCH', status: 'confirmed_excluded', source: 'owner_audit', reason: '异材质桦木款，剔除同规格定价上限' },
          ],
        },
        trademarkEntry,
        restrictionEntry,
      ],
    }, null, 2));

    let cliOut = '';
    let cliErr = '';
    const code = await runPhase2Cli(
      ['assemble-live-batch', '--db', dbPath, '--spec', specPath, '--report-dir', reportDir, '--batch-out', batchOutPath],
      { stdout: { write: s => { cliOut += s; } }, stderr: { write: s => { cliErr += s; } } },
    );
    assert.equal(code, 0, cliErr || cliOut);

    const firstReceipt = JSON.parse(readFileSync(join(reportDir, 'receipt.json')));
    const mirrorDir = join(tmpDir, 'mirror');
    const mirrored = await runCliMem(['export-report', '--db', dbPath, '--batch', batchOutPath, '--output', mirrorDir,
      '--profile', 'docs/design/reference-profile.r59.draft.json', '--verify-result', firstReceipt.result_sha256,
      '--verify-html', firstReceipt.html_sha256]);
    assert.equal(mirrored.code, 0, mirrored.stderr);
    const mirroredHtml = readFileSync(join(mirrorDir, 'index.html'), 'utf8');
    assert.match(mirroredHtml, /亚马逊目标变体主图/);
    assert.match(mirroredHtml, /1688 选定规格与百套结算截图/);
    assert.ok(mirroredHtml.includes(TINY_PNG_B64));

    const reportResult = JSON.parse(readFileSync(join(reportDir, 'result.json'), 'utf8'));
    const toteScored = reportResult.candidates.find(c => c.candidate_id === 'form-syn-tote');
    const tmScored = reportResult.candidates.find(c => c.candidate_id === 'form-syn-tm-conflict');
    const spBanScored = reportResult.candidates.find(c => c.candidate_id === 'form-syn-sp-ban');

    const marginOf = c => c.diagnostics?.economics?.margin_range ?? c.operating_periods?.[0]?.diagnostics?.economics?.margin_range ?? null;
    const toteMarginRange = marginOf(toteScored);
    assert.ok(Array.isArray(toteMarginRange), 'Expected tote margin_range array');

    // M6 #3: $66.99 birch scenario excluded from active margin upper bound (~57.5% excluded -> ~31.1% active)
    assert.ok(toteMarginRange[1] < 0.40, `M6 #3: Excluded $66.99 birch peer must not inflate margin upper bound above 40% (got ${toteMarginRange[1]})`);
    const toteExpected = buildCanonicalEvergreenScenario2027({ id: 'tote-check', quote_id: observedQuote.quote_id,
      price_usd: 39.99, pkg_cm: observedQuote.pkg, fx_cny_per_usd: 6.7152, goods_cny_per_unit: 70,
      fee_category: 'Home and Kitchen', return_ratio: 0.0369 }).calculation.margin;
    assert.equal((toteMarginRange[0] * 100).toFixed(2), (toteExpected * 100).toFixed(2));
    assert.equal(toteMarginRange[0], toteMarginRange[1], 'Only the canvas quote and its surviving visual peer set the margin.');

    // M6 #5 + #6: Demand metric scores cleanly in scoring.mjs AND exact CPC bounds preserved on canonical cand.bids
    const demandScoredItem = (toteScored.items ?? toteScored.operating_periods?.[0]?.items ?? []).find(it => it.id === 'purchase_demand_scale');
    assert.equal(demandScoredItem?.status, 'scored', `Expected purchase_demand_scale to be scored, got ${JSON.stringify(demandScoredItem)}`);
    assert.equal(demandScoredItem?.input?.value, 420);
    const assembledBatch = JSON.parse(readFileSync(batchOutPath, 'utf8'));
    const toteBuilt = assembledBatch.candidates.find(c => c.id === 'form-syn-tote');
    assert.deepEqual(toteBuilt.exact_cpc_bounds_summary[0].raw_bid_range_usd, [0.54, 0.72]);
    assert.equal(toteBuilt.bids.entries[0].sellersprite.low, 0.54);
    assert.equal(toteBuilt.bids.entries[0].sellersprite.high, 0.72);
    assert.equal(toteBuilt.bids.entries[0].sellersprite.value, 0.63);

    // M6 #8 & #9: Proven trademark conflict AND SP-API US sale prohibition both exclude the candidate
    assert.equal(tmScored.queue, 'excluded', 'M6 #8: Proven trademark conflict must exclude candidate');
    assert.equal(tmScored.qualification.counts_toward_target, false);
    assert.equal(spBanScored.queue, 'excluded', 'M6 #9: SP-API US category sale ban must exclude candidate');
    assert.equal(spBanScored.qualification.counts_toward_target, false);

    // M6 #4 & #10: SQLite calibration_tracking margin_range matches report/result.json to 1e-12, and quote expires_at is null
    const stCheck = openSelectionStore(dbPath, { readOnly: true });
    try {
      const calRows = stCheck.listCalibrationTracking({ batch_id: 'syn-live-20261128' });
      assert.equal(calRows.length, 3);
      for (const sc of reportResult.candidates) {
        const cal = calRows.find(r => r.form_id === sc.candidate_id);
        assert.ok(cal, `Missing calibration_tracking row for ${sc.candidate_id}`);
        assert.deepEqual(
          cal.pre_ad_margin_range,
          marginOf(sc),
          `M6 #4: Zero divergence required between report/result.json and calibration_tracking on ${sc.candidate_id}`,
        );
      }
      const savedQuotes = stCheck.getQuotesForForm('form-syn-tote');
      assert.equal(savedQuotes[0].expires_at, null, 'M6 #10: Persisted quote must have expires_at === null');
      assert.equal(stCheck.getSummary().quota.ss_mcp_units, 1, 'Raw SellerSprite receipt must be auto-ledgered once without shadow scripts');
    } finally {
      stCheck.close();
    }

    // M6 #1 & #10 SQLite in-place remediation: if a prior shadow script wrote a hardcoded expires_at or premature
    // verified complete-kit status on the same quote_id, re-running assemble-live-batch remediates the SQLite row.
    const stDirty = openSelectionStore(dbPath);
    try {
      stDirty.db.prepare(
        `UPDATE sourcing_quotes_1688 SET expires_at = '2026-12-01', quote_status = 'verified', actual_complete_sets = 100 WHERE quote_id = 'q-syn-tote-ok'`,
      ).run();
    } finally {
      stDirty.close();
    }
    const specRemediate = JSON.parse(readFileSync(specPath, 'utf8'));
    specRemediate.candidates[0].quotes_1688 = [{
      ...observedQuote,
      redacted_screenshot_path: 'exhibit.png',
      accessories_verified_complete: false,
      supplier_stated_expires_at: null,
    }];
    writeFileSync(specPath, JSON.stringify(specRemediate, null, 2));

    let remErr = '';
    const remCode = await runPhase2Cli(
      ['assemble-live-batch', '--db', dbPath, '--input', specPath],
      { stdout: { write: () => {} }, stderr: { write: s => { remErr += s; } } },
    );
    assert.equal(remCode, 0, remErr);

    const stVerifyRem = openSelectionStore(dbPath, { readOnly: true });
    try {
      const remQuote = stVerifyRem.getQuoteById('q-syn-tote-ok');
      assert.equal(remQuote.expires_at, null, 'M6 #10: Existing SQLite quote expires_at must be remediated to null');
      assert.equal(remQuote.quote_status, 'pending', 'M6 #1: Unverified accessories quote must be remediated to pending');
      assert.equal(remQuote.actual_complete_sets, 0);
    } finally {
      stVerifyRem.close();
    }

    // Two-line SellerSprite MCP receipt (`{payload}\n{"billing":{...}}`) + per-candidate raw_receipt_files auto-union:
    const twoLineReceiptPath = join(tmpDir, 'raw-ss-two-line.json');
    const twoLinePayload = `${JSON.stringify({
      dataMode: 'NEAR_30_DAYS',
      items: [
        { asin: 'B0SYNTTE01', parent: 'B0SYNTTP01', units: 320, price: 42.99 },
        { asin: 'B0SYNTTE02', parent: 'B0SYNTTP02', units: 210, price: 45.99 },
        { asin: 'B0SYNBIRCH', parent: 'B0SYNBIRCH', units: 100, price: 66.99 },
      ],
      page: { cursor: 1, nextCursor: null, hasMore: false },
    })}\n${JSON.stringify({ billing: { chargedUnits: 1, remainingUnits: 474, requestId: 'syn-req-2line' } })}\n`;
    writeFileSync(twoLineReceiptPath, twoLinePayload, 'utf8');

    const twoLineSpecPath = join(tmpDir, 'two-line-spec.json');
    writeFileSync(twoLineSpecPath, JSON.stringify({
      batch_id: 'syn-two-line-20261128',
      as_of_date: '2026-11-28',
      candidates: [
        {
          candidate: {
            ...candTote,
            newcomer_cohort: {
              ...(candTote.newcomer_cohort ?? {}),
              qualified_members: [],
            },
            screening: {
              ...(candTote.screening ?? {}),
              reference_price_usd: {
                value: 42.99,
                target_variant_asin: 'B0SYNTTE01',
                evidence: ['raw-ss-two-line.json'],
              },
            },
          },
          raw_receipt_files: ['raw-ss-two-line.json'],
          quotes_1688: [{ ...observedQuote, redacted_screenshot_path: 'exhibit.png' }],
          scenario_builders: [
            {
              id: 'scen-tote-2line',
              label: '同材质帆布托特包（双行回执）',
              peer_asin: 'B0SYNTTE01',
              quote_id: 'q-syn-tote-ok',
              price_usd: 42.99,
              pkg_cm: { length_cm: 42, width_cm: 27, height_cm: 7, unit_weight_kg: 0.73 },
              fx_cny_per_usd: 6.7152,
              goods_cny_per_unit: 70,
              fee_category: 'Home and Kitchen',
              return_ratio: 0.0369,
              evidence: ['raw-ss-two-line.json'],
            },
          ],
          demand_pages: {
            sort: 'monthly_sales_desc',
            page_files: ['raw-ss-two-line.json'],
            excluded_asins: ['B0SYNBIRCH'],
            niche: 'Synthetic Two-Line Tote',
            period: '2026-10-30/2026-11-28',
            evidence: ['raw-ss-two-line.json'],
          },
        },
      ],
    }, null, 2));

    let twoLineErr = '';
    const twoLineCode = await runPhase2Cli(
      ['assemble-live-batch', '--db', dbPath, '--input', twoLineSpecPath],
      { stdout: { write: () => {} }, stderr: { write: s => { twoLineErr += s; } } },
    );
    assert.equal(twoLineCode, 0, `Two-line MCP receipt must ingest cleanly without shadow scripts: ${twoLineErr}`);
    assert.equal(
      extractItemCategoryRoot({ rootCategory: '165793011', rootCategoryLabel: 'Toys & Games' }),
      extractItemCategoryRoot({ categoryId: 'toys-and-games' }),
      'SellerSprite keepa_trend numeric rootCategory + rootCategoryLabel must match asin_detail categoryId slug',
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sales-floor termination needs a sorted, contiguous monthly-sales receipt', () => {
  const get = (end, overrides = {}, sort = 'monthly_sales_desc') => buildVerifiedComparableDemandMetric({
    sort, pages: [{ page: { cursor: 0, hasMore: true, ...overrides }, items: [{ asin: 'A', monthlySales: end }] }],
  });
  assert.equal(get(9).pagination_stopped_at_tail_floor, true);
  assert.equal(get(9).value, 9);
  assert.equal(get(10).supported, false);
  assert.equal(get(null).supported, false);
  const missingTail = buildVerifiedComparableDemandMetric({
    sort: 'monthly_sales_desc',
    pages: [{ page: { cursor: 0, hasMore: true }, items: [
      { asin: 'A', monthlySales: 0 }, { asin: 'B', monthlySales: null },
    ] }],
  });
  assert.equal(missingTail.pagination_stopped_at_tail_floor, false);
  assert.equal(get(9, { cursor: 40 }).supported, false);
  assert.equal(get(9, { hasMore: false }, 'rank').supported, false);
});

test('hand-entered margins cannot authorize paid Step 5', () => {
  const result = preflightCandidateForPaidOpenAi({
    form_id: 'synthetic-form', reference_price_usd: 49.99, scenarios: [{ margin: 0.75 }],
  });
  assert.equal(result.eligible_for_paid_openai, false);
});

test('per-right aggregation never lets a low-risk USD design patent wipe out an active US utility patent conflict, and 1-3 seller >=$45 surfaces Stage-2 oligopoly warning', async () => {
  const { resolveStage1QualitativeJudgments } = await import('../src/raw-ingest.mjs');
  // 1) Low-risk USD design comparison + active US utility patent citation -> stays proven_conflict (anchor 0, NEVER 3/3!)
  const mixedRights = resolveStage1QualitativeJudgments({
    evidence: ['ev-rights'],
    rights_prescreen: {
      specific_design_rights: {
        status: 'proven_conflict',
        prescreen_completed: true,
        registry_unavailable: false,
        summary: '同时检索到一项不相似外观专利与一项有效发明专利结构冲突。',
        citations: [
          { right_type: 'us_design_patent', jurisdiction: 'US', identifier: 'USD999888S1', title: 'Ornamental Tray', url: 'https://patents.google.com/patent/USD999888S1/en', applies_to_target_spec: true, legal_status: 'active' },
          { right_type: 'us_utility_patent', jurisdiction: 'US', identifier: 'US10993532B2', title: 'Locking Cam Mechanism', url: 'https://patents.google.com/patent/US10993532B2/en', applies_to_target_spec: true, legal_status: 'active' },
        ],
      },
      trademark_conflicts: { status: 'no_public_hit_observed', prescreen_completed: true, registry_unavailable: false, summary: '无冲突。', citations: [] },
      applicable_public_requirements: { status: 'no_public_hit_observed', prescreen_completed: true, registry_unavailable: false, frameworks_checked: ['CPSC'], summary: '无强制认证。', citations: [] },
    },
    patent_visual_comparisons: [
      { patent_id: 'USD999888S1', patent_legal_status: 'active', verdict: 'distinct_appearance_low_risk', applies_to_target_spec: false, view_gaps: [] },
    ],
  });
  assert.equal(mixedRights.judgments.specific_design_rights.anchor, 0);
  assert.equal(mixedRights.judgments.specific_design_rights.proven_conflict, true);

  // 2) Clean public rights with 1-3 sellers and >= $45 reference price emits Stage-2 oligopoly patent warning tag
  const oligopolyClean = resolveStage1QualitativeJudgments({
    evidence: ['ev-clean'],
    market_seller_count: 2,
    reference_price_usd: 49.99,
    rights_prescreen: {
      specific_design_rights: { status: 'no_public_hit_observed', prescreen_completed: true, registry_unavailable: false, summary: '初查无命中。', citations: [] },
      trademark_conflicts: { status: 'no_public_hit_observed', prescreen_completed: true, registry_unavailable: false, summary: '无冲突。', citations: [] },
      applicable_public_requirements: { status: 'no_public_hit_observed', prescreen_completed: true, registry_unavailable: false, frameworks_checked: ['CPSC'], summary: '正常。', citations: [] },
    },
  });
  assert.equal(oligopolyClean.judgments.specific_design_rights.anchor, 3);
  assert.ok(oligopolyClean.objective_tags.includes('寡头高利·二阶段专利预警'));
});

test('Astra #4, #6, #8, #9, #13, #14: tiered referral calibration, file-quote settlement readback, foreign/URL patent guards, wood surcharge crossing, and rigid bare-product trim guard', async () => {
  const { resolveStage1QualitativeJudgments, ingestTrialSpecification } = await import('../src/raw-ingest.mjs');
  const { parseRightsPreScreenResult } = await import('../src/openai/workflow-tasks.mjs');
  const { normalizeCanonical1688QuoteInput } = await import('../src/live-assembly.mjs');
  const { applySelectionHold } = await import('../src/selection-holds.mjs');
  const { scoreCandidate } = await import('../src/scoring.mjs');
  const { observedFactoryPrice } = await import('./helpers/card-receipts.mjs');

  // #8: Foreign EP1234567B1 patent citation alongside missing-drawing USD1081148S1 must NOT hard-eliminate US candidate
  const epPlusUsd = resolveStage1QualitativeJudgments({
    evidence: ['ev-ep-usd'],
    rights_prescreen: {
      specific_design_rights: {
        status: 'proven_conflict',
        prescreen_completed: true,
        registry_unavailable: false,
        summary: 'Found USD1081148S1 and EP1234567B1.',
        citations: [
          { right_type: 'us_design_patent', jurisdiction: 'US', identifier: 'USD1081148S1', title: 'Tray', url: 'https://patents.google.com/patent/USD1081148S1/en', applies_to_target_spec: true, legal_status: 'active' },
          { right_type: 'us_utility_patent', jurisdiction: 'other', identifier: 'EP1234567B1', title: 'European Patent', url: 'https://patents.google.com/patent/EP1234567B1/en', applies_to_target_spec: true, legal_status: 'active' },
        ],
      },
      trademark_conflicts: { status: 'no_public_hit_observed', prescreen_completed: true, registry_unavailable: false, summary: 'Clean.', citations: [] },
      applicable_public_requirements: { status: 'no_public_hit_observed', prescreen_completed: true, registry_unavailable: false, frameworks_checked: ['CPSC'], summary: 'Clean.', citations: [] },
    },
  });
  assert.notEqual(epPlusUsd.judgments.specific_design_rights.proven_conflict, true);
  assert.equal(epPlusUsd.judgments.specific_design_rights.anchor, null);

  // #9: v1 rights citation with identifier=null and USD1081148S1 in URL upcasts as us_design_patent (pending drawings, NOT utility hard-kill)
  const parsedUrlUsd = parseRightsPreScreenResult({
    output_text: JSON.stringify({
      schema_version: 1,
      contract: 'RightsAndCompliancePreScreener',
      specific_design_rights: {
        status: 'proven_conflict',
        prescreen_completed: true,
        registry_unavailable: false,
        summary: 'Matched USD1081148S1 via URL.',
        citations: [{
          title: 'US Design Patent',
          url: 'https://patents.google.com/patent/USD1081148S1/en',
          identifier: null,
          applies_to_target_spec: true,
          legal_status: 'active',
        }],
      },
      trademark_conflicts: { status: 'no_public_hit_observed', prescreen_completed: true, registry_unavailable: false, summary: 'Clean.', citations: [] },
      applicable_public_requirements: { status: 'no_public_hit_observed', prescreen_completed: true, registry_unavailable: false, frameworks_checked: ['CPSC'], summary: 'Clean.', citations: [] },
      trade_duty_alerts: { status: 'no_public_hit_observed', prescreen_completed: true, registry_unavailable: false, summary: 'Clean.', citations: [] },
      disclaimer: '本结论仅为公开信息初步排查提示，不构成最终法律放行或正式法律意见。',
    }),
  });
  const urlUsdJudg = resolveStage1QualitativeJudgments({
    evidence: ['ev-url-usd'],
    rights_prescreen: parsedUrlUsd.output,
  });
  assert.notEqual(urlUsdJudg.judgments.specific_design_rights.proven_conflict, true);
  assert.equal(urlUsdJudg.judgments.specific_design_rights.anchor, null);

  await withTempDirAsync('astra-4-6-13-14-', async dir => {
    const store = openSelectionStore(':memory:');
    try {
      // #6: File-backed 1688 quote with complete settlement ui_readback stays verified (100 sets)
      const q6Entry = investigation(store, dir, 'file-settlement-quote');
      const q6Form = store.getCandidateForm('file-settlement-quote');
      const rawQ6 = structuredClone(q6Entry.quotes_1688[0]);
      rawQ6.form_id = 'file-settlement-quote';
      rawQ6.ui_readback = {
        ...rawQ6.ui_readback,
        quantity_field_blurred: true,
        viewport_height_px: 900,
        regular_goods_cny_total: rawQ6.goods_cny_total,
        applied_sku_quantities: rawQ6.sku_lines.map(l => ({ sku_id: l.sku_id, ordered_qty: l.ordered_qty })),
      };
      const normQ6 = normalizeCanonical1688QuoteInput(rawQ6, { baseDir: dir, form: q6Form });
      assert.equal(normQ6.quote_status, 'verified', `Expected verified, got ${normQ6.quote_status} (${normQ6.settlement_readback_issue})`);
      assert.equal(normQ6.actual_complete_sets, 100);

      // #4: Electronics Accessories tiered referral ($200 -> $23 observed, $80 evaluated -> 15% = $12, margin < 30%)
      const eaEntry = investigation(store, dir, 'elec-acc-80', {
        formOverrides: { canonical_fee_category: 'Electronics Accessories' },
        returnRatio: 0.04,
      });
      eaEntry.candidate.screening.reference_price_usd.value = 80;
      eaEntry.quotes_1688[0] = observedFactoryPrice(eaEntry.quotes_1688[0], store.getCandidateForm('elec-acc-80'), dir, 'fac-ea', 260);
      Object.assign(eaEntry.quotes_1688[0].pkg, { length_in: 10, width_in: 6, height_in: 2, weight_lb: 0.8, unit_weight_lb: 0.8 });
      const sp200 = {
        asin: eaEntry.sp_api_calibration_inputs.asin,
        price_usd: 200,
        catalogItemRaw: eaEntry.sp_api_calibration_inputs.catalogItemRaw,
        feesEstimateRaw: makeSpApiFeesEstimate({ asin: eaEntry.sp_api_calibration_inputs.asin, priceUsd: 200, referralUsd: 23, fbaUsd: 5.41 }),
        restrictionsRaw: { restrictions: [] },
      };
      writeFileSync(join(dir, 'elec-acc-80-fees200.json'), JSON.stringify(sp200.feesEstimateRaw));
      eaEntry.sp_api_calibration_inputs = sp200;
      eaEntry.raw_receipt_files.push('elec-acc-80-fees200.json');
      writeFileSync(join(dir, 'keepa-' + sp200.asin + '.json'), JSON.stringify((await import('./helpers/test-fixtures.mjs')).makeDatedKeepaReceipt({
        asin: sp200.asin, startDate: '2026-08-31', priceUsd: 80,
      })));
      eaEntry.demand_pages.pages[0].items[0].price = 80;
      writeFileSync(join(dir, 'search-page-elec-acc-80.json'), JSON.stringify(eaEntry.demand_pages.pages[0]));
      const eaPrep = prepareLiveBatch({
        store,
        profile: fixtureProfile,
        specBaseDir: dir,
        deferReview: true,
        spec: { batch_id: 'ea-b1', as_of_date: '2026-11-28', allow_synthetic_ids: true, candidates: [eaEntry] },
      });
      const eaSc80 = eaPrep.boundBatch.candidates[0].economics.scenarios[0];
      assert.ok(eaSc80.margin.value < 0.30, `Expected Electronics Accessories $80 margin < 0.30 (29.51%), got ${eaSc80.margin.value}`);

      // #13: Unknown wood/magnet status with 30.07% base / 29.70% surcharge flags wood_or_magnet_sensitivity_crosses_30pct
      const wmEntry = investigation(store, dir, 'wood-unknown-cross', {
        formOverrides: { contains_wood_or_bamboo: undefined, contains_magnet: undefined },
        returnRatio: 0.03,
      });
      wmEntry.physical_spec = { material: 'ABS 仿胡桃木纹' };
      wmEntry.candidate.screening.reference_price_usd.value = 39.99;
      wmEntry.demand_pages.pages[0].items[0].price = 39.99;
      writeFileSync(join(dir, 'search-page-wood-unknown-cross.json'), JSON.stringify(wmEntry.demand_pages.pages[0]));
      writeFileSync(join(dir, 'keepa-' + wmEntry.sp_api_calibration_inputs.asin + '.json'), JSON.stringify((await import('./helpers/test-fixtures.mjs')).makeDatedKeepaReceipt({
        asin: wmEntry.sp_api_calibration_inputs.asin, startDate: '2026-08-31', priceUsd: 39.99,
      })));
      wmEntry.quotes_1688[0] = observedFactoryPrice(wmEntry.quotes_1688[0], store.getCandidateForm('wood-unknown-cross'), dir, 'fac-wm', 92);
      wmEntry.quotes_1688[0].fx_cny_per_usd = 7.0;
      wmEntry.quotes_1688[0].pkg = { length_cm: 20, width_cm: 16, height_cm: 8, unit_weight_kg: 1.0 };
      const wmPrep = prepareLiveBatch({
        store,
        profile: fixtureProfile,
        specBaseDir: dir,
        deferReview: true,
        spec: { batch_id: 'wm-b1', as_of_date: '2026-11-28', allow_synthetic_ids: true, candidates: [wmEntry] },
      });
      const wmSc = wmPrep.boundBatch.candidates[0].economics.scenarios[0];
      assert.equal(wmSc.wood_or_magnet_sensitivity_crosses_30pct, true);
      assert.ok(wmSc.cost_ledger.assumptions.some(a => a.includes('跨 30% 底线须拿样确认')));

      // #14: Rigid flush bare product (416 x 303 x 210 mm) inside 16.5 x 12 x 8.3 in box cannot enter packaging_redesign_shortlist
      const rgEntry = investigation(store, dir, 'rigid-bare-210mm', {
        formOverrides: { canonical_fee_category: 'Home and Kitchen', contains_wood_or_bamboo: false, contains_magnet: false },
        returnRatio: 0.04,
      });
      rgEntry.candidate.screening.reference_price_usd.value = 49.99;
      rgEntry.demand_pages.pages[0].items[0].price = 49.99;
      writeFileSync(join(dir, 'search-page-rigid-bare-210mm.json'), JSON.stringify(rgEntry.demand_pages.pages[0]));
      writeFileSync(join(dir, 'keepa-' + rgEntry.sp_api_calibration_inputs.asin + '.json'), JSON.stringify((await import('./helpers/test-fixtures.mjs')).makeDatedKeepaReceipt({
        asin: rgEntry.sp_api_calibration_inputs.asin, startDate: '2026-08-31', priceUsd: 49.99,
      })));
      const rgForm = store.getCandidateForm('rigid-bare-210mm');
      const rgQ1 = observedFactoryPrice(rgEntry.quotes_1688[0], rgForm, dir, 'fac-rg-1', 40);
      const rgQ2 = observedFactoryPrice(rgEntry.quotes_1688[0], rgForm, dir, 'fac-rg-2', 40);
      for (const q of [rgQ1, rgQ2]) {
        q.pkg = { length_in: 16.5, width_in: 12, height_in: 8.3, unit_weight_lb: 4.2 };
        q.vision_receipt.receipt.result.output.dimension_weight_findings = {
          ...q.vision_receipt.receipt.result.output.dimension_weight_findings,
          bare_product_length_mm: 416,
          bare_product_width_mm: 303,
          bare_product_height_mm: 210,
          packaging_trim_feasibility: 'not_feasible_bare_product_blocks',
        };
        q.vision_receipt.receipt = selectionTaskReceipt('1688-vision', q.vision_receipt.input, q.vision_receipt.receipt.result);
        q.vision_receipt.receipt.receipt.model = 'gpt-6.1-terra';
        q.vision_receipt.receipt_sha256 = sha256Hex(canonicalJson(q.vision_receipt.receipt));
      }
      rgEntry.quotes_1688 = [rgQ1, rgQ2];
      rgEntry.sp_api_calibration_inputs.price_usd = 49.99;
      const rgPrep = prepareLiveBatch({
        store,
        profile: fixtureProfile,
        specBaseDir: dir,
        deferReview: true,
        spec: { batch_id: 'rg-b1', as_of_date: '2026-11-28', allow_synthetic_ids: true, candidates: [rgEntry] },
      });
      const rgCand = rgPrep.boundBatch.candidates[0];
      const rgScore = scoreCandidate(rgCand, fixtureProfile);
      applySelectionHold(rgCand, rgScore);
      assert.notEqual(rgCand.selection_hold, 'packaging_redesign_shortlist');
      assert.equal(rgCand.packaging_redesign_shortlist, undefined);
    } finally {
      store.close();
    }
  });
});
