/** progressive-mint-v3 reducer: curve trades, funding receipts, obligations and payout attempts
 * (docs/native/PROGRESSIVE-MINT-V3.md sections 4 and 5). protocol.ts calls it for tags 16 to 19 and
 * for every receipt's native multisig and transfer events. */
import { assetId, fromHex, hex, QLYPHS_FEE_ACCOUNT, requireThat, ZERO } from './codec.ts';
import type { Call, Envelope, Id, Operation } from './codec.ts';
import {
  CURVE_V3,
  costOf,
  creatorShare,
  obligationId,
  voidCostId,
  poolOf,
  quoteBuy,
  readPayout,
  readPropose,
  readRotation,
  rotationCall,
  backingAt,
  buySplit,
  sellGross,
  tradeFee,
} from './curve-v3.ts';
import type { CurveFees, CurvePilot, CurveSigners, CurveV3Rules, Leg } from './curve-v3.ts';
import { ED, LEGACY_DEPLOY_FEE, LEGACY_INSCRIBE_FEE } from './fee-schedule.ts';
import { sha512 } from './sha512.ts';
import type { Receipt, State } from './protocol.ts';

/** `cost`: the operator's share of a void pool's refund, the cost of settling it (section 4.2). */
export type ObligationKind = 'sell' | 'refund' | 'claim0' | 'claim1' | 'claim2' | 'cost';
export const OBLIGATION_KINDS: readonly ObligationKind[] = ['sell', 'refund', 'claim0', 'claim1', 'claim2', 'cost'];
/** What a pool owes one recipient. Recipient and amount never change once created. */
export interface Obligation {
  id: Id;
  asset: Id;
  kind: ObligationKind;
  recipient: Id;
  amount: bigint;
  height: number;
  index: number;
  status: 'owed' | 'paid';
  /** The live (or expired, not yet released) attempt that reserves it, by key. */
  attempt: string | null;
  /** Single-leg attempts that paid only it and failed natively: for the settlement service's
   * isolation of a payment that cannot be delivered. */
  failures: number;
  paidAt: number | null;
}
/** One payout proposal on a pool that the reducer admitted. A rotation (curve rules with a
 * successor) is an attempt with no obligation ids and one leg: the pool's whole accounted balance to
 * the same asset's pool under the successor signers. */
export interface Attempt {
  key: string;
  asset: Id;
  pool: Id;
  proposal: number;
  ids: Id[];
  legs: Leg[];
  payout: string;
  expiry: number;
  height: number;
  index: number;
  state: 'live' | 'paid' | 'failed' | 'closed' | 'expired' | 'incident';
  endedAt: number | null;
  /** True once its obligations are no longer reserved by it. */
  released: boolean;
}
/** The accounting of one pool. A void pool belongs to an asset id that was never deployed and
 * holds only the refunds of funding sent to it. */
export interface CurvePool {
  asset: Id;
  address: Id;
  nonce: bigint;
  live: boolean;
  sold: bigint;
  backing: bigint;
  cash: bigint;
  /** QTC that left the pool outside a paid attempt: the pool is halted. */
  lost: bigint;
  owed: bigint;
  /** Accrued fees by claim class: creator, protocol, settlement. */
  fees: [bigint, bigint, bigint];
  /** The unpaid claim obligation of each class, if any. */
  claims: [Id | null, Id | null, Id | null];
  halted: boolean;
  volume: bigint;
  trades: number;
  /** Under pilot rules only, on live pools: the gross QTC of every buy the pool accepted. */
  intake?: bigint;
  /** Under a successor set only, derived from the attempts and never in a digest or a snapshot (a
   * restore counts them again, trackAttempts): how many attempts are live on the pool, when any, and
   * the key of its live rotation, when one is. */
  open?: number;
  rotation?: string;
}
/** A curve trade as the market page shows it. Derived data: not part of the witnesses' digest. */
export interface CurveTrade {
  height: number;
  index: number;
  asset: Id;
  side: 'buy' | 'sell';
  trader: Id;
  qtc: bigint;
  tokens: bigint;
  fee: bigint;
  sold: bigint;
  backing: bigint;
}
export interface CurveState {
  pools: Map<Id, CurvePool>;
  /** Pool address to asset id. */
  byAddress: Map<Id, Id>;
  obligations: Map<Id, Obligation>;
  attempts: Map<string, Attempt>;
  trades: CurveTrade[];
  /** Derived from `obligations`, never in a digest or a snapshot (a restore counts them again): the
   * obligations owed, which the settlement line measures (section 8.3), and the owed sells of each
   * seller, which past the line allow one sell at a time per account. */
  owedCount: number;
  owedSells: Map<Id, number>;
  /** Excluded funding (section 4.2): the QTC of every funding receipt the protocol does not refund
   * (below the existential deposit, below a void pool's least refundable funding, or past the
   * settlement line), summed over every pool. It stays in the pools that received it, unattributed:
   * it is no pool's cash, never curve backing, never an accrued fee and never owed to anyone, and
   * nothing takes from it. In the digest and in snapshots. */
  excluded: bigint;
  /** Under pilot rules only (CurveV3Rules.pilot): the intake of every pool together, which the
   * total cap measures. In the digest and in snapshots; equal to the sum of the pools' intakes. */
  intake?: bigint;
}
export const CURVE_POLICY = 'curve-v3';
const MAX_TRADES = 5000;

export const emptyCurve = (pilot = false): CurveState => ({
  pools: new Map(),
  byAddress: new Map(),
  obligations: new Map(),
  attempts: new Map(),
  trades: [],
  owedCount: 0,
  owedSells: new Map(),
  excluded: 0n,
  ...(pilot ? { intake: 0n } : {}),
});
/** Whether `c` owes at least `line` obligations: past the settlement line (section 8.3). */
export const pastSettlementLine = (c: Readonly<CurveState>, line: number): boolean => c.owedCount >= line;
/** The derived counts of `obligations`, as owe() and the payments keep them: how many are owed, and
 * how many owed sells each seller has, sellers in the order of their first owed sell. */
export function owedCounts(obligations: ReadonlyMap<Id, Obligation>): { owedCount: number; owedSells: Map<Id, number> } {
  let owedCount = 0;
  const owedSells = new Map<Id, number>();
  for (const o of obligations.values()) {
    if (o.status !== 'owed') continue;
    owedCount++;
    if (o.kind === 'sell') owedSells.set(o.recipient, (owedSells.get(o.recipient) ?? 0) + 1);
  }
  return { owedCount, owedSells };
}
export const attemptKey = (pool: Id, proposal: number): string => `${pool}:${proposal}`;
export const isCurveOperation = (kind: Operation['kind']): boolean =>
  kind === 'deployCurve' || kind === 'buyCurve' || kind === 'sellCurve' || kind === 'claimCurve';

/** The key sets a curveV3 rules field may have: the curve of its own chain (optional fixed fees), or
 * the curve of a ledger that already holds history (CurveV3Rules.lines), with any of its optional
 * fields, fixed fees included. */
const OWN_CHAIN_KEYS = ['from,operator,witnesses', 'fees,from,operator,witnesses'];
const HISTORY_KEYS = ['curveOffers', 'exclusive', 'from', 'lines', 'operator', 'witnesses'];
const HISTORY_OPTIONS = ['fees', 'pilot', 'refundCharge', 'successor'];
const curveKeysOk = (keys: string[]): boolean =>
  OWN_CHAIN_KEYS.includes(keys.join()) ||
  (HISTORY_KEYS.every((k) => keys.includes(k)) && keys.every((k) => HISTORY_KEYS.includes(k) || HISTORY_OPTIONS.includes(k)));
/** Checks a curveV3 rules field: distinct, non-zero signers that are not the fee account, and
 * optional fixed fees, or the fields of a curve on a ledger with history, each with its one value. */
