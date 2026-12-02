'use client';

import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import type { SecretState } from '@/lib/api';
import { Copy } from './copy';

/** A form whose outcome may be a secret, shown this once. */
export function SecretForm({
  action,
  submit,
  variant = 'button',
  confirm,
  className = '',
  children,
}: {
  action: (state: SecretState, form: FormData) => Promise<SecretState>;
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
      {children}
      <Submit label={submit} variant={variant} />
      <p aria-live="polite" className="text-sm empty:hidden">
        {state.error && <span className="text-bad">{state.error}</span>}
        {state.ok && <span className="text-good">{state.ok}</span>}
      </p>
      {state.secret && (
        <div
          role="status"
          className="border border-l-4 border-line border-l-warn-bg bg-sheet px-4 py-3"
        >
          <p className="font-semibold">Copy it now. It is not shown again.</p>
          <p className="mt-2 flex items-start gap-2">
            <code className="font-mono text-[0.8125rem] break-all">{state.secret}</code>
            <Copy text={state.secret} />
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
