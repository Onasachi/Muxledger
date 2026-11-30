import { encodeMuxedContract, hostFunction, transferCall } from '@muxledger/stellar';
import { Account, Keypair, Operation, StrKey, TransactionBuilder } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('./api', () => ({ apiUrl: () => 'http://api.invalid' }));

const { payInfo, submitPayment } = await import('./pay.js');

const PASSPHRASE = 'Test';
const pool = StrKey.encodeContract(Buffer.alloc(32, 1));
const token = StrKey.encodeContract(Buffer.alloc(32, 2));
const address = encodeMuxedContract(pool, 1_000_000_001n);
const info = {
  name: 'Acme',
  address_w: address,
  network_passphrase: PASSPHRASE,
  assets: [{ asset: 'USDC', asset_contract: token, issuer: null, decimals: 7 }],
};

function payment(to = address, amount = 5n) {
  const payer = Keypair.random();
  const call = transferCall({ token, from: payer.publicKey(), to, amount });
  const tx = new TransactionBuilder(new Account(payer.publicKey(), '1'), {
    fee: '100',
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(Operation.invokeHostFunction({ func: hostFunction(call), auth: [] }))
    .setTimeout(300)
    .build();
  tx.sign(payer);
  return { signed: tx.toXdr(), hash: Buffer.from(tx.hash()).toString('hex') };
}

/** What the RPC answers, by method. A function may throw: the answer got lost. */
let answers: Record<string, () => unknown>;
let calls: string[];

beforeEach(() => {
  process.env['STELLAR_RPC_URL'] = 'http://rpc.invalid';
  calls = [];
  // Nobody wants to wait a minute for an answer that does not come.
  const { setTimeout: wait } = globalThis;
  vi.stubGlobal('setTimeout', (fn: () => void, ms = 0) => wait(fn, Math.min(ms, 1)));
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
    const { id, method } = JSON.parse(String(init.body));
    calls.push(method);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: answers[method]!() }));
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const lost = () => {
  throw new Error('connection reset');
};
const pending = () => ({ status: 'PENDING', hash: '', latestLedger: 1 });
const landed = () => ({ status: 'SUCCESS', ledger: 77, latestLedger: 78 });
const nowhere = () => ({ status: 'NOT_FOUND', latestLedger: 78 });
/** One answer after the other, and the last again and again. */
const then = (...list: (() => object)[]) => {
  let i = 0;
  return () => list[Math.min(i++, list.length - 1)]!();
};
const at = (latestLedger: number) => () => ({ status: 'NOT_FOUND', latestLedger });

describe('a payment from the pay page', () => {
  it('is reported when it happened', async () => {
    const { signed, hash } = payment();
    answers = { sendTransaction: pending, getTransaction: landed };
    expect(await submitPayment(info, signed)).toEqual({ hash, ledger: 77 });
  });

  it('is found although the network refused the second copy of it', async () => {
    // The first copy was accepted, but the answer got lost, so it was sent again.
    const { signed, hash } = payment();
    answers = {
      sendTransaction: () => ({ status: 'ERROR', hash, latestLedger: 1 }),
      getTransaction: landed,
    };
    expect(await submitPayment(info, signed)).toEqual({ hash, ledger: 77 });
  });

  it('is found although the second copy was refused before the node had the ledger', async () => {
    const { signed, hash } = payment();
    answers = {
      sendTransaction: () => ({ status: 'ERROR', hash, latestLedger: 77 }),
      getTransaction: then(at(77), at(77), at(78), landed),
    };
    expect(await submitPayment(info, signed)).toEqual({ hash, ledger: 77 });
  });

  it('is found although nobody answered when it was sent', async () => {
    const { signed, hash } = payment();
    answers = { sendTransaction: lost, getTransaction: landed };
    expect(await submitPayment(info, signed)).toEqual({ hash, ledger: 77 });
  });

  it.each([
    ['nobody answers', lost, lost],
    ['it is not found in time', pending, nowhere],
    ['it is refused and nobody can say more', () => ({ status: 'ERROR' }), lost],
    ['it is refused and the node stands still', () => ({ status: 'ERROR' }), nowhere],
    ['the network is busy, and nobody can say more', () => ({ status: 'TRY_AGAIN_LATER' }), lost],
  ])(
    'is never said not to have been sent when %s',
    async (_, send, look) => {
      const { signed, hash } = payment();
      answers = { sendTransaction: send, getTransaction: look };
      const problem = await submitPayment(info, signed).catch((e: Error) => e.message);
      expect(problem).toContain(`Before paying again, look up transaction ${hash}`);
      expect(problem).not.toContain('Nothing was sent');
    },
    60_000,
  );

  it('is said not to have been sent when that is certain', async () => {
    const { signed } = payment();
    answers = {
      sendTransaction: () => ({ status: 'ERROR' }),
      getTransaction: then(at(77), lost, at(78), at(79)),
    };
    await expect(submitPayment(info, signed)).rejects.toThrow('refused this transaction');
    answers = {
      sendTransaction: () => ({ status: 'TRY_AGAIN_LATER' }),
      getTransaction: then(at(77), at(79)),
    };
    await expect(submitPayment(info, payment().signed)).rejects.toThrow('network is busy');
    answers = {
      sendTransaction: pending,
      getTransaction: () => ({ status: 'FAILED', latestLedger: 1 }),
    };
    await expect(submitPayment(info, payment().signed)).rejects.toThrow('Nothing was sent');
  });

  it('is found although another node was busy, after the first answer had got lost', async () => {
    // Nothing is sent again behind its back: what the second node says is not about the first copy.
    const { signed, hash } = payment();
    answers = {
      sendTransaction: then(lost as () => never, () => ({ status: 'TRY_AGAIN_LATER' })),
      getTransaction: landed,
    };
    expect(await submitPayment(info, signed)).toEqual({ hash, ledger: 77 });
    expect(calls.filter((c) => c === 'sendTransaction')).toHaveLength(1);
    answers = {
      sendTransaction: () => ({ status: 'TRY_AGAIN_LATER' }),
      getTransaction: then(at(77), at(78), landed),
    };
    expect(await submitPayment(info, payment().signed)).toMatchObject({ ledger: 77 });
  });

  it('is sent once, however often the button is pressed', async () => {
    const { signed, hash } = payment();
    answers = { sendTransaction: pending, getTransaction: landed };
    const results = await Promise.all([1, 2, 3].map(() => submitPayment(info, signed)));
    expect(results).toEqual(Array(3).fill({ hash, ledger: 77 }));
    expect(calls.filter((c) => c === 'sendTransaction')).toHaveLength(1);
  });

  it('is not sent if it is anything else', async () => {
    answers = {};
    const elsewhere = encodeMuxedContract(pool, 2n);
    const tooLong = 'A'.repeat(1_000_000);
    for (const signed of [payment(elsewhere).signed, payment(pool).signed, 'nonsense', tooLong]) {
      await expect(submitPayment(info, signed)).rejects.toThrow('not a payment to this address');
    }
    const other = { ...info, assets: [] };
    await expect(submitPayment(other, payment().signed)).rejects.toThrow('not a payment');
    expect(calls).toEqual([]);
  });
});

describe('what is known about an address', () => {
  it('is asked for once in a while, and errors are not remembered', async () => {
    let asked = 0;
    let status = 500;
    vi.stubGlobal('fetch', async () => {
      asked += 1;
      return new Response(JSON.stringify(info), { status });
    });
    await expect(payInfo(address)).rejects.toThrow('HTTP 500');
    status = 200;
    for (let i = 0; i < 5; i++) expect((await payInfo(address))?.name).toBe('Acme');
    expect(asked).toBe(2);
    expect(await payInfo('CABC')).toBeNull();
    expect(asked).toBe(2);
  });
});
