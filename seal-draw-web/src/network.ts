// The Cardano network this build serves. It is a build setting
// (VITE_SEALDRAW_NETWORK: "mainnet" or "preprod", default "preprod") and must
// equal the network the service reports in /context; otherwise nothing is
// signed. Every unit, explorer link, address header, slot time and wallet
// network check comes from here.

export type NetworkName = "mainnet" | "preprod";
export type Network = {
  name: NetworkName;
  /** CIP-30 network ID. */
  id: 0 | 1;
  magic: number;
  systemStart: number;
  /** Hash of the pinned block the service also checks (service/identity.ts IDENTITIES). */
  pinnedBlock: string;
  /** POSIX seconds = slot + slotOffset, valid from firstSlot (the first Shelley slot). */
  slotOffset: bigint;
  firstSlot: bigint;
  /** Low nibble of every address header byte. */
  nibble: string;
  /** Enterprise script address header byte. */
  scriptHeader: string;
  unit: string;
  explorer: string;
  /** Shown only on test networks. */
  badge: string | null;
  /** Where test funds come from; none on mainnet. */
  faucet: string | null;
  /** How to choose this network in Lace. */
  laceSteps: string;
};

export const NETWORKS: Readonly<Record<NetworkName, Network>> = Object.freeze({
  mainnet: {
    name: "mainnet",
    id: 1,
    magic: 764824073,
    systemStart: 1506203091,
    pinnedBlock: "cf49f4799f903556912b567b15f9b848df80be1ddaeb0313302c3306cc55646e",
    slotOffset: 1591566291n,
    firstSlot: 4492800n,
    nibble: "1",
    scriptHeader: "71",
    unit: "ADA",
    explorer: "https://cardanoscan.io",
    badge: null,
    faucet: null,
    laceSteps: "Open the Lace user menu, then choose Network → Mainnet.",
  },
  preprod: {
    name: "preprod",
    id: 0,
    magic: 1,
    systemStart: 1654041600,
    pinnedBlock: "6367665f036a907cbd63dab4f395c78556f12c7a38501481a2d6b83b9a8ebab8",
    slotOffset: 1655683200n,
    firstSlot: 86400n,
    nibble: "0",
    scriptHeader: "70",
    unit: "tADA",
    explorer: "https://preprod.cardanoscan.io",
    badge: "Test network",
    faucet: "https://docs.cardano.org/cardano-testnets/tools/faucet/",
    laceSteps: "Open the Lace user menu, then choose Network and the test network this site uses.",
  },
});

export function networkOf(name: unknown): Network | null {
  return name === "mainnet" || name === "preprod" ? NETWORKS[name] : null;
}

const configured = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_SEALDRAW_NETWORK;
/** The network this build was made for. An unknown setting falls back to no network: nothing is signed. */
export const NETWORK: Network = networkOf(configured ?? "preprod") ?? NETWORKS.preprod;
export const CONFIGURED_OK = networkOf(configured ?? "preprod") !== null;

/** POSIX milliseconds of the start of `slot` on `net`. */
export function slotTime(slot: bigint, net: Network = NETWORK) {
  if (slot < net.firstSlot) throw new Error("The transaction doesn’t match your request. Refresh before continuing.");
  return Number(slot + net.slotOffset) * 1000;
}

/** Payment address bytes (base or enterprise, key payment) on `net`. */
export function paymentAddressPattern(net: Network = NETWORK) {
  return new RegExp(`^(0${net.nibble}|2${net.nibble})[0-9a-f]{112}$|^6${net.nibble}[0-9a-f]{56}$`);
}

export function explorerTx(hash: string, net: Network = NETWORK) {
  return net.explorer + "/transaction/" + hash;
}
