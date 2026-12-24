'use client';

import { isConnected, requestAccess, signMessage, signTransaction } from '@stellar/freighter-api';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import type { ApprovalOptions, PasskeyOptions, RequestView } from '@/lib/sign';
import { madeKey } from './account-check';
import {
  askForBackup,
  beginApproval,
  beginPasskey,
  beginWallet,
  decline,
  finishApproval,
  finishPasskey,
  finishWallet,
  type Shown,
} from './actions';

// ---------------------------------------------------------------- passkeys, as browsers have them

function fromB64(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, '='));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function toB64(data: ArrayBuffer): string {
  let binary = '';
  for (const byte of new Uint8Array(data)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The 64 bytes of a wallet's signature, as base64, whichever way it hands them over. */
function base64(signed: string | Uint8Array): string {
  if (typeof signed === 'string') return signed;
  let text = '';
  for (const byte of signed) text += String.fromCharCode(byte);
  return btoa(text);
}

class Stop extends Error {}

/** What the browser says when the customer did not go through with it, in words. */
function passkeyProblem(error: unknown, making: boolean): string {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'InvalidStateError' && making) {
    return 'This device has a passkey for your account already. Use another device: your browser offers a phone, with a QR code, or a security key.';
  }
  if (name === 'NotAllowedError' || name === 'AbortError') {
    return 'You did not confirm, or it took too long. Nothing was signed.';
  }
  if (name === 'NotSupportedError' || !window.PublicKeyCredential) {
    return 'This browser cannot use passkeys. Open the link in an up-to-date browser, or use a wallet.';
  }
  return 'Your device did not make a passkey. Nothing was signed.';
}

async function makePasskey(o: PasskeyOptions) {
  if (!window.PublicKeyCredential) throw new Stop(passkeyProblem(null, true));
  let credential: PublicKeyCredential;
  try {
    credential = (await navigator.credentials.create({
      publicKey: {
        challenge: fromB64(o.challenge),
        rp: { id: o.rp.id, name: o.rp.name },
        user: { id: fromB64(o.user.id), name: o.user.name, displayName: o.user.display_name },
        // P-256, which accounts check on the network.
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        excludeCredentials: o.exclude.map((id) => ({ type: 'public-key', id: fromB64(id) })),
        attestation: 'none',
        timeout: 180_000,
      },
    })) as PublicKeyCredential;
  } catch (error) {
    throw new Stop(passkeyProblem(error, true));
  }
  const response = credential.response as AuthenticatorAttestationResponse;
  const publicKey = response.getPublicKey();
  if (!publicKey) {
    throw new Stop(
      'This passkey uses a kind of key that accounts cannot check. Use another device.',
    );
  }
  return {
    credential_id: toB64(credential.rawId),
    client_data_json: toB64(response.clientDataJSON),
    authenticator_data: toB64(response.getAuthenticatorData()),
    public_key: toB64(publicKey),
  };
}

async function signWithPasskey(o: Extract<ApprovalOptions, { method: 'passkey' }>) {
  if (!window.PublicKeyCredential) throw new Stop(passkeyProblem(null, false));
  let credential: PublicKeyCredential;
  try {
    credential = (await navigator.credentials.get({
      publicKey: {
        challenge: fromB64(o.challenge),
        rpId: o.rp_id,
        allowCredentials: o.allow.map((id) => ({ type: 'public-key', id: fromB64(id) })),
        userVerification: 'required',
        timeout: 180_000,
      },
    })) as PublicKeyCredential;
  } catch (error) {
    throw new Stop(passkeyProblem(error, false));
  }
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    credential_id: toB64(credential.rawId),
    client_data_json: toB64(response.clientDataJSON),
    authenticator_data: toB64(response.authenticatorData),
    signature: toB64(response.signature),
  };
}

/** Varial (called Freighter until October 2026): the account that it shares, or why not. */
async function connectWallet(): Promise<string> {
  const wallet = await isConnected();
  if (wallet.error || !wallet.isConnected) {
    throw new Stop(
      'No Varial (Freighter) wallet was found in this browser. Add it, then try again.',
    );
  }
  const access = await requestAccess();
  if (access.error || !access.address) throw new Stop('The wallet did not share an account.');
  return access.address;
}

