import { MeshWallet, type NetworkInput, type UTxO, YaciProvider } from "@meshsdk/core";

import { Escrow } from "./escrow.js";
import { lotteryScripts, REFUND_DELAY_MS } from "./lottery.js";
import { waitForTx } from "./node.js";
import { DEFAULT_PARAMS, launchSettings, ProtocolSettings } from "./settings.js";

// Node-only devnet helpers for the local server: throwaway wallets funded by
// Yaci's faucet, and a fresh deployment (Settings, the canonical lottery
// instance and a labeled short-delay test instance, with reference scripts).
// Devnet only: these wallets are generated here, hold faucet test ADA, and
// never leave the process. Nobody's mnemonic is asked for or stored.

/** The test instance's refund delay on a devnet. */
export const DEVNET_TEST_DELAY_MS = 120_000;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type DevnetWallet = { name: string; wallet: MeshWallet; address: string };

/** Faucet calls, one at a time. */
export class Faucet {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly provider: YaciProvider) {}

  topup(address: string, ada: string): Promise<void> {
    const run = this.queue.then(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await this.provider.addressTopup(address, ada);
          return;
        } catch (e) {
          if (attempt >= 5) throw e;
          await wait(2000);
        }
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}

/** A new wallet holding two faucet UTxOs (one small, for collateral). */
export async function devnetWallet(
  provider: YaciProvider,
  faucet: Faucet,
  name: string,
  ada = "500",
): Promise<DevnetWallet> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await faucet.topup(address, "10");
  await faucet.topup(address, ada);
  for (let i = 0; i < 90; i++) {
    if ((await provider.fetchAddressUTxOs(address)).length >= 2) break;
    await wait(1000);
  }
  return { name, wallet, address };
}

export type DevnetDeployment = {
  settings: ProtocolSettings;
  canonical: Escrow;
  test: Escrow;
};

/**
 * Launch a Settings instance owned by `admin` and deploy both lottery
 * instances bound to it, each with its reference script.
 */
export async function deployDevnet(
  provider: YaciProvider,
  network: NetworkInput,
  networkMagic: number,
  admin: DevnetWallet,
): Promise<DevnetDeployment> {
  const submit = async (built: { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }) => {
    await built.sign();
    await built.submit();
    await waitForTx(provider, built.txHash, admin.address);
  };
  const input = { provider, wallet: admin.wallet, network };
  const launch = await launchSettings({ ...input, applyDelay: 0, params: DEFAULT_PARAMS });
  await submit(launch.built);
  const settings = new ProtocolSettings({ ...input, deployment: launch.deployment, proposeTtlMs: 30_000 });
  const make = (refundDelayMs: number) =>
    new Escrow({
      provider,
      network,
      scripts: lotteryScripts({ settings: settings.ref, networkMagic, refundDelayMs }, 0),
    });
  const canonical = make(REFUND_DELAY_MS);
  const test = make(DEVNET_TEST_DELAY_MS);
  for (const escrow of [canonical, test]) {
    const d = await escrow.deployReferenceScript(admin.wallet);
    await submit(d.built);
    const ref = (await provider.fetchUTxOs(d.built.txHash)).find((u: UTxO) => u.input.outputIndex === d.index);
    if (ref === undefined) throw new Error("The reference script output is not on chain");
    escrow.useScriptRef(ref);
  }
  return { settings, canonical, test };
}
