//! What the account does not let even its admins do, and what nobody can do.
use std::vec::Vec as StdVec;

use super::*;
use crate::MAX_GUARDIANS;

fn refused(code: PooledAccountError) -> Result<(), Error> {
    Err(Error::from(code))
}

/// The admins can still act: as many of them as the threshold asks for.
#[track_caller]
fn assert_admins_can_act(f: &Fixture, known: &[SigningKey]) {
    let rule = f.client().get_context_rule(&ADMIN_RULE_ID);
    let listed: StdVec<&SigningKey> = known
        .iter()
        .filter(|k| rule.signers.contains(signer(&f.e, &f.verifier, k)))
        .collect();
    assert_eq!(listed.len() as u32, rule.signers.len());
    let enough = &listed[..f.threshold() as usize];
    let args = f.transfer_args(Address::generate(&f.e), 1);
    assert_eq!(
        f.why(&f.token, "transfer", &args, enough, ADMIN_RULE_ID),
        Ok(())
    );
}

// ---------------------------------------------------------------- the admin rule

#[test]
fn the_admin_policy_cannot_be_taken_away_by_any_route() {
    let f = Fixture::new();
    let e = &f.e;
    let rule = f.client().get_context_rule(&ADMIN_RULE_ID);
    let own: Vec<Val> = vec![e, rule.clone().into_val(e), f.account.into_val(e)];
    let install: Vec<Val> = vec![
        e,
        SimpleThresholdAccountParams { threshold: 1 }.into_val(e),
        rule.into_val(e),
        f.account.into_val(e),
    ];
    let protected = || refused(PooledAccountError::AdminRuleProtected);
    assert_eq!(
        f.execute(&f.threshold_policy, "uninstall", own.clone()),
        protected()
    );
    assert_eq!(
        f.execute(&f.threshold_policy, "install", install),
        protected()
    );
    let id = f.client().get_policy_id(&f.threshold_policy);
    let remove = vec![e, ADMIN_RULE_ID.into_val(e), id.into_val(e)];
    assert_eq!(f.admin("remove_policy", remove), protected());
    let dead = e.register(DeadPolicy, ());
    let add = vec![
        e,
        ADMIN_RULE_ID.into_val(e),
        dead.into_val(e),
        0u32.into_val(e),
    ];
    assert_eq!(f.admin("add_policy", add), protected());
    // Directly, the policy would be re-entered by the account's own check.
    assert!(f
        .call(
            &f.threshold_policy,
            "uninstall",
            own,
            &f.admins2(),
            ADMIN_RULE_ID
        )
        .is_err());
    assert_admins_can_act(&f, &f.admins);
}

/// Installs fine, then refuses everything.
#[contract]
struct DeadPolicy;

#[contractimpl]
impl DeadPolicy {
    pub fn install(_e: Env, _p: Val, _rule: Val, _account: Address) {}
    pub fn uninstall(_e: Env, _rule: Val, _account: Address) {}
    pub fn enforce(_e: Env, _c: Val, _s: Val, _r: Val, _a: Address) {
        panic!()
    }
    pub fn get_threshold(_e: Env, _id: u32, _account: Address) -> u32 {
        1
    }
}

#[test]
fn the_threshold_stays_within_reach_whatever_rule_it_is_told() {
    let f = Fixture::new();
    let e = &f.e;
    let mut fake = f.client().get_context_rule(&ADMIN_RULE_ID);
    for seed in 50..60 {
        fake.signers.push_back(signer(e, &f.verifier, &key(seed)));
    }
    let args = f.set_threshold_args(13, fake);
    assert_eq!(
        f.execute(&f.threshold_policy, "set_threshold", args),
        refused(PooledAccountError::AdminsCouldNotSign)
    );
    assert_eq!(f.threshold(), 2);
    assert_admins_can_act(&f, &f.admins);
}

