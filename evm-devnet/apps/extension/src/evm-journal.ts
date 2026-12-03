/** The wallet's record of each Qlyphs EVM transaction it signed, and how it follows one to its receipt. */
import { evmTxHash } from '../../../packages/chain/src/evm/pq-tx.ts';
import { fromHex } from '../../../packages/native/src/codec.ts';

// A transaction is signed once. After that the wallet only ever sends the same bytes again or reads
// what became of them by hash: a timeout never makes a second payment under a new nonce.

/**
 * - `signed`: saved, not yet known to have reached the node.
 * - `sent`: the node accepted it. `uncertain`: the last send had no answer (timeout, offline).
 * - `included`: in a block, `success` says whether it ran; still followed, a reorg can undo it.
 * - `confirmed` / `reverted`: in a block at least `confirmations` deep, ran or failed (the fee is
 *   spent either way). While the record keeps its bytes it is still followed (proof of work: a
 *   deeper reorganization can still remove the block); once they are dropped it is settled.
 * - `refused`: the node refused it and does not hold it; nothing was spent and it is never resent.
 * - `replaced`: its nonce was used by another transaction; it can never be included.
 * A record whose block a reorganization removed goes back to `uncertain` and counts it in `reorgs`.
 */
export type EvmStatus =
  | 'signed'
  | 'sent'
  | 'uncertain'
  | 'included'
  | 'confirmed'
  | 'reverted'
  | 'refused'
  | 'replaced';

export interface EvmRecord {
  readonly hash: string;
  /** The signed envelope, kept while the transaction can still be sent again; dropped once settled. */
  raw?: string;
  readonly owner: string;
  readonly from: string;
  /** The network the transaction was signed for, as this build defines it: a record is only ever
   * followed or sent again on a node that reports this same chain id, block 0 and domain. */
  readonly chainId: number;
  readonly genesis: string;
  readonly domain: string;
  readonly nonce: string;
  readonly to: string | null;
  /** Wei, and the most the network can charge (gas limit × max fee), wei. */
  readonly value: string;
  readonly maxFee: string;
  /** The site that asked, or `Qlyphs Wallet`. */
  readonly origin: string;
  readonly createdAt: number;
  status: EvmStatus;
  success?: boolean;
  block?: number;
  gasUsed?: string;
  /** How many times a reorganization removed the block that held it. */
  reorgs?: number;
  broadcasts: number;
  lastBroadcast: number;
}

/** Records kept per wallet; the oldest settled ones go first. */
export const EVM_RECORDS = 50;
/** How long after a send the wallet sends the same bytes again if no block has them. */
export const EVM_REBROADCAST_MS = 6000;

/** The record belongs to `network`: only such records are followed, resent or block a new send. */
export const onNetwork = (
  r: Pick<EvmRecord, 'chainId' | 'genesis' | 'domain'>,
  network: { readonly chainId: number; readonly genesis: string; readonly domain: string },
): boolean => r.chainId === network.chainId && r.genesis === network.genesis && r.domain === network.domain;

const DEEP: readonly EvmStatus[] = ['confirmed', 'reverted'];
/** No longer followed: refused, replaced, or confirmed past the follow depth (bytes dropped). */
export const settled = (r: Pick<EvmRecord, 'status' | 'raw'>): boolean =>
  r.status === 'refused' || r.status === 'replaced' || (DEEP.includes(r.status) && r.raw === undefined);
/** Still waiting for its first `confirmations` blocks: no new transaction is signed meanwhile. A
 * confirmed record that is still followed does not block one. */
export const pending = (r: Pick<EvmRecord, 'status'>): boolean =>
  r.status === 'signed' || r.status === 'sent' || r.status === 'uncertain' || r.status === 'included';

/** What the wallet read from its node about one transaction, in this order: nonce, then receipt. */
export interface EvmObservation {
  /** The sender's nonce at the latest block. Read before the receipt, so a block that lands between
   * the two reads makes the receipt appear rather than the nonce look taken by another. */
  readonly latestNonce: bigint;
  readonly receipt: {
    readonly transactionHash: string;
    readonly blockNumber: number;
    readonly success: boolean;
    readonly gasUsed: string;
  } | null;
  /** The node holds the transaction (eth_getTransactionByHash answered it). */
  readonly known: boolean;
  readonly head: number;
}

/** A send's outcome: the node's hash, a definite refusal, or no answer. */
export type EvmBroadcast =
  | { readonly kind: 'accepted'; readonly hash: string }
  | { readonly kind: 'refused' }
  | { readonly kind: 'unknown' };

function settle(record: EvmRecord, status: EvmStatus): EvmRecord {
  const next = { ...record, status };
  delete next.raw;
  return next;
}

/**
 * The record after a reconciliation read, and whether to send its bytes again. `confirmations`
 * counts the transaction's own block; at `followDepth` (at least `confirmations`) the bytes are
 * dropped and the record settles.
 */
