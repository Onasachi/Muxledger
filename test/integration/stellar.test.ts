import { createHash, randomBytes } from 'node:crypto';
import {
  balanceEventFilters,
  checkDestination,
  checkPayout,
  DirectSubmitter,
  decodeTokenEvent,
  type EventSource,
  encodeMuxedContract,
  endOfLedgerCursor,
  hostFunction,
  LedgerMetaSource,
  LocalSigner,
  payoutNonce,
  preparePayment,
  RpcEventSource,
  randomNonce,
  readContextRules,
  readContractInstance,
  readNonce,
  readPayment,
  readPayoutStatus,
  readSequence,
  readTokenBalance,
  SimulationError,
  signAuthEntry,
  simulateCall,
  sleep,
  spentNonces,
  transferCall,
  U64_MAX,
  unsignedAuthEntry,
} from '@muxledger/stellar';
import {
  Account,
  Address,
  Keypair,
  MuxedAccount,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { beforeAll, describe, expect, inject, it } from 'vitest';
import { Chain, type TestAsset, type TestPool } from '../helpers/chain.js';

let chain: Chain;
let usd: TestAsset;
let pool: TestPool;
let sender: Keypair;
let startLedger: number;

beforeAll(async () => {
  chain = await Chain.create(inject('rpcUrl'), inject('networkPassphrase'));
  usd = await chain.issueAsset('USDX', { clawback: true });
  pool = await chain.deployPool([usd.contract]);
  sender = await chain.holder(usd, 100_000_000_000n);
  startLedger = await chain.rpc.getLatestLedger();
});

/** Reads everything after `from` that moved the pool's balance. */
async function readAll(source: EventSource, from = startLedger, of = pool) {
  const target = await chain.rpc.getLatestLedger();
  const filters = balanceEventFilters(of.address, [usd.contract]);
  const events = [];
  let cursor = endOfLedgerCursor(from);
  for (;;) {
    const page = await source.read(cursor, filters);
    events.push(...page.events);
    cursor = page.cursor;
    if (page.scannedThrough >= target) return events;
  }
}

const rpcSource = (limit?: number) =>
  new RpcEventSource({ rpc: chain.rpc, ...(limit && { limit }) });
const metaSource = () => new LedgerMetaSource({ rpc: chain.rpc });

async function authorize(to: string, amount: bigint, nonce = randomNonce()) {
  const call = transferCall({ token: usd.contract, from: pool.address, to, amount });
  const entry = await signAuthEntry({
    entry: unsignedAuthEntry({
      account: pool.address,
      call,
      nonce,
      expirationLedger: (await chain.rpc.getLatestLedger()) + 60,
    }),
    contextRuleId: pool.ruleOf(usd.contract),
    verifier: chain.shared.ed25519Verifier,
    signer: new LocalSigner(pool.operator.secret()),
    networkPassphrase: chain.networkPassphrase,
  });
  return { call, nonce, entry };
}

async function pay(to: string, amount: bigint) {
  const { call, nonce, entry } = await authorize(to, amount);
  const submitter = new DirectSubmitter({
    rpc: chain.rpc,
    networkPassphrase: chain.networkPassphrase,
    sources: [chain.root],
    pollMs: 250,
  });
  return { nonce, entry, outcome: await submitter.submit(hostFunction(call), entry) };
}

/**
 * Sends a transaction that nests deeper than the SDK decodes. It fails, costs next to
 * nothing, and anybody can send it.
 */
async function poison(): Promise<number> {
  const u32 = (v: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(v);
    return b;
  };
  const call = (args: xdr.ScVal[]) =>
    Buffer.from(
      xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(StrKey.encodeContract(new Uint8Array(32))).toScAddress(),
          functionName: 'f',
          args,
        }),
      ).toXdr(),
    );
  const payer = await chain.fundedAccount();
  const marker = xdr.ScVal.scvBytes(randomBytes(16));
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(usd.contract).toScAddress(),
        nonce: 1n,
        signatureExpirationLedger: 0,
        signature: marker,
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.fromXdr(call([])),
      subInvocations: [],
    }),
  });
  const sequence = await readSequence(chain.rpc, payer);
  const tx = new TransactionBuilder(new Account(payer.publicKey(), sequence), {
    fee: '10000',
    networkPassphrase: chain.networkPassphrase,
    sorobanData: new SorobanDataBuilder()
      .setResources(1_000_000, 0, 0)
      .setResourceFee('5000000')
      .build(),
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: usd.contract,
        function: 'decimals',
        args: [],
        auth: [auth],
      }),
    )
    .setTimeout(60)
    .build();

  // Put a deep tree of calls where there was one without children. (The SDK will not.)
  const raw = Buffer.from(tx.toXdr(), 'base64');
  const tail = Buffer.concat([Buffer.from(marker.toXdr()), call([]), u32(0)]);
  const at = raw.indexOf(tail);
  const tree = Buffer.concat([
    ...Array.from({ length: 492 }, () => Buffer.concat([call([]), u32(1)])),
    call([xdr.ScVal.scvVec(null as never)]),
    u32(0),
  ]);
  const signature = u32(1); // void
  const unsigned = Buffer.concat([
    raw.subarray(0, at),
    signature,
    tree,
    raw.subarray(at + tail.length),
  ]);
  const body = unsigned.subarray(4, unsigned.length - 4);
  const sha = (...parts: Uint8Array[]) => {
    const h = createHash('sha256');
    for (const part of parts) h.update(part);
    return h.digest();
  };
  const hash = sha(sha(Buffer.from(chain.networkPassphrase)), u32(2), body);
  const signed = Buffer.concat([
    unsigned.subarray(0, 4),
    body,
    u32(1),
    Buffer.from(payer.rawPublicKey().slice(-4)),
    u32(64),
    Buffer.from(payer.sign(hash)),
  ]);
  const { status } = await chain.rpc.sendTransaction(signed.toString('base64'));
  expect(status).toBe('PENDING');
  for (;;) {
    const result = await chain.rpc.getTransaction(hash.toString('hex'));
    if (result.status !== 'NOT_FOUND') return result.ledger!;
    await sleep(300);
  }
}

