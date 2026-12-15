// The API v1 Manifest and its digest, checked at the service boundary.
//
//   Manifest = {id, policy, scriptHex, factoryHex, factoryUnit, scriptRefs, preset}
//   manifestDigest = SHA-256(UTF-8 compact JSON of Manifest, object keys sorted
//                    recursively, array order preserved)
//
// Mutable deployment state (factoryRef, settingsRef, remainingCreates,
// capabilities, admissionsEnd) is outside the digest. A deployment whose
// fields are malformed, whose reported digest differs from the recomputed one,
// or that differs from the configured release pin is not served: /context
// shows deployment null and writes answer 503.
import { createHash } from "node:crypto";

import { canonicalJson } from "./idempotency.js";
import type { Deployment, Preset } from "./ports.js";
import type { UserAction } from "./schema.js";
import { MAX_TICKETS, USER_ACTIONS } from "./schema.js";

export type Manifest = {
  id: string;
  policy: string;
  scriptHex: string;
  factoryHex: string;
  factoryUnit: string;
  scriptRefs: string[];
  preset: Preset;
};

/** Actions allowed in exits mode (draining a release). */
export const EXIT_ACTIONS: readonly UserAction[] = ["cancel", "claim", "refund", "close", "reclaim", "burnLosing"];

/** hex(UTF-8 "SEALDRAW/v1/factory"): the factory NFT's asset name. */
export const FACTORY_NAME_HEX = Buffer.from("SEALDRAW/v1/factory", "utf8").toString("hex");

const REF = /^[0-9a-f]{64}#(0|[1-9]\d{0,9})$/;
const HASH28 = /^[0-9a-f]{56}$/;
const HASH32 = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9]\d{0,19})$/;
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,128}$/;

const PRESET_STRINGS = ["price", "receiptAda", "seed", "potReserve", "rootReserve"] as const;
const PRESET_INTS = ["capacity", "saleSeconds", "sealSeconds", "refundSeconds", "iterations"] as const;

function presetProblem(p: unknown): string | null {
  if (typeof p !== "object" || p === null || Array.isArray(p)) return "preset is not an object";
  const o = p as Record<string, unknown>;
  const want = new Set<string>(["id", ...PRESET_STRINGS, ...PRESET_INTS]);
  for (const k of Object.keys(o)) if (!want.has(k)) return `preset has unexpected field ${k}`;
  if (typeof o.id !== "string" || !OPAQUE_ID.test(o.id)) return "preset.id";
  for (const k of PRESET_STRINGS) if (typeof o[k] !== "string" || !DECIMAL.test(o[k] as string)) return `preset.${k}`;
  for (const k of PRESET_INTS) if (!Number.isSafeInteger(o[k]) || (o[k] as number) <= 0) return `preset.${k}`;
  return null;
}

