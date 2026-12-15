// The interfaces the service is wired to. Production implementations (a
// Preprod chain reader, the SealDraw transaction builder, a submitter) are
// written elsewhere; this directory contains none, and the test doubles live
// only in *.test.ts files.
//
// Everything an adapter returns is re-checked at the service boundary
// (./manifest.ts for the deployment, app.ts for draws and built intents); a
// malformed value fails closed (deployment hidden, or a 503) instead of being
// passed to the browser.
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

/** API v1 Preset: decimal-string amounts, integer counts and seconds. */
export type Preset = {
  id: string;
  price: string;
  receiptAda: string;
  seed: string;
  potReserve: string;
  rootReserve: string;
  capacity: number;
  saleSeconds: number;
  sealSeconds: number;
  refundSeconds: number;
  iterations: number;
};

export type Deployment = {
  id: string;
  /** Must equal SHA-256 of the canonical Manifest (checked; a mismatch hides the deployment). */
  manifestDigest: string;
  /** Actions the deployment supports; filtered to known v1 actions by the service. */
  capabilities: string[];
  /** Exact API v1 Preset (the service validates its shape). */
  preset: Preset;
  /** Legacy; ignored. The service accepts only `preset.id` as a create presetId. */
  presetIds?: string[];
  /**
   * Pilot factories count admissions down and expire (both present). A V2
   * factory is referenced, never spent: it has neither (both absent). Mixing
   * the two is malformed and hides the deployment.
   */
  remainingCreates?: number;
  /** Pilot only: admissions expiry as an exclusive slot (decimal string). Served to the browser as ISO time. */
  admissionsEnd?: string;
  /**
   * The unique factory UTxO; a create quote must name it in expectedRefs. A
   * pilot create spends it; a V2 create references it.
   */
  factoryRef: string;
  /** The live authenticated Settings UTxO; without it create is not offered. */
  settingsRef?: string | null;
  /** Draw script hash (28 bytes hex). */
  policy: string;
  /** Draw script address bytes: "70" + policy. */
  scriptHex: string;
  /** Factory script address bytes: "70" + factory script hash. */
  factoryHex: string;
  /** Factory NFT unit: factory script hash + hex("SEALDRAW/v1/factory"). */
  factoryUnit: string;
  /** Exactly one draw reference-script carrier ref. */
  scriptRefs: string[];
};

export type DrawView = {
  id: string;
  deploymentId: string;
  /**
   * The pot ref: the live pot, or for an archived draw the last pot output.
   * Null only when the reader cannot name it; the service then serves the
   * draw without write actions.
   */
  stateRef: string | null;
  facts: DrawFacts;
  /**
   * The remaining API v1 Draw fields: nodeRef?, terms, phase, issued,
   * prizeLovelace, contributions, verification, winner?, historyCursor?,
   * orders?. The service supplies id, deploymentId, stateRef, the slot and
   * time fields, admissibleActions and tip.
   */
  view: Record<string, unknown>;
};

/** Action-specific effects of an included transaction, checked against history. */
export type TxEffects = "verified" | "pending" | "mismatch";

export type TxObservation =
  | {
      kind: "included";
      blockHash: string;
      slot: string;
      depth: number;
      validContract: boolean;
      /** "verified" only after the reader checked the historical outputs; absent = pending. Never inferred from inclusion. */
      effects?: TxEffects;
    }
  | { kind: "not_seen"; tipSlot: string; secondSource: SecondSource | null }
  | { kind: "unavailable"; reason: string };

export interface ChainReader {
  /** Provider identity and a freshly observed tip. Throw if unreachable. */
  identity(): Promise<ChainIdentity>;
  /** The pinned release's deployment, or null when no manifest is configured/live. */
  deployment(): Promise<Deployment | null>;
  /**
   * Older releases that stay readable and signable. They never take a new
   * Create. In the operator's "drain" phase their open draws keep selling until
   * their own close, and fill, seal, proof, settlement and every exit continue;
   * in "recovery" new orders stop too, while placed orders can still be filled
   * or cancelled. Each is served only if its digest is in
   * config.legacyManifestDigests.
   */
  legacyDeployments?(): Promise<Deployment[]>;
  /** Resolve refs as currently unspent outputs; null for spent/unknown. */
  resolveRefs(refs: string[]): Promise<Map<string, ResolvedOutput | null>>;
  /** Flat API v1 Draw records (without tip; the service adds it). */
  listDraws(q: { deploymentId: string; phase?: DrawPhase; cursor?: string; limit: number }): Promise<{
    items: Record<string, unknown>[];
    nextCursor: string | null;
  }>;
  getDraw(deploymentId: string, drawId: string): Promise<DrawView | null>;
  /** API v1 Order[]/Receipt[]/CreatorDraw[]/Tx[]; the service adds deploymentId and asOf and filters actions. */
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
  txStatus(txHash: string, ctx: { validUntil?: string; inputs?: string[]; unsignedTxCbor?: string }): Promise<TxObservation>;
}

export type BuildRequest = IntentParams & {
  deploymentId: string;
  manifestDigest: string;
  expectedRefs: string[];
  /** min(client maxFeeLovelace, service cap). The builder must refuse above it (ApiError fee_cap_exceeded). */
  feeCapLovelace: string;
  window: { lowerSlot: string; upperSlotExclusive: string };
  /** utxoRefs are the bound wallet's spendable refs; reserved collateral is listed only in collateralRefs. */
  wallet: { changeHex: string; receiveHex: string; utxoRefs: string[]; collateralRefs: string[] };
};

/** API v1 Output. Assets exclude lovelace; datumHash is BLAKE2b-256 of the exact inline datum bytes (or the on-chain hash). */
export type Output = { addressHex: string; lovelace: string; assets: Record<string, string>; datumHash?: string };

export type BuiltIntent = {
  bodyHash: string;
  unsignedTxCbor: string;
  /** In body order. */
  requiredSigners: string[];
  /** Spending inputs in body order. */
  inputs: string[];
  /** All outputs in ledger order. */
  outputs: Output[];
  /** Extra keys are dropped by the service; drawId is the new draw for create. */
  expectedEffects: { drawId: string; description: string };
  feeLovelace: string;
  /** "0" (or null) when the body carries no total collateral. */
  totalCollateral: string | null;
  collateralReturn: Output | null;
  /** Signed decimal: wallet outputs minus wallet spending inputs, including attached receipt ADA. */
  walletNet: string;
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
