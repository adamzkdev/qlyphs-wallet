/** The Qlyphs EVM signer proxy's HTTP server: JSON-RPC for tools, and the wallet bridge page. */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { WalletBridge } from './bridge.mjs';
import { CODE, route, RpcRefusal, walletTransaction } from './policy.mjs';

// One loopback origin serves both sides. Tools (forge, cast, scripts) POST JSON-RPC to `/`; a browser
// may not: any request carrying an Origin header is refused there, and no CORS header is ever sent.
// The bridge page and its calls live under the same origin and need the token from the page's URL
// fragment, which a browser never sends to a server.

const PAGE_FILES = new Map([
  ['/', ['bridge.html', 'text/html; charset=utf-8']],
  ['/bridge.js', ['bridge-page.js', 'text/javascript; charset=utf-8']],
  ['/bridge.css', ['bridge.css', 'text/css; charset=utf-8']],
]);
const PAGE_HEADERS = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};
/** Tool requests: large enough for an eth_call that verifies an ML-DSA-87 signature in a contract. */
const MAX_RPC_BODY = 1 << 20;
/** Bridge answers: a transaction hash, a read result or an error. */
const MAX_BRIDGE_BODY = 1 << 16;
const MAX_BATCH = 20;
const NODE_TIMEOUT_MS = 15_000;
/** How long a send waits for the wallet's previous transaction to be confirmed, and how often it
 * asks. On a proof-of-work network that takes several blocks, each of a random duration; the wait
 * stays under Foundry's 45-second request timeout, so a tool still gets the refusal, not a timeout. */
const BUSY_WAIT_MS = 40_000;
const BUSY_RETRY_MS = 2_000;
/** How long a receipt read waits for the wallet, and how many creations the proxy remembers. */
const WALLET_READ_MS = 15_000;
const MAX_CREATIONS = 256;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function body(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'Request too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
const json = (res, status, value, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(value));
};

/**
 * Starts the proxy. `node` is the developer's Qlyphs EVM node; reads go there unchanged. The wallet
 * answers account and transaction requests through the bridge page.
 * @param {{ node: string, port: number, token: string, log?: (line: string) => void }} options
 */
