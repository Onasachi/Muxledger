import { MuxLedgerError } from '@muxledger/sdk';
import type { Metadata } from 'next';
import { ActionForm } from '@/components/action-form';
import { Banner, Figure, Figures, Mono, Page, Section } from '@/components/ui';
import { api } from '@/lib/api';
import { formatAmount } from '@/lib/format';
import { setFeesPaidBy } from '../accounts/actions';

export const metadata: Metadata = { title: 'Fees' };

export default async function Fees() {
  const mux = await api();
  const fees = await mux.feeAccount.get().catch((error: unknown) => {
    if (error instanceof MuxLedgerError && (error.status === 503 || error.status === 404)) {
      return error.status;
    }
    throw error;
  });
  return (
    <Page
      title="Fees"
      intro="Every transaction on Stellar pays a small network fee, in XLM. Your fee account pays what your customers do, or they pay it themselves: you choose."
    >
      {fees === 503 ? (
        <Banner tone="warn" title="This server offers no such accounts">
          It has no signing page (SIGNING_PAGE_URL). See docs/self-custody.md.
        </Banner>
      ) : fees === 404 ? (
        <Banner tone="warn" title="Your fee account is being made">
          It is made within a minute of your business. Reload in a moment.
        </Banner>
      ) : (
        <>
          <Figures columns={2}>
            <Figure
              label="Fee account"
              note="Testnet gives it 10,000 XLM; elsewhere, you send it XLM"
            >
              {formatAmount(fees.balance, 7)} XLM
            </Figure>
            <Figure
              label="Network fees of payments"
              note={
                fees.paid_by === 'customer'
                  ? 'from their own accounts; making accounts stays yours'
                  : 'from your fee account'
              }
            >
              {fees.paid_by === 'customer' ? 'Customers pay' : 'You pay'}
            </Figure>
          </Figures>
          <div className="text-sm">
            <p className="label mb-1">Its address: send XLM here</p>
            <Mono text={fees.address} full />
          </div>
          <Section title="Who pays the network fees">
            <ul className="grid max-w-2xl list-disc gap-1 pl-5 text-sm text-soft">
              <li>
                <strong className="text-ink">You</strong>: your fee account pays for everything that
                your customers do. A payment costs a fraction of an XLM, making an account about 1.
              </li>
              <li>
                <strong className="text-ink">Your customers</strong>: they pay the fees of what they
                pay out, from their own account: with a passkey, they pay it back in XLM with the
                same approval; a wallet pays its own. Making accounts and adding backup devices stay
                yours.
              </li>
            </ul>
            <ActionForm
              action={setFeesPaidBy}
              idempotencyKey={crypto.randomUUID()}
              submit="Save"
              className="flex max-w-xl flex-wrap items-end gap-2"
            >
              <label className="grid gap-1.5 text-sm font-medium" htmlFor="paid_by">
                Who pays
                <select id="paid_by" name="paid_by" className="input" defaultValue={fees.paid_by}>
                  <option value="business">You, from your fee account</option>
                  <option value="customer">Your customers, from their accounts</option>
                </select>
              </label>
            </ActionForm>
          </Section>
          <p className="max-w-2xl text-sm text-soft">
            Below 50 XLM you get a <code>fees.low</code> webhook, once a day. With none left,
            nothing is signed for your customers until there is again. The fee account can pay fees
            and nothing else: it has no say over anybody’s money.
          </p>
        </>
      )}
    </Page>
  );
}
