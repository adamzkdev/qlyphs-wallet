/** The public W3 enrollment capsule (457 bytes, `qlyphs-enroll:` text) and its restore checks. */
import { base32, concat, equal, fromBase32, readUint, u8, u32, u64 } from './bytes.ts';
import { serialValue } from './serial.ts';
import type { SerialContext, UnreservedContext } from './serial.ts';

// The capsule holds no secret: every field is or becomes public on chain. Kept next to the phrase,
// it lets a recovered wallet resume a pending enrollment. The phrase alone still recovers the key,
// its identity and every balance once the identity is registered.

export const CAPSULE_BYTES = 457;
const VERSION = 1;
const TEXT_PREFIX = 'qlyphs-enroll:';

export interface Capsule {
  readonly networkId: Uint8Array;
  readonly serial: bigint;
  readonly u: Uint8Array;
  readonly ownerTag: Uint8Array;
  readonly reserver: Uint8Array;
  readonly blockId: Uint8Array;
  readonly blockNumber: bigint;
  readonly txIndex: number;
  readonly txid: Uint8Array;
  readonly prefixBefore: Uint8Array;
  /** Account 0's identity. */
  readonly identity: Uint8Array;
}

export function encodeCapsule(c: Capsule): Uint8Array {
  const out = concat([
    u8(VERSION), c.networkId, u64(c.serial), c.u, c.ownerTag, c.reserver, c.blockId, u64(c.blockNumber),
    u32(c.txIndex), c.txid, c.prefixBefore, c.identity,
  ]);
  if (out.length !== CAPSULE_BYTES) throw Error('Invalid capsule fields');
  return out;
}

export function decodeCapsule(bytes: Uint8Array): Capsule {
  if (bytes.length !== CAPSULE_BYTES || bytes[0] !== VERSION) throw Error('Not an enrollment capsule');
  const at = (a: number, b: number) => bytes.slice(a, b);
  return {
    networkId: at(1, 65), serial: readUint(at(65, 73)), u: at(73, 137), ownerTag: at(137, 169),
    reserver: at(169, 189), blockId: at(189, 253), blockNumber: readUint(at(253, 261)),
    txIndex: Number(readUint(at(261, 265))), txid: at(265, 329), prefixBefore: at(329, 393),
    identity: at(393, 457),
  };
}

export const capsuleText = (bytes: Uint8Array): string => TEXT_PREFIX + base32(bytes);

export function parseCapsuleText(text: string): Uint8Array {
  const t = text.trim();
  if (!t.startsWith(TEXT_PREFIX)) throw Error('An enrollment capsule starts with qlyphs-enroll:');
  const bytes = fromBase32(t.slice(TEXT_PREFIX.length));
  decodeCapsule(bytes);
  return bytes;
}

export type CapsuleVerdict = 'accepted' | 'malformed-or-other-network' | 'u-does-not-recompute' | 'other-phrase';

/**
 * The restore check (SPEC-pq128 17.6 W3 step 6): encoding, network, u recomputed from the capsule's
 * own fields, and its identity equal to account 0 of the phrase. It does not authenticate the
 * fields outside u's inputs; `revalidateCapsule` compares them with the chain before resuming.
 */
export function checkCapsule(bytes: Uint8Array, net: Uint8Array, identityFromPhrase: Uint8Array): CapsuleVerdict {
  let c: Capsule;
  try {
    c = decodeCapsule(bytes);
  } catch {
    return 'malformed-or-other-network';
  }
  if (!equal(c.networkId, net)) return 'malformed-or-other-network';
  if (c.serial < 1n || !equal(serialValue(net, c.serial, c.prefixBefore, c.txid, c.ownerTag), c.u))
    return 'u-does-not-recompute';
  if (!equal(c.identity, identityFromPhrase)) return 'other-phrase';
  return 'accepted';
}

/** Before resuming: every reservation field of the capsule equals the chain's reservation context.
 * Returns the first field that differs, or null when all match. */
export function revalidateCapsule(bytes: Uint8Array, ctx: SerialContext | UnreservedContext): string | null {
  const c = decodeCapsule(bytes);
  if (ctx.state === 0 || ctx.serial !== c.serial) return 'serial';
  const same: [string, boolean][] = [
    ['u', equal(ctx.u, c.u)],
    ['ownerTag', equal(ctx.ownerTag, c.ownerTag)],
    ['reserver', equal(ctx.reserver, c.reserver)],
    ['blockId', equal(ctx.blockId, c.blockId)],
    ['blockNumber', ctx.blockNumber === c.blockNumber],
    ['txIndex', ctx.txIndex === c.txIndex],
    ['txid', equal(ctx.txid, c.txid)],
    ['prefixBefore', equal(ctx.prefixBefore, c.prefixBefore)],
  ];
  return same.find(([, ok]) => !ok)?.[0] ?? null;
}
