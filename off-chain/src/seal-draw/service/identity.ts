// The pinned chain identities and slot/time conversion for the SealDraw
// service, per network. Kept free of Mesh so this chain-independent service
// never loads it. lace-hosting/verify-release.mjs holds a copy, checked by routes.test.mjs.

export type NetworkName = "mainnet" | "preprod";

type Identity = {
  network: NetworkName;
  magic: number;
  /** POSIX seconds. */
  systemStart: number;
  pinnedBlock: { height: number; hash: string };
  /** Byron slots (20 s each) before the 1 s slots of Shelley and later. */
  byronSlots: bigint;
};

export const IDENTITIES: Readonly<Record<NetworkName, Identity>> = {
  preprod: {
    network: "preprod",
    magic: 1,
    systemStart: 1654041600,
    pinnedBlock: { height: 5500000, hash: "6367665f036a907cbd63dab4f395c78556f12c7a38501481a2d6b83b9a8ebab8" },
    byronSlots: 86400n,
  },
  mainnet: {
    network: "mainnet",
    magic: 764824073,
    systemStart: 1506203091,
    pinnedBlock: { height: 11000000, hash: "cf49f4799f903556912b567b15f9b848df80be1ddaeb0313302c3306cc55646e" },
    byronSlots: 4492800n,
  },
};

export function identityOf(network: string): Identity {
  const id = (IDENTITIES as Record<string, Identity>)[network];
  if (!id) throw new Error("unknown network: expected mainnet or preprod");
  return id;
}

/** What the injected chain reader reports about the chain it is connected to. */
export type ChainIdentity = {
  magic: number;
  /** POSIX seconds. */
  systemStart: number;
  /** The block the provider has at the pinned height, or null if it has none. */
  pinnedBlock: { height: number; hash: string } | null;
  tip: { slot: string; hash: string; observedAt: string };
};

/** True only when every pinned value of `network` matches exactly. */
export function isPinned(network: NetworkName, id: ChainIdentity | null | undefined): boolean {
  const p = identityOf(network);
  return (
    !!id &&
    id.magic === p.magic &&
    id.systemStart === p.systemStart &&
    !!id.pinnedBlock &&
    id.pinnedBlock.height === p.pinnedBlock.height &&
    id.pinnedBlock.hash === p.pinnedBlock.hash
  );
}

// Era history: Byron slots of 20 s, then 1 s slots. Derived from each
// network's genesis files (preprod: 4 Byron epochs of 21600 slots; mainnet:
// 208 Byron epochs, Shelley from slot 4492800), not read from a node here.
const BYRON_SLOT_SECONDS = 20n;

/** POSIX seconds at the start of `slot` on `network`. */
export function slotToPosix(slot: bigint, network: NetworkName): bigint {
  const p = identityOf(network);
  if (slot < 0n) throw new RangeError("negative slot");
  const start = BigInt(p.systemStart);
  if (slot < p.byronSlots) return start + slot * BYRON_SLOT_SECONDS;
  return start + p.byronSlots * BYRON_SLOT_SECONDS + (slot - p.byronSlots);
}

export function slotToIso(slot: bigint, network: NetworkName): string {
  return new Date(Number(slotToPosix(slot, network)) * 1000).toISOString();
}
