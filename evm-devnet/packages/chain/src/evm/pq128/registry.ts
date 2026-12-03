/** Calls to the pq128 registry (handle 0x…0a51): ABI encoding of the functions the wallet uses. */
import { selector } from './abi.ts';
import { concat, equal, fromHex, readUint, toHex, u64 } from './bytes.ts';
import { IDENTITY_BYTES } from './qkg1.ts';

export const REGISTRY = '0x' + '00'.repeat(18) + '0a51';
export const REGISTRY_BYTES = fromHex(REGISTRY, 20);

/** Record kinds (SPEC-pq128 3.1). */
export const KIND_NONE = 0;
export const KIND_KEY = 1;
export const KIND_CONTRACT = 2;
export const KIND_SYSTEM = 3;
export const KIND_PRECOMPILE = 4;
export const KIND_BURN = 5;
export const KIND_TOMBSTONE = 6;

/** Whether native value can be credited to a record of this kind (SPEC-pq128 8.1). A contract that
 * is being deleted inside its creation transaction is the one exception, and no reader outside
 * that transaction can see it. */
export const isCreditableKind = (kind: number): boolean =>
  kind === KIND_KEY || kind === KIND_BURN || kind === KIND_CONTRACT;

/** The registry functions that accept value. Value sent to the registry with any other selector is
 * refused by the node's ingress and pool (SPEC-pq128 6.5, 8.2 C1). */
const PAYABLE = [
  'registerAndCredit(bytes32,bytes32,bytes,bytes)',
  'creditIdentity(bytes32,bytes32)',
  'registerWithSerial(uint64,bytes32,bytes32,bytes,bytes)',
].map(selector);
export const isPayableRegistryCall = (input: Uint8Array): boolean =>
  input.length >= 4 && PAYABLE.some((s) => equal(s, input.subarray(0, 4)));
const word = (b: Uint8Array): Uint8Array => {
  if (b.length > 32) throw Error('Word too long');
  return concat([new Uint8Array(32 - b.length), b]);
};
const uintWord = (n: bigint): Uint8Array => word(u64(n));
/** A dynamic `bytes` tail: length word, then the bytes padded to a multiple of 32. */
const tail = (b: Uint8Array): Uint8Array =>
  concat([uintWord(BigInt(b.length)), b, new Uint8Array((32 - (b.length % 32)) % 32)]);
const halves = (identity: Uint8Array): Uint8Array[] => {
  if (identity.length !== IDENTITY_BYTES) throw Error('Identity must be 64 bytes');
  return [identity.slice(0, 32), identity.slice(32)];
};
/** Head words, then the tails of the dynamic arguments at their offsets. */
function call(signature: string, head: Uint8Array[], dynamic: Uint8Array[] = []): Uint8Array {
  let offset = BigInt(32 * (head.length + dynamic.length));
  const offsets: Uint8Array[] = [];
  const tails = dynamic.map(tail);
  for (const t of tails) {
    offsets.push(uintWord(offset));
    offset += BigInt(t.length);
  }
  return concat([selector(signature), ...head, ...offsets, ...tails]);
}

export const encodeRegisterAndCredit = (identity: Uint8Array, publicKey: Uint8Array, statementSig: Uint8Array) =>
  call('registerAndCredit(bytes32,bytes32,bytes,bytes)', halves(identity), [publicKey, statementSig]);
export const encodeCreditIdentity = (identity: Uint8Array) =>
  call('creditIdentity(bytes32,bytes32)', halves(identity));
export const encodeResolve = (identity: Uint8Array) => call('resolve(bytes32,bytes32)', halves(identity));
export const encodeRecord = (handle: Uint8Array) => call('record(address)', [word(handle)]);
export const encodeReserveSerial = (ownerTag: Uint8Array) => {
  if (ownerTag.length !== 32) throw Error('Owner tag must be 32 bytes');
  return call('reserveSerial(bytes32)', [ownerTag]);
};
export const encodeRegisterWithSerial = (
  serial: bigint,
  identity: Uint8Array,
  publicKey: Uint8Array,
  statementSig: Uint8Array,
) => call('registerWithSerial(uint64,bytes32,bytes32,bytes,bytes)', [uintWord(serial), ...halves(identity)], [publicKey, statementSig]);
export const encodeSerial = (serial: bigint) => call('serial(uint64)', [uintWord(serial)]);

