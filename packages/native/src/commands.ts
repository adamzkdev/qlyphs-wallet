/** Shared with the browser: it reconstructs the exact call from the user's intent,
 * rather than signing opaque bytes returned by the API. Amounts on the wire are base units. */
import {
  assetId,
  callBytes,
  concat,
  compact,
  encode,
  fromHex,
  hex,
  uint,
  isContentType,
  MAX_PAYLOAD,
  MAX_U128,
  MAINNET,
  MAX_U64,
  ZERO,
  requireThat,
} from './codec.ts';
import type { Call, FeeGovernanceOperation, Id, Operation, UserOperation } from './codec.ts';
import {
  buyCall,
  balanceOf,
  feeBatchCall,
  feeScheduleActive,
  LEGACY_RULES,
  mainnetReviewed,
  mainnetRules,
  MINT_FEE,
  NativeIndexer,
  progressiveActive,
  progressiveLot,
  progressiveProfile,
  progressiveV2Active,
  curveActive,
  ledgerLines,
  ledgerNearLine,
  ledgerSize,
  linesActive,
  LOTS_CLOSED,
  lotsClosed,
  QLYPHS_FEE_ACCOUNT,
  saleFee,
} from './protocol.ts';
import type { ProgressiveLot, Rules, State, Ticket } from './protocol.ts';
import {
  applyFeeAdmin,
  applyFeeRate,
  FEE_TARGETS_CENTS,
  fee,
  feeAt,
  feeMode,
  isRateDerived,
  legacyFee,
  legacyFeeAt,
  stepFees,
  symbolClass,
} from './fee-schedule.ts';
import type { Grid } from './fee-schedule.ts';
import type { PublicFeeGrid, PublicFeeSchedule } from './public.ts';
import {
  PROGRESSIVE_MINT_PROFILE,
  PROGRESSIVE_MINT_PROFILE_V2,
  progressiveLotFee,
  progressiveMintQuote,
} from './progressive-mint.ts';
import type { ProgressiveProfile } from './progressive-mint.ts';
import { CURVE_V3, curveFixedFee, poolOf, SETTLEMENT_MARGIN } from './curve-v3.ts';
import { pastSettlementLine } from './curve-v3-reducer.ts';
import type { CurvePool } from './curve-v3-reducer.ts';
import type { CurveV3Rules } from './curve-v3.ts';
export type Command =
  | UserOperation
  /** Buy lot `lot` (1 to 1000) of a progressive asset through its current native right. `profile`
   * is the fee schedule the dapp priced it with (default progressive-1000-v1); a wallet refuses
   * a lot whose attested asset has another profile. */
  | { kind: 'mintProgressive'; asset: string; lot: number; profile?: ProgressiveProfile }
  | { kind: 'sendQtc'; to: string; amount: bigint }
  | { kind: 'pair'; buyer: string; nonce: bigint }
  | { kind: 'sell'; multisig: string; offer: Extract<Operation, { kind: 'offer' }> }
  | { kind: 'buy' | 'cancel'; ticket: string };
