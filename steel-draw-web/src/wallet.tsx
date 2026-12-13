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
import { ada, Artwork, Busy, Copy, faucet, laceSite, Notice, Panel, Row, short } from "./common";
import { type Connected, ready } from "./lace";

type Props = {
  wallet: Connected | null;
  connecting: boolean;
  issue: string;
  missing: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
  onRefresh: () => void;
  goBack: string;
};

export function WalletSetup({
  wallet,
  connecting,
  issue,
  missing,
  onConnect,
  onDisconnect,
  onRefresh,
  goBack,
}: Props) {
  const verified = ready(wallet);
  const receive = wallet && address(wallet.receiveHex);
  return (
    <div className="wallet-setup">
      {connecting ? (
        <Busy>Approve the connection in Lace…</Busy>
      ) : (
        <>
          {issue && <Notice error>{issue}</Notice>}
          {missing ? (
            <>
              <p>Install the Lace extension in a supported desktop browser, then reopen this page.</p>
              <a className="primary" href={laceSite} target="_blank" rel="noreferrer">
                Get Lace <ArrowUpRight />
              </a>
              <Copy value={location.href} label="Copy link for desktop" />
            </>
          ) : (
            !wallet && (
              <>
                {import.meta.env.VITE_STEEL_DRAW_ONBOARDING_ONLY === "1" ? (
                  <p>
                    Connect to check your Preprod balance and collateral. Steel Draw checks public output
                    references with Koios. No transaction or signature is requested during setup.
                  </p>
                ) : (
                  <p>Connect your Cardano test wallet to view your tickets and sign transactions in Lace.</p>
                )}
                <div className="guide">
                  <Monitor />
                  <div>
                    <strong>Select Preprod in Lace</strong>
                    <p>Open the user menu, choose Network, then Preprod.</p>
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
            <button className="primary" onClick={onConnect}>
              <WalletCards />
              {issue || missing ? "Check again" : "Connect Lace"}
            </button>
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
                  <Row title="Script collateral">
                    {wallet.binding.collateralState === "ready" ? "Ready" : "Set up in Lace"}
                  </Row>
                  {wallet.binding.collateralState !== "ready" && (
                    <p>
                      For contract actions, reserve collateral in Lace settings. Leave enough test ADA for
                      fees.
                    </p>
                  )}
                  <a className="primary" href={goBack}>
                    Continue <ArrowRight />
                  </a>
                </>
              ) : (
                <Notice>
                  {!wallet.binding
                    ? "Waiting for the Preprod service to check your wallet."
                    : wallet.inputs.length
                      ? "Preprod unverified. Check the selected network and let Lace sync."
                      : "Preprod unverified · waiting for funding."}
                </Notice>
              )}
              <details open={!verified}>
                <summary>Get test ADA</summary>
                <p>
                  First select Preprod in Lace. Copy your receive address, choose Preprod and Receive test ADA
                  on the official Cardano faucet, then return here.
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
              <button className="link" onClick={onRefresh}>
                Check again <ChevronRight />
              </button>
            </>
          )}
        </>
      )}
    </div>
  );
}
export function SetupIntro({ onConnect }: { onConnect: () => void }) {
  return (
    <section className="intro">
      <div>
        <h2>Bring your own Lace wallet</h2>
        <p>
          Explore draws freely. Connect to get test ADA, place orders and collect tickets on Cardano Preprod.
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
      <p>Choose Preprod in Lace and use your own receive address at the Cardano faucet.</p>
      <a className="link" href="#/wallet">
        Open wallet setup <ArrowRight />
      </a>
    </Panel>
  );
}
