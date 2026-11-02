/** Wire contract between a dapp window and the keys popup. Public data only, never secrets. */
import type {
  MintSessionSnapshot,
  ProviderState,
  PublicErrorData,
} from '../../../packages/provider/src/index.ts';
export const KEYS_CHANNEL = 'qlyphs:keys:1';
export const REQUEST_CHANNEL = 'qlyphs:request:1';
export const RESPONSE_CHANNEL = 'qlyphs:response:1';
export const MAX_MESSAGE = 8192;
export const POPUP_NAME = 'qlyphs-keys';
/** The window a dapp opens for the keys release at `keysOrigin` and `base`. One name per release: a
 * page that uses two (one per network) must never hand one wallet's window to the other. */
export const popupName = (keysOrigin: string, base = '/') =>
  `${POPUP_NAME}:${keysOrigin}${base === '/' ? '' : base}`;
export const POPUP_WIDTH = 480;
export const POPUP_HEIGHT = 740;
export const connectURL = (keysOrigin: string, dappOrigin: string, base = '/') =>
  keysOrigin + base + 'connect?origin=' + encodeURIComponent(dappOrigin);
/** A keys release: its exact origin, and the path it is served under, `/` or `/<name>/` for a second
 * release sharing that origin. */
export interface KeysRelease {
  origin: string;
  base: string;
}
/** `https://keys.example` or `https://keys.example/<name>/`, with the origin rules of exactOrigin;
 * null for anything else (other paths, a query, a fragment or credentials). */
export function keysRelease(value: string): KeysRelease | null {
  if (exactOrigin(value)) return { origin: value, base: '/' };
  try {
    const u = new URL(value);
    if (!exactOrigin(u.origin) || u.href !== u.origin + u.pathname) return null;
    return /^\/[a-z0-9][a-z0-9-]{0,30}\/$/.test(u.pathname) ? { origin: u.origin, base: u.pathname } : null;
  } catch {
    return null;
  }
}
/** Exact origin: https, or loopback http; no path, query, credentials or trailing slash. */
export function exactOrigin(value: string): boolean {
  try {
    const u = new URL(value);
    return u.origin === value && (u.protocol === 'https:' ||
      (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)));
  } catch { return false; }
}
/** popup -> opener, targetOrigin = verified dapp origin. Sent when a popup document can accept
 * requests, and again for each DappHello. `documentId` is random per popup document: the same value
 * is the same document, another value a document that replaced it. Popups older than this field
 * omit it and announce only once per document, so another one from them always means a new document. */
export type PopupReady = { channel: typeof KEYS_CHANNEL; type: 'ready'; documentId?: string };
/** popup -> opener, targetOrigin = verified dapp origin. Sent when the popup document goes away
 * (closed, reloaded or navigated), after its wallet channel closed: it answers nothing more. */
export type PopupLeave = { channel: typeof KEYS_CHANNEL; type: 'leave' };
/** opener -> popup, targetOrigin = keys origin. Sent by a dapp page that reuses an open popup it has
 * not seen announce itself, such as a page reloaded while the popup stayed open: the popup document
 * answers with a PopupReady. */
export type DappHello = { channel: typeof KEYS_CHANNEL; type: 'hello' };
/** What connect.ts puts in `documentId` (a random UUID), checked before a dapp relies on it. */
export const validDocumentId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(value);
/** opener -> popup, targetOrigin = keys origin. `request` is exactly what provider.ts sends today. */
export type WireRequest =
  | { id: string; method: string }
  | { id: string; method: 'requestTransaction'; params: unknown }
  | { id: string; method: 'requestMintSession' | 'stopMintSession'; params: unknown }
  | { id: string; method: 'signSessionChallenge'; params: unknown }
  | { id: string; method: 'cancelRequest'; target: string };
export type DappRequest = { channel: typeof REQUEST_CHANNEL; request: WireRequest };
export type DappMessage = DappHello | DappRequest;
/** popup -> opener, targetOrigin = verified dapp origin. Same envelopes content.ts relays today. */
export type PopupResponse =
  | { channel: typeof RESPONSE_CHANNEL; id: string; result: unknown }
  | { channel: typeof RESPONSE_CHANNEL; id: string; error: PublicErrorData }
  | { channel: typeof RESPONSE_CHANNEL; event: 'stateChanged'; state: ProviderState }
  | { channel: typeof RESPONSE_CHANNEL; event: 'mintSessionChanged'; session: MintSessionSnapshot | null }
  | { channel: typeof RESPONSE_CHANNEL; reset: true };
export type PopupMessage = PopupReady | PopupLeave | PopupResponse;
