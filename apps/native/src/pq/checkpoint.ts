/** QPA1 attestations. Public-key verification only: signing keys never enter this module.
 * This is a signed operator claim, NOT a consensus or storage proof. */
import { sha512 } from '@noble/hashes/sha2.js';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import {
  decode,
  encode,
  fromHex,
  hex,
  parseCall,
  callBytes,
  MAX_U128,
  MAX_U64,
  ZERO,
  requireThat,
} from '../../../../packages/native/src/codec.ts';
import {
  assertInvariants,
  buyCall,
  FIRST_INSCRIPTION,
  INSCRIPTION_DEFINITION,
  MAINNET,
  mainnetReviewed,
  progressiveLot,
  progressiveProfile,
  PROTOCOL_LABEL,
  QLYPHS_FEE_ACCOUNT,
  saleFee,
} from '../../../../packages/native/src/protocol.ts';
import { PROGRESSIVE_MINT_LOTS } from '../../../../packages/native/src/progressive-mint.ts';
import { CURVE_V3 } from '../../../../packages/native/src/curve-v3.ts';
import {
  curveDigestLines,
  parseCurveDigestText,
  trackAttempts,
  checkPoolSigners,
} from '../../../../packages/native/src/curve-v3-reducer.ts';
import { checkFeeState } from '../../../../packages/native/src/fee-schedule.ts';
import type { FeeState, Grid } from '../../../../packages/native/src/fee-schedule.ts';
import type { Anchor } from '../../../../packages/native/src/progressive-mint.ts';
import {
  MAX_MIGRATION_ASSETS,
  MAX_MIGRATION_RECIPIENTS,
  NOT_READY_BUDGET,
  NOT_READY_PAYER,
  NOT_READY_RECIPIENT,
  NOT_READY_RIGHT,
} from '../../../../packages/native/src/migration.ts';
import type { Bootstrap, Listed, MigrationState } from '../../../../packages/native/src/migration.ts';
import type {
  Asset,
  Inscription,
  LotClosure,
  Rules,
  State,
  Ticket,
} from '../../../../packages/native/src/protocol.ts';

export const MAX_PROOF_BYTES = 16 * 1024 * 1024;
export const MAX_ENTRIES = 100000;
export const MAX_TTL_MS = 60000;
export const PROTOCOL = PROTOCOL_LABEL;
const enc = new TextEncoder();
export function canonical(value: unknown, depth = 0): string {
  requireThat(depth < 24, 'canonical depth limit');
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') {
    requireThat(value.length <= MAX_PROOF_BYTES, 'string limit');
    // All protocol text is ASCII; reject lone surrogates even in future extensions.
    requireThat(!/[\uD800-\uDFFF]/u.test(value), 'surrogate not allowed');
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    requireThat(
      Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0),
      'unsafe integer',
    );
    return String(value);
  }
  if (Array.isArray(value)) {
    requireThat(value.length <= MAX_ENTRIES, 'array limit');
    return '[' + value.map((x) => canonical(x, depth + 1)).join(',') + ']';
  }
  requireThat(
    value &&
      typeof value === 'object' &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null),
    'plain object required',
  );
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o).sort();
  requireThat(
    keys.length <= 32 && !keys.some((k) => ['__proto__', 'constructor', 'prototype'].includes(k)),
    'object keys',
  );
  return (
    '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(o[k], depth + 1)).join(',') + '}'
  );
}
export const hash512 = (domain: string, value: unknown): string =>
  hex(sha512(enc.encode(domain + '\0' + canonical(value))));
export const keyId = (publicKey: string): string => {
  fromHex(publicKey, 2592);
  return hash512('Qlyphs/QPA1/key', publicKey);
};
export const object = (v: unknown, fields: string[]): Record<string, unknown> => {
  requireThat(v && typeof v === 'object' && !Array.isArray(v), 'object required');
  const o = v as Record<string, unknown>;
  requireThat(
    Object.keys(o).length === fields.length && fields.every((k) => Object.hasOwn(o, k)),
    'unexpected/missing fields',
  );
  return o;
};
export const natural = (v: unknown, max = Number.MAX_SAFE_INTEGER): number => {
  requireThat(
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max && !Object.is(v, -0),
    'integer required',
  );
  return v;
};
export const identifier = (v: unknown, bytes = 32): string => {
  requireThat(typeof v === 'string', 'identifier required');
  fromHex(v, bytes);
  return v;
};
const money = (v: unknown, max = MAX_U128): bigint => {
  requireThat(
    typeof v === 'string' && /^(0|[1-9][0-9]{0,38})$/.test(v),
    'canonical amount required',
  );
  const n = BigInt(v);
  requireThat(n <= max, 'amount overflow');
  return n;
};
const list = (v: unknown): unknown[] => {
  requireThat(Array.isArray(v) && v.length <= MAX_ENTRIES, 'list required');
  return v;
};
const sorted = <T>(xs: T[], key: (x: T) => string): T[] => {
  let prev: string | undefined;
  for (const x of xs) {
    const k = key(x);
    requireThat(prev === undefined || prev < k, 'duplicate/unsorted key');
    prev = k;
  }
  return xs;
};
/** A fee grid in a snapshot: the rate as a decimal string. */
export interface SnapshotGrid {
  id: number;
  rate: string;
  effective: number;
  height: number;
  index: number;
}
/** The fee schedule state in a snapshot, field for field, with null for empty slots. */
export interface SnapshotFees {
  operator: string | null;
  guardian: string;
  sentinel: string;
  pendingOperator: { account: string; effective: number } | null;
  pendingGuardian: { account: string; effective: number } | null;
  current: SnapshotGrid;
  previous: SnapshotGrid | null;
  pending: SnapshotGrid | null;
  nextGrid: number;
  nextReset: number;
}
/** LotClosure in a snapshot: amounts and the lot number as decimal strings. */
export interface SnapshotClosure {
  right: Anchor;
  lot: string;
  multisig: string;
  height: number;
  hash: string;
  index: number;
  refund: { payer: string; received: string; amount: string; status: 'pending' | 'settled' } | null;
}
/** A replacement's bootstrap in a snapshot: amounts as decimal strings, its pending allocations as
 * [recipient, amount] pairs in order. */
