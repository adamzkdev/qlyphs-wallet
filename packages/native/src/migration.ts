/** Token migration on a ledger with history: the
 * listed assets close at a height and each retires, once ready, from a height computed from their open
 * offers; each is replaced by a curve asset whose seed is distributed to the retired asset's holders
 * through tag 22 before it opens. Every holder's least allocation is derived here from the retired
 * balances, so a distribution is checked against the ledger, not only against its own commitment.
 * protocol.ts applies these rules; this module holds them. */
import { concat, fromHex, hex, QLYPHS_FEE_ACCOUNT, requireThat, uint, ZERO } from './codec.ts';
import type { Id, MigrateOperation } from './codec.ts';
import { buySplit, CURVE_V3, grossFor, poolOf, quoteBuy } from './curve-v3.ts';
import type { CurveV3Rules } from './curve-v3.ts';
import type { CurveBootstrap } from './curve-v3-reducer.ts';
import { PROGRESSIVE_MINT_LOTS, PROGRESSIVE_MINT_PROFILE_V2, progressiveLotFee } from './progressive-mint.ts';
import { sha512 } from './sha512.ts';
import type { Asset, State } from './protocol.ts';

/** The one-time record potential a ledger with history reserves for the migration:
 * the replacements' setup, the recipients' balances and their future exit sequences together. Spent
 * once and never replenished: the migration state counts what it used (`used`). */
export const MIGRATION_POTENTIAL_BUDGET = 5_000;
/** What one replacement's setup may add past the admission lines, charged from `m` for every listed
 * asset: its asset and symbol records, its deployer's sequence, and the balance and sequence of the
 * account that seeds it. */
export const MIGRATION_SETUP_UNITS = 5;
/** What one recipient may add: its balance of the replacement and its future exit sequence. */
export const MIGRATION_RECIPIENT_UNITS = 2;
/** The recovery account's sequence, once for the whole migration: it may seed and sign MIGRATE. */
export const MIGRATION_RECOVERY_UNITS = 1;
/** At most this many listed assets. */
export const MAX_MIGRATION_ASSETS = 64;
/** At most this many recipients for one replacement: a bound of the snapshot format. The reducer's
 * own bound is the allowance fixed at retirement (allowanceOf). */
export const MAX_MIGRATION_RECIPIENTS = 5_000;
/** At most this many accounts the release excludes from the allocation. */
export const MAX_MIGRATION_EXCLUDED = 16;
/** The allocation policy a COMMIT names: pro rata of the eligible balances at
 * retirement, floored, plus the lot-refund share: a lot price owed back is settled in replacement
 * tokens, bought by the seed as principal of its own. */
export const ALLOCATION_POLICY = 1;
/** How a listed asset's status reads from closing on, and a replacement's before it opens. */
export const ASSET_CLOSING = 'asset closing';
export const ASSET_RETIRED = 'asset retired';
export const NOT_OPEN = 'not open yet';
/** Why a listed asset waits at or after `m` instead of retiring: it stays frozen, and nothing else stops. */
export const NOT_READY_RIGHT = 'lot right still current';
export const NOT_READY_PAYER = 'refund payer is the seed payer';
export const NOT_READY_BUDGET = 'migration budget reached';
/** Why a replacement's seed waits under a pilot: every seed together would pass `seedIntake`. */
export const SEED_INTAKE_FULL = 'migration seed intake cap reached';
export const NOT_READY_RECIPIENT = 'refund payer cannot receive';
/** Why a replacement's deployment is refused when its pool would be its refund payer: ALLOC never
 * credits a pool, so its deployer deploys from another sequence instead. */
export const POOL_IS_PAYER = 'replacement pool is the refund payer';
/** The highest lot price a listed asset can owe back: the last lot of progressive-1000-v2, the
 * only progressive profile a migration lists, whose tier prices only rise. */
const largestLotPrice = (): bigint => progressiveLotFee(PROGRESSIVE_MINT_LOTS, PROGRESSIVE_MINT_PROFILE_V2);
/** The least `seedIntake` under a pilot: every replacement's seed BUY at its largest, the holders'
 * seed and the largest lot refund it may carry, each with its 1 % fee. */
export const leastSeedIntake = (replacements: readonly Pick<Replacement, 'seed'>[]): bigint =>
  replacements.reduce((n, r) => n + grossFor(BigInt(r.seed) + largestLotPrice()), 0n);
/** Tokens the seed BUY of `principal` receives on a fresh curve, or null past the end of the curve. */
const seedQuote = (principal: bigint): bigint | null => quoteBuy(0n, buySplit(grossFor(principal)).principal);

/** One replacement of a listed asset: who deploys it, who seeds and distributes it, the QTC principal
 * its seed buys for the holders (decimal base units; a lot refund is added to it as principal of its own), and the
 * earliest height it opens. Every replacement has a seed payer of its own. */
export interface Replacement {
  old: Id;
  deployer: Id;
  seedPayer: Id;
  seed: string;
  openAfter: number;
}
/** The migration of a ledger with history: the listed assets close at `close` and retire at a height at
 * or after `retireNotBefore`; each has exactly one replacement, in the same order. `excluded` accounts
 * hold no holder entitlement. `recovery` may seed or distribute in place of a lost seed payer, and
 * alone corrects a commitment. */
export interface MigrationRules {
  close: number;
  retireNotBefore: number;
  assets: Id[];
  replacements: Replacement[];
  excluded: Id[];
  recovery: Id;
  /** Present exactly when the curve runs as a pilot: the most gross QTC the replacements' seeds may
   * bring into pools together (decimal base units). The seeds are outside the pilot's own caps, so
   * this bounds them instead; a seed that would pass it is refused and refunded, and waits. */
  seedIntake?: string;
}
/** A lot refund to settle in replacement tokens: its payer and the lot price it paid. */
export interface MigrationRefund {
  payer: Id;
  amount: bigint;
}
/** A listed asset from closing on. `invalid`: not an asset the migration can list (missing, or not a
 * fungible pre-curve asset); it is left as it is. `closing`: frozen, not retired yet; `reason` says why
 * it waits once `m` is reached. `retired`: at height `retired`, from the state after that block's
 * expiries (the snapshot block `snapshot` is its parent), with the facts every entitlement is derived
 * from. */
