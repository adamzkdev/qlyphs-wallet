import {
  assetId,
  isMigrate,
  callBytes,
  decode,
  fromHex,
  hex,
  MAINNET,
  MAX_U64,
  parseCall,
  PROTOCOL_HEADER,
  QLYPHS_FEE_ACCOUNT,
  requireThat,
  ZERO,
} from './codec.ts';
import type { Call, Envelope, Id, Operation } from './codec.ts';
import {
  allowedFees,
  applyFeeAdmin,
  applyFeeRate,
  checkFeeRules,
  checkFeeState,
  feeMode,
  isFeeBearing,
  isRateDerived,
  legacyFeeAt,
  stepFees,
  symbolClass,
} from './fee-schedule.ts';
import type { FeeRules, FeeState } from './fee-schedule.ts';
import {
  mintTicket,
  PROGRESSIVE_MINT_LOTS,
  PROGRESSIVE_MINT_PROFILE,
  PROGRESSIVE_MINT_PROFILE_V2,
  progressiveMintQuote,
  readSettlement,
  settlementCall,
} from './progressive-mint.ts';
import type { Anchor, MintTicket, ProgressiveProfile } from './progressive-mint.ts';
import {
  applyCurveEvents,
  checkPoolSigners,
  trackAttempts,
  applyCurveOperation,
  assertCurveInvariants,
  checkCurveRules,
  CURVE_POLICY,
  isCurveOperation,
  NOT_REFUNDED,
  owedCounts,
  stepCurve,
} from './curve-v3-reducer.ts';
import type { CurveContext, CurvePool, CurveState } from './curve-v3-reducer.ts';
import { CURVE_V3, curveFixedFee } from './curve-v3.ts';
import type { CurveV3Rules } from './curve-v3.ts';
import { DraftFault, StateDraft } from './draft.ts';
import type { DraftState } from './draft.ts';
import { countHoldings, holdingsDelta, holdingsRefused, HOLDINGS_FULL, MIGRATION_HOLDINGS_LINE } from './holdings.ts';
import {
  applyMigrate,
  assertMigrationInvariants,
  assertMigrationStreams,
  checkMigrationRules,
  curveBootstrap,
  heldBy,
  isRetired,
  migrateRead,
  statusRefusal,
  stepMigration,
} from './migration.ts';
import type { MigrationRules, MigrationState } from './migration.ts';

export { MAINNET, PROTOCOL_VERSION, QLYPHS_FEE_ACCOUNT } from './codec.ts';
export const PROTOCOL_LABEL = 'QLYP-v1';
/** Revision of the installed replay rules. A durable index written under another revision (e.g.
 * an exploration build that interpreted the now-reserved tags 4..8) is re-derived from its
 * finalized blocks on open. Bump whenever the reducer's interpretation of existing blocks changes,
 * or the state it derives from them: a durable index stores that state whole. `balances-2` removes
 * zero balances from the state; verdicts and snapshots are unchanged. `lines-1` reads a chain whose
 * rules carry the curve under the ledger's admission lines from its first block, records only the
 * multisig shapes the protocol reads there, and lets empty void pools leave its curve state; a chain
 * without the curve reads exactly as before. `lines-2` adds, on such a chain only, the settlement
 * line and the void pool's refund cost (docs/native/PROGRESSIVE-MINT-V3.md sections 4.2 and 8.3) and
 * the derived counts of owed obligations the curve state keeps for them. `lines-3` adds, on such a
 * chain only, the excluded funding the curve state counts (section 4.2).
 *
 * Starting the curve on a ledger with history (CurveV3Rules.lines),
 * which also closes progressive lot issuance, does not bump it: a chain whose rules lack that mode
 * reads every block exactly as before, and an index that takes the mode on changes its stored curve
 * rules, which re-derives the whole index by itself. */
export const RULES_MARKER = 'QLYP-v1+inscriptions-2+fees-1b+balances-2+lines-3';

/* QLYP-v1 fees.
 * - DEPLOY (tags 0, 11, 12), INSCRIBE and MINT are valid only inside utility.batch_all(
 *   [system.remark_with_event(payload), balances.transfer_keep_alive(QLYPHS_FEE_ACCOUNT, fee)]),
 *   signed by the operation owner.
 * - MINT pays exactly MINT_FEE at every height, on every network.
 * - DEPLOY and INSCRIBE are rate-derived (fee-schedule.ts): a USD target converted at a rate the
 *   chain holds, which a fee operator posts and which applies only after a public delay. The fee
 *   paid must be the fee at the current rate, or at the previous one for `grace` blocks after a
 *   change. Without a schedule, and before its first block, every network reads the fixed legacy
 *   fees of QLYP-v1, mainnet included: pinning a schedule changes nothing below its `from`, and
 *   the legacy fee stays accepted for `grace` blocks from it, so an operation signed under the old
 *   rules and included after `from` is still read. A blocked symbol is never deployed under the
 *   schedule.
 * - FEE_RATE and FEE_ADMIN (tags 13, 14) govern the rate. Each is a direct remark_with_event of a
 *   role account and carries no fee.
 * - TRANSFER is free: a direct signed system.remark_with_event.
 * - Exchange fee, a general rule: ANY token-for-QTC exchange pays saleFee(price), 1% of the QTC
 *   price rounded up, to QLYPHS_FEE_ACCOUNT, committed in the signed operation and paid by the
 *   buyer next to the seller's price. Today that is OFFER (tag 3) and its purchase batch; a future
 *   open-offer/DEX operation inherits the same rule. Tags 4..8 are RESERVED for the planned
 *   launchpad/AMM (docs/native/LAUNCHPAD-AMM.md, not part of the protocol) and rejected.
 * - Plain QTC sends are not QLYP operations and carry no fee. */
/** Which rules a reducer applies. Always passed explicitly: never read from a checkpoint or a block. */
export interface Rules {
  /** First block whose tag-11 DEPLOYs (progressive-1000-v1) count, or null for never. */
  progressive: { from: number } | null;
  /** First block whose tag-12 DEPLOYs (progressive-1000-v2) count, or null for never. */
  progressiveV2: { from: number } | null;
  /** The fee schedule, or null: then no fee state, no tag 13 or 14, and the legacy fees on
   * every network. */
  feeSchedule: FeeRules | null;
  /** progressive-mint-v3 (tags 16 to 19), absent when off. Absent rather than null, so that the
   * rules of every network without it keep their canonical form and fingerprint. */
  curveV3?: CurveV3Rules;
  /** The token migration (migration.ts, tag 22), absent when off; only beside a curve on a ledger with
   * history. */
  migration?: MigrationRules;
}
/** QLYP-v1 before progressive mint and the fee schedule: tags 11 to 14 stay unknown operations. */
export const LEGACY_RULES: Rules = /* @__PURE__ */ Object.freeze({
  progressive: null,
  progressiveV2: null,
  feeSchedule: null,
});
const activation = (v: unknown, name: string): { from: number } | null => {
  if (v === null) return null;
  const p = v as Record<string, unknown> | undefined;
  requireThat(
    p !== null &&
      typeof p === 'object' &&
      Object.keys(p).length === 1 &&
      Number.isSafeInteger(p.from) &&
      (p.from as number) >= 1,
    `invalid ${name} activation`,
  );
  return { from: p.from as number };
};
/** A rules object exactly as the reducer accepts it: no missing or extra field, no default. */
export function checkRules(rules: unknown): Rules {
  requireThat(
    rules !== null && typeof rules === 'object' && !Array.isArray(rules),
    'rules required',
  );
  const r = rules as Record<string, unknown>;
  requireThat(
    Object.keys(r).length === 3 + ('curveV3' in r ? 1 : 0) + ('migration' in r ? 1 : 0) &&
      'progressive' in r &&
      'progressiveV2' in r &&
      'feeSchedule' in r,
    'invalid rules',
  );
  const out: Rules = {
    progressive: activation(r.progressive, 'progressive'),
    progressiveV2: activation(r.progressiveV2, 'progressive v2'),
    feeSchedule: r.feeSchedule === null ? null : checkFeeRules(r.feeSchedule),
  };
  if (r.curveV3 !== undefined && r.curveV3 !== null) out.curveV3 = checkCurveRules(r.curveV3);
  const c = out.curveV3;
  // A curve on a ledger with history runs beside progressive-1000-v2 and the fee schedule, both
  // active before it, and never beside progressive-1000-v1: one combination, reviewed as a whole.
  if (c?.lines === 'curve')
    requireThat(
      out.progressive === null &&
        out.progressiveV2 !== null &&
        out.progressiveV2.from < c.from &&
        out.feeSchedule !== null &&
        out.feeSchedule.from < c.from,
      'invalid curveV3 activation',
    );
  if ('migration' in r) out.migration = checkMigrationRules(r.migration, c);
  return out;
}
export const progressiveActive = (rules: Rules, height: number): boolean =>
  rules.progressive !== null && height >= rules.progressive.from;
export const progressiveV2Active = (rules: Rules, height: number): boolean =>
  rules.progressiveV2 !== null && height >= rules.progressiveV2.from;
export const feeScheduleActive = (rules: Rules, height: number): boolean =>
  rules.feeSchedule !== null && height >= rules.feeSchedule.from;
export const curveActive = (rules: Rules, height: number): boolean =>
  rules.curveV3 !== undefined && height >= rules.curveV3.from;
/** Whether the ledger's admission lines and the multisig filter apply at this height: on a chain whose
 * rules carry the curve, from the reader's activation, or from the curve's own `from` when it starts
 * on a ledger with history (CurveV3Rules.lines). */
export const linesActive = (rules: Rules, height: number): boolean =>
  rules.curveV3 !== undefined && (rules.curveV3.lines !== 'curve' || height >= rules.curveV3.from);
/** Whether progressive lot issuance is closed at this height: on a ledger with history, from the
 * curve's own `from`. From there a current right still
 * ends when it is used, but it mints nothing and no next right is anchored. */
export const lotsClosed = (rules: Rules, height: number): boolean =>
  rules.curveV3?.lines === 'curve' && height >= rules.curveV3.from;
/** The reason of every lot right used after issuance closed. */
export const LOTS_CLOSED = 'v2 minting closed';
/** Whether the holdings line (holdings.ts MIGRATION_HOLDINGS_LINE) applies at this height: on a ledger
 * with history, from the curve's `from`, with or without a migration, until the migration's closing
 * height, from which the listed assets are frozen. */
export const holdingsActive = (rules: Rules, height: number): boolean =>
  lotsClosed(rules, height) && !(rules.migration !== undefined && height >= rules.migration.close);
/** Which optional tags a block at this height reads: the options for `decode`. */
export const decodeOptions = (rules: Rules, height: number) => ({
  progressive: progressiveActive(rules, height),
  progressiveV2: progressiveV2Active(rules, height),
  feeSchedule: feeScheduleActive(rules, height),
  curve: curveActive(rules, height),
});
/** The reviewed mainnet activation of progressive-1000-v2: the first Quantus mainnet block whose
 * tag-12 DEPLOYs count. null keeps progressive mint off on mainnet, and no configuration can switch
 * it on: setting this value, with the mainnet witness policy that binds it, is the activation. The
 * Python verifier mirrors it (apps/native/verifier/replay.py). progressive-1000-v1 never runs on
 * mainnet. */
export const MAINNET_PROGRESSIVE_V2_FROM: number | null = 218_350;
/** The reviewed mainnet fee schedule. null until the activation release, which sets it with the
 * same `from` as MAINNET_PROGRESSIVE_V2_FROM and `legacyBefore` true: mainnet reads the legacy fees
 * up to `from` exactly as before, and for `grace` blocks after it. The Python verifier mirrors it. */
export const MAINNET_FEE_SCHEDULE: FeeRules | null = {
  from: 218_350,
  operator: '0x1581d983b4e5ea7cdc09e367934cb3ee26668a9812e93c0fb11c233108dae379',
  guardian: '0x58cefd2c30b74c033a3cbb09dbb956aecc55c236df5d5a8d0fdb7be0ec7f41f8',
  sentinel: '0xadadf0774413e40aa14f9b8474cfbb84e59c369cb5aaeb49cc328422b7560feb',
  // About 82 USD per QTC at the activation release (3 significant digits, as every rate).
  rate: '12200000000',
  delay: 7200,
  grace: 4608,
  guardianDelay: 50400,
  legacyBefore: true,
  resets: [],
};
/** The reviewed mainnet activation of progressive-mint-v3 on the same ledger: its height, signers, and the fields of a curve on a ledger with history. null
 * keeps the curve off on mainnet, and no configuration can switch it on: setting this value, with
 * the mainnet witness policy that binds it, is the activation. The Python verifier mirrors it. */
export const MAINNET_CURVE_V3: CurveV3Rules | null = {
  from: 312_600,
  operator: '0x5592750f369100c108d60cfcbf6a5dd004ab8659b49c4481c8a4aa9b12ad4653',
  witnesses: [
    '0x1080b4533587a31ccd717fc314dab34e97f0a2f76f48009b3b5a2351d6f42373',
    '0xfe3735d0b2a339355532427895b6fb9b26bc2ea978832374902f21c1f78e788a',
  ],
  lines: 'curve',
  exclusive: true,
  curveOffers: false,
  fees: {
    from: 312_600,
    deploy: '30000000000',
    inscribe: '30000000000',
  },
};
/** The reviewed mainnet token migration (migration.ts): its closing height, the listed assets and
 * their replacements. null keeps it off on mainnet, and no configuration can switch it on: setting
 * this value, with the mainnet witness policy that binds it, is its release. The Python verifier
 * mirrors it. */
