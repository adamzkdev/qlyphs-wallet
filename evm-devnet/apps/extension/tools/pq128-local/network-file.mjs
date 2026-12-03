#!/usr/bin/env node
/** Writes the network file a development build of the wallet needs for a local pq128 network. */
import { loopback, nodeClient, nodeNetwork, option } from './lib.mjs';

// Usage:
//   node --experimental-strip-types network-file.mjs --node http://127.0.0.1:<rpc port> \
//     --network-id <0x + 128 hex, as `pq-chain pq128-genesis` printed it> \
//     [--name "Qlyphs EVM local"] [--depth 3] [--confirmations 3] [--follow-depth 100] \
//     [--sponsor http://127.0.0.1:59390] [--subsidy-gwei 2000000000] > network.json
//
// A wallet build signs for one network, named by this file: the wallet never takes its network from
// a node. So the 64-byte network id is given here from the genesis tool's output and only compared
// with the node's. The other values (chain id, domain, block 0, rule set) are read from the node
// the developer started, and printed for review.

const node = option('node');
const networkId = option('network-id');
const integer = (name, fallback, min, max) => {
  const n = Number(option(name, String(fallback)));
  if (!Number.isSafeInteger(n) || n < min || n > max) throw Error(`--${name} must be an integer from ${min} to ${max}`);
  return n;
};
if (!node || !networkId || !/^0x[0-9a-f]{128}$/.test(networkId)) {
  console.error('Usage: network-file.mjs --node <loopback RPC URL> --network-id <0x + 128 lowercase hex> [--name …] [--depth 3] [--confirmations 3] [--follow-depth 100] [--sponsor <loopback URL>] [--subsidy-gwei 2000000000]');
  process.exit(2);
}

const { chainId, genesis, identity } = await nodeNetwork(nodeClient(node));
if (identity?.networkId !== networkId) throw Error("The node reports another network id than the genesis tool's: this is not the network you built");
if (typeof identity.profile !== 'string' || !identity.profile.startsWith('pq128/')) throw Error('The node does not run a pq128 profile');
const sponsor = option('sponsor');
const network = {
  name: option('name', 'Qlyphs EVM local'),
  chainId,
  domain: identity.domainText,
  genesis: String(genesis).toLowerCase(),
  // Blocks before the wallet calls a transaction confirmed, and how deep it keeps following it.
  confirmations: integer('confirmations', 3, 1, 1000),
  followDepth: integer('follow-depth', 100, 1, 100_000),
  proofOfWork: {
    evmRules: identity.evmRules,
    subsidyMaturity: identity.subsidyMaturity,
    subsidyGwei: integer('subsidy-gwei', 2_000_000_000, 1, Number.MAX_SAFE_INTEGER),
  },
  pq128: {
    networkId,
    // K: blocks a reservation or a registration must be deep before the wallet relies on it. A quick
    // setup waits K blocks twice, so a local network uses a small value.
    depth: integer('depth', 3, 1, 1000),
    ...(sponsor ? { sponsor: loopback(sponsor, 'The sponsor') } : {}),
  },
};
console.log(JSON.stringify(network, null, 2));
