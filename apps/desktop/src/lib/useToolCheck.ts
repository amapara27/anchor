import { useEffect, useSyncExternalStore } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import type { ToolCheck, ToolCheckProgress } from "../types";
import { recordUse } from "./lastUsed";
import { refreshSavedChecks, useSavedChecks } from "./useSavedChecks";

interface State {
  /** Model being checked, or null when idle. */
  running: string | null;
  progress: ToolCheckProgress | null;
  failed: { model: string; message: string } | null;
  /** Saved result per model; null once we know there is none for this build. */
  saved: Record<string, ToolCheck | null>;
}

// Module store, like useQuickMeasure: a check survives the inspector closing.
let state: State = { running: null, progress: null, failed: null, saved: {} };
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
  try {
    const saved = await invoke<ToolCheck | null>("saved_tool_check", { model });
    set({ saved: { ...state.saved, [model]: saved } });
  } catch {
    // Ollama is unreachable, so the installed build is unknown: show nothing.
    set({ saved: { ...state.saved, [model]: null } });
  }
}

export async function startToolCheck(model: string) {
  if (state.running) return;
  recordUse(model);
  set({ running: model, progress: null, failed: null });
  const onEvent = new Channel<ToolCheckProgress>();
  onEvent.onmessage = (progress) => { if (state.running === model) set({ progress }); };
  try {
    await invoke("check_tools", { model, onEvent });
    await load(model);
    refreshSavedChecks();
  } catch (e) {
    set({ failed: { model, message: String(e) } });
  }
  set({ running: null, progress: null });
}

export function stopToolCheck() {
  invoke("stop_tool_check").catch(() => {});
}

export function useToolCheck(): Omit<State, "saved">;
export function useToolCheck(model: string): Omit<State, "saved"> & { saved: ToolCheck | null | undefined };
export function useToolCheck(model?: string) {
  const current = useSyncExternalStore(subscribe, () => state);
  // Reread when a model opens or the saved results change: it may have been updated since.
  const checks = useSavedChecks();
  useEffect(() => { if (model) void load(model); }, [model, checks]);
  return { ...current, saved: model ? current.saved[model] : undefined };
}
