/** Where a token stands in the move of lot tokens to the curve, for the account that holds it, and
 * what that account receives: read from both witnesses' view, never from a site or the service. */
import { QLYPHS_FEE_ACCOUNT, ZERO } from '../../../packages/native/src/codec.ts';
import type { Id } from '../../../packages/native/src/codec.ts';
import { CURVE_V3 } from '../../../packages/native/src/curve-v3.ts';
import { replacementOf, seedShares } from '../../../packages/native/src/migration.ts';
import type { Listed, MigrationRules } from '../../../packages/native/src/migration.ts';
import type { ViewBootstrap, ViewMigration } from '../../native/src/pq/view.ts';
import type { SnapshotListed } from '../../native/src/pq/checkpoint.ts';
import { formatBalance } from './format-balance.ts';
import { REPLACEMENT_LABEL, STAGE_LABEL, WAIT_REASON } from './migration-copy.ts';

/** The stages a holder sees, in order: announced (before C), frozen, retired, seeding (its replacement
 * is created and funded), distributing (holders being credited), open. `invalid`: a listed asset the
 * move left as it is; `unverified`: the witnesses did not state the move. */
export type MoveStage = keyof typeof STAGE_LABEL;

/** What the account receives for a lot token: nothing, a share not priced yet, or at least `least`
 * replacement tokens (base units) once the seed fixed them, `credited` once they are its own. */
export type MoveReceive =
  | { kind: 'none' }
  | { kind: 'share'; held: string; refund: boolean }
  | { kind: 'tokens'; least: string; credited: boolean; refund: boolean };

export interface TokenMove {
  asset: Id;
  /** The token's symbol and decimals as the witnesses state them, for a row of a token the account
   * no longer holds (a lot payment owed back); null when the view did not answer for it. */
  symbol: string | null;
  decimals: number | null;
  /** A listed lot token, or the curve token that replaces one (shown only until it opens). */
  role: 'lot-token' | 'replacement';
  stage: MoveStage;
  close: number;
  /** The earliest retirement height, once the witnesses state it. */
  retireFrom: number | null;
  /** The lot token a replacement replaces, or the replacement of a lot token once created. */
  old: Id | null;
  replacement: Id | null;
  /** Why a frozen lot token waits past its retirement height, in the wallet's words. */
  wait: string | null;
  /** While holders are being credited: entries received so far of the committed count. */
  progress: { credited: number; count: number } | null;
  /** When a fully credited replacement opens. */
  openAt: number | null;
  receive: MoveReceive | null;
}

/** Whether `owner` holds an entitlement to the replacement of `old` as a holder: never an account the
 * rules exclude, the zero account, the fee account or the replacement's seed payer. */
const eligible = (rules: MigrationRules, old: Id, owner: Id): boolean =>
  !rules.excluded.includes(owner) && owner !== ZERO && owner !== QLYPHS_FEE_ACCOUNT && owner !== replacementOf(rules, old).seedPayer;

/** What `owner`, holding `held` of the lot token `old`, receives: its holder share of the seeded
 * tokens (floored, as the chain's least allocation) plus the lot refund's whole share if it paid for a
 * lot after minting closed. Before the seed the share is known but not its size in tokens.
 * `refundOwed` says, from the token's attested closure, that the refund is this account's before the
 * retirement facts record it; the payer is owed it whatever its balance. */
export function moveReceive(
  rules: MigrationRules,
  old: Id,
  owner: Id,
  held: bigint,
  listed: SnapshotListed | null,
  boot: ViewBootstrap | null,
  credited: boolean,
  refundOwed = false,
): MoveReceive {
  const holder = held > 0n && eligible(rules, old, owner);
  const refund = listed?.refund ? listed.refund.payer === owner : refundOwed;
  if (!holder && !refund) return { kind: 'none' };
  if (!listed || !boot || boot.phase === 'reserved') return { kind: 'share', held: String(held), refund };
  const facts = {
    supply: BigInt(listed.supply),
    refund: listed.refund && { payer: listed.refund.payer, amount: BigInt(listed.refund.amount) },
  } as Pick<Listed, 'supply' | 'refund'> as Listed;
  const shares = seedShares(facts, replacementOf(rules, old), BigInt(boot.seeded));
  const least =
    (holder && facts.supply > 0n ? (shares.holders * held) / facts.supply : 0n) + (refund ? shares.refund : 0n);
  return { kind: 'tokens', least: String(least), credited, refund };
}

/** The stage of a replacement's bootstrap, and how far its credit went. */
function bootStage(entry: ViewMigration['assets'][number], boot: ViewBootstrap): Pick<TokenMove, 'stage' | 'progress' | 'openAt'> {
  if (entry.status === 'open') return { stage: 'open', progress: null, openAt: boot.openAt };
  if (boot.phase === 'reserved' || boot.phase === 'seeded') return { stage: 'seeding', progress: null, openAt: null };
  const credited = boot.phase === 'complete' ? boot.count : boot.cursor;
  return { stage: 'distributing', progress: { credited, count: boot.count }, openAt: boot.openAt };
}

/** Where `asset` stands for `owner`, from the rules, the best block `head` and, from C, the attested
 * view's migration member (`migration`, with `held` the owner's attested balance of the asset). Null
 * for a token the move does not concern, and for a replacement once it is open: it is then an
 * ordinary curve token. */
