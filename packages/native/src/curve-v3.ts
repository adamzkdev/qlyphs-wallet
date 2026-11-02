/** progressive-mint-v3 primitives: the frozen testnet-1 preset, exact curve arithmetic, pool and
 * obligation identities, and the native payout calls (docs/native/PROGRESSIVE-MINT-V3.md). Pure
 * functions only: the reducer that applies them lives in curve-v3-reducer.ts. */
import { blake2b } from './blake2b.ts';
import { compact, concat, fromHex, hex, Reader, requireThat, uint } from './codec.ts';
import type { Id } from './codec.ts';
import { sha512 } from './sha512.ts';

/** The frozen preset. Changing any value is a new activation with a new preset name. */
export const CURVE_V3_PRESET = 'testnet-1';
export const CURVE_V3 = /* @__PURE__ */ Object.freeze({
  decimals: 6,
  totalSupply: 1_000_000_000_000_000n,
  curveAllocation: 793_000_000_000_000n,
  destinationAllocation: 207_000_000_000_000n,
  rGrad: 210_000_000_000_000n,
  denominator: 563n,
  virtualQtcScaled: 48_300_000_000_000_000n,
  virtualTokensScaled: 628_849_000_000_000_000n,
  graduationEnabled: false,
  settlementCharge: 1_000_000_000n,
  minBuyGross: 10_000_000_000n,
  minSellGross: 10_000_000_000n,
  minNetPayout: 1_000_000_000n,
  minClaim: 50_000_000_000n,
  creatorBuyCap: 20_000_000_000_000n,
  deadlineWindow: 7,
  proposalExpiry: 30,
  expiredReplacementWait: 21,
  maxLegs: 50,
  maturity: 1,
  /** Paid obligations and ended attempts leave the state this many blocks after they end. Their ids
   * are never created again, so a proposal naming one is simply inadmissible afterwards. */
  pruneAge: 600,
  /** What a refund paid from a void pool (one whose asset id is not a live curve token) carries of
   * its own settlement: the pool's native creation, the proposal that pays it and the witness's
   * execution, at the development runtime's fees with room to spare. The refund is the funding less
   * this. Of it, the existential deposit (minNetPayout) stays in the pool, so the pool can always be
   * paid out in full whoever created its multisig, and the rest is owed to the operator in the same
   * payout. The least refundable funding of a void pool is this plus minNetPayout. */
  voidRefundCost: 200_000_000_000n,
  /** The settlement line: at or past this many owed obligations, funding the protocol would refund
   * is not refunded, an account whose sell is still owed cannot sell again, and claims wait
   * (docs/native/PROGRESSIVE-MINT-V3.md section 8.3). */
  owedSoft: 20_000,
});

/** Wallets sign every curve trade with a mortal era of this period, born at the block both witnesses
 * attested: the trade is included within the next CURVE_ERA_PERIOD - 1 blocks or never, so it cannot
 * land after its deadline window, nor after the curve moved further than SETTLEMENT_MARGIN allows. */
export const CURVE_ERA_PERIOD = 8;
/** The bytes of a block's normal dispatch class: 75 % of the runtime's 5 MiB block length. Every call
 * shape that creates an obligation is of that class. */
export const NORMAL_BLOCK_LENGTH = 3_932_160;
/** The fewest bytes of signature and public key a signed extrinsic carries, over the signature schemes
 * both witnesses' decoders read: ML-DSA-65's 3,309-byte signature and 1,952-byte key (ML-DSA-87 carries
 * 4,627 and 2,592). The runtime accepts both schemes. */
export const MIN_SIGNATURE_BYTES = 3_309 + 1_952;
/** Signed extrinsics a block holds at most, whatever their schemes: 747, counting their signatures and
 * keys alone (every other byte only lowers the count). Both witnesses stop at a block holding an
 * extrinsic signed in any other scheme, so every state they attest was read under this bound. */
export const MAX_SIGNED_PER_BLOCK = Math.floor(NORMAL_BLOCK_LENGTH / MIN_SIGNATURE_BYTES);
/** Obligations one extrinsic creates at most: a void pool's refund and its cost. Only the one curve
 * operation of a signed extrinsic creates obligations (a refund, a void refund with its cost, a sell or
 * a claim, the operator's included); payouts, block starts and native events never do. */
export const MAX_OBLIGATIONS_PER_EXTRINSIC = 2;
/** The most obligations the chain can add, on any branch, between the block a wallet's view attests
 * and the moment the reducer judges that wallet's trade, for `perBlock` signed extrinsics a block and
 * an era of `period` blocks born at the attested block: the trade lands in one of the `period` - 1
 * blocks after it, behind at most every other signed extrinsic of those blocks, each adding at most
 * MAX_OBLIGATIONS_PER_EXTRINSIC (docs/native/PROGRESSIVE-MINT-V3.md section 8.3). */
