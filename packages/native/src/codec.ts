/** Experimental QLYP-v1 wire protocol. Fixed-width integers use SCALE little endian;
 * vectors use canonical SCALE compact lengths. No JavaScript numbers for money.
 * Every payload starts with ASCII "QLYP" followed by the protocol version byte. The codec is
 * generic about fee values: the fee rules live in protocol.ts and fee-schedule.ts, and the fee
 * schedule operations (tags 13 and 14) are described in docs/extension/PROTOCOL-FEES.md. */
export const PROTOCOL_VERSION = 1;
/** "QLYP" + version byte. Payloads with any other header (including v0) are not QLYP operations. */
export const PROTOCOL_HEADER = '0x514c5950' + PROTOCOL_VERSION.toString(16).padStart(2, '0');
export const MAX_U128 = (1n << 128n) - 1n;
export const MAX_U64 = (1n << 64n) - 1n;
export const MAX_PAYLOAD = 1024;
/** Every runtime batch the protocol reads has at most 3 calls. */
export const MAX_BATCH_CALLS = 3;
/** Tags 4..8 are RESERVED for the planned launchpad/AMM (docs/native/LAUNCHPAD-AMM.md: planned,
 * not part of the protocol). Tag 15 is reserved for a later name commit, so that a symbol can be
 * claimed without exposing it in the transaction pool first. Tags 20 and 21 were used by a withdrawn
 * draft and are never given another meaning. A payload carrying a reserved tag is rejected, never
 * interpreted. */
export const RESERVED_TAGS: readonly number[] = [4, 5, 6, 7, 8, 15, 20, 21];
export const ZERO = '0x' + '00'.repeat(32);
/** Genesis hash of Quantus mainnet. Kept here so that the fee rules can tell mainnet apart without
 * depending on the reducer. */
export const MAINNET = '0xfb5487c0be6ae4ade2d41d16e50465129861636c2b8d61fa94d7a19631626fba';
/** Qlyphs fee account (SS58 qzkCoLhkccQnzEG79s61bFpf5bLKfKKnq7S5YqazgzdCwgARA). */
export const QLYPHS_FEE_ACCOUNT =
  '0x2139a57532fbf4764ad95754c17545fed7af915fb008b6494b02e503084da8b3';
/** FEE_RATE (tag 13) and FEE_ADMIN (tag 14): read only from the fee schedule's first block, else
 * each stays an unknown operation. */
export const FEE_RATE_TAG = 13;
export const FEE_ADMIN_TAG = 14;
/** FEE_ADMIN actions, in their wire order (action byte 0..4). */
export const FEE_ADMIN_ACTIONS = ['cancel', 'freeze', 'setOperator', 'setGuardian', 'setSentinel'] as const;
/** PROGRESSIVE DEPLOY (tag 11, progressive-1000-v1) and PROGRESSIVE DEPLOY V2 (tag 12,
 * progressive-1000-v2), docs/native/PROGRESSIVE-MINT.md: each read only where the caller has
 * activated its profile, else it stays an unknown operation. Tag 10 is allocated to open listings,
 * which this protocol does not include yet. */
export const PROGRESSIVE_DEPLOY_TAG = 11;
export const PROGRESSIVE_DEPLOY_V2_TAG = 12;
/** progressive-mint-v3 (docs/native/PROGRESSIVE-MINT-V3.md), tags 16 to 19: each read only where
 * the caller has activated the curve, else it stays an unknown operation. */
export const CURVE_DEPLOY_TAG = 16;
export const CURVE_BUY_TAG = 17;
export const CURVE_SELL_TAG = 18;
export const CURVE_CLAIM_TAG = 19;
/** MIGRATE (tag 22): the distribution of a replacement
 * asset to the holders of the retired asset it replaces. Read only where the caller has reached the
 * retirement height, else it stays an unknown operation. Action 0 commits the distribution, 1
 * allocates part of it, 2 restarts it under a new stream generation, 3 corrects its commitment. */
