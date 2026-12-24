import { Type } from 'typebox';

// Strings of digits: amounts and IDs exceed what a JSON number can hold exactly.
export const Amount = Type.String({
  pattern: '^(0|[1-9][0-9]{0,38})$',
  description: "Integer in the asset's smallest unit, as a string.",
  examples: ['250000000'],
});
export const Uuid = Type.String({ format: 'uuid' });
const Timestamp = Type.String({ format: 'date-time' });
const Nullable = <T extends ReturnType<typeof Type.String>>(schema: T) =>
  Type.Union([schema, Type.Null()]);

export const IdParams = Type.Object({ id: Type.String({ minLength: 1, maxLength: 64 }) });

export const PageQuery = {
  limit: Type.Optional(
    Type.String({ pattern: '^[0-9]{1,3}$', description: '1 to 200, default 50.' }),
  ),
  cursor: Type.Optional(Type.String({ maxLength: 64, description: 'From `next_cursor`.' })),
};

export const page = <T extends ReturnType<typeof Type.Object>>(item: T) =>
  Type.Object({ data: Type.Array(item), next_cursor: Nullable(Type.String()) });

export const ErrorBody = Type.Object({
  error: Type.Object({
    code: Type.String(),
    message: Type.String(),
    details: Type.Optional(Type.Unknown()),
  }),
  request_id: Type.String(),
});

// ---------------------------------------------------------------- customers

export const CreateCustomer = Type.Object(
  {
    external_ref: Type.String({
      minLength: 1,
      maxLength: 255,
      description: 'Your own user ID.',
    }),
  },
  { additionalProperties: false },
);

export const UpdateCustomer = Type.Object(
  { status: Type.Union([Type.Literal('active'), Type.Literal('disabled')]) },
  { additionalProperties: false },
);

export const Customer = Type.Object({
  customer_id: Uuid,
  external_ref: Type.String(),
  address_w: Type.String({ description: 'Deposit address. Never changes.' }),
  muxed_id: Type.String(),
  status: Type.String(),
  created_at: Timestamp,
});

export const Balance = Type.Object({
  asset: Type.String(),
  asset_contract: Type.String(),
  issuer: Nullable(Type.String()),
  decimals: Type.Integer(),
  balance: Type.String(),
  held: Type.String({ description: 'Reserved for withdrawals that are under way.' }),
  available: Type.String(),
});

export const Entry = Type.Object({
  entry_id: Type.String(),
  txn_id: Uuid,
  asset: Type.String(),
  amount: Type.String({ description: 'Signed.' }),
  balance_after: Type.String(),
  reason: Type.String(),
  ref_type: Nullable(Type.String()),
  ref_id: Nullable(Type.String()),
  ledger: Type.Union([Type.Integer(), Type.Null()]),
  created_at: Timestamp,
});

// ---------------------------------------------------------------- money movement

export const CreateTransfer = Type.Object(
  {
    from_customer_id: Type.Union([Uuid, Type.Literal('fees')], {
      description: 'A customer, or `fees` to move fees you collected.',
    }),
    to_customer_id: Uuid,
    asset: Type.String({ minLength: 1, maxLength: 128 }),
    amount: Amount,
    memo: Type.Optional(Type.String({ maxLength: 255 })),
  },
  { additionalProperties: false },
);

export const Transfer = Type.Object({
  transfer_id: Uuid,
  from_customer_id: Type.String(),
  to_customer_id: Uuid,
  asset: Type.String(),
  amount: Type.String(),
  memo: Nullable(Type.String()),
  created_at: Timestamp,
});

export const CreateWithdrawal = Type.Object(
  {
    customer_id: Uuid,
    asset: Type.String({
      minLength: 1,
      maxLength: 128,
      description: 'Code, `CODE:ISSUER` or contract address.',
    }),
    amount: Amount,
    destination: Type.String({
      minLength: 1,
      maxLength: 128,
      description: 'G, M, C or W address.',
    }),
    fee: Type.Optional(Amount),
  },
  { additionalProperties: false },
);

export const Withdrawal = Type.Object({
  withdrawal_id: Uuid,
  customer_id: Uuid,
  external_ref: Type.String(),
  asset: Type.String(),
  asset_contract: Type.String(),
  amount: Type.String(),
  fee: Type.String(),
  destination: Type.String(),
  status: Type.Union([
    Type.Literal('pending'),
    Type.Literal('submitted'),
    Type.Literal('confirmed'),
    Type.Literal('failed'),
  ]),
  tx_hash: Nullable(Type.String()),
  ledger: Type.Union([Type.Integer(), Type.Null()]),
  error: Type.Union([Type.Object({ code: Type.String(), message: Type.String() }), Type.Null()]),
  created_at: Timestamp,
  updated_at: Timestamp,
});

