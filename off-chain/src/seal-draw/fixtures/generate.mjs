// TEST-ONLY generator for the SealDraw API v1 fixtures in v1/.
//
//   node src/seal-draw/fixtures/generate.mjs        (from off-chain/)
//
// Deterministic: no clock, no randomness, no network. The fixture test
// regenerates in memory and fails if v1/ differs, so edit this file, not the
// JSON. Every hex value is a repeated synthetic pattern; nothing here is a
// real key, address, transaction or chain record.
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { FIXTURE_DIR, isoToSlot, slotToIso, posixToIso, isoToPosix } from "./index.mjs";

// ---------------------------------------------------------------- helpers

/** Repeat a hex pattern to `bytes` bytes; a nonzero `n` replaces the last 2 bytes. */
function hx(pat, bytes, n = 0) {
  let s = pat.repeat(Math.ceil((bytes * 2) / pat.length)).slice(0, bytes * 2);
  if (n) s = s.slice(0, -4) + n.toString(16).padStart(4, "0");
  return s;
}
const tx = (n) => hx("7e57", 32, n); // transaction ids ("test")
const blk = (n) => hx("b10c", 32, n); // block hashes
const ref = (txHash, i) => `${txHash}#${i}`;
const ada = (n) => String(Math.round(n * 1_000_000));
const at = (iso) => ({ slot: isoToSlot(iso), at: iso });
const plus = (iso, seconds) => posixToIso(isoToPosix(iso) + seconds);
const slot = (iso) => isoToSlot(iso);

const NOTE = "TEST-ONLY synthetic SealDraw API v1 fixture. Not chain evidence. Never served by a production build.";
const DEPLOYMENT_ID = "dep_test_sd_v1_0001";
const MANIFEST_DIGEST = hx("3a41", 32, 1);
const MANIFEST_DIGEST_NEW = hx("3a41", 32, 2);
const PINNED_BLOCK = { height: 5500000, hash: hx("b10c", 32, 0x5500) };

const KEY = {
  creator: hx("c4ea", 28, 1),
  buyer: hx("b0b0", 28, 2),
  holder: hx("b0b0", 28, 3),
  filler: hx("f111", 28, 4),
  other: hx("0add", 28, 5),
};
const STAKE = hx("57a4", 28, 1);
const walletAddr = (key) => `00${key}${STAKE}`; // base address, test network tag
const SCRIPT = { draw: hx("5c41", 28, 1), order: hx("5c41", 28, 2), factory: hx("5c41", 28, 3) };
const scriptAddr = (h) => `70${h}`; // enterprise script address, test network tag
const DRAW_POLICY = SCRIPT.draw;
const FACTORY_UNIT = `${hx("fac7", 28, 1)}666163746f7279`; // "factory"
const potUnit = (tag) => `${DRAW_POLICY}706f74${tag}`; // "pot" + draw tag
const rootUnit = (tag) => `${DRAW_POLICY}726f6f74${tag}`; // "root" + draw tag
const receiptUnit = (tag, n) => `${DRAW_POLICY}72637074${tag}${n.toString(16).padStart(4, "0")}`; // "rcpt"
const REF_SCRIPT = { draw: ref(tx(0x0d01), 0), order: ref(tx(0x0d01), 1), factory: ref(tx(0x0d01), 2) };

// Pilot preset (handoff "New pilot deployment"); amounts in lovelace strings.
const PRESET = {
  id: "pilot-v1",
  version: 1,
  priceLovelace: ada(5),
  receiptLovelace: ada(3),
  capacity: 8,
  ticketsPerOrder: 1,
  orderLockLovelace: ada(8),
  creatorSeedLovelace: ada(3),
  potReserveLovelace: ada(8),
  rootReserveLovelace: ada(3),
  creatorLockLovelace: ada(14),
  verifierDepositLovelace: ada(12),
  prizeAtCapacityLovelace: ada(43),
  serviceFeeLovelace: "0",
  userActionFeeCeilingLovelace: ada(2),
  serviceContributionFeeCeilingLovelace: ada(1.5),
  saleSlots: "900",
  sealSlots: "180",
  refundAfterCloseSlots: "7200",
  closeAlignmentSlots: "60",
  quoteTtlSlots: "180",
  minSigningHeadroomSlots: "60",
  vdfIterations: 1024,
  roots: 1,
  confirmationDepth: 3,
};

/** Draw schedule from the create transaction's lower bound (ISO). C is aligned up to a whole minute. */
function schedule(lowerIso) {
  const p = isoToPosix(lowerIso) + 900;
  const c = Math.ceil(p / 60) * 60;
  const C = posixToIso(c);
  return {
    createLowerBound: at(lowerIso),
    close: at(C),
    sealEnd: at(posixToIso(c + 180)),
    refundAt: at(posixToIso(c + 7200)),
  };
}

const DRAWS = {
  "7c2b": { id: "dr_test_7c2b", tag: "7c2b", sched: schedule("2026-12-13T12:59:47Z"), createTx: tx(0x7c2b) },
  "613f": { id: "dr_test_613f", tag: "613f", sched: schedule("2026-12-13T10:44:30Z"), createTx: tx(0x613f) },
  "a51e": { id: "dr_test_a51e", tag: "a51e", sched: schedule("2026-12-13T06:02:15Z"), createTx: tx(0xa51e) },
  "0e00": { id: "dr_test_0e00", tag: "0e00", sched: schedule("2026-12-13T08:30:10Z"), createTx: tx(0x0e00) },
};
const potRef = (d, n = 0) => ref(tx(parseInt(d.tag, 16) ^ (0x1000 + n)), 1);
const rootRef = (d, n = 0) => ref(tx(parseInt(d.tag, 16) ^ (0x2000 + n)), 2);
const prize = (issued) => ada(3 + 5 * issued);

let blockN = 0x1000;
function tip(iso, ageSeconds = 12) {
  blockN += 1;
  return { slot: slot(plus(iso, -ageSeconds)), hash: blk(blockN), observedAt: iso };
}

// ---------------------------------------------------------------- fixture registry

const out = {};
let reqN = 0;
/**
 * Register a fixture. `body` gets apiVersion/requestId (and deploymentId)
 * prepended on success; error bodies are the exact envelope.
 */
function fx(name, { method, route, path, status, requestHeaders, request, responseHeaders, body, remark, deployment = true }) {
  if (out[name]) throw new Error(`duplicate fixture ${name}`);
  reqN += 1;
  const requestId = `req_test_${String(reqN).padStart(4, "0")}`;
  let b;
  if (status >= 400) {
    b = { code: body.code, message: body.message, requestId, retryable: body.retryable, recovery: body.recovery };
    if (body.latestRef !== undefined) b.latestRef = body.latestRef;
    if (body.txHash !== undefined) b.txHash = body.txHash;
  } else {
    b = { apiVersion: "v1", requestId, ...(deployment ? { deploymentId: DEPLOYMENT_ID } : {}), ...body };
  }
  const f = { testOnly: true, note: NOTE, name, method, route, path, status };
  if (remark) f.remark = remark;
  if (requestHeaders) f.requestHeaders = requestHeaders;
  if (request !== undefined) f.request = request;
  if (responseHeaders) f.responseHeaders = responseHeaders;
  f.body = b;
  out[name] = f;
  return f;
}
const JSONH = { "Content-Type": "application/json" };
const mut = (extra = {}) => ({ "Content-Type": "application/json", "X-CSRF-Token": "csrf_test_0001", ...extra });
const NOSTORE = { "Cache-Control": "no-store" };

// ---------------------------------------------------------------- GET /context

const identity = { ok: true, magic: 1, systemStart: "2022-06-01T00:00:00Z", pinnedBlock: PINNED_BLOCK };
const ALL_ACTIONS = ["create", "order", "fill", "cancel", "contribute", "claim", "refund", "close", "reclaim", "burnLosing"];
const deployment = {
  id: DEPLOYMENT_ID,
  manifestDigest: MANIFEST_DIGEST,
  capabilities: { intents: ALL_ACTIONS, jobs: ["advance"], managedAdvance: true, serviceContribution: true, newAdmissions: true },
  preset: PRESET,
  remainingCreates: 5,
  admissionsEnd: at("2026-12-19T09:00:00Z"),
};
const ctx = (name, iso, dep, service, remark) =>
  fx(name, {
    method: "GET", route: "/api/v1/context", path: "/api/v1/context", status: 200, remark,
    deployment: dep !== null,
    responseHeaders: { ...JSONH, "Set-Cookie": "sd_session=sess_test_0001; Path=/; Secure; HttpOnly; SameSite=Strict" },
    body: { identity, tip: tip(iso), deployment: dep, service },
  });
ctx("context.200.no-manifest", "2026-12-13T13:05:00Z", null, { fresh: true, writeMode: "disabled", workerStatus: "stopped" },
  "No release manifest: browse/setup status only; every write control stays disabled.");
