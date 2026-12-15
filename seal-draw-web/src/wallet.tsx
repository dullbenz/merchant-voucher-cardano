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
import { ada, Artwork, Busy, Copy, faucet, laceSite, Notice, Panel, short } from "./common";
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
        <Busy>Reconnecting to Lace and checking Preprod…</Busy>
      ) : connecting && !wallet?.binding && !issue ? (
        <Busy>{
          connecting === "approval" ? "Approve the connection in Lace…" :
          connecting === "reading" ? "Reading your Lace account…" :
          "Lace connected. Verifying your balance on Preprod…"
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
                    Select Network → Testnet → Preprod and unlock your account. If Receive is blank, wait for
                    sync and try again.
                  </p>
                  <p>
                    If you see an addr_test1… address, copy it in Lace. You can request test ADA from the
                    Preprod faucet, then choose Check again.
                  </p>
                </div>
              </div>
              <a className="secondary" href={faucet} target="_blank" rel="noreferrer">
                Open official faucet <ArrowUpRight />
              </a>
            </>
          ) : (
            !wallet && (
              <>
                {import.meta.env.VITE_SEALDRAW_ONBOARDING_ONLY === "1" ? (
                  <p>
                    Check your test ADA balance on Preprod. SealDraw checks public transaction outputs with
                    Koios. You won’t be asked to sign anything.
                  </p>
                ) : (
                  <p>
                    Connect to check your Preprod balance and view your tickets. You’ll review each
                    transaction in Lace before signing.
                  </p>
                )}
                <div className="guide">
                  <Monitor />
                  <div>
                    <strong>Select Preprod in Lace</strong>
                    <p>Open the user menu, then choose Network → Testnet → Preprod.</p>
                    <details>
                      <summary>Using Lace Mobile?</summary>
                      <p>
                        Go to Settings → Network → Testnet → Preprod → Confirm. If your browser can’t find the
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
                <p className="fine">Reloading this tab reconnects Lace. Choose Disconnect to stop.</p>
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
                      <CheckCircle2 /> Verified available on Preprod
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
                      <span>Last verified on Preprod</span>
                      <strong>{ada(lastBalance)}</strong>
                    </div>
                  )}
                  {!issue && <Notice>
                  {!wallet.binding
                    ? "Waiting for the Preprod service to check your wallet."
                    : wallet.inputs.length
                      ? "We couldn’t match your balance on Preprod. Check the network in Lace and let it sync."
                      : "Lace is connected. No test ADA is visible yet. Use the faucet below if you haven’t already."}
                  </Notice>}
                </>
              )}
              <details open={!verified && lastBalance === null}>
                <summary>Get test ADA</summary>
                <p>
                  In Lace, select Network → Testnet → Preprod. Copy your receive address, choose Preprod and
                  Receive test ADA on the official Cardano faucet, then return here.
                </p>
                <div className="receive">
                  <code>{receive}</code>
                  <Copy value={receive} label="Copy receive address" />
                </div>
                <a className="secondary" href={faucet} target="_blank" rel="noreferrer">
                  Open official faucet <ArrowUpRight />
                </a>
                <p>Funds can take a few minutes to appear in both Lace and Preprod.</p>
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
            ? "Connect to check your Preprod balance or get free test ADA from the Cardano faucet."
            : "Explore draws freely. Connect to get test ADA, place orders and collect tickets on Cardano Preprod."}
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
    <Panel title="Need test ADA?" icon={<Landmark />}>
      <p>
        In Lace, choose Network → Testnet → Preprod and use your own receive address at the Cardano faucet.
      </p>
      <a className="link" href="#/wallet">
        Open wallet setup <ArrowRight />
      </a>
    </Panel>
  );
}
