/** Curve token trades (progressive-mint-v3) as the wallet reviews them: every figure comes from both
 * witnesses' attested view of the records a trade reads and from the curve activation compiled into
 * this build, never from a site or the service (docs/extension/SECURITY.md, Curve tokens). */
import { assetId, requireThat } from '../../../packages/native/src/codec.ts';
import type { Id } from '../../../packages/native/src/codec.ts';
import { currentPool, FIRST_BUY_TOO_SMALL, fundablePool, MIN_FIRST_BUY, OTHER_POOL } from '../../../packages/native/src/commands.ts';
import type { Command } from '../../../packages/native/src/commands.ts';
import {
  CURVE_V3,
  SETTLEMENT_MARGIN,
  buySplit,
  creatorShare,
  poolOf,
  quoteBuy,
  sellGross,
  spotPrice,
  tradeFee,
} from '../../../packages/native/src/curve-v3.ts';
import type { CurveV3Rules } from '../../../packages/native/src/curve-v3.ts';
import { checkCurveRules, pastSettlementLine } from '../../../packages/native/src/curve-v3-reducer.ts';
import type { NetworkName } from '../../../packages/native/src/network.ts';
import { balanceOf, ledgerNearLine, MAINNET_CURVE_V3 } from '../../../packages/native/src/protocol.ts';
import type { LedgerSize, State } from '../../../packages/native/src/protocol.ts';
import { curveLedgerLines } from './curve-network.ts';
import { CURVE_NOT_OPEN, curveOnHistory } from './curve-start.ts';
import { symbolTakenError } from './qlyph-errors.ts';

export type CurveCommand = Extract<Command, { kind: 'deployCurve' | 'buyCurve' | 'sellCurve' | 'claimCurve' }>;
export const isCurveCommand = (c: Command): c is CurveCommand =>
  c.kind === 'deployCurve' || c.kind === 'buyCurve' || c.kind === 'sellCurve' || c.kind === 'claimCurve';

declare const QLYPHS_CURVE_RULES: CurveV3Rules | null | undefined;
// The development network's activation, bound by the build to the witness policy's rules hash.
const DEVELOPMENT_CURVE_RULES: CurveV3Rules | null =
  typeof QLYPHS_CURVE_RULES === 'undefined' || QLYPHS_CURVE_RULES === null
    ? null
    : checkCurveRules(QLYPHS_CURVE_RULES);
/** The curve activation this build signs for on `network`. Mainnet has only the reviewed one, which
 * starts on its ledger with history; while it is not pinned, mainnet has none. */
export const curveRulesFor = (network: NetworkName): CurveV3Rules | null =>
  network === 'mainnet' ? (curveOnHistory(MAINNET_CURVE_V3) ? MAINNET_CURVE_V3 : null) : DEVELOPMENT_CURVE_RULES;

export const CURVE_OFF_ERROR = 'Curve tokens are not available on this network';
/** The witnesses' view of the token could not be had; the cause says why, when the wallet knows it. */
export const CURVE_UNVERIFIED_ERROR = 'The witnesses could not confirm this token right now. Try again in a moment.';
/** Qlyphs takes nothing new once its ledger is full (docs/native/PROGRESSIVE-MINT-V3.md section
 * 8.2). The wallet sees it coming in the attested state and does not sign what would be refused. */
export const AT_CAPACITY_CREATE =
  'Qlyphs has reached capacity: a new token would be refused and its creation fee kept. Selling and claiming still work.';
export const AT_CAPACITY_BUY =
  'Qlyphs has reached capacity: this buy would be refused, and its QTC only refunded later. Selling still works.';
/** The curve owes so many payouts that it would no longer refund what a refused trade sends
 * (docs/native/PROGRESSIVE-MINT-V3.md section 8.3): the wallet sends nothing it could lose there. */
export const SETTLEMENT_BUSY_FUNDING =
  'Qlyphs is paying out a backlog: a buy refused now would not be refunded, so buying waits until it clears. Selling still works.';
export const SETTLEMENT_BUSY_SELL = 'Your previous sell is still being paid out. Sell again once it arrives.';
export const SETTLEMENT_BUSY_CLAIM = 'Qlyphs is paying out a backlog: claims wait until it clears. Your fees stay yours.';
/** Whether funding sent now could meet the settlement line before it is included: the wallet signs
 * funding only while the curve owes at least SETTLEMENT_MARGIN fewer obligations than the line. */
