import { walletEventNames, type WalletHistory } from "./contract";
import {
  check,
  drawPattern,
  hashPattern,
  onNetwork,
  refPattern,
  termsMatch,
  TREE,
  timingFits,
  type Context,
  type Draw,
  type Positions,
  type Tx,
} from "./contract";
import type { Input } from "./cardano";
import { NETWORK, slotTime } from "./network";

const errors: Record<number, string> = {
  400: "Check your request and try again.",
  403: "Your session changed. Reconnect Lace.",
  404: "This record isn’t available yet.",
  409: "The draw or wallet changed. Refresh for its latest status.",
  410: "This quote expired. Review a fresh quote.",
  412: "Your connection needs to be verified again. Refresh.",
  413: "This request is too large. Try a smaller wallet account.",
  422: `Check your available ${NETWORK.unit} in Lace and try again.`,
  429: "Too many requests. Wait a moment, then check again.",
  503: "Cardano is unavailable right now. Check again shortly.",
};
export const localWalletPreview = "Lace is connected. This read-only preview doesn’t verify balances or submit transactions.";
function serviceMessage(status: number, code?: string) {
  if (status === 405 && code === "read_only_preview") return localWalletPreview;
  if (status === 409 && code === "wrong_account")
    return "This account can’t sign for these inputs. Choose a separate participant wallet in Lace and reconnect.";
  if (status === 422 && code === "insufficient_collateral")
    return `Lace couldn’t reserve ${NETWORK.unit} for this contract action. Check your available balance and try again.`;
  if (status === 422 && code === "evaluation_failed")
    return "Cardano couldn’t validate this transaction. Refresh the draw before trying again.";
  if (status === 503 && code === "writes_paused") return "This action is paused. Check the draw again later.";
  if (status === 400 && code === "malformed") return "Check the draw settings: the price or sale length is outside what’s allowed.";
  return errors[status] || "We couldn’t reach SealDraw. Check your connection and try again.";
}
export class ServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super(serviceMessage(status, code));
  }
}
type Envelope = { apiVersion: number; deploymentId: string | null; requestId: string };
/**
 * The deployment every response must name: the current one (or null before
 * one is served). A response for any other release is a 412.
 */
