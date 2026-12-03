import type { Metadata } from 'next';
import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { Mono, Page, Pager, Section, Status, Table } from '@/components/ui';
import { api, pooledOnly } from '@/lib/api';
import { formatTime } from '@/lib/format';
import { createCustomer } from '../actions';

export const metadata: Metadata = { title: 'Customers' };

export default async function Customers({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; cursor?: string }>;
}) {
  await pooledOnly();
  const { q = '', cursor } = await searchParams;
  const mux = await api();
  const page = await mux.customers.list({
    limit: 50,
    ...(q && { search: q }),
    ...(cursor && { cursor }),
  });
  return (
    <Page
      title="Customers"
      intro="Each has one deposit address. It never changes and works for every allow-listed asset."
    >
      <search>
        <form className="flex max-w-xl gap-2">
          <label className="sr-only" htmlFor="q">
            Search customers
          </label>
          <input
            id="q"
            name="q"
            defaultValue={q}
            className="input"
            placeholder="Reference, W address, or ID"
          />
          <button type="submit" className="button-quiet">
            Search
          </button>
        </form>
      </search>

      <div>
        <Table
          rows={page.data}
          rowKey={(c) => c.customer_id}
          empty={q ? `Nobody matches "${q}".` : 'No customers yet. Create the first one below.'}
          columns={[
            {
              head: 'Reference',
              cell: (c) => (
                <Link className="link font-medium" href={`/customers/${c.customer_id}`}>
                  {c.external_ref}
                </Link>
              ),
            },
            { head: 'ID', align: 'right', cell: (c) => c.muxed_id },
            { head: 'Deposit address', cell: (c) => <Mono text={c.address_w} /> },
            { head: 'Status', cell: (c) => <Status value={c.status} /> },
            { head: 'Created', cell: (c) => formatTime(c.created_at) },
          ]}
        />
        <Pager next={page.next_cursor} params={q ? { q } : {}} />
      </div>

      <Section title="New customer">
        <ActionForm
          action={createCustomer}
          idempotencyKey={crypto.randomUUID()}
          submit="Create customer"
          className="flex max-w-xl flex-wrap items-end gap-2"
        >
          <label className="grid grow gap-1.5 text-sm font-medium" htmlFor="external_ref">
            Your reference for them
            <input
              id="external_ref"
              name="external_ref"
              className="input"
              required
              maxLength={255}
              placeholder="user_8841"
            />
          </label>
        </ActionForm>
      </Section>
    </Page>
  );
}
