/** Signing and following the wallet's transactions v2: descriptor payments, calls and creations. */
import { fromHex, toHex } from '../../../packages/chain/src/evm/pq128/bytes.ts';
import { codeCommitment } from '../../../packages/chain/src/evm/pq128/creation.ts';
import { identityFingerprint, parseDescriptor, paymentRoute } from '../../../packages/chain/src/evm/pq128/descriptor.ts';
import type { Descriptor, PaymentRoute } from '../../../packages/chain/src/evm/pq128/descriptor.ts';
import { encodeRegisterAndCredit, REGISTRY, REGISTRY_BYTES } from '../../../packages/chain/src/evm/pq128/registry.ts';
import { signHedged } from '../../../packages/chain/src/evm/pq128/sign.ts';
import {
  BINDING_GAS, MAX_GAS, TRANSFER_GAS, TX_CONTEXT, txV2Alias, txV2Envelope, txV2Id, txV2SigningBytes,
} from '../../../packages/chain/src/evm/pq128/tx-v2.ts';
import type { TxV2 } from '../../../packages/chain/src/evm/pq128/tx-v2.ts';
import { accountIdentity, accountKeys, backedUp, master } from './pq128-masters.ts';
import type { Random } from './pq128-masters.ts';
import type { ActivityRecord, Pq128Store, StoreState } from './pq128-store.ts';
import type { Inclusion, NodeReads, Pq128Chain } from './pq128-chain.ts';
import { PQ128_BACKUP_ERROR, PQ128_NO_WALLET_ERROR, PQ128_OPEN_ERROR, PQ128_REVIEW_CHANGED_ERROR, PQ128_SENDER_ERROR } from './pq128-copy.ts';
import { createdContract } from './pq128-created.ts';
import { buildTransaction } from './pq128-transact.ts';
import type { TransactRequest, TransactReview } from './pq128-transact.ts';
import { EvmRpcError } from './evm-network.ts';

/** The history keeps at least the newest 200 payments. An older one is dropped only once settled
 * for 10,000 blocks: until then a reorganization can still reopen it, and resending it needs its
 * stored bytes. Confirmation depth makes a reorganization unlikely, never impossible (SPEC-pq128 6.9);
 * deeper than this, a payment beyond the newest 200 is no longer followed. */
const MAX_ACTIVITY = 200;
const RETAIN_BLOCKS = 10_000n;

const isOpen = (r: ActivityRecord) => r.status === 'sent' || r.status === 'included';

/**
 * Sends signed bytes and returns the node's JSON-RPC error code if it refused them, `null` if it
 * accepted them or already holds them, `undefined` if no answer arrived. Never throws: the record
 * is saved before the first send and every outcome leaves it to `follow`. The node's words are
 * never kept.
 */
async function sendOnce(node: NodeReads, raw: Uint8Array, alias: string): Promise<number | null | undefined> {
  try {
    await node.send(raw, alias);
    return null;
  } catch (error) {
    if (!(error instanceof EvmRpcError)) return undefined;
    // "Already known" is not a refusal: after a reorganization the node may hold the bytes already.
    return (await node.holds(alias).catch(() => false)) ? null : error.code;
  }
}

/** What the review shows before signing; `digest` ties the approval to these exact bytes. */
export interface SendReview {
  readonly route: PaymentRoute['kind'];
  readonly recipientIdentity: string;
  readonly recipientFingerprint: string;
  readonly recipientHandle: string | null;
  readonly value: string;
  readonly maxFee: string;
  readonly nonce: string;
  readonly signingBytes: string;
}

/** A built transaction waiting for its approval: the fields to sign, the bytes its review showed,
 * the account that signs, and how the history will describe it. */
interface Prepared {
  readonly tx: TxV2;
  readonly signingBytes: string;
  readonly masterId: string;
  readonly account: number;
  readonly route: ActivityRecord['route'];
  readonly recipient: string;
  readonly origin?: string;
}

/** A call or a creation built for a requester (a site, or the wallet's own form): its review, and
 * the handle `Payments.sign` takes back. Only `Payments.prepareTransaction` makes one. */
export class PreparedTransaction {
  readonly review: TransactReview;
  /** @internal */
  readonly prepared: Prepared;
  constructor(review: TransactReview, prepared: Prepared) {
    this.review = review;
    this.prepared = prepared;
  }
}

export class Payments {
  private readonly store: Pq128Store;
  private readonly chain: Pq128Chain;
  private readonly random: Random;
  private prepared: Prepared | undefined;
  constructor(store: Pq128Store, chain: Pq128Chain, random: Random) {
    this.store = store;
    this.chain = chain;
    this.random = random;
  }