export async function api<T>(
  path: string,
  ctx?: Context,
  body?: unknown,
  key?: string,
  release?: string | null,
): Promise<T & Envelope> {
  const headers = new Headers({ Accept: "application/json" });
  if (body) {
    check(ctx?.csrfToken, "Refresh your session first.");
    headers.set("X-CSRF-Token", ctx.csrfToken);
    headers.set("Content-Type", "application/json");
  }
  if (key) headers.set("Idempotency-Key", key);
  try {
    const response = await fetch("/api/v1/" + path, {
      method: body ? "POST" : "GET",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers,
      body: body ? JSON.stringify(body) : undefined,
      // Quotes and witness submissions include live script evaluation.
      signal: AbortSignal.timeout(key || path.startsWith("tx/") ? 55000 : 15000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const code = data?.code ?? (path === "wallet/check" ? data?.error?.code : undefined);
      throw new ServiceError(response.status, code);
    }
    const expected = path === "intents" ? 201 : path.endsWith("/witness") ? 202 : 200;
    if (data?.apiVersion !== 1 || response.status !== expected || !data.requestId)
      throw new ServiceError(503, "version_mismatch");
    if (ctx) {
      if (data.deploymentId !== (release === undefined ? (ctx.deployment?.id ?? null) : release))
        throw new ServiceError(412);
    }
    return data;
  } catch (err) {
    if (err instanceof ServiceError) {
      if (err.code === "version_mismatch")
        throw new Error("The service and app versions differ. Signing is unavailable until they match.");
      throw err;
    }
    throw new ServiceError(0);
  }
}

export async function context() {
  const ctx = await api<Context>("context");
  const d = ctx.deployment;
  check(
    ctx.identity &&
      onNetwork(ctx) &&
      ctx.tip &&
      ctx.service &&
      ctx.deploymentId === (d?.id ?? null) &&
      (!d || d.network === NETWORK.name),
    "The service couldn’t verify the Cardano network. Signing is unavailable.",
  );
  return ctx;
}

function checkDraw(ctx: Context, draw: Draw) {
  const issue = "The draw record is incomplete or inconsistent. Refresh to check again.";
  const d = ctx.deployment;
  check(
    d &&
      draw.deploymentId === d.id &&
      drawPattern.test(draw.id) &&
      termsMatch(draw.terms, d) &&
      Number.isInteger(draw.issued) &&
      draw.issued >= 0 &&
      draw.issued <= draw.terms.capacity &&
      Array.isArray(draw.admissibleActions) &&
      ["sale", "seal", "verifying", "settled", "claimable", "claimed", "refund", "closed"].includes(
        draw.phase,
      ) &&
      draw.verification &&
      Number.isInteger(draw.verification.checkpoints) &&
      draw.verification.checkpoints >= 0 &&
      Array.isArray(draw.contributions) &&
      Number.isInteger(draw.splits) &&
      draw.splits >= 0 &&
      draw.splits * 2 + 1 <= TREE.maxNode &&
      Number.isInteger(draw.shards) &&
      draw.shards >= 0 &&
      draw.shards <= TREE.maxNode &&
      draw.prizeLovelace ===
        String(
          BigInt(draw.terms.seed) + BigInt(draw.issued) * BigInt(draw.terms.price) - BigInt(draw.splits) * TREE.splitReward,
        ) &&
      refPattern.test(draw.stateRef) &&
      (!draw.nodeRef || refPattern.test(draw.nodeRef)),
    issue,
  );
  const close = BigInt(draw.closeSlot);
  check(
    timingFits(draw.terms, close, BigInt(draw.sealEnd), BigInt(draw.refundAt), draw.terms.iterations) &&
      Date.parse(draw.closeTime) === slotTime(close) &&
      Date.parse(draw.sealEndTime) === slotTime(BigInt(draw.sealEnd)) &&
      Date.parse(draw.refundTime) === slotTime(BigInt(draw.refundAt)),
    issue,
  );
  if (draw.winner != null)
    check(Number.isInteger(draw.winner) && draw.winner >= 0 && draw.winner < draw.issued, issue);
  // Claimed on-chain records retain the payout holder and total, not the ticket index.
  if (["settled", "claimable"].includes(draw.phase)) check(draw.winner != null, issue);
  for (const update of draw.contributions) {
    check(
      hashPattern.test(update.hash) &&
        BigInt(update.lower) >= close &&
        BigInt(update.upper) <= BigInt(draw.sealEnd) &&
        BigInt(update.included) >= BigInt(update.lower) &&
        BigInt(update.included) < BigInt(update.upper),
      issue,
    );
  }
}

/**
 * Every live draw of the current release, walked to its last page; a page
 * naming another release, a repeated cursor or an unbounded walk fails
 * visibly instead of truncating the list.
 */
export async function draws(ctx: Context, id?: string) {
  const items: Draw[] = [];
  const dep = ctx.deployment?.id;
  if (dep) {
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({ deploymentId: dep });
      if (cursor) query.set("cursor", cursor);
      const result: { items: Draw[]; nextCursor: string | null } = await api("draws?" + query.toString(), ctx);
      check(Array.isArray(result.items), "The draw list could not be verified.");
      result.items.forEach((item) => {
        checkDraw(ctx, item);
        check(item.deploymentId === dep, "The draw list named another release. Refresh.");
      });
      items.push(...result.items);
      cursor = result.nextCursor;
      if (cursor) {
        check(
          typeof cursor === "string" && !seen.has(cursor) && seen.size < 200,
          "The draw list could not be loaded completely. Refresh.",
        );
        seen.add(cursor);
      }
    } while (cursor);
  }
  if (id) {
    const detail = await draw(ctx, id);
    return [detail, ...items.filter((d) => d.id !== id)];
  }
  return items;
}

/** One draw of the current release; it must match the release's pin and terms. */
export async function draw(ctx: Context, id: string) {
  const detail = await api<Draw>("draws/" + id, ctx);
  checkDraw(ctx, detail);
  check(detail.id === id);
  return detail;
}

export type ArchivedResult = {
  id: string;
  deploymentId: string;
  outcome: "claimed" | "refunded" | "closed-empty";
  issued: number;
  reclaimedTxHash: string;
  resultTxHash: string;
  confirmedAt: string;
  winner?: number;
  amountLovelace: string;
  /** The draw's ticket price, from its terms. */
  priceLovelace: string;
  /** How many shards the draw had: 2 × splits + 1. */
  shards: number;
};

/**
 * A confirmed result of the current release, checked exactly against the
 * draw's price: a claimed prize is seed + issued × price, a refund total
 * issued × price, an empty draw zero. The price must be within the release
 * bounds.
 */
export function checkArchivedResult(ctx: Context, value: unknown): asserts value is ArchivedResult {
  const item = value as ArchivedResult | null;
  const issue = "A historical result is incomplete or inconsistent. Check again.";
  const d = ctx.deployment;
  const amount = typeof item?.amountLovelace === "string" && /^(0|[1-9]\d{0,19})$/.test(item.amountLovelace) ? BigInt(item.amountLovelace) : -1n;
  const price = typeof item?.priceLovelace === "string" && /^[1-9]\d{0,19}$/.test(item.priceLovelace) ? BigInt(item.priceLovelace) : -1n;
  check(
    !!item &&
      !!d &&
      item.deploymentId === d.id &&
      typeof item.id === "string" && drawPattern.test(item.id) &&
      typeof item.reclaimedTxHash === "string" && hashPattern.test(item.reclaimedTxHash) &&
      typeof item.resultTxHash === "string" && hashPattern.test(item.resultTxHash) &&
      typeof item.confirmedAt === "string" &&
      /^\d{4}-\d{2}-\d{2}T/.test(item.confirmedAt) && Number.isFinite(Date.parse(item.confirmedAt)) &&
      Number.isSafeInteger(item.issued) && item.issued >= 0 && item.issued <= d.preset.capacity &&
      price >= BigInt(d.preset.minPrice) && price <= BigInt(d.preset.maxPrice) &&
      amount >= 0n &&
      Number.isSafeInteger(item.shards) && item.shards >= 1 && item.shards <= TREE.maxNode && item.shards % 2 === 1 &&
      (item.outcome === "claimed"
        ? Number.isSafeInteger(item.winner) && item.winner! >= 0 && item.winner! < item.issued &&
          amount === BigInt(d.preset.seed) + BigInt(item.issued) * price - splitsOf(item) * TREE.splitReward
        : item.winner === undefined && (item.outcome === "closed-empty"
          ? item.issued === 0 && item.shards === 1 && amount === 0n
          : item.outcome === "refunded" && item.issued > 0 &&
            amount === BigInt(item.issued) * price - splitsOf(item) * TREE.splitReward)),
    issue,
  );
}

const splitsOf = (r: ArchivedResult) => BigInt((r.shards - 1) / 2);

/** Confirmed results of the current release, walked to the end of the feed. */
export async function archivedResults(ctx: Context) {
  const release = ctx.deployment?.id;
  check(release, "No deployment is configured.");
  const items: ArchivedResult[] = [];
  const drawIds = new Set<string>();
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams({ deploymentId: release, limit: "25" });
    if (cursor) params.set("cursor", cursor);
    const result: { items: unknown[]; nextCursor: string | null } = await api("results?" + params, ctx);
    check(
      Array.isArray(result.items) && result.items.length <= 25 &&
        (result.nextCursor === null || (typeof result.nextCursor === "string" && result.nextCursor.length <= 500)),
      "The historical results feed is incomplete. Check again.",
    );
    for (const item of result.items) {
      checkArchivedResult(ctx, item);
      check(!drawIds.has(item.id), "The historical results feed contains duplicate draws.");
      drawIds.add(item.id);
      items.push(item);
    }
    cursor = result.nextCursor;
    if (cursor) {
      check(!seen.has(cursor) && seen.size < 200, "The historical results feed is incomplete. Check again.");
      seen.add(cursor);
    }
  } while (cursor);
  return items;
}

