'use client';

import { useActionState, useState } from 'react';
import type { AssignState } from '@/lib/api';
import { TenantField } from './tenant';

/**
 * Credits a deposit to a customer, in two steps: whoever is found is shown first, and
 * exactly that customer is credited.
 */
export function AssignForm({
  action,
  idempotencyKey,
  suspenseId,
}: {
  action: (state: AssignState, form: FormData) => Promise<AssignState>;
  idempotencyKey: string;
  suspenseId: string;
}) {
  const [state, run, pending] = useActionState(action, {});
  const [typed, setTyped] = useState('');
  // What was found belongs to what was typed then, not to what is typed now.
  const match = state.match && state.asked === typed.trim() ? state.match : null;
  return (
    <form action={run} className="flex max-w-md flex-wrap items-center gap-2">
      <input type="hidden" name="idempotency_key" value={idempotencyKey} />
      <input type="hidden" name="suspense_id" value={suspenseId} />
      <TenantField />
      <input
        name="customer"
        className="input min-w-40"
        required
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
        aria-label="Customer reference, deposit address or ID"
        placeholder="user_8841 or W…"
      />
      {match && (
        <>
          <input type="hidden" name="customer_id" value={match.customer_id} />
          <p className="w-full text-sm">
            Credit this deposit to <strong className="break-all">{match.external_ref}</strong>, with
            the address <code className="break-all font-mono">{match.address_w}</code>
            {match.status === 'disabled' && ', who is disabled'}? This cannot be undone here.
          </p>
        </>
      )}
      <button type="submit" className={match ? 'button' : 'button-quiet'} disabled={pending}>
        {pending ? 'Working…' : match ? 'Credit' : 'Find'}
      </button>
      <p aria-live="polite" className="text-sm empty:hidden">
        {state.error && <span className="text-bad">{state.error}</span>}
        {state.ok && <span className="text-good">{state.ok}</span>}
      </p>
    </form>
  );
}