export function checkCurveRules(v: unknown): CurveV3Rules {
  const p = v as Record<string, unknown> | null;
  requireThat(
    p !== null &&
      typeof p === 'object' &&
      curveKeysOk(Object.keys(p).sort()) &&
      Number.isSafeInteger(p.from) &&
      (p.from as number) >= 1 &&
      Array.isArray(p.witnesses) &&
      p.witnesses.length === 2,
    'invalid curveV3 activation',
  );
  const ids = [p.operator, ...(p.witnesses as unknown[])];
  for (const x of ids) {
    requireThat(typeof x === 'string', 'invalid curveV3 signer');
    fromHex(x, 32);
    requireThat(x !== ZERO && x !== QLYPHS_FEE_ACCOUNT, 'invalid curveV3 signer');
  }
  requireThat(new Set(ids).size === 3, 'curveV3 signers must be distinct');
  const rules: CurveV3Rules = {
    from: p.from as number,
    operator: p.operator as Id,
    witnesses: [ids[1] as Id, ids[2] as Id],
  };
  if ('fees' in p) rules.fees = checkCurveFees(p.fees, rules.from);
  if ('lines' in p) {
    requireThat(p.lines === 'curve' && p.exclusive === true && p.curveOffers === false, 'invalid curveV3 activation');
    rules.lines = 'curve';
    rules.exclusive = true;
    rules.curveOffers = false;
    if ('successor' in p) rules.successor = checkSuccessor(p.successor, ids as Id[]);
    const signers = [...ids, ...(rules.successor ? [rules.successor.operator, ...rules.successor.witnesses] : [])] as Id[];
    if ('pilot' in p) rules.pilot = checkPilot(p.pilot, signers);
    if ('refundCharge' in p) {
      requireThat(p.refundCharge === true, 'invalid curveV3 activation');
      rules.refundCharge = true;
    }
  }
  return rules;
}
/** Three distinct accounts, none zero, the fee account or a current pool signer: a key that signs
 * today's pools never signs their successors. */
function checkSuccessor(v: unknown, current: Id[]): CurveSigners {
  const p = v as Record<string, unknown> | null;
  requireThat(
    p !== null &&
      typeof p === 'object' &&
      !Array.isArray(p) &&
      Object.keys(p).sort().join() === 'operator,witnesses' &&
      Array.isArray(p.witnesses) &&
      p.witnesses.length === 2,
    'invalid curveV3 successor',
  );
  const ids = [p.operator, ...(p.witnesses as unknown[])];
  for (const x of ids) {
    requireThat(typeof x === 'string', 'invalid curveV3 successor');
    fromHex(x as string, 32);
    requireThat(x !== ZERO && x !== QLYPHS_FEE_ACCOUNT && !current.includes(x as Id), 'invalid curveV3 successor');
  }
  requireThat(new Set(ids).size === 3, 'invalid curveV3 successor');
  return { operator: ids[0] as Id, witnesses: [ids[1] as Id, ids[2] as Id] };
}
/** Every account that signs a pool under `rules`, its successor set included. */
export const curveSigners = (rules: CurveV3Rules): Id[] => [
  rules.operator,
  ...rules.witnesses,
  ...(rules.successor ? [rules.successor.operator, ...rules.successor.witnesses] : []),
];
/** The signers of `pool`: the successor set once the pool rotated to it, the rules' own otherwise. */
export function poolSigners(genesis: Id, rules: CurveV3Rules, pool: Readonly<CurvePool>): CurveSigners {
  const next = rules.successor;
  return next && pool.live && pool.address === poolOf(genesis, pool.asset, next).address ? next : rules;
}
/** Why a class 2 claim is refused on a pool that is rotating or has rotated. */
export const CLAIM_AFTER_ROTATION = 'pool rotated; class 2 accrues until a release names its claimant';
/** Whether a rotation of the pool is live: its accounted balance must not change until it ends. */
export const rotating = (pool: Readonly<CurvePool>): boolean => pool.rotation !== undefined;
/** What the live attempts of `c` make of each pool's derived fields (CurvePool.open, rotation). */
function liveAttempts(c: Readonly<CurveState>): Map<Id, { open: number; rotation?: string }> {
  const out = new Map<Id, { open: number; rotation?: string }>();
  for (const a of c.attempts.values()) {
    if (a.state !== 'live') continue;
    const t = out.get(a.asset) ?? { open: 0 };
    t.open += 1;
    if (a.ids.length === 0) t.rotation = a.key;
    out.set(a.asset, t);
  }
  return out;
}
/** Sets every pool's derived fields from the attempts, as the reducer keeps them under a successor set
 * (`tracked`), or removes them otherwise. Returns a curve state with new pool records, for a restore. */
export function trackAttempts(c: CurveState, tracked: boolean): CurveState {
  const live = tracked ? liveAttempts(c) : new Map<Id, { open: number; rotation?: string }>();
  const pools = new Map<Id, CurvePool>();
  for (const [asset, p] of c.pools) {
    const { open: _open, rotation: _rotation, ...rest } = p;
    const t = live.get(asset);
    pools.set(asset, { ...rest, ...(t ? { open: t.open } : {}), ...(t?.rotation !== undefined ? { rotation: t.rotation } : {}) });
  }
  return { ...c, pools };
}
/** One more live attempt on `pool` (a rotation when `rotation` names its key), under a successor set. */
function opened(pool: CurvePool, rotation?: string): void {
  pool.open = (pool.open ?? 0) + 1;
  if (rotation !== undefined) pool.rotation = rotation;
}
/** A live attempt `a` of `pool` ended, under a successor set. */
function closedOn(pool: CurvePool, a: Readonly<Attempt>): void {
  const n = (pool.open ?? 0) - 1;
  requireThat(n >= 0, 'live attempt count invariant');
  if (n === 0) delete pool.open;
  else pool.open = n;
  if (pool.rotation === a.key) delete pool.rotation;
}
/** Checks a restored curve state against the rules: every pool at its own address under the rules'
 * signers, or a live pool at its successor's address; a rotation attempt only from a pool's own
 * address to that successor, and never beside another live attempt of its pool. */
export function checkPoolSigners(c: Readonly<CurveState>, genesis: Id, rules: CurveV3Rules): void {
  for (const p of c.pools.values()) {
    const own = poolOf(genesis, p.asset, rules).address;
    requireThat(p.address === own || (p.live && rules.successor !== undefined && p.address === poolOf(genesis, p.asset, rules.successor).address), 'pool signer invariant');
  }
  for (const a of c.attempts.values()) {
    if (a.ids.length !== 0) continue;
    requireThat(rules.successor !== undefined && a.legs.length === 1, 'pool signer invariant');
    requireThat(a.pool === poolOf(genesis, a.asset, rules).address && a.legs[0]?.to === poolOf(genesis, a.asset, rules.successor as CurveSigners).address, 'pool signer invariant');
  }
}
/** At most this many pilot deployers. */
export const MAX_PILOT_DEPLOYERS = 64;
/** Strictly increasing deployers, none zero, the fee account or a pool signer; each cap a canonical
 * decimal of at least the least buy, the pool's at most the total. */
function checkPilot(v: unknown, signers: Id[]): CurvePilot {
  const p = v as Record<string, unknown> | null;
  requireThat(
    p !== null &&
      typeof p === 'object' &&
      Object.keys(p).sort().join() === 'deployers,poolIntake,totalIntake' &&
      Array.isArray(p.deployers) &&
      p.deployers.length >= 1 &&
      p.deployers.length <= MAX_PILOT_DEPLOYERS,
    'invalid curveV3 pilot',
  );
  const deployers = p.deployers as unknown[];
  deployers.forEach((x, i) => {
    requireThat(typeof x === 'string', 'invalid curveV3 pilot deployer');
    fromHex(x as string, 32);
    requireThat(
      x !== ZERO && x !== QLYPHS_FEE_ACCOUNT && !signers.includes(x as Id) && (i === 0 || (deployers[i - 1] as string) < (x as string)),
      'invalid curveV3 pilot deployer',
    );
  });
  const amount = (x: unknown): bigint => {
    requireThat(typeof x === 'string' && /^[1-9][0-9]{0,20}$/.test(x), 'invalid curveV3 pilot cap');
    const n = BigInt(x as string);
    requireThat(n >= CURVE_V3.minBuyGross, 'invalid curveV3 pilot cap');
    return n;
  };
  requireThat(amount(p.poolIntake) <= amount(p.totalIntake), 'invalid curveV3 pilot cap');
  return { deployers: [...(deployers as Id[])], poolIntake: p.poolIntake as string, totalIntake: p.totalIntake as string };
}
/** Why a pilot refuses a buy of `gross` into `pool`, or null: past its pool's intake cap or the
 * total of every pool's intake. */
