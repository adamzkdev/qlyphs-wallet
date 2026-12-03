/** Profile W1 dice input: grouped entry of 150 six-sided rolls, its checks, and the master it gives. */
import { xof } from './commit.ts';
import { concat, u32, u8, wipe } from './bytes.ts';

// 150 rolls carry 150 log2 6 = 387.7 bits under the physical model (fair die, independent rolls,
// kept secret): above the 384 bits that keep the master search at 2^160 across 2^64 wallets. The
// browser's random bytes are mixed in and credited nothing, so the master stays sound if they are
// known. The checks below catch a stuck or mistyped input; they cannot show that a die is fair.

export const DICE_ROLLS = 150;
export const DICE_GROUP = 5;
export const DICE_GROUPS = DICE_ROLLS / DICE_GROUP;
/** A run of 20 equal consecutive rolls is refused; 19 is accepted. */
export const DICE_MAX_RUN = 19;
/** The fixed reading order of the five dice. It is shown before the throw and never changes:
 * reading dice in an order chosen after seeing them would bias the sequence. */
export const DICE_COLOURS = ['red', 'yellow', 'green', 'blue', 'white'] as const;

const SOURCE_DICE = 1;

export type DiceProblem = 'group' | 'count' | 'range' | 'all-equal' | 'run';
export class DiceError extends Error {
  readonly problem: DiceProblem;
  /** The group (from 0) that was refused, for `group`. */
  readonly group?: number;
  constructor(problem: DiceProblem, message: string, group?: number) {
    super(message);
    this.name = 'DiceError';
    this.problem = problem;
    if (group !== undefined) this.group = group;
  }
}

/** One group as typed: exactly five digits 1 to 6, in the colour order. Spaces around it are ignored. */
export function parseGroup(text: string, index = 0): Uint8Array {
  const g = text.trim();
  if (g.length !== DICE_GROUP || !/^[1-6]+$/.test(g))
    throw new DiceError('group', `Group ${index + 1}: type exactly ${DICE_GROUP} digits from 1 to 6.`, index);
  return Uint8Array.from(g, (c) => c.charCodeAt(0) - 48);
}

/** The checks run on the whole sequence before anything is derived from it. */
export function checkDice(rolls: Uint8Array): void {
  if (rolls.length < DICE_ROLLS) throw new DiceError('count', `At least ${DICE_ROLLS} rolls are needed.`);
  for (const r of rolls) if (r < 1 || r > 6) throw new DiceError('range', 'Every roll is a number from 1 to 6.');
  if (rolls.every((r) => r === rolls[0])) throw new DiceError('all-equal', 'Every roll is the same. Roll real dice.');
  let run = 1;
  for (let i = 1; i < rolls.length; i++) {
    run = rolls[i] === rolls[i - 1] ? run + 1 : 1;
    if (run > DICE_MAX_RUN)
      throw new DiceError('run', `${DICE_MAX_RUN + 1} equal rolls in a row looks like a stuck or mistyped input.`);
  }
}

/**
 * The rolls of 30 groups, concatenated in entry order; a bad group is refused before any is kept.
 * Every group parsed so far is wiped whatever happens next, a later bad group included.
 */
export function diceFromGroups(groups: readonly string[]): Uint8Array {
  const parts: Uint8Array[] = [];
  let rolls: Uint8Array | undefined;
  try {
    groups.forEach((g, i) => parts.push(parseGroup(g, i)));
    rolls = concat(parts);
    checkDice(rolls);
    const out = rolls;
    rolls = undefined;
    return out;
  } finally {
    wipe(...parts, rolls);
  }
}

/**
 * W = X_{qkg1/master/v1}(lp32(S1) || u8 1 || lp32(rolls), 48), with S1 the browser's 64 random bytes
 * (SPEC-pq128 17.6, profile W1 dice).
 */
export function diceMaster(browser64: Uint8Array, rolls: Uint8Array): Uint8Array {
  if (!(browser64 instanceof Uint8Array) || browser64.length !== 64) throw Error('64 browser bytes are required');
  checkDice(rolls);
  // lp32(x) = u32 len(x) || x, written out so that no unwiped copy of either secret is made.
  const fields: Uint8Array[] = [];
  let input: Uint8Array | undefined;
  try {
    // One at a time, so a failure while making one leaves the earlier ones registered for wiping.
    fields.push(u32(browser64.length));
    fields.push(u8(SOURCE_DICE));
    fields.push(u32(rolls.length));
    input = concat([fields[0]!, browser64, fields[1]!, fields[2]!, rolls]);
    return xof('qkg1/master/v1', input, 48);
  } finally {
    wipe(...fields, input);
  }
}