ctx("context.200.manifest", "2026-12-13T13:05:00Z", deployment, { fresh: true, writeMode: "open", workerStatus: "running" });
ctx("context.200.drain-worker-paused", "2026-12-13T13:24:00Z", deployment, { fresh: true, writeMode: "drain", workerStatus: "paused" },
  "Release drains: no new admissions/orders; exits stay open; managed settlement paused.");
fx("context.200.stale-tip", {
  method: "GET", route: "/api/v1/context", path: "/api/v1/context", status: 200,
  remark: "Provider reachable but tip is old: render the last-checked state; balance/build/sign/submit controls disabled.",
  body: { identity, tip: { slot: slot("2026-12-13T12:41:20Z"), hash: blk(0x0fff), observedAt: "2026-12-13T13:05:00Z" }, deployment, service: { fresh: false, writeMode: "readOnly", workerStatus: "unknown" } },
});
fx("context.503.provider-unavailable", {
  method: "GET", route: "/api/v1/context", path: "/api/v1/context", status: 503,
  responseHeaders: { ...JSONH, "Retry-After": "30" },
  body: { code: "provider_unavailable", message: "The Preprod chain provider is not responding. Last checked 13:05:00 UTC.", retryable: true, recovery: "retryLater" },
});
fx("context.503.chain-untrusted", {
  method: "GET", route: "/api/v1/context", path: "/api/v1/context", status: 503,
  body: { code: "chain_untrusted", message: "The provider's chain does not match the pinned Preprod identity (magic, system start or pinned block).", retryable: false, recovery: "retryLater" },
});

// ---------------------------------------------------------------- POST /wallet/check

const BUYER_ADDR = walletAddr(KEY.buyer);
const wUtxo = (n, key = KEY.buyer) => ({ ref: ref(tx(0xa000 + n), 0), addressHex: walletAddr(key), valueDigest: hx("da7a", 32, n) });
const walletCheck = (name, request, status, body, remark) =>
  fx(name, {
    method: "POST", route: "/api/v1/wallet/check", path: "/api/v1/wallet/check", status, remark,
    requestHeaders: mut(), request, responseHeaders: { ...JSONH, ...NOSTORE }, body,
  });
const wcReq = (utxos, collateralRefs = [], extra = {}) => ({ networkId: 0, magic: 1, changeHex: BUYER_ADDR, receiveHex: BUYER_ADDR, utxos, collateralRefs, ...extra });
const avail = (total, spendable, collateral) => ({ totalLovelace: ada(total), spendableLovelace: ada(spendable), collateralLovelace: ada(collateral) });

walletCheck("wallet-check.200.awaiting-funding", wcReq([]), 200, {
  bindingId: null, expiresAt: null, networkState: "awaitingFunding", matchedRefs: [],
  verifiedAvailable: avail(0, 0, 0), complete: true, collateralState: "missing", tip: tip("2026-12-13T12:50:00Z"),
}, "Empty wallet: Preprod unverified, awaiting funding. No binding is issued.");
walletCheck("wallet-check.200.cip30-only-empty", { networkId: 0, changeHex: BUYER_ADDR, receiveHex: BUYER_ADDR, utxos: [], collateralRefs: [] }, 200, {
  bindingId: null, expiresAt: null, networkState: "awaitingFunding", matchedRefs: [],
  verifiedAvailable: avail(0, 0, 0), complete: true, collateralState: "missing", tip: tip("2026-12-13T12:50:00Z"),
}, "CIP-30 only (no magic) and empty: 'Preprod unverified · awaiting funding'.");
walletCheck("wallet-check.200.unverified-mismatch", wcReq([wUtxo(1), wUtxo(2)]), 200, {
  bindingId: null, expiresAt: null, networkState: "unverified", matchedRefs: [],
  verifiedAvailable: avail(0, 0, 0), complete: true, collateralState: "unverified", tip: tip("2026-12-13T12:51:00Z"),
}, "Declared UTxOs are not unspent at those addresses with those values on Preprod. No binding.");
walletCheck("wallet-check.200.verified-with-collateral", wcReq([wUtxo(1), wUtxo(2), wUtxo(3)], [wUtxo(3).ref]), 200, {
  bindingId: "bind_test_0001", expiresAt: "2026-12-13T13:20:00Z", networkState: "verified",
  matchedRefs: [wUtxo(1).ref, wUtxo(2).ref, wUtxo(3).ref],
  verifiedAvailable: avail(45, 40, 5), complete: true, collateralState: "ready", tip: tip("2026-12-13T13:00:00Z"),
});
walletCheck("wallet-check.200.verified-without-collateral", wcReq([wUtxo(4)]), 200, {
  bindingId: "bind_test_0002", expiresAt: "2026-12-13T13:20:00Z", networkState: "verified",
  matchedRefs: [wUtxo(4).ref], verifiedAvailable: avail(100, 100, 0), complete: true, collateralState: "missing",
  tip: tip("2026-12-13T13:00:00Z"),
}, "One-output funded wallet: orders are possible; script actions need Lace collateral first.");
walletCheck("wallet-check.200.verified-partial-page", wcReq([wUtxo(1), wUtxo(2)], [], { cursor: "cur_test_utxo_p2" }), 200, {
  bindingId: "bind_test_0003", expiresAt: "2026-12-13T13:20:00Z", networkState: "verified",
  matchedRefs: [wUtxo(1).ref, wUtxo(2).ref], verifiedAvailable: avail(40, 40, 0), complete: false, collateralState: "missing",
  tip: tip("2026-12-13T13:00:00Z"),
}, "Paged wallet: complete=false, label the total 'Verified available'.");
walletCheck("wallet-check.412.wrong-network", { networkId: 1, changeHex: "01" + KEY.buyer + STAKE, receiveHex: "01" + KEY.buyer + STAKE, utxos: [], collateralRefs: [] }, 412, {
  code: "wrong_network", message: "Open Lace → user menu → Network → Testnet → Preprod, then choose Check again.", retryable: false, recovery: "switchNetwork",
}, "networkId 1 is rejected before any lookup; no spend or funding instruction is given.");
walletCheck("wallet-check.412.wrong-magic", wcReq([], [], { magic: 2 }), 412, {
  code: "wrong_network", message: "Lace reports a testnet other than Preprod (magic 2). Open Lace → user menu → Network → Testnet → Preprod, then choose Check again.", retryable: false, recovery: "switchNetwork",
});

// ---------------------------------------------------------------- draws

const D = DRAWS["7c2b"];
const S = D.sched;
const act = (action, via, actor, fromIso, untilIso, primary) => ({
  action, via, actor,
  eligibleFromSlot: fromIso ? slot(fromIso) : null,
  eligibleUntilSlot: untilIso ? slot(untilIso) : null,
  primary,
});
const terms = (d) => ({
  presetId: PRESET.id,
  priceLovelace: PRESET.priceLovelace,
  receiptLovelace: PRESET.receiptLovelace,
  capacity: PRESET.capacity,
  creatorSeedLovelace: PRESET.creatorSeedLovelace,
  potReserveLovelace: PRESET.potReserveLovelace,
  rootReserveLovelace: PRESET.rootReserveLovelace,
  verifierDepositLovelace: PRESET.verifierDepositLovelace,
  vdfIterations: PRESET.vdfIterations,
  receiptNumbering: "1-based, assigned in fill order",
  creatorKeyHash: KEY.creator,
  policyId: DRAW_POLICY,
  createTxHash: d.createTx,
  schedule: d.sched,
});
const noVerification = (phase = "notStarted") => ({
  checkpointPhase: phase, iterationsVerified: 0, iterationsTotal: 1024, frozenRootRef: null, lastCheckpoint: null, workerStatus: "running",
});
const contrib = (n, quoteIso, untilIso, inclIso, depth) => ({
  txHash: tx(0xc000 + n), validFrom: slot(quoteIso), validUntil: slot(untilIso),
  inclusionSlot: slot(inclIso), depth, status: depth >= 3 ? "confirmed" : "included",
});
const C1 = contrib(1, "2026-12-13T13:15:05Z", "2026-12-13T13:18:00Z", "2026-12-13T13:15:41Z", 5);
const C2 = contrib(2, "2026-12-13T13:16:30Z", "2026-12-13T13:18:00Z", "2026-12-13T13:17:02Z", 2);

function draw(name, d, iso, f, remark) {
  const body = {
    id: d.id,
    deploymentId: DEPLOYMENT_ID,
    stateRef: f.stateRef,
    terms: terms(d),
    phase: f.phase,
    issued: f.issued,
    prizeLovelace: prize(f.issued),
    closeSlot: d.sched.close.slot,
    sealEnd: d.sched.sealEnd.slot,
    refundAt: d.sched.refundAt.slot,
    contributions: f.contributions ?? [],
    verification: f.verification ?? noVerification(),
    ...(f.winner ? { winner: f.winner } : {}),
    admissibleActions: f.actions,
    historyCursor: `cur_test_hist_${d.tag}_${name.split(".").pop()}`,
    tip: tip(iso),
  };
  return fx(`draw.200.${name}`, { method: "GET", route: "/api/v1/draws/:id", path: `/api/v1/draws/${d.id}`, status: 200, body, remark, deployment: false });
}

