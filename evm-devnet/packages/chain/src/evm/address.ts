/** Qlyphs EVM addresses: derived from an ML-DSA-87 public key, written with the EIP-55 checksum. */
import { keccak_256 } from '@noble/hashes/sha3.js';

/** Algorithm id of ML-DSA-87 in a Qlyphs EVM transaction and in the address rule. */
export const EVM_ALG_ML_DSA_87 = 0x7e;
export const EVM_PUBLIC_KEY_BYTES = 2592;

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (x) => x.toString(16).padStart(2, '0')).join('');

/**
 * The address of an ML-DSA-87 key: the last 20 bytes of keccak256(0x7e || public key), lowercase.
 * The algorithm byte keeps these addresses apart from any other key type's.
 */
export function evmAddress(publicKey: Uint8Array): string {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== EVM_PUBLIC_KEY_BYTES)
    throw Error('ML-DSA-87 public key required');
  const input = new Uint8Array(1 + publicKey.length);
  input[0] = EVM_ALG_ML_DSA_87;
  input.set(publicKey, 1);
  return '0x' + toHex(keccak_256(input).subarray(12));
}

/** EIP-55: the same address with the case of each letter set by its keccak hash. */
export function checksumAddress(address: string): string {
  const lower = canonicalAddress(address);
  const hash = toHex(keccak_256(new TextEncoder().encode(lower.slice(2))));
  let out = '0x';
  for (let i = 0; i < 40; i++) {
    const c = lower[2 + i]!;
    out += parseInt(hash[i]!, 16) >= 8 ? c.toUpperCase() : c;
  }
  return out;
}

/**
 * An address as a dapp or a person may write it, returned lowercase: all lowercase, all uppercase,
 * or mixed case with a valid checksum. A mixed-case address with a wrong checksum is a typo.
 */
export function canonicalAddress(value: unknown): string {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw Error('invalid address');
  const body = value.slice(2);
  const lower = '0x' + body.toLowerCase();
  if (body !== body.toLowerCase() && body !== body.toUpperCase() && checksumAddress(lower) !== value)
    throw Error('invalid address checksum');
  return lower;
}
