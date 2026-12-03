import { Networks } from '@stellar/stellar-sdk';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ActionForm } from '@/components/action-form';
import { CopyLine, Fact, Facts, Panel, Steps } from '@/components/console';
import { ScopeOptions } from '@/components/scope-options';
import { SecretForm } from '@/components/secret-form';
import { Badge, Mono, Table } from '@/components/ui';
import { docsUrl, publicApiUrl } from '@/lib/docs';
import { explorerUrl, formatAmount, formatTime, shorten } from '@/lib/format';
import { asDeveloper, type Key, OnboardingError } from '@/lib/onboarding';
import { createKey, openDashboard, revokeKey, rotateWebhook, setWebhook } from '../actions';

export const metadata: Metadata = { title: 'Business' };

/** The dashboard's own keys, while they last. */
const DASHBOARD_KEY = 'Dashboard session';

/** The events that most integrations handle; docs/api.md lists them all. */
const OWN_EVENTS = [
  ['account.ready', 'A customer made their account on the signing page.'],
  ['deposit.received', "Money arrived in a customer's account."],
  ['payment.confirmed', 'A payment that a customer approved landed on Stellar.'],
  ['payment.declined', 'A customer declined a payment that you asked for.'],
  ['payment.failed', "A payment will not happen. The money stays in the customer's account."],
  ['fees.low', 'Your fee account is running out of XLM, and needs more to pay network fees.'],
] as const;

/** Of a business with a pooled account, made before they were retired. */
const POOLED_EVENTS = [
  ['deposit.credited', "A deposit arrived, and was credited to a customer's balance."],
  ['deposit.suspense', 'A deposit arrived that belongs to no customer yet. It waits in suspense.'],
  ['withdrawal.confirmed', 'A payout landed on Stellar.'],
  ['withdrawal.failed', "A payout will not happen. The money stays in the customer's balance."],
  [
    'reconciliation.mismatch',
    'The books and the chain disagree. Payouts stop until somebody looks.',
  ],
  ['outflow.unexpected', 'Money left the pooled account that MuxLedger did not send.'],
] as const;

function period(seconds: number): string {
  if (seconds === 86_400) return '24 hours';
  if (seconds % 3_600 === 0) return `${seconds / 3_600} hours`;
  return `${seconds} seconds`;
}

const live = (key: Key, now: number) =>
  !key.revoked_at && (!key.expires_at || Date.parse(key.expires_at) > now);

function keyStatus(key: Key, now: number) {
  if (key.revoked_at) return <Badge tone="plain">revoked</Badge>;
  if (!live(key, now)) return <Badge tone="plain">expired</Badge>;
  return <Badge tone="good">active</Badge>;
}

