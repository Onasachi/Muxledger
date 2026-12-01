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
        ? 'Open an account and get a deposit address of your own on Stellar. Receive, send and withdraw test money.'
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

const MARKS = { deposit: '↓', payout: '↑', sent: '→', received: '←', gift: '★', other: '·' };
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
  $('app').replaceChildren(
    h(
      'div',
      { class: 'row' },
      h('p', { class: 'hello grow' }, `Hello, ${me.name}`),
      h('button', { class: 'quiet', onclick: signOut }, 'Sign out'),
    ),
    h(
      'dl',
      { class: 'balances' },
      me.balances.map((b) =>
        h(
          'div',
          { class: 'balance' },
          h('dt', {}, b.asset),
          h('dd', {}, b.available),
          b.held !== '0.00' &&
            h('small', { class: 'balance-note' }, `and ${b.held} on its way out`),
        ),
      ),
    ),
    h(
      'div',
      { class: 'actions' },
      h('button', { onclick: depositDialog }, 'Deposit'),
      h('button', { onclick: sendDialog }, 'Send'),
      h('button', { onclick: withdrawDialog }, 'Withdraw'),
    ),
    ...(me.gift.length > 0 ? [giftBox()] : []),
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
        try {
          await ask('POST', '/api/gift', {});
          await load();
        } catch (error) {
          problem.textContent = error.message;
        }
        button.disabled = false;
      },
    },
    `Take ${me.gift.join(' and ')}`,
  );
  return h('div', { class: 'gift' }, 'No test wallet at hand? ', button, problem);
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
      a.fee && h('small', { class: 'much-note' }, `fee ${a.fee}`),
      a.status === 'under way' && h('small', { class: 'much-note' }, 'on its way'),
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
  const code = qr(me.address);
  const path = code
    .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : '')))
    .join('');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `-2 -2 ${code.length + 4} ${code.length + 4}`);
  svg.setAttribute('class', 'qr');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Your deposit address as a QR code');
  const drawing = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  drawing.setAttribute('d', path);
  drawing.setAttribute('fill', '#000');
  svg.append(drawing);
  const copy = h(
    'button',
    {
      onclick: async () => {
        await navigator.clipboard.writeText(me.address).catch(() => {});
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
      h('p', { class: 'address' }, me.address),
      copy,
      h(
        'p',
        { class: 'hint' },
        `Send ${me.balances.map((b) => b.asset).join(' or ')} on Testnet to this address, from Varial (Freighter) for instance. `,
        'It is yours alone, so no memo is needed. It arrives within seconds.',
      ),
      me.payUrl &&
        h(
          'a',
          { class: 'button', href: me.payUrl, target: '_blank', rel: 'noopener noreferrer' },
          'Pay with the wallet in this browser',
        ),
    ),
  );
}

const assetField = () =>
  h(
    'select',
    { name: 'asset', 'aria-label': 'Asset' },
    me.balances.map((b) => h('option', { value: b.asset }, b.asset)),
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
  // One for this form: the same click cannot pay twice, however often it arrives.
  const requestId = crypto.randomUUID();
  const form = h(
    'form',
    {},
    h(
      'label',
      {},
      'To whom',
      h('input', {
        name: 'to',
        required: true,
        autocomplete: 'off',
        autocapitalize: 'none',
        spellcheck: 'false',
        placeholder: 'the name of another user',
      }),
    ),
    h('div', { class: 'two' }, amountField(), assetField()),
    h('label', {}, 'Note', h('input', { name: 'note', maxlength: 64, autocomplete: 'off' })),
    h('p', { class: 'hint' }, 'At once, for free, and not on the chain.'),
    h('p', { class: 'error', role: 'alert' }),
    h('button', { class: 'primary' }, 'Send'),
  );
  submitting(form, async (fields) => {
    await ask('POST', '/api/send', { ...fields, requestId });
    dialog.close();
    await load();
  });
  open('Send', form);
}

function withdrawDialog() {
  const requestId = crypto.randomUUID();
  const destination = h('input', {
    name: 'destination',
    required: true,
    autocomplete: 'off',
    autocapitalize: 'none',
    spellcheck: 'false',
    placeholder: 'G…',
  });
  const form = h(
    'form',
    {},
    h('div', { class: 'two' }, amountField(), assetField()),
    h('label', {}, 'To which address on Stellar Testnet', destination),
    me.sampleDestination &&
      h(
        'button',
        {
          type: 'button',
          class: 'link',
          onclick: () => {
            destination.value = me.sampleDestination;
          },
        },
        'I have none: use one of Acme’s',
      ),
    h(
      'label',
      {},
      'Your password',
      h('input', {
        name: 'password',
        type: 'password',
        required: true,
        autocomplete: 'current-password',
      }),
    ),
    me.fee !== '0.00' && h('p', { class: 'sum' }, `Acme's fee is ${me.fee}, if it succeeds.`),
    h(
      'p',
      { class: 'hint' },
      'Not to an exchange, unless it gave you an address that begins with M: a payout cannot carry a memo.',
    ),
    h('p', { class: 'error', role: 'alert' }),
    h('button', { class: 'primary' }, 'Withdraw'),
  );
  submitting(form, async (fields) => {
    await ask('POST', '/api/withdraw', { ...fields, requestId });
    dialog.close();
    await load();
  });
  open('Withdraw', form);
}

// ---------------------------------------------------------------- behind the scenes

let lines = [];
let stream = null;

function panel() {
  const all = $('reads').checked;
  const shown = lines.filter((l) => all || l.kind === 'webhook' || !l.title.startsWith('GET '));
  $('lines').replaceChildren(
    ...(shown.length > 0
      ? shown.toReversed().map(lineRow)
      : [
          h(
            'li',
            { class: 'wait' },
            me
              ? 'Nothing has been asked of MuxLedger yet. Do something in the app.'
              : 'Open an account: the first thing you see here is how Acme asks for your deposit address.',
          ),
        ]),
  );
}

const opened = new Set();

function lineRow(line) {
  const hook = line.kind === 'webhook';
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
      h('span', { class: 'dir' }, hook ? 'MuxLedger → Acme' : 'Acme → MuxLedger'),
      h('span', { class: 'name' }, hook ? `webhook ${line.title}` : line.title),
      h(
        'span',
        { class: `meta${refused ? ' refused' : ''}` },
        hook ? 'signature checked' : `${line.status ?? 'no answer'} · ${line.ms} ms`,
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
