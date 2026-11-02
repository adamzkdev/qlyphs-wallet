/** What the wallet says while lot tokens move to the curve: refusals before signing, then stages. */

/** A send, listing or mint of a lot token whose inclusion window reaches the block it freezes at. */
export const LOT_TOKEN_CLOSING =
  'Stopped: this lot token is moving to the curve and freezes before this could land, so the chain would refuse it.';
/** The witnesses show the lot token frozen: it waits for its last offers to close, then retires. */
export const LOT_TOKEN_FROZEN =
  'Stopped: this lot token is frozen while it moves to the curve. It can no longer be sent, listed or minted.';
export const LOT_TOKEN_RETIRED =
  'Stopped: this lot token is retired. Its holders receive the token that replaces it on the curve.';
/** A replacement token before it opens: the chain refuses a sell, send or listing outright, and a
 * buy with its QTC refunded only later. */
export const REPLACEMENT_NOT_OPEN =
  'Stopped: this token opens on the curve once every holder of the lot token it replaces is credited. Until then the chain refuses this.';
export const REPLACEMENT_BUY_NOT_OPEN =
  'Stopped: this token opens on the curve once every holder of the lot token it replaces is credited. Until then the chain would refuse this buy and only refund it later.';
export const REPLACEMENT_CLAIM_HELD =
  'Stopped: fees of this token can be claimed once every holder of the lot token it replaces is credited.';
/** A creation that names the symbol of a retired lot token, which only its replacement may take. */
export const SYMBOL_KEPT =
  'Stopped: this name is kept for the token that replaces a lot token on the curve. The chain would refuse this creation and keep its fee.';
export const MOVE_UNVERIFIED =
  'Stopped: the witnesses do not confirm where this token stands in its move to the curve, so the wallet cannot check this.';
/** The operations that seed and hand out a replacement are signed by the accounts the network's rules
 * name for them, never by a wallet on a site's request. */
export const MIGRATE_NOT_SIGNED =
  'Stopped: this wallet does not sign the operations that hand out tokens moving to the curve.';

/** The holder's stage, as the token page names it. */
export const STAGE_LABEL = Object.freeze({
  announced: 'Moving to the curve',
  frozen: 'Frozen',
  retired: 'Retired',
  seeding: 'Retired, replacement being funded',
  distributing: 'Retired, holders being credited',
  open: 'Retired, replacement open',
  invalid: 'Not moving',
  unverified: 'Not confirmed',
} as const);

/** A replacement token's label before it opens. */
export const REPLACEMENT_LABEL = 'Not open yet';

/** Why a frozen lot token waits past its retirement height, by the reason the witnesses state. */
export const WAIT_REASON: Readonly<Record<string, string>> = Object.freeze({
  'lot right still current': 'It waits for its last lot right to close.',
  'refund payer is the seed payer': 'It waits for the network to name another account to fund its replacement.',
  'migration budget reached': 'It waits for room on the network to credit its holders.',
});
