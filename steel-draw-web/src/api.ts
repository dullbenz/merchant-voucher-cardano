import { check, hashPattern, preprod, type Context, type Draw, type Positions, type Tx } from "./contract";

const errors: Record<number, string> = {
  400: "Check your request and try again.",
  403: "Your session changed. Reconnect Lace.",
  404: "This record isn’t available yet.",
  409: "The draw or wallet changed. Refresh for its latest status.",
  410: "This quote expired. Review a fresh quote.",
  412: "Your Preprod connection needs to be verified again.",
  413: "This request is too large. Try a smaller wallet account.",
  422: "Check your spendable balance and collateral in Lace.",
  429: "Too many requests. Wait a moment, then check again.",
  503: "Preprod is unavailable. Check again shortly.",
};
export class ServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super(errors[status] || "We couldn’t reach Steel Draw. Check your connection and try again.");
  }
}
type Envelope = { apiVersion: number; deploymentId: string | null; requestId: string };
export async function api<T>(
  path: string,
  ctx?: Context,
  body?: unknown,
  key?: string,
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
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new ServiceError(response.status, data?.code);
    if (data?.apiVersion !== 1 || (ctx && data.deploymentId !== ctx.deployment?.id))
      throw new ServiceError(412);
    return data;
  } catch (err) {
    if (err instanceof ServiceError) throw err;
    throw new ServiceError(0);
  }
}

export async function context() {
  const ctx = await api<Context>("context");
  check(
    ctx.identity && preprod(ctx) && ctx.deploymentId === (ctx.deployment?.id ?? null),
    "The service couldn’t verify Cardano Preprod. Signing is unavailable.",
  );
  return ctx;
}

export async function draws(ctx: Context, id?: string) {
  const items: Draw[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const result: { items: Draw[]; nextCursor: string | null } = await api(
      "draws" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""),
      ctx,
    );
    items.push(...result.items);
    cursor = result.nextCursor;
    if (cursor) {
      check(!seen.has(cursor) && seen.size < 50);
      seen.add(cursor);
    }
  } while (cursor);
  if (id) {
    const detail = await api<Draw>("draws/" + id, ctx);
    return [detail, ...items.filter((d) => d.id !== id)];
  }
  return items;
}
export async function positions(ctx: Context, bindingId: string) {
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
    result.orders.push(...page.orders);
    result.receipts.push(...page.receipts);
    result.creatorDraws.push(...page.creatorDraws);
    result.past.push(...page.past);
    result.asOf = page.asOf;
    result.nextCursor = page.nextCursor;
    if (page.nextCursor) {
      check(!seen.has(page.nextCursor) && seen.size < 50);
      seen.add(page.nextCursor);
    }
  } while (result.nextCursor);
  return result;
}

export async function refreshTx(ctx: Context, tracked: Tx) {
  check(hashPattern.test(tracked.txHash));
  const current = await api<Tx>("tx/" + tracked.txHash, ctx);
  check(
    current.txHash === tracked.txHash &&
      current.action === tracked.action &&
      current.drawId === tracked.drawId,
  );
  return current;
}
