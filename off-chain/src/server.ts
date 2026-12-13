import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  BlockfrostProvider,
  type BuiltTx,
  type Payer,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { config as loadDotenv } from "dotenv";

import { parseReceiptName, type DrawTerms } from "./encoding.js";
import { type DrawState, type Escrow, LIMITS } from "./escrow.js";
import { REFUND_DELAY_MS, refundOnlyNotice, type LotBillProvider } from "./lottery.js";
import { demeterUrl } from "./node.js";
import { chainTime } from "./settings.js";
import { reviewState, type Get, type ReviewState } from "./review.js";

// The local SealDraw server: a static page and a same-origin JSON API, bound to
// 127.0.0.1. It reads the chain and builds transactions; a browser wallet only
// signs. The provider key (if any) stays in this process: it is read from
// off-chain/.env.local, never sent to the browser, and scrubbed from every
// error the server returns.
//
// Two modes, chosen by the shared ../.env seam:
//   • devnet (INDEXER_URL set, e.g. by `just -f devnet/Justfile dev`): the
//     server deploys Settings and both lottery instances on start, and holds
//     throwaway devnet wallets funded by Yaci's faucet, labeled as such;
//   • preprod: the network is checked from the provider (network magic 1)
//     before anything is served as Preprod. Phase A has no Preprod deployment,
//     so the server shows the identity check and builds nothing.
//
// Draws under this deployment only refund. Building a CreateDraw or a
// PlaceOrder requires the acknowledgement of the refund-only notice.

export const DEFAULT_PORT = 8787;

/** The identifier a client sends to acknowledge `notice`. */
export function noticeId(notice: string): string {
  return createHash("sha256").update(notice).digest("hex").slice(0, 16);
}

export type Instance = {
  key: "canonical" | "test";
  label: string;
  escrow: Escrow;
  notice: string;
  noticeId: string;
};

export function instance(key: "canonical" | "test", escrow: Escrow): Instance {
  const notice = refundOnlyNotice(escrow.refundDelayMs);
  return {
    key,
    label:
      escrow.refundDelayMs === REFUND_DELAY_MS
        ? "canonical (refunds from close + 7 days)"
        : `TEST INSTANCE (refunds from close + ${escrow.refundDelayMs / 1000} s)`,
    escrow,
    notice,
    noticeId: noticeId(notice),
  };
}

export type ServerContext = {
  mode: "devnet" | "preprod" | "review";
  /** Review mode only: the read-only state of the closed Preprod demo. */
  review?: () => Promise<ReviewState>;
  identity: { ok: boolean; network: string; magic?: number; detail: string };
  instances: Instance[];
  provider?: LotBillProvider;
  /** Server-held throwaway wallets; devnet only. */
  wallets?: {
    create(name: string): Promise<{ name: string; address: string }>;
    get(name: string): { name: string; address: string; payer: Payer } | undefined;
    list(): { name: string; address: string }[];
  };
  /** Strings never to send to a client (the provider key, its host). */
  secrets: string[];
  /** The directory of the static page. */
  webDir: string;
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

// Review mode serves only its own read-only page.
const REVIEW_STATIC: Record<string, [string, string]> = {
  "/": ["review.html", "text/html; charset=utf-8"],
  "/review.js": ["review.js", "text/javascript; charset=utf-8"],
  "/review.css": ["review.css", "text/css; charset=utf-8"],
  "/review-inter.woff2": ["review-inter.woff2", "font/woff2"],
  "/review-barlow.woff2": ["review-barlow.woff2", "font/woff2"],
  "/review-fonts.txt": ["review-fonts.txt", "text/plain; charset=utf-8"],
};

const STATIC: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};

const json = (v: unknown) =>
  JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

/** Lovelace from an ADA amount given as a decimal string or number. */
export function lovelace(ada: unknown, what: string): bigint {
  const s = String(ada ?? "").trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new HttpError(400, `${what}: an ADA amount like 5 or 2.5`);
  const [whole, frac = ""] = s.split(".");
  return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
}

