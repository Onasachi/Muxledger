//! An account that only its owner controls: the admins are the owner's passkeys, and there is
//! no operator, no payout rule and no guardian. Whoever deploys it, or pays its fees, has no say.
extern crate std;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use muxledger_threshold_policy::ThresholdPolicy;
use muxledger_webauthn_verifier::WebAuthnVerifier;
use p256::ecdsa::{signature::Signer as _, Signature, SigningKey};
use sha2::{Digest, Sha256};
use soroban_sdk::{
    map,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{
        Hash as XdrHash, HashIdPreimage, HashIdPreimageSorobanAuthorization, InvokeContractArgs,
        Limits, ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials, ToXdr, VecM,
        WriteXdr,
    },
    Address, Bytes, BytesN, Env, Error, IntoVal, Map, Symbol, TryFromVal, Val, Vec,
};
use std::{format, vec::Vec as StdVec};
use stellar_accounts::{
    policies::simple_threshold::SimpleThresholdAccountParams,
    smart_account::{AuthDigestPreimage, AuthPayload, Signer},
    verifiers::webauthn::WebAuthnSigData,
};

use crate::{PooledAccount, ADMIN_RULE_ID};

const DOMAIN: &str = "sign.muxledger.example";
const EXPIRATION: u32 = 1_000;

struct Passkey(SigningKey);

impl Passkey {
    fn new(seed: u8) -> Self {
        Self(SigningKey::from_bytes(&[seed; 32].into()).unwrap())
    }

    fn signer(&self, e: &Env, verifier: &Address) -> Signer {
        let mut key = self.0.verifying_key().to_encoded_point(false).as_bytes().to_vec();
        key.extend_from_slice(&Sha256::digest(DOMAIN.as_bytes()));
        Signer::External(verifier.clone(), Bytes::from_slice(e, &key))
    }

    /// The bytes that the account hands the verifier: what the browser returned, as XDR.
    fn sign(&self, e: &Env, digest: &[u8; 32], domain: &str) -> Bytes {
        let client_data = format!(
            r#"{{"type":"webauthn.get","challenge":"{}","origin":"https://{}"}}"#,
            URL_SAFE_NO_PAD.encode(digest),
            domain,
        );
        let mut authenticator_data = Sha256::digest(domain.as_bytes()).to_vec();
        authenticator_data.push(0x05);
        authenticator_data.extend_from_slice(&[0, 0, 0, 1]);
        let mut message = authenticator_data.clone();
        message.extend_from_slice(&Sha256::digest(client_data.as_bytes()));
        let signature: Signature = self.0.sign(&message);
        let signature = signature.normalize_s().unwrap_or(signature);
        WebAuthnSigData {
            signature: BytesN::from_array(e, &signature.to_bytes().into()),
            authenticator_data: Bytes::from_slice(e, &authenticator_data),
            client_data: Bytes::from_slice(e, client_data.as_bytes()),
        }
        .to_xdr(e)
    }
}

struct Owned {
    e: Env,
    account: Address,
    verifier: Address,
    token: Address,
    owner: Passkey,
    nonce: core::cell::Cell<i64>,
}

impl Owned {
    fn new() -> Self {
        let e = Env::default();
        e.cost_estimate().budget().reset_unlimited();
        e.ledger().set_sequence_number(100);
        let verifier = e.register(WebAuthnVerifier, ());
        let threshold = e.register(ThresholdPolicy, ());
        let token = e
            .register_stellar_asset_contract_v2(Address::generate(&e))
            .address();
        let owner = Passkey::new(7);
        // One signature of any of the owner's passkeys.
        let admin_policies: Map<Address, Val> = map![
            &e,
            (threshold, SimpleThresholdAccountParams { threshold: 1 }.into_val(&e))
        ];
        let account = e.register(
            PooledAccount,
            (
                vec![&e, owner.signer(&e, &verifier)],
                admin_policies,
                Vec::<Signer>::new(&e),
                Map::<Address, Map<Address, Val>>::new(&e),
                Vec::<Address>::new(&e),
            ),
        );
        StellarAssetClient::new(&e, &token).mock_all_auths().mint(&account, &1_000i128);
        e.set_auths(&[]);
        Self { e, account, verifier, token, owner, nonce: core::cell::Cell::new(1) }
    }

