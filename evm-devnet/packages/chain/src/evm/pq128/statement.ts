/** Registration statements: the plain statement R (profile W1) and the serial-bound R3 (profile W3). */
import { concat, u8, u64 } from './bytes.ts';
import { ALG_ML_DSA_87 } from './qkg1.ts';
import { ML_DSA_87_PUBLIC_KEY_BYTES } from './mldsa87-keygen.ts';

/** FIPS 204 context of every registration statement signature. */
export const REGISTER_CONTEXT = 'qlyphs/evm-register/v1';
export const STATEMENT_SIGNATURE_BYTES = 4627;

const check = (net: Uint8Array, pk: Uint8Array) => {
  if (net.length !== 64) throw Error('Invalid network id');
  if (pk.length !== ML_DSA_87_PUBLIC_KEY_BYTES) throw Error('ML-DSA-87 public key required');
};

/** R = 0x01 || 1 || network_id || 0x7e || pk. It names no handle and no sponsor. */
export function plainStatement(net: Uint8Array, pk: Uint8Array): Uint8Array {
  check(net, pk);
  return concat([u8(0x01), u8(1), net, u8(ALG_ML_DSA_87), pk]);
}

/** R3 = 0x04 || 1 || network_id || u64 serial || u || 0x7e || pk (2,731 bytes). A W3 key never signs R:
 * the type bytes differ, so a signature over one never verifies as the other. */
export function serialStatement(net: Uint8Array, serial: bigint, u: Uint8Array, pk: Uint8Array): Uint8Array {
  check(net, pk);
  if (u.length !== 64) throw Error('Invalid serial value');
  return concat([u8(0x04), u8(1), net, u64(serial), u, u8(ALG_ML_DSA_87), pk]);
}