const object = (value: unknown): Record<string, unknown> => {
  requireThat(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    'object required',
  );
  return value as Record<string, unknown>;
};
const keys = (o: Record<string, unknown>, allowed: string[]): void => {
  requireThat(
    Object.keys(o).every((k) => allowed.includes(k)) && allowed.every((k) => k in o),
    'unexpected or missing fields',
  );
};
const id = (x: unknown, bytes = 32): string => {
  requireThat(typeof x === 'string', 'account/asset ID required');
  fromHex(x, bytes);
  return x;
};
const amount = (x: unknown, max = MAX_U128): bigint => {
  requireThat(
    typeof x === 'string' && /^(0|[1-9]\d{0,38})$/.test(x),
    'canonical integer string required',
  );
  const n = BigInt(x);
  requireThat(n <= max, 'amount exceeds maximum');
  return n;
};
const integer = (x: unknown, max: number): number => {
  requireThat(
    typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= max,
    'invalid integer',
  );
  return x;
};
export function parseCommand(input: unknown): Command {
  const x = object(input);
  switch (x.kind) {
    case 'sendQtc': {
      keys(x, ['kind', 'to', 'amount']);
      const n = amount(x.amount),
        to = id(x.to);
      requireThat(n > 0n && to !== ZERO, 'invalid QTC transfer');
      return { kind: 'sendQtc', to, amount: n };
    }
    case 'deploy':
      keys(x, ['kind', 'symbol', 'decimals', 'cap', 'limit', 'policy']);
      requireThat(
        typeof x.symbol === 'string' && (x.policy === 'issuer' || x.policy === 'open'),
        'invalid asset definition',
      );
      return {
        kind: 'deploy',
        symbol: x.symbol,
        decimals: integer(x.decimals, 18),
        cap: amount(x.cap),
        limit: amount(x.limit),
        policy: x.policy,
      };
    case 'mint':
      keys(x, ['kind', 'asset', 'amount']);
      return { kind: 'mint', asset: id(x.asset, 40), amount: amount(x.amount) };
    case 'deployProgressive':
      keys(x, ['kind', 'symbol', 'decimals', 'cap']);
      requireThat(typeof x.symbol === 'string', 'invalid asset definition');
      return {
        kind: 'deployProgressive',
        symbol: x.symbol,
        decimals: integer(x.decimals, 18),
        cap: amount(x.cap),
      };
    case 'deployProgressiveV2':
      keys(x, ['kind', 'symbol', 'decimals', 'cap']);
      requireThat(typeof x.symbol === 'string', 'invalid asset definition');
      return {
        kind: 'deployProgressiveV2',
        symbol: x.symbol,
        decimals: integer(x.decimals, 18),
        cap: amount(x.cap),
      };
    case 'mintProgressive': {
      keys(x, 'profile' in x ? ['kind', 'asset', 'lot', 'profile'] : ['kind', 'asset', 'lot']);
      const lot = integer(x.lot, 1000);
      requireThat(lot >= 1, 'invalid lot');
      if (!('profile' in x)) return { kind: 'mintProgressive', asset: id(x.asset, 40), lot };
      requireThat(
        x.profile === PROGRESSIVE_MINT_PROFILE || x.profile === PROGRESSIVE_MINT_PROFILE_V2,
        'invalid progressive profile',
      );
      return { kind: 'mintProgressive', asset: id(x.asset, 40), lot, profile: x.profile };
    }
    case 'transfer':
      keys(x, ['kind', 'asset', 'amount', 'to']);
      return { kind: 'transfer', asset: id(x.asset, 40), amount: amount(x.amount), to: id(x.to) };
    case 'pair':
      keys(x, ['kind', 'buyer', 'nonce']);
      return { kind: 'pair', buyer: id(x.buyer), nonce: amount(x.nonce, MAX_U64) };
    case 'sell': {
      keys(x, ['kind', 'multisig', 'offer']);
      const p = object(x.offer);
      keys(p, ['kind', 'asset', 'amount', 'buyer', 'payout', 'price', 'fee', 'feeTo', 'expiry']);
      requireThat(p.kind === 'offer', 'offer required');
      return {
        kind: 'sell',
        multisig: id(x.multisig),
        offer: {
          kind: 'offer',
          asset: id(p.asset, 40),
          amount: amount(p.amount),
          buyer: id(p.buyer),
          payout: id(p.payout),
          price: amount(p.price),
          fee: amount(p.fee),
          feeTo: id(p.feeTo),
          expiry: integer(p.expiry, 0xffffffff),
        },
      };
    }
    case 'inscribe':
      keys(x, ['kind', 'contentType', 'content']);
      requireThat(isContentType(x.contentType), 'invalid content type');
      requireThat(
        typeof x.content === 'string' &&
          x.content.length <= 2 + 2 * MAX_PAYLOAD &&
          /^0x(?:[0-9a-f]{2})+$/.test(x.content),
        'content must be non-empty lowercase hex',
      );
      return { kind: 'inscribe', contentType: x.contentType, content: x.content };
    case 'deployCurve': {
      keys(x, ['kind', 'symbol', 'buy', 'minOut', 'deadline']);
      requireThat(typeof x.symbol === 'string', 'invalid asset definition');
      const buy = amount(x.buy),
        minOut = amount(x.minOut),
        deadline = integer(x.deadline, 0xffffffff);
      requireThat(buy > 0n || (minOut === 0n && deadline === 0), 'empty buy must carry no limits');
      return { kind: 'deployCurve', symbol: x.symbol, buy, minOut, deadline };
    }
    case 'buyCurve':
      keys(x, ['kind', 'asset', 'amount', 'minOut', 'deadline']);
      return {
        kind: 'buyCurve',
        asset: id(x.asset, 40),
        amount: amount(x.amount),
        minOut: amount(x.minOut),
        deadline: integer(x.deadline, 0xffffffff),
      };
    case 'sellCurve':
      keys(x, ['kind', 'asset', 'amount', 'minNet', 'deadline']);
      return {
        kind: 'sellCurve',
        asset: id(x.asset, 40),
        amount: amount(x.amount),
        minNet: amount(x.minNet),
        deadline: integer(x.deadline, 0xffffffff),
      };
    case 'claimCurve': {
      keys(x, ['kind', 'asset', 'class']);
      const cls = integer(x.class, 2) as 0 | 1 | 2;
      return { kind: 'claimCurve', asset: id(x.asset, 40), class: cls };
    }
    case 'buy':
    case 'cancel':
      keys(x, ['kind', 'ticket']);
      requireThat(
        typeof x.ticket === 'string' && /^0x[0-9a-f]{64}:(0|[1-9]\d{0,9})$/.test(x.ticket),
        'invalid ticket',
      );
      return { kind: x.kind, ticket: x.ticket };
    default:
      throw Error('unsupported command');
  }
}
/** What a rate-derived fee is priced with: the current rate of an attested state, or the fixed
 * legacy fees where the network still reads them. */
