import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Check, CircleAlert, Clipboard, LoaderCircle, Ticket, X } from "lucide-react";
import { hashPattern, type Draw } from "./contract";
import { explorerTx, NETWORK } from "./network";
export const laceSite = "https://www.lace.io/";
export const short = (s: string) => s.slice(0, 9) + "…" + s.slice(-6);
export const nameOf = (id: string) => "Draw " + id.slice(0, 6).toUpperCase();
/** A balance for tight spaces: whole units with at most two decimals, rounded down. */
export function adaBrief(value: string) {
  const amount = BigInt(value);
  return ada(((amount < 0n ? -amount : amount) / 10000n) * 10000n * (amount < 0n ? -1n : 1n) + "");
}
export function ada(value: string) {
  const amount = BigInt(value);
  const n = amount < 0n ? -amount : amount;
  const fraction = (n % 1000000n).toString().padStart(6, "0").replace(/0+$/, "");
  return (
    (amount < 0n ? "−" : "") +
    (n / 1000000n).toLocaleString("en-US") +
    (fraction ? "." + fraction : "") +
    " " +
    NETWORK.unit
  );
}
export function time(date: string, seconds = false) {
  return new Date(date).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: seconds ? "2-digit" : undefined,
    timeZoneName: "short",
  });
}
export function DateText({ date }: { date: string }) {
  return (
    <time dateTime={date} title={new Date(date).toUTCString()}>
      {time(date)}
    </time>
  );
}
export function Copy({ value, label = "Copy" }: { value: string; label?: string }) {
  const [state, set] = useState("");
  useEffect(() => {
    if (state) {
      const t = setTimeout(() => set(""), 2500);
      return () => clearTimeout(t);
    }
  }, [state]);
  return (
    <button
      className="link"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          set("Copied");
        } catch {
          set("Select and copy manually");
        }
      }}
    >
      {state === "Copied" ? <Check /> : <Clipboard />}
      <span role="status">{state || label}</span>
    </button>
  );
}
export function Explorer({ hash }: { hash: string }) {
  if (!hashPattern.test(hash)) return null;
  return (
    <a
      target="_blank"
      rel="noopener noreferrer"
      className="link mono"
      href={explorerTx(hash)}
    >
      {short(hash)} <ArrowUpRight />
    </a>
  );
}
export function Brand() {
  return (
    <a className="brand" href="#/draws" aria-label="SealDraw home">
      <span className="mark">
        <i />
        <i />
        <i />
      </span>
      SealDraw
    </a>
  );
}
export function Busy({ children }: { children: ReactNode }) {
  return (
    <span className="busy" role="status">
      <LoaderCircle className="spin" />
      {children}
    </span>
  );
}
export function Panel({ title, children, icon }: { title: string; children: ReactNode; icon?: ReactNode }) {
  return (
    <section className="panel">
      <h2>
        {icon}
        {title}
      </h2>
      {children}
    </section>
  );
}
export function Row({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="row">
      <span>{title}</span>
      <strong>{children}</strong>
    </div>
  );
}
export function Notice({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return (
    <div className={"notice" + (error ? " warning" : "")} role={error ? "alert" : "status"}>
      <CircleAlert />
      <div>{children}</div>
    </div>
  );
}
export function Dialog({
  title,
  children,
  onClose,
  locked = false,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  locked?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    const previous = document.activeElement;
    el.showModal();
    return () => {
      el.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby="dialog-title"
      onKeyDown={(e) => {
        if (e.key !== "Tab") return;
        const controls = [
          ...e.currentTarget.querySelectorAll<HTMLElement>("button:enabled,a[href],summary"),
        ].filter((el) => el.getClientRects().length);
        const first = controls[0],
          last = controls.at(-1);
        if (!first || (e.shiftKey ? document.activeElement === first : document.activeElement === last)) {
          e.preventDefault();
          (e.shiftKey ? last : first)?.focus();
        }
      }}
      onCancel={(e) => {
        e.preventDefault();
        if (!locked) onClose();
      }}
    >
      <div className="modal-title">
        <h2 id="dialog-title">{title}</h2>
        <button aria-label="Close" className="icon" disabled={locked} onClick={onClose}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  );
}
export const phases: Record<Draw["phase"], string> = {
  sale: "Sales open",
  seal: "Seal window",
  verifying: "Verifying result",
  settled: "Preparing prize",
  claimable: "Prize ready",
  claimed: "Prize claimed",
  refund: "Refunds open",
  closed: "Closed",
};
export function Stage({ draw }: { draw: Draw }) {
  const soldOut = draw.phase === "sale" && draw.issued >= draw.terms.capacity;
  return (
    <span className={"stage " + draw.phase}>
      <i />
      {soldOut ? "Sold out" : phases[draw.phase]}
    </span>
  );
}
export function Artwork() {
  return (
    <div className="art" aria-hidden="true">
      {["back", "front"].map((side) => (
        <div key={side} className={"stub " + side}>
          <div className="stub-stamp">
            <Ticket strokeWidth={1.6} />
          </div>
          <div className="perforation" />
          <div className="barcode" />
        </div>
      ))}
    </div>
  );
}
