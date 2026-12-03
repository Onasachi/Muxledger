import { MuxLedgerError } from '@muxledger/sdk';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Refresh } from '@/components/refresh';
import {
  Amount,
  Badge,
  Banner,
  Figure,
  Figures,
  Mono,
  Page,
  Section,
  Status,
  Table,
  TxLink,
} from '@/components/ui';
import { api, assets, status } from '@/lib/api';
import { ago, formatAmount, shorten } from '@/lib/format';

export const metadata: Metadata = { title: 'Overview' };

export default async function Overview() {
  const { tenant } = await status();
  return tenant.account ? <PooledOverview /> : <OwnOverview />;
}

/** Of a business whose customers hold their own accounts: what is in them is theirs alone. */
async function OwnOverview() {
  const mux = await api();
  // Without a signing page, this server offers no such accounts (503); a fee account is made
  // within a minute of the business (404 until then).
  const none = (error: unknown) => {
    if (error instanceof MuxLedgerError && (error.status === 503 || error.status === 404)) {
      return null;
    }
    throw error;
  };
  const [state, list, accounts, payments, fees] = await Promise.all([
    status(),
    assets(),
    mux.accounts.list({ limit: 100 }).catch(none),
    mux.payments.list({ limit: 50 }).catch(none),
    mux.feeAccount.get().catch(none),
  ]);
  const ready = accounts?.data.filter((a) => a.status === 'ready').length ?? 0;
  const waiting = payments?.data.filter((p) => p.status === 'waiting').length ?? 0;
  const polled = state.ingestion.polled_at;
  const quiet = polled === null || Date.now() - Date.parse(polled) > 120_000;
  const decimalsOf = (contract: string) =>
    list.find((a) => a.asset_contract === contract)?.decimals ?? 0;

  return (
    <Page
      title="Overview"
      intro="Your customers hold their own accounts, and only they can move what is in them. You ask for a payment; they approve or decline it on the signing page."
    >
      <Refresh seconds={10} />

      {accounts === null && (
        <Banner tone="warn" title="This server offers no such accounts">
          It has no signing page (SIGNING_PAGE_URL). See docs/self-custody.md.
        </Banner>
      )}

      <Figures>
        <Figure
          label="Customer accounts"
          note={
            <Link className="link" href="/accounts">
              {ready} ready
            </Link>
          }
        >
          {accounts?.data.length ?? 0}
          {accounts?.next_cursor ? '+' : ''}
        </Figure>
        <Figure
          label="Waiting for customers"
          note={payments?.next_cursor ? 'of the latest 50 payments' : 'payments to approve'}
        >
          {waiting}
        </Figure>
        <Figure
          label="Fee account"
          note={
            fees === null
              ? 'being made'
              : fees.paid_by === 'customer'
                ? 'your customers pay their own fees'
                : 'pays your customers’ network fees'
          }
        >
          {fees === null ? '–' : `${formatAmount(fees.balance, 7)} XLM`}
        </Figure>
        <Figure label="Deposits" note={`ledger ${state.ingestion.ledger.toLocaleString('en-US')}`}>
          {quiet ? (
            <Badge tone="warn">not read since {polled ? ago(polled) : 'ever'}</Badge>
          ) : (
            <Badge tone="good">live</Badge>
          )}
        </Figure>
      </Figures>

      <Section title="Latest payments">
        <Table
          rows={payments?.data.slice(0, 8) ?? []}
          rowKey={(p) => p.payment_id}
          empty="None yet. Ask for one on the page of an account."
          columns={[
            { head: 'Asked', cell: (p) => ago(p.created_at) },
            {
              head: 'From',
              cell: (p) => (
                <Link className="link" href={`/accounts/${p.account_id}`}>
                  {p.external_ref}
                </Link>
              ),
            },
            {
              head: 'Amount',
              align: 'right',
              cell: (p) => (
                <Amount units={p.amount} decimals={decimalsOf(p.asset_contract)} asset={p.asset} />
              ),
            },
            { head: 'Status', cell: (p) => <Status value={p.status} /> },
            {
              head: 'Transaction',
              cell: (p) =>
                p.tx_hash ? (
                  <TxLink hash={p.tx_hash} passphrase={state.network_passphrase} />
                ) : (
                  <span className="text-soft">–</span>
                ),
            },
          ]}
        />
      </Section>

      <Section title="What your customers can hold">
        <Table
          rows={list}
          rowKey={(a) => a.asset_id}
          empty="No assets are listed yet."
          columns={[
            {
              head: 'Asset',
              cell: (a) => (
                <>
                  <span className="font-semibold">{a.asset}</span>{' '}
                  {!a.enabled && <Badge tone="warn">disabled</Badge>}
                </>
              ),
            },
            {
              head: 'Issuer',
              cell: (a) => (a.issuer ? <Mono text={a.issuer} /> : 'native'),
            },
            { head: 'Contract', cell: (a) => <Mono text={a.asset_contract} /> },
          ]}
        />
      </Section>
    </Page>
  );
}

