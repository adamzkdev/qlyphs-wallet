# Local pq128 network: the wallet end to end

Three small tools take a development build of the wallet from "a pq128 node runs on this machine" to
"a wallet account is registered, funded, and signs transfers, contract calls and deployments". They
are for local test networks only: they sign with a test key of the network's genesis.

On a pq128 network an account is a record in the chain's registry. A new key cannot send anything
until some funded account registers it, so a fresh network needs a first payer: these tools play that
role with a genesis key.

All three run with Node 24 or later, from the repository root, and only reach loopback addresses:

```sh
node --experimental-strip-types apps/extension/tools/pq128-local/<tool>.mjs ...
```

## 1. The network file

The wallet build signs for one network, named by a file. Its 64-byte network id never comes from a
node: give the value the genesis tool printed when you built the network (`pq-chain pq128-genesis`
prints `networkId`). The tool reads the rest from your node, compares the network id, and prints the
file:

```sh
node --experimental-strip-types apps/extension/tools/pq128-local/network-file.mjs \
  --node http://127.0.0.1:<rpc port> --network-id 0x<128 hex> \
  --sponsor http://127.0.0.1:59390 --depth 3 --confirmations 3 > local-network.json
```

| Option | Default | Meaning |
|---|---|---|
| `--name` | `Qlyphs EVM local` | What the wallet calls the network |
| `--depth` | 3 | K: blocks a reservation or registration must be deep before the wallet relies on it. A quick setup waits K blocks twice |
| `--confirmations` | 3 | Blocks before the wallet calls a transaction confirmed |
| `--follow-depth` | 100 | How deep the wallet keeps following a confirmed transaction |
| `--sponsor` | none | The onboarding sponsor's loopback origin (step 3); without it the wallet offers no quick setup |
| `--subsidy-gwei` | 2000000000 | The block subsidy the network's rules pay, for the wallet's mining display |

Review the file: it is what the wallet will pin.

## 2. The development build

```sh
QLYPHS_EXTENSION_EVM_NETWORK=$PWD/local-network.json \
QLYPHS_EXTENSION_EVM_RPC=http://127.0.0.1:<rpc port> \
QLYPHS_EXTENSION_OUTPUT=dist-local \
  pnpm --filter @qotc/wallet-extension build
```

Load `apps/extension/dist-local/chrome` unpacked. Only a development build accepts these variables;
mainnet and switchable builds refuse them. Create or unlock the wallet, then open **Qlyphs EVM
wallet**.

## 3. Register an account

A seed file holds the 32-byte seed (64 hex digits) of a funded key of your genesis, one of the seeds
you gave `pq-chain pq128-genesis`. Keep it out of any repository.

**Quick setup** needs the sponsor running:

```sh
node --experimental-strip-types apps/extension/tools/pq128-local/sponsor.mjs \
  --node http://127.0.0.1:<rpc port> --network local-network.json --seed-file genesis-key.seed \
  --port 59390 --qth 5
```

In the wallet choose **Quick setup**. The sponsor reserves a chain serial for the wallet's public
tag; the wallet waits K blocks, checks the reservation on chain, creates its key, and asks the sponsor
to register it; after K more blocks the account is ready with 5 QTH. The sponsor is trusted for
nothing: the wallet checks both steps on chain. It listens on 127.0.0.1 only, refuses another host
name and any web page, and stops after `--limit` registrations (default 100).

**Dice setup** needs no service. After the wallet shows its first-payment address (`qlyphs-id:…`),
pay it once:

```sh
node --experimental-strip-types apps/extension/tools/pq128-local/fund.mjs \
  --node http://127.0.0.1:<rpc port> --network local-network.json --seed-file genesis-key.seed \
  --to 'qlyphs-id:…' --qth 5
```

That payment registers the account (the registry's `registerAndCredit`, with the key and statement
the address carries). The same command pays a registered account's standing address with a transfer
bound to its identity.

## 4. Use it

- **Pay** a `qlyphs-id:` address from the wallet's screen.
- **Contract call or deployment**: the form under the payment fields, or any site on one of the
  build's dapp origins through `window.qlyphsEvm` (see `docs/extension/PROVIDER.md`). Every
  transaction opens the wallet's review.
- **Foundry**: `tools/evm-proxy` (see its README): `cast send` and `forge create` through the wallet.

## What each tool checks

Every tool compares the node with the network file before it signs (chain id, block 0, a `pq128/`
profile, the network id) and refuses another network. Transactions are built with the wallet's own
transaction v2 encoder and signed with fresh randomness; the node's answer must be the id the tool
computed. The seed is read from its file and never printed.
