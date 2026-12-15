// Secret files must be owner-only, except a systemd credential in this unit's
// private CREDENTIALS_DIRECTORY (root-owned, 0440 with an ACL for the unit user).
// Offline: temporary files only.
import { afterEach, describe, expect, it } from "vitest"
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ownerOnly } from "./connect.mjs"

const me = process.getuid!()
const dirs: string[] = []
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "owner-only-")); dirs.push(d); return d }
const file = (dir: string, name: string, mode: number) => { const p = join(dir, name); writeFileSync(p, "x"); chmodSync(p, mode); return p }
afterEach(() => { for (const d of dirs.splice(0)) { chmodSync(d, 0o700); rmSync(d, { recursive: true, force: true }) } })

describe("ownerOnly", () => {
  it("accepts owner-only files and refuses group or other bits outside a credential directory", () => {
    const d = fresh()
    expect(() => ownerOnly(file(d, "a", 0o600), { env: {} })).not.toThrow()
    expect(() => ownerOnly(file(d, "b", 0o400), { env: {} })).not.toThrow()
    for (const m of [0o640, 0o440, 0o604, 0o644]) expect(() => ownerOnly(file(d, "m" + m.toString(8), m), { env: {} })).toThrow(/not owner-only/)
  })

  it("accepts a 0440 or 0400 file directly inside CREDENTIALS_DIRECTORY owned by the root uid", () => {
    const d = fresh()
    const opts = { env: { CREDENTIALS_DIRECTORY: d }, rootUid: me }
    const a = file(d, "provider.env", 0o440), b = file(d, "route", 0o400)
    chmodSync(d, 0o550)
    expect(() => ownerOnly(a, opts)).not.toThrow()
    expect(() => ownerOnly(b, opts)).not.toThrow()
  })

  it("refuses credential lookalikes", () => {
    const d = fresh(), other = fresh()
    const opts = { env: { CREDENTIALS_DIRECTORY: d }, rootUid: me }
    const writable = file(d, "w", 0o460), otherBit = file(d, "o", 0o444), exec = file(d, "x", 0o540)
    for (const p of [writable, otherBit, exec]) expect(() => ownerOnly(p, opts)).toThrow(/not owner-only/)
    // Not inside the credential directory, or a nested path, or a symlink out of it.
    const outside = file(other, "provider.env", 0o440)
    expect(() => ownerOnly(outside, opts)).toThrow(/not owner-only/)
    mkdirSync(join(d, "sub")); const nested = file(join(d, "sub"), "p", 0o440)
    expect(() => ownerOnly(nested, opts)).toThrow(/not owner-only/)
    symlinkSync(outside, join(d, "link"))
    expect(() => ownerOnly(join(d, "link"), opts)).toThrow(/not owner-only/)
    // Owner is not root, the directory is group/other-writable, or no directory is set.
    expect(() => ownerOnly(file(d, "u", 0o440), { ...opts, rootUid: me + 1 })).toThrow(/not owner-only/)
    expect(() => ownerOnly(file(d, "r", 0o440), { env: {}, rootUid: me })).toThrow(/not owner-only/)
    expect(() => ownerOnly(file(d, "rel", 0o440), { env: { CREDENTIALS_DIRECTORY: "relative" }, rootUid: me })).toThrow(/not owner-only/)
    const loose = fresh(); const lf = file(loose, "p", 0o440); chmodSync(loose, 0o770)
    expect(() => ownerOnly(lf, { env: { CREDENTIALS_DIRECTORY: loose }, rootUid: me })).toThrow(/not owner-only/)
  })
})
