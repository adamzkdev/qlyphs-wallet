/** The pq128 wallet's reads and writes on its node: identity check, registry views, serials, sends. */
import { fromHex, toHex } from '../../../packages/chain/src/evm/pq128/bytes.ts';
import type { BlockEnvironment } from '../../../packages/chain/src/evm/pq128/creation.ts';
import {
  decodeRecord, decodeResolve, encodeRecord, encodeResolve, REGISTRY,
} from '../../../packages/chain/src/evm/pq128/registry.ts';
import type { RegistryRecord } from '../../../packages/chain/src/evm/pq128/registry.ts';
import { parseSerialContext } from '../../../packages/chain/src/evm/pq128/serial.ts';
import type { SerialContext, UnreservedContext } from '../../../packages/chain/src/evm/pq128/serial.ts';
import { EvmRpcError, evmRpc, quantity, sameIdentity } from './evm-network.ts';
import { PQ128_MISMATCH, PQ128_NETWORK_ERROR } from './pq128-copy.ts';
import type { EvmNetwork } from './evm-network.ts';

/** A pq128 network as a build names it: the EVM network plus its 64-byte network id, which the
 * wallet takes from its own build and never from the node. */
export interface Pq128Network extends EvmNetwork {
  readonly pq128: {
    readonly networkId: string;
    /** K: blocks a reservation or a registration must be deep before the wallet relies on it. */
    readonly depth: number;
    /** The onboarding sponsor the wallet asks by default (loopback in development builds). */
    readonly sponsor?: string;
  };
}

export const isPq128 = (n: EvmNetwork | null): n is Pq128Network =>
  !!n && typeof (n as Partial<Pq128Network>).pq128?.networkId === 'string';

/** Proof that a workflow checked the node first: only `Pq128Chain.checked` can make one. */
const CHECKED = Symbol('checked');

/**
 * The node of one pq128 network. It answers nothing but the identity check: every read and send is
 * a method of `NodeReads`, which only `checked()` returns, after the node proved it is this build's
 * network. A workflow (one window request) takes one `checked()` at its start and reads through it,
 * so no code path can read before the check, or from a node that failed it.
 */
export class Pq128Chain {
  readonly network: Pq128Network;
  readonly networkId: Uint8Array;
  private readonly fetcher: typeof fetch;
  constructor(network: Pq128Network, fetcher: typeof fetch = fetch) {
    this.network = network;
    this.networkId = fromHex(network.pq128.networkId, 64);
    this.fetcher = fetcher;
  }

  /** The node is this build's network: chain id, block 0, domain and rules, a pq128 profile, and the
   * network id compiled into the build. */
  async check(): Promise<void> {
    const rpc = (method: string, params: readonly unknown[] = []) => evmRpc(this.network, method, params, this.fetcher);
    let answers: unknown[];
    try {
      answers = await Promise.all([rpc('eth_chainId'), rpc('eth_getBlockByNumber', ['0x0', false]), rpc('qlyphs_networkIdentity')]);
    } catch (error) {
      // No answer is not a mismatch: the window must name the node, not the network or the Quantus side.
      if (error instanceof EvmRpcError) throw error;
      throw Error(PQ128_NETWORK_ERROR, { cause: error });
    }
    const [chainId, genesis, identity] = answers;
    const id = identity as { networkId?: unknown; profile?: unknown } | null;
    const hash = (genesis as { hash?: unknown } | null)?.hash;
    if (
      quantity(chainId) !== BigInt(this.network.chainId) ||
      typeof hash !== 'string' ||
      hash.toLowerCase() !== this.network.genesis ||
      !sameIdentity(identity, this.network) ||
      typeof id?.profile !== 'string' ||
      !id.profile.startsWith('pq128/') ||
      id.networkId !== this.network.pq128.networkId
    )
      throw Error(PQ128_MISMATCH);
  }

  /** Checks the node, then hands out its reads for the rest of this workflow. */
  async checked(): Promise<NodeReads> {
    await this.check();
    return new NodeReads(this.network, this.fetcher, CHECKED);
  }
}

/** The reads and sends of a node that passed `Pq128Chain.check` in this workflow. */
export class NodeReads {
  readonly network: Pq128Network;
  private readonly fetcher: typeof fetch;
  constructor(network: Pq128Network, fetcher: typeof fetch, proof: typeof CHECKED) {
    if (proof !== CHECKED) throw Error('Check the node first');
    this.network = network;
    this.fetcher = fetcher;
  }
  private rpc(method: string, params: readonly unknown[] = []): Promise<unknown> {
    return evmRpc(this.network, method, params, this.fetcher);
  }