export interface Listed {
  status: 'invalid' | 'closing' | 'retired';
  reason: string | null;
  retired: number | null;
  snapshot: Id | null;
  /** Balance records of the asset at retirement: the recipient allowance before the refund slot. */
  holders: number;
  /** How many of them hold an entitlement (eligible holders): every one is named by a complete list. */
  eligible: number;
  /** The balances of eligible holders at retirement (excluded accounts and the seed payer left out). */
  supply: bigint;
  /** Commits to every balance of the asset at retirement (holdersDigest). */
  digest: Id | null;
  refund: MigrationRefund | null;
}
/** A replacement asset before it opens, and once it has. `seeder` seeded `seeded` tokens by the BUY at
 * `receipt`; while distributing they are held here (not in any balance), and `pending` lists the
 * allocations of stream `generation` received so far, in order. */
export interface Bootstrap {
  old: Id;
  phase: 'reserved' | 'seeded' | 'distributing' | 'complete';
  seeded: bigint;
  seeder: Id | null;
  receipt: { height: number; index: number } | null;
  generation: number;
  count: number;
  root: Id | null;
  running: Id | null;
  pending: { to: Id; amount: bigint }[];
  openAt: number | null;
}
/** Present exactly from `close`: the earliest retirement height `m`, the listed assets and what each
 * became, the potential the migration has used, and each replacement's bootstrap by its asset id. */
export interface MigrationState {
  close: number;
  m: number;
  assets: Id[];
  used: number;
  listed: Map<Id, Listed>;
  boots: Map<Id, Bootstrap>;
}
export type AssetStatus =
  | 'live'
  | 'invalid'
  | 'closing'
  | 'not-ready'
  | 'retired'
  | 'reserved'
  | 'seeded'
  | 'distributing'
  | 'complete'
  | 'open';

const id32 = (x: unknown, what: string): Id => {
  requireThat(typeof x === 'string' && /^0x[0-9a-f]{64}$/.test(x), what);
  return x;
};
const height = (x: unknown, what: string): number => {
  requireThat(Number.isSafeInteger(x) && (x as number) >= 1 && (x as number) <= 0xffffffff, what);
  return x as number;
};
const sortedUnique = (xs: readonly string[]): boolean => xs.every((x, i) => i === 0 || (xs[i - 1] as string) < x);
/** Checks a `migration` rules field against the curve it runs beside: a curve on a ledger with
 * history, closing after the curve starts, sorted listed assets each with exactly one replacement,
 * a seed payer of its own for each, a recovery account distinct from every replacement account, and no
 * such account the zero account, the fee account or a pool signer. Each seed must be buyable: with the
 * highest lot refund on top it fits the curve, and alone it buys tokens; otherwise no seed BUY could
 * ever be accepted, and the holders would wait for a replacement that cannot open. */
export function checkMigrationRules(v: unknown, curve: CurveV3Rules | undefined): MigrationRules {
  const bad = 'invalid migration';
  const p = v as Record<string, unknown> | null;
  requireThat(
    p !== null &&
      typeof p === 'object' &&
      !Array.isArray(p) &&
      Object.keys(p).sort().join() ===
        (curve?.pilot ? 'assets,close,excluded,recovery,replacements,retireNotBefore,seedIntake' : 'assets,close,excluded,recovery,replacements,retireNotBefore'),
    bad,
  );
  requireThat(curve !== undefined && curve.lines === 'curve', bad);
  const close = height(p.close, bad);
  const retireNotBefore = height(p.retireNotBefore, bad);
  requireThat(close > curve.from && retireNotBefore > close, bad);
  requireThat(Array.isArray(p.assets) && p.assets.length >= 1 && p.assets.length <= MAX_MIGRATION_ASSETS, bad);
  const assets = (p.assets as unknown[]).map((x) => {
    requireThat(typeof x === 'string' && /^0x[0-9a-f]{80}$/.test(x), bad);
    return x;
  });
  requireThat(sortedUnique(assets), bad);
  requireThat(Array.isArray(p.replacements) && p.replacements.length === assets.length, bad);
  // A pool signer, or a signer of the pools' successor set, never holds a migration role.
  const signers = [curve.operator, ...curve.witnesses, ...(curve.successor ? [curve.successor.operator, ...curve.successor.witnesses] : [])];
  const account = (x: unknown): Id => {
    const a = id32(x, bad);
    requireThat(a !== ZERO && a !== QLYPHS_FEE_ACCOUNT && !signers.includes(a), bad);
    return a;
  };
  const replacements = (p.replacements as unknown[]).map((raw, i): Replacement => {
    const r = raw as Record<string, unknown> | null;
    requireThat(
      r !== null && typeof r === 'object' && !Array.isArray(r) &&
        Object.keys(r).sort().join() === 'deployer,old,openAfter,seed,seedPayer' &&
        r.old === assets[i],
      bad,
    );
    const deployer = account(r.deployer),
      seedPayer = account(r.seedPayer);
    requireThat(typeof r.seed === 'string' && /^[1-9][0-9]{0,37}$/.test(r.seed) && BigInt(r.seed) >= CURVE_V3.minBuyGross, bad);
    requireThat(seedQuote(BigInt(r.seed) + largestLotPrice()) !== null && (seedQuote(BigInt(r.seed)) ?? 0n) > 0n, bad);
    const openAfter = height(r.openAfter, bad);
    requireThat(openAfter >= retireNotBefore, bad);
    return { old: assets[i] as Id, deployer, seedPayer, seed: r.seed as string, openAfter };
  });
  // A deployer never seeds, and a seed payer never deploys, any replacement (its own included); each
  // replacement has its own seed payer, so that one lost key stalls one replacement only.
  const deployers = new Set(replacements.map((r) => r.deployer));
  const payers = new Set(replacements.map((r) => r.seedPayer));
  requireThat(payers.size === replacements.length && replacements.every((r) => !deployers.has(r.seedPayer)), bad);
  const recovery = account(p.recovery);
  requireThat(!deployers.has(recovery) && !payers.has(recovery), bad);
  requireThat(Array.isArray(p.excluded) && p.excluded.length <= MAX_MIGRATION_EXCLUDED, bad);
  const excluded = (p.excluded as unknown[]).map((x) => {
    const a = id32(x, bad);
    requireThat(a !== ZERO, bad);
    return a;
  });
  requireThat(sortedUnique(excluded), bad);
  // Every listed asset's setup, and the recovery account's sequence, are charged from `m` on.
  requireThat(MIGRATION_SETUP_UNITS * assets.length + MIGRATION_RECOVERY_UNITS <= MIGRATION_POTENTIAL_BUDGET, bad);
  if (!curve.pilot) return { close, retireNotBefore, assets, replacements, excluded, recovery };
  // Under a pilot every seed fits the seed intake together, each with the largest lot refund it may
  // carry: the seed BUY charges both, so no replacement can wait on the cap.
  requireThat(typeof p.seedIntake === 'string' && /^[1-9][0-9]{0,37}$/.test(p.seedIntake), bad);
  const seedIntake = p.seedIntake as string;
  requireThat(leastSeedIntake(replacements) <= BigInt(seedIntake), bad);
  return { close, retireNotBefore, assets, replacements, excluded, recovery, seedIntake };
}

