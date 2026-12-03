/** Arithmetic modulo the ML-DSA prime q = 2^23 - 2^13 + 1 without secret-dependent branches. */

// Key generation runs these on secret coefficients. Every function here uses only 32-bit integer
// additions, subtractions, shifts, masks and Math.imul, with no branch, table lookup or division on
// its operands, and keeps every intermediate below 2^31, so optimized code can hold it in a 32-bit
// integer register.
// This removes the timing differences the source code itself would introduce; it cannot rule out
// ones the JavaScript engine adds (docs/extension/PQ128.md, "Constant time and erasure").

export const Q = 8_380_417;

/** y mod q for 0 <= y < 2q. */
export function csubq(y: number): number {
  const t = y - Q;
  return t + (Q & (t >> 31));
}

/** x mod q for 0 <= x < 2^31, using 2^23 = 2^13 - 1 (mod q). */
export function reduce(x: number): number {
  // x >>> 23 < 2^8, so the first fold is below 2^23 + 2^21; the second leaves at most 2^23 + 2^13 - 1 < 2q.
  let y = Math.imul(x >>> 23, 8191) + (x & 0x7f_ffff);
  y = Math.imul(y >>> 23, 8191) + (y & 0x7f_ffff);
  return csubq(y);
}

/** a + b mod q for a, b in [0, q). */
export const addq = (a: number, b: number): number => csubq(a + b);

/** a - b mod q for a, b in [0, q). */
export function subq(a: number, b: number): number {
  const t = a - b;
  return t + (Q & (t >> 31));
}

/** a * b mod q for a, b in [0, q): b is taken 8 bits at a time so each product stays below 2^31. */
export function mulq(a: number, b: number): number {
  let r = reduce(Math.imul(a, b >>> 16));
  r = addq(reduce(r << 8), reduce(Math.imul(a, (b >>> 8) & 0xff)));
  return addq(reduce(r << 8), reduce(Math.imul(a, b & 0xff)));
}

/** A value in [-q, q) as its representative in [0, q). */
export function fromSigned(v: number): number {
  return v + (Q & (v >> 31));
}

/** The centered representative in (-(q-1)/2, (q-1)/2] of c in [0, q). */
export function centered(c: number): number {
  return c - (Q & (((Q >> 1) - c) >> 31));
}
