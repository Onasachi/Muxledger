'use client';

import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import type { LinkState } from '@/lib/api';
import { Copy } from './copy';
import { TenantField } from './tenant';

/**
 * A form that asks a customer for something, and shows the link to send them to, this once: the
 * API keeps only a hash of it. One idempotency key per rendering, so asking twice asks once.
 */
export function LinkForm({
  action,
  idempotencyKey,
  submit,
  variant = 'button',
  className = '',
  children,
}: {
  action: (state: LinkState, form: FormData) => Promise<LinkState>;
  idempotencyKey: string;
  submit: string;
  variant?: 'button' | 'button-quiet';
  className?: string;
  children?: React.ReactNode;
}) {
  const [state, run] = useActionState(action, {});
  return (
    <form action={run} className={className}>
      <input type="hidden" name="idempotency_key" value={idempotencyKey} />
      <TenantField />
      {children}
      <Submit label={submit} variant={variant} />
      <p aria-live="polite" className="text-sm empty:hidden">
        {state.error && <span className="text-bad">{state.error}</span>}
        {state.ok && !state.link && <span className="text-good">{state.ok}</span>}
      </p>
      {state.link && (
        <div
          role="status"
          className="grid gap-2 border border-l-4 border-line border-l-warn-bg bg-sheet px-4 py-3"
        >
          <p className="font-semibold">
            {state.ok} Send your customer this link. It is not shown again.
          </p>
          <p className="flex items-start gap-2">
            <code className="font-mono text-[0.8125rem] break-all">{state.link}</code>
            <Copy text={state.link} />
          </p>
        </div>
      )}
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
