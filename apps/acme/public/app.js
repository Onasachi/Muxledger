import { qr } from './qr.js';

const $ = (id) => document.getElementById(id);
const dialog = $('dialog');

/** An element. Whatever is text stays text. */
function h(tag, attributes = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (name.startsWith('on')) element.addEventListener(name.slice(2), value);
    else if (value === true) element.setAttribute(name, '');
    else if (value !== false && value !== null && value !== undefined) {
      element.setAttribute(name, value);
    }
  }
  element.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return element;
}

class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function ask(method, path, body) {
  let response;
  try {
    response = await fetch(path, {
      method,
      ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch {
    throw new Problem(0, 'Acme cannot be reached. Are you online?');
  }
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new Problem(response.status, answer.error ?? 'That did not work.');
  return answer;
}

// ---------------------------------------------------------------- signing in

let options = { invite: false, gift: false };

function signPage(mode = 'signup') {
  const isNew = mode === 'signup';
  const tab = (name, text) =>
    h('button', { 'aria-pressed': String(mode === name), onclick: () => signPage(name) }, text);
  const form = h(
    'form',
    {},
    h(
      'label',
      {},
      'Name',
      h('input', {
        name: 'name',
        required: true,
        minlength: 3,
        maxlength: 20,
        autocomplete: 'username',
        autocapitalize: 'none',
        spellcheck: 'false',
      }),
      isNew &&
        h('small', { class: 'field-note' }, 'Made up, for this demo. Others send you money by it.'),
    ),
    h(
      'label',
      {},
      'Password',
      h('input', {
        name: 'password',
        type: 'password',
        required: true,
        minlength: isNew ? 8 : 1,
        maxlength: 200,
        autocomplete: isNew ? 'new-password' : 'current-password',
      }),
      isNew &&
        h(
          'small',
          { class: 'field-note' },
          '8 characters or more. Not one that you use elsewhere.',
        ),
    ),
    isNew &&
      options.invite &&
      h(
        'label',
        {},
        'Invitation code',
        h('input', { name: 'invite', required: true, autocomplete: 'off' }),
      ),
    h('p', { class: 'error', role: 'alert' }),
    h('button', { class: 'primary' }, isNew ? 'Open an account' : 'Sign in'),
  );
  submitting(form, async (fields) => {
    await ask('POST', isNew ? '/api/signup' : '/api/signin', fields);
    await begin();
  });
  $('app').replaceChildren(
    h('div', { class: 'tabs' }, tab('signup', 'New here'), tab('signin', 'I have an account')),
    h(
      'p',
      { class: 'intro' },
      isNew
        ? 'Sign up, then make an account of your own on Stellar, that only you control. Receive test money, and send it: Acme asks, you approve.'
        : 'Welcome back.',
    ),
    form,
  );
}

/** Shows what is wrong in the form, and lets nobody click twice. */
function submitting(form, send) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const problem = form.querySelector('.error');
    const buttons = [...form.querySelectorAll('button')];
    problem.textContent = '';
    for (const button of buttons) button.disabled = true;
    try {
      await send(Object.fromEntries(new FormData(form)));
    } catch (error) {
      problem.textContent = error instanceof Problem ? error.message : 'Something went wrong.';
      if (!(error instanceof Problem)) console.error(error);
    } finally {
      for (const button of buttons) button.disabled = false;
    }
  });
}

// ---------------------------------------------------------------- at home

let me = null;
let poll = 0;

const MARKS = { deposit: '↓', sent: '↑', received: '←', gift: '★' };
const short = (address) => `${address.slice(0, 4)}…${address.slice(-4)}`;
const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

async function load() {
  try {
    me = await ask('GET', '/api/me');
  } catch (error) {
    if (error instanceof Problem && error.status === 401) {
      end();
      return;
    }
    if (!me) $('app').replaceChildren(h('p', { class: 'error' }, error.message));
    return;
  }
  home();
  clearTimeout(poll);
  if (me.activity.some((a) => a.status === 'under way')) poll = setTimeout(load, 2_500);
}

