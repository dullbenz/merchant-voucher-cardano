import {
  type BuiltTx,
  deserializeAddress,
  guard,
  mint,
  type NetworkInput,
  networkConfig,
  output,
  type PlutusScriptInput,
  referenceInput,
  spend,
  TxBuilder,
  type Payer,
  type UTxO,
  validity,
} from "@meshsdk/core";

import {
  type Action,
  actionData,
  acc0,
  decodeLotDatum,
  type DrawTerms,
  drawIdOf,
  fillAcc,
  type LotDatum,
  type OrderFields,
  orderDatum,
  orderFunding,
  type OutRef,
  parseReceiptName,
  type PlutusJson,
  potDatum,
  receiptName,
  sameTerms,
  type Sealed,
  shardDatum,
  shardLovelace,
  shardName,
  type ShardState,
  transcriptRoot,
} from "./encoding.js";
import {
  findSettingsUtxo,
  LANGUAGE_VERSION,
  type LotBillProvider,
  type LotteryScripts,
} from "./lottery.js";
import { chainTime, decodeSettings, type LotParams } from "./settings.js";

// Transaction builders for every LotBill action (spec/lottery.md, "Actions"),
// and the reader that classifies the UTxOs at the script address by role
// exactly as the validator does. Each builder returns a built, UNSIGNED
// transaction (`await built.sign()`, then `await built.submit()`). Output
// indexes, out-refs and validity bounds are taken from the built transaction,
// so the redeemer always names what the transaction really holds.
//
// This deployment only refunds: there is no settle builder, and none can be
// added for draws under this script.

/** The validator's hard limits (on-chain/lib/lotbill/constants.ak). */
export const LIMITS = {
  shardsPerDraw: 2,
  maxQtyPerOrder: 10_000,
  maxTicketsPerShard: 1_000_000,
  minTicketPrice: 2_000_000n,
  maxTicketPrice: 1_000_000_000_000n,
  minReceiptLovelace: 1_700_000n,
  minPotDeposit: 2_600_000n,
  minShardDeposit: 2_600_000n,
  hardMinSaleMs: 60_000,
  hardMaxSaleMs: 2_592_000_000,
  closeAlignMs: 1000,
} as const;

/** How long a transaction without a protocol deadline stays valid. */
export const DEFAULT_TTL_MS = 120_000;

// ---------- Reading the script address ----------

export type PotUtxo = { utxo: UTxO; terms: DrawTerms; sealed: Sealed | null };
export type ShardUtxo = { utxo: UTxO; terms: DrawTerms } & ShardState;
export type OrderUtxo = { utxo: UTxO; terms: DrawTerms } & OrderFields;

/** Everything of one draw at the script address, by role. */
export type DrawState = {
  drawId: string;
  pot: PotUtxo | null;
  shards: ShardUtxo[];
  orders: OrderUtxo[];
};

const refOf = (u: UTxO): OutRef => ({ txHash: u.input.txHash, outputIndex: u.input.outputIndex });
const sameRef = (a: OutRef, b: OutRef) => a.txHash === b.txHash && a.outputIndex === b.outputIndex;
const lovelaceOf = (u: UTxO) =>
  BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

/** The assets of `policy` an output holds, as [asset name, quantity]. */
function ownAssets(u: UTxO, policy: string): [string, bigint][] {
  return u.output.amount
    .filter((a) => a.unit !== "lovelace" && a.unit.startsWith(policy))
    .map((a) => [a.unit.slice(policy.length), BigInt(a.quantity)]);
}

export type Classified =
  | ({ role: "pot" } & PotUtxo)
  | ({ role: "shard" } & ShardUtxo)
  | ({ role: "order" } & OrderUtxo);

/**
 * The role of a UTxO at the script address, as the validator derives it from
 * its asset and inline datum together; null for a UTxO with no role (which
 * the validator never lets anyone spend).
 */
