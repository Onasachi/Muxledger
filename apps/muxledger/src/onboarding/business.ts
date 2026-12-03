import { randomBytes } from 'node:crypto';
import {
  addMembership,
  type Business,
  businessesOf,
  createAsset,
  createTenant,
  type Database,
  type Developer,
  developerActor,
  LedgerError,
  type SecretBox,
  storeOperatorKey,
} from '@muxledger/core';
import {
  type ContractArtifacts,
  deployPooledAccount,
  deploySharedContracts,
  extendContract,
  type PayoutLimits,
  type RpcClient,
  readContextRules,
  readContractInstance,
  type SharedContracts,
} from '@muxledger/stellar';
import { Keypair, StrKey } from '@stellar/stellar-sdk';

/** An asset that a business made here accepts, and what may be paid out of it. */
export interface HostedAsset {
  code: string;
  /** Null for XLM. */
  issuer: string | null;
  /** Its Stellar Asset Contract. */
  contract: string;
  limits: PayoutLimits;
}

export interface BusinessMakerOptions {
  db: Database;
  rpc: RpcClient;
  networkPassphrase: string;
  /** Pays for the contracts. */
  deployer: Keypair;
  wasm: ContractArtifacts;
  /** Seals the payout key of each business. */
  sealBox: SecretBox;
  assets: HostedAsset[];
  maxBusinesses: number;
}

export type MakeBusiness = (developer: Developer, name: string) => Promise<Business>;

export interface BusinessMaker {
  make: MakeBusiness;
  /**
   * Extends the accounts of the businesses made here, and the contracts that they rely on, that
   * Stellar would archive within a month: an archived account pays nothing out until somebody
   * restores it. Returns the contracts that it extended.
   */
  keep(): Promise<string[]>;
}

/** Ledgers in a day, at five seconds each. */
const DAY = 17_280;
/** How long they are kept for, when they are extended. */
const KEEP_FOR = 120 * DAY;
/** How little may be left before they are extended. */
const EXTEND_BELOW = 30 * DAY;

/**
 * What the database is told of a business whose account was deployed: in one transaction, as the
 * onboarding role, which lets it write about a business only while it is being made.
 */
export async function recordBusiness(
  db: Database,
  sealBox: SecretBox,
  params: {
    developer: Developer;
    name: string;
    account: string;
    operator: Keypair;
    startLedger: number;
    assets: HostedAsset[];
  },
): Promise<Business> {
  const { developer, operator, startLedger } = params;
  const actor = developerActor(developer.id);
  const tenant = await db.tx(async (tx) => {
    const { ref } = await storeOperatorKey(tx, sealBox, {
      publicKey: operator.publicKey(),
      secret: operator.secret(),
    });
    const made = await createTenant(tx, {
      name: params.name,
      account: params.account,
      operatorKeyRef: ref,
      startLedger,
      actor,
    });
    for (const asset of params.assets) {
      await createAsset(tx, {
        tenantId: made.id,
        contract: asset.contract,
        code: asset.code,
        issuer: asset.issuer,
        decimals: 7,
        openingBalance: 0n,
        openingLedger: startLedger,
        actor,
      });
    }
    // Last: until then, it is being made.
    await addMembership(tx, developer.id, made.id);
    return made;
  });
  return {
    tenantId: tenant.id,
    name: tenant.name,
    account: tenant.account,
    createdAt: tenant.createdAt,
  };
}

/**
 * Makes a business for a developer: a pooled account whose only admin and guardian is the
 * developer's wallet, a payout key of its own that the server keeps sealed, and the assets that it
 * accepts. One at a time, as the deployer has one sequence number.
 *
 * If the account is deployed and the database then refuses, the account is left unused: it holds
 * nothing, and the next try deploys another.
 */
export function businessMaker(options: BusinessMakerOptions): BusinessMaker {
  const { db, rpc, networkPassphrase, deployer, wasm, sealBox, assets } = options;
  const ctx = { rpc, networkPassphrase, source: deployer };
  let shared: Promise<SharedContracts> | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  /** One thing at a time with the deployer's key. */
  const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };

  const make = async (developer: Developer, name: string): Promise<Business> => {
    if ((await businessesOf(db, developer.id)).length >= options.maxBusinesses) {
      throw new LedgerError(
        'limit_reached',
        `a developer runs up to ${options.maxBusinesses} businesses here`,
      );
    }
    shared ??= deploySharedContracts(ctx, wasm).catch((error: unknown) => {
      shared = null;
      throw error;
    });
    const contracts = await shared;
    // Nothing of the account can be in an earlier ledger.
    const startLedger = await rpc.getLatestLedger();
    const operator = Keypair.random();
    const deployed = await deployPooledAccount(ctx, wasm, contracts, {
      admins: [StrKey.decodeEd25519PublicKey(developer.address)],
      adminThreshold: 1,
      operator: operator.rawPublicKey(),
      guardians: [developer.address],
      salt: randomBytes(32),
      payouts: assets.map((asset) => ({ token: asset.contract, limits: asset.limits })),
    });
    return recordBusiness(db, sealBox, {
      developer,
      name,
      account: deployed.account,
      operator,
      startLedger,
      assets,
    });
  };

  const keep = async (): Promise<string[]> => {
    const { rows } = await db.query<{ account_c: string }>(
      'SELECT t.account_c FROM tenants t JOIN memberships m ON m.tenant_id = t.id',
    );
    const contracts = new Set<string>();
    for (const { account_c } of rows) {
      contracts.add(account_c);
      for (const rule of await readContextRules(rpc, networkPassphrase, account_c)) {
        for (const policy of rule.policies) contracts.add(policy.address);
        for (const signer of rule.signers) {
          if (signer.kind === 'external') contracts.add(signer.verifier);
        }
      }
    }
    const latest = await rpc.getLatestLedger();
    const extended: string[] = [];
    for (const contract of contracts) {
      const { exists, liveUntilLedger } = await readContractInstance(rpc, contract);
      if (!exists || (liveUntilLedger ?? 0) - latest >= EXTEND_BELOW) continue;
      if (await extendContract({ ...ctx, contract, ledgers: KEEP_FOR })) extended.push(contract);
    }
    return extended;
  };

  return {
    make: async (developer, name) => {
      const made = await inTurn(() => make(developer, name));
      // A new account lives a week: it is extended now, while nobody waits for it.
      void inTurn(keep).catch(() => {});
      return made;
    },
    keep: () => inTurn(keep),
  };
}