function pilotRefusal(s: State, rules: CurveV3Rules, pool: CurvePool, gross: bigint): Check {
  const pilot = rules.pilot;
  if (!pilot) return null;
  const total = curveOf(s).intake;
  requireThat(pool.intake !== undefined && total !== undefined, 'pilot intake invariant');
  return pool.intake + gross > BigInt(pilot.poolIntake) || total + gross > BigInt(pilot.totalIntake)
    ? 'pilot intake cap reached'
    : null;
}
/** Each fee a canonical decimal of base units, at least the existential deposit and at most the
 * legacy fee of its kind; their height at or after the activation's. */
function checkCurveFees(v: unknown, from: number): CurveFees {
  const f = v as Record<string, unknown> | null;
  requireThat(
    f !== null &&
      typeof f === 'object' &&
      Object.keys(f).sort().join() === 'deploy,from,inscribe' &&
      Number.isSafeInteger(f.from) &&
      (f.from as number) >= from,
    'invalid curveV3 fees',
  );
  const amount = (x: unknown, most: bigint) => {
    requireThat(typeof x === 'string' && /^[1-9][0-9]{0,20}$/.test(x), 'invalid curveV3 fee');
    const n = BigInt(x as string);
    requireThat(n >= ED && n <= most, 'invalid curveV3 fee');
    return x as string;
  };
  return {
    from: f.from as number,
    deploy: amount(f.deploy, LEGACY_DEPLOY_FEE),
    inscribe: amount(f.inscribe, LEGACY_INSCRIBE_FEE),
  };
}

const balanceKey = (asset: Id, owner: Id) => `${asset}:${owner}`;
/** Writes a balance by protocol.ts's rule: a balance that reaches zero is removed, never stored. */
function credit(s: State, asset: Id, owner: Id, amount: bigint): void {
  const n = (s.balances.get(balanceKey(asset, owner)) ?? 0n) + amount;
  requireThat(n >= 0n, 'insufficient available tokens');
  if (n === 0n) s.balances.delete(balanceKey(asset, owner));
  else s.balances.set(balanceKey(asset, owner), n);
}
const curveOf = (s: State): CurveState => {
  requireThat(s.curve, 'curve not active');
  return s.curve;
};

/** The pool record of `asset`, created and recorded if the state holds none. */
function poolRecord(s: State, genesis: Id, rules: CurveV3Rules, asset: Id): CurvePool {
  return recorded(s, poolAt(s, genesis, rules, asset));
}
/** `pool` as the state records it: added to the state if it is a new record of poolAt. */
function recorded(s: State, pool: CurvePool): CurvePool {
  const c = curveOf(s);
  const known = c.pools.get(pool.asset);
  if (known) return known;
  c.pools.set(pool.asset, pool);
  c.byAddress.set(pool.address, pool.asset);
  return pool;
}
/** The pool record of `asset`, or a new void record the state does not hold yet: only a refund owed
 * from it records it (refund), so funding that is not refunded leaves no pool behind. */
function poolAt(s: State, genesis: Id, rules: CurveV3Rules, asset: Id): CurvePool {
  const c = curveOf(s);
  const known = c.pools.get(asset);
  if (known) return known;
  const { address, nonce } = poolOf(genesis, asset, rules);
  requireThat(!c.byAddress.has(address), 'pool address collision');
  return {
    asset,
    address,
    nonce,
    live: false,
    sold: 0n,
    backing: 0n,
    cash: 0n,
    lost: 0n,
    owed: 0n,
    fees: [0n, 0n, 0n],
    claims: [null, null, null],
    halted: false,
    volume: 0n,
    trades: 0,
  };
}
function owe(
  s: State,
  genesis: Id,
  r: Receipt,
  pool: CurvePool,
  kind: ObligationKind,
  recipient: Id,
  amount: bigint,
): Id {
  const c = curveOf(s);
  const id = (kind === 'cost' ? voidCostId : obligationId)(genesis, s.hash, r.index);
  requireThat(!c.obligations.has(id), 'obligation already exists');
  requireThat(amount > 0n, 'empty obligation');
  c.obligations.set(id, {
    id,
    asset: pool.asset,
    kind,
    recipient,
    amount,
    height: s.height,
    index: r.index,
    status: 'owed',
    attempt: null,
    failures: 0,
    paidAt: null,
  });
  pool.owed += amount;
  c.owedCount += 1;
  if (kind === 'sell') c.owedSells.set(recipient, (c.owedSells.get(recipient) ?? 0) + 1);
  return id;
}
/** The derived counts of an obligation that is no longer owed (it was paid). */
function settled(c: CurveState, o: Obligation): void {
  c.owedCount -= 1;
  if (o.kind !== 'sell') return;
  const n = (c.owedSells.get(o.recipient) ?? 0) - 1;
  requireThat(n >= 0, 'owed sell index invariant');
  if (n === 0) c.owedSells.delete(o.recipient);
  else c.owedSells.set(o.recipient, n);
}
/** Appends a trade to the log, which keeps only the latest MAX_TRADES. */
export function appendTrade(c: CurveState, t: CurveTrade): void {
  c.trades.push(t);
  if (c.trades.length > MAX_TRADES) c.trades.splice(0, c.trades.length - MAX_TRADES);
}
const logTrade = (s: State, t: CurveTrade): void => appendTrade(curveOf(s), t);

/** Exactly one remark by `signer`, then exactly these transfers from `signer`, one BatchCompleted. */
function exactBatch(r: Receipt, signer: Id, legs: Leg[]): boolean {
  const remarked = r.events.filter((e) => e.kind === 'remarked');
  const paid = r.events.filter((e) => e.kind === 'paid');
  return (
    remarked.length === 1 &&
    remarked[0]?.kind === 'remarked' &&
    remarked[0].sender === signer &&
    paid.length === legs.length &&
    paid.every(
      (p, i) =>
        p.kind === 'paid' && p.from === signer && p.to === legs[i]?.to && p.amount === legs[i]?.amount,
    ) &&
    r.events.filter((e) => e.kind === 'batchCompleted').length === 1
  );
}
const directRemark = (r: Receipt, call: Call, signer: Id): boolean =>
  call.kind === 'remark' &&
  call.event &&
  r.events.some((e) => e.kind === 'remarked' && e.sender === signer);

/** What applyCurveOperation needs from the general reducer. */
export interface CurveContext {
  genesis: Id;
  rules: CurveV3Rules;
  /** Whether `fee` is an acceptable DEPLOY fee for this operation at this height. */
  deployFeeOk: (op: Operation, fee: bigint) => boolean;
  /** Set when the general reducer refuses an operation it would otherwise accept (the ledger's
   * admission line): the operation is rejected for this reason, as any rejection is, so that a BUY's
   * or a DEPLOY's funding is refunded. */
  refuse?: string;
  /** The settlement line (CURVE_V3.owedSoft): only tests lower it. */
  owedSoft: number;
  /** On a ledger whose rules carry a token migration (migration.ts): reserved symbols and the
   * bootstrap of replacement assets. */
  bootstrap?: CurveBootstrap;
}
/** What the curve reducer asks a token migration (migration.ts curveBootstrap). */
export interface CurveBootstrap {
  /** Whether a DEPLOY_V3 of `symbol` by `owner` with first buy `buy` is a replacement's claim of its
   * reserved symbol: the migration lane, which a pilot's deployer list does not apply to. */
  claims(symbol: string, owner: Id, buy: bigint): boolean;
  /** Why a DEPLOY_V3 of `symbol` by `owner` with first buy `buy`, whose pool would be at one of
   * `pools` (its own address, and its successor's under a successor set), is refused, or null. */
  deploy(symbol: string, owner: Id, buy: bigint, pools: Id[]): string | null;
  /** After an accepted DEPLOY_V3: a replacement's bootstrap starts if it claimed a reserved symbol. */
  deployed(asset: Id, symbol: string): void;
  /** For a BUY of `asset` by `owner`: null for an ordinary buy, the exact gross amount of a
   * replacement's seed when this is its seed (outside every pilot cap), or why the buy waits for the
   * asset to open. */
  buy(asset: Id, owner: Id): bigint | string | null;
  /** After an accepted seed by `owner`, included at `at`: the tokens it bought. */
  seeded(asset: Id, owner: Id, tokens: bigint, at: { height: number; index: number }): void;
  /** Why a SELL of `asset` waits for the asset to open, or null. */
  sell(asset: Id): string | null;
  /** Why a CLAIM of class `cls` of `asset` waits for the asset's distribution to complete, or null. */
  claim(asset: Id, cls: number): string | null;
}
/** The reason of every refusal by the settlement line (section 8.3). */
export const SETTLEMENT_LINE = 'settlement line reached';
/** How every verdict whose funding became excluded funding ends (section 4.2). */
export const NOT_REFUNDED = 'not refunded';
type Check = string | null;
const deadlineError = (s: State, deadline: number): Check =>
  deadline < s.height || deadline > s.height + CURVE_V3.deadlineWindow ? 'invalid deadline' : null;

