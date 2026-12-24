/** An integer in the asset's smallest unit, as a string of digits. */
export type Amount = string;

export interface Page<T> {
  data: T[];
  /** Pass as `cursor` to get the next page. Null on the last one. */
  next_cursor: string | null;
}

export interface Customer {
  customer_id: string;
  external_ref: string;
  /** The `W...` deposit address. Never changes. */
  address_w: string;
  /** u64 as a string: do not turn it into a number. */
  muxed_id: string;
  status: 'active' | 'disabled';
  created_at: string;
}

export interface Balance {
  asset: string;
  asset_contract: string;
  issuer: string | null;
  decimals: number;
  balance: Amount;
  held: Amount;
  available: Amount;
}

export interface Entry {
  entry_id: string;
  txn_id: string;
  asset: string;
  /** Signed. */
  amount: Amount;
  balance_after: Amount;
  reason:
    | 'deposit'
    | 'withdrawal'
    | 'transfer'
    | 'fee'
    | 'assignment'
    | 'outflow'
    | 'opening'
    | 'adjust'
    /** A deposit that never happened, as far as the customer could pay it back. */
    | 'void'
    /** The rest of it, since. */
    | 'repayment';
  ref_type: string | null;
  ref_id: string | null;
  ledger: number | null;
  created_at: string;
}

export interface Transfer {
  transfer_id: string;
  /** A customer ID, or `fees`. */
  from_customer_id: string;
  to_customer_id: string;
  asset: string;
  amount: Amount;
  memo: string | null;
  created_at: string;
}

export interface Withdrawal {
  withdrawal_id: string;
  customer_id: string;
  external_ref: string;
  asset: string;
  asset_contract: string;
  amount: Amount;
  fee: Amount;
  destination: string;
  /** `confirmed` and `failed` are final. */
  status: 'pending' | 'submitted' | 'confirmed' | 'failed';
  tx_hash: string | null;
  ledger: number | null;
  error: { code: string; message: string } | null;
  created_at: string;
  updated_at: string;
}

export interface PauseState {
  paused: boolean;
  reason: string | null;
  since: string | null;
}

export interface SuspenseItem {
  suspense_id: string;
  asset: string;
  asset_contract: string;
  amount: Amount;
  reason: 'no_id' | 'unknown_id' | 'unusable_id' | 'customer_disabled' | 'asset_disabled';
  from: string | null;
  muxed_id: string | null;
  tx_hash: string;
  ledger: number;
  closed_at: string;
  customer_id: string | null;
  resolved_at: string | null;
}

export interface ReconciliationResult {
  asset: string;
  asset_contract: string;
  status: 'ok' | 'mismatch';
  ledger: number;
  on_chain: Amount;
  ledger_total: Amount;
  difference: Amount;
  detail: Record<string, unknown>;
  checked_at: string;
}

export interface Reconciliation {
  /** `ok` only if every listed asset was found to match lately. */
  status: 'ok' | 'mismatch' | 'stale' | 'unknown';
  withdrawals: PauseState;
  data: ReconciliationResult[];
}

export interface AssetInfo {
  asset_id: string;
  asset: string;
  asset_contract: string;
  issuer: string | null;
  decimals: number;
  enabled: boolean;
  totals: {
    customers: Amount;
    suspense: Amount;
    fees: Amount;
    held: Amount;
    pool: Amount;
  };
}

export interface UnlistedToken {
  token: string;
  claimed_asset: string | null;
  events: number;
  last_amount: Amount | null;
  last_from: string | null;
  last_tx_hash: string;
  last_ledger: number;
  seen_at: string;
}

/** A payment in a token that is not allow-listed. What it says about itself is a claim. */
export interface IgnoredEvent {
  event_id: string;
  token: string;
  claimed_asset: string | null;
  amount: Amount | null;
  from: string | null;
  muxed_id: string | null;
  tx_hash: string;
  ledger: number;
  closed_at: string;
}

export interface Delivery {
  event_id: string;
  type: WebhookEvent['type'];
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  last_status: number | null;
  last_error: string | null;
  next_try_at: string | null;
  created_at: string;
  data: Record<string, unknown>;
}

export interface Status {
  /** `account`: the pooled account, of a business made before it was retired; null otherwise. */
  tenant: { tenant_id: string; name: string; account: string | null };
  network_passphrase: string;
  withdrawals: PauseState;
  ingestion: {
    ledger: number;
    latest_ledger: number | null;
    lag: number | null;
    /** If this is long ago, the RPC is stuck, whatever the lag says. */
    latest_closed_at: string | null;
    polled_at: string | null;
    error: string | null;
  };
  open: { withdrawals: number; suspense: number; webhooks: number; failed_webhooks: number };
}

// ---------------------------------------------------------------- accounts that customers hold

