// The shop's side: sign in, make the account the money arrives in, make links, see what was paid.

import { api, copyButton, every, h, short, txLink, when } from './common.js';

const main = document.getElementById('main');
const who = document.getElementById('who');
let shop = null;
let timer = null;

async function load() {
  try {
    shop = await api('GET', '/api/shop');
  } catch (error) {
    if (error.status === 401) return signInForm();
    return show(h('p', { class: 'error' }, error.message));
  }
  who.replaceChildren(
    h('span', { class: 'muted' }, shop.name),
    ' ',
    h('button', { type: 'button', class: 'quiet', onclick: signOut }, 'Sign out'),
  );
  render();
  clearTimeout(timer);
  // What was paid shows here within seconds: the server hears of it, and this asks again.
  timer = setTimeout(load, shop.account.status === 'ready' ? 5_000 : 4_000);
}

function show(...children) {
  main.replaceChildren(...children.filter(Boolean));
}

// ------------------------------------------------------------------ signing in

async function signInForm() {
  who.replaceChildren();
  const start = await api('GET', '/api/start').catch(() => ({ invite: false }));
  let mode = 'signin';
  const error = h('p', { class: 'error', role: 'alert' });
  const invite = h(
    'label',
    { hidden: true },
    'Invitation code',
    h('input', { name: 'invite', autocomplete: 'off' }),
  );
  const submit = h('button', { type: 'submit', class: 'primary' }, 'Sign in');
  const toggle = h('button', { type: 'button', class: 'quiet' }, 'New here? Make a shop');
  const form = h(
    'form',
    { class: 'card stack' },
    h('h1', {}, 'Get paid with a link'),
    h(
      'p',
      { class: 'muted' },
      'Make a link for an amount, share it, and be paid in XLM or USDC on Stellar. The money lands in an account that only you control, made with a passkey on this device.',
    ),
    h(
      'label',
      {},
      'Shop name',
      h('input', { name: 'name', autocomplete: 'username', required: true }),
    ),
    h(
      'label',
      {},
      'Password',
      h('input', {
        name: 'password',
        type: 'password',
        autocomplete: 'current-password',
        required: true,
      }),
    ),
    invite,
    error,
    h('div', { class: 'row' }, submit, toggle),
  );
  toggle.addEventListener('click', () => {
    mode = mode === 'signin' ? 'signup' : 'signin';
    submit.textContent = mode === 'signin' ? 'Sign in' : 'Make my shop';
    toggle.textContent = mode === 'signin' ? 'New here? Make a shop' : 'I have a shop';
    invite.hidden = !(mode === 'signup' && start.invite);
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    submit.disabled = true;
    try {
      await api('POST', mode === 'signin' ? '/api/signin' : '/api/signup', data);
      await load();
    } catch (e) {
      error.textContent = e.message;
    } finally {
      submit.disabled = false;
    }
  });
  show(form);
}

async function signOut() {
  await api('POST', '/api/signout', {}).catch(() => {});
  clearTimeout(timer);
  shop = null;
  signInForm();
}

// ------------------------------------------------------------------ the shop

function render() {
  if (shop.account.status !== 'ready') {
    return show(
      h(
        'section',
        { class: 'card stack' },
        h('h1', {}, 'First, the account you are paid into'),
        h(
          'p',
          {},
          'Make it on MuxLedger’s signing page with a passkey (Face ID, a fingerprint or your phone) or your Stellar wallet. Only you can move what is in it: not this app, and not MuxLedger.',
        ),
        h('a', { class: 'button primary', href: shop.account.setUp }, 'Make my account'),
        h('p', { class: 'muted' }, 'You come back here when it is made.'),
      ),
    );
  }
  // While they type, the form is not drawn again.
  if (main.contains(document.activeElement) && document.activeElement.closest('form')) return;
  show(
    h(
      'section',
      { class: 'card' },
      h('h2', {}, 'Your account'),
      h(
        'p',
        { class: 'muted' },
        `${shop.account.kind === 'passkey' ? 'A passkey account' : 'Your wallet'}: `,
        h('span', { class: 'mono' }, shop.account.address),
      ),
      shop.totals.length
        ? h(
            'p',
            {},
            'Received through links: ',
            ...shop.totals.flatMap((t, i) => [
              i ? ', ' : '',
              h('strong', { class: 'mono' }, `${t.amount} ${t.code}`),
            ]),
          )
        : null,
    ),
    newLinkForm(),
    h(
      'section',
      { class: 'stack' },
      h('h2', {}, 'Your links'),
      shop.links.length
        ? h('ul', { class: 'links' }, ...shop.links.map(linkItem))
        : h('p', { class: 'muted' }, 'None yet.'),
    ),
  );
}

