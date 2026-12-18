import { canonicalJson, sha256Hex } from '../utils/objects.mjs';
import { mapConcurrent } from '../utils/concurrency.mjs';
import { prepareWorkflowTaskRequest } from './workflow-tasks.mjs';
import { findWorkflowAttempt, workflowScope } from './idempotent-executor.mjs';

export const WORKFLOW_MAX_IMAGES = 16;

function peerAsin(input) {
  const asin = (input.peer_listing ?? input.subject_spec)?.asin?.trim().toUpperCase();
  if (!/^[A-Z0-9]{10}$/.test(asin ?? '')) throw new TypeError('SpecMatcher needs a peer ASIN.');
  return asin;
}

export function specMatcherImages(input, packedPeer = null) {
  if (packedPeer) return packedPeer.image_indices.map(index => input.images[index]);
  if (input.peer_images?.length) return [...(input.target_images ?? []), ...input.peer_images];
  return input.images ?? input.image_urls ?? [];
}

export function specMatcherPeerPhoto(input, peer = null) {
  if (peer?.peer_image_indices?.length) return input.images[peer.peer_image_indices[0]];
  if (!peer && input.peer_images?.length) return input.peer_images[0];
  const images = specMatcherImages(input, peer);
  return images[1] ?? images[0] ?? null;
}

export function packSpecMatcherInputs(inputs, { limitImages = false } = {}) {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new TypeError('packSpecMatcherInputs requires a nonempty array of peer inputs.');
  }
  const first = inputs[0];
  const images = [];
  const positions = new Map();
  const internImage = image => {
    if (!positions.has(image)) {
      positions.set(image, images.length);
      images.push(image);
    }
    return positions.get(image);
  };
  const peers = inputs.map(input => {
    const asin = peerAsin(input);
    const hasSplitTargetAndPeer = Array.isArray(input.peer_images) && input.peer_images.length > 0;
    let targetImageIndices = null;
    let peerImageIndices = null;
    let imageIndices;
    if (hasSplitTargetAndPeer) {
      targetImageIndices = (input.target_images ?? []).map(internImage);
      peerImageIndices = input.peer_images.map(internImage);
      imageIndices = [...targetImageIndices, ...peerImageIndices];
    } else {
      const rawImages = input.images ?? input.image_urls ?? [];
      imageIndices = rawImages.map(internImage);
    }
    return {
      asin,
      scope: input.scope ?? input.comparison_scope ?? 'stage2_peer_comparability',
      peer_listing: input.peer_listing ?? input.subject_spec,
      evidence_refs: input.evidence_refs ?? [],
      image_indices: imageIndices,
      ...(targetImageIndices ? { target_image_indices: targetImageIndices } : {}),
      ...(peerImageIndices ? { peer_image_indices: peerImageIndices } : {}),
    };
  });
  const identifiers = Object.fromEntries(Object.entries(workflowScope(first)).filter(([, value]) => value != null));
  const pack = { ...identifiers, target_spec: first.target_spec ?? first.candidate_spec, buyer_task: first.buyer_task, peers, images };
  if (!limitImages || images.length <= WORKFLOW_MAX_IMAGES) return pack;
  // Protect each main peer photo, then distribute remaining views across the peers.
  const views = peers.map(peer => {
    const peerPhotos = peer.peer_image_indices ?? (peer.image_indices.length > 1 ? peer.image_indices.slice(1) : peer.image_indices);
    const targetPhotos = peer.target_image_indices ?? (peer.image_indices.length > 1 ? peer.image_indices.slice(0, 1) : []);
    return [...new Set([peerPhotos[0], ...targetPhotos.slice(0, 1), ...peerPhotos.slice(1), ...targetPhotos.slice(1)])];
  });
  const kept = new Set();
  for (let view = 0; view < Math.max(...views.map(list => list.length)) && kept.size < WORKFLOW_MAX_IMAGES; view++) {
    for (const list of views) {
      if (list[view] != null && kept.size < WORKFLOW_MAX_IMAGES) kept.add(list[view]);
    }
  }
  const indices = [...kept].sort((a, b) => a - b);
  const remap = list => list.filter(i => kept.has(i)).map(i => indices.indexOf(i));
  return { ...pack, images: indices.map(i => images[i]), peers: peers.map(peer => ({
    ...peer, image_indices: remap(peer.image_indices),
    ...(peer.target_image_indices && { target_image_indices: remap(peer.target_image_indices) }),
    ...(peer.peer_image_indices && { peer_image_indices: remap(peer.peer_image_indices) }),
  })) };
}

