import {
  applyParamsToScript,
  assocMap,
  byteString,
  conStr0,
  conStr1,
  deserializeDatum,
  guard,
  integer,
  list,
  mint,
  type NetworkInput,
  output,
  outputReference,
  referenceInput,
  resolveDataHash,
  resolveScriptHash,
  spend,
  stringToHex,
  TxBuilder,
  type BuiltTx,
  type TxPart,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";

import {
  findSettingsUtxo,
  findValidator,
  type ChainClient,
  LANGUAGE_VERSION,
  type SettingsRef,
} from "./contract.js";
import { bundledBlueprint } from "./blueprint.generated.js";

// Off-chain bindings for the Kixikila protocol (spec/kixikila.md): a rotating
// savings group held in one script UTxO. Like ./contract.ts, this module has
// no Node-only dependencies, so a browser frontend can import it.

/** Asset name of the group token, in hex ("kixikila"). */
export const GROUP_TOKEN_HEX = stringToHex("kixikila");

/** The smallest contribution the validator accepts (lovelace). */
export const MIN_CONTRIBUTION = 2_000_000n;

/** A UTxO reference. */
export type OutRef = { txHash: string; outputIndex: number };

/** The group state, as stored in the group UTxO's inline datum. */
export type GroupState = {
  groupId: string;
  seed: OutRef;
  /** Payment key hashes, in payout order. */
  members: string[];
  /** Lovelace per member per round. */
  contribution: bigint;
  /** Lovelace each member locks with their first contribution (whole contributions). */
  deposit: bigint;
  /** POSIX ms when round 0 opens. */
  start: number;
  /** Round length in ms. */
  roundLength: number;
  round: number;
  /** Members who paid in the current round, most recent first. */
  paid: string[];
  /** Missed payments, most recent first. */
  missed: { member: string; round: number }[];
  /** Deposit left per member who has paid at least once, most recent first. */
  deposits: { member: string; left: bigint }[];
};

/** A live group: its state and the UTxO that holds it. */
export type Group = { state: GroupState; utxo: UTxO };

/** The end (exclusive, POSIX ms) of the current round. */
export function deadline(state: GroupState): number {
  return state.start + (state.round + 1) * state.roundLength;
}

/**
 * Take one contribution from the deposit of every member who did not pay this
 * round (or what is left, if less). Mirrors the validator's `cover_missed`.
 */
export function coverMissed(state: GroupState): {
  deposits: GroupState["deposits"];
  covered: bigint;
} {
  let covered = 0n;
  const deposits = state.deposits.map(({ member, left }) => {
    if (left === 0n || state.paid.includes(member)) return { member, left };
    const cover = left < state.contribution ? left : state.contribution;
    covered += cover;
    return { member, left: left - cover };
  });
  return { deposits, covered };
}

/** The pot of the current round: what was paid in, plus missed payments covered by deposits. */
export function pot(state: GroupState): bigint {
  return state.contribution * BigInt(state.paid.length) + coverMissed(state).covered;
}

/** Lovelace a member must pay now: the contribution, plus the deposit the first time. */
export function amountDue(state: GroupState, member: string): bigint {
  const first = !state.deposits.some((d) => d.member === member);
  return state.contribution + (first ? state.deposit : 0n);
}

/**
 * Who gets what when the current round is paid out. In the last round this
 * includes every deposit left, returned to its member.
 */
export function payouts(state: GroupState): { member: string; lovelace: bigint }[] {
  const to = beneficiary(state);
  const last = state.round + 1 >= state.members.length;
  if (!last) {
    const amount = pot(state);
    return amount > 0n ? [{ member: to, lovelace: amount }] : [];
  }
  const { deposits } = coverMissed(state);
  const own = deposits.find((d) => d.member === to)?.left ?? 0n;
  const result: { member: string; lovelace: bigint }[] = [];
  if (pot(state) + own > 0n) result.push({ member: to, lovelace: pot(state) + own });
  for (const d of deposits) {
    if (d.left > 0n && d.member !== to) result.push({ member: d.member, lovelace: d.left });
  }
  return result;
}

/** Who receives the pot of the current round. */
export function beneficiary(state: GroupState): string {
  return state.members[state.round]!;
}

/** Whether the round can be paid out at time `now` (POSIX ms). */
export function isDue(state: GroupState, now: number): boolean {
  return state.paid.length === state.members.length || now >= deadline(state);
}

/** The state after the current round is paid out (pure, mirrors the validator). */
export function nextState(state: GroupState): GroupState {
  const missedNow = state.members
    .filter((m) => !state.paid.includes(m))
    .map((member) => ({ member, round: state.round }));
  return {
    ...state,
    round: state.round + 1,
    paid: [],
    missed: [...missedNow, ...state.missed],
    deposits: coverMissed(state).deposits,
  };
}

/** What one transaction did to a group, read from the states before and after it. */
export type HistoryEvent =
  | { kind: "created"; state: GroupState }
  | { kind: "paid"; member: string; lovelace: bigint; round: number; withDeposit: boolean }
  | {
      kind: "payout";
      round: number;
      to: string;
      lovelace: bigint;
      /** Members who did not pay this round. */
      missed: string[];
      /** Lovelace taken from their deposits into the pot. */
      covered: bigint;
      /** True when this payout closed the group (last round). */
      closed: boolean;
      /** Everything paid out, deposits returned at closing included. */
      payouts: { member: string; lovelace: bigint }[];
    }
  | { kind: "unknown" };

/**
 * Interpret a group transaction from the group state before it and after it
 * (`null` where there is no group UTxO: before the creation, after the close).
 */
export function historyEvent(before: GroupState | null, after: GroupState | null): HistoryEvent {
  if (before === null) return after ? { kind: "created", state: after } : { kind: "unknown" };
  const payout = (closed: boolean): HistoryEvent => ({
    kind: "payout",
    round: before.round,
    to: beneficiary(before),
    lovelace: pot(before),
    missed: before.members.filter((m) => !before.paid.includes(m)),
    covered: coverMissed(before).covered,
    closed,
    payouts: payouts(before),
  });
  if (after === null) return payout(true);
  if (after.round === before.round + 1) return payout(false);
  if (after.round === before.round && after.paid.length === before.paid.length + 1) {
    const member = after.paid[0]!;
    return {
      kind: "paid",
      member,
      lovelace: amountDue(before, member),
      round: before.round,
      withDeposit: amountDue(before, member) > before.contribution,
    };
  }
  return { kind: "unknown" };
}

/** The group state as Plutus data (JSON form), field for field with GroupDatum. */
export function groupDatum(state: GroupState) {
  return conStr0([
    byteString(state.groupId),
    outputReference(state.seed.txHash, state.seed.outputIndex),
    list(state.members.map((m) => byteString(m))),
    integer(state.contribution),
    integer(state.deposit),
    integer(state.start),
    integer(state.roundLength),
    integer(state.round),
    list(state.paid.map((m) => byteString(m))),
    assocMap(state.missed.map((x) => [byteString(x.member), integer(x.round)])),
    assocMap(state.deposits.map((x) => [byteString(x.member), integer(x.left)])),
  ]);
}

/** Plutus data in JSON form, as Mesh's deserializeDatum and Koios give it. */
export type PlutusJson = {
  constructor?: number | bigint;
  fields?: PJ[];
  bytes?: string;
  int?: number | bigint;
  list?: PJ[];
  map?: { k: PJ; v: PJ }[];
};
type PJ = PlutusJson;

/** Decode a GroupDatum from its CBOR. Throws on anything else. */
export function decodeGroupDatum(cbor: string): GroupState {
  return groupStateFromJson(deserializeDatum<PJ>(cbor));
}

/** Decode a GroupDatum from Plutus data in JSON form. Throws on anything else. */
export function groupStateFromJson(d: PlutusJson): GroupState {
  const f = d.fields ?? [];
  const bytes = (x: PJ | undefined) => {
    if (typeof x?.bytes !== "string") throw new Error("Not a GroupDatum");
    return x.bytes;
  };
  const int = (x: PJ | undefined) => {
    if (x?.int === undefined) throw new Error("Not a GroupDatum");
    return BigInt(x.int);
  };
  if (Number(d.constructor) !== 0 || f.length !== 11) throw new Error("Not a GroupDatum");
  const seed = f[1]?.fields ?? [];
  return {
    groupId: bytes(f[0]),
    seed: { txHash: bytes(seed[0]), outputIndex: Number(int(seed[1])) },
    members: (f[2]?.list ?? []).map(bytes),
    contribution: int(f[3]),
    deposit: int(f[4]),
    start: Number(int(f[5])),
    roundLength: Number(int(f[6])),
    round: Number(int(f[7])),
    paid: (f[8]?.list ?? []).map(bytes),
    missed: (f[9]?.map ?? []).map((e) => ({ member: bytes(e.k), round: Number(int(e.v)) })),
    deposits: (f[10]?.map ?? []).map((e) => ({ member: bytes(e.k), left: int(e.v) })),
  };
}

/** Compiled code of the Kixikila validators, from the bundled blueprint. */
export function kixikilaValidators(): { group: string; pool: string } {
  if (bundledBlueprint === null) {
    throw new Error("No blueprint bundled: run `just build` first.");
  }
  return {
    group: findValidator(bundledBlueprint, "group.mint"),
    pool: findValidator(bundledBlueprint, "pool.spend"),
  };
}

export type KixikilaInput = {
  provider: ChainClient;
  network: NetworkInput;
  /** The wallet that pays fees, gets the change and signs. */
  wallet: TxWallet;
  /** The Settings instance that can pause contributions. */
  settings: SettingsRef;
};

export type NewGroup = {
  /** Payment key hashes in payout order (at least two, no duplicates). */
  members: string[];
  /** Lovelace per member per round, at least MIN_CONTRIBUTION. */
  contribution: bigint;
  /** Deposit per member, a whole number of contributions. Default 0 (no deposit). */
  deposit?: bigint;
  start: number;
  roundLength: number;
  /** Lovelace kept in the group UTxO (min-ADA reserve). Default 3 ADA. */
  reserve?: bigint;
};

export class Kixikila {
  private readonly input: KixikilaInput;
  private readonly builder: TxBuilder;
  readonly poolScript: string;
  readonly poolHash: string;
  readonly poolAddress: string;
  private readonly groupCode: string;

  constructor(input: KixikilaInput) {
    this.input = input;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    const v = kixikilaValidators();
    this.groupCode = v.group;
    this.poolScript = applyParamsToScript(v.pool, [
      input.settings.policyId,
      input.settings.tokenName,
    ]);
    this.poolHash = resolveScriptHash(this.poolScript, LANGUAGE_VERSION);
    this.poolAddress = this.builder.scriptAddress({
      code: this.poolScript,
      version: LANGUAGE_VERSION,
    });
  }

  /** The `group` minting policy for a seed, and its policy id. */
  groupPolicy(seed: OutRef): { script: string; policyId: string } {
    const script = applyParamsToScript(
      this.groupCode,
      [outputReference(seed.txHash, seed.outputIndex), byteString(this.poolHash)],
      "JSON",
    );
    return { script, policyId: resolveScriptHash(script, LANGUAGE_VERSION) };
  }

  /** Whether a state belongs to a genuine group of this pool (spec: "genuine"). */
  isGenuine(state: GroupState): boolean {
    return this.groupPolicy(state.seed).policyId === state.groupId;
  }

  /** Every genuine group at the pool address. */
  async listGroups(): Promise<Group[]> {
    const utxos = await this.input.provider.fetchAddressUTxOs(this.poolAddress);
    const groups: Group[] = [];
    for (const utxo of utxos) {
      if (!utxo.output.plutusData) continue;
      let state: GroupState;
      try {
        state = decodeGroupDatum(utxo.output.plutusData);
      } catch {
        continue;
      }
      const unit = state.groupId + GROUP_TOKEN_HEX;
      const hasToken = utxo.output.amount.some((a) => a.unit === unit && a.quantity === "1");
      if (hasToken && this.isGenuine(state)) groups.push({ state, utxo: withInlineDatumHash(utxo) });
    }
    return groups;
  }

  /** The live UTxO of a group, by its group id. */
  async findGroup(groupId: string): Promise<Group | undefined> {
    const unit = groupId + GROUP_TOKEN_HEX;
    const utxos = await this.input.provider.fetchAddressUTxOs(this.poolAddress, unit);
    const utxo = utxos.find((u) => u.output.plutusData);
    if (!utxo) return undefined;
    const state = decodeGroupDatum(utxo.output.plutusData!);
    return this.isGenuine(state) ? { state, utxo: withInlineDatumHash(utxo) } : undefined;
  }

  /** Create a group: mint its token and lock the reserve with the initial state. */
  async create(group: NewGroup): Promise<{ built: BuiltTx; groupId: string }> {
    const { utxos } = await this.builder.readPayer(this.input.wallet);
    const seedUtxo = utxos[0];
    if (!seedUtxo) throw new Error("No UTxOs found in wallet");
    const seed = { txHash: seedUtxo.txHash, outputIndex: seedUtxo.outputIndex };
    const deposit = group.deposit ?? 0n;
    if (group.contribution < MIN_CONTRIBUTION) {
      throw new Error(`The contribution must be at least ${MIN_CONTRIBUTION} lovelace`);
    }
    if (deposit < 0n || deposit % group.contribution !== 0n) {
      throw new Error("The deposit must be a whole number of contributions");
    }
    const { script, policyId } = this.groupPolicy(seed);
    const state: GroupState = {
      groupId: policyId,
      seed,
      members: group.members,
      contribution: group.contribution,
      deposit,
      start: group.start,
      roundLength: group.roundLength,
      round: 0,
      paid: [],
      missed: [],
      deposits: [],
    };
    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seedUtxo, label: "seed" }),
        mint.plutus({
          script: { code: script, version: LANGUAGE_VERSION },
          redeemer: { data: { type: "JSON", content: conStr0([]) } },
          assets: { [GROUP_TOKEN_HEX]: 1n },
        }),
        output({
          address: this.poolAddress,
          value: { lovelace: group.reserve ?? 3_000_000n, [policyId + GROUP_TOKEN_HEX]: 1n },
          datum: { type: "inline", data: { type: "JSON", content: groupDatum(state) } },
          label: "group",
        }),
      ],
      { payer: this.input.wallet },
    );
    return { built, groupId: policyId };
  }

  /** Pay this round's contribution as `member` (the wallet must hold that key). */
  async contribute(group: Group, member: string): Promise<BuiltTx> {
    const settingsUtxo = await findSettingsUtxo(this.input.provider, this.input.settings);
    if (!settingsUtxo) throw new Error("Settings UTxO not found: run `just settings-init`.");
    const { state, utxo } = group;
    // The first contribution also locks the member's deposit.
    const first = !state.deposits.some((d) => d.member === member);
    const next: GroupState = {
      ...state,
      paid: [member, ...state.paid],
      deposits: first ? [{ member, left: state.deposit }, ...state.deposits] : state.deposits,
    };
    const lovelace = BigInt(lovelaceOf(utxo)) + amountDue(state, member);
    return this.builder.build(
      [
        spend.plutus({
          utxo,
          script: { code: this.poolScript, version: LANGUAGE_VERSION },
          redeemer: { data: { type: "JSON", content: conStr0([byteString(member)]) } },
          label: "group",
        }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        output({
          address: this.poolAddress,
          value: { lovelace, [state.groupId + GROUP_TOKEN_HEX]: 1n },
          datum: { type: "inline", data: { type: "JSON", content: groupDatum(next) } },
          label: "group",
        }),
        guard.pubKey({ keyHash: member }),
        // Valid until 1 ms before the deadline (the validator wants it entirely before).
        validity({ until: deadline(state) - 1 }),
      ],
      { payer: this.input.wallet },
    );
  }

  /**
   * Pay out the current round to its beneficiary. Anyone can submit it once the
   * round is due. The last round also returns every deposit left, burns the
   * group token and closes the group. `addressOf` gives the address to pay for
   * a member's payment key hash.
   */
  async payout(
    group: Group,
    now: number,
    addressOf: (keyHash: string) => string,
  ): Promise<BuiltTx> {
    const { state, utxo } = group;
    if (!isDue(state, now)) throw new Error("The round is not due yet");
    const amount = pot(state);
    const last = state.round + 1 >= state.members.length;
    const parts: TxPart[] = [
      spend.plutus({
        utxo,
        script: { code: this.poolScript, version: LANGUAGE_VERSION },
        redeemer: { data: { type: "JSON", content: conStr1([]) } },
        label: "group",
      }),
      ...payouts(state).map((p) =>
        output({ address: addressOf(p.member), value: { lovelace: p.lovelace } }),
      ),
      ...(state.paid.length === state.members.length
        ? []
        : [validity({ from: deadline(state) })]),
    ];
    if (last) {
      parts.push(
        mint.plutus({
          script: { code: this.groupPolicy(state.seed).script, version: LANGUAGE_VERSION },
          redeemer: { data: { type: "JSON", content: conStr1([]) } },
          assets: { [GROUP_TOKEN_HEX]: -1n },
        }),
      );
    } else {
      parts.push(
        output({
          address: this.poolAddress,
          value: {
            lovelace: BigInt(lovelaceOf(utxo)) - amount,
            [state.groupId + GROUP_TOKEN_HEX]: 1n,
          },
          datum: {
            type: "inline",
            data: { type: "JSON", content: groupDatum(nextState(state)) },
          },
          label: "group",
        }),
      );
    }
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}

/**
 * The UTxO with its data hash taken from its inline datum bytes. Some indexers
 * (Yaci Store) report the hash of a re-encoded datum, with map keys sorted,
 * instead of the hash of the bytes on chain; Mesh then refuses to spend the
 * UTxO. For an inline datum the bytes are what the ledger uses, so the hash
 * can be recomputed from them.
 */
function withInlineDatumHash(utxo: UTxO): UTxO {
  const data = utxo.output.plutusData;
  if (!data) return utxo;
  return { ...utxo, output: { ...utxo.output, dataHash: resolveDataHash(data, "CBOR") } };
}

function lovelaceOf(utxo: UTxO): string {
  return utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0";
}
