/** ML-DSA-87 key generation from (rho, rho', K): FIPS 204 Algorithm 6 from line 2 onwards. */
import { shake128, shake256 } from '@noble/hashes/sha3.js';
import { concat, wipe } from './bytes.ts';
import { addq, centered, fromSigned, mulq, Q, subq } from './mldsa87-field.ts';

// The wallet's ML-DSA library (noble 0.7.1) only exposes the whole of Algorithm 6, starting from a
// 32-byte seed. QKG-1 replaces line 1 (SPEC-pq128 17.2), so the lines after it are written out here.
// Signing and verification stay with the library: they take the standard key encodings produced
// below. The conformance test feeds the standard line 1 output through this module and requires the
// library's own keys, byte for byte.
//
// Secret data and timing. rho' (hence s1 and s2), K and every value computed from s1 and s2 (the NTT
// of s1, A s1, t = A s1 + s2 and t0) are secret; rho, A, t1 and the public key are not. On secret
// values this module uses only the branch-free arithmetic of mldsa87-field.ts and fixed-shape loops:
// loop counts and memory positions depend on public sizes only, with two exceptions that FIPS 204
// itself has. RejBoundedPoly (Algorithm 31) skips the nibbles equal to 15, so its running time
// reveals how many were skipped; a skipped nibble is never used, and which nibbles were skipped says
// nothing about the accepted coefficients. RejNTTPoly loops on rho, which is public. SHAKE comes from
// noble's Keccak, which works on 32-bit words with no secret-dependent branch or table.
//
// Erasure. Every buffer this module allocates is registered for wiping before the first operation
// that can fail, and wiped in a `finally`, so an exception at any point (a refused input, an
// allocation failure) leaves none of them behind; public temporaries are wiped too, which keeps the
// rule checkable: after a call only the returned keys hold data. Values the engine keeps elsewhere
// (registers, spilled stack slots, copies made by the garbage collector) and noble's own hash states
// are outside what this module can reach.

const N = 256;
const K = 8;
const L = 7;
const ETA = 2;
const D = 13;
export const ML_DSA_87_PUBLIC_KEY_BYTES = 2592;
export const ML_DSA_87_SECRET_KEY_BYTES = 4896;

/** zeta^brv8(i) mod q for the 256 NTT positions, zeta = 1753 (FIPS 204 Appendix B). */
const ZETAS = (() => {
  const out = new Int32Array(N);
  for (let i = 0; i < N; i++) {
    let rev = 0;
    for (let b = 0; b < 8; b++) rev |= ((i >> b) & 1) << (7 - b);
    let acc = 1n;
    for (let e = 0; e < rev; e++) acc = (acc * 1753n) % BigInt(Q);
    out[i] = Number(acc);
  }
  return out;
})();

/** FIPS 204 Algorithm 41, in place, on coefficients in [0, q). */
function ntt(w: Int32Array): void {
  let m = 0;
  for (let len = 128; len >= 1; len >>= 1)
    for (let start = 0; start < N; start += 2 * len) {
      const z = ZETAS[++m]!;
      for (let j = start; j < start + len; j++) {
        const t = mulq(z, w[j + len]!);
        w[j + len] = subq(w[j]!, t);
        w[j] = addq(w[j]!, t);
      }
    }
}

/** FIPS 204 Algorithm 42, in place, on coefficients in [0, q). */
function invNtt(a: Int32Array): void {
  let m = N;
  for (let len = 1; len < N; len <<= 1)
    for (let start = 0; start < N; start += 2 * len) {
      const z = Q - ZETAS[--m]!;
      for (let j = start; j < start + len; j++) {
        const t = a[j]!;
        a[j] = addq(t, a[j + len]!);
        a[j + len] = mulq(z, subq(t, a[j + len]!));
      }
    }
  for (let j = 0; j < N; j++) a[j] = mulq(a[j]!, 8_347_681); // 256^-1 mod q
}

/** FIPS 204 Algorithm 30: a uniform polynomial in the NTT domain from SHAKE128(rho || s || r), into
 * `out`. Public data, but its buffers are wiped like the others (see the header). */
