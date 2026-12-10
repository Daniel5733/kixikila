import "./style.css";

import {
  BrowserWallet,
  deserializeAddress,
  KoiosProvider,
  pubKeyAddress,
  serializeAddressObj,
} from "@meshsdk/core";

import {
  amountDue,
  beneficiary,
  deadline,
  GROUP_TOKEN_HEX,
  groupStateFromJson,
  type PlutusJson,
  type GroupState,
  historyEvent,
  type HistoryEvent,
  type Group,
  isDue,
  Kixikila,
  pot,
} from "@kixikila/kixikila.js";
import type { SettingsRef } from "@kixikila/contract.js";

// The deployment the app talks to: written by `just deploy-preprod` to
// public/deployment.json (see deployment.example.json).
type Deployment = {
  network: "preprod" | "preview" | "mainnet";
  explorer: string;
  settings: SettingsRef;
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const groupsEl = $("groups");
const walletEl = $("wallet");
const noticeEl = $("notice");
const createForm = $<HTMLFormElement>("create");

let deployment: Deployment | null = null;
let provider: KoiosProvider | null = null;
let wallet: BrowserWallet | null = null;
let me: { address: string; keyHash: string } | null = null;
let busy = false;

const ADA = 1_000_000n;
const ada = (lovelace: bigint) =>
  (Number(lovelace) / Number(ADA)).toLocaleString("en", { maximumFractionDigits: 6 });
const short = (hash: string) => `${hash.slice(0, 6)}…${hash.slice(-4)}`;
/** A member as shown: "you" for the connected wallet, else a short key hash. */
const who = (k: string) => (me?.keyHash === k ? "you" : short(k));
const networkId = () => (deployment?.network === "mainnet" ? 1 : 0);

function escape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function notice(html: string, kind: "info" | "ok" | "error" = "info") {
  noticeEl.className = `notice ${kind}`;
  noticeEl.innerHTML = html;
  noticeEl.hidden = false;
}

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e && "info" in e) return String((e as { info: unknown }).info);
  return String(e);
}

/** A member's key hash from an address (bech32) or a bare 28-byte key hash. */
function toKeyHash(entry: string): string {
  const s = entry.trim();
  if (/^[0-9a-f]{56}$/i.test(s)) return s.toLowerCase();
  const hash = deserializeAddress(s).pubKeyHash;
  if (!hash) throw new Error(`Not a key address: ${s}`);
  return hash;
}

/** Where a payout goes: the member's own address if it is us, else the enterprise address of the key. */
function addressOf(keyHash: string): string {
  if (me && me.keyHash === keyHash) return me.address;
  return serializeAddressObj(pubKeyAddress(keyHash), networkId());
}

function client(): Kixikila {
  if (!deployment || !provider) throw new Error("No deployment loaded");
  return new Kixikila({
    provider,
    network: deployment.network,
    // Reading groups needs no wallet; building does.
    wallet: (wallet ?? undefined) as never,
    settings: deployment.settings,
  });
}

async function run(label: string, build: () => Promise<{ sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }>) {
  if (busy) return;
  busy = true;
  document.body.classList.add("busy");
  try {
    notice(`${label}: building the transaction…`);
    const built = await build();
    notice(`${label}: waiting for your wallet to sign…`);
    await built.sign();
    await built.submit();
    const link = `${deployment!.explorer}${built.txHash}`;
    notice(
      `${label}: submitted. <a href="${link}" target="_blank" rel="noopener">${short(built.txHash)}</a> · the groups refresh when it lands in a block.`,
      "ok",
    );
    void waitAndRefresh(built.txHash);
  } catch (e) {
    notice(`${label} failed: ${escape(errorText(e))}`, "error");
  } finally {
    busy = false;
    document.body.classList.remove("busy");
  }
}

async function waitAndRefresh(txHash: string) {
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    try {
      if ((await provider!.fetchUTxOs(txHash)).length > 0) break;
    } catch {
      /* not there yet */
    }
  }
  await renderGroups();
}

// --- wallet ----------------------------------------------------------------

