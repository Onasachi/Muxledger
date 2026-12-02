'use server';

import { revalidatePath } from 'next/cache';
import { redirect, unstable_rethrow } from 'next/navigation';
import type { ActionState, SecretState } from '@/lib/api';
import { asDeveloper, OnboardingError } from '@/lib/onboarding';
import { openBusiness } from '@/lib/session';

const SCOPES = ['read', 'write', 'withdraw'];

/** What a developer can make of a refusal. */
function problem(error: unknown): string {
  unstable_rethrow(error);
  if (error instanceof OnboardingError) {
    if (error.code === 'rate_limited') return 'Too many tries. Wait a little, then try again.';
    if (error.status < 500)
      return `${error.message.charAt(0).toUpperCase() + error.message.slice(1)}.`;
  }
  return 'That did not work. It is safe to try again.';
}

const business = (form: FormData) => String(form.get('business') ?? '');

export async function createBusiness(_: ActionState, form: FormData): Promise<ActionState> {
  const name = String(form.get('name') ?? '').trim();
  if (!name || name.length > 100) return { error: 'A name has 1 to 100 characters.' };
  const developer = await asDeveloper();
  let id: string;
  try {
    id = (await developer.createBusiness(name)).id;
  } catch (error) {
    return { error: problem(error) };
  }
  redirect(`/businesses/${id}`);
}

export async function createKey(_: SecretState, form: FormData): Promise<SecretState> {
  const id = business(form);
  const name = String(form.get('name') ?? '').trim();
  const scopes = form
    .getAll('scopes')
    .map(String)
    .filter((s) => SCOPES.includes(s));
  const days = String(form.get('expires_in_days') ?? '').trim();
  if (!name) return { error: 'Give the key a name, such as the service that will use it.' };
  if (scopes.length === 0) return { error: 'Choose at least one scope.' };
  if (days && !/^[1-9]\d{0,3}$/.test(days)) return { error: 'Days are a whole number.' };
  const developer = await asDeveloper();
  try {
    const { key } = await developer.createKey(id, {
      name,
      scopes,
      ...(days && { expires_in_days: Number(days) }),
    });
    revalidatePath(`/businesses/${id}`);
    return { ok: `Made "${name}".`, secret: key };
  } catch (error) {
    return { error: problem(error) };
  }
}

export async function revokeKey(_: ActionState, form: FormData): Promise<ActionState> {
  const id = business(form);
  const developer = await asDeveloper();
  try {
    const { revoked } = await developer.revokeKey(id, String(form.get('key') ?? ''));
    revalidatePath(`/businesses/${id}`);
    return { ok: revoked ? 'Revoked.' : 'It was revoked already.' };
  } catch (error) {
    return { error: problem(error) };
  }
}

export async function setWebhook(_: SecretState, form: FormData): Promise<SecretState> {
  const id = business(form);
  const url = String(form.get('url') ?? '').trim() || null;
  const developer = await asDeveloper();
  try {
    const { secret } = await developer.setWebhook(id, url);
    revalidatePath(`/businesses/${id}`);
    return url
      ? { ok: 'Webhooks go there from now on, signed with this secret.', secret }
      : { ok: 'Webhooks are off. Events wait until there is an address again.' };
  } catch (error) {
    return { error: problem(error) };
  }
}

export async function rotateWebhook(_: SecretState, form: FormData): Promise<SecretState> {
  const developer = await asDeveloper();
  try {
    const { secret } = await developer.rotateWebhook(business(form));
    return {
      ok: 'This secret signs from now on. The old one signs as well, for 24 hours.',
      secret,
    };
  } catch (error) {
    return { error: problem(error) };
  }
}

/** The dashboard's pages for one business, with a key that runs out with the session. */
export async function openDashboard(_: ActionState, form: FormData): Promise<ActionState> {
  const developer = await asDeveloper();
  try {
    const { key } = await developer.dashboardKey(business(form));
    await openBusiness(key);
  } catch (error) {
    return { error: problem(error) };
  }
  redirect('/');
}
