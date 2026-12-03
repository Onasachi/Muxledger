import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  ACCOUNT_CODE,
  AccountCheckError,
  type AccountReader,
  addSignerCall,
  hostFunction,
  passkeyAuthorization,
  passkeyForwardAuthorization,
  passkeyKeyData,
  passkeyPublicKey,
  transferCall,
} from '@muxledger/stellar';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

const { assetContract, checkAccount, checkDevice, checkPayment } = await import('./sign-check.js');

const PASSPHRASE = Networks.TESTNET;
const usdc = { code: 'USDC', issuer: Keypair.random().publicKey() };
const token = assetContract(usdc, PASSPHRASE);
const account = StrKey.encodeContract(randomBytes(32));
const destination = Keypair.random().publicKey();
const b64 = (data: Uint8Array) => Buffer.from(data).toString('base64url');

/** What the signing service hands over for a passkey, built as it builds it. */
function passkey(made: { entry: { toXDR(format: 'base64'): string }; challenge: Uint8Array }) {
  return {
    method: 'passkey' as const,
    challenge: b64(made.challenge),
    entry: made.entry.toXDR('base64'),
    rp_id: 'sign.example.com',
    allow: [],
  };
}

const shown = (changes: object = {}) => ({
  account,
  asset: usdc,
  amount: '25000000',
  destination,
  fee: null as string | null,
  ...changes,
});

describe('the check of what a customer is to sign for a payment', () => {
  const pay = (amount = 25_000_000n) =>
    passkeyAuthorization({
      account,
      call: transferCall({ token, from: account, to: destination, amount }),
      expirationLedger: 1_000,
      networkPassphrase: PASSPHRASE,
    });

  it('names XLM and issued assets by their contract on this network', () => {
    expect(assetContract({ code: 'XLM', issuer: null }, PASSPHRASE)).toBe(
      Asset.native().contractId(PASSPHRASE),
    );
    expect(token).toBe(new Asset('USDC', usdc.issuer).contractId(PASSPHRASE));
  });

  it('passes a passkey payment that is the one shown, and nothing else', () => {
    expect(() => checkPayment(passkey(pay()), shown(), PASSPHRASE)).not.toThrow();
    expect(() => checkPayment(passkey(pay(25_000_001n)), shown(), PASSPHRASE)).toThrow();
    expect(() =>
      checkPayment(
        passkey(pay()),
        shown({ destination: Keypair.random().publicKey() }),
        PASSPHRASE,
      ),
    ).toThrow();
    expect(() =>
      checkPayment(passkey(pay()), shown({ asset: { code: 'XLM', issuer: null } }), PASSPHRASE),
    ).toThrow();
    expect(() => checkPayment(passkey(pay()), shown({ amount: '25e6' }), PASSPHRASE)).toThrow();
  });

  it('passes a fee paid back that is no more than shown', () => {
    const forwarded = passkeyForwardAuthorization({
      account,
      forwarder: StrKey.encodeContract(randomBytes(32)),
      feeToken: Asset.native().contractId(PASSPHRASE),
      fee: 261_812n,
      collector: Keypair.random().publicKey(),
      call: transferCall({ token, from: account, to: destination, amount: 25_000_000n }),
      expirationLedger: 1_000,
      networkPassphrase: PASSPHRASE,
    });
    expect(() =>
      checkPayment(passkey(forwarded), shown({ fee: '261812' }), PASSPHRASE),
    ).not.toThrow();
    expect(() => checkPayment(passkey(forwarded), shown({ fee: '261811' }), PASSPHRASE)).toThrow(
      'more than',
    );
    expect(() => checkPayment(passkey(forwarded), shown(), PASSPHRASE)).toThrow('none is shown');
  });

  it('passes a wallet transaction that is the payment shown, on this network', () => {
    const customer = Keypair.random().publicKey();
    const wallet = (to = destination, amount = 25_000_000n, passphrase = PASSPHRASE) => {
      const call = transferCall({ token, from: customer, to, amount });
      const tx = new TransactionBuilder(new Account(customer, '1'), {
        fee: '100',
        networkPassphrase: passphrase,
      })
        .addOperation(Operation.invokeHostFunction({ func: hostFunction(call), auth: [] }))
        .setTimeout(300)
        .build();
      return {
        method: 'wallet' as const,
        transaction: tx.toXDR(),
        network_passphrase: passphrase,
        address: customer,
      };
    };
    const theirs = shown({ account: customer });
    expect(() => checkPayment(wallet(), theirs, PASSPHRASE)).not.toThrow();
    expect(() => checkPayment(wallet(Keypair.random().publicKey()), theirs, PASSPHRASE)).toThrow();
    expect(() => checkPayment(wallet(destination, 1n), theirs, PASSPHRASE)).toThrow();
    expect(() =>
      checkPayment(wallet(destination, 25_000_000n, Networks.PUBLIC), theirs, PASSPHRASE),
    ).toThrow();
    expect(() => checkPayment(wallet(), shown(), PASSPHRASE)).toThrow();
  });
});

