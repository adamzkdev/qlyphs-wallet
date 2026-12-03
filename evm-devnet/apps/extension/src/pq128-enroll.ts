/** Profile W3 enrollment: owner tag, sponsor reservation, the domain check, sampling, registration. */
import { fromHex, toHex, wipe } from '../../../packages/chain/src/evm/pq128/bytes.ts';
import { capsuleText, decodeCapsule, encodeCapsule, revalidateCapsule } from '../../../packages/chain/src/evm/pq128/capsule.ts';
import { keyIdentity, qkg1Keygen } from '../../../packages/chain/src/evm/pq128/qkg1.ts';
import { chainMaster, verifyDomain } from '../../../packages/chain/src/evm/pq128/serial.ts';
import type { DomainRejection } from '../../../packages/chain/src/evm/pq128/serial.ts';
import { signHedged } from '../../../packages/chain/src/evm/pq128/sign.ts';
import { REGISTER_CONTEXT, serialStatement } from '../../../packages/chain/src/evm/pq128/statement.ts';
import { backedUp, master } from './pq128-masters.ts';
import type { Random } from './pq128-masters.ts';
import { newId } from './pq128-store.ts';
import type { Attempt, CheckedReservation, Pq128Store, StoreState } from './pq128-store.ts';
import type { NodeReads, Pq128Chain } from './pq128-chain.ts';
import type { Sponsor } from './pq128-sponsor.ts';

/** Where an enrollment stands, as the wallet window shows it. */
export type EnrollmentStep =
  | { step: 'reserving' }
  | { step: 'waiting'; blocks: number; of: number }
  | { step: 'refused'; reason: string }
  | { step: 'backup'; master: string }
  | { step: 'registering' }
  | { step: 'confirming'; blocks: number; of: number }
  | { step: 'done'; master: string }
  | { step: 'abandoned'; reason: string };

const REASONS: Record<DomainRejection, string> = {
  'never-reserved': 'The network has no such reservation yet.',
  'other-serial': 'The network answered for another reservation.',
  'not-reserved': 'This reservation is already used.',
  'other-reserver': 'This reservation was not made by your sponsor.',
  'other-owner-tag': 'This reservation does not carry your wallet\'s tag.',
  'height-mismatch': 'The network gave an inconsistent reservation.',
  'not-deep-enough': 'Waiting for the reservation to settle.',
  'u-mismatch': 'The network\'s reservation does not match what your wallet computes. Nothing was created.',
};

export class Enrollment {
  private readonly store: Pq128Store;
  private readonly chain: Pq128Chain;
  private readonly sponsor: Sponsor;
  private readonly random: Random;
  constructor(store: Pq128Store, chain: Pq128Chain, sponsor: Sponsor, random: Random) {
    this.store = store;
    this.chain = chain;
    this.sponsor = sponsor;
    this.random = random;
  }
  private get depth() {
    return this.chain.network.pq128.depth;
  }

  /** Step 1 and 2: a fresh tag, persisted, then a reservation by the sponsor under it. */
  async start(): Promise<string> {
    const a = await this.store.newAttempt(this.random);
    await this.reserve(a.id);
    return a.id;
  }

  /** (Again) asks the sponsor to reserve under the attempt's own tag. Allowed only while no secret
   * exists under the tag. */
  async reserve(attemptId: string): Promise<void> {
    const s = await this.store.load();
    const a = find(s, attemptId);
    if (a.state !== 'TAGGED') throw Error('This enrollment already has its key');
    const r = await this.sponsor.reserve(fromHex(a.tag, 32));
    await this.store.update((t) => {
      const b = find(t, attemptId);
      if (b.state !== 'TAGGED') throw Error('This enrollment already has its key');
      b.sponsor = '0x' + toHex(r.sponsor);
      b.serial = r.serial.toString();
      b.reservationTxid = '0x' + toHex(r.txid);
    });
  }

  /**
   * Moves the attempt forward as far as the chain allows, and says where it stands. Every step that
   * reads the node checks it first; a finished attempt is checked against the chain again, since K
   * blocks deep is not final (SPEC-pq128 13).
   */
  async advance(attemptId: string): Promise<EnrollmentStep> {
    const a = find(await this.store.load(), attemptId);
    switch (a.state) {
      case 'TAGGED':
        return this.trySample(a);
      case 'DRAWING':
      case 'ABANDONED':
        return { step: 'abandoned', reason: a.abandonedBecause ?? 'This enrollment stopped.' };
      case 'SAMPLED':
        return this.tryRegister(a);
      case 'SENT':
        return this.follow(a, await this.chain.checked());
      case 'CONSUMED':
        return this.revalidate(a, await this.chain.checked());
    }
  }

