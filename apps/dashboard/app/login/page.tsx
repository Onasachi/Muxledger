import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ActionForm } from '@/components/action-form';
import { Lockup } from '@/components/logo';
import { WalletSignIn } from '@/components/wallet-sign-in';
import { onboardingEnabled } from '@/lib/onboarding';
import { developerSession } from '@/lib/session';
import { keySignInAllowed } from '@/lib/sign-in';
import { signIn, walletChallenge, walletSignIn } from './actions';

export const metadata: Metadata = { title: 'Sign in' };
export const dynamic = 'force-dynamic';

export default async function Login() {
  if (await developerSession()) redirect('/businesses');
  const wallet = onboardingEnabled();
  const key = await keySignInAllowed();
  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center px-6 py-16">
      <Lockup size="lg" />
      <h1 className="mt-10 text-[2rem] leading-10 font-semibold tracking-[-0.02em]">Sign in</h1>
      {wallet && (
        <section className="mt-6">
          <h2 className="label mb-2">With a Stellar wallet</h2>
          <p className="mb-4 text-sm text-soft">
            Your wallet signs a message, not a transaction. Your key stays in your wallet, and your
            wallet owns the pooled accounts that you make here.
          </p>
          <WalletSignIn challenge={walletChallenge} signIn={walletSignIn} />
          <p className="mt-4 text-sm text-soft">
            No invitation code yet?{' '}
            <Link className="link" href="/request">
              Ask for one
            </Link>
            .
          </p>
        </section>
      )}
      {!wallet && !key && (
        <p className="mt-6 text-soft">Nobody can sign in here: this dashboard has no way set up.</p>
      )}
      {key && (
        <section className={wallet ? 'mt-10 border-t border-line pt-6' : 'mt-2'}>
          {wallet && <h2 className="label mb-2">With an API key</h2>}
          <p className="text-soft">
            {wallet ? 'For one business.' : 'Sign in with an API key.'} Read access is enough to
            look; assigning deposits and pausing payouts need the write and withdraw scopes.
          </p>
          <ActionForm
            action={signIn}
            idempotencyKey=""
            submit="Sign in"
            className="mt-6 grid gap-3"
          >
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
        </section>
      )}
    </main>
  );
}