draw("open-0-issued", D, "2026-12-13T13:00:10Z", {
  phase: "open", issued: 0, stateRef: rootRef(D, 0),
  actions: [act("order", "intent", "anyone", S.createLowerBound.at, S.close.at, true)],
});
draw("open-5-issued", D, "2026-12-13T13:10:00Z", {
  phase: "open", issued: 5, stateRef: rootRef(D, 5),
  actions: [
    act("order", "intent", "anyone", S.createLowerBound.at, S.close.at, true),
    act("fill", "intent", "anyone", S.createLowerBound.at, S.close.at, false),
    act("cancel", "intent", "orderOwner", "2026-12-13T13:10:00Z", null, false),
  ],
});
const sealing = (n, iso, contributions) =>
  draw(`sealing-${n}-contributions`, D, iso, {
    phase: "sealing", issued: 6, stateRef: rootRef(D, 6 + n), contributions, verification: noVerification("awaitingMerge"),
    actions: [
      act("contribute", "intent", "anyone", S.close.at, S.sealEnd.at, true),
      act("cancel", "intent", "orderOwner", iso, null, false),
    ],
  }, "Contribution window [C, M): inclusive lower slot, exclusive upper slot and actual inclusion slot are separate fields.");
sealing(0, "2026-12-13T13:15:20Z", []);
sealing(1, "2026-12-13T13:16:10Z", [C1]);
sealing(2, "2026-12-13T13:17:30Z", [C1, { ...C2, depth: 1, status: "included" }]);
draw("merging", D, "2026-12-13T13:18:20Z", {
  phase: "merging", issued: 6, stateRef: rootRef(D, 8), contributions: [C1, C2], verification: noVerification("awaitingMerge"),
  actions: [act("merge", "job", "anyone", S.sealEnd.at, S.refundAt.at, true), act("cancel", "intent", "orderOwner", "2026-12-13T13:18:20Z", null, false)],
}, "At or after M anyone can merge/freeze the root.");
const verifying = {
  checkpointPhase: "progressing", iterationsVerified: 512, iterationsTotal: 1024, frozenRootRef: rootRef(D, 9),
  lastCheckpoint: { ref: ref(tx(0xe002), 0), txHash: tx(0xe002), slot: slot("2026-12-13T13:23:20Z") }, workerStatus: "running",
};
draw("verifying-checkpoint", D, "2026-12-13T13:24:00Z", {
  phase: "verifying", issued: 6, stateRef: ref(tx(0xe002), 0), contributions: [C1, C2], verification: verifying,
  actions: [act("progress", "job", "anyone", "2026-12-13T13:24:00Z", S.refundAt.at, true)],
});
draw("verifying-paused", D, "2026-12-13T13:40:00Z", {
  phase: "verifying", issued: 6, stateRef: ref(tx(0xe002), 0), contributions: [C1, C2], verification: { ...verifying, workerStatus: "paused" },
  actions: [act("progress", "job", "anyone", "2026-12-13T13:40:00Z", S.refundAt.at, true)],
}, "Settlement paused · checkpoint saved. Anyone may continue Progress → Settle before refundAt; after it the refund branch applies.");
const winner = { receiptNumber: 4, unit: receiptUnit(D.tag, 4), payoutLovelace: prize(6), claimed: false };
const settledV = {
  checkpointPhase: "settled", iterationsVerified: 1024, iterationsTotal: 1024, frozenRootRef: rootRef(D, 9),
  lastCheckpoint: { ref: ref(tx(0xe004), 0), txHash: tx(0xe004), slot: slot("2026-12-13T13:29:40Z") }, workerStatus: "running",
};
draw("settled-awaiting-sweep", D, "2026-12-13T13:30:00Z", {
  phase: "settled", issued: 6, stateRef: ref(tx(0xe004), 0), contributions: [C1, C2], verification: settledV, winner,
  actions: [act("sweep", "job", "anyone", "2026-12-13T13:30:00Z", null, true)],
});
const sweptV = { ...settledV, checkpointPhase: "swept", lastCheckpoint: { ref: ref(tx(0xe005), 0), txHash: tx(0xe005), slot: slot("2026-12-13T13:31:20Z") } };
draw("swept-awaiting-claim", D, "2026-12-13T13:31:40Z", {
  phase: "swept", issued: 6, stateRef: potRef(D, 1), contributions: [C1, C2], verification: sweptV, winner,
  actions: [
    act("claim", "intent", "holder", "2026-12-13T13:31:40Z", null, true),
    act("burnLosing", "intent", "holder", "2026-12-13T13:31:40Z", null, false),
  ],
}, "Claim has no winner expiry; only the current holder of the winning receipt can sign it.");
draw("claimed", D, "2026-12-13T13:36:00Z", {
  phase: "claimed", issued: 6, stateRef: potRef(D, 2), contributions: [C1, C2], verification: sweptV,
  winner: { ...winner, claimed: true, claimTxHash: tx(0xc1a1) },
  actions: [act("reclaim", "intent", "creator", "2026-12-13T13:36:00Z", null, true), act("burnLosing", "intent", "holder", "2026-12-13T13:36:00Z", null, false)],
});
draw("reclaimed", D, "2026-12-13T13:40:00Z", {
  phase: "reclaimed", issued: 6, stateRef: null, contributions: [C1, C2], verification: sweptV,
  winner: { ...winner, claimed: true, claimTxHash: tx(0xc1a1) },
  actions: [act("burnLosing", "intent", "holder", "2026-12-13T13:40:00Z", null, false)],
}, "Terminal. Optional losing-receipt cleanup only; no primary action.");
const T = DRAWS["613f"];
draw("timed-out-refund", T, "2026-12-13T13:05:00Z", {
  phase: "timedOut", issued: 2, stateRef: rootRef(T, 2),
  verification: { checkpointPhase: "discardable", iterationsVerified: 256, iterationsTotal: 1024, frozenRootRef: rootRef(T, 3), lastCheckpoint: { ref: ref(tx(0xe613), 0), txHash: tx(0xe613), slot: slot("2026-12-13T11:20:00Z") }, workerStatus: "stopped" },
  actions: [
    act("refund", "intent", "holder", T.sched.refundAt.at, null, true),
    act("cancel", "intent", "orderOwner", "2026-12-13T13:05:00Z", null, false),
    act("discard", "job", "anyone", T.sched.refundAt.at, null, false),
  ],
}, "Open pot at or after R takes the refund branch only. Close appears after every receipt is refunded.");
draw("timed-out-all-refunded", T, "2026-12-13T13:48:00Z", {
  phase: "timedOut", issued: 2, stateRef: rootRef(T, 4), verification: { ...noVerification("discarded"), workerStatus: "stopped" },
  actions: [act("close", "intent", "creator", T.sched.refundAt.at, null, true)],
});
draw("closed", T, "2026-12-13T13:52:00Z", {
  phase: "closed", issued: 2, stateRef: potRef(T, 0), verification: { ...noVerification("discarded"), workerStatus: "stopped" },
  actions: [act("reclaim", "intent", "creator", T.sched.refundAt.at, null, true)],
});
const Z = DRAWS["0e00"];
draw("zero-sale-before-timeout", Z, "2026-12-13T10:00:00Z", {
  phase: "noSales", issued: 0, stateRef: rootRef(Z, 0), verification: noVerification("notApplicable"),
  actions: [act("close", "intent", "creator", Z.sched.refundAt.at, null, true)],
}, "Zero sales: no winner, nothing to verify; cleanup becomes eligible at R (primary action shown disabled until then).");
draw("zero-sale-cleanup", Z, "2026-12-13T13:05:00Z", {
  phase: "timedOut", issued: 0, stateRef: rootRef(Z, 0), verification: noVerification("notApplicable"),
  actions: [act("close", "intent", "creator", Z.sched.refundAt.at, null, true)],
});

// GET /draws
const card = (d, phase, group, issued, nextKind, nextIso) => ({
  id: d.id, deploymentId: DEPLOYMENT_ID, phase, group, priceLovelace: PRESET.priceLovelace, issued, capacity: 8,
  prizeLovelace: prize(issued), closeSlot: d.sched.close.slot,
  nextEvent: nextKind ? { kind: nextKind, ...at(nextIso) } : null,
});
const A = DRAWS["a51e"];
fx("draws.200.empty", {
  method: "GET", route: "/api/v1/draws", path: "/api/v1/draws?limit=25", status: 200,
  remark: "Confirmed empty list: 'No draws yet' and Create a draw. Never invent activity.",
  body: { items: [], nextCursor: null, tip: tip("2026-12-13T12:50:00Z") },
});
fx("draws.200.mixed", {
  method: "GET", route: "/api/v1/draws", path: "/api/v1/draws?limit=3", status: 200,
  body: {
    items: [
      card(D, "open", "open", 2, "close", S.close.at),
      card(T, "timedOut", "inProgress", 2, "refundOpen", T.sched.refundAt.at),
      card(A, "claimed", "completed", 8, null, null),
    ],
    nextCursor: "cur_test_draws_p2",
    tip: tip("2026-12-13T13:05:00Z"),
  },
});
fx("draws.200.mixed-page-2", {
  method: "GET", route: "/api/v1/draws", path: "/api/v1/draws?limit=3&cursor=cur_test_draws_p2", status: 200,
  body: { items: [card(Z, "timedOut", "inProgress", 0, "cleanupOpen", Z.sched.refundAt.at)], nextCursor: null, tip: tip("2026-12-13T13:05:00Z") },
});
fx("draws.200.filter-in-progress", {
  method: "GET", route: "/api/v1/draws", path: "/api/v1/draws?phase=inProgress&limit=25", status: 200,
  body: {
    items: [card(D, "verifying", "inProgress", 6, "refundAt", S.refundAt.at), card(T, "timedOut", "inProgress", 2, "refundOpen", T.sched.refundAt.at)],
    nextCursor: null, tip: tip("2026-12-13T13:24:00Z"),
  },
});

