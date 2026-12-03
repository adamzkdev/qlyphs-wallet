/** Profile W3 chain serials: the serial value u, the reservation context, the wallet's domain check. */
import { commit, xof } from './commit.ts';
import { concat, equal, fromHex, u32, u64, wipe } from './bytes.ts';

// A W3 wallet samples its secret only under a serial value u that it recomputed itself, from its
// own persisted owner tag and its own network id, and found equal to the u the chain stores. A node
// that lies about the reservation can then waste an attempt or deny onboarding, but it cannot make
// two wallets derive under one u: distinct tags give distinct u whatever the node reports
// (SPEC-pq128 17.6 W3 items 3 and 11).

export const SERIAL_MAX = (1n << 64n) - 2n;
export const OWNER_TAG_BYTES = 32;

/** u = H_{enroll-serial/v1}(network_id || u64 serial || P_i || txid_i || owner tag). */
export function serialValue(
  net: Uint8Array,
  serial: bigint,
  prefixBefore: Uint8Array,
  txid: Uint8Array,
  ownerTag: Uint8Array,
): Uint8Array {
  if (net.length !== 64 || prefixBefore.length !== 64 || txid.length !== 64 || ownerTag.length !== OWNER_TAG_BYTES)
    throw Error('Invalid serial value input');
  if (serial < 1n || serial > SERIAL_MAX) throw Error('Invalid serial');
  return commit('enroll-serial/v1', concat([net, u64(serial), prefixBefore, txid, ownerTag]));
}

/** A reservation context as `qlyphs_getSerialContext` returns it, decoded (state 1 or 2). */
export interface SerialContext {
  readonly serial: bigint;
  readonly state: 1 | 2;
  readonly reservationHeight: bigint;
  readonly reserver: Uint8Array;
  readonly ownerTag: Uint8Array;
  readonly u: Uint8Array;
  readonly consumerIdentity: Uint8Array | null;
  readonly blockId: Uint8Array;
  readonly blockNumber: bigint;
  readonly txIndex: number;
  readonly txid: Uint8Array;
  readonly prefixBefore: Uint8Array;
  readonly headNumber: bigint;
  readonly headBlockId: Uint8Array;
}
/** State 0: the serial was never reserved. */
export interface UnreservedContext {
  readonly state: 0;
}

const FIELDS = [
  'serial', 'state', 'reservationHeight', 'reserver', 'ownerTag', 'u', 'consumerIdentity', 'blockId',
  'blockNumber', 'txIndex', 'txid', 'prefixBefore', 'headNumber', 'headBlockId',
] as const;

function decimal(v: unknown, max: bigint): bigint {
  if (typeof v !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(v)) throw Error('Invalid serial context');
  const n = BigInt(v);
  if (n > max) throw Error('Invalid serial context');
  return n;
}
const bytesField = (v: unknown, n: number): Uint8Array => {
  if (typeof v !== 'string' || !/^0x[0-9a-f]*$/.test(v)) throw Error('Invalid serial context');
  return fromHex(v, n);
};

/**
 * Strict decoding of the wire form (SPEC 16): exactly the listed fields, integers as decimal
 * strings, byte strings as lowercase 0x hex of their exact lengths, and state 0 with every other
 * field null. Anything else is refused, never repaired.
 */
