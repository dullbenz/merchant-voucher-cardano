import { CborMap, CborSimple, CborTag, type CborObj } from "@harmoniclabs/cbor";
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
  createBounds,
  creatorLock,
  drawPattern,
  equal,
  fresh,
  hashPattern,
  MAX_TICKETS,
  maxFee,
  PRESET_ID,
  presetAmounts,
  refPattern,
  sorted,
  termsMatch,
  drawTiming,
  timingFits,
  TREE,
  type Context,
  type Deployment,
  type Intent,
  type Manifest,
  type Output,
  type Preset,
  type Request,
} from "./contract";
import type { Snapshot } from "./lace";
import { NETWORK, networkOf, slotTime } from "./network";

export { slotTime };
const domain = (tag: string) => hex(new TextEncoder().encode("SEALDRAW/v3/" + tag));
const be4 = (n: number) => n.toString(16).padStart(8, "0");
const be2 = (n: number) => n.toString(16).padStart(4, "0");
/** Node `h` of a draw: draw_id ‖ be2(h). */
const nodeUnit = (policy: string, id: string, h: number) => policy + id + be2(h);
/** The node and index of a receipt unit of this draw, or null (draw_id ‖ be2(h) ‖ be3(i) ‖ be3(1)). */
function receiptAt(policy: string, id: string, unit: string) {
  if (unit.length !== 120 || !unit.startsWith(policy + id) || !unit.endsWith("000001")) return null;
  const h = parseInt(unit.slice(104, 108), 16),
    i = parseInt(unit.slice(108, 114), 16);
  return h >= 1 && h <= TREE.maxNode ? { h, i } : null;
}
export async function manifestDigest(d: Manifest) {
  const { id, network, policy, scriptHex, factoryHex, factoryUnit, verifierHash, scriptRefs, preset } = d;
  const stable = sorted({ id, network, policy, scriptHex, factoryHex, factoryUnit, verifierHash, scriptRefs, preset });
  const data = new TextEncoder().encode(JSON.stringify(stable));
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
}
/** The fixed amounts of the V3 preset, a whole-second timing and the encoding bound as capacity. */
function presetOk(p: Preset) {
  const { sealSeconds, refundSeconds, rate, capacity, id, ...amounts } = p;
  return (
    id === PRESET_ID &&
    equal(amounts, presetAmounts) &&
    capacity === MAX_TICKETS &&
    [sealSeconds, refundSeconds, rate].every((n) => Number.isSafeInteger(n) && n > 0)
  );
}
/**
 * Is `d` exactly the release pinned by `digest`, on this build's network?
 * Every address header, the ID, the factory name and both reference scripts
 * are checked, then the digest of the public manifest.
 */
export async function pinned(d: Deployment, digest = import.meta.env?.VITE_SEALDRAW_MANIFEST_SHA256) {
  const net = networkOf(d.network);
  return (
    !!digest &&
    !!net &&
    net === NETWORK &&
    hashPattern.test(digest) &&
    digest === d.manifestDigest &&
    /^[0-9a-f]{56}$/.test(d.policy) &&
    /^[0-9a-f]{56}$/.test(d.verifierHash) &&
    d.scriptHex === net.scriptHeader + d.policy &&
    new RegExp(`^${net.scriptHeader}[0-9a-f]{56}$`).test(d.factoryHex) &&
    d.id === `sealdraw-${net.name}-` + d.factoryHex.slice(2, 18) &&
    d.factoryUnit === d.factoryHex.slice(2) + domain("factory") &&
    d.scriptRefs.length === 2 &&
    d.scriptRefs[0] !== d.scriptRefs[1] &&
    d.scriptRefs.every((r) => refPattern.test(r)) &&
    presetOk(d.preset) &&
    (await manifestDigest(d)) === digest
  );
}
function constructorFields(obj: CborObj, tag = 0) {
  check(obj instanceof CborTag && obj.tag === BigInt(121 + tag));
  return array(obj.data);
}
function holder(obj: CborObj, address: string) {
  const [credential, stake] = constructorFields(obj);
  check(blob(constructorFields(credential)[0]) === address.slice(2, 58));
  if (address.startsWith("6")) check(constructorFields(stake, 1).length === 0);
  else {
    const credential = constructorFields(constructorFields(stake)[0])[0];
    check(blob(constructorFields(credential, address.startsWith("2") ? 1 : 0)[0]) === address.slice(58));
  }
}
/**
 * The exact Terms layout a new draw locks: the preset, the creator's price,
 * cap and close, and the seal end, refund time and T that follow from the
 * sale measured from the transaction's first valid moment.
 */
