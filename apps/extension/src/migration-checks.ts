/** What the wallet refuses while lot tokens move to the curve: listed lot tokens freeze at the closing
 * height C and retire, and each replacement token opens only once its holders are credited. */
import { fromHex, hex, MIGRATE_TAG, parseCall, PROTOCOL_HEADER, requireThat } from '../../../packages/native/src/codec.ts';
import type { Id } from '../../../packages/native/src/codec.ts';
import type { Command } from '../../../packages/native/src/commands.ts';
import type { MigrationRules } from '../../../packages/native/src/migration.ts';
import type { NetworkName } from '../../../packages/native/src/network.ts';
import { MAINNET_MIGRATION } from '../../../packages/native/src/protocol.ts';
import type { ViewMigration } from '../../native/src/pq/view.ts';
import { curveRulesFor } from './curve.ts';
import { BIRTH_ALLOWANCE, decodeMortalEra, ERA, ERA_MISMATCH, inclusionWindow } from './curve-start.ts';
import {
  LOT_TOKEN_CLOSING,
  LOT_TOKEN_FROZEN,
  LOT_TOKEN_RETIRED,
  MIGRATE_NOT_SIGNED,
  MOVE_UNVERIFIED,
  REPLACEMENT_BUY_NOT_OPEN,
  REPLACEMENT_CLAIM_HELD,
  REPLACEMENT_NOT_OPEN,
  SYMBOL_KEPT,
} from './migration-copy.ts';

/** The token move this build signs for on `network`: only mainnet's reviewed one, beside its curve.
 * While it is not pinned, no network has one and nothing here refuses anything. */
export const migrationRulesFor = (network: NetworkName): MigrationRules | null =>
  network === 'mainnet' && curveRulesFor('mainnet') !== null ? MAINNET_MIGRATION : null;

/** Where an inclusion window falls against C: wholly before it, wholly from it, or across it. */
export type ClosingPhase = 'before' | 'crossing' | 'from';
export const closingPhase = (rules: MigrationRules, window: { first: number; last: number }): ClosingPhase =>
  window.last < rules.close ? 'before' : window.first >= rules.close ? 'from' : 'crossing';

/** The lot token a mint, send or listing names: from C the chain refuses each of them on a listed one. */
const frozenAsset = (c: Command): Id | null =>
  c.kind === 'mint' || c.kind === 'transfer' ? c.asset : c.kind === 'sell' ? c.offer.asset : null;

/** Refuses a mint, send or listing of a listed lot token signed with an era of `period` born at
 * `birth` unless its last valid block is below C. The rules decide, except for one fact only the
 * chain knows: a listed asset that C found missing or of a kind that cannot move is left as it is
 * (`invalid`), and a review whose attested move check (`moved`, read at C or later) saw it so is not
 * refused. That status is fixed at C, so it holds at inclusion too. */
export function checkClosingWindow(
  command: Command,
  rules: MigrationRules | null,
  birth: number,
  period: number,
  moved?: MoveCheck,
): void {
  if (!rules) return;
  const asset = frozenAsset(command);
  if (asset === null || !rules.assets.includes(asset)) return;
  if (moved?.invalid === asset && moved.block.height >= rules.close) return;
  requireThat(closingPhase(rules, inclusionWindow(birth, period)) === 'before', LOT_TOKEN_CLOSING);
}
/** The same judgement on the era bytes of the payload about to be signed, born at `birth`. */
export function checkClosingEra(
  command: Command,
  rules: MigrationRules | null,
  era: Uint8Array,
  birth: number,
  moved?: MoveCheck,
): void {
  if (!rules) return;
  const { period, phase } = decodeMortalEra(era);
  requireThat(Number.isSafeInteger(birth) && birth >= 0 && birth % period === phase, ERA_MISMATCH);
  checkClosingWindow(command, rules, birth, period, moved);
}

/** The operations whose fate depends on where an asset or symbol stands in the move: a mint, send or
 * listing (a lot token frozen or retired, a replacement not open), a curve trade or claim (a
 * replacement not open), and a curve token creation (a symbol kept for a replacement). */
export type MoveCommand = Extract<
  Command,
  { kind: 'mint' | 'transfer' | 'sell' | 'deployCurve' | 'buyCurve' | 'sellCurve' | 'claimCurve' }
>;
export const isMoveCommand = (c: Command): c is MoveCommand =>
  c.kind === 'mint' ||
  c.kind === 'transfer' ||
  c.kind === 'sell' ||
  c.kind === 'deployCurve' ||
  c.kind === 'buyCurve' ||
  c.kind === 'sellCurve' ||
  c.kind === 'claimCurve';
/** The records a move check reads, as a witness view request names them. */
export const moveViewRecords = (c: MoveCommand): { assets: Id[]; symbols: string[] } =>
  c.kind === 'deployCurve'
    ? { assets: [], symbols: [c.symbol] }
    : { assets: [c.kind === 'sell' ? c.offer.asset : c.asset], symbols: [] };
