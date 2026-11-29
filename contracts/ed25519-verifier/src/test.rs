extern crate std;

use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{vec, Bytes, BytesN, Env};

use crate::{Ed25519Verifier, Ed25519VerifierClient};

fn setup() -> (Env, Ed25519VerifierClient<'static>, SigningKey) {
    let e = Env::default();
    let client = Ed25519VerifierClient::new(&e, &e.register(Ed25519Verifier, ()));
    (e, client, SigningKey::from_bytes(&[7u8; 32]))
}

#[test]
fn accepts_a_valid_signature() {
    let (e, client, key) = setup();
    let msg = [9u8; 32];
    let sig = key.sign(&msg).to_bytes();
    assert!(client.verify(
        &Bytes::from_array(&e, &msg),
        &BytesN::from_array(&e, key.verifying_key().as_bytes()),
        &BytesN::from_array(&e, &sig),
    ));
}

#[test]
fn rejects_a_signature_over_another_message() {
    let (e, client, key) = setup();
    let sig = key.sign(&[1u8; 32]).to_bytes();
    assert!(client
        .try_verify(
            &Bytes::from_array(&e, &[2u8; 32]),
            &BytesN::from_array(&e, key.verifying_key().as_bytes()),
            &BytesN::from_array(&e, &sig),
        )
        .is_err());
}

#[test]
fn rejects_a_signature_by_another_key() {
    let (e, client, key) = setup();
    let other = SigningKey::from_bytes(&[8u8; 32]);
    let msg = [9u8; 32];
    assert!(client
        .try_verify(
            &Bytes::from_array(&e, &msg),
            &BytesN::from_array(&e, key.verifying_key().as_bytes()),
            &BytesN::from_array(&e, &other.sign(&msg).to_bytes()),
        )
        .is_err());
}

#[test]
fn canonical_keys_keep_input_order() {
    let (e, client, key) = setup();
    let a = BytesN::from_array(&e, key.verifying_key().as_bytes());
    let b = BytesN::from_array(&e, &[3u8; 32]);
    let out = client.batch_canonicalize_key(&vec![&e, a.clone(), b.clone()]);
    assert_eq!(out.get(0).unwrap(), Bytes::from(a));
    assert_eq!(out.get(1).unwrap(), Bytes::from(b));
}
