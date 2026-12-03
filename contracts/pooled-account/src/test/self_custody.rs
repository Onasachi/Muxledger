//! An account that only its owner controls: the admins are the owner's passkeys, and there is
//! no operator, no payout rule and no guardian. Whoever deploys it, or pays its fees, has no say.
extern crate std;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use muxledger_fee_forwarder::FeeForwarder;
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
    /// What fees are paid in.
    xlm: Address,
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
        let xlm = e
            .register_stellar_asset_contract_v2(Address::generate(&e))
            .address();
        StellarAssetClient::new(&e, &xlm).mock_all_auths().mint(&account, &100i128);
        e.set_auths(&[]);
        Self { e, account, verifier, token, xlm, owner, nonce: core::cell::Cell::new(1) }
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
        let invocation = self.invocation(contract, f, &args, StdVec::new());
        self.call_tree(invocation, 1, contract, f, args, passkeys, domain)
    }

    fn invocation(
        &self,
        contract: &Address,
        f: &str,
        args: &Vec<Val>,
        sub_invocations: StdVec<SorobanAuthorizedInvocation>,
    ) -> SorobanAuthorizedInvocation {
        let scargs: StdVec<ScVal> =
            args.iter().map(|v| ScVal::try_from_val(&self.e, &v).unwrap()).collect();
        SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
                contract_address: contract.into(),
                function_name: f.try_into().unwrap(),
                args: scargs.try_into().unwrap(),
            }),
            sub_invocations: sub_invocations.try_into().unwrap(),
        }
    }

    /// Calls `contract.f(args)` with an authorization of the account for `invocation` and what it
    /// calls, one rule for each of its `contexts`, signed by `passkeys` on a page of `domain`.
    #[allow(clippy::too_many_arguments)]
    fn call_tree(
        &self,
        invocation: SorobanAuthorizedInvocation,
        contexts: usize,
        contract: &Address,
        f: &str,
        args: Vec<Val>,
        passkeys: &[&Passkey],
        domain: &str,
    ) -> Result<(), Error> {
        let e = &self.e;
        let nonce = self.nonce.get();
        self.nonce.set(nonce + 1);
        let mut rules: Vec<u32> = Vec::new(e);
        for _ in 0..contexts {
            rules.push_back(ADMIN_RULE_ID);
        }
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
            context_rule_ids: rules.clone(),
        }
        .digest(e);
        let mut signers: Map<Signer, Bytes> = Map::new(e);
        for passkey in passkeys {
            signers.set(
                passkey.signer(e, &self.verifier),
                passkey.sign(e, &digest.to_array(), domain),
            );
        }
        let auth = AuthPayload { signers, context_rule_ids: rules };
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

#[test]
fn its_owner_pays_the_fee_back_in_the_same_approval() {
    let a = Owned::new();
    let e = &a.e;
    let forwarder = e.register(FeeForwarder, ());
    let collector = Address::generate(e);
    let shop = Address::generate(e);
    let transfer = Symbol::new(e, "transfer");
    let payment: Vec<Val> = vec![e, a.account.into_val(e), shop.into_val(e), 400i128.into_val(e)];
    let forward = |fee: i128, passkey: &Passkey, contexts: usize| {
        let args: Vec<Val> = vec![
            e,
            a.account.into_val(e),
            a.xlm.into_val(e),
            fee.into_val(e),
            collector.into_val(e),
            a.token.into_val(e),
            transfer.into_val(e),
            payment.into_val(e),
        ];
        let fee_back: Vec<Val> =
            vec![e, a.account.into_val(e), collector.into_val(e), fee.into_val(e)];
        let tree = a.invocation(
            &forwarder,
            "forward",
            &args,
            std::vec![
                a.invocation(&a.xlm, "transfer", &fee_back, StdVec::new()),
                a.invocation(&a.token, "transfer", &payment, StdVec::new()),
            ],
        );
        a.call_tree(tree, contexts, &forwarder, "forward", args, &[passkey], DOMAIN)
    };
    // One rule for each of the three: the forward, the fee and the payment.
    assert!(forward(25, &a.owner, 1).is_err());
    assert!(forward(25, &Passkey::new(8), 3).is_err());
    assert_eq!(a.balance(&a.account), 1_000);
    forward(25, &a.owner, 3).unwrap();
    assert_eq!(a.balance(&shop), 400);
    assert_eq!(TokenClient::new(e, &a.xlm).balance(&collector), 25);
    assert_eq!(TokenClient::new(e, &a.xlm).balance(&a.account), 75);
}
