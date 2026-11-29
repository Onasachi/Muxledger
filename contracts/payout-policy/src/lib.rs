//! # Payout policy
//!
//! Bounds what the MuxLedger operator key can do with one token of one pooled
//! account. It is attached to a `CallContract(token)` context rule and enforces,
//! on-chain:
//!
//! * **transfer only** - any other function (`approve`, `burn`,
//!   `transfer_from`, ...) is refused;
//! * **from the pool only** - `from` must be the smart account itself, and the
//!   money must go somewhere else;
//! * **per-transfer cap** - no single transfer above `max_per_transfer`;
//! * **rolling cap** - no more than `max_per_window` in any `window_seconds`;
//! * **destination allow-list** (optional) - for treasury sweep rules;
//! * **all rule signers present** - policies on a rule take over signer
//!   validation from the account, so a policy that forgets this check lets
//!   *anyone* through.
//!
//! The point: a fully compromised MuxLedger server can drain at most
//! `max_per_window` before humans react, because the limit does not live on the
//! server.
//!
//! ## Why not OpenZeppelin `spending_limit`?
//!
//! * It has no per-transfer cap.
//! * It stores one history entry per transfer and caps the history at 815
//!   entries, so a rule stops paying out after 815 transfers per window.
//! * Its window is counted in ledgers. Since CAP-88 ledgers can close less than
//!   a second apart, so a ledger-denominated "day" silently becomes shorter (and
//!   the limit silently larger) whenever the network speeds up.
//!
//! This policy keeps a fixed number of time buckets, so storage and cost are
//! constant no matter how many transfers happen, and the window is wall-clock.
//!
//! ## Window semantics
//!
//! The window is split into [`BUCKETS`] equal buckets. The sum covers the current
//! (partial) bucket plus the previous [`BUCKETS`] full ones, i.e. *at least*
//! `window_seconds` and at most one bucket more. Rounding is therefore always in
//! the conservative direction: the policy may refuse a transfer up to one bucket
//! early, but can never allow more than `max_per_window` inside a true rolling
//! window.
//!
//! Limits belong to a rule. An account with two rules for one token can pay out up
//! to both, and a rule that is replaced starts with nothing spent. Only the admins
//! can do either.
//!
//! The contract has no admin and cannot be upgraded. State is keyed by
//! `(smart_account, context_rule_id)`, so a single deployment is shared, and is
//! kept from being archived by whoever uses it.
#![no_std]

use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    symbol_short, Address, Env, MuxedAddress, TryFromVal, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, ContextRuleType, Signer},
};

/// Number of buckets the rolling window is divided into.
pub const BUCKETS: u64 = 24;
/// Upper bound on the allow-list, so a policy entry stays far below the
/// network's contract data entry size limit.
pub const MAX_DESTINATIONS: u32 = 64;
/// Shortest window. Anything shorter than an hour is a mistake in the unit.
pub const MIN_WINDOW_SECONDS: u64 = 3_600;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_EXTEND: u32 = 30 * DAY_IN_LEDGERS;
const TTL_THRESHOLD: u32 = TTL_EXTEND - DAY_IN_LEDGERS;
/// Of this contract's own code, which is much larger. Extended once a month.
const SHARED_TTL_EXTEND: u32 = 60 * DAY_IN_LEDGERS;
const SHARED_TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PayoutPolicyError {
    /// No policy installed for this account and rule.
    NotInstalled = 4000,
    /// Policy already installed for this account and rule.
    AlreadyInstalled = 4001,
    /// Caps or window are not usable.
    InvalidParams = 4002,
    /// Only `CallContract` rules are supported: limits are per token.
    OnlyCallContractAllowed = 4003,
    /// The call is not a well-formed `transfer` out of the smart account.
    NotAllowed = 4004,
    /// Not every signer of the rule authenticated.
    MissingSigner = 4005,
    /// Amount is zero or negative.
    InvalidAmount = 4006,
    /// Amount is above the per-transfer cap.
    TransferLimitExceeded = 4007,
    /// Amount does not fit in what is left of the rolling window.
    WindowLimitExceeded = 4008,
    /// Destination is not on the allow-list.
    DestinationNotAllowed = 4009,
    /// The allow-list is larger than `MAX_DESTINATIONS`.
    TooManyDestinations = 4010,
}

/// Installation parameters.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PayoutPolicyParams {
    /// Largest single transfer, in the token's smallest unit.
    pub max_per_transfer: i128,
    /// Largest total over the rolling window, in the token's smallest unit.
    pub max_per_window: i128,
    /// Length of the rolling window in seconds (86400 for a day).
    pub window_seconds: u64,
    /// Allowed base addresses. Empty means any destination.
    pub allowed_destinations: Vec<Address>,
}

/// Amount spent during one time bucket.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Bucket {
    pub index: u64,
    pub spent: i128,
}

/// Stored state of one installation.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PayoutPolicyData {
    pub params: PayoutPolicyParams,
    pub buckets: Vec<Bucket>,
}

