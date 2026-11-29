//! # Pooled account
//!
//! One smart account per business (per environment). It holds every customer's
//! funds; who owns what is tracked off-chain by the MuxLedger ledger, keyed by
//! the 64-bit ID of the `W...` address the deposit was sent to.
//!
//! Built on OpenZeppelin `stellar-accounts`. The configuration is:
//!
//! | Rule | Scope                 | Signers        | Policy                |
//! |------|-----------------------|----------------|-----------------------|
//! | 0    | `Default` (anything)  | business admins| m-of-n threshold      |
//! | 1..n | `CallContract(token)` | operator key   | payout policy (caps)  |
//!
//! The operator can only `transfer` an allow-listed token within on-chain caps.
//! Everything else - signers, rules, limits, upgrades, any other call - needs the
//! admin threshold, whose keys never touch the MuxLedger server.
//!
//! ## What this contract adds to the library
//!
//! 1. A constructor that installs the rules atomically with deployment, so there
//!    is no window in which the account exists unconfigured.
//! 2. The admin rule (ID 0) cannot be removed or given an expiry. The library
//!    allows both and documents that doing so locks the account, and here every
//!    customer's funds with it, permanently.
//! 3. The operator key may not double as an admin key.
//! 4. Admin-gated `upgrade`.
#![no_std]

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl,
    crypto::Hash,
    panic_with_error, Address, BytesN, ContractExecutable, Env, Map, String, Symbol, Val, Vec,
};
use stellar_accounts::smart_account::{
    self, AuthDigestPreimage, AuthPayload, ContextRule, ContextRuleType, ExecutionEntryPoint,
    Signer, SmartAccount, SmartAccountError, SMART_ACCOUNT_EXTEND_AMOUNT,
    SMART_ACCOUNT_TTL_THRESHOLD,
};

/// ID of the admin rule. Rule IDs start at 0 and the constructor creates this
/// rule first.
pub const ADMIN_RULE_ID: u32 = 0;

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PooledAccountError {
    /// The account must have at least one admin.
    NoAdmins = 5000,
    /// The account must have an operator when payout rules are configured.
    NoOperator = 5001,
    /// The operator key is also an admin key.
    OperatorIsAdmin = 5002,
    /// A payout rule without a policy would give the operator unlimited access.
    PayoutRuleWithoutPolicy = 5003,
    /// The admin rule cannot be removed or expire.
    AdminRuleProtected = 5004,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Upgraded {
    pub wasm_hash: BytesN<32>,
}

#[contract]
pub struct PooledAccount;

#[contractimpl]
impl PooledAccount {
    /// Deploys a fully configured account.
    ///
    /// * `admins`, `admin_policies` - signers and policies of the admin rule,
    ///   normally `{threshold_policy: {threshold: m}}`. Without a policy all
    ///   admins must sign.
    /// * `operators` - signers of every payout rule.
    /// * `payouts` - for each allow-listed token, the policies of its payout rule,
    ///   normally `{payout_policy: PayoutPolicyParams}`.
    pub fn __constructor(
        e: &Env,
        admins: Vec<Signer>,
        admin_policies: Map<Address, Val>,
        operators: Vec<Signer>,
        payouts: Map<Address, Map<Address, Val>>,
    ) {
        if admins.is_empty() {
            panic_with_error!(e, PooledAccountError::NoAdmins);
        }
        if !payouts.is_empty() && operators.is_empty() {
            panic_with_error!(e, PooledAccountError::NoOperator);
        }
        for operator in operators.iter() {
            if admins.contains(&operator) {
                panic_with_error!(e, PooledAccountError::OperatorIsAdmin);
            }
        }

        smart_account::add_context_rule(
            e,
            &ContextRuleType::Default,
            &String::from_str(e, "admin"),
            None,
            &admins,
            &admin_policies,
        );

        for (token, policies) in payouts.iter() {
            if policies.is_empty() {
                panic_with_error!(e, PooledAccountError::PayoutRuleWithoutPolicy);
            }
            smart_account::add_context_rule(
                e,
                &ContextRuleType::CallContract(token),
                &String::from_str(e, "payout"),
                None,
                &operators,
                &policies,
            );
        }
    }

    /// Replace the contract code. Admin threshold only.
    pub fn upgrade(e: &Env, new_wasm_hash: BytesN<32>) {
        e.current_contract_address().require_auth();
        e.deployer()
            .update_current_contract(ContractExecutable::Wasm(new_wasm_hash.clone()));
        Upgraded {
            wasm_hash: new_wasm_hash,
        }
        .publish(e);
    }
}

#[contractimpl]
impl CustomAccountInterface for PooledAccount {
    type Error = SmartAccountError;
    type Signature = AuthPayload;

    fn __check_auth(
        e: Env,
        signature_payload: Hash<32>,
        signatures: AuthPayload,
        auth_contexts: Vec<Context>,
    ) -> Result<(), SmartAccountError> {
        e.storage()
            .instance()
            .extend_ttl(SMART_ACCOUNT_TTL_THRESHOLD, SMART_ACCOUNT_EXTEND_AMOUNT);
        smart_account::do_check_auth(&e, &signature_payload, &signatures, &auth_contexts)
    }
}

#[contractimpl(contracttrait)]
impl SmartAccount for PooledAccount {
    fn remove_context_rule(e: &Env, context_rule_id: u32) {
        if context_rule_id == ADMIN_RULE_ID {
            panic_with_error!(e, PooledAccountError::AdminRuleProtected);
        }
        e.current_contract_address().require_auth();
        smart_account::remove_context_rule(e, context_rule_id);
    }

    fn update_context_rule_valid_until(
        e: &Env,
        context_rule_id: u32,
        valid_until: Option<u32>,
    ) -> ContextRule {
        if context_rule_id == ADMIN_RULE_ID && valid_until.is_some() {
            panic_with_error!(e, PooledAccountError::AdminRuleProtected);
        }
        e.current_contract_address().require_auth();
        smart_account::update_context_rule_valid_until(e, context_rule_id, valid_until)
    }
}

/// Lets admins reconfigure policies *through* the account. Needed for
/// `ThresholdPolicy::set_threshold`: called directly it would be re-entered by the
/// account's own `__check_auth`.
#[contractimpl(contracttrait)]
impl ExecutionEntryPoint for PooledAccount {}

#[cfg(test)]
mod test;
