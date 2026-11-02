/** Closed v2 lot issuance as both witnesses attest it, read for one account (copy: lot-closure-copy.ts). */
import { fromHex, requireThat } from '../../../packages/native/src/codec.ts';
import type { Id } from '../../../packages/native/src/codec.ts';
import { balanceOf, progressiveLot, progressiveProfile } from '../../../packages/native/src/protocol.ts';
import type { State } from '../../../packages/native/src/protocol.ts';
import { PROGRESSIVE_MINT_LOTS } from '../../../packages/native/src/progressive-mint.ts';
import { attestedView, pqConfigured } from '../../native/web/pq-guard.ts';
import type { AttestedAsset } from '../../native/web/pq-guard.ts';

/** How the token's last right ended once issuance closed, read for one account: where it was used,
 * the lot it named, and the lot price owed back to that account (0 when nothing is owed to it). */
export interface LotClosed {
  at: { height: number; hash: string; index: number };
  lot: bigint;
  owed: bigint;
}

/** The closure of `asset` in attested state, as `owner` reads it, or null while it can still mint. */
export function closedLot(s: State, asset: Id, owner: Id): LotClosed | null {
  const c = s.assets.get(asset)?.closed;
  if (!c) return null;
  return {
    at: { height: c.height, hash: c.hash, index: c.index },
    lot: c.lot,
    owed: c.refund !== null && c.refund.payer === owner ? c.refund.amount : 0n,
  };
}

/** A progressive token as a mint session reads it: the witnesses' view of it, and its closure. */
export interface SessionAsset extends AttestedAsset {
  /** Absent or null while the token can still mint. */
  closed?: LotClosed | null;
}

/** One progressive token from both witnesses' view of it at the block `latest()` names, with its
 * closure: the same reading as pq-guard's attestedAsset, which leaves the closure out. */
export async function attestedSessionAsset(
  owner: string,
  genesis: string,
  asset: string,
  latest: () => Promise<{ height: number; hash: string }>,
  endpoint: string,
  signal?: AbortSignal,
): Promise<SessionAsset> {
  requireThat(pqConfigured(), 'Progressive mint disabled: trusted PQ witnesses are not configured');
  fromHex(owner, 32);
  fromHex(asset, 40);
  const { block, parent, state: s } = await attestedView(
    owner,
    genesis,
    { assets: [asset], symbols: [] },
    latest,
    endpoint,
    signal,
  );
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
    next: right === null || a.minted === a.definition.cap ? null : progressiveLot(s, genesis, asset),
    held: balanceOf(s, asset, owner),
    symbol: a.definition.symbol,
    decimals: a.definition.decimals,
    creator: a.creator,
    closed: closedLot(s, asset, owner),
  };
}
