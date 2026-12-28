import type { ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { LibraryModel } from "../types";
import type { Use } from "../lib/picks";
import { useServerStatus } from "../lib/useServerStatus";
import { ModelPicks } from "./ModelPicks";
import { GhostButton, PrimaryButton } from "./PageHeader";
import { CheckIcon } from "./icons";

export function OllamaLink({ children, className }: { children: ReactNode; className: string }) {
  return <a href="https://ollama.com/download" onClick={e => { e.preventDefault(); void openUrl(e.currentTarget.href); }} className={className}>{children}</a>;
}

/** One line for pages that can't do anything until Ollama is on this Mac. */
export function NeedsOllama() {
  const { status } = useServerStatus();
  if (!status?.local || status.reachable || status.installed) return null;
  return <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-hair p-3 text-sm"><span className="flex-1">Anchor needs Ollama to run models.</span>
    <OllamaLink className="text-accent-text underline underline-offset-4">Install Ollama</OllamaLink></div>;
}

/** From no Ollama to a first answer. `ready` is the model just installed, which opens the last step. */
export function FirstRun({ missing, connected, ready, use, onUse, onFind, onTry, onAsk }: {
  /** Ollama isn't on this Mac. */
  missing: boolean;
  connected: boolean;
  ready?: LibraryModel;
  use: Use; onUse: (use: Use) => void;
  onFind: () => void;
  onTry: (id: string, context: number) => void;
  onAsk: (model: LibraryModel) => void;
}) {
  const current = ready ? 2 : connected ? 1 : 0;
  const steps: [string, ReactNode][] = [
    ["Ollama", <>
      <p className="text-sm text-fg-muted">{missing ? "Ollama is the free app that runs models on your Mac. Install it and open it, and this step finishes by itself." : "Waiting for Ollama to answer. This step finishes by itself."}</p>
      {missing && <OllamaLink className="flex h-8 items-center self-start rounded-lg bg-fg px-3.5 text-[13px] font-medium text-canvas transition-opacity hover:opacity-90 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-canvas">Get Ollama</OllamaLink>}
    </>],
    ["Model", <>
      <h2 className="text-lg font-medium">Choose your first local model</h2>
      <ModelPicks use={use} onUse={onUse} onTry={onTry} />
      <div className="flex flex-wrap items-center gap-3 text-[13px] text-fg-muted">Want something else?<GhostButton onClick={onFind}>Find a model</GhostButton></div>
    </>],
    ["First answer", ready && <>
      <p className="text-sm text-fg-muted">{ready.name} is ready.</p>
      <PrimaryButton onClick={() => onAsk(ready)} className="self-start">Ask it something</PrimaryButton>
    </>],
  ];
  return <ol aria-label="Get started" className="flex flex-col gap-5">{steps.map(([title, body], i) =>
    <li key={title} aria-current={i === current ? "step" : undefined} className="flex gap-3">
      <span className={"data flex size-6 shrink-0 items-center justify-center rounded-full border text-[12px] " + (i === current ? "border-accent-line text-fg" : "border-hair text-fg-muted")}>{i < current ? <CheckIcon className="size-3 text-ok" /> : i + 1}</span>
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <p className={"text-[14px] leading-6 " + (i === current ? "font-medium" : "text-fg-muted")}>{title}{i < current && <span className="sr-only"> done</span>}</p>
        {i === current && body}
      </div>
    </li>)}</ol>;
}