  /** The selected account's handle, which must be registered: only a registered key can send. */
  private async sender(s: StoreState, node: NodeReads): Promise<{ masterId: string; account: number; identity: Uint8Array; handle: Uint8Array }> {
    if (!s.selected) throw Error(PQ128_NO_WALLET_ERROR);
    const m = master(s, s.selected.master);
    // Looking up the sender publishes its identity: not before the backups are confirmed.
    if (!backedUp(m)) throw Error(PQ128_BACKUP_ERROR);
    const identity = await accountIdentity(this.store, m.id, s.selected.account);
    const handle = await node.resolve(identity);
    if (!handle) throw Error(PQ128_SENDER_ERROR);
    return { masterId: m.id, account: s.selected.account, identity, handle };
  }

  /** The selected account's handle when it can send (backed up and registered), else null: what a
   * connected site is shown as the account. */
  async account(): Promise<Uint8Array | null> {
    const s = await this.store.load();
    if (!s.selected || !backedUp(master(s, s.selected.master))) return null;
    const node = await this.chain.checked();
    return node.resolve(await accountIdentity(this.store, s.selected.master, s.selected.account));
  }

  /**
   * Builds a call or a contract creation for the selected account (pq128-transact.ts) without
   * touching the payment form's own review: the caller keeps the result and hands it to `sign`.
   * `origin` names the site that asked, for the history.
   */
  async prepareTransaction(request: TransactRequest, origin?: string): Promise<PreparedTransaction> {
    const s = await this.store.load();
    if ((s.activity ?? []).some((r) => r.status === 'sent')) throw Error(PQ128_OPEN_ERROR);
    const node = await this.chain.checked();
    const from = await this.sender(s, node);
    const { tx, review } = await buildTransaction(this.chain, node, from, request);
    return new PreparedTransaction(review, {
      tx, signingBytes: review.signingBytes, masterId: from.masterId, account: from.account,
      route: review.kind, recipient: review.recipient?.fingerprint ?? '', ...(origin ? { origin } : {}),
    });
  }

  /** Validates the descriptor against this network and the chain, then builds the transaction. */
  async prepare(text: string, value: bigint): Promise<SendReview> {
    this.prepared = undefined;
    if (typeof value !== 'bigint' || value <= 0n) throw Error('Enter an amount above zero');
    const s = await this.store.load();
    if (s.selected && !backedUp(master(s, s.selected.master))) throw Error(PQ128_BACKUP_ERROR);
    if ((s.activity ?? []).some((r) => r.status === 'sent')) throw Error(PQ128_OPEN_ERROR);
    const d: Descriptor = parseDescriptor(text, this.chain.networkId);
    const node = await this.chain.checked();
    const from = await this.sender(s, node);
    if (toHex(d.identity) === toHex(from.identity)) throw Error('This is your own address.');
    const [registeredAt, head] = await Promise.all([node.resolve(d.identity), node.head()]);
    const record = d.handle ? await node.record(d.handle) : null;
    const route = paymentRoute(d, { registeredAt, record, head }, this.chain.network.pq128.depth);
    const [nonce, fees, balance] = await Promise.all([node.nonce(from.handle), node.fees(), node.balance(from.handle)]);
    let to: Uint8Array, input: Uint8Array, bindings: TxV2['bindings'], gasLimit: bigint;
    if (route.kind === 'bound-transfer') {
      to = route.handle;
      input = new Uint8Array();
      bindings = [{ handle: route.handle, identity: d.identity }];
      gasLimit = TRANSFER_GAS + BINDING_GAS;
    } else {
      to = REGISTRY_BYTES;
      input = encodeRegisterAndCredit(d.identity, d.statement!.publicKey, d.statement!.signature);
      bindings = [];
      const estimate = await node.estimateGas(from.handle, REGISTRY, value, input);
      gasLimit = estimate + estimate / 5n > MAX_GAS ? MAX_GAS : estimate + estimate / 5n;
    }
    const tx: TxV2 = {
      networkId: this.chain.networkId, chainId: BigInt(this.chain.network.chainId), sender: from.handle,
      senderIdentity: from.identity, nonce, ...fees, gasLimit, to, value, input, bindings,
    };
    const maxFee = gasLimit * fees.maxFeePerGas;
    if (balance < value + maxFee) throw Error('Not enough QTH for this amount and the network fee.');
    const review: SendReview = {
      route: route.kind, recipientIdentity: toHex(d.identity), recipientFingerprint: identityFingerprint(d.identity),
      recipientHandle: route.kind === 'bound-transfer' ? '0x' + toHex(route.handle) : null, value: value.toString(),
      maxFee: maxFee.toString(), nonce: nonce.toString(), signingBytes: toHex(txV2SigningBytes(tx)),
    };
    this.prepared = {
      tx, signingBytes: review.signingBytes, masterId: from.masterId, account: from.account,
      route: review.route, recipient: review.recipientFingerprint,
    };
    return review;
  }

