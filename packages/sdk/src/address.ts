/** Quantus account addresses (SS58, prefix 189, `qz…`) to the account IDs the wallet takes. */
import { blake2b } from '../../native/src/blake2b.ts';
import { QlyphsError } from '../../provider/src/index.ts';
import type { AccountId } from './identifiers.ts';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** Prefix 189 packed on two bytes, as `sp-core` does above 63. */
const PREFIX = [((189 & 0xfc) >> 2) | 0x40, (189 >> 8) | ((189 & 0x03) << 6)] as const;
const CHECKSUM_DOMAIN = new TextEncoder().encode('SS58PRE');
const ADDRESS_BYTES = PREFIX.length + 32 + 2;
/** Longer text cannot be an address; the bound keeps the big-integer decoding small. */
const MAX_ADDRESS_LENGTH = 64;

function invalid(): QlyphsError {
  return new QlyphsError('INVALID_REQUEST', 'Expected a Quantus address', 'not-submitted');
}

function decodeBase58(text: string): Uint8Array | null {
  let n = 0n;
  for (const char of text) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) return null;
    n = n * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  for (; n > 0n; n >>= 8n) bytes.unshift(Number(n & 0xffn));
  for (let i = 0; i < text.length && text[i] === '1'; i++) bytes.unshift(0);
  return Uint8Array.from(bytes);
}

/** The account ID inside an address, for `sendQtc`'s `to`. Throws `INVALID_REQUEST` on anything else
 * than a Quantus address with a valid checksum, so a mistyped address never reaches a review. */
export function accountIdFromAddress(address: string): AccountId {
  if (typeof address !== 'string' || !address || address.length > MAX_ADDRESS_LENGTH) throw invalid();
  const bytes = decodeBase58(address);
  if (bytes?.length !== ADDRESS_BYTES || bytes[0] !== PREFIX[0] || bytes[1] !== PREFIX[1])
    throw invalid();
  const body = bytes.subarray(0, ADDRESS_BYTES - 2);
  const checksum = blake2b(Uint8Array.from([...CHECKSUM_DOMAIN, ...body]), 64);
  if (checksum[0] !== bytes[ADDRESS_BYTES - 2] || checksum[1] !== bytes[ADDRESS_BYTES - 1])
    throw invalid();
  const hex = Array.from(bytes.subarray(2, 34), (b) => b.toString(16).padStart(2, '0')).join('');
  return `0x${hex}` as AccountId;
}
