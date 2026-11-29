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
//! The library lets the admins do anything, including things that lock the
//! account for good and every customer's money with it, and things that take the
//! limits off the operator. Here they can do anything *else*:
//!
//! 1. A constructor installs the rules with the deployment, so the account never
//!    exists unconfigured.
//! 2. Rule 0 cannot be removed or expire, and always has the one policy it was
//!    deployed with. Its signers and its threshold can change, and after every
//!    change that could affect them the contract checks that the admins can still
//!    reach the threshold.
//! 3. Every other rule is about one Stellar asset, has at least one signer and one
//!    policy, and keeps at least one policy. So nothing but rule 0 can ever act on
//!    this account, or on a policy that guards it.
//! 4. A signer cannot be an admin and an operator.
//! 5. New code must be shown to run as one of these accounts before `upgrade`
//!    switches to it.
//! 6. Any one guardian can `freeze` the account: from then on only the admins can
//!    act. Guardians can do nothing else, and only the admins can `unfreeze`.
#![no_std]

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    panic_with_error, Address, BytesN, ContractExecutable, Env, Executable, Map, String, Symbol,
    Val, Vec,
};
use stellar_accounts::smart_account::{
    self, AuthDigestPreimage, AuthPayload, ContextRule, ContextRuleType, ExecutionEntryPoint,
    Signer, SmartAccount, SmartAccountError, SMART_ACCOUNT_EXTEND_AMOUNT,
    SMART_ACCOUNT_TTL_THRESHOLD,
};

/// ID of the admin rule. Rule IDs start at 0 and the constructor creates this
/// rule first.
pub const ADMIN_RULE_ID: u32 = 0;
/// More would not make anybody safer.
pub const MAX_GUARDIANS: u32 = 16;

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PooledAccountError {
    /// The account must have at least one admin.
    NoAdmins = 5000,
    /// A payout rule must have at least one signer.
    NoOperator = 5001,
    /// A signer cannot be an admin and an operator.
    OperatorIsAdmin = 5002,
    /// A payout rule without a policy would give the operator unlimited access.
    PayoutRuleWithoutPolicy = 5003,
    /// The admin rule cannot be removed, expire, or change its policy.
    AdminRuleProtected = 5004,
    /// The admins could not reach their threshold any more.
    AdminsCouldNotSign = 5005,
    /// Rules other than the admins' are about one Stellar asset each.
    OnlyStellarAssets = 5006,
    /// The account is frozen. Only the admins can act.
    Frozen = 5007,
    /// Not a guardian.
    NotGuardian = 5008,
    /// Too many guardians.
    TooManyGuardians = 5009,
    /// The canary does not run the new code, or is not one of these accounts.
    UpgradeNotProven = 5010,
}

