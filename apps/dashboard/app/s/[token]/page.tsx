import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { Lockup } from '@/components/logo';
import { Refresh } from '@/components/refresh';
import { explorerUrl, formatAmount, networkName, shorten } from '@/lib/format';
import { networkPassphrase, type RequestView, viewRequest } from '@/lib/sign';
import { AccountCheck } from './account-check';
import { SignFlow } from './sign-flow';

export const metadata: Metadata = { title: 'Your account', robots: { index: false } };
export const dynamic = 'force-dynamic';

/**
 * The signing page: where a customer makes an account that only they control, and approves what
 * a business asks of it. Whoever has the link may open it; only the customer's passkey or wallet
 * can do what it asks.
 */
export default async function Sign({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const view = await viewRequest(token);
  if (!view) notFound();
  const passphrase = networkPassphrase();
  return (
    <main className="mx-auto grid max-w-lg gap-8 px-6 py-12">
      <header className="grid gap-2">
        <p className="label">
          {view.business} · {networkName(passphrase)}
        </p>
        <h1 className="text-[2rem] leading-10 font-semibold tracking-[-0.02em]">{title(view)}</h1>
      </header>
      {view.status === 'submitted' && <Refresh seconds={3} />}
      <Body view={view} passphrase={passphrase} />
      {view.status === 'waiting' ? (
        <SignFlow token={token} view={view} />
      ) : (
        <Closed view={view} token={token} />
      )}
      <footer className="grid gap-3 border-t border-line pt-4 text-sm text-soft">
        <p className="flex items-center gap-2">
          Accounts by <Lockup size="sm" />
        </p>
        <p>
          Your passkey stays on your device, and your wallet keeps its keys: this page only ever
          sees signatures. Nothing leaves your account unless you approve it here.
        </p>
      </footer>
    </main>
  );
}

function title(view: RequestView): string {
  const done = view.status === 'confirmed';
  switch (view.kind) {
    case 'set_up':
      return done ? 'Your account is ready' : 'Make your account';
    case 'add_device':
      return done ? 'Backup device added' : 'Add a backup device';
    default:
      return done ? 'Payment sent' : view.status === 'submitted' ? 'Sending…' : 'Approve a payment';
  }
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 border-t border-line py-3 sm:grid-cols-[9rem_1fr] sm:gap-4">
      <dt className="text-sm text-soft">{label}</dt>
      <dd className="min-w-0 text-sm">{children}</dd>
    </div>
  );
}

const Address = ({ text }: { text: string }) => (
  <code className="font-mono text-[13px] break-all">{text}</code>
);

