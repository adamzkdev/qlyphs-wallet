/** The holdings line of a ledger with history: from the
 * curve's activation, the balances and locked offers of fungible pre-curve assets grow only under a
 * fixed line, so that the recipients a later token migration can owe are bounded before any asset is
 * listed. protocol.ts applies the line; this module defines what it counts. */
import type { Id } from './codec.ts';
import type { Asset, State, Ticket } from './protocol.ts';

/** The most balance records of fungible pre-curve assets, and locked offers of them, a ledger with
 * history takes on from the curve's activation. Past it, an operation whose outcome adds one more is
 * refused; one that keeps or lowers the count passes this check (other checks still apply). With at
 * most one refund payer per listed asset, MIGRATION_RECIPIENT_UNITS × (this line + MAX_MIGRATION_ASSETS)
 * + MIGRATION_SETUP_UNITS × MAX_MIGRATION_ASSETS + MIGRATION_RECOVERY_UNITS = 4,949 fits
 * MIGRATION_POTENTIAL_BUDGET. */
export const MIGRATION_HOLDINGS_LINE = 2_250;
/** The reason of every refusal by MIGRATION_HOLDINGS_LINE. */
export const HOLDINGS_FULL = 'holdings line reached';

/** Whether an asset is a fungible pre-curve asset: every asset that is neither an inscription nor a
 * curve token (tag-0 tokens and both progressive profiles). Structural, so that every asset a later
 * migration can list is counted from the start, whether or not it is listed. */
export const preCurve = (a: Pick<Asset, 'definition'> | undefined): boolean =>
  a !== undefined && a.definition.policy !== 'inscription' && a.definition.policy !== 'curve-v3';
const assetOfKey = (key: string): Id => key.slice(0, key.indexOf(':'));

/** The holdings the line counts in `s`: balance records of fungible pre-curve assets, and offers of
 * them still locked. A locked offer counts because it can still become a buyer's balance. */
export function countHoldings(s: Readonly<State>): number {
  let n = 0;
  for (const key of s.balances.keys()) if (preCurve(s.assets.get(assetOfKey(key)))) n++;
  for (const t of s.tickets.values()) if (t.status === 'locked' && preCurve(s.assets.get(t.offer.asset))) n++;
  return n;
}
interface Changes<K, V> {
  changes(): Iterable<[K, V | undefined, V | undefined]>;
  peek(key: K): V | undefined;
}
/** How a draft changed those holdings: balance records added less those removed, and offers locked
 * less those that ended (settled or released). */
export function holdingsDelta(d: { balances: Changes<string, bigint>; tickets: Changes<string, Ticket>; assets: Changes<Id, Asset> }): number {
  let n = 0;
  for (const [key, before, after] of d.balances.changes())
    if (preCurve(d.assets.peek(assetOfKey(key)))) n += (after !== undefined ? 1 : 0) - (before !== undefined ? 1 : 0);
  const locked = (t: Ticket | undefined) => (t !== undefined && t.status === 'locked' && preCurve(d.assets.peek(t.offer.asset)) ? 1 : 0);
  for (const [, before, after] of d.tickets.changes()) n += locked(after) - locked(before);
  return n;
}
/** Whether an operation whose outcome changes the holdings by `delta`, on a ledger holding `count`, is
 * refused by `line`: only growth past the line is. */
export const holdingsRefused = (count: number, delta: number, line: number): boolean => delta > 0 && count + delta > line;
