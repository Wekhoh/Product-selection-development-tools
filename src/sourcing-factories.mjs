import { inflateSync } from 'node:zlib';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { invalid1688ReadbackField } from './contracts.mjs';
import {
  evaluateSingleFactoryCompleteKit,
  extractNormalizedFactoryIdentityKeys,
  resolveVerifiedFactoryKey,
} from './fba-calculator.mjs';
import { sha256Hex } from './utils/objects.mjs';

export const PASSED_1688_VISION_VERDICTS = Object.freeze(['match', 'exact_match', 'approximate_match', 'comparable']);

const DATA_IMAGE_B64_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/i;

function decodeImageBytes(bytesOrDataUri) {
  if (Buffer.isBuffer(bytesOrDataUri)) return bytesOrDataUri;
  if (bytesOrDataUri instanceof Uint8Array) return Buffer.from(bytesOrDataUri);
  if (typeof bytesOrDataUri === 'string') {
    const match = DATA_IMAGE_B64_RE.exec(bytesOrDataUri.trim());
    if (match) return Buffer.from(match[1], 'base64');
  }
  return null;
}

export function computeImageSha256(bytesOrDataUri) {
  const buf = decodeImageBytes(bytesOrDataUri);
  if (!buf || buf.length === 0) return null;
  return sha256Hex(buf);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Pure in-memory 64-bit horizontal-gradient perceptual hash (`dHash`) for PNG thumbnails/photos.
 * Returns a 16-char lowercase hex string, or `null` if the buffer is not a non-interlaced 8/16-bit PNG.
 */
export function computePngDHash64Hex(pngBytesOrDataUri) {
  const buf = decodeImageBytes(pngBytesOrDataUri);
  if (!buf || buf.length < 57) return null;
  if (
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47 ||
    buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a
  ) {
    return null;
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  const idatChunks = [];
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    if (offset + 12 + len > buf.length) return null;
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (type === 'IHDR') {
      if (len !== 13) return null;
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
      if (width < 2 || height < 2 || width > 8192 || height > 8192 || interlace !== 0) return null;
      if (![8, 16].includes(bitDepth)) return null;
      if (![0, 2, 3, 4, 6].includes(colorType)) return null;
      if (colorType === 3 && bitDepth !== 8) return null;
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + len;
  }
  if (!width || !height || idatChunks.length === 0) return null;
  if (colorType === 3 && (!palette || palette.length < 3)) return null;

  const channels = colorType === 2 ? 3 : colorType === 6 ? 4 : colorType === 4 ? 2 : 1;
  const bytesPerPixel = channels * (bitDepth / 8);
  const stride = width * bytesPerPixel;
  let raw;
  try {
    raw = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
  if (raw.length < height * (1 + stride)) return null;

  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filterType = raw[y * (1 + stride)];
    const rowInStart = y * (1 + stride) + 1;
    const rowOutStart = y * stride;
    const prevRowStart = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[rowInStart + x];
      const left = x >= bytesPerPixel ? pixels[rowOutStart + x - bytesPerPixel] : 0;
      const up = y > 0 ? pixels[prevRowStart + x] : 0;
      const upLeft = (y > 0 && x >= bytesPerPixel) ? pixels[prevRowStart + x - bytesPerPixel] : 0;
      let recon = val;
      if (filterType === 1) recon = (val + left) & 0xff;
      else if (filterType === 2) recon = (val + up) & 0xff;
      else if (filterType === 3) recon = (val + ((left + up) >> 1)) & 0xff;
      else if (filterType === 4) recon = (val + paethPredictor(left, up, upLeft)) & 0xff;
      else if (filterType !== 0) return null;
      pixels[rowOutStart + x] = recon;
    }
  }

  const stepBytes = bitDepth / 8;
  const pixelLuminance = (px, py) => {
    const base = py * stride + px * bytesPerPixel;
    if (colorType === 0 || colorType === 4) return pixels[base];
    if (colorType === 3) {
      const idx = pixels[base] * 3;
      if (idx + 2 >= palette.length) return 0;
      return 0.299 * palette[idx] + 0.587 * palette[idx + 1] + 0.114 * palette[idx + 2];
    }
    const r = pixels[base];
    const g = pixels[base + stepBytes];
    const b = pixels[base + 2 * stepBytes];
    return 0.299 * r + 0.587 * g + 0.114 * b;
  };

  // Downsample by box-averaging into a 9-wide x 8-high luminance grid, then compare horizontal neighbors.
  const grid = Array.from({ length: 8 }, () => new Float64Array(9));
  for (let gy = 0; gy < 8; gy++) {
    const y0 = Math.floor((gy * height) / 8);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / 8));
    for (let gx = 0; gx < 9; gx++) {
      const x0 = Math.floor((gx * width) / 9);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / 9));
      let sum = 0;
      let count = 0;
      for (let py = y0; py < y1; py++) {
        for (let px = x0; px < x1; px++) {
          sum += pixelLuminance(px, py);
          count++;
        }
      }
      grid[gy][gx] = count > 0 ? sum / count : 0;
    }
  }

  let bits = 0n;
  for (let gy = 0; gy < 8; gy++) {
    for (let gx = 0; gx < 8; gx++) {
      bits = (bits << 1n) | (grid[gy][gx] > grid[gy][gx + 1] ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, '0');
}

export function hammingDistanceHex64(aHex, bHex) {
  if (typeof aHex !== 'string' || typeof bHex !== 'string') return Infinity;
  const cleanA = aHex.trim().toLowerCase();
  const cleanB = bHex.trim().toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(cleanA) || !/^[0-9a-f]{16}$/.test(cleanB)) return Infinity;
  let xor = BigInt(`0x${cleanA}`) ^ BigInt(`0x${cleanB}`);
  let dist = 0;
  while (xor > 0n) {
    xor &= xor - 1n;
    dist++;
  }
  return dist;
}

