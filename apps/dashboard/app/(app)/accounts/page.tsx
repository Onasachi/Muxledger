import { MuxLedgerError } from '@muxledger/sdk';
import type { Metadata } from 'next';
import Link from 'next/link';
import { LinkForm } from '@/components/link-form';
import { Banner, Mono, Page, Pager, Section, Status, Table } from '@/components/ui';
import { api } from '@/lib/api';
import { formatTime } from '@/lib/format';
import { createAccount } from './actions';

export const metadata: Metadata = { title: 'Accounts' };

const KINDS = { passkey: 'Passkey', wallet: 'Wallet', none: 'Not made yet' } as const;

export default async function Accounts({
  searchParams,
}: {
  searchParams: Promise<{ kind?: string; cursor?: string }>;
}) {
  const { kind, cursor } = await searchParams;
  const shown = kind === 'passkey' || kind === 'wallet' || kind === 'none' ? kind : undefined;
  const mux = await api();
  const page = await mux.accounts
    .list({ limit: 50, ...(shown && { kind: shown }), ...(cursor && { cursor }) })
    .catch((error: unknown) => {
      if (error instanceof MuxLedgerError && error.status === 503) return null;
      throw error;
    });
  return (
    <Page
      title="Accounts"
      intro="Accounts that your customers hold themselves. They make them on the signing page, with a passkey or their own wallet, and nobody else can move what they hold: not you, and not MuxLedger."
    >
      {page === null ? (
        <Banner tone="warn" title="This server offers no such accounts">
          It has no signing page (SIGNING_PAGE_URL). See docs/self-custody.md.
        </Banner>
      ) : (
        <>
          <nav aria-label="Kind" className="flex flex-wrap gap-2 text-sm">
            <Link className={shown ? 'link' : 'font-semibold'} href="/accounts">
              All
            </Link>
            {Object.entries(KINDS).map(([key, label]) => (
              <Link
                key={key}
                className={shown === key ? 'font-semibold' : 'link'}
                href={`/accounts?kind=${key}`}
              >
                {label}
              </Link>
            ))}
          </nav>
          <div>
            <Table
              rows={page.data}
              rowKey={(a) => a.account_id}
              empty="No accounts yet. Ask a customer for one below."
              columns={[
                {
                  head: 'Reference',
                  cell: (a) => (
                    <Link className="link font-medium" href={`/accounts/${a.account_id}`}>
                      {a.external_ref}
                    </Link>
                  ),
                },
                { head: 'Status', cell: (a) => <Status value={a.status} /> },
                { head: 'Signs with', cell: (a) => (a.kind ? KINDS[a.kind] : '') },
                {
                  head: 'Their address',
                  cell: (a) => (a.deposit_address ? <Mono text={a.deposit_address} /> : ''),
                },
                { head: 'Asked', cell: (a) => formatTime(a.created_at) },
              ]}
            />
            <Pager next={page.next_cursor} params={shown ? { kind: shown } : {}} />
          </div>

          <Section title="Ask a customer for an account">
            <p className="max-w-2xl text-sm text-soft">
              You get a link to the signing page, where they make it. Send it only to them, as you
              would a sign-in link: whoever opens it first makes the account.
            </p>
            <LinkForm
              action={createAccount}
              idempotencyKey={crypto.randomUUID()}
              submit="Ask"
              className="grid max-w-xl gap-3"
            >
              <label className="grid gap-1.5 text-sm font-medium" htmlFor="external_ref">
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
              <label className="grid gap-1.5 text-sm font-medium" htmlFor="return_url">
                Where they go back to, afterwards{' '}
                <span className="font-normal text-soft">(optional)</span>
                <input
                  id="return_url"
                  name="return_url"
                  type="url"
                  className="input"
                  maxLength={2000}
                  placeholder="https://your-app.example/welcome"
                />
              </label>
            </LinkForm>
          </Section>
        </>
      )}
    </Page>
  );
}
