import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { pastHistory, showPastReleases, type PastDraw, type PastHistory } from "../src/history";
import { NETWORKS } from "../src/network";
import { PastReleases } from "../src/past";

const HASH = /^[0-9a-f]{64}$/;
const outcomes = ["claimed", "refunded", "closed-empty", "open"];
const draws = pastHistory.releases.flatMap((r) => r.draws);

/** Every transaction hash in the snapshot, found by field name, plus a count of the fields seen. */
function txHashes(value: unknown, out: string[] = [], key = ""): string[] {
  if (Array.isArray(value)) {
    for (const v of value) {
      if (/Txs$/.test(key) && typeof v === "string") out.push(v);
      else txHashes(v, out);
    }
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) txHashes(v, out, k);
  } else if (/^(tx|txHash)$|Tx$/.test(key) && value !== null) {
    out.push(value as string);
  }
  return out;
}

test("snapshot shape: two past releases with their draws", () => {
  assert.equal(pastHistory.schema, "seal-draw/history/v1");
  assert.equal(pastHistory.network, "preprod");
  assert.deepEqual(pastHistory.releases.map((r) => r.release), [1, 2]);
  for (const r of pastHistory.releases) {
    assert.match(r.manifestDigest, HASH);
    assert.match(r.drawPolicy, /^[0-9a-f]{56}$/);
    assert.match(r.drawAddress, /^addr_test1w[0-9a-z]+$/);
    assert.equal(r.setupTxs.length, 3);
    for (const d of r.draws) {
      assert.match(d.id, /^[0-9a-f]{48}$/);
      assert.equal(d.release, r.id);
      assert.equal(d.manifestDigest, r.manifestDigest);
      assert.equal(d.drawPolicy, r.drawPolicy);
      assert.equal(d.drawAddress, r.drawAddress);
      assert.ok(outcomes.includes(d.outcome), d.outcome);
      for (const k of ["priceLovelace", "seedLovelace", "potDepositLovelace", "nodeDepositLovelace", "maxTickets"] as const)
        assert.match(d.terms[k], /^[1-9][0-9]*$/);
      for (const k of ["closeAt", "sealEndAt", "refundFrom"] as const) assert.ok(!Number.isNaN(Date.parse(d.terms[k])));
      assert.equal(d.tickets.length, d.ticketsIssued);
      d.tickets.forEach((t, i) => assert.equal(t.index, i));
      assert.ok(Array.isArray(d.outstanding));
    }
  }
});

test("outcomes agree with their payouts", () => {
  const check = (d: PastDraw) => {
    if (d.outcome === "open") {
      assert.ok(d.outstanding.length > 0);
      return;
    }
    assert.deepEqual(d.outstanding, []);
    assert.ok(d.reclaimTx);
    if (d.outcome === "claimed") {
      assert.ok(d.claim && d.settleTx && d.sweepTx);
      assert.equal(d.claim.receiptIndex, d.winnerIndex);
      const prize = BigInt(d.terms.seedLovelace) + BigInt(d.ticketsIssued) * BigInt(d.terms.priceLovelace);
      assert.equal(d.claim.prizeLovelace, prize.toString());
      assert.equal(d.reclaimLovelace, d.terms.potDepositLovelace);
    } else {
      assert.equal(d.claim, null);
      assert.equal(d.winnerIndex, null);
      assert.ok(d.closeTx);
      assert.equal(d.refunds.length, d.ticketsIssued);
      for (const r of d.refunds) assert.equal(r.lovelace, d.terms.priceLovelace);
      assert.equal(d.outcome, d.ticketsIssued ? "refunded" : "closed-empty");
      assert.equal(d.reclaimLovelace, (BigInt(d.terms.potDepositLovelace) + BigInt(d.terms.seedLovelace)).toString());
    }
  };
  draws.forEach(check);
});

test("every transaction hash is 64 lowercase hex", () => {
  const hashes = txHashes(pastHistory);
  // Each release's three setup steps, plus each draw's create transaction at least.
  assert.ok(hashes.length >= 6 + draws.length, "found " + hashes.length);
  for (const h of hashes) assert.match(h, HASH);
  for (const d of draws) assert.ok(hashes.includes(d.createTx));
});

test("past releases show only in a test-network build", () => {
  assert.equal(showPastReleases(NETWORKS.preprod, true), true);
  assert.equal(showPastReleases(NETWORKS.mainnet, true), false);
  assert.equal(showPastReleases(NETWORKS.preprod, false), false);
});

const visible = (html: string) => html.replace(/<[^>]+>/g, " ");

test("the view renders every release, outcome and transaction, read only", () => {
  const html = renderToStaticMarkup(createElement(PastReleases, { history: pastHistory }));
  for (const r of pastHistory.releases) assert.ok(html.includes(r.name), r.name);
  for (const h of txHashes({ draws })) assert.ok(html.includes(`/transaction/${h}"`), "no link to " + h);
  for (const d of draws) {
    if (d.outcome === "claimed") assert.match(html, /Prize claimed/);
    if (d.outcome === "refunded") assert.match(html, /Refunded/);
  }
  assert.match(html, /No draws were created in this release\./);
  assert.match(html, /Every past draw is finished/);
  assert.doesNotMatch(visible(html), /preprod/i);
  assert.doesNotMatch(html, /<button|<form|<input/);
});

test("an open past draw lists what is outstanding", () => {
  const [first] = draws;
  assert.ok(first);
  const open: PastDraw = {
    ...first,
    outcome: "open",
    claim: null,
    refunds: [],
    closeTx: null,
    reclaimTx: null,
    reclaimLovelace: null,
    outstanding: [
      { action: "refund", who: "receipt holder", party: first.creator, from: first.terms.refundFrom,
        lovelace: first.terms.priceLovelace, receiptIndex: 0, utxo: { txHash: first.createTx, outputIndex: 1 } },
    ],
  };
  const history: PastHistory = { ...pastHistory, releases: [{ ...pastHistory.releases[0], draws: [open] }] };
  const html = renderToStaticMarkup(createElement(PastReleases, { history }));
  assert.match(html, /Still open/);
  assert.match(html, /1 past draw has outstanding steps/);
  assert.match(html, /Refund<\/strong> · ticket #1 · receipt holder · 5 tADA/);
});