const settlementTooClose = (st: State): boolean => st.curve!.owedCount >= CURVE_V3.owedSoft - SETTLEMENT_MARGIN;
/** A pilot opening of the curve on a ledger with history: the chain refuses a creation by an
 * account outside its list, keeping the fee, and a buy past a pool's or the total intake cap, whose
 * QTC then comes back only as a refund paid later. */
export const PILOT_DEPLOYER =
  'During the pilot only approved creators can create tokens; the chain would refuse this one and keep its fee.';
export const PILOT_POOL_FULL = 'This token has reached its pilot limit: the chain would refuse this buy and refund it later.';
export const PILOT_TOTAL_FULL = 'The pilot has reached its limit: the chain would refuse this buy and refund it later.';
export const PILOT_TOTAL_UNVERIFIED =
  'The witnesses do not confirm how much the pilot has taken in, so the wallet cannot check this buy against its limit.';
/** Refuses a buy of `gross` QTC into a pool that has taken in `intake` under a pilot, past either
 * cap. A witness view states each pool's intake but not the total of all pools: reading it from such
 * a view fails, and the wallet then refuses rather than guess. */
function checkPilot(st: State, rules: CurveV3Rules, intake: bigint | undefined, gross: bigint): void {
  const pilot = rules.pilot;
  if (!pilot) return;
  requireThat(intake !== undefined, CURVE_UNVERIFIED_ERROR);
  requireThat(intake + gross <= BigInt(pilot.poolIntake), PILOT_POOL_FULL);
  let total: bigint | undefined;
  try {
    total = st.curve!.intake;
  } catch {
    total = undefined;
  }
  requireThat(total !== undefined, PILOT_TOTAL_UNVERIFIED);
  requireThat(total + gross <= BigInt(pilot.totalIntake), PILOT_TOTAL_FULL);
}
/** The service prepared a curve call at another sequence than the one both witnesses attest. */
export const CURVE_SEQUENCE_ERROR = 'Prepared at another sequence than the attested one; review again';
/** The records a curve command's review and fee quote read, as a witness view request names them:
 * the token it trades, or the symbol a deploy claims (with the owner's sequence and next asset,
 * which every view carries). */
export const curveViewRecords = (c: CurveCommand): { assets: Id[]; symbols: string[] } =>
  c.kind === 'deployCurve' ? { assets: [], symbols: [c.symbol] } : { assets: [c.asset], symbols: [] };
/** Whether two curve activations are the same: start, operator and both witnesses. */
export const sameCurveRules = (a: CurveV3Rules, b: CurveV3Rules): boolean =>
  a.from === b.from &&
  a.operator === b.operator &&
  a.witnesses[0] === b.witnesses[0] &&
  a.witnesses[1] === b.witnesses[1] &&
  // The fixed fees too: witnesses that read another fee would not judge this wallet's creations alike.
  a.fees?.from === b.fees?.from &&
  a.fees?.deploy === b.fees?.deploy &&
  a.fees?.inscribe === b.fees?.inscribe &&
  // And a curve on a ledger with history: the same limits, so that what this wallet refuses is what
  // they read as refused.
  a.lines === b.lines &&
  a.exclusive === b.exclusive &&
  a.curveOffers === b.curveOffers &&
  a.pilot?.poolIntake === b.pilot?.poolIntake &&
  a.pilot?.totalIntake === b.pilot?.totalIntake &&
  (a.pilot?.deployers ?? []).join() === (b.pilot?.deployers ?? []).join() &&
  // And the signers a pool may rotate to, with the charge a refund carries: witnesses that read
  // another successor would place a rotated pool elsewhere.
  a.successor?.operator === b.successor?.operator &&
  a.successor?.witnesses[0] === b.successor?.witnesses[0] &&
  a.successor?.witnesses[1] === b.successor?.witnesses[1] &&
  a.refundCharge === b.refundCharge;
/** A signed trade is valid from its deadline back to deadline - 7 (DEADLINE_WINDOW). It is included
 * at the earliest one block after the attested block, so a deadline from attested + 1 to attested +
 * 8 is valid on first inclusion; two more blocks allow for a site that read a slightly newer head. */