/** What an accepted BUY moves: the tokens, the 1 % fee, the curve principal F(sold + t) − F(sold)
 * it uses, and the rounding remainder of its principal, which goes to Qlyphs with the fee. */
interface BuyOutcome {
  tokens: bigint;
  fee: bigint;
  used: bigint;
  dust: bigint;
}
/** A BUY's checks against the pool: the signed gross amount must be exactly what reached the pool.
 * Returns what it moves, or the rejection reason. */
function buyCheck(
  s: State,
  rules: CurveV3Rules,
  pool: CurvePool,
  gross: bigint,
  received: bigint,
  minOut: bigint,
  deadline: number,
  lane = false,
): BuyOutcome | string {
  if (!pool.live) return 'unknown curve asset';
  if (pool.halted) return 'pool halted';
  // A rotating pool's accounted balance must not change before the rotation executes.
  if (rotating(pool)) return 'pool rotating';
  if (received !== gross) return 'funding must equal the signed gross amount';
  if (gross < CURVE_V3.minBuyGross) return 'buy below the minimum';
  const late = deadlineError(s, deadline);
  if (late) return late;
  if (pool.sold === CURVE_V3.curveAllocation) return 'curve complete';
  const { fee, principal } = buySplit(gross);
  const t = quoteBuy(pool.sold, principal);
  if (t === null) return 'buy exceeds the remaining curve';
  if (t === 0n || t < minOut) return 'slippage limit';
  const used = costOf(pool.sold, t);
  // A replacement's seed (the migration lane, bound by the migration's manifest) is outside the pilot.
  const capped = lane ? null : pilotRefusal(s, rules, pool, gross);
  if (capped) return capped;
  return { tokens: t, fee, used, dust: principal - used };
}
function acceptBuy(s: State, r: Receipt, pool: CurvePool, buyer: Id, gross: bigint, b: BuyOutcome, lane = false): void {
  const a = s.assets.get(pool.asset);
  requireThat(a, 'unknown curve asset');
  credit(s, pool.asset, buyer, b.tokens);
  a.minted += b.tokens;
  pool.sold += b.tokens;
  pool.backing += b.used;
  pool.cash += gross;
  pool.fees[0] += creatorShare(b.fee);
  pool.fees[1] += b.fee - creatorShare(b.fee) + b.dust;
  pool.volume += b.used;
  pool.trades += 1;
  if (pool.intake !== undefined && !lane) {
    const c = curveOf(s);
    requireThat(c.intake !== undefined, 'pilot intake invariant');
    pool.intake += gross;
    c.intake += gross;
  }
  logTrade(s, {
    height: s.height,
    index: r.index,
    asset: pool.asset,
    side: 'buy',
    trader: buyer,
    qtc: gross,
    tokens: b.tokens,
    fee: b.fee,
    sold: pool.sold,
    backing: pool.backing,
  });
}
/** Records the refund of a funding receipt and returns the verdict suffix (sections 4.2 and 8.3).
 * Funding is not refunded when it is below the existential deposit (such a payment could fail
 * natively forever once the payer's account is reaped, and no wallet sends one), when it reached a
 * void pool with less than the least refundable funding of a void pool, or when the curve is past
 * its settlement line. It is then excluded funding: added to CurveState.excluded and to nothing
 * else, so it stays in the pool unattributed, and no pool is recorded for it. A void pool's refund
 * carries the cost of its own settlement: the payer is owed the funding less
 * CURVE_V3.voidRefundCost, the operator the cost less the existential deposit, which stays in the
 * pool, and both are paid by the same payout. Its verdict says so: `void refund owed`. */
function refund(s: State, ctx: CurveContext, r: Receipt, pool: CurvePool, payer: Id, gross: bigint, former = false): string {
  const excluded = (reason: string): string => {
    curveOf(s).excluded += gross;
    return `${reason}, ${NOT_REFUNDED}`;
  };
  if (gross < CURVE_V3.minNetPayout) return excluded('below the existential deposit');
  // Funding that reached a rotated pool's former address is not in the pool, and funding that reaches
  // a rotating pool would change the balance its rotation moves: neither can be refunded from it.
  if (former) return excluded("sent to the pool's former address");
  if (pool.live && rotating(pool)) return excluded('funding reached a rotating pool');
  if (!pool.live && gross < CURVE_V3.voidRefundCost + CURVE_V3.minNetPayout)
    return excluded('below the least refundable funding of a void pool');
  const charge = pool.live && ctx.rules.refundCharge ? CURVE_V3.settlementCharge : 0n;
  if (pool.live && gross < charge + CURVE_V3.minNetPayout) return excluded('below the least refundable funding of a live pool');
  if (pastSettlementLine(curveOf(s), ctx.owedSoft)) return excluded(SETTLEMENT_LINE);
  const p = recorded(s, pool);
  if (p.live) {
    // Under refundCharge the refund pays for its own settlement, as a sell does.
    p.cash += gross;
    p.fees[2] += charge;
    owe(s, ctx.genesis, r, p, 'refund', payer, gross - charge);
    return 'refund owed';
  }
  p.cash += gross - CURVE_V3.minNetPayout;
  owe(s, ctx.genesis, r, p, 'refund', payer, gross - CURVE_V3.voidRefundCost);
  owe(s, ctx.genesis, r, p, 'cost', ctx.rules.operator, CURVE_V3.voidRefundCost - CURVE_V3.minNetPayout);
  return 'void refund owed';
}

/** Applies one tag 16-19 operation of a successful signed receipt. It mutates `s` (a draft of the
 * state, see draft.ts) and returns the journal verdict. The caller commits the draft when the
 * verdict accepts the operation, records a refund or records excluded funding (keepsCurveDraft),
 * and drops it otherwise: any other rejection changes nothing, whatever this function wrote before
 * deciding. */
