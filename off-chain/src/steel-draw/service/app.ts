// The Steel Draw API v1 request handler: `createApp(deps)` returns a
// node:http handler for /api/v1. Chain reading, transaction building and
// submission are injected (./ports.ts); this module never talks to a chain.
//
// Fail closed: unless the injected chain identity is exactly the pinned
// Preprod (magic, system start, pinned block hash) every write route — and
// every chain-derived read — answers 503, and /context reports
// identity.ok = false. A configured network other than preprod refuses to
// start. Mutations require Origin == the configured origin, a live session
// cookie and its CSRF token. Responses are no-store. The log hook receives
// only request ID, method, route template, status, latency, error code and
// action: never bodies, witnesses, addresses or nonces. There are no fixture
// or mock routes.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { observe, deliverOnce } from "./delivery.js";
import { ApiError, toApiError } from "./errors.js";
import { Idempotency } from "./idempotency.js";
import { isPinnedPreprod, PREPROD, slotToIso, slotToPosix, type ChainIdentity } from "./identity.js";
import { isLiveUnsigned, newTrack, recoveryText, transition, type TxTrack } from "./lifecycle.js";
import type { ChainReader, Clock, Deployment, LogEvent, Submitter, TxBuilder } from "./ports.js";
import { enforceLiveIntentCap, PILOT_LIMITS, TokenBuckets, type BucketSpec } from "./ratelimit.js";
import * as schema from "./schema.js";
import { CSRF_HEADER, parseCookie, SESSION_COOKIE, sessionCookie, Sessions, type Session } from "./session.js";
import { persistSignedAndOutbox, type IntentRecord, type JobRecord, type ServiceStore } from "./store.js";
import { admissibleActions, quoteWindow, type Action, type DrawFacts } from "./validity.js";

export const API_VERSION = "v1";
export const PREFIX = "/api/v1";
/** Per-user-action network fee ceiling (2 tADA), proposed in the contract. */
export const USER_FEE_CAP_LOVELACE = 2_000_000n;
/** A tip whose slot time is older than this is not fresh enough to quote or write. */
export const MAX_TIP_AGE_MS = 300_000;

export type AppConfig = {
  network: string;
  /** Exact product origin, e.g. "https://draw.example". Must be https. */
  origin: string;
  /** Extra deployment IDs readable through /draws?deploymentId= (older live releases). */
  deploymentAllowlist?: string[];
};

export type AppDeps = {
  config: AppConfig;
  chain: ChainReader;
  builder: TxBuilder;
  submitter: Submitter;
  clock: Clock;
  store: ServiceStore;
  workerStatus?: () => "running" | "paused" | "absent";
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
  headers: Record<string, string>;
};

type Reply = { status: number; body: unknown; headers?: Record<string, string> };

const USER_ACTIONS_FOR_DRAW: Action[] = ["order", "contribute", "claim", "refund", "close", "reclaim", "burnLosing"];

