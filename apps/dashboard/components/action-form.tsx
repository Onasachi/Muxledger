'use client';

import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import type { ActionState } from '@/lib/api';
import { TenantField } from './tenant';

/**
 * A form that shows the outcome of its action. Carries one idempotency key per rendering,
 * so pressing the button twice, or again after a timeout, does the thing once.
 */
export function ActionForm({
  action,
  idempotencyKey,
  submit,
  variant = 'button',
  confirm,
  className = '',
  children,
}: {
  action: (state: ActionState, form: FormData) => Promise<ActionState>;
  idempotencyKey: string;
  submit: string;
  variant?: 'button' | 'button-quiet' | 'button-danger';
  confirm?: string;
  className?: string;
  children?: React.ReactNode;
}) {
  const [state, run] = useActionState(action, {});
  return (
    <form
      action={run}
      className={className}
      onSubmit={(event) => {
        if (confirm && !window.confirm(confirm)) event.preventDefault();
      }}
    >
      <input type="hidden" name="idempotency_key" value={idempotencyKey} />
      <TenantField />
      {children}
      <Submit label={submit} variant={variant} />
      <p aria-live="polite" className="text-sm empty:hidden">
        {state.error && <span className="text-bad">{state.error}</span>}
        {state.ok && <span className="text-good">{state.ok}</span>}
      </p>
    </form>
  );
}

function Submit({ label, variant }: { label: string; variant: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={variant} disabled={pending}>
      {pending ? 'Working…' : label}
    </button>
  );
}
