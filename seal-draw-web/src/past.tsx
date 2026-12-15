// "Past releases": a read-only record of earlier SealDraw releases on the
// test network, from the bundled snapshot (src/history.ts). No wallet, no
// request, no action.
import { ArrowRight, History } from "lucide-react";
import { ada, DateText, Explorer, nameOf, Notice, Row, short } from "./common";
import { paidOut, type PastDraw, type PastHistory, type PastOutstanding, type PastRelease } from "./history";

const outcomes: Record<PastDraw["outcome"], [string, string]> = {
  claimed: ["Prize claimed", "claimable"],
  refunded: ["Refunded", "refund"],
  "closed-empty": ["Closed without entries", "closed"],
  open: ["Still open", "verifying"],
};
const actionNames: Record<string, string> = {
  cancel: "Cancel order",
  discard: "Discard verification",
  "verify-and-settle": "Verify and settle",
  refund: "Refund",
  close: "Close ticket list",
  reclaim: "Reclaim creator reserve",
  sweep: "Move proceeds to the prize",
  claim: "Claim prize",
  "burn-losing-receipt": "Remove losing ticket",
};

function Outstanding({ item }: { item: PastOutstanding }) {
  return (
    <li>
      <strong>{actionNames[item.action] ?? item.action}</strong>
      {item.receiptIndex != null && ` · ticket #${item.receiptIndex + 1}`} · {item.who}
      {item.lovelace && item.lovelace !== "0" && <> · {ada(item.lovelace)}</>}
      {item.from && (
        <>
          {" "}· from <DateText date={item.from} />
        </>
      )}
      {item.party && <> · {short(item.party)}</>}
    </li>
  );
}

export function PastDrawCard({ d }: { d: PastDraw }) {
  const [label, stage] = outcomes[d.outcome];
  return (
    <article className="panel" aria-labelledby={"past-" + d.id}>
      <div className="tools">
        <h3 id={"past-" + d.id}>{nameOf(d.id)}</h3>
        <span className={"stage " + stage}>
          <i />
          {label}
        </span>
      </div>
      <Row title="Created">
        <DateText date={d.createdAt} />
      </Row>
      <Row title="Ticket price">{ada(d.terms.priceLovelace)}</Row>
      <Row title="Sales closed">
        <DateText date={d.terms.closeAt} />
      </Row>
      <Row title="Tickets issued">
        {d.ticketsIssued} of {d.terms.maxTickets}
      </Row>
      {d.winnerIndex != null && <Row title="Winning ticket">#{d.winnerIndex + 1}</Row>}
      {d.claim && <Row title="Prize paid">{ada(d.claim.prizeLovelace)}</Row>}
      {d.refunds.length > 0 && <Row title="Total refunded">{ada(paidOut(d))}</Row>}
      {d.reclaimLovelace && <Row title="Creator reserve returned">{ada(d.reclaimLovelace)}</Row>}
      <Row title="Draw created">
        <Explorer hash={d.createTx} />
      </Row>
      {d.tickets.map((t) => (
        <Row key={t.fillTx} title={`Ticket #${t.index + 1} issued`}>
          <Explorer hash={t.fillTx} />
        </Row>
      ))}
      {d.verification.beginTxs.map((h) => (
        <Row key={h} title="Verification started">
          <Explorer hash={h} />
        </Row>
      ))}
      {d.settleTx && (
        <Row title="Result settled">
          <Explorer hash={d.settleTx} />
        </Row>
      )}
      {d.sweepTx && (
        <Row title="Proceeds moved to the prize">
          <Explorer hash={d.sweepTx} />
        </Row>
      )}
      {d.claim && (
        <Row title={`Prize claim, ticket #${d.claim.receiptIndex + 1}`}>
          <Explorer hash={d.claim.tx} />
        </Row>
      )}
      {d.refunds.map((r) => (
        <Row key={r.tx} title={`Refund ${ada(r.lovelace)}, ticket #${r.receiptIndex + 1}`}>
          <Explorer hash={r.tx} />
        </Row>
      ))}
      {d.cancelledOrders.map((c) => (
        <Row key={c.tx} title={`Order cancelled, ${ada(c.lovelace)} returned`}>
          <Explorer hash={c.tx} />
        </Row>
      ))}
      {d.verification.discardTxs.map((h) => (
        <Row key={h} title="Unfinished verification discarded">
          <Explorer hash={h} />
        </Row>
      ))}
      {d.losingBurns.map((b) => (
        <Row key={b.tx} title={`Losing ticket #${b.receiptIndex + 1} removed`}>
          <Explorer hash={b.tx} />
        </Row>
      ))}
      {d.closeTx && (
        <Row title="Ticket list closed">
          <Explorer hash={d.closeTx} />
        </Row>
      )}
      {d.reclaimTx && (
        <Row title="Creator reserve reclaimed">
          <Explorer hash={d.reclaimTx} />
        </Row>
      )}
      {d.outstanding.length > 0 && (
        <Notice>
          Still outstanding on chain:
          <ul>
            {d.outstanding.map((item, i) => (
              <Outstanding key={i} item={item} />
            ))}
          </ul>
        </Notice>
      )}
    </article>
  );
}

function ReleaseSection({ r }: { r: PastRelease }) {
  const titleId = "past-release-" + r.release;
  return (
    <section className="group" aria-labelledby={titleId}>
      <div className="group-label">
        <h2 id={titleId}>{r.name}</h2>
        <p className="when">
          {r.draws.length === 1 ? "1 draw" : `${r.draws.length} draws`} · policy {short(r.drawPolicy)}
        </p>
        <p className="muted">
          Release record {r.manifestDigest.slice(0, 16)}…
          <br />
          Set up in{" "}
          {r.setupTxs.map((s) => (
            <Explorer key={s.step} hash={s.txHash} />
          ))}
        </p>
      </div>
      <div className="stack">
        {r.draws.length === 0 ? (
          <p className="muted">No draws were created in this release.</p>
        ) : (
          r.draws.map((d) => <PastDrawCard key={d.id} d={d} />)
        )}
      </div>
    </section>
  );
}

export function PastReleases({ history }: { history: PastHistory }) {
  const open = history.releases.flatMap((r) => r.draws).filter((d) => d.outstanding.length > 0).length;
  return (
    <>
      <div className="page-title">
        <div>
          <h1>Past releases</h1>
          <p className="muted">
            Earlier SealDraw releases on the test network, read only. Each record links to the block explorer.
          </p>
        </div>
      </div>
      {open === 0 ? (
        <Notice>Every past draw is finished. Nothing is waiting for a claim, refund or reclaim.</Notice>
      ) : (
        <Notice>
          {open === 1 ? "1 past draw has" : `${open} past draws have`} outstanding steps. They are listed with each draw.
        </Notice>
      )}
      {history.releases.length === 0 ? (
        <div className="empty">
          <History />
          <h2>No past releases</h2>
        </div>
      ) : (
        history.releases.map((r) => <ReleaseSection key={r.id} r={r} />)
      )}
      <a className="link" href="#/draws">
        Current draws <ArrowRight />
      </a>
    </>
  );
}