/** How a rate-derived fee is priced: at a schedule's rate, or at the fixed fees (`fixed`: the curve
 * network's once active at the block the operation lands in, curve-v3.ts; absent: the legacy fees). */
export type FeeBasis = { rate: bigint } | { legacy: true; fixed?: { deploy: bigint; inscribe: bigint } };
type RateDerivedCommand = Extract<
  Command,
  { kind: 'deploy' | 'inscribe' | 'deployProgressive' | 'deployProgressiveV2' | 'deployCurve' }
>;
const rateDerived = (c: Command): c is RateDerivedCommand => isRateDerived(c.kind);
const MAINNET_FEES_OFF = 'QLYP fees are not active on mainnet yet.';
/** The Qlyphs fee (QTC base units) the signer of this command pays at signing: the rate-derived
 * fee of a deploy or an inscribe (which needs `basis`), MINT_FEE for mint, the lot's fee for a
 * progressive mint, the ticket's committed 1% sale fee for buy, else 0n. The seller of an offer
 * pays nothing. */
export function qlyphsFee(command: Command, ticket?: Ticket, basis?: FeeBasis): bigint {
  if (command.kind === 'mint') return MINT_FEE;
  if (rateDerived(command)) {
    requireThat(basis, 'fee schedule required');
    if ('rate' in basis) return fee(command, basis.rate);
    return basis.fixed ? (command.kind === 'inscribe' ? basis.fixed.inscribe : basis.fixed.deploy) : legacyFee(command.kind);
  }
  if (command.kind === 'mintProgressive')
    return progressiveLotFee(BigInt(command.lot), command.profile ?? PROGRESSIVE_MINT_PROFILE);
  if (command.kind === 'buy') return ticket?.offer.fee ?? 0n;
  return 0n;
}
/** The fee basis of the state `s`, for an operation signed with an era born at `s` (so included at
 * a later block of a chain that contains it). The rate is the current grid of `s`; the legacy fees
 * apply where `s` itself still reads them, and stay accepted for `grace` blocks after `from`. The
 * curve's fixed fees, once active at the next block, replace both (CurveV3Rules.fees). */
export function feeBasis(s: State, rules: Rules, genesis: Id): FeeBasis {
  // Mainnet reads the legacy fees until the reviewed activation, as it always has; no Qlyphs client
  // starts signing rate-derived operations there before the release that pins the schedule.
  requireThat(genesis !== MAINNET || mainnetReviewed(), MAINNET_FEES_OFF);
  const fixed = fixedBasis(rules.curveV3, s.height + 1);
  if ('fixed' in fixed && fixed.fixed) return fixed;
  if (s.fees) return { rate: s.fees.current.rate };
  if (rules.feeSchedule === null || feeMode(rules, genesis, s.height) === 'legacy')
    return fixedBasis(rules.curveV3, s.height + 1);
  throw Error('fee schedule not active');
}
/** The fixed-fee basis of an operation included at `height` (the block after its state, for one
 * signed there): the curve network's fixed fees once active, the legacy fees before. */
export function fixedBasis(curve: CurveV3Rules | undefined, height: number): FeeBasis {
  const deploy = curveFixedFee(curve, 'deploy', height);
  const inscribe = curveFixedFee(curve, 'inscribe', height);
  return deploy !== null && inscribe !== null ? { legacy: true, fixed: { deploy, inscribe } } : { legacy: true };
}
/** A client rule on top of consensus: no Qlyphs client signs a blocked deploy, and none signs a
 * rate-derived operation on mainnet before the reviewed activation. */