export const MIGRATE_TAG = 22;
/** At most this many allocations in one MIGRATE payload: 19 entries of 48 bytes, with the stream
 * generation, keep it within MAX_PAYLOAD. */
export const MAX_ALLOC_ENTRIES = 19;
/** INSCRIBE (tag 9, docs/native/INSCRIPTIONS.md §2): an ASCII media type of 3..64 bytes. */
export const INSCRIPTION_CONTENT_TYPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/;
export const MIN_CONTENT_TYPE_BYTES = 3;
export const MAX_CONTENT_TYPE_BYTES = 64;
/** True when `x` is a valid INSCRIBE content type (ASCII, 3..64 bytes, lowercase type/subtype). */
export function isContentType(x: unknown): x is string {
  return (
    typeof x === 'string' &&
    x.length >= MIN_CONTENT_TYPE_BYTES &&
    x.length <= MAX_CONTENT_TYPE_BYTES &&
    INSCRIPTION_CONTENT_TYPE.test(x)
  );
}
export type Id = string;
export type Operation =
  | { kind: 'deploy'; symbol: string; decimals: number; cap: bigint; limit: bigint; policy: 'open' | 'issuer' }
  | { kind: 'mint'; asset: Id; amount: bigint }
  | { kind: 'transfer'; asset: Id; amount: bigint; to: Id }
  | { kind: 'offer'; asset: Id; amount: bigint; buyer: Id; payout: Id; price: bigint; fee: bigint; feeTo: Id; expiry: number }
  /* Tags 4..8 are reserved (planned launchpad/AMM, not part of the protocol). */
  /* Qlyph inscriptions (docs/native/INSCRIPTIONS.md), tag 9. `content` is canonical lowercase hex
   * ("0x..."), at least 1 byte; the whole payload stays <= MAX_PAYLOAD. */
  | { kind: 'inscribe'; contentType: string; content: string }
  /* A token on the progressive-1000-v1 profile, tag 11: 1,000 equal lots, fixed fees, no limit
   * or policy to choose. The reducer checks that `cap` splits into 1,000 whole lots. */
  | { kind: 'deployProgressive'; symbol: string; decimals: number; cap: bigint }
  /* The same fields on the progressive-1000-v2 profile, tag 12: only the fees differ. */
  | { kind: 'deployProgressiveV2'; symbol: string; decimals: number; cap: bigint }
  /* Fee schedule governance, tag 13: the operator posts a rate (QTC base units per USD) that
   * applies from block `effective`. */
  | { kind: 'feeRate'; effective: number; rate: bigint }
  | FeeAdminOp
  /* progressive-mint-v3, tags 16 to 19. A buy's amount, and a DEPLOY's first buy `buy` (0 for none,
   * with minOut and deadline 0), are the gross QTC sent to the pool: the 1 % fee comes out of it.
   * Amounts are base units; `deadline` is the last block the trade may be included in. */
  | { kind: 'deployCurve'; symbol: string; buy: bigint; minOut: bigint; deadline: number }
  | { kind: 'buyCurve'; asset: Id; amount: bigint; minOut: bigint; deadline: number }
  | { kind: 'sellCurve'; asset: Id; amount: bigint; minNet: bigint; deadline: number }
  /* Class 0 pays the creator's trading fees, 1 Qlyphs' and 2 the settlement charges. */
  | { kind: 'claimCurve'; asset: Id; class: 0 | 1 | 2 }
  | MigrateOperation;
/** MIGRATE, tag 22. COMMIT: `root` commits to the ordered allocations of `asset`, `count` of them
 * adding up to `total`, and names the context it was computed from (the allocation policy, the
 * retirement snapshot and holders digest, the seed's receipt), which the reducer checks against its
 * own state. ALLOC appends up to MAX_ALLOC_ENTRIES of them to the stream of `generation`, recipients
 * in increasing order. RESTART drops a stream's pending allocations and starts `generation + 1` of the
 * same commitment; CORRECT does the same with a new count and root. */