#[contracttype]
enum DataKey {
    Guardians,
    Frozen,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Upgraded {
    pub wasm_hash: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FrozenBy {
    #[topic]
    pub guardian: Address,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Unfrozen {}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GuardiansChanged {
    pub guardians: Vec<Address>,
}

/// What this contract has to know of the policy on the admin rule.
#[contractclient(name = "ThresholdClient")]
#[allow(dead_code)]
trait Threshold {
    fn get_threshold(e: Env, context_rule_id: u32, smart_account: Address) -> u32;
}

/// What new code has to answer before this account switches to it.
#[contractclient(name = "CanaryClient")]
#[allow(dead_code)]
trait Canary {
    fn get_context_rule(e: Env, context_rule_id: u32) -> ContextRule;
    fn frozen(e: Env) -> bool;
}

#[contract]
pub struct PooledAccount;

#[contractimpl]
impl PooledAccount {
    /// Deploys a fully configured account.
    ///
    /// * `admins`, `admin_policies` - signers and the one policy of the admin rule,
    ///   `{threshold_policy: {threshold: m}}`.
    /// * `operators` - signers of every payout rule.
    /// * `payouts` - for each allow-listed token, the policies of its payout rule,
    ///   normally `{payout_policy: PayoutPolicyParams}`.
    /// * `guardians` - who can freeze the account.
    pub fn __constructor(
        e: &Env,
        admins: Vec<Signer>,
        admin_policies: Map<Address, Val>,
        operators: Vec<Signer>,
        payouts: Map<Address, Map<Address, Val>>,
        guardians: Vec<Address>,
    ) {
        if admins.is_empty() {
            panic_with_error!(e, PooledAccountError::NoAdmins);
        }
        smart_account::add_context_rule(
            e,
            &ContextRuleType::Default,
            &String::from_str(e, "admin"),
            None,
            &admins,
            &admin_policies,
        );
        assert_admins_can_sign(e);

        for (token, policies) in payouts.iter() {
            let rule = ContextRuleType::CallContract(token);
            assert_payout_rule(e, &rule, &operators, policies.is_empty());
            smart_account::add_context_rule(
                e,
                &rule,
                &String::from_str(e, "payout"),
                None,
                &operators,
                &policies,
            );
        }
        store_guardians(e, &guardians);
    }

    /// Replaces the contract code. Admins only.
    ///
    /// Code that cannot authenticate its admins locks the account, and no later
    /// upgrade can repair that. So some contract must already run the new code
    /// and answer like one of these accounts. Deploy one with the same admins and
    /// try an admin operation on it first.
    pub fn upgrade(e: &Env, new_wasm_hash: BytesN<32>, canary: Address) {
        e.current_contract_address().require_auth();
        if canary.executable() != Some(Executable::Wasm(new_wasm_hash.clone())) {
            panic_with_error!(e, PooledAccountError::UpgradeNotProven);
        }
        let running = CanaryClient::new(e, &canary);
        let admins = running.get_context_rule(&ADMIN_RULE_ID);
        if admins.context_type != ContextRuleType::Default
            || admins.signers.is_empty()
            || running.frozen()
        {
            panic_with_error!(e, PooledAccountError::UpgradeNotProven);
        }
        e.deployer()
            .update_current_contract(ContractExecutable::Wasm(new_wasm_hash.clone()));
        Upgraded {
            wasm_hash: new_wasm_hash,
        }
        .publish(e);
    }

    /// Takes every power from everyone but the admins. Any one guardian.
    pub fn freeze(e: &Env, guardian: Address) {
        guardian.require_auth();
        if !Self::guardians(e).contains(&guardian) {
            panic_with_error!(e, PooledAccountError::NotGuardian);
        }
        e.storage().instance().set(&DataKey::Frozen, &true);
        FrozenBy { guardian }.publish(e);
    }

    /// Gives it back. Admins only.
    pub fn unfreeze(e: &Env) {
        e.current_contract_address().require_auth();
        e.storage().instance().remove(&DataKey::Frozen);
        Unfrozen {}.publish(e);
    }

    pub fn frozen(e: &Env) -> bool {
        e.storage().instance().has(&DataKey::Frozen)
    }

    pub fn guardians(e: &Env) -> Vec<Address> {
        e.storage()
            .instance()
            .get(&DataKey::Guardians)
            .unwrap_or(Vec::new(e))
    }

    /// Replaces the guardians. Admins only.
    pub fn set_guardians(e: &Env, guardians: Vec<Address>) {
        e.current_contract_address().require_auth();
        store_guardians(e, &guardians);
    }
}

fn store_guardians(e: &Env, guardians: &Vec<Address>) {
    if guardians.len() > MAX_GUARDIANS {
        panic_with_error!(e, PooledAccountError::TooManyGuardians);
    }
    e.storage().instance().set(&DataKey::Guardians, guardians);
    GuardiansChanged {
        guardians: guardians.clone(),
    }
    .publish(e);
}

/// Whatever just happened: rule 0 has the one policy it was deployed with, and the
/// admins it lists can reach its threshold.
fn assert_admins_can_sign(e: &Env) {
    let rule = smart_account::get_context_rule(e, ADMIN_RULE_ID);
    if rule.policies.len() != 1 {
        panic_with_error!(e, PooledAccountError::AdminsCouldNotSign);
    }
    let needed = ThresholdClient::new(e, &rule.policies.get_unchecked(0))
        .get_threshold(&ADMIN_RULE_ID, &e.current_contract_address());
    if needed == 0 || needed > rule.signers.len() {
        panic_with_error!(e, PooledAccountError::AdminsCouldNotSign);
    }
}

/// What every rule but the admins' has to look like.
fn assert_payout_rule(
    e: &Env,
    context_type: &ContextRuleType,
    signers: &Vec<Signer>,
    without_policy: bool,
) {
    match context_type {
        ContextRuleType::CallContract(token)
            if token.executable() == Some(Executable::StellarAsset) => {}
        _ => panic_with_error!(e, PooledAccountError::OnlyStellarAssets),
    }
    if signers.is_empty() {
        panic_with_error!(e, PooledAccountError::NoOperator);
    }
    if without_policy {
        panic_with_error!(e, PooledAccountError::PayoutRuleWithoutPolicy);
    }
    assert_not_admins(e, signers);
}

/// None of these is an admin, nor the key of an admin behind another verifier.
fn assert_not_admins(e: &Env, signers: &Vec<Signer>) {
    let admins = smart_account::get_context_rule(e, ADMIN_RULE_ID).signers;
    for signer in signers.iter() {
        for admin in admins.iter() {
            let same_key = match (&signer, &admin) {
                (Signer::External(_, key), Signer::External(_, admin_key)) => key == admin_key,
                _ => signer == admin,
            };
            if same_key {
                panic_with_error!(e, PooledAccountError::OperatorIsAdmin);
            }
        }
    }
}

/// A new signer of a rule: not an admin if the rule is an operator's, and not known
/// as an operator if the rule is the admins'.
fn assert_new_signers(e: &Env, context_rule_id: u32, signers: &Vec<Signer>) {
    if context_rule_id != ADMIN_RULE_ID {
        return assert_not_admins(e, signers);
    }
    let admins = smart_account::get_context_rule(e, ADMIN_RULE_ID).signers;
    for signer in signers.iter() {
        // Signers are registered per account. One that is registered and not an
        // admin belongs to some other rule.
        if !admins.contains(&signer) && is_registered(e, &signer) {
            panic_with_error!(e, PooledAccountError::OperatorIsAdmin);
        }
    }
}

fn is_registered(e: &Env, signer: &Signer) -> bool {
    use smart_account::SmartAccountStorageKey;
    use soroban_sdk::xdr::ToXdr;
    let hash = e.crypto().sha256(&signer.clone().to_xdr(e)).to_bytes();
    e.storage()
        .persistent()
        .has(&SmartAccountStorageKey::SignerLookup(hash))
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
        let only_admins = |id: u32| id == ADMIN_RULE_ID;
        if PooledAccount::frozen(&e) && !signatures.context_rule_ids.iter().all(only_admins) {
            panic_with_error!(&e, PooledAccountError::Frozen);
        }
        smart_account::do_check_auth(&e, &signature_payload, &signatures, &auth_contexts)
    }
}

#[contractimpl(contracttrait)]
impl SmartAccount for PooledAccount {
    fn add_context_rule(
        e: &Env,
        context_type: ContextRuleType,
        name: String,
        valid_until: Option<u32>,
        signers: Vec<Signer>,
        policies: Map<Address, Val>,
    ) -> ContextRule {
        e.current_contract_address().require_auth();
        assert_payout_rule(e, &context_type, &signers, policies.is_empty());
        smart_account::add_context_rule(e, &context_type, &name, valid_until, &signers, &policies)
    }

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

    fn add_signer(e: &Env, context_rule_id: u32, signer: Signer) -> u32 {
        e.current_contract_address().require_auth();
        assert_new_signers(e, context_rule_id, &Vec::from_array(e, [signer.clone()]));
        smart_account::add_signer(e, context_rule_id, &signer)
    }

    fn remove_signer(e: &Env, context_rule_id: u32, signer_id: u32) {
        e.current_contract_address().require_auth();
        smart_account::remove_signer(e, context_rule_id, signer_id);
        if context_rule_id == ADMIN_RULE_ID {
            assert_admins_can_sign(e);
        } else if smart_account::get_context_rule(e, context_rule_id)
            .signers
            .is_empty()
        {
            panic_with_error!(e, PooledAccountError::NoOperator);
        }
    }

    fn add_policy(e: &Env, context_rule_id: u32, policy: Address, install_param: Val) -> u32 {
        if context_rule_id == ADMIN_RULE_ID {
            panic_with_error!(e, PooledAccountError::AdminRuleProtected);
        }
        e.current_contract_address().require_auth();
        smart_account::add_policy(e, context_rule_id, &policy, install_param)
    }

    fn remove_policy(e: &Env, context_rule_id: u32, policy_id: u32) {
        if context_rule_id == ADMIN_RULE_ID {
            panic_with_error!(e, PooledAccountError::AdminRuleProtected);
        }
        e.current_contract_address().require_auth();
        smart_account::remove_policy(e, context_rule_id, policy_id);
        // To replace a policy, add the new one first.
        if smart_account::get_context_rule(e, context_rule_id)
            .policies
            .is_empty()
        {
            panic_with_error!(e, PooledAccountError::PayoutRuleWithoutPolicy);
        }
    }
}

/// Lets admins reconfigure policies *through* the account. Needed for
/// `ThresholdPolicy::set_threshold`: called directly it would be re-entered by the
/// account's own `__check_auth`.
#[contractimpl(contracttrait)]
impl ExecutionEntryPoint for PooledAccount {
    fn execute(e: &Env, target: Address, target_fn: Symbol, target_args: Vec<Val>) {
        e.current_contract_address().require_auth();
        let admin_policy = smart_account::get_context_rule(e, ADMIN_RULE_ID)
            .policies
            .get_unchecked(0);
        if target == admin_policy && target_fn != Symbol::new(e, "set_threshold") {
            panic_with_error!(e, PooledAccountError::AdminRuleProtected);
        }
        e.invoke_contract::<Val>(&target, &target_fn, target_args);
        // `set_threshold` believes whatever rule the caller passes to it.
        assert_admins_can_sign(e);
    }
}

#[cfg(test)]
mod test;
