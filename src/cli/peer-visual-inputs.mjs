import { readFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { isFailedOrEmptyRawReceipt, unwrapMcpEnvelope } from '../adapters/mcp-envelope.mjs';
import { MAX_CONTACT_SHEET_TILES } from '../openai/workflow-tasks.mjs';
import { canonicalJson, isPlainObject, sha256Hex } from '../utils/objects.mjs';
import { runOptionalSpecMatcher } from '../pipeline.mjs';
import { activeSelectionClaim, assertBatchDispatchOpen } from '../selection-loop-journal.mjs';
import { workflowScope } from '../openai/idempotent-executor.mjs';

// Keep the original HD inputs once. Each result carries the exact slice and
// signed workflow receipt needed by assembly or by a later ledger replay.
export async function runPeerMatchPacks(inputs, { inputPath, output, readSpend, store, batchId, sharedLedger, ...options }) {
  if (store?.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='selection_runs'").get()) {
    const spec = workflowScope(inputs[0]);
    batchId ??= activeSelectionClaim(store, spec)?.claim_batch_id;
    options.beforeDispatch = () => assertBatchDispatchOpen(store, batchId);
    if (batchId && sharedLedger) options.policy = { ...options.policy, selectionBatchId: batchId };
  } else if (batchId) {
    throw new Error('同行比对需要 --db 指向该批次的选品数据库。');
  }
  const result = await runOptionalSpecMatcher(inputs, options);
  const inputFile = relative(dirname(resolve(output)), inputPath);
  let offset = 0;
  const packets = result.packets.map(packet => {
    const count = packet.input.peers.length;
    const receipt = { ...packet.receipt, receipt: packet.receipt.attempt_id ? readSpend(packet.receipt.attempt_id) : null };
    const ref = { input_file: inputFile, peer_input_range: { offset, count }, receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
    offset += count;
    return ref;
  });
  return { ...result, packets };
}

// A renderer and a Luna request must consume the same ordered rows, including the last short sheet.
export function preparePeerSheets(receipt, { target_spec, options = {} }) {
  const pages = receipt?.pages ?? [receipt];
  if (!Array.isArray(pages) || !pages.length || !isPlainObject(target_spec) ||
      pages.some(page => isFailedOrEmptyRawReceipt(page) || !Array.isArray(unwrapMcpEnvelope(page)?.items))) {
    throw new TypeError('Expected a SellerSprite receipt with items and a target_spec.');
  }
  const items = [];
  const seenAcrossPages = new Set();
  for (const page of pages) {
    const pageItems = unwrapMcpEnvelope(page).items;
    const seenInPage = new Set();
    for (const [idx, row] of pageItems.entries()) {
      const asin = row?.asin?.trim().toUpperCase();
      if (!asin || seenInPage.has(asin)) {
        throw new TypeError(`Missing or duplicate ASIN at row ${idx + 1}.`);
      }
      seenInPage.add(asin);
      // Deduplicate cross-page rank-shift repeats across multi-page crawls while strictly forbidding within-page duplicates.
      if (pages.length > 1 && seenAcrossPages.has(asin)) continue;
      seenAcrossPages.add(asin);
      items.push(row);
    }
  }
  if (!items.length) throw new TypeError('Expected at least one listing for visual review.');
  const sheets = [];
  for (const [i, row] of items.entries()) {
    const asin = row.asin.trim().toUpperCase();
    const tile = i % MAX_CONTACT_SHEET_TILES + 1;
    if (tile === 1) sheets.push({ target_spec, options, listings: [] });
    sheets.at(-1).listings.push({
      source_rank: i + 1, tile_index: tile, candidate_id: asin, asin, parent_asin: row.parent ?? row.parentAsin,
      title: row.title, brand: row.brand, category_path: row.nodeLabelPath, price_usd: row.price,
      image_url: row.imageUrl, sales_30d: row.monthlySales, review_count: row.reviewCount, rating: row.rating,
      variations: row.variations ?? row.variationCount,
      ratings: row.ratings ?? row.ratingCount,
      available_date: row.availableDate, fulfillment: row.fulfillment, fba_fee_usd: row.fba,
      coupon: row.coupon, pkg_dimensions: row.pkgDimensions, pkg_weight: row.pkgWeight,
    });
  }
  return sheets;
}

export function preparePeerSpecMatch(sheet, asin, targetPhotos, peerPhotos) {
  const peer = sheet.listings.find(row => row.asin === asin);
  if (!peer || !targetPhotos.length || !peerPhotos.length) {
    throw new TypeError('The selected peer and photos of both products are required.');
  }
  const photos = [...targetPhotos, ...peerPhotos];
  return {
    scope: `stage2_peer_comparability_${asin}`,
    buyer_task: sheet.target_spec.buyer_task,
    target_spec: { ...sheet.target_spec, image_refs: targetPhotos.map(p => p.ref) },
    peer_listing: { ...peer, image_url: undefined, image_refs: peerPhotos.map(p => p.ref) },
    evidence_refs: photos.map(p => p.ref), images: photos.map(p => p.data),
  };
}

async function loadPhotos(paths, directory) {
  return Promise.all(paths.map(async path => {
    const mime = { '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.webp': 'webp' }[extname(path).toLowerCase()];
    if (!mime) throw new TypeError('Photo must be PNG, JPEG, or WebP.');
    return { ref: basename(path), data: { file: relative(directory, resolve(path)), sha256: sha256Hex(await readFile(path)) } };
  }));
}

export async function runPreparePeerInputsCommand(command, values, { requireOption, readJsonFileSafe, writeSingleFileSafe, checkOperatorPayload }) {
  const inputPath = resolve(requireOption(values.input, 'input'));
  const input = await readJsonFileSafe(inputPath, '对标商品输入');
  const save = async (path, data, protectedPaths) => {
    checkOperatorPayload(data);
    await writeSingleFileSafe(path, Buffer.from(JSON.stringify(data, null, 2) + '\n'), protectedPaths);
  };
  if (command === 'prepare-peer-sheets') {
    const dir = resolve(requireOption(values.dir, 'dir'));
    const target = resolve(requireOption(values.target, 'target'));
    const sheets = preparePeerSheets(input, await readJsonFileSafe(target, '目标规格'));
    for (const [i, sheet] of sheets.entries()) await save(join(dir, `sheet-${i + 1}.json`), sheet, [inputPath, target]);
    return { sheets: sheets.length, rows: sheets.map(sheet => sheet.listings.length) };
  }
  const asin = requireOption(values.asin, 'asin');
  const output = resolve(requireOption(values.output, 'output'));
  const targetPhotos = values['target-photo'] ?? [];
  const peerPhotos = values['peer-photo'] ?? [];
  const directory = dirname(output);
  const paths = [...new Set([...targetPhotos, ...peerPhotos])];
  const photos = await loadPhotos(paths, directory);
  const byPath = new Map(paths.map((path, i) => [path, photos[i]]));
  const packet = preparePeerSpecMatch(input, asin, targetPhotos.map(path => byPath.get(path)), peerPhotos.map(path => byPath.get(path)));
  await save(output, packet, [inputPath, ...targetPhotos, ...peerPhotos].map(path => resolve(path)));
  return { images: packet.images.length };
}