export type MigrateOperation =
  | {
      kind: 'migrateCommit';
      asset: Id;
      count: number;
      total: bigint;
      root: Id;
      policy: number;
      snapshot: Id;
      digest: Id;
      seedHeight: number;
      seedIndex: number;
    }
  | { kind: 'migrateAlloc'; asset: Id; generation: number; entries: { to: Id; amount: bigint }[] }
  | { kind: 'migrateRestart'; asset: Id; generation: number }
  | { kind: 'migrateCorrect'; asset: Id; generation: number; count: number; root: Id };
/** Whether an operation is a MIGRATE (tag 22). */
export const isMigrate = (kind: Operation['kind']): boolean =>
  kind === 'migrateCommit' || kind === 'migrateAlloc' || kind === 'migrateRestart' || kind === 'migrateCorrect';
/** Fee schedule governance, tag 14. Only the codec syntax lives here; who may sign what is decided
 * by the reducer. */
export type FeeAdminOp =
  | { kind: 'feeAdmin'; action: 'cancel' | 'freeze' }
  | { kind: 'feeAdmin'; action: 'setOperator' | 'setGuardian'; account: Id; effective: number }
  | { kind: 'feeAdmin'; action: 'setSentinel'; account: Id };
/** The operations a wallet user signs: everything except fee schedule governance. */
export type UserOperation = Exclude<Operation, { kind: 'feeRate' | 'feeAdmin' } | MigrateOperation>;
export type FeeGovernanceOperation = Extract<Operation, { kind: 'feeRate' | 'feeAdmin' }>;

