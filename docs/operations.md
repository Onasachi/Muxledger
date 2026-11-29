# Operations

## Watch

Metrics are at `/metrics` on `METRICS_PORT`, prefixed `muxledger_`. Alert on:

| When                                                         | It means                                                      |
| ------------------------------------------------------------ | ------------------------------------------------------------- |
| `withdrawals_paused` is 1                                    | The breaker tripped, or somebody paused. Nothing is paid out. |
| `reconciliation_difference` is not 0                         | Books and chain disagree                                      |
| `time() - reconciliation_timestamp_seconds` above 15 minutes | Nobody is checking                                            |
| `ingest_lag_ledgers` above 60 for 5 minutes                  | Deposits are late, and payouts cannot be confirmed            |
| `withdrawal_oldest_open_seconds` above 1800                  | Payouts are stuck                                             |
| `outbox_failed` grows                                        | A business stopped hearing from you                           |
| `outbox_pending` above 1000 for 10 minutes                   | The same, earlier                                             |
| `suspense_open` grows                                        | Customers are waiting for somebody to assign their deposits   |

`GET /v1/status` shows most of it per tenant, and so does the dashboard. Also alert, from somewhere
that does not depend on MuxLedger, on transfers out of the pooled account.

Keep an eye on the XLM of the fee accounts, and on RPC errors (`ingest_errors_total`).

## Every week

```sh
muxledger verify               # re-derives every balance from its entries
muxledger doctor               # network, keys, limits, lag, how long contracts live
```

## Every quarter

```sh
muxledger account extend C...  # contracts that are archived come back when used, but cost more
```

## Runbooks

### Books and chain disagree

`reconciliation.mismatch`. Payouts are paused. Do not resume because it "looks fine".

1. `GET /v1/reconciliation`: which asset, how much, in which direction, since which ledger.
2. `muxledger verify`. If it reports anything, the ledger contradicts itself: somebody wrote to
   the database, or it was restored. Stop here and find out.
3. **The chain has less than the books.** Something left that was not ingested.
   **The chain has more.** Something arrived that was not ingested.
   Either way, compare the pool's transfers on an explorer with the entries around the last
   ledger that reconciled.
4. If an event is missing, the RPC did not serve it. Point `STELLAR_RPC_URL` at another provider and
   read again:

   ```sh
   muxledger rewind Acme --to-ledger <last ledger that reconciled> --reason "INC-12"
   ```

   What was booked before is recognised; what was missed is booked; payouts that were frozen
   settle.
5. `muxledger reconcile Acme`. When it says ok: `muxledger withdrawals resume Acme`.

### Money left that we did not send

`outflow.unexpected`. Payouts are paused.

| `kind`             |                                                      |
| ------------------ | ---------------------------------------------------- |
| `clawback`         | The issuer took it back. Talk to them.               |
| `transfer`, `burn` | An admin moved it, or **the operator key is stolen** |

If no admin did it, assume the key. The attacker can spend up to the rolling limit, again and again as
it frees up, so be quick. **Any one guardian** can stop everything but the admins:

```sh
muxledger account freeze C... --key-env MY_GUARDIAN_KEY
```

Then, with the admins and in their own time, take the key out of every rule. Entries that were signed
while it was exposed stay valid for up to half a year, so a frozen account is not a finished incident:

```sh
muxledger admin build remove-rule --account C... --rule 1 > stop.json   # one per payout rule
muxledger admin sign stop.json --key-env ADMIN_1                         # m admins
muxledger admin submit stop.json
```

Make a new key, add the tokens again with `admin build add-token`, and `admin build unfreeze`. The
shortfall sits in suspense as a negative balance until you decide who bears it:

```sh
muxledger adjust Acme --asset USDC --from fees --to suspense --amount 5000000 --reason "INC-13"
```

### A payout is stuck

`GET /v1/withdrawals/:id`, then the withdrawals service's log, which names it.

| Status      | Log                                              |                                                                                                      |
| ----------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `pending`   | `no payout rule for this token and operator key` | The account's rules and the operator key do not fit. `doctor` says how.                              |
| `pending`   | `the pool holds less than the books say`         | Treat as a mismatch                                                                                  |
| `pending`   | nothing                                          | Paused, or the service does not run                                                                  |
| `pending`   | `ingestion is behind; not signing payouts`       | See below; payouts continue when it has caught up                                                    |
| `pending`   | nothing, and no mismatch                         | Waiting for proof that the books match the chain. Is the reconciler running?                         |
| `submitted` | `payout not accepted`                            | Submitter trouble: fee account empty, Relayer down or at capacity. Repeats by itself.                |
| `submitted` | `waiting for the books to match the chain`       | Expired, and reconciliation has not succeeded since. Is the reconciler running? Is there a mismatch? |