export default async function BusinessPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const developer = await asDeveloper();
  const found = await developer.business(id).catch((error: unknown) => {
    if (error instanceof OnboardingError && [400, 404].includes(error.status)) return null;
    throw error;
  });
  if (!found) notFound();
  const business = found;
  const now = Date.now();
  const keys = (await developer.keys(id)).data.filter(
    (k) => k.name !== DASHBOARD_KEY || live(k, now),
  );
  const ownKeys = keys.filter((k) => k.name !== DASHBOARD_KEY && live(k, now));
  const pool = business.account;
  const accountUrl = pool && explorerUrl(Networks.TESTNET, 'contract', pool);
  const api = publicApiUrl();
  const hidden = <input type="hidden" name="business" value={id} />;

  return (
    <div className="grid gap-8">
      <nav aria-label="Breadcrumb" className="text-sm text-soft">
        <Link className="link" href="/businesses">
          Your businesses
        </Link>
        <span aria-hidden="true"> / </span>
        <span>{business.name}</span>
      </nav>

      <header className="flex flex-wrap items-start justify-between gap-6 border-b border-line pb-6">
        <div className="max-w-2xl">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-[2rem] leading-10 font-semibold tracking-[-0.02em]">
              {business.name}
            </h1>
            <Badge tone="plain">Testnet</Badge>
          </div>
          <p className="mt-2 text-soft">
            {pool
              ? "One pooled account on Stellar holds the money of all the customers of this business. MuxLedger keeps the books: each customer's balance, every deposit, every transfer and every payout."
              : 'Its customers hold their own accounts on Stellar, and only they can move what is in them. Your backend asks them, on the signing page, and MuxLedger tells your server what happens.'}
          </p>
          <p className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-soft">
            <span className="inline-flex items-center gap-2">
              Business ID <Mono text={business.id} />
            </span>
            <span>Made {formatTime(business.created_at)}</span>
          </p>
        </div>
        <div className="grid justify-items-start gap-1.5 md:justify-items-end">
          <ActionForm action={openDashboard} idempotencyKey="" submit="Open dashboard">
            {hidden}
          </ActionForm>
          <p className="max-w-60 text-sm text-soft md:text-right">
            {pool
              ? 'Its customers, deposits, payouts and reconciliation.'
              : "Its customers' accounts, their payments, and its fees."}
          </p>
        </div>
      </header>

      <section aria-labelledby="setup-title">
        <h2 id="setup-title" className="label mb-3">
          Set it up
        </h2>
        <Steps
          steps={[
            {
              title: 'Make an API key',
              text: 'Your backend calls the API with it.',
              done: ownKeys.length > 0,
            },
            {
              title: 'Add a webhook',
              text: `Your server hears about deposits and ${pool ? 'payouts' : 'payments'} as they happen.`,
              done: Boolean(business.webhook_url),
            },
            pool === null
              ? {
                  title: 'Ask a customer to make an account',
                  text: (
                    <>
                      Your backend asks for one, and sends your customer the link. They make it with
                      a passkey, or connect their own Stellar wallet. The{' '}
                      <a
                        className="link"
                        href={docsUrl('self-custody')}
                        target="_blank"
                        rel="noreferrer"
                      >
                        guide
                      </a>{' '}
                      shows each call.
                    </>
                  ),
                  done: false,
                }
              : {
                  title: 'Take a deposit, make a payout',
                  text: (
                    <>
                      Create a customer, send Testnet XLM or USDC to their deposit address, and pay
                      it out. The{' '}
                      <a
                        className="link"
                        href={docsUrl('quickstart')}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Quickstart
                      </a>{' '}
                      shows each call.
                    </>
                  ),
                  done: false,
                },
          ]}
        />
      </section>

      {pool ? (
        <>
          <Panel
            id="account"
            title="Pooled account"
            description="A smart account on Stellar that holds the money of all your customers. Each customer gets a deposit address of their own (W…) that pays into it; MuxLedger's books say whose money is whose. Your wallet owns the account."
          >
            <Facts>
              <Fact
                label="Account address"
                help="The contract on Stellar that holds the funds. Anybody can see its balance and its transactions."
              >
                <CopyLine text={pool} />
                {accountUrl && (
                  <a
                    className="link mt-1 block text-sm"
                    href={accountUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    View it on Stellar Expert
                  </a>
                )}
              </Fact>
              <Fact
                label="Owner"
                tag={<Badge tone="good">your wallet</Badge>}
                help="Only this wallet can change the rules of the account: which keys may sign payouts, the payout limits, the guardian. MuxLedger cannot, and neither can an API key."
              >
                <Mono text={developer.address} />
              </Fact>
              <Fact
                label="Guardian"
                tag={<Badge tone="good">your wallet</Badge>}
                help="Can freeze the account in an emergency, for example if a key was stolen. While it is frozen, no money leaves it, until the owner unfreezes it."
              >
                <Mono text={developer.address} />
              </Fact>
              <Fact
                label="Payout key"
                tag={<Badge tone="plain">held by MuxLedger</Badge>}
                help="Signs the payouts that your API keys ask for. The account accepts its signature only for payouts within the limits below, and it cannot change any rule. It belongs to this business alone, and your wallet can take it out of the account at any time."
              >
                {business.payout_key ? <Mono text={business.payout_key} /> : 'None'}
              </Fact>
            </Facts>
          </Panel>

          <Panel
            id="limits"
            title="Assets and payout limits"
            description="The assets that this account accepts, and the most that may leave it. The account enforces the limits on Stellar itself: a payout above them fails, whoever asks for it, even with a stolen key."
            footer="Changing a limit takes a signature of your wallet, as the owner. The dashboard cannot ask for one yet."
          >
            <Table
              rows={business.assets}
              rowKey={(a) => a.contract}
              empty="No assets."
              columns={[
                {
                  head: 'Asset',
                  cell: (a) => (
                    <div className="grid gap-0.5">
                      <span className="font-medium">{a.code}</span>
                      {!a.issuer && (
                        <span className="text-sm text-soft">Stellar's own currency</span>
                      )}
                    </div>
                  ),
                },
                {
                  head: 'Issued by',
                  cell: (a) =>
                    a.issuer ? <Mono text={a.issuer} /> : <span className="text-soft">—</span>,
                },
                {
                  head: 'Largest payout',
                  align: 'right',
                  cell: (a) =>
                    a.payout_limits ? (
                      <span className="font-mono">
                        {formatAmount(a.payout_limits.per_payout, 7)} {a.code}
                      </span>
                    ) : (
                      '—'
                    ),
                },
                {
                  head: 'Most in all',
                  align: 'right',
                  cell: (a) =>
                    a.payout_limits ? (
                      <span className="font-mono">
                        {formatAmount(a.payout_limits.per_window, 7)} {a.code}
                        <span className="block text-sm text-soft">
                          in any {period(a.payout_limits.window_seconds)}
                        </span>
                      </span>
                    ) : (
                      '—'
                    ),
                },
              ]}
            />
            <p className="mt-3 text-sm text-soft">
              Other assets sent to the account stay there, recorded, but are credited to nobody.
            </p>
          </Panel>
        </>
      ) : (
        <>
          <Panel
            id="accounts"
            title="Your customers' accounts"
            description="Each customer makes an account of their own on the signing page: with a passkey, as a smart account that only their passkeys sign for, or by connecting their own Stellar wallet. Anybody can pay into it."
          >
            <Facts>
              <Fact
                label="Who can move the money"
                tag={<Badge tone="good">your customer alone</Badge>}
                help="Every payment out of a customer's account is one that they approved on the signing page. Your API keys can ask; they cannot take. Neither can MuxLedger."
              >
                <span className="text-sm">The customer whose account it is</span>
              </Fact>
              <Fact
                label="If a customer loses their device"
                help="A customer with a passkey adds a backup device, on the signing page. Your backend asks for the link; nobody else can add one."
              >
                <span className="text-sm">Their backup device</span>
              </Fact>
              <Fact
                label="Network fees"
                help="Every transaction on Stellar pays a small fee, in XLM. Your fee account pays it, or your customers pay their own: you choose on the Fees page of the dashboard."
              >
                <span className="text-sm">Your fee account, or your customers</span>
              </Fact>
            </Facts>
          </Panel>

          <Panel
            id="assets"
            title="Assets"
            description="What your customers' accounts can hold and pay with here. MuxLedger tells your server when one of these arrives in an account."
          >
            <Table
              rows={business.assets}
              rowKey={(a) => a.contract}
              empty="No assets."
              columns={[
                {
                  head: 'Asset',
                  cell: (a) => (
                    <div className="grid gap-0.5">
                      <span className="font-medium">{a.code}</span>
                      {!a.issuer && (
                        <span className="text-sm text-soft">Stellar's own currency</span>
                      )}
                    </div>
                  ),
                },
                {
                  head: 'Issued by',
                  cell: (a) =>
                    a.issuer ? <Mono text={a.issuer} /> : <span className="text-soft">—</span>,
                },
              ]}
            />
          </Panel>
        </>
      )}

      <Panel
        id="keys"
        title="API keys"
        description="Your backend calls the MuxLedger API with an API key. Make one key for each service, with only the scopes that it needs. A key is shown once, when you make it: MuxLedger keeps only a hash of it."
        footer={
          <>
            The{' '}
            <a className="link" href={docsUrl('api')} target="_blank" rel="noreferrer">
              API reference
            </a>{' '}
            lists every call, and the scope that it needs.
          </>
        }
      >
        <Facts>
          {api && (
            <Fact label="API URL" help="Where your backend sends its requests.">
              <CopyLine text={api} />
            </Fact>
          )}
          <Fact label="How to send a key" help="On every request, as a bearer token.">
            <code className="font-mono text-[0.8125rem]">Authorization: Bearer mxl_…</code>
          </Fact>
        </Facts>

        <div className="mt-5">
          <Table
            rows={keys}
            rowKey={(k) => k.id}
            empty="No keys yet. Make the first one below."
            columns={[
              { head: 'Name', cell: (k) => <span className="font-medium">{k.name}</span> },
              {
                head: 'Key',
                cell: (k) => <code className="font-mono text-[0.8125rem]">{k.prefix}…</code>,
              },
              { head: 'Scopes', cell: (k) => k.scopes.join(', ') },
              { head: 'Made', cell: (k) => formatTime(k.created_at) },
              {
                head: 'Last used',
                cell: (k) => (k.last_used_at ? formatTime(k.last_used_at) : 'never'),
              },
              {
                head: 'Expires',
                cell: (k) =>
                  k.expires_at ? formatTime(k.expires_at) : k.revoked_at ? '—' : 'until revoked',
              },
              { head: 'Status', cell: (k) => keyStatus(k, now) },
              {
                head: '',
                cell: (k) =>
                  live(k, now) ? (
                    <ActionForm
                      action={revokeKey}
                      idempotencyKey=""
                      submit="Revoke"
                      variant="button-quiet"
                      confirm={`Revoke "${k.name}" (${shorten(k.prefix, 10, 0)})? Whatever uses it stops working, at once.`}
                    >
                      {hidden}
                      <input type="hidden" name="key" value={k.id} />
                    </ActionForm>
                  ) : null,
              },
            ]}
          />
        </div>

        <div className="mt-6 border-t border-line pt-5">
          <h3 className="font-display font-semibold">Make a key</h3>
          <SecretForm
            action={createKey}
            submit="Make the key"
            className="mt-3 grid max-w-2xl gap-4"
          >
            {hidden}
            <label className="grid gap-1.5 text-sm font-medium" htmlFor="key_name">
              Name
              <input
                id="key_name"
                name="name"
                required
                maxLength={100}
                className="input"
                placeholder="payments-backend"
              />
              <span className="font-normal text-soft">
                What uses the key, so that you know which one to revoke.
              </span>
            </label>
            <ScopeOptions pooled={pool !== null} />
            <label className="grid gap-1.5 text-sm font-medium" htmlFor="expires_in_days">
              Expires after, in days (optional)
              <input
                id="expires_in_days"
                name="expires_in_days"
                inputMode="numeric"
                pattern="[0-9]*"
                className="input max-w-40"
              />
              <span className="font-normal text-soft">
                Empty: the key works until you revoke it. A key that expires is the better choice
                for tests, and for people.
              </span>
            </label>
          </SecretForm>
        </div>
      </Panel>

      <Panel
        id="webhooks"
        title="Webhooks"
        description={
          <>
            MuxLedger tells your server what happens, as it happens. It sends each event to your
            address as a POST with a JSON body, signed with a secret in the{' '}
            <code className="font-mono">X-MuxLedger-Signature</code> header, so that you can check
            that it came from MuxLedger. An event that does not arrive is sent again, for up to 24
            hours.
          </>
        }
        footer={
          <>
            <a className="link" href={docsUrl('guides/webhooks')} target="_blank" rel="noreferrer">
              How to check the signature
            </a>
            , and every event with its fields.
          </>
        }
      >
        <Facts>
          <Fact
            label="Address"
            tag={
              business.webhook_url ? (
                <Badge tone="good">set</Badge>
              ) : (
                <Badge tone="plain">not set</Badge>
              )
            }
            help="An https address that the whole internet can reach. Until there is one, events wait, and none is lost."
          >
            {business.webhook_url ? <CopyLine text={business.webhook_url} /> : 'None yet'}
          </Fact>
          <Fact
            label="Signing secret"
            help="Your server uses it to check each webhook. A new secret replaces it, and the old one signs as well for 24 hours, so that you can switch without missing an event."
          >
            <span className="text-sm">
              {business.webhook_url
                ? 'Set. It was shown once, when you saved the address.'
                : 'Made when you save an address.'}
            </span>
          </Fact>
          <Fact
            label="Events"
            help="What your server hears about. There are a few more, rarer ones."
          >
            <ul className="grid gap-1.5">
              {(pool ? POOLED_EVENTS : OWN_EVENTS).map(([event, meaning]) => (
                <li
                  key={event}
                  className="grid gap-0.5 sm:grid-cols-[13rem_minmax(0,1fr)] sm:gap-4"
                >
                  <code className="font-mono text-[0.8125rem]">{event}</code>
                  <span className="text-sm text-soft">{meaning}</span>
                </li>
              ))}
            </ul>
          </Fact>
        </Facts>

        <div className="mt-6 grid gap-5 border-t border-line pt-5 md:grid-cols-2">
          <SecretForm action={setWebhook} submit="Save the address" className="grid gap-3">
            {hidden}
            <label className="grid gap-1.5 text-sm font-medium" htmlFor="url">
              {business.webhook_url ? 'Change the address' : 'Your address'}
              <input
                id="url"
                name="url"
                type="url"
                maxLength={2000}
                defaultValue={business.webhook_url ?? ''}
                placeholder="https://api.example.com/muxledger/webhooks"
                className="input font-mono"
              />
            </label>
          </SecretForm>
          {business.webhook_url && (
            <SecretForm
              action={rotateWebhook}
              submit="Make a new secret"
              variant="button-quiet"
              className="grid content-start gap-3"
              confirm="Make a new signing secret? The old one signs as well for 24 hours, so that you can switch."
            >
              {hidden}
              <p className="text-sm text-soft">
                If the secret may have leaked, or to change it now and then.
              </p>
            </SecretForm>
          )}
        </div>
      </Panel>
    </div>
  );
}
