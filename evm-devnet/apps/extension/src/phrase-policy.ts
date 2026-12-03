/** Which recovery phrases the wallet accepts when a wallet is imported or restored from a backup. */
import { normalizeMnemonic, validateMnemonic } from '../../../packages/chain/src/browser/mnemonic.ts';

// New wallets always get 24 words (256 bits of entropy), and import and restoration accept only 24
// words. BIP39 also defines 12, 15, 18 and 21 words, which carry less entropy; the wallet refuses
// them, so every phrase it takes in has the strength of one it would have generated.
//
// A restored phrase is used exactly as written, with its original derivation: never padded,
// extended or reinterpreted as another wallet.
//
// This module is consulted only when a phrase enters the wallet. A wallet already stored on the
// device, whatever its length, is never checked against it: unlocking and signing go on as before.
// The extension and the Keys web wallet run the same controller and screens, so both apply it.

/** Word counts an imported or restored phrase may have. */
export const PHRASE_WORDS: readonly number[] = Object.freeze([24]);

export type PhraseCheck =
  | { readonly ok: true; readonly phrase: string; readonly words: number }
  | { readonly ok: false; readonly reason: 'length' | 'invalid'; readonly words: number };

/** BIP39 lengths the wallet does not restore. Such a phrase is complete, so it gets its own message. */
const SHORTER_BIP39_WORDS: readonly number[] = [12, 15, 18, 21];

/** Checks a phrase someone typed or a backup holds. `phrase` is returned normalized. */
export function checkPhrase(input: unknown): PhraseCheck {
  const phrase = typeof input === 'string' ? normalizeMnemonic(input) : '';
  const words = phrase ? phrase.split(' ').length : 0;
  if (!PHRASE_WORDS.includes(words)) return { ok: false, reason: 'length', words };
  if (!validateMnemonic(phrase)) return { ok: false, reason: 'invalid', words };
  return { ok: true, phrase, words };
}

/** What the import screen says about a refused phrase. */
export function phraseError(check: Extract<PhraseCheck, { ok: false }>): string {
  if (check.reason === 'invalid') return 'Check the words and their order. This phrase is not valid.';
  return SHORTER_BIP39_WORDS.includes(check.words)
    ? `Qlyphs only restores 24-word recovery phrases. This one has ${check.words} words.`
    : 'Enter a complete phrase: 24 words.';
}

/** What restoration says about a backup whose phrase is refused. */
export function backupPhraseError(check: Extract<PhraseCheck, { ok: false }>): string {
  return check.reason === 'invalid'
    ? 'The phrase in this backup is not valid.'
    : `The phrase in this backup has ${check.words} words. Qlyphs only restores 24-word recovery phrases.`;
}

/** A typed phrase, normalized, or an error saying why it is refused. */
export function requireTypedPhrase(input: unknown): string {
  const check = checkPhrase(input);
  if (!check.ok) throw Error(phraseError(check));
  return check.phrase;
}

/** Refuses a backup whose phrase the wallet does not restore. The phrase itself is kept as stored. */
export function requireBackupPhrase(phrase: string): void {
  const check = checkPhrase(phrase);
  if (!check.ok) throw Error(backupPhraseError(check));
}
