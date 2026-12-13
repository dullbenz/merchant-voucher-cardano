// Steel Draw page. Talks only to its own server (same origin). Builds nothing
// itself: the server builds; a browser wallet only signs. Chain data is shown
// as text, never as HTML.
"use strict";

const state = {
  info: null,
  instance: null, // the selected instance's info
  signer: null, // { kind: "devnet", name } | { kind: "cip30", name, api }
  wallets: [],
  txs: [],
};

// ---------- Helpers ----------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { data });
  return data;
}

const ada = (lovelace) => `${(Number(lovelace) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 6 })} ADA`;
const short = (s) => (s.length > 20 ? `${s.slice(0, 10)}…${s.slice(-8)}` : s);
const when = (ms) => new Date(Number(ms)).toLocaleString();

function report(message, failed = false) {
  state.txs.unshift({ txHash: null, status: failed ? "failed" : "info", text: message });
  renderTxs();
}

// ---------- Network and instances ----------

async function loadInfo() {
  const info = await api("/api/info");
  state.info = info;
  const net = document.getElementById("network");
  net.textContent = `${info.mode === "devnet" ? "Local devnet" : "Preprod"} · ${info.identity.detail}`;
  net.className = `network ${info.identity.ok ? "ok" : "bad"}`;

  const select = document.getElementById("instance");
  select.replaceChildren(...info.instances.map((i) => el("option", { value: i.key }, i.label)));
  select.onchange = () => selectInstance(select.value);
  if (info.instances.length > 0) selectInstance(info.instances[0].key);
  else document.getElementById("instance-info").textContent = "No deployment on this network: nothing can be built.";

  document.getElementById("held-wallets").hidden = !info.heldWallets;
  document.getElementById("cip30").hidden = info.heldWallets;
  if (!info.heldWallets) renderCip30();
  else await loadWallets();
}

function selectInstance(key) {
  state.instance = state.info.instances.find((i) => i.key === key);
  const i = state.instance;
  document.getElementById("instance-info").replaceChildren(
    el("span", {}, `Refund delay: ${i.refundDelayMs / 1000} s. Policy `),
    el("span", { class: "mono" }, i.policyId),
  );
  for (const n of document.querySelectorAll(".notice-text")) n.textContent = `I have read this: ${i.notice}`;
  loadDraws();
}

// ---------- Wallets ----------

async function loadWallets() {
  const { wallets } = await api("/api/wallets");
  state.wallets = wallets;
  document.getElementById("wallet-list").replaceChildren(
    ...wallets.map((w) =>
      el(
        "div",
        { class: `wallet ${state.signer?.name === w.name ? "active" : ""}` },
        el("strong", {}, w.name), " ", ada(w.lovelace), " ",
        el("button", { class: "secondary small-button", onclick: () => useDevnet(w.name) }, "Sign as"),
        el("div", { class: "mono" }, w.address),
        w.receipts.length === 0
          ? null
          : el("div", { class: "small" }, "Receipts: ",
              w.receipts.map((r) => `${r.instance} draw ${short(r.drawId)} shard ${r.index} tickets ${r.start}–${r.start + r.qty - 1}`).join("; ")),
      ),
    ),
  );
}

function useDevnet(name) {
  state.signer = { kind: "devnet", name };
  document.getElementById("signer").textContent = `${name} (devnet wallet held by this server)`;
  loadWallets();
  loadDraws();
}

function renderCip30() {
  const wallets = Object.entries(window.cardano || {}).filter(([, w]) => w && typeof w.enable === "function");
  const list = document.getElementById("cip30-list");
  if (wallets.length === 0) {
    list.replaceChildren(el("span", { class: "small" }, "No CIP-30 wallet found in this browser."));
    return;
  }
  list.replaceChildren(
    ...wallets.map(([key, w]) =>
      el("button", {
        class: "secondary",
        onclick: async () => {
          try {
            const api = await w.enable();
            state.signer = { kind: "cip30", name: w.name || key, api };
            document.getElementById("signer").textContent = `${w.name || key} (browser wallet)`;
            loadDraws();
          } catch (e) {
            report(`Wallet refused: ${e.message || e}`, true);
          }
        },
      }, w.name || key),
    ),
  );
}

