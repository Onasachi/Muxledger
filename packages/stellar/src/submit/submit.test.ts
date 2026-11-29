import { Address, Keypair, nativeToScVal, SorobanDataBuilder, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { RpcClient } from '../rpc.js';
import { hostFunction } from '../simulate.js';
import { transferCall, unsignedAuthEntry } from '../smart-account.js';
import { DirectSubmitter } from './direct.js';
import { RelayerSubmitter } from './relayer.js';

const POOL = 'CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA';
const TOKEN = 'CDMLFMKMMD7MWZP3FKUBZPVHTUEDLSX4BYGYKH4GCESXYHS3IHQ4EIG4';
const call = transferCall({
  token: TOKEN,
  from: POOL,
  to: Keypair.random().publicKey(),
  amount: 5n,
});
const func = hostFunction(call);
const auth = unsignedAuthEntry({ account: POOL, call, nonce: 1n, expirationLedger: 100 });

describe('RelayerSubmitter', () => {
  const relayer = (answer: () => Response | Promise<Response>, pluginId?: string) => {
    const requests: { url: string; init: RequestInit }[] = [];
    const submitter = new RelayerSubmitter({
      baseUrl: 'https://relayer.test/',
      apiKey: 'key',
      ...(pluginId && { pluginId }),
      fetch: async (url, init) => {
        requests.push({ url: String(url), init: init! });
        return answer();
      },
    });
    return { submitter, requests };
  };

  it('sends func and auth, to a plugin or to the managed service', async () => {
    const ok = () =>
      Response.json({
        success: true,
        data: { transactionId: 'tx_1', status: 'confirmed', hash: 'ab' },
      });
    for (const [plugin, url] of [
      ['channels', 'https://relayer.test/api/v1/plugins/channels/call'],
      [undefined, 'https://relayer.test/'],
    ] as const) {
      const { submitter, requests } = relayer(ok, plugin);
      expect(await submitter.submit(func, auth)).toEqual({
        status: 'accepted',
        txHash: 'ab',
        reference: 'tx_1',
      });
      expect(requests[0]!.url).toBe(url);
      expect(new Headers(requests[0]!.init.headers).get('authorization')).toBe('Bearer key');
      const { params } = JSON.parse(String(requests[0]!.init.body));
      expect(params).toEqual({
        func: func.toXdr('base64'),
        auth: [auth.toXdr('base64')],
      });
    }
  });

  it.each([
    ['POOL_CAPACITY', 'unavailable'],
    ['SIMULATION_NETWORK_ERROR', 'unavailable'],
    ['NO_CHANNELS_CONFIGURED', 'unavailable'],
    ['SIMULATION_FAILED', 'rejected'],
    ['SIMULATION_SIGNED_AUTH_VALIDATION_FAILED', 'rejected'],
    ['AUTH_EXPIRY_TOO_SHORT', 'unavailable'],
    // Raised after sending: the payout may have happened.
    ['WAIT_TIMEOUT', 'unknown'],
    ['ONCHAIN_FAILED', 'unknown'],
  ])('maps %s to %s', async (code, status) => {
    const { submitter } = relayer(() =>
      Response.json({ success: false, data: { code }, error: 'why' }, { status: 400 }),
    );
    expect(await submitter.submit(func, auth)).toMatchObject({ status });
  });

  it.each([
    ['a dropped connection', () => Promise.reject(new TypeError('fetch failed')), 'unknown'],
    ['a gateway error page', () => new Response('<html>', { status: 502 }), 'unknown'],
    ['an answer without a code', () => Response.json({ success: false }), 'unknown'],
    [
      'a bad key',
      () => Response.json({ success: false, error: 'no' }, { status: 401 }),
      'unavailable',
    ],
    [
      'a rate limit',
      () => Response.json({ success: false, error: 'no' }, { status: 429 }),
      'unavailable',
    ],
  ])('treats %s as %s', async (_, answer, status) => {
    expect(await relayer(answer).submitter.submit(func, auth)).toMatchObject({ status });
  });
});

describe('DirectSubmitter', () => {
  const source = Keypair.random();

  /** Answers JSON-RPC calls from a table. */
  function direct(answers: Record<string, () => unknown>, options: { sources?: Keypair[] } = {}) {
    const calls: string[] = [];
    const sent: string[] = [];
    const rpc = new RpcClient({
      url: 'http://rpc.test',
      retry: { attempts: 1 },
      fetch: async (_url, init) => {
        const { method, params } = JSON.parse(String(init?.body));
        calls.push(method);
        if (method === 'sendTransaction') sent.push(params.transaction);
        const answer = answers[method]?.();
        if (answer instanceof Error) throw answer;
        if (answer && typeof answer === 'object' && 'code' in answer) {
          return Response.json({ jsonrpc: '2.0', id: 1, error: { message: 'no', ...answer } });
        }
        return Response.json({ jsonrpc: '2.0', id: 1, result: answer });
      },
    });
    const submitter = new DirectSubmitter({
      rpc,
      networkPassphrase: 'Test',
      sources: options.sources ?? [source],
      timeoutSeconds: 1,
      pollMs: 1,
    });
    return { submitter, calls, sent };
  }

  const account = () => ({
    latestLedger: 9,
    entries: [
      {
        key: xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({ accountId: source.xdrAccountId() }),
        ).toXdr('base64'),
        xdr: xdr.LedgerEntryData.account(
          new xdr.AccountEntry({
            accountId: source.xdrAccountId(),
            balance: 1n,
            seqNum: 41n,
            numSubEntries: 0,
            inflationDest: null,
            flags: 0,
            homeDomain: '',
            thresholds: new xdr.Thresholds(new Uint8Array(4)),
            signers: [],
            ext: xdr.AccountEntryExt.v0(),
          }),
        ).toXdr('base64'),
      },
    ],
  });
  const simulated = () => ({
    latestLedger: 9,
    minResourceFee: '5000',
    transactionData: new SorobanDataBuilder()
      .setResources(1_000_000, 100, 200)
      .setResourceFee('5000')
      .build()
      .toXdr('base64'),
    results: [{ xdr: xdr.ScVal.scvVoid().toXdr('base64'), auth: [] }],
  });
  const base = { getLedgerEntries: account, simulateTransaction: simulated };

  it('reports the hash before anything is sent', async () => {
    const { submitter, calls, sent } = direct({
      ...base,
      sendTransaction: () => ({ status: 'PENDING', hash: 'x', latestLedger: 9 }),
      getTransaction: () => ({ status: 'SUCCESS' }),
    });
    let hash: string | undefined;
    const outcome = await submitter.submit(func, auth, {
      onSigned: async (h) => {
        hash = h;
        expect(calls).not.toContain('sendTransaction');
      },
    });
    expect(outcome).toEqual({ status: 'accepted', txHash: hash, reference: null });

    const envelope = xdr.TransactionEnvelope.fromXdr(sent[0]!, 'base64');
    if (envelope.type !== 'envelopeTypeTx') throw new Error('unexpected envelope');
    const { tx } = envelope.v1;
    expect(tx.seqNum).toBe(42n);
    if (tx.ext.type !== 'sorobanData') throw new Error('no soroban data');
    const { resources, resourceFee } = tx.ext.sorobanData;
    // Headroom over the simulation, and a fee that covers it exactly once.
    expect(resources.instructions).toBeGreaterThan(1_000_000);
    expect(resources.writeBytes).toBeGreaterThan(200);
    expect(BigInt(tx.fee)).toBe(10_000n + resourceFee);
  });

  it('does not send what the simulation refuses', async () => {
    const { submitter, calls } = direct({
      ...base,
      simulateTransaction: () => ({ latestLedger: 9, error: 'HostError: Error(Contract, #4007)' }),
    });
    expect(await submitter.submit(func, auth)).toMatchObject({
      status: 'rejected',
      code: 'simulation_failed',
    });
    expect(calls).not.toContain('sendTransaction');
  });

  it.each([
    [
      'RPC is down before sending',
      { simulateTransaction: () => new TypeError('down') },
      'unavailable',
    ],
    [
      'the source account is missing',
      { getLedgerEntries: () => ({ entries: [], latestLedger: 9 }) },
      'unavailable',
    ],
    [
      'the network is busy',
      { sendTransaction: () => ({ status: 'TRY_AGAIN_LATER' }) },
      'unavailable',
    ],
    ['the transaction is refused', { sendTransaction: () => ({ status: 'ERROR' }) }, 'unavailable'],
  ])('when %s, nothing happened and it can be tried again', async (_, override, status) => {
    const { submitter } = direct({ ...base, ...override });
    expect(await submitter.submit(func, auth)).toMatchObject({ status });
  });

  it('does not claim to know the outcome when the answer is lost', async () => {
    const { submitter } = direct({
      ...base,
      sendTransaction: () => new TypeError('connection reset'),
      getTransaction: () => ({ status: 'NOT_FOUND' }),
    });
    const outcome = await submitter.submit(func, auth);
    expect(outcome).toMatchObject({ status: 'unknown' });
  }, 20_000);

  it.each([-32603, -32001, -32004, -32098])(
    'looks for the transaction when an overloaded node answers %s',
    async (code) => {
      const { submitter, calls } = direct({
        ...base,
        sendTransaction: () => ({ code }),
        getTransaction: () => ({ status: 'SUCCESS' }),
      });
      expect(await submitter.submit(func, auth)).toMatchObject({ status: 'accepted' });
      expect(calls.at(-1)).toBe('getTransaction');
    },
  );

  it('does not wait for a transaction that the node cannot even read', async () => {
    const { submitter, calls } = direct({ ...base, sendTransaction: () => ({ code: -32602 }) });
    expect(await submitter.submit(func, auth)).toMatchObject({
      status: 'rejected',
      code: 'send_failed',
    });
    expect(calls).not.toContain('getTransaction');
  });

  it('uses each source account for one transaction at a time', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { submitter } = direct({
      ...base,
      sendTransaction: () => ({ status: 'PENDING' }),
      getTransaction: () => ({ status: 'SUCCESS' }),
    });
    const first = submitter.submit(func, auth, { onSigned: () => gate });
    await new Promise((r) => setTimeout(r, 20));
    expect(await submitter.submit(func, auth)).toEqual({
      status: 'unavailable',
      reason: 'all source accounts are busy',
    });
    release();
    expect((await first).status).toBe('accepted');
  });
});

describe('transferCall', () => {
  it('accepts every destination kind and carries the exact amount', () => {
    const huge = 2n ** 127n - 1n;
    const { args } = transferCall({ token: TOKEN, from: POOL, to: POOL, amount: huge });
    expect(args[0]!.toXdr('base64')).toBe(new Address(POOL).toScVal().toXdr('base64'));
    expect(args[2]!.toXdr('base64')).toBe(nativeToScVal(huge, { type: 'i128' }).toXdr('base64'));
  });
});
