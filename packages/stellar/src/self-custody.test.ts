import { createHash, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  Address,
  Asset,
  Keypair,
  Networks,
  StrKey,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_CODE,
  AccountCheckError,
  type AccountReader,
  addSignerCall,
  checkNewAccount,
  checkPasskeyApproval,
  ownerRules,
  passkeyAuthorization,
  passkeyForwardAuthorization,
  passkeyKeyData,
  passkeyPublicKey,
  rawLowS,
  type ShownApproval,
  webAuthnSignature,
} from './self-custody.js';
import {
  authEntryDigest,
  type ContextRule,
  type ExternalSigner,
  transferCall,
} from './smart-account.js';

const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest();

/** A P-256 key as a passkey holds it, and its public key as a browser hands it over (SPKI). */
function passkey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { privateKey, publicKey, spki: publicKey.export({ type: 'spki', format: 'der' }) };
}

const flip = (raw: Buffer) => {
  const s = BigInt(`0x${raw.subarray(32).toString('hex')}`);
  return Buffer.concat([
    raw.subarray(0, 32),
    Buffer.from((ORDER - s).toString(16).padStart(64, '0'), 'hex'),
  ]);
};

describe('a passkey signer', () => {
  it('is its public key, the hash of its domain, and its credential ID', () => {
    const { spki } = passkey();
    const publicKey = passkeyPublicKey(spki);
    expect(publicKey).toHaveLength(65);
    expect(publicKey[0]).toBe(0x04);
    const keyData = Buffer.from(
      passkeyKeyData({ publicKey, domain: 'sign.example.com', credentialId: Buffer.from('id') }),
    );
    expect(keyData.subarray(0, 65)).toEqual(Buffer.from(publicKey));
    expect(keyData.subarray(65, 97)).toEqual(sha256('sign.example.com'));
    expect(keyData.subarray(97).toString()).toBe('id');
  });

  it('refuses what is not a P-256 key, or not a domain', () => {
    const ed25519 = generateKeyPairSync('ed25519').publicKey.export({
      type: 'spki',
      format: 'der',
    });
    expect(() => passkeyPublicKey(ed25519)).toThrow('P-256');
    const publicKey = passkeyPublicKey(passkey().spki);
    expect(() =>
      passkeyKeyData({ publicKey: publicKey.subarray(1), domain: 'a.example' }),
    ).toThrow();
    expect(() => passkeyKeyData({ publicKey, domain: 'https://a.example/' })).toThrow('domain');
  });
});

describe('a passkey signature', () => {
  const message = Buffer.from('authenticator data and the hash of the client data');

  it('comes from DER as r and s, still valid', () => {
    const { privateKey, publicKey } = passkey();
    for (let i = 0; i < 20; i++) {
      const raw = rawLowS(sign('sha256', message, privateKey));
      expect(raw).toHaveLength(64);
      expect(verify('sha256', message, { key: publicKey, dsaEncoding: 'ieee-p1363' }, raw)).toBe(
        true,
      );
    }
  });

  it('has its s in the lower half, as the network takes it', () => {
    const { privateKey, publicKey } = passkey();
    for (let i = 0; i < 20; i++) {
      const low = rawLowS(sign('sha256', message, privateKey));
      const high = flip(Buffer.from(low));
      // Both are valid ECDSA; only the low one is taken, so the high one is turned into it.
      expect(verify('sha256', message, { key: publicKey, dsaEncoding: 'ieee-p1363' }, high)).toBe(
        true,
      );
      expect(rawLowS(high)).toEqual(low);
      expect(BigInt(`0x${Buffer.from(low).subarray(32).toString('hex')}`) <= ORDER >> 1n).toBe(
        true,
      );
    }
  });

  it('refuses what is not one', () => {
    for (const bad of [
      Buffer.alloc(10),
      Buffer.from('3006020101020101ff', 'hex'),
      Buffer.from('30060201010201', 'hex'),
      Buffer.alloc(64),
    ]) {
      expect(() => rawLowS(bad), bad.toString('hex')).toThrow();
    }
  });

  it('goes to the account as the XDR of WebAuthnSigData', () => {
    const { privateKey } = passkey();
    const authenticatorData = Buffer.concat([
      sha256('sign.example.com'),
      Buffer.from([5, 0, 0, 0, 1]),
    ]);
    const clientDataJSON = Buffer.from('{"type":"webauthn.get","challenge":"abc"}');
    const der = sign(
      'sha256',
      Buffer.concat([authenticatorData, sha256(clientDataJSON)]),
      privateKey,
    );
    const fields = scValToNative(
      xdr.ScVal.fromXDR(
        Buffer.from(webAuthnSignature({ signature: der, authenticatorData, clientDataJSON })),
      ),
    ) as Record<string, Buffer>;
    expect(Object.keys(fields).sort()).toEqual(['authenticator_data', 'client_data', 'signature']);
    expect(Buffer.from(fields.authenticator_data!)).toEqual(authenticatorData);
    expect(Buffer.from(fields.client_data!)).toEqual(clientDataJSON);
    expect(Buffer.from(fields.signature!)).toEqual(Buffer.from(rawLowS(der)));
  });
});

