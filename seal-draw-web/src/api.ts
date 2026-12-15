import { walletEventNames, type WalletHistory } from "./contract";
import {
  check,
  deploymentFor,
  drawPattern,
  hashPattern,
  preprod,
  refPattern,
  termsMatch,
  type Context,
  type Draw,
  type Positions,
  type Tx,
} from "./contract";
import type { Input } from "./cardano";
import { slotTime } from "./review";

const errors: Record<number, string> = {
  400: "Check your request and try again.",
  403: "Your session changed. Reconnect Lace.",
  404: "This record isn’t available yet.",
  409: "The draw or wallet changed. Refresh for its latest status.",
  410: "This quote expired. Review a fresh quote.",
  412: "Your Preprod connection needs to be verified again.",
  413: "This request is too large. Try a smaller wallet account.",
  422: "Check your available test ADA in Lace and try again.",
  429: "Too many requests. Wait a moment, then check again.",
  503: "Preprod is unavailable. Check again shortly.",
};
export const localWalletPreview = "Lace is connected. This read-only preview doesn’t verify balances or submit transactions.";
function serviceMessage(status: number, code?: string) {
  if (status === 405 && code === "read_only_preview") return localWalletPreview;
  if (status === 409 && code === "wrong_account")
    return "This account can’t sign for these inputs. Choose a separate participant wallet on Preprod in Lace and reconnect.";
  if (status === 422 && code === "insufficient_collateral")
    return "Lace couldn’t reserve test ADA for this contract action. Check your available balance and try again.";
  if (status === 422 && code === "evaluation_failed")
    return "Preprod couldn’t validate this transaction. Refresh the draw before trying again.";
  if (status === 503 && code === "writes_paused") return "This action is paused. Check the draw again later.";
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
/** Every release this context serves: the current one first, then older pinned ones. */
export function servedIds(ctx: Context): string[] {
  return [ctx.deployment?.id, ...(ctx.legacyDeployments ?? []).map((d) => d.id)].filter((x): x is string => !!x);
}
/**
 * `release`: the deployment the response must name. Default: the current one.
 * A response for any other release is a 412, never silently accepted.
 */
export async function api<T>(
  path: string,
  ctx?: Context,
  body?: unknown,
  key?: string,
  release?: string | null | ((id: string | null) => boolean),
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
      // Preprod quotes and witness submissions include live script evaluation.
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
      const ok =
        typeof release === "function"
          ? release(data.deploymentId)
          : data.deploymentId === (release === undefined ? (ctx.deployment?.id ?? null) : release);
      if (!ok) throw new ServiceError(412);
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
  const legacy = ctx.legacyDeployments ?? [];
  check(
    ctx.identity &&
      preprod(ctx) &&
      ctx.tip &&
      ctx.service &&
      ctx.deploymentId === (ctx.deployment?.id ?? null) &&
      Array.isArray(legacy) &&
      legacy.every(
        (d) =>
          d &&
          ["drain", "recovery"].includes(d.phase) &&
          ["open", "exits", "disabled"].includes(d.writeMode) &&
          !d.capabilities.includes("create"),
      ) &&
      new Set(servedIds(ctx)).size === servedIds(ctx).length &&
      new Set([ctx.deployment?.policy, ...legacy.map((d) => d.policy)].filter(Boolean)).size === servedIds(ctx).length,
    "The service couldn’t verify Cardano Preprod. Signing is unavailable.",
  );
  return ctx;
}

function checkDraw(ctx: Context, draw: Draw) {
  const issue = "The draw record is incomplete or inconsistent. Refresh to check Preprod again.";
  // A draw is checked against the release that holds it, never the current one by default.
  const d = deploymentFor(ctx, draw.deploymentId);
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
      draw.prizeLovelace ===
        String(BigInt(draw.terms.seed) + BigInt(draw.issued) * BigInt(draw.terms.price)) &&
      refPattern.test(draw.stateRef) &&
      (!draw.nodeRef || refPattern.test(draw.nodeRef)),
    issue,
  );
  const close = BigInt(draw.closeSlot);
  check(
    BigInt(draw.sealEnd) === close + BigInt(draw.terms.sealSeconds) &&
      BigInt(draw.refundAt) === close + BigInt(draw.terms.refundSeconds) &&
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
 * Every live draw of every served release, current first. Each release is
 * walked to its last page; a page naming another release, a repeated cursor or
 * an unbounded walk fails visibly instead of truncating the list.
 */
export async function draws(ctx: Context, id?: string) {
  const items: Draw[] = [];
  for (const dep of servedIds(ctx)) {
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({ deploymentId: dep });
      if (cursor) query.set("cursor", cursor);
      const result: { items: Draw[]; nextCursor: string | null } = await api(
        "draws?" + query.toString(),
        ctx,
        undefined,
        undefined,
        dep,
      );
      check(Array.isArray(result.items), "The draw list could not be verified.");
      result.items.forEach((item) => {
        checkDraw(ctx, item);
        check(item.deploymentId === dep, "The draw list mixed releases. Refresh.");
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

/**
 * One draw, from whichever served release holds it. The response must name a
 * served release and the draw must match that release's pin and terms.
 */
export async function draw(ctx: Context, id: string, deploymentId?: string) {
  const served = servedIds(ctx);
  const detail = await api<Draw>("draws/" + id, ctx, undefined, undefined, (dep) =>
    deploymentId ? dep === deploymentId : !!dep && served.includes(dep),
  );
  checkDraw(ctx, detail);
  check(detail.id === id && (!deploymentId || detail.deploymentId === deploymentId));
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
};

export function checkArchivedResult(ctx: Context, value: unknown, release?: string): asserts value is ArchivedResult {
  const item = value as ArchivedResult | null;
  const issue = "A historical result is incomplete or inconsistent. Check again.";
  // Each result is checked against the served release it names (current or older).
  const d = item && typeof item.deploymentId === "string" ? deploymentFor(ctx, item.deploymentId) : null;
  check(
    !!item &&
      !!d &&
      (release === undefined || item.deploymentId === release) &&
      typeof item.id === "string" && drawPattern.test(item.id) &&
      typeof item.reclaimedTxHash === "string" && hashPattern.test(item.reclaimedTxHash) &&
      typeof item.resultTxHash === "string" && hashPattern.test(item.resultTxHash) &&
      typeof item.confirmedAt === "string" &&
      /^\d{4}-\d{2}-\d{2}T/.test(item.confirmedAt) && Number.isFinite(Date.parse(item.confirmedAt)) &&
      Number.isSafeInteger(item.issued) && item.issued >= 0 && item.issued <= d.preset.capacity &&
      typeof item.amountLovelace === "string" && /^(0|[1-9]\d{0,19})$/.test(item.amountLovelace) &&
      (item.outcome === "claimed"
        ? Number.isSafeInteger(item.winner) && item.winner! >= 0 && item.winner! < item.issued &&
          item.amountLovelace === String(BigInt(d.preset.seed) + BigInt(item.issued) * BigInt(d.preset.price))
        : item.winner === undefined && (item.outcome === "closed-empty"
          ? item.issued === 0 && item.amountLovelace === "0"
          : item.outcome === "refunded" && item.issued > 0 &&
            item.amountLovelace === String(BigInt(item.issued) * BigInt(d.preset.price)))),
    issue,
  );
}

/** Confirmed results of every served release, current first; each release's feed is walked to its end. */
export async function archivedResults(ctx: Context) {
  const releases = servedIds(ctx);
  check(releases.length > 0, "No historical deployment is configured.");
  const items: ArchivedResult[] = [];
  const drawIds = new Set<string>();
  for (const release of releases) {
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const params = new URLSearchParams({ deploymentId: release, limit: "25" });
      if (cursor) params.set("cursor", cursor);
      const result: { items: unknown[]; nextCursor: string | null } = await api("results?" + params, ctx, undefined, undefined, release);
      check(
        Array.isArray(result.items) && result.items.length <= 25 &&
          (result.nextCursor === null || (typeof result.nextCursor === "string" && result.nextCursor.length <= 500)),
        "The historical results feed is incomplete. Check again.",
      );
      for (const item of result.items) {
        checkArchivedResult(ctx, item, release);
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
  }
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
        row.ticket < Math.max(0, ...servedIds(ctx).map((id) => deploymentFor(ctx, id)?.preset.capacity ?? 0))))),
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
    // Each position names its release; its policy and bounds are that release's.
    const holder = (p: { deploymentId?: string }) => deploymentFor(ctx, p.deploymentId ?? ctx.deployment?.id);
    for (const receipt of page.receipts) {
      const index = receipt.index;
      const d = holder(receipt);
      check(d, "A position names a release this app does not serve. Refresh.");
      const expected = d.policy + receipt.drawId + "0001" + index.toString(16).padStart(6, "0") + "000001";
      check(
        drawPattern.test(receipt.drawId) &&
          Number.isInteger(index) &&
          index >= 0 &&
          index < d.preset.capacity &&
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
  check(!release || servedIds(ctx).includes(release), "This release is no longer served. Refresh.");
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
