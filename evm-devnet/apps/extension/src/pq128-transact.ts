/** Builds a transaction v2 call or contract creation from a request, with what its review shows. */
import { equal, fromHex, toHex } from '../../../packages/chain/src/evm/pq128/bytes.ts';
import { callParties, nameCall } from '../../../packages/chain/src/evm/pq128/calls.ts';
import type { NamedCall } from '../../../packages/chain/src/evm/pq128/calls.ts';
import { codeCommitment } from '../../../packages/chain/src/evm/pq128/creation.ts';
import { identityFingerprint } from '../../../packages/chain/src/evm/pq128/descriptor.ts';
import { BINDING_GAS, intrinsicGas, MAX_GAS, MAX_INITCODE_BYTES } from '../../../packages/chain/src/evm/pq128/intrinsic-gas.ts';
import {
  isAllocatorHandle, isCreditableKind, isPayableRegistryCall, isRegistry, KIND_BURN, KIND_CONTRACT, KIND_KEY,
  KIND_NONE, KIND_PRECOMPILE, KIND_SYSTEM, KIND_TOMBSTONE,
} from '../../../packages/chain/src/evm/pq128/registry.ts';
import type { RegistryRecord } from '../../../packages/chain/src/evm/pq128/registry.ts';
import { MAX_INPUT_BYTES, txV2SigningBytes } from '../../../packages/chain/src/evm/pq128/tx-v2.ts';
import type { Binding, TxV2 } from '../../../packages/chain/src/evm/pq128/tx-v2.ts';
import { evmCodeHash } from '../../../packages/chain/src/evm/pq-tx.ts';
import type { NodeReads, Pq128Chain } from './pq128-chain.ts';
import {
  PQ128_BALANCE_ERROR, PQ128_ESTIMATE_ERROR, PQ128_FEE_ERROR, PQ128_FROM_ERROR, PQ128_GAS_HIGH_ERROR,
  PQ128_GAS_LOW_ERROR, PQ128_INITCODE_EMPTY_ERROR, PQ128_INITCODE_SIZE_ERROR, PQ128_INPUT_SIZE_ERROR,
  PQ128_NO_RECORD_ERROR, PQ128_NOT_CREDITABLE_ERROR, PQ128_PARTY_NO_RECORD_ERROR, PQ128_REGISTRY_VALUE_ERROR,
  PQ128_TOMBSTONE_ERROR,
} from './pq128-copy.ts';

// The wallet builds every field itself. A requester (a site, a tool, the wallet's own form) names
// only the recipient, the value, the data and optionally gas and fee caps; the wallet reads the
// sender, the nonce, the recipient's registry record and the record of every account a named token
// call pays, takes from or lets spend from its checked node, and refuses before signing whatever
// the chain's own rules would refuse (SPEC-pq128 7.6, 8.2, 9.1).

/** A call or a creation as its requester named it. */
export interface TransactRequest {
  /** The sender the requester expects; a request naming another account than the selected one is
   * refused. */
  readonly from?: Uint8Array;
  /** Null: create a contract from `data`, the init code. */
  readonly to: Uint8Array | null;
  readonly value: bigint;
  readonly data: Uint8Array;
  readonly gas?: bigint;
  readonly maxFeePerGas?: bigint;
  readonly maxPriorityFeePerGas?: bigint;
}

/** An account's registry record as the review shows it: the recipient, or a party of a named call. */
export interface AccountReview {
  readonly handle: string;
  /** `key account`, `contract`, `deleted contract`, `system account`, `precompile`, `burn address`. */
  readonly kind: string;
  /** 64 bytes, hex: a key's identity, or a contract's creation event. */
  readonly identity: string;
  readonly fingerprint: string;
  /** Height the record was written at; `0` for a record of the genesis. */
  readonly registeredAt: string;
  /** Deployed code: its size and its commitment H_{code/v1}(code), or null without code fields. */
  readonly codeBytes: number | null;
  readonly codeCommitment: string | null;
  /** The transaction is valid only while this handle holds this identity. */
  readonly bound: boolean;
}

/** An account a named token call pays, takes from or lets spend. */
export interface PartyReview extends AccountReview {
  /** The name of the argument that names it: `token recipient`, `token sender`, `spender`. */
  readonly argument: string;
}

