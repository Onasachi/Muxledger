import type { Withdrawal } from '@muxledger/sdk';
import type { Metadata } from 'next';
import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { Amount, Mono, Page, Pager, Section, Status, Table, TxLink } from '@/components/ui';
import { api, decimals, pooledOnly, status } from '@/lib/api';
import { formatTime } from '@/lib/format';
import { pauseWithdrawals, resumeWithdrawals } from '../actions';

export const metadata: Metadata = { title: 'Withdrawals' };

const FILTERS = ['all', 'pending', 'submitted', 'confirmed', 'failed'] as const;

export default async function Withdrawals({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; cursor?: string }>;
}) {
  await pooledOnly();
  const { status: filter = 'all', cursor } = await searchParams;
  const mux = await api();
  const known = FILTERS.includes(filter as never) && filter !== 'all';
  const [state, page, decimalsOf] = await Promise.all([
    status(),
    mux.withdrawals.list({
      limit: 50,
      ...(known && { status: filter as Withdrawal['status'] }),
      ...(cursor && { cursor }),
    }),
    decimals(),
  ]);

  return (
    <Page
      title="Withdrawals"
      intro="A payout is confirmed when its outflow is seen on-chain, and fails only once its signature can no longer be used."
    >
      <div>
        <nav aria-label="Filter by status" className="mb-3 flex gap-4 text-sm">
          {FILTERS.map((f) => (
            <Link
              key={f}
              href={f === 'all' ? '/withdrawals' : `/withdrawals?status=${f}`}
              aria-current={f === filter ? 'page' : undefined}
              className={f === filter ? 'font-semibold' : 'link'}
            >
              {f}
            </Link>
          ))}
        </nav>
        <Table
          rows={page.data}
          rowKey={(w) => w.withdrawal_id}
          empty="No payouts here."
          columns={[
            { head: 'Requested', cell: (w) => formatTime(w.created_at) },
            {
              head: 'Customer',
              cell: (w) => (
                <Link className="link" href={`/customers/${w.customer_id}`}>
                  {w.external_ref}
                </Link>
              ),
            },
            {
              head: 'Amount',
              align: 'right',
              cell: (w) => (
                <>
                  <Amount
                    units={w.amount}
                    decimals={decimalsOf(w.asset_contract)}
                    asset={w.asset}
                  />
                  {w.fee !== '0' && (
                    <span className="block text-soft">
                      fee <Amount units={w.fee} decimals={decimalsOf(w.asset_contract)} />
                    </span>
                  )}
                </>
              ),
            },
            { head: 'To', cell: (w) => <Mono text={w.destination} /> },
            {
              head: 'Status',
              cell: (w) => (
                <>
                  <Status value={w.status} />
                  {w.error && (
                    <span className="mt-1 block max-w-64 text-bad">{w.error.message}</span>
                  )}
                </>
              ),
            },
            {
              head: 'Transaction',
              cell: (w) =>
                w.tx_hash ? <TxLink hash={w.tx_hash} passphrase={state.network_passphrase} /> : '–',
            },
          ]}
        />
        <Pager next={page.next_cursor} params={known ? { status: filter } : {}} />
      </div>

      <Section title={state.withdrawals.paused ? 'Payouts are paused' : 'Stop all payouts'}>
        {state.withdrawals.paused ? (
          <ActionForm
            action={resumeWithdrawals}
            idempotencyKey={crypto.randomUUID()}
            submit="Resume payouts"
            confirm="Only resume once you understand why payouts were paused. Resume?"
            className="grid max-w-xl justify-items-start gap-3"
          >
            <input type="hidden" name="since" value={state.withdrawals.since ?? ''} />
            <p className="text-soft">
              {state.withdrawals.reason}
              {state.withdrawals.since && <> · since {formatTime(state.withdrawals.since)}</>}
            </p>
          </ActionForm>
        ) : (
          <ActionForm
            action={pauseWithdrawals}
            idempotencyKey={crypto.randomUUID()}
            submit="Pause payouts"
            variant="button-danger"
            className="flex max-w-xl flex-wrap items-end gap-2"
          >
            <label className="grid grow gap-1.5 text-sm font-medium" htmlFor="reason">
              Reason
              <input id="reason" name="reason" className="input" required maxLength={255} />
            </label>
          </ActionForm>
        )}
        <p className="mt-3 max-w-prose text-sm text-soft">
          Payouts that are already signed can still land. To stop those too, remove the payout rule
          from the smart account with the admin keys.
        </p>
      </Section>
    </Page>
  );
}