export async function startProxy({ node, port, token, log = () => {} }) {
  const nodeUrl = new URL(node);
  if (!['http:', 'https:'].includes(nodeUrl.protocol) || nodeUrl.username || nodeUrl.password)
    throw Error('The node must be an http(s) URL without credentials');
  const pages = new Map();
  for (const [path, [file, type]] of PAGE_FILES) pages.set(path, [await readFile(new URL(file, import.meta.url)), type]);
  const bridge = new WalletBridge({ token });
  const origin = `http://127.0.0.1:${port}`;
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  // On a pq128 network (the node reports a 64-byte network id) a receipt names no contract address:
  // a contract's address is the handle the chain allocated, not a function of sender and nonce.
  // The wallet knows which handle its own creation made, so the receipts of creations sent through
  // this proxy are read through the wallet. Hashes only; the oldest is dropped past the limit.
  let pq128 = false;
  const creations = new Set();
  /** Wallet reads of a creation's receipt in progress, by hash: polls that arrive meanwhile share them. */
  const reading = new Map();

  /**
   * The receipt of a creation this proxy relayed, as the wallet reads it: with the contract's handle,
   * or null (no receipt yet) while the wallet has not named it or does not answer. A successful
   * creation is never answered without its address: a tool that takes the first receipt it reads
   * (forge create) would report the contract as not deployed. A failed creation's receipt stands.
   */
  function creationReceipt(hash, signal) {
    const key = hash.toLowerCase();
    let read = reading.get(key);
    if (!read) {
      read = bridge
        .call('eth_getTransactionReceipt', [hash], WALLET_READ_MS, signal)
        .then((r) => (r && typeof r === 'object' && (r.status !== '0x1' || typeof r.contractAddress === 'string') ? r : null), () => null)
        .finally(() => reading.delete(key));
      reading.set(key, read);
    }
    return read;
  }

  async function nodeCall(method, params) {
    const r = await fetch(nodeUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(NODE_TIMEOUT_MS),
    });
    const answer = await r.json();
    if (answer.error) {
      const e = new RpcRefusal(Number.isSafeInteger(answer.error.code) ? answer.error.code : CODE.INTERNAL, String(answer.error.message ?? 'Node error').slice(0, 500));
      if (answer.error.data !== undefined) e.data = answer.error.data;
      throw e;
    }
    return answer.result;
  }

  /** The node's identity, which the wallet's own node must match before the bridge is accepted. */
  async function nodeNetwork() {
    const [chainId, identity] = await Promise.all([nodeCall('eth_chainId', []), nodeCall('qlyphs_networkIdentity', [])]);
    return { chainId, identity };
  }

  /**
   * The wallet signs one transaction at a time and refuses a new one (-32002, not submitted) until
   * the previous one is confirmed (as many blocks deep as its network requires). Tools send back to back, so the proxy waits and asks again,
   * which is safe only because such a refusal signed nothing. Any other answer is final.
   */
  async function sendWhenFree(tx, signal) {
    const until = Date.now() + BUSY_WAIT_MS;
    for (let waited = false; ; waited = true) {
      try {
        return await bridge.call('eth_sendTransaction', [tx], undefined, signal);
      } catch (e) {
        if (!(e instanceof RpcRefusal && e.code === -32002 && e.data?.outcome === 'not-submitted') || Date.now() > until || signal?.aborted) throw e;
        if (!waited) log('send: the wallet is busy with its previous transaction; waiting for it to settle');
        await new Promise((r) => setTimeout(r, BUSY_RETRY_MS));
      }
    }
  }

  async function walletCall(method, params, signal) {
    if (method === 'eth_accounts' || method === 'eth_requestAccounts') return bridge.accounts;
    // eth_sendTransaction
    bridge.expire();
    if (!bridge.session) throw new RpcRefusal(CODE.DISCONNECTED, 'No wallet bridge: open the bridge page and connect the wallet');
    const { chainId } = await nodeNetwork();
    const tx = walletTransaction(params, BigInt(chainId));
    const from = String(tx.from ?? '').toLowerCase();
    if (!bridge.accounts.some((a) => a.toLowerCase() === from))
      throw new RpcRefusal(CODE.UNAUTHORIZED, 'from is not the account connected through the bridge page');
    log(`send: ${tx.to ? `call ${tx.to}` : 'contract creation'}, ${tx.data ? (tx.data.length - 2) / 2 : 0} bytes of data; waiting for approval in the wallet`);
    try {
      const hash = await sendWhenFree(tx, signal);
      log(`send: approved, signed and sent by the wallet: ${hash}`);
      if (pq128 && tx.to === undefined && typeof hash === 'string') {
        creations.add(hash.toLowerCase());
        if (creations.size > MAX_CREATIONS) creations.delete(creations.values().next().value);
      }
      return hash;
    } catch (e) {
      log(`send: not completed (${e.code}): ${e.message}`);
      throw e;
    }
  }

  async function one(request, signal) {
    const id = request && (typeof request.id === 'string' || typeof request.id === 'number' || request.id === null) ? request.id : null;
    try {
      if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string')
        throw new RpcRefusal(CODE.INVALID_REQUEST, 'Invalid request');
      const params = request.params === undefined ? [] : request.params;
      if (!Array.isArray(params)) throw new RpcRefusal(CODE.INVALID_PARAMS, 'params must be an array');
      let result;
      switch (route(request.method)) {
        case 'node':
          result = await nodeCall(request.method, params);
          // The node's answer stands, except for a creation sent through the wallet: its receipt
          // is the wallet's, with the contract's handle (creationReceipt).
          if (request.method === 'eth_getTransactionReceipt' && result && typeof params[0] === 'string' && creations.has(params[0].toLowerCase()))
            result = await creationReceipt(params[0], signal);
          break;
        case 'wallet':
          result = await walletCall(request.method, params, signal);
          break;
        case 'refused':
          throw new RpcRefusal(
            CODE.UNSUPPORTED_METHOD,
            `${request.method} is not supported: the Qlyphs wallet signs only transactions it builds and shows in its review`,
          );
        default:
          throw new RpcRefusal(CODE.METHOD_NOT_FOUND, 'Method not supported by the Qlyphs EVM proxy');
      }
      return { jsonrpc: '2.0', id, result };
    } catch (e) {
      const error = e instanceof RpcRefusal
        ? { code: e.code, message: e.message, ...(e.data !== undefined ? { data: e.data } : {}) }
        : { code: CODE.INTERNAL, message: 'Node unreachable or invalid answer' };
      return { jsonrpc: '2.0', id, error };
    }
  }

  async function rpc(req, res) {
    // Browsers name their page's origin; tools do not. A page must not drive the wallet from here.
    if (req.headers.origin !== undefined || req.headers['sec-fetch-mode'] !== undefined)
      throw new HttpError(403, 'Browser requests are refused');
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'JSON required');
    // A tool that gives up (its own timeout) stops the proxy waiting on its behalf.
    const hangUp = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) hangUp.abort();
    });
    let parsed;
    try {
      parsed = JSON.parse(await body(req, MAX_RPC_BODY));
    } catch (e) {
      if (e instanceof HttpError) throw e;
      return json(res, 200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    if (Array.isArray(parsed)) {
      if (parsed.length === 0 || parsed.length > MAX_BATCH) return json(res, 200, { jsonrpc: '2.0', id: null, error: { code: CODE.INVALID_REQUEST, message: 'Invalid batch' } });
      return json(res, 200, await Promise.all(parsed.map((r) => one(r, hangUp.signal))));
    }
    return json(res, 200, await one(parsed, hangUp.signal));
  }

  async function bridgeRoute(req, res, path) {
    if (req.headers.origin !== origin) throw new HttpError(403, 'Bridge calls come from the bridge page only');
    if (!bridge.authorized(req.headers['x-qlyphs-bridge'])) throw new HttpError(403, 'Bad bridge token');
    // POST only: browsers always send Origin on a POST, and the page posts every bridge call.
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
    try {
      const input = JSON.parse(await body(req, MAX_BRIDGE_BODY));
      if (path === '/bridge/next') return json(res, 200, { request: await bridge.next(input.session) });
      if (path === '/bridge/hello') {
        const accounts = Array.isArray(input.accounts) ? input.accounts.filter((a) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a)).slice(0, 1) : [];
        // The wallet's node and this proxy's node must be the same network: chain id, block 0 and
        // domain, as each reports them. Otherwise reads here would describe another chain than the
        // one the wallet signs for.
        const mine = await nodeNetwork();
        const theirs = input.identity ?? {};
        // On a pq128 network the 64-byte network id is the identity transactions sign: it must be
        // the same on both sides, and present on both or on neither.
        const same =
          input.chainId === mine.chainId &&
          theirs.chainId === mine.identity.chainId &&
          typeof theirs.domain === 'string' && theirs.domain === mine.identity.domain &&
          typeof theirs.genesisHash === 'string' && theirs.genesisHash === mine.identity.genesisHash &&
          (theirs.networkId ?? null) === (mine.identity.networkId ?? null);
        if (!same) {
          bridge.close('The wallet signs for another network');
          log(`bridge: refused, the wallet's network ${JSON.stringify(theirs)} is not this node's ${JSON.stringify(mine.identity)}`);
          return json(res, 409, { error: "The wallet's network is not this node's network" });
        }
        pq128 = typeof mine.identity.networkId === 'string';
        const state = { accounts, chainId: input.chainId };
        if (typeof input.session === 'string' && bridge.session?.id === input.session) {
          bridge.update(input.session, state);
          log(`bridge: wallet account ${accounts[0] ?? 'none'}`);
          return json(res, 200, { session: input.session });
        }
        const session = bridge.open(state);
        log(`bridge: connected, account ${accounts[0] ?? 'none'}, ${mine.identity.domainText ?? ''} chain ${BigInt(mine.chainId)}`);
        return json(res, 200, { session });
      }
      if (path === '/bridge/answer') {
        bridge.answer(input.session, input.id, input);
        return json(res, 200, { ok: true });
      }
      throw new HttpError(404, 'Not found');
    } catch (e) {
      if (e instanceof RpcRefusal) return json(res, 409, { error: e.message });
      throw e;
    }
  }

  const server = createServer(async (req, res) => {
    try {
      // A name other than the loopback address and port is refused (DNS rebinding).
      if (!hosts.includes(req.headers.host ?? '')) throw new HttpError(421, 'Wrong host');
      const path = new URL(req.url, origin).pathname;
      if (path.startsWith('/bridge/')) return await bridgeRoute(req, res, path);
      if (req.method === 'GET' && pages.has(path)) {
        const [content, type] = pages.get(path);
        res.writeHead(200, { 'content-type': type, ...PAGE_HEADERS });
        return res.end(content);
      }
      if (req.method === 'POST') return await rpc(req, res);
      throw new HttpError(404, 'Not found');
    } catch (e) {
      if (res.headersSent) return res.destroy();
      json(res, e instanceof HttpError ? e.status : 500, { error: e instanceof HttpError ? e.message : 'Internal error' });
    }
  });
  server.requestTimeout = 0;
  server.headersTimeout = 10_000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    origin,
    bridge,
    close: () =>
      new Promise((resolve) => {
        bridge.close('The proxy stopped');
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}