function parseRef(ref: unknown): { txHash: string; outputIndex: number } {
  const m = /^([0-9a-f]{64})#(\d+)$/.exec(String(ref ?? ""));
  if (!m) throw new HttpError(400, "an output reference like <tx hash>#<index>");
  return { txHash: m[1], outputIndex: Number(m[2]) };
}

const lovelaceOf = (u: UTxO) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
const refText = (u: UTxO) => `${u.input.txHash}#${u.input.outputIndex}`;

/** A draw as the page shows it. */
function drawView(state: DrawState, escrow: Escrow, now: number) {
  const terms = state.pot?.terms ?? state.shards[0]?.terms ?? state.orders[0]?.terms;
  if (terms === undefined) return null;
  const refundsOpenAt = escrow.refundsOpenAt(terms);
  const phase = now < terms.closeTime ? "sale open" : now < refundsOpenAt ? "closed; refunds not open yet" : "refunds open";
  const sealAvailable =
    state.pot === null
      ? { ok: false, reason: "the pot was reclaimed" }
      : state.pot.sealed !== null
        ? { ok: false, reason: "already sealed" }
        : state.shards.length < 2
          ? { ok: false, reason: "a shard was closed: the seal is no longer available" }
          : now < terms.closeTime
            ? { ok: false, reason: "only from the close" }
            : { ok: true, reason: "" };
  return {
    drawId: state.drawId,
    terms: { ...terms, ticketPrice: terms.ticketPrice, seed: terms.seed },
    refundsOpenAt,
    phase,
    pot: state.pot && { ref: refText(state.pot.utxo), lovelace: lovelaceOf(state.pot.utxo), sealed: state.pot.sealed },
    shards: state.shards.map((s) => ({
      ref: refText(s.utxo),
      index: s.index,
      sold: s.sold,
      refunded: s.refunded,
      lovelace: lovelaceOf(s.utxo),
    })),
    orders: state.orders.map((o) => ({
      ref: refText(o.utxo),
      qty: o.qty,
      maxFillerFee: o.maxFillerFee,
      receiptLovelace: o.receiptLovelace,
      owner: o.owner,
      recipient: o.recipient,
      lovelace: lovelaceOf(o.utxo),
    })),
    sealAvailable,
  };
}

