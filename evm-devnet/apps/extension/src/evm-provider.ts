/** Page-side EIP-1193 provider for the Qlyphs EVM network: `window.qlyphsEvm`, development builds only. */
import {
  EVM_ERROR,
  EVM_EVENTS,
  EVM_METHODS,
  EVM_REFUSED_METHODS,
  EVM_REQUEST_BYTES,
  EVM_SEND_REQUEST_BYTES,
  EvmProviderError,
  evmErrorCode,
} from '../../../packages/provider/src/evm.ts';
import type { EvmEvent } from '../../../packages/provider/src/evm.ts';

// Untrusted MAIN world, like provider.ts: this object only forwards. The wallet's background checks
// the origin (from the browser), the permission, every parameter, and shows every transaction.

const MAX_PENDING = 8;
const TIMEOUT_MS = 135_000;
const CONNECT_TIMEOUT_MS = 600_000;

export function installEvmProvider(): void {
  if (Object.hasOwn(window, 'qlyphsEvm')) return;
  type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; send: boolean };
  const outstanding = new Map<string, Pending>();
  const listeners = new Map<EvmEvent, Set<(value: unknown) => void>>();
  let accounts: readonly string[] = Object.freeze([]);
  let chainId: string | null = null;
  const emit = (event: EvmEvent, value: unknown) => {
    for (const listener of [...(listeners.get(event) ?? [])])
      try {
        listener(value);
      } catch {
        /* a dapp callback cannot break other subscriptions */
      }
  };
  /** The wallet's view for this page; any same-page script can post one, so only well-formed
   * values count, and they only ever reach this page's own listeners. */
  const update = (next: { accounts?: unknown; chainId?: unknown }) => {
    const list = Array.isArray(next.accounts) && next.accounts.length <= 1 &&
      next.accounts.every((a) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a))
      ? Object.freeze([...(next.accounts as string[])])
      : null;
    const chain = typeof next.chainId === 'string' && /^0x[0-9a-f]{1,16}$/.test(next.chainId) ? next.chainId : null;
    if (!list || !chain) return;
    if (chainId === null) emit('connect', Object.freeze({ chainId: chain }));
    else if (chain !== chainId) emit('chainChanged', chain);
    chainId = chain;
    if (JSON.stringify(list) !== JSON.stringify(accounts)) {
      accounts = list;
      emit('accountsChanged', list);
    }
  };
  const fail = (code: number, message: string, data?: EvmProviderError['data']) =>
    new EvmProviderError(code, message, data);
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin || !event.data) return;
    const message = event.data;
    if (message.channel !== 'qlyphs:response:1') return;
    if (message.reset) {
      for (const [id, p] of outstanding) {
        clearTimeout(p.timer);
        outstanding.delete(id);
        p.reject(fail(EVM_ERROR.DISCONNECTED, 'Wallet context changed', p.send ? { outcome: 'unknown' } : undefined));
      }
      if (accounts.length) {
        accounts = Object.freeze([]);
        emit('accountsChanged', accounts);
      }
      // The new channel knows nothing of this page: subscribe again once it is up.
      setTimeout(() => void request({ method: 'eth_accounts' }).catch(() => undefined), 300);
      return;
    }
    if (message.event === 'evmChanged' && message.evm && typeof message.evm === 'object') {
      update(message.evm);
      return;
    }
    const p = typeof message.id === 'string' ? outstanding.get(message.id) : undefined;
    if (!p) return;
    outstanding.delete(message.id);
    clearTimeout(p.timer);
    if (message.error) {
      const code = typeof message.error.code === 'string' ? message.error.code : undefined;
      const outcome = p.send ? (message.error.outcome === 'not-submitted' ? 'not-submitted' : 'unknown') : undefined;
      p.reject(
        fail(evmErrorCode(code), typeof message.error.message === 'string' ? message.error.message.slice(0, 300) : 'Request failed', {
          ...(code ? { qlyphs: code } : {}),
          ...(outcome ? { outcome } : {}),
        }),
      );
      return;
    }
    const result = message.result as { ok?: unknown; error?: { code?: unknown; message?: unknown; data?: unknown } } | undefined;
    if (result && typeof result === 'object' && result.error && typeof result.error === 'object') {
      // A read the node refused, e.g. a reverted eth_call: its code and revert data only.
      const e = new EvmProviderError(
        Number.isSafeInteger(result.error.code) ? (result.error.code as number) : EVM_ERROR.INTERNAL,
        'The network refused the request',
      );
      if (typeof result.error.data === 'string') Object.defineProperty(e, 'data', { value: result.error.data });
      p.reject(e);
    } else p.resolve(result && typeof result === 'object' ? result.ok : undefined);
  });
  const request = (input: { method?: unknown; params?: unknown }): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const method = input && typeof input === 'object' ? input.method : undefined;
      if (typeof method !== 'string') return reject(fail(EVM_ERROR.INVALID_PARAMS, 'Invalid request'));
      if ((EVM_REFUSED_METHODS as readonly string[]).includes(method))
        return reject(fail(EVM_ERROR.UNSUPPORTED_METHOD, `${method} is not supported: this wallet signs transactions only, after its own review`));
      if (!EVM_METHODS.includes(method)) return reject(fail(EVM_ERROR.UNSUPPORTED_METHOD, 'Unsupported method'));
      if (outstanding.size >= MAX_PENDING) return reject(fail(EVM_ERROR.RESOURCE_UNAVAILABLE, 'Too many pending requests'));
      const send = method === 'eth_sendTransaction';
      // A transaction may carry init code up to the EIP-3860 limit; one is outstanding at a time.
      if (send && [...outstanding.values()].some((p) => p.send))
        return reject(fail(EVM_ERROR.RESOURCE_UNAVAILABLE, 'A transaction request is already pending'));
      const id = crypto.randomUUID();
      const params = input.params === undefined ? [] : input.params;
      const body = { id, method: 'evmRequest', params: { method, params } };
      try {
        if (JSON.stringify(body).length > (send ? EVM_SEND_REQUEST_BYTES : EVM_REQUEST_BYTES)) throw Error();
      } catch {
        return reject(fail(EVM_ERROR.INVALID_PARAMS, 'Request too large'));
      }
      const timer = setTimeout(() => {
        if (!outstanding.delete(id)) return;
        window.postMessage({ channel: 'qlyphs:request:1', request: { id: crypto.randomUUID(), method: 'cancelRequest', target: id } }, location.origin);
        // A send may already be signed: the wallet follows it; the page must not send it again.
        reject(fail(EVM_ERROR.INTERNAL, 'Request timed out. Check the wallet before trying again.', send ? { outcome: 'unknown' } : undefined));
      }, method === 'eth_requestAccounts' ? CONNECT_TIMEOUT_MS : TIMEOUT_MS);
      outstanding.set(id, { resolve, reject, timer, send });
      window.postMessage({ channel: 'qlyphs:request:1', request: body }, location.origin);
    });
  const provider = Object.freeze({
    isQlyphs: true as const,
    request,
    on(event: EvmEvent, listener: (value: unknown) => void) {
      if (!(EVM_EVENTS as readonly string[]).includes(event) || typeof listener !== 'function')
        throw fail(EVM_ERROR.INVALID_PARAMS, 'Unknown event or invalid listener');
      let set = listeners.get(event);
      if (!set) listeners.set(event, (set = new Set()));
      set.add(listener);
      return provider;
    },
    removeListener(event: EvmEvent, listener: (value: unknown) => void) {
      listeners.get(event)?.delete(listener);
      return provider;
    },
  });
  Object.defineProperty(window, 'qlyphsEvm', { value: provider, writable: false, configurable: false });
  // Subscribes this page to the wallet's view (accounts and chain); answers [] until it connects.
  void request({ method: 'eth_accounts' }).catch(() => undefined);
  window.dispatchEvent(new Event('qlyphsEvm:initialized'));
}