/** A record of a map read without taking a draft's copy of it. */
const peek = <V>(m: Map<Id, V>, key: Id): V | undefined =>
  'peek' in m ? (m as unknown as { peek(k: Id): V | undefined }).peek(key) : m.get(key);
export const replacementOf = (rules: MigrationRules, old: Id): Replacement => {
  const r = rules.replacements.find((x) => x.old === old);
  requireThat(r, 'not a listed asset');
  return r;
};
/** The status of asset `id` in `s`: a listed asset closes at `close`, is `not-ready` from `m` while it
 * waits, and retires; a replacement goes through its bootstrap and opens at `openAt`; an invalid listed
 * asset, and every other asset, are left as they are. */
export function assetStatus(s: Readonly<State>, id: Id): AssetStatus {
  const m = s.migration;
  if (!m) return 'live';
  const l = m.listed.get(id);
  if (l) {
    if (l.status === 'invalid') return 'invalid';
    if (l.status === 'retired') return 'retired';
    return s.height >= m.m ? 'not-ready' : 'closing';
  }
  const b = peek(m.boots, id);
  if (!b) return 'live';
  if (b.phase === 'complete' && b.openAt !== null && s.height >= b.openAt) return 'open';
  return b.phase;
}
/** Why a MINT, TRANSFER or OFFER of `id` is refused by the migration, or null. */
export function statusRefusal(s: Readonly<State>, id: Id): string | null {
  const status = assetStatus(s, id);
  if (status === 'live' || status === 'open' || status === 'invalid') return null;
  return status === 'closing' || status === 'not-ready' ? ASSET_CLOSING : status === 'retired' ? ASSET_RETIRED : NOT_OPEN;
}
/** Whether `id` is a listed asset that has retired. */
export const isRetired = (s: Readonly<State>, id: Id): boolean => s.migration?.listed.get(id)?.status === 'retired';
/** Whether tag 22 is read at the state's height: from `m` on. */
export const migrateRead = (s: Readonly<State>): boolean => s.migration !== undefined && s.height >= s.migration.m;

const balanceKey = (asset: Id, owner: Id) => `${asset}:${owner}`;
/** The balances of `asset`, by owner, in increasing owner order. */
function holdersOf(s: Readonly<State>, asset: Id): [Id, bigint][] {
  const prefix = `${asset}:`;
  const out: [Id, bigint][] = [];
  // An ALLOC reads them from its operation's draft: the retired asset's balances, which no receipt
  // changes, read without copying.
  const b = s.balances as Map<string, bigint> & { peekEntries?: () => Iterable<[string, bigint]> };
  for (const [key, n] of b.peekEntries ? b.peekEntries() : b) if (key.length === prefix.length + 66 && key.startsWith(prefix)) out.push([key.slice(prefix.length), n]);
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}
/** The digest of every balance of `asset`, in owner order: the state a COMMIT names. */
export function holdersDigest(asset: Id, holders: readonly [Id, bigint][]): Id {
  return hex(
    sha512(
      concat(
        new TextEncoder().encode('Qlyphs/Migration/holders\0'),
        fromHex(asset, 40),
        uint(BigInt(holders.length), 4),
        ...holders.flatMap(([owner, n]) => [fromHex(owner, 32), uint(n, 16)]),
      ),
    ).slice(0, 32),
  );
}
/** Whether a holder of the retired asset holds an entitlement: not an excluded account, the zero or fee
 * account, or the replacement's seed payer. */
const eligible = (rules: MigrationRules, r: Replacement, owner: Id): boolean =>
  !rules.excluded.includes(owner) && owner !== ZERO && owner !== QLYPHS_FEE_ACCOUNT && owner !== r.seedPayer;
/** The facts of listed asset `id` retiring in `s`: its holders, their eligible supply, the digest of its
 * balances, and its pending lot refund. */
function retirementFacts(s: Readonly<State>, rules: MigrationRules, id: Id): Pick<Listed, 'holders' | 'eligible' | 'supply' | 'digest' | 'refund'> {
  const r = replacementOf(rules, id);
  const holders = holdersOf(s, id);
  let supply = 0n,
    count = 0;
  for (const [owner, n] of holders)
    if (eligible(rules, r, owner)) {
      supply += n;
      count++;
    }
  const refund = s.assets.get(id)?.closed?.refund;
  return {
    holders: holders.length,
    eligible: count,
    supply,
    digest: holdersDigest(id, holders),
    refund: refund && refund.status === 'pending' ? { payer: refund.payer, amount: refund.amount } : null,
  };
}
/** The recipients a retired asset's replacement may name: its holders at retirement, and the refund
 * payer's slot. Fixed at retirement, and reserved in the budget then. */
export const allowanceOf = (l: Listed): number => l.holders + (l.refund ? 1 : 0);
/** The QTC principal a replacement's seed must buy: the holders' principal when any holder is
 * eligible, and the lot refund's price. */
