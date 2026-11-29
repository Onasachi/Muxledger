'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { type ActionState, api, attempt } from '@/lib/api';

// Every action goes through the API with the key of the signed-in user, which checks the
// scope. There is nothing to authorize here that it does not.

const text = (form: FormData, name: string) => String(form.get(name) ?? '').trim();
const once = (form: FormData) => ({
  idempotencyKey: `dash:${text(form, 'idempotency_key') || crypto.randomUUID()}`,
});

export async function createCustomer(_: ActionState, form: FormData): Promise<ActionState> {
  let id = '';
  const result = await attempt(async (mux) => {
    const customer = await mux.customers.create(
      { external_ref: text(form, 'external_ref') },
      once(form),
    );
    id = customer.customer_id;
    return 'Created';
  });
  if (result.error) return result;
  redirect(`/customers/${id}`);
}

export async function setCustomerStatus(_: ActionState, form: FormData): Promise<ActionState> {
  const id = text(form, 'customer_id');
  const status = text(form, 'status') === 'disabled' ? 'disabled' : 'active';
  const result = await attempt(async (mux) => {
    await mux.customers.update(id, { status }, once(form));
    return status === 'disabled' ? 'Disabled' : 'Enabled';
  });
  revalidatePath(`/customers/${id}`);
  return result;
}

export async function assignSuspense(_: ActionState, form: FormData): Promise<ActionState> {
  const id = text(form, 'suspense_id');
  const who = text(form, 'customer');
  const result = await attempt(async (mux) => {
    // Accepts whatever support has at hand: reference, deposit address, muxed ID or ID.
    const { data } = await mux.customers.list({ search: who, limit: 2 });
    const exact = (await mux.customers.list({ external_ref: who, limit: 1 })).data[0];
    const customer = exact ?? (data.length === 1 ? data[0] : undefined);
    if (!customer) {
      throw new ActionError(
        data.length === 0 ? `No customer matches "${who}".` : `Several customers match "${who}".`,
      );
    }
    await mux.suspense.assign(id, { customer_id: customer.customer_id }, once(form));
    return `Assigned to ${customer.external_ref}`;
  }).catch((error: unknown) => {
    if (error instanceof ActionError) return { error: error.message };
    throw error;
  });
  revalidatePath('/suspense');
  return result;
}

class ActionError extends Error {}

export async function pauseWithdrawals(_: ActionState, form: FormData): Promise<ActionState> {
  const result = await attempt(async (mux) => {
    await mux.withdrawals.pause(
      { reason: text(form, 'reason') || 'paused from the dashboard' },
      once(form),
    );
    return 'Paused';
  });
  revalidatePath('/', 'layout');
  return result;
}

export async function resumeWithdrawals(_: ActionState, form: FormData): Promise<ActionState> {
  const result = await attempt(async (mux) => {
    await mux.withdrawals.resume(once(form));
    return 'Payouts are running again';
  });
  revalidatePath('/', 'layout');
  return result;
}

export async function reconcileNow(_: ActionState, form: FormData): Promise<ActionState> {
  return attempt(async (mux) => {
    await mux.reconciliation.run(once(form));
    return 'Requested; the result appears here in a few seconds';
  });
}

export async function redeliver(_: ActionState, form: FormData): Promise<ActionState> {
  const result = await attempt(async (mux) => {
    await mux.webhooks.redeliver(text(form, 'event_id'), once(form));
    return 'Queued';
  });
  revalidatePath('/webhooks');
  return result;
}

/** Used by pages to fail early when a session is gone. */
export async function assertSession(): Promise<void> {
  await api();
}
