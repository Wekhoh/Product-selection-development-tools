import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { openSelectionStore, sha256Hex } from '../src/store.mjs';
import { bindQuoteEvidence, selectionEvidenceFixture, selectionTaskReceipt, setQuoteDimensions } from './helpers/selection-evidence.mjs';
import { canonicalJson } from '../src/utils/objects.mjs';
import { resolveReceiptFile } from '../src/adapters/mcp-envelope.mjs';
import { makeSpApiCatalogItem, makeSpApiFeesEstimate } from './helpers/stage4-fixtures.mjs';
import { specificationSha256 } from '../src/candidate-specification.mjs';
import { BUSINESS_THRESHOLDS } from '../src/business-thresholds.mjs';
import { scoreCandidate } from '../src/scoring.mjs';
import { buildCardReviewPacket, cardEconomicsSha256 } from '../src/card-review-packet.mjs';
import { makeSingleSkuCheckout } from './helpers/checkout-fixtures.mjs';
import { renderReport } from '../src/report.mjs';
import { deepReceipts, investigation, observedFactoryPrice, reviewed, storeLead, taskLine, withMemoryStore } from './helpers/card-receipts.mjs';
import { runSelectionAgentLoop } from '../src/selection-agent-loop.mjs';
import { selectionObservationWindow } from '../src/observations.mjs';
import { deriveSelectionReference, selectionQuoteSet, readSelectionEvidence, verifiedSelectionQuote, verifiedSelectionRows } from '../src/selection-evidence.mjs';
import {
  loadR59Profile, loadSyntheticBatch, makeDatedKeepaReceipt, runCliMem, SYNTHETIC_QUOTE_IMAGE, TINY_PNG_B64, withTempDirAsync,
} from './helpers/test-fixtures.mjs';
import { deriveSelectionPricing, resolveStage1QualitativeJudgments } from '../src/raw-ingest.mjs';
import { extractItemCategoryRoot } from '../src/adapters/sellersprite.mjs';
import {
  computeSteadyStateVolumetricHeadhaul2027,
  normalizeCanonical1688QuoteInput,
  buildVerifiedComparableDemandMetric,
  buildCanonicalEvergreenScenario2027,
  preflightCandidateForPaidOpenAi,
  prepareLiveBatch,
  assembleAndCommitLiveBatch,
  syncFormGate1BLifecycle,
} from '../src/live-assembly.mjs';

const electronicsScenario = {
  id: 'electronics-fixture', quote_id: 'synthetic-quote', price_usd: 39.99,
  pkg_cm: { length_cm: 33.5, width_cm: 32, height_cm: 8.5, unit_weight_kg: 2.88 },
  fx_cny_per_usd: 7.2, goods_cny_per_unit: 53.9, is_wood_or_magnetic: true,
  fee_category: 'Consumer Electronics', referral_fraction: 0.08, return_ratio: 0.070543,
};

const fixtureProfile = loadR59Profile();
const fixtureProduct = loadSyntheticBatch().candidates[0];
function syntheticEntry(id) {
  return { candidate: { ...structuredClone(fixtureProduct), id } };
}
function runSyntheticBatch(store, entries, options = {}) {
  return assembleAndCommitLiveBatch({ store, profile: fixtureProfile,
    spec: { as_of_date: '2026-11-28', allow_synthetic_ids: true, candidates: entries }, ...options });
}
function prepareEntry(store, dir, entry, batch = { as_of_date: entry.as_of_date }) {
  return prepareLiveBatch({
    store, profile: fixtureProfile, specBaseDir: dir, deferReview: true,
    spec: { ...batch, candidates: [entry] },
  });
}
function prepareOneCard(store, dir, entry, batch) {
  return prepareEntry(store, dir, entry, batch).boundBatch.candidates[0];
}

function checkout(store, dir, id, composition) {
  const formOverrides = composition ? { saleable_set_composition: composition } : {};
  const entry = investigation(store, dir, id, { formOverrides });
  const form = store.getCandidateForm(id);
  const [quote] = entry.quotes_1688;
  function normalize(offer) {
    return normalizeCanonical1688QuoteInput({ form_id: id, ...offer }, { form, baseDir: dir });
  }
  return { entry, form, quote, normalize };
}
test('a flat receipt manifest and nested candidate both hard-scratch a verified $14.99 form', async () => {
  await withMemoryStore('floor-scratch-manifest-', async (store, dir) => {
    const entry = investigation(store, dir, 'verified-below-floor', { items: [
      { asin: 'B0SYNPEER1', price: 14.99, monthlySales: 120, title: 'Synthetic verified product form' },
    ] });
    const { candidate, ...manifest } = entry;
    const evaluate = input => {
      input.stage1_inputs = [{ asin: 'B0SYNPEER1' }];
      input.spec_match_inputs = [{ asin: 'B0SYNPEER1' }];
      const assembled = prepareOneCard(store, dir, input, { as_of_date: entry.as_of_date });
      assert.equal(assembled.stage1_inputs, undefined);
      assert.equal(assembled.spec_match_inputs, undefined);
      assert.equal(input.spec_match_inputs[0].asin, 'B0SYNPEER1');
      const score = scoreCandidate(assembled, fixtureProfile);
      const price = score.screening.conditions.find(row => row.id === 'reference_price');
      return [price.input.value, price.status, score.effective_disposition, assembled.spec_sha256];
    };
    const nested = evaluate(entry);
    assert.deepEqual(nested.slice(0, 3), [14.99, 'fail', 'hard_excluded']);
    assert.deepEqual(evaluate({ ...candidate, ...manifest }), nested);
  });
});

test('a rescan binds the selected regular price to its own fee receipt despite a stale price hint', async () => {
  await withMemoryStore('selected-price-', async (store, dir) => {
    const entry = investigation(store, dir, 'selected-price');
    const calibration = entry.sp_api_calibration_inputs;
    const regular = calibration.price_usd;
    const stale = regular + 8;
    calibration.price_usd = stale;
    writeFileSync(join(dir, 'other-price.json'), JSON.stringify(makeSpApiFeesEstimate({
      asin: calibration.asin, priceUsd: stale, referralUsd: stale * 0.15, fbaUsd: 4,
    })));
    entry.raw_receipt_files.unshift('other-price.json');
    const read = () => prepareOneCard(store, dir, entry);
    const card = read();
    assert.equal(card.screening.reference_price_usd.value, regular);
    assert.equal(card.sp_api_calibration.fee_calibration.listing_price_usd, regular);
    assert.equal(card.selection_checks.finalist_calibrated, true);
    entry.raw_receipt_files = entry.raw_receipt_files.filter(name => !name.endsWith('-feesEstimateRaw.json'));
    assert.equal(read().selection_checks.finalist_calibrated, false);
  });
});

test('a signed price-only peer never supplies the selected form package or referral rate', async () => {
  await withMemoryStore('priced-peer-physical-terms-', async (store, dir) => {
    const entry = investigation(store, dir, 'proxy-terms');
    const offer = entry.sp_api_calibration_inputs;
    offer.catalogItemRaw = makeSpApiCatalogItem({ asin: offer.asin, length: 25, width: 12, height: 10, weight: 6 });
    offer.catalogItemRaw.attributes.size = [
      { value: 'S - 160cm', marketplace_id: 'A1PA6795UKMFR9' },
      { value: 'M - 180cm', marketplace_id: 'ATVPDKIKX0DER' },
    ];
    offer.feesEstimateRaw = makeSpApiFeesEstimate({ asin: offer.asin, priceUsd: offer.price_usd, referralUsd: offer.price_usd * 0.25, fbaUsd: 7 });
    for (const name of ['catalogItemRaw', 'feesEstimateRaw']) {
      writeFileSync(join(dir, `${entry.form.form_id}-${name}.json`), JSON.stringify(offer[name]));
    }
    const evaluate = () => {
      const card = prepareOneCard(store, dir, entry);
      return { card, scenario: card.economics.scenarios[0] };
    };
    const baseline = evaluate();
    assert.equal(baseline.scenario.cost_ledger.referral_terms.referral_fraction, 0.25);
    assert.equal(baseline.card.peer_package_calibration.median_pkg.length_in, 25);

    const match = entry.selection_evidence.spec_matches[0];
    const output = { ...match.receipt.result.output, verdict: 'functional_comparable', comparable_for_price: true,
      comparable_for_q31: false, variant_role: 'size_or_bundle_variant', sub_form_id: 'verified-functional-base' };
    entry.selection_evidence.spec_matches[0] = taskLine('spec-matcher', match.input, { output });
    const unmeasured = evaluate();
    assert.equal(unmeasured.scenario.cost_ledger, undefined);
    assert.equal(unmeasured.card.peer_package_calibration?.median_pkg ?? null, null);
    Object.assign(entry.quotes_1688[0], { manual_owner_entry: true, package_confirmation_source: 'owner_confirmed' });
    const { card, scenario } = evaluate();
    assert.equal(card.screening.reference_price_usd.value, offer.price_usd);
    assert.equal(card.screening.reference_price_usd.price_reference_only, true);
    assert.equal(scenario.package_source, 'owner_confirmed_sample');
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
    const variant = packet.evidence.find(row => JSON.parse(row.summary).catalog_variant);
    assert.deepEqual(variant?.subject_ids, [offer.asin]);
    assert.deepEqual(JSON.parse(variant.summary).catalog_variant.size, ['M - 180cm']);
    assert.ok(!JSON.stringify(packet).includes('S - 160cm'));
  });
});

