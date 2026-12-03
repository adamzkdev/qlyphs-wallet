/** The encrypted store of Qlyphs EVM (pq128) masters and enrollment attempts, with its lifecycle rules. */
import { equal, fromHex, toHex } from '../../../packages/chain/src/evm/pq128/bytes.ts';

// Rules this module enforces (SPEC-pq128 17.6):
// - A master is never deleted: one whose identity or statement may have left the device can still be
//   funded later. Masters are only ever added; an enrollment that fails is marked abandoned.
// - Every W3 attempt starts with a fresh owner tag, persisted (TAGGED) before it leaves the device.
// - Drawing the secret and writing it are serialized per attempt across every caller: holding the
//   attempt's lock, the attempt moves TAGGED -> DRAWING (written), the secret is drawn and the master
//   derived, then DRAWING -> SAMPLED with u, the context and the master in one write. A DRAWING
//   attempt whose lock nobody holds was left by a crash between the draw and the write; the next load
//   abandons it, so no tag ever gets a second secret. A sampling still in progress holds the lock and
//   is left alone.
// - An export marks every TAGGED attempt abandoned, in the live store and in the copy; an import or
//   restore does the same before anything else runs. A pre-sampling attempt is never resumed from a
//   copy.
// - A restore merges the copy into the live store and never replaces it: masters and records are
//   only added or combined, so a master created after the copy was made survives its restore.
//
// Masters are kept out of JavaScript strings: the decrypted store is a binary record whose metadata
// (no secret) is JSON and whose masters follow it as raw 48-byte values. They are copied out one at a
// time by `withMaster` or `update`, and every buffer holding them is wiped when its call returns.

/** A signed transaction, kept with its exact bytes until it settles, so a lost answer is resent and
 * never becomes a second payment. */
export interface ActivityRecord {
  readonly txid: string;
  readonly alias: string;
  readonly raw: string;
  readonly from: string;
  readonly nonce: string;
  /** The recipient handle, hex; empty for a contract creation. */
  readonly to: string;
  /** What the user paid or called: the recipient's identity fingerprint; empty for a creation. */
  readonly recipient: string;
  /** How the transaction was built: the two descriptor payments, or a plain transfer, a call or a
   * creation asked for by handle (pq128-transact.ts). */
  readonly route: 'bound-transfer' | 'register-and-credit' | 'transfer' | 'call' | 'create';
  readonly value: string;
  readonly createdAt: number;
  /** The site that asked for it; absent for the wallet's own screens. */
  readonly origin?: string;
  /** A creation: what its contract's identity is computed from once it is in a block (public). */
  readonly creation?: { readonly senderIdentity: string; readonly initCodeCommitment: string };
  /** `sent` and `included` are open; `confirmed`, `failed` and `replaced` are settled, and reopened
   * (back to `sent`, the same bytes sent again) if a reorganization takes them away. */
  status: 'sent' | 'included' | 'confirmed' | 'failed' | 'replaced';
  block?: string;
  /** The head when the record last settled: how long ago, for pruning the history. */
  settledAt?: string;
  /** A creation that succeeded: the handle the chain gave its contract, found through the creation
   * event's identity (pq128-created.ts). Dropped whenever the inclusion it was read from is. */
  created?: { handle: string; codeBytes: number | null; deleted: boolean };
  /** The JSON-RPC error code the node answered the last send of these bytes with, while the record
   * is `sent`; cleared once a send is accepted or the record leaves `sent`. A refusal is not final:
   * a later block or a reorganization can make the same bytes valid again, so they keep being sent. */
  refusedCode?: number;
}

export type Profile = 'W1-dice' | 'W3-chain';
export type AttemptState = 'TAGGED' | 'DRAWING' | 'SAMPLED' | 'SENT' | 'CONSUMED' | 'ABANDONED';

/** What the store knows about a master besides its 48 secret bytes, which it keeps apart. */
export interface MasterRecord {
  readonly id: string;
  readonly profile: Profile;
  /** True when the master was typed back from its phrase rather than created here. */
  readonly restored: boolean;
  /** Highest account index ever created; recovery searches at least this far. */
  highestAccount: number;
  phraseConfirmed: boolean;
  /** W3 only: the user confirmed keeping the enrollment capsule with the phrase. */
  capsuleConfirmed: boolean;
  /** The W3 attempt this master was sampled for. */
  attempt?: string;
}