export function classify(u: UTxO, policy: string, networkId: number): Classified | null {
  if (u.output.plutusData === undefined) return null;
  const d: LotDatum | null = decodeLotDatum(u.output.plutusData, networkId);
  if (d === null) return null;
  const own = ownAssets(u, policy);
  const only = (name: string) => own.length === 1 && own[0][0] === name && own[0][1] === 1n;
  switch (d.kind) {
    case "pot":
      return only(d.terms.drawId) ? { role: "pot", utxo: u, terms: d.terms, sealed: d.sealed } : null;
    case "shard": {
      const { kind: _, ...s } = d;
      return d.index >= 0 && d.index < 256 && only(shardName(d.terms.drawId, d.index))
        ? { role: "shard", utxo: u, ...s }
        : null;
    }
    case "order": {
      const { kind: _, ...o } = d;
      return own.length === 0 ? { role: "order", utxo: u, ...o } : null;
    }
  }
}

// ---------- Builders ----------

export type EscrowInput = {
  /** Reads the chain and submits; give the wallets the same provider object. */
  provider: LotBillProvider;
  /** "preprod", "preview", or a devnet's `customNetwork(...)`. */
  network: NetworkInput;
  /** The deployed instance (`lotteryScripts`). */
  scripts: LotteryScripts;
  /**
   * The UTxO holding the script as a reference script (`deployReferenceScript`).
   * Without it every transaction carries the script itself.
   */
  scriptRef?: UTxO;
  /**
   * Skip local evaluation and give every redeemer these execution units, so
   * the node alone judges the scripts. For tests that show the node
   * rejecting a transaction the local evaluator would refuse to build.
   */
  unevaluated?: { mem: number; steps: number };
};

/** A built transaction and what it creates, for the caller to track. */
export type Built<T = object> = { built: BuiltTx } & T;

export class Escrow {
  readonly scripts: LotteryScripts;
  readonly networkId: 0 | 1;
  private readonly input: EscrowInput;
  private readonly builder: TxBuilder;
  private scriptRef?: UTxO;

  constructor(input: EscrowInput) {
    this.input = input;
    this.scripts = input.scripts;
    this.scriptRef = input.scriptRef;
    this.networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
    this.builder = new TxBuilder({
      network: input.network,
      provider: input.provider,
      ...(input.unevaluated ? { evaluator: null } : {}),
    });
  }

  /** The same instance, building without local evaluation (see `unevaluated`). */
  unevaluated(exUnits = { mem: 4_000_000, steps: 2_000_000_000 }): Escrow {
    return new Escrow({ ...this.input, scriptRef: this.scriptRef, unevaluated: exUnits });
  }

  get policyId(): string {
    return this.scripts.policyId;
  }

  get refundDelayMs(): number {
    return this.scripts.params.refundDelayMs;
  }

  /** When refunds, reclaim and close open for a draw: close + the refund delay. */
  refundsOpenAt(terms: DrawTerms): number {
    return terms.closeTime + this.refundDelayMs;
  }

  /** The change address (bech32) a payer builds with. */
  async payerAddress(payer: Payer): Promise<string> {
    return (await this.builder.readPayer(payer)).changeAddress;
  }

  /** Use this reference-script UTxO from now on. */
  useScriptRef(ref: UTxO): void {
    this.scriptRef = ref;
  }

  private script(): PlutusScriptInput {
    return this.scriptRef
      ? { reference: this.scriptRef }
      : { code: this.scripts.script, version: LANGUAGE_VERSION };
  }

  private now(): Promise<number> {
    return chainTime(this.input.provider);
  }

  private redeemer(action: (tx: { output: (label: string) => number }) => Action) {
    return {
      data: (tx: { output: (label: string) => number }) => json(actionData(action(tx))),
      ...(this.input.unevaluated ? { exUnits: this.input.unevaluated } : {}),
    };
  }

  /**
   * Put the script on chain as a reference script, in an output at the
   * script address with no datum. Such an output has no role, so nobody can
   * ever spend it: the script stays available and its lovelace stays locked.
   */
  async deployReferenceScript(wallet: Payer): Promise<Built<{ index: number }>> {
    const built = await this.builder.build(
      [
        output({
          address: this.scripts.address,
          value: {},
          scriptRef: { code: this.scripts.script, version: LANGUAGE_VERSION },
          label: "script",
        }),
      ],
      { payer: wallet },
    );
    const index = built.outputs.findIndex((o) => o.label === "script");
    return { built, index: index >= 0 ? index : 0 };
  }

