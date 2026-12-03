/** The wallet window's Qlyphs EVM (pq128) screens: setup, dice entry, phrase backup, restore, pay, receive, contract calls. */
import { parseUnits } from '../../native/src/commands.ts';
import { DICE_GROUP, DICE_GROUPS } from '../../../packages/chain/src/evm/pq128/dice.ts';
import { arrive, flash, nudge, pop } from './feel.ts';
import { qthShort, qthText } from './evm-view.ts';
import type { Pq128View } from './pq128-wallet.ts';
import type { EnrollmentStep } from './pq128-enroll.ts';
import type { SendReview } from './pq128-send.ts';
import { pq128RefusalText } from './pq128-review.ts';

export interface Pq128PanelDeps {
  call: <T>(action: string, params?: Record<string, unknown>) => Promise<T>;
  openPanel: (id: string, trigger?: HTMLElement) => void;
  copyText: (button: HTMLElement, text: string) => Promise<void>;
  task: (work: () => Promise<void>, trigger?: HTMLElement) => Promise<void>;
}

type Screen = 'start' | 'dice-intro' | 'dice' | 'phrase' | 'capsule' | 'confirm' | 'enroll' | 'restore' | 'home';
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
const POLL_MS = 2000;
/** What the contract form can carry: a window message holds 64 KiB of JSON, and hex doubles the
 * bytes. Larger init code goes through a connected site or tool. */
const FORM_DATA_BYTES = 30_000;
const STEP_ORDER = ['reserving', 'waiting', 'backup', 'registering', 'confirming'];

