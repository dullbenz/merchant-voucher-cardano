// Anonymous sessions, CSRF tokens and wallet bindings.
//
// A session starts on same-origin context acquisition (GET /context). Its id
// travels only in a `__Host-` cookie (Secure, HttpOnly, SameSite=Strict,
// Path=/); its CSRF token is returned in the X-CSRF-Token response header and
// must be echoed in the X-CSRF-Token request header on every mutation.
//
// A wallet binding records what /wallet/check verified for this session. It
// is short-lived; issuing a new one (reconnect) revokes the session's older
// bindings. A stale, revoked, expired or foreign binding is a 412 for new
// quotes. Tx hash tracking lives on intents in the store, independently of
// bindings, and sessions are process memory: a restart ends sessions, never
// tracking.
import { randomBytes, timingSafeEqual } from "node:crypto";

import { ApiError } from "./errors.js";

export const SESSION_COOKIE = "__Host-sd_session";
export const CSRF_HEADER = "x-csrf-token";
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const BINDING_TTL_MS = 5 * 60 * 1000;

export type Session = { id: string; csrf: string; createdAtMs: number; expiresAtMs: number };

export type BindingData = {
  networkId: number;
  changeHex: string;
  receiveHex: string;
  /** Wallet-declared addresses that matched, for position lookups. */
  addressesHex: string[];
  matchedRefs: string[];
  collateralRefs: string[];
};

export type Binding = BindingData & {
  id: string;
  sessionId: string;
  issuedAtMs: number;
  expiresAtMs: number;
  revoked: boolean;
};

export function newToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function sessionCookie(id: string, maxAgeSeconds = SESSION_TTL_MS / 1000): string {
  return `${SESSION_COOKIE}=${id}; Path=/; Max-Age=${Math.floor(maxAgeSeconds)}; Secure; HttpOnly; SameSite=Strict`;
}

export function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export class Sessions {
  private sessions = new Map<string, Session>();
  private bindings = new Map<string, Binding>();

  constructor(
    private opts: { sessionTtlMs?: number; bindingTtlMs?: number; maxSessions?: number } = {},
  ) {}

  get bindingTtlMs(): number {
    return this.opts.bindingTtlMs ?? BINDING_TTL_MS;
  }

  start(nowMs: number): Session {
    this.sweep(nowMs);
    const s: Session = {
      id: newToken(),
      csrf: newToken(),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + (this.opts.sessionTtlMs ?? SESSION_TTL_MS),
    };
    this.sessions.set(s.id, s);
    return s;
  }

  get(id: string | undefined, nowMs: number): Session | undefined {
    if (!id) return undefined;
    const s = this.sessions.get(id);
    if (!s || s.expiresAtMs <= nowMs) return undefined;
    return s;
  }

  /** The session for a mutation: cookie present and live, CSRF header matching. */
  requireMutation(cookieId: string | undefined, csrf: string | undefined, nowMs: number): Session {
    const s = this.get(cookieId, nowMs);
    if (!s) throw new ApiError("session_missing", "No live session. Reload the page.");
    if (!csrf || !sameSecret(csrf, s.csrf)) throw new ApiError("csrf_mismatch", "Missing or wrong CSRF token.");
    return s;
  }

  /** Issue a binding; earlier bindings of the session are revoked (rotation). */
  bind(sessionId: string, data: BindingData, nowMs: number): Binding {
    for (const b of this.bindings.values()) if (b.sessionId === sessionId) b.revoked = true;
    const b: Binding = {
      ...data,
      id: newToken(18),
      sessionId,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + this.bindingTtlMs,
      revoked: false,
    };
    this.bindings.set(b.id, b);
    return b;
  }

  /** Revoke every binding of the session (wallet change / disconnect). */
  revokeAll(sessionId: string): void {
    for (const b of this.bindings.values()) if (b.sessionId === sessionId) b.revoked = true;
  }

  requireBinding(sessionId: string, bindingId: string, nowMs: number): Binding {
    const b = this.bindings.get(bindingId);
    // A foreign binding looks the same as a missing one: no existence oracle.
    if (!b || b.sessionId !== sessionId) throw new ApiError("binding_missing", "No verified wallet binding. Check the wallet again.");
    if (b.revoked || b.expiresAtMs <= nowMs) throw new ApiError("binding_stale", "The wallet binding is stale. Check the wallet again.");
    return b;
  }

  /** A binding to extend with another UTxO page (wallet/check cursor). Expired or foreign → undefined. */
  continuation(sessionId: string, bindingId: string, nowMs: number): Binding | undefined {
    const b = this.bindings.get(bindingId);
    return b && b.sessionId === sessionId && !b.revoked && b.expiresAtMs > nowMs ? b : undefined;
  }

  private sweep(nowMs: number): void {
    // Revoked bindings stay until they expire so a late use reports "stale", not "missing".
    for (const [k, b] of this.bindings) if (b.expiresAtMs + this.bindingTtlMs <= nowMs) this.bindings.delete(k);
    for (const [k, s] of this.sessions) if (s.expiresAtMs <= nowMs) this.sessions.delete(k);
    const max = this.opts.maxSessions ?? 100_000;
    for (const k of this.sessions.keys()) {
      if (this.sessions.size < max) break;
      this.sessions.delete(k);
    }
  }
}
