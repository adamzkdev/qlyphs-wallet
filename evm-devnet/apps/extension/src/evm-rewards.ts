/** Mining rewards of one address on a proof-of-work Qlyphs EVM network: pending versus spendable. */
import { evmRpc, quantity } from './evm-network.ts';
import type { EvmNetwork, ProofOfWork } from './evm-network.ts';

// Block h earns the subsidy for its reward address (the block's `miner`, its fee recipient). Block
// h + M pays it as a withdrawal, credited after that block's transactions, so it is spendable from
// block h + M + 1. Until then it is pending: it belongs to the branch, and a reorganization can move
// it to another address. The balance a node reports already holds every paid subsidy, so it is the
// spendable amount; pending subsidies are never added to it.

export interface MiningRewards {
  /** The head the reading is for. */
  readonly head: number;
  /** Blocks among the newest M that earned a subsidy for the address, oldest first. */
  readonly pendingBlocks: readonly number[];
  /** Their subsidies, wei. */
  readonly pendingWei: string;
  /** The oldest pending subsidy: paid by block `paidAt`, spendable from block `paidAt + 1`. */
  readonly next?: { readonly earnedAt: number; readonly paidAt: number };
}

interface Header {
  readonly number: number;
  readonly parentHash: string;
  readonly miner: string;
}
const HASH = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;

/** A block header as the wallet needs it, checked field by field. */
function header(value: unknown, expectedHash?: string): Header & { hash: string } {
  const b = value as { number?: unknown; hash?: unknown; parentHash?: unknown; miner?: unknown } | null;
  const hash = typeof b?.hash === 'string' ? b.hash.toLowerCase() : '';
  const parentHash = typeof b?.parentHash === 'string' ? b.parentHash.toLowerCase() : '';
  const miner = typeof b?.miner === 'string' ? b.miner.toLowerCase() : '';
  if (!HASH.test(hash) || !HASH.test(parentHash) || !ADDRESS.test(miner)) throw Error('Invalid EVM block');
  if (expectedHash !== undefined && hash !== expectedHash) throw Error('Invalid EVM block');
  return { number: Number(quantity(b!.number)), hash, parentHash, miner };
}

/**
 * Reads the newest M blocks by walking parent hashes from the head, so every block read belongs to
 * one branch even if the head moves meanwhile. `cache` keeps headers by hash between readings: a
 * block's hash fixes its contents, so only blocks new since the last reading are fetched, and a
 * reorganization refetches exactly the blocks it replaced.
 */
export async function readMiningRewards(
  network: Pick<EvmNetwork, 'rpc'> & { readonly proofOfWork: ProofOfWork },
  address: string,
  cache: Map<string, Header>,
  fetcher: typeof fetch = fetch,
): Promise<MiningRewards> {
  const { subsidyMaturity: M, subsidyGwei } = network.proofOfWork;
  const latest = (await evmRpc(network, 'eth_getBlockByNumber', ['latest', false], fetcher)) as {
    withdrawals?: unknown;
  };
  const head = header(latest);
  // The head's payout names the subsidy this network pays: a node paying another amount is not the
  // network this build describes.
  if (head.number > M) {
    const w = latest.withdrawals as { amount?: unknown }[] | undefined;
    if (!Array.isArray(w) || w.length !== 1 || quantity(w[0]!.amount) !== BigInt(subsidyGwei))
      throw Error('EVM network mismatch');
  }
  const lowest = Math.max(1, head.number - M + 1);
  const owner = address.toLowerCase();
  const pendingBlocks: number[] = [];
  let block: Header = head;
  cache.set(head.hash, head);
  const branch = new Set([head.hash]);
  // Genesis earns nothing: at head 0 the window is empty.
  while (block.number >= lowest) {
    if (block.miner === owner) pendingBlocks.push(block.number);
    if (block.number === lowest) break;
    const parent = block.parentHash;
    let next = cache.get(parent);
    if (!next) {
      next = header(await evmRpc(network, 'eth_getBlockByHash', [parent, false], fetcher), parent);
      cache.set(parent, next);
    }
    branch.add(parent);
    if (next.number !== block.number - 1) throw Error('Invalid EVM block');
    block = next;
  }
  // Headers below the window are never needed again; neither are those of abandoned branches once
  // the cache outgrows two windows.
  for (const [hash, h] of cache) if (h.number < lowest) cache.delete(hash);
  if (cache.size > 2 * M + 2) for (const hash of cache.keys()) if (!branch.has(hash)) cache.delete(hash);
  pendingBlocks.reverse();
  const oldest = pendingBlocks[0];
  return {
    head: head.number,
    pendingBlocks,
    pendingWei: (BigInt(pendingBlocks.length) * BigInt(subsidyGwei) * 10n ** 9n).toString(),
    ...(oldest !== undefined ? { next: { earnedAt: oldest, paidAt: oldest + M } } : {}),
  };
}