export const MAINNET_MIGRATION: MigrationRules | null = {
  close: 312_900,
  retireNotBefore: 312_901,
  assets: [
    '0x030df993a4980b9f499c85259b06abb7c71969e0543cce86caeb43cadd74ea260000000000000000', // QDOG
    '0x19214825e6432e8aa37014b0b248a8ed4f962d394b40ad6ac2e04f8879ec0f0f0000000000000000', // QDAY
    '0x3b65763b2d60596fbffc3b7b87a8502a756cc39c0fe72b1f82a48b414ddf7d2f0000000000000000', // SCHRODINGER
    '0x4b7d5bd9a7e5f5c5656a05596967943db78cfb152840ee2f71f129e702e1585e0000000000000000', // XOLIM
    '0x50d5062974a6a29887ba83bc71e5fcec8c84f9c2562f917aa592a0fa48b848a80000000000000000', // T3M2
    '0x6224dd81e0fe4d8f1b206456c8246acf81aca45c6021731de43723ad1f8a44d90000000000000000', // QUCONUT
    '0x6aa1ad63b4d1d01c2bb9397d98f4f1534c51eb11a7fd449d9d87dc1bc84473560000000000000000', // QUANTUMDOG
    '0xb916c263250705d36ba6708d4d8b6bda5783d391b950742a1aed6d970625d1490100000000000000', // QITCOIN
    '0xc4f0a8998e4e0e0c3fced0442530e170c2f1b87a4aaf17a0158d98630eb3c0900200000000000000', // QUANTUSINU
    '0xd808985040a038770a627d212d92818bf6645f40770dc49ed65b213e81a4a19a0300000000000000', // GODZILLA
    '0xd808985040a038770a627d212d92818bf6645f40770dc49ed65b213e81a4a19a0400000000000000', // JOE
    '0xd808985040a038770a627d212d92818bf6645f40770dc49ed65b213e81a4a19a0700000000000000', // BLACKDRAGON
    '0xd808985040a038770a627d212d92818bf6645f40770dc49ed65b213e81a4a19a0900000000000000', // YACINE
    '0xd808985040a038770a627d212d92818bf6645f40770dc49ed65b213e81a4a19a0b00000000000000', // RAFFSTACK
    '0xdeb4fcf45a0687a59013c9ce8fcbe4e0dab4276e6f2969cc2996236a1f811a310100000000000000', // QCAT
    '0xef167d11cb3e4acfa62e11549e3b446157fa663f51587c4ef563a8efdab089a30000000000000000', // QUANTUMCAT
    '0xf42652b51016eca58cb6ab1de1eb04a62e6defe72fcd5a4368f04706d24c6b8a0000000000000000', // QPEPE
  ],
  replacements: [
    {
      // QDOG
      old: '0x030df993a4980b9f499c85259b06abb7c71969e0543cce86caeb43cadd74ea260000000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0x5e257898d4e8bf6fcbf8cf8fee2f6b536615876508ccccf9476e6153f54445e1',
      seed: '210000000000', // 0.21 QTC
      openAfter: 312_901,
    },
    {
      // QDAY
      old: '0x19214825e6432e8aa37014b0b248a8ed4f962d394b40ad6ac2e04f8879ec0f0f0000000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0xd72ae94ac0f6cdfa2fcc98cf1768e90946c11a3fdd18f0f46aef3378134a0726',
      seed: '3100000000000', // 3.1 QTC
      openAfter: 312_901,
    },
    {
      // SCHRODINGER
      old: '0x3b65763b2d60596fbffc3b7b87a8502a756cc39c0fe72b1f82a48b414ddf7d2f0000000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0xcf981d11967360486ff0a20d9da6a723c0b6bf2744827d90a46a11499b7c8bc6',
      seed: '2500000000000', // 2.5 QTC
      openAfter: 312_901,
    },
    {
      // XOLIM
      old: '0x4b7d5bd9a7e5f5c5656a05596967943db78cfb152840ee2f71f129e702e1585e0000000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0x33331d2e02ebd7e56a3830aeb4b39009da0e9f6669dbd833e02dc9ae21fefed4',
      seed: '40000000000', // 0.04 QTC
      openAfter: 312_901,
    },
    {
      // T3M2
      old: '0x50d5062974a6a29887ba83bc71e5fcec8c84f9c2562f917aa592a0fa48b848a80000000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0xc6ccdde369bd816ac070639e97b9b7282445e004ef77f55b656ad7cf0e270bb2',
      seed: '80000000000', // 0.08 QTC
      openAfter: 312_901,
    },
    {
      // QUCONUT
      old: '0x6224dd81e0fe4d8f1b206456c8246acf81aca45c6021731de43723ad1f8a44d90000000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0x23a4a41e2eb93125052bd4bc6fd8a17f29899012a6fa2f391fd08ae199e90561',
      seed: '2500000000000', // 2.5 QTC
      openAfter: 312_901,
    },
    {
      // QUANTUMDOG
      old: '0x6aa1ad63b4d1d01c2bb9397d98f4f1534c51eb11a7fd449d9d87dc1bc84473560000000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0x8cf8dc172ae0bded336073080a476a12f1dc4836cbb22fdc8c905a9564dd9688',
      seed: '60000000000', // 0.06 QTC
      openAfter: 312_901,
    },
    {
      // QITCOIN
      old: '0xb916c263250705d36ba6708d4d8b6bda5783d391b950742a1aed6d970625d1490100000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0x7b8317c2b537a8ad94c104caabc119133e055a79f5723e97a2c09579ef5c8acb',
      seed: '5900000000000', // 5.9 QTC
      openAfter: 312_901,
    },
    {
      // QUANTUSINU
      old: '0xc4f0a8998e4e0e0c3fced0442530e170c2f1b87a4aaf17a0158d98630eb3c0900200000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0x9b97d66460194e6013f4e53e7e52cc2577900240a5228b37b080257a143b2ea1',
      seed: '350000000000', // 0.35 QTC
      openAfter: 312_901,
    },
    {
      // GODZILLA
      old: '0xd808985040a038770a627d212d92818bf6645f40770dc49ed65b213e81a4a19a0300000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0x7b630616e4c98d413d7825d99e88f6706919e0541f2c6980b2fd3dffa1d14192',
      seed: '140000000000', // 0.14 QTC
      openAfter: 312_901,
    },
    {
      // JOE
      old: '0xd808985040a038770a627d212d92818bf6645f40770dc49ed65b213e81a4a19a0400000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0x02282c323177c532d1ed509c4eb3db5f54362d1ebd443d50a9556f1e4d51a876',
      seed: '220000000000', // 0.22 QTC
      openAfter: 312_901,
    },
    {
      // BLACKDRAGON
      old: '0xd808985040a038770a627d212d92818bf6645f40770dc49ed65b213e81a4a19a0700000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0x18a5e16148d60af48187dfd46a2f3e697db73830b973f0229720bef31b8b093d',
      seed: '180000000000', // 0.18 QTC
      openAfter: 312_901,
    },
    {
      // YACINE
      old: '0xd808985040a038770a627d212d92818bf6645f40770dc49ed65b213e81a4a19a0900000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0xc1086a6c094cc26ff29e772164ae71acfb51af73e8e20ac678c1fa471e219af9',
      seed: '2300000000000', // 2.3 QTC
      openAfter: 312_901,
    },
    {
      // RAFFSTACK
      old: '0xd808985040a038770a627d212d92818bf6645f40770dc49ed65b213e81a4a19a0b00000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0x9897ecee8b3e440033fa7a2c2bd8c985eeff3489ccfeb77a72c97fdd6541b135',
      seed: '40000000000', // 0.04 QTC
      openAfter: 312_901,
    },
    {
      // QCAT
      old: '0xdeb4fcf45a0687a59013c9ce8fcbe4e0dab4276e6f2969cc2996236a1f811a310100000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0x6338e4011b95ffc3fc815f65c7e25efb38ff27d46385b6b44da4ac66df1a8e91',
      seed: '7300000000000', // 7.3 QTC
      openAfter: 312_901,
    },
    {
      // QUANTUMCAT
      old: '0xef167d11cb3e4acfa62e11549e3b446157fa663f51587c4ef563a8efdab089a30000000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0x6ee635c27e5213a1fff51cd5b3be2ed816de15afba0acf90d240a9411212955c',
      seed: '7500000000000', // 7.5 QTC
      openAfter: 312_901,
    },
    {
      // QPEPE
      old: '0xf42652b51016eca58cb6ab1de1eb04a62e6defe72fcd5a4368f04706d24c6b8a0000000000000000',
      deployer: '0xb211c25038c965940fa56d5509a547052ce8c071655595e0a01c4ad260c3e91d',
      seedPayer: '0x4f9d038e0d70d61685481447345006dc373a01044244b325be64c36c79fd7660',
      seed: '2700000000000', // 2.7 QTC
      openAfter: 312_901,
    },
  ],
  excluded: [
    '0x1d4adab42933426ce0e93bf9b5003918e03f5bc11da8d3bac5a4d976ba8741ab',
    '0x42561bc62598b190b0b5c2e25a973716f55d22c3e2b0bc76c48af03d3a264f58', // reserve
    '0x6c041e37d616857e5b871cb7a239a5420d697bd5b0fa9f66f6739d1d90f31f1e',
  ],
  recovery: '0xf4028258a6b8cc8a00a5b7dac070d808dcbe3e963a50f9cce4d206badbe0261d',
};
/** The rules every mainnet reader runs: legacy until the reviewed activation, then
 * progressive-1000-v2 and the fee schedule from it, the curve from its own reviewed height, and the
 * migration from its closing height. The parameters exist only for tests of an activation. */
export const mainnetRules = (
  from: number | null = MAINNET_PROGRESSIVE_V2_FROM,
  fees: FeeRules | null = MAINNET_FEE_SCHEDULE,
  curve: CurveV3Rules | null = MAINNET_CURVE_V3,
  migration: MigrationRules | null = MAINNET_MIGRATION,
): Rules =>
  from === null && fees === null && curve === null && migration === null
    ? LEGACY_RULES
    : checkRules({
        progressive: null,
        progressiveV2: from === null ? null : { from },
        feeSchedule: fees,
        ...(curve === null ? {} : { curveV3: curve }),
        ...(migration === null ? {} : { migration }),
      });
/** JSON with sorted keys: rules hold only plain JSON values. */
const sortedJson = (v: unknown): string =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? '{' +
      Object.keys(v)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + sortedJson((v as Record<string, unknown>)[k]))
        .join(',') +
      '}'
    : Array.isArray(v)
      ? '[' + v.map(sortedJson).join(',') + ']'
      : JSON.stringify(v);
/** Whether `rules` are exactly the mainnet rules of the release: progressive v2 and the fee schedule
 * activated together, with the legacy reading kept below `from` and for `grace` blocks after it.
 * Anything else would read paid operations differently from the wallets and witnesses of the
 * release, or reject an operation signed under the old rules and included after `from`. */
function mainnetRulesMatch(
  rules: Rules,
  from: number | null,
  fees: FeeRules | null,
  curve: CurveV3Rules | null,
  migration: MigrationRules | null,
): boolean {
  if ((from === null) !== (fees === null)) return false;
  // The curve only on top of the reviewed lots and schedule, as a curve on a ledger with history.
  if (curve !== null && (fees === null || curve.lines !== 'curve')) return false;
  // The migration only beside that curve.
  if (migration !== null && curve === null) return false;
  let expected: Rules;
  try {
    expected = mainnetRules(from, fees, curve, migration);
  } catch {
    return false;
  }
  if (sortedJson(rules) !== sortedJson(expected)) return false;
  return fees === null || (fees.from === from && fees.legacyBefore);
}
/** Whether a mainnet reader that starts at `activationHeight` may run `rules`: the mainnet rules
 * of the release, activated after the block QLYP starts reading. */
export function mainnetRulesAllowed(
  rules: Rules,
  activationHeight: number,
  from: number | null = MAINNET_PROGRESSIVE_V2_FROM,
  fees: FeeRules | null = MAINNET_FEE_SCHEDULE,
  curve: CurveV3Rules | null = MAINNET_CURVE_V3,
  migration: MigrationRules | null = MAINNET_MIGRATION,
): boolean {
  return mainnetRulesMatch(rules, from, fees, curve, migration) && (from === null || from > activationHeight);
}
/** True once the mainnet activation is reviewed: both pins set, at the same height. Every mainnet
 * activation gate reads this rather than one pin alone. */
export const mainnetReviewed = (
  from: number | null = MAINNET_PROGRESSIVE_V2_FROM,
  fees: FeeRules | null = MAINNET_FEE_SCHEDULE,
): boolean => from !== null && fees !== null && fees.from === from;
/** 0.01 QTC (12 decimals): the fixed MINT fee, not rate-derived. */
export const MINT_FEE = 10_000_000_000n;
/** 1% of the QTC price of any token-for-QTC exchange. */
export const SALE_FEE_BPS = 100n;
/** Inscription numbers start at 1 and are never reused. */
export const FIRST_INSCRIPTION = 1;
/** ceil(price * SALE_FEE_BPS / 10000): at least 1 base unit for any positive price. */
export function saleFee(price: bigint): bigint {
  requireThat(typeof price === 'bigint' && price >= 0n, 'invalid price');
  return (price * SALE_FEE_BPS + 9999n) / 10000n;
}
/** The only valid runtime call for a fee-bearing operation (deploy/mint/inscribe). */
export function feeBatchCall(payload: string, fee: bigint): Call {
  return {
    kind: 'batch',
    calls: [
      { kind: 'remark', event: true, payload },
      { kind: 'pay', to: QLYPHS_FEE_ACCOUNT, amount: fee },
    ],
  };
}
/** The QLYP-v1 payload a call declares, by shape only (acceptance is decided by the indexer):
 * a direct remark_with_event, a multisig proposal of a plain remark, or any remark inside a batch
 * (so a misshapen fee batch is audited and rejected rather than silently ignored). */
