import type { Metadata } from 'next';
import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { Panel } from '@/components/console';
import { Badge, Mono, Table } from '@/components/ui';
import { docsUrl } from '@/lib/docs';
import { formatTime } from '@/lib/format';
import { asDeveloper, type Business } from '@/lib/onboarding';
import { createBusiness } from './actions';

export const metadata: Metadata = { title: 'Your businesses' };

/** What there is to know before the first call. */
const CONCEPTS = [
  [
    'Accounts your customers hold',
    'Each customer makes an account of their own on Stellar: with a passkey on the signing page, or by connecting their own wallet. Only they can move what is in it. Not you, and not MuxLedger.',
  ],
  [
    'Asking, not taking',
    "Your backend asks for a payment out of a customer's account. The customer approves or declines it on the signing page. Nothing leaves without them.",
  ],
  [
    'Deposits and balances',
    "Anybody can pay into a customer's account. MuxLedger tells your server what arrived, and reads what each customer holds from Stellar itself.",
  ],
  [
    'Network fees',
    'Each business has a fee account that pays its customers’ network fees, in XLM. Or your customers pay their own: you choose.',
  ],
  [
    'API keys and scopes',
    'Your backend calls the API with a key. Its scopes say what it may do: read, or write (ask your customers for accounts and payments).',
  ],
  ['Webhooks', 'Your server hears about every new account, deposit and payment as it happens.'],
] as const;

export default async function Businesses() {
  const developer = await asDeveloper();
  const { data } = await developer.businesses();
  return (
    <div className="grid gap-8">
      <header className="border-b border-line pb-6">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-[2rem] leading-10 font-semibold tracking-[-0.02em]">
            Your businesses
          </h1>
          <Badge tone="plain">Testnet</Badge>
        </div>
        <p className="mt-2 max-w-2xl text-soft">
          A business is your app on Stellar Testnet: its customers, API keys and webhooks. Its
          customers hold their own accounts. MuxLedger never holds their money, and neither do you.
        </p>
      </header>

      <Table
        rows={data}
        rowKey={(b) => b.id}
        empty="None yet. Make your first one below."
        columns={[
          {
            head: 'Name',
            cell: (b) => (
              <Link className="link font-medium" href={`/businesses/${b.id}`}>
                {b.name}
              </Link>
            ),
          },
          // Of businesses made before pooled accounts were retired.
          ...(data.some((b) => b.account)
            ? [
                {
                  head: 'Pooled account',
                  cell: (b: Business) =>
                    b.account ? (
                      <Mono text={b.account} />
                    ) : (
                      <span className="text-soft">none: customers hold their own</span>
                    ),
                },
              ]
            : []),
          { head: 'Made', cell: (b) => formatTime(b.created_at) },
          {
            head: '',
            align: 'right',
            cell: (b) => (
              <Link className="link text-sm" href={`/businesses/${b.id}`}>
                Keys and webhooks →
              </Link>
            ),
          },
        ]}
      />

      <Panel
        id="make"
        title="Make a business"
        description="Nothing to pay: on Testnet, your fee account is funded for you."
      >
        <ol className="grid max-w-prose list-decimal gap-1.5 pl-5 text-sm text-soft">
          <li>
            The business is made, with a fee account of its own that pays the network fees of what
            your customers do. You can leave those to your customers instead.
          </li>
          <li>Your backend gets an API key, and asks your customers to make their accounts.</li>
          <li>Their accounts take XLM and USDC, and only they can move what is in them.</li>
        </ol>
        <ActionForm
          action={createBusiness}
          idempotencyKey=""
          submit="Make the business"
          className="mt-5 grid max-w-md gap-3"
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
            <span className="font-normal text-soft">
              For you and your team. Your customers never see it.
            </span>
          </label>
        </ActionForm>
      </Panel>

      <Panel
        id="concepts"
        title="How MuxLedger works"
        description="Accounts on Stellar that your customers hold themselves, and an API for your backend to ask them for payments."
        footer={
          <>
            More in the{' '}
            <a className="link" href={docsUrl('self-custody')} target="_blank" rel="noreferrer">
              guide to accounts that customers hold
            </a>{' '}
            and the{' '}
            <a className="link" href={docsUrl('api')} target="_blank" rel="noreferrer">
              API reference
            </a>
            .
          </>
        }
      >
        <dl className="grid gap-x-8 gap-y-4 md:grid-cols-2">
          {CONCEPTS.map(([term, meaning]) => (
            <div key={term}>
              <dt className="font-medium">{term}</dt>
              <dd className="mt-1 text-sm text-soft">{meaning}</dd>
            </div>
          ))}
        </dl>
      </Panel>
    </div>
  );
}
