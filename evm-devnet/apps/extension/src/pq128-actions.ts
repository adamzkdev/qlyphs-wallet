/** The wallet window's Qlyphs EVM (pq128) requests, checked and answered by the background. */
import { DICE_GROUPS } from '../../../packages/chain/src/evm/pq128/dice.ts';
import { Pq128Chain } from './pq128-chain.ts';
import type { Pq128Network } from './pq128-chain.ts';
import { storeCipher } from './pq128-cipher.ts';
import { addAccount, confirmBackup, confirmationPositions, corrections, createFromDice, phraseOf, recover, DEEP_RECOVERY_MAX } from './pq128-masters.ts';
import { pq128Failure } from './pq128-copy.ts';
import { httpSponsor } from './pq128-sponsor.ts';
import { Pq128Store } from './pq128-store.ts';
import type { StoreArea } from './pq128-store.ts';
import { Pq128Wallet } from './pq128-wallet.ts';

export interface Pq128Context {
  readonly network: Pq128Network;
  /** The unlocked wallet's owner, whose store this is. */
  readonly owner: string;
  /** Names one unlock: objects of an earlier unlock are never reused. */
  readonly session: string;
  /** A copy of the unlocked wallet's secret; the store cipher wipes it after use. */
  readonly secret: () => Uint8Array;
  readonly area: StoreArea;
  readonly fetcher?: typeof fetch;
}

const random = (b: Uint8Array): Uint8Array => crypto.getRandomValues(b as Uint8Array<ArrayBuffer>);
const wallets = new Map<string, Pq128Wallet>();

/** One wallet object per unlock, so its per-attempt locks and signed descriptors are shared. The
 * background also takes it for site requests (pq128-site.ts), which run under the same unlock. */
export function walletFor(ctx: Pq128Context): Pq128Wallet {
  const key = ctx.owner + ':' + ctx.session;
  let w = wallets.get(key);
  if (!w) {
    wallets.clear();
    const fetcher = ctx.fetcher ?? ((u: RequestInfo | URL, i?: RequestInit) => fetch(u, i));
    const store = new Pq128Store('pq128:' + ctx.owner, ctx.area, storeCipher(ctx.secret, ctx.owner));
    const sponsor = ctx.network.pq128.sponsor ? httpSponsor(ctx.network.pq128.sponsor, fetcher) : null;
    w = new Pq128Wallet(store, new Pq128Chain(ctx.network, fetcher), sponsor, random);
    wallets.set(key, w);
  }
  return w;
}

function only(m: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(m).some((k) => !keys.includes(k))) throw Error('Invalid request');
}
const str = (v: unknown, max: number, what = 'request'): string => {
  if (typeof v !== 'string' || v.length > max) throw Error(`Invalid ${what}`);
  return v;
};
/** A follow's failure as the window shows it: the error's own words, bounded. */
const trackingFailure = (e: unknown): string => {
  const shown = pq128Failure(e);
  return (shown instanceof Error && shown.message ? shown.message : String(shown)).slice(0, 300);
};
const id = (v: unknown): string => {
  if (typeof v !== 'string' || !/^[0-9a-f]{32}$/.test(v)) throw Error('Invalid wallet');
  return v;
};

