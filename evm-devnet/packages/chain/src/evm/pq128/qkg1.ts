/** QKG-1: the ML-DSA-87 key of account `a` of a 48-byte wallet master, and the key's identity. */
import { commit, xof } from './commit.ts';
import { concat, u32, wipe } from './bytes.ts';
import { mlDsa87KeygenFromExpanded, ML_DSA_87_PUBLIC_KEY_BYTES } from './mldsa87-keygen.ts';
import type { MlDsa87Keys } from './mldsa87-keygen.ts';

export const MASTER_BYTES = 48;
export const IDENTITY_BYTES = 64;
/** Algorithm id of ML-DSA-87 in identities, statements and transactions. */
export const ALG_ML_DSA_87 = 0x7e;
const MAX_ACCOUNT = 2 ** 32 - 1;

/**
 * (rho, rho', K) = X_{qkg1/ml-dsa-87}(W || u32 a, 128), split 32 || 64 || 32 (SPEC-pq128 17.2). This
 * replaces FIPS 204's 32-byte seed expansion: a 32-byte seed allows a multi-target quantum search of
 * about 2^96 across 2^64 keys, a 384-bit master keeps it above 2^160.
 */
export function qkg1Expand(master: Uint8Array, account: number): [Uint8Array, Uint8Array, Uint8Array] {
  if (!(master instanceof Uint8Array) || master.length !== MASTER_BYTES) throw Error('A 48-byte master is required');
  if (!Number.isSafeInteger(account) || account < 0 || account > MAX_ACCOUNT) throw Error('Invalid account index');
  let index: Uint8Array | undefined, input: Uint8Array | undefined, out: Uint8Array | undefined;
  const parts: Uint8Array[] = [];
  try {
    index = u32(account);
    input = concat([master, index]);
    out = xof('qkg1/ml-dsa-87', input, 128);
    for (const [from, to] of [[0, 32], [32, 96], [96, 128]] as const) parts.push(out.slice(from, to));
    return [parts[0]!, parts[1]!, parts[2]!];
  } catch (e) {
    wipe(...parts);
    throw e;
  } finally {
    wipe(index, input, out);
  }
}

/** The key of account `account`, in the FIPS 204 encodings; the expansion is wiped once used and the
 * caller wipes the returned secret key. */
export function qkg1Keygen(master: Uint8Array, account: number): MlDsa87Keys {
  const [rho, rhoPrime, key] = qkg1Expand(master, account);
  try {
    return mlDsa87KeygenFromExpanded(rho, rhoPrime, key);
  } finally {
    rho.fill(0);
    rhoPrime.fill(0);
    key.fill(0);
  }
}

/** identity = H_{key-id/v1}(0x7e || pk): the key's full 512-bit name in the registry (SPEC 5.2). */
export function keyIdentity(publicKey: Uint8Array): Uint8Array {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== ML_DSA_87_PUBLIC_KEY_BYTES)
    throw Error('ML-DSA-87 public key required');
  return commit('key-id/v1', concat([Uint8Array.of(ALG_ML_DSA_87), publicKey]));
}