/** An account on Stellar that one of your customers controls alone. */
export interface Account {
  account_id: string;
  /** Your own ID of your customer. */
  external_ref: string;
  /** `waiting_for_customer` until they made it on the signing page; then `ready`. */
  status: 'waiting_for_customer' | 'ready';
  /** `passkey`: a smart account that only their passkeys sign for. `wallet`: their own G account. */
  kind: 'passkey' | 'wallet' | null;
  /** Theirs alone. Anybody can pay into it. */
  address: string | null;
  /**
   * The address to give your customer, to be paid at: `W...` for a passkey account (its `C...`
   * with their number), `M...` for a wallet (its `G...` with their number). What is paid there
   * arrives in their own account, and the deposit says the number (`to_muxed_id`).
   */
  deposit_address: string | null;
  /** Their number at your business: a u64, as a string. */
  muxed_id: string;
  set_up_at: string | null;
  created_at: string;
}

/** A link to the signing page, where your customer does what you asked. */
export interface Link {
  request_id: string;
  kind: 'set_up' | 'add_device';
  account_id: string;
  status: PaymentStatus;
  /** In the answer to the call that made it, and nowhere else. Send your customer there. */
  url: string | null;
  return_url: string | null;
  expires_at: string;
  created_at: string;
}

export interface CreatedAccount {
  account: Account;
  set_up: Link;
}

export interface AccountBalance {
  asset: string;
  asset_contract: string;
  issuer: string | null;
  decimals: number;
  balance: Amount;
  /** For a wallet and an issued asset: whether it can hold it at all. Null otherwise. */
  trustline: boolean | null;
}

export interface AccountDeposit {
  deposit_id: string;
  account_id: string;
  asset: string;
  asset_contract: string;
  amount: Amount;
  /** Null when the issuer minted it. */
  from: string | null;
  to_muxed_id: string | null;
  tx_hash: string;
  ledger: number;
  closed_at: string;
}

export type PaymentStatus =
  | 'waiting'
  | 'submitted'
  | 'confirmed'
  | 'failed'
  | 'declined'
  | 'cancelled'
  | 'expired';

