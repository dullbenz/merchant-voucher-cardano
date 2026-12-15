import { CborMap, CborSimple, CborTag, type CborObj } from "@harmoniclabs/cbor";
import blake from "blakejs";
import {
  array,
  assets,
  blob,
  bytes,
  decodeOutput,
  fields,
  hash,
  hex,
  list,
  parse,
  ref,
  uint,
} from "./cardano";
import {
  allow,
  check,
  deploymentFor,
  drawPattern,
  equal,
  fresh,
  hashPattern,
  isLegacy,
  MAX_TICKETS,
  maxFee,
  preset,
  presetFor,
  refPattern,
  releaseOf,
  sorted,
  termsMatch,
  type Context,
  type Deployment,
  type Intent,
  type Manifest,
  type Output,
  type Request,
} from "./contract";
import type { Snapshot } from "./lace";

const domain = (tag: string) => hex(new TextEncoder().encode("SEALDRAW/v1/" + tag));
export async function manifestDigest(d: Manifest) {
  const { id, policy, scriptHex, factoryHex, factoryUnit, scriptRefs, preset } = d;
  const stable = sorted({ id, policy, scriptHex, factoryHex, factoryUnit, scriptRefs, preset });
  const data = new TextEncoder().encode(JSON.stringify(stable));
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
}
/**
 * Is `d` exactly the release pinned by `digest`? The pilot has a counted
 * factory (count and deadline) and preset 1; V2 a referenced factory with
 * neither, and preset 2 whose capacity is the 2^24 encoding bound.
 */
export async function pinned(d: Deployment, digest = import.meta.env?.VITE_SEALDRAW_MANIFEST_SHA256) {
  const v2 = releaseOf(d) === 2;
  return (
    !!digest &&
    hashPattern.test(digest) &&
    digest === d.manifestDigest &&
    d.scriptHex === "70" + d.policy &&
    /^70[0-9a-f]{56}$/.test(d.factoryHex) &&
    d.id === "seal-draw-preprod-" + d.factoryHex.slice(2, 18) &&
    d.factoryUnit === d.factoryHex.slice(2) + domain("factory") &&
    /^[0-9a-f]{56}$/.test(d.policy) &&
    d.scriptRefs.length === 1 &&
    d.scriptRefs.every((r) => refPattern.test(r)) &&
    equal(d.preset, presetFor(d)) &&
    (v2
      ? d.remainingCreates === undefined && d.admissionsEnd === undefined
      : d.factoryMode !== "referenced" && Number.isInteger(d.remainingCreates) && typeof d.admissionsEnd === "string") &&
    (await manifestDigest(d)) === digest
  );
}

/** Digests of older releases this build still signs for (comma-separated at build time). */
export function legacyPins(list = import.meta.env?.VITE_SEALDRAW_LEGACY_MANIFEST_SHA256S): string[] {
  return String(list ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => hashPattern.test(s));
}

/**
 * Is `d` a release this build signs for? The current deployment must match the
 * current pin; an older one must match one of the legacy pins. A release the
 * service serves but this build does not pin is never signed for.
 */
export async function pinnedFor(
  ctx: Context,
  d: Deployment,
  current = import.meta.env?.VITE_SEALDRAW_MANIFEST_SHA256,
  legacy = legacyPins(),
) {
  if (deploymentFor(ctx, d.id) !== d) return false;
  if (!isLegacy(d)) return ctx.deployment === d && (await pinned(d, current));
  return legacy.includes(d.manifestDigest) && d.manifestDigest !== current && (await pinned(d, d.manifestDigest));
}
/**
 * IDs of the served releases this build signs for, each checked independently.
 * A missing or wrong current pin leaves the older pinned releases signable.
 */