function newLinkForm() {
  const error = h('p', { class: 'error', role: 'alert' });
  const submit = h('button', { type: 'submit', class: 'primary' }, 'Make the link');
  const form = h(
    'form',
    { class: 'card stack' },
    h('h2', {}, 'A new link'),
    h(
      'label',
      {},
      'What it is for',
      h('input', {
        name: 'title',
        maxlength: 80,
        required: true,
        placeholder: 'Logo design, 2 drafts',
      }),
    ),
    h(
      'div',
      { class: 'row' },
      h(
        'label',
        { class: 'grow' },
        'Amount',
        h('input', { name: 'amount', inputmode: 'decimal', required: true, placeholder: '25.00' }),
      ),
      h(
        'label',
        {},
        'Asset',
        h(
          'select',
          { name: 'asset' },
          ...shop.assets.map((a) => h('option', { value: a.asset }, a.code)),
        ),
      ),
    ),
    h(
      'label',
      {},
      'How it is paid',
      h(
        'select',
        { name: 'how' },
        h('option', { value: 'once' }, 'Once: an invoice'),
        h('option', { value: 'tag' }, 'By anybody, as often as they like: a price tag'),
        ...(shop.subscriptions
          ? [3600, 86400, 604800, 2592000].map((s) =>
              h('option', { value: String(s) }, `A subscription, paid ${every(s)}`),
            )
          : []),
      ),
    ),
    error,
    submit,
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const { how, ...data } = Object.fromEntries(new FormData(form));
    submit.disabled = true;
    try {
      await api('POST', '/api/links', {
        ...data,
        reusable: how === 'tag' ? 'true' : 'false',
        ...(/^\d+$/.test(how) && { every: how }),
      });
      form.reset();
      document.activeElement?.blur();
      await load();
    } catch (e) {
      error.textContent = e.message;
    } finally {
      submit.disabled = false;
    }
  });
  return form;
}

function linkItem(link) {
  const counted = link.received.filter((r) => r.counts).length;
  const subscribed = link.subscribers.filter((s) => s.status === 'active').length;
  const state = link.closed
    ? h('span', { class: 'pill' }, 'Closed')
    : link.every
      ? h('span', { class: 'pill' }, subscribed ? `${subscribed} subscribed` : 'Open')
      : link.paid
        ? h('span', { class: 'pill credit' }, 'Paid')
        : link.reusable
          ? h('span', { class: 'pill' }, counted ? `Paid ${counted}×` : 'Open')
          : h('span', { class: 'pill pending' }, 'Waiting');
  return h(
    'li',
    { class: 'card' },
    h(
      'div',
      { class: 'row' },
      h('strong', { class: 'grow' }, link.title),
      h(
        'span',
        { class: 'mono amount' },
        `${link.amount} ${link.code}${link.every ? ` ${every(link.every)}` : ''}`,
      ),
      state,
    ),
    h(
      'div',
      { class: 'row' },
      h('a', { href: link.url, target: '_blank', rel: 'noreferrer', class: 'mono grow' }, link.url),
      copyButton(link.url, 'Copy link'),
      link.closed
        ? null
        : h(
            'button',
            {
              type: 'button',
              class: 'quiet',
              onclick: async () => {
                await api('POST', '/api/links/close', { slug: link.slug }).catch(() => {});
                load();
              },
            },
            'Close',
          ),
    ),
    link.every
      ? h(
          'p',
          { class: 'muted small' },
          'Paid to ',
          h('span', { class: 'mono' }, shop.account.address),
          ', by each subscriber’s allowance',
        )
      : h('p', { class: 'muted small' }, 'Paid at ', h('span', { class: 'mono' }, link.payTo)),
    link.subscribers.length ? subscribersTable(link) : null,
    link.received.length
      ? h(
          'table',
          { class: 'received' },
          ...link.received.map((r) =>
            h(
              'tr',
              {},
              h('td', {}, when(r.at)),
              h('td', { class: 'mono amount' }, `+${r.amount} ${r.code}`),
              h('td', {}, r.counts ? '' : h('span', { class: 'pill pending' }, 'not the price')),
              h('td', {}, txLink(shop.explorerUrl, r.txHash)),
            ),
          ),
        )
      : null,
  );
}

const STATUS = {
  waiting: 'not allowed yet',
  active: 'subscribed',
  stopped: 'stopped',
  ended: 'ended',
  declined: 'declined',
  failed: 'failed',
  expired: 'never allowed',
};

/** Who subscribed, and how their payments go. */
function subscribersTable(link) {
  return h(
    'table',
    { class: 'received' },
    ...link.subscribers.map((s) =>
      h(
        'tr',
        {},
        h('td', { class: 'mono' }, s.address ? short(s.address) : '…'),
        h(
          'td',
          {},
          h('span', { class: s.status === 'active' ? 'pill credit' : 'pill' }, STATUS[s.status]),
        ),
        h(
          'td',
          {},
          `${s.paid} paid`,
          s.nextAt ? `, next ${when(s.nextAt)}` : '',
          s.lastError ? h('span', { class: 'muted' }, ` (last try: ${s.lastError})`) : '',
        ),
        h(
          'td',
          {},
          s.status === 'active'
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'quiet',
                  onclick: async () => {
                    await api('POST', '/api/subscribers/stop', { id: s.id }).catch(() => {});
                    load();
                  },
                },
                'Stop',
              )
            : '',
        ),
      ),
    ),
  );
}

load();
