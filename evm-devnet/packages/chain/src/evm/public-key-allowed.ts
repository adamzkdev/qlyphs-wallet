/** PublicKeyAllowedV2: the versioned exclusion of known-bad ML-DSA-87 public keys anyone can sign for. */
import { EVM_PUBLIC_KEY_BYTES } from './address.ts';

/**
 * FIPS 204 defines no public key check: every 2,592-byte string decodes to a key (rho, t1). For the
 * families below a valid signature can be made without any secret (zero response, hints only), so
 * the Qlyphs EVM network refuses them, and the wallet never uses one. With q = 8,380,417,
 * gamma2 = 261,888, T(t1) = center_q(8192 * t1) and U(t1) = center_q(2 * T(t1)):
 * - TopSum (B): in every polynomial, all U have the same parity and the 60 largest |U| sum to less
 *   than 2 * gamma2 (t1 all 0, all 1023, any mix of 511 and 512, ...);
 * - SingleCoefficient (C): exactly one coefficient of the whole key has T != 0, with |T| < 2 * gamma2;
 * - FewDecisive (D): some polynomial has fewer than 64 decisive coefficients, decisive meaning
 *   |U| > 4 * gamma2 (exactly 64 <= t1 <= 447 or 576 <= t1 <= 959).
 *
 * This is an exclusion list of demonstrated families, not a certificate of honest generation: a key
 * generated from a published seed, or with published signing material, passes it and anyone can sign
 * for it. It supersedes V1, whose count rule accepted the half class.
 */
export type ExcludedKey = 'WrongLength' | 'TopSum' | 'SingleCoefficient' | 'FewDecisive';

const RHO_BYTES = 32;
const K = 8;
const N = 256;
const Q = 8_380_417;
const GAMMA2 = 261_888;
/** Nonzero coefficients of a signature challenge (tau). */
const TAU = 60;
const MIN_DECISIVE = 64;

/** t1 as FIPS 204 pkDecode reads it: 10 bits per coefficient, 4 coefficients per 5 bytes. */
function unpackT1(publicKey: Uint8Array): Uint16Array {
  const t1 = new Uint16Array(K * N);
  const b = (at: number) => publicKey[at]!;
  for (let i = 0, at = RHO_BYTES; i < t1.length; i += 4, at += 5) {
    t1[i] = b(at) | ((b(at + 1) & 0x03) << 8);
    t1[i + 1] = (b(at + 1) >> 2) | ((b(at + 2) & 0x0f) << 6);
    t1[i + 2] = (b(at + 2) >> 4) | ((b(at + 3) & 0x3f) << 4);
    t1[i + 3] = (b(at + 3) >> 6) | (b(at + 4) << 2);
  }
  return t1;
}

/** The representative of x mod q in [-(q-1)/2, (q-1)/2]. */
function centerQ(x: number): number {
  const r = ((x % Q) + Q) % Q;
  return r > (Q - 1) / 2 ? r - Q : r;
}
const tOf = (t1: number): number => centerQ(8192 * t1);
const uOf = (t1: number): number => centerQ(2 * tOf(t1));
const decisive = (t1: number): boolean => Math.abs(uOf(t1)) > 4 * GAMMA2;

/** Family B: one parity class of U per polynomial, and a top-60 sum of |U| below 2 * gamma2. */
function topSum(polys: Uint16Array[]): boolean {
  return polys.every((poly) => {
    const u = Array.from(poly, uOf);
    const parity = Math.abs(u[0]!) % 2;
    if (u.some((x) => Math.abs(x) % 2 !== parity)) return false;
    const largest = u.map(Math.abs).sort((x, y) => y - x);
    return largest.slice(0, TAU).reduce((sum, x) => sum + x, 0) < 2 * GAMMA2;
  });
}

/** Family C: exactly one nonzero T over the whole key, with |T| below 2 * gamma2. */
function singleCoefficient(t1: Uint16Array): boolean {
  const nonzero = Array.from(t1, tOf).filter((t) => t !== 0);
  return nonzero.length === 1 && Math.abs(nonzero[0]!) < 2 * GAMMA2;
}

/** Family D: some polynomial with fewer than 64 decisive coefficients. */
const fewDecisive = (polys: Uint16Array[]): boolean =>
  polys.some((poly) => Array.from(poly).filter(decisive).length < MIN_DECISIVE);

/**
 * Why PublicKeyAllowedV2 excludes `publicKey`: the first family that matches, in the order
 * B, C, D (D contains B and C), or null when the key passes.
 */
export function publicKeyAllowedV2(publicKey: Uint8Array): ExcludedKey | null {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== EVM_PUBLIC_KEY_BYTES) return 'WrongLength';
  const t1 = unpackT1(publicKey);
  const polys = Array.from({ length: K }, (_, p) => t1.subarray(p * N, (p + 1) * N));
  if (topSum(polys)) return 'TopSum';
  if (singleCoefficient(t1)) return 'SingleCoefficient';
  if (fewDecisive(polys)) return 'FewDecisive';
  return null;
}

/** Whether `publicKey` passes PublicKeyAllowedV2; passing does not certify honest generation. */
export const passesPublicKeyAllowedV2 = (publicKey: Uint8Array): boolean =>
  publicKeyAllowedV2(publicKey) === null;
