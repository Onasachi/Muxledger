// What both pages need: making elements, talking to the server, and a few words.

import { qr } from './qr.js';

/**
 * An element, with attributes (`on...` are listeners) and children (text or elements).
 * @param {string} tag @param {Record<string, unknown>} [attributes] @param {...(Node|string|null|false)} children
 */
export function h(tag, attributes = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === null || value === undefined || value === false) continue;
    if (name.startsWith('on')) element.addEventListener(name.slice(2), /** @type {any} */ (value));
    else if (name === 'class') element.className = String(value);
    else element.setAttribute(name, value === true ? '' : String(value));
  }
  for (const child of children) if (child !== null && child !== false) element.append(child);
  return element;
}

/** Calls this app's server. Throws its words when it refuses. */
export async function api(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(answer.error ?? 'Something went wrong. Please try again.');
    error.status = response.status;
    throw error;
  }
  return answer;
}

/** `GABC…WXYZ`. */
export const short = (address) => `${address.slice(0, 4)}…${address.slice(-4)}`;

/** `12 Dec, 14:05`. */
export const when = (iso) =>
  new Date(iso).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

/** A link to the transaction, or its short hash. */
export function txLink(explorerUrl, hash) {
  const text = `${hash.slice(0, 8)}…`;
  return explorerUrl
    ? h(
        'a',
        { href: `${explorerUrl}${hash}`, target: '_blank', rel: 'noreferrer', class: 'mono' },
        text,
      )
    : h('span', { class: 'mono' }, text);
}

/** A button that copies `text`, and says so. */
export function copyButton(text, label = 'Copy') {
  const button = h(
    'button',
    {
      type: 'button',
      class: 'quiet',
      onclick: async () => {
        await navigator.clipboard.writeText(text).catch(() => {});
        button.textContent = 'Copied';
        setTimeout(() => {
          button.textContent = label;
        }, 1_500);
      },
    },
    label,
  );
  return button;
}

/** `text` as a QR code, drawn in SVG. */
export function qrCode(text, label) {
  const code = qr(text);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `-2 -2 ${code.length + 4} ${code.length + 4}`);
  svg.setAttribute('class', 'qr');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute(
    'd',
    code.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : ''))).join(''),
  );
  svg.append(path);
  return svg;
}

/** A UUID for one click: the server makes one payment of it, however often it arrives. */
export const requestId = () => crypto.randomUUID();

/** How often a subscription is paid, in words: "every 30 days". */
export function every(seconds) {
  const words = {
    3600: 'every hour',
    86400: 'every day',
    604800: 'every week',
    2592000: 'every 30 days',
  };
  return words[seconds] ?? `every ${Math.round(seconds / 3600)} hours`;
}