export function declaredPayload(call: Call): string | undefined {
  let payload: string | undefined;
  if (call.kind === 'remark' && call.event) payload = call.payload;
  else if (call.kind === 'propose' && call.call.kind === 'remark' && !call.call.event)
    payload = call.call.payload;
  else if (call.kind === 'batch')
    payload = call.calls.find(
      (c): c is Extract<Call, { kind: 'remark' }> =>
        c.kind === 'remark' && c.payload.startsWith(PROTOCOL_HEADER),
    )?.payload;
  return payload?.startsWith(PROTOCOL_HEADER) ? payload : undefined;
}
export type NativeEvent =
  /* `creator` and `nonce` are optional only so that blocks archived before progressive mint still
   * replay; progressive rules refuse a multisig event without them. */
  | { kind: 'multisig'; id: Id; signers: Id[]; threshold: number; creator?: Id; nonce?: bigint }
  | { kind: 'created'; multisig: Id; proposal: number; proposer: Id }
  | { kind: 'approved'; multisig: Id; proposal: number; approver: Id }
  | { kind: 'closed'; multisig: Id; proposal: number }
  /* ProposalExecuted, next to its `closed`: whether the dispatched call succeeded. */
  | { kind: 'executed'; multisig: Id; proposal: number; ok: boolean }
  | { kind: 'paid'; from: Id; to: Id; amount: bigint }
  | { kind: 'remarked'; sender: Id }
  | { kind: 'batchCompleted' };
/** These are trusted-node execution receipts, NEVER requests supplied by a trader.
 * Adapter must correlate events to extrinsic index and preserve all lifecycle events,
 * including ones emitted by wrappers our protocol refuses to execute. */
export interface Receipt {
  index: number;
  hash: Id;
  signer: Id | null;
  callHex: string;
  success: boolean;
  events: NativeEvent[];
}
export interface Block {
  height: number;
  hash: Id;
  parent: Id;
  spec: number;
  txVersion: number;
  finalized: number;
  receipts: Receipt[];
}
/** A deployed asset's definition. An inscription is an asset with
 * { symbol: '', decimals: 0, cap: 1, limit: 0, policy: 'inscription' }. A progressive asset has
 * policy 'progressive' (progressive-1000-v1) or 'progressive-v2' (progressive-1000-v2) and
 * limit = cap / 1000, one lot. */
export type AssetDefinition = Omit<Extract<Operation, { kind: 'deploy' }>, 'policy'> & {
  policy: 'open' | 'issuer' | 'inscription' | 'progressive' | 'progressive-v2' | 'curve-v3';
};
/** The fixed asset definition of every inscription. */
export const INSCRIPTION_DEFINITION: AssetDefinition = {
  kind: 'deploy',
  symbol: '',
  decimals: 0,
  cap: 1n,
  limit: 0n,
  policy: 'inscription',
};
/** A Qlyph inscription (docs/native/INSCRIPTIONS.md §2). `id` is also its asset id. */
export interface Inscription {
  id: Id;
  /** Sequential number, from FIRST_INSCRIPTION, never reused. */
  number: number;
  creator: Id;
  contentType: string;
  /** Canonical lowercase hex ("0x..."), at least 1 byte. */
  content: string;
  height: number;
  index: number;
}
export interface Asset {
  creator: Id;
  definition: AssetDefinition;
  minted: bigint;
  /** Progressive assets only: where the right to mint the next lot was created, or null once all
   * 1,000 lots are minted or issuance closed. Absent from every other asset. */
  right?: Anchor | null;
  /** Progressive assets on a ledger whose lot issuance closed (lotsClosed): how the asset's last
   * right ended. Absent while the asset can still mint, and on every other asset. */
  closed?: LotClosure;
}
/** How the terminal right of a progressive asset ended once lot issuance closed: the right that was
 * current at the end of the block before the closure (its anchor and the lot it named), the native
 * multisig whose creation used it, and where. An exact paid purchase of that lot mints nothing; its
 * price, received by the fee account, is owed back to the payer, and the record keeps that debt. A
 * bare creation or any other use owes nothing. The asset definition binds the record to its genesis. */
export interface LotClosure {
  right: Anchor;
  lot: bigint;
  multisig: Id;
  height: number;
  hash: Id;
  index: number;
  refund: LotRefund | null;
}
/** The lot price owed back for an exact purchase included after lot issuance closed. It is settled
 * in tokens: `settled` once the replacement of its asset completed a distribution that allocates to
 * its payer (migration.ts), at most once; until then, and for an asset with no replacement, `pending`. */
export interface LotRefund {
  payer: Id;
  /** The QTC the fee account received in the purchase, and the amount owed back: the full lot price. */
  received: bigint;
  amount: bigint;
  status: 'pending' | 'settled';
}
export interface Ticket {
  key: string;
  multisig: Id;
  proposal: number;
  seller: Id;
  offer: Extract<Operation, { kind: 'offer' }>;
  callHex: string;
  createdHeight: number;
  status: 'locked' | 'settled' | 'released';
  settlement?: Id;
}
export interface State {
  height: number;
  hash: Id;
  finalized: number;
  sequences: Map<Id, bigint>;
  assets: Map<Id, Asset>;
  balances: Map<string, bigint>;
  multisigs: Map<Id, { signers: Id[]; threshold: number }>;
  tickets: Map<string, Ticket>;
  /** Unique token symbols (DEPLOY): symbol -> asset id. First valid claim wins. */
  symbols: Map<string, Id>;
  /** Qlyph inscriptions by id (= asset id). */
  inscriptions: Map<Id, Inscription>;
  /** Number of the next accepted inscription (starts at FIRST_INSCRIPTION). */
  nextInscription: number;
  /** The fee schedule state: null exactly while the schedule is not active. */
  fees: FeeState | null;
  /** progressive-mint-v3 state: present exactly while the curve is active. */
  curve?: CurveState;
  /** The token migration's state: present exactly from its closing height (migration.ts). */
  migration?: MigrationState;
  /** Recent verdicts, at most JOURNAL_LIMIT after each block (and the current block's in full).
   * Diagnostics, not consensus state: no snapshot or witness digest includes it. Entries are frozen
   * and shared between copies of the state, so copying a state never copies the journal's entries. */
  journal: JournalEntry[];
}
export interface JournalEntry {
  readonly height: number;
  readonly index: number;
  readonly verdict: string;
}
/** How many verdicts a state keeps after each block. The durable store keeps every verdict. */
export const JOURNAL_LIMIT = 10000;
/** The admission line of the ledger in records (docs/native/PROGRESSIVE-MINT-V3.md section 8.2).
 * On a chain whose rules carry progressive-mint-v3, a step of a receipt adds ledger records only
 * while the ledger holds fewer records than this and weighs less than LEDGER_WEIGHT_SOFT; past
 * either line, only exits and the settlement of existing offer tickets add any. Valid traffic then
 * on the curve's own chain never takes the ledger past 2 × LEDGER_SOFT + 7 records (90,007), under the 100,000 the Python
 * verifier and a snapshot hold. The Python verifier mirrors both lines
 * (apps/native/verifier/replay.py). A ledger with history also budgets its existing obligations,
 * remaining lots and fee roles. */
export const LEDGER_SOFT = 45_000;
/** The record line of a ledger with history, applied from
 * the curve's `from`. Lower than LEDGER_SOFT so that 2 × LEDGER_SOFT_HISTORY + 12 plus the one-time
 * MIGRATION_POTENTIAL_BUDGET stays under 90 % of the verifier's 100,000 records. The Python verifier
 * mirrors it. */
export const LEDGER_SOFT_HISTORY = 42_000;
/** The canonical bytes of the largest record of each ledger map in a snapshot, separator included,
 * with the curve line the record brings along: a curve asset's pool line (406 + 793 bytes, under an
 * inscription's 2,250-byte asset) and a curve holder's balance line (211 + 195). Under curve rules
 * a multisig is recorded only in a shape the protocol reads (protocolMultisig), at most 309 bytes.
 * The largest inscription has the shortest content type (3 characters), which leaves the most room
 * for content in the payload. A test builds the largest record of every kind, every content-type
 * length included, and holds it to its weight. */
export const LEDGER_WEIGHTS = Object.freeze({
  assets: 2_250,
  balances: 406,
  sequences: 110,
  multisigs: 309,
  tickets: 888,
  symbols: 119,
  inscriptions: 2_215,
});
/** The admission line of the ledger in bytes, against its weight (ledgerWeight), an upper bound of
 * the canonical bytes it takes in a snapshot. The record line alone would let 45,000 of the largest
 * records (inscriptions) weigh about 100 MB. Past this line the ledger grows only by exits and offer
 * settlements, so its weight stays under LEDGER_WEIGHT_SOFT + 406 × (LEDGER_SOFT + 3) + 5,090
 * bytes, about 51.8 MB on the curve's own chain (section 8.2). A ledger with history needs the
 * additional budgets of the state it already holds when the curve starts, and of the steps the line
 * exempts. */
export const LEDGER_WEIGHT_SOFT = 32 * 1024 * 1024;
/** The reason of every refusal by the admission line: `rejected: ledger full`, with `; refund owed`
 * when the refused operation's funding is owed back. */
export const LEDGER_FULL = 'ledger full';
/** The ledger's records as the Python verifier's record capacity counts them: assets, balances,
 * sequences, multisigs, tickets, symbols and inscriptions. A zero balance is never stored. */
export const ledgerRecords = (s: Readonly<State>): number =>
  s.assets.size +
  s.balances.size +
  s.sequences.size +
  s.multisigs.size +
  s.tickets.size +
  s.symbols.size +
  s.inscriptions.size;
/** The ledger's weight: each record counted at the canonical size of the largest record of its
 * kind (LEDGER_WEIGHTS), so never less than the bytes the ledger takes in a snapshot. */
export const ledgerWeight = (s: Readonly<State>): number =>
  s.assets.size * LEDGER_WEIGHTS.assets +
  s.balances.size * LEDGER_WEIGHTS.balances +
  s.sequences.size * LEDGER_WEIGHTS.sequences +
  s.multisigs.size * LEDGER_WEIGHTS.multisigs +
  s.tickets.size * LEDGER_WEIGHTS.tickets +
  s.symbols.size * LEDGER_WEIGHTS.symbols +
  s.inscriptions.size * LEDGER_WEIGHTS.inscriptions;
/** The two admission lines a reader applies on a chain whose rules carry the curve. */
export interface LedgerLines {
  records: number;
  weight: number;
}
export const LEDGER_LINES: Readonly<LedgerLines> = Object.freeze({
  records: LEDGER_SOFT,
  weight: LEDGER_WEIGHT_SOFT,
});
const HISTORY_LINES: Readonly<LedgerLines> = Object.freeze({
  records: LEDGER_SOFT_HISTORY,
  weight: LEDGER_WEIGHT_SOFT,
});
/** The admission lines a reader applies under `rules`: a ledger with history has its own record line. */
export const ledgerLines = (rules: Rules): Readonly<LedgerLines> =>
  rules.curveV3?.lines === 'curve' ? HISTORY_LINES : LEDGER_LINES;
/** What the admission lines are measured against: the ledger's records and its weight. */
export interface LedgerSize {
  records: number;
  weight: number;
}
/** The size of the ledger of `s`. A witness view carries it, computed by each engine from its own
 * state, so that a wallet checks the lines without the whole state. */
export const ledgerSize = (s: Readonly<State>): LedgerSize => ({
  records: ledgerRecords(s),
  weight: ledgerWeight(s),
});
/** Whether a ledger of `size` is within `margin` (a share of each line) of an admission line, or past
 * it: what a wallet checks on the size the witnesses attest before it signs an operation that a full
 * ledger would refuse. A refused token creation keeps its fee, and a refused buy waits for its
 * refund. The ledger can still fill between the attested block and inclusion, which the margin
 * absorbs for ordinary traffic only. */
export const ledgerNearLine = (
  size: Readonly<LedgerSize>,
  margin = 0.01,
  lines: Readonly<LedgerLines> = LEDGER_LINES,
): boolean => size.records >= lines.records * (1 - margin) || size.weight >= lines.weight * (1 - margin);
/** Whether a ledger of `records` records and `weight` weight is at an admission line. */
export const atLedgerLine = (
  records: number,
  weight: number,
  lines: Readonly<LedgerLines> = LEDGER_LINES,
): boolean => records >= lines.records || weight >= lines.weight;
/** Whether a native multisig has a shape the protocol reads: a 2-of-2 (an offer's bilateral
 * multisig) or a pool of `curve` (its three signers, threshold 2). Under curve rules no other
 * multisig is recorded, so that no ledger record is larger than the protocol needs (a multisig of
 * 100 signers would be a 7 KB record). */
export function protocolMultisig(
  m: { signers: readonly Id[]; threshold: number },
  curve: Pick<CurveV3Rules, 'operator' | 'witnesses'>,
): boolean {
  if (m.threshold !== 2) return false;
  if (m.signers.length === 2) return true;
  const pool = [curve.operator, ...curve.witnesses];
  return m.signers.length === 3 && pool.every((x) => m.signers.includes(x));
}
function journal(s: State, index: number, verdict: string): void {
  s.journal.push(Object.freeze({ height: s.height, index, verdict }));
}
/** A deep copy of a state, except the journal: its frozen entries are shared, the array is not. Keys
 * stay in the order of `s`, as a structured clone would keep them. */
export function copyState(s: State): State {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(s))
    out[key] = key === 'journal' ? (value as JournalEntry[]).slice() : structuredClone(value);
  return out as unknown as State;
}
/** How many entries the maps, journal and trade log of `s` hold: what a block state holds of its
 * own besides the records it shares (blockState), one entry per record. */
export function stateEntries(s: Readonly<State>): number {
  const c = s.curve;
  return (
    s.sequences.size +
    s.assets.size +
    s.balances.size +
    s.multisigs.size +
    s.tickets.size +
    s.symbols.size +
    s.inscriptions.size +
    s.journal.length +
    (c ? c.pools.size + c.byAddress.size + c.obligations.size + c.attempts.size + c.trades.length + c.owedSells.size : 0) +
    (s.migration ? s.migration.boots.size + s.migration.listed.size : 0)
  );
}
/** The state a block starts from: maps, journal and trade log of its own, every record shared with
 * `s`, keys in the order of `s`. No record of a stored state is ever changed in place: a receipt
 * changes copies (draft.ts), and the block start copies a ticket, attempt or obligation before it
 * changes it. So consecutive block states share every record a block did not touch, and keeping
 * the rollback window costs one set of map entries per block, not one copy of every record. */
