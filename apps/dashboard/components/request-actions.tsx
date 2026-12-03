'use client';

import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import type { ActionState } from '@/lib/api';
import { Copy } from './copy';

export interface ApproveState {
  error?: string;
  code?: string;
  /** A message with the code, for the mail program. */
  mailto?: string;
  expires?: string;
}

/**
 * Approve or decline one request. What it became stays where it is until the page is loaded
 * again: the code of an approval is shown this once, and nothing may take it off the screen.
 */
export function RequestActions({
  id,
  name,
  email,
  approve,
  decline,
}: {
  id: string;
  name: string;
  email: string;
  approve: (state: ApproveState, form: FormData) => Promise<ApproveState>;
  decline: (state: ActionState, form: FormData) => Promise<ActionState>;
}) {
  const [approved, runApprove] = useActionState(approve, {});
  const [declined, runDecline] = useActionState(decline, {});
  if (approved.code) {
    return (
      <div className="grid gap-1.5 text-sm">
        <p className="flex items-center gap-2">
          <code className="font-mono">{approved.code}</code>
          <Copy text={approved.code} />
        </p>
        {approved.mailto && (
          <a className="link font-medium" href={approved.mailto}>
            Email it to {email}
          </a>
        )}
        <p className="text-soft">Shown once. It works until {approved.expires}.</p>
      </div>
    );
  }
  if (declined.ok) return <p className="text-sm text-soft">Declined.</p>;
  const hidden = <input type="hidden" name="request" value={id} />;
  return (
    <div className="grid gap-2">
      <form action={runApprove}>
        {hidden}
        <Submit label="Approve" variant="button" />
      </form>
      <form
        action={runDecline}
        onSubmit={(event) => {
          if (!window.confirm(`Decline the request of ${name}? They are not told.`)) {
            event.preventDefault();
          }
        }}
      >
        {hidden}
        <Submit label="Decline" variant="button-quiet" />
      </form>
      {(approved.error || declined.error) && (
        <p className="text-sm text-bad">{approved.error ?? declined.error}</p>
      )}
    </div>
  );
}

function Submit({ label, variant }: { label: string; variant: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={`${variant} w-full`} disabled={pending}>
      {pending ? 'Working…' : label}
    </button>
  );
}
