import type { Metadata } from 'next';
import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { Mono, Page, Section, Table } from '@/components/ui';
import { formatTime } from '@/lib/format';
import { asDeveloper } from '@/lib/onboarding';
import { createBusiness } from './actions';

export const metadata: Metadata = { title: 'Your businesses' };

export default async function Businesses() {
  const developer = await asDeveloper();
  const { data } = await developer.businesses();
  return (
    <Page
      title="Your businesses"
      intro="Each has a pooled account of its own, on Testnet. Your wallet owns it: only your wallet can change who moves money out of it."
    >
      <Table
        rows={data}
        rowKey={(b) => b.id}
        empty="None yet. Make the first one below."
        columns={[
          {
            head: 'Name',
            cell: (b) => (
              <Link className="link font-medium" href={`/businesses/${b.id}`}>
                {b.name}
              </Link>
            ),
          },
          { head: 'Pooled account', cell: (b) => <Mono text={b.account} /> },
          { head: 'Made', cell: (b) => formatTime(b.created_at) },
        ]}
      />
      <Section title="Make a business">
        <p className="mb-4 max-w-prose text-sm text-soft">
          This deploys a pooled account whose only admin is your wallet. It accepts XLM and USDC,
          and pays out within limits that the account itself enforces, signed by a key that the
          server keeps for this business alone. It takes about a minute.
        </p>
        <ActionForm
          action={createBusiness}
          idempotencyKey=""
          submit="Make the business"
          className="grid max-w-md gap-3"
        >
          <label className="grid gap-1.5 text-sm font-medium" htmlFor="name">
            Name
            <input
              id="name"
              name="name"
              required
              maxLength={100}
              className="input"
              placeholder="Acme"
            />
          </label>
        </ActionForm>
      </Section>
    </Page>
  );
}
