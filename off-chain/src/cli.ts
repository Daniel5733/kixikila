import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { deserializeAddress, pubKeyAddress, serializeAddressObj } from "@meshsdk/core";

import { hasBundledBlueprint } from "./contract.js";
import { amountDue, beneficiary, deadline, type Group, isDue, payouts, pot } from "./kixikila.js";
import {
  createKixikilaFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  type KixikilaEnv,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { chainTime, launchSettings, settingsRefFor } from "./settings.js";

// Command line for the Kixikila protocol. It submits real transactions to the
// local devnet when one is running (INDEXER_URL in ../.env), else to the public
// network in CARDANO_NETWORK (Koios, or Demeter with DEMETER_API_KEY). The
// wallet is MNEMONIC (see .env.example).
//
//   npm start                                    # status
//   npx tsx src/cli.ts wallet                    # address and key hash
//   npx tsx src/cli.ts settings-init [delayMs]   # launch the Settings instance
//   npx tsx src/cli.ts deploy                    # settings-init if needed + frontend config
//   npx tsx src/cli.ts pause | unpause
//   npx tsx src/cli.ts groups
//   npx tsx src/cli.ts create <quotaAda> <depositQuotas> <roundMinutes> <member>...
//   npx tsx src/cli.ts pay <groupId>
//   npx tsx src/cli.ts payout <groupId>

const FRONTEND_DEPLOYMENT = "../frontend/public/deployment.json";
const ADA = 1_000_000n;
const ada = (l: bigint) => `${Number(l) / Number(ADA)} ADA`;

function requireEnv(): KixikilaEnv {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first: just build-on-chain");
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(`Missing configuration: ${env.missing.join(", ")}. See .env.example.`);
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(`No Settings instance (${DEPLOYMENT_FILE} missing). Run: just deploy-preprod`);
  }
  return createKixikilaFromEnv({ env, deployment });
}

function describe(g: Group, now: number): string {
  const s = g.state;
  const lines = [
    `group ${s.groupId}`,
    `  round ${s.round + 1} of ${s.members.length}, ${ada(s.contribution)} each, pot ${ada(pot(s))}`,
    `  deposit ${ada(s.deposit)} per member`,
    `  deadline ${new Date(deadline(s)).toISOString()}${isDue(s, now) ? " (due)" : ""}`,
    `  beneficiary ${beneficiary(s)}`,
    ...s.members.map(
      (m, i) => `  ${i + 1}. ${m} ${s.paid.includes(m) ? "paid" : "-"}${
        s.deposits.some((d) => d.member === m)
          ? `, deposit left ${ada(s.deposits.find((d) => d.member === m)!.left)}`
          : ""
      }${
        s.missed.some((x) => x.member === m)
          ? ` (missed rounds ${s.missed.filter((x) => x.member === m).map((x) => x.round + 1).join(", ")})`
          : ""
      }`,
    ),
  ];
  return lines.join("\n");
}

async function status(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled. Build the on-chain component first: just build-on-chain");
    return;
  }
  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }
  console.log(`Network: ${env.env.network} via ${env.env.provider.kind}`);
  if (loadDeployment() === null) {
    console.log("No Settings instance yet: run `just deploy-preprod` (or settings-init).");
    return;
  }
  const { kixikila, settings } = await connect();
  console.log(`Pool address: ${kixikila.poolAddress}`);
  const state = await settings.read();
  console.log(`Contributions paused: ${state.paused}`);
  const groups = await kixikila.listGroups();
  console.log(`Open groups: ${groups.length}`);
}

async function walletInfo(): Promise<void> {
  const env = requireEnv();
  const { wallet } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  console.log(`address  ${address}`);
  console.log(`key hash ${deserializeAddress(address).pubKeyHash}`);
}

async function settingsInit(applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }
  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay,
  });
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  saveDeployment(deployment);
  console.log("Settings launched with pause_protocol = false.");
  console.log(`  tx: ${built.txHash}`);
  console.log(`  saved to ${DEPLOYMENT_FILE}`);
}

/** Launch Settings when needed, then write the frontend's deployment file. */
async function deploy(): Promise<void> {
  const env = requireEnv();
  if (loadDeployment() === null) await settingsInit(0);
  const { kixikila, provider } = await connect();
  const settings = settingsRefFor(loadDeployment()!, env.networkId);
  const explorer =
    env.network === "mainnet"
      ? "https://cardanoscan.io/transaction/"
      : `https://${env.network}.cardanoscan.io/transaction/`;
  mkdirSync(dirname(FRONTEND_DEPLOYMENT), { recursive: true });
  writeFileSync(
    FRONTEND_DEPLOYMENT,
    `${JSON.stringify({ network: env.network, explorer, settings }, null, 2)}\n`,
  );
  const settingsUtxo = await provider.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  console.log(`Deployed on ${env.network}:`);
  console.log(`  pool script hash     ${kixikila.poolHash}`);
  console.log(`  pool address         ${kixikila.poolAddress}`);
  console.log(`  settings policy id   ${settings.policyId}`);
  console.log(`  settings address     ${settings.address}`);
  console.log(`  settings UTxO        ${settingsUtxo[0]?.input.txHash}#${settingsUtxo[0]?.input.outputIndex}`);
  console.log(`Wrote ${FRONTEND_DEPLOYMENT}.`);
}

