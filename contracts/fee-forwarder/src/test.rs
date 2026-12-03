extern crate std;

use soroban_sdk::{
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Env, IntoVal, Symbol, Val, Vec,
};

use crate::{FeeForwarder, FeeForwarderClient};

struct Setup {
    e: Env,
    forwarder: FeeForwarderClient<'static>,
    xlm: Address,
    usdc: Address,
    payer: Address,
    collector: Address,
    shop: Address,
}

fn setup() -> Setup {
    let e = Env::default();
    let forwarder = FeeForwarderClient::new(&e, &e.register(FeeForwarder, ()));
    let xlm = e.register_stellar_asset_contract_v2(Address::generate(&e)).address();
    let usdc = e.register_stellar_asset_contract_v2(Address::generate(&e)).address();
    let payer = Address::generate(&e);
    StellarAssetClient::new(&e, &xlm).mock_all_auths().mint(&payer, &1_000);
    StellarAssetClient::new(&e, &usdc).mock_all_auths().mint(&payer, &1_000);
    e.set_auths(&[]);
    let collector = Address::generate(&e);
    let shop = Address::generate(&e);
    Setup { e, forwarder, xlm, usdc, payer, collector, shop }
}

fn transfer_args(s: &Setup, amount: i128) -> Vec<Val> {
    vec![&s.e, s.payer.into_val(&s.e), s.shop.into_val(&s.e), amount.into_val(&s.e)]
}

#[test]
fn pays_and_pays_the_fee_back_with_one_authorization() {
    let s = setup();
    let args = transfer_args(&s, 300);
    let transfer = Symbol::new(&s.e, "transfer");
    s.e.mock_all_auths();
    s.forwarder.forward(&s.payer, &s.xlm, &7, &s.collector, &s.usdc, &transfer, &args);
    let auths = s.e.auths();
    assert_eq!(TokenClient::new(&s.e, &s.usdc).balance(&s.shop), 300);
    assert_eq!(TokenClient::new(&s.e, &s.xlm).balance(&s.collector), 7);
    assert_eq!(TokenClient::new(&s.e, &s.xlm).balance(&s.payer), 993);
    // What the payer approved: the forward, with the fee and the call in it, and both transfers.
    let fee_transfer = AuthorizedInvocation {
        function: AuthorizedFunction::Contract((
            s.xlm.clone(),
            transfer.clone(),
            vec![&s.e, s.payer.into_val(&s.e), s.collector.into_val(&s.e), 7i128.into_val(&s.e)],
        )),
        sub_invocations: std::vec![],
    };
    let payment = AuthorizedInvocation {
        function: AuthorizedFunction::Contract((s.usdc.clone(), transfer.clone(), args.clone())),
        sub_invocations: std::vec![],
    };
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, s.payer);
    assert_eq!(auths[0].1.sub_invocations, std::vec![fee_transfer, payment]);
}

#[test]
fn does_nothing_that_the_payer_did_not_approve() {
    let s = setup();
    let args = transfer_args(&s, 300);
    let transfer = Symbol::new(&s.e, "transfer");
    // The payer approved a fee of 7: a fee of 8 is somebody else's idea.
    let approved = MockAuthInvoke {
        contract: &s.forwarder.address,
        fn_name: "forward",
        args: (&s.payer, &s.xlm, 7i128, &s.collector, &s.usdc, &transfer, args.clone()).into_val(&s.e),
        sub_invokes: &[],
    };
    let result = s
        .forwarder
        .mock_auths(&[MockAuth { address: &s.payer, invoke: &approved }])
        .try_forward(&s.payer, &s.xlm, &8, &s.collector, &s.usdc, &transfer, &args);
    assert!(result.is_err());
    // Nor without the payer at all.
    assert!(s
        .forwarder
        .try_forward(&s.payer, &s.xlm, &7, &s.collector, &s.usdc, &transfer, &args)
        .is_err());
    assert_eq!(TokenClient::new(&s.e, &s.xlm).balance(&s.payer), 1_000);
    assert_eq!(TokenClient::new(&s.e, &s.usdc).balance(&s.payer), 1_000);
}

#[test]
fn pays_nothing_back_when_the_call_fails() {
    let s = setup();
    // More than the payer holds: the call fails, and so does the fee.
    let args = transfer_args(&s, 5_000);
    let transfer = Symbol::new(&s.e, "transfer");
    let result = s.forwarder.mock_all_auths().try_forward(
        &s.payer, &s.xlm, &7, &s.collector, &s.usdc, &transfer, &args,
    );
    assert!(result.is_err());
    assert_eq!(TokenClient::new(&s.e, &s.xlm).balance(&s.payer), 1_000);
    assert_eq!(TokenClient::new(&s.e, &s.xlm).balance(&s.collector), 0);
}

#[test]
fn takes_no_negative_fee_and_charges_no_zero_one() {
    let s = setup();
    let args = transfer_args(&s, 10);
    let transfer = Symbol::new(&s.e, "transfer");
    assert!(s
        .forwarder
        .mock_all_auths()
        .try_forward(&s.payer, &s.xlm, &-1, &s.collector, &s.usdc, &transfer, &args)
        .is_err());
    s.forwarder.mock_all_auths().forward(
        &s.payer, &s.xlm, &0, &s.collector, &s.usdc, &transfer, &args,
    );
    assert_eq!(TokenClient::new(&s.e, &s.xlm).balance(&s.collector), 0);
    assert_eq!(TokenClient::new(&s.e, &s.usdc).balance(&s.shop), 10);
}
