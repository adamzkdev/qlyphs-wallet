/** QPA1 views: the few records one wallet operation reads, with the size of the whole ledger against
 * its admission lines, taken from the state a witness agrees on and signed with the root of that
 * whole state. A view's size depends on its request, never on the size of the state, so the proof a
 * wallet verifies no longer grows with the state; the witnesses that compute views still do, which
 * bounds the operations views carry. Whole snapshots
 * (checkpoint.ts, at most MAX_PROOF_BYTES) remain for purchases, which settle a reservation read from
 * a finalized state. Public-key verification only, like checkpoint.ts: signing keys never enter this
 * module. */
import {
  assetId,
  MAX_U128,
  MAX_U64,
  requireThat,
  ZERO,
} from '../../../../packages/native/src/codec.ts';
import type { Id } from '../../../../packages/native/src/codec.ts';
import { balanceOf, LEDGER_WEIGHTS, ledgerSize } from '../../../../packages/native/src/protocol.ts';
import type {
  Asset,
  JournalEntry,
  LedgerSize,
  State,
} from '../../../../packages/native/src/protocol.ts';
import { backingAt, poolOf } from '../../../../packages/native/src/curve-v3.ts';
import type { CurveV3Rules } from '../../../../packages/native/src/curve-v3.ts';
import {
  CURVE_POLICY,
  checkCurveRules,
  curveDigestLines,
  emptyCurve,
  parseCurveDigestText,
} from '../../../../packages/native/src/curve-v3-reducer.ts';
import type {
  CurvePool,
  CurveState,
  CurveTrade,
  Obligation,
} from '../../../../packages/native/src/curve-v3-reducer.ts';
import type { FeeState } from '../../../../packages/native/src/fee-schedule.ts';
import { assetStatus } from '../../../../packages/native/src/migration.ts';
import type { AssetStatus, Bootstrap } from '../../../../packages/native/src/migration.ts';
import { countHoldings, preCurve } from '../../../../packages/native/src/holdings.ts';
import {
  canonical,
  checkStatementPolicy,
  checkStatementSignature,
  cursorValue,
  feesValue,
  hash512,
  identifier,
  natural,
  object,
  policy,
  bootstrapValue,
  listedValue,
  snapshotAsset,
  snapshotAssetValue,
  snapshotListed,
  snapshotFees,
} from './checkpoint.ts';
import type { Cursor, Policy, Snapshot, SnapshotFees, SnapshotListed, Statement } from './checkpoint.ts';

/** Assets one view request names, at most. */
export const MAX_VIEW_ASSETS = 8;
/** Symbols one view request names, at most. */
export const MAX_VIEW_SYMBOLS = 8;
/** The canonical text of one view, at most. Even with every field at its largest (eight assets, each
 * with an entry carrying a 1 KiB payload, a pool line, three claims and a live rotation, every amount
 * at its maximum) a view stays under 46 KiB, so a witness never has a view it cannot sign. */
export const MAX_VIEW_BYTES = 64 * 1024;
/** The canonical text of a view bundle, at most: the view and one statement per required operator
 * (at most five, under 10.5 KiB each with its signature). It also bounds every reply that carries one:
 * a witness's, the indexer's. */
export const MAX_VIEW_BUNDLE_BYTES = 128 * 1024;

const enc = new TextEncoder();
const bytesOf = (text: string): number => enc.encode(text).length;
const SYMBOL = /^[A-Z0-9]{1,12}$/;
const OUTSIDE = 'read outside the attested view';

/** What one wallet operation asks to read: an owner, the assets it touches and the symbols it
 * claims. Both lists are strictly ascending, so one request has one view. */
export interface ViewRequest {
  owner: Id;
  assets: Id[];
  symbols: string[];
}
function ascending<T extends string>(xs: T[], what: string): T[] {
  for (let i = 1; i < xs.length; i++)
    requireThat(xs[i - 1]! < xs[i]!, `${what} not strictly ascending`);
  return xs;
}
/** A request exactly as witnesses answer it: a non-zero owner, at most MAX_VIEW_ASSETS asset ids and
 * MAX_VIEW_SYMBOLS symbols. */
export function viewRequest(input: unknown): ViewRequest {
  const r = object(input, ['owner', 'assets', 'symbols']);
  const owner = identifier(r.owner);
  requireThat(owner !== ZERO, 'view of the zero account');
  requireThat(Array.isArray(r.assets) && r.assets.length <= MAX_VIEW_ASSETS, 'view assets');
  requireThat(Array.isArray(r.symbols) && r.symbols.length <= MAX_VIEW_SYMBOLS, 'view symbols');
  const assets = ascending(
    r.assets.map((x: unknown) => identifier(x, 40)),
    'view assets',
  );
  const symbols = ascending(
    r.symbols.map((x: unknown) => {
      requireThat(typeof x === 'string' && SYMBOL.test(x), 'view symbol');
      return x;
    }),
    'view symbols',
  );
  return { owner, assets, symbols };
}
/** Puts a request in `url` as `owner`, `assets` and `symbols`, the lists comma-separated and
 * possibly empty. */
