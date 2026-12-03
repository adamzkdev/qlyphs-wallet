/** Checks what a site sends the EVM provider: transaction requests and the parameters of node reads. */
import { canonicalAddress } from '../../../packages/chain/src/evm/address.ts';
import {
  EVM_MAX_CALLDATA_BYTES,
  EVM_MAX_INITCODE_BYTES,
  EVM_READ_METHODS,
  EVM_TRANSACTION_FIELDS,
  EVM_TRANSACTION_TYPE,
} from '../../../packages/provider/src/evm.ts';
import { quantity } from './evm-network.ts';

/** A refusal of the site's parameters (EIP-1193 -32602), with a fixed text. */
export class EvmParamsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvmParamsError';
  }
}
function need(ok: unknown, message: string): asserts ok {
  if (!ok) throw new EvmParamsError(message);
}

/** A transaction as a site asked for it, before the wallet adds the nonce and any missing fees. */
export interface EvmSendRequest {
  readonly from: string;
  /** null: create a contract from `data`. */
  readonly to: string | null;
  readonly value: bigint;
  readonly data: string;
  readonly gas?: bigint;
  readonly maxFeePerGas?: bigint;
  readonly maxPriorityFeePerGas?: bigint;
}

const DATA = /^0x(?:[0-9a-fA-F]{2})*$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const TAGS = ['latest', 'pending', 'earliest', 'safe', 'finalized'];

function object(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  need(value !== null && typeof value === 'object' && !Array.isArray(value), 'Expected an object');
  const o = value as Record<string, unknown>;
  for (const key of Object.keys(o)) need(allowed.includes(key), `Unsupported field: ${key.slice(0, 32)}`);
  return o;
}
function list(params: unknown, min: number, max: number): unknown[] {
  need(Array.isArray(params) && params.length >= min && params.length <= max, 'Invalid parameters');
  return params as unknown[];
}
function address(value: unknown): string {
  try {
    return canonicalAddress(value);
  } catch {
    throw new EvmParamsError('Invalid address');
  }
}
function amount(value: unknown, name: string): bigint {
  try {
    return quantity(value);
  } catch {
    throw new EvmParamsError(`Invalid ${name}`);
  }
}
function data(value: unknown): string {
  need(typeof value === 'string' && DATA.test(value), 'Invalid data');
  return (value as string).toLowerCase();
}
function blockTag(value: unknown): string {
  if (typeof value === 'string' && TAGS.includes(value)) return value;
  amount(value, 'block');
  return value as string;
}

/**
 * The one transaction of an `eth_sendTransaction` request, canonical. Only the listed fields are
 * accepted: the wallet chooses the nonce, never signs an access list or a legacy gas price, and
 * names its own chain. A chain id or type the site names must be this network's.
 */
export function parseEvmSend(params: unknown, chainId: number): EvmSendRequest {
  const [first] = list(params, 1, 1);
  const o = object(first, EVM_TRANSACTION_FIELDS);
  need(Object.hasOwn(o, 'from'), 'Missing from');
  if (Object.hasOwn(o, 'chainId'))
    need(amount(o.chainId, 'chain id') === BigInt(chainId), 'Wrong chain id');
  if (Object.hasOwn(o, 'type')) need(o.type === EVM_TRANSACTION_TYPE, 'Unsupported transaction type');
  const input = Object.hasOwn(o, 'data') ? data(o.data) : Object.hasOwn(o, 'input') ? data(o.input) : '0x';
  if (Object.hasOwn(o, 'data') && Object.hasOwn(o, 'input'))
    need(data(o.input) === input, 'data and input differ');
  const to = o.to === undefined || o.to === null ? null : address(o.to);
  need(to !== null || input !== '0x', 'A contract creation needs its code');
  // Separate limits: init code by EIP-3860, calldata by what one request may carry.
  const inputBytes = (input.length - 2) / 2;
  if (to === null) need(inputBytes <= EVM_MAX_INITCODE_BYTES, 'Init code too large');
  else need(inputBytes <= EVM_MAX_CALLDATA_BYTES, 'Calldata too large');
  return Object.freeze({
    from: address(o.from),
    to,
    value: Object.hasOwn(o, 'value') ? amount(o.value, 'value') : 0n,
    data: input,
    ...(Object.hasOwn(o, 'gas') ? { gas: amount(o.gas, 'gas') } : {}),
    ...(Object.hasOwn(o, 'maxFeePerGas') ? { maxFeePerGas: amount(o.maxFeePerGas, 'max fee') } : {}),
    ...(Object.hasOwn(o, 'maxPriorityFeePerGas')
      ? { maxPriorityFeePerGas: amount(o.maxPriorityFeePerGas, 'priority fee') }
      : {}),
  });
}

const CALL_FIELDS = ['from', 'to', 'value', 'data', 'input', 'gas'];
function callObject(value: unknown): Record<string, string> {
  const o = object(value, CALL_FIELDS);
  const out: Record<string, string> = {};
  if (o.from !== undefined) out.from = address(o.from);
  if (o.to !== undefined && o.to !== null) out.to = address(o.to);
  if (o.value !== undefined) out.value = '0x' + amount(o.value, 'value').toString(16);
  if (o.gas !== undefined) out.gas = '0x' + amount(o.gas, 'gas').toString(16);
  const input = o.data ?? o.input;
  if (input !== undefined) out.input = data(input);
  return out;
}

export type EvmReadMethod = (typeof EVM_READ_METHODS)[number];
/**
 * The parameters of a node read, rebuilt from checked values only, so nothing a site sends reaches
 * the node unchecked. Block tags are the standard ones or a quantity.
 */
export function parseEvmRead(method: EvmReadMethod, params: unknown = []): unknown[] {
  switch (method) {
    case 'eth_blockNumber':
    case 'eth_gasPrice':
    case 'eth_maxPriorityFeePerGas':
    case 'qlyphs_networkIdentity':
      list(params, 0, 0);
      return [];
    case 'eth_getBalance':
    case 'eth_getTransactionCount':
    case 'eth_getCode': {
      const p = list(params, 1, 2);
      return [address(p[0]), p.length > 1 ? blockTag(p[1]) : 'latest'];
    }
    case 'eth_call': {
      const p = list(params, 1, 2);
      return [callObject(p[0]), p.length > 1 ? blockTag(p[1]) : 'latest'];
    }
    case 'eth_estimateGas': {
      const p = list(params, 1, 2);
      return p.length > 1 ? [callObject(p[0]), blockTag(p[1])] : [callObject(p[0])];
    }
    case 'eth_getTransactionByHash':
    case 'eth_getTransactionReceipt': {
      const [hash] = list(params, 1, 1);
      need(typeof hash === 'string' && HASH.test(hash), 'Invalid hash');
      return [(hash as string).toLowerCase()];
    }
    case 'eth_getBlockByNumber': {
      const p = list(params, 1, 2);
      need(p.length < 2 || typeof p[1] === 'boolean', 'Invalid parameters');
      return [blockTag(p[0]), p[1] === true];
    }
  }
}
