/** The Qlyphs 36-word recovery format: a 48-byte master as 36 words of the BIP-39 English list. */
import { sha256 } from '@noble/hashes/sha2.js';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { toHex, wipe } from './bytes.ts';
import { MASTER_BYTES } from './qkg1.ts';

// BIP-39's entropy-to-words rule at ENT = 384 bits: a 12-bit checksum (the first bits of SHA-256 of
// the master) is appended and the 396 bits are read as 36 big-endian 11-bit word indexes. It is not
// a BIP-39 mnemonic: the master is decoded straight from the words and BIP-39 seed derivation
// (PBKDF2) is never run on them, so there is no passphrase. Another wallet that skips validation
// would derive an unrelated seed from these words, which is why the format carries its own name.

export const PHRASE_WORDS = 36;
const CHECKSUM_BITS = 12;
/** SHA-256 of the pinned word list file (bitcoin/bips ce1862ac, bip-0039/english.txt). */
export const WORDLIST_SHA256 = '2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda';

const WORDS: readonly string[] = (() => {
  const digest = toHex(sha256(new TextEncoder().encode(wordlist.join('\n') + '\n')));
  if (wordlist.length !== 2048 || digest !== WORDLIST_SHA256) throw Error('Recovery word list differs from the pinned list');
  return wordlist;
})();
const INDEX = new Map(WORDS.map((w, i) => [w, i]));

/** Why a phrase was refused; each reason has its own message in the wallet. */
export type PhraseProblem = 'length' | 'unknown-word' | 'checksum';
export class PhraseError extends Error {
  readonly problem: PhraseProblem;
  /** Positions (from 0) of the words that are not in the list, for `unknown-word`. */
  readonly positions: readonly number[];
  constructor(problem: PhraseProblem, message: string, positions: readonly number[] = []) {
    super(message);
    this.name = 'PhraseError';
    this.problem = problem;
    this.positions = positions;
  }
}

// The master and its checksum are handled as bytes, never as one big integer: a BigInt cannot be
// wiped, and every buffer that holds bits of the master here is wiped after use.

/** The first 12 bits of SHA-256(master). */
function checksum(master: Uint8Array): number {
  let h: Uint8Array | undefined;
  try {
    h = sha256(master);
    return (h[0]! << 4) | (h[1]! >> 4);
  } finally {
    h?.fill(0);
  }
}

/** Bits [11 i, 11 i + 11) of a big-endian bit string (the buffer has a spare byte at the end). */
function readIndex(bits: Uint8Array, i: number): number {
  const at = 11 * i;
  const byte = at >> 3;
  const window = (bits[byte]! << 16) | (bits[byte + 1]! << 8) | bits[byte + 2]!;
  return (window >> (13 - (at & 7))) & 0x7ff;
}
function writeIndex(bits: Uint8Array, i: number, value: number): void {
  const at = 11 * i;
  const byte = at >> 3;
  const window = (value & 0x7ff) << (13 - (at & 7));
  bits[byte]! |= window >> 16;
  bits[byte + 1]! |= (window >> 8) & 0xff;
  bits[byte + 2]! |= window & 0xff;
}
/** 36 words of 11 bits = 396 bits = 49.5 bytes, plus the spare byte `readIndex` reads past the end. */
const BIT_BYTES = 51;

/** The 36 word indexes of a master (exported for the vectors). The caller wipes them. */
export function phraseIndexes(master: Uint8Array): Uint16Array {
  if (!(master instanceof Uint8Array) || master.length !== MASTER_BYTES) throw Error('A 48-byte master is required');
  let bits: Uint8Array | undefined, out: Uint16Array | undefined;
  try {
    bits = new Uint8Array(BIT_BYTES);
    bits.set(master);
    const cs = checksum(master);
    bits[48] = cs >> 4;
    bits[49] = (cs & 0xf) << 4;
    out = new Uint16Array(PHRASE_WORDS);
    for (let i = 0; i < PHRASE_WORDS; i++) out[i] = readIndex(bits, i);
    const indexes = out;
    out = undefined;
    return indexes;
  } finally {
    wipe(bits, out);
  }
}

export function encodePhrase(master: Uint8Array): string[] {
  const indexes = phraseIndexes(master);
  try {
    // The words are strings, which JavaScript cannot wipe; the caller shows them and drops them.
    return Array.from(indexes, (i) => WORDS[i]!);
  } finally {
    indexes.fill(0);
  }
}

/**
 * A typed word as the list knows it: NFKD and lower case, then the whole word, or a prefix of at
 * least four letters that only one word starts with (the list's first four letters are unique).
 */
export function resolveWord(typed: string): string | null {
  const w = typed.normalize('NFKD').toLowerCase().trim();
  if (INDEX.has(w)) return w;
  if (w.length < 4) return null;
  const matches = WORDS.filter((x) => x.startsWith(w));
  return matches.length === 1 ? matches[0]! : null;
}

export const splitPhrase = (text: string): string[] => text.normalize('NFKD').toLowerCase().split(/\s+/).filter(Boolean);