  /** Every UTxO at the script address with a role, grouped by draw. */
  async readAll(): Promise<Map<string, DrawState>> {
    const utxos = await this.input.provider.fetchAddressUTxOs(this.scripts.address);
    const draws = new Map<string, DrawState>();
    for (const u of utxos) {
      const c = classify(u, this.policyId, this.networkId);
      if (c === null) continue;
      const id = c.terms.drawId;
      let d = draws.get(id);
      if (d === undefined) {
        d = { drawId: id, pot: null, shards: [], orders: [] };
        draws.set(id, d);
      }
      if (c.role === "pot") d.pot = { utxo: c.utxo, terms: c.terms, sealed: c.sealed };
      else if (c.role === "shard") d.shards.push(c);
      else d.orders.push(c);
    }
    for (const d of draws.values()) d.shards.sort((a, b) => a.index - b.index);
    return draws;
  }

  /** One draw's pot, shards and orders. */
  async read(drawId: string): Promise<DrawState> {
    return (await this.readAll()).get(drawId) ?? { drawId, pot: null, shards: [], orders: [] };
  }

  /** The Settings parameters new draws are checked against. */
  async settingsParams(): Promise<{ utxo: UTxO; params: LotParams }> {
    const utxo = await findSettingsUtxo(this.input.provider, this.scripts.params.settings);
    if (utxo === undefined || utxo.output.plutusData === undefined) {
      throw new Error("The Settings UTxO this instance is bound to is not on chain");
    }
    return { utxo, params: decodeSettings(utxo.output.plutusData).state.params };
  }

  /**
   * CreateDraw: spend one of the creator's UTxOs as the seed (it fixes the
   * draw id), mint the pot and both shard tokens, and lock the pot (deposit
   * + seed) and both shards. Fails early, with the reason, on terms the
   * validator would reject.
   */
  async createDraw(
    wallet: Payer,
    options: {
      closeTime: number;
      ticketPrice: bigint;
      seed?: bigint;
      potDeposit?: bigint;
      shardDeposit?: bigint;
      ttlMs?: number;
      /** Build without the early checks (tests of the validator's own rejections). */
      unchecked?: boolean;
    },
  ): Promise<Built<{ drawId: string; terms: DrawTerms }>> {
    const now = await this.now();
    const ttl = options.ttlMs ?? DEFAULT_TTL_MS;
    const { utxos, changeAddress } = await this.builder.readPayer(wallet);
    // Any of the creator's UTxOs can be the seed; one holding ADA alone is preferred.
    const seedUtxo = utxos.find((u) => Object.keys(u.value).length === 1) ?? utxos[0];
    if (seedUtxo === undefined) throw new Error("The creator's wallet holds no UTxO to use as the seed");
    const seedRef = { txHash: seedUtxo.txHash, outputIndex: seedUtxo.outputIndex };
    const drawId = drawIdOf(seedRef);
    const terms: DrawTerms = {
      drawId,
      creator: changeAddress,
      k: LIMITS.shardsPerDraw,
      ticketPrice: options.ticketPrice,
      closeTime: options.closeTime,
      seed: options.seed ?? 0n,
      potDeposit: options.potDeposit ?? LIMITS.minPotDeposit,
      shardDeposit: options.shardDeposit ?? LIMITS.minShardDeposit,
    };
    const { utxo: settingsUtxo, params } = await this.settingsParams();
    if (!options.unchecked) checkTerms(terms, params, now, now + ttl);

    const potUnit = this.policyId + drawId;
    const shardOut = (i: number) =>
      output({
        address: this.scripts.address,
        value: { lovelace: terms.shardDeposit, [this.policyId + shardName(drawId, i)]: 1n },
        datum: inline(shardDatum(terms, { index: i, sold: 0, refunded: 0, acc: this.acc0(drawId, i) })),
        label: `shard${i}`,
      });
    const parts = [
      spend.pubKey({ utxo: seedUtxo }),
      mint.plutus({
        script: this.script(),
        policyId: this.policyId,
        assets: { [drawId]: 1n, [shardName(drawId, 0)]: 1n, [shardName(drawId, 1)]: 1n },
        redeemer: this.redeemer((tx) => ({
          kind: "CreateDraw",
          seedRef,
          potIx: tx.output("pot"),
          shardIxs: [tx.output("shard0"), tx.output("shard1")],
        })),
      }),
      output({
        address: this.scripts.address,
        value: { lovelace: terms.potDeposit + terms.seed, [potUnit]: 1n },
        datum: inline(potDatum(terms, null)),
        label: "pot",
      }),
      shardOut(0),
      shardOut(1),
      referenceInput({ utxo: settingsUtxo }),
      validity({ from: now, until: now + ttl }),
    ];
    const built = await this.builder.build(parts, { payer: wallet });
    return { built, drawId, terms };
  }

