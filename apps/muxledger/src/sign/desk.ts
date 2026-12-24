import { createHash, randomBytes } from 'node:crypto';
import {
  type AllowanceStatus,
  addPasskey,
  askForDeviceAfterSetUp,
  businessesWithoutFeeAccounts,
  confirmAllowance,
  confirmDevice,
  confirmEndAllowance,
  confirmPayment,
  type Database,
  declineSigningRequest,
  enqueue,
  expireSigningRequests,
  failSigningRequest,
  getAllowance,
  LedgerError,
  networkFeesPaidBy,
  type OpenSigningRequest,
  openFeeAccount,
  openSigningRequest,
  passkeysOf,
  pgConstraint,
  prepareSigningRequest,
  reopenSigningRequest,
  resubmittedSigningRequest,
  type SecretBox,
  type SigningRequestStatus,
  setUpAccount,
  storeFeeAccount,
  submitSigningRequest,
  submittedSigningRequests,
} from '@muxledger/core';
import {
  ADMIN_RULE_ID,
  ALLOWANCE_RULE_NAME,
  type AllowanceTerms,
  addAllowanceCall,
  addedRuleId,
  addSignerCall,
  attachPasskeySignature,
  type ContractArtifacts,
  type ContractCall,
  checkAssertion,
  checkRegistration,
  checkWalletTransaction,
  deployOwnedAccount,
  deploySharedContracts,
  type ExternalSigner,
  forwardFee,
  keepContracts,
  ledgerAt,
  PasskeyError,
  type PasskeyPage,
  parseSimulation,
  passkeyAuthorization,
  passkeyForwardAuthorization,
  passkeyKeyData,
  prepareWalletTransaction,
  type RpcClient,
  readContextRules,
  readHolding,
  readNonce,
  removeRuleCall,
  type SharedContracts,
  SimulationError,
  sendAndWait,
  sendSigned,
  sendSponsored,
  signatureBytes,
  simulateRead,
  simulationTransaction,
  transactionReturnValue,
  transferCall,
  verifySignedMessage,
} from '@muxledger/stellar';
import {
  Address,
  Asset,
  Keypair,
  Operation,
  StrKey,
  scValToNative,
  type Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import type { FastifyBaseLogger } from 'fastify';

/** What the signing page shows of an allowance, to give it or to end it. */
export interface AllowanceView {
  asset: { code: string; issuer: string | null; decimals: number };
  /** The most of one transfer, in the asset's smallest unit. */
  amount: string;
  /** The most in any period. */
  per_period: string;
  period_seconds: number;
  /** The one address that it pays to. */
  destination: string;
  /** The business's key, G..., which signs what it takes. */
  spender: string;
  /** When it ends by itself; null if only the customer ends it. */
  valid_until: string | null;
  /** Its rule on the network, once it is active. */
  rule_id: number | null;
  status: AllowanceStatus;
  /**
   * The shared contracts that it names: the verifier of the spender's signatures, and the payout
   * policy that keeps its limits. The signing page checks their code on the network itself.
   */
  verifier: string | null;
  policy: string | null;
}

/** What the signing page shows of a request. */
export interface RequestView {
  kind: 'set_up' | 'payment' | 'add_device' | 'allowance' | 'end_allowance';
  status: SigningRequestStatus;
  business: string;
  expires_at: string;
  return_url: string | null;
  account: {
    kind: 'passkey' | 'wallet' | null;
    address: string | null;
    /** Where they are paid: W... (M... for a wallet), their account with their number. */
    deposit_address: string | null;
    /** Passkeys that sign for it. */
    devices: number;
  };
  payment: {
    asset: { code: string; issuer: string | null; decimals: number };
    amount: string;
    destination: string;
    /** What the account holds of it, if that could be read. */
    balance: string | null;
    /**
     * Who pays the network fee: the business, or the customer, from their own account, in stroops
     * of XLM (about, until it is prepared; null for a wallet, which shows it itself).
     */
    network_fee: { paid_by: 'business' | 'customer'; amount: string | null };
  } | null;
  /** Of an allowance, and of its end: the allowance. */
  allowance: AllowanceView | null;
  tx_hash: string | null;
  error: string | null;
}

/** For `navigator.credentials.create`. */
export interface PasskeyOptions {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; display_name: string };
  /** Passkeys that the account has: a device that holds one of them makes none. */
  exclude: string[];
}

/**
 * What the customer signs, and with what. A passkey signs the challenge, which is the digest of
 * the entry: the signing page checks that the entry is what it shows before it asks the passkey.
 */
export type ApprovalOptions =
  | { method: 'passkey'; challenge: string; entry: string; rp_id: string; allow: string[] }
  | { method: 'wallet'; transaction: string; network_passphrase: string; address: string };

export interface PasskeyMade {
  credential_id: string;
  client_data_json: string;
  authenticator_data: string;
  public_key: string;
}

export type Approval =
  | {
      passkey: {
        credential_id: string;
        client_data_json: string;
        authenticator_data: string;
        signature: string;
      };
    }
  | { signed_transaction: string };

export interface DeskOptions {
  db: Database;
  rpc: RpcClient;
  networkPassphrase: string;
  /**
   * Deploys the verifier and policy that accounts use, and keeps accounts from being archived. It
   * has no say over any account.
   */
  sponsor: Keypair;
  /** Seals the keys of businesses' fee accounts, which pay their customers' fees. */
  sealBox: SecretBox;
  /** Gives a new fee account its first XLM, on test networks. */
  fund?: (address: string) => Promise<void>;
  wasm: ContractArtifacts;
  page: PasskeyPage;
  logger: FastifyBaseLogger;
}

