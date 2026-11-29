'use server';

import type { Customer } from '@muxledger/sdk';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { ActionError, type ActionState, type AssignState, api, attempt } from '@/lib/api';

// Every action goes through the API with the key of the signed-in user, which checks the
// scope. There is nothing to authorize here that it does not.

const text = (form: FormData, name: string) => String(form.get(name) ?? '').trim();
const once = (form: FormData) => ({
  idempotencyKey: `dash:${text(form, 'idempotency_key') || crypto.randomUUID()}`,
});

export async function createCustomer(_: ActionState, form: FormData): Promise<ActionState> {
  let id = '';
  const result = await attempt(form, async (mux) => {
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
  const result = await attempt(form, async (mux) => {
    await mux.customers.update(id, { status }, once(form));
    return status === 'disabled' ? 'Disabled' : 'Enabled';
  });
  revalidatePath(`/customers/${id}`);
  return result;
}

/**
 * Finds a customer, and credits the deposit to them once they have been shown and confirmed.
 * A search that finds something similar is a suggestion, never a match.
 */
export async function assignSuspense(_: AssignState, form: FormData): Promise<AssignState> {
  const who = text(form, 'customer');
  const confirmed = text(form, 'customer_id');
  if (!who) return { error: 'Enter a reference, deposit address or ID.' };
  if (confirmed) {
    const result = await attempt(form, async (mux) => {
      const item = await mux.suspense.assign(
        text(form, 'suspense_id'),
        { customer_id: confirmed },
        once(form),
      );
      return `Credited to ${(await mux.customers.get(item.customer_id ?? confirmed)).external_ref}`;
    });
    revalidatePath('/suspense');
    return result;
  }

  let match: Customer | undefined;
  const result = await attempt(form, async (mux) => {
    const { data } = await mux.customers.list({ match: who, limit: 2 });
    if (data.length > 1) {
      throw new ActionError(
        `"${who}" is the reference of one customer and the ID of another. Use the address.`,
      );
    }
    match = data[0];
    if (match) return '';
    const similar = (await mux.customers.list({ search: who, limit: 3 })).data;
    throw new ActionError(
      similar.length === 0
        ? `No customer matches "${who}".`
        : `No customer is called "${who}". Similar: ${similar.map((c) => c.external_ref).join(', ')}`,
    );
  });
  if (!match) return result;
  const { customer_id, external_ref, address_w, status } = match;
  return { asked: who, match: { customer_id, external_ref, address_w, status } };
}

export async function pauseWithdrawals(_: ActionState, form: FormData): Promise<ActionState> {
  const result = await attempt(form, async (mux) => {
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
  const result = await attempt(form, async (mux) => {
    await mux.withdrawals.resume({ since: text(form, 'since') }, once(form));
    return 'Payouts are running again';
  });
  revalidatePath('/', 'layout');
  return result;
}

export async function reconcileNow(_: ActionState, form: FormData): Promise<ActionState> {
  return attempt(form, async (mux) => {
    await mux.reconciliation.run(once(form));
    return 'Requested; the result appears here in a few seconds';
  });
}

export async function redeliver(_: ActionState, form: FormData): Promise<ActionState> {
  const result = await attempt(form, async (mux) => {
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
