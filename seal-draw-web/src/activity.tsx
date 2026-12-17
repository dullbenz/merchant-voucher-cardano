import { useEffect, useState } from "react";
import { ArrowRight, ChevronRight, ExternalLink, History, RefreshCw, ShieldCheck } from "lucide-react";
import { active, confirmed, drawTiming, label, type Preset } from "./contract";
import {
  ada,
  Busy,
  Copy,
  Dialog,
  Explorer,
  laceSite,
  nameOf,
  Notice,
  Panel,
  Row,
  short,
  time,
} from "./common";
import { actionNames, type Review } from "./intent";
import { NETWORK, slotTime } from "./network";
import type { Actions } from "./draws";

export function Activity({ a, hash, refresh }: { a: Actions; hash?: string; refresh: () => void }) {
  const entries = hash ? a.activity.filter((tx) => tx.txHash === hash) : a.activity;
  return (
    <>
      <div className="page-title">
        <div>
          <h1>Activity</h1>
          <p className="muted">Transactions tracked in this browser. <a href="#/tickets">My tickets</a> also shows confirmed wallet history.</p>
        </div>
        <button className="secondary" onClick={refresh}>
          <RefreshCw /> Check status
        </button>
      </div>
      {hash && (
        <a href="#/activity" className="crumb">
          Activity <ChevronRight /> {short(hash)}
        </a>
      )}
      {!a.wallet ? (
        <button className="primary" onClick={a.connect}>
          Connect Lace
        </button>
      ) : !entries.length ? (
        <section className="empty">
          <History />
          <h2>{hash ? "Transaction unavailable" : "No activity yet"}</h2>
          <p>Activity shows transactions for the connected Lace account.</p>
          <a className="link" href="#/draws">
            Explore draws <ArrowRight />
          </a>
        </section>
      ) : (
        <div className="stack activity">
          {entries.map((tx) => (
            <section className="panel" key={tx.txHash}>
              <div className="tools">
                <h2>{actionNames[tx.action]}</h2>
                <span role="status" className={"stage " + (confirmed(tx) ? "sale" : "")}>
                  <i />
                  {label(tx)}
                </span>
              </div>
              <a className="link" href={"#/draws/" + tx.drawId}>
                {nameOf(tx.drawId)} <ArrowRight />
              </a>
              {tx.status === "unknown" && (
                <Notice>
                  We lost contact during submission. We’re checking the original transaction. A fresh
                  signature stays locked until its outcome is known.
                </Notice>
              )}
              {tx.status === "rolledBack" && (
                <Notice>The chain changed. We’re checking this hash again before showing a result.</Notice>
              )}
              {tx.validContract === false && (
                <Notice error>Check Lace for any collateral spent by this failed transaction.</Notice>
              )}
              {confirmed(tx) && tx.action === "order" && (
                <p>
                  The order is confirmed. The ticket is issued when the order fills.{" "}
                  <a className="link" href="#/tickets">
                    Check My tickets <ArrowRight />
                  </a>
                </p>
              )}
              {!active(tx) && tx.recovery === "rebuild" && (
                <p>Reconciliation is complete. Return to the draw to review a fresh transaction.</p>
              )}
              {tx.inclusion && (
                <Row title="Included at slot">
                  {tx.inclusion.slot} · depth {tx.inclusion.depth}
                </Row>
              )}
              <Row title="Transaction">
                <Explorer hash={tx.txHash} />
              </Row>
              <Row title="Valid until">
                {time(new Date(slotTime(BigInt(tx.validUntil))).toISOString(), true)}
              </Row>
              <Row title="Last checked">{time(tx.lastCheckedAt, true)}</Row>
              <div className="tools">
                <Copy value={tx.txHash} label="Copy hash" />
                {!hash && (
                  <a href={"#/activity/" + tx.txHash} className="link">
                    Details <ChevronRight />
                  </a>
                )}
              </div>
            </section>
          ))}
        </div>
      )}
    </>
  );
}
export function Signing({
  review,
  busy,
  error,
  close,
  sign,
  preset,
}: {
  preset?: Preset;
  review: Review;
  busy: boolean;
  error: string;
  close: () => void;
  sign: () => void;
}) {
  const { quote: q, request } = review;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const expires = Date.parse(q.expiresAt);
  const late = expires - now <= 5000;
  const amount = BigInt(q.walletNet) + BigInt(q.feeLovelace);
  const createClose = Number(request.params.closeMs);
  const terms = request.draw?.terms;
  return (
    <Dialog title={actionNames[q.action]} onClose={close} locked={busy}>
      <div className="review-head">
        <ShieldCheck /> Cardano{NETWORK.badge ? " · " + NETWORK.badge : ""} · {nameOf(q.expectedEffects.drawId)}
      </div>
      {q.action === "order" && terms && (
        <p>
          This locks {ada(terms.price)} for the ticket and {ada(terms.receiptAda)} that stays with your ticket token.
          Your ticket is issued when the order fills. An automatic fill needs no further approval.
        </p>
      )}
      {q.action === "fill" && (
        <p>
          The receipt goes to <code>{request.holderHex}</code>. You pay the fee.
        </p>
      )}
      {q.action === "contribute" && (
        <p>This optional contribution adds one value to the draw record if included before the seal window ends.</p>
      )}
      {q.action === "cancel" && (
        <p>Cancel this unfilled order and return its funds to your wallet before fees.</p>
      )}
      {q.action === "close" && <p>Close the refunded draw and return the node deposit to its creator.</p>}
      {q.action === "reclaim" && (
        <p>Return the remaining draw deposit and any unspent seed to the creator.</p>
      )}
      {request.params.unit && (
        <>
          <p>
            {q.action === "claim"
              ? "Claim the prize and burn the winning receipt."
              : q.action === "refund"
                ? "Return the ticket price and burn its receipt."
                : `Permanently burn this losing receipt. Its attached ${NETWORK.unit} stays in your wallet before fees.`}
          </p>
          <strong>Receipt to burn</strong>
          <code>{request.params.unit}</code>
        </>
      )}
      {q.action === "create" && preset && Number.isSafeInteger(createClose) && (
        <>
          <Row title="Ticket price">{ada(String(request.params.priceLovelace))}</Row>
          <Row title="Ticket cap">{request.params.maxIssued ? Number(request.params.maxIssued).toLocaleString("en-US") : "No cap"}</Row>
          <Row title="Sales close">{time(new Date(createClose).toISOString(), true)}</Row>
          {(() => {
            // Derived as the contract does, from the sale measured from this transaction's first valid slot.
            const t = drawTiming(preset, slotTime(BigInt(q.validFrom)), createClose);
            return (
              <>
                {t.sealEnd > createClose && <Row title="Seal window ends">{time(new Date(t.sealEnd).toISOString(), true)}</Row>}
                <Row title="Refunds open if no winner">{time(new Date(t.refundAt).toISOString(), true)}</Row>
              </>
            );
          })()}
        </>
      )}
      <Row title={amount > 0n ? "Wallet credit before fee" : amount === 0n ? "Principal" : "Amount locked"}>
        {ada(String(amount < 0n ? -amount : amount))}
      </Row>
      <Row title="Network fee">{ada(q.feeLovelace)}</Row>
      <Row title="Wallet change">{ada(q.walletNet)}</Row>
      {q.action !== "order" && <Row title="Collateral at risk">{ada(q.totalCollateral)}</Row>}
      <Row title="Expires">{time(q.expiresAt, true)}</Row>
      <details>
        <summary>Transaction details</summary>
        <p>
          Valid from slot {q.validFrom} until {q.validUntil} exclusive
        </p>
        <strong>Body hash</strong>
        <code>{q.bodyHash}</code>
        {request.params.nonceHex32 && (
          <>
            <strong>Contribution</strong>
            <code>{request.params.nonceHex32}</code>
          </>
        )}
        <strong>Inputs</strong>
        {q.inputs.map((r) => (
          <code key={r}>{r}</code>
        ))}
        <strong>Outputs</strong>
        {q.outputs.map((o, i) => (
          <div className="output" key={i}>
            <code>{o.addressHex}</code>
            <span>{ada(o.lovelace)}</span>
            {Object.entries(o.assets).map(([k, v]) => (
              <code key={k}>
                {v} × {k}
              </code>
            ))}
            {o.datumHash && <code>Datum {o.datumHash}</code>}
          </div>
        ))}
        {q.collateralReturn && (
          <>
            <strong>Collateral return</strong>
            <code>{q.collateralReturn.addressHex}</code>
            {ada(q.collateralReturn.lovelace)}
          </>
        )}
        {q.requiredSigners.length > 0 && (
          <>
            <strong>Required signers</strong>
            {q.requiredSigners.map((k) => (
              <code key={k}>{k}</code>
            ))}
          </>
        )}
        <strong>Deployment digest</strong>
        <code>{q.manifestDigest}</code>
      </details>
      {busy ? (
        <Busy>Checking your wallet and waiting for Lace…</Busy>
      ) : error || late ? (
        <>
          <Notice error>{error || "This quote is expiring. Go back and review a fresh quote."}</Notice>
          <button className="secondary" onClick={close}>
            Go back
          </button>
        </>
      ) : (
        <div className="buttons">
          <button className="secondary" onClick={close}>
            Back
          </button>
          <button className="primary" onClick={sign}>
            Sign in Lace <ArrowRight />
          </button>
        </div>
      )}
    </Dialog>
  );
}
export function Help({ a }: { a: Actions }) {
  return (
    <>
      <h1>Help</h1>
      <div className="columns">
        <div className="stack">
          <Panel title="Using Lace">
            <p>
              {NETWORK.laceSteps} Approve a connection in Lace to verify your {NETWORK.unit} and see your
              tickets. Only Lace handles your recovery phrase and signing keys.
            </p>
            <a className="link" href="#/wallet">
              Wallet setup <ArrowRight />
            </a>
          </Panel>
          <Panel title="Orders and receipts">
            <p>
              An order reserves funds. When automatic fills are online, SealDraw checks for confirmed orders
              and fills them one at a time. You can fill your own order before sales close for an extra
              network fee. You can cancel an unfilled order even after the sale ends.
            </p>
            <p>
              The holder of the receipt can claim a winning prize or refund after timeout. Keep the receipt.
              With a transferred receipt, the rights move to its new holder.
            </p>
          </Panel>
          <Panel title="Waiting for a result">
            <p>
              A sale longer than {Math.round((a.ctx?.deployment?.preset.sealSeconds ?? 600) / 60)} minutes is
              followed by a seal window of that length. Ticket holders and anyone else can contribute during
              that time. Contributions are optional. After the seal window, proof checks determine the winning
              position. Once the prize reaches the pot, the winning receipt holder signs the claim in Lace.
            </p>
            <p>
              Contributions can be withheld. Timing and unpredictability depend on who contributes and what
              hardware they use.
            </p>
            <p>
              If no winner is settled within {Math.round((a.ctx?.deployment?.preset.refundSeconds ?? 604800) / 86400)}{" "}
              days after the seal window, recover the ticket price from My tickets. If a submission is
              uncertain, track its original hash in Activity.
            </p>
          </Panel>
        </div>
        <div className="stack">
          <Panel title="Official links">
            {[
              [laceSite, "Lace wallet"],
              ...(NETWORK.faucet ? [[NETWORK.faucet, "Test funds faucet"]] : []),
            ].map(([url, text]) => (
              <a className="link external" key={url} href={url} target="_blank" rel="noreferrer">
                {text}
                <ExternalLink />
              </a>
            ))}
          </Panel>
          <Panel title="How long does the proof take?">
            <p>
              <strong>Measured on a Mac.</strong> The Chia reference software completed 120 million squarings
              in 9 min 58.38 s. Its proof verified. The sustained rate of 200,541 squarings per second was
              within 1% of each short test.
            </p>
            <details>
              <summary>How we size the delay</summary>
              <p>
                We assume an attacker at twice the fastest known hardware: 2.6 million squarings per second.
                Each draw’s delay is its sale length, up to the seal window, at that speed. A draw with the
                full window uses 1.56 billion squarings, which that attacker needs the whole window to finish.
              </p>
              <p>
                This assumes a fresh, independent contribution first becomes visible at or after seal opening
                and makes it into the sealed draw. Contributions are optional. Each draw’s page shows its
                iterations and deadlines.
              </p>
              <a
                className="link external"
                href="https://github.com/dullbenz/merchant-voucher-cardano/blob/main/docs/vdf-timing.md"
                target="_blank"
                rel="noreferrer"
              >
                Verify the benchmark <ExternalLink />
              </a>
            </details>
          </Panel>
          <Panel title="Deployment">
            {a.ctx?.deployment ? (
              <>
                <p>{a.trusted ? "Deployment digest verified." : "Waiting for release verification."}</p>
                <strong>Policy ID</strong>
                <code>{a.ctx.deployment.policy}</code>
                <strong>Manifest digest</strong>
                <code>{a.ctx.deployment.manifestDigest}</code>
              </>
            ) : (
              <p>Deployment details are currently unavailable.</p>
            )}
          </Panel>
        </div>
      </div>
    </>
  );
}
