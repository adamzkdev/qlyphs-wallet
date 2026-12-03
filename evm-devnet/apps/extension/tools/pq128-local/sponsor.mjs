#!/usr/bin/env node
/** A loopback onboarding sponsor for a local pq128 network: reserves chain serials and registers wallet keys. */
import { createServer } from 'node:http';
import { fromHex, toHex } from '../../../../packages/chain/src/evm/pq128/bytes.ts';
import { encodeRegisterWithSerial, encodeReserveSerial, REGISTRY_BYTES } from '../../../../packages/chain/src/evm/pq128/registry.ts';
import { estimateGas, loadNetwork, loopback, nodeClient, option, registryReads, seedKey, testAccount } from './lib.mjs';

// Usage:
//   node --experimental-strip-types sponsor.mjs --node http://127.0.0.1:<rpc port> \
//     --network <the wallet build's network file> --seed-file <32-byte hex seed of a funded genesis key> \
//     [--port 59390] [--qth 5] [--limit 100]
//
// The wallet's quick setup asks its sponsor for two things (SPEC-pq128 6.9): to reserve a chain
// serial for the wallet's public owner tag, and later to register the wallet's key under that serial,
// with a first balance. A sponsor is trusted for nothing: the wallet checks both on chain. This one
// is for local test networks: it pays from a genesis test key, to anyone who can reach its loopback
// port, up to `--limit` registrations.

const MAX_BODY = 32 * 1024;
const QTH = 10n ** 18n;

const node = option('node');
const networkFile = option('network');
const seedFile = option('seed-file');
const port = Number(option('port', '59390'));
const value = BigInt(option('qth', '5')) * QTH;
const limit = Number(option('limit', '100'));
if (!node || !networkFile || !seedFile || !Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(limit)) {
  console.error('Usage: sponsor.mjs --node <loopback RPC URL> --network <network file> --seed-file <seed file> [--port 59390] [--qth 5] [--limit 100]');
  process.exit(2);
}

const rpc = nodeClient(node);
const network = await loadNetwork(networkFile, rpc);
const registry = registryReads(rpc);
const account = await testAccount(rpc, network, seedKey(seedFile), registry);
const handle = '0x' + toHex(account.handle);
const log = (line) => console.log(`[sponsor] ${line}`);

/** Reservations by owner tag, kept while this process runs: a wallet that asks again (its request
 * timed out while the block was mined) gets the same reservation, never a second one. */
const reservations = new Map();
/** Registrations by serial: the transaction sent for it, so a repeated request sends nothing new
 * while that transaction can still land. */
const registrations = new Map();
/** The first serial index not seen reserved yet; serials are numbered from 1 in reservation order. */
let scanned = 1n;

async function reserve(tag) {
  const input = encodeReserveSerial(tag);
  const sent = await account.send({ to: REGISTRY_BYTES, input, gasLimit: await estimateGas(rpc, account.handle, REGISTRY_BYTES, 0n, input) });
  const receipt = await account.receipt(sent.alias);
  if (receipt.status !== '0x1') throw Error('The reservation reverted');
  // The registry numbered it; the receipt does not say which number. It is the reserved serial with
  // this tag and this reserver whose reservation context names this transaction.
  for (let i = scanned; ; i++) {
    const s = await registry.serial(i);
    if (s.state === 0) break;
    scanned = i + 1n;
    if (toHex(s.ownerTag) !== toHex(tag) || toHex(s.reserver) !== toHex(account.handle)) continue;
    const context = await rpc('qlyphs_getSerialContext', ['0x' + i.toString(16)]);
    if (context?.txid === sent.txid) return { serial: i.toString(), sponsor: handle, txid: sent.txid };
  }
  throw Error('The reservation was included but its serial was not found');
}

async function register(serial, identity, publicKey, signature) {
  const earlier = registrations.get(serial);
  if (earlier) {
    // Still pending or included: the same answer. Gone (a reorganization, a dropped transaction)
    // with the serial not consumed: a new transaction, as the wallet asks for.
    const known = (await rpc('eth_getTransactionByHash', [earlier.alias]).catch(() => null)) !== null;
    if (known || (await registry.serial(BigInt(serial))).state === 2) return { txid: earlier.txid };
  }
  if (registrations.size >= limit && !earlier) throw Error('This sponsor reached its registration limit');
  const input = encodeRegisterWithSerial(BigInt(serial), identity, publicKey, signature);
  // An estimate that fails means the registry would refuse it (another reserver, a bad statement).
  const gasLimit = await estimateGas(rpc, account.handle, REGISTRY_BYTES, value, input);
  const sent = await account.send({ to: REGISTRY_BYTES, value, input, gasLimit });
  registrations.set(serial, sent);
  return { txid: sent.txid };
}

async function answer(body) {
  const m = JSON.parse(body);
  if (m === null || typeof m !== 'object') throw Error('Invalid request');
  if (m.method === 'reserveSerial') {
    const tag = fromHex(m.ownerTag, 32);
    const key = toHex(tag);
    if (!reservations.has(key)) {
      const pending = reserve(tag);
      reservations.set(key, pending);
      // A failed reservation is forgotten, so the wallet's next request tries again.
      pending.catch(() => reservations.delete(key));
    }
    const r = await reservations.get(key);
    log(`reserved serial ${r.serial} for tag ${key.slice(0, 16)}…`);
    return r;
  }
  if (m.method === 'registerWithSerial') {
    if (typeof m.serial !== 'string' || !/^[1-9][0-9]{0,19}$/.test(m.serial)) throw Error('Invalid serial');
    const r = await register(m.serial, fromHex(m.identity, 64), fromHex(m.publicKey, 2592), fromHex(m.signature, 4627));
    log(`registration of serial ${m.serial} sent: ${r.txid.slice(0, 18)}…`);
    return r;
  }
  throw Error('Unknown method');
}

const origin = `http://127.0.0.1:${port}`;
const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
const server = createServer(async (req, res) => {
  const reply = (status, o) => res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(o));
  try {
    // Only this loopback name (DNS rebinding), only JSON posts, and no web page: a page's request
    // names its http(s) origin, the wallet's names its extension origin.
    if (!hosts.includes(req.headers.host ?? '')) return reply(421, { error: 'Wrong host' });
    if (req.method !== 'POST') return reply(405, { error: 'POST only' });
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) return reply(415, { error: 'JSON required' });
    if (req.headers.origin !== undefined && !/^(chrome|moz)-extension:\/\//.test(req.headers.origin)) return reply(403, { error: 'Web pages are refused' });
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > MAX_BODY) return reply(413, { error: 'Request too large' });
    }
    reply(200, await answer(body));
  } catch (e) {
    // The node's and the tool's own words: this is a local development service.
    reply(500, { error: String(e?.message ?? e).slice(0, 300) });
  }
});
server.headersTimeout = 10_000;
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', resolve);
});
log(`${origin} sponsors from ${handle} on ${network.name} (chain ${network.chainId}), ${value / QTH} QTH per registration`);
log(`the wallet build's network file must name it: "pq128": { ..., "sponsor": "${loopback(origin, 'sponsor')}" }`);
const stop = () => server.close(() => process.exit(0));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
