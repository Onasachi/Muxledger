extern crate std;

mod guards;
mod self_custody;

use ed25519_dalek::{Signer as _, SigningKey};
use muxledger_ed25519_verifier::Ed25519Verifier;
use muxledger_payout_policy::{
    PayoutPolicy, PayoutPolicyClient, PayoutPolicyError, PayoutPolicyParams,
};
use muxledger_threshold_policy::{ThresholdPolicy, ThresholdPolicyClient};
use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractimpl, map,
    testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{
        Hash as XdrHash, HashIdPreimage, HashIdPreimageSorobanAuthorization, InvokeContractArgs,
        Limits, ScErrorType, ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials, VecM, WriteXdr,
    },
    Address, Bytes, BytesN, Env, Error, IntoVal, Map, String, Symbol, TryFromVal, Val, Vec,
};
use stellar_accounts::{
    policies::simple_threshold::{SimpleThresholdAccountParams, SimpleThresholdError},
    smart_account::{
        AuthDigestPreimage, AuthPayload, ContextRule, ContextRuleType, Signer, SmartAccountError,
    },
};

use crate::{PooledAccount, PooledAccountClient, PooledAccountError, ADMIN_RULE_ID};

const EXPIRATION: u32 = 1_000;
const PAYOUT_RULE_ID: u32 = 1;
const PER_TRANSFER: i128 = 100;
const PER_DAY: i128 = 250;

struct Fixture {
    e: Env,
    account: Address,
    verifier: Address,
    threshold_policy: Address,
    payout_policy: Address,
    token: Address,
    admins: [SigningKey; 3],
    operator: SigningKey,
    guardian: Address,
    nonce: core::cell::Cell<i64>,
}

fn key(seed: u8) -> SigningKey {
    SigningKey::from_bytes(&[seed; 32])
}

fn signer(e: &Env, verifier: &Address, key: &SigningKey) -> Signer {
    Signer::External(
        verifier.clone(),
        Bytes::from_array(e, key.verifying_key().as_bytes()),
    )
}

fn scval(e: &Env, v: impl IntoVal<Env, Val>) -> ScVal {
    ScVal::try_from_val(e, &v.into_val(e)).unwrap()
}

fn limits(e: &Env) -> PayoutPolicyParams {
    PayoutPolicyParams {
        max_per_transfer: PER_TRANSFER,
        max_per_window: PER_DAY,
        window_seconds: 86_400,
        allowed_destinations: Vec::new(e),
    }
}

impl Fixture {
    /// 2-of-3 admins, one operator, one allow-listed token, 1000 units in the
    /// pool.
    fn new() -> Self {
        let e = Env::default();
        e.cost_estimate().budget().reset_unlimited();
        e.ledger().set_timestamp(1_800_000_000);
        e.ledger().set_sequence_number(100);

        let verifier = e.register(Ed25519Verifier, ());
        let threshold_policy = e.register(ThresholdPolicy, ());
        let payout_policy = e.register(PayoutPolicy, ());
        let issuer = Address::generate(&e);
        let token = e.register_stellar_asset_contract_v2(issuer).address();

        let admins = [key(1), key(2), key(3)];
        let operator = key(9);

        let admin_signers = vec![
            &e,
            signer(&e, &verifier, &admins[0]),
            signer(&e, &verifier, &admins[1]),
            signer(&e, &verifier, &admins[2]),
        ];
        let admin_policies: Map<Address, Val> = map![
            &e,
            (
                threshold_policy.clone(),
                SimpleThresholdAccountParams { threshold: 2 }.into_val(&e)
            )
        ];
        let payouts: Map<Address, Map<Address, Val>> = map![
            &e,
            (
                token.clone(),
                map![&e, (payout_policy.clone(), limits(&e).into_val(&e))]
            )
        ];

        let guardian = Address::generate(&e);
        let account = e.register(
            PooledAccount,
            (
                admin_signers,
                admin_policies,
                vec![&e, signer(&e, &verifier, &operator)],
                payouts,
                vec![&e, guardian.clone()],
            ),
        );
        StellarAssetClient::new(&e, &token)
            .mock_all_auths()
            .mint(&account, &1_000);
        e.set_auths(&[]);

        Self {
            e,
            account,
            verifier,
            threshold_policy,
            payout_policy,
            token,
            admins,
            operator,
            guardian,
            nonce: core::cell::Cell::new(1),
        }
    }

