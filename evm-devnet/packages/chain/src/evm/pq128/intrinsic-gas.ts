/** Intrinsic gas of a Qlyphs EVM transaction v2: what the node charges before any code runs. */

// A transaction whose gas limit is below its intrinsic gas is invalid at every stage (SPEC-pq128
// 7.6), so the wallet computes the same number before it signs. The schedule is Osaka's, with two
// chain values: the base carries the authentication charge (signature bytes, one verification, the
// key read from the registry: 86,090), and each binding adds 2,100 (SPEC-pq128 22.3).

/** Authentication: 4,627 x 16 + 9,200 + 2,858. */
export const AUTH_GAS = 86_090n;
export const BINDING_GAS = 2_100n;
/** A plain transfer without bindings: Ethereum's 21,000 plus authentication. */
export const TRANSFER_GAS = 21_000n + AUTH_GAS;
/** The Osaka cap on one transaction's gas limit (EIP-7825). */
export const MAX_GAS = 1n << 24n;
/** Init code of a creation (EIP-3860); a larger one makes the transaction invalid. */
export const MAX_INITCODE_BYTES = 49_152;

/** Calldata tokens: a zero byte is one, any other byte four (EIP-2028, EIP-7623). */
const NONZERO_BYTE_TOKENS = 4n;
const TOKEN_GAS = 4n;
/** EIP-7623: the least a transaction pays per calldata token, whatever it executes. */
const FLOOR_TOKEN_GAS = 10n;
/** A creation: Ethereum's 32,000, and 2 per 32-byte word of init code (EIP-3860). */
const CREATE_GAS = 32_000n;
const INITCODE_WORD_GAS = 2n;

/**
 * The larger of the standard intrinsic gas and the calldata floor. The floor starts from the same
 * raised base and counts neither bindings nor the creation charges, as the node computes it.
 */
export function intrinsicGas(input: Uint8Array, create: boolean, bindings: number): bigint {
  let zero = 0;
  for (const b of input) if (b === 0) zero++;
  const tokens = BigInt(zero) + NONZERO_BYTE_TOKENS * BigInt(input.length - zero);
  const standard =
    TRANSFER_GAS +
    TOKEN_GAS * tokens +
    BINDING_GAS * BigInt(bindings) +
    (create ? CREATE_GAS + INITCODE_WORD_GAS * BigInt(Math.ceil(input.length / 32)) : 0n);
  const floor = TRANSFER_GAS + FLOOR_TOKEN_GAS * tokens;
  return standard > floor ? standard : floor;
}