  private acc0(drawId: string, index: number): string {
    return acc0(this.scripts.params.networkMagic, this.policyId, drawId, index);
  }

  /**
   * PlaceOrder: lock exactly qty × price + receipt_lovelace + max_filler_fee
   * at the script address with the order datum. No script runs; the order is
   * not a ticket until a fill turns it into a receipt. `terms` must be copied
   * from a shard the buyer was shown.
   */
  async placeOrder(
    wallet: Payer,
    options: {
      terms: DrawTerms;
      qty: number;
      maxFillerFee?: bigint;
      receiptLovelace?: bigint;
      /** Where the receipt goes; the buyer's own address by default. */
      recipient?: string;
    },
  ): Promise<Built<{ order: OrderFields; funding: bigint }>> {
    const { changeAddress } = await this.builder.readPayer(wallet);
    const order: OrderFields = {
      qty: options.qty,
      maxFillerFee: options.maxFillerFee ?? 500_000n,
      receiptLovelace: options.receiptLovelace ?? LIMITS.minReceiptLovelace,
      owner: changeAddress,
      recipient: options.recipient ?? changeAddress,
    };
    if (!Number.isInteger(order.qty) || order.qty < 1 || order.qty > LIMITS.maxQtyPerOrder) {
      throw new Error(`qty must be 1 to ${LIMITS.maxQtyPerOrder}`);
    }
    if (order.receiptLovelace < LIMITS.minReceiptLovelace || order.maxFillerFee < 0n) {
      throw new Error("receipt lovelace below its floor, or a negative filler fee");
    }
    const funding = orderFunding(options.terms, order);
    const built = await this.builder.build(
      [
        output({
          address: this.scripts.address,
          value: { lovelace: funding },
          datum: inline(orderDatum(options.terms, order)),
          label: "order",
        }),
      ],
      { payer: wallet },
    );
    return { built, order, funding };
  }

