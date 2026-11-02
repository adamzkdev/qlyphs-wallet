# Integrating a site with Qlyphs Wallet

Qlyphs Wallet is a non-custodial wallet for the Quantus network. Users have it as a browser extension
or as a web page, [keys.qlyphs.com](https://keys.qlyphs.com). Your site talks to both through one
interface, `QlyphsProvider`. This guide covers what most sites need: connect an account, send QTC and
sign a user in. Full contract: [provider](extension/PROVIDER.md).

## Before you start

- **Your origin must be on the wallet's list.** The list is compiled into each wallet build, as exact
  origins, so a new origin takes a wallet release: ask the Qlyphs team. Today's non-Qlyphs origins are
  `https://x.rhea.finance` and `https://app.rhea.finance`. Elsewhere `window.qlyphs` does not exist and
  the web wallet refuses to talk to the page. Being listed only lets a site ask: each user still
  approves the connection, and every transaction, in the wallet.
- **The wallet signs for Quantus only.** It holds an ML-DSA-87 key and signs Quantus transactions. It
  does not sign NEAR, Ethereum or Solana transactions, and it never signs arbitrary bytes.

## Install

```sh
npm install @qlyphs/sdk @qlyphs/keys-sdk @qlyphs/provider
```

| Package | What it gives you |
| --- | --- |
| `@qlyphs/sdk` | wallet detection, address and amount helpers, the indexer client for your server |
| `@qlyphs/keys-sdk` | the web wallet popup, as a `QlyphsProvider` |
| `@qlyphs/provider` | the types and error codes: `WalletAccount`, `SubmittedTransaction`, `QlyphsProvider` |

## Connect

Use the extension when it is there and the web wallet otherwise. The web wallet opens a popup, and
browsers only allow that during a click, so **call `request` directly in the click handler, before any
`await`**.

```ts
import { detectWallet } from '@qlyphs/sdk';
import { createKeysProvider } from '@qlyphs/keys-sdk';
import type { WalletAccount } from '@qlyphs/provider';

const QUANTUS_MAINNET = '0xfb5487c0be6ae4ade2d41d16e50465129861636c2b8d61fa94d7a19631626fba';
const provider = detectWallet() ?? createKeysProvider();
let account: WalletAccount;

connectButton.onclick = async () => {
  // `request` returns `unknown`, so TypeScript needs the result type named.
  [account] = (await provider.request({ method: 'connect' })) as WalletAccount[];
  if (account.genesis !== QUANTUS_MAINNET) throw new Error('The wallet is on another network');
  // account.owner: 0x account ID. account.address: the `qz…` address to display.
};
```

Follow changes with `provider.on?.('stateChanged', ({ accounts, connected }) => …)`, which returns a
cleanup function. With the web wallet, `connected: true` comes from a cached snapshot: use it for
display, never as proof of who the user is.

## Send QTC

```ts
import { accountIdFromAddress, toBaseUnits } from '@qlyphs/sdk';
import type { SubmittedTransaction } from '@qlyphs/provider';

const to = accountIdFromAddress(depositAddress); // `qz…` to 0x account ID; throws on a bad checksum
const amount = toBaseUnits('0.1', 12);           // QTC has 12 decimals: '100000000000'

sendButton.onclick = async () => {
  const sent = (await provider.request({
    method: 'requestTransaction',
    params: { owner: account.owner, genesis: account.genesis, command: { kind: 'sendQtc', to, amount } },
  })) as SubmittedTransaction;
  // sent.hash, and sent.status: 'submitted' or 'broadcast-uncertain'
};
```

The same click rule applies, so compute `to` and `amount` first. The user reviews the recipient, the
amount and the network fee in the wallet. Your site never sees a key or a recovery phrase.

A returned hash means the wallet sent the transaction. It does not mean the transaction is in a block
or final. Save the hash before anything else, then follow it (see [Read chain data](#read-chain-data)).

## Handle errors

Errors carry `code`, and `outcome` for writes. Read those fields, never the message, and do not use
`instanceof` across packages, since each package bundles its own copy of the error class.

| `error.outcome` | Meaning | What to do |
| --- | --- | --- |
| `'not-submitted'` | Nothing was sent. | Show the error. The user may try again. |
| `'unknown'` | The reply was lost. **The payment may have been sent.** | Do not offer a new payment. Tell the user to check the wallet history. |
| absent | The wallet did not say. | Treat a write as `'unknown'`. |

Never resend a payment automatically. `outcome` decides this, whatever the code: `DISCONNECTED`,
`CONTEXT_CHANGED`, `TIMEOUT` and `ABORTED` can all end a write that may have gone through.

| `error.code` | Usual cause |
| --- | --- |
| `USER_REJECTED` | The user declined in the wallet. Not a failure to report. |
| `UNAUTHORIZED` | The site is not connected, or the wallet is locked or not set up. Ask to connect again. |
| `UNAVAILABLE` | The browser blocked the popup (`request` ran after an `await`), or a service is down. |
| `DISCONNECTED` | The user closed the web wallet popup. |
| `NETWORK_MISMATCH` | `genesis` is not the wallet's network. |
| `VERIFICATION_FAILED` | A wallet check failed. `error.reason`, when present, says which. |

The others are in [Stable errors](extension/PROVIDER.md#stable-errors).

## Sign a user in

To prove to your server that a user owns an account, without moving funds, your server issues a
challenge and the site passes it to the wallet:

```ts
const proof = await provider.request({ method: 'signSessionChallenge', params: { challenge } });
// proof: { signature, publicKey }. Your server verifies them; the page proves nothing by itself.
```

Sessions last at most 15 minutes. The challenge format and what your server must check are in
[Site sign-in](extension/PROVIDER.md#site-sign-in). The signature is ML-DSA-87, under the context
`QLYPHS_SITE_SESSION_V1`.

## Read chain data

Read from **your server**. The Qlyphs indexer does not answer browsers on other origins, by design.

```ts
import { createIndexerClient, waitForTransaction } from '@qlyphs/sdk';

const indexer = createIndexerClient({
  baseUrl: 'https://indexer.qlyphs.com',
  expectedGenesis: QUANTUS_MAINNET,
});
const seen = await waitForTransaction(indexer, sent.hash, {
  explorerBaseUrl: 'https://qlyphs.com/explorer',
  network: 'mainnet',
});
```

A page can read the node directly: `https://rpc.qlyphs.com` accepts any origin.

## Test

Wallet builds only accept the listed HTTPS origins on mainnet, so `localhost` cannot reach a real
mainnet wallet. Use a fake provider for unit tests and local work:

```ts
const account = {
  owner: '0x' + '11'.repeat(32),
  address: 'qz…',
  genesis: QUANTUS_MAINNET,
};
const fakeProvider = {
  version: 1,
  async request({ method }) {
    if (method === 'connect' || method === 'accounts') return [account];
    if (method === 'requestTransaction') return { hash: '0x' + '22'.repeat(32), status: 'submitted' };
    throw Object.assign(new Error('Unsupported'), { code: 'UNSUPPORTED_METHOD', outcome: 'not-submitted' });
  },
};
```

For a real run, use a listed origin. If you need a stable preview hostname listed, send it to the
Qlyphs team; wildcards are not possible. Try a small amount of QTC first.

## Checklist

- [ ] Your production origins are listed, exactly (scheme and host).
- [ ] `request` runs directly in the click handler, before any `await`.
- [ ] `account.genesis` is checked before any write.
- [ ] Payment code branches on `error.outcome` and never resends by itself.
- [ ] The hash is saved as soon as it returns, and followed until final.
- [ ] Indexer calls come from your server.
- [ ] Your UI says the wallet signs Quantus transactions only.
