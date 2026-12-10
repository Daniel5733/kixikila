use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use helpers.{
  mock_input, mock_output_reference, test_settings_policy,
  test_settings_token_name, with_settings,
}
use kixikila/types.{
  Close, Contribute, Create, GroupAction, GroupDatum, Payout, PoolAction,
  deadline, group_token_name, min_contribution,
}
use protocol_settings

// A kixikila (rotating savings group) on Cardano. See spec/kixikila.md.
//
// `group` mints the one token that identifies a group and checks its initial
// state; `pool` guards the group UTxO and moves it from round to round.

// --------------------------- GROUP (MINT) -------------------------------------

validator group(seed: OutputReference, pool_hash: ScriptHash) {
  mint(action: GroupAction, policy_id: PolicyId, tx: Transaction) {
    expect [Pair(name, amount)] = tx.mint
      |> assets.tokens(policy_id)
      |> dict.to_pairs()
    expect name == group_token_name
    when action is {
      Create -> {
        expect amount == 1
        // One-shot: the seed can only be spent once.
        expect list.any(tx.inputs, fn(i) { i.output_reference == seed })
        // The token goes to exactly one output, at the pool, with a valid
        // initial state.
        expect [out] = list.filter(
          tx.outputs,
          fn(o) { assets.quantity_of(o.value, policy_id, name) > 0 },
        )
        expect out.address.payment_credential == Script(pool_hash)
        expect only_group_token(out.value, policy_id)
        expect InlineDatum(raw) = out.datum
        expect datum: GroupDatum = raw
        datum.group_id == policy_id && datum.seed == seed && datum.round == 0 && datum.paid == [] && datum.missed == [] && datum.deposits == [] && list.length(
          datum.members,
        ) >= 2 && list.unique(datum.members) == datum.members && datum.contribution >= min_contribution && datum.deposit >= 0 && datum.deposit % datum.contribution == 0 && datum.round_length > 0
      }
      Close -> amount == -1
    }
  }

  else(_) {
    fail
  }
}

// --------------------------- POOL (SPEND) -------------------------------------

validator pool(settings_policy: PolicyId, settings_token_name: AssetName) {
  spend(
    datum: Option<GroupDatum>,
    action: PoolAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    expect Some(own_input) = transaction.find_input(tx.inputs, own_ref)
    let own_address = own_input.output.address
    let in_value = own_input.output.value
    // The genuine group UTxO carries the group token, and nothing else.
    expect only_group_token(in_value, datum.group_id)
    // Only one input from the pool address: no output can satisfy two spends.
    expect [_] = list.filter(
      tx.inputs,
      fn(i) { i.output.address == own_address },
    )
    let in_lovelace = assets.lovelace_of(in_value)
    when action is {
      Contribute { member } -> {
        let settings = protocol_settings.read(
          tx,
          settings_policy,
          settings_token_name,
        )
        expect !settings.pause_protocol
        expect list.has(datum.members, member)
        expect !list.has(datum.paid, member)
        expect list.has(tx.extra_signatories, member)
        // Paid inside the round.
        expect interval.is_entirely_before(tx.validity_range, deadline(datum))
        // The first contribution also locks the member's deposit.
        let (deposit, deposits) = if pairs.has_key(datum.deposits, member) {
          (0, datum.deposits)
        } else {
          (datum.deposit, [Pair(member, datum.deposit), ..datum.deposits])
        }
        let next = GroupDatum {
          ..datum,
          paid: [member, ..datum.paid],
          deposits,
        }
        continues(
          tx,
          own_address,
          datum.group_id,
          in_lovelace + datum.contribution + deposit,
          next,
        )
      }
      Payout -> {
        let n = list.length(datum.members)
        let n_paid = list.length(datum.paid)
        // Due when everyone paid, or once the deadline has passed.
        expect
          n_paid == n || interval.is_entirely_after(
            tx.validity_range,
            deadline(datum) - 1,
          )
        expect Some(beneficiary) = list.at(datum.members, datum.round)
        // A member who did not pay has one contribution taken from their
        // deposit, if any is left, and it goes into this round's pot.
        let (deposits, covered) = cover_missed(datum)
        let pot = datum.contribution * n_paid + covered
        let missed = list.foldr(
          datum.members,
          datum.missed,
          fn(m, acc) {
            if list.has(datum.paid, m) {
              acc
            } else {
              [Pair(m, datum.round), ..acc]
            }
          },
        )
        if datum.round + 1 < n {
          expect pot == 0 || paid_to(tx.outputs, beneficiary, pot)
          let next = GroupDatum {
            ..datum,
            round: datum.round + 1,
            paid: [],
            missed,
            deposits,
          }
          continues(tx, own_address, datum.group_id, in_lovelace - pot, next)
        } else {
          // Last round: the pot to the beneficiary, every deposit left back
          // to its member, the token burned and nothing left at the pool.
          let own_left = pairs.get_first(deposits, beneficiary)
            |> option_or_zero
          let owed = pot + own_left
          expect owed == 0 || paid_to(tx.outputs, beneficiary, owed)
          expect
            list.all(
              deposits,
              fn(p) {
                let Pair(m, left) = p
                left == 0 || m == beneficiary || paid_to(tx.outputs, m, left)
              },
            )
          expect
            assets.quantity_of(tx.mint, datum.group_id, group_token_name) == -1
          !list.any(tx.outputs, fn(o) { o.address == own_address })
        }
      }
    }
  }

  else(_) {
    fail
  }
}