/** What this page shows: what the customer may be asked to sign, and no more. */
function shownOf(view: RequestView): Shown | null {
  const { payment, allowance, account } = view;
  if (!account.address) return null;
  if (view.kind === 'allowance' && allowance?.verifier && allowance.policy) {
    return {
      allowance: {
        account: account.address,
        asset: { code: allowance.asset.code, issuer: allowance.asset.issuer },
        amount: allowance.amount,
        per_period: allowance.per_period,
        period_seconds: allowance.period_seconds,
        destination: allowance.destination,
        spender: allowance.spender,
        valid_until: allowance.valid_until,
        verifier: allowance.verifier,
        policy: allowance.policy,
      },
    };
  }
  if (view.kind === 'end_allowance' && allowance?.rule_id != null) {
    return { end: { account: account.address, rule_id: allowance.rule_id } };
  }
  if (!payment) return null;
  return {
    payment: {
      account: account.address,
      asset: { code: payment.asset.code, issuer: payment.asset.issuer },
      amount: payment.amount,
      destination: payment.destination,
      fee: payment.network_fee.paid_by === 'customer' ? payment.network_fee.amount : null,
    },
  };
}

function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) throw new Stop((result as unknown as { error: string }).error);
  return result as Extract<T, { ok: true }>;
}

// ---------------------------------------------------------------- the flow