  private async view(data: Uint8Array): Promise<Uint8Array> {
    const out = await this.rpc('eth_call', [{ to: REGISTRY, data: '0x' + toHex(data) }, 'latest']);
    if (typeof out !== 'string' || !/^0x([0-9a-f]{2})*$/.test(out)) throw Error('Invalid registry answer');
    return fromHex(out);
  }
  /** The handle an identity is registered at, or null. */
  async resolve(identity: Uint8Array): Promise<Uint8Array | null> {
    return decodeResolve(await this.view(encodeResolve(identity)));
  }
  async record(handle: Uint8Array): Promise<RegistryRecord> {
    return decodeRecord(await this.view(encodeRecord(handle)));
  }
  async serialContext(serial: bigint): Promise<SerialContext | UnreservedContext> {
    return parseSerialContext(await this.rpc('qlyphs_getSerialContext', ['0x' + serial.toString(16)]));
  }
  async head(): Promise<bigint> {
    return quantity(await this.rpc('eth_blockNumber'));
  }
  async balance(handle: Uint8Array): Promise<bigint> {
    return quantity(await this.rpc('eth_getBalance', ['0x' + toHex(handle), 'latest']));
  }
  /** The next nonce, counting the node's pending transactions (`pending`), only included ones
   * (`latest`), or those included up to a given block. */
  async nonce(handle: Uint8Array, tag: 'pending' | 'latest' | bigint = 'pending'): Promise<bigint> {
    const at = typeof tag === 'bigint' ? '0x' + tag.toString(16) : tag;
    return quantity(await this.rpc('eth_getTransactionCount', ['0x' + toHex(handle), at]));
  }
  /** The strong id of the canonical block at height `n`, or null above the head. The node answers
   * the id itself: a 0x-prefixed string of 128 lowercase hex digits (512 bits); any other shape,
   * an object holding it included, is refused. */
  async blockId(n: bigint): Promise<string | null> {
    const id = await this.rpc('qlyphs_getBlockIdByNumber', ['0x' + n.toString(16)]);
    if (id === null) return null;
    if (typeof id !== 'string' || !/^0x[0-9a-f]{128}$/.test(id)) throw Error('Invalid block id from the node (qlyphs_getBlockIdByNumber)');
    return id;
  }
  /** What the latest block charges and allows: its base fee, its gas limit, and the node's
   * suggested tip. */
  async market(): Promise<{ baseFee: bigint; tip: bigint; blockGasLimit: bigint }> {
    const [latest, tip] = await Promise.all([this.rpc('eth_getBlockByNumber', ['latest', false]), this.rpc('eth_maxPriorityFeePerGas')]);
    const block = latest as { baseFeePerGas?: unknown; gasLimit?: unknown } | null;
    return { baseFee: quantity(block?.baseFeePerGas), tip: quantity(tip), blockGasLimit: quantity(block?.gasLimit) };
  }
  /** Fee caps for a new transaction: twice the base fee plus the node's suggested tip. */
  async fees(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
    const { baseFee, tip } = await this.market();
    return { maxFeePerGas: 2n * baseFee + tip, maxPriorityFeePerGas: tip };
  }
  /** The node's estimate for a call, or for a creation when `to` is null. It knows nothing of the
   * bindings the wallet adds: their gas is the caller's to add. */
  async estimateGas(from: Uint8Array, to: string | null, value: bigint, data: Uint8Array): Promise<bigint> {
    return quantity(
      await this.rpc('eth_estimateGas', [
        { from: '0x' + toHex(from), ...(to === null ? {} : { to }), value: '0x' + value.toString(16), data: '0x' + toHex(data) },
        'latest',
      ]),
    );
  }
  /** Sends a signed envelope; the node answers its alias, which must be the one the wallet computed. */
  async send(raw: Uint8Array, alias: string): Promise<void> {
    const answer = await this.rpc('eth_sendRawTransaction', ['0x' + toHex(raw)]);
    if (typeof answer !== 'string' || answer.toLowerCase() !== alias) throw Error('The node answered another transaction id');
  }
  /**
   * The node knows a transaction by this alias, in its pool or in a block. Only presence is read: a
   * node that refuses a send because it already holds those bytes has not refused the transaction.
   */
  async holds(alias: string): Promise<boolean> {
    return (await this.rpc('eth_getTransactionByHash', [alias])) !== null;
  }
  /**
   * Where the transaction with this txid is on the canonical chain, or null. It is found by its
   * strong id; the receipt, which the node keys by alias, is used only when it names the same block.
   */
  async inclusion(txid: Uint8Array, alias: string): Promise<Inclusion | null> {
    const t = (await this.rpc('qlyphs_getTransactionById', ['0x' + toHex(txid)])) as
      | { txid?: unknown; blockNumber?: unknown; blockId?: unknown; transactionIndex?: unknown }
      | null;
    if (t === null) return null;
    if (t.txid !== '0x' + toHex(txid)) throw Error('The node answered another transaction');
    const block = typeof t.blockNumber === 'number' && Number.isSafeInteger(t.blockNumber) ? BigInt(t.blockNumber) : quantity(t.blockNumber);
    const r = (await this.rpc('eth_getTransactionReceipt', [alias])) as { blockNumber?: unknown; status?: unknown } | null;
    if (r === null || quantity(r.blockNumber) !== block) return null;
    // The block's strong id and the position are only needed to find what a creation made; a node
    // that leaves them out still tells where the transaction is.
    const place =
      typeof t.blockId === 'string' && STRONG_ID.test(t.blockId) && Number.isSafeInteger(t.transactionIndex) && (t.transactionIndex as number) >= 0
        ? { blockId: t.blockId, index: t.transactionIndex as number }
        : {};
    return { block, success: r.status === '0x1', ...place };
  }
  /**
   * What the canonical block with this strong id fixed before its first transaction, and its
   * transactions' ids in order: the inputs of a creation event's identity (SPEC-pq128 5.3). Null
   * when the node no longer holds that block as canonical. The header fields come from the block
   * read by height, so the height's strong id is read before and after: a reorganization between
   * the reads gives null, never a mix of two blocks.
   */
  async blockContext(blockId: string): Promise<{ environment: BlockEnvironment; txids: Uint8Array[] } | null> {
    const strong = (await this.rpc('qlyphs_getBlockById', [blockId, false])) as StrongBlock | null;
    if (strong === null) return null;
    if (strong.blockId !== blockId || !Number.isSafeInteger(strong.number) || !Array.isArray(strong.txids)) throw Error('Invalid block from the node (qlyphs_getBlockById)');
    const number = BigInt(strong.number as number);
    const header = (await this.rpc('eth_getBlockByNumber', ['0x' + number.toString(16), false])) as EthHeader | null;
    if (header === null || (await this.blockId(number)) !== blockId) return null;
    // A pq128 chain carries no blobs: its excess is zero and the blob base fee the minimum, 1.
    const excess = header.excessBlobGas === undefined || header.excessBlobGas === null ? null : quantity(header.excessBlobGas);
    if (excess !== null && excess !== 0n) throw Error('Invalid block from the node (blob gas on a pq128 chain)');
    return {
      environment: {
        parentBlockId: fromHex(strong.extraData?.parentBlockId, 64),
        parentConsensusId: fromHex(strong.extraData?.parentConsensusId, 64),
        number,
        timestamp: quantity(header.timestamp),
        coinbase: fromHex(header.miner, 20),
        prevRandao: fromHex(header.mixHash, 32),
        gasLimit: quantity(header.gasLimit),
        baseFee: quantity(header.baseFeePerGas),
        blobBaseFee: excess === null ? 0n : 1n,
        chainId: BigInt(this.network.chainId),
        beaconRoot: header.parentBeaconBlockRoot === undefined || header.parentBeaconBlockRoot === null ? new Uint8Array(32) : fromHex(header.parentBeaconBlockRoot, 32),
      },
      txids: strong.txids.map((t) => fromHex(t, 64)),
    };
  }
}

const STRONG_ID = /^0x[0-9a-f]{128}$/;

/** Where a transaction is on the canonical chain. `blockId` and `index` name its block by strong
 * id and its position there, when the node reports them. */
export interface Inclusion {
  readonly block: bigint;
  readonly success: boolean;
  readonly blockId?: string;
  readonly index?: number;
}
interface StrongBlock {
  blockId?: unknown;
  number?: unknown;
  txids?: unknown[];
  extraData?: { parentBlockId?: unknown; parentConsensusId?: unknown } | null;
}
interface EthHeader {
  timestamp?: unknown;
  miner?: unknown;
  mixHash?: unknown;
  gasLimit?: unknown;
  baseFeePerGas?: unknown;
  excessBlobGas?: unknown;
  parentBeaconBlockRoot?: unknown;
}
