import { readFileSync } from 'node:fs';
import {
  ADMIN_RULE_ID,
  assetContractId,
  attachSignatures,
  authEntryDigest,
  type ContractArtifacts,
  type ContractCall,
  type DeployContext,
  deployPooledAccount,
  deploySharedContracts,
  externalSignerScVal,
  hostFunction,
  type PayoutLimits,
  parseSimulation,
  payoutLimitsScVal,
  RpcClient,
  randomNonce,
  readContractInstance,
  readSequence,
  type SharedContracts,
  sendAndWait,
  simulationTransaction,
  sleep,
  type TxResult,
  transferCall,
  unsignedAuthEntry,
  withHeadroom,
} from '@muxledger/stellar';
import {
  Account,
  Address,
  Asset,
  hash,
  Keypair,
  nativeToScVal,
  Operation,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';

const artifact = (name: string) =>
  new Uint8Array(
    readFileSync(new URL(`../../contracts/artifacts/muxledger_${name}.wasm`, import.meta.url)),
  );

export const artifacts = (): ContractArtifacts => ({
  pooledAccount: artifact('pooled_account'),
  payoutPolicy: artifact('payout_policy'),
  thresholdPolicy: artifact('threshold_policy'),
  ed25519Verifier: artifact('ed25519_verifier'),
  webAuthnVerifier: artifact('webauthn_verifier'),
  feeForwarder: artifact('fee_forwarder'),
});

/** A disposable corner of the local network: funded accounts, an asset, a pool. */
export class Chain {
  readonly rpc: RpcClient;
  /** Pays for everything. */
  readonly root: Keypair;
  shared!: SharedContracts;

  constructor(
    readonly rpcUrl: string,
    readonly networkPassphrase: string,
  ) {
    this.rpc = new RpcClient({ url: rpcUrl });
    this.root = Keypair.random();
  }

  static async create(rpcUrl: string, networkPassphrase: string): Promise<Chain> {
    const chain = new Chain(rpcUrl, networkPassphrase);
    await chain.friendbot(chain.root.publicKey());
    chain.shared = await deploySharedContracts(chain.context(), artifacts());
    return chain;
  }

  context(source: Keypair = this.root): DeployContext {
    return { rpc: this.rpc, networkPassphrase: this.networkPassphrase, source };
  }

  async friendbot(address: string): Promise<void> {
    // (Testnet's is at https://friendbot.stellar.org.)
    const friendbot =
      process.env['TEST_FRIENDBOT_URL'] ?? `${new URL(this.rpcUrl).origin}/friendbot`;
    const response = await fetch(`${friendbot}?addr=${address}`);
    if (!response.ok)
      throw new Error(`friendbot: HTTP ${response.status} ${await response.text()}`);
  }

  async fundedAccount(): Promise<Keypair> {
    const account = Keypair.random();
    await this.send(
      this.root,
      Operation.createAccount({ destination: account.publicKey(), startingBalance: '100' }),
    );
    return account;
  }

  send(
    source: Keypair,
    operation: Parameters<typeof sendAndWait>[0]['operation'],
  ): Promise<TxResult> {
    return sendAndWait({ ...this.context(source), operation });
  }

  /** A fresh issued asset with its Stellar Asset Contract deployed. */
  async issueAsset(code: string, options: { clawback?: boolean } = {}): Promise<TestAsset> {
    const issuer = await this.fundedAccount();
    if (options.clawback) {
      // AUTH_REVOCABLE | AUTH_CLAWBACK_ENABLED
      await this.send(issuer, Operation.setOptions({ setFlags: 10 }));
    }
    const asset = new Asset(code, issuer.publicKey());
    await this.send(this.root, Operation.createStellarAssetContract({ asset }));
    const contract = assetContractId({ code, issuer: issuer.publicKey() }, this.networkPassphrase);
    return { asset, issuer, contract, code };
  }

  async nativeContract(): Promise<string> {
    const contract = Asset.native().contractId(this.networkPassphrase);
    if (!(await readContractInstance(this.rpc, contract)).exists) {
      await this.send(this.root, Operation.createStellarAssetContract({ asset: Asset.native() }));
    }
    return contract;
  }

  /** An account holding `amount` of `asset`, ready to pay. */
  async holder(asset: TestAsset, amount: bigint): Promise<Keypair> {
    const account = await this.fundedAccount();
    await this.send(account, Operation.changeTrust({ asset: asset.asset }));
    if (amount > 0n) {
      await this.send(
        asset.issuer,
        Operation.payment({
          destination: account.publicKey(),
          asset: asset.asset,
          amount: units(amount),
        }),
      );
    }
    return account;
  }

  /** Real SAC transfer from a classic account to any kind of address. */
  transfer(from: Keypair, token: string, to: string, amount: bigint): Promise<TxResult> {
    const call = transferCall({ token, from: from.publicKey(), to, amount });
    return this.send(
      from,
      Operation.invokeContractFunction({
        contract: call.contract,
        function: call.method,
        args: call.args,
      }),
    );
  }

  clawback(asset: TestAsset, from: string, amount: bigint): Promise<TxResult> {
    return this.send(
      asset.issuer,
      Operation.invokeContractFunction({
        contract: asset.contract,
        function: 'clawback',
        args: [new Address(from).toScVal(), nativeToScVal(amount, { type: 'i128' })],
      }),
    );
  }

  /** A transaction of somebody who composes it by hand, with any authorization entries. */
  async sendRaw(
    source: Keypair,
    func: xdr.HostFunction,
    auth: xdr.SorobanAuthorizationEntry[],
  ): Promise<{ hash: string; status: string }> {
    const draft = simulationTransaction(func, auth, this.networkPassphrase, source.publicKey());
    const simulation = parseSimulation(
      await this.rpc.simulateTransaction(draft.toXdr(), 'enforce'),
    );
    const tx = new TransactionBuilder(
      new Account(source.publicKey(), await readSequence(this.rpc, source)),
      {
        fee: '10000',
        networkPassphrase: this.networkPassphrase,
        sorobanData: withHeadroom(simulation),
      },
    )
      .addOperation(Operation.invokeHostFunction({ func, auth }))
      .setTimeout(60)
      .build();
    tx.sign(source);
    await this.rpc.sendTransaction(tx.toXdr());
    const hash = Buffer.from(tx.hash()).toString('hex');
    for (;;) {
      const { status } = await this.rpc.getTransaction(hash);
      if (status !== 'NOT_FOUND') return { hash, status };
      await sleep(300);
    }
  }

  /** An operation of the pool's admins, with as many signatures as its threshold asks for. */
  async asAdmins(pool: TestPool, call: ContractCall): Promise<TxResult> {
    const entry = unsignedAuthEntry({
      account: pool.address,
      call,
      nonce: randomNonce(),
      expirationLedger: (await this.rpc.getLatestLedger()) + 100,
    });
    const digest = authEntryDigest(entry, [ADMIN_RULE_ID], this.networkPassphrase);
    const signed = await attachSignatures(
      entry,
      pool.admins.slice(0, 2).map((admin) => ({
        signer: { verifier: this.shared.ed25519Verifier, publicKey: admin.rawPublicKey() },
        signature: new Uint8Array(admin.sign(digest)),
      })),
      [ADMIN_RULE_ID],
      this.networkPassphrase,
    );
    return this.send(
      this.root,
      Operation.invokeHostFunction({ func: hostFunction(call), auth: [signed] }),
    );
  }

  /** Another payout rule for a token the pool already has one for. */
  addPayoutRule(pool: TestPool, token: string, limits: PayoutLimits): Promise<TxResult> {
    return this.asAdmins(pool, {
      contract: pool.address,
      method: 'add_context_rule',
      args: [
        xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('CallContract'), new Address(token).toScVal()]),
        xdr.ScVal.scvString('sweep'),
        xdr.ScVal.scvVoid(),
        xdr.ScVal.scvVec([
          externalSignerScVal({
            verifier: this.shared.ed25519Verifier,
            publicKey: pool.operator.rawPublicKey(),
          }),
        ]),
        xdr.ScVal.scvMap([
          new xdr.ScMapEntry({
            key: new Address(this.shared.payoutPolicy).toScVal(),
            val: payoutLimitsScVal(limits),
          }),
        ]),
      ],
    });
  }

  async deployPool(tokens: string[], limits: Partial<PayoutLimits> = {}): Promise<TestPool> {
    const operator = Keypair.random();
    const admins = [Keypair.random(), Keypair.random(), Keypair.random()];
    const guardian = await this.fundedAccount();
    const deployed = await deployPooledAccount(this.context(), artifacts(), this.shared, {
      admins: admins.map((a) => a.rawPublicKey()),
      adminThreshold: 2,
      operator: operator.rawPublicKey(),
      salt: hash(Keypair.random().publicKey()),
      guardians: [guardian.publicKey()],
      payouts: tokens.map((token) => ({
        token,
        limits: {
          maxPerTransfer: 1_000_000_000n,
          maxPerWindow: 10_000_000_000n,
          windowSeconds: 86_400n,
          allowedDestinations: [],
          ...limits,
        },
      })),
    });
    return {
      address: deployed.account,
      operator,
      admins,
      guardian,
      ruleOf: (token) => deployed.rules.find((r) => r.token === token)!.ruleId,
    };
  }
}

export interface TestAsset {
  asset: Asset;
  issuer: Keypair;
  contract: string;
  code: string;
}

export interface TestPool {
  address: string;
  operator: Keypair;
  admins: Keypair[];
  guardian: Keypair;
  ruleOf(token: string): number;
}

/** Smallest units to the decimal string classic operations want. */
function units(amount: bigint): string {
  const text = amount.toString().padStart(8, '0');
  return `${text.slice(0, -7)}.${text.slice(-7)}`;
}
