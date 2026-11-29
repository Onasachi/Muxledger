extern crate std;

use proptest::prelude::*;
use soroban_sdk::{
    auth::{Context, ContractContext, ContractExecutable, CreateContractHostFnContext},
    contract, contractimpl, symbol_short,
    testutils::{Address as _, Ledger, MuxedAddress as _},
    vec, Address, Bytes, BytesN, Env, IntoVal, MuxedAddress, String, Symbol, Val, Vec,
};
use stellar_accounts::smart_account::{ContextRule, ContextRuleType, Signer};

use crate::{
    PayoutPolicy, PayoutPolicyClient, PayoutPolicyError, PayoutPolicyParams, BUCKETS,
    MAX_DESTINATIONS, MIN_WINDOW_SECONDS,
};

/// Stand-in for the pooled account: calls the policy as its direct invoker, as
/// `__check_auth` does.
#[contract]
struct Account;

#[contractimpl]
impl Account {
    pub fn install(e: Env, policy: Address, params: PayoutPolicyParams, rule: ContextRule) {
        e.invoke_contract::<Val>(
            &policy,
            &Symbol::new(&e, "install"),
            vec![
                &e,
                params.into_val(&e),
                rule.into_val(&e),
                e.current_contract_address().into_val(&e),
            ],
        );
    }

    pub fn enforce(
        e: Env,
        policy: Address,
        context: Context,
        signers: Vec<Signer>,
        rule: ContextRule,
    ) {
        e.invoke_contract::<Val>(
            &policy,
            &Symbol::new(&e, "enforce"),
            vec![
                &e,
                context.into_val(&e),
                signers.into_val(&e),
                rule.into_val(&e),
                e.current_contract_address().into_val(&e),
            ],
        );
    }

    pub fn uninstall(e: Env, policy: Address, rule: ContextRule) {
        e.invoke_contract::<Val>(
            &policy,
            &Symbol::new(&e, "uninstall"),
            vec![
                &e,
                rule.into_val(&e),
                e.current_contract_address().into_val(&e),
            ],
        );
    }

    pub fn set_params(e: Env, policy: Address, rule_id: u32, params: PayoutPolicyParams) {
        e.invoke_contract::<Val>(
            &policy,
            &Symbol::new(&e, "set_params"),
            vec![
                &e,
                e.current_contract_address().into_val(&e),
                rule_id.into_val(&e),
                params.into_val(&e),
            ],
        );
    }
}

const DAY: u64 = 86_400;
const T0: u64 = 1_800_000_000;

struct Fixture {
    e: Env,
    policy: Address,
    account: Address,
    token: Address,
    operator: Signer,
}

impl Fixture {
    fn new() -> Self {
        let e = Env::default();
        e.cost_estimate().budget().reset_unlimited();
        e.ledger().set_timestamp(T0);
        let verifier = Address::generate(&e);
        Self {
            policy: e.register(PayoutPolicy, ()),
            account: e.register(Account, ()),
            token: Address::generate(&e),
            operator: Signer::External(verifier, Bytes::from_array(&e, &[1u8; 32])),
            e,
        }
    }

    fn installed(per_transfer: i128, per_window: i128) -> Self {
        let f = Self::new();
        f.install(f.params(per_transfer, per_window)).unwrap();
        f
    }

    fn params(&self, per_transfer: i128, per_window: i128) -> PayoutPolicyParams {
        PayoutPolicyParams {
            max_per_transfer: per_transfer,
            max_per_window: per_window,
            window_seconds: DAY,
            allowed_destinations: Vec::new(&self.e),
        }
    }

    fn rule(&self) -> ContextRule {
        ContextRule {
            id: 1,
            context_type: ContextRuleType::CallContract(self.token.clone()),
            name: String::from_str(&self.e, "payout"),
            signers: vec![&self.e, self.operator.clone()],
            signer_ids: vec![&self.e, 0],
            policies: vec![&self.e, self.policy.clone()],
            policy_ids: vec![&self.e, 0],
            valid_until: None,
        }
    }

    fn install(&self, params: PayoutPolicyParams) -> Result<(), PayoutPolicyError> {
        self.install_rule(params, self.rule())
    }