export function createApp(deps: AppDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  if (deps.config.network !== PREPROD.network) {
    throw new Error(`Steel Draw service: network "${deps.config.network}" is not supported; only preprod`);
  }
  let origin: URL;
  try {
    origin = new URL(deps.config.origin);
  } catch {
    throw new Error("Steel Draw service: config.origin is not a URL");
  }
  if (origin.protocol !== "https:" || origin.origin !== deps.config.origin) {
    throw new Error("Steel Draw service: config.origin must be an exact https origin");
  }

  const { chain, builder, store, clock } = deps;
  const sessions = deps.sessions ?? new Sessions();
  const reads = new TokenBuckets(deps.limits?.reads ?? PILOT_LIMITS.readsPerIp);
  const builds = new TokenBuckets(deps.limits?.builds ?? PILOT_LIMITS.buildsPerSession);
  const writes = new TokenBuckets(deps.limits?.writes ?? PILOT_LIMITS.writesPerSession);
  const liveCap = deps.limits?.liveUnsigned ?? PILOT_LIMITS.liveUnsignedPerSession;
  const idem = new Idempotency(store, () => new Date(clock.nowMs()).toISOString());
  const iso = (ms: number) => new Date(ms).toISOString();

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

  function mutation(ctx: Ctx): Session {
    if (ctx.req.headers.origin !== deps.config.origin) throw new ApiError("origin_mismatch", "Cross-origin request refused.");
    const ct = ctx.req.headers["content-type"] ?? "";
    if (!/^application\/json(\s*;\s*charset=utf-8)?$/i.test(ct)) throw new ApiError("malformed", "Content-Type must be application/json");
    const cookie = parseCookie(ctx.req.headers.cookie, SESSION_COOKIE);
    const csrf = ctx.req.headers[CSRF_HEADER];
    const s = sessions.requireMutation(cookie, typeof csrf === "string" ? csrf : undefined, ctx.now);
    writes.enforce(s.id, ctx.now, "requests");
    return s;
  }

  function readSession(ctx: Ctx): Session | undefined {
    return sessions.get(parseCookie(ctx.req.headers.cookie, SESSION_COOKIE), ctx.now);
  }

  async function body(ctx: Ctx): Promise<unknown> {
    return schema.parseJson(await readBody(ctx.req, schema.MAX_BODY_BYTES));
  }

  async function currentDeployment(deploymentId: string): Promise<Deployment> {
    let dep: Deployment | null;
    try {
      dep = await chain.deployment();
    } catch {
      throw new ApiError("chain_unavailable", "Could not read the release manifest.");
    }
    if (!dep) throw new ApiError("blueprint_unavailable", "No release manifest is live; writes are disabled.");
    if (dep.id !== deploymentId) {
      throw new ApiError("release_digest_changed", "The release changed. Reload to see the current deployment.");
    }
    return dep;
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

    let id: ChainIdentity | null = null;
    try {
      id = await chain.identity();
    } catch {
      id = null;
    }
    const ok = isPinnedPreprod(id);
    const fresh = ok && !!id && tipFresh(id);
    let deployment: Deployment | null = null;
    if (ok) {
      try {
        deployment = await chain.deployment();
      } catch {
        deployment = null;
      }
    }
    const out: Record<string, unknown> = {
      apiVersion: API_VERSION,
      requestId: ctx.requestId,
      identity: {
        ok,
        magic: id?.magic ?? null,
        systemStart: id?.systemStart ?? null,
        pinnedBlock: id?.pinnedBlock ?? null,
      },
      tip: id?.tip ?? null,
      deployment: deployment && {
        id: deployment.id,
        manifestDigest: deployment.manifestDigest,
        capabilities: deployment.capabilities,
        preset: deployment.preset,
        remainingCreates: deployment.remainingCreates,
        admissionsEnd: slotToIso(BigInt(deployment.admissionsEnd)),
      },
      service: {
        fresh,
        writeMode: fresh && deployment ? "enabled" : "disabled",
        workerStatus: deps.workerStatus?.() ?? "absent",
      },
    };
    if (deployment) out.deploymentId = deployment.id;
    return { status: 200, body: out };
  }

  async function walletCheck(ctx: Ctx): Promise<Reply> {
    const s = mutation(ctx);
    const b = schema.walletCheck(await body(ctx));
    const id = await trusted();
    const base = { apiVersion: API_VERSION, requestId: ctx.requestId, tip: id.tip };
    const refused = (networkState: string) => {
      sessions.revokeAll(s.id);
      return {
        status: 200,
        body: { ...base, bindingId: null, expiresAt: null, networkState, matchedRefs: [], verifiedAvailable: "0", complete: false, collateralState: "none" },
      };
    };
    if (b.networkId !== 0 || (b.magic !== undefined && b.magic !== PREPROD.magic)) return refused("wrong_network");

    let prior;
    if (b.cursor !== undefined) {
      prior = sessions.continuation(s.id, b.cursor, ctx.now);
      if (!prior) throw new ApiError("binding_stale", "The earlier wallet page expired. Check the wallet again from the start.");
    }
    const resolved = await chain.resolveRefs([...b.utxos.map((u) => u.ref), ...b.collateralRefs]);
    const matched = b.utxos.filter((u) => {
      const r = resolved.get(u.ref);
      return !!r && r.addressHex === u.addressHex && r.valueDigest === u.valueDigest;
    });
    const addresses = new Set<string>([b.changeHex, b.receiveHex, ...(prior?.addressesHex ?? []), ...matched.map((u) => u.addressHex)]);
    let available = 0n;
    for (const u of matched) available += BigInt(resolved.get(u.ref)!.lovelace);
    const collateralOk =
      b.collateralRefs.length > 0 &&
      b.collateralRefs.every((r) => {
        const o = resolved.get(r);
        return !!o && o.adaOnly && addresses.has(o.addressHex);
      });
    const matchedRefs = [...new Set([...(prior?.matchedRefs ?? []), ...matched.map((u) => u.ref)])];
    const networkState =
      matchedRefs.length > 0 ? "verified" : b.utxos.length === 0 && !prior ? "awaiting_funding" : "unverified";
    if (networkState !== "verified") return refused(networkState);

    const binding = sessions.bind(
      s.id,
      {
        networkId: b.networkId,
        changeHex: b.changeHex,
        receiveHex: b.receiveHex,
        addressesHex: [...addresses],
        matchedRefs,
        collateralRefs: collateralOk ? b.collateralRefs : [],
      },
      ctx.now,
    );
    return {
      status: 200,
      body: {
        ...base,
        bindingId: binding.id,
        expiresAt: iso(binding.expiresAtMs),
        networkState,
        matchedRefs,
        verifiedAvailable: available.toString(),
        complete: b.utxos.length < schema.MAX_UTXO_PAGE && matched.length === b.utxos.length,
        collateralState: b.collateralRefs.length === 0 ? "none" : collateralOk ? "verified" : "unverified",
      },
    };
  }

  async function listDraws(ctx: Ctx): Promise<Reply> {
    reads.enforce(clientIp(ctx), ctx.now, "reads");
    const q = schema.drawsQuery(ctx.url.searchParams);
    const id = await trusted();
    const dep = await chain.deployment();
    const allowed = new Set([...(dep ? [dep.id] : []), ...(deps.config.deploymentAllowlist ?? [])]);
    const deploymentId = q.deploymentId ?? dep?.id;
    if (!deploymentId) throw new ApiError("blueprint_unavailable", "No release manifest is live.");
    if (!allowed.has(deploymentId)) throw new ApiError("not_found", "Unknown deployment");
    const page = await chain.listDraws({ deploymentId, phase: q.phase, cursor: q.cursor, limit: q.limit });
    return {
      status: 200,
      body: { apiVersion: API_VERSION, requestId: ctx.requestId, deploymentId, items: page.items.slice(0, q.limit), nextCursor: page.nextCursor, tip: id.tip },
    };
  }

  async function getDraw(ctx: Ctx, drawId: string): Promise<Reply> {
    reads.enforce(clientIp(ctx), ctx.now, "reads");
    schema.pathId(drawId);
    const id = await trusted();
    const dep = await chain.deployment();
    if (!dep) throw new ApiError("blueprint_unavailable", "No release manifest is live.");
    const d = await chain.getDraw(dep.id, drawId);
    if (!d) throw new ApiError("not_found", "Unknown draw");
    return {
      status: 200,
      body: {
        ...d.view,
        apiVersion: API_VERSION,
        requestId: ctx.requestId,
        id: d.id,
        deploymentId: d.deploymentId,
        stateRef: d.stateRef,
        closeSlot: d.facts.closeSlot,
        sealEnd: d.facts.sealEnd,
        refundAt: d.facts.refundAt,
        admissibleActions: admissibleActions(id.tip.slot, d.facts, USER_ACTIONS_FOR_DRAW),
        tip: id.tip,
      },
    };
  }

  async function positions(ctx: Ctx): Promise<Reply> {
    const s = mutation(ctx);
    const b = schema.positions(await body(ctx));
    const id = await trusted();
    const binding = sessions.requireBinding(s.id, b.bindingId, ctx.now);
    const dep = await chain.deployment();
    const p = await chain.positions({ deploymentId: dep?.id ?? null, addressesHex: binding.addressesHex, cursor: b.cursor });
    return {
      status: 200,
      body: { apiVersion: API_VERSION, requestId: ctx.requestId, ...p, asOf: id.tip },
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

    builds.enforce(s.id, ctx.now, "builds");
    const id = await trusted();
    const dep = await currentDeployment(b.deploymentId);
    const binding = sessions.requireBinding(s.id, b.bindingId, ctx.now);
    const mine = await store.read((v) => v.intentsBySession(s.id));
    enforceLiveIntentCap(
      mine.filter((i) => isLiveUnsigned(i.tx, Date.parse(i.expiresAt), ctx.now)).map((i) => Date.parse(i.expiresAt)),
      ctx.now,
      liveCap,
    );

    // Phase facts and the resources the client says it is acting on.
    let facts: DrawFacts | null = null;
    let latestRef: string | undefined;
    const refsToCheck = [...b.expectedRefs];
    if (b.action === "create") {
      if (!dep.presetIds.includes(b.params.presetId)) throw new ApiError("not_found", "Unknown preset");
      if (!b.expectedRefs.includes(dep.factoryRef)) {
        throw new ApiError("contention", "The factory state changed. Refresh and try again.", { latestRef: dep.factoryRef });
      }
      refsToCheck.push(b.params.creatorSeedRef);
    } else {
      const d = await chain.getDraw(dep.id, b.params.drawId);
      if (!d) throw new ApiError("not_found", "Unknown draw");
      latestRef = d.stateRef ?? undefined;
      facts = { ...d.facts };
      if (b.action === "fill" || b.action === "cancel") {
        const o = await chain.resolveRefs([b.params.orderRef]);
        facts.orderLive = !!o.get(b.params.orderRef);
      }
      const needsRoot = b.action === "order" || b.action === "fill" || b.action === "contribute";
      if (needsRoot && (!d.stateRef || !b.expectedRefs.includes(d.stateRef))) {
        throw new ApiError("contention", "The draw state changed. Refresh and try again.", { latestRef });
      }
    }
    if (refsToCheck.length > 0) {
      const r = await chain.resolveRefs(refsToCheck);
      const gone = refsToCheck.filter((x) => !r.get(x));
      if (gone.length > 0) throw new ApiError("contention", "An expected output is already spent. Refresh and try again.", { latestRef });
    }
    const w = quoteWindow(b.action, id.tip.slot, facts, { admissionsEnd: dep.admissionsEnd, remainingCreates: dep.remainingCreates });
    if (!w.ok) throw new ApiError(w.code, w.reason, { latestRef });

    const clientCap = BigInt(b.maxFeeLovelace);
    const feeCap = clientCap < USER_FEE_CAP_LOVELACE ? clientCap : USER_FEE_CAP_LOVELACE;

    const result = await idem.run(scope, b, async () => {
      const built = await builder.build({
        ...(b as schema.IntentParams),
        deploymentId: dep.id,
        manifestDigest: dep.manifestDigest,
        expectedRefs: b.expectedRefs,
        feeCapLovelace: feeCap.toString(),
        window: { lowerSlot: w.lowerSlot, upperSlotExclusive: w.upperSlotExclusive },
        wallet: { changeHex: binding.changeHex, receiveHex: binding.receiveHex, utxoRefs: binding.matchedRefs, collateralRefs: binding.collateralRefs },
      });
      if (!/^[0-9a-f]{64}$/.test(built.bodyHash)) throw new Error("builder returned a malformed body hash");
      if (!/^(0|[1-9]\d*)$/.test(built.feeLovelace)) throw new Error("builder returned a malformed fee");
      if (BigInt(built.feeLovelace) > feeCap) {
        throw new ApiError("fee_cap_exceeded", `The network fee ${built.feeLovelace} exceeds the cap ${feeCap}.`);
      }
      const presented = transition(newTrack(w.upperSlotExclusive), { type: "presented" }, iso(ctx.now));
      if (!presented.ok) throw new Error(presented.reason);
      const intentId = randomUUID();
      const expiresAt = slotToIso(BigInt(w.upperSlotExclusive));
      const rec: IntentRecord = {
        id: intentId,
        sessionId: s.id,
        deploymentId: dep.id,
        action: b.action,
        params: b.params as Record<string, unknown>,
        idempotencyKey: key,
        bindingId: binding.id,
        bodyHash: built.bodyHash,
        unsignedTxCbor: built.unsignedTxCbor,
        requiredSigners: built.requiredSigners,
        inputs: built.inputs,
        validFrom: w.lowerSlot,
        validUntil: w.upperSlotExclusive,
        expiresAt,
        createdAt: iso(ctx.now),
        tx: presented.track,
      };
      const resBody = {
        apiVersion: API_VERSION,
        requestId: ctx.requestId,
        deploymentId: dep.id,
        id: intentId,
        action: b.action,
        bodyHash: built.bodyHash,
        unsignedTxCbor: built.unsignedTxCbor,
        requiredSigners: built.requiredSigners,
        inputs: built.inputs,
        outputs: built.outputs,
        expectedEffects: built.expectedEffects,
        feeLovelace: built.feeLovelace,
        totalCollateral: built.totalCollateral,
        collateralReturn: built.collateralReturn,
        walletNet: built.walletNet,
        validFrom: w.lowerSlot,
        validUntil: w.upperSlotExclusive,
        expiresAt,
        tip: id.tip,
        manifestDigest: dep.manifestDigest,
      };
      return { status: 201, body: resBody, ops: [{ t: "intent", v: rec }] };
    });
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
      apiVersion: API_VERSION,
      requestId: ctx.requestId,
      deploymentId: rec.deploymentId,
      id: rec.id,
      txHash: rec.tx.txHash,
      status: rec.tx.status,
      statusUrl: `${PREFIX}/intents/${rec.id}`,
    };
  }

  async function witness(ctx: Ctx, intentId: string): Promise<Reply> {
    const s = mutation(ctx);
    const key = schema.idempotencyKey(ctx.req.headers["idempotency-key"]);
    const b = schema.witness(await body(ctx));
    const rec = await ownIntent(ctx, intentId, s);
    ctx.action = rec.action;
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
      if (!/^[0-9a-f]{64}$/.test(assembled.txHash)) throw new Error("builder returned a malformed tx hash");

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
      const live = await chain.resolveRefs(rec.inputs);
      if (rec.inputs.some((r) => !live.get(r))) {
        throw new ApiError("contention", "An input of this quote is already spent. Refresh and build again.");
      }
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

  function txView(rec: { tx: TxTrack }) {
    return {
      txHash: rec.tx.txHash,
      status: rec.tx.status,
      validUntil: rec.tx.validUntil,
      inclusion: rec.tx.inclusion,
      validContract: rec.tx.validContract,
      effects: rec.tx.effects,
      lastCheckedAt: rec.tx.lastCheckedAt,
      recovery: recoveryText(rec.tx),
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
    if (BigInt(id.tip.slot) >= BigInt(rec.validUntil)) {
      const t = transition(rec.tx, { type: "quote_expired", tipSlot: id.tip.slot }, iso(ctx.now));
      if (t.ok) {
        const r = await store.commit([{ t: "intent", v: { ...rec, tx: t.track } }], (v) =>
          JSON.stringify(v.intent(rec.id)?.tx) === JSON.stringify(rec.tx) ? true : "changed",
        );
        if (r.ok) return { ...rec, tx: t.track };
      }
    }
    return rec;
  }

  async function getIntent(ctx: Ctx, intentId: string): Promise<Reply> {
    reads.enforce(clientIp(ctx), ctx.now, "reads");
    const rec = await refreshed(ctx, await ownIntent(ctx, intentId, readSession(ctx)));
    ctx.action = rec.action;
    return { status: 200, body: { apiVersion: API_VERSION, requestId: ctx.requestId, deploymentId: rec.deploymentId, id: rec.id, ...txView(rec) } };
  }

  async function getTx(ctx: Ctx, hash: string): Promise<Reply> {
    reads.enforce(clientIp(ctx), ctx.now, "reads");
    schema.pathTxHash(hash);
    const tracked = await store.read((v) => v.intentByTx(hash));
    if (tracked) {
      const rec = await refreshed(ctx, tracked);
      const s = readSession(ctx);
      const out: Record<string, unknown> = { apiVersion: API_VERSION, requestId: ctx.requestId, ...txView(rec) };
      if (s && s.id === rec.sessionId) out.id = rec.id;
      return { status: 200, body: out };
    }
    await trusted();
    const o = await chain.txStatus(hash, {});
    const base = { apiVersion: API_VERSION, requestId: ctx.requestId, txHash: hash, validUntil: null, lastCheckedAt: iso(ctx.now) };
    if (o.kind === "included") {
      const status = !o.validContract ? "included_script_failure" : o.depth >= 3 ? "confirmed" : "included";
      return {
        status: 200,
        body: { ...base, status, inclusion: { blockHash: o.blockHash, slot: o.slot, depth: o.depth }, validContract: o.validContract, effects: o.effects ?? null, recovery: "" },
      };
    }
    if (o.kind === "unavailable") throw new ApiError("provider_unavailable", "Could not look up the transaction.");
    return {
      status: 200,
      body: { ...base, status: "not_seen", inclusion: null, validContract: null, effects: null, recovery: "Not seen on chain yet. This is not proof of expiry." },
    };
  }

  async function createJob(ctx: Ctx): Promise<Reply> {
    const s = mutation(ctx);
    const key = schema.idempotencyKey(ctx.req.headers["idempotency-key"]);
    const b = schema.job(await body(ctx));
    const scope = { deploymentId: b.deploymentId, actor: s.id, operation: "job", key };
    const replay = await idem.lookup(scope, b);
    if (replay) return { status: replay.status, body: replay.body };
    await trusted();
    const dep = await currentDeployment(b.deploymentId);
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
      const resBody = { apiVersion: API_VERSION, requestId: ctx.requestId, deploymentId: dep.id, jobId: job.jobId, phase: job.phase, statusUrl: `${PREFIX}/jobs/${job.jobId}` };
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
    return {
      status: 200,
      body: {
        apiVersion: API_VERSION,
        requestId: ctx.requestId,
        deploymentId: j.deploymentId,
        jobId: j.jobId,
        drawId: j.drawId,
        phase: j.phase,
        lastConfirmedHash: j.lastConfirmedHash,
        next: j.next,
        terminalReason: j.terminalReason,
      },
    };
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
      headers: {},
    };
    let reply: Reply;
    let code: string | undefined;
    try {
      reply = await route(ctx);
    } catch (e) {
      const err = toApiError(e);
      code = err.code;
      reply = { status: err.status, body: err.envelope(ctx.requestId), headers: err.headers() };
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
