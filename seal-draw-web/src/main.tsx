import { localWalletPreview } from "./api";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Archive, CircleHelp, Clock3, LayoutGrid, Ticket, WalletCards } from "lucide-react";
import { Activity, Help, Signing } from "./activity";
import { archivedResults, context, draws, pastWallet, positions, type ArchivedResult } from "./api";
import { address } from "./cardano";
import { adaBrief, Brand, Busy, Dialog, Notice, short, time } from "./common";
import {
  active,
  confirmed,
  drawPattern,
  equal,
  fresh,
  hashPattern,
  type Context,
  type Draw,
  type Positions,
  type WalletHistory,
  type Tx,
} from "./contract";
import { Create, Detail, Draws, MyTickets, type Actions } from "./draws";
import { confirmedKey, nextBoundary } from "./live";

// The first block after a boundary takes a few seconds; read just after it.
const PHASE_GRACE_MS = 4000;
import { allHistory, prepare, reconcile, requestFor, sign, type Review } from "./intent";
import {
  bind,
  connect,
  errorText,
  identity,
  ready,
  rememberLace,
  reloadSession,
  resumeLace,
  snapshot,
  WalletChanged,
  WrongNetwork,
  changedMessage,
  type Connected,
} from "./lace";
import { NETWORK } from "./network";
import { pastHistory, showPastReleases } from "./history";
import { PastReleases } from "./past";
import { pinned } from "./review";
import { WalletSetup } from "./wallet";
import "./style.css";

