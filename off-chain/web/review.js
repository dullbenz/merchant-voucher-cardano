// Only the immutable roster is pinned here. No result is inferred from a recorded amount.
"use strict";
const byId = (id) => document.getElementById(id);
const groups = { all: "All", setup: "Setup", refund: "Refund", settle: "Settlement", issues: "Issues" };
const identity = [
  "network magic 1 and Preprod system start",
  "pinned block 5500000",
  "protocol 11, 16,384-byte transactions, 4,310 per byte",
];
const roster = "ecd2c77c87d367fd10c4a653c7356d149674c54a672dd2940a2222e2cdf1fbde";
const outcomes = [
  {
    key: "claim",
    name: "Payout",
    amount: "23",
    actor: "Participant B",
    note: "3 tADA seed + 20 tADA in ticket sales",
    height: 5523259,
    time: 1797141434,
    hash: "f6b3d48fd64420f2c1687114570a5330a6c1d3651b20dd598d0e5d10ce10d7ac",
    address:
      "addr_test1qq7l5nxh0vveemzsyc4trjyrjmmfxmm34ntrmv7q2zrw02e2jk3z75vagg47l87a8wu406unnexrzevz74z2s0mq6q6s5857tk",
  },
  {
    key: "timeout-refund",
    name: "Refund",
    amount: "5",
    actor: "Participant A",
    note: "Ticket price returned after the deadline",
    height: 5522874,
    time: 1797132416,
    hash: "4fc48365830082fd9e7685c93e20335c0bdc8cd043bf8e232081646b8c3f69a3",
    address:
      "addr_test1qzrw9sm265j26s8ex6s4yenrpvmdgze0wu38976vx7j0dvd77y8j6t3ksgzzrklfavur2pur5pxr69hykssmshasp5cs2p42xr",
  },
];
const statusText = {
  confirmed: "Matched",
  pending: "Not found",
  mismatch: "Mismatch",
  error: "Unavailable",
  old: "Previous check",
  loading: "Checking",
  unknown: "Unchecked",
};
const labels = {
  distribute: "Fund test participants",
  "settings-launch": "Launch Settings",
  "fixture-seeds": "Create two draw seeds",
  reference: "Publish reference script",
  "timeout-create": "Create refund draw",
  "timeout-buy-1-A": "Buy one ticket · A",
  "settings-pause": "Pause new draws",
  "timeout-refund": "Refund participant A",
  "timeout-close": "Close ticket node",
  "timeout-reclaim": "Reclaim reserve",
  "settings-unpause": "Resume new draws",
  "settle-create": "Create settlement draw",
  "settle-buy-1-A": "Buy two tickets · A",
  "settle-buy-2-B": "Buy one ticket · B",
  "settle-buy-3-B": "Buy another ticket · B",
  start: "Start proof verification",
  "rival-start-A": "Start alternate proof · A",
  "rival-start-B": "Start alternate proof · B",
  settle: "Settle the draw",
  sweep: "Transfer proceeds to prize",
  claim: "Pay participant B",
  reclaim: "Reclaim pot reserve",
  "discard-after-settle": "Discard alternate proof",
  "discard-after-reclaim": "Discard remaining proof",
  "burn-losing-1-A": "Retire losing receipt · A",
  "burn-losing-2-B": "Retire losing receipt · B",
};
let snapshot,
  mode = "loading",
  filter = "all",
  timer;
const rows = () => snapshot?.rows || [];
function el(tag, cls, ...children) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...children);
  return node;
}
function link(hash, text) {
  const a = el("a", "explorer", text, el("span", "", " ↗"));
  a.lastChild.setAttribute("aria-hidden", "true");
  a.href = "https://preprod.cardanoscan.io/transaction/" + hash;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}
function field(label, value) {
  const button = el("button", "copy", "Copy");
  button.type = "button";
  button.setAttribute("aria-label", "Copy " + label);
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(value);
      button.textContent = "Copied";
      byId("message").textContent = label + " copied";
    } catch {
      button.textContent = "Select text";
      byId("message").textContent = "Select and copy the text manually.";
    }
    setTimeout(() => {
      button.textContent = "Copy";
    }, 2400);
  };
  return el("div", "field", el("b", "", label), el("code", "", value), button);
}
const clock = (ms) => new Date(ms).toISOString().slice(11, 19) + " UTC";
const block = (r) => "Block " + r.blockHeight.toLocaleString("en-US") + " · " + clock(r.blockTime * 1000);
const status = (r) =>
  mode === "fresh" ? r.status : mode === "loading" ? "loading" : snapshot ? "old" : "unknown";
