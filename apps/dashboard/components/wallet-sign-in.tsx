'use client';

import { isConnected, requestAccess, signMessage } from '@stellar/freighter-api';
import { useState, useTransition } from 'react';

/** The 64 bytes of a signature, as base64, whichever way the wallet hands them over. */
function base64(signed: string | Uint8Array): string {
  if (typeof signed === 'string') return signed;
  let text = '';
  for (const byte of signed) text += String.fromCharCode(byte);
  return btoa(text);
}

/**
 * Sign-in with Varial (called Freighter until October 2026; the library keeps the old name): the
 * wallet signs a message that says so, and nothing else. No transaction, no fee, and the key never
 * leaves the wallet.
 */
export function WalletSignIn({
  challenge,
  signIn,
}: {
  challenge: (address: string) => Promise<{ nonce: string; message: string } | { error: string }>;
  signIn: (input: { nonce: string; signature: string; invitation: string }) => Promise<{
    error: string;
  }>;
}) {
  const [invitation, setInvitation] = useState('');
  const [error, setError] = useState('');
  const [pending, start] = useTransition();

  const run = async (): Promise<string> => {
    const wallet = await isConnected();
    if (wallet.error || !wallet.isConnected) {
      return 'No Varial (Freighter) wallet was found in this browser. Add it, then try again.';
    }
    const access = await requestAccess();
    if (access.error || !access.address) return 'The wallet did not share an account.';
    const asked = await challenge(access.address);
    if ('error' in asked) return asked.error;
    const signed = await signMessage(asked.message, { address: access.address });
    if (signed.error || !signed.signedMessage)
      return 'The wallet did not sign. You are not signed in.';
    if (signed.signerAddress && signed.signerAddress !== access.address) {
      return 'The wallet signed with another account. Choose one account, and sign in again.';
    }
    const done = await signIn({
      nonce: asked.nonce,
      signature: base64(signed.signedMessage),
      invitation,
    });
    return done.error;
  };

  return (
    <div className="grid gap-3">
      <label className="grid gap-1.5 text-sm font-medium" htmlFor="invitation">
        Invitation code <span className="font-normal text-soft">(the first time only)</span>
        <input
          id="invitation"
          name="invitation"
          autoComplete="off"
          spellCheck={false}
          value={invitation}
          onChange={(event) => setInvitation(event.target.value)}
          placeholder="MUX-XXXX-XXXX-XXXX-XXXX"
          className="input font-mono"
        />
      </label>
      <button
        type="button"
        className="button"
        disabled={pending}
        onClick={() =>
          start(async () => {
            setError('');
            const problem = await run().catch(() => 'Something went wrong. Try again.');
            if (problem) setError(problem);
          })
        }
      >
        {pending ? 'Waiting for the wallet…' : 'Sign in with Varial (Freighter)'}
      </button>
      <p aria-live="polite" className="text-sm empty:hidden">
        {error && <span className="text-bad">{error}</span>}
      </p>
    </div>
  );
}