  /**
   * Fill: turn one order into one receipt for `qty` tickets starting at the
   * shard's `sold`, on either shard. Anyone can fill; what is left of the
   * order after the shard and receipt outputs is the filler's fee. Valid
   * until the close (or `ttlMs` from now, if sooner). `after`: transactions
   * not yet on chain that this one builds on (a fill chained on a pending
   * one).
   */
  async fill(
    wallet: Payer,
    order: OrderUtxo,
    shard: ShardUtxo,
    options: { ttlMs?: number; until?: number; after?: BuiltTx | BuiltTx[] } = {},
  ): Promise<Built<{ receipt: string; successor: ShardState }>> {
    if (!sameTerms(order.terms, shard.terms)) throw new Error("The order's terms differ from the shard's");
    const close = shard.terms.closeTime;
    const until = options.until ?? Math.min(close, (await this.now()) + (options.ttlMs ?? DEFAULT_TTL_MS));
    const name = receiptName(shard.terms.drawId, shard.index, shard.sold, order.qty);
    const successor: ShardState = {
      index: shard.index,
      sold: shard.sold + order.qty,
      refunded: shard.refunded,
      acc: fillAcc(shard.acc, name, refOf(order.utxo)),
    };
    const action = (tx: { output: (label: string) => number }): Action => ({
      kind: "Fill",
      orderRef: refOf(order.utxo),
      shardRef: refOf(shard.utxo),
      shardIx: tx.output("shard"),
      receiptIx: tx.output("receipt"),
    });
    const parts = [
      spend.plutus({ utxo: order.utxo, script: this.script(), redeemer: this.redeemer(action) }),
      spend.plutus({ utxo: shard.utxo, script: this.script(), redeemer: this.redeemer(action) }),
      mint.plutus({
        script: this.script(),
        policyId: this.policyId,
        assets: { [name]: 1n },
        redeemer: this.redeemer(action),
      }),
      output({
        address: this.scripts.address,
        value: {
          lovelace: lovelaceOf(shard.utxo) + BigInt(order.qty) * shard.terms.ticketPrice,
          [this.policyId + shardName(shard.terms.drawId, shard.index)]: 1n,
        },
        datum: inline(shardDatum(shard.terms, successor)),
        label: "shard",
      }),
      output({
        address: order.recipient,
        value: { lovelace: order.receiptLovelace, [this.policyId + name]: 1n },
        label: "receipt",
      }),
      validity({ until }),
    ];
    const built = await this.builder.build(parts, { payer: wallet, after: options.after });
    return { built, receipt: name, successor };
  }

  /** Cancel: the owner takes back the order's entire value. No time condition. */
  async cancel(wallet: Payer, order: OrderUtxo): Promise<Built> {
    const built = await this.builder.build(
      [
        spend.plutus({
          utxo: order.utxo,
          script: this.script(),
          redeemer: this.redeemer((tx) => ({ kind: "Cancel", payoutIx: tx.output("payout") })),
        }),
        output({ address: order.owner, value: order.utxo.output.amount, label: "payout" }),
        guard.pubKey({ address: order.owner }),
      ],
      { payer: wallet },
    );
    return { built };
  }

  /**
   * Seal: record the canonical transcript root of the draw in its pot, from
   * the close on, while the pot and both shards exist. Anyone may seal.
   */
  async seal(
    wallet: Payer,
    pot: PotUtxo,
    shards: ShardUtxo[],
    options: { ttlMs?: number } = {},
  ): Promise<Built<{ sealed: Sealed }>> {
    if (pot.sealed !== null) throw new Error("This draw is already sealed");
    const byIndex = [0, 1].map((i) => shards.find((s) => s.index === i));
    if (byIndex.some((s) => s === undefined)) throw new Error("Seal needs both shards of the draw");
    const [s0, s1] = byIndex as ShardUtxo[];
    const sealed: Sealed = {
      root: transcriptRoot(this.scripts.params.networkMagic, this.policyId, pot.terms.drawId, [s0, s1]),
      total: s0.sold + s1.sold,
    };
    const from = Math.max(pot.terms.closeTime, await this.now());
    const built = await this.builder.build(
      [
        spend.plutus({
          utxo: pot.utxo,
          script: this.script(),
          redeemer: this.redeemer((tx) => ({
            kind: "Seal",
            potIx: tx.output("pot"),
            shardRefs: [refOf(s0.utxo), refOf(s1.utxo)],
          })),
        }),
        referenceInput({ utxo: s0.utxo }),
        referenceInput({ utxo: s1.utxo }),
        output({
          address: this.scripts.address,
          value: pot.utxo.output.amount,
          datum: inline(potDatum(pot.terms, sealed)),
          label: "pot",
        }),
        validity({ from, until: from + (options.ttlMs ?? DEFAULT_TTL_MS) }),
      ],
      { payer: wallet },
    );
    return { built, sealed };
  }

