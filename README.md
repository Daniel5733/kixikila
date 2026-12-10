# Kixikila

**Rotating savings groups on Cardano, with the rules enforced by a validator instead of trust.**

A *kixikila* is how millions of people in Angola save (elsewhere: tontine, ROSCA,
susu, chama). A group agrees on a quota, everyone pays it each round, and each
round one member takes the whole pot, in an order fixed at the start. It works
on trust: the organiser holds the cash, and a member who stops paying after
taking the pot breaks it for everyone else.

Kixikila keeps the group's cash in one script UTxO. Members can only pay in,
only during the round; the pot can only go to the member whose turn it is; and
every missed payment is written on chain for the whole group to see. Each
member also locks a **deposit**: when they miss a round, it pays their quota
for them, so whoever's turn it is still gets the full pot. Anyone can trigger
a payout once it is due, so no organiser is needed.

Built for the Cardano DevX Hackathon 2026 by Astralyth Lab, with
[cardano-init](https://github.com/input-output-hk/cardano-init) (Aiken +
MeshJS + Yaci DevKit) and IOG's
[contracts-library](https://github.com/input-output-hk/contracts-library)
Settings for an admin pause.

## How it works

```
 create            contribute ×N            payout            …            last payout
founder ──► [group UTxO: token + reserve + datum] ──► beneficiary of the round ──► token burned
              ▲ members pay before the deadline        anyone submits once due      group closed
```

- **One group = one UTxO** at the `pool` script address, marked by a one-shot
  group token (`group` minting policy, parameterised by a seed UTxO). The token
  is the group's identity, so a fake UTxO at the same address is ignored.
- **The datum is the ledger of the group**: members in payout order, quota,
  deposit, start, round length, current round, who paid this round, every
  missed `(member, round)` and each member's deposit left.
- **Contribute**: signed by a member who has not paid this round, valid only
  entirely before the round's deadline, and the group UTxO must grow by exactly
  the quota (plus the deposit, on the member's first payment). Refused while
  the protocol is paused (Settings `pause_protocol`).
- **Payout**: allowed once everyone paid or the deadline passed. Every member
  who did not pay has one quota taken from their deposit; the pot
  (`quota × paid` + what was taken) must go to `members[round]`; the misses are
  appended to `missed`; the next round starts. In the last round every deposit
  left goes back to its member, the token is burned and the group closes.
  Payouts ignore the pause, so funds can never be trapped.
- **How big a deposit?** The founder picks it in whole quotas. With
  `members − 1` quotas the group is fully collateralised: even a member who
  takes the pot in round 1 and never pays again cannot leave anyone short.

The full protocol, with every rule, transaction and invariant, is in
[`spec/kixikila.md`](spec/kixikila.md).

## Live on preprod

**Web app: https://kixikila.pages.dev** (any CIP-30 wallet set to preprod).

| | |
|---|---|
| Pool script hash | `0112a5c89c4df84606ccfa6b592cf3984a89b5c549b5b920c94855a8` |
| Pool address | [`addr_test1wqq39fwgn3xls3sxenaxkkfv7wvy4zd4c4ymtwfqe9y9t2qahj0x9`](https://preprod.cardanoscan.io/address/addr_test1wqq39fwgn3xls3sxenaxkkfv7wvy4zd4c4ymtwfqe9y9t2qahj0x9) |
| Settings policy id | `59fd9a1725c0d6332d78f5a6251e0032a3f3b61abdfd0836dba1ab4f` |
| Settings address | `addr_test1wpvlmxshyhqdvved0r66vfg7qqe28uakr27l6zpkmws6kncuhczdw` |

Each group has its own group policy id (one-shot, from its seed UTxO), so there
is no single minting policy to list.

A full group lifecycle on preprod (two members, 10-minute rounds; the second
member never pays):

| Step | Transaction |
|---|---|
| Launch Settings (unpaused) | [`efb93347…e9dd`](https://preprod.cardanoscan.io/transaction/efb93347892b32793947a2078770d75fbcc059fcb9fc75cef52fd78767c6e9dd) |
| Create the group (mint token, lock 3 ADA reserve) | [`7d42fe86…3917`](https://preprod.cardanoscan.io/transaction/7d42fe868064ba6818d113ee070636f0af1a447c57b1deb80d0c9c8ab1033917) |
| Member 1 pays 10 ADA | [`fc4a2775…64f3`](https://preprod.cardanoscan.io/transaction/fc4a277529e927f9c8ca85ef48ec2ce049f0bf51be99c7a8fa158dc4ac2964f3) |
| Round 1 payout after the deadline: 10 ADA to member 1, member 2's miss recorded | [`65a9d4d2…18b1`](https://preprod.cardanoscan.io/transaction/65a9d4d2e75c5e155fde1015419a72e1ab56db67ed78d3bb35de179517d118b1) |
| Round 2 payout (empty pot), token burned, group closed | [`3ee35732…0ee1`](https://preprod.cardanoscan.io/transaction/3ee35732191cc36efbf221ca438a8ca48f26f74f8b06acfe7dd1fdfafec60ee1) |

## Quick start

Requirements: [just](https://github.com/casey/just), Node 20+,
[Aiken](https://aiken-lang.org) 1.1, and for the devnet test
`npm install -g @bloxbean/yaci-devkit` (Linux x64 or macOS arm64).

```bash
just build      # Aiken blueprint → off-chain library → frontend
just test       # Aiken tests, off-chain unit tests, frontend build, devnet end-to-end test
just frontend   # the web app on http://localhost:5173 (reads frontend/public/deployment.json)
```

`just test` starts a throwaway Yaci devnet and runs a whole three-member group
with a one-quota deposit through it
([`kixikila.integration.test.ts`](off-chain/src/kixikila.integration.test.ts)):
everyone pays round 1 (with the deposit) and the pot is paid early; one member
skips round 2, a late payment is refused, and after the deadline her deposit
covers her quota so the beneficiary still gets the full pot; round 3 returns
the deposits left, closes the group and burns the token.

### Command line

From `off-chain/` (network from `../.env`, wallet from `MNEMONIC` in `.env.local`):

```bash
just wallet                                # your address and payment key hash
just deploy                                # launch Settings if needed, write the frontend config
just create 10 2 1440 me <member2> <member3> # quota in ADA, deposit in quotas, round in minutes, members
just groups                                # open groups and who paid
just pay <groupId>
just payout <groupId>                      # anyone, once the round is due
just pause / just unpause                  # Settings admin only
```

### Networks

`CARDANO_NETWORK` in `.env` picks the network. With a local devnet running
(`INDEXER_URL` set by `just -f devnet/Justfile dev`) everything goes there.
Otherwise the off-chain code uses Demeter if `DEMETER_API_KEY` is set, and
**Koios' public API with no key at all** if not (`KOIOS_TOKEN` raises the rate
limit). The frontend talks to Koios through a same-origin proxy
([`frontend/functions/koios`](frontend/functions/koios), a Cloudflare Pages
Function; the Vite proxy in development), because Koios does not send
`Access-Control-Allow-Origin` on its responses.

## Repository

```
on-chain/    Aiken: validators/kixikila.ak (group mint, pool spend) + 54 tests
off-chain/   MeshJS: src/kixikila.ts (builders, datum codec, genuine-group check), CLI, tests
frontend/    Vite + CIP-30 wallets, imports the same off-chain builders
devnet/      Yaci DevKit lifecycle for the end-to-end test
spec/        kixikila.md: the protocol, in prose
```

## Limitations (v1)

- **The deposit only goes as far as it goes.** Below `members − 1` quotas, a
  member who stops paying after taking the pot leaves later rounds short once
  their deposit runs out (the misses are still recorded on chain).
- Fixed membership and payout order, lovelace only, fixed round schedule.
- The 3 ADA reserve goes to whoever submits the closing payout (a small reward
  for paying that fee).
- contracts-library is pre-release and not audited; neither is this code.

## Feedback on the developer experience

What we hit building this in three days, as a first-time Cardano team:

**What worked well**

- `cardano-init` gave a project where `just test` already ran Aiken tests,
  off-chain tests *and* a real devnet round trip on the first try. The
  blueprint as the single on-chain/off-chain contract, and `AGENTS.md`, made
  the structure obvious.
- MeshJS 2's `TxBuilder` parts are well documented in their type definitions.
  The validity rounding rule (`from` → first slot at or after it, `until` → the
  slot containing it) is spelled out, which made matching Aiken's
  `interval.is_entirely_before/after` exact instead of trial and error.
- Gating a validator on contracts-library Settings is one reference input and
  one `protocol_settings.read`. The pause came almost free.

**Friction, with suggestions**

1. **Public networks need a paid account by default.** The scaffold falls back
   to Demeter (`DEMETER_API_KEY`) when there is no devnet. Signing up for paid
   API services is hard from countries like Angola, where international card
   payments often fail. We added a keyless Koios fallback; something like it in
   the template would lower the barrier.
2. **`KoiosProvider` (Mesh 2.0.1)**: built with a URL and no token, it sends
   `Authorization: Bearer undefined`, which Koios refuses (403). Its
   `fetchAddressUTxOs` also turns *any* error into `[]`, so an unreachable API
   looks exactly like an empty address ("no groups", "no funds"). We read the
   tip first to tell the two apart.
3. **Koios and browsers**: the public instances answer the CORS preflight but
   not the actual request with `Access-Control-Allow-Origin`, so a browser
   dApp cannot call them directly. A note in the docs, or a proxy recipe in the
   template, would save a debugging session.
4. **Devnet test loop**: each `just test` boots a devnet (6–10 minutes with
   our round timers), and there is no built-in way to run one test file
   against the ephemeral devnet. Vitest also runs test files in parallel, and
   two files topping up from the faucet at once fail with
   `Topup failed` (HTTP 500); `fileParallelism: false` in the template's
   vitest config would avoid it.
5. **Two UTxO shapes in Mesh**: `builder.readPayer()` returns flat `Utxo`
   (`txHash`, `outputIndex`), while providers return `UTxO`
   (`input`, `output`). Both are named UTxO, and mixing them only shows up
   at type-check time.
6. **`serializeData(content, "JSON")`** takes the content and the type as two
   arguments, while every builder part takes `{ type, content }`. Passing the
   object form fails with `Cannot convert undefined to a BigInt`.
7. **Aiken stdlib v4** renamed `Value` to `Assets`; several examples online
   still use `Value`.

## License

Apache-2.0