/// Read-only view used by MuxLedger to pre-check a payout *before* it releases a
/// signature.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PayoutPolicyStatus {
    pub max_per_transfer: i128,
    pub max_per_window: i128,
    pub window_seconds: u64,
    pub spent_in_window: i128,
    pub remaining_in_window: i128,
    pub allowed_destinations: Vec<Address>,
}

#[contracttype]
pub enum StorageKey {
    Policy(Address, u32),
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PayoutPolicyInstalled {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub params: PayoutPolicyParams,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PayoutPolicyChanged {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub params: PayoutPolicyParams,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PayoutPolicyUninstalled {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PayoutEnforced {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub amount: i128,
    pub spent_in_window: i128,
}

#[contract]
pub struct PayoutPolicy;

#[contractimpl]
impl PayoutPolicy {
    /// Limits and current usage. Does not change state beyond extending TTL.
    pub fn status(e: &Env, smart_account: Address, context_rule_id: u32) -> PayoutPolicyStatus {
        let data = load(e, &smart_account, context_rule_id);
        let spent = spent_in_window(e, &data);
        PayoutPolicyStatus {
            remaining_in_window: remaining(data.params.max_per_window, spent),
            max_per_transfer: data.params.max_per_transfer,
            max_per_window: data.params.max_per_window,
            window_seconds: data.params.window_seconds,
            spent_in_window: spent,
            allowed_destinations: data.params.allowed_destinations,
        }
    }

    /// Replace the limits. Requires the smart account, which for anything but a
    /// token `transfer` means the admin threshold.
    ///
    /// Usage is preserved: changing limits never resets what was already spent.
    /// When the window length changes, whatever still counts in the old window is
    /// carried into the current bucket of the new one. A window that was shorter
    /// has forgotten what happened before it, and lengthening does not bring that
    /// back.
    pub fn set_params(
        e: &Env,
        smart_account: Address,
        context_rule_id: u32,
        params: PayoutPolicyParams,
    ) {
        smart_account.require_auth();
        validate(e, &params);

        let mut data = load(e, &smart_account, context_rule_id);
        if data.params.window_seconds != params.window_seconds {
            let spent = spent_in_window(e, &data);
            let mut buckets = Vec::new(e);
            if spent > 0 {
                buckets.push_back(Bucket {
                    index: bucket_index(e, params.window_seconds),
                    spent,
                });
            }
            data.buckets = buckets;
        }
        data.params = params.clone();
        store(e, &smart_account, context_rule_id, &data);

        PayoutPolicyChanged {
            smart_account,
            context_rule_id,
            params,
        }
        .publish(e);
    }
}

#[contractimpl]
impl Policy for PayoutPolicy {
    type AccountParams = PayoutPolicyParams;

    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        // Only the account itself may consume its own limits.
        smart_account.require_auth();
        e.storage()
            .instance()
            .extend_ttl(SHARED_TTL_THRESHOLD, SHARED_TTL_EXTEND);

        // Rules that carry policies hand signer validation over to them, so this
        // check is what makes the operator signature mandatory.
        if context_rule.signers.is_empty()
            || authenticated_signers.len() != context_rule.signers.len()
        {
            panic_with_error!(e, PayoutPolicyError::MissingSigner);
        }

        let Context::Contract(ContractContext {
            contract,
            fn_name,
            args,
        }) = context
        else {
            panic_with_error!(e, PayoutPolicyError::NotAllowed)
        };
        if context_rule.context_type != ContextRuleType::CallContract(contract)
            || fn_name != symbol_short!("transfer")
            || args.len() != 3
        {
            panic_with_error!(e, PayoutPolicyError::NotAllowed);
        }

        let from = Address::try_from_val(e, &args.get_unchecked(0))
            .unwrap_or_else(|_| panic_with_error!(e, PayoutPolicyError::NotAllowed));
        if from != smart_account {
            panic_with_error!(e, PayoutPolicyError::NotAllowed);
        }

        // `MuxedAddress` also accepts a plain address. It covers G and C, and the
        // muxed M (Protocol 23) and W (Protocol 30) forms.
        let to = MuxedAddress::try_from_val(e, &args.get_unchecked(1))
            .unwrap_or_else(|_| panic_with_error!(e, PayoutPolicyError::NotAllowed))
            .address();
        // A payment to itself moves nothing, and would credit whoever its ID names.
        if to == smart_account {
            panic_with_error!(e, PayoutPolicyError::NotAllowed);
        }

        let amount = i128::try_from_val(e, &args.get_unchecked(2))
            .unwrap_or_else(|_| panic_with_error!(e, PayoutPolicyError::NotAllowed));
        if amount <= 0 {
            panic_with_error!(e, PayoutPolicyError::InvalidAmount);
        }

        let mut data = load(e, &smart_account, context_rule.id);

        if amount > data.params.max_per_transfer {
            panic_with_error!(e, PayoutPolicyError::TransferLimitExceeded);
        }
        if !data.params.allowed_destinations.is_empty()
            && !data.params.allowed_destinations.contains(&to)
        {
            panic_with_error!(e, PayoutPolicyError::DestinationNotAllowed);
        }

        let spent = spent_in_window(e, &data);
        if amount > remaining(data.params.max_per_window, spent) {
            panic_with_error!(e, PayoutPolicyError::WindowLimitExceeded);
        }

        record(e, &mut data, amount);
        store(e, &smart_account, context_rule.id, &data);

        PayoutEnforced {
            smart_account,
            context_rule_id: context_rule.id,
            amount,
            spent_in_window: spent + amount,
        }
        .publish(e);
    }

    fn install(
        e: &Env,
        install_params: PayoutPolicyParams,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();

        if !matches!(context_rule.context_type, ContextRuleType::CallContract(_)) {
            panic_with_error!(e, PayoutPolicyError::OnlyCallContractAllowed);
        }
        // A rule without signers could never satisfy `enforce`; refuse it up
        // front instead of leaving a rule that looks configured but is dead.
        if context_rule.signers.is_empty() {
            panic_with_error!(e, PayoutPolicyError::MissingSigner);
        }
        validate(e, &install_params);

        let key = StorageKey::Policy(smart_account.clone(), context_rule.id);
        if e.storage().persistent().has(&key) {
            panic_with_error!(e, PayoutPolicyError::AlreadyInstalled);
        }

        let data = PayoutPolicyData {
            params: install_params.clone(),
            buckets: Vec::new(e),
        };
        store(e, &smart_account, context_rule.id, &data);

        PayoutPolicyInstalled {
            smart_account,
            context_rule_id: context_rule.id,
            params: install_params,
        }
        .publish(e);
    }

    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();

        let key = StorageKey::Policy(smart_account.clone(), context_rule.id);
        if !e.storage().persistent().has(&key) {
            panic_with_error!(e, PayoutPolicyError::NotInstalled);
        }
        e.storage().persistent().remove(&key);

        PayoutPolicyUninstalled {
            smart_account,
            context_rule_id: context_rule.id,
        }
        .publish(e);
    }
}

// ################## HELPERS ##################

fn validate(e: &Env, params: &PayoutPolicyParams) {
    if params.max_per_transfer <= 0
        || params.max_per_window <= 0
        || params.max_per_transfer > params.max_per_window
        || params.window_seconds < MIN_WINDOW_SECONDS
    {
        panic_with_error!(e, PayoutPolicyError::InvalidParams);
    }
    if params.allowed_destinations.len() > MAX_DESTINATIONS {
        panic_with_error!(e, PayoutPolicyError::TooManyDestinations);
    }
}

fn load(e: &Env, smart_account: &Address, context_rule_id: u32) -> PayoutPolicyData {
    let key = StorageKey::Policy(smart_account.clone(), context_rule_id);
    let data = e
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| panic_with_error!(e, PayoutPolicyError::NotInstalled));
    e.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
    data
}

fn store(e: &Env, smart_account: &Address, context_rule_id: u32, data: &PayoutPolicyData) {
    let key = StorageKey::Policy(smart_account.clone(), context_rule_id);
    e.storage().persistent().set(&key, data);
    e.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
}

/// Width of one bucket, rounded up so that `BUCKETS` of them always cover the
/// whole window.
fn bucket_seconds(window_seconds: u64) -> u64 {
    window_seconds.div_ceil(BUCKETS)
}

fn bucket_index(e: &Env, window_seconds: u64) -> u64 {
    e.ledger().timestamp() / bucket_seconds(window_seconds)
}

/// Oldest bucket index that still counts.
fn oldest_index(current: u64) -> u64 {
    current.saturating_sub(BUCKETS)
}

fn spent_in_window(e: &Env, data: &PayoutPolicyData) -> i128 {
    let oldest = oldest_index(bucket_index(e, data.params.window_seconds));
    data.buckets
        .iter()
        .filter(|b| b.index >= oldest)
        // Each addend was checked against the cap when it was recorded, but the
        // cap may have been raised since; saturate instead of trapping so a
        // pathological configuration cannot brick the rule.
        .fold(0i128, |sum, b| sum.saturating_add(b.spent))
}

/// What is left, never negative (the cap may have been lowered below usage).
fn remaining(max_per_window: i128, spent: i128) -> i128 {
    (max_per_window - spent).max(0)
}

/// Adds `amount` to the current bucket and drops expired ones. The vector holds
/// at most `BUCKETS + 1` entries.
fn record(e: &Env, data: &mut PayoutPolicyData, amount: i128) {
    let current = bucket_index(e, data.params.window_seconds);
    let oldest = oldest_index(current);

    let mut kept = Vec::new(e);
    let mut merged = false;
    for mut bucket in data.buckets.iter() {
        if bucket.index < oldest {
            continue;
        }
        if bucket.index == current {
            bucket.spent += amount;
            merged = true;
        }
        kept.push_back(bucket);
    }
    if !merged {
        kept.push_back(Bucket {
            index: current,
            spent: amount,
        });
    }
    data.buckets = kept;
}

#[cfg(test)]
mod test;
