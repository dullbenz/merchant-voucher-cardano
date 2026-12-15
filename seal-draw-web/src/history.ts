// Read-only record of the retired SealDraw releases on the test network.
// src/history/releases.json is generated from the chain by
// off-chain/scripts/history/snapshot.mjs and bundled at build time: no
// request is made for it, nothing here can be signed, and a mainnet build
// never shows it.
import data from "./history/releases.json";
import { CONFIGURED_OK, NETWORK, type Network } from "./network";

export type PastOutcome = "claimed" | "refunded" | "closed-empty" | "open";
export type PastOutstanding = {
  action: string;
  who: string;
  party: string | null;
  from: string | null;
  until?: string;
  lovelace: string | null;
  receiptIndex?: number;
  utxo: { txHash: string; outputIndex: number } | null;
};
export type PastDraw = {
  id: string;
  release: string;
  manifestDigest: string;
  drawPolicy: string;
  drawAddress: string;
  createTx: string;
  createdAt: string;
  creator: string;
  terms: {
    preset: number;
    priceLovelace: string;
    receiptLovelace: string;
    seedLovelace: string;
    potDepositLovelace: string;
    nodeDepositLovelace: string;
    maxTickets: string;
    iterations: number;
    closeAt: string;
    sealEndAt: string;
    refundFrom: string;
  };
  ticketsIssued: number;
  tickets: { index: number; fillTx: string }[];
  outcome: PastOutcome;
  winnerIndex: number | null;
  claim: { tx: string; receiptIndex: number; prizeLovelace: string; recipient: string; at: string } | null;
  refunds: { tx: string; receiptIndex: number; lovelace: string; recipient: string; at: string }[];
  losingBurns: { tx: string; receiptIndex: number }[];
  cancelledOrders: { tx: string; lovelace: string }[];
  verification: { beginTxs: string[]; discardTxs: string[] };
  settleTx: string | null;
  sweepTx: string | null;
  closeTx: string | null;
  reclaimTx: string | null;
  reclaimLovelace: string | null;
  outstanding: PastOutstanding[];
};
export type PastRelease = {
  release: number;
  name: string;
  id: string;
  manifestDigest: string;
  drawPolicy: string;
  drawAddress: string;
  factory: { hash: string; address: string };
  referenceScript: { txHash: string; outputIndex: number };
  setupTxs: { step: string; txHash: string }[];
  lastActivityHeight: number;
  draws: PastDraw[];
};
export type PastHistory = {
  schema: "seal-draw/history/v1";
  network: "preprod";
  source: string;
  releases: PastRelease[];
};

// Compared with the literal build setting so that a mainnet build drops the
// snapshot from its bundle altogether, not just from view.
const built = import.meta.env?.VITE_SEALDRAW_NETWORK ?? "preprod";
const none: PastHistory = { schema: "seal-draw/history/v1", network: "preprod", source: "", releases: [] };
export const pastHistory: PastHistory = built === "preprod" ? (data as PastHistory) : none;

/** Past releases ran only on the test network: a build for any other network shows none. */
export function showPastReleases(net: Network = NETWORK, configuredOk = CONFIGURED_OK) {
  return configuredOk && net.name === "preprod" && pastHistory.network === net.name;
}

/** Total lovelace paid out by a draw: the prize, or the sum of its refunds. */
export function paidOut(d: PastDraw) {
  return d.claim ? d.claim.prizeLovelace : d.refunds.reduce((sum, r) => sum + BigInt(r.lovelace), 0n).toString();
}