export function applyCurveOperation(
  s: State,
  r: Receipt,
  e: Envelope,
  call: Call,
  payload: string,
  ctx: CurveContext,
): string {
  const owner = r.signer;
  requireThat(owner !== null && owner !== ZERO, 'unsigned protocol operation');
  fromHex(owner, 32);
  const { genesis, rules } = ctx;
  const op = e.op;
  const sequenceOk = e.genesis === genesis && e.sequence === (s.sequences.get(owner) ?? 0n);
  const advance = () => s.sequences.set(owner, e.sequence + 1n);
  if (op.kind === 'buyCurve') {
    // A pool the state does not hold is void: it is recorded only if its refund is owed. A rotated
    // pool lives at its successor's address; funding of its former address is recognised, not taken.
    const original = poolOf(genesis, op.asset, rules).address;
    const address = curveOf(s).pools.get(op.asset)?.address ?? original;
    const leg = call.kind === 'batch' ? call.calls[1] : undefined;
    const shaped =
      call.kind === 'batch' &&
      call.calls.length === 2 &&
      call.calls[0]?.kind === 'remark' &&
      call.calls[0].event &&
      call.calls[0].payload === payload &&
      leg?.kind === 'pay' &&
      (leg.to === address || leg.to === original) &&
      exactBatch(r, owner, [{ to: leg.to, amount: leg.amount }]);
    if (!shaped || leg?.kind !== 'pay') return 'rejected: curve buy requires its exact funding batch';
    const gross = leg.amount;
    const record = poolAt(s, genesis, rules, op.asset);
    if (leg.to !== record.address) return `rejected: pool rotated; ${refund(s, ctx, r, record, owner, gross, true)}`;
    // A replacement asset before it opens takes only its seed, of exactly its committed amount.
    const gate = sequenceOk && ctx.bootstrap ? ctx.bootstrap.buy(op.asset, owner) : null;
    const lane = typeof gate === 'bigint';
    const checked = !sequenceOk
      ? 'wrong genesis or sequence'
      : typeof gate === 'string'
        ? gate
        : lane && op.amount !== gate
          ? 'seed differs from its commitment'
          : buyCheck(s, rules, record, op.amount, gross, op.minOut, op.deadline, lane);
    const result = typeof checked !== 'string' && ctx.refuse !== undefined ? ctx.refuse : checked;
    if (typeof result === 'string')
      return `rejected: ${result}; ${refund(s, ctx, r, record, owner, gross)}`;
    acceptBuy(s, r, record, owner, gross, result, lane);
    if (lane) ctx.bootstrap?.seeded(op.asset, owner, result.tokens, { height: s.height, index: r.index });
    advance();
    return 'accepted';
  }
  if (op.kind === 'deployCurve') {
    const id = assetId(owner, e.sequence);
    const pool = poolOf(genesis, id, rules).address;
    const calls = call.kind === 'batch' ? call.calls : [];
    const [remark, feeLeg, fundLeg] = calls;
    const shaped =
      call.kind === 'batch' &&
      calls.length === (op.buy > 0n ? 3 : 2) &&
      remark?.kind === 'remark' &&
      remark.event &&
      remark.payload === payload &&
      feeLeg?.kind === 'pay' &&
      feeLeg.to === QLYPHS_FEE_ACCOUNT &&
      (op.buy === 0n || (fundLeg?.kind === 'pay' && fundLeg.to === pool)) &&
      exactBatch(
        r,
        owner,
        calls.slice(1).map((c) => (c.kind === 'pay' ? { to: c.to, amount: c.amount } : { to: ZERO, amount: 0n })),
      );
    if (!shaped || feeLeg?.kind !== 'pay') return 'rejected: curve deploy requires its exact fee batch';
    const gross = fundLeg?.kind === 'pay' ? fundLeg.amount : 0n;
    // A symbol reserved for a replacement asset: only its deployer claims it, with no first buy.
    const pools = [pool, ...(rules.successor ? [poolOf(genesis, id, rules.successor).address] : [])];
    const reserved = ctx.bootstrap?.deploy(op.symbol, owner, op.buy, pools) ?? null;
    let reason: Check = null;
    if (!sequenceOk) reason = 'wrong genesis or sequence';
    else if (rules.pilot && !rules.pilot.deployers.includes(owner) && !ctx.bootstrap?.claims(op.symbol, owner, op.buy)) reason = 'deployer not allowed';
    else if (!ctx.deployFeeOk(op, feeLeg.amount)) reason = 'fee does not match the fee schedule';
    else if (s.assets.has(id)) reason = 'asset already exists';
    else if (s.symbols.has(op.symbol)) reason = 'symbol taken';
    else if (reserved !== null) reason = reserved;
    else if (ctx.refuse !== undefined) reason = ctx.refuse;
    if (reason) {
      if (gross > 0n)
        return `rejected: ${reason}; ${refund(s, ctx, r, poolAt(s, genesis, rules, id), owner, gross)}`;
      return `rejected: ${reason}`;
    }
    s.symbols.set(op.symbol, id);
    s.assets.set(id, {
      creator: owner,
      definition: {
        kind: 'deploy',
        symbol: op.symbol,
        decimals: CURVE_V3.decimals,
        cap: CURVE_V3.totalSupply,
        limit: 0n,
        policy: CURVE_POLICY,
      },
      minted: 0n,
    });
    const record = poolRecord(s, genesis, rules, id);
    record.live = true;
    if (rules.pilot) record.intake = 0n;
    ctx.bootstrap?.deployed(id, op.symbol);
    advance();
    if (gross === 0n) return 'accepted';
    const result = buyCheck(s, rules, record, op.buy, gross, op.minOut, op.deadline);
    const capped =
      typeof result !== 'string' && result.tokens > CURVE_V3.creatorBuyCap ? 'creator buy above the cap' : result;
    if (typeof capped === 'string')
      return `accepted; creator buy rejected: ${capped}; ${refund(s, ctx, r, record, owner, gross)}`;
    acceptBuy(s, r, record, owner, gross, capped);
    return 'accepted';
  }
  // SELL and CLAIM move no QTC in their own extrinsic: a rejection changes nothing.
  requireThat(directRemark(r, call, owner), 'curve sell and claim require a direct remark_with_event');
  requireThat(sequenceOk, 'wrong genesis or sequence');
  // An exit may add its signer's sequence record past the admission line, and nothing else adds
  // one, so no SELL or CLAIM is refused this way: kept so that a refusal can never be accepted.
  requireThat(ctx.refuse === undefined, ctx.refuse ?? '');
  if (op.kind === 'sellCurve') {
    const pool = curveOf(s).pools.get(op.asset);
    requireThat(pool && pool.live, 'unknown curve asset');
    requireThat(!pool.halted, 'pool halted');
    const waits = ctx.bootstrap?.sell(op.asset) ?? null;
    requireThat(waits === null, waits ?? '');
    const late = deadlineError(s, op.deadline);
    requireThat(late === null, late ?? '');
    const balance = s.balances.get(balanceKey(op.asset, owner)) ?? 0n;
    requireThat(op.amount <= balance, 'insufficient available tokens');
    const gross = sellGross(pool.sold, op.amount);
    requireThat(gross >= CURVE_V3.minSellGross || op.amount === balance, 'sell below the minimum');
    const fee = tradeFee(gross);
    const net = gross - fee - CURVE_V3.settlementCharge;
    requireThat(
      net >= CURVE_V3.minNetPayout && net >= op.minNet,
      net < CURVE_V3.minNetPayout ? 'payout below the existential deposit' : 'slippage limit',
    );
    const a = s.assets.get(op.asset);
    requireThat(a, 'unknown curve asset');
    // Past the settlement line an account sells again only once its owed sell is paid, so that owed
    // obligations grow there by at most one per account, and every holder keeps an exit (section 8.3).
    const c = curveOf(s);
    requireThat(!pastSettlementLine(c, ctx.owedSoft) || !c.owedSells.has(owner), `${SETTLEMENT_LINE}; a sell of yours is still owed`);
    credit(s, op.asset, owner, -op.amount);
    a.minted -= op.amount;
    pool.sold -= op.amount;
    pool.backing -= gross;
    pool.fees[0] += creatorShare(fee);
    pool.fees[1] += fee - creatorShare(fee);
    pool.fees[2] += CURVE_V3.settlementCharge;
    owe(s, genesis, r, pool, 'sell', owner, net);
    pool.volume += gross;
    pool.trades += 1;
    logTrade(s, {
      height: s.height,
      index: r.index,
      asset: op.asset,
      side: 'sell',
      trader: owner,
      qtc: gross,
      tokens: op.amount,
      fee,
      sold: pool.sold,
      backing: pool.backing,
    });
    advance();
    return 'accepted';
  }
  requireThat(op.kind === 'claimCurve', 'unknown curve operation');
  const pool = curveOf(s).pools.get(op.asset);
  const a = s.assets.get(op.asset);
  requireThat(pool && pool.live && a, 'unknown curve asset');
  requireThat(!pool.halted, 'pool halted');
  const cls = op.class;
  const waits = ctx.bootstrap?.claim(op.asset, cls) ?? null;
  requireThat(waits === null, waits ?? '');
  requireThat(cls === 0 ? owner === a.creator : owner === rules.operator, 'not the fee owner');
  // Class 2 is paid to the operator, the key a rotation may have replaced: on a pool that is rotating
  // or has rotated it accrues until a rules release names its claimant.
  requireThat(cls !== 2 || (!rotating(pool) && poolSigners(genesis, rules, pool) === rules), CLAIM_AFTER_ROTATION);
  const pending = pool.claims[cls];
  requireThat(
    pending === null || curveOf(s).obligations.get(pending)?.status !== 'owed',
    'a claim of this class is still unpaid',
  );
  const amount = pool.fees[cls];
  requireThat(amount >= CURVE_V3.minClaim, 'claim below the minimum');
  // A claim moves an accrual into an obligation: past the settlement line it waits, and the accrual
  // stays where it is.
  requireThat(!pastSettlementLine(curveOf(s), ctx.owedSoft), SETTLEMENT_LINE);
  const recipient = cls === 0 ? a.creator : cls === 1 ? QLYPHS_FEE_ACCOUNT : rules.operator;
  pool.fees[cls] = 0n;
  pool.claims[cls] = owe(s, genesis, r, pool, cls === 0 ? 'claim0' : cls === 1 ? 'claim1' : 'claim2', recipient, amount);
  advance();
  return 'accepted';
}