const DEADLINE_SLACK = 2;
/** The widest slippage limit the wallet signs, in basis points of the outcome at the attested
 * block. Whoever orders the user's trade after that block (a block producer, or a trader paying for
 * priority) can buy just before it and sell just after, sized so the user receives exactly the
 * minimum: the user loses up to the whole limit, and that trader's profit grows with it. A move a
 * site arranges before it asks for the signature is already in the attested state, so this cap
 * does not bound it; only the attested figures in the review show it. A tight limit is not free
 * either: a sell refused on chain keeps the tokens, but a refused buy's QTC is already in the pool
 * and comes back as a refund the settlement pays later, so the user waits for it. 5 % absorbs the
 * one or two blocks of honest trading between the attested block and inclusion on a thin curve. */
export const MAX_SLIPPAGE_BPS = 500n;
function checkSlippage(expected: bigint, minimum: bigint): void {
  requireThat(
    minimum * 10000n >= expected * (10000n - MAX_SLIPPAGE_BPS),
    'The slippage limit is wider than 5 %. Set a tighter limit.',
  );
}
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
/** The minimum a site should send for a slippage limit of `bps` below the outcome `expected`:
 * rounded up, so a limit of exactly MAX_SLIPPAGE_BPS meets the wallet's check to the atom (rounding
 * down can land one atom below it and be refused). */
export function slippageMinimum(expected: bigint, bps: bigint): bigint {
  requireThat(expected >= 0n && bps >= 0n && bps <= 10000n, 'Invalid slippage limit');
  return ceilDiv(expected * (10000n - bps), 10000n);
}
/** How far below the attested outcome the signed minimum sits, for display: to the nearest basis
 * point, halves up. A site's 2 % or 5 % limit reads 2 % or 5 % whether it rounded the minimum to an
 * atom up (slippageMinimum) or down. The cap itself is checked exactly (checkSlippage), and a limit
 * within it never displays above 5 %. */
const slippageOf = (expected: bigint, minimum: bigint): number =>
  Number(((expected - minimum) * 20000n + expected) / (2n * expected));

/** A curve trade as the review shows it and its digest binds. Amounts are base-unit strings: QTC
 * has 12 decimals, curve tokens 6. Fields that do not apply to a side are absent. */
export interface CurveReview {
  side: 'deploy' | 'buy' | 'sell' | 'claim';
  /** The best block both witnesses attested; the transaction is signed with an era born there. */
  block: { height: number; hash: string };
  /** The account's QLYP sequence there, as both witnesses attest it: the call is built with it, a
   * deploy creates the asset it names, and with any other the reducer rejects the trade. */
  sequence: string;
  asset: string;
  symbol: string;
  creator: string;
  /** The token's pool: the native multisig of the compiled signers, derived here. */
  pool: string;
  /** QTC this transaction sends to the pool. For a buy it is the signed amount itself: the 1 %
   * trading fee comes out of it and the rest, the principal, goes to the curve. */
  funding: string;
  principal?: string;
  tradeFee?: string;
  creatorFee?: string;
  /** Tokens a buy receives at the attested state, and the least the signature accepts. */
  tokens?: string;
  minOut?: string;
  /** How far the signed minimum (minOut or minNet) sits below the attested outcome, in basis
   * points to the nearest (halves up); at most MAX_SLIPPAGE_BPS. Display only. */
  slippageBps?: number;
  /** How far this trade's average price sits from the attested spot price, in basis points: above
   * it for a buy, below it for a sell. Rounded up. */
  impactBps?: number;
  /** A sell: QTC the curve pays out before fees, the settlement charge, and the payout. */
  gross?: string;
  settlementCharge?: string;
  payout?: string;
  minNet?: string;
  /** A claim: the creator fees accrued at the attested state. */
  claim?: string;
  deadline?: number;
  /** Curve state at the attested block, and its price in QTC base units per whole token. */
  sold: string;
  backing: string;
  pricePerToken: string;
}

const s = (n: bigint) => String(n);
const TOKEN = 10n ** BigInt(CURVE_V3.decimals);
const price = (sold: bigint): bigint => {
  const p = spotPrice(sold);
  return (p.num * TOKEN) / p.den;
};

/** Price impact of trading `tokens` for `qtc` of curve backing at `sold`, against the spot price
 * num/den (QTC atoms per token atom). Only curve backing counts: fees are shown on their own row. */
function impactOf(sold: bigint, qtc: bigint, tokens: bigint, side: 'buy' | 'sell'): number {
  const { num, den } = spotPrice(sold);
  const atSpot = tokens * num;
  const paid = qtc * den;
  const gap = side === 'buy' ? paid - atSpot : atSpot - paid;
  return gap <= 0n ? 0 : Number(ceilDiv(gap * 10000n, atSpot));
}