// --------------------------- HELPERS ------------------------------------------

/// The value holds lovelace and exactly one group token, nothing else.
fn only_group_token(value: assets.Assets, group_id: PolicyId) -> Bool {
  assets.without_lovelace(value) == assets.from_asset(
    group_id,
    group_token_name,
    1,
  )
}

/// Exactly one output goes back to the pool address, with the group token,
/// `lovelace` and the inline datum `next`.
fn continues(
  tx: Transaction,
  own_address: Address,
  group_id: PolicyId,
  lovelace: Int,
  next: GroupDatum,
) -> Bool {
  expect [out] = list.filter(tx.outputs, fn(o) { o.address == own_address })
  let next_data: Data = next
  only_group_token(out.value, group_id) && assets.lovelace_of(out.value) == lovelace && out.datum == InlineDatum(
    next_data,
  )
}

/// Takes one contribution from the deposit of every member who did not pay in
/// this round (as much as is left, if less). Returns the deposits left, in the
/// same order, and the total taken.
fn cover_missed(datum: GroupDatum) -> (Pairs<VerificationKeyHash, Int>, Int) {
  list.foldr(
    datum.deposits,
    ([], 0),
    fn(p, acc) {
      let Pair(m, left) = p
      let (rest, taken) = acc
      if left == 0 || list.has(datum.paid, m) {
        ([p, ..rest], taken)
      } else {
        let cover = if left < datum.contribution {
          left
        } else {
          datum.contribution
        }
        ([Pair(m, left - cover), ..rest], taken + cover)
      }
    },
  )
}

fn option_or_zero(o: Option<Int>) -> Int {
  when o is {
    Some(x) -> x
    None -> 0
  }
}

/// Some output pays at least `amount` lovelace to `who`'s payment key.
fn paid_to(outputs: List<Output>, who: VerificationKeyHash, amount: Int) -> Bool {
  list.any(
    outputs,
    fn(o) {
      o.address.payment_credential == VerificationKey(who) && assets.lovelace_of(
        o.value,
      ) >= amount
    },
  )
}

// --------------------------- TESTS --------------------------------------------

const group_id: PolicyId =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const pool_hash: ScriptHash =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const ana: VerificationKeyHash =
  #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

const bento: VerificationKeyHash =
  #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

const carla: VerificationKeyHash =
  #"c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3"

const reserve = 2_000_000

const quota = 10_000_000