export function setViewQuery(url: URL, request: ViewRequest): void {
  const r = viewRequest(request);
  url.searchParams.set('owner', r.owner);
  url.searchParams.set('assets', r.assets.join(','));
  url.searchParams.set('symbols', r.symbols.join(','));
}
/** The request in a URL's query, each parameter exactly once. */
export function parseViewQuery(params: URLSearchParams): ViewRequest {
  const one = (name: string): string => {
    const all = params.getAll(name);
    requireThat(all.length === 1 && all[0]!.length <= 1024, 'view query');
    return all[0]!;
  };
  const list = (text: string): string[] => (text === '' ? [] : text.split(','));
  return viewRequest({
    owner: one('owner'),
    assets: list(one('assets')),
    symbols: list(one('symbols')),
  });
}

/** One requested asset in a view. */
export interface ViewAsset {
  id: Id;
  /** The asset's snapshot entry, or null when no such asset exists. */
  asset: Snapshot['assets'][number] | null;
  /** The owner's balance of it, "0" included. */
  balance: string;
  /** Its curve pool as the pool line of the curve digest text, or null when it has none. */
  pool: string | null;
  /** The key of its pool's live rotation to the successor signers (curve-v3-reducer.ts rotating),
   * exactly while one is live: the pool line does not carry it, since a digest derives it from the
   * attempts, and a wallet must not fund a pool whose balance a rotation is moving. Absent otherwise,
   * so that every other view reads as it did. */
  rotation?: string;
  /** Every claim obligation the pool names (its unpaid-claim slots, in class order), as obligation
   * lines, or null for one the state no longer holds (paid, then pruned). */
  claims: { id: Id; obligation: string | null }[];
}
/** The records one request reads, at one block. Its root (viewRoot) is what a view statement signs,
 * next to the root of the whole state it was read from. */
export interface StateView {
  format: 1;
  height: number;
  hash: Id;
  owner: Id;
  /** The owner's sequence, "0" when the owner has none. */
  sequence: string;
  /** The asset the owner's next DEPLOY creates, with its entry if one already exists (none should). */
  next: { id: Id; asset: Snapshot['assets'][number] | null };
  assets: ViewAsset[];
  /** Each requested symbol and the asset that holds it, or null. */
  symbols: { symbol: string; asset: Id | null }[];
  fees: SnapshotFees | null;
  /** The curve activation, exactly while the curve is active at this block. */
  curve: CurveV3Rules | null;
  /** The whole ledger's records and weight, which its admission lines are measured against
   * (protocol.ts ledgerSize): what a wallet checks before it signs an operation a full ledger would
   * refuse. */
  ledger: LedgerSize;
  /** Exactly while the curve is active: the obligations it owes, which its settlement line is
   * measured against, and the owner's owed sells (docs/native/PROGRESSIVE-MINT-V3.md section 8.3).
   * What a wallet checks before it signs funding that the line would not refund, or a sell or a claim
   * the line would make wait. */
  settlement: ViewSettlement | null;
  /** Exactly while the holdings line applies (a curve on a ledger with history, from its `from`): the
   * whole ledger's holdings of fungible pre-curve assets that the line counts (holdings.ts
   * countHoldings). What a wallet checks before it signs an operation that would add one. Absent
   * otherwise, so that every other view reads as it did. */
  holdings?: number;
  /** Exactly from the token migration's closing height (migration.ts): its heights, and the status of
   * each requested asset and symbol. Absent before, so that every earlier view reads as it did. */
  migration?: ViewMigration;
}
/** The token migration as a view states it: each requested asset's status (and why a listed asset
 * waits, once it may retire), its replacement if it is a listed asset that has one, the listed asset's
 * retirement facts, and a bounded summary of its bootstrap if it is a replacement (never its pending
 * allocations); each requested symbol's listed asset while that symbol is reserved for its
 * replacement. */
export interface ViewMigration {
  close: number;
  m: number;
  assets: {
    id: Id;
    status: AssetStatus;
    reason: string | null;
    replacement: Id | null;
    listed: SnapshotListed | null;
    boot: ViewBootstrap | null;
  }[];
  symbols: { symbol: string; reserved: Id | null }[];
}
/** A replacement's bootstrap as a view summarizes it: its phase, seed, stream generation, committed
 * count and root, how many allocations its current stream holds (`cursor`) and their total
 * (`allocated`), and when it opens. */