function rejNttPoly(rho: Uint8Array, s: number, r: number, out: Int32Array): void {
  let index: Uint8Array | undefined, seed: Uint8Array | undefined, block: Uint8Array | undefined;
  let xof: ReturnType<typeof shake128.create> | undefined;
  try {
    index = Uint8Array.of(s, r);
    block = new Uint8Array(168);
    xof = shake128.create();
    seed = concat([rho, index]);
    xof.update(seed);
    let n = 0;
    while (n < N) {
      xof.xofInto(block);
      for (let pos = 0; pos + 3 <= block.length && n < N; pos += 3) {
        const z = block[pos]! | (block[pos + 1]! << 8) | ((block[pos + 2]! & 0x7f) << 16);
        if (z < Q) out[n++] = z;
      }
    }
  } finally {
    wipe(index, seed, block);
    xof?.destroy();
  }
}

/**
 * FIPS 204 Algorithm 31 with eta = 2: coefficients in [-2, 2], stored mod q, from
 * SHAKE256(rho' || u16 index), into `out`. The seed copy, the output blocks and the sponge are wiped.
 */
function rejBoundedPoly(rhoPrime: Uint8Array, index: number, out: Int32Array): void {
  let suffix: Uint8Array | undefined, seed: Uint8Array | undefined, block: Uint8Array | undefined;
  let xof: ReturnType<typeof shake256.create> | undefined;
  try {
    suffix = Uint8Array.of(index & 0xff, index >> 8);
    block = new Uint8Array(136);
    xof = shake256.create();
    seed = concat([rhoPrime, suffix]);
    xof.update(seed);
    seed.fill(0);
    let n = 0;
    while (n < N) {
      xof.xofInto(block);
      for (let pos = 0; pos < block.length && n < N; pos++) {
        const lo = block[pos]! & 15,
          hi = block[pos]! >> 4;
        if (lo < 15) out[n++] = boundedCoefficient(lo);
        if (hi < 15 && n < N) out[n++] = boundedCoefficient(hi);
      }
    }
  } finally {
    wipe(suffix, seed, block);
    xof?.destroy();
  }
}

/** eta - (b mod 5) mod q for a nibble b < 15, without division: floor(b / 5) = (13 b) >> 6 there. */
const boundedCoefficient = (b: number): number => fromSigned(ETA - (b - 5 * ((b * 13) >> 6)));

/** Little-endian bit packing of `bits`-bit unsigned values into `out` (FIPS 204 SimpleBitPack layout). */
function pack(values: Int32Array, bits: number, out: Uint8Array): void {
  let acc = 0,
    have = 0,
    at = 0;
  for (const v of values) {
    acc |= v << have;
    have += bits;
    while (have >= 8) {
      out[at++] = acc & 0xff;
      acc >>>= 8;
      have -= 8;
    }
  }
}

export interface MlDsa87Keys {
  /** pkEncode(rho, t1): 2,592 bytes. */
  readonly publicKey: Uint8Array;
  /** skEncode(rho, K, tr, s1, s2, t0): 4,896 bytes. */
  readonly secretKey: Uint8Array;
}

/**
 * Lines 2 to 10 of ML-DSA.KeyGen_internal on (rho, rho', K). The caller owns the inputs and wipes
 * them, and wipes the returned secret key once used; every secret buffer made here is wiped before
 * return.
 */
