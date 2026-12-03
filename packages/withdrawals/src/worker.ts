import {
  type Attempt,
  addressOf,
  attemptFate,
  beginAttempt,
  closeDeadAttempt,
  countAttempts,
  type Database,
  extendLease,
  FAR_BEHIND,
  failWithdrawal,
  fittingOutflow,
  getCursor,
  getTenant,
  getWithdrawal,
  isBacked,
  lastAttempt,
  leaseWithdrawals,
  liveAttempt,
  MAX_APART,
  NEVER_ARRIVED,
  nothingToNotice,
  noticeGap,
  type PooledTenant,
  pooled,
  raiseAlert,
  recordOutcome,
  recordSigned,
  releaseWithdrawal,
  requestReconciliation,
  sendingStopped,
  spentElsewhere,
  type Withdrawal,
} from '@muxledger/core';
import {
  Alarm,
  type ContextRule,
  checkDestination,
  checkPayout,
  type Ed25519Signer,
  hostFunction,
  type PayoutRefusal,
  type RpcClient,
  readContextRules,
  readNonce,
  readPayoutStatus,
  readTokenBalance,
  SimulationError,
  type SubmitOutcome,
  type Submitter,
  signAuthEntry,
  simulateCall,
  transferCall,
  unsignedAuthEntry,
} from '@muxledger/stellar';
import { xdr } from '@stellar/stellar-sdk';

export interface Logger {
  info(data: object, message: string): void;
  warn(data: object, message: string): void;
  error(data: object, message: string): void;
}

export interface WithdrawalWorkerOptions {
  db: Database;
  rpc: RpcClient;
  /** Where the chain is asked whether a payout happened. Ideally another provider's. */
  proofRpc?: RpcClient;
  networkPassphrase: string;
  submitter: Submitter;
  /** The operator key of a tenant. */
  signerFor(tenant: PooledTenant): Promise<Ed25519Signer>;
  logger: Logger;
  /**
   * Ledgers a signature stays valid. This is how long a payout that fails on-chain
   * keeps its hold, because until then anyone who saw the signature can still land it.
   */
  authTtlLedgers?: number;
  /**
   * Signatures per withdrawal before giving up. Each one only after the last is dead, and
   * not counting those the submitter never took.
   */
  maxAttempts?: number;
  pollMs?: number;
  /** Withdrawals in hand at once. Defaults to what the submitter can take. */
  concurrency?: number;
  onOutcome?: (outcome: string) => void;
}

/** A payout rule of the pooled account that the operator key satisfies. */
interface PayoutRule {
  id: number;
  verifier: string;
  policies: string[];
}

/**
 * Nothing is signed while more ledgers than this have closed unseen. What happened in them
 * may speak against paying: a stolen key, or, after a restore from a backup, the very
 * payout that is about to be made.
 */
const MAX_UNSEEN_LEDGERS = FAR_BEHIND;
/** Resubmitting closer to expiry than this is pointless. */
const MIN_REMAINING_LEDGERS = 3;
const RESUBMIT_AFTER_MS = 20_000;
/** How long a withdrawal waits after its worker died. Renewed while a worker is alive. */
const LEASE_SECONDS = 30;
const RULES_TTL_MS = 30_000;
/** How often the database is asked whether it is the one that it was. */
const NOTICE_MS = 5_000;
/** Seconds until a payout is looked at again that somebody has to do something about. */
const STOPPED_FOR = 300;

/**
 * Drives withdrawals to their end.
 *
 * The rule everything here follows: once a signature exists, only the chain decides.
 * A withdrawal is confirmed when its outflow is seen (by the ingestor, not here). It is
 * signed again, or fails, only once its signature has expired, every ledger it was valid
 * in has been ingested, and the books match the chain at that point. Submission
 * results, transaction hashes and RPC answers are hints that decide when to try again,
 * never whether money moved.
 */
export class WithdrawalWorker {
  readonly #o: WithdrawalWorkerOptions;
  readonly #ttl: number;
  readonly #maxAttempts: number;
  readonly #concurrency: number;
  readonly #rules = new Map<string, { at: number; rules: ContextRule[] }>();
  #noticed = 0;
  #noticing: Promise<void> | null = null;

