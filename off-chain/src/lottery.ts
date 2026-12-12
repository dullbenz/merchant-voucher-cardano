import {
  applyParamsToScript,
  builtinByteString,
  type IFetcher,
  integer,
  type ISubmitter,
  resolveScriptHash,
  serializePlutusScript,
  type UTxO,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the LotBill escrow validator
// (spec/lottery.md). No Node-only dependencies, so it is safe to import in a
// browser as well as a backend. The on-chain blueprint is bundled in at build
// time from ../blueprint/plutus.json (scripts/bundle-blueprint.mjs).
//
// This deployment only refunds: the validator has no settlement or payout
// action and is immutable, so no draw created under it can ever select or pay
// a winner.

/** Shown before any create or order signature, and repeated in CLI and README. */
export const REFUND_ONLY_NOTICE =
  "This deployment only refunds. Draws here never select or pay a winner. " +
  "Tickets can only be refunded, from close + 7 days. A future settlement " +
  "would be a new deployment at a different address.";

/**
 * The notice for an instance with the given refund delay: REFUND_ONLY_NOTICE
 * itself for the canonical seven days, and the same words with the delay
 * spelled out for a labeled test instance.
 */
export function refundOnlyNotice(refundDelayMs: number): string {
  if (refundDelayMs === REFUND_DELAY_MS) return REFUND_ONLY_NOTICE;
  const delay =
    refundDelayMs % 86_400_000 === 0
      ? `${refundDelayMs / 86_400_000} days`
      : `${refundDelayMs / 1000} seconds (a short-delay test instance)`;
  return REFUND_ONLY_NOTICE.replace("close + 7 days", `close + ${delay}`);
}

/** Plutus language version the on-chain validator is compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/** The canonical refund delay: seven days. */
export const REFUND_DELAY_MS = 604_800_000;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named.
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/**
 * The Settings instance new draws are gated by: the settings NFT (policy id +
 * hex token name) and the address of the UTxO holding it. See
 * `settingsRefFor` in ./settings.ts.
 */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

/**
 * Where the contracts read the chain and send transactions. Every Mesh
 * provider (BlockfrostProvider, YaciProvider, ...) is both. Give a MeshWallet
 * the same provider object, so a submit clears the UTxO cache the wallet reads.
 */
export type LotBillProvider = IFetcher & ISubmitter;

// Aiken prefixes validator titles with their module name, e.g.
// "lottery.lottery.mint". Match on the "<validator>.<purpose>" suffix so the
// lookup is independent of the file name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The unparameterised lottery validator bundled at build time. Its mint and
 * spend handlers are one script, so either entry gives the same code. Throws
 * if none was bundled: build the on-chain component, then the off-chain one.
 */
export function getBundledLottery(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  const mint = findValidator(bundledBlueprint, "lottery.mint");
  const spend = findValidator(bundledBlueprint, "lottery.spend");
  if (mint !== spend) throw new Error("lottery.mint and lottery.spend differ in the blueprint");
  return mint;
}

/** The validator's parameters, all part of its hash. */
export type LotteryParams = {
  settings: SettingsRef;
  /** 1 for Preprod, 2 for Preview, the devnet's own magic on a devnet. */
  networkMagic: number;
  /** REFUND_DELAY_MS on the canonical instance; a test instance is labeled. */
  refundDelayMs: number;
};

/** One deployed instance: script, policy id (= script hash) and address. */
export type LotteryScripts = {
  script: string;
  policyId: string;
  /** Script payment credential, no stake credential. */
  address: string;
  params: LotteryParams;
};

/** Apply the four parameters to `compiledCode` (the bundled one by default). */
export function lotteryScripts(
  params: LotteryParams,
  networkId: number,
  compiledCode: string = getBundledLottery(),
): LotteryScripts {
  if (!Number.isSafeInteger(params.networkMagic) || params.networkMagic < 0) {
    throw new Error("networkMagic must be a non-negative integer");
  }
  if (!Number.isSafeInteger(params.refundDelayMs) || params.refundDelayMs <= 0) {
    throw new Error("refundDelayMs must be a positive integer");
  }
  const script = applyParamsToScript(
    compiledCode,
    [
      builtinByteString(params.settings.policyId),
      builtinByteString(params.settings.tokenName),
      integer(params.networkMagic),
      integer(params.refundDelayMs),
    ],
    "JSON",
  );
  const policyId = resolveScriptHash(script, LANGUAGE_VERSION);
  const { address } = serializePlutusScript(
    { code: script, version: LANGUAGE_VERSION },
    undefined,
    networkId,
  );
  return { script, policyId, address, params };
}

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}