    fn install_rule(
        &self,
        params: PayoutPolicyParams,
        rule: ContextRule,
    ) -> Result<(), PayoutPolicyError> {
        flatten(AccountClient::new(&self.e, &self.account).try_install(
            &self.policy,
            &params,
            &rule,
        ))
    }

    fn call(&self, contract: &Address, f: Symbol, args: Vec<Val>) -> Context {
        Context::Contract(ContractContext {
            contract: contract.clone(),
            fn_name: f,
            args,
        })
    }

    fn transfer_context(&self, to: impl IntoVal<Env, Val>, amount: i128) -> Context {
        self.call(
            &self.token,
            symbol_short!("transfer"),
            vec![
                &self.e,
                self.account.into_val(&self.e),
                to.into_val(&self.e),
                amount.into_val(&self.e),
            ],
        )
    }

    fn enforce(&self, context: Context) -> Result<(), PayoutPolicyError> {
        self.enforce_with(context, vec![&self.e, self.operator.clone()], self.rule())
    }

    fn enforce_with(
        &self,
        context: Context,
        signers: Vec<Signer>,
        rule: ContextRule,
    ) -> Result<(), PayoutPolicyError> {
        flatten(AccountClient::new(&self.e, &self.account).try_enforce(
            &self.policy,
            &context,
            &signers,
            &rule,
        ))
    }

    fn pay(&self, amount: i128) -> Result<(), PayoutPolicyError> {
        self.enforce(self.transfer_context(Address::generate(&self.e), amount))
    }

    fn set_params(&self, params: PayoutPolicyParams) -> Result<(), PayoutPolicyError> {
        flatten(AccountClient::new(&self.e, &self.account).try_set_params(
            &self.policy,
            &1,
            &params,
        ))
    }

    fn client(&self) -> PayoutPolicyClient<'_> {
        PayoutPolicyClient::new(&self.e, &self.policy)
    }

    fn spent(&self) -> i128 {
        self.client().status(&self.account, &1).spent_in_window
    }

    fn remaining(&self) -> i128 {
        self.client().status(&self.account, &1).remaining_in_window
    }

    fn at(&self, seconds: u64) -> &Self {
        self.e.ledger().set_timestamp(T0 + seconds);
        self
    }
}

/// Collapses a `try_` call into the policy error it failed with. The error
/// crosses one contract boundary (the account stand-in), so it surfaces as a
/// plain `soroban_sdk::Error`.
fn flatten<T, E1: core::fmt::Debug>(
    r: Result<Result<T, E1>, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>,
) -> Result<(), PayoutPolicyError> {
    match r {
        Ok(_) => Ok(()),
        Err(Ok(err)) => Err(PayoutPolicyError::try_from(err).expect("a policy error")),
        Err(Err(e)) => panic!("unexpected host error {e:?}"),
    }
}

// ---------------------------------------------------------------- happy path

#[test]
fn allows_a_transfer_within_limits_and_records_it() {
    let f = Fixture::installed(100, 1_000);
    assert_eq!(f.pay(100), Ok(()));
    assert_eq!(f.pay(40), Ok(()));
    assert_eq!(f.spent(), 140);
    assert_eq!(f.remaining(), 860);
}

#[test]
fn accepts_muxed_destinations() {
    let f = Fixture::installed(100, 1_000);
    let to = MuxedAddress::generate(&f.e);
    assert_eq!(f.enforce(f.transfer_context(to, 10)), Ok(()));
}

// ---------------------------------------------------------------- caps

#[test]
fn rejects_above_the_per_transfer_cap() {
    let f = Fixture::installed(100, 1_000);
    assert_eq!(f.pay(101), Err(PayoutPolicyError::TransferLimitExceeded));
    assert_eq!(f.spent(), 0);
}

#[test]
fn rejects_above_the_rolling_cap() {
    let f = Fixture::installed(100, 250);
    f.pay(100).unwrap();
    f.pay(100).unwrap();
    assert_eq!(f.pay(51), Err(PayoutPolicyError::WindowLimitExceeded));
    assert_eq!(f.pay(50), Ok(()));
    assert_eq!(f.pay(1), Err(PayoutPolicyError::WindowLimitExceeded));
}