test('V4 exact 1688 vision proves the kit and a bound Step 5 judgment scores its actual fitness', async () => {
  await withMemoryStore('step5-existing-solution-fit-', async (store, dir) => {
    const { entry, form } = checkout(store, dir, 'step5-fit-card');
    const drift = () => prepareOneCard(store, dir, entry);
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
    for (const [judgment, expected] of [
      [rubric, 3],
      [{ ...rubric, support_level: 'strong', review_citations: [], reason: '齐套结构与材质符合核心使用要求，已核评价中未见功能短板。' }, 4],
      [{ ...rubric, status: 'unknown', support_level: 'unknown', reason: '搬运松脱程度待拿样核实。' }, null],
    ]) {
      entry.step5_receipts = { ...packets, 'review-judge:existing_solution_fit': taskLine('review-judge', input, judgment) };
      const candidate = drift();
      const fit = candidate.judgments.existing_solution_fit;
      assert.deepEqual([fit.complete_set_verified, fit.anchor], [true, expected], judgment.support_level);
      if (expected === null) assert.equal(fit.sample_check_required, true);
      else assert.equal(scoreCandidate(candidate, fixtureProfile).items.find(item => item.id === input.item_id).score, expected);
    }
  });
});

test('V4 same-screenshot mixed-SKU checkout replaces list totals with the signed regular total', async () => {
  await withMemoryStore('mixed-sku-checkout-', async (store, dir) => {
    const components = [{ component_id: 'unit', qty_per_saleable_set: 1 }, { component_id: 'insert', qty_per_saleable_set: 1 }];
    const { entry, form, quote: original, normalize } = checkout(store, dir, 'mixed-sku-actual', components);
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
    // A regular mixed checkout can equal the list, undercut it, or total zero.
    for (const total of [1600, 1100, 0]) {
      const quote = quoteFor(total);
      const normalized = normalize(quote);
      assert.equal(normalized.quote_status, 'verified');
      assert.equal(normalized.goods_cny_total, total);
      assert.equal(normalized.regular_goods_cny_total, total === 1600 ? undefined : total);
      assert.deepEqual(normalized.sku_lines.map(line => line.unit_price_cny), [9, 7]);
      entry.quotes_1688 = [quote];
      const assemblyStore = openSelectionStore(':memory:');
      try {
        const card = prepareOneCard(assemblyStore, dir, entry);
        const scenarios = scoreCandidate(card, fixtureProfile).diagnostics.economics.scenarios;
        const procurement = scenarios[0].input.cost_ledger.lines.find(line => line.id === 'procurement');
        assert.ok(Number.isFinite(procurement.amount_usd));
        assert.ok(Math.abs(procurement.amount_usd - total / (100 * quote.fx_cny_per_usd)) < 0.000001);
      } finally { assemblyStore.close(); }
    }
    assert.equal(normalize(quoteFor(1100, 1150)).quote_status, 'pending');
    const promotion = quoteFor(1100);
    promotion.ui_readback.goods_first_order_promotion = true;
    assert.equal(normalize(promotion).quote_status, 'pending');
  });
});

function marketObservationCard(store, dir) {
  const { entry, form } = checkout(store, dir, 'market-observation-card');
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
    return prepareOneCard(store, dir, entry);
  }
  return { entry, form, asin, spot, high, median, judge, prepare, setPrices };
}

test('dated price changes trigger the market judge on an imported investigation before sourcing continues', async () => {
  await withMemoryStore('market-watch-', async (store, dir) => {
    const { entry, form, judge, asin } = marketObservationCard(store, dir);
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
  });
});

test('verified MarketObservationJudge admits a multi-run peer at its dated median and preserves the observed checkout', async () => {
  await withMemoryStore('market-observation-pricing-', async (store, dir) => {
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
  });
});

test('stale MarketObservationJudge facts leave fresh steady and multi-run evidence intact', async () => {
  await withMemoryStore('market-observation-facts-', async (store, dir) => {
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
    const band = current.price_band_analysis;
    assert.equal(band.mainstream_pool.some(row => row.asin === asin), false);
    const watch = band.spiral_watch.find(row => row.asin === asin);
    assert.equal(watch.ai_qualitative_bucket, 'review_anomaly_watch');
    assert.ok(watch.watch_reasons.includes('price_reference_withheld'));
    assert.equal(current.selection_checks.keepa_peers_observed, true);
  });
});

test('card assembly retains a dated median and leaves a price-floor straddle pending', async () => {
  await withMemoryStore('dated-median-spike-', async (store, dir) => {
    const { spot, judge, prepare, setPrices } = marketObservationCard(store, dir);
    setPrices([...Array(89).fill(24), spot]);
    const card = prepare(judge({ changes: { keepa_low_usd: 24, keepa_high_usd: spot } }));
    const peer = card.price_band_analysis.mainstream_pool[0];
    assert.equal(peer.net_price_usd, 24);
    assert.deepEqual([peer.observed_checkout_net_price_usd, peer.observed_price_min_usd, peer.observed_price_max_usd], [spot, 24, spot]);
    assert.equal(card.screening.reference_price_usd.value, null);
    assert.equal(card.selection_hold, 'pending_evidence');
  });
});

test('monthly metadata on a search page cannot corroborate a quiet Keepa tail for its rows', async () => {
  await withMemoryStore('price-observation-window-', async (store, dir) => {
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
  });
});

test('direct assembly uses the card cutoff across local midnight and checks raw observation times before writing quotes', async () => {
  await withMemoryStore('direct-card-window-', async (store, dir) => {
    const entry = investigation(store, dir, 'local-midnight-card');
    entry.as_of_date = '2026-11-27';
    entry.observed_at = '2026-11-27T23:59:00+08:00';
    entry.card_as_of_date = '2026-11-28';
    const quote = entry.quotes_1688[0];
    quote.observed_at = '2026-11-27T16:02:00Z';
    const prepare = () => prepareOneCard(store, dir, entry, {
      as_of_date: '2026-11-27', batch_started_at: '2026-11-27T23:55:00+08:00', batch_completed_at: '2026-11-28T00:03:00+08:00',
    });
    const card = prepare();
    assert.equal(card.card_as_of_date, '2026-11-28');
    const recorded = store.getQuotesForForm(entry.form.form_id)[0];
    assert.equal(recorded.observed_at, quote.observed_at);
    assert.equal(card.evidence.find(item => item.id === recorded.vision_receipt_sha256)?.observed_at, quote.observed_at);
    assert.equal(recorded.expires_at, null);
    entry.card_as_of_date = '2026-11-27';
    assert.throws(prepare, /截止日/);
    entry.card_as_of_date = '2026-11-28';
    quote.observed_at = '2026-11-27T16:03:01Z';
    assert.throws(prepare, /实采|实查/);
    delete quote.observed_at;
    assert.throws(prepare, /实采|实查/);
    assert.equal(store.getQuotesForForm(entry.form.form_id)[0].observed_at, '2026-11-27T16:02:00Z');
  });
});

function signSetPrice(quote, composition) {
  const packet = quote.vision_receipt;
  Object.assign(packet.input.listing_attributes, { unit_price_cny: quote.unit_price_cny, saleable_set_composition: composition });
  packet.receipt = selectionTaskReceipt('1688-vision', packet.input, packet.receipt.result);
  packet.receipt.receipt.model = 'gpt-6.1-terra';
  packet.receipt_sha256 = sha256Hex(canonicalJson(packet.receipt));
}

test('a discovery description keeps the inspected two-piece bill through checkout and scoring', async () => {
  await withMemoryStore('pair-checkout-', async (store, dir) => {
    const label = { components: ['一套含两只长款夹具'] };
    const { entry, form, quote, normalize } = checkout(store, dir, 'pair', label);
    const two = [{ component_id: 'unit', qty_per_saleable_set: 2 }];
    Object.assign(quote, { form_id: 'pair', unit_price_cny: 112, goods_cny_total: 11200 });
    Object.assign(quote.sku_lines[0], { qty_per_saleable_set: 2, ordered_qty: 200, unit_price_cny: 56 });
    quote.vision_receipt.input.listing_attributes.sku_lines = quote.sku_lines;
    signSetPrice(quote, two);
    const prepare = offers => prepareOneCard(store, dir, { ...entry, quotes_1688: offers });
    const card = prepare([quote]);
    const [saved] = store.getQuotesForForm('pair');
    assert.equal(saved.actual_complete_sets, 100);
    assert.equal(saved.goods_cny_total, 11200);
    assert.deepEqual(card.saleable_set_composition, two);
    assert.deepEqual(prepare([]).saleable_set_composition, two);
    assert.equal(store.getCandidateForm('pair').spec_sha256, form.spec_sha256);
    const missingPiece = { ...quote.sku_lines[0], ordered_qty: 199 };
    assert.equal(normalize({ ...quote, expected_components: label, sku_lines: [missingPiece] }).actual_complete_sets, 0);
    const needsCase = [...two, { component_id: 'case', qty_per_saleable_set: 1 }];
    assert.equal(normalize({ ...quote, expected_components: needsCase }).actual_complete_sets, 0);
  });
});

test('1688 checkout records pieces when a signed set-price readback reconciles to the piece order', async () => {
  await withMemoryStore('piece-checkout-', async (store, dir) => {
    const composition = [{ component_id: 'unit', qty_per_saleable_set: 25 }];
    const { quote, normalize } = checkout(store, dir, 'pieces', composition);
    Object.assign(quote, { form_id: 'pieces', goods_cny_total: 11500, unit_price_cny: 115 });
    Object.assign(quote.sku_lines[0], { qty_per_saleable_set: 25, ordered_qty: 2500, unit_price_cny: 4.60, sales_unit: '支' });
    delete quote.vision_receipt.input.listing_attributes.sku_lines;
    signSetPrice(quote, composition);
    setQuoteDimensions(quote, { unit_weight_g: 120 });
    const good = normalize(quote);
    assert.equal(good.quote_status, 'verified');
    assert.deepEqual(good.sku_lines, quote.sku_lines);
    assert.equal(good.actual_complete_sets, 100);
    assert.equal(good.bare_product_set_weight_g, undefined);
    quote.unit_price_cny = quote.sku_lines[0].unit_price_cny;
    assert.equal(normalize(quote).quote_status, 'verified');
    quote.sku_lines[0].ordered_qty = 2499;
    assert.equal(normalize(quote).quote_status, 'pending');
  });
});

