import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ActionForm } from '@/components/action-form';
import { Lockup } from '@/components/logo';
import { onboardingEnabled } from '@/lib/onboarding';
import { askForCode } from './actions';

export const metadata: Metadata = { title: 'Ask for an invitation code' };
export const dynamic = 'force-dynamic';

export default function RequestCode() {
  if (!onboardingEnabled()) notFound();
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center px-6 py-16">
      <Lockup size="lg" />
      <h1 className="mt-10 text-[2rem] leading-10 font-semibold tracking-[-0.02em]">
        Ask for an invitation code
      </h1>
      <p className="mt-2 text-soft">
        MuxLedger on Testnet is open to developers by invitation, for now. Say who you are and what
        you are building, and a code comes to your email address. With it, you sign in with your
        Stellar wallet.
      </p>
      <ActionForm
        action={askForCode}
        idempotencyKey=""
        submit="Ask for a code"
        className="mt-6 grid gap-3"
      >
        <label className="grid gap-1.5 text-sm font-medium" htmlFor="name">
          Your name
          <input
            id="name"
            name="name"
            required
            maxLength={100}
            autoComplete="name"
            className="input"
          />
        </label>
        <label className="grid gap-1.5 text-sm font-medium" htmlFor="email">
          Email address
          <input
            id="email"
            name="email"
            type="email"
            required
            maxLength={254}
            autoComplete="email"
            className="input"
          />
        </label>
        <label className="grid gap-1.5 text-sm font-medium" htmlFor="project">
          What you are building
          <textarea
            id="project"
            name="project"
            required
            maxLength={1000}
            rows={4}
            className="input"
            placeholder="A marketplace that pays its sellers in USDC, for example"
          />
        </label>
        <label className="grid gap-1.5 text-sm font-medium" htmlFor="address">
          <span>
            Your Stellar wallet address <span className="font-normal text-soft">(optional)</span>
          </span>
          <input
            id="address"
            name="address"
            maxLength={56}
            autoComplete="off"
            spellCheck={false}
            className="input font-mono"
            placeholder="G…"
          />
        </label>
        <div className="hidden" aria-hidden="true">
          <label htmlFor="website">
            Website
            <input id="website" name="website" tabIndex={-1} autoComplete="off" />
          </label>
        </div>
        <p className="text-sm text-soft">
          Your email address is used to send you the code, and for nothing else. Ask, and your
          request is deleted.
        </p>
      </ActionForm>
      <p className="mt-6 text-sm text-soft">
        Have a code already?{' '}
        <Link className="link" href="/login">
          Sign in
        </Link>
        .
      </p>
    </main>
  );
}