    fn client(&self) -> PooledAccountClient<'_> {
        PooledAccountClient::new(&self.e, &self.account)
    }

    fn token(&self) -> TokenClient<'_> {
        TokenClient::new(&self.e, &self.token)
    }

    fn status(&self) -> muxledger_payout_policy::PayoutPolicyStatus {
        PayoutPolicyClient::new(&self.e, &self.payout_policy).status(&self.account, &PAYOUT_RULE_ID)
    }

    fn invocation(
        &self,
        contract: &Address,
        f: &str,
        args: &Vec<Val>,
    ) -> SorobanAuthorizedInvocation {
        let args: std::vec::Vec<ScVal> = args
            .iter()
            .map(|v| ScVal::try_from_val(&self.e, &v).unwrap())
            .collect();
        SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
                contract_address: contract.into(),
                function_name: f.try_into().unwrap(),
                args: args.try_into().unwrap(),
            }),
            sub_invocations: VecM::default(),
        }
    }

    fn payload(&self, nonce: i64, invocation: &SorobanAuthorizedInvocation) -> BytesN<32> {
        let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
            network_id: XdrHash(self.e.ledger().get().network_id),
            nonce,
            signature_expiration_ledger: EXPIRATION,
            invocation: invocation.clone(),
        });
        let xdr = preimage.to_xdr(Limits::none()).unwrap();
        self.e
            .crypto()
            .sha256(&Bytes::from_slice(&self.e, &xdr))
            .to_bytes()
    }

    /// An auth entry for the account, signed for `signed_rule` by `keys` but
    /// presented with `presented_rule`.
    fn entry_with(
        &self,
        contract: &Address,
        f: &str,
        args: &Vec<Val>,
        keys: &[&SigningKey],
        signed_rule: u32,
        presented_rule: u32,
    ) -> SorobanAuthorizationEntry {
        let e = &self.e;
        let nonce = self.nonce.get();
        self.nonce.set(nonce + 1);
        let invocation = self.invocation(contract, f, args);
        let digest = AuthDigestPreimage {
            account: self.account.clone(),
            signature_payload: self.payload(nonce, &invocation),
            context_rule_ids: vec![e, signed_rule],
        }
        .digest(e);

        let mut signers: Map<Signer, Bytes> = Map::new(e);
        for k in keys {
            signers.set(
                signer(e, &self.verifier, k),
                Bytes::from_array(e, &k.sign(&digest.to_array()).to_bytes()),
            );
        }
        let payload = AuthPayload {
            signers,
            context_rule_ids: vec![e, presented_rule],
        };
        SorobanAuthorizationEntry {
            credentials: SorobanCredentials::Address(SorobanAddressCredentials {
                address: (&self.account).into(),
                nonce,
                signature_expiration_ledger: EXPIRATION,
                signature: scval(e, payload),
            }),
            root_invocation: invocation,
        }
    }

    fn entry(
        &self,
        contract: &Address,
        f: &str,
        args: &Vec<Val>,
        keys: &[&SigningKey],
        rule: u32,
    ) -> SorobanAuthorizationEntry {
        self.entry_with(contract, f, args, keys, rule, rule)
    }

    /// Invokes `contract.f(args)` carrying exactly `entry`.
    fn submit(
        &self,
        contract: &Address,
        f: &str,
        args: Vec<Val>,
        entry: SorobanAuthorizationEntry,
    ) -> Result<(), Error> {
        self.e.set_auths(&[entry]);
        let r = self
            .e
            .try_invoke_contract::<Val, Error>(contract, &Symbol::new(&self.e, f), args);
        self.e.set_auths(&[]);
        match r {
            Ok(_) => Ok(()),
            Err(Ok(error)) => Err(error),
            Err(Err(abort)) => panic!("unexpected abort {abort:?}"),
        }
    }

    fn call(
        &self,
        contract: &Address,
        f: &str,
        args: Vec<Val>,
        keys: &[&SigningKey],
        rule: u32,
    ) -> Result<(), Error> {
        let entry = self.entry(contract, f, &args, keys, rule);
        self.submit(contract, f, args, entry)
    }

    /// Runs `__check_auth` alone and returns the exact contract error it refused
    /// with. End to end, the host reports every refusal as the same generic
    /// error, so asserting on that could not tell a working check from a typo in
    /// the test.
    fn why(
        &self,
        contract: &Address,
        f: &str,
        args: &Vec<Val>,
        keys: &[&SigningKey],
        rule: u32,
    ) -> Result<(), u32> {
        let e = &self.e;
        let payload = BytesN::from_array(e, &[42u8; 32]);
        let digest = AuthDigestPreimage {
            account: self.account.clone(),
            signature_payload: payload.clone(),
            context_rule_ids: vec![e, rule],
        }
        .digest(e);
        let mut signers: Map<Signer, Bytes> = Map::new(e);
        for k in keys {
            signers.set(
                signer(e, &self.verifier, k),
                Bytes::from_array(e, &k.sign(&digest.to_array()).to_bytes()),
            );
        }
        let signature = AuthPayload {
            signers,
            context_rule_ids: vec![e, rule],
        };
        let context = Context::Contract(ContractContext {
            contract: contract.clone(),
            fn_name: Symbol::new(e, f),
            args: args.clone(),
        });
        match e.try_invoke_contract_check_auth::<Error>(
            &self.account,
            &payload,
            signature.into_val(e),
            &vec![e, context],
        ) {
            Ok(()) => Ok(()),
            Err(Ok(error)) if error.is_type(ScErrorType::Contract) => Err(error.get_code()),
            Err(other) => panic!("not a contract error: {other:?}"),
        }
    }

    /// Like `why`, for calls that can fail in other ways, such as for lack of the rule.
    fn why_any(
        &self,
        contract: &Address,
        f: &str,
        args: &Vec<Val>,
        keys: &[&SigningKey],
        rule: u32,
    ) -> Result<(), ()> {
        self.call(contract, f, args.clone(), keys, rule)
            .map_err(|_| ())
    }

    /// Asserts that a call is refused for exactly `code`, both by `__check_auth`
    /// alone and when actually submitted.
    #[track_caller]
    fn assert_refused(
        &self,
        contract: &Address,
        f: &str,
        args: &Vec<Val>,
        keys: &[&SigningKey],
        rule: u32,
        code: u32,
    ) {
        assert_eq!(
            self.why(contract, f, args, keys, rule),
            Err(code),
            "{f} under rule {rule}"
        );
        assert!(
            self.call(contract, f, args.clone(), keys, rule).is_err(),
            "{f} under rule {rule} went through"
        );
    }

    #[track_caller]
    fn assert_payout_refused(&self, to: &Address, amount: i128, code: u32) {
        let args = self.transfer_args(to.clone(), amount);
        let keys = [&self.operator];
        self.assert_refused(&self.token, "transfer", &args, &keys, PAYOUT_RULE_ID, code);
    }

    fn transfer_args(&self, to: impl IntoVal<Env, Val>, amount: i128) -> Vec<Val> {
        vec![
            &self.e,
            self.account.into_val(&self.e),
            to.into_val(&self.e),
            amount.into_val(&self.e),
        ]
    }

    /// Payout signed by the operator under the payout rule.
    fn pay(&self, to: &Address, amount: i128) -> Result<(), Error> {
        self.call(
            &self.token,
            "transfer",
            self.transfer_args(to.clone(), amount),
            &[&self.operator],
            PAYOUT_RULE_ID,
        )
    }

    /// An operation on the account itself, signed by two admins.
    fn admin(&self, f: &str, args: Vec<Val>) -> Result<(), Error> {
        self.call(&self.account, f, args, &self.admins2(), ADMIN_RULE_ID)
    }

    /// A payout rule for another token, with the usual limits.
    fn add_rule(&self, token: &Address, operators: &[&SigningKey]) -> Result<(), Error> {
        let e = &self.e;
        let mut signers = Vec::new(e);
        for k in operators {
            signers.push_back(signer(e, &self.verifier, k));
        }
        self.add_context_rule(
            ContextRuleType::CallContract(token.clone()),
            signers,
            map![e, (self.payout_policy.clone(), limits(e).into_val(e))],
        )
    }

    fn add_context_rule(
        &self,
        context_type: ContextRuleType,
        signers: Vec<Signer>,
        policies: Map<Address, Val>,
    ) -> Result<(), Error> {
        let e = &self.e;
        self.admin(
            "add_context_rule",
            vec![
                e,
                context_type.into_val(e),
                String::from_str(e, "rule").into_val(e),
                None::<u32>.into_val(e),
                signers.into_val(e),
                policies.into_val(e),
            ],
        )
    }

    fn execute(&self, target: &Address, f: &str, args: Vec<Val>) -> Result<(), Error> {
        let e = &self.e;
        self.admin(
            "execute",
            vec![
                e,
                target.into_val(e),
                Symbol::new(e, f).into_val(e),
                args.into_val(e),
            ],
        )
    }

    fn set_threshold_args(&self, threshold: u32, rule: ContextRule) -> Vec<Val> {
        let e = &self.e;
        vec![
            e,
            threshold.into_val(e),
            rule.into_val(e),
            self.account.into_val(e),
        ]
    }

    fn threshold(&self) -> u32 {
        ThresholdPolicyClient::new(&self.e, &self.threshold_policy)
            .get_threshold(&ADMIN_RULE_ID, &self.account)
    }

    fn freeze_by(&self, guardian: &Address) -> Result<(), Error> {
        let e = &self.e;
        let args: Vec<Val> = vec![e, guardian.into_val(e)];
        e.mock_auths(&[MockAuth {
            address: guardian,
            invoke: &MockAuthInvoke {
                contract: &self.account,
                fn_name: "freeze",
                args: args.clone(),
                sub_invokes: &[],
            },
        }]);
        let r = e.try_invoke_contract::<Val, Error>(&self.account, &Symbol::new(e, "freeze"), args);
        e.set_auths(&[]);
        match r {
            Ok(_) => Ok(()),
            Err(Ok(error)) => Err(error),
            Err(Err(abort)) => panic!("unexpected abort {abort:?}"),
        }
    }

    fn admins2(&self) -> [&SigningKey; 2] {
        [&self.admins[0], &self.admins[2]]
    }
}

