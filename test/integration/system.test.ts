import {
  adjust,
  checkInvariants,
  failWithdrawal,
  getCursor,
  listLosses,
  rewindCursor,
  voidEvent,
} from '@muxledger/core';
import type { Customer, WebhookEvent } from '@muxledger/sdk';
import {
  DirectSubmitter,
  findEvent,
  RpcClient,
  RpcEventSource,
  type Submitter,
  simulateRead,
  sleep,
} from '@muxledger/stellar';
import { WithdrawalWorker } from '@muxledger/withdrawals';
import {
  Account,
  Address,
  Keypair,
  MuxedAccount,
  Operation,
  StrKey,
  scValToNative,
  type xdr,
} from '@stellar/stellar-sdk';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { TestAsset } from '../helpers/chain.js';
import { type Business, eventually, insist, resume, System } from '../helpers/system.js';

let system: System;
let usd: TestAsset;
let sender: Keypair;
let acme: Business;

beforeAll(async () => {
  system = await System.create(
    inject('rpcUrl'),
    inject('networkPassphrase'),
    inject('databaseUrl'),
  );
  usd = await system.chain.issueAsset('USDX', { clawback: true });
  sender = await system.chain.holder(usd, 1_000_000_000_000n);
  acme = await system.business([usd]);
  system.start();
});
afterAll(() => system?.destroy());

beforeEach(() => {
  system.rpc.down = false;
  system.rpc.loseSendResponses = 0;
  system.rpc.oldestLedger = 0;
  system.rpc.repeatPages = 0;
  system.rpc.loseTransfersFrom = [];
  system.rpc.failTransferSimulations = 0;
  system.rpc.inventDeposits = null;
  system.rpc.swapIds = null;
});

// After every scenario: the books agree with themselves and with the chain.
afterEach(async () => {
  expect(await checkInvariants(system.db)).toEqual([]);
  await reconciled(acme);
});

let refs = 0;
const customer = (b: Business = acme): Promise<Customer> =>
  b.mux.customers.create({ external_ref: `user_${Date.now()}_${++refs}` });

const deposit = (to: string, amount: bigint, from = sender) =>
  system.chain.transfer(from, usd.contract, to, amount);

const balance = async (c: Customer, b: Business = acme) =>
  (await b.mux.customers.balances(c.customer_id))[0]!;

const balanceIs = (c: Customer, amount: bigint, b: Business = acme) =>
  eventually(
    async () => (await balance(c, b)).balance === amount.toString(),
    `balance ${amount} of ${c.external_ref}`,
  );

const webhook = <T extends WebhookEvent['type']>(
  type: T,
  match: (e: Extract<WebhookEvent, { type: T }>) => boolean,
  b: Business = acme,
) =>
  eventually(
    async () =>
      b.receiver.events.find(
        (e): e is Extract<WebhookEvent, { type: T }> =>
          e.type === type && match(e as Extract<WebhookEvent, { type: T }>),
      ),
    `webhook ${type}`,
  );

async function tokenBalance(address: string): Promise<bigint> {
  const { value } = await simulateRead(system.chain.rpc, system.chain.networkPassphrase, {
    contract: usd.contract,
    method: 'balance',
    args: [new Address(address).toScVal()],
  });
  return scValToNative(value) as bigint;
}

async function reconciled(b: Business) {
  const before = new Date().toISOString();
  await b.mux.reconciliation.run();
  return eventually(async () => {
    const r = await b.mux.reconciliation.latest();
    const fresh = r.data.length > 0 && r.data.every((d) => d.checked_at > before);
    if (!fresh) {
      await b.mux.reconciliation.run();
      return false;
    }
    expect(r.data.map((d) => [d.asset, d.difference])).toEqual(r.data.map((d) => [d.asset, '0']));
    return r;
  }, 'reconciliation');
}

async function funded(amount: bigint, b: Business = acme): Promise<Customer> {
  const c = await customer(b);
  await deposit(c.address_w, amount);
  await balanceIs(c, amount, b);
  return c;
}

const withdraw = (c: Customer, amount: bigint, destination: string, b: Business = acme) =>
  b.mux.withdrawals.create({ customer_id: c.customer_id, asset: 'USDX', amount, destination });

describe('deposits', () => {
  it('to a W address are credited and announced within a few ledgers', async () => {
    const c = await customer();
    const started = Date.now();
    const { hash, ledger } = await deposit(c.address_w, 250_000_000n);
    const event = await webhook('deposit.credited', (e) => e.data.tx_hash === hash);
    expect(event.data).toMatchObject({
      customer_id: c.customer_id,
      external_ref: c.external_ref,
      asset: 'USDX',
      amount: '250000000',
      muxed_id: c.muxed_id,
      from: sender.publicKey(),
      ledger,
    });
    expect(await balance(c)).toMatchObject({ balance: '250000000', available: '250000000' });
    expect(Date.now() - started).toBeLessThan(20_000);
    const { data } = await acme.mux.customers.entries(c.customer_id);
    expect(data).toMatchObject([{ reason: 'deposit', amount: '250000000', ledger }]);
  });

  it('to the plain C address go to suspense and can be assigned', async () => {
    const c = await customer();
    const { hash } = await deposit(acme.pool.address, 42n);
    const event = await webhook('deposit.suspense', (e) => e.data.tx_hash === hash);
    expect(event.data).toMatchObject({ reason: 'no_id', amount: '42', muxed_id: null });
    await acme.mux.suspense.assign(event.data.suspense_id, { customer_id: c.customer_id });
    await balanceIs(c, 42n);
    const credited = await webhook('deposit.credited', (e) => e.data.tx_hash === hash);
    expect(credited.data.suspense_id).toBe(event.data.suspense_id);
  });

  it('paid by the issuer arrive as mint and are credited all the same', async () => {
    const c = await customer();
    await deposit(c.address_w, 77n, usd.issuer);
    await balanceIs(c, 77n);
  });

  it('of tokens that are not allow-listed are counted, not booked', async () => {
    const fake = await system.chain.issueAsset('USDX');
    const payer = await system.chain.holder(fake, 1_000n);
    const c = await customer();
    await system.chain.transfer(payer, fake.contract, c.address_w, 500n);
    const listed = await eventually(
      async () => (await acme.mux.assets.unlisted()).find((t) => t.token === fake.contract),
      'unlisted token',
    );
    expect(listed).toMatchObject({ events: 1, last_amount: '500' });
    // Same code, different issuer: worth nothing here.
    expect((await balance(c)).balance).toBe('0');
  });
});

