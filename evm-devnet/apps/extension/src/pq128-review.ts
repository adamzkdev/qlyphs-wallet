/** How a review window words a pq128 transaction and its progress. Pure: every value comes from the background. */
import { formatUnits } from '../../native/src/commands.ts';
import { UNLIMITED_ALLOWANCE } from '../../../packages/chain/src/evm/pq128/calls.ts';
import type { NamedCall } from '../../../packages/chain/src/evm/pq128/calls.ts';
import type { ActivityRecord } from './pq128-store.ts';
import type { AccountReview, TransactReview } from './pq128-transact.ts';
import type { TxStage } from './tx-progress.ts';

// The rows say what is signed in terms a person can check against another source: the recipient's
// registry record (its kind and its full identity), the value, the gas and fee caps, the function
// when the wallet knows it, the record of every account a token call names, and always the full
// calldata or init code. Nothing is shown that is not read from the transaction the wallet built.

export type Row = readonly [label: string, value: string];

export interface Pq128ReviewText {
  readonly title: string;
  readonly approve: string;
  /** The amount for the headline, `1.5 QTH`. */
  readonly amount: string;
  readonly rows: readonly Row[];
  readonly warning: string;
  /** An ERC-20 approval without limit: the warning says so first. */
  readonly unlimited: boolean;
}