/// How the operator key is refused when used outside its scope: the payout rule
/// does not match the call, and the admin rule does not list the key.
fn operator_denials() -> [(u32, u32); 2] {
    [
        (PAYOUT_RULE_ID, SmartAccountError::UnvalidatedContext as u32),
        (ADMIN_RULE_ID, SmartAccountError::UnauthorizedSigner as u32),
    ]
}

// ---------------------------------------------------------------- configuration

#[test]
fn constructor_installs_admin_and_payout_rules() {
    let f = Fixture::new();
    assert_eq!(f.client().get_context_rules_count(), 2);

    let admin = f.client().get_context_rule(&ADMIN_RULE_ID);
    assert_eq!(admin.context_type, ContextRuleType::Default);
    assert_eq!(admin.signers.len(), 3);
    assert_eq!(admin.policies, vec![&f.e, f.threshold_policy.clone()]);

    let payout = f.client().get_context_rule(&PAYOUT_RULE_ID);
    assert_eq!(
        payout.context_type,
        ContextRuleType::CallContract(f.token.clone())
    );
    assert_eq!(
        payout.signers,
        vec![&f.e, signer(&f.e, &f.verifier, &f.operator)]
    );
    assert_eq!(payout.policies, vec![&f.e, f.payout_policy.clone()]);
}

