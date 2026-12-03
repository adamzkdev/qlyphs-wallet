/** Follows one signed Qlyphs EVM transaction on the node: its receipt by hash, the same bytes resent. */
import { checkEvmChain, evmRpc, EvmRpcError, quantity } from './evm-network.ts';
import type { EvmNetwork } from './evm-network.ts';
import { afterBroadcast, nextEvmStep, onNetwork } from './evm-journal.ts';
import type { EvmBroadcast, EvmObservation, EvmRecord } from './evm-journal.ts';

/** Sends the record's own signed bytes and records the outcome. Never signs anything. */
export async function broadcastEvm(
  network: EvmNetwork,
  record: EvmRecord,
  now: () => number = Date.now,
  fetcher: typeof fetch = fetch,
): Promise<EvmRecord> {
  // Bytes signed for another network (another domain sharing this genesis included) never go here.
  if (record.raw === undefined || !onNetwork(record, network)) return record;
  let outcome: EvmBroadcast;
  try {
    // Checked on every send: bytes signed for this chain never go to a node of another one.
    await checkEvmChain(network, fetcher);
    const hash = await evmRpc(network, 'eth_sendRawTransaction', [record.raw], fetcher);
    outcome = typeof hash === 'string' ? { kind: 'accepted', hash: hash.toLowerCase() } : { kind: 'unknown' };
  } catch (error) {
    outcome = error instanceof EvmRpcError ? { kind: 'refused' } : { kind: 'unknown' };
  }
  let known = false;
  if (outcome.kind === 'refused')
    try {
      known = (await evmRpc(network, 'eth_getTransactionByHash', [record.hash], fetcher)) !== null;
    } catch {
      // Whether the node holds it is unknown: the send stays open and is tried again.
      outcome = { kind: 'unknown' };
    }
  return afterBroadcast(record, outcome, known, now());
}

/** What the node says of the record now: nonce first, then the receipt (see EvmObservation). */
export async function observeEvm(
  network: EvmNetwork,
  record: EvmRecord,
  fetcher: typeof fetch = fetch,
): Promise<EvmObservation> {
  await checkEvmChain(network, fetcher);
  const latestNonce = quantity(
    await evmRpc(network, 'eth_getTransactionCount', [record.from, 'latest'], fetcher),
  );
  const [receipt, tx, head] = await Promise.all([
    evmRpc(network, 'eth_getTransactionReceipt', [record.hash], fetcher),
    evmRpc(network, 'eth_getTransactionByHash', [record.hash], fetcher),
    evmRpc(network, 'eth_blockNumber', [], fetcher),
  ]);
  const r = receipt as {
    transactionHash?: unknown;
    blockNumber?: unknown;
    status?: unknown;
    gasUsed?: unknown;
  } | null;
  return {
    latestNonce,
    receipt:
      r && typeof r === 'object'
        ? {
            transactionHash: String(r.transactionHash).toLowerCase(),
            blockNumber: Number(quantity(r.blockNumber)),
            success: quantity(r.status) === 1n,
            gasUsed: quantity(r.gasUsed).toString(),
          }
        : null,
    known: tx !== null,
    head: Number(quantity(head)),
  };
}

/** One reconciliation of an open record: read, step, and resend the same bytes when due. An
 * unreachable node leaves the record as it was. `head` is the node's block number when it answered. */
export async function reconcileEvm(
  network: EvmNetwork,
  record: EvmRecord,
  now: () => number = Date.now,
  fetcher: typeof fetch = fetch,
): Promise<{ record: EvmRecord; head?: number }> {
  if (!onNetwork(record, network)) return { record };
  let seen: EvmObservation;
  try {
    seen = await observeEvm(network, record, fetcher);
  } catch {
    return { record };
  }
  const step = nextEvmStep(record, seen, now(), network.confirmations, network.followDepth);
  return {
    record: step.rebroadcast ? await broadcastEvm(network, step.record, now, fetcher) : step.record,
    head: seen.head,
  };
}