export function seedPrincipal(l: Listed, r: Replacement): { holders: bigint; refund: bigint } {
  return { holders: l.supply > 0n ? BigInt(r.seed) : 0n, refund: l.refund?.amount ?? 0n };
}
/** The exact gross amount of a replacement's seed BUY (its 1 % fee on top of the principal), or 0n
 * when nothing is owed to anyone. */
export function seedGross(l: Listed, r: Replacement): bigint {
  const p = seedPrincipal(l, r);
  return p.holders + p.refund === 0n ? 0n : grossFor(p.holders + p.refund);
}
/** How `seeded` tokens split: the refund's share in proportion to its principal, floored, and
 * the rest for the holders. */
export function seedShares(l: Listed, r: Replacement, seeded: bigint): { holders: bigint; refund: bigint } {
  const p = seedPrincipal(l, r);
  const refund = p.refund === 0n ? 0n : (seeded * p.refund) / (p.holders + p.refund);
  return { holders: seeded - refund, refund };
}
/** The least allocation of `owner` (ALLOCATION_POLICY): its holder share of the holders' tokens,
 * floor(holders' tokens × balance / eligible supply) if it is an eligible holder, plus the refund's
 * whole share if it is the refund payer. */
export function minimumOf(s: Readonly<State>, rules: MigrationRules, l: Listed, old: Id, seeded: bigint, owner: Id): bigint {
  const r = replacementOf(rules, old);
  const shares = seedShares(l, r, seeded);
  const balance = s.balances.get(balanceKey(old, owner)) ?? 0n;
  const held = balance > 0n && l.supply > 0n && eligible(rules, r, owner) ? (shares.holders * balance) / l.supply : 0n;
  return held + (l.refund && l.refund.payer === owner ? shares.refund : 0n);
}
/** How many recipients a complete list of retired asset `old` names: every eligible holder, and the
 * refund payer if it is not one of them. */
export function recipientsOf(s: Readonly<State>, rules: MigrationRules, l: Listed, old: Id): number {
  const payer = l.refund?.payer;
  const holds = payer !== undefined && (s.balances.get(balanceKey(old, payer)) ?? 0n) > 0n && eligible(rules, replacementOf(rules, old), payer);
  return l.eligible + (payer !== undefined && !holds ? 1 : 0);
}

/** Every recipient a complete list of the retired asset `old` names, with its least allocation, in
 * increasing order: each eligible holder, and the refund payer. What a distribution tool, and anyone
 * checking its file, derives from the ledger. */
export function leastAllocations(s: Readonly<State>, rules: MigrationRules, old: Id, seeded: bigint): { to: Id; amount: bigint }[] {
  const l = s.migration?.listed.get(old);
  requireThat(l && l.status === 'retired', 'not a retired asset');
  const r = replacementOf(rules, old);
  const out = new Map<Id, bigint>();
  for (const [owner] of holdersOf(s, old)) if (eligible(rules, r, owner)) out.set(owner, minimumOf(s, rules, l, old, seeded, owner));
  if (l.refund) out.set(l.refund.payer, minimumOf(s, rules, l, old, seeded, l.refund.payer));
  return [...out]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([to, amount]) => ({ to, amount }));
}
/** The entitled recipients of retired asset `old` in order, and for each position the sum of the least
 * allocations from that recipient on (`rest`, one longer than `to`). It depends only on the key below:
 * the asset's balances, fixed from retirement and committed by its digest, the rules of its
 * replacement and the seed, so it is computed once per key instead of once per ALLOC. */
const coverages = new Map<string, { to: Id[]; rest: bigint[] }>();
function coverage(s: Readonly<State>, rules: MigrationRules, l: Listed, old: Id, seeded: bigint): { to: Id[]; rest: bigint[] } {
  const r = replacementOf(rules, old);
  const key = [old, l.digest, l.supply, seeded, r.seed, r.seedPayer, l.refund?.payer, l.refund?.amount, ...rules.excluded].join('|');
  let c = coverages.get(key);
  if (!c) {
    const least = leastAllocations(s, rules, old, seeded);
    const rest: bigint[] = new Array(least.length + 1).fill(0n);
    for (let i = least.length - 1; i >= 0; i--) rest[i] = (rest[i + 1] as bigint) + (least[i] as { amount: bigint }).amount;
    c = { to: least.map((x) => x.to), rest };
    if (coverages.size >= MAX_MIGRATION_ASSETS) coverages.clear();
    coverages.set(key, c);
  }
  return c;
}
/** What a replacement's allocation stream is bound to: the network, the retirement and the seed. */
export interface StreamContext {
  genesis: Id;
  close: number;
  snapshot: Id;
  digest: Id;
  old: Id;
  asset: Id;
  seedHeight: number;
  seedIndex: number;
  seeded: bigint;
}
/** The start of a replacement's allocation stream: the network, the migration's closing height, the
 * allocation policy, the retirement snapshot and holders digest, both asset ids, the seed's receipt and
 * inventory, the recipient count, the total and the stream generation. */
export function allocStart(c: StreamContext, count: number, total: bigint, generation: number): Id {
  return hex(
    sha512(
      concat(
        new TextEncoder().encode('Qlyphs/Migration/alloc-start\0'),
        fromHex(c.genesis, 32),
        uint(BigInt(c.close), 4),
        Uint8Array.of(ALLOCATION_POLICY),
        fromHex(c.snapshot, 32),
        fromHex(c.digest, 32),
        fromHex(c.old, 40),
        fromHex(c.asset, 40),
        uint(BigInt(c.seedHeight), 4),
        uint(BigInt(c.seedIndex), 4),
        uint(c.seeded, 16),
        uint(BigInt(count), 4),
        uint(total, 16),
        uint(BigInt(generation), 4),
      ),
    ).slice(0, 32),
  );
}
/** The stream after one more allocation: it commits to every allocation and to their order. */
export function allocStep(running: Id, to: Id, amount: bigint): Id {
  return hex(
    sha512(concat(new TextEncoder().encode('Qlyphs/Migration/alloc\0'), fromHex(running, 32), fromHex(to, 32), uint(amount, 16))).slice(0, 32),
  );
}
/** The root of a whole allocation list in stream `generation`, as COMMIT (generation 0) or CORRECT
 * (the generation it starts) names it. */
