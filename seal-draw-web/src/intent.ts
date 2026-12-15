import { api, context, refreshTx, servedIds } from "./api";
import { bytes, hex } from "./cardano";
import {
  active,
  allow,
  check,
  deploymentFor,
  equal,
  fresh,
  hashPattern,
  liveTip,
  maxFee,
  type Action,
  type Context,
  type Draw,
  type Intent,
  type Order,
  type Receipt,
  type Request,
  type Tx,
} from "./contract";
import { bind, ready, scriptInputs, snapshot, type Connected, type Snapshot } from "./lace";
import { inspect, pinnedFor } from "./review";

type BoundInputs = { data: Snapshot; bindingId: string };
export type Review = {
  checked: BoundInputs;
  request: Request;
  quote: Intent;
  key: string;
  owner: string;
  deployment: string;
};
export const actionNames: Record<Action, string> = {
  create: "Create draw",
  order: "Place order",
  fill: "Fill order",
  cancel: "Cancel order",
  contribute: "Contribute",
  claim: "Claim prize",
  refund: "Refund ticket",
  close: "Close draw",
  reclaim: "Reclaim reserves",
  burnLosing: "Retire receipt",
};
/**
 * The release a request is for: the draw's or position's own release, else
 * the current one. A draw and a position from different releases are refused.
 */
function releaseFor(ctx: Context, draw?: Draw, item?: Order | Receipt) {
  const named = [draw?.deploymentId, item?.deploymentId].filter((x): x is string => !!x);
  check(new Set(named).size <= 1, "This position belongs to another SealDraw release. Refresh.");
  const d = deploymentFor(ctx, named[0] ?? ctx.deployment?.id);
  check(d, "This SealDraw release is no longer served. Refresh.");
  return d;
}

export function requestFor(
  ctx: Context,
  wallet: Connected,
  action: Action,
  draw?: Draw,
  item?: Order | Receipt,
  opts: { maxIssued?: string } = {},
): Request {
  const d = releaseFor(ctx, draw, item);
  const deploymentId = d.id;
  if (action === "create") {
    // New draws only ever go to the current release.
    check(d === ctx.deployment, "New draws use the current release.");
    const seed = wallet.inputs
      .filter((i) => !wallet.collateralRefs.includes(i.ref) && !Object.keys(i.assets).length)
      .sort((a, b) => Number(BigInt(b.lovelace) - BigInt(a.lovelace)))[0];
    check(seed, "Create needs a separate test ADA input in Lace.");
    const params: Request["params"] = { presetId: d.preset.id, creatorSeedRef: seed.ref };
    if (opts.maxIssued !== undefined && opts.maxIssued !== "") params.maxIssued = opts.maxIssued;
    return { deploymentId, action, params, expectedRefs: [d.factoryRef, d.settingsRef!] };
  }
  if (action === "cancel" && item && "holderHex" in item) {
    return { deploymentId, action, params: { drawId: item.drawId, orderRef: item.ref }, expectedRefs: [item.ref], draw };
  }
  check(draw);
  const params: Request["params"] = { drawId: draw.id };
  if (action === "order") params.qty = 1;
  if (action === "contribute") params.nonceHex32 = hex(crypto.getRandomValues(new Uint8Array(32)));
  if (action === "close") params.nodeRef = draw.nodeRef!;
  if (action === "reclaim") params.potRef = draw.stateRef;
  if (item && "unit" in item) {
    params.receiptRef = item.ref;
    params.unit = item.unit;
  } else if (item) params.orderRef = item.ref;
  const refs = action === "order" ? [] : [draw.stateRef, draw.nodeRef, item?.ref];
  const expectedRefs = refs.filter((r): r is string => !!r);
  return {
    deploymentId,
    action,
    draw,
    params,
    expectedRefs,
    holderHex: item && "holderHex" in item ? item.holderHex : undefined,
  };
}

function storageKey(owner: string, deployment: string) {
  return "seal-draw.v1." + deployment + "." + owner;
}
export function historyFor(owner: string, deployment: string): Tx[] {
  const data = JSON.parse(localStorage.getItem(storageKey(owner, deployment)) ?? "[]");
  check(
    Array.isArray(data) && data.every((t) => hashPattern.test(t.txHash)),
    "Unable to recover your transaction history.",
  );
  return data;
}
export function remember(owner: string, deployment: string, tx: Tx) {
  const list = historyFor(owner, deployment).filter((t) => t.txHash !== tx.txHash);
  const keep = [tx, ...list].filter((t, i) => i < 50 || active(t));
  localStorage.setItem(storageKey(owner, deployment), JSON.stringify(keep));
}
/** Reconcile tracked transactions of every served release; returns them all, current release first. */
export async function reconcile(ctx: Context, owner: string) {
  for (const id of servedIds(ctx)) {
    const list = historyFor(owner, id);
    // Keep checking recent confirmations in case of a rollback.
    const pending = list.filter((t) => active(t) || (t.inclusion && t.inclusion.depth < 15));
    const results = await Promise.allSettled(pending.slice(0, 6).map((t) => refreshTx(ctx, t, id)));
    for (const result of results) {
      if (result.status === "fulfilled") remember(owner, id, result.value);
    }
  }
  return allHistory(ctx, owner);
}
/** Tracked transactions of every served release, newest release first. */
export function allHistory(ctx: Context, owner: string): Tx[] {
  return servedIds(ctx).flatMap((id) => historyFor(owner, id));
}