export const settlementGrowth = (perBlock: number, period: number): number =>
  MAX_OBLIGATIONS_PER_EXTRINSIC * (perBlock * (period - 1) - 1);
/** settlementGrowth for the chain's blocks and the wallet's era: 10,456. */
export const SETTLEMENT_GROWTH = settlementGrowth(MAX_SIGNED_PER_BLOCK, CURVE_ERA_PERIOD);
/** How far under the settlement line (CURVE_V3.owedSoft) a wallet stops signing funding: the whole
 * era period of full blocks at two obligations an extrinsic, 11,952, which covers SETTLEMENT_GROWTH
 * with 1,496 to spare. A wallet signs funding at attested block C only while the curve owes O_C <
 * owedSoft - SETTLEMENT_MARGIN, so O_C + SETTLEMENT_GROWTH < owedSoft: the line never leaves funding
 * a wallet signed unrefunded (section 8.3). The same margin holds for anything signed with an era of
 * CURVE_ERA_PERIOD born at the block whose count it checked: the service's preflight, the operator's
 * claims. */
export const SETTLEMENT_MARGIN = CURVE_ERA_PERIOD * MAX_SIGNED_PER_BLOCK * MAX_OBLIGATIONS_PER_EXTRINSIC;

/** QLYP-v1 tags of the four v3 operations. */
export const DEPLOY_V3_TAG = 16;
export const BUY_V3_TAG = 17;
export const SELL_V3_TAG = 18;
export const CLAIM_V3_TAG = 19;

/** The accounts that sign every pool of one activation, and the Qlyphs fees its network charges
 * from a height on. */
export interface CurveV3Rules {
  from: number;
  operator: Id;
  witnesses: [Id, Id];
  /** Fixed Qlyphs fees for creating a token (DEPLOY, the curve's DEPLOY included) and inscribing a
   * Quark, in QTC base units as decimal strings, read from block `fees.from` on. On the curve's own
   * chain, which runs without a fee schedule (network.ts curveProfile), these replace the legacy
   * fees; on a ledger with history (`lines`) they replace the fee schedule's rate-derived fees, which
   * still price every block before `fees.from`. The schedule's state and governance are unchanged.
   * Absent, the legacy fees or the schedule apply at every height. MINT keeps its own fixed fee. */
  fees?: CurveFees;
  /** Set on a ledger that already holds history when the curve starts (one ledger with progressive
   * lots and a fee schedule): the admission lines and the multisig filter apply from `from` on, not
   * from the reader's activation, so every block before `from` reads exactly as without the curve.
   * The fields below come with it; `fees` may too. */
  lines?: 'curve';
  /** From `from`, tokens are created on the curve only: DEPLOY and both progressive DEPLOYs are
   * rejected, their fee kept. */
  exclusive?: true;
  /** false: no new OFFER of a curve token. Offers of every other asset are unchanged. */
  curveOffers?: false;
  /** A pilot opening: only `deployers` create curve tokens, and the QTC that accepted buys bring
   * into pools is capped per pool and in total. */
  pilot?: CurvePilot;
  /** On a ledger with history: a refund owed from a live pool carries the settlement charge
   * (CURVE_V3.settlementCharge, to the settlement class), as a sell does. */
  refundCharge?: true;
  /** On a ledger with history: the signer set a pool may rotate to when one of its keys is lost or
   * compromised. Two of the current signers move a pool's whole accounted balance to the same asset's
   * pool under these signers (curve-v3-reducer.ts). */
  successor?: CurveSigners;
}
/** The three accounts that sign a pool: the operator proposes payouts, either witness approves. */
export interface CurveSigners {
  operator: Id;
  witnesses: [Id, Id];
}
/** The limits of a pilot opening, amounts in QTC base units as decimal strings. A pool's intake is
 * the gross QTC of every buy it accepted, never reduced by sells: a buy that would take a pool past
 * `poolIntake`, or all pools together past `totalIntake`, is rejected and refunded. */
export interface CurvePilot {
  /** Strictly increasing account ids. */
  deployers: Id[];
  poolIntake: string;
  totalIntake: string;
}
export interface CurveFees {
  from: number;
  deploy: string;
  inscribe: string;
}

/** The fixed Qlyphs fee of a creation of `kind` included at `height` under `rules`, or null where
 * the legacy fees or the fee schedule still apply. */
