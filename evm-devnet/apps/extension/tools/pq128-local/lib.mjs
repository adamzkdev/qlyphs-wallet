/** Shared by the local pq128 tools: the node client, the network check, and a transaction v2 signer for a test key. */
import { readFileSync } from 'node:fs';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { fromHex, toHex } from '../../../../packages/chain/src/evm/pq128/bytes.ts';
import { keyIdentity } from '../../../../packages/chain/src/evm/pq128/qkg1.ts';
import {
  decodeRecord, decodeResolve, decodeSerial, encodeRecord, encodeResolve, encodeSerial, REGISTRY,
} from '../../../../packages/chain/src/evm/pq128/registry.ts';
import { signHedged } from '../../../../packages/chain/src/evm/pq128/sign.ts';
import { TX_CONTEXT, txV2Alias, txV2Envelope, txV2Id, txV2SigningBytes } from '../../../../packages/chain/src/evm/pq128/tx-v2.ts';

// Test networks only. The key these tools sign with is a genesis key of a local network, made from
// a 32-byte seed the developer generated (`pq-chain pq128-genesis` takes the same seeds). It is read
// from a file named on the command line and never printed. The transactions are built with the
// wallet's own encoder, so a local run exercises the same bytes the wallet signs.

const RPC_TIMEOUT_MS = 15_000;

export function option(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

/** A loopback http URL without credentials or path: local tools never reach another host. */
export function loopback(url, what) {
  const u = new URL(url);
  if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || u.username || u.password)
    throw Error(`${what} must be a loopback http URL (127.0.0.1, localhost or [::1])`);
  return u.origin;
}

/** JSON-RPC calls to one node; a node error is thrown with its code and message. */
export function nodeClient(url) {
  const origin = loopback(url, 'The node');
  let id = 1;
  return async function rpc(method, params = []) {
    const r = await fetch(origin, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    const answer = await r.json();
    if (answer.error) throw Object.assign(Error(`${method}: ${String(answer.error.message).slice(0, 300)}`), { code: answer.error.code });
    return answer.result;
  };
}

/** The node's own account of its network: chain id, block 0, and its reported identity. */
export async function nodeNetwork(rpc) {
  const [chainId, genesis, identity] = await Promise.all([
    rpc('eth_chainId'),
    rpc('eth_getBlockByNumber', ['0x0', false]),
    rpc('qlyphs_networkIdentity'),
  ]);
  return { chainId: Number(BigInt(chainId)), genesis: genesis.hash, identity };
}

/** A wallet network file (the one a development build is made with), checked against the node: a
 * tool pointed at another network than its file names refuses to sign anything. */
export async function loadNetwork(file, rpc) {
  const n = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof n?.pq128?.networkId !== 'string' || !/^0x[0-9a-f]{128}$/.test(n.pq128.networkId)) throw Error('The network file names no pq128 network id');
  const node = await nodeNetwork(rpc);
  if (
    node.chainId !== n.chainId ||
    String(node.genesis).toLowerCase() !== n.genesis ||
    node.identity?.networkId !== n.pq128.networkId ||
    typeof node.identity?.profile !== 'string' ||
    !node.identity.profile.startsWith('pq128/')
  )
    throw Error('The node is not the network of this network file');
  return n;
}

/** The ML-DSA-87 key of a 32-byte seed (FIPS 204 key generation, as the chain's genesis tool makes
 * its test keys) with its identity. */
export function seedKey(file) {
  const seed = fromHex(readFileSync(file, 'utf8').trim(), 32);
  try {
    const { publicKey, secretKey } = ml_dsa87.keygen(seed);
    return { publicKey, secretKey, identity: keyIdentity(publicKey) };
  } finally {
    seed.fill(0);
  }
}

/** The registry views the tools read, decoded by the wallet's own decoders. */
export function registryReads(rpc) {
  const view = async (data) => fromHex(await rpc('eth_call', [{ to: REGISTRY, data: '0x' + toHex(data) }, 'latest']));
  return {
    resolve: async (identity) => decodeResolve(await view(encodeResolve(identity))),
    record: async (handle) => decodeRecord(await view(encodeRecord(handle))),
    serial: async (index) => decodeSerial(await view(encodeSerial(index))),
  };
}

/** The node's estimate plus a fifth, as the wallet sets a gas limit for a call that runs code. */
export async function estimateGas(rpc, from, to, value, input) {
  const estimate = BigInt(
    await rpc('eth_estimateGas', [{ from: '0x' + toHex(from), to: '0x' + toHex(to), value: '0x' + value.toString(16), data: '0x' + toHex(input) }, 'latest']),
  );
  return estimate + estimate / 5n;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The account of `key` on the network: its handle read from the registry, and a `send` that signs
 * one transaction v2 at a time (the node's pending nonce, twice the base fee plus the tip) and
 * returns once the node accepted it, with the alias checked against the wallet's own computation.
 */
export async function testAccount(rpc, network, key, registry) {
  const handle = await registry.resolve(key.identity);
  if (!handle) throw Error('This key has no account on the network: it must be a funded key of the genesis');
  const networkId = fromHex(network.pq128.networkId, 64);
  let queue = Promise.resolve();
  async function sendNow({ to, value = 0n, input = new Uint8Array(), bindings = [], gasLimit }) {
    const [count, latest, tip] = await Promise.all([
      rpc('eth_getTransactionCount', ['0x' + toHex(handle), 'pending']),
      rpc('eth_getBlockByNumber', ['latest', false]),
      rpc('eth_maxPriorityFeePerGas'),
    ]);
    const nonce = BigInt(count);
    const tx = {
      networkId, chainId: BigInt(network.chainId), sender: handle, senderIdentity: key.identity, nonce,
      maxPriorityFeePerGas: BigInt(tip), maxFeePerGas: 2n * BigInt(latest.baseFeePerGas) + BigInt(tip), gasLimit, to, value, input, bindings,
    };
    const raw = txV2Envelope(tx, signHedged(txV2SigningBytes(tx), key.secretKey, key.publicKey, TX_CONTEXT));
    const txid = txV2Id(raw);
    const alias = txV2Alias(handle, nonce, txid);
    const answer = await rpc('eth_sendRawTransaction', ['0x' + toHex(raw)]);
    if (answer !== alias) throw Error('The node answered another transaction id');
    return { txid: '0x' + toHex(txid), alias };
  }
  return {
    handle,
    /** Sends are serialized: each takes the nonce the node reports after the previous one. */
    send: (tx) => (queue = queue.then(() => sendNow(tx), () => sendNow(tx))),
    /** The receipt once the transaction is in a block. */
    async receipt(alias, ms = 300_000) {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(1000)) {
        const r = await rpc('eth_getTransactionReceipt', [alias]).catch(() => null);
        if (r) return r;
      }
      throw Error('The transaction was not included in time');
    },
  };
}