function home() {
  const top = h(
    'div',
    { class: 'row' },
    h('p', { class: 'hello grow' }, `Hello, ${me.name}`),
    h('button', { class: 'quiet', onclick: signOut }, 'Sign out'),
  );
  if (me.account.status !== 'ready') {
    $('app').replaceChildren(
      top,
      h(
        'div',
        { class: 'setup' },
        h('h3', {}, 'Make your account'),
        h(
          'p',
          {},
          'Acme keeps no money for you. Your money is in an account of your own on Stellar, that only you control: Acme can ask you for a payment, and you approve it, or not.',
        ),
        h('a', { class: 'button primary', href: me.account.setUp }, 'Make my account'),
        h(
          'p',
          { class: 'hint' },
          'On MuxLedger’s signing page: with a passkey (your face, fingerprint or PIN), or your Stellar wallet. Then it sends you back here.',
        ),
      ),
    );
    return;
  }
  $('app').replaceChildren(
    top,
    h(
      'p',
      { class: 'account-line' },
      me.account.kind === 'passkey'
        ? 'Your account, which only your passkey signs for. Your address: '
        : 'Your account is your wallet’s own. Your address: ',
      h('code', {}, short(me.account.depositAddress ?? me.account.address)),
    ),
    h(
      'dl',
      { class: 'balances' },
      me.balances.map((b) =>
        h(
          'div',
          { class: 'balance' },
          h('dt', {}, b.code),
          h('dd', {}, b.balance),
          b.trustline === false &&
            h('small', { class: 'balance-note' }, 'your wallet does not take it yet'),
        ),
      ),
    ),
    h(
      'div',
      { class: 'actions' },
      h('button', { onclick: depositDialog }, 'Deposit'),
      h('button', { onclick: sendDialog }, 'Send'),
    ),
    ...(me.gift ? [giftBox()] : []),
    h('h3', {}, 'Activity'),
    me.activity.length > 0
      ? h('ul', { class: 'activity' }, me.activity.map(activityRow))
      : h('p', { class: 'empty' }, 'Nothing yet. Deposit something, or take the test money.'),
  );
}

function giftBox() {
  const problem = h('p', { class: 'error', role: 'alert' });
  const button = h(
    'button',
    {
      class: 'link',
      onclick: async () => {
        button.disabled = true;
        button.textContent = 'Sending it on Stellar…';
        try {
          await ask('POST', '/api/gift', {});
          await load();
        } catch (error) {
          problem.textContent = error.message;
          button.textContent = `Take ${me.gift}`;
        }
        button.disabled = false;
      },
    },
    `Take ${me.gift}`,
  );
  return h('div', { class: 'gift' }, 'No test money at hand? ', button, problem);
}

function activityRow(a) {
  const into = !a.amount.startsWith('-');
  return h(
    'li',
    { class: a.status === 'failed' ? 'act failed' : 'act' },
    h('span', { class: 'mark', 'aria-hidden': 'true' }, MARKS[a.kind]),
    h(
      'div',
      { class: 'what' },
      h('span', {}, a.title),
      a.note && h('p', { class: 'note' }, a.note),
      a.approve && h('a', { class: 'button small', href: a.approve }, 'Approve or decline'),
      h(
        'p',
        {},
        time.format(new Date(a.at)),
        a.txHash && me.explorerUrl && ' · ',
        a.txHash &&
          me.explorerUrl &&
          h(
            'a',
            { href: me.explorerUrl + a.txHash, target: '_blank', rel: 'noopener noreferrer' },
            'on the chain',
          ),
      ),
    ),
    h(
      'div',
      { class: `much${into && a.status === 'done' ? ' in' : ''}` },
      h('b', { class: 'amount' }, `${into ? '+' : ''}${a.amount} ${a.asset}`),
      a.status === 'under way' && h('small', { class: 'much-note' }, 'on its way'),
      a.status === 'waiting' && h('small', { class: 'much-note' }, 'waits for you'),
    ),
  );
}

async function signOut() {
  await ask('POST', '/api/signout', {}).catch(() => {});
  end();
}

// ---------------------------------------------------------------- dialogs

function open(title, ...content) {
  dialog.replaceChildren(
    h('h2', { id: 'dialog-title' }, title),
    ...content,
    h('button', { class: 'quiet', onclick: () => dialog.close() }, 'Close'),
  );
  if (!dialog.open) dialog.showModal();
}

function depositDialog() {
  // Their account, with their number at Acme: what is paid there arrives in their account.
  const address = me.account.depositAddress ?? me.account.address;
  const code = qr(address);
  const path = code
    .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : '')))
    .join('');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `-2 -2 ${code.length + 4} ${code.length + 4}`);
  svg.setAttribute('class', 'qr');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Your account’s address as a QR code');
  const drawing = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  drawing.setAttribute('d', path);
  drawing.setAttribute('fill', '#000');
  svg.append(drawing);
  const copy = h(
    'button',
    {
      onclick: async () => {
        await navigator.clipboard.writeText(address).catch(() => {});
        copy.textContent = 'Copied';
      },
    },
    'Copy the address',
  );
  open(
    'Deposit',
    h(
      'div',
      { class: 'stack' },
      svg,
      h('p', { class: 'address' }, address),
      copy,
      h(
        'p',
        { class: 'hint' },
        `Send ${me.balances.map((b) => b.code).join(' or ')} on Testnet to this address. It is your account, with your number at Acme: no memo, and nobody else can move what arrives. `,
        address.startsWith('W') ? 'Wallets that know Protocol 30 can pay a W… address. ' : '',
        h('span', { class: 'quiet-line' }, `The account itself: ${me.account.address}`),
      ),
    ),
  );
}

