'use server';

import { revalidatePath } from 'next/cache';
import { ActionError, type ActionState, assets, attempt, type LinkState } from '@/lib/api';
import { parseUnits } from '@/lib/format';

// Every action goes through the API with the key of the signed-in user, which checks the scope.
// What customers are asked, they approve or decline on the signing page; nothing here moves money.

const text = (form: FormData, name: string) => String(form.get(name) ?? '').trim();
const once = (form: FormData) => ({
  idempotencyKey: `dash:${text(form, 'idempotency_key') || crypto.randomUUID()}`,
});
const returnUrl = (form: FormData) => {
  const url = text(form, 'return_url');
  return url ? { return_url: url } : {};
};

/** Runs an action that makes a link, and keeps the link for the form, which shows it once. */
async function linking(
  form: FormData,
  run: (
    mux: Parameters<Parameters<typeof attempt>[1]>[0],
  ) => Promise<{ ok: string; link: string | null }>,
): Promise<LinkState> {
  let link: string | null = null;
  const result = await attempt(form, async (mux) => {
    const made = await run(mux);
    link = made.link;
    return made.ok;
  });
  return link ? { ...result, link } : result;
}

export async function createAccount(_: LinkState, form: FormData): Promise<LinkState> {
  const result = await linking(form, async (mux) => {
    const { set_up } = await mux.accounts.create(
      { external_ref: text(form, 'external_ref'), ...returnUrl(form) },
      once(form),
    );
    return { ok: 'Asked.', link: set_up.url };
  });
  revalidatePath('/accounts');
  return result;
}

export async function newSetUpLink(_: LinkState, form: FormData): Promise<LinkState> {
  return linking(form, async (mux) => {
    const made = await mux.accounts.setUpLink(
      text(form, 'account_id'),
      returnUrl(form),
      once(form),
    );
    return { ok: 'A new link.', link: made.url };
  });
}

export async function newDeviceLink(_: LinkState, form: FormData): Promise<LinkState> {
  return linking(form, async (mux) => {
    const made = await mux.accounts.deviceLink(
      text(form, 'account_id'),
      returnUrl(form),
      once(form),
    );
    return { ok: 'Asked.', link: made.url };
  });
}

export async function askForPayment(_: LinkState, form: FormData): Promise<LinkState> {
  const id = text(form, 'account_id');
  const result = await linking(form, async (mux) => {
    const contract = text(form, 'asset');
    const asset = (await assets()).find((a) => a.asset_contract === contract);
    if (!asset) throw new ActionError('Choose what they pay with.');
    const amount = parseUnits(text(form, 'amount'), asset.decimals);
    if (!amount) throw new ActionError('Enter an amount like 12.50.');
    const payment = await mux.payments.create(
      id,
      { asset: contract, amount, destination: text(form, 'destination'), ...returnUrl(form) },
      once(form),
    );
    return { ok: 'Asked.', link: payment.url };
  });
  revalidatePath(`/accounts/${id}`);
  revalidatePath('/payments');
  return result;
}

export async function cancelPayment(_: ActionState, form: FormData): Promise<ActionState> {
  const result = await attempt(form, async (mux) => {
    await mux.payments.cancel(text(form, 'payment_id'), once(form));
    return 'Called off';
  });
  revalidatePath('/payments');
  return result;
}

export async function setFeesPaidBy(_: ActionState, form: FormData): Promise<ActionState> {
  const paidBy = text(form, 'paid_by') === 'customer' ? 'customer' : 'business';
  const result = await attempt(form, async (mux) => {
    await mux.feeAccount.setPaidBy(paidBy, once(form));
    return paidBy === 'customer' ? 'Your customers pay from now on' : 'You pay from now on';
  });
  revalidatePath('/fees');
  return result;
}