export interface SnapshotBootstrap {
  asset: string;
  old: string;
  phase: Bootstrap['phase'];
  seeded: string;
  seeder: string | null;
  receipt: { height: number; index: number } | null;
  generation: number;
  count: number;
  root: string | null;
  running: string | null;
  pending: [string, string][];
  openAt: number | null;
}
/** A listed asset in a snapshot (migration.ts Listed). */
export interface SnapshotListed {
  asset: string;
  status: Listed['status'];
  reason: string | null;
  retired: number | null;
  snapshot: string | null;
  holders: number;
  eligible: number;
  supply: string;
  digest: string | null;
  refund: { payer: string; amount: string } | null;
}
/** The token migration's state in a snapshot (migration.ts MigrationState): listed assets in their
 * order, bootstraps by asset id. */
export interface SnapshotMigration {
  close: number;
  m: number;
  used: number;
  listed: SnapshotListed[];
  boots: SnapshotBootstrap[];
}
export interface Snapshot {
  /** Format 2 adds `fees`; format 1 is no longer read. */
  format: 2;
  height: number;
  hash: string;
  /** A progressive asset also carries `right`, the anchor of its current mint right (or null), and
   * `closed` once its issuance closed (SnapshotClosure). */
  assets: {
    id: string;
    creator: string;
    definition: string;
    minted: string;
    right?: Anchor | null;
    closed?: SnapshotClosure;
  }[];
  balances: { key: string; amount: string }[];
  sequences: { owner: string; value: string }[];
  multisigs: { id: string; threshold: number; signers: string[] }[];
  tickets: {
    key: string;
    multisig: string;
    proposal: number;
    seller: string;
    callHex: string;
    createdHeight: number;
    status: string;
    settlement: string | null;
  }[];
  /** Unique symbols, sorted by symbol. */
  symbols: { symbol: string; asset: string }[];
  /** Inscriptions sorted by number; content as 0x-prefixed hex. */
  inscriptions: {
    number: number;
    id: string;
    creator: string;
    contentType: string;
    content: string;
    height: number;
    index: number;
  }[];
  nextInscription: number;
  /** The fee schedule state, or null while the schedule is not active. */
  fees: SnapshotFees | null;
  /** progressive-mint-v3 state as its canonical text (curveDigestText), present exactly while the
   * curve is active. */
  curve?: string;
  /** The token migration's state, present exactly from its closing height. */
  migration?: SnapshotMigration;
}
const snapshotGrid = (g: Grid): SnapshotGrid => ({
  id: g.id,
  rate: String(g.rate),
  effective: g.effective,
  height: g.height,
  index: g.index,
});
/** The fee schedule state as a snapshot (and a view, view.ts) carries it. */
export function snapshotFees(f: FeeState): SnapshotFees {
  return {
    operator: f.operator,
    guardian: f.guardian,
    sentinel: f.sentinel,
    pendingOperator: f.pendingOperator && { ...f.pendingOperator },
    pendingGuardian: f.pendingGuardian && { ...f.pendingGuardian },
    current: snapshotGrid(f.current),
    previous: f.previous && snapshotGrid(f.previous),
    pending: f.pending && snapshotGrid(f.pending),
    nextGrid: f.nextGrid,
    nextReset: f.nextReset,
  };
}
/** Strict decoding of a snapshot's (or a view's) fee state: exact keys, ids, integers and decimal
 * rates. */
export function feesValue(v: unknown, height: number): FeeState | null {
  if (v === null) return null;
  const f = object(v, [
    'operator',
    'guardian',
    'sentinel',
    'pendingOperator',
    'pendingGuardian',
    'current',
    'previous',
    'pending',
    'nextGrid',
    'nextReset',
  ]);
  const role = (x: unknown) => {
    if (x === null) return null;
    const p = object(x, ['account', 'effective']);
    return { account: identifier(p.account), effective: natural(p.effective, 0xffffffff) };
  };
  const grid = (x: unknown): Grid | null => {
    if (x === null) return null;
    const g = object(x, ['id', 'rate', 'effective', 'height', 'index']);
    requireThat(typeof g.rate === 'string' && /^[1-9][0-9]{0,19}$/.test(g.rate), 'fee rate');
    return {
      id: natural(g.id, 0xffffffff),
      rate: BigInt(g.rate),
      effective: natural(g.effective, 0xffffffff),
      height: natural(g.height, 0xffffffff),
      index: natural(g.index, 0xffffffff),
    };
  };
  const current = grid(f.current);
  requireThat(current !== null, 'fee state invariant');
  const fees: FeeState = {
    operator: f.operator === null ? null : identifier(f.operator),
    guardian: identifier(f.guardian),
    sentinel: identifier(f.sentinel),
    pendingOperator: role(f.pendingOperator),
    pendingGuardian: role(f.pendingGuardian),
    current,
    previous: grid(f.previous),
    pending: grid(f.pending),
    nextGrid: natural(f.nextGrid, 0xffffffff),
    nextReset: natural(f.nextReset, 0xff),
  };
  // Without the rules, the `previous` window cannot be checked here; the reducer checks it.
  checkFeeState(fees, height);
  return fees;
}
/** definitionHex() by the record it is computed from: an inscription's own record (every
 * inscription asset shares INSCRIPTION_DEFINITION), any other asset's definition. Neither record is
 * ever changed, and a changed asset is a copy that keeps its definition, so a snapshot taken at every
 * block encodes only the definitions added since; re-encoding every inscription's content at every
 * block made up most of a busy block's cost at the ledger's weight line. */
const definitions = new WeakMap<object, { genesis: string; hex: string }>();
/** Canonical definition bytes of an asset, normalized to sequence 0: the DEPLOY payload, or the
 * INSCRIBE payload for an inscription. */