/** What the review shows, all as text; `signingBytes` are the bytes the key signs. */
export interface TransactReview {
  readonly network: string;
  readonly chainId: string;
  /** The 64-byte network id every v2 transaction signs, hex. */
  readonly networkId: string;
  /** `transfer` moves QTH to an account that runs no code, `call` runs code, `create` deploys. */
  readonly kind: 'transfer' | 'call' | 'create';
  readonly from: string;
  readonly fromFingerprint: string;
  readonly recipient: AccountReview | null;
  /** Wei, decimal. */
  readonly value: string;
  readonly nonce: string;
  readonly gasLimit: string;
  /** What the network charges before running anything: part of `gasLimit`. */
  readonly intrinsicGas: string;
  readonly maxFeePerGas: string;
  readonly maxPriorityFeePerGas: string;
  /** gas limit x max fee per gas: the most the network can charge, in wei. */
  readonly maxFee: string;
  /** Calldata or init code in full, hex, with its length and keccak256. */
  readonly data: string;
  readonly dataBytes: number;
  readonly dataKeccak: string;
  /** A creation: H_{code/v1}(init code), the form in which the contract's identity names it. */
  readonly initCodeCommitment: string | null;
  /** The call the calldata encodes, when the wallet knows the function; null: review it raw. */
  readonly call: NamedCall | null;
  /** The accounts `call` pays, takes from or lets spend, in argument order; empty without a named
   * token call. */
  readonly parties: readonly PartyReview[];
  readonly signingBytes: string;
}

export interface BuiltTransaction {
  readonly tx: TxV2;
  readonly review: TransactReview;
}

const KIND_NAMES: Readonly<Record<number, string>> = {
  [KIND_KEY]: 'key account',
  [KIND_CONTRACT]: 'contract',
  [KIND_SYSTEM]: 'system account',
  [KIND_PRECOMPILE]: 'precompile',
  [KIND_BURN]: 'burn address',
  [KIND_TOMBSTONE]: 'deleted contract',
};
const fail = (message: string): never => {
  throw Error(message);
};

/** The refusals that need only the request, and the recipient's record when there is one. */
function checkRequest(request: TransactRequest, record: RegistryRecord | null): void {
  if (request.to === null) {
    if (request.data.length === 0) fail(PQ128_INITCODE_EMPTY_ERROR);
    if (request.data.length > MAX_INITCODE_BYTES) fail(PQ128_INITCODE_SIZE_ERROR);
    // A creation's value is the new contract's endowment (SPEC-pq128 8.2 C4): no recipient rule.
    return;
  }
  if (request.data.length > MAX_INPUT_BYTES) fail(PQ128_INPUT_SIZE_ERROR);
  // No record: nothing was ever allocated here, so no code can run and nothing can be bound. A
  // tombstone runs no code either. The chain would include both as empty calls; the wallet has no
  // reason to sign one.
  if (!record || record.kind === KIND_NONE) fail(PQ128_NO_RECORD_ERROR);
  if (record!.kind === KIND_TOMBSTONE) fail(PQ128_TOMBSTONE_ERROR);
  if (request.value > 0n) {
    // Rule C1: value at top level needs a creditable recipient, or the registry called through one
    // of its paying functions.
    if (isRegistry(request.to)) {
      if (!isPayableRegistryCall(request.data)) fail(PQ128_REGISTRY_VALUE_ERROR);
    } else if (!isCreditableKind(record!.kind)) fail(PQ128_NOT_CREDITABLE_ERROR);
  }
}

const accountReview = (handle: Uint8Array, record: RegistryRecord, bound: boolean): AccountReview => {
  // A deleted contract has no deployed code: its record only keeps the commitment of what it was.
  const code = record.kind === KIND_TOMBSTONE ? null : record.code;
  return {
    handle: '0x' + toHex(handle),
    kind: KIND_NAMES[record.kind] ?? `record kind ${record.kind}`,
    identity: toHex(record.identity),
    fingerprint: identityFingerprint(record.identity),
    registeredAt: record.height.toString(),
    codeBytes: code?.size ?? null,
    codeCommitment: code ? toHex(code.commitment) : null,
    bound,
  };
};

interface Party {
  readonly argument: string;
  readonly handle: Uint8Array;
  readonly record: RegistryRecord;
}

/**
 * The records of the accounts `call` pays, takes from or lets spend. An address without a record is
 * refused: nothing can be bound there, and a handle that is not allocated on this branch may be
 * anyone's on another one. A handle is read once, so every binding to it carries one identity; the
 * recipient's own record serves a party that names the recipient again.
 */
async function readParties(node: NodeReads, to: Uint8Array, toRecord: RegistryRecord, call: NamedCall): Promise<Party[]> {
  const read = new Map<string, RegistryRecord>([[toHex(to), toRecord]]);
  const parties: Party[] = [];
  for (const argument of callParties(to, call)) {
    const handle = fromHex(argument.value, 20);
    const record = read.get(toHex(handle)) ?? (await node.record(handle));
    if (record.kind === KIND_NONE) fail(PQ128_PARTY_NO_RECORD_ERROR);
    read.set(toHex(handle), record);
    parties.push({ argument: argument.name, handle, record });
  }
  return parties;
}

/**
 * Builds the transaction `request` asks for from `sender`, reading `node`: the recipient's record,
 * the nonce, the fee market and the balance. A recipient that is an allocated handle is bound to
 * the identity its record shows now, so the signed transaction cannot run against another account
 * that a different branch of the chain put at the same handle. A named token call binds the same
 * way every account it pays, takes from or lets spend: a handle inside the calldata names an
 * account on one branch only, as the recipient's does. Missing fees and gas are the wallet's
 * choice; a given gas limit is kept and the bindings' gas added to it, since no requester knows of
 * them. Refusals are fixed texts (pq128-copy.ts).
 */