const qth = (wei: string | bigint): string => `${formatUnits(BigInt(wei), 18)} QTH`;
/** A gas price in gwei, or in wei when it is a small fraction of one (an idle test network). */
const gasPrice = (wei: string): string => (BigInt(wei) < 1_000_000n ? `${wei} wei` : `${formatUnits(BigInt(wei), 9)} gwei`);
const grouped = (n: string | number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
/** 128 hex digits in groups of four, as the wallet shows identities for comparison by eye. */
const identityText = (hex: string): string => hex.match(/.{4}/g)!.join(' ');

const UNLIMITED_WARNING =
  'This approval has no limit: the spender can move all of this token from your account, now and later, until you revoke it.';

/** Whether the transaction is tied to the identity shown for `account`, and why not when it is not. */
const boundText = (account: AccountReview, from: string): string =>
  account.bound
    ? 'Yes: the network runs this transaction only while this address holds this identity'
    : account.handle === from
      ? 'No: this is your own account'
      : 'No: a reserved address, the same on every branch of the chain';

/** The record of an account a token call names, under the label of its argument: a handle inside
 * the calldata is shown with the identity it is bound to, as the recipient is. */
const partyRows = (label: string, party: AccountReview, from: string): Row[] => [
  [`${label} record`, `${party.kind}, recorded at block ${grouped(party.registeredAt)}`],
  [`${label} identity`, identityText(party.identity)],
  [`${label} bound to this identity`, boundText(party, from)],
  ...(party.codeBytes !== null
    ? ([[`${label} deployed code`, `${grouped(party.codeBytes)} bytes, commitment ${party.codeCommitment}`]] as Row[])
    : []),
];

function callRows(call: NamedCall, r: TransactReview): Row[] {
  const rows: Row[] = [['Function', call.signature]];
  for (const a of call.arguments) {
    // A long byte string (a public key, a statement) is named by its length here; its bytes are in
    // the calldata shown in full below.
    const bytes = a.type === 'bytes' ? (a.value.length - 2) / 2 : 0;
    const value =
      a.type === 'bytes' && bytes > 64
        ? `${grouped(bytes)} bytes`
        : a.type === 'uint256' && a.value === UNLIMITED_ALLOWANCE
          ? 'Unlimited (2^256 - 1)'
          : a.type === 'uint256' || a.type === 'uint64'
            ? grouped(a.value)
            : a.value;
    const label = a.name[0]!.toUpperCase() + a.name.slice(1);
    rows.push([label, value]);
    const party = r.parties.find((p) => p.argument === a.name);
    if (party) rows.push(...partyRows(label, party, r.from));
  }
  return rows;
}

/** Everything the review shows for `r`, asked for by `origin`. */
export function pq128ReviewText(r: TransactReview, origin: string): Pq128ReviewText {
  const create = r.kind === 'create';
  const to = r.recipient;
  const unlimited =
    r.call?.signature === 'approve(address,uint256)' && r.call.arguments[1]?.value === UNLIMITED_ALLOWANCE;
  const recipient: Row[] = to
    ? [
        [r.kind === 'call' ? 'Contract' : 'Recipient', to.handle],
        ['Recipient record', `${to.kind}, recorded at block ${grouped(to.registeredAt)}`],
        ['Recipient identity', identityText(to.identity)],
        ['Bound to this identity', boundText(to, r.from)],
        ...(to.codeBytes !== null
          ? ([['Deployed code', `${grouped(to.codeBytes)} bytes, commitment ${to.codeCommitment}`]] as Row[])
          : []),
      ]
    : [
        ['Creates', 'A new contract. The network assigns its address when the creation is included; the wallet shows it then.'],
        ['Init code commitment', r.initCodeCommitment ?? ''],
      ];
  const call: Row[] =
    r.kind === 'call' && r.dataBytes > 0
      ? r.call
        ? callRows(r.call, r)
        : [['Function', 'Not a function this wallet knows: check the calldata below']]
      : [];
  const data: Row[] =
    r.dataBytes === 0
      ? [[create ? 'Init code' : 'Calldata', 'None']]
      : [
          [create ? 'Init code length' : 'Calldata length', `${grouped(r.dataBytes)} bytes`],
          [create ? 'Init code keccak256' : 'Calldata keccak256', r.dataKeccak],
          [create ? 'Init code' : 'Calldata', '0x' + r.data],
        ];
  return {
    title: r.network + (r.kind === 'transfer' ? ' · Send QTH' : create ? ' · Create a contract' : ' · Contract call'),
    approve: r.kind === 'transfer' ? 'Send' : 'Sign and send',
    amount: qth(r.value),
    rows: [
      ...recipient,
      ...call,
      ['Amount', `${qth(r.value)} (${r.value} wei)`],
      ['Max network fee', qth(r.maxFee)],
      ['Maximum total', qth(BigInt(r.value) + BigInt(r.maxFee))],
      ['From', r.from],
      ['Sender identity', `${r.fromFingerprint} …`],
      // Not `Network`: that row folds away with the account, and the chain must stay in view.
      ['Chain', `${r.network} · chain ${r.chainId}`],
      ['Network id', identityText(r.networkId)],
      ['Gas limit', `${grouped(r.gasLimit)} (${grouped(r.intrinsicGas)} charged before anything runs)`],
      ['Max fee per gas', gasPrice(r.maxFeePerGas)],
      ['Priority fee per gas', gasPrice(r.maxPriorityFeePerGas)],
      ['Nonce', r.nonce],
      ...data,
      ['Requested by', origin],
    ],
    warning:
      (unlimited ? UNLIMITED_WARNING + ' ' : '') +
      `Sending signs exactly these fields with your Qlyphs EVM account key, for ${r.network} only. The wallet sends it and follows it until it is confirmed.`,
    unlimited,
  };
}

type Followed = Pick<ActivityRecord, 'status' | 'block' | 'created' | 'creation' | 'refusedCode'>;

/** A node's refusal of signed bytes, by its JSON-RPC error code only: the node's words are never shown. */
export const pq128RefusalText = (code: number): string =>
  `Refused by the node (node, sending): error ${code}. The wallet sends the same signed bytes again at each check and signs nothing new; if another transaction takes its nonce, it is marked replaced.`;

export function pq128Stage(r: Pick<ActivityRecord, 'status'>): TxStage {
  return ({ sent: 'sent', included: 'included', confirmed: 'confirmed', failed: 'failed', replaced: 'failed' } as const)[r.status];
}

/** Title and detail for the progress screen. Proof of work: a depth is never worded as final. */
export function pq128StageText(r: Followed, confirmations: number): { title: string; detail: string } {
  const made = r.created
    ? r.created.deleted
      ? ` Its contract ${r.created.handle} deleted itself in the same transaction.`
      : ` Contract created at ${r.created.handle}${r.created.codeBytes !== null ? ` (${grouped(r.created.codeBytes)} bytes of code)` : ''}.`
    : r.creation
      ? ' The wallet is reading the address the network gave the contract.'
      : '';
  switch (r.status) {
    case 'included':
      return { title: 'In a block', detail: `Block ${r.block ?? '…'} · confirmed after ${confirmations} blocks.${made}` };
    case 'confirmed':
      return {
        title: 'Transaction confirmed',
        detail: `At least ${confirmations} blocks deep. Each new block makes a reversal less likely, none makes it impossible.${made}`,
      };
    case 'failed':
      return { title: 'Transaction failed', detail: 'It ran out of gas or was reverted. The network fee was charged.' };
    case 'replaced':
      return { title: 'Transaction replaced', detail: 'Another transaction used its place. This one was never included.' };
    default:
      return r.refusedCode === undefined
        ? { title: 'Sending…', detail: 'Waiting for a block' }
        : { title: 'Refused by the node', detail: pq128RefusalText(r.refusedCode) };
  }
}
