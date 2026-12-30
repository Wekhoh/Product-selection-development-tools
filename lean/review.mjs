import { extname } from 'node:path';
import { statSync } from 'node:fs';
import { nonemptyStr as text } from '../src/utils/objects.mjs';
import { sanitizeWorkflowEvidence, sanitizeDiagnosticText } from '../src/contracts.mjs';
import { digest, evidencePages, receipt, optionalReceipt } from './receipts.mjs';
import { evidenceFile, original, profitable, quote, applicableOffer, factoryKey } from './sourcing.mjs';
import { collectCatalogItemNodes } from '../src/adapters/sp-api.mjs';
import { pricesChanged } from './prices.mjs';
import { termRows, termLeads } from './domestic-us.mjs';

const check = (ok, message) => {
  if (!ok) throw Error(message);
};
export const context = () => process.env.CODEX_THREAD_ID || null;

// Keep one stable image order for the dossier, a single requested image and
// the status stamp. Do not expose filenames or decode adjacent images.
function sourceFiles({ material, offerPages, supply }) {
  const images = [material.target, ...material.results, ...material.details,
    ...(offerPages ?? []).map((p) => p.ref).filter(Boolean)];
  const receipts = [];
  for (const q of supply.offers) if (q.rows) {
    receipts.push(q.receipt);
    images.push(q.screen, ...q.rows.map((r) => r.photo));
  }
  return { images, receipts };
}

// Local labels preserve shared identities without revealing names or grouping
// the offers for the independent reader. The same order is used in both phases.
function factoryLabels(offers) {
  const labels = new Map();
  const label = (id) => {
    if (!text(id)) return;
    const key = factoryKey(id);
    if (!labels.has(key)) labels.set(key, 'F' + (labels.size + 1));
    return labels.get(key);
  };
  for (const q of offers) if (q.rows) [q.factory, ...q.aliases].forEach(label);
  return label;
}

export function documentNotes(offer) {
  return (offer.unverifiedDocuments ?? []).map(({ name, value }) =>
    '供货页自述「' + sanitizeDiagnosticText(name) + '」为「' + sanitizeDiagnosticText(value) + '」。本次未取得证明，实际持有情况未知。');
}

function supplierMaterial(state, root, photos) {
  const { target, results, details } = state.material ?? {};
  check(target?.asin === state.asin && results?.length && details?.length, '缺目标原图、采购结果页或同页备选');
  const cache = new Map();
  for (const ref of sourceFiles(state).images) {
    const bytes = original(root, ref, true, cache);
    const key = ref.sha256;
    if (!photos.has(key)) photos.set(key, { n: photos.size + 1, bytes, type: extname(ref.file) });
  }
  const image = (ref) => photos.get(ref.sha256).n;
  const product = image(target);
  const pages = results.map(image);
  const variants = details.map((ref) => ({ offer: ref.offer, image: image(ref) }));
  const listings = (state.offerPages ?? []).map(({ ref, rows }) => ({
    image: ref && image(ref),
    rows: rows.map(({ offer, position, loaded, title, unit, price, moq, variant, kit }) =>
      ({ offer, position, loaded, title, unit, price, moq, variant, kit })),
  }));
  const receipts = [];
  const label = factoryLabels(state.supply.offers);
  for (const offer of state.supply.offers) {
    if (!offer.rows) continue;
    const refreshed = quote({
      root, spec: state.spec, selection: offer.selection, receipt: offer.receipt, window: state.window,
    }, cache);
    const { scenarios, ...prior } = offer;
    check(digest(prior) === digest(refreshed), '采购原件变化，重新核价');
    check(variants.some((row) => row.offer === offer.offer), '缺货源备选图');
    // Use checkout facts only. Human annotations, settlement classifications
    // and match verdicts are held back until the same reviewer records facts.
    const { factory, observedAt, rows, screen, attributes, paidGoodsCny, firstDiscountCny, firstOrder,
      otherDiscounts, regularGoodsCny, includesFreight, freightCny } =
      JSON.parse(original(root, offer.receipt, false, cache));
    receipts.push({
      factory: label(factory), aliases: refreshed.aliases.map(label), offer: offer.offer,
      observedAt, paidGoodsCny, firstDiscountCny, firstOrder,
      attributes: attributes && sanitizeWorkflowEvidence(attributes.map(({ name, value }) =>
        ({ name, value })), 'supplier attributes'),
      otherDiscounts, regularGoodsCny, includesFreight, freightCny, checkout: image(screen),
      rows: rows.map(({ sku, qty, pieces, included, multiple, unit, unitCny, moq, tiers, photo }) => ({
        sku, qty, pieces, multiple, unit, unitCny, moq,
        included: included?.map(({ id, pieces }) => ({ id, pieces })),
        tiers: tiers.map(({ min, max, unitCny }) => ({ min, max, unitCny })),
        image: image(photo),
      })),
    });
  }
  const images = Array.from(photos, ([sha256, { n }]) => ({ n, sha256 }));
  return { product, pages, listings, variants, receipts, images };
}

