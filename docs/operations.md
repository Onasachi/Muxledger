# Operations

> Most of this page is of pooled accounts, which are retired: their books, payouts and reconciliation. A business
> whose customers hold their own accounts has less to watch: the signing service, its fee account (`fees.low`), and
> the account watch in the ingestor. [Accounts customers hold](self-custody.md) says what they need.

## Watch

Metrics are at `/metrics` on `METRICS_PORT`, prefixed `muxledger_`. Rules for Prometheus are in
`deploy/alerts.yml`. They say:

| When                                                         | It means                                                      |
| ------------------------------------------------------------ | ------------------------------------------------------------- |
| `withdrawals_paused` is 1                                    | The breaker tripped, or somebody paused. Nothing is paid out. |
| `reconciliation_mismatch` is 1                               | Books and chain disagree                                      |
| `time() - reconciliation_timestamp_seconds` above 15 minutes | Nobody is checking                                            |
| `ingest_lag_ledgers` above 60 for 5 minutes                  | Deposits are late, and payouts cannot be confirmed            |
| `chain_tip_age_seconds` above 120                            | The RPC is stuck, and says that it has caught up              |
| `ingest_poll_age_seconds` above 120                          | Nobody is reading the chain                                   |
| `withdrawal_oldest_open_seconds` above 1800                  | Payouts are stuck                                             |
| `outbox_failed` grows                                        | A business stopped hearing from you                           |
| `outbox_pending` above 1000 for 10 minutes                   | The same, earlier                                             |
| `suspense_open` grows                                        | Customers are waiting for somebody to assign their deposits   |

`GET /v1/status` shows most of it per tenant, and so does the dashboard. Also alert, from somewhere
that does not depend on MuxLedger, on transfers out of the pooled account.

Keep an eye on the XLM of the fee accounts, and on RPC errors (`ingest_errors_total`).

## Every week

```sh
muxledger verify               # re-derives every balance from its entries, and checks why it moved
muxledger doctor               # network, keys, limits, lag, how long contracts live
```

`verify` ends with a digest of everything that was ever booked, and the reconciler writes one into its
log every day. Keep them where whoever can change the database cannot change them. If there is doubt:

```sh
muxledger verify --against 120345:9c1f...    # is everything up to entry 120345 still what it was?
```

## Every quarter

```sh
muxledger account extend C...  # contracts that are archived come back when used, but cost more
```

## Runbooks

### Books and chain disagree

`reconciliation.mismatch`. Payouts are paused. Do not resume because it "looks fine".

1. `GET /v1/reconciliation`: which asset, how much, in which direction, since which ledger. `detail.events`
   names the events that only one side has, also if the totals agree; one that the two disagree about is
   there twice (if it looks the same, they disagree about the nonces that it spent). Look them up on an
   explorer, to find out which side is wrong.
2. `muxledger verify`. If it reports anything, the ledger contradicts itself: somebody wrote to
   the database, or it was restored. Stop here and find out.
3. **The chain has less than the books.** Something left that was not ingested.
   **The chain has more.** Something arrived that was not ingested.
   Either way, compare the pool's transfers on an explorer with the entries around the last
   ledger that reconciled.
4. If an event was booked that the explorer does not have (`not_on_chain`), the RPC made it up, or got it
   wrong. Point `STELLAR_RPC_URL` at another provider. The chain is asked again, through
   `RECONCILE_RPC_URL`, before anything is undone:

   ```sh
   muxledger event void Acme <event id> --direction in --reason "INC-12"
   ```

   A customer who was credited pays it back as far as they still can; the rest is missing, and they owe it
   (`muxledger event losses Acme`). Then payouts stop, whoever else has the money now. The business is told
   (`event.voided`). Payouts that hold what the customer owes are named, and not made any more, until they have
   paid that back themselves: of those that are open, the last that were asked for, and as many as it takes. If
   one of those was signed, and is made after all, another one holds it (`event losses` names them at any time).
   That somebody else bears the loss is no reason to make them. Cancel them (step 7).

   If there is more than anybody can go through, look some of them up on an explorer, and then
   `muxledger event void-all Acme --asset USDC --reason "INC-12"` undoes all that `RECONCILE_RPC_URL` does not
   have. (If that was the one that was wrong: `event reinstate-all`, with another one, and step 5.)

   A payout that was not made (`--direction out`) is open again, with its amount and its fee held, and is
   made or fails like any other. If what it was really made in is known, and booked as something else, the
   chain is asked about that as well, and it is booked as the payout.

   If the explorer agrees with the books, it is `RECONCILE_RPC_URL` that is wrong: replace it. If something
   was undone that did happen: `muxledger event reinstate Acme <event id> --direction in --reason "INC-12"`,
   and step 5. A customer who had spent it is not credited twice: what they had spent goes to suspense. Give
   others back from there what you have charged them for it. Where no RPC has the ledger any more, both
   commands take your word, after you have looked on an explorer: `--unverified yes`.
