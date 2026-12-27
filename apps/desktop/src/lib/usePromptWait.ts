import { useSyncExternalStore } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import type { PromptWait } from "../types";
import { recordUse } from "./lastUsed";

interface State {
  /** Model being measured, or null when idle. */
  running: string | null;
  /** Context size being measured; null until the first one starts. */
  size: number | null;
  failed: { model: string; message: string } | null;
  /** Latest result per model. */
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
  } catch (e) {
    set({ failed: { model, message: String(e) } });
  }
  set({ running: null, size: null });
}

export function stopPromptWait() {
  invoke("stop_prompt_wait").catch(() => {});
}

export function usePromptWait() {
  return useSyncExternalStore(subscribe, () => state);
}