/// Round 0 opens at t = 1000 s and each round lasts 100 s.
fn datum0() -> GroupDatum {
  GroupDatum {
    group_id,
    seed: mock_output_reference(0),
    members: [ana, bento, carla],
    contribution: quota,
    deposit: 0,
    start: 1_000_000,
    round_length: 100_000,
    round: 0,
    paid: [],
    missed: [],
    deposits: [],
  }
}

/// The same group with a deposit of one contribution per member.
fn datum0_deposit() -> GroupDatum {
  GroupDatum { ..datum0(), deposit: quota }
}

/// Lovelace the group UTxO holds in state `d`.
fn held(d: GroupDatum) -> Int {
  reserve + quota * list.length(d.paid) + list.foldr(
    d.deposits,
    0,
    fn(p, acc) {
      let Pair(_, left) = p
      left + acc
    },
  )
}

fn pool_address() -> Address {
  address.from_script(pool_hash)
}

fn group_value(lovelace: Int) -> assets.Assets {
  assets.from_lovelace(lovelace)
    |> assets.add(group_id, group_token_name, 1)
}

fn group_output(lovelace: Int, datum: GroupDatum) -> Output {
  let data: Data = datum
  Output {
    address: pool_address(),
    value: group_value(lovelace),
    datum: InlineDatum(data),
    reference_script: None,
  }
}

fn pool_input(lovelace: Int, datum: GroupDatum) -> Input {
  Input {
    output_reference: mock_output_reference(5),
    output: group_output(lovelace, datum),
  }
}

fn pay(who: VerificationKeyHash, lovelace: Int) -> Output {
  Output {
    address: address.from_verification_key(who),
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn run_pool(datum: GroupDatum, action: PoolAction, tx: Transaction) -> Bool {
  pool.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    action,
    mock_output_reference(5),
    tx,
  )
}

/// A contribution by `member` to a group in state `d`, inside round 0.
fn contribute_tx(d: GroupDatum, member: VerificationKeyHash) -> Transaction {
  let in_lovelace = held(d)
  let (deposit, deposits) = if pairs.has_key(d.deposits, member) {
    (0, d.deposits)
  } else {
    (d.deposit, [Pair(member, d.deposit), ..d.deposits])
  }
  Transaction {
    ..placeholder,
    inputs: [pool_input(in_lovelace, d)],
    outputs: [
      group_output(
        in_lovelace + quota + deposit,
        GroupDatum { ..d, paid: [member, ..d.paid], deposits },
      ),
    ],
    extra_signatories: [member],
    validity_range: interval.between(1_000_000, 1_050_000),
  }
    |> with_settings(False)
}

// ---- group: create ----

fn create_tx(out: Output) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mock_input(mock_output_reference(0))],
    outputs: [out],
    mint: assets.from_asset(group_id, group_token_name, 1),
  }
}

fn run_create(tx: Transaction) -> Bool {
  group.mint(mock_output_reference(0), pool_hash, Create, group_id, tx)
}

test create_ok() {
  run_create(create_tx(group_output(reserve, datum0())))
}

test create_fails_without_seed() fail {
  run_create(
    Transaction {
      ..create_tx(group_output(reserve, datum0())),
      inputs: [mock_input(mock_output_reference(1))],
    },
  )
}

test create_fails_outside_pool() fail {
  run_create(
    create_tx(
      Output {
        ..group_output(reserve, datum0()),
        address: address.from_verification_key(ana),
      },
    ),
  )
}

test create_fails_with_one_member() fail {
  run_create(
    create_tx(group_output(reserve, GroupDatum { ..datum0(), members: [ana] })),
  )
}

test create_fails_with_duplicate_members() fail {
  run_create(
    create_tx(
      group_output(
        reserve,
        GroupDatum { ..datum0(), members: [ana, bento, ana] },
      ),
    ),
  )
}

test create_fails_mid_game() fail {
  run_create(
    create_tx(group_output(reserve, GroupDatum { ..datum0(), round: 1 })),
  )
}

test create_fails_with_prepaid_state() fail {
  run_create(
    create_tx(group_output(reserve, GroupDatum { ..datum0(), paid: [ana] })),
  )
}