5. If an event is missing (`not_in_books`), the RPC did not serve it, or served something else, which you
   have undone. Read again:

   ```sh
   muxledger rewind Acme --to-ledger <last ledger that reconciled> --reason "INC-12"
   ```

   What was booked before is recognised; what was missed is booked; payouts that were frozen
   settle. It refuses while your two RPCs do not agree on where the chain is.
6. If the books of an asset have never matched, not even once, although all events are right, it was
   listed with a wrong opening balance: `muxledger asset correct-opening Acme USDC --reason "INC-12"`.
7. `muxledger reconcile Acme`. When it says ok, cancel the payouts that `event void` has named, with
   `muxledger withdrawal fail`. (After a rewind it may say that this database may have forgotten a signature,
   and until when: that takes some minutes. Those that are signed: when their signatures have expired.) What
   they held is paid back, so it is not lost.
8. `muxledger withdrawals resume Acme` says why payouts were stopped, and since when. If that is what you
   have just dealt with, say so: `--seen <time>`. It refuses while the books are wrong, and while more is
   promised to customers than there is, because something was lost that nobody has borne. `event losses` names
   each, the payouts that still hold some of it (step 7), and who owes it. Somebody has to bear it, first of
   all whoever has it now:

   ```sh
   muxledger adjust Acme --asset USDC --from <customer-id|fees> --to suspense --amount N --reason "INC-12" \
                         --for <event id>
   ```

   Only what is borne by name is borne. What else is in suspense, such as what the pool held when the asset was
   listed, makes up for nothing by itself. If that is to bear it, move it to `fees` first. Or you insist
   (`--despite-shortfall yes`), and whoever asks last is not paid.

   Whoever spent what never came owes it until they have paid it back, whoever else has borne it. If what they
   bring, or what their payout held, comes back later, give it to whoever has borne it: `adjust --from suspense`.
   If it is not their fault, and their payouts are to be made all the same, give it to them, and have them pay it:
   `adjust --from fees --to <customer-id>`, then `adjust --from <customer-id> --to suspense --for <event id>`.

If an RPC has claimed ledgers that do not exist yet, things may wait for those: a command says that it waits
until a ledger that is far ahead. `rewind`, through an RPC that is right, also says where the chain is.

### Events cannot be compared

The reconciler's log says `events after ledger N cannot be compared`, or `does not have transaction`, and
payouts wait. Its RPC does not have these ledgers any more: the reconciler did not run for a week, or an old
backup was restored. With `RECONCILE_BACKFILL_RPC_URL` it looks there. (Not at `BACKFILL_RPC_URL`, which is
where the events have come from, unless there is no `RECONCILE_RPC_URL` either.) If no RPC has them, somebody
has to say so:

```sh
muxledger event accept Acme --asset USDC --through-ledger N --reason "INC-14, compared with the explorer"
```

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

Make a new key, add the tokens again with `admin build add-token`, and `admin build unfreeze`. What left
is missing, and payouts stay stopped, until you decide who bears it:

```sh
muxledger adjust Acme --asset USDC --from fees --to suspense --amount 5000000 --reason "INC-13" --for <event id>
```

### A payout is stuck

`GET /v1/withdrawals/:id`, then the withdrawals service's log, which names it.

