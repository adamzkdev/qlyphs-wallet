/** The Qlyphs EVM network a development build signs for, and the wallet's own reads of its node. */

/** Compiled in by build.mjs for the fixed development build only; absent from every other build. */
declare const QLYPHS_EVM: EvmNetwork | null | undefined;

declare const QLYPHS_HOSTED_EVM: boolean | undefined;
export const HOSTED_EVM = typeof QLYPHS_HOSTED_EVM !== 'undefined' && QLYPHS_HOSTED_EVM;

export interface EvmNetwork {
  /** What the wallet calls it, e.g. `Qlyphs EVM devnet`. */
  readonly name: string;
  readonly chainId: number;
  /** The domain every transaction signs; a network reset gets a new one. */
  readonly domain: string;
  /** Hash of block 0: the node must answer with this chain before anything is signed for it. */
  readonly genesis: string;
  /** The wallet's node. Sites never choose it. */
  readonly rpc: string;
  /** Blocks on top of a transaction's block (its own included) before the wallet calls it confirmed. */
  readonly confirmations: number;
  /**
   * Depth at which the wallet stops following a confirmed transaction and drops its signed bytes.
   * On a proof-of-work network a confirmation is probabilistic, so the wallet keeps checking a
   * confirmed transaction until this depth and reopens it if a reorganization removes its block.
   * Absent: the same as `confirmations`.
   */
  readonly followDepth?: number;
  /** Present on a proof-of-work network: the rules its node must report, and its block subsidy. */
  readonly proofOfWork?: ProofOfWork;
  /** Present on a pq128 network (SPEC-pq128): see pq128-chain.ts. */
  readonly pq128?: { readonly networkId: string; readonly depth: number; readonly sponsor?: string };
}
export interface ProofOfWork {
  /** EVM rule set, e.g. `osaka/no-ec-precompiles/v1`; the node reports it in its identity. */
  readonly evmRules: string;
  /** M: block h's subsidy is paid by block h + M and spendable from block h + M + 1. */
  readonly subsidyMaturity: number;
  /** The subsidy each block earns for its reward address, in gwei. */
  readonly subsidyGwei: number;
}
/** The native token: QTH, 18 decimals. */
export const EVM_SYMBOL = 'QTH';
export const EVM_DECIMALS = 18;

export const EVM_NETWORK: EvmNetwork | null =
  typeof QLYPHS_EVM === 'object' && QLYPHS_EVM !== null
    ? Object.freeze({ ...QLYPHS_EVM, ...(QLYPHS_EVM.pq128 ? { pq128: Object.freeze({ ...QLYPHS_EVM.pq128 }) } : {}) })
    : null;
/** Whether this build serves the Qlyphs EVM network at all. */
export const EVM_ENABLED = EVM_NETWORK !== null;

export const EVM_RPC_TIMEOUT_MS = 8000;
/** A node answer larger than this is refused unread: no read the wallet makes needs more. */
const MAX_RESPONSE_BYTES = 1 << 20;

/** The node answered with a JSON-RPC error: a definite answer, unlike a timeout. */
export class EvmRpcError extends Error {
  readonly code: number;
  readonly data?: string;
  constructor(code: number, message: string, data?: string) {
    super(message);
    this.name = 'EvmRpcError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

let nextId = 1;
/**
 * One JSON-RPC call to the network's node, bounded in time (the signal also bounds reading the
 * body) and in size. A JSON-RPC error is an `EvmRpcError`; anything else (no answer, a malformed
 * one) is a plain error, which a caller sending a transaction must treat as an unknown outcome.
 */
export async function evmRpc(
  network: Pick<EvmNetwork, 'rpc'>,
  method: string,
  params: readonly unknown[] = [],
  fetcher: typeof fetch = fetch,
  timeoutMs = EVM_RPC_TIMEOUT_MS,
): Promise<unknown> {
  const response = await fetcher(network.rpc, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  });
  if (!response.ok) throw Error('EVM node request failed');
  const text = await response.text();
  if (text.length > MAX_RESPONSE_BYTES) throw Error('EVM node answer too large');
  const body = JSON.parse(text) as { result?: unknown; error?: { code?: unknown; data?: unknown } };
  if (body === null || typeof body !== 'object') throw Error('Invalid EVM node answer');
  if (body.error) {
    const code = Number.isSafeInteger(body.error.code) ? (body.error.code as number) : -32603;
    const data =
      typeof body.error.data === 'string' && /^0x[0-9a-fA-F]{0,2048}$/.test(body.error.data)
        ? body.error.data
        : undefined;
    // The node's own words are never shown or passed on: only its code and revert data.
    throw new EvmRpcError(code, 'The network refused the request', data);
  }
  if (!Object.hasOwn(body, 'result')) throw Error('Invalid EVM node answer');
  return body.result;
}

/** A canonical JSON-RPC quantity: 0x, then hex without leading zeros. */
export function quantity(value: unknown): bigint {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(value))
    throw Error('Invalid quantity');
  return BigInt(value);
}
export const toQuantity = (n: bigint): string => '0x' + n.toString(16);

/**
 * Checks the node is the network this build signs for: chain id, block 0, and the identity the node
 * reports for itself (`qlyphs_networkIdentity`: chain id, domain, genesis hash). Chain id and block 0
 * alone cannot tell apart two networks that differ only in their domain: those share a genesis
 * hash. The expected values come from this build's network definition, never from the node; the
 * node's answer can only fail to match them. A node that does not report its identity is refused.
 */
export async function checkEvmChain(network: EvmNetwork, fetcher: typeof fetch = fetch): Promise<void> {
  const [chainId, genesis, identity] = await Promise.all([
    evmRpc(network, 'eth_chainId', [], fetcher),
    evmRpc(network, 'eth_getBlockByNumber', ['0x0', false], fetcher),
    evmRpc(network, 'qlyphs_networkIdentity', [], fetcher),
  ]);
  if (quantity(chainId) !== BigInt(network.chainId)) throw Error('EVM network mismatch');
  const hash = (genesis as { hash?: unknown } | null)?.hash;
  if (typeof hash !== 'string' || hash.toLowerCase() !== network.genesis)
    throw Error('EVM network mismatch');
  if (!sameIdentity(identity, network)) throw Error('EVM network mismatch');
}

/** The node's `qlyphs_networkIdentity` answer names exactly this network. On a proof-of-work
 * network that includes its EVM rule set and subsidy maturity: a node running other rules would
 * show balances and confirmations the wallet cannot interpret. */
export function sameIdentity(
  identity: unknown,
  network: Pick<EvmNetwork, 'chainId' | 'domain' | 'genesis' | 'proofOfWork'>,
): boolean {
  if (identity === null || typeof identity !== 'object') return false;
  const id = identity as {
    version?: unknown;
    chainId?: unknown;
    domain?: unknown;
    genesisHash?: unknown;
    evmRules?: unknown;
    subsidyMaturity?: unknown;
  };
  const pow = network.proofOfWork;
  return (
    id.version === 1 &&
    id.chainId === network.chainId &&
    typeof id.domain === 'string' &&
    id.domain.toLowerCase() === domainHex(network.domain) &&
    typeof id.genesisHash === 'string' &&
    id.genesisHash.toLowerCase() === network.genesis &&
    (pow === undefined || (id.evmRules === pow.evmRules && id.subsidyMaturity === pow.subsidyMaturity))
  );
}
const domainHex = (domain: string): string =>
  '0x' + Array.from(new TextEncoder().encode(domain), (b) => b.toString(16).padStart(2, '0')).join('');