export async function pastWallet(ctx: Context, bindingId: string): Promise<WalletHistory> {
  const page = await api<WalletHistory>("wallet/positions", ctx, { bindingId, view: "history" });
  check(["loading", "ready", "partial", "unavailable"].includes(page.state) &&
    Array.isArray(page.rows) && page.rows.length <= 100 && page.rows.every(row =>
      row && Object.hasOwn(walletEventNames, row.kind) && drawPattern.test(row.drawId) &&
      hashPattern.test(row.txHash) && typeof row.confirmedAt === "string" &&
      Number.isFinite(Date.parse(row.confirmedAt)) &&
      (row.orderRef === undefined || refPattern.test(row.orderRef)) &&
      (row.ticket === undefined || (Number.isInteger(row.ticket) && row.ticket >= 0 &&
        row.ticket < (ctx.deployment?.preset.capacity ?? 0)))),
    "The wallet history response could not be verified.");
  return { state: page.state, rows: page.rows };
}

export async function positions(ctx: Context, bindingId: string, inputs: Input[]) {
  const result: Positions = {
    orders: [],
    receipts: [],
    creatorDraws: [],
    past: [],
    nextCursor: null,
    asOf: "",
  };
  const seen = new Set<string>();
  do {
    const page = await api<Positions>("wallet/positions", ctx, {
      bindingId,
      cursor: result.nextCursor ?? undefined,
    });
    // Every position must belong to the current release.
    const holder = (p: { deploymentId?: string }) =>
      p.deploymentId === undefined || p.deploymentId === ctx.deployment?.id ? ctx.deployment : null;
    for (const receipt of page.receipts) {
      const index = receipt.index;
      const d = holder(receipt);
      check(d, "A position names a release this app does not serve. Refresh.");
      const node = receipt.node;
      check(Number.isInteger(node) && node >= 1 && node <= TREE.maxNode, "A receipt no longer matches Lace. Refresh wallet positions.");
      const expected =
        d.policy + receipt.drawId + node.toString(16).padStart(4, "0") + index.toString(16).padStart(6, "0") + "000001";
      check(
        drawPattern.test(receipt.drawId) &&
          Number.isInteger(index) &&
          index >= 0 &&
          index < d.preset.capacity &&
          (receipt.nodeRef === undefined || refPattern.test(receipt.nodeRef)) &&
          (receipt.ticket === undefined ||
            (Number.isSafeInteger(receipt.ticket) && receipt.ticket >= index && receipt.ticket < d.preset.capacity)) &&
          receipt.unit === expected &&
          Array.isArray(receipt.actions) &&
          inputs.some((i) => i.ref === receipt.ref && i.assets[receipt.unit] === "1"),
        "A receipt no longer matches Lace. Refresh wallet positions.",
      );
    }
    check(
      page.orders.every(
        (o) => !!holder(o) && drawPattern.test(o.drawId) && refPattern.test(o.ref) && Array.isArray(o.actions),
      ) && page.creatorDraws.every((d) => !!holder(d) && drawPattern.test(d.drawId) && Array.isArray(d.actions)),
    );
    result.orders.push(...page.orders);
    result.receipts.push(...page.receipts);
    result.creatorDraws.push(...page.creatorDraws);
    result.past.push(...page.past.filter(validTx));
    result.asOf = page.asOf;
    result.nextCursor = page.nextCursor;
    if (page.nextCursor) {
      // Never truncate silently: a repeated cursor or an unbounded walk fails visibly.
      check(
        typeof page.nextCursor === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(page.nextCursor) &&
          !seen.has(page.nextCursor) && seen.size < 200,
        "Wallet positions could not be loaded completely. Refresh wallet positions.",
      );
      seen.add(page.nextCursor);
    }
  } while (result.nextCursor);
  return result;
}

function validTx(tx: Tx) {
  return (
    hashPattern.test(tx.txHash) &&
    drawPattern.test(tx.drawId) &&
    /^\d+$/.test(tx.validUntil) &&
    BigInt(tx.validUntil) >= 86400n &&
    Number.isFinite(Date.parse(tx.lastCheckedAt))
  );
}

/** `release`: the deployment the transaction was quoted for; the status must name it. */
export async function refreshTx(ctx: Context, tracked: Tx, release?: string) {
  check(hashPattern.test(tracked.txHash));
  check(!release || release === ctx.deployment?.id, "This release is no longer served. Refresh.");
  const current = await api<Tx>("tx/" + tracked.txHash, ctx, undefined, undefined, release);
  check(
    validTx(current) &&
      current.txHash === tracked.txHash &&
      current.validUntil === tracked.validUntil &&
      current.action === tracked.action &&
      current.drawId === tracked.drawId,
  );
  return current;
}