  /**
   * Follows every enrollment that has sent its registration, finished ones included, so that a
   * reorganization after the end of a setup is noticed and handled by the behaviour table of
   * SPEC-pq128 17.6 W3 item 8. The wallet runs it with every view.
   */
  async followAll(): Promise<void> {
    const s = await this.store.load();
    const sent = s.attempts.filter((a) => (a.state === 'SENT' || a.state === 'CONSUMED') && a.master && backedUp(master(s, a.master)));
    if (sent.length === 0) return;
    const node = await this.chain.checked();
    for (const a of sent) {
      // One attempt's failure (a sponsor that is down) does not stop the others being followed.
      await (a.state === 'SENT' ? this.follow(a, node) : this.revalidate(a, node)).catch(() => undefined);
    }
  }

  private async trySample(a: Attempt): Promise<EnrollmentStep> {
    if (!a.serial || !a.sponsor) return { step: 'reserving' };
    const serial = BigInt(a.serial);
    const node = await this.chain.checked();
    // Read once; the check itself runs again inside the store's transition on the stored attempt.
    const ctx = await node.serialContext(serial);
    const net = this.chain.networkId;
    const sponsor = fromHex(a.sponsor, 20);
    const first = verifyDomain(net, fromHex(a.tag, 32), sponsor, serial, ctx, this.depth);
    if (!first.ok) {
      if (first.wait && ctx.state !== 0) {
        const deep = Number(ctx.headNumber - ctx.blockNumber + 1n);
        return { step: 'waiting', blocks: Math.max(0, deep), of: this.depth };
      }
      return { step: 'refused', reason: REASONS[first.reason] };
    }
    const result = await this.store.sample(
      a.id,
      (stored) => {
        const v = verifyDomain(net, fromHex(stored.tag, 32), sponsor, serial, ctx, this.depth);
        if (!v.ok || ctx.state === 0) return { ok: false, why: v.ok ? 'never reserved' : REASONS[v.reason] };
        const reservation: CheckedReservation = {
          serial: serial.toString(), u: toHex(v.u), reserver: toHex(ctx.reserver), blockId: toHex(ctx.blockId),
          blockNumber: ctx.blockNumber.toString(), txIndex: ctx.txIndex, txid: toHex(ctx.txid), prefixBefore: toHex(ctx.prefixBefore),
        };
        return { ok: true, reservation };
      },
      (reservation) => {
        // S: 64 bytes from one call, drawn only now that u is this wallet's own.
        const secret = new Uint8Array(64);
        let drawn: Uint8Array | undefined, w: Uint8Array | undefined;
        try {
          drawn = this.random(secret);
          if (drawn !== secret) throw Error('Random source unavailable');
          w = chainMaster(net, fromHex(reservation.u, 64), secret);
          const k = qkg1Keygen(w, 0);
          k.secretKey.fill(0);
          const out = { master: w, identity: keyIdentity(k.publicKey) };
          w = undefined;
          return out;
        } finally {
          // On success the store takes `master` and wipes it; on any failure nothing is kept.
          wipe(secret, drawn, w);
        }
      },
    );
    if (!result.ok) return { step: 'refused', reason: result.why };
    return { step: 'backup', master: result.master.id };
  }

  /** Step 5, only after the phrase and the capsule are confirmed kept: R3 over the persisted u,
   * recorded with the identity (SENT) before the sponsor is asked to register it. */
  private async tryRegister(a: Attempt): Promise<EnrollmentStep> {
    const s = await this.store.load();
    const m = master(s, a.master!);
    if (!m.phraseConfirmed || !m.capsuleConfirmed) return { step: 'backup', master: m.id };
    const node = await this.chain.checked();
    const signed = await this.signR3(a);
    const sent = await this.store.update((t) => {
      const b = find(t, a.id);
      if (b.state === 'SAMPLED') {
        b.state = 'SENT';
        b.identity = toHex(signed.identity);
        b.registration = { signature: toHex(signed.signature) };
      } else if (b.state !== 'SENT') throw Error('This enrollment changed');
      return structuredClone(b);
    });
    await this.sendRegistration(sent, await node.head());
    return { step: 'registering' };
  }

