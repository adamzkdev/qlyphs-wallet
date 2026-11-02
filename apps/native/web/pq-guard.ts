/** The wallet's use of witness attestations: purchases from whole finalized bundles; lot mints, mint
 * sessions, fee quotes and curve trades from views of the records each one reads. Trust pins MUST be
 * compiled into the installed wallet, not accepted from an API response or from a page message. */
import { fromHex, hex, requireThat } from '../../../packages/native/src/codec.ts';
import type { CurveV3Rules } from '../../../packages/native/src/curve-v3.ts';
import {
  balanceOf,
  progressiveLot,
  progressiveProfile,
} from '../../../packages/native/src/protocol.ts';
import type { LedgerSize, ProgressiveLot, State } from '../../../packages/native/src/protocol.ts';
import { PROGRESSIVE_MINT_LOTS } from '../../../packages/native/src/progressive-mint.ts';
import type { Anchor, ProgressiveProfile } from '../../../packages/native/src/progressive-mint.ts';
import { verifyBundle, verifiedPurchase, policy, cursorValue } from '../src/pq/checkpoint.ts';
import type { Policy, Cursor } from '../src/pq/checkpoint.ts';
import { boundedJson, READ_MS } from '../src/pq/transport.ts';
import { MAX_VIEW_BUNDLE_BYTES, setViewQuery, verifyViewBundle, viewRequest } from '../src/pq/view.ts';
import type { ViewMigration } from '../src/pq/view.ts';
declare const QLYPHS_PQ_POLICY: Policy | null;
/** A build that carries mainnet and a test network may bind one policy to each (extension
 * build.mjs). Absent, the single policy above applies. */
declare const QLYPHS_PQ_POLICIES: Partial<Record<'mainnet' | 'development', Policy>> | null | undefined;
const byNetwork = typeof QLYPHS_PQ_POLICIES === 'undefined' || QLYPHS_PQ_POLICIES === null ? null : QLYPHS_PQ_POLICIES;
let pins: Policy | null = byNetwork
  ? (byNetwork.mainnet ?? null)
  : typeof QLYPHS_PQ_POLICY === 'undefined'
    ? null
    : QLYPHS_PQ_POLICY;
/** True when each network has its own policy: mainnet then never borrows the test network's. */
export const policyPerNetwork = byNetwork !== null;
/** Use the policy of the network now active (the background calls this on every switch). Each
 * policy names its own genesis and rules, so its cursors never meet another network's. */
export function usePolicy(network: 'mainnet' | 'development'): void {
  if (byNetwork) pins = byNetwork[network] ?? null;
}
export const pqConfigured = (): boolean => pins !== null;
/** How far this device's clock may be from the witnesses' and still be corrected. */
const CLOCK_SKEW_MS = 120_000;
/** The witnesses' clock minus this device's, read from the latest `issuedAt` of a bundle just
 * received. Every bundle here signs a challenge this wallet drew just before asking, which already
 * proves it fresh, so a device clock a few seconds off must not make it look stale or from the
 * future. The verifier still checks each signed lifetime, counted on this device's clock from the
 * moment the bundle arrived. An offset beyond CLOCK_SKEW_MS is not corrected and stays refused. */
function witnessOffset(bundle: unknown): number {
  const now = Date.now();
  let latest = -Infinity;
  const list = (bundle as { attestations?: unknown } | null)?.attestations;
  if (Array.isArray(list))
    for (const a of list) {
      const issued = (a as { statement?: { issuedAt?: unknown } } | null)?.statement?.issuedAt;
      if (typeof issued === 'number' && Number.isSafeInteger(issued) && issued > latest) latest = issued;
    }
  const offset = latest - now;
  return Math.abs(offset) <= CLOCK_SKEW_MS ? offset : 0;
}
/** The time a bundle just received is checked at: this device's clock, read after the offset, plus
 * the witnesses' offset. Read in the other order, a millisecond passing between the two reads would
 * place a fresh bundle before its own signature and refuse it as from the future. */
function witnessNow(bundle: unknown): number {
  const offset = witnessOffset(bundle);
  return Date.now() + offset;
}

const DB = 'qlyphs-qpa-highwater-v1';
async function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('cursors');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(new Error('cannot open attestation cursor store'));
  });
}
export async function authorizePurchase(
  callHex: string,
  owner: string,
  genesis: string,
  endpoint = new URL('/api/attestations', self.location.href).href,
): Promise<Cursor> {
  requireThat(pins, 'Purchase disabled: trusted PQ witnesses are not configured');
  return attested(owner, genesis, endpoint, (s) => verifiedPurchase(callHex, owner, s));
}
/** The terms a review shows for a progressive mint, all read from both witnesses' attestation of
 * the state at `block`, a recent best block. The mint is then signed with an era born exactly at
 * that block: it can only execute on chains that contain the attested state, where its right is
 * either still current or already used. */
