import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  ADMIN_RULE_ID,
  assetContractId,
  attachSignatures,
  authEntryDigest,
  type ContractArtifacts,
  type ContractCall,
  contractAddress,
  deployPooledAccount,
  deploySharedContracts,
  extendContract,
  externalSignerScVal,
  hostFunction,
  type PayoutLimits,
  parseAddress,
  parseAsset,
  payoutLimitsScVal,
  randomNonce,
  readContextRules,
  readContractExports,
  readContractInstance,
  readGuardians,
  readPayoutStatus,
  readThreshold,
  SimulationError,
  sendAndWait,
  simulateRead,
  transferCall,
  unsignedAuthEntry,
} from '@muxledger/stellar';
import { Address, hash, Keypair, Operation, StrKey, xdr } from '@stellar/stellar-sdk';
import { parse, UsageError } from '../args.js';
import { read, required } from '../config.js';
import { type Command, print } from './shared.js';
import { chain } from './tenants.js';

/** The contracts that are deployed: CONTRACT_ARTIFACTS, or those built in this repository. */
export function artifacts(): ContractArtifacts {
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
    webAuthnVerifier: load('webauthn_verifier'),
    feeForwarder: load('fee_forwarder'),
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
  const [perTransfer, perWindow, window = '86400', ...rest] = text.split('/');
  if (rest.length > 0) throw new UsageError(`limits must be ${DESCRIBE_LIMITS}`);
  for (const destination of allow) {
    if (!['account', 'contract'].includes(parseAddress(destination).kind)) {
      throw new UsageError(`allow-lists hold G... and C... addresses, not ${destination}`);
    }
  }
  return {
    maxPerTransfer: positive(perTransfer, 'max per transfer'),
    maxPerWindow: positive(perWindow, 'max per window'),
    windowSeconds: positive(window, 'window'),
    allowedDestinations: allow,
  };
}