/** The payout bytes of a receipt's direct propose to `pool`, or none. */
function rotationPayload(r: Receipt, pool: Id): Uint8Array {
  const proposed = readPropose(fromHex(r.callHex));
  return proposed && proposed.pool === pool ? proposed.payout : new Uint8Array();
}
const rotationExpiry = (r: Receipt): number => readPropose(fromHex(r.callHex))?.expiry ?? 0;
/** Whether a witness's proposed rotation of `pool` is admissible: a live pool not halted (checked by
 * the caller) and not rotated yet, proposed by the receipt's own signer, moving exactly the pool's
 * accounted balance, at least the existential deposit, to the same asset's pool under the successor
 * set, within the proposal window, while no other attempt is live on the pool. */
function rotationOk(
  s: State,
  genesis: Id,
  rules: CurveV3Rules,
  pool: CurvePool,
  r: Receipt,
  proposer: Id,
  rotation: { asset: Id; leg: Leg },
  expiry: number,
): boolean {
  const next = rules.successor;
  if (!next || !pool.live || proposer !== r.signer) return false;
  if (pool.address !== poolOf(genesis, pool.asset, rules).address || pool.open !== undefined) return false;
  return (
    rotation.asset === pool.asset &&
    rotation.leg.to === poolOf(genesis, pool.asset, next).address &&
    rotation.leg.amount === pool.cash &&
    pool.cash >= CURVE_V3.minNetPayout &&
    expiry > s.height &&
    expiry <= s.height + CURVE_V3.proposalExpiry
  );
}
function release(c: CurveState, a: Attempt): void {
  for (const id of a.ids) {
    const o = c.obligations.get(id);
    if (o && o.attempt === a.key) o.attempt = null;
  }
  a.released = true;
}

/** Native multisig and transfer events of one receipt that concern pools: attempts opened, paid,
 * failed or closed, and any QTC that left a pool outside a paid attempt. Applies to every receipt,
 * whatever its call. */
export function applyCurveEvents(s: State, r: Receipt, rules: CurveV3Rules, genesis: Id): void {
  const c = curveOf(s);
  const poolEvent = (multisig: Id) => c.byAddress.has(multisig);
  // Under a successor set each pool counts its live attempts (CurvePool.open, rotation).
  const tracked = rules.successor !== undefined;
  const ended = (a: Attempt): void => {
    const pool = tracked ? c.pools.get(a.asset) : undefined;
    if (pool) closedOn(pool, a);
  };
  // Attempts opened: the pool operator's direct, successful propose of a canonical payout, or, under
  // a successor set, a witness's propose of the pool's rotation.
  for (const ev of r.events) {
    if (ev.kind !== 'created' || !poolEvent(ev.multisig)) continue;
    const key = attemptKey(ev.multisig, ev.proposal);
    requireThat(!c.attempts.has(key), 'proposal id reused in trusted input');
    const asset = c.byAddress.get(ev.multisig);
    const pool = asset === undefined ? undefined : c.pools.get(asset);
    if (!pool || pool.halted) continue;
    const rotation = rules.successor && r.success && rules.witnesses.includes(r.signer as Id) ? readRotation(rotationPayload(r, ev.multisig)) : null;
    if (rotation) {
      if (rotationOk(s, genesis, rules, pool, r, ev.proposer, rotation, rotationExpiry(r))) {
        opened(pool, key);
        c.attempts.set(key, {
          key,
          asset: pool.asset,
          pool: ev.multisig,
          proposal: ev.proposal,
          ids: [],
          legs: [rotation.leg],
          payout: hex(rotationCall(pool.asset, rotation.leg.to, rotation.leg.amount)),
          expiry: rotationExpiry(r),
          height: s.height,
          index: r.index,
          state: 'live',
          endedAt: null,
          released: false,
        });
      }
      continue;
    }
    const signers = poolSigners(genesis, rules, pool);
    const proposed = r.success && r.signer === signers.operator ? readPropose(fromHex(r.callHex)) : null;
    const payout = proposed && proposed.pool === ev.multisig ? readPayout(proposed.payout) : null;
    if (!proposed || !payout || ev.proposer !== signers.operator || rotating(pool)) continue;
    const ok =
      proposed.expiry > s.height &&
      proposed.expiry <= s.height + CURVE_V3.proposalExpiry &&
      new Set(payout.ids).size === payout.ids.length &&
      payout.ids.every((id, i) => {
        const o = c.obligations.get(id);
        const leg = payout.legs[i];
        return (
          o !== undefined &&
          leg !== undefined &&
          o.asset === pool.asset &&
          o.status === 'owed' &&
          o.attempt === null &&
          o.height + CURVE_V3.maturity <= s.height &&
          leg.to === o.recipient &&
          leg.amount === o.amount
        );
      });
    if (!ok) continue;
    c.attempts.set(key, {
      key,
      asset: pool.asset,
      pool: ev.multisig,
      proposal: ev.proposal,
      ids: payout.ids,
      legs: payout.legs,
      payout: hex(proposed.payout),
      expiry: proposed.expiry,
      height: s.height,
      index: r.index,
      state: 'live',
      endedAt: null,
      released: false,
    });
    if (tracked) opened(pool);
    for (const id of payout.ids) {
      const o = c.obligations.get(id);
      if (o) o.attempt = key;
    }
  }
  // Executions and closures. A live attempt executed with Ok is paid only if this receipt's pool
  // outflows are exactly its legs.
  const paidNow: Attempt[] = [];
  const executed = new Set<string>();
  for (const ev of r.events) {
    if (ev.kind !== 'executed' || !poolEvent(ev.multisig)) continue;
    const key = attemptKey(ev.multisig, ev.proposal);
    executed.add(key);
    const a = c.attempts.get(key);
    if (!a || a.state !== 'live') {
      // Only admitted attempts may execute on a pool. Anything else ran with two signers' authority
      // outside the reducer's rules, whatever it moved (or scheduled to move later): halt the pool.
      const asset = c.byAddress.get(ev.multisig);
      const pool = asset === undefined ? undefined : c.pools.get(asset);
      if (pool) pool.halted = true;
      continue;
    }
    if (ev.ok) paidNow.push(a);
    else {
      a.state = 'failed';
      a.endedAt = s.height;
      ended(a);
      // Only a single-leg failure is attributed to its obligation: in a batch, one undeliverable
      // payment fails every leg, and the others should not be marked as failing for it.
      for (const id of a.ids.length === 1 ? a.ids : []) {
        const o = c.obligations.get(id);
        if (o) o.failures += 1;
      }
      release(c, a);
    }
  }
  for (const ev of r.events) {
    if (ev.kind !== 'closed' || !poolEvent(ev.multisig)) continue;
    const key = attemptKey(ev.multisig, ev.proposal);
    const a = c.attempts.get(key);
    if (executed.has(key) || !a || a.state !== 'live') continue;
    a.state = 'closed';
    a.endedAt = s.height;
    ended(a);
    release(c, a);
  }
  // Pool outflows of this receipt, by pool, in event order, against the expected legs.
  const actual = new Map<Id, Leg[]>();
  for (const ev of r.events)
    if (ev.kind === 'paid' && poolEvent(ev.from)) {
      const list = actual.get(ev.from) ?? [];
      list.push({ to: ev.to, amount: ev.amount });
      actual.set(ev.from, list);
    }
  const expected = new Map<Id, Leg[]>();
  for (const a of paidNow) expected.set(a.pool, [...(expected.get(a.pool) ?? []), ...a.legs]);
  const same = (x: Leg[] = [], y: Leg[] = []) =>
    x.length === y.length && x.every((l, i) => l.to === y[i]?.to && l.amount === y[i]?.amount);
  for (const address of new Set([...actual.keys(), ...expected.keys()])) {
    const asset = c.byAddress.get(address);
    const pool = asset === undefined ? undefined : c.pools.get(asset);
    requireThat(pool, 'unknown pool');
    const out = actual.get(address) ?? [];
    const attempts = paidNow.filter((a) => a.pool === address);
    if (same(out, expected.get(address))) {
      for (const a of attempts) {
        a.state = 'paid';
        a.endedAt = s.height;
        a.released = true;
        if (tracked) closedOn(pool, a);
        if (a.ids.length === 0) {
          // The rotation moved the pool's whole accounted balance (it cannot change while the
          // rotation is live): the pool, its accounting unchanged, now lives at the successor's address.
          const to = a.legs[0]?.to;
          requireThat(to !== undefined && pool.cash === a.legs[0]?.amount && !c.byAddress.has(to), 'rotation invariant');
          c.byAddress.delete(pool.address);
          pool.address = to;
          c.byAddress.set(to, pool.asset);
          continue;
        }
        for (const id of a.ids) {
          const o = c.obligations.get(id);
          requireThat(o && o.status === 'owed', 'paid obligation invariant');
          o.status = 'paid';
          o.attempt = null;
          o.paidAt = s.height;
          pool.owed -= o.amount;
          pool.cash -= o.amount;
          settled(c, o);
        }
      }
    } else {
      const total = out.reduce((n, l) => n + l.amount, 0n);
      pool.cash -= total;
      pool.lost += total;
      pool.halted = true;
      for (const a of attempts) {
        a.state = 'incident';
        a.endedAt = s.height;
        if (tracked) closedOn(pool, a);
      }
    }
  }
}

