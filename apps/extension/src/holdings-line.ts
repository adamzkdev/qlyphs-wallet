/** The holdings line as the wallet applies it before signing: what a transfer, mint or listing of an
 * existing (pre-curve) token adds to the count, judged against the count both witnesses attest. */
import { requireThat } from '../../../packages/native/src/codec.ts';
import type { Id } from '../../../packages/native/src/codec.ts';
import type { Command } from '../../../packages/native/src/commands.ts';
import { holdingsRefused, MIGRATION_HOLDINGS_LINE, preCurve } from '../../../packages/native/src/holdings.ts';
import { balanceOf } from '../../../packages/native/src/protocol.ts';
import type { State } from '../../../packages/native/src/protocol.ts';

export const HOLDINGS_FULL_TEXT =
  'Stopped: existing tokens have reached their shared limit of 2,250 holdings on this network, and this would add one, so the chain would refuse it. The count can change before your transaction is included.';
export const HOLDINGS_UNVERIFIED_TEXT =
  'Stopped: the witnesses do not confirm how many holdings existing tokens have, so the wallet cannot check this against their limit of 2,250.';

/** The operations the line can refuse: each can add a balance record or a locked offer. */
export type HoldingsCommand = Extract<Command, { kind: 'transfer' | 'mint' | 'sell' }>;
export const isHoldingsCommand = (c: Command): c is HoldingsCommand =>
  c.kind === 'transfer' || c.kind === 'mint' || c.kind === 'sell';

/** How much `command` signed by `owner` can raise the holdings, read from attested state that holds
 * the owner's balance of the asset. Only fungible pre-curve assets count. A view shows the signer's
 * balances and no one else's, so a transfer's recipient is taken to be a new holder: near the line
 * this may refuse a transfer to an existing holder that the chain would accept, never the reverse. */
export function holdingsChange(command: HoldingsCommand, owner: Id, s: State): number {
  const asset = command.kind === 'sell' ? command.offer.asset : command.asset;
  const a = s.assets.get(asset);
  requireThat(a, 'Asset not found');
  if (!preCurve(a)) return 0;
  // A transfer to oneself leaves every record as it was.
  if (command.kind === 'transfer' && command.to === owner) return 0;
  const held = balanceOf(s, asset, owner);
  if (command.kind === 'mint') return held === 0n ? 1 : 0;
  const amount = command.kind === 'sell' ? command.offer.amount : command.amount;
  // Whatever moves out of a balance that it empties takes that record with it.
  const emptied = amount >= held ? 1 : 0;
  // A listing always locks one ticket; a transfer adds the recipient's record.
  return 1 - emptied;
}

/** Refuses `command` when it would raise the holdings past MIGRATION_HOLDINGS_LINE from the count
 * both witnesses attest at one block. The count is a reading, not a reservation. A view without the
 * count (taken before the line applies, or under other rules) refuses every operation that adds one. */
export function checkHoldingsLine(
  command: HoldingsCommand,
  owner: Id,
  attested: { state: State; holdings: number | null },
): void {
  const delta = holdingsChange(command, owner, attested.state);
  if (delta <= 0) return;
  requireThat(attested.holdings !== null, HOLDINGS_UNVERIFIED_TEXT);
  requireThat(!holdingsRefused(attested.holdings, delta, MIGRATION_HOLDINGS_LINE), HOLDINGS_FULL_TEXT);
}
