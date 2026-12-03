/** Canonical ABI encoding of the argument types the wallet builds and names: address, uint, bytes32, bytes. */
import { keccak_256 } from '@noble/hashes/sha3.js';
import { concat, equal, readUint } from './bytes.ts';

// Decoding is strict in the way the chain's registry is (SPEC-pq128 6.5): calldata is accepted only
// if encoding the decoded values again gives the same bytes. Offsets that overlap or point backwards,
// dirty padding and trailing bytes all fail, so a review never names a call from a loose reading.

export type AbiType = 'address' | 'uint64' | 'uint256' | 'bytes32' | 'bytes';
/** Integers are bigints; addresses, bytes32 and bytes are byte strings. */
export type AbiValue = bigint | Uint8Array;

const WORD = 32;
const MAX_UINT: Record<'uint64' | 'uint256', bigint> = { uint64: (1n << 64n) - 1n, uint256: (1n << 256n) - 1n };

/** The first four bytes of keccak256 of a function signature. */
export const selector = (signature: string): Uint8Array =>
  keccak_256(new TextEncoder().encode(signature)).slice(0, 4);

function uintWord(n: bigint): Uint8Array {
  const out = new Uint8Array(WORD);
  for (let i = WORD - 1, v = n; i >= 0; i--, v >>= 8n) out[i] = Number(v & 0xffn);
  return out;
}
const leftPad = (b: Uint8Array): Uint8Array => concat([new Uint8Array(WORD - b.length), b]);
const padded = (length: number): number => Math.ceil(length / WORD) * WORD;

/** Head words in argument order, then each `bytes` argument's tail at the offset its head names. */
export function encodeArguments(types: readonly AbiType[], values: readonly AbiValue[]): Uint8Array {
  if (types.length !== values.length) throw Error('Argument count mismatch');
  const head: Uint8Array[] = [];
  const tails: Uint8Array[] = [];
  let offset = WORD * types.length;
  types.forEach((type, i) => {
    const v = values[i]!;
    if (type === 'uint64' || type === 'uint256') {
      if (typeof v !== 'bigint' || v < 0n || v > MAX_UINT[type]) throw Error(`Invalid ${type}`);
      head.push(uintWord(v));
    } else if (type === 'address' || type === 'bytes32') {
      const length = type === 'address' ? 20 : WORD;
      if (!(v instanceof Uint8Array) || v.length !== length) throw Error(`Invalid ${type}`);
      head.push(leftPad(v));
    } else {
      if (!(v instanceof Uint8Array)) throw Error('Invalid bytes');
      head.push(uintWord(BigInt(offset)));
      const tail = concat([uintWord(BigInt(v.length)), v, new Uint8Array(padded(v.length) - v.length)]);
      tails.push(tail);
      offset += tail.length;
    }
  });
  return concat([...head, ...tails]);
}

/** A call: the selector of `signature`, then its encoded arguments. */
export const encodeCall = (signature: string, types: readonly AbiType[], values: readonly AbiValue[]): Uint8Array =>
  concat([selector(signature), encodeArguments(types, values)]);

/**
 * The values `data` encodes for `types`, or null unless `data` is exactly their canonical encoding.
 */
export function decodeArguments(types: readonly AbiType[], data: Uint8Array): AbiValue[] | null {
  if (data.length < WORD * types.length) return null;
  const values: AbiValue[] = [];
  for (let i = 0; i < types.length; i++) {
    const w = data.subarray(WORD * i, WORD * (i + 1));
    const type = types[i]!;
    if (type === 'uint64' || type === 'uint256') {
      const n = readUint(w);
      if (n > MAX_UINT[type]) return null;
      values.push(n);
    } else if (type === 'address') values.push(w.slice(12));
    else if (type === 'bytes32') values.push(w.slice());
    else {
      const offset = readUint(w);
      if (offset > BigInt(data.length - WORD)) return null;
      const at = Number(offset);
      const length = readUint(data.subarray(at, at + WORD));
      if (length > BigInt(data.length - at - WORD)) return null;
      values.push(data.slice(at + WORD, at + WORD + Number(length)));
    }
  }
  return equal(encodeArguments(types, values), data) ? values : null;
}
