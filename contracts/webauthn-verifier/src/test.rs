extern crate std;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use p256::ecdsa::{signature::Signer, Signature, SigningKey};
use sha2::{Digest, Sha256};
use soroban_sdk::{xdr::ToXdr, Bytes, BytesN, Env};
use std::{format, vec::Vec};
use stellar_accounts::verifiers::webauthn::WebAuthnSigData;

use crate::{WebAuthnVerifier, WebAuthnVerifierClient};

const DOMAIN: &str = "sign.muxledger.example";
/// User present and user verified, as a passkey answers after Face ID or a fingerprint.
const PRESENT_AND_VERIFIED: u8 = 0x01 | 0x04;

struct Passkey(SigningKey);

impl Passkey {
    fn new(seed: u8) -> Self {
        Self(SigningKey::from_bytes(&[seed; 32].into()).unwrap())
    }

    fn public_key(&self) -> Vec<u8> {
        self.0.verifying_key().to_encoded_point(false).as_bytes().to_vec()
    }

    /// The key data of the signer: public key, hash of its domain, credential ID.
    fn key_data(&self, e: &Env, domain: &str) -> Bytes {
        let mut data = self.public_key();
        data.extend_from_slice(&Sha256::digest(domain.as_bytes()));
        data.extend_from_slice(b"credential-id");
        Bytes::from_slice(e, &data)
    }

    /// What a browser returns when the passkey signs `payload` on a page of `domain`, as an
    /// account hands it on: the XDR of `WebAuthnSigData`.
    fn sign(&self, e: &Env, payload: &[u8; 32], domain: &str, flags: u8) -> Bytes {
        let client_data = format!(
            r#"{{"type":"webauthn.get","challenge":"{}","origin":"https://{}","crossOrigin":false}}"#,
            URL_SAFE_NO_PAD.encode(payload),
            domain,
        );
        let mut authenticator_data = Sha256::digest(domain.as_bytes()).to_vec();
        authenticator_data.push(flags);
        authenticator_data.extend_from_slice(&[0, 0, 0, 7]);
        let mut message = authenticator_data.clone();
        message.extend_from_slice(&Sha256::digest(client_data.as_bytes()));
        let signature: Signature = self.0.sign(&message);
        // (The network takes the low-S form only; authenticators may give either.)
        let signature = signature.normalize_s().unwrap_or(signature);
        WebAuthnSigData {
            signature: BytesN::from_array(e, &signature.to_bytes().into()),
            authenticator_data: Bytes::from_slice(e, &authenticator_data),
            client_data: Bytes::from_slice(e, client_data.as_bytes()),
        }
        .to_xdr(e)
    }
}

fn setup() -> (Env, WebAuthnVerifierClient<'static>) {
    let e = Env::default();
    let client = WebAuthnVerifierClient::new(&e, &e.register(WebAuthnVerifier, ()));
    (e, client)
}

const PAYLOAD: [u8; 32] = [9u8; 32];

#[test]
fn accepts_a_passkey_that_signed_on_its_domain() {
    let (e, client) = setup();
    let passkey = Passkey::new(7);
    let signed = passkey.sign(&e, &PAYLOAD, DOMAIN, PRESENT_AND_VERIFIED);
    assert!(client.verify(&Bytes::from_array(&e, &PAYLOAD), &passkey.key_data(&e, DOMAIN), &signed));
}

#[test]
fn refuses_a_signature_made_on_another_website() {
    let (e, client) = setup();
    let passkey = Passkey::new(7);
    // A passkey of the same key, on a page of another domain.
    let signed = passkey.sign(&e, &PAYLOAD, "developer.example", PRESENT_AND_VERIFIED);
    assert!(client
        .try_verify(&Bytes::from_array(&e, &PAYLOAD), &passkey.key_data(&e, DOMAIN), &signed)
        .is_err());
}

#[test]
fn refuses_a_signature_of_something_else() {
    let (e, client) = setup();
    let passkey = Passkey::new(7);
    let signed = passkey.sign(&e, &[1u8; 32], DOMAIN, PRESENT_AND_VERIFIED);
    assert!(client
        .try_verify(&Bytes::from_array(&e, &PAYLOAD), &passkey.key_data(&e, DOMAIN), &signed)
        .is_err());
}

#[test]
fn refuses_a_signature_without_the_user_verified() {
    let (e, client) = setup();
    let passkey = Passkey::new(7);
    let signed = passkey.sign(&e, &PAYLOAD, DOMAIN, 0x01);
    assert!(client
        .try_verify(&Bytes::from_array(&e, &PAYLOAD), &passkey.key_data(&e, DOMAIN), &signed)
        .is_err());
}

#[test]
fn refuses_a_signature_of_another_passkey() {
    let (e, client) = setup();
    let (owner, other) = (Passkey::new(7), Passkey::new(8));
    let signed = other.sign(&e, &PAYLOAD, DOMAIN, PRESENT_AND_VERIFIED);
    assert!(client
        .try_verify(&Bytes::from_array(&e, &PAYLOAD), &owner.key_data(&e, DOMAIN), &signed)
        .is_err());
}

#[test]
fn refuses_a_key_that_does_not_name_its_domain() {
    let (e, client) = setup();
    let passkey = Passkey::new(7);
    let signed = passkey.sign(&e, &PAYLOAD, DOMAIN, PRESENT_AND_VERIFIED);
    let bare = Bytes::from_slice(&e, &passkey.public_key());
    assert!(client.try_verify(&Bytes::from_array(&e, &PAYLOAD), &bare, &signed).is_err());
}

#[test]
fn refuses_a_signature_that_is_not_one() {
    let (e, client) = setup();
    let passkey = Passkey::new(7);
    let garbage = Bytes::from_array(&e, &[1u8; 64]);
    assert!(client
        .try_verify(&Bytes::from_array(&e, &PAYLOAD), &passkey.key_data(&e, DOMAIN), &garbage)
        .is_err());
}

#[test]
fn knows_a_signer_by_its_public_key_alone() {
    let (e, client) = setup();
    let passkey = Passkey::new(7);
    assert_eq!(
        client.canonicalize_key(&passkey.key_data(&e, DOMAIN)),
        Bytes::from_slice(&e, &passkey.public_key()),
    );
}
