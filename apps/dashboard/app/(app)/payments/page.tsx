import { MuxLedgerError } from '@muxledger/sdk';
import type { Metadata } from 'next';
import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { Amount, Banner, Mono, Page, Pager, Status, Table, TxLink } from '@/components/ui';
import { api, assets, status } from '@/lib/api';
import { formatAmount, formatTime } from '@/lib/format';
import { cancelPayment } from '../accounts/actions';

export const metadata: Metadata = { title: 'Payments' };

export default async function Payments({
  searchParams,
}: {
  searchParams: Promise<{ cursor?: string }>;
}) {
  const { cursor } = await searchParams;
  const mux = await api();
  const [page, listed, state] = await Promise.all([
    mux.payments.list({ limit: 50, ...(cursor && { cursor }) }).catch((error: unknown) => {
      if (error instanceof MuxLedgerError && error.status === 503) return null;
      throw error;
    }),
    assets(),
    status(),
  ]);
  const decimalsOf = (contract: string) =>
    listed.find((a) => a.asset_contract === contract)?.decimals ?? 0;
  return (
    <Page
      title="Payments"
      intro="What you asked your customers to pay out of their accounts. Each one they approve or decline on the signing page."
    >
      {page === null ? (
        <Banner tone="warn" title="This server offers no such accounts">
          It has no signing page (SIGNING_PAGE_URL). See docs/self-custody.md.
        </Banner>
      ) : (
        <div>
          <Table
            rows={page.data}
            rowKey={(p) => p.payment_id}
            empty="None yet. Ask for one on the page of an account."
            columns={[
              {
                head: 'Amount',
                align: 'right',
                cell: (p) => (
                  <>
                    <Amount units={p.amount} decimals={decimalsOf(p.asset_contract)} />{' '}
                    {p.asset.split(':')[0]!.replace('native', 'XLM')}
                  </>
                ),
              },
              {
                head: 'From',
                cell: (p) => (
                  <Link className="link" href={`/accounts/${p.account_id}`}>
                    {p.external_ref}
                  </Link>
                ),
              },
              { head: 'To', cell: (p) => <Mono text={p.destination} /> },
              { head: 'Status', cell: (p) => <Status value={p.status} /> },
              {
                head: 'Network fee',
                cell: (p) =>
                  p.network_fee ? `${formatAmount(p.network_fee, 7)} XLM, theirs` : 'Yours',
              },
              { head: 'Asked', cell: (p) => formatTime(p.created_at) },
              {
                head: '',
                cell: (p) =>
                  p.status === 'waiting' ? (
                    <ActionForm
                      action={cancelPayment}
                      idempotencyKey={`cancel-${p.payment_id}`}
                      submit="Call off"
                      variant="button-quiet"
                    >
                      <input type="hidden" name="payment_id" value={p.payment_id} />
                    </ActionForm>
                  ) : p.tx_hash ? (
                    <TxLink hash={p.tx_hash} passphrase={state.network_passphrase} />
                  ) : (
                    ''
                  ),
              },
            ]}
          />
          <Pager next={page.next_cursor} params={{}} />
        </div>
      )}
    </Page>
  );
}
