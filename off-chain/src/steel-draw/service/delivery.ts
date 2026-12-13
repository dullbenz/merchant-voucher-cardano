// Delivery of persisted signed transactions from the outbox, and the
// observation step that applies chain evidence to a tracked intent.
//
// Delivery only ever sends the exact signed bytes persisted by
// persistSignedAndOutbox. After the first attempt, the original hash is
// queried before any resend, and a resend happens only while the transaction
// can still land (canRebroadcast). Nothing here builds or signs.
import { canRebroadcast, transition, type TxEvent, type TxTrack } from "./lifecycle.js";
import type { ChainReader, Clock, Submitter, TxObservation } from "./ports.js";
import type { IntentRecord, OutboxEntry, ServiceStore } from "./store.js";

const iso = (ms: number) => new Date(ms).toISOString();

/** Commit `next` for the intent only if its tracking is still exactly `prev` (one accepted transition). */
async function commitTrack(
  store: ServiceStore,
  intent: IntentRecord,
  prev: TxTrack,
  next: TxTrack,
  outbox?: OutboxEntry,
): Promise<boolean> {
  const ops: Parameters<ServiceStore["commit"]>[0] = [{ t: "intent", v: { ...intent, tx: next } }];
  if (outbox) ops.push({ t: "outbox", v: outbox });
  const r = await store.commit(ops, (v) => {
    const cur = v.intent(intent.id);
    return cur && JSON.stringify(cur.tx) === JSON.stringify(prev) ? true : "tracking changed concurrently";
  });
  return r.ok;
}

/** Send one persisted transaction once and record the outcome. Returns the resulting intent. */
export async function deliverOnce(
  deps: { store: ServiceStore; submitter: Submitter; clock: Clock },
  txHash: string,
): Promise<IntentRecord | undefined> {
  const { store, submitter, clock } = deps;
  const [signed, outbox, intent] = await store.read((v) => [v.signed(txHash), v.outbox(txHash), v.intentByTx(txHash)] as const);
  if (!signed || !outbox || !intent || outbox.state !== "pending") return intent;

  let event: TxEvent;
  let result: OutboxEntry["lastResult"];
  try {
    const out = await submitter.submit(signed.signedTxCbor, txHash);
    if (out.kind === "accepted") {
      event = { type: "submit_accepted" };
      result = "accepted";
    } else if (out.kind === "rejected") {
      event = { type: "submit_rejected", reason: out.reason };
      result = "rejected";
    } else {
      event = { type: "submit_unknown", reason: out.reason };
      result = "unknown";
    }
  } catch {
    event = { type: "submit_unknown", reason: "submitter error" };
    result = "unknown";
  }
  const now = clock.nowMs();
  const t = transition(intent.tx, event, iso(now));
  const next = t.ok ? t.track : intent.tx;
  const definiteReject = next.status === "rejected_by_ledger";
  const nextOutbox: OutboxEntry = {
    ...outbox,
    attempts: outbox.attempts + 1,
    lastAttemptAt: iso(now),
    lastResult: result,
    state: result === "accepted" ? "delivered" : definiteReject ? "closed" : "pending",
  };
  await commitTrack(store, intent, intent.tx, next, nextOutbox);
  return store.read((v) => v.intent(intent.id));
}

export function observationEvent(o: TxObservation): TxEvent {
  switch (o.kind) {
    case "included":
      return { type: "included", blockHash: o.blockHash, slot: o.slot, depth: o.depth, validContract: o.validContract, effects: o.effects };
    case "not_seen":
      return { type: "not_seen", tipSlot: o.tipSlot, secondSource: o.secondSource };
    case "unavailable":
      return { type: "provider_unavailable", reason: o.reason };
  }
}

/**
 * Query the original hash and apply what the chain shows. Returns the
 * (possibly updated) intent. An unsigned quote that expired is looked up by
 * its body hash (= the hash it would have had) so that only a two-source
 * reconciliation, not elapsed time, unlocks a fresh build.
 */
export async function observe(
  deps: { store: ServiceStore; chain: ChainReader; clock: Clock },
  intent: IntentRecord,
): Promise<IntentRecord> {
  const unsignedConcluded = intent.tx.status === "quote_expired" || intent.tx.status === "signature_refused";
  const hash = intent.tx.txHash ?? (unsignedConcluded && !intent.tx.reconciled ? intent.bodyHash : null);
  if (!hash) return intent;
  let obs: TxObservation;
  try {
    obs = await deps.chain.txStatus(hash, { validUntil: intent.tx.validUntil, inputs: intent.inputs, unsignedTxCbor: intent.unsignedTxCbor });
  } catch {
    obs = { kind: "unavailable", reason: "reader error" };
  }
  const t = transition(intent.tx, observationEvent(obs), iso(deps.clock.nowMs()));
  if (!t.ok || !t.changed) return intent;
  const outbox = intent.tx.txHash ? await deps.store.read((v) => v.outbox(intent.tx.txHash!)) : undefined;
  // Once included (or concluded), stop resending.
  const stop = outbox && outbox.state === "pending" && t.track.status !== "delivery_unknown" && t.track.status !== "submitted" && t.track.status !== "signed";
  await commitTrack(deps.store, intent, intent.tx, t.track, stop ? { ...outbox, state: "closed" } : undefined);
  return (await deps.store.read((v) => v.intent(intent.id))) ?? intent;
}

/**
 * Work through pending outbox entries, e.g. after a restart. A never-attempted
 * entry is sent. An attempted one is first looked up by its original hash, and
 * resent (same bytes) only while canRebroadcast holds at `tipSlot`.
 */
export async function drainOutbox(
  deps: { store: ServiceStore; submitter: Submitter; chain: ChainReader; clock: Clock },
  tipSlot: string,
): Promise<void> {
  const pending = await deps.store.read((v) => v.pendingOutbox());
  for (const entry of pending) {
    let intent = await deps.store.read((v) => v.intentByTx(entry.txHash));
    if (!intent) continue;
    if (entry.attempts > 0) {
      intent = await observe(deps, intent);
      const still = await deps.store.read((v) => v.outbox(entry.txHash));
      if (!still || still.state !== "pending") continue;
    }
    if (!canRebroadcast(intent.tx, tipSlot)) continue;
    await deliverOnce(deps, entry.txHash);
  }
}