function blockState(s: State): State {
  const out: State = {
    ...s,
    sequences: new Map(s.sequences),
    assets: new Map(s.assets),
    balances: new Map(s.balances),
    multisigs: new Map(s.multisigs),
    tickets: new Map(s.tickets),
    symbols: new Map(s.symbols),
    inscriptions: new Map(s.inscriptions),
    journal: s.journal.slice(),
  };
  const c = s.curve;
  if (c)
    out.curve = {
      ...c,
      pools: new Map(c.pools),
      byAddress: new Map(c.byAddress),
      obligations: new Map(c.obligations),
      attempts: new Map(c.attempts),
      trades: c.trades.slice(),
      owedSells: new Map(c.owedSells),
    };
  const m = s.migration;
  if (m) out.migration = { ...m, boots: new Map(m.boots) };
  return out;
}
export const ticketKey = (multisig: Id, proposal: number): string => `${multisig}:${proposal}`;
const balanceKey = (asset: Id, owner: Id) => `${asset}:${owner}`;
/** A missing balance is zero: the state never stores a zero balance. */
export const balanceOf = (s: State, asset: Id, owner: Id): bigint =>
  s.balances.get(balanceKey(asset, owner)) ?? 0n;
/** The only way this module writes a balance. A balance that reaches zero is removed rather than
 * kept: snapshots never listed zero balances, so every account that ever sold or sent everything
 * would otherwise stay in the state for good, and a state restored from a snapshot would differ
 * from the same state replayed. curve-v3-reducer.ts writes balances by the same rule. */
function change(s: State, asset: Id, owner: Id, amount: bigint): void {
  const n = balanceOf(s, asset, owner) + amount;
  requireThat(n >= 0n, 'insufficient available tokens');
  if (n === 0n) s.balances.delete(balanceKey(asset, owner));
  else s.balances.set(balanceKey(asset, owner), n);
}
function release(s: State, t: Ticket): void {
  if (t.status !== 'locked') return;
  change(s, t.offer.asset, t.seller, t.offer.amount);
  t.status = 'released';
}
/** The next lot of a progressive asset and the exact call that buys it. */
export interface ProgressiveLot {
  asset: Id;
  profile: ProgressiveProfile;
  /** Lot number, 1 to 1000. */
  lot: bigint;
  amount: bigint;
  fee: bigint;
  anchor: Anchor;
  ticket: MintTicket;
  call: Uint8Array;
}
/** The progressive profile of an asset's policy, or null for any other asset. */
export function progressiveProfile(policy: AssetDefinition['policy']): ProgressiveProfile | null {
  return policy === 'progressive'
    ? PROGRESSIVE_MINT_PROFILE
    : policy === 'progressive-v2'
      ? PROGRESSIVE_MINT_PROFILE_V2
      : null;
}
export function progressiveLot(s: State, genesis: Id, asset: Id): ProgressiveLot {
  const a = s.assets.get(asset);
  const profile = a ? progressiveProfile(a.definition.policy) : null;
  requireThat(a && profile, 'not a progressive asset');
  requireThat(a.closed === undefined, LOTS_CLOSED);
  const q = progressiveMintQuote(a.definition.cap, a.minted, profile);
  requireThat(q.nextFee !== null && a.right, 'all 1000 lots are minted');
  const ticket = mintTicket(genesis, asset, q.mintedLots, a.right, profile);
  return {
    asset,
    profile,
    lot: q.mintedLots + 1n,
    amount: q.lotSize,
    fee: q.nextFee,
    anchor: { ...a.right },
    ticket,
    call: settlementCall(ticket, QLYPHS_FEE_ACCOUNT, q.nextFee),
  };
}
/** The key of a 2-of-2 signer pair, in the pallet's sorted order whatever order it was given in. */
const pairKey = (signers: readonly Id[]): string => [...signers].sort().join(':');
/** The current rights by their ticket's signer pair, built once per block from the state before it.
 * A right created in a block is not in it: its ticket names the hash of the block that contains it.
 * A used right leaves it. Two current rights never share a pair: each names its own asset and
 * anchor block. */
function rightsByPair(s: State, genesis: Id): Map<string, Id> {
  const m = new Map<string, Id>();
  for (const [id, a] of s.assets) {
    const profile = progressiveProfile(a.definition.policy);
    if (profile && a.right) {
      const q = progressiveMintQuote(a.definition.cap, a.minted, profile);
      m.set(pairKey(mintTicket(genesis, id, q.mintedLots, a.right, profile).signers), id);
    }
  }
  return m;
}
/** The progressive asset whose current right this multisig creation uses, if any. */
function usedRight(
  s: State,
  genesis: Id,
  rights: Map<string, Id>,
  ev: Extract<NativeEvent, { kind: 'multisig' }>,
): ProgressiveLot | undefined {
  if (ev.threshold !== 2 || ev.signers.length !== 2) return undefined;
  const id = rights.get(pairKey(ev.signers));
  if (id === undefined) return undefined;
  requireThat(
    typeof ev.nonce === 'bigint' &&
      ev.nonce >= 0n &&
      ev.nonce < 1n << 64n &&
      typeof ev.creator === 'string',
    'multisig event lacks creator/nonce under progressive rules',
  );
  const lot = progressiveLot(s, genesis, id);
  // Same signers, another nonce: another multisig, not this right.
  return ev.nonce === lot.ticket.nonce ? lot : undefined;
}
/** Exactly one creation of the ticket by the signer, one payment of the lot fee from the signer to
 * Qlyphs and one batchCompleted, in that order. */
function settlementReceipt(r: Receipt, lot: ProgressiveLot): boolean {
  const relevant = r.events.filter(
    (e) => e.kind === 'multisig' || e.kind === 'paid' || e.kind === 'batchCompleted',
  );
  const [created, paid, done] = relevant;
  return (
    relevant.length === 3 &&
    created?.kind === 'multisig' &&
    created.creator === r.signer &&
    created.nonce === lot.ticket.nonce &&
    pairKey(created.signers) === pairKey(lot.ticket.signers) &&
    paid?.kind === 'paid' &&
    paid.from === r.signer &&
    paid.to === QLYPHS_FEE_ACCOUNT &&
    paid.amount === lot.fee &&
    done?.kind === 'batchCompleted'
  );
}
/** Every use of a current right ends it: the exact settlement mints the lot to its signer, any other
 * use (a bare creation, a wrapper, a wrong payment) mints nothing. The next right, if a lot remains,
 * is anchored at this extrinsic. While the ledger is at an admission line (`lines`, null on a chain
 * without the curve), a lot that would be its signer's first balance of the asset is not minted
 * either: the right is used all the same, so that the next lot's ticket never names a multisig that
 * already exists.
 *
 * Once lot issuance is closed (`closed`, lotsClosed), a use mints nothing and anchors no next right:
 * the asset keeps its supply and records how its terminal right ended. The exact settlement still
 * paid the fee account natively, so its price is recorded as owed back to its payer. A batch that
 * failed natively created no multisig, so it never reaches here and the right stays current. */
function useRights(
  s: State,
  r: Receipt,
  used: { lot: ProgressiveLot; multisig: Id }[],
  rights: Map<string, Id>,
  lines: LedgerLines | null,
  closed: boolean,
): void {
  for (const { lot, multisig } of used) {
    rights.delete(pairKey(lot.ticket.signers));
    const a = s.assets.get(lot.asset);
    requireThat(a && a.right, 'unknown progressive right');
    const canonical =
      r.success &&
      r.signer !== null &&
      r.signer !== ZERO &&
      r.signer !== QLYPHS_FEE_ACCOUNT &&
      used.length === 1 &&
      r.callHex === hex(lot.call) &&
      settlementReceipt(r, lot);
    if (closed) {
      a.right = null;
      a.closed = {
        right: { ...lot.anchor },
        lot: lot.lot,
        multisig,
        height: s.height,
        hash: s.hash,
        index: r.index,
        refund:
          canonical && r.signer !== null
            ? { payer: r.signer, received: lot.fee, amount: lot.fee, status: 'pending' }
            : null,
      };
      journal(s, r.index, `rejected: ${LOTS_CLOSED}; ${canonical ? 'lot price owed back' : 'no lot minted'}`);
      continue;
    }
    const full =
      canonical &&
      r.signer !== null &&
      lines !== null &&
      !s.balances.has(balanceKey(lot.asset, r.signer)) &&
      atLedgerLine(ledgerRecords(s), ledgerWeight(s), lines);
    if (canonical && !full && r.signer !== null) {
      a.minted += lot.amount;
      change(s, lot.asset, r.signer, lot.amount);
    }
    a.right =
      a.minted === a.definition.cap ? null : { height: s.height, hash: s.hash, index: r.index };
    journal(
      s,
      r.index,
      full
        ? `rejected: ${LEDGER_FULL}; no lot minted`
        : canonical
          ? 'accepted'
          : 'rejected: progressive mint right used without its exact settlement; no lot minted',
    );
  }
}
export function buyCall(t: Ticket): Call {
  const calls: Call[] = [
    {
      kind: 'approve',
      multisig: t.multisig,
      proposal: t.proposal,
      call: parseCall(fromHex(t.callHex)),
    },
    { kind: 'pay', to: t.offer.payout, amount: t.offer.price },
  ];
  if (t.offer.fee > 0n) calls.push({ kind: 'pay', to: t.offer.feeTo, amount: t.offer.fee });
  return { kind: 'batch', calls };
}
function isPurchase(r: Receipt, t: Ticket): boolean {
  if (!r.success || r.signer !== t.offer.buyer || r.callHex !== hex(callBytes(buyCall(t))))
    return false;
  if (r.events.filter((e) => e.kind === 'batchCompleted').length !== 1) return false;
  const approvals = r.events.filter((e) => e.kind === 'approved');
  if (approvals.length !== 1) return false;
  const payments = r.events.filter((e) => e.kind === 'paid');
  const expected = [{ to: t.offer.payout, amount: t.offer.price }];
  if (t.offer.fee > 0n) expected.push({ to: t.offer.feeTo, amount: t.offer.fee });
  return (
    payments.length === expected.length &&
    payments.every((p, i) => {
      const leg = expected[i];
      return (
        leg !== undefined && p.from === t.offer.buyer && p.to === leg.to && p.amount === leg.amount
      );
    })
  );
}
/** Exactly one remark by `from`, one payment from `from` to `to` of `amount`, one batchCompleted. */
function batchReceipt(r: Receipt, from: Id, to: Id, amount: bigint): boolean {
  const remarked = r.events.filter((x) => x.kind === 'remarked');
  const paid = r.events.filter((x) => x.kind === 'paid');
  const pay = paid[0];
  return (
    remarked.length === 1 &&
    remarked[0]?.sender === from &&
    paid.length === 1 &&
    pay !== undefined &&
    pay.from === from &&
    pay.to === to &&
    pay.amount === amount &&
    r.events.filter((x) => x.kind === 'batchCompleted').length === 1
  );
}
function applyOperation(
  s: State,
  genesis: Id,
  r: Receipt,
  e: Envelope,
  call: Call,
  rules: Rules = LEGACY_RULES,
): void {
  requireThat(r.signer !== null, 'unsigned protocol operation');
  const owner = r.signer;
  fromHex(owner, 32);
  requireThat(owner !== ZERO, 'zero sender');
  requireThat(e.genesis === genesis, 'wrong genesis');
  requireThat(
    e.sequence === (s.sequences.get(owner) ?? 0n) && e.sequence < MAX_U64,
    'wrong/exhausted sequence',
  );
  const p = e.op;
  const curve = rules.curveV3;
  requireThat(
    !(curve?.exclusive && s.height >= curve.from && (p.kind === 'deploy' || p.kind === 'deployProgressive' || p.kind === 'deployProgressiveV2')),
    'token creation moved to the curve',
  );
  if (p.kind === 'feeRate' || p.kind === 'feeAdmin') {
    // Tags 13 and 14 decode only while the schedule is active, so both are set here.
    requireThat(s.fees !== null && rules.feeSchedule !== null, 'fee schedule not active');
    s.fees =
      p.kind === 'feeRate'
        ? applyFeeRate(s.fees, rules.feeSchedule, owner, p, s.height, r.index)
        : applyFeeAdmin(s.fees, rules.feeSchedule, owner, p, s.height);
  } else if (p.kind === 'deployProgressive' || p.kind === 'deployProgressiveV2') {
    const v2 = p.kind === 'deployProgressiveV2';
    progressiveMintQuote(p.cap, 0n, v2 ? PROGRESSIVE_MINT_PROFILE_V2 : PROGRESSIVE_MINT_PROFILE);
    const id = assetId(owner, e.sequence);
    requireThat(!s.assets.has(id), 'asset already exists');
    requireThat(!s.symbols.has(p.symbol), 'symbol taken');
    s.symbols.set(p.symbol, id);
    s.assets.set(id, {
      creator: owner,
      definition: {
        kind: 'deploy',
        symbol: p.symbol,
        decimals: p.decimals,
        cap: p.cap,
        limit: p.cap / PROGRESSIVE_MINT_LOTS,
        policy: v2 ? 'progressive-v2' : 'progressive',
      },
      minted: 0n,
      // The first right is anchored at this DEPLOY; it can be used from the next block on.
      right: { height: s.height, hash: s.hash, index: r.index },
    });
  } else if (p.kind === 'deploy') {
    const id = assetId(owner, e.sequence);
    requireThat(!s.assets.has(id), 'asset already exists');
    requireThat(!s.symbols.has(p.symbol), 'symbol taken');
    s.symbols.set(p.symbol, id);
    s.assets.set(id, { creator: owner, definition: p, minted: 0n });
  } else if (p.kind === 'inscribe') {
    const id = assetId(owner, e.sequence);
    requireThat(!s.assets.has(id), 'asset already exists');
    const number = s.nextInscription;
    requireThat(Number.isSafeInteger(number) && number >= FIRST_INSCRIPTION, 'inscription counter');
    s.assets.set(id, { creator: owner, definition: { ...INSCRIPTION_DEFINITION }, minted: 1n });
    change(s, id, owner, 1n);
    s.inscriptions.set(id, {
      id,
      number,
      creator: owner,
      contentType: p.contentType,
      content: p.content,
      height: s.height,
      index: r.index,
    });
    s.nextInscription = number + 1;
  } else if (
    p.kind === 'deployCurve' ||
    p.kind === 'buyCurve' ||
    p.kind === 'sellCurve' ||
    p.kind === 'claimCurve'
  ) {
    throw new Error('curve operations are applied by the curve reducer');
  } else if (p.kind === 'migrateCommit' || p.kind === 'migrateAlloc' || p.kind === 'migrateRestart' || p.kind === 'migrateCorrect') {
    // Tag 22 decodes only from retirement, under rules that carry the migration beside the curve.
    requireThat(rules.migration && rules.curveV3, 'migration not active');
    applyMigrate(s, genesis, rules.curveV3, rules.migration, owner, p);
  } else {
    const a = s.assets.get(p.asset);
    requireThat(a, 'unknown asset');
    // A listed asset takes no MINT, TRANSFER or OFFER from its closing; a replacement none before it opens.
    const waits = statusRefusal(s, p.asset);
    requireThat(waits === null, waits ?? '');
    if (a.definition.policy === 'inscription') {
      requireThat(p.kind !== 'mint', 'inscriptions cannot be minted');
      requireThat(p.amount === 1n, 'inscription amount must be 1');
    }
    if (p.kind === 'mint') {
      requireThat(
        progressiveProfile(a.definition.policy) === null,
        'progressive assets mint one lot at a time through their native right',
      );
      requireThat(a.definition.policy !== CURVE_POLICY, 'curve assets are minted only by the curve');
      requireThat(a.definition.policy === 'open' || a.creator === owner, 'issuer only');
      requireThat(
        p.amount <= a.definition.limit && a.minted + p.amount <= a.definition.cap,
        'mint cap/limit',
      );
      a.minted += p.amount;
      change(s, p.asset, owner, p.amount);
    } else if (p.kind === 'transfer') {
      requireThat(p.to !== ZERO, 'zero recipient');
      change(s, p.asset, owner, -p.amount);
      change(s, p.asset, p.to, p.amount);
    } else {
      requireThat(call.kind === 'propose', 'offer requires direct proposal');
      requireThat(
        !(curve?.curveOffers === false && a.definition.policy === CURVE_POLICY),
        'offers are not available for curve tokens',
      );
      requireThat(
        call.expiry === p.expiry && p.expiry > s.height && p.expiry <= s.height + 100800,
        'invalid expiry',
      );
      requireThat(
        p.buyer !== owner && p.buyer !== ZERO && p.payout !== p.buyer && p.payout !== ZERO,
        'invalid counterparties',
      );
      requireThat(
        p.fee === saleFee(p.price) && p.feeTo === QLYPHS_FEE_ACCOUNT && p.feeTo !== p.buyer,
        'offer must commit the 1% Qlyphs sale fee',
      );
      const m = s.multisigs.get(call.multisig);
      requireThat(
        m &&
          m.threshold === 2 &&
          m.signers.length === 2 &&
          m.signers.includes(owner) &&
          m.signers.includes(p.buyer),
        'not exact bilateral multisig',
      );
      const created = r.events.filter((x) => x.kind === 'created');
      const ev = created[0];
      requireThat(created.length === 1 && ev, 'missing/ambiguous proposal event');
      requireThat(ev.multisig === call.multisig && ev.proposer === owner, 'wrong proposal origin');
      const key = ticketKey(call.multisig, ev.proposal);
      requireThat(!s.tickets.has(key), 'ticket reused');
      change(s, p.asset, owner, -p.amount);
      s.tickets.set(key, {
        key,
        multisig: call.multisig,
        proposal: ev.proposal,
        seller: owner,
        offer: p,
        callHex: hex(callBytes(call.call)),
        createdHeight: s.height,
        status: 'locked',
      });
    }
  }
  s.sequences.set(owner, e.sequence + 1n);
}
/** What a fee check reads besides the receipt: the network, the rules, the block height and the
 * fee state at the start of the receipt. */
