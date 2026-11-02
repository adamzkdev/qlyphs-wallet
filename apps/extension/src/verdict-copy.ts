/** How the wallet words the protocol's verdicts for people. The activity list, the explorer and the
 * transaction status share it. No protocol code, so the UI bundle can import it. */

/** A rejected curve buy (or first buy) leaves its QTC in the token pool: the verdict says whether it
 * is owed back, and how much. A token that does not exist has a pool of its own, whose refund costs
 * 0.2 QTC (PROGRESSIVE-MINT-V3.md section 4.2): the refund is the QTC sent less that cost, and below
 * 0.201 QTC there is none. Past the settlement line (20,000 owed payouts) nothing sent is refunded: it
 * is excluded funding, kept by the pool and owed to no one (sections 4.2 and 8.3). */
export const REFUND_OWED =
  'Your QTC is owed back as a refund: the token pool pays it later, in a separate payment.';
export const VOID_REFUND_OWED =
  'Your QTC, less 0.2 QTC for the cost of refunding it, is owed back: the token does not exist, so its own pool pays the refund later, in a separate payment.';
export const NOT_REFUNDED =
  'The QTC you sent is below the smallest refund the token pool pays, so it stays in the pool.';
export const VOID_NOT_REFUNDED =
  'The token does not exist, and the QTC you sent is below the 0.201 QTC a refund needs, so it stays in the pool.';
export const LINE_NOT_REFUNDED =
  'Qlyphs had 20,000 payouts waiting when this was included. Past that line nothing sent is refunded: the QTC you sent stays in the token pool for good, owed to no one.';
/** The same for a transaction the wallet did not send (the explorer shows any transaction ID). */
const REFUND_OWED_TO_SENDER =
  'The QTC is owed back to its sender as a refund: the token pool pays it later, in a separate payment.';
const VOID_REFUND_OWED_TO_SENDER =
  'The QTC, less 0.2 QTC for the cost of refunding it, is owed back to its sender: the token does not exist, so its own pool pays the refund later, in a separate payment.';
const NOT_REFUNDED_TO_SENDER =
  'The QTC sent is below the smallest refund the token pool pays, so it stays in the pool.';
const VOID_NOT_REFUNDED_TO_SENDER =
  'The token does not exist, and the QTC sent is below the 0.201 QTC a refund needs, so it stays in the pool.';
const LINE_NOT_REFUNDED_TO_SENDER =
  'Qlyphs had 20,000 payouts waiting when this was included. Past that line nothing sent is refunded: the QTC sent stays in the token pool for good, owed to no one.';

/** What became of the QTC a rejected curve operation sent, read from the end of its verdict, or null
 * when the verdict says nothing of it. `own` is false for a transaction the wallet did not send. */
export function refundText(verdict: string, own = true): string | null {
  if (verdict.endsWith('void refund owed')) return own ? VOID_REFUND_OWED : VOID_REFUND_OWED_TO_SENDER;
  if (verdict.endsWith('refund owed')) return own ? REFUND_OWED : REFUND_OWED_TO_SENDER;
  if (verdict.endsWith('of a void pool, not refunded')) return own ? VOID_NOT_REFUNDED : VOID_NOT_REFUNDED_TO_SENDER;
  if (verdict.endsWith('settlement line reached, not refunded')) return own ? LINE_NOT_REFUNDED : LINE_NOT_REFUNDED_TO_SENDER;
  if (verdict.endsWith('not refunded')) return own ? NOT_REFUNDED : NOT_REFUNDED_TO_SENDER;
  return null;
}

/** Every refusal of the ledger's admission line starts with this verdict. On a network with curve
 * tokens the ledger holds at most so many records, and once it does, nothing that would add one is
 * accepted: no new token, Quark, holder, account, offer or multisig. Sells and claims, transfers to
 * someone who already holds the token, and the settlement of offers already listed go on. The
 * ledger may stay full for good, so the copy promises no end to it. */
const LEDGER_FULL = 'rejected: ledger full';
const AT_CAPACITY = 'Qlyphs has reached capacity and takes no new tokens, holders, accounts or offers.';

/** The refusal of an operation that would add a holding of an existing token past the holdings line
 * (packages/native holdings.ts HOLDINGS_FULL, written out here so the UI bundle stays free of protocol
 * code): it changed nothing. */
export const HOLDINGS_LINE_VERDICT = 'rejected: holdings line reached';
export const HOLDINGS_LINE_REFUSED = 'Refused: existing tokens had reached their shared limit of 2,250 holdings, and this would have added one.';

export const ledgerFull = (verdict: string | null | undefined): boolean =>
  typeof verdict === 'string' && verdict.startsWith(LEDGER_FULL);

/** A verdict as the wallet shows it: a refusal because the ledger is full in plain words, with what
 * became of what it paid, and any other verdict exactly as the protocol wrote it. `own` is false for
 * a transaction the wallet did not send, whose QTC is not the viewer's. */
export function verdictText(verdict: string, own = true): string {
  if (verdict === HOLDINGS_LINE_VERDICT) return HOLDINGS_LINE_REFUSED;
  if (!ledgerFull(verdict)) return verdict;
  const refund = refundText(verdict, own);
  if (refund) return `${AT_CAPACITY} ${refund}`;
  if (verdict.endsWith('no lot minted'))
    return `${AT_CAPACITY} No lot was minted, and its payment is not refunded.`;
  return AT_CAPACITY;
}

/** What a refusal by the full ledger cost besides the network fee, for the operations whose native
 * call ran whatever the protocol decided: a trading account's multisig was created (the network
 * keeps its creation fee), and an offer's proposal was opened (the network keeps its proposal fee
 * and holds its deposit until the proposal expires and is removed). Null for every other operation:
 * only the network fee, unless the verdict or the kept Qlyphs fee says more. */
export function ledgerFullCharge(label: string): string | null {
  if (label === 'pair')
    return 'The network created the trading account and kept its creation fee, but Qlyphs did not record it, so it cannot carry offers.';
  if (label === 'sell')
    return 'The network kept the proposal fee and holds the proposal deposit until the offer expires and is removed.';
  return null;
}