describe('a ledger that somebody has made hard to read', () => {
  it('is read all the same, with everything before and after', async () => {
    const pool = await chain.deployPool([usd.contract]);
    const from = await chain.rpc.getLatestLedger();
    await chain.transfer(sender, usd.contract, encodeMuxedContract(pool.address, 1n), 10n);
    const ledger = await poison();
    await chain.transfer(sender, usd.contract, encodeMuxedContract(pool.address, 2n), 20n);
    const { ledgers } = await chain.rpc.getLedgers(ledger, 1);
    expect(() => xdr.LedgerCloseMeta.fromXdr(ledgers![0]!.metadataXdr, 'base64')).toThrow();

    const read = await readAll(metaSource(), from, pool);
    const events = await readAll(rpcSource(), from, pool);
    expect(read.map((e) => e.id)).toEqual(events.map((e) => e.id));
    expect(read).toHaveLength(2);
    expect(read[0]!.ledger).toBeLessThanOrEqual(ledger);
    expect(read[1]!.ledger).toBeGreaterThanOrEqual(ledger);
  });
});

describe('deposits to W addresses', () => {
  it('credits the base contract and carries the exact ID, for boundary u64 IDs', async () => {
    const from = await chain.rpc.getLatestLedger();
    const ids = [0n, 1n, 2n ** 53n + 1n, 2n ** 63n, U64_MAX];
    for (const id of ids) {
      await chain.transfer(sender, usd.contract, encodeMuxedContract(pool.address, id), 10n);
    }
    await chain.transfer(sender, usd.contract, pool.address, 10n);

    const events = (await readAll(rpcSource(), from)).map((e) => {
      const decoded = decodeTokenEvent(e.topics, e.data);
      if (!decoded.ok) throw new Error(decoded.reason);
      return decoded.event;
    });
    expect(events.map((e) => e.toMuxedId)).toEqual([...ids, null]);
    for (const event of events) {
      expect(event).toMatchObject({
        type: 'transfer',
        from: sender.publicKey(),
        // Never the muxed form.
        to: pool.address,
        amount: 10n,
        asset: `USDX:${usd.issuer.publicKey()}`,
      });
    }
    const balance = await readTokenBalance(
      chain.rpc,
      usd.contract,
      pool.address,
      chain.networkPassphrase,
    );
    expect(balance).toMatchObject({ amount: 60n, authorized: true });
  });

  it('emits mint, with the ID, when the issuer itself pays', async () => {
    const from = await chain.rpc.getLatestLedger();
    await chain.transfer(usd.issuer, usd.contract, encodeMuxedContract(pool.address, 77n), 5n);
    const [event] = await readAll(rpcSource(), from);
    const decoded = decodeTokenEvent(event!.topics, event!.data);
    expect(decoded).toMatchObject({
      ok: true,
      event: { type: 'mint', to: pool.address, toMuxedId: 77n, amount: 5n },
    });
  });

  it('sees clawbacks', async () => {
    const from = await chain.rpc.getLatestLedger();
    await chain.clawback(usd, pool.address, 3n);
    const [event] = await readAll(rpcSource(), from);
    expect(decodeTokenEvent(event!.topics, event!.data)).toMatchObject({
      ok: true,
      event: { type: 'clawback', from: pool.address, amount: 3n },
    });
  });

  it('still cannot put a W address where a plain address is required', async () => {
    await expect(
      simulateCall(chain.rpc, chain.networkPassphrase, {
        contract: usd.contract,
        method: 'balance',
        args: [
          transferCall({
            token: usd.contract,
            from: pool.address,
            to: encodeMuxedContract(pool.address, 1n),
            amount: 1n,
          }).args[1]!,
        ],
      }),
    ).rejects.toThrow(SimulationError);
  });
});

