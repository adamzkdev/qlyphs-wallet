/** Fixed wording of the pq128 wallet's refusals of a call or a creation. No signing code: any bundle can import it. */

// Each text names the part that refused (the wallet, the network's rule, the node), so a person can
// tell a mistake of theirs from a network condition. The window shows only texts from this list.

export const PQ128_SENDER_ERROR =
  'This account is not registered yet: receive a first payment to register it.';
export const PQ128_BACKUP_ERROR = 'Confirm your recovery phrase first.';
export const PQ128_NO_WALLET_ERROR = 'Create or restore a Qlyphs EVM wallet first';
export const PQ128_FROM_ERROR = 'This transaction is not from the selected Qlyphs EVM account.';
export const PQ128_OPEN_ERROR = 'Wait for your last transaction to settle.';
export const PQ128_NETWORK_ERROR = 'Could not reach the Qlyphs EVM node (node: no answer).';
export const PQ128_WRONG_NETWORK_ERROR =
  'The Qlyphs EVM node is not on the network this wallet signs for (network check: its chain id, block 0, domain, profile or network id differ).';
/** What `Pq128Chain.check` throws when the node answers as another network; shown as the text above. */
export const PQ128_MISMATCH = 'EVM network mismatch';
/** A workflow's failure as the window may show it: a network mismatch named as such. */
export const pq128Failure = (error: unknown): unknown =>
  error instanceof Error && error.message === PQ128_MISMATCH ? Error(PQ128_WRONG_NETWORK_ERROR, { cause: error }) : error;
export const PQ128_NO_RECORD_ERROR =
  'No account is registered at this address on this network. Nothing was signed.';
export const PQ128_TOMBSTONE_ERROR =
  'The contract at this address was deleted: a transaction to it runs no code. Nothing was signed.';
export const PQ128_PARTY_NO_RECORD_ERROR =
  'This token call names an address where no account is registered on this network (wallet rule: tokens or an allowance given there cannot be tied to an account). Nothing was signed.';
export const PQ128_NOT_CREDITABLE_ERROR =
  'The network refuses value sent to this kind of account (network rule: only key accounts, contracts and the burn address receive QTH).';
export const PQ128_REGISTRY_VALUE_ERROR =
  'The network refuses value sent to the registry with this function (network rule: only its three paying functions accept QTH).';
export const PQ128_INITCODE_EMPTY_ERROR = 'A contract creation needs its init code.';
export const PQ128_INITCODE_SIZE_ERROR =
  'This init code is larger than the network allows (49,152 bytes).';
export const PQ128_INPUT_SIZE_ERROR = 'This calldata is larger than one transaction can carry.';
export const PQ128_FEE_ERROR = 'The fees of this transaction are below what the network charges now.';
export const PQ128_GAS_LOW_ERROR =
  'This gas limit is below what the network charges before running the transaction.';
export const PQ128_GAS_HIGH_ERROR = 'This gas limit is above what one transaction or one block may use.';
export const PQ128_ESTIMATE_ERROR =
  'The node could not run this transaction to set its gas limit: it would fail as it stands.';
export const PQ128_BALANCE_ERROR = 'Not enough QTH for this amount and the largest network fee.';
export const PQ128_REVIEW_CHANGED_ERROR = 'The review changed; review again';
export const PQ128_REQUEST_ERROR =
  'The wallet could not read this request: check the recipient address, the amount and the data.';
export const PQ128_REVIEW_OPEN_ERROR = 'Another transaction is waiting for review. Approve or reject it first.';

export const PQ128_ERRORS: readonly string[] = [
  PQ128_SENDER_ERROR,
  PQ128_BACKUP_ERROR,
  PQ128_NO_WALLET_ERROR,
  PQ128_FROM_ERROR,
  PQ128_OPEN_ERROR,
  PQ128_NETWORK_ERROR,
  PQ128_WRONG_NETWORK_ERROR,
  PQ128_NO_RECORD_ERROR,
  PQ128_TOMBSTONE_ERROR,
  PQ128_PARTY_NO_RECORD_ERROR,
  PQ128_NOT_CREDITABLE_ERROR,
  PQ128_REGISTRY_VALUE_ERROR,
  PQ128_INITCODE_EMPTY_ERROR,
  PQ128_INITCODE_SIZE_ERROR,
  PQ128_INPUT_SIZE_ERROR,
  PQ128_FEE_ERROR,
  PQ128_GAS_LOW_ERROR,
  PQ128_GAS_HIGH_ERROR,
  PQ128_ESTIMATE_ERROR,
  PQ128_BALANCE_ERROR,
  PQ128_REVIEW_CHANGED_ERROR,
  PQ128_REQUEST_ERROR,
  PQ128_REVIEW_OPEN_ERROR,
];