#[test]
fn two_removals_that_are_each_fine_cannot_leave_too_few_admins() {
    let f = Fixture::new();
    let e = &f.e;
    let remove = |i: usize| -> Vec<Val> {
        let id = f
            .client()
            .get_signer_id(&signer(e, &f.verifier, &f.admins[i]));
        vec![e, ADMIN_RULE_ID.into_val(e), id.into_val(e)]
    };
    // Both signed while there were three admins, by two who stay.
    let keys = [&f.admins[1], &f.admins[2]];
    let (a, b) = (remove(0), remove(1));
    let first = f.entry(&f.account, "remove_signer", &a, &keys, ADMIN_RULE_ID);
    let second = f.entry(&f.account, "remove_signer", &b, &keys, ADMIN_RULE_ID);
    assert_eq!(f.submit(&f.account, "remove_signer", a, first), Ok(()));
    assert_eq!(
        f.submit(&f.account, "remove_signer", b, second),
        refused(PooledAccountError::AdminsCouldNotSign)
    );
    assert_admins_can_act(&f, &f.admins);
}

#[test]
fn a_higher_threshold_and_a_removal_cannot_cross_in_either_order() {
    let all = |f: &Fixture| {
        [
            f.admins[0].clone(),
            f.admins[1].clone(),
            f.admins[2].clone(),
        ]
    };
    let remove = |f: &Fixture| -> Vec<Val> {
        let e = &f.e;
        let id = f
            .client()
            .get_signer_id(&signer(e, &f.verifier, &f.admins[1]));
        vec![e, ADMIN_RULE_ID.into_val(e), id.into_val(e)]
    };
    // The threshold first: then nobody can be removed.
    let f = Fixture::new();
    let args = f.set_threshold_args(3, f.client().get_context_rule(&ADMIN_RULE_ID));
    assert_eq!(
        f.execute(&f.threshold_policy, "set_threshold", args),
        Ok(())
    );
    let keys = all(&f);
    let keys: StdVec<&SigningKey> = keys.iter().collect();
    assert_eq!(
        f.call(
            &f.account,
            "remove_signer",
            remove(&f),
            &keys,
            ADMIN_RULE_ID
        ),
        refused(PooledAccountError::AdminsCouldNotSign)
    );
    assert_admins_can_act(&f, &f.admins);

    // The removal first: then the threshold, prepared before it, is out of reach.
    let f = Fixture::new();
    let stale = f.client().get_context_rule(&ADMIN_RULE_ID);
    assert_eq!(f.admin("remove_signer", remove(&f)), Ok(()));
    let args = f.set_threshold_args(3, stale);
    assert_eq!(
        f.execute(&f.threshold_policy, "set_threshold", args),
        refused(PooledAccountError::AdminsCouldNotSign)
    );
    assert_admins_can_act(&f, &f.admins);
}

#[test]
fn what_admins_do_need_still_works() {
    let f = Fixture::new();
    let e = &f.e;
    let new = key(77);

    // A lost admin key is replaced.
    let lost = f
        .client()
        .get_signer_id(&signer(e, &f.verifier, &f.admins[1]));
    assert_eq!(
        f.admin(
            "remove_signer",
            vec![e, ADMIN_RULE_ID.into_val(e), lost.into_val(e)]
        ),
        Ok(())
    );
    let add = signer(e, &f.verifier, &new).into_val(e);
    assert_eq!(
        f.admin("add_signer", vec![e, ADMIN_RULE_ID.into_val(e), add]),
        Ok(())
    );
    // The threshold goes up, and the two that were enough are not.
    let rule = f.client().get_context_rule(&ADMIN_RULE_ID);
    let up = f.set_threshold_args(3, rule.clone());
    assert_eq!(f.execute(&f.threshold_policy, "set_threshold", up), Ok(()));
    let down = f.set_threshold_args(2, rule);
    assert!(f
        .execute(&f.threshold_policy, "set_threshold", down)
        .is_err());

    // The payout policy is replaced, new one first.
    let f = Fixture::new();
    let e = &f.e;
    let other = e.register(PayoutPolicy, ());
    assert_eq!(
        f.admin(
            "add_policy",
            vec![
                e,
                PAYOUT_RULE_ID.into_val(e),
                other.into_val(e),
                limits(e).into_val(e)
            ]
        ),
        Ok(())
    );
    let old = f.client().get_policy_id(&f.payout_policy);
    assert_eq!(
        f.admin(
            "remove_policy",
            vec![e, PAYOUT_RULE_ID.into_val(e), old.into_val(e)]
        ),
        Ok(())
    );
    assert_eq!(f.pay(&Address::generate(e), 10), Ok(()));
    // Anything else goes through `execute`.
    let args = f.transfer_args(Address::generate(e), 500);
    assert_eq!(f.execute(&f.token, "transfer", args), Ok(()));
}

