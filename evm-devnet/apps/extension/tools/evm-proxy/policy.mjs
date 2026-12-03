/** What the Qlyphs EVM signer proxy does with each JSON-RPC method, and how it rewrites a send. */

// The proxy holds no key. A method either goes to the developer's node unchanged (reads), to the
// wallet through its page provider (account and transaction methods), or is refused by name.

/** Reads forwarded to the node as they are: none of them signs, sends or changes node state. */
export const NODE_METHODS = Object.freeze([
  'eth_chainId',
  'net_version',
  'web3_clientVersion',
  'eth_syncing',
  'eth_blockNumber',
  'eth_getBalance',
  'eth_getCode',
  'eth_getStorageAt',
  'eth_getTransactionCount',
  'eth_call',
  'eth_estimateGas',
  'eth_createAccessList',
  'eth_gasPrice',
  'eth_maxPriorityFeePerGas',
  'eth_feeHistory',
  'eth_getBlockByNumber',
  'eth_getBlockByHash',
  'eth_getBlockReceipts',
  'eth_getBlockTransactionCountByNumber',
  'eth_getBlockTransactionCountByHash',
  'eth_getTransactionByHash',
  'eth_getTransactionByBlockNumberAndIndex',
  'eth_getTransactionByBlockHashAndIndex',
  'eth_getTransactionReceipt',
  'eth_getLogs',
  'eth_getProof',
  'debug_getRawTransaction',
  'qlyphs_networkIdentity',
]);

/** Answered by the wallet: the connected account, and transactions it builds, reviews and signs. */
export const WALLET_METHODS = Object.freeze(['eth_accounts', 'eth_requestAccounts', 'eth_sendTransaction']);

/**
 * Refused by name. A message or typed-data signature would be one more thing a tool could ask the
 * key to sign; a raw transaction (an ECDSA one included) would skip the wallet's review; a node-side
 * signer or account import has no key to use.
 */
export const REFUSED_METHODS = Object.freeze([
  'eth_sign',
  'personal_sign',
  'eth_signTypedData',
  'eth_signTypedData_v1',
  'eth_signTypedData_v3',
  'eth_signTypedData_v4',
  'eth_signTransaction',
  'eth_sendRawTransaction',
  'personal_sendTransaction',
  'personal_unlockAccount',
  'personal_importRawKey',
  'wallet_addEthereumChain',
  'wallet_switchEthereumChain',
]);

/** JSON-RPC and EIP-1193 codes the proxy answers with. */
export const CODE = Object.freeze({
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  USER_REJECTED: 4001,
  UNAUTHORIZED: 4100,
  UNSUPPORTED_METHOD: 4200,
  DISCONNECTED: 4900,
});

/** @returns {'node' | 'wallet' | 'refused' | 'unknown'} */
export function route(method) {
  if (typeof method !== 'string') return 'unknown';
  if (NODE_METHODS.includes(method)) return 'node';
  if (WALLET_METHODS.includes(method)) return 'wallet';
  if (REFUSED_METHODS.includes(method)) return 'refused';
  return 'unknown';
}

export class RpcRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RpcRefusal';
    this.code = code;
  }
}
const refuse = (message) => {
  throw new RpcRefusal(CODE.INVALID_PARAMS, message);
};

const QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/;
const EIP1559 = ['0x2', '0x02'];

/**
 * The transaction a tool asked for, in the shape the wallet's provider accepts. Foundry fills in a
 * nonce, fees, a type 0x2 and sometimes both `data` and `input`; the wallet chooses the nonce and the
 * fees itself (and shows them in its review), so those are dropped. The gas limit is kept: it comes
 * from the node's estimate, which already includes the fixed authentication gas. A legacy gas
 * price, an access list, blob or authorization fields, or another transaction type is refused,
 * never silently turned into a 0x51 transaction with different terms.
 */
export function walletTransaction(params, chainId) {
  if (!Array.isArray(params) || params.length !== 1) refuse('Expected one transaction object');
  const tx = params[0];
  if (tx === null || typeof tx !== 'object' || Array.isArray(tx)) refuse('Expected one transaction object');
  const allowed = ['from', 'to', 'value', 'data', 'input', 'gas', 'nonce', 'chainId', 'type', 'maxFeePerGas', 'maxPriorityFeePerGas', 'accessList'];
  for (const key of Object.keys(tx)) if (!allowed.includes(key)) refuse(`Unsupported transaction field: ${String(key).slice(0, 32)}`);
  if (tx.type !== undefined && !EIP1559.includes(tx.type) && tx.type !== '0x51')
    refuse('Only 0x51 transactions exist on this network; legacy, 0x1, 0x3 and 0x4 transactions are refused');
  if (tx.accessList !== undefined && !(Array.isArray(tx.accessList) && tx.accessList.length === 0))
    refuse('Access lists are not signed by this wallet');
  if (tx.chainId !== undefined && (typeof tx.chainId !== 'string' || !QUANTITY.test(tx.chainId) || BigInt(tx.chainId) !== BigInt(chainId)))
    refuse('Wrong chain id');
  for (const key of ['value', 'gas', 'nonce'])
    if (tx[key] !== undefined && (typeof tx[key] !== 'string' || !QUANTITY.test(tx[key]))) refuse(`Invalid ${key}`);
  if (tx.data !== undefined && tx.input !== undefined && String(tx.data).toLowerCase() !== String(tx.input).toLowerCase())
    refuse('data and input differ');
  const input = tx.input ?? tx.data;
  const out = { from: tx.from };
  if (tx.to !== undefined && tx.to !== null) out.to = tx.to;
  if (tx.value !== undefined && BigInt(tx.value) !== 0n) out.value = tx.value;
  if (input !== undefined && input !== '0x') out.data = input;
  if (tx.gas !== undefined) out.gas = tx.gas;
  return out;
}