function dataUrl({ type, bytes }) {
  const mime = type.slice(1).toLowerCase().replace(/^jpg$/, 'jpeg');
  return 'data:image/' + mime + ';base64,' + bytes.toString('base64');
}

// Give the reviewer the actual values and units, without seller account
// identifiers, customer profiles, internal request labels or console links.
function observations({ ref, body, params, observedAt }) {
  const pick = (row, keys) => Object.fromEntries(keys.filter((k) => row?.[k] != null).map((k) => [k, row[k]]));
  const { endpoint, parameters } = params;
  if (ref.tool === 'keyword_aba_list') return {
    ref, date: body.date, period: body.dateType,
    rows: termLeads(termRows(body), ref).filter((r) => r.conversion).map((r) =>
      ({ asin: r.asin, path: r.path, keyword: r.keyword, share: r.conversion.share })),
  };
  if (ref.provider === 'sp_api') {
    const asin = parameters.asin ?? parameters.Asin;
    if (endpoint.startsWith('catalogItems_'))
      return {
        ref,
        endpoint,
        items: collectCatalogItemNodes(body).map((node) => ({
          asin: node.asin,
          dimensions: node.dimensions,
          summaries: node.summaries?.map((row) => pick(row, ['marketplaceId', 'packageQuantity', 'size'])),
          attributes: pick(node.attributes, [
            'item_package_dimensions',
            'item_package_weight',
            'item_weight', 'item_dimensions', 'item_length_width_height',
            'bullet_point', 'product_description', 'special_feature', 'included_components', 'item_name',
            'finish_type', 'care_instructions', 'specific_uses_for_product', 'material',
            'size',
            'number_of_items', 'number_of_pieces', 'unit_count',
            'item_package_quantity',
          ]),
        })),
      };
    if (endpoint.startsWith('productFees_')) {
      const result = (body.payload ?? body).FeesEstimateResult;
      return {
        ref,
        asin,
        endpoint,
        identifier: pick(result.FeesEstimateIdentifier, [
          'IdValue',
          'MarketplaceId',
          'IsAmazonFulfilled',
          'PriceToEstimateFees',
        ]),
        fees: result.FeesEstimate.FeeDetailList.map((row) => pick(row, ['FeeType', 'FeeAmount', 'FinalFee'])),
      };
    }
    return {
      ref,
      asin,
      endpoint,
      restrictions: (body.restrictions ?? body.listings_restrictions ?? body).map((row) => ({
        conditionType: row.conditionType,
        marketplaceId: row.marketplaceId,
        reasons: row.reasons?.map((reason) => pick(reason, ['reasonCode', 'message'])),
      })),
    };
  }
  const keys = [
    'asin',
    'keyword',
    'month',
    'days',
    'nodePath',
    'categoryId',
    'periodStart',
    'periodEnd',
    'sampleStatus', 'fullCoverage', 'lastUpdatedTime', 'dataMonth',
    'requestedStartDate', 'requestedEndDate', 'coverageStartDate', 'coverageEndDate', 'coverageRate',
    'ratioComparison',
    'totalSales',
    'competition',
    'brandConcentration',
    'sellerConcentration',
    'newCount',
    'sampleProducts',
    'newSalesRatio',
    'newAvgSales',
    'overview',
    'dataRange',
    'series',
    'granularity',
    'gprop',
    'dataStatus',
    'truncated',
    'allStarsDone',
    'data_notice',
  ];
  const records = ref.tool === 'ops_get_asin_sales_list' ? body.asins :
    body.reviews ?? body.items ?? body.top_keywords ?? body.assessments;
  return {
    ref, observedAt,
    ...pick(body, keys),
    rows: (Array.isArray(records) ? records : undefined)?.map((row) =>
      pick(row, [
        'asin',
        'childAsin',
        'child_asin',
        'variantAsin',
        'variant_asin',
        'variantSku',
        'variant_sku',
        'parent',
        'parentAsin',
        'parent_asin',
        'title',
        'price',
        'availableDate',
        'monthlySalesScope',
        'monthlySales',
        'bestSellingVariant',
        'amzUnit',
        'amzUnitDate',
        'boughtInPastMonth',
        'snapshotUpdateTime',
        'reviewCount',
        'sku',
        'skus',
        'dimensions',
        'itemDimensions',
        'weight',
        'pkgDimensions',
        'pkgWeight',
        'fulfillment',
        'keyword',
        'exactPpc',
        'searchVolume',
        'trafficShare',
        'matchedAsins',
        'traffic_share',
        'supporting_signals',
        'reviewId',
        'star',
        'date',
        'market',
        'verified',
        'vine',
        'content',
      ])
    ),
  };
}