function definitionHex(
  a: Asset,
  genesis: string,
  ins: Pick<Inscription, 'contentType' | 'content'> | undefined,
): string {
  const key: object | undefined = a.definition.policy === 'inscription' ? ins : a.definition;
  const known = key && definitions.get(key);
  if (known && known.genesis === genesis) return known.hex;
  const encoded = encodeDefinition(a, genesis, ins);
  if (key) definitions.set(key, { genesis, hex: encoded });
  return encoded;
}
function encodeDefinition(
  a: Asset,
  genesis: string,
  ins: Pick<Inscription, 'contentType' | 'content'> | undefined,
): string {
  const d = a.definition;
  if (d.policy === 'inscription') {
    requireThat(ins, 'inscription asset without inscription');
    return hex(
      encode({
        genesis,
        sequence: 0n,
        op: { kind: 'inscribe', contentType: ins.contentType, content: ins.content },
      }),
    );
  }
  if (d.policy === 'progressive' || d.policy === 'progressive-v2')
    return hex(
      encode({
        genesis,
        sequence: 0n,
        op: {
          kind: d.policy === 'progressive' ? 'deployProgressive' : 'deployProgressiveV2',
          symbol: d.symbol,
          decimals: d.decimals,
          cap: d.cap,
        },
      }),
    );
  if (d.policy === 'curve-v3')
    return hex(
      encode({
        genesis,
        sequence: 0n,
        op: { kind: 'deployCurve', symbol: d.symbol, buy: 0n, minOut: 0n, deadline: 0 },
      }),
    );
  return hex(encode({ genesis, sequence: 0n, op: { ...d, policy: d.policy } }));
}
/** An asset's entry as a snapshot lists it and a view (view.ts) carries it. An inscription's entry
 * holds its INSCRIBE payload, so it needs the inscription's content type and content. */
export function snapshotAsset(
  id: string,
  a: Asset,
  genesis: string,
  ins: Pick<Inscription, 'contentType' | 'content'> | undefined,
): Snapshot['assets'][number] {
  return {
    id,
    creator: a.creator,
    definition: definitionHex(a, genesis, ins),
    minted: String(a.minted),
    ...(progressiveProfile(a.definition.policy) ? { right: a.right ? { ...a.right } : null } : {}),
    ...(a.closed ? { closed: snapshotClosure(a.closed) } : {}),
  };
}
/** The migration state as a snapshot carries it. */
export function snapshotMigration(m: MigrationState): SnapshotMigration {
  return {
    close: m.close,
    m: m.m,
    used: m.used,
    listed: m.assets.map((id) => snapshotListed(id, m.listed.get(id) as Listed)),
    boots: [...m.boots].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([asset, b]) => snapshotBootstrap(asset, b)),
  };
}
export function snapshotListed(asset: string, l: Listed): SnapshotListed {
  return {
    asset,
    status: l.status,
    reason: l.reason,
    retired: l.retired,
    snapshot: l.snapshot,
    holders: l.holders,
    eligible: l.eligible,
    supply: String(l.supply),
    digest: l.digest,
    refund: l.refund && { payer: l.refund.payer, amount: String(l.refund.amount) },
  };
}
export function snapshotBootstrap(asset: string, b: Bootstrap): SnapshotBootstrap {
  return {
    asset,
    old: b.old,
    phase: b.phase,
    seeded: String(b.seeded),
    seeder: b.seeder,
    receipt: b.receipt && { height: b.receipt.height, index: b.receipt.index },
    generation: b.generation,
    count: b.count,
    root: b.root,
    running: b.running,
    pending: b.pending.map((x) => [x.to, String(x.amount)]),
    openAt: b.openAt,
  };
}
const PHASES: readonly Bootstrap['phase'][] = ['reserved', 'seeded', 'distributing', 'complete'];
const LISTED: readonly Listed['status'][] = ['invalid', 'closing', 'retired'];
const REASONS: readonly string[] = [NOT_READY_RIGHT, NOT_READY_PAYER, NOT_READY_RECIPIENT, NOT_READY_BUDGET];
const optional = <T>(v: unknown, read: (x: unknown) => T): T | null => (v === null ? null : read(v));
/** A snapshot's bootstrap entry, decoded strictly; the reducer's invariants check it. */
export function bootstrapValue(raw: unknown): [string, Bootstrap] {
  const x = object(raw, ['asset', 'old', 'phase', 'seeded', 'seeder', 'receipt', 'generation', 'count', 'root', 'running', 'pending', 'openAt']);
  requireThat(PHASES.includes(x.phase as Bootstrap['phase']), 'bootstrap phase');
  requireThat(Array.isArray(x.pending) && x.pending.length <= MAX_MIGRATION_RECIPIENTS, 'bootstrap pending');
  return [
    identifier(x.asset, 40),
    {
      old: identifier(x.old, 40),
      phase: x.phase as Bootstrap['phase'],
      seeded: money(x.seeded),
      seeder: optional(x.seeder, (v) => identifier(v)),
      receipt: optional(x.receipt, (v) => {
        const r = object(v, ['height', 'index']);
        return { height: natural(r.height, 0xffffffff), index: natural(r.index, 0xffffffff) };
      }),
      generation: natural(x.generation, 0xffffffff),
      count: natural(x.count, MAX_MIGRATION_RECIPIENTS),
      root: optional(x.root, (v) => identifier(v)),
      running: optional(x.running, (v) => identifier(v)),
      pending: (x.pending as unknown[]).map((p) => {
        requireThat(Array.isArray(p) && p.length === 2, 'bootstrap pending');
        return { to: identifier(p[0]), amount: money(p[1]) };
      }),
      openAt: optional(x.openAt, (v) => natural(v, 0xffffffff)),
    },
  ];
}
/** A snapshot's listed-asset entry, decoded strictly; the reducer's invariants check it. */
export function listedValue(raw: unknown, height: number): [string, Listed] {
  const x = object(raw, ['asset', 'status', 'reason', 'retired', 'snapshot', 'holders', 'eligible', 'supply', 'digest', 'refund']);
  requireThat(LISTED.includes(x.status as Listed['status']) && (x.reason === null || REASONS.includes(x.reason as string)), 'listed status');
  return [
    identifier(x.asset, 40),
    {
      status: x.status as Listed['status'],
      reason: x.reason as string | null,
      retired: optional(x.retired, (v) => natural(v, height)),
      snapshot: optional(x.snapshot, (v) => identifier(v)),
      holders: natural(x.holders, MAX_MIGRATION_RECIPIENTS),
      eligible: natural(x.eligible, MAX_MIGRATION_RECIPIENTS),
      supply: money(x.supply),
      digest: optional(x.digest, (v) => identifier(v)),
      refund: optional(x.refund, (v) => {
        const r = object(v, ['payer', 'amount']);
        return { payer: identifier(r.payer), amount: money(r.amount) };
      }),
    },
  ];
}
/** A snapshot's migration state, decoded strictly: listed assets in sorted order, sorted bootstraps. */
function migrationValue(raw: unknown, height: number): MigrationState {
  const x = object(raw, ['close', 'm', 'used', 'listed', 'boots']);
  requireThat(
    Array.isArray(x.listed) && x.listed.length >= 1 && x.listed.length <= MAX_MIGRATION_ASSETS && Array.isArray(x.boots) && x.boots.length <= MAX_MIGRATION_ASSETS,
    'migration snapshot',
  );
  const listed = sorted((x.listed as unknown[]).map((l) => listedValue(l, height)), ([a]) => a);
  const boots = sorted((x.boots as unknown[]).map(bootstrapValue), ([a]) => a);
  return {
    close: natural(x.close, height),
    m: natural(x.m, 0xffffffff),
    assets: listed.map(([a]) => a),
    used: natural(x.used),
    listed: new Map(listed),
    boots: new Map(boots),
  };
}
function snapshotClosure(c: LotClosure): SnapshotClosure {
  const r = c.refund;
  return {
    right: { ...c.right },
    lot: String(c.lot),
    multisig: c.multisig,
    height: c.height,
    hash: c.hash,
    index: c.index,
    refund: r ? { payer: r.payer, received: String(r.received), amount: String(r.amount), status: r.status } : null,
  };
}
/** A snapshot's `closed` entry, decoded strictly; the reducer's invariants check it against its asset. */
function closureValue(raw: unknown, height: number): LotClosure {
  const x = object(raw, ['right', 'lot', 'multisig', 'height', 'hash', 'index', 'refund']);
  const a = object(x.right, ['height', 'hash', 'index']);
  let refund: LotClosure['refund'] = null;
  if (x.refund !== null) {
    const r = object(x.refund, ['payer', 'received', 'amount', 'status']);
    requireThat(r.status === 'pending' || r.status === 'settled', 'refund status');
    refund = { payer: identifier(r.payer), received: money(r.received), amount: money(r.amount), status: r.status };
  }
  return {
    right: { height: natural(a.height, height), hash: identifier(a.hash), index: natural(a.index, 0xffffffff) },
    lot: money(x.lot, BigInt(PROGRESSIVE_MINT_LOTS)),
    multisig: identifier(x.multisig),
    height: natural(x.height, height),
    hash: identifier(x.hash),
    index: natural(x.index, 0xffffffff),
    refund,
  };
}
/** Journal text / insertion order / provisional heads are deliberately not consensus state. */
export function snapshot(s: State, genesis: string): Snapshot {
  requireThat(s.height === s.finalized, 'finalized state required');
  return encodeSnapshot(s, genesis);
}
/** The same encoding for the state at a best block that may still be reorganized. It is only ever
 * signed under the tip domain (tipStatementBytes), never as a finalized checkpoint. */
