import type { EventDifference } from '@muxledger/sdk';
import type { Metadata } from 'next';
import { ActionForm } from '@/components/action-form';
import { Refresh } from '@/components/refresh';
import { Amount, Banner, Mono, Page, Section, Status, Table } from '@/components/ui';
import { api, assets, pooledOnly } from '@/lib/api';
import { formatTime } from '@/lib/format';
import { reconcileNow } from '../actions';

export const metadata: Metadata = { title: 'Reconciliation' };

export default async function Reconciliation() {
  await pooledOnly();
  const mux = await api();
  const [latest, history, mismatches, list] = await Promise.all([
    mux.reconciliation.latest(),
    mux.reconciliation.history({ limit: 30 }),
    mux.reconciliation.history({ limit: 20, only: 'mismatch' }),
    assets(),
  ]);
  const decimalsOf = (contract: string) =>
    list.find((a) => a.asset_contract === contract)?.decimals ?? 0;
  const part = (detail: Record<string, unknown>, name: string) => String(detail[name] ?? '0');

  return (
    <Page
      title="Reconciliation"
      intro="What the pool holds on-chain against what the books say, both at exactly the same ledger, and every event against the one that was booked."
      actions={
        <ActionForm
          action={reconcileNow}
          idempotencyKey={crypto.randomUUID()}
          submit="Check now"
          variant="button-quiet"
        />
      }
    >
      <Refresh seconds={5} />
      {latest.data.map((r) => {
        const decimals = decimalsOf(r.asset_contract);
        const errors = r.detail['errors'] as string[] | undefined;
        const events = (r.detail['events'] ?? []) as EventDifference[];
        const differ = Number(r.detail['events_that_differ'] ?? events.length);
        const row = (label: string, units: string, strong = false) => (
          <div
            className={`flex justify-between gap-6 px-4 py-2 ${strong ? 'border-t border-line font-semibold' : ''}`}
          >
            <dt className={strong ? '' : 'text-soft'}>{label}</dt>
            <dd>
              <Amount units={units} decimals={decimals} />
            </dd>
          </div>
        );
        return (
          <section key={r.asset_contract} className="border border-line bg-sheet">
            <h2 className="flex items-center justify-between border-b border-line px-4 py-3 font-semibold">
              {r.asset}
              <Status value={r.status} />
            </h2>
            <div className="grid md:grid-cols-2 md:divide-x md:divide-line">
              <dl className="py-1">
                {row('Customers', part(r.detail, 'customers'))}
                {row('Suspense', part(r.detail, 'suspense'))}
                {row('Fees', part(r.detail, 'fees'))}
                {row('Books', r.ledger_total, true)}
              </dl>
              <dl className="flex flex-col justify-end py-1">
                {row('Pool on-chain', r.on_chain)}
                {row('Difference', r.difference, true)}
              </dl>
            </div>
            <p className="border-t border-line px-4 py-2 text-sm text-soft">
              At ledger {r.ledger.toLocaleString('en-US')}, checked {formatTime(r.checked_at)}
              {r.detail['authorized'] === false && ' · the issuer has frozen this balance'}
            </p>
            {errors && errors.length > 0 && (
              <div className="p-4">
                <Banner tone="bad" title="The books disagree with themselves">
                  <ul className="list-disc pl-5">
                    {errors.map((e) => (
                      <li key={e}>{e}</li>
                    ))}
                  </ul>
                </Banner>
              </div>
            )}
            {differ > 0 && (
              <div className="grid gap-3 p-4">
                <Banner
                  tone="bad"
                  title={`${differ} ${differ === 1 ? 'event is' : 'events are'} not the same in the books and on the chain`}
                >
                  One that the two disagree about is listed twice. Look each up on an explorer
                  before anything is undone.
                </Banner>
                <Table
                  rows={events}
                  rowKey={(e) => `${e.what}:${e.event_id}:${e.direction}`}
                  empty="Nothing here."
                  columns={[
                    {
                      head: 'Only',
                      cell: (e) => (e.what === 'not_on_chain' ? 'in the books' : 'on the chain'),
                    },
                    { head: 'Event', cell: (e) => `${e.direction}, ${e.type}` },
                    {
                      head: 'Amount',
                      align: 'right',
                      cell: (e) => <Amount units={e.amount} decimals={decimals} />,
                    },
                    { head: 'ID', cell: (e) => e.muxed_id ?? 'none' },
                    {
                      head: 'Spent',
                      cell: (e) => (e.spent_nonces ? e.spent_nonces.join(', ') || 'nothing' : ''),
                    },
                    { head: 'Transaction', cell: (e) => <Mono text={e.tx_hash} /> },
                    {
                      head: 'Ledger',
                      align: 'right',
                      cell: (e) => e.ledger.toLocaleString('en-US'),
                    },
                  ]}
                />
              </div>
            )}
          </section>
        );
      })}
      {latest.data.length === 0 && <p className="text-soft">Nothing has been checked yet.</p>}

      {mismatches.length > 0 && (
        <Section title="Mismatches">
          <History rows={mismatches} decimalsOf={decimalsOf} />
        </Section>
      )}
      <Section title="Recent checks">
        <History rows={history} decimalsOf={decimalsOf} />
      </Section>
    </Page>
  );
}

function History({
  rows,
  decimalsOf,
}: {
  rows: Awaited<ReturnType<Awaited<ReturnType<typeof api>>['reconciliation']['history']>>;
  decimalsOf: (contract: string) => number;
}) {
  return (
    <Table
      rows={rows}
      rowKey={(r) => `${r.asset_contract}:${r.ledger}:${r.checked_at}`}
      empty="Nothing here."
      columns={[
        { head: 'Checked', cell: (r) => formatTime(r.checked_at) },
        { head: 'Asset', cell: (r) => r.asset },
        { head: 'Ledger', align: 'right', cell: (r) => r.ledger.toLocaleString('en-US') },
        {
          head: 'On-chain',
          align: 'right',
          cell: (r) => <Amount units={r.on_chain} decimals={decimalsOf(r.asset_contract)} />,
        },
        {
          head: 'Books',
          align: 'right',
          cell: (r) => <Amount units={r.ledger_total} decimals={decimalsOf(r.asset_contract)} />,
        },
        {
          head: 'Difference',
          align: 'right',
          cell: (r) => (
            <>
              <Amount units={r.difference} decimals={decimalsOf(r.asset_contract)} />
              {Number(r.detail['events_that_differ'] ?? 0) > 0 &&
                ` · ${r.detail['events_that_differ']} events`}
            </>
          ),
        },
        { head: 'Result', cell: (r) => <Status value={r.status} /> },
      ]}
    />
  );
}
