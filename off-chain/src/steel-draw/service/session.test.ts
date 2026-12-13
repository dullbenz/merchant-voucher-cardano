import { describe, expect, it } from "vitest";

import { ApiError } from "./errors.js";
import { parseCookie, SESSION_COOKIE, sessionCookie, Sessions, type BindingData } from "./session.js";

const data: BindingData = {
  networkId: 0,
  changeHex: "00aa",
  receiveHex: "00bb",
  addressesHex: ["00aa", "00bb"],
  matchedRefs: [`${"ab".repeat(32)}#0`],
  collateralRefs: [],
};

function status(fn: () => unknown): number {
  try {
    fn();
    return 200;
  } catch (e) {
    if (e instanceof ApiError) return e.status;
    throw e;
  }
}

describe("sessions", () => {
  it("issues random ids and a Secure/HttpOnly/SameSite=Strict __Host- cookie", () => {
    const s = new Sessions();
    const a = s.start(0);
    const b = s.start(0);
    expect(a.id).not.toBe(b.id);
    expect(a.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.csrf).not.toBe(a.id);
    const c = sessionCookie(a.id);
    expect(c.startsWith(`${SESSION_COOKIE}=${a.id};`)).toBe(true);
    for (const attr of ["Secure", "HttpOnly", "SameSite=Strict", "Path=/"]) expect(c).toContain(attr);
    expect(c).not.toContain("Domain");
    expect(parseCookie(`x=1; ${SESSION_COOKIE}=${a.id}; y=2`, SESSION_COOKIE)).toBe(a.id);
  });

  it("mutations need a live session and the matching CSRF token (403)", () => {
    const s = new Sessions();
    const a = s.start(0);
    expect(status(() => s.requireMutation(a.id, a.csrf, 1))).toBe(200);
    expect(status(() => s.requireMutation(a.id, undefined, 1))).toBe(403);
    expect(status(() => s.requireMutation(a.id, a.csrf + "x", 1))).toBe(403);
    expect(status(() => s.requireMutation(undefined, a.csrf, 1))).toBe(403);
    expect(status(() => s.requireMutation("forged", a.csrf, 1))).toBe(403);
    const other = s.start(0);
    expect(status(() => s.requireMutation(a.id, other.csrf, 1))).toBe(403);
  });

  it("bindings rotate, expire and are session-scoped (412)", () => {
    const s = new Sessions({ bindingTtlMs: 1000 });
    const a = s.start(0);
    const b = s.start(0);
    const first = s.bind(a.id, data, 0);
    expect(s.requireBinding(a.id, first.id, 10).id).toBe(first.id);
    const second = s.bind(a.id, data, 20); // reconnect rotates
    const stale = (() => {
      try {
        s.requireBinding(a.id, first.id, 30);
      } catch (e) {
        return e as ApiError;
      }
    })();
    expect(stale?.status).toBe(412);
    expect(stale?.code).toBe("binding_stale");
    expect(status(() => s.requireBinding(a.id, second.id, 30))).toBe(200);
    expect(status(() => s.requireBinding(a.id, second.id, 1020))).toBe(412); // expired
    expect(status(() => s.requireBinding(b.id, second.id, 30))).toBe(412); // foreign
    expect(status(() => s.requireBinding(a.id, "nope", 30))).toBe(412);
  });
});