export interface ViewBootstrap {
  old: Id;
  phase: Bootstrap['phase'];
  seeded: string;
  seeder: Id | null;
  receipt: { height: number; index: number } | null;
  generation: number;
  count: number;
  cursor: number;
  allocated: string;
  root: Id | null;
  openAt: number | null;
}
const STATUSES: readonly AssetStatus[] = ['live', 'invalid', 'closing', 'not-ready', 'retired', 'reserved', 'seeded', 'distributing', 'complete', 'open'];
const viewBootstrap = (b: Bootstrap): ViewBootstrap => ({
  old: b.old,
  phase: b.phase,
  seeded: String(b.seeded),
  seeder: b.seeder,
  receipt: b.receipt && { height: b.receipt.height, index: b.receipt.index },
  generation: b.generation,
  count: b.count,
  cursor: b.pending.length,
  allocated: String(b.pending.reduce((n, x) => n + x.amount, 0n)),
  root: b.root,
  openAt: b.openAt,
});
/** The migration part of a view of `request` in `s`, present exactly while `s` holds the migration. */
function viewMigration(s: Readonly<State>, request: ViewRequest): ViewMigration | undefined {
  const m = s.migration;
  if (!m) return undefined;
  const boots = [...m.boots];
  return {
    close: m.close,
    m: m.m,
    assets: request.assets.map((id) => {
      const boot = m.boots.get(id);
      const l = m.listed.get(id);
      return {
        id,
        status: assetStatus(s, id),
        reason: l?.reason ?? null,
        replacement: boots.find(([, b]) => b.old === id)?.[0] ?? null,
        listed: l ? snapshotListed(id, l) : null,
        boot: boot ? viewBootstrap(boot) : null,
      };
    }),
    symbols: request.symbols.map((symbol) => ({
      symbol,
      reserved: s.symbols.has(symbol)
        ? null
        : (m.assets.find((id) => m.listed.get(id)?.status === 'retired' && s.assets.get(id)?.definition.symbol === symbol) ?? null),
    })),
  };
}
/** Whether a view of `s` under `curve` states the holdings: exactly while the holdings line applies,
 * which on a ledger with history is while the curve is active and the migration has not closed. */
const statesHoldings = (s: Readonly<State>, curve: CurveV3Rules | null | undefined): boolean =>
  s.curve !== undefined && curve?.lines === 'curve' && s.migration === undefined;
/** The curve's owed obligations and the owner's owed sells, as a view states them. */
export interface ViewSettlement {
  owed: number;
  sells: number;
}

/** One record of the curve digest text, written by curveDigestLines itself, so a view's pool and
 * obligation lines are byte for byte the lines of the digest both implementations compare. */
function lineOf(records: Partial<CurveState>): string {
  const lines = [
    ...curveDigestLines({
      curve: { ...emptyCurve(), ...records },
      balances: new Map(),
    } as unknown as State),
  ];
  requireThat(lines.length === 1, 'one curve record');
  return lines[0]!;
}
const poolLine = (p: CurvePool): string => lineOf({ pools: new Map([[p.asset, p]]) });
/** The claim obligations a pool names: its unpaid-claim slots that hold one, in class order. */
const claimsOf = (p: CurvePool | null | undefined): Id[] =>
  p ? p.claims.filter((x): x is Id => x !== null) : [];
const obligationLine = (o: Obligation): string => lineOf({ obligations: new Map([[o.id, o]]) });

/** The view of `request` in state `s`, read the way a snapshot lists the same records. `rules` is
 * the curve activation the state was reduced under. */
export function buildView(
  s: Readonly<State>,
  genesis: Id,
  rules: CurveV3Rules | null | undefined,
  request: ViewRequest,
): StateView {
  const r = viewRequest(request);
  const c = s.curve;
  requireThat(c === undefined || rules, 'curve state without its activation');
  const entry = (id: Id) => {
    const a = s.assets.get(id);
    return a ? snapshotAsset(id, a, genesis, s.inscriptions.get(id)) : null;
  };
  const sequence = s.sequences.get(r.owner) ?? 0n;
  const next = assetId(r.owner, sequence);
  return {
    format: 1,
    height: s.height,
    hash: s.hash,
    owner: r.owner,
    sequence: String(sequence),
    next: { id: next, asset: entry(next) },
    assets: r.assets.map((id) => {
      const pool = c?.pools.get(id);
      return {
        id,
        asset: entry(id),
        balance: String(balanceOf(s as State, id, r.owner)),
        pool: pool ? poolLine(pool) : null,
        claims: claimsOf(pool).map((claim) => {
          const o = c!.obligations.get(claim);
          return { id: claim, obligation: o ? obligationLine(o) : null };
        }),
        ...(pool?.rotation !== undefined ? { rotation: pool.rotation } : {}),
      };
    }),
    symbols: r.symbols.map((symbol) => ({ symbol, asset: s.symbols.get(symbol) ?? null })),
    fees: s.fees && snapshotFees(s.fees),
    curve:
      c && rules
        ? {
            from: rules.from,
            operator: rules.operator,
            witnesses: [rules.witnesses[0], rules.witnesses[1]],
            // The whole activation, its fixed fees included, as the Python witness states it: both
            // must state one view, and a wallet checks the fees it prices against these.
            ...(rules.fees ? { fees: { from: rules.fees.from, deploy: rules.fees.deploy, inscribe: rules.fees.inscribe } } : {}),
            // A curve on a ledger with history: what a wallet must not sign (token creation off the
            // curve, offers of curve tokens) and the pilot it may meet.
            ...(rules.lines ? { lines: rules.lines, exclusive: rules.exclusive, curveOffers: rules.curveOffers } : {}),
            ...(rules.pilot
              ? { pilot: { deployers: [...rules.pilot.deployers], poolIntake: rules.pilot.poolIntake, totalIntake: rules.pilot.totalIntake } }
              : {}),
            // The signers a pool may rotate to, and the charge a refund from a live pool carries: a
            // wallet derives a rotated pool's address from the first and checks both against its own.
            ...(rules.successor
              ? { successor: { operator: rules.successor.operator, witnesses: [rules.successor.witnesses[0], rules.successor.witnesses[1]] } }
              : {}),
            ...(rules.refundCharge ? { refundCharge: true } : {}),
          }
        : null,
    ledger: ledgerSize(s),
    settlement: c && rules ? { owed: c.owedCount, sells: c.owedSells.get(r.owner) ?? 0 } : null,
    ...(s.migration ? { migration: viewMigration(s, r)! } : {}),
    ...(statesHoldings(s, rules) ? { holdings: countHoldings(s) } : {}),
  };
}
/** The commitment a view statement signs: SHA-512 over its own domain and the canonical view. */
export const viewRoot = (view: unknown): string => hash512('Qlyphs/QPA1/view-root', view);
/** The canonical view's length in bytes. */
export const viewBytes = (view: unknown): number => bytesOf(canonical(view));

