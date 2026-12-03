/** Qlyphs EVM transactions, format v0: type 0x51 signed with pure ML-DSA-87, byte for byte. */
import { keccak_256 } from '@noble/hashes/sha3.js';
import { canonicalAddress, EVM_ALG_ML_DSA_87, EVM_PUBLIC_KEY_BYTES } from './address.ts';
import { passesPublicKeyAllowedV2 } from './public-key-allowed.ts';
import { concatBytes as concat, rlpBytes, rlpInt, rlpList } from './rlp.ts';

// The node decodes exactly this layout and re-encodes it to check canonical RLP, so every field here
// must come out in its one minimal encoding.

export const EVM_TX_TYPE = 0x51;
export const EVM_TX_VERSION = 1;
/** The FIPS 204 context of a transaction signature; the same on every Qlyphs EVM network. */
export const EVM_TX_CONTEXT = 'qlyphs/evm-tx/v1';
export const EVM_SIGNATURE_BYTES = 4627;
/** The largest encoded transaction a node accepts, signature included. */
export const EVM_MAX_TX_BYTES = 131_072;
/** Gas every transaction pays for carrying and verifying its key and signature. */
export const EVM_AUTH_GAS = 124_704n;
/** The least gas a transaction may name: a plain transfer uses exactly this. */
export const EVM_MIN_GAS = 21_000n + EVM_AUTH_GAS;
/** Osaka's per-transaction gas cap. */
export const EVM_MAX_GAS = 1n << 24n;

const U64 = (1n << 64n) - 1n,
  U128 = (1n << 128n) - 1n,
  U256 = (1n << 256n) - 1n;

/** Every signed field but the access list, which this wallet always leaves empty. */
export interface EvmUnsignedTx {
  /** The network's domain string, e.g. `qlyphs:devnet:0`. */
  readonly domain: string;
  readonly chainId: bigint;
  readonly nonce: bigint;
  readonly maxPriorityFeePerGas: bigint;
  readonly maxFeePerGas: bigint;
  readonly gasLimit: bigint;
  /** Lowercase 0x address, or null for a contract creation. */
  readonly to: string | null;
  readonly value: bigint;
  readonly input: Uint8Array;
  readonly publicKey: Uint8Array;
}

const addressBytes = (a: string): Uint8Array =>
  Uint8Array.from(canonicalAddress(a).slice(2).match(/../g)!, (x) => parseInt(x, 16));

/** Refuses a transaction the node would refuse for its structure, before anything is signed. */
export function checkEvmTx(tx: EvmUnsignedTx): void {
  const int = (v: unknown, max: bigint, name: string) => {
    if (typeof v !== 'bigint' || v < 0n || v > max) throw Error(`invalid ${name}`);
  };
  if (typeof tx.domain !== 'string') throw Error('invalid domain');
  const domain = new TextEncoder().encode(tx.domain).length;
  if (domain < 1 || domain > 32) throw Error('invalid domain');
  int(tx.chainId, U64, 'chain id');
  // EIP-2681: the last nonce can never be used.
  int(tx.nonce, U64 - 1n, 'nonce');
  int(tx.maxPriorityFeePerGas, U128, 'priority fee');
  int(tx.maxFeePerGas, U128, 'max fee');
  if (tx.maxPriorityFeePerGas > tx.maxFeePerGas) throw Error('priority fee above max fee');
  int(tx.gasLimit, EVM_MAX_GAS, 'gas limit');
  if (tx.gasLimit < EVM_MIN_GAS) throw Error('gas limit below the minimum');
  int(tx.value, U256, 'value');
  if (tx.to !== null) canonicalAddress(tx.to);
  if (!(tx.input instanceof Uint8Array)) throw Error('invalid input');
  if (!(tx.publicKey instanceof Uint8Array) || tx.publicKey.length !== EVM_PUBLIC_KEY_BYTES)
    throw Error('invalid public key');
  // The network refuses keys anyone can sign for (public-key-allowed.ts): nothing is signed for one.
  if (!passesPublicKeyAllowedV2(tx.publicKey)) throw Error('public key excluded by PublicKeyAllowedV2');
  // The signature adds a fixed 4,627 bytes plus a 3-byte prefix and a few for the outer list.
  if (evmSigningBytes(tx, false).length + EVM_SIGNATURE_BYTES + 8 > EVM_MAX_TX_BYTES)
    throw Error('transaction too large');
}

function fields(tx: EvmUnsignedTx): Uint8Array[] {
  return [
    rlpInt(BigInt(EVM_TX_VERSION)),
    rlpBytes(new TextEncoder().encode(tx.domain)),
    rlpInt(tx.chainId),
    rlpInt(BigInt(EVM_ALG_ML_DSA_87)),
    rlpInt(tx.nonce),
    rlpInt(tx.maxPriorityFeePerGas),
    rlpInt(tx.maxFeePerGas),
    rlpInt(tx.gasLimit),
    rlpBytes(tx.to === null ? new Uint8Array() : addressBytes(tx.to)),
    rlpInt(tx.value),
    rlpBytes(tx.input),
    rlpList([]),
    rlpBytes(tx.publicKey),
  ];
}

/** M = 0x51 || rlp(the thirteen unsigned fields): exactly what ML-DSA-87 signs, with no pre-hash. */
export function evmSigningBytes(tx: EvmUnsignedTx, check = true): Uint8Array {
  if (check) checkEvmTx(tx);
  return concat([Uint8Array.of(EVM_TX_TYPE), rlpList(fields(tx))]);
}

/** The signed transaction as `eth_sendRawTransaction` takes it: 0x51 || rlp(fields, signature). */
export function evmEnvelope(tx: EvmUnsignedTx, signature: Uint8Array): Uint8Array {
  checkEvmTx(tx);
  if (!(signature instanceof Uint8Array) || signature.length !== EVM_SIGNATURE_BYTES)
    throw Error('invalid signature');
  return concat([Uint8Array.of(EVM_TX_TYPE), rlpList([...fields(tx), rlpBytes(signature)])]);
}

/** The transaction hash: keccak256 of the whole envelope, so it commits to every signed byte. */
export const evmTxHash = (envelope: Uint8Array): string =>
  '0x' + Array.from(keccak_256(envelope), (x) => x.toString(16).padStart(2, '0')).join('');

/** keccak256 of contract code (init or runtime), hex: what a developer compares with a build. */
export const evmCodeHash = (code: Uint8Array): string =>
  '0x' + Array.from(keccak_256(code), (b) => b.toString(16).padStart(2, '0')).join('');

/** The address a contract creation from `from` with `nonce` deploys to: the last 20 bytes of
 * keccak256(rlp([from, nonce])), the CREATE rule, unchanged on Qlyphs EVM networks. */
export function evmCreateAddress(from: string, nonce: bigint): string {
  if (typeof nonce !== 'bigint' || nonce < 0n || nonce >= U64) throw Error('invalid nonce');
  const hash = keccak_256(rlpList([rlpBytes(addressBytes(from)), rlpInt(nonce)]));
  return '0x' + Array.from(hash.subarray(12), (b) => b.toString(16).padStart(2, '0')).join('');
}
