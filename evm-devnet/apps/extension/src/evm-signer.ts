/** Signs a reviewed Qlyphs EVM transaction with the account's ML-DSA-87 key, under its fixed context. */
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import type { QuantusWasmAccountHandle } from '../../../packages/chain/src/browser/quantus-wasm.web.js';
import {
  evmEnvelope,
  evmSigningBytes,
  evmTxHash,
  EVM_TX_CONTEXT,
} from '../../../packages/chain/src/evm/pq-tx.ts';
import type { EvmUnsignedTx } from '../../../packages/chain/src/evm/pq-tx.ts';
import { hex, requireThat } from '../../../packages/native/src/codec.ts';
import { EVM_KEY_ERROR } from './evm-copy.ts';

/** The context is a constant of this module: no request, site or review can choose another. */
const CONTEXT = new TextEncoder().encode(EVM_TX_CONTEXT);

export interface EvmSigned {
  /** The envelope `eth_sendRawTransaction` takes, hex. */
  readonly raw: string;
  /** keccak256 of the envelope: the transaction's id on the network. */
  readonly hash: string;
}

/**
 * Signs exactly `signingBytes`, which must be the encoding of `tx` (the review's own bytes), and
 * checks the signature locally. `account` is taken over: the copy of its secret key is wiped and
 * the handle freed before return. Its public key must be the one the transaction carries.
 */
export function signEvmTransaction(
  account: QuantusWasmAccountHandle,
  owner: string,
  tx: EvmUnsignedTx,
  signingBytes: string,
): EvmSigned {
  let secretKey: Uint8Array | undefined;
  try {
    requireThat(hex(account.accountId) === owner, 'Signing key does not match the account');
    const key = account.publicKey;
    requireThat(hex(key) === hex(tx.publicKey), EVM_KEY_ERROR);
    const message = evmSigningBytes(tx);
    // What was reviewed is what is signed: the bytes are rebuilt and compared, never taken as given.
    requireThat(hex(message) === signingBytes, 'Review changed; approve the new request');
    secretKey = account.secretKey;
    const signature = ml_dsa87.sign(message, secretKey, { context: CONTEXT });
    requireThat(ml_dsa87.verify(signature, message, key, { context: CONTEXT }), 'Local signature failed');
    const raw = evmEnvelope(tx, signature);
    return Object.freeze({ raw: hex(raw), hash: evmTxHash(raw) });
  } finally {
    secretKey?.fill(0);
    account.free();
  }
}
