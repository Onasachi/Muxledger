//! Stateless WebAuthn verifier: passkeys as the signers of an account.
//!
//! Signers of kind `Signer::External(verifier, key_data)` point at this contract. `key_data` is
//!
//! * the passkey's public key, uncompressed P-256 (65 bytes),
//! * the SHA-256 of the domain that the passkey belongs to (32 bytes), and
//! * optionally its credential ID, for the signing page to find it again (ignored here).
//!
//! The signature comes as the XDR of [`WebAuthnSigData`]: an account hands each verifier its
//! signer's bytes as they are.
//!
//! A signature counts only if the passkey made it for that domain. Browsers let a page use the
//! passkeys of its own domain and no others: so only the page that the account names can have its
//! owner sign, and no other website, however it was reached.
//!
//! It holds no state, has no admin and cannot be upgraded, so one deployment can serve every
//! account on the network.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, panic_with_error, xdr::FromXdr, Bytes, BytesN, Env, Vec,
};
use stellar_accounts::verifiers::{
    utils::extract_from_bytes,
    webauthn::{self, WebAuthnSigData},
    Verifier,
};

const DAY_IN_LEDGERS: u32 = 17_280;
/// Public key, then the hash of its domain.
const KEY_DATA_MIN_LEN: u32 = 65 + 32;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum WebAuthnVerifierError {
    /// The key does not name the domain of its passkey.
    KeyDataTooShort = 4101,
    /// The passkey signed for another domain than the one its key names.
    WrongDomain = 4102,
    /// The signature is not the XDR of `WebAuthnSigData`.
    SigDataInvalid = 4103,
}

#[contract]
pub struct WebAuthnVerifier;

#[contractimpl]
impl Verifier for WebAuthnVerifier {
    type KeyData = Bytes;
    type SigData = Bytes;

    /// Returns `true` or traps: every check of [`webauthn::verify`] panics when it fails, as does
    /// a passkey that signed for another domain.
    fn verify(e: &Env, hash: Bytes, key_data: Bytes, sig_data: Bytes) -> bool {
        let sig_data = WebAuthnSigData::from_xdr(e, &sig_data)
            .unwrap_or_else(|_| panic_with_error!(e, WebAuthnVerifierError::SigDataInvalid));
        // One deployment serves every account, and lives as long as somebody uses it.
        e.storage().instance().extend_ttl(30 * DAY_IN_LEDGERS, 60 * DAY_IN_LEDGERS);
        if key_data.len() < KEY_DATA_MIN_LEN {
            panic_with_error!(e, WebAuthnVerifierError::KeyDataTooShort);
        }
        let domain: BytesN<32> = extract_from_bytes(e, &key_data, 65..97)
            .unwrap_or_else(|| panic_with_error!(e, WebAuthnVerifierError::KeyDataTooShort));
        // (The authenticator data starts with the SHA-256 of the domain: its rpIdHash.)
        let signed_for: Option<BytesN<32>> = extract_from_bytes(e, &sig_data.authenticator_data, 0..32);
        if signed_for != Some(domain) {
            panic_with_error!(e, WebAuthnVerifierError::WrongDomain);
        }
        let pub_key: BytesN<65> = extract_from_bytes(e, &key_data, 0..65)
            .unwrap_or_else(|| panic_with_error!(e, WebAuthnVerifierError::KeyDataTooShort));
        webauthn::verify(e, &hash, &pub_key, &sig_data)
    }

    /// The public key alone: one passkey is one signer, whatever else its key data says.
    fn canonicalize_key(e: &Env, key_data: Bytes) -> Bytes {
        webauthn::canonicalize_key(e, &key_data)
    }

    fn batch_canonicalize_key(e: &Env, key_data: Vec<Bytes>) -> Vec<Bytes> {
        webauthn::batch_canonicalize_key(e, &key_data)
    }
}

#[cfg(test)]
mod test;