export async function pinnedReleases(
  ctx: Context,
  current = import.meta.env?.VITE_SEALDRAW_MANIFEST_SHA256,
  legacy = legacyPins(),
): Promise<string[]> {
  const all = [ctx.deployment, ...(ctx.legacyDeployments ?? [])].filter((d): d is Deployment => !!d);
  const ok = await Promise.all(all.map((d) => pinnedFor(ctx, d, current, legacy).catch(() => false)));
  return all.filter((_, i) => ok[i]).map((d) => d.id);
}
function constructorFields(obj: CborObj, tag = 0) {
  check(obj instanceof CborTag && obj.tag === BigInt(121 + tag));
  return array(obj.data);
}
function holder(obj: CborObj, address: string) {
  const [credential, stake] = constructorFields(obj);
  check(blob(constructorFields(credential)[0]) === address.slice(2, 58));
  if (address.startsWith("60")) check(constructorFields(stake, 1).length === 0);
  else {
    const credential = constructorFields(constructorFields(stake)[0])[0];
    check(blob(constructorFields(credential, address.startsWith("20") ? 1 : 0)[0]) === address.slice(58));
  }
}
function checkTerms(obj: CborObj, id: string, close: number, presetId: number, capacity: number) {
  // Require the exact bounded Terms layout before signing a lock.
  const terms = constructorFields(obj);
  const expected = [
    presetId,
    preset.price,
    preset.receiptAda,
    preset.seed,
    preset.potReserve,
    preset.rootReserve,
    preset.iterations,
    capacity,
    close,
    close + preset.sealSeconds * 1000,
    close + preset.refundSeconds * 1000,
  ];
  check(
    terms.length === 13 &&
      blob(terms[0]) === id &&
      expected.every((v, i) => uint(terms[i + 2]) === BigInt(v)),
    "Unrecognized draw terms. Refresh before continuing.",
  );
  return terms;
}
function validity(ctx: Context, d: Deployment, request: Request, quote: Intent, lower: bigint, upper: bigint) {
  const { draw, action } = request;
  const tip = BigInt(ctx.tip.slot);
  const expires = Date.parse(quote.expiresAt);
  check(
    lower === BigInt(quote.validFrom) &&
      upper === BigInt(quote.validUntil) &&
      upper > lower &&
      upper - lower <= 180n &&
      lower <= tip + 10n &&
      tip < upper &&
      expires > Date.now() + 5000 &&
      expires <= Date.now() + 191000 &&
      expires === slotTime(upper),
    "The signing window has changed. Review a fresh quote.",
  );
  if (action === "create") {
    // Only the pilot's factory has an admission deadline; V2's has none.
    if (releaseOf(d) === 1) check(typeof d.admissionsEnd === "string" && expires <= Date.parse(d.admissionsEnd));
    return;
  }
  if (action === "cancel") {
    check(
      refPattern.test(String(request.params.orderRef)) &&
        equal(request.expectedRefs, [request.params.orderRef]),
    );
    return;
  }
  check(draw && draw.deploymentId === d.id && termsMatch(draw.terms, d));
  const close = BigInt(draw.closeSlot);
  const cutoff = close + BigInt(preset.sealSeconds);
  const deadline = close + BigInt(preset.refundSeconds);
  check(
    BigInt(draw.sealEnd) === cutoff &&
      BigInt(draw.refundAt) === deadline &&
      Date.parse(draw.closeTime) === slotTime(close) &&
      Date.parse(draw.sealEndTime) === slotTime(cutoff) &&
      Date.parse(draw.refundTime) === slotTime(deadline),
  );
  if (action === "order" || action === "fill")
    check(upper <= close && draw.phase === "sale" && draw.issued < draw.terms.capacity);
  if (action === "contribute") check(draw.phase === "seal" && lower >= close && upper <= cutoff);
  if (action === "refund" || action === "close") check(draw.phase === "refund" && lower >= deadline);
  if (action === "claim") check(draw.phase === "claimable");
  if (action === "burnLosing") check(draw.phase === "claimed");
  if (action === "reclaim") check(draw.phase === "closed" || draw.phase === "claimed");
  if (action === "claim" || action === "burnLosing") {
    const index = Number.parseInt(String(request.params.unit).slice(-12, -6), 16);
    check(
      draw.winner != null &&
        index < draw.issued &&
        (action === "claim" ? draw.winner === index : draw.winner !== index),
    );
  }
}
// Preprod's one-second slots start after four Byron epochs.
export function slotTime(slot: bigint) {
  check(slot >= 86400n);
  return Number(1655769600n + slot - 86400n) * 1000;
}
const amount = (o: Output) => BigInt(o.lovelace);
const sum = (values: Output[]) => values.reduce((v, o) => v + amount(o), 0n);
function collateral(body: Map<number, CborObj>, wallet: Snapshot, quote: Intent) {
  const refs = list(body.get(13)).map(ref);
  const risk = body.has(17) ? uint(body.get(17)) : 0n;
  const back = body.has(16) ? decodeOutput(body.get(16)!).output : null;
  check(equal(back, quote.collateralReturn) && String(risk) === quote.totalCollateral);
  if (back)
    check(back.addressHex === wallet.changeHex && !back.datumHash && !Object.keys(back.assets).length);
  const sources = refs.map((r) => {
    const input = wallet.inputs.find((i) => i.ref === r);
    check(
      input &&
        wallet.collateralRefs.includes(r) &&
        !Object.keys(input.assets).length &&
        !quote.inputs.includes(r),
    );
    return input;
  });
  check(
    new Set(refs).size === refs.length &&
      risk <= 5000000n &&
      sum(sources) === risk + (back ? amount(back) : 0n),
    "Unexpected collateral. Check your Lace settings.",
  );
}