/** The reservation as the wallet checked it: everything the capsule and R3 are built from. */
export interface CheckedReservation {
  readonly serial: string;
  readonly u: string;
  readonly reserver: string;
  readonly blockId: string;
  readonly blockNumber: string;
  readonly txIndex: number;
  readonly txid: string;
  readonly prefixBefore: string;
}

export interface Attempt {
  readonly id: string;
  /** The public owner tag, 32 bytes hex, from its own random draw. */
  readonly tag: string;
  state: AttemptState;
  /** Chosen sponsor's handle and the serial it reported reserving, before the check. */
  sponsor?: string;
  serial?: string;
  reservationTxid?: string;
  /** Set once, in the SAMPLED write, and never replaced by a later read. */
  checked?: CheckedReservation;
  master?: string;
  identity?: string;
  /** From SENT on: the signed R3 the sponsor is given, public, kept so a lost or reorganized
   * registration is sent again with the same identity and statement. */
  registration?: { readonly signature: string; acknowledgedAt?: string };
  /** Why the attempt was abandoned, in plain words, when it was. */
  abandonedBecause?: string;
}

export interface StoreState {
  readonly version: 2;
  masters: MasterRecord[];
  attempts: Attempt[];
  /** Transactions this wallet signed, newest first (pq128-send.ts). */
  activity?: ActivityRecord[];
  /** The canonical block the last payment follow checked against: while it stays canonical, the
   * settled records, all checked at or below it, cannot have changed. */
  followed?: { block: string; id: string };
  /** Changes whenever records a follow did not check join the activity (a restore). A follow keeps
   * its head as the anchor only if this is still the value it read with the records: one that ran
   * while a restore merged records in vouches for none of them. */
  activityGeneration?: number;
  /** The master and account the wallet shows. */
  selected?: { master: string; account: number };
}

/** The masters' secret bytes during one `update`: valid only inside it, wiped when it returns. */
export interface MasterSecrets {
  /** Adds a new master; the store keeps its own copy, the caller wipes `w`. */
  add(record: MasterRecord, w: Uint8Array): void;
  /** The id of the stored master equal to `w`, if any. */
  find(w: Uint8Array): string | undefined;
}

/** Authenticated encryption of the whole store, bound to the wallet that owns it. */
export interface StoreCipher {
  seal(clear: Uint8Array): Promise<unknown>;
  open(sealed: unknown): Promise<Uint8Array>;
}
/** The one storage area the store lives in; `set` of one key is atomic. */
export interface StoreArea {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}
/** Exclusive locks by name, shared by every context that can reach the store (Web Locks). */
export interface Locks {
  /** Runs `work` holding the lock, waiting for it if needed. */
  run<T>(name: string, work: () => Promise<T>): Promise<T>;
  /** Runs `work` holding the lock only if nobody holds or awaits it; never waits. */
  ifFree<T>(name: string, work: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }>;
}

const MASTER_BYTES = 48;
const FORMAT = 2;

const empty = (): StoreState => ({ version: 2, masters: [], attempts: [] });

/** Web Locks where the platform has them (extension pages and the service worker share them); else
 * locks within this context only, enough for a single context. */
export function defaultLocks(): Locks {
  type Manager = {
    request(name: string, options: { ifAvailable: boolean }, work: (lock: unknown) => Promise<unknown>): Promise<unknown>;
    request(name: string, work: () => Promise<unknown>): Promise<unknown>;
  };
  const locks = (globalThis.navigator as { locks?: Manager } | undefined)?.locks;
  if (!locks) return localLocks();
  return {
    run: (name, work) => locks.request(name, work) as Promise<never>,
    ifFree: (name, work) =>
      locks.request(name, { ifAvailable: true }, async (lock) => (lock ? { ran: true, value: await work() } : { ran: false })) as Promise<never>,
  };
}

