import type { Metadata } from 'next';
import { ActionForm } from '@/components/action-form';
import { signIn } from './actions';

export const metadata: Metadata = { title: 'Sign in' };
export const dynamic = 'force-dynamic';

export default function Login() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center px-6 py-16">
      <h1 className="text-2xl font-semibold tracking-tight">MuxLedger</h1>
      <p className="mt-2 text-soft">
        Sign in with an API key. Read access is enough to look; assigning deposits and pausing
        payouts need the write and withdraw scopes.
      </p>
      <ActionForm action={signIn} idempotencyKey="" submit="Sign in" className="mt-6 grid gap-3">
        <label className="grid gap-1.5 text-sm font-medium" htmlFor="api_key">
          API key
          <input
            id="api_key"
            name="api_key"
            type="password"
            autoComplete="off"
            required
            placeholder="mxl_…"
            className="input font-mono"
          />
        </label>
      </ActionForm>
    </main>
  );
}