test('1688 box and unit measurements are audit-only, including legacy factory confirmation and rigid geometry', async () => {
  await withMemoryStore('measured-package-', async (store, dir) => {
    const { quote, normalize } = checkout(store, dir, 'package-evidence');
    quote.pkg_confirmed_by_factory = true;
    setQuoteDimensions(quote, {
      package_dimensions_mm: '230 × 110 × 80 mm', package_weight_g: 8000, unit_weight_g: 7000,
      bare_product_length_mm: 1200, bare_product_width_mm: 400, bare_product_height_mm: 270,
      pkg_length_mm: 230, pkg_width_mm: 110, pkg_height_mm: 80,
      packaging_trim_feasibility: 'not_feasible_bare_product_blocks',
    });
    const read = extra => normalize({ ...quote, ...extra });
    const owner = { manual_owner_entry: true, package_confirmation_source: 'owner_confirmed' };
    for (const extra of [{}, { manual_owner_entry: true }, { package_confirmation_source: 'owner_confirmed' },
      { ...owner, pkg: { ...quote.pkg, height_in: 0 } }, { ...owner, pkg: { ...quote.pkg, weight_lb: -1 } }]) {
      const normalized = read(extra);
      assert.equal(normalized.quote_status, 'verified');
      assert.equal(normalized.pkg ?? null, null);
      assert.equal(normalized.bare_product_set_weight_g, undefined);
      assert.equal(normalized.package_clamped_to_bare_envelope, undefined);
      assert.equal(normalized.vision_inspection.dimension_weight_findings.unit_weight_g, 7000);
    }
    const saved = store.recordSourcingQuote1688(read({ supplier_role_signal: 'trader' })).quote;
    assert.equal(saved.supplier_role_signal, 'trader');
    assert.equal(saved.pkg_json ?? saved.pkg ?? null, null);
    assert.equal(saved.vision_inspection.dimension_weight_findings.package_weight_g, 8000);
    const measured = store.recordSourcingQuote1688(read(owner), { reconcile: true }).quote;
    assert.equal(measured.package_confirmation_source, 'owner_confirmed');
    assert.equal(measured.manual_owner_entry, true);
    assert.equal(measured.pkg.length_in, quote.pkg.length_in);
  });
});

test('B0SYNBOX01 uses its official 499 g box even when a different FBA peer supplies the price', async () => {
  await withMemoryStore('winder-catalog-', async (store, dir) => {
    const target = 'B0SYNBOX01';
    const price = fixtureProduct.screening.reference_price_usd.value;
    const entry = investigation(store, dir, 'winder-catalog', {
      formOverrides: { target_child_asin: target },
      items: [
        { asin: 'B0SYNPEER1', price, monthlySales: 1000 },
        { asin: 'B0SYNPEER2', price, monthlySales: 900 },
        { asin: 'B0SYNPEER3', price, monthlySales: 800 },
        { asin: target, price, monthlySales: 5 },
      ],
    });
    delete entry.candidate.screening.reference_price_usd;
    for (const [asin, length] of [[target, 11], ['B0SYNPEER2', 14], ['B0SYNPEER3', 28]]) {
      const catalog = makeSpApiCatalogItem({ asin, length, width: 5, height: 2, weight: 2 });
      if (asin === target) catalog.dimensions[0].package.weight = { value: 0.499, unit: 'kilograms' };
      const file = 'spapi-cat-' + asin + '.json';
      writeFileSync(join(dir, file), JSON.stringify(catalog));
      entry.raw_receipt_files.push(file);
    }
    const form = store.getCandidateForm(entry.form.form_id);
    const exact = readSelectionEvidence(entry, form, dir, entry.as_of_date);
    exact.pricing = deriveSelectionPricing(exact.listings, [], entry.as_of_date, exact.keepaHistory);
    const priceCard = structuredClone(entry.candidate);
    deriveSelectionReference(priceCard, exact, target);
    assert.notEqual(priceCard.screening.reference_price_usd.target_variant_asin, target);
    assert.equal(exact.catalogPackage.asin, target);
    assert.equal(exact.matchedPeerCalibration.median_pkg.length_in, 13);
    assert.equal(exact.matchedPeerPackage.asin, target);
    const exactCard = prepareOneCard(store, dir, entry);
    assert.equal(exactCard.sp_api_calibration.physical_catalog_package.asin, target);
    const review = deepReceipts(form)['review-judge'];
    const packet = taskLine('review-judge', { ...review.input, target_variant_asin: target }, review.receipt.result);
    const rated = prepareOneCard(store, dir, { ...entry, step5_receipts: { 'review-judge': packet } });
    const key = 'feasible_light_differentiation';
    const points = () => scoreCandidate(rated, fixtureProfile).items.find(item => item.id === key).score;
    assert.equal(rated.judgments[key].target_variant_asin, target);
    assert.equal(points(), 1, 'A confirmed target complaint still counts when a peer sets the price.');
    rated.judgments[key].target_variant_asin = rated.screening.reference_price_usd.target_variant_asin;
    assert.notEqual(points(), 1, 'The pricing peer cannot supply the target complaint.');
    const original = JSON.parse(readFileSync(join(dir, 'spapi-cat-' + target + '.json')));
    assert.ok(exactCard.sp_api_calibration.receipt_sha256s.includes(sha256Hex(canonicalJson(original))));

    const match = entry.selection_evidence.spec_matches[2];
    entry.selection_evidence.spec_matches[2] = taskLine('spec-matcher', match.input, {
      output: { ...match.receipt.result.output, verdict: 'approximate_match', comparable_for_price: true },
    });
    const proof = readSelectionEvidence(entry, form, dir, entry.as_of_date);
    proof.pricing = deriveSelectionPricing(proof.listings, [], entry.as_of_date, proof.keepaHistory);
    const candidate = structuredClone(entry.candidate);
    deriveSelectionReference(candidate, proof, target);
    assert.notEqual(candidate.screening.reference_price_usd.target_variant_asin, target);
    assert.equal(proof.catalogPackage.asin, target);
    assert.equal(proof.catalogByAsin.get('B0SYNPEER2').length_in, 14);
    assert.equal(proof.matchedPeerCalibration.median_pkg.length_in, 12);
    const card = prepareOneCard(store, dir, entry);
    assert.ok(card.economics.scenarios.length > 0);
    for (const scenario of card.economics.scenarios) {
      assert.equal(scenario.package_source, 'sp_api_catalog');
      assert.equal(scenario.cost_ledger.pkg.length_in, 11);
      assert.equal(Math.round(scenario.cost_ledger.pkg.unit_weight_lb * 453.59237), 499);
    }
    // A different price anchor must not take over the package decision.
    entry.raw_receipt_files = entry.raw_receipt_files.filter(file => file !== 'spapi-cat-' + target + '.json');
    const choose = asin => {
      entry.selection_evidence.representative_package = { asin, reason: 'Same complete kit and retail box.' };
      return prepareOneCard(store, dir, entry);
    };
    assert.equal(choose('B0SYNPEER3').economics.scenarios.some(s => s.coherent !== false), false);
    const fallback = choose('B0SYNPEER2');
    assert.equal(fallback.peer_package_calibration.selected_asin, 'B0SYNPEER2');
    assert.equal(fallback.economics.scenarios[0].cost_ledger.pkg.length_in, 14);
  });
});

test('same-spec quotes retain two checked suppliers, one active price and current Gate 1B', async () => {
  await withMemoryStore('winder-quotes-', async (store, dir) => {
    const id = 'winder-offers';
    const { entry, form, quote: base, normalize } = checkout(store, dir, id);
    delete base.spec_variant_key;
    const costly = observedFactoryPrice(base, form, dir, 'costly', 130);
    const cheap = observedFactoryPrice(base, form, dir, 'cheap', 40);
    cheap.domestic_shipping_total_cny = 203;
    cheap.vision_receipt.receipt.result.output.supplier_role_signal = 'uncertain';
    cheap.vision_receipt.receipt_sha256 = sha256Hex(canonicalJson(cheap.vision_receipt.receipt));
    const old = { ...normalize(observedFactoryPrice(base, form, dir, 'older', 22)), observed_at: '2026-11-25' };
    store.recordSourcingQuote1688(old);
    const run = async quotes => {
      const { batch, scored } = await assembleAndCommitLiveBatch({ store, profile: fixtureProfile, specBaseDir: dir,
        testHooks: { allowTestDoubleReceipt: true },
        spec: { as_of_date: entry.as_of_date, batch_started_at: entry.as_of_date,
          allow_synthetic_ids: true, candidates: [{ ...entry, quotes_1688: quotes }] } });
      return { card: batch.candidates[0], score: scored.candidates[0],
        gate: JSON.parse(store.getCandidateForm(id).gate1b_result_json) };
    };
    entry.selected_quote_id = 'costly';
    const first = await run([costly]);
    assert.equal(first.gate.checked_factory_quotes_count, 1);
    assert.equal(first.gate.second_factory_quote_needed, true);
    const firstBasis = cardEconomicsSha256(first.card);
    let supplementedBasis;
    for (const rows of [[costly, cheap], [cheap, costly], [costly, cheap]]) {
      const { card, score, gate } = await run(rows);
      const basis = cardEconomicsSha256(card);
      assert.ok(firstBasis && basis && firstBasis !== basis);
      supplementedBasis ??= basis;
      assert.equal(basis, supplementedBasis);
      assert.equal(store.getQuoteById('costly').quote_status, 'verified');
      assert.equal(store.getQuoteById('older').quote_status, 'verified');
      const winner = store.getQuoteById('cheap');
      assert.equal(winner.quote_status, 'verified');
      assert.equal(winner.supplier_role_signal, 'uncertain');
      assert.equal(winner.domestic_freight_advisory_cny_total, 203);
      assert.equal(winner.pricing_basis, 'bare_goods_1688');
      assert.deepEqual(card.selection_checks.active_supplier_role_signals, ['uncertain']);
      assert.ok(!(card.sample_confirmation ?? []).some(reason => reason.includes('供货商主体性质')));
      assert.equal(card.selection_checks.checked_factories, 2);
      assert.deepEqual([...new Set(card.economics.scenarios.map(sc => sc.quote_id))], ['cheap']);
      assert.equal(gate.checked_factory_quotes_count, 2);
      assert.equal(gate.second_factory_quote_needed, false);
      assert.equal(gate.margin_interval_verdict, 'all_ge_30pct');
      assert.deepEqual(gate.margin_range, score.diagnostics.economics.margin_range);
      assert.equal(gate.spec_sha256, form.spec_sha256);
      assert.deepEqual(syncFormGate1BLifecycle(store, form, card, score), gate);
    }
  });
});