export function SignFlow({
  token,
  view,
  backup = false,
}: {
  token: string;
  view: RequestView;
  /** Right after a passkey account was made: offer a backup device. */
  backup?: boolean;
}) {
  const router = useRouter();
  const [error, setError] = useState('');
  const [step, setStep] = useState('');
  const [pending, start] = useTransition();
  /** A backup device made here, waiting for a passkey the account has to approve it. */
  const [approval, setApproval] = useState<Extract<ApprovalOptions, { method: 'passkey' }> | null>(
    null,
  );

  const run = (what: () => Promise<void>) => {
    setError('');
    start(async () => {
      try {
        await what();
        router.refresh();
      } catch (problem) {
        setError(
          problem instanceof Stop ? problem.message : 'Something went wrong. Nothing was signed.',
        );
      } finally {
        setStep('');
      }
    });
  };

  const makeWithPasskey = () =>
    run(async () => {
      setStep('Confirm on your device…');
      const { options } = ok(await beginPasskey(token));
      const made = await makePasskey(options);
      // To check the account on the network once it is made: whose passkey it should have.
      if (view.kind === 'set_up') {
        sessionStorage.setItem(
          madeKey(token),
          JSON.stringify({ credential_id: made.credential_id, public_key: made.public_key }),
        );
      }
      setStep(view.kind === 'set_up' ? 'Making your account on the network…' : 'One more step…');
      const finished = ok(
        await finishPasskey(token, made, {
          account: view.account.address,
          domain: window.location.hostname,
        }),
      );
      if (finished.approval?.method === 'passkey') setApproval(finished.approval);
    });

  const connect = () =>
    run(async () => {
      setStep('Connecting to your wallet…');
      const address = await connectWallet();
      const { message } = ok(await beginWallet(token, address));
      setStep('Sign in your wallet…');
      const signed = await signMessage(message, { address });
      if (signed.error || !signed.signedMessage) {
        throw new Stop('The wallet did not sign. Nothing was connected.');
      }
      if (signed.signerAddress && signed.signerAddress !== address) {
        throw new Stop('The wallet signed with another account. Choose one, and try again.');
      }
      setStep('Connecting your account…');
      const connected = ok(
        await finishWallet(token, { address, signature: base64(signed.signedMessage) }),
      );
      // Your account is your wallet's own: anything else is not yours.
      if (connected.view.account.address !== address) {
        throw new Stop(
          `This is not your wallet's account. Do not use it, and tell ${view.business}.`,
        );
      }
    });

  const approve = (prepared: Extract<ApprovalOptions, { method: 'passkey' }> | null = null) =>
    run(async () => {
      setStep('Preparing…');
      const options = prepared ?? ok(await beginApproval(token, shownOf(view))).approval;
      if (options.method === 'passkey') {
        setStep('Confirm with your passkey…');
        const answer = await signWithPasskey(options);
        setStep('Sending to the network…');
        ok(await finishApproval(token, { passkey: answer }));
        setApproval(null);
        return;
      }
      const address = await connectWallet();
      if (address !== options.address) {
        throw new Stop(`Switch your wallet to the account ${options.address}, then approve again.`);
      }
      setStep('Approve in your wallet…');
      const signed = await signTransaction(options.transaction, {
        networkPassphrase: options.network_passphrase,
        address,
      });
      if (signed.error || !signed.signedTxXdr)
        throw new Stop('The wallet did not sign. Nothing was sent.');
      setStep('Sending to the network…');
      ok(await finishApproval(token, { signed_transaction: signed.signedTxXdr }));
    });

  const refuse = () =>
    run(async () => {
      ok(await decline(token));
    });

  const addBackup = () => {
    setError('');
    start(async () => {
      const asked = await askForBackup(token);
      if (!asked.ok) setError(asked.error);
      else router.push(`/s/${asked.token}`);
    });
  };

  const status = (
    <p aria-live="polite" className="text-sm empty:hidden">
      {pending && step ? <span className="text-soft">{step}</span> : null}
      {error ? <span className="text-bad">{error}</span> : null}
    </p>
  );

  if (backup) {
    return (
      <div className="grid gap-3 border border-ink bg-sheet p-5">
        <h2 className="text-lg font-semibold">Add a backup device</h2>
        <p className="text-sm text-soft">
          If you lose this device, a backup still reaches your money. Add your phone, a laptop or a
          security key now: it takes a minute.
        </p>
        <button type="button" className="button py-3" disabled={pending} onClick={addBackup}>
          Add a backup device
        </button>
        {status}
      </div>
    );
  }

  if (view.kind === 'set_up') {
    return (
      <section className="grid gap-4">
        <div className="grid gap-3 border border-ink bg-sheet p-5">
          <h2 className="text-lg font-semibold">With a passkey</h2>
          <p className="text-sm text-soft">
            Your phone or computer signs, with your face, fingerprint or PIN. Nothing to install,
            and no seed phrase to keep.
          </p>
          <button
            type="button"
            className="button py-3"
            disabled={pending}
            onClick={makeWithPasskey}
          >
            Make my account with a passkey
          </button>
        </div>
        <div className="grid gap-3 border border-line bg-sheet p-5">
          <h2 className="text-lg font-semibold">With your Stellar wallet</h2>
          <p className="text-sm text-soft">
            Connect Varial (Freighter). Your wallet’s own account becomes your account here, and
            your wallet signs every payment.
          </p>
          <button type="button" className="button-quiet py-3" disabled={pending} onClick={connect}>
            Connect my wallet
          </button>
        </div>
        {status}
      </section>
    );
  }

  if (view.kind === 'add_device') {
    return (
      <section className="grid gap-4">
        <ol className="grid gap-3">
          <li className="grid gap-3 border border-ink bg-sheet p-5">
            <h2 className="text-lg font-semibold">1. Make a passkey for the new device</h2>
            <p className="text-sm text-soft">
              Your browser offers this device, a phone (with a QR code) or a security key. Choose
              the one you want as a backup.
            </p>
            <button
              type="button"
              className="button py-3"
              disabled={pending || approval !== null}
              onClick={makeWithPasskey}
            >
              {approval ? 'Made' : 'Make the new passkey'}
            </button>
          </li>
          <li className="grid gap-3 border border-line bg-sheet p-5">
            <h2 className="text-lg font-semibold">2. Approve it with a passkey you have</h2>
            <p className="text-sm text-soft">
              Only a device that signs for your account already can add another.
            </p>
            <button
              type="button"
              className="button-quiet py-3"
              disabled={pending || approval === null}
              onClick={() => approve(approval)}
            >
              Approve with my passkey
            </button>
          </li>
        </ol>
        {status}
      </section>
    );
  }

  if (view.kind === 'allowance' || view.kind === 'end_allowance') {
    const ending = view.kind === 'end_allowance';
    return (
      <section className="grid gap-4">
        <p className="text-sm text-soft">
          {ending
            ? `Once it is ended, ${view.business} can take nothing more from your account this way.`
            : `Only allow this if you expect it. ${view.business} cannot take anything without it.`}
        </p>
        <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
          <button
            type="button"
            className="button py-3"
            disabled={pending}
            onClick={() => approve()}
          >
            {ending ? 'End it with my passkey' : 'Allow with my passkey'}
          </button>
          <button type="button" className="button-quiet py-3" disabled={pending} onClick={refuse}>
            {ending ? 'Keep it' : 'Decline'}
          </button>
        </div>
        {status}
      </section>
    );
  }

  // A payment.
  const viaWallet = view.account.kind === 'wallet';
  return (
    <section className="grid gap-4">
      <p className="text-sm text-soft">
        Only approve a payment that you expect. {view.business} cannot send it without you.
      </p>
      <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
        <button type="button" className="button py-3" disabled={pending} onClick={() => approve()}>
          {viaWallet ? 'Approve in my wallet' : 'Approve with my passkey'}
        </button>
        <button type="button" className="button-quiet py-3" disabled={pending} onClick={refuse}>
          Decline
        </button>
      </div>
      {status}
    </section>
  );
}
