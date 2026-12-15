import {
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  mConStr0,
  mConStr1,
  networkConfig,
  type NetworkInput,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  applyParts,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";

/**
 * The Settings instance new draws are gated by: the settings NFT (policy id +
 * hex token name) and the address of the UTxO holding it. See
 * `settingsRefFor` below.
 */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

/**
 * Where the contracts read the chain and send transactions. Every Mesh
 * provider (BlockfrostProvider, YaciProvider, ...) is both. Give a MeshWallet
 * the same provider object, so a submit clears the UTxO cache the wallet reads.
 */
export type LotBillProvider = IFetcher & ISubmitter;

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

// Version note: @contracts-library/meshjs (package.json) ships the Settings
// validator that the on-chain code reads through contracts-library-aiken
// (../on-chain/aiken.toml). Bump the two together.
//
// The protocol's Settings instance, driven through @contracts-library/meshjs
// (beta). It holds one value, `ProtocolSettings { params }`, the creation
// bounds the lottery validator reads in CreateDraw only (spec/lottery.md,
// "Where ContractsLibrary fits"): pausing stops new draws and nothing else.
// Changing it takes two transactions: `propose` writes the new value as
// pending, and `apply` makes it current once `applyDelay` ms have passed since
// the proposal's validity window closed. The library gives each transaction
// as Mesh `TxBuilder` parts; this module builds them.
//
// Like ./lottery.ts, this module has no Node-only dependencies.

/**
 * How long a propose transaction stays valid. It must outlast block production
 * (about 20 s on public networks) plus submission; apply waits for it to end.
 */
export const PROPOSE_TTL_MS = 180_000;

/**
 * The chain's "now": the latest block's time (POSIX ms). Validity ranges built
 * from it never start ahead of the slot the node checks them against, as the
 * local clock can while the next block is pending.
 */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}

/**
 * Everything needed to re-derive a Settings instance: its one-shot seed UTxO,
 * the key that may propose and apply changes, and the apply delay. Persist it
 * (see `saveDeployment` in ./node.ts); a lottery instance is bound to it.
 */
export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  /** Payment key hash allowed to propose and apply changes. */
  authKeyHash: string;
  /** Minimum ms between a proposal's validity window and its apply. */
  applyDelay: number;
};

/**
 * The creation bounds the platform may set (`Params` in
 * on-chain/lib/protocol_settings.ak). The validator clamps them by its own
 * hard limits, so Settings can only narrow them.
 */
export type LotParams = {
  pauseNewDraws: boolean;
  minSaleMs: number;
  maxSaleMs: number;
  minTicketPrice: number;
};

/** Unpaused, and no narrower than the validator's hard limits. */
export const DEFAULT_PARAMS: LotParams = {
  pauseNewDraws: false,
  minSaleMs: 60_000,
  maxSaleMs: 2_592_000_000,
  minTicketPrice: 2_000_000,
};

/** The current value and any pending proposal. */
export type SettingsState = {
  params: LotParams;
  pending: { params: LotParams; applyAfter: number } | null;
};