/** A view statement: a state statement's fields, plus whether the view is of a finalized checkpoint
 * or of a best block that may still be reorganized, and the view's root. Its stateRoot is the root of
 * the whole state the view was read from, so anyone holding that snapshot can check it. */
export interface ViewStatement extends Statement {
  finality: 'final' | 'tip';
  viewRoot: string;
}
const VIEW_STATEMENT_FIELDS = [
  'format',
  'protocol',
  'policyVersion',
  'genesis',
  'activation',
  'runtimeHash',
  'rulesHash',
  'finality',
  'height',
  'blockHash',
  'parentHash',
  'stateRoot',
  'viewRoot',
  'challenge',
  'issuedAt',
  'expiresAt',
  'operator',
  'keyId',
];
/** A view statement signs under its own domain, never interchangeable with a state or tip
 * statement (checkpoint.ts statementBytes, tipStatementBytes). */
export const viewStatementBytes = (s: ViewStatement): Uint8Array =>
  enc.encode('Qlyphs/QPA1/view\0' + canonical(s));
export interface ViewAttestation {
  statement: ViewStatement;
  signature: string;
}
export interface ViewBundle {
  view: StateView;
  attestations: ViewAttestation[];
}

/** A view's records as the wallet reads them. */
interface DecodedView {
  height: number;
  hash: Id;
  owner: Id;
  sequence: bigint;
  next: { id: Id; asset: Asset | null };
  assets: {
    id: Id;
    asset: Asset | null;
    balance: bigint;
    /** Its pool, with the key of the pool's live rotation (CurvePool.rotation) when the view states one. */
    pool: CurvePool | null;
    claims: { id: Id; obligation: Obligation | null }[];
  }[];
  symbols: { symbol: string; asset: Id | null }[];
  fees: FeeState | null;
  curve: CurveV3Rules | null;
  ledger: LedgerSize;
  settlement: ViewSettlement | null;
  holdings: number | null;
  migration: ViewMigration | null;
}
/** A view's migration part, decoded strictly against its request and written back canonically. */
function migrationViewValue(raw: unknown, request: ViewRequest, height: number): ViewMigration {
  const x = object(raw, ['close', 'm', 'assets', 'symbols']);
  const close = natural(x.close, height);
  const m = natural(x.m, 0xffffffff);
  requireThat(m > close, 'view migration');
  requireThat(Array.isArray(x.assets) && x.assets.length === request.assets.length, 'view does not answer its request');
  const assets = (x.assets as unknown[]).map((raw, i) => {
    const a = object(raw, ['id', 'status', 'reason', 'replacement', 'listed', 'boot']);
    const id = request.assets[i]!;
    requireThat(a.id === id && STATUSES.includes(a.status as AssetStatus), 'view migration');
    requireThat(a.reason === null || typeof a.reason === 'string', 'view migration');
    let listed: SnapshotListed | null = null;
    if (a.listed !== null) {
      const l = listedValue(a.listed, height);
      requireThat(l[0] === id && l[1].reason === a.reason, 'view migration');
      listed = snapshotListed(id, l[1]);
    } else requireThat(a.reason === null, 'view migration');
    let boot: ViewBootstrap | null = null;
    if (a.boot !== null) {
      const b = object(a.boot, ['old', 'phase', 'seeded', 'seeder', 'receipt', 'generation', 'count', 'cursor', 'allocated', 'root', 'openAt']);
      const [, value] = bootstrapValue({
        asset: id, old: b.old, phase: b.phase, seeded: b.seeded, seeder: b.seeder, receipt: b.receipt, generation: b.generation,
        count: b.count, root: b.root, running: b.root, pending: [], openAt: b.openAt,
      });
      const cursor = natural(b.cursor, value.count);
      const allocated = BigInt(String(b.allocated));
      requireThat(String(allocated) === b.allocated && allocated <= value.seeded && (cursor > 0 || allocated === 0n), 'view migration');
      boot = { ...viewBootstrap(value), cursor, allocated: String(allocated) };
    }
    return {
      id,
      status: a.status as AssetStatus,
      reason: a.reason as string | null,
      replacement: a.replacement === null ? null : identifier(a.replacement, 40),
      listed,
      boot,
    };
  });
  requireThat(Array.isArray(x.symbols) && x.symbols.length === request.symbols.length, 'view does not answer its request');
  const symbols = (x.symbols as unknown[]).map((raw, i) => {
    const y = object(raw, ['symbol', 'reserved']);
    requireThat(y.symbol === request.symbols[i], 'view does not answer its request');
    return { symbol: y.symbol as string, reserved: y.reserved === null ? null : identifier(y.reserved, 40) };
  });
  const out = { close, m, assets, symbols };
  requireThat(canonical(out) === canonical(raw), 'noncanonical view');
  return out;
}
const amount = (v: unknown, max: bigint): bigint => {
  requireThat(typeof v === 'string' && /^(0|[1-9][0-9]{0,38})$/.test(v), 'view amount');
  const n = BigInt(v);
  requireThat(n <= max, 'view amount');
  return n;
};
/** An asset entry, or null; refused unless it is the canonical entry of the asset it decodes to. */
function entryValue(raw: unknown, id: Id, genesis: Id, height: number): Asset | null {
  if (raw === null) return null;
  const e = snapshotAssetValue(raw, genesis, height);
  requireThat(e.id === id, 'view entry of another asset');
  requireThat(
    canonical(snapshotAsset(id, e.asset, genesis, e.inscription ?? undefined)) === canonical(raw),
    'noncanonical view',
  );
  return e.asset;
}
/** One curve line of the given kind, parsed by the reducer's own reader and refused unless it is the
 * line that record writes back. */