export const Pause = Type.Object(
  { reason: Type.String({ minLength: 1, maxLength: 255 }) },
  { additionalProperties: false },
);

export const Resume = Type.Object(
  { since: Type.String({ format: 'date-time' }) },
  { additionalProperties: false },
);

export const PauseState = Type.Object({
  paused: Type.Boolean(),
  reason: Nullable(Type.String()),
  since: Nullable(Type.String()),
});

// ---------------------------------------------------------------- suspense

export const AssignSuspense = Type.Object({ customer_id: Uuid }, { additionalProperties: false });

export const Suspense = Type.Object({
  suspense_id: Type.String(),
  asset: Type.String(),
  asset_contract: Type.String(),
  amount: Type.String(),
  reason: Type.String({
    description:
      'no_id, unknown_id, unusable_id, customer_disabled or asset_disabled: why it could not be credited.',
  }),
  from: Nullable(Type.String()),
  muxed_id: Nullable(Type.String()),
  tx_hash: Type.String(),
  ledger: Type.Integer(),
  closed_at: Timestamp,
  customer_id: Nullable(Type.String()),
  resolved_at: Nullable(Type.String()),
});

// ---------------------------------------------------------------- operations

export const ReconciliationResult = Type.Object({
  asset: Type.String(),
  asset_contract: Type.String(),
  status: Type.Union([Type.Literal('ok'), Type.Literal('mismatch')]),
  ledger: Type.Integer({ description: 'Both sides are as of this ledger.' }),
  on_chain: Type.String(),
  ledger_total: Type.String(),
  difference: Type.String(),
  detail: Type.Record(Type.String(), Type.Unknown()),
  checked_at: Timestamp,
});

export const Reconciliation = Type.Object({
  status: Type.Union(
    [Type.Literal('ok'), Type.Literal('mismatch'), Type.Literal('stale'), Type.Literal('unknown')],
    {
      description:
        '`ok` only if every listed asset was found to match lately. `stale`: not lately. ' +
        '`unknown`: some asset has never been checked.',
    },
  ),
  withdrawals: PauseState,
  data: Type.Array(ReconciliationResult),
});

export const Asset = Type.Object({
  asset_id: Uuid,
  asset: Type.String(),
  asset_contract: Type.String(),
  issuer: Nullable(Type.String()),
  decimals: Type.Integer(),
  enabled: Type.Boolean(),
  totals: Type.Object({
    customers: Type.String(),
    suspense: Type.String(),
    fees: Type.String(),
    held: Type.String(),
    pool: Type.String({ description: 'What the pool should hold on-chain.' }),
  }),
});

export const UnlistedToken = Type.Object({
  token: Type.String(),
  claimed_asset: Nullable(Type.String()),
  events: Type.Integer(),
  last_amount: Nullable(Type.String()),
  last_from: Nullable(Type.String()),
  last_tx_hash: Type.String(),
  last_ledger: Type.Integer(),
  seen_at: Timestamp,
});

export const IgnoredEvent = Type.Object({
  event_id: Type.String(),
  token: Type.String(),
  claimed_asset: Nullable(Type.String()),
  amount: Nullable(Type.String()),
  from: Nullable(Type.String()),
  muxed_id: Nullable(Type.String()),
  tx_hash: Type.String(),
  ledger: Type.Integer(),
  closed_at: Timestamp,
});

export const Delivery = Type.Object({
  event_id: Type.String(),
  type: Type.String(),
  status: Type.Union([Type.Literal('pending'), Type.Literal('delivered'), Type.Literal('failed')]),
  attempts: Type.Integer(),
  last_status: Type.Union([Type.Integer(), Type.Null()]),
  last_error: Nullable(Type.String()),
  next_try_at: Nullable(Type.String()),
  created_at: Timestamp,
  data: Type.Record(Type.String(), Type.Unknown()),
});

