/** How the wallet window words a Qlyphs EVM transaction's progress. Pure: status comes from the background. */
import { formatUnits } from '../../native/src/commands.ts';
import type { TxStage } from './tx-progress.ts';

/** The fields of a background EVM record the window reads (evm-journal.ts, without its bytes). */
export interface EvmTxView {
  hash: string;
  status: string;
  success?: boolean;
  block?: number;
  to: string | null;
  value: string;
  nonce: string;
  createdAt: number;
  origin: string;
  /** Blocks from its block to the head, its own included, at the wallet's last reading. */
  depth?: number;
  /** How many times a reorganization removed its block. */
  reorgs?: number;
}

export function evmStage(tx: Pick<EvmTxView, 'status' | 'success'>): TxStage {
  switch (tx.status) {
    case 'confirmed':
      return 'confirmed';
    case 'included':
      return tx.success === false ? 'failed' : 'included';
    case 'reverted':
    case 'refused':
    case 'replaced':
      return 'failed';
    default:
      return 'sent';
  }
}

type StageFields = Pick<EvmTxView, 'status' | 'success' | 'block' | 'depth' | 'reorgs'>;

/**
 * Title and detail for the progress screen and the activity rows. `probabilistic`: a proof-of-work
 * network, where no depth is final. There the wallet counts confirmations, calls a transaction
 * confirmed once it is `confirmations` deep, and never words that as final.
 */
export function evmStageText(
  tx: StageFields,
  network: string,
  confirmations: number,
  probabilistic = false,
  followDepth = confirmations,
): { title: string; detail: string } {
  const depth = tx.depth !== undefined ? Math.min(tx.depth, 1_000_000) : undefined;
  const count = (n: number) => `${n} ${n === 1 ? 'confirmation' : 'confirmations'}`;
  const reorged = (tx.reorgs ?? 0) > 0;
  switch (tx.status) {
    case 'signed':
    case 'sent':
      return reorged
        ? { title: 'Back to pending', detail: 'A chain reorganization removed its block. It waits for a new one.' }
        : { title: 'Sending…', detail: 'Waiting for a block' };
    case 'uncertain':
      // The same signed transaction is sent again; no second payment is ever made.
      return reorged
        ? {
            title: 'Back to pending',
            detail: 'A chain reorganization removed its block. The same signed transaction is sent again.',
          }
        : { title: 'Sending…', detail: 'Checking that the network received it' };
    case 'included':
      if (tx.success === false)
        return { title: 'Transaction failed', detail: 'It ran out of gas or was reverted. The network fee was charged.' };
      return probabilistic
        ? {
            title: 'In a block',
            detail: `Block ${tx.block ?? '…'} · ${depth ?? 1} of ${confirmations} confirmations`,
          }
        : { title: 'Transaction sent', detail: `In block ${tx.block ?? '…'} · confirmed after ${confirmations} blocks` };
    case 'confirmed':
      return probabilistic
        ? {
            title: 'Transaction confirmed',
            // Without a depth the record is past the depth the wallet follows: it is not read again.
            detail: `${depth !== undefined ? count(depth) : `At least ${count(followDepth)} when last checked`}. Proof of work: each new block makes a reversal less likely, none makes it impossible.`,
          }
        : { title: 'Transaction confirmed', detail: `Included successfully on ${network}` };
    case 'reverted':
      return { title: 'Transaction failed', detail: 'It ran out of gas or was reverted. The network fee was charged.' };
    case 'refused':
      return { title: 'Transaction refused', detail: 'The network refused it. Nothing was sent.' };
    case 'replaced':
      return {
        title: 'Transaction replaced',
        detail: reorged
          ? 'A chain reorganization removed its block, and another transaction now uses its nonce. It was not paid.'
          : 'Another transaction used its place. This one was never included.',
      };
    default:
      return { title: 'Sending…', detail: 'Waiting for a block' };
  }
}

/** A short status word for an activity row. */
export function evmStatusWord(tx: StageFields, confirmations?: number): string {
  const stage = evmStage(tx);
  if (tx.status === 'refused') return 'Refused';
  if (tx.status === 'replaced') return 'Replaced';
  if (stage === 'sent' && (tx.reorgs ?? 0) > 0) return 'Pending again';
  // On a proof-of-work network the row counts toward its confirmations.
  if (stage === 'included' && confirmations !== undefined) return `${tx.depth ?? 1} of ${confirmations}`;
  return { sent: 'Pending', included: 'In a block', confirmed: 'Confirmed', failed: 'Failed' }[
    stage as 'sent' | 'included' | 'confirmed' | 'failed'
  ] ?? 'Pending';
}

/** `1.5 QTH`, exact. */
export const qthText = (wei: string): string => `${formatUnits(BigInt(wei), 18)} QTH`;
/** A balance for a headline: at most six decimals, rounded down, so it never shows more than is
 * there. The exact amount goes beside it (`qthText`). */
export function qthShort(wei: string): string {
  const exact = formatUnits(BigInt(wei), 18);
  const [whole, fraction] = exact.split('.');
  const kept = (fraction ?? '').slice(0, 6).replace(/0+$/, '');
  return `${whole}${kept ? '.' + kept : ''}${fraction && fraction.length > 6 ? '…' : ''} QTH`;
}