    /// Calls `contract.f(args)` with an authorization of the account, signed by `passkeys` on a
    /// page of `domain`.
    fn call(
        &self,
        contract: &Address,
        f: &str,
        args: Vec<Val>,
        passkeys: &[&Passkey],
        domain: &str,
    ) -> Result<(), Error> {
        let e = &self.e;
        let nonce = self.nonce.get();
        self.nonce.set(nonce + 1);
        let scargs: StdVec<ScVal> = args.iter().map(|v| ScVal::try_from_val(e, &v).unwrap()).collect();
        let invocation = SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
                contract_address: contract.into(),
                function_name: f.try_into().unwrap(),
                args: scargs.try_into().unwrap(),
            }),
            sub_invocations: VecM::default(),
        };
        let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
            network_id: XdrHash(e.ledger().get().network_id),
            nonce,
            signature_expiration_ledger: EXPIRATION,
            invocation: invocation.clone(),
        });
        let payload = e
            .crypto()
            .sha256(&Bytes::from_slice(e, &preimage.to_xdr(Limits::none()).unwrap()))
            .to_bytes();
        let digest = AuthDigestPreimage {
            account: self.account.clone(),
            signature_payload: payload,
            context_rule_ids: vec![e, ADMIN_RULE_ID],
        }
        .digest(e);
        let mut signers: Map<Signer, Bytes> = Map::new(e);
        for passkey in passkeys {
            signers.set(
                passkey.signer(e, &self.verifier),
                passkey.sign(e, &digest.to_array(), domain),
            );
        }
        let auth = AuthPayload { signers, context_rule_ids: vec![e, ADMIN_RULE_ID] };
        e.set_auths(&[SorobanAuthorizationEntry {
            credentials: SorobanCredentials::Address(SorobanAddressCredentials {
                address: (&self.account).into(),
                nonce,
                signature_expiration_ledger: EXPIRATION,
                signature: {
                    let auth: Val = auth.into_val(e);
                    ScVal::try_from_val(e, &auth).unwrap()
                },
            }),
            root_invocation: invocation,
        }]);
        let result = e.try_invoke_contract::<Val, Error>(contract, &Symbol::new(e, f), args);
        e.set_auths(&[]);
        match result {
            Ok(_) => Ok(()),
            Err(Ok(error)) => Err(error),
            Err(Err(_)) => Err(Error::from_type_and_code(
                soroban_sdk::xdr::ScErrorType::Context,
                soroban_sdk::xdr::ScErrorCode::InvalidAction,
            )),
        }
    }

    fn pay(&self, to: &Address, amount: i128, passkeys: &[&Passkey], domain: &str) -> Result<(), Error> {
        let args = vec![
            &self.e,
            self.account.into_val(&self.e),
            to.into_val(&self.e),
            amount.into_val(&self.e),
        ];
        self.call(&self.token, "transfer", args, passkeys, domain)
    }

    fn balance(&self, of: &Address) -> i128 {
        TokenClient::new(&self.e, &self.token).balance(of)
    }
}

#[test]
fn its_owner_pays_out_with_a_passkey() {
    let a = Owned::new();
    let to = Address::generate(&a.e);
    a.pay(&to, 400, &[&a.owner], DOMAIN).unwrap();
    assert_eq!(a.balance(&to), 400);
    assert_eq!(a.balance(&a.account), 600);
}

#[test]
fn nobody_else_moves_a_unit() {
    let a = Owned::new();
    let to = Address::generate(&a.e);
    // Another passkey, the owner's on another website, and nobody at all.
    assert!(a.pay(&to, 1, &[&Passkey::new(8)], DOMAIN).is_err());
    assert!(a.pay(&to, 1, &[&a.owner], "developer.example").is_err());
    assert!(a.pay(&to, 1, &[], DOMAIN).is_err());
    assert_eq!(a.balance(&a.account), 1_000);
}

#[test]
fn a_backup_device_that_the_owner_adds_pays_out_too() {
    let a = Owned::new();
    let backup = Passkey::new(9);
    let to = Address::generate(&a.e);
    // Nobody but the owner adds one.
    let add = |by: &Passkey| {
        a.call(
            &a.account,
            "add_signer",
            vec![&a.e, ADMIN_RULE_ID.into_val(&a.e), backup.signer(&a.e, &a.verifier).into_val(&a.e)],
            &[by],
            DOMAIN,
        )
    };
    assert!(add(&backup).is_err());
    add(&a.owner).unwrap();
    a.pay(&to, 250, &[&backup], DOMAIN).unwrap();
    assert_eq!(a.balance(&to), 250);
}
