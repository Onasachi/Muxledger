import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTokenBalance } from '@muxledger/stellar';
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

async function json<T = Record<string, unknown>>(...args: string[]): Promise<T> {
  const { code, out, err } = await run(...args);
  if (code !== 0) throw new Error(`${args.join(' ')}: ${err || out}`);
  return JSON.parse(out) as T;
}

beforeAll(async () => {
  chain = await Chain.create(inject('rpcUrl'), inject('networkPassphrase'));
  usd = await chain.issueAsset('USDX');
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
    const deploy = () =>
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
      );
    const first = await deploy();
    expect(first).toMatchObject({ created: true, rules: [{ ruleId: 1 }] });
    account = first.account;
    expect(await deploy()).toMatchObject({ account, created: false });

    const shown = await json<object[]>('account', 'show', account);
    expect(shown).toMatchObject([
      { rule: 0, scope: 'anything', signatures_needed: 2 },
      {
        rule: 1,
        scope: usd.contract,
        signers: [operator.publicKey()],
        limits: { maxPerTransfer: '1000', maxPerWindow: '5000', remainingInWindow: '5000' },
      },
    ]);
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

  it('reads ledgers again on request, and only backwards', async () => {
    const [ledger] = await query<{ ledger_seq: string }>(
      `SELECT ledger_seq FROM ingest_cursor WHERE stream = 'main'`,
    );
    const at = Number(ledger!.ledger_seq);
    const rewind = (to: number) =>
      run('rewind', 'Acme', '--to-ledger', String(to), '--reason', 'drill');
    expect((await rewind(at + 10)).err).toContain(`ingestion is at ledger ${at}`);
    expect((await run('rewind', 'Acme', '--to-ledger', 'x', '--reason', 'drill')).code).toBe(1);
    expect(JSON.parse((await rewind(at - 5)).out)).toEqual({
      from_ledger: at,
      to_ledger: at - 5,
    });
    expect(
      await query(`SELECT detail FROM audit_log WHERE action = 'ingestion.rewound'`),
    ).toMatchObject([{ detail: { from_ledger: at, to_ledger: at - 5, reason: 'drill' } }]);
  });

  describe('admin operations', () => {
    const file = path.join(dir, 'intent.json');
    const build = async (...args: string[]) => {
      const { code, out, err } = await run('admin', 'build', ...args);
      if (code !== 0) throw new Error(err);
      writeFileSync(file, out);
    };
    const sign = async (i: number) => {
      const r = await run('admin', 'sign', file, '--key-env', `ADMIN_${i}`);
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
      const [, payout] = await json<{ limits: object }[]>('account', 'show', account);
      expect(payout!.limits).toMatchObject({
        maxPerTransfer: '700',
        maxPerWindow: '2000',
        windowSeconds: '3600',
      });
      // Once only.
      expect((await submit()).code).toBe(1);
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
      expect(amount).toBe(0n);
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
