import Link from 'next/link';
import { signOut } from '@/app/login/actions';
import { Lockup } from '@/components/logo';
import { Nav } from '@/components/nav';
import { TenantProvider } from '@/components/tenant';
import { Banner, Mono } from '@/components/ui';
import { status } from '@/lib/api';
import { networkName } from '@/lib/format';
import { developerSession } from '@/lib/session';

export const dynamic = 'force-dynamic';

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const { tenant, network_passphrase, withdrawals, open, ingestion } = await status();
  const developer = await developerSession();
  const behind = ingestion.lag ?? 0;
  return (
    <div className="mx-auto max-w-7xl md:grid md:grid-cols-[13rem_minmax(0,1fr)]">
      <aside className="border-line p-4 max-md:border-b md:min-h-dvh md:border-r md:p-6">
        <div className="mb-4 flex items-start justify-between gap-4">
          <div>
            <Lockup size="md" />
            <p className="mt-5 font-semibold">{tenant.name}</p>
            <p className="label mt-0.5">{networkName(network_passphrase)}</p>
          </div>
          <form action={signOut} className="md:hidden">
            <button type="submit" className="link cursor-pointer text-sm">
              Sign out
            </button>
          </form>
        </div>
        <Nav
          pooled={Boolean(tenant.account)}
          counts={{
            '/withdrawals': open.withdrawals,
            '/suspense': open.suspense,
            '/webhooks': open.failed_webhooks,
          }}
        />
        <div className="mt-6 hidden text-sm text-soft md:block">
          {tenant.account && (
            <>
              <p className="label mb-1">Pooled account</p>
              <Mono text={tenant.account} />
            </>
          )}
          {developer && (
            <Link href="/businesses" className="link mt-6 block">
              Your businesses
            </Link>
          )}
          <form action={signOut} className="mt-6">
            <button type="submit" className="link cursor-pointer">
              Sign out
            </button>
          </form>
        </div>
      </aside>
      <main className="min-w-0 p-4 md:p-8">
        <div className="mb-6 grid gap-3 empty:hidden">
          {withdrawals.paused && (
            <Banner tone="bad" title="Payouts are paused">
              {withdrawals.reason}
            </Banner>
          )}
          {(ingestion.error || behind > 20) && (
            <Banner tone="warn" title={`Deposits are ${behind} ledgers behind`}>
              {ingestion.error}
            </Banner>
          )}
        </div>
        <TenantProvider id={tenant.tenant_id}>{children}</TenantProvider>
      </main>
    </div>
  );
}