describe('payouts', () => {
  it('to a G address are confirmed by the chain', async () => {
    const c = await funded(1_000n);
    const recipient = await system.chain.holder(usd, 0n);
    const w = await withdraw(c, 400n, recipient.publicKey());
    expect(await balance(c)).toMatchObject({ held: '400', available: '600' });
    const done = await acme.mux.withdrawals.waitFor(w.withdrawal_id, { pollMs: 200 });
    expect(done).toMatchObject({ status: 'confirmed', error: null });
    expect(await tokenBalance(recipient.publicKey())).toBe(400n);
    expect(await balance(c)).toMatchObject({ balance: '600', held: '0' });
    const event = await webhook(
      'withdrawal.confirmed',
      (e) => e.data.withdrawal_id === w.withdrawal_id,
    );
    expect(event.data.tx_hash).toBe(done.tx_hash);
    // The hash is real.
    expect((await system.chain.rpc.getTransaction(done.tx_hash!)).status).toBe('SUCCESS');
  });

  it('to a W address of another business in the same deployment settle on both sides', async () => {
    const other = await system.business([usd]);
    const [payer, payee] = [await funded(100n), await customer(other)];
    const w = await withdraw(payer, 60n, payee.address_w);
    await acme.mux.withdrawals.waitFor(w.withdrawal_id, { pollMs: 200 });
    await balanceIs(payer, 40n);
    await eventually(async () => {
      const [b] = await other.mux.customers.balances(payee.customer_id);
      return b?.balance === '60';
    }, 'credit at the other business');
    await reconciled(other);
  });

  it('to the issuer burn, and are still recognised', async () => {
    const c = await funded(50n);
    const w = await withdraw(c, 20n, usd.issuer.publicKey());
    const done = await acme.mux.withdrawals.waitFor(w.withdrawal_id, { pollMs: 200 });
    expect(done.status).toBe('confirmed');
    expect((await acme.mux.status()).withdrawals.paused).toBe(false);
  });

  it('that cannot work fail fast, with the reason, and free the hold', async () => {
    const c = await funded(5_000_000_000n);
    const stranger = await system.chain.fundedAccount();
    const cases: [string, bigint, string][] = [
      ['destination_no_trustline', 1n, stranger.publicKey()],
      // For an issued asset, an account that does not exist has no trustline either.
      ['destination_no_trustline', 1n, Keypair.random().publicKey()],
      ['transfer_limit_exceeded', 1_000_000_001n, stranger.publicKey()],
    ];
    for (const [code, amount, destination] of cases) {
      const w = await withdraw(c, amount, destination);
      const done = await acme.mux.withdrawals.waitFor(w.withdrawal_id, {
        pollMs: 200,
        timeoutMs: 30_000,
      });
      expect(done).toMatchObject({ status: 'failed', error: { code } });
      const event = await webhook(
        'withdrawal.failed',
        (e) => e.data.withdrawal_id === w.withdrawal_id,
      );
      expect(event.data.error.code).toBe(code);
    }
    expect(await balance(c)).toMatchObject({ balance: '5000000000', held: '0' });
  });

  it('to an account that requires a memo, or to nowhere, are refused', async () => {
    const c = await funded(100n);
    const exchange = await system.chain.holder(usd, 0n);
    await system.chain.send(
      exchange,
      Operation.manageData({ name: 'config.memo_required', value: '1' }),
    );
    const nowhere = StrKey.encodeContract(Keypair.random().rawPublicKey());
    for (const [destination, code] of [
      [exchange.publicKey(), 'destination_requires_memo'],
      [nowhere, 'destination_not_found'],
    ] as const) {
      const w = await withdraw(c, 10n, destination);
      const done = await acme.mux.withdrawals.waitFor(w.withdrawal_id, { pollMs: 200 });
      expect(done).toMatchObject({ status: 'failed', error: { code } });
    }
    expect(await balance(c)).toMatchObject({ balance: '100', held: '0' });

    // Its M address says whose money it is.
    const muxed = new MuxedAccount(new Account(exchange.publicKey(), '0'), '42').accountId();
    const w = await withdraw(c, 10n, muxed);
    const done = await acme.mux.withdrawals.waitFor(w.withdrawal_id, { pollMs: 200 });
    expect(done.status).toBe('confirmed');
    expect(await tokenBalance(exchange.publicKey())).toBe(10n);
  });

  it('use whichever rule allows them: small ones to anyone, large ones to the treasury', async () => {
    const b = await system.business([usd], { maxPerTransfer: 100n, maxPerWindow: 1_000n });
    const treasury = await system.chain.holder(usd, 0n);
    const anyone = await system.chain.holder(usd, 0n);
    await system.chain.addPayoutRule(b.pool, usd.contract, {
      maxPerTransfer: 50_000n,
      maxPerWindow: 50_000n,
      windowSeconds: 86_400n,
      allowedDestinations: [treasury.publicKey()],
    });
    const c = await funded(40_000n, b);
    const outcome = async (amount: bigint, destination: string) => {
      const w = await withdraw(c, amount, destination, b);
      const done = await b.mux.withdrawals.waitFor(w.withdrawal_id, { pollMs: 200 });
      return done.error?.code ?? done.status;
    };
    expect(await outcome(100n, anyone.publicKey())).toBe('confirmed');
    expect(await outcome(30_000n, treasury.publicKey())).toBe('confirmed');
    // The limit that matters to this payout is named, not the one of the other rule.
    expect(await outcome(101n, anyone.publicKey())).toBe('transfer_limit_exceeded');
    expect(await tokenBalance(treasury.publicKey())).toBe(30_000n);
  });

  it('show the transaction while they are under way', async () => {
    const c = await funded(100n);
    const recipient = await system.chain.holder(usd, 0n);
    await withSubmitter(
      () => ({
        name: 'says it sent something',
        concurrency: 1,
        async submit(_func, _auth, hooks) {
          await hooks?.onSigned?.('ab'.repeat(32));
          return { status: 'unknown', txHash: 'ab'.repeat(32), reason: 'nobody answers' };
        },
      }),
      async (worker) => {
        const w = await withdraw(c, 60n, recipient.publicKey());
        expect(w.tx_hash).toBeNull();
        const submitted = await eventually(async () => {
          await worker.processOnce();
          const now = await acme.mux.withdrawals.get(w.withdrawal_id);
          return now.status === 'submitted' && now;
        }, 'submission');
        expect(submitted.tx_hash).toBe('ab'.repeat(32));
        const done = await drive(worker, w.withdrawal_id);
        expect(done).toMatchObject({ status: 'failed', tx_hash: null });
      },
      { authTtlLedgers: 6, maxAttempts: 1 },
    );
  });

  it('survive a lost sendTransaction answer without paying twice', async () => {
    const c = await funded(100n);
    const recipient = await system.chain.holder(usd, 0n);
    system.rpc.loseSendResponses = 5; // longer than the client retries
    const w = await withdraw(c, 30n, recipient.publicKey());
    const done = await acme.mux.withdrawals.waitFor(w.withdrawal_id, { pollMs: 200 });
    expect(done.status).toBe('confirmed');
    expect(await tokenBalance(recipient.publicKey())).toBe(30n);
    await balanceIs(c, 70n);
  });

  it('are safe to request again after a timeout', async () => {
    const c = await funded(100n);
    const recipient = await system.chain.holder(usd, 0n);
    const request = {
      customer_id: c.customer_id,
      asset: 'USDX',
      amount: 25n,
      destination: recipient.publicKey(),
    };
    const ids = await Promise.all(
      Array.from(
        { length: 5 },
        async () =>
          (await acme.mux.withdrawals.create(request, { idempotencyKey: `order-${refs}` }))
            .withdrawal_id,
      ),
    );
    expect(new Set(ids).size).toBe(1);
    await acme.mux.withdrawals.waitFor(ids[0]!, { pollMs: 200 });
    expect(await tokenBalance(recipient.publicKey())).toBe(25n);
  });
});