export const Status = Type.Object({
  tenant: Type.Object({
    tenant_id: Uuid,
    name: Type.String(),
    account: Nullable(
      Type.String({
        description:
          'Pooled smart account, of a business made before it was retired; null for one whose customers hold their own.',
      }),
    ),
  }),
  network_passphrase: Type.String(),
  withdrawals: PauseState,
  ingestion: Type.Object({
    ledger: Type.Integer(),
    latest_ledger: Type.Union([Type.Integer(), Type.Null()]),
    lag: Type.Union([Type.Integer(), Type.Null()]),
    latest_closed_at: Nullable(
      Type.String({
        description:
          'When the latest ledger closed, according to the RPC. If that is long ago, the RPC ' +
          'is stuck, whatever the lag says.',
      }),
    ),
    polled_at: Nullable(Type.String()),
    error: Nullable(Type.String()),
  }),
  open: Type.Object({
    withdrawals: Type.Integer(),
    suspense: Type.Integer(),
    webhooks: Type.Integer(),
    failed_webhooks: Type.Integer(),
  }),
});

export const PublicPay = Type.Object({
  name: Type.String(),
  address_w: Type.String(),
  network_passphrase: Type.String(),
  assets: Type.Array(
    Type.Object({
      asset: Type.String(),
      asset_contract: Type.String(),
      issuer: Nullable(Type.String()),
      decimals: Type.Integer(),
    }),
  ),
});

// ---------------------------------------------------------------- accounts that customers hold

const ReturnUrl = Type.Optional(
  Type.String({
    minLength: 8,
    maxLength: 2_000,
    description:
      'Where the signing page sends the customer back to: https://, or http://localhost.',
  }),
);
const ExpiresIn = Type.Optional(
  Type.Integer({
    minimum: 60,
    maximum: 2_592_000,
    description:
      'How long the link works, in seconds. Set-up: 7 days unless said, 30 at most. Payment: an ' +
      'hour, 7 days at most. Backup device, allowance, or its end: a day, 7 days at most.',
  }),
);

export const CreateAccount = Type.Object(
  {
    external_ref: Type.String({ minLength: 1, maxLength: 255, description: 'Your own user ID.' }),
    return_url: ReturnUrl,
    expires_in: ExpiresIn,
  },
  { additionalProperties: false },
);

export const AskCustomer = Type.Object(
  { return_url: ReturnUrl, expires_in: ExpiresIn },
  { additionalProperties: false },
);

export const CreatePayment = Type.Object(
  {
    asset: Type.String({
      minLength: 1,
      maxLength: 120,
      description: 'USDC, USDC:G..., native, or the asset contract.',
    }),
    amount: Amount,
    destination: Type.String({
      minLength: 56,
      maxLength: 69,
      description: 'G, M, C or W address.',
    }),
    return_url: ReturnUrl,
    expires_in: ExpiresIn,
  },
  { additionalProperties: false },
);

const Url = Nullable(
  Type.String({
    description:
      'The link to send your customer to. In the answer to the call that made it, and nowhere ' +
      'else: only its hash is kept.',
  }),
);

export const Link = Type.Object({
  request_id: Uuid,
  kind: Type.String({ description: 'set_up or add_device.' }),
  account_id: Uuid,
  status: Type.String(),
  url: Url,
  return_url: Nullable(Type.String()),
  expires_at: Timestamp,
  created_at: Timestamp,
});

export const Account = Type.Object({
  account_id: Uuid,
  external_ref: Type.String(),
  status: Type.String({ description: 'waiting_for_customer, until they made it; then ready.' }),
  kind: Nullable(
    Type.String({ description: 'passkey (a smart account, C...) or wallet (their own G...).' }),
  ),
  address: Nullable(Type.String({ description: 'Theirs alone. Pay into it from anywhere.' })),
  deposit_address: Nullable(
    Type.String({
      description:
        'The address to give the customer, to be paid at: W... for a passkey account (its C... and their number), M... for a wallet (its G... and their number). What is paid there arrives in their account; deposits say the number.',
    }),
  ),
  muxed_id: Type.String({ description: "The customer's number at the business, a u64." }),
  set_up_at: Nullable(Timestamp),
  created_at: Timestamp,
});

export const CreatedAccount = Type.Object({ account: Account, set_up: Link });

export const Payment = Type.Object({
  payment_id: Uuid,
  account_id: Uuid,
  external_ref: Type.String({ description: 'Your own ID of the customer whose account it is.' }),
  asset: Type.String(),
  asset_contract: Type.String(),
  amount: Amount,
  destination: Type.String(),
  status: Type.String({
    description:
      'waiting for the customer; submitted; confirmed; or failed, declined, cancelled or expired.',
  }),
  url: Url,
  return_url: Nullable(Type.String()),
  tx_hash: Nullable(Type.String()),
  error: Nullable(Type.String()),
  network_fee: Nullable(
    Type.String({
      description:
        'What the customer paid back of the network fee, in stroops of XLM; null when you paid it.',
    }),
  ),
  expires_at: Timestamp,
  created_at: Timestamp,
  updated_at: Timestamp,
});