export function tipSnapshot(s: State, genesis: string): Snapshot {
  return encodeSnapshot(s, genesis);
}
function encodeSnapshot(s: Readonly<State>, genesis: string): Snapshot {
  const x = lazySnapshot(s, genesis);
  return {
    format: x.format,
    height: x.height,
    hash: x.hash,
    assets: [...x.assets()],
    balances: [...x.balances()],
    sequences: [...x.sequences()],
    multisigs: [...x.multisigs()],
    tickets: [...x.tickets()],
    symbols: [...x.symbols()],
    inscriptions: [...x.inscriptions()],
    nextInscription: x.nextInscription,
    fees: x.fees,
    ...(x.curve ? { curve: [...x.curve()].join('\n') } : {}),
    ...(x.migration ? { migration: x.migration } : {}),
  };
}
type SnapshotList = 'assets' | 'balances' | 'sequences' | 'multisigs' | 'tickets' | 'symbols' | 'inscriptions';
/** A snapshot whose large members are produced on demand: each list record by record, in order,
 * and the curve text line by line (its lines joined by '\n' are the text). Each call starts over. */
export type LazySnapshot = Omit<Snapshot, SnapshotList | 'curve'> & {
  [K in SnapshotList]: () => Iterable<Snapshot[K][number]>;
} & { curve?: () => Iterable<string> };
/** The snapshot of `s` as tipSnapshot() builds it, left lazy: a caller that only writes or hashes
 * its canonical text can do so record by record and never hold the whole snapshot. */
export function lazySnapshot(s: Readonly<State>, genesis: string): LazySnapshot {
  const pairs = <T>(m: Map<string, T>) => [...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    format: 2,
    height: s.height,
    hash: s.hash,
    *assets() {
      for (const [id, a] of pairs(s.assets))
        yield snapshotAsset(id, a, genesis, s.inscriptions.get(id));
    },
    *balances() {
      for (const [key, n] of pairs(s.balances)) if (n > 0n) yield { key, amount: String(n) };
    },
    *sequences() {
      for (const [owner, n] of pairs(s.sequences)) yield { owner, value: String(n) };
    },
    *multisigs() {
      for (const [id, m] of pairs(s.multisigs))
        yield { id, threshold: m.threshold, signers: [...m.signers].sort() };
    },
    *tickets() {
      for (const [key, t] of pairs(s.tickets))
        yield {
          key,
          multisig: t.multisig,
          proposal: t.proposal,
          seller: t.seller,
          callHex: t.callHex,
          createdHeight: t.createdHeight,
          status: t.status,
          settlement: t.settlement ?? null,
        };
    },
    *symbols() {
      for (const [symbol, asset] of pairs(s.symbols)) yield { symbol, asset };
    },
    *inscriptions() {
      for (const x of [...s.inscriptions.values()].sort((a, b) => a.number - b.number))
        yield {
          number: x.number,
          id: x.id,
          creator: x.creator,
          contentType: x.contentType,
          content: x.content,
          height: x.height,
          index: x.index,
        };
    },
    nextInscription: s.nextInscription,
    fees: s.fees && snapshotFees(s.fees),
    ...(s.curve ? { curve: () => curveDigestLines(s) } : {}),
    ...(s.migration ? { migration: snapshotMigration(s.migration) } : {}),
  };
}
/** How long a curve text snapshotState accepts, and how it checks that the input is exactly the
 * canonical encoding of the state it decoded. */
