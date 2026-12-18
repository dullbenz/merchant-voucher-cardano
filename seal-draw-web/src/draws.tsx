import { drawTiming, MAX_TICKETS, TREE, walletEventNames, type WalletHistory } from "./contract";
import { time } from "./common";
import { useEffect, useState } from "react";
import type { ArchivedResult } from "./api";
import { pendingOrders } from "./live";
import {
  ArrowRight,
  ArrowUpRight,
  CalendarClock,
  Check,
  ChevronRight,
  Clock3,
  Landmark,
  Plus,
  RefreshCw,
  ShieldCheck,
  Ticket,
  WalletCards,
} from "lucide-react";
import {
  active,
  allow,
  capInput,
  createBounds,
  creatorLock,
  orderLock,
  priceInput,
  type Action,
  type Context,
  type Draw,
  type Order,
  type Positions,
  type Receipt,
  type Tx,
} from "./contract";
import { actionNames, type CreateChoice } from "./intent";
import { explorerTx, NETWORK } from "./network";
import { ready, type Connected } from "./lace";
import { ada, Busy, Copy, DateText, Explorer, nameOf, Notice, Panel, Row, Stage } from "./common";
import { SetupIntro, FundingLink } from "./wallet";

/** A draw created without a cap stores the contract maximum as its cap. */
const uncapped = (d: Draw) => d.terms.capacity >= MAX_TICKETS;

