//! m-of-n threshold policy for the pooled account's admin rule.
//!
//! A thin deployment of OpenZeppelin's `simple_threshold`. Nothing is added to
//! the enforcement logic on purpose: the admin path is the last line of defence,
//! so it is exactly the library's code.
#![no_std]

use soroban_sdk::{auth::Context, contract, contractimpl, Address, Env, Vec};
use stellar_accounts::{
    policies::{
        simple_threshold::{self, SimpleThresholdAccountParams},
        Policy,
    },
    smart_account::{ContextRule, Signer},
};

#[contract]
pub struct ThresholdPolicy;

#[contractimpl]
impl ThresholdPolicy {
    /// Current threshold of a rule.
    pub fn get_threshold(e: &Env, context_rule_id: u32, smart_account: Address) -> u32 {
        simple_threshold::get_threshold(e, context_rule_id, &smart_account)
    }

    /// Change the threshold. Must go through the account's `execute`: calling
    /// this directly would re-enter this contract from the account's
    /// `__check_auth`, which the host forbids.
    pub fn set_threshold(
        e: &Env,
        threshold: u32,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        simple_threshold::set_threshold(e, threshold, &context_rule, &smart_account)
    }
}

#[contractimpl]
impl Policy for ThresholdPolicy {
    type AccountParams = SimpleThresholdAccountParams;

    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        keep_alive(e);
        simple_threshold::enforce(
            e,
            &context,
            &authenticated_signers,
            &context_rule,
            &smart_account,
        )
    }

    fn install(
        e: &Env,
        install_params: SimpleThresholdAccountParams,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        simple_threshold::install(e, &install_params, &context_rule, &smart_account)
    }

    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        simple_threshold::uninstall(e, &context_rule, &smart_account)
    }
}

const DAY_IN_LEDGERS: u32 = 17_280;

/// One deployment serves every account, and lives as long as somebody uses it.
fn keep_alive(e: &Env) {
    e.storage()
        .instance()
        .extend_ttl(30 * DAY_IN_LEDGERS, 60 * DAY_IN_LEDGERS);
}
