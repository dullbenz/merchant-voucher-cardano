// Check the compiled protocol domain as well as the current source files.
import { describe, expect, it } from "vitest"
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { FACTORY_TOKEN_HEX } from "../chain/abi.mjs"
import { applyFamily } from "../chain/apply.mjs"

const root = resolve(__dirname, "../../../..")
const blueprintPath = join(root, "blueprint/plutus.json")
const hex = (s: string) => Buffer.from(s).toString("hex")
const retired = String.fromCharCode(115, 116, 101, 101, 108)
const legacy = (s: string) => s.toLowerCase().includes(retired)
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? (n === "node_modules" ? [] : files(p)) : [p]
  })
}

describe("SealDraw namespace", () => {
  it("the factory token is SEALDRAW/v1/factory", () => {
    expect(FACTORY_TOKEN_HEX).toBe(hex("SEALDRAW/v1/factory"))
  })

  it.runIf(existsSync(blueprintPath))(
    "compiled draw and factory scripts carry SEALDRAW/v1 and no legacy name",
    () => {
      const bp = JSON.parse(readFileSync(blueprintPath, "utf8"))
      const titles = bp.validators.map((v: any) => v.title)
      expect(titles.some((t: string) => legacy(t))).toBe(false)
      const fam = applyFamily(bp, {
        bootstrapRef: { txHash: "ab".repeat(32), outputIndex: 0 },
        settingsPolicy: "5e".repeat(28),
        settingsName: "73657474696e6773",
        magic: 1,
      })
      for (const code of [fam.draw.code, fam.factory.code]) {
        expect(legacy(Buffer.from(code, "hex").toString("latin1"))).toBe(false)
      }
      expect(fam.draw.code.includes(hex("SEALDRAW/v1/"))).toBe(true)
      expect(fam.factory.code.includes(hex("SEALDRAW/v1/factory"))).toBe(true)
    },
    120_000,
  )

  it("this lane's sources name nothing the legacy way", () => {
    const scope = [
      ...files(join(root, "off-chain/src/seal-draw")),
      ...files(join(root, "on-chain/lib/seal_draw")),
      join(root, "on-chain/validators/seal_draw.ak"),
      join(root, "on-chain/validators/seal_draw_factory.ak"),
      join(root, "off-chain/deployments/seal-draw-preprod.template.json"),
      join(root, "spec/seal-draw-pilot.md"),
    ]
    const hits: string[] = []
    for (const p of scope) {
      const relative = p.slice(root.length + 1)
      if (legacy(relative)) hits.push(relative)
      readFileSync(p, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (legacy(line)) hits.push(relative + ":" + (i + 1))
        })
    }
    expect(hits).toEqual([])
  })
})