const badge = (s) => el("span", "badge " + s, statusText[s]);
function card(o) {
  const row = rows().find((r) => r.label === o.key);
  const s = status(row);
  const top = el("div", "row", el("h2", "", o.name), badge(s));
  const amount = el("p", "amount", o.amount, el("span", "", " tADA"), el("small", "", o.actor));
  const meta = el(
    "p",
    "meta",
    s === "confirmed" ? block(row) : "Recorded amount · " + statusText[s].toLowerCase(),
  );
  const details = el(
    "details",
    "detail",
    el("summary", "", "Output details"),
    el("p", "", "Expected payment of " + o.amount + ",000,000 lovelace to " + o.actor + "."),
    field("Recipient", o.address),
    field("Transaction hash", o.hash),
  );
  if (o.key === "claim") {
    details.append(
      el(
        "p",
        "",
        "Ticket 4 is chain index 3, counting from zero. The claim spent output #1 of B’s second purchase and paid B at output #1 of the claim. ",
      ),
      link("4e6cba5ba83ad57851f3bc6a0931d40c552bdba62e4ade5ecae82a4e6ed4c057", "Inspect the receipt"),
    );
  } else
    details.append(
      el(
        "p",
        "",
        "The buyer’s refund excludes the creator’s two 11 tADA reserves. Those returned in separate transactions.",
      ),
    );
  const explorer = link(o.hash, "Verify " + o.name.toLowerCase());
  explorer.classList.add("primary");
  const panel = el("article", "panel", top, amount, el("p", "note", o.note), meta, explorer, details);
  panel.id = o.key;
  return panel;
}
function rowItem(r) {
  const name =
    labels[r.label] ||
    (r.label.startsWith("settle-merge-")
      ? "Merge node " + r.label.slice(-1)
      : r.label.startsWith("prime-")
        ? "Check prime · " + r.label.slice(6)
        : "Check exponent · " + r.label.slice(4));
  const state = status(r);
  const summary = el(
    "summary",
    "",
    el("span", "stepName", el("span", "group", groups[r.group]), name),
    badge(state),
    el("span", "meta", state === "confirmed" ? block(r) : ""),
  );
  const detail =
    state === "confirmed"
      ? r.what
      : state === "mismatch"
        ? r.detail.includes("scripts")
          ? "The scripts did not succeed."
          : "A recorded output could not be matched."
        : state === "pending"
          ? "This transaction has not been found on Preprod."
          : state === "error"
            ? "Live checks unavailable for this transaction."
            : "This row has no current check.";
  const details = el("details", "", summary, el("p", "", detail), field("Transaction hash", r.hash));
  details.id = "row-" + r.label;
  const a = link(r.hash, r.hash.slice(0, 7) + "…" + r.hash.slice(-5));
  a.setAttribute("aria-label", "Inspect " + name + " on Cardanoscan");
  return el("div", "record", details, a);
}
function renderRows() {
  const all = rows();
  const visible = all.filter(
    (r) => filter === "all" || (filter === "issues" ? r.status !== "confirmed" : r.group === filter),
  );
  for (const button of byId("filters").children) {
    const key = button.value;
    const n =
      key === "all"
        ? all.length
        : key === "issues"
          ? all.filter((r) => r.status !== "confirmed").length
          : all.filter((r) => r.group === key).length;
    button.textContent = groups[key] + (snapshot ? " " + n : "");
    button.setAttribute("aria-pressed", String(filter === key));
    button.disabled = !snapshot;
  }
  byId("summary").textContent = !snapshot
    ? mode === "loading"
      ? "Waiting for the record…"
      : "No verified record to display."
    : !visible.length
      ? "No issues in this check."
      : (mode === "fresh" ? "" : "Previous check · ") + visible.length + " transactions · Times in UTC";
  byId("steps").replaceChildren(...visible.map(rowItem));
}
function render() {
  // Expiry can happen during keyboard inspection. Keep the same disclosure and control in focus.
  const focused = document.activeElement;
  const container = focused.closest("#cards, #steps, #deployment");
  const focusIndex = container ? [...container.querySelectorAll("a,button,summary")].indexOf(focused) : -1;
  const open = [...document.querySelectorAll("#cards details[open],#steps details[open]")].map(
    (d) => d.id || d.parentNode.id,
  );
  const issues = rows().filter((r) => r.status !== "confirmed").length;
  const message = {
    loading: "Checking historical transactions…",
    unavailable: "Live checks unavailable · Try again",
    identity: "Preprod could not be verified",
    invalid: "Does not match the historical record",
    stale: "Check expired · Refresh to verify",
    fresh: issues
      ? 48 - issues + " of 48 matched · " + issues + (issues === 1 ? " needs review" : " need review")
      : "48 distinct transactions confirmed · 48 recorded outputs matched",
  };
  byId("health").className =
    "health " + (mode === "fresh" && !issues ? "ok" : mode === "loading" ? "" : "warning");
  byId("result").textContent = message[mode];
  byId("checked").textContent = snapshot
    ? (mode === "fresh" ? "Checked " : "Last check ") +
      new Date(snapshot.time).toISOString().slice(0, 10) +
      " · " +
      clock(snapshot.time)
    : "No current check";
  byId("cards").replaceChildren(...outcomes.map(card));
  byId("deployment").replaceChildren(
    ...(snapshot
      ? [
          field("Policy", snapshot.record.policy),
          field("Gate", snapshot.record.gate),
          field("Script address", snapshot.record.scriptAddress),
          field("Settings policy", snapshot.record.settings.policy),
        ]
      : []),
  );
  renderRows();
  for (const id of open) {
    const node = byId(id);
    if (node) (node.matches("details") ? node : node.querySelector("details")).open = true;
  }
  if (focusIndex >= 0)
    container.querySelectorAll("a,button,summary")[focusIndex]?.focus({ preventScroll: true });
}
function requireRecord(ok) {
  if (!ok) throw Error("record");
}
async function validate(data) {
  const { record, checkedAt } = data;
  requireRecord(Number.isSafeInteger(checkedAt) && checkedAt > 0 && checkedAt <= Date.now());
  const { sourceSha, policy, gate, scriptAddress, settings, fixtures } = record;
  const projection = [
    sourceSha,
    policy,
    gate,
    scriptAddress,
    settings.policy,
    settings.name,
    fixtures.map((f) => [f.name, f.steps.map((s) => [s.label, s.hash, s.what])]),
  ];
  const bytes = new TextEncoder().encode(JSON.stringify(projection));
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");
  requireRecord(digest === roster && fixtures.every((f) => Array.isArray(f.pending) && !f.pending.length));
  const rows = fixtures.flatMap((f) => f.steps.map((s) => ({ ...s, group: f.name })));
  requireRecord(rows.length === 48 && new Set(rows.map((r) => r.hash)).size === 48);
  for (const r of rows) {
    requireRecord(
      ["confirmed", "mismatch", "error", "pending"].includes(r.status) && typeof r.detail === "string",
    );
    if (r.status === "confirmed")
      requireRecord(
        Number.isSafeInteger(r.blockHeight) &&
          r.blockHeight > 0 &&
          Number.isSafeInteger(r.blockTime) &&
          r.blockTime > 0 &&
          r.blockTime * 1000 <= checkedAt,
      );
  }
  for (const o of outcomes) {
    const r = rows.find((r) => r.label === o.key);
    requireRecord(
      r.hash === o.hash &&
        (r.status !== "confirmed" || (r.blockHeight === o.height && r.blockTime === o.time)),
    );
  }
  return { rows, record, time: checkedAt };
}
function expire() {
  if (mode === "fresh" && (Date.now() - snapshot.time >= 120000 || snapshot.time > Date.now())) {
    mode = "stale";
    render();
  }
}
async function refresh() {
  const button = byId("refresh");
  if (button.getAttribute("aria-disabled") === "true") return;
  clearTimeout(timer);
  button.setAttribute("aria-disabled", "true");
  mode = "loading";
  render();
  try {
    const response = await fetch("/api/review", {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(50000),
    });
    if (!response.ok) throw Error("unavailable");
    const data = await response.json();
    if (data.connected === false) throw Error("unavailable");
    if (
      data.connected !== true ||
      data.identityOk !== true ||
      !Array.isArray(data.identity) ||
      data.identity.length !== 3 ||
      !identity.every((name, i) => data.identity[i]?.ok === true && data.identity[i].name === name)
    )
      throw Error("identity");
    try {
      snapshot = await validate(data);
    } catch {
      throw Error("record");
    }
    mode = Date.now() - snapshot.time >= 120000 ? "stale" : "fresh";
    if (mode === "fresh") timer = setTimeout(expire, Math.max(1, 120001 + snapshot.time - Date.now()));
  } catch (e) {
    mode =
      e.message === "identity"
        ? "identity"
        : e.message === "record" || e instanceof SyntaxError
          ? "invalid"
          : "unavailable";
  } finally {
    button.removeAttribute("aria-disabled");
    render();
  }
}
for (const key of Object.keys(groups)) {
  const button = el("button", "");
  button.type = "button";
  button.value = key;
  button.onclick = () => {
    filter = key;
    renderRows();
  };
  byId("filters").append(button);
}
byId("how").onclick = () => {
  byId("method").open = true;
};
document.addEventListener("visibilitychange", expire);
window.addEventListener("pageshow", expire);
byId("refresh").onclick = refresh;
refresh();
