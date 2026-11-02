/** What the wallet signs on a network that runs the curve, besides curve trades: on the curve's own
 * chain no offers, and a legacy token creation, inscription or mint only away from the ledger's
 * admission lines (docs/native/PROGRESSIVE-MINT-V3.md sections 8.2 and 12). A curve that starts on a
 * ledger with history judges offers per asset instead (curve-start.ts). */
import { requireThat } from '../../../packages/native/src/codec.ts';
import type { Id } from '../../../packages/native/src/codec.ts';
import type { Command } from '../../../packages/native/src/commands.ts';
import type { CurveV3Rules } from '../../../packages/native/src/curve-v3.ts';
import { balanceOf, ledgerLines, ledgerNearLine } from '../../../packages/native/src/protocol.ts';
import type { LedgerLines, LedgerSize, State } from '../../../packages/native/src/protocol.ts';

/** Offers are not part of the curve profile. A purchase is checked against the whole finalized
 * state, which past the public proof bound no witness serves, so a wallet there would lock or pay
 * for an asset it could not check; a listing and its bilateral trading account have no other use. A
 * cancel stays, so that a listing made with other software can always be taken back. */
export const OFFERS_OFF_ERROR = 'Offers are not available on this network';
export const isOfferCommand = (c: Command): boolean =>
  c.kind === 'pair' || c.kind === 'sell' || c.kind === 'buy';
/** Whether `rules` turn every offer off: the curve on its own chain. A curve that starts on a ledger
 * with history keeps the offers of Quarks, NFTs and earlier tokens, and refuses those of curve tokens
 * one by one. */
export const offersOff = (rules: CurveV3Rules | null | undefined): boolean => !!rules && rules.lines !== 'curve';

/** The legacy operations that pay Qlyphs a fee, which a full ledger keeps when it refuses them. */
export type LegacyPaidCommand = Extract<Command, { kind: 'deploy' | 'inscribe' | 'mint' }>;
export const isLegacyPaid = (c: Command): c is LegacyPaidCommand =>
  c.kind === 'deploy' || c.kind === 'inscribe' || c.kind === 'mint';
/** The records the check of a legacy paid command reads, as a witness view request names them: the
 * owner's sequence (every view carries it), and the token a mint adds to. */
export const legacyViewRecords = (c: LegacyPaidCommand): { assets: Id[]; symbols: string[] } =>
  c.kind === 'mint' ? { assets: [c.asset], symbols: [] } : { assets: [], symbols: [] };

export const AT_CAPACITY_PAID: Readonly<Record<LegacyPaidCommand['kind'], string>> = Object.freeze({
  deploy: 'Qlyphs has reached capacity: a new token would be refused and its creation fee kept.',
  inscribe: 'Qlyphs has reached capacity: a new inscription would be refused and its fee kept.',
  mint: 'Qlyphs has reached capacity: this mint would be refused and its fee kept.',
});
export const LEDGER_UNVERIFIED_ERROR =
  'The witnesses could not confirm that Qlyphs has room for this right now. Try again in a moment.';

/** The admission lines a ledger under the curve activation `rules` applies: a curve that starts on a
 * ledger with history has a lower record line (LEDGER_SOFT_HISTORY) than the curve's own chain. Only
 * the activation decides the lines, so the other rules are left empty. */
export const curveLedgerLines = (rules: CurveV3Rules): Readonly<LedgerLines> =>
  ledgerLines({ progressive: null, progressiveV2: null, feeSchedule: null, curveV3: rules });

/** Refuses a legacy paid command that a ledger at or within 1 % of an admission line would refuse
 * with its fee kept: a token creation and an inscription always add records, a mint when its signer
 * holds none of the token or never signed before. `ledger` is the size both witnesses attest at the
 * block of `state`, a view of the command's records, measured against the lines of `rules`. The margin absorbs ordinary traffic between that
 * block and inclusion. */
export function checkLegacyLine(
  command: LegacyPaidCommand,
  owner: Id,
  attested: { state: State; ledger: LedgerSize },
  rules: CurveV3Rules,
): void {
  const st = attested.state;
  const adds =
    command.kind !== 'mint' ||
    balanceOf(st, command.asset, owner) === 0n ||
    !st.sequences.has(owner);
  requireThat(!(adds && ledgerNearLine(attested.ledger, undefined, curveLedgerLines(rules))), AT_CAPACITY_PAID[command.kind]);
}
