#!/usr/bin/env node
// Measurement M1 (spec/lottery.md, "Minimum ADA"): serialize every output the
// LotBill escrow creates at its worst-case supported encoding and compute the
// ledger minimum, (160 + serialized output bytes) × coinsPerUTxOByte.
//
// Dependency-free on purpose: a small CBOR encoder, so the numbers do not rest
// on one serialization library. Plutus lists are measured both definite and
// indefinite (serializers differ) and the larger size is used. Every integer
// field is encoded at its maximum supported width; coins always as 9-byte
// uints (the largest form), so a real output is never larger than measured.
//
//   node off-chain/scripts/measure-min-ada.mjs > spec/vectors/min-ada.json
//
// The floors it derives are the measured worst case × 1.25, rounded up to
// 0.1 ADA. Changing a datum shape means re-running this and updating the
// constants in on-chain/lib/lotbill/constants.ak and spec/lottery.md.

const PARAMS = {
  coinsPerUTxOByte: 4310,
  source: "Koios Preprod epoch_params, epoch 331 (read 2026-12-12); Yaci devnet default is the same value",
};
const HEADROOM = 1.25;
const MIN_TICKET_PRICE = 2_000_000; // spec/lottery.md constant, checked below

// ---------- CBOR ----------
const head = (major, n) => {
  const m = major << 5;
  if (typeof n === "bigint") n = n; else n = BigInt(n);
  if (n < 24n) return [m | Number(n)];
  if (n < 0x100n) return [m | 24, Number(n)];
  if (n < 0x10000n) return [m | 25, Number(n >> 8n), Number(n & 0xffn)];
  if (n < 0x100000000n) return [m | 26, ...be(n, 4)];
  return [m | 27, ...be(n, 8)];
};
const be = (n, w) => Array.from({ length: w }, (_, i) => Number((BigInt(n) >> BigInt(8 * (w - 1 - i))) & 0xffn));
const uint = (n) => head(0, n);
const int = (n) => (BigInt(n) >= 0n ? head(0, n) : head(1, -BigInt(n) - 1n));
const bytes = (len) => [...head(2, len), ...new Array(len).fill(0xab)];
const arr = (items, indefinite) =>
  indefinite && items.length > 0 ? [0x9f, ...items.flat(), 0xff] : [...head(4, items.length), ...items.flat()];
const map = (pairs) => [...head(5, pairs.length), ...pairs.flatMap(([k, v]) => [...k, ...v])];
const tag = (t, body) => [...head(6, t), ...body];

// ---------- Plutus data (as Aiken encodes these types) ----------
// Constr i => tag 121+i over the field list.
const constr = (i, fields, ind) => tag(121 + i, arr(fields, ind));
const B = (len) => bytes(len);
const I = (n) => int(n);

const MAX_U64ISH = 2n ** 63n; // any lovelace/ms value fits below this: 9-byte CBOR uint
const keyCred = (ind) => constr(0, [B(28)], ind); // VerificationKey(hash)
const someInlineKey = (ind) => constr(0, [constr(0, [keyCred(ind)], ind)], ind); // Some(Inline(VerificationKey))
const baseAddr = (ind) => constr(0, [keyCred(ind), someInlineKey(ind)], ind); // worst supported address

const terms = (ind) =>
  constr(0, [
    B(24), // draw_id
    baseAddr(ind), // creator
    I(2), // k
    I(MAX_U64ISH), // ticket_price (max 1e12, measured wider)
    I(MAX_U64ISH), // close_time ms
    I(MAX_U64ISH), // seed
    I(MAX_U64ISH), // pot_deposit
    I(MAX_U64ISH), // shard_deposit
  ], ind);

const MAX_TOTAL = 2 * 1_000_000; // k=2 shards × MAX_TICKETS_PER_SHARD
const potDatum = (ind, sealed) =>
  constr(0, [terms(ind), sealed ? constr(0, [constr(0, [B(32), I(MAX_TOTAL)], ind)], ind) : constr(1, [], ind)], ind);
const shardDatum = (ind) =>
  constr(1, [terms(ind), I(255), I(1_000_000), I(1_000_000), B(32)], ind);
const orderDatum = (ind) =>
  constr(2, [terms(ind), I(10_000), I(MAX_U64ISH), I(MAX_U64ISH), baseAddr(ind), baseAddr(ind)], ind);

