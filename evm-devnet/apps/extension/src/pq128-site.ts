/** What a connected site may ask of the pq128 wallet: a transaction to review, a receipt with the contract it created. */
import { fromHex } from '../../../packages/chain/src/evm/pq128/bytes.ts';
import type { EvmSendRequest } from './evm-request.ts';
import type { Pq128Wallet } from './pq128-wallet.ts';
import type { TransactRequest } from './pq128-transact.ts';

// A site names a recipient handle, a value and data, nothing else. It never chooses the sender's
// identity, the nonce, the network id or the bindings: the wallet reads those itself and shows
// them in its review (pq128-transact.ts).

/** A checked `eth_sendTransaction` request (evm-request.ts) as the transaction builder takes it. */
export function transactRequest(r: EvmSendRequest): TransactRequest {
  return {
    from: fromHex(r.from, 20),
    to: r.to === null ? null : fromHex(r.to, 20),
    value: r.value,
    data: fromHex(r.data),
    ...(r.gas !== undefined ? { gas: r.gas } : {}),
    ...(r.maxFeePerGas !== undefined ? { maxFeePerGas: r.maxFeePerGas } : {}),
    ...(r.maxPriorityFeePerGas !== undefined ? { maxPriorityFeePerGas: r.maxPriorityFeePerGas } : {}),
  };
}

/**
 * The node's receipt for `alias`, with `contractAddress` filled in when it is the receipt of a
 * creation this wallet signed. A pq128 node reports none: the address is not a function of sender
 * and nonce. The wallet names the handle it found through the creation event's identity
 * (pq128-created.ts), so tools that read `contractAddress` get the contract this exact transaction
 * made. Until the wallet has read that handle the answer is null, as for a transaction not yet in
 * a block: a tool that takes the first receipt it sees (forge create does) would otherwise read a
 * successful creation without an address. Which transaction it is comes from the alias that was
 * asked for and the wallet's own record of it, never from a field of the node's answer. Every other
 * receipt, a failed creation's included, is returned as it is.
 */
export async function siteReceipt(wallet: Pq128Wallet, alias: string, receipt: unknown): Promise<unknown> {
  if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt)) return receipt;
  const r = receipt as { contractAddress?: unknown; status?: unknown };
  if (r.status !== '0x1' || (r.contractAddress !== null && r.contractAddress !== undefined)) return receipt;
  const mine = async () => (await wallet.store.load()).activity?.find((x) => x.alias === alias.toLowerCase() && x.creation);
  let record = await mine();
  if (!record) return receipt;
  // Included, but the wallet has not followed it since: one follow reads the contract's handle.
  if (!record.created) {
    await wallet.payments.follow().catch(() => undefined);
    record = await mine();
  }
  return record?.created ? { ...r, contractAddress: record.created.handle } : null;
}