describe('the check of what a customer is to approve for a backup device', () => {
  const verifier = StrKey.encodeContract(randomBytes(32));
  const domain = 'sign.example.com';
  /** A passkey as this browser just made it: its SPKI and ID, as the browser hands them over. */
  const newPasskey = () => {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    return { credential_id: b64(randomBytes(20)), public_key: b64(spki) };
  };
  const adding = (made: { credential_id: string; public_key: string }, using = verifier) =>
    passkey(
      passkeyAuthorization({
        account,
        call: addSignerCall(account, {
          verifier: using,
          publicKey: passkeyKeyData({
            publicKey: passkeyPublicKey(Buffer.from(made.public_key, 'base64url')),
            domain,
            credentialId: Buffer.from(made.credential_id, 'base64url'),
          }),
        }),
        expirationLedger: 1_000,
        networkPassphrase: PASSPHRASE,
      }),
    );
  const check = (
    approval: ReturnType<typeof passkey>,
    made: { credential_id: string; public_key: string },
    on = domain,
  ) =>
    checkDevice({
      approval,
      account,
      domain: on,
      made,
      verifierOf: async () => verifier,
      networkPassphrase: PASSPHRASE,
    });

  it('passes the passkey made here, with the verifier of the account', async () => {
    const made = newPasskey();
    await expect(check(adding(made), made)).resolves.toBeUndefined();
  });

  it('refuses another passkey, another verifier, or another domain', async () => {
    const made = newPasskey();
    await expect(check(adding(newPasskey()), made)).rejects.toThrow('another signer');
    await expect(check(adding(made, StrKey.encodeContract(randomBytes(32))), made)).rejects.toThrow(
      'another signer',
    );
    await expect(check(adding(made), made, 'other.example.com')).rejects.toThrow('another domain');
  });
});

describe('the check of a new account, after a set-up with a passkey', () => {
  const domain = 'sign.example.com';
  const verifier = StrKey.encodeContract(randomBytes(32));
  const policy = StrKey.encodeContract(randomBytes(32));
  const made = (() => {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    return {
      credential_id: b64(randomBytes(20)),
      public_key: b64(publicKey.export({ type: 'spki', format: 'der' })),
    };
  })();
  /** The network, with the account made of `keyData` alone. */
  const network = (keyData: Uint8Array): AccountReader => ({
    code: async (c) =>
      ({
        [account]: ACCOUNT_CODE.account,
        [verifier]: ACCOUNT_CODE.verifier,
        [policy]: ACCOUNT_CODE.threshold,
      })[c] ?? null,
    rules: async () => [
      {
        id: 0,
        name: 'admin',
        contract: null,
        validUntil: null,
        signers: [{ kind: 'external', verifier, publicKey: keyData, id: 0 }],
        policies: [{ address: policy, id: 0 }],
      },
    ],
    threshold: async () => 1,
    guardians: async () => [],
  });
  const keyOf = (on: string) =>
    passkeyKeyData({
      publicKey: passkeyPublicKey(Buffer.from(made.public_key, 'base64url')),
      domain: on,
      credentialId: Buffer.from(made.credential_id, 'base64url'),
    });
  const check = (read: AccountReader, on = domain) =>
    checkAccount({ account, domain: on, made, networkPassphrase: PASSPHRASE, read });

  it('passes the account of the passkey made in this browser, for this domain', async () => {
    await expect(check(network(keyOf(domain)))).resolves.toBeUndefined();
  });

  it('refuses an account of anybody else, or of a passkey of another domain', async () => {
    const theirs = passkeyKeyData({
      publicKey: passkeyPublicKey(
        generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({
          type: 'spki',
          format: 'der',
        }),
      ),
      domain,
    });
    await expect(check(network(theirs))).rejects.toBeInstanceOf(AccountCheckError);
    await expect(check(network(keyOf('other.example.com')))).rejects.toBeInstanceOf(
      AccountCheckError,
    );
    await expect(check(network(keyOf(domain)), 'other.example.com')).rejects.toBeInstanceOf(
      AccountCheckError,
    );
  });
});