type CtorArgs = (
    Vec<Signer>,
    Map<Address, Val>,
    Vec<Signer>,
    Map<Address, Map<Address, Val>>,
    Vec<Address>,
);

fn asset(e: &Env) -> Address {
    e.register_stellar_asset_contract_v2(Address::generate(e))
        .address()
}

fn ctor_args(e: &Env) -> CtorArgs {
    let verifier = e.register(Ed25519Verifier, ());
    let threshold = e.register(ThresholdPolicy, ());
    let payout = e.register(PayoutPolicy, ());
    (
        vec![e, signer(e, &verifier, &key(1))],
        map![
            e,
            (
                threshold,
                SimpleThresholdAccountParams { threshold: 1 }.into_val(e)
            )
        ],
        vec![e, signer(e, &verifier, &key(9))],
        map![e, (asset(e), map![e, (payout, limits(e).into_val(e))])],
        Vec::new(e),
    )
}

#[test]
fn constructor_accepts_the_baseline() {
    let e = Env::default();
    let args = ctor_args(&e);
    e.register(PooledAccount, args);
}

#[test]
#[should_panic(expected = "Error(Contract, #5000)")]
fn constructor_rejects_no_admins() {
    let e = Env::default();
    let mut a = ctor_args(&e);
    a.0 = Vec::new(&e);
    e.register(PooledAccount, a);
}

#[test]
#[should_panic(expected = "Error(Contract, #5001)")]
fn constructor_rejects_payouts_without_operator() {
    let e = Env::default();
    let mut a = ctor_args(&e);
    a.2 = Vec::new(&e);
    e.register(PooledAccount, a);
}

#[test]
#[should_panic(expected = "Error(Contract, #5002)")]
fn constructor_rejects_an_operator_that_is_also_admin() {
    let e = Env::default();
    let mut a = ctor_args(&e);
    a.2 = a.0.clone();
    e.register(PooledAccount, a);
}