async function checkedWallet(
  ctx: Context,
  wallet: Connected,
  action: Action,
  deploymentId: string,
  previous?: BoundInputs,
): Promise<BoundInputs> {
  const d = deploymentFor(ctx, deploymentId);
  check(
    ready(wallet) && fresh(ctx) && d && allow(ctx, action, deploymentId) && (await pinnedFor(ctx, d)),
    "Signing needs a verified wallet and a pinned Preprod deployment.",
  );
  const base = await snapshot(wallet, wallet);
  const changed = "Your Lace inputs changed. Refresh and review the latest amounts.";
  check(
    wallet.receiveHex === base.receiveHex && wallet.magic === base.magic && equal(wallet.inputs, base.inputs),
    changed,
  );
  const data = action === "order" ? base : await scriptInputs(wallet, base);
  if (previous) check(equal(data, previous.data), changed);
  const info = await bind(ctx, data);
  // Adding the script reserve creates a distinct binding. Never reuse the browsing
  // binding for a script or let the reviewed set change on either side of signTx.
  check(
    info.networkState === "verified" &&
      info.bindingId &&
      (action === "order" ? info.bindingId === wallet.binding.bindingId : info.collateralState === "ready") &&
      (!previous || info.bindingId === previous.bindingId),
    changed,
  );
  return { data, bindingId: info.bindingId };
}
function clearToSign(owner: string, deployment: string) {
  check(
    !historyFor(owner, deployment).some(active),
    "A transaction is still being checked. Open Activity before signing again.",
  );
}
export async function prepare(wallet: Connected, request: Request) {
  const ctx = await context();
  const deployment = request.deploymentId;
  const checked = await checkedWallet(ctx, wallet, request.action, deployment);
  const { data, bindingId } = checked;
  clearToSign(data.key, deployment);
  const { action, params, expectedRefs } = request;
  const key = crypto.randomUUID();
  const quote = await api<Intent>(
    "intents",
    ctx,
    {
      deploymentId: deployment,
      bindingId,
      action,
      params,
      expectedRefs,
      maxFeeLovelace: maxFee,
    },
    key,
    deployment,
  );
  check(
    liveTip(quote.tip) && BigInt(quote.validUntil) - BigInt(quote.tip.slot) >= 60n,
    "Too little time to sign. Check the latest draw status.",
  );
  inspect(ctx, data, request, quote);
  return { checked, quote, request, key, owner: data.key, deployment };
}
export async function sign(wallet: Connected, review: Review, stillCurrent: () => boolean) {
  const { owner, deployment, quote, request, key } = review;
  const perform = async () => {
    const checkLive = async () => {
      const ctx = await context();
      const { data: inputs } = await checkedWallet(ctx, wallet, request.action, deployment, review.checked);
      // The release and its pinned digest must be the ones this quote was reviewed for.
      check(
        stillCurrent() &&
          inputs.key === owner &&
          request.deploymentId === deployment &&
          deploymentFor(ctx, deployment)?.manifestDigest === quote.manifestDigest,
        "Session changed. Reconnect Lace.",
      );
      clearToSign(owner, deployment);
      inspect(ctx, inputs, request, quote);
      return ctx;
    };
    await checkLive();
    const witnessSetCbor = await wallet.api.signTx(quote.unsignedTxCbor, true);
    bytes(witnessSetCbor);
    const ctx = await checkLive();
    const tx: Tx = {
      id: quote.id,
      txHash: quote.bodyHash,
      drawId: quote.expectedEffects.drawId,
      action: quote.action,
      status: "unknown",
      validUntil: quote.validUntil,
      inclusion: null,
      validContract: null,
      effects: "pending",
      recovery: "track",
      lastCheckedAt: new Date().toISOString(),
    };
    // A process exit after this point must leave a searchable hash, even if POST never returns.
    remember(owner, deployment, tx);
    try {
      const result = await api<{ txHash: string; status: string }>(
        "intents/" + quote.id + "/witness",
        ctx,
        { bodyHash: quote.bodyHash, witnessSetCbor },
        key,
        deployment,
      );
      if (result.txHash === tx.txHash && result.status === "submitted") tx.status = "submitted";
    } catch {
      // Delivery is ambiguous. Only reconciliation of this hash can authorize a fresh build.
    }
    remember(owner, deployment, tx);
    return tx;
  };
  if (navigator.locks) return navigator.locks.request(storageKey(owner, deployment), perform);
  return perform();
}