async function setPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  const state = await settings.read();
  if (state.paused === paused && state.pending === null) {
    console.log(`Already paused = ${paused}; nothing to do.`);
    return;
  }
  let applyAfter: number;
  if (state.pending?.paused === paused) {
    applyAfter = state.pending.applyAfter;
  } else {
    const proposal = await settings.proposePaused(paused);
    await proposal.built.sign();
    await proposal.built.submit();
    console.log(`Proposed paused = ${paused}: ${proposal.built.txHash}`);
    await waitForTx(provider, proposal.built.txHash, address);
    applyAfter = proposal.applyAfter;
  }
  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply it…`);
  await waitUntil(provider, applyAfter);
  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  await waitForTx(provider, apply.txHash, address);
  console.log(`Applied paused = ${paused}: ${apply.txHash}`);
}

async function groups(): Promise<void> {
  const { kixikila } = await connect();
  const list = await kixikila.listGroups();
  if (list.length === 0) console.log("No open groups.");
  const now = Date.now();
  for (const g of list) console.log(`${describe(g, now)}\n`);
}

function toKeyHash(entry: string, me: string): string {
  if (entry === "me") return me;
  if (/^[0-9a-f]{56}$/i.test(entry)) return entry.toLowerCase();
  const hash = deserializeAddress(entry).pubKeyHash;
  if (!hash) throw new Error(`Not a key address: ${entry}`);
  return hash;
}

async function create(
  quotaAda: string,
  depositQuotas: string,
  roundMinutes: string,
  members: string[],
): Promise<void> {
  const { kixikila, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) console.log("Funded from the devnet faucet.");
  const me = deserializeAddress(address).pubKeyHash;
  const start = Math.floor((await chainTime(provider)) / 1000) * 1000;
  const { built, groupId } = await kixikila.create({
    members: members.map((m) => toKeyHash(m, me)),
    contribution: BigInt(quotaAda) * ADA,
    deposit: BigInt(depositQuotas) * BigInt(quotaAda) * ADA,
    start,
    roundLength: Number(roundMinutes) * 60_000,
  });
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  console.log(`Group ${groupId} created: ${built.txHash}`);
}

async function findOrFail(groupId: string) {
  const ctx = await connect();
  const group = await ctx.kixikila.findGroup(groupId);
  if (!group) throw new Error(`No open group ${groupId}`);
  return { ...ctx, group };
}

async function pay(groupId: string): Promise<void> {
  const { kixikila, provider, wallet, group } = await findOrFail(groupId);
  const address = await wallet.getChangeAddress();
  const me = deserializeAddress(address).pubKeyHash;
  const built = await kixikila.contribute(group, me);
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  console.log(`Paid ${ada(amountDue(group.state, me))}: ${built.txHash}`);
}

async function payout(groupId: string): Promise<void> {
  const { kixikila, provider, group } = await findOrFail(groupId);
  const now = await chainTime(provider);
  const to = beneficiary(group.state);
  const env = requireEnv();
  const addressOf = (keyHash: string) => serializeAddressObj(pubKeyAddress(keyHash), env.networkId);
  const built = await kixikila.payout(group, now, addressOf);
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash);
  const paid = payouts(group.state).map((p) => `${ada(p.lovelace)} to ${p.member}`);
  console.log(`Paid out ${paid.length ? paid.join(", ") : "nothing"} (beneficiary ${to}): ${built.txHash}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case "status":
      return status();
    case "wallet":
      return walletInfo();
    case "settings-init": {
      const delay = Number(args[0] ?? "0");
      if (!Number.isSafeInteger(delay) || delay < 0) throw new Error("usage: settings-init [applyDelayMs]");
      return settingsInit(delay);
    }
    case "deploy":
      return deploy();
    case "pause":
      return setPaused(true);
    case "unpause":
      return setPaused(false);
    case "groups":
      return groups();
    case "create":
      if (args.length < 5) {
        throw new Error(
          "usage: create <quotaAda> <depositQuotas> <roundMinutes> <member> <member>...  (member: address, key hash or me)",
        );
      }
      return create(args[0]!, args[1]!, args[2]!, args.slice(3));
    case "pay":
      if (!args[0]) throw new Error("usage: pay <groupId>");
      return pay(args[0]);
    case "payout":
      if (!args[0]) throw new Error("usage: payout <groupId>");
      return payout(args[0]);
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | wallet | settings-init | deploy | pause | unpause | groups | create | pay | payout`,
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
