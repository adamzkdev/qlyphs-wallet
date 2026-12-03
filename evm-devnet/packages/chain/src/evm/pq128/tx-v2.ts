/** Qlyphs EVM transaction v2 (pq128): sender handle, signed sender identity, expected bindings. */
import { commit } from './commit.ts';
import { concat, toHex, u64 } from './bytes.ts';
import { intrinsicGas, MAX_GAS, MAX_INITCODE_BYTES } from './intrinsic-gas.ts';
import { ALG_ML_DSA_87, IDENTITY_BYTES } from './qkg1.ts';
import { rlpBytes, rlpInt, rlpList } from '../rlp.ts';

export { AUTH_GAS, BINDING_GAS, MAX_GAS, MAX_INITCODE_BYTES, TRANSFER_GAS } from './intrinsic-gas.ts';

// The key is not carried: the node reads it from the registry record at `sender` and requires that
// record's identity to equal the signed `sender_identity`, so a signature names the exact key it was
// made for. Each binding [handle, identity] makes the transaction invalid unless the record at that
// handle has exactly that identity when it runs: a payment to a handle is bound to its owner.

export const TX_TYPE = 0x51;
export const TX_VERSION = 2;
/** FIPS 204 context of transaction v2 signatures; no request can choose another. */
export const TX_CONTEXT = 'qlyphs/evm-tx/v2';
export const SIGNATURE_BYTES = 4627;
export const MAX_TX_BYTES = 128 * 1024;
export const MAX_INPUT_BYTES = 120 * 1024;
export const MAX_BINDINGS = 8;

const U64 = (1n << 64n) - 1n,
  U128 = (1n << 128n) - 1n,
  U256 = (1n << 256n) - 1n;

export interface Binding {
  readonly handle: Uint8Array;
  readonly identity: Uint8Array;
}

export interface TxV2 {
  readonly networkId: Uint8Array;
  readonly chainId: bigint;
  readonly sender: Uint8Array;
  readonly senderIdentity: Uint8Array;
  readonly nonce: bigint;
  readonly maxPriorityFeePerGas: bigint;
  readonly maxFeePerGas: bigint;
  readonly gasLimit: bigint;
  /** A 20-byte handle, or null for a creation: the field is then empty and `input` is the init
   * code. The chain assigns the new contract's handle when the creation runs (SPEC-pq128 9.1). */
  readonly to: Uint8Array | null;
  readonly value: bigint;
  /** Calldata, or the init code of a creation. */
  readonly input: Uint8Array;
  readonly bindings: readonly Binding[];
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** The structural rules the node applies before anything else, checked before anything is signed. */
export function checkTxV2(tx: TxV2): void {
  const int = (v: unknown, max: bigint, name: string) => {
    if (typeof v !== 'bigint' || v < 0n || v > max) throw Error(`invalid ${name}`);
  };
  const bytes = (v: unknown, n: number, name: string) => {
    if (!(v instanceof Uint8Array) || v.length !== n) throw Error(`invalid ${name}`);
  };
  bytes(tx.networkId, 64, 'network id');
  int(tx.chainId, U64, 'chain id');
  bytes(tx.sender, 20, 'sender');
  bytes(tx.senderIdentity, IDENTITY_BYTES, 'sender identity');
  int(tx.nonce, U64 - 1n, 'nonce');
  int(tx.maxPriorityFeePerGas, U128, 'priority fee');
  int(tx.maxFeePerGas, U128, 'max fee');
  if (tx.maxPriorityFeePerGas > tx.maxFeePerGas) throw Error('priority fee above max fee');
  int(tx.gasLimit, MAX_GAS, 'gas limit');
  if (tx.to !== null) bytes(tx.to, 20, 'recipient');
  int(tx.value, U256, 'value');
  if (!(tx.input instanceof Uint8Array) || tx.input.length > MAX_INPUT_BYTES) throw Error('invalid input');
  if (tx.to === null && tx.input.length > MAX_INITCODE_BYTES) throw Error('init code too large');
  if (!Array.isArray(tx.bindings) || tx.bindings.length > MAX_BINDINGS) throw Error('too many bindings');
  if (tx.gasLimit < intrinsicGas(tx.input, tx.to === null, tx.bindings.length)) throw Error('gas limit below the minimum');
  tx.bindings.forEach((b, i) => {
    bytes(b.handle, 20, 'binding handle');
    bytes(b.identity, IDENTITY_BYTES, 'binding identity');
    if (same(b.handle, tx.sender)) throw Error('a binding names the sender');
    if (tx.bindings.slice(0, i).some((o) => same(o.handle, b.handle))) throw Error('two bindings name one handle');
  });
  if (fieldsOf(tx).reduce((n, f) => n + f.length, 0) + SIGNATURE_BYTES + 16 > MAX_TX_BYTES)
    throw Error('transaction too large');
}

function fieldsOf(tx: TxV2): Uint8Array[] {
  return [
    rlpInt(BigInt(TX_VERSION)),
    rlpBytes(tx.networkId),
    rlpInt(tx.chainId),
    rlpInt(BigInt(ALG_ML_DSA_87)),
    rlpBytes(tx.sender),
    rlpBytes(tx.senderIdentity),
    rlpInt(tx.nonce),
    rlpInt(tx.maxPriorityFeePerGas),
    rlpInt(tx.maxFeePerGas),
    rlpInt(tx.gasLimit),
    // An empty `to` is the creation form (SPEC-pq128 7.1 field 10).
    rlpBytes(tx.to ?? new Uint8Array()),
    rlpInt(tx.value),
    rlpBytes(tx.input),
    rlpList([]),
    rlpList(tx.bindings.map((b) => rlpList([rlpBytes(b.handle), rlpBytes(b.identity)]))),
  ];
}

/** M = 0x51 || rlp(fields 0..14): exactly what ML-DSA-87 signs, with no pre-hash. */
export function txV2SigningBytes(tx: TxV2): Uint8Array {
  checkTxV2(tx);
  return concat([Uint8Array.of(TX_TYPE), rlpList(fieldsOf(tx))]);
}

/** The envelope 0x51 || rlp(fields 0..14, signature) that the node accepts. */
export function txV2Envelope(tx: TxV2, signature: Uint8Array): Uint8Array {
  checkTxV2(tx);
  if (!(signature instanceof Uint8Array) || signature.length !== SIGNATURE_BYTES) throw Error('invalid signature');
  return concat([Uint8Array.of(TX_TYPE), rlpList([...fieldsOf(tx), rlpBytes(signature)])]);
}

/** txid = H_{tx/v2}(envelope): the transaction's authoritative id. */
export const txV2Id = (envelope: Uint8Array): Uint8Array => commit('tx/v2', envelope);

/** The 32-byte Ethereum-facing hash, sender || u64 nonce || txid[0..4]. It is the node's lookup key
 * for `eth_*` methods; the wallet compares it with the node's answer and tracks by txid. */
export const txV2Alias = (sender: Uint8Array, nonce: bigint, txid: Uint8Array): string =>
  '0x' + toHex(concat([sender, u64(nonce), txid.slice(0, 4)]));