function checkTerms(obj: CborObj, id: string, p: Preset, price: bigint, capacity: number, close: number, opens: number) {
  const terms = constructorFields(obj);
  const { sealEnd, refundAt, iterations } = drawTiming(p, opens, close);
  const expected = [
    PRESET_ID,
    price,
    p.receiptAda,
    p.seed,
    p.potReserve,
    p.rootReserve,
    iterations,
    capacity,
    close,
    sealEnd,
    refundAt,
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
    // The sale lasts at least the minimum from the latest moment the
    // transaction can land, and at most the maximum from the earliest.
    const b = createBounds(d);
    const close = Number(request.params.closeMs);
    check(
      Number.isSafeInteger(close) &&
        close % 1000 === 0 &&
        close - slotTime(upper) >= b.minSaleSeconds * 1000 &&
        close - slotTime(lower) <= b.maxSaleSeconds * 1000,
      "The sale length no longer fits. Review a fresh quote.",
    );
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
  const cutoff = BigInt(draw.sealEnd);
  const deadline = BigInt(draw.refundAt);
  check(
    timingFits(draw.terms, close, cutoff, deadline, draw.terms.iterations) &&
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
  // The winner is a draw-wide position in the merged shards; the receipt's
  // position comes with it. Any receipt left after the claim is a losing one.
  if (action === "claim") check(draw.winner != null && request.ticket === draw.winner && draw.winner < draw.issued);
  if (action === "refund") check(!!request.shardRef && refPattern.test(request.shardRef));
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
  const root = nodeUnit(d.policy, id, 1);
  let receipt = "";
  let burnedNodes: number[] = [];
  const minted = Object.entries(mint);
  switch (req.action) {
    case "create":
      check(equal({ [pot]: "1", [root]: "1" }, mint), "The transaction would change unexpected assets.");
      break;
    case "fill": {
      // One new receipt of this draw, on whichever shard the fill targets. A
      // participant's fill never splits a shard, so no node token is minted.
      check(minted.length === 1 && minted[0][1] === "1" && receiptAt(d.policy, id, minted[0][0]) !== null, "The transaction would change unexpected assets.");
      receipt = minted[0][0];
      break;
    }
    case "claim":
    case "refund":
    case "burnLosing":
      check(receiptAt(d.policy, id, String(req.params.unit)) !== null);
      check(equal({ [String(req.params.unit)]: "-1" }, mint), "The transaction would change unexpected assets.");
      break;
    case "close":
      // The count mints nothing; a close burns the token of each node it closes.
      for (const [unit, q] of minted) {
        const h = unit.length === 108 && unit.startsWith(pot) ? parseInt(unit.slice(104), 16) : 0;
        check(q === "-1" && h >= 1 && h <= TREE.maxNode, "The transaction would change unexpected assets.");
        burnedNodes.push(h);
      }
      check(burnedNodes.length <= 4);
      break;
    case "reclaim":
      check(equal({ [pot]: "-1" }, mint), "The transaction would change unexpected assets.");
      break;
    default:
      check(minted.length === 0, "The transaction would change unexpected assets.");
  }
  return { pot, root, receipt, burnedNodes };
}

// Plutus V3 witnesses and reference inputs are distinct from the spending set.
// Participant actions run only the draw script (the first reference script);
// the verifier runs only in the worker's checkpoint steps.
function scriptSources(d: Deployment, req: Request, witnesses: Map<number, CborObj>, references: string[]) {
  const expected = req.action === "order" ? [] : [d.scriptRefs[0]];
  check(!witnesses.has(7), "This action never runs a script from the transaction itself.");
  if (req.action === "create") {
    // The factory and Settings are read, never spent.
    check(d.settingsRef && equal(req.expectedRefs, [d.factoryRef, d.settingsRef]));
    expected.push(d.settingsRef, d.factoryRef);
  }
  if (req.action === "refund" || req.action === "burnLosing") expected.push(req.draw!.stateRef);
  // A claim reads the frozen shards on the path from node 1 to the winning
  // ticket's shard (at most ten); a count reads node 1. Reading moves nothing.
  if (req.action === "claim") {
    const extra = references.filter((r) => !expected.includes(r));
    check(extra.length >= 1 && extra.length <= 10 && extra.every((r) => refPattern.test(r)));
    expected.push(...extra);
  }
  if (req.action === "close" && references.includes(req.draw!.nodeRef!)) expected.push(req.draw!.nodeRef!);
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
  const d = ctx.deployment;
  const { action, draw, params } = req;
  check(
    d &&
      d.id === req.deploymentId &&
      fresh(ctx) &&
      allow(ctx, action) &&
      quote.manifestDigest === d.manifestDigest &&
      quote.action === action &&
      /^[a-zA-Z0-9_-]+$/.test(quote.id),
  );
  // The creator's cap, or the encoding bound when none was chosen.
  const capacity = Number(params.maxIssued ?? MAX_TICKETS);
  // The ticket price: the creator's for a new draw, else the draw's own.
  let price = 0n;
  if (action === "create") {
    const b = createBounds(d);
    check(
      params.presetId === d.preset.id &&
        (params.maxIssued === undefined || /^[1-9][0-9]{0,7}$/.test(String(params.maxIssued))) &&
        /^[1-9][0-9]{0,19}$/.test(String(params.priceLovelace)),
    );
    price = BigInt(params.priceLovelace);
    check(price >= b.minPrice && price <= b.maxPrice, "The ticket price is outside this release's bounds.");
    check(Number.isSafeInteger(capacity) && capacity >= 1 && capacity <= MAX_TICKETS, "Choose a ticket cap from 1 to 16.7 million, or no cap.");
  } else if (draw) price = BigInt(draw.terms.price);
  const tx = array(parse(bytes(quote.unsignedTxCbor)));
  check(
    tx.length === 4 &&
      tx[2] instanceof CborSimple &&
      tx[2].simple === true &&
      tx[3] instanceof CborSimple &&
      tx[3].simple === null,
  );
  const witnesses = fields(tx[1], action === "order" ? [] : [5]);
  const body = fields(tx[0], [0, 1, 2, 3, 8, 9, 11, 13, 14, 15, 16, 17, 18]);
  const original = tx[0].subCborRef?.toBuffer();
  check(original && hash(original) === quote.bodyHash, "Body hash mismatch. Signing stopped.");
  if (body.has(15)) check(uint(body.get(15)) === BigInt(NETWORK.id));
  const fee = uint(body.get(2));
  check(fee > 0n && fee <= BigInt(maxFee) && String(fee) === quote.feeLovelace, "Unexpected network fee.");
  const lower = uint(body.get(8)),
    upper = uint(body.get(3));
  validity(ctx, d, req, quote, lower, upper);
  // A new draw's sale is measured from the transaction's first valid moment.
  const opens = slotTime(lower);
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
    create: [],
    order: [],
    cancel: [String(params.orderRef)],
    contribute: [draw?.nodeRef],
    claim: [draw?.stateRef],
    refund: [req.shardRef],
    reclaim: [draw?.stateRef],
    burnLosing: [],
  };
  if (action === "fill") {
    // The order and the one shard the fill targets.
    check(protocolRefs.length === 2 && protocolRefs.includes(String(params.orderRef)));
  } else if (action === "close") {
    // The pot, and the shards it closes (none for the count, at most four).
    check(protocolRefs.includes(String(draw?.stateRef)) && protocolRefs.length <= 5);
  } else check(equal(protocolRefs.sort(), expectedSpends[action].sort()));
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
  const { pot, root, receipt, burnedNodes } = checkMint(req, d, id, mint);
  const decoded = array(body.get(1)).map((o) => decodeOutput(o));
  const outputs = decoded.map((o) => o.output);
  check(equal(outputs, quote.outputs), "The quoted outputs differ from the transaction.");
  const mine = [wallet.changeHex, wallet.receiveHex, ...wallet.inputs.map((i) => i.addressHex)];
  const paid = outputs.filter((o) => mine.includes(o.addressHex));
  const locked = decoded.filter((o) => o.output.addressHex === d.scriptHex);
  const others = outputs.filter(
    (o) => !mine.includes(o.addressHex) && o.addressHex !== d.scriptHex && o.addressHex !== d.factoryHex,
  );
  check(
    !others.length ||
      (action === "fill" &&
        others.length === 1 &&
        others[0].addressHex === req.holderHex &&
        others[0].assets[receipt] === "1") ||
      // A close returns each split shard's deposit, ADA only, to the buyer who paid it.
      // Node 1's deposit is the creator's: only split shards pay a funder.
      (action === "close" &&
        others.length <= burnedNodes.filter((h) => h !== 1).length &&
        others.every((o) => !Object.keys(o.assets).length && amount(o) === BigInt(d.preset.rootReserve))),
  );
  check(paid.every((o) => !o.datumHash) && locked.every((o) => !!o.inline));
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

  const p = d.preset;
  const ticket = price,
    attached = BigInt(p.receiptAda);
  const seed = BigInt(p.seed),
    reserve = BigInt(p.potReserve),
    node = BigInt(p.rootReserve);
  let change = 0n;
  switch (action) {
    case "create": {
      const [txId, index] = String(params.creatorSeedRef).split("#");
      check(
        id === hash(bytes(domain("draw") + txId + Number(index).toString(16).padStart(8, "0"))).slice(0, 48),
      );
      const creator = owned.find((i) => i.ref === params.creatorSeedRef)!.addressHex;
      check(equal(signers, [creator.slice(2, 58)]));
      // The referenced factory stays where it is: exactly the pot and node are created.
      check(locked.length === 2 && outputs.every((o, i) => i < 2 || mine.includes(o.addressHex)));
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
      // Pot { terms, Open, nodes: None, closed: 0 }.
      check(
        initialPot.length === 4 &&
          constructorFields(initialPot[1]).length === 0 &&
          constructorFields(initialPot[2], 1).length === 0 &&
          uint(initialPot[3]) === 0n,
      );
      // Node { terms, h: 1, sold: 0, refunded: 0, held: 0, acc0, contributions: 0, funder: None, split: None, frozen: None }.
      check(
        initialNode.length === 10 &&
          uint(initialNode[1]) === 1n &&
          uint(initialNode[2]) === 0n &&
          uint(initialNode[3]) === 0n &&
          uint(initialNode[4]) === 0n &&
          blob(initialNode[5]) === hash(bytes(domain("node0") + be4(NETWORK.magic) + d.policy + id + be2(1))) &&
          uint(initialNode[6]) === 0n &&
          constructorFields(initialNode[7], 1).length === 0 &&
          constructorFields(initialNode[8], 1).length === 0 &&
          constructorFields(initialNode[9], 1).length === 0,
      );
      for (const out of locked) {
        const terms = checkTerms(constructorFields(out.inline!)[0], id, p, price, capacity, Number(params.closeMs), opens);
        holder(terms[1], creator);
      }
      change = -creatorLock(p);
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
    case "fill": {
      // The successor of the shard the receipt names.
      const at = receiptAt(d.policy, id, receipt)!;
      check(locked.length === 1 && locked[0].output.assets[nodeUnit(d.policy, id, at.h)] === "1");
      check(
        outputs.some(
          (o) => o.addressHex === req.holderHex && o.assets[receipt] === "1" && amount(o) === attached,
        ),
      );
      if (req.holderHex && mine.includes(req.holderHex)) change = attached;
      break;
    }
    case "cancel":
      // An order holds its draw's price plus the receipt ADA. Without the draw
      // listed, the price is known only to lie within the release's bounds.
      check(!locked.length);
      if (draw) change = ticket + attached;
      else {
        change = income + fee;
        check(change >= BigInt(p.minPrice) + attached && change <= BigInt(p.maxPrice) + attached);
      }
      break;
    case "contribute":
      check(locked.length === 1 && locked[0].output.assets[root] === "1");
      checkContribution(witnesses.get(5), refs.indexOf(draw!.nodeRef!), String(params.nonceHex32));
      break;
    case "claim":
      // The claim pays the winner the seed; the operator then sweeps every
      // shard's ticket money to the same winner in later transactions.
      change = seed;
      break;
    case "refund": {
      // The ticket's price, less the 7 ADA split cost if this ticket split its
      // shard (the shard's own datum says so; the script keeps it unchanged).
      const at = receiptAt(d.policy, id, String(params.unit))!;
      check(locked.length === 1 && locked[0].output.assets[nodeUnit(d.policy, id, at.h)] === "1");
      const shard = constructorFields(locked[0].inline!);
      check(shard.length === 10 && uint(shard[1]) === BigInt(at.h));
      const split = shard[8] instanceof CborTag && shard[8].tag === 121n ? Number(uint(constructorFields(shard[8])[0])) : null;
      if (split === null) constructorFields(shard[8], 1);
      change = split === at.i ? ticket - TREE.splitCost : ticket;
      break;
    }
    case "close":
      // Only the pot stays locked. Each closed shard's deposit leaves: to a
      // buyer who paid it through a split (listed above), the rest to this
      // wallet (node 1's is the creator's). The count closes nothing.
      check(locked.length === 1 && locked[0].output.assets[pot] === "1");
      change = node * BigInt(burnedNodes.length - others.length);
      break;
    case "reclaim":
      change = reserve + (draw!.phase === "claimed" ? 0n : seed);
      break;
  }
  check(income === change - fee, "The amount entering or leaving your wallet differs from this action.");
  return quote;
}
