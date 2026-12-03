/** Builds a Qlyphs EVM transaction from a request and what the review window shows of it. */
import { checksumAddress, evmAddress } from '../../../packages/chain/src/evm/address.ts';
import {
  evmCodeHash,
  evmCreateAddress,
  evmSigningBytes,
  EVM_MAX_GAS,
  EVM_MIN_GAS,
} from '../../../packages/chain/src/evm/pq-tx.ts';
import type { EvmUnsignedTx } from '../../../packages/chain/src/evm/pq-tx.ts';
import { formatUnits } from '../../../packages/native/src/commands.ts';
import { fromHex, hex } from '../../../packages/native/src/codec.ts';
import {
  checkEvmChain,
  evmRpc,
  EVM_DECIMALS,
  EVM_SYMBOL,
  quantity,
  toQuantity,
} from './evm-network.ts';
import type { EvmNetwork } from './evm-network.ts';
import { decodeErc20Call } from './evm-calldata.ts';
import type { Erc20Call } from './evm-calldata.ts';
import type { EvmSendRequest } from './evm-request.ts';
import {
  EVM_BALANCE_ERROR,
  EVM_FEE_ERROR,
  EVM_FROM_ERROR,
  EVM_GAS_ERROR,
  EVM_NETWORK_ERROR,
} from './evm-copy.ts';

/** What the review shows, all as text; the wallet signs the transaction it was built from. */
export interface EvmReview {
  readonly network: string;
  readonly chainId: string;
  readonly domain: string;
  /** `transfer` moves QTH to an account without code, `call` runs a contract, `create` deploys one. */
  readonly kind: 'transfer' | 'call' | 'create';
  readonly from: string;
  /** EIP-55 address, or null for a contract creation. */
  readonly to: string | null;
  /** Wei, exact, and with its unit, e.g. `1.5 QTH`. */
  readonly value: string;
  readonly valueText: string;
  readonly nonce: string;
  readonly gasLimit: string;
  readonly maxFeePerGas: string;
  readonly maxPriorityFeePerGas: string;
  /** gas limit × max fee: the most the network can charge. */
  readonly maxFeeText: string;
  /** value + the most the network can charge. */
  readonly maxTotalText: string;
  /**
   * Calldata or init code in full, hex, its length in bytes and its keccak256 (to compare with a
   * build or with what a site displays). Read from the signed input, never from the site's text.
   */
  readonly data: string;
  readonly dataBytes: number;
  readonly dataHash: string;
  /** A call the wallet can name (ERC-20 transfer, approve, transferFrom); null for anything else. */
  readonly call: Erc20Call | null;
  /** A creation: the address the contract will have (CREATE rule, from the sender and nonce). */
  readonly contractAddress: string | null;
  /** The exact bytes ML-DSA-87 signs (0x51 || rlp(...)), hex. */
  readonly signingBytes: string;
}

/** A transaction ready for approval: the fields to sign, what the review shows of them. */
export interface EvmPrepared {
  readonly tx: EvmUnsignedTx;
  readonly review: EvmReview;
}

/** A gas price in gwei, or in wei when it is a small fraction of one (as on an idle devnet). */
const gwei = (wei: bigint) => (wei < 1_000_000n ? `${wei} wei` : `${formatUnits(wei, 9)} gwei`);
const qth = (wei: bigint) => `${formatUnits(wei, EVM_DECIMALS)} ${EVM_SYMBOL}`;
const fail = (message: string): never => {
  throw Error(message);
};

/**
 * Builds the transaction `request` asks for, from the account whose key is `publicKey`, on
 * `network`, reading the node itself: chain and genesis, nonce, fees, gas and balance. The nonce
 * is the node's pending count: the wallet signs no new transaction while one of its own is open
 * (evm-journal.ts), so that count already follows every transaction it may still send. Missing
 * fees and gas are the wallet's choice; given ones are kept if the network can carry them.
 * Refusals are fixed texts (evm-copy.ts).
 */
