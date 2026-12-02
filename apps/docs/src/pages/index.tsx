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

// A user signs up: their own deposit address, for good.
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

const FEATURES: { title: string; body: string; tone: 'in' | 'out' | 'neutral' }[] = [
  {
    title: 'An address per customer',
    body: 'Protocol 30 lets a contract address carry a 64-bit ID. Every customer gets a W address of their own on one smart account: no memos, no sweeping, no account per user.',
    tone: 'in',
  },
  {
    title: 'Every event, booked once',
    body: 'The ledger reads the token events and books each one exactly once, with its webhook, in one database transaction. Reading a ledger again credits nothing twice.',
    tone: 'in',
  },
  {
    title: 'Books checked against the chain',
    body: 'Balances are compared at the same ledger, and every event with the one that was booked. If they differ, payouts stop until a person has looked.',
    tone: 'neutral',
  },
  {
    title: 'Limits on the chain',
    body: "The server's key can only pay out listed assets, up to limits per payment and per window that the chain enforces. A guardian can freeze the pool.",
    tone: 'out',
  },
];

const STEPS = [
  ['Deposit', 'A user pays their W address. The pool receives it; the event carries their ID.'],
  ['Book', 'MuxLedger reads the event, credits the user, and sends deposit.credited.'],
  ['Move', 'Users pay each other inside the books: instantly, for free.'],
  ['Pay out', 'Your app asks for a payout. It is signed only after books and chain agree.'],
];

export default function Home(): ReactNode {
  const diagram = useBaseUrl('/architecture.svg');
  return (
    <Layout
      title="Virtual accounts for Stellar smart accounts"
      description="MuxLedger gives every customer of a business their own Stellar deposit address on one smart account, keeps the books, checks them against the chain, and pays out within on-chain limits."
    >
      <header className={styles.hero}>
        <div className={styles.glow} aria-hidden="true" />
        <div className="container">
          <p className={styles.kicker}>
            <span className={styles.dot} /> Built on Stellar Protocol 30
          </p>
          <Heading as="h1" className={styles.title}>
            One smart account. A <span className={styles.w}>W</span> address for every user.
          </Heading>
          <p className={styles.lead}>
            MuxLedger gives every customer of your app their own deposit address, knows whose money
            is whose, checks its books against the chain, and pays out within limits the chain
            enforces.
          </p>
          <div className={styles.actions}>
            <Link className="button button--primary button--lg" to="/docs/quickstart">
              Quickstart
            </Link>
            <Link className="button button--secondary button--lg" to="/docs/architecture">
              How it works
            </Link>
          </div>
          <div className={styles.install}>
            <code>npm install @muxledger/sdk@beta</code>
            <p className={styles.agent}>
              Building with an AI agent?{' '}
              <Link to="/docs/agent-skills">Give it the MuxLedger skill</Link>.
            </p>
          </div>
        </div>
      </header>

      <main>
        <section className={styles.section}>
          <div className="container">
            <div className={styles.features}>
              {FEATURES.map((f) => (
                <div key={f.title} className={`${styles.feature} ${styles[f.tone]}`}>
                  <Heading as="h3">{f.title}</Heading>
                  <p>{f.body}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className={styles.section}>
          <div className={`container ${styles.split}`}>
            <div>
              <Heading as="h2">A few calls from your server</Heading>
              <p>
                Create a customer when a user signs up, show their address, listen for webhooks, and
                ask for payouts. Amounts are integers in the smallest unit. Every call that changes
                something carries an idempotency key, so it can be repeated after a crash.
              </p>
              <ol className={styles.steps}>
                {STEPS.map(([title, body]) => (
                  <li key={title}>
                    <strong>{title}.</strong> {body}
                  </li>
                ))}
              </ol>
              <Link to="/docs/guides">Read the guides →</Link>
            </div>
            <CodeBlock language="ts" className={styles.code}>
              {EXAMPLE}
            </CodeBlock>
          </div>
        </section>

        <section className={styles.section}>
          <div className="container">
            <Heading as="h2" className={styles.center}>
              How the money moves
            </Heading>
            <img
              className={styles.diagram}
              src={diagram}
              alt="A user pays their W address; the pool receives it and the token event carries their ID; MuxLedger reads it, books it, checks books against the chain, and signs payouts with one nonce each."
              width={1600}
              height={900}
            />
          </div>
        </section>

        <section className={styles.section}>
          <div className={`container ${styles.status}`}>
            <Heading as="h2">Where it stands</Heading>
            <p>
              MuxLedger runs on Testnet and has not been audited. The code, the tests, and what was
              found along the way are open: read <Link to="/docs/security">Security</Link>,{' '}
              <Link to="/docs/verified">Verified facts</Link> and{' '}
              <Link to="/docs/testing">Testing</Link>, and try to break it.
            </p>
          </div>
        </section>
      </main>
    </Layout>
  );
}
