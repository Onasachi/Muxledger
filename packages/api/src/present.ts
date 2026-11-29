/** Turns ledger objects into API bodies. Big integers become strings. */
import type {
  Asset,
  AssetTotals,
  Balance,
  Customer,
  Delivery,
  Entry,
  IgnoredEvent,
  Reconciliation,
  SuspenseItem,
  Tenant,
  Transfer,
  UnlistedToken,
  Withdrawal,
} from '@muxledger/core';

const text = (n: bigint | null) => (n === null ? null : n.toString());
const time = (d: Date | null) => (d === null ? null : d.toISOString());

export const customer = (c: Customer) => ({
  customer_id: c.id,
  external_ref: c.externalRef,
  address_w: c.address,
  muxed_id: c.muxedId.toString(),
  status: c.status,
  created_at: c.createdAt.toISOString(),
});

export const balance = (b: Balance) => ({
  asset: b.asset,
  asset_contract: b.contract,
  issuer: b.issuer,
  decimals: b.decimals,
  balance: b.balance.toString(),
  held: b.held.toString(),
  available: b.available.toString(),
});

export const entry = (e: Entry) => ({
  entry_id: e.id,
  txn_id: e.txnId,
  asset: e.asset,
  amount: e.amount.toString(),
  balance_after: e.balanceAfter.toString(),
  reason: e.reason,
  ref_type: e.refType,
  ref_id: e.refId,
  ledger: e.ledgerSeq,
  created_at: e.createdAt.toISOString(),
});

export const transfer = (t: Transfer) => ({
  transfer_id: t.id,
  from_customer_id: t.fromCustomerId ?? 'fees',
  to_customer_id: t.toCustomerId,
  asset: t.asset,
  amount: t.amount.toString(),
  memo: t.memo,
  created_at: t.createdAt.toISOString(),
});

export const withdrawal = (w: Withdrawal) => ({
  withdrawal_id: w.id,
  customer_id: w.customerId,
  external_ref: w.externalRef,
  asset: w.asset,
  asset_contract: w.token,
  amount: w.amount.toString(),
  fee: w.fee.toString(),
  destination: w.destination,
  status: w.status,
  tx_hash: w.txHash,
  ledger: w.settledLedger,
  error: w.errorCode ? { code: w.errorCode, message: w.error ?? '' } : null,
  created_at: w.createdAt.toISOString(),
  updated_at: w.updatedAt.toISOString(),
});

export const suspense = (s: SuspenseItem) => ({
  suspense_id: s.id,
  asset: s.asset,
  asset_contract: s.contract,
  amount: s.amount.toString(),
  reason: s.reason,
  from: s.from,
  muxed_id: text(s.muxedId),
  tx_hash: s.txHash,
  ledger: s.ledger,
  closed_at: s.closedAt.toISOString(),
  customer_id: s.customerId,
  resolved_at: time(s.resolvedAt),
});

export const reconciliation = (r: Reconciliation) => ({
  asset: r.asset,
  asset_contract: r.contract,
  status: r.status,
  ledger: r.ledgerSeq,
  on_chain: r.onChain.toString(),
  ledger_total: r.ledgerTotal.toString(),
  difference: r.difference.toString(),
  detail: r.detail,
  checked_at: r.createdAt.toISOString(),
});

export const asset = (a: Asset, t: AssetTotals) => ({
  asset_id: a.id,
  asset: a.code,
  asset_contract: a.contract,
  issuer: a.issuer,
  decimals: a.decimals,
  enabled: a.enabled,
  totals: {
    customers: t.customers.toString(),
    suspense: t.suspense.toString(),
    fees: t.fees.toString(),
    held: t.held.toString(),
    pool: (-t.world).toString(),
  },
});

export const unlisted = (u: UnlistedToken) => ({
  token: u.token,
  claimed_asset: u.asset,
  events: u.events,
  last_amount: text(u.lastAmount),
  last_from: u.lastFrom,
  last_tx_hash: u.lastTxHash,
  last_ledger: u.lastLedger,
  seen_at: u.seenAt.toISOString(),
});

export const ignored = (e: IgnoredEvent) => ({
  event_id: e.eventId,
  token: e.token,
  claimed_asset: e.asset,
  amount: text(e.amount),
  from: e.from,
  muxed_id: text(e.muxedId),
  tx_hash: e.txHash,
  ledger: e.ledger,
  closed_at: e.closedAt.toISOString(),
});

export const delivery = (d: Delivery) => ({
  event_id: d.id,
  type: d.type,
  status: d.deliveredAt
    ? ('delivered' as const)
    : d.failedAt
      ? ('failed' as const)
      : ('pending' as const),
  attempts: d.attempts,
  last_status: d.lastStatus,
  last_error: d.lastError,
  next_try_at: time(d.nextTryAt),
  created_at: d.createdAt.toISOString(),
  data: d.data,
});

export const pauseState = (t: Tenant) => ({
  paused: t.withdrawalsPausedAt !== null,
  reason: t.withdrawalsPausedReason,
  since: time(t.withdrawalsPausedAt),
});