export function curveFixedFee(rules: CurveV3Rules | undefined, kind: 'deploy' | 'inscribe', height: number): bigint | null {
  const f = rules?.fees;
  return f && height >= f.from ? BigInt(kind === 'inscribe' ? f.inscribe : f.deploy) : null;
}

/** ceil(q / 100): the 1 % trading fee on the QTC curve side, as QLYP-v1's saleFee. */
export const tradeFee = (q: bigint): bigint => {
  requireThat(typeof q === 'bigint' && q >= 0n, 'invalid amount');
  return (q * 100n + 9999n) / 10000n;
};
/** The creator's half of a trading fee; Qlyphs keeps the rest, rounding dust included. */
export const creatorShare = (fee: bigint): bigint => fee / 2n;

/** The cumulative curve backing F(s) = ceil(NQ·s / (NT − D·s)): the real QTC behind `s`
 * distributed tokens, with NQ and NT the virtual reserves scaled by D = 563. Every BUY and SELL
 * moves backing by a difference of F, so backing is always exactly F(sold), whatever the path, and
 * buying the whole curve costs exactly R_GRAD. */
export function backingAt(sold: bigint): bigint {
  requireThat(typeof sold === 'bigint' && sold >= 0n && sold <= CURVE_V3.curveAllocation, 'curve state out of range');
  const num = CURVE_V3.virtualQtcScaled * sold;
  const den = CURVE_V3.virtualTokensScaled - CURVE_V3.denominator * sold;
  return (num + den - 1n) / den;
}
/** The 1 % fee and the curve principal of a BUY that sends `gross` QTC to the pool. */
export function buySplit(gross: bigint): { fee: bigint; principal: bigint } {
  const fee = tradeFee(gross);
  return { fee, principal: gross - fee };
}
/** The least gross amount whose principal is at least `principal`: what a buy of exactly that much
 * curve backing sends. */
export function grossFor(principal: bigint): bigint {
  requireThat(typeof principal === 'bigint' && principal >= 0n, 'invalid amount');
  let g = (principal * 100n) / 99n;
  while (buySplit(g).principal < principal) g += 1n;
  while (g > 0n && buySplit(g - 1n).principal >= principal) g -= 1n;
  return g;
}
/** Tokens a BUY of `principal` receives at `sold`: the largest t with F(sold + t) − F(sold) ≤
 * principal, or null when that principal exceeds what the rest of the curve costs. The closed form
 * floor(q·NT / (NQ + q·D)) with q = F(sold) + principal is exact: ceil(y) ≤ q holds exactly when
 * y ≤ q for an integer q. */
export function quoteBuy(sold: bigint, principal: bigint): bigint | null {
  requireThat(typeof principal === 'bigint' && principal >= 0n, 'invalid amount');
  const q = backingAt(sold) + principal;
  if (q > CURVE_V3.rGrad) return null;
  const x = (q * CURVE_V3.virtualTokensScaled) / (CURVE_V3.virtualQtcScaled + q * CURVE_V3.denominator);
  const top = x < CURVE_V3.curveAllocation ? x : CURVE_V3.curveAllocation;
  return top - sold;
}
/** Gross QTC a SELL of `t` tokens redeems: F(sold) − F(sold − t). */
export function sellGross(sold: bigint, t: bigint): bigint {
  requireThat(typeof t === 'bigint' && t > 0n && t <= sold, 'invalid amount');
  return backingAt(sold) - backingAt(sold - t);
}
/** Curve principal that buys exactly `delta` more tokens: F(sold + Δ) − F(sold). */
export function costOf(sold: bigint, delta: bigint): bigint {
  requireThat(typeof delta === 'bigint' && delta > 0n && sold + delta <= CURVE_V3.curveAllocation, 'invalid amount');
  return backingAt(sold + delta) - backingAt(sold);
}
/** The marginal price in QTC atoms per token atom at `sold`, the derivative of the unrounded
 * curve: NQ·NT / (NT − D·s)², as a fraction num/den. Display only. */
export function spotPrice(sold: bigint): { num: bigint; den: bigint } {
  requireThat(sold >= 0n && sold <= CURVE_V3.curveAllocation, 'curve state out of range');
  const y = CURVE_V3.virtualTokensScaled - CURVE_V3.denominator * sold;
  return { num: CURVE_V3.virtualQtcScaled * CURVE_V3.virtualTokensScaled, den: y * y };
}

const ascii = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

/** The pool multisig of an asset: the pallet's own address derivation
 * blake2b_256("py/mltsg" || SCALE(signers) || u32 threshold || u64 nonce) over sorted signers. */