interface FeeContext {
  genesis: Id;
  rules: Rules;
  height: number;
  fees: FeeState | null;
}
/** The fee rule of today: the exact fee batch, paying exactly `fee`. MINT reads it at every height,
 * and the rate-derived kinds wherever the legacy reading applies. */
function requireExactFee(
  r: Receipt,
  kind: Operation['kind'],
  call: Call,
  payload: string,
  fee: bigint,
): void {
  requireThat(
    call.kind === 'batch',
    `${kind === 'inscribe' ? kind : 'deploy/mint'} requires the Qlyphs fee batch`,
  );
  requireThat(
    hex(callBytes(call)) === hex(callBytes(feeBatchCall(payload, fee))),
    'fee batch must be exactly remark_with_event + transfer of the exact fee to Qlyphs',
  );
  requireThat(
    r.signer !== null && batchReceipt(r, r.signer, QLYPHS_FEE_ACCOUNT, fee),
    'fee batch receipt does not show the exact Qlyphs fee',
  );
}
/** The fees a rate-derived `op` may pay where the fee schedule reads it: the curve's fixed fee once
 * active at this height (CurveV3Rules.fees, on a ledger with history), else the schedule's. */
function scheduledFees(op: Operation, ctx: FeeContext, fees: FeeState, schedule: FeeRules): bigint[] {
  const fixed = curveFixedFee(ctx.rules.curveV3, op.kind === 'inscribe' ? 'inscribe' : 'deploy', ctx.height);
  return fixed !== null ? [fixed] : allowedFees(fees, schedule, op, ctx.height);
}
/** Whether `fee` is the DEPLOY fee of `op` at this height: the legacy fee, or one the fee schedule
 * allows for an allowed symbol. The v3 deploy carries its fee in a longer batch, so it is checked
 * here rather than through requireContext. */
function deployFeeOk(op: Operation, fee: bigint, ctx: FeeContext): boolean {
  const mode =
    ctx.rules.feeSchedule === null ? 'legacy' : feeMode(ctx.rules, ctx.genesis, ctx.height);
  if (mode === 'legacy') return fee === legacyFeeAt(op.kind, ctx.rules.curveV3, ctx.height);
  if (mode !== 'schedule' || ctx.rules.feeSchedule === null || ctx.fees === null) return false;
  if ('symbol' in op && symbolClass(op.symbol) !== 'allowed') return false;
  return scheduledFees(op, ctx, ctx.fees, ctx.rules.feeSchedule).includes(fee);
}
/** Binds every operation kind to exactly one call context. Throws (=> rejected verdict). */
function requireContext(
  r: Receipt,
  e: Envelope,
  call: Call,
  payload: string,
  ctx: FeeContext,
): void {
  const owner = r.signer;
  const op = e.op;
  const kind = op.kind;
  if (kind === 'mint') requireExactFee(r, kind, call, payload, MINT_FEE);
  else if (isRateDerived(kind)) {
    // No schedule is today's reading on every network: the legacy fees.
    const mode =
      ctx.rules.feeSchedule === null ? 'legacy' : feeMode(ctx.rules, ctx.genesis, ctx.height);
    if (mode === 'legacy') return requireExactFee(r, kind, call, payload, legacyFeeAt(kind, ctx.rules.curveV3, ctx.height));
    requireThat(
      call.kind === 'batch',
      `${kind === 'inscribe' ? kind : 'deploy/mint'} requires the Qlyphs fee batch`,
    );
    // The amount is whatever the transfer leg pays; the rest of the batch is fixed byte for byte.
    const leg = call.calls[1];
    requireThat(
      call.calls.length === 2 &&
        leg?.kind === 'pay' &&
        hex(callBytes(call)) === hex(callBytes(feeBatchCall(payload, leg.amount))),
      'fee batch must be exactly remark_with_event + transfer to Qlyphs',
    );
    const amount = leg.amount;
    const schedule = ctx.rules.feeSchedule;
    requireThat(
      mode === 'schedule' && schedule !== null && ctx.fees !== null,
      'fee schedule not active',
    );
    if (
      op.kind === 'deploy' ||
      op.kind === 'deployProgressive' ||
      op.kind === 'deployProgressiveV2'
    )
      requireThat(symbolClass(op.symbol) === 'allowed', 'symbol blocked');
    // No fee check reads a role: a role set between signing and inclusion cannot cost a user a fee.
    requireThat(
      scheduledFees(op, ctx, ctx.fees, schedule).includes(amount),
      'fee does not match the fee schedule',
    );
    requireThat(
      owner !== null && batchReceipt(r, owner, QLYPHS_FEE_ACCOUNT, amount),
      'fee batch receipt does not show the paid Qlyphs fee',
    );
  } else if (kind === 'feeRate' || kind === 'feeAdmin') {
    // The native extrinsic signature is the governance signature: only a direct call has one signer.
    const remarked = r.events.filter((x) => x.kind === 'remarked');
    requireThat(
      call.kind === 'remark' &&
        call.event &&
        remarked.length === 1 &&
        remarked[0]?.sender === owner,
      'fee schedule requires a direct remark_with_event',
    );
  } else if (isMigrate(kind)) {
    // Like a fee role's operation: the native signature is the seed payer's, so only a direct call.
    requireThat(
      call.kind === 'remark' && call.event && r.events.some((x) => x.kind === 'remarked' && x.sender === owner),
      'migrate requires a direct remark_with_event',
    );
  } else if (kind === 'transfer') {
    requireThat(
      call.kind === 'remark' && call.event,
      'transfer requires a direct remark_with_event',
    );
    requireThat(
      r.events.some((x) => x.kind === 'remarked' && x.sender === owner),
      'missing remark event',
    );
  } else {
    requireThat(call.kind === 'propose', 'offer requires direct proposal');
  }
}
/** The rejection verdict for a failed signed extrinsic that declares a fee-bearing operation. */
function failedFeeOperation(
  r: Receipt,
  options: ReturnType<typeof decodeOptions>,
): string | undefined {
  try {
    const call = parseCall(fromHex(r.callHex));
    const payload = declaredPayload(call);
    if (payload === undefined) return undefined;
    const kind = decode(fromHex(payload), options).op.kind;
    if (!isFeeBearing(kind) && kind !== 'buyCurve') return undefined;
    return call.kind === 'batch' ? 'rejected: fee batch failed' : 'rejected: extrinsic failed';
  } catch {
    return undefined; // outside the call grammar or not a decodable QLYP-v1 payload
  }
}
/** Whether a rejected operation still cost its signer the Qlyphs fee: the extrinsic succeeded
 * natively, it declares a fee-bearing operation, and it paid Qlyphs. Derived from the journal and
 * the receipt; not part of the state. */
export function feeKept(r: Receipt, verdict: string | null, rules: Rules, height: number): boolean {
  if (verdict === null || !verdict.startsWith('rejected: ') || !r.success || r.signer === null)
    return false;
  try {
    const payload = declaredPayload(parseCall(fromHex(r.callHex)));
    if (payload === undefined) return false;
    if (!isFeeBearing(decode(fromHex(payload), decodeOptions(rules, height)).op.kind)) return false;
  } catch {
    return false;
  }
  return r.events.some(
    (e) => e.kind === 'paid' && e.from === r.signer && e.to === QLYPHS_FEE_ACCOUNT,
  );
}
/** The verdict of an operation that threw: a rejection, unless a draft reported a reducer defect,
 * which refuses the block instead. */
function rejection(error: unknown): string {
  if (error instanceof DraftFault) throw error;
  return `rejected: ${error instanceof Error ? error.message : 'invalid'}`;
}
/** Whether a curve verdict keeps its operation's draft: an acceptance, or a rejection that recorded a
 * refund or excluded funding (section 4.2). Any other rejection changes nothing. */
const keepsCurveDraft = (verdict: string): boolean =>
  verdict === 'accepted' || verdict.startsWith('accepted;') || verdict.endsWith('refund owed') || verdict.endsWith(NOT_REFUNDED);
/** A record's content, bigints included, for comparing a draft's copy with its base. */
const recordText = (v: unknown): string => JSON.stringify(v, (_, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x)) ?? 'undefined';
/** The QTC a curve operation sends its pool, read from its call apart from the reducer: the transfer
 * leg after a BUY's remark, or after a DEPLOY's fee leg (none without a first buy). */
function fundingOf(call: Call, kind: Operation['kind']): bigint {
  const leg = call.kind === 'batch' ? call.calls[kind === 'buyCurve' ? 1 : kind === 'deployCurve' ? 2 : -1] : undefined;
  return leg?.kind === 'pay' ? leg.amount : 0n;
}
/** What of a pool funding could move, all of it but its identity and whether it is live. */
const poolFunds = (p: CurvePool | undefined): string =>
  recordText(p ? [p.sold, p.backing, p.cash, p.lost, p.owed, p.fees, p.claims, p.halted, p.volume, p.trades, p.intake ?? 0n] : [0n, 0n, 0n, 0n, 0n, [0n, 0n, 0n], [null, null, null], false, 0n, 0, 0n]);
/** Whether the draft `op` of an operation whose funding was not refunded changed nothing that funding
 * could reach, and added exactly `funding` to the excluded funding bucket (a transfer of nothing adds
 * nothing): no balance, multisig, ticket or inscription, no pool's cash, backing, debts or accruals, no
 * obligation, attempt, owed sell or trade (section 4.2). Excluded funding never becomes anything else.
 * `created` is the asset a DEPLOY accepted while it refused its first buy, by `signer`: its asset,
 * symbol and sequence records are the creation's own, and its pool may only become live, whether the
 * state held that pool before (funding sent to the asset's address first) or not. Any other operation
 * changes no record at all. */
