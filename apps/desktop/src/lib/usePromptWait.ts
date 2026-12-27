import { useEffect, useSyncExternalStore } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import type { PromptWait } from "../types";
import { recordUse } from "./lastUsed";
import { refreshSavedChecks, useSavedChecks } from "./useSavedChecks";

interface State {
  /** Model being measured, or null when idle. */
  running: string | null;
  /** Context size being measured; null until the first one starts. */
  size: number | null;
  failed: { model: string; message: string } | null;
  /** Saved result per model; null once we know there is none for this build. */
  saved: Record<string, PromptWait | null>;
}

// Module store, like useToolCheck: a run survives the inspector closing.
let state: State = { running: null, size: null, failed: null, saved: {} };
const listeners = new Set<() => void>();

function set(next: Partial<State>) {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

async function load(model: string) {
  // On an error Ollama is unreachable, so the installed build is unknown: show nothing.
  const saved = await invoke<PromptWait | null>("saved_prompt_wait", { model }).catch(() => null);
  set({ saved: { ...state.saved, [model]: saved } });
}

export async function startPromptWait(model: string, sizes: number[]) {
  if (state.running) return;
  recordUse(model);
  set({ running: model, size: null, failed: null });
  const onEvent = new Channel<number>();
  onEvent.onmessage = (size) => { if (state.running === model) set({ size }); };
  try {
    const result = await invoke<PromptWait | null>("measure_prompt_wait", { model, sizes, onEvent });
    // Null means stopped, which keeps the earlier result.
    if (result) set({ saved: { ...state.saved, [model]: result } });
    refreshSavedChecks();
  } catch (e) {
    set({ failed: { model, message: String(e) } });
  }
  set({ running: null, size: null });
}

export function stopPromptWait() {
  invoke("stop_prompt_wait").catch(() => {});
}

export function usePromptWait(model?: string) {
  // Reread when a model opens or the saved results change: it may have been updated since.
  const checks = useSavedChecks();
  useEffect(() => { if (model) void load(model); }, [model, checks]);
  return useSyncExternalStore(subscribe, () => state);
}
