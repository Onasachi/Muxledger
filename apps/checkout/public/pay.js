// The page of a pay link: what it is for, and three ways to pay it. Whichever way, the money goes
// straight to the shop's own account, at the link's own address.

import { api, copyButton, every, h, qrCode, requestId, short, txLink, when } from './common.js';

const main = document.getElementById('main');
const slug = location.pathname.split('/').at(-1);
let page = null;
let timer = null;
/** Something to say above the methods, until the next one. */
let notice = null;
let busy = false;

async function load() {
  try {
    page = await api('GET', `/api/p/${slug}`);
  } catch (error) {
    return main.replaceChildren(
      h('section', { class: 'card' }, h('h1', {}, 'Nothing to pay'), h('p', {}, error.message)),
    );
  }
  document.title = `${page.title} · ${page.shop}`;
  if (!busy) render();
  clearTimeout(timer);
  if (!page.done || page.reusable) timer = setTimeout(load, 3_000);
}

function render() {
  const header = h(
    'section',
    { class: 'card stack' },
    h('p', { class: 'muted' }, page.every ? `Subscribe to ${page.shop}` : `Pay ${page.shop}`),
    h('h1', {}, page.title),
    h(
      'p',
      { class: 'price mono' },
      `${page.amount} ${page.code}`,
      page.every ? h('span', { class: 'per' }, ` ${every(page.every)}`) : null,
    ),
  );
  if (page.every) {
    const parts = [
      header,
      notice ? h('p', { class: notice.kind, role: 'status' }, notice.text) : null,
      subscriptionMethod(),
    ];
    return main.replaceChildren(...parts.filter(Boolean));
  }
  if (page.done) {
    return main.replaceChildren(header, receipt());
  }
  const parts = [
    header,
    notice ? h('p', { class: notice.kind, role: 'status' }, notice.text) : null,
    passkeyMethod(),
    walletMethod(),
    anyWalletMethod(),
    page.received.length ? receipt() : null,
  ];
  main.replaceChildren(...parts.filter(Boolean));
}

/** What arrived at this link. */
function receipt() {
  const paid = page.received.filter((r) => r.counts);
  return h(
    'section',
    { class: 'card stack' },
    h(
      'h2',
      {},
      page.paid
        ? 'Paid. Thank you.'
        : page.done
          ? 'This link is closed.'
          : page.reusable
            ? 'Paid here so far'
            : 'Received so far',
    ),
    paid.length || page.received.length
      ? h(
          'table',
          { class: 'received' },
          ...page.received.map((r) =>
            h(
              'tr',
              {},
              h('td', {}, when(r.at)),
              h('td', { class: 'mono amount' }, `${r.amount} ${r.code}`),
              h('td', {}, r.from ? h('span', { class: 'mono' }, `from ${short(r.from)}`) : ''),
              h('td', {}, txLink(page.explorerUrl, r.txHash)),
            ),
          ),
        )
      : null,
    page.paid
      ? h(
          'p',
          { class: 'muted' },
          `It is in ${page.shop}’s own account on Stellar. The transaction above is the proof.`,
        )
      : null,
  );
}

// ------------------------------------------------------------------ 1. a passkey

function passkeyMethod() {
  const payer = page.payer;
  const lines = [];
  let action = null;
  if (!payer) {
    lines.push(
      'No wallet needed. Make an account of your own with Face ID, a fingerprint or your phone: only you can move what is in it.',
    );
    if (page.gift) lines.push(`On Testnet you get ${page.gift} to try it with.`);
    action = button(`Pay ${page.amount} ${page.code} with a passkey`);
  } else if (payer.account === 'waiting') {
    lines.push('Your account is not made yet.');
    action = button('Make my account');
  } else {
    lines.push(
      h(
        'span',
        {},
        'Your account ',
        h('span', { class: 'mono' }, short(payer.address)),
        ` holds ${payer.balance}.`,
      ),
    );
    const last = payer.last;
    if (payer.approve) {
      lines.push('Your payment waits for you to approve it.');
      action = h('a', { class: 'button primary', href: payer.approve }, 'Approve it');
    } else {
      if (last?.status === 'confirmed' && !page.paid && !page.reusable)
        lines.push('Paid. The shop sees it in a few seconds…');
      else if (last?.status === 'submitted') lines.push('On its way…');
      else if (last?.status === 'declined')
        lines.push('You declined it. Nothing left your account.');
      else if (last?.status === 'expired')
        lines.push('It was not approved in time. Nothing left your account.');
      else if (last?.status === 'failed')
        lines.push(
          `It did not go through: ${last.error ?? 'the network refused it'}. Nothing left your account.`,
        );
      if (!(last?.status === 'submitted')) action = button(`Pay ${page.amount} ${page.code}`);
    }
  }
  return h(
    'section',
    { class: 'card stack method' },
    h('h2', {}, 'With a passkey'),
    ...lines.map((line) => h('p', {}, line)),
    action,
  );
}

/** Ends their subscription here, then sends them to take the allowance off their account. */
function endButton(text) {
  return h(
    'button',
    {
      type: 'button',
      onclick: async (event) => {
        event.currentTarget.disabled = true;
        busy = true;
        try {
          const { url } = await api('POST', `/api/p/${slug}/unsubscribe`, {});
          if (url) return location.assign(url);
        } catch (error) {
          notice = { kind: 'error', text: error.message };
        }
        busy = false;
        load();
      },
    },
    text,
  );
}

