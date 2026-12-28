// Retain the verified November 2026 tariff for old holds and current Decisions.
// Rates are picodollars/token. Only gpt-6-luna can be dispatched.
export const MICROS_PER_CENT = 10_000;
export const DEFAULT_DECISIONS_MODEL = 'gpt-6-luna';
const sol = [2_000_000n, 100_000n, 2_500_000n, 10_000_000n];
const rates = new Map([
  [DEFAULT_DECISIONS_MODEL, [100_000n, 10_000n, 125_000n, 500_000n]],
  ['gpt-6.1-terra', [1_000_000n, 50_000n, 1_250_000n, 5_000_000n]],
  ['gpt-6.1-sol', sol],
  ['gpt-6.2-sol', sol],
  ['gpt-6.2-astra', [8_000_000n, 400_000n, 10_000_000n, 40_000_000n]],
  ['gpt-6-astra', [10_000_000n, 1_000_000n, 12_500_000n, 50_000_000n]],
]);

export function canonicalModel(model) {
  return model
    ?.trim()
    .toLowerCase()
    .replace(/-\d{4}-\d{2}-\d{2}$/, '');
}

function count(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw Error('用量或费用无法计量');
  return value;
}

function ceil(amount, unit) {
  return (amount + unit - 1n) / unit;
}

export function ceilingCents(micros) {
  return Number(ceil(BigInt(count(micros)), BigInt(MICROS_PER_CENT)));
}

export function usageCostMicros(model, tier, usage, searches = 0) {
  const key = canonicalModel(model);
  const tariff = rates.get(key);
  if (!tariff) throw Error('缺少模型费率');
  const [normal, read, write, generated] = tariff;
  const input = count(usage.input_tokens);
  const output = count(usage.output_tokens);
  const details = usage.input_tokens_details ?? {};
  const cached = count(details.cached_tokens ?? 0);
  const written = count(details.cache_write_tokens ?? details.cached_creation_tokens ?? 0);
  if (
    (details.cached_creation_tokens != null && details.cached_creation_tokens !== written) ||
    cached + written > input ||
    count(usage.output_tokens_details?.reasoning_tokens ?? 0) > output
  )
    throw Error('缓存或推理用量与总量冲突');

  let inputCost = BigInt(input - cached - written) * normal + BigInt(cached) * read + BigInt(written) * write;
  let outputCost = BigInt(output) * generated;
  if (input > 272_000) {
    inputCost *= 2n;
    outputCost = ceil(outputCost * 3n, 2n);
  }
  const service = (tier ?? 'standard').trim().toLowerCase();
  const priority = ['priority', 'fast'].includes(service) || (service === 'auto' && key !== DEFAULT_DECISIONS_MODEL);
  if (
    (priority && key === DEFAULT_DECISIONS_MODEL) ||
    (!priority && !['default', 'standard', 'auto', 'batch', 'flex'].includes(service))
  )
    throw Error('未知服务费率');
  const halfUnits = priority ? 4n : ['batch', 'flex'].includes(service) ? 1n : 2n;
  const micros = ceil((inputCost + outputCost) * halfUnits, 2_000_000n) + BigInt(count(searches)) * 10_000n;
  return count(Number(micros));
}

// Legacy rows often recorded zero reserved cents, but kept the input/output
// bounds. An unpriceable open request must never turn into a zero-cost one.
export function estimateCents(row) {
  const reserved = count(row.reserved_cents);
  const input = row.estimated_input_tokens;
  let bound;
  if (row.endpoint === '/v1/batches') {
    bound = JSON.parse(row.batch_manifest_json)?.estimated_reservation_cents;
  } else if (row.endpoint === '/v1/embeddings' && row.model === 'text-embedding-3-small' && input != null) {
    bound = ceilingCents(Number(ceil(BigInt(count(input)) * 20_000n, 1_000_000n)));
  } else if (
    ['/v1/responses', '/v1/decisions'].includes(row.endpoint) &&
    input != null &&
    row.max_output_tokens != null
  ) {
    const micros = usageCostMicros(
      row.model,
      row.service_tier,
      {
        input_tokens: input,
        input_tokens_details: { cache_write_tokens: input },
        output_tokens: row.max_output_tokens,
      },
      row.max_web_search_calls
    );
    bound = ceilingCents(micros);
  }
  if (bound == null) return reserved || null;
  return Math.max(reserved, 1, count(bound));
}