/** A rule ID. Nothing else becomes a number by accident: `Number('')` is 0, the admin rule. */
function ruleNumber(text: string): number {
  if (!/^(0|[1-9]\d{0,8})$/.test(text)) throw new UsageError('--rule must be a rule number');
  return Number(text);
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
      guardian: { multiple: true },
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
  for (const guardian of options.guardian) parseAddress(guardian);

  const wasm = artifacts();
  const shared = await deploySharedContracts(ctx, wasm);
  const deployed = await deployPooledAccount(ctx, wasm, shared, {
    admins: options.admin.map(publicKey),
    adminThreshold: threshold,
    operator: publicKey(options.operator),
    guardians: options.guardian,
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

/** Everything that decides who can move money, read from the chain. */
export const accountShow: Command = async (argv) => {
  const { args } = parse(argv, {}, ['account']);
  const { rpc, networkPassphrase } = chain();
  const known = knownCode();
  const code = async (contract: string) => {
    const { exists, wasmHash } = await readContractInstance(rpc, contract);
    const name = wasmHash && known.get(wasmHash);
    return name ?? (exists ? `UNKNOWN CODE ${wasmHash}` : 'DOES NOT EXIST');
  };

  const { account } = args;
  const rules = await readContextRules(rpc, networkPassphrase, account);
  const contracts: Record<string, string> = { [account]: await code(account) };
  const described = [];
  for (const rule of rules) {
    const policies = [];
    for (const { address } of rule.policies) {
      contracts[address] ??= await code(address);
      const params = { policy: address, account, ruleId: rule.id };
      const threshold = await readThreshold(rpc, networkPassphrase, params);
      const limits = await readPayoutStatus(rpc, networkPassphrase, params).catch(
        (error: unknown) => {
          if (error instanceof SimulationError) return null;
          throw error;
        },
      );
      policies.push({
        policy: address,
        ...(threshold !== null && { signatures_needed: threshold }),
        ...(limits && { limits }),
      });
    }
    const signers = [];
    for (const s of rule.signers) {
      if (s.kind === 'delegated') {
        signers.push({ account: s.address });
        continue;
      }
      contracts[s.verifier] ??= await code(s.verifier);
      signers.push({
        key: StrKey.encodeEd25519PublicKey(s.publicKey),
        verifier: s.verifier,
      });
    }
    described.push({
      rule: rule.id,
      name: rule.name,
      scope: rule.contract ?? 'anything',
      ...(rule.validUntil !== null && { valid_until_ledger: rule.validUntil }),
      signers,
      policies,
    });
  }
  print({
    account,
    ...(await readGuardians(rpc, networkPassphrase, account)),
    rules: described,
    // Whoever wrote the code of any of these decides everything.
    contracts,
  });
};

/** Names of the contracts this build would deploy, by the hash of their code. */
function knownCode(): Map<string, string> {
  const hex = (code: Uint8Array) => Buffer.from(hash(code)).toString('hex');
  const { pooledAccount, payoutPolicy, thresholdPolicy, ed25519Verifier } = artifacts();
  return new Map([
    [hex(pooledAccount), 'pooled account of this build'],
    [hex(payoutPolicy), 'payout policy of this build'],
    [hex(thresholdPolicy), 'threshold policy of this build'],
    [hex(ed25519Verifier), 'ed25519 verifier of this build'],
  ]);
}

/** Takes every power from everyone but the admins. Any one guardian can. */
export const accountFreeze: Command = async (argv) => {
  const { options, args } = parse(argv, { 'key-env': {} }, ['account']);
  const { rpc, networkPassphrase } = chain();
  const guardian = Keypair.fromSecret(required(process.env, options['key-env']));
  const { guardians, frozen } = await readGuardians(rpc, networkPassphrase, args.account);
  if (frozen) return print('already frozen');
  if (!guardians.includes(guardian.publicKey())) {
    throw new UsageError(`${guardian.publicKey()} is not a guardian of this account`);
  }
  const result = await sendAndWait({
    rpc,
    networkPassphrase,
    source: guardian,
    operation: Operation.invokeContractFunction({
      contract: args.account,
      function: 'freeze',
      args: [addr(guardian.publicKey())],
    }),
  });
  print({ frozen: true, tx_hash: result.hash, ledger: result.ledger });
};

/**
 * Keeps an account, and the shared contracts it depends on, from being archived. An archived
 * contract is brought back when it is used, but that costs more, at a worse moment.
 */
export const accountExtend: Command = async (argv) => {
  const { options, args } = parse(argv, { days: { default: '120' } }, ['account']);
  const { rpc, networkPassphrase } = chain();
  const source = Keypair.fromSecret(required(process.env, 'DEPLOYER_SECRET_KEY'));
  const days = Number(positive(options.days, '--days'));
  if (days > 180) throw new UsageError('--days can be 180 at most');
  const rules = await readContextRules(rpc, networkPassphrase, args.account);
  const contracts = new Set([args.account]);
  for (const rule of rules) {
    for (const policy of rule.policies) contracts.add(policy.address);
    for (const s of rule.signers) if (s.kind === 'external') contracts.add(s.verifier);
  }
  const extended = [];
  for (const contract of contracts) {
    const result = await extendContract({
      rpc,
      networkPassphrase,
      source,
      contract,
      ledgers: days * 17_280,
    });
    extended.push({ contract, tx_hash: result?.hash ?? null });
  }
  print({ days, extended });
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

/** Where this deployer's payout policy is, if it is there. For accounts without any rule. */
async function deployedPayoutPolicy(): Promise<string | undefined> {
  const secret = read(process.env, 'DEPLOYER_SECRET_KEY');
  if (!secret) return undefined;
  const { rpc, networkPassphrase } = chain();
  const id = hash(artifacts().payoutPolicy);
  const address = contractAddress(Keypair.fromSecret(secret).publicKey(), id, networkPassphrase);
  return (await readContractInstance(rpc, address)).exists ? address : undefined;
}

const BUILDERS: Record<string, Builder> = {
  'set-limits': async (argv) => {
    const { options } = parse(
      argv,
      {
        account: {},
        rule: {},
        limits: {},
        allow: { multiple: true },
        destinations: { optional: true },
      },
      [],
    );
    const ruleId = ruleNumber(options.rule);
    const { rules } = await inUse(options.account);
    const policy = rules.find((r) => r.id === ruleId)?.policies[0]?.address;
    if (!policy) throw new UsageError(`rule ${ruleId} has no policy`);
    const { rpc, networkPassphrase } = chain();
    const current = await readPayoutStatus(rpc, networkPassphrase, {
      policy,
      account: options.account,
      ruleId,
    });
    // What is not mentioned stays as it is. Leaving out the allow-list must not open it.
    const text = /^[^/]*\/[^/]*$/.test(options.limits)
      ? `${options.limits}/${current.windowSeconds}`
      : options.limits;
    if (options.destinations && options.destinations !== 'any') {
      throw new UsageError('--destinations takes only "any", which removes the allow-list');
    }
    if (options.destinations && options.allow.length > 0) {
      throw new UsageError('--allow and --destinations any contradict each other');
    }
    const allow =
      options.destinations === 'any'
        ? []
        : options.allow.length > 0
          ? options.allow
          : current.allowedDestinations;
    return {
      account: options.account,
      call: {
        contract: policy,
        method: 'set_params',
        args: [addr(options.account), u32(ruleId), payoutLimitsScVal(limits(text, allow))],
      },
    };
  },

  'add-token': async (argv) => {
    const { options } = parse(
      argv,
      {
        account: {},
        asset: {},
        operator: {},
        limits: {},
        allow: { multiple: true },
        another: { optional: true },
        policy: { optional: true },
      },
      [],
    );
    const { rules, verifier, payoutPolicy } = await inUse(options.account);
    const policy = options.policy ?? payoutPolicy ?? (await deployedPayoutPolicy());
    if (!verifier) throw new UsageError('the account has no ed25519 verifier');
    if (!policy) throw new UsageError('the account has no payout policy to copy; pass --policy');
    const token = assetContractId(parseAsset(options.asset), chain().networkPassphrase);
    const existing = rules.filter((r) => r.contract === token);
    if (existing.length > 0 && options.another !== 'yes') {
      throw new UsageError(
        `rule ${existing.map((r) => r.id).join(', ')} is about this token already, and limits of ` +
          'several rules add up; pass --another yes if that is what you want',
      );
    }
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
              key: addr(policy),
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
        args: [u32(ruleNumber(options.rule))],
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
          u32(ruleNumber(options.rule)),
          externalSignerScVal({ verifier, publicKey: publicKey(options.key) }),
        ],
      },
    };
  },

  'remove-signer': async (argv) => {
    const { options } = parse(argv, { account: {}, rule: {}, key: {} }, []);
    const ruleId = ruleNumber(options.rule);
    const { rules } = await inUse(options.account);
    const rule = rules.find((r) => r.id === ruleId);
    const key = Buffer.from(publicKey(options.key));
    const signer = rule?.signers.find(
      (s) => s.kind === 'external' && Buffer.from(s.publicKey).equals(key),
    );
    if (!rule || !signer) throw new UsageError('no such signer on this rule');
    if (ruleId === ADMIN_RULE_ID) {
      // The contract refuses this too. Saying so before anybody signs is kinder.
      const { rpc, networkPassphrase } = chain();
      const threshold = await readThreshold(rpc, networkPassphrase, {
        policy: rule.policies[0]!.address,
        account: options.account,
        ruleId,
      });
      if (threshold !== null && rule.signers.length - 1 < threshold) {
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

  unfreeze: async (argv) => {
    const { options } = parse(argv, { account: {} }, []);
    return {
      account: options.account,
      call: { contract: options.account, method: 'unfreeze', args: [] },
    };
  },

  'set-guardians': async (argv) => {
    const { options } = parse(argv, { account: {}, guardian: { multiple: true } }, []);
    return {
      account: options.account,
      call: {
        contract: options.account,
        method: 'set_guardians',
        args: [xdr.ScVal.scvVec(options.guardian.map(addr))],
      },
    };
  },

  upgrade: async (argv) => {
    const { options } = parse(argv, { account: {}, 'wasm-hash': {}, canary: {} }, []);
    const wasmHash = options['wasm-hash'];
    if (!/^[0-9a-f]{64}$/.test(wasmHash)) {
      throw new UsageError('--wasm-hash must be 32 bytes of hex');
    }
    const { rpc, networkPassphrase } = chain();
    const canary = await readContractInstance(rpc, options.canary);
    if (canary.wasmHash !== wasmHash) {
      throw new UsageError(`the canary runs ${canary.wasmHash ?? 'nothing'}, not that code`);
    }
    // Code without these could never be replaced again, or never act at all.
    const exports = await readContractExports(rpc, wasmHash);
    for (const name of ['__check_auth', 'upgrade', 'execute', 'get_context_rule', 'frozen']) {
      if (!exports.has(name)) throw new UsageError(`that code has no function ${name}`);
    }
    const rules = await readContextRules(rpc, networkPassphrase, options.canary);
    if (!rules.some((r) => r.id === ADMIN_RULE_ID)) {
      throw new UsageError('the canary is not a pooled account');
    }
    return {
      account: options.account,
      call: {
        contract: options.account,
        method: 'upgrade',
        args: [
          xdr.ScVal.scvBytes(new Uint8Array(Buffer.from(wasmHash, 'hex'))),
          addr(options.canary),
        ],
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
  const { options, args } = parse(argv, { 'key-env': {}, yes: { optional: true } }, [
    'intent-file',
  ]);
  const intent = loadIntent(args['intent-file']);
  const keypair = Keypair.fromSecret(required(process.env, options['key-env']));
  print(describe(intent));
  await confirm('This is what you sign. Type yes to go on: ', options.yes);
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

/** Asks on a terminal. Without one, it has to have been said on the command line. */
async function confirm(question: string, said: string | undefined): Promise<void> {
  if (said === 'yes') return;
  if (!process.stdin.isTTY) throw new UsageError('not a terminal; pass --yes yes to go on');
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await terminal.question(question);
  terminal.close();
  if (answer.trim() !== 'yes') throw new UsageError('not signed');
}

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
    signatures: intent.signatures.map(({ public_key, signature }) => ({
      public_key,
      // Whether the key is an admin's is up to the account.
      valid: Keypair.fromPublicKey(public_key).verify(
        digest(intent),
        new Uint8Array(Buffer.from(signature, 'hex')),
      ),
    })),
  };
}

// Referenced by the help text.
export const DESCRIBE_LIMITS = 'maxPerTransfer/maxPerWindow[/windowSeconds]';