export interface SnapshotBounds {
  curveText: number;
  sameText(restored: Snapshot, input: unknown): boolean;
}
/** The attested format's own bounds: what every wallet and witness proof is held to. */
export const PROOF_BOUNDS: SnapshotBounds = Object.freeze({
  curveText: MAX_PROOF_BYTES,
  sameText: (restored: Snapshot, input: unknown) => canonical(restored) === canonical(input),
});
/** One asset entry of a snapshot (or a view, view.ts), decoded strictly: its definition must be the
 * canonical DEPLOY (or INSCRIBE) payload at sequence 0 on `genesis`, its id must name its creator,
 * and a progressive asset carries the anchor of its current right, at most `height`. An
 * inscription's entry also gives its INSCRIBE content, which a snapshot's inscriptions must match. */
export function snapshotAssetValue(
  raw: unknown,
  genesis: string,
  height: number,
): {
  id: string;
  asset: Asset;
  inscription: { contentType: string; content: string } | null;
} {
  requireThat(raw && typeof raw === 'object' && !Array.isArray(raw), 'object required');
  const r = raw as Record<string, unknown>;
  const definition = decode(fromHex(String(r.definition)), {
    progressive: true,
    progressiveV2: true,
    curve: true,
  });
  const op = definition.op;
  const progressive = op.kind === 'deployProgressive' || op.kind === 'deployProgressiveV2';
  // A progressive asset carries one more field, the anchor of its current right, and a second one,
  // how its terminal right ended, once its issuance closed.
  const x = object(
    r,
    progressive
      ? ['id', 'creator', 'definition', 'minted', 'right', ...(Object.hasOwn(r, 'closed') ? ['closed'] : [])]
      : ['id', 'creator', 'definition', 'minted'],
  );
  const id = identifier(x.id, 40),
    creator = identifier(x.creator);
  requireThat(creator !== ZERO && id.startsWith(creator), 'asset identity');
  requireThat(
    definition.genesis === genesis &&
      definition.sequence === 0n &&
      (op.kind === 'deploy' ||
        op.kind === 'inscribe' ||
        progressive ||
        (op.kind === 'deployCurve' && op.buy === 0n)),
    'asset definition',
  );
  if (op.kind === 'deployProgressive' || op.kind === 'deployProgressiveV2') {
    let right: Anchor | null = null;
    if (x.right !== null) {
      const a = object(x.right, ['height', 'hash', 'index']);
      right = {
        height: natural(a.height, height),
        hash: identifier(a.hash),
        index: natural(a.index, 0xffffffff),
      };
    }
    return {
      id,
      inscription: null,
      asset: {
        creator,
        definition: {
          kind: 'deploy',
          symbol: op.symbol,
          decimals: op.decimals,
          cap: op.cap,
          limit: op.cap / PROGRESSIVE_MINT_LOTS,
          policy: op.kind === 'deployProgressive' ? 'progressive' : 'progressive-v2',
        },
        minted: money(x.minted),
        right,
        ...(x.closed === undefined ? {} : { closed: closureValue(x.closed, height) }),
      },
    };
  }
  if (op.kind === 'deployCurve')
    return {
      id,
      inscription: null,
      asset: {
        creator,
        definition: {
          kind: 'deploy',
          symbol: op.symbol,
          decimals: CURVE_V3.decimals,
          cap: CURVE_V3.totalSupply,
          limit: 0n,
          policy: 'curve-v3',
        },
        minted: money(x.minted),
      },
    };
  if (op.kind === 'inscribe')
    return {
      id,
      inscription: { contentType: op.contentType, content: op.content },
      asset: { creator, definition: { ...INSCRIPTION_DEFINITION }, minted: money(x.minted) },
    };
  return { id, inscription: null, asset: { creator, definition: op, minted: money(x.minted) } };
}
/** Decode an authenticated snapshot defensively. Never use an unsigned API checkpoint. Mainnet
 * snapshots exist only once its activation is reviewed (`reviewed`, a parameter for tests). Only a
 * caller restoring a snapshot it produced and stored itself may pass larger `bounds`; every proof a
 * wallet or a peer sends keeps PROOF_BOUNDS. A caller that knows the chain's `rules` passes them:
 * the state is then also checked against them, as a restored checkpoint is (fee and curve state
 * present exactly while active, and a lot closure only inside its window on a ledger with history). */