export function manifestOf(dep: Deployment): Manifest {
  return {
    id: dep.id,
    policy: dep.policy,
    scriptHex: dep.scriptHex,
    factoryHex: dep.factoryHex,
    factoryUnit: dep.factoryUnit,
    scriptRefs: [...dep.scriptRefs],
    preset: {
      id: dep.preset.id,
      price: dep.preset.price,
      receiptAda: dep.preset.receiptAda,
      seed: dep.preset.seed,
      potReserve: dep.preset.potReserve,
      rootReserve: dep.preset.rootReserve,
      capacity: dep.preset.capacity,
      saleSeconds: dep.preset.saleSeconds,
      sealSeconds: dep.preset.sealSeconds,
      refundSeconds: dep.preset.refundSeconds,
      iterations: dep.preset.iterations,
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
  /** V2: create references the factory instead of spending it; no admission count or deadline. */
  referencedFactory: boolean;
  /** An older pinned release: it takes no new draws, but its open draws run to the end. */
  legacy: boolean;
};

/** Validate an adapter deployment. `pin` is the independently configured release digest, if any. */
export function checkDeployment(dep: Deployment, pin?: string): { ok: true; value: CheckedDeployment } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (typeof dep !== "object" || dep === null) return no("deployment is not an object");
  if (typeof dep.id !== "string" || !OPAQUE_ID.test(dep.id)) return no("id");
  if (typeof dep.policy !== "string" || !HASH28.test(dep.policy)) return no("policy");
  if (dep.scriptHex !== "70" + dep.policy) return no("scriptHex must be 70 + policy");
  if (typeof dep.factoryHex !== "string" || !/^70[0-9a-f]{56}$/.test(dep.factoryHex)) return no("factoryHex");
  if (dep.factoryUnit !== dep.factoryHex.slice(2) + FACTORY_NAME_HEX) return no("factoryUnit must be factory hash + SEALDRAW/v1/factory");
  if (!Array.isArray(dep.scriptRefs) || dep.scriptRefs.length !== 1 || !dep.scriptRefs.every((r) => typeof r === "string" && REF.test(r))) {
    return no("scriptRefs must hold exactly one ref");
  }
  const pp = presetProblem(dep.preset);
  if (pp) return no(pp);
  if (typeof dep.factoryRef !== "string" || !REF.test(dep.factoryRef)) return no("factoryRef");
  const settingsRef = dep.settingsRef ?? null;
  if (settingsRef !== null && (typeof settingsRef !== "string" || !REF.test(settingsRef))) return no("settingsRef");
  const counted = dep.remainingCreates !== undefined || dep.admissionsEnd !== undefined;
  if (counted) {
    // Pilot factory: spent by each create, counts down and expires.
    if (!Number.isSafeInteger(dep.remainingCreates) || dep.remainingCreates! < 0) return no("remainingCreates");
    if (typeof dep.admissionsEnd !== "string" || !DECIMAL.test(dep.admissionsEnd) || BigInt(dep.admissionsEnd) < 86400n) return no("admissionsEnd");
  } else if (dep.preset.capacity !== Number(MAX_TICKETS)) {
    // V2 factory: referenced, never spent, no count or deadline. Its preset
    // names the encoding bound as capacity; a creator may choose less.
    return no("a factory without admissions must declare the encoding bound as capacity");
  }
  if (!Array.isArray(dep.capabilities)) return no("capabilities");
  if (typeof dep.manifestDigest !== "string" || !HASH32.test(dep.manifestDigest)) return no("manifestDigest");

  const manifest = manifestOf(dep);
  const digest = manifestDigest(manifest);
  if (dep.manifestDigest !== digest) return no("manifestDigest does not match the manifest");
  if (pin !== undefined && pin !== digest) return no("manifest differs from the pinned release");

  const advertised = new Set(dep.capabilities);
  const capabilities = USER_ACTIONS.filter((a) => advertised.has(a) && (a !== "create" || settingsRef !== null));
  return { ok: true, value: { dep, manifest, capabilities, settingsRef, referencedFactory: !counted, legacy: false } };
}

/**
 * Phase of an older release, chosen explicitly by the operator (no timer):
 * - "drain": no new draws. Draws already open keep selling until their own
 *   on-chain close; orders already placed can be filled or cancelled; seal
 *   contributions, settlement and every exit continue.
 * - "recovery": as drain, but no new orders. Orders already on chain can
 *   still be filled before their draw closes, or cancelled at any time, so no
 *   paid order is stranded by the switch.
 */
export type LegacyPhase = "drain" | "recovery";

/** Actions an older release never takes, by phase. */
export function legacyRefused(phase: LegacyPhase): readonly UserAction[] {
  return phase === "recovery" ? ["create", "order"] : ["create"];
}

/**
 * The deployments a service serves: the current release plus pinned older
 * releases. A legacy deployment is served only if its digest is pinned, it is
 * not the current one, and no two served deployments share an ID, a draw
 * policy, a factory or a digest. On any collision the legacy entry is
 * dropped, so a stale or duplicated manifest can never alias another release.
 * A legacy release never advertises create.
 */
export function servedDeployments(
  current: CheckedDeployment | null,
  legacy: Deployment[],
  legacyPins: readonly string[],
): CheckedDeployment[] {
  const out: CheckedDeployment[] = current ? [current] : [];
  const pins = new Set(legacyPins);
  for (const dep of legacy) {
    const c = checkDeployment(dep);
    if (!c.ok || !pins.has(c.value.dep.manifestDigest)) continue;
    const v = c.value;
    const clash = out.some(
      (o) => o.dep.id === v.dep.id || o.dep.policy === v.dep.policy || o.dep.factoryHex === v.dep.factoryHex || o.dep.manifestDigest === v.dep.manifestDigest,
    );
    if (clash) continue;
    out.push({ ...v, legacy: true, capabilities: v.capabilities.filter((a) => a !== "create") });
  }
  return out;
}

/** Script addresses and policies of every served deployment other than `own`: none may appear in its transactions. */
export function foreignMarks(own: CheckedDeployment, all: readonly CheckedDeployment[]): { scripts: Set<string>; policies: Set<string> } {
  const scripts = new Set<string>();
  const policies = new Set<string>();
  for (const o of all) {
    if (o.dep.id === own.dep.id) continue;
    scripts.add(o.dep.scriptHex);
    scripts.add(o.dep.factoryHex);
    policies.add(o.dep.policy);
    policies.add(o.dep.factoryHex.slice(2));
  }
  return { scripts, policies };
}
