'use server';

import { AccountCheckError } from '@muxledger/stellar';
import {
  type ApprovalOptions,
  networkPassphrase,
  type PasskeyOptions,
  type RequestView,
  SignError,
  signCall,
} from '@/lib/sign';
import {
  CannotRead,
  checkAccount,
  checkAllowance,
  checkDevice,
  checkEndAllowance,
  checkPayment,
  type ShownAllowance,
  type ShownPayment,
  verifierOnChain,
} from '@/lib/sign-check';

// Public: whoever has the link may do what it asks. What comes from the browser is checked by the
// signing service: signatures, and everything else. What the signing service hands over to be
// signed is checked here, against what the page shows, before the customer is asked to sign it.

export type Result<T> = ({ ok: true } & T) | { ok: false; error: string; code?: string };

async function guarded<T>(run: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, ...(await run()) };
  } catch (error) {
    if (error instanceof SignError) return { ok: false, error: error.message, code: error.code };
    console.error(error);
    return { ok: false, error: 'Something went wrong. Nothing was signed or sent.' };
  }
}

const text = (value: unknown, most = 40_000) => String(value ?? '').slice(0, most);

/** What the page refused to have signed, as the customer reads it. Why, the log says. */
function refused(reason: unknown, message: string): SignError {
  console.error('the signing page refused what it was given to sign:', String(reason));
  return new SignError(409, 'not_as_shown', message);
}

/** The payment that the browser showed, as it hands it back. */
function shownOf(shown: ShownPayment | null): ShownPayment | null {
  if (!shown || typeof shown !== 'object' || !shown.asset) return null;
  return {
    account: text(shown.account, 56),
    asset: {
      code: text(shown.asset.code, 12),
      issuer: shown.asset.issuer === null ? null : text(shown.asset.issuer, 56),
    },
    amount: text(shown.amount, 40),
    destination: text(shown.destination, 69),
    fee: shown.fee === null ? null : text(shown.fee, 40),
  };
}

/** What the page shows, and so all that the customer may be asked to sign. */
export type Shown =
  | { payment: ShownPayment }
  | { allowance: ShownAllowance }
  | { end: { account: string; rule_id: number } };

/** The allowance that the browser showed, as it hands it back. */
function allowanceOf(shown: ShownAllowance | undefined): ShownAllowance | null {
  if (!shown || typeof shown !== 'object' || !shown.asset) return null;
  return {
    account: text(shown.account, 56),
    asset: {
      code: text(shown.asset.code, 12),
      issuer: shown.asset.issuer === null ? null : text(shown.asset.issuer, 56),
    },
    amount: text(shown.amount, 40),
    per_period: text(shown.per_period, 40),
    period_seconds: Number(shown.period_seconds),
    destination: text(shown.destination, 69),
    spender: text(shown.spender, 56),
    valid_until: shown.valid_until === null ? null : text(shown.valid_until, 40),
    verifier: text(shown.verifier, 56),
    policy: text(shown.policy, 56),
  };
}

export async function view(token: string): Promise<Result<{ view: RequestView }>> {
  return guarded(async () => ({
    view: await signCall<RequestView>('/v1/view', { token: text(token, 64) }),
  }));
}

export async function beginPasskey(token: string): Promise<Result<{ options: PasskeyOptions }>> {
  return guarded(async () => ({
    options: await signCall<PasskeyOptions>('/v1/passkey/begin', { token: text(token, 64) }),
  }));
}

export async function finishPasskey(
  token: string,
  made: {
    credential_id: string;
    client_data_json: string;
    authenticator_data: string;
    public_key: string;
  },
  /** For a backup device: the account shown, and the domain that the browser is on. */
  place: { account: string | null; domain: string },
): Promise<Result<{ view?: RequestView; approval?: ApprovalOptions }>> {
  return guarded(async () => {
    const finished = await signCall<{ view?: RequestView; approval?: ApprovalOptions }>(
      '/v1/passkey/finish',
      {
        token: text(token, 64),
        credential_id: text(made.credential_id),
        client_data_json: text(made.client_data_json),
        authenticator_data: text(made.authenticator_data),
        public_key: text(made.public_key),
      },
    );
    if (!finished.approval) return finished;
    // A backup device: what an existing passkey is to approve must add this one, and no other.
    const account = text(place?.account, 56);
    let verifier: string;
    try {
      verifier = await verifierOnChain(account, networkPassphrase());
    } catch (error) {
      console.error('the signing page cannot read the account:', String(error));
      throw new SignError(
        503,
        'unavailable',
        'This page could not read your account on the network, to check what you would approve. Nothing was signed: try again in a moment.',
      );
    }
    try {
      await checkDevice({
        approval: finished.approval,
        account,
        domain: text(place?.domain, 253),
        made: { credential_id: text(made.credential_id), public_key: text(made.public_key) },
        verifierOf: async () => verifier,
        networkPassphrase: networkPassphrase(),
      });
    } catch (error) {
      throw refused(
        error,
        'What your passkey would approve is not the device that you just added, so nothing was signed. Open the link again to start over.',
      );
    }
    return finished;
  });
}

