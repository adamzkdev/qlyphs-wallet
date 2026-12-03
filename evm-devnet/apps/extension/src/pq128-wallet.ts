/** The Qlyphs EVM (pq128) wallet as the background serves it: its state, receiving and its parts. */
import { toHex } from '../../../packages/chain/src/evm/pq128/bytes.ts';
import { encodeDescriptor, identityFingerprint, identityGroups } from '../../../packages/chain/src/evm/pq128/descriptor.ts';
import { signHedged } from '../../../packages/chain/src/evm/pq128/sign.ts';
import { plainStatement, REGISTER_CONTEXT } from '../../../packages/chain/src/evm/pq128/statement.ts';
import { accountIdentity, accountKeys, backedUp, master } from './pq128-masters.ts';
import type { Random } from './pq128-masters.ts';
import { Enrollment } from './pq128-enroll.ts';
import { Payments } from './pq128-send.ts';
import type { ActivityRecord, AttemptState, Profile, Pq128Store } from './pq128-store.ts';
import type { Pq128Chain } from './pq128-chain.ts';
import type { Sponsor } from './pq128-sponsor.ts';

/** Whether a wallet is inside the 128-bit post-quantum security claim of this release: only
 * masters created here from dice (SPEC-pq128 17.6, `wallet.claim_profiles`). */
export const insideClaim = (profile: Profile, restored: boolean): boolean => profile === 'W1-dice' && !restored;

export interface Pq128View {
  readonly network: { name: string; chainId: number; depth: number };
  readonly wallets: {
    id: string;
    profile: Profile;
    restored: boolean;
    insideClaim: boolean;
    phraseConfirmed: boolean;
    highestAccount: number;
    enrollment: AttemptState | null;
  }[];
  readonly enrolling: { id: string; state: AttemptState; reason?: string }[];
  readonly selected: null | {
    wallet: string;
    account: number;
    profile: Profile;
    insideClaim: boolean;
    /** False until the backups are confirmed: then nothing below came from the node. */
    backedUp: boolean;
    identity: string;
    identityGroups: string[];
    fingerprint: string;
    handle: string | null;
    registeredAt: string | null;
    balance: string | null;
  };
  readonly activity: Omit<ActivityRecord, 'raw'>[];
  /** Whether the node answered the selected account's reads (handle, record, balance). */
  readonly reachable: boolean;
  /** Why following what the wallet sent failed during this view, or null: a node can answer every
   * account read and still fail payment tracking (an answer of the wrong shape, for one). */
  readonly tracking: Pq128Tracking;
}

export interface Pq128Tracking {
  /** Payments: the statuses shown may be out of date. */
  readonly payments: string | null;
  /** Quick setups whose registration was sent. */
  readonly setups: string | null;
}
const TRACKED: Pq128Tracking = { payments: null, setups: null };

export class Pq128Wallet {
  readonly store: Pq128Store;
  readonly chain: Pq128Chain;
  readonly enrollment: Enrollment | null;
  readonly payments: Payments;
  private readonly random: Random;
  /** First-payment descriptors signed this session, by identity: one statement per key is enough. */
  private readonly descriptors = new Map<string, string>();

  constructor(store: Pq128Store, chain: Pq128Chain, sponsor: Sponsor | null, random: Random) {
    this.store = store;
    this.chain = chain;
    this.random = random;
    this.enrollment = sponsor ? new Enrollment(store, chain, sponsor, random) : null;
    this.payments = new Payments(store, chain, random);
  }