// Past releases (read only) exist only on the test network.
const pastShown = showPastReleases();
const nav = [
  ["draws", "Draws", LayoutGrid],
  ["tickets", "My tickets", Ticket],
  ["activity", "Activity", Clock3],
  ...(pastShown ? ([["past", "Past releases", Archive]] as const) : []),
  ["help", "Help", CircleHelp],
] as const;
function currentPage() {
  const [, page = "draws", id] = location.hash.split("/");
  return { page, id };
}
function mergeActivity(local: Tx[], past: Tx[]) {
  const map = new Map([...past, ...local].map((t) => [t.txHash, t]));
  return [...map.values()].sort((a, b) => Date.parse(b.lastCheckedAt) - Date.parse(a.lastCheckedAt));
}
/** The current release's ID, the key every cached view belongs to ("" when none is served). */
const releaseKey = (c: Context) => c.deployment?.id ?? "";
function App() {
  const [{ page, id }, route] = useState(currentPage);
  const [ctx, setCtx] = useState<Context | null>(null);
  // The current release, if it matches this build's own pin. A release this
  // build does not pin is shown read-only and never signed for.
  const [pinnedIds, setPinnedIds] = useState<string[]>([]);
  const verified = pinnedIds.length > 0;
  const [drawView, setDrawView] = useState<{ deploymentId: string | null; items: Draw[] } | null>(null);
  const [archive, setArchive] = useState<{ deploymentId: string | null; items: ArchivedResult[] } | null>(null);
  const [archiveOffline, setArchiveOffline] = useState("");
  // Cached views belong to one exact release.
  const deploymentId = (ctx && releaseKey(ctx)) || null;
  const list = drawView && drawView.deploymentId === deploymentId ? drawView.items : [];
  const archived = archive && archive.deploymentId === deploymentId ? archive.items : [];
  const [wallet, setWallet] = useState<Connected | null>(null);
  const [personal, setPersonal] = useState<Positions | null>(null);
  const [history, setHistory] = useState<Tx[]>([]);
  const [chainHistory, setChainHistory] =
    useState<{ owner: string; deploymentId: string; data: WalletHistory } | null>(null);
  const [loading, setLoading] = useState(true);
  const [offline, setOffline] = useState("");
  const [drawOffline, setDrawOffline] = useState("");
  const [lastBalance, setLastBalance] = useState<string | null>(null);
  const [issue, setIssue] = useState("");
  const [connecting, setConnecting] = useState<false | "approval" | "reading" | "verification">(false);
  const [restoring, setRestoring] = useState(reloadSession);
  const restoreTask = useRef<AbortController | null>(null);
  const [missing, setMissing] = useState(false);
  const [dialog, setDialog] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [busy, setBusy] = useState<"" | "building" | "signing">("");
  const [error, setError] = useState("");
  // A failure while preparing a review stays in the dialog the user is looking at.
  const [prepareError, setPrepareError] = useState("");
  const lastAct = useRef<Parameters<Actions["act"]> | null>(null);
  const [last, setLast] = useState<string>("");
  const epoch = useRef(0);
  const refreshing = useRef(false);
  const queued = useRef(false);
  const task = useRef(false);
  const owner = useRef<Connected | null>(null);
  const boundFor = useRef<string | null>(null);
  const main = useRef<HTMLElement>(null);
  const trusted = !!(ctx && verified && !offline && fresh(ctx));
  const activity = mergeActivity(history, personal?.past ?? []);
  const walletHistory = ready(wallet) && chainHistory?.owner === wallet.key &&
    chainHistory.deploymentId === deploymentId ? chainHistory.data : null;
  const showWallet = () => {
    setMissing(!owner.current && !window.cardano?.lace?.enable);
    if (!owner.current) setIssue("");
    setDialog(true);
  };
  function clearWallet(message = "") {
    restoreTask.current?.abort();
    setRestoring(null);
    rememberLace(null);
    ++epoch.current;
    owner.current = null;
    setWallet(null);
    setLastBalance(null);
    setPersonal(null);
    setHistory([]);
    setChainHistory(null);
    setIssue(message);
    setReview(null);
    setConnecting(false);
  }
  function invalidated(err: unknown) {
    const changed =
      err instanceof WalletChanged || err instanceof WrongNetwork || (err as { code?: number })?.code === -4;
    if (changed) {
      clearWallet(errorText(err));
      setDialog(true);
    }
    return changed;
  }
  async function checkAccount() {
    const w = owner.current;
    if (!w) return;
    try {
      const now = await identity(w);
      if (w === owner.current && (now.key !== w.key || now.changeHex !== w.changeHex))
        throw new WalletChanged(changedMessage);
    } catch (err) {
      if (w === owner.current && !invalidated(err)) {
        // A momentarily unavailable extension is not a revocation or account switch.
        ++epoch.current;
        owner.current = { ...w, binding: null };
        setWallet(owner.current);
        setReview(null);
        setIssue(errorText(err));
      }
    }
  }
  async function loadWallet(w: Connected, live: Context, revision: number, reuse = false) {
    const update = await snapshot(w, w);
    // On a background refresh, when Lace reports exactly the same inputs and
    // addresses, the server's check of them still holds until it expires:
    // reuse it rather than re-reading every input. "Check again" and signing
    // always check again.
    const same =
      reuse &&
      w.binding?.networkState === "verified" &&
      boundFor.current === releaseKey(live) &&
      Date.parse(w.binding.expiresAt ?? "") > Date.now() + 60_000 &&
      update.receiveHex === w.receiveHex &&
      equal(update.inputs, w.inputs);
    const binding = same && w.binding ? w.binding : await bind(live, update);
    boundFor.current = releaseKey(live);
    if (epoch.current !== revision) return;
    const next = { ...w, ...update, binding };
    owner.current = next;
    setWallet(next);
    setIssue("");
    if (ready(next)) setLastBalance(next.binding.verifiedAvailable);
    const key = releaseKey(live);
    if (!ready(next) || !key) setPersonal(null);
    if (key) {
      if (ready(next) && currentPage().page === "tickets") {
        void pastWallet(live, next.binding.bindingId).then(
          (data) => {
            if (epoch.current === revision) setChainHistory({ owner: w.key, deploymentId: key, data });
          },
          () => {
            if (epoch.current !== revision) return;
            setChainHistory((prev) => ({
              owner: w.key, deploymentId: key,
              data: prev?.owner === w.key && prev.deploymentId === key && prev.data.rows.length
                ? { state: "partial", rows: prev.data.rows }
                : { state: "unavailable", rows: [] },
            }));
          },
        );
      }
      const [tracked, pos] = await Promise.allSettled([
        reconcile(live, w.key),
        ready(next) ? positions(live, next.binding.bindingId, next.inputs) : Promise.resolve(null),
      ]);
      if (revision !== epoch.current) return;
      if (tracked.status === "fulfilled") setHistory(tracked.value);
      if (pos.status === "fulfilled") setPersonal(pos.value);
      else {
        setPersonal(null);
        setIssue("Wallet positions are unavailable. Check again.");
      }
    }
  }
  async function refresh(force = false) {
    if (task.current) return;
    // One read at a time: a forced refresh during a read runs once after it.
    if (refreshing.current) {
      queued.current ||= force;
      return;
    }
    refreshing.current = true;
    setLoading(true);
    const revision = ++epoch.current;
    const current = currentPage();
    try {
      const live = await context();
      if (epoch.current !== revision) return;
      setCtx(live);
      // The release must match this build's pin (VITE_SEALDRAW_MANIFEST_SHA256).
      // intent.ts checks the pin again before and after every signature.
      const key = releaseKey(live);
      const pins = live.deployment && (await pinned(live.deployment).catch(() => false)) ? [live.deployment.id] : [];
      if (epoch.current !== revision) return;
      setPinnedIds(pins);
      const w = owner.current;
      const activeRead = key
        ? draws(live, current.page === "draws" && drawPattern.test(current.id) ? current.id : undefined)
        : Promise.resolve([]);
      const archiveRead = key ? archivedResults(live) : Promise.resolve([]);
      const activeUpdate = activeRead.then((items) => {
        if (epoch.current !== revision) return;
        setDrawView({ deploymentId: key || null, items });
        setDrawOffline("");
      }, (err: unknown) => {
        if (epoch.current === revision) setDrawOffline(errorText(err));
      });
      const archiveUpdate = archiveRead.then((items) => {
        if (epoch.current !== revision) return;
        setArchive({ deploymentId: key || null, items });
        setArchiveOffline("");
      }, () => {
        if (epoch.current === revision) setArchiveOffline("Historical results couldn’t be refreshed.");
      });
      const [personalResult] = await Promise.allSettled([
        w && fresh(live) ? loadWallet(w, live, revision, !force) : Promise.resolve(),
        activeUpdate,
        archiveUpdate,
      ]);
      if (epoch.current !== revision) return;
      if (personalResult.status === "rejected") {
        if (!invalidated(personalResult.reason)) {
          if (w) {
            owner.current = { ...w, binding: null };
            setWallet(owner.current);
          }
          setPersonal(null);
          setIssue(errorText(personalResult.reason));
        }
      }
      setOffline(!fresh(live) ? "The chain view is stale. Waiting for the latest block." : "");
      setLast(live.tip.observedAt);
    } catch (err) {
      if (revision === epoch.current) {
        setPinnedIds([]);
        setOffline(errorText(err));
        if (owner.current) {
          owner.current = { ...owner.current, binding: null };
          setWallet(owner.current);
        }
      }
    } finally {
      refreshing.current = false;
      setLoading(false);
      if (queued.current) {
        queued.current = false;
        void refresh(true);
      }
    }
  }
  async function connectWallet() {
    if (connecting || restoring) return;
    if (!window.cardano?.lace?.enable) {
      setMissing(true);
      return;
    }
    setMissing(false);
    setIssue("");
    setConnecting("approval");
    const revision = ++epoch.current;
    try {
      const lace = await connect();
      if (revision !== epoch.current) return;
      setConnecting("reading");
      const data = await snapshot(lace);
      if (revision !== epoch.current) return;
      const w = { ...lace, ...data, binding: null };
      rememberLace(data);
      owner.current = w;
      setLastBalance(null);
      setWallet(w);
      setConnecting("verification");
      if (ctx && releaseKey(ctx)) setHistory(allHistory(ctx, w.key));
      await refresh(true);
    } catch (err) {
      if (revision === epoch.current) setIssue(errorText(err));
    } finally {
      setConnecting(false);
    }
  }
  function closeWallet() {
    if (connecting && !owner.current?.binding) clearWallet();
    setDialog(false);
  }
  const act: Actions["act"] = async (action, draw, item, opts) => {
    if (!ctx || !ready(wallet) || !trusted || (action !== "create" && !!drawOffline) || task.current) return;
    const revision = ++epoch.current;
    task.current = true;
    lastAct.current = [action, draw, item, opts];
    setBusy("building");
    setError("");
    setPrepareError("");
    try {
      const request = requestFor(ctx, wallet, action, draw, item, opts);
      const result = await prepare(wallet, request);
      if (revision === epoch.current) setReview(result);
    } catch (err) {
      if (!invalidated(err) && revision === epoch.current) setPrepareError(errorText(err));
    } finally {
      task.current = false;
      setBusy("");
    }
  };
  async function approve() {
    if (!review || !wallet || task.current) return;
    const revision = ++epoch.current;
    task.current = true;
    setBusy("signing");
    setError("");
    try {
      const tx = await sign(wallet, review, () => revision === epoch.current);
      if (epoch.current === revision) {
        setHistory(ctx ? allHistory(ctx, wallet.key) : []);
        setReview(null);
        location.hash = "#/activity/" + tx.txHash;
      }
    } catch (err) {
      if (!invalidated(err)) setError(errorText(err));
    } finally {
      task.current = false;
      setBusy("");
    }
  }
  useEffect(() => {
    const navigate = () => {
      if (!task.current) {
        setReview(null);
        setDialog(false);
        setError("");
        setPrepareError("");
        route(currentPage());
        window.scrollTo(0, 0);
        main.current?.focus();
        void refresh(true);
      }
    };
    addEventListener("hashchange", navigate);
    if (!restoring) void refresh();
    const revision = epoch.current;
    const controller = new AbortController();
    restoreTask.current = controller;
    if (restoring) {
      // Never reuse the old API binding, transaction review, or balance on reload.
      const restore = async () => {
        const timeout = setTimeout(() => controller.abort(), 8000);
        const stop = new Promise<null>((resolve) =>
          controller.signal.addEventListener("abort", () => resolve(null), { once: true }),
        );
        try {
          const wallet = await Promise.race([resumeLace(restoring, controller.signal), stop]);
          if (revision !== epoch.current) return;
          if (!wallet) {
            rememberLace(null);
            return;
          }
          if (controller.signal.aborted) return;
          owner.current = wallet;
          setWallet(wallet);
          setIssue("");
        } catch (err) {
          if (revision === epoch.current) {
            rememberLace(null);
            setIssue(errorText(err));
          }
        } finally {
          clearTimeout(timeout);
          setRestoring(null);
          if (revision === epoch.current) void refresh(true);
        }
      };
      void restore();
    }
    return () => {
      controller.abort();
      removeEventListener("hashchange", navigate);
    };
  }, []);
  useEffect(() => {
    const resume = () => {
      if (document.visibilityState !== "visible") return;
      if (review || task.current) {
        void checkAccount();
        return;
      }
      if (!connecting && !restoring) void refresh();
    };
    const timer = setInterval(
      resume,
      activity.some(active) || personal?.orders.length || (wallet && !ready(wallet)) ? 12000 : 25000,
    );
    addEventListener("focus", resume);
    addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      clearInterval(timer);
      removeEventListener("focus", resume);
      removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [review, connecting, restoring, wallet, history, personal?.orders.length]);
  useEffect(() => {
    if (page !== "tickets" || !ready(wallet) || walletHistory?.state !== "loading") return;
    const retry = setInterval(() => {
      if (document.visibilityState === "visible" && !connecting && !restoring) void refresh();
    }, 4500);
    return () => clearInterval(retry);
  }, [page, wallet, walletHistory?.state, connecting, restoring]);
  // Re-read the chain shortly after the next phase boundary of a listed draw.
  // A hidden tab is not refreshed here; returning to it refreshes anyway.
  const boundary = nextBoundary(list, Date.now());
  useEffect(() => {
    if (boundary === null) return;
    const delay = boundary - Date.now() + PHASE_GRACE_MS;
    if (delay > 60 * 60 * 1000) return;
    const timer = setTimeout(() => {
      if (document.visibilityState === "visible" && !task.current) void refresh(true);
    }, Math.max(0, delay));
    return () => clearTimeout(timer);
  }, [boundary]);
  // Refresh the draw view as soon as one of this wallet's transactions confirms.
  const settled = confirmedKey(activity, confirmed);
  const seen = useRef(settled);
  useEffect(() => {
    if (settled === seen.current) return;
    seen.current = settled;
    if (settled && document.visibilityState === "visible") void refresh(true);
  }, [settled]);
  useEffect(() => {
    document.title =
      (nav.find(([key]) => key === page)?.[1] ?? (page === "create" ? "Create a draw" : "Wallet")) +
      " · SealDraw";
  }, [page]);
  const actions: Actions = {
    ctx,
    wallet,
    positions: personal,
    activity,
    trusted: trusted && (!drawOffline || page === "create"),
    pinnedIds,
    walletPending: !!restoring || !!(connecting && !wallet?.binding),
    busy: !!busy,
    act,
    connect: showWallet,
  };
  const detail = list.find((d) => d.id === id);
  const setup = (
    <WalletSetup
      wallet={wallet}
      lastBalance={lastBalance}
      issue={issue || (wallet ? offline : "")}
      connecting={connecting}
      restoring={!!restoring}
      missing={missing}
      onConnect={connectWallet}
      onDisconnect={() => clearWallet()}
      onRefresh={() => void refresh(true)}
      goBack={page === "wallet" ? "#/draws" : location.hash || "#/draws"}
    />
  );
  return (
    <>
      <a
        className="skip"
        href="#main"
        onClick={(e) => {
          e.preventDefault();
          main.current?.focus();
        }}
      >
        Skip to content
      </a>
      <header>
        <div className="shell header">
          <Brand />
          <nav aria-label="Main">
            {nav.map(([key, label, Icon]) => (
              <a key={key} aria-current={page === key ? "page" : undefined} href={"#/" + key}>
                <Icon />
                {label}
              </a>
            ))}
          </nav>
          {NETWORK.badge && <div className="network">{NETWORK.badge}</div>}
          <button
            className="mint wallet-btn"
            onClick={showWallet}
            disabled={!!restoring}
            aria-label={wallet ? "Open Lace wallet" : undefined}
          >
            <WalletCards />
            {restoring ? (
              "Checking Lace…"
            ) : wallet ? (
              <>
                {lastBalance !== null && (
                  <span className="desktop-balance" title={ready(wallet) ? "Verified on chain" : "Last verified balance"}>
                    {adaBrief(lastBalance)} ·{" "}
                  </span>
                )}
                <span>Lace •{short(address(wallet.changeHex)).slice(-4)}</span>
              </>
            ) : connecting ? (
              "Connecting Lace…"
            ) : (
              "Connect Lace"
            )}
          </button>
        </div>
      </header>
      <main id="main" ref={main} tabIndex={-1} className="shell">
        {(offline || drawOffline) && page !== "past" && (page !== "draws" || list.length > 0 || id) && (
          <Notice error>
            {offline || drawOffline} {last && "Last checked " + time(last, true) + ". "}
            <button className="link" onClick={() => void refresh(true)}>
              Refresh
            </button>
          </Notice>
        )}
        {!offline && trusted && ctx?.service.writeMode === "exits" && (
          <Notice>
            New draws and orders are paused. Check My tickets for available claims, cancellations and refunds.
          </Notice>
        )}
        {!offline && ctx?.deployment && ctx.service.writeMode !== "disabled" && !trusted && (
          <Notice>Read only · waiting for the approved deployment digest.</Notice>
        )}
        {issue && issue !== localWalletPreview && wallet && !dialog && page !== "wallet" && (
          <Notice error>
            {issue}{" "}
            <button className="link" onClick={showWallet}>
              Open wallet
            </button>
          </Notice>
        )}
        {(busy === "building" || prepareError) && (
          <Dialog
            title={prepareError ? "Can’t continue yet" : "Preparing review"}
            onClose={() => {
              ++epoch.current;
              setBusy("");
              setPrepareError("");
            }}
          >
            {prepareError ? (
              <>
                <Notice error>{prepareError}</Notice>
                <div className="buttons">
                  <button
                    className="secondary"
                    onClick={() => {
                      ++epoch.current;
                      setPrepareError("");
                    }}
                  >
                    Close
                  </button>
                  <button
                    className="primary"
                    onClick={() => {
                      const args = lastAct.current;
                      setPrepareError("");
                      if (args) void act(...args);
                    }}
                  >
                    Try again
                  </button>
                </div>
              </>
            ) : (
              <Busy>Checking inputs and fees…</Busy>
            )}
          </Dialog>
        )}
        {error && !review && (
          <Notice error>
            {error}{" "}
            <button
              className="link"
              onClick={() => {
                setError("");
                void refresh(true);
              }}
            >
              Refresh
            </button>
          </Notice>
        )}
        {page === "wallet" ? (
          <>
            <h1>Wallet setup</h1>
            <section className="panel narrow">{setup}</section>
          </>
        ) : page === "tickets" ? (
          <MyTickets draws={list} actions={actions} history={walletHistory} />
        ) : page === "activity" ? (
          <Activity
            a={actions}
            hash={hashPattern.test(id) ? id : undefined}
            refresh={() => void refresh(true)}
          />
        ) : page === "create" ? (
          <Create actions={actions} />
        ) : page === "help" ? (
          <Help a={actions} />
        ) : page === "past" && pastShown ? (
          <PastReleases history={pastHistory} />
        ) : page === "draws" && id ? (
          detail ? (
            <Detail d={detail} a={actions} />
          ) : loading ? (
            <Busy>Checking this draw…</Busy>
          ) : (
            <div className="empty">
              <h1>Draw unavailable</h1>
              <a className="link" href="#/draws">
                Return to draws
              </a>
            </div>
          )
        ) : (
          <Draws
            draws={list}
            archived={archived}
            archiveOffline={offline || archiveOffline}
            hasDrawView={!!drawView && drawView.deploymentId === deploymentId}
            hasArchiveView={!!archive && archive.deploymentId === deploymentId}
            actions={actions}
            offline={offline || drawOffline}
            loading={loading}
            refresh={() => void refresh(true)}
          />
        )}
      </main>
      <footer className="shell">
        <span>{NETWORK.badge ? `Cardano · ${NETWORK.badge} · ${NETWORK.unit} only` : "Cardano"}</span>
      </footer>
      {dialog && (
        <Dialog
          title={wallet ? "Your Lace wallet" : missing ? "Lace isn’t available" : "Connect Lace"}
          onClose={closeWallet}
        >
          <div
            onClick={(e) => {
              if ((e.target as HTMLElement).closest('a[href^="#"]')) closeWallet();
            }}
          >
            {setup}
          </div>
        </Dialog>
      )}
      {review && (
        <Signing
          review={review}
          preset={ctx?.deployment?.preset}
          busy={busy === "signing"}
          error={error}
          close={() => {
            setReview(null);
            setError("");
          }}
          sign={approve}
        />
      )}
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