const assetField = () =>
  h(
    'select',
    { name: 'asset', 'aria-label': 'Asset' },
    me.balances.map((b) => h('option', { value: b.asset }, b.code)),
  );

const amountField = () =>
  h('input', {
    name: 'amount',
    required: true,
    inputmode: 'decimal',
    autocomplete: 'off',
    placeholder: '0.00',
    'aria-label': 'Amount',
  });

function sendDialog() {
  // One for this form: the same click asks for one payment, however often it arrives.
  const requestId = crypto.randomUUID();
  const to = h('input', {
    name: 'to',
    required: true,
    autocomplete: 'off',
    autocapitalize: 'none',
    spellcheck: 'false',
    placeholder: 'a name here, or an address: W…, M…, C… or G…',
  });
  const form = h(
    'form',
    {},
    h('label', {}, 'To whom', to),
    me.sampleDestination &&
      h(
        'button',
        {
          type: 'button',
          class: 'link',
          onclick: () => {
            to.value = me.sampleDestination;
          },
        },
        'I have nobody: send it back to Acme',
      ),
    h('div', { class: 'two' }, amountField(), assetField()),
    h(
      'p',
      { class: 'hint' },
      'Next, you approve it on MuxLedger’s signing page, with your passkey or your wallet. Nothing leaves your account without you.',
    ),
    h('p', { class: 'error', role: 'alert' }),
    h('button', { class: 'primary' }, 'Continue to approve'),
  );
  submitting(form, async (fields) => {
    const { approve } = await ask('POST', '/api/send', { ...fields, requestId });
    if (approve) {
      window.location.assign(approve);
      return;
    }
    dialog.close();
    await load();
  });
  open('Send', form);
}

// ---------------------------------------------------------------- behind the scenes

let lines = [];
let stream = null;

function panel() {
  const all = $('reads').checked;
  const shown = lines.filter((l) => all || l.kind !== 'call' || !l.title.startsWith('GET '));
  $('lines').replaceChildren(
    ...(shown.length > 0
      ? shown.toReversed().map(lineRow)
      : [
          h(
            'li',
            { class: 'wait' },
            me
              ? 'Nothing has been asked of MuxLedger yet. Do something in the app.'
              : 'Sign up: the first thing you see here is how Acme asks MuxLedger for an account of your own.',
          ),
        ]),
  );
}

const opened = new Set();

function lineRow(line) {
  const hook = line.kind === 'webhook';
  const chain = line.kind === 'chain';
  const refused = line.status === null ? !hook : line.status >= 400;
  const part = (title, value) =>
    value === null || value === undefined
      ? null
      : h('pre', {}, h('strong', {}, `${title}\n`), JSON.stringify(value, null, 2));
  const details = h(
    'details',
    {
      open: opened.has(line.id),
      ontoggle: () => (details.open ? opened.add(line.id) : opened.delete(line.id)),
    },
    h(
      'summary',
      {},
      h(
        'span',
        { class: 'dir' },
        hook ? 'MuxLedger → Acme' : chain ? 'Acme → Stellar' : 'Acme → MuxLedger',
      ),
      h('span', { class: 'name' }, hook ? `webhook ${line.title}` : line.title),
      h(
        'span',
        { class: `meta${refused ? ' refused' : ''}` },
        hook
          ? 'signature checked'
          : chain
            ? `${line.status === null ? 'failed' : 'landed'} · ${line.ms} ms`
            : `${line.status ?? 'no answer'} · ${line.ms} ms`,
      ),
    ),
    part('asked', line.request),
    part(hook ? 'told' : 'answered', line.response),
  );
  return h('li', { class: line.kind }, details);
}

function listen() {
  stream?.close();
  stream = new EventSource('/api/events');
  stream.addEventListener('lines', (event) => {
    lines = JSON.parse(event.data);
    panel();
  });
  stream.addEventListener('line', (event) => {
    lines = [...lines, JSON.parse(event.data)].slice(-80);
    panel();
  });
  let soon = 0;
  stream.addEventListener('changed', () => {
    clearTimeout(soon);
    soon = setTimeout(load, 200);
  });
}

// ---------------------------------------------------------------- beginning and end

/** Whether somebody has signed in with this browser before. */
function knownHere() {
  try {
    return localStorage.getItem('known') === 'yes';
  } catch {
    return false;
  }
}

async function begin() {
  try {
    localStorage.setItem('known', 'yes');
  } catch {
    // Then not.
  }
  listen();
  await load();
  panel();
}

function end() {
  stream?.close();
  clearTimeout(poll);
  me = null;
  lines = [];
  if (dialog.open) dialog.close();
  signPage(knownHere() ? 'signin' : 'signup');
  panel();
}

// In case a webhook does not come, or there are none.
setInterval(() => {
  if (me && document.visibilityState === 'visible' && !dialog.open) load();
}, 20_000);

$('reads').addEventListener('change', panel);
panel();
options = await ask('GET', '/api/start').catch(() => options);
await load();
if (me) await begin();
