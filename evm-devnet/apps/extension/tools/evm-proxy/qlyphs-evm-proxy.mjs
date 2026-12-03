#!/usr/bin/env node
/** Command line of the Qlyphs EVM signer proxy: forge and cast send through the Qlyphs wallet. */
import { randomBytes } from 'node:crypto';
import { startProxy } from './server.mjs';

// Usage: node qlyphs-evm-proxy.mjs --node <node RPC URL> [--port 4402]
// Then open the printed link in the browser that has the wallet, connect, and point tools at
// http://127.0.0.1:<port> with --unlocked --from <wallet address>.

function option(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}
const node = option('node');
const port = Number(option('port', '4402'));
if (!node || !Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Usage: qlyphs-evm-proxy --node <Qlyphs EVM node RPC URL> [--port 4402]');
  process.exit(2);
}
// A new token per run: only the page opened from this run's link can carry wallet answers.
const token = randomBytes(32).toString('base64url');
const proxy = await startProxy({ node, port, token, log: (line) => console.log(`[proxy] ${line}`) });
console.log(`Qlyphs EVM proxy on ${proxy.origin} (node ${node})`);
console.log(`Open this link in the browser with the Qlyphs wallet and connect: ${proxy.origin}/#${token}`);
console.log(`Then: forge create ... --rpc-url ${proxy.origin} --unlocked --from <wallet address> --broadcast`);
const stop = () => void proxy.close().then(() => process.exit(0));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
