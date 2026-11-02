/** What the wallet signs on a ledger with history whose curve starts at a later height A (the curve
 * activation's `from`): every operation is judged by where its inclusion window falls against A. */
import { requireThat } from '../../../packages/native/src/codec.ts';
import type { Id } from '../../../packages/native/src/codec.ts';
import type { Command } from '../../../packages/native/src/commands.ts';
import type { CurveV3Rules } from '../../../packages/native/src/curve-v3.ts';
import { ledgerNearLine } from '../../../packages/native/src/protocol.ts';
import type { LedgerSize, State } from '../../../packages/native/src/protocol.ts';
import type { MigrationRules } from '../../../packages/native/src/migration.ts';
import { checkLegacyLine, curveLedgerLines } from './curve-network.ts';
import { checkHoldingsLine, isHoldingsCommand } from './holdings-line.ts';

/** Whether `rules` start the curve on a ledger that already holds history: lots and a fee schedule
 * before A, the curve, its admission lines and its limits from A. */
export const curveOnHistory = (rules: CurveV3Rules | null | undefined): rules is CurveV3Rules =>
  rules?.lines === 'curve';

/** The era period of every signature but a curve trade's (network.ts validateContext). */
export const ERA = 256;

/** Heights a transaction signed with an era of `period` born at `birth` can be included at. The
 * last one is counted generously: a window judged too wide only refuses earlier. */
export const inclusionWindow = (birth: number, period: number): { first: number; last: number } => ({
  first: birth + 1,
  last: birth + period,
});

/** Where a window falls against A: wholly before it, wholly from it, or across it. */
export type CurvePhase = 'before' | 'crossing' | 'from';
export function curvePhase(rules: CurveV3Rules, window: { first: number; last: number }): CurvePhase {
  if (window.last < rules.from) return 'before';
  return window.first >= rules.from ? 'from' : 'crossing';
}

/** The service may prepare on a block a little ahead of the best block the wallet read: this many
 * blocks are added before deciding that an operation cannot reach A. */
export const BIRTH_ALLOWANCE = 8;
/** Whether an operation signed now, with the wallet's node at `head`, could be included from A on:
 * then its attested checks run before the review. */
export const curveMayStart = (rules: CurveV3Rules, head: number): boolean =>
  head + ERA + BIRTH_ALLOWANCE >= rules.from;

export const LEGACY_CREATION_CLOSED =
  'New tokens are created on the curve on this network: this creation could land after the chain’s rules change and would be refused with its fee kept.';
export const CURVE_NOT_OPEN = 'Curve tokens are not open on this network yet: the chain’s rules change at a later block.';
/** The rule for lots at A is the protocol's; the wallet's position holds under any of its outcomes. */
export const LOTS_PAUSED =
  'The network’s rules change within the next 256 blocks: this wallet signs no lot that could land after the change.';
export const CURVE_TOKEN_OFFER = 'Curve tokens cannot be listed for sale on this network.';
export const AT_CAPACITY_OFFER = 'Qlyphs has reached capacity: this listing would be refused by the chain.';
export const REVIEW_BEFORE_CHANGE = 'The network’s rules change soon: review it again.';

const LEGACY_CREATIONS: readonly string[] = ['deploy', 'deployProgressive', 'deployProgressiveV2'];
const CURVE_TRADES: readonly string[] = ['deployCurve', 'buyCurve', 'sellCurve', 'claimCurve'];

/** Refuses `command` signed with an era of `period` born at `birth` where the window's worst side
 * would refuse it: a legacy token creation that could land from A (refused on chain, its fee kept),
 * a lot that could land from A, and a curve trade that could land before it. Nothing else depends on
 * the window alone. Without combined rules nothing is refused here. */
export function checkCurveStart(
  command: Command,
  rules: CurveV3Rules | null | undefined,
  birth: number,
  period: number,
): void {
  if (!curveOnHistory(rules)) return;
  const phase = curvePhase(rules, inclusionWindow(birth, period));
  if (LEGACY_CREATIONS.includes(command.kind)) requireThat(phase === 'before', LEGACY_CREATION_CLOSED);
  // Whatever the final rule for lots at A, a lot that lands before it is minted as today.
  if (command.kind === 'mintProgressive') requireThat(phase === 'before', LOTS_PAUSED);
  if (CURVE_TRADES.includes(command.kind)) requireThat(phase === 'from', CURVE_NOT_OPEN);
}

/** A mortal era as its two encoded bytes state it: the period, and the phase, the birth block's
 * remainder modulo the period. An immortal era (one zero byte) is never valid here. */
export function decodeMortalEra(bytes: Uint8Array): { period: number; phase: number } {
  requireThat(bytes.length === 2, ERA_MISMATCH);
  const encoded = bytes[0]! | (bytes[1]! << 8);
  const period = 2 << (encoded & 0xf);
  const quantum = Math.max(period >> 12, 1);
  const phase = (encoded >> 4) * quantum;
  requireThat(period >= 4 && phase < period, ERA_MISMATCH);
  return { period, phase };
}
export const ERA_MISMATCH = 'Unexpected signing context';

