'use client';

import { type ReactNode, useEffect, useState } from 'react';
import { checkMadeAccount } from './actions';

/**
 * Where this tab keeps the passkey that it made for an account, to check the account once it is
 * made: its public key and its ID, nothing secret.
 */
export const madeKey = (token: string) => `muxledger-new-passkey:${token}`;

type State =
  | { kind: 'checking' | 'none' | 'ok' }
  | { kind: 'unavailable' | 'bad'; message: string };

/**
 * After a set-up with a passkey: the page reads the new account on Stellar and says whether it is
 * the customer's alone, and only then shows `children` (what to do next with it). Only in the tab
 * that made the passkey: anywhere else, the page does not know which passkey it should be.
 */
export function AccountCheck({ token, children }: { token: string; children: ReactNode }) {
  const [state, setState] = useState<State>({ kind: 'checking' });
  useEffect(() => {
    let made: { credential_id?: string; public_key?: string } | null = null;
    try {
      made = JSON.parse(sessionStorage.getItem(madeKey(token)) ?? 'null');
    } catch {
      made = null;
    }
    if (!made?.credential_id || !made.public_key) {
      setState({ kind: 'none' });
      return;
    }
    let live = true;
    checkMadeAccount(
      token,
      { credential_id: made.credential_id, public_key: made.public_key },
      window.location.hostname,
    ).then((result) => {
      if (!live) return;
      if (result.ok) setState({ kind: 'ok' });
      else {
        setState({
          kind: result.code === 'unavailable' ? 'unavailable' : 'bad',
          message: result.error,
        });
      }
    });
    return () => {
      live = false;
    };
  }, [token]);

  switch (state.kind) {
    case 'none':
      return children;
    case 'checking':
      return <p className="text-sm text-soft">Checking your account on Stellar…</p>;
    case 'ok':
      return (
        <>
          <p className="text-good">
            Checked on Stellar: only your passkey can move what is in this account.
          </p>
          {children}
        </>
      );
    case 'unavailable':
      return (
        <>
          <p className="text-sm text-soft">{state.message}</p>
          {children}
        </>
      );
    case 'bad':
      // Nothing more to do with it: no backup device for an account that is not theirs.
      return (
        <p role="alert" className="font-semibold text-bad">
          {state.message}
        </p>
      );
  }
}