export function mlDsa87KeygenFromExpanded(rho: Uint8Array, rhoPrime: Uint8Array, key: Uint8Array): MlDsa87Keys {
  if (rho.length !== 32 || rhoPrime.length !== 64 || key.length !== 32) throw Error('Invalid key expansion');
  // Every buffer goes into `owned` as soon as it exists; the `finally` wipes them all, and only the
  // two returned keys are taken out of it on success.
  const owned: (Uint8Array | Int32Array)[] = [];
  const poly = (): Int32Array => {
    const p = new Int32Array(N);
    owned.push(p);
    return p;
  };
  const bytes = (n: number): Uint8Array => {
    const b = new Uint8Array(n);
    owned.push(b);
    return b;
  };
  let publicKey: Uint8Array | undefined, secretKey: Uint8Array | undefined, tr: Uint8Array | undefined;
  try {
    const s1: Int32Array[] = [],
      s2: Int32Array[] = [];
    for (let r = 0; r < L; r++) rejBoundedPoly(rhoPrime, r, (s1[r] = poly()));
    for (let r = 0; r < K; r++) rejBoundedPoly(rhoPrime, r + L, (s2[r] = poly()));
    const s1Hat = s1.map((p) => {
      const c = poly();
      c.set(p);
      ntt(c);
      return c;
    });
    const a = poly();
    const t1: Int32Array[] = [],
      t0: Int32Array[] = [];
    for (let r = 0; r < K; r++) {
      const acc = poly();
      for (let s = 0; s < L; s++) {
        rejNttPoly(rho, s, r, a);
        const sh = s1Hat[s]!;
        for (let j = 0; j < N; j++) acc[j] = addq(acc[j]!, mulq(a[j]!, sh[j]!));
      }
      invNtt(acc);
      const hi = poly(),
        lo = poly();
      for (let j = 0; j < N; j++) {
        const t = addq(acc[j]!, s2[r]![j]!);
        // Power2Round (FIPS 204 Algorithm 35): t = t1 * 2^d + t0, t0 in (-2^(d-1), 2^(d-1)],
        // subtracting 2^d from the low bits when they exceed 2^(d-1), without a branch.
        let r0 = t & ((1 << D) - 1);
        r0 -= (1 << D) & (((1 << (D - 1)) - r0) >> 31);
        hi[j] = (t - r0) >> D;
        lo[j] = r0;
      }
      t1.push(hi);
      t0.push(lo);
    }
    const packed = (p: Int32Array, value: (c: number) => number, bits: number): Uint8Array => {
      const v = poly();
      for (let j = 0; j < N; j++) v[j] = value(p[j]!);
      const b = bytes((N * bits) / 8);
      pack(v, bits, b);
      v.fill(0);
      return b;
    };
    const t1Packed = t1.map((p) => packed(p, (c) => c, 10));
    publicKey = concat([rho, ...t1Packed]);
    tr = shake256(publicKey, { dkLen: 64 });
    const etaPacked = [...s1, ...s2].map((p) => packed(p, (c) => ETA - centered(c), 3));
    const t0Packed = t0.map((p) => packed(p, (c) => (1 << (D - 1)) - c, 13));
    secretKey = concat([rho, key, tr, ...etaPacked, ...t0Packed]);
    if (publicKey.length !== ML_DSA_87_PUBLIC_KEY_BYTES || secretKey.length !== ML_DSA_87_SECRET_KEY_BYTES)
      throw Error('Key encoding failed');
    const keys = { publicKey, secretKey };
    publicKey = secretKey = undefined;
    return keys;
  } finally {
    wipe(...owned, tr, publicKey, secretKey);
  }
}

/** FIPS 204 Algorithm 6 line 1, the standard seed expansion: for the conformance check only. */
export function fipsSeedExpansion(seed: Uint8Array): [Uint8Array, Uint8Array, Uint8Array] {
  if (seed.length !== 32) throw Error('Expected a 32-byte seed');
  let kl: Uint8Array | undefined, input: Uint8Array | undefined, out: Uint8Array | undefined;
  // Each part is registered as soon as it exists, so a failure making the next one wipes it.
  const parts: Uint8Array[] = [];
  try {
    kl = Uint8Array.of(K, L);
    input = concat([seed, kl]);
    out = shake256(input, { dkLen: 128 });
    for (const [from, to] of [[0, 32], [32, 96], [96, 128]] as const) parts.push(out.slice(from, to));
    return [parts[0]!, parts[1]!, parts[2]!];
  } catch (e) {
    wipe(...parts);
    throw e;
  } finally {
    wipe(kl, input, out);
  }
}
