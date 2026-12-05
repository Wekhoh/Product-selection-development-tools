/**
 * Exact BigInt rational arithmetic shared across scoring, FBA rate calculation, and unit economics.
 */
export function gcdBig(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x === 0n ? 1n : x;
}

export function lcmBig(a, b) {
  if (a === 0n || b === 0n) return 0n;
  const x = a < 0n ? -a : a;
  const y = b < 0n ? -b : b;
  return (x / gcdBig(x, y)) * y;
}

export function ceilDivBig(a, b) {
  if (b === 0n) throw new RangeError('Zero divisor in ceilDivBig');
  const num = b < 0n ? -a : a;
  const den = b < 0n ? -b : b;
  return num > 0n ? (num + den - 1n) / den : num / den;
}

export function normBigRat(n, d = 1n) {
  if (d === 0n) throw new RangeError('Zero denominator');
  if (n === 0n) return { n: 0n, d: 1n };
  const sign = d < 0n ? -1n : 1n;
  const g = gcdBig(n, d);
  return { n: (sign * n) / g, d: (sign * d) / g };
}

export function toBigRat(value) {
  if (typeof value === 'bigint') return { n: value, d: 1n };
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError('Finite number required for toBigRat');
  }
  const [mantissa, expPart = '0'] = value.toString().toLowerCase().split('e');
  const sign = mantissa.startsWith('-') ? -1n : 1n;
  const [intPart, fracPart = ''] = mantissa.replace(/^[+-]/, '').split('.');
  const digits = BigInt(intPart + fracPart);
  const exp = Number(expPart) - fracPart.length;
  return exp >= 0
    ? normBigRat(sign * digits * (10n ** BigInt(exp)), 1n)
    : normBigRat(sign * digits, 10n ** BigInt(-exp));
}

export function addBigRat(a, b) {
  return normBigRat(a.n * b.d + b.n * a.d, a.d * b.d);
}

export function subBigRat(a, b) {
  return normBigRat(a.n * b.d - b.n * a.d, a.d * b.d);
}

export function mulBigRat(a, b) {
  return normBigRat(a.n * b.n, a.d * b.d);
}

export function divBigRat(a, b) {
  return normBigRat(a.n * b.d, a.d * b.n);
}

export function ratCmp(a, b) {
  const diff = a.n * b.d - b.n * a.d;
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
}

export function ratMin(a, b) {
  return ratCmp(a, b) <= 0 ? a : b;
}

export function ratMax(a, b) {
  return ratCmp(a, b) >= 0 ? a : b;
}

function bitLengthPosBig(x) {
  return x.toString(2).length;
}

/**
 * Convert an exact BigInt rational to the nearest IEEE-754 binary64 Number
 * (round-to-nearest-even), preserving global monotonicity across all finite rationals.
 */
export function ratToNumber({ n, d }) {
  if (d === 0n) throw new RangeError('Zero denominator');
  if (n === 0n) return 0;
  const neg = (n < 0n) !== (d < 0n);
  const absN = n < 0n ? -n : n;
  const absD = d < 0n ? -d : d;
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  if (absN <= maxSafe && absD <= maxSafe) {
    const val = Number(absN) / Number(absD);
    return neg ? -val : val;
  }
  let exp2 = bitLengthPosBig(absN) - bitLengthPosBig(absD);
  if (exp2 >= 0) {
    if (absN < (absD << BigInt(exp2))) exp2 -= 1;
  } else if ((absN << BigInt(-exp2)) < absD) {
    exp2 -= 1;
  }
  if (exp2 > 1023) return neg ? -Infinity : Infinity;
  if (exp2 < -1075) return neg ? -0 : 0;
  const shift = Math.max(exp2 - 52, -1074);
  const num = shift < 0 ? (absN << BigInt(-shift)) : absN;
  const den = shift >= 0 ? (absD << BigInt(shift)) : absD;
  let q = num / den;
  const twiceRem = (num % den) << 1n;
  if (twiceRem > den || (twiceRem === den && (q & 1n) === 1n)) {
    q += 1n;
  }
  let val = Number(q);
  if (shift >= -1022) {
    val *= 2 ** shift;
  } else {
    val = (val * 2 ** -1022) * 2 ** (shift + 1022);
  }
  return neg ? -val : val;
}

export function roundBigRat(n, d, decimals = 10) {
  if (d === 0n) throw new RangeError('Zero denominator');
  const sign = (n < 0n) !== (d < 0n) ? -1n : 1n;
  const absN = n < 0n ? -n : n;
  const absD = d < 0n ? -d : d;
  const scale = 10n ** BigInt(decimals);
  const scaled = (absN * scale * 2n + absD) / (2n * absD);
  return Number(sign * scaled) / Number(scale);
}