/** How long what a customer signs can be used: about ten minutes. */
const APPROVAL_LEDGERS = 120;
/** An allowance that would end sooner than this after it is approved is not prepared. */
const ALLOWANCE_LEAST_SECONDS = 30 * 60;
/** Ledgers in a day, at five seconds each. */
const DAY = 17_280;
/** How long accounts are kept for when they are extended, and how little may be left before. */
const KEEP_FOR = 120 * DAY;
const EXTEND_BELOW = 30 * DAY;
/** XLM, in stroops, that a fee account needs to pay for anything (deploying an account costs most). */
const MIN_FEES = 20_000_000n;
/** Below this, its business is told, once a day. */
const LOW_FEES = 500_000_000n;
/** What the network keeps of an account: a base reserve of 0.5 XLM, per entry and twice over. */
const BASE_RESERVE = 5_000_000n;

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
function bytes(text: string, what: string, most = 4_096): Buffer {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*={0,2}$/.test(text) || text.length > most) {
    throw new LedgerError('invalid_request', `${what} is not base64url`);
  }
  return Buffer.from(text, 'base64url');
}

const closed = () => new LedgerError('request_closed', 'This request was closed in the meantime');

/**
 * Sees through what customers do on the signing page. Nothing it is handed is taken on trust:
 * passkey answers and wallet signatures are checked before anything is set up or sent, and what
 * is sent is exactly what the customer signed, once.
 */
export class SigningDesk {
  readonly #o: DeskOptions;
  #shared: Promise<SharedContracts> | null = null;
  readonly #queues = new Map<string, Promise<unknown>>();
  readonly #feeAccounts = new Map<string, Promise<Keypair>>();

  constructor(options: DeskOptions) {
    this.#o = options;
  }

