import { createHash, randomBytes } from 'node:crypto';
import {
  addPasskey,
  askForDeviceAfterSetUp,
  confirmDevice,
  confirmPayment,
  type Database,
  declinePayment,
  expireSigningRequests,
  failSigningRequest,
  LedgerError,
  type OpenSigningRequest,
  openSigningRequest,
  passkeysOf,
  pgConstraint,
  prepareSigningRequest,
  reopenSigningRequest,
  resubmittedSigningRequest,
  type SigningRequestStatus,
  setUpAccount,
  submitSigningRequest,
  submittedSigningRequests,
} from '@muxledger/core';
import {
  ADMIN_RULE_ID,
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
  PasskeyError,
  type PasskeyPage,
  parseSimulation,
  passkeyAuthorization,
  passkeyKeyData,
  prepareWalletTransaction,
  type RpcClient,
  readContextRules,
  readNonce,
  type SharedContracts,
  SimulationError,
  sendAndWait,
  sendSponsored,
  signatureBytes,
  simulateRead,
  simulationTransaction,
  transferCall,
  verifySignedMessage,
} from '@muxledger/stellar';
import {
  Address,
  Keypair,
  Operation,
  StrKey,
  scValToNative,
  type Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import type { FastifyBaseLogger } from 'fastify';

/** What the signing page shows of a request. */
export interface RequestView {
  kind: 'set_up' | 'payment' | 'add_device';
  status: SigningRequestStatus;
  business: string;
  expires_at: string;
  return_url: string | null;
  account: {
    kind: 'passkey' | 'wallet' | null;
    address: string | null;
    /** Passkeys that sign for it. */
    devices: number;
  };
  payment: {
    asset: { code: string; issuer: string | null; decimals: number };
    amount: string;
    destination: string;
    /** What the account holds of it, if that could be read. */
    balance: string | null;
  } | null;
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

/** What the customer signs, and with what. */
export type ApprovalOptions =
  | { method: 'passkey'; challenge: string; rp_id: string; allow: string[] }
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
  /** Pays for accounts and sends what customers approved. It has no say over any account. */
  sponsor: Keypair;
  wasm: ContractArtifacts;
  page: PasskeyPage;
  logger: FastifyBaseLogger;
}

/** How long what a customer signs can be used: about ten minutes. */
const APPROVAL_LEDGERS = 120;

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
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: DeskOptions) {
    this.#o = options;
  }

  /** One thing at a time with the sponsor's key, which has one sequence number. */
  #inTurn<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  get #ctx() {
    const { rpc, networkPassphrase, sponsor } = this.#o;
    return { rpc, networkPassphrase, source: sponsor };
  }

  /** The verifier and policy that accounts use. (Never call this from within `#inTurn`.) */
  contracts(): Promise<SharedContracts> {
    this.#shared ??= this.#inTurn(() => deploySharedContracts(this.#ctx, this.#o.wasm)).catch(
      (error: unknown) => {
        this.#shared = null;
        throw error;
      },
    );
    return this.#shared;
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
    let balance: string | null = null;
    if (asset && account.address && open.status === 'waiting') {
      balance = await this.#balance(asset.contract, account.address).catch(() => null);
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
        devices: open.passkeys.filter((p) => p.signerSince !== null).length,
      },
      payment:
        asset && open.amount !== null && open.destination !== null
          ? {
              asset: { code: asset.code, issuer: asset.issuer, decimals: asset.decimals },
              amount: open.amount.toString(),
              destination: open.destination,
              balance,
            }
          : null,
      tx_hash: open.txHash,
      error: open.error,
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
    const deployed = await this.#inTurn(() =>
      deployOwnedAccount(this.#ctx, this.#o.wasm, shared, {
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

  async #preparePasskey(open: OpenSigningRequest, adding: string | null): Promise<ApprovalOptions> {
    const address = open.account.address!;
    let call: ContractCall;
    if (open.kind === 'payment') {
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
    const expirationLedger = (await this.#o.rpc.getLatestLedger()) + APPROVAL_LEDGERS;
    const { entry, challenge } = passkeyAuthorization({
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
    });
    if (!prepared) throw closed();
    return {
      method: 'passkey',
      challenge: b64(challenge),
      rp_id: this.#o.page.domain,
      allow: open.passkeys.filter((p) => p.signerSince !== null).map((p) => b64(p.credentialId)),
    };
  }

  async #prepareWallet(open: OpenSigningRequest): Promise<ApprovalOptions> {
    const address = open.account.address!;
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
      }));
    } catch (error) {
      throw cannotPay(error);
    }
    const prepared = await prepareSigningRequest(this.#o.db, open.id, {
      challenge: transaction.hash(),
      entry: transaction.toXDR(),
      expirationLedger,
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
    const submitted = await submitSigningRequest(this.#o.db, open.id, {
      entry: signed.toXDR('base64'),
      // (A backup device keeps the passkey that it adds.)
      ...(open.kind === 'payment' && { passkeyId: approver.id }),
    });
    if (submitted) await this.#send(open.id);
    return this.view(token);
  }

  /** Sends what was submitted, and records the outcome if the network says what it is. */
  async #send(id: string): Promise<void> {
    const open = await reopenSigningRequest(this.#o.db, id);
    if (open?.status !== 'submitted' || !open.entry) return;
    const { rpc, networkPassphrase, sponsor, db } = this.#o;
    const onSigned = (hash: string) => resubmittedSigningRequest(db, id, hash);
    let sent: string | null = null;
    try {
      const result = await this.#inTurn(() => {
        if (open.account.kind === 'wallet') {
          const transaction = TransactionBuilder.fromXDR(
            open.entry!,
            networkPassphrase,
          ) as Transaction;
          return sendSponsored({ rpc, networkPassphrase, sponsor, transaction, onSigned });
        }
        const entry = xdr.SorobanAuthorizationEntry.fromXDR(open.entry!, 'base64');
        return sendAndWait({
          rpc,
          networkPassphrase,
          source: sponsor,
          operation: Operation.invokeHostFunction({ func: invocation(entry), auth: [entry] }),
          onSigned: async (hash) => {
            sent = hash;
            await onSigned(hash);
          },
        });
      });
      sent = result.hash;
      await this.#confirm((await reopenSigningRequest(db, id))!, result.hash);
    } catch (error) {
      this.#o.logger.warn({ err: error, request: id }, 'sent, not seen through yet');
      const hash = sent ?? (await reopenSigningRequest(db, id))?.txHash ?? null;
      if (hash) await this.#settleByHash(id, hash).catch(() => {});
    }
  }

  async #confirm(open: OpenSigningRequest, txHash: string): Promise<void> {
    await this.#o.db.tx((tx) =>
      open.kind === 'add_device'
        ? confirmDevice(tx, open, txHash)
        : confirmPayment(tx, open, txHash),
    );
  }

  /** What the network says of a transaction, if it says something. True if that settled it. */
  async #settleByHash(id: string, txHash: string): Promise<boolean> {
    const result = await this.#o.rpc.getTransaction(txHash);
    const open = await reopenSigningRequest(this.#o.db, id);
    if (open?.status !== 'submitted') return true;
    if (result.status === 'SUCCESS') {
      await this.#confirm(open, txHash);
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
    await this.#o.db.tx((tx) => declinePayment(tx, open));
    return this.view(token);
  }

  /** Right after the account was made: a link to add a backup device, on this page. */
  async askForBackup(token: string): Promise<{ token: string }> {
    return { token: await askForDeviceAfterSetUp(this.#o.db, await this.#open(token)) };
  }

  // ------------------------------------------------------------ seeing things through

  /**
   * Writes down what expired, and sees through what was submitted and not settled: whether it
   * landed, the chain says; what can still land is sent again, and lands once at most.
   */
  async tidy(): Promise<void> {
    const { db, rpc, logger } = this.#o;
    await expireSigningRequests(db);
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
