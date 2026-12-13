// The interfaces the service is wired to. Production implementations (a
// Preprod chain reader, the Steel Draw transaction builder, a submitter) are
// written elsewhere; this directory contains none, and the test doubles live
// only in *.test.ts files.
import type { ChainIdentity } from "./identity.js";
import type { SecondSource } from "./lifecycle.js";
import type { DrawPhase, IntentParams } from "./schema.js";
import type { DrawFacts } from "./validity.js";

export interface Clock {
  nowMs(): number;
}

/** A currently unspent output as the backend resolved it. */
export type ResolvedOutput = {
  addressHex: string;
  /** Canonical value digest derived by the backend (same scheme the client uses). */
  valueDigest: string;
  lovelace: string;
  /** True when the value is lovelace only (collateral-eligible). */
  adaOnly: boolean;
};

export type Deployment = {
  id: string;
  manifestDigest: string;
  capabilities: string[];
  preset: unknown;
  presetIds: string[];
  remainingCreates: number;
  /** Admissions expiry as an exclusive slot (decimal string). */
  admissionsEnd: string;
  /** The live unique factory UTxO; a create quote must name it in expectedRefs. */
  factoryRef: string;
};

export type DrawView = {
  id: string;
  deploymentId: string;
  /** Current root/pot state ref, or null when no live state output exists. */
  stateRef: string | null;
  facts: DrawFacts;
  /** The remaining /draws/:id fields: terms, phase, issued, prizeLovelace, contributions, verification, winner?, historyCursor. */
  view: Record<string, unknown>;
};

export type TxObservation =
  | { kind: "included"; blockHash: string; slot: string; depth: number; validContract: boolean; effects?: unknown }
  | { kind: "not_seen"; tipSlot: string; secondSource: SecondSource | null }
  | { kind: "unavailable"; reason: string };

export interface ChainReader {
  /** Provider identity and a freshly observed tip. Throw if unreachable. */
  identity(): Promise<ChainIdentity>;
  /** The pinned release's deployment, or null when no manifest is configured/live. */
  deployment(): Promise<Deployment | null>;
  /** Resolve refs as currently unspent outputs; null for spent/unknown. */
  resolveRefs(refs: string[]): Promise<Map<string, ResolvedOutput | null>>;
  listDraws(q: { deploymentId: string; phase?: DrawPhase; cursor?: string; limit: number }): Promise<{
    items: unknown[];
    nextCursor: string | null;
  }>;
  getDraw(deploymentId: string, drawId: string): Promise<DrawView | null>;
  positions(q: { deploymentId: string | null; addressesHex: string[]; cursor?: string }): Promise<{
    orders: unknown[];
    receipts: unknown[];
    creatorDraws: unknown[];
    past: unknown[];
    nextCursor: string | null;
  }>;
  /**
   * Observe a transaction by its original hash. For a hash the service
   * tracks, `ctx` carries its validity bound and inputs so the reader can
   * consult a second synchronized source once the tip passes validUntil.
   */
  txStatus(txHash: string, ctx: { validUntil?: string; inputs?: string[] }): Promise<TxObservation>;
}

export type BuildRequest = IntentParams & {
  deploymentId: string;
  manifestDigest: string;
  expectedRefs: string[];
  /** min(client maxFeeLovelace, service cap). The builder must refuse above it (ApiError fee_cap_exceeded). */
  feeCapLovelace: string;
  window: { lowerSlot: string; upperSlotExclusive: string };
  wallet: { changeHex: string; receiveHex: string; utxoRefs: string[]; collateralRefs: string[] };
};

export type BuiltIntent = {
  bodyHash: string;
  unsignedTxCbor: string;
  requiredSigners: string[];
  inputs: string[];
  outputs: unknown[];
  expectedEffects: unknown;
  feeLovelace: string;
  totalCollateral: string | null;
  collateralReturn: unknown | null;
  walletNet: unknown;
};

export interface TxBuilder {
  /**
   * Build and strictly evaluate the unsigned body inside `window`. It must
   * re-verify every expected/spending/collateral ref, the action's phase and
   * the exact terms from the manifest and chain. Throw ApiError for
   * deterministic refusals (422 insufficient_inputs/insufficient_collateral/
   * evaluation_failed/fee_cap_exceeded, 409 contention with latestRef,
   * 409 wrong_phase); anything else is treated as a 503.
   */
  build(req: BuildRequest): Promise<BuiltIntent>;
  /**
   * Verify the witness set against the stored body (expected keys, body hash)
   * and assemble the exact stored transaction. Never alters the body.
   */
  assemble(req: {
    bodyHash: string;
    unsignedTxCbor: string;
    requiredSigners: string[];
    witnessSetCbor: string;
  }): Promise<{ ok: true; txHash: string; signedTxCbor: string } | { ok: false; reason: string }>;
}

export type SubmitOutcome =
  | { kind: "accepted" }
  /** Explicit ledger rejection (the ledger said no). */
  | { kind: "rejected"; reason: string }
  /** Timeout, connection loss, ambiguous response: the transaction may have been sent. */
  | { kind: "unknown"; reason: string };

export interface Submitter {
  submit(signedTxCbor: string, txHash: string): Promise<SubmitOutcome>;
}

export type LogEvent = {
  requestId: string;
  method: string;
  /** Route template, never the raw path (no IDs/hashes). */
  route: string;
  status: number;
  ms: number;
  code?: string;
  action?: string;
};