class DisjointSet {
  constructor(size) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }
  find(i) {
    let root = i;
    while (this.parent[root] !== root) root = this.parent[root];
    let cur = i;
    while (cur !== root) {
      const next = this.parent[cur];
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }
  union(a, b) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      if (ra < rb) this.parent[rb] = ra;
      else this.parent[ra] = rb;
    }
  }
}

function normalizeClusterToken(prefix, raw) {
  if (typeof raw !== 'string' && !(typeof raw === 'number' && Number.isSafeInteger(raw))) return null;
  const trimmed = String(raw).trim().toLowerCase();
  return trimmed ? `${prefix}:${trimmed}` : null;
}

function supplierTierPriority(offer) {
  const badgeText = [
    offer?.supplier_badge,
    offer?.badge,
    offer?.seller_tag,
    offer?.shop_tag,
    offer?.tags,
  ].flat().filter(v => typeof v === 'string').join(' ');
  const role = offer?.supplier_role_signal ?? null;
  if (role === 'probable_reseller_clone') return 4;
  if (/超级工厂|源头厂|源头厂家/u.test(badgeText) || role === 'source_factory') return 1;
  if (/实力商家|工厂|厂家/u.test(badgeText)) return 2;
  return 3;
}

function offerComparablePriceCny(offer) {
  for (const v of [offer?.unit_price_cny, offer?.price_cny, offer?.goods_cny_per_unit, offer?.goods_cny_total]) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  }
  return Infinity;
}

/**
 * Protocol 2 (Stages A & B): Multi-field identity Union-Find + image `sha256` / 64-bit `dHash` (Hamming <= 4)
 * + `SearchOfferRanker1688` / `VisionInspector1688` visual mold cluster deduplication.
 * Selects 1 best representative source factory per physical mold/photo cluster and keeps siblings as backups.
 */
