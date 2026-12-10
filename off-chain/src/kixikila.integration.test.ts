import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, deserializeAddress, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import { type Group, Kixikila, deadline } from "./kixikila.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";

// End-to-end test of a whole Kixikila group on a local Yaci devnet: three
// members, three rounds, a deposit of one contribution each.
//   round 0: everyone pays (with the deposit), the pot is paid out early to Ana;
//   round 1: Carla does not pay; after the deadline her deposit covers her
//            quota, Bento gets the full pot and her miss is recorded;
//   round 2: everyone pays, Carla gets the pot, Ana and Bento get their
//            deposits back and the group token is burned.
// Gated like the scaffold's integration test: it runs only with a devnet
// (INDEXER_URL) and a built blueprint.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const QUOTA = 10_000_000n;
const DEPOSIT = QUOTA;
const RESERVE = 3_000_000n;
const ROUND_MS = 180_000;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 60): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet");
}

async function send(provider: YaciProvider, built: BuiltTx): Promise<void> {
  await built.sign();
  await built.submit();
  try {
    await waitForTx(provider, built.txHash);
  } catch (e) {
    const tip = await provider.get("blocks/latest").catch(() => null);
    console.error("tx not confirmed", {
      txHash: built.txHash,
      validity: built.validity,
      tip: tip && { slot: tip.slot, time: tip.time, height: tip.height },
      now: Date.now(),
    });
    throw e;
  }
}

/** Faucet top-up (amount in ADA), retried: the devnet faucet fails overlapping calls. */
async function topup(provider: YaciProvider, address: string, amount: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await provider.addressTopup(address, amount);
      return;
    } catch (e) {
      if (i >= 5) throw e;
      await wait(3000);
    }
  }
}

function lovelace(group: Group): bigint {
  return BigInt(group.utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity);
}

async function balance(provider: YaciProvider, address: string): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.reduce(
    (sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")!.quantity),
    0n,
  );
}

(canRun ? describe : describe.skip)("Kixikila on a Yaci devnet", () => {
  it("runs a three-member group to the end", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    const newMember = async () => {
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const wallet = new MeshWallet({
        networkId: 0,
        fetcher: provider,
        submitter: provider,
        key: { type: "mnemonic", words },
      });
      await wallet.init();
      const address = await wallet.getChangeAddress();
      await topup(provider, address, "10");
      await topup(provider, address, "1000");
      await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= 2);
      return { wallet, words, address, keyHash: deserializeAddress(address).pubKeyHash };
    };
    const ana = await newMember();
    const bento = await newMember();
    const carla = await newMember();

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: ana.words,
      },
      provider,
    );

    // The Settings instance (unpaused) that can pause contributions.
    const launch = await launchSettings({ provider, wallet: ana.wallet, network, applyDelay: 0 });
    await send(provider, launch.built);
    const settings = new ProtocolSettings({
      provider,
      wallet: ana.wallet,
      network,
      deployment: launch.deployment,
    });

    const as = (m: typeof ana) => new Kixikila({ provider, network, wallet: m.wallet, settings: settings.ref });
    const k = { ana: as(ana), bento: as(bento), carla: as(carla) };
    expect(k.bento.poolAddress).toBe(k.ana.poolAddress);

    // Create, with a deposit of one contribution per member. Round boundaries
    // are whole seconds, like devnet slots.
    const start = Math.ceil((await chainTime(provider)) / 1000) * 1000;
    const created = await k.ana.create({
      members: [ana.keyHash, bento.keyHash, carla.keyHash],
      contribution: QUOTA,
      deposit: DEPOSIT,
      start,
      roundLength: ROUND_MS,
      reserve: RESERVE,
    });
    await send(provider, created.built);
    const groupId = created.groupId;
    const current = async () => {
      const g = await k.ana.findGroup(groupId);
      if (!g) throw new Error("group not found");
      return g;
    };
    let g = await current();
    expect(g.state.round).toBe(0);
    expect(g.state.deposit).toBe(DEPOSIT);
    expect((await k.bento.listGroups()).map((x) => x.state.groupId)).toContain(groupId);

    const members = [ana, bento, carla];
    const addressOf = (keyHash: string) => members.find((m) => m.keyHash === keyHash)!.address;
    const pay = async (member: typeof ana, client: Kixikila) => {
      await send(provider, await client.contribute(await current(), member.keyHash));
    };
    const payout = async (client: Kixikila) => {
      await send(provider, await client.payout(await current(), await chainTime(provider), addressOf));
    };

    // Round 0: everyone pays the quota plus the deposit; paid out early to Ana.
    await pay(ana, k.ana);
    await expect(pay(ana, k.ana)).rejects.toThrow();
    await pay(bento, k.bento);
    await pay(carla, k.carla);
    g = await current();
    expect(lovelace(g)).toBe(RESERVE + 3n * QUOTA + 3n * DEPOSIT);
    const anaBefore = await balance(provider, ana.address);
    await payout(k.bento);
    expect((await balance(provider, ana.address)) - anaBefore).toBe(3n * QUOTA);
    g = await current();
    expect(g.state.round).toBe(1);
    expect(lovelace(g)).toBe(RESERVE + 3n * DEPOSIT);

    // Round 1: the deposit is not asked again; Carla does not pay.
    await pay(ana, k.ana);
    await pay(bento, k.bento);
    g = await current();
    expect(lovelace(g)).toBe(RESERVE + 3n * DEPOSIT + 2n * QUOTA);
    // Not due yet: the client refuses before building.
    await expect(k.ana.payout(g, await chainTime(provider), addressOf)).rejects.toThrow();
    await waitUntil(provider, deadline(g.state) + 1000);
    // Too late to pay this round: the payment can only be valid before the
    // deadline, so the ledger refuses it now (the script itself never runs).
    const late = await k.carla.contribute(g, carla.keyHash);
    await late.sign();
    await expect(late.submit()).rejects.toThrow();
    // Carla's deposit covers her quota: Bento gets the full pot.
    const bentoBefore = await balance(provider, bento.address);
    await payout(k.ana);
    expect((await balance(provider, bento.address)) - bentoBefore).toBe(3n * QUOTA);
    g = await current();
    expect(g.state.round).toBe(2);
    expect(g.state.missed).toEqual([{ member: carla.keyHash, round: 1 }]);
    expect(g.state.deposits.find((d) => d.member === carla.keyHash)?.left).toBe(0n);
    expect(lovelace(g)).toBe(RESERVE + 2n * DEPOSIT);

    // Round 2, the last: everyone pays; Carla gets the pot, Ana and Bento their
    // deposits back, and the group token is burned.
    await pay(ana, k.ana);
    await pay(bento, k.bento);
    await pay(carla, k.carla);
    const carlaBefore = await balance(provider, carla.address);
    const anaBeforeClose = await balance(provider, ana.address);
    await payout(k.bento);
    expect((await balance(provider, carla.address)) - carlaBefore).toBe(3n * QUOTA);
    expect((await balance(provider, ana.address)) - anaBeforeClose).toBe(DEPOSIT);
    expect(await k.ana.findGroup(groupId)).toBeUndefined();
  }, 1_200_000);
});
