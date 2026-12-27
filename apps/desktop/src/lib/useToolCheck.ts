import { useEffect, useSyncExternalStore } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import type { RuleCheck, ToolCheck, ToolCheckProgress } from "../types";
import { recordUse } from "./lastUsed";
import { refreshSavedChecks, useSavedChecks } from "./useSavedChecks";

interface State<T> {
  /** Model being checked, or null when idle. */
  running: string | null;
  progress: ToolCheckProgress | null;
  failed: { model: string; message: string } | null;
  /** Saved result per model; null once we know there is none for this build. */
  saved: Record<string, T | null>;
}

// Module store, like useQuickMeasure: a check survives the inspector closing.
function checkStore<T>(checkCommand: string, stopCommand: string, savedCommand: string) {
  let state: State<T> = { running: null, progress: null, failed: null, saved: {} };
  const listeners = new Set<() => void>();

  function set(next: Partial<State<T>>) {
    state = { ...state, ...next };
    listeners.forEach((l) => l());
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  async function load(model: string) {
    try {
      const saved = await invoke<T | null>(savedCommand, { model });
      set({ saved: { ...state.saved, [model]: saved } });
    } catch {
      // Ollama is unreachable, so the installed build is unknown: show nothing.
      set({ saved: { ...state.saved, [model]: null } });
    }
  }

  async function start(model: string) {
    if (state.running) return;
    recordUse(model);
    set({ running: model, progress: null, failed: null });
    const onEvent = new Channel<ToolCheckProgress>();
    onEvent.onmessage = (progress) => { if (state.running === model) set({ progress }); };
    try {
      await invoke(checkCommand, { model, onEvent });
      await load(model);
      refreshSavedChecks();
    } catch (e) {
      set({ failed: { model, message: String(e) } });
    }
    set({ running: null, progress: null });
  }

  function stop() {
    invoke(stopCommand).catch(() => {});
  }

  function useCheck(): Omit<State<T>, "saved">;
  function useCheck(model: string): Omit<State<T>, "saved"> & { saved: T | null | undefined };
  function useCheck(model?: string) {
    const current = useSyncExternalStore(subscribe, () => state);
    // Reread when a model opens or the saved results change: it may have been updated since.
    const checks = useSavedChecks();
    useEffect(() => { if (model) void load(model); }, [model, checks]);
    return { ...current, saved: model ? current.saved[model] : undefined };
  }

  return { start, stop, useCheck };
}

export const { start: startToolCheck, stop: stopToolCheck, useCheck: useToolCheck } =
  checkStore<ToolCheck>("check_tools", "stop_tool_check", "saved_tool_check");
export const { start: startRuleCheck, stop: stopRuleCheck, useCheck: useRuleCheck } =
  checkStore<RuleCheck>("check_rules", "stop_rule_check", "saved_rule_check");
