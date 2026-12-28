import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ContextCopy } from "../types";
import type { HardwareHint } from "../lib/hint";
import { formatContext } from "../lib/format";
import { useModels } from "../lib/useModels";
import { CodeBlock } from "./ui/CodeBlock";
import { GhostButton } from "./PageHeader";

type State = { running: true } | { running: false; copy?: ContextCopy; error?: string };

// Module store, like useToolCheck: the result survives the inspector closing.
let states: Record<string, State> = {};
const listeners = new Set<() => void>();

function set(name: string, state?: State) {
  const { [name]: _, ...rest } = states;
  states = state ? { ...rest, [name]: state } : rest;
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

async function create(from: string, name: string, numCtx: number, reload: () => void) {
  if (states[name]?.running) return;
  set(name, { running: true });
  try {
    set(name, { running: false, copy: await invoke<ContextCopy>("create_context_copy", { from, name, numCtx }) });
    reload();
  } catch (e) {
    set(name, { running: false, error: String(e) });
  }
}

/** What a copy of `id` at `context` is called: `llama3.2:1b-32k`. */
export const copyName = (id: string, context: number) => `${id}${id.includes(":") ? "-" : ":"}${formatContext(context).toLowerCase()}`;

/** One click for the variant that other apps need to get a larger context. */
export function ContextCopySection({ from, name, numCtx, tier }: {
  from: string; name: string; numCtx: number;
  /** Verdict at `numCtx`, or unknown when the server isn't this Mac. */
  tier: HardwareHint["tier"];
}) {
  const { reload } = useModels();
  const state = useSyncExternalStore(subscribe, () => states)[name];
  // The copy may have been removed since: forget a success when the model is reopened.
  useEffect(() => { const old = states[name]; if (old && !old.running && old.copy) set(name); }, [name]);
  const copy = state && !state.running ? state.copy : undefined;
  const ready = copy?.num_ctx === numCtx;
  return <div role="group" aria-label="Larger context copy" className="flex flex-col gap-2 text-xs leading-relaxed">
    {!ready && <GhostButton disabled={state?.running} onClick={() => void create(from, name, numCtx, reload)} className="max-w-full self-start text-[12px]"><span className="truncate">{state?.running ? "Creating…" : `Create ${name}`}</span></GhostButton>}
    {!copy && tier === "wont_fit" && <p className="text-warn">{formatContext(numCtx)} of context won't fit in this Mac's memory. You can still create the copy.</p>}
    {!copy && tier === "partly_cpu" && <p className="text-warn">{formatContext(numCtx)} of context doesn't fit in GPU memory, so part of the model will run on the CPU. You can still create the copy.</p>}
    {state && !state.running && state.error && <p role="alert" className="text-danger">Couldn't create the copy. {state.error}</p>}
    {copy && <>
      <p role="status" className={ready ? "text-fg-muted" : "text-warn"}>{copy.created
        ? `Created. It shares ${from}'s weights, so it takes almost no extra disk space.`
        : ready
          ? `This name already exists with ${formatContext(numCtx)} of context, so it is ready to use.`
          : `This name already exists ${copy.num_ctx ? `with ${formatContext(copy.num_ctx)} of context` : "without a set context"}. Nothing was changed. Remove that model first, or choose another context.`}</p>
      {ready && <CodeBlock language="model name" code={name} />}
    </>}
  </div>;
}
