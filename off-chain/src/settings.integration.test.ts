import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint, lotteryScripts, REFUND_DELAY_MS } from "./lottery.js";
import { resolveNetwork, waitForTx, waitUntil, YACI_DEFAULT_MAGIC } from "./node.js";
import { DEFAULT_PARAMS, launchSettings, ProtocolSettings } from "./settings.js";

// Devnet test of the widened Settings value (Yaci DevKit): launch a Settings
// instance holding the LotBill creation bounds, pause new draws through the
// library's propose + apply, unpause, and derive the lottery instance bound
// to it. Gated on a live devnet (INDEXER_URL) and a bundled blueprint; under
// CARDANO_INIT_REQUIRE_DEVNET a live devnet without a blueprint is a failure.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Settings on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint — build the on-chain component first.");
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

(canRun ? describe : describe.skip)("Settings on a Yaci devnet", () => {
  it("pauses and unpauses new draws through propose and apply", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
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

    // Yaci's topup amount is in ADA: one small UTxO for collateral, one to spend.
    await provider.addressTopup(address, "10");
    await provider.addressTopup(address, "1000");
    for (let i = 0; i < 60; i++) {
      if ((await provider.fetchAddressUTxOs(address)).length >= 2) break;
      await wait(1000);
    }

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: words,
      },
      provider,
    );
    const input = { provider, wallet, network };

    const launch = await launchSettings({ ...input, applyDelay: 0, params: DEFAULT_PARAMS });
    await waitForTx(provider, await signAndSubmit(launch.built));
    // Devnet blocks come every second: a 30 s proposal window is ample.
    const settings = new ProtocolSettings({
      ...input,
      deployment: launch.deployment,
      proposeTtlMs: 30_000,
    });
    expect(await settings.read()).toEqual({ params: DEFAULT_PARAMS, pending: null });

    const setPaused = async (paused: boolean) => {
      const proposal = await settings.proposePaused(paused);
      await waitForTx(provider, await signAndSubmit(proposal.built));
      await waitUntil(provider, proposal.applyAfter);
      await waitForTx(provider, await signAndSubmit(await settings.apply()));
      expect(await settings.read()).toEqual({
        params: { ...DEFAULT_PARAMS, pauseNewDraws: paused },
        pending: null,
      });
    };
    await setPaused(true);
    await setPaused(false);

    // The lottery instance bound to this Settings NFT.
    const lottery = lotteryScripts(
      { settings: settings.ref, networkMagic: YACI_DEFAULT_MAGIC, refundDelayMs: REFUND_DELAY_MS },
      0,
    );
    expect(lottery.policyId).toMatch(/^[0-9a-f]{56}$/);
  }, 300_000);
});