/** The request handler. Exported so tests can drive it without a chain. */
export function createHandler(ctx: ServerContext) {
  const pending = new Map<string, BuiltTx>();

  const redact = (text: string) =>
    ctx.secrets.filter((s) => s.length >= 4).reduce((t, s) => t.split(s).join("[redacted]"), text);

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(redact(json(body)));
  };

  const readBody = (req: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > 1_000_000) reject(new HttpError(413, "request too large"));
        else chunks.push(c);
      });
      req.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve(text ? JSON.parse(text) : {});
        } catch {
          reject(new HttpError(400, "the body is not JSON"));
        }
      });
      req.on("error", reject);
    });

  const chain = () => {
    if (ctx.provider === undefined) throw new HttpError(503, "no chain provider is configured");
    return ctx.provider;
  };

  const inst = (key: unknown) => {
    const found = ctx.instances.find((i) => i.key === key);
    if (found === undefined) {
      throw new HttpError(409, ctx.instances.length === 0 ? "no deployment on this network" : "unknown instance");
    }
    return found;
  };

  /** The payer of a build: a server-held devnet wallet, or a browser wallet's snapshot. */
  const payerOf = (signer: unknown): { payer: Payer; held: boolean } => {
    const s = (signer ?? {}) as { devnet?: string; changeAddress?: string; utxos?: string[] };
    if (typeof s.devnet === "string") {
      const w = ctx.wallets?.get(s.devnet);
      if (w === undefined) throw new HttpError(400, "no such devnet wallet");
      return { payer: w.payer, held: true };
    }
    if (typeof s.changeAddress === "string" && Array.isArray(s.utxos)) {
      return { payer: { changeAddress: s.changeAddress, utxos: s.utxos }, held: false };
    }
    throw new HttpError(400, "signer: a devnet wallet name, or a wallet's change address and UTxOs");
  };

  async function drawOf(i: Instance, drawId: unknown): Promise<DrawState> {
    const state = await i.escrow.read(String(drawId ?? ""));
    if (state.pot === null && state.shards.length === 0 && state.orders.length === 0) {
      throw new HttpError(404, "no such draw at this instance");
    }
    return state;
  }
  const termsOf = (s: DrawState): DrawTerms => {
    const t = s.pot?.terms ?? s.shards[0]?.terms;
    if (t === undefined) throw new HttpError(409, "the draw's pot and shards are gone");
    return t;
  };

  async function build(body: Record<string, unknown>): Promise<BuiltTx> {
    const i = inst(body.instance);
    const { payer } = payerOf(body.signer);
    const e = i.escrow;
    const action = String(body.action ?? "");
    if ((action === "create" || action === "order") && body.ack !== i.noticeId) {
      throw new HttpError(412, "acknowledge the refund-only notice first", { notice: i.notice, noticeId: i.noticeId });
    }
    switch (action) {
      case "create": {
        const closeIn = Number(body.closeInSeconds);
        if (!Number.isInteger(closeIn) || closeIn < 90) throw new HttpError(400, "closeInSeconds: at least 90");
        const now = await chainTime(chain());
        const closeTime = Math.ceil((now + 20_000 + closeIn * 1000) / 1000) * 1000;
        return (
          await e.createDraw(payer, {
            closeTime,
            ticketPrice: lovelace(body.ticketPriceAda, "ticket price"),
            seed: body.seedAda === undefined || body.seedAda === "" ? 0n : lovelace(body.seedAda, "seed"),
            ttlMs: 20_000,
          })
        ).built;
      }
      case "order": {
        const state = await drawOf(i, body.drawId);
        return (
          await e.placeOrder(payer, {
            terms: termsOf(state),
            qty: Number(body.qty),
            maxFillerFee:
              body.maxFillerFeeAda === undefined || body.maxFillerFeeAda === ""
                ? undefined
                : lovelace(body.maxFillerFeeAda, "filler fee"),
          })
        ).built;
      }
      case "fill": {
        const state = await drawOf(i, body.drawId);
        const ref = parseRef(body.orderRef);
        const order = state.orders.find((o) => o.utxo.input.txHash === ref.txHash && o.utxo.input.outputIndex === ref.outputIndex);
        const shard = state.shards.find((s) => s.index === Number(body.shardIndex));
        if (order === undefined || shard === undefined) throw new HttpError(409, "that order or shard is no longer there");
        return (await e.fill(payer, order, shard)).built;
      }
      case "cancel": {
        const state = await drawOf(i, body.drawId);
        const ref = parseRef(body.orderRef);
        const order = state.orders.find((o) => o.utxo.input.txHash === ref.txHash && o.utxo.input.outputIndex === ref.outputIndex);
        if (order === undefined) throw new HttpError(409, "that order is no longer there");
        return (await e.cancel(payer, order)).built;
      }
      case "seal": {
        const state = await drawOf(i, body.drawId);
        if (state.pot === null) throw new HttpError(409, "the pot was reclaimed: the seal is no longer available");
        return (await e.seal(payer, state.pot, state.shards)).built;
      }
      case "refund": {
        const state = await drawOf(i, body.drawId);
        const name = String(body.receipt ?? "");
        const r = parseReceiptName(name);
        const shard = r && state.shards.find((s) => s.index === r.index);
        if (r === null || r.drawId !== state.drawId || !shard) throw new HttpError(409, "not a receipt of this draw's shards");
        const holder = await e.payerAddress(payer);
        const unit = e.policyId + name;
        const utxo = (await chain().fetchAddressUTxOs(holder)).find((u) => u.output.amount.some((a) => a.unit === unit));
        if (utxo === undefined) throw new HttpError(409, "the signing wallet does not hold that receipt");
        return (await e.refund(payer, utxo, shard)).built;
      }
      case "reclaim": {
        const state = await drawOf(i, body.drawId);
        if (state.pot === null) throw new HttpError(409, "the pot was already reclaimed");
        return (await e.reclaimPot(payer, state.pot)).built;
      }
      case "closeShard": {
        const state = await drawOf(i, body.drawId);
        const shard = state.shards.find((s) => s.index === Number(body.index));
        if (shard === undefined) throw new HttpError(409, "that shard is no longer there");
        return (await e.closeShard(payer, shard)).built;
      }
      default:
        throw new HttpError(400, "unknown action");
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;

    // Only this machine's own page: a Host other than 127.0.0.1 or localhost
    // (DNS rebinding) is refused, and so is a POST that is not JSON (a
    // cross-site form cannot send one without the browser asking first).
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (host !== "127.0.0.1" && host !== "localhost") throw new HttpError(421, "this server answers on 127.0.0.1 only");
    if (req.method === "POST" && !(req.headers["content-type"] ?? "").startsWith("application/json")) {
      throw new HttpError(415, "send JSON");
    }

    // Review mode: read-only. No build, submit, wallet or draw route exists.
    if (ctx.mode === "review") {
      if (req.method !== "GET") throw new HttpError(405, "read-only reviewer mode: nothing can be built or submitted here");
      if (path === "/api/info") {
        send(res, 200, { mode: ctx.mode, identity: ctx.identity, readOnly: true });
        return;
      }
      if (path === "/api/review") {
        send(res, 200, ctx.review ? await ctx.review() : { connected: false, reason: "no provider" });
        return;
      }
      if (!(path in REVIEW_STATIC)) throw new HttpError(404, "not found");
    }

    const table = ctx.mode === "review" ? REVIEW_STATIC : STATIC;
    if (req.method === "GET" && path in table) {
      const [file, type] = table[path];
      res.writeHead(200, {
        "content-type": type,
        "cache-control": "no-store",
        "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'",
        "x-content-type-options": "nosniff",
      });
      res.end(readFileSync(join(ctx.webDir, file)));
      return;
    }

    if (req.method === "GET" && path === "/api/info") {
      send(res, 200, {
        mode: ctx.mode,
        identity: ctx.identity,
        refundOnly: true,
        heldWallets: ctx.wallets !== undefined,
        limits: LIMITS,
        instances: ctx.instances.map((i) => ({
          key: i.key,
          label: i.label,
          policyId: i.escrow.policyId,
          address: i.escrow.scripts.address,
          refundDelayMs: i.escrow.refundDelayMs,
          notice: i.notice,
          noticeId: i.noticeId,
        })),
      });
      return;
    }

    if (req.method === "GET" && path === "/api/draws") {
      const i = inst(url.searchParams.get("instance"));
      const now = await chainTime(chain());
      const draws = [...(await i.escrow.readAll()).values()]
        .map((d) => drawView(d, i.escrow, now))
        .filter((d) => d !== null);
      send(res, 200, { now, draws });
      return;
    }

    if (path === "/api/wallets") {
      if (ctx.wallets === undefined) throw new HttpError(404, "server-held wallets exist on a devnet only");
      if (req.method === "POST") {
        const name = String((await readBody(req)).name ?? "").trim();
        if (!/^[A-Za-z0-9 _-]{1,24}$/.test(name)) throw new HttpError(400, "name: 1-24 letters, digits, spaces, - or _");
        send(res, 200, await ctx.wallets.create(name));
        return;
      }
      const list = await Promise.all(
        ctx.wallets.list().map(async (w) => {
          const utxos = await chain().fetchAddressUTxOs(w.address);
          const receipts = utxos.flatMap((u) =>
            u.output.amount.flatMap((a) => {
              const i = ctx.instances.find((x) => a.unit.startsWith(x.escrow.policyId));
              const r = i && parseReceiptName(a.unit.slice(i.escrow.policyId.length));
              return i && r ? [{ instance: i.key, name: a.unit.slice(i.escrow.policyId.length), ...r }] : [];
            }),
          );
          return { ...w, lovelace: utxos.reduce((s, u) => s + lovelaceOf(u), 0n), receipts };
        }),
      );
      send(res, 200, { wallets: list });
      return;
    }

    if (req.method === "POST" && path === "/api/build") {
      const body = await readBody(req);
      const { held } = payerOf(body.signer);
      const built = await build(body);
      if (held) {
        await built.sign();
        await built.submit();
        send(res, 200, { txHash: built.txHash, status: "submitted" });
      } else {
        pending.set(built.txHash, built);
        if (pending.size > 50) pending.delete(pending.keys().next().value!);
        send(res, 200, { txHash: built.txHash, tx: built.tx, status: "to sign" });
      }
      return;
    }

    if (req.method === "POST" && path === "/api/submit") {
      const body = await readBody(req);
      const built = pending.get(String(body.txHash ?? ""));
      if (built === undefined) throw new HttpError(404, "no transaction built here with that hash");
      if (typeof body.witnessSet !== "string") throw new HttpError(400, "witnessSet: the wallet's signTx result");
      await built.addWitnesses(body.witnessSet);
      await built.submit();
      pending.delete(built.txHash);
      send(res, 200, { txHash: built.txHash, status: "submitted" });
      return;
    }

    const tx = /^\/api\/tx\/([0-9a-f]{64})$/.exec(path);
    if (req.method === "GET" && tx) {
      let confirmed = false;
      try {
        confirmed = (await chain().fetchUTxOs(tx[1])).length > 0;
      } catch {
        confirmed = false;
      }
      send(res, 200, { txHash: tx[1], status: confirmed ? "confirmed" : "pending" });
      return;
    }

    throw new HttpError(404, "not found");
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      await route(req, res);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 400;
      const extra = e instanceof HttpError ? e.extra : {};
      const message = e instanceof Error ? e.message : String(e);
      send(res, status, { error: message.slice(0, 2000), ...extra });
    }
  };
}

