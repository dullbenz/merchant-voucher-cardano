// The pinned Preprod identity and slot/time conversion for the Steel Draw
// service. The values repeat REVIEW_IDENTITY in ../../review.ts; that module
// imports Mesh, which this chain-independent service must not load, so they are
// copied here and identity.test.ts checks them against review.ts's source text.

export const PREPROD = {
  network: "preprod",
  magic: 1,
  systemStart: 1654041600,
  pinnedBlock: {
    height: 5500000,
    hash: "6367665f036a907cbd63dab4f395c78556f12c7a38501481a2d6b83b9a8ebab8",
  },
} as const;

/** What the injected chain reader reports about the chain it is connected to. */
export type ChainIdentity = {
  magic: number;
  /** POSIX seconds. */
  systemStart: number;
  /** The block the provider has at the pinned height, or null if it has none. */
  pinnedBlock: { height: number; hash: string } | null;
  tip: { slot: string; hash: string; observedAt: string };
};

/** True only when every pinned value matches exactly. */
export function isPinnedPreprod(id: ChainIdentity | null | undefined): boolean {
  return (
    !!id &&
    id.magic === PREPROD.magic &&
    id.systemStart === PREPROD.systemStart &&
    !!id.pinnedBlock &&
    id.pinnedBlock.height === PREPROD.pinnedBlock.height &&
    id.pinnedBlock.hash === PREPROD.pinnedBlock.hash
  );
}

// Preprod era history: 4 Byron epochs of 21600 slots at 20 s, then 1 s slots
// from slot 86400 at 2022-06-21T00:00:00Z. Derived from the Preprod genesis
// files, not read from a node here; a deployment must cross-check it against
// the provider's era summaries before relying on it.
const BYRON_SLOTS = 86400n;
const BYRON_SLOT_SECONDS = 20n;
const SHELLEY_START = BigInt(PREPROD.systemStart) + BYRON_SLOTS * BYRON_SLOT_SECONDS; // 1655769600

/** POSIX seconds at the start of `slot` on Preprod. */
export function slotToPosix(slot: bigint): bigint {
  if (slot < 0n) throw new RangeError("negative slot");
  if (slot < BYRON_SLOTS) return BigInt(PREPROD.systemStart) + slot * BYRON_SLOT_SECONDS;
  return SHELLEY_START + (slot - BYRON_SLOTS);
}

export function slotToIso(slot: bigint): string {
  return new Date(Number(slotToPosix(slot)) * 1000).toISOString();
}
