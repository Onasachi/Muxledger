//! Makes a call that an account approved, and pays back the network fee that somebody else paid
//! for it, with one authorization of the account: neither happens without the other.
//!
//! A smart account cannot be the source of a transaction, so somebody else submits its
//! transactions and pays their network fees. When its owner is to bear those fees, the account
//! approves this call: the fee, to whom, and the call itself are all in what it signs. The
//! forwarder holds nothing, has no admin and keeps no state.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, panic_with_error, token, Address, Env, Symbol, Val, Vec,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum FeeForwarderError {
    /// A fee cannot be negative.
    NegativeFee = 4201,
}

#[contract]
pub struct FeeForwarder;

#[contractimpl]
impl FeeForwarder {
    /// Pays `fee` of `fee_token` from `payer` to `collector`, then calls `function` of `target`
    /// with `args`, and returns what that returns. `payer` approves all of it at once.
    #[allow(clippy::too_many_arguments)]
    pub fn forward(
        e: Env,
        payer: Address,
        fee_token: Address,
        fee: i128,
        collector: Address,
        target: Address,
        function: Symbol,
        args: Vec<Val>,
    ) -> Val {
        if fee < 0 {
            panic_with_error!(&e, FeeForwarderError::NegativeFee);
        }
        payer.require_auth();
        if fee > 0 {
            token::TokenClient::new(&e, &fee_token).transfer(&payer, &collector, &fee);
        }
        e.invoke_contract::<Val>(&target, &function, args)
    }
}

#[cfg(test)]
mod test;