// ---------------------------------------------------------------- other rules

#[test]
fn a_payout_rule_always_has_a_policy_and_a_signer() {
    let f = Fixture::new();
    let e = &f.e;
    let id = f.client().get_policy_id(&f.payout_policy);
    assert_eq!(
        f.admin(
            "remove_policy",
            vec![e, PAYOUT_RULE_ID.into_val(e), id.into_val(e)]
        ),
        refused(PooledAccountError::PayoutRuleWithoutPolicy)
    );
    let id = f
        .client()
        .get_signer_id(&signer(e, &f.verifier, &f.operator));
    assert!(f
        .admin(
            "remove_signer",
            vec![e, PAYOUT_RULE_ID.into_val(e), id.into_val(e)]
        )
        .is_err());
    let token = ContractRuleFor(asset(e));
    let operator = vec![e, signer(e, &f.verifier, &f.operator)];
    let policies = || map![e, (f.payout_policy.clone(), limits(e).into_val(e))];
    assert_eq!(
        f.add_context_rule(token.rule(), operator.clone(), Map::new(e)),
        refused(PooledAccountError::PayoutRuleWithoutPolicy)
    );
    assert_eq!(
        f.add_context_rule(token.rule(), Vec::new(e), policies()),
        refused(PooledAccountError::NoOperator)
    );
    assert_eq!(
        f.add_context_rule(token.rule(), operator, policies()),
        Ok(())
    );
}

struct ContractRuleFor(Address);

impl ContractRuleFor {
    fn rule(&self) -> ContextRuleType {
        ContextRuleType::CallContract(self.0.clone())
    }
}

#[test]
fn rules_are_about_stellar_assets_and_nothing_else() {
    let f = Fixture::new();
    let e = &f.e;
    let someone = vec![e, signer(e, &f.verifier, &key(40))];
    let policies = map![e, (f.payout_policy.clone(), limits(e).into_val(e))];
    for context_type in [
        ContextRuleType::Default,
        ContextRuleType::CallContract(f.account.clone()),
        ContextRuleType::CallContract(f.threshold_policy.clone()),
        ContextRuleType::CallContract(f.payout_policy.clone()),
        ContextRuleType::CallContract(f.verifier.clone()),
        ContextRuleType::CallContract(Address::generate(e)),
        ContextRuleType::CreateContract(BytesN::from_array(e, &[1; 32])),
    ] {
        assert_eq!(
            f.add_context_rule(context_type, someone.clone(), policies.clone()),
            refused(PooledAccountError::OnlyStellarAssets)
        );
    }
    assert_eq!(f.client().get_context_rules_count(), 2);
}

