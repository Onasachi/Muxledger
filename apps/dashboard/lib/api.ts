import 'server-only';
import { type Customer, MuxLedger, MuxLedgerError } from '@muxledger/sdk';
import { redirect, unstable_rethrow } from 'next/navigation';
import { cache } from 'react';
import { currentSession } from './session';
import { keySignInAllowed } from './sign-in';

export function apiUrl(): string {
  const url = process.env['MUXLEDGER_API_URL'];
  if (!url) throw new Error('MUXLEDGER_API_URL must be set');
  return url;
}

export function client(apiKey: string): MuxLedger {
  return new MuxLedger({ baseUrl: apiUrl(), apiKey, maxRetries: 1, timeoutMs: 10_000 });
}

/** The API as the signed-in user. Redirects to the sign-in page if there is none. */
export const api = cache(async (): Promise<MuxLedger> => {
  const session = await currentSession();
  // A key that a developer was given for one of their businesses, or one that signed in itself,
  // where keys may.
  if (session?.apiKey && (session.developer || (await keySignInAllowed()))) {
    return client(session.apiKey);
  }
  // Whoever signed in with a wallet picks one of their businesses first.
  redirect(session?.developer ? '/businesses' : '/login');
});

/** Tenant status; also the check that the session's key still works. */
export const status = cache(async () => {
  const mux = await api();
  try {
    return await mux.status();
  } catch (error) {
    if (error instanceof MuxLedgerError && error.status === 401) redirect('/login');
    throw error;
  }
});

export const assets = cache(async () => (await api()).assets.list());

/**
 * For the pages of a pooled account. A business without one, made since they were retired, has
 * none of what they show: it goes to its overview instead.
 */
export async function pooledOnly(): Promise<void> {
  const { tenant } = await status();
  if (!tenant.account) redirect('/');
}

/** Decimals per asset code and contract, for formatting. */
export async function decimals(): Promise<(contract: string) => number> {
  const list = await assets();
  return (contract) => list.find((a) => a.asset_contract === contract)?.decimals ?? 0;
}

export interface ActionState {
  ok?: string;
  error?: string;
}

/** What a form shows once, and never again: a new API key, a new webhook secret. */
export interface SecretState extends ActionState {
  secret?: string;
}

/** A link to the signing page, for a customer: in the answer that made it, and nowhere else. */
export interface LinkState extends ActionState {
  link?: string;
}

export interface AssignState extends ActionState {
  /** What was typed, and who that is. */
  asked?: string;
  match?: Pick<Customer, 'customer_id' | 'external_ref' | 'address_w' | 'status'>;
}

/** A refusal with a message for the person at the screen. */
export class ActionError extends Error {}

/** Turns a mutation into something a form can show. */
export async function attempt(
  form: FormData,
  run: (mux: MuxLedger) => Promise<string>,
): Promise<ActionState> {
  const mux = await api();
  try {
    const { tenant } = await status();
    if (form.get('tenant') !== tenant.tenant_id) {
      return { error: `You are signed in to ${tenant.name} now. Reload this page first.` };
    }
    return { ok: await run(mux) };
  } catch (error) {
    unstable_rethrow(error); // a redirect is thrown, too
    if (error instanceof MuxLedgerError) {
      if (error.status === 401) redirect('/login');
      return { error: error.message };
    }
    if (error instanceof ActionError) return { error: error.message };
    return { error: 'MuxLedger did not answer. It is safe to try again.' };
  }
}
