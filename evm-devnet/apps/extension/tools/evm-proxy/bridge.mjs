/** The proxy's side of the wallet bridge: requests waiting for the bridge page, and their answers. */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { CODE, RpcRefusal } from './policy.mjs';

// The bridge page is an ordinary site page holding the wallet's EIP-1193 provider. It long-polls
// this queue, passes each request to `window.qlyphsEvm.request`, and posts the answer back. The
// person approves every transaction in the wallet's own review window; this queue only carries
// requests and answers, and never sees a key or a signature it could reuse.

/** Requests waiting at once; a tool that sends more is told to wait. */
export const MAX_QUEUED = 4;
/** A long poll returns empty after this long, and the page polls again. */
export const POLL_MS = 25_000;
/** A page that has not polled for this long is gone: what it held fails as disconnected. */
export const IDLE_MS = 40_000;
/** The provider gives up on a transaction after 135 s; the proxy waits a little longer. */
export const SEND_TIMEOUT_MS = 150_000;

export class WalletBridge {
  /** @param {{ token: string, now?: () => number }} options */
  constructor({ token, now = Date.now }) {
    if (typeof token !== 'string' || token.length < 32) throw Error('A bridge token of at least 32 characters is required');
    this.token = Buffer.from(token);
    this.now = now;
    /** @type {{ id: string, accounts: string[], chainId: string, lastPoll: number } | null} */
    this.session = null;
    this.queue = [];
    this.handed = new Map();
    this.waiter = null;
  }

  /** Constant-time check of the token the page got in its URL fragment. */
  authorized(token) {
    const given = Buffer.from(typeof token === 'string' ? token : '');
    return given.length === this.token.length && timingSafeEqual(given, this.token);
  }

  /** A page that connected: it replaces any earlier one, whose open requests fail. */
  open({ accounts, chainId }) {
    this.close('A newer bridge page took over');
    this.session = { id: randomUUID(), accounts: [...accounts], chainId, lastPoll: this.now() };
    return this.session.id;
  }

  /** The wallet changed its account or network: the page reports it on the same session. */
  update(session, { accounts, chainId }) {
    this.require(session);
    this.session.accounts = [...accounts];
    this.session.chainId = chainId;
  }

  /** Ends the session: queued and handed requests fail. A handed send has an unknown outcome. */
  close(reason) {
    for (const job of [...this.queue, ...this.handed.values()]) job.fail(CODE.DISCONNECTED, reason, job.handed && job.method === 'eth_sendTransaction');
    this.queue = [];
    this.handed.clear();
    this.waiter?.(null);
    this.waiter = null;
    this.session = null;
  }

  require(session) {
    if (!this.session || this.session.id !== session) throw new RpcRefusal(CODE.DISCONNECTED, 'Unknown bridge session');
    this.session.lastPoll = this.now();
  }

  get accounts() {
    this.expire();
    return this.session ? [...this.session.accounts] : [];
  }

  /** Drops a page that stopped polling. */
  expire() {
    if (this.session && this.now() - this.session.lastPoll > IDLE_MS) this.close('The bridge page stopped answering');
  }

  /**
   * One wallet request from a tool. Resolves with the provider's result or rejects with an
   * RpcRefusal carrying its code. A send that reached the page but got no answer rejects with
   * `outcome: unknown`: the wallet may have signed it, and the tool must not send it again.
   */
  call(method, params, timeoutMs = SEND_TIMEOUT_MS, signal = undefined) {
    this.expire();
    if (!this.session) return Promise.reject(new RpcRefusal(CODE.DISCONNECTED, 'No wallet bridge: open the bridge page and connect the wallet'));
    if (this.queue.length + this.handed.size >= MAX_QUEUED)
      return Promise.reject(new RpcRefusal(-32002, 'Too many wallet requests waiting'));
    return new Promise((resolve, reject) => {
      const job = { id: randomUUID(), method, params, handed: false, resolve, reject };
      const timer = setTimeout(() => job.fail(CODE.INTERNAL, 'The wallet did not answer in time', job.handed && method === 'eth_sendTransaction'), timeoutMs);
      timer.unref?.();
      job.fail = (code, message, unknown = false, outcome = undefined) => {
        clearTimeout(timer);
        this.queue = this.queue.filter((j) => j !== job);
        this.handed.delete(job.id);
        const e = new RpcRefusal(code, unknown ? `${message}. The wallet may have sent this transaction: check it before sending again` : message);
        if (unknown) e.data = { outcome: 'unknown' };
        else if (outcome === 'not-submitted') e.data = { outcome };
        reject(e);
      };
      job.done = (value) => {
        clearTimeout(timer);
        this.handed.delete(job.id);
        resolve(value);
      };
      // A tool that hung up before the page took its request has it withdrawn; once handed, the
      // wallet's own review decides, and the outcome is only logged.
      signal?.addEventListener('abort', () => {
        if (!job.handed) job.fail(CODE.DISCONNECTED, 'The tool closed the connection');
      }, { once: true });
      this.queue.push(job);
      this.waiter?.(this.queue.shift());
      this.waiter = null;
    });
  }

  /** The page's long poll: the next request, or null after POLL_MS. */
  next(session) {
    this.require(session);
    const take = (job) => {
      if (!job) return null;
      job.handed = true;
      this.handed.set(job.id, job);
      return { id: job.id, method: job.method, params: job.params };
    };
    if (this.queue.length) return Promise.resolve(take(this.queue.shift()));
    this.waiter?.(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiter === wake) this.waiter = null;
        resolve(null);
      }, POLL_MS);
      timer.unref?.();
      const wake = (job) => {
        clearTimeout(timer);
        resolve(take(job));
      };
      this.waiter = wake;
    });
  }

  /** The page's answer to a request it was handed. */
  answer(session, id, answer) {
    this.require(session);
    const job = this.handed.get(id);
    if (!job) throw new RpcRefusal(CODE.INVALID_PARAMS, 'Unknown request');
    if (answer && Object.hasOwn(answer, 'result')) return job.done(answer.result);
    const e = answer?.error ?? {};
    const code = Number.isSafeInteger(e.code) ? e.code : CODE.INTERNAL;
    const message = typeof e.message === 'string' ? e.message.slice(0, 300) : 'The wallet refused the request';
    const unknown = e.data?.outcome === 'unknown';
    job.fail(code, message, unknown && job.method === 'eth_sendTransaction', unknown ? undefined : e.data?.outcome);
  }
}
