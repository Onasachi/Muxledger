import 'server-only';
import { headers } from 'next/headers';

/**
 * Whether an API key signs in here. `DASHBOARD_KEY_SIGN_IN`:
 *
 * - `on` (the default): anywhere.
 * - `localhost`: only where the dashboard is opened as localhost, through an SSH tunnel; whoever
 *   comes through the public name signs in with a wallet. (A proxy that routes only that name
 *   cannot bring anybody here as localhost. If it could, they would still need an API key.)
 * - `off`, or anything else: nowhere.
 */
export async function keySignInAllowed(): Promise<boolean> {
  // (Empty is unset, as for every other setting.)
  const mode = process.env['DASHBOARD_KEY_SIGN_IN']?.trim() || 'on';
  if (mode === 'on') return true;
  if (mode !== 'localhost') return false;
  const host = (await headers()).get('host') ?? '';
  const name = host
    .replace(/:\d+$/, '')
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  return name === 'localhost' || name === '127.0.0.1' || name === '::1';
}