export interface AttestedLot {
  lot: ProgressiveLot;
  symbol: string;
  decimals: number;
  cap: bigint;
  minted: bigint;
  creator: string;
  block: { height: number; hash: string };
}
/** Wait before the one new try when the witnesses cannot attest the best block yet. */
const RETRY_MS = 1000;
/** Terms of lot `lot` from both witnesses' view of the asset at the wallet's best block, `latest()`.
 * If they cannot attest it (a block they have not imported yet, a busy witness), one more try a
 * second later on the best block then; never on an older block, whose right may already be used. A
 * lot that the attested state shows as taken is refused at once. */
export async function attestedLot(
  owner: string,
  genesis: string,
  asset: string,
  lot: number,
  latest: () => Promise<{ height: number; hash: string }>,
  endpoint = new URL('/api/attestations/tip/view', self.location.href).href,
): Promise<AttestedLot> {
  requireThat(pins, 'Progressive mint disabled: trusted PQ witnesses are not configured');
  requireThat(policy(pins).genesis === genesis, 'attestation network mismatch');
  fromHex(owner, 32);
  const { block, state: s } = await attestedView(
    owner,
    genesis,
    { assets: [asset], symbols: [] },
    latest,
    endpoint,
  );
  const next = progressiveLot(s, genesis, asset);
  requireThat(
    next.lot === BigInt(lot),
    `Lot ${lot} is no longer the next lot; lot ${next.lot} is`,
  );
  const a = s.assets.get(asset)!;
  return {
    lot: next,
    symbol: a.definition.symbol,
    decimals: a.definition.decimals,
    cap: a.definition.cap,
    minted: a.minted,
    creator: a.creator,
    block,
  };
}
/** What both witnesses attest about one progressive asset at `block`, with no expectation about
 * its next lot: a mint session takes its next lot from here, whatever its number, and judges a
 * payment's outcome from the same view at the block that included it. */
export interface AttestedAsset {
  block: { height: number; hash: string };
  /** The parent of `block` as every witness statement signs it, so that the block before can be
   * attested without trusting a header from the wallet's node. */
  parent: string;
  profile: ProgressiveProfile;
  cap: bigint;
  lotSize: bigint;
  minted: bigint;
  /** Where the current right was created; null once every lot is minted. */
  right: Anchor | null;
  /** The next lot and the exact call that buys it; null once every lot is minted. */
  next: ProgressiveLot | null;
  /** The owner's token balance: whether a payment credited a lot shows here. */
  held: bigint;
  symbol: string;
  decimals: number;
  creator: string;
}
/** Bound on one attestation request: boundedJson's own default (READ_MS, 15 s), which a caller's
 * signal would otherwise replace. The services the wallet asks bound their own work below it, so that
 * their answer, a refusal included, arrives before the wallet gives up. */
const REQUEST_MS = READ_MS;
/** One progressive asset from both witnesses' view of it at the block `latest()` names. Same retry
 * rule as attestedLot: one more try a second later on `latest()` again, never on an older block. A
 * `latest` that always names the same block attests exactly that block. Once `signal` fires,
 * nothing more is fetched or retried, and the call rejects with the signal's reason. */
export async function attestedAsset(
  owner: string,
  genesis: string,
  asset: string,
  latest: () => Promise<{ height: number; hash: string }>,
  endpoint: string,
  signal?: AbortSignal,
): Promise<AttestedAsset> {
  requireThat(pins, 'Progressive mint disabled: trusted PQ witnesses are not configured');
  requireThat(policy(pins).genesis === genesis, 'attestation network mismatch');
  fromHex(owner, 32);
  fromHex(asset, 40);
  const {
    block,
    parent,
    state: s,
  } = await attestedView(owner, genesis, { assets: [asset], symbols: [] }, latest, endpoint, signal);
  const a = s.assets.get(asset);
  const profile = a ? progressiveProfile(a.definition.policy) : null;
  requireThat(a && profile, 'not a progressive asset');
  const right = a.right ? { ...a.right } : null;
  return {
    block,
    parent,
    profile,
    cap: a.definition.cap,
    lotSize: a.definition.cap / PROGRESSIVE_MINT_LOTS,
    minted: a.minted,
    right,
    next:
      right === null || a.minted === a.definition.cap ? null : progressiveLot(s, genesis, asset),
    held: balanceOf(s, asset, owner),
    symbol: a.definition.symbol,
    decimals: a.definition.decimals,
    creator: a.creator,
  };
}

/** What both witnesses attest about the records one operation reads (a curve trade, a lot mint, a
 * fee quote), at the block `latest()` names: the operation is reviewed from `state`, which answers
 * exactly those records and refuses any other read, and signed with an era born exactly at `block`.
 * A view's size depends on its request, never on the size of the whole state. */
export interface AttestedView {
  block: { height: number; hash: string };
  /** The parent of `block` as every witness statement signs it, so that the block before can be
   * attested without trusting a header from the wallet's node. */
  parent: string;
  state: State;
  /** The curve activation the witnesses read the state under, while it is active at `block`. */
  curve: CurveV3Rules | null;
  /** The whole ledger's records and weight at `block`, against its admission lines: a curve token
   * creation or a buy that a full ledger would refuse is checked against it before signing. */
  ledger: LedgerSize;
  /** The holdings of existing tokens the holdings line counts, while that line applies at `block`;
   * null otherwise. A reading, not a reservation: the count can change before inclusion. */
  holdings: number | null;
  /** Where the token migration stands for the requested assets and symbols, from its closing height;
   * null before. Decoded strictly with the view and signed with it. */
  migration: ViewMigration | null;
}
/** The view of `owner`'s request at the block `latest()` names. Same retry rule as attestedAsset:
 * one more try a second later on `latest()` again, never on an older block. */