  /**
   * Refund: the holder burns one receipt and takes back qty × price, from
   * close + the refund delay. `receipt` is the holder's UTxO holding the
   * token; the payout goes to that UTxO's address.
   */
  async refund(
    wallet: Payer,
    receipt: UTxO,
    shard: ShardUtxo,
    options: { from?: number; ttlMs?: number } = {},
  ): Promise<Built<{ amount: bigint; successor: ShardState }>> {
    const held = ownAssets(receipt, this.policyId).filter(([n, q]) => q === 1n && n.length === 64);
    const name = held.map(([n]) => n).find((n) => {
      const r = parseReceiptName(n);
      return r !== null && r.drawId === shard.terms.drawId && r.index === shard.index;
    });
    if (name === undefined) throw new Error("That UTxO holds no receipt of this shard");
    const r = parseReceiptName(name)!;
    const amount = BigInt(r.qty) * shard.terms.ticketPrice;
    const successor: ShardState = { ...stateOf(shard), refunded: shard.refunded + r.qty };
    const from = options.from ?? Math.max(this.refundsOpenAt(shard.terms), await this.now());
    const action = (tx: { output: (label: string) => number }): Action => ({
      kind: "Refund",
      receiptRef: refOf(receipt),
      shardIx: tx.output("shard"),
      payoutIx: tx.output("payout"),
    });
    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: receipt }),
        spend.plutus({ utxo: shard.utxo, script: this.script(), redeemer: this.redeemer(action) }),
        mint.plutus({
          script: this.script(),
          policyId: this.policyId,
          assets: { [name]: -1n },
          redeemer: this.redeemer(action),
        }),
        output({
          address: this.scripts.address,
          value: {
            lovelace: lovelaceOf(shard.utxo) - amount,
            [this.policyId + shardName(shard.terms.drawId, shard.index)]: 1n,
          },
          datum: inline(shardDatum(shard.terms, successor)),
          label: "shard",
        }),
        output({ address: receipt.output.address, value: { lovelace: amount }, label: "payout" }),
        guard.pubKey({ address: receipt.output.address }),
        validity({ from, until: from + (options.ttlMs ?? DEFAULT_TTL_MS) }),
      ],
      { payer: wallet },
    );
    return { built, amount, successor };
  }

  /** ReclaimPot: the creator burns the pot token and takes its lovelace, from close + delay. */
  async reclaimPot(
    wallet: Payer,
    pot: PotUtxo,
    options: { from?: number; ttlMs?: number } = {},
  ): Promise<Built<{ amount: bigint }>> {
    const amount = lovelaceOf(pot.utxo);
    const from = options.from ?? Math.max(this.refundsOpenAt(pot.terms), await this.now());
    const built = await this.builder.build(
      [
        spend.plutus({
          utxo: pot.utxo,
          script: this.script(),
          redeemer: this.redeemer((tx) => ({ kind: "ReclaimPot", payoutIx: tx.output("payout") })),
        }),
        mint.plutus({
          script: this.script(),
          policyId: this.policyId,
          assets: { [pot.terms.drawId]: -1n },
          redeemer: this.redeemer((tx) => ({ kind: "ReclaimPot", payoutIx: tx.output("payout") })),
        }),
        output({ address: pot.terms.creator, value: { lovelace: amount }, label: "payout" }),
        guard.pubKey({ address: pot.terms.creator }),
        validity({ from, until: from + (options.ttlMs ?? DEFAULT_TTL_MS) }),
      ],
      { payer: wallet },
    );
    return { built, amount };
  }

  /** CloseShard: once every receipt of it is refunded, the creator takes its deposit. */
  async closeShard(
    wallet: Payer,
    shard: ShardUtxo,
    options: { from?: number; ttlMs?: number } = {},
  ): Promise<Built<{ amount: bigint }>> {
    const amount = lovelaceOf(shard.utxo);
    const from = options.from ?? Math.max(this.refundsOpenAt(shard.terms), await this.now());
    const action = (tx: { output: (label: string) => number }): Action => ({
      kind: "CloseShard",
      payoutIx: tx.output("payout"),
    });
    const built = await this.builder.build(
      [
        spend.plutus({ utxo: shard.utxo, script: this.script(), redeemer: this.redeemer(action) }),
        mint.plutus({
          script: this.script(),
          policyId: this.policyId,
          assets: { [shardName(shard.terms.drawId, shard.index)]: -1n },
          redeemer: this.redeemer(action),
        }),
        output({ address: shard.terms.creator, value: { lovelace: amount }, label: "payout" }),
        guard.pubKey({ address: shard.terms.creator }),
        validity({ from, until: from + (options.ttlMs ?? DEFAULT_TTL_MS) }),
      ],
      { payer: wallet },
    );
    return { built, amount };
  }

  /**
   * The shard successor a fill or refund creates, as a UTxO of the
   * not-yet-confirmed transaction, so another fill can be chained on it.
   */
  successorOf(built: BuiltTx, shard: ShardUtxo, state: ShardState): ShardUtxo {
    const index = built.outputs.findIndex((o) => o.label === "shard");
    if (index < 0) throw new Error("That transaction makes no shard successor");
    const o = built.outputs[index];
    if (o.datum?.type !== "inline") throw new Error("The shard successor holds no inline datum");
    const utxo: UTxO = {
      input: { txHash: built.txHash, outputIndex: index },
      output: {
        address: o.address,
        amount: Object.entries(o.value).map(([unit, q]) => ({ unit, quantity: q.toString() })),
        plutusData: o.datum.data.content,
      },
    };
    const c = classify(utxo, this.policyId, this.networkId);
    if (c?.role !== "shard" || lovelaceOf(utxo) !== shardLovelace(shard.terms, state)) {
      throw new Error("The built shard successor is not the expected shard state");
    }
    return c;
  }
}

