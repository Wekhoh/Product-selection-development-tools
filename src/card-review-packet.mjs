import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { parseSellerSpriteKeepaPayload } from './adapters/keepa.mjs';
import { parseMcpReceiptText, unwrapMcpEnvelope } from './adapters/mcp-envelope.mjs';
import { collectPrimaryContainersForChecks, primaryPricingAsins, scenarioAsins } from './peer-comparability-rulings.mjs';
import { peerMatchPackets, readSelectionWorkflowLine, verifiedSelectionQuote } from './selection-evidence.mjs';
import { readSelectionImage } from './selection-presentation.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';
import { hasValidRasterMagicBytes } from './utils/raster.mjs';

const criteria = {
  missing_accessory: '整套件数、型号与配件是否一致。',
  wrong_dimensions: '实物尺寸、容积或长度是否有影响买家用途的差异。',
  false_material_claim: '是否有实证表明大类材质虚标。未标细分牌号归入拿样问厂。',
  different_structure_or_function: '实物结构、工作方式和买家任务是否不同。',
  incorrect_price_or_margin: '复算 SKU 齐套采购单价、同行价格和各场景毛利。',
};

function bindInlineImages(images, bindings) {
  const refs = [];
  for (const image of images ?? []) {
    const match = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i.exec(image);
    if (!match) continue;
    const bytes = Buffer.from(match[2], 'base64');
    if (!hasValidRasterMagicBytes(bytes, match[1])) throw new Error('Gate-4 原回执图片魔数不符。');
    const sha = sha256Hex(bytes);
    if (!bindings.has(sha)) bindings.set(sha, { bytes, extension: match[1] });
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

function admittedPeers(entry, form, store, specBaseDir, surviving, images) {
  const peers = new Map();
  for (const { packet, directory } of peerMatchPackets(entry.selection_evidence, specBaseDir)) {
    const line = readSelectionWorkflowLine(packet, ['spec-matcher', 'spec-matcher-pack'],
      { form, baseDir: directory, receiptLedger: store });
    if (!line) continue;
    const { input, result } = line;
    const packed = result.contract === 'SpecMatcherPack';
    const rulings = packed ? new Map(result.matches.map(row => [row.asin, row])) : null;
    for (const peer of packed ? input.peers : [input]) {
      const listing = peer.peer_listing ?? peer.subject_spec;
      const asin = String(listing.asin).toUpperCase();
      if (!surviving.has(asin)) continue;
      const ruling = packed ? rulings.get(asin) : result;
      if (ruling?.comparable_for_q31 !== true) continue;
      // Keep the detail needed to recheck construction and material. Provider arrays of
      // unrelated keywords and traffic counters do not belong to a final-review spec.
      const observedSpec = Object.fromEntries(['asin', 'title', 'model', 'size', 'dimensions', 'material', 'color',
        'variation', 'attributes', 'number_of_items', 'packCount', 'quantity', 'price', 'price_usd', 'coupon', 'buyer_task',
        'pkg_dimensions', 'pkg_weight', 'sp_api_bullet_5', 'sp_api_title_differentiation']
        .filter(key => listing[key] != null).map(key => [key, listing[key]]));
      const uris = packed ? peer.image_indices.map(index => input.images[index]) : input.images ?? input.image_urls;
      peers.set(asin, { spec: observedSpec, ruling: { verdict: ruling.verdict, scope: ruling.scope, buyer_task: ruling.buyer_task,
        reason: ruling.reason, evidence_refs: ruling.evidence_refs, images_sha256: bindInlineImages(uris, images) },
        sha: line.receipt_sha256 });
    }
  }
  if (!surviving.size || [...surviving].some(asin => !peers.has(asin))) throw new Error('Gate-4 缺当前定价同行的已验源 SpecMatcher 原件。');
  return peers;
}

function calibrationSources(entry, store, specBaseDir) {
  const explicit = new Set(Object.values(entry.sp_api_calibration_inputs ?? {}).filter(value => value && typeof value === 'object')
    .map(value => sha256Hex(canonicalJson(value))));
  const hasReceipt = store.db.prepare("SELECT 1 FROM api_request_ledger WHERE payload_sha256 IN (?,?) AND status='completed'");
  const sources = new Set();
  for (const file of entry.raw_receipt_files ?? []) {
    const path = resolve(/^[.]local[/\\]/.test(file) ? process.cwd() : specBaseDir, file);
    const bytes = readFileSync(path);
    const envelope = parseMcpReceiptText(bytes.toString('utf8'), file);
    const sha = sha256Hex(canonicalJson(envelope));
    if (!hasReceipt.get(sha, sha256Hex(bytes))) continue;
    const body = unwrapMcpEnvelope(envelope);
    if (explicit.has(sha) || explicit.has(sha256Hex(canonicalJson(body))) || body?.catalogItemRaw || body?.feesEstimateRaw ||
        body?.restrictionsRaw || body?.FeesEstimateResult || body?.FeesEstimateResultList ||
        body?.payload?.FeesEstimateResult || Array.isArray(body?.restrictions) ||
        (body?.asin && (Array.isArray(body?.dimensions) || body?.attributes?.item_package_dimensions))) sources.add(sha);
  }
  return [...sources].sort();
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

function verifiedKeepaFactsByAsin(entry, candidate, store, specBaseDir) {
  const byAsin = new Map();
  const evidenceRows = Array.isArray(candidate?.evidence) ? candidate.evidence : [];
  const evidenceBySha = new Map(
    evidenceRows.filter(row => row?.receipt_sha256).map(row => [row.receipt_sha256, row]),
  );
  const hasLedgerRow = store?.db
    ? store.db.prepare("SELECT 1 FROM api_request_ledger WHERE payload_sha256 IN (?,?) AND status='completed'")
    : null;

  for (const file of entry?.raw_receipt_files ?? []) {
    const path = resolve(/^[.]local[/\\]/.test(file) ? process.cwd() : specBaseDir, file);
    if (!existsSync(path)) continue;
    const bytes = readFileSync(path);
    let envelope;
    try {
      envelope = parseMcpReceiptText(bytes.toString('utf8'), file);
    } catch {
      continue;
    }
    const canonicalSha = sha256Hex(canonicalJson(envelope));
    const rawSha = sha256Hex(bytes);
    const matchedEvidence = evidenceBySha.get(canonicalSha) ?? evidenceBySha.get(rawSha) ?? null;
    if (hasLedgerRow && !hasLedgerRow.get(canonicalSha, rawSha) && !matchedEvidence) continue;
    const body = unwrapMcpEnvelope(envelope);
    const candidateNodes = [
      body,
      body?.data,
      ...(Array.isArray(body?.items) ? body.items : []),
      ...(Array.isArray(body?.data?.items) ? body.data.items : []),
    ].filter(node => node && typeof node === 'object');
    for (const node of candidateNodes) {
      let parsed;
      try {
        parsed = parseSellerSpriteKeepaPayload(node, { asOfDate: candidate?.card_as_of_date ?? null });
      } catch {
        parsed = null;
      }
      if (!parsed?.valid || typeof parsed.asin !== 'string') continue;
      const asin = parsed.asin.trim().toUpperCase();
      const win = parsed.window_90d;
      byAsin.set(asin, {
        receipt_sha256: matchedEvidence?.receipt_sha256 ?? canonicalSha,
        observed_at: matchedEvidence?.observed_at ?? parsed.observed_at ?? win?.through ?? null,
        facts: {
          current_price_usd: parsed.latest_price_usd ?? win?.latest_usd ?? null,
          keepa_90d_median_usd: win?.median_usd ?? null,
          keepa_90d_low_usd: win?.low_usd ?? null,
          keepa_90d_high_usd: win?.high_usd ?? null,
          keepa_90d_steady: win?.is_steady ?? null,
          date_window: win?.from && win?.through ? `${win.from}/${win.through}` : null,
        },
      });
    }
  }
  return byAsin;
}

export function buildCardReviewPacket({ form, candidate, entry, store, specBaseDir, receiptDir }) {
  const surviving = primaryPricingAsins(candidate);
  const images = new Map();
  const peers = admittedPeers(entry, form, store, specBaseDir, surviving, images);
  const keepaReceiptsByAsin = verifiedKeepaFactsByAsin(entry, candidate, store, specBaseDir);
  const evidence = [];
  const cartonFacts = [];
  const add = (subjects, kind, facts, source, grain, units, date = null, window = null) => {
    const summary = canonicalJson(facts);
    const rows = facts.package_clamped_to_bare_envelope ? cartonFacts : evidence;
    rows.push({ subject_ids: subjects, kind, summary,
      source_ref: source, grain, units, observed_at: date, window,
      limitations: date && window ? null : '回执未单列此观测的日期或观察窗口。' });
  };
  const ids = [...surviving].sort();
  for (const id of ids) {
    const peer = peers.get(id);
    add([id], 'fact', peer.ruling, 'SpecMatcher SHA-256 ' + peer.sha, 'ASIN', '规格', null);
    const keepa = candidate.keepa_peer_facts_by_asin?.[id];
    const verifiedKeepa = keepaReceiptsByAsin.get(id) ?? null;
    const structuredEvidence = (candidate.evidence ?? []).find(row =>
      row?.receipt_sha256 && (
        (keepa?.receipt_sha256 && row.receipt_sha256 === keepa.receipt_sha256) ||
        ((row.evidence_kind === 'keepa_price_history' || row.tool_name === 'keepa_price_history') &&
          (String(row.asin ?? '').toUpperCase() === id || (Array.isArray(row.subject_ids) && row.subject_ids.includes(id))))
      ),
    );
    const keepaSha = structuredEvidence?.receipt_sha256 ?? verifiedKeepa?.receipt_sha256 ?? null;
    const keepaObservedAt = structuredEvidence?.observed_at ?? verifiedKeepa?.observed_at ?? null;
    const keepaFacts = keepa
      ? {
          current_price_usd: keepa.current_price_usd,
          keepa_90d_median_usd: keepa.keepa_90d_median_usd,
          keepa_90d_low_usd: keepa.keepa_90d_low_usd,
          keepa_90d_high_usd: keepa.keepa_90d_high_usd,
          keepa_90d_steady: keepa.keepa_90d_steady,
          date_window: keepa.date_window,
        }
      : verifiedKeepa?.facts ?? null;
    if (keepaSha && keepaFacts) {
      add([id], 'fact', keepaFacts, 'Keepa SHA-256 ' + keepaSha, 'ASIN', 'USD', keepaObservedAt, '90d');
    }
  }
  const scenarios = activeReviewScenarios(candidate);
  const quotes = store.getQuotesForForm(form.form_id).filter(quote =>
    quote.spec_version === form.spec_version && verifiedSelectionQuote(quote));
  const byQuote = new Map(quotes.map(quote => [quote.quote_id, quote]));
  if (!scenarios.length || scenarios.some(({ scenario }) => !byQuote.has(scenario.quote_id)))
    throw new Error('Gate-4 缺定价场景对应的同规格 1688 齐套结算原件。');
  for (const id of new Set(scenarios.map(({ scenario }) => scenario.quote_id))) {
    const quote = byQuote.get(id);
    const shot = readSelectionImage(quote.redacted_screenshot_path, specBaseDir, quote.redacted_webp_sha256);
    if (!shot) throw new Error('Gate-4 缺 1688 齐套结算截图原件。');
    images.set(shot.sha256, { path: shot.originalPath });
    const original = (entry.quotes_1688 ?? entry.quotes ?? []).find(row => row.quote_id === id);
    const vision = original?.vision_receipt && readSelectionWorkflowLine(original.vision_receipt, '1688-vision', { form, baseDir: specBaseDir, receiptLedger: store });
    const pictureRefs = vision?.receipt_sha256 === quote.vision_receipt_sha256
      ? bindInlineImages(vision.input.images ?? vision.input.image_urls, images) : [];
    add([form.form_id], 'fact', { quote_id: id, factory_id: quote.factory_id, sku_lines: JSON.parse(quote.sku_lines_json),
      complete_sets: quote.actual_complete_sets, goods_cny_total: quote.goods_cny_total, package: quote.pkg,
      ...(quote.package_clamped_to_bare_envelope ? {
        pkg_confirmed_by_factory: false, package_clamped_to_bare_envelope: true, outer_dimensions_mm: quote.outer_dimensions_mm,
        factory_readback: vision?.result.dimension_weight_findings ?? null,
        package_note: '按刚性裸品下限上调了外盒尺寸；计费同时核对参考箱规，待拿样实测外盒三边和毛重。',
      } : {}),
      ui_readback: quote.ui_readback, vision: quote.vision_inspection, images_sha256: pictureRefs },
    '1688 screenshot ' + shot.sha256 + ' / Terra ' + quote.vision_receipt_sha256, '供应商 SKU', 'CNY / 套', quote.observed_at, quote.observed_at);
  }
  const calibration = candidate.sp_api_calibration;
  if (!calibration?.finalist_calibration_complete) throw new Error('Gate-4 缺 SP-API 校准原件。');
  const sources = calibrationSources(entry, store, specBaseDir);
  if (!sources.length) throw new Error('Gate-4 缺 SP-API 当前规格原始回执的 SHA-256。');
  add([form.form_id], 'fact', { asin: calibration.asin, official_pkg: calibration.official_pkg, fee_calibration: calibration.fee_calibration,
    referral_observations: calibration.referral_observations, restrictions: calibration.restrictions },
  'SP-API ' + [...new Set(sources)].sort().join(', '), 'ASIN', 'USD / lb / in', null);
  for (const { period, scenario } of scenarios) {
    add([...new Set(scenarioAsins(scenario))].filter(id => surviving.has(id)), 'inference', scenarioReviewFacts(period, scenario),
    '场景 ' + scenario.id + ' / 价格依据 ' + (scenario.price_anchor.evidence ?? []).join(', '), '可售套 / 经营期', 'USD / 比例', candidate.card_as_of_date, period);
  }
  const revision = form.spec_sha256;
  const rules = BUSINESS_THRESHOLDS.gate4_recalculation_findings.map(id => ({
    criterion_id: id, description: criteria[id], required: true }));
  if (cartonFacts.length) {
    // Place the disputed carton directly after the first peer's specification, starting at source-2.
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
    questions: [{ question_id: 'review', question: '逐同行核对五类问题。细分牌号缺失或卖家属性栏矛盾请列为拿样问厂确认项。',
      subject_ids: ids, criterion_ids: rules.map(rule => rule.criterion_id) }],
    evidence: evidence.map((row, index) => ({ ...row, evidence_id: 'source-' + (index + 1) })),
    attachment_sha256s: [...images.keys()] };
  packet.review_id = 'card-review-' + sha256Hex(canonicalJson(packet));
  return { packet, attachmentFiles: reviewFiles(images, receiptDir, specBaseDir) };
}