#[test]
fn nobody_is_an_admin_and_an_operator() {
    let f = Fixture::new();
    let e = &f.e;
    let no = || refused(PooledAccountError::OperatorIsAdmin);
    let other_verifier = e.register(Ed25519Verifier, ());
    let add =
        |rule: u32, s: Signer| f.admin("add_signer", vec![e, rule.into_val(e), s.into_val(e)]);

    assert_eq!(
        add(ADMIN_RULE_ID, signer(e, &f.verifier, &f.operator)),
        no()
    );
    assert_eq!(
        add(PAYOUT_RULE_ID, signer(e, &f.verifier, &f.admins[0])),
        no()
    );
    // The same key behind another verifier is the same key.
    assert_eq!(
        add(PAYOUT_RULE_ID, signer(e, &other_verifier, &f.admins[0])),
        no()
    );
    assert_eq!(f.add_rule(&asset(e), &[&f.admins[1]]), no());
    // Somebody new is welcome to either.
    assert_eq!(add(ADMIN_RULE_ID, signer(e, &f.verifier, &key(41))), Ok(()));
    assert_eq!(
        add(PAYOUT_RULE_ID, signer(e, &f.verifier, &key(42))),
        Ok(())
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #5006)")]
fn constructor_rejects_a_token_that_is_not_a_stellar_asset() {
    let e = Env::default();
    let mut a = ctor_args(&e);
    let (_, policies) = a.3.iter().next().unwrap();
    a.3 = map![&e, (Address::generate(&e), policies)];
    e.register(PooledAccount, a);
}

#[test]
#[should_panic(expected = "Error(Contract, #5005)")]
fn constructor_rejects_admins_without_a_threshold() {
    let e = Env::default();
    let mut a = ctor_args(&e);
    a.1 = Map::new(&e);
    e.register(PooledAccount, a);
}

#[test]
#[should_panic(expected = "Error(Contract, #5009)")]
fn constructor_rejects_a_crowd_of_guardians() {
    let e = Env::default();
    let mut a = ctor_args(&e);
    for _ in 0..=MAX_GUARDIANS {
        a.4.push_back(Address::generate(&e));
    }
    e.register(PooledAccount, a);
}

// ---------------------------------------------------------------- freezing

#[test]
fn a_guardian_stops_the_operator_and_only_admins_restart_it() {
    let f = Fixture::new();
    let e = &f.e;
    let to = Address::generate(e);
    assert_eq!(f.pay(&to, 1), Ok(()));
    // Signed before, landed after: refused as well.
    let args = f.transfer_args(to.clone(), 1);
    let in_flight = f.entry(&f.token, "transfer", &args, &[&f.operator], PAYOUT_RULE_ID);

    assert_eq!(
        f.freeze_by(&Address::generate(e)),
        refused(PooledAccountError::NotGuardian)
    );
    assert!(!f.client().frozen());
    assert_eq!(f.freeze_by(&f.guardian), Ok(()));
    assert!(f.client().frozen());
    f.assert_payout_refused(&to, 1, PooledAccountError::Frozen as u32);
    assert!(f.submit(&f.token, "transfer", args, in_flight).is_err());
    assert_eq!(f.token().balance(&to), 1);

    // The admins are not affected, and can do what is needed.
    let rescue = f.transfer_args(Address::generate(e), 900);
    assert_eq!(
        f.call(&f.token, "transfer", rescue, &f.admins2(), ADMIN_RULE_ID),
        Ok(())
    );
    // Freezing twice changes nothing, and a guardian cannot undo it.
    assert_eq!(f.freeze_by(&f.guardian), Ok(()));
    assert!(e
        .try_invoke_contract::<Val, Error>(&f.account, &Symbol::new(e, "unfreeze"), vec![e])
        .is_err());
    assert_eq!(f.admin("unfreeze", vec![e]), Ok(()));
    assert_eq!(f.pay(&to, 1), Ok(()));
}

#[test]
fn admins_replace_the_guardians() {
    let f = Fixture::new();
    let e = &f.e;
    let new = Address::generate(e);
    let list: Vec<Address> = vec![e, new.clone()];
    assert_eq!(f.admin("set_guardians", vec![e, list.into_val(e)]), Ok(()));
    assert_eq!(f.client().guardians(), vec![e, new.clone()]);
    assert_eq!(
        f.freeze_by(&f.guardian),
        refused(PooledAccountError::NotGuardian)
    );
    assert_eq!(f.freeze_by(&new), Ok(()));
    let nobody: Vec<Address> = Vec::new(e);
    assert_eq!(
        f.admin("set_guardians", vec![e, nobody.into_val(e)]),
        Ok(())
    );
    // Without guardians it stays frozen until the admins say otherwise.
    assert!(f.client().frozen());
}

// ---------------------------------------------------------------- upgrades

#[test]
fn upgrade_wants_to_see_the_new_code_run() {
    let f = Fixture::new();
    let e = &f.e;
    let hash = BytesN::from_array(e, &[7; 32]);
    // Contracts registered natively in a test have no Wasm hash, so none of them will do.
    for canary in [
        f.account.clone(),
        f.payout_policy.clone(),
        Address::generate(e),
    ] {
        assert_eq!(
            f.admin("upgrade", vec![e, hash.into_val(e), canary.into_val(e)]),
            refused(PooledAccountError::UpgradeNotProven)
        );
    }
}

// ---------------------------------------------------------------- properties

/// xorshift: reproducible, and no dependency.
struct Random(u64);

impl Random {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % n
    }

    fn pick<'a, T>(&mut self, list: &'a [T]) -> &'a T {
        &list[self.below(list.len() as u64) as usize]
    }
}