export type Actions = {
  ctx: Context | null;
  wallet: Connected | null;
  positions: Positions | null;
  activity: Tx[];
  trusted: boolean;
  /** The current release, when it matches this build's pin; only it is ever offered for signing. */
  pinnedIds: string[];
  busy: boolean;
  walletPending?: boolean;
  connect: () => void;
  act: (action: Action, draw?: Draw, item?: Order | Receipt, opts?: CreateChoice) => void;
};
/** The release an action runs against: the draw's or position's own, else the current one. */
function releaseIdOf(draw?: Draw, item?: Order | Receipt) {
  return draw?.deploymentId ?? item?.deploymentId;
}
/** Whether new draws can be created now: the service's write mode and the live Settings. */
function createState(a: Actions) {
  const dep = a.ctx?.deployment;
  const allowed = !!a.ctx && allow(a.ctx, "create");
  return { dep, allowed };
}
function ActionButton({
  actions: a,
  action,
  draw,
  item,
  title,
  opts,
}: {
  actions: Actions;
  action: Action;
  draw?: Draw;
  item?: Order | Receipt;
  title?: string;
  /** A new draw's choice, read when the button is pressed so the close time is current. */
  opts?: () => CreateChoice | null;
}) {
  if (!ready(a.wallet))
    return (
      <button className="primary" onClick={a.connect} disabled={a.walletPending}>
        <WalletCards />
        {a.walletPending ? "Checking Lace…" : a.wallet ? "Check wallet" : "Connect Lace"}
      </button>
    );
  if (a.activity.some(active))
    return (
      <a className="secondary" href="#/activity">
        Check previous transaction <ArrowRight />
      </a>
    );
  const release = releaseIdOf(draw, item) ?? a.ctx?.deployment?.id;
  if (
    !a.ctx?.deployment ||
    !release ||
    release !== a.ctx.deployment.id ||
    !a.pinnedIds.includes(release) ||
    !allow(a.ctx, action) ||
    !a.trusted
  )
    return <p className="muted">Signing is unavailable for this action.</p>;
  const funds = BigInt(a.wallet.binding.verifiedAvailable);
  const minimum =
    action === "order" && draw ? orderLock(draw.terms) : action === "create" ? creatorLock(a.ctx.deployment.preset) : 0n;
  if (funds <= minimum)
    return (
      <a className="secondary" href="#/wallet">
        Add {NETWORK.unit} for this action <ArrowRight />
      </a>
    );
  return (
    <button
      className={action === "cancel" ? "secondary" : "primary"}
      disabled={a.busy}
      onClick={() => {
        if (!opts) return a.act(action, draw, item);
        const choice = opts();
        if (choice) a.act(action, draw, item, choice);
      }}
    >
      {title ?? actionNames[action]} <ArrowRight />
    </button>
  );
}
function deadline(d: Draw) {
  switch (d.phase) {
    case "sale":
      return (
        <>
          <Clock3 /> Closes <DateText date={d.closeTime} />
        </>
      );
    case "seal":
      return (
        <>
          <Clock3 /> Seal ends <DateText date={d.sealEndTime} />
        </>
      );
    case "verifying":
      return (
        <>
          <Clock3 /> Deadline <DateText date={d.refundTime} />
        </>
      );
    case "refund":
      return (
        <>
          <Ticket /> Ticket holders can refund
        </>
      );
    case "settled":
      return (
        <>
          <Clock3 /> Waiting for proceeds
        </>
      );
    default:
      return d.winner != null ? (
        <>
          <Ticket /> Winning ticket #{d.winner + 1}
        </>
      ) : (
        <>Draw complete</>
      );
  }
}
function ArchivedResultCard({ result }: { result: ArchivedResult }) {
  const label = result.outcome === "claimed" ? "Prize claimed" : result.outcome === "refunded" ? "Refunded" : "Closed without entries";
  return (
    <article className="card">
      <div className="card-top"><span>{label}</span></div>
      <h2>{nameOf(result.id)}</h2>
      <div className="card-body">
        <div><span>Tickets issued</span><strong>{result.issued}</strong></div>
        <div><span>{result.outcome === "refunded" ? "Total refunded" : "Prize paid"}</span><strong>{ada(result.amountLovelace)}</strong></div>
      </div>
      {result.winner != null && <div className="issued">Winning ticket #{result.winner + 1}</div>}
      <div className="issued"><DateText date={result.confirmedAt} /></div>
      <div className="card-tail">
        {result.resultTxHash !== result.reclaimedTxHash && (
          <a className="link" href={explorerTx(result.resultTxHash)} target="_blank" rel="noreferrer">
            {result.outcome === "claimed" ? "Claim transaction" : "Final outcome transaction"} <ArrowUpRight />
          </a>
        )}
        <a className="link" href={explorerTx(result.reclaimedTxHash)} target="_blank" rel="noreferrer">
          Reclaim transaction <ArrowUpRight />
        </a>
      </div>
    </article>
  );
}
export function Draws({
  draws,
  archived,
  archiveOffline,
  hasDrawView,
  hasArchiveView,
  actions,
  offline,
  refresh,
  loading,
}: {
  draws: Draw[];
  archived: ArchivedResult[];
  archiveOffline: string;
  hasDrawView: boolean;
  hasArchiveView: boolean;
  actions: Actions;
  offline: string;
  refresh: () => void;
  loading: boolean;
}) {
  const [filter, setFilter] = useState("All draws");
  const classes: Record<string, Draw["phase"][]> = {
    "All draws": [],
    Open: ["sale"],
    "In progress": ["seal", "verifying", "settled"],
    Results: ["claimable", "claimed", "refund", "closed"],
  };
  const { dep, allowed: createOpen } = createState(actions);
  const canCreate = actions.trusted && !!dep && actions.pinnedIds.includes(dep.id) && createOpen;
  const all = filter === "All draws";
  const results = filter === "Results";
  const archivedIds = new Set(archived.map((d) => d.id));
  const shown = draws.filter((d) => !archivedIds.has(d.id) && (filter === "All draws" || classes[filter].includes(d.phase)));
  const visibleArchive = results ? archived : [];
  const hasRows = shown.length > 0 || visibleArchive.length > 0;
  const feedError = results ? archiveOffline || offline : offline;
  const initialLoad =
    loading && !hasRows && (results ? !hasArchiveView && !archiveOffline : !hasDrawView && !offline);
  const renderCard = (d: Draw) => (
            <a key={d.id} className={"card " + d.phase} href={"#/draws/" + d.id}>
              <div className="card-top">
                <Stage draw={d} />
                <ArrowUpRight />
              </div>
              <h2>{nameOf(d.id)}</h2>
              <div className="card-body">
                <div>
                  <span>Ticket price</span>
                  <strong>{ada(d.terms.price)}</strong>
                </div>
                <div>
                  <span>
                    {["sale", "seal", "verifying"].includes(d.phase)
                      ? "Current prize"
                      : d.phase === "refund"
                        ? "Refund per ticket"
                        : "Prize"}
                  </span>
                  <strong>{ada(d.phase === "refund" ? d.terms.price : d.prizeLovelace)}</strong>
                </div>
              </div>
              <div className="seats" aria-hidden="true">
                {Array.from({ length: Math.min(d.terms.capacity, 8) }, (_, i) => (
                  <i key={i} className={i < d.issued ? "taken" : ""} />
                ))}
              </div>
              <div className="issued">
                {uncapped(d) ? `${d.issued} ${d.issued === 1 ? "ticket" : "tickets"} issued · no cap` : `${d.issued} of ${d.terms.capacity} tickets issued`}
                {d.splits > 0 && ` · ${2 * d.splits + 1} shards`}
                {d.phase === "sale" && pendingOrders(d) > 0 && (
                  <> · {pendingOrders(d)} pending {pendingOrders(d) === 1 ? "order" : "orders"}</>
                )}
              </div>
              <div className="card-tail">{deadline(d)}</div>
            </a>
  );
  // Present the public feeds together on first load; wallet restoration is separate.
  const opening = loading && ((!actions.ctx && !offline) || (!!dep &&
    ((!hasDrawView && !offline) || (!hasArchiveView && !archiveOffline))));
  if (opening) {
    return (
      <>
        <div className="page-title"><h1>Draws</h1></div>
        <div className="empty"><Busy>Loading draws…</Busy></div>
      </>
    );
  }
  const allSections = [
    { key: "Open", empty: "No open draws." },
    { key: "In progress", empty: "No draws in progress." },
    { key: "Results", empty: "No confirmed results" },
  ];
  return (
    <>
      <div className="page-title">
        <div className="draw-heading">
          <h1>Draws</h1>
        </div>
        {canCreate && (
          <a className="primary" href="#/create">
            <Plus /> Create draw
          </a>
        )}
      </div>
      {!actions.wallet && !actions.walletPending && (
        <SetupIntro
          onConnect={actions.connect}
          canOrder={!!(actions.trusted && actions.ctx && allow(actions.ctx, "order"))}
        />
      )}
      {actions.wallet && !ready(actions.wallet) && (
        <Notice>
          Wallet verification pending. <a href="#/wallet">Check funding and network</a>
        </Notice>
      )}
      <div className="tools">
        <div className="filters" role="group" aria-label="Filter draws">
          {Object.keys(classes).map((text) => (
            <button key={text} aria-pressed={filter === text} onClick={() => setFilter(text)}>
              {text}
            </button>
          ))}
        </div>
        <button className="icon" aria-label="Refresh draws" title="Refresh draws" onClick={refresh}>
          <RefreshCw />
        </button>
      </div>
      {!all && loading && !initialLoad && <p className="muted" role="status">Refreshing {results ? "results" : "draws"}…</p>}
      {!all && feedError && hasRows && <Notice>Showing the last available {results ? "results" : "draws"}. {feedError}</Notice>}
      {all && actions.ctx?.deployment ? (
        <div className="draw-sections">
          {allSections.map(({ key, empty }, index) => {
            const isResults = key === "Results";
            const rows = shown.filter((d) => classes[key].includes(d.phase));
            const past = isResults ? archived : [];
            const issue = isResults ? archiveOffline : offline;
            const hasItems = rows.length > 0 || past.length > 0;
            return (
              <section key={key} aria-labelledby={`draw-section-${index}`}>
                <h2 id={`draw-section-${index}`}>{key}</h2>
                {hasItems && (
                  <div className="draw-grid">
                    {rows.map(renderCard)}
                    {past.map((result) => <ArchivedResultCard key={result.id} result={result} />)}
                  </div>
                )}
                {issue ? <p className="muted" role="status">{issue}</p>
                  : !hasItems ? <p className="muted">{empty}</p> : null}
              </section>
            );
          })}
        </div>
      ) : initialLoad ? (
        <div className="empty">
          <Busy>{results ? "Reading confirmed results…" : "Reading draws…"}</Busy>
        </div>
      ) : feedError && !hasRows ? (
        <div className="empty">
          <CalendarClock />
          <h2>{results ? "Results unavailable" : "Draws unavailable"}</h2>
          <p>{feedError}</p>
          <button className="secondary" onClick={refresh}>
            Check again
          </button>
        </div>
      ) : !actions.ctx?.deployment ? (
        <div className="empty">
          <CalendarClock />
          <h2>Draws aren’t open yet</h2>
          <p>You can check your wallet now. Creating draws and buying tickets are paused.</p>
          <a className="link" href="#/wallet">
            Wallet setup <ArrowRight />
          </a>
        </div>
      ) : !hasRows ? (
        <div className="empty">
          <Ticket />
          <h2>{results ? "No confirmed results" : filter === "All draws" ? "No active draws" : "No matching draws"}</h2>
          {results && <p>No completed draws were found for this deployment.</p>}
          {filter === "All draws" ? (
            <a href="#/create" className="link">
              Create a draw <ArrowRight />
            </a>
          ) : (
            <button className="link" onClick={() => setFilter("All draws")}>
              View all draws
            </button>
          )}
        </div>
      ) : (
        <div className="draw-grid">
          {visibleArchive.map((result) => <ArchivedResultCard key={result.id} result={result} />)}
          {shown.map(renderCard)}
        </div>
      )}
    </>
  );
}
const HOUR = 3600;
/** A wait in days when whole, else hours and minutes. */
const waitText = (s: number) => (s % (24 * HOUR) === 0 ? `${s / (24 * HOUR)} ${s === 24 * HOUR ? "day" : "days"}` : lengthText(s));
const salePresets: [string, number][] = [
  ["1 hour", HOUR],
  ["6 hours", 6 * HOUR],
  ["24 hours", 24 * HOUR],
  ["3 days", 72 * HOUR],
  ["7 days", 168 * HOUR],
];
/** Time to review and sign before the sale starts counting down; the service quote must land before it. */
const SIGN_LEAD_SECONDS = 240;
/**
 * The close time for a sale of `seconds` starting now: whole seconds, with
 * room to sign, and never past the longest sale allowed from now.
 */
export function closeFor(nowMs: number, seconds: number, maxSaleSeconds: number) {
  const now = Math.ceil(nowMs / 1000);
  return (now + Math.min(seconds + SIGN_LEAD_SECONDS, maxSaleSeconds - 60)) * 1000;
}
/** A custom sale length typed in hours and minutes, as seconds, or null. */
function customLength(hours: string, minutes: string) {
  const h = hours.trim() === "" ? 0 : Number(hours);
  const m = minutes.trim() === "" ? 0 : Number(minutes);
  if (![h, m].every((n) => Number.isInteger(n) && n >= 0) || m > 59) return null;
  return h * HOUR + m * 60;
}
const lengthText = (s: number) =>
  s % 86400 === 0
    ? `${s / 86400} ${s === 86400 ? "day" : "days"}`
    : s % HOUR === 0
      ? `${s / HOUR} ${s === HOUR ? "hour" : "hours"}`
      : s >= HOUR
        ? `${Math.floor(s / HOUR)} h ${Math.round((s % HOUR) / 60)} min`
        : `${Math.round(s / 60)} minutes`;
const adaText = (lovelace: bigint) => ada(String(lovelace));
export function Create({ actions: a }: { actions: Actions }) {
  const { dep: d, allowed } = createState(a);
  const [price, setPrice] = useState("10");
  const [length, setLength] = useState<number | "custom">(24 * HOUR);
  const [hours, setHours] = useState("");
  const [minutes, setMinutes] = useState("");
  const [cap, setCap] = useState("");
  // Re-render each 15 s so the shown deadlines follow the clock.
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(timer);
  }, []);
  if (!d)
    return (
      <>
        <a className="crumb" href="#/draws">
          Draws <ChevronRight /> Create
        </a>
        <h1>Create a draw</h1>
        <Notice>New draws aren’t available right now.</Notice>
      </>
    );
  const b = createBounds(d);
  const p = d.preset;
  const capped = capInput(cap);
  const lovelace = priceInput(price);
  const priceOk = lovelace !== null && BigInt(lovelace) >= b.minPrice && BigInt(lovelace) <= b.maxPrice;
  const seconds = length === "custom" ? customLength(hours, minutes) : length;
  const lengthOk = seconds !== null && seconds >= b.minSaleSeconds && seconds <= b.maxSaleSeconds;
  const close = lengthOk ? closeFor(now, seconds, b.maxSaleSeconds) : null;
  // As the contract derives them, from a sale that starts when you sign.
  const timing = close === null ? null : drawTiming(p, Math.ceil(now / 1000) * 1000, close);
  const sealEnd = timing?.sealEnd ?? null;
  const refundAt = timing?.refundAt ?? null;
  const sealed = close !== null && sealEnd !== null && sealEnd > close;
  const iso = (ms: number) => new Date(ms).toISOString();
  const valid = priceOk && lengthOk && capped.ok;
  const choice = (): CreateChoice | null => {
    if (!valid || lovelace === null || seconds === null) return null;
    const c: CreateChoice = { priceLovelace: lovelace, closeMs: String(closeFor(Date.now(), seconds, b.maxSaleSeconds)) };
    if (capped.maxIssued) c.maxIssued = capped.maxIssued;
    return c;
  };
  const sealMinutes = Math.round(p.sealSeconds / 60);
  const refundText = waitText(p.refundSeconds);
  const perTicket = lovelace === null ? null : BigInt(lovelace) + BigInt(p.receiptAda);
  return (
    <>
      <a className="crumb" href="#/draws">
        Draws <ChevronRight /> Create
      </a>
      <h1>Create a draw</h1>
      <div className="columns">
        <div className="stack">
          <section className="panel create-form">
            <h2>Draw settings</h2>
            <p>Set the ticket price and how long sales run. Ticket sales start after you open the draw.</p>
            <label className="field">
              <span className="field-label">Ticket price</span>
              <input
                inputMode="decimal"
                autoComplete="off"
                value={price}
                aria-invalid={!priceOk}
                aria-describedby="price-hint"
                onChange={(e) => setPrice(e.target.value)}
              />
              <small id="price-hint">
                In {NETWORK.unit}, from {adaText(b.minPrice)} to {adaText(b.maxPrice)}.
              </small>
            </label>
            <fieldset className="field">
              <legend className="field-label">Sale length</legend>
              <div className="filters" role="group" aria-label="Sale length">
                {salePresets
                  .filter(([, s]) => s >= b.minSaleSeconds && s <= b.maxSaleSeconds)
                  .map(([label, s]) => (
                    <button key={s} type="button" aria-pressed={length === s} onClick={() => setLength(s)}>
                      {label}
                    </button>
                  ))}
                <button type="button" aria-pressed={length === "custom"} onClick={() => setLength("custom")}>
                  Custom
                </button>
              </div>
              {length === "custom" && (
                <div className="custom-length">
                  <label>
                    <input
                      inputMode="numeric"
                      autoComplete="off"
                      value={hours}
                      placeholder="0"
                      aria-label="Hours"
                      onChange={(e) => setHours(e.target.value)}
                    />{" "}
                    hours
                  </label>
                  <label>
                    <input
                      inputMode="numeric"
                      autoComplete="off"
                      value={minutes}
                      placeholder="0"
                      aria-label="Minutes"
                      onChange={(e) => setMinutes(e.target.value)}
                    />{" "}
                    minutes
                  </label>
                </div>
              )}
              <small>
                From {lengthText(b.minSaleSeconds)} to {lengthText(b.maxSaleSeconds)}.
              </small>
            </fieldset>
            <label className="field">
              <span className="field-label">
                Ticket cap <em>Optional</em>
              </span>
              <input
                inputMode="numeric"
                autoComplete="off"
                value={cap}
                placeholder="No cap"
                aria-invalid={!capped.ok}
                aria-describedby="cap-hint"
                onChange={(e) => setCap(e.target.value)}
              />
              <small id="cap-hint">
                Leave blank to sell as many tickets as buyers want. You can’t change the cap after the draw opens.
              </small>
            </label>
            {!priceOk && <Notice>Enter a ticket price from {adaText(b.minPrice)} to {adaText(b.maxPrice)}, with up to 6 decimals.</Notice>}
            {!lengthOk && <Notice>Choose a sale from {lengthText(b.minSaleSeconds)} to {lengthText(b.maxSaleSeconds)}.</Notice>}
            {!capped.ok && <Notice>Enter a whole number from 1 to 16.7 million, or leave the cap blank.</Notice>}
          </section>
          <Panel title="How the draw ends" icon={<CalendarClock />}>
            {close !== null && sealEnd !== null && refundAt !== null ? (
              <>
                <Row title="Sales close">
                  <DateText date={iso(close)} />
                </Row>
                {sealed && (
                  <Row title="Seal window ends">
                    <DateText date={iso(sealEnd)} />
                  </Row>
                )}
                <Row title="Refunds open if no winner">
                  <DateText date={iso(refundAt)} />
                </Row>
              </>
            ) : (
              <p className="muted">Choose a sale length to see the dates.</p>
            )}
            <p>
              Times are shown in your local time zone, assuming you sign now.{" "}
              {close !== null && !sealed
                ? "Sales this short need no seal window: the winner is picked right after sales close."
                : `Sales longer than ${sealMinutes} minutes are followed by a ${sealMinutes}-minute seal window. Anyone can add a contribution to the draw then. After that, the winner is picked.`}
            </p>
            <p>
              If no winner is picked within {refundText} after {sealed || close === null ? "the seal window ends" : "sales close"}, ticket holders can get their money back.
              If nobody bought a ticket, you can close the draw then and get your deposit back.
            </p>
          </Panel>
        </div>
        <div className="stack">
          <Panel title="What you lock" icon={<Landmark />}>
            <Row title="Prize seed">{ada(p.seed)}</Row>
            <Row title="Pot deposit">{ada(p.potReserve)}</Row>
            <Row title="Ticket list deposit">{ada(p.rootReserve)}</Row>
            <Row title="Total before fees">{adaText(creatorLock(p))}</Row>
            <p>
              The winner receives the seed with the ticket sales. You get the ticket list deposit back during cleanup, and the pot
              deposit after the prize is claimed or refunds are done.
            </p>
          </Panel>
          <Panel title="What each ticket costs" icon={<Ticket />}>
            <Row title="Ticket price">{lovelace === null ? "—" : ada(lovelace)}</Row>
            <Row title="ADA held with the ticket">{ada(p.receiptAda)}</Row>
            <Row title="Buyer pays before fees">{perTicket === null ? "—" : adaText(perTicket)}</Row>
            <p>
              The {ada(p.receiptAda)} stays with the ticket token in the buyer’s wallet. Only the ticket price goes to the prize.
              With no ticket cap, a busy sale can split into more shards so tickets fill in parallel. The ticket that splits a
              shard pays {adaText(BigInt(p.rootReserve) * 2n)} in deposits for two new shards, which go to the winner (or back to
              its buyer if the draw refunds), and {adaText(TREE.splitReward)} to the operator. The prize is lower by that 1 ADA.
            </p>
          </Panel>
          <Panel title="Open the draw">
            {!a.trusted ? (
              <Notice>This release is waiting for a verified deployment. Creating a draw is unavailable.</Notice>
            ) : !allowed ? (
              <Notice>New draws are paused.</Notice>
            ) : !valid ? (
              <p className="muted">Fix the settings above to continue.</p>
            ) : (
              <>
                <p>Review the dates, ticket price, network fee and collateral in Lace before signing.</p>
                <ActionButton actions={a} action="create" title="Review draw" opts={choice} />
              </>
            )}
          </Panel>
          <FundingLink />
        </div>
      </div>
    </>
  );
}
function OrderActions({ a, d, o }: { a: Actions; d: Draw; o: Order }) {
  const canFill = !!(a.trusted && a.ctx && releaseIdOf(d, o) === a.ctx.deployment?.id && allow(a.ctx, "fill") && o.actions.includes("fill"));
  return (
    <section className="panel">
      <h2>Awaiting fill</h2>
      {d.phase !== "sale" || d.issued >= d.terms.capacity ? (
        <p>The sale has ended. Cancel this unfilled order to recover its full amount before fees.</p>
      ) : a.ctx?.service.workerStatus === "online" ? (
        <p>
          Your order is on chain. SealDraw fills one order at a time. Your receipt will appear here once the
          fill is confirmed. You don’t need to sign again for an automatic fill.
        </p>
      ) : (
        <Notice>
          {a.ctx?.service.workerStatus === "paused"
            ? "Automatic fills are paused."
            : "We can’t confirm automatic fills right now."}{" "}
          {canFill
            ? "Check for a receipt before filling the order yourself."
            : "Your order is still waiting for a ticket."}
        </Notice>
      )}
      <Row title="Locked">{ada(String(orderLock(d.terms)))}</Row>
      <Explorer hash={o.ref.split("#")[0]} />
      {d.phase === "sale" && d.issued < d.terms.capacity && canFill && (
        <>
          <p>You can also pay the network fee to fill this order yourself.</p>
          <ActionButton actions={a} action="fill" draw={d} item={o} title="Fill with my wallet" />
        </>
      )}
      {o.actions.includes("cancel") && (
        <ActionButton actions={a} action="cancel" draw={d} item={o} title="Cancel unfilled order" />
      )}
    </section>
  );
}
/**
 * A receipt's name: its draw-wide number once the shards are merged; before
 * that, its number within its shard (shard 1's are already draw-wide).
 */