export interface Envelope { genesis: Id; sequence: bigint; op: Operation }
export function requireThat(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
export function fromHex(s: string, length?: number): Uint8Array {
  requireThat(typeof s === 'string' && /^0x(?:[0-9a-f]{2})*$/.test(s), 'non-canonical hex');
  const b = Uint8Array.from(s.slice(2).match(/../g) ?? [], x => parseInt(x, 16));
  requireThat(length === undefined || b.length === length, 'wrong byte length');
  return b;
}
export const hex = (b: Uint8Array): string => '0x' + Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
export const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out;
};
export function uint(v: bigint, n: number): Uint8Array {
  requireThat(typeof v === 'bigint' && v >= 0n && v < (1n << BigInt(8 * n)), 'integer out of range');
  return Uint8Array.from({ length: n }, (_, i) => Number((v >> BigInt(8 * i)) & 255n));
}
export function compact(v: bigint): Uint8Array {
  requireThat(typeof v === 'bigint' && v >= 0n && v <= MAX_U128, 'compact out of range');
  if (v < 64n) return uint(v << 2n, 1);
  if (v < 16384n) return uint((v << 2n) | 1n, 2);
  if (v < (1n << 30n)) return uint((v << 2n) | 2n, 4);
  let n = 4; while (v >= (1n << BigInt(8 * n))) n++;
  return concat(Uint8Array.of(((n - 4) << 2) | 3), uint(v, n));
}
const vec = (b: Uint8Array) => concat(compact(BigInt(b.length)), b);
export class Reader {
  at = 0;
  data: Uint8Array;
  constructor(data: Uint8Array) { this.data = data; }
  bytes(n: number): Uint8Array {
    requireThat(Number.isSafeInteger(n) && n >= 0 && this.at + n <= this.data.length, 'truncated input');
    const b = this.data.slice(this.at, this.at + n); this.at += n; return b;
  }
  int(n: number): bigint { return this.bytes(n).reduce((v, b, i) => v | (BigInt(b) << BigInt(8 * i)), 0n); }
  small(n: number): number { return Number(this.int(n)); }
  id(n = 32): Id { return hex(this.bytes(n)); }
  compact(): bigint {
    const start = this.at; const tag = this.small(1); let v: bigint;
    if ((tag & 3) === 0) v = BigInt(tag >> 2);
    else if ((tag & 3) === 1) v = (BigInt(tag) | (this.int(1) << 8n)) >> 2n;
    else if ((tag & 3) === 2) v = (BigInt(tag) | (this.int(3) << 8n)) >> 2n;
    else { const n = (tag >> 2) + 4; requireThat(n <= 16, 'compact too wide'); v = this.int(n); }
    requireThat(hex(this.data.slice(start, this.at)) === hex(compact(v)), 'non-canonical compact'); return v;
  }
  vector(max = MAX_PAYLOAD): Uint8Array {
    const n = this.compact(); requireThat(n <= BigInt(max), 'vector too large'); return this.bytes(Number(n));
  }
  end(): void { requireThat(this.at === this.data.length, 'trailing bytes'); }
}
export const assetId = (creator: Id, sequence: bigint): Id => hex(concat(fromHex(creator, 32), uint(sequence, 8)));
const u32 = (n: number): Uint8Array => {
  requireThat(Number.isInteger(n) && n >= 0 && n <= 0xffffffff, 'invalid effective height');
  return uint(BigInt(n), 4);
};
export function encode(e: Envelope): Uint8Array {
  const p = e.op; const parts = [fromHex(PROTOCOL_HEADER), fromHex(e.genesis, 32), uint(e.sequence, 8)];
  const positive = (n: bigint) => { requireThat(n > 0n, 'amount must be positive'); return uint(n, 16); };
  const symbol = (x: string) => { requireThat(typeof x === 'string' && /^[A-Z0-9]{1,12}$/.test(x), 'invalid symbol'); return vec(new TextEncoder().encode(x)); };
  if (p.kind === 'deploy') {
    requireThat(Number.isInteger(p.decimals) && p.decimals >= 0 && p.decimals <= 18, 'invalid decimals');
    requireThat(p.policy === 'open' || p.policy === 'issuer', 'invalid policy');
    requireThat(p.limit <= p.cap, 'mint limit exceeds cap');
    parts.push(Uint8Array.of(0), symbol(p.symbol), Uint8Array.of(p.decimals), positive(p.cap), positive(p.limit), Uint8Array.of(p.policy === 'open' ? 0 : 1));
  } else if (p.kind === 'deployProgressive' || p.kind === 'deployProgressiveV2') {
    requireThat(Number.isInteger(p.decimals) && p.decimals >= 0 && p.decimals <= 18, 'invalid decimals');
    const tag = p.kind === 'deployProgressive' ? PROGRESSIVE_DEPLOY_TAG : PROGRESSIVE_DEPLOY_V2_TAG;
    parts.push(Uint8Array.of(tag), symbol(p.symbol), Uint8Array.of(p.decimals), positive(p.cap));
  } else if (p.kind === 'deployCurve') {
    requireThat(p.buy > 0n || (p.minOut === 0n && p.deadline === 0), 'empty buy must carry no limits');
    parts.push(Uint8Array.of(CURVE_DEPLOY_TAG), symbol(p.symbol), uint(p.buy, 16), uint(p.minOut, 16), u32(p.deadline));
  } else if (p.kind === 'buyCurve' || p.kind === 'sellCurve') {
    const limit = p.kind === 'buyCurve' ? p.minOut : p.minNet;
    parts.push(Uint8Array.of(p.kind === 'buyCurve' ? CURVE_BUY_TAG : CURVE_SELL_TAG), fromHex(p.asset, 40), positive(p.amount), uint(limit, 16), u32(p.deadline));
  } else if (p.kind === 'claimCurve') {
    requireThat(p.class === 0 || p.class === 1 || p.class === 2, 'invalid claim class');
    parts.push(Uint8Array.of(CURVE_CLAIM_TAG), fromHex(p.asset, 40), Uint8Array.of(p.class));
  } else if (p.kind === 'migrateCommit') {
    const u32 = (n: number) => {
      requireThat(Number.isInteger(n) && n >= 0 && n <= 0xffffffff, 'invalid migrate field');
      return uint(BigInt(n), 4);
    };
    requireThat(p.policy === 1 && (p.count === 0) === (p.total === 0n), 'invalid migrate field');
    parts.push(
      Uint8Array.of(MIGRATE_TAG, 0), fromHex(p.asset, 40), u32(p.count), uint(p.total, 16), fromHex(p.root, 32),
      Uint8Array.of(p.policy), fromHex(p.snapshot, 32), fromHex(p.digest, 32), u32(p.seedHeight), u32(p.seedIndex),
    );
  } else if (p.kind === 'migrateAlloc' || p.kind === 'migrateRestart' || p.kind === 'migrateCorrect') {
    requireThat(Number.isInteger(p.generation) && p.generation >= 0 && p.generation <= 0xffffffff, 'invalid migrate field');
    const action = p.kind === 'migrateAlloc' ? 1 : p.kind === 'migrateRestart' ? 2 : 3;
    parts.push(Uint8Array.of(MIGRATE_TAG, action), fromHex(p.asset, 40), uint(BigInt(p.generation), 4));
    if (p.kind === 'migrateAlloc') {
      requireThat(Array.isArray(p.entries) && p.entries.length >= 1 && p.entries.length <= MAX_ALLOC_ENTRIES, 'invalid allocation count');
      parts.push(compact(BigInt(p.entries.length)));
      // An amount may be 0: a complete list names every entitled holder, its least allocation included.
      for (const x of p.entries) parts.push(fromHex(x.to, 32), uint(x.amount, 16));
    } else if (p.kind === 'migrateCorrect') {
      requireThat(Number.isInteger(p.count) && p.count >= 1 && p.count <= 0xffffffff, 'invalid recipient count');
      parts.push(uint(BigInt(p.count), 4), fromHex(p.root, 32));
    }
  } else if (p.kind === 'inscribe') {
    requireThat(isContentType(p.contentType), 'invalid content type');
    const content = fromHex(p.content);
    requireThat(content.length >= 1, 'empty inscription content');
    parts.push(Uint8Array.of(9), vec(new TextEncoder().encode(p.contentType)), vec(content));
  } else if (p.kind === 'feeRate') {
    parts.push(Uint8Array.of(FEE_RATE_TAG), u32(p.effective), uint(p.rate, 8));
  } else if (p.kind === 'feeAdmin') {
    const action = FEE_ADMIN_ACTIONS.indexOf(p.action);
    requireThat(action >= 0, 'unknown fee admin action');
    parts.push(Uint8Array.of(FEE_ADMIN_TAG, action));
    if (p.action === 'setOperator' || p.action === 'setGuardian') parts.push(fromHex(p.account, 32), u32(p.effective));
    else if (p.action === 'setSentinel') parts.push(fromHex(p.account, 32));
  } else {
    requireThat(['mint', 'transfer', 'offer'].includes(p.kind), 'unknown operation');
    parts.push(Uint8Array.of(p.kind === 'mint' ? 1 : p.kind === 'transfer' ? 2 : 3), fromHex(p.asset, 40), positive(p.amount));
    if (p.kind === 'transfer') parts.push(fromHex(p.to, 32));
    if (p.kind === 'offer') {
      requireThat(Number.isInteger(p.expiry) && p.expiry >= 0 && p.expiry <= 0xffffffff, 'invalid expiry');
      requireThat(p.price + p.fee <= MAX_U128, 'payment overflow');
      requireThat(p.fee !== 0n || p.feeTo === ZERO, 'zero fee must use zero feeTo');
      parts.push(fromHex(p.buyer, 32), fromHex(p.payout, 32), positive(p.price), uint(p.fee, 16), fromHex(p.feeTo, 32), uint(BigInt(p.expiry), 4));
    }
  }
  const out = concat(...parts); requireThat(out.length <= MAX_PAYLOAD, 'payload too large'); return out;
}
/** `progressive` reads tag 11, `progressiveV2` tag 12, `feeSchedule` tags 13 and 14, `curve` tags 16
 * to 19 and `migration` tag 22; callers set each only at heights where it is active. */
