# Qlyphs EVM signer proxy

Deploy and call contracts on a Qlyphs EVM network with Foundry (`forge`, `cast`), signing every
transaction with the Qlyphs wallet. The proxy holds no key. Qlyphs EVM networks accept only
transactions of type `0x51`, signed with ML-DSA-87, so no ECDSA tool or wallet can sign for them;
the proxy hands each transaction to the wallet, which builds it, shows it in its review and signs it
after you approve.

Development builds of the extension only: they are the ones that serve the Qlyphs EVM devnet and
install `window.qlyphsEvm` (see [the extension README](../../README.md#qlyphs-evm-devnet-development-build-only)).

## How it works

```
forge / cast ──JSON-RPC──▶ proxy (127.0.0.1:4402) ──reads──────────────▶ Qlyphs EVM node
                             │
                             └─ eth_sendTransaction ─▶ bridge page ─▶ window.qlyphsEvm ─▶ wallet review
```

- **Reads** (`eth_call`, `eth_estimateGas`, receipts, blocks, logs, ...) go to the node unchanged.
- **`eth_accounts`** answers the account the bridge page connected.
- **`eth_sendTransaction`** goes to the bridge page, a tab you open from the link the proxy prints.
  The page passes it to the wallet's provider like any site would. The wallet chooses the nonce and
  the fees, keeps the tool's gas limit (the node's estimate already includes the 124,704 gas of the
  ML-DSA-87 key and signature), shows the network, domain, sender, contract creation and its
  address or the call, value, fees, init code or calldata and the exact signing bytes, and signs only
  after approval. The tool gets the transaction hash and reads the receipt from the node.
- **Refused by name:** `eth_sign`, `personal_sign`, `eth_signTypedData*`, `eth_signTransaction`,
  `eth_sendRawTransaction` (an ECDSA-signed transaction included), node-side signers and chain
  switching. A legacy (`--legacy`), 0x1, 0x3 or 0x4 transaction, a gas price, an access list or blob
  fields are refused, never rewritten into a 0x51 transaction with other terms.

## Use

```sh
node apps/extension/tools/evm-proxy/qlyphs-evm-proxy.mjs --node http://127.0.0.1:8545 --port 4402
```

Open the printed link (`http://127.0.0.1:4402/#<token>`) in the browser that has the wallet, click
**Connect the wallet** and approve the connection. The port must be one of the build's dapp origins
(`http://127.0.0.1:4402` is one in the default development build). Then:

```sh
ADDR=<your Qlyphs EVM address, from the wallet>
forge create src/Counter.sol:Counter --constructor-args 41 "hello" \
  --rpc-url http://127.0.0.1:4402 --unlocked --from $ADDR --broadcast
cast send <contract> "increment(uint256)" 5 --rpc-url http://127.0.0.1:4402 --unlocked --from $ADDR
cast call <contract> "number()(uint256)" --rpc-url http://127.0.0.1:4402
```

Keep the bridge tab open while tools run. Approving or rejecting happens in the wallet window each
send opens; a rejection reaches the tool as error 4001.

## Limits

| What | Limit | Enforced by |
|---|---|---|
| Init code of a contract creation | 49,152 bytes (EIP-3860) | wallet, then node |
| Deployed code | 24,576 bytes (EIP-170) | node (the creation fails at gas estimation) |
| Calldata of a call | 61,440 bytes | wallet |
| One `eth_sendTransaction` request | 128 KiB of JSON; one open per page, one review per wallet | wallet provider |
| Encoded transaction | 131,072 bytes, key and signature included | wallet encoder, node |
| Tool request to the proxy | 1 MiB of JSON, batches of 20 | proxy |

One transaction is open at a time: until the previous one is in a block (or definitely refused), the
wallet refuses a new one. If the wallet loses the node's answer to a send, it keeps sending the same
signed bytes; the tool still has the hash and gets the receipt once the node has the transaction.

## Network binding

When the bridge page connects, the proxy compares its node with the wallet's: chain id, block 0 and
the domain (`qlyphs_networkIdentity`). Two networks can share a chain id and a genesis hash and differ
only in their domain; a proxy and a wallet on different ones refuse to work together. The wallet
itself checks its node's identity against its built-in network definition when a site connects,
before each review, while a review is open (it cancels the review if the node changes), before
signing, and before every resend.

## pq128 networks

On a pq128 network (the wallet build names one, see `docs/extension/PQ128.md`) the wallet signs
transaction v2 and the proxy works the same way, with these differences:

- **The account** the bridge reports is a handle (`0x51…`), the name the chain's registry gave the
  wallet's account. Use it as `--from`.
- **The network binding** also compares the 64-byte network id (`qlyphs_networkIdentity.networkId`)
  between the proxy's node and the wallet's.
- **Gas.** The wallet adds a binding to the recipient's identity and 2,100 gas for it on top of the
  tool's gas limit, and one more binding (2,100 each) for every account an ERC-20 `transfer`,
  `approve` or `transferFrom` names; the intrinsic gas of a transaction v2 is 107,090 plus calldata.
- **Deployments.** A pq128 contract's address is the handle the chain allocates when the creation
  runs, not `keccak256(rlp(sender, nonce))`, and the node's receipt has no `contractAddress`. The
  proxy reads the receipt of a creation it relayed through the wallet, which fills `contractAddress`
  with the handle it found for that exact transaction; until the wallet has read it, or while the
  wallet does not answer, that receipt is `null`, as for a transaction not yet in a block, so a tool
  never reads a successful creation without its address. A tool that predicts the address from the sender
  and nonce before the receipt gets the wrong one: deploy, read the address from the receipt, then
  call. A `forge script` that deploys and then calls the new contract in the same run sends its
  call to the predicted address; the wallet refuses it before any review, because no account is
  registered there, and forge stops with `error code -32603: Qlyphs: verification failed`
  (`outcome: not-submitted`, nothing signed). Split such a script: deploy, then run the calls with
  the address from the receipt.
- **Hashes.** The hash the tool gets is the transaction's alias, the value the node's `eth_*`
  methods know it by; it is not the keccak256 of the signed bytes.
- `CREATE2` is disabled on pq128 chains: a factory that uses it fails.

## Security

- Listens on 127.0.0.1 only and refuses another `Host` (DNS rebinding).
- JSON-RPC from a browser (any request with an `Origin` or `Sec-Fetch-Mode` header) is refused, and
  no CORS header is sent: a web page cannot drive the wallet through the proxy.
- Bridge calls need the per-run token from the link's fragment (never sent to a server) and the
  proxy's own origin. A new bridge page replaces the old one; requests it held fail.
- Holds no key, seed or signature, and never signs or builds a signed transaction.