function requireSignable(genesis: Id, command: Command): void {
  if (!rateDerived(command)) return;
  if (command.kind !== 'inscribe')
    requireThat(symbolClass(command.symbol) === 'allowed', 'symbol blocked');
  requireThat(genesis !== MAINNET || mainnetReviewed(), MAINNET_FEES_OFF);
}
/** Commit the exact QLYP-v1 sale fee (1% of price, rounded up, to Qlyphs) into an offer. */
export function withSaleFee<T extends Extract<Operation, { kind: 'offer' }>>(offer: T): T {
  return { ...offer, fee: saleFee(offer.price), feeTo: QLYPHS_FEE_ACCOUNT };
}
/** A buy into a pool whose rotation is live is rejected and its funding kept, never refunded
 * (docs/native/MAINNET-V2-V3.md section 17): no Qlyphs client prepares or signs one. */
export const POOL_ROTATING = "Stopped: this token's pool is changing signers. Try again in a few minutes.";
/** A pool record at neither the address the rules derive for its asset nor their successor's. */
export const OTHER_POOL = 'This token has another pool';
/** A buy under a successor set, built without the pool's attested address. */
export const POOL_ADDRESS_NEEDED = "A buy needs the token pool's attested address";
/**
 * Where `asset`'s pool lives under `rules`, as an attested pool record states it: its own address,
 * or once it has rotated, the address the rules' successor signers derive for the same asset. Any
 * other address is refused, so a forged record cannot direct funding elsewhere. A sell or a claim
 * follows this address; funding it is also refused while a rotation is live (fundablePool).
 */
export function currentPool(
  genesis: Id,
  asset: Id,
  rules: CurveV3Rules,
  pool: Readonly<Pick<CurvePool, 'address' | 'live'>>,
): Id {
  if (pool.address === poolOf(genesis, asset, rules).address) return pool.address;
  // Only a live pool rotates, and only to the successor the rules name for it.
  requireThat(
    pool.live && rules.successor !== undefined && pool.address === poolOf(genesis, asset, rules.successor).address,
    OTHER_POOL,
  );
  return pool.address;
}
/** The address a buy of `asset` funds: the attested pool's current one, refused while its rotation
 * is live, since the chain keeps funding that reaches a rotating pool. */
export function fundablePool(
  genesis: Id,
  asset: Id,
  rules: CurveV3Rules,
  pool: Readonly<Pick<CurvePool, 'address' | 'live' | 'rotation'>>,
): Id {
  const address = currentPool(genesis, asset, rules, pool);
  requireThat(pool.rotation === undefined, POOL_ROTATING);
  return address;
}
/** `lot` is the progressive lot the signer verified (from attested state in a wallet). `pool` is the
 * attested pool record of the token a curve buy funds: required when the rules name a successor,
 * since its pool may then live at the successor's address. */
