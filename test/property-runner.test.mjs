import assert from 'node:assert/strict';
import test from 'node:test';
import { checkProperty } from './helpers/property.mjs';

test('a reported property seed replays and reduces an async BigInt counterexample', async () => {
  async function failWith(seed) {
    const generated = [];
    let message;
    await assert.rejects(checkProperty({
      name: 'example order limit', seed, cases: 4,
      generate: rng => {
        const units = generated.length === 0 ? BigInt(rng.int(0, 3)) : BigInt(rng.int(20, 70));
        generated.push(units);
        return { units };
      },
      shrink: ({ units }) => [0n, units / 2n, units - 1n].map(smaller => ({ units: smaller })),
      check: async ({ units }) => assert.ok(units < 4n, 'order is too large'),
    }), error => {
      message = error.message;
      assert.match(message, /PROPERTY_SEED=0x00001234 at case 2\/4/);
      assert.match(message, new RegExp(`Initial case: \\{ units: ${generated[1]}n \\}`));
      assert.match(message, /Shrunk case \([1-9]\d* reductions\): \{ units: 4n \}/);
      assert.equal(error.cause.message, 'order is too large');
      return true;
    });
    return { generated, message };
  }
  assert.deepEqual(await failWith(0x1234), await failWith('0x00001234'));
});

test('seed zero and an alternate seed produce different generated cases', async () => {
  async function sample(seed) {
    const generated = [];
    await checkProperty({
      name: 'seed stream', seed, cases: 6,
      generate: rng => rng.int(0, 10000),
      check: value => generated.push(value),
    });
    return generated;
  }
  assert.notDeepEqual(await sample(0), await sample(0xdeadbeef));
});