/** Locks shared by the stores given the same object, within one context. */
export function localLocks(): Locks {
  const queues = new Map<string, { tail: Promise<unknown>; pending: number }>();
  const run = <T>(name: string, work: () => Promise<T>): Promise<T> => {
    const q = queues.get(name) ?? { tail: Promise.resolve(), pending: 0 };
    queues.set(name, q);
    q.pending++;
    const result = q.tail.then(work, work);
    q.tail = result.then(
      () => q.pending--,
      () => q.pending--,
    );
    return result;
  };
  return {
    run,
    async ifFree(name, work) {
      if ((queues.get(name)?.pending ?? 0) > 0) return { ran: false };
      return { ran: true, value: await run(name, work) };
    },
  };
}

interface Opened {
  state: StoreState;
  /** Master id -> its 48 bytes; wiped by the caller of `read`. */
  secrets: Map<string, Uint8Array>;
}
const wipeAll = (secrets: Map<string, Uint8Array>) => {
  for (const w of secrets.values()) w.fill(0);
  secrets.clear();
};

export class Pq128Store {
  private readonly key: string;
  private readonly area: StoreArea;
  private readonly cipher: StoreCipher;
  private readonly locks: Locks;

  constructor(key: string, area: StoreArea, cipher: StoreCipher, locks: Locks = defaultLocks()) {
    this.key = key;
    this.area = area;
    this.cipher = cipher;
    this.locks = locks;
  }

  private get storeLock() {
    return `${this.key}:store`;
  }
  private attemptLock(id: string) {
    return `${this.key}:attempt:${id}`;
  }

  private async read(): Promise<Opened> {
    const sealed = await this.area.get(this.key);
    if (sealed === undefined || sealed === null) return { state: empty(), secrets: new Map() };
    return this.openCopy(sealed);
  }
  private async openCopy(sealed: unknown): Promise<Opened> {
    const clear = await this.cipher.open(sealed);
    try {
      return decodeClear(clear);
    } finally {
      clear.fill(0);
    }
  }
  private async seal(o: Opened): Promise<unknown> {
    const clear = encodeClear(o);
    try {
      return await this.cipher.seal(clear);
    } finally {
      clear.fill(0);
    }
  }
  private async write(o: Opened): Promise<void> {
    await this.area.set(this.key, await this.seal(o));
  }

  /**
   * Reads the store's metadata (no secret). A DRAWING attempt whose lock nobody holds was torn by a
   * crash between the draw and its write, and is abandoned here; one being sampled right now is not.
   */
  load(): Promise<StoreState> {
    return this.locks.run(this.storeLock, async () => {
      const o = await this.read();
      try {
        let torn = false;
        for (const a of o.state.attempts) {
          if (a.state !== 'DRAWING') continue;
          const free = await this.locks.ifFree(this.attemptLock(a.id), async () => undefined);
          if (free.ran) {
            abandon(a, 'The wallet stopped while creating the key. Start again.');
            torn = true;
          }
        }
        if (torn) await this.write(o);
        return o.state;
      } finally {
        wipeAll(o.secrets);
      }
    });
  }

  /** One read-modify-write under the store lock. `change` returns what the caller needs. */
  update<T>(change: (s: StoreState, masters: MasterSecrets) => T | Promise<T>): Promise<T> {
    return this.locks.run(this.storeLock, async () => {
      const o = await this.read();
      try {
        const out = await change(o.state, {
          add(record, w) {
            if (w.length !== MASTER_BYTES || o.secrets.has(record.id)) throw Error('Invalid master');
            o.state.masters.push(record);
            o.secrets.set(record.id, w.slice());
          },
          find(w) {
            for (const [id, x] of o.secrets) if (equal(x, w)) return id;
            return undefined;
          },
        });
        await this.write(o);
        return out;
      } finally {
        wipeAll(o.secrets);
      }
    });
  }