async function signerPayload() {
  const s = state.signer;
  if (!s) throw new Error("Choose a wallet to sign with first.");
  if (s.kind === "devnet") return { devnet: s.name };
  return { changeAddress: await s.api.getChangeAddress(), utxos: (await s.api.getUtxos()) || [] };
}

async function signerAddress() {
  const s = state.signer;
  if (!s) return null;
  if (s.kind === "devnet") return state.wallets.find((w) => w.name === s.name)?.address ?? null;
  return null; // a browser wallet's address is hex; ownership is checked by the server when building
}

// ---------- Actions ----------

async function act(action, params, label) {
  try {
    const body = { instance: state.instance.key, action, signer: await signerPayload(), ...params };
    let result = await api("/api/build", body);
    if (result.status === "to sign") {
      const witnessSet = await state.signer.api.signTx(result.tx, true);
      result = await api("/api/submit", { txHash: result.txHash, witnessSet });
    }
    state.txs.unshift({ txHash: result.txHash, status: "pending", text: label });
    renderTxs();
    watch(result.txHash);
  } catch (e) {
    report(`${label}: ${e.message || e}`, true);
  }
}

async function watch(txHash) {
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const { status } = await api(`/api/tx/${txHash}`);
    if (status === "confirmed") {
      const t = state.txs.find((x) => x.txHash === txHash);
      if (t) t.status = "confirmed";
      renderTxs();
      loadDraws();
      if (state.info.heldWallets) loadWallets();
      return;
    }
  }
}

function renderTxs() {
  document.getElementById("txs").replaceChildren(
    ...state.txs.slice(0, 30).map((t) =>
      el("li", { class: `status-${t.status}` },
        t.status === "pending" ? "pending · " : t.status === "confirmed" ? "confirmed · " : "",
        t.text, t.txHash ? el("span", { class: "mono" }, ` ${t.txHash}`) : null),
    ),
  );
}

// ---------- Draws ----------

async function loadDraws() {
  if (!state.instance) return;
  const { now, draws } = await api(`/api/draws?instance=${state.instance.key}`);
  const me = await signerAddress();
  const box = document.getElementById("draws");
  if (draws.length === 0) {
    box.replaceChildren(el("p", { class: "small" }, "No draws at this instance yet."));
    return;
  }
  box.replaceChildren(...draws.map((d) => drawCard(d, now, me)));
}