#[test]
#[should_panic(expected = "Error(Contract, #5003)")]
fn constructor_rejects_an_unlimited_operator() {
    let e = Env::default();
    let mut a = ctor_args(&e);
    a.3 = map![&e, (asset(&e), Map::new(&e))];
    e.register(PooledAccount, a);
}

// ---------------------------------------------------------------- payouts

#[test]
fn operator_pays_out_within_limits() {
    let f = Fixture::new();
    let to = Address::generate(&f.e);
    assert_eq!(f.pay(&to, 100), Ok(()));
    assert_eq!(f.token().balance(&to), 100);
    assert_eq!(f.token().balance(&f.account), 900);
    assert_eq!(f.status().spent_in_window, 100);
}

#[test]
fn admins_allow_list_a_token_and_the_operator_pays_it_out() {
    let f = Fixture::new();
    let e = &f.e;
    let token = asset(e);
    StellarAssetClient::new(e, &token)
        .mock_all_auths()
        .mint(&f.account, &50);
    e.set_auths(&[]);
    let to = Address::generate(e);
    let args = f.transfer_args(to.clone(), 10);

    // Not allow-listed yet.
    f.assert_refused(
        &token,
        "transfer",
        &args,
        &[&f.operator],
        PAYOUT_RULE_ID,
        SmartAccountError::UnvalidatedContext as u32,
    );
    assert_eq!(f.add_rule(&token, &[&f.operator]), Ok(()));
    assert_eq!(f.call(&token, "transfer", args, &[&f.operator], 2), Ok(()));
    assert_eq!(TokenClient::new(e, &token).balance(&to), 10);
    let status = PayoutPolicyClient::new(e, &f.payout_policy).status(&f.account, &2);
    assert_eq!(status.spent_in_window, 10);
}

#[test]
fn a_stolen_operator_key_is_bounded_by_the_daily_cap() {
    let f = Fixture::new();
    let thief = Address::generate(&f.e);
    let mut attempts = 0;
    while f.pay(&thief, PER_TRANSFER).is_ok() {
        attempts += 1;
    }
    let _ = f.pay(&thief, 50);
    assert_eq!(attempts, 2);
    assert_eq!(f.token().balance(&thief), PER_DAY);
    f.assert_payout_refused(&thief, 1, PayoutPolicyError::WindowLimitExceeded as u32);
    assert_eq!(f.token().balance(&f.account), 1_000 - PER_DAY);
}

#[test]
fn operator_cannot_exceed_the_per_transfer_cap() {
    let f = Fixture::new();
    let to = Address::generate(&f.e);
    f.assert_payout_refused(
        &to,
        PER_TRANSFER + 1,
        PayoutPolicyError::TransferLimitExceeded as u32,
    );
    assert_eq!(f.token().balance(&to), 0);
}

#[test]
fn operator_cannot_approve_or_burn() {
    let f = Fixture::new();
    let e = &f.e;
    let spender = Address::generate(e);
    let approve = vec![
        e,
        f.account.into_val(e),
        spender.into_val(e),
        1_000i128.into_val(e),
        500u32.into_val(e),
    ];
    let not_allowed = PayoutPolicyError::NotAllowed as u32;
    let op = [&f.operator];
    f.assert_refused(
        &f.token,
        "approve",
        &approve,
        &op,
        PAYOUT_RULE_ID,
        not_allowed,
    );
    assert_eq!(f.token().allowance(&f.account, &spender), 0);

    let burn = vec![e, f.account.into_val(e), 1i128.into_val(e)];
    f.assert_refused(&f.token, "burn", &burn, &op, PAYOUT_RULE_ID, not_allowed);
    assert_eq!(f.token().balance(&f.account), 1_000);
}

#[test]
fn operator_cannot_touch_a_token_without_a_rule() {
    let f = Fixture::new();
    let other =
        f.e.register_stellar_asset_contract_v2(Address::generate(&f.e))
            .address();
    StellarAssetClient::new(&f.e, &other)
        .mock_all_auths()
        .mint(&f.account, &1_000);
    f.e.set_auths(&[]);
    for (rule, code) in operator_denials() {
        let args = f.transfer_args(Address::generate(&f.e), 1);
        f.assert_refused(&other, "transfer", &args, &[&f.operator], rule, code);
    }
    assert_eq!(TokenClient::new(&f.e, &other).balance(&f.account), 1_000);
}