  /** Approves the payment form's review: signs it if `signingBytes` are the bytes it showed. */
  async approve(signingBytes: string): Promise<ActivityRecord> {
    const p = this.prepared;
    this.prepared = undefined;
    if (!p) throw Error(PQ128_REVIEW_CHANGED_ERROR);
    return this.signPrepared(p, signingBytes);
  }

  /** Approves a transaction built by `prepareTransaction`, the same way. */
  sign(transaction: PreparedTransaction, signingBytes: string): Promise<ActivityRecord> {
    return this.signPrepared(transaction.prepared, signingBytes);
  }

  /**
   * Signs exactly the reviewed bytes (rebuilt and compared), with hedged ML-DSA-87 under the fixed
   * transaction context, saves the signed transaction, then sends it. A refusal here signed nothing
   * that can reach the network: the record is saved before the first send, and once saved this
   * never throws.
   */
  private async signPrepared(p: Prepared, signingBytes: string): Promise<ActivityRecord> {
    if (p.signingBytes !== signingBytes) throw Error(PQ128_REVIEW_CHANGED_ERROR);
    const node = await this.chain.checked();
    const message = txV2SigningBytes(p.tx);
    if (toHex(message) !== signingBytes) throw Error(PQ128_REVIEW_CHANGED_ERROR);
    const k = await accountKeys(this.store, p.masterId, p.account);
    let signature: Uint8Array;
    try {
      if (toHex(k.identity) !== toHex(p.tx.senderIdentity)) throw Error('Signing key does not match the account');
      signature = signHedged(message, k.secretKey, k.publicKey, TX_CONTEXT, this.random);
    } finally {
      k.secretKey.fill(0);
    }
    const raw = txV2Envelope(p.tx, signature);
    const txid = txV2Id(raw);
    const record: ActivityRecord = {
      txid: toHex(txid), alias: txV2Alias(p.tx.sender, p.tx.nonce, txid), raw: toHex(raw), from: toHex(p.tx.sender),
      nonce: p.tx.nonce.toString(), to: p.tx.to ? toHex(p.tx.to) : '', recipient: p.recipient, route: p.route,
      value: p.tx.value.toString(), createdAt: Date.now(), status: 'sent',
      ...(p.origin ? { origin: p.origin } : {}),
      // Kept so the contract's handle can be found once the creation is in a block.
      ...(p.tx.to === null
        ? { creation: { senderIdentity: toHex(p.tx.senderIdentity), initCodeCommitment: toHex(codeCommitment(p.tx.input)) } }
        : {}),
    };
    await this.store.update((t) => {
      if ((t.activity ?? []).some((r) => r.status === 'sent')) throw Error(PQ128_OPEN_ERROR);
      t.activity = [record, ...(t.activity ?? [])];
    });
    // An answer that never arrives leaves the record open: `follow` sends the same bytes again. A
    // refusal is kept on the record, so the window can say the node refused it.
    const refused = await sendOnce(node, raw, record.alias);
    if (typeof refused !== 'number') return record;
    const kept = { ...record, refusedCode: refused };
    await this.store
      .update((t) => {
        const r = (t.activity ?? []).find((x) => x.txid === record.txid);
        if (r && r.status === 'sent') r.refusedCode = refused;
      })
      .catch(() => undefined);
    return kept;
  }