function excludedOnly(op: DraftState, base: DraftState, funding: bigint, created: Id | null, signer: Id): boolean {
  const same = (before: unknown, after: unknown): boolean => before === after || recordText(before) === recordText(after);
  const unchanged = (m: { changes(): Iterable<[string, unknown, unknown]> }, allowed: (key: string, before: unknown, after: unknown) => boolean = () => false): boolean => {
    for (const [key, before, after] of m.changes()) if (!same(before, after) && !allowed(key, before, after)) return false;
    return true;
  };
  const c = op.curve,
    b = base.curve;
  if (c === undefined || b === undefined) return false;
  const creation = created !== null;
  return (
    unchanged(op.sequences, (key) => creation && key === signer) &&
    unchanged(op.assets, (key, before) => creation && key === created && before === undefined) &&
    unchanged(op.symbols, (_, before, after) => creation && before === undefined && after === created) &&
    [op.balances, op.multisigs, op.tickets, op.inscriptions].every((m) => unchanged(m)) &&
    unchanged(c.pools, (key, before, after) => {
      const was = before as CurvePool | undefined,
        now = after as CurvePool | undefined;
      return (
        creation &&
        key === created &&
        now !== undefined &&
        now.live &&
        poolFunds(was) === poolFunds(now) &&
        (was === undefined || (was.asset === now.asset && was.address === now.address && was.nonce === now.nonce))
      );
    }) &&
    unchanged(c.byAddress, (key, before, after) => creation && before === undefined && after === created && c.pools.peek(created)?.address === key) &&
    [c.obligations, c.attempts, c.owedSells].every((m) => unchanged(m)) &&
    op.nextInscription === base.nextInscription &&
    op.fees === base.fees &&
    op.journal.length === 0 &&
    c.trades.length === 0 &&
    c.owedCount === b.owedCount &&
    c.excluded === b.excluded + funding &&
    c.intake === b.intake
  );
}
/** Refuses the block when an operation whose funding became excluded funding (its verdict ends `not
 * refunded`) changed anything that funding could reach, or added another amount to the bucket: a
 * defect of the reducer, never a verdict. Such a verdict is a rejection of a BUY or a DEPLOY, or the
 * acceptance of a DEPLOY that refused its first buy. */
function checkExcluded(verdict: string, op: DraftState, base: DraftState, r: Receipt, e: Envelope, call: Call): void {
  if (!verdict.endsWith(NOT_REFUNDED)) return;
  const creation = e.op.kind === 'deployCurve' && verdict.startsWith('accepted; creator buy rejected: ');
  const ok =
    r.signer !== null &&
    (verdict.startsWith('rejected: ') || creation) &&
    excludedOnly(op, base, fundingOf(call, e.op.kind), creation ? assetId(r.signer, e.sequence) : null, r.signer);
  if (!ok) throw new DraftFault('excluded funding changed more than its bucket');
}
/** Whether an operation's draft adds a ledger record: a key its base does not hold, in any of the
 * ledger's maps. `sequence` names the one owner whose new sequence record is allowed, or null, and
 * `balance` the one balance key whose new record is allowed, or null. */
function addsRecord(d: DraftState, sequence: Id | null, balance: string | null = null): boolean {
  const added = <V>(changes: Iterable<[string, V | undefined, V | undefined]>, allowed: string | null) => {
    for (const [key, before, after] of changes)
      if (before === undefined && after !== undefined && key !== allowed) return true;
    return false;
  };
  return (
    added(d.sequences.changes(), sequence) ||
    added(d.assets.changes(), null) ||
    added(d.balances.changes(), balance) ||
    added(d.multisigs.changes(), null) ||
    added(d.tickets.changes(), null) ||
    added(d.symbols.changes(), null) ||
    added(d.inscriptions.changes(), null)
  );
}
/** Applies one receipt to `s`, the block's own working state (never a state another reader holds).
 * The whole receipt is applied to a draft, and the operation it declares to a draft of that draft:
 * the operation's draft is committed only when its verdict keeps it, so a rejection leaves exactly
 * what the receipt's native lifecycle facts change. The receipt's draft is then checked against the
 * invariants it can affect and committed. Neither step copies anything the receipt does not touch.
 *
 * On a chain whose rules carry the curve, `lines` are the ledger's admission lines (section 8.2),
 * applied from the reader's activation on, before the curve's own `from` included: a multisig
 * creation, the operation and a progressive lot each add records only while the ledger, counted at
 * that step, is under both lines. Past either, an operation that would add one is refused (a curve
 * SELL or CLAIM, or a TRANSFER, may still add its signer's sequence record), and a curve BUY or
 * DEPLOY refused this way records the refund of its funding. Offer settlements and releases are
 * never refused. Under curve rules a multisig is recorded only in a shape the protocol reads. */
function applyReceipt(
  s: State,
  genesis: Id,
  r: Receipt,
  rules: Rules,
  rights: Map<string, Id> | null,
  lines: Readonly<LedgerLines>,
  owedSoft: number,
  holdings: { count: number; line: number } | null,
): void {
  const receipt = new StateDraft(s);
  const d = receipt.state;
  const tags = { ...decodeOptions(rules, d.height), migration: migrateRead(d) };
  const progressive = tags.progressive || tags.progressiveV2;
  // Without the curve there is no line, and every receipt is read exactly as before it existed.
  // With it, the line holds from the empty ledger of the reader's activation, so that the bound of
  // section 8.2 needs nothing from the history before the curve's own activation; on a ledger with
  // history (curve.lines), from the curve's own `from`, so that every earlier block reads as before.
  const curve = rules.curveV3;
  const gated = linesActive(rules, d.height);
  const limit = gated ? lines : null;
  // On a ledger with history, steps that preserve what it already offered are never refused by the
  // line: a fee role's operation and a TRANSFER that
  // empties its sender's balance into an account that already signed. Lot settlements never meet the
  // line there: the line starts where lot issuance closes, and a closed right mints nothing.
  const history = curve?.lines === 'curve';
  // The ledger's records and weight before this receipt, plus the multisigs it records below.
  let records = limit ? ledgerRecords(s) : 0;
  let weight = limit ? ledgerWeight(s) : 0;
  // Multisig creations the full ledger did not record, and those of a shape the protocol never
  // reads: still checked for duplicates in this receipt.
  const unrecorded = new Set<Id>();
  const ignored = new Set<Id>();
  const used: { lot: ProgressiveLot; multisig: Id }[] = [];
  // Lifecycle events are authoritative even for calls outside our operation grammar.
  for (const ev of r.events) {
    if (ev.kind === 'multisig') {
      // A progressive ticket is tracked by its asset's right, not kept as a multisig.
      const lot = rights ? usedRight(d, genesis, rights, ev) : undefined;
      if (lot) {
        // Checked like any multisig id: a closed right keeps it in its asset's record.
        fromHex(ev.id, 32);
        requireThat(
          !used.some((u) => u.lot.asset === lot.asset),
          'duplicate right use in trusted input',
        );
        used.push({ lot, multisig: ev.id });
        continue;
      }
      requireThat(
        !d.multisigs.has(ev.id) && !unrecorded.has(ev.id) && !ignored.has(ev.id),
        'duplicate multisig in trusted input',
      );
      fromHex(ev.id, 32);
      for (const x of ev.signers) fromHex(x, 32);
      if (curve && gated && !protocolMultisig(ev, curve)) {
        ignored.add(ev.id);
        continue;
      }
      if (limit && atLedgerLine(records, weight, limit)) {
        unrecorded.add(ev.id);
        continue;
      }
      d.multisigs.set(ev.id, { signers: [...ev.signers], threshold: ev.threshold });
      records++;
      weight += LEDGER_WEIGHTS.multisigs;
    }
  }
  // The operation may add records only if the ledger, with this receipt's multisigs, is under both
  // lines.
  const full = limit !== null && atLedgerLine(records, weight, limit);
  if (r.success && r.signer !== null) {
    // Unknown runtime calls are ordinary chain traffic, not automatically token operations.
    let call: Call | undefined;
    try {
      call = parseCall(fromHex(r.callHex));
    } catch {
      /* outside the supported call grammar */
    }
    const payload = call && declaredPayload(call);
    let envelope: Envelope | undefined;
    try {
      if (payload !== undefined) envelope = decode(fromHex(payload), tags);
    } catch {
      /* rejected below by the general path */
    }
    if (payload !== undefined && call && envelope && rules.curveV3 && isCurveOperation(envelope.op.kind)) {
      const op = new StateDraft(d);
      const ctx: CurveContext = { genesis, rules: rules.curveV3, owedSoft, deployFeeOk: (o: Operation, fee: bigint) => deployFeeOk(o, fee, { genesis, rules, height: d.height, fees: d.fees }) };
      // The migration's reserved symbols and replacement bootstraps, bound to the draft it judges.
      const migration = rules.migration;
      const bootstrap = (x: DraftState) => (migration && x.migration ? curveBootstrap(x, migration) : undefined);
      const boot = bootstrap(op.state);
      // An exit: a SELL or a CLAIM may add its signer's sequence record past the line.
      const exit = envelope.op.kind === 'sellCurve' || envelope.op.kind === 'claimCurve' ? r.signer : null;
      let verdict: string;
      try {
        verdict = applyCurveOperation(op.state, r, envelope, call, payload, boot ? { ...ctx, bootstrap: boot } : ctx);
        // A replacement's setup step (its claim of the reserved symbol, its seed) is never refused by
        // the line: its potential is charged to the migration budget at retirement.
        if (keepsCurveDraft(verdict) && full && !boot?.setup && addsRecord(op.state, exit)) {
          // Refused by the line: judged again as a rejection for that reason, which records the
          // refund of a BUY's or a DEPLOY's funding as any other rejection does.
          const refused = new StateDraft(d);
          const again = bootstrap(refused.state);
          verdict = applyCurveOperation(refused.state, r, envelope, call, payload, { ...ctx, ...(again ? { bootstrap: again } : {}), refuse: LEDGER_FULL });
          if (keepsCurveDraft(verdict)) {
            checkExcluded(verdict, refused.state, d, r, envelope, call);
            refused.commit();
          }
        } else if (keepsCurveDraft(verdict)) {
          checkExcluded(verdict, op.state, d, r, envelope, call);
          op.commit();
        }
      } catch (error) {
        verdict = rejection(error);
      }
      journal(d, r.index, verdict);
    } else if (payload !== undefined && call) {
      const op = new StateDraft(d);
      let verdict = 'accepted';
      try {
        const envelope = decode(fromHex(payload), tags);
        requireContext(r, envelope, call, payload, {
          genesis,
          rules,
          height: d.height,
          fees: d.fees,
        });
        applyOperation(op.state, genesis, r, envelope, call, rules);
        // Refused by the line as a whole: it changes nothing, as any rejection. A TRANSFER is an
        // exit like a curve SELL: it debits a balance of its signer, who therefore holds one, so it
        // may add the signer's sequence record (section 8.2), never a recipient's balance. On a ledger
        // with history a fee role's operation may add its sequence record too, and a TRANSFER that
        // empties its sender's balance may add its recipient's, when the recipient already has a
        // sequence record: balances are then exchanged one for one, and no account that never signed
        // becomes a holder, which would let it add a sequence record later.
        const o = envelope.op;
        const exit = o.kind === 'transfer' || (history && (o.kind === 'feeRate' || o.kind === 'feeAdmin')) ? r.signer : null;
        const handover =
          history && o.kind === 'transfer' && !op.state.balances.has(balanceKey(o.asset, r.signer)) && d.sequences.has(o.to)
            ? balanceKey(o.asset, o.to)
            : null;
        // A new fee role without a sequence is a future exempt record. At a line, rotations may
        // reuse an existing sequence or an already active/pending role, but cannot create that
        // obligation repeatedly. Freeze, cancel and aborting a guardian rotation remain exits.
        const newFeeRole = history && o.kind === 'feeAdmin' && 'account' in o &&
          !d.sequences.has(o.account) &&
          ![d.fees?.operator, d.fees?.guardian, d.fees?.sentinel,
            d.fees?.pendingOperator?.account, d.fees?.pendingGuardian?.account].includes(o.account);
        // MIGRATE is never refused by the line: what it adds is charged to the migration budget.
        const migrate = isMigrate(o.kind);
        if (full && !migrate && (newFeeRole || addsRecord(op.state, exit, handover))) verdict = `rejected: ${LEDGER_FULL}`;
        // From the curve's activation on a ledger with history, holdings of fungible pre-curve assets
        // grow only under their own line, judged on the operation's whole outcome (holdings.ts).
        else if (holdings !== null && holdingsRefused(holdings.count, holdingsDelta(op.state), holdings.line))
          verdict = `rejected: ${HOLDINGS_FULL}`;
        else op.commit();
      } catch (error) {
        verdict = rejection(error);
      }
      journal(d, r.index, verdict);
    }
  } else if (r.signer !== null) {
    // A deploy/mint whose extrinsic failed (e.g. the Qlyphs fee leg of batch_all could not be paid,
    // reverting the whole batch) is recorded as rejected: no state effect, no sequence advance.
    // Other failed extrinsics stay ordinary chain traffic without a QLYP verdict.
    const verdict = failedFeeOperation(r, tags);
    if (verdict !== undefined) journal(d, r.index, verdict);
  }
  if (d.curve && rules.curveV3) applyCurveEvents(d, r, rules.curveV3, genesis);
  if (used.length > 0 && rights)
    useRights(d, r, used, rights, history ? null : limit, lotsClosed(rules, d.height));
  else if (progressive && r.signer !== null && readSettlement(r.callHex)?.to === QLYPHS_FEE_ACCOUNT)
    // The settlement shape without a current right: say what happened to the payment.
    journal(
      d,
      r.index,
      r.success
        ? 'rejected: not the current progressive mint right; no lot minted'
        : 'rejected: progressive mint failed natively; no Qlyphs fee was paid',
    );
  for (const ev of r.events) {
    if (ev.kind !== 'approved' && ev.kind !== 'closed') continue;
    const t = d.tickets.get(ticketKey(ev.multisig, ev.proposal));
    if (!t || t.status !== 'locked') continue;
    if (ev.kind === 'closed') {
      release(d, t);
      continue;
    }
    if (ev.approver !== t.offer.buyer) continue;
    if (isPurchase(r, t)) {
      change(d, t.offer.asset, t.offer.buyer, t.offer.amount);
      t.status = 'settled';
      t.settlement = r.hash;
    } else release(d, t); // Standalone/noncanonical first approval consumes the native ticket.
  }
  // Last, so that a receipt's own verdict, if it has one, stays its first.
  if (unrecorded.size > 0) journal(d, r.index, `rejected: ${LEDGER_FULL}`);
  // The block's holdings count follows every receipt: its operation, and the settlements and releases
  // of offers, which never raise it (one locked offer ends, at most one balance appears).
  const grown = holdings !== null ? holdingsDelta(d) : 0;
  commitReceipt(receipt, rules);
  if (holdings !== null) holdings.count += grown;
}
/** The asset ids a balance key counts for in the supply invariant: every id `a` with the key
 * starting `${a}:`, i.e. the key's prefix before any of its colons. */