function curveLine(raw: unknown, kind: 'pool' | 'obl'): CurveState {
  requireThat(
    typeof raw === 'string' &&
      raw.length <= 4096 &&
      raw.startsWith(kind + '|') &&
      !raw.includes('\n'),
    'view curve record',
  );
  return parseCurveDigestText(raw);
}
function poolValue(raw: unknown, asset: Id, held: Asset | null): CurvePool {
  const c = curveLine(raw, 'pool');
  const p = c.pools.get(asset);
  requireThat(c.pools.size === 1 && p, 'view pool of another asset');
  requireThat(poolLine(p) === raw, 'noncanonical view');
  // The checks of assertCurveInvariants that this one pool and its asset decide by themselves.
  requireThat(
    p.cash + p.lost === p.backing + p.owed + p.fees[0] + p.fees[1] + p.fees[2],
    'pool conservation invariant',
  );
  requireThat(
    p.fees.every((f) => f >= 0n) && p.backing >= 0n && (p.cash >= 0n || p.halted),
    'pool sign invariant',
  );
  if (p.live)
    requireThat(
      held &&
        held.definition.policy === CURVE_POLICY &&
        held.minted === p.sold &&
        p.backing === backingAt(p.sold),
      'curve supply invariant',
    );
  else
    requireThat(
      (!held || held.definition.policy !== CURVE_POLICY) && p.sold === 0n && p.backing === 0n,
      'void pool invariant',
    );
  return p;
}
/** The key of a pool's live rotation as a view states it: only beside the pool it rotates, a live
 * pool still at its own address under the view's curve signers (a rotation starts nowhere else), and
 * exactly the key the reducer gives that attempt (attemptKey: the pool's address and a 32-bit
 * proposal index, in decimal without leading zeros). */
function rotationValue(raw: unknown, pool: CurvePool | null, genesis: Id, curve: CurveV3Rules): string {
  requireThat(pool !== null, 'view rotation without its pool');
  const m = typeof raw === 'string' ? /^(0x[0-9a-f]{64}):(0|[1-9][0-9]{0,9})$/.exec(raw) : null;
  requireThat(m !== null && Number(m[2]) <= 0xffffffff, 'view rotation key');
  requireThat(
    pool.live && m![1] === pool.address && pool.address === poolOf(genesis, pool.asset, curve).address,
    'view rotation of another pool',
  );
  return raw as string;
}
function obligationValue(raw: unknown, id: Id, asset: Id): Obligation {
  const c = curveLine(raw, 'obl');
  const o = c.obligations.get(id);
  requireThat(
    c.obligations.size === 1 && o && o.asset === asset,
    'view obligation of another claim',
  );
  requireThat(obligationLine(o) === raw, 'noncanonical view');
  return o;
}
/** Decodes a view strictly: exactly the records `request` asks for, each in canonical form, and
 * consistent with one another where they meet (an asset's balance within its supply, a pool within
 * the invariants it decides alone, the claims its pool names and no others). */