// ---------- Helpers ----------

function stateOf(s: ShardState): ShardState {
  return { index: s.index, sold: s.sold, refunded: s.refunded, acc: s.acc };
}

const json = (d: PlutusJson) => ({ type: "JSON" as const, content: d as object });
const inline = (d: PlutusJson) => ({ type: "inline" as const, data: json(d) });

/** The payment key hash of a key address, or null. */
export function paymentKeyHashOf(address: string): string | null {
  try {
    return deserializeAddress(address).pubKeyHash || null;
  } catch {
    return null;
  }
}

/**
 * The checks CreateDraw makes on the terms and the sale window, made before
 * building so a creator gets the reason, not a script failure. `from` and
 * `until` are the validity bounds the transaction will carry.
 */
export function checkTerms(terms: DrawTerms, params: LotParams, from: number, until: number): void {
  const fail = (why: string) => {
    throw new Error(`The validator would reject these terms: ${why}`);
  };
  if (params.pauseNewDraws) fail("new draws are paused in Settings");
  const minPrice = BigInt(Math.max(Number(LIMITS.minTicketPrice), Number(params.minTicketPrice)));
  if (terms.ticketPrice < minPrice) fail(`ticket price below ${minPrice} lovelace`);
  if (terms.ticketPrice > LIMITS.maxTicketPrice) fail("ticket price above the maximum");
  if (terms.seed < 0n) fail("negative seed");
  if (terms.potDeposit < LIMITS.minPotDeposit || terms.shardDeposit < LIMITS.minShardDeposit) {
    fail("deposit below its floor");
  }
  if (paymentKeyHashOf(terms.creator) === null) fail("the creator address has no payment key");
  if (terms.closeTime % LIMITS.closeAlignMs !== 0) fail("close time not a whole second");
  const minSale = Math.max(LIMITS.hardMinSaleMs, Number(params.minSaleMs));
  const maxSale = Math.min(LIMITS.hardMaxSaleMs, Number(params.maxSaleMs));
  // The script's latest instant is below `until`; its earliest is at or after `from`.
  if (terms.closeTime - until < minSale) fail(`sale shorter than ${minSale} ms`);
  if (terms.closeTime - from > maxSale) fail(`sale longer than ${maxSale} ms`);
}

/** Whether `ref` names this UTxO. */
export function isRef(u: UTxO, ref: OutRef): boolean {
  return sameRef(refOf(u), ref);
}

export { refOf };
