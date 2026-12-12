import { describe, expect, it } from "vitest";

import {
  getBundledLottery,
  hasBundledBlueprint,
  lotteryScripts,
  REFUND_DELAY_MS,
  REFUND_ONLY_NOTICE,
  type SettingsRef,
} from "./lottery.js";
import { settingsRefFor } from "./settings.js";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs). Script parameterisation and address
// derivation are pure: no wallet or network.
const bundled = hasBundledBlueprint();

function settingsRef(outputIndex: number): SettingsRef {
  return settingsRefFor(
    {
      seedUtxo: {
        txHash: "0000000000000000000000000000000000000000000000000000000000000000",
        outputIndex,
      },
      authKeyHash: "00000000000000000000000000000000000000000000000000000000",
      applyDelay: 0,
    },
    0,
  );
}

const canonical = (settings: SettingsRef) => ({
  settings,
  networkMagic: 1,
  refundDelayMs: REFUND_DELAY_MS,
});

describe("LotBill lottery script", () => {
  it("uses the real seven-day refund delay and states that it only refunds", () => {
    expect(REFUND_DELAY_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(REFUND_ONLY_NOTICE).toMatch(/only refunds/);
    expect(REFUND_ONLY_NOTICE).toMatch(/never select or pay a winner/);
  });

  it.runIf(bundled)("bundles one validator for both handlers", () => {
    expect(getBundledLottery().length).toBeGreaterThan(0);
  });

  it.runIf(bundled)("derives a policy id and a stake-less script address", () => {
    const s = lotteryScripts(canonical(settingsRef(0)), 0);
    expect(s.policyId).toMatch(/^[0-9a-f]{56}$/);
    // Enterprise script address on a testnet: addr_test, no stake part.
    expect(s.address.startsWith("addr_test1w")).toBe(true);
  });

  it.runIf(bundled)("binds the instance to Settings, network magic and refund delay", () => {
    const base = lotteryScripts(canonical(settingsRef(0)), 0).policyId;
    const others = [
      lotteryScripts(canonical(settingsRef(1)), 0),
      lotteryScripts({ ...canonical(settingsRef(0)), networkMagic: 2 }, 0),
      lotteryScripts({ ...canonical(settingsRef(0)), refundDelayMs: 120_000 }, 0),
    ].map((s) => s.policyId);
    expect(new Set([base, ...others]).size).toBe(4);
  });

  it.runIf(bundled)("rejects malformed parameters", () => {
    expect(() => lotteryScripts({ ...canonical(settingsRef(0)), refundDelayMs: 0 }, 0)).toThrow();
    expect(() => lotteryScripts({ ...canonical(settingsRef(0)), networkMagic: -1 }, 0)).toThrow();
  });
});
