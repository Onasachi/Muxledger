import { MuxLedgerError } from '@muxledger/sdk';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ActionForm } from '@/components/action-form';
import { Amount, Mono, Page, Pager, Section, Status, Table } from '@/components/ui';
import { api, assets, pooledOnly } from '@/lib/api';
import { formatTime } from '@/lib/format';
import { setCustomerStatus } from '../../actions';

export const metadata: Metadata = { title: 'Customer' };

const REASONS: Record<string, string> = {
  deposit: 'Deposit',
  withdrawal: 'Payout',
  transfer: 'Transfer',
  fee: 'Fee',
  assignment: 'Assigned from suspense',
  outflow: 'Outflow',
  opening: 'Opening balance',
  adjust: 'Correction',
  void: 'Deposit undone',
  repayment: 'Paid back',
};

export default async function CustomerPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ cursor?: string }>;
}) {
  await pooledOnly();
  const { id } = await params;
  const { cursor } = await searchParams;
  const mux = await api();
  const customer = await mux.customers.get(id).catch((error: unknown) => {
    if (error instanceof MuxLedgerError && error.status === 404) notFound();
    throw error;
  });
  const [balances, entries, list] = await Promise.all([
    mux.customers.balances(id),
    mux.customers.entries(id, { limit: 50, ...(cursor && { cursor }) }),
    assets(),
  ]);
  const decimalsOf = (code: string) => list.find((a) => a.asset === code)?.decimals ?? 0;
  const disabled = customer.status === 'disabled';

  return (
    <Page
      title={customer.external_ref}
      actions={
        <ActionForm
          action={setCustomerStatus}
          idempotencyKey={crypto.randomUUID()}
          submit={disabled ? 'Enable' : 'Disable'}
          variant="button-quiet"
          {...(!disabled && {
            confirm: 'Deposits will go to suspense until you enable it again. Continue?',
          })}
        >
          <input type="hidden" name="customer_id" value={id} />
          <input type="hidden" name="status" value={disabled ? 'active' : 'disabled'} />
        </ActionForm>
      }
    >
      <dl className="grid gap-x-8 gap-y-2 text-sm md:grid-cols-[10rem_1fr]">
        <dt className="text-soft">Deposit address</dt>
        <dd>
          <Mono text={customer.address_w} full />
        </dd>
        <dt className="text-soft">Muxed ID</dt>
        <dd className="tabular-nums">{customer.muxed_id}</dd>
        <dt className="text-soft">Status</dt>
        <dd>
          <Status value={customer.status} />
        </dd>
        <dt className="text-soft">Customer ID</dt>
        <dd>
          <Mono text={customer.customer_id} full />
        </dd>
        <dt className="text-soft">Created</dt>
        <dd>{formatTime(customer.created_at)}</dd>
      </dl>

      <Section title="Balances">
        <Table
          rows={balances}
          rowKey={(b) => b.asset_contract}
          empty="No assets are allow-listed yet."
          columns={[
            { head: 'Asset', cell: (b) => <span className="font-semibold">{b.asset}</span> },
            {
              head: 'Balance',
              align: 'right',
              cell: (b) => <Amount units={b.balance} decimals={b.decimals} />,
            },
            {
              head: 'Held for payouts',
              align: 'right',
              cell: (b) => <Amount units={b.held} decimals={b.decimals} />,
            },
            {
              head: 'Available',
              align: 'right',
              cell: (b) => <Amount units={b.available} decimals={b.decimals} />,
            },
          ]}
        />
      </Section>

      <Section title="History">
        <Table
          rows={entries.data}
          rowKey={(e) => e.entry_id}
          empty="Nothing has happened yet."
          columns={[
            { head: 'When', cell: (e) => formatTime(e.created_at) },
            { head: 'What', cell: (e) => REASONS[e.reason] ?? e.reason },
            {
              head: 'Amount',
              align: 'right',
              cell: (e) => (
                <Amount units={e.amount} decimals={decimalsOf(e.asset)} asset={e.asset} signed />
              ),
            },
            {
              head: 'Balance after',
              align: 'right',
              cell: (e) => <Amount units={e.balance_after} decimals={decimalsOf(e.asset)} />,
            },
            { head: 'Ledger', align: 'right', cell: (e) => e.ledger ?? '–' },
          ]}
        />
        <Pager next={entries.next_cursor} params={{}} />
      </Section>
    </Page>
  );
}