  /** Runs `use` on a copy of one master's 48 bytes, wiped when `use` returns. The store lock is not
   * held while `use` runs, so it may wait on the network. */
  async withMaster<T>(id: string, use: (w: Uint8Array, record: MasterRecord) => T | Promise<T>): Promise<T> {
    const [w, record] = await this.locks.run(this.storeLock, async () => {
      const o = await this.read();
      try {
        const m = o.state.masters.find((x) => x.id === id);
        const bytes = o.secrets.get(id);
        if (!m || !bytes) throw Error('No such wallet');
        return [bytes.slice(), { ...m }] as const;
      } finally {
        wipeAll(o.secrets);
      }
    });
    try {
      return await use(w, record);
    } finally {
      w.fill(0);
    }
  }

  /** A new W3 attempt with a fresh owner tag from its own random draw, persisted before use. */
  newAttempt(random: (b: Uint8Array) => Uint8Array): Promise<Attempt> {
    return this.update((s) => {
      const tag = new Uint8Array(32);
      let hex: string;
      try {
        if (random(tag) !== tag || tag.every((b) => b === 0)) throw Error('Random source unavailable');
        hex = toHex(tag);
      } finally {
        tag.fill(0);
      }
      const a: Attempt = { id: newId(random), tag: hex, state: 'TAGGED' };
      s.attempts.push(a);
      return { ...a };
    });
  }

  /**
   * The checked transition of SPEC-pq128 17.6 W3 step 4, serialized per attempt: `check` runs on the
   * attempt as stored and returns the verified reservation or a refusal; only then `draw` produces
   * the master. The DRAWING write precedes the draw, the SAMPLED write follows it, and the attempt's
   * lock is held from before the check until after that write.
   */
  sample(
    attemptId: string,
    check: (a: Attempt) => { ok: true; reservation: CheckedReservation } | { ok: false; why: string },
    draw: (reservation: CheckedReservation) => { master: Uint8Array; identity: Uint8Array },
  ): Promise<{ ok: true; master: MasterRecord } | { ok: false; why: string }> {
    return this.locks.run(this.attemptLock(attemptId), async () => {
      const verdict = await this.update((s) => {
        const a = s.attempts.find((x) => x.id === attemptId);
        if (!a) return { ok: false as const, why: 'No such enrollment.' };
        if (a.state === 'ABANDONED') return { ok: false as const, why: 'This enrollment was abandoned; start a new one.' };
        if (a.state !== 'TAGGED') return { ok: false as const, why: 'This enrollment already has its key.' };
        const c = check(a);
        if (c.ok) a.state = 'DRAWING';
        return c;
      });
      if (!verdict.ok) return verdict;
      let derived: { master: Uint8Array; identity: Uint8Array } | undefined;
      try {
        derived = draw(verdict.reservation);
        const d = derived;
        return await this.update((s, masters) => {
          const a = s.attempts.find((x) => x.id === attemptId)!;
          if (a.state !== 'DRAWING') throw Error('Enrollment changed while its key was created');
          const m: MasterRecord = {
            id: a.id, profile: 'W3-chain', restored: false, highestAccount: 0, phraseConfirmed: false, capsuleConfirmed: false,
            attempt: a.id,
          };
          masters.add(m, d.master);
          a.state = 'SAMPLED';
          a.checked = verdict.reservation;
          a.master = m.id;
          a.identity = toHex(d.identity);
          s.selected = { master: m.id, account: 0 };
          return { ok: true as const, master: { ...m } };
        });
      } finally {
        derived?.master.fill(0);
      }
    });
  }

  /**
   * A store export, encrypted like the store: every TAGGED attempt becomes ABANDONED in the live
   * store and in the copy, since its tag now exists in two places and either copy could otherwise
   * sample under it.
   */
  exportCopy(): Promise<unknown> {
    return this.locks.run(this.storeLock, async () => {
      const o = await this.read();
      try {
        for (const a of o.state.attempts) if (a.state === 'TAGGED') abandon(a, 'Exported before its key existed.');
        const copy = await this.seal(o);
        await this.write(o);
        return copy;
      } finally {
        wipeAll(o.secrets);
      }
    });
  }

