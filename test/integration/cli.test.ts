import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database, ledgerSink, listTenants } from '@muxledger/core';
import { Ingestor } from '@muxledger/ingestor';
import { encodeMuxedContract, RpcEventSource, readTokenBalance } from '@muxledger/stellar';
import { Keypair } from '@stellar/stellar-sdk';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { Chain, type TestAsset } from '../helpers/chain.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TSX = path.join(ROOT, 'node_modules/.bin/tsx');
const MAIN = path.join(ROOT, 'apps/muxledger/src/main.ts');

let chain: Chain;
let usd: TestAsset;
let env: Record<string, string>;
let dropDatabase: () => Promise<void>;
const operator = Keypair.random();
const admins = [Keypair.random(), Keypair.random(), Keypair.random()] as const;
let guardian: Keypair;
const dir = mkdtempSync(path.join(tmpdir(), 'muxledger-'));

function run(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(TSX, [MAIN, ...args], { env: { ...process.env, ...env } }, (error, out, err) =>
      resolve({ code: error ? Number(error.code ?? 1) : 0, out: String(out), err: String(err) }),
    );
  });
}

async function query<T extends pg.QueryResultRow>(sql: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: env['DATABASE_URL']! });
  await client.connect();
  const { rows } = await client.query<T>(sql);
  await client.end();
  return rows;
}

async function eventually<T>(look: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 60; i++) {
    const found = await look();
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('nothing happened');
}

async function json<T = Record<string, unknown>>(...args: string[]): Promise<T> {
  const { code, out, err } = await run(...args);
  if (code !== 0) throw new Error(`${args.join(' ')}: ${err || out}`);
  return JSON.parse(out) as T;
}

interface Shown {
  frozen: boolean;
  guardians: string[];
  rules: { rule: number; signers: { key: string }[]; policies: { limits?: object }[] }[];
  contracts: Record<string, string>;
}

beforeAll(async () => {
  chain = await Chain.create(inject('rpcUrl'), inject('networkPassphrase'));
  usd = await chain.issueAsset('USDX');
  guardian = await chain.fundedAccount();
  const name = `cli_${randomBytes(5).toString('hex')}`;
  const admin = async (sql: string) => {
    const client = new pg.Client({ connectionString: inject('databaseUrl') });
    await client.connect();
    await client.query(sql);
    await client.end();
  };
  await admin(`CREATE DATABASE ${name}`);
  dropDatabase = () => admin(`DROP DATABASE ${name} WITH (FORCE)`);
  const url = new URL(inject('databaseUrl'));
  url.pathname = `/${name}`;
  env = {
    DATABASE_URL: url.href,
    STELLAR_RPC_URL: inject('rpcUrl'),
    STELLAR_NETWORK_PASSPHRASE: inject('networkPassphrase'),
    MUXLEDGER_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    DEPLOYER_SECRET_KEY: chain.root.secret(),
    OPERATOR_SECRET: operator.secret(),
    ADMIN_0: admins[0].secret(),
    ADMIN_1: admins[1].secret(),
    ADMIN_2: admins[2].secret(),
    GUARDIAN: guardian.secret(),
    NOT_A_GUARDIAN: chain.root.secret(),
  };
});
afterAll(() => dropDatabase?.());

