# Kixikila protocol

## Overview

A *kixikila* is a rotating savings group, common in Angola (elsewhere: tontine,
ROSCA, susu, chama). A fixed group of members each pays the same contribution
every round; each round, one member receives the whole pot, in an order agreed
at the start. After as many rounds as there are members, everyone has paid in
the same amount and received the pot once.

Off-chain, the group runs on trust: the organiser holds the cash, and one member
who stops paying after receiving the pot breaks it for everyone. This protocol
moves the group's cash into a script UTxO and makes the rules automatic and
public: who may pay, how much, until when, who receives each round, and who
missed a payment.

An **admin** can pause new contributions through a Settings instance of the
[contracts-library](https://github.com/input-output-hk/contracts-library)
(beta). A pause never traps funds: payouts and closing keep working while the
protocol is paused.

## Actors

| Actor   | Role |
|---------|------|
| Founder | Creates the group: chooses the members, their payout order, the contribution and the round length, and mints the group token. Pays the min-ADA reserve of the group UTxO. |
| Member  | Pays the contribution in each round, signing with their payment key. Receives the pot in their round. |
| Anyone  | Can trigger the payout of a round once it is due and close the group after the last round. The rules decide who gets paid, not who submits. |
| Admin   | Owns the Settings instance and can pause or unpause contributions. |

## Assets

- **Group token**: one native token, asset name `kixikila`, under the `group`
  minting policy. The policy is one-shot (it is parameterised by a seed UTxO
  that the minting transaction spends), so each group has its own policy id and
  exactly one token. The token marks the one genuine state UTxO of the group: a
  UTxO at the pool address without it is ignored.
- **Pot**: the lovelace paid in during the current round, held in the group
  UTxO next to the token and the reserve.
- **Deposit**: lovelace each member locks with their first payment, a whole
  number of contributions chosen by the founder (zero for none). When a member
  misses a round, one contribution comes out of their deposit into that
  round's pot, so the beneficiary is paid as if everyone had paid. What is left
  goes back to each member when the group closes.
- **Reserve**: the lovelace the founder locks at creation so the group UTxO
  meets the minimum UTxO value. It never leaves the group UTxO until closing.

## Datum

```
GroupDatum {
  group_id: PolicyId,                 -- the group token's policy id
  seed: OutputReference,              -- the UTxO spent at creation
  members: List<VerificationKeyHash>, -- payout order: members[r] receives round r
  contribution: Int,                  -- lovelace each member pays per round
  deposit: Int,                       -- lovelace each member locks with their first payment
  start: Int,                         -- POSIX ms when round 0 opens
  round_length: Int,                  -- ms
  round: Int,                         -- current round, 0-based
  paid: List<VerificationKeyHash>,    -- members who paid in the current round
  missed: List<Pair<VerificationKeyHash, Int>>, -- (member, round) of every missed payment
  deposits: List<Pair<VerificationKeyHash, Int>>, -- deposit left per member who has paid
}
```

A UTxO at the pool address can carry any datum, so a client must check that a
group is genuine before using it: recompute `group(seed, pool_hash)` from the
datum's `seed` and compare it with `group_id`. The `group` policy guarantees
that every genuine group started from a valid initial state.

Round `r` runs from `start + r * round_length` to its **deadline**
`start + (r + 1) * round_length`.

The lovelace in the group UTxO is always
`reserve + contribution * length(paid) + sum(deposits left)`. The validator does
not store the reserve: it computes the pot and the deposits left and keeps the
rest in the UTxO.

**Covering a missed payment.** At the payout of a round, every member who has a
deposit left and is not in `paid` has `min(contribution, left)` taken from it.
The pot of the round is `contribution * length(paid)` plus everything taken.
A member who never paid has no deposit, so nothing can be taken from them. With
a deposit of `length(members) - 1` contributions, a member who takes the pot in
round 0 and stops paying still covers every later round: the group is fully
collateralised.

## Validators

### `group` (minting policy)

Parameters:
- `seed: OutputReference`: the UTxO the creation transaction must spend.
- `pool_hash: ScriptHash`: the hash of the `pool` validator.

Redeemer: `Create | Close`.

| Redeemer | Must hold |
|----------|-----------|
| `Create` | `seed` is spent. Exactly `+1` token named `kixikila` of this policy is minted, and nothing else of this policy. Exactly one output carries it; that output is at the `pool` script address (payment credential `pool_hash`), holds only lovelace plus the token, and has an inline `GroupDatum` with `group_id` = this policy, `seed` = the parameter, `round = 0`, `paid = []`, `missed = []`, `deposits = []`, at least two members and no duplicates, `contribution >= 2 ADA` (so every payout output holds enough ADA), `deposit >= 0` and a multiple of `contribution`, and `round_length > 0`. |
| `Close`  | Exactly `-1` token named `kixikila` of this policy is burned, and nothing else of this policy. (The token only ever sits in the group UTxO, so the `pool` validator decides when this can happen.) |

### `pool` (spending validator)

Parameters:
- `settings_policy: PolicyId`, `settings_token_name: AssetName`: the Settings
  instance that can pause contributions.

Datum: `GroupDatum`. Redeemer: `Contribute { member } | Payout`.

Common rules for every spend:
- The spent UTxO holds exactly one group token (`group_id`, `kixikila`).
- It is the only input from the pool script address in the transaction (no two
  groups, or two group UTxOs, can be satisfied by the same outputs).

**`Contribute { member }`**
- The Settings reference input is present and `pause_protocol` is `False`.
- `member` is in `members` and not yet in `paid`, and the transaction is signed
  by `member`.
- The validity range has a finite upper bound no later than the round's
  deadline (the payment happens inside the round).
- Exactly one continuing output goes to the same pool address, holds only
  lovelace plus the group token, with lovelace = input lovelace + `contribution`
  (+ `deposit` if `member` has no entry in `deposits` yet), and an inline datum
  equal to the input datum with `member` prepended to `paid` (and
  `(member, deposit)` prepended to `deposits` on the first payment).

**`Payout`**
- The round is due: every member has paid (`length(paid) = length(members)`),
  or the validity range has a finite lower bound at or after the round's
  deadline.
- The beneficiary is `members[round]`. Missed payments are covered from the
  deposits as above; the pot is `contribution * length(paid)` + the amount
  covered.
- The members not in `paid` are appended to `missed` as `(member, round)`.
- If `round + 1 < length(members)` (not the last round): exactly one continuing
  output goes to the same pool address, holds only lovelace plus the group
  token, with lovelace = input lovelace − pot, and an inline datum equal to the
  input datum with `round + 1`, `paid = []`, the updated `missed` and the
  updated `deposits`. If the pot is positive, an output paid to the
  beneficiary's payment key holds at least the pot.
- If it is the last round: the beneficiary's payment key receives at least the
  pot plus their own deposit left; every other member with a deposit left
  receives at least that amount; the group token is burned in the same
  transaction and no output goes to the pool address. The reserve is released
  to whoever builds the transaction (normally the founder or the last
  beneficiary).

Payout does not read the Settings instance, so a pause can never trap funds.

## Transactions

| Transaction | Inputs | Mint | Outputs | Signers |
|-------------|--------|------|---------|---------|
| Create | founder's `seed` UTxO (+ funding) | `+1 kixikila` (`Create`) | group UTxO: reserve + token, initial datum | founder |
| Contribute | group UTxO (`Contribute`), member's funding; Settings UTxO as reference input | — | group UTxO with `+contribution` (`+deposit` the first time), `member` in `paid` | member |
| Payout | group UTxO (`Payout`), any funding | — | beneficiary ≥ pot (incl. covered misses); group UTxO for the next round | anyone |
| Close (payout of the last round) | group UTxO (`Payout`), any funding | `-1 kixikila` (`Close`) | beneficiary ≥ pot + own deposit left; each other member ≥ their deposit left; no pool output | anyone |

## Invariants

1. **One group, one state.** Each group has exactly one token, minted once, and
   it always sits in the single group UTxO until the group closes.
2. **Only members pay, once per round, before the deadline, the exact amount.**
3. **Only the scheduled beneficiary gets the pot**, and the pot is exactly what
   was paid in this round plus the misses covered by deposits; the reserve and
   the deposits left stay behind.
4. **Deposits only shrink by covering their owner's misses**, one contribution
   per missed round, and whatever is left goes back to the owner at closing.
5. **The state moves only forward**: `round` increases by one per payout,
   `paid` resets, `missed` only grows. The validator computes the next datum
   itself; it never trusts a datum proposed by the transaction.
6. **No stuck funds**: after a round's deadline anyone can pay it out, and a
   pause only stops new contributions.
7. **No token dust or extra assets** in the group UTxO, so its value cannot be
   bloated to make it unspendable.

## Limitations of this version

- The deposit covers misses only as far as it goes: with a deposit smaller than
  `length(members) - 1` contributions, a member who stops paying after taking
  the pot can still leave later beneficiaries short once it runs out. The miss
  is always recorded in `missed`.
- A member who misses their own round covers it from their own deposit, which
  then comes back to them in the pot: skipping your own round costs nothing
  more than paying it.
- Members are fixed at creation and agree off-chain (the founder lists their key
  hashes). Joining by signature is a later step.
- Contributions are in lovelace only; a Cardano stablecoin (USDM, iUSD) would
  remove the ADA price risk and is the obvious production choice.
- If a payout happens late, the next round's window may already be shorter, or
  over: the schedule is fixed from `start`, so a late payout cannot extend it.