describe('what the signing page checks before a passkey signs', () => {
  const passphrase = Networks.TESTNET;
  const contract = () => StrKey.encodeContract(randomBytes(32));
  const account = contract();
  const token = contract();
  const forwarder = contract();
  const destination = Keypair.random().publicKey();
  const collector = Keypair.random().publicKey();
  const xlm = Asset.native().contractId(passphrase);
  const amount = 25_000_000n;
  const call = transferCall({ token, from: account, to: destination, amount });
  const payment = (fee: bigint | null): ShownApproval => ({
    kind: 'payment',
    account,
    token,
    amount,
    destination,
    fee,
  });
  type Made = { entry: xdr.SorobanAuthorizationEntry; challenge: Uint8Array };
  const direct = (paid = call, from = account): Made =>
    passkeyAuthorization({
      account: from,
      call: paid,
      expirationLedger: 1_000,
      networkPassphrase: passphrase,
    });
  const forwarded = (fee: bigint, feeToken = xlm): Made =>
    passkeyForwardAuthorization({
      account,
      forwarder,
      feeToken,
      fee,
      collector,
      call,
      expirationLedger: 1_000,
      networkPassphrase: passphrase,
    });
  const check =
    (made: Made, shown: ShownApproval, networkPassphrase = passphrase) =>
    () =>
      checkPasskeyApproval({
        entry: made.entry.toXDR('base64'),
        challenge: made.challenge,
        shown,
        networkPassphrase,
      });
  /** As whoever prepares it would: another tree, with the digest that fits it. */
  const tampered = (made: Made, more: xdr.SorobanAuthorizedInvocation): Made => {
    const root = made.entry.rootInvocation;
    const entry = new xdr.SorobanAuthorizationEntry({
      credentials: made.entry.credentials,
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: root.function,
        subInvocations: [...root.subInvocations, more],
      }),
    });
    return { entry, challenge: authEntryDigest(entry, ownerRules(entry), passphrase) };
  };

  it('lets a payment be signed that is the one shown, and pays back no more than the fee shown', () => {
    expect(check(direct(), payment(null))).not.toThrow();
    // The business pays the fee after all: the customer pays less than shown.
    expect(check(direct(), payment(400_000n))).not.toThrow();
    expect(check(forwarded(300_000n), payment(300_000n))).not.toThrow();
    expect(check(forwarded(250_000n), payment(300_000n))).not.toThrow();
    expect(check(forwarded(0n), payment(300_000n))).not.toThrow();
  });

  it('refuses a payment of anything else, to anybody else, or from another account', () => {
    const paying = (changes: Partial<{ token: string; to: string; amount: bigint }>) =>
      direct(transferCall({ token, from: account, to: destination, amount, ...changes }));
    expect(check(paying({ amount: amount + 1n }), payment(null))).toThrow('not the payment shown');
    expect(check(paying({ to: Keypair.random().publicKey() }), payment(null))).toThrow(
      'not the payment shown',
    );
    expect(check(paying({ token: contract() }), payment(null))).toThrow('not the payment shown');
    const theirs = contract();
    expect(
      check(
        direct(transferCall({ token, from: theirs, to: destination, amount }), theirs),
        payment(null),
      ),
    ).toThrow('not for the account shown');
  });

  it('refuses a fee that is more than shown, or not shown, or not in XLM', () => {
    expect(check(forwarded(300_001n), payment(300_000n))).toThrow('more than 300000');
    expect(check(forwarded(300_000n), payment(null))).toThrow('none is shown');
    expect(check(forwarded(300_000n, token), payment(300_000n))).toThrow('not the payment shown');
  });

  it('refuses whatever more it would authorize, even with the digest that fits it', () => {
    const more = (to: string) =>
      new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(token).toScAddress(),
            functionName: 'transfer',
            args: transferCall({ token, from: account, to, amount: 1n }).args,
          }),
        ),
        subInvocations: [],
      });
    const thief = Keypair.random().publicKey();
    expect(check(tampered(direct(), more(thief)), payment(null))).toThrow('not the payment shown');
    expect(check(tampered(forwarded(300_000n), more(thief)), payment(300_000n))).toThrow(
      'not the payment shown',
    );
  });

  it('refuses a challenge that is not the digest of the entry, on this network', () => {
    expect(check({ entry: direct().entry, challenge: direct().challenge }, payment(null))).toThrow(
      'challenge',
    );
    expect(check(direct(), payment(null), Networks.PUBLIC)).toThrow('challenge');
    expect(() =>
      checkPasskeyApproval({
        entry: 'AAAA',
        challenge: new Uint8Array(32),
        shown: payment(null),
        networkPassphrase: passphrase,
      }),
    ).toThrow('not an authorization entry');
  });

  it('lets a backup device be added that is the passkey made, with the verifier of the account', () => {
    const verifier = contract();
    const keyData = passkeyKeyData({
      publicKey: passkeyPublicKey(passkey().spki),
      domain: 'sign.example.com',
      credentialId: randomBytes(16),
    });
    const adding = (signer: ExternalSigner) => direct(addSignerCall(account, signer));
    const shown: ShownApproval = {
      kind: 'add_device',
      account,
      signer: { verifier, publicKey: keyData },
    };
    expect(check(adding({ verifier, publicKey: keyData }), shown)).not.toThrow();
    // A verifier of somebody else's, which might take any signature: the account would be theirs.
    expect(check(adding({ verifier: contract(), publicKey: keyData }), shown)).toThrow(
      'another signer',
    );
    const other = passkeyKeyData({
      publicKey: passkeyPublicKey(passkey().spki),
      domain: 'sign.example.com',
      credentialId: randomBytes(16),
    });
    expect(check(adding({ verifier, publicKey: other }), shown)).toThrow('another signer');
    expect(check(direct(), shown)).toThrow('another signer');
  });
});