export function buildCall(
  genesis: string,
  owner: string,
  sequence: bigint,
  command: Command,
  ticket?: Ticket,
  lot?: ProgressiveLot,
  basis?: FeeBasis,
  curve?: CurveV3Rules,
  pool?: Readonly<Pick<CurvePool, 'address' | 'live' | 'rotation'>>,
): Uint8Array {
  fromHex(owner, 32);
  requireThat(owner !== ZERO, 'zero account');
  const kind: string = command.kind;
  requireThat(
    kind !== 'feeRate' && kind !== 'feeAdmin',
    'governance operations are not wallet commands',
  );
  requireSignable(genesis, command);
  switch (command.kind) {
    case 'mintProgressive':
      requireThat(
        lot && lot.asset === command.asset && lot.lot === BigInt(command.lot),
        `lot ${command.lot} is no longer the next lot of this asset`,
      );
      requireThat(
        lot.profile === (command.profile ?? PROGRESSIVE_MINT_PROFILE),
        'this token has another progressive profile',
      );
      requireThat(owner !== QLYPHS_FEE_ACCOUNT, 'the Qlyphs fee account cannot mint');
      return Uint8Array.from(lot.call);
    case 'deployProgressive':
    case 'deployProgressiveV2':
      progressiveMintQuote(
        command.cap,
        0n,
        command.kind === 'deployProgressive'
          ? PROGRESSIVE_MINT_PROFILE
          : PROGRESSIVE_MINT_PROFILE_V2,
      );
      return callBytes(
        feeBatchCall(
          hex(encode({ genesis, sequence, op: command })),
          qlyphsFee(command, undefined, basis),
        ),
      );
    case 'sendQtc':
      requireThat(command.amount > 0n && command.to !== ZERO, 'invalid QTC transfer');
      return callBytes({ kind: 'pay', to: command.to, amount: command.amount });
    case 'pair': {
      requireThat(command.buyer !== owner && command.buyer !== ZERO, 'invalid counterparty');
      const signers = [owner, command.buyer].sort();
      return concat(
        Uint8Array.of(19, 0),
        compact(2n),
        ...signers.map((x) => fromHex(x, 32)),
        uint(2n, 4),
        uint(command.nonce, 8),
      );
    }
    case 'buy':
      requireThat(
        ticket && ticket.key === command.ticket && ticket.offer.buyer === owner,
        'wrong buyer/ticket',
      );
      return callBytes(buyCall(ticket));
    case 'cancel':
      requireThat(
        ticket && ticket.key === command.ticket && ticket.seller === owner,
        'only seller can close offer',
      );
      return concat(
        Uint8Array.of(19, 3),
        fromHex(ticket.multisig, 32),
        uint(BigInt(ticket.proposal), 4),
      );
    case 'sell':
      return callBytes({
        kind: 'propose',
        multisig: command.multisig,
        expiry: command.offer.expiry,
        call: {
          kind: 'remark',
          event: false,
          payload: hex(encode({ genesis, sequence, op: command.offer })),
        },
      });
    case 'offer':
      throw Error('use sell with a multisig');
    case 'inscribe':
    case 'deploy':
    case 'mint':
      return callBytes(
        feeBatchCall(
          hex(encode({ genesis, sequence, op: command })),
          qlyphsFee(command, undefined, basis),
        ),
      );
    case 'transfer':
    case 'sellCurve':
    case 'claimCurve':
      return callBytes({
        kind: 'remark',
        event: true,
        payload: hex(encode({ genesis, sequence, op: command })),
      });
    case 'deployCurve': {
      requireThat(curve, 'the curve is not active on this network');
      const payload = hex(encode({ genesis, sequence, op: command }));
      const calls: Call[] = [
        { kind: 'remark', event: true, payload },
        { kind: 'pay', to: QLYPHS_FEE_ACCOUNT, amount: qlyphsFee(command, undefined, basis) },
      ];
      if (command.buy > 0n)
        calls.push({
          kind: 'pay',
          to: poolOf(genesis, assetId(owner, sequence), curve).address,
          amount: command.buy,
        });
      return callBytes({ kind: 'batch', calls });
    }
    case 'buyCurve': {
      requireThat(curve, 'the curve is not active on this network');
      requireThat(command.amount > 0n, 'invalid amount');
      // Without a successor set a pool never moves; with one, only its attested record says where.
      requireThat(pool || !curve.successor, POOL_ADDRESS_NEEDED);
      const to = pool
        ? fundablePool(genesis, command.asset, curve, pool)
        : poolOf(genesis, command.asset, curve).address;
      return callBytes({
        kind: 'batch',
        calls: [
          { kind: 'remark', event: true, payload: hex(encode({ genesis, sequence, op: command })) },
          { kind: 'pay', to, amount: command.amount },
        ],
      });
    }
  }
}
/** What a curve command moves in its own extrinsic: the signed gross amount sent to the pool for a
 * buy (its 1 % trading fee included), nothing for a sell or a claim. Shown next to the Qlyphs
 * deploy fee. */
export function curveFunding(command: Command): bigint {
  if (command.kind === 'buyCurve') return command.amount;
  if (command.kind === 'deployCurve') return command.buy;
  return 0n;
}
/** The creator buy cap of a curve deploy, for wallets that check it before signing. */
export const CURVE_CREATOR_BUY_CAP = CURVE_V3.creatorBuyCap;
/** Offers are not part of the curve profile (docs/native/PROGRESSIVE-MINT-V3.md section 12): no
 * Qlyphs client prepares a bilateral trading account, a listing or a purchase on a network whose rules
 * carry the curve. A cancel stays, so a listing made with other software can always be taken back. */
export const OFFERS_OFF = 'offers are not available on this network';
/** What a ledger at or near an admission line refuses, keeping a fee or owing a refund paid later. */
export const LEDGER_NEAR_LINE = 'Qlyphs has reached capacity: the ledger would refuse this operation';
/** Funding a curve at or near its settlement line (docs/native/PROGRESSIVE-MINT-V3.md section 8.3)
 * might not be refunded: the service prepares none, as the wallet signs none, within
 * SETTLEMENT_MARGIN of the line. Past it, a second sell before the first is paid, and a claim. */