| Status      | Log                                              |                                                                                                                                            |
| ----------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `pending`   | `no payout rule for this token and operator key` | The account's rules and the operator key do not fit. `doctor` says how.                                                                    |
| `pending`   | `the pool holds less than the books say`         | Treat as a mismatch                                                                                                                        |
| `pending`   | nothing                                          | Paused, or the service does not run, or its money was undone (`event void`): cancel it                                                     |
| `pending`   | `was made, and is booked as something else`      | It was made before it was known here. Book the event that is named as what it is: `event settle`.                                          |
| `pending`   | `the destination is not what it says it is`      | Somebody wrote to the database. Cancel it, and find out who.                                                                               |
| `pending`   | `ingestion is behind; not signing payouts`       | See below; payouts continue when it has caught up                                                                                          |
| `pending`   | `not giving up on a payout yet`                  | The database was restored or took over, or nobody was reading for a while. It fails when nothing that was forgotten can be valid any more. |
| `pending`   | nothing, and no mismatch                         | Waiting for proof that the books match the chain. Is the reconciler running?                                                               |
| `submitted` | `payout not accepted`                            | Submitter trouble: fee account empty, Relayer down or at capacity. Repeats by itself.                                                      |
| `submitted` | `waiting for the books to match the chain`       | Expired, and reconciliation has not succeeded since. Is the reconciler running? Is there a mismatch?                                       |
| `submitted` | `its event was never reported to us`             | It was paid, and the RPC left that out. Another RPC, and `rewind`.                                                                         |
| `submitted` | `money left on terms that fit this payout`       | See below                                                                                                                                  |
| `submitted` | `the chain no longer remembers this nonce`       | See below                                                                                                                                  |

A `pending` payout can be cancelled: `muxledger withdrawal fail Acme <id> --reason "..."`. That needs books
that were found to match the chain within the last hundred ledgers, because only then is it certain that it
was not made. If something is said to be that payout and is not, the command wants to hear that from you:
`--despite <event id>`. A `submitted` one cannot be cancelled, because its signature is out. Wait until it
expires.

**Never pay a `submitted` payout some other way.** It can still happen.

The last two rows need you. A signature has expired, nobody saw the payout, and what could have
proven that it did not happen is gone or speaks against it. Look at the pool on an explorer, from
the withdrawal's creation to its signature's expiry. If the payout is there, `rewind` to before it. If
it is not:

```sh
muxledger withdrawal unpaid Acme <id> --reason "INC-15: not on the explorer"
```

If an outflow that is not explained has the same amount and destination, or has used the signature, the
command names it and wants to hear it from you: `--despite <event id>`. Then the payout is made again,
unless you cancel it, or it cannot be made any more. If it is certain that this is the payout, the command
says so, and `muxledger event settle Acme <event id> --reason "INC-15"` books it as that.

### Ingestion stopped

