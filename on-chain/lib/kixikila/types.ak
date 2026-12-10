use aiken/crypto.{VerificationKeyHash}
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference}

/// Asset name of the group token. Every group has its own policy (one-shot), so
/// the name can be the same for all of them.
pub const group_token_name: ByteArray = "kixikila"

/// State of a kixikila group, kept as the inline datum of its single UTxO at
/// the `pool` script address. See spec/kixikila.md.
pub type GroupDatum {
  /// Policy id of the group token (the `group` policy applied to its seed).
  group_id: PolicyId,
  /// The seed UTxO spent at creation. With the pool script hash it lets anyone
  /// recompute `group_id` and check that the group is genuine.
  seed: OutputReference,
  /// Payout order: `members[r]` receives the pot of round `r`.
  members: List<VerificationKeyHash>,
  /// Lovelace each member pays per round.
  contribution: Int,
  /// Lovelace each member locks with their first contribution, a whole number
  /// of contributions (possibly zero). It covers the member's missed payments
  /// and what is left goes back to them when the group closes.
  deposit: Int,
  /// POSIX time (ms) when round 0 opens.
  start: Int,
  /// Length of each round (ms). Round `r` ends at `start + (r + 1) * round_length`.
  round_length: Int,
  /// Current round, 0-based.
  round: Int,
  /// Members who paid in the current round, most recent first.
  paid: List<VerificationKeyHash>,
  /// Every missed payment: (member, round), most recent first.
  missed: Pairs<VerificationKeyHash, Int>,
  /// What is left of each member's deposit, for every member who has paid at
  /// least once, most recent first.
  deposits: Pairs<VerificationKeyHash, Int>,
}

/// The smallest contribution a group accepts (lovelace). Every amount the pool
/// pays out is a multiple of it, so each payout output holds enough ADA.
pub const min_contribution: Int = 2_000_000

/// Redeemer of the `group` minting policy.
pub type GroupAction {
  Create
  Close
}

/// Redeemer of the `pool` spending validator.
pub type PoolAction {
  Contribute { member: VerificationKeyHash }
  Payout
}

/// The end (exclusive) of round `round`.
pub fn deadline(datum: GroupDatum) -> Int {
  datum.start + ( datum.round + 1 ) * datum.round_length
}