export function snapshotState(
  input: unknown,
  genesis: string,
  reviewed: boolean = mainnetReviewed(),
  bounds: SnapshotBounds = PROOF_BOUNDS,
  rules?: Rules,
): State {
  const keys = [
    'format',
    'height',
    'hash',
    'assets',
    'balances',
    'sequences',
    'multisigs',
    'tickets',
    'symbols',
    'inscriptions',
    'nextInscription',
    'fees',
  ];
  const curved = input !== null && typeof input === 'object' && 'curve' in input;
  const migrating = input !== null && typeof input === 'object' && 'migration' in input;
  const v = object(input, [...keys, ...(curved ? ['curve'] : []), ...(migrating ? ['migration'] : [])]);
  requireThat(
    v.format === 2 && (genesis !== MAINNET || !!reviewed),
    'unsupported snapshot/network',
  );
  const height = natural(v.height, 0xffffffff);
  const s: State = {
    height,
    finalized: height,
    hash: identifier(v.hash),
    sequences: new Map(),
    assets: new Map(),
    balances: new Map(),
    multisigs: new Map(),
    tickets: new Map(),
    symbols: new Map(),
    inscriptions: new Map(),
    nextInscription: natural(v.nextInscription),
    fees: feesValue(v.fees, height),
    journal: [],
  };
  if (curved) {
    requireThat(typeof v.curve === 'string' && v.curve.length <= bounds.curveText, 'curve snapshot');
    // Under a successor set each pool counts its live attempts, derived from them; every pool is at its
    // own address or, rotated, at its successor's.
    s.curve = trackAttempts(parseCurveDigestText(v.curve), rules?.curveV3?.successor !== undefined);
    if (rules?.curveV3) checkPoolSigners(s.curve, genesis, rules.curveV3);
  }
  if (migrating) s.migration = migrationValue(v.migration, height);
  requireThat(s.nextInscription >= FIRST_INSCRIPTION, 'inscription counter');
  /** INSCRIBE definitions by asset id: the inscriptions list must match them exactly. */
  const definitions = new Map<string, { contentType: string; content: string }>();
  let count = 0;
  for (const k of [
    'assets',
    'balances',
    'sequences',
    'multisigs',
    'tickets',
    'symbols',
    'inscriptions',
  ])
    count += list(v[k]).length;
  requireThat(count <= MAX_ENTRIES, 'snapshot capacity');
  const assets = list(v.assets).map((x) => {
    requireThat(x && typeof x === 'object' && !Array.isArray(x), 'object required');
    return x as Record<string, unknown>;
  });
  for (const raw of sorted(assets, (x) => identifier(x.id, 40))) {
    const { id, asset, inscription } = snapshotAssetValue(raw, genesis, height);
    if (inscription) definitions.set(id, inscription);
    s.assets.set(id, asset);
  }
  for (const x of sorted(
    list(v.balances).map((x) => object(x, ['key', 'amount'])),
    (x) => String(x.key),
  )) {
    requireThat(
      typeof x.key === 'string' && /^0x[0-9a-f]{80}:0x[0-9a-f]{64}$/.test(x.key),
      'balance key',
    );
    requireThat(
      s.assets.has(x.key.slice(0, 82)) && x.key.slice(83) !== ZERO,
      'unknown asset/zero holder',
    );
    const n = money(x.amount);
    requireThat(n > 0n, 'zero balances omitted');
    s.balances.set(x.key, n);
  }
  for (const x of sorted(
    list(v.sequences).map((x) => object(x, ['owner', 'value'])),
    (x) => identifier(x.owner),
  )) {
    const n = money(x.value, MAX_U64);
    requireThat(n > 0n && x.owner !== ZERO, 'invalid sequence');
    s.sequences.set(identifier(x.owner), n);
  }
  for (const x of sorted(
    list(v.multisigs).map((x) => object(x, ['id', 'threshold', 'signers'])),
    (x) => identifier(x.id),
  )) {
    const signers = sorted(
        list(x.signers).map((x) => identifier(x)),
        (x) => x,
      ),
      threshold = natural(x.threshold, signers.length);
    requireThat(signers.length > 0 && signers.length <= 100 && threshold > 0, 'invalid multisig');
    s.multisigs.set(identifier(x.id), { threshold, signers });
  }
  for (const x of sorted(
    list(v.tickets).map((x) =>
      object(x, [
        'key',
        'multisig',
        'proposal',
        'seller',
        'callHex',
        'createdHeight',
        'status',
        'settlement',
      ]),
    ),
    (x) => String(x.key),
  )) {
    const multisig = identifier(x.multisig),
      proposal = natural(x.proposal, 0xffffffff),
      seller = identifier(x.seller);
    requireThat(
      x.key === `${multisig}:${proposal}` && s.multisigs.has(multisig),
      'invalid ticket identity',
    );
    requireThat(typeof x.callHex === 'string', 'ticket call required');
    const call = parseCall(fromHex(x.callHex));
    requireThat(call.kind === 'remark' && !call.event, 'invalid offer call');
    const e = decode(fromHex(call.payload));
    requireThat(
      e.genesis === genesis && e.op.kind === 'offer' && s.assets.has(e.op.asset),
      'invalid offer',
    );
    requireThat(
      e.op.fee === saleFee(e.op.price) && e.op.feeTo === QLYPHS_FEE_ACCOUNT,
      'offer without the Qlyphs sale fee',
    );
    const createdHeight = natural(x.createdHeight, height);
    requireThat(['locked', 'settled', 'released'].includes(String(x.status)), 'ticket status');
    requireThat((x.status === 'settled') === (x.settlement !== null), 'settlement status');
    if (x.settlement !== null) identifier(x.settlement);
    if (x.status === 'locked') requireThat(height <= e.op.expiry, 'expired live reservation');
    const t: Ticket = {
      key: String(x.key),
      multisig,
      proposal,
      seller,
      callHex: x.callHex,
      createdHeight,
      status: x.status as Ticket['status'],
      offer: e.op,
      ...(x.settlement !== null ? { settlement: String(x.settlement) } : {}),
    };
    s.tickets.set(t.key, t);
  }
  for (const x of sorted(
    list(v.symbols).map((x) => object(x, ['symbol', 'asset'])),
    (x) => String(x.symbol),
  )) {
    requireThat(typeof x.symbol === 'string' && /^[A-Z0-9]{1,12}$/.test(x.symbol), 'symbol');
    s.symbols.set(x.symbol, identifier(x.asset, 40));
  }
  let lastNumber = 0;
  for (const raw of list(v.inscriptions)) {
    const x = object(raw, ['number', 'id', 'creator', 'contentType', 'content', 'height', 'index']);
    const number = natural(x.number);
    requireThat(number > lastNumber, 'duplicate/unsorted inscription');
    lastNumber = number;
    const id = identifier(x.id, 40),
      creator = identifier(x.creator);
    const d = definitions.get(id);
    requireThat(
      d && d.contentType === x.contentType && d.content === x.content,
      'inscription/definition mismatch',
    );
    s.inscriptions.set(id, {
      id,
      number,
      creator,
      contentType: d.contentType,
      content: d.content,
      height: natural(x.height, height),
      index: natural(x.index, 0xffffffff),
    });
  }
  requireThat(definitions.size === s.inscriptions.size, 'inscription/definition mismatch');
  assertInvariants(s, true, rules);
  requireThat(bounds.sameText(snapshot(s, genesis), input), 'noncanonical snapshot');
  return s;
}
export interface TrustKey {
  operator: string;
  keyId: string;
  publicKey: string;
  notBefore: number;
  notAfter: number;
  revoked: boolean;
}
export interface Policy {
  format: 1;
  version: number;
  genesis: string;
  activation: { height: number; hash: string };
  runtimeHash: string;
  rulesHash: string;
  requiredOperators: string[];
  keys: TrustKey[];
  validUntil: number;
  /** Per operator, the fingerprint of the witness implementation this policy approves: its block
   * and event decoding. A witness refuses to serve under a policy that names another. */
  implementations?: Record<string, string>;
}
/** A trust policy exactly as wallets and witnesses accept it. On mainnet, a policy exists only
 * once the activation is reviewed (`reviewed`, a parameter for tests); it must start at QLYP's
 * activation block and name the witnesses' implementations. */