export function decodeView(input: unknown, genesis: Id, request: ViewRequest): DecodedView {
  const migrating = input !== null && typeof input === 'object' && 'migration' in input;
  const holding = input !== null && typeof input === 'object' && 'holdings' in input;
  const v = object(input, [
    ...(migrating ? ['migration'] : []),
    ...(holding ? ['holdings'] : []),
    'format',
    'height',
    'hash',
    'owner',
    'sequence',
    'next',
    'assets',
    'symbols',
    'fees',
    'curve',
    'ledger',
    'settlement',
  ]);
  requireThat(v.format === 1, 'view format');
  const height = natural(v.height, 0xffffffff);
  const hash = identifier(v.hash);
  requireThat(v.owner === request.owner, 'view of another owner');
  const sequence = amount(v.sequence, MAX_U64);
  const n = object(v.next, ['id', 'asset']);
  requireThat(n.id === assetId(request.owner, sequence), 'view of another next asset');
  const next = { id: n.id as Id, asset: entryValue(n.asset, n.id as Id, genesis, height) };
  const curve = v.curve === null ? null : checkCurveRules(v.curve);
  if (curve) {
    requireThat(canonical(curve) === canonical(v.curve), 'noncanonical view');
    requireThat(curve.from <= height, 'view of a curve not active yet');
  }
  requireThat(
    Array.isArray(v.assets) && v.assets.length === request.assets.length,
    'view does not answer its request',
  );
  const assets = v.assets.map((raw: unknown, i: number) => {
    const rotates = raw !== null && typeof raw === 'object' && 'rotation' in raw;
    const x = object(raw, ['id', 'asset', 'balance', 'pool', 'claims', ...(rotates ? ['rotation'] : [])]);
    const id = request.assets[i]!;
    requireThat(x.id === id, 'view does not answer its request');
    const asset = entryValue(x.asset, id, genesis, height);
    // The next asset may be requested as well: both answers come from one state.
    if (id === next.id)
      requireThat(canonical(x.asset) === canonical(n.asset), 'view answers one asset twice');
    const balance = amount(x.balance, MAX_U128);
    requireThat(
      balance === 0n || (asset !== null && balance <= asset.minted),
      'view balance beyond the supply',
    );
    requireThat(x.pool === null || curve !== null, 'view pool while the curve is not active');
    const pool = x.pool === null ? null : poolValue(x.pool, id, asset);
    if (rotates) {
      const key = rotationValue(x.rotation, pool, genesis, curve!);
      pool!.rotation = key;
    }
    const named = claimsOf(pool);
    requireThat(
      Array.isArray(x.claims) && x.claims.length === named.length,
      'view claims differ from its pool',
    );
    const claims = x.claims.map((r: unknown, k: number) => {
      const c = object(r, ['id', 'obligation']);
      const claim = named[k]!;
      requireThat(c.id === claim, 'view claims differ from its pool');
      return {
        id: claim,
        obligation: c.obligation === null ? null : obligationValue(c.obligation, claim, id),
      };
    });
    return { id, asset, balance, pool, claims };
  });
  requireThat(
    Array.isArray(v.symbols) && v.symbols.length === request.symbols.length,
    'view does not answer its request',
  );
  const symbols = v.symbols.map((raw: unknown, i: number) => {
    const x = object(raw, ['symbol', 'asset']);
    const symbol = request.symbols[i]!;
    requireThat(x.symbol === symbol, 'view does not answer its request');
    return { symbol, asset: x.asset === null ? null : identifier(x.asset, 40) };
  });
  const fees = feesValue(v.fees, height);
  requireThat(
    fees === null || canonical(snapshotFees(fees)) === canonical(v.fees),
    'noncanonical view',
  );
  const ledger = ledgerValue(v.ledger, shownLedger(sequence, next, assets, symbols));
  const settlement = settlementValue(v.settlement, curve, assets);
  const migration = migrating ? migrationViewValue(v.migration, request, height) : null;
  const holdings = holdingsValue(holding ? v.holdings : undefined, curve, assets, migration);
  return {
    migration,
    holdings,
    height,
    hash,
    owner: request.owner,
    sequence,
    next,
    assets,
    symbols,
    fees,
    curve,
    ledger,
    settlement,
  };
}
/** The curve's owed obligations as a view states them: present exactly while the curve is, never
 * fewer than the owed claims the view itself shows, and never fewer owed obligations than the
 * owner's owed sells. */
function settlementValue(
  raw: unknown,
  curve: CurveV3Rules | null,
  assets: { claims: { obligation: Obligation | null }[] }[],
): ViewSettlement | null {
  if (curve === null) {
    requireThat(raw === null, 'view settlement while the curve is not active');
    return null;
  }
  const x = object(raw, ['owed', 'sells']);
  const owed = natural(x.owed, 0xffffffff),
    sells = natural(x.sells, 0xffffffff);
  const shown = assets.reduce((n, a) => n + a.claims.filter((c) => c.obligation?.status === 'owed').length, 0);
  requireThat(owed >= shown && owed >= sells, 'view settlement');
  return { owed, sells };
}
/** The holdings a view states: present exactly while the holdings line applies (a curve on a ledger
 * with history, until the migration closes), and never fewer than the owner's own balances of
 * fungible pre-curve assets the view shows. */
function holdingsValue(
  raw: unknown,
  curve: CurveV3Rules | null,
  assets: { asset: Asset | null; balance: bigint }[],
  migration: ViewMigration | null,
): number | null {
  if (curve?.lines !== 'curve' || migration !== null) {
    requireThat(raw === undefined, 'view holdings without the holdings line');
    return null;
  }
  requireThat(raw !== undefined, 'view without its holdings');
  const n = natural(raw, 0xffffffff);
  const shown = assets.filter((a) => a.balance > 0n && preCurve(a.asset ?? undefined)).length;
  requireThat(n >= shown, 'view holdings');
  return n;
}
/** The lightest and the heaviest record of the ledger, by weight. */
const LIGHTEST = Math.min(...Object.values(LEDGER_WEIGHTS));
const HEAVIEST = Math.max(...Object.values(LEDGER_WEIGHTS));
/** The ledger records a view shows, with their weight: the owner's sequence, each asset entry and the
 * inscription an inscription's entry comes with, each balance and each held symbol. */
