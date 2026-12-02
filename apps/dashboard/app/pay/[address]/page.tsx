import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Lockup } from '@/components/logo';
import { Mono } from '@/components/ui';
import { networkName } from '@/lib/format';
import { payInfo } from '@/lib/pay';
import { PayForm } from './pay-form';

export const metadata: Metadata = { title: 'Pay' };
export const dynamic = 'force-dynamic';

export default async function Pay({
  params,
  searchParams,
}: {
  params: Promise<{ address: string }>;
  searchParams: Promise<{ asset?: string; amount?: string }>;
}) {
  const { address } = await params;
  const { asset, amount } = await searchParams;
  const info = await payInfo(address);
  if (!info) notFound();
  return (
    <main className="mx-auto max-w-lg px-6 py-12">
      <p className="label">{networkName(info.network_passphrase)}</p>
      <h1 className="mt-2 text-[2rem] leading-10 font-semibold tracking-[-0.02em]">
        Pay {info.name}
      </h1>
      <div className="mt-6 border border-ink bg-sheet p-5">
        <PayForm
          info={info}
          asset={String(asset ?? '').slice(0, 100)}
          amount={String(amount ?? '').slice(0, 60)}
        />
      </div>
      <section className="mt-8">
        <h2 className="label">Or send from your wallet</h2>
        <p className="mt-2 text-sm text-soft">
          If your wallet accepts addresses that start with W, send to this one. It belongs to you
          alone, so no memo is needed. Do not send to a C address instead: it would arrive without
          your name on it.
        </p>
        <p className="mt-3">
          <Mono text={info.address_w} full />
        </p>
      </section>
      <footer className="mt-12 flex items-center gap-2 border-t border-line pt-4 text-sm text-soft">
        Deposits are booked by <Lockup size="sm" />
      </footer>
    </main>
  );
}