describe('event sources', () => {
  it('rebuilds identical events from raw ledgers', async () => {
    const live = await readAll(rpcSource());
    const rebuilt = await readAll(metaSource());
    expect(live.length).toBeGreaterThan(5);

    const comparable = (events: typeof live) =>
      events.map((e) => ({
        id: e.id,
        ledger: e.ledger,
        txHash: e.txHash,
        opIndex: e.opIndex,
        eventIndex: e.eventIndex,
        contractId: e.contractId,
        topics: e.topics.map((t) => t.toXdr('base64')),
        data: e.data.toXdr('base64'),
        // getEvents only has whole seconds.
        second: Math.floor(e.closedAt.getTime() / 1_000),
      }));
    expect(comparable(rebuilt)).toEqual(comparable(live));
  });

  it('gets millisecond close times from raw ledgers (CAP-88)', async () => {
    const times = (await readAll(metaSource())).map((e) => e.closedAt.getTime() % 1_000);
    expect(times.some((ms) => ms !== 0)).toBe(true);
  });

  it('pages without losing or repeating events', async () => {
    const whole = (await readAll(rpcSource())).map((e) => e.id);
    for (const limit of [1, 2, 3]) {
      expect((await readAll(rpcSource(limit))).map((e) => e.id)).toEqual(whole);
    }
    expect(new Set(whole).size).toBe(whole.length);
    expect([...whole].sort()).toEqual(whole);
  });
});