export function tokenMove(input: {
  asset: Id;
  owner: Id;
  rules: MigrationRules;
  head: number;
  migration: ViewMigration | null;
  held: bigint;
  /** From the token's attested closure: a lot payment of this account is owed back in tokens. */
  refundOwed?: boolean;
  symbol?: string | null;
  decimals?: number | null;
}): TokenMove | null {
  const { asset, owner, rules, migration, held } = input;
  const owed = input.refundOwed ?? false;
  const listed = rules.assets.includes(asset);
  const base = {
    asset,
    symbol: input.symbol ?? null,
    decimals: input.decimals ?? null,
    close: rules.close,
    retireFrom: null,
    old: null,
    replacement: null,
    wait: null,
    progress: null,
    openAt: null,
    receive: null,
  };
  if (migration === null) {
    // Before C the rules say which lot tokens move, and an attested view (when read) what this account
    // holds and is owed; from C a view without the member says nothing.
    if (!listed) return null;
    if (input.head < rules.close)
      return {
        ...base,
        role: 'lot-token',
        stage: 'announced',
        receive: held > 0n || owed ? moveReceive(rules, asset, owner, held, null, null, false, owed) : null,
      };
    return { ...base, role: 'lot-token', stage: 'unverified' };
  }
  const entry = migration.assets.find((a) => a.id === asset);
  if (!entry) return listed ? { ...base, role: 'lot-token', stage: 'unverified' } : null;
  const at = { ...base, retireFrom: migration.m };
  if (listed) {
    if (entry.status === 'invalid') return { ...at, role: 'lot-token', stage: 'invalid' };
    if (entry.status === 'closing' || entry.status === 'not-ready')
      return {
        ...at,
        role: 'lot-token',
        stage: 'frozen',
        wait: entry.status === 'not-ready' && entry.reason ? (WAIT_REASON[entry.reason] ?? null) : null,
        receive: moveReceive(rules, asset, owner, held, entry.listed, null, false, owed),
      };
    // Retired: the replacement's bootstrap is read when the view also answers for the replacement.
    const next = entry.replacement ? migration.assets.find((a) => a.id === entry.replacement) : undefined;
    const boot = next?.boot ?? null;
    const stage = next && boot ? bootStage(next, boot) : { stage: 'retired' as const, progress: null, openAt: null };
    const credited = !!boot && boot.phase === 'complete';
    return {
      ...at,
      ...stage,
      role: 'lot-token',
      replacement: entry.replacement,
      receive: moveReceive(rules, asset, owner, held, entry.listed, boot, credited, owed),
    };
  }
  if (!entry.boot || entry.status === 'open') return null;
  return { ...at, ...bootStage(entry, entry.boot), role: 'replacement', old: entry.boot.old };
}

/** The short label a token row carries for a move. */
export const moveLabel = (move: TokenMove): string => (move.role === 'replacement' ? REPLACEMENT_LABEL : STAGE_LABEL[move.stage]);
/** Whether the token can no longer be sent from this account: a lot token from the moment it freezes,
 * and a replacement until it opens. The background refuses it anyway; the page says so first. */
export const moveStopsSend = (move: TokenMove | undefined): boolean =>
  !!move && move.stage !== 'announced' && move.stage !== 'invalid' && move.stage !== 'unverified';

/** The token page's rows for a move: the stage, then what the account receives. `symbol` and
 * `decimals` are the lot token's (display only); replacement amounts have the curve's decimals. */
export function moveRows(move: TokenMove, symbol: string, decimals: number): [string, string][] {
  const tokens = (n: string) => formatBalance(BigInt(n), CURVE_V3.decimals);
  const rows: [string, string][] = [['Curve move', stageText(move)]];
  const r = move.receive;
  if (!r) return rows;
  if (r.kind === 'none') rows.push(['You receive', 'Nothing for this account.']);
  else if (r.kind === 'share')
    rows.push([
      'You receive',
      BigInt(r.held) > 0n
        ? `A share of its replacement in proportion to your ${formatBalance(BigInt(r.held), decimals)} ${symbol}` +
            (r.refund ? ', plus the tokens your recorded lot payment buys.' : '.')
        : 'The tokens of its replacement that your recorded lot payment buys, credited automatically.',
    ]);
  else
    rows.push([
      'You receive',
      r.credited ? `Credited: at least ${tokens(r.least)} of its replacement.` : `At least ${tokens(r.least)} of its replacement, credited once every holder is.`,
    ]);
  return rows;
}

/** One sentence for the stage, in the order a holder lives it. */
export function stageText(move: TokenMove): string {
  const progress = move.progress;
  if (move.role === 'replacement') {
    if (move.stage === 'seeding') return 'Replaces a lot token. It opens on the curve once every holder is credited; it is being funded now.';
    if (progress && progress.credited === progress.count && move.openAt !== null)
      return `Replaces a lot token. Every holder is credited; it opens at block ${move.openAt}.`;
    return `Replaces a lot token. Holders are being credited: ${progress?.credited ?? 0} of ${progress?.count ?? 0} so far.`;
  }
  switch (move.stage) {
    case 'announced':
      return `Moving to the curve. Sending, listing and minting stop at block ${move.close}.`;
    case 'frozen':
      return `Frozen while it moves to the curve. It retires from block ${move.retireFrom} once its last offers close.` + (move.wait ? ' ' + move.wait : '');
    case 'retired':
      return move.replacement ? 'Retired. Its replacement is created on the curve.' : 'Retired. Its replacement on the curve is not created yet.';
    case 'seeding':
      return 'Retired. Its replacement on the curve is being funded.';
    case 'distributing':
      return progress && progress.credited === progress.count && move.openAt !== null
        ? `Retired. Every holder is credited; its replacement opens at block ${move.openAt}.`
        : `Retired. Holders are being credited with its replacement: ${progress?.credited ?? 0} of ${progress?.count ?? 0} so far.`;
    case 'open':
      return 'Retired. Its replacement is open on the curve.';
    case 'invalid':
      return 'This lot token is not part of the move and stays as it is.';
    default:
      return 'The witnesses do not confirm where this token stands in its move to the curve.';
  }
}
