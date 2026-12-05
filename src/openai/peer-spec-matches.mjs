import { canonicalJson, sha256Hex } from '../utils/objects.mjs';
import { workflowScope } from './idempotent-executor.mjs';

function peerAsin(input) {
  const asin = (input.peer_listing ?? input.subject_spec)?.asin?.trim().toUpperCase();
  if (!/^[A-Z0-9]{10}$/.test(asin ?? '')) throw new TypeError('SpecMatcher needs a peer ASIN.');
  return asin;
}

export function packSpecMatcherInputs(inputs) {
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
    const hasSplitTargetAndPeer =
      Array.isArray(input.target_images) && input.target_images.length > 0 &&
      Array.isArray(input.peer_images) && input.peer_images.length > 0;
    let targetImageIndices = null;
    let peerImageIndices = null;
    let imageIndices;
    if (hasSplitTargetAndPeer) {
      const targetSet = new Set(input.target_images);
      if (input.peer_images.some(img => targetSet.has(img))) {
        throw new TypeError(`SpecMatcher self-image collision for peer ${asin}: peer_images repeats a target_images URI.`);
      }
      targetImageIndices = input.target_images.map(internImage);
      peerImageIndices = input.peer_images.map(internImage);
      imageIndices = [...targetImageIndices, ...peerImageIndices];
    } else {
      const rawImages = input.images ?? input.image_urls ?? [];
      imageIndices = rawImages.map(internImage);
      if (imageIndices.length >= 2 && new Set(imageIndices).size < 2) {
        throw new TypeError(`SpecMatcher self-image collision for peer ${asin}: target and peer image indices are identical.`);
      }
      if (imageIndices.length >= 2) {
        targetImageIndices = [imageIndices[0]];
        peerImageIndices = imageIndices.slice(1);
      }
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
  return { ...identifiers, target_spec: first.target_spec ?? first.candidate_spec, buyer_task: first.buyer_task, peers, images };
}

/** Pack the surviving peers of one candidate. Individual signed receipts remain resumable. */
export async function runPackedSpecMatches(inputs, runTask, { packSize = 8, concurrency = 4, beforeDispatch, ...options } = {}) {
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

  let nextIndex = 0;
  const packets = new Array(Math.ceil(inputs.length / packSize));
  const runWorker = async () => {
    while (nextIndex < packets.length) {
      const index = nextIndex++;
      const input = packSpecMatcherInputs(inputs.slice(index * packSize, (index + 1) * packSize));
      beforeDispatch?.();
      const receipt = await runTask('spec-matcher-pack', input, options);
      packets[index] = { input, receipt, receipt_sha256: sha256Hex(canonicalJson(receipt)) };
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, packets.length) }, runWorker);
  const completed = await Promise.allSettled(workers);
  const failed = completed.find(worker => worker.status === 'rejected');
  if (failed) throw failed.reason;
  const ready = packets.every(packet => packet.receipt.status === 'ready');
  return { status: ready ? 'ready' : 'pending_evidence', peer_count: asins.size, packets };
}
