/** Canonical RLP encoding of byte strings, unsigned integers and lists, for Qlyphs EVM transactions. */

// The node decodes transactions strictly and re-encodes them to check canonical RLP, so every value
// here comes out in its one minimal encoding.

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
/** Minimal big-endian bytes of a non-negative integer; zero is the empty string. */
export function bigEndian(n: bigint): Uint8Array {
  if (n < 0n) throw Error('Negative integer');
  if (n === 0n) return new Uint8Array();
  let h = n.toString(16);
  if (h.length % 2) h = '0' + h;
  return Uint8Array.from(h.match(/../g)!, (x) => parseInt(x, 16));
}
function prefix(length: number, offset: number): Uint8Array {
  if (length < 56) return Uint8Array.of(offset + length);
  const l = bigEndian(BigInt(length));
  return concatBytes([Uint8Array.of(offset + 55 + l.length), l]);
}
export const rlpBytes = (b: Uint8Array): Uint8Array =>
  b.length === 1 && b[0]! < 0x80 ? b : concatBytes([prefix(b.length, 0x80), b]);
export const rlpInt = (n: bigint): Uint8Array => rlpBytes(bigEndian(n));
export const rlpList = (items: readonly Uint8Array[]): Uint8Array => {
  const payload = concatBytes(items);
  return concatBytes([prefix(payload.length, 0xc0), payload]);
};
