'use server';

import { MuxLedgerError } from '@muxledger/sdk';
import { redirect } from 'next/navigation';
import { type ActionState, client } from '@/lib/api';
import * as onboarding from '@/lib/onboarding';
import { endSession, startDeveloperSession, startSession } from '@/lib/session';
import { keySignInAllowed } from '@/lib/sign-in';

export async function signIn(_: ActionState, form: FormData): Promise<ActionState> {
  if (!(await keySignInAllowed())) return { error: 'Here, you sign in with a wallet.' };
  const key = String(form.get('api_key') ?? '').trim();
  if (!/^mxl_[\w-]{20,100}$/.test(key)) return { error: 'That is not a MuxLedger API key.' };
  try {
    await client(key).status();
  } catch (error) {
    if (error instanceof MuxLedgerError) {
      return {
        error:
          error.status === 403
            ? 'This key cannot read. Use one with the read scope.'
            : 'This key is not valid.',
      };
    }
    return { error: 'MuxLedger cannot be reached. Try again in a moment.' };
  }
  await startSession(key);
  redirect('/');
}

export async function signOut(): Promise<void> {
  await endSession();
  redirect('/login');
}

/** What the wallet is asked to sign. */
export async function walletChallenge(
  address: string,
): Promise<{ nonce: string; message: string } | { error: string }> {
  if (!/^G[A-Z2-7]{55}$/.test(address)) return { error: 'That is not a Stellar account address.' };
  try {
    const { nonce, message } = await onboarding.challenge(address);
    return { nonce, message };
  } catch (error) {
    return { error: problem(error) };
  }
}

/** Signs in whoever signed. Newcomers bring an invitation. */
export async function walletSignIn(input: {
  nonce: string;
  signature: string;
  invitation: string;
}): Promise<{ error: string }> {
  try {
    const done = await onboarding.signIn({
      nonce: input.nonce,
      signature: input.signature,
      invitation: input.invitation.trim() || null,
    });
    await startDeveloperSession({
      session: done.session,
      address: done.developer.address,
      admin: done.admin,
      expiresAt: new Date(done.expires_at),
    });
  } catch (error) {
    return { error: problem(error) };
  }
  redirect('/businesses');
}

function problem(error: unknown): string {
  if (!(error instanceof onboarding.OnboardingError)) {
    return 'Sign-in with a wallet cannot be reached. Try again in a moment.';
  }
  switch (error.code) {
    case 'invitation_required':
      return 'This wallet is new here. Enter your invitation code, then sign again.';
    case 'invitation_invalid':
      return 'That invitation code is not valid, or it has been used up.';
    case 'unauthorized':
      return 'The signature did not match, or it took too long. Sign in again.';
    case 'rate_limited':
      return 'Too many tries. Wait a minute, then try again.';
    default:
      return error.status < 500 ? error.message : 'Something went wrong. Try again in a moment.';
  }
}