test('minor accessory screening keeps the supplier checkout, prices completion once and retains a full-kit comparison', async () => {
  await withMemoryStore('minor-quote-', async (store, dir) => {
    const { entry, form, quote: base, normalize } = checkout(store, dir, 'minor-quote');
    const offer = (id, price) => observedFactoryPrice(base, form, dir, id, price);
    const full = offer('full', 35), other = offer('other', 42), body = offer('base', 28);
    const accessory = { component_ids: ['clip'], cost_cny_per_set: 2, basis: '同规格夹子百件复购价 ¥200，每套一只' };
    const partial = (estimate, defect = 'minor_accessory') => {
      const raw = bindQuoteEvidence({ ...body, sku_label: '主件无夹子', accessories_verified_complete: false },
        form, { baseDir: dir, verdict: 'functional_match', defect, gaps: ['clip'] });
      const { input, receipt } = raw.vision_receipt;
      if (estimate) input.listing_attributes.accessory_completion = estimate;
      raw.vision_receipt = taskLine('1688-vision', input, receipt.result.output);
      return raw;
    };
    assert.equal(normalize(partial(accessory, 'missing_accessory')).quote_status, 'rejected_spec');
    for (const missing of [null, { ...accessory, basis: '' }, { ...accessory, component_ids: ['case'] }]) {
      assert.equal(normalize(partial(missing)).quote_status, 'pending');
    }
    for (const [part, expectedId, price] of [[partial(), 'full', 35], [partial(accessory), 'base', 30], [partial(accessory), 'base', 30]]) {
      const offerEntry = { ...entry, quotes_1688: [other, part, full] };
      const { batch, scored } = await assembleAndCommitLiveBatch({ store, profile: fixtureProfile, specBaseDir: dir,
        testHooks: { allowTestDoubleReceipt: true }, spec: { as_of_date: entry.as_of_date, allow_synthetic_ids: true,
          candidates: [offerEntry] } });
      const card = batch.candidates[0];
      assert.deepEqual([...new Set(card.economics.scenarios.map(s => s.quote_id))], [expectedId]);
      const scenario = card.economics.scenarios[0];
      assert.equal(scenario.cost_ledger.source_inputs.goods_cny_per_unit, price);
      assert.equal(scenario.cost_ledger.lines.find(line => line.id === 'procurement').status, expectedId === 'base' ? 'estimated' : 'sourced');
      if (expectedId === 'base') {
        assert.equal(store.getQuoteById('base').goods_cny_total, 2800);
        assert.equal(card.judgments.existing_solution_fit.complete_set_verified, undefined);
        const { packet } = buildCardReviewPacket({ form, candidate: card, store, entry: offerEntry, specBaseDir: dir, receiptDir: dir });
        const billed = JSON.parse(packet.evidence.find(row => row.source_ref.startsWith('1688 screenshot')).summary);
        assert.deepEqual([billed.regular_goods_cny_per_set, billed.accessory_completion.screening_cny_per_set], [28, 30]);
        const html = renderReport(scored, batch);
        assert.ok(html.includes('主件实报 ¥28 ＋ 小配件 ¥2 ＝ 每套 ¥30（估算，待确认），已核齐套报价 ¥35'));
        assert.match(html, /不含补齐配件/);
      }
    }
  });
});

test('windowed store and read-only recipes select the same bare-goods winner while retaining parallel quotes', async () => {
  await withMemoryStore('winder-window-', async (store, dir) => {
    const { entry, form, quote: base, normalize } = checkout(store, dir, 'winder-window');
    const window = selectionObservationWindow({ startedAt: '2026-11-28', now: '2026-11-29' });
    delete base.spec_variant_key;
    const quote = (id, price, extra) => {
      const raw = observedFactoryPrice(base, form, dir, id, price);
      return normalize({ ...raw, ...extra });
    };
    const rows = [quote('prev', 22, { observed_at: '2026-11-25' }), quote('high', 80),
      quote('low', 40, { observed_at: '2026-11-29' }),
      quote('finish', 90, { spec_variant_key: 'other-finish', manual_owner_entry: true }),
      quote('parallel', 91, { keep_parallel_spec: true, manual_owner_entry: true }),
      quote('opt-out', 92, { supersede_same_spec: false, manual_owner_entry: true })];
    const proof = readSelectionEvidence(entry, form, dir, entry.as_of_date, null, null, { observationWindow: window });
    proof.pricing = deriveSelectionPricing(proof.listings, [], entry.as_of_date, proof.keepaHistory);
    proof.asOfDate = '2026-11-29';
    const ids = quotes => quotes.map(q => q.quote_id).sort();
    const recipes = (quotes, candidate = entry.candidate) => {
      const scope = { ...proof, selected_quote_id: candidate.selected_quote_id };
      const { active, verified } = selectionQuoteSet(scope, quotes);
      // Rebuild with the opposite receipt order. The declared winner must not
      // hide other verified options, or admit a superseded or expired price.
      const accepted = { ...scope, verifiedQuoteIds: new Set(ids(verified)) };
      assert.deepEqual(ids(verifiedSelectionRows(accepted, quotes.toReversed())), ids(verified));
      return ids(active);
    };
    for (const order of [rows, rows.toReversed(), rows]) {
      store.recordSourcingQuotesBatch1688(order, { observationWindow: window, reconcile: true });
      const stored = store.getQuotesForForm(form.form_id);
      assert.deepEqual(selectionQuoteSet(proof, stored).visible
        .filter(row => row.quote_status === 'superseded_uncompetitive').map(row => row.quote_id), ['high']);
      const active = recipes(order);
      assert.deepEqual(active, ['finish', 'low', 'opt-out', 'parallel']);
      assert.deepEqual(recipes(stored), active);
    }
    const selected = { ...entry.candidate, selected_quote_id: 'high' };
    assert.deepEqual(recipes(rows, selected), ['low']);
    assert.deepEqual(recipes(store.getQuotesForForm(form.form_id), selected), ['low']);
    for (const selected_quote_id of ['parallel', 'finish', 'opt-out']) {
      assert.deepEqual(recipes(rows, { selected_quote_id }), [selected_quote_id]);
    }
    assert.deepEqual(recipes(rows, { selected_quote_id: 'prev' }), []);
    const stored = store.getQuotesForForm(form.form_id);
    const archived = { ...stored.find(q => q.quote_id === 'high'), quote_status: 'superseded_uncompetitive' };
    const low = stored.find(q => q.quote_id === 'low');
    const expired = { ...low, expires_at: '2026-11-28' };
    for (const candidate of [entry.candidate, selected, { selected_quote_id: 'low' }]) {
      assert.deepEqual(recipes([archived, expired], candidate), ['high']);
    }
    assert.deepEqual(recipes([archived, { ...low, actual_sets: low.actual_complete_sets + 20 }]), ['high']);
    // A lower price without a verified screenshot must not displace a valid offer.
    const inspected = selectionQuoteSet(proof, [archived, low],
      q => q.quote_id === 'low' ? { ...q, quote_status: 'pending' } : q);
    assert.deepEqual(ids(inspected.verified), ['high']);
    const checked = { ...proof, verifiedQuoteIds: new Set(ids(inspected.verified)) };
    assert.deepEqual(ids(verifiedSelectionRows(checked, [low, archived])), ['high']);
    const twoFinishes = { ...proof, verifiedQuoteIds: new Set(['high', 'low']) };
    assert.deepEqual(ids(verifiedSelectionRows(twoFinishes, [archived, low])), ['low']);
    assert.equal(store.getQuoteById('high').quote_status, 'verified');
  });
});

