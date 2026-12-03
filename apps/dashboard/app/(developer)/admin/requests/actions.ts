'use server';

import { headers } from 'next/headers';
import { unstable_rethrow } from 'next/navigation';
import type { ApproveState } from '@/components/request-actions';
import type { ActionState } from '@/lib/api';
import { formatTime } from '@/lib/format';
import { asDeveloper, OnboardingError } from '@/lib/onboarding';

function problem(error: unknown): string {
  unstable_rethrow(error);
  if (error instanceof OnboardingError && error.status < 500) {
    return `${error.message.charAt(0).toUpperCase()}${error.message.slice(1)}.`;
  }
  return 'That did not work. It is safe to try again.';
}

/** Where the person who asked signs in: this dashboard, by the name it was opened with. */
async function signInUrl(): Promise<string> {
  const all = await headers();
  const host = all.get('x-forwarded-host') ?? all.get('host') ?? '';
  const proto = all.get('x-forwarded-proto') ?? (host.startsWith('localhost') ? 'http' : 'https');
  return `${proto}://${host}/login`;
}

export async function approveRequest(_: ApproveState, form: FormData): Promise<ApproveState> {
  const developer = await asDeveloper();
  try {
    const decided = await developer.decideRequest(String(form.get('request') ?? ''), true);
    if (!decided.code) return { error: 'No code came back. Look at the request again.' };
    const until = formatTime(decided.code_expires_at ?? '').slice(0, 10);
    const body = [
      `Hello ${decided.name},`,
      '',
      'Here is your invitation code for MuxLedger on Testnet:',
      '',
      decided.code,
      '',
      `Sign in at ${await signInUrl()} with your Stellar wallet (Varial, called Freighter until ` +
        `October 2026), and type the code the first time. It works once, until ${until}.`,
      '',
      'MuxLedger',
    ].join('\n');
    const to = encodeURIComponent(decided.email).replace('%40', '@');
    const subject = encodeURIComponent('Your MuxLedger invitation code');
    return {
      code: decided.code,
      mailto: `mailto:${to}?subject=${subject}&body=${encodeURIComponent(body)}`,
      expires: until,
    };
  } catch (error) {
    return { error: problem(error) };
  }
}

export async function declineRequest(_: ActionState, form: FormData): Promise<ActionState> {
  const developer = await asDeveloper();
  try {
    await developer.decideRequest(String(form.get('request') ?? ''), false);
    // (The page is not loaded again: a code that another row shows would go with it.)
    return { ok: 'Declined.' };
  } catch (error) {
    return { error: problem(error) };
  }
}
