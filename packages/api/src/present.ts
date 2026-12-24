/** Turns ledger objects into API bodies. Big integers become strings. */
import {
  type AccountDeposit,
  type Allowance,
  type Asset,
  type AssetTotals,
  allowancePayload,
  type Balance,
  type Customer,
  type CustomerAccount,
  type Delivery,
  type Entry,
  type IgnoredEvent,
  type Reconciliation,
  type SigningRequest,
  type SuspenseItem,
  type Tenant,
  type Transfer,
  type UnlistedToken,
  type Withdrawal,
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

// ---------------------------------------------------------------- accounts that customers hold

export const account = (a: CustomerAccount) => ({
  account_id: a.id,
  external_ref: a.externalRef,
  status: a.kind === null ? 'waiting_for_customer' : 'ready',
  kind: a.kind,
  address: a.address,
  deposit_address: a.depositAddress,
  muxed_id: a.muxedId.toString(),
  set_up_at: a.setUpAt?.toISOString() ?? null,
  created_at: a.createdAt.toISOString(),
});

export const link = (r: SigningRequest, url: string | null = null) => ({
  request_id: r.id,
  kind: r.kind,
  account_id: r.accountId,
  status: r.status,
  url,
  return_url: r.returnUrl,
  expires_at: r.expiresAt.toISOString(),
  created_at: r.createdAt.toISOString(),
});

export const payment = (r: SigningRequest, url: string | null = null) => ({
  payment_id: r.id,
  account_id: r.accountId,
  external_ref: r.accountRef,
  asset: r.asset!.issuer ? `${r.asset!.code}:${r.asset!.issuer}` : 'native',
  asset_contract: r.asset!.contract,
  amount: r.amount!.toString(),
  destination: r.destination!,
  status: r.status,
  url,
  return_url: r.returnUrl,
  tx_hash: r.txHash,
  error: r.error,
  network_fee: r.networkFee?.toString() ?? null,
  expires_at: r.expiresAt.toISOString(),
  created_at: r.createdAt.toISOString(),
  updated_at: r.updatedAt.toISOString(),
});

export const allowance = (a: Allowance, url: string | null = null) => {
  const { allowance_id, account_id, external_ref, status, ...rest } = allowancePayload(a);
  return { allowance_id, account_id, external_ref, status, url, ...rest };
};

export const endLink = (r: SigningRequest, url: string | null = null) => ({
  request_id: r.id,
  kind: r.kind,
  allowance_id: r.allowanceId!,
  account_id: r.accountId,
  status: r.status,
  url,
  return_url: r.returnUrl,
  expires_at: r.expiresAt.toISOString(),
  created_at: r.createdAt.toISOString(),
});

export const accountDeposit = (d: AccountDeposit) => ({
  deposit_id: d.id,
  account_id: d.accountId,
  asset: d.asset.issuer ? `${d.asset.code}:${d.asset.issuer}` : 'native',
  asset_contract: d.asset.contract,
  amount: d.amount.toString(),
  from: d.from,
  to_muxed_id: d.toMuxedId?.toString() ?? null,
  tx_hash: d.txHash,
  ledger: d.ledger,
  closed_at: d.closedAt.toISOString(),
});
