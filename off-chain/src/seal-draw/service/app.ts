// The SealDraw API v1 request handler: `createApp(deps)` returns a
// node:http handler for /api/v1. Chain reading, transaction building and
// submission are injected (./ports.ts); this module never talks to a chain.
// Canonical contract: spec/seal-draw-api-v1.md.
//
// Fail closed: unless the injected chain identity is exactly the pinned
// Preprod (magic, system start, pinned block hash) every write route — and
// every chain-derived read — answers 503, and /context reports
// identity.ok = false. A deployment whose manifest does not hash to its
// digest (or to the configured release pin) is not served. A configured
// network other than preprod refuses to start. Mutations require Origin ==
// the configured origin, a live session cookie and its CSRF token. Every
// body carries apiVersion 1, requestId and deploymentId (string or null).
// Responses are no-store. The log hook receives only request ID, method,
// route template, status, latency, error code and action: never bodies,
// witnesses, addresses or nonces. There are no fixture or mock routes.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { observe, deliverOnce } from "./delivery.js";
import { ApiError, toApiError } from "./errors.js";
import { canonicalJson, Idempotency, payloadDigest } from "./idempotency.js";
import { isPinnedPreprod, PREPROD, slotToIso, slotToPosix, type ChainIdentity } from "./identity.js";
import { isLiveUnsigned, newTrack, transition, v1Effects, v1Recovery, v1Status } from "./lifecycle.js";
import {
  checkDeployment,
  EXIT_ACTIONS,
  foreignMarks,
  legacyRefused,
  servedDeployments,
  type CheckedDeployment,
  type LegacyPhase,
} from "./manifest.js";
import type { BuiltIntent, ChainReader, Clock, DrawView, LogEvent, Output, Submitter, TxBuilder } from "./ports.js";
import { enforceLiveIntentCap, PILOT_LIMITS, TokenBuckets, type BucketSpec } from "./ratelimit.js";
import * as schema from "./schema.js";
import {
  CSRF_HEADER,
  MAX_SCAN_PAGES,
  parseCookie,
  SESSION_COOKIE,
  sessionCookie,
  Sessions,
  type BindingData,
  type ScanHeader,
  type Session,
  type WalletScan,
} from "./session.js";
import { persistSignedAndOutbox, type IntentRecord, type JobRecord, type ServiceStore } from "./store.js";
import { admissibleActions, quoteWindow, QUOTE_TTL_SLOTS, type Action, type DrawFacts } from "./validity.js";

export const API_VERSION = 1;
export const PREFIX = "/api/v1";
/** Per-user-action network fee ceiling (2 tADA), proposed in the contract. */
export const USER_FEE_CAP_LOVELACE = 2_000_000n;
/** A tip whose slot time is older than this is not fresh enough to quote or write. */
export const MAX_TIP_AGE_MS = 300_000;

export type WriteMode = "open" | "exits" | "disabled";
export type WorkerStatus = "online" | "paused" | "unknown";

export type AppConfig = {
  network: string;
  /** Exact product origin, e.g. "https://draw.example". Must be https. */
  origin: string;
  /** Extra deployment IDs readable through /draws?deploymentId= (older live releases). */
  deploymentAllowlist?: string[];
  /** Independent release pin: the expected manifest digest. A different manifest is not served. */
  manifestDigest?: string;
  /**
   * Digests of older releases that stay served for exits only. A legacy
   * deployment the reader returns is served only if its digest is listed here.
   */
  legacyManifestDigests?: string[];
};

export type AppDeps = {
  config: AppConfig;
  chain: ChainReader;
  builder: TxBuilder;
  submitter: Submitter;
  clock: Clock;
  store: ServiceStore;
  walletHistory?: (addressesHex: string[]) => Promise<{ state: string; rows: unknown[] }>;
  /** Worker heartbeat. Legacy "running"/"absent" map to "online"/"unknown". */
  workerStatus?: () => WorkerStatus | "running" | "absent";
  /** Operator write mode: "exits" drains a release (exit actions only). Default "open". */
  writeMode?: () => WriteMode;
  /**
   * Operator phase of each older pinned release (manifest.ts LegacyPhase).
   * Default "drain": no new draws, open draws run to their own close.
   */
  legacyPhase?: (deploymentId: string) => LegacyPhase;
  /**
   * Whether a release may take new draws now (for example: its operator
   * worker is online). False removes only `create`; orders, fills,
   * settlement and every exit are unaffected. Absent means no gate.
   */
  createGate?: (deploymentId: string) => boolean;
  log?: (e: LogEvent) => void;
  limits?: { reads?: BucketSpec; builds?: BucketSpec; writes?: BucketSpec; liveUnsigned?: number };
  sessions?: Sessions;
};

type Ctx = {
  req: IncomingMessage;
  res: ServerResponse;
  requestId: string;
  now: number;
  url: URL;
  route: string;
  action?: string;
  /** For the error envelope: the deployment the request was about, once known. */
  deploymentId: string | null;
  headers: Record<string, string>;
};

type Reply = { status: number; body: unknown; headers?: Record<string, string> };

const USER_ACTIONS_FOR_DRAW: Action[] = ["order", "contribute", "claim", "refund", "close", "reclaim", "burnLosing"];

const HASH28 = /^[0-9a-f]{56}$/;
const HASH32 = /^[0-9a-f]{64}$/;
const HEX = /^(?:[0-9a-f]{2})+$/;
const DECIMAL = /^(0|[1-9]\d*)$/;
const SIGNED_DECIMAL = /^(0|-?[1-9]\d*)$/;
const REF = /^[0-9a-f]{64}#(0|[1-9]\d{0,9})$/;
const UNIT = /^[0-9a-f]{56}(?:[0-9a-f]{2}){0,32}$/;
const DRAW_ID = /^[0-9a-f]{48}$/;

/**
 * Positions cursor across releases: the first 16 hex of the release's pinned
 * manifest digest, "_", then the reader's own cursor in base64url. It fits the
 * v1 opaque-ID grammar ([A-Za-z0-9_-]{1,128}); a reader cursor too long to fit
 * is a service error, never truncated.
 */
export function encodePositionsCursor(digest: string, inner: string): string {
  const out = `${digest.slice(0, 16)}_${Buffer.from(inner, "utf8").toString("base64url")}`;
  if (!HASH32.test(digest) || inner.length === 0 || out.length > 128) throw new Error("reader cursor does not fit a positions cursor");
  return out;
}

export function decodePositionsCursor(cursor: string): { digest: string; inner: string } {
  const m = /^([0-9a-f]{16})_([A-Za-z0-9_-]+)$/.exec(cursor);
  const inner = m ? Buffer.from(m[2]!, "base64url").toString("utf8") : "";
  if (!m || inner.length === 0 || Buffer.from(inner, "utf8").toString("base64url") !== m[2]) {
    throw new ApiError("malformed", "Unknown positions cursor. Reload positions from the first page.");
  }
  return { digest: m[1]!, inner };
}