/** Whether an operation signed now, with the wallet's node at `head`, could land from C: then its
 * attested move check runs before the review. */
export const moveMayStart = (rules: MigrationRules, head: number): boolean => head + ERA + BIRTH_ALLOWANCE >= rules.close;
/** Whether a review of `command` born at `birth` needs the attested move check. The widest era the
 * wallet signs is counted, so a curve trade is judged as generously as anything else. */
export const moveCheckNeeded = (command: Command, rules: MigrationRules | null, birth: number): boolean =>
  !!rules && isMoveCommand(command) && inclusionWindow(birth, ERA).last >= rules.close;

/** The move check a review carries once it ran: the block both witnesses attested, and `invalid`,
 * the listed asset a mint, send or listing names, when they stated it as left as it is. */
export interface MoveCheck {
  block: { height: number; hash: string };
  invalid?: Id;
}
/** What the move check reads: the attested block and the view's migration member, which a view
 * carries exactly from C. */
export interface AttestedMove {
  block: { height: number; hash: string };
  migration?: ViewMigration | null;
}
/** The migration member of an attested view (pq-guard.ts attestedView), or null when it has none. */
export const migrationOf = (view: object): ViewMigration | null =>
  (view as { migration?: ViewMigration | null }).migration ?? null;

/** Refuses `command` where the chain would refuse it from what both witnesses attest at one block: a
 * frozen or retired lot token, a replacement before it opens (a fee claim of class 0 or 1 until its
 * holders are credited), and a creation of a symbol kept for a replacement. Statuses only move forward
 * (frozen, retired; reserved to open), so a status that allows the operation at the attested block
 * allows it at inclusion too, except a lot token that freezes at C, which checkClosingWindow refuses
 * from the rules. A view from C without the member is never read as "nothing moved". */
export function checkMove(command: MoveCommand, attested: AttestedMove, rules: MigrationRules): MoveCheck {
  const block = { height: attested.block.height, hash: attested.block.hash };
  const m = attested.migration ?? null;
  if (m === null) {
    requireThat(attested.block.height < rules.close, MOVE_UNVERIFIED);
    return { block };
  }
  // Witnesses that close at another height do not run the move this wallet signs for.
  requireThat(m.close === rules.close && attested.block.height >= m.close, MOVE_UNVERIFIED);
  if (command.kind === 'deployCurve') {
    const s = m.symbols.find((x) => x.symbol === command.symbol);
    requireThat(s, MOVE_UNVERIFIED);
    requireThat(s.reserved === null, SYMBOL_KEPT);
    return { block };
  }
  const asset = command.kind === 'sell' ? command.offer.asset : command.asset;
  const entry = m.assets.find((a) => a.id === asset);
  requireThat(entry, MOVE_UNVERIFIED);
  switch (entry.status) {
    case 'closing':
    case 'not-ready':
      throw Error(LOT_TOKEN_FROZEN);
    case 'retired':
      throw Error(LOT_TOKEN_RETIRED);
    case 'reserved':
    case 'seeded':
    case 'distributing':
    case 'complete':
      // Settlement charges (class 2) are never held back; creator and Qlyphs fees wait for the credit.
      if (command.kind === 'claimCurve') {
        requireThat(command.class === 2 || entry.status === 'complete', REPLACEMENT_CLAIM_HELD);
        break;
      }
      throw Error(command.kind === 'buyCurve' ? REPLACEMENT_BUY_NOT_OPEN : REPLACEMENT_NOT_OPEN);
    case 'invalid':
      // The chain leaves it as it is: a mint, send or listing is judged as for any other asset.
      if (frozenAsset(command) === asset) return { block, invalid: asset };
      break;
    default:
      break;
  }
  return { block };
}

/** The command kinds of MIGRATE (tag 22), as a site might name them. */
const MIGRATE_KIND = /^migrate/i;
/** Refuses a site's request that names a MIGRATE operation, before anything else reads it. */
export function refuseMigrateRequest(input: unknown): void {
  const kind = input !== null && typeof input === 'object' ? (input as { kind?: unknown }).kind : undefined;
  requireThat(!(typeof kind === 'string' && MIGRATE_KIND.test(kind)), MIGRATE_NOT_SIGNED);
}
/** Where the tag sits in a protocol payload: after the header, the genesis and the sequence. */
const TAG_OFFSET = fromHex(PROTOCOL_HEADER).length + 32 + 8;
/** Refuses a call that is a MIGRATE: a direct remark whose protocol payload carries tag 22, the only
 * form the chain reads as one. The wallet builds no such call; this holds even if it ever did. */
export function checkNotMigrate(call: Uint8Array): void {
  if (call.length < 2 || call[0] !== 0 || (call[1] !== 0 && call[1] !== 7)) return;
  const c = parseCall(call);
  if (c.kind !== 'remark') return;
  const p = fromHex(c.payload);
  requireThat(!(p.length > TAG_OFFSET && hex(p.slice(0, 5)) === PROTOCOL_HEADER && p[TAG_OFFSET] === MIGRATE_TAG), MIGRATE_NOT_SIGNED);
}