export const SETTLEMENT_NEAR_LINE = 'Qlyphs is paying out a backlog: funding sent now would not be refunded if refused';
export const SETTLEMENT_SELL_WAITS = 'Your previous sell is still being paid out: sell again once it arrives';
export const SETTLEMENT_CLAIM_WAITS = 'Qlyphs is paying out a backlog: claims wait until it clears';
/** The least first buy a token creation may carry: a refused creation's first buy is owed back from
 * its void pool less CURVE_V3.voidRefundCost, and nothing below this (section 4.2). The service
 * prepares, and the wallet signs, no first buy that a lost race would forfeit whole. */
export const MIN_FIRST_BUY = CURVE_V3.voidRefundCost + CURVE_V3.minNetPayout;
export const FIRST_BUY_TOO_SMALL = 'A first buy is at least 0.201 QTC, or none: if the creation were refused, 0.2 QTC of it pays its refund';
/** Whether `command` by `owner` would add a ledger record at `s` and pays for it: a token creation
 * (legacy or curve), an inscription, a mint or a curve buy by a signer who holds none of the token or
 * never signed. A wallet refuses these within 1 % of a line from the size both witnesses attest; the
 * service refuses them from its own state as well, a fail-safe. */
function paidRecord(s: State, owner: Id, command: Command): boolean {
  if (command.kind === 'deploy' || command.kind === 'inscribe' || command.kind === 'deployCurve') return true;
  if (command.kind !== 'mint' && command.kind !== 'buyCurve') return false;
  return balanceOf(s, command.asset, owner) === 0n || !s.sequences.has(owner);
}
/** What preflight checked: the exact call, the Qlyphs fee it pays, the symbol class of a deploy
 * (a blocked symbol is refused) and whether the user must be warned that another deploy of the
 * same symbol can be included first, keeping the fee. */