export const CreateAllowance = Type.Object(
  {
    asset: Type.String({
      minLength: 1,
      maxLength: 120,
      description: 'native, CODE:ISSUER, CODE, or the asset contract.',
    }),
    amount: Type.String({
      pattern: '^[1-9][0-9]{0,38}$',
      description: "The most of one payment, in the asset's smallest unit.",
    }),
    per_period: Type.Optional(
      Type.String({
        pattern: '^[1-9][0-9]{0,38}$',
        description: 'The most in any period: the amount unless said, and at least the amount.',
      }),
    ),
    period_seconds: Type.Integer({
      minimum: 3_600,
      maximum: 31_536_000,
      description: 'The period, in seconds: an hour to a year. 2592000 for 30 days.',
    }),
    destination: Type.String({
      minLength: 56,
      maxLength: 69,
      description:
        'The one address that it pays to: G, M, C or W. M and W count as their base address.',
    }),
    spender: Type.String({
      pattern: '^G[A-Z2-7]{55}$',
      description:
        'The public key of your ed25519 key, which signs what you take. Keep its secret yourself: ' +
        'MuxLedger never sees it.',
    }),
    valid_until: Type.Optional(
      Type.String({
        format: 'date-time',
        description:
          'When it ends by itself: an hour to ten years from now. Without it, it lasts until the ' +
          'customer ends it.',
      }),
    ),
    return_url: ReturnUrl,
    expires_in: ExpiresIn,
  },
  { additionalProperties: false },
);

export const Allowance = Type.Object({
  allowance_id: Uuid,
  account_id: Uuid,
  external_ref: Type.String({ description: 'Your own ID of the customer whose account it is.' }),
  status: Type.String({
    description:
      'waiting for the customer; submitted; active, its rule on the network; ended; or ' +
      'declined, failed, cancelled or expired.',
  }),
  url: Url,
  asset: Type.String(),
  asset_contract: Type.String(),
  amount: Amount,
  per_period: Amount,
  period_seconds: Type.Integer(),
  destination: Type.String(),
  spender: Type.String(),
  valid_until: Nullable(Timestamp),
  rule_id: Type.Union([Type.Integer(), Type.Null()], {
    description:
      "Its rule on the customer's account, once active: your key signs transfers under it.",
  }),
  tx_hash: Nullable(Type.String()),
  error: Nullable(Type.String()),
  ended_at: Nullable(Timestamp),
  end_tx_hash: Nullable(Type.String()),
  return_url: Nullable(Type.String()),
  expires_at: Timestamp,
  created_at: Timestamp,
  updated_at: Timestamp,
});

export const EndLink = Type.Object({
  request_id: Uuid,
  kind: Type.String({ description: 'end_allowance.' }),
  allowance_id: Uuid,
  account_id: Uuid,
  status: Type.String(),
  url: Url,
  return_url: Nullable(Type.String()),
  expires_at: Timestamp,
  created_at: Timestamp,
});

export const FeeAccount = Type.Object({
  address: Type.String(),
  balance: Type.String({ description: 'XLM, in stroops.' }),
  paid_by: Type.Union([Type.Literal('business'), Type.Literal('customer')], {
    description: 'Who pays the network fees of what your customers pay out.',
  }),
  created_at: Timestamp,
});

export const AccountBalance = Type.Object({
  asset: Type.String(),
  asset_contract: Type.String(),
  issuer: Nullable(Type.String()),
  decimals: Type.Integer(),
  balance: Amount,
  trustline: Type.Union([Type.Boolean(), Type.Null()], {
    description:
      'For a wallet account and an issued asset: whether it can hold it at all. Null otherwise.',
  }),
});

export const AccountDeposit = Type.Object({
  deposit_id: Uuid,
  account_id: Uuid,
  asset: Type.String(),
  asset_contract: Type.String(),
  amount: Amount,
  from: Nullable(Type.String({ description: 'Null when the issuer minted it.' })),
  to_muxed_id: Nullable(Type.String()),
  tx_hash: Type.String(),
  ledger: Type.Integer(),
  closed_at: Timestamp,
});