function supportingRefs({ facts, refs, prices }) {
  const records = [
    ...(facts.packageRefs ?? [facts.package?.evidence]),
    facts.returnEvidence?.source_id,
    facts.returnEvidence?.missing_leaf_receipt,
    facts.restriction?.evidence,
    ...(facts.referral ?? []).map((f) => f.evidence),
    prices?.target?.demand?.ref,
    ...(prices?.sif?.ref && prices.sif.ref.status !== 'failed' ? [prices.sif.ref] : []),
    ...(refs ?? []).filter((ref) => ref.status !== 'failed'),
  ];
  return [...new Map(records.filter(Boolean).map((ref) => [ref.id, ref])).values()];
}

export function evidenceRecords(state) {
  return [state.origin, ...(state.otherOrigins ?? []), ...state.pages, ...supportingRefs(state),
    state.prices?.target?.ref, ...(state.prices?.peers ?? []).map((p) => p.ref)].filter(Boolean);
}

// Only a scheduling hint. Reading or freezing a report always checks the
// bytes and the independent signature. A changed input also takes that path.
export function evidenceStamp(state, ledger, root) {
  const refs = evidenceRecords(state);
  const query = ledger.prepare(`SELECT status, billing_status, payload_sha256, observation_cutoff_date, updated_at, finished_at,
    normalized_params_json, account_scope, tool_name, provider, marketplace, mode, response_payload_json IS NULL external
    FROM api_request_ledger WHERE rowid=?`);
  const rows = refs.map((r) => query.get(r.id));
  if (rows.some((r) => !r || (r.external && r.status === 'completed')) || pricesChanged(ledger, state)) return null;
  const { images, receipts } = sourceFiles(state);
  const stats = [...new Set([...images, ...receipts].map((ref) => ref.file))].map((file) => {
    const { dev, ino, size, mtimeNs, ctimeNs } = statSync(evidenceFile(root, { file }), { bigint: true });
    return [dev, ino, size, mtimeNs, ctimeNs].join('/');
  });
  return digest([state, rows, stats]);
}