#[test]
fn rejects_non_positive_amounts() {
    let f = Fixture::installed(100, 1_000);
    assert_eq!(f.pay(0), Err(PayoutPolicyError::InvalidAmount));
    assert_eq!(f.pay(-1), Err(PayoutPolicyError::InvalidAmount));
    assert_eq!(f.pay(i128::MIN), Err(PayoutPolicyError::InvalidAmount));
}

#[test]
fn extreme_amounts_do_not_overflow() {
    let f = Fixture::installed(i128::MAX, i128::MAX);
    assert_eq!(f.pay(i128::MAX), Ok(()));
    assert_eq!(f.pay(1), Err(PayoutPolicyError::WindowLimitExceeded));
    assert_eq!(f.remaining(), 0);
}

// ---------------------------------------------------------------- window

#[test]
fn spending_is_still_counted_one_second_before_the_window_ends() {
    let f = Fixture::installed(100, 100);
    f.pay(100).unwrap();
    f.at(DAY - 1);
    assert_eq!(f.pay(1), Err(PayoutPolicyError::WindowLimitExceeded));
}

#[test]
fn spending_is_forgotten_after_window_plus_one_bucket() {
    let f = Fixture::installed(100, 100);
    f.pay(100).unwrap();
    f.at(DAY + DAY / BUCKETS);
    assert_eq!(f.spent(), 0);
    assert_eq!(f.pay(100), Ok(()));
}

#[test]
fn window_frees_up_gradually() {
    let f = Fixture::installed(50, 100);
    f.pay(50).unwrap();
    f.at(DAY / 2).pay(50).unwrap();
    assert_eq!(f.pay(1), Err(PayoutPolicyError::WindowLimitExceeded));
    // The first half has left the window, the second has not.
    f.at(DAY + DAY / BUCKETS);
    assert_eq!(f.spent(), 50);
    assert_eq!(f.pay(50), Ok(()));
    assert_eq!(f.pay(1), Err(PayoutPolicyError::WindowLimitExceeded));
}

/// CAP-88: consecutive ledgers may close within the same second.
#[test]
fn many_transfers_in_the_same_second_share_one_bucket() {
    let f = Fixture::installed(1, 2_000);
    // More than OZ spending_limit's 815-entry history could hold.
    for _ in 0..1_000 {
        f.pay(1).unwrap();
    }
    assert_eq!(f.spent(), 1_000);
}

#[test]
fn storage_stays_bounded() {
    let f = Fixture::installed(1, 1_000_000);
    for hour in 0..200u64 {
        f.at(hour * 3_600).pay(1).unwrap();
    }
    let buckets =
        f.e.as_contract(&f.policy, || crate::load(&f.e, &f.account, 1).buckets.len());
    assert!(buckets as u64 <= BUCKETS + 1, "{buckets}");
}

// ---------------------------------------------------------------- what is called

#[test]
fn rejects_everything_but_transfer() {
    let f = Fixture::installed(100, 1_000);
    let e = &f.e;
    let other = Address::generate(e);
    for name in [
        "approve",
        "burn",
        "transfer_from",
        "burn_from",
        "set_admin",
        "mint",
        "clawback",
    ] {
        let ctx = f.call(
            &f.token,
            Symbol::new(e, name),
            vec![
                e,
                f.account.into_val(e),
                other.into_val(e),
                1i128.into_val(e),
            ],
        );
        assert_eq!(f.enforce(ctx), Err(PayoutPolicyError::NotAllowed), "{name}");
    }
}

#[test]
fn rejects_transfer_on_another_token() {
    let f = Fixture::installed(100, 1_000);
    let e = &f.e;
    let ctx = f.call(
        &Address::generate(e),
        symbol_short!("transfer"),
        vec![
            e,
            f.account.into_val(e),
            Address::generate(e).into_val(e),
            1i128.into_val(e),
        ],
    );
    assert_eq!(f.enforce(ctx), Err(PayoutPolicyError::NotAllowed));
}