/** Runs the withdrawal worker alone, with a submitter of our choosing. */
async function withSubmitter(
  make: (real: DirectSubmitter) => Submitter,
  run: (worker: WithdrawalWorker) => Promise<void>,
  options: { authTtlLedgers?: number; maxAttempts?: number } = {},
) {
  await system.stop();
  system.start(['api', 'ingestor', 'webhooks', 'reconciler']);
  const rpc = new RpcClient({ url: system.chain.rpcUrl });
  const real = new DirectSubmitter({
    rpc,
    networkPassphrase: system.chain.networkPassphrase,
    sources: [await system.chain.fundedAccount()],
    pollMs: 200,
  });
  const worker = new WithdrawalWorker({
    db: system.db,
    rpc,
    networkPassphrase: system.chain.networkPassphrase,
    submitter: make(real),
    signerFor: async (t) => system.signers.get(t.account)!,
    logger: pino({ level: system.config.logLevel }),
    ...options,
  });
  try {
    await run(worker);
  } finally {
    await system.stop();
    system.start();
  }
}

/** Somebody decides who bears what suspense is short of. */
/** For the only thing that is missing. */
async function charge(c: Customer, amount: bigint) {
  const missing = (await listLosses(system.db, acme.tenant.id)).filter((l) => l.short > 0n);
  expect(missing.map((l) => l.short)).toEqual([amount]);
  await system.db.tx((tx) =>
    adjust(tx, acme.tenant.id, {
      asset: 'USDX',
      from: c.customer_id,
      to: 'suspense',
      amount,
      reason: 'test',
      actor: 'cli:ops',
      for: missing[0]!.eventId,
    }),
  );
}

/** As the command line does, once the books match. */
async function cancel(id: string) {
  const unspentAt = await system.chain.rpc.getLatestLedger();
  const unmade = { unspentAt, signatureLedgers: 60 };
  const failure = { code: 'cancelled', message: 'test' };
  expect(await system.db.tx((tx) => failWithdrawal(tx, id, failure, unmade))).toBe('failed');
}

async function drive(worker: WithdrawalWorker, id: string, timeoutMs = 90_000) {
  return eventually(
    async () => {
      await worker.processOnce();
      const w = await acme.mux.withdrawals.get(id);
      return (w.status === 'confirmed' || w.status === 'failed') && w;
    },
    'withdrawal to finish',
    timeoutMs,
  );
}

