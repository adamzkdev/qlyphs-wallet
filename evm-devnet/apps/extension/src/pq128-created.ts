/** Finds the contract a create transaction made, through the identity of its creation event. */
import { equal, toHex } from '../../../packages/chain/src/evm/pq128/bytes.ts';
import { blockEnvironment, contractIdentity, prefixBefore } from '../../../packages/chain/src/evm/pq128/creation.ts';
import { KIND_CONTRACT, KIND_TOMBSTONE } from '../../../packages/chain/src/evm/pq128/registry.ts';
import type { NodeReads } from './pq128-chain.ts';

// A pq128 receipt names no contract address, and "the next free handle" read before sending is a
// guess another sender can take. The creation event's identity is exact: it commits to the network,
// to everything in the block before the transaction, to the transaction's own id, to the sender and
// to the init code. The wallet computes it and asks the registry which handle holds it. A node that
// reports wrong block data makes the lookup find nothing; it cannot make it find another contract.

export interface Creation {
  readonly txid: Uint8Array;
  readonly senderIdentity: Uint8Array;
  /** H_{code/v1}(init code), kept from signing. */
  readonly initCodeCommitment: Uint8Array;
  /** Where the transaction was included. */
  readonly blockId: string;
  readonly index: number;
}

export interface CreatedContract {
  readonly handle: string;
  /** Size of the deployed code; null when the record has no code fields. */
  readonly codeBytes: number | null;
  /** The contract deleted itself in its creation transaction: the handle runs no code. */
  readonly deleted: boolean;
}

/** The record the creation of `c` wrote, or null when the chain shows none (yet, or any more). */
export async function createdContract(node: NodeReads, networkId: Uint8Array, c: Creation): Promise<CreatedContract | null> {
  const block = await node.blockContext(c.blockId);
  const at = block?.txids[c.index];
  if (!block || !at || !equal(at, c.txid)) return null;
  const prefix = prefixBefore(blockEnvironment(block.environment), block.txids, c.index);
  // A create transaction's own creation is the first attempt of its transaction: ordinal 0.
  const identity = contractIdentity(networkId, prefix, c.txid, 0, c.senderIdentity, c.initCodeCommitment);
  const handle = await node.resolve(identity);
  if (!handle) return null;
  const record = await node.record(handle);
  if (!equal(record.identity, identity) || (record.kind !== KIND_CONTRACT && record.kind !== KIND_TOMBSTONE)) return null;
  return { handle: '0x' + toHex(handle), codeBytes: record.code?.size ?? null, deleted: record.kind === KIND_TOMBSTONE };
}
