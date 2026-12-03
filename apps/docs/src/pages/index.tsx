import Link from '@docusaurus/Link';
import CodeBlock from '@theme/CodeBlock';
import Heading from '@theme/Heading';
import Layout from '@theme/Layout';
import type { ReactNode } from 'react';
import styles from './index.module.css';

const EXAMPLE = `import { MuxLedger } from '@muxledger/sdk';

const mux = new MuxLedger({
  baseUrl: process.env.MUXLEDGER_URL!,
  apiKey: process.env.MUXLEDGER_API_KEY!,
});

// A customer signs up: ask for their account, and send them the link.
const { account, set_up } = await mux.accounts.create(
  { external_ref: 'user_8841' },
  { idempotencyKey: 'account-8841' },
);
set_up.url; // the signing page: a passkey, or their wallet

// Ask them for 25 USDC: they approve it, or decline it, there.
const payment = await mux.payments.create(
  account.account_id,
  { asset: 'USDC', amount: 250_000_000n, destination: 'G...' },
  { idempotencyKey: 'payment-9920' },
);
payment.url; // send them here; a webhook tells you how it ended`;

interface Row {
  ledger: string;
  event: string;
  detail: string;
  amount: string;
  credit: boolean;
}

const ROWS: Row[] = [
  {
    ledger: '6022241',
    event: 'account made',
    detail: 'with a passkey',
    amount: '',
    credit: false,
  },
  {
    ledger: '6022243',
    event: 'deposit',
    detail: 'from G…K4DY',
    amount: '+100.00 USDC',
    credit: true,
  },
  {
    ledger: '6022244',
    event: 'payment, approved',
    detail: 'to G…P6TA',
    amount: '−25.00 USDC',
    credit: false,
  },
  {
    ledger: '6022247',
    event: 'payment, declined',
    detail: 'to G…X2LQ',
    amount: '0.00 USDC',
    credit: false,
  },
];

const FEATURES: [string, string][] = [
  [
    'Accounts your customers hold',
    'Each customer makes their own: a smart account that only their passkeys sign for, or their own Stellar wallet. No seed phrase to write down.',
  ],
  [
    'You ask, they approve',
    'Your server asks for a payment. The customer sees exactly what, how much and to whom on the signing page, and approves it or declines it.',
  ],
  [
    'Network fees, as you choose',
    "Your business's fee account pays them, or your customers pay their own. A payment costs a fraction of an XLM.",
  ],
  [
    'A backup device',
    'A customer adds a second device, so that losing a phone does not lose their money. Only a passkey of the account can approve one.',
  ],
];

export default function Home(): ReactNode {
  return (
    <Layout
      title="One account. Every customer accounted for."
      description="MuxLedger lets the customers of your app hold their own Stellar accounts, made with a passkey or their wallet. Your server asks for payments; they approve each one. Self-hosted."
    >
      <header className={styles.hero}>
        <div className={`container ${styles.heroGrid}`}>
          <div>
            <p className={styles.label}>Built on Stellar</p>
            <Heading as="h1" className={styles.title}>
              One account. Every customer accounted for.
            </Heading>
            <p className={styles.lead}>
              The customers of your app hold their own accounts on Stellar, made with a passkey or
              their own wallet, and only they can move what is in them. Your server asks for
              payments; they approve each one. MuxLedger tells you what arrives, and pays the
              network fees if you like. Nobody else holds their money: not you, and not us.
            </p>
            <div className={styles.actions}>
              <Link className="button button--primary button--lg" to="/docs/self-custody">
                Get started
              </Link>
              <Link className="button button--secondary button--lg" to="/docs">
                Introduction
              </Link>
            </div>
            <p className={styles.install}>
              <code>npm install @muxledger/sdk@beta</code>
            </p>
            <p className={styles.agent}>
              Building with an AI agent?{' '}
              <Link to="/docs/agent-skills">Give it the MuxLedger skill</Link>.
            </p>
          </div>

          <figure className={styles.ledger} aria-label="An example of a customer's account">
            <figcaption className={styles.ledgerHead}>
              <span>Ada's account</span>
              <span>C…7Q2M</span>
            </figcaption>
            <table>
              <thead>
                <tr>
                  <th>Ledger</th>
                  <th>What happened</th>
                  <th className={styles.right}>Amount</th>
                </tr>
              </thead>
              <tbody>
                {ROWS.map((r) => (
                  <tr key={r.ledger}>
                    <td className={styles.mono}>{r.ledger}</td>
                    <td>
                      {r.event}
                      <span className={styles.address}>{r.detail}</span>
                    </td>
                    <td
                      className={`${styles.mono} ${styles.right} ${r.credit ? styles.credit : ''}`}
                    >
                      {r.amount || '–'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className={styles.ledgerFoot}>
              <span>Signed by Ada's passkeys</span>
              <span>nobody else can</span>
            </p>
          </figure>
        </div>
      </header>

      <main>
        <section className={styles.section}>
          <div className="container">
            <div className={styles.features}>
              {FEATURES.map(([title, body], i) => (
                <div key={title} className={styles.feature}>
                  <p className={styles.label}>{String(i + 1).padStart(2, '0')}</p>
                  <Heading as="h3">{title}</Heading>
                  <p>{body}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className={styles.section}>
          <div className={`container ${styles.split}`}>
            <div>
              <p className={styles.label}>For the server</p>
              <Heading as="h2">A few calls, each safe to repeat</Heading>
              <p>
                Ask for an account when someone signs up, send them the link, handle the webhooks,
                and ask for payments. Amounts are integers in the smallest unit. Every call that
                changes something carries an idempotency key, so it can be repeated after a crash.
              </p>
              <p>
                <Link to="/docs/self-custody">Read the guide</Link> ·{' '}
                <Link to="/docs/sdk">SDK reference</Link> · <Link to="/docs/api">REST API</Link>
              </p>
            </div>
            <CodeBlock language="ts" className={styles.code}>
              {EXAMPLE}
            </CodeBlock>
          </div>
        </section>

        <section className={`${styles.section} ${styles.last}`}>
          <div className={`container ${styles.status}`}>
            <p className={styles.label}>Status</p>
            <Heading as="h2">Beta, on Testnet, not audited</Heading>
            <p>
              The code, the tests, and what was found along the way are public: read{' '}
              <Link to="/docs/security">Security</Link>,{' '}
              <Link to="/docs/verified">Verified facts</Link> and{' '}
              <Link to="/docs/testing">Testing</Link>, and try to break it. Pooled accounts, as
              MuxLedger had them before December 2026, are retired:{' '}
              <Link to="/docs/pooled">what changed</Link>.
            </p>
          </div>
        </section>
      </main>
    </Layout>
  );
}