export function cluster1688OffersByIdentityAndImage(offers = [], { maxHammingDistance = 4 } = {}) {
  if (!Array.isArray(offers) || offers.length === 0) {
    return { clusters: [], primary_offers: [], offer_cluster_by_id: new Map() };
  }
  const dsu = new DisjointSet(offers.length);
  const firstIndexByToken = new Map();
  const dhashes = [];

  for (let i = 0; i < offers.length; i++) {
    const offer = offers[i] ?? {};
    const tokens = new Set(extractNormalizedFactoryIdentityKeys(offer));
    const directKeys = [
      normalizeClusterToken('offer', offer.offer_id),
      normalizeClusterToken('factory', offer.canonical_factory_key),
      normalizeClusterToken('img_sha', offer.image_sha256 ?? offer.thumbnail_sha256 ?? offer.redacted_webp_sha256 ?? computeImageSha256(offer.image_bytes ?? offer.thumbnail_data_uri)),
      normalizeClusterToken('code_img_cluster', offer.code_image_cluster_id),
      normalizeClusterToken('visual_cluster', offer.visual_mold_or_photo_cluster_id),
      normalizeClusterToken('visual_cluster', offer.cloned_from_prior_cluster_id),
    ];
    for (const tk of directKeys) {
      if (tk) tokens.add(tk);
    }
    if (offer.canonical_factory_key) {
      for (const fieldPrefix of ['factory_id', 'supplier_id', 'seller_member_id', 'credit_code', 'company_name', 'shop_url']) {
        const candidatePrefixed = `${fieldPrefix}:${String(offer.canonical_factory_key).trim().toLowerCase()}`;
        if (firstIndexByToken.has(candidatePrefixed)) {
          dsu.union(firstIndexByToken.get(candidatePrefixed), i);
        }
      }
    }
    for (const tk of tokens) {
      if (firstIndexByToken.has(tk)) {
        dsu.union(firstIndexByToken.get(tk), i);
      } else {
        firstIndexByToken.set(tk, i);
      }
    }
    const rawDhash = typeof offer.dhash_hex === 'string'
      ? offer.dhash_hex.trim().toLowerCase()
      : computePngDHash64Hex(offer.image_bytes ?? offer.thumbnail_data_uri);
    dhashes.push(rawDhash && /^[0-9a-f]{16}$/.test(rawDhash) ? rawDhash : null);
  }

  for (let i = 0; i < offers.length; i++) {
    if (!dhashes[i]) continue;
    for (let j = i + 1; j < offers.length; j++) {
      if (dhashes[j] && hammingDistanceHex64(dhashes[i], dhashes[j]) <= maxHammingDistance) {
        dsu.union(i, j);
      }
    }
  }

  const membersByRoot = new Map();
  for (let i = 0; i < offers.length; i++) {
    const root = dsu.find(i);
    if (!membersByRoot.has(root)) membersByRoot.set(root, []);
    membersByRoot.get(root).push(offers[i]);
  }

  const clusters = [];
  const primaryOffers = [];
  const offerClusterById = new Map();
  let clusterIdx = 0;
  for (const members of membersByRoot.values()) {
    clusterIdx++;
    const explicitClusterId = members.map(m => m?.visual_mold_or_photo_cluster_id ?? m?.code_image_cluster_id).find(Boolean);
    const clusterId = explicitClusterId ? String(explicitClusterId) : `mold-cluster-${clusterIdx}`;
    const sorted = [...members].sort((a, b) => {
      const aComplete = a?.complete_kit_likely === false || a?.demoted === true ? 1 : 0;
      const bComplete = b?.complete_kit_likely === false || b?.demoted === true ? 1 : 0;
      if (aComplete !== bComplete) return aComplete - bComplete;
      const aTier = supplierTierPriority(a);
      const bTier = supplierTierPriority(b);
      if (aTier !== bTier) return aTier - bTier;
      const aPrice = offerComparablePriceCny(a);
      const bPrice = offerComparablePriceCny(b);
      if (aPrice !== bPrice) return aPrice - bPrice;
      return String(a?.offer_id ?? '').localeCompare(String(b?.offer_id ?? ''));
    });
    const representative = sorted[0];
    const backups = sorted.slice(1);
    clusters.push({
      cluster_id: clusterId,
      representative_offer: representative,
      backup_offers: backups,
      member_offer_ids: sorted.map(m => m?.offer_id).filter(Boolean).map(String),
    });
    primaryOffers.push(representative);
    for (const m of sorted) {
      if (m?.offer_id != null) offerClusterById.set(String(m.offer_id), clusterId);
    }
  }

  return {
    clusters,
    primary_offers: primaryOffers,
    offer_cluster_by_id: offerClusterById,
  };
}