#[test]
fn an_auth_entry_pays_exactly_once() {
    let f = Fixture::new();
    let to = Address::generate(&f.e);
    let args = f.transfer_args(to.clone(), 10);
    let entry = f.entry(&f.token, "transfer", &args, &[&f.operator], PAYOUT_RULE_ID);
    assert_eq!(
        f.submit(&f.token, "transfer", args.clone(), entry.clone()),
        Ok(())
    );
    // Same signed entry again: the nonce is spent. This is what makes it safe for
    // MuxLedger to resubmit an entry whose outcome it does not know.
    assert!(f.submit(&f.token, "transfer", args, entry).is_err());
    assert_eq!(f.token().balance(&to), 10);
}

#[test]
fn an_expired_auth_entry_is_dead() {
    let f = Fixture::new();
    let to = Address::generate(&f.e);
    let args = f.transfer_args(to.clone(), 10);
    let entry = f.entry(&f.token, "transfer", &args, &[&f.operator], PAYOUT_RULE_ID);
    f.e.ledger().set_sequence_number(EXPIRATION + 1);
    assert!(f.submit(&f.token, "transfer", args, entry).is_err());
    assert_eq!(f.token().balance(&to), 0);
}

#[test]
fn a_failed_auth_entry_stays_usable_until_it_expires() {
    // Documents why MuxLedger keeps the hold after an on-chain failure: the
    // nonce of a *failed* invocation is not consumed, so anyone holding the
    // entry can land it later.
    let f = Fixture::new();
    let to = Address::generate(&f.e);

    // Exhaust the window so the entry fails...
    let drain = Address::generate(&f.e);
    f.pay(&drain, 100).unwrap();
    f.pay(&drain, 100).unwrap();
    f.pay(&drain, 50).unwrap();
    let args = f.transfer_args(to.clone(), 10);
    let entry = f.entry(&f.token, "transfer", &args, &[&f.operator], PAYOUT_RULE_ID);
    assert!(f
        .submit(&f.token, "transfer", args.clone(), entry.clone())
        .is_err());

    // ...then free it up: the very same entry now pays.
    f.e.ledger()
        .set_timestamp(f.e.ledger().timestamp() + 2 * 86_400);
    assert_eq!(f.submit(&f.token, "transfer", args, entry), Ok(()));
    assert_eq!(f.token().balance(&to), 10);
}

#[test]
fn tampering_with_a_signed_payout_fails() {
    let f = Fixture::new();
    let (to, thief) = (Address::generate(&f.e), Address::generate(&f.e));
    let signed = f.entry(
        &f.token,
        "transfer",
        &f.transfer_args(to, 10),
        &[&f.operator],
        PAYOUT_RULE_ID,
    );
    // Redirect the payout but keep the signature.
    let args = f.transfer_args(thief.clone(), 10);
    let tampered = SorobanAuthorizationEntry {
        root_invocation: f.invocation(&f.token, "transfer", &args),
        ..signed
    };
    assert!(f.submit(&f.token, "transfer", args, tampered).is_err());
    assert_eq!(f.token().balance(&thief), 0);
}

// ---------------------------------------------------------------- who may sign

#[test]
fn payout_rule_requires_the_operator_signature() {
    let f = Fixture::new();
    let to = Address::generate(&f.e);
    let stranger = key(77);
    let none: [&SigningKey; 0] = [];
    let missing = PayoutPolicyError::MissingSigner as u32;
    let unauthorized = SmartAccountError::UnauthorizedSigner as u32;
    let cases: [(&[&SigningKey], u32); 3] = [
        (&none, missing),
        (&[&stranger], unauthorized),
        (&[&f.admins[0]], unauthorized),
    ];
    for (keys, code) in cases {
        let args = f.transfer_args(to.clone(), 1);
        f.assert_refused(&f.token, "transfer", &args, keys, PAYOUT_RULE_ID, code);
    }
    assert_eq!(f.token().balance(&to), 0);
}

#[test]
fn rule_selection_is_bound_into_the_signature() {
    let f = Fixture::new();
    let args = f.transfer_args(Address::generate(&f.e), 1);
    let entry = f.entry_with(
        &f.token,
        "transfer",
        &args,
        &f.admins2(),
        ADMIN_RULE_ID,
        PAYOUT_RULE_ID,
    );
    assert!(f.submit(&f.token, "transfer", args, entry).is_err());
}

// ---------------------------------------------------------------- operator escalation

