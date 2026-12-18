// Wallet history events on V3 terms: the draw's own price and cap, the factory
// as a reference input. Offline, hand-built transactions.
import { describe, expect, it } from "vitest"
import { serializeData } from "@meshsdk/core"
import * as A from "../chain/abi.mjs"
import { toBech32 } from "../chain/decode.mjs"
import { addressHex } from "../adapters/common.mjs"
import { walletEvents, createWalletHistory } from "./wallet-history.mjs"
// @ts-expect-error Informal JavaScript test helper.
import { manifest } from "../worker/world.test-helper.mjs"

const net = A.NETWORKS.preprod
const policy = "ad".repeat(28), factory = "dd".repeat(28)
const ctx = { policy, factory, network: net }
const drawAddress = toBech32({ script: policy }, net)
const creator = { key: "c1".repeat(28), stake: null }, buyer = { key: "b1".repeat(28), stake: null }
const id = "01".repeat(24)
const t = A.termsFor(id, creator, { price: 7_000_000n, opens: 1_800_000_000_000n, close: 1_800_003_600_000n, maxIssued: 5 }, A.TIMING)
const ada = (address: string, q: bigint, extra: any = {}) => ({ address, amount: [{ unit: "lovelace", quantity: String(q) }], ...extra })
const tok = (address: string, unit: string, q: bigint, datum?: any, extra: any = {}) => ({
  address, amount: [{ unit: "lovelace", quantity: String(q) }, { unit, quantity: "1" }], ...(datum && { inline_datum: serializeData(datum) }), ...extra,
})
const info = { hash: "aa".repeat(32), valid_contract: true, block_time: 1_800_000_000 }
const node = (sold: number, h = 1, held = BigInt(sold) * t.price) => A.nodeData(t, { h, sold, refunded: 0, held, acc: "00".repeat(32), contributions: 0, funder: h > 1 ? buyer : null, split: null, frozen: null })
const order = A.orderData({ drawId: id, owner: buyer, holder: buyer })

describe("wallet history (V3)", () => {
  it("a fill at the draw's own price issues the next ticket; another price is not a fill", () => {
    const receipt = policy + A.receiptName(id, 1, 2)
    const fill = (orderLovelace: bigint) => ({
      hash: info.hash,
      inputs: [
        tok(drawAddress, policy + A.nodeName(id, 1), 3_000_000n + 2n * t.price, node(2), { tx_hash: "01".repeat(32), output_index: 0 }),
        ada(drawAddress, orderLovelace, { inline_datum: serializeData(order), tx_hash: "02".repeat(32), output_index: 0 }),
      ],
      outputs: [
        { ...tok(drawAddress, policy + A.nodeName(id, 1), 3_000_000n + 3n * t.price, node(3)), output_index: 0 },
        { ...tok(toBech32(buyer, net), receipt, 3_000_000n), output_index: 1 },
      ],
    })
    const events = walletEvents({ tx: fill(A.orderLovelace(t.price)), info, ctx, drawAddress })
    expect(events.map(e => e.row.kind)).toEqual(["order-filled", "receipt-issued"])
    expect(events[1]).toMatchObject({ addressHex: addressHex(toBech32(buyer, net)), row: { ticket: 2, node: 1 } })
    expect(walletEvents({ tx: fill(A.orderLovelace(5_000_000n)), info, ctx, drawAddress }).map(e => e.row.kind)).not.toContain("order-filled")
  })

  it("a splitting fill on node 3 issues that node's next ticket and funds two children", () => {
    const u = toBech32({ script: policy }, net)
    const tx = {
      hash: info.hash,
      inputs: [
        tok(u, policy + A.nodeName(id, 3), 3_000_000n, node(0, 3, 0n), { tx_hash: "01".repeat(32), output_index: 0 }),
        ada(u, A.orderLovelace(t.price), { inline_datum: serializeData(order), tx_hash: "02".repeat(32), output_index: 0 }),
      ],
      outputs: [
        { ...tok(u, policy + A.nodeName(id, 3), 3_000_000n + t.price - 7_000_000n, A.nodeData(t, { h: 3, sold: 1, refunded: 0, held: t.price - 7_000_000n, acc: "00".repeat(32), contributions: 0, funder: buyer, split: 0, frozen: null })), output_index: 0 },
        { ...tok(toBech32(buyer, net), policy + A.receiptName(id, 3, 0), 1_500_000n), output_index: 1 },
        { ...tok(u, policy + A.nodeName(id, 6), 3_000_000n, node(0, 6, 0n)), output_index: 2 },
        { ...tok(u, policy + A.nodeName(id, 7), 3_000_000n, node(0, 7, 0n)), output_index: 3 },
        { ...ada(toBech32({ key: "e0".repeat(28), stake: null }, net), 1_000_000n), output_index: 4 },
      ],
    }
    const events = walletEvents({ tx, info, ctx, drawAddress })
    expect(events.map(e => e.row.kind)).toEqual(["order-filled", "receipt-issued"])
    expect(events[1].row).toMatchObject({ ticket: 0, node: 3 })
  })

  it("a create is recognised by the factory as a reference input", () => {
    const pot = A.potData(t, { kind: "open" }, null, 0)
    const create = (reference: boolean) => ({
      hash: info.hash,
      inputs: [
        ada(toBech32(creator, net), 40_000_000n, { tx_hash: "03".repeat(32), output_index: 0 }),
        { ...tok(toBech32({ script: factory }, net), factory + A.FACTORY_TOKEN_HEX, 2_000_000n), reference, tx_hash: "04".repeat(32), output_index: 0 },
      ],
      outputs: [{ ...tok(drawAddress, policy + id, 11_000_000n, pot), output_index: 0 }],
    })
    expect(walletEvents({ tx: create(true), info, ctx, drawAddress }).map(e => e.row.kind)).toEqual(["draw-created"])
  })

  it("needs a confirmed deployment height", () => {
    const m = manifest({ drawPolicy: policy, factoryHash: factory, verifierHash: "ee".repeat(28) })
    expect(() => createWalletHistory({ provider: {}, manifest: m })).toThrow(/confirmed deployment/)
    expect(() => createWalletHistory({ provider: {}, manifest: { ...m, confirmations: [{ height: 10 }] } })).not.toThrow()
  })
})
