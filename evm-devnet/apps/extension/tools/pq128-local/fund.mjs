#!/usr/bin/env node
/** Pays a wallet address on a local pq128 network from a funded test key: the first payment registers a new account. */
import { fromHex, toHex } from '../../../../packages/chain/src/evm/pq128/bytes.ts';
import { parseDescriptor, paymentRoute } from '../../../../packages/chain/src/evm/pq128/descriptor.ts';
import { BINDING_GAS, TRANSFER_GAS } from '../../../../packages/chain/src/evm/pq128/intrinsic-gas.ts';
import { encodeRegisterAndCredit, REGISTRY_BYTES } from '../../../../packages/chain/src/evm/pq128/registry.ts';
import { estimateGas, loadNetwork, nodeClient, option, registryReads, seedKey, testAccount } from './lib.mjs';

// Usage:
//   node --experimental-strip-types fund.mjs --node http://127.0.0.1:<rpc port> \
//     --network <the wallet build's network file> --seed-file <32-byte hex seed of a funded genesis key> \
//     --to <qlyphs-id:… address copied from the wallet> [--qth 5]
//
// A dice wallet has no account on the chain until someone pays its first-payment address: that
// payment calls the registry's registerAndCredit with the key and the statement the address carries.
// This tool is that payer for a local test network. It follows the wallet's own rules for an address
// (SPEC-pq128 19.2, 19.3): a registered identity is paid by a transfer bound to its handle, an
// unregistered one only through its statement.

const QTH = 10n ** 18n;
const node = option('node');
const networkFile = option('network');
const seedFile = option('seed-file');
const to = option('to');
const value = BigInt(option('qth', '5')) * QTH;
if (!node || !networkFile || !seedFile || !to) {
  console.error('Usage: fund.mjs --node <loopback RPC URL> --network <network file> --seed-file <seed file> --to <qlyphs-id:…> [--qth 5]');
  process.exit(2);
}

const rpc = nodeClient(node);
const network = await loadNetwork(networkFile, rpc);
const registry = registryReads(rpc);
const account = await testAccount(rpc, network, seedKey(seedFile), registry);
const descriptor = parseDescriptor(to.trim(), fromHex(network.pq128.networkId, 64));
const [registeredAt, head, record] = await Promise.all([
  registry.resolve(descriptor.identity),
  rpc('eth_blockNumber').then(BigInt),
  descriptor.handle ? registry.record(descriptor.handle) : null,
]);
// Depth 1: on a network the developer runs, a registration is relied on as soon as it is in a block.
const route = paymentRoute(descriptor, { registeredAt, record, head }, 1);
let sent;
if (route.kind === 'bound-transfer')
  sent = await account.send({
    to: route.handle, value, bindings: [{ handle: route.handle, identity: descriptor.identity }], gasLimit: TRANSFER_GAS + BINDING_GAS,
  });
else {
  const input = encodeRegisterAndCredit(descriptor.identity, descriptor.statement.publicKey, descriptor.statement.signature);
  sent = await account.send({ to: REGISTRY_BYTES, value, input, gasLimit: await estimateGas(rpc, account.handle, REGISTRY_BYTES, value, input) });
}
console.log(`${route.kind === 'bound-transfer' ? 'payment' : 'registration and first payment'} sent: ${sent.alias}`);
const receipt = await account.receipt(sent.alias);
if (receipt.status !== '0x1') {
  console.error('The transaction was included and failed.');
  process.exit(1);
}
const handle = await registry.resolve(descriptor.identity);
console.log(`included in block ${BigInt(receipt.blockNumber)}; the account is ${handle ? '0x' + toHex(handle) : 'not registered'} with ${value / QTH} QTH more`);
