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
