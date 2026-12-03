import { MuxLedgerError } from '@muxledger/sdk';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { LinkForm } from '@/components/link-form';
import { Amount, Mono, Page, Section, Status, Table, TxLink } from '@/components/ui';
import { api, assets, status } from '@/lib/api';
import { formatTime } from '@/lib/format';
import { askForPayment, newDeviceLink, newSetUpLink } from '../actions';

export const metadata: Metadata = { title: 'Account' };

export default async function AccountPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const mux = await api();
  const account = await mux.accounts.get(id).catch((error: unknown) => {
    if (error instanceof MuxLedgerError && error.status === 404) notFound();
    throw error;
  });
  const ready = account.status === 'ready';
  const [balances, deposits, payments, listed, state] = await Promise.all([
    ready ? mux.accounts.balances(id).catch(() => null) : Promise.resolve([]),
    ready ? mux.accounts.deposits(id, { limit: 20 }) : Promise.resolve({ data: [] }),
    mux.payments.list({ account_id: id, limit: 20 }),
    assets(),
    status(),
  ]);
  const passphrase = state.network_passphrase;
  const decimalsOf = (contract: string) =>
    listed.find((a) => a.asset_contract === contract)?.decimals ?? 0;
  const codeOf = (asset: string) => asset.split(':')[0]!.replace('native', 'XLM');

  return (
    <Page
      title={account.external_ref}
      intro={
        ready
          ? account.kind === 'passkey'
            ? 'A smart account that only their passkeys sign for. Every payment out of it, they approve.'
            : 'Their own wallet’s account. Their wallet signs every payment out of it.'
          : 'They have not made it yet: send them the link to the signing page.'
      }
    >
      <dl className="grid max-w-3xl gap-x-6 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]">
        <dt className="text-soft">Status</dt>
        <dd>
          <Status value={account.status} />
        </dd>
        {account.address && (
          <>
            <dt className="text-soft">Their address</dt>
            <dd>
              {account.deposit_address && <Mono text={account.deposit_address} full />}
              <span className="block text-soft">
                Give them this one to be paid at: their account, with their number (
                {account.muxed_id}). It all arrives in the account.
              </span>
            </dd>
            <dt className="text-soft">Account</dt>
            <dd>
              <Mono text={account.address} full />
            </dd>
            <dt className="text-soft">Signs with</dt>
            <dd>{account.kind === 'passkey' ? 'Their passkeys' : 'Their wallet'}</dd>
            <dt className="text-soft">Made</dt>
            <dd>{account.set_up_at ? formatTime(account.set_up_at) : ''}</dd>
          </>
        )}
        <dt className="text-soft">Asked</dt>
        <dd>{formatTime(account.created_at)}</dd>
      </dl>

      {!ready && (
        <Section title="A new link to make it">
          <p className="max-w-2xl text-sm text-soft">
            For when the first one expired. Whichever they use first counts.
          </p>
          <LinkForm
            action={newSetUpLink}
            idempotencyKey={crypto.randomUUID()}
            submit="New link"
            variant="button-quiet"
          >
            <input type="hidden" name="account_id" value={id} />
          </LinkForm>
        </Section>
      )}

      {ready && (
        <Section title="What it holds">
          {balances === null ? (
            <p className="text-sm text-soft">The network did not answer. Reload in a moment.</p>
          ) : (
            <Table
              rows={balances}
              rowKey={(b) => b.asset_contract}
              empty="Your business lists no assets."
              columns={[
                { head: 'Asset', cell: (b) => codeOf(b.asset) },
                {
                  head: 'Balance',
                  align: 'right',
                  cell: (b) => <Amount units={b.balance} decimals={b.decimals} />,
                },
                {
                  head: '',
                  cell: (b) =>
                    b.trustline === false ? (
                      <span className="text-soft">
                        Their wallet cannot hold it yet: no trustline
                      </span>
                    ) : (
                      ''
                    ),
                },
              ]}
            />
          )}
        </Section>
      )}

      {ready && (
        <Section title="Ask for a payment">
          <p className="max-w-2xl text-sm text-soft">
            They see exactly this on the signing page, and approve it or decline it. Nothing leaves
            their account otherwise.
          </p>
          <LinkForm
            action={askForPayment}
            idempotencyKey={crypto.randomUUID()}
            submit="Ask"
            className="grid max-w-xl gap-3"
          >
            <input type="hidden" name="account_id" value={id} />
            <div className="grid grid-cols-[1fr_auto] gap-3">
              <label className="grid gap-1.5 text-sm font-medium" htmlFor="amount">
                Amount
                <input
                  id="amount"
                  name="amount"
                  className="input"
                  inputMode="decimal"
                  required
                  placeholder="12.50"
                />
              </label>
              <label className="grid gap-1.5 text-sm font-medium" htmlFor="asset">
                Asset
                <select id="asset" name="asset" className="input" required>
                  {listed.map((a) => (
                    <option key={a.asset_contract} value={a.asset_contract}>
                      {a.asset}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="grid gap-1.5 text-sm font-medium" htmlFor="destination">
              To
              <input
                id="destination"
                name="destination"
                className="input font-mono"
                required
                placeholder="G…, M…, C… or W…"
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
              />
            </label>
          </LinkForm>
        </Section>
      )}

      {ready && account.kind === 'passkey' && (
        <Section title="A backup device">
          <p className="max-w-2xl text-sm text-soft">
            If they lose their device, a backup still reaches their money. They make a passkey on
            the new device and approve it with one that they have.
          </p>
          <LinkForm
            action={newDeviceLink}
            idempotencyKey={crypto.randomUUID()}
            submit="Ask for one"
            variant="button-quiet"
          >
            <input type="hidden" name="account_id" value={id} />
          </LinkForm>
        </Section>
      )}

      <Section title="Payments">
        <Table
          rows={payments.data}
          rowKey={(p) => p.payment_id}
          empty="None asked for yet."
          columns={[
            {
              head: 'Amount',
              align: 'right',
              cell: (p) => (
                <>
                  <Amount units={p.amount} decimals={decimalsOf(p.asset_contract)} />{' '}
                  {codeOf(p.asset)}
                </>
              ),
            },
            { head: 'To', cell: (p) => <Mono text={p.destination} /> },
            { head: 'Status', cell: (p) => <Status value={p.status} /> },
            { head: 'Asked', cell: (p) => formatTime(p.created_at) },
            {
              head: '',
              cell: (p) => (p.tx_hash ? <TxLink hash={p.tx_hash} passphrase={passphrase} /> : ''),
            },
          ]}
        />
      </Section>

      {ready && (
        <Section title="What arrived">
          <Table
            rows={deposits.data}
            rowKey={(d) => d.deposit_id}
            empty="Nothing yet. Anybody can pay into the address above."
            columns={[
              {
                head: 'Amount',
                align: 'right',
                cell: (d) => (
                  <>
                    <Amount units={d.amount} decimals={decimalsOf(d.asset_contract)} />{' '}
                    {codeOf(d.asset)}
                  </>
                ),
              },
              { head: 'From', cell: (d) => (d.from ? <Mono text={d.from} /> : 'Minted') },
              {
                head: 'Paid to',
                cell: (d) =>
                  d.to_muxed_id === null
                    ? 'The account'
                    : d.to_muxed_id === account.muxed_id
                      ? 'Their address'
                      : `Number ${d.to_muxed_id}`,
              },
              { head: 'When', cell: (d) => formatTime(d.closed_at) },
              { head: '', cell: (d) => <TxLink hash={d.tx_hash} passphrase={passphrase} /> },
            ]}
          />
        </Section>
      )}
    </Page>
  );
}
