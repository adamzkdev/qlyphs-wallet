/** The W3 onboarding sponsor client: asks a funded account to reserve a serial and to register a key. */
import { fromHex, toHex } from '../../../packages/chain/src/evm/pq128/bytes.ts';

// The sponsor is not trusted for anything that matters: the wallet checks the reservation on chain
// and recomputes its serial value from its own tag before it samples a secret, and checks the
// consumption on chain afterwards. A sponsor that lies or disappears can only waste an attempt.
// What it receives is public: the owner tag, then the public key and its signed statement.

const TIMEOUT_MS = 15_000;
const MAX_ANSWER_BYTES = 4096;

export interface Reservation {
  readonly serial: bigint;
  /** The handle that reserved it: the sponsor's own. */
  readonly sponsor: Uint8Array;
  readonly txid: Uint8Array;
}

export interface Sponsor {
  reserve(ownerTag: Uint8Array): Promise<Reservation>;
  register(serial: bigint, identity: Uint8Array, publicKey: Uint8Array, signature: Uint8Array): Promise<void>;
}

export function httpSponsor(url: string, fetcher: typeof fetch = fetch): Sponsor {
  async function ask(body: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await fetcher(url, {
      method: 'POST',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok || text.length > MAX_ANSWER_BYTES) throw Error('The onboarding sponsor did not answer');
    const answer = JSON.parse(text) as unknown;
    if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw Error('The onboarding sponsor did not answer');
    return answer as Record<string, unknown>;
  }
  return {
    async reserve(ownerTag) {
      const a = await ask({ method: 'reserveSerial', ownerTag: '0x' + toHex(ownerTag) });
      if (typeof a.serial !== 'string' || !/^[1-9][0-9]{0,19}$/.test(a.serial)) throw Error('The onboarding sponsor did not answer');
      return { serial: BigInt(a.serial), sponsor: fromHex(a.sponsor, 20), txid: fromHex(a.txid, 64) };
    },
    async register(serial, identity, publicKey, signature) {
      await ask({
        method: 'registerWithSerial',
        serial: serial.toString(),
        identity: '0x' + toHex(identity),
        publicKey: '0x' + toHex(publicKey),
        signature: '0x' + toHex(signature),
      });
    },
  };
}