describe('attacks and crashes', () => {
  it('a payout cannot be passed off as somebody else’s by naming their nonce', async () => {
    // Two customers withdraw the same amount to the same account, say at an exchange.
    const [victim, thief] = [await funded(100n), await funded(100n)];
    const exchange = await system.chain.holder(usd, 0n);
    const stranger = new DirectSubmitter({
      rpc: system.chain.rpc,
      networkPassphrase: system.chain.networkPassphrase,
      sources: [await system.chain.fundedAccount()],
      pollMs: 200,
    });
    const seen: { func: xdr.HostFunction; auth: xdr.SorobanAuthorizationEntry }[] = [];
    await withSubmitter(
      () => ({
        name: 'shows what it was given, and sends nothing',
        concurrency: 1,
        async submit(func, auth) {
          if (!seen.some((s) => s.auth.toXdr('base64') === auth.toXdr('base64')))
            seen.push({ func, auth });
          return { status: 'unknown', txHash: null, reason: 'nobody answers' };
        },
      }),
      async (worker) => {
        const theirs = await withdraw(victim, 60n, exchange.publicKey());
        const mine = await withdraw(thief, 60n, exchange.publicKey());
        await eventually(async () => {
          await worker.processOnce();
          return seen.length === 2;
        }, 'both signatures to be out');
        const [first, second] = [seen[0]!, seen[1]!];
        const { rows } = await system.db.query<{ auth_xdr: string }>(
          'SELECT auth_xdr FROM withdrawal_attempts WHERE withdrawal_id = $1',
          [theirs.withdrawal_id],
        );
        const victims = rows[0]!.auth_xdr === first.auth.toXdr('base64') ? first : second;
        const thiefs = victims === first ? second : first;

        // The thief lands their own payout, and has the victim's entry ride along. An
        // entry that nothing asks for is not looked at, so it need not even be valid.
        const sent = await system.chain.sendRaw(await system.chain.fundedAccount(), thiefs.func, [
          thiefs.auth,
          victims.auth,
        ]);
        expect(sent.status).toBe('SUCCESS');
        await eventually(
          async () => (await acme.mux.withdrawals.get(mine.withdrawal_id)).status === 'confirmed',
          'the thief’s payout to be settled as the thief’s',
        );
        expect((await acme.mux.withdrawals.get(theirs.withdrawal_id)).status).toBe('submitted');
        expect(await balance(thief)).toMatchObject({ balance: '40', held: '0' });
        expect(await balance(victim)).toMatchObject({ balance: '100', held: '60' });

        // The victim's authorization was not spent, and still works.
        expect((await stranger.submit(victims.func, victims.auth)).status).toBe('accepted');
        await eventually(
          async () => (await acme.mux.withdrawals.get(theirs.withdrawal_id)).status === 'confirmed',
          'the victim’s payout',
        );
        expect(await tokenBalance(exchange.publicKey())).toBe(120n);
        expect(await balance(victim)).toMatchObject({ balance: '40', held: '0' });
      },
    );
  });

  it('a customer who front-runs their own payout is paid once and charged once', async () => {
    const c = await funded(100n);
    const recipient = await system.chain.holder(usd, 0n);
    const thief = new DirectSubmitter({
      rpc: system.chain.rpc,
      networkPassphrase: system.chain.networkPassphrase,
      sources: [await system.chain.fundedAccount()],
      pollMs: 200,
    });
    let ours: string | undefined;
    await withSubmitter(
      (real) => ({
        name: 'front-run',
        concurrency: 1,
        async submit(func, auth, hooks) {
          // The signed entry was seen on the wire, and lands in a stranger's transaction.
          const stolen = await thief.submit(func, auth);
          expect(stolen.status).toBe('accepted');
          const outcome = await real.submit(func, auth, hooks);
          ours = outcome.status;
          return outcome;
        },
      }),
      async (worker) => {
        const w = await withdraw(c, 60n, recipient.publicKey());
        const done = await drive(worker, w.withdrawal_id);
        // Our own submission failed, and that must not matter.
        expect(ours).toBe('rejected');
        expect(done.status).toBe('confirmed');
        expect(await tokenBalance(recipient.publicKey())).toBe(60n);
        expect(await balance(c)).toMatchObject({ balance: '40', held: '0' });
        // Nothing left to withdraw twice.
        await expect(withdraw(c, 60n, recipient.publicKey())).rejects.toMatchObject({
          code: 'insufficient_funds',
        });
        expect((await acme.mux.status()).withdrawals.paused).toBe(false);
      },
    );
  });

  it('a worker that dies right after signing is resumed with the same signature', async () => {
    const c = await funded(100n);
    const recipient = await system.chain.holder(usd, 0n);
    const signatures = new Set<string>();
    let calls = 0;
    await withSubmitter(
      (real) => ({
        name: 'crash',
        concurrency: 1,
        async submit(func, auth: xdr.SorobanAuthorizationEntry, hooks) {
          signatures.add(auth.toXdr('base64'));
          if (++calls === 1) throw new Error('process killed');
          return real.submit(func, auth, hooks);
        },
      }),
      async (worker) => {
        const w = await withdraw(c, 60n, recipient.publicKey());
        await worker.processOnce();
        await system.db.query('UPDATE withdrawals SET next_attempt_at = now(), lease_until = NULL');
        const done = await drive(worker, w.withdrawal_id);
        expect(done.status).toBe('confirmed');
        expect(signatures.size).toBe(1);
        expect(await tokenBalance(recipient.publicKey())).toBe(60n);
      },
    );
  });

  it('a payout that never lands is signed again only after expiry, then fails and frees the hold', async () => {
    const c = await funded(100n);
    const recipient = await system.chain.holder(usd, 0n);
    const entries: xdr.SorobanAuthorizationEntry[] = [];
    let func: xdr.HostFunction | undefined;
    await withSubmitter(
      () => ({
        name: 'black hole',
        concurrency: 1,
        async submit(f, auth) {
          func = f;
          if (!entries.some((e) => e.toXdr('base64') === auth.toXdr('base64'))) entries.push(auth);
          return { status: 'unknown', txHash: null, reason: 'nobody answers' };
        },
      }),
      async (worker) => {
        const w = await withdraw(c, 60n, recipient.publicKey());
        const done = await drive(worker, w.withdrawal_id);
        expect(done).toMatchObject({ status: 'failed', error: { code: 'not_landed' } });
        expect(entries).toHaveLength(2);
        expect(await balance(c)).toMatchObject({ balance: '100', held: '0', available: '100' });

        // Every signature that ever left is dead: the customer cannot be paid after all.
        const late = new DirectSubmitter({
          rpc: system.chain.rpc,
          networkPassphrase: system.chain.networkPassphrase,
          sources: [await system.chain.fundedAccount()],
        });
        for (const entry of entries) {
          expect((await late.submit(func!, entry)).status).toBe('rejected');
        }
        expect(await tokenBalance(recipient.publicKey())).toBe(0n);
      },
      { authTtlLedgers: 6, maxAttempts: 2 },
    );
  });

  it('a payout that is refused by mistake is tried again, with the same signature', async () => {
    const c = await funded(100n);
    const recipient = await system.chain.holder(usd, 0n);
    const signatures = new Set<string>();
    let refusals = 0;
    await withSubmitter(
      (real) => ({
        name: 'hiccup',
        concurrency: 1,
        async submit(func, auth: xdr.SorobanAuthorizationEntry, hooks) {
          signatures.add(auth.toXdr('base64'));
          if (refusals < 2) {
            refusals += 1;
            return { status: 'rejected', code: 'simulation_failed', reason: 'a node was behind' };
          }
          return real.submit(func, auth, hooks);
        },
      }),
      async (worker) => {
        const w = await withdraw(c, 60n, recipient.publicKey());
        const done = await eventually(async () => {
          await system.db.query(
            `UPDATE withdrawal_attempts SET submitted_at = now() - interval '1 minute'`,
          );
          await system.db.query('UPDATE withdrawals SET next_attempt_at = now()');
          await worker.processOnce();
          const now = await acme.mux.withdrawals.get(w.withdrawal_id);
          return now.status === 'confirmed' && now;
        }, 'the payout');
        expect(done.error).toBeNull();
        expect(refusals).toBe(2);
        expect(signatures.size).toBe(1);
        expect(await received()).toBe(60n);
      },
    );
    async function received() {
      return tokenBalance(recipient.publicKey());
    }
  });

  it('a payout that is refused every time fails with the reason, and frees the hold', async () => {
    const c = await funded(100n);
    const recipient = await system.chain.holder(usd, 0n);
    const signatures = new Set<string>();
    await withSubmitter(
      () => ({
        name: 'always refuses',
        concurrency: 1,
        async submit(_, auth: xdr.SorobanAuthorizationEntry) {
          signatures.add(auth.toXdr('base64'));
          return { status: 'rejected', code: 'simulation_failed', reason: 'policy says no' };
        },
      }),
      async (worker) => {
        const w = await withdraw(c, 60n, recipient.publicKey());
        expect(await drive(worker, w.withdrawal_id)).toMatchObject({
          status: 'failed',
          error: { code: 'rejected', message: 'policy says no' },
        });
        expect(signatures.size).toBe(2);
        expect(await balance(c)).toMatchObject({ balance: '100', held: '0' });
        expect(await tokenBalance(recipient.publicKey())).toBe(0n);
      },
      { authTtlLedgers: 6, maxAttempts: 2 },
    );
  });

  it('a payout whose event the RPC loses is not sent again, and is repaired by rewinding', async () => {
    const c = await funded(100n);
    const recipient = await system.chain.holder(usd, 0n);
    const before = (await getCursor(system.db, acme.tenant.id, 'main')).ledgerSeq;
    const signatures = new Set<string>();
    await withSubmitter(
      (real) => ({
        name: 'real, and recorded',
        concurrency: 1,
        submit(func, auth: xdr.SorobanAuthorizationEntry, hooks) {
          signatures.add(auth.toXdr('base64'));
          return real.submit(func, auth, hooks);
        },
      }),
      async (worker) => {
        system.rpc.loseTransfersFrom = [acme.pool.address];
        const w = await withdraw(c, 60n, recipient.publicKey());
        await eventually(async () => {
          await worker.processOnce();
          return (await acme.mux.status()).withdrawals.paused;
        }, 'the mismatch to be noticed');

        // It expired unseen. The only safe thing to do is nothing.
        const drills = 10;
        for (let i = 0; i < drills; i++) {
          await system.db.query('UPDATE withdrawals SET next_attempt_at = now()');
          await worker.processOnce();
          await sleep(300);
        }
        expect(signatures.size).toBe(1);
        expect(await tokenBalance(recipient.publicKey())).toBe(60n);
        expect((await acme.mux.withdrawals.get(w.withdrawal_id)).status).toBe('submitted');
        expect(await balance(c)).toMatchObject({ balance: '100', held: '60', available: '40' });
        const alert = await webhook('reconciliation.mismatch', (e) => e.data.difference === '-60');
        expect(alert.data.asset).toBe('USDX');

        // The RPC is fixed, or replaced. Reading the ledgers again settles it.
        system.rpc.loseTransfersFrom = [];
        await system.db.tx((tx) => rewindCursor(tx, acme.tenant.id, before));
        const done = await acme.mux.withdrawals.waitFor(w.withdrawal_id, { pollMs: 200 });
        expect(done.status).toBe('confirmed');
        expect(await balance(c)).toMatchObject({ balance: '40', held: '0' });
        await reconciled(acme);
        await resume(acme);
      },
      { authTtlLedgers: 6 },
    );
  });

  it('a lost payout that is hidden behind a lost deposit is not sent again: the chain is asked', async () => {
    const c = await funded(100n);
    const recipient = await system.chain.holder(usd, 0n);
    const accomplice = await system.chain.holder(usd, 1_000n);
    const before = (await getCursor(system.db, acme.tenant.id, 'main')).ledgerSeq;
    const signatures = new Set<string>();
    await withSubmitter(
      (real) => ({
        name: 'real, and recorded',
        concurrency: 1,
        submit(func, auth: xdr.SorobanAuthorizationEntry, hooks) {
          signatures.add(auth.toXdr('base64'));
          return real.submit(func, auth, hooks);
        },
      }),
      async (worker) => {
        system.rpc.loseTransfersFrom = [acme.pool.address, accomplice.publicKey()];
        // Nobody else is asked about events and balances. Only about the nonce.
        await system.stop();
        system.config.reconcileRpcUrl = null;
        system.start(['api', 'ingestor', 'webhooks', 'reconciler']);
        const w = await withdraw(c, 60n, recipient.publicKey());
        await eventually(async () => {
          await worker.processOnce();
          return (await tokenBalance(recipient.publicKey())) === 60n;
        }, 'the payout');
        // The same amount comes back, unseen. Whoever looks at balances sees nothing wrong.
        await deposit(c.address_w, 60n, accomplice);

        const alert = await eventually(async () => {
          await system.db.query('UPDATE withdrawals SET next_attempt_at = now()');
          await worker.processOnce();
          return acme.receiver.events.find(
            (e) => e.type === 'outflow.unexpected' && e.data.kind === 'unreported',
          );
        }, 'the chain to be asked');
        expect(alert.data).toMatchObject({ withdrawal_id: w.withdrawal_id, amount: '60' });
        expect((await acme.mux.status()).withdrawals.paused).toBe(true);
        for (let i = 0; i < 5; i++) {
          await system.db.query('UPDATE withdrawals SET next_attempt_at = now()');
          await worker.processOnce();
        }
        expect(signatures.size).toBe(1);
        expect(await tokenBalance(recipient.publicKey())).toBe(60n);
        expect((await acme.mux.withdrawals.get(w.withdrawal_id)).status).toBe('submitted');
        expect(await balance(c)).toMatchObject({ balance: '100', held: '60' });

        system.rpc.loseTransfersFrom = [];
        await system.stop();
        system.config.reconcileRpcUrl = system.chain.rpcUrl;
        system.start(['api', 'ingestor', 'webhooks', 'reconciler']);
        await system.db.tx((tx) => rewindCursor(tx, acme.tenant.id, before));
        const done = await acme.mux.withdrawals.waitFor(w.withdrawal_id, { pollMs: 200 });
        expect(done.status).toBe('confirmed');
        await balanceIs(c, 100n);
        await reconciled(acme);
        await resume(acme);
      },
      { authTtlLedgers: 6 },
    );
  });

  it('a deposit that the RPC gave to somebody else cannot be paid out, although the total is right', async () => {
    const b = await system.business([usd], { maxPerTransfer: 10_000n, maxPerWindow: 10_000n });
    const [victim, thief] = [await customer(b), await customer(b)];
    const recipient = await system.chain.holder(usd, 0n);
    const before = (await getCursor(system.db, b.tenant.id, 'main')).ledgerSeq;
    system.rpc.swapIds = { from: victim.muxed_id, to: thief.muxed_id };
    await deposit(victim.address_w, 300n);
    await balanceIs(thief, 300n, b);
    const { withdrawal_id: id } = await withdraw(thief, 300n, recipient.publicKey(), b);

    const alert = await webhook('reconciliation.mismatch', () => true, b);
    expect(alert.data).toMatchObject({
      difference: '0',
      withdrawals_paused: true,
      events: [
        { what: 'not_on_chain', amount: '300', muxed_id: thief.muxed_id },
        { what: 'not_in_books', amount: '300', muxed_id: victim.muxed_id },
      ],
    });
    for (let i = 0; i < 10; i++) {
      await system.db.query('UPDATE withdrawals SET next_attempt_at = now() WHERE id = $1', [id]);
      await sleep(200);
    }
    expect((await b.mux.withdrawals.get(id)).status).toBe('pending');
    expect(await tokenBalance(recipient.publicKey())).toBe(0n);
    await expect(resume(b)).rejects.toMatchObject({ code: 'books_mismatch' });

    // Undone, and read again from an RPC that tells the truth.
    system.rpc.swapIds = null;
    const { rows } = await system.db.query<{ event_id: string }>(
      `SELECT event_id FROM chain_events WHERE tenant_id = $1 AND customer_id = $2`,
      [b.tenant.id, thief.customer_id],
    );
    await system.db.tx(async (tx) => {
      const undone = await voidEvent(tx, b.tenant.id, {
        eventId: rows[0]!.event_id,
        direction: 'in',
        reason: 'test',
        actor: 'cli:ops',
      });
      expect(undone).toEqual({
        fromCustomer: 0n,
        suspense: -300n,
        unfunded: [id],
        reopened: null,
        madeIn: null,
      });
      await rewindCursor(tx, b.tenant.id, before);
    });
    await balanceIs(victim, 300n, b);
    await reconciled(b);
    // The payout that it was for still holds the money.
    await expect(resume(b)).rejects.toMatchObject({ code: 'books_short' });
    await cancel(id);
    await balanceIs(thief, 0n, b);
    await resume(b);
    const honestly = await withdraw(victim, 300n, recipient.publicKey(), b);
    expect((await b.mux.withdrawals.waitFor(honestly.withdrawal_id, { pollMs: 200 })).status).toBe(
      'confirmed',
    );
    expect(await tokenBalance(recipient.publicKey())).toBe(300n);
  });

  it('a deposit that the RPC made up cannot be paid out, not even once', async () => {
    const b = await system.business([usd], { maxPerTransfer: 10_000n, maxPerWindow: 10_000n });
    const honest = await funded(1_000n, b);
    const thief = await customer(b);
    const recipient = await system.chain.holder(usd, 0n);
    // Paid out of real money, all is well.
    const fine = await withdraw(honest, 10n, recipient.publicKey(), b);
    expect((await b.mux.withdrawals.waitFor(fine.withdrawal_id, { pollMs: 200 })).status).toBe(
      'confirmed',
    );

    // The thief sends 100, and whoever runs the RPC says it was 200.
    system.rpc.inventDeposits = { to: b.pool.address, count: 1 };
    await deposit(thief.address_w, 100n);
    await balanceIs(thief, 200n, b);
    system.rpc.inventDeposits = null;
    const { withdrawal_id: id } = await withdraw(thief, 200n, recipient.publicKey(), b);

    const alert = await webhook('reconciliation.mismatch', () => true, b);
    expect(alert.data).toMatchObject({ difference: '-100', withdrawals_paused: true });
    for (let i = 0; i < 10; i++) {
      await system.db.query('UPDATE withdrawals SET next_attempt_at = now() WHERE id = $1', [id]);
      await sleep(200);
    }
    expect((await b.mux.withdrawals.get(id)).status).toBe('pending');
    expect(await tokenBalance(recipient.publicKey())).toBe(10n);
    // Resuming does not help either: the books still do not match.
    await expect(resume(b)).rejects.toMatchObject({ code: 'books_mismatch' });
    await insist(system, b);
    for (let i = 0; i < 10; i++) {
      await system.db.query('UPDATE withdrawals SET next_attempt_at = now() WHERE id = $1', [id]);
      await sleep(300);
    }
    expect((await b.mux.withdrawals.get(id)).status).toBe('pending');
    expect(await tokenBalance(recipient.publicKey())).toBe(10n);
    expect(
      (await system.db.query('SELECT 1 FROM withdrawal_attempts WHERE withdrawal_id = $1', [id]))
        .rowCount,
    ).toBe(0);

    // The chain knows one of the two deposits. The other is undone, and all is well again.
    const { rows } = await system.db.query<{ event_id: string; token_c: string }>(
      `SELECT event_id, token_c FROM chain_events
        WHERE tenant_id = $1 AND customer_id = $2 AND direction = 'in' ORDER BY event_id`,
      [b.tenant.id, thief.customer_id],
    );
    const known = await Promise.all(
      rows.map((e) =>
        findEvent(new RpcEventSource({ rpc: system.chain.rpc }), b.pool.address, {
          id: e.event_id,
          token: e.token_c,
        }),
      ),
    );
    expect(known.map((e) => e?.id ?? null)).toEqual([rows[0]!.event_id, null]);
    const undo = () =>
      system.db.tx((tx) =>
        voidEvent(tx, b.tenant.id, {
          eventId: rows[1]!.event_id,
          direction: 'in',
          reason: 'test',
          actor: 'cli:ops',
        }),
      );
    expect(await undo()).toEqual({
      fromCustomer: 0n,
      suspense: -100n,
      unfunded: [id],
      reopened: null,
      madeIn: null,
    });
    await reconciled(b);
    await cancel(id);
    await balanceIs(thief, 100n, b);
    await resume(b);
    const honestly = await withdraw(thief, 100n, recipient.publicKey(), b);
    expect((await b.mux.withdrawals.waitFor(honestly.withdrawal_id, { pollMs: 200 })).status).toBe(
      'confirmed',
    );
    expect(await tokenBalance(recipient.publicKey())).toBe(110n);
  });

  it('a pause stops even what is signed, if it was not sent yet', async () => {
    const c = await funded(100n);
    const recipient = await system.chain.holder(usd, 0n);
    let submissions = 0;
    await withSubmitter(
      (real) => ({
        name: 'unavailable at first',
        concurrency: 1,
        async submit(func, auth, hooks) {
          if (++submissions === 1) return { status: 'unavailable', reason: 'busy' };
          return real.submit(func, auth, hooks);
        },
      }),
      async (worker) => {
        const w = await withdraw(c, 60n, recipient.publicKey());
        await eventually(async () => {
          await worker.processOnce();
          return submissions === 1;
        }, 'the first try');
        await acme.mux.withdrawals.pause({ reason: 'drill' });
        for (let i = 0; i < 5; i++) {
          await system.db.query('UPDATE withdrawals SET next_attempt_at = now()');
          await worker.processOnce();
        }
        expect(submissions).toBe(1);
        expect(await tokenBalance(recipient.publicKey())).toBe(0n);

        await resume(acme);
        await system.db.query('UPDATE withdrawals SET next_attempt_at = now()');
        expect((await drive(worker, w.withdrawal_id)).status).toBe('confirmed');
        expect(await tokenBalance(recipient.publicKey())).toBe(60n);
      },
    );
  });

  it('a payout that lands just before expiry, while we think it failed, is booked once', async () => {
    const c = await funded(100n);
    const recipient = await system.chain.holder(usd, 0n);
    let landed = false;
    await withSubmitter(
      (real) => ({
        name: 'liar',
        concurrency: 1,
        async submit(f, auth, hooks) {
          if (!landed) {
            landed = true;
            await real.submit(f, auth, hooks);
          }
          // Claims that nothing happened.
          return { status: 'rejected', code: 'nope', reason: 'definitely not submitted' };
        },
      }),
      async (worker) => {
        const w = await withdraw(c, 60n, recipient.publicKey());
        const done = await drive(worker, w.withdrawal_id);
        expect(done.status).toBe('confirmed');
        expect(await tokenBalance(recipient.publicKey())).toBe(60n);
        expect(await balance(c)).toMatchObject({ balance: '40', held: '0' });
      },
      { authTtlLedgers: 30 },
    );
  });
});

