import { deserializeDatum, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint, type SettingsRef } from "./contract.js";
import {
  amountDue,
  beneficiary,
  coverMissed,
  decodeGroupDatum,
  deadline,
  groupDatum,
  type GroupState,
  groupStateFromJson,
  historyEvent,
  type PlutusJson,
  isDue,
  Kixikila,
  nextState,
  payouts,
  pot,
} from "./kixikila.js";
import { settingsRefFor } from "./settings.js";

// Pure tests: state transitions mirror the validator, the datum round-trips
// through CBOR, and script derivation needs no wallet or network.
const bundled = hasBundledBlueprint();

const ANA = "a".repeat(56);
const BENTO = "b".repeat(56);
const CARLA = "c".repeat(56);
const SEED = { txHash: "0".repeat(64), outputIndex: 0 };

const state: GroupState = {
  groupId: "f".repeat(56),
  seed: SEED,
  members: [ANA, BENTO, CARLA],
  contribution: 10_000_000n,
  deposit: 0n,
  start: 1_000_000,
  roundLength: 100_000,
  round: 0,
  paid: [],
  missed: [],
  deposits: [],
};

const Q = 10_000_000n;

function settingsRef(outputIndex: number): SettingsRef {
  return settingsRefFor(
    {
      seedUtxo: { ...SEED, outputIndex },
      authKeyHash: "0".repeat(56),
      applyDelay: 0,
    },
    0,
  );
}

function offline(settings: SettingsRef): Kixikila {
  return new Kixikila({
    provider: undefined as never,
    wallet: undefined as never,
    network: "preview",
    settings,
  });
}