/** The last check before a signature leaves the wallet: `era` is the era bytes of the payload signed
 * (or about to be), `birth` the block whose hash that payload signs. The era must be born exactly at
 * `birth`, and the window it allows is judged again as checkCurveStart judges it, so that a lot or a
 * legacy token creation is only signed when its last valid block is below A, whatever the review
 * said earlier. */
export function checkSignedEra(
  command: Command,
  rules: CurveV3Rules | null | undefined,
  era: Uint8Array,
  birth: number,
): void {
  if (!curveOnHistory(rules)) return;
  const { period, phase } = decodeMortalEra(era);
  requireThat(Number.isSafeInteger(birth) && birth >= 0 && birth % period === phase, ERA_MISMATCH);
  checkCurveStart(command, rules, birth, period);
}

/** Whether a lot payment born at `birth` lands before A whatever its inclusion block: what a mint
 * session asks before it reserves the next payment. */
export const lotLandsBefore = (rules: CurveV3Rules | null | undefined, birth: number): boolean =>
  !curveOnHistory(rules) || curvePhase(rules, inclusionWindow(birth, ERA)) === 'before';

/** The operations the wallet checks against attested state when they can land from A: an
 * inscription and a mint keep their fee when a full ledger refuses them, a listing and its trading
 * account add records that a full ledger does not take, and a transfer, a mint or a listing of an
 * existing token can add a holding past the holdings line (holdings-line.ts). */
export type FromACommand = Extract<Command, { kind: 'inscribe' | 'mint' | 'sell' | 'pair' | 'transfer' }>;
export const needsFromACheck = (c: Command): c is FromACommand =>
  c.kind === 'inscribe' || c.kind === 'mint' || c.kind === 'sell' || c.kind === 'pair' || c.kind === 'transfer';
/** The records the check of `c` reads, as a witness view request names them: the token a mint adds
 * to, a listing offers or a transfer moves (the owner's sequence is in every view). */
export const fromAViewRecords = (c: FromACommand): { assets: Id[]; symbols: string[] } => ({
  assets: c.kind === 'mint' || c.kind === 'transfer' ? [c.asset] : c.kind === 'sell' ? [c.offer.asset] : [],
  symbols: [],
});

/** The check a review carries once it ran: the attested block and the ledger size there. */
export interface FromACheck {
  block: { height: number; hash: string };
  records: number;
  weight: number;
}

/** Checks `command` against what both witnesses attest at one block, as the chain judges it from A:
 * an inscription or mint near an admission line (checkLegacyLine), a listing of a curve token while
 * curve offers are off, a listing or trading account near a line, and a transfer, mint or listing
 * that would add a holding past the holdings line. A transfer is not checked against the admission
 * lines, as on the curve's own chain. The holdings line ends where the token move closes (`migration`,
 * height C): a view from C states no count, and the line is not checked against it
 * (holdingsLineEnded; the review is then refused unless it is born at C − 1 or later). */
export function checkFromA(
  command: FromACommand,
  owner: Id,
  attested: { block: { height: number; hash: string }; state: State; ledger: LedgerSize; holdings: number | null },
  rules: CurveV3Rules,
  migration: MigrationRules | null = null,
): FromACheck {
  if (command.kind === 'inscribe' || command.kind === 'mint') checkLegacyLine(command, owner, attested, rules);
  else if (command.kind !== 'transfer') {
    if (command.kind === 'sell') {
      const asset = attested.state.assets.get(command.offer.asset);
      requireThat(asset, 'Asset not found');
      requireThat(!(rules.curveOffers === false && asset.definition.policy === 'curve-v3'), CURVE_TOKEN_OFFER);
    }
    requireThat(!ledgerNearLine(attested.ledger, undefined, curveLedgerLines(rules)), AT_CAPACITY_OFFER);
  }
  if (isHoldingsCommand(command) && !holdingsLineEnded(migration, attested.block.height))
    checkHoldingsLine(command, owner, attested);
  return {
    block: { height: attested.block.height, hash: attested.block.hash },
    records: attested.ledger.records,
    weight: attested.ledger.weight,
  };
}

/** Whether a review of `command` born at `birth` needs the attested checks of checkFromA. */
export const fromACheckNeeded = (
  command: Command,
  rules: CurveV3Rules | null | undefined,
  birth: number,
): boolean =>
  curveOnHistory(rules) && needsFromACheck(command) && curvePhase(rules, inclusionWindow(birth, ERA)) !== 'before';

/** Whether the holdings line no longer applies to anything a view at `height` could lead to: the
 * chain applies it from A until the token move closes at C, and a view from C states no count. */
export const holdingsLineEnded = (migration: MigrationRules | null | undefined, height: number): boolean =>
  !!migration && height >= migration.close;
/** Whether a review born at `birth` lands where its attested check said the holdings line had ended:
 * a check read from C (holdingsLineEnded) covers only an era born at C − 1 or later, whose first
 * inclusion height is C. */
export const holdingsCheckCovers = (
  command: Command,
  migration: MigrationRules | null | undefined,
  check: FromACheck | undefined,
  birth: number,
): boolean =>
  !check || !isHoldingsCommand(command) || !holdingsLineEnded(migration, check.block.height) || birth + 1 >= migration!.close;
