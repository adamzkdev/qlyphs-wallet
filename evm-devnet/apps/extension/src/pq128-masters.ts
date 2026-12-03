/** Qlyphs EVM masters: dice creation, phrase backup and confirmation, recovery, accounts. */
import { toHex, wipe } from '../../../packages/chain/src/evm/pq128/bytes.ts';
import { diceFromGroups, diceMaster } from '../../../packages/chain/src/evm/pq128/dice.ts';
import { keyIdentity, qkg1Keygen } from '../../../packages/chain/src/evm/pq128/qkg1.ts';
import { correctionCandidates, decodePhrase, encodePhrase, splitPhrase } from '../../../packages/chain/src/evm/pq128/recovery-phrase.ts';
import { checkCapsule, decodeCapsule, parseCapsuleText } from '../../../packages/chain/src/evm/pq128/capsule.ts';
import { newId } from './pq128-store.ts';
import type { MasterRecord, Profile, Pq128Store, StoreState } from './pq128-store.ts';
import type { Pq128Chain } from './pq128-chain.ts';

/** Recovery stops after this many unregistered accounts in a row, unless the user asks to go deeper. */
export const RECOVERY_GAP = 20;
/** The most accounts a deep recovery checks. */
export const DEEP_RECOVERY_MAX = 1000;
const CONFIRM_WORDS = 3;

export type Random = (b: Uint8Array) => Uint8Array;

/** The key and identity of account `account` of the master `w`; the secret key is the caller's to wipe. */
export function keysOf(w: Uint8Array, profile: Profile, account: number) {
  if (profile === 'W3-chain' && account !== 0) throw Error('A quick-setup wallet has one account');
  const keys = qkg1Keygen(w, account);
  try {
    return { ...keys, identity: keyIdentity(keys.publicKey) };
  } catch (e) {
    keys.secretKey.fill(0);
    throw e;
  }
}
export function identityOf(w: Uint8Array, profile: Profile, account: number): Uint8Array {
  const k = keysOf(w, profile, account);
  k.secretKey.fill(0);
  return k.identity;
}
/** The keys of one account of a stored master; the secret key is the caller's to wipe. */
export const accountKeys = (store: Pq128Store, id: string, account: number) =>
  store.withMaster(id, (w, m) => keysOf(w, m.profile, account));
export const accountIdentity = (store: Pq128Store, id: string, account: number): Promise<Uint8Array> =>
  store.withMaster(id, (w, m) => identityOf(w, m.profile, account));

/**
 * Profile W1 dice. The browser's 64 bytes come from one call and are credited nothing; an exception
 * from it aborts creation, like a refused group or sequence. Nothing derived is kept on a refusal.
 */
export async function createFromDice(store: Pq128Store, groups: readonly string[], random: Random): Promise<MasterRecord> {
  let rolls: Uint8Array | undefined, browser: Uint8Array | undefined, w: Uint8Array | undefined;
  try {
    rolls = diceFromGroups(groups);
    browser = new Uint8Array(64);
    random(browser);
    const master = diceMaster(browser, rolls);
    w = master;
    const id = newId(random);
    return await store.update((s, masters) => {
      const m: MasterRecord = {
        id, profile: 'W1-dice', restored: false, highestAccount: 0, phraseConfirmed: false, capsuleConfirmed: false,
      };
      masters.add(m, master);
      s.selected = { master: id, account: 0 };
      return { ...m };
    });
  } finally {
    wipe(rolls, browser, w);
  }
}

/**
 * Whether anything derived from this master may leave the device (SPEC-pq128 17.6 W3 step 4): its
 * phrase backup is confirmed and, for a quick setup created here, its enrollment code is kept too. A
 * restored master was typed back from that backup. Until then the wallet shows the master's accounts
 * from local data only and asks the node nothing about them.
 */
export const backedUp = (m: MasterRecord): boolean =>
  m.phraseConfirmed && (m.profile !== 'W3-chain' || m.restored || m.capsuleConfirmed);

export function master(s: StoreState, id: string): MasterRecord {
  const m = s.masters.find((x) => x.id === id);
  if (!m) throw Error('No such wallet');
  return m;
}

/** The 36 words of a master, to show to the user. They are strings, which JavaScript cannot wipe. */
export const phraseOf = (store: Pq128Store, id: string): Promise<string[]> => store.withMaster(id, (w) => encodePhrase(w));

/** Positions (from 0) the user is asked to type back, chosen at random across the three pages. */
export function confirmationPositions(random: Random): number[] {
  const out = new Set<number>();
  const r = new Uint8Array(1);
  while (out.size < CONFIRM_WORDS) {
    random(r);
    if (r[0]! < 216) out.add(r[0]! % 36);
  }
  return [...out].sort((a, b) => a - b);
}