export async function pq128Action(m: Record<string, unknown>, ctx: Pq128Context): Promise<unknown> {
  const w = walletFor(ctx);
  switch (m.action) {
    case 'pq128-view':
      only(m, ['action']);
      // Each view also follows what the wallet sent: payments, settled ones included, and enrollments
      // that sent their registration, finished ones included. A failure of either is reported as a
      // tracking failure of its own, apart from whether the node answers the account reads: a node
      // can answer those and still fail a follow.
      return w.view({
        payments: await w.payments.follow().then(() => null, trackingFailure),
        setups: (await w.enrollment?.followAll().then(() => null, trackingFailure)) ?? null,
      });
    case 'pq128-create-dice': {
      only(m, ['action', 'groups']);
      if (!Array.isArray(m.groups) || m.groups.length !== DICE_GROUPS) throw Error('Enter all 30 groups');
      const created = await createFromDice(w.store, m.groups.map((g) => str(g, 16, 'group')), random);
      return { wallet: created.id };
    }
    case 'pq128-phrase':
      only(m, ['action', 'wallet']);
      return { words: await phraseOf(w.store, id(m.wallet)), confirm: confirmationPositions(random) };
    case 'pq128-confirm': {
      only(m, ['action', 'wallet', 'answers', 'capsuleKept']);
      if (!Array.isArray(m.answers) || m.answers.length > 8) throw Error('Invalid answers');
      const answers = m.answers.map((a) => {
        const x = a as { position?: unknown; word?: unknown };
        if (!Number.isSafeInteger(x.position) || (x.position as number) < 0 || (x.position as number) > 35) throw Error('Invalid answers');
        return { position: x.position as number, word: str(x.word, 16, 'word') };
      });
      await confirmBackup(w.store, id(m.wallet), answers, m.capsuleKept === true);
      return true;
    }
    case 'pq128-enroll-start':
      only(m, ['action']);
      if (!w.enrollment) throw Error('This build has no onboarding sponsor');
      return { attempt: await w.enrollment.start() };
    case 'pq128-enroll-advance':
      only(m, ['action', 'attempt']);
      if (!w.enrollment) throw Error('This build has no onboarding sponsor');
      return w.enrollment.advance(id(m.attempt));
    case 'pq128-enroll-reserve':
      only(m, ['action', 'attempt']);
      if (!w.enrollment) throw Error('This build has no onboarding sponsor');
      await w.enrollment.reserve(id(m.attempt));
      return true;
    case 'pq128-capsule':
      only(m, ['action', 'wallet']);
      if (!w.enrollment) throw Error('This build has no onboarding sponsor');
      return { capsule: await w.enrollment.capsule(id(m.wallet)) };
    case 'pq128-recover': {
      only(m, ['action', 'phrase', 'profile', 'capsule', 'deep']);
      if (m.profile !== 'W1-dice' && m.profile !== 'W3-chain') throw Error('Say how this phrase was made');
      const deep = m.deep === undefined ? undefined : Number(m.deep);
      if (deep !== undefined && (!Number.isSafeInteger(deep) || deep < 0 || deep > DEEP_RECOVERY_MAX)) throw Error('Invalid depth');
      const capsule = m.capsule === undefined || m.capsule === '' ? undefined : str(m.capsule, 1024, 'enrollment code');
      const r = await recover(w.store, w.chain, { phrase: str(m.phrase, 1024, 'phrase'), profile: m.profile, ...(capsule ? { capsule } : {}), ...(deep !== undefined ? { deep } : {}) }, random);
      if (r.capsule && w.enrollment) await w.enrollment.resume(r.master.id, r.capsule);
      return { wallet: r.master.id, accounts: r.accounts };
    }
    case 'pq128-corrections':
      only(m, ['action', 'phrase']);
      return corrections(w.chain, str(m.phrase, 1024, 'phrase'));
    case 'pq128-receive':
      only(m, ['action']);
      return w.receive();
    case 'pq128-add-account': {
      only(m, ['action', 'wallet']);
      return { account: await addAccount(w.store, id(m.wallet)) };
    }
    case 'pq128-select':
      only(m, ['action', 'wallet', 'account']);
      await w.select(id(m.wallet), Number(m.account));
      return true;
    case 'pq128-prepare': {
      only(m, ['action', 'to', 'value']);
      const value = str(m.value, 80, 'amount');
      if (!/^[1-9][0-9]{0,77}$/.test(value)) throw Error('Enter an amount above zero');
      return w.payments.prepare(str(m.to, 16384, 'address'), BigInt(value));
    }
    case 'pq128-approve':
      only(m, ['action', 'signingBytes']);
      return w.payments.approve(str(m.signingBytes, 300_000, 'review'));
    case 'pq128-tx': {
      // One transaction by its alias, followed first: what a review window shows after approval.
      only(m, ['action', 'alias']);
      const alias = str(m.alias, 66, 'transaction');
      const tracking = await w.payments.follow().then(() => null, trackingFailure);
      const found = (await w.store.load()).activity?.find((r) => r.alias === alias);
      if (!found) throw Error('Unknown transaction');
      const { raw: _raw, ...record } = found;
      return { record, tracking, confirmations: ctx.network.confirmations };
    }
    default:
      throw Error('Unsupported UI operation');
  }
}
