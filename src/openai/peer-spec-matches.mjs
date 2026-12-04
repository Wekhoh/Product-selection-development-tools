import { canonicalJson, sha256Hex } from '../utils/objects.mjs';
import { workflowScope } from './idempotent-executor.mjs';

function peerAsin(input) {
  const asin = (input.peer_listing ?? input.subject_spec)?.asin?.trim().toUpperCase();
  if (!/^[A-Z0-9]{10}$/.test(asin ?? '')) throw new TypeError('SpecMatcher needs a peer ASIN.');
  return asin;
}

export function packSpecMatcherInputs(inputs) {
  const first = inputs[0];
  const images = [];
  const positions = new Map();
  const peers = inputs.map(input => {
    const imageIndices = (input.images ?? input.image_urls ?? []).map(image => {
      if (!positions.has(image)) {
        positions.set(image, images.length);
        images.push(image);
      }
      return positions.get(image);
    });
    return {
      asin: peerAsin(input),
      scope: input.scope ?? input.comparison_scope ?? 'stage2_peer_comparability',
      peer_listing: input.peer_listing ?? input.subject_spec,
      evidence_refs: input.evidence_refs ?? [],
      image_indices: imageIndices,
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
