import { useId, useState, type ReactNode } from "react";
import { ChevronRightIcon } from "./icons";

/** One check on one line: its result or what it is doing now, and a button. Opens to everything behind it. */
export function CheckRow({ name, value, note, progress, done, disabled, busy, onStart, onStop, error, children }: {
  name: string;
  value: ReactNode;
  /** A short warning beside the value, such as "stale". */
  note?: string | false | null;
  /** What it is doing, while it runs for this model. */
  progress: string | null;
  /** Whether there is a result, so the button offers another run. */
  done: boolean;
  disabled?: boolean;
  /** Something else has to finish first. */
  busy?: boolean;
  onStart: () => void; onStop: () => void;
  error?: string | false | null;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const body = useId();
  return <section aria-label={name} className="border-t border-hair text-[13px]">
    <div className="flex items-center gap-3">
      <button type="button" aria-expanded={open} aria-controls={open ? body : undefined} onClick={() => setOpen(v => !v)} className="flex min-w-0 flex-1 items-center gap-1.5 py-2 text-left text-fg-muted transition-colors hover:text-fg">
        <ChevronRightIcon className={"size-3.5 shrink-0 transition-transform " + (open ? "rotate-90" : "")} />
        <span className="shrink-0">{name}</span>
        <span className="ml-auto min-w-0 truncate text-right text-[12px]">{progress ?? <>{value}{note && <span className="text-[11px] text-warn"> {note}</span>}</>}</span>
      </button>
      {progress != null
        ? <button type="button" onClick={onStop} className="w-10 shrink-0 text-right text-[12px] text-accent-text">Stop</button>
        : <button type="button" disabled={disabled || busy} title={busy ? "Available when the current run finishes" : undefined} aria-label={`Check ${name.toLowerCase()}${done ? " again" : ""}`} onClick={onStart}
            className="w-10 shrink-0 text-right text-[12px] text-accent-text disabled:text-fg-subtle">{done ? "Again" : "Check"}</button>}
    </div>
    {error && <p role="alert" className="pb-2.5 text-[12px] text-danger">{error}</p>}
    {open && <div id={body} className="flex flex-col gap-3 pb-4 pt-1">{children}</div>}
  </section>;
}

/** A finished result in a row. */
export const Figure = ({ children }: { children: ReactNode }) => <span className="data text-fg">{children}</span>;

/** What a row says when there is no result for the installed build. */
export const noResult = (saved: unknown, outdated: boolean | undefined) =>
  saved === undefined ? null : outdated ? <span className="text-warn">Out of date</span> : "Not checked";
