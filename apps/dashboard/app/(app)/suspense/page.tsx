import type { Metadata } from 'next';
import Link from 'next/link';
import { AssignForm } from '@/components/assign-form';
import { Amount, Mono, Page, Pager, Table, TxLink } from '@/components/ui';
import { api, decimals, pooledOnly, status } from '@/lib/api';
import { formatTime, SUSPENSE_REASONS } from '@/lib/format';
import { assignSuspense } from '../actions';

export const metadata: Metadata = { title: 'Suspense' };

export default async function Suspense({
  searchParams,
}: {
  searchParams: Promise<{ view?: string; cursor?: string }>;
}) {
  await pooledOnly();
  const { view, cursor } = await searchParams;
  const assigned = view === 'assigned';
  const mux = await api();
  const [state, page, decimalsOf] = await Promise.all([
    status(),
    mux.suspense.list({
      limit: 50,
      status: assigned ? 'assigned' : 'open',
      ...(cursor && { cursor }),
    }),
    decimals(),
  ]);
  return (
    <Page
      title="Suspense"
      intro="Deposits that arrived in the pool but could not be credited to anyone. Assigning one credits it for good; corrections are new entries."
    >
      <div>
        <nav aria-label="Filter" className="mb-3 flex gap-4 text-sm">
          <Link href="/suspense" className={assigned ? 'link' : 'font-semibold'}>
            to assign
          </Link>
          <Link href="/suspense?view=assigned" className={assigned ? 'font-semibold' : 'link'}>
            assigned
          </Link>
        </nav>
        <Table
          rows={page.data}
          rowKey={(s) => s.suspense_id}
          empty={assigned ? 'Nothing has been assigned yet.' : 'Every deposit has an owner.'}
          columns={[
            { head: 'Arrived', cell: (s) => formatTime(s.closed_at) },
            {
              head: 'Amount',
              align: 'right',
              cell: (s) => (
                <Amount units={s.amount} decimals={decimalsOf(s.asset_contract)} asset={s.asset} />
              ),
            },
            {
              head: 'Why',
              cell: (s) => (
                <>
                  {SUSPENSE_REASONS[s.reason] ?? s.reason}
                  {s.muxed_id !== null && <span className="block text-soft">ID {s.muxed_id}</span>}
                </>
              ),
            },
            { head: 'From', cell: (s) => (s.from ? <Mono text={s.from} /> : 'the issuer') },
            {
              head: 'Transaction',
              cell: (s) => <TxLink hash={s.tx_hash} passphrase={state.network_passphrase} />,
            },
            {
              head: assigned ? 'Assigned to' : 'Assign to',
              cell: (s) =>
                assigned ? (
                  <Link className="link" href={`/customers/${s.customer_id}`}>
                    customer
                  </Link>
                ) : (
                  <AssignForm
                    action={assignSuspense}
                    idempotencyKey={crypto.randomUUID()}
                    suspenseId={s.suspense_id}
                  />
                ),
            },
          ]}
        />
        <Pager next={page.next_cursor} params={assigned ? { view: 'assigned' } : {}} />
      </div>
    </Page>
  );
}