  /**
   * Follows what the wallet sent, after checking the node. Open records (sent, included) are checked
   * every time: included, confirmed after K blocks, failed, or replaced when another transaction used
   * the nonce; one the chain does not hold, with its nonce still free, is sent again with the same
   * bytes. Settled records (confirmed, failed, replaced) are checked again whenever the block the last
   * follow ended on is no longer canonical, since a reorganization can take their inclusion away: then
   * they are reopened and sent again, or found included again, or replaced.
   *
   * Every answer is read against one head `h`, whose block id is read first: an inclusion above `h`
   * stays open, nonces are read at `h`, and `h` becomes the next anchor only if its block is still
   * canonical once the records are checked, and only if no record joined the store meanwhile (its
   * activity generation is unchanged under the final write). So a settled record is always settled at
   * or below a block the next follow can test, by a follow that saw it.
   */
  async follow(): Promise<void> {
    const s = await this.store.load();
    const generation = s.activityGeneration ?? 0;
    const records = s.activity ?? [];
    if (records.length === 0) return;
    const node = await this.chain.checked();
    const head = await node.head();
    const headId = await node.blockId(head);
    if (headId === null) throw Error('The node did not name its head block');
    const anchor = s.followed;
    const unchanged =
      !!anchor &&
      typeof anchor.block === 'string' &&
      /^(0|[1-9][0-9]*)$/.test(anchor.block) &&
      BigInt(anchor.block) <= head &&
      (await node.blockId(BigInt(anchor.block))) === anchor.id;
    const updates = new Map<string, Partial<ActivityRecord>>();
    // A record that stays in the same settled status keeps the head it first settled at.
    const since = (r: ActivityRecord, status: ActivityRecord['status']) => (r.status === status && r.settledAt) || head.toString();
    for (const r of records) {
      // A settled record is left alone while the anchor holds, except a creation whose contract
      // was not found yet: that lookup is tried again.
      if (!isOpen(r) && unchanged && !(r.creation && r.status === 'confirmed' && !r.created)) continue;
      const at = await node.inclusion(fromHex(r.txid, 64), r.alias);
      if (at && at.block <= head) {
        const deep = head - at.block + 1n;
        const status = !at.success ? 'failed' : deep >= BigInt(this.chain.network.confirmations) ? 'confirmed' : 'included';
        updates.set(r.txid, {
          status, block: at.block.toString(), settledAt: status === 'included' ? undefined : since(r, status),
          created: at.success ? await this.created(node, r, at) : undefined, refusedCode: undefined,
        });
        continue;
      }
      if (at) {
        updates.set(r.txid, { status: 'included', block: at.block.toString(), settledAt: undefined, created: undefined, refusedCode: undefined });
        continue;
      }
      if ((await node.nonce(fromHex(r.from, 20), head)) > BigInt(r.nonce)) {
        updates.set(r.txid, { status: 'replaced', block: undefined, settledAt: since(r, 'replaced'), created: undefined, refusedCode: undefined });
      } else {
        // Not on this chain and its nonce is free: the signed bytes go out again, never new ones.
        // A send with no answer keeps the refusal the node gave before, if any.
        const refused = await sendOnce(node, fromHex(r.raw), r.alias);
        updates.set(r.txid, {
          status: 'sent', block: undefined, settledAt: undefined, created: undefined,
          refusedCode: refused === undefined ? r.refusedCode : refused ?? undefined,
        });
      }
    }
    const stillCanonical = (await node.blockId(head)) === headId;
    await this.store.update((t) => {
      for (const r of t.activity ?? []) {
        const u = updates.get(r.txid);
        if (!u) continue;
        Object.assign(r, u);
        for (const k of ['block', 'settledAt', 'created', 'refusedCode'] as const) if (r[k] === undefined) delete r[k];
      }
      // Records merged in while this follow ran were checked by nobody: the anchor stays as the merge
      // left it (absent, or set since by a follow that read them).
      const sameRecords = (t.activityGeneration ?? 0) === generation;
      if (sameRecords && stillCanonical) t.followed = { block: head.toString(), id: headId };
      else if (sameRecords) delete t.followed;
      t.activity = (t.activity ?? []).filter(
        (r, i) => i < MAX_ACTIVITY || isOpen(r) || r.settledAt === undefined || head - BigInt(r.settledAt) < RETAIN_BLOCKS,
      );
    });
  }

  /**
   * The contract a successful creation made, read at its current inclusion `at`. It is looked up
   * again at every follow that checks the record, so a reorganization that moves the transaction
   * replaces the handle with the one the new branch gave it. A lookup that fails leaves it unset:
   * the transaction's own status never depends on it.
   */
  private async created(node: NodeReads, r: ActivityRecord, at: Inclusion): Promise<ActivityRecord['created']> {
    if (!r.creation || at.blockId === undefined || at.index === undefined) return undefined;
    try {
      return (
        (await createdContract(node, this.chain.networkId, {
          txid: fromHex(r.txid, 64), senderIdentity: fromHex(r.creation.senderIdentity, 64),
          initCodeCommitment: fromHex(r.creation.initCodeCommitment, 64), blockId: at.blockId, index: at.index,
        })) ?? undefined
      );
    } catch {
      return undefined;
    }
  }
}