/** A payment out of an account that a customer holds, which they approve or decline. */
export interface Payment {
  payment_id: string;
  account_id: string;
  /** Your own ID of the customer whose account it is. */
  external_ref: string;
  asset: string;
  asset_contract: string;
  amount: Amount;
  destination: string;
  status: PaymentStatus;
  /** In the answer to the call that made it, and nowhere else. Send your customer there. */
  url: string | null;
  return_url: string | null;
  tx_hash: string | null;
  error: string | null;
  /** What the customer paid back of the network fee, in stroops of XLM; null when you paid it. */
  network_fee: Amount | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export type AllowanceStatus =
  | 'waiting'
  | 'submitted'
  | 'active'
  | 'ended'
  | 'declined'
  | 'failed'
  | 'cancelled'
  | 'expired';

/**
 * An allowance: once `active`, your key `spender` can move up to `amount` at a time, and
 * `per_period` in any `period_seconds`, of `asset`, from the customer's account to `destination`
 * only, signing under rule `rule_id` of their account, until it is `ended`.
 */
export interface Allowance {
  allowance_id: string;
  account_id: string;
  /** Your own ID of the customer whose account it is. */
  external_ref: string;
  status: AllowanceStatus;
  /** In the answer to the call that made it, and nowhere else. Send your customer there. */
  url: string | null;
  asset: string;
  asset_contract: string;
  amount: Amount;
  per_period: Amount;
  period_seconds: number;
  destination: string;
  spender: string;
  valid_until: string | null;
  /** Its rule on the customer's account, once active. */
  rule_id: number | null;
  tx_hash: string | null;
  error: string | null;
  ended_at: string | null;
  end_tx_hash: string | null;
  return_url: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

/** A link for the customer to end an allowance. */
export interface EndLink {
  request_id: string;
  kind: 'end_allowance';
  allowance_id: string;
  account_id: string;
  status: PaymentStatus;
  /** In the answer to the call that made it, and nowhere else. Send your customer there. */
  url: string | null;
  return_url: string | null;
  expires_at: string;
  created_at: string;
}

/** Where the network fees of your customers come from. */
export interface FeeAccount {
  address: string;
  /** XLM, in stroops. */
  balance: Amount;
  /** Who pays the network fees of what your customers pay out. */
  paid_by: 'business' | 'customer';
  created_at: string;
}

// ---------------------------------------------------------------- webhooks

interface DepositData {
  asset: string;
  asset_contract: string;
  amount: Amount;
  muxed_id: string | null;
  from: string | null;
  tx_hash: string;
  ledger: number;
  event_id: string;
}

interface WithdrawalData {
  withdrawal_id: string;
  customer_id: string;
  external_ref: string;
  asset: string;
  asset_contract: string;
  amount: Amount;
  fee: Amount;
  destination: string;
}

interface Event<T extends string, D> {
  /** Unique. Delivery is at-least-once: ignore IDs you have already handled. */
  id: string;
  type: T;
  created_at: string;
  data: D;
}

/** An event that only the books or only the chain has. One that they disagree about is there twice. */
export interface EventDifference {
  what: 'not_on_chain' | 'not_in_books';
  event_id: string;
  ledger: number;
  tx_hash: string;
  direction: 'in' | 'out';
  type: string;
  from: string | null;
  to: string | null;
  amount: Amount;
  muxed_id: string | null;
  /** Of what went out: the nonces that its transaction spent, which say which payout it was. */
  spent_nonces: string[] | null;
}

interface AccountData {
  id: string;
  external_ref: string;
  kind: 'passkey' | 'wallet' | null;
  address: string | null;
  /** W... for a passkey account, M... for a wallet: the address to give the customer. */
  deposit_address: string | null;
  /** The customer's number at the business. */
  muxed_id: string;
  set_up_at: string | null;
}

interface PaymentData {
  id: string;
  account_id: string;
  external_ref?: string;
  from?: string | null;
  asset: string | null;
  amount: Amount | null;
  destination: string | null;
  status: PaymentStatus;
  tx_hash: string | null;
  error: string | null;
  network_fee: Amount | null;
}

/** An allowance, as webhooks report it: as the API has it, without the link. */
type AllowanceData = Omit<Allowance, 'url'>;

export type WebhookEvent =
  | Event<'account.ready', { account: AccountData }>
  | Event<'payment.confirmed', { payment: PaymentData }>
  | Event<'payment.failed', { payment: PaymentData }>
  | Event<'payment.declined', { payment: PaymentData }>
  | Event<'device.added', { account: AccountData; passkeys: number }>
  | Event<'allowance.active', { allowance: AllowanceData }>
  | Event<'allowance.ended', { allowance: AllowanceData }>
  | Event<'allowance.declined', { allowance: AllowanceData }>
  | Event<'allowance.failed', { allowance: AllowanceData }>
  | Event<
      'deposit.received',
      {
        deposit: {
          id: string;
          account_id: string;
          external_ref: string;
          address: string;
          asset: string;
          asset_contract: string;
          amount: Amount;
          from: string | null;
          to_muxed_id: string | null;
          tx_hash: string;
          ledger: number;
          closed_at: string;
        };
      }
    >
  | Event<'fees.low', { fee_account: { address: string; spendable: Amount } }>
  | Event<
      'deposit.credited',
      DepositData & {
        customer_id: string;
        external_ref: string;
        /** Set when the deposit was assigned from suspense. */
        suspense_id?: string;
      }
    >
  | Event<'deposit.suspense', DepositData & { suspense_id: string; reason: SuspenseItem['reason'] }>
  | Event<'withdrawal.confirmed', WithdrawalData & { tx_hash: string; ledger: number }>
  | Event<'withdrawal.failed', WithdrawalData & { error: { code: string; message: string } }>
  | Event<
      'reconciliation.mismatch',
      {
        reconciliation_id: string;
        asset: string;
        asset_contract: string;
        on_chain: Amount;
        ledger_total: Amount;
        difference: Amount;
        ledger: number;
        withdrawals_paused: boolean;
        errors?: string[];
        /** What is wrong about events. Then `difference` can be 0. */
        events?: EventDifference[];
      }
    >
  | Event<
      'outflow.unexpected',
      {
        /** `unreported`: a payout that the chain says was made, but no RPC told us about. */
        kind: 'transfer' | 'burn' | 'clawback' | 'unreported';
        /** The payout it seems to be, if any. */
        withdrawal_id: string | null;
        asset: string;
        asset_contract: string;
        amount: Amount;
        to: string | null;
        tx_hash: string;
        ledger: number;
        event_id: string;
        withdrawals_paused: boolean;
      }
    >
  | Event<
      'event.voided',
      {
        /** What was reported before, and never happened. */
        event_id: string;
        direction: 'in' | 'out';
        was: 'credited' | 'suspense' | 'settled' | 'unexpected';
        asset: string;
        asset_contract: string;
        amount: Amount;
        tx_hash: string;
        ledger: number;
        muxed_id: string | null;
        customer_id: string | null;
        external_ref: string | null;
        withdrawal_id: string | null;
        /** Taken back from the customer, and what they could not pay back. */
        from_customer: Amount;
        suspense: Amount;
        /** Payouts that the customer could not have afforded. They are not signed any more. */
        unfunded_payouts?: string[];
        /** The payout that was said to have been made is open again. */
        reopened?: boolean;
        reason: string;
      }
    >;