/**
 * Preprod's identity from the configured provider's genesis: network magic 1.
 * A CIP-30 wallet's network id is 0 for every testnet, so it is not used.
 */
export async function preprodIdentity(genesis: () => Promise<unknown>): Promise<ServerContext["identity"]> {
  try {
    const magic = Number((await genesis() as { network_magic?: unknown } | null)?.network_magic);
    return magic === 1
      ? { ok: true, network: "preprod", magic, detail: "network magic 1 (Preprod), read from the provider" }
      : { ok: false, network: "preprod", magic, detail: `the provider reports network magic ${magic}, not Preprod's 1` };
  } catch {
    return { ok: false, network: "preprod", detail: "the provider did not answer the identity check" };
  }
}

// ---------- Starting the server ----------

/**
 * The reviewer context: Preprod only, read-only, whatever ../.env says about a
 * devnet (a stale INDEXER_URL is ignored). The key stays in this process.
 */
export function reviewContext(webDir: string, key: string, record: unknown, ttlMs = 30_000, getOverride?: Get): ServerContext {
  const base: ServerContext = {
    mode: "review",
    identity: { ok: false, network: "preprod", detail: "" },
    instances: [],
    secrets: key ? [key] : [],
    webDir,
  };
  if (key === "") {
    base.identity.detail = "disconnected: no provider key (DEMETER_API_KEY in off-chain/.env.local)";
    base.review = async () => reviewState(undefined, record);
    return base;
  }
  const url = demeterUrl("preprod", key);
  base.secrets.push(url, new URL(url).host);
  const provider = new BlockfrostProvider(url);
  let cached: { at: number; state: ReviewState } | undefined;
  base.review = async () => {
    if (cached && Date.now() - cached.at < ttlMs) return cached.state;
    const state = await reviewState(getOverride ?? ((path) => provider.get(path)), record);
    base.identity = state.connected && state.identityOk
      ? { ok: true, network: "preprod", magic: 1, detail: "Preprod verified: magic 1, system start, pinned block, protocol limits" }
      : { ok: false, network: "preprod", detail: state.connected ? "the provider is not verified Preprod" : state.reason };
    cached = { at: Date.now(), state };
    return state;
  };
  base.identity.detail = "checking the provider…";
  return base;
}