#[test]
fn rejects_transfer_from_someone_else() {
    let f = Fixture::installed(100, 1_000);
    let e = &f.e;
    let ctx = f.call(
        &f.token,
        symbol_short!("transfer"),
        vec![
            e,
            Address::generate(e).into_val(e),
            Address::generate(e).into_val(e),
            1i128.into_val(e),
        ],
    );
    assert_eq!(f.enforce(ctx), Err(PayoutPolicyError::NotAllowed));
}

#[test]
fn rejects_malformed_arguments() {
    let f = Fixture::installed(100, 1_000);
    let e = &f.e;
    let to = Address::generate(e);
    let t = symbol_short!("transfer");
    let cases: [Vec<Val>; 6] = [
        vec![e],
        vec![e, f.account.into_val(e), to.into_val(e)],
        vec![
            e,
            f.account.into_val(e),
            to.into_val(e),
            1i128.into_val(e),
            1i128.into_val(e),
        ],
        // amount of the wrong type
        vec![e, f.account.into_val(e), to.into_val(e), 1u32.into_val(e)],
        // destination of the wrong type
        vec![
            e,
            f.account.into_val(e),
            5u32.into_val(e),
            1i128.into_val(e),
        ],
        // source of the wrong type
        vec![e, 5u32.into_val(e), to.into_val(e), 1i128.into_val(e)],
    ];
    for args in cases {
        assert_eq!(
            f.enforce(f.call(&f.token, t.clone(), args)),
            Err(PayoutPolicyError::NotAllowed)
        );
    }
}

#[test]
fn rejects_contract_creation() {
    let f = Fixture::installed(100, 1_000);
    let ctx = Context::CreateContractHostFn(CreateContractHostFnContext {
        executable: ContractExecutable::Wasm(BytesN::from_array(&f.e, &[0; 32])),
        salt: BytesN::from_array(&f.e, &[0; 32]),
    });
    assert_eq!(f.enforce(ctx), Err(PayoutPolicyError::NotAllowed));
}

// ---------------------------------------------------------------- who signs

#[test]
fn rejects_without_any_signer() {
    let f = Fixture::installed(100, 1_000);
    let ctx = f.transfer_context(Address::generate(&f.e), 1);
    assert_eq!(
        f.enforce_with(ctx, Vec::new(&f.e), f.rule()),
        Err(PayoutPolicyError::MissingSigner)
    );
}

#[test]
fn rejects_when_one_of_two_operators_is_missing() {
    let f = Fixture::installed(100, 1_000);
    let mut rule = f.rule();
    rule.signers
        .push_back(Signer::Delegated(Address::generate(&f.e)));
    let ctx = f.transfer_context(Address::generate(&f.e), 1);
    assert_eq!(
        f.enforce_with(ctx, vec![&f.e, f.operator.clone()], rule),
        Err(PayoutPolicyError::MissingSigner)
    );
}

#[test]
fn rejects_callers_other_than_the_account() {
    let f = Fixture::installed(100, 1_000);
    // No auth mocked: the account did not authorize this.
    let r = f.client().try_enforce(
        &f.transfer_context(Address::generate(&f.e), 1),
        &vec![&f.e, f.operator.clone()],
        &f.rule(),
        &f.account,
    );
    assert!(r.is_err());
    assert_eq!(f.spent(), 0);
}

#[test]
fn rejects_param_changes_by_outsiders() {
    let f = Fixture::installed(100, 1_000);
    assert!(f
        .client()
        .try_set_params(&f.account, &1, &f.params(1_000, 1_000))
        .is_err());
    assert_eq!(f.client().status(&f.account, &1).max_per_transfer, 100);
}

// ---------------------------------------------------------------- allow-list

#[test]
fn allow_list_matches_the_base_address() {
    let f = Fixture::new();
    let treasury = MuxedAddress::generate(&f.e);
    let mut params = f.params(100, 1_000);
    params.allowed_destinations = vec![&f.e, treasury.address()];
    f.install(params).unwrap();

    assert_eq!(f.enforce(f.transfer_context(treasury.address(), 1)), Ok(()));
    // Muxed form of an allowed base address is the same holder.
    assert_eq!(f.enforce(f.transfer_context(treasury.clone(), 1)), Ok(()));
    assert_eq!(f.pay(1), Err(PayoutPolicyError::DestinationNotAllowed));
}