export async function buildTransaction(
  chain: Pq128Chain,
  node: NodeReads,
  sender: { readonly handle: Uint8Array; readonly identity: Uint8Array },
  request: TransactRequest,
): Promise<BuiltTransaction> {
  if (request.from && !equal(request.from, sender.handle)) fail(PQ128_FROM_ERROR);
  const create = request.to === null;
  const record = create ? null : await node.record(request.to!);
  checkRequest(request, record);
  const call = create || request.data.length === 0 ? null : nameCall(request.to!, request.data);
  const parties = call ? await readParties(node, request.to!, record!, call) : [];
  const bindings: Binding[] = [];
  // Reserved addresses are fixed at genesis, the same on every branch, and a binding cannot name
  // the sender (SPEC-pq128 7.1): neither is bound. A handle named twice is bound once.
  const bind = (handle: Uint8Array, identity: Uint8Array): boolean => {
    if (!isAllocatorHandle(handle) || equal(handle, sender.handle)) return false;
    if (!bindings.some((b) => equal(b.handle, handle))) bindings.push({ handle, identity });
    return true;
  };
  const recipient = create ? null : accountReview(request.to!, record!, bind(request.to!, record!.identity));
  const partyReviews = parties.map((p) => ({
    ...accountReview(p.handle, p.record, bind(p.handle, p.record.identity)),
    argument: p.argument,
  }));
  const [nonce, market, balance] = await Promise.all([node.nonce(sender.handle), node.market(), node.balance(sender.handle)]);
  const maxPriorityFeePerGas = request.maxPriorityFeePerGas ?? market.tip;
  // Room for the base fee to double before inclusion, as wallets usually leave.
  const maxFeePerGas = request.maxFeePerGas ?? 2n * market.baseFee + maxPriorityFeePerGas;
  if (maxFeePerGas < market.baseFee || maxPriorityFeePerGas > maxFeePerGas) fail(PQ128_FEE_ERROR);
  const intrinsic = intrinsicGas(request.data, create, bindings.length);
  const bindingGas = BINDING_GAS * BigInt(bindings.length);
  // No code runs for value moved to a key account or the burn address: exactly the intrinsic gas.
  const plain = !create && request.data.length === 0 && (record!.kind === KIND_KEY || record!.kind === KIND_BURN);
  const ceiling = market.blockGasLimit < MAX_GAS ? market.blockGasLimit : MAX_GAS;
  let gasLimit: bigint;
  if (request.gas !== undefined) gasLimit = request.gas + bindingGas;
  else if (plain) gasLimit = intrinsic;
  else {
    let estimate: bigint;
    try {
      estimate = await node.estimateGas(sender.handle, create ? null : '0x' + toHex(request.to!), request.value, request.data);
    } catch {
      throw Error(PQ128_ESTIMATE_ERROR);
    }
    const needed = estimate + bindingGas > intrinsic ? estimate + bindingGas : intrinsic;
    gasLimit = needed + needed / 5n;
    if (gasLimit > ceiling) gasLimit = ceiling;
  }
  if (gasLimit < intrinsic) fail(PQ128_GAS_LOW_ERROR);
  if (gasLimit > ceiling) fail(PQ128_GAS_HIGH_ERROR);
  const maxFee = gasLimit * maxFeePerGas;
  if (balance < request.value + maxFee) fail(PQ128_BALANCE_ERROR);
  const tx: TxV2 = {
    networkId: chain.networkId,
    chainId: BigInt(chain.network.chainId),
    sender: sender.handle,
    senderIdentity: sender.identity,
    nonce,
    maxPriorityFeePerGas,
    maxFeePerGas,
    gasLimit,
    to: request.to,
    value: request.value,
    input: request.data,
    bindings,
  };
  const review: TransactReview = {
    network: chain.network.name,
    chainId: String(chain.network.chainId),
    networkId: toHex(chain.networkId),
    kind: create ? 'create' : plain ? 'transfer' : 'call',
    from: '0x' + toHex(sender.handle),
    fromFingerprint: identityFingerprint(sender.identity),
    recipient,
    value: request.value.toString(),
    nonce: nonce.toString(),
    gasLimit: gasLimit.toString(),
    intrinsicGas: intrinsic.toString(),
    maxFeePerGas: maxFeePerGas.toString(),
    maxPriorityFeePerGas: maxPriorityFeePerGas.toString(),
    maxFee: maxFee.toString(),
    // Everything shown of the input comes from tx.input, the bytes inside signingBytes: `call` and
    // `parties` were read from request.data, which is tx.input.
    data: toHex(tx.input),
    dataBytes: tx.input.length,
    dataKeccak: evmCodeHash(tx.input),
    initCodeCommitment: create ? toHex(codeCommitment(tx.input)) : null,
    call,
    parties: partyReviews,
    signingBytes: toHex(txV2SigningBytes(tx)),
  };
  return { tx, review };
}