// ---------- Transaction outputs (Babbage map form) ----------
const COIN = uint(MAX_U64ISH); // 9-byte coin
const valueAdaOnly = () => COIN;
const valueOneToken = (nameLen) => arr([COIN, map([[bytes(28), map([[bytes(nameLen), uint(1)]])]])], false);
const ADDR_SCRIPT_NO_STAKE = 29; // header + script hash
const ADDR_BASE = 57; // header + key hash + stake key hash
const output = (addrLen, value, datum) => {
  const fields = [[uint(0), bytes(addrLen)], [uint(1), value]];
  if (datum) fields.push([uint(2), arr([uint(1), tag(24, bytes(datum.length))], false)]);
  return map(fields);
};

const cases = [
  ["order", "Order output at the script address: ADA only, inline Order datum (full terms, two base addresses)",
    (ind) => output(ADDR_SCRIPT_NO_STAKE, valueAdaOnly(), orderDatum(ind))],
  ["pot_unsealed", "Pot output: ADA + Pot token (24-byte name), inline Pot datum with sealed = None",
    (ind) => output(ADDR_SCRIPT_NO_STAKE, valueOneToken(24), potDatum(ind, false))],
  ["pot_sealed", "Pot output after Seal: as above with sealed = Some(root, total)",
    (ind) => output(ADDR_SCRIPT_NO_STAKE, valueOneToken(24), potDatum(ind, true))],
  ["shard", "Shard output: ADA + Shard token (25-byte name), inline Shard datum, counters at maximum width",
    (ind) => output(ADDR_SCRIPT_NO_STAKE, valueOneToken(25), shardDatum(ind))],
  ["receipt", "Receipt output to the recipient: base address, ADA + receipt token (32-byte name), no datum",
    () => output(ADDR_BASE, valueOneToken(32), null)],
  ["payout", "ADA-only payout (cancel, refund, reclaim, close) to a base address, no datum",
    () => output(ADDR_BASE, valueAdaOnly(), null)],
];

const minFor = (size, perByte) => (160 + size) * perByte;
const ceilTenth = (lovelace) => Math.ceil(lovelace / 100_000) * 100_000;

const outputs = {};
for (const [key, description, build] of cases) {
  const definite = build(false).length;
  const indefinite = build(true).length;
  const size = Math.max(definite, indefinite);
  outputs[key] = {
    description,
    bytes_definite: definite,
    bytes_indefinite: indefinite,
    bytes_used: size,
    min_lovelace: minFor(size, PARAMS.coinsPerUTxOByte),
    min_lovelace_at_1_25x_param: Math.ceil(minFor(size, PARAMS.coinsPerUTxOByte * HEADROOM)),
  };
}

const floor = (key) => ceilTenth(outputs[key].min_lovelace * HEADROOM);
const floors = {
  MIN_RECEIPT_LOVELACE: floor("receipt"),
  MIN_POT_DEPOSIT: ceilTenth(Math.max(outputs.pot_unsealed.min_lovelace, outputs.pot_sealed.min_lovelace) * HEADROOM),
  MIN_SHARD_DEPOSIT: floor("shard"),
};

const cheapestOrder = MIN_TICKET_PRICE + floors.MIN_RECEIPT_LOVELACE; // 1 ticket, filler fee 0
const checks = {
  cheapest_order_lovelace: cheapestOrder,
  cheapest_order_meets_min_with_headroom: cheapestOrder >= outputs.order.min_lovelace * HEADROOM,
  one_ticket_refund_meets_payout_min_with_headroom: MIN_TICKET_PRICE >= outputs.payout.min_lovelace * HEADROOM,
  shard_deposit_meets_payout_min: floors.MIN_SHARD_DEPOSIT >= outputs.payout.min_lovelace * HEADROOM,
  pot_deposit_meets_payout_min: floors.MIN_POT_DEPOSIT >= outputs.payout.min_lovelace * HEADROOM,
};

console.log(JSON.stringify({
  measurement: "M1",
  evidence_class: "Estimate (serialization arithmetic; checked against builder outputs in off-chain tests)",
  parameters: PARAMS,
  headroom: HEADROOM,
  formula: "min_lovelace = (160 + serialized_output_bytes) * coinsPerUTxOByte",
  worst_case: {
    integers: "lovelace and millisecond fields as 9-byte CBOR uints; counters at their maximum (sold, refunded 1,000,000; qty 10,000; total 2,000,000)",
    addresses: "creator, owner and recipient: key payment credential with inline key stake credential (largest supported)",
    lists: "both definite and indefinite Plutus list encodings measured; larger used",
    coins: "every coin as a 9-byte CBOR uint",
  },
  outputs,
  floors,
  min_ticket_price: MIN_TICKET_PRICE,
  checks,
}, null, 2));

if (!Object.values(checks).filter((v) => typeof v === "boolean").every(Boolean)) {
  console.error("M1: a funding check failed; raise MIN_TICKET_PRICE or the receipt floor before writing validator code");
  process.exit(1);
}