test create_fails_with_extra_token() fail {
  let out = group_output(reserve, datum0())
  run_create(
    create_tx(Output { ..out, value: assets.add(out.value, #"cc", "junk", 1) }),
  )
}

test create_fails_with_another_seed() fail {
  run_create(
    create_tx(
      group_output(
        reserve,
        GroupDatum { ..datum0(), seed: mock_output_reference(1) },
      ),
    ),
  )
}

test create_fails_for_another_group_id() fail {
  run_create(
    create_tx(
      group_output(reserve, GroupDatum { ..datum0(), group_id: pool_hash }),
    ),
  )
}

test close_burns_one() {
  group.mint(
    mock_output_reference(0),
    pool_hash,
    Close,
    group_id,
    Transaction {
      ..placeholder,
      mint: assets.from_asset(group_id, group_token_name, -1),
    },
  )
}

// ---- pool: contribute ----

test contribute_ok() {
  run_pool(datum0(), Contribute(ana), contribute_tx(datum0(), ana))
}

test contribute_second_member_ok() {
  let d = GroupDatum { ..datum0(), paid: [ana] }
  run_pool(d, Contribute(bento), contribute_tx(d, bento))
}

test contribute_fails_unsigned() fail {
  run_pool(
    datum0(),
    Contribute(ana),
    Transaction { ..contribute_tx(datum0(), ana), extra_signatories: [bento] },
  )
}

test contribute_fails_for_non_member() fail {
  let stranger = #"d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4"
  run_pool(datum0(), Contribute(stranger), contribute_tx(datum0(), stranger))
}

test contribute_fails_twice_in_a_round() fail {
  let d = GroupDatum { ..datum0(), paid: [ana] }
  run_pool(d, Contribute(ana), contribute_tx(d, ana))
}

test contribute_fails_after_deadline() fail {
  run_pool(
    datum0(),
    Contribute(ana),
    Transaction {
      ..contribute_tx(datum0(), ana),
      validity_range: interval.between(1_090_000, 1_110_000),
    },
  )
}

test contribute_fails_without_upper_bound() fail {
  run_pool(
    datum0(),
    Contribute(ana),
    Transaction {
      ..contribute_tx(datum0(), ana),
      validity_range: interval.after(1_000_000),
    },
  )
}

test contribute_fails_when_paused() fail {
  run_pool(
    datum0(),
    Contribute(ana),
    contribute_tx(datum0(), ana) |> with_settings(True),
  )
}

test contribute_fails_without_settings() fail {
  run_pool(
    datum0(),
    Contribute(ana),
    Transaction { ..contribute_tx(datum0(), ana), reference_inputs: [] },
  )
}

test contribute_fails_paying_less() fail {
  let tx = contribute_tx(datum0(), ana)
  run_pool(
    datum0(),
    Contribute(ana),
    Transaction {
      ..tx,
      outputs: [
        group_output(
          reserve + quota - 1,
          GroupDatum { ..datum0(), paid: [ana], deposits: [Pair(ana, 0)] },
        ),
      ],
    },
  )
}

test contribute_fails_with_forged_datum() fail {
  // Ana pays but writes Bento as paid as well.
  let tx = contribute_tx(datum0(), ana)
  run_pool(
    datum0(),
    Contribute(ana),
    Transaction {
      ..tx,
      outputs: [
        group_output(
          reserve + quota,
          GroupDatum {
            ..datum0(),
            paid: [ana, bento],
            deposits: [Pair(ana, 0)],
          },
        ),
      ],
    },
  )
}

test contribute_fails_with_two_group_inputs() fail {
  let tx = contribute_tx(datum0(), ana)
  let other = Input {
    output_reference: mock_output_reference(6),
    output: group_output(reserve, datum0()),
  }
  run_pool(
    datum0(),
    Contribute(ana),
    Transaction { ..tx, inputs: [other, ..tx.inputs] },
  )
}

test spend_fails_without_group_token() fail {
  let tx = contribute_tx(datum0(), ana)
  let fake = Input {
    output_reference: mock_output_reference(5),
    output: Output {
      ..group_output(reserve, datum0()),
      value: assets.from_lovelace(reserve),
    },
  }
  run_pool(datum0(), Contribute(ana), Transaction { ..tx, inputs: [fake] })
}

// ---- pool: payout ----

fn full_round() -> GroupDatum {
  GroupDatum { ..datum0(), paid: [carla, bento, ana] }
}

fn payout_tx(
  d: GroupDatum,
  outputs: List<Output>,
  range: interval.Interval,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [pool_input(held(d), d)],
    outputs,
    validity_range: range,
  }
}

test payout_when_everyone_paid() {
  let d = full_round()
  let next = GroupDatum { ..d, round: 1, paid: [] }
  run_pool(
    d,
    Payout,
    payout_tx(
      d,
      [pay(ana, 3 * quota), group_output(reserve, next)],
      interval.everything,
    ),
  )
}

test payout_fails_early_with_missing_payment() fail {
  let d = GroupDatum { ..datum0(), paid: [ana, bento] }
  let next = GroupDatum { ..d, round: 1, paid: [], missed: [Pair(carla, 0)] }
  run_pool(
    d,
    Payout,
    payout_tx(
      d,
      [pay(ana, 2 * quota), group_output(reserve, next)],
      interval.between(1_050_000, 1_060_000),
    ),
  )
}

test payout_after_deadline_records_missed() {
  let d = GroupDatum { ..datum0(), paid: [ana, bento] }
  let next = GroupDatum { ..d, round: 1, paid: [], missed: [Pair(carla, 0)] }
  run_pool(
    d,
    Payout,
    payout_tx(
      d,
      [pay(ana, 2 * quota), group_output(reserve, next)],
      interval.after(1_100_000),
    ),
  )
}

test payout_fails_hiding_a_missed_payment() fail {
  let d = GroupDatum { ..datum0(), paid: [ana, bento] }
  let next = GroupDatum { ..d, round: 1, paid: [] }
  run_pool(
    d,
    Payout,
    payout_tx(
      d,
      [pay(ana, 2 * quota), group_output(reserve, next)],
      interval.after(1_100_000),
    ),
  )
}

test payout_fails_to_the_wrong_member() fail {
  let d = full_round()
  let next = GroupDatum { ..d, round: 1, paid: [] }
  run_pool(
    d,
    Payout,
    payout_tx(
      d,
      [pay(bento, 3 * quota), group_output(reserve, next)],
      interval.everything,
    ),
  )
}

test payout_fails_short() fail {
  let d = full_round()
  let next = GroupDatum { ..d, round: 1, paid: [] }
  run_pool(
    d,
    Payout,
    payout_tx(
      d,
      [pay(ana, 3 * quota - 1), group_output(reserve + 1, next)],
      interval.everything,
    ),
  )
}

test payout_fails_taking_the_reserve() fail {
  let d = full_round()
  let next = GroupDatum { ..d, round: 1, paid: [] }
  run_pool(
    d,
    Payout,
    payout_tx(
      d,
      [pay(ana, 3 * quota), group_output(reserve - 1, next)],
      interval.everything,
    ),
  )
}

test payout_fails_skipping_a_round() fail {
  let d = full_round()
  let next = GroupDatum { ..d, round: 2, paid: [] }
  run_pool(
    d,
    Payout,
    payout_tx(
      d,
      [pay(ana, 3 * quota), group_output(reserve, next)],
      interval.everything,
    ),
  )
}

test payout_of_empty_round_after_deadline() {
  let next = GroupDatum {
    ..datum0(),
    round: 1,
    missed: [Pair(ana, 0), Pair(bento, 0), Pair(carla, 0)],
  }
  run_pool(
    datum0(),
    Payout,
    payout_tx(
      datum0(),
      [group_output(reserve, next)],
      interval.after(1_100_000),
    ),
  )
}

fn last_round() -> GroupDatum {
  GroupDatum { ..datum0(), round: 2, paid: [ana, carla, bento] }
}

test last_payout_burns_and_closes() {
  let d = last_round()
  run_pool(
    d,
    Payout,
    Transaction {
      ..payout_tx(d, [pay(carla, 3 * quota)], interval.everything),
      mint: assets.from_asset(group_id, group_token_name, -1),
    },
  )
}

test last_payout_fails_without_burn() fail {
  let d = last_round()
  run_pool(
    d,
    Payout,
    payout_tx(d, [pay(carla, 3 * quota)], interval.everything),
  )
}

test last_payout_fails_keeping_a_pool_output() fail {
  let d = last_round()
  run_pool(
    d,
    Payout,
    Transaction {
      ..payout_tx(
        d,
        [pay(carla, 3 * quota), group_output(reserve, d)],
        interval.everything,
      ),
      mint: assets.from_asset(group_id, group_token_name, -1),
    },
  )
}

test payout_works_while_paused() {
  let d = full_round()
  let next = GroupDatum { ..d, round: 1, paid: [] }
  run_pool(
    d,
    Payout,
    payout_tx(
      d,
      [pay(ana, 3 * quota), group_output(reserve, next)],
      interval.everything,
    )
      |> with_settings(True),
  )
}

// ---- deposits ----

test create_fails_with_a_deposit_not_in_whole_contributions() fail {
  run_create(
    create_tx(
      group_output(reserve, GroupDatum { ..datum0(), deposit: quota + 1 }),
    ),
  )
}

test create_fails_with_a_negative_deposit() fail {
  run_create(
    create_tx(group_output(reserve, GroupDatum { ..datum0(), deposit: -quota })),
  )
}

test create_fails_with_a_tiny_contribution() fail {
  run_create(
    create_tx(
      group_output(
        reserve,
        GroupDatum { ..datum0(), contribution: 1_000_000, deposit: 0 },
      ),
    ),
  )
}

test create_fails_with_deposits_already_held() fail {
  run_create(
    create_tx(
      group_output(
        reserve,
        GroupDatum { ..datum0_deposit(), deposits: [Pair(ana, quota)] },
      ),
    ),
  )
}

test create_with_deposit_ok() {
  run_create(create_tx(group_output(reserve, datum0_deposit())))
}

test first_contribution_locks_the_deposit() {
  run_pool(
    datum0_deposit(),
    Contribute(ana),
    contribute_tx(datum0_deposit(), ana),
  )
}

test first_contribution_fails_without_the_deposit() fail {
  let d = datum0_deposit()
  run_pool(
    d,
    Contribute(ana),
    Transaction {
      ..contribute_tx(d, ana),
      outputs: [
        group_output(
          reserve + quota,
          GroupDatum { ..d, paid: [ana], deposits: [Pair(ana, quota)] },
        ),
      ],
    },
  )
}

test first_contribution_fails_recording_a_smaller_deposit() fail {
  let d = datum0_deposit()
  run_pool(
    d,
    Contribute(ana),
    Transaction {
      ..contribute_tx(d, ana),
      outputs: [
        group_output(
          reserve + 2 * quota,
          GroupDatum { ..d, paid: [ana], deposits: [Pair(ana, 0)] },
        ),
      ],
    },
  )
}

test later_contribution_pays_only_the_quota() {
  let d = GroupDatum {
    ..datum0_deposit(),
    round: 1,
    start: 900_000,
    deposits: [Pair(carla, quota), Pair(bento, quota), Pair(ana, quota)],
  }
  run_pool(d, Contribute(ana), contribute_tx(d, ana))
}

test later_contribution_fails_taking_another_deposit() fail {
  let d = GroupDatum {
    ..datum0_deposit(),
    round: 1,
    start: 900_000,
    deposits: [Pair(ana, quota)],
  }
  run_pool(
    d,
    Contribute(ana),
    Transaction {
      ..contribute_tx(d, ana),
      outputs: [
        group_output(
          held(d) + 2 * quota,
          GroupDatum {
            ..d,
            paid: [ana],
            deposits: [Pair(ana, quota), Pair(ana, quota)],
          },
        ),
      ],
    },
  )
}

/// Round 0 with deposits locked by everyone, and Carla not paying.
fn carla_misses() -> GroupDatum {
  GroupDatum {
    ..datum0_deposit(),
    paid: [bento, ana],
    deposits: [Pair(carla, quota), Pair(bento, quota), Pair(ana, quota)],
  }
}

test payout_covers_a_missed_payment_from_the_deposit() {
  let d = carla_misses()
  let next = GroupDatum {
    ..d,
    round: 1,
    paid: [],
    missed: [Pair(carla, 0)],
    deposits: [Pair(carla, 0), Pair(bento, quota), Pair(ana, quota)],
  }
  run_pool(
    d,
    Payout,
    payout_tx(
      d,
      [pay(ana, 3 * quota), group_output(held(next), next)],
      interval.after(1_100_000),
    ),
  )
}

test payout_fails_keeping_the_covered_payment() fail {
  let d = carla_misses()
  let next = GroupDatum {
    ..d,
    round: 1,
    paid: [],
    missed: [Pair(carla, 0)],
    deposits: [Pair(carla, 0), Pair(bento, quota), Pair(ana, quota)],
  }
  run_pool(
    d,
    Payout,
    payout_tx(
      d,
      [pay(ana, 2 * quota), group_output(held(next) + quota, next)],
      interval.after(1_100_000),
    ),
  )
}

test payout_fails_leaving_the_deposit_untouched() fail {
  let d = carla_misses()
  let next = GroupDatum { ..d, round: 1, paid: [], missed: [Pair(carla, 0)] }
  run_pool(
    d,
    Payout,
    payout_tx(
      d,
      [pay(ana, 2 * quota), group_output(held(next), next)],
      interval.after(1_100_000),
    ),
  )
}

test payout_with_the_deposit_used_up_pays_what_was_paid() {
  let d = GroupDatum {
    ..carla_misses(),
    deposits: [Pair(carla, 0), Pair(bento, quota), Pair(ana, quota)],
  }
  let next = GroupDatum { ..d, round: 1, paid: [], missed: [Pair(carla, 0)] }
  run_pool(
    d,
    Payout,
    payout_tx(
      d,
      [pay(ana, 2 * quota), group_output(held(next), next)],
      interval.after(1_100_000),
    ),
  )
}

/// Last round: Carla receives; Bento does not pay and has a deposit left.
fn last_with_deposits() -> GroupDatum {
  GroupDatum {
    ..datum0_deposit(),
    round: 2,
    start: 800_000,
    paid: [carla, ana],
    deposits: [Pair(carla, quota), Pair(bento, 2 * quota), Pair(ana, quota)],
  }
}

test last_payout_refunds_the_deposits_left() {
  let d = last_with_deposits()
  // Carla: 2 paid + 1 covered by Bento, plus her own deposit back.
  run_pool(
    d,
    Payout,
    Transaction {
      ..payout_tx(
        d,
        [pay(carla, 4 * quota), pay(bento, quota), pay(ana, quota)],
        interval.after(1_100_000),
      ),
      mint: assets.from_asset(group_id, group_token_name, -1),
    },
  )
}

test last_payout_fails_keeping_a_deposit() fail {
  let d = last_with_deposits()
  run_pool(
    d,
    Payout,
    Transaction {
      ..payout_tx(
        d,
        [pay(carla, 4 * quota), pay(bento, quota)],
        interval.after(1_100_000),
      ),
      mint: assets.from_asset(group_id, group_token_name, -1),
    },
  )
}

test last_payout_fails_refunding_the_defaulter_in_full() fail {
  let d = last_with_deposits()
  // Carla only gets her own pot; Bento gets his whole deposit back.
  run_pool(
    d,
    Payout,
    Transaction {
      ..payout_tx(
        d,
        [pay(carla, 3 * quota), pay(bento, 2 * quota), pay(ana, quota)],
        interval.after(1_100_000),
      ),
      mint: assets.from_asset(group_id, group_token_name, -1),
    },
  )
}