#[test]
fn no_sequence_of_admin_operations_locks_the_account_or_frees_the_operator() {
    let mut r = Random(0x9e37_79b9_7f4a_7c15);
    let mut done = 0;
    let mut refusals = 0;
    for _ in 0..40 {
        let f = Fixture::new();
        let e = &f.e;
        let dead = e.register(DeadPolicy, ());
        let payout2 = e.register(PayoutPolicy, ());
        let token2 = asset(e);
        let mut known: StdVec<SigningKey> = f.admins.to_vec();
        for seed in 20..26 {
            known.push(key(seed));
        }
        for _ in 0..30 {
            let rule = r.below(4) as u32;
            let id = r.below(6) as u32;
            let anyone = if r.below(6) == 0 {
                f.operator.clone()
            } else {
                r.pick(&known).clone()
            };
            let policies = [
                f.threshold_policy.clone(),
                f.payout_policy.clone(),
                payout2.clone(),
                dead.clone(),
            ];
            let policy = r.pick(&policies).clone();
            let param: Val = if r.below(2) == 0 {
                limits(e).into_val(e)
            } else {
                SimpleThresholdAccountParams {
                    threshold: 1 + r.below(4) as u32,
                }
                .into_val(e)
            };
            let targets = [
                f.token.clone(),
                token2.clone(),
                f.account.clone(),
                f.threshold_policy.clone(),
                f.payout_policy.clone(),
            ];
            let target = r.pick(&targets).clone();
            let current = f.client().get_context_rule(&ADMIN_RULE_ID);
            // A former operator, whose rules are all gone, may become an admin.
            let operates = (1..40).any(|id| {
                f.client().try_get_context_rule(&id).is_ok_and(|r| {
                    r.is_ok_and(|r| r.signers.contains(signer(e, &f.verifier, &f.operator)))
                })
            });
            if !operates {
                break;
            }

            // Whoever the admins are now, as many of them as it takes sign it.
            let admins: StdVec<SigningKey> = known
                .iter()
                .filter(|k| current.signers.contains(signer(e, &f.verifier, k)))
                .cloned()
                .collect();
            let keys: StdVec<&SigningKey> = admins[..f.threshold() as usize].iter().collect();
            let run =
                |name: &str, args: Vec<Val>| f.call(&f.account, name, args, &keys, ADMIN_RULE_ID);
            let execute = |target: &Address, name: &str, args: Vec<Val>| {
                run(
                    "execute",
                    vec![
                        e,
                        target.into_val(e),
                        Symbol::new(e, name).into_val(e),
                        args.into_val(e),
                    ],
                )
            };
            let result = match r.below(13) {
                0 | 1 => run(
                    "add_signer",
                    vec![
                        e,
                        rule.into_val(e),
                        signer(e, &f.verifier, &anyone).into_val(e),
                    ],
                ),
                2 | 3 => run("remove_signer", vec![e, rule.into_val(e), id.into_val(e)]),
                4 => run(
                    "add_policy",
                    vec![e, rule.into_val(e), policy.into_val(e), param],
                ),
                5 => run("remove_policy", vec![e, rule.into_val(e), id.into_val(e)]),
                6 => run("remove_context_rule", vec![e, rule.into_val(e)]),
                7 => run(
                    "update_context_rule_valid_until",
                    vec![e, rule.into_val(e), Some(101u32).into_val(e)],
                ),
                8 => {
                    let kind = match r.below(3) {
                        0 => ContextRuleType::Default,
                        _ => ContextRuleType::CallContract(target),
                    };
                    let with: Map<Address, Val> = match r.below(3) {
                        0 => Map::new(e),
                        _ => map![e, (policy, param)],
                    };
                    run(
                        "add_context_rule",
                        vec![
                            e,
                            kind.into_val(e),
                            String::from_str(e, "r").into_val(e),
                            None::<u32>.into_val(e),
                            vec![e, signer(e, &f.verifier, &anyone)].into_val(e),
                            with.into_val(e),
                        ],
                    )
                }
                9 | 10 => {
                    let mut told = current.clone();
                    if r.below(2) == 0 {
                        told.signers.push_back(signer(e, &f.verifier, &key(60)));
                    }
                    let args = f.set_threshold_args(1 + r.below(5) as u32, told);
                    execute(&f.threshold_policy, "set_threshold", args)
                }
                11 => {
                    let args = vec![e, current.into_val(e), f.account.into_val(e)];
                    let name = *r.pick(&["uninstall", "install", "enforce"]);
                    execute(&policy, name, args)
                }
                _ => {
                    let list: Vec<Address> = vec![e, f.guardian.clone()];
                    run("set_guardians", vec![e, list.into_val(e)])
                }
            };
            match result {
                Ok(()) => done += 1,
                Err(_) => refusals += 1,
            }

            assert_admins_can_act(&f, &known);
            // And the operator can do nothing but pay out, under any rule there is.
            let approve = vec![
                e,
                f.account.into_val(e),
                Address::generate(e).into_val(e),
                i128::MAX.into_val(e),
                100_000u32.into_val(e),
            ];
            let set: Vec<Address> = Vec::new(e);
            for rule in 0..6 {
                let op = [&f.operator];
                for token in [&f.token, &token2] {
                    assert!(f.why_any(token, "approve", &approve, &op, rule).is_err());
                }
                let args = vec![e, set.into_val(e)];
                assert!(f
                    .why_any(&f.account, "set_guardians", &args, &op, rule)
                    .is_err());
            }
        }
    }
    // Both happened often, or this proves nothing.
    assert!(done > 150, "only {done} operations went through");
    assert!(refusals > 300, "only {refusals} were refused");
}