function words(output: Uint8Array, count: number): Uint8Array[] {
  if (output.length !== 32 * count) throw Error('Unexpected registry answer');
  return Array.from({ length: count }, (_, i) => output.slice(32 * i, 32 * i + 32));
}
const zeroPrefix = (w: Uint8Array, keep: number): Uint8Array => {
  if (w.slice(0, 32 - keep).some((b) => b !== 0)) throw Error('Unexpected registry answer');
  return w.slice(32 - keep);
};

/** `resolve` answers a handle, or null for the zero address (absent). */
export function decodeResolve(output: Uint8Array): Uint8Array | null {
  const handle = zeroPrefix(words(output, 1)[0]!, 20);
  return handle.every((b) => b === 0) ? null : handle;
}

/** The code fields of a contract, tombstone or system record: the strong commitment
 * H_{code/v1}(code), the keccak256 alias the EVM shows, and the size in bytes. */
export interface CodeRecord {
  readonly commitment: Uint8Array;
  readonly alias: Uint8Array;
  readonly size: number;
}
export interface RegistryRecord {
  readonly kind: number;
  readonly identity: Uint8Array;
  readonly height: bigint;
  /** The allocator index of a handle; zero for a reserved address. */
  readonly index: bigint;
  /** Null for a record without deposited code. */
  readonly code: CodeRecord | null;
}
/** `record` returns nine words: kind, identity (2), height, index, code commitment (2), alias, size. */
export function decodeRecord(output: Uint8Array): RegistryRecord {
  const w = words(output, 9);
  const kind = Number(readUint(zeroPrefix(w[0]!, 1)));
  const commitment = concat([w[5]!, w[6]!]);
  // A deposit always writes a commitment, even for empty code, so all zero means no code fields.
  const code = commitment.every((b) => b === 0)
    ? null
    : { commitment, alias: w[7]!, size: Number(readUint(zeroPrefix(w[8]!, 4))) };
  return {
    kind,
    identity: concat([w[1]!, w[2]!]),
    height: readUint(zeroPrefix(w[3]!, 8)),
    index: readUint(zeroPrefix(w[4]!, 8)),
    code,
  };
}

export interface SerialView {
  readonly state: number;
  readonly height: bigint;
  readonly reserver: Uint8Array;
  readonly ownerTag: Uint8Array;
  readonly u: Uint8Array;
  readonly consumer: Uint8Array;
}
export function decodeSerial(output: Uint8Array): SerialView {
  const w = words(output, 8);
  return {
    state: Number(readUint(zeroPrefix(w[0]!, 1))),
    height: readUint(zeroPrefix(w[1]!, 8)),
    reserver: zeroPrefix(w[2]!, 20),
    ownerTag: w[3]!,
    u: concat([w[4]!, w[5]!]),
    consumer: concat([w[6]!, w[7]!]),
  };
}

/** `reserveSerial` returns (uint64 serial, bytes32 uHi, bytes32 uLo). */
export function decodeReserveSerial(output: Uint8Array): { serial: bigint; u: Uint8Array } {
  const w = words(output, 3);
  return { serial: readUint(zeroPrefix(w[0]!, 8)), u: concat([w[1]!, w[2]!]) };
}

/** Whether `handle` is an allocator handle (first byte 0x51) rather than a reserved address. */
export const isAllocatorHandle = (handle: Uint8Array): boolean => handle.length === 20 && handle[0] === 0x51;
export const handleHex = (handle: Uint8Array): string => '0x' + toHex(handle);
export const isRegistry = (handle: Uint8Array): boolean => equal(handle, REGISTRY_BYTES);