function button(text, action = 'passkey') {
  return h(
    'button',
    {
      type: 'button',
      class: 'primary',
      onclick: async (event) => {
        const target = event.currentTarget;
        target.disabled = true;
        busy = true;
        target.textContent = 'One moment…';
        try {
          const { url } = await api('POST', `/api/p/${slug}/${action}`, { requestId: requestId() });
          location.assign(url);
        } catch (error) {
          notice = { kind: 'error', text: error.message };
          busy = false;
          render();
        }
      },
    },
    text,
  );
}

// ------------------------------------------------------------------ a subscription

/**
 * Subscribing: they allow, once, on their own account, this shop to be paid this much every period.
 * Their account says no to anything more, and to anybody else; they can end it here at any time.
 */
function subscriptionMethod() {
  const sub = page.subscription;
  const payer = page.payer;
  const period = every(page.every);
  const lines = [];
  let action = null;
  const live = sub && ['waiting', 'active'].includes(sub.status);
  if (!live && !page.subscribe) {
    lines.push('This subscription is closed.');
  } else if (!payer || (!live && payer.account !== 'waiting')) {
    lines.push(
      `You allow ${page.shop} to take ${page.amount} ${page.code} ${period} from an account of your own, and nothing more. Your account on Stellar refuses more, sooner, or to anybody else; and you can end it here at any time.`,
    );
    if (!payer) {
      lines.push(
        'No wallet needed: you make your account with Face ID, a fingerprint or your phone.',
      );
      if (page.gift) lines.push(`On Testnet you get ${page.gift} to try it with.`);
    }
    if (sub?.status === 'ended' || sub?.status === 'stopped')
      lines.push('Your last subscription here is over.');
    if (sub?.status === 'declined') lines.push('You declined it. Nothing was allowed.');
    action = button(`Subscribe with a passkey`, 'subscribe');
  } else if (payer.account === 'waiting') {
    lines.push('Your account is not made yet.');
    action = button('Make my account', 'subscribe');
  } else if (sub.status === 'waiting') {
    lines.push('It waits for you to allow it, with your passkey.');
    action = h('a', { class: 'button primary', href: sub.approve }, 'Allow it');
  } else {
    lines.push(
      h(
        'span',
        {},
        'Subscribed. Your account ',
        h('span', { class: 'mono' }, short(payer.address)),
        ` allows ${page.amount} ${page.code} ${period} to ${page.shop}, and holds ${payer.balance}.`,
      ),
    );
    if (sub.nextAt) lines.push(`Next payment: ${when(sub.nextAt)}.`);
    action = endButton('End my subscription');
  }
  if (sub?.status === 'stopped' && sub.ruleId !== null) {
    // Stopped by them or by the shop: nothing more is taken, and the allowance is still theirs to take off.
    lines.push('Nothing more is taken. To take the allowance off your account as well:');
    action = sub.end
      ? h('a', { class: 'button', href: sub.end }, 'End it on my account')
      : endButton('End it on my account');
  }
  return h(
    'section',
    { class: 'card stack method' },
    h('h2', {}, 'With a passkey'),
    ...lines.map((line) => h('p', {}, line)),
    action,
    sub?.collected.length ? paymentsTable(sub.collected) : null,
  );
}

/** What was taken, or tried. */
function paymentsTable(collected) {
  return h(
    'table',
    { class: 'received' },
    ...collected.map((c) =>
      h(
        'tr',
        {},
        h('td', {}, when(c.at)),
        h('td', { class: 'mono amount' }, `${c.amountShown} ${page.code}`),
        h(
          'td',
          {},
          c.txHash ? txLink(page.explorerUrl, c.txHash) : h('span', { class: 'muted' }, c.error),
        ),
      ),
    ),
  );
}

// ------------------------------------------------------------------ 2. a wallet in this browser

function walletMethod() {
  if (!page.wallet) return null;
  const status = h('p', { class: 'muted', role: 'status' });
  const pay = h(
    'button',
    {
      type: 'button',
      onclick: async () => {
        pay.disabled = true;
        busy = true;
        try {
          // Loaded when it is needed: the wallets' code is large, and most people pay with a passkey.
          const { payFromWallet } = await import('./wallet.js');
          const hash = await payFromWallet({
            slug,
            networkPassphrase: page.wallet.networkPassphrase,
            onStep: (text) => {
              status.textContent = text;
            },
          });
          notice = {
            kind: 'credit',
            text: `Sent. Transaction ${hash.slice(0, 8)}… The shop sees it in a few seconds.`,
          };
        } catch (error) {
          notice = { kind: 'error', text: error.message ?? String(error) };
        } finally {
          busy = false;
          render();
        }
      },
    },
    `Pay ${page.amount} ${page.code} from Varial`,
  );
  return h(
    'section',
    { class: 'card stack method' },
    h('h2', {}, 'With Varial'),
    h(
      'p',
      {},
      'The Stellar wallet in your browser (formerly Freighter). You see the payment in your wallet and sign it there.',
    ),
    pay,
    status,
  );
}

// ------------------------------------------------------------------ 3. any wallet, by its address

function anyWalletMethod() {
  return h(
    'details',
    { class: 'card method' },
    h('summary', {}, h('h2', {}, 'With any wallet, by the address')),
    h(
      'div',
      { class: 'stack' },
      h(
        'p',
        {},
        `Send exactly ${page.amount} ${page.code} to this address. It belongs to ${page.shop}, with this link’s number, so nothing else is needed: no memo.`,
      ),
      qrCode(page.payTo, 'The address to pay, as a QR code'),
      h('p', { class: 'mono break' }, page.payTo),
      copyButton(page.payTo, 'Copy the address'),
      h(
        'p',
        { class: 'muted small' },
        'Your wallet has to send to W… addresses (Varial does since version 5.52).',
      ),
    ),
  );
}

load();