export function allocRoot(c: StreamContext, entries: readonly { to: Id; amount: bigint }[], generation = 0): Id {
  const total = entries.reduce((n, x) => n + x.amount, 0n);
  return entries.reduce((r, x) => allocStep(r, x.to, x.amount), allocStart(c, entries.length, total, generation));
}

function credit(s: State, asset: Id, owner: Id, amount: bigint): void {
  const n = (s.balances.get(balanceKey(asset, owner)) ?? 0n) + amount;
  requireThat(n >= 0n, 'insufficient available tokens');
  if (n === 0n) s.balances.delete(balanceKey(asset, owner));
  else s.balances.set(balanceKey(asset, owner), n);
}
/** The tokens a bootstrap holds outside every balance: its seed, while it is distributed. */
export const heldBy = (b: Bootstrap | undefined): bigint => (b && b.phase === 'distributing' ? b.seeded : 0n);
/** The longest an offer stays locked after the block that creates it (protocol.ts applyOperation). */
const MAX_OFFER_BLOCKS = 100_800;
/** Every listed asset's eligible fungible policy at closing. */
const LISTED_POLICIES: readonly string[] = ['open', 'issuer', 'progressive-v2'];
/** The budget charged in `m` at `height`: from `m`, every listed asset's setup and the recovery
 * account's sequence, and each retired asset's recipient allowance. */
function charged(m: MigrationState, height: number): number {
  let used = height >= m.m ? MIGRATION_SETUP_UNITS * m.assets.length + MIGRATION_RECOVERY_UNITS : 0;
  for (const l of m.listed.values()) if (l.status === 'retired') used += MIGRATION_RECIPIENT_UNITS * allowanceOf(l);
  return used;
}

/** Block start, after the block's expiries are released. At `close` the migration state appears: each
 * listed asset is `closing`, or `invalid` if it does not exist or is not a fungible pre-curve asset,
 * and `m` is computed from the offers still locked on listed assets. From `m`, each
 * closing asset retires at the first block it is ready (no lot right still current, its refund payer
 * neither its seed payer nor an account ALLOC never credits, its recipient allowance within the budget): its symbol leaves the index, reserved
 * for its replacement, and the facts of its holders are recorded from this state, which no expiry can
 * change any more. An asset that is not ready waits, frozen, and says why; nothing else stops. A locked
 * offer on a listed asset at its retirement is an invariant failure: the block is refused. */
export function stepMigration(s: State, rules: MigrationRules | undefined, parent: Id): void {
  if (!rules || s.height < rules.close) return;
  if (s.migration === undefined) {
    let last = 0;
    const listed = new Map<Id, Listed>();
    for (const id of rules.assets) {
      const a = s.assets.get(id);
      const valid = a !== undefined && LISTED_POLICIES.includes(a.definition.policy);
      listed.set(id, { status: valid ? 'closing' : 'invalid', reason: null, retired: null, snapshot: null, holders: 0, eligible: 0, supply: 0n, digest: null, refund: null });
    }
    for (const t of s.tickets.values())
      if (t.status === 'locked' && listed.get(t.offer.asset)?.status === 'closing') last = Math.max(last, t.offer.expiry);
    s.migration = { close: rules.close, m: Math.max(rules.retireNotBefore, last + 1), assets: [...rules.assets], used: 0, listed, boots: new Map() };
  }
  const m = s.migration;
  if (s.height < m.m) return;
  const listed = new Map(m.listed);
  let used = m.used === 0 ? MIGRATION_SETUP_UNITS * m.assets.length + MIGRATION_RECOVERY_UNITS : m.used;
  let changed = used !== m.used;
  for (const id of m.assets) {
    const l = listed.get(id) as Listed;
    if (l.status !== 'closing') continue;
    const a = s.assets.get(id) as Asset;
    const r = replacementOf(rules, id);
    const facts = retirementFacts(s, rules, id);
    const reason =
      a.right !== undefined && a.right !== null
        ? NOT_READY_RIGHT
        : facts.refund && facts.refund.payer === r.seedPayer
          ? NOT_READY_PAYER
          : facts.refund && (facts.refund.payer === ZERO || facts.refund.payer === QLYPHS_FEE_ACCOUNT)
            ? NOT_READY_RECIPIENT
            : used + MIGRATION_RECIPIENT_UNITS * (facts.holders + (facts.refund ? 1 : 0)) > MIGRATION_POTENTIAL_BUDGET
              ? NOT_READY_BUDGET
              : null;
    if (reason !== null) {
      if (l.reason !== reason) {
        listed.set(id, { ...l, reason });
        changed = true;
      }
      continue;
    }
    for (const t of s.tickets.values()) requireThat(!(t.status === 'locked' && t.offer.asset === id), 'migration offer at retirement');
    requireThat(s.symbols.get(a.definition.symbol) === id, 'migration symbol');
    s.symbols.delete(a.definition.symbol);
    const retired: Listed = { status: 'retired', reason: null, retired: s.height, snapshot: parent, ...facts };
    listed.set(id, retired);
    used += MIGRATION_RECIPIENT_UNITS * allowanceOf(retired);
    changed = true;
  }
  if (changed) s.migration = { ...m, used, listed };
}

/** The curve reducer's view of the migration, bound to one operation's draft `s`: a reserved symbol
 * only its replacement's deployer may claim, with no first buy, pilot or not (the migration lane), and
 * not while its pool would be the refund payer (ALLOC never credits a pool); a
 * replacement takes one seed of exactly its committed gross amount, from its seed payer or the recovery
 * account, outside every pilot cap, and refuses every other trade until it opens, and every fee claim
 * of its creator or Qlyphs until its distribution completes. `setup` turns true when the operation is a
 * replacement's setup step, which the admission lines never refuse (its potential is charged from
 * `m`). */