/** Of a business with a pooled account, made before they were retired. */
async function PooledOverview() {
  const mux = await api();
  const [state, list, reconciliation, recent, unlisted, ignored] = await Promise.all([
    status(),
    assets(),
    mux.reconciliation.latest(),
    mux.withdrawals.list({ limit: 8 }),
    mux.assets.unlisted(),
    mux.assets.ignored({ limit: 20 }),
  ]);
  // Codes are not unique on Stellar.
  const resultOf = (contract: string) =>
    reconciliation.data.find((r) => r.asset_contract === contract);
  const tip = state.ingestion.latest_closed_at;
  const stuck = tip !== null && Date.now() - Date.parse(tip) > 120_000;
  const decimalsOf = (contract: string) =>
    list.find((a) => a.asset_contract === contract)?.decimals ?? 0;

  return (
    <Page title="Overview">
      <Refresh seconds={10} />

      {reconciliation.status === 'stale' && (
        <Banner tone="warn" title="Nobody has compared the books with the chain lately">
          Payouts wait for it. Is the reconciler running, and is its RPC up to date?
        </Banner>
      )}
      {reconciliation.status === 'mismatch' && (
        <Banner tone="bad" title="The books do not match the chain">
          See{' '}
          <Link href="/reconciliation" className="underline">
            reconciliation
          </Link>{' '}
          before resuming payouts.
        </Banner>
      )}

      <Figures>
        <Figure
          label="Books against chain"
          note={
            reconciliation.data[0]
              ? `checked ${ago(reconciliation.data[0].checked_at)}`
              : 'not checked yet'
          }
        >
          <Status value={reconciliation.status} />
        </Figure>
        <Figure label="Deposits" note={`ledger ${state.ingestion.ledger.toLocaleString('en-US')}`}>
          {stuck ? (
            <Badge tone="bad">the RPC is stuck since {ago(tip)}</Badge>
          ) : state.ingestion.lag === null || state.ingestion.lag > 20 ? (
            <Badge tone="warn">{state.ingestion.lag ?? '?'} ledgers behind</Badge>
          ) : (
            <Badge tone="good">live</Badge>
          )}
        </Figure>
        <Figure label="Payouts under way" note={state.withdrawals.paused ? 'paused' : 'running'}>
          {state.open.withdrawals}
        </Figure>
        <Figure
          label="Deposits to assign"
          note={
            <Link className="link" href="/suspense">
              Suspense
            </Link>
          }
        >
          {state.open.suspense}
        </Figure>
      </Figures>

      <Section title="Where the money is">
        <Table
          rows={list}
          rowKey={(a) => a.asset_id}
          empty="No assets are allow-listed yet."
          columns={[
            {
              head: 'Asset',
              cell: (a) => (
                <>
                  <span className="font-semibold">{a.asset}</span>{' '}
                  {!a.enabled && <Badge tone="warn">disabled</Badge>}
                  <br />
                  <span className="text-soft">{a.issuer ? shorten(a.issuer) : 'native'}</span>
                </>
              ),
            },
            {
              head: 'Customers',
              align: 'right',
              cell: (a) => <Amount units={a.totals.customers} decimals={a.decimals} />,
            },
            {
              head: 'of which held',
              align: 'right',
              cell: (a) => <Amount units={a.totals.held} decimals={a.decimals} />,
            },
            {
              head: 'Suspense',
              align: 'right',
              cell: (a) => <Amount units={a.totals.suspense} decimals={a.decimals} />,
            },
            {
              head: 'Fees',
              align: 'right',
              cell: (a) => <Amount units={a.totals.fees} decimals={a.decimals} />,
            },
            {
              head: 'In the pool',
              align: 'right',
              cell: (a) => (
                <>
                  <Amount units={a.totals.pool} decimals={a.decimals} />
                  <br />
                  <Status value={resultOf(a.asset_contract)?.status ?? 'unknown'} />
                </>
              ),
            },
          ]}
        />
      </Section>

      <Section title="Latest payouts">
        <Table
          rows={recent.data}
          rowKey={(w) => w.withdrawal_id}
          empty="No payouts yet."
          columns={[
            { head: 'When', cell: (w) => ago(w.created_at) },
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
                <Amount units={w.amount} decimals={decimalsOf(w.asset_contract)} asset={w.asset} />
              ),
            },
            { head: 'Status', cell: (w) => <Status value={w.status} /> },
            {
              head: 'Transaction',
              cell: (w) =>
                w.tx_hash ? (
                  <TxLink hash={w.tx_hash} passphrase={state.network_passphrase} />
                ) : (
                  <span className="text-soft">{w.error?.message ?? '–'}</span>
                ),
            },
          ]}
        />
      </Section>

      {unlisted.length > 0 && (
        <Section title="Tokens that are not allow-listed">
          <p className="mb-3 max-w-prose text-sm text-soft">
            Not booked to anyone. Anyone can emit events like these for a token they made up, so
            treat names and amounts as claims.
          </p>
          <Table
            rows={unlisted}
            rowKey={(t) => t.token}
            empty=""
            columns={[
              {
                head: 'Token contract',
                cell: (t) => <code className="font-mono text-[0.8125rem]">{t.token}</code>,
              },
              {
                head: 'Claims to be',
                cell: (t) => (t.claimed_asset ? shorten(t.claimed_asset, 12, 4) : '–'),
              },
              { head: 'Events', align: 'right', cell: (t) => t.events.toLocaleString('en-US') },
              { head: 'Last seen', cell: (t) => ago(t.seen_at) },
            ]}
          />
          <h3 className="mt-6 mb-2 text-sm font-semibold text-soft">The latest of them</h3>
          <Table
            rows={ignored}
            rowKey={(e) => e.event_id}
            empty="None yet."
            columns={[
              { head: 'When', cell: (e) => ago(e.closed_at) },
              {
                head: 'Claims to be',
                cell: (e) => (e.claimed_asset ? shorten(e.claimed_asset, 12, 4) : '–'),
              },
              {
                head: 'Amount, in units',
                align: 'right',
                cell: (e) => <span className="tabular-nums">{e.amount ?? '–'}</span>,
              },
              { head: 'From', cell: (e) => (e.from ? <Mono text={e.from} /> : '–') },
              {
                head: 'To ID',
                align: 'right',
                cell: (e) => <span className="tabular-nums">{e.muxed_id ?? '–'}</span>,
              },
              {
                head: 'Transaction',
                cell: (e) => <TxLink hash={e.tx_hash} passphrase={state.network_passphrase} />,
              },
            ]}
          />
        </Section>
      )}
    </Page>
  );
}