export function selectRepresentativeOffersPerCluster(offers = [], options = {}) {
  return cluster1688OffersByIdentityAndImage(offers, options).primary_offers;
}

export function sourcingQuoteFromRow(row) {
  const { pkg_json, fx_cny_per_usd, ...quote } = row;
  if (pkg_json != null) quote.pkg = JSON.parse(pkg_json);
  if (fx_cny_per_usd != null) quote.fx_cny_per_usd = fx_cny_per_usd;
  if (typeof quote.sensitive_freebie_flags_json === 'string' && quote.sensitive_freebie_flags_json.trim()) {
    try {
      const parsedFlags = JSON.parse(quote.sensitive_freebie_flags_json);
      if (parsedFlags && typeof parsedFlags === 'object' && !Array.isArray(parsedFlags)) {
        quote.sensitive_freebie_flags = parsedFlags;
      }
    } catch { /* ignore */ }
  }
  if (quote.order_plan_json) {
    try {
      const parsedPlan = JSON.parse(quote.order_plan_json);
      if (parsedPlan?.carton_pack_unverified_stage1 === true) {
        quote.carton_pack_unverified_stage1 = true;
        quote.carton_verification_tag = parsedPlan.carton_verification_tag ?? '整箱装箱率待向客服核实';
      }
      if (parsedPlan?.vision_receipt_sha256) quote.vision_receipt_sha256 = parsedPlan.vision_receipt_sha256;
      if (parsedPlan?.vision_inspection) quote.vision_inspection = parsedPlan.vision_inspection;
      if (parsedPlan?.pkg_confirmed_by_factory === true) quote.pkg_confirmed_by_factory = true;
      if (parsedPlan?.package_clamped_to_bare_envelope) {
        quote.pkg_confirmed_by_factory = false;
        quote.package_clamped_to_bare_envelope = true;
        quote.outer_dimensions_mm = parsedPlan.outer_dimensions_mm;
      }
      if (parsedPlan?.ui_readback && typeof parsedPlan.ui_readback === 'object') {
        quote.ui_readback = parsedPlan.ui_readback;
        quote.ui_readback_verified = !invalid1688ReadbackField(parsedPlan.ui_readback, { allowQuantityAlias: true });
      } else if (parsedPlan?.ui_readback_verified === false) {
        quote.ui_readback_verified = false;
      }
      if (parsedPlan?.pricing_basis === 'bare_goods_1688' || parsedPlan?.pricing_basis === 'landed_domestic_explicit') {
        quote.pricing_basis = parsedPlan.pricing_basis;
      }
      if (parsedPlan?.domestic_freight_advisory_cny_total !== undefined) {
        quote.domestic_freight_advisory_cny_total = parsedPlan.domestic_freight_advisory_cny_total;
      }
      if (parsedPlan?.manual_owner_entry === true) {
        quote.manual_owner_entry = true;
      }
      for (const v2Key of [
        'visual_mold_or_photo_cluster_id',
        'code_image_cluster_id',
        'cloned_from_prior_cluster_id',
        'supplier_role_signal',
        'destination_province',
        'destination_city',
        'bare_product_pkg',
        'packaging_trim_feasibility',
      ]) {
        if (quote[v2Key] === undefined && parsedPlan?.[v2Key] !== undefined) {
          quote[v2Key] = parsedPlan[v2Key];
        }
      }
    } catch { /* ignore */ }
  }
  if (!quote.pricing_basis) {
    quote.pricing_basis = quote.domestic_freight_cny_total == null ? 'bare_goods_1688' : 'landed_domestic_explicit';
  }
  if (quote.domestic_freight_advisory_cny_total === undefined) {
    quote.domestic_freight_advisory_cny_total = null;
  }
  return quote;
}