| Error                                                                          |                                                                                                                                                                                           |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cannot decode event`                                                          | A listed token emitted something unexpected. Deliberately not skipped. Read the event, then report it or fix the decoder.                                                                 |
| cursor has left the RPC's window                                               | Down for longer than the RPC keeps events. Set `BACKFILL_RPC_URL` and restart.                                                                                                            |
| `is not what it was when it was booked`                                        | One of two answers of your RPCs was wrong. Find out which on an explorer. If it was the first, `event void` (if it was booked by another name, that is said last), and ingestion goes on. |
| `was compared with the chain, and has no event`                                | Your RPCs left something out before, all of them, or named it differently. `rewind` to before that ledger. What is then there twice, by two names, the reconciler says.                   |
| `cannot have closed yet`, `served event ... between`                           | The RPC is on another network, or makes things up. Use another one, and `rewind` to the last ledger that reconciled.                                                                      |
| `without the hash of a transaction`, `of no contract`, `longer than ... bytes` | The RPC makes things up. Use another one.                                                                                                                                                 |
| HTTP errors                                                                    | The RPC. Deposits are late, not lost.                                                                                                                                                     |

### A customer says their deposit is missing

Ask for the transaction hash. Look at:

1. Suspense in the dashboard: no ID, unknown ID, disabled customer, disabled asset.
2. Tokens not listed, on the overview: they sent something you do not take. The pool has it. Admins can
   send it back with `admin build transfer`. The latest 20 payments per token are kept one by one;
   `GET /v1/ignored-events?tx_hash=` finds theirs.
3. The transaction itself: did it succeed, and was the destination the pool?

Assign from suspense only with evidence that the sender is the customer. The hash is public;
knowing it proves nothing. Ask for something only the sender can do, such as another small
payment from the same account.

### A customer sent to somebody else's address

Deposits are final. If that customer agrees, `POST /v1/transfers`.

### Webhooks fail

The dashboard shows the last error. After 24 hours an event is given up on; fix the endpoint and
redeliver from there. A business that has no webhook gets all that has happened when it sets one, from the
beginning. Rotate a secret that leaked:

```sh
muxledger webhook rotate Acme
```

Both secrets sign for 24 hours.

### The encryption key has to be changed

`MUXLEDGER_ENCRYPTION_KEY=<new>,<old>`, restart `webhooks`, `muxledger encryption rotate`, then take the
old one out. Nothing is lost on the way.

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

### Somebody had one of the services

Its secrets, and so its role in the database.

1. `muxledger withdrawals pause Acme --reason INC-16`. If it was the withdrawals service, or a whole server, freeze
   the account as well, as above.
2. Stop it. Give its role another password, **end its sessions**, which another password does not, and have
   `migrate` take back what the role was set to (`doctor` says if there is something left). Replace what else it
   had (keys, tokens, `SUBMITTER_SECRET_KEYS`), and start it somewhere clean.

   ```sql
   ALTER ROLE muxledger_api PASSWORD '...';
   SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'muxledger_api';
   SELECT gid FROM pg_prepared_xacts WHERE owner = 'muxledger_api';  -- ROLLBACK PREPARED '<gid>'
   ```

   (`max_prepared_transactions` is 0 unless somebody has changed that, and `doctor` says if it is not.)
3. `muxledger verify`, and against the digests that you have kept.
4. If it was the ingestor: `rewind` to before that, so that everything is read and compared again. What was
   planted is named by `reconcile`; undo it, as above. If it was the reconciler: the same. If it was the
   withdrawals service: `rewind` by a few ledgers, which says where the chain is: payouts may wait for somewhere
   else, before they fail (`reading.noticed` and `database.replaced` in the audit log say who has said so).
5. If it was the API: go through the payouts, transfers, assignments and customers that were asked for since
   (`GET /v1/withdrawals`, `GET /v1/suspense?status=assigned`), and cancel what nobody wanted while it is still
   pending. If there is more than anybody can go through, all that were asked for since:
   `muxledger withdrawal fail-all Acme --since 2026-01-31T12:00:00Z --reason INC-16`. The business uses new
   `Idempotency-Key`s from then on: an old one may have been answered already, by somebody else. It also looks
   again at what webhooks have told it since, and at what it has not heard of: a deposit that was reported twice,
   differently, is the one that `GET /v1/customers/:id/entries` shows.
6. If it was the webhooks service: webhooks since then may have been said to be delivered, or given up on. Deliver
   them again: `POST /v1/webhooks/deliveries/:id/redeliver`. (What it has taken in hand, or put off, it has for a
   quarter of an hour, or two hours.)
7. `muxledger withdrawals resume Acme`.

### The database was restored

Or a replica took over that lacked the last seconds. The database has forgotten something, and the
chain has not.

| What happened since                                      | What becomes of it                                                              |
| -------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Deposits                                                 | Come back by themselves                                                         |
| Payouts that it has as open                              | Are recognised by their nonce, and settle by themselves                         |
| Payouts that failed                                      | Are open again, and would be made after all                                     |
| Payouts it has never heard of                            | Appear as unexpected outflows, at the expense of suspense, and trip the breaker |
| New customers                                            | Their deposits go to suspense (`unknown_id`). Nobody else gets their addresses. |
| Assets that were listed                                  | Are not followed. What was paid of them is not known (step 2).                  |
| Businesses that were created                             | Are gone, and with them what their payouts are recognised by (step 2).          |
| Transfers, assignments                                   | Are gone, also from the balances. They exist nowhere else.                      |
| Adjustments, API keys, settings                          | Are gone                                                                        |
| What was revoked or disabled                             | **Is valid again**: API keys, customers, assets (step 1)                        |
| A changed pause-on-alert, webhook secret or operator key | Is what it was                                                                  |

1. Start nothing but Postgres. `muxledger withdrawals pause Acme --reason restore`. Revoke the API keys again that
   were revoked since the backup, and disable what was disabled.
2. Start everything but the API and the withdrawals service. Create the businesses that are missing with the ID
   and the **nonce key** that `tenant create` has printed. The nonce key is what makes a payout that is asked for
   again the same payout; by the ID, webhooks that are sent again have the names they had. Then list the assets
   that are missing **as of a ledger before they were listed**, so that what was paid of them since is read.
   (Without that, `asset add` refuses an asset that the pool has paid out within the window of
   `RECONCILE_RPC_URL`. And it refuses one that was paid before the business was created, unless that was with its
   nonce key.)

   ```sh
   muxledger tenant create --name Acme --account C... --operator-key ... --id <id> --nonce-key <hex>
   muxledger asset add Acme USDC:G... --as-of <ledger>
   ```

   Without the nonce key nothing tells a payout that was made from one that was not. Then the business must never
   repeat what it has asked for before, and say so: `--despite-payouts yes`.

   Then start the rest, and wait until `doctor` says that ingestion has caught up.
3. Restore the customers that are missing, **before anybody creates them again**, with the addresses
   that the business has shown them, and the `customer_id` that it has, if it keeps that (otherwise they get
   another one). What arrived for them is credited:

   ```sh
   muxledger customer restore Acme --ref user_8841 --address WABC... --id <customer-id>
   ```
4. Charge the payouts it has never heard of. Each is in `muxledger outflows Acme`. The business knows
   whose it was: from the `withdrawal.confirmed` webhook with that `tx_hash`, or by repeating its
   requests with the same idempotency keys, which are refused as `already_paid` with the hash and the event, also
   while payouts are paused, or when there is nothing left to pay it from. (Not if it was created again without
   its nonce key.)

   ```sh
   muxledger adjust Acme --asset USDC --from <customer-id> --to suspense --amount N --reason "tx ab12" \
                         --for <event id> --key <event id>
   ```

   With a `--key`, asking twice charges once. (One transaction can have made several payouts, so its hash is not
   a good one.)

   **Until that is done these customers have money on the books that they have already received.**
   Nothing but the pause keeps them from asking for it again. `withdrawals resume` refuses while any of it is
   missing.
5. Go through the payouts that are still pending (`GET /v1/withdrawals?status=pending`). Those that the
   business was told had failed, it may have made in some other way since:
   `muxledger withdrawal fail Acme <id> --reason restore`.
6. The business repeats its transfers and assignments since the backup. The same idempotency keys
   are safe. Repeat your own adjustments.
7. `verify`, `reconcile`, `withdrawals resume Acme --seen <time>`.

If somebody skips all this and starts everything at once, no payout is made twice: nothing is signed until
every event up to the last hundred ledgers was read, and compared with what `RECONCILE_RPC_URL` has, and
what was paid since then the chain remembers. By then the first unexpected outflow has tripped the breaker
(unless the tenant turned `pause-on-alert` off), and a payout that is requested again has the nonce it had
(unless its business was created again without its nonce key, which `asset add` does not let you do by accident).
Nor is one refunded that was made, or still can be: payouts do not fail before the same comparison, nor
until the longest signature that may have been forgotten has expired. Steps 4 and 5 are the ones that
nothing replaces: what was paid but is not on the books, and what had failed but is in the queue. Synchronous
replication makes all of this unnecessary. It is worth it.

A disk that was put back as it was (the snapshot of a volume, say) is the same cluster on the same timeline. It
gives itself away in that nobody has read the chain for a while: after more than two minutes, payouts do not fail
before whoever signs and whoever compares have noticed how far the chain is, and everything that may have been
signed before that has expired. So keep the withdrawals service off for `WITHDRAWAL_AUTH_TTL_LEDGERS` (about five
minutes) if it was less than two minutes, or if a machine was put back with its memory and its clock, and if
`doctor` says that your Postgres does not tell that it was restored or promoted.

## Corrections

Entries are never changed. A correction is a new one:

```sh
muxledger adjust <tenant> --asset USDC --from <customer-id|suspense|fees> \
                          --to <customer-id|suspense|fees> --amount N --reason "why"
