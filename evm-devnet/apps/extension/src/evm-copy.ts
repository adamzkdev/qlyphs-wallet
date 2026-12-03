/** Qlyphs EVM wording shared by the background and the UI: the refusals a window may show. No
 * signing code, so the UI bundle can import it. */
export const EVM_NETWORK_ERROR =
  'Could not reach the Qlyphs EVM network, or it is not the network this wallet signs for';
export const EVM_FROM_ERROR = 'This transaction is not from the active account';
export const EVM_FEE_ERROR = 'The fees of this transaction are below what the network charges now';
export const EVM_GAS_ERROR = 'Could not set a gas limit this transaction can run with';
export const EVM_BALANCE_ERROR = 'Not enough QTH for this amount and the network fee';
export const EVM_PENDING_ERROR =
  'Your previous QTH transaction has not settled yet. Wait for it, then try again.';
export const EVM_KEY_ERROR = 'This transaction is not signed by the active account';
export const EVM_ACCOUNT_KEY_ERROR =
  "This account's key cannot be used on the Qlyphs EVM network. Add a new account to use it.";
export const EVM_NEW_WALLET_ERROR = 'Could not create a wallet. Try again.';
export const EVM_ERRORS: readonly string[] = [
  EVM_NETWORK_ERROR,
  EVM_FROM_ERROR,
  EVM_FEE_ERROR,
  EVM_GAS_ERROR,
  EVM_BALANCE_ERROR,
  EVM_PENDING_ERROR,
  EVM_KEY_ERROR,
  EVM_ACCOUNT_KEY_ERROR,
  EVM_NEW_WALLET_ERROR,
];