/** The contracts-library parameters of a deployment. */
export function settingsParams(deployment: SettingsDeployment): SettingsParams {
  const auth = { kind: "key", hash: deployment.authKeyHash } as const;
  return {
    seedUtxo: deployment.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

/**
 * The parameterised settings script. The typed variant only accepts values
 * shaped `Constr(0, [_])`, which `ProtocolSettings` is.
 */
export function settingsScriptFor(deployment: SettingsDeployment) {
  return settingsTypedScript(settingsParams(deployment));
}

/** The settings NFT and address the lottery validator reads in CreateDraw. */
export function settingsRefFor(
  deployment: SettingsDeployment,
  networkId: number,
): SettingsRef {
  const script = settingsScriptFor(deployment);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

/**
 * `ProtocolSettings { params: Params { pause_new_draws, min_sale_ms,
 * max_sale_ms, min_ticket_price } }` as Plutus data:
 * `Constr 0 [Constr 0 [Bool, Int, Int, Int]]`, where `False` is
 * `Constr 0 []` and `True` is `Constr 1 []`.
 */
export function protocolSettingsData(params: LotParams): Data {
  for (const [name, n] of [
    ["minSaleMs", params.minSaleMs],
    ["maxSaleMs", params.maxSaleMs],
    ["minTicketPrice", params.minTicketPrice],
  ] as const) {
    if (!Number.isSafeInteger(n)) throw new Error(`${name} must be an integer`);
  }
  return mConStr0([
    mConStr0([
      params.pauseNewDraws ? mConStr1([]) : mConStr0([]),
      params.minSaleMs,
      params.maxSaleMs,
      params.minTicketPrice,
    ]),
  ]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
};

/**
 * A Plutus constructor index, or null for any other value. Every JS object
 * inherits a `constructor` property, so check its type, not its presence.
 */
function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

function decodeParams(value: PlutusJson | undefined): LotParams {
  const inner = value?.fields?.[0];
  const fields = inner?.fields ?? [];
  const flag = constrIndex(fields[0]);
  const ints = fields.slice(1).map((f) => f?.int);
  if (
    constrIndex(value) !== 0 ||
    value?.fields?.length !== 1 ||
    constrIndex(inner) !== 0 ||
    fields.length !== 4 ||
    (flag !== 0 && flag !== 1) ||
    ints.some((i) => i === undefined)
  ) {
    throw new Error("Settings value is not a ProtocolSettings record");
  }
  const [minSaleMs, maxSaleMs, minTicketPrice] = ints.map((i) => Number(i));
  return { pauseNewDraws: flag === 1, minSaleMs, maxSaleMs, minTicketPrice };
}

/** Plutus `Option`: `Constr 0 [x]` is Some(x), `Constr 1 []` is None. */
function decodeOption(value: PlutusJson | undefined): PlutusJson | null {
  return constrIndex(value) === 0 ? (value?.fields?.[0] ?? null) : null;
}

/** Decode the Settings UTxO's inline datum. */
export function decodeSettings(datumCbor: string): {
  state: SettingsState;
  datum: SettingsDatum;
} {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const params = decodeParams(current);
  const nextValue = decodeOption(next);
  const nextApplyValue = decodeOption(nextApply);
  const pending =
    nextValue && nextApplyValue?.int !== undefined
      ? { params: decodeParams(nextValue), applyAfter: Number(nextApplyValue.int) }
      : null;
  return {
    state: { params, pending },
    datum: {
      current: protocolSettingsData(params),
      next: pending ? protocolSettingsData(pending.params) : null,
      nextApply: pending ? pending.applyAfter : null,
    },
  };
}

/** The payment key hash behind a change address. */
function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("The wallet's change address has no payment key");
  return pubKeyHash;
}

export type SettingsInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give the wallet the same provider object (see `LotBillProvider`).
   */
  provider: LotBillProvider;
  /** The wallet that pays, signs, and holds the key that may change Settings. */
  wallet: TxWallet;
  /**
   * "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)` (see
   * `resolveNetwork` in ./node.ts). Its slot clock turns the propose/apply
   * validity ranges into slots, and the local evaluator runs the scripts on it.
   */
  network: NetworkInput;
};

/**
 * Build the transaction that launches a new Settings instance owned by the
 * wallet's key: it spends a wallet UTxO as the one-shot seed, mints the settings
 * NFT and locks it with `params` (default `DEFAULT_PARAMS`). Returns the built, UNSIGNED
 * transaction (`await built.sign()` then `await built.submit()`) and the
 * deployment to persist once it is submitted.
 */
export async function launchSettings(
  input: SettingsInput & { applyDelay?: number; params?: LotParams },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");

  const authKeyHash = paymentKeyHash(changeAddress);
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay ?? 0,
  };

  const parts = launchParts({
    script: settingsScriptFor(deployment),
    seedUtxo: toMeshUtxo(seed),
    datum: {
      current: protocolSettingsData(input.params ?? DEFAULT_PARAMS),
      next: null,
      nextApply: null,
    },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkConfig(input.network).networkId === 1 ? 1 : 0,
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment };
}

/** A launched Settings instance: read it, propose a change, apply it. */
export class ProtocolSettings {
  readonly ref: SettingsRef;
  private readonly input: SettingsInput;
  private readonly deployment: SettingsDeployment;
  private readonly builder: TxBuilder;

  private readonly proposeTtlMs: number;

  /**
   * `proposeTtlMs` (default PROPOSE_TTL_MS) is how long a proposal stays
   * valid; apply waits for it to end. A devnet with 1 s blocks can use less.
   */
  constructor(
    input: SettingsInput & { deployment: SettingsDeployment; proposeTtlMs?: number },
  ) {
    this.input = input;
    this.proposeTtlMs = input.proposeTtlMs ?? PROPOSE_TTL_MS;
    this.deployment = input.deployment;
    this.ref = settingsRefFor(input.deployment, networkConfig(input.network).networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /** The Settings UTxO and its decoded datum. */
  async fetch(): Promise<{ utxo: UTxO; state: SettingsState; datum: SettingsDatum }> {
    const utxo = await findSettingsUtxo(this.input.provider, this.ref);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.ref.address}. ` +
          "Launch it first (`just settings-init`).",
      );
    }
    return { utxo, ...decodeSettings(utxo.output.plutusData!) };
  }

  /** The current value and any pending proposal. */
  async read(): Promise<SettingsState> {
    return (await this.fetch()).state;
  }

  /**
   * Build the transaction that proposes the current params with
   * `pauseNewDraws` set to `paused`. See `proposeParams`.
   */
  async proposePaused(
    paused: boolean,
    now?: number,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const { state } = await this.fetch();
    return this.proposeParams({ ...state.params, pauseNewDraws: paused }, now);
  }

  /**
   * Build the transaction that proposes `params`, valid from `now` (default:
   * the chain's). Returns the built, UNSIGNED transaction and the earliest
   * time (POSIX ms) it can be applied.
   */
  async proposeParams(
    params: LotParams,
    now?: number,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const timing = {
      validFrom,
      applyDelay: this.deployment.applyDelay,
      ttlMs: this.proposeTtlMs,
    };
    const parts = proposeParts({
      ...timing,
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      newValue: protocolSettingsData(params),
      proposeAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, applyAfter: proposalTiming(timing).nextApply };
  }

  /**
   * Build the transaction that makes the pending proposal current, valid from
   * `now` (default: the chain's). Fails if there is none, or if that time has
   * not reached its `applyAfter`. Returns the built, UNSIGNED transaction.
   */
  async apply(now?: number): Promise<BuiltTx> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const parts = applyParts({
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      validFrom,
      applyAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}