const ticketName = (item: Receipt) =>
  item.ticket !== undefined
    ? `Ticket #${item.ticket + 1}`
    : item.node === 1
      ? `Ticket #${item.index + 1}`
      : `Ticket ${item.index + 1} of shard ${item.node}`;
function ReceiptPanel({ a, d, item }: { a: Actions; d: Draw; item: Receipt }) {
  // After the claim the winning receipt is burned: any receipt still held lost.
  const lost = d.phase === "claimed" || (d.winner != null && item.ticket !== undefined && d.winner !== item.ticket);
  const eligible = item.actions.filter(
    (action) =>
      (action === "claim" && d.phase === "claimable" && d.winner === item.ticket) ||
      (action === "refund" && d.phase === "refund") ||
      (action === "burnLosing" && d.phase === "claimed"),
  );
  return (
    <section className="panel receipt">
      {lost ? (
        <span className="stage">Didn’t win</span>
      ) : (
        <Stage draw={d} />
      )}
      <h2>
        <Ticket /> {ticketName(item)}
      </h2>
      <p>Receipt held in Lace</p>
      <details>
        <summary>View receipt</summary>
        <code>{item.unit}</code>
        <Copy value={item.unit} label="Copy asset ID" />
      </details>
      {d.winner != null && (
        <p>
          {item.ticket === d.winner ? "This ticket won." : "The winning ticket is #" + (d.winner + 1) + "."}
        </p>
      )}
      {eligible.map((action) => (
        <ActionButton key={action} actions={a} draw={d} item={item} action={action} />
      ))}
      {eligible.includes("burnLosing") && (
        <p>Retiring the receipt burns the token. Its attached {NETWORK.unit} stays in your wallet before fees.</p>
      )}
    </section>
  );
}
function Purchase({ a, d }: { a: Actions; d: Draw }) {
  const canOrder =
    a.trusted &&
    a.ctx &&
    d.deploymentId === a.ctx.deployment?.id &&
    allow(a.ctx, "order") &&
    d.admissibleActions.includes("order") &&
    d.issued < d.terms.capacity;
  return (
    <Panel title="One ticket" icon={<Ticket />}>
      {!canOrder ? null : a.ctx?.service.workerStatus === "online" ? (
        <p>
          Approve an order in Lace. SealDraw then tries to fill it automatically before sales close. You can
          cancel while it’s unfilled.
        </p>
      ) : (
        <Notice>
          {a.ctx?.service.workerStatus === "paused"
            ? "Automatic fills are paused."
            : "Automatic fills are unconfirmed."}{" "}
          You can fill your own order for an extra network fee or cancel it before it fills.
        </Notice>
      )}
      <Row title="Ticket">{ada(d.terms.price)}</Row>
      <Row title="ADA held with the ticket">{ada(d.terms.receiptAda)}</Row>
      <Row title="Automatic fill fee">{ada("0")}</Row>
      <Row title="Before network fee">{ada(String(orderLock(d.terms)))}</Row>
      {d.issued >= d.terms.capacity ? (
        <Notice>All tickets have been issued.</Notice>
      ) : canOrder ? (
        <ActionButton actions={a} action="order" draw={d} title="Review order" />
      ) : (
        <Notice>Orders are unavailable at this point in the sale.</Notice>
      )}
      <p className="fine">The receipt carries the right to claim or refund. Keep it in your wallet.</p>
    </Panel>
  );
}
function Outcome({ d, a }: { d: Draw; a: Actions }) {
  const proof = d.verification;
  switch (d.phase) {
    case "sale":
      return <Purchase a={a} d={d} />;
    case "seal":
      return (
        <Panel title="Optional contribution" icon={<ShieldCheck />}>
          <p>
            Ticket holders and anyone else can add a fresh value to the draw before the seal window ends. This
            costs a network fee. The draw can finish with no contributions.
          </p>
          {d.historyAvailable !== false && <Row title="Included">{d.contributions.length}</Row>}
          <Row title="Cutoff">
            <DateText date={d.sealEndTime} />
          </Row>
          {d.admissibleActions.includes("contribute") ? (
            <ActionButton actions={a} action="contribute" draw={d} title="Review contribution" />
          ) : Date.parse(d.sealEndTime) > Date.now() ? (
            <p>Contributions open as soon as the chain confirms that sales have closed. Refresh in a moment.</p>
          ) : (
            <p>The seal window has ended.</p>
          )}
        </Panel>
      );
    case "verifying":
      return (
        <Panel title={d.issued ? "Verifying the result" : "No tickets issued"}>
          {d.issued ? (
            <>
              <p>{proof.stage}</p>
              {d.historyAvailable !== false && <Row title="Confirmed checkpoints">{proof.checkpoints}</Row>}
              {proof.lastHash && <Explorer hash={proof.lastHash} />}
              {a.ctx?.service.workerStatus === "online" ? (
                <p>
                  SealDraw checks for the next eligible step. Each transaction needs confirmation on chain.
                </p>
              ) : (
                <Notice>
                  {a.ctx?.service.workerStatus === "paused"
                    ? "Automatic verification is paused."
                    : "Automatic verification status is unavailable."}{" "}
                  Progress depends on confirmed checkpoints.
                </Notice>
              )}
            </>
          ) : (
            <p>There is no winner. Creator cleanup becomes available at the refund deadline.</p>
          )}
          <Row title="Deadline">
            <DateText date={d.refundTime} />
          </Row>
        </Panel>
      );
    case "refund":
      return (
        <Panel title="Refunds open">
          <p>
            Settlement timed out. Each ticket holder can recover {ada(d.terms.price)} per receipt. An unfilled
            order can still be canceled.
          </p>
        </Panel>
      );
    case "closed":
      return (
        <Panel title="Draw closed">
          <p>Cleanup is complete. Check Activity for your transactions.</p>
        </Panel>
      );
    default:
      return (
        <Panel
          title={
            d.phase === "claimed"
              ? "Prize claimed"
              : d.phase === "settled"
                ? "Prize being prepared"
                : "Ready to claim"
          }
        >
          {d.winner != null && <Row title="Winning ticket">#{d.winner + 1}</Row>}
          <p>
            {d.phase === "settled"
              ? "Settlement has selected the winner."
              : d.phase === "claimed"
                ? d.shards > 0
                  ? "The winner claimed the seed. The operator is moving the ticket sales from each shard to the winner."
                  : "The prize was paid to the holder of the winning receipt."
                : "Connect the wallet holding the winning receipt, then choose Claim prize and sign in Lace. The claim pays the seed at once; the ticket sales follow from each shard automatically. There’s no claim deadline."}
          </p>
        </Panel>
      );
  }
}
function personal(d: Draw, a: Actions) {
  const pos = a.positions;
  const creator = pos?.creatorDraws.find((c) => c.drawId === d.id);
  return (
    <>
      {pos?.orders
        .filter((o) => o.drawId === d.id)
        .map((o) => <OrderActions key={o.ref} a={a} d={d} o={o} />)}
      {pos?.receipts
        .filter((r) => r.drawId === d.id)
        .map((r) => <ReceiptPanel key={r.ref} item={r} a={a} d={d} />)}
      {creator && (
        <Panel title="Your draw">
          <p>Reserve recovery follows the confirmed state of the prize and ticket receipts.</p>
          {creator.actions
            .filter((v) => v === "close" || v === "reclaim")
            .map((action) => (
              <ActionButton key={action} draw={d} actions={a} action={action} />
            ))}
        </Panel>
      )}
    </>
  );
}
export function Detail({ d, a }: { d: Draw; a: Actions }) {
  // A draw whose sale was no longer than the seal window has none.
  const sealed = d.sealEnd !== d.closeSlot;
  const all = ["Sales", "Seal", "Verification", d.phase === "refund" ? "Refunds" : "Result"];
  const steps = sealed ? all : all.filter((s) => s !== "Seal");
  const at = d.phase === "sale" ? 0 : d.phase === "seal" ? 1 : d.phase === "verifying" ? 2 : 3;
  const current = sealed || at === 0 ? at : at - 1;
  const strangers = d.orders?.filter(
    (o) => o.actions.includes("fill") && !a.positions?.orders.some((m) => m.ref === o.ref),
  );
  return (
    <>
      <div className="tools">
        <a href="#/draws" className="crumb">
          Draws <ChevronRight /> {nameOf(d.id)}
        </a>
        <Copy value={location.href} label="Copy link" />
      </div>
      <div className="columns">
        <div className="summary">
          <Stage draw={d} />
          <h1>{nameOf(d.id)}</h1>
          <p className="when">{deadline(d)}</p>
          <div className="metrics">
            <div>
              <strong>{ada(d.terms.price)}</strong>Ticket price
            </div>
            <div>
              <strong>
                {d.issued} {!uncapped(d) && <small>of {d.terms.capacity}</small>}
              </strong>
              Tickets issued
            </div>
            {d.phase === "sale" && d.orders !== undefined && (
              <div>
                <strong>{pendingOrders(d)}</strong>
                Pending orders, not yet tickets
              </div>
            )}
            <div>
              <strong>{ada(d.prizeLovelace)}</strong>
              {d.phase === "sale" ? "Current prize" : "Prize at close"}
            </div>
          </div>
          <ol className="timeline">
            {steps.map((s, i) => (
              <li
                key={s}
                aria-current={current === i ? "step" : undefined}
                className={current >= i ? "done" : ""}
              >
                {i < current && <Check />}
                {s}
              </li>
            ))}
          </ol>
        </div>
        <aside className="stack action-area">
          {personal(d, a)}
          <Outcome a={a} d={d} />
          {!a.wallet && d.phase !== "sale" && d.phase !== "seal" && (
            <button className="primary" onClick={a.connect}>
              Connect Lace to check tickets
            </button>
          )}
        </aside>
        <div className="stack details">
          <Panel title="Draw timeline" icon={<CalendarClock />}>
            <Row title="Sales close">
              <DateText date={d.closeTime} />
            </Row>
            {sealed && (
              <Row title="Seal window ends">
                <DateText date={d.sealEndTime} />
              </Row>
            )}
            <Row title="Refund if unsettled">
              <DateText date={d.refundTime} />
            </Row>
            <p>
              The result uses a delay proof over the sealed draw record, with{" "}
              {d.terms.iterations.toLocaleString("en-US")} iterations.
            </p>
            <details>
              <summary>Chain details</summary>
              <p>Draw ID</p>
              <code>{d.id}</code>
              <p>Latest state</p>
              <Explorer hash={d.stateRef.split("#")[0]} />
              {d.historyAvailable !== false && <p>Contributions included · {d.contributions.length}</p>}
              {d.contributions.map((c) => (
                <div key={c.hash}>
                  <Explorer hash={c.hash} />
                  <p>
                    Valid from slot {c.lower} until {c.upper} exclusive. Included at slot {c.included}.
                  </p>
                </div>
              ))}
            </details>
          </Panel>
          {d.phase === "sale" && !!strangers?.length && (
            <Panel title="Help fill an order">
              <p>You pay the network fee. The ticket goes to the address on the order.</p>
              {strangers.map((o) => (
                <div key={o.ref}>
                  <Explorer hash={o.ref.split("#")[0]} />
                  <ActionButton actions={a} action="fill" draw={d} item={o} />
                </div>
              ))}
            </Panel>
          )}
        </div>
      </div>
    </>
  );
}
export function MyTickets({ actions: a, draws, history }: { actions: Actions; draws: Draw[]; history: WalletHistory | null }) {
  const pos = a.positions;
  const ids = new Set(
    [...(pos?.orders ?? []), ...(pos?.receipts ?? []), ...(pos?.creatorDraws ?? [])].map((p) => p.drawId),
  );
  return (
    <>
      <h1>My tickets</h1>
      {a.walletPending ? (
        <Busy>Checking Lace…</Busy>
      ) : !a.wallet ? (
        <SetupIntro onConnect={a.connect} canOrder={!!(a.trusted && a.ctx && allow(a.ctx, "order"))} />
      ) : !ready(a.wallet) ? (
        <Notice>
          Your Lace wallet is connected. <button className="link" onClick={a.connect}>Check verification</button>
        </Notice>
      ) : !pos ? (
        <Notice>Checking wallet positions.</Notice>
      ) : !ids.size ? (
        <div className="empty">
          <Ticket />
          <h2>No active tickets or draws</h2>
          <p>Open orders, available receipts and draws you can still manage appear here.</p>
          <a className="primary" href="#/draws">
            Explore draws <ArrowRight />
          </a>
        </div>
      ) : (
        [...ids].map((id) => {
          const d = draws.find((d) => d.id === id);
          return (
            <section key={id} className="group">
              <div className="group-label">
                <h2>
                  <a href={"#/draws/" + id}>
                    {nameOf(id)} <ArrowUpRight />
                  </a>
                </h2>
                {d && <p className="when">{deadline(d)}</p>}
              </div>
              {d ? (
                <div className="draw-grid">{personal(d, a)}</div>
              ) : (
                <div className="draw-grid">
                  {pos?.orders.some((o) => o.drawId === id && o.actions.includes("cancel")) ? (
                    pos.orders
                      .filter((o) => o.drawId === id && o.actions.includes("cancel"))
                      .map((o) => (
                        <section className="panel" key={o.ref}>
                          <h2>Unfilled order</h2>
                          <p>The draw is no longer listed. Your order can still be returned before fees.</p>
                          <Explorer hash={o.ref.split("#")[0]} />
                          <ActionButton actions={a} action="cancel" item={o} title="Cancel unfilled order" />
                        </section>
                      ))
                  ) : (
                    <Notice>Refresh this draw to verify your available actions.</Notice>
                  )}
                </div>
              )}
            </section>
          );
        })
      )}
      {ready(a.wallet) && (
        <section className="group" aria-labelledby="wallet-past-title">
          <div className="group-label">
            <h2 id="wallet-past-title">Past activity</h2>
            <p className="when">Confirmed history for this wallet. <a href="#/activity">Activity</a> tracks transactions submitted from this browser.</p>
          </div>
          <div className="stack">
            {(!history || history.state === "loading") ? <Busy>Checking wallet history…</Busy>
              : history.state === "unavailable" ? <Notice>Wallet history is unavailable. Your active items are unaffected.</Notice>
              : history.state === "partial" ? <Notice>Showing available history. Some entries may still be loading.</Notice>
              : !history.rows.length ? <p className="muted">No confirmed SealDraw history for this wallet.</p> : null}
            {history?.rows.map((row) => (
              <article className="panel" key={[row.txHash,row.kind,row.orderRef,row.ticket].join(":")}>
                <h3>{walletEventNames[row.kind]}</h3>
                <p>{nameOf(row.drawId)}{row.ticket !== undefined && ` · Ticket #${row.ticket + 1}`}</p>
                <Row title="Confirmed">{time(row.confirmedAt, true)}</Row>
                <Row title="Transaction"><Explorer hash={row.txHash} /></Row>
              </article>
            ))}
          </div>
        </section>
      )}
    </>
  );
}