/** Whether a pool is a void pool with nothing left in it: never deployed, not halted, nothing owed,
 * no cash, nothing lost, no accrual and no claim. Its record then holds nothing but what its asset
 * id derives, so it can leave the state once no obligation or attempt names it. */
const emptyVoid = (p: CurvePool): boolean =>
  !p.live &&
  !p.halted &&
  p.owed === 0n &&
  p.cash === 0n &&
  p.lost === 0n &&
  p.fees.every((f) => f === 0n) &&
  p.claims.every((x) => x === null);
/** Block start: the curve state appears at activation; attempts past their expiry end, and free
 * their obligations EXPIRED_REPLACEMENT_WAIT blocks later; long-ended records leave the state, and
 * so does an empty void pool once none of its obligations or attempts is left (section 5.2): funding
 * sent for asset ids that were never deployed then grows the state only while it is owed or
 * recently paid. `curve`'s maps are the block's own, but its records may be shared with stored
 * states: a record is replaced by a copy before it changes, never changed in place. */
export function stepCurve(curve: CurveState | undefined, rules: CurveV3Rules | undefined, height: number): CurveState | undefined {
  if (!rules || height < rules.from) return curve;
  const c = curve ?? emptyCurve(rules.pilot !== undefined);
  for (const [key, shared] of c.attempts) {
    let a = shared;
    const own = (): Attempt => {
      if (a === shared) {
        a = structuredClone(shared);
        c.attempts.set(key, a);
      }
      return a;
    };
    if (a.state === 'live' && height > a.expiry) {
      own().state = 'expired';
      a.endedAt = a.expiry + 1;
      // Under a successor set the pool's derived fields follow, on a copy of its record.
      const pool = rules.successor ? c.pools.get(a.asset) : undefined;
      if (pool) {
        const copy = structuredClone(pool);
        closedOn(copy, a);
        c.pools.set(a.asset, copy);
      }
    }
    if (a.state === 'expired' && !a.released && height >= a.expiry + CURVE_V3.expiredReplacementWait) {
      const ended = own();
      for (const id of ended.ids) {
        const o = c.obligations.get(id);
        if (o && o.attempt === ended.key) c.obligations.set(id, { ...o, attempt: null });
      }
      ended.released = true;
    }
  }
  for (const [key, a] of c.attempts)
    if (a.state !== 'live' && a.state !== 'incident' && a.released && a.endedAt !== null && a.endedAt + CURVE_V3.pruneAge <= height)
      c.attempts.delete(key);
  for (const [id, o] of c.obligations)
    if (o.status === 'paid' && o.paidAt !== null && o.paidAt + CURVE_V3.pruneAge <= height) c.obligations.delete(id);
  const named = new Set<Id>();
  for (const o of c.obligations.values()) named.add(o.asset);
  for (const a of c.attempts.values()) named.add(a.asset);
  for (const [asset, p] of c.pools)
    if (emptyVoid(p) && !named.has(asset)) {
      c.pools.delete(asset);
      c.byAddress.delete(p.address);
    }
  return c;
}

/** The invariants of section 4.6 and 5, checked once per block. */
/** `tracked`: whether the rules carry a successor set, so that pools count their live attempts;
 * undefined skips that check (no rules at hand). */
export function assertCurveInvariants(s: State, tracked?: boolean): void {
  const c = s.curve;
  if (!c) return;
  const owed = new Map<Id, bigint>();
  // The derived counts of section 8.3 against the obligations themselves.
  let owedCount = 0;
  const sells = new Map<Id, number>();
  for (const [id, o] of c.obligations) {
    requireThat(o.id === id && o.amount > 0n && c.pools.has(o.asset) && OBLIGATION_KINDS.includes(o.kind), 'obligation invariant');
    if (o.status === 'owed') {
      owed.set(o.asset, (owed.get(o.asset) ?? 0n) + o.amount);
      owedCount++;
      if (o.kind === 'sell') sells.set(o.recipient, (sells.get(o.recipient) ?? 0) + 1);
    }
    if (o.attempt !== null) {
      const a = c.attempts.get(o.attempt);
      requireThat(
        o.status === 'owed' && a && !a.released && a.ids.includes(id),
        'reservation invariant',
      );
    }
  }
  requireThat(
    c.owedCount === owedCount &&
      c.owedSells.size === sells.size &&
      [...sells].every(([who, n]) => c.owedSells.get(who) === n),
    'owed obligation index invariant',
  );
  // Excluded funding is a sum of receipts: never negative, and kept apart from every pool's cash
  // (the conservation identity below does not count it). What may change it is checked per receipt
  // (protocol.ts excludedOnly).
  requireThat(typeof c.excluded === 'bigint' && c.excluded >= 0n, 'excluded funding invariant');
  const liveOn = new Map<Id, number>();
  const rotations = new Set<Id>();
  for (const a of c.attempts.values()) {
    // A rotation carries no obligation and exactly one leg.
    requireThat(a.ids.length > 0 || a.legs.length === 1, 'rotation invariant');
    if (a.state !== 'live') continue;
    requireThat(
      a.ids.every((id) => c.obligations.get(id)?.attempt === a.key),
      'live attempt invariant',
    );
    liveOn.set(a.pool, (liveOn.get(a.pool) ?? 0) + 1);
    if (a.ids.length === 0) rotations.add(a.pool);
  }
  // A live rotation is the only live attempt of its pool.
  for (const pool of rotations) requireThat(liveOn.get(pool) === 1, 'rotation invariant');
  // Each pool's derived fields are what its live attempts make of them, or absent without a successor.
  const live = tracked ? liveAttempts(c) : new Map<Id, { open: number; rotation?: string }>();
  if (tracked !== undefined)
    for (const [asset, p] of c.pools) {
      const t = live.get(asset);
      requireThat(p.open === t?.open && p.rotation === t?.rotation, 'live attempt count invariant');
    }
  requireThat(c.byAddress.size === c.pools.size, 'pool index invariant');
  // A pilot's total intake is the sum of its pools' intakes.
  let intake = 0n;
  for (const p of c.pools.values()) intake += p.intake ?? 0n;
  requireThat(c.intake === undefined ? intake === 0n : c.intake === intake, 'pilot intake invariant');
  for (const [asset, p] of c.pools) {
    requireThat(p.asset === asset && c.byAddress.get(p.address) === asset, 'pool index invariant');
    requireThat(
      p.cash + p.lost === p.backing + p.owed + p.fees[0] + p.fees[1] + p.fees[2],
      'pool conservation invariant',
    );
    requireThat(p.owed === (owed.get(asset) ?? 0n), 'pool liability invariant');
    // An incident subtracts the whole outflow, which may include QTC the pool never recognized (the
    // operator's seed, unattributed transfers): only a halted pool's cash can fall below zero.
    requireThat(
      p.fees.every((f) => f >= 0n) && p.backing >= 0n && (p.cash >= 0n || p.halted),
      'pool sign invariant',
    );
    // The intake of a pilot exists on live pools only, never negative (pilotRefusal caps it).
    requireThat(p.intake === undefined || (p.live && p.intake >= 0n), 'pilot intake invariant');
    const a = s.assets.get(asset);
    if (p.live) {
      requireThat(a && a.definition.policy === CURVE_POLICY && a.minted === p.sold, 'curve supply invariant');
      requireThat(p.backing === backingAt(p.sold), 'curve backing invariant');
    } else
      // A void pool's asset id may later be deployed as another kind of token: it stays void.
      requireThat(
        (!a || a.definition.policy !== CURVE_POLICY) && p.sold === 0n && p.backing === 0n,
        'void pool invariant',
      );
  }
}