function* keyAssets(key: string): Generator<string> {
  for (let i = key.indexOf(':'); i !== -1; i = key.indexOf(':', i + 1)) yield key.slice(0, i);
}
/** Whether a balance key names an asset of `assets`: its prefix before the first colon. */
const keyNamesAsset = (key: string, assets: Map<Id, Asset>): boolean => {
  const i = key.indexOf(':');
  return i > 0 && assets.has(key.slice(0, i));
};
/** Commits a receipt's draft after checking it against assertInvariants(s, false, rules), the check
 * every receipt has always had, restricted to the records the receipt touched. The state before the
 * receipt passed that check (after the previous receipt, or at the end of the previous block), so
 * checking what changed decides the same thing as checking everything. That check includes that
 * every balance key and every ticket names an existing asset, so an asset the receipt creates held
 * nothing before it: its supply is what the receipt moved, and creating it costs what it touches. A
 * balance the receipt brought to zero was removed, and counts as zero: the supply check then holds
 * any removal to a debit of the whole balance, so a removed balance cannot lose tokens. A receipt
 * whose changes do not fit that reasoning (the removal of any other record, a counter that went
 * back, a renumbered inscription; no receipt makes them) is committed and then checked in full. */
function commitReceipt(receipt: StateDraft, rules: Rules): void {
  const b = receipt.base;
  const d = receipt.state;
  requireThat((d.fees !== null) === feeScheduleActive(rules, d.height), 'fee state invariant');
  requireThat((d.curve !== undefined) === curveActive(rules, d.height), 'curve state invariant');
  if (d.fees) checkFeeState(d.fees, d.height, rules.feeSchedule?.grace);
  const full = (): void => {
    receipt.commit();
    assertInvariants(b, false, rules);
  };
  if (
    d.assets.deletes ||
    d.tickets.deletes ||
    d.symbols.deletes ||
    d.inscriptions.deletes ||
    d.nextInscription < b.nextInscription
  )
    return full();
  // Supply conservation: for each touched asset, minted moved exactly as its balances and locked
  // tickets did, and stays within the cap. Every balance and ticket written names an existing asset.
  const moved = new Map<Id, bigint>();
  const add = (asset: Id, n: bigint) => moved.set(asset, (moved.get(asset) ?? 0n) + n);
  for (const [key, before, after] of d.balances.changes()) {
    const n = after ?? 0n;
    requireThat(n >= 0n, 'negative balance invariant');
    requireThat(after !== 0n, 'zero balance invariant');
    requireThat(keyNamesAsset(key, d.assets), 'balance asset invariant');
    for (const asset of keyAssets(key)) add(asset, n - (before ?? 0n));
  }
  for (const [, before, after] of d.tickets.changes()) {
    if (before) add(before.offer.asset, before.status === 'locked' ? -before.offer.amount : 0n);
    if (after) {
      requireThat(d.assets.has(after.offer.asset), 'ticket asset invariant');
      add(after.offer.asset, after.status === 'locked' ? after.offer.amount : 0n);
    }
  }
  // A replacement's seed, held by its bootstrap while it is distributed, counts as supply.
  if (d.migration) for (const [id, before, after] of d.migration.boots.changes()) add(id, heldBy(after) - heldBy(before));
  const touched = new Set<Id>();
  for (const [id] of d.assets.changes()) touched.add(id);
  for (const id of new Set([...touched, ...moved.keys()])) {
    const now = d.assets.peek(id);
    if (!now) continue;
    // A new asset: no balance key or ticket could name it before, so it held nothing.
    const before = b.assets.get(id);
    requireThat(
      now.minted - (before?.minted ?? 0n) === (moved.get(id) ?? 0n) &&
        now.minted <= now.definition.cap,
      'supply conservation invariant',
    );
  }
  // Symbols and inscriptions: every touched asset and every asset a touched symbol or inscription
  // names, then the counts.
  const recheck = new Set(touched);
  for (const [, before, after] of d.symbols.changes()) {
    if (before !== undefined) recheck.add(before);
    if (after !== undefined) recheck.add(after);
  }
  const inscriptions: [Id, Inscription, Inscription | undefined][] = [];
  for (const [id, before, after] of d.inscriptions.changes()) {
    recheck.add(id);
    if (after) inscriptions.push([id, after, before]);
  }
  if (recheck.size === 0 && d.nextInscription === b.nextInscription) {
    receipt.commit();
    return;
  }
  // Named (non-inscription) assets gained, against symbols gained: equal before, equal after.
  let named = 0;
  for (const id of recheck) {
    const now = d.assets.peek(id);
    const before = b.assets.get(id);
    named +=
      (now && now.definition.policy !== 'inscription' ? 1 : 0) -
      (before && before.definition.policy !== 'inscription' ? 1 : 0);
    if (!now) continue;
    if (now.definition.policy === 'inscription') {
      const ins = d.inscriptions.peek(id);
      requireThat(
        ins &&
          ins.id === id &&
          ins.creator === now.creator &&
          now.minted === 1n &&
          now.definition.cap === 1n &&
          now.definition.limit === 0n &&
          now.definition.decimals === 0 &&
          now.definition.symbol === '',
        'inscription asset invariant',
      );
    } else if (isRetired(d, id)) requireThat(d.symbols.peek(now.definition.symbol) !== id, 'symbol index invariant');
    else requireThat(d.symbols.peek(now.definition.symbol) === id, 'symbol index invariant');
  }
  requireThat(d.symbols.size - b.symbols.size === named, 'symbol index invariant');
  requireThat(
    Number.isSafeInteger(d.nextInscription) &&
      d.nextInscription === FIRST_INSCRIPTION + d.inscriptions.size,
    'inscription counter invariant',
  );
  // Every inscription before the receipt has a unique number below the old counter. One the receipt
  // only read keeps its number; a new one is unique if its number is at or above the old counter and
  // differs from the other new ones. A changed number is checked in full.
  const numbers = new Set<number>();
  for (const [id, ins, before] of inscriptions) {
    if (before !== undefined) {
      if (ins.number !== before.number) return full();
    } else if (ins.number < b.nextInscription) return full();
    requireThat(
      ins.id === id &&
        d.assets.peek(id)?.definition.policy === 'inscription' &&
        Number.isSafeInteger(ins.number) &&
        ins.number >= FIRST_INSCRIPTION &&
        ins.number < d.nextInscription &&
        !numbers.has(ins.number),
      'inscription invariant',
    );
    numbers.add(ins.number);
  }
  for (const id of touched)
    if (d.inscriptions.peek(id) !== undefined)
      requireThat(d.assets.peek(id)?.definition.policy === 'inscription', 'inscription invariant');
  receipt.commit();
}
const anchorOk = (x: Anchor, height: number): boolean =>
  Number.isSafeInteger(x.height) &&
  x.height >= 0 &&
  x.height <= height &&
  Number.isSafeInteger(x.index) &&
  x.index >= 0 &&
  x.index <= 0xffffffff;
/** Whole lots, a right exactly while lots remain and issuance is open, and an anchor no later than
 * the current block. An asset whose issuance closed keeps the supply it had, below its cap, and the
 * record of how its terminal right ended: the lot that right named, a use at or after the closure
 * of a right anchored before it, and a refund only of that lot's exact price. With `rules`, no right
 * is anchored at or after the closure and no asset is closed before it. */
function assertProgressiveInvariants(s: State, rules?: Rules): void {
  const closedFrom = rules?.curveV3?.lines === 'curve' ? rules.curveV3.from : null;
  for (const a of s.assets.values()) {
    const profile = progressiveProfile(a.definition.policy);
    if (!profile) {
      requireThat(!Object.hasOwn(a, 'right') && !Object.hasOwn(a, 'closed'), 'right on a non-progressive asset');
      continue;
    }
    const q = progressiveMintQuote(a.definition.cap, a.minted, profile);
    const c = a.closed;
    requireThat(
      a.definition.limit === q.lotSize &&
        (c === undefined
          ? (a.right === null) === (q.remainingLots === 0n)
          : a.right === null && q.nextFee !== null && q.remainingLots > 0n),
      'progressive asset invariant',
    );
    if (c !== undefined) {
      fromHex(c.right.hash, 32);
      fromHex(c.multisig, 32);
      fromHex(c.hash, 32);
      requireThat(
        anchorOk(c.right, s.height) &&
          anchorOk(c, s.height) &&
          c.right.height < c.height &&
          (c.height < s.height || c.hash === s.hash) &&
          c.lot === q.mintedLots + 1n &&
          (closedFrom === null
            ? rules === undefined
            : c.right.height < closedFrom && c.height >= closedFrom) &&
          (c.refund === null ||
            ((c.refund.status === 'pending' || c.refund.status === 'settled') &&
              c.refund.payer !== ZERO &&
              c.refund.payer !== QLYPHS_FEE_ACCOUNT &&
              c.refund.received === q.nextFee &&
              c.refund.amount === q.nextFee)),
        'closed progressive asset invariant',
      );
      if (c.refund !== null) fromHex(c.refund.payer, 32);
    }
    if (a.right && closedFrom !== null && s.height >= closedFrom)
      requireThat(a.right.height < closedFrom, 'progressive right after issuance closed');
    if (a.right) {
      fromHex(a.right.hash, 32);
      requireThat(
        Number.isSafeInteger(a.right.height) &&
          a.right.height >= 0 &&
          a.right.height <= s.height &&
          Number.isSafeInteger(a.right.index) &&
          a.right.index >= 0 &&
          a.right.index <= 0xffffffff &&
          (a.right.height < s.height || a.right.hash === s.hash),
        'progressive right invariant',
      );
    }
  }
}
/** `progressive = false` skips the progressive section: `apply` checks it once per block, since a
 * pass over every progressive asset after every receipt would make a block cost receipts × assets.
 * `rules`, when given, also binds the fee state to the schedule and bounds `previous` by its grace. */
export function assertInvariants(s: State, progressive = true, rules?: Rules): void {
  if (rules) {
    requireThat((s.fees !== null) === feeScheduleActive(rules, s.height), 'fee state invariant');
    requireThat((s.curve !== undefined) === curveActive(rules, s.height), 'curve state invariant');
    requireThat(s.curve === undefined || (s.curve.intake !== undefined) === (rules.curveV3?.pilot !== undefined), 'pilot intake invariant');
  }
  if (s.fees) checkFeeState(s.fees, s.height, rules?.feeSchedule?.grace);
  // Every balance key and every ticket names an existing asset (no receipt writes one for an asset
  // that does not exist, and assets are never removed), no balance is zero (one that reaches zero is
  // removed), and every asset's balances and locked tickets add up to what it minted, within its
  // cap. One pass over the balances and one over the tickets, not one per asset.
  const totals = new Map<Id, bigint>();
  for (const [key, n] of s.balances) {
    requireThat(n >= 0n, 'negative balance invariant');
    requireThat(n !== 0n, 'zero balance invariant');
    requireThat(keyNamesAsset(key, s.assets), 'balance asset invariant');
    for (const id of keyAssets(key))
      if (s.assets.has(id)) totals.set(id, (totals.get(id) ?? 0n) + n);
  }
  for (const t of s.tickets.values()) {
    requireThat(s.assets.has(t.offer.asset), 'ticket asset invariant');
    if (t.status === 'locked')
      totals.set(t.offer.asset, (totals.get(t.offer.asset) ?? 0n) + t.offer.amount);
  }
  // A replacement's seed, held by its bootstrap while it is distributed.
  if (s.migration) for (const [id, b] of s.migration.boots) totals.set(id, (totals.get(id) ?? 0n) + heldBy(b));
  for (const [id, a] of s.assets) {
    const total = totals.get(id) ?? 0n;
    requireThat(total === a.minted && total <= a.definition.cap, 'supply conservation invariant');
  }
  if (progressive) {
    assertProgressiveInvariants(s, rules);
    assertCurveInvariants(s, rules === undefined ? undefined : rules.curveV3?.successor !== undefined);
  }
  assertMigrationInvariants(s, rules?.migration, rules !== undefined);
  // Unique symbols: exactly the DEPLOY assets, each under its own symbol, except retired assets, whose
  // symbols left the index (assertMigrationInvariants checks them).
  let named = 0;
  for (const [id, a] of s.assets) {
    if (a.definition.policy === 'inscription') {
      const ins = s.inscriptions.get(id);
      requireThat(
        ins &&
          ins.id === id &&
          ins.creator === a.creator &&
          a.minted === 1n &&
          a.definition.cap === 1n &&
          a.definition.limit === 0n &&
          a.definition.decimals === 0 &&
          a.definition.symbol === '',
        'inscription asset invariant',
      );
    } else if (!isRetired(s, id)) {
      named++;
      requireThat(s.symbols.get(a.definition.symbol) === id, 'symbol index invariant');
    }
  }
  requireThat(s.symbols.size === named, 'symbol index invariant');
  requireThat(
    Number.isSafeInteger(s.nextInscription) &&
      s.nextInscription === FIRST_INSCRIPTION + s.inscriptions.size,
    'inscription counter invariant',
  );
  const numbers = new Set<number>();
  for (const [id, ins] of s.inscriptions) {
    requireThat(
      ins.id === id &&
        s.assets.get(id)?.definition.policy === 'inscription' &&
        Number.isSafeInteger(ins.number) &&
        ins.number >= FIRST_INSCRIPTION &&
        ins.number < s.nextInscription &&
        !numbers.has(ins.number),
      'inscription invariant',
    );
    numbers.add(ins.number);
  }
}
/** Passed only by fromCheckpoint: the indexer starts at a restored checkpoint, which may lie past
 * the activations, rather than at the block QLYP starts reading. No other module can name it. */
