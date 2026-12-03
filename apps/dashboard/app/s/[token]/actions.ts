'use server';

import {
  type ApprovalOptions,
  type PasskeyOptions,
  type RequestView,
  SignError,
  signCall,
} from '@/lib/sign';

// Public: whoever has the link may do what it asks. What comes from the browser is checked by the
// signing service: signatures, and everything else.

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
): Promise<Result<{ view?: RequestView; approval?: ApprovalOptions }>> {
  return guarded(async () =>
    signCall<{ view?: RequestView; approval?: ApprovalOptions }>('/v1/passkey/finish', {
      token: text(token, 64),
      credential_id: text(made.credential_id),
      client_data_json: text(made.client_data_json),
      authenticator_data: text(made.authenticator_data),
      public_key: text(made.public_key),
    }),
  );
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

export async function beginApproval(token: string): Promise<Result<{ approval: ApprovalOptions }>> {
  return guarded(async () => ({
    approval: await signCall<ApprovalOptions>('/v1/approve/begin', { token: text(token, 64) }),
  }));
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
