'use server';

import type { ActionState } from '@/lib/api';
import { OnboardingError, requestAccess } from '@/lib/onboarding';

const THANKS =
  'Thank you. Your request is in: if it fits, an invitation code comes to your email address.';

export async function askForCode(_: ActionState, form: FormData): Promise<ActionState> {
  // A field that people do not see, and programs fill in.
  if (String(form.get('website') ?? '') !== '') return { ok: THANKS };
  const field = (name: string) => String(form.get(name) ?? '').trim();
  const [name, email, project, address] = [
    field('name'),
    field('email'),
    field('project'),
    field('address'),
  ];
  if (!name || !email || !project) return { error: 'Fill in your name, email and what you build.' };
  if (address && !/^G[A-Z2-7]{55}$/.test(address)) {
    return { error: 'A Stellar wallet address starts with G and has 56 characters.' };
  }
  try {
    await requestAccess({ name, email, project, address: address || null });
  } catch (error) {
    if (!(error instanceof OnboardingError)) {
      return { error: 'Your request could not be sent. Try again in a moment.' };
    }
    if (error.code === 'rate_limited') return { error: 'Too many requests from here. Try later.' };
    if (error.status >= 500) return { error: 'Something went wrong. Try again in a moment.' };
    return { error: `${error.message.charAt(0).toUpperCase()}${error.message.slice(1)}.` };
  }
  return { ok: THANKS };
}