describe('outages', () => {
  it('the ingestor can be killed again and again without losing or repeating a deposit', async () => {
    const customers = await Promise.all(Array.from({ length: 4 }, () => customer()));
    const expected = new Map(customers.map((c) => [c.customer_id, 0n]));
    let sending = true;
    const chaos = (async () => {
      while (sending) {
        await sleep(300 + Math.random() * 900);
        await system.stop();
        system.start();
      }
    })();
    for (let i = 0; i < 24; i++) {
      const c = customers[i % customers.length]!;
      const amount = BigInt(i + 1);
      await deposit(c.address_w, amount);
      expected.set(c.customer_id, expected.get(c.customer_id)! + amount);
    }
    sending = false;
    await chaos;
    for (const c of customers) await balanceIs(c, expected.get(c.customer_id)!);
    const { rows } = await system.db.query<{ n: string }>(
      `SELECT count(*) AS n FROM chain_events WHERE customer_id = ANY($1)`,
      [customers.map((c) => c.customer_id)],
    );
    expect(Number(rows[0]!.n)).toBe(24);
  });

  it('an RPC outage only delays deposits', async () => {
    const c = await customer();
    system.rpc.down = true;
    for (let i = 0; i < 5; i++) await deposit(c.address_w, 10n);
    await sleep(2_000);
    expect((await balance(c)).balance).toBe('0');
    system.rpc.down = false;
    await balanceIs(c, 50n);
  });

  it('a node that cannot simulate delays a payout, and does not fail it', async () => {
    const c = await funded(100n);
    const recipient = await system.chain.holder(usd, 0n);
    system.rpc.failTransferSimulations = 1;
    const { withdrawal_id: id } = await withdraw(c, 60n, recipient.publicKey());
    await eventually(async () => system.rpc.failTransferSimulations === 0, 'the failure');
    await sleep(1_000);
    expect((await acme.mux.withdrawals.get(id)).status).toBe('pending');
    await system.db.query('UPDATE withdrawals SET next_attempt_at = now() WHERE id = $1', [id]);
    expect((await acme.mux.withdrawals.waitFor(id, { pollMs: 200 })).status).toBe('confirmed');
    expect(await tokenBalance(recipient.publicKey())).toBe(60n);
  });

  it('an RPC that repeats pages credits nothing twice', async () => {
    const c = await customer();
    await deposit(c.address_w, 10n);
    await balanceIs(c, 10n);
    system.rpc.repeatPages = 20;
    await deposit(c.address_w, 5n);
    await balanceIs(c, 15n);
  });

  it('an outage longer than the RPC window is backfilled from ledger history', async () => {
    const c = await customer();
    await system.stop();
    for (let i = 0; i < 6; i++) await deposit(c.address_w, 7n);
    // The primary RPC forgets everything up to now.
    system.rpc.oldestLedger = (await system.chain.rpc.getLatestLedger()) + 1;
    await deposit(c.address_w, 1n);
    system.start();
    await balanceIs(c, 43n);
    // Millisecond close times come with the raw ledgers (CAP-88).
    const { rows } = await system.db.query<{ ms: string }>(
      `SELECT EXTRACT(MILLISECONDS FROM closed_at)::int % 1000 AS ms FROM chain_events
        WHERE customer_id = $1`,
      [c.customer_id],
    );
    expect(rows.some((r) => Number(r.ms) !== 0)).toBe(true);
  });

  it('a webhook endpoint that is down gets everything later, signed and deduplicable', async () => {
    const c = await customer();
    acme.receiver.failing = true;
    const { hash } = await deposit(c.address_w, 5n);
    await balanceIs(c, 5n);
    await eventually(async () => {
      const { data } = await acme.mux.webhooks.deliveries({ status: 'pending' });
      return data.some((d) => d.attempts > 0 && d.last_status === 500);
    }, 'a failed delivery');
    acme.receiver.failing = false;
    await system.db.query('UPDATE outbox SET next_try_at = now() WHERE delivered_at IS NULL');
    const event = await webhook('deposit.credited', (e) => e.data.tx_hash === hash);
    await acme.mux.webhooks.redeliver(event.id);
    await eventually(
      async () => acme.receiver.received.filter((e) => e.id === event.id).length > 1,
      'redelivery',
    );
    expect(acme.receiver.events.filter((e) => e.id === event.id)).toHaveLength(1);
    expect(acme.receiver.invalid).toEqual([]);
  });
});