  /**
   * Restoring an exported copy into this store. Attempts copied before sampling are abandoned before
   * anything else runs; sampled ones keep their master and are never sampled again. The copy is
   * merged in, never written over the live store: no master or record of the live store is removed,
   * and a copy that holds another master under a live master's id is refused as a whole.
   */
  restoreCopy(copy: unknown): Promise<void> {
    return this.locks.run(this.storeLock, async () => {
      const from = await this.openCopy(copy);
      let live: Opened | undefined;
      try {
        for (const a of from.state.attempts)
          if (a.state === 'TAGGED' || a.state === 'DRAWING') abandon(a, 'Restored from a copy made before its key existed.');
        live = await this.read();
        merge(live, from);
        await this.write(live);
      } finally {
        wipeAll(from.secrets);
        if (live) wipeAll(live.secrets);
      }
    });
  }
}

/**
 * Merges `from` into `into`. Masters are matched by their bytes: one already present keeps its live
 * id and record, with the copy's confirmations, highest account and enrollment added. An attempt the
 * live store already has keeps its live record, the newer of the two, except that a live attempt still
 * before sampling is abandoned, since its tag now exists in the copy as well. Activity is joined by
 * txid. Nothing is removed.
 */
function merge(into: Opened, from: Opened): void {
  const rename = new Map<string, string>();
  for (const m of from.state.masters) {
    const w = from.secrets.get(m.id)!;
    let same: string | undefined;
    for (const [id, x] of into.secrets) if (equal(x, w)) same = id;
    const clash = into.state.masters.find((x) => x.id === m.id);
    if (clash && clash.id !== same) throw Error('This copy holds another wallet under the same name; nothing was restored');
    if (same === undefined) {
      into.state.masters.push({ ...m });
      into.secrets.set(m.id, w.slice());
      continue;
    }
    const kept = into.state.masters.find((x) => x.id === same)!;
    if (kept.profile !== m.profile) throw Error('This copy holds another wallet under the same name; nothing was restored');
    rename.set(m.id, same);
    kept.phraseConfirmed ||= m.phraseConfirmed;
    kept.capsuleConfirmed ||= m.capsuleConfirmed;
    kept.highestAccount = Math.max(kept.highestAccount, m.highestAccount);
    kept.attempt ??= m.attempt;
  }
  const masterId = (id: string | undefined) => (id === undefined ? undefined : (rename.get(id) ?? id));
  for (const a of from.state.attempts) {
    const existing = into.state.attempts.find((x) => x.id === a.id);
    if (existing) {
      if (existing.state === 'TAGGED' || existing.state === 'DRAWING') abandon(existing, 'A restored copy holds the same enrollment.');
      continue;
    }
    const master = masterId(a.master);
    into.state.attempts.push({ ...structuredClone(a), ...(master !== undefined ? { master } : {}) });
  }
  const seen = new Set((into.state.activity ?? []).map((r) => r.txid));
  const added = (from.state.activity ?? []).filter((r) => !seen.has(r.txid));
  if (added.length) into.state.activity = [...(into.state.activity ?? []), ...added].sort((x, y) => y.createdAt - x.createdAt);
  // The copy's records were checked against another chain view: the next follow checks them all,
  // and a follow already running, which read the records before this merge, keeps no anchor.
  delete into.state.followed;
  into.state.activityGeneration = (into.state.activityGeneration ?? 0) + 1;
  if (!into.state.selected && from.state.selected)
    into.state.selected = { master: masterId(from.state.selected.master)!, account: from.state.selected.account };
}

function abandon(a: Attempt, why: string): void {
  a.state = 'ABANDONED';
  a.abandonedBecause = why;
}
/** A fresh 16-byte id as hex; its bytes are wiped once encoded, like every temporary of the store. */
export function newId(random: (b: Uint8Array) => Uint8Array): string {
  const b = new Uint8Array(16);
  try {
    if (random(b) !== b) throw Error('Random source unavailable');
    return toHex(b);
  } finally {
    b.fill(0);
  }
}