  /** One thing at a time with a key, which has one sequence number. */
  #inTurn<T>(key: Keypair, fn: () => Promise<T>): Promise<T> {
    const run = (this.#queues.get(key.publicKey()) ?? Promise.resolve()).then(fn);
    this.#queues.set(
      key.publicKey(),
      run.catch(() => {}),
    );
    return run;
  }

  #ctx(source: Keypair = this.#o.sponsor) {
    const { rpc, networkPassphrase } = this.#o;
    return { rpc, networkPassphrase, source };
  }

  /** The verifier and policy that accounts use. (Never call this from within `#inTurn`.) */
  contracts(): Promise<SharedContracts> {
    const sponsor = this.#o.sponsor;
    this.#shared ??= this.#inTurn(sponsor, () =>
      deploySharedContracts(this.#ctx(), this.#o.wasm),
    ).catch((error: unknown) => {
      this.#shared = null;
      throw error;
    });
    return this.#shared;
  }

  // ------------------------------------------------------------ who pays the fees

  /** The fee account of a business: made, and on test networks funded, when it is first needed. */
  feeAccount(tenantId: string): Promise<Keypair> {
    let found = this.#feeAccounts.get(tenantId);
    if (!found) {
      found = this.#feeAccountOf(tenantId);
      found.catch(() => this.#feeAccounts.delete(tenantId));
      this.#feeAccounts.set(tenantId, found);
    }
    return found;
  }

  async #feeAccountOf(tenantId: string): Promise<Keypair> {
    const { db, sealBox, fund, logger } = this.#o;
    let key = await openFeeAccount(db, sealBox, tenantId);
    if (!key) {
      const made = Keypair.random();
      await storeFeeAccount(db, sealBox, {
        tenantId,
        publicKey: made.publicKey(),
        secret: made.secret(),
      });
      // (Whoever was first.)
      key = await openFeeAccount(db, sealBox, tenantId);
      if (key?.publicKey === made.publicKey() && fund) {
        await fund(made.publicKey()).catch((error: unknown) =>
          logger.warn({ err: error, tenant: tenantId }, 'cannot fund a new fee account yet'),
        );
      }
    }
    if (!key) throw new Error(`no fee account for ${tenantId}`);
    return Keypair.fromSecret(key.secret);
  }

  /** Makes the fee accounts of businesses that have none, for them to fund. */
  async makeFeeAccounts(): Promise<void> {
    for (const tenantId of await businessesWithoutFeeAccounts(this.#o.db)) {
      await this.feeAccount(tenantId);
    }
  }

  /** XLM that an account can spend: what it has beyond what the network keeps. Null if none. */
  async #spendable(address: string): Promise<bigint | null> {
    const { entries } = await this.#o.rpc.getLedgerEntries([
      xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrAccountId() }),
      ),
    ]);
    const data = entries[0]?.data;
    if (data?.type !== 'account') return null;
    const kept = (2n + BigInt(data.account.numSubEntries)) * BASE_RESERVE;
    return BigInt(data.account.balance.toString()) - kept;
  }

  /**
   * The fee account that pays for what a customer of this business does, if it can. Otherwise
   * nothing is done, and the business is told.
   */
  async #payer(open: OpenSigningRequest): Promise<Keypair> {
    const key = await this.feeAccount(open.tenantId);
    let spendable = await this.#spendable(key.publicKey());
    if (spendable === null && this.#o.fund) {
      await this.#o.fund(key.publicKey()).catch(() => {});
      spendable = await this.#spendable(key.publicKey());
    }
    if (spendable === null || spendable < LOW_FEES) {
      await this.#tellLow(open.tenantId, key.publicKey(), spendable ?? 0n).catch((error: unknown) =>
        this.#o.logger.warn({ err: error, tenant: open.tenantId }, 'cannot report low fees'),
      );
    }
    if (spendable === null || spendable < MIN_FEES) {
      throw new LedgerError(
        'fees_unpaid',
        `${open.businessName} cannot pay the network's fee right now, so nothing was signed. ` +
          'Try again later.',
      );
    }
    return key;
  }

  /** Tells a business that its fee account runs low: once a day. */
  async #tellLow(tenantId: string, address: string, spendable: bigint): Promise<void> {
    const day = new Date().toISOString().slice(0, 10);
    const subject = `fees.low ${day}`;
    await this.#o.db.tx(async (tx) => {
      const { rows } = await tx.query(
        `SELECT 1 FROM outbox WHERE event_id = event_name($1, 'fees.low', $2)`,
        [tenantId, subject],
      );
      if (rows.length > 0) return;
      await enqueue(
        tx,
        tenantId,
        'fees.low',
        { fee_account: { address, spendable: (spendable > 0n ? spendable : 0n).toString() } },
        subject,
      );
    });
  }

  async #open(token: string): Promise<OpenSigningRequest> {
    const open = await openSigningRequest(this.#o.db, token);
    if (!open) throw new LedgerError('request_not_found', 'This link is not one of ours');
    return open;
  }

  #waiting(open: OpenSigningRequest): void {
    if (open.status !== 'waiting') {
      throw new LedgerError('request_closed', `This request is ${open.status}`, {
        status: open.status,
      });
    }
  }

  // ------------------------------------------------------------ what the page shows

  async view(token: string): Promise<RequestView> {
    return this.#view(await this.#open(token));
  }

  async #view(open: OpenSigningRequest): Promise<RequestView> {
    const { asset, account } = open;
    const paying = open.kind === 'payment';
    let balance: string | null = null;
    if (paying && asset && account.address && open.status === 'waiting') {
      balance = await this.#balance(asset.contract, account.address).catch(() => null);
    }
    // Who pays the network fee: as it was signed, or as the business has it now.
    let fee: { paid_by: 'business' | 'customer'; amount: string | null } = {
      paid_by: 'business',
      amount: null,
    };
    if (open.networkFee !== null) {
      fee = { paid_by: 'customer', amount: open.networkFee.toString() };
    } else if (
      open.kind === 'payment' &&
      open.status === 'waiting' &&
      (await networkFeesPaidBy(this.#o.db, open.tenantId)) === 'customer'
    ) {
      fee = {
        paid_by: 'customer',
        amount:
          account.kind === 'passkey'
            ? await this.#feeOf(open)
                .then((f) => f.toString())
                .catch(() => null)
            : null,
      };
    }
    return {
      kind: open.kind,
      status: open.status,
      business: open.businessName,
      expires_at: open.expiresAt.toISOString(),
      return_url: open.returnUrl,
      account: {
        kind: account.kind,
        address: account.address,
        deposit_address: account.depositAddress,
        devices: open.passkeys.filter((p) => p.signerSince !== null).length,
      },
      payment:
        paying && asset && open.amount !== null && open.destination !== null
          ? {
              asset: { code: asset.code, issuer: asset.issuer, decimals: asset.decimals },
              amount: open.amount.toString(),
              destination: open.destination,
              balance,
              network_fee: fee,
            }
          : null,
      allowance: await this.#allowanceView(open),
      tx_hash: open.txHash,
      error: open.error,
    };
  }

  /** The allowance that a request gives, or ends. */
  async #allowanceView(open: OpenSigningRequest): Promise<AllowanceView | null> {
    const id =
      open.kind === 'allowance' ? open.id : open.kind === 'end_allowance' ? open.allowanceId : null;
    if (id === null) return null;
    const a = await getAllowance(this.#o.db, open.tenantId, id);
    const shared =
      open.kind === 'allowance' && open.status === 'waiting' ? await this.contracts() : null;
    return {
      asset: { code: a.asset.code, issuer: a.asset.issuer, decimals: a.asset.decimals },
      amount: a.amount.toString(),
      per_period: a.perPeriod.toString(),
      period_seconds: a.periodSeconds,
      destination: a.destination,
      spender: a.spender,
      valid_until: a.validUntil?.toISOString() ?? null,
      rule_id: a.ruleId,
      status: a.status,
      verifier: shared?.ed25519Verifier ?? null,
      policy: shared?.payoutPolicy ?? null,
    };
  }

  async #balance(token: string, address: string): Promise<string> {
    const { value } = await simulateRead(this.#o.rpc, this.#o.networkPassphrase, {
      contract: token,
      method: 'balance',
      args: [new Address(address).toScVal()],
    });
    return (scValToNative(value) as bigint).toString();
  }

  // ------------------------------------------------------------ passkeys

  /** For the customer to make a passkey: their first, or a backup device. */
  async beginPasskey(token: string): Promise<PasskeyOptions> {
    const open = await this.#open(token);
    this.#waiting(open);
    const makes = open.kind === 'set_up' ? open.account.kind === null : open.kind === 'add_device';
    if (!makes) throw new LedgerError('invalid_request', 'No passkey is made for this request');
    const challenge = randomBytes(32);
    if (!(await prepareSigningRequest(this.#o.db, open.id, { challenge }))) throw closed();
    const name = `${open.businessName} account`;
    return {
      challenge: b64(challenge),
      rp: { id: this.#o.page.domain, name: 'MuxLedger' },
      user: {
        // The same for every passkey of the account, which a device then holds one of at most.
        id: b64(Buffer.from(open.accountId.replace(/-/g, ''), 'hex')),
        name: `${name} ${open.accountId.slice(0, 8)}`,
        display_name: name,
      },
      exclude: open.passkeys.map((p) => b64(p.credentialId)),
    };
  }

  /**
   * The passkey that the customer made. Their first makes their account; a backup device is
   * added once a passkey that signs for the account already approves it.
   */
  async finishPasskey(
    token: string,
    made: PasskeyMade,
  ): Promise<{ view: RequestView } | { approval: ApprovalOptions }> {
    const open = await this.#open(token);
    this.#waiting(open);
    if (!open.challenge)
      throw new LedgerError('invalid_request', 'Start again: no passkey was asked for');
    const credentialId = bytes(made.credential_id, 'credential_id', 1_400);
    const publicKey = checked(() =>
      checkRegistration({
        page: this.#o.page,
        challenge: open.challenge!,
        credentialId,
        clientDataJSON: bytes(made.client_data_json, 'client_data_json'),
        authenticatorData: bytes(made.authenticator_data, 'authenticator_data'),
        publicKey: bytes(made.public_key, 'public_key'),
      }),
    );
    if (credentialId.length < 1 || credentialId.length > 1_023) {
      throw new LedgerError('invalid_request', 'This passkey has an ID of an unusual length');
    }
    const keyData = passkeyKeyData({ publicKey, domain: this.#o.page.domain, credentialId });
    const passkey = {
      tenantId: open.tenantId,
      accountId: open.accountId,
      credentialId,
      publicKey,
      keyData,
    };
    if (open.kind === 'set_up') {
      if (open.account.kind !== null) {
        throw new LedgerError('already_set_up', 'This account was made already');
      }
      const shared = await this.contracts();
      await this.#payer(open);
      const passkeyId = await addPasskey(this.#o.db, passkey);
      if (!(await submitSigningRequest(this.#o.db, open.id, { passkeyId }))) throw closed();
      await this.#setUp(open.id, shared).catch((error: unknown) => {
        // Seen through later: the account is deployed where it would have been.
        this.#o.logger.warn({ err: error, request: open.id }, 'account not made yet');
      });
      return { view: await this.view(token) };
    }
    if (open.kind !== 'add_device')
      throw new LedgerError('invalid_request', 'No passkey is made here');
    const passkeyId = await addPasskey(this.#o.db, passkey);
    return { approval: await this.#preparePasskey(await this.#open(token), passkeyId) };
  }

  /** Deploys the account of a set-up that the customer did, where it always is for that passkey. */
  async #setUp(id: string, shared: SharedContracts): Promise<void> {
    const open = await reopenSigningRequest(this.#o.db, id);
    if (open?.status !== 'submitted' || open.passkeyId === null) return;
    const passkey = open.passkeys.find((p) => p.id === open.passkeyId);
    if (!passkey) throw new Error(`no passkey ${open.passkeyId}`);
    const salt = createHash('sha256')
      .update(`muxledger account\0${open.accountId}\0`)
      .update(passkey.credentialId)
      .digest();
    const payer = await this.feeAccount(open.tenantId);
    const deployed = await this.#inTurn(payer, () =>
      deployOwnedAccount(this.#ctx(payer), this.#o.wasm, shared, {
        signers: [{ verifier: shared.webAuthnVerifier, publicKey: passkey.keyData }],
        salt,
      }),
    );
    await this.#o.db.tx((tx) =>
      setUpAccount(tx, open, { kind: 'passkey', address: deployed.account, passkeyId: passkey.id }),
    );
  }

  // ------------------------------------------------------------ wallets

  #walletMessage(open: OpenSigningRequest, address: string, challenge: Uint8Array): string {
    return [
      `MuxLedger: my account for ${open.businessName}`,
      `Wallet: ${address}`,
      `Request: ${open.id}`,
      `Code: ${b64(challenge)}`,
    ].join('\n');
  }

  /** What the customer's wallet signs, to make its own account theirs here. */
  async beginWallet(token: string, address: string): Promise<{ message: string }> {
    const open = await this.#open(token);
    this.#waiting(open);
    if (open.kind !== 'set_up' || open.account.kind !== null) {
      throw new LedgerError('invalid_request', 'No wallet is connected for this request');
    }
    if (!StrKey.isValidEd25519PublicKey(address)) {
      throw new LedgerError('invalid_request', 'That is not the G... address of a wallet');
    }
    const challenge = randomBytes(32);
    if (!(await prepareSigningRequest(this.#o.db, open.id, { challenge }))) throw closed();
    return { message: this.#walletMessage(open, address, challenge) };
  }

  async finishWallet(
    token: string,
    signed: { address: string; signature: string },
  ): Promise<RequestView> {
    const open = await this.#open(token);
    this.#waiting(open);
    if (open.kind !== 'set_up' || !open.challenge) {
      throw new LedgerError('invalid_request', 'Start again: no wallet was asked to sign');
    }
    const signature = signatureBytes(signed.signature);
    const message = this.#walletMessage(open, signed.address, open.challenge);
    if (!signature || !verifySignedMessage(signed.address, message, signature)) {
      throw new LedgerError('signature_invalid', 'The wallet did not sign this request');
    }
    const { entries } = await this.#o.rpc.getLedgerEntries([
      xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({
          accountId: Keypair.fromPublicKey(signed.address).xdrAccountId(),
        }),
      ),
    ]);
    if (entries.length === 0) {
      throw new LedgerError(
        'invalid_request',
        'This wallet has no account on this network yet. Fund it first, then connect it again',
      );
    }
    try {
      await this.#o.db.tx((tx) =>
        setUpAccount(tx, open, { kind: 'wallet', address: signed.address }),
      );
    } catch (error) {
      if (pgConstraint(error) === 'customer_accounts_address') {
        throw new LedgerError(
          'invalid_request',
          `This wallet is the account of another customer of ${open.businessName}`,
        );
      }
      throw error;
    }
    return this.view(token);
  }

  // ------------------------------------------------------------ approving

  /** What the customer signs, to approve a payment, or to add the backup device they made. */
  async beginApproval(token: string): Promise<ApprovalOptions> {
    const open = await this.#open(token);
    this.#waiting(open);
    if (open.kind === 'payment') {
      await this.#affordable(open);
      return open.account.kind === 'wallet'
        ? this.#prepareWallet(open)
        : this.#preparePasskey(open, null);
    }
    if (open.kind === 'add_device' && open.passkeyId !== null) {
      return this.#preparePasskey(open, open.passkeyId);
    }
    if (open.kind === 'allowance' || open.kind === 'end_allowance') {
      if (open.account.kind !== 'passkey') {
        throw new LedgerError(
          'invalid_request',
          'Only an account made with a passkey gives allowances: a wallet approves each payment',
        );
      }
      if (open.kind === 'end_allowance') {
        const allowance = await getAllowance(this.#o.db, open.tenantId, open.allowanceId!);
        if (allowance.status !== 'active') {
          throw new LedgerError('request_closed', `This allowance is ${allowance.status} already`);
        }
      }
      return this.#preparePasskey(open, null);
    }
    throw new LedgerError('invalid_request', 'There is nothing to approve yet');
  }

  async #affordable(open: OpenSigningRequest): Promise<void> {
    const { asset, account, amount } = open;
    const balance = await this.#balance(asset!.contract, account.address!).catch(() => null);
    if (balance !== null && BigInt(balance) < amount!) {
      throw new LedgerError(
        'insufficient_funds',
        `The account holds ${units(BigInt(balance), asset!.decimals)} ${asset!.code}, ` +
          `less than ${units(amount!, asset!.decimals)}`,
      );
    }
  }

  /** The signers of the account, as the chain has them. */
  async #signers(account: string): Promise<ExternalSigner[]> {
    const rules = await readContextRules(this.#o.rpc, this.#o.networkPassphrase, account);
    const owner = rules.find((r) => r.id === ADMIN_RULE_ID);
    return (owner?.signers ?? []).flatMap((s) =>
      s.kind === 'external' ? [{ verifier: s.verifier, publicKey: s.publicKey }] : [],
    );
  }

  /** What an allowance adds to the account: its rule, ending at a ledger if it has an end. */
  async #allowanceTerms(open: OpenSigningRequest, latest: number): Promise<AllowanceTerms> {
    const shared = await this.contracts();
    let validUntilLedger: number | null = null;
    if (open.validUntil !== null) {
      if (open.validUntil.getTime() - Date.now() < ALLOWANCE_LEAST_SECONDS * 1_000) {
        throw new LedgerError(
          'request_closed',
          `This allowance would end in less than half an hour. Ask ${open.businessName} for a new link`,
        );
      }
      validUntilLedger = ledgerAt(open.validUntil, latest);
    }
    return {
      account: open.account.address!,
      token: open.asset!.contract,
      spender: open.spender!,
      verifier: shared.ed25519Verifier,
      policy: shared.payoutPolicy,
      amount: open.amount!,
      perPeriod: open.perPeriod!,
      periodSeconds: open.periodSeconds!,
      destination: open.destination!,
      validUntilLedger,
    };
  }

  async #preparePasskey(open: OpenSigningRequest, adding: string | null): Promise<ApprovalOptions> {
    const address = open.account.address!;
    const latest = await this.#o.rpc.getLatestLedger();
    let call: ContractCall;
    if (open.kind === 'allowance') {
      call = addAllowanceCall(await this.#allowanceTerms(open, latest));
    } else if (open.kind === 'end_allowance') {
      call = removeRuleCall(address, open.ruleId!);
    } else if (open.kind === 'payment') {
      call = transferCall({
        token: open.asset!.contract,
        from: address,
        to: open.destination!,
        amount: open.amount!,
      });
    } else {
      const added = (await passkeysOf(this.#o.db, open.accountId)).find((p) => p.id === adding);
      if (!added)
        throw new LedgerError('invalid_request', 'Make the passkey of the new device first');
      const verifier =
        (await this.#signers(address))[0]?.verifier ?? (await this.contracts()).webAuthnVerifier;
      call = addSignerCall(address, { verifier, publicKey: added.keyData });
    }
    const expirationLedger = latest + APPROVAL_LEDGERS;
    // A payment of which the customer pays the network fee pays it back in the same approval.
    const forwarded =
      open.kind === 'payment' && (await networkFeesPaidBy(this.#o.db, open.tenantId)) === 'customer'
        ? await this.#forwarding(open)
        : null;
    const { entry, challenge } = forwarded
      ? passkeyForwardAuthorization({
          account: address,
          ...forwarded,
          call,
          expirationLedger,
          networkPassphrase: this.#o.networkPassphrase,
        })
      : passkeyAuthorization({
          account: address,
          call,
          expirationLedger,
          networkPassphrase: this.#o.networkPassphrase,
        });
    const prepared = await prepareSigningRequest(this.#o.db, open.id, {
      challenge,
      entry: entry.toXDR('base64'),
      expirationLedger,
      passkeyId: adding,
      networkFee: forwarded?.fee ?? null,
    });
    if (!prepared) throw closed();
    return {
      method: 'passkey',
      challenge: b64(challenge),
      entry: entry.toXDR('base64'),
      rp_id: this.#o.page.domain,
      allow: open.passkeys.filter((p) => p.signerSince !== null).map((p) => b64(p.credentialId)),
    };
  }

  /** The way a passkey payment pays its fee back: in XLM, to the business's fee account. */
  async #route(open: OpenSigningRequest) {
    const shared = await this.contracts();
    return {
      forwarder: shared.feeForwarder,
      feeToken: Asset.native().contractId(this.#o.networkPassphrase),
      collector: (await this.feeAccount(open.tenantId)).publicKey(),
    };
  }

  /**
   * The network fee that a passkey payment pays back, as it would be prepared now; and what the
   * account has of XLM beyond the payment, to pay it with.
   */
  async #feeOf(open: OpenSigningRequest): Promise<bigint> {
    return (await this.#feeAndSpare(open)).fee;
  }

  async #feeAndSpare(open: OpenSigningRequest): Promise<{ fee: bigint; spare: bigint }> {
    const { rpc, networkPassphrase } = this.#o;
    const address = open.account.address!;
    const route = await this.#route(open);
    const { balance } = await readHolding(
      rpc,
      networkPassphrase,
      { contract: route.feeToken, code: 'XLM', issuer: null },
      address,
    );
    const spare = balance - (open.asset!.contract === route.feeToken ? open.amount! : 0n);
    const fee = await forwardFee(rpc, networkPassphrase, {
      account: address,
      ...route,
      call: transferCall({
        token: open.asset!.contract,
        from: address,
        to: open.destination!,
        amount: open.amount!,
      }),
      canPay: spare > 0n,
    });
    return { fee, spare };
  }

  /**
   * How a passkey payment pays its network fee back: in XLM, to the business's fee account, which
   * submits it. Refused if the account cannot pay it, with what it needs.
   */
  async #forwarding(open: OpenSigningRequest) {
    const route = await this.#route(open);
    let priced: { fee: bigint; spare: bigint };
    try {
      priced = await this.#feeAndSpare(open);
    } catch (error) {
      throw cannotPay(error);
    }
    const { fee, spare } = priced;
    if (spare < fee) {
      const native = open.asset!.contract === route.feeToken;
      throw new LedgerError(
        'insufficient_funds',
        `This payment's network fee is about ${units(fee, 7)} XLM, paid from your account, which ` +
          `has ${units(spare > 0n ? spare : 0n, 7)} XLM${native ? ' to spare after the payment' : ''}. ` +
          'Add some XLM to it, then approve again.',
      );
    }
    return { ...route, fee };
  }

  async #prepareWallet(open: OpenSigningRequest): Promise<ApprovalOptions> {
    const address = open.account.address!;
    const paysOwnFee = (await networkFeesPaidBy(this.#o.db, open.tenantId)) === 'customer';
    let transaction: Transaction;
    let expirationLedger: number;
    try {
      ({ transaction, expirationLedger } = await prepareWalletTransaction({
        rpc: this.#o.rpc,
        networkPassphrase: this.#o.networkPassphrase,
        account: address,
        call: transferCall({
          token: open.asset!.contract,
          from: address,
          to: open.destination!,
          amount: open.amount!,
        }),
        ledgers: APPROVAL_LEDGERS,
        paysOwnFee,
      }));
    } catch (error) {
      throw cannotPay(error);
    }
    const prepared = await prepareSigningRequest(this.#o.db, open.id, {
      challenge: transaction.hash(),
      entry: transaction.toXDR(),
      expirationLedger,
      // What the wallet pays, at most, as the transaction says.
      networkFee: paysOwnFee ? BigInt(transaction.fee) : null,
    });
    if (!prepared) throw closed();
    return {
      method: 'wallet',
      transaction: transaction.toXDR(),
      network_passphrase: this.#o.networkPassphrase,
      address,
    };
  }

  /** What the customer signed: checked, then sent, once. */
  async finishApproval(token: string, approval: Approval): Promise<RequestView> {
    const open = await this.#open(token);
    this.#waiting(open);
    const { entry, challenge, expirationLedger, account } = open;
    if (!entry || !challenge || !expirationLedger || account.address === null) {
      throw new LedgerError('invalid_request', 'Start again: nothing was prepared to sign');
    }
    if ('signed_transaction' in approval) {
      if (account.kind !== 'wallet' || typeof approval.signed_transaction !== 'string') {
        throw new LedgerError('invalid_request', 'This account signs with a passkey');
      }
      const signed = checked(() =>
        checkWalletTransaction({
          prepared: entry,
          signed: approval.signed_transaction,
          account: account.address!,
          networkPassphrase: this.#o.networkPassphrase,
        }),
      );
      if (open.networkFee === null) await this.#payer(open);
      if (await submitSigningRequest(this.#o.db, open.id, { entry: signed.toXDR() })) {
        await this.#send(open.id);
      }
      return this.view(token);
    }

    if (account.kind !== 'passkey')
      throw new LedgerError('invalid_request', 'This account signs with a wallet');
    const answer = approval.passkey;
    const credentialId = bytes(answer.credential_id, 'credential_id', 1_400);
    const approver = open.passkeys.find(
      (p) => p.signerSince !== null && p.credentialId.equals(credentialId),
    );
    if (!approver) {
      throw new LedgerError('signature_invalid', 'This passkey does not sign for this account');
    }
    const signature = {
      signature: bytes(answer.signature, 'signature'),
      authenticatorData: bytes(answer.authenticator_data, 'authenticator_data'),
      clientDataJSON: bytes(answer.client_data_json, 'client_data_json'),
    };
    checked(() =>
      checkAssertion({
        page: this.#o.page,
        challenge,
        publicKey: approver.publicKey,
        ...signature,
      }),
    );
    const signer = (await this.#signers(account.address)).find((s) =>
      Buffer.from(s.publicKey).equals(approver.keyData),
    );
    if (!signer) {
      throw new LedgerError('signature_invalid', 'This passkey does not sign for this account');
    }
    const signed = await attachPasskeySignature(
      xdr.SorobanAuthorizationEntry.fromXDR(entry, 'base64'),
      signer,
      signature,
      this.#o.networkPassphrase,
    );
    // What the network would say, before anything is sent.
    try {
      parseSimulation(
        await this.#o.rpc.simulateTransaction(
          simulationTransaction(invocation(signed), [signed], this.#o.networkPassphrase).toXDR(),
          'enforce',
        ),
      );
    } catch (error) {
      throw cannotPay(error);
    }
    await this.#payer(open);
    const submitted = await submitSigningRequest(this.#o.db, open.id, {
      entry: signed.toXDR('base64'),
      // (A backup device keeps the passkey that it adds.)
      ...(open.kind !== 'add_device' && { passkeyId: approver.id }),
    });
    if (submitted) await this.#send(open.id);
    return this.view(token);
  }

  /** Sends what was submitted, and records the outcome if the network says what it is. */
  async #send(id: string): Promise<void> {
    const open = await reopenSigningRequest(this.#o.db, id);
    if (open?.status !== 'submitted' || !open.entry) return;
    const { rpc, networkPassphrase, db } = this.#o;
    const onSigned = (hash: string) => resubmittedSigningRequest(db, id, hash);
    let sent: string | null = null;
    try {
      const payer = await this.feeAccount(open.tenantId);
      const result = await this.#inTurn(payer, () => {
        if (open.account.kind === 'wallet') {
          const transaction = TransactionBuilder.fromXDR(
            open.entry!,
            networkPassphrase,
          ) as Transaction;
          if (open.networkFee !== null) {
            return onSigned(Buffer.from(transaction.hash()).toString('hex')).then(() =>
              sendSigned(rpc, transaction),
            );
          }
          return sendSponsored({ rpc, networkPassphrase, sponsor: payer, transaction, onSigned });
        }
        const entry = xdr.SorobanAuthorizationEntry.fromXDR(open.entry!, 'base64');
        return sendAndWait({
          rpc,
          networkPassphrase,
          source: payer,
          operation: Operation.invokeHostFunction({ func: invocation(entry), auth: [entry] }),
          onSigned: async (hash) => {
            sent = hash;
            await onSigned(hash);
          },
        });
      });
      sent = result.hash;
      await this.#confirm((await reopenSigningRequest(db, id))!, result.hash, result.returnValue);
    } catch (error) {
      this.#o.logger.warn({ err: error, request: id }, 'sent, not seen through yet');
      const hash = sent ?? (await reopenSigningRequest(db, id))?.txHash ?? null;
      if (hash) await this.#settleByHash(id, hash).catch(() => {});
    }
  }

  async #confirm(
    open: OpenSigningRequest,
    txHash: string,
    returnValue: xdr.ScVal | null = null,
  ): Promise<void> {
    if (open.kind === 'allowance') {
      const ruleId = await this.#addedRule(open, txHash, returnValue);
      await this.#o.db.tx((tx) => confirmAllowance(tx, open, txHash, ruleId));
      return;
    }
    await this.#o.db.tx(async (tx) => {
      if (open.kind === 'add_device') await confirmDevice(tx, open, txHash);
      else if (open.kind === 'end_allowance') await confirmEndAllowance(tx, open, txHash);
      else await confirmPayment(tx, open, txHash);
    });
  }

  /**
   * The rule that an allowance added: as its transaction returned it, or else as the account has
   * it, the newest rule of exactly this allowance that no other allowance has.
   */
  async #addedRule(
    open: OpenSigningRequest,
    txHash: string,
    returnValue: xdr.ScVal | null,
  ): Promise<number> {
    const { rpc, networkPassphrase, db } = this.#o;
    const returned =
      addedRuleId(returnValue) ??
      addedRuleId(transactionReturnValue(await rpc.getTransaction(txHash).catch(() => null)));
    if (returned !== null) return returned;
    const { rows } = await db.query<{ rule_id: number }>(
      `SELECT rule_id FROM signing_requests
        WHERE customer_account_id = $1 AND kind = 'allowance' AND rule_id IS NOT NULL`,
      [open.accountId],
    );
    const taken = new Set(rows.map((r) => r.rule_id));
    const spender = StrKey.decodeEd25519PublicKey(open.spender!);
    const ours = (await readContextRules(rpc, networkPassphrase, open.account.address!)).filter(
      (r) =>
        r.name === ALLOWANCE_RULE_NAME &&
        r.contract === open.asset!.contract &&
        !taken.has(r.id) &&
        r.signers.length === 1 &&
        r.signers[0]!.kind === 'external' &&
        Buffer.from(r.signers[0]!.publicKey).equals(spender),
    );
    const newest = Math.max(...ours.map((r) => r.id));
    if (!Number.isFinite(newest)) throw new Error(`the rule of allowance ${open.id} is not found`);
    return newest;
  }

  /** What the network says of a transaction, if it says something. True if that settled it. */
  async #settleByHash(id: string, txHash: string): Promise<boolean> {
    const result = await this.#o.rpc.getTransaction(txHash);
    const open = await reopenSigningRequest(this.#o.db, id);
    if (open?.status !== 'submitted') return true;
    if (result.status === 'SUCCESS') {
      await this.#confirm(open, txHash, transactionReturnValue(result));
      return true;
    }
    if (result.status === 'FAILED') {
      await this.#o.db.tx((tx) =>
        failSigningRequest(tx, open, 'The network did not carry it out, and nothing moved'),
      );
      return true;
    }
    return false;
  }

  async decline(token: string): Promise<RequestView> {
    const open = await this.#open(token);
    this.#waiting(open);
    await this.#o.db.tx((tx) => declineSigningRequest(tx, open));
    return this.view(token);
  }

  /** Right after the account was made: a link to add a backup device, on this page. */
  async askForBackup(token: string): Promise<{ token: string }> {
    return { token: await askForDeviceAfterSetUp(this.#o.db, await this.#open(token)) };
  }

  // ------------------------------------------------------------ keeping accounts

  /**
   * Extends the passkey accounts that customers made here, and the verifier and policy that they
   * use, that Stellar would archive within a month. An archived account keeps its money but does
   * nothing until it is restored. Returns the contracts that it extended.
   */
  async keep(): Promise<string[]> {
    const shared = await this.contracts();
    const { rows } = await this.#o.db.query<{ address: string }>(
      `SELECT address FROM customer_accounts WHERE kind = 'passkey' AND address IS NOT NULL`,
    );
    return this.#inTurn(this.#o.sponsor, () =>
      keepContracts(this.#ctx(), {
        contracts: [shared.webAuthnVerifier, shared.thresholdPolicy, ...rows.map((r) => r.address)],
        ledgers: KEEP_FOR,
        below: EXTEND_BELOW,
      }),
    );
  }

  // ------------------------------------------------------------ seeing things through

  /**
   * Writes down what expired, and sees through what was submitted and not settled: whether it
   * landed, the chain says; what can still land is sent again, and lands once at most.
   */
  async tidy(): Promise<void> {
    const { db, rpc, logger } = this.#o;
    await expireSigningRequests(db);
    await this.makeFeeAccounts().catch((error: unknown) =>
      logger.warn({ err: error }, 'cannot make fee accounts yet'),
    );
    for (const id of await submittedSigningRequests(db, { quietFor: 60, limit: 20 })) {
      try {
        const open = await reopenSigningRequest(db, id);
        if (open?.status !== 'submitted') continue;
        if (open.kind === 'set_up') {
          await this.#setUp(id, await this.contracts());
          continue;
        }
        if (open.txHash && (await this.#settleByHash(id, open.txHash))) continue;
        const latest = await rpc.getLatestLedger();
        const entry = open.entry!;
        if (open.account.kind === 'passkey') {
          const parsed = xdr.SorobanAuthorizationEntry.fromXDR(entry, 'base64');
          if (parsed.credentials.type !== 'sorobanCredentialsAddressV2') continue;
          const nonce = BigInt(parsed.credentials.addressV2.nonce.toString());
          if ((await readNonce(rpc, open.account.address!, nonce)).spent && open.txHash) {
            await this.#confirm(open, open.txHash);
            continue;
          }
        }
        if (latest > open.expirationLedger!) {
          if (open.account.kind === 'wallet' && !(await this.#unused(open))) {
            logger.error({ request: id }, 'cannot tell whether a payment landed: look at it');
            continue;
          }
          await db.tx((tx) =>
            failSigningRequest(tx, open, 'It expired before the network carried it out'),
          );
          continue;
        }
        await this.#send(id);
      } catch (error) {
        logger.warn({ err: error, request: id }, 'cannot see a request through yet');
      }
    }
  }

  /** Whether the wallet's account never used the sequence number of what it signed. */
  async #unused(open: OpenSigningRequest): Promise<boolean> {
    const signed = TransactionBuilder.fromXDR(
      open.entry!,
      this.#o.networkPassphrase,
    ) as Transaction;
    const { entries } = await this.#o.rpc.getLedgerEntries([
      xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({
          accountId: Keypair.fromPublicKey(open.account.address!).xdrAccountId(),
        }),
      ),
    ]);
    const data = entries[0]?.data;
    if (data?.type !== 'account') return false;
    return BigInt(data.account.seqNum.toString()) < BigInt(signed.sequence);
  }
}

/** The call that an entry authorizes, to be made as it was signed. */
function invocation(entry: xdr.SorobanAuthorizationEntry): xdr.HostFunction {
  const fn = entry.rootInvocation.function;
  if (fn.type !== 'sorobanAuthorizedFunctionTypeContractFn') throw new Error('not a contract call');
  return xdr.HostFunction.hostFunctionTypeInvokeContract(fn.contractFn);
}

function checked<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new LedgerError('signature_invalid', capitalised(message));
  }
}

function cannotPay(error: unknown): LedgerError {
  if (error instanceof LedgerError) return error;
  const detail =
    error instanceof SimulationError
      ? error.message
      : error instanceof PasskeyError || error instanceof Error
        ? error.message
        : String(error);
  return new LedgerError('invalid_request', `The network would refuse this: ${detail}`);
}

const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** An amount in its asset's units, for people. */
export function units(amount: bigint, decimals: number): string {
  const scale = 10n ** BigInt(decimals);
  const whole = amount / scale;
  const fraction = (amount % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}
