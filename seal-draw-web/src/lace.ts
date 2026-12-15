import { api } from "./api";
import { address, hash, readUtxo, type Input } from "./cardano";
import { check, fresh, liveTip, type Binding, type Context } from "./contract";
import { NETWORK } from "./network";

export type Lace = {
  getNetworkId(): Promise<number>;
  cip142?: { getNetworkMagic(): Promise<number> };
  getChangeAddress(): Promise<string>;
  getUnusedAddresses?(): Promise<string[]>;
  getRewardAddresses?(): Promise<string[]>;
  getUtxos(): Promise<string[] | null>;
  getCollateral?(): Promise<string[] | null>;
  experimental?: { getCollateral?(): Promise<string[] | null> };
  signTx(tx: string, partialSign: boolean): Promise<string>;
};
type Extension = {
  supportedExtensions?: { cip: number }[];
  enable(opts?: { extensions: { cip: number }[] }): Promise<Lace>;
};
declare global {
  interface Window {
    cardano?: { lace?: Extension };
  }
}
export type Wallet = { api: Lace; magicEnabled: boolean };
export type Snapshot = {
  key: string;
  changeHex: string;
  receiveHex: string;
  magic?: number;
  inputs: Input[];
  collateralRefs: string[];
};
export type Connected = Wallet & Snapshot & { binding: Binding | null };
export const switchMessage = NETWORK.laceSteps + " Then choose Check again.";
export const noAddressMessage =
  "Lace hasn’t shared a payment address yet. Open Receive in Lace and let the wallet sync.";
export const changedMessage = "Your Lace account or network changed. Reconnect to check this wallet.";
export class WalletChanged extends Error {}
export class WrongNetwork extends Error {}
function noAddresses(err: unknown) {
  const e = err as { code?: number; info?: unknown; message?: unknown };
  if (e?.code === -4 || e?.code === -3 || e?.code === 2) return false;
  return [e?.info, e?.message, err].some(
    (v) => typeof v === "string" && /\bno addresses available\b/i.test(v),
  );
}
// Only the two optional address lists can be absent. Never substitute a reward address,
// suppress a permission or account error, or guess a payment address from a UTxO.
async function addresses(read: (() => Promise<string[]>) | undefined) {
  try {
    return (await read?.()) ?? [];
  } catch (err) {
    if (noAddresses(err)) return [];
    throw err;
  }
}
export function errorText(err: unknown) {
  const code = (err as { code?: number })?.code;
  if (code === -4) return changedMessage;
  if (code === -3 || code === 2) return "You declined in Lace. You can try again when ready.";
  if (noAddresses(err)) return noAddressMessage;
  if (code === 1) return "Lace couldn’t sign this transaction. Check the selected account and try again.";
  return err instanceof Error
    ? err.message
    : "Lace couldn’t complete this request. Check your wallet and retry.";
}