const field = (v: bigint | number | string | boolean | null): string =>
  v === null ? '-' : typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
const sorted = <T>(m: Map<string, T>): [string, T][] =>
  [...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
/** The v3 state the two witness implementations must agree on, as canonical text (section 8). */
export function curveDigestText(s: Readonly<State>): string {
  return [...curveDigestLines(s)].join('\n');
}
/** The lines of curveDigestText, in order, one at a time: a caller that hashes or writes the text
 * piece by piece never holds it whole. */
export function* curveDigestLines(s: Readonly<State>): Generator<string, void, undefined> {
  const c = s.curve;
  if (!c) return;
  for (const [, p] of sorted(c.pools))
    yield [
      'pool', p.asset, p.address, p.nonce, p.live, p.sold, p.backing, p.cash, p.lost, p.owed,
      ...p.fees, ...p.claims, p.halted, p.volume, p.trades,
      // Only under pilot rules: every other pool line reads as before.
      ...(p.intake === undefined ? [] : [p.intake]),
    ].map(field).join('|');
  for (const [, o] of sorted(c.obligations))
    yield [
      'obl', o.id, o.asset, o.kind, o.recipient, o.amount, o.height, o.index, o.status,
      o.attempt, o.failures, o.paidAt,
    ].map(field).join('|');
  for (const [, a] of sorted(c.attempts))
    yield [
      'att', a.key, a.asset, a.pool, a.proposal, a.payout, a.expiry, a.height, a.index, a.state,
      a.endedAt, a.released, a.ids.join(','), a.legs.map((l) => `${l.to}:${l.amount}`).join(','),
    ].map(field).join('|');
  for (const [key, n] of sorted(s.balances)) {
    const asset = key.slice(0, key.indexOf(':'));
    if (n > 0n && c.pools.get(asset)?.live) yield `bal|${key}|${n}`;
  }
  // Under pilot rules only, and before the excluded funding.
  if (c.intake !== undefined) yield `intake|${c.intake}`;
  // Last, and only once some funding was excluded: a curve that never excluded any reads as before.
  if (c.excluded > 0n) yield `excluded|${c.excluded}`;
}
/** SHA-512 of curveDigestText, hex. */
export const curveDigest = (s: State): string =>
  hex(sha512(Uint8Array.from(new TextEncoder().encode(curveDigestText(s)))));

/** The exact cost in net QTC of `delta` more tokens of a pool, for quotes. */
export const poolCost = (p: CurvePool, delta: bigint): bigint => costOf(p.sold, delta);

/** The inverse of curveDigestText for its pool, obligation, attempt and excluded funding lines
 * (balance lines are read from the state's balances instead). Used to restore attested curve state;
 * throws on any malformed line. */
export function parseCurveDigestText(text: string): CurveState {
  const c = emptyCurve();
  if (text === '') return c;
  const lines = text.split('\n');
  const id = (x: string | undefined, bytes = 32): Id => {
    requireThat(typeof x === 'string', 'curve snapshot');
    fromHex(x, bytes);
    return x;
  };
  const opt = (x: string | undefined): Id | null => (x === '-' ? null : id(x));
  const int = (x: string | undefined): bigint => {
    requireThat(typeof x === 'string' && /^(0|[1-9]\d{0,40})$/.test(x), 'curve snapshot');
    return BigInt(x);
  };
  const signed = (x: string | undefined): bigint => {
    requireThat(typeof x === 'string' && /^(0|-?[1-9]\d{0,40})$/.test(x), 'curve snapshot');
    return BigInt(x);
  };
  const num = (x: string | undefined): number => {
    const n = int(x);
    requireThat(n <= 0xffffffffn, 'curve snapshot');
    return Number(n);
  };
  const flag = (x: string | undefined): boolean => {
    requireThat(x === '0' || x === '1', 'curve snapshot');
    return x === '1';
  };
  lines.forEach((line, at) => {
    const f = line.split('|');
    if (f[0] === 'intake') {
      // Under pilot rules: once, after every pool, obligation, attempt and balance line.
      requireThat(f.length === 2 && c.intake === undefined && (at === lines.length - 1 || lines[at + 1]?.startsWith('excluded|') === true), 'curve snapshot');
      c.intake = int(f[1]);
    } else if (f[0] === 'excluded') {
      // Written last, once, and only when some funding was excluded.
      requireThat(f.length === 2 && at === lines.length - 1, 'curve snapshot');
      c.excluded = int(f[1]);
      requireThat(c.excluded > 0n, 'curve snapshot');
    } else if (f[0] === 'pool') {
      requireThat(f.length === 19 || f.length === 20, 'curve snapshot');
      const p: CurvePool = {
        asset: id(f[1], 40),
        address: id(f[2]),
        nonce: int(f[3]),
        live: flag(f[4]),
        sold: int(f[5]),
        backing: int(f[6]),
        cash: signed(f[7]),
        lost: int(f[8]),
        owed: int(f[9]),
        fees: [int(f[10]), int(f[11]), int(f[12])],
        claims: [opt(f[13]), opt(f[14]), opt(f[15])],
        halted: flag(f[16]),
        volume: int(f[17]),
        trades: num(f[18]),
      };
      if (f.length === 20) p.intake = int(f[19]);
      c.pools.set(p.asset, p);
      c.byAddress.set(p.address, p.asset);
    } else if (f[0] === 'obl') {
      requireThat(f.length === 12, 'curve snapshot');
      const kind = f[3] as ObligationKind;
      requireThat(OBLIGATION_KINDS.includes(kind), 'curve snapshot');
      requireThat(f[8] === 'owed' || f[8] === 'paid', 'curve snapshot');
      const o: Obligation = {
        id: id(f[1]),
        asset: id(f[2], 40),
        kind,
        recipient: id(f[4]),
        amount: int(f[5]),
        height: num(f[6]),
        index: num(f[7]),
        status: f[8],
        attempt: f[9] === '-' ? null : String(f[9]),
        failures: num(f[10]),
        paidAt: f[11] === '-' ? null : num(f[11]),
      };
      c.obligations.set(o.id, o);
    } else if (f[0] === 'att') {
      requireThat(f.length === 14, 'curve snapshot');
      const state = f[9] as Attempt['state'];
      requireThat(['live', 'paid', 'failed', 'closed', 'expired', 'incident'].includes(state), 'curve snapshot');
      // A rotation names no obligation (and exactly one leg).
      const ids = f[12] === '' ? [] : (f[12] ?? '').split(',').map((x) => id(x));
      const legs = (f[13] ?? '').split(',').map((l) => {
        const [to, amount] = l.split(':');
        return { to: id(to), amount: int(amount) };
      });
      requireThat(typeof f[5] === 'string' && /^0x(?:[0-9a-f]{2})+$/.test(f[5]), 'curve snapshot');
      const a: Attempt = {
        key: String(f[1]),
        asset: id(f[2], 40),
        pool: id(f[3]),
        proposal: num(f[4]),
        payout: f[5],
        expiry: num(f[6]),
        height: num(f[7]),
        index: num(f[8]),
        state,
        endedAt: f[10] === '-' ? null : num(f[10]),
        released: flag(f[11]),
        ids,
        legs,
      };
      requireThat(a.key === attemptKey(a.pool, a.proposal) && (ids.length > 0 || legs.length === 1), 'curve snapshot');
      c.attempts.set(a.key, a);
    } else requireThat(f[0] === 'bal', 'curve snapshot');
  });
  return { ...c, ...owedCounts(c.obligations) };
}