export function curveBootstrap(s: State, rules: MigrationRules): CurveBootstrap & { setup: boolean } {
  const m = s.migration;
  const reserved = (symbol: string): Id | undefined =>
    m ? m.assets.find((id) => m.listed.get(id)?.status === 'retired' && peek(s.assets, id)?.definition.symbol === symbol) : undefined;
  const hooks = {
    setup: false,
    claims(symbol: string, owner: Id, buy: bigint): boolean {
      const old = reserved(symbol);
      return old !== undefined && owner === replacementOf(rules, old).deployer && buy === 0n;
    },
    deploy(symbol: string, owner: Id, buy: bigint, pools: Id[]): string | null {
      const old = reserved(symbol);
      if (old === undefined) return null;
      if (owner !== replacementOf(rules, old).deployer || buy !== 0n) return 'symbol reserved';
      const payer = m?.listed.get(old)?.refund?.payer;
      return payer !== undefined && pools.includes(payer) ? POOL_IS_PAYER : null;
    },
    deployed(asset: Id, symbol: string): void {
      const old = reserved(symbol);
      if (old === undefined || !m) return;
      m.boots.set(asset, { old, phase: 'reserved', seeded: 0n, seeder: null, receipt: null, generation: 0, count: 0, root: null, running: null, pending: [], openAt: null });
      hooks.setup = true;
    },
    buy(asset: Id, owner: Id): bigint | string | null {
      const b = m ? peek(m.boots, asset) : undefined;
      if (!m || !b || assetStatus(s, asset) === 'open') return null;
      const r = replacementOf(rules, b.old);
      const gross = seedGross(m.listed.get(b.old) as Listed, r);
      if (!(b.phase === 'reserved' && gross > 0n && (owner === r.seedPayer || owner === rules.recovery))) return NOT_OPEN;
      return rules.seedIntake !== undefined && seedsTaken(s, m, rules) + gross > BigInt(rules.seedIntake) ? SEED_INTAKE_FULL : gross;
    },
    seeded(asset: Id, owner: Id, tokens: bigint, at: { height: number; index: number }): void {
      const b = m?.boots.get(asset);
      requireThat(b && b.phase === 'reserved', 'seed invariant');
      b.phase = 'seeded';
      b.seeded = tokens;
      b.seeder = owner;
      b.receipt = at;
      m!.boots.set(asset, b);
      hooks.setup = true;
    },
    sell(asset: Id): string | null {
      const b = m ? peek(m.boots, asset) : undefined;
      return b && assetStatus(s, asset) !== 'open' ? NOT_OPEN : null;
    },
    claim(asset: Id, cls: number): string | null {
      const b = m ? peek(m.boots, asset) : undefined;
      return b && cls !== 2 && b.phase !== 'complete' ? NOT_OPEN : null;
    },
  };
  return hooks;
}

/** The gross QTC every accepted seed brought into its pool: derived from the bootstraps, so that an
 * orphaned seed frees its share with its block. A replacement holds its retired asset's symbol, so
 * each is found from its listed asset without iterating a draft's maps. */
export function seedsTaken(s: Readonly<State>, m: Readonly<MigrationState>, rules: MigrationRules): bigint {
  let n = 0n;
  for (const old of m.assets) {
    const l = m.listed.get(old);
    const symbol = l?.status === 'retired' ? peek(s.assets, old)?.definition.symbol : undefined;
    const asset = symbol === undefined ? undefined : peek(s.symbols, symbol);
    const b = asset === undefined ? undefined : peek(m.boots, asset);
    if (l && b && b.old === old && b.seeder !== null) n += seedGross(l, replacementOf(rules, old));
  }
  return n;
}
/** The context replacement `asset`'s stream is bound to, read from the state. */
export function streamContext(genesis: Id, m: MigrationState, l: Listed, b: Bootstrap, asset: Id): StreamContext {
  return {
    genesis,
    close: m.close,
    snapshot: l.snapshot as Id,
    digest: l.digest as Id,
    old: b.old,
    asset,
    seedHeight: b.receipt?.height ?? 0,
    seedIndex: b.receipt?.index ?? 0,
    seeded: b.seeded,
  };
}
/** MIGRATE (tag 22) by `owner`, on an operation's draft.
 *
 * COMMIT (the seed payer or the recovery account) seals a seeded replacement's distribution. It names
 * the allocation policy, the retirement snapshot and holders digest and the seed's receipt, each
 * checked against the state; its total is exactly the seed, and its count at most the allowance fixed
 * at retirement. The seed leaves its seeder's balance into the bootstrap. A replacement whose seed is
 * nothing (no eligible holder and no refund) commits a count of 0 from `reserved` and completes.
 *
 * ALLOC (either of them) appends allocations to the current stream generation in increasing recipient
 * order. Each recipient is an eligible holder of the retired asset or its refund payer, and receives at
 * least its least allocation (minimumOf); the list so far skips no entitled recipient, and what remains
 * must still cover every least allocation not yet listed. The ALLOC that completes the count must reproduce the root, the total and every least
 * allocation, and credits every allocation at once; the asset's pending lot refund is then settled in
 * replacement tokens.
 *
 * RESTART (either of them) drops a stream's pending allocations and starts the next generation of the
 * same commitment; CORRECT (the recovery account alone) does the same with a new count and root. Both
 * are possible only while distributing, so before any credit, and charge nothing: the allowance was
 * reserved at retirement. Any failed check rejects the operation whole. */