export function decode(
  data: Uint8Array,
  options: { progressive?: boolean; progressiveV2?: boolean; feeSchedule?: boolean; curve?: boolean; migration?: boolean } = {},
): Envelope {
  requireThat(data.length <= MAX_PAYLOAD, 'payload too large');
  const r = new Reader(data); requireThat(r.id(5) === PROTOCOL_HEADER, 'unknown protocol/version');
  const genesis = r.id(); const sequence = r.int(8); const tag = r.small(1); let op: Operation;
  const symbol = () => new TextDecoder('utf-8', { fatal: true }).decode(r.vector(12));
  if (tag === 0) {
    const sym = symbol();
    const decimals = r.small(1), cap = r.int(16), limit = r.int(16), policy = r.small(1);
    requireThat(policy <= 1, 'invalid policy'); op = { kind: 'deploy', symbol: sym, decimals, cap, limit, policy: policy ? 'issuer' : 'open' };
  } else if (tag === 9) {
    const contentType = new TextDecoder('utf-8', { fatal: true }).decode(r.vector(MAX_CONTENT_TYPE_BYTES));
    requireThat(isContentType(contentType), 'invalid content type');
    const content = r.vector();
    requireThat(content.length >= 1, 'empty inscription content');
    op = { kind: 'inscribe', contentType, content: hex(content) };
  } else if (tag === PROGRESSIVE_DEPLOY_TAG && options.progressive === true) {
    const sym = symbol();
    op = { kind: 'deployProgressive', symbol: sym, decimals: r.small(1), cap: r.int(16) };
  } else if (tag === PROGRESSIVE_DEPLOY_V2_TAG && options.progressiveV2 === true) {
    const sym = symbol();
    op = { kind: 'deployProgressiveV2', symbol: sym, decimals: r.small(1), cap: r.int(16) };
  } else if (tag === CURVE_DEPLOY_TAG && options.curve === true) {
    op = { kind: 'deployCurve', symbol: symbol(), buy: r.int(16), minOut: r.int(16), deadline: r.small(4) };
  } else if ((tag === CURVE_BUY_TAG || tag === CURVE_SELL_TAG) && options.curve === true) {
    const asset = r.id(40), amount = r.int(16), limit = r.int(16), deadline = r.small(4);
    op = tag === CURVE_BUY_TAG ? { kind: 'buyCurve', asset, amount, minOut: limit, deadline } : { kind: 'sellCurve', asset, amount, minNet: limit, deadline };
  } else if (tag === CURVE_CLAIM_TAG && options.curve === true) {
    const asset = r.id(40), cls = r.small(1);
    requireThat(cls <= 2, 'invalid claim class');
    op = { kind: 'claimCurve', asset, class: cls as 0 | 1 | 2 };
  } else if (tag === MIGRATE_TAG && options.migration === true) {
    const action = r.small(1);
    requireThat(action <= 3, 'unknown migrate action');
    const asset = r.id(40);
    if (action === 0) {
      const count = r.small(4), total = r.int(16), root = r.id(32), policy = r.small(1);
      requireThat(policy === 1 && (count === 0) === (total === 0n), 'invalid migrate field');
      op = { kind: 'migrateCommit', asset, count, total, root, policy, snapshot: r.id(32), digest: r.id(32), seedHeight: r.small(4), seedIndex: r.small(4) };
    } else {
      const generation = r.small(4);
      if (action === 1) {
        const n = r.compact();
        requireThat(n >= 1n && n <= BigInt(MAX_ALLOC_ENTRIES), 'invalid allocation count');
        op = { kind: 'migrateAlloc', asset, generation, entries: Array.from({ length: Number(n) }, () => ({ to: r.id(32), amount: r.int(16) })) };
      } else if (action === 2) op = { kind: 'migrateRestart', asset, generation };
      else {
        const count = r.small(4);
        requireThat(count >= 1, 'invalid recipient count');
        op = { kind: 'migrateCorrect', asset, generation, count, root: r.id(32) };
      }
    }
  } else if (tag === FEE_RATE_TAG && options.feeSchedule === true) {
    op = { kind: 'feeRate', effective: r.small(4), rate: r.int(8) };
  } else if (tag === FEE_ADMIN_TAG && options.feeSchedule === true) {
    const action = FEE_ADMIN_ACTIONS[r.small(1)];
    requireThat(action !== undefined, 'unknown fee admin action');
    if (action === 'setOperator' || action === 'setGuardian') op = { kind: 'feeAdmin', action, account: r.id(), effective: r.small(4) };
    else if (action === 'setSentinel') op = { kind: 'feeAdmin', action, account: r.id() };
    else op = { kind: 'feeAdmin', action };
  } else {
    requireThat(!RESERVED_TAGS.includes(tag), 'reserved operation');
    requireThat(tag <= 3, 'unknown operation'); const asset = r.id(40), amount = r.int(16);
    if (tag === 1) op = { kind: 'mint', asset, amount };
    else if (tag === 2) op = { kind: 'transfer', asset, amount, to: r.id() };
    else op = { kind: 'offer', asset, amount, buyer: r.id(), payout: r.id(), price: r.int(16), fee: r.int(16), feeTo: r.id(), expiry: r.small(4) };
  }
  r.end(); const e = { genesis, sequence, op };
  requireThat(hex(encode(e)) === hex(data), 'non-canonical operation'); return e;
}
/** Call indices of runtime 152 / tx6, unchanged on mainnet 153 (apps/native/scripts/mainnet-compat.mjs). Unsupported calls are not interpreted. */
export type Call =
  | { kind: 'remark'; payload: string; event: boolean }
  | { kind: 'propose'; multisig: Id; call: Call; expiry: number }
  | { kind: 'approve'; multisig: Id; proposal: number; call: Call }
  | { kind: 'pay'; to: Id; amount: bigint }
  | { kind: 'batch'; calls: Call[] };