export function poolOf(
  genesis: Id,
  asset: Id,
  rules: Pick<CurveV3Rules, 'operator' | 'witnesses'>,
): { address: Id; nonce: bigint; signers: Id[] } {
  const signers = [rules.operator, ...rules.witnesses].sort();
  const nonce = uint64(
    sha512(concat(ascii('Qlyphs/CurveV3/pool\0'), fromHex(genesis, 32), fromHex(asset, 40))),
  );
  return { address: multisigAddress(signers, 2, nonce), nonce, signers };
}
/** Address of the native multisig `(signers, threshold, nonce)`, signers in any order. */
export function multisigAddress(signers: readonly Id[], threshold: number, nonce: bigint): Id {
  const sorted = [...signers].sort();
  return hex(
    blake2b(
      concat(
        ascii('py/mltsg'),
        compact(BigInt(sorted.length)),
        ...sorted.map((s) => fromHex(s, 32)),
        uint(BigInt(threshold), 4),
        uint(nonce, 8),
      ),
    ),
  );
}
const uint64 = (digest: Uint8Array): bigint =>
  digest.slice(0, 8).reduce((v, b, i) => v | (BigInt(b) << BigInt(8 * i)), 0n);

/** The id of the obligation an extrinsic creates. Each extrinsic creates at most one, besides the
 * operator's share of a void pool's refund (voidCostId). */
export function obligationId(genesis: Id, blockHash: Id, index: number): Id {
  return extrinsicId('Qlyphs/CurveV3/obligation\0', genesis, blockHash, index);
}
/** The id of the obligation that pays the operator the cost of settling a void pool's refund, which
 * the refund's own extrinsic creates beside the refund. */
export function voidCostId(genesis: Id, blockHash: Id, index: number): Id {
  return extrinsicId('Qlyphs/CurveV3/void-cost\0', genesis, blockHash, index);
}
function extrinsicId(domain: string, genesis: Id, blockHash: Id, index: number): Id {
  requireThat(Number.isInteger(index) && index >= 0 && index <= 0xffffffff, 'invalid index');
  return hex(
    sha512(concat(ascii(domain), fromHex(genesis, 32), fromHex(blockHash, 32), uint(BigInt(index), 4))).slice(0, 32),
  );
}

/** One payment of a payout batch. */
export interface Leg {
  to: Id;
  amount: bigint;
}
const MARKER = ascii('QLYP3PAY');
const transferBytes = (to: Id, amount: bigint): Uint8Array =>
  concat(Uint8Array.of(2, 3, 0), fromHex(to, 32), compact(amount));

/** The pool's payout call:
 * utility.batch_all([system.remark("QLYP3PAY" || n || ids), transfer_keep_alive(leg)...]). */
export function payoutCall(ids: readonly Id[], legs: readonly Leg[]): Uint8Array {
  requireThat(
    ids.length >= 1 && ids.length <= CURVE_V3.maxLegs && ids.length === legs.length,
    'invalid payout size',
  );
  const marker = concat(MARKER, Uint8Array.of(ids.length), ...ids.map((x) => fromHex(x, 32)));
  return concat(
    Uint8Array.of(9, 2),
    compact(BigInt(ids.length + 1)),
    Uint8Array.of(0, 0),
    compact(BigInt(marker.length)),
    marker,
    ...legs.map((l) => {
      requireThat(l.amount > 0n, 'invalid leg');
      return transferBytes(l.to, l.amount);
    }),
  );
}
/** The ids and legs of a canonical payout call, or null for any other bytes. */
export function readPayout(input: Uint8Array): { ids: Id[]; legs: Leg[] } | null {
  try {
    const r = new Reader(input);
    requireThat(r.small(1) === 9 && r.small(1) === 2, 'shape');
    const calls = r.compact();
    requireThat(calls >= 2n && calls <= BigInt(CURVE_V3.maxLegs + 1), 'size');
    requireThat(r.small(1) === 0 && r.small(1) === 0, 'marker');
    const marker = new Reader(r.vector(8 + 1 + 32 * CURVE_V3.maxLegs));
    requireThat(hex(marker.bytes(8)) === hex(MARKER), 'marker');
    const n = marker.small(1);
    requireThat(BigInt(n) === calls - 1n, 'marker count');
    const ids = Array.from({ length: n }, () => marker.id());
    marker.end();
    const legs: Leg[] = [];
    for (let i = 0; i < n; i++) {
      requireThat(r.small(1) === 2 && r.small(1) === 3 && r.small(1) === 0, 'leg');
      legs.push({ to: r.id(), amount: r.compact() });
    }
    r.end();
    requireThat(hex(payoutCall(ids, legs)) === hex(input), 'noncanonical');
    return { ids, legs };
  } catch {
    return null;
  }
}
const ROTATION_MARKER = ascii('QLYP3ROT');
/** A pool's rotation call: utility.batch_all([system.remark("QLYP3ROT" || asset),
 * transfer_keep_alive(to, amount)]), proposed on the pool by a witness. */
