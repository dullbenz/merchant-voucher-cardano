// Steel Draw reviewer page: GET requests to its own server only. Chain data is
// shown as text, never as HTML. Builds, signs and submits nothing.
"use strict";

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

const LABEL = { confirmed: "confirmed on chain", pending: "pending: not on chain", mismatch: "MISMATCH: not as recorded", error: "unknown: provider did not answer" };
const explorer = (hash) => /^[0-9a-f]{64}$/.test(hash) ? `https://preprod.cardanoscan.io/transaction/${hash}` : null;

async function load() {
  const net = document.getElementById("network");
  let state;
  try {
    const res = await fetch("/api/review");
    state = await res.json();
  } catch {
    net.textContent = "Disconnected: the local server did not answer";
    net.className = "network bad";
    return;
  }
  if (!state.connected) {
    net.textContent = `Disconnected · ${state.reason}`;
    net.className = "network bad";
    document.getElementById("identity").replaceChildren(el("li", {}, "Not checked: no provider."));
    document.getElementById("note").textContent = "Nothing is evaluated without a verified Preprod provider.";
    document.getElementById("deployment").replaceChildren(el("p", { class: "small" }, "Not shown."));
    document.getElementById("fixtures").replaceChildren(el("p", { class: "small" }, "Not shown."));
    return;
  }
  net.textContent = state.identityOk ? "Preprod · identity verified" : "Not verified Preprod: nothing is evaluated";
  net.className = `network ${state.identityOk ? "ok" : "bad"}`;
  document.getElementById("identity").replaceChildren(
    ...state.identity.map((c) => el("li", { class: c.ok ? "ok" : "bad" }, `${c.ok ? "PASS" : "FAIL"} · ${c.name}`)));
  document.getElementById("note").textContent = `${state.note}. Checked ${new Date(state.checkedAt).toLocaleString()}.`;

  const r = state.record;
  if (!r) {
    document.getElementById("deployment").replaceChildren(el("p", { class: "small" }, "No demo record: no deployment or transaction is claimed."));
    document.getElementById("fixtures").replaceChildren(el("p", { class: "small" }, "Pending: the demo has not been recorded on Preprod."));
    return;
  }
  document.getElementById("deployment").replaceChildren(el("dl", {},
    el("dt", {}, "Source commit"), el("dd", {}, r.sourceSha),
    el("dt", {}, "lotbill_demo policy (= spend script hash)"), el("dd", {}, r.policy),
    el("dt", {}, "Script address"), el("dd", {}, r.scriptAddress),
    el("dt", {}, "demo_gate policy"), el("dd", {}, r.gate),
    el("dt", {}, "ContractsLibrary Settings"), el("dd", {}, `${r.settings.policy} · ${r.settings.name}`)));
  document.getElementById("fixtures").replaceChildren(...r.fixtures.map((f) =>
    el("div", { class: "fixture" },
      el("h3", {}, f.title),
      el("table", {},
        el("thead", {}, el("tr", {}, el("th", {}, "Step"), el("th", {}, "Status"), el("th", {}, "Transaction"))),
        el("tbody", {}, ...f.steps.map((s) => {
          const link = explorer(s.hash);
          return el("tr", { class: s.status },
            el("td", {}, s.what),
            el("td", {}, `${LABEL[s.status] ?? s.status} · ${s.detail}`),
            el("td", {}, link ? el("a", { href: link, rel: "noopener noreferrer", target: "_blank" }, `${s.hash.slice(0, 12)}…`) : "—"));
        }), ...(f.pending ?? []).map((what) => el("tr", { class: "pending" },
          el("td", {}, what), el("td", {}, "not yet on chain · no transaction claimed"), el("td", {}, "—"))))))));
  if (r.recordNote) document.getElementById("deployment").append(el("p", { class: "small" }, r.recordNote));
}

document.getElementById("refresh").addEventListener("click", load);
load();