// ---------------------------------------------------------------- POST /wallet/positions

const positions = (name, iso, parts, remark) =>
  fx(`positions.200.${name}`, {
    method: "POST", route: "/api/v1/wallet/positions", path: "/api/v1/wallet/positions", status: 200, remark,
    requestHeaders: mut(), request: { bindingId: "bind_test_0001" }, responseHeaders: { ...JSONH, ...NOSTORE },
    body: { orders: [], receipts: [], creatorDraws: [], past: [], nextCursor: null, ...parts, asOf: iso },
  });
const ORDER_REF = ref(tx(0x0dd1), 0);
const ORDER2_REF = ref(tx(0x0dd2), 0);
const pastItem = (action, d, txHash, amountLovelace, direction, inclIso, depth) => ({
  action, drawId: d.id, txHash, amountLovelace, direction, inclusionSlot: slot(inclIso), depth, at: inclIso,
});
positions("empty", "2026-12-13T13:00:00Z", {}, "No holdings at the supplied addresses. Never invent activity.");
positions("awaiting-fill", "2026-12-13T13:05:30Z", {
  orders: [{
    ref: ORDER_REF, drawId: D.id, status: "awaitingFill", lockedLovelace: PRESET.orderLockLovelace, qty: 1,
    createdTxHash: tx(0x0dd1), inclusionSlot: slot("2026-12-13T13:05:20Z"), depth: 1,
    admissibleActions: [act("fill", "intent", "anyone", "2026-12-13T13:05:30Z", S.close.at, false), act("cancel", "intent", "orderOwner", "2026-12-13T13:05:30Z", null, false)],
  }],
}, "'Order confirmed · awaiting fill'. Both actions open a fee review; no primary action while the service may fill.");
positions("held", "2026-12-13T13:12:00Z", {
  receipts: [{ ref: ref(tx(0xb003), 1) /* fill intent output #1 */, drawId: D.id, unit: receiptUnit(D.tag, 3), quantity: "1", receiptNumber: 3, attachedLovelace: ada(3), status: "held", drawPhase: "open", admissibleActions: [] }],
});
positions("winning", "2026-12-13T13:33:00Z", {
  receipts: [{
    ref: ref(tx(0xf004), 1), drawId: D.id, unit: receiptUnit(D.tag, 4), quantity: "1", receiptNumber: 4, attachedLovelace: ada(3),
    status: "winning", drawPhase: "swept", payoutLovelace: prize(6),
    admissibleActions: [act("claim", "intent", "holder", "2026-12-13T13:31:40Z", null, true)],
  }],
});
positions("timed-out-refund", "2026-12-13T13:33:00Z", {
  receipts: [{
    ref: ref(tx(0xf613), 1), drawId: T.id, unit: receiptUnit(T.tag, 1), quantity: "1", receiptNumber: 1, attachedLovelace: ada(3),
    status: "refundable", drawPhase: "timedOut", refundLovelace: PRESET.priceLovelace,
    admissibleActions: [act("refund", "intent", "holder", T.sched.refundAt.at, null, true)],
  }],
  orders: [{
    ref: ORDER2_REF, drawId: T.id, status: "unfilledAfterClose", lockedLovelace: PRESET.orderLockLovelace, qty: 1,
    createdTxHash: tx(0x0dd2), inclusionSlot: slot("2026-12-13T10:58:40Z"), depth: 2000,
    admissibleActions: [act("cancel", "intent", "orderOwner", "2026-12-13T13:33:00Z", null, true)],
  }],
});
positions("creator", "2026-12-13T13:36:00Z", {
  creatorDraws: [{ drawId: D.id, phase: "claimed", reclaimableLovelace: PRESET.potReserveLovelace, admissibleActions: [act("reclaim", "intent", "creator", "2026-12-13T13:36:00Z", null, true)] }],
});
positions("past", "2026-12-13T13:45:00Z", {
  past: [
    pastItem("claim", D, tx(0xc1a1), prize(6), "in", "2026-12-13T13:34:20Z", 30),
    pastItem("fill", D, tx(0xf004), ada(3), "in", "2026-12-13T13:07:40Z", 120),
    pastItem("order", D, tx(0x0dd4), ada(8), "out", "2026-12-13T13:06:00Z", 125),
  ],
  nextCursor: "cur_test_pos_p2",
}, "Historical paid receipts and actions, kept apart from current holdings.");

// ---------------------------------------------------------------- POST /intents

const IDEM = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const FEES = { create: 612409, order: 176853, fill: 798211, cancel: 391077, contribute: 455903, claim: 512664, refund: 498310, close: 402219, reclaim: 423118, burnLosing: 331876 };
const asset = (unit, quantity = "1") => ({ unit, quantity: String(quantity) });
const inp = (r, owner, addressHex, lovelace, assets = [], kind = "spend", scriptHash) => ({
  ref: r, kind, owner, addressHex, lovelace: ada(lovelace), assets, ...(scriptHash ? { scriptHash } : {}),
});
const outp = (owner, addressHex, lovelace, assets = [], datumHash) => ({ owner, addressHex, lovelace: ada(lovelace), assets, ...(datumHash ? { datumHash } : {}) });
const COLL = (key) => inp(ref(tx(0xc011), 0), "wallet", walletAddr(key), 5, [], "collateral");
const refIn = (r, scriptHash) => ({ ref: r, kind: "reference", owner: "script", addressHex: scriptAddr(SCRIPT.factory), lovelace: ada(20), assets: [], scriptHash });
const cbor = (n) => `84a7${hx("ee", 160, n)}f5f6`;
const intentIds = {};

