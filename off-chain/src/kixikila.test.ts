import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint, type SettingsRef } from "./contract.js";
import {
  beneficiary,
  decodeGroupDatum,
  deadline,
  groupDatum,
  type GroupState,
  isDue,
  Kixikila,
  nextState,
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
  start: 1_000_000,
  roundLength: 100_000,
  round: 0,
  paid: [],
  missed: [],
};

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
    };
    const cbor = serializeData(groupDatum(s), "JSON");
    expect(decodeGroupDatum(cbor)).toEqual(s);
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