// ---------------------------------------------------------------- lifecycle

#[test]
fn rejects_unusable_params() {
    let f = Fixture::new();
    let ok = f.params(100, 1_000);
    let cases = [
        PayoutPolicyParams {
            max_per_transfer: 0,
            ..ok.clone()
        },
        PayoutPolicyParams {
            max_per_transfer: -1,
            ..ok.clone()
        },
        PayoutPolicyParams {
            max_per_window: 0,
            ..ok.clone()
        },
        PayoutPolicyParams {
            max_per_transfer: 1_001,
            ..ok.clone()
        },
        PayoutPolicyParams {
            window_seconds: 0,
            ..ok.clone()
        },
        PayoutPolicyParams {
            window_seconds: MIN_WINDOW_SECONDS - 1,
            ..ok.clone()
        },
    ];
    for params in cases {
        assert_eq!(f.install(params), Err(PayoutPolicyError::InvalidParams));
    }
    let mut many = Vec::new(&f.e);
    for _ in 0..=MAX_DESTINATIONS {
        many.push_back(Address::generate(&f.e));
    }
    assert_eq!(
        f.install(PayoutPolicyParams {
            allowed_destinations: many,
            ..ok
        }),
        Err(PayoutPolicyError::TooManyDestinations)
    );
}

#[test]
fn refuses_rules_it_cannot_protect() {
    let f = Fixture::new();
    let mut default_rule = f.rule();
    default_rule.context_type = ContextRuleType::Default;
    assert_eq!(
        f.install_rule(f.params(1, 1), default_rule),
        Err(PayoutPolicyError::OnlyCallContractAllowed)
    );
    let mut unsigned = f.rule();
    unsigned.signers = Vec::new(&f.e);
    assert_eq!(
        f.install_rule(f.params(1, 1), unsigned),
        Err(PayoutPolicyError::MissingSigner)
    );
}

#[test]
fn reinstalling_cannot_reset_usage() {
    let f = Fixture::installed(100, 100);
    f.pay(100).unwrap();
    assert_eq!(
        f.install(f.params(100, 100)),
        Err(PayoutPolicyError::AlreadyInstalled)
    );
    assert_eq!(f.pay(1), Err(PayoutPolicyError::WindowLimitExceeded));
}

#[test]
fn changing_limits_keeps_usage() {
    let f = Fixture::installed(100, 100);
    f.pay(100).unwrap();

    f.set_params(f.params(100, 150)).unwrap();
    assert_eq!(f.remaining(), 50);

    // Lowered below what was already spent: blocked, not underflowed.
    f.set_params(f.params(10, 10)).unwrap();
    assert_eq!(f.remaining(), 0);
    assert_eq!(f.pay(1), Err(PayoutPolicyError::WindowLimitExceeded));
}

#[test]
fn changing_the_window_length_keeps_usage() {
    let f = Fixture::installed(100, 100);
    f.pay(100).unwrap();
    for window_seconds in [MIN_WINDOW_SECONDS, 5_000, 7 * DAY, DAY] {
        f.set_params(PayoutPolicyParams {
            window_seconds,
            ..f.params(100, 100)
        })
        .unwrap();
        assert_eq!(f.spent(), 100, "window {window_seconds}");
        assert_eq!(f.pay(1), Err(PayoutPolicyError::WindowLimitExceeded));
    }
}

#[test]
fn paying_itself_is_not_a_payout() {
    let f = Fixture::installed(100, 100);
    assert_eq!(
        f.enforce(f.transfer_context(f.account.clone(), 1)),
        Err(PayoutPolicyError::NotAllowed)
    );
    assert_eq!(f.spent(), 0);
}

#[test]
fn uninstall_removes_state_and_requires_installation() {
    let f = Fixture::installed(100, 100);
    let account = AccountClient::new(&f.e, &f.account);
    account.uninstall(&f.policy, &f.rule());
    assert_eq!(f.pay(1), Err(PayoutPolicyError::NotInstalled));
    assert_eq!(
        flatten(account.try_uninstall(&f.policy, &f.rule())),
        Err(PayoutPolicyError::NotInstalled)
    );
}