function addAmounts(total: Map<string, bigint>, amounts: Record<string, string>, factor: bigint) {
  for (const [unit, q] of Object.entries(amounts)) {
    total.set(unit, (total.get(unit) ?? 0n) + BigInt(q) * factor);
  }
}
function checkMint(req: Request, d: Deployment, id: string, mint: Record<string, string>) {
  const pot = d.policy + id;
  const root = pot + "0001";
  const receipt = pot + "0001" + req.draw?.issued.toString(16).padStart(6, "0") + "000001";
  let expected: Record<string, string> = {};
  switch (req.action) {
    case "create":
      expected = { [pot]: "1", [root]: "1" };
      break;
    case "fill":
      expected = { [receipt]: "1" };
      break;
    case "claim":
    case "refund":
    case "burnLosing":
      check(
        String(req.params.unit).startsWith(root) &&
          String(req.params.unit).length === 120 &&
          String(req.params.unit).endsWith("000001"),
      );
      expected = { [req.params.unit]: "-1" };
      break;
    case "close":
      expected = { [root]: "-1" };
      break;
    case "reclaim":
      expected = { [pot]: "-1" };
      break;
  }
  check(equal(expected, mint), "The transaction would change unexpected assets.");
  return { pot, root, receipt };
}

// Plutus V3 witnesses and reference inputs are distinct from the spending set.
function scriptSources(d: Deployment, req: Request, witnesses: Map<number, CborObj>, references: string[]) {
  const expected = req.action === "order" ? [] : [...d.scriptRefs];
  if (req.action === "create") {
    check(d.settingsRef && equal(req.expectedRefs, [d.factoryRef, d.settingsRef]));
    expected.push(d.settingsRef);
    if (releaseOf(d) === 2) {
      // V2 reads the factory as a reference input and runs no factory script.
      expected.push(d.factoryRef);
      check(!witnesses.has(7), "This release never runs its factory script at Create.");
    } else {
      const scripts = list(witnesses.get(7));
      check(scripts.length === 1);
      const policy = blake.blake2bHex(bytes("03" + blob(scripts[0])), undefined, 28);
      check(d.factoryHex === "70" + policy, "The factory script differs from the pinned deployment.");
    }
  }
  if (req.action === "refund" || req.action === "burnLosing") expected.push(req.draw!.stateRef);
  check(equal(references.sort(), expected.sort()), "The transaction references unexpected chain data.");
}

