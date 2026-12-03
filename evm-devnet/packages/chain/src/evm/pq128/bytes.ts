/** Byte encodings of the Qlyphs EVM pq128 profile: fixed-width big-endian integers, hex, base32. */

export const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (x) => x.toString(16).padStart(2, '0')).join('');

/** Strict hex: an optional `0x`, an even number of lowercase or uppercase digits, and, when given,
 * exactly `length` bytes. */
export function fromHex(value: unknown, length?: number): Uint8Array {
  if (typeof value !== 'string') throw Error('Expected hex');
  const body = value.startsWith('0x') ? value.slice(2) : value;
  if (body.length % 2 || !/^[0-9a-fA-F]*$/.test(body)) throw Error('Expected hex');
  // The length is checked before decoding: a refused value may be secret, and no decoded copy of it
  // is ever left behind.
  if (length !== undefined && body.length / 2 !== length) throw Error(`Expected ${length} bytes`);
  const out = new Uint8Array(body.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(body.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** The parts in order, in one new buffer; wiping the parts stays with their owners. */
export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Wipes every buffer given (missing ones are skipped): the cleanup of a failure path. */
export function wipe(...buffers: readonly ({ fill(value: number): unknown } | undefined)[]): void {
  for (const b of buffers) b?.fill(0);
}

export function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function fixed(n: bigint | number, bytes: number): Uint8Array {
  let v = BigInt(n);
  if (v < 0n || v >= 1n << BigInt(8 * bytes)) throw Error(`Value does not fit in ${bytes} bytes`);
  const out = new Uint8Array(bytes);
  for (let i = bytes - 1; i >= 0; i--, v >>= 8n) out[i] = Number(v & 0xffn);
  return out;
}
export const u8 = (n: number): Uint8Array => fixed(n, 1);
export const u32 = (n: bigint | number): Uint8Array => fixed(n, 4);
export const u64 = (n: bigint | number): Uint8Array => fixed(n, 8);

export function readUint(bytes: Uint8Array): bigint {
  let v = 0n;
  for (const b of bytes) v = (v << 8n) | BigInt(b);
  return v;
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** RFC 4648 base32, lowercase, without padding: the text form of descriptors and capsules. */
export function base32(bytes: Uint8Array): string {
  let out = '',
    acc = 0,
    bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(acc >> bits) & 31];
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(acc << (5 - bits)) & 31];
  return out;
}

/** The inverse of `base32`, canonical only: lowercase, no padding, and unused trailing bits zero, so
 * every byte string has exactly one accepted text. */
export function fromBase32(text: string): Uint8Array {
  if (!/^[a-z2-7]*$/.test(text)) throw Error('Not lowercase base32');
  const tail = text.length % 8;
  if (tail === 1 || tail === 3 || tail === 6) throw Error('Not canonical base32');
  const out = new Uint8Array(Math.floor((text.length * 5) / 8));
  let acc = 0,
    bits = 0,
    at = 0;
  for (const c of text) {
    acc = (acc << 5) | BASE32.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (acc >> bits) & 0xff;
    }
    acc &= (1 << bits) - 1;
  }
  if (acc !== 0) {
    out.fill(0);
    throw Error('Not canonical base32');
  }
  return out;
}