describe("Kixikila state", () => {
  it("computes the deadline, pot and beneficiary of a round", () => {
    const s = { ...state, round: 1, paid: [CARLA, ANA] };
    expect(deadline(s)).toBe(1_200_000);
    expect(pot(s)).toBe(20_000_000n);
    expect(beneficiary(s)).toBe(BENTO);
  });

  it("is due when everyone paid or the deadline passed", () => {
    expect(isDue(state, 1_099_999)).toBe(false);
    expect(isDue(state, 1_100_000)).toBe(true);
    expect(isDue({ ...state, paid: [CARLA, BENTO, ANA] }, 1_000_000)).toBe(true);
  });

  it("records missed payments and moves to the next round", () => {
    const old = { member: CARLA, round: 0 };
    const next = nextState({ ...state, round: 1, paid: [BENTO], missed: [old] });
    expect(next.round).toBe(2);
    expect(next.paid).toEqual([]);
    // Same order as the validator: members in order, prepended to the old list.
    expect(next.missed).toEqual([
      { member: ANA, round: 1 },
      { member: CARLA, round: 1 },
      old,
    ]);
  });

  it("round-trips the datum through CBOR", () => {
    const s = {
      ...state,
      round: 2,
      paid: [ANA],
      missed: [{ member: CARLA, round: 1 }],
      deposit: 2n * Q,
      deposits: [
        { member: ANA, left: Q },
        { member: CARLA, left: 0n },
      ],
    };
    const cbor = serializeData(groupDatum(s), "JSON");
    expect(decodeGroupDatum(cbor)).toEqual(s);
  });

  it("asks for the deposit with the first contribution only", () => {
    const s = { ...state, deposit: Q, deposits: [{ member: ANA, left: Q }] };
    expect(amountDue(s, ANA)).toBe(Q);
    expect(amountDue(s, BENTO)).toBe(2n * Q);
  });

  it("covers a missed payment from the deposit and adds it to the pot", () => {
    const s = {
      ...state,
      deposit: Q,
      paid: [BENTO, ANA],
      deposits: [
        { member: CARLA, left: Q },
        { member: BENTO, left: Q },
        { member: ANA, left: Q },
      ],
    };
    expect(coverMissed(s)).toEqual({
      covered: Q,
      deposits: [
        { member: CARLA, left: 0n },
        { member: BENTO, left: Q },
        { member: ANA, left: Q },
      ],
    });
    expect(pot(s)).toBe(3n * Q);
    expect(payouts(s)).toEqual([{ member: ANA, lovelace: 3n * Q }]);
    // Once the deposit is used up, the miss is only recorded.
    const n = nextState(s);
    expect(n.deposits[0]).toEqual({ member: CARLA, left: 0n });
    expect(pot({ ...n, paid: [ANA, BENTO] })).toBe(2n * Q);
  });

  it("returns every deposit left when the group closes", () => {
    const s = {
      ...state,
      deposit: Q,
      round: 2,
      paid: [CARLA, ANA],
      deposits: [
        { member: CARLA, left: Q },
        { member: BENTO, left: 2n * Q },
        { member: ANA, left: Q },
      ],
    };
    // Carla: 2 paid + 1 covered by Bento + her own deposit.
    expect(payouts(s)).toEqual([
      { member: CARLA, lovelace: 4n * Q },
      { member: BENTO, lovelace: Q },
      { member: ANA, lovelace: Q },
    ]);
  });

  it("reads what each transaction did from the states around it", () => {
    const s0 = { ...state, deposit: Q };
    expect(historyEvent(null, s0)).toEqual({ kind: "created", state: s0 });
    const s1 = { ...s0, paid: [ANA], deposits: [{ member: ANA, left: Q }] };
    expect(historyEvent(s0, s1)).toEqual({
      kind: "paid",
      member: ANA,
      lovelace: 2n * Q,
      round: 0,
      withDeposit: true,
    });
    // Round 0 paid out after the deadline: Bento and Carla never paid, so
    // they have no deposit to take from.
    expect(historyEvent(s1, nextState(s1))).toMatchObject({
      kind: "payout",
      round: 0,
      to: ANA,
      lovelace: Q,
      missed: [BENTO, CARLA],
      covered: 0n,
      closed: false,
    });
    const last = { ...s1, round: 2, paid: [CARLA] };
    expect(historyEvent(last, null)).toMatchObject({
      kind: "payout",
      to: CARLA,
      closed: true,
      // Carla's quota, plus Ana's quota taken from her deposit (which is then empty).
      payouts: [{ member: CARLA, lovelace: 2n * Q }],
    });
    expect(historyEvent(s1, s1)).toEqual({ kind: "unknown" });
  });

  it("decodes the JSON form of the datum (as Koios serves it)", () => {
    const s = { ...state, deposit: Q, deposits: [{ member: ANA, left: Q }] };
    const json = deserializeDatum<PlutusJson>(serializeData(groupDatum(s), "JSON"));
    expect(groupStateFromJson(json)).toEqual(s);
  });

  it("rejects data that is not a group datum", () => {
    const cbor = serializeData({ int: 42 }, "JSON");
    expect(() => decodeGroupDatum(cbor)).toThrow();
  });
});

describe.runIf(bundled)("Kixikila scripts", () => {
  it("derives a pool address and a group policy per seed", () => {
    const k = offline(settingsRef(0));
    expect(k.poolHash).toMatch(/^[0-9a-f]{56}$/);
    expect(k.poolAddress.startsWith("addr_test")).toBe(true);
    const a = k.groupPolicy(SEED).policyId;
    const b = k.groupPolicy({ ...SEED, outputIndex: 1 }).policyId;
    expect(a).toMatch(/^[0-9a-f]{56}$/);
    expect(b).not.toBe(a);
  });

  it("binds the pool to the Settings instance", () => {
    expect(offline(settingsRef(1)).poolAddress).not.toBe(offline(settingsRef(0)).poolAddress);
  });

  it("accepts only groups minted by the policy of their own seed", () => {
    const k = offline(settingsRef(0));
    const genuine = { ...state, groupId: k.groupPolicy(SEED).policyId };
    expect(k.isGenuine(genuine)).toBe(true);
    expect(k.isGenuine({ ...genuine, seed: { ...SEED, outputIndex: 1 } })).toBe(false);
  });
});
