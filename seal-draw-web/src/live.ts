import type { Draw } from "./contract";

// Orders on chain that are not yet tickets: they reserve funds until a fill
// turns them into a receipt, so they are never counted as issued tickets.
export function pendingOrders(d: Pick<Draw, "orders">): number {
  return d.orders?.filter((o) => o.actions.includes("fill")).length ?? 0;
}

// Changes when one of the wallet's transactions newly confirms, so the draw
// view can refresh at once instead of waiting for the next interval.
export function confirmedKey<T extends { txHash: string }>(items: T[], isConfirmed: (t: T) => boolean): string {
  return items
    .filter(isConfirmed)
    .map((t) => t.txHash)
    .sort()
    .join(",");
}

// Phases change at fixed times (sale close, seal end, refund opening), but
// only the chain decides the new phase. Return the next such time still
// ahead, so the view can re-read the chain just after it instead of
// showing a stale phase until the next interval.
export function nextBoundary(
  draws: Pick<Draw, "closeTime" | "sealEndTime" | "refundTime">[],
  now: number,
): number | null {
  let next: number | null = null;
  for (const d of draws)
    for (const t of [d.closeTime, d.sealEndTime, d.refundTime]) {
      const at = Date.parse(t);
      if (Number.isFinite(at) && at > now && (next === null || at < next)) next = at;
    }
  return next;
}
