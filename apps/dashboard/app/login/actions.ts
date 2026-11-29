'use server';

import { MuxLedgerError } from '@muxledger/sdk';
import { redirect } from 'next/navigation';
import { type ActionState, client } from '@/lib/api';
import { endSession, startSession } from '@/lib/session';

export async function signIn(_: ActionState, form: FormData): Promise<ActionState> {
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
