import { inspect } from 'node:util';

const DEFAULT_SEED = 0x5eed1234;
const UINT32_SIZE = 0x1_0000_0000;
const MAX_SHRINK_ATTEMPTS = 100;

function propertySeed(value) {
  const seed = typeof value === 'string' && /^(?:\d+|0x[\da-f]+)$/i.test(value) ? Number(value) : value;
  if (!Number.isInteger(seed) || seed < 0 || seed >= UINT32_SIZE) {
    throw new RangeError('PROPERTY_SEED must be a 32-bit unsigned integer');
  }
  return seed;
}

function seededRandom(seed) {
  let state = seed;
  function int(min, max) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return min + Math.floor((state / UINT32_SIZE) * (max - min + 1));
  }
  return { int, pick: values => values[int(0, values.length - 1)] };
}

function show(value) {
  return inspect(value, { depth: null, sorted: true, maxArrayLength: null, maxStringLength: null });
}

async function checkCase(check, value) {
  try {
    await check(value);
    return null;
  } catch (cause) {
    return { cause };
  }
}

// A shrinker yields simpler inputs in preference order. Replay by setting PROPERTY_SEED to the reported seed.
export async function checkProperty({
  name, generate, check, shrink = () => [], cases = 100, seed = process.env.PROPERTY_SEED ?? DEFAULT_SEED,
}) {
  const parsedSeed = propertySeed(seed);
  const rng = seededRandom(parsedSeed);
  for (let index = 0; index < cases; index++) {
    const initialCase = generate(rng);
    let failure = await checkCase(check, initialCase);
    if (failure === null) continue;

    let counterexample = initialCase;
    let attempts = 0;
    let reductions = 0;
    const seen = new Set([show(initialCase)]);
    while (attempts < MAX_SHRINK_ATTEMPTS) {
      let improved = false;
      for (const candidate of shrink(counterexample)) {
        if (attempts === MAX_SHRINK_ATTEMPTS) break;
        attempts++;
        const display = show(candidate);
        if (seen.has(display)) continue;
        seen.add(display);
        const candidateFailure = await checkCase(check, candidate);
        if (candidateFailure === null) continue;
        counterexample = candidate;
        failure = candidateFailure;
        reductions++;
        improved = true;
        break;
      }
      if (!improved) break;
    }

    const seedLabel = `0x${parsedSeed.toString(16).padStart(8, '0')}`;
    throw new Error([
      `${name} failed with PROPERTY_SEED=${seedLabel} at case ${index + 1}/${cases}`,
      `Initial case: ${show(initialCase)}`,
      `Shrunk case (${reductions} reductions): ${show(counterexample)}`,
    ].join('\n'), failure);
  }
}
