import {
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  ChevronRight,
  Landmark,
  Monitor,
  WalletCards,
} from "lucide-react";
import { address } from "./cardano";
import { localWalletPreview } from "./api";
import { ada, Artwork, Busy, Copy, laceSite, Notice, Panel, short } from "./common";
import { NETWORK } from "./network";

const faucet = NETWORK.faucet;
import { type Connected, noAddressMessage, ready } from "./lace";

type Props = {
  wallet: Connected | null;
  lastBalance?: string | null;
  connecting: false | "approval" | "reading" | "verification";
  restoring: boolean;
  issue: string;
  missing: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
  onRefresh: () => void;
  goBack: string;
};

export function WalletSetup({
  wallet,
  lastBalance = null,
  connecting,
  restoring,
  issue,
  missing,
  onConnect,
  onDisconnect,
  onRefresh,
  goBack,
}: Props) {
  const verified = ready(wallet);
  const previewOnly = issue === localWalletPreview;
  const receive = wallet && address(wallet.receiveHex);
  return (
    <div className="wallet-setup">
      {restoring ? (
        <Busy>Reconnecting to Lace and checking your balance…</Busy>
      ) : connecting && !wallet?.binding && !issue ? (
        <Busy>{
          connecting === "approval" ? "Approve the connection in Lace…" :
          connecting === "reading" ? "Reading your Lace account…" :
          "Lace connected. Verifying your balance…"
        }</Busy>
      ) : (
        <>
          {issue && <Notice error={!previewOnly}>{issue}</Notice>}
          {missing ? (
            <>
              <p>Install the Lace extension in a supported desktop browser, then reopen this page.</p>
              <a className="primary" href={laceSite} target="_blank" rel="noreferrer">
                Get Lace <ArrowUpRight />
              </a>
              <Copy value={location.href} label="Copy link for desktop" />
            </>
          ) : !wallet && issue === noAddressMessage ? (
            <>
              <div className="guide">
                <Monitor />
                <div>
                  <strong>Check Receive in Lace</strong>
                  <p>
                    {NETWORK.laceSteps} Unlock your account. If Receive is blank, wait for sync and try again.
                  </p>
                  <p>Then choose Check again.</p>
                </div>
              </div>
              {faucet && (
                <a className="secondary" href={faucet} target="_blank" rel="noreferrer">
                  Open the test funds faucet <ArrowUpRight />
                </a>
              )}
            </>
          ) : (
            !wallet && (
              <>
                {import.meta.env.VITE_SEALDRAW_ONBOARDING_ONLY === "1" ? (
                  <p>
                    Check your balance. SealDraw checks public transaction outputs. You won’t be asked to sign
                    anything.
                  </p>
                ) : (
                  <p>
                    Connect to check your balance and view your tickets. You’ll review each transaction in Lace
                    before signing.
                  </p>
                )}
                <div className="guide">
                  <Monitor />
                  <div>
                    <strong>Check the network in Lace</strong>
                    <p>{NETWORK.laceSteps}</p>
                    <details>
                      <summary>Using Lace Mobile?</summary>
                      <p>
                        Choose the same network under Settings → Network. If your browser can’t find the
                        connector, open this page on desktop.
                      </p>
                    </details>
                  </div>
                </div>
              </>
            )
          )}
          {!wallet && (
            <>
              {!missing && !issue && (
                <p className="fine">
                  Lace connects the account that is active in Lace. To use another account, switch to it in
                  Lace first. Reloading this tab reconnects Lace. Choose Disconnect to stop.
                </p>
              )}
              <button className="primary" onClick={onConnect}>
                <WalletCards />
                {issue || missing ? "Check again" : "Connect Lace"}
              </button>
            </>
          )}
          {wallet && receive && (
            <>
              <div className="account">
                <span className="monogram">
                  <WalletCards />
                </span>
                <div>
                  <strong>Lace</strong>
                  <div className="mono">{short(receive)}</div>
                </div>
                <button className="link" onClick={onDisconnect}>
                  Disconnect
                </button>
              </div>
              {verified ? (
                <>
                  <div className="balance">
                    <span>
                      <CheckCircle2 /> Verified available
                    </span>
                    <strong>{ada(wallet.binding.verifiedAvailable)}</strong>
                  </div>
                  <a className="primary" href={goBack}>
                    Continue <ArrowRight />
                  </a>
                </>
              ) : (
                <>
                  {lastBalance !== null && (
                    <div className="balance">
                      <span>Last verified balance</span>
                      <strong>{ada(lastBalance)}</strong>
                    </div>
                  )}
                  {!issue && <Notice>
                  {!wallet.binding
                    ? "Waiting for SealDraw to check your wallet."
                    : wallet.inputs.length
                      ? "We couldn’t match your balance on chain. Check the network in Lace and let it sync."
                      : `Lace is connected. No ${NETWORK.unit} is visible yet.`}
                  </Notice>}
                </>
              )}
              <p className="fine">
                To use another account, switch to it in Lace. SealDraw notices and asks you to reconnect.
              </p>
              <details open={!verified && lastBalance === null}>
                <summary>Add {NETWORK.unit}</summary>
                <p>Send {NETWORK.unit} to your receive address, then return here.</p>
                <div className="receive">
                  <code>{receive}</code>
                  <Copy value={receive} label="Copy receive address" />
                </div>
                {faucet && (
                  <a className="secondary" href={faucet} target="_blank" rel="noreferrer">
                    Open the test funds faucet <ArrowUpRight />
                  </a>
                )}
                <p>Funds can take a few minutes to appear in Lace and here.</p>
              </details>
              {!previewOnly && (
                <button className="link" onClick={onRefresh}>
                  Check again <ChevronRight />
                </button>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
export function SetupIntro({ onConnect, canOrder }: { onConnect: () => void; canOrder: boolean }) {
  return (
    <section className="intro">
      <div>
        <h2>Bring your own Lace wallet</h2>
        <p>
          {!canOrder || import.meta.env.VITE_SEALDRAW_ONBOARDING_ONLY === "1"
            ? "Connect to check your balance."
            : "Explore draws freely. Connect to place orders and collect tickets."}
        </p>
        <button className="mint" onClick={onConnect}>
          <WalletCards /> Connect Lace
        </button>
      </div>
      <Artwork />
    </section>
  );
}
export function FundingLink() {
  return (
    <Panel title={`Need ${NETWORK.unit}?`} icon={<Landmark />}>
      <p>Send {NETWORK.unit} to your Lace receive address. Wallet setup shows it.</p>
      <a className="link" href="#/wallet">
        Open wallet setup <ArrowRight />
      </a>
    </Panel>
  );
}