```

It moves money inside the books only. It cannot create any, cannot overdraw a customer or fees, and
cannot take from suspense what belongs to a deposit waiting there. What is paid into suspense settles what was
lost of one event (`--for <event id>`), or nothing (`--for nothing`). While something is missing (`event losses`),
or the payer owes something, it has to be said which, so that nobody bears anything by accident. A deposit that
was assigned to the wrong customer is moved from one to the other directly. It is recorded in `audit_log`, with
who did it (`MUXLEDGER_OPERATOR`, or `USER`). There is no API for it, on purpose.

## Listing another asset

1. Limits first: `admin build add-token`, sign, submit.
2. `muxledger asset add`. Ingestion goes back to the ledger at which the balance was read.
3. `doctor`.

Only Stellar assets. `asset disable` stops payouts and transfers of it; deposits go to suspense,
because the money arrives either way. What was paid out of the pool before an asset is listed is not read. If
there was any, `asset add` says so: a database that was restored may have lost it (`--as-of`), or the pool was
used for something else before (`--despite-payouts yes`).

## Growth

Ledger entries, chain events, idempotency keys and the audit log are kept for good. Webhooks and
reconciliations are kept too; old rows of those two can be deleted if they ever matter:

```sql
DELETE FROM outbox WHERE delivered_at < now() - interval '1 year';
DELETE FROM reconciliations WHERE created_at < now() - interval '1 year';
```

Idempotency keys must stay: deleting one lets an old request run again.