export function callBytes(c: Call): Uint8Array {
  switch (c.kind) {
    case 'remark': return concat(Uint8Array.of(0, c.event ? 7 : 0), vec(fromHex(c.payload)));
    case 'pay': return concat(Uint8Array.of(2, 3, 0), fromHex(c.to, 32), compact(c.amount));
    case 'propose': return concat(Uint8Array.of(19, 1), fromHex(c.multisig, 32), vec(callBytes(c.call)), uint(BigInt(c.expiry), 4));
    case 'approve': return concat(Uint8Array.of(19, 2), fromHex(c.multisig, 32), uint(BigInt(c.proposal), 4), vec(callBytes(c.call)));
    case 'batch': requireThat(c.calls.length <= MAX_BATCH_CALLS && c.calls.every(x => x.kind !== 'batch'), 'unsupported batch'); return concat(Uint8Array.of(9, 2), compact(BigInt(c.calls.length)), ...c.calls.map(callBytes));
  }
}
export function parseCall(data: Uint8Array, depth = 0): Call {
  requireThat(depth <= 3 && data.length <= 4096, 'call limit'); const r = new Reader(data);
  function read(inBatch = false): Call {
    const pallet = r.small(1), tag = r.small(1);
    if (pallet === 0 && (tag === 0 || tag === 7)) return { kind: 'remark', payload: hex(r.vector()), event: tag === 7 };
    if (pallet === 2 && tag === 3) { requireThat(r.small(1) === 0, 'unsupported address'); return { kind: 'pay', to: r.id(), amount: r.compact() }; }
    if (pallet === 19 && (tag === 1 || tag === 2)) {
      const multisig = r.id(); const proposal = tag === 2 ? r.small(4) : 0;
      const call = parseCall(r.vector(2048), depth + 1);
      return tag === 1 ? { kind: 'propose', multisig, call, expiry: r.small(4) } : { kind: 'approve', multisig, proposal, call };
    }
    if (pallet === 9 && tag === 2) {
      requireThat(depth === 0 && !inBatch, 'nested batch'); const n = r.compact();
      requireThat(n <= BigInt(MAX_BATCH_CALLS), 'batch too large');
      const calls = Array.from({ length: Number(n) }, () => read(true)); requireThat(calls.every(c => c.kind !== 'batch'), 'nested batch');
      return { kind: 'batch', calls };
    }
    throw new Error('unsupported call');
  }
  const out = read(); r.end(); requireThat(hex(callBytes(out)) === hex(data), 'non-canonical call'); return out;
}
