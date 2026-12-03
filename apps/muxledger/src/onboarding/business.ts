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
} from '@muxledger/core';
import {
  extendContract,
  type PayoutLimits,
  type RpcClient,
  readContextRules,
  readContractInstance,
} from '@muxledger/stellar';
import type { Keypair } from '@stellar/stellar-sdk';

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
  /** Pays for keeping the pooled accounts of businesses made before they were retired. */
  deployer: Keypair;
  assets: HostedAsset[];
  maxBusinesses: number;
}

export type MakeBusiness = (developer: Developer, name: string) => Promise<Business>;

export interface BusinessMaker {
  make: MakeBusiness;
  /**
   * Extends the pooled accounts of businesses made here before they were retired, and the
   * contracts that they rely on, that Stellar would archive within a month: an archived account
   * pays nothing out until somebody restores it. Returns the contracts that it extended.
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
 * What the database is told of a business made here: in one transaction, as the onboarding role,
 * which lets it write about a business only while it is being made. It has no pooled account and
 * no payout key: its customers hold their own accounts, and approve every payment themselves.
 */
export async function recordBusiness(
  db: Database,
  params: { developer: Developer; name: string; startLedger: number; assets: HostedAsset[] },
): Promise<Business> {
  const { developer, startLedger } = params;
  const actor = developerActor(developer.id);
  const tenant = await db.tx(async (tx) => {
    const made = await createTenant(tx, { name: params.name, startLedger, actor });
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
 * Makes businesses for developers: what they accept, and who runs them. Their customers hold
 * accounts of their own (docs/self-custody.md); the pooled accounts of businesses made before are
 * retired, and kept from being archived until they are emptied.
 */
export function businessMaker(options: BusinessMakerOptions): BusinessMaker {
  const { db, rpc, networkPassphrase, deployer, assets } = options;
  const ctx = { rpc, networkPassphrase, source: deployer };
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
    return recordBusiness(db, {
      developer,
      name,
      startLedger: await rpc.getLatestLedger(),
      assets,
    });
  };

  const keep = async (): Promise<string[]> => {
    const { rows } = await db.query<{ account_c: string }>(
      `SELECT t.account_c FROM tenants t JOIN memberships m ON m.tenant_id = t.id
        WHERE t.account_c IS NOT NULL`,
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
    make,
    keep: () => inTurn(keep),
  };
}