A `pending` payout can be cancelled: `muxledger withdrawal fail Acme <id> --reason "..."`. A
`submitted` one cannot, because its signature is out. Wait until it expires.

**Never pay a `submitted` payout some other way.** It can still happen.

### Ingestion stopped

| Error                            |                                                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `cannot decode event`            | A listed token emitted something unexpected. Deliberately not skipped. Read the event, then report it or fix the decoder. |
| cursor has left the RPC's window | Down for longer than the RPC keeps events. Set `BACKFILL_RPC_URL` and restart.                                            |
| HTTP errors                      | The RPC. Deposits are late, not lost.                                                                                     |

### A customer says their deposit is missing

Ask for the transaction hash. Look at:

1. Suspense in the dashboard: no ID, unknown ID, disabled customer, disabled asset.
2. Tokens not listed: they sent something you do not take. The pool has it. Admins can send it
   back with `admin build transfer`.
3. The transaction itself: did it succeed, and was the destination the pool?

Assign from suspense only with evidence that the sender is the customer. The hash is public;
knowing it proves nothing. Ask for something only the sender can do, such as another small
payment from the same account.

### A customer sent to somebody else's address

Deposits are final. If that customer agrees, `POST /v1/transfers`.

### Webhooks fail

The dashboard shows the last error. After 24 hours an event is given up on; fix the endpoint and
redeliver from there. Rotate a secret that leaked:

```sh
muxledger webhook rotate Acme
```

Both secrets sign for 24 hours.

### The operator key has to be rotated

New key in KMS or Vault. Then, with the admins: `admin build add-signer`, sign, submit; `tenant
update --operator-key` ; `admin build remove-signer`, sign, submit; `doctor`. Between the first and
the last step a rule has two signers and _both_ would have to sign, so payouts wait. Pause first to
make it quiet. Rotating by replacing the rule (`remove-rule`, `add-token`) is just as good.

### An admin key is lost

`admin build remove-signer --rule 0` and `add-signer --rule 0`, signed by the threshold of the
others. The contract refuses to leave fewer admins than the threshold, whoever asks and in whatever
order. If more are lost than the
threshold allows, **nobody can ever change anything again**, and only payouts within the limits
remain possible. This is why 2 of 3 and not 2 of 2.

### The database was restored

A backup knows nothing of what happened after it. The chain does.

1. Start nothing but Postgres. Pause: `muxledger withdrawals pause Acme --reason restore`.
2. Start everything except `withdrawals`. The ingestor reads on from the restored cursor; events that
   were booked before are recognised.
3. Payouts signed after the backup are unknown to it. Their outflows appear as unexpected, and
   debit suspense. **Payouts that the backup has as pending may be among them.** Match them by
   destination and amount. For each one that was paid, cancel the pending payout and charge its
   customer:

   ```sh
   muxledger withdrawal fail Acme <withdrawal-id> --reason "paid before the restore, tx ab12"
   muxledger adjust Acme --asset USDC --from <customer-id> --to suspense --amount N --reason "tx ab12"
   ```
4. Deposits and assignments since the backup come back by themselves, except for manual
   assignments, transfers and adjustments: those exist nowhere else. Ask the business for theirs;
   repeating them with the same idempotency keys is safe.
5. Wait until everything signed has expired (`WITHDRAWAL_AUTH_TTL_LEDGERS` after the last signature).
   `verify`, `reconcile`, resume.

If somebody skips all this and starts everything at once, nothing is signed until ingestion has
caught up, and by then the first unexpected outflow has tripped the breaker (unless the tenant turned
`pause-on-alert` off). That is a safety net, and it has a hole: a backup or replica that is only
seconds old. Synchronous replication makes all of this unnecessary. It is worth it.

## Corrections

Entries are never changed. A correction is a new one:

```sh
muxledger adjust <tenant> --asset USDC --from <customer-id|suspense|fees> \
                          --to <customer-id|suspense|fees> --amount N --reason "why"
```

It moves money inside the books only. It cannot create any, cannot overdraw a customer or fees, and
cannot take from suspense what belongs to a deposit waiting there. It is recorded in `audit_log`,
with who did it. There is no API for it, on purpose.

## Listing another asset

1. Limits first: `admin build add-token`, sign, submit.
2. `muxledger asset add`. Ingestion goes back to the ledger at which the balance was read.
3. `doctor`.

Only Stellar assets. `asset disable` stops payouts and transfers of it; deposits go to suspense,
because the money arrives either way.

## Growth

Ledger entries, chain events, idempotency keys and the audit log are kept for good. Webhooks and
reconciliations are kept too; old rows of those two can be deleted if they ever matter:

```sql
DELETE FROM outbox WHERE delivered_at < now() - interval '1 year';
DELETE FROM reconciliations WHERE created_at < now() - interval '1 year';
```

Idempotency keys must stay: deleting one lets an old request run again.
