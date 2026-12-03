/** Hedged ML-DSA-87 signing for pq128: 32 fresh random bytes per signature, checked locally. */
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { wipe } from './bytes.ts';

// With deterministic signing, anyone who learns a key's K reconstructs the signing masks and then
// s1 (SPEC-pq128 17.5); fresh, secret randomness for each signature prevents that. The randomness is
// drawn here, in its own call, and wiped after use. The wallet has no deterministic signing; the
// tests that reproduce published vectors call the library directly.

export function signHedged(
  message: Uint8Array,
  secretKey: Uint8Array,
  publicKey: Uint8Array,
  context: string,
  random: (bytes: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b as Uint8Array<ArrayBuffer>),
): Uint8Array {
  const ctx = new TextEncoder().encode(context);
  const rnd = new Uint8Array(32);
  let drawn: Uint8Array | undefined;
  try {
    drawn = random(rnd);
    // All zero is the deterministic variant: a source that returns its buffer unfilled is refused.
    if (drawn !== rnd || rnd.every((b) => b === 0)) throw Error('Signing randomness unavailable');
    const signature = ml_dsa87.sign(message, secretKey, { context: ctx, extraEntropy: rnd });
    // A fault while signing must never reach the network as a bad signature.
    if (!ml_dsa87.verify(signature, message, publicKey, { context: ctx })) throw Error('Local signature check failed');
    return signature;
  } finally {
    // Wiped even when the source throws after writing part of it, or answers another buffer.
    wipe(rnd, drawn);
  }
}
