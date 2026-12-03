/** Strict decoding of the ERC-20 calls a review can name: transfer, approve and transferFrom. */
import { checksumAddress } from '../../../packages/chain/src/evm/address.ts';

/** An ERC-20 call read from the exact calldata being signed. Addresses are EIP-55, amounts decimal. */
export type Erc20Call =
  | {
      readonly name: 'transfer';
      readonly signature: 'transfer(address,uint256)';
      readonly to: string;
      readonly amount: string;
    }
  | {
      readonly name: 'approve';
      readonly signature: 'approve(address,uint256)';
      readonly spender: string;
      readonly amount: string;
      /** The amount is 2^256 - 1: by convention, an allowance that never runs out. */
      readonly unlimited: boolean;
    }
  | {
      readonly name: 'transferFrom';
      readonly signature: 'transferFrom(address,address,uint256)';
      readonly from: string;
      readonly to: string;
      readonly amount: string;
    };

const MAX_UINT256 = (1n << 256n) - 1n;
const SELECTORS = { transfer: 0xa9059cbb, approve: 0x095ea7b3, transferFrom: 0x23b872dd } as const;

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (x) => x.toString(16).padStart(2, '0')).join('');

/** The 32-byte argument words after the selector, only if there are exactly `count` of them. */
function words(input: Uint8Array, count: number): Uint8Array[] | null {
  if (input.length !== 4 + 32 * count) return null;
  return Array.from({ length: count }, (_, i) => input.subarray(4 + 32 * i, 4 + 32 * (i + 1)));
}

/**
 * An address word must carry 12 zero bytes before the address. Solidity rejects other padding, so
 * a call with dirty high bytes would revert or be read differently: it is not shown as decoded.
 */
function address(word: Uint8Array): string | null {
  if (word.subarray(0, 12).some((x) => x !== 0)) return null;
  return checksumAddress('0x' + toHex(word.subarray(12)));
}

const uint256 = (word: Uint8Array): bigint => BigInt('0x' + toHex(word));

/**
 * The ERC-20 call `input` encodes, or null when it is anything else: another selector, a wrong
 * length (trailing or missing bytes) or a dirty address word. Null means the review shows only the
 * raw calldata, never a partial reading that could mislead.
 */
export function decodeErc20Call(input: Uint8Array): Erc20Call | null {
  if (input.length < 4) return null;
  const selector = ((input[0]! << 24) | (input[1]! << 16) | (input[2]! << 8) | input[3]!) >>> 0;
  if (selector === SELECTORS.transfer) {
    const w = words(input, 2);
    const to = w && address(w[0]!);
    if (!w || !to) return null;
    return { name: 'transfer', signature: 'transfer(address,uint256)', to, amount: uint256(w[1]!).toString() };
  }
  if (selector === SELECTORS.approve) {
    const w = words(input, 2);
    const spender = w && address(w[0]!);
    if (!w || !spender) return null;
    const amount = uint256(w[1]!);
    return {
      name: 'approve',
      signature: 'approve(address,uint256)',
      spender,
      amount: amount.toString(),
      unlimited: amount === MAX_UINT256,
    };
  }
  if (selector === SELECTORS.transferFrom) {
    const w = words(input, 3);
    const from = w && address(w[0]!);
    const to = w && address(w[1]!);
    if (!w || !from || !to) return null;
    return {
      name: 'transferFrom',
      signature: 'transferFrom(address,address,uint256)',
      from,
      to,
      amount: uint256(w[2]!).toString(),
    };
  }
  return null;
}
