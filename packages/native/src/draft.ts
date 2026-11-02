/** Copy-on-write drafts of the replay state: one receipt, or one operation inside it, is applied to
 * a draft that reads through to the state and copies only the records it touches. The draft is then
 * committed, or dropped and the state is exactly as it was. Nothing is copied that the receipt does
 * not touch, so its cost does not grow with the history behind it. */
import { appendTrade } from './curve-v3-reducer.ts';
import type { Attempt, CurvePool, CurveState, Obligation } from './curve-v3-reducer.ts';
import type { Bootstrap, MigrationState } from './migration.ts';
import type { Asset, Inscription, State, Ticket } from './protocol.ts';

const DELETED: unique symbol = Symbol('deleted');

/** A reducer asked a draft for something only the whole state can answer (an iteration, a clear,
 * a change of block). That is a defect of the reducer, never a verdict on the operation: every
 * caller rethrows it, so the block is refused instead of being read differently. */
export class DraftFault extends Error {}
const fault = (what: string): never => {
  throw new DraftFault(`a draft cannot ${what}`);
};

/** A Map that reads through to `base` and keeps its own changes. Records (objects) are copied the
 * first time they are read, because the reducers mutate what they read; plain values are not. */
export class DraftMap<K, V> extends Map<K, V> {
  readonly #base: Map<K, V>;
  readonly #copy: ((v: V) => V) | null;
  readonly #delta = new Map<K, V | typeof DELETED>();
  /** Base keys deleted and set again: Map.set would move them to the end, and so does commit. */
  readonly #moved = new Set<K>();
  constructor(base: Map<K, V>, copy: ((v: V) => V) | null) {
    super();
    this.#base = base;
    this.#copy = copy;
  }
  /** The current value without copying it: for checks that only read. */
  peek(key: K): V | undefined {
    if (this.#delta.has(key)) {
      const v = this.#delta.get(key);
      return v === DELETED ? undefined : v;
    }
    return this.#base instanceof DraftMap ? (this.#base as DraftMap<K, V>).peek(key) : this.#base.get(key);
  }
  override get(key: K): V | undefined {
    if (this.#delta.has(key)) {
      const v = this.#delta.get(key);
      return v === DELETED ? undefined : v;
    }
    const v = this.#base.get(key);
    if (v === undefined || this.#copy === null) return v;
    const own = this.#copy(v);
    this.#delta.set(key, own);
    return own;
  }
  override has(key: K): boolean {
    if (this.#delta.has(key)) return this.#delta.get(key) !== DELETED;
    return this.#base.has(key);
  }
  override set(key: K, value: V): this {
    if (this.#delta.get(key) === DELETED) {
      this.#delta.delete(key);
      this.#moved.add(key);
    }
    this.#delta.set(key, value);
    return this;
  }
  override delete(key: K): boolean {
    const had = this.has(key);
    if (this.#base.has(key)) this.#delta.set(key, DELETED);
    else {
      this.#delta.delete(key);
      this.#moved.delete(key);
    }
    return had;
  }
  override get size(): number {
    let n = this.#base.size;
    for (const [key, v] of this.#delta) {
      const inBase = this.#base.has(key);
      if (v === DELETED) n -= inBase ? 1 : 0;
      else n += inBase ? 0 : 1;
    }
    return n;
  }
  /** Whether any key of the base was deleted. */
  get deletes(): boolean {
    for (const v of this.#delta.values()) if (v === DELETED) return true;
    return false;
  }
  /** Every key read or written, with its value in the base and in the draft (undefined if absent). */
  *changes(): Generator<[K, V | undefined, V | undefined]> {
    const base = this.#base;
    for (const [key, v] of this.#delta)
      yield [
        key,
        base instanceof DraftMap ? (base as DraftMap<K, V>).peek(key) : base.get(key),
        v === DELETED ? undefined : v,
      ];
  }
  /** Writes the changes to the base, in the order Map operations on it would have left its keys. */
  commit(): void {
    for (const [key, v] of this.#delta) {
      if (v === DELETED) this.#base.delete(key);
      else {
        if (this.#moved.has(key)) this.#base.delete(key);
        this.#base.set(key, v);
      }
    }
    this.#delta.clear();
    this.#moved.clear();
  }
  /** Every current entry without copying records, in no particular order: for checks that only
   * read, and only what does not depend on the order. */
  *peekEntries(): Generator<[K, V]> {
    const base = this.#base instanceof DraftMap ? (this.#base as DraftMap<K, V>).peekEntries() : this.#base.entries();
    for (const [key, v] of base) if (!this.#delta.has(key)) yield [key, v];
    for (const [key, v] of this.#delta) if (v !== DELETED) yield [key, v as V];
  }
  override clear(): never {
    return fault('be cleared');
  }
  override forEach(): never {
    return fault('be iterated');
  }
  override keys(): never {
    return fault('be iterated');
  }
  override values(): never {
    return fault('be iterated');
  }
  override entries(): never {
    return fault('be iterated');
  }
  override [Symbol.iterator](): never {
    return fault('be iterated');
  }
}

/** Records are plain data (strings, numbers, bigints, arrays, objects): a structured clone is exact. */
const record = <T>(v: T): T => structuredClone(v);

interface CurveDraft extends CurveState {
  pools: DraftMap<string, CurvePool>;
  byAddress: DraftMap<string, string>;
  obligations: DraftMap<string, Obligation>;
  attempts: DraftMap<string, Attempt>;
  owedSells: DraftMap<string, number>;
}
/** The draft state, with its maps typed as drafts. */
export interface DraftState extends State {
  sequences: DraftMap<string, bigint>;
  assets: DraftMap<string, Asset>;
  balances: DraftMap<string, bigint>;
  multisigs: DraftMap<string, { signers: string[]; threshold: number }>;
  tickets: DraftMap<string, Ticket>;
  symbols: DraftMap<string, string>;
  inscriptions: DraftMap<string, Inscription>;
  curve?: CurveDraft;
  migration?: MigrationDraft;
}
interface MigrationDraft extends MigrationState {
  boots: DraftMap<string, Bootstrap>;
}

/** A draft of `base`. Its journal starts empty and its curve trade log holds only new trades: both
 * are appended to the base on commit. */
export class StateDraft {
  readonly state: DraftState;
  readonly #base: State;
  constructor(base: State) {
    this.#base = base;
    const c = base.curve;
    const state: DraftState = {
      height: base.height,
      hash: base.hash,
      finalized: base.finalized,
      sequences: new DraftMap(base.sequences, null),
      assets: new DraftMap(base.assets, record),
      balances: new DraftMap(base.balances, null),
      multisigs: new DraftMap(base.multisigs, record),
      tickets: new DraftMap(base.tickets, record),
      symbols: new DraftMap(base.symbols, null),
      inscriptions: new DraftMap(base.inscriptions, record),
      nextInscription: base.nextInscription,
      fees: base.fees,
      journal: [],
    };
    if (c)
      state.curve = {
        pools: new DraftMap(c.pools, record),
        byAddress: new DraftMap(c.byAddress, null),
        obligations: new DraftMap(c.obligations, record),
        attempts: new DraftMap(c.attempts, record),
        trades: [],
        owedCount: c.owedCount,
        owedSells: new DraftMap(c.owedSells, null),
        excluded: c.excluded,
        ...(c.intake === undefined ? {} : { intake: c.intake }),
      };
    const m = base.migration;
    // The listed assets and their retirement change only at a block start; a receipt changes the
    // bootstraps and the budget.
    if (m) state.migration = { close: m.close, m: m.m, assets: m.assets, used: m.used, listed: m.listed, boots: new DraftMap(m.boots, record) };
    this.state = state;
  }
  get base(): State {
    return this.#base;
  }
  /** Applies the draft to its base. The draft must not be used afterwards. */
  commit(): void {
    const b = this.#base;
    const d = this.state;
    if (d.height !== b.height || d.hash !== b.hash || d.finalized !== b.finalized) fault('change the block');
    if ((d.curve === undefined) !== (b.curve === undefined)) fault('add or remove the curve state');
    for (const m of [d.sequences, d.assets, d.balances, d.multisigs, d.tickets, d.symbols, d.inscriptions])
      m.commit();
    b.nextInscription = d.nextInscription;
    b.fees = d.fees;
    for (const entry of d.journal) b.journal.push(entry);
    if (d.curve && b.curve) {
      d.curve.pools.commit();
      d.curve.byAddress.commit();
      d.curve.obligations.commit();
      d.curve.attempts.commit();
      d.curve.owedSells.commit();
      b.curve.owedCount = d.curve.owedCount;
      b.curve.excluded = d.curve.excluded;
      if ((d.curve.intake === undefined) !== (b.curve.intake === undefined)) fault('add or remove the pilot intake');
      if (d.curve.intake !== undefined) b.curve.intake = d.curve.intake;
      for (const t of d.curve.trades) appendTrade(b.curve, t);
    }
    if ((d.migration === undefined) !== (b.migration === undefined)) fault('add or remove the migration state');
    if (d.migration && b.migration) {
      if (d.migration.m !== b.migration.m || d.migration.listed !== b.migration.listed || d.migration.assets !== b.migration.assets)
        fault('change the migration heights or the listed assets');
      d.migration.boots.commit();
      b.migration.used = d.migration.used;
    }
  }
}