export interface Preflight {
  call: Uint8Array;
  fee: bigint;
  symbolClass: 'allowed' | null;
  raceWarning: boolean;
}
export function preflight(
  s: State,
  genesis: string,
  owner: string,
  command: Command,
  // The reader's own default: a mainnet state past the activation is restored under the pinned
  // rules, never under the legacy ones.
  rules: Rules = genesis === MAINNET ? mainnetRules() : LEGACY_RULES,
): Preflight {
  const sequence = s.sequences.get(owner) ?? 0n;
  requireSignable(genesis, command);
  if (rules.curveV3) {
    requireThat(command.kind !== 'pair' && command.kind !== 'sell' && command.kind !== 'buy', OFFERS_OFF);
    // The lines hold where the reducer applies them: on a ledger with history, from the curve's
    // `from` only, so a block before it is not refused for a line the chain does not have yet.
    requireThat(
      !(
        linesActive(rules, s.height + 1) &&
        paidRecord(s, owner, command) &&
        ledgerNearLine(ledgerSize(s), undefined, ledgerLines(rules))
      ),
      LEDGER_NEAR_LINE,
    );
  }
  const deploys =
    command.kind === 'deploy' ||
    command.kind === 'deployProgressive' ||
    command.kind === 'deployProgressiveV2' ||
    command.kind === 'deployCurve';
  const basis = isRateDerived(command.kind) ? feeBasis(s, rules, genesis) : undefined;
  const done = (call: Uint8Array, fee: bigint): Preflight => ({
    call,
    fee,
    symbolClass: deploys ? 'allowed' : null,
    raceWarning: deploys,
  });
  if (command.kind === 'deployProgressive')
    requireThat(
      progressiveActive(rules, s.height + 1),
      'progressive mint is not active on this network',
    );
  if (command.kind === 'deployProgressiveV2')
    requireThat(
      progressiveV2Active(rules, s.height + 1),
      'progressive mint is not active on this network',
    );
  if (command.kind === 'mintProgressive') {
    // Lot issuance closes on a ledger with history: a lot paid from then on mints nothing and is owed
    // back. This refuses a lot only when the next block is already closed; a wallet must also refuse
    // to sign one whose era's last valid block is at or after the closure.
    requireThat(!lotsClosed(rules, s.height + 1), LOTS_CLOSED);
    const lot = progressiveLot(s, genesis, command.asset);
    requireThat(
      (lot.profile === PROGRESSIVE_MINT_PROFILE ? progressiveActive : progressiveV2Active)(
        rules,
        s.height + 1,
      ),
      'progressive mint is not active on this network',
    );
    requireThat(
      lot.lot === BigInt(command.lot),
      `lot ${command.lot} is no longer the next lot; lot ${lot.lot} is`,
    );
    // An unfinal right is signable: a wallet signs a lot with an era born at the block whose state
    // its witnesses attested, so the payment cannot execute where this right does not exist.
    return done(buildCall(genesis, owner, sequence, command, undefined, lot), lot.fee);
  }
  if (
    command.kind === 'deployCurve' ||
    command.kind === 'buyCurve' ||
    command.kind === 'sellCurve' ||
    command.kind === 'claimCurve'
  ) {
    const curve = rules.curveV3;
    requireThat(curve && curveActive(rules, s.height + 1), 'the curve is not active on this network');
    // The settlement line, a fail-safe beside the wallet's own check from both witnesses' view: no
    // client of this service sends funding the line could keep, a sell it would refuse or a claim.
    const c = s.curve;
    if (c) {
      const funds = command.kind === 'buyCurve' || (command.kind === 'deployCurve' && command.buy > 0n);
      requireThat(!(funds && c.owedCount >= CURVE_V3.owedSoft - SETTLEMENT_MARGIN), SETTLEMENT_NEAR_LINE);
      const past = pastSettlementLine(c, CURVE_V3.owedSoft);
      requireThat(!(command.kind === 'sellCurve' && past && c.owedSells.has(owner)), SETTLEMENT_SELL_WAITS);
      requireThat(!(command.kind === 'claimCurve' && past), SETTLEMENT_CLAIM_WAITS);
    }
    if (command.kind === 'deployCurve') {
      requireThat(command.buy === 0n || command.buy >= MIN_FIRST_BUY, FIRST_BUY_TOO_SMALL);
      requireThat(!s.assets.has(assetId(owner, sequence)), 'asset already exists');
      requireThat(!s.symbols.has(command.symbol), 'symbol taken');
    } else {
      const a = s.assets.get(command.asset);
      requireThat(a && a.definition.policy === 'curve-v3', 'not a curve token');
      if (command.kind === 'sellCurve')
        requireThat(command.amount <= balanceOf(s, command.asset, owner), 'insufficient available tokens');
    }
    const fee = command.kind === 'deployCurve' ? qlyphsFee(command, undefined, basis) : 0n;
    return done(buildCall(genesis, owner, sequence, command, undefined, undefined, basis, curve), fee);
  }
  const t =
    command.kind === 'buy' || command.kind === 'cancel' ? s.tickets.get(command.ticket) : undefined;
  if (command.kind === 'buy')
    return done(
      NativeIndexer.fromCheckpoint(genesis, s, false, rules).prepareBuy(command.ticket, owner),
      qlyphsFee(command, t),
    );
  if (command.kind === 'mint' || command.kind === 'transfer' || command.kind === 'sell') {
    const p = command.kind === 'sell' ? command.offer : command;
    const a = s.assets.get(p.asset);
    requireThat(a, 'unknown asset');
    if (a.definition.policy === 'inscription') {
      requireThat(p.kind !== 'mint', 'inscriptions cannot be minted');
      requireThat(p.amount === 1n, 'inscription amount must be 1');
    }
    if (p.kind === 'mint')
      requireThat(
        progressiveProfile(a.definition.policy) === null &&
          (a.definition.policy === 'open' || a.creator === owner) &&
          p.amount <= a.definition.limit &&
          a.minted + p.amount <= a.definition.cap,
        'mint not permitted or cap/limit exceeded',
      );
    else requireThat(p.amount <= balanceOf(s, p.asset, owner), 'insufficient available tokens');
    if (p.kind === 'transfer') requireThat(p.to !== ZERO, 'zero recipient');
  }
  if (
    command.kind === 'deploy' ||
    command.kind === 'inscribe' ||
    command.kind === 'deployProgressive' ||
    command.kind === 'deployProgressiveV2'
  )
    requireThat(!s.assets.has(assetId(owner, sequence)), 'asset already exists');
  if (
    command.kind === 'deploy' ||
    command.kind === 'deployProgressive' ||
    command.kind === 'deployProgressiveV2'
  )
    requireThat(!s.symbols.has(command.symbol), 'symbol taken');
  if (command.kind === 'sell') {
    const p = command.offer,
      m = s.multisigs.get(command.multisig);
    requireThat(
      m &&
        m.threshold === 2 &&
        m.signers.length === 2 &&
        m.signers.includes(owner) &&
        m.signers.includes(p.buyer),
      'create a bilateral trading account first',
    );
    requireThat(
      p.buyer !== owner && p.buyer !== ZERO && p.payout === owner,
      'invalid counterparties',
    );
    requireThat(
      p.fee === saleFee(p.price) && p.feeTo === QLYPHS_FEE_ACCOUNT,
      'offer must commit the 1% Qlyphs sale fee',
    );
    requireThat(
      p.expiry >= s.height + 256 && p.expiry <= s.height + 100000,
      'expiry must leave time for finality',
    );
  }
  return done(
    buildCall(genesis, owner, sequence, command, t, undefined, basis),
    qlyphsFee(command, t, basis),
  );
}
/** The direct remark_with_event that carries a fee schedule operation, for a role account to sign. */
export function feeGovernanceCall(
  genesis: Id,
  owner: Id,
  sequence: bigint,
  op: FeeGovernanceOperation,
): Uint8Array {
  fromHex(owner, 32);
  requireThat(owner !== ZERO, 'zero account');
  requireThat(op.kind === 'feeRate' || op.kind === 'feeAdmin', 'not a fee schedule operation');
  return callBytes({
    kind: 'remark',
    event: true,
    payload: hex(encode({ genesis, sequence, op })),
  });
}
/** Runs the fee schedule checks of `op` as if it were included in the block after `s`, and returns
 * the call to sign. Throws the reducer's verdict. */