export function policy(
  input: unknown,
  now = Date.now(),
  reviewed: boolean = mainnetReviewed(),
): Policy {
  const fields = [
    'format',
    'version',
    'genesis',
    'activation',
    'runtimeHash',
    'rulesHash',
    'requiredOperators',
    'keys',
    'validUntil',
  ];
  const withImplementations =
    !!input && typeof input === 'object' && Object.hasOwn(input, 'implementations');
  const p = object(input, withImplementations ? [...fields, 'implementations'] : fields);
  requireThat(p.format === 1 && natural(p.version) > 0, 'policy version');
  const onMainnet = identifier(p.genesis) === MAINNET;
  requireThat(!onMainnet || !!reviewed, 'mainnet disabled');
  const a = object(p.activation, ['height', 'hash']);
  natural(a.height, 0xffffffff);
  requireThat(
    !onMainnet || ((a.height as number) > 0 && withImplementations),
    'a mainnet policy needs its activation block and witness fingerprints',
  );
  identifier(a.hash);
  identifier(p.runtimeHash);
  identifier(p.rulesHash, 64);
  requireThat(natural(p.validUntil) > now, 'trust policy expired');
  const operators = list(p.requiredOperators);
  requireThat(
    operators.length >= 2 &&
      operators.length <= 5 &&
      new Set(operators).size === operators.length &&
      operators.every((x) => typeof x === 'string' && /^[a-z0-9-]{1,32}$/.test(x)),
    'two distinct operators required',
  );
  const publicKeys = new Set<string>();
  for (const k of list(p.keys)) {
    const x = object(k, ['operator', 'keyId', 'publicKey', 'notBefore', 'notAfter', 'revoked']);
    requireThat(operators.includes(x.operator) && typeof x.revoked === 'boolean', 'policy key');
    const pk = identifier(x.publicKey, 2592);
    requireThat(x.keyId === keyId(pk) && !publicKeys.has(pk), 'key substitution/duplicate');
    publicKeys.add(pk);
    requireThat(natural(x.notBefore) < natural(x.notAfter), 'key validity');
  }
  requireThat(list(p.keys).length <= 16, 'too many keys');
  if (withImplementations) {
    const impl = object(p.implementations, operators as string[]);
    for (const op of operators as string[]) identifier(impl[op], 64);
  }
  for (const op of operators)
    requireThat(
      (p.keys as TrustKey[]).some(
        (k) => k.operator === op && !k.revoked && k.notBefore <= now && now < k.notAfter,
      ),
      'no live key for operator',
    );
  return structuredClone(p) as unknown as Policy;
}
export interface Statement {
  format: 1;
  protocol: typeof PROTOCOL;
  policyVersion: number;
  genesis: string;
  activation: { height: number; hash: string };
  runtimeHash: string;
  rulesHash: string;
  height: number;
  blockHash: string;
  parentHash: string;
  stateRoot: string;
  challenge: string;
  issuedAt: number;
  expiresAt: number;
  operator: string;
  keyId: string;
}
export interface Attestation {
  statement: Statement;
  signature: string;
}
/** The exact fields of a state (or tip) statement. */
const STATEMENT_FIELDS = [
  'format',
  'protocol',
  'policyVersion',
  'genesis',
  'activation',
  'runtimeHash',
  'rulesHash',
  'height',
  'blockHash',
  'parentHash',
  'stateRoot',
  'challenge',
  'issuedAt',
  'expiresAt',
  'operator',
  'keyId',
];
/** What every QPA1 statement shares, whatever it signs: format, protocol, and the trusted policy's
 * version, network, activation, runtime and rules. */
type PolicyFields = Pick<
  Statement,
  'format' | 'protocol' | 'policyVersion' | 'genesis' | 'activation' | 'runtimeHash' | 'rulesHash'
>;
/** Refuses a statement made under another policy, network, runtime or rules. */
export function checkStatementPolicy(s: PolicyFields, p: Policy): void {
  requireThat(
    s.format === 1 &&
      s.protocol === PROTOCOL &&
      s.policyVersion === p.version &&
      s.genesis === p.genesis &&
      canonical(s.activation) === canonical(p.activation) &&
      s.runtimeHash === p.runtimeHash &&
      s.rulesHash === p.rulesHash,
    'foreign policy/network/runtime/rules',
  );
}
/** Accepts one statement's signature: a bounded lifetime that includes `now`, issued by a required
 * operator not seen yet in this bundle (added to `seen`), under a live key of that operator, and a
 * valid ML-DSA-87 signature over `signed()`, the statement's bytes in its own signing domain. */
export function checkStatementSignature(
  s: Pick<Statement, 'issuedAt' | 'expiresAt' | 'operator' | 'keyId'>,
  signature: unknown,
  p: Policy,
  now: number,
  seen: Set<string>,
  signed: () => Uint8Array,
): void {
  const issued = natural(s.issuedAt),
    expires = natural(s.expiresAt);
  requireThat(
    issued <= now &&
      expires > now &&
      expires > issued &&
      expires - issued <= MAX_TTL_MS &&
      now - issued <= MAX_TTL_MS,
    'stale/future attestation',
  );
  requireThat(
    p.requiredOperators.includes(s.operator) && !seen.has(s.operator),
    'duplicate/untrusted witness',
  );
  seen.add(s.operator);
  const k = p.keys.find((k) => k.keyId === s.keyId && k.operator === s.operator);
  requireThat(
    k && !k.revoked && k.notBefore <= issued && now < k.notAfter && expires <= k.notAfter,
    'unknown/revoked/expired key',
  );
  const sig = fromHex(String(signature), 4627);
  requireThat(ml_dsa87.verify(sig, signed(), fromHex(k.publicKey, 2592)), 'invalid ML-DSA signature');
}
export interface Bundle {
  snapshot: Snapshot;
  attestations: Attestation[];
}
export interface Cursor {
  policyVersion: number;
  height: number;
  blockHash: string;
  stateRoot: string;
}
export function cursorValue(input: unknown): Cursor {
  const c = object(input, ['policyVersion', 'height', 'blockHash', 'stateRoot']);
  requireThat(natural(c.policyVersion) > 0, 'cursor policy');
  return {
    policyVersion: Number(c.policyVersion),
    height: natural(c.height, 0xffffffff),
    blockHash: identifier(c.blockHash),
    stateRoot: identifier(c.stateRoot, 64),
  };
}
export const stateRoot = (v: unknown): string => hash512('Qlyphs/QPA1/state', v);
export const statementBytes = (s: Statement): Uint8Array =>
  enc.encode('Qlyphs/QPA1/statement\0' + canonical(s));
