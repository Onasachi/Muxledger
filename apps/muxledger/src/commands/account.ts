import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  ADMIN_RULE_ID,
  assetContractId,
  attachSignatures,
  authEntryDigest,
  type ContractArtifacts,
  type ContractCall,
  deployPooledAccount,
  deploySharedContracts,
  externalSignerScVal,
  hostFunction,
  type PayoutLimits,
  parseAsset,
  payoutLimitsScVal,
  randomNonce,
  readContextRules,
  readPayoutStatus,
  SimulationError,
  sendAndWait,
  simulateRead,
  transferCall,
  unsignedAuthEntry,
} from '@muxledger/stellar';
import {
  Address,
  hash,
  Keypair,
  Operation,
  StrKey,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { parse, UsageError } from '../args.js';
import { read, required } from '../config.js';
import { type Command, print } from './shared.js';
import { chain } from './tenants.js';

function artifacts(): ContractArtifacts {
  const dir =
    read(process.env, 'CONTRACT_ARTIFACTS') ??
    new URL('../../../../contracts/artifacts', import.meta.url).pathname;
  const load = (name: string) =>
    new Uint8Array(readFileSync(path.join(dir, `muxledger_${name}.wasm`)));
  return {
    pooledAccount: load('pooled_account'),
    payoutPolicy: load('payout_policy'),
    thresholdPolicy: load('threshold_policy'),
    ed25519Verifier: load('ed25519_verifier'),
  };
}

const publicKey = (g: string): Uint8Array => {
  if (!StrKey.isValidEd25519PublicKey(g)) throw new UsageError(`not a G... public key: ${g}`);
  return StrKey.decodeEd25519PublicKey(g);
};

const positive = (text: string | undefined, name: string): bigint => {
  if (!text || !/^[1-9]\d*$/.test(text)) throw new UsageError(`${name} must be a positive integer`);
  return BigInt(text);
};

/** `maxPerTransfer/maxPerWindow[/windowSeconds]` */
function limits(text: string, allow: string[] = []): PayoutLimits {
  const [perTransfer, perWindow, window = '86400'] = text.split('/');
  return {
    maxPerTransfer: positive(perTransfer, 'max per transfer'),
    maxPerWindow: positive(perWindow, 'max per window'),
    windowSeconds: positive(window, 'window'),
    allowedDestinations: allow,
  };
}

// ---------------------------------------------------------------- deploy

export const accountDeploy: Command = async (argv) => {
  const { options } = parse(
    argv,
    {
      admin: { multiple: true },
      threshold: {},
      operator: {},
      payout: { multiple: true },
      salt: { default: 'default' },
    },
    [],
  );
  const { rpc, networkPassphrase } = chain();
  const source = Keypair.fromSecret(required(process.env, 'DEPLOYER_SECRET_KEY'));
  const ctx = { rpc, networkPassphrase, source };
  const threshold = Number(positive(options.threshold, '--threshold'));
  if (options.admin.length < threshold)
    throw new UsageError('threshold is above the number of admins');
  if (options.payout.length === 0)
    throw new UsageError('at least one --payout ASSET=limits is required');

  const wasm = artifacts();
  const shared = await deploySharedContracts(ctx, wasm);
  const deployed = await deployPooledAccount(ctx, wasm, shared, {
    admins: options.admin.map(publicKey),
    adminThreshold: threshold,
    operator: publicKey(options.operator),
    salt: hash(`muxledger:${options.salt}`),
    payouts: options.payout.map((text) => {
      const at = text.lastIndexOf('=');
      if (at < 1)
        throw new UsageError('--payout must be ASSET=maxPerTransfer/maxPerWindow[/seconds]');
      return {
        token: assetContractId(parseAsset(text.slice(0, at)), networkPassphrase),
        limits: limits(text.slice(at + 1)),
      };
    }),
  });
  print({
    account: deployed.account,
    created: deployed.created,
    rules: deployed.rules,
    contracts: shared,
  });
};

export const accountShow: Command = async (argv) => {
  const { args } = parse(argv, {}, ['account']);
  const { rpc, networkPassphrase } = chain();
  const rules = await readContextRules(rpc, networkPassphrase, args.account);
  const described = [];
  const ifSupported = (error: unknown) => {
    if (error instanceof SimulationError) return null;
    throw error;
  };
  for (const rule of rules) {
    let policy: unknown = null;
    let threshold: unknown = null;
    for (const { address } of rule.policies) {
      threshold ??= await simulateRead(rpc, networkPassphrase, {
        contract: address,
        method: 'get_threshold',
        args: [u32(rule.id), addr(args.account)],
      }).then(({ value }) => scValToNative(value) as unknown, ifSupported);
      policy ??= await readPayoutStatus(rpc, networkPassphrase, {
        policy: address,
        account: args.account,
        ruleId: rule.id,
      }).catch(ifSupported);
    }
    described.push({
      rule: rule.id,
      name: rule.name,
      scope: rule.contract ?? 'anything',
      signers: rule.signers.map((s) =>
        s.kind === 'external' ? StrKey.encodeEd25519PublicKey(s.publicKey) : s.address,
      ),
      policies: rule.policies.map((p) => p.address),
      ...(threshold !== null && { signatures_needed: threshold }),
      ...(policy !== null && { limits: policy }),
    });
  }
  print(described);
};

// ---------------------------------------------------------------- admin operations
//
// An admin operation is prepared once, signed by m of n admins on their own machines,
// and submitted by anyone. MuxLedger services never see an admin key.

interface Intent {
  network: string;
  account: string;
  /** Unsigned authorization entry: the only thing that counts. */
  entry: string;
  signatures: { public_key: string; signature: string }[];
}

type Builder = (argv: string[]) => Promise<{ account: string; call: ContractCall }>;

const u32 = (n: number) => xdr.ScVal.scvU32(n);
const addr = (a: string) => new Address(a).toScVal();
const sym = (s: string) => xdr.ScVal.scvSymbol(s);

/** Verifier and policy addresses already in use by an account. */
async function inUse(account: string) {
  const { rpc, networkPassphrase } = chain();
  const rules = await readContextRules(rpc, networkPassphrase, account);
  const admin = rules.find((r) => r.id === ADMIN_RULE_ID);
  const payout = rules.find((r) => r.contract !== null);
  const signer = [...(payout?.signers ?? []), ...(admin?.signers ?? [])].find(
    (s) => s.kind === 'external',
  );
  return {
    rules,
    verifier: signer?.kind === 'external' ? signer.verifier : undefined,
    payoutPolicy: payout?.policies[0]?.address,
    thresholdPolicy: admin?.policies[0]?.address,
  };
}

const BUILDERS: Record<string, Builder> = {
  'set-limits': async (argv) => {
    const { options } = parse(
      argv,
      { account: {}, rule: {}, limits: {}, allow: { multiple: true } },
      [],
    );
    const ruleId = Number(positive(options.rule, '--rule'));
    const { rules } = await inUse(options.account);
    const policy = rules.find((r) => r.id === ruleId)?.policies[0]?.address;
    if (!policy) throw new UsageError(`rule ${ruleId} has no policy`);
    return {
      account: options.account,
      call: {
        contract: policy,
        method: 'set_params',
        args: [
          addr(options.account),
          u32(ruleId),
          payoutLimitsScVal(limits(options.limits, options.allow)),
        ],
      },
    };
  },

  'add-token': async (argv) => {
    const { options } = parse(
      argv,
      { account: {}, asset: {}, operator: {}, limits: {}, allow: { multiple: true } },
      [],
    );
    const { verifier, payoutPolicy } = await inUse(options.account);
    if (!verifier || !payoutPolicy) throw new UsageError('the account has no payout rule to copy');
    const token = assetContractId(parseAsset(options.asset), chain().networkPassphrase);
    return {
      account: options.account,
      call: {
        contract: options.account,
        method: 'add_context_rule',
        args: [
          xdr.ScVal.scvVec([sym('CallContract'), addr(token)]),
          xdr.ScVal.scvString('payout'),
          xdr.ScVal.scvVoid(),
          xdr.ScVal.scvVec([
            externalSignerScVal({ verifier, publicKey: publicKey(options.operator) }),
          ]),
          xdr.ScVal.scvMap([
            new xdr.ScMapEntry({
              key: addr(payoutPolicy),
              val: payoutLimitsScVal(limits(options.limits, options.allow)),
            }),
          ]),
        ],
      },
    };
  },

  'remove-rule': async (argv) => {
    const { options } = parse(argv, { account: {}, rule: {} }, []);
    return {
      account: options.account,
      call: {
        contract: options.account,
        method: 'remove_context_rule',
        args: [u32(Number(positive(options.rule, '--rule')))],
      },
    };
  },

  'add-signer': async (argv) => {
    const { options } = parse(argv, { account: {}, rule: {}, key: {} }, []);
    const { verifier } = await inUse(options.account);
    if (!verifier) throw new UsageError('the account has no ed25519 verifier');
    return {
      account: options.account,
      call: {
        contract: options.account,
        method: 'add_signer',
        args: [
          u32(Number(options.rule)),
          externalSignerScVal({ verifier, publicKey: publicKey(options.key) }),
        ],
      },
    };
  },

  'remove-signer': async (argv) => {
    const { options } = parse(argv, { account: {}, rule: {}, key: {} }, []);
    const ruleId = Number(options.rule);
    const { rules } = await inUse(options.account);
    const rule = rules.find((r) => r.id === ruleId);
    const key = Buffer.from(publicKey(options.key));
    const signer = rule?.signers.find(
      (s) => s.kind === 'external' && Buffer.from(s.publicKey).equals(key),
    );
    if (!rule || !signer) throw new UsageError('no such signer on this rule');
    if (ruleId === ADMIN_RULE_ID) {
      // OZ's threshold policy is not told about signer changes. Dropping below the
      // threshold would lock the account, and every customer's money, for good.
      const { rpc, networkPassphrase } = chain();
      const { value } = await simulateRead(rpc, networkPassphrase, {
        contract: rule.policies[0]!.address,
        method: 'get_threshold',
        args: [u32(ADMIN_RULE_ID), addr(options.account)],
      });
      const threshold = scValToNative(value) as number;
      if (rule.signers.length - 1 < threshold) {
        throw new UsageError(
          `${rule.signers.length - 1} admins could not reach the threshold of ${threshold}; lower it first`,
        );
      }
    }
    return {
      account: options.account,
      call: {
        contract: options.account,
        method: 'remove_signer',
        args: [u32(ruleId), u32(signer.id)],
      },
    };
  },

  'set-threshold': async (argv) => {
    const { options } = parse(argv, { account: {}, threshold: {} }, []);
    const { rpc, networkPassphrase } = chain();
    const { thresholdPolicy } = await inUse(options.account);
    if (!thresholdPolicy) throw new UsageError('the admin rule has no threshold policy');
    const { value: rule } = await simulateRead(rpc, networkPassphrase, {
      contract: options.account,
      method: 'get_context_rule',
      args: [u32(ADMIN_RULE_ID)],
    });
    return {
      account: options.account,
      call: {
        contract: options.account,
        method: 'execute',
        args: [
          addr(thresholdPolicy),
          sym('set_threshold'),
          xdr.ScVal.scvVec([
            u32(Number(positive(options.threshold, '--threshold'))),
            rule,
            addr(options.account),
          ]),
        ],
      },
    };
  },

  transfer: async (argv) => {
    const { options } = parse(argv, { account: {}, asset: {}, to: {}, amount: {} }, []);
    return {
      account: options.account,
      call: transferCall({
        token: assetContractId(parseAsset(options.asset), chain().networkPassphrase),
        from: options.account,
        to: options.to,
        amount: positive(options.amount, '--amount'),
      }),
    };
  },

  upgrade: async (argv) => {
    const { options } = parse(argv, { account: {}, 'wasm-hash': {} }, []);
    const bytes = Buffer.from(options['wasm-hash'], 'hex');
    if (bytes.length !== 32) throw new UsageError('--wasm-hash must be 32 bytes of hex');
    return {
      account: options.account,
      call: {
        contract: options.account,
        method: 'upgrade',
        args: [xdr.ScVal.scvBytes(new Uint8Array(bytes))],
      },
    };
  },
};

export const ADMIN_ACTIONS = Object.keys(BUILDERS);

/** Prepares an operation. Valid for about an hour. */
export const adminBuild: Command = async (argv) => {
  const [action, ...rest] = argv;
  const builder = action ? BUILDERS[action] : undefined;
  if (!builder) throw new UsageError(`expected one of: ${ADMIN_ACTIONS.join(', ')}`);
  const { account, call } = await builder(rest);
  const { rpc, networkPassphrase } = chain();
  const entry = unsignedAuthEntry({
    account,
    call,
    nonce: randomNonce(),
    expirationLedger: (await rpc.getLatestLedger()) + 720,
  });
  print({
    network: networkPassphrase,
    account,
    entry: entry.toXdr('base64'),
    signatures: [],
  } satisfies Intent);
};

/** Shows what an intent really does, decoded from what would be signed. */
export const adminShow: Command = async (argv) => {
  const { args } = parse(argv, {}, ['intent-file']);
  print(describe(loadIntent(args['intent-file'])));
};

/** Adds one admin's signature to an intent. Runs offline. */
export const adminSign: Command = async (argv) => {
  const { options, args } = parse(argv, { 'key-env': {} }, ['intent-file']);
  const intent = loadIntent(args['intent-file']);
  const keypair = Keypair.fromSecret(required(process.env, options['key-env']));
  print(describe(intent));
  const signature = Buffer.from(keypair.sign(digest(intent))).toString('hex');
  intent.signatures = [
    ...intent.signatures.filter((s) => s.public_key !== keypair.publicKey()),
    { public_key: keypair.publicKey(), signature },
  ];
  writeFileSync(args['intent-file'], `${JSON.stringify(intent, null, 2)}\n`);
  print(`signed by ${keypair.publicKey()} (${intent.signatures.length} so far)`);
};

/** Sends a signed intent. The sender only pays the fee. */
export const adminSubmit: Command = async (argv) => {
  const { args } = parse(argv, {}, ['intent-file']);
  const intent = loadIntent(args['intent-file']);
  const { rpc, networkPassphrase } = chain();
  if (intent.network !== networkPassphrase)
    throw new UsageError(`intent is for "${intent.network}"`);

  const rules = await readContextRules(rpc, networkPassphrase, intent.account);
  const admins = rules.find((r) => r.id === ADMIN_RULE_ID)?.signers ?? [];
  const signed = digest(intent);
  const signatures = intent.signatures.map(({ public_key, signature }) => {
    const raw = Buffer.from(publicKey(public_key));
    const admin = admins.find((a) => a.kind === 'external' && Buffer.from(a.publicKey).equals(raw));
    if (admin?.kind !== 'external') throw new UsageError(`${public_key} is not an admin`);
    const bytes = new Uint8Array(Buffer.from(signature, 'hex'));
    if (!Keypair.fromPublicKey(public_key).verify(signed, bytes)) {
      throw new UsageError(`signature by ${public_key} is not valid`);
    }
    return {
      signer: { verifier: admin.verifier, publicKey: new Uint8Array(raw) },
      signature: bytes,
    };
  });

  const entry = await attachSignatures(
    parseEntry(intent),
    signatures,
    [ADMIN_RULE_ID],
    networkPassphrase,
  );
  const source = Keypair.fromSecret(required(process.env, 'DEPLOYER_SECRET_KEY'));
  const result = await sendAndWait({
    rpc,
    networkPassphrase,
    source,
    operation: Operation.invokeHostFunction({ func: hostFunction(callOf(intent)), auth: [entry] }),
  });
  print({ tx_hash: result.hash, ledger: result.ledger });
};

function loadIntent(file: string): Intent {
  return JSON.parse(readFileSync(file, 'utf8')) as Intent;
}

function parseEntry(intent: Intent): xdr.SorobanAuthorizationEntry {
  return xdr.SorobanAuthorizationEntry.fromXdr(intent.entry, 'base64');
}

function digest(intent: Intent): Uint8Array {
  return authEntryDigest(parseEntry(intent), [ADMIN_RULE_ID], intent.network);
}

function callOf(intent: Intent): ContractCall {
  const { function: fn, subInvocations } = parseEntry(intent).rootInvocation;
  if (fn.type !== 'sorobanAuthorizedFunctionTypeContractFn' || subInvocations.length > 0) {
    throw new UsageError('unexpected kind of intent');
  }
  return {
    contract: Address.fromScAddress(fn.contractFn.contractAddress).toString(),
    method: fn.contractFn.functionName.toString(),
    args: fn.contractFn.args,
  };
}

/** Decoded from the entry itself, so a signer sees what they sign, not a label. */
function describe(intent: Intent) {
  const call = callOf(intent);
  const credentials = parseEntry(intent).credentials;
  if (credentials.type !== 'sorobanCredentialsAddressV2')
    throw new UsageError('unexpected credentials');
  return {
    network: intent.network,
    account: Address.fromScAddress(credentials.addressV2.address).toString(),
    expires_at_ledger: credentials.addressV2.signatureExpirationLedger,
    contract: call.contract,
    function: call.method,
    args: call.args.map((a) => a.toJson()),
    digest: Buffer.from(digest(intent)).toString('hex'),
    signed_by: intent.signatures.map((s) => s.public_key),
  };
}

// Referenced by the help text.
export const DESCRIBE_LIMITS = 'maxPerTransfer/maxPerWindow[/windowSeconds]';
