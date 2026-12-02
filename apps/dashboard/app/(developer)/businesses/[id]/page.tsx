import { Networks } from '@stellar/stellar-sdk';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ActionForm } from '@/components/action-form';
import { SecretForm } from '@/components/secret-form';
import { Badge, Mono, Page, Section, Table } from '@/components/ui';
import { explorerUrl, formatAmount, formatTime, shorten } from '@/lib/format';
import { asDeveloper, type Key, OnboardingError } from '@/lib/onboarding';
import { createKey, openDashboard, revokeKey, rotateWebhook, setWebhook } from '../actions';

export const metadata: Metadata = { title: 'Business' };

/** The dashboard's own keys, while they last. */
const DASHBOARD_KEY = 'Dashboard session';

function period(seconds: number): string {
  if (seconds === 86_400) return 'a day';
  if (seconds % 3_600 === 0) return `${seconds / 3_600} hours`;
  return `${seconds} seconds`;
}

function keyStatus(key: Key, now: number) {
  if (key.revoked_at) return <Badge tone="plain">revoked</Badge>;
  if (key.expires_at && Date.parse(key.expires_at) <= now)
    return <Badge tone="plain">expired</Badge>;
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
    (k) =>
      k.name !== DASHBOARD_KEY ||
      (!k.revoked_at && (!k.expires_at || Date.parse(k.expires_at) > now)),
  );
  const accountUrl = explorerUrl(Networks.TESTNET, 'contract', business.account);
  const hidden = <input type="hidden" name="business" value={id} />;

  return (
    <Page
      title={business.name}
      intro="Testnet. Your backend uses an API key of this business; the dashboard shows its customers, deposits and payouts."
      actions={
        <ActionForm action={openDashboard} idempotencyKey="" submit="Open its dashboard">
          {hidden}
        </ActionForm>
      }
    >
      <Section title="Pooled account">
        <dl className="grid gap-px overflow-hidden border border-line bg-line sm:grid-cols-2">
          <div className="bg-sheet px-4 py-3">
            <dt className="label">Account</dt>
            <dd className="mt-1.5">
              <Mono text={business.account} full />
              {accountUrl && (
                <a className="link ml-2 text-sm" href={accountUrl} target="_blank" rel="noreferrer">
                  explorer
                </a>
              )}
            </dd>
          </div>
          <div className="bg-sheet px-4 py-3">
            <dt className="label">Owner, admin and guardian</dt>
            <dd className="mt-1.5">
              <Mono text={developer.address} />
              <p className="mt-1 text-sm text-soft">Your wallet. Its key never leaves it.</p>
            </dd>
          </div>
          <div className="bg-sheet px-4 py-3 sm:col-span-2">
            <dt className="label">Payout key, kept by the server</dt>
            <dd className="mt-1.5">
              {business.payout_key ? <Mono text={business.payout_key} /> : 'None'}
              <p className="mt-1 max-w-prose text-sm text-soft">
                Signs payouts that your API keys ask for, within the limits below, and nothing else.
                It is this business's alone. Your wallet can take it out of the account at any time.
              </p>
            </dd>
          </div>
        </dl>
      </Section>

      <Section title="Assets and payout limits">
        <Table
          rows={business.assets}
          rowKey={(a) => a.contract}
          empty="No assets."
          columns={[
            { head: 'Asset', cell: (a) => <span className="font-medium">{a.code}</span> },
            { head: 'Issuer', cell: (a) => (a.issuer ? <Mono text={a.issuer} /> : 'native') },
            {
              head: 'Per payout',
              align: 'right',
              cell: (a) =>
                a.payout_limits ? (
                  <span className="font-mono">{formatAmount(a.payout_limits.per_payout, 7)}</span>
                ) : (
                  '—'
                ),
            },
            {
              head: 'In all, per',
              align: 'right',
              cell: (a) =>
                a.payout_limits ? (
                  <span className="font-mono">
                    {formatAmount(a.payout_limits.per_window, 7)}{' '}
                    <span className="text-soft">/ {period(a.payout_limits.window_seconds)}</span>
                  </span>
                ) : (
                  '—'
                ),
            },
          ]}
        />
      </Section>

      <Section title="API keys">
        <Table
          rows={keys}
          rowKey={(k) => k.id}
          empty="None yet. Make one for your backend below."
          columns={[
            { head: 'Name', cell: (k) => <span className="font-medium">{k.name}</span> },
            {
              head: 'Starts with',
              cell: (k) => <code className="font-mono text-[0.8125rem]">{k.prefix}…</code>,
            },
            { head: 'Scopes', cell: (k) => k.scopes.join(', ') },
            { head: 'Made', cell: (k) => formatTime(k.created_at) },
            {
              head: 'Last used',
              cell: (k) => (k.last_used_at ? formatTime(k.last_used_at) : 'never'),
            },
            { head: 'Status', cell: (k) => keyStatus(k, now) },
            {
              head: '',
              cell: (k) =>
                !k.revoked_at && (!k.expires_at || Date.parse(k.expires_at) > now) ? (
                  <ActionForm
                    action={revokeKey}
                    idempotencyKey=""
                    submit="Revoke"
                    variant="button-quiet"
                    confirm={`Revoke "${k.name}" (${shorten(k.prefix, 10, 0)})? Whatever uses it stops working.`}
                  >
                    {hidden}
                    <input type="hidden" name="key" value={k.id} />
                  </ActionForm>
                ) : null,
            },
          ]}
        />
        <SecretForm action={createKey} submit="Make a key" className="mt-4 grid max-w-md gap-3">
          {hidden}
          <label className="grid gap-1.5 text-sm font-medium" htmlFor="key_name">
            Name
            <input
              id="key_name"
              name="name"
              required
              maxLength={100}
              className="input"
              placeholder="backend"
            />
          </label>
          <fieldset className="grid gap-1.5 text-sm">
            <legend className="mb-1.5 font-medium">Scopes</legend>
            {(
              [
                ['read', 'read: balances, customers, payouts'],
                ['write', 'write: customers, transfers'],
                ['withdraw', 'withdraw: ask for payouts'],
              ] as const
            ).map(([scope, label]) => (
              <label key={scope} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  name="scopes"
                  value={scope}
                  defaultChecked={scope !== 'withdraw'}
                />
                {label}
              </label>
            ))}
          </fieldset>
          <label className="grid gap-1.5 text-sm font-medium" htmlFor="expires_in_days">
            Expires after (days, optional)
            <input
              id="expires_in_days"
              name="expires_in_days"
              inputMode="numeric"
              pattern="[0-9]*"
              className="input"
            />
          </label>
        </SecretForm>
      </Section>

      <Section title="Webhook">
        <p className="mb-4 max-w-prose text-sm text-soft">
          {business.webhook_url ? (
            <>
              Events go to <code className="font-mono">{business.webhook_url}</code>, signed with a
              secret that was shown once.
            </>
          ) : (
            'No address yet: events wait, and are sent once there is one.'
          )}{' '}
          It has to be an https address that the whole internet can reach.
        </p>
        <SecretForm action={setWebhook} submit="Save the address" className="grid max-w-xl gap-3">
          {hidden}
          <label className="grid gap-1.5 text-sm font-medium" htmlFor="url">
            Address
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
            submit="New secret"
            variant="button-quiet"
            className="mt-4 grid max-w-xl gap-3"
            confirm="Make a new secret? The old one keeps signing for 24 hours, so you can switch."
          >
            {hidden}
          </SecretForm>
        )}
      </Section>
    </Page>
  );
}