function reviewable(state) {
  check(
    ['blind', 'contrast', 'preview'].includes(state.step) && state.score && profitable(state),
    '当前没有可核验的商品'
  );
}

export function packet(state, ledger, root, photos = new Map()) {
  check(!pricesChanged(ledger, state), '新增历史价，须重新核价与确认停查依据');
  reviewable(state);
  const {
    pages,
    discoveries: [origin, ...otherOrigins],
  } = evidencePages(ledger, state);
  const { facts, prices, checks } = state;
  const records = supportingRefs(state).map((ref) => {
    const current = receipt(ledger, ref.id, ref.tool, ref.provider);
    check(digest(current.ref) === digest(ref) && ref.day === state.asOf, '原件时点或内容不符');
    return observations(current);
  });
  const histories = [prices.target, ...prices.peers]
    .filter((row) => row?.ref)
    .map(({ ref }) => {
      const stored = optionalReceipt(ledger, ref.id, 'keepa_trend');
      check(digest(stored.ref) === digest(ref), '历史价原件变化');
      const { asin, ts, series } = stored.body;
      return { ref, asin: asin ?? stored.params.asin, ts, series };
    });
  const sources = new Map();
  const supporting = [17, 18].flatMap((item) => (state.evidenceRefs?.[item] ?? []).filter((r) => r.url));
  const listing = facts.restriction?.decision?.source;
  if (listing) supporting.push(listing);
  for (const { url, locator, text, day } of [...checks.rights.sources, ...checks.access.sources, ...supporting]) {
    const entry = { url, locator, text, day };
    sources.set(digest(entry), entry);
  }
  return {
    asin: state.asin,
    version: state.version,
    asOf: state.asOf,
    origin,
    ...(otherOrigins.length && { otherOrigins }),
    pages,
    histories,
    records,
    sources: [...sources.values()],
    fx: facts.fx,
    measurement: facts.package?.source === 'owner_confirmed_sample' ? facts.package : undefined,
    supplier: supplierMaterial(state, root, photos),
  };
}

function conclusion(state) {
  const { id, version, spec, target, prices, comparison, priceGaps, supply, scenarios, facts, risk,
    checks, score, judgements, evidenceRefs, entryReason, counterEvidence, scopeConfirmed, bounds,
    bids, feedback, demand, exhaustion, thirdLead, offerPages, window, researchGaps, trafficEvidence,
    keywords, mainKeyword, brandKeywords } = state;
  return digest({ id, version, spec, target, prices, comparison, priceGaps, supply, scenarios, facts, risk,
    checks, score, judgements, evidenceRefs, entryReason, counterEvidence, scopeConfirmed, bounds,
    bids, feedback, demand, exhaustion, thirdLead, offerPages, window, researchGaps, trafficEvidence,
    keywords, mainKeyword, brandKeywords });
}

function independent(state, reviewer) {
  check(text(reviewer) && (state.mode !== 'selection' || reviewer === context()) &&
    text(state.author) && reviewer !== state.author && !state.authors?.includes(reviewer), '需要独立上下文');
}

function sameReview(state, reviewer, hash) {
  check(state.step === 'contrast' && reviewer === state.review?.reviewer &&
    hash === state.review.hash && state.review.approved === conclusion(state), '核验版本、人员或依据不符');
}

