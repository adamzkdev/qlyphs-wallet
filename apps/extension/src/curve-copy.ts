/** The words and rows a curve token review shows. Display only: curve.ts checked every figure
 * against attested state before the review opens. */
import { CURVE_V3 } from '../../../packages/native/src/curve-v3.ts';
import { formatUnits } from '../../native/src/commands.ts';
import type { CurveReview } from './curve.ts';

const qtc = (v: string) => formatUnits(BigInt(v), 12) + ' QTC';
const tokens = (v: string, symbol: string) => formatUnits(BigInt(v), 6) + ' ' + symbol;
/** Above this limit the review explains what a front-runner can take: the recommended default. */
export const WIDE_SLIPPAGE_BPS = 200;
/** The price impact the review calls large. */
export const LARGE_IMPACT_BPS = 500;
/** Basis points as a percentage: 250 reads "2.5 %". */
const pct = (bps: number) => formatUnits(BigInt(bps), 2) + ' %';

/** The headline amount and the summary rows of a curve review. */
export function curveReviewRows(c: CurveReview): { amount: string; unit: string; rows: [string, string][] } {
  const rows: [string, string][] = [];
  const pool: [string, string] = ['Token pool', c.pool];
  const timing: [string, string][] = [
    ...(c.deadline !== undefined ? ([['Valid until block', String(c.deadline)]] as [string, string][]) : []),
    ['Attested at block', String(c.block.height)],
  ];
  // Both read from attested state: a site cannot make a wide limit look tight.
  const limits = (): [string, string][] => [
    ['Slippage limit', pct(c.slippageBps!) + ' below what you receive now'],
    ['Price impact', pct(c.impactBps!)],
  ];
  const fee = (): [string, string] => [
    'Trading fee',
    '1 % · ' + qtc(c.tradeFee!) + ' (half to the creator)',
  ];
  if (c.side === 'buy' || (c.side === 'deploy' && c.principal !== undefined)) {
    rows.push(
      ['Token', c.symbol],
      ...(c.side === 'deploy' ? ([['Supply', '1,000,000,000 on one bonding curve']] as [string, string][]) : []),
      ['You pay', qtc(c.funding) + ', fee included'],
      fee(),
      ['Goes to the curve', qtc(c.principal!)],
      [c.side === 'deploy' ? 'You receive (first buy)' : 'You receive now', tokens(c.tokens!, c.symbol)],
      ['Minimum you accept', tokens(c.minOut!, c.symbol)],
      ...limits(),
      ['Price now', qtc(c.pricePerToken) + ' per token'],
      pool,
      ...timing,
    );
    return { amount: formatUnits(BigInt(c.funding), 12), unit: 'QTC', rows };
  }
  if (c.side === 'deploy') {
    rows.push(
      ['Symbol', c.symbol],
      ['Supply', '1,000,000,000 on one bonding curve'],
      ['First buy', 'None'],
      pool,
      ['Attested at block', String(c.block.height)],
    );
    return { amount: c.symbol, unit: 'new token', rows };
  }
  if (c.side === 'sell') {
    rows.push(
      ['Token', c.symbol],
      ['You sell', tokens(c.tokens!, c.symbol)],
      ['Curve pays', qtc(c.gross!)],
      fee(),
      ['Settlement charge', qtc(c.settlementCharge!)],
      ['You receive', qtc(c.payout!) + ', later, from the token pool'],
      ['Minimum you accept', qtc(c.minNet!)],
      ...limits(),
      pool,
      ...timing,
    );
    return { amount: formatUnits(BigInt(c.tokens!), 6), unit: c.symbol, rows };
  }
  rows.push(['Token', c.symbol], ['Creator fees', qtc(c.claim!)], ['Paid by', c.pool], ...timing);
  return { amount: formatUnits(BigInt(c.claim!), 12), unit: 'QTC', rows };
}

/**
 * Cautions shown before the warning: a limit wider than the recommended one on a trade others can
 * front-run, and a trade that moves the price a lot. A first buy at creation cannot be front-run,
 * since the token does not exist before that transaction, so it gets the impact caution only.
 */
export function curveNotices(c: CurveReview): string[] {
  const notices: string[] = [];
  if (c.side === 'buy' || c.side === 'sell') {
    const [expected, minimum] =
      c.side === 'sell' ? [BigInt(c.payout!), BigInt(c.minNet!)] : [BigInt(c.tokens!), BigInt(c.minOut!)];
    // A site that floors the recommended limit to an atom stays quiet; the bound shown is rounded up.
    if (minimum < (expected * BigInt(10000 - WIDE_SLIPPAGE_BPS)) / 10000n) {
      const most = Number(((expected - minimum) * 10000n + expected - 1n) / expected);
      notices.push(
        'This site set a slippage limit above the recommended 2 %. A trader who ' +
          (c.side === 'buy' ? 'buys' : 'sells') + ' just before you can make you receive up to ' + pct(most) +
          ' less. A tighter limit is safer, but if the price moves past it the trade is rejected: ' +
          (c.side === 'buy'
            ? 'your QTC is then owed back as a refund, paid later by the token pool, and you pay the network fee.'
            : 'you keep your tokens and pay only the network fee.'),
      );
    }
  }
  // A refused creation's first buy comes back from the token's void pool, less what paying it costs.
  if (c.side === 'deploy' && c.principal !== undefined)
    notices.push(
      'If this creation is refused (another one took the symbol first), the creation fee is kept and the first ' +
        "buy is refunded later from the token's pool, less " + qtc(String(CURVE_V3.voidRefundCost)) + ' for paying it back.',
    );
  if (c.impactBps !== undefined && c.impactBps > LARGE_IMPACT_BPS)
    notices.push(
      'This trade moves the price: you ' + (c.side === 'sell' ? 'sell' : 'buy') + ' at ' + pct(c.impactBps) +
        (c.side === 'sell' ? ' below' : ' above') + ' the price now, on average. Smaller trades get a better price.',
    );
  return notices;
}

/** What can still happen after signing, said plainly. */
export function curveWarning(c: CurveReview): string {
  const attested = 'The price and amounts come from fresh ML-DSA attestations by both configured witnesses. ';
  if (c.side === 'sell')
    return (
      attested +
      'Your tokens leave your account when this is included. The QTC arrives later, in a separate ' +
      'payment from the token pool, usually within a few blocks. That timing is a target, not a ' +
      'guarantee. If the price falls below your minimum or the deadline passes, the sell is rejected ' +
      'and you keep your tokens. Fees are estimates.'
    );
  if (c.side === 'claim')
    return 'The token pool pays your creator fees in a separate payment, usually within a few blocks. That timing is a target, not a guarantee. Fees are estimates.';
  if (c.principal === undefined)
    return 'Anyone can then buy and sell this token on its curve. You earn half of every 1 % trading fee and claim it from the token page. Fees are estimates.';
  return (
    attested +
    'If the price moves past your minimum or the deadline passes, the buy is rejected and the token ' +
    'pool refunds your QTC later, in a separate payment; until then the refund is owed, not in your ' +
    'account. Fees are estimates.'
  );
}