// A shortlist is capped and may cover only one photograph or page. Exhaustion
// requires the complete observed page sequence and all of its ranked offers.
export function soleComparableFactory(rankedOffers, pages) {
  if (!Array.isArray(pages) || !pages.length || !Array.isArray(rankedOffers)) return false;
  const observedIds = new Set();
  for (const [index, page] of pages.entries()) {
    if (page?.page !== index + 1 || page.has_more !== (index < pages.length - 1) ||
        typeof page.receipt_ref !== 'string' || !page.receipt_ref.trim() || !Array.isArray(page.offer_ids)) return false;
    for (const id of page.offer_ids) observedIds.add(String(id));
  }
  if (observedIds.size !== rankedOffers.length || rankedOffers.some(row => !observedIds.has(String(row?.offer_id ?? '')))) {
    return false;
  }

  const comparable = [];
  let matched = false;
  for (const row of rankedOffers) {
    if (row.predicate_refused || row.choice_refused) return false;
    const clearlyNonComparableSpec = row.complete_kit_likely === false &&
      (row.demoted === true || ['demote_bare_part_or_incomplete', 'demote_wrong_spec_or_material', 'demote_trading_or_low_fit'].includes(row.rank_tier));
    if (clearlyNonComparableSpec) continue;
    // Never skip a `complete_kit_likely: true` offer merely because Luna guessed `demote_trading_or_low_fit` or `demoted: true`!
    comparable.push(row);
    if (row.rank_tier === 'priority_complete_kit_factory' && row.complete_kit_likely === true) matched = true;
  }
  if (!matched || comparable.length === 0) return false;

  // Every surviving comparable offer must carry a verifiable factory or mold-cluster identity and collapse to 1 cluster.
  if (comparable.every(row => Boolean(row.canonical_factory_key))) {
    const normalizedForKit = comparable.map(row => ({
      ...row,
      factory_id: row.factory_id ?? row.canonical_factory_key,
    }));
    if (evaluateSingleFactoryCompleteKit({ sku_lines: normalizedForKit }).is_single_factory_complete_kit) {
      return true;
    }
  }
  const hasExplicitIdentityOnEveryRow = comparable.every(row =>
    Boolean(row.canonical_factory_key) ||
    extractNormalizedFactoryIdentityKeys(row).length > 0 ||
    Boolean(row.visual_mold_or_photo_cluster_id) ||
    Boolean(row.code_image_cluster_id),
  );
  if (!hasExplicitIdentityOnEveryRow) return false;
  return cluster1688OffersByIdentityAndImage(comparable).clusters.length === 1;
}

export function isQuoteBareGoods(quote) {
  return Boolean(
    quote?.pricing_basis === 'bare_goods_1688' ||
    quote?.bare_goods_screening === true ||
    quote?.domestic_freight_cny_total === null ||
    quote?.domestic_freight_cny_total === undefined,
  );
}