async function renderWallet() {
  if (me) {
    walletEl.innerHTML = `
      <div class="me">
        <span class="muted small">Your payment key hash</span>
        <code title="Share this with whoever creates the group">${me.keyHash}</code>
      </div>
      <button id="copy" class="ghost" type="button">Copy</button>`;
    $("copy").onclick = () => navigator.clipboard.writeText(me!.keyHash);
    return;
  }
  const wallets = await BrowserWallet.getAvailableWallets();
  if (wallets.length === 0) {
    walletEl.innerHTML = `<span class="muted small">Install a CIP-30 wallet (Lace, Eternl…) set to ${deployment?.network ?? "preprod"} to take part.</span>`;
    return;
  }
  walletEl.innerHTML = wallets
    .map(
      (w) =>
        `<button class="ghost wallet-btn" type="button" data-id="${escape(w.id)}"><img src="${escape(w.icon)}" alt="" />${escape(w.name)}</button>`,
    )
    .join("");
  walletEl.querySelectorAll<HTMLButtonElement>("button[data-id]").forEach((b) => {
    b.onclick = () => connect(b.dataset.id!);
  });
}

async function connect(id: string) {
  try {
    wallet = await BrowserWallet.enable(id);
    if ((await wallet.getNetworkId()) !== networkId()) {
      wallet = null;
      notice(`Switch your wallet to ${deployment?.network} and connect again.`, "error");
      return;
    }
    const address = await wallet.getChangeAddress();
    me = { address, keyHash: toKeyHash(address) };
    await renderWallet();
    await renderGroups();
  } catch (e) {
    notice(`Could not connect: ${escape(errorText(e))}`, "error");
  }
}

// --- groups ----------------------------------------------------------------

function countdown(ms: number): string {
  if (ms <= 0) return "closed";
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m} min left`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min left`;
  return `${Math.floor(h / 24)} days left`;
}

function groupCard(g: Group, now: number): string {
  const s = g.state;
  const turn = beneficiary(s);
  const due = isDue(s, now);
  const end = deadline(s);
  const iAmMember = !!me && s.members.includes(me.keyHash);
  const iPaid = !!me && s.paid.includes(me.keyHash);

  const rows = s.members
    .map((m, i) => {
      const status =
        i < s.round
          ? `<span class="pill done">received</span>`
          : i === s.round
            ? `<span class="pill turn">this round</span>`
            : "";
      const paid = s.paid.includes(m)
        ? `<span class="pill ok">paid</span>`
        : now >= end
          ? `<span class="pill bad">missed</span>`
          : `<span class="pill">due</span>`;
      const misses = s.missed.filter((x) => x.member === m).length;
      const held = s.deposits.find((d) => d.member === m);
      const deposit =
        s.deposit > 0n && held
          ? `<span class="miss" title="Deposit left: it covers missed payments and comes back at the end">${ada(held.left)} ADA deposit</span>`
          : "";
      return `<li><span class="n">${i + 1}</span><code>${who(m)}</code>${status}${paid}${
        misses ? `<span class="miss" title="Rounds missed so far">${misses} missed</span>` : ""
      }${deposit}</li>`;
    })
    .join("");

  const actions: string[] = [];
  if (iAmMember && !iPaid && now < end) {
    const amount = amountDue(s, me!.keyHash);
    const label = amount > s.contribution ? `Pay ${ada(amount)} ADA (quota + deposit)` : `Pay ${ada(amount)} ADA`;
    actions.push(`<button data-act="pay" data-id="${s.groupId}">${label}</button>`);
  }
  if (me && due) {
    const last = s.round + 1 >= s.members.length;
    actions.push(
      `<button data-act="payout" data-id="${s.groupId}" class="${iAmMember ? "" : "ghost"}">Pay out ${ada(pot(s))} ADA to ${who(turn)}${last ? " and close" : ""}</button>`,
    );
  }

  return `
    <article class="card group">
      <header>
        <div>
          <h3>Round ${s.round + 1} of ${s.members.length}</h3>
          <p class="muted small">Group <code>${short(s.groupId)}</code> · ${ada(s.contribution)} ADA per round${
            s.deposit > 0n ? ` · ${ada(s.deposit)} ADA deposit` : ""
          }</p>
        </div>
        <div class="pot">
          <span class="big">${ada(pot(s))}</span><span class="muted small"> ADA in the pot</span>
          <p class="small ${due ? "due" : "muted"}">${
            s.paid.length === s.members.length ? "everyone paid" : countdown(end - now)
          }</p>
        </div>
      </header>
      <ol class="members">${rows}</ol>
      <div class="actions">${actions.join("")}<button data-act="history" data-id="${s.groupId}" class="ghost">History</button></div>
      <div class="history-box" data-history="${s.groupId}" hidden></div>
    </article>`;
}

