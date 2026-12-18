import { api, context, refreshTx } from "./api";
import { bytes, hex } from "./cardano";
import {
  active,
  allow,
  check,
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
import { NETWORK } from "./network";
import { inspect, pinned } from "./review";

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
/** The current release; a draw or position of any other release is refused. */
function releaseFor(ctx: Context, draw?: Draw, item?: Order | Receipt) {
  const d = ctx.deployment;
  check(d, "SealDraw isn’t available right now. Refresh.");
  for (const id of [draw?.deploymentId, item?.deploymentId])
    check(id === undefined || id === d.id, "This position belongs to another SealDraw release. Refresh.");
  return d;
}
/** A creator's choice for a new draw: price in lovelace, close in POSIX ms (a whole second), optional cap. */
export type CreateChoice = { priceLovelace: string; closeMs: string; maxIssued?: string };

export function requestFor(
  ctx: Context,
  wallet: Connected,
  action: Action,
  draw?: Draw,
  item?: Order | Receipt,
  choice?: CreateChoice,
): Request {
  const d = releaseFor(ctx, draw, item);
  const deploymentId = d.id;
  if (action === "create") {
    check(choice, "Choose a ticket price and sale length first.");
    const seed = wallet.inputs
      .filter((i) => !wallet.collateralRefs.includes(i.ref) && !Object.keys(i.assets).length)
      .sort((a, b) => Number(BigInt(b.lovelace) - BigInt(a.lovelace)))[0];
    check(seed, `Opening a draw needs a separate ${NETWORK.unit}-only input in Lace.`);
    const params: Request["params"] = {
      presetId: d.preset.id,
      creatorSeedRef: seed.ref,
      priceLovelace: choice.priceLovelace,
      closeMs: choice.closeMs,
    };
    if (choice.maxIssued !== undefined && choice.maxIssued !== "") params.maxIssued = choice.maxIssued;
    return { deploymentId, action, params, expectedRefs: [d.factoryRef, d.settingsRef!] };
  }
  if (action === "cancel" && item && "holderHex" in item) {
    return { deploymentId, action, params: { drawId: item.drawId, orderRef: item.ref }, expectedRefs: [item.ref], draw };
  }
  check(draw);
  const params: Request["params"] = { drawId: draw.id };
  if (action === "order") params.qty = 1;
  if (action === "contribute") params.nonceHex32 = hex(crypto.getRandomValues(new Uint8Array(32)));
  if (action === "close") params.potRef = draw.stateRef;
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
    ...(item && "unit" in item && { shardRef: item.nodeRef, ticket: item.ticket }),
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
/** Reconcile tracked transactions of the current release; returns them all. */
export async function reconcile(ctx: Context, owner: string) {
  const id = ctx.deployment?.id;
  if (id) {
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
/** Tracked transactions of the current release. */
export function allHistory(ctx: Context, owner: string): Tx[] {
  return ctx.deployment ? historyFor(owner, ctx.deployment.id) : [];
}

async function checkedWallet(
  ctx: Context,
  wallet: Connected,
  action: Action,
  deploymentId: string,
  previous?: BoundInputs,
): Promise<BoundInputs> {
  const d = ctx.deployment;
  check(
    ready(wallet) && fresh(ctx) && d && d.id === deploymentId && allow(ctx, action) && (await pinned(d)),
    "Signing needs a verified wallet and the pinned SealDraw release.",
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
          ctx.deployment?.id === deployment &&
          ctx.deployment.manifestDigest === quote.manifestDigest,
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