  /** R3 = (0x04, network, serial, persisted u, pk), hedged, with the key's identity. */
  private signR3(a: Attempt): Promise<{ identity: Uint8Array; signature: Uint8Array }> {
    const c = a.checked!;
    return this.store.withMaster(a.master!, (w) => {
      const keys = qkg1Keygen(w, 0);
      try {
        const statement = serialStatement(this.chain.networkId, BigInt(c.serial), fromHex(c.u, 64), keys.publicKey);
        const signature = signHedged(statement, keys.secretKey, keys.publicKey, REGISTER_CONTEXT, this.random);
        return { identity: keyIdentity(keys.publicKey), signature };
      } finally {
        keys.secretKey.fill(0);
      }
    });
  }

  /** Gives the sponsor the recorded identity and statement, then notes the head it answered at. */
  private async sendRegistration(a: Attempt, head: bigint): Promise<void> {
    const c = a.checked!;
    const publicKey = await this.store.withMaster(a.master!, (w) => {
      const keys = qkg1Keygen(w, 0);
      keys.secretKey.fill(0);
      return keys.publicKey;
    });
    await this.sponsor.register(BigInt(c.serial), fromHex(a.identity!, 64), publicKey, fromHex(a.registration!.signature));
    await this.store.update((t) => {
      const b = find(t, a.id);
      if (b.registration) b.registration.acknowledgedAt = head.toString();
    });
  }

  /**
   * After sending: the serial must be consumed by this identity, with the persisted u, K deep. While
   * the reservation stands unconsumed (the sponsor's call was lost, is still on its way, or its
   * consumption was reorganized out), the same identity and statement are sent again once K blocks
   * pass without a consumption, as SPEC-pq128 17.6 W3 item 8 requires.
   */
  private async follow(a: Attempt, node: NodeReads): Promise<EnrollmentStep> {
    const c = a.checked!;
    const ctx = await node.serialContext(BigInt(c.serial));
    const identity = fromHex(a.identity!, 64);
    // The persisted u is never replaced. A chain whose stored u differs, or that lost the
    // reservation, ends this attempt; the master is kept.
    if (ctx.state === 0 || toHex(ctx.u) !== c.u)
      return this.abandon(a, 'The network no longer holds this reservation. Your key is kept; start a new quick setup.');
    if (ctx.state === 1) {
      let sent = a;
      if (!sent.registration) {
        // A store written before statements were recorded, or a setup resumed from its enrollment
        // code: sign the same statement again.
        const signed = await this.signR3(a);
        sent = await this.store.update((t) => {
          const b = find(t, a.id);
          b.registration ??= { signature: toHex(signed.signature) };
          return structuredClone(b);
        });
      }
      const last = sent.registration!.acknowledgedAt;
      if (last === undefined || ctx.headNumber - BigInt(last) >= BigInt(this.depth)) await this.sendRegistration(sent, ctx.headNumber);
      return { step: 'registering' };
    }
    if (toHex(ctx.consumerIdentity!) !== a.identity)
      return this.abandon(a, 'The sponsor used this reservation for another key. Your key is kept; enroll again with another sponsor.');
    const handle = await node.resolve(identity);
    if (!handle) return { step: 'registering' };
    const rec = await node.record(handle);
    const deep = Number(ctx.headNumber - rec.height + 1n);
    if (deep < this.depth) return { step: 'confirming', blocks: Math.max(0, deep), of: this.depth };
    await this.store.update((t) => {
      const b = find(t, a.id);
      if (b.state !== 'SENT') throw Error('This enrollment changed');
      b.state = 'CONSUMED';
    });
    return { step: 'done', master: a.master! };
  }