function intent(action, { tipIso, untilIso, key, params, expectedRefs, inputs, outputs, effects, needsCollateral = true, remark, n }) {
  const fee = FEES[action];
  const lovelaceOf = (xs) => xs.reduce((s, x) => s + Number(x.lovelace), 0);
  const feeL = String(fee);
  // Change output: the remainder of wallet inputs after the explicit outputs and the fee.
  const spends = inputs.filter((i) => i.kind === "spend");
  const change = lovelaceOf(spends) - lovelaceOf(outputs) - fee;
  if (change < 0) throw new Error(`${action}: inputs do not cover outputs + fee`);
  const outs = [...outputs];
  if (change > 0) outs.push({ owner: "wallet", addressHex: walletAddr(key), lovelace: String(change), assets: [] });
  const outputsIndexed = outs.map((o, index) => ({ index, ...o }));
  const id = `int_test_${action.toLowerCase()}_${String(n).padStart(4, "0")}`;
  intentIds[action] = id;
  const from = slot(tipIso);
  const lastSlot = untilIso ? slot(untilIso) : String(Number(from) + 180);
  const until = String(Math.min(Number(lastSlot), Number(from) + 180));
  const coll = needsCollateral ? Math.ceil(fee * 1.5) : null;
  const sum = (xs, owner) => xs.filter((x) => x.owner === owner).reduce((s, x) => s + Number(x.lovelace), 0);
  const assetsOf = (xs) => xs.filter((x) => x.owner === "wallet").flatMap((x) => x.assets);
  const spentL = sum(spends, "wallet");
  const recvL = sum(outputsIndexed, "wallet");
  const net = recvL - spentL;
  const bodyHash = tx(0xb000 + n);
  const allInputs = needsCollateral ? [...inputs, COLL(key)] : inputs;
  return fx(`intents.201.${action.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, {
    method: "POST", route: "/api/v1/intents", path: "/api/v1/intents", status: 201, remark,
    requestHeaders: mut({ "Idempotency-Key": IDEM(n) }),
    request: { deploymentId: DEPLOYMENT_ID, bindingId: "bind_test_0001", action, params, expectedRefs, maxFeeLovelace: PRESET.userActionFeeCeilingLovelace },
    responseHeaders: { ...JSONH, ...NOSTORE, Location: `/api/v1/intents/${id}` },
    body: {
      id, action, bodyHash,
      unsignedTxCbor: cbor(n),
      requiredSigners: [key],
      inputs: allInputs,
      outputs: outputsIndexed,
      expectedEffects: effects,
      feeLovelace: feeL,
      totalCollateral: coll === null ? null : String(coll),
      collateralReturn: coll === null ? null : { addressHex: walletAddr(key), lovelace: String(5_000_000 - coll) },
      walletNet: {
        spentLovelace: String(spentL), receivedLovelace: String(recvL),
        netLovelace: String(Math.abs(net)), netDirection: net < 0 ? "out" : "in",
        assetsSpent: assetsOf(spends), assetsReceived: assetsOf(outputsIndexed),
      },
      validFrom: from,
      validUntil: until,
      expiresAt: slotToIso(until),
      tip: tip(tipIso, 0),
      manifestDigest: MANIFEST_DIGEST,
    },
  });
}

const FACTORY_REF = ref(tx(0xfac0), 0);
const SEED_REF = ref(tx(0x5eed), 0);
const DATUM = (n) => hx("d0d0", 32, n);
intent("create", {
  n: 1, tipIso: S.createLowerBound.at, key: KEY.creator,
  params: { presetId: PRESET.id, creatorSeedRef: SEED_REF }, expectedRefs: [FACTORY_REF, SEED_REF],
  inputs: [
    inp(FACTORY_REF, "script", scriptAddr(SCRIPT.factory), 5, [asset(FACTORY_UNIT)], "spend", SCRIPT.factory),
    inp(SEED_REF, "wallet", walletAddr(KEY.creator), 25),
    refIn(REF_SCRIPT.factory, SCRIPT.factory),
    refIn(REF_SCRIPT.draw, SCRIPT.draw),
  ],
  outputs: [
    outp("script", scriptAddr(SCRIPT.factory), 5, [asset(FACTORY_UNIT)], DATUM(1)),
    outp("script", scriptAddr(SCRIPT.draw), 11, [asset(potUnit(D.tag))], DATUM(2)),
    outp("script", scriptAddr(SCRIPT.draw), 3, [asset(rootUnit(D.tag))], DATUM(3)),
  ],
  effects: [
    { kind: "mint", unit: potUnit(D.tag), quantity: "1" },
    { kind: "mint", unit: rootUnit(D.tag), quantity: "1" },
    { kind: "createDraw", drawId: D.id, remainingCreatesAfter: 4, closeSlot: S.close.slot, sealEnd: S.sealEnd.slot, refundAt: S.refundAt.slot, schedule: S },
    { kind: "lock", lovelace: PRESET.creatorLockLovelace, purpose: "creatorSeedAndReserves" },
  ],
  remark: "C = validFrom + 900 slots aligned up to a whole minute; M = C + 180; R = C + 7200. validUntil also bounded by admissionsEnd.",
});
intent("order", {
  n: 2, tipIso: "2026-12-13T13:05:00Z", untilIso: S.close.at, key: KEY.buyer,
  params: { drawId: D.id, qty: 1 }, expectedRefs: [rootRef(D, 2)],
  inputs: [inp(ref(tx(0xa001), 0), "wallet", walletAddr(KEY.buyer), 20)],
  outputs: [outp("script", scriptAddr(SCRIPT.order), 8, [], DATUM(4))],
  effects: [{ kind: "lock", lovelace: PRESET.orderLockLovelace, purpose: "order", drawId: D.id, owner: KEY.buyer }],
  needsCollateral: false,
  remark: "No validator runs: no collateral. Issued count excludes orders.",
});
intent("fill", {
  n: 3, tipIso: "2026-12-13T13:05:50Z", untilIso: S.close.at, key: KEY.buyer,
  params: { drawId: D.id, orderRef: ORDER_REF }, expectedRefs: [ORDER_REF, rootRef(D, 2)],
  inputs: [
    inp(ORDER_REF, "script", scriptAddr(SCRIPT.order), 8, [], "spend", SCRIPT.order),
    inp(rootRef(D, 2), "script", scriptAddr(SCRIPT.draw), 13, [asset(rootUnit(D.tag))], "spend", SCRIPT.draw),
    inp(ref(tx(0xa002), 0), "wallet", walletAddr(KEY.buyer), 10),
    refIn(REF_SCRIPT.order, SCRIPT.order),
    refIn(REF_SCRIPT.draw, SCRIPT.draw),
  ],
  outputs: [
    outp("script", scriptAddr(SCRIPT.draw), 18, [asset(rootUnit(D.tag))], DATUM(5)),
    outp("wallet", walletAddr(KEY.buyer), 3, [asset(receiptUnit(D.tag, 3))]),
  ],
  effects: [
    { kind: "mint", unit: receiptUnit(D.tag, 3), quantity: "1" },
    { kind: "issue", drawId: D.id, receiptNumber: 3, holderAddressHex: walletAddr(KEY.buyer), issuedAfter: 3 },
  ],
  remark: "'Fill with my wallet': the filler pays its own network fee; the receipt destination is fixed by the order.",
});
intent("cancel", {
  n: 4, tipIso: "2026-12-13T13:20:00Z", key: KEY.buyer,
  params: { drawId: D.id, orderRef: ORDER2_REF }, expectedRefs: [ORDER2_REF],
  inputs: [inp(ORDER2_REF, "script", scriptAddr(SCRIPT.order), 8, [], "spend", SCRIPT.order), refIn(REF_SCRIPT.order, SCRIPT.order)],
  outputs: [],
  effects: [{ kind: "unlock", lovelace: PRESET.orderLockLovelace, purpose: "cancelOrder", orderRef: ORDER2_REF }],
  remark: "Cancel needs only a live order; allowed before or after close. Fee taken from the returned order value.",
});
intent("contribute", {
  n: 5, tipIso: "2026-12-13T13:16:30Z", untilIso: S.sealEnd.at, key: KEY.other,
  params: { drawId: D.id, nonceHex32: hx("0e0e", 32, 1) }, expectedRefs: [rootRef(D, 7)],
  inputs: [
    inp(rootRef(D, 7), "script", scriptAddr(SCRIPT.draw), 33, [asset(rootUnit(D.tag))], "spend", SCRIPT.draw),
    inp(ref(tx(0xa005), 0), "wallet", walletAddr(KEY.other), 6),
    refIn(REF_SCRIPT.draw, SCRIPT.draw),
  ],
  outputs: [outp("script", scriptAddr(SCRIPT.draw), 33, [asset(rootUnit(D.tag))], DATUM(6))],
  effects: [{ kind: "contribute", drawId: D.id, validFrom: slot("2026-12-13T13:16:30Z"), validUntil: S.sealEnd.slot }],
  remark: "Window clipped to M: 90 slots of headroom (>= 60).",
});
const RCPT4 = ref(tx(0xf004), 1);
intent("claim", {
  n: 6, tipIso: "2026-12-13T13:33:00Z", key: KEY.holder,
  params: { drawId: D.id, receiptRef: RCPT4, unit: receiptUnit(D.tag, 4) }, expectedRefs: [potRef(D, 1), RCPT4],
  inputs: [
    inp(potRef(D, 1), "script", scriptAddr(SCRIPT.draw), 41, [asset(potUnit(D.tag))], "spend", SCRIPT.draw),
    inp(RCPT4, "wallet", walletAddr(KEY.holder), 3, [asset(receiptUnit(D.tag, 4))]),
    inp(ref(tx(0xa006), 0), "wallet", walletAddr(KEY.holder), 5),
    refIn(REF_SCRIPT.draw, SCRIPT.draw),
  ],
  outputs: [
    outp("script", scriptAddr(SCRIPT.draw), 8, [asset(potUnit(D.tag))], DATUM(7)),
    outp("wallet", walletAddr(KEY.holder), 33),
  ],
  effects: [
    { kind: "burn", unit: receiptUnit(D.tag, 4), quantity: "1" },
    { kind: "payout", addressHex: walletAddr(KEY.holder), lovelace: prize(6), purpose: "seedPlusProceeds" },
  ],
});
const RCPT_T1 = ref(tx(0xf613), 1);
intent("refund", {
  n: 7, tipIso: "2026-12-13T13:33:00Z", key: KEY.holder,
  params: { drawId: T.id, receiptRef: RCPT_T1, unit: receiptUnit(T.tag, 1) }, expectedRefs: [rootRef(T, 2), potRef(T, 0), RCPT_T1],
  inputs: [
    inp(rootRef(T, 2), "script", scriptAddr(SCRIPT.draw), 13, [asset(rootUnit(T.tag))], "spend", SCRIPT.draw),
    inp(RCPT_T1, "wallet", walletAddr(KEY.holder), 3, [asset(receiptUnit(T.tag, 1))]),
    { ...inp(potRef(T, 0), "script", scriptAddr(SCRIPT.draw), 11, [asset(potUnit(T.tag))], "reference", SCRIPT.draw) },
    refIn(REF_SCRIPT.draw, SCRIPT.draw),
  ],
  outputs: [outp("script", scriptAddr(SCRIPT.draw), 8, [asset(rootUnit(T.tag))], DATUM(8))],
  effects: [
    { kind: "burn", unit: receiptUnit(T.tag, 1), quantity: "1" },
    { kind: "payout", addressHex: walletAddr(KEY.holder), lovelace: PRESET.priceLovelace, purpose: "refundQuantityTimesPrice" },
  ],
  remark: "Holder receives quantity x price (5 tADA) plus the receipt's attached 3 tADA, less the fee.",
});
intent("close", {
  n: 8, tipIso: "2026-12-13T13:50:00Z", key: KEY.creator,
  params: { drawId: T.id, nodeRef: rootRef(T, 4) }, expectedRefs: [rootRef(T, 4)],
  inputs: [inp(rootRef(T, 4), "script", scriptAddr(SCRIPT.draw), 3, [asset(rootUnit(T.tag))], "spend", SCRIPT.draw), refIn(REF_SCRIPT.draw, SCRIPT.draw)],
  outputs: [],
  effects: [{ kind: "burn", unit: rootUnit(T.tag), quantity: "1" }, { kind: "payout", addressHex: walletAddr(KEY.creator), lovelace: PRESET.rootReserveLovelace, purpose: "rootReserve" }],
});
intent("reclaim", {
  n: 9, tipIso: "2026-12-13T13:38:00Z", key: KEY.creator,
  params: { drawId: D.id, potRef: potRef(D, 2) }, expectedRefs: [potRef(D, 2)],
  inputs: [inp(potRef(D, 2), "script", scriptAddr(SCRIPT.draw), 8, [asset(potUnit(D.tag))], "spend", SCRIPT.draw), refIn(REF_SCRIPT.draw, SCRIPT.draw)],
  outputs: [],
  effects: [{ kind: "burn", unit: potUnit(D.tag), quantity: "1" }, { kind: "payout", addressHex: walletAddr(KEY.creator), lovelace: PRESET.potReserveLovelace, purpose: "potReserve" }],
});
const RCPT2 = ref(tx(0xf002), 1);
intent("burnLosing", {
  n: 10, tipIso: "2026-12-13T13:34:00Z", key: KEY.holder,
  params: { drawId: D.id, receiptRef: RCPT2, unit: receiptUnit(D.tag, 2) }, expectedRefs: [RCPT2, potRef(D, 1)],
  inputs: [inp(RCPT2, "wallet", walletAddr(KEY.holder), 3, [asset(receiptUnit(D.tag, 2))]), refIn(REF_SCRIPT.draw, SCRIPT.draw)],
  outputs: [],
  effects: [{ kind: "burn", unit: receiptUnit(D.tag, 2), quantity: "1" }, { kind: "payout", addressHex: walletAddr(KEY.holder), lovelace: ada(3), purpose: "receiptAda" }],
  remark: "Optional cleanup of a losing receipt; returns its attached ADA.",
});

// ---------------------------------------------------------------- POST /intents/:id/witness

const ORDER_INTENT = out["intents.201.order"].body;
const FILL_INTENT = out["intents.201.fill"].body;
const witnessReq = (b) => ({ bodyHash: b.bodyHash, witnessSetCbor: `a10081825820${hx("ab", 32, 1)}5840${hx("cd", 64, 1)}` });
const witness = (name, status, body, remark, b = ORDER_INTENT) =>
  fx(name, {
    method: "POST", route: "/api/v1/intents/:id/witness", path: `/api/v1/intents/${b.id}/witness`, status, remark,
    requestHeaders: mut({ "Idempotency-Key": IDEM(2) }), request: witnessReq(b), responseHeaders: { ...JSONH, ...NOSTORE }, body,
  });
const receipt = { id: ORDER_INTENT.id, txHash: ORDER_INTENT.bodyHash, status: "submitted", statusUrl: `/api/v1/intents/${ORDER_INTENT.id}` };
witness("witness.202.accepted", 202, receipt);
witness("witness.202.duplicate-replay", 202, receipt, "Same idempotency key and payload: the same receipt (only requestId differs).");
witness("witness.202.delivery-unknown", 202, { ...receipt, status: "deliveryUnknown" },
  "Provider timed out after a possible submit: still a trackable accepted result. Never re-sign or rebuild.");

// ---------------------------------------------------------------- GET /intents/:id and /tx/:hash

const VU = ORDER_INTENT.validUntil;
const orderEffectsVerified = ORDER_INTENT.expectedEffects.map((e) => ({ ...e, verified: true }));
function status(name, st, checkedIso, inclusion, validContract, effects, recovery, { b = ORDER_INTENT, pub = false, remark } = {}) {
  const body = { ...(pub ? {} : { id: b.id }), txHash: b.bodyHash, status: st, validUntil: b.validUntil, inclusion, validContract, effects, lastCheckedAt: checkedIso, recovery };
  return fx(name, {
    method: "GET", route: pub ? "/api/v1/tx/:hash" : "/api/v1/intents/:id", path: pub ? `/api/v1/tx/${b.bodyHash}` : `/api/v1/intents/${b.id}`,
    status: 200, remark, responseHeaders: { ...JSONH, ...NOSTORE }, body,
  });
}
const incl = (n, iso, depth) => ({ blockHash: blk(0x2000 + n), slot: slot(iso), depth });
status("intent-status.200.prepared", "prepared", "2026-12-13T13:05:01Z", null, null, [], null);
status("intent-status.200.awaiting-lace", "awaitingLace", "2026-12-13T13:05:10Z", null, null, [], null, {
  remark: "Reported after the client records that it opened Lace (client-tracked; the server cannot observe Lace).",
});
status("intent-status.200.signed", "signed", "2026-12-13T13:05:20Z", null, null, [], null, { remark: "Witness verified; signed bytes and outbox persisted; not yet handed to the provider." });
status("intent-status.200.submitted", "submitted", "2026-12-13T13:05:25Z", null, null, [], "wait");
status("intent-status.200.delivery-unknown", "deliveryUnknown", "2026-12-13T13:05:40Z", null, null, [], "checkAgain", {
  remark: "We lost contact after you signed. Checking the original transaction. A fresh signature becomes available only after reconciliation.",
});
status("intent-status.200.included-depth-1", "included", "2026-12-13T13:05:50Z", incl(1, "2026-12-13T13:05:41Z", 1), true, orderEffectsVerified, null);
status("intent-status.200.confirmed-depth-3", "confirmed", "2026-12-13T13:06:40Z", incl(1, "2026-12-13T13:05:41Z", 3), true, orderEffectsVerified, null,
  { remark: "'Confirmed' = depth >= 3 with verified effects; still reversible on rollback." });
status("intent-status.200.rejected-by-ledger", "rejected", "2026-12-13T13:05:30Z", null, null, [], "rebuild",
  { remark: "Explicit ledger rejection: nothing landed; a fresh user-confirmed build is unlocked." });
status("intent-status.200.script-failure-collateral-consumed", "scriptFailed", "2026-12-13T13:07:10Z", incl(2, "2026-12-13T13:06:21Z", 3), false,
  [{ kind: "collateralConsumed", lovelace: FILL_INTENT.totalCollateral, verified: true }], "rebuild",
  { b: FILL_INTENT, remark: "Included with valid_contract=false: collateral consumed, no fill effects." });
status("intent-status.200.expired-unseen", "expiredUnseen", "2026-12-13T13:09:00Z", null, null, [], "rebuild",
  { remark: `Tip is past validUntil (${slotToIso(VU)}), hash unseen on two synchronized sources, inputs unspent.` });
status("intent-status.200.competing-spend", "competingSpend", "2026-12-13T13:06:40Z", null, null, [], "resolveOrder",
  { b: FILL_INTENT, remark: "The order input was spent by another transaction (another filler or a cancel). Re-read order and root." });
status("tx-status.200.confirmed-public", "confirmed", "2026-12-13T13:06:40Z", incl(1, "2026-12-13T13:05:41Z", 3), true, orderEffectsVerified, null,
  { pub: true, remark: "Public tx status: no intent id." });
status("tx-status.200.unknown-hash-before-expiry", "submitted", "2026-12-13T13:05:30Z", null, null, [], "wait",
  { pub: true, remark: "A 404 from a provider before expiry, or one timeout, is not expiry." });

// ---------------------------------------------------------------- jobs

const JOB = "job_test_0001";
fx("jobs.202.advance", {
  method: "POST", route: "/api/v1/jobs", path: "/api/v1/jobs", status: 202,
  requestHeaders: mut({ "Idempotency-Key": IDEM(20) }),
  request: { deploymentId: DEPLOYMENT_ID, drawId: D.id, task: "advance", expectedRef: rootRef(D, 8) },
  body: { jobId: JOB, phase: "queued", statusUrl: `/api/v1/jobs/${JOB}` },
});
const job = (name, iso, f, remark) =>
  fx(`job.200.${name}`, {
    method: "GET", route: "/api/v1/jobs/:id", path: `/api/v1/jobs/${JOB}`, status: 200, remark,
    body: { jobId: JOB, drawId: D.id, phase: f.phase, lastConfirmedHash: f.last, nextAction: f.next ?? null, nextEligible: f.nextIso ? at(f.nextIso) : null, terminalReason: f.terminal ?? null, ...(f.extra ?? {}), checkedAt: iso },
  });
job("queued", "2026-12-13T13:18:20Z", { phase: "queued", last: null, next: "merge", nextIso: S.sealEnd.at });
job("merging", "2026-12-13T13:18:40Z", { phase: "merging", last: null, next: "merge", nextIso: "2026-12-13T13:18:40Z" });
job("verifying", "2026-12-13T13:24:00Z", { phase: "verifying", last: tx(0xe002), next: "progress", nextIso: "2026-12-13T13:24:00Z" });
job("paused", "2026-12-13T13:40:00Z", {
  phase: "paused", last: tx(0xe002), next: "progress", nextIso: "2026-12-13T13:40:00Z",
  extra: { statusText: "Settlement paused · checkpoint saved", timeout: S.refundAt, permissionlessPath: ["progress", "settle", "sweep"] },
}, "Worker unavailable: show the actual timeout (refundAt) and the permissionless path.");
job("sweeping", "2026-12-13T13:30:20Z", { phase: "sweeping", last: tx(0xe004), next: "sweep", nextIso: "2026-12-13T13:30:20Z" });
job("done", "2026-12-13T13:31:40Z", { phase: "done", last: tx(0xe005), terminal: "swept" });
job("timed-out", "2026-12-13T15:15:30Z", { phase: "done", last: tx(0xe002), terminal: "refundBranch", next: "discard", nextIso: S.refundAt.at },
  "Missed R: verification is obsolete; the draw takes the refund branch and the instance may be discarded.");

// ---------------------------------------------------------------- errors

const err = (name, status, method, route, path, e, extra = {}) =>
  fx(`error.${status}.${name}`, { method, route, path, status, ...extra, body: e });
err("malformed-unknown-field", 400, "POST", "/api/v1/intents", "/api/v1/intents",
  { code: "malformed_request", message: "Unknown field 'payoutAddress' in params for action 'claim'.", retryable: false, recovery: "none" },
  { requestHeaders: mut({ "Idempotency-Key": IDEM(30) }), request: { deploymentId: DEPLOYMENT_ID, bindingId: "bind_test_0001", action: "claim", params: { drawId: D.id, receiptRef: RCPT4, unit: receiptUnit(D.tag, 4), payoutAddress: walletAddr(KEY.other) }, expectedRefs: [RCPT4], maxFeeLovelace: ada(2) } });
err("origin-mismatch", 403, "POST", "/api/v1/intents", "/api/v1/intents",
  { code: "origin_mismatch", message: "Request origin or session does not match this product.", retryable: false, recovery: "reconnect" });
err("csrf-missing", 403, "POST", "/api/v1/wallet/check", "/api/v1/wallet/check",
  { code: "session_mismatch", message: "Missing or stale session CSRF token.", retryable: false, recovery: "reconnect" });
err("witness-mismatch", 403, "POST", "/api/v1/intents/:id/witness", `/api/v1/intents/${ORDER_INTENT.id}/witness`,
  { code: "witness_mismatch", message: "The witness set does not carry the required signer for this body.", retryable: false, recovery: "rebuild" });
err("unknown-draw", 404, "GET", "/api/v1/draws/:id", "/api/v1/draws/dr_test_ffff",
  { code: "not_found", message: "No draw dr_test_ffff in this deployment.", retryable: false, recovery: "none" });
err("unknown-intent", 404, "GET", "/api/v1/intents/:id", "/api/v1/intents/int_test_none_9999",
  { code: "not_found", message: "Unknown intent for this session.", retryable: false, recovery: "none" });
err("contention-root-moved", 409, "POST", "/api/v1/intents", "/api/v1/intents",
  { code: "contention", message: "The draw root changed since you loaded it. Refresh and review again.", retryable: true, recovery: "refreshQuote", latestRef: rootRef(D, 3) });
err("wrong-phase", 409, "POST", "/api/v1/intents", "/api/v1/intents",
  { code: "wrong_phase", message: "Sales closed at the close slot; orders are no longer accepted.", retryable: false, recovery: "none", latestRef: rootRef(D, 6) });
err("wrong-account", 409, "POST", "/api/v1/intents", "/api/v1/intents",
  { code: "wrong_account", message: "The connected Lace account changed. Reconnect to refresh your binding.", retryable: false, recovery: "reconnect" });
err("idempotency-payload-changed", 409, "POST", "/api/v1/intents", "/api/v1/intents",
  { code: "idempotency_payload_changed", message: "This Idempotency-Key was already used with a different request body.", retryable: false, recovery: "none" },
  { requestHeaders: mut({ "Idempotency-Key": IDEM(2) }), request: { deploymentId: DEPLOYMENT_ID, bindingId: "bind_test_0001", action: "order", params: { drawId: DRAWS["613f"].id, qty: 1 }, expectedRefs: [rootRef(T, 1)], maxFeeLovelace: ada(2) },
    remark: "Same key as intents.201.order with a different drawId." });
err("witness-already-submitted-other-key", 409, "POST", "/api/v1/intents/:id/witness", `/api/v1/intents/${ORDER_INTENT.id}/witness`,
  { code: "already_submitted", message: "A signed transaction for this intent is already being tracked.", retryable: false, recovery: "checkAgain", txHash: ORDER_INTENT.bodyHash });
err("quote-expired", 410, "POST", "/api/v1/intents/:id/witness", `/api/v1/intents/${ORDER_INTENT.id}/witness`,
  { code: "quote_expired", message: "This quote expired unused. Review a fresh quote before signing.", retryable: false, recovery: "refreshQuote" });
err("binding-required", 412, "POST", "/api/v1/intents", "/api/v1/intents",
  { code: "binding_required", message: "Verify your Preprod wallet before requesting a quote.", retryable: false, recovery: "reconnect" });
err("release-changed", 412, "POST", "/api/v1/intents", "/api/v1/intents",
  { code: "release_changed", message: `The release manifest changed (now ${MANIFEST_DIGEST_NEW.slice(0, 8)}…). Reload the draw before continuing.`, retryable: false, recovery: "reload" });
err("body-too-large", 413, "POST", "/api/v1/wallet/check", "/api/v1/wallet/check",
  { code: "body_too_large", message: "Request bodies are limited to 64 KiB; send UTxOs in pages of 50.", retryable: false, recovery: "reduceSize" });
err("insufficient-funds", 422, "POST", "/api/v1/intents", "/api/v1/intents",
  { code: "insufficient_funds", message: "Verified available ADA does not cover 8 tADA plus fee and change.", retryable: false, recovery: "addFunds" });
err("collateral-required", 422, "POST", "/api/v1/intents", "/api/v1/intents",
  { code: "collateral_required", message: "Set collateral in Lace settings, then wait for the collateral output.", retryable: false, recovery: "topUpCollateral" });
err("fee-cap-exceeded", 422, "POST", "/api/v1/intents", "/api/v1/intents",
  { code: "fee_cap_exceeded", message: "Exact fee would exceed the 2 tADA ceiling for this action.", retryable: false, recovery: "none" });
err("evaluation-failed", 422, "POST", "/api/v1/intents", "/api/v1/intents",
  { code: "evaluation_failed", message: "Strict evaluation of the body failed against the current protocol parameters.", retryable: false, recovery: "none" });
err("rate-limited", 429, "POST", "/api/v1/intents", "/api/v1/intents",
  { code: "rate_limited", message: "Build quota reached (5 per minute per session).", retryable: true, recovery: "retryLater" },
  { responseHeaders: { ...JSONH, "Retry-After": "20" } });
err("blueprint-unavailable", 503, "POST", "/api/v1/intents", "/api/v1/intents",
  { code: "blueprint_unavailable", message: "The pinned blueprint is unavailable; writes are disabled.", retryable: true, recovery: "retryLater" },
  { responseHeaders: { ...JSONH, "Retry-After": "60" } });
err("provider-stale", 503, "POST", "/api/v1/wallet/check", "/api/v1/wallet/check",
  { code: "provider_stale", message: "The chain tip is not fresh; wallet checks are paused.", retryable: true, recovery: "retryLater" },
  { responseHeaders: { ...JSONH, "Retry-After": "15" } });

// ---------------------------------------------------------------- state machines

const transitions = {
  testOnly: true,
  note: NOTE,
  intentLifecycle: {
    description: "Intent/transaction lifecycle (handoff 'Validity and fees'). awaitingLace and signatureRefused are client-tracked: the service cannot observe Lace.",
    confirmationDepth: 3,
    states: [
      { state: "prepared", terminal: false, primaryAction: "Sign in Lace" },
      { state: "awaitingLace", terminal: false, clientOnly: true, primaryAction: "Approve in Lace" },
      { state: "signatureRefused", terminal: false, clientOnly: true, primaryAction: "Review again" },
      { state: "quoteExpired", terminal: true, primaryAction: "Get a fresh quote" },
      { state: "signed", terminal: false, primaryAction: "Check status" },
      { state: "submitted", terminal: false, primaryAction: "Check status" },
      { state: "deliveryUnknown", terminal: false, primaryAction: "Check status" },
      { state: "included", terminal: false, primaryAction: "View on Preprod" },
      { state: "confirmed", terminal: true, reversible: true, primaryAction: "Next action on the resource" },
      { state: "rejected", terminal: true, primaryAction: "Build a fresh transaction" },
      { state: "scriptFailed", terminal: true, primaryAction: "Build a fresh transaction" },
      { state: "expiredUnseen", terminal: true, primaryAction: "Build a fresh transaction" },
      { state: "competingSpend", terminal: true, primaryAction: "Refresh the draw" },
    ],
    transitions: [
      { from: "prepared", to: "awaitingLace", event: "userOpensLace" },
      { from: "awaitingLace", to: "signatureRefused", event: "laceRefusedBeforeTransmission" },
      { from: "signatureRefused", to: "awaitingLace", event: "userRetriesSigning" },
      { from: "prepared", to: "quoteExpired", event: "quoteExpiresUnused" },
      { from: "awaitingLace", to: "quoteExpired", event: "quoteExpiresUnused" },
      { from: "signatureRefused", to: "quoteExpired", event: "quoteExpiresUnused" },
      { from: "awaitingLace", to: "signed", event: "witnessAccepted" },
      { from: "signed", to: "submitted", event: "providerAccepted" },
      { from: "signed", to: "deliveryUnknown", event: "providerTimeoutAfterPossibleSubmit" },
      { from: "signed", to: "rejected", event: "explicitLedgerRejection" },
      { from: "deliveryUnknown", to: "submitted", event: "originalHashSeen" },
      { from: "deliveryUnknown", to: "deliveryUnknown", event: "rebroadcastSameSignedBytes" },
      { from: "submitted", to: "submitted", event: "rebroadcastSameSignedBytes" },
      { from: "submitted", to: "rejected", event: "explicitLedgerRejection" },
      { from: "deliveryUnknown", to: "rejected", event: "explicitLedgerRejection" },
      { from: "submitted", to: "included", event: "inBlockValidContractEffectsVerified" },
      { from: "deliveryUnknown", to: "included", event: "inBlockValidContractEffectsVerified" },
      { from: "submitted", to: "scriptFailed", event: "inBlockValidContractFalse" },
      { from: "deliveryUnknown", to: "scriptFailed", event: "inBlockValidContractFalse" },
      { from: "submitted", to: "competingSpend", event: "inputSpentByOtherTransaction" },
      { from: "deliveryUnknown", to: "competingSpend", event: "inputSpentByOtherTransaction" },
      { from: "submitted", to: "expiredUnseen", event: "tipPastValidUntilHashUnseenOnTwoSourcesInputsUnspent" },
      { from: "deliveryUnknown", to: "expiredUnseen", event: "tipPastValidUntilHashUnseenOnTwoSourcesInputsUnspent" },
      { from: "included", to: "confirmed", event: "depthReaches3" },
      { from: "included", to: "submitted", event: "rollback" },
      { from: "confirmed", to: "submitted", event: "rollback" },
      { from: "scriptFailed", to: "submitted", event: "rollback" },
    ],
    rules: [
      "Never automatically re-sign, rebuild on a timeout or reuse a witness.",
      "A provider 404 before expiry or a single timeout is not expiry.",
      "Unlock a fresh user-confirmed build only when the first transaction cannot still land and its effects are resolved.",
      "Never extend a bound on an existing signature.",
    ],
  },
  drawPhases: {
    description: "Draw phase machine (handoff 'New pilot deployment' and 'Validity and fees'). C = close, M = sealEnd, R = refundAt. Times are slots; intervals are [lower, upperExclusive).",
    groups: { open: ["open"], inProgress: ["sealing", "merging", "verifying", "settled", "swept", "noSales", "timedOut"], completed: ["claimed", "closed", "reclaimed"] },
    states: [
      { state: "open", window: "[createLowerBound, C)", primaryAction: "order", otherActions: ["fill", "cancel"] },
      { state: "sealing", window: "[C, M)", primaryAction: "contribute", otherActions: ["cancel"] },
      { state: "merging", window: "[M, R), unmerged, issued > 0", primaryAction: "merge (job)", otherActions: ["cancel"] },
      { state: "verifying", window: "merged, before R", primaryAction: "progress (job)", otherActions: ["cancel"] },
      { state: "settled", window: "settled before R, unswept", primaryAction: "sweep (job)", otherActions: ["cancel"] },
      { state: "swept", window: "no time limit", primaryAction: "claim", otherActions: ["burnLosing", "cancel"] },
      { state: "claimed", window: "no time limit", primaryAction: "reclaim", otherActions: ["burnLosing", "cancel"] },
      { state: "noSales", window: "[C, R), issued = 0", primaryAction: "close (eligible at R)", otherActions: ["cancel"] },
      { state: "timedOut", window: "open pot at or after R", primaryAction: "refund, or close when no receipts remain", otherActions: ["discard (job)", "cancel"] },
      { state: "closed", window: "no time limit", primaryAction: "reclaim", otherActions: ["cancel"] },
      { state: "reclaimed", window: "terminal", primaryAction: null, otherActions: ["burnLosing", "cancel"] },
    ],
    transitions: [
      { from: "open", to: "sealing", event: "tipReachesC", condition: "issued > 0" },
      { from: "open", to: "noSales", event: "tipReachesC", condition: "issued = 0" },
      { from: "open", to: "open", event: "fillConfirmed", condition: "issued < 8" },
      { from: "sealing", to: "sealing", event: "contributionConfirmed" },
      { from: "sealing", to: "merging", event: "tipReachesM" },
      { from: "merging", to: "verifying", event: "mergeConfirmed" },
      { from: "verifying", to: "verifying", event: "beginOrProgressCheckpointConfirmed" },
      { from: "verifying", to: "settled", event: "settleConfirmedBeforeR" },
      { from: "merging", to: "timedOut", event: "tipReachesR" },
      { from: "verifying", to: "timedOut", event: "tipReachesR" },
      { from: "settled", to: "swept", event: "sweepConfirmed" },
      { from: "swept", to: "claimed", event: "claimConfirmed" },
      { from: "claimed", to: "reclaimed", event: "reclaimConfirmed" },
      { from: "noSales", to: "timedOut", event: "tipReachesR" },
      { from: "timedOut", to: "timedOut", event: "refundConfirmed" },
      { from: "timedOut", to: "closed", event: "closeConfirmed", condition: "every receipt refunded" },
      { from: "closed", to: "reclaimed", event: "reclaimConfirmed" },
    ],
    rules: [
      "Cancel of an unspent valid order is allowed in every phase, including sold-out, reclaimed or paused draws; it needs no live pot.",
      "Claim has no winner expiry; sweep, claim and successful-path reclaim remain possible after R.",
      "Recovery actions stay viable through pauses, expiry of admissions and a stopped worker.",
      "Only confirmed root transitions count.",
    ],
  },
  jobPhases: {
    description: "Managed advancement (POST /jobs task 'advance'). The server derives allowlisted worker actions from the chain.",
    states: ["queued", "merging", "verifying", "settling", "sweeping", "paused", "done"],
    transitions: [
      { from: "queued", to: "merging", event: "workerLeased" },
      { from: "merging", to: "verifying", event: "mergeConfirmed" },
      { from: "verifying", to: "verifying", event: "checkpointConfirmed" },
      { from: "verifying", to: "settling", event: "proofComplete" },
      { from: "settling", to: "sweeping", event: "settleConfirmed" },
      { from: "sweeping", to: "done", event: "sweepConfirmed", terminalReason: "swept" },
      { from: "merging", to: "paused", event: "workerUnavailable" },
      { from: "verifying", to: "paused", event: "workerUnavailable" },
      { from: "settling", to: "paused", event: "workerUnavailable" },
      { from: "sweeping", to: "paused", event: "workerUnavailable" },
      { from: "paused", to: "verifying", event: "workerResumedFromCheckpoint" },
      { from: "paused", to: "done", event: "advancedPermissionlessly", terminalReason: "advancedElsewhere" },
      { from: "verifying", to: "done", event: "tipReachesR", terminalReason: "refundBranch" },
      { from: "paused", to: "done", event: "tipReachesR", terminalReason: "refundBranch" },
    ],
    pausedCopy: "Settlement paused · checkpoint saved",
  },
  recoveryCodes: ["wait", "checkAgain", "rebuild", "resolveOrder", "refreshQuote", "reload", "reconnect", "switchNetwork", "addFunds", "topUpCollateral", "reduceSize", "retryLater", "none"],
};

export function buildFixtures() {
  return { fixtures: out, transitions };
}

export function serialize(obj) {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

// Write v1/ when run directly.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  mkdirSync(FIXTURE_DIR, { recursive: true });
  for (const f of readdirSync(FIXTURE_DIR)) if (f.endsWith(".json")) rmSync(join(FIXTURE_DIR, f));
  for (const [name, f] of Object.entries(out)) writeFileSync(join(FIXTURE_DIR, `${name}.json`), serialize(f));
  writeFileSync(join(FIXTURE_DIR, "state-transitions.json"), serialize(transitions));
  console.log(`wrote ${Object.keys(out).length} fixtures + state-transitions.json to ${FIXTURE_DIR}`);
}