export function nextEvmStep(
  record: EvmRecord,
  seen: EvmObservation,
  now: number,
  confirmations: number,
  followDepth: number = confirmations,
): { record: EvmRecord; rebroadcast: boolean } {
  if (settled(record)) return { record, rebroadcast: false };
  const receipt = seen.receipt && seen.receipt.transactionHash === record.hash ? seen.receipt : null;
  if (receipt) {
    const depth = seen.head - receipt.blockNumber + 1;
    const status: EvmStatus =
      depth < confirmations ? 'included' : receipt.success ? 'confirmed' : 'reverted';
    const next = { ...record, status, success: receipt.success, block: receipt.blockNumber, gasUsed: receipt.gasUsed };
    if (depth < Math.max(confirmations, followDepth)) return { record: next, rebroadcast: false };
    return { record: settle(next, status), rebroadcast: false };
  }
  if (seen.latestNonce > BigInt(record.nonce)) return { record: settle(record, 'replaced'), rebroadcast: false };
  // Not in a block (or no longer, after a reorg): the same bytes go out again, never new ones.
  const back = { ...record };
  delete back.success;
  delete back.block;
  delete back.gasUsed;
  if (record.block !== undefined) {
    // It was in a block the chain no longer has: whatever the wallet showed, it is pending again.
    back.status = 'uncertain';
    back.reorgs = (record.reorgs ?? 0) + 1;
  } else if (seen.known && record.status !== 'signed') back.status = 'sent';
  const due = !seen.known || now - record.lastBroadcast >= EVM_REBROADCAST_MS;
  return { record: back, rebroadcast: due && back.raw !== undefined };
}

/**
 * The record after sending its bytes. A refusal settles it only if the node does not hold the
 * transaction (`known`): a node that already has it refuses a second copy, which is not a refusal
 * of the payment.
 */
export function afterBroadcast(
  record: EvmRecord,
  outcome: EvmBroadcast,
  known: boolean,
  now: number,
): EvmRecord {
  const next = { ...record, broadcasts: record.broadcasts + 1, lastBroadcast: now };
  // A send that races a block never undoes what that block showed.
  if (settled(record) || !pending(record) || record.status === 'included') return next;
  if (outcome.kind === 'accepted')
    return { ...next, status: outcome.hash === record.hash ? 'sent' : 'uncertain' };
  if (outcome.kind === 'refused') return known ? { ...next, status: 'sent' } : settle(next, 'refused');
  return { ...next, status: 'uncertain' };
}

/** Keeps every open record and the newest settled ones, at most EVM_RECORDS in all. */
export function pruneEvmRecords(records: readonly EvmRecord[]): EvmRecord[] {
  const open = records.filter((r) => !settled(r));
  const done = records
    .filter(settled)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, Math.max(0, EVM_RECORDS - open.length));
  return [...open, ...done].sort((a, b) => b.createdAt - a.createdAt);
}


const STATUSES: readonly EvmStatus[] = [
  'signed', 'sent', 'uncertain', 'included', 'confirmed', 'reverted', 'refused', 'replaced',
];
const HEX32 = /^0x[0-9a-f]{64}$/,
  ADDRESS = /^0x[0-9a-f]{40}$/,
  DECIMAL = /^(0|[1-9]\d{0,77})$/;
/** Stored records, checked field by field: a malformed list is refused whole, never half trusted. */
export function parseEvmRecords(value: unknown): EvmRecord[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > EVM_RECORDS) throw Error('Invalid EVM records');
  for (const r of value as EvmRecord[]) {
    const ok =
      r !== null && typeof r === 'object' &&
      HEX32.test(r.hash) && HEX32.test(r.owner) && HEX32.test(r.genesis) && ADDRESS.test(r.from) &&
      (r.to === null || ADDRESS.test(r.to)) &&
      Number.isSafeInteger(r.chainId) && typeof r.domain === 'string' && /^[\x21-\x7e]{1,32}$/.test(r.domain) &&
      DECIMAL.test(r.nonce) && DECIMAL.test(r.value) && DECIMAL.test(r.maxFee) &&
      typeof r.origin === 'string' && r.origin.length <= 200 &&
      Number.isSafeInteger(r.createdAt) && STATUSES.includes(r.status) &&
      Number.isSafeInteger(r.broadcasts) && Number.isSafeInteger(r.lastBroadcast) &&
      (r.raw === undefined || (typeof r.raw === 'string' && /^0x51(?:[0-9a-f]{2})+$/.test(r.raw) && r.raw.length <= 2 + 2 * 131_072)) &&
      (settled(r) || r.raw !== undefined) &&
      (r.block === undefined || Number.isSafeInteger(r.block)) &&
      (r.success === undefined || typeof r.success === 'boolean') &&
      (r.gasUsed === undefined || DECIMAL.test(r.gasUsed)) &&
      (r.reorgs === undefined || (Number.isSafeInteger(r.reorgs) && r.reorgs > 0));
    // The bytes the wallet would send again must be the transaction the record names.
    if (!ok || (r.raw !== undefined && evmTxHash(fromHex(r.raw)) !== r.hash)) throw Error('Invalid EVM records');
  }
  return value as EvmRecord[];
}
