import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { BARE_GOODS_DISCLOSURE_ZH, BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { CanonicalEvidenceReader } from './canonical-evidence-reader.mjs';
import { keepaPricingEvidence } from './adapters/keepa.mjs';
import { collectCatalogItemNodes } from './adapters/sp-api.mjs';
import { unwrapMcpEnvelope } from './adapters/mcp-envelope.mjs';
import { targetListing } from './candidate-specification.mjs';
import { detectRawPii } from './contracts.mjs';
import { settleCardEconomics } from './scoring.mjs';
import { specMatcherImages } from './openai/peer-spec-matches.mjs';
import { collectPrimaryContainersForChecks, primaryPricingAsins, scenarioAsins } from './peer-comparability-rulings.mjs';
import { peerMatchPackets, readSelectionEvidence, readSelectionWorkflowLine, reviewSelectionQuotes } from './selection-evidence.mjs';
import { readSelectionImage } from './selection-presentation.mjs';
import { resolveWorkflowImages } from './selection-artifacts.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';
import { hasValidRasterMagicBytes } from './utils/raster.mjs';

const criteria = {
  missing_accessory: '整套件数、型号与配件是否一致。',
  wrong_dimensions: '对照亚马逊子体规格、图片和供应商所选款，判断实物尺寸、容积或长度差异是否影响使用。区分包规与实物，允许无实际影响的公差。',
  false_material_claim: '是否有实证表明大类材质虚标。未标细分牌号归入拿样问厂。',
  different_structure_or_function: '实物结构、工作方式和买家任务是否不同。',
  incorrect_price_or_margin: '复算 SKU 齐套采购单价、同行价格和各场景毛利。',
};

function bindInlineImages(images, bindings, imagePaths) {
  const refs = [];
  for (const image of images ?? []) {
    const match = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i.exec(image);
    if (!match) continue;
    const bytes = Buffer.from(match[2], 'base64');
    if (!hasValidRasterMagicBytes(bytes, match[1])) throw new Error('Gate-4 原回执图片魔数不符。');
    const sha = sha256Hex(bytes);
    if (!bindings.has(sha)) bindings.set(sha, { bytes, extension: match[1], path: imagePaths.get(image) });
    if (!refs.includes(sha)) refs.push(sha);
  }
  return refs;
}

function reviewFiles(bindings, receiptDir, specBaseDir) {
  const directory = resolve(receiptDir, 'images');
  const files = [];
  for (const [sha256, binding] of bindings) {
    let file = binding.path;
    if (!file) {
      mkdirSync(directory, { recursive: true });
      file = join(directory, sha256 + '.' + binding.extension);
      if (!existsSync(file)) {
        const temp = file + '.' + randomUUID() + '.tmp';
        try {
          writeFileSync(temp, binding.bytes, { flag: 'wx', mode: 0o600 });
          renameSync(temp, file);
        } finally {
          rmSync(temp, { force: true });
        }
      }
      if (sha256Hex(readFileSync(file)) !== sha256) throw new Error('Gate-4 存档附件哈希不符。');
    }
    files.push({ file: relative(specBaseDir, file), sha256 });
  }
  return files;
}

function admittedPeers(entry, form, store, specBaseDir, surviving, priceOnly, images, evidenceReader) {
  const peers = new Map();
  const imagePaths = new Map();
  for (const { packet, directory, inputBaseDir } of peerMatchPackets(entry.selection_evidence, specBaseDir, evidenceReader)) {
    const line = readSelectionWorkflowLine(packet, ['spec-matcher', 'spec-matcher-pack'],
      { form, baseDir: directory, inputBaseDir, receiptLedger: store, imagePaths, evidenceReader });
    if (!line) continue;
    const { input, result } = line;
    const packed = result.contract === 'SpecMatcherPack';
    const rulings = packed ? new Map(result.matches.map(row => [row.asin, row])) : null;
    for (const peer of packed ? input.peers : [input]) {
      const listing = peer.peer_listing ?? peer.subject_spec;
      const asin = String(listing.asin).toUpperCase();
      if (!surviving.has(asin)) continue;
      const ruling = packed ? rulings.get(asin) : result;
      const priceReferenceOnly = priceOnly.has(asin);
      if ((ruling?.comparable_for_price ?? (!priceReferenceOnly && ruling?.comparable_for_q31)) !== true) continue;
      // Keep the detail needed to recheck construction and material. Provider arrays of
      // unrelated keywords and traffic counters do not belong to a final-review spec.
      const observedSpec = Object.fromEntries(['asin', 'title', 'model', 'size', 'dimensions', 'material', 'color',
        'sku', 'variant_attributes', 'variation', 'attributes', 'number_of_items', 'packCount', 'quantity', 'coupon', 'buyer_task',
        'pkg_dimensions', 'pkg_weight', 'sp_api_bullet_5', 'sp_api_title_differentiation']
        .filter(key => listing[key] != null).map(key => [key, listing[key]]));
      observedSpec.spot_price_usd = listing.price_usd ?? listing.price ?? null;
      if (priceReferenceOnly) observedSpec.price_reference_only = true;
      const uris = specMatcherImages(input, packed ? peer : null);
      peers.set(asin, { spec: observedSpec, ruling: { verdict: ruling.verdict, scope: ruling.scope, buyer_task: ruling.buyer_task,
        ...(priceReferenceOnly ? { price_reference_only: true } : {}),
        reason: ruling.reason, evidence_refs: ruling.evidence_refs, images_sha256: bindInlineImages(uris, images, imagePaths) },
        sha: line.receipt_sha256 });
    }
  }
  if (!surviving.size || [...surviving].some(asin => !peers.has(asin))) throw new Error('Gate-4 缺当前定价同行的已验源 SpecMatcher 原件。');
  return peers;
}

function registeredOriginals(entry, store, reader) {
  const receipt = store.db.prepare("SELECT provider FROM api_request_ledger WHERE payload_sha256 IN (?,?) AND status='completed'");
  return (entry.raw_receipt_files ?? []).flatMap(file => {
    const row = reader.read(file);
    const match = receipt.get(row.canonicalSha, row.rawFileSha);
    return match ? [{ ...row, provider: match.provider }] : [];
  });
}

// Match the later CatalogItems response by child ASIN. Product sizes are
// evidence for the reviewer, never a substitute for package dimensions.
function catalogVariant(node) {
  const facts = {};
  for (const key of ['size', 'style', 'color', 'material', 'included_components', 'number_of_items', 'item_package_quantity']) {
    const rows = node.attributes?.[key];
    if (!Array.isArray(rows)) continue;
    const values = rows.filter(row => !row?.marketplace_id || row.marketplace_id === 'ATVPDKIKX0DER')
      .map(row => row?.value).filter(value => Number.isFinite(value) ||
        (typeof value === 'string' && value.trim() && !detectRawPii(value)));
    if (values.length) facts[key] = [...new Set(values)];
  }
  return facts;
}

function scenarioReviewFacts(period, scenario) {
  const ledger = scenario.cost_ledger ?? {};
  const inputs = Object.fromEntries(['price_usd', 'fx_cny_per_usd', 'pkg', 'headhaul', 'goods_cny_total', 'procurement_usd',
    'refund_fraction', 'physical_return_fraction', 'referral_terms', 'referral_fraction', 'fee_category'].filter(key => ledger[key] != null)
    .map(key => [key, ledger[key]]));
  const costs = lines => lines?.map(({ id, status, amount_usd }) => ({ id, status, amount_usd })).sort((a, b) => a.id.localeCompare(b.id));
  return { period, scenario_id: scenario.id, quote_id: scenario.quote_id, peer_asins: [...new Set(scenarioAsins(scenario))].sort(),
    anchor_price: scenario.price_anchor?.value, inputs, ledger_lines: costs(ledger.lines), cost_lines: costs(scenario.calculation?.lines),
    net_revenue_usd: scenario.calculation?.net_revenue_usd, net_cost_usd: scenario.calculation?.net_cost_usd,
    contribution_usd: scenario.contribution_usd, margin_fraction: scenario.margin };
}

function activeReviewScenarios(candidate) {
  const surviving = primaryPricingAsins(candidate);
  return collectPrimaryContainersForChecks(candidate).flatMap(period => period.scenarios
    .filter(scenario => scenario.coherent === true && scenarioAsins(scenario).some(id => surviving.has(id)))
    .map(scenario => ({ period: period.container_id, scenario })));
}

export function cardEconomicsSha256(candidate) {
  const scenarios = activeReviewScenarios(candidate).map(({ period, scenario }) => scenarioReviewFacts(period, scenario));
  if (!scenarios.length) return null;
  scenarios.sort((a, b) => a.period.localeCompare(b.period) || a.scenario_id.localeCompare(b.scenario_id));
  return sha256Hex(canonicalJson(scenarios));
}

// Older signed cards stored the collection line to six decimals. Accept that
// representation only if its sealed source ledger settles to the exact current digest.
export function matchesReviewedEconomics(candidate, signedDigest, { store, profile } = {}) {
  if (!signedDigest) return false;
  const current = cardEconomicsSha256(candidate);
  if (current === signedDigest) return true;
  if (!current || !store || !profile) return false;
  const sealed = store.db.prepare(`SELECT json_extract(c.decision_json,'$.candidate') AS original
    FROM reservoir_items r JOIN selection_run_cards c USING(reservoir_id)
    WHERE r.form_id=? AND json_extract(c.decision_json,'$.candidate.spec_sha256')=?
      AND json_extract(c.decision_json,'$.candidate.evidence_review.economics_sha256')=?`)
    .all(candidate.id, candidate.spec_sha256, signedDigest);
  for (const row of sealed) {
    const original = JSON.parse(row.original);
    if (original.spec_version !== candidate.spec_version || cardEconomicsSha256(original) !== signedDigest) continue;
    const scenarios = activeReviewScenarios(original).map(({ scenario }) => scenario);
    const collection = scenario => scenario.cost_ledger.lines.find(line => line.id === 'collection')?.amount_usd;
    const signedFees = scenarios.map(collection);
    settleCardEconomics(original, profile);
    const sameFees = scenarios.every((scenario, i) => {
      const fee = collection(scenario);
      return signedFees[i] === fee || (Number.isFinite(fee) && signedFees[i] === Number(fee.toFixed(6)));
    });
    if (sameFees && cardEconomicsSha256(original) === current) return true;
  }
  return false;
}

export function buildCardReviewPacket({ form, candidate, entry, store, specBaseDir, receiptDir,
  evidenceReader = new CanonicalEvidenceReader(specBaseDir), observationWindow = null }) {
  const surviving = primaryPricingAsins(candidate);
  const priceOnly = new Set((candidate.price_band_analysis?.mainstream_pool ?? [])
    .filter(row => row.price_reference_only === true && surviving.has(row.asin)).map(row => row.asin));
  const images = new Map();
  const peers = admittedPeers(entry, form, store, specBaseDir, surviving, priceOnly, images, evidenceReader);
  const originals = registeredOriginals(entry, store, evidenceReader);
  const registered = new Set(originals.flatMap(row => [row.canonicalSha, row.rawFileSha]));
  let keepaFacts = candidate.keepa_peer_facts_by_asin ?? {};
  // Older persisted cards predate the per-ASIN source hash. Reconstruct their binding
  // through the same admission logic, including the dated FBA offer for a quiet tail.
  if ([...surviving].some(asin => !registered.has(keepaFacts[asin]?.receipt_sha256))) {
    const proof = readSelectionEvidence(entry, form, specBaseDir, candidate.card_as_of_date, registered, store,
      { payloads: originals, evidenceReader, observationWindow });
    keepaFacts = Object.fromEntries([...proof.keepaHistory].map(([asin, parsed]) =>
      [asin, { ...keepaPricingEvidence(parsed), current_price_usd: parsed.current_price_usd, ...proof.priceSources.get(asin) }]));
  }
  const evidence = [];
  const cartonFacts = [];
  const add = (subjects, kind, facts, source, grain, units, date = null, window = null) => {
    const summary = canonicalJson(facts);
    const findings = facts.vision?.dimension_weight_findings;
    const rows = findings?.pkg_length_mm || findings?.package_dimensions_mm ? cartonFacts : evidence;
    rows.push({ subject_ids: subjects, kind, summary,
      source_ref: source, grain, units, observed_at: date, window,
      limitations: date && window ? null : '回执未单列此观测的日期或观察窗口。' });
  };
  const ids = [...surviving].sort();
  for (const id of ids) {
    const peer = peers.get(id);
    add([id], 'fact', peer.ruling, 'SpecMatcher SHA-256 ' + peer.sha, 'ASIN', '规格', null);
    const keepa = keepaFacts[id];
    peer.spec.spot_price_usd = keepa?.spot_price_usd ?? peer.spec.spot_price_usd;
    if (keepa?.receipt_sha256 && registered.has(keepa.receipt_sha256) && keepa.window_90d) {
      peer.spec.keepa_90d_median_usd = keepa.keepa_90d_median_usd;
      const { from, through } = keepa.window_90d;
      add([id], 'fact', { spot_price_usd: peer.spec.spot_price_usd, spot_observed_at: keepa.spot_observed_at ?? null,
        spot_receipt_sha256: keepa.spot_receipt_sha256 ?? null, keepa_latest_event_price_usd: keepa.current_price_usd,
        keepa_90d_median_usd: keepa.keepa_90d_median_usd, keepa_90d_low_usd: keepa.window_90d.low_usd ?? keepa.keepa_90d_low_usd,
        keepa_90d_high_usd: keepa.window_90d.high_usd ?? keepa.keepa_90d_high_usd, keepa_90d_steady: keepa.keepa_90d_steady },
      'Keepa SHA-256 ' + keepa.receipt_sha256, 'ASIN', 'USD', keepa.observed_at ?? through, from + '/' + through);
    }
  }
  const scenarios = activeReviewScenarios(candidate);
  const quotes = reviewSelectionQuotes({ store, form, candidate, observationWindow });
  const byQuote = new Map(quotes.map(quote => [quote.quote_id, quote]));
  if (!scenarios.length || scenarios.some(({ scenario }) => !byQuote.has(scenario.quote_id)))
    throw new Error('Gate-4 缺定价场景对应的同规格 1688 齐套结算原件。');
  for (const id of new Set(scenarios.map(({ scenario }) => scenario.quote_id))) {
    const quote = byQuote.get(id);
    const shot = readSelectionImage(quote.redacted_screenshot_path, specBaseDir, quote.redacted_webp_sha256);
    if (!shot) throw new Error('Gate-4 缺 1688 齐套结算截图原件。');
    images.set(shot.sha256, { path: shot.originalPath });
    const original = (entry.quotes_1688 ?? entry.quotes ?? []).find(row => row.quote_id === id);
    const imagePaths = new Map();
    const vision = original?.vision_receipt && readSelectionWorkflowLine(original.vision_receipt, '1688-vision',
      { form, baseDir: specBaseDir, receiptLedger: store, imagePaths, evidenceReader });
    let pictureRefs = vision?.receipt_sha256 === quote.vision_receipt_sha256
      ? bindInlineImages(vision.input.images ?? vision.input.image_urls, images, imagePaths) : [];
    if (original?.factory_1688_images?.length && JSON.parse(quote.sku_lines_json).some(line => line.offer_id === original.offer_id)) {
      const gallery = resolveWorkflowImages({ factory_1688_images: original.factory_1688_images }, specBaseDir, { db: store.db, paths: imagePaths });
      pictureRefs = [...new Set([...pictureRefs, ...bindInlineImages(gallery.factory_1688_images, images, imagePaths)])];
    }
    const freight = scenarios.find(row => row.scenario.quote_id === id).scenario.cost_ledger?.lines?.find(line => line.id === 'domestic_freight');
    const estimate = candidate.selection_checks?.completion_estimates?.find(row => row.quote_id === id);
    add([form.form_id], 'fact', { quote_id: id, factory_id: quote.factory_id, sku_lines: JSON.parse(quote.sku_lines_json),
      ...(estimate ? { base_sets: quote.actual_complete_sets, accessory_completion: estimate }
        : { complete_sets: quote.actual_complete_sets }),
      goods_cny_total: quote.goods_cny_total,
      supplier_role_signal: quote.supplier_role_signal,
      ...(quote.pkg && quote.manual_owner_entry === true && quote.package_confirmation_source === 'owner_confirmed'
        ? { package: quote.pkg, package_source: 'owner_confirmed_sample' } : {}),
      regular_goods_cny_per_set: quote.goods_cny_total / quote.actual_complete_sets,
      domestic_freight: freight && { status: freight.status, amount_usd: freight.amount_usd },
      ...(freight?.status === 'not_applicable' && freight.amount_usd === 0 ? {
        pricing_basis: estimate ? '主件常规结算加有依据的小配件补齐估算，待确认。核对实际缺件、依据及合计，核心缺件不适用。'
          : '1688 百套常规裸货价（ADR-0001 / ADR-0002）',
        bare_goods_disclosure: BARE_GOODS_DISCLOSURE_ZH,
        domestic_freight_advisory_cny_total: quote.domestic_freight_advisory_cny_total ?? quote.order_plan?.domestic_freight_advisory_cny_total ??
          quote.domestic_freight_cny_total ?? original?.domestic_shipping_total_cny ?? null,
      } : {}),
      package_note: '1688 页面与图片尺寸、重量仅供核对规格，不参与计费。',
      ui_readback: quote.ui_readback, vision: quote.vision_inspection, images_sha256: pictureRefs },
    '1688 screenshot ' + shot.sha256 + ' / Terra ' + quote.vision_receipt_sha256, '供应商 SKU', 'CNY / 套', quote.observed_at, quote.observed_at);
  }
  const calibration = candidate.sp_api_calibration;
  if (!calibration?.finalist_calibration_complete) throw new Error('Gate-4 缺 SP-API 校准原件。');
  let sources = calibration.receipt_sha256s;
  if (!sources) {
    // Older cards stored their admitted calibration inputs inline. Only cite
    // those exact originals or the ASIN's explicitly bound calibration bundle.
    const declared = entry.sp_api_calibration_inputs;
    const digests = new Set(declared?.asin === calibration.asin
      ? [declared.catalogItemRaw, declared.feesEstimateRaw, declared.restrictionsRaw].filter(Boolean).map(raw => sha256Hex(canonicalJson(raw)))
      : []);
    sources = originals.filter(({ body, bodySha, canonicalSha }) => digests.has(canonicalSha) || digests.has(bodySha) ||
      (body?.asin === calibration.asin && body.catalogItemRaw && body.feesEstimateRaw && body.restrictionsRaw)).map(row => row.canonicalSha);
  }
  if (!sources.length || sources.some(sha => !registered.has(sha))) throw new Error('Gate-4 缺 SP-API 当前规格原始回执的 SHA-256。');
  const comparisonCalibration = calibration.price_reference_only === true;
  const flexiblePeer = candidate.price_band_analysis?.mainstream_pool?.some(row =>
    row.asin === calibration.asin && row.flexible_comparable_pricing && surviving.has(row.asin));
  if (comparisonCalibration && !priceOnly.has(calibration.asin) && !flexiblePeer) {
    throw new Error('Gate-4 的 SP-API 观察回执已脱离本卡定价同行。');
  }
  add([comparisonCalibration ? calibration.asin : form.form_id], 'fact', { asin: calibration.asin,
    ...(comparisonCalibration ? { price_reference_only: true } : {}),
    official_pkg: calibration.official_pkg, fee_calibration: calibration.fee_calibration,
    ...(calibration.physical_catalog_package ? { physical_catalog_package: calibration.physical_catalog_package } : {}),
    referral_observations: calibration.referral_observations, restrictions: calibration.restrictions },
  'SP-API ' + [...new Set(sources)].sort().join(', '), 'ASIN', 'USD / lb / in', null);
  const targetAsin = targetListing(candidate, form).asin;
  for (const { body, canonicalSha, rawFileSha, provider } of originals) {
    if (provider !== 'sp_api' && !sources.includes(canonicalSha) && !sources.includes(rawFileSha)) continue;
    const catalog = body?.catalogItemRaw ? unwrapMcpEnvelope(body.catalogItemRaw) : body;
    for (const node of collectCatalogItemNodes(catalog)) {
      const asin = typeof node.asin === 'string' && node.asin.trim().toUpperCase();
      if (!asin || (!surviving.has(asin) && asin !== targetAsin && asin !== calibration.physical_catalog_package?.asin)) continue;
      const variant = catalogVariant(node);
      if (!Object.keys(variant).length) continue;
      add([surviving.has(asin) ? asin : form.form_id], 'fact',
        { asin, catalog_variant: variant, ...(priceOnly.has(asin) && { price_reference_only: true }) },
        'SP-API CatalogItems SHA-256 ' + canonicalSha, 'ASIN', '商品规格');
    }
  }
  for (const { period, scenario } of scenarios) {
    const asin = scenario.price_anchor.target_variant_asin;
    const median = peers.get(asin)?.spec.keepa_90d_median_usd;
    const priceBasis = scenario.is_fee_cliff_breakpoint ? 'in_band_fee_breakpoint' :
      (median != null && scenario.price_anchor.value === median ? 'verified_keepa_90d_median_usd' : 'admitted_peer_price');
    add([...new Set(scenarioAsins(scenario))].filter(id => surviving.has(id)), 'inference',
      { ...scenarioReviewFacts(period, scenario), price_basis: priceBasis },
    '场景 ' + scenario.id + ' / ' + priceBasis, '可售套 / 经营期', 'USD / 比例', candidate.card_as_of_date, period);
  }
  const revision = form.spec_sha256;
  const rules = BUSINESS_THRESHOLDS.gate4_recalculation_findings.map(id => ({
    criterion_id: id, description: criteria[id], required: true }));
  if (cartonFacts.length) {
    // Keep the cited carton evidence in its historical position for signed reviews.
    evidence.splice(1, 0, ...cartonFacts);
    rules.push({ criterion_id: 'outer_carton_only', required: false,
      description: '仅当同行实物尺寸、功能和配件可比，唯一尺寸疑点是工厂外盒待实测时引用，并注明对应的 1688 报价。' });
  }
  const packet = { schema_version: 'evidence-review-draft-v1', form_spec_sha256: revision, economics_sha256: cardEconomicsSha256(candidate),
    candidate: { subject_id: form.form_id, intended_use: form.buyer_task,
      saleable_spec: { components: candidate.saleable_set_composition, material: form.grade_or_material, ...entry.physical_spec },
      unknown_fields: form.grade_or_material ? [] : ['规格未登记具体材质牌号'] },
    subjects: ids.map(id => ({ subject_id: id, spec: peers.get(id).spec })),
    criteria: { criteria_version: 'Gate4-20261203', rules },
    questions: [{ question_id: 'review', question: '逐同行核对五类问题。细分牌号缺失或卖家属性栏矛盾请列为拿样问厂确认项。' +
      '若仅缺当前 1688 报价详情页侧面或背面图，在 gaps 的 resolution_evidence 填写 factory_1688_views。' +
      (priceOnly.size ? '标记为仅用于定价的同行需核对买家任务、等级与售价可比性。用候选自身的报价、包规和适用费率复算毛利。' : ''),
      subject_ids: ids, criterion_ids: rules.map(rule => rule.criterion_id) }],
    evidence: evidence.map((row, index) => ({ ...row, evidence_id: 'source-' + (index + 1) })),
    attachment_sha256s: [...images.keys()] };
  packet.review_id = 'card-review-' + sha256Hex(canonicalJson(packet));
  return { packet, attachmentFiles: reviewFiles(images, receiptDir, specBaseDir) };
}