// The independent reader sees commercial conclusions only after committing
// facts on the exact originals. The second pass does not ask for a rescore.
export function reviewRead(state, ledger, root, { image, originals = false, independentOnly = false } = {}) {
  const reviewer = context();
  if (independentOnly || state.step === 'contrast') independent(state, reviewer);
  if (state.step === 'contrast') {
    check(reviewer === state.review?.reviewer, '核验人员不符');
  }
  if (image != null) {
    reviewable(state);
    const seen = new Set();
    for (const ref of sourceFiles(state).images) {
      seen.add(ref.sha256);
      if (seen.size === image) return {
        n: image, sha256: ref.sha256, data: dataUrl({ type: extname(ref.file), bytes: original(root, ref, true) }),
      };
    }
    throw Error('请指定本版图号');
  }
  const bundle = packet(state, ledger, root);
  const hash = digest(bundle);
  if (state.step === 'contrast') sameReview(state, reviewer, hash);
  if (originals || state.step !== 'contrast') return { hash, bundle };
  const { asin, version, spec, prices, comparison, priceGaps, scenarios, facts, risk, checks,
    entryReason, counterEvidence, supply, review } = state;
  const label = factoryLabels(supply.offers);
  const identity = (q) => ({ factory: label(q.factory), aliases: q.aliases?.map(label) });
  const basket = ({ offer, factory, sets, selection, basis, regularGoodsCny, estimatedGoodsCny, goodsCnyPerSet,
    freightCny, extraCnyPerSet }) => ({
    offer, factory: label(factory), sets, selection: { ...selection, ...identity(selection) },
    basis, regularGoodsCny, estimatedGoodsCny, goodsCnyPerSet, freightCny, extraCnyPerSet,
  });
  const { exhaustion } = supply;
  return {
    hash, asin, version, findings: review.facts, spec, prices, comparison, priceGaps, facts, risk, checks,
    entryReason, counterEvidence, scenarios, procurement: {
      ...basket(supply.selected), documentNotes: documentNotes(supply.selected),
      comparison: supply.comparison && { ...basket(supply.comparison), scenarios: supply.comparison.scenarios },
      checked: supply.checkedFactories, applicable: supply.factories,
      exhausted: exhaustion && { ...exhaustion, pages: exhaustion.pages.map((p) => ({
        ...p, rows: p.rows.map((r) => ({ ...r, ...identity(r) })),
      })) },
      alternatives: supply.offers.map((q) => ({
        ...identity(q),
        offer: q.selection?.offer, status: q.status, issue: q.issue, applicable: applicableOffer(q),
        grade: q.selection?.grade, reason: q.selection?.reason, coreEvidence: q.selection?.coreEvidence,
        difference: q.selection?.difference, adverse: q.selection?.adverse, conflicts: q.selection?.priceConflicts,
        selfAssembly: q.selfAssembly, sets: q.sets, goodsCnyPerSet: q.goodsCnyPerSet, freightCny: q.freightCny,
        scenarios: q.scenarios?.map(({ saleUsd, margin, applicable }) => ({ saleUsd, margin, applicable: applicable !== false })),
      })),
    },
  };
}

const linesOf = (rows) => rows.map(({ sku, qty, unit }) => ({ sku, qty, unit }))
  .sort((a, b) => a.sku.localeCompare(b.sku));

