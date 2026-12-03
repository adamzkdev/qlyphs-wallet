/** Contract creation on pq128: code commitments and the identity of one creation event. */
import { commit } from './commit.ts';
import { concat, u32, u64 } from './bytes.ts';

// A pq128 contract has no address derived from its creator and nonce: the chain allocates the next
// handle when the creation runs, and a receipt names no contract address. What a creation fixes in
// advance is the contract's identity, a commitment to the creation event (SPEC-pq128 5.3). The
// wallet recomputes that identity from public block data and asks the registry which handle holds
// it, so the handle it shows is bound to the exact transaction it signed, on the branch it is read.

const ID_BYTES = 64;
/** The highest creation ordinal; a creation that would need 2^32 - 1 fails before any write. */
export const ORDINAL_MAX = 2 ** 32 - 2;

/** H_{code/v1}(code): the commitment the registry stores for deployed code, and the form in which a
 * creation event names its init code. */
export const codeCommitment = (code: Uint8Array): Uint8Array => commit('code/v1', code);

/** What the EVM can read of a block before its first transaction, plus the parent's strong ids. */
export interface BlockEnvironment {
  readonly parentBlockId: Uint8Array;
  readonly parentConsensusId: Uint8Array;
  readonly number: bigint;
  readonly timestamp: bigint;
  /** The block's reward handle. */
  readonly coinbase: Uint8Array;
  readonly prevRandao: Uint8Array;
  readonly gasLimit: bigint;
  readonly baseFee: bigint;
  readonly blobBaseFee: bigint;
  readonly chainId: bigint;
  /** The block's parent beacon block root: all zero on a pq128 chain, which carries no requests. */
  readonly beaconRoot: Uint8Array;
}

function fixed(b: Uint8Array, length: number, name: string): Uint8Array {
  if (!(b instanceof Uint8Array) || b.length !== length) throw Error(`Invalid ${name}`);
  return b;
}
function u256(n: bigint): Uint8Array {
  if (n < 0n || n >= 1n << 256n) throw Error('Value does not fit in 32 bytes');
  const out = new Uint8Array(32);
  for (let i = 31, v = n; i >= 0; i--, v >>= 8n) out[i] = Number(v & 0xffn);
  return out;
}

/** aux = H_{pow-aux/v2}(beacon root || u16 0 || u16 0): no requests and no blob hashes. */
export const auxCommitment = (beaconRoot: Uint8Array): Uint8Array =>
  commit('pow-aux/v2', concat([fixed(beaconRoot, 32, 'beacon root'), new Uint8Array(4)]));

/** env = H_{block-env/v1}(...) over the fields in the specification's order. */
export function blockEnvironment(e: BlockEnvironment): Uint8Array {
  return commit(
    'block-env/v1',
    concat([
      fixed(e.parentBlockId, ID_BYTES, 'parent block id'),
      fixed(e.parentConsensusId, ID_BYTES, 'parent consensus id'),
      u64(e.number),
      u64(e.timestamp),
      fixed(e.coinbase, 20, 'coinbase'),
      fixed(e.prevRandao, 32, 'prevRandao'),
      u64(e.gasLimit),
      u256(e.baseFee),
      u256(e.blobBaseFee),
      u64(e.chainId),
      auxCommitment(e.beaconRoot),
    ]),
  );
}

/**
 * P_i, the block prefix before transaction `index`: P_0 commits to the environment, and each
 * earlier transaction's txid is folded in, in block order.
 */
export function prefixBefore(env: Uint8Array, txids: readonly Uint8Array[], index: number): Uint8Array {
  if (!Number.isSafeInteger(index) || index < 0 || index > txids.length) throw Error('Invalid transaction index');
  let p = commit('block-prefix/v1', concat([fixed(env, ID_BYTES, 'block environment'), u32(0)]));
  for (let i = 0; i < index; i++)
    p = commit('block-prefix/v1', concat([p, u32(i + 1), fixed(txids[i]!, ID_BYTES, 'txid')]));
  return p;
}

/**
 * identity = H_{contract-id/v2}(network_id || P_i || txid_i || u32 ordinal || creator identity ||
 * H_{code/v1}(init code)). A create transaction's own creation has ordinal 0 and the sender as
 * creator.
 */
export function contractIdentity(
  networkId: Uint8Array,
  prefix: Uint8Array,
  txid: Uint8Array,
  ordinal: number,
  creatorIdentity: Uint8Array,
  initCodeCommitment: Uint8Array,
): Uint8Array {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal > ORDINAL_MAX) throw Error('Invalid creation ordinal');
  return commit(
    'contract-id/v2',
    concat([
      fixed(networkId, ID_BYTES, 'network id'),
      fixed(prefix, ID_BYTES, 'block prefix'),
      fixed(txid, ID_BYTES, 'txid'),
      u32(ordinal),
      fixed(creatorIdentity, ID_BYTES, 'creator identity'),
      fixed(initCodeCommitment, ID_BYTES, 'init code commitment'),
    ]),
  );
}