export function mountPq128Panel(deps: Pq128PanelDeps): { sync: (unlocked: boolean) => void } {
  const panel = $<HTMLDetailsElement>('pq128-panel');
  const primary = $<HTMLButtonElement>('pq-primary');
  let screen: Screen = 'start';
  let view: Pq128View | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Flow state, cleared whenever the user leaves a flow. Recovery words never stay in it.
  let wallet: string | undefined;
  let attempt: string | undefined;
  let profile: 'W1-dice' | 'W3-chain' = 'W1-dice';
  let words: string[] = [];
  let confirm: number[] = [];
  let page = 0;
  let review: SendReview | undefined;
  let restoreProfile: 'W1-dice' | 'W3-chain' | undefined;

  function show(next: Screen) {
    screen = next;
    for (const s of panel.querySelectorAll<HTMLElement>('[data-pq-screen]')) s.hidden = s.dataset.pqScreen !== next;
    const label: Record<Screen, string | null> = {
      start: null, 'dice-intro': 'I have five dice', dice: 'Create wallet', phrase: 'Next', capsule: 'Next',
      confirm: 'Confirm', enroll: 'Check again', restore: 'Restore', home: 'Review payment',
    };
    primary.hidden = label[next] === null;
    primary.textContent = label[next] ?? '';
    if (next !== 'phrase') clearWords();
    const section = panel.querySelector<HTMLElement>(`[data-pq-screen="${next}"]`);
    if (section) arrive(section);
    panel.querySelector('.flow-content')?.scrollTo(0, 0);
  }
  function clearWords() {
    words = [];
    $('pq-phrase-words').replaceChildren();
  }

  // ---------- dice ----------
  function buildDice() {
    const list = $('pq-dice-groups');
    list.replaceChildren();
    for (let i = 0; i < DICE_GROUPS; i++) {
      const li = document.createElement('li');
      const n = document.createElement('span');
      n.textContent = String(i + 1);
      const input = document.createElement('input');
      input.inputMode = 'numeric';
      input.maxLength = DICE_GROUP;
      input.autocomplete = 'off';
      input.setAttribute('aria-label', `Throw ${i + 1}, red to white`);
      input.addEventListener('input', () => {
        // Only digits 1 to 6 are kept as typed; anything else is refused on the spot.
        const clean = input.value.replace(/[^1-6]/g, '').slice(0, DICE_GROUP);
        if (clean !== input.value) nudge(input);
        input.value = clean;
        const done = clean.length === DICE_GROUP;
        input.dataset.done = String(done);
        input.removeAttribute('aria-invalid');
        if (done) {
          pop(input);
          (list.children[i + 1]?.querySelector('input') as HTMLInputElement | null)?.focus();
        }
        countDice();
      });
      li.append(n, input);
      list.append(li);
    }
    countDice();
  }
  const diceInputs = () => [...$('pq-dice-groups').querySelectorAll('input')];
  function countDice() {
    const n = diceInputs().filter((i) => i.value.length === DICE_GROUP).length;
    $('pq-dice-count').textContent = `${n} of ${DICE_GROUPS}`;
  }
  function clearDice() {
    for (const i of diceInputs()) i.value = '';
    $('pq-dice-groups').replaceChildren();
  }

  // ---------- phrase ----------
  function paintPhrase() {
    const list = $('pq-phrase-words');
    list.replaceChildren();
    for (let i = page * 12; i < page * 12 + 12; i++) {
      const li = document.createElement('li');
      const n = document.createElement('span');
      n.textContent = String(i + 1);
      const w = document.createElement('strong');
      w.textContent = words[i] ?? '';
      li.append(n, w);
      list.append(li);
    }
    $('pq-phrase-page').textContent = `Words ${page * 12 + 1} to ${page * 12 + 12} of 36`;
    primary.textContent = page < 2 ? 'Next' : 'I wrote them down';
    arrive(list);
  }
  async function openPhrase(id: string) {
    wallet = id;
    const r = await deps.call<{ words: string[]; confirm: number[] }>('pq128-phrase', { wallet: id });
    words = r.words;
    confirm = r.confirm;
    page = 0;
    show('phrase');
    paintPhrase();
  }
  function paintConfirm() {
    const box = $('pq-confirm-fields');
    box.replaceChildren(
      ...confirm.map((p) => {
        const label = document.createElement('label');
        const caption = document.createElement('span');
        caption.className = 'field-label';
        caption.textContent = `Word ${p + 1}`;
        const input = document.createElement('input');
        input.dataset.position = String(p);
        input.autocomplete = 'off';
        input.spellcheck = false;
        label.append(caption, input);
        return label;
      }),
    );
    $('pq-capsule-kept-row').hidden = profile !== 'W3-chain';
    $('pq-confirm-error').textContent = '';
  }

  // ---------- enrollment ----------
  function paintSteps(step: EnrollmentStep) {
    const at = STEP_ORDER.indexOf(step.step);
    for (const li of $('pq-steps').querySelectorAll<HTMLElement>('li')) {
      const i = STEP_ORDER.indexOf(li.dataset.step!);
      const next = step.step === 'done' || i < at ? 'done' : i === at ? 'active' : 'todo';
      if (li.dataset.state !== next && next === 'done') pop(li);
      li.dataset.state = next;
    }
    const text: Record<EnrollmentStep['step'], string> = {
      reserving: 'Asking the onboarding sponsor for a reservation…',
      waiting: step.step === 'waiting' ? `Reservation ${step.blocks} of ${step.of} blocks deep. Your key is created only after.` : '',
      refused: step.step === 'refused' ? `${step.reason} Nothing was created. You can check again.` : '',
      backup: 'Your key is ready. Back up its phrase and code.',
      registering: 'Your sponsor is registering your account…',
      confirming: step.step === 'confirming' ? `Registered. ${step.blocks} of ${step.of} blocks deep.` : '',
      done: 'Your account is ready.',
      abandoned: step.step === 'abandoned' ? step.reason : '',
    };
    $('pq-enroll-status').textContent = text[step.step];
    flash($('pq-enroll-status'), step.step === 'refused' || step.step === 'abandoned' ? 'down' : 'neutral');
  }
  async function advance() {
    if (!attempt) return;
    const step = await deps.call<EnrollmentStep>('pq128-enroll-advance', { attempt });
    paintSteps(step);
    if (step.step === 'backup') {
      profile = 'W3-chain';
      await openPhrase(step.master);
      return;
    }
    if (step.step === 'done') {
      attempt = undefined;
      await refresh(true);
      return;
    }
    if (step.step !== 'refused' && step.step !== 'abandoned') schedule(advance);
  }
  function schedule(work: () => Promise<void>) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!panel.open) return;
      if (document.visibilityState === 'visible') void work().catch(() => schedule(work));
      else schedule(work);
    }, POLL_MS);
  }

  // ---------- home ----------
  function groups(list: HTMLElement, items: string[]) {
    list.replaceChildren(...items.map((g) => Object.assign(document.createElement('li'), { textContent: g })));
  }
  function paintHome(v: Pq128View, before?: Pq128View) {
    const sel = v.selected!;
    $('pq-title').textContent = sel.profile === 'W1-dice' ? 'Dice wallet' : 'Quick setup wallet';
    const claim = $('pq-claim');
    claim.textContent = sel.insideClaim ? 'Inside the 128-bit guarantee' : 'Outside the 128-bit guarantee';
    claim.dataset.stage = sel.insideClaim ? 'confirmed' : 'sent';
    claim.title = sel.insideClaim
      ? 'Created here from dice: inside Qlyphs\' 128-bit post-quantum guarantee.'
      : sel.profile === 'W3-chain'
        ? 'Quick setup relies on the browser\'s randomness, not yet reviewed. It works fully but is outside the guarantee.'
        : 'Restored from a phrase: this wallet cannot show how the phrase was made.';
    $('pq-network').textContent = `${v.network.name} · chain ${v.network.chainId} · account ${sel.account + 1}`;
    // Before the backups are confirmed the node is not asked about this account, so there is no balance.
    const balance = !sel.backedUp ? '—' : sel.balance === null ? (v.reachable ? (sel.handle ? '—' : '0 QTH') : 'Offline') : qthShort(sel.balance);
    if ($('pq-balance').textContent !== balance) {
      $('pq-balance').textContent = balance;
      const old = before?.selected?.balance;
      if (old && sel.balance && old !== sel.balance) flash($('pq-balance'), BigInt(sel.balance) > BigInt(old) ? 'up' : 'down');
    }
    $('pq-balance').title = sel.balance ? qthText(sel.balance) : '';
    $('pq-fingerprint').textContent = sel.fingerprint;
    groups($('pq-identity'), sel.identityGroups);
    const select = $<HTMLSelectElement>('pq-account');
    select.replaceChildren(
      ...v.wallets.flatMap((w) =>
        Array.from({ length: w.profile === 'W3-chain' ? 1 : w.highestAccount + 1 }, (_, a) => {
          const o = document.createElement('option');
          o.value = `${w.id}:${a}`;
          o.textContent = `${w.profile === 'W1-dice' ? 'Dice' : 'Quick setup'} · account ${a + 1}${w.restored ? ' · restored' : ''}`;
          o.selected = w.id === sel.wallet && a === sel.account;
          return o;
        }),
      ),
    );
    $<HTMLButtonElement>('pq-add-account').hidden = sel.profile !== 'W1-dice';
    // A follow that failed is said apart from the balance's reachability: the node may answer reads
    // and still fail to tell where a payment stands.
    const failures = [
      v.tracking.payments && `Payment tracking failed, statuses may be out of date (wallet, following payments): ${v.tracking.payments}`,
      v.tracking.setups && `Quick setup tracking failed (wallet, following setups): ${v.tracking.setups}`,
    ].filter((x): x is string => !!x);
    const tracking = $('pq-tracking');
    tracking.hidden = failures.length === 0;
    tracking.textContent = failures.join(' ');
    const previous = new Map((before?.activity ?? []).map((r) => [r.txid, r]));
    $('pq-activity').replaceChildren(
      ...v.activity.map((r) => {
        const row = document.createElement('div');
        row.className = 'evm-row';
        const text = document.createElement('span');
        const title = document.createElement('strong');
        const what = { 'register-and-credit': 'Register and pay', 'bound-transfer': 'Pay', transfer: 'Send', call: 'Contract call', create: 'Contract creation' }[r.route];
        title.textContent = r.route === 'call' || r.route === 'create' ? `${what}${r.value === '0' ? '' : ' · ' + qthText(r.value)}` : `${what} ${qthText(r.value)}`;
        const detail = document.createElement('small');
        // A creation's address is the chain's to assign: shown once the wallet has read it.
        const target =
          r.route === 'create'
            ? r.created
              ? `Created ${r.created.handle}${r.created.deleted ? ' (deleted itself)' : ''}`
              : 'Address assigned when included'
            : r.route === 'call' || r.route === 'transfer'
              ? `To 0x${r.to}`
              : `To ${r.recipient}`;
        detail.textContent = `${target}${r.origin ? ' · ' + r.origin : ''}${r.block ? ' · block ' + r.block : ''}`;
        if (r.status === 'sent' && r.refusedCode !== undefined) {
          const refusal = document.createElement('small');
          refusal.className = 'pq-refused';
          refusal.textContent = pq128RefusalText(r.refusedCode);
          text.append(title, detail, refusal);
        } else text.append(title, detail);
        const pill = document.createElement('span');
        pill.className = 'evm-pill';
        pill.dataset.stage = r.status === 'failed' || r.status === 'replaced' ? 'failed' : r.status;
        pill.textContent = r.status === 'sent' && r.refusedCode !== undefined ? 'Refused' : { sent: 'Pending', included: 'In a block', confirmed: 'Confirmed', failed: 'Failed', replaced: 'Replaced' }[r.status];
        row.append(text, pill);
        const old = previous.get(r.txid);
        if (!old) arrive(row, true);
        else if (old.status !== r.status) pop(pill);
        return row;
      }),
    );
  }
  async function paintDescriptor() {
    const r = await deps.call<{ kind: string; text?: string; why?: string }>('pq128-receive');
    $('pq-descriptor').textContent = r.text ?? '—';
    $('pq-descriptor-note').textContent =
      r.kind === 'first-payment'
        ? 'Not registered yet: the first payment to this address registers your account.'
        : r.kind === 'standing'
          ? 'Share it whole. A payer who compares your full identity below is protected against a swapped address.'
          : r.why ?? '';
  }
  async function refresh(enter = false) {
    const before = view;
    view = await deps.call<Pq128View>('pq128-view');
    if (enter) {
      const open = view.enrolling.find((a) => a.state === 'TAGGED' || a.state === 'SAMPLED' || a.state === 'SENT');
      if (open) {
        attempt = open.id;
        show('enroll');
        await advance();
        return;
      }
      if (!view.selected) {
        show('start');
        return;
      }
      show('home');
    }
    if (screen === 'home' && view.selected) {
      paintHome(view, before);
      if (enter || $('pq-descriptor').textContent === '—') await paintDescriptor();
      schedule(() => refresh());
    }
  }

  // ---------- restore ----------
  function setRestoreProfile(p: 'W1-dice' | 'W3-chain') {
    restoreProfile = p;
    $('pq-restore-dice').setAttribute('aria-pressed', String(p === 'W1-dice'));
    $('pq-restore-quick').setAttribute('aria-pressed', String(p === 'W3-chain'));
    $('pq-restore-capsule-row').hidden = p !== 'W3-chain';
    $('pq-restore-deep-row').hidden = p !== 'W1-dice';
  }
  async function offerCorrections(text: string) {
    const options = await deps.call<{ position: number; word: string; registered: boolean }[]>('pq128-corrections', { phrase: text });
    const box = $('pq-corrections');
    box.hidden = options.length === 0;
    $('pq-correction-list').replaceChildren(
      ...options.map((o) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'secondary';
        b.textContent = `Word ${o.position + 1}: ${o.word}${o.registered ? ' · this one has an account' : ''}`;
        b.addEventListener('click', () => {
          // The user's explicit choice: only now does the typed phrase change.
          const t = $<HTMLTextAreaElement>('pq-restore-phrase');
          const typed = t.value.trim().split(/\s+/);
          typed[o.position] = o.word;
          t.value = typed.join(' ');
          box.hidden = true;
          $('pq-restore-error').textContent = 'Word replaced. Check it against your paper, then restore.';
          arrive($('pq-restore-error'));
        });
        return b;
      }),
    );
    if (options.length) arrive(box);
  }

  // ---------- actions ----------
  async function onPrimary() {
    switch (screen) {
      case 'dice-intro':
        buildDice();
        show('dice');
        diceInputs()[0]?.focus();
        return;
      case 'dice': {
        $('pq-dice-error').textContent = '';
        const inputs = diceInputs();
        const bad = inputs.findIndex((i) => i.value.length !== DICE_GROUP);
        if (bad >= 0) {
          inputs[bad]!.setAttribute('aria-invalid', 'true');
          nudge(inputs[bad]!);
          inputs[bad]!.focus();
          $('pq-dice-error').textContent = `Throw ${bad + 1} needs five digits from 1 to 6.`;
          return;
        }
        try {
          const r = await deps.call<{ wallet: string }>('pq128-create-dice', { groups: inputs.map((i) => i.value) });
          clearDice();
          profile = 'W1-dice';
          await openPhrase(r.wallet);
        } catch (e) {
          $('pq-dice-error').textContent = e instanceof Error ? e.message : 'Creation failed';
          nudge($('pq-dice-groups'));
        }
        return;
      }
      case 'phrase':
        if (page < 2) {
          page++;
          paintPhrase();
          return;
        }
        if (profile === 'W3-chain') {
          const c = await deps.call<{ capsule: string }>('pq128-capsule', { wallet });
          $('pq-capsule').textContent = c.capsule;
          show('capsule');
          return;
        }
        paintConfirm();
        show('confirm');
        return;
      case 'capsule':
        paintConfirm();
        show('confirm');
        return;
      case 'confirm': {
        const answers = [...$('pq-confirm-fields').querySelectorAll<HTMLInputElement>('input')].map((i) => ({
          position: Number(i.dataset.position),
          word: i.value,
        }));
        try {
          await deps.call('pq128-confirm', { wallet, answers, capsuleKept: $<HTMLInputElement>('pq-capsule-kept').checked });
        } catch (e) {
          $('pq-confirm-error').textContent = e instanceof Error ? e.message : 'Check the words';
          nudge($('pq-confirm-fields'));
          return;
        }
        if (profile === 'W3-chain' && attempt) {
          show('enroll');
          await advance();
          return;
        }
        await refresh(true);
        return;
      }
      case 'enroll':
        await advance();
        return;
      case 'restore': {
        $('pq-restore-error').textContent = '';
        $('pq-corrections').hidden = true;
        const phrase = $<HTMLTextAreaElement>('pq-restore-phrase').value;
        if (!restoreProfile) {
          $('pq-restore-error').textContent = 'Say how this phrase was made.';
          nudge($('pq-restore-dice').parentElement);
          return;
        }
        try {
          const deep = $<HTMLInputElement>('pq-restore-deep').value.trim();
          await deps.call('pq128-recover', {
            phrase, profile: restoreProfile, capsule: $<HTMLTextAreaElement>('pq-restore-capsule').value.trim(),
            ...(deep ? { deep: Number(deep) } : {}),
          });
          $<HTMLTextAreaElement>('pq-restore-phrase').value = '';
          $<HTMLTextAreaElement>('pq-restore-capsule').value = '';
          await refresh(true);
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'Restore failed';
          $('pq-restore-error').textContent = msg;
          nudge($('pq-restore-phrase'));
          if (/valid phrase|not in the word list/.test(msg)) await offerCorrections(phrase);
        }
        return;
      }
      case 'home':
        return pay();
    }
  }
  async function pay() {
    $('pq-to-error').textContent = $('pq-amount-error').textContent = '';
    if (review) {
      const sent = review;
      review = undefined;
      $('pq-review').hidden = true;
      primary.textContent = 'Review payment';
      await deps.call('pq128-approve', { signingBytes: sent.signingBytes });
      $<HTMLInputElement>('pq-to').value = $<HTMLInputElement>('pq-amount').value = '';
      $('pq-status').textContent = 'Sent. It settles after a few blocks.';
      arrive($('pq-status'));
      await refresh();
      return;
    }
    const to = $<HTMLInputElement>('pq-to').value.trim();
    let value: bigint | undefined;
    try {
      value = parseUnits($<HTMLInputElement>('pq-amount').value.trim(), 18);
    } catch {
      $('pq-amount-error').textContent = 'Enter an amount, up to 18 decimal places';
      nudge($('pq-amount').closest('.amount-input'));
      return;
    }
    if (!to.startsWith('qlyphs-id:')) {
      $('pq-to-error').textContent = 'Paste a qlyphs-id: address';
      nudge($('pq-to'));
      return;
    }
    try {
      review = await deps.call<SendReview>('pq128-prepare', { to, value: value.toString() });
    } catch (e) {
      $('pq-to-error').textContent = e instanceof Error ? e.message : 'This address cannot be paid';
      nudge($('pq-to'));
      return;
    }
    $('pq-review-what').textContent =
      review.route === 'register-and-credit'
        ? `Registers this new account and pays it ${qthText(review.value)}. Compare its identity with the recipient's own screen:`
        : `Pays ${qthText(review.value)} to account ${review.recipientHandle}, only if it still belongs to this identity:`;
    groups($('pq-review-identity'), review.recipientIdentity.match(/.{4}/g)!);
    $('pq-review-fees').textContent = `Network fee at most ${qthText(review.maxFee)} · nonce ${review.nonce}`;
    $('pq-review').hidden = false;
    arrive($('pq-review'));
    primary.textContent = 'Sign and send';
  }

  /** The contract form: checked here for shape only; the background builds and reviews it. */
  async function transact() {
    const error = $('pq-call-error');
    error.textContent = '';
    const refuse = (text: string, field: string) => {
      error.textContent = text;
      nudge($(field));
    };
    const to = $<HTMLInputElement>('pq-call-to').value.trim();
    const data = $<HTMLTextAreaElement>('pq-call-data').value.replace(/\s+/g, '');
    const amount = $<HTMLInputElement>('pq-call-value').value.trim();
    if (to !== '' && !/^0x[0-9a-fA-F]{40}$/.test(to)) return refuse('Enter a 20-byte address (0x and 40 hex digits), or leave it empty to deploy.', 'pq-call-to');
    if (!/^(0x)?([0-9a-fA-F]{2})*$/.test(data)) return refuse('Enter the data as hex: an even number of digits.', 'pq-call-data');
    const hex = data.startsWith('0x') ? data : '0x' + data;
    if ((hex.length - 2) / 2 > FORM_DATA_BYTES)
      return refuse(`This form carries up to ${FORM_DATA_BYTES.toLocaleString('en-US')} bytes. Send larger data from a connected site or tool.`, 'pq-call-data');
    if (to === '' && hex === '0x') return refuse('A deployment needs its init code.', 'pq-call-data');
    let value = 0n;
    try {
      if (amount !== '') value = parseUnits(amount, 18);
    } catch {
      return refuse('Enter an amount, up to 18 decimal places.', 'pq-call-value');
    }
    try {
      // The background opens its review window; this form only waits for the outcome there.
      await deps.call('pq128-transact', { to, value: value.toString(), data: hex });
    } catch (e) {
      return refuse(e instanceof Error ? e.message : 'This transaction cannot be built', 'pq-call-review');
    }
    $('pq-status').textContent = 'Review the transaction in the window that opened.';
    arrive($('pq-status'));
  }
  $('pq-call-review').addEventListener('click', () => void deps.task(transact, $('pq-call-review')));
  primary.addEventListener('click', () => void deps.task(onPrimary, primary));
  $('pq-start-quick').addEventListener('click', () =>
    void deps.task(async () => {
      profile = 'W3-chain';
      show('enroll');
      paintSteps({ step: 'reserving' });
      attempt = (await deps.call<{ attempt: string }>('pq128-enroll-start')).attempt;
      await advance();
    }, $('pq-start-quick')),
  );
  $('pq-start-dice').addEventListener('click', () => show('dice-intro'));
  $('pq-start-restore').addEventListener('click', () => {
    restoreProfile = undefined;
    for (const b of ['pq-restore-dice', 'pq-restore-quick']) $(b).setAttribute('aria-pressed', 'false');
    show('restore');
  });
  $('pq-restore-dice').addEventListener('click', () => setRestoreProfile('W1-dice'));
  $('pq-restore-quick').addEventListener('click', () => setRestoreProfile('W3-chain'));
  $('pq-copy-capsule').addEventListener('click', () => void deps.copyText($('pq-copy-capsule'), $('pq-capsule').textContent ?? ''));
  $('pq-copy-descriptor').addEventListener('click', () => {
    const t = $('pq-descriptor').textContent ?? '';
    if (t.startsWith('qlyphs-id:')) void deps.copyText($('pq-copy-descriptor'), t);
  });
  $('pq-add-account').addEventListener('click', () =>
    void deps.task(async () => {
      if (!view?.selected) return;
      await deps.call('pq128-add-account', { wallet: view.selected.wallet });
      $('pq-descriptor').textContent = '—';
      await refresh(true);
    }, $('pq-add-account')),
  );
  $('pq-new-wallet').addEventListener('click', () => show('start'));
  $<HTMLSelectElement>('pq-account').addEventListener('change', (e) =>
    void deps.task(async () => {
      const [w, a] = (e.target as HTMLSelectElement).value.split(':');
      await deps.call('pq128-select', { wallet: w, account: Number(a) });
      $('pq-descriptor').textContent = '—';
      await refresh(true);
    }),
  );
  panel.addEventListener('toggle', () => {
    if (panel.open) void deps.task(() => refresh(true));
    else {
      clearTimeout(timer);
      clearWords();
      clearDice();
      review = undefined;
    }
  });
  $('show-evm').addEventListener('click', () => deps.openPanel('pq128-panel', $('show-evm')));
  for (const n of document.querySelectorAll('.pq-network-name')) n.textContent = 'the Qlyphs EVM network';
  const entry = $('show-evm').querySelector('span');
  if (entry) {
    const small = document.createElement('small');
    small.textContent = 'Your post-quantum account';
    entry.replaceChildren('Qlyphs EVM wallet', small);
  }
  return {
    sync(unlocked: boolean) {
      $('show-evm').hidden = !unlocked;
    },
  };
}