export async function attestedView(
  owner: string,
  genesis: string,
  records: { assets: string[]; symbols: string[] },
  latest: () => Promise<{ height: number; hash: string }>,
  endpoint: string,
  signal?: AbortSignal,
): Promise<AttestedView> {
  requireThat(pins, 'Trusted PQ witnesses are not configured');
  const p = policy(pins);
  requireThat(p.genesis === genesis, 'attestation network mismatch');
  const request = viewRequest({ owner, assets: records.assets, symbols: records.symbols });
  // Only a wallet-owned call site supplies the endpoint; never accept it from a dapp.
  const base = new URL(endpoint);
  requireThat(
    !base.username && !base.password && !base.search && !base.hash,
    'invalid attestation endpoint',
  );
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const block = await latest();
    fromHex(block.hash, 32);
    signal?.throwIfAborted();
    const challenge = hex(crypto.getRandomValues(new Uint8Array(32)));
    const url = new URL(base);
    url.searchParams.set('block', block.hash);
    url.searchParams.set('challenge', challenge);
    setViewQuery(url, request);
    const limit = AbortSignal.timeout(REQUEST_MS);
    let verified: ReturnType<typeof verifyViewBundle>;
    try {
      const bundle = await boundedJson(
        url.href,
        signal ? AbortSignal.any([signal, limit]) : limit,
        MAX_VIEW_BUNDLE_BYTES,
      );
      verified = verifyViewBundle(
        bundle,
        p,
        challenge,
        request,
        { finality: 'tip', block },
        witnessNow(bundle),
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (attempt > 0) throw error;
      await pause(RETRY_MS, signal);
      continue;
    }
    return {
      block: { height: block.height, hash: block.hash },
      parent: verified.parent,
      state: verified.state,
      curve: verified.curve,
      ledger: verified.ledger,
      holdings: verified.holdings,
      migration: verified.migration,
    };
  }
}
/** Resolves after `ms`, or rejects with the abort reason as soon as `signal` fires. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const stop = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}
/** The public identity of the compiled witness policy, which a mint session's review shows and
 * binds; null in a build without one. */
export function attestationPolicy(): {
  version: number;
  rulesHash: string;
  runtimeHash: string;
} | null {
  return (
    pins && { version: pins.version, rulesHash: pins.rulesHash, runtimeHash: pins.runtimeHash }
  );
}
/** Verify a fresh bundle from every required witness, run `check` on its state, then record the
 * checkpoint as this wallet's high-water mark. */
async function attested(
  owner: string,
  genesis: string,
  endpoint: string,
  check: (s: State) => void,
): Promise<Cursor> {
  requireThat(pins, 'Trusted PQ witnesses are not configured');
  const p = policy(pins);
  requireThat(p.genesis === genesis, 'attestation network mismatch');
  fromHex(owner, 32);
  const challenge = hex(crypto.getRandomValues(new Uint8Array(32)));
  // Only a wallet-owned call site supplies the endpoint; never accept it from a dapp.
  const url = new URL(endpoint);
  requireThat(
    !url.username && !url.password && !url.search && !url.hash,
    'invalid attestation endpoint',
  );
  url.searchParams.set('challenge', challenge);
  const proof = await boundedJson(url.href);
  const offset = witnessOffset(proof);
  // Expensive verification happens before the IndexedDB transaction, whose lifetime is short.
  const verified = verifyBundle(proof, p, challenge, null, Date.now() + offset);
  check(verified.state);
  const db = await database();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('cursors', 'readwrite'),
        store = tx.objectStore('cursors');
      const name = p.genesis + ':' + p.rulesHash;
      const r = store.get(name);
      let reason = 'Cannot persist attestation checkpoint';
      r.onsuccess = () => {
        let old: Cursor | undefined;
        try {
          old = r.result === undefined ? undefined : cursorValue(r.result);
        } catch {
          reason = 'Corrupt attestation checkpoint';
          tx.abort();
          return;
        }
        const next = verified.cursor;
        if (
          old &&
          (next.policyVersion < old.policyVersion ||
            next.height < old.height ||
            (next.height === old.height &&
              (next.blockHash !== old.blockHash || next.stateRoot !== old.stateRoot)))
        ) {
          reason = 'Attestation checkpoint rollback or equivocation';
          tx.abort();
          return;
        }
        store.put(next, name);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(new Error(reason));
      tx.onabort = () => reject(new Error(reason));
    });
  } finally {
    db.close();
  }
  // Persistence must not extend a signed claim beyond its original lifetime.
  verifyBundle(proof, p, challenge, verified.cursor, Date.now() + offset);
  return verified.cursor;
}