/** The master 36 indexes encode, and whether their last 12 bits are its checksum. */
function masterOf(indexes: ArrayLike<number>): { master: Uint8Array; checksumOk: boolean } {
  let bits: Uint8Array | undefined, master: Uint8Array | undefined;
  try {
    bits = new Uint8Array(BIT_BYTES);
    for (let i = 0; i < PHRASE_WORDS; i++) writeIndex(bits, i, indexes[i]!);
    master = bits.slice(0, MASTER_BYTES);
    const cs = (bits[48]! << 4) | (bits[49]! >> 4);
    const out = { master, checksumOk: checksum(master) === cs };
    master = undefined;
    return out;
  } finally {
    wipe(bits, master);
  }
}

/**
 * The master a 36-word phrase encodes. Refuses any other word count (a 12- or 24-word phrase never
 * derives these accounts), an unknown word and a checksum mismatch.
 */
export function decodePhrase(text: string): Uint8Array {
  const typed = splitPhrase(text);
  if (typed.length !== PHRASE_WORDS)
    throw new PhraseError('length', `A Qlyphs EVM recovery phrase has ${PHRASE_WORDS} words; this one has ${typed.length}.`);
  const words = typed.map(resolveWord);
  const unknown = words.flatMap((w, i) => (w === null ? [i] : []));
  if (unknown.length)
    throw new PhraseError('unknown-word', `Word ${unknown.map((i) => i + 1).join(', ')} is not in the word list.`, unknown);
  let indexes: Uint16Array | undefined;
  try {
    indexes = Uint16Array.from(words, (w) => INDEX.get(w!)!);
    const { master, checksumOk } = masterOf(indexes);
    if (!checksumOk) {
      master.fill(0);
      throw new PhraseError('checksum', 'These words do not form a valid phrase. Check each word against your backup.');
    }
    return master;
  } finally {
    indexes?.fill(0);
  }
}

/** One single-word change that gives a valid phrase: a correction the user may choose. */
export interface PhraseCandidate {
  readonly position: number;
  readonly word: string;
  readonly master: Uint8Array;
}

/**
 * Every phrase one word away from `words` whose checksum passes, computed locally. The checksum
 * detects errors but does not correct them: about 17 of the 73,692 single-word changes pass for
 * any phrase, so the wallet shows these as options for the user to pick, never as a fix. `only`
 * limits the search to one position (an unknown word, or the one the user is unsure of).
 */
export function correctionCandidates(words: readonly string[], only?: number): PhraseCandidate[] {
  if (words.length !== PHRASE_WORDS) throw new PhraseError('length', `A phrase has ${PHRASE_WORDS} words.`);
  if (only !== undefined && !(Number.isSafeInteger(only) && only >= 0 && only < PHRASE_WORDS)) throw Error('Invalid word position');
  // -1 marks a word that is not in the list.
  let known: Int32Array | undefined, trial: Uint16Array | undefined;
  const out: PhraseCandidate[] = [];
  try {
    known = Int32Array.from(words, (w) => INDEX.get(resolveWord(w) ?? '') ?? -1);
    trial = new Uint16Array(PHRASE_WORDS);
    let missing = 0,
      missingAt = 0;
    for (let at = 0; at < PHRASE_WORDS; at++)
      if (known[at]! < 0) {
        missing++;
        missingAt = at;
      }
    if (missing > 1) return [];
    // The positions tried: the unknown word, else the one asked for, else every position.
    const first = missing === 1 ? missingAt : (only ?? 0);
    const end = missing === 1 || only !== undefined ? first + 1 : PHRASE_WORDS;
    for (let position = first; position < end; position++) {
      for (let i = 0; i < PHRASE_WORDS; i++) trial[i] = known[i]! & 0x7ff;
      for (let w = 0; w < WORDS.length; w++) {
        if (w === known[position]) continue;
        trial[position] = w;
        const { master, checksumOk } = masterOf(trial);
        if (checksumOk) out.push({ position, word: WORDS[w]!, master });
        else master.fill(0);
      }
    }
    return out;
  } catch (e) {
    // The candidates found before a failure are never returned, so they are wiped here.
    for (const c of out) c.master.fill(0);
    throw e;
  } finally {
    wipe(known, trial);
  }
}

/** BIP-39 encoding at another entropy length, for the standard vectors only. */
export function bip39WordsForVectors(entropy: Uint8Array): string[] {
  const ent = entropy.length * 8;
  if (ent % 32 !== 0) throw Error('ENT must be a multiple of 32 bits');
  const cs = ent / 32;
  const h = sha256(entropy);
  let bits = 0n;
  for (const b of entropy) bits = (bits << 8n) | BigInt(b);
  let c = 0n;
  for (const b of h) c = (c << 8n) | BigInt(b);
  bits = (bits << BigInt(cs)) | (c >> BigInt(256 - cs));
  const n = (ent + cs) / 11;
  return Array.from({ length: n }, (_, i) => WORDS[Number((bits >> BigInt(11 * (n - 1 - i))) & 0x7ffn)]!);
}