async function startContext(webDir: string): Promise<ServerContext> {
  for (const path of ["../.env", ".env.local", ".env"]) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }
  if ((process.env.LOTBILL_REVIEW ?? "").trim() === "preprod") {
    const recordPath = join(dirname(fileURLToPath(import.meta.url)), "..", "deployments", "preprod-demo.json");
    const record = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, "utf8")) : null;
    const ctx = reviewContext(webDir, (process.env.DEMETER_API_KEY ?? "").trim(), record);
    await ctx.review?.();
    return ctx;
  }
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();

  if (indexerUrl !== "") {
    const { Faucet, deployDevnet, devnetWallet } = await import("./devnet.js");
    const { resolveNetwork, resolveNetworkMagic } = await import("./node.js");
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const env = {
      network: "preview" as const,
      networkId: 0 as const,
      provider: { kind: "yaci" as const, url: indexerUrl, adminUrl },
      mnemonic: [],
    };
    const network = await resolveNetwork(env, provider);
    const magic = await resolveNetworkMagic(env, provider);
    const faucet = new Faucet(provider);
    console.log("Devnet: deploying Settings and both lottery instances (about a minute) ...");
    const admin = await devnetWallet(provider, faucet, "platform", "300");
    const d = await deployDevnet(provider, network, magic, admin);
    const held = new Map<string, Awaited<ReturnType<typeof devnetWallet>>>();
    return {
      mode: "devnet",
      identity: { ok: true, network: "local devnet (Yaci DevKit)", magic, detail: "a local throwaway chain; test ADA only" },
      instances: [instance("canonical", d.canonical), instance("test", d.test)],
      provider,
      wallets: {
        async create(name) {
          if (held.has(name)) throw new HttpError(409, "a wallet with that name exists");
          const w = await devnetWallet(provider, faucet, name);
          held.set(name, w);
          return { name, address: w.address };
        },
        get(name) {
          const w = held.get(name);
          return w && { name: w.name, address: w.address, payer: w.wallet };
        },
        list() {
          return [...held.values()].map((w) => ({ name: w.name, address: w.address }));
        },
      },
      secrets: [],
      webDir,
    };
  }

  // Preprod: identity from the provider, never from a wallet.
  const network = (process.env.CARDANO_NETWORK ?? "").trim();
  const key = (process.env.DEMETER_API_KEY ?? "").trim();
  const base: ServerContext = {
    mode: "preprod",
    identity: { ok: false, network: network || "unset", detail: "" },
    instances: [],
    secrets: key ? [key] : [],
    webDir,
  };
  if (network !== "preprod") {
    base.identity.detail = "CARDANO_NETWORK in ../.env is not preprod; nothing is served as Preprod";
    return base;
  }
  if (key === "") {
    base.identity.detail = "no provider key: put DEMETER_API_KEY in off-chain/.env.local (see .env.example)";
    return base;
  }
  const url = demeterUrl("preprod", key);
  base.secrets.push(url, new URL(url).host);
  const provider = new BlockfrostProvider(url);
  base.provider = provider;
  base.identity = await preprodIdentity(() => provider.get("genesis"));
  if (base.identity.ok) {
    base.identity.detail += "; nothing can be built here on Preprod: review the closed Preprod demonstration read-only with `just -f off-chain/Justfile review`";
  }
  return base;
}

async function main() {
  const webDir = join(dirname(fileURLToPath(import.meta.url)), "..", "web");
  const ctx = await startContext(webDir);
  const port = Number(process.env.LOTBILL_PORT ?? DEFAULT_PORT);
  createServer(createHandler(ctx)).listen(port, "127.0.0.1", () => {
    console.log(`SealDraw (${ctx.mode}): http://127.0.0.1:${port}  — ${ctx.identity.detail}`);
    console.log(ctx.mode === "review"
      ? "Read-only reviewer view of the closed TEST-ADA Preprod demo: nothing is built or submitted here."
      : "This deployment only refunds: it never selects or pays a winner.");
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
