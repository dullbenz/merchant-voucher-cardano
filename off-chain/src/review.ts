// Read-only reviewer view of the closed TEST-ADA Preprod demo (spec/settle.md,
// section 12). Nothing here builds, signs or submits. Every state shown comes
// from the configured provider: a recorded transaction counts as confirmed
// only when the chain has it, its scripts succeeded, and each output the
// record names is present with the same address, lovelace and asset.
// Otherwise it is pending (not on chain) or a mismatch. Without a provider,
// or when the chain is not Preprod, nothing is evaluated.
import { scriptHashToBech32 } from "@meshsdk/core-cst";

/** Pinned Preprod identity (the same values as the demo runner's). */
export const REVIEW_IDENTITY = {
  magic: 1,
  systemStart: 1654041600,
  height: 5500000,
  hash: "6367665f036a907cbd63dab4f395c78556f12c7a38501481a2d6b83b9a8ebab8",
} as const;

export const EXPLORER = "https://preprod.cardanoscan.io/transaction/";

export type ExpectedOutput = { address: string; lovelace: string; unit?: string };
export type RecordStep = { label: string; what: string; hash: string; outputs: ExpectedOutput[] };
export type DemoRecord = {
  network: "preprod";
  sourceSha: string;
  policy: string;
  gate: string;
  scriptAddress: string;
  settings: { policy: string; name: string };
  fixtures: { name: string; title: string; steps: RecordStep[]; pending?: string[] }[];
  note?: string;
};

export type Check = { name: string; ok: boolean };
export type StepState = {
  label: string;
  what: string;
  hash: string;
  link: string;
  status: "confirmed" | "pending" | "mismatch" | "error";
  detail: string;
  blockHeight?: number;
  blockTime?: number;
};
export type ReviewState =
  | { connected: false; reason: string }
  | {
      connected: true;
      identity: Check[];
      identityOk: boolean;
      record: null | {
        sourceSha: string;
        policy: string;
        gate: string;
        scriptAddress: string;
        settings: { policy: string; name: string };
        fixtures: { name: string; title: string; steps: StepState[]; pending: string[] }[];
        recordNote: string;
      };
      note: string;
      checkedAt: number;
    };

/** A provider read: the path below /api/v0, the parsed JSON, or a throw (404 included). */
export type Get = (path: string) => Promise<unknown>;

const hex = (s: unknown, n: number) => typeof s === "string" && new RegExp(`^[0-9a-f]{${n}}$`).test(s);

/** Shape check of a record before anything is fetched for it. */
export function validRecord(r: unknown): r is DemoRecord {
  const x = r as DemoRecord;
  if (!x || x.network !== "preprod" || !hex(x.policy, 56) || !hex(x.gate, 56) || !hex(x.sourceSha, 40)) return false;
  if (typeof x.scriptAddress !== "string" || !x.scriptAddress.startsWith("addr_test1")) return false;
  if (!Array.isArray(x.fixtures)) return false;
  return x.fixtures.every((f) =>
    typeof f.name === "string" && Array.isArray(f.steps) &&
    (f.pending === undefined || (Array.isArray(f.pending) && f.pending.every((p) => typeof p === "string"))) &&
    f.steps.every((s) => typeof s.label === "string" && hex(s.hash, 64) && Array.isArray(s.outputs) &&
      s.outputs.every((o) => typeof o.address === "string" && /^\d+$/.test(o.lovelace))));
}

const is404 = (e: unknown) => /\b404\b|not ?found/i.test(String((e as { status?: unknown })?.status ?? "") + " " + String((e as Error)?.message ?? e));