test('listing leaf, peer leaf and fee category independently bind the catalogue package and white-label rate', async () => {
  await withMemoryStore('category-economics-', async (store, dir) => {
    const name = 'economics-identities';
    const asin = 'B0SYNPEER1';
    const price = fixtureProduct.screening.reference_price_usd.value;
    const entry = investigation(store, dir, name, { items: [{ asin, price, monthlySales: 1000,
      nodeLabelPath: 'Tools & Home Improvement:Cabinet Hardware:Pulls', nodeIdPath: '90000:111111',
      pkgDimensions: '12 x 8 x 4 inches' }], returnLeafNode: '222222', returnRatio: 0.06 });
    const history = join(dir, 'keepa-' + asin + '.json');
    writeFileSync(history, JSON.stringify({ ...JSON.parse(readFileSync(history)), pkgWeightGram: 2267.96 }));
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
    const read = () => prepareOneCard(store, dir, entry);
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
    assert.equal(store.getQuotesForForm(name)[0].bare_product_set_weight_g, undefined);
    assert.equal(result.cost_ledger.pkg.unit_weight_lb, 5);
    assert.match(result.assumptions.join(' '), /拿样|问厂/);
    entry.target_is_own_white_label = false;
    assert.equal(scenario(read()).cost_ledger.referral_terms.referral_fraction, 0.1125);
    delete entry.target_is_own_white_label;
    quote.pkg_confirmed_by_factory = true;
    assert.equal(scenario(read()).package_source, 'sp_api_catalog');
    Object.assign(quote, { manual_owner_entry: true, package_confirmation_source: 'owner_confirmed' });
    const sample = scenario(read());
    assert.equal(sample.package_source, 'owner_confirmed_sample');
    assert.equal(sample.cost_ledger.fee_context.package_ref, 'owner-confirmed-sample-pkg');
    assert.equal(sample.cost_ledger.pkg.length_in, quote.pkg.length_in);
    assert.equal(sample.cost_ledger.pkg.unit_weight_lb, quote.pkg.weight_lb);
    delete quote.pkg;
    delete calibration.catalogItemRaw;
    entry.raw_receipt_files = entry.raw_receipt_files.filter(file => !file.endsWith('-catalogItemRaw.json'));
    const combined = scenario(read());
    assert.equal(combined.package_source, 'matched_peer');
    assert.equal(combined.package_asin, asin);
    assert.equal(combined.cost_ledger.pkg.length_in, 12);
    assert.equal(combined.cost_ledger.pkg.unit_weight_lb, 5);
  });
});

test('a row-only restrictions receipt inherits the ASIN recorded in the request ledger', async () => {
  await withMemoryStore('restriction-identity-', async (store, dir) => {
    const entry = investigation(store, dir, 'restrictions-identity');
    const registered = { restrictions: [] };
    const lookup = asin => store.recordHistoricalAttempt({ provider: 'sp_api', tool_name: 'sp_api_read_only',
      observation_cutoff_date: entry.as_of_date, params: { endpoint: 'listingsRestrictions_getListingsRestrictions',
        parameters: { asin } }, payload_sha256: sha256Hex(canonicalJson(registered)), status: 'completed' });
    const read = () => prepareOneCard(store, dir, entry);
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
  });
});

test('Gate-4 carries admitted prices, separate Shenzhen freight and a linkless ASIN-scoped restrictions receipt', async () => {
  await withMemoryStore('review-packet-prices-', async (store, dir) => {
    const { entry, form, asin, spot, median, judge } = marketObservationCard(store, dir);
    entry.selection_evidence.market_observation = judge();
    delete entry.sp_api_calibration_inputs.restrictionsRaw;
    const file = 'spapi-rest-' + asin + '.json';
    entry.raw_receipt_files = entry.raw_receipt_files.map(name => name.endsWith('-restrictionsRaw.json') ? file : name);
    const restrictions = JSON.stringify({ restrictions: [] });
    writeFileSync(join(dir, file), restrictions);
    entry.quotes_1688[0].domestic_shipping_total_cny = 203;
    const prepare = () => prepareEntry(store, dir, entry);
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
  });
});

test('a workspace-relative ranking receipt inside the spec base directory is resolved once', async () => {
  assert.equal(resolveReceiptFile('..', 'plain.json'), resolve('..', 'plain.json'));
  await withMemoryStore('root-relative-ranking-', async (store, dir) => {
    const entry = investigation(store, dir, 'qualified-path');
    const name = entry.raw_receipt_files.find(file => file.startsWith('leaf-ranking-'));
    entry.q31_page_file = relative(process.cwd(), join(dir, name));
    entry.raw_receipt_files = entry.raw_receipt_files.map(file => file === name ? entry.q31_page_file : file);
    delete entry.q31_page;
    const result = prepareOneCard(store, dir, entry);
    assert.equal(result.selection_checks.q31_leaf_page, true);
  });
});

test('without a declared batch interval an undated quote stays pending and future observations are rejected', async () => {
  await withMemoryStore('open-card-cutoff-', async (store, dir) => {
    const { entry, quote } = checkout(store, dir, 'unknown-observation');
    const prepare = () => prepareOneCard(store, dir, entry);
    delete quote.observed_at;
    entry.candidate.evidence.push('unbound-note');
    const card = prepare();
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
  });
});

async function reviewedEntry(store, dir, id, imagePaths = []) {
  const { entry, form } = checkout(store, dir, id);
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
      const { entry, form } = checkout(store, dir, 'explicit-ledger');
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
      const exportCopy = async () => {
        const replay = await runCliMem(replayArgs);
        assert.equal(replay.code, 0, replay.stderr);
        return JSON.parse(readFileSync(join(dir, 'copy', 'result.json')));
      };
      const mirror = await exportCopy();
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
      assert.deepEqual((await exportCopy()).selection_ledger, selectionLedger);
      writeFileSync(join(output, 'result.json'), '{}');
      assert.equal((await exportCopy()).selection_ledger.mode, 'assembly');
    } finally { store.close(); }
  });
});

test('a scored children’s product stays out of the next batch after a material change', async t => {
  const store = openSelectionStore(':memory:');
  t.after(() => store.close());
  const entries = [
    ['age-12', { max_target_age_years: 12 }],
    ['gate-child', { gate0: { verdict: 'excluded_childrens_product' } }],
    ['age-13', { max_target_age_years: 13 }],
    ['compliance', { judgments: { ...fixtureProduct.judgments, applicable_public_requirements: { hard_ban: true } } }],
  ].map(([id, fields]) => {
    const entry = syntheticEntry(id);
    Object.assign(entry.candidate, fields);
    entry.form = { form_id: id, label: id, buyer_task: 'Hold tiles', grade_or_material: 'A',
      saleable_set_composition: [{ component_id: 'rack', qty_per_saleable_set: 1 }] };
    return entry;
  });
  const { scored } = await runSyntheticBatch(store, entries);
  assert.deepEqual(scored.candidates.filter(row => row.queue === 'excluded').map(row => row.candidate_id).sort(),
    ['age-12', 'compliance', 'gate-child']);
  for (const { form } of entries) {
    assert.equal(store.upsertCandidateForm({ ...form, grade_or_material: 'B' }).form.spec_version, 2);
  }
  assert.deepEqual(store.selectNextStoreBatch().selected.map(row => row.form_id).sort(), ['age-13', 'compliance']);
});