export function applyMigrate(s: State, genesis: Id, curve: CurveV3Rules, rules: MigrationRules, owner: Id, op: MigrateOperation): void {
  const m = s.migration;
  requireThat(m && s.height >= m.m, 'migration not started');
  const b = m.boots.get(op.asset);
  requireThat(b, 'not a replacement');
  const r = replacementOf(rules, b.old);
  const l = m.listed.get(b.old) as Listed;
  if (op.kind === 'migrateCorrect') requireThat(owner === rules.recovery, 'not the recovery account');
  else requireThat(owner === r.seedPayer || owner === rules.recovery, 'not the seed payer');
  if (op.kind === 'migrateCommit') {
    const gross = seedGross(l, r);
    requireThat(gross === 0n ? b.phase === 'reserved' : b.phase === 'seeded', 'replacement not seeded');
    requireThat(
      op.policy === ALLOCATION_POLICY &&
        op.snapshot === l.snapshot &&
        op.digest === l.digest &&
        op.seedHeight === (b.receipt?.height ?? 0) &&
        op.seedIndex === (b.receipt?.index ?? 0),
      'commitment of another context',
    );
    requireThat(op.total === b.seeded, 'total differs from the seed');
    // The count is exactly the recipients a complete list names (within the allowance reserved).
    requireThat(op.count === recipientsOf(s, rules, l, b.old) && op.count <= allowanceOf(l), 'invalid recipient count');
    if (gross === 0n) {
      // Nothing is owed to anyone: no recipient, nothing held, and the replacement completes.
      b.phase = 'complete';
      b.root = op.root;
      b.running = op.root;
      b.openAt = Math.max(r.openAfter, s.height + 1);
      m.boots.set(op.asset, b);
      return;
    }
    const seeder = b.seeder as Id;
    requireThat((s.balances.get(balanceKey(op.asset, seeder)) ?? 0n) === b.seeded, 'seed balance invariant');
    credit(s, op.asset, seeder, -b.seeded);
    b.phase = 'distributing';
    b.count = op.count;
    b.root = op.root;
    b.running = allocStart(streamContext(genesis, m, l, b, op.asset), op.count, op.total, b.generation);
    m.boots.set(op.asset, b);
    return;
  }
  requireThat(b.phase === 'distributing' && b.running !== null, 'replacement not distributing');
  requireThat(op.generation === b.generation, 'stale stream generation');
  if (op.kind === 'migrateRestart' || op.kind === 'migrateCorrect') {
    requireThat(b.generation < 0xffffffff, 'stream generations exhausted');
    if (op.kind === 'migrateCorrect') {
      requireThat(op.count === recipientsOf(s, rules, l, b.old), 'invalid recipient count');
      b.count = op.count;
      b.root = op.root;
    }
    b.generation += 1;
    b.pending = [];
    b.running = allocStart(streamContext(genesis, m, l, b, op.asset), b.count, b.seeded, b.generation);
    m.boots.set(op.asset, b);
    return;
  }
  requireThat(b.pending.length + op.entries.length <= b.count, 'too many recipients');
  // Neither the pool nor its successor's address ever receives an allocation.
  const pools = [poolOf(genesis, op.asset, curve).address, ...(curve.successor ? [poolOf(genesis, op.asset, curve.successor).address] : [])];
  let total = b.pending.reduce((n, x) => n + x.amount, 0n);
  let last = b.pending.at(-1)?.to ?? null;
  let running = b.running;
  for (const x of op.entries) {
    requireThat(last === null || x.to > last, 'recipients out of order');
    requireThat(x.to !== ZERO && x.to !== QLYPHS_FEE_ACCOUNT && !pools.includes(x.to) && x.to !== r.seedPayer, 'invalid recipient');
    const holder = (s.balances.get(balanceKey(b.old, x.to)) ?? 0n) > 0n && eligible(rules, r, x.to);
    requireThat(holder || l.refund?.payer === x.to, 'not an entitled recipient');
    requireThat(x.amount >= minimumOf(s, rules, l, b.old, b.seeded, x.to), 'allocation below the entitlement');
    total += x.amount;
    requireThat(total <= b.seeded, 'allocation exceeds the seed');
    running = allocStep(running, x.to, x.amount);
    b.pending.push({ to: x.to, amount: x.amount });
    last = x.to;
  }
  // The list so far is the first entitled recipients, none skipped, and what remains of the seed still
  // covers the least allocation of every one after them: otherwise the list could never complete, and
  // only a RESTART would undo it.
  const cover = coverage(s, rules, l, b.old, b.seeded);
  const k = b.pending.length;
  requireThat(cover.to[k - 1] === last && b.seeded - total >= (cover.rest[k] as bigint), 'allocation leaves an entitled recipient uncovered');
  b.running = running;
  if (b.pending.length === b.count) {
    // Distinct entitled recipients, as many as a complete list names: every eligible holder and the
    // refund payer are in it, each with at least its least allocation.
    requireThat(running === b.root && total === b.seeded, 'allocation differs from its commitment');
    for (const x of b.pending) if (x.amount > 0n) credit(s, op.asset, x.to, x.amount);
    const old = s.assets.get(b.old);
    const refund = old?.closed?.refund;
    if (l.refund) {
      requireThat(old && refund && refund.status === 'pending' && refund.payer === l.refund.payer, 'refund settlement invariant');
      refund.status = 'settled';
      s.assets.set(b.old, old);
    }
    b.phase = 'complete';
    b.pending = [];
    b.openAt = Math.max(r.openAfter, s.height + 1);
  }
  m.boots.set(op.asset, b);
}

/** Each distributing bootstrap's running stream is its start folded over its pending allocations: a
 * restored state cannot carry a stream its own entries do not produce. Checked when a snapshot is
 * restored, the only way a state arrives without being replayed. */
export function assertMigrationStreams(s: Readonly<State>, genesis: Id): void {
  const m = s.migration;
  if (!m) return;
  for (const [id, b] of m.boots) {
    if (b.phase !== 'distributing') continue;
    const l = m.listed.get(b.old) as Listed;
    const start = allocStart(streamContext(genesis, m, l, b, id), b.count, b.seeded, b.generation);
    requireThat(b.pending.reduce((r, x) => allocStep(r, x.to, x.amount), start) === b.running, 'bootstrap stream invariant');
  }
}

/** The migration's invariants, once per block: the state present exactly from `close`, matching the
 * rules; each listed asset consistent with its status (a retired one out of the symbol index, with the
 * holders, supply and digest it recorded still those of its balances and no locked offer; a closing one
 * in the index); each bootstrap consistent with its phase; the budget used equal to what is charged,
 * within the budget; and a lot refund settled exactly when its replacement completed. */