export function createApp(deps: AppDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  if (deps.config.network !== PREPROD.network) {
    throw new Error(`SealDraw service: network "${deps.config.network}" is not supported; only preprod`);
  }
  let origin: URL;
  try {
    origin = new URL(deps.config.origin);
  } catch {
    throw new Error("SealDraw service: config.origin is not a URL");
  }
  if (origin.protocol !== "https:" || origin.origin !== deps.config.origin) {
    throw new Error("SealDraw service: config.origin must be an exact https origin");
  }
  if (deps.config.manifestDigest !== undefined && !HASH32.test(deps.config.manifestDigest)) {
    throw new Error("SealDraw service: config.manifestDigest must be 64 lowercase hex");
  }
  const legacyPins = deps.config.legacyManifestDigests ?? [];
  if (!legacyPins.every((d) => HASH32.test(d)) || legacyPins.includes(deps.config.manifestDigest ?? "")) {
    throw new Error("SealDraw service: config.legacyManifestDigests must be distinct 64-hex digests other than the current pin");
  }

  const { chain, builder, store, clock } = deps;
  const sessions = deps.sessions ?? new Sessions();
  const reads = new TokenBuckets(deps.limits?.reads ?? PILOT_LIMITS.readsPerIp);
  const builds = new TokenBuckets(deps.limits?.builds ?? PILOT_LIMITS.buildsPerSession);
  const writes = new TokenBuckets(deps.limits?.writes ?? PILOT_LIMITS.writesPerSession);
  const liveCap = deps.limits?.liveUnsigned ?? PILOT_LIMITS.liveUnsignedPerSession;
  const idem = new Idempotency(store, () => new Date(clock.nowMs()).toISOString());
  const iso = (ms: number) => new Date(ms).toISOString();

  /** The v1 transport fields every body carries. */
  function env(ctx: Ctx, deploymentId: string | null) {
    ctx.deploymentId = deploymentId;
    return { apiVersion: API_VERSION, requestId: ctx.requestId, deploymentId };
  }

  // ---- guards -------------------------------------------------------------------

  async function trusted(): Promise<ChainIdentity> {
    let id: ChainIdentity;
    try {
      id = await chain.identity();
    } catch {
      throw new ApiError("chain_unavailable", "The chain provider is unavailable; writes are paused.");
    }
    if (!isPinnedPreprod(id)) throw new ApiError("chain_untrusted", "The chain provider is not the pinned Preprod network; writes are disabled.");
    if (!tipFresh(id)) throw new ApiError("chain_stale", "The chain tip is stale; writes are paused until it is fresh.");
    return id;
  }

  function tipFresh(id: ChainIdentity): boolean {
    try {
      const tipMs = Number(slotToPosix(BigInt(id.tip.slot))) * 1000;
      return clock.nowMs() - tipMs <= MAX_TIP_AGE_MS;
    } catch {
      return false;
    }
  }

  function clientIp(ctx: Ctx): string {
    return ctx.req.socket.remoteAddress ?? "unknown";
  }

  /** Origin, content type, session and CSRF. `charge` takes a token from the per-session write quota. */
  function mutation(ctx: Ctx, charge = true): Session {
    if (ctx.req.headers.origin !== deps.config.origin) throw new ApiError("origin_mismatch", "Cross-origin request refused.");
    const ct = ctx.req.headers["content-type"] ?? "";
    if (!/^application\/json(\s*;\s*charset=utf-8)?$/i.test(ct)) throw new ApiError("malformed", "Content-Type must be application/json");
    const cookie = parseCookie(ctx.req.headers.cookie, SESSION_COOKIE);
    const csrf = ctx.req.headers[CSRF_HEADER];
    const s = sessions.requireMutation(cookie, typeof csrf === "string" ? csrf : undefined, ctx.now);
    if (charge) writes.enforce(s.id, ctx.now, "requests");
    return s;
  }

  function readSession(ctx: Ctx): Session | undefined {
    return sessions.get(parseCookie(ctx.req.headers.cookie, SESSION_COOKIE), ctx.now);
  }

  async function body(ctx: Ctx): Promise<unknown> {
    return schema.parseJson(await readBody(ctx.req, schema.MAX_BODY_BYTES));
  }

  // ---- deployment, write mode, actions --------------------------------------------

  /** The served deployment: null when none is live or it fails the manifest checks. Throws if the reader fails. */
  async function loadDeployment(): Promise<CheckedDeployment | null> {
    const dep = await chain.deployment();
    if (!dep) return null;
    const c = checkDeployment(dep, deps.config.manifestDigest);
    return c.ok ? c.value : null;
  }

  async function loadDeploymentOrNull(): Promise<CheckedDeployment | null> {
    try {
      return await loadDeployment();
    } catch {
      return null;
    }
  }

  /**
   * Every served deployment: the current release first, then pinned older
   * releases. With older releases pinned, the current release fails closed on
   * its own: if its reader errors, it is not served, and the older releases
   * keep serving their open draws, settlement, exits and in-flight intents.
   * Without older releases, a reader error propagates as before.
   */
  async function loadServed(): Promise<CheckedDeployment[]> {
    if (legacyPins.length === 0 || !chain.legacyDeployments) {
      const current = await loadDeployment();
      return current ? [current] : [];
    }
    const [current, legacy] = await Promise.all([loadDeploymentOrNull(), chain.legacyDeployments()]);
    return servedDeployments(current, legacy, legacyPins);
  }

  async function loadServedOrEmpty(): Promise<CheckedDeployment[]> {
    try {
      return await loadServed();
    } catch {
      return [];
    }
  }

  /**
   * The served deployment a request names. Writes are routed only by this
   * pinned ID; a release that changed since the client loaded it is refused.
   */
  async function requireDeployment(deploymentId: string, all?: CheckedDeployment[]): Promise<CheckedDeployment> {
    let served: CheckedDeployment[];
    try {
      served = all ?? (await loadServed());
    } catch {
      throw new ApiError("chain_unavailable", "Could not read the release manifest.");
    }
    if (served.length === 0) throw new ApiError("blueprint_unavailable", "No verified release manifest is live; writes are disabled.");
    const c = served.find((x) => x.dep.id === deploymentId);
    if (!c) throw new ApiError("release_digest_changed", "The release changed. Reload to see the current deployment.");
    return c;
  }

  /** Refuse a transaction that touches another served release's scripts or tokens. */
  function requireSingleEra(c: CheckedDeployment, served: readonly CheckedDeployment[], outs: Output[], inputAddresses: string[]): void {
    const { scripts, policies } = foreignMarks(c, served);
    const touches =
      inputAddresses.some((a) => scripts.has(a)) ||
      outs.some((o) => scripts.has(o.addressHex) || Object.keys(o.assets).some((u) => policies.has(u.slice(0, 56))));
    if (touches) throw new ApiError("release_digest_changed", "This transaction mixes two SealDraw releases. Reload and build again.");
  }

  function modeFor(fresh: boolean, c: CheckedDeployment | null): WriteMode {
    if (!fresh || !c) return "disabled";
    return deps.writeMode?.() ?? "open";
  }

  function phaseOf(c: CheckedDeployment): LegacyPhase {
    const p = deps.legacyPhase?.(c.dep.id) ?? "drain";
    // Anything but an explicit "recovery" keeps the release draining.
    return p === "recovery" ? "recovery" : "drain";
  }

  /** Actions a user may take now: advertised, permitted by the write mode and, for an older release, by its phase. */
  function allowedActions(mode: WriteMode, c: CheckedDeployment | null): Action[] {
    if (!c || mode === "disabled") return [];
    const refused: readonly string[] = [...(c.legacy ? legacyRefused(phaseOf(c)) : []), ...(createOpen(c) ? [] : ["create"])];
    return c.capabilities.filter((a) => !refused.includes(a) && (mode !== "exits" || EXIT_ACTIONS.includes(a)));
  }

  function createOpen(c: CheckedDeployment): boolean {
    if (!deps.createGate) return true;
    try {
      return deps.createGate(c.dep.id) === true;
    } catch {
      return false;
    }
  }

  function requireWritable(c: CheckedDeployment, action: schema.UserAction): void {
    const mode = modeFor(true, c);
    if (mode === "disabled") throw new ApiError("writes_paused", "Writes are disabled for this release.");
    if (c.legacy && action === "create") {
      throw new ApiError("writes_paused", "This earlier release takes no new draws. Create draws on the current release.");
    }
    if (c.legacy && legacyRefused(phaseOf(c)).includes(action)) {
      throw new ApiError("writes_paused", "This earlier release is in recovery: no new orders. Fills of placed orders, settlement and every exit continue.");
    }
    if (!c.capabilities.includes(action)) throw new ApiError("action_unavailable", `This release does not offer ${action}.`);
    if (action === "create" && !createOpen(c)) {
      throw new ApiError("writes_paused", "New draws are paused until this release's operator worker is ready. Orders, fills and every exit continue.");
    }
    if (mode === "exits" && !EXIT_ACTIONS.includes(action)) {
      throw new ApiError("writes_paused", "This release is closing: only cancel, claim, refund, close, reclaim and receipt cleanup remain.");
    }
  }

  function workerStatus(): WorkerStatus {
    const w = deps.workerStatus?.();
    return w === "online" || w === "running" ? "online" : w === "paused" ? "paused" : "unknown";
  }

  function wireDeployment(c: CheckedDeployment) {
    const out: Record<string, unknown> = {
      ...c.manifest,
      manifestDigest: c.dep.manifestDigest,
      capabilities: c.capabilities,
      factoryRef: c.dep.factoryRef,
      factoryMode: c.referencedFactory ? "referenced" : "counted",
    };
    if (!c.referencedFactory) {
      out.remainingCreates = c.dep.remainingCreates;
      // ISO: the browser compares it to the factory datum's POSIX deadline.
      out.admissionsEnd = slotToIso(BigInt(c.dep.admissionsEnd!));
    }
    if (c.settingsRef) out.settingsRef = c.settingsRef;
    return out;
  }

  function filterActions(list: unknown, allowed: Action[]): Action[] {
    return Array.isArray(list) ? (list.filter((a) => typeof a === "string" && allowed.includes(a as Action)) as Action[]) : [];
  }

  // ---- routes -------------------------------------------------------------------

  async function context(ctx: Ctx): Promise<Reply> {
    reads.enforce(clientIp(ctx), ctx.now, "reads");
    let session = readSession(ctx);
    if (!session) {
      session = sessions.start(ctx.now);
      ctx.headers["Set-Cookie"] = sessionCookie(session.id);
    }
    ctx.headers["X-CSRF-Token"] = session.csrf;

    let id: ChainIdentity;
    try {
      id = await chain.identity();
    } catch {
      throw new ApiError("chain_unavailable", "The chain provider is unavailable.");
    }
    const ok = isPinnedPreprod(id);
    const fresh = ok && tipFresh(id);
    const served = ok ? await loadServedOrEmpty() : [];
    const c = served.find((x) => !x.legacy) ?? null;
    const legacy = served.filter((x) => x.legacy);
    const body: Record<string, unknown> = {
      ...env(ctx, c?.dep.id ?? null),
      csrfToken: session.csrf,
      identity: { ok, magic: id.magic, systemStart: id.systemStart, pinnedBlock: id.pinnedBlock?.hash ?? "" },
      tip: id.tip,
      // Create is advertised only while the release's own worker is ready.
      deployment: c && { ...wireDeployment(c), capabilities: allowedActions("open", c) },
      service: { fresh, writeMode: modeFor(fresh, c), workerStatus: workerStatus() },
    };
    if (legacy.length > 0) {
      body.legacyDeployments = legacy.map((l) => ({
        ...wireDeployment(l),
        capabilities: allowedActions("open", l),
        writeMode: modeFor(fresh, l),
        phase: phaseOf(l),
      }));
    }
    return { status: 200, body };
  }

  // ---- wallet check ---------------------------------------------------------------

  function scanSummary(scan: WalletScan) {
    const entries = [...scan.entries.entries()];
    const matchedRefs = entries.filter(([, e]) => e.matched).map(([r]) => r);
    let available = 0n;
    for (const [r, e] of entries) if (e.matched && !scan.collateralRefs.has(r)) available += BigInt(e.lovelace);
    const collateral = [...scan.collateralRefs];
    const collateralReady =
      collateral.length > 0 &&
      collateral.every((r) => {
        const e = scan.entries.get(r);
        return !!e && e.matched && e.adaOnly;
      });
    const networkState =
      entries.length === 0 ? "awaitingFunding" : !scan.conflict && entries.every(([, e]) => e.matched) ? "verified" : "unverified";
    return {
      matchedRefs,
      verifiedAvailable: available.toString(),
      collateralState: collateralReady ? ("ready" as const) : ("missing" as const),
      collateralReady,
      networkState: networkState as "verified" | "awaitingFunding" | "unverified",
    };
  }

  function snapshotDigest(scan: WalletScan): string {
    const utxos = [...scan.entries.entries()].map(([r, e]) => [r, e.addressHex, e.valueDigest]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1));
    return payloadDigest({ header: scan.header, utxos, collateralRefs: [...scan.collateralRefs].sort() });
  }

  async function walletCheck(ctx: Ctx): Promise<Reply> {
    // One write token per scan: continuation pages present a server-issued
    // one-time cursor and are bounded by MAX_SCAN_PAGES instead.
    const s = mutation(ctx, false);
    const b = schema.walletCheck(await body(ctx));
    let scan: WalletScan | undefined;
    if (b.cursor !== undefined) {
      scan = sessions.takeScan(s.id, b.cursor, ctx.now);
      if (!scan) throw new ApiError("binding_stale", "The earlier wallet page expired. Check the wallet again from the start.");
    } else {
      writes.enforce(s.id, ctx.now, "requests");
    }
    const id = await trusted();
    const c = await loadDeploymentOrNull();
    const base = { ...env(ctx, c?.dep.id ?? null), tip: id.tip };

    if (b.networkId !== 0 || (b.magic !== undefined && b.magic !== PREPROD.magic)) {
      sessions.revokeAll(s.id);
      sessions.dropScans(s.id);
      throw new ApiError("network_unverified", "Lace is not on Preprod (network ID 0, magic 1). Switch networks and reconnect.");
    }
    const header: ScanHeader = { networkId: b.networkId, changeHex: b.changeHex, receiveHex: b.receiveHex };
    if (b.magic !== undefined) header.magic = b.magic;
    if (scan) {
      if (canonicalJson(scan.header) !== canonicalJson(header)) {
        sessions.revokeAll(s.id);
        sessions.dropScans(s.id);
        throw new ApiError("wrong_account", "The wallet changed during the check. Check the wallet again.");
      }
    } else {
      scan = sessions.startScan(s.id, header, ctx.now);
    }
    scan.pages += 1;
    if (scan.pages > MAX_SCAN_PAGES) {
      sessions.dropScans(s.id);
      throw new ApiError("body_too_large", `This wallet has more than ${MAX_SCAN_PAGES * schema.MAX_UTXO_PAGE} outputs. Use a smaller account.`);
    }

    const fresh = [];
    for (const u of b.utxos) {
      const seen = scan.entries.get(u.ref);
      if (!seen) fresh.push(u);
      else if (seen.addressHex !== u.addressHex || seen.valueDigest !== u.valueDigest) scan.conflict = true;
    }
    const resolved = fresh.length > 0 ? await chain.resolveRefs(fresh.map((u) => u.ref)) : new Map();
    for (const u of fresh) {
      const r = resolved.get(u.ref) ?? null;
      scan.entries.set(u.ref, {
        addressHex: u.addressHex,
        valueDigest: u.valueDigest,
        matched: !!r && r.addressHex === u.addressHex && r.valueDigest === u.valueDigest,
        lovelace: r && DECIMAL.test(r.lovelace) ? r.lovelace : "0",
        adaOnly: !!r && r.adaOnly === true,
      });
    }
    for (const r of b.collateralRefs) scan.collateralRefs.add(r);

    const sum = scanSummary(scan);
    const final = b.finalPage ?? b.utxos.length < schema.MAX_UTXO_PAGE;
    const shared = { matchedRefs: sum.matchedRefs, verifiedAvailable: sum.verifiedAvailable, collateralState: sum.collateralState };
    if (!final) {
      const nextCursor = sessions.parkScan(scan);
      return { status: 200, body: { ...base, bindingId: null, expiresAt: null, networkState: "unverified", ...shared, complete: false, nextCursor } };
    }
    if (sum.networkState !== "verified") {
      // An empty or mismatched snapshot never authorizes spending; it also ends any earlier binding.
      sessions.revokeAll(s.id);
      return { status: 200, body: { ...base, bindingId: null, expiresAt: null, networkState: sum.networkState, ...shared, complete: true, nextCursor: null } };
    }

    const digest = snapshotDigest(scan);
    const collateral = new Set(scan.collateralRefs);
    let binding = sessions.identical(s.id, digest, ctx.now);
    if (binding) {
      binding = sessions.extend(binding.id, ctx.now + sessions.bindingTtlMs)!;
    } else {
      const entries = [...scan.entries.entries()];
      const data: BindingData = {
        networkId: b.networkId,
        changeHex: header.changeHex,
        receiveHex: header.receiveHex,
        addressesHex: [...new Set([header.changeHex, header.receiveHex, ...entries.map(([, e]) => e.addressHex)])],
        matchedRefs: sum.matchedRefs,
        spendableRefs: sum.matchedRefs.filter((r) => !collateral.has(r)),
        collateralRefs: sum.collateralReady ? [...collateral] : [],
        snapshotDigest: digest,
      };
      binding = sessions.bind(s.id, data, ctx.now);
    }
    return {
      status: 200,
      body: { ...base, bindingId: binding.id, expiresAt: iso(binding.expiresAtMs), networkState: "verified", ...shared, complete: true, nextCursor: null },
    };
  }

  // ---- draws and positions ----------------------------------------------------------

  function drawBody(d: DrawView, tip: ChainIdentity["tip"], allowed: Action[]): Record<string, unknown> {
    const f = d.facts;
    const actions = d.stateRef ? admissibleActions(tip.slot, f, USER_ACTIONS_FOR_DRAW).filter((a) => allowed.includes(a)) : [];
    return {
      ...d.view,
      id: d.id,
      deploymentId: d.deploymentId,
      stateRef: d.stateRef,
      closeSlot: f.closeSlot,
      sealEnd: f.sealEnd,
      refundAt: f.refundAt,
      closeTime: slotToIso(BigInt(f.closeSlot)),
      sealEndTime: slotToIso(BigInt(f.sealEnd)),
      refundTime: slotToIso(BigInt(f.refundAt)),
      admissibleActions: actions,
      tip,
    };
  }

  async function listDraws(ctx: Ctx): Promise<Reply> {
    reads.enforce(clientIp(ctx), ctx.now, "reads");
    const q = schema.drawsQuery(ctx.url.searchParams);
    const id = await trusted();
    const served = await loadServed();
    const c = served.find((x) => !x.legacy) ?? null;
    const allowedIds = new Set([...served.map((x) => x.dep.id), ...(deps.config.deploymentAllowlist ?? [])]);
    const deploymentId = q.deploymentId ?? c?.dep.id;
    if (!deploymentId) throw new ApiError("blueprint_unavailable", "No verified release manifest is live.");
    if (!allowedIds.has(deploymentId)) throw new ApiError("not_found", "Unknown deployment");
    ctx.deploymentId = deploymentId;
    const target = served.find((x) => x.dep.id === deploymentId) ?? null;
    // Allowlisted archives without a served manifest are read-only.
    const allowed = target ? allowedActions(modeFor(true, target), target) : [];
    const page = await chain.listDraws({ deploymentId, phase: q.phase, cursor: q.cursor, limit: q.limit });
    const items = page.items.slice(0, q.limit).map((it) => {
      if (typeof it !== "object" || it === null || it.deploymentId !== deploymentId) throw new Error("reader returned a draw of another deployment");
      return { ...it, admissibleActions: filterActions(it.admissibleActions, allowed), tip: id.tip };
    });
    return { status: 200, body: { ...env(ctx, deploymentId), items, nextCursor: page.nextCursor, tip: id.tip } };
  }

  async function getDraw(ctx: Ctx, drawId: string): Promise<Reply> {
    reads.enforce(clientIp(ctx), ctx.now, "reads");
    schema.pathDrawId(drawId);
    const id = await trusted();
    const served = await loadServed();
    if (served.length === 0) throw new ApiError("blueprint_unavailable", "No verified release manifest is live.");
    // Draw IDs come from a spent seed, so at most one release can hold one.
    // The reader authenticates each draw by that release's policy; a draw
    // reported under another release, or found in two, is never served.
    const found: { c: CheckedDeployment; d: DrawView }[] = [];
    for (const c of served) {
      const d = await chain.getDraw(c.dep.id, drawId);
      if (!d) continue;
      if (d.deploymentId !== c.dep.id || d.id !== drawId) throw new Error("reader returned a draw of another deployment");
      found.push({ c, d });
    }
    if (found.length > 1) throw new Error("draw found in two releases");
    const hit = found[0];
    if (!hit) throw new ApiError("not_found", "Unknown draw");
    ctx.deploymentId = hit.c.dep.id;
    return { status: 200, body: { ...env(ctx, hit.c.dep.id), ...drawBody(hit.d, id.tip, allowedActions(modeFor(true, hit.c), hit.c)) } };
  }

  async function positions(ctx: Ctx): Promise<Reply> {
    const s = mutation(ctx);
    const b = schema.positions(await body(ctx));
    await trusted();
    const binding = sessions.requireBinding(s.id, b.bindingId, ctx.now);
    const served = await loadServedOrEmpty();
    const c = served.find((x) => !x.legacy) ?? null;
    if (b.view === "history") {
      const history = served.length > 0 && deps.walletHistory
        ? await deps.walletHistory(binding.addressesHex)
        : { state: "unavailable", rows: [] };
      return { status: 200, body: { ...env(ctx, c?.dep.id ?? null), ...history } };
    }
    // Pages walk the served releases in order (current first), each through
    // its reader's own cursor. A release's final page is followed at once by
    // the next release's first page; the walk stops only where a reader has
    // more, and the returned cursor names that release by its pinned digest.
    // Nothing is dropped: an unknown cursor or a changed release set is a
    // clear error, never a silently shorter list.
    const pages: { c: CheckedDeployment | null; p: Awaited<ReturnType<ChainReader["positions"]>> }[] = [];
    let nextCursor: string | null = null;
    if (served.length === 0) {
      if (b.cursor !== undefined) throw new ApiError("release_digest_changed", "The release changed while paging. Reload positions from the first page.");
      pages.push({ c: null, p: await chain.positions({ deploymentId: null, addressesHex: binding.addressesHex }) });
    } else {
      let at = 0;
      let inner: string | undefined;
      if (b.cursor !== undefined) {
        const cur = decodePositionsCursor(b.cursor);
        at = served.findIndex((x) => x.dep.manifestDigest.startsWith(cur.digest));
        if (at < 0) throw new ApiError("release_digest_changed", "The release changed while paging. Reload positions from the first page.");
        inner = cur.inner;
      }
      for (; at < served.length; at++, inner = undefined) {
        const dep = served[at]!;
        const p = await chain.positions({ deploymentId: dep.dep.id, addressesHex: binding.addressesHex, ...(inner !== undefined ? { cursor: inner } : {}) });
        pages.push({ c: dep, p });
        if (p.nextCursor) {
          nextCursor = encodePositionsCursor(dep.dep.manifestDigest, p.nextCursor);
          break;
        }
      }
    }
    const merged = { orders: [] as unknown[], receipts: [] as unknown[], creatorDraws: [] as unknown[], past: [] as unknown[] };
    for (const { c: dep, p } of pages) {
      const allowed = allowedActions(modeFor(true, dep), dep);
      const tag = (list: unknown[]) =>
        list.map((x) =>
          typeof x === "object" && x !== null
            ? { ...x, ...(dep ? { deploymentId: dep.dep.id } : {}), actions: filterActions((x as { actions?: unknown }).actions, allowed) }
            : x,
        );
      merged.orders.push(...tag(p.orders));
      merged.receipts.push(...tag(p.receipts));
      merged.creatorDraws.push(...tag(p.creatorDraws));
      merged.past.push(...p.past);
    }
    return {
      status: 200,
      body: { ...env(ctx, c?.dep.id ?? null), ...merged, nextCursor, asOf: iso(clock.nowMs()) },
    };
  }

  // ---- intents ------------------------------------------------------------------------

  /** The ref a non-create action names in its params; it must be among expectedRefs. */
  function paramRef(b: schema.IntentParams): string | null {
    switch (b.action) {
      case "fill":
      case "cancel":
        return b.params.orderRef;
      case "claim":
      case "refund":
      case "burnLosing":
        return b.params.receiptRef;
      case "close":
        return b.params.nodeRef;
      case "reclaim":
        return b.params.potRef;
      default:
        return null;
    }
  }

  function output(v: unknown, what: string): Output {
    const bad = () => {
      throw new Error(`builder returned a malformed ${what}`);
    };
    if (typeof v !== "object" || v === null || Array.isArray(v)) bad();
    const o = v as Record<string, unknown>;
    for (const k of Object.keys(o)) if (!["addressHex", "lovelace", "assets", "datumHash"].includes(k)) bad();
    if (typeof o.addressHex !== "string" || !HEX.test(o.addressHex)) bad();
    if (typeof o.lovelace !== "string" || !DECIMAL.test(o.lovelace)) bad();
    if (typeof o.assets !== "object" || o.assets === null || Array.isArray(o.assets)) bad();
    const assets: Record<string, string> = {};
    for (const [u, q] of Object.entries(o.assets as Record<string, unknown>)) {
      if (!UNIT.test(u) || typeof q !== "string" || !DECIMAL.test(q) || q === "0") bad();
      assets[u] = q as string;
    }
    const out: Output = { addressHex: o.addressHex as string, lovelace: o.lovelace as string, assets };
    if (o.datumHash !== undefined) {
      if (typeof o.datumHash !== "string" || !HASH32.test(o.datumHash)) bad();
      out.datumHash = o.datumHash as string;
    }
    return out;
  }

  /** Check a builder result against the v1 Intent shape; anything off is a 503, never passed through. */
  function checkBuilt(built: BuiltIntent, b: schema.IntentBody, feeCap: bigint) {
    const bad = (what: string): never => {
      throw new Error(`builder returned a malformed ${what}`);
    };
    if (!HASH32.test(built.bodyHash)) bad("body hash");
    if (typeof built.unsignedTxCbor !== "string" || !HEX.test(built.unsignedTxCbor)) bad("transaction");
    if (!Array.isArray(built.requiredSigners) || !built.requiredSigners.every((k) => typeof k === "string" && HASH28.test(k))) bad("signer list");
    if (!Array.isArray(built.inputs) || built.inputs.length === 0 || !built.inputs.every((r) => typeof r === "string" && REF.test(r))) bad("input list");
    if (new Set(built.inputs).size !== built.inputs.length) bad("input list");
    if (!Array.isArray(built.outputs) || built.outputs.length === 0) bad("output list");
    const outputs = built.outputs.map((o) => output(o, "output"));
    const fx = built.expectedEffects as unknown as Record<string, unknown> | null;
    if (typeof fx !== "object" || fx === null || typeof fx.drawId !== "string" || !DRAW_ID.test(fx.drawId) || typeof fx.description !== "string") {
      bad("expected effects");
    }
    const drawId = fx!.drawId as string;
    if (b.action !== "create" && drawId !== b.params.drawId) bad("expected effects (draw)");
    if (typeof built.feeLovelace !== "string" || !DECIMAL.test(built.feeLovelace) || built.feeLovelace === "0") bad("fee");
    if (BigInt(built.feeLovelace) > feeCap) {
      throw new ApiError("fee_cap_exceeded", `The network fee ${built.feeLovelace} exceeds the cap ${feeCap}.`);
    }
    const totalCollateral = built.totalCollateral ?? "0";
    if (typeof totalCollateral !== "string" || !DECIMAL.test(totalCollateral)) bad("total collateral");
    const collateralReturn = built.collateralReturn === null ? null : output(built.collateralReturn, "collateral return");
    if (typeof built.walletNet !== "string" || !SIGNED_DECIMAL.test(built.walletNet)) bad("wallet net");
    return {
      outputs,
      expectedEffects: { drawId, description: fx!.description as string },
      totalCollateral,
      collateralReturn,
    };
  }

  async function createIntent(ctx: Ctx): Promise<Reply> {
    const s = mutation(ctx);
    const key = schema.idempotencyKey(ctx.req.headers["idempotency-key"]);
    const b = schema.intent(await body(ctx));
    ctx.action = b.action;
    const scope = { deploymentId: b.deploymentId, actor: s.id, operation: "intent", key };
    const replay = await idem.lookup(scope, b);
    if (replay) return { status: replay.status, body: replay.body };

    const id = await trusted();
    let served: CheckedDeployment[];
    try {
      served = await loadServed();
    } catch {
      throw new ApiError("chain_unavailable", "Could not read the release manifest.");
    }
    const c = await requireDeployment(b.deploymentId, served);
    const dep = c.dep;
    ctx.deploymentId = dep.id;
    requireWritable(c, b.action);
    const binding = sessions.requireBinding(s.id, b.bindingId, ctx.now);
    const mine = await store.read((v) => v.intentsBySession(s.id));
    enforceLiveIntentCap(
      mine.filter((i) => isLiveUnsigned(i.tx, Date.parse(i.expiresAt), ctx.now)).map((i) => Date.parse(i.expiresAt)),
      ctx.now,
      liveCap,
    );

    // Phase facts, ownership and the resources the client says it is acting on.
    const owned = new Set(binding.spendableRefs);
    let facts: DrawFacts | null = null;
    let latestRef: string | undefined;
    const refsToCheck = [...b.expectedRefs];
    // Reference inputs that must still be live at delivery.
    const referenceRefs: string[] = b.action === "order" ? [] : [...dep.scriptRefs];
    if (b.action === "create") {
      if (b.params.presetId !== dep.preset.id) throw new ApiError("not_found", "Unknown preset");
      // The pilot fixes its capacity; only a V2 release takes a creator cap.
      if (b.params.maxIssued !== undefined && !c.referencedFactory) {
        throw new ApiError("malformed", "This release has a fixed capacity; params.maxIssued is not accepted.");
      }
      const settingsRef = c.settingsRef!; // create is only a capability with a Settings ref
      if (b.expectedRefs.length !== 2 || b.expectedRefs[0] !== dep.factoryRef || b.expectedRefs[1] !== settingsRef) {
        throw new ApiError("contention", "The factory or Settings state changed. Refresh and try again.", { latestRef: dep.factoryRef });
      }
      if (!owned.has(b.params.creatorSeedRef)) throw new ApiError("wrong_account", "The creator seed is not a verified spendable output of this wallet.");
      refsToCheck.push(b.params.creatorSeedRef);
      referenceRefs.push(settingsRef);
      // A V2 create references the factory; it must still be the live authentic one at delivery.
      if (c.referencedFactory) referenceRefs.push(dep.factoryRef);
    } else if (b.action === "cancel") {
      // The order is independently spendable. Its draw pot can already be gone.
      if (b.expectedRefs.length !== 1 || b.expectedRefs[0] !== b.params.orderRef)
        throw new ApiError("malformed", "Cancellation requires the live order reference.");
    } else {
      const d = await chain.getDraw(dep.id, b.params.drawId);
      if (!d) throw new ApiError("not_found", "Unknown draw");
      latestRef = d.stateRef ?? undefined;
      facts = { ...d.facts };
      const nodeRef = typeof d.view.nodeRef === "string" ? d.view.nodeRef : null;
      const named = paramRef(b);
      if (named !== null && !b.expectedRefs.includes(named)) {
        throw new ApiError("malformed", "expectedRefs must include the order, receipt, node or pot named in params.");
      }
      if (b.action === "fill") {
        const o = await chain.resolveRefs([b.params.orderRef]);
        facts.orderLive = !!o.get(b.params.orderRef);
      }
      if ((b.action === "claim" || b.action === "refund" || b.action === "burnLosing") && !owned.has(b.params.receiptRef)) {
        throw new ApiError("wrong_account", "The receipt is not a verified output of this wallet.");
      }
      if (b.action === "close" && b.params.nodeRef !== nodeRef) {
        throw new ApiError("contention", "The draw state changed. Refresh and try again.", { latestRef: nodeRef ?? latestRef });
      }
      if (b.action === "reclaim" && b.params.potRef !== d.stateRef) {
        throw new ApiError("contention", "The draw state changed. Refresh and try again.", { latestRef });
      }
      // A new order pays a fresh output. It does not consume the current pot or node.
      if (b.action === "order") {
        if (!d.stateRef || d.view.phase !== "sale" || b.expectedRefs.some(r => r !== d.stateRef && r !== nodeRef))
          throw new ApiError("contention", "The sale changed. Refresh and try again.", { latestRef });
      } else {
        const current = [d.stateRef, nodeRef].filter((r): r is string => !!r);
        if (!d.stateRef || current.some((r) => !b.expectedRefs.includes(r))) {
          throw new ApiError("contention", "The draw state changed. Refresh and try again.", { latestRef });
        }
      }
      if ((b.action === "refund" || b.action === "burnLosing") && d.stateRef) referenceRefs.push(d.stateRef);
    }
    if (refsToCheck.length > 0) {
      const r = await chain.resolveRefs(refsToCheck);
      const gone = refsToCheck.filter((x) => !r.get(x));
      if (gone.length > 0) throw new ApiError("contention", "An expected output is already spent. Refresh and try again.", { latestRef });
    }
    const w = b.action === "cancel"
      ? { ok: true as const, lowerSlot: id.tip.slot, upperSlotExclusive: String(BigInt(id.tip.slot) + QUOTE_TTL_SLOTS) }
      : quoteWindow(b.action, id.tip.slot, facts, { admissionsEnd: dep.admissionsEnd, remainingCreates: dep.remainingCreates });
    if (!w.ok) throw new ApiError(w.code, w.reason, { latestRef });

    const clientCap = BigInt(b.maxFeeLovelace);
    const feeCap = clientCap < USER_FEE_CAP_LOVELACE ? clientCap : USER_FEE_CAP_LOVELACE;

    // The build quota meters builder runs only: a refusal above (stale ref, wrong phase,
    // binding) costs a write token, not one of the 5 builds/minute.
    builds.enforce(s.id, ctx.now, "builds");
    const result = await idem.run(scope, b, async () => {
      const built = await builder.build({
        ...(b as schema.IntentParams),
        deploymentId: dep.id,
        manifestDigest: dep.manifestDigest,
        expectedRefs: b.expectedRefs,
        feeCapLovelace: feeCap.toString(),
        window: { lowerSlot: w.lowerSlot, upperSlotExclusive: w.upperSlotExclusive },
        wallet: { changeHex: binding.changeHex, receiveHex: binding.receiveHex, utxoRefs: binding.spendableRefs, collateralRefs: binding.collateralRefs },
      });
      const checked = checkBuilt(built, b, feeCap);
      if (c.referencedFactory && b.action === "create" && built.inputs.includes(dep.factoryRef)) {
        throw new Error("builder spent a referenced factory");
      }
      const spent = await chain.resolveRefs(built.inputs);
      requireSingleEra(c, served, checked.outputs, built.inputs.map((r) => spent.get(r)?.addressHex ?? ""));
      const presented = transition(newTrack(w.upperSlotExclusive), { type: "presented" }, iso(ctx.now));
      if (!presented.ok) throw new Error(presented.reason);
      const intentId = randomUUID();
      const expiresAt = slotToIso(BigInt(w.upperSlotExclusive));
      const rec: IntentRecord = {
        id: intentId,
        sessionId: s.id,
        deploymentId: dep.id,
        manifestDigest: dep.manifestDigest,
        outputs: checked.outputs,
        action: b.action,
        params: b.params as Record<string, unknown>,
        idempotencyKey: key,
        bindingId: binding.id,
        bodyHash: built.bodyHash,
        unsignedTxCbor: built.unsignedTxCbor,
        requiredSigners: built.requiredSigners,
        inputs: built.inputs,
        drawId: checked.expectedEffects.drawId,
        expectedRefs: b.expectedRefs,
        referenceRefs,
        validFrom: w.lowerSlot,
        validUntil: w.upperSlotExclusive,
        expiresAt,
        createdAt: iso(ctx.now),
        tx: presented.track,
      };
      const resBody = {
        ...env(ctx, dep.id),
        id: intentId,
        action: b.action,
        bodyHash: built.bodyHash,
        unsignedTxCbor: built.unsignedTxCbor,
        requiredSigners: built.requiredSigners,
        inputs: built.inputs,
        outputs: checked.outputs,
        expectedEffects: checked.expectedEffects,
        feeLovelace: built.feeLovelace,
        totalCollateral: checked.totalCollateral,
        collateralReturn: checked.collateralReturn,
        walletNet: built.walletNet,
        validFrom: w.lowerSlot,
        validUntil: w.upperSlotExclusive,
        expiresAt,
        tip: id.tip,
        manifestDigest: dep.manifestDigest,
      };
      return { status: 201, body: resBody, ops: [{ t: "intent", v: rec }] };
    });
    // The binding outlives every quote built on it, so a recheck before signing keeps its ID.
    if (!result.replayed) sessions.extend(binding.id, Date.parse((result.body as { expiresAt: string }).expiresAt));
    return { status: result.status, body: result.body };
  }

  async function ownIntent(ctx: Ctx, intentId: string, session: Session | undefined): Promise<IntentRecord> {
    schema.pathId(intentId);
    const rec = await store.read((v) => v.intent(intentId));
    // Someone else's intent is indistinguishable from an unknown one.
    if (!rec || !session || rec.sessionId !== session.id) throw new ApiError("not_found", "Unknown intent");
    return rec;
  }

  function receipt(ctx: Ctx, rec: IntentRecord) {
    return {
      ...env(ctx, rec.deploymentId),
      id: rec.id,
      txHash: rec.tx.txHash,
      status: v1Status(rec.tx) === "submitted" ? "submitted" : "unknown",
      statusUrl: `${PREFIX}/intents/${rec.id}`,
    };
  }

  async function witness(ctx: Ctx, intentId: string): Promise<Reply> {
    const s = mutation(ctx);
    const key = schema.idempotencyKey(ctx.req.headers["idempotency-key"]);
    const b = schema.witness(await body(ctx));
    const rec = await ownIntent(ctx, intentId, s);
    ctx.action = rec.action;
    ctx.deploymentId = rec.deploymentId;
    if (key !== rec.idempotencyKey) {
      throw new ApiError("idempotency_key_mismatch", "Use the Idempotency-Key of the intent this witness belongs to.");
    }
    const scope = { deploymentId: rec.deploymentId, actor: s.id, operation: `witness:${rec.id}`, key };
    const replay = await idem.lookup(scope, b);
    if (replay) return { status: replay.status, body: replay.body };

    if (b.bodyHash !== rec.bodyHash) throw new ApiError("witness_mismatch", "The witness is for a different transaction body.");
    const id = await trusted();

    const result = await idem.run(scope, b, async () => {
      const assembled = await builder.assemble({
        bodyHash: rec.bodyHash,
        unsignedTxCbor: rec.unsignedTxCbor,
        requiredSigners: rec.requiredSigners,
        witnessSetCbor: b.witnessSetCbor,
      });
      if (!assembled.ok) throw new ApiError("witness_mismatch", "The witness set does not authorize this transaction.");
      if (!HASH32.test(assembled.txHash) || assembled.txHash !== rec.bodyHash) throw new Error("builder returned a different tx hash");

      if (rec.tx.txHash !== null) {
        // Already signed (e.g. a crash between persist and the idempotency record):
        // the same signed transaction gets its receipt; a different one is refused.
        if (rec.tx.txHash !== assembled.txHash) {
          throw new ApiError("contention", "This intent already has a signed transaction.", { txHash: rec.tx.txHash });
        }
        return { status: 202, body: receipt(ctx, rec) };
      }
      if (rec.tx.status !== "awaiting_lace" && rec.tx.status !== "prepared") {
        throw new ApiError("wrong_phase", `This intent is ${rec.tx.status}.`);
      }
      if (BigInt(id.tip.slot) >= BigInt(rec.validUntil) || ctx.now >= Date.parse(rec.expiresAt)) {
        const t = transition(rec.tx, { type: "quote_expired", tipSlot: id.tip.slot }, iso(ctx.now));
        if (t.ok) await store.commit([{ t: "intent", v: { ...rec, tx: t.track } }]);
        throw new ApiError("quote_expired", "This quote expired unused. Build a fresh one.");
      }
      // Live prerequisites: same release, action still permitted, Settings/factory unchanged for create.
      let served: CheckedDeployment[];
      try {
        served = await loadServed();
      } catch {
        throw new ApiError("chain_unavailable", "Could not read the release manifest.");
      }
      const c = await requireDeployment(rec.deploymentId, served);
      // The body was built for one exact release: a changed manifest under the
      // same ID never receives this signature.
      if (rec.manifestDigest !== undefined && rec.manifestDigest !== c.dep.manifestDigest) {
        throw new ApiError("release_digest_changed", "The release changed since this quote. Reload and build again.");
      }
      requireWritable(c, rec.action);
      sessions.requireBinding(s.id, rec.bindingId, ctx.now);
      if (rec.action === "order") {
        const current = await chain.getDraw(rec.deploymentId, rec.drawId ?? String(rec.params.drawId));
        if (!current?.stateRef || current.view.phase !== "sale" || current.facts.soldOut ||
            BigInt(rec.validUntil) > BigInt(current.facts.closeSlot))
          throw new ApiError("contention", "The sale ended or filled. Refresh before placing an order.");
      }
      if (rec.action === "create") {
        const refs = rec.referenceRefs ?? [];
        const factoryBound = c.referencedFactory
          ? refs.includes(c.dep.factoryRef) && !rec.inputs.includes(c.dep.factoryRef)
          : rec.inputs.includes(c.dep.factoryRef);
        if (!c.settingsRef || !refs.includes(c.settingsRef) || !factoryBound) {
          throw new ApiError("contention", "The factory or Settings state changed. Build again.", { latestRef: c.dep.factoryRef });
        }
      }
      const needed = [...new Set([...rec.inputs, ...(rec.referenceRefs ?? [])])];
      const live = await chain.resolveRefs(needed);
      if (needed.some((r) => !live.get(r))) {
        throw new ApiError("contention", "An input of this quote is already spent. Refresh and build again.");
      }
      requireSingleEra(c, served, rec.outputs ?? [], rec.inputs.map((r) => live.get(r)?.addressHex ?? ""));
      const signedT = transition(rec.tx, { type: "witness_accepted", txHash: assembled.txHash }, iso(ctx.now));
      if (!signedT.ok) throw new ApiError("wrong_phase", signedT.reason);
      const persisted = await persistSignedAndOutbox(
        store,
        { ...rec, tx: signedT.track },
        { txHash: assembled.txHash, intentId: rec.id, signedTxCbor: assembled.signedTxCbor, persistedAt: iso(ctx.now) },
      );
      if (!persisted.ok) throw new ApiError("contention", "This intent was signed concurrently.");
      // Delivery happens only after the signed payload and outbox entry are durable.
      const after = (await deliverOnce(deps, assembled.txHash)) ?? { ...rec, tx: signedT.track };
      return { status: 202, body: receipt(ctx, after) };
    });
    return { status: result.status, body: result.body };
  }

  // ---- tracking -----------------------------------------------------------------------

  function txView(ctx: Ctx, rec: IntentRecord, withId: boolean) {
    const t = rec.tx;
    const drawId = rec.drawId ?? (typeof rec.params.drawId === "string" ? rec.params.drawId : null);
    return {
      ...env(ctx, rec.deploymentId),
      ...(withId ? { id: rec.id } : {}),
      txHash: t.txHash ?? rec.bodyHash,
      action: rec.action,
      drawId,
      status: v1Status(t),
      validUntil: t.validUntil,
      inclusion: t.inclusion,
      validContract: t.validContract,
      effects: v1Effects(t),
      lastCheckedAt: t.lastCheckedAt ?? rec.createdAt,
      recovery: v1Recovery(t),
    };
  }

  /** Refresh tracking from the chain when it is trusted; otherwise return what is stored. */
  async function refreshed(ctx: Ctx, rec: IntentRecord): Promise<IntentRecord> {
    let id: ChainIdentity;
    try {
      id = await trusted();
    } catch {
      return rec;
    }
    if (rec.tx.txHash) return observe(deps, rec);
    let cur = rec;
    if (BigInt(id.tip.slot) >= BigInt(rec.validUntil)) {
      const t = transition(rec.tx, { type: "quote_expired", tipSlot: id.tip.slot }, iso(ctx.now));
      if (t.ok) {
        const r = await store.commit([{ t: "intent", v: { ...rec, tx: t.track } }], (v) =>
          JSON.stringify(v.intent(rec.id)?.tx) === JSON.stringify(rec.tx) ? true : "changed",
        );
        if (r.ok) cur = { ...rec, tx: t.track };
      }
    }
    // An expired, never-witnessed quote is reconciled by its body hash before a rebuild is offered.
    if ((cur.tx.status === "quote_expired" || cur.tx.status === "signature_refused") && !cur.tx.reconciled) cur = await observe(deps, cur);
    return cur;
  }

  async function getIntent(ctx: Ctx, intentId: string): Promise<Reply> {
    reads.enforce(clientIp(ctx), ctx.now, "reads");
    const rec = await refreshed(ctx, await ownIntent(ctx, intentId, readSession(ctx)));
    ctx.action = rec.action;
    return { status: 200, body: txView(ctx, rec, true) };
  }

  async function getTx(ctx: Ctx, hash: string): Promise<Reply> {
    reads.enforce(clientIp(ctx), ctx.now, "reads");
    schema.pathTxHash(hash);
    const tracked = await store.read((v) => v.intentByTx(hash) ?? v.intentByBodyHash(hash));
    if (!tracked) {
      // Only hashes this service quoted are tracked; a 404 is never evidence of expiry.
      throw new ApiError("not_found", "This transaction is not tracked here.", {
        recovery: "Keep tracking the original hash; a missing record does not mean it expired.",
      });
    }
    const rec = await refreshed(ctx, tracked);
    ctx.action = rec.action;
    const s = readSession(ctx);
    return { status: 200, body: txView(ctx, rec, !!s && s.id === rec.sessionId) };
  }

  // ---- jobs -----------------------------------------------------------------------------

  async function createJob(ctx: Ctx): Promise<Reply> {
    const s = mutation(ctx);
    const key = schema.idempotencyKey(ctx.req.headers["idempotency-key"]);
    const b = schema.job(await body(ctx));
    const scope = { deploymentId: b.deploymentId, actor: s.id, operation: "job", key };
    const replay = await idem.lookup(scope, b);
    if (replay) return { status: replay.status, body: replay.body };
    await trusted();
    const c = await requireDeployment(b.deploymentId);
    const dep = c.dep;
    ctx.deploymentId = dep.id;
    const d = await chain.getDraw(dep.id, b.drawId);
    if (!d) throw new ApiError("not_found", "Unknown draw");
    if (d.stateRef !== b.expectedRef) {
      throw new ApiError("contention", "The draw state changed. Refresh and try again.", d.stateRef ? { latestRef: d.stateRef } : {});
    }
    const result = await idem.run(scope, b, async () => {
      const active = (await store.read((v) => v.jobsByDraw(b.drawId))).find((j) => j.phase !== "done" && j.phase !== "failed");
      const job: JobRecord = active ?? {
        jobId: randomUUID(),
        deploymentId: dep.id,
        drawId: b.drawId,
        task: "advance",
        phase: "queued",
        lastConfirmedHash: null,
        next: null,
        terminalReason: null,
        createdAt: iso(ctx.now),
      };
      const resBody = { ...env(ctx, dep.id), jobId: job.jobId, phase: job.phase, statusUrl: `${PREFIX}/jobs/${job.jobId}` };
      if (active) return { status: 202, body: resBody };
      // One advancing job per draw: the guard makes concurrent creates converge.
      const r = await store.commit([{ t: "job", v: job }], (v) =>
        v.jobsByDraw(b.drawId).some((j) => j.phase !== "done" && j.phase !== "failed") ? "active job exists" : true,
      );
      if (!r.ok) throw new ApiError("contention", "A job for this draw was created concurrently. Retry to get it.");
      return { status: 202, body: resBody };
    });
    return { status: result.status, body: result.body };
  }

  async function getJob(ctx: Ctx, jobId: string): Promise<Reply> {
    reads.enforce(clientIp(ctx), ctx.now, "reads");
    schema.pathId(jobId);
    const j = await store.read((v) => v.job(jobId));
    if (!j) throw new ApiError("not_found", "Unknown job");
    const out: Record<string, unknown> = { ...env(ctx, j.deploymentId), jobId: j.jobId, drawId: j.drawId, phase: j.phase };
    if (j.lastConfirmedHash) out.lastConfirmedHash = j.lastConfirmedHash;
    if (j.next) {
      out.nextAction = j.next.action;
      out.nextTime = j.next.eligibleAt;
    }
    if (j.terminalReason) out.reason = j.terminalReason;
    return { status: 200, body: out };
  }

  // ---- dispatch -----------------------------------------------------------------

  async function route(ctx: Ctx): Promise<Reply> {
    const m = ctx.req.method ?? "GET";
    const p = ctx.url.pathname;
    if (!p.startsWith(PREFIX + "/")) throw new ApiError("not_found", "Not found");
    const seg = (x: string) => {
      try {
        return decodeURIComponent(x);
      } catch {
        throw new ApiError("not_found", "Not found");
      }
    };
    const parts = p.slice(PREFIX.length + 1).split("/");
    const is = (method: string, template: string, ...want: (string | null)[]) => {
      if (m !== method || parts.length !== want.length) return false;
      if (!want.every((w, i) => w === null || w === parts[i])) return false;
      ctx.route = `${method} ${PREFIX}/${template}`;
      return true;
    };
    if (is("GET", "context", "context")) return context(ctx);
    if (is("POST", "wallet/check", "wallet", "check")) return walletCheck(ctx);
    if (is("POST", "wallet/positions", "wallet", "positions")) return positions(ctx);
    if (is("GET", "draws", "draws")) return listDraws(ctx);
    if (is("GET", "draws/:id", "draws", null)) return getDraw(ctx, seg(parts[1]!));
    if (is("POST", "intents", "intents")) return createIntent(ctx);
    if (is("POST", "intents/:id/witness", "intents", null, "witness")) return witness(ctx, seg(parts[1]!));
    if (is("GET", "intents/:id", "intents", null)) return getIntent(ctx, seg(parts[1]!));
    if (is("GET", "tx/:hash", "tx", null)) return getTx(ctx, seg(parts[1]!));
    if (is("POST", "jobs", "jobs")) return createJob(ctx);
    if (is("GET", "jobs/:id", "jobs", null)) return getJob(ctx, seg(parts[1]!));
    throw new ApiError("not_found", "Not found");
  }

  return async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = clock.nowMs();
    const ctx: Ctx = {
      req,
      res,
      requestId: randomUUID(),
      now: started,
      url: new URL(req.url ?? "/", "http://service.invalid"),
      route: "unmatched",
      deploymentId: null,
      headers: {},
    };
    let reply: Reply;
    let code: string | undefined;
    try {
      reply = await route(ctx);
    } catch (e) {
      const err = toApiError(e);
      code = err.code;
      reply = {
        status: err.status,
        body: { apiVersion: API_VERSION, deploymentId: ctx.deploymentId, ...err.envelope(ctx.requestId) },
        headers: err.headers(),
      };
    }
    send(res, reply.status, reply.body, { ...ctx.headers, ...(reply.headers ?? {}), "X-Request-Id": ctx.requestId });
    deps.log?.({ requestId: ctx.requestId, method: req.method ?? "", route: ctx.route, status: reply.status, ms: clock.nowMs() - started, code, action: ctx.action });
  };
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string>): void {
  const data = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(data.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    ...headers,
  });
  res.end(data);
}

/** Read the request body, refusing (413) beyond `limit` bytes without buffering the excess. */
export function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) {
    req.resume();
    return Promise.reject(new ApiError("body_too_large", `Body exceeds ${limit} bytes`));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on("data", (c: Buffer) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        done = true;
        reject(new ApiError("body_too_large", `Body exceeds ${limit} bytes`));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!done) {
        done = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on("error", () => {
      if (!done) {
        done = true;
        reject(new ApiError("malformed", "Request body could not be read"));
      }
    });
  });
}