let groups: Group[] = [];

/** Koios, through the same-origin proxy. */
async function koios<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${location.origin}/koios/${deployment!.network}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Koios ${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

type KoiosOutput = {
  inline_datum?: { value: PlutusJson } | null;
  asset_list?: { policy_id: string; asset_name: string }[] | null;
};

/**
 * Every transaction of a group, oldest first, with what it did: the group
 * token's transactions, and the group state each one left behind.
 */
async function groupHistory(groupId: string): Promise<{ tx: string; time: number; event: HistoryEvent }[]> {
  const txs = await koios<{ tx_hash: string; block_time: number }[]>(
    `asset_txs?_asset_policy=${groupId}&_asset_name=${GROUP_TOKEN_HEX}&_history=true`,
  );
  txs.sort((a, b) => a.block_time - b.block_time);
  // tx_info, not tx_utxos: only tx_info carries the inline datums.
  const utxos = await koios<{ tx_hash: string; outputs: KoiosOutput[] }[]>("tx_info", {
    _tx_hashes: txs.map((t) => t.tx_hash),
    _inputs: false,
    _metadata: false,
    _assets: true,
    _withdrawals: false,
    _certs: false,
    _scripts: true,
    _bytecode: false,
  });
  const stateAfter = (tx: string): GroupState | null => {
    const outputs = utxos.find((u) => u.tx_hash === tx)?.outputs ?? [];
    const out = outputs.find((o) =>
      (o.asset_list ?? []).some((a) => a.policy_id === groupId && a.asset_name === GROUP_TOKEN_HEX),
    );
    if (!out?.inline_datum) return null;
    try {
      return groupStateFromJson(out.inline_datum.value);
    } catch {
      return null;
    }
  };
  let before: GroupState | null = null;
  return txs.map((t) => {
    const after = stateAfter(t.tx_hash);
    const event = historyEvent(before, after);
    before = after;
    return { tx: t.tx_hash, time: t.block_time * 1000, event };
  });
}

function describeEvent(e: HistoryEvent): string {
  switch (e.kind) {
    case "created":
      return `Group created: ${e.state.members.length} members, ${ada(e.state.contribution)} ADA per round${
        e.state.deposit > 0n ? `, ${ada(e.state.deposit)} ADA deposit` : ""
      }`;
    case "paid":
      return `<code>${who(e.member)}</code> paid ${ada(e.lovelace)} ADA in round ${e.round + 1}${
        e.withDeposit ? " (quota + deposit)" : ""
      }`;
    case "payout": {
      const missed = e.missed.length
        ? ` · missed: ${e.missed.map((m) => `<code>${who(m)}</code>`).join(", ")}${
            e.covered > 0n ? ` (${ada(e.covered)} ADA covered by deposits)` : ""
          }`
        : "";
      const refunds = e.closed
        ? e.payouts
            .filter((p) => p.member !== e.to)
            .map((p) => ` · <code>${who(p.member)}</code> got ${ada(p.lovelace)} ADA of deposit back`)
            .join("")
        : "";
      const total = e.payouts.find((p) => p.member === e.to)?.lovelace ?? 0n;
      const ownDeposit = total > e.lovelace ? ` (pot ${ada(e.lovelace)} + ${ada(total - e.lovelace)} of their deposit back)` : "";
      return `Round ${e.round + 1} paid out: ${ada(total)} ADA to <code>${who(e.to)}</code>${ownDeposit}${missed}${refunds}${
        e.closed ? " · group closed" : ""
      }`;
    }
    default:
      return "Unrecognised transaction";
  }
}

async function showHistory(groupId: string, target: HTMLElement) {
  if (!target.hidden) {
    target.hidden = true;
    return;
  }
  target.hidden = false;
  target.innerHTML = `<p class="muted small">Reading the chain…</p>`;
  try {
    const items = await groupHistory(groupId);
    target.innerHTML = items.length
      ? `<ol class="history">${items
          .map(
            (i) =>
              `<li><time>${new Date(i.time).toLocaleString()}</time><span>${describeEvent(i.event)}</span><a href="${deployment!.explorer}${i.tx}" target="_blank" rel="noopener">${short(i.tx)}</a></li>`,
          )
          .join("")}</ol>`
      : `<p class="muted small">No transactions found yet.</p>`;
  } catch (e) {
    target.innerHTML = `<p class="error small">Could not read the history: ${escape(errorText(e))}</p>`;
  }
}

async function renderGroups() {
  if (!deployment) return;
  try {
    // Mesh's Koios provider answers [] on any error; read the tip first so an
    // unreachable chain shows as an error, not as "no groups".
    await provider!.get("tip");
    groups = await client().listGroups();
  } catch (e) {
    groupsEl.innerHTML = `<p class="error">Could not read the chain: ${escape(errorText(e))}</p>`;
    return;
  }
  const now = Date.now();
  // Our groups first, then the most recent.
  const mine = (g: Group) => (me && g.state.members.includes(me.keyHash) ? 0 : 1);
  groups.sort((a, b) => mine(a) - mine(b) || b.state.start - a.state.start);
  groupsEl.innerHTML = groups.length
    ? groups.map((g) => groupCard(g, now)).join("")
    : `<p class="muted">No open groups yet. Start one below.</p>`;
  groupsEl.querySelectorAll<HTMLButtonElement>("button[data-act]").forEach((b) => {
    const g = groups.find((x) => x.state.groupId === b.dataset.id)!;
    b.onclick = () => {
      if (b.dataset.act === "history") {
        const box = groupsEl.querySelector<HTMLElement>(`[data-history="${g.state.groupId}"]`)!;
        return void showHistory(g.state.groupId, box);
      }
      return b.dataset.act === "pay"
        ? run("Pay quota", () => client().contribute(g, me!.keyHash))
        : run("Pay out", () => client().payout(g, Date.now(), addressOf));
    };
  });
}

createForm.onsubmit = (ev) => {
  ev.preventDefault();
  if (!wallet || !me) {
    notice("Connect a wallet first: it pays the fees and the 3 ADA reserve.", "error");
    return;
  }
  const data = new FormData(createForm);
  let members: string[];
  try {
    members = String(data.get("members"))
      .split(/\s+/)
      .filter(Boolean)
      .map(toKeyHash);
  } catch (e) {
    notice(escape(errorText(e)), "error");
    return;
  }
  if (members.length < 2 || new Set(members).size !== members.length) {
    notice("A group needs at least two different members.", "error");
    return;
  }
  const quota = BigInt(Math.round(Number(data.get("quota")))) * ADA;
  const deposit = BigInt(Math.round(Number(data.get("deposit")))) * quota;
  const roundLength = Number(data.get("round"));
  void run("Create group", async () => {
    const { built } = await client().create({
      members,
      contribution: quota,
      deposit,
      // Whole seconds, like slots; a little in the past so round 1 is open at once.
      start: Math.floor(Date.now() / 1000) * 1000 - 60_000,
      roundLength,
    });
    return built;
  });
};

$("refresh").onclick = () => void renderGroups();

const lookupForm = $<HTMLFormElement>("lookup");
lookupForm.onsubmit = (ev) => {
  ev.preventDefault();
  const id = String(new FormData(lookupForm).get("group")).trim().toLowerCase();
  const box = $("lookup-result");
  box.hidden = true;
  history.replaceState(null, "", `?group=${id}`);
  void showHistory(id, box);
};

// --- start -------------------------------------------------------------------

async function main() {
  try {
    const res = await fetch("deployment.json", { cache: "no-store" });
    if (!res.ok) throw new Error(String(res.status));
    deployment = (await res.json()) as Deployment;
    if (!deployment.settings.policyId) throw new Error("empty");
  } catch {
    deployment = null;
    notice(
      "This build has no deployment yet. Run <code>just deploy-preprod</code>, which writes <code>frontend/public/deployment.json</code>.",
      "error",
    );
    groupsEl.innerHTML = "";
    await renderWallet();
    return;
  }
  // Koios through the same-origin proxy (functions/koios; the Vite proxy in dev).
  provider = new KoiosProvider(`${location.origin}/koios/${deployment.network}`);
  const linked = new URLSearchParams(location.search).get("group");
  if (linked && /^[0-9a-f]{56}$/i.test(linked)) {
    (lookupForm.elements.namedItem("group") as HTMLInputElement).value = linked;
    void showHistory(linked.toLowerCase(), $("lookup-result"));
  }
  await renderWallet();
  await renderGroups();
  setInterval(() => void renderGroups(), 60_000);
}

void main();