  constructor(options: WithdrawalWorkerOptions) {
    this.#o = options;
    this.#ttl = options.authTtlLedgers ?? 60;
    this.#maxAttempts = options.maxAttempts ?? 3;
    this.#concurrency = options.concurrency ?? options.submitter.concurrency;
  }

  /** Keeps up to `concurrency` withdrawals in hand until aborted. */
  async run(signal: AbortSignal): Promise<void> {
    const alarm = new Alarm();
    this.#o.db.listen('muxledger_withdrawals', () => alarm.ring(), signal);
    const running = new Set<Promise<void>>();
    while (!signal.aborted) {
      void this.#notice(signal);
      const free = this.#concurrency - running.size;
      const leased = free > 0 ? await this.#lease(free) : [];
      for (const withdrawal of leased) {
        // One slow submission must not hold up the others.
        const task = this.#guarded(withdrawal, signal).finally(() => {
          running.delete(task);
          alarm.ring();
        });
        running.add(task);
      }
      if (leased.length === 0) await alarm.wait(this.#o.pollMs ?? 1_000, signal);
    }
    await Promise.all(running);
    await this.#noticing;
  }

  /** Handles what is due and waits for it. Returns how many withdrawals were looked at. */
  async processOnce(signal?: AbortSignal): Promise<number> {
    const noticing = this.#notice(signal);
    const leased = await this.#lease(this.#concurrency);
    await Promise.all(leased.map((withdrawal) => this.#guarded(withdrawal, signal)));
    await noticing;
    return leased.length;
  }

  /** Now and then. Nobody who has something to do waits for that: an RPC may not answer. */
  #notice(signal?: AbortSignal): Promise<void> {
    if (!this.#noticing && Date.now() - this.#noticed >= NOTICE_MS) {
      this.#noticed = Date.now();
      this.#noticing = this.#lookAround(signal)
        .catch((error: unknown) => {
          if (signal?.aborted) return;
          this.#o.logger.error({ err: error }, 'cannot notice how far the chain is');
        })
        .finally(() => {
          this.#noticing = null;
        });
    }
    return this.#noticing ?? Promise.resolve();
  }

  /**
   * A database that was restored, or has taken over, is noticed soon, and one that was not kept up
   * to date. What it has forgotten was signed before that.
   */
  async #lookAround(signal?: AbortSignal): Promise<void> {
    const { db, rpc, proofRpc = rpc, logger } = this.#o;
    if (await nothingToNotice(db)) return;
    const [latest, ledger] = await Promise.all([
      rpc.getLatestLedger(signal),
      proofRpc.getLatestLedger(signal),
    ]);
    const noticed = await noticeGap(db, Math.max(ledger, Math.min(latest, ledger + MAX_APART)));
    if (noticed.replaced) {
      logger.error({ ledger }, 'this database was restored, or has taken over from another');
    } else if (noticed.interrupted) {
      logger.warn({ ledger }, 'nobody was reading the chain for a while, and that goes on now');
    }
  }

  async #lease(limit: number): Promise<Withdrawal[]> {
    try {
      return await leaseWithdrawals(this.#o.db, { limit, leaseSeconds: LEASE_SECONDS });
    } catch (error) {
      this.#o.logger.error({ err: error }, 'cannot lease withdrawals');
      return [];
    }
  }

  async #guarded(withdrawal: Withdrawal, signal?: AbortSignal): Promise<void> {
    const heartbeat = setInterval(
      () => extendLease(this.#o.db, withdrawal.id, LEASE_SECONDS).catch(() => {}),
      (LEASE_SECONDS * 1_000) / 3,
    );
    try {
      await this.#handle(withdrawal, signal);
    } catch (error) {
      // Nothing is known to be wrong with the withdrawal: try again later, or leave it to
      // whoever runs next if this process is stopping.
      const stopping = signal?.aborted ?? false;
      if (!stopping) {
        this.#o.logger.error({ err: error, withdrawal: withdrawal.id }, 'withdrawal deferred');
      }
      await releaseWithdrawal(this.#o.db, withdrawal.id, stopping ? 0 : 15).catch(() => {});
    } finally {
      clearInterval(heartbeat);
    }
  }

  #handle(withdrawal: Withdrawal, signal?: AbortSignal): Promise<void> {
    return withdrawal.status === 'pending'
      ? this.#start(withdrawal, signal)
      : this.#follow(withdrawal, signal);
  }

  // -------------------------------------------------------------- new payouts

  async #start(withdrawal: Withdrawal, signal?: AbortSignal): Promise<void> {
    const { db, logger, rpc, proofRpc = rpc } = this.#o;
    const tenant = pooled(await getTenant(db, withdrawal.tenantId));
    const stopped = await sendingStopped(db, withdrawal.id);
    if (stopped) {
      return releaseWithdrawal(db, withdrawal.id, stopped === NEVER_ARRIVED ? STOPPED_FOR : 5);
    }

    // Whoever serves the events does not decide alone how far the chain is.
    const latestLedger = await rpc.getLatestLedger(signal);
    const otherLedger = proofRpc === rpc ? latestLedger : await proofRpc.getLatestLedger(signal);
    const tip = Math.max(latestLedger, otherLedger);
    const { ledgerSeq } = await getCursor(db, tenant.id, 'main');
    if (tip - ledgerSeq > MAX_UNSEEN_LEDGERS) {
      const log = { tenant: tenant.id, unseen: tip - ledgerSeq };
      logger.warn(log, 'ingestion is behind; not signing payouts');
      return releaseWithdrawal(db, withdrawal.id, 5);
    }
    if (ledgerSeq - latestLedger > MAX_UNSEEN_LEDGERS) {
      const log = { tenant: tenant.id, behind: ledgerSeq - latestLedger };
      logger.warn(log, 'the RPC is behind; not signing payouts');
      return releaseWithdrawal(db, withdrawal.id, 5);
    }

    const elsewhere = await spentElsewhere(db, withdrawal);
    if (typeof elsewhere === 'object' && 'fits' in elsewhere) {
      logger.error(
        { withdrawal: withdrawal.id, event: elsewhere.fits },
        'this payout was made, and is booked as something else; see event settle',
      );
      return releaseWithdrawal(db, withdrawal.id, 60);
    }
    if (elsewhere === 'unproven') {
      await requestReconciliation(db, tenant.id);
      return releaseWithdrawal(db, withdrawal.id, 15);
    }
    if (elsewhere !== 'no') {
      const message = `a payout with this key was already made in ${elsewhere.tx_hash}`;
      return this.#fail(withdrawal, 'already_paid', message, 'spent_elsewhere');
    }
    const attempts = await countAttempts(db, withdrawal.id);
    if (attempts >= this.#maxAttempts) {
      const { code, message } = await this.#verdict(withdrawal, attempts);
      return this.#fail(withdrawal, code, message);
    }

    if (!(await isBacked(db, withdrawal, tip))) {
      await requestReconciliation(db, tenant.id, withdrawal.assetId);
      return releaseWithdrawal(db, withdrawal.id, unprovenFor(withdrawal));
    }

    // What is signed is where it goes. What is recognised is this.
    if (addressOf(withdrawal.destination)?.base !== withdrawal.destinationBase) {
      logger.error({ withdrawal: withdrawal.id }, 'the destination is not what it says it is');
      return releaseWithdrawal(db, withdrawal.id, 300);
    }

    const signer = await this.#o.signerFor(tenant);
    const rules = await this.#payoutRules(
      tenant,
      withdrawal.token,
      await signer.publicKey(),
      latestLedger,
    );
    if (rules.length === 0) {
      // A configuration problem, not the customer's: wait for an admin.
      logger.error(
        { tenant: tenant.id, token: withdrawal.token },
        'the pooled account has no payout rule for this token and operator key',
      );
      return releaseWithdrawal(db, withdrawal.id, 60);
    }

    const permission = await this.#permission(tenant, rules, withdrawal);
    if ('code' in permission) return this.#fail(withdrawal, permission.code, permission.message);
    const { rule } = permission;
    const refusal = await this.#preflight(tenant, withdrawal);
    if (refusal === 'defer') return releaseWithdrawal(db, withdrawal.id, 60);
    if (refusal) return this.#fail(withdrawal, refusal.code, refusal.message);

    const call = transferCall({
      token: withdrawal.token,
      from: tenant.account,
      to: withdrawal.destination,
      amount: withdrawal.amount,
    });
    // However far one of them says that the chain is.
    const expirationLedger = Math.min(latestLedger, otherLedger + MAX_APART) + this.#ttl;
    const entry = await signAuthEntry({
      // The nonce belongs to the payout, so the chain lets only one of its signatures pass.
      entry: unsignedAuthEntry({
        account: tenant.account,
        call,
        nonce: withdrawal.nonce,
        expirationLedger,
      }),
      contextRuleId: rule.id,
      verifier: rule.verifier,
      signer,
      networkPassphrase: this.#o.networkPassphrase,
    });

    // Committed before anyone sees the signature. If this process dies on the next
    // line, the attempt is found, resubmitted or outlived.
    const attempt = await db.tx((tx) =>
      beginAttempt(tx, {
        withdrawal,
        tip,
        signedLedger: Math.min(latestLedger, ledgerSeq),
        expirationLedger,
        func: hostFunction(call).toXdr('base64'),
        auth: entry.toXdr('base64'),
      }),
    );
    if (!attempt) return releaseWithdrawal(db, withdrawal.id, 5);
    await this.#submit(withdrawal, attempt, signal);
  }

  /**
   * The first rule whose limits allow this payout. An account can have several for one
   * token: small payouts to anyone, say, and large ones to the treasury only.
   */
  async #permission(
    tenant: PooledTenant,
    rules: PayoutRule[],
    withdrawal: Withdrawal,
  ): Promise<{ rule: PayoutRule } | { code: string; message: string }> {
    const refusals: PayoutRefusal[] = [];
    for (const rule of rules) {
      const refused = await this.#refusedBy(tenant, rule, withdrawal);
      if (!refused) return { rule };
      refusals.push(refused);
    }
    // A rule that is meant for other destinations has the least to say about this payout.
    return describeRefusal(
      refusals.find((r) => r.code !== 'destination_not_allowed') ?? refusals[0]!,
    );
  }

  async #refusedBy(
    tenant: PooledTenant,
    rule: PayoutRule,
    withdrawal: Withdrawal,
  ): Promise<PayoutRefusal | null> {
    const { rpc, networkPassphrase } = this.#o;
    for (const policy of rule.policies) {
      const status = await readPayoutStatus(rpc, networkPassphrase, {
        policy,
        account: tenant.account,
        ruleId: rule.id,
      }).catch((error: unknown) => {
        // A policy of another kind has no `status`; the chain enforces it regardless.
        if (error instanceof SimulationError) return null;
        throw error;
      });
      const refused =
        status &&
        checkPayout(status, {
          amount: withdrawal.amount,
          destinationBase: withdrawal.destinationBase,
        });
      if (refused) return refused;
    }
    return null;
  }

  /** Everything else that can be checked without giving out a signature. */
  async #preflight(
    tenant: PooledTenant,
    withdrawal: Withdrawal,
  ): Promise<{ code: string; message: string } | 'defer' | null> {
    const { rpc, networkPassphrase } = this.#o;
    switch (await checkDestination(rpc, withdrawal.destination, networkPassphrase)) {
      case 'contract_not_found':
        return {
          code: 'destination_not_found',
          message: 'no contract lives at the destination on this network',
        };
      case 'memo_required':
        return {
          code: 'destination_requires_memo',
          message: 'the destination account requires a memo (SEP-29); use its M... address',
        };
    }

    try {
      await simulateCall(
        rpc,
        networkPassphrase,
        transferCall({
          token: withdrawal.token,
          from: tenant.account,
          to: withdrawal.destination,
          amount: withdrawal.amount,
        }),
      );
      return null;
    } catch (error) {
      if (!(error instanceof SimulationError)) throw error;
      return this.#explain(tenant, withdrawal, error);
    }
  }

  /** Translates Stellar Asset Contract errors. */
  async #explain(
    tenant: PooledTenant,
    withdrawal: Withdrawal,
    error: SimulationError,
  ): Promise<{ code: string; message: string } | 'defer'> {
    const fail = (code: string, message: string) => ({ code, message });
    switch (error.contractError) {
      case 6:
        return fail('destination_not_found', 'the destination account does not exist');
      case 11:
        return fail('not_authorized', 'the issuer has not authorized one side of this payment');
      case 13:
        return fail('destination_no_trustline', 'the destination does not hold this asset');
      case 10: {
        // Either side can be the problem, and only one of them is the customer's.
        const { amount } = await readTokenBalance(
          this.#o.rpc,
          withdrawal.token,
          tenant.account,
          this.#o.networkPassphrase,
        );
        if (amount >= withdrawal.amount) {
          return fail('destination_limit', 'the destination cannot hold this amount');
        }
        this.#o.logger.error(
          { tenant: tenant.id, token: withdrawal.token, pool: amount.toString() },
          'the pool holds less than the books say; withdrawal deferred',
        );
        return 'defer';
      }
      case 12:
        return fail('destination_limit', 'the destination cannot hold this amount');
      default:
        // An answer of the token contract is final. Anything else, from a node that is
        // behind or overloaded, says nothing about this payout.
        if (error.contractError !== null) return fail('simulation_failed', error.message);
        this.#o.logger.error(
          { tenant: tenant.id, withdrawal: withdrawal.id, err: error },
          'cannot simulate the payout; withdrawal deferred',
        );
        return 'defer';
    }
  }

  async #submit(withdrawal: Withdrawal, attempt: Attempt, signal?: AbortSignal): Promise<void> {
    const { db, submitter, logger } = this.#o;
    const outcome = await submitter.submit(
      xdr.HostFunction.fromXdr(attempt.func, 'base64'),
      xdr.SorobanAuthorizationEntry.fromXdr(attempt.auth, 'base64'),
      {
        onSigned: (txHash) => recordSigned(db, attempt.id, txHash),
        ...(signal && { signal }),
      },
    );
    this.#o.onOutcome?.(outcome.status);
    await recordOutcome(db, attempt.id, {
      outcome: outcome.status,
      error: 'reason' in outcome ? outcome.reason : null,
      txHash: 'txHash' in outcome ? outcome.txHash : null,
      reference: 'reference' in outcome ? outcome.reference : null,
    });
    const log = { withdrawal: withdrawal.id, attempt: attempt.id, outcome };
    if (outcome.status === 'accepted') logger.info(log, 'payout submitted');
    else logger.warn(log, 'payout not accepted');
    await releaseWithdrawal(db, withdrawal.id, nextLook(outcome));
  }

  // -------------------------------------------------------------- payouts under way

  async #follow(withdrawal: Withdrawal, signal?: AbortSignal): Promise<void> {
    const { db, rpc } = this.#o;
    const attempt = await liveAttempt(db, withdrawal.id);
    // Settled since it was leased.
    if (!attempt) return releaseWithdrawal(db, withdrawal.id, 1);

    const fate = await attemptFate(db, withdrawal, attempt);
    if (fate === 'unproven') {
      this.#o.logger.warn(
        { withdrawal: withdrawal.id, attempt: attempt.id },
        'signature expired without being seen; waiting for the books to match the chain',
      );
      await requestReconciliation(db, withdrawal.tenantId, withdrawal.assetId);
      return releaseWithdrawal(db, withdrawal.id, 5);
    }
    if (fate === 'dead') {
      const ledger = await this.#askTheChain(withdrawal, attempt);
      if (ledger === 'wait') return releaseWithdrawal(db, withdrawal.id, 30);
      const closed = await db.tx((tx) => closeDeadAttempt(tx, withdrawal, attempt, { ledger }));
      if (!closed) return releaseWithdrawal(db, withdrawal.id, 1);
      this.#o.logger.warn(
        {
          withdrawal: withdrawal.id,
          attempt: attempt.id,
          outcome: attempt.outcome,
          error: attempt.error,
        },
        'signature expired without landing',
      );
      // Back to the start, where everything that can be known beforehand is checked again.
      return releaseWithdrawal(db, withdrawal.id, 0);
    }

    const remaining = attempt.expirationLedger - (await rpc.getLatestLedger(signal));
    const idle = Date.now() - (attempt.submittedAt?.getTime() ?? 0);
    // A refusal is repeated as well: it may come from a node that is behind, and repeating
    // it costs nothing, because what fails in simulation is not sent.
    const worthRepeating =
      remaining > MIN_REMAINING_LEDGERS &&
      (attempt.submissions === 0 || attempt.outcome === 'unavailable' || idle > RESUBMIT_AFTER_MS);
    // Repeating the same signed entry cannot pay twice: its nonce is spent once. But a
    // pause means that nothing more is sent, not even what is signed already.
    if (
      worthRepeating &&
      !(await sendingStopped(db, withdrawal.id)) &&
      !(await this.#failedOnChain(attempt))
    ) {
      return this.#submit(withdrawal, attempt, signal);
    }
    await releaseWithdrawal(db, withdrawal.id, 3);
  }

  /**
   * The last word on a signature that has expired and was not seen: did the chain spend its
   * nonce? Asked through the RPC that balances are read from, so that one RPC that leaves
   * something out cannot make us pay twice.
   *
   * @returns the ledger at which it was not spent
   */
  async #askTheChain(withdrawal: Withdrawal, attempt: Attempt): Promise<number | 'wait'> {
    const { db, logger } = this.#o;
    const tenant = pooled(await getTenant(db, withdrawal.tenantId));
    const { spent, ledger, rememberedFor } = await readNonce(
      this.#o.proofRpc ?? this.#o.rpc,
      tenant.account,
      attempt.nonce,
    );
    const log = { withdrawal: withdrawal.id, attempt: attempt.id, ledger };
    const outflow = await fittingOutflow(db, withdrawal, attempt);
    if (outflow) {
      logger.error(
        { ...log, outflow },
        'money left on terms that fit this payout; a human has to decide',
      );
      return 'wait';
    }
    if (spent) {
      await this.#unreported(tenant, withdrawal, { ledger, txHash: attempt.txHash });
      return 'wait';
    }
    if (ledger < attempt.expirationLedger) return 'wait';
    if (ledger <= rememberedUntil(attempt, rememberedFor)) return ledger;
    // Too late to ask, so nobody knows for sure. Events and balances alone are not enough to
    // promise the money again.
    logger.error(log, 'the chain no longer remembers this nonce; a human has to decide');
    return 'wait';
  }

  /** The chain says that a payout was made, and whoever serves the events did not. */
  async #unreported(
    tenant: PooledTenant,
    withdrawal: Withdrawal,
    { ledger, txHash }: { ledger: number; txHash: string | null },
  ): Promise<void> {
    this.#o.logger.error(
      { withdrawal: withdrawal.id, ledger },
      'this payout was made, but its event was never reported to us',
    );
    if (tenant.withdrawalsPausedAt) return;
    await this.#o.db.tx((tx) =>
      raiseAlert(tx, tenant.id, {
        type: 'outflow.unexpected',
        reason: `payout ${withdrawal.id} was made, but the RPC did not report it`,
        data: {
          kind: 'unreported',
          withdrawal_id: withdrawal.id,
          asset: withdrawal.asset,
          asset_contract: withdrawal.token,
          amount: withdrawal.amount.toString(),
          to: withdrawal.destinationBase,
          tx_hash: txHash ?? '',
          ledger,
          event_id: '',
        },
      }),
    );
  }

  async #failedOnChain(attempt: Attempt): Promise<boolean> {
    if (!attempt.txHash) return false;
    return (await this.#o.rpc.getTransaction(attempt.txHash)).status === 'FAILED';
  }

  /** Why the attempts came to nothing, as far as the last one tells. */
  async #verdict(
    withdrawal: Withdrawal,
    attempts: number,
  ): Promise<{ code: string; message: string }> {
    const last = await lastAttempt(this.#o.db, withdrawal.id);
    if (last?.outcome === 'rejected') {
      return { code: 'rejected', message: last.error ?? 'refused in simulation' };
    }
    if (last && (await this.#failedOnChain(last).catch(() => false))) {
      return { code: 'failed_on_chain', message: `transaction ${last.txHash} failed` };
    }
    return { code: 'not_landed', message: `gave up after ${attempts} expired attempts` };
  }

  // -------------------------------------------------------------- helpers

  /**
   * Gives up on a payout, if it was certainly not made and certainly will not be: this
   * database may have forgotten that it was signed.
   */
  async #fail(
    withdrawal: Withdrawal,
    code: string,
    message: string,
    evidence?: 'spent_elsewhere',
  ): Promise<void> {
    const { db, logger, onOutcome } = this.#o;
    const ledger = evidence ? 0 : await this.#unspentAt(withdrawal);
    if (ledger === null) return releaseWithdrawal(db, withdrawal.id, 15);
    const unmade = evidence ?? { unspentAt: ledger, signatureLedgers: this.#ttl };
    const result = await db.tx((tx) =>
      failWithdrawal(tx, withdrawal.id, { code, message }, unmade),
    );
    const log = { withdrawal: withdrawal.id, code };
    if (result === 'failed') {
      logger.warn(log, `withdrawal failed: ${message}`);
      return onOutcome?.('failed');
    }
    if (result === 'replaced' || result === 'unproven') {
      // (Whoever compares has to notice as well.)
      await requestReconciliation(db, withdrawal.tenantId, withdrawal.assetId);
    } else if (typeof result === 'object') {
      logger.warn(
        { ...log, until: result.until },
        'not giving up on a payout yet: a signature that was forgotten may still be valid',
      );
    }
    await releaseWithdrawal(db, withdrawal.id, 5);
  }

  /** A ledger at which the chain had not seen a payout. */
  async #unspentAt(withdrawal: Withdrawal): Promise<number | null> {
    const { db, rpc, proofRpc = rpc } = this.#o;
    const tenant = pooled(await getTenant(db, withdrawal.tenantId));
    const { spent, ledger } = await readNonce(proofRpc, tenant.account, withdrawal.nonce);
    if (!spent) return ledger;
    // Ingestion has had its chance to see it, if it has got there. Otherwise it will.
    const { ledgerSeq } = await getCursor(db, tenant.id, 'main');
    const now = await getWithdrawal(db, tenant.id, withdrawal.id);
    if (ledgerSeq >= ledger && now.status === 'pending') {
      await this.#unreported(tenant, now, { ledger, txHash: null });
    }
    return null;
  }

  /** The chain is the source of truth for rules; they are only cached briefly. */
  async #payoutRules(
    tenant: PooledTenant,
    token: string,
    operator: Uint8Array,
    latestLedger: number,
  ): Promise<PayoutRule[]> {
    let cached = this.#rules.get(tenant.account);
    if (!cached || Date.now() - cached.at > RULES_TTL_MS) {
      const { rpc, networkPassphrase } = this.#o;
      cached = {
        at: Date.now(),
        rules: await readContextRules(rpc, networkPassphrase, tenant.account),
      };
      this.#rules.set(tenant.account, cached);
    }
    const usable: PayoutRule[] = [];
    for (const rule of cached.rules) {
      if (rule.contract !== token) continue;
      if (rule.validUntil !== null && rule.validUntil < latestLedger + this.#ttl) continue;
      // Every signer of the rule must sign, and there is one operator key.
      const [signer, ...others] = rule.signers;
      if (others.length > 0 || signer?.kind !== 'external') continue;
      if (!Buffer.from(signer.publicKey).equals(Buffer.from(operator))) continue;
      usable.push({
        id: rule.id,
        verifier: signer.verifier,
        policies: rule.policies.map((p) => p.address),
      });
    }
    if (usable.length === 0) this.#rules.delete(tenant.account);
    return usable;
  }
}