export async function connect(extension = window.cardano?.lace): Promise<Wallet> {
  check(window.isSecureContext && extension?.enable, "Lace isn’t available in this browser.");
  const magicEnabled = extension.supportedExtensions?.some((item) => item.cip === 142) ?? false;
  const api = magicEnabled
    ? await extension.enable({ extensions: [{ cip: 142 }] })
    : await extension.enable();
  return { api, magicEnabled };
}
// A tab-local fingerprint expresses intent to resume. It is never proof of ownership or funds.
const sessionKey = "seal-draw.v1.lace-session";
function fingerprint(data: Pick<Snapshot, "key" | "changeHex" | "magic">) {
  return hash(new TextEncoder().encode(JSON.stringify([data.key, data.changeHex, data.magic])));
}
export function rememberLace(data: Snapshot | null) {
  try {
    if (data) sessionStorage.setItem(sessionKey, fingerprint(data));
    else sessionStorage.removeItem(sessionKey);
  } catch {
    // Storage may be disabled. Manual connections still work.
  }
}
export function reloadSession(): string | null {
  try {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    // Some browsers omit navigation timing. Exclude an opener's copied storage in that case.
    if (nav ? nav.type !== "reload" : window.opener !== null) return null;
    const saved = sessionStorage.getItem(sessionKey);
    return saved && /^[0-9a-f]{64}$/.test(saved) ? saved : null;
  } catch {
    return null;
  }
}
export async function resumeLace(expected: string, signal: AbortSignal): Promise<Connected | null> {
  // Injection can lag behind page load. No stored tab intent means no attempt.
  for (let i = 0; i < 20 && !window.cardano?.lace && !signal.aborted; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const extension = window.cardano?.lace;
  if (signal.aborted || !window.isSecureContext || !extension?.enable) return null;
  // Lace 2.x initializes isEnabled() to false on each document. Only enable()
  // rechecks the extension's grant. Try once, only after an explicit connection
  // in this tab. Lace may ask for access again. Never retry a refusal.
  const wallet = await connect(extension);
  if (signal.aborted || window.cardano?.lace !== extension) return null;
  if (fingerprint(await identity(wallet, true)) !== expected) throw new WalletChanged(changedMessage);
  if (signal.aborted) return null;
  const data = await snapshot(wallet);
  if (signal.aborted || window.cardano?.lace !== extension) return null;
  if (fingerprint(data) !== expected) throw new WalletChanged(changedMessage);
  return { ...wallet, ...data, binding: null };
}
export async function identity(
  wallet: Wallet,
  retryAddress = false,
): Promise<Pick<Snapshot, "key" | "changeHex" | "magic">> {
  const { api, magicEnabled } = wallet;
  if ((await api.getNetworkId()) !== NETWORK.id) throw new WrongNetwork(switchMessage);
  let magic: number | undefined;
  if (magicEnabled) {
    check(api.cip142?.getNetworkMagic, "Lace couldn’t verify the selected network. Reconnect and try again.");
    magic = await api.cip142.getNetworkMagic();
    if (magic !== NETWORK.magic) throw new WrongNetwork(switchMessage);
  }
  let change: string;
  try {
    change = await api.getChangeAddress();
  } catch (err) {
    if (!noAddresses(err)) throw err;
    change = "";
  }
  if (!change) {
    if (!retryAddress) throw new Error(noAddressMessage);
    // A just-switched extension can briefly report no payment addresses.
    // Repeat the network check too. Never retry enable, consent or signing.
    await new Promise((resolve) => setTimeout(resolve, 450));
    return identity(wallet);
  }
  const changeHex = change.toLowerCase();
  address(changeHex);
  const rewards = await addresses(api.getRewardAddresses?.bind(api));
  const key = hash(
    new TextEncoder().encode(NETWORK.name + ":" + (rewards.sort().join(",") || changeHex.slice(2, 58))),
  );
  return { key, changeHex, magic };
}

export async function snapshot(wallet: Wallet, previous?: Snapshot): Promise<Snapshot> {
  const { api } = wallet;
  const account = await identity(wallet, !previous);
  if (previous && (previous.key !== account.key || previous.changeHex !== account.changeHex))
    throw new WalletChanged(changedMessage);
  // CIP-30 explicitly allows the wallet's own change address for receiving.
  const unused = await addresses(api.getUnusedAddresses?.bind(api));
  const receiveHex = unused[0]?.toLowerCase() ?? account.changeHex;
  address(receiveHex);
  const plain = ((await api.getUtxos()) ?? []).map(readUtxo);
  const after = await identity(wallet);
  if (account.key !== after.key || account.changeHex !== after.changeHex)
    throw new WalletChanged(changedMessage);
  return { ...account, receiveHex, inputs: plain, collateralRefs: [] };
}

// A wallet can open a prompt for getCollateral. Only request it after an explicit
// script action, never on connection, refresh, reconnect or ordinary order placement.
export async function scriptInputs(wallet: Wallet, base: Snapshot): Promise<Snapshot> {
  const { api } = wallet;
  const read = api.getCollateral?.bind(api) ?? api.experimental?.getCollateral?.bind(api.experimental);
  const collateral = ((await read?.()) ?? []).map(readUtxo);
  const after = await identity(wallet);
  if (base.key !== after.key || base.changeHex !== after.changeHex || base.magic !== after.magic)
    throw new WalletChanged(changedMessage);
  check(
    collateral.length,
    `This action needs 5 ${NETWORK.unit} set aside as collateral in Lace. Open Accounts → your Cardano account → Collateral. Keep extra ${NETWORK.unit} for fees, then try this action again.`,
  );
  const all = new Map([...base.inputs, ...collateral].map((i) => [i.ref, i]));
  return { ...base, inputs: [...all.values()], collateralRefs: collateral.map((i) => i.ref) };
}
export async function bind(ctx: Context, data: Snapshot) {
  check(fresh(ctx), "Waiting for a fresh connection to Cardano.");
  const { changeHex, receiveHex, magic, inputs, collateralRefs } = data;
  let cursor: string | undefined;
  let binding: Binding;
  let start = 0;
  do {
    const page = inputs.slice(start, start + 50);
    const utxos = page.map(({ ref, addressHex, valueDigest }) => ({ ref, addressHex, valueDigest }));
    binding = await api<Binding>("wallet/check", ctx, {
      networkId: NETWORK.id,
      magic,
      changeHex,
      receiveHex,
      utxos,
      collateralRefs: collateralRefs.filter((ref) => page.some((i) => i.ref === ref)),
      cursor,
      finalPage: start + page.length === inputs.length,
    });
    cursor = binding.nextCursor ?? undefined;
    start += page.length;
    if (start < inputs.length) check(cursor, "Reconnect to verify all wallet inputs.");
  } while (start < inputs.length);
  if (binding.networkState === "verified") {
    check(
      liveTip(binding.tip) && binding.expiresAt && Date.parse(binding.expiresAt) > Date.now(),
      "This wallet check is out of date. Refresh to verify your funds.",
    );
    const matched = new Set(binding.matchedRefs);
    const spendable = inputs
      .filter((i) => !collateralRefs.includes(i.ref))
      .reduce((n, i) => n + BigInt(i.lovelace), 0n);
    check(
      binding.complete &&
        binding.bindingId &&
        inputs.length &&
        inputs.every((i) => matched.has(i.ref)) &&
        matched.size === inputs.length &&
        spendable === BigInt(binding.verifiedAvailable),
      "Your on-chain funds don’t match Lace yet. Check your network and refresh.",
    );
  }
  return binding;
}
export function ready(
  wallet: Connected | null,
): wallet is Connected & { binding: Binding & { bindingId: string } } {
  return (
    wallet?.binding?.networkState === "verified" &&
    !!wallet.binding.bindingId &&
    !!wallet.binding.expiresAt &&
    Date.parse(wallet.binding.expiresAt) > Date.now() &&
    liveTip(wallet.binding.tip)
  );
}
