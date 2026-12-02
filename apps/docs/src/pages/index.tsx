import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';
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

// A customer signs up: their own deposit address, for good.
const customer = await mux.customers.create(
  { external_ref: 'user_8841' },
  { idempotencyKey: 'signup-8841' },
);
customer.address_w; // W...

// They withdraw 25 USDC: one call, then a webhook.
await mux.withdrawals.create(
  {
    customer_id: customer.customer_id,
    asset: 'USDC',
    amount: 250_000_000n,
    destination: 'G...',
  },
  { idempotencyKey: 'payout-9920' },
);`;

interface Row {
  ledger: string;
  customer: string;
  address: string;
  event: string;
  amount: string;
  asset: string;
  credit: boolean;
}

const ROWS: Row[] = [
  {
    ledger: '6022241',
    customer: 'ada',
    address: 'W…7Q2M',
    event: 'deposit',
    amount: '+25.00',
    asset: 'USDC',
    credit: true,
  },
  {
    ledger: '6022243',
    customer: 'bola',
    address: 'W…K4DY',
    event: 'deposit',
    amount: '+100.00',
    asset: 'XLM',
    credit: true,
  },
  {
    ledger: '6022244',
    customer: 'ada',
    address: 'W…7Q2M',
    event: 'transfer to bola',
    amount: '−5.00',
    asset: 'USDC',
    credit: false,
  },
  {
    ledger: '6022247',
    customer: 'chidi',
    address: 'W…P6TA',
    event: 'payout',
    amount: '−8.00',
    asset: 'USDC',
    credit: false,
  },
];

const FEATURES: [string, string][] = [
  [
    'A deposit address per customer',
    'Each customer gets a W address: your pooled account plus their number. No memos, no account per customer, no sweeping.',
  ],
  [
    'Every event booked once',
    'Each token event is booked with its webhook in one database transaction. Reading a ledger again credits nothing twice.',
  ],
  [
    'Reconciled with the chain',
    'Balances and every event are compared with the chain. If they differ, payouts stop until a person has looked.',
  ],
  [
    'Payouts within limits',
    "The server's key can only pay out, within per-payment and per-window limits the chain enforces. A guardian can freeze the pooled account.",
  ],
];

export default function Home(): ReactNode {
  const diagram = useBaseUrl('/architecture.png');
  return (
    <Layout
      title="One account. Every customer accounted for."
      description="MuxLedger gives each customer of your app their own Stellar deposit address on one pooled account, books every deposit once, reconciles with the chain, and pays out within on-chain limits. Self-hosted."
    >
      <header className={styles.hero}>
        <div className={`container ${styles.heroGrid}`}>
          <div>
            <p className={styles.label}>Built on Stellar Protocol 30</p>
            <Heading as="h1" className={styles.title}>
              One account. Every customer accounted for.
            </Heading>
            <p className={styles.lead}>
              MuxLedger gives each customer of your app their own deposit address on one pooled
              account, books every deposit once, reconciles its books with the chain, and pays out
              within limits the chain enforces. Self-hosted: you hold the keys, and we never hold
              funds.
            </p>
            <div className={styles.actions}>
              <Link className="button button--primary button--lg" to="/docs/quickstart">
                Quickstart
              </Link>
              <Link className="button button--secondary button--lg" to="/docs/architecture">
                How it works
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

          <figure className={styles.ledger} aria-label="An example of the books">
            <figcaption className={styles.ledgerHead}>
              <span>Books</span>
              <span>Pooled account C…NJ6D</span>
            </figcaption>
            <table>
              <thead>
                <tr>
                  <th>Ledger</th>
                  <th>Customer</th>
                  <th>Event</th>
                  <th className={styles.right}>Amount</th>
                </tr>
              </thead>
              <tbody>
                {ROWS.map((r) => (
                  <tr key={r.ledger}>
                    <td className={styles.mono}>{r.ledger}</td>
                    <td>
                      {r.customer}
                      <span className={styles.address}>{r.address}</span>
                    </td>
                    <td>{r.event}</td>
                    <td
                      className={`${styles.mono} ${styles.right} ${r.credit ? styles.credit : ''}`}
                    >
                      {r.amount} {r.asset}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className={styles.ledgerFoot}>
              <span>Reconciled at ledger 6022247</span>
              <span>books = chain</span>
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
                Create a customer when someone signs up, show their deposit address, handle the
                webhooks, and ask for payouts. Amounts are integers in the smallest unit. Every call
                that changes something carries an idempotency key, so it can be repeated after a
                crash.
              </p>
              <p>
                <Link to="/docs/guides">Read the guides</Link> ·{' '}
                <Link to="/docs/sdk">SDK reference</Link> · <Link to="/docs/api">REST API</Link>
              </p>
            </div>
            <CodeBlock language="ts" className={styles.code}>
              {EXAMPLE}
            </CodeBlock>
          </div>
        </section>

        <section className={styles.section}>
          <div className="container">
            <p className={styles.label}>How the money moves</p>
            <img
              className={styles.diagram}
              src={diagram}
              alt="A customer pays their W address; the pooled account receives it and the token event carries their number; MuxLedger books it, reconciles with the chain, and signs payouts with one nonce each."
              width={1600}
              height={900}
            />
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
              <Link to="/docs/testing">Testing</Link>, and try to break it.
            </p>
          </div>
        </section>
      </main>
    </Layout>
  );
}
