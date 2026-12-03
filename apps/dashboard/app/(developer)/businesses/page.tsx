import type { Metadata } from 'next';
import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { Panel } from '@/components/console';
import { Badge, Mono, Table } from '@/components/ui';
import { docsUrl } from '@/lib/docs';
import { formatTime } from '@/lib/format';
import { asDeveloper } from '@/lib/onboarding';
import { createBusiness } from './actions';

export const metadata: Metadata = { title: 'Your businesses' };

/** What there is to know before the first call. */
const CONCEPTS = [
  [
    'Pooled account',
    'One account on Stellar holds the money of all the customers of a business. Your wallet owns it, and only your wallet can change its rules.',
  ],
  [
    'Customers',
    'Your backend makes a customer for each of your users. Each gets a deposit address of their own (W…) that pays into the pooled account, and never changes.',
  ],
  [
    'Books',
    "MuxLedger credits every deposit to its customer's balance, moves balances between customers when you say so, and checks its books against Stellar all the time.",
  ],
  [
    'Payouts',
    "Your backend asks for a payout from a customer's balance. MuxLedger signs it with the payout key of the business, and the pooled account checks it against its limits before any money leaves.",
  ],
  [
    'API keys and scopes',
    'Your backend calls the API with a key. Its scopes say what it may do: read, write (the books), withdraw (send money out).',
  ],
  ['Webhooks', 'Your server hears about every deposit and every payout as it happens.'],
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
          A business is a pooled account on Stellar Testnet, with its own customers, API keys and
          webhooks. Your wallet owns each one, and MuxLedger keeps its books.
        </p>
      </header>

      <Table
        rows={data}
        rowKey={(b) => b.id}
        empty="None yet. Make your first one below: it takes about a minute."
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
          {
            head: '',
            align: 'right',
            cell: (b) => (
              <Link className="link text-sm" href={`/businesses/${b.id}`}>
                Keys, webhooks and limits →
              </Link>
            ),
          },
        ]}
      />

      <Panel
        id="make"
        title="Make a business"
        description="About a minute, and nothing to pay: MuxLedger pays the fees on Testnet."
      >
        <ol className="grid max-w-prose list-decimal gap-1.5 pl-5 text-sm text-soft">
          <li>
            A pooled account is deployed on Stellar Testnet. Your wallet is its owner, and its
            guardian.
          </li>
          <li>
            MuxLedger makes a payout key for this business alone. The account accepts its signature
            only for payouts within limits that the account itself enforces.
          </li>
          <li>From then on, the account accepts XLM and USDC, and your backend can use it.</li>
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
        description="Virtual accounts for Stellar: one account on the chain for a business, and an account in the books for each of its customers."
        footer={
          <>
            More in the{' '}
            <a className="link" href={docsUrl('architecture')} target="_blank" rel="noreferrer">
              architecture
            </a>{' '}
            and the{' '}
            <a className="link" href={docsUrl('quickstart')} target="_blank" rel="noreferrer">
              Quickstart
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