export function assertMigrationInvariants(s: Readonly<State>, rules: MigrationRules | undefined, known: boolean): void {
  const m = s.migration;
  if (known) requireThat((m !== undefined) === (rules !== undefined && s.height >= rules.close), 'migration state invariant');
  if (!m) return;
  requireThat(
    Number.isSafeInteger(m.close) && Number.isSafeInteger(m.m) && m.close <= s.height && m.m > m.close &&
      m.assets.length >= 1 && sortedUnique(m.assets) && m.listed.size === m.assets.length && m.assets.every((id) => m.listed.has(id)),
    'migration state invariant',
  );
  // An offer lasts at most MAX_OFFER_BLOCKS after the block that locks it, and none is locked on a
  // listed asset from `close`: `m` is at most that far past it.
  if (rules)
    requireThat(
      m.close === rules.close && m.m >= rules.retireNotBefore && m.m <= Math.max(rules.retireNotBefore, m.close + MAX_OFFER_BLOCKS) &&
        m.assets.join() === rules.assets.join(),
      'migration state invariant',
    );
  for (const id of m.assets) {
    const l = m.listed.get(id) as Listed;
    const a = s.assets.get(id);
    if (l.status === 'invalid') {
      requireThat(!(a && LISTED_POLICIES.includes(a.definition.policy)) && l.reason === null && l.retired === null && l.digest === null, 'migration state invariant');
      continue;
    }
    requireThat(a && LISTED_POLICIES.includes(a.definition.policy), 'migration state invariant');
    const held = s.symbols.get(a.definition.symbol);
    if (l.status === 'closing') {
      requireThat(
        held === id && l.retired === null && l.snapshot === null && l.digest === null && l.refund === null && (l.reason === null || s.height >= m.m),
        'migration symbol invariant',
      );
      continue;
    }
    requireThat(held !== id && l.retired !== null && l.retired >= m.m && l.retired <= s.height && l.reason === null && l.snapshot !== null, 'migration symbol invariant');
    fromHex(l.snapshot as Id, 32);
    if (rules) {
      const facts = retirementFacts(s, rules, id);
      requireThat(facts.holders === l.holders && facts.eligible === l.eligible && facts.supply === l.supply && facts.digest === l.digest, 'retired holders invariant');
      requireThat(l.refund === null || (a.closed?.refund?.payer === l.refund.payer && a.closed.refund.amount === l.refund.amount), 'retired holders invariant');
    }
  }
  for (const t of s.tickets.values()) {
    if (t.status !== 'locked') continue;
    const l = m.listed.get(t.offer.asset);
    if (l && l.status !== 'invalid') requireThat(l.status === 'closing' && t.offer.expiry < m.m && t.createdHeight < m.close, 'migration offer invariant');
  }
  const olds = new Set<Id>();
  for (const [id, b] of m.boots) {
    const a = s.assets.get(id);
    const l = m.listed.get(b.old);
    requireThat(a && a.definition.policy === 'curve-v3' && l && l.status === 'retired' && !olds.has(b.old), 'bootstrap invariant');
    olds.add(b.old);
    const old = s.assets.get(b.old) as Asset;
    requireThat(a.definition.symbol === old.definition.symbol && s.symbols.get(a.definition.symbol) === id, 'bootstrap invariant');
    requireThat(Number.isSafeInteger(b.generation) && b.generation >= 0 && b.generation <= 0xffffffff, 'bootstrap invariant');
    const sealed = b.phase === 'distributing' || b.phase === 'complete';
    const empty = b.seeded === 0n;
    requireThat(
      (b.phase === 'reserved'
        ? empty && b.seeder === null && b.receipt === null
        : b.phase === 'seeded'
          ? !empty && b.seeder !== null && b.receipt !== null
          : empty
            ? b.phase === 'complete' && b.seeder === null && b.receipt === null && b.count === 0
            : b.seeder !== null && b.receipt !== null && b.count >= 1) &&
        (sealed ? b.root !== null && b.running !== null : b.count === 0 && b.root === null && b.running === null && b.generation === 0) &&
        (b.phase === 'distributing' ? b.pending.length < b.count : b.pending.length === 0) &&
        (b.phase === 'complete') === (b.openAt !== null) &&
        (b.openAt === null || (Number.isSafeInteger(b.openAt) && b.openAt >= 1)) &&
        (b.phase !== 'complete' || b.running === b.root),
      'bootstrap invariant',
    );
    if (rules) {
      const r = replacementOf(rules, b.old);
      requireThat(a.creator === r.deployer && (b.seeder === null || b.seeder === r.seedPayer || b.seeder === rules.recovery), 'bootstrap invariant');
      if (b.phase === 'seeded') requireThat((s.balances.get(balanceKey(id, b.seeder as Id)) ?? 0n) === b.seeded, 'bootstrap invariant');
      requireThat(b.count <= allowanceOf(l) && (b.openAt === null || b.openAt >= r.openAfter), 'bootstrap invariant');
      // A seed of nothing exactly when nothing is owed: no seed BUY, and completion with no recipient.
      requireThat(seedGross(l, r) === 0n ? empty && b.phase !== 'seeded' && b.phase !== 'distributing' : !(empty && b.phase === 'complete'), 'bootstrap invariant');
    }
    let total = 0n;
    b.pending.forEach((x, i) => {
      fromHex(x.to, 32);
      requireThat(x.amount >= 0n && (i === 0 || (b.pending[i - 1] as { to: Id }).to < x.to), 'bootstrap invariant');
      total += x.amount;
    });
    requireThat(total <= b.seeded, 'bootstrap invariant');
  }
  requireThat(m.used === charged(m, s.height) && m.used <= MIGRATION_POTENTIAL_BUDGET, 'migration budget invariant');
  // A lot refund of a retired asset is settled in replacement tokens exactly when its replacement
  // completed a distribution that owed it.
  for (const id of m.assets) {
    const c = s.assets.get(id)?.closed;
    const l = m.listed.get(id) as Listed;
    const boot = [...m.boots.values()].find((b) => b.old === id);
    const owed = l.status === 'retired' && l.refund !== null && boot !== undefined && boot.phase === 'complete';
    requireThat((c?.refund?.status === 'settled') === owed, 'refund settlement invariant');
  }
}