describe('setting up a business from the command line', () => {
  let account: string;

  it('migrates, idempotently', async () => {
    expect((await run('migrate')).out).toContain('applied 0001_init.sql');
    expect((await run('migrate')).out).toContain('up to date');
  });

  it('tells the address of an operator key', async () => {
    expect(await json('operator', 'show', 'local:OPERATOR_SECRET')).toEqual({
      public_key: operator.publicKey(),
    });
    expect((await run('operator', 'show', 'local:MISSING')).err).toContain('MISSING');
    expect((await run('operator', 'show', 'floppy:a')).err).toContain('unknown operator key');
  });

  it('deploys a pooled account, idempotently', async () => {
    const deploy = (...more: string[]) =>
      json<{ account: string; created: boolean; rules: { ruleId: number }[] }>(
        'account',
        'deploy',
        ...admins.flatMap((a) => ['--admin', a.publicKey()]),
        '--threshold',
        '2',
        '--operator',
        operator.publicKey(),
        '--payout',
        `USDX:${usd.issuer.publicKey()}=1000/5000`,
        '--guardian',
        guardian.publicKey(),
        ...more,
      );
    const first = await deploy();
    expect(first).toMatchObject({ created: true, rules: [{ ruleId: 1 }] });
    account = first.account;
    expect(await deploy()).toMatchObject({ account, created: false });

    // Found again, but not what was asked for: that must not go unnoticed.
    await expect(deploy('--admin', Keypair.random().publicKey())).rejects.toThrow(
      'it has other admins',
    );

    const shown = await json<Shown>('account', 'show', account);
    expect(shown).toMatchObject({
      frozen: false,
      guardians: [guardian.publicKey()],
      rules: [
        { rule: 0, scope: 'anything', policies: [{ signatures_needed: 2 }] },
        {
          rule: 1,
          scope: usd.contract,
          signers: [{ key: operator.publicKey() }],
          policies: [
            {
              limits: { maxPerTransfer: '1000', maxPerWindow: '5000', remainingInWindow: '5000' },
            },
          ],
        },
      ],
    });
    // Nobody's code but ours decides anything.
    expect(Object.values(shown.contracts).sort()).toEqual([
      'ed25519 verifier of this build',
      'payout policy of this build',
      'pooled account of this build',
      'threshold policy of this build',
    ]);
  });

  it('keeps contracts from being archived', async () => {
    const { extended } = await json<{ extended: { contract: string; tx_hash: string | null }[] }>(
      'account',
      'extend',
      account,
      '--days',
      '30',
    );
    expect(extended).toHaveLength(4);
    const again = await json<{ extended: object[] }>('account', 'extend', account, '--days', '29');
    expect(again.extended.every((e) => (e as { tx_hash: null }).tx_hash === null)).toBe(true);
  });

  it('creates a tenant, an asset, a key and a webhook', async () => {
    await json(
      'tenant',
      'create',
      '--name',
      'Acme',
      '--account',
      account,
      '--operator-key',
      'local:OPERATOR_SECRET',
    );
    // Money that was already there becomes an opening balance.
    const holder = await chain.holder(usd, 10_000n);
    await chain.transfer(holder, usd.contract, account, 3_000n);
    expect(await json('asset', 'add', 'Acme', `USDX:${usd.issuer.publicKey()}`)).toMatchObject({
      contract: usd.contract,
      opening_balance: '3000',
    });
    const key = await json<{ api_key: string }>(
      'key',
      'create',
      'Acme',
      '--name',
      'backend',
      '--scopes',
      'read,write',
    );
    expect(key.api_key).toMatch(/^mxl_/);
    const hook = await json<{ webhook_secret: string }>(
      'webhook',
      'set',
      'Acme',
      '--url',
      'https://example.com/hook',
    );
    expect(hook.webhook_secret).toMatch(/^whsec_/);
    expect(await json('tenant', 'list')).toMatchObject([
      {
        name: 'Acme',
        account,
        operator_key: 'local:OPERATOR_SECRET',
        webhook_url: 'https://example.com/hook',
      },
    ]);
  });

  it('checks itself', async () => {
    const { code, out } = await run('doctor');
    expect(out).toContain('ok    rpc: protocol 30');
    expect(out).toContain(`ok    operator key: ${operator.publicKey()}`);
    expect(out).toContain('ok    payout rule for USDX: rule 1, 1000 per transfer');
    expect(out).not.toContain('FAIL');
    expect(code).toBe(0);
    expect((await run('verify')).out).toContain('all ledger invariants hold');
  });

  it('notices a wrong operator key', async () => {
    const before = env['OPERATOR_SECRET']!;
    env['OPERATOR_SECRET'] = Keypair.random().secret();
    const { code, out } = await run('doctor');
    env['OPERATOR_SECRET'] = before;
    expect(code).toBe(1);
    expect(out).toContain('FAIL  payout rule for USDX: its signer is not the operator key');
  });

  it('gives an opening balance its owner', async () => {
    const adjust = (amount: string) =>
      run(
        'adjust',
        'Acme',
        '--asset',
        'USDX',
        '--from',
        'suspense',
        '--to',
        'fees',
        '--amount',
        amount,
        '--reason',
        'our own float',
      );
    expect((await adjust('3001')).err).toContain('not enough available balance');
    expect((await adjust('1.5')).code).toBe(1);
    expect((await adjust('3000')).code).toBe(0);
    expect(
      await query(
        `SELECT kind, balance FROM ledger_accounts WHERE kind IN ('fees','suspense') ORDER BY kind`,
      ),
    ).toEqual([
      { kind: 'fees', balance: '3000' },
      { kind: 'suspense', balance: '0' },
    ]);
    expect((await run('verify')).out).toContain('all ledger invariants hold');
  });

  it('shows whether what was booked is still what it was', async () => {
    const digest = /digest (\d+:[0-9a-f]{64})/.exec((await run('verify')).out)![1]!;
    // Later entries do not change what was before.
    const corrected = await run(
      ...['adjust', 'Acme', '--asset', 'USDX', '--from', 'fees', '--to', 'suspense'],
      ...['--amount', '1', '--reason', 'drill'],
    );
    expect(corrected.code).toBe(0);
    const later = /digest (\S+)/.exec((await run('verify', '--against', digest)).out)![1]!;
    expect(later).not.toBe(digest);
    expect((await run('verify', '--against', digest, '--against', later)).code).toBe(0);
    const [through] = digest.split(':');
    const wrong = await run('verify', '--against', `${through}:${'0'.repeat(64)}`);
    expect(wrong).toMatchObject({ code: 1 });
    expect(wrong.out).toContain(`entries up to ${through} are not what they were`);
    expect((await run('verify', '--against', 'nonsense')).err).toContain('wants a digest');
  });

  it('brings back customers, and has nothing to say where there is nothing', async () => {
    const address = encodeMuxedContract(account, 5_000_000_001n);
    const restored = await run(
      'customer',
      'restore',
      'Acme',
      '--ref',
      'lost',
      '--address',
      address,
    );
    expect(JSON.parse(restored.out)).toMatchObject({
      external_ref: 'lost',
      address_w: address,
      credited: [],
    });
    const again = await run('customer', 'restore', 'Acme', '--ref', 'x', '--address', address);
    expect(again.err).toContain('belongs to another customer');
    expect(JSON.parse((await run('outflows', 'Acme')).out)).toEqual([]);
    expect(
      (await run('event', 'void', 'Acme', 'x', '--direction', 'in', '--reason', 'r')).err,
    ).toContain('no such event');
    expect(
      (await run('event', 'void', 'Acme', 'x', '--direction', 'up', '--reason', 'r')).code,
    ).toBe(1);
  });

  it('reads ledgers again on request, and only backwards', async () => {
    const [ledger] = await query<{ ledger_seq: string }>(
      `SELECT ledger_seq FROM ingest_cursor WHERE stream = 'main'`,
    );
    const opened = Number(ledger!.ledger_seq);
    const at = opened + 5;
    await query(`UPDATE ingest_cursor SET ledger_seq = ${at} WHERE stream = 'main'`);
    const rewind = (to: number) =>
      run('rewind', 'Acme', '--to-ledger', String(to), '--reason', 'drill');
    expect((await rewind(at + 10)).err).toContain(`ingestion is at ledger ${at}`);
    expect((await run('rewind', 'Acme', '--to-ledger', 'x', '--reason', 'drill')).code).toBe(1);
    expect((await rewind(opened - 1)).err).toContain('nothing before ledger');
    expect(JSON.parse((await rewind(at - 5)).out)).toEqual({
      from_ledger: at,
      to_ledger: at - 5,
    });
    expect(
      await query(`SELECT detail FROM audit_log WHERE action = 'ingestion.rewound'`),
    ).toMatchObject([{ detail: { from_ledger: at, to_ledger: at - 5, reason: 'drill' } }]);
  });

  it('undoes what the chain does not have, and takes that back if it has it after all', async () => {
    const db = new Database(env['DATABASE_URL']!);
    const [tenant] = await listTenants(db);
    const stop = new AbortController();
    const ingesting = new Ingestor({
      source: new RpcEventSource({ rpc: chain.rpc }),
      sink: ledgerSink(db, tenant!.id),
      pollMs: 200,
    }).run(stop.signal);
    const rewind = (to: number) =>
      run('rewind', 'Acme', '--to-ledger', String(to), '--reason', 'drill');
    const [customer] = await query<{ address_w: string }>(
      `SELECT address_w FROM customers WHERE external_ref = 'lost'`,
    );
    const sender = await chain.holder(usd, 50n);
    await chain.transfer(sender, usd.contract, customer!.address_w, 50n);
    const event = await eventually(async () => {
      const [found] = await query<{ event_id: string; ledger_seq: string }>(
        `SELECT event_id, ledger_seq FROM chain_events WHERE amount = 50 AND status = 'credited'`,
      );
      return found;
    });
    const reconciled = async () => {
      const { code, out } = await run('reconcile', 'Acme');
      return { code, asset: (JSON.parse(out) as { status: string; detail: object }[])[0]! };
    };
    expect(await reconciled()).toMatchObject({ code: 0, asset: { status: 'ok' } });
    const undo = (...more: string[]) =>
      run('event', 'void', 'Acme', event.event_id, '--direction', 'in', '--reason', 'r', ...more);
    const reinstate = () =>
      run('event', 'reinstate', 'Acme', event.event_id, '--direction', 'in', '--reason', 'r');

    expect((await undo()).err).toContain('the chain has this event');
    expect((await reinstate()).err).toContain('booked as credited');
    // Somebody insists, and is wrong.
    expect(JSON.parse((await undo('--unverified', 'yes')).out)).toMatchObject({
      taken_from_customer: '50',
      moved_to_suspense: '0',
    });
    expect(await reconciled()).toMatchObject({
      code: 1,
      asset: {
        status: 'mismatch',
        difference: '50',
        detail: { events: [{ what: 'not_in_books', event_id: event.event_id, amount: '50' }] },
      },
    });
    /** Whoever wants payouts to go on is told why they were stopped, and has to say so. */
    const resume = async (...more: string[]) => {
      const told = await run('withdrawals', 'resume', 'Acme');
      expect(told).toMatchObject({ code: 1, err: expect.stringContaining('paused since') });
      const seen = /--seen (\S+)/.exec(told.err)![1]!;
      return run('withdrawals', 'resume', 'Acme', '--seen', seen, ...more);
    };
    const longAgo = ['--seen', '2026-01-01T00:00:00Z', '--despite-mismatch', 'yes'];
    expect((await run('withdrawals', 'resume', 'Acme', ...longAgo)).err).toContain(
      'stopped again meanwhile',
    );
    expect((await resume()).err).toContain('do not match the chain');
    expect((await run('asset', 'correct-opening', 'Acme', 'USDX', '--reason', 'r')).err).toContain(
      'it is not the opening balance that is wrong',
    );
    const accept = (ledger: number) =>
      run(
        ...['event', 'accept', 'Acme', '--asset', 'USDX', '--reason', 'r'],
        ...['--through-ledger', String(ledger)],
      );
    expect((await accept(1)).err).toContain('compared through ledger');

    const back = JSON.parse((await reinstate()).out) as { note: string };
    expect(back.note).toContain(`rewind to ledger ${Number(event.ledger_seq) - 1}`);
    expect((await rewind(Number(event.ledger_seq) - 1)).code).toBe(0);
    expect(await reconciled()).toMatchObject({ code: 0, asset: { status: 'ok' } });
    expect(await resume()).toMatchObject({ code: 0, out: expect.stringContaining('resumed') });
    expect((await run('withdrawals', 'resume', 'Acme')).out).toContain('not paused');
    expect((await run('asset', 'correct-opening', 'Acme', 'USDX', '--reason', 'r')).out).toContain(
      'nothing to correct',
    );
    expect((await run('verify')).out).toContain('all ledger invariants hold');

    // An RPC of another network knows of nothing, and is not asked.
    const passphrase = env['STELLAR_NETWORK_PASSPHRASE']!;
    env['STELLAR_NETWORK_PASSPHRASE'] = 'Another Network';
    const before = Number(event.ledger_seq) - 1;
    const refused = [undo(), reinstate(), rewind(before), run('reconcile', 'Acme')];
    const errors = await Promise.all(refused.map(async (command) => (await command).err));
    env['STELLAR_NETWORK_PASSPHRASE'] = passphrase;
    for (const error of errors) expect(error).toContain('RPC is on');
    stop.abort();
    await ingesting;
    await db.close();
  });

  describe('admin operations', () => {
    const file = path.join(dir, 'intent.json');
    const build = async (...args: string[]) => {
      const { code, out, err } = await run('admin', 'build', ...args);
      if (code !== 0) throw new Error(err);
      writeFileSync(file, out);
    };
    const sign = async (i: number) => {
      const r = await run('admin', 'sign', file, '--key-env', `ADMIN_${i}`, '--yes', 'yes');
      if (r.code !== 0) throw new Error(r.err);
      return r.out;
    };
    const submit = () => run('admin', 'submit', file);

    it('change limits with 2 of 3 signatures, and not with 1', async () => {
      await build('set-limits', '--account', account, '--rule', '1', '--limits', '700/2000/3600');
      const shown = await sign(0);
      // A signer sees the decoded call, not a label.
      expect(shown).toContain('set_params');
      expect(shown).toContain('700');
      const one = await submit();
      expect(one.code).toBe(1);
      await sign(2);
      const two = await submit();
      expect(two.code, two.err).toBe(0);
      const { rules } = await json<Shown>('account', 'show', account);
      expect(rules[1]!.policies[0]!.limits).toMatchObject({
        maxPerTransfer: '700',
        maxPerWindow: '2000',
        windowSeconds: '3600',
      });
      // Once only.
      expect((await submit()).code).toBe(1);
      // Nobody signs by accident.
      const unasked = await run('admin', 'sign', file, '--key-env', 'ADMIN_1');
      expect(unasked.code).toBe(1);
      expect(unasked.err).toContain('--yes');
    });

    it('change limits without touching what was not mentioned', async () => {
      const treasury = Keypair.random().publicKey();
      const set = async (...args: string[]) => {
        await build('set-limits', '--account', account, '--rule', '1', ...args);
        await sign(0);
        await sign(1);
        const r = await submit();
        expect(r.code, r.err).toBe(0);
        const { rules } = await json<Shown>('account', 'show', account);
        return rules[1]!.policies[0]!.limits;
      };
      expect(await set('--limits', '700/2000/604800', '--allow', treasury)).toMatchObject({
        windowSeconds: '604800',
        allowedDestinations: [treasury],
      });
      // Lowering a limit neither opens the allow-list nor shortens the window.
      expect(await set('--limits', '600/2000')).toMatchObject({
        maxPerTransfer: '600',
        windowSeconds: '604800',
        allowedDestinations: [treasury],
      });
      expect(await set('--limits', '1000/5000/86400', '--destinations', 'any')).toMatchObject({
        windowSeconds: '86400',
        allowedDestinations: [],
      });
      for (const [args, why] of [
        [['--rule', '', '--limits', '1/1'], 'must be a rule number'],
        [['--rule', '1', '--limits', '1/1/3600/9'], 'limits must be'],
        [
          ['--rule', '1', '--limits', '1/1', '--allow', treasury, '--destinations', 'any'],
          'contradict',
        ],
      ] as const) {
        const r = await run('admin', 'build', 'set-limits', '--account', account, ...args);
        expect(r.err).toContain(why);
      }
    });

    it('are stopped by one guardian, and restarted by two admins', async () => {
      const freeze = (name: string) => run('account', 'freeze', account, '--key-env', name);
      expect((await freeze('NOT_A_GUARDIAN')).err).toContain('is not a guardian');
      expect((await freeze('GUARDIAN')).code).toBe(0);
      expect((await freeze('GUARDIAN')).out).toContain('already frozen');
      const { code, out } = await run('doctor');
      expect(code).toBe(1);
      expect(out).toContain('FAIL  pooled account: frozen by a guardian');
      await build('unfreeze', '--account', account);
      await sign(0);
      await sign(1);
      expect((await submit()).code).toBe(0);
      expect((await run('doctor')).code).toBe(0);
    });

    it('replace the code only with code that was seen to run', async () => {
      const hashOf = (name: string) =>
        createHash('sha256')
          .update(readFileSync(path.join(ROOT, `contracts/artifacts/muxledger_${name}.wasm`)))
          .digest('hex');
      const upgrade = (wasmHash: string, canary: string) =>
        ['upgrade', '--account', account, '--wasm-hash', wasmHash, '--canary', canary] as const;
      const { account: canary } = await json<{ account: string }>(
        'account',
        'deploy',
        '--admin',
        admins[0].publicKey(),
        '--threshold',
        '1',
        '--operator',
        operator.publicKey(),
        '--payout',
        `USDX:${usd.issuer.publicKey()}=1/1`,
        '--salt',
        'canary',
      );
      const { contracts } = await json<Shown>('account', 'show', account);
      const policy = Object.keys(contracts).find((c) => contracts[c]!.startsWith('payout'))!;
      for (const [wasmHash, address, why] of [
        [hashOf('payout_policy'), policy, 'has no function __check_auth'],
        [hashOf('payout_policy'), canary, 'the canary runs'],
        [hashOf('pooled_account'), policy, 'the canary runs'],
        ['nonsense', canary, '32 bytes of hex'],
      ] as const) {
        const r = await run('admin', 'build', ...upgrade(wasmHash, address));
        expect(r.code).toBe(1);
        expect(r.err).toContain(why);
      }
      // To the same code, as far as this test goes. The account works afterwards.
      await build(...upgrade(hashOf('pooled_account'), canary));
      await sign(0);
      await sign(1);
      const r = await submit();
      expect(r.code, r.err).toBe(0);
      expect((await run('doctor')).code).toBe(0);
    });

    it('refuse an intent that was edited after signing', async () => {
      await build('set-limits', '--account', account, '--rule', '1', '--limits', '1/1');
      await sign(0);
      await sign(1);
      const intent = JSON.parse(readFileSync(file, 'utf8'));
      const other = await json<{ entry: string }>(
        'admin',
        'build',
        'set-limits',
        '--account',
        account,
        '--rule',
        '1',
        '--limits',
        '9999999/9999999',
      );
      writeFileSync(file, JSON.stringify({ ...intent, entry: other.entry }));
      const r = await submit();
      expect(r.code).toBe(1);
      expect(r.err).toContain('is not valid');
    });

    it('rotate the operator key', async () => {
      const next = Keypair.random();
      await build('add-signer', '--account', account, '--rule', '1', '--key', next.publicKey());
      await sign(1);
      await sign(2);
      expect((await submit()).code).toBe(0);
      await build(
        'remove-signer',
        '--account',
        account,
        '--rule',
        '1',
        '--key',
        operator.publicKey(),
      );
      await sign(1);
      await sign(2);
      expect((await submit()).code).toBe(0);
      env['OPERATOR_SECRET'] = next.secret();
      expect((await run('doctor')).code).toBe(0);
    });

    it('allow-list another token', async () => {
      const eur = await chain.issueAsset('EURX');
      const operatorKey = Keypair.fromSecret(env['OPERATOR_SECRET']!).publicKey();
      await build(
        'add-token',
        '--account',
        account,
        '--asset',
        `EURX:${eur.issuer.publicKey()}`,
        '--operator',
        operatorKey,
        '--limits',
        '10/100',
      );
      await sign(0);
      await sign(1);
      const r = await submit();
      expect(r.code, r.err).toBe(0);
      const twice = await run(
        'admin',
        'build',
        'add-token',
        '--account',
        account,
        '--asset',
        `EURX:${eur.issuer.publicKey()}`,
        '--operator',
        operatorKey,
        '--limits',
        '10/100',
      );
      expect(twice.err).toContain('limits of several rules add up');
      await json('asset', 'add', 'Acme', `EURX:${eur.issuer.publicKey()}`);
      const { code, out } = await run('doctor');
      expect(out).toContain('ok    payout rule for EURX: rule 2, 10 per transfer');
      expect(code).toBe(0);
    });

    it('raise the threshold, and refuse to remove admins below it', async () => {
      await build('set-threshold', '--account', account, '--threshold', '3');
      await sign(0);
      await sign(1);
      expect((await submit()).code).toBe(0);
      const r = await run(
        'admin',
        'build',
        'remove-signer',
        '--account',
        account,
        '--rule',
        '0',
        '--key',
        admins[0].publicKey(),
      );
      expect(r.code).toBe(1);
      expect(r.err).toContain('could not reach the threshold of 3');
    });

    it('move funds in an emergency', async () => {
      const cold = await chain.holder(usd, 0n);
      await build(
        'transfer',
        '--account',
        account,
        '--asset',
        `USDX:${usd.issuer.publicKey()}`,
        '--to',
        cold.publicKey(),
        '--amount',
        '3000',
      );
      await sign(0);
      await sign(1);
      expect((await submit()).code).toBe(1);
      await sign(2);
      expect((await submit()).code).toBe(0);
      const { amount } = await readTokenBalance(
        chain.rpc,
        usd.contract,
        account,
        chain.networkPassphrase,
      );
      expect(amount).toBe(50n); // the deposit from above
    });
  });
});