export function governancePreflight(
  s: State,
  genesis: Id,
  owner: Id,
  op: FeeGovernanceOperation,
  rules: Rules,
): Uint8Array {
  const h = s.height + 1;
  requireThat(rules.feeSchedule !== null && feeScheduleActive(rules, h), 'fee schedule not active');
  const fees = stepFees(s.fees, rules.feeSchedule, h);
  requireThat(fees, 'fee state missing');
  if (op.kind === 'feeRate') applyFeeRate(fees, rules.feeSchedule, owner, op, h, 0);
  else applyFeeAdmin(fees, rules.feeSchedule, owner, op, h);
  return feeGovernanceCall(genesis, owner, s.sequences.get(owner) ?? 0n, op);
}
const publicGrid = (g: Grid | null): PublicFeeGrid | null =>
  g && { id: g.id, rate: String(g.rate), effective: g.effective, height: g.height, index: g.index };
/** The fee schedule of a state, for display. Wallets price from attested state, never from this. */
export function feeScheduleView(s: State, rules: Rules, genesis: Id): PublicFeeSchedule {
  const f = s.fees;
  const at = (rate: bigint) => ({
    deploy: String(feeAt(FEE_TARGETS_CENTS.deploy, rate)),
    inscribe: String(feeAt(FEE_TARGETS_CENTS.inscribe, rate)),
  });
  const mode = f ? 'schedule' : feeMode(rules, genesis, s.height);
  // The curve's fixed fees, once active at the next block, price creations instead of the rate.
  const fixed = f ? curveFixedFee(rules.curveV3, 'deploy', s.height + 1) !== null : false;
  return {
    height: s.height,
    hash: s.hash,
    mode,
    from: rules.feeSchedule?.from ?? null,
    current: publicGrid(f?.current ?? null),
    previous: publicGrid(f?.previous ?? null),
    pending: publicGrid(f?.pending ?? null),
    frozen: f !== null && f.operator === null,
    fees: f && !fixed
      ? { ...at(f.current.rate), mint: String(MINT_FEE) }
      : mode === 'legacy' || fixed
        ? {
            deploy: String(legacyFeeAt('deploy', rules.curveV3, s.height + 1)),
            inscribe: String(legacyFeeAt('inscribe', rules.curveV3, s.height + 1)),
            mint: String(MINT_FEE),
          }
        : null,
    pendingFees: f?.pending && !fixed ? at(f.pending.rate) : null,
    ...(fixed ? { fixed: true as const } : {}),
  };
}
export const json = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
export function parseUnits(value: string, decimals: number): bigint {
  requireThat(Number.isInteger(decimals) && decimals >= 0 && decimals <= 18, 'invalid decimals');
  requireThat(/^(0|[1-9]\d*)(\.\d+)?$/.test(value), 'enter a plain decimal amount');
  const [whole = '', fraction = ''] = value.split('.');
  requireThat(fraction.length <= decimals, 'too many decimal places');
  const result = BigInt(whole + fraction.padEnd(decimals, '0'));
  requireThat(result > 0n && result <= MAX_U128, 'amount out of range');
  return result;
}
export function formatUnits(value: bigint, decimals: number): string {
  const s = value.toString().padStart(decimals + 1, '0');
  if (decimals === 0) return s;
  const f = s.slice(-decimals).replace(/0+$/, '');
  return s.slice(0, -decimals) + (f ? '.' + f : '');
}