function Body({ view, passphrase }: { view: RequestView; passphrase: string }) {
  const { account, payment } = view;
  if (view.kind === 'set_up' && view.status === 'waiting') {
    return (
      <p className="text-lg leading-7">
        {view.business} uses MuxLedger to give you an account on Stellar that only you control.
        Nobody else can move what it holds: not {view.business}, and not MuxLedger.
      </p>
    );
  }
  if (view.kind === 'add_device' && view.status === 'waiting') {
    return (
      <p className="text-lg leading-7">
        A backup device can approve payments too. If you lose a device, the other still reaches your
        money. {account.devices === 1 ? 'One device signs' : `${account.devices} devices sign`} for
        your account now.
      </p>
    );
  }
  const tx = view.tx_hash ? explorerUrl(passphrase, 'tx', view.tx_hash) : null;
  return (
    <dl className="border-b border-line">
      {payment && (
        <>
          <Fact label="Amount">
            <span className="text-2xl font-semibold tabular-nums">
              {formatAmount(payment.amount, payment.asset.decimals)} {payment.asset.code}
            </span>
            {payment.asset.issuer && (
              <span className="mt-1 block text-soft">
                Issued by <Address text={shorten(payment.asset.issuer, 6, 6)} />
              </span>
            )}
          </Fact>
          <Fact label="To">
            <Address text={payment.destination} />
          </Fact>
        </>
      )}
      {account.address && (
        <Fact label={payment ? 'From your account' : 'Your account'}>
          <Address text={account.address} />
          <span className="mt-1 block text-soft">
            {account.kind === 'passkey'
              ? `Signs with your passkey${account.devices > 1 ? `, on ${account.devices} devices` : ''}.`
              : 'Your wallet’s own account. Your wallet signs.'}
          </span>
        </Fact>
      )}
      {!payment && account.deposit_address && (
        <Fact label="Your address, to be paid at">
          <Address text={account.deposit_address} />
          <span className="mt-1 block text-soft">
            Your account, with your number at {view.business}. What is paid here arrives in it.
          </span>
        </Fact>
      )}
      {payment?.balance != null && view.status === 'waiting' && (
        <Fact label="It holds">
          {formatAmount(payment.balance, payment.asset.decimals)} {payment.asset.code}
        </Fact>
      )}
      {payment && (
        <Fact label="Network fee">
          {payment.network_fee.paid_by === 'business' ? (
            <>Paid by {view.business}</>
          ) : payment.network_fee.amount !== null ? (
            <>
              {view.status === 'waiting' ? 'About ' : ''}
              {formatAmount(payment.network_fee.amount, 7)} XLM, from your account
            </>
          ) : view.account.kind === 'wallet' ? (
            <>Paid by you: your wallet shows how much</>
          ) : (
            <>Paid by you, in XLM, from your account</>
          )}
        </Fact>
      )}
      {view.status === 'waiting' && (
        <Fact label="Link works until">
          {new Date(view.expires_at).toUTCString().replace(' GMT', ' UTC')}
        </Fact>
      )}
      {view.tx_hash && (
        <Fact label="Transaction">
          {tx ? (
            <a className="link font-mono text-[13px] break-all" href={tx} rel="noreferrer">
              {view.tx_hash}
            </a>
          ) : (
            <Address text={view.tx_hash} />
          )}
        </Fact>
      )}
    </dl>
  );
}

function Closed({ view, token }: { view: RequestView; token: string }) {
  const offersBackup =
    view.kind === 'set_up' && view.status === 'confirmed' && view.account.kind === 'passkey';
  // (One thing to do first: a backup device, where there is none.)
  const back = view.return_url && (
    <a
      className={`${offersBackup ? 'button-quiet' : 'button'} py-3`}
      href={view.return_url}
      rel="noreferrer"
    >
      Back to {view.business}
    </a>
  );
  const nothing = view.kind === 'payment' ? 'Nothing was sent.' : 'Nothing changed.';
  const said: Record<Exclude<RequestView['status'], 'waiting'>, ReactNode> = {
    submitted: (
      <p className="border border-warn-bg bg-warn-bg px-4 py-3 text-warn">
        Your approval is on its way to the network. This page updates by itself.
      </p>
    ),
    confirmed:
      view.kind === 'payment' ? (
        <p className="text-good">Sent, as you approved.</p>
      ) : view.kind === 'add_device' ? (
        <p className="text-good">Both devices can approve payments now.</p>
      ) : null,
    failed: (
      <p>
        <span className="text-bad">This did not go through.</span> {view.error} {nothing}
      </p>
    ),
    declined: <p>You declined this payment. {nothing}</p>,
    cancelled: (
      <p>
        {view.business} called this off. {nothing}
      </p>
    ),
    expired: (
      <p>
        This link has expired. {nothing} Ask {view.business} for a new one.
      </p>
    ),
  };
  return (
    <section className="grid gap-4">
      {said[view.status as Exclude<RequestView['status'], 'waiting'>]}
      {offersBackup && (
        // Checked on the network first; a backup device only for an account that is theirs alone.
        <AccountCheck token={token}>
          <SignFlow token={token} view={view} backup />
        </AccountCheck>
      )}
      {view.status !== 'submitted' && back}
    </section>
  );
}