function checkContribution(obj: CborObj | undefined, index: number, nonce: string) {
  // Conway encodes redeemers as a map. A legacy array is also valid.
  let tuple: CborObj[];
  if (obj instanceof CborMap) {
    check(obj.map.length === 1);
    const [{ k, v }] = obj.map;
    check(array(k).length === 2 && array(v).length === 2);
    tuple = [...array(k), ...array(v)];
  } else {
    const entries = array(obj);
    check(entries.length === 1);
    tuple = array(entries[0]);
  }
  check(tuple.length === 4 && uint(tuple[0]) === 0n && uint(tuple[1]) === BigInt(index));
  const values = constructorFields(tuple[2], 1);
  check(hashPattern.test(nonce) && values.length === 1 && blob(values[0]) === nonce);
}

/**
 * Review a quote against the one pinned release the request names, before
 * Lace is asked to sign. Every script address, policy, factory and amount is
 * that release's; anything else is refused.
 */
export function inspect(ctx: Context, wallet: Snapshot, req: Request, quote: Intent) {
  const d = deploymentFor(ctx, req.deploymentId);
  const { action, draw, params } = req;
  check(
    d &&
      d.id === req.deploymentId &&
      fresh(ctx) &&
      allow(ctx, action, d.id) &&
      quote.manifestDigest === d.manifestDigest &&
      quote.action === action &&
      /^[a-zA-Z0-9_-]+$/.test(quote.id),
  );
  const v2 = releaseOf(d) === 2;
  // V2: the creator's cap, or the encoding bound when none was chosen.
  const capacity = action === "create" && v2 ? Number(params.maxIssued ?? MAX_TICKETS) : preset.capacity;
  if (action === "create") {
    check(
      params.presetId === d.preset.id &&
        (params.maxIssued === undefined || (v2 && /^[1-9][0-9]{0,7}$/.test(String(params.maxIssued)))),
    );
    check(Number.isSafeInteger(capacity) && capacity >= 1 && capacity <= MAX_TICKETS, "Choose a capacity from 1 to 16,777,216 tickets.");
  }
  const tx = array(parse(bytes(quote.unsignedTxCbor)));
  check(
    tx.length === 4 &&
      tx[2] instanceof CborSimple &&
      tx[2].simple === true &&
      tx[3] instanceof CborSimple &&
      tx[3].simple === null,
  );
  const witnesses = fields(tx[1], action === "create" && !v2 ? [5, 7] : action === "order" ? [] : [5]);
  const body = fields(tx[0], [0, 1, 2, 3, 8, 9, 11, 13, 14, 15, 16, 17, 18]);
  const original = tx[0].subCborRef?.toBuffer();
  check(original && hash(original) === quote.bodyHash, "Body hash mismatch. Signing stopped.");
  if (body.has(15)) check(uint(body.get(15)) === 0n);
  const fee = uint(body.get(2));
  check(fee > 0n && fee <= BigInt(maxFee) && String(fee) === quote.feeLovelace, "Unexpected network fee.");
  const lower = uint(body.get(8)),
    upper = uint(body.get(3));
  validity(ctx, d, req, quote, lower, upper);
  collateral(body, wallet, quote);

  const refs = list(body.get(0)).map(ref);
  const referenceRefs = list(body.get(18)).map(ref);
  check(equal(refs, quote.inputs) && refs.length === new Set(refs).size);
  scriptSources(d, req, witnesses, referenceRefs);
  if (action === "order") check(!body.has(13) && !body.has(11));
  else check(body.has(11) && witnesses.has(5) && list(body.get(13)).length > 0);
  const owned = wallet.inputs.filter((i) => refs.includes(i.ref));
  const fromWallet = owned.map((i) => i.ref);
  const protocolRefs = refs.filter((r) => !fromWallet.includes(r));
  check(owned.length && owned.every((i) => !wallet.collateralRefs.includes(i.ref)));
  const expectedSpends: Record<string, (string | undefined)[]> = {
    // The pilot spends its factory; V2 only references it.
    create: v2 ? [] : [d.factoryRef],
    order: [],
    fill: [String(params.orderRef), draw?.nodeRef],
    cancel: [String(params.orderRef)],
    contribute: [draw?.nodeRef],
    claim: [draw?.stateRef],
    refund: [draw?.nodeRef],
    close: [draw?.stateRef, draw?.nodeRef],
    reclaim: [draw?.stateRef],
    burnLosing: [],
  };
  check(equal(protocolRefs.sort(), expectedSpends[action].sort()));
  if (params.receiptRef)
    check(owned.some((i) => i.ref === params.receiptRef && i.assets[params.unit] === "1"));
  if (action === "create") check(fromWallet.includes(String(params.creatorSeedRef)));
  const signers = list(body.get(14)).map(blob);
  check(
    equal(signers, quote.requiredSigners) &&
      signers.every((k) =>
        [wallet.changeHex, ...owned.map((i) => i.addressHex)].some((a) => a.slice(2, 58) === k),
      ),
  );

  const id = quote.expectedEffects.drawId;
  check(drawPattern.test(id) && (action === "create" || id === params.drawId));
  const mint = assets(body.get(9));
  const { pot, root, receipt } = checkMint(req, d, id, mint);
  const decoded = array(body.get(1)).map((o) => decodeOutput(o));
  const outputs = decoded.map((o) => o.output);
  check(equal(outputs, quote.outputs), "The quoted outputs differ from the transaction.");
  const mine = [wallet.changeHex, wallet.receiveHex, ...wallet.inputs.map((i) => i.addressHex)];
  const paid = outputs.filter((o) => mine.includes(o.addressHex));
  const locked = decoded.filter((o) => o.output.addressHex === d.scriptHex);
  const factory = outputs.filter((o) => o.addressHex === d.factoryHex);
  const others = outputs.filter(
    (o) => !mine.includes(o.addressHex) && o.addressHex !== d.scriptHex && o.addressHex !== d.factoryHex,
  );
  check(
    !others.length ||
      (action === "fill" &&
        others.length === 1 &&
        others[0].addressHex === req.holderHex &&
        others[0].assets[receipt] === "1"),
  );
  check(paid.every((o) => !o.datumHash) && locked.every((o) => !!o.inline));
  check(factory.length === (action === "create" && !v2 ? 1 : 0));
  const income = sum(paid) - sum(owned);
  check(income.toString() === quote.walletNet, "Wallet total changed. Review a new quote.");
  const delta = new Map<string, bigint>();
  for (const input of owned) addAmounts(delta, input.assets, -1n);
  for (const out of paid) addAmounts(delta, out.assets, 1n);
  if (params.unit) delta.set(String(params.unit), (delta.get(String(params.unit)) ?? 0n) + 1n);
  if (action === "fill" && req.holderHex && mine.includes(req.holderHex))
    delta.set(receipt, (delta.get(receipt) ?? 0n) - 1n);
  check(
    [...delta.values()].every((n) => n === 0n),
    "Unexpected change to your wallet assets.",
  );

  const ticket = BigInt(preset.price),
    attached = BigInt(preset.receiptAda);
  const seed = BigInt(preset.seed),
    reserve = BigInt(preset.potReserve),
    node = BigInt(preset.rootReserve);
  let change = 0n;
  switch (action) {
    case "create": {
      const [txId, index] = String(params.creatorSeedRef).split("#");
      check(
        id === hash(bytes(domain("draw") + txId + Number(index).toString(16).padStart(8, "0"))).slice(0, 48),
      );
      const creator = owned.find((i) => i.ref === params.creatorSeedRef)!.addressHex;
      check(equal(signers, [creator.slice(2, 58)]));
      if (v2) {
        // The referenced factory stays where it is: exactly the pot and node are created.
        check(locked.length === 2 && outputs.every((o, i) => i < 2 || mine.includes(o.addressHex)));
      } else {
        const remaining = d.remainingCreates!;
        check(Number.isInteger(remaining) && remaining > 0 && remaining <= 8 && typeof d.admissionsEnd === "string");
        check(
          locked.length === 2 &&
            factory[0] === outputs[2] &&
            equal(factory[0].assets, { [d.factoryUnit]: "1" }),
        );
        const state = constructorFields(decoded[2].inline!);
        check(
          state.length === 4 &&
            blob(state[0]) === d.policy &&
            uint(state[1]) === 1n &&
            uint(state[2]) === BigInt(remaining - 1) &&
            uint(state[3]) === BigInt(Date.parse(d.admissionsEnd!)),
        );
      }
      check(
        locked[0].output === outputs[0] &&
          equal(outputs[0].assets, { [pot]: "1" }) &&
          amount(outputs[0]) === seed + reserve,
      );
      check(
        locked[1].output === outputs[1] &&
          equal(outputs[1].assets, { [root]: "1" }) &&
          amount(outputs[1]) === node,
      );
      const initialPot = constructorFields(locked[0].inline!);
      const initialNode = constructorFields(locked[1].inline!);
      check(
        initialPot.length === 3 &&
          constructorFields(initialPot[1]).length === 0 &&
          constructorFields(initialPot[2], 1).length === 0,
      );
      check(
        initialNode.length === 6 &&
          uint(initialNode[1]) === 0n &&
          uint(initialNode[2]) === 0n &&
          blob(initialNode[3]) === hash(bytes(domain("node0") + "00000001" + d.policy + id)) &&
          uint(initialNode[4]) === 0n &&
          constructorFields(initialNode[5], 1).length === 0,
      );
      for (const out of locked) {
        const close = Date.parse(quote.expiresAt) + Number(lower + BigInt(preset.saleSeconds) - upper) * 1000;
        const terms = checkTerms(constructorFields(out.inline!)[0], id, close, v2 ? 2 : 1, capacity);
        holder(terms[1], creator);
      }
      change = -(seed + reserve + node);
      break;
    }
    case "order": {
      check(
        locked.length === 1 &&
          amount(locked[0].output) === ticket + attached &&
          !Object.keys(locked[0].output.assets).length,
      );
      const order = constructorFields(locked[0].inline!);
      check(order.length === 3 && blob(order[0]) === id);
      holder(order[1], wallet.changeHex);
      holder(order[2], wallet.changeHex);
      change = -(ticket + attached);
      break;
    }
    case "fill":
      check(locked.length === 1 && locked[0].output.assets[root] === "1");
      check(
        outputs.some(
          (o) => o.addressHex === req.holderHex && o.assets[receipt] === "1" && amount(o) === attached,
        ),
      );
      if (req.holderHex && mine.includes(req.holderHex)) change = attached;
      break;
    case "cancel":
      change = ticket + attached;
      break;
    case "contribute":
      check(locked.length === 1 && locked[0].output.assets[root] === "1");
      checkContribution(witnesses.get(5), refs.indexOf(draw!.nodeRef!), String(params.nonceHex32));
      break;
    case "claim":
      change = seed + ticket * BigInt(draw!.issued);
      break;
    case "refund":
      change = ticket;
      break;
    case "close":
      change = node;
      break;
    case "reclaim":
      change = reserve + (draw!.phase === "claimed" ? 0n : seed);
      break;
  }
  check(income === change - fee, "The amount entering or leaving your wallet differs from this action.");
  return quote;
}