export function audit(state, answer, ledger, root, reviewer = context()) {
  independent(state, reviewer);
  const hash = digest(packet(state, ledger, root));
  if (state.step === 'blind') {
    const facts = answer.findings;
    check(answer.hash === hash && facts?.asin === state.asin && facts.version === state.version &&
      [facts.kit, facts.alternatives, facts.pricing, facts.fees, facts.risk, facts.concerns, facts.offer].every(text) &&
      ['regular', 'reconstructed', 'conservative'].includes(facts.basis) &&
      (facts.sets == null || (Number.isSafeInteger(facts.sets) && facts.sets > 0)) &&
      Array.isArray(facts.lines) && facts.lines.length &&
      facts.lines.every((line) => text(line?.sku) && text(line.unit) && Number.isSafeInteger(line.qty) && line.qty > 0),
      '先独立记录本版原件事实和反证');
    return { step: 'contrast', review: { reviewer, hash, facts, approved: conclusion(state) }, missing: ['独立核对差异'] };
  }
  sameReview(state, reviewer, hash);
  check(text(answer.comparison) && typeof answer.agrees === 'boolean', '缺少同版对照结论');
  const { facts } = state.review;
  const chosen = state.supply.selected;
  // The reviewer identifies the actual lines and basis. The regular settlement
  // or high estimate and the number of complete sets already follow from quote().
  // A conflicting observation still requires a correction.
  const matches = facts.offer === chosen.offer && facts.basis === chosen.basis &&
    ['sets', 'estimatedGoodsCny', 'regularGoodsCny'].every((k) => facts[k] == null || facts[k] === chosen[k]) &&
    digest(linesOf(facts.lines)) === digest(linesOf(chosen.rows));
  const conflict = !matches ? { stage: 'sourcing', impact: '采购行、可组成套数或裸货依据不一致' } : answer.conflict;
  if (!answer.agrees || !matches)
    check(['spec', 'pricing', 'sourcing', 'research'].includes(conflict?.stage) && text(conflict?.impact),
      '须指出影响结论的矛盾和需复核环节');
  else check(!conflict, '有实质冲突不能签审');
  const passed = matches && answer.agrees;
  const review = { ...state.review, passed, comparison: answer.comparison, version: state.version,
    conflict, sampleNote: text(answer.sampleNote) ? answer.sampleNote : undefined };
  return passed ? { step: 'preview', review, missing: [] }
    : { step: 'disputed', review, missing: [conflict.stage + ' · ' + conflict.impact] };
}

// Historical replays keep the original observation window. A production
// preview can lose its evidence between sign-off and registration.
function currentEvidence(batch, state, bundle, ledger, at) {
  if (
    state.batch !== batch.id ||
    state.mode !== batch.mode ||
    state.asOf !== batch.asOf ||
    state.frozen ||
    state.superseded
  )
    throw Error('批次或版本已失效');
  for (const offer of state.supply.offers.filter((q) => q.valid)) {
    const observed = Date.parse(offer.observedAt);
    if (
      !(batch.started <= observed && observed <= Math.min(at, batch.deadline)) ||
      (offer.expiresAt != null && !(Date.parse(offer.expiresAt) >= at))
    )
      throw Error('采购证据不在本批有效期');
  }
  const valid = ledger.prepare(`SELECT 1 FROM api_request_ledger WHERE rowid=? AND mode='fresh_observation'
    AND observation_cutoff_date=? AND account_scope='selection' AND billing_status='known' AND status=?`);
  const entries = [
    bundle.origin,
    ...(bundle.otherOrigins ?? []),
    ...bundle.pages,
    ...bundle.histories,
    ...bundle.records,
  ];
  if (entries.some((entry) => entry && !valid.get(entry.ref.id, batch.asOf, entry.ref.status ?? 'completed')))
    throw Error('缺同一观察日的有效业务原件');
}

export function verified(state, ledger, root, batch, at = Date.now()) {
  const photos = new Map();
  const bundle = packet(state, ledger, root, photos);
  if (batch?.mode === 'selection') currentEvidence(batch, state, bundle, ledger, at);
  check(
    state.step === 'preview' &&
      state.review?.passed &&
      state.review.version === state.version &&
      text(state.review.reviewer) &&
      state.review.reviewer !== state.author &&
      !state.authors?.includes(state.review.reviewer) &&
      state.review.approved === conclusion(state) &&
      state.review.hash === digest(bundle),
    '签审或原件失效'
  );
  const chosen = state.supply.selected;
  const image = (ref) => dataUrl(photos.get(ref.sha256));
  const images = [
    { type: 'target', label: '美亚目标', data: image(state.material.target) },
    ...chosen.rows.map((row) => ({ type: 'factory', label: row.sku, data: image(row.photo) })),
    { type: 'factory', label: '脱敏结算', data: image(chosen.screen) },
  ];
  return { ...state, images };
}