function collectQuoteClusterTokens(quote, rankOffersByOfferId = null) {
  const kit = evaluateSingleFactoryCompleteKit(quote);
  if (kit.is_cross_factory_or_incomplete) return null;
  const resolvedKey = resolveVerifiedFactoryKey(quote);
  const identityKeys = extractNormalizedFactoryIdentityKeys(quote);
  if (!resolvedKey && identityKeys.length === 0) return null;

  const tokens = new Set();
  if (resolvedKey) tokens.add(`factory:${resolvedKey}`);
  for (const prefixedKey of identityKeys) {
    tokens.add(prefixedKey);
    const colonIdx = prefixedKey.indexOf(':');
    if (colonIdx > 0) tokens.add(`factory:${prefixedKey.slice(colonIdx + 1)}`);
  }

  let skuLines = [];
  if (Array.isArray(quote.sku_lines)) skuLines = quote.sku_lines;
  else if (typeof quote.sku_lines_json === 'string' && quote.sku_lines_json.trim()) {
    try { skuLines = JSON.parse(quote.sku_lines_json); } catch { skuLines = []; }
  }
  let matchedRankOffer = null;
  for (const line of skuLines) {
    if (line?.offer_id != null) {
      const offerStr = String(line.offer_id);
      tokens.add(`offer:${offerStr}`);
      if (!matchedRankOffer && rankOffersByOfferId?.has(offerStr)) {
        matchedRankOffer = rankOffersByOfferId.get(offerStr);
      }
    }
  }
  if (typeof quote.redacted_webp_sha256 === 'string' && /^[0-9a-f]{64}$/.test(quote.redacted_webp_sha256)) {
    tokens.add(`screenshot:${quote.redacted_webp_sha256}`);
  }
  const vis = quote.vision_inspection && typeof quote.vision_inspection === 'object' ? quote.vision_inspection : null;
  const codeImgCluster = quote.code_image_cluster_id ?? matchedRankOffer?.code_image_cluster_id ?? null;
  const visualCluster = quote.visual_mold_or_photo_cluster_id ??
    vis?.visual_mold_or_photo_cluster_id ??
    matchedRankOffer?.visual_mold_or_photo_cluster_id ??
    null;
  const clonedCluster = quote.cloned_from_prior_cluster_id ?? vis?.cloned_from_prior_cluster_id ?? null;
  if (codeImgCluster) tokens.add(`code_img_cluster:${String(codeImgCluster).trim().toLowerCase()}`);
  if (visualCluster) tokens.add(`visual_cluster:${String(visualCluster).trim().toLowerCase()}`);
  if (clonedCluster) tokens.add(`visual_cluster:${String(clonedCluster).trim().toLowerCase()}`);

  const roleSignal = quote.supplier_role_signal ?? vis?.supplier_role_signal ?? matchedRankOffer?.supplier_role_signal ?? null;
  const isResellerClone = Boolean(
    quote.is_reseller_clone === true ||
    Boolean(clonedCluster) ||
    (roleSignal === 'probable_reseller_clone' && quote.is_verified_independent_factory !== true),
  );
  return { tokens, isResellerClone, clonedCluster };
}

