/** The Qlyphs EVM provider contract: the EIP-1193 methods a wallet serves, refuses, and its error codes. */
import type { PublicErrorCode } from './index.ts';

// Development builds only for now: a wallet installs the EVM provider (`window.qlyphsEvm`) only where
// it serves these methods, on its one compiled Qlyphs EVM network.

/** Methods that need no connection: the network the wallet signs for. */
export const EVM_CHAIN_METHODS = ['eth_chainId', 'net_version', 'wallet_switchEthereumChain'] as const;
/** Methods about the site's permission and the account it may see. */
export const EVM_ACCOUNT_METHODS = ['eth_accounts', 'eth_requestAccounts'] as const;
/** The one signing method: a transaction the wallet builds, reviews and sends itself. */
export const EVM_SEND_METHODS = ['eth_sendTransaction'] as const;
/**
 * Reads the wallet forwards to its own node for a connected site, with checked parameters. Nothing
 * here signs or sends.
 */
export const EVM_READ_METHODS = [
  'eth_blockNumber',
  'eth_getBalance',
  'eth_call',
  'eth_estimateGas',
  'eth_getTransactionCount',
  'eth_getTransactionByHash',
  'eth_getTransactionReceipt',
  'eth_getBlockByNumber',
  'eth_getCode',
  'eth_gasPrice',
  'eth_maxPriorityFeePerGas',
  /** The node's own account of its network (chain id, domain, genesis hash): lets a tool check it
   * talks to the same network as the wallet. A mismatch detector, not a trust anchor. */
  'qlyphs_networkIdentity',
] as const;
/**
 * Methods refused by name, never reinterpreted: a message or typed-data signature from this key
 * would be one more thing a site could ask it to sign, and a raw transaction would skip the review.
 */
export const EVM_REFUSED_METHODS = [
  'eth_sign',
  'personal_sign',
  'eth_signTypedData',
  'eth_signTypedData_v1',
  'eth_signTypedData_v3',
  'eth_signTypedData_v4',
  'eth_signTransaction',
  'eth_sendRawTransaction',
] as const;
export const EVM_METHODS: readonly string[] = Object.freeze([
  ...EVM_CHAIN_METHODS,
  ...EVM_ACCOUNT_METHODS,
  ...EVM_SEND_METHODS,
  ...EVM_READ_METHODS,
]);
export const EVM_EVENTS = ['connect', 'disconnect', 'accountsChanged', 'chainChanged'] as const;
export type EvmEvent = (typeof EVM_EVENTS)[number];

/** EIP-1193 provider errors and the JSON-RPC codes a dapp also expects. */
export const EVM_ERROR = Object.freeze({
  USER_REJECTED: 4001,
  UNAUTHORIZED: 4100,
  UNSUPPORTED_METHOD: 4200,
  DISCONNECTED: 4900,
  CHAIN_DISCONNECTED: 4901,
  /** MetaMask's code for a chain the wallet does not know (`wallet_switchEthereumChain`). */
  UNRECOGNIZED_CHAIN: 4902,
  RESOURCE_UNAVAILABLE: -32002,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
});

/** The EIP-1193 code of a wallet refusal. */
export function evmErrorCode(code: PublicErrorCode | string | undefined): number {
  switch (code) {
    case 'USER_REJECTED':
      return EVM_ERROR.USER_REJECTED;
    case 'UNAUTHORIZED':
      return EVM_ERROR.UNAUTHORIZED;
    case 'UNSUPPORTED_METHOD':
      return EVM_ERROR.UNSUPPORTED_METHOD;
    case 'DISCONNECTED':
    case 'CONTEXT_CHANGED':
      return EVM_ERROR.DISCONNECTED;
    case 'NETWORK_MISMATCH':
      return EVM_ERROR.CHAIN_DISCONNECTED;
    case 'BUSY':
      return EVM_ERROR.RESOURCE_UNAVAILABLE;
    case 'INVALID_REQUEST':
      return EVM_ERROR.INVALID_PARAMS;
    default:
      return EVM_ERROR.INTERNAL;
  }
}

/** An EIP-1193 `ProviderRpcError`. `data` carries the wallet's code and, for a send, its outcome. */
export class EvmProviderError extends Error {
  readonly code: number;
  readonly data?: { readonly qlyphs?: string; readonly outcome?: 'not-submitted' | 'unknown' };
  constructor(code: number, message: string, data?: EvmProviderError['data']) {
    super(message);
    this.name = 'EvmProviderError';
    this.code = code;
    if (data) this.data = Object.freeze({ ...data });
  }
}

/** The fields a site may put in an `eth_sendTransaction` request; anything else is refused. The
 * wallet always chooses the nonce, and never signs an access list or a legacy gas price. */
export const EVM_TRANSACTION_FIELDS = [
  'from',
  'to',
  'value',
  'data',
  'input',
  'gas',
  'maxFeePerGas',
  'maxPriorityFeePerGas',
  'chainId',
  'type',
] as const;
/** The transaction type of every Qlyphs EVM transaction. */
export const EVM_TRANSACTION_TYPE = '0x51';
/** The largest request a page may send, JSON-encoded, other than a transaction. */
export const EVM_REQUEST_BYTES = 8192;
/**
 * The largest `eth_sendTransaction` request, JSON-encoded: room for init code at the EIP-3860 limit,
 * written in hex. Pages have one such request outstanding at a time, and the wallet one EVM review.
 */
export const EVM_SEND_REQUEST_BYTES = 131_072;
/** Init code of a contract creation (EIP-3860). The deployed code's own limit (EIP-170, 24,576
 * bytes) is the network's: a creation above it fails when the wallet estimates its gas. */
export const EVM_MAX_INITCODE_BYTES = 49_152;
/** Calldata of a call: what the send request limit leaves room for, in round KiB. */
export const EVM_MAX_CALLDATA_BYTES = 61_440;

/** The size limit of one page request: the larger one only for an EVM transaction request. */
export function evmPageRequestBytes(request: unknown): number {
  const r = request as { method?: unknown; params?: { method?: unknown } | null } | null;
  return r !== null && typeof r === 'object' && r.method === 'evmRequest' &&
    r.params !== null && typeof r.params === 'object' && r.params.method === 'eth_sendTransaction'
    ? EVM_SEND_REQUEST_BYTES
    : EVM_REQUEST_BYTES;
}
