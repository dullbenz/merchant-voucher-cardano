import { NETWORK, paymentAddressPattern } from "./network";
import {
  Cbor,
  CborArray,
  CborBytes,
  CborMap,
  CborNegInt,
  CborTag,
  CborUInt,
  type CborObj,
} from "@harmoniclabs/cbor";
import blake from "blakejs";
import { bech32 } from "bech32";
import { check, refPattern, type Output } from "./contract";

export const hex = (data: Uint8Array) => Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("");
export function bytes(str: string) {
  check(
    typeof str === "string" && str.length <= 65536 && /^(?:[\da-f]{2})+$/i.test(str),
    "Invalid wallet or transaction data.",
  );
  return Uint8Array.from(str.match(/../g)!, (c) => parseInt(c, 16));
}
export function hash(data: Uint8Array) {
  return blake.blake2bHex(data, undefined, 32);
}
export function parse(data: Uint8Array) {
  const { parsed, offset } = Cbor.parseWithOffset(data, { keepRef: true });
  check(offset === data.length);
  return parsed;
}
export function blob(obj: CborObj) {
  check(obj instanceof CborBytes);
  return hex(obj.bytes);
}
export function uint(obj?: CborObj) {
  check(obj instanceof CborUInt);
  return obj.num;
}
export function array(obj?: CborObj) {
  check(obj instanceof CborArray);
  return obj.array;
}
export function list(obj?: CborObj) {
  if (!obj) return [];
  return array(obj instanceof CborTag && obj.tag === 258n ? obj.data : obj);
}
export function fields(obj: CborObj, allowed: number[]) {
  check(obj instanceof CborMap);
  const result = new Map<number, CborObj>();
  for (const { k, v } of obj.map) {
    const key = Number(uint(k));
    check(allowed.includes(key) && !result.has(key), "Unexpected transaction field. Signing stopped.");
    result.set(key, v);
  }
  return result;
}
export function ref(obj: CborObj) {
  const pair = array(obj);
  const text = blob(pair[0]) + "#" + uint(pair[1]);
  check(pair.length === 2 && refPattern.test(text));
  return text;
}
export function address(raw: string) {
  check(paymentAddressPattern().test(raw), "Choose a Lace payment address on this network.");
  return bech32.encode(NETWORK.id === 1 ? "addr" : "addr_test", bech32.toWords(bytes(raw)), 120);
}
export function assets(obj?: CborObj) {
  const result: Record<string, string> = {};
  if (!obj) return result;
  check(obj instanceof CborMap);
  for (const { k, v } of obj.map) {
    const policy = blob(k);
    check(policy.length === 56 && v instanceof CborMap);
    for (const token of v.map) {
      const unit = policy + blob(token.k);
      check(unit.length <= 120 && !(unit in result));
      result[unit] = String(token.v instanceof CborNegInt ? token.v.num : uint(token.v));
    }
  }
  return result;
}
export function decodeOutput(obj: CborObj, wallet = false) {
  let addr: CborObj, value: CborObj, datum: CborObj | undefined;
  if (obj instanceof CborArray) {
    check(obj.array.length === 2 || obj.array.length === 3);
    [addr, value, datum] = obj.array;
  } else {
    const output = fields(obj, wallet ? [0, 1, 2, 3] : [0, 1, 2]);
    addr = output.get(0)!;
    value = output.get(1)!;
    datum = output.get(2);
  }
  const [coin, tokens] = value instanceof CborArray ? array(value) : [value];
  const output: Output = { addressHex: blob(addr), lovelace: uint(coin).toString(), assets: assets(tokens) };
  let inline: CborObj | undefined;
  if (datum) {
    if (datum instanceof CborBytes) output.datumHash = blob(datum);
    else {
      const [kind, data] = array(datum);
      if (uint(kind) === 0n) output.datumHash = blob(data);
      else {
        check(uint(kind) === 1n && data instanceof CborTag && data.tag === 24n);
        const raw = bytes(blob(data.data));
        output.datumHash = hash(raw);
        inline = parse(raw);
      }
    }
  }
  return { output, inline };
}
export type Input = Output & { ref: string; valueDigest: string };
export function readUtxo(str: string): Input {
  const [input, out] = array(parse(bytes(str)));
  const { output } = decodeOutput(out, true);
  address(output.addressHex);
  return {
    ...output,
    ref: ref(input),
    valueDigest: valueDigest({ ...output.assets, lovelace: output.lovelace }),
  };
}
export function valueDigest(amounts: Record<string, string>) {
  const pairs = Object.entries(amounts).sort(([a], [b]) => (a < b ? -1 : 1));
  return hash(new TextEncoder().encode(JSON.stringify(pairs)));
}