/** A buy of `gross` QTC at `sold`, checked as the reducer checks it. */
function reviewBuy(sold: bigint, gross: bigint, minOut: bigint) {
  requireThat(gross >= CURVE_V3.minBuyGross, 'A buy is at least 0.01 QTC');
  const { fee, principal } = buySplit(gross);
  const tokens = quoteBuy(sold, principal);
  requireThat(tokens !== null, 'This buy is larger than what is left on the curve');
  requireThat(tokens > 0n && tokens >= minOut, 'The minimum is above what this buy receives now');
  checkSlippage(tokens, minOut);
  return {
    funding: s(gross),
    principal: s(principal),
    tradeFee: s(fee),
    creatorFee: s(creatorShare(fee)),
    tokens: s(tokens),
    minOut: s(minOut),
    slippageBps: slippageOf(tokens, minOut),
    impactBps: impactOf(sold, principal, tokens, 'buy'),
  };
}

function checkDeadline(deadline: number, block: { height: number }): void {
  requireThat(
    deadline > block.height && deadline <= block.height + 1 + CURVE_V3.deadlineWindow + DEADLINE_SLACK,
    'The trade deadline is outside the next few blocks. Review it again.',
  );
}

/**
 * Checks a curve command against the attested state at `block` and returns what the review shows.
 * Refuses anything the reducer would certainly reject there: a token that is not a curve token, a
 * pool at neither the derived address nor its successor's, a buy into a pool whose rotation is live
 * (its funding would be kept), a halted or complete curve, a minimum above the attested
 * outcome, a creator buy above the cap, a claim by anyone but the creator, with the ledger at or
 * near its admission line a token creation or a buy that would add a ledger record, and with the
 * curve at or near its settlement line funding it might not refund, a second sell before the first
 * is paid, and a claim; under a pilot, a creation by an account it does not list and a buy past its
 * pool's or the total intake cap. `ledger` is the whole ledger's size there, as the witnesses attest it: a view
 * carries it, since the records a view answers do not tell it; a view carries the curve's owed
 * obligations and the owner's owed sells as well.
 */
