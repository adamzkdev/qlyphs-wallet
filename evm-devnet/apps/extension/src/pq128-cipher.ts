/** AES-256-GCM encryption of the Qlyphs EVM store under a key derived from the unlocked wallet. */
import { fromHex, toHex, wipe } from '../../../packages/chain/src/evm/pq128/bytes.ts';
import type { StoreCipher } from './pq128-store.ts';

// The store key comes from the wallet's own unlocked secret through HKDF-SHA-256, with a random salt
// kept beside the ciphertext and the wallet's owner in the label, so the store opens only while that
// wallet is unlocked, and only for it. It encrypts the Qlyphs EVM masters at rest; it derives no
// account: those come from the 48-byte masters alone, whose only backup is their 36-word phrase.
//
// Every buffer made here is wiped once encoded or used, public ones (salt, nonce, ciphertext, label)
// included, so that after a call only what it returns holds data: the same checkable rule as the
// key generation. Buffers go to WebCrypto as they are, never copied first. WebCrypto keeps its own
// copies internally, which no page script can reach or wipe.

const LABEL = 'qlyphs/pq128-store/v1';

interface Sealed {
  v: 1;
  salt: string;
  iv: string;
  data: string;
}

const view = (b: Uint8Array): Uint8Array<ArrayBuffer> => b as Uint8Array<ArrayBuffer>;

export function storeCipher(secret: () => Uint8Array, owner: string): StoreCipher {
  const label = `${LABEL}:${owner}`;
  async function withKey<T>(salt: Uint8Array, use: (k: CryptoKey, info: Uint8Array) => Promise<T>): Promise<T> {
    const ikm = secret();
    const info = new TextEncoder().encode(label);
    try {
      const base = await crypto.subtle.importKey('raw', view(ikm), 'HKDF', false, ['deriveKey']);
      const k = await crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: view(salt), info: view(info) },
        base,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
      return await use(k, info);
    } finally {
      wipe(ikm, info);
    }
  }
  // The salt of this store, as hex: drawn at the first write, or read from the store it opened.
  let salt: string | undefined;
  return {
    async seal(clear) {
      let saltBytes: Uint8Array | undefined, iv: Uint8Array | undefined, data: Uint8Array | undefined;
      try {
        saltBytes = salt === undefined ? crypto.getRandomValues(new Uint8Array(32)) : fromHex(salt, 32);
        iv = crypto.getRandomValues(new Uint8Array(12));
        const nonce = iv;
        data = new Uint8Array(
          await withKey(saltBytes, (k, info) => crypto.subtle.encrypt({ name: 'AES-GCM', iv: view(nonce), additionalData: view(info) }, k, view(clear))),
        );
        salt ??= toHex(saltBytes);
        return { v: 1, salt, iv: toHex(iv), data: toHex(data) } satisfies Sealed;
      } finally {
        wipe(saltBytes, iv, data);
      }
    },
    async open(sealed) {
      const s = sealed as Sealed;
      if (!s || s.v !== 1 || typeof s.data !== 'string') throw Error('Qlyphs EVM store is damaged');
      let saltBytes: Uint8Array | undefined, iv: Uint8Array | undefined, data: Uint8Array | undefined;
      try {
        saltBytes = fromHex(s.salt, 32);
        iv = fromHex(s.iv, 12);
        data = fromHex(s.data);
        const nonce = iv,
          body = data;
        let answer: ArrayBuffer;
        try {
          answer = await withKey(saltBytes, (k, info) =>
            crypto.subtle.decrypt({ name: 'AES-GCM', iv: view(nonce), additionalData: view(info) }, k, view(body)),
          );
        } catch {
          throw Error('Qlyphs EVM store cannot be opened by this wallet');
        }
        const clear = new Uint8Array(answer);
        salt = s.salt;
        return clear;
      } finally {
        wipe(saltBytes, iv, data);
      }
    },
  };
}