#[test]
fn operator_cannot_escalate() {
    let f = Fixture::new();
    let e = &f.e;
    let op = [&f.operator];

    let raise = PayoutPolicyParams {
        max_per_transfer: 1_000,
        max_per_window: 1_000,
        ..limits(e)
    };
    let set_params = vec![
        e,
        f.account.into_val(e),
        PAYOUT_RULE_ID.into_val(e),
        raise.into_val(e),
    ];
    let add_rule = vec![
        e,
        ContextRuleType::Default.into_val(e),
        String::from_str(e, "pwn").into_val(e),
        None::<u32>.into_val(e),
        vec![e, signer(e, &f.verifier, &f.operator)].into_val(e),
        Map::<Address, Val>::new(e).into_val(e),
    ];
    let add_signer = vec![
        e,
        ADMIN_RULE_ID.into_val(e),
        signer(e, &f.verifier, &f.operator).into_val(e),
    ];
    let remove_policy = vec![e, PAYOUT_RULE_ID.into_val(e), 1u32.into_val(e)];
    let upgrade = vec![
        e,
        BytesN::from_array(e, &[0; 32]).into_val(e),
        f.account.into_val(e),
    ];
    let execute = vec![
        e,
        f.token.into_val(e),
        Symbol::new(e, "transfer").into_val(e),
        f.transfer_args(Address::generate(e), 1_000).into_val(e),
    ];

    for (rule, code) in operator_denials() {
        f.assert_refused(&f.payout_policy, "set_params", &set_params, &op, rule, code);
        f.assert_refused(&f.account, "add_context_rule", &add_rule, &op, rule, code);
        f.assert_refused(&f.account, "add_signer", &add_signer, &op, rule, code);
        f.assert_refused(&f.account, "remove_policy", &remove_policy, &op, rule, code);
        f.assert_refused(&f.account, "upgrade", &upgrade, &op, rule, code);
        f.assert_refused(&f.account, "unfreeze", &vec![e], &op, rule, code);
        f.assert_refused(&f.account, "execute", &execute, &op, rule, code);
    }
    assert_eq!(f.client().get_context_rules_count(), 2);
    assert_eq!(f.status().max_per_transfer, PER_TRANSFER);
    assert_eq!(f.token().balance(&f.account), 1_000);
}

// ---------------------------------------------------------------- admins

#[test]
fn admins_change_limits_with_the_threshold() {
    let f = Fixture::new();
    let e = &f.e;
    let params = PayoutPolicyParams {
        max_per_transfer: 5,
        ..limits(e)
    };
    let args = vec![
        e,
        f.account.into_val(e),
        PAYOUT_RULE_ID.into_val(e),
        params.into_val(e),
    ];

    let one = [&f.admins[1]];
    let below = SimpleThresholdError::NotAllowed as u32;
    f.assert_refused(
        &f.payout_policy,
        "set_params",
        &args,
        &one,
        ADMIN_RULE_ID,
        below,
    );
    assert_eq!(f.status().max_per_transfer, PER_TRANSFER);

    assert_eq!(
        f.call(
            &f.payout_policy,
            "set_params",
            args,
            &f.admins2(),
            ADMIN_RULE_ID
        ),
        Ok(())
    );
    assert_eq!(f.status().max_per_transfer, 5);
    let to = Address::generate(e);
    f.assert_payout_refused(&to, 6, PayoutPolicyError::TransferLimitExceeded as u32);
    assert_eq!(f.pay(&to, 5), Ok(()));
}

#[test]
fn admins_freeze_the_operator_by_removing_its_rule() {
    let f = Fixture::new();
    let args = vec![&f.e, PAYOUT_RULE_ID.into_val(&f.e)];
    assert_eq!(
        f.call(
            &f.account,
            "remove_context_rule",
            args,
            &f.admins2(),
            ADMIN_RULE_ID
        ),
        Ok(())
    );
    f.assert_payout_refused(
        &Address::generate(&f.e),
        1,
        SmartAccountError::ContextRuleNotFound as u32,
    );
}

