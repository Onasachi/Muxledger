import Link from 'next/link';
import { redirect } from 'next/navigation';
import { signOut } from '@/app/login/actions';
import { Lockup } from '@/components/logo';
import { Mono } from '@/components/ui';
import { docsUrl } from '@/lib/docs';
import { developerSession } from '@/lib/session';

export const dynamic = 'force-dynamic';

/** The pages of a developer who signed in with a wallet: their businesses. */
export default async function DeveloperLayout({ children }: { children: React.ReactNode }) {
  const developer = await developerSession();
  if (!developer) redirect('/login');
  return (
    <div className="mx-auto max-w-6xl p-4 md:p-8">
      <header className="mb-8 flex flex-wrap items-center justify-between gap-4 border-b border-line pb-4">
        <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
          <Link href="/businesses" aria-label="Your businesses">
            <Lockup size="md" />
          </Link>
          <nav aria-label="Main" className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
            <Link className="link" href="/businesses">
              Businesses
            </Link>
            {developer.admin && (
              <Link className="link" href="/admin/requests">
                Requests for a code
              </Link>
            )}
            <a className="link" href={docsUrl('README')} target="_blank" rel="noreferrer">
              Docs
            </a>
          </nav>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          <span className="text-soft">Your wallet</span>
          <Mono text={developer.address} />
          <form action={signOut}>
            <button type="submit" className="link cursor-pointer">
              Sign out
            </button>
          </form>
        </div>
      </header>
      <main>{children}</main>
    </div>
  );
}
