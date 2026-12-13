// Steel Draw pilot only. Builds unsigned transactions. A candidate is not a
// deployment. Never pass a candidate to a client or infer inclusion from a hash.
import { mint, output, serializeData, spend, validity } from "@meshsdk/core"
import { applyFamily } from "./apply.mjs"
import { C, FACTORY_TOKEN_HEX, PRESET, factoryState } from "./abi.mjs"
import { parseAddress, toBech32 } from "./decode.mjs"
import { slotStartMs } from "./mesh.mjs"
import { refStr } from "../adapters/common.mjs"

const plain = u => u?.output?.amount?.length === 1 && u.output.amount[0].unit === "lovelace"
  && !u.output.plutusData && !u.output.dataHash && !u.output.scriptRef
const data = x => ({ type: "CBOR", content: serializeData(x) })
const requireThat = (ok, message) => { if (!ok) throw Error(message) }

// A single transaction containing both applied scripts exceeds the 16 KiB limit.
// Keep disjoint funding for the two transactions. The release operator retains
// the script deposit at a separate address, outside every worker's input set.
export async function buildPilotBootstrap({ blueprint, network, magic, testAdaOnly, bootstrap,
  referenceFunds, collateral, referenceAddress, settings, slot, builder, evaluate }) {
  requireThat(network === "preprod" && magic === 1 && testAdaOnly === true, "Preprod test ADA only")
  const address = bootstrap.output.address
  const inputs = [bootstrap, referenceFunds, collateral]
  requireThat(inputs.every(u => plain(u) && u.output.address === address) &&
    new Set(inputs.map(u => refStr(u.input))).size === 3, "three distinct pure funding outputs required")
  for (const a of [address, referenceAddress]) {
    const credential = parseAddress(a)
    requireThat(credential.key && !credential.unsupported && toBech32(credential) === a, "testnet key address required")
  }
  requireThat(parseAddress(address).key !== parseAddress(referenceAddress).key, "separate reference address required")
  requireThat(/^[0-9a-f]{56}$/.test(settings.policy) && /^(?:[a-f0-9]{2}){1,32}$/.test(settings.name) &&
    settings.address === toBech32({ script: settings.policy }), "invalid Settings reference")
  const lower = BigInt(slot)
  requireThat(lower >= 86400n, "Shelley slot required")
  const window = validity({ invalidBefore: lower, invalidHereafter: lower + 180n })
  const family = applyFamily(blueprint, { bootstrapRef: bootstrap.input, settingsPolicy: settings.policy,
    settingsName: settings.name, magic })
  const { draw, factory } = family
  const state = { drawPolicy: draw.policy, preset: PRESET.id, remaining: PRESET.capacity,
    admissionsEnd: slotStartMs(lower) + PRESET.admissionsMs }
  const carrier = await builder.build([
    spend.pubKey({ utxo: referenceFunds }),
    output({ address: referenceAddress, value: { lovelace: 70_000_000n }, scriptRef: { code: draw.code, version: "V3" } }),
    window,
  ], { payer: { changeAddress: address, utxos: [referenceFunds] } })
  const build = exUnits => builder.build([
    spend.pubKey({ utxo: bootstrap }),
    mint.plutus({ script: { code: factory.code, version: "V3" }, policyId: factory.hash,
      assets: { [FACTORY_TOKEN_HEX]: 1n }, redeemer: { data: data(C()), exUnits } }),
    output({ address: factory.address, value: { lovelace: 3_000_000n, [factory.hash + FACTORY_TOKEN_HEX]: 1n },
      datum: { type: "inline", data: data(factoryState(state)) } }),
    window,
  ], { payer: { changeAddress: address, utxos: [bootstrap, collateral] } })
  const ceiling = { mem: 1_000_000, steps: 600_000_000 }
  const measure = async tx => {
    const rows = await evaluate(tx)
    requireThat(rows.length === 1 && rows[0].tag.toLowerCase() === "mint" && rows[0].index === 0,
      "expected one factory mint")
    const { mem, steps } = rows[0]
    requireThat(Number.isSafeInteger(mem) && mem > 0 && Number.isSafeInteger(steps) && steps > 0,
      "missing evaluation budget")
    return { mem, steps }
  }
  const measured = await measure((await build(ceiling)).tx)
  const units = { mem: Math.ceil(measured.mem * 1.1), steps: Math.ceil(measured.steps * 1.1) }
  requireThat(units.mem <= ceiling.mem && units.steps <= ceiling.steps, "factory over budget")
  const admission = await build(units)
  const final = await measure(admission.tx)
  requireThat(final.mem <= units.mem && final.steps <= units.steps, "factory budget changed")
  requireThat(admission.collateral?.total > 0n && admission.collateral.total <= 3_000_000n &&
    (!admission.collateral.return || admission.collateral.return.address === address), "unsafe collateral")
  for (const tx of [carrier, admission]) {
    requireThat(tx.fee > 0n && tx.fee <= 2_000_000n && tx.tx.length / 2 + 112 <= 16384 &&
      tx.outputs.slice(1).every(o => o.address === address), "fee, change or size outside pilot limits")
  }
  return { admission, carrier, measured: final, state, candidate: {
    schema: "steel-draw/deployment/v1", status: "pending", network, magic, testAdaOnly,
    parameters: { bootstrapRef: bootstrap.input }, settings: { policy: settings.policy, name: settings.name, address: settings.address },
    factoryHash: factory.hash, factoryAddress: factory.address, factoryScriptCbor: factory.code,
    drawPolicy: draw.policy, drawAddress: draw.address, bootstrapTx: admission.txHash,
    drawReferenceRef: { txHash: carrier.txHash, outputIndex: 0 },
  } }
}