#[test]
fn admins_rotate_the_operator_key() {
    let f = Fixture::new();
    let e = &f.e;
    let new_operator = key(10);
    let add = vec![
        e,
        PAYOUT_RULE_ID.into_val(e),
        signer(e, &f.verifier, &new_operator).into_val(e),
    ];
    assert_eq!(
        f.call(&f.account, "add_signer", add, &f.admins2(), ADMIN_RULE_ID),
        Ok(())
    );
    let old_id = f
        .client()
        .get_signer_id(&signer(e, &f.verifier, &f.operator));
    let remove = vec![e, PAYOUT_RULE_ID.into_val(e), old_id.into_val(e)];
    assert_eq!(
        f.call(
            &f.account,
            "remove_signer",
            remove,
            &f.admins2(),
            ADMIN_RULE_ID
        ),
        Ok(())
    );

    let to = Address::generate(e);
    f.assert_payout_refused(&to, 1, SmartAccountError::UnauthorizedSigner as u32);
    let args = f.transfer_args(to.clone(), 1);
    assert_eq!(
        f.call(&f.token, "transfer", args, &[&new_operator], PAYOUT_RULE_ID),
        Ok(())
    );
    assert_eq!(f.token().balance(&to), 1);
}

#[test]
fn admins_can_move_funds_above_the_operator_caps() {
    let f = Fixture::new();
    let cold = Address::generate(&f.e);
    let args = f.transfer_args(cold.clone(), 900);
    f.assert_refused(
        &f.token,
        "transfer",
        &args,
        &[&f.admins[0]],
        ADMIN_RULE_ID,
        SimpleThresholdError::NotAllowed as u32,
    );
    assert_eq!(
        f.call(&f.token, "transfer", args, &f.admins2(), ADMIN_RULE_ID),
        Ok(())
    );
    assert_eq!(f.token().balance(&cold), 900);
}

#[test]
fn admins_change_the_threshold_through_execute() {
    let f = Fixture::new();
    let e = &f.e;
    let rule = f.client().get_context_rule(&ADMIN_RULE_ID);
    let inner = vec![e, 3u32.into_val(e), rule.into_val(e), f.account.into_val(e)];

    // Directly: the policy would be re-entered by __check_auth.
    assert!(f
        .call(
            &f.threshold_policy,
            "set_threshold",
            inner.clone(),
            &f.admins2(),
            ADMIN_RULE_ID
        )
        .is_err());

    let args = vec![
        e,
        f.threshold_policy.into_val(e),
        Symbol::new(e, "set_threshold").into_val(e),
        inner.into_val(e),
    ];
    assert_eq!(
        f.call(&f.account, "execute", args, &f.admins2(), ADMIN_RULE_ID),
        Ok(())
    );
    let threshold = ThresholdPolicyClient::new(e, &f.threshold_policy);
    assert_eq!(threshold.get_threshold(&ADMIN_RULE_ID, &f.account), 3);

    // Two admins are no longer enough.
    let transfer = f.transfer_args(Address::generate(e), 1);
    f.assert_refused(
        &f.token,
        "transfer",
        &transfer,
        &f.admins2(),
        ADMIN_RULE_ID,
        SimpleThresholdError::NotAllowed as u32,
    );
}

#[test]
fn not_even_admins_can_lock_the_account() {
    let f = Fixture::new();
    let e = &f.e;
    let all = [&f.admins[0], &f.admins[1], &f.admins[2]];

    let remove = vec![e, ADMIN_RULE_ID.into_val(e)];
    let protected = Error::from(PooledAccountError::AdminRuleProtected);
    assert_eq!(
        f.call(
            &f.account,
            "remove_context_rule",
            remove,
            &all,
            ADMIN_RULE_ID
        ),
        Err(protected)
    );

    let expire = vec![e, ADMIN_RULE_ID.into_val(e), Some(500u32).into_val(e)];
    assert_eq!(
        f.call(
            &f.account,
            "update_context_rule_valid_until",
            expire,
            &all,
            ADMIN_RULE_ID
        ),
        Err(protected)
    );

    assert_eq!(
        f.client().get_context_rule(&ADMIN_RULE_ID).valid_until,
        None
    );
    assert_eq!(f.client().get_context_rules_count(), 2);
}

#[test]
fn admins_can_expire_a_payout_rule() {
    let f = Fixture::new();
    let e = &f.e;
    let args = vec![e, PAYOUT_RULE_ID.into_val(e), Some(150u32).into_val(e)];
    assert_eq!(
        f.call(
            &f.account,
            "update_context_rule_valid_until",
            args,
            &f.admins2(),
            ADMIN_RULE_ID
        ),
        Ok(())
    );
    let to = Address::generate(e);
    assert_eq!(f.pay(&to, 1), Ok(()));
    e.ledger().set_sequence_number(151);
    f.assert_payout_refused(&to, 1, SmartAccountError::UnvalidatedContext as u32);
}