/** u8 2 || u32 length || metadata JSON || 48 bytes per master, in the order of `masters`. */
function encodeClear({ state, secrets }: Opened): Uint8Array {
  const meta = new TextEncoder().encode(JSON.stringify(state));
  let out: Uint8Array | undefined;
  try {
    out = new Uint8Array(5 + meta.length + MASTER_BYTES * state.masters.length);
    out[0] = FORMAT;
    new DataView(out.buffer).setUint32(1, meta.length);
    out.set(meta, 5);
    for (const [i, m] of state.masters.entries()) {
      const w = secrets.get(m.id);
      if (!w) throw Error('Qlyphs EVM store is damaged');
      out.set(w, 5 + meta.length + MASTER_BYTES * i);
    }
    const clear = out;
    out = undefined;
    return clear;
  } finally {
    // A refusal after some masters were copied in must not leave that copy behind; the metadata
    // bytes are wiped too, so that only the returned buffer holds data.
    out?.fill(0);
    meta.fill(0);
  }
}

function decodeClear(clear: Uint8Array): Opened {
  const fail = (): never => {
    throw Error('Qlyphs EVM store is damaged');
  };
  // Format 1, written before this layout, was one JSON object holding the masters as hex. It is read
  // once and rewritten in the binary layout by the next write.
  if (clear[0] === 0x7b) return fromFormat1(clear);
  if (clear.length < 5 || clear[0] !== FORMAT) fail();
  const length = new DataView(clear.buffer, clear.byteOffset, clear.byteLength).getUint32(1);
  if (5 + length > clear.length) fail();
  const state = validate(JSON.parse(new TextDecoder().decode(clear.subarray(5, 5 + length))));
  if (clear.length !== 5 + length + MASTER_BYTES * state.masters.length) fail();
  const secrets = new Map<string, Uint8Array>();
  try {
    state.masters.forEach((m, i) => {
      const at = 5 + length + MASTER_BYTES * i;
      secrets.set(m.id, clear.slice(at, at + MASTER_BYTES));
    });
    return { state, secrets };
  } catch (e) {
    wipeAll(secrets);
    throw e;
  }
}

function fromFormat1(clear: Uint8Array): Opened {
  const v = JSON.parse(new TextDecoder().decode(clear)) as { version?: unknown; masters?: { master?: unknown }[] };
  if (v.version !== 1 || !Array.isArray(v.masters)) throw Error('Qlyphs EVM store is damaged');
  const secrets = new Map<string, Uint8Array>();
  try {
    for (const m of v.masters) {
      const id = String((m as { id?: unknown }).id);
      if (secrets.has(id)) throw Error('Qlyphs EVM store is damaged');
      secrets.set(id, fromHex(m.master, MASTER_BYTES));
      delete m.master;
    }
    const state = validate({ ...v, version: 2 });
    return { state, secrets };
  } catch (e) {
    // Masters decoded before a later refusal are wiped, not abandoned.
    wipeAll(secrets);
    throw e;
  }
}

const STATES: readonly AttemptState[] = ['TAGGED', 'DRAWING', 'SAMPLED', 'SENT', 'CONSUMED', 'ABANDONED'];
const isHex = (v: unknown, n: number) => {
  try {
    fromHex(v, n).fill(0);
    return true;
  } catch {
    return false;
  }
};

/** Shape check of a decrypted store; anything unexpected is refused rather than repaired. */
function validate(v: unknown): StoreState {
  const fail = () => {
    throw Error('Qlyphs EVM store is damaged');
  };
  if (!v || typeof v !== 'object') fail();
  const s = v as StoreState;
  if (s.version !== 2 || !Array.isArray(s.masters) || !Array.isArray(s.attempts)) fail();
  const ids = new Set<string>();
  for (const m of s.masters) {
    if (!isHex(m.id, 16) || ids.has(m.id) || 'master' in m) fail();
    if ((m.profile !== 'W1-dice' && m.profile !== 'W3-chain') || !Number.isSafeInteger(m.highestAccount)) fail();
    ids.add(m.id);
  }
  for (const a of s.attempts) if (!isHex(a.tag, 32) || !STATES.includes(a.state)) fail();
  if (s.activityGeneration !== undefined && (!Number.isSafeInteger(s.activityGeneration) || s.activityGeneration < 0)) fail();
  return s;
}