  /**
   * A finished attempt, checked against the chain the node now follows. Still consumed by this
   * identity and K deep: done. Consumption gone while the reservation survives with the persisted u,
   * or consumed again less than K deep: the attempt reopens (SENT) with its recorded identity and
   * statement, sent again at once when unconsumed. Reservation gone, u changed, or the serial consumed
   * for another key: the attempt is abandoned and the master kept.
   */
  private async revalidate(a: Attempt, node: NodeReads): Promise<EnrollmentStep> {
    const c = a.checked!;
    const ctx = await node.serialContext(BigInt(c.serial));
    if (ctx.state === 0 || toHex(ctx.u) !== c.u)
      return this.abandon(a, 'The network no longer holds this reservation. Your key is kept; start a new quick setup.');
    if (ctx.state === 2 && toHex(ctx.consumerIdentity!) !== a.identity)
      return this.abandon(a, 'The network now shows this reservation used for another key. Your key is kept; enroll again.');
    if (ctx.state === 2) {
      const handle = await node.resolve(fromHex(a.identity!, 64));
      const rec = handle ? await node.record(handle) : null;
      if (rec && ctx.headNumber - rec.height + 1n >= BigInt(this.depth)) return { step: 'done', master: a.master! };
    }
    const reopened = await this.store.update((t) => {
      const b = find(t, a.id);
      if (b.state !== 'CONSUMED') throw Error('This enrollment changed');
      b.state = 'SENT';
      // Unconsumed: the earlier registration is gone, so it is sent again now, not K blocks later.
      if (ctx.state === 1 && b.registration) delete b.registration.acknowledgedAt;
      return structuredClone(b);
    });
    return this.follow(reopened, node);
  }

  private async abandon(a: Attempt, reason: string): Promise<EnrollmentStep> {
    await this.store.update((t) => {
      const b = find(t, a.id);
      b.state = 'ABANDONED';
      b.abandonedBecause = reason;
    });
    return { step: 'abandoned', reason };
  }

  /** The public capsule of a sampled attempt, for the user to keep next to the phrase. */
  async capsule(masterId: string): Promise<string> {
    const s = await this.store.load();
    const m = master(s, masterId);
    const a = s.attempts.find((x) => x.id === m.attempt);
    if (!a?.checked || !a.identity) throw Error('This wallet has no enrollment code');
    const c = a.checked;
    return capsuleText(
      encodeCapsule({
        networkId: this.chain.networkId, serial: BigInt(c.serial), u: fromHex(c.u, 64), ownerTag: fromHex(a.tag, 32),
        reserver: fromHex(c.reserver, 20), blockId: fromHex(c.blockId, 64), blockNumber: BigInt(c.blockNumber),
        txIndex: c.txIndex, txid: fromHex(c.txid, 64), prefixBefore: fromHex(c.prefixBefore, 64), identity: fromHex(a.identity, 64),
      }),
    );
  }

  /**
   * Phrase and capsule restored: the capsule's reservation is revalidated against the chain before
   * anything resumes, and no new secret is ever drawn for it. A consumed serial needs nothing more.
   */
  async resume(masterId: string, capsule: Uint8Array): Promise<EnrollmentStep> {
    const c = decodeCapsule(capsule);
    const node = await this.chain.checked();
    const ctx = await node.serialContext(c.serial);
    const differs = revalidateCapsule(capsule, ctx);
    if (differs) return { step: 'refused', reason: 'The network\'s reservation differs from your enrollment code, so it cannot be resumed.' };
    const id = newId(this.random);
    const state = ctx.state === 2 && toHex(ctx.consumerIdentity!) === toHex(c.identity) ? 'CONSUMED' : ctx.state === 2 ? 'ABANDONED' : 'SAMPLED';
    await this.store.update((s) => {
      const m = master(s, masterId);
      s.attempts.push({
        id, tag: toHex(c.ownerTag), state, sponsor: '0x' + toHex(c.reserver), serial: c.serial.toString(),
        checked: {
          serial: c.serial.toString(), u: toHex(c.u), reserver: toHex(c.reserver), blockId: toHex(c.blockId),
          blockNumber: c.blockNumber.toString(), txIndex: c.txIndex, txid: toHex(c.txid), prefixBefore: toHex(c.prefixBefore),
        },
        master: m.id, identity: toHex(c.identity),
        ...(state === 'ABANDONED' ? { abandonedBecause: 'The reservation was used for another key.' } : {}),
      });
      m.attempt = id;
      m.capsuleConfirmed = true;
    });
    return this.advance(id);
  }
}

function find(s: StoreState, id: string): Attempt {
  const a = s.attempts.find((x) => x.id === id);
  if (!a) throw Error('No such enrollment');
  return a;
}
