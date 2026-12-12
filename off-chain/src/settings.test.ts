import { mConStr0, serializeData } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  decodeSettings,
  DEFAULT_PARAMS,
  type LotParams,
  protocolSettingsData,
  type SettingsDeployment,
  settingsRefFor,
} from "./settings.js";

// Offline: Settings script derivation and datum encoding are pure.
const DEPLOYMENT: SettingsDeployment = {
  seedUtxo: {
    txHash: "0000000000000000000000000000000000000000000000000000000000000000",
    outputIndex: 0,
  },
  authKeyHash: "00000000000000000000000000000000000000000000000000000000",
  applyDelay: 0,
};

describe("ProtocolSettings off-chain", () => {
  it("derives the settings NFT and address from a deployment", () => {
    const ref = settingsRefFor(DEPLOYMENT, 0);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(ref.tokenName).toBe("73657474696e6773"); // "settings"
    expect(ref.address.startsWith("addr_test")).toBe(true);
  });

  it("binds the instance to its seed UTxO", () => {
    const other = { ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 1 } };
    expect(settingsRefFor(other, 0).policyId).not.toBe(
      settingsRefFor(DEPLOYMENT, 0).policyId,
    );
  });

  it.each([true, false])("round-trips pause_new_draws = %s through the datum", (paused) => {
    const current: LotParams = { ...DEFAULT_PARAMS, pauseNewDraws: paused };
    const next: LotParams = {
      pauseNewDraws: !paused,
      minSaleMs: 120_000,
      maxSaleMs: 86_400_000,
      minTicketPrice: 5_000_000,
    };
    const cbor = serializeData(
      settingsDatumToData({
        current: protocolSettingsData(current),
        next: protocolSettingsData(next),
        nextApply: 1_700_000_000_000,
      }),
      "Mesh",
    );
    expect(decodeSettings(cbor).state).toEqual({
      params: current,
      pending: { params: next, applyAfter: 1_700_000_000_000 },
    });
  });

  it("encodes ProtocolSettings { params } as Constr 0 [Constr 0 [Bool, Int, Int, Int]]", () => {
    expect(protocolSettingsData(DEFAULT_PARAMS)).toEqual(
      mConStr0([mConStr0([mConStr0([]), 60_000, 2_592_000_000, 2_000_000])]),
    );
  });

  it("decodes a datum with no pending proposal", () => {
    const cbor = serializeData(
      settingsDatumToData({
        current: protocolSettingsData(DEFAULT_PARAMS),
        next: null,
        nextApply: null,
      }),
      "Mesh",
    );
    expect(decodeSettings(cbor).state).toEqual({ params: DEFAULT_PARAMS, pending: null });
  });

  it.each([
    ["a bare integer", mConStr0([5])],
    ["the scaffold's pause flag", mConStr0([mConStr0([])])],
    ["a record missing a field", mConStr0([mConStr0([mConStr0([]), 1, 2])])],
  ])("rejects %s as a ProtocolSettings value", (_, current) => {
    const cbor = serializeData(
      settingsDatumToData({ current, next: null, nextApply: null }),
      "Mesh",
    );
    expect(() => decodeSettings(cbor)).toThrow(/not a ProtocolSettings record/);
  });
});