  /**
   * What the window shows. The selected account's identity is computed on the device; the node is
   * asked about it (handle, registration, balance) only once the master's backups are confirmed,
   * since a lookup would publish the identity (SPEC-pq128 17.6 W3 step 4). `tracking` carries the
   * outcome of the follows the caller ran before it.
   */
  async view(tracking: Pq128Tracking = TRACKED): Promise<Pq128View> {
    const s = await this.store.load();
    const n = this.chain.network;
    const attemptOf = (id?: string) => s.attempts.find((a) => a.id === id);
    let selected: Pq128View['selected'] = null;
    let reachable = true;
    if (s.selected) {
      const m = master(s, s.selected.master);
      const identity = await accountIdentity(this.store, m.id, s.selected.account);
      let handle: Uint8Array | null = null,
        height: bigint | null = null,
        balance: bigint | null = null;
      if (backedUp(m))
        try {
          const node = await this.chain.checked();
          handle = await node.resolve(identity);
          if (handle) [height, balance] = await Promise.all([node.record(handle).then((r) => r.height), node.balance(handle)]);
        } catch {
          reachable = false;
        }
      selected = {
        wallet: m.id, account: s.selected.account, profile: m.profile, insideClaim: insideClaim(m.profile, m.restored),
        backedUp: backedUp(m), identity: toHex(identity), identityGroups: identityGroups(identity), fingerprint: identityFingerprint(identity),
        handle: handle ? '0x' + toHex(handle) : null, registeredAt: height?.toString() ?? null, balance: balance?.toString() ?? null,
      };
    }
    return {
      network: { name: n.name, chainId: n.chainId, depth: n.pq128.depth },
      wallets: s.masters.map((m) => ({
        id: m.id, profile: m.profile, restored: m.restored, insideClaim: insideClaim(m.profile, m.restored),
        phraseConfirmed: m.phraseConfirmed, highestAccount: m.highestAccount, enrollment: attemptOf(m.attempt)?.state ?? null,
      })),
      enrolling: s.attempts
        .filter((a) => a.state !== 'CONSUMED')
        .map((a) => ({ id: a.id, state: a.state, ...(a.abandonedBecause ? { reason: a.abandonedBecause } : {}) })),
      selected,
      activity: (s.activity ?? []).map(({ raw: _raw, ...r }) => r),
      reachable,
      tracking: { payments: tracking.payments, setups: tracking.setups },
    };
  }

  /**
   * The text the user hands out to be paid (SPEC-pq128 19). Nothing derived from the master leaves
   * the device before its phrase backup is confirmed. A registered account gets a standing
   * descriptor once its registration is K blocks deep; an unregistered W1 account a first-payment
   * descriptor carrying its signed statement; a W3 account has none until its enrollment is done.
   */
  async receive(): Promise<{ kind: 'standing' | 'first-payment'; text: string } | { kind: 'none'; why: string }> {
    const s = await this.store.load();
    if (!s.selected) return { kind: 'none', why: 'Create or restore a wallet first.' };
    const m = master(s, s.selected.master);
    if (!backedUp(m)) return { kind: 'none', why: 'Confirm your recovery phrase first.' };
    const node = await this.chain.checked();
    const k = await accountKeys(this.store, m.id, s.selected.account);
    try {
      const handle = await node.resolve(k.identity);
      if (handle) {
        const [rec, head] = await Promise.all([node.record(handle), node.head()]);
        const deep = head - rec.height + 1n;
        if (deep < BigInt(this.chain.network.pq128.depth))
          return { kind: 'none', why: `Your account is registered. Its address appears once the registration is ${this.chain.network.pq128.depth} blocks deep.` };
        return { kind: 'standing', text: encodeDescriptor({ networkId: this.chain.networkId, handle, identity: k.identity, statement: null }) };
      }
      if (m.profile === 'W3-chain') return { kind: 'none', why: 'Your address appears once your quick setup is complete.' };
      const key = toHex(k.identity);
      let text = this.descriptors.get(key);
      if (!text) {
        const statement = plainStatement(this.chain.networkId, k.publicKey);
        const signature = signHedged(statement, k.secretKey, k.publicKey, REGISTER_CONTEXT, this.random);
        text = encodeDescriptor({ networkId: this.chain.networkId, handle: null, identity: k.identity, statement: { publicKey: k.publicKey, signature } });
        this.descriptors.set(key, text);
      }
      return { kind: 'first-payment', text };
    } finally {
      k.secretKey.fill(0);
    }
  }

  async select(walletId: string, account: number): Promise<void> {
    await this.store.update((s) => {
      const m = master(s, walletId);
      if (!Number.isSafeInteger(account) || account < 0 || account > m.highestAccount) throw Error('No such account');
      s.selected = { master: walletId, account };
    });
  }
}
