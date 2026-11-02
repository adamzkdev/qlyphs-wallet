/** Presentation of a transaction's lifecycle. Pure: status comes only from the background history. */
import { feeKept } from './fee-copy.ts';
import { ledgerFull, ledgerFullCharge, refundText, verdictText } from './verdict-copy.ts';

export type TxStage =
  'signing' | 'approval' | 'sent' | 'included' | 'confirmed' | 'finalized' | 'failed';
export interface ProgressTx {
  hash: string;
  label: string;
  status: string;
  createdAt?: number;
  height?: number;
  nativeSuccess?: boolean | null;
  verdict?: string | null;
  /** A rejected operation whose Qlyphs fee was paid and is not refunded. */
  feeKept?: boolean;
}

export function txStage(tx: ProgressTx): TxStage {
  if (
    tx.nativeSuccess === false ||
    !!tx.verdict?.startsWith('rejected') ||
    ['expired', 'cancelled-before-broadcast'].includes(tx.status)
  )
    return 'failed';
  if (tx.status === 'finalized') return tx.nativeSuccess === true ? 'finalized' : 'included';
  if (tx.status === 'included') return tx.nativeSuccess === true ? 'confirmed' : 'included';
  return 'sent';
}

/** Display completion is successful inclusion; the journal still tracks actual finality. */
export function stageStep(stage: TxStage): number {
  return { signing: 0, approval: 0, sent: 1, included: 2, confirmed: 3, finalized: 3, failed: 0 }[
    stage
  ];
}

export function stageDone(stage: TxStage): boolean {
  return stage === 'confirmed' || stage === 'finalized' || stage === 'failed';
}

export interface ChainHeights {
  head: number;
  finalized: number;
  at: number;
}
export interface Finality {
  /** Blocks until the transaction's block is final. */
  remaining: number;
  /** 0..1 share of the finality window already covered. */
  progress: number;
  /** Estimated milliseconds, when the block rate is known. */
  eta?: number;
}
/** Blocks per millisecond over the observed samples, once there is enough signal. */
export function blockRate(samples: readonly ChainHeights[]): number | undefined {
  if (samples.length < 2) return undefined;
  const first = samples[0]!,
    last = samples[samples.length - 1]!;
  const blocks = last.head - first.head,
    ms = last.at - first.at;
  return ms >= 15_000 && blocks > 0 ? blocks / ms : undefined;
}
export function finality(
  tx: ProgressTx,
  chain: ChainHeights | undefined,
  rate?: number,
): Finality | undefined {
  if (!chain || !Number.isSafeInteger(tx.height)) return undefined;
  const window = Math.max(1, chain.head - chain.finalized);
  const remaining = Math.max(0, tx.height! - chain.finalized);
  return {
    remaining,
    progress: Math.min(1, Math.max(0, 1 - remaining / window)),
    ...(rate ? { eta: remaining / rate } : {}),
  };
}
export function formatEta(ms: number): string {
  if (ms < 60_000) return 'under a minute';
  const minutes = Math.round(ms / 60_000);
  return minutes < 60 ? `~${minutes} min` : `~${Math.round(minutes / 60)} h`;
}

export function stageText(
  stage: TxStage,
  tx?: ProgressTx,
  final?: Finality,
): { title: string; detail: string } {
  switch (stage) {
    case 'signing':
      return { title: 'Sending…', detail: 'Signing and sending to the network' };
    case 'approval':
      return { title: 'Waiting for approval', detail: 'Confirm in the Qlyphs window' };
    case 'sent':
      return {
        title: 'Sending…',
        detail:
          tx?.status === 'broadcast-uncertain' || tx?.status === 'unknown'
            ? 'Checking that the network received it'
            : 'Waiting for a block',
      };
    case 'included':
      // The funds have moved; what is left is the network's finality depth.
      return {
        title: 'Transaction sent',
        detail: !final
          ? 'In a block · waiting for finality'
          : final.remaining === 0
            ? 'Final in a moment'
            : final.eta !== undefined
              ? `Final in ${formatEta(final.eta)} · ${final.remaining} blocks`
              : `Final after ${final.remaining} more blocks`,
      };
    case 'confirmed':
      return { title: 'Transaction confirmed', detail: withRefund('Included successfully on Quantus', tx) };
    case 'finalized':
      return { title: 'Transaction confirmed', detail: withRefund('Final on Quantus', tx) };
    case 'failed':
      return {
        title: tx?.status === 'expired' ? 'Transaction expired' : 'Transaction failed',
        detail: failedDetail(tx),
      };
  }
}

/** A token created while its first buy was rejected: what happened to that buy's QTC. */
function withRefund(detail: string, tx?: ProgressTx): string {
  const refund = refundText(tx?.verdict ?? '');
  return refund ? `${detail}. The first buy was rejected. ${refund}` : detail;
}

/** What a failed transaction cost. The network fee is always charged once it is included; a
 * rejection the protocol decides after inclusion may also keep the Qlyphs fee, or leave QTC in a
 * token pool. */
function failedDetail(tx?: ProgressTx): string {
  if (tx?.status === 'expired' || tx?.status === 'cancelled-before-broadcast')
    return 'It was never included. Nothing was sent.';
  const verdict = tx?.verdict ?? '';
  if (tx?.nativeSuccess !== false && verdict.startsWith('rejected')) {
    if (ledgerFull(verdict)) {
      // What it paid besides the network fee: a refund owed, a lot payment, a Qlyphs fee kept, or a
      // native charge of its own call (a trading account's creation, an offer's proposal).
      const paid = /(refund owed|not refunded|no lot minted)$/.test(verdict);
      const charge = tx ? ledgerFullCharge(tx.label) : null;
      const fee =
        tx && feeKept(tx)
          ? ' The Qlyphs fee is not refunded.'
          : charge
            ? ` ${charge}`
            : paid
              ? ''
              : ' Only the network fee was charged.';
      return `The protocol rejected it. ${verdictText(verdict)}${fee}`;
    }
    const refund = refundText(verdict);
    if (refund) return `The protocol rejected it. ${refund}`;
    if (tx && feeKept(tx)) return 'The protocol rejected it. The Qlyphs fee is not refunded.';
  }
  return 'The network rejected it. Only the network fee was charged.';
}

/** The transaction the wallet should follow: the newest unfinished one from the last 30 minutes. */
export function trackedTransaction<T extends ProgressTx>(
  txs: readonly T[],
  now: number,
  after = 0,
): T | undefined {
  return txs
    .filter((tx) => (tx.createdAt ?? 0) > Math.max(after, now - 30 * 60_000))
    .filter((tx) => !stageDone(txStage(tx)))
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
}