function shownLedger(
  sequence: bigint,
  next: { id: Id; asset: Asset | null },
  assets: { id: Id; asset: Asset | null; balance: bigint }[],
  symbols: { asset: Id | null }[],
): LedgerSize {
  let records = 0,
    weight = 0;
  const add = (w: number): void => {
    records++;
    weight += w;
  };
  if (sequence > 0n) add(LEDGER_WEIGHTS.sequences);
  // The next asset may be requested as well: one entry, counted once.
  const entries = new Map<Id, Asset>();
  if (next.asset) entries.set(next.id, next.asset);
  for (const a of assets) if (a.asset) entries.set(a.id, a.asset);
  for (const a of entries.values()) {
    add(LEDGER_WEIGHTS.assets);
    if (a.definition.policy === 'inscription') add(LEDGER_WEIGHTS.inscriptions);
  }
  for (const a of assets) if (a.balance > 0n) add(LEDGER_WEIGHTS.balances);
  for (const x of symbols) if (x.asset !== null) add(LEDGER_WEIGHTS.symbols);
  return { records, weight };
}
/** The ledger's size as a view states it, refused unless every record can weigh what the size says
 * and the ledger holds at least the records the view shows. */
function ledgerValue(raw: unknown, shown: LedgerSize): LedgerSize {
  const l = object(raw, ['records', 'weight']);
  const records = natural(l.records, 0xffffffff),
    weight = natural(l.weight);
  requireThat(weight >= records * LIGHTEST && weight <= records * HEAVIEST, 'view ledger size');
  requireThat(records >= shown.records && weight >= shown.weight, 'view ledger size');
  return { records, weight };
}

/** A map that answers only the keys a view covers. Reading any other key, its size or its entries,
 * and any write, is a read outside the view: a wallet defect, refused, never answered as an absent
 * record. Being a proxy, it cannot be cloned either (structuredClone refuses it), so no copy can drop
 * the restriction. */
function covered<K, V>(name: string, entries: Iterable<readonly [K, V | undefined]>): Map<K, V> {
  const known = new Map<K, V | undefined>(entries);
  const read = (key: K): V | undefined => {
    requireThat(known.has(key), `${OUTSIDE}: ${name}`);
    return known.get(key);
  };
  const methods: Record<'get' | 'has', unknown> = {
    get: read,
    has: (key: K) => read(key) !== undefined,
  };
  const refuse = (): never => {
    throw new Error(`${OUTSIDE}: ${name}`);
  };
  return new Proxy(new Map<K, V>(), {
    get: (_, property) => (property === 'get' || property === 'has' ? methods[property] : refuse()),
    set: refuse,
    defineProperty: refuse,
    deleteProperty: refuse,
    ownKeys: refuse,
    getOwnPropertyDescriptor: refuse,
  });
}
/** A State that holds exactly the view's records: reviewCurve and the fee quote read it like the
 * whole state, and any read outside the view throws. */
function viewState(v: DecodedView): State {
  const refuse = (what: string): never => {
    throw new Error(`${OUTSIDE}: ${what}`);
  };
  const pools: [Id, CurvePool | undefined][] = v.assets.map((a) => [a.id, a.pool ?? undefined]);
  const obligations: [Id, Obligation | undefined][] = v.assets.flatMap((a) =>
    a.claims.map((c): [Id, Obligation | undefined] => [c.id, c.obligation ?? undefined]),
  );
  // The settlement line's counts read as the whole state holds them: the owed obligations, and the
  // owner's owed sells, the only seller a view answers for.
  const settlement = v.settlement ?? { owed: 0, sells: 0 };
  const curveView = (c: CurveState): CurveState => {
    // A view carries no pilot's total intake: a check that needs it fails rather than guesses.
    if (v.curve?.pilot) Object.defineProperty(c, 'intake', { enumerable: true, get: (): bigint => refuse('curve pilot intake') });
    return Object.freeze(c);
  };
  const curve: CurveState | undefined = v.curve
    ? curveView({
        pools: covered('curve pools', pools),
        byAddress: covered<Id, Id>('curve pool addresses', []),
        obligations: covered('curve obligations', obligations),
        attempts: covered<string, never>('curve attempts', []),
        get trades(): CurveTrade[] {
          return refuse('curve trades');
        },
        owedCount: settlement.owed,
        owedSells: covered<Id, number>('curve owed sells', [[v.owner, settlement.sells > 0 ? settlement.sells : undefined]]),
        get excluded(): bigint {
          return refuse('curve excluded funding');
        },
      })
    : undefined;
  const assets: [Id, Asset | undefined][] = [
    [v.next.id, v.next.asset ?? undefined],
    ...v.assets.map((a): [Id, Asset | undefined] => [a.id, a.asset ?? undefined]),
  ];
  const state = {
    height: v.height,
    hash: v.hash,
    get finalized(): number {
      return refuse('finality');
    },
    sequences: covered('sequences', [[v.owner, v.sequence > 0n ? v.sequence : undefined]]),
    assets: covered('assets', assets),
    balances: covered(
      'balances',
      v.assets.map((a): [string, bigint | undefined] => [
        `${a.id}:${v.owner}`,
        a.balance > 0n ? a.balance : undefined,
      ]),
    ),
    multisigs: covered<Id, never>('multisigs', []),
    tickets: covered<string, never>('tickets', []),
    symbols: covered(
      'symbols',
      v.symbols.map((x): [string, Id | undefined] => [x.symbol, x.asset ?? undefined]),
    ),
    inscriptions: covered<Id, never>('inscriptions', []),
    get nextInscription(): number {
      return refuse('inscription counter');
    },
    fees: v.fees,
    get journal(): JournalEntry[] {
      return refuse('journal');
    },
    ...(curve ? { curve } : {}),
  };
  // A view carries the migration's status of what it answers, not its state: a reducer read of the
  // migration fails rather than guesses.
  if (v.migration) Object.defineProperty(state, 'migration', { enumerable: true, get: (): never => refuse('migration') });
  return Object.freeze(state) as unknown as State;
}