test('a named investigation permanently excludes a child product before batch publication', async () => {
  await withMemoryStore('child-product-', async (store, dir) => {
    const id = 'child-product';
    const entry = investigation(store, dir, id);
    entry.candidate.max_target_age_years = 12;
    const item = storeLead(store, id);
    const run = await runSelectionAgentLoop({
      store, profile: fixtureProfile, batchId: 'child-screen', asOfDate: entry.as_of_date,
      specBaseDir: dir, reportDir: join(dir, 'report'), stage1Cards: [item.reservoir_id],
      manifest: { investigations: { [id]: entry } },
    });
    assert.equal(run.checkpoint?.step_id, 'stage1_handoff', JSON.stringify(run.checkpoint));
    assert.equal(store.getEvaluationsForForm(id).length, 0);
    assert.equal(store.reservoir.productExclusionReason(id), 'children_product');
    assert.throws(() => store.reservoir.requestReservoirRecheck(item.reservoir_id), /permanent/i);
    store.upsertCandidateForm({ ...entry.form, grade_or_material: 'steel' });
    assert.equal(store.selectNextStoreBatch().selected_count, 0);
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
  await withMemoryStore('ranked-evaluations-', async (store, dir) => {
    const options = { specBaseDir: dir, receiptStoreDir: dir, testHooks: { allowTestDoubleReceipt: true } };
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
  await withMemoryStore('review-alias-', async (store, dir) => {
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

test('provider receipts reconcile historical units by content, including explicit zero and missing billing', async () => {
  await withMemoryStore('billing-', async (store, dir) => {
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
});

test('discovery replays bind leads to original byte-verified request IDs and account for the receipt once', async t => {
  await withTempDirAsync('discovery-replay-', async dir => {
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
});

test('a calculated margin, a missing cost and a handwritten margin all require original receipts for paid research', () => {
  const changedFreight = { ...electronicsScenario,
    surcharge_cny_per_kg: 2, order_units: 200, carton_count: 20, weight_per_carton_kg: 31, collection_rate: 0.01 };
  const browseOnly = { ...electronicsScenario, fee_category: 'Arts, Crafts & Sewing' };
  const missingReturns = [null, undefined].map(return_ratio => ({ ...electronicsScenario, return_ratio }));
  const lowMargin = { price_usd: 35.99, goods_cny_per_unit: 95, fee_category: 'Home and Kitchen', return_ratio: 0.04,
    pkg: { length_in: 14, width_in: 10, height_in: 4, unit_weight_lb: 4.5 }, fx_cny_per_usd: 6.7152 };
  for (const scenario of [electronicsScenario, changedFreight, browseOnly, ...missingReturns, lowMargin,
    { margin: 0.75 }]) {
    const check = preflightCandidateForPaidOpenAi({ reference_price_usd: scenario.price_usd ?? 49.99, scenarios: [scenario] });
    assert.equal(check.eligible_for_paid_openai, false);
    assert.equal(check.stop_reason, 'missing_source_receipts');
  }

  const standard = buildCanonicalEvergreenScenario2027(electronicsScenario);
  assert.equal((standard.calculation.margin * 100).toFixed(2), '34.35');
  const shipment = buildCanonicalEvergreenScenario2027(changedFreight);
  assert.equal(shipment.cost_ledger.headhaul.weight_per_carton_kg, 31);
  assert.ok(Number.isFinite(shipment.calculation.margin));
  const browse = buildCanonicalEvergreenScenario2027(browseOnly).calculation;
  assert.ok(browse.pending_lines.includes('returns_processing'));
  assert.equal(browse.margin, null);
  for (const scenario of missingReturns) {
    const { cost_ledger, calculation } = buildCanonicalEvergreenScenario2027(scenario);
    const returns = cost_ledger.lines.find(line => line.id === 'returns_processing');
    assert.deepEqual([cost_ledger.refund_fraction, cost_ledger.physical_return_fraction], [null, null]);
    assert.deepEqual([returns.status, returns.amount_usd], ['pending', null]);
    assert.deepEqual([calculation.net_revenue_usd, calculation.margin], [null, null]);
  }
});

test('off-peak headhaul bills the carton volume when it exceeds measured weight', () => {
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
});

test('incomplete kits have no usable quantity or invented expiry', () => {
  const quote = normalizeCanonical1688QuoteInput({
    quote_id: 'q-syn-incomplete-50pc', form_id: 'form-syn-press', factory_id: 'fac-press-1',
    unit_price_cny: 42, order_units: 100, observed_at: '2026-11-28', expires_at: '2026-12-28',
    vision_inspection: { spec_match_verdict: 'mismatch', component_gaps: ['未核实 50 件齐套配件'] },
  });
  assert.equal(quote.expires_at, null);
  assert.equal(quote.actual_complete_sets, 0);
  assert.notEqual(quote.quote_status, 'verified');
});

test('comparable demand requires contiguous pages and counts only the strongest eligible sibling per family', () => {
  const firstPage = { cursor: 0, nextCursor: 40, hasMore: true };
  const target = { asin: 'B0SYNMAN01', parent: 'B0SYNPAR01', monthlySales: 500 };
  for (const [source, pages] of [
    ['ev-ss-1', [{ page: firstPage, items: [{ ...target, title: 'Beechwood Umbrella Yarn Swift' }] }]],
    ['ev-ss-gap', [
      { page: firstPage, items: [target] },
      { page: { cursor: 80, hasMore: false }, items: [{ asin: 'B0SYNMAN02', parent: 'B0SYNPAR02', monthlySales: 100 }] },
    ]],
  ]) {
    const partial = buildVerifiedComparableDemandMetric({ pages, excluded_asins: [], evidence: [source] });
    assert.equal(partial.supported, false, source);
  }

  const cleanDemand = buildVerifiedComparableDemandMetric({
    sort: 'monthly_sales_desc',
    pages: [
      {
        page: firstPage,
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
});

test('live CLI binds quotes and evidence through export, correction and a two-line receipt replay', async () => {
  const toteForm = { form_id: 'form-syn-tote', product_family_key: 'syn-tote', label: '合成帆布陶艺包',
    buyer_task: 'Carry pottery tools upright', leaf_node_path: '111111',
    saleable_set_composition: [{ component_id: 'tote', qty_per_saleable_set: 1 }] };
  const toteScope = { ...toteForm, spec_version: 1, spec_sha256: specificationSha256(toteForm) };
  const observedQuote = bindQuoteEvidence(makeSingleSkuCheckout({
    quote_id: 'q-syn-tote-ok', redacted_screenshot_path: SYNTHETIC_QUOTE_IMAGE,
    form_id: toteForm.form_id, factory_id: 'fac-tote-1', supplier_name: '某帆布箱包厂',
    unit_price_cny: 70, order_units: 100, fx_cny_per_usd: 6.7152,
    pkg: { length_cm: 42, width_cm: 27, height_cm: 7, unit_weight_kg: 0.730 },
    pkg_confirmed_by_factory: true, observed_at: '2026-11-01', accessories_verified_complete: true,
    raw_readback_ref: 'rb-syn-tote-1', offer_id: 'offer-tote', sku_label: '帆布包一套',
    sku: { offer_id: 'offer-tote', sku_id: 'tote-single', component_id: 'tote', unit_price_cny: 70 },
  }), toteScope);
  const verifiedQuote = normalizeCanonical1688QuoteInput(observedQuote, { form: toteScope });
  assert.equal(verifiedQuote.expires_at, null);
  assert.equal(verifiedQuote.quote_status, 'verified');
  assert.equal(verifiedQuote.actual_complete_sets, 100);

  await withMemoryStore('live-asm-', async (evidenceDb, tmpDir) => {
    const candTote = syntheticEntry('form-syn-tote').candidate;
    candTote.label = '合成帆布陶艺包';
    Object.assign(candTote.screening.reference_price_usd, {
      value: 39.99, supported_price_range: [39.99, 39.99], target_variant_asin: 'B0SYNTOTE1',
    });
    const trademarkId = 'form-syn-tm-conflict';
    const restrictedId = 'form-syn-sp-ban';

    const dbPath = join(tmpDir, 'live-asm.sqlite');
    const reportDir = join(tmpDir, 'report');
    const batchOutPath = join(tmpDir, 'assembled.batch.json');
    const specPath = join(tmpDir, 'live-spec.json');
    const photo = Buffer.from(TINY_PNG_B64, 'base64');
    writeFileSync(join(tmpDir, 'exhibit.png'), photo);
    const searchPage = {
      page: { cursor: 0, hasMore: false, size: 40 },
      items: [
        { asin: 'B0SYNTOTE1', parent: 'B0SYNTOTE1', price: 39.99, monthlySales: 420, title: 'Synthetic Canvas Pottery Tool Tote', availableDate: '2023-01-01', fulfillment: 'FBA' },
        { asin: 'B0SYNBIRCH', parent: 'B0SYNBIRCH', price: 66.99, monthlySales: 110, title: 'Synthetic Birch Peer', availableDate: '2023-01-01', fulfillment: 'FBA' },
        { asin: 'B0SYNSPBAN', parent: 'B0SYNSPBAN', price: 40.00, monthlySales: 50, title: 'Synthetic Restricted Item' },
      ],
    };
    writeFileSync(join(tmpDir, 'raw-ss-tote.json'), JSON.stringify({
      billing: { chargedUnits: 1, remainingUnits: 450 }, data: searchPage,
    }, null, 2));

    candTote.bids.entries = [{ query: 'pottery tool bag', volume: { value: 1200 }, sellersprite: { value: 0.63, low: 0.54, high: 0.72 } }];
    const toteProof = selectionEvidenceFixture({
      dir: tmpDir, candidate: candTote, form: toteScope,
      asOfDate: '2026-12-02', items: searchPage.items, excluded: ['B0SYNSPBAN', 'B0SYNBIRCH'], returnRatio: 0.0369,
    });
    const parcel = toteProof.sp_api_calibration_inputs.catalogItemRaw.dimensions[0].package;
    for (const [side, cm] of Object.entries({ length: 42, width: 27, height: 7 })) parcel[side] = { value: cm, unit: 'centimeters' };
    parcel.weight = { value: 0.73, unit: 'kilograms' };
    writeFileSync(join(tmpDir, toteForm.form_id + '-catalogItemRaw.json'), JSON.stringify(toteProof.sp_api_calibration_inputs.catalogItemRaw));
    const trademarkEntry = investigation(evidenceDb, tmpDir, trademarkId);
    const form = evidenceDb.getCandidateForm(trademarkId);
    const packets = deepReceipts(form);
    const rights = packets['rights-prescreen'];
    const output = structuredClone(rights.receipt.result);
    output.trademark_conflicts = { status: 'proven_conflict', prescreen_completed: true, registry_unavailable: false,
      summary: '命中目标规格在期注册图形商标。', citations: [{ title: 'USPTO Reg', url: 'https://www.uspto.gov/trademarks',
        identifier: 'RN7777777', applies_to_target_spec: true, legal_status: 'active' }] };
    packets['rights-prescreen'] = taskLine('rights-prescreen', rights.input, output);
    trademarkEntry.step5_receipts = packets;
    const restrictionEntry = investigation(evidenceDb, tmpDir, restrictedId);
    const asin = restrictionEntry.sp_api_calibration_inputs.asin;
    restrictionEntry.sp_api_calibration_inputs.restrictionsRaw = { asin, restrictions: [{ conditionType: 'new_new',
      reasons: [{ reasonCode: 'NOT_ELIGIBLE', message: 'This product type is prohibited from sale in the US marketplace.' }] }] };
    writeFileSync(join(tmpDir, restrictedId + '-restrictionsRaw.json'), JSON.stringify(restrictionEntry.sp_api_calibration_inputs.restrictionsRaw));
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

    const assemble = async (...args) => {
      const result = await runCliMem(['assemble-live-batch', '--db', dbPath, ...args]);
      assert.equal(result.code, 0, result.stderr || result.stdout);
    };
    await assemble('--spec', specPath, '--report-dir', reportDir, '--batch-out', batchOutPath);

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

    for (const id of [trademarkId, restrictedId]) {
      const score = reportResult.candidates.find(row => row.candidate_id === id);
      assert.equal(score?.queue, 'excluded', id);
      assert.equal(score.qualification.counts_toward_target, false, id);
    }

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

    await assemble('--input', specPath);

    const stVerifyRem = openSelectionStore(dbPath, { readOnly: true });
    try {
      const remQuote = stVerifyRem.getQuoteById('q-syn-tote-ok');
      assert.equal(remQuote.expires_at, null, 'M6 #10: Existing SQLite quote expires_at must be remediated to null');
      assert.equal(remQuote.quote_status, 'pending', 'M6 #1: Unverified accessories quote must be remediated to pending');
      assert.equal(remQuote.actual_complete_sets, 0);
    } finally {
      stVerifyRem.close();
    }

    // With no top-level list, the card itself supplies the two-line original and its billing trailer.
    const twoLine = 'raw-ss-two-line.json';
    const payload = { dataMode: 'NEAR_30_DAYS', page: { cursor: 1, nextCursor: null, hasMore: false },
      items: [
        { asin: 'B0SYNTTE01', parent: 'B0SYNTTP01', units: 320, price: 42.99 },
        { asin: 'B0SYNTTE02', parent: 'B0SYNTTP02', units: 210, price: 45.99 },
        { asin: 'B0SYNBIRCH', parent: 'B0SYNBIRCH', units: 100, price: 66.99 },
      ] };
    const billing = { chargedUnits: 1, remainingUnits: 474, requestId: 'syn-req-2line' };
    writeFileSync(join(tmpDir, twoLine), [payload, { billing }].map(value => JSON.stringify(value)).join('\n') + '\n');
    candTote.newcomer_cohort.qualified_members = [];
    candTote.screening.reference_price_usd = { value: 42.99, target_variant_asin: 'B0SYNTTE01', evidence: [twoLine] };
    const twoLineSpec = { candidate: candTote, raw_receipt_files: [twoLine],
      quotes_1688: [{ ...observedQuote, redacted_screenshot_path: 'exhibit.png' }],
      demand_pages: { sort: 'monthly_sales_desc', page_files: [twoLine], excluded_asins: ['B0SYNBIRCH'],
        niche: 'Synthetic Two-Line Tote', period: '2026-10-30/2026-11-28', evidence: [twoLine] } };
    writeFileSync(specPath, JSON.stringify({ batch_id: 'syn-two-line-20261128', as_of_date: '2026-11-28', candidates: [twoLineSpec] }));
    await assemble('--input', specPath);
    const replay = openSelectionStore(dbPath, { readOnly: true });
    try {
      assert.equal(replay.getSummary().quota.ss_mcp_units, 2);
    } finally { replay.close(); }
    assert.equal(
      extractItemCategoryRoot({ rootCategory: '165793011', rootCategoryLabel: 'Toys & Games' }),
      extractItemCategoryRoot({ categoryId: 'toys-and-games' }),
      'SellerSprite keepa_trend numeric rootCategory + rootCategoryLabel must match asin_detail categoryId slug',
    );
  });
});

test('sales-floor termination needs a sorted, contiguous monthly-sales receipt', () => {
  const get = (end, overrides = {}, sort = 'monthly_sales_desc') => buildVerifiedComparableDemandMetric({
    sort, pages: [{ page: { cursor: 0, hasMore: true, ...overrides }, items: [{ asin: 'A', monthlySales: end }] }],
  });
  const belowFloor = get(9);
  assert.equal(belowFloor.pagination_stopped_at_tail_floor, true);
  assert.equal(belowFloor.value, 9);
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

function noPublicHit(summary = 'Clean.') {
  return { status: 'no_public_hit_observed', prescreen_completed: true, registry_unavailable: false, summary, citations: [] };
}

function activePatent(identifier, title, right_type, jurisdiction = 'US') {
  return {
    identifier, title, right_type, jurisdiction, applies_to_target_spec: true, legal_status: 'active',
    url: 'https://patents.google.com/patent/' + identifier + '/en',
  };
}

function patentConflict(summary, citations) {
  return {
    status: 'proven_conflict',
    prescreen_completed: true,
    registry_unavailable: false,
    summary,
    citations,
  };
}
test('per-right aggregation never lets a low-risk USD design patent wipe out an active US utility patent conflict, and 1-3 seller >=$45 surfaces Stage-2 oligopoly warning', async () => {
  // 1) Low-risk USD design comparison + active US utility patent citation -> stays proven_conflict (anchor 0, NEVER 3/3!)
  const mixedRights = resolveStage1QualitativeJudgments({
    evidence: ['ev-rights'],
    rights_prescreen: {
      specific_design_rights: patentConflict('同时检索到一项不相似外观专利与一项有效发明专利结构冲突。', [
        activePatent('USD999888S1', 'Ornamental Tray', 'us_design_patent'),
        activePatent('US10993532B2', 'Locking Cam Mechanism', 'us_utility_patent'),
      ]),
      trademark_conflicts: noPublicHit('无冲突。'),
      applicable_public_requirements: { ...noPublicHit('无强制认证。'), frameworks_checked: ['CPSC'] },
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
      specific_design_rights: noPublicHit('初查无命中。'),
      trademark_conflicts: noPublicHit('无冲突。'),
      applicable_public_requirements: { ...noPublicHit('正常。'), frameworks_checked: ['CPSC'] },
    },
  });
  assert.equal(oligopolyClean.judgments.specific_design_rights.anchor, 3);
  assert.ok(oligopolyClean.objective_tags.includes('寡头高利·二阶段专利预警'));
});

test('foreign citations and URL-only US designs await the missing drawings', async () => {
  const { parseRightsPreScreenResult } = await import('../src/openai/workflow-tasks.mjs');
  const otherChecks = {
    trademark_conflicts: noPublicHit(),
    applicable_public_requirements: { ...noPublicHit(), frameworks_checked: ['CPSC'] },
  };
  const mixed = {
    ...otherChecks,
    specific_design_rights: patentConflict('Found USD1081148S1 and EP1234567B1.', [
      activePatent('USD1081148S1', 'Tray', 'us_design_patent'),
      activePatent('EP1234567B1', 'European Patent', 'us_utility_patent', 'other'),
    ]),
  };
  const legacy = parseRightsPreScreenResult({
    output_text: JSON.stringify({
      schema_version: 1,
      contract: 'RightsAndCompliancePreScreener',
      ...otherChecks,
      specific_design_rights: patentConflict('Matched USD1081148S1 via URL.', [{
        title: 'US Design Patent',
        url: 'https://patents.google.com/patent/USD1081148S1/en',
        identifier: null,
        applies_to_target_spec: true,
        legal_status: 'active',
      }]),
      trade_duty_alerts: noPublicHit(),
      disclaimer: '本结论仅为公开信息初步排查提示，不构成最终法律放行或正式法律意见。',
    }),
  });
  for (const [source, rights_prescreen] of [['ev-ep-usd', mixed], ['ev-url-usd', legacy.output]]) {
    const { judgments } = resolveStage1QualitativeJudgments({ evidence: [source], rights_prescreen });
    assert.notEqual(judgments.specific_design_rights.proven_conflict, true, source);
    assert.equal(judgments.specific_design_rights.anchor, null, source);
  }
});

test('checkout totals, price tiers and the official retail package govern margin and redesign', async () => {
  const { applySelectionHold } = await import('../src/selection-holds.mjs');
  await withMemoryStore('astra-4-6-13-14-', async (store, dir) => {
    const { quote: rawQ6, normalize } = checkout(store, dir, 'file-settlement-quote');
    rawQ6.ui_readback = {
      ...rawQ6.ui_readback,
      quantity_field_blurred: true,
      viewport_height_px: 900,
      regular_goods_cny_total: rawQ6.goods_cny_total,
      applied_sku_quantities: rawQ6.sku_lines.map(l => ({ sku_id: l.sku_id, ordered_qty: l.ordered_qty })),
    };
    const normQ6 = normalize(rawQ6);
    assert.equal(normQ6.quote_status, 'verified', `Expected verified, got ${normQ6.quote_status} (${normQ6.settlement_readback_issue})`);
    assert.equal(normQ6.actual_complete_sets, 100);

    // Keep the selected price, the actual search page and the dated history in step.
    const pricedEntry = (id, priceUsd, options) => {
      const entry = investigation(store, dir, id, options);
      const { asin } = entry.sp_api_calibration_inputs;
      const [page] = entry.demand_pages.pages;
      entry.candidate.screening.reference_price_usd.value = priceUsd;
      page.items[0].price = priceUsd;
      writeFileSync(join(dir, 'search-page-' + id + '.json'), JSON.stringify(page));
      const history = makeDatedKeepaReceipt({ asin, startDate: '2026-08-31', priceUsd });
      writeFileSync(join(dir, 'keepa-' + asin + '.json'), JSON.stringify(history));
      return entry;
    };
    const card = (entry, batch_id) => prepareOneCard(store, dir, entry, {
      batch_id, as_of_date: '2026-11-28', allow_synthetic_ids: true,
    });

    // #4: Electronics Accessories tiered referral ($200 observed, $80 evaluated).
    const eaEntry = pricedEntry('elec-acc-80', 80, {
      formOverrides: { canonical_fee_category: 'Electronics Accessories' },
      returnRatio: 0.04,
    });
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
    const eaSc80 = card(eaEntry, 'ea-b1').economics.scenarios[0];
    assert.equal(eaSc80.cost_ledger.referral_terms.referral_fraction, 0.15);
    // $12 gross, less 4% refunded, plus 4% of the $2.40 refund administration fee.
    assert.equal(eaSc80.cost_ledger.lines.find(line => line.id === 'referral').amount_usd, 11.616);
    assert.ok(Number.isFinite(eaSc80.margin.value) && eaSc80.margin.value < 0.30, 'The $80 offer must have a measured margin below 30%.');

    // #13. A material surcharge can change whether this offer clears 30%.
    const wmEntry = pricedEntry('wood-unknown-cross', 39.99, {
      formOverrides: { contains_wood_or_bamboo: undefined, contains_magnet: undefined },
      returnRatio: 0.03,
    });
    wmEntry.physical_spec = { material: 'ABS 仿胡桃木纹' };
    wmEntry.quotes_1688[0] = observedFactoryPrice(wmEntry.quotes_1688[0], store.getCandidateForm('wood-unknown-cross'), dir, 'fac-wm', 92);
    wmEntry.quotes_1688[0].fx_cny_per_usd = 7.0;
    Object.assign(wmEntry.quotes_1688[0], {
      manual_owner_entry: true, package_confirmation_source: 'owner_confirmed',
      pkg: { length_cm: 20, width_cm: 16, height_cm: 8, unit_weight_kg: 1.0 },
    });
    const wmSc = card(wmEntry, 'wm-b1').economics.scenarios[0];
    assert.equal(wmSc.wood_or_magnet_sensitivity_crosses_30pct, true);
    assert.ok(wmSc.cost_ledger.assumptions.some(a => a.includes('跨 30% 底线须拿样确认')));

    // #14: A supplier's claimed rigid envelope cannot change the official retail package.
    const rgEntry = pricedEntry('rigid-bare-210mm', 49.99, {
      formOverrides: { canonical_fee_category: 'Home and Kitchen', contains_wood_or_bamboo: false, contains_magnet: false },
      returnRatio: 0.04,
    });
    const rgForm = store.getCandidateForm('rigid-bare-210mm');
    const [base] = rgEntry.quotes_1688;
    rgEntry.quotes_1688 = ['fac-rg-1', 'fac-rg-2'].map(factory => {
      const quote = observedFactoryPrice(base, rgForm, dir, factory, 40);
      quote.pkg = { length_in: 16.5, width_in: 12, height_in: 8.3, unit_weight_lb: 4.2 };
      setQuoteDimensions(quote, {
        bare_product_length_mm: 416, bare_product_width_mm: 303, bare_product_height_mm: 210,
        packaging_trim_feasibility: 'not_feasible_bare_product_blocks',
      });
      return quote;
    });
    rgEntry.sp_api_calibration_inputs.price_usd = 49.99;
    const rgCand = card(rgEntry, 'rg-b1');
    for (const scenario of rgCand.economics.scenarios) {
      assert.equal(scenario.package_source, 'sp_api_catalog');
      assert.equal(scenario.cost_ledger.pkg.length_in, 12);
      assert.equal(scenario.cost_ledger.bare_product_set_weight_g, undefined);
    }
    const rgScore = scoreCandidate(rgCand, fixtureProfile);
    applySelectionHold(rgCand, rgScore);
    assert.notEqual(rgCand.selection_hold, 'packaging_redesign_shortlist');
    assert.equal(rgCand.packaging_redesign_shortlist, undefined);
  });
});

test('a signed wrong socket can be remembered before checkout without pricing or counting it', async () => {
  await withMemoryStore('socket-check-', async (store, dir) => {
    const { entry, form, quote: kit } = checkout(store, dir, 'handle');
    const wrong = bindQuoteEvidence({
      quote_id: 'socket-check', offer_id: 'wrong-socket', sku_label: '直柄 16 mm',
      observed_at: entry.as_of_date, redacted_screenshot_path: 'kit.png',
    }, form, { baseDir: dir, verdict: 'mismatch', defect: 'different_structure_or_function' });
    const inspect = quotes_1688 => prepareEntry(store, dir, { ...entry, quotes_1688 });
    const only = inspect([wrong]);
    const [read] = only.selectionById.get(form.form_id).quotesForSpec;
    assert.deepEqual([read.quote_status, read.goods_cny_total, read.actual_complete_sets], ['rejected_spec', null, 0]);
    const checks = only.boundBatch.candidates[0].selection_checks;
    assert.deepEqual([checks.vision_status, checks.checked_factories, checks.readback], ['mismatch', 0, false]);
    assert.deepEqual(store.getQuotesForForm(form.form_id), []);
    const after = inspect([wrong, kit]).boundBatch.candidates[0].selection_checks;
    assert.deepEqual([after.vision_status, after.checked_factories, after.readback], ['passed', 1, true]);
    assert.deepEqual(store.getQuotesForForm(form.form_id).map(row => row.quote_id), [kit.quote_id]);
  });
});

test('an old unknown inspection cannot turn an excluded crank handle into 100 complete kits', async () => {
  await withMemoryStore('missing-handle-', async (store, dir) => {
    const { entry, form, quote: source, normalize } = checkout(store, dir, 'winder');
    const quote = bindQuoteEvidence({ ...source, goods_first_order_promotion: false }, form,
      { baseDir: dir, legacy: true, verdict: 'unknown', gaps: ['盒内不含手摇柄，需单独购买'] });
    const normalized = normalize(quote);
    assert.equal(normalized.vision_inspection.spec_match_verdict, 'unknown');
    store.recordSourcingQuote1688(normalized);
    const [saved] = store.getQuotesForForm(form.form_id);
    assert.deepEqual([saved.quote_status, saved.actual_complete_sets, verifiedSelectionQuote(saved)], ['pending', 0, false]);
    entry.quotes_1688 = [quote];
    const candidate = prepareOneCard(store, dir, entry, {
      as_of_date: '2026-11-28', allow_synthetic_ids: true,
    });
    assert.ok(candidate.screening.reference_price_usd.value > 0);
    const reasons = candidate.economics.scenarios.flatMap(sc => sc.assumptions).join(' ');
    assert.match(reasons, /齐套/);
    assert.doesNotMatch(reasons, /缺少同款验图和原始价格/);
  });
});

test('a structured wrong-color finding overrides a functional match even when the target price appears first', async () => {
  await withMemoryStore('wrong-color-', async (store, dir) => {
    const { form, quote: source, normalize } = checkout(store, dir, 'black-kit');
    const notes = '目标雅黑款每套98元。当前选中电镀银套装，每套88元。';
    const quote = bindQuoteEvidence({ ...source, observed_spec_notes: notes }, form,
      { baseDir: dir, verdict: 'functional_match', defect: 'wrong_color_or_pack_sku' });
    const normalized = normalize(quote);
    store.recordSourcingQuote1688(normalized);
    const [saved] = store.getQuotesForForm(form.form_id);
    assert.deepEqual([saved.quote_status, saved.actual_complete_sets, verifiedSelectionQuote(saved)], ['rejected_spec', 0, false]);
    assert.equal(saved.vision_inspection.material_defect_kind, 'wrong_color_or_pack_sku');
  });
});

test('a signed complete sale unit can defer sample details without accepting hard conflicts or blank views', async () => {
  await withMemoryStore('sample-quote-', async (store, dir) => {
    const { entry, form, quote: source, normalize } = checkout(store, dir, 'sample-kit');
    const check = (sampleChecks, changes = {}, verdict = 'functional_match', defect = 'none') => bindQuoteEvidence({
      ...source, goods_first_order_promotion: false, ...changes,
    }, form, { baseDir: dir, verdict, sampleChecks, defect });
    const gap = '大号主件可见，底面防滑脚垫未拍到，待确认。';
    const good = check([gap]);
    entry.quotes_1688 = [good];
    const candidate = prepareOneCard(store, dir, entry);
    assert.equal(candidate.selection_checks.vision, true);
    const [saved] = store.getQuotesForForm(form.form_id);
    assert.equal(saved.quote_status, 'verified');
    assert.equal(saved.actual_complete_sets, 100);
    assert.equal(saved.vision_inspection.spec_match_verdict, 'functional_match');
    assert.deepEqual(saved.vision_inspection.sample_check_items, [gap]);
    assert.equal(verifiedSelectionQuote(saved), true);
    assert.ok(candidate.sample_confirmation.includes(gap));
    assert.equal(normalize(check([], {}, 'functional_match')).quote_status, 'verified');
    const colors = { selected_color: 'charcoal', target_color: 'black' };
    const equivalent = check(['深灰与黑色的使用、档次和价格相同，确认交付颜色'], colors);
    const { input, receipt } = equivalent.vision_receipt;
    Object.assign(input.listing_attributes, colors);
    equivalent.vision_receipt = taskLine('1688-vision', input, receipt.result.output);
    assert.equal(normalize(equivalent).quote_status, 'verified');
    assert.equal(normalize({ ...equivalent, color_price_mismatch: true }).quote_status, 'rejected_spec');
    assert.equal(normalize({ ...good, quote_status: 'pending', actual_complete_sets: 0 }).actual_complete_sets, 100);
    assert.equal(normalize(check(['盒内摆放，未逐一展示手摇柄和滚花纹理'])).quote_status, 'verified');
    for (const quote of [
      check([gap], {}, 'unknown'), check([], {}, 'unknown'),
      ...['missing_accessory', 'wrong_dimensions', 'false_material_claim', 'different_structure_or_function',
        'wrong_color_or_pack_sku'].map(defect => check([gap], {}, 'functional_match', defect)),
      check([gap], { bare_part_only: true }), check([gap], { single_factory_complete_kit: false }),
      check([], { selected_color: 'silver', target_color: 'black' }, 'functional_match'),
      check([], { selected_sku_matches_target: false }), check([], { color_price_mismatch: true }),
      check([gap], { ui_readback: null }), check([gap], { goods_first_order_promotion: true }),
      check([gap], {}, 'mismatch'), { ...good, vision_receipt: undefined },
    ]) {
      const rejected = normalize(quote);
      assert.notEqual(rejected.quote_status, 'verified');
      assert.equal(rejected.actual_complete_sets, 0);
    }
  });
});