export function parseSerialContext(json: unknown): SerialContext | UnreservedContext {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) throw Error('Invalid serial context');
  const o = json as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== FIELDS.length || !FIELDS.every((k) => Object.hasOwn(o, k))) throw Error('Invalid serial context');
  if (o.state === '0') {
    if (FIELDS.some((k) => k !== 'state' && o[k] !== null)) throw Error('Invalid serial context');
    return { state: 0 };
  }
  const state = o.state === '1' ? 1 : o.state === '2' ? 2 : null;
  if (state === null) throw Error('Invalid serial context');
  const U64 = (1n << 64n) - 1n;
  const serial = decimal(o.serial, SERIAL_MAX);
  if (serial < 1n) throw Error('Invalid serial context');
  const consumer = o.consumerIdentity === null ? null : bytesField(o.consumerIdentity, 64);
  if ((state === 1) !== (consumer === null)) throw Error('Invalid serial context');
  return {
    serial,
    state,
    reservationHeight: decimal(o.reservationHeight, U64),
    reserver: bytesField(o.reserver, 20),
    ownerTag: bytesField(o.ownerTag, OWNER_TAG_BYTES),
    u: bytesField(o.u, 64),
    consumerIdentity: consumer,
    blockId: bytesField(o.blockId, 64),
    blockNumber: decimal(o.blockNumber, U64),
    txIndex: Number(decimal(o.txIndex, 0xffff_ffffn)),
    txid: bytesField(o.txid, 64),
    prefixBefore: bytesField(o.prefixBefore, 64),
    headNumber: decimal(o.headNumber, U64),
    headBlockId: bytesField(o.headBlockId, 64),
  };
}

export type DomainVerdict =
  | { readonly ok: true; readonly u: Uint8Array }
  | { readonly ok: false; readonly wait: boolean; readonly reason: DomainRejection };
export type DomainRejection =
  | 'never-reserved'
  | 'other-serial'
  | 'not-reserved'
  | 'other-reserver'
  | 'other-owner-tag'
  | 'height-mismatch'
  | 'not-deep-enough'
  | 'u-mismatch';

/**
 * SPEC-pq128 17.6 W3 step 3, before any secret is drawn: the context names this wallet's serial, in
 * state 1, reserved by the chosen sponsor, with this wallet's tag, at the reservation height, at
 * least `depth` blocks deep; and the u recomputed from the wallet's own persisted tag and network id
 * equals the reported u. The returned u is the recomputed one, never the reported one.
 */
export function verifyDomain(
  net: Uint8Array,
  ownTag: Uint8Array,
  sponsor: Uint8Array,
  serial: bigint,
  ctx: SerialContext | UnreservedContext,
  depth: number,
): DomainVerdict {
  const no = (reason: DomainRejection, wait = false): DomainVerdict => ({ ok: false, wait, reason });
  if (ctx.state === 0) return no('never-reserved');
  if (ctx.serial !== serial) return no('other-serial');
  if (ctx.state !== 1) return no('not-reserved');
  if (!equal(ctx.reserver, sponsor)) return no('other-reserver');
  if (!equal(ctx.ownerTag, ownTag)) return no('other-owner-tag');
  if (ctx.blockNumber !== ctx.reservationHeight) return no('height-mismatch');
  if (ctx.headNumber < ctx.blockNumber || ctx.headNumber - ctx.blockNumber + 1n < BigInt(depth))
    return no('not-deep-enough', true);
  const u = serialValue(net, serial, ctx.prefixBefore, ctx.txid, ownTag);
  if (!equal(u, ctx.u)) return no('u-mismatch');
  return { ok: true, u };
}

/**
 * W = X_{qkg1/master-chain/v1}(network_id || u || lp32(S), 48): the W3 master, with S the 64 bytes
 * drawn once, after `verifyDomain` accepted u. The tag is not an input: the check before sampling is
 * what makes u this wallet's own.
 */
export function chainMaster(net: Uint8Array, u: Uint8Array, secret: Uint8Array): Uint8Array {
  if (net.length !== 64 || u.length !== 64 || secret.length !== 64) throw Error('Invalid W3 master input');
  // lp32(S) = u32 len(S) || S, written out so that no unwiped copy of S is made.
  let length: Uint8Array | undefined, input: Uint8Array | undefined;
  try {
    length = u32(secret.length);
    input = concat([net, u, length, secret]);
    return xof('qkg1/master-chain/v1', input, 48);
  } finally {
    wipe(length, input);
  }
}