describe('payouts', () => {
  it('are authorized on-chain and identified by nonce', async () => {
    const recipient = await chain.holder(usd, 0n);
    const from = await chain.rpc.getLatestLedger();
    const { outcome, nonce } = await pay(recipient.publicKey(), 7n);
    expect(outcome.status).toBe('accepted');

    const [event] = await readAll(rpcSource(), from);
    expect(decodeTokenEvent(event!.topics, event!.data)).toMatchObject({
      ok: true,
      event: { type: 'transfer', from: pool.address, to: recipient.publicKey(), amount: 7n },
    });
    for (const source of [rpcSource(), metaSource()]) {
      expect(await source.spentNonces(event!.txHash, event!.ledger, pool.address)).toEqual([nonce]);
    }
    const tx = await chain.rpc.getTransaction(event!.txHash);
    expect(spentNonces(tx.resultMetaXdr!, usd.contract)).toEqual([]);
  });

  it('spend a nonce that the chain can be asked about', async () => {
    const recipient = await chain.holder(usd, 0n);
    const fresh = randomNonce();
    const before = await readNonce(chain.rpc, pool.address, fresh);
    expect(before.spent).toBe(false);
    expect(before.rememberedFor).toBeGreaterThan(60);
    const { nonce } = await pay(recipient.publicKey(), 1n);
    const after = await readNonce(chain.rpc, pool.address, nonce);
    expect(after).toMatchObject({ spent: true });
    expect(after.ledger).toBeGreaterThanOrEqual(before.ledger);
    // Nobody else's.
    expect((await readNonce(chain.rpc, usd.contract, nonce)).spent).toBe(false);
  });

  it('are refused by the chain when their nonce was spent, however fresh the signature', async () => {
    const recipient = await chain.holder(usd, 0n);
    const nonce = payoutNonce(randomBytes(32), pool.address, 'order-77');
    const first = await authorize(recipient.publicKey(), 2n, nonce);
    const stranger = await chain.fundedAccount();
    const sent = await chain.sendRaw(stranger, hostFunction(first.call), [first.entry]);
    expect(sent.status).toBe('SUCCESS');
    // What a replica that lost the first one would do: sign for the same payout again.
    const second = await authorize(recipient.publicKey(), 2n, nonce);
    expect(second.entry.toXdr('base64')).not.toBe(first.entry.toXdr('base64'));
    await expect(
      chain.sendRaw(stranger, hostFunction(second.call), [second.entry]),
    ).rejects.toThrow(/nonce|Auth/i);
    const { amount } = await readTokenBalanceOfAccount(recipient.publicKey());
    expect(amount).toBe(2n);
  });

  it('are not identified by authorizations that merely ride along', async () => {
    const recipient = await chain.holder(usd, 0n);
    const used = await authorize(recipient.publicKey(), 3n);
    const rider = await authorize(recipient.publicKey(), 4n);
    const from = await chain.rpc.getLatestLedger();
    const stranger = await chain.fundedAccount();
    const sent = await chain.sendRaw(stranger, hostFunction(used.call), [rider.entry, used.entry]);
    expect(sent.status).toBe('SUCCESS');
    const [event] = await readAll(rpcSource(), from);
    for (const source of [rpcSource(), metaSource()]) {
      const spent = await source.spentNonces(sent.hash, event!.ledger, pool.address);
      expect(spent).toEqual([used.nonce]);
    }
    // The other one is still good, once.
    const later = await chain.sendRaw(stranger, hostFunction(rider.call), [rider.entry]);
    expect(later.status).toBe('SUCCESS');
  });

  it('can go to a W address', async () => {
    const other = await chain.deployPool([usd.contract]);
    const from = await chain.rpc.getLatestLedger();
    const { outcome } = await pay(encodeMuxedContract(other.address, 123n), 2n);
    expect(outcome.status).toBe('accepted');
    const [event] = await readAll(rpcSource(), from);
    expect(decodeTokenEvent(event!.topics, event!.data)).toMatchObject({
      ok: true,
      event: { to: other.address, toMuxedId: 123n },
    });
  });

  it('emit burn when paid to the issuer', async () => {
    const from = await chain.rpc.getLatestLedger();
    const { outcome, nonce } = await pay(usd.issuer.publicKey(), 1n);
    expect(outcome.status).toBe('accepted');
    const [event] = await readAll(rpcSource(), from);
    expect(decodeTokenEvent(event!.topics, event!.data)).toMatchObject({
      ok: true,
      event: { type: 'burn', from: pool.address, amount: 1n },
    });
    expect(await rpcSource().spentNonces(event!.txHash, event!.ledger, pool.address)).toEqual([
      nonce,
    ]);
  });

  it('consume an entry exactly once, even when resubmitted', async () => {
    const recipient = await chain.holder(usd, 0n);
    const { entry, outcome } = await pay(recipient.publicKey(), 4n);
    expect(outcome.status).toBe('accepted');

    const call = transferCall({
      token: usd.contract,
      from: pool.address,
      to: recipient.publicKey(),
      amount: 4n,
    });
    // Someone else replays the very same signed entry from their own account.
    const stranger = await chain.fundedAccount();
    const again = await new DirectSubmitter({
      rpc: chain.rpc,
      networkPassphrase: chain.networkPassphrase,
      sources: [stranger],
    }).submit(hostFunction(call), entry);
    expect(again.status).toBe('rejected');

    const { amount } = await readTokenBalanceOfAccount(recipient.publicKey());
    expect(amount).toBe(4n);
  });

  it('are refused above the cap, by the pre-check and by the chain', async () => {
    const recipient = await chain.holder(usd, 0n);
    const status = await readPayoutStatus(chain.rpc, chain.networkPassphrase, {
      policy: chain.shared.payoutPolicy,
      account: pool.address,
      ruleId: pool.ruleOf(usd.contract),
    });
    const amount = status.maxPerTransfer + 1n;
    expect(checkPayout(status, { amount, destinationBase: recipient.publicKey() })).toEqual({
      code: 'transfer_limit_exceeded',
      limit: status.maxPerTransfer,
    });
    const { outcome } = await pay(recipient.publicKey(), amount);
    expect(outcome).toMatchObject({ status: 'rejected', code: 'simulation_failed' });
  });
});