const AT_CHECKPOINT: unique symbol = Symbol('restored checkpoint');
/** Reference in-memory replay engine, not a production database or independently verified node.
 * All state is detached on input/output; failed blocks cannot partially mutate the checkpoint. */
export class NativeIndexer {
  private current: State;
  private history = new Map<number, State>();
  readonly genesis: Id;
  readonly rules: Rules;
  private readonly retainHistory: boolean;
  /** The admission lines this reader applies on a chain whose rules carry the curve: LEDGER_SOFT
   * records (LEDGER_SOFT_HISTORY on a ledger with history, ledgerLines) and LEDGER_WEIGHT_SOFT bytes
   * of weight, the lines the bounds of the specification are proven for. Only tests lower them, to
   * cross them with small histories. */
  ledgerSoft: number = LEDGER_SOFT;
  ledgerWeightSoft: number = LEDGER_WEIGHT_SOFT;
  /** The settlement line this reader applies under the curve (CURVE_V3.owedSoft, section 8.3): only
   * tests lower it, as they do the admission lines. */
  owedSoft: number = CURVE_V3.owedSoft;
  /** The holdings line this reader applies on a ledger with history (MIGRATION_HOLDINGS_LINE): only
   * tests lower it, as they do the admission lines. */
  holdingsLine: number = MIGRATION_HOLDINGS_LINE;
  constructor(
    genesis: Id,
    activation = { height: 0, hash: genesis },
    retainHistory = true,
    // A mainnet reader may run no other rules, so they are its default.
    rules: Rules = genesis === MAINNET ? mainnetRules() : LEGACY_RULES,
    start?: typeof AT_CHECKPOINT,
  ) {
    fromHex(genesis, 32);
    this.rules = checkRules(rules);
    this.ledgerSoft = ledgerLines(this.rules).records;
    const restored = start === AT_CHECKPOINT;
    // Mainnet reads progressive mint and the fee schedule only from the reviewed activation: no
    // configuration can switch them on, move them, or turn on progressive-1000-v1. A fresh reader
    // also starts before that activation; a restored checkpoint may lie past it, and fromCheckpoint
    // checks that its state agrees with the rules at its height.
    requireThat(
      genesis !== MAINNET ||
        (restored
          ? mainnetRulesMatch(this.rules, MAINNET_PROGRESSIVE_V2_FROM, MAINNET_FEE_SCHEDULE, MAINNET_CURVE_V3, MAINNET_MIGRATION)
          : mainnetRulesAllowed(this.rules, activation.height)),
      'progressive mint is not enabled on mainnet',
    );
    requireThat(
      restored || this.rules.curveV3 === undefined || this.rules.curveV3.from > activation.height,
      'curve must start after the activation block',
    );
    // The fee state is installed at `from`, a block the reducer applies.
    requireThat(
      restored ||
        this.rules.feeSchedule === null ||
        this.rules.feeSchedule.from > activation.height,
      'fee schedule must start after the activation block',
    );
    fromHex(activation.hash, 32);
    requireThat(
      genesis !== MAINNET || activation.height > 0,
      'QLYP reads Quantus mainnet only from a pinned activation block',
    );
    requireThat(
      Number.isSafeInteger(activation.height) && activation.height >= 0,
      'invalid activation',
    );
    this.genesis = genesis;
    this.retainHistory = retainHistory;
    this.current = {
      height: activation.height,
      hash: activation.hash,
      finalized: activation.height,
      sequences: new Map(),
      assets: new Map(),
      balances: new Map(),
      multisigs: new Map(),
      tickets: new Map(),
      symbols: new Map(),
      inscriptions: new Map(),
      nextInscription: FIRST_INSCRIPTION,
      fees: null,
      journal: [],
    };
    // States in `history` and `current` are never mutated once stored: apply() builds each block's
    // state on its own copy, so they may share objects.
    this.history.set(activation.height, this.current);
  }
  /** Only restore operator-owned, integrity-checked checkpoints, never HTTP request data.
   * The durable store checks the network/activation manifest and checkpoint digest first. */
  static fromCheckpoint(
    genesis: Id,
    checkpoint: State,
    retainHistory = false,
    rules: Rules = genesis === MAINNET ? mainnetRules() : LEGACY_RULES,
  ): NativeIndexer {
    fromHex(checkpoint.hash, 32);
    requireThat(
      Number.isSafeInteger(checkpoint.height) && checkpoint.height >= 0,
      'invalid checkpoint height',
    );
    requireThat(
      Number.isSafeInteger(checkpoint.finalized) &&
        checkpoint.finalized >= 0 &&
        checkpoint.finalized <= checkpoint.height,
      'invalid checkpoint finality',
    );
    for (const map of [
      checkpoint.sequences,
      checkpoint.assets,
      checkpoint.balances,
      checkpoint.multisigs,
      checkpoint.tickets,
      checkpoint.symbols,
      checkpoint.inscriptions,
    ])
      requireThat(map instanceof Map, 'invalid checkpoint map');
    requireThat(Number.isSafeInteger(checkpoint.nextInscription), 'invalid checkpoint counters');
    requireThat(Array.isArray(checkpoint.journal), 'invalid checkpoint journal');
    // A checkpoint written before the fee schedule existed has no fee state.
    const fees = checkpoint.fees ?? null;
    requireThat(
      feeScheduleActive(checkRules(rules), checkpoint.height) === (fees !== null),
      'checkpoint fee state differs from rules',
    );
    let curve = checkpoint.curve;
    if (curve !== undefined) {
      for (const map of [curve.pools, curve.byAddress, curve.obligations, curve.attempts])
        requireThat(map instanceof Map, 'invalid checkpoint map');
      // A state saved before the curve counted its owed obligations has no counts: they derive from
      // the obligations it holds. Counts it does hold are checked against them below. A state saved
      // before excluded funding was counted holds none (its rules marker is older, so a durable index
      // re-derives it instead of restoring it). The fields keep the order a replayed state has.
      const counts =
        curve.owedSells === undefined && curve.owedCount === undefined
          ? owedCounts(curve.obligations)
          : { owedCount: curve.owedCount, owedSells: curve.owedSells };
      const { pools, byAddress, obligations, attempts, trades, intake } = curve;
      curve = { pools, byAddress, obligations, attempts, trades, ...counts, excluded: curve.excluded ?? 0n, ...(intake === undefined ? {} : { intake }) };
      // Each pool's count of live attempts, under a successor set, derives from the attempts too.
      curve = trackAttempts(curve, rules.curveV3?.successor !== undefined);
      requireThat(curve.owedSells instanceof Map && Number.isSafeInteger(curve.owedCount), 'invalid checkpoint map');
    }
    if (checkpoint.migration !== undefined)
      requireThat(checkpoint.migration.boots instanceof Map && checkpoint.migration.listed instanceof Map, 'invalid checkpoint map');
    // A state saved before zero balances were removed may still hold some. A zero balance reads as no
    // balance, so leaving them out restores the same state as replaying its blocks.
    const balances = new Map([...checkpoint.balances].filter(([, n]) => n !== 0n));
    const restored = { ...checkpoint, balances, fees, ...(curve === undefined ? {} : { curve }) };
    assertInvariants(restored, true, rules);
    // A pool lives at its own address, or at its successor's once it rotated: nothing else restores.
    if (restored.curve && rules.curveV3) checkPoolSigners(restored.curve, genesis, rules.curveV3);
    assertMigrationStreams(restored, genesis);
    // A progressive asset's right would silently stop moving under rules that are not yet active.
    for (const [policy, active] of [
      ['progressive', rules.progressive],
      ['progressive-v2', rules.progressiveV2],
    ] as const)
      requireThat(
        ![...checkpoint.assets.values()].some((a) => a.definition.policy === policy) ||
          (active !== null && active.from <= checkpoint.height),
        'checkpoint holds progressive assets: progressive rules required',
      );
    const x = new NativeIndexer(
      genesis,
      { height: checkpoint.height, hash: checkpoint.hash },
      retainHistory,
      rules,
      AT_CHECKPOINT,
    );
    x.current = copyState(restored);
    x.history.set(checkpoint.height, x.current);
    return x;
  }
  /** A copy the caller owns. */
  state(): State {
    return copyState(this.current);
  }
  /** The current state itself, without a copy, for readers that only read it. Each block is applied
   * to a fresh copy and a stored state is never changed afterwards, so it stays valid after later
   * blocks and rollbacks; a caller must never change it. */
  view(): Readonly<State> {
    return this.current;
  }
  /** A new indexer at this one's current state, under the same genesis, rules and admission lines,
   * holding the state's own records rather than a copy of them. apply() never changes a stored
   * state, so blocks applied to either indexer leave the other's states as they were, and the new one
   * costs only what its own blocks change. It keeps no earlier state: it cannot roll back below where
   * it starts. For readers that compute states above this one's (a witness's best block) without
   * copying the whole state. */
  fork(): NativeIndexer {
    const s = this.current;
    const x = new NativeIndexer(
      this.genesis,
      { height: s.height, hash: s.hash },
      false,
      this.rules,
      AT_CHECKPOINT,
    );
    x.current = s;
    x.history.set(s.height, s);
    // A fork reads its blocks as its origin would: under the origin's lines, which are the
    // production lines unless a test lowered them.
    x.ledgerSoft = this.ledgerSoft;
    x.ledgerWeightSoft = this.ledgerWeightSoft;
    x.owedSoft = this.owedSoft;
    x.holdingsLine = this.holdingsLine;
    return x;
  }
  apply(block: Block): void {
    const b = structuredClone(block),
      old = this.current;
    requireThat(
      b.spec === 152 && b.txVersion === 6,
      'unsupported runtime: halt, do not reinterpret',
    );
    requireThat(
      Number.isSafeInteger(this.ledgerSoft) &&
        this.ledgerSoft >= 0 &&
        Number.isSafeInteger(this.ledgerWeightSoft) &&
        this.ledgerWeightSoft >= 0 &&
        Number.isSafeInteger(this.owedSoft) &&
        this.owedSoft >= 0 &&
        Number.isSafeInteger(this.holdingsLine) &&
        this.holdingsLine >= 0,
      'invalid ledger admission line',
    );
    const lines = { records: this.ledgerSoft, weight: this.ledgerWeightSoft };
    requireThat(
      Number.isSafeInteger(b.height) && b.height === old.height + 1 && b.parent === old.hash,
      'noncontiguous block/reorg: rollback first',
    );
    fromHex(b.hash, 32);
    requireThat(b.hash !== b.parent, 'invalid block hash');
    requireThat(
      Number.isSafeInteger(b.finalized) && b.finalized >= old.finalized && b.finalized <= b.height,
      'invalid finality',
    );
    const s = blockState(old);
    s.height = b.height;
    s.hash = b.hash;
    s.finalized = b.finalized;
    let expired = false;
    for (const [key, t] of s.tickets)
      if (b.height > t.offer.expiry && t.status === 'locked') {
        // The stored state before this block keeps its own ticket.
        const own = structuredClone(t);
        s.tickets.set(key, own);
        release(s, own);
        expired = true;
      }
    s.fees = stepFees(s.fees, this.rules.feeSchedule, b.height);
    const curve = stepCurve(s.curve, this.rules.curveV3, b.height);
    if (curve) s.curve = curve;
    const migration = s.migration;
    stepMigration(s, this.rules.migration, old.hash);
    // Receipts check only what they touch, from a state that passed the invariants: a block whose
    // start released tickets, or closed or retired the listed assets, checks that start in full first.
    if (expired || s.migration !== migration) assertInvariants(s, false, this.rules);
    // The holdings MIGRATION_HOLDINGS_LINE measures, counted once from the block's start (its expiries
    // released) and then followed receipt by receipt.
    const holdings = holdingsActive(this.rules, b.height) ? { count: countHoldings(s), line: this.holdingsLine } : null;
    // Built only for blocks that create a 2-of-2 multisig: nothing else can use a right.
    const rights =
      (progressiveActive(this.rules, b.height) || progressiveV2Active(this.rules, b.height)) &&
      b.receipts.some((r) =>
        r.events.some((e) => e.kind === 'multisig' && e.threshold === 2 && e.signers.length === 2),
      )
        ? rightsByPair(s, this.genesis)
        : null;
    let last = -1;
    for (const r of b.receipts) {
      requireThat(Number.isSafeInteger(r.index) && r.index > last, 'unordered/duplicate extrinsic');
      last = r.index;
      fromHex(r.hash, 32);
      // Checks the invariants the receipt can affect before committing it.
      applyReceipt(s, this.genesis, r, this.rules, rights, lines, this.owedSoft, holdings);
    }
    assertInvariants(s, true, this.rules);
    // Journal entries are also persisted separately by the durable adapter; keep a bounded view.
    if (s.journal.length > JOURNAL_LIMIT) s.journal = s.journal.slice(-JOURNAL_LIMIT);
    this.current = s;
    if (!this.retainHistory) this.history.clear();
    this.history.set(s.height, s);
    for (const h of this.history.keys()) if (h < s.finalized) this.history.delete(h);
  }
  rollback(height: number, expectedHash: Id): void {
    requireThat(height >= this.current.finalized, 'cannot roll back finalized state');
    const s = this.history.get(height);
    requireThat(s && s.hash === expectedHash, 'unknown rollback checkpoint');
    // A new top-level object: the stored state keeps its own finality.
    this.current = { ...s, finalized: this.current.finalized };
    for (const h of this.history.keys()) if (h > height) this.history.delete(h);
  }
  prepareBuy(key: string, buyer: Id): Uint8Array {
    const t = this.current.tickets.get(key);
    requireThat(
      t && t.status === 'locked' && t.offer.buyer === buyer,
      'not a live ticket for this buyer',
    );
    requireThat(t.createdHeight <= this.current.finalized, 'reservation is not finalized');
    requireThat(this.current.height <= t.offer.expiry, 'expired ticket');
    return callBytes(buyCall(t));
  }
}