export function factorySearchState(quotes, form, rankReceipt = null, asOf = null) {
  const checked = quotes.filter(q => q.form_id === form.form_id && q.spec_version === form.spec_version &&
    (!asOf || !q.expires_at || q.expires_at.slice(0, 10) >= asOf.slice(0, 10)) &&
    q.goods_first_order_promotion === 0 && (isQuoteBareGoods(q) || q.freight_first_order_promotion === 0) &&
    q.ui_readback_verified === true && q.actual_complete_sets >= BUSINESS_THRESHOLDS.min_order_units &&
    ['verified', 'superseded_uncompetitive'].includes(q.quote_status));

  const scope = rankReceipt?.target_scope;
  const bound = scope?.form_id === form.form_id && scope.spec_version === form.spec_version &&
    scope.spec_sha256 === form.spec_sha256;
  const rankOffersByOfferId = bound && Array.isArray(rankReceipt?.ranked_offers)
    ? new Map(rankReceipt.ranked_offers.filter(o => o?.offer_id != null).map(o => [String(o.offer_id), o]))
    : null;

  // Union-Find across all normalized factory identity keys, offer IDs, screenshot hashes, and mold/photo clusters.
  const validEntries = [];
  for (const quote of checked) {
    const info = collectQuoteClusterTokens(quote, rankOffersByOfferId);
    if (info) validEntries.push({ quote, ...info });
  }

  const dsu = new DisjointSet(validEntries.length);
  const firstIdxByToken = new Map();
  for (let i = 0; i < validEntries.length; i++) {
    for (const tk of validEntries[i].tokens) {
      if (firstIdxByToken.has(tk)) {
        dsu.union(firstIdxByToken.get(tk), i);
      } else {
        firstIdxByToken.set(tk, i);
      }
    }
  }

  const clusterByRoot = new Map();
  for (let i = 0; i < validEntries.length; i++) {
    const root = dsu.find(i);
    if (!clusterByRoot.has(root)) {
      clusterByRoot.set(root, { tokens: new Set(), members: [], allResellerClones: true });
    }
    const bucket = clusterByRoot.get(root);
    for (const tk of validEntries[i].tokens) bucket.tokens.add(tk);
    bucket.members.push(validEntries[i]);
    if (!validEntries[i].isResellerClone) bucket.allResellerClones = false;
  }

  const allClusters = [...clusterByRoot.values()];
  // Reseller clones of an already-inspected factory never increment independent factory count toward the 2-factory kill gate!
  const independentClusters = allClusters.filter((cluster, idx) =>
    !(cluster.allResellerClones && (allClusters.some((other, j) => j !== idx && !other.allResellerClones) ||
      cluster.members.some(m => Boolean(m.clonedCluster)))),
  );
  const factories = independentClusters.map(c => c.tokens);

  const exhausted = Boolean(
    bound &&
    factories.length === 1 &&
    rankReceipt.contract === 'SearchOfferRanker1688' &&
    rankReceipt.valid === true &&
    rankReceipt.comparable_offers_exhausted === true &&
    Array.isArray(rankReceipt.ranked_offers) &&
    soleComparableFactory(rankReceipt.ranked_offers, rankReceipt.search_pages) &&
    rankReceipt.ranked_offers.some(offer =>
      offer.rank_tier === 'priority_complete_kit_factory' &&
      factories[0].has(`offer:${offer.offer_id}`) &&
      (!offer.canonical_factory_key || factories[0].has(`factory:${String(offer.canonical_factory_key).trim().toLowerCase()}`)),
    ),
  );
  return {
    checked_factory_quotes_count: factories.length,
    checked_independent_factories_count: factories.length,
    total_verified_quote_rows: validEntries.length,
    comparable_offers_exhausted: exhausted,
    needs_another_before_cost_kill: !exhausted && factories.length < BUSINESS_THRESHOLDS.min_1688_factories_before_cost_kill,
  };
}

export function shouldSupersedeSameSpecQuote(existingQuote, incomingQuote) {
  if (!existingQuote || !incomingQuote) return false;
  if (existingQuote.form_id !== incomingQuote.form_id || existingQuote.spec_version !== incomingQuote.spec_version) {
    return false;
  }
  if (existingQuote.quote_status !== 'verified' || incomingQuote.quote_status !== 'verified') return false;
  const normSpecKey = v => (typeof v === 'string' && v.trim() ? v.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase() : 'default');
  if (normSpecKey(existingQuote.spec_variant_key) !== normSpecKey(incomingQuote.spec_variant_key)) return false;
  const existingUnit = existingQuote.goods_cny_total / Math.max(1, existingQuote.actual_complete_sets || 100);
  const incomingUnit = incomingQuote.goods_cny_total / Math.max(1, incomingQuote.actual_complete_sets || 100);
  return Number.isFinite(existingUnit) && Number.isFinite(incomingUnit) && incomingUnit < existingUnit - 1e-6;
}