describe('mistakes', () => {
  it.each([
    [['nope'], 'unknown command'],
    [['tenant', 'create'], '--name is required'],
    [['key', 'create', 'Nobody', '--name', 'x'], 'no tenant "Nobody"'],
    [['asset', 'add', 'Acme', 'WHAT'], 'expected "native" or "CODE:ISSUER"'],
    [['key', 'create', 'Acme', '--name', 'x', '--scopes', 'root'], 'unknown scopes: root'],
    [['webhook', 'set', 'Acme', '--url', 'http://169.254.169.254/'], 'is not allowed'],
    [['serve', '--only', 'nope'], 'unknown services: nope'],
    [
      [
        'tenant',
        'create',
        '--name',
        'x',
        '--account',
        'CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA',
      ],
      'does not exist on this network',
    ],
  ])('%j says what is wrong', async (args, message) => {
    const { code, err, out } = await run(...args);
    expect(code).toBe(1);
    expect(err + out).toContain(message);
  });

  it('refuses to use a database of another network', async () => {
    const before = env['STELLAR_NETWORK_PASSPHRASE']!;
    env['STELLAR_NETWORK_PASSPHRASE'] = 'Public Global Stellar Network ; September 2015';
    const { code, err } = await run('serve', '--only', 'webhooks');
    env['STELLAR_NETWORK_PASSPHRASE'] = before;
    expect(code).toBe(1);
    expect(err).toContain('this database belongs to');
  });
});
