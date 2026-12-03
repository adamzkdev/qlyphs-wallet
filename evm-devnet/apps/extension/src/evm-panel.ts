/** The wallet's Qlyphs EVM screen: EVM address, QTH balance, a transfer form and its activity. */
import { canonicalAddress } from '../../../packages/chain/src/evm/address.ts';
import { parseUnits } from '../../native/src/commands.ts';
import { arrive, flash, nudge, pop } from './feel.ts';
import { evmStage, evmStageText, evmStatusWord, qthShort, qthText } from './evm-view.ts';
import type { EvmTxView } from './evm-view.ts';
import type { MiningRewards } from './evm-rewards.ts';
import { EVM_ACCOUNT_KEY_ERROR } from './evm-copy.ts';

interface EvmState {
  network: {
    name: string;
    chainId: number;
    domain: string;
    confirmations: number;
    subsidyMaturity?: number;
    followDepth?: number;
  };
  address: string | null;
  /** The active account's key is one the network refuses: it has no EVM address (public-key-allowed.ts). */
  keyRefused: boolean;
  balance: string | null;
  /** Proof-of-work networks only; null while the node cannot be read. */
  rewards?: MiningRewards | null;
  open: boolean;
  transactions: EvmTxView[];
}
export interface EvmPanelDeps {
  call: <T>(action: string, params?: Record<string, unknown>) => Promise<T>;
  openPanel: (id: string, trigger?: HTMLElement) => void;
  copyText: (button: HTMLElement, text: string) => Promise<void>;
  /** Runs a user action with the window's busy handling and error message. */
  task: (work: () => Promise<void>, trigger?: HTMLElement) => Promise<void>;
  /** Throws, with the next step in its message, unless the wallet can sign now. */
  requireSigning: () => void;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
const POLL_MS = 2000;

export function mountEvmPanel(deps: EvmPanelDeps): { sync: (unlocked: boolean) => void } {
  let shown: EvmState | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const panel = $<HTMLDetailsElement>('evm-panel');
  const short = (v: string) => v.slice(0, 8) + '…' + v.slice(-6);

  function paintRow(tx: EvmTxView, network: EvmState['network'], old?: EvmTxView): HTMLElement {
    const row = document.createElement('div');
    row.className = 'evm-row';
    row.dataset.hash = tx.hash;
    const text = document.createElement('span');
    const title = document.createElement('strong');
    title.textContent = `${tx.to ? 'Send' : 'Create contract'} ${qthText(tx.value)}`;
    const detail = document.createElement('small');
    const pow = network.subsidyMaturity !== undefined;
    const words = evmStageText(tx, network.name, network.confirmations, pow, network.followDepth);
    detail.textContent = `${tx.to ? 'To ' + short(tx.to) + ' · ' : ''}${words.detail}`;
    row.title = `${words.title}. ${words.detail}`;
    text.append(title, detail);
    const pill = document.createElement('span');
    pill.className = 'evm-pill';
    pill.dataset.stage = evmStage(tx);
    pill.textContent = evmStatusWord(tx, pow ? network.confirmations : undefined);
    row.append(text, pill);
    if (!old) arrive(row, true);
    else if (old.status !== tx.status) {
      pop(pill);
      flash(pill, pill.dataset.stage === 'failed' ? 'down' : 'up');
    }
    return row;
  }

  /**
   * Proof-of-work networks: the balance is what the account can spend now (paid subsidies included);
   * subsidies its blocks earned in the last M blocks are shown apart, as pending, never added to it.
   */
  function paintRewards(next: EvmState, before?: EvmState) {
    const M = next.network.subsidyMaturity;
    $('evm-balance-label').textContent = M === undefined ? 'QTH balance' : 'Spendable QTH';
    const r = M === undefined ? null : next.rewards;
    const box = $('evm-rewards');
    box.hidden = !r || r.pendingBlocks.length === 0;
    if (!r || !r.next) return;
    const pendingText = qthShort(r.pendingWei);
    if ($('evm-rewards-pending').textContent !== pendingText) {
      $('evm-rewards-pending').textContent = pendingText;
      const old = before?.rewards?.pendingWei;
      if (old && old !== r.pendingWei) flash($('evm-rewards-pending'), BigInt(r.pendingWei) > BigInt(old) ? 'up' : 'down');
    }
    $('evm-rewards-pending').title = qthText(r.pendingWei);
    const blocks = r.pendingBlocks.length;
    const wait = r.next.paidAt - r.head;
    $('evm-rewards-detail').textContent =
      `${blocks} ${blocks === 1 ? 'block' : 'blocks'} mined in the last ${M}. ` +
      `The oldest is paid by block ${r.next.paidAt}, ${wait} ${wait === 1 ? 'block' : 'blocks'} from now, and spendable after it. ` +
      'A reorganization can move pending rewards.';
  }

  function paint(next: EvmState) {
    const before = shown;
    shown = next;
    $('evm-title').textContent = next.network.name;
    $('evm-network').textContent = `Chain ${next.network.chainId} · ${next.network.domain}`;
    const balance = next.balance === null ? (next.address ? 'Offline' : '—') : qthShort(next.balance);
    $('evm-balance').title = next.balance === null ? '' : qthText(next.balance);
    if ($('evm-balance').textContent !== balance) {
      $('evm-balance').textContent = balance;
      if (before?.balance && next.balance && before.balance !== next.balance)
        flash($('evm-balance'), BigInt(next.balance) > BigInt(before.balance) ? 'up' : 'down');
    }
    paintRewards(next, before);
    $('evm-address').textContent =
      next.address ?? (next.keyRefused ? EVM_ACCOUNT_KEY_ERROR : 'Unlock to see your EVM address');
    const previous = new Map((before?.transactions ?? []).map((t) => [t.hash, t]));
    $('evm-activity').replaceChildren(
      ...next.transactions.map((tx) => paintRow(tx, next.network, previous.get(tx.hash))),
    );
    $('evm-status').textContent = next.open
      ? 'Your transaction is on its way. A new transfer opens once it settles.'
      : next.balance === null && next.address
        ? 'The Qlyphs EVM network is not reachable. Pending transactions resume when it is.'
        : '';
    $<HTMLButtonElement>('evm-submit').disabled = next.open || !next.address;
  }

  async function refresh() {
    try {
      paint(await deps.call<EvmState>('evm-state'));
    } catch {
      /* the next poll tries again */
    }
  }
  function poll() {
    clearTimeout(timer);
    if (!panel.open) return;
    timer = setTimeout(async () => {
      if (document.visibilityState === 'visible') await refresh();
      poll();
    }, POLL_MS);
  }
  panel.addEventListener('toggle', () => {
    if (panel.open) void refresh().then(poll);
    else clearTimeout(timer);
  });
  $('show-evm').addEventListener('click', () => deps.openPanel('evm-panel', $('show-evm')));
  $('copy-evm-address').addEventListener('click', () => {
    if (shown?.address) void deps.copyText($('copy-evm-address'), shown.address);
  });
  $('evm-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void deps.task(async () => {
      deps.requireSigning();
      $('evm-to-error').textContent = $('evm-amount-error').textContent = '';
      let to: string | undefined, value: bigint | undefined;
      try {
        to = canonicalAddress($<HTMLInputElement>('evm-to').value.trim());
      } catch {
        $('evm-to-error').textContent = 'Enter a 0x address';
      }
      try {
        value = parseUnits($<HTMLInputElement>('evm-amount').value.trim(), 18);
      } catch {
        $('evm-amount-error').textContent = 'Enter an amount, up to 18 decimal places';
      }
      if (to === undefined) nudge($('evm-to'));
      if (value === undefined) nudge($('evm-amount').closest('.amount-input'));
      if (to === undefined || value === undefined) return;
      await deps.call('evm-send', { to, value: value.toString() });
      $<HTMLInputElement>('evm-to').value = $<HTMLInputElement>('evm-amount').value = '';
      $('evm-status').textContent = 'Review the transfer in the Qlyphs window.';
      arrive($('evm-status'));
      await refresh();
    }, $('evm-submit'));
  });
  return {
    sync(unlocked: boolean) {
      $('show-evm').hidden = !unlocked;
    },
  };
}