export async function checkIdentity(get: Get): Promise<Check[]> {
  const out: Check[] = [];
  const attempt = async (name: string, f: () => Promise<boolean>) => {
    try {
      out.push({ name, ok: await f() });
    } catch {
      out.push({ name, ok: false });
    }
  };
  await attempt("network magic 1 and Preprod system start", async () => {
    const g = (await get("genesis")) as Record<string, unknown>;
    return Number(g.network_magic) === REVIEW_IDENTITY.magic && Number(g.system_start) === REVIEW_IDENTITY.systemStart;
  });
  await attempt(`pinned block ${REVIEW_IDENTITY.height}`, async () => {
    const b = (await get(`blocks/${REVIEW_IDENTITY.height}`)) as Record<string, unknown>;
    return b.hash === REVIEW_IDENTITY.hash;
  });
  await attempt("protocol 11, 16,384-byte transactions, 4,310 per byte", async () => {
    const p = (await get("epochs/latest/parameters")) as Record<string, unknown>;
    return Number(p.protocol_major_ver) === 11 && Number(p.max_tx_size) === 16384 && Number(p.coins_per_utxo_size) === 4310;
  });
  return out;
}

export async function checkStep(get: Get, s: RecordStep): Promise<StepState> {
  const base = { label: s.label, what: s.what, hash: s.hash, link: EXPLORER + s.hash };
  let tx: Record<string, unknown>;
  try {
    tx = (await get(`txs/${s.hash}`)) as Record<string, unknown>;
  } catch (e) {
    return is404(e)
      ? { ...base, status: "pending", detail: "not on chain (yet)" }
      : { ...base, status: "error", detail: "the provider did not answer" };
  }
  if (tx.valid_contract !== true) return { ...base, status: "mismatch", detail: "on chain, but its scripts did not succeed" };
  let utxos: { outputs?: { address: string; amount: { unit: string; quantity: string }[] }[] };
  try {
    utxos = (await get(`txs/${s.hash}/utxos`)) as typeof utxos;
  } catch {
    return { ...base, status: "error", detail: "the provider did not answer" };
  }
  const outputs = utxos.outputs ?? [];
  const quantity = (o: (typeof outputs)[number], unit: string) => o.amount.find((a) => a.unit === unit)?.quantity ?? "0";
  for (const want of s.outputs) {
    const found = outputs.some((o) =>
      o.address === want.address && quantity(o, "lovelace") === want.lovelace && (want.unit === undefined || quantity(o, want.unit) === "1"));
    if (!found) return { ...base, status: "mismatch", detail: "on chain, but an output the record names is not in it" };
  }
  return {
    ...base,
    status: "confirmed",
    detail: `in block ${Number(tx.block_height)}`,
    blockHeight: Number(tx.block_height),
    blockTime: Number(tx.block_time),
  };
}

/**
 * The reviewer state. `get` is absent when no provider key is configured.
 * `record` is the committed demo record, or null before the demo has run.
 */
export async function reviewState(get: Get | undefined, record: unknown, now = Date.now()): Promise<ReviewState> {
  if (get === undefined) {
    return { connected: false, reason: "no provider key: put DEMETER_API_KEY in off-chain/.env.local (see .env.example)" };
  }
  const identity = await checkIdentity(get);
  const identityOk = identity.every((c) => c.ok);
  if (!identityOk) {
    return { connected: true, identity, identityOk, record: null, note: "the provider is not verified Preprod: nothing is evaluated", checkedAt: now };
  }
  if (record === null || record === undefined) {
    return { connected: true, identity, identityOk, record: null, note: "no Preprod demo record yet: no transaction is claimed", checkedAt: now };
  }
  if (!validRecord(record) || scriptHashToBech32(record.policy, undefined, 0) !== record.scriptAddress) {
    return { connected: true, identity, identityOk, record: null, note: "the demo record is malformed: nothing is claimed", checkedAt: now };
  }
  const fixtures = [];
  for (const f of record.fixtures) {
    const steps: StepState[] = [];
    for (const s of f.steps) steps.push(await checkStep(get, s));
    // Planned steps carry no transaction: shown as not yet on chain, never confirmed.
    fixtures.push({ name: f.name, title: f.title, steps, pending: f.pending ?? [] });
  }
  const { sourceSha, policy, gate, scriptAddress, settings } = record;
  return {
    connected: true,
    identity,
    identityOk,
    record: { sourceSha, policy, gate, scriptAddress, settings, fixtures, recordNote: typeof record.note === "string" ? record.note : "" },
    note: "each step is confirmed only from chain data read just now",
    checkedAt: now,
  };
}
