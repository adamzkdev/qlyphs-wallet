/** The calls a pq128 review can name: the registry's functions and the ERC-20 transfers, decoded strictly. */
import { decodeArguments, selector } from './abi.ts';
import type { AbiType, AbiValue } from './abi.ts';
import { equal, toHex } from './bytes.ts';
import { REGISTRY_BYTES } from './registry.ts';

// A name is shown only for calldata that is exactly the canonical encoding of a function this table
// lists. Anything else, a trailing byte included, has no name and is reviewed as raw calldata: a
// partial reading could show a harmless call where the contract would read another.

interface Parameter {
  readonly name: string;
  readonly type: AbiType;
  /** For `bytes`: the only length the registry accepts. */
  readonly length?: number;
}
interface KnownFunction {
  readonly signature: string;
  readonly parameters: readonly Parameter[];
}

const PUBLIC_KEY: Parameter = { name: 'public key', type: 'bytes', length: 2592 };
const STATEMENT: Parameter = { name: 'registration statement', type: 'bytes', length: 4627 };
const IDENTITY: readonly Parameter[] = [
  { name: 'identity, first half', type: 'bytes32' },
  { name: 'identity, second half', type: 'bytes32' },
];
const ACCOUNT: Parameter = { name: 'account', type: 'address' };

/** The registry's eleven functions (SPEC-pq128 6.6); they are named only for a call to the registry. */
const REGISTRY_FUNCTIONS: readonly KnownFunction[] = [
  { signature: 'register(bytes,bytes)', parameters: [PUBLIC_KEY, STATEMENT] },
  { signature: 'registerAndCredit(bytes32,bytes32,bytes,bytes)', parameters: [...IDENTITY, PUBLIC_KEY, STATEMENT] },
  { signature: 'creditIdentity(bytes32,bytes32)', parameters: IDENTITY },
  { signature: 'record(address)', parameters: [ACCOUNT] },
  { signature: 'publicKey(address)', parameters: [ACCOUNT] },
  { signature: 'resolve(bytes32,bytes32)', parameters: IDENTITY },
  { signature: 'isCreditable(address)', parameters: [ACCOUNT] },
  { signature: 'expectBinding(address,bytes32,bytes32)', parameters: [ACCOUNT, ...IDENTITY] },
  { signature: 'reserveSerial(bytes32)', parameters: [{ name: 'owner tag', type: 'bytes32' }] },
  {
    signature: 'registerWithSerial(uint64,bytes32,bytes32,bytes,bytes)',
    parameters: [{ name: 'serial', type: 'uint64' }, ...IDENTITY, PUBLIC_KEY, STATEMENT],
  },
  { signature: 'serial(uint64)', parameters: [{ name: 'serial', type: 'uint64' }] },
];

/** Named for a call to any other account: a contract may give these selectors another meaning, so
 * the review says what the calldata encodes, not what the contract does. Every address parameter
 * here is a party of the call: an account it pays, takes from or lets spend. */
const TOKEN_FUNCTIONS: readonly KnownFunction[] = [
  {
    signature: 'transfer(address,uint256)',
    parameters: [{ name: 'token recipient', type: 'address' }, { name: 'token amount', type: 'uint256' }],
  },
  {
    signature: 'approve(address,uint256)',
    parameters: [{ name: 'spender', type: 'address' }, { name: 'allowance', type: 'uint256' }],
  },
  {
    signature: 'transferFrom(address,address,uint256)',
    parameters: [
      { name: 'token sender', type: 'address' },
      { name: 'token recipient', type: 'address' },
      { name: 'token amount', type: 'uint256' },
    ],
  },
];

export interface NamedArgument {
  readonly name: string;
  readonly type: AbiType;
  /** Integers in decimal; addresses, bytes32 and bytes as 0x hex, in full. */
  readonly value: string;
}
export interface NamedCall {
  readonly signature: string;
  readonly arguments: readonly NamedArgument[];
}

const text = (v: AbiValue): string => (typeof v === 'bigint' ? v.toString() : '0x' + toHex(v));

/** The call `input` encodes for the account `to`, or null when the table has no exact reading. */
export function nameCall(to: Uint8Array, input: Uint8Array): NamedCall | null {
  if (input.length < 4) return null;
  const table = equal(to, REGISTRY_BYTES) ? REGISTRY_FUNCTIONS : TOKEN_FUNCTIONS;
  const f = table.find((x) => equal(selector(x.signature), input.subarray(0, 4)));
  if (!f) return null;
  const values = decodeArguments(f.parameters.map((p) => p.type), input.subarray(4));
  if (!values) return null;
  if (f.parameters.some((p, i) => p.length !== undefined && (values[i] as Uint8Array).length !== p.length)) return null;
  return {
    signature: f.signature,
    arguments: f.parameters.map((p, i) => ({ name: p.name, type: p.type, value: text(values[i]!) })),
  };
}

/**
 * The accounts the call `call` to `to` pays, takes from or lets spend, in argument order: the address
 * arguments of a token function. None for the registry, whose address arguments only ask about an
 * account and give it nothing.
 */
export function callParties(to: Uint8Array, call: NamedCall): readonly NamedArgument[] {
  return equal(to, REGISTRY_BYTES) ? [] : call.arguments.filter((a) => a.type === 'address');
}

/** The largest uint256: by convention an ERC-20 allowance that never runs out. */
export const UNLIMITED_ALLOWANCE = ((1n << 256n) - 1n).toString();
