/** The pq128 commitment function H_D (tagged SHA3-512) and derivation XOF X_D (tagged SHAKE256). */
import { sha3_512, shake256 } from '@noble/hashes/sha3.js';
import { concat, wipe } from './bytes.ts';

const COMMIT_PREFIX = new TextEncoder().encode('QLYPHS/C1');
const XOF_PREFIX = new TextEncoder().encode('QLYPHS/X1');

/** Every tag the wallet computes or checks. A tag names exactly one object type (SPEC 4.3). */
export type CommitTag =
  | 'key-id/v1'
  | 'tx/v2'
  | 'enroll-serial/v1'
  | 'network/v1'
  | 'code/v1'
  | 'contract-id/v2'
  | 'block-env/v1'
  | 'block-prefix/v1'
  | 'pow-aux/v2'
  | 'test/v1';
export type XofTag = 'qkg1/ml-dsa-87' | 'qkg1/master/v1' | 'qkg1/master-chain/v1' | 'test/v1';

/** u8 len(D) || D. The encoded tag is public, and wiped like every temporary here: after a call only
 * what it returns holds data, which keeps the erasure rule checkable. */
function tagBytes(tag: string): Uint8Array {
  if (tag.length < 1 || tag.length > 255 || !/^[\x21-\x7e]+$/.test(tag)) throw Error('Invalid tag');
  const out = new Uint8Array(1 + tag.length);
  out[0] = tag.length;
  for (let i = 0; i < tag.length; i++) out[i + 1] = tag.charCodeAt(i);
  return out;
}

/** H_D(x) = SHA3-512("QLYPHS/C1" || u8 len(D) || D || x): 64 bytes. */
export const commit = (tag: CommitTag, x: Uint8Array): Uint8Array =>
  sha3_512(concat([COMMIT_PREFIX, tagBytes(tag), x]));

/**
 * X_D(x, n) = SHAKE256("QLYPHS/X1" || u8 len(D) || D || x) truncated to n bytes. Its inputs are
 * secret (masters, dice, wallet secrets), so the concatenated copy is wiped once absorbed, on success
 * and on failure; noble's one-shot SHAKE wipes its own sponge state when it finishes.
 */
export function xof(tag: XofTag, x: Uint8Array, n: number): Uint8Array {
  let head: Uint8Array | undefined, input: Uint8Array | undefined;
  try {
    head = tagBytes(tag);
    input = concat([XOF_PREFIX, head, x]);
    return shake256(input, { dkLen: n });
  } finally {
    wipe(head, input);
  }
}