/** What the wallet expects of a view bundle: a tip view of exactly `block`, or a finalized view
 * that does not roll back or contradict the wallet's high-water cursor `before`. */
export type ViewExpectation =
  | { finality: 'tip'; block: { height: number; hash: string } }
  | { finality: 'final'; before: Cursor | null };
export interface VerifiedView {
  /** The view's records as a State that refuses every other read. */
  state: State;
  /** The block and the root of the whole state every statement signs. */
  cursor: Cursor;
  /** The block's parent, as every statement signs it. */
  parent: string;
  /** The curve activation the witnesses read the state under, while it is active. */
  curve: CurveV3Rules | null;
  /** The whole ledger's records and weight, as every statement signs them with the view. */
  ledger: LedgerSize;
  /** The curve's owed obligations and the owner's owed sells, while the curve is active. */
  settlement: ViewSettlement | null;
  /** The ledger's holdings that the holdings line counts, as every statement signs them with the view,
   * exactly while that line applies; null otherwise. The count can change before an operation is
   * included: it is a reading, not a reservation. */
  holdings: number | null;
  /** The token migration's status of the requested assets and symbols, as every statement signs it
   * with the view, exactly from its closing height; null before. */
  migration: ViewMigration | null;
}
/** Every required witness's statement of the same view of the same state, at one block, for this
 * request and challenge, within the lifetime, keys and policy the wallet compiled in. */
export function verifyViewBundle(
  input: unknown,
  trusted: Policy,
  challenge: string,
  request: ViewRequest,
  expect: ViewExpectation,
  now = Date.now(),
): VerifiedView {
  const p = policy(trusted, now);
  identifier(challenge);
  const r = viewRequest(request);
  const b = object(input, ['view', 'attestations']);
  requireThat(bytesOf(canonical(b)) <= MAX_VIEW_BUNDLE_BYTES, 'view bundle too large');
  requireThat(viewBytes(b.view) <= MAX_VIEW_BYTES, 'view too large');
  const v = decodeView(b.view, p.genesis, r);
  requireThat(v.height >= p.activation.height, 'before activation');
  const root = viewRoot(b.view);
  requireThat(
    Array.isArray(b.attestations) && b.attestations.length === p.requiredOperators.length,
    'witness count',
  );
  const seen = new Set<string>();
  let parent: string | null = null,
    state: string | null = null;
  for (const raw of b.attestations as unknown[]) {
    const a = object(raw, ['statement', 'signature']);
    const s = object(a.statement, VIEW_STATEMENT_FIELDS) as unknown as ViewStatement;
    checkStatementPolicy(s, p);
    requireThat(s.finality === expect.finality, 'view of another finality');
    requireThat(
      s.height === v.height &&
        s.blockHash === v.hash &&
        s.viewRoot === root &&
        s.challenge === challenge,
      'divergent view/challenge',
    );
    // Both witnesses must have read the view from the same whole state.
    identifier(s.stateRoot, 64);
    requireThat(state === null || state === s.stateRoot, 'divergent state');
    state = s.stateRoot;
    identifier(s.parentHash);
    requireThat(parent === null || parent === s.parentHash, 'divergent parent');
    parent = s.parentHash;
    checkStatementSignature(s, a.signature, p, now, seen, () => viewStatementBytes(s));
  }
  const cursor: Cursor = {
    policyVersion: p.version,
    height: v.height,
    blockHash: v.hash,
    stateRoot: state!,
  };
  if (expect.finality === 'tip')
    requireThat(
      v.height === expect.block.height && v.hash === expect.block.hash,
      'view at another block',
    );
  else if (expect.before) {
    const before = cursorValue(expect.before);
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
  return {
    state: viewState(v),
    cursor,
    parent: parent!,
    curve: v.curve,
    ledger: { ...v.ledger },
    settlement: v.settlement && { ...v.settlement },
    holdings: v.holdings,
    migration: v.migration,
  };
}