describe('destinations', () => {
  const check = (destination: string) =>
    checkDestination(chain.rpc, destination, chain.networkPassphrase);

  it('that are contracts must exist on this network', async () => {
    for (const address of [pool.address, encodeMuxedContract(pool.address, 7n), usd.contract]) {
      expect(await check(address)).toBeNull();
    }
    const nowhere = StrKey.encodeContract(Keypair.random().rawPublicKey());
    expect(await check(nowhere)).toBe('contract_not_found');
    expect(await check(encodeMuxedContract(nowhere, 7n))).toBe('contract_not_found');
  });

  it('that ask for a memo are refused, unless their M address says it all', async () => {
    const exchange = await chain.fundedAccount();
    const account = exchange.publicKey();
    const muxed = MuxedAccount.fromAddress(
      new MuxedAccount(new Account(account, '0'), '42').accountId(),
      '0',
    ).accountId();
    expect(await check(account)).toBeNull();
    const ask = (value: string | null) =>
      chain.send(exchange, Operation.manageData({ name: 'config.memo_required', value }));
    await ask('1');
    expect(await check(account)).toBe('memo_required');
    expect(await check(muxed)).toBeNull();
    await ask('0');
    expect(await check(account)).toBeNull();
    await ask(null);
    expect(await check(account)).toBeNull();
  });
});

describe('payments built for a wallet', () => {
  const to = () => encodeMuxedContract(pool.address, 5n);
  const prepare = (from: Keypair, amount: bigint) =>
    preparePayment(chain.rpc, chain.networkPassphrase, {
      token: usd.contract,
      from: from.publicKey(),
      to: to(),
      amount,
    });

  it('only need a signature to reach a W address', async () => {
    const from = await chain.rpc.getLatestLedger();
    const unsigned = await prepare(sender, 33n);
    expect(readPayment(unsigned)).toEqual({
      token: usd.contract,
      from: sender.publicKey(),
      to: to(),
      amount: 33n,
    });
    const tx = TransactionBuilder.fromXdr(unsigned, chain.networkPassphrase);
    tx.sign(sender);
    expect((await chain.rpc.sendTransaction(tx.toXdr())).status).toBe('PENDING');
    const hash = Buffer.from(tx.hash()).toString('hex');
    while ((await chain.rpc.getTransaction(hash)).status === 'NOT_FOUND') await sleep(300);
    const [event] = await readAll(rpcSource(), from);
    expect(decodeTokenEvent(event!.topics, event!.data)).toMatchObject({
      ok: true,
      event: { toMuxedId: 5n, amount: 33n },
    });
  });

  it('are refused early when they cannot work', async () => {
    const poor = await chain.holder(usd, 1n);
    await expect(prepare(poor, 2n)).rejects.toMatchObject({ contractError: 10 });
    const stranger = await chain.fundedAccount();
    await expect(prepare(stranger, 1n)).rejects.toMatchObject({ contractError: 13 });
  });

  it('are told apart from any other transaction', async () => {
    const other = new TransactionBuilder(new Account(sender.publicKey(), '1'), {
      fee: '100',
      networkPassphrase: chain.networkPassphrase,
    })
      .addOperation(
        Operation.payment({
          destination: pool.admins[0]!.publicKey(),
          asset: usd.asset,
          amount: '1',
        }),
      )
      .setTimeout(30)
      .build();
    expect(readPayment(other.toXdr())).toBeNull();
    for (const junk of ['', 'AAAA', 'not base64']) expect(readPayment(junk)).toBeNull();
  });
});

describe('configuration reads', () => {
  it('reads rules, instances and limits back', async () => {
    const rules = await readContextRules(chain.rpc, chain.networkPassphrase, pool.address);
    expect(rules.map((r) => [r.id, r.name, r.contract])).toEqual([
      [0, 'admin', null],
      [1, 'payout', usd.contract],
    ]);
    expect(rules[0]!.signers).toHaveLength(3);
    expect(await readContractInstance(chain.rpc, usd.contract)).toMatchObject({
      exists: true,
      isStellarAsset: true,
    });
    expect(await readContractInstance(chain.rpc, pool.address)).toMatchObject({
      exists: true,
      isStellarAsset: false,
    });
  });
});

async function readTokenBalanceOfAccount(account: string) {
  const { scValToNative, Address } = await import('@stellar/stellar-sdk');
  const { value } = await simulateCall(chain.rpc, chain.networkPassphrase, {
    contract: usd.contract,
    method: 'balance',
    args: [new Address(account).toScVal()],
  });
  return { amount: scValToNative(value) as bigint };
}
