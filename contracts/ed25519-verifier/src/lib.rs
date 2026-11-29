//! Stateless ed25519 verifier.
//!
//! Smart account signers of kind `Signer::External(verifier, public_key)` point
//! at this contract. It holds no state, has no admin and cannot be upgraded, so
//! one deployment can serve every pooled account on the network.
#![no_std]

use soroban_sdk::{contract, contractimpl, Bytes, BytesN, Env, Vec};
use stellar_accounts::verifiers::{ed25519, Verifier};

const DAY_IN_LEDGERS: u32 = 17_280;

#[contract]
pub struct Ed25519Verifier;

#[contractimpl]
impl Verifier for Ed25519Verifier {
    type KeyData = BytesN<32>;
    type SigData = BytesN<64>;

    /// Returns `true` or traps. ed25519 verification in the host panics on a bad
    /// signature, so there is no `false` path to forget to check.
    fn verify(e: &Env, hash: Bytes, key_data: BytesN<32>, sig_data: BytesN<64>) -> bool {
        // One deployment serves every account, and lives as long as somebody uses it.
        e.storage()
            .instance()
            .extend_ttl(30 * DAY_IN_LEDGERS, 60 * DAY_IN_LEDGERS);
        ed25519::verify(e, &hash, &key_data, &sig_data)
    }

    fn canonicalize_key(e: &Env, key_data: BytesN<32>) -> Bytes {
        ed25519::canonicalize_key(e, &key_data)
    }

    fn batch_canonicalize_key(e: &Env, key_data: Vec<BytesN<32>>) -> Vec<Bytes> {
        ed25519::batch_canonicalize_key(e, &key_data)
    }
}

#[cfg(test)]
mod test;