export function reviewCurve(
  command: CurveCommand,
  owner: Id,
  genesis: Id,
  attested: { block: { height: number; hash: string }; state: State; ledger: LedgerSize },
  rules: CurveV3Rules,
): CurveReview {
  const { block, state: st, ledger } = attested;
  // A ledger with history has a lower record line than the curve's own chain.
  const lines = curveLedgerLines(rules);
  const closed = curveOnHistory(rules) ? CURVE_NOT_OPEN : CURVE_OFF_ERROR;
  requireThat(block.height + 1 >= rules.from, closed);
  requireThat(st.curve !== undefined, closed);
  const sequence = st.sequences.get(owner) ?? 0n;
  if (command.kind === 'deployCurve') {
    requireThat(!rules.pilot || rules.pilot.deployers.includes(owner), PILOT_DEPLOYER);
    // A token creation always adds ledger records: refused by a full ledger, its fee kept.
    requireThat(!ledgerNearLine(ledger, undefined, lines), AT_CAPACITY_CREATE);
    const asset = assetId(owner, sequence);
    requireThat(!st.assets.has(asset), 'Asset already exists');
    const taken = st.symbols.get(command.symbol);
    if (taken !== undefined) throw Error(symbolTakenError(command.symbol, taken));
    const pool = poolOf(genesis, asset, rules).address;
    const base = {
      side: 'deploy' as const,
      block: { ...block },
      sequence: s(sequence),
      asset,
      symbol: command.symbol,
      creator: owner,
      pool,
    };
    const fresh = { sold: '0', backing: '0', pricePerToken: s(price(0n)) };
    if (command.buy === 0n) return { ...base, funding: '0', ...fresh };
    // A creation refused for a symbol taken first gives its first buy back from a void pool less
    // 0.2 QTC (section 4.2): the wallet signs none that such a race would forfeit whole.
    requireThat(command.buy >= MIN_FIRST_BUY, FIRST_BUY_TOO_SMALL);
    // A refused creation's first buy is a refund: past the settlement line it would not be paid.
    requireThat(!settlementTooClose(st), SETTLEMENT_BUSY_FUNDING);
    // The cap applies to tokens, so it is checked before the generic buy errors can mask it.
    const capped = quoteBuy(0n, buySplit(command.buy).principal);
    requireThat(capped !== null && capped <= CURVE_V3.creatorBuyCap, 'The first buy is above the 2 % creator limit');
    const buy = reviewBuy(0n, command.buy, command.minOut);
    checkPilot(st, rules, 0n, command.buy);
    checkDeadline(command.deadline, block);
    return { ...base, ...buy, deadline: command.deadline, ...fresh };
  }
  const a = st.assets.get(command.asset);
  requireThat(a && a.definition.policy === 'curve-v3', 'This is not a curve token');
  const pool = st.curve.pools.get(command.asset);
  requireThat(pool && pool.live, OTHER_POOL);
  // The attested pool must sit where this build derives it: at its own address, or after a rotation
  // at the successor's. A buy is refused while a rotation is live, since the chain keeps its funding.
  const address =
    command.kind === 'buyCurve'
      ? fundablePool(genesis, command.asset, rules, pool)
      : currentPool(genesis, command.asset, rules, pool);
  requireThat(!pool.halted, 'Trading on this token is halted');
  const base = {
    block: { ...block },
    sequence: s(sequence),
    asset: command.asset,
    symbol: a.definition.symbol,
    creator: a.creator,
    pool: address,
  };
  const at = { sold: s(pool.sold), backing: s(pool.backing), pricePerToken: s(price(pool.sold)) };
  if (command.kind === 'buyCurve') {
    requireThat(pool.sold < CURVE_V3.curveAllocation, 'The curve is complete');
    // A buy adds a record unless the buyer already holds the token and has signed before: a full
    // ledger refuses it, and its QTC comes back only as a refund paid later.
    const adds = balanceOf(st, command.asset, owner) === 0n || !st.sequences.has(owner);
    requireThat(!(adds && ledgerNearLine(ledger, undefined, lines)), AT_CAPACITY_BUY);
    // A refused buy is a refund, which past the settlement line would not be paid.
    requireThat(!settlementTooClose(st), SETTLEMENT_BUSY_FUNDING);
    const buy = reviewBuy(pool.sold, command.amount, command.minOut);
    checkPilot(st, rules, pool.intake, command.amount);
    checkDeadline(command.deadline, block);
    return { side: 'buy', ...base, ...buy, deadline: command.deadline, ...at };
  }
  if (command.kind === 'sellCurve') {
    // Past the settlement line an account sells again once its owed sell is paid.
    requireThat(!(pastSettlementLine(st.curve, CURVE_V3.owedSoft) && (st.curve.owedSells.get(owner) ?? 0) > 0), SETTLEMENT_BUSY_SELL);
    const held = balanceOf(st, command.asset, owner);
    requireThat(command.amount > 0n && command.amount <= held, 'Insufficient available tokens');
    const gross = sellGross(pool.sold, command.amount);
    requireThat(gross >= CURVE_V3.minSellGross || command.amount === held, 'A sell is at least 0.01 QTC');
    const fee = tradeFee(gross);
    const payout = gross - fee - CURVE_V3.settlementCharge;
    requireThat(payout >= CURVE_V3.minNetPayout, 'This sell pays out less than 0.001 QTC');
    requireThat(payout >= command.minNet, 'The minimum is above what this sell pays now');
    checkSlippage(payout, command.minNet);
    checkDeadline(command.deadline, block);
    return {
      side: 'sell',
      ...base,
      funding: '0',
      tokens: s(command.amount),
      gross: s(gross),
      tradeFee: s(fee),
      creatorFee: s(creatorShare(fee)),
      settlementCharge: s(CURVE_V3.settlementCharge),
      payout: s(payout),
      minNet: s(command.minNet),
      slippageBps: slippageOf(payout, command.minNet),
      impactBps: impactOf(pool.sold, gross, command.amount, 'sell'),
      deadline: command.deadline,
      ...at,
    };
  }
  // Protocol and settlement claims (classes 1 and 2) belong to the operator, not to a user wallet.
  requireThat(command.class === 0, 'This wallet claims creator fees only');
  requireThat(owner === a.creator, 'Only the creator of this token can claim its fees');
  const unpaid = pool.claims[0];
  requireThat(
    unpaid === null || st.curve.obligations.get(unpaid)?.status !== 'owed',
    'Your previous claim is still being paid',
  );
  requireThat(pool.fees[0] >= CURVE_V3.minClaim, 'Creator fees can be claimed from 0.05 QTC');
  requireThat(!pastSettlementLine(st.curve, CURVE_V3.owedSoft), SETTLEMENT_BUSY_CLAIM);
  return { side: 'claim', ...base, funding: '0', claim: s(pool.fees[0]), ...at };
}