#[test]
fn the_operator_never_exceeds_a_true_rolling_window() {
    let mut r = Random(0x2545_f491_4f6c_dd1d);
    let mut sent = 0;
    for _ in 0..40 {
        let f = Fixture::new();
        let e = &f.e;
        StellarAssetClient::new(e, &f.token)
            .mock_all_auths()
            .mint(&f.account, &1_000_000);
        e.set_auths(&[]);
        let thief = Address::generate(e);
        let mut now = 1_800_000_000 + r.below(100_000);
        let mut history: StdVec<(u64, i128)> = StdVec::new();
        for _ in 0..60 {
            now += match r.below(6) {
                0 => 0,
                1 => r.below(3),
                2 => r.below(3_600),
                3 => r.below(20_000),
                4 => 86_400 - 1 + r.below(3),
                _ => r.below(100_000),
            };
            e.ledger().set_timestamp(now);
            let amount = 1 + r.below(110) as i128;
            if f.pay(&thief, amount).is_ok() {
                history.push((now, amount));
                sent += 1;
            }
            let in_window: i128 = history
                .iter()
                .filter(|(at, _)| at + 86_400 > now)
                .map(|(_, amount)| amount)
                .sum();
            assert!(in_window <= PER_DAY, "{in_window} in a day");
            assert!(f.status().spent_in_window >= in_window);
        }
    }
    assert!(sent > 200, "only {sent} payouts");
}