/**
 * The last ledger at which a spent nonce is certain to be found: until its signature has
 * expired, and for at least so many ledgers after it was spent.
 */
export function rememberedUntil(
  attempt: Pick<Attempt, 'signedLedger' | 'expirationLedger'>,
  rememberedFor: number,
): number {
  return Math.max(attempt.expirationLedger, attempt.signedLedger + rememberedFor - 1);
}

/** Seconds until a payout that waits for proof asks for it again: less often the older it is. */
export function unprovenFor({ createdAt }: Pick<Withdrawal, 'createdAt'>): number {
  const waited = (Date.now() - createdAt.getTime()) / 1_000;
  return Math.min(15, Math.max(1, Math.round(waited / 20)));
}

function nextLook(outcome: SubmitOutcome): number {
  switch (outcome.status) {
    case 'accepted':
      return 3;
    case 'unavailable':
      return 5;
    default:
      return 10;
  }
}

function describeRefusal(refusal: PayoutRefusal): { code: string; message: string } {
  switch (refusal.code) {
    case 'transfer_limit_exceeded':
      return {
        code: refusal.code,
        message: `above the on-chain per-transfer limit of ${refusal.limit}`,
      };
    case 'window_limit_exceeded':
      return {
        code: refusal.code,
        message: `above what is left of the on-chain rolling limit (${refusal.remaining})`,
      };
    case 'destination_not_allowed':
      return { code: refusal.code, message: 'destination is not on the on-chain allow-list' };
  }
}