describe('what the signing page checks of a new account', () => {
  const contract = () => StrKey.encodeContract(randomBytes(32));
  const account = contract();
  const verifier = contract();
  const policy = contract();
  const keyData = passkeyKeyData({
    publicKey: passkeyPublicKey(passkey().spki),
    domain: 'sign.example.com',
    credentialId: randomBytes(16),
  });
  const owner = (changes: Partial<ContextRule> = {}): ContextRule => ({
    id: 0,
    name: 'admin',
    contract: null,
    validUntil: null,
    signers: [{ kind: 'external', verifier, publicKey: keyData, id: 0 }],
    policies: [{ address: policy, id: 0 }],
    ...changes,
  });
  /** The network, as it would be for an account made honestly, but for `changes`. */
  const reader = (
    changes: Partial<{
      code: Record<string, string | null>;
      rules: ContextRule[];
      threshold: number | null;
      guardians: string[];
    }> = {},
  ): AccountReader => {
    const code: Record<string, string | null> = {
      [account]: ACCOUNT_CODE.account,
      [verifier]: ACCOUNT_CODE.verifier,
      [policy]: ACCOUNT_CODE.threshold,
      ...changes.code,
    };
    return {
      code: async (c) => code[c] ?? null,
      rules: async () => changes.rules ?? [owner()],
      threshold: async () => ('threshold' in changes ? changes.threshold! : 1),
      guardians: async () => changes.guardians ?? [],
    };
  };
  const check = (read: AccountReader, key = keyData) =>
    checkNewAccount(read, { account, keyData: key });

  it('knows the code of this build', () => {
    const sums = readFileSync(
      new URL('../../../contracts/artifacts/SHA256SUMS', import.meta.url),
      'utf8',
    );
    const of = (file: string) =>
      sums
        .split('\n')
        .find((line) => line.endsWith(file))
        ?.split(/\s+/)[0];
    expect(ACCOUNT_CODE).toEqual({
      account: of('muxledger_pooled_account.wasm'),
      verifier: of('muxledger_webauthn_verifier.wasm'),
      threshold: of('muxledger_threshold_policy.wasm'),
    });
  });

  it('passes an account that is its passkey alone, in the code of this build', async () => {
    await expect(check(reader())).resolves.toBeUndefined();
  });

  it('refuses one that runs other code, or whose verifier or policy does', async () => {
    const other = randomBytes(32).toString('hex');
    await expect(check(reader({ code: { [account]: other } }))).rejects.toThrow(
      'its account runs other code',
    );
    await expect(check(reader({ code: { [account]: null } }))).rejects.toThrow('does not exist');
    await expect(check(reader({ code: { [verifier]: other } }))).rejects.toThrow(
      'its verifier runs other code',
    );
    await expect(check(reader({ code: { [policy]: other } }))).rejects.toThrow(
      'its policy runs other code',
    );
  });

  it("refuses one with another signer, or another rule than its owner's", async () => {
    const otherKey = passkeyKeyData({
      publicKey: passkeyPublicKey(passkey().spki),
      domain: 'sign.example.com',
      credentialId: randomBytes(16),
    });
    await expect(check(reader(), otherKey)).rejects.toThrow('not this passkey alone');
    await expect(
      check(
        reader({
          rules: [
            owner({
              signers: [
                { kind: 'external', verifier, publicKey: keyData, id: 0 },
                { kind: 'external', verifier, publicKey: otherKey, id: 1 },
              ],
            }),
          ],
        }),
      ),
    ).rejects.toThrow('not this passkey alone');
    await expect(
      check(
        reader({
          rules: [owner({ signers: [{ kind: 'delegated', address: contract(), id: 0 }] })],
        }),
      ),
    ).rejects.toThrow('not this passkey alone');
    await expect(
      check(reader({ rules: [owner(), owner({ id: 1, name: 'payouts', contract: contract() })] })),
    ).rejects.toThrow('another rule');
    await expect(check(reader({ rules: [owner({ contract: contract() })] }))).rejects.toThrow(
      'another rule',
    );
    await expect(check(reader({ rules: [owner({ validUntil: 1_000 })] }))).rejects.toThrow(
      'another rule',
    );
    await expect(check(reader({ rules: [] }))).rejects.toThrow('another rule');
  });

  it('refuses one that takes other than one signature, or has a guardian', async () => {
    await expect(check(reader({ rules: [owner({ policies: [] })] }))).rejects.toThrow(
      'another policy',
    );
    await expect(
      check(
        reader({
          rules: [
            owner({
              policies: [
                { address: policy, id: 0 },
                { address: contract(), id: 1 },
              ],
            }),
          ],
        }),
      ),
    ).rejects.toThrow('another policy');
    await expect(check(reader({ threshold: 0 }))).rejects.toThrow('takes 0 signatures');
    await expect(check(reader({ threshold: 2 }))).rejects.toThrow('takes 2 signatures');
    await expect(check(reader({ threshold: null }))).rejects.toThrow('takes no signatures');
    await expect(check(reader({ guardians: [Keypair.random().publicKey()] }))).rejects.toThrow(
      'guardian',
    );
  });

  it('says which failures are about the account, and which about reading the network', async () => {
    await expect(
      check(reader({ guardians: [Keypair.random().publicKey()] })),
    ).rejects.toBeInstanceOf(AccountCheckError);
    const broken = { ...reader(), rules: async () => Promise.reject(new Error('RPC down')) };
    await expect(check(broken)).rejects.not.toBeInstanceOf(AccountCheckError);
  });
});