#[test]
fn accounts_and_rules_do_not_share_limits() {
    let f = Fixture::installed(100, 100);
    f.pay(100).unwrap();

    let other_rule = ContextRule { id: 2, ..f.rule() };
    f.install_rule(f.params(100, 100), other_rule.clone())
        .unwrap();
    let ctx = f.transfer_context(Address::generate(&f.e), 100);
    assert_eq!(
        f.enforce_with(ctx, vec![&f.e, f.operator.clone()], other_rule),
        Ok(())
    );
}

// ---------------------------------------------------------------- property

/// Largest total inside any interval of `window` seconds.
fn worst_window(paid: &[(u64, i128)], window: u64) -> i128 {
    let sums = paid.iter().enumerate().map(|(i, (start, _))| {
        paid[i..]
            .iter()
            .filter(|(at, _)| *at < start + window)
            .map(|(_, amount)| amount)
            .sum::<i128>()
    });
    sums.max().unwrap_or(0)
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(200))]

    /// Any window length, any phase of the clock against the buckets, and a spender who
    /// takes whatever is left at the worst moments.
    #[test]
    fn holds_for_any_window_length_and_phase(
        window in prop_oneof![
            3_600u64..3_700, 5_000u64..9_000, 86_300u64..86_500, 604_000u64..605_000
        ],
        phase in 0u64..1_000_000,
        steps in prop::collection::vec((0u64..1_000_000, 0u8..10, 1i128..400), 1..60),
    ) {
        const CAP: i128 = 300;
        let f = Fixture::new();
        f.at(phase);
        f.install(PayoutPolicyParams {
            window_seconds: window,
            ..f.params(CAP, CAP)
        }).unwrap();
        let bucket = window.div_ceil(BUCKETS);
        let mut now = phase;
        let mut paid: std::vec::Vec<(u64, i128)> = std::vec::Vec::new();
        for (jump, kind, amount) in steps {
            now += match kind {
                0 => 0,
                1 => 1,
                2 => jump % (bucket + 1),
                3 => bucket - 1,
                4 => bucket,
                5 => window - 1,
                6 => window,
                7 => window + 1,
                8 => jump % (2 * window),
                _ => bucket * (jump % 30),
            };
            f.at(now);
            let amount = if kind % 2 == 0 { f.remaining().max(1) } else { amount };
            if f.pay(amount).is_ok() {
                paid.push((now, amount));
            }
            let recent: i128 =
                paid.iter().filter(|(at, _)| *at + window > now).map(|(_, a)| a).sum();
            prop_assert!(f.spent() >= recent, "{} < {recent}", f.spent());
        }
        prop_assert!(worst_window(&paid, window) <= CAP);
    }

    /// Nothing stays blocked for longer than the window and one bucket.
    #[test]
    fn what_was_spent_is_free_again_in_time(window in 3_600u64..1_000_000, phase in 0u64..1_000_000) {
        let f = Fixture::new();
        f.at(phase);
        f.install(PayoutPolicyParams {
            window_seconds: window,
            ..f.params(100, 100)
        }).unwrap();
        f.pay(100).unwrap();
        f.at(phase + (BUCKETS + 1) * window.div_ceil(BUCKETS));
        prop_assert_eq!(f.spent(), 0);
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    /// For any sequence of payments and pauses, the total that got through in
    /// *any* true rolling window never exceeds the cap, and the stored sum never
    /// under-reports real usage.
    #[test]
    fn never_exceeds_the_cap_in_any_rolling_window(
        steps in prop::collection::vec((1i128..120, 0u64..20_000), 1..80),
    ) {
        const CAP: i128 = 300;
        let f = Fixture::installed(100, CAP);
        let mut now = 0u64;
        let mut paid: std::vec::Vec<(u64, i128)> = std::vec::Vec::new();

        for (amount, pause) in steps {
            now += pause;
            f.at(now);
            if f.pay(amount).is_ok() {
                paid.push((now, amount));
            }
            let true_window: i128 =
                paid.iter().filter(|(t, _)| *t + DAY > now).map(|(_, a)| a).sum();
            prop_assert!(true_window <= CAP, "{true_window} in window at {now}");
            prop_assert!(f.spent() >= true_window);
        }
    }
}