export async function prepareEvmTransaction(
  network: EvmNetwork,
  request: EvmSendRequest,
  publicKey: Uint8Array,
  fetcher: typeof fetch = fetch,
): Promise<EvmPrepared> {
  const from = evmAddress(publicKey);
  if (request.from !== from) fail(EVM_FROM_ERROR);
  const read = (method: string, params: unknown[] = []) => evmRpc(network, method, params, fetcher);
  let nonce: bigint, baseFee: bigint, tip: bigint, balance: bigint, code: string;
  try {
    await checkEvmChain(network, fetcher);
    const [pending, latest, priority, funds, toCode] = await Promise.all([
      read('eth_getTransactionCount', [from, 'pending']),
      read('eth_getBlockByNumber', ['latest', false]),
      read('eth_maxPriorityFeePerGas'),
      read('eth_getBalance', [from, 'pending']),
      request.to === null ? Promise.resolve('0x') : read('eth_getCode', [request.to, 'latest']),
    ]);
    nonce = quantity(pending);
    baseFee = quantity((latest as { baseFeePerGas?: unknown } | null)?.baseFeePerGas);
    tip = quantity(priority);
    balance = quantity(funds);
    code = typeof toCode === 'string' ? toCode : fail(EVM_NETWORK_ERROR);
  } catch {
    throw Error(EVM_NETWORK_ERROR);
  }
  const maxPriorityFeePerGas = request.maxPriorityFeePerGas ?? tip;
  // Room for the base fee to double before the transaction is included, as wallets usually leave.
  const maxFeePerGas = request.maxFeePerGas ?? 2n * baseFee + maxPriorityFeePerGas;
  if (maxFeePerGas < baseFee || maxPriorityFeePerGas > maxFeePerGas) fail(EVM_FEE_ERROR);
  // A plain transfer (no calldata, to an account without code) uses exactly the minimum: 21,000
  // plus the fixed authentication gas. Anything that runs code is estimated, with a margin.
  const plain = request.to !== null && request.data === '0x' && code === '0x';
  let gasLimit = request.gas ?? (plain ? EVM_MIN_GAS : undefined);
  if (gasLimit === undefined) {
    let estimate: bigint;
    try {
      estimate = quantity(
        await read('eth_estimateGas', [
          {
            from,
            ...(request.to ? { to: request.to } : {}),
            value: toQuantity(request.value),
            input: request.data,
          },
        ]),
      );
    } catch {
      throw Error(EVM_GAS_ERROR);
    }
    gasLimit = estimate + estimate / 5n;
    if (gasLimit > EVM_MAX_GAS) gasLimit = EVM_MAX_GAS;
  }
  if (gasLimit < EVM_MIN_GAS || gasLimit > EVM_MAX_GAS) fail(EVM_GAS_ERROR);
  const maxFee = gasLimit * maxFeePerGas;
  if (balance < request.value + maxFee) fail(EVM_BALANCE_ERROR);
  const tx: EvmUnsignedTx = Object.freeze({
    domain: network.domain,
    chainId: BigInt(network.chainId),
    nonce,
    maxPriorityFeePerGas,
    maxFeePerGas,
    gasLimit,
    to: request.to,
    value: request.value,
    input: fromHex(request.data),
    publicKey: publicKey.slice(),
  });
  const signingBytes = hex(evmSigningBytes(tx));
  return Object.freeze({
    tx,
    review: Object.freeze({
      network: network.name,
      chainId: String(network.chainId),
      domain: network.domain,
      kind: request.to === null ? 'create' : plain ? 'transfer' : 'call',
      from: checksumAddress(from),
      to: request.to && checksumAddress(request.to),
      value: request.value.toString(),
      valueText: qth(request.value),
      nonce: nonce.toString(),
      gasLimit: gasLimit.toString(),
      maxFeePerGas: gwei(maxFeePerGas),
      maxPriorityFeePerGas: gwei(maxPriorityFeePerGas),
      maxFeeText: qth(maxFee),
      maxTotalText: qth(request.value + maxFee),
      // Everything shown of the input comes from tx.input, the bytes inside signingBytes.
      data: hex(tx.input),
      dataBytes: tx.input.length,
      dataHash: evmCodeHash(tx.input),
      call: request.to === null ? null : decodeErc20Call(tx.input),
      contractAddress: request.to === null ? checksumAddress(evmCreateAddress(from, nonce)) : null,
      signingBytes,
    }),
  });
}