function drawCard(d, now, me) {
  const t = d.terms;
  const open = now < t.closeTime;
  const refunds = now >= d.refundsOpenAt;
  const isCreator = me !== null && me === t.creator;

  const orderForm = el("form", { class: "row" },
    el("input", { name: "qty", value: "3", size: 4, "aria-label": "tickets" }), "tickets ",
    el("label", { class: "ack" }, el("input", { type: "checkbox", name: "ack" }), " ", `I have read this: ${state.instance.notice}`),
    el("button", {}, "Place order"));
  orderForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const f = new FormData(orderForm);
    act("order", {
      drawId: d.drawId,
      qty: Number(f.get("qty")),
      ack: f.get("ack") ? state.instance.noticeId : undefined,
    }, `Order of ${f.get("qty")} tickets in draw ${short(d.drawId)}`);
  });

  const receipts = state.info.heldWallets
    ? (state.wallets.find((w) => w.name === state.signer?.name)?.receipts || []).filter((r) => r.drawId === d.drawId && r.instance === state.instance.key)
    : [];

  return el("div", { class: "draw" },
    el("h3", {}, `Draw ${short(d.drawId)} · ${d.phase}`),
    el("div", { class: "small" },
      `Ticket ${ada(t.ticketPrice)} · seed ${ada(t.seed)} · closes ${when(t.closeTime)} · refunds from ${when(d.refundsOpenAt)} · `,
      d.pot ? (d.pot.sealed ? `sealed: ${d.pot.sealed.total} tickets, root ${short(d.pot.sealed.root)}` : "not sealed") : "pot reclaimed"),
    el("table", {},
      el("tr", {}, el("th", {}, "Shard"), el("th", {}, "Sold"), el("th", {}, "Refunded"), el("th", {}, "Holds"), el("th", {}, "")),
      d.shards.map((s) => el("tr", {},
        el("td", {}, s.index), el("td", {}, s.sold), el("td", {}, s.refunded), el("td", {}, ada(s.lovelace)),
        el("td", {}, refunds && s.sold === s.refunded && isCreator
          ? el("button", { class: "small-button", onclick: () => act("closeShard", { drawId: d.drawId, index: s.index }, `Close shard ${s.index}`) }, "Close shard")
          : null)))),
    d.orders.length === 0 ? null : el("table", {},
      el("tr", {}, el("th", {}, "Order (not yet a ticket)"), el("th", {}, "Tickets"), el("th", {}, "Locks"), el("th", {}, "")),
      d.orders.map((o) => el("tr", {},
        el("td", { class: "mono" }, short(o.ref)), el("td", {}, o.qty), el("td", {}, ada(o.lovelace)),
        el("td", {},
          open ? [0, 1].map((i) => el("button", { class: "small-button", onclick: () => act("fill", { drawId: d.drawId, orderRef: o.ref, shardIndex: i }, `Fill ${short(o.ref)} on shard ${i}`) }, `Fill on shard ${i}`)) : null,
          me === o.owner || state.signer?.kind === "cip30"
            ? el("button", { class: "secondary small-button", onclick: () => act("cancel", { drawId: d.drawId, orderRef: o.ref }, `Cancel ${short(o.ref)}`) }, "Cancel")
            : null)))),
    open ? orderForm : el("p", { class: "small" }, "Sales are closed."),
    receipts.length === 0 ? null : el("div", {}, receipts.map((r) =>
      el("button", {
        class: "small-button",
        disabled: !refunds,
        title: refunds ? "" : `Refunds open at ${when(d.refundsOpenAt)}`,
        onclick: () => act("refund", { drawId: d.drawId, receipt: r.name }, `Refund tickets ${r.start}–${r.start + r.qty - 1}`),
      }, `Refund tickets ${r.start}–${r.start + r.qty - 1}`))),
    el("div", { class: "row" },
      el("button", {
        class: "secondary small-button",
        disabled: !d.sealAvailable.ok,
        title: d.sealAvailable.reason,
        onclick: () => act("seal", { drawId: d.drawId }, `Seal draw ${short(d.drawId)}`),
      }, "Seal transcript"),
      d.sealAvailable.ok ? null : el("span", { class: "small" }, `Seal unavailable: ${d.sealAvailable.reason}`),
      d.pot && refunds && isCreator
        ? el("button", { class: "small-button", onclick: () => act("reclaim", { drawId: d.drawId }, `Reclaim pot of ${short(d.drawId)}`) }, "Reclaim seed and deposit")
        : null),
  );
}

// ---------- Start ----------

document.addEventListener("DOMContentLoaded", () => {
  document.getElementById("refresh").addEventListener("click", () => loadDraws());
  document.getElementById("new-wallet").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const name = new FormData(ev.target).get("name");
    report(`Creating devnet wallet ${name} (faucet top-up, a few seconds)…`);
    try {
      await api("/api/wallets", { name });
      useDevnet(name);
    } catch (e) {
      report(`Wallet: ${e.message}`, true);
    }
  });
  document.getElementById("create").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    act("create", {
      ticketPriceAda: f.get("ticketPriceAda"),
      seedAda: f.get("seedAda"),
      closeInSeconds: Number(f.get("closeInSeconds")),
      ack: f.get("ack") ? state.instance.noticeId : undefined,
    }, "Create draw");
  });
  loadInfo().catch((e) => report(`Could not load: ${e.message}`, true));
  setInterval(() => loadDraws().catch(() => {}), 10_000);
});