export async function beginWallet(
  token: string,
  address: string,
): Promise<Result<{ message: string }>> {
  return guarded(async () =>
    signCall<{ message: string }>('/v1/wallet/begin', {
      token: text(token, 64),
      address: text(address, 56),
    }),
  );
}

export async function finishWallet(
  token: string,
  signed: { address: string; signature: string },
): Promise<Result<{ view: RequestView }>> {
  return guarded(async () => ({
    view: await signCall<RequestView>('/v1/wallet/finish', {
      token: text(token, 64),
      address: text(signed.address, 56),
      signature: text(signed.signature, 200),
    }),
  }));
}

export async function beginApproval(
  token: string,
  /** What the page shows, as the browser has it. */
  shown: Shown | null,
): Promise<Result<{ approval: ApprovalOptions }>> {
  return guarded(async () => {
    const approval = await signCall<ApprovalOptions>('/v1/approve/begin', {
      token: text(token, 64),
    });
    if (shown && 'allowance' in shown) {
      try {
        const allowance = allowanceOf(shown.allowance);
        if (!allowance) throw new Error('no allowance is shown');
        await checkAllowance({
          approval,
          shown: allowance,
          networkPassphrase: networkPassphrase(),
        });
      } catch (error) {
        if (error instanceof CannotRead) {
          console.error('the signing page cannot read the network:', error.message);
          throw new SignError(
            503,
            'unavailable',
            'This page could not read the network, to check what you would allow. Nothing was signed: try again in a moment.',
          );
        }
        throw refused(
          error,
          'What you would sign is not exactly the allowance shown here, so nothing was signed. Reload the page, and allow it again if it is right.',
        );
      }
      return { approval };
    }
    if (shown && 'end' in shown) {
      try {
        checkEndAllowance(
          approval,
          { account: text(shown.end?.account, 56), rule_id: Number(shown.end?.rule_id) },
          networkPassphrase(),
        );
      } catch (error) {
        throw refused(
          error,
          'What you would sign does not just end this allowance, so nothing was signed. Reload the page, and try again.',
        );
      }
      return { approval };
    }
    try {
      const payment = shownOf(shown && 'payment' in shown ? shown.payment : null);
      if (!payment) throw new Error('no payment is shown');
      checkPayment(approval, payment, networkPassphrase());
    } catch (error) {
      throw refused(
        error,
        'What you would sign is not exactly the payment shown here (its network fee may have gone up), so nothing was signed. Reload the page, and approve again if it is right.',
      );
    }
    return { approval };
  });
}

export async function finishApproval(
  token: string,
  answer:
    | {
        passkey: {
          credential_id: string;
          client_data_json: string;
          authenticator_data: string;
          signature: string;
        };
      }
    | { signed_transaction: string },
): Promise<Result<{ view: RequestView }>> {
  return guarded(async () => ({
    view: await signCall<RequestView>('/v1/approve/finish', {
      token: text(token, 64),
      ...('passkey' in answer
        ? {
            passkey: {
              credential_id: text(answer.passkey.credential_id),
              client_data_json: text(answer.passkey.client_data_json),
              authenticator_data: text(answer.passkey.authenticator_data),
              signature: text(answer.passkey.signature),
            },
          }
        : { signed_transaction: text(answer.signed_transaction) }),
    }),
  }));
}

export async function decline(token: string): Promise<Result<{ view: RequestView }>> {
  return guarded(async () => ({
    view: await signCall<RequestView>('/v1/decline', { token: text(token, 64) }),
  }));
}

export async function askForBackup(token: string): Promise<Result<{ token: string }>> {
  return guarded(async () => signCall<{ token: string }>('/v1/backup', { token: text(token, 64) }));
}

/**
 * After a set-up with a passkey: reads the new account on Stellar and checks that it is the
 * customer's alone, with the passkey that their browser made (lib/sign-check.ts, checkAccount).
 */
export async function checkMadeAccount(
  token: string,
  made: { credential_id: string; public_key: string },
  domain: string,
): Promise<Result<{ checked: true }>> {
  return guarded(async () => {
    const view = await signCall<RequestView>('/v1/view', { token: text(token, 64) });
    const account = view.account.address;
    if (view.kind !== 'set_up' || view.account.kind !== 'passkey' || !account) {
      throw new SignError(
        409,
        'not_set_up',
        'There is no account made with a passkey to check here.',
      );
    }
    try {
      await checkAccount({
        account,
        domain: text(domain, 253),
        made: { credential_id: text(made?.credential_id), public_key: text(made?.public_key) },
        networkPassphrase: networkPassphrase(),
      });
    } catch (error) {
      if (error instanceof AccountCheckError) {
        console.error(
          "the signing page found an account that is not its customer's alone:",
          String(error),
        );
        throw new SignError(
          409,
          'not_yours_alone',
          `Do not use this account. On Stellar it is not one that only your passkey controls, so it is not safe to keep money in. Nothing was signed. Tell ${view.business}.`,
        );
      }
      console.error('the signing page cannot read the account:', String(error));
      throw new SignError(
        503,
        'unavailable',
        'Your account could not be checked on Stellar just now. Reload this page in a moment.',
      );
    }
    return { checked: true as const };
  });
}
