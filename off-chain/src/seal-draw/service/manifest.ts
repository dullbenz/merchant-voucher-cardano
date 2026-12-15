// The API v1 Manifest of a SealDraw V3 release and its digest, checked at the
// service boundary.
//
//   Manifest = {id, network, policy, scriptHex, factoryHex, factoryUnit,
//               verifierHash, scriptRefs, preset}
//   manifestDigest = SHA-256(UTF-8 compact JSON of Manifest, object keys sorted
//                    recursively, array order preserved)
//
// Mutable deployment state (factoryRef, settingsRef, settings, capabilities)
// is outside the digest. A deployment whose fields are malformed, whose
// reported digest differs from the recomputed one, or that differs from the
// configured release pin is not served: /context shows deployment null and
// writes answer 503.
import { createHash } from "node:crypto";

import { canonicalJson } from "./idempotency.js";
import type { Deployment, Preset } from "./ports.js";
import type { UserAction } from "./schema.js";
import { MAX_TICKETS, USER_ACTIONS } from "./schema.js";

export type Manifest = {
  id: string;
  network: string;
  policy: string;
  scriptHex: string;
  factoryHex: string;
  factoryUnit: string;
  verifierHash: string;
  scriptRefs: string[];
  preset: Preset;
};

/** Actions allowed in exits mode (no new money in). */
export const EXIT_ACTIONS: readonly UserAction[] = ["cancel", "claim", "refund", "close", "reclaim", "burnLosing"];

/** hex(UTF-8 "SEALDRAW/v3/factory"): the factory NFT's asset name. */
export const FACTORY_NAME_HEX = Buffer.from("SEALDRAW/v3/factory", "utf8").toString("hex");

/** Enterprise script address header per network: 0x71 on mainnet, 0x70 on testnets. */
export const SCRIPT_HEADER: Readonly<Record<string, string>> = { mainnet: "71", preprod: "70" };

const REF = /^[0-9a-f]{64}#(0|[1-9]\d{0,9})$/;
const HASH28 = /^[0-9a-f]{56}$/;
const HASH32 = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9]\d{0,19})$/;
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,128}$/;

const PRESET_STRINGS = ["receiptAda", "seed", "potReserve", "rootReserve", "verifyReserve", "minPrice", "maxPrice"] as const;
const PRESET_INTS = ["sealSeconds", "refundSeconds", "iterations", "minSaleSeconds", "maxSaleSeconds", "capacity"] as const;

function presetProblem(p: unknown): string | null {
  if (typeof p !== "object" || p === null || Array.isArray(p)) return "preset is not an object";
  const o = p as Record<string, unknown>;
  const want = new Set<string>(["id", ...PRESET_STRINGS, ...PRESET_INTS]);
  for (const k of Object.keys(o)) if (!want.has(k)) return `preset has unexpected field ${k}`;
  if (typeof o.id !== "string" || !OPAQUE_ID.test(o.id)) return "preset.id";
  for (const k of PRESET_STRINGS) if (typeof o[k] !== "string" || !DECIMAL.test(o[k] as string)) return `preset.${k}`;
  for (const k of PRESET_INTS) if (!Number.isSafeInteger(o[k]) || (o[k] as number) <= 0) return `preset.${k}`;
  if (BigInt(o.minPrice as string) < 1n || BigInt(o.minPrice as string) > BigInt(o.maxPrice as string)) return "preset price bounds";
  if ((o.minSaleSeconds as number) > (o.maxSaleSeconds as number)) return "preset sale bounds";
  if (o.capacity !== Number(MAX_TICKETS)) return "preset.capacity must be the encoding bound";
  return null;
}

export function manifestOf(dep: Deployment): Manifest {
  const p = dep.preset;
  return {
    id: dep.id,
    network: dep.network,
    policy: dep.policy,
    scriptHex: dep.scriptHex,
    factoryHex: dep.factoryHex,
    factoryUnit: dep.factoryUnit,
    verifierHash: dep.verifierHash,
    scriptRefs: [...dep.scriptRefs],
    preset: {
      id: p.id,
      receiptAda: p.receiptAda,
      seed: p.seed,
      potReserve: p.potReserve,
      rootReserve: p.rootReserve,
      verifyReserve: p.verifyReserve,
      minPrice: p.minPrice,
      maxPrice: p.maxPrice,
      sealSeconds: p.sealSeconds,
      refundSeconds: p.refundSeconds,
      iterations: p.iterations,
      minSaleSeconds: p.minSaleSeconds,
      maxSaleSeconds: p.maxSaleSeconds,
      capacity: p.capacity,
    },
  };
}

export function manifestDigest(m: Manifest): string {
  return createHash("sha256").update(canonicalJson(m), "utf8").digest("hex");
}

export type CheckedDeployment = {
  dep: Deployment;
  manifest: Manifest;
  /** Known v1 actions the deployment advertises and the service can serve (create only with a Settings ref). */
  capabilities: UserAction[];
  settingsRef: string | null;
};

/** Validate an adapter deployment. `pin` is the independently configured release digest, if any. */
export function checkDeployment(dep: Deployment, pin?: string): { ok: true; value: CheckedDeployment } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (typeof dep !== "object" || dep === null) return no("deployment is not an object");
  if (typeof dep.id !== "string" || !OPAQUE_ID.test(dep.id)) return no("id");
  const header = SCRIPT_HEADER[dep.network];
  if (!header) return no("network");
  if (typeof dep.policy !== "string" || !HASH28.test(dep.policy)) return no("policy");
  if (dep.scriptHex !== header + dep.policy) return no("scriptHex must be the network's script header + policy");
  if (typeof dep.factoryHex !== "string" || !new RegExp(`^${header}[0-9a-f]{56}$`).test(dep.factoryHex)) return no("factoryHex");
  if (dep.factoryUnit !== dep.factoryHex.slice(2) + FACTORY_NAME_HEX) return no("factoryUnit must be factory hash + SEALDRAW/v3/factory");
  if (typeof dep.verifierHash !== "string" || !HASH28.test(dep.verifierHash)) return no("verifierHash");
  if (dep.id !== `sealdraw-${dep.network}-${dep.factoryHex.slice(2, 18)}`) return no("id must name the network and factory");
  if (
    !Array.isArray(dep.scriptRefs) ||
    dep.scriptRefs.length !== 2 ||
    dep.scriptRefs[0] === dep.scriptRefs[1] ||
    !dep.scriptRefs.every((r) => typeof r === "string" && REF.test(r))
  ) {
    return no("scriptRefs must hold the draw and verifier refs");
  }
  const pp = presetProblem(dep.preset);
  if (pp) return no(pp);
  if (typeof dep.factoryRef !== "string" || !REF.test(dep.factoryRef)) return no("factoryRef");
  const settingsRef = dep.settingsRef ?? null;
  if (settingsRef !== null && (typeof settingsRef !== "string" || !REF.test(settingsRef))) return no("settingsRef");
  if (!Array.isArray(dep.capabilities)) return no("capabilities");
  if (typeof dep.manifestDigest !== "string" || !HASH32.test(dep.manifestDigest)) return no("manifestDigest");

  const manifest = manifestOf(dep);
  const digest = manifestDigest(manifest);
  if (dep.manifestDigest !== digest) return no("manifestDigest does not match the manifest");
  if (pin !== undefined && pin !== digest) return no("manifest differs from the pinned release");

  const advertised = new Set(dep.capabilities);
  const capabilities = USER_ACTIONS.filter((a) => advertised.has(a) && (a !== "create" || settingsRef !== null));
  return { ok: true, value: { dep, manifest, capabilities, settingsRef } };
}
