/** What the wallet says once v2 lot issuance closed: no lot is minted any more, holdings stay. */

/** A mint session stopped because the token can no longer mint. */
export const LOTS_CLOSED_TEXT = 'Stopped: minting is closed for this lot token.';
/** A lot this account paid for after the closure: the chain minted nothing and recorded the payment
 * for its payer, who receives tokens for it when the token moves to the curve. The copy promises no date and
 * no amount. */
export const LOT_OWED_BACK_TEXT =
  'Stopped: minting is closed for this lot token. Your payment is recorded; you’ll receive your tokens automatically when this token moves to the curve.';
/** What a v2 token shows once its issuance closed. */
export const TOKEN_LOTS_CLOSED_TEXT = 'Minting closed; existing tokens remain transferable.';