function isComplexPeer(input) {
  const spec = input.target_spec ?? input.candidate_spec ?? {};
  const components = [spec.components, spec.included_components, spec.required_components, spec.kit_components,
    spec.bundle_contents, spec.bundle, spec.saleable_set_composition, spec.saleable_set_composition?.components, spec.saleable_set_composition?.items, spec.bom];
  return components.some(parts => Array.isArray(parts) && parts.length > 1) ||
    (input.peer_images?.length ? new Set(input.peer_images).size : new Set(specMatcherImages(input).slice(1)).size) >= 2;
}

/** Pack the surviving peers of one candidate. Individual signed receipts remain resumable. */
export async function runPackedSpecMatches(inputs, runTask, {
  packSize = 8, concurrency = 4, beforeDispatch, legacyPageRefs, ...options
} = {}) {
  if (!Number.isSafeInteger(packSize) || packSize < 1 || !Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError('SpecMatcher packSize and concurrency must be positive integers.');
  }
  const asins = new Set();
  let identity;
  for (const input of inputs) {
    const key = canonicalJson([workflowScope(input), input.target_spec ?? input.candidate_spec, input.buyer_task]);
    const asin = peerAsin(input);
    if (asins.has(asin) || (identity != null && key !== identity)) {
      throw new TypeError('SpecMatcher packs require distinct ASINs for the same candidate specification and buyer task.');
    }
    asins.add(asin);
    identity = key;
  }

  const packedInputs = [];
  const ledger = options.policy?.ledger ?? options.client?.ledger;
  const accountScope = options.policy?.accountScope ?? options.policy?.account_scope ?? options.client?.defaultAccountScope;
  const attempted = pack => {
    const request = prepareWorkflowTaskRequest('spec-matcher-pack', pack, options.requestOptions);
    return findWorkflowAttempt({ ...request, ledger, accountScope }).prior;
  };
  // Old automatic inputs cited every file (none for inline pages). Only replay those exact attempts.
  const oldRefs = ledger && legacyPageRefs && canonicalJson(legacyPageRefs);
  const legacyPack = pack => {
    if (!oldRefs || pack.peers.every(p => canonicalJson(p.evidence_refs) === oldRefs)) return null;
    const original = { ...pack, peers: pack.peers.map(peer => ({ ...peer, evidence_refs: legacyPageRefs })) };
    return attempted(original) ? original : null;
  };
  const historical = new Map();
  const checkedSizes = new Map();
  // Old submissions used consecutive eight-peer packets. Preserve their exact subjects and order.
  if (ledger) {
    for (let i = 0; i < inputs.length; i += 8) {
      const oldPack = packSpecMatcherInputs(inputs.slice(i, i + 8));
      if (oldPack.images.length > WORKFLOW_MAX_IMAGES) continue;
      const prior = attempted(oldPack) ? oldPack : legacyPack(oldPack);
      if (prior) historical.set(i, prior);
      else checkedSizes.set(i, oldPack.peers.length);
    }
  }
  for (let offset = 0; offset < inputs.length;) {
    const old = historical.get(offset);
    if (old) {
      packedInputs.push(old);
      offset += old.peers.length;
      continue;
    }
    const end = [...historical.keys()].find(i => i > offset) ?? inputs.length;
    const remaining = end - offset;
    const complex = inputs.slice(offset, Math.min(end, offset + 8)).some(isComplexPeer);
    const maximum = Math.min(packSize, complex ? 4 : 8);
    const minimum = complex ? 3 : 6;
    const packs = Math.ceil(remaining / maximum);
    const count = packs === 1 || remaining >= packs * minimum ? Math.ceil(remaining / packs) : Math.min(minimum, maximum);
    const pack = packSpecMatcherInputs(inputs.slice(offset, offset + count), { limitImages: true });
    const original = checkedSizes.get(offset) === count ? null : legacyPack(pack);
    packedInputs.push(original && !attempted(pack) ? original : pack);
    offset += count;
  }
  let held = false;
  const submitted = await mapConcurrent(packedInputs, concurrency, async input => {
    if (held) return null;
    beforeDispatch?.();
    const receipt = await runTask('spec-matcher-pack', input, options);
    if (receipt.status === 'pending_recovery' && !options.policy?.cacheOnly) held = true;
    return { input, receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
  });
  const packets = submitted.filter(Boolean);
  const ready = packets.every(packet => packet.receipt.status === 'ready');
  return { status: ready ? 'ready' : 'pending_evidence', peer_count: asins.size, packets };
}