export function rotationCall(asset: Id, to: Id, amount: bigint): Uint8Array {
  requireThat(amount > 0n, 'invalid leg');
  const marker = concat(ROTATION_MARKER, fromHex(asset, 40));
  return concat(Uint8Array.of(9, 2), compact(2n), Uint8Array.of(0, 0), compact(BigInt(marker.length)), marker, transferBytes(to, amount));
}
/** The asset and the one leg of a canonical rotation call, or null for any other bytes. */
export function readRotation(input: Uint8Array): { asset: Id; leg: Leg } | null {
  try {
    const r = new Reader(input);
    requireThat(r.small(1) === 9 && r.small(1) === 2 && r.compact() === 2n, 'shape');
    requireThat(r.small(1) === 0 && r.small(1) === 0, 'marker');
    const marker = new Reader(r.vector(8 + 40));
    requireThat(hex(marker.bytes(8)) === hex(ROTATION_MARKER), 'marker');
    const asset = hex(marker.bytes(40));
    marker.end();
    requireThat(r.small(1) === 2 && r.small(1) === 3 && r.small(1) === 0, 'leg');
    const leg = { to: r.id(), amount: r.compact() };
    r.end();
    requireThat(hex(rotationCall(asset, leg.to, leg.amount)) === hex(input), 'noncanonical');
    return { asset, leg };
  } catch {
    return null;
  }
}
/** multisig.create_multisig(signers, threshold, nonce), as anyone may submit it. */
export function createMultisigCall(signers: readonly Id[], threshold: number, nonce: bigint): Uint8Array {
  const sorted = [...signers].sort();
  return concat(
    Uint8Array.of(19, 0),
    compact(BigInt(sorted.length)),
    ...sorted.map((s) => fromHex(s, 32)),
    uint(BigInt(threshold), 4),
    uint(nonce, 8),
  );
}
/** multisig.propose(pool, payout, expiry): the operator's only accepted way to open an attempt. */
export function proposeCall(pool: Id, payout: Uint8Array, expiry: number): Uint8Array {
  return concat(
    Uint8Array.of(19, 1),
    fromHex(pool, 32),
    compact(BigInt(payout.length)),
    payout,
    uint(BigInt(expiry), 4),
  );
}
/** The payout and expiry of a canonical propose call to `pool`, or null. */
export function readPropose(input: Uint8Array): { pool: Id; payout: Uint8Array; expiry: number } | null {
  try {
    const r = new Reader(input);
    requireThat(r.small(1) === 19 && r.small(1) === 1, 'shape');
    const pool = r.id();
    const payout = r.vector(10240);
    const expiry = r.small(4);
    r.end();
    requireThat(hex(proposeCall(pool, payout, expiry)) === hex(input), 'noncanonical');
    return { pool, payout, expiry };
  } catch {
    return null;
  }
}
/** The witness's single extrinsic:
 * utility.batch_all([multisig.approve(pool, id, payout bytes), multisig.execute(pool, id, payout)]). */
export function approveExecuteCall(pool: Id, proposal: number, payout: Uint8Array): Uint8Array {
  requireThat(Number.isInteger(proposal) && proposal >= 0 && proposal <= 0xffffffff, 'invalid proposal');
  return concat(
    Uint8Array.of(9, 2),
    compact(2n),
    Uint8Array.of(19, 2),
    fromHex(pool, 32),
    uint(BigInt(proposal), 4),
    compact(BigInt(payout.length)),
    payout,
    Uint8Array.of(19, 6),
    fromHex(pool, 32),
    uint(BigInt(proposal), 4),
    payout,
  );
}
/** multisig.cancel(pool, id): the proposer withdraws an active attempt. */
export function cancelCall(pool: Id, proposal: number): Uint8Array {
  return concat(Uint8Array.of(19, 3), fromHex(pool, 32), uint(BigInt(proposal), 4));
}
/** multisig.remove_expired(pool, id): any signer clears an expired proposal from storage. */
export function removeExpiredCall(pool: Id, proposal: number): Uint8Array {
  return concat(Uint8Array.of(19, 4), fromHex(pool, 32), uint(BigInt(proposal), 4));
}
/** balances.transfer_keep_alive(to, amount). */
export const transferCall = (to: Id, amount: bigint): Uint8Array => transferBytes(to, amount);