/** The typed words must be the master's own; then the phrase (and, for W3, the capsule) counts as kept. */
export async function confirmBackup(
  store: Pq128Store,
  id: string,
  answers: readonly { position: number; word: string }[],
  capsuleKept: boolean,
): Promise<void> {
  if (answers.length < CONFIRM_WORDS) throw Error('Type the words you were asked for');
  const words = await phraseOf(store, id);
  for (const a of answers)
    if (words[a.position] !== a.word.trim().toLowerCase()) throw Error(`Word ${a.position + 1} does not match your phrase`);
  await store.update((s) => {
    const m = master(s, id);
    if (m.profile === 'W3-chain' && !capsuleKept) throw Error('Keep the enrollment code with your phrase first');
    m.phraseConfirmed = true;
    if (m.profile === 'W3-chain') m.capsuleConfirmed = true;
  });
}

export interface RecoveredAccount {
  readonly account: number;
  readonly handle: string | null;
}

/**
 * Recovery from the 36 words (SPEC-pq128 17.3): the master is decoded from the words, never from a
 * BIP-39 seed. A W1 master's accounts 0, 1, ... are resolved on chain until 20 in a row are
 * unregistered, or to `deep` when given; a W3 master has account 0 only, and its capsule, when
 * given, must belong to that account. The phrase never leaves the device; identities are public.
 */
export async function recover(
  store: Pq128Store,
  chain: Pq128Chain,
  input: { phrase: string; profile: Profile; capsule?: string; deep?: number },
  random: Random,
): Promise<{ master: MasterRecord; accounts: RecoveredAccount[]; capsule: Uint8Array | null }> {
  const w = decodePhrase(input.phrase);
  try {
    const node = await chain.checked();
    const record: MasterRecord = {
      id: newId(random), profile: input.profile, restored: true,
      highestAccount: 0, phraseConfirmed: true, capsuleConfirmed: input.profile === 'W3-chain' && !!input.capsule,
    };
    let capsule: Uint8Array | null = null;
    const found: RecoveredAccount[] = [];
    if (input.profile === 'W3-chain') {
      const id0 = identityOf(w, record.profile, 0);
      if (input.capsule) {
        capsule = parseCapsuleText(input.capsule);
        const verdict = checkCapsule(capsule, chain.networkId, id0);
        if (verdict !== 'accepted')
          throw Error(
            verdict === 'other-phrase'
              ? 'This enrollment code belongs to another phrase.'
              : 'This enrollment code is damaged or for another network.',
          );
      }
      const handle = await node.resolve(id0);
      found.push({ account: 0, handle: handle ? '0x' + toHex(handle) : null });
    } else {
      const bound = Math.min(Math.max(input.deep ?? 0, 0), DEEP_RECOVERY_MAX);
      let gap = 0;
      for (let a = 0; a < DEEP_RECOVERY_MAX && (gap < RECOVERY_GAP || a < bound); a++) {
        const handle = await node.resolve(identityOf(w, record.profile, a));
        if (handle) {
          found.push({ account: a, handle: '0x' + toHex(handle) });
          gap = 0;
        } else gap++;
      }
      if (found.length === 0) found.push({ account: 0, handle: null });
      record.highestAccount = Math.max(...found.map((f) => f.account));
    }
    const saved = await store.update((s, masters) => {
      const existingId = masters.find(w);
      const existing = existingId === undefined ? undefined : master(s, existingId);
      if (existing) {
        existing.highestAccount = Math.max(existing.highestAccount, record.highestAccount);
        existing.phraseConfirmed = true;
        s.selected = { master: existing.id, account: found[0]!.account };
        return { ...existing };
      }
      masters.add(record, w);
      s.selected = { master: record.id, account: found[0]!.account };
      return { ...record };
    });
    return { master: saved, accounts: found, capsule };
  } finally {
    w.fill(0);
  }
}

/** Phrases one word away that pass the checksum, each with whether its account 0 is registered.
 * A registered match helps tell them apart; an unregistered one rejects nothing. */
export async function corrections(chain: Pq128Chain, text: string): Promise<{ position: number; word: string; registered: boolean }[]> {
  const node = await chain.checked();
  const candidates = correctionCandidates(splitPhrase(text));
  try {
    const out: { position: number; word: string; registered: boolean }[] = [];
    for (const c of candidates.slice(0, 64)) {
      const k = qkg1Keygen(c.master, 0);
      k.secretKey.fill(0);
      out.push({ position: c.position, word: c.word, registered: (await node.resolve(keyIdentity(k.publicKey))) !== null });
    }
    return out;
  } finally {
    for (const c of candidates) c.master.fill(0);
  }
}

/** The next account of a W1 master, recorded as the highest created so recovery reaches it. */
export async function addAccount(store: Pq128Store, id: string): Promise<number> {
  return store.update((s) => {
    const m = master(s, id);
    if (m.profile === 'W3-chain') throw Error('A quick-setup wallet has one account. Create another wallet for more.');
    m.highestAccount += 1;
    s.selected = { master: id, account: m.highestAccount };
    return m.highestAccount;
  });
}

export const capsuleFields = (bytes: Uint8Array) => decodeCapsule(bytes);
