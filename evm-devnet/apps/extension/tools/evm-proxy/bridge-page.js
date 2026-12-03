/* The bridge page: passes the proxy's queued requests to the wallet's EIP-1193 provider. */
(() => {
  'use strict';
  // The token travels in the fragment, which the browser never sends to a server or a Referer.
  const token = location.hash.slice(1);
  const $ = (id) => document.getElementById(id);
  const say = (id, text) => {
    $(id).textContent = text;
  };
  let session = null;
  const call = async (path, init = {}) => {
    const r = await fetch(path, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-qlyphs-bridge': token },
      cache: 'no-store',
    });
    const value = await r.json().catch(() => ({}));
    if (!r.ok) throw Error(value.error ?? `HTTP ${r.status}`);
    return value;
  };
  const provider = () => window.qlyphsEvm;

  async function hello() {
    const evm = provider();
    const [accounts, chainId, identity] = await Promise.all([
      evm.request({ method: 'eth_accounts' }),
      evm.request({ method: 'eth_chainId' }),
      evm.request({ method: 'qlyphs_networkIdentity' }),
    ]);
    const answer = await call('/bridge/hello', {
      method: 'POST',
      body: JSON.stringify({ session, accounts, chainId, identity }),
    });
    session = answer.session;
    say('account', accounts[0] ?? 'None');
    return accounts;
  }

  async function serve() {
    for (;;) {
      let request;
      try {
        ({ request } = await call('/bridge/next', { method: 'POST', body: JSON.stringify({ session }) }));
      } catch (e) {
        say('status', `Disconnected: ${e.message}. Reload this page to reconnect.`);
        return;
      }
      if (!request) continue;
      say('last', `${request.method} (waiting for the wallet)`);
      let answer;
      try {
        answer = { result: await provider().request({ method: request.method, params: request.params }) };
        say('last', `${request.method}: done`);
      } catch (e) {
        answer = { error: { code: e.code, message: e.message, data: e.data } };
        say('last', `${request.method}: ${e.message}`);
      }
      await call('/bridge/answer', { method: 'POST', body: JSON.stringify({ session, id: request.id, ...answer }) }).catch(() => undefined);
    }
  }

  async function connect() {
    $('connect').disabled = true;
    try {
      say('status', 'Approve the connection in the wallet');
      await provider().request({ method: 'eth_requestAccounts' });
      await hello();
      say('status', 'Connected. Tools can use the proxy now.');
      provider().on('accountsChanged', () => void hello().catch((e) => say('status', e.message)));
      provider().on('chainChanged', () => void hello().catch((e) => say('status', e.message)));
      void serve();
    } catch (e) {
      say('status', `Not connected: ${e.message}`);
      $('connect').disabled = false;
    }
  }

  let checked = false;
  const ready = () => {
    if (checked) return;
    checked = true;
    if (!token) return say('status', 'Open the exact link the proxy printed (it carries the bridge token).');
    if (!provider()) return say('status', 'No Qlyphs EVM provider on this page: use a development build of the wallet that serves the Qlyphs EVM network, and an origin it allows.');
    say('status', 'Ready');
    $('connect').disabled = false;
  };
  $('connect').addEventListener('click', () => void connect());
  if (provider()) ready();
  else {
    window.addEventListener('qlyphsEvm:initialized', ready, { once: true });
    setTimeout(() => {
      if (!provider()) ready();
    }, 3000);
  }
})();
