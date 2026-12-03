/** Recipient descriptors (`qlyphs-id:`): what a Qlyphs EVM wallet hands out to be paid. */
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { base32, concat, equal, fromBase32, toHex, u8 } from './bytes.ts';
import { IDENTITY_BYTES, keyIdentity } from './qkg1.ts';
import { ML_DSA_87_PUBLIC_KEY_BYTES } from './mldsa87-keygen.ts';
import { plainStatement, REGISTER_CONTEXT, STATEMENT_SIGNATURE_BYTES } from './statement.ts';
import { passesPublicKeyAllowedV2 } from '../public-key-allowed.ts';

// A standing descriptor names a registered handle and its full identity; a first-payment descriptor
// carries the key and its signed registration statement instead, so a payer can register the
// recipient and pay it in one call. Only the complete descriptor, or a comparison of the full
// 512-bit identity, authenticates a recipient; the short fingerprint is a visual aid only.

const VERSION = 1;
const TEXT_PREFIX = 'qlyphs-id:';
const HAS_HANDLE = 1;
const HAS_STATEMENT = 2;

export interface Descriptor {
  readonly networkId: Uint8Array;
  readonly handle: Uint8Array | null;
  readonly identity: Uint8Array;
  readonly statement: { readonly publicKey: Uint8Array; readonly signature: Uint8Array } | null;
}

export function encodeDescriptor(d: Descriptor): string {
  const flags = (d.handle ? HAS_HANDLE : 0) | (d.statement ? HAS_STATEMENT : 0);
  const body = concat([
    u8(VERSION), d.networkId, u8(flags), ...(d.handle ? [d.handle] : []), d.identity,
    ...(d.statement ? [d.statement.publicKey, d.statement.signature] : []),
  ]);
  return TEXT_PREFIX + base32(body);
}

export class DescriptorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DescriptorError';
  }
}

/**
 * SPEC-pq128 19.2 items 1 to 3: canonical text, version 1, well-formed flags, exact length, the
 * selected network, and for a statement: a key the network accepts, whose identity is the advertised
 * one, signing R(network, key). Items 4 and 5 need the chain (`checkDescriptorOnChain`).
 */
export function parseDescriptor(text: string, networkId: Uint8Array): Descriptor {
  const t = text.trim();
  if (!t.startsWith(TEXT_PREFIX)) throw new DescriptorError('A Qlyphs EVM address starts with qlyphs-id:');
  let b: Uint8Array;
  try {
    b = fromBase32(t.slice(TEXT_PREFIX.length));
  } catch {
    throw new DescriptorError('This address is damaged: check that it was copied whole.');
  }
  if (b.length < 66 || b[0] !== VERSION) throw new DescriptorError('This address is in a format this wallet does not read.');
  const flags = b[65]!;
  if (flags & ~(HAS_HANDLE | HAS_STATEMENT)) throw new DescriptorError('This address is in a format this wallet does not read.');
  const hasHandle = (flags & HAS_HANDLE) !== 0,
    hasStatement = (flags & HAS_STATEMENT) !== 0;
  const length = 66 + (hasHandle ? 20 : 0) + IDENTITY_BYTES + (hasStatement ? ML_DSA_87_PUBLIC_KEY_BYTES + STATEMENT_SIGNATURE_BYTES : 0);
  if (b.length !== length) throw new DescriptorError('This address is damaged: check that it was copied whole.');
  const networkIdOf = b.slice(1, 65);
  if (!equal(networkIdOf, networkId)) throw new DescriptorError('This address is for another network.');
  let at = 66;
  const take = (n: number) => b.slice(at, (at += n));
  const handle = hasHandle ? take(20) : null;
  const identity = take(IDENTITY_BYTES);
  let statement: Descriptor['statement'] = null;
  if (hasStatement) {
    const publicKey = take(ML_DSA_87_PUBLIC_KEY_BYTES),
      signature = take(STATEMENT_SIGNATURE_BYTES);
    if (!passesPublicKeyAllowedV2(publicKey)) throw new DescriptorError('This address uses a key the network refuses.');
    if (!equal(keyIdentity(publicKey), identity)) throw new DescriptorError('This address does not match its own key.');
    const ok = ml_dsa87.verify(signature, plainStatement(networkId, publicKey), publicKey, {
      context: new TextEncoder().encode(REGISTER_CONTEXT),
    });
    if (!ok) throw new DescriptorError('This address carries an invalid signature.');
    statement = { publicKey, signature };
  }
  return { networkId: networkIdOf, handle, identity, statement };
}

/** What the chain says about a descriptor's identity and handle, read by the caller. */
export interface DescriptorChainView {
  /** The handle the identity is registered at, or null. */
  readonly registeredAt: Uint8Array | null;
  /** For a descriptor with a handle: the record at it (kind, identity, registration height). */
  readonly record: { readonly kind: number; readonly identity: Uint8Array; readonly height: bigint } | null;
  readonly head: bigint;
}

/** How to pay a validated descriptor. */
export type PaymentRoute =
  | { readonly kind: 'bound-transfer'; readonly handle: Uint8Array }
  | { readonly kind: 'register-and-credit' };

/**
 * SPEC-pq128 19.2 items 4 and 5 and 19.3: a handle must hold exactly the advertised identity,
 * registered at least `depth` blocks deep, and the identity must not be registered at another
 * handle. A registered identity is paid by a transfer bound to [handle, identity]; an unregistered
 * one only with a valid statement, through registerAndCredit. Anything else is refused.
 */
export function paymentRoute(d: Descriptor, view: DescriptorChainView, depth: number): PaymentRoute {
  if (d.handle) {
    const r = view.record;
    if (!r || r.kind !== 1 || !equal(r.identity, d.identity))
      throw new DescriptorError('The network shows another owner at this address. Nothing was sent.');
    if (view.head < r.height || view.head - r.height + 1n < BigInt(depth))
      throw new DescriptorError('This address was registered too recently. Try again in a few minutes.');
  }
  if (view.registeredAt) {
    if (d.handle && !equal(view.registeredAt, d.handle))
      throw new DescriptorError('This identity is registered at another address. Nothing was sent.');
    return { kind: 'bound-transfer', handle: view.registeredAt };
  }
  if (d.handle) throw new DescriptorError('The network shows another owner at this address. Nothing was sent.');
  if (d.statement) return { kind: 'register-and-credit' };
  throw new DescriptorError('This address is not registered yet. Ask for a new one.');
}

/** The full identity for comparison by eye: 128 hex digits in 32 groups of 4. */
export const identityGroups = (identity: Uint8Array): string[] => toHex(identity).match(/.{4}/g)!;
/** The first 80 bits in 5 groups: a visual aid, never enough to authenticate a recipient. */
export const identityFingerprint = (identity: Uint8Array): string => identityGroups(identity).slice(0, 5).join(' ');