/** A tip statement signs the state at a best block that may still be reorganized. Its own domain
 * keeps it from ever standing in for a finalized statement, and the other way round. */
export const tipStatementBytes = (s: Statement): Uint8Array =>
  enc.encode('Qlyphs/QPA1/tip\0' + canonical(s));
export function verifyBundle(
  input: unknown,
  trusted: Policy,
  challenge: string,
  before: Cursor | null,
  now = Date.now(),
  rules?: Rules,
): { state: State; cursor: Cursor } {
  const { state, cursor } = verifyStatements(input, trusted, challenge, now, statementBytes, rules);
  if (before) {
    before = cursorValue(before);
    requireThat(
      cursor.policyVersion >= before.policyVersion && cursor.height >= before.height,
      'checkpoint/policy rollback',
    );
    if (cursor.height === before.height)
      requireThat(
        cursor.blockHash === before.blockHash && cursor.stateRoot === before.stateRoot,
        'checkpoint equivocation',
      );
  }
  return { state, cursor };
}
/** Both witnesses' tip statements for the state at exactly `block`. A tip state is used for one
 * signature bound to that block (a lot mint's era), never as a finalized checkpoint or cursor. */
export function verifyTipBundle(
  input: unknown,
  trusted: Policy,
  challenge: string,
  block: { height: number; hash: string },
  now = Date.now(),
  rules?: Rules,
): State {
  const { state } = verifyStatements(input, trusted, challenge, now, tipStatementBytes, rules);
  requireThat(state.height === block.height && state.hash === block.hash, 'tip at another block');
  return state;
}
function verifyStatements(
  input: unknown,
  trusted: Policy,
  challenge: string,
  now: number,
  bytes: (s: Statement) => Uint8Array,
  rules?: Rules,
): { state: State; cursor: Cursor } {
  const p = policy(trusted, now);
  identifier(challenge);
  const b = object(input, ['snapshot', 'attestations']);
  requireThat(enc.encode(canonical(b)).length <= MAX_PROOF_BYTES, 'proof too large');
  const snap = snapshotState(b.snapshot, p.genesis, undefined, PROOF_BOUNDS, rules),
    root = stateRoot(b.snapshot);
  requireThat(snap.height >= p.activation.height, 'before activation');
  const attestations = list(b.attestations);
  requireThat(attestations.length === p.requiredOperators.length, 'witness count');
  const seen = new Set<string>();
  let parent: string | null = null;
  for (const raw of attestations) {
    const a = object(raw, ['statement', 'signature']);
    const s = object(a.statement, STATEMENT_FIELDS) as unknown as Statement;
    checkStatementPolicy(s, p);
    requireThat(
      s.height === snap.height &&
        s.blockHash === snap.hash &&
        s.stateRoot === root &&
        s.challenge === challenge,
      'divergent state/challenge',
    );
    identifier(s.parentHash);
    requireThat(parent === null || parent === s.parentHash, 'divergent parent');
    parent = s.parentHash;
    checkStatementSignature(s, a.signature, p, now, seen, () => bytes(s));
  }
  const cursor = {
    policyVersion: p.version,
    height: snap.height,
    blockHash: snap.hash,
    stateRoot: root,
  };
  return { state: snap, cursor };
}
/** The call must buy exactly the next lot `lot` of `asset` in this attested state, through its
 * current right, and that right must be final. */
export function verifiedProgressiveMint(
  callHex: string,
  owner: string,
  s: State,
  genesis: string,
  asset: string,
  lot: number,
): void {
  identifier(owner);
  requireThat(owner !== ZERO && owner !== QLYPHS_FEE_ACCOUNT, 'invalid minter');
  const next = progressiveLot(s, genesis, asset);
  requireThat(next.lot === BigInt(lot), 'lot is no longer the next lot in attested state');
  requireThat(next.anchor.height <= s.finalized, 'mint right is not finalized');
  requireThat(hex(next.call) === callHex, 'mint differs from the attested right');
}
export function verifiedPurchase(callHex: string, owner: string, s: State): void {
  const call = parseCall(fromHex(callHex));
  requireThat(call.kind === 'batch' && call.calls[0]?.kind === 'approve', 'not canonical purchase');
  const first = call.calls[0],
    t = s.tickets.get(`${first.multisig}:${first.proposal}`);
  requireThat(
    t &&
      t.status === 'locked' &&
      t.offer.buyer === owner &&
      t.createdHeight <= s.finalized &&
      s.height <= t.offer.expiry,
    'not a finalized live reservation for buyer',
  );
  requireThat(hex(callBytes(buyCall(t))) === callHex, 'purchase differs from attested reservation');
}
/** The fee grids of a verified state, for a wallet to price a rate-derived operation at exactly
 * that block. null while the schedule is not active there. */
export function verifiedFeeSchedule(v: { state: State }): {
  current: Grid;
  previous: Grid | null;
  pending: Grid | null;
  height: number;
  hash: string;
} | null {
  const f = v.state.fees;
  if (!f) return null;
  return {
    current: { ...f.current },
    previous: f.previous && { ...f.previous },
    pending: f.pending && { ...f.pending },
    height: v.state.height,
    hash: v.state.hash,
  };
}