describe('circuit breaker', () => {
  it('trips on a clawback; books follow the chain; payouts resume when a human says so', async () => {
    const c = await funded(100n);
    const recipient = await system.chain.holder(usd, 0n);
    await system.chain.clawback(usd, acme.pool.address, 30n);
    const alert = await webhook('outflow.unexpected', (e) => e.data.kind === 'clawback');
    expect(alert.data).toMatchObject({ amount: '30', withdrawals_paused: true });
    // Customers are not charged for it; suspense shows the shortfall.
    expect((await balance(c)).balance).toBe('100');
    await expect(withdraw(c, 1n, recipient.publicKey())).rejects.toMatchObject({
      code: 'withdrawals_paused',
    });
    await expect(resume(acme)).rejects.toMatchObject({
      code: 'books_short',
      details: { short: [{ asset: 'USDX', amount: '30' }] },
    });
    await charge(c, 30n);
    await resume(acme);
    const w = await withdraw(c, 1n, recipient.publicKey());
    expect(await acme.mux.withdrawals.waitFor(w.withdrawal_id, { pollMs: 200 })).toMatchObject({
      status: 'confirmed',
    });
  });

  it('trips when the operator key is used behind our back', async () => {
    const c = await funded(100n);
    const thief = await system.chain.holder(usd, 0n);
    // Someone with the stolen operator key pays themselves, within the on-chain cap.
    const { transferCall, hostFunction, signAuthEntry, unsignedAuthEntry, randomNonce } =
      await import('@muxledger/stellar');
    const call = transferCall({
      token: usd.contract,
      from: acme.pool.address,
      to: thief.publicKey(),
      amount: 9n,
    });
    const entry = await signAuthEntry({
      entry: unsignedAuthEntry({
        account: acme.pool.address,
        call,
        nonce: randomNonce(),
        expirationLedger: (await system.chain.rpc.getLatestLedger()) + 50,
      }),
      contextRuleId: acme.pool.ruleOf(usd.contract),
      verifier: system.chain.shared.ed25519Verifier,
      signer: system.signers.get(acme.pool.address)!,
      networkPassphrase: system.chain.networkPassphrase,
    });
    const outcome = await new DirectSubmitter({
      rpc: system.chain.rpc,
      networkPassphrase: system.chain.networkPassphrase,
      sources: [thief],
    }).submit(hostFunction(call), entry);
    expect(outcome.status).toBe('accepted');

    const alert = await webhook(
      'outflow.unexpected',
      (e) => e.data.kind === 'transfer' && e.data.to === thief.publicKey(),
    );
    expect(alert.data).toMatchObject({ amount: '9', withdrawals_paused: true });
    await charge(c, 9n);
    await resume(acme);
  });
});
