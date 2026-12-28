import { useSyncExternalStore } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import type { PromptSet, ToolCheckProgress } from "../types";
import { recordUse } from "./lastUsed";
import { openComparison, refreshComparisons } from "./useSavedComparisons";

interface State {
  sets: PromptSet[];
  /** Name of the set being run, or null when idle. */
  running: string | null;
  progress: ToolCheckProgress | null;
  error: string;
}

// Module store, like useToolCheck: a run survives leaving the page.
let state: State = { sets: [], running: null, progress: null, error: "" };
let started = false;
const listeners = new Set<() => void>();

function set(next: Partial<State>) {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
}

async function refresh() {
  set({ sets: await invoke<PromptSet[]>("list_prompt_sets") });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!started) {
    started = true;
    refresh().catch(() => { started = false; }); // Tried again when Compare opens.
  }
  return () => { listeners.delete(listener); };
}

export async function savePromptSet(promptSet: PromptSet) {
  await invoke("save_prompt_set", { set: promptSet });
  await refresh();
}

export async function deletePromptSet(id: string) {
  await invoke("delete_prompt_set", { id });
  await refresh();
}

/** Runs a set on two models and opens its answers to be judged. */
export async function runPromptSet(promptSet: PromptSet, models: string[], numCtx: number) {
  if (state.running) return;
  models.forEach(recordUse);
  set({ running: promptSet.name, progress: null, error: "" });
  const onEvent = new Channel<ToolCheckProgress>();
  onEvent.onmessage = (progress) => { if (state.running) set({ progress }); };
  try {
    // Null means stopped, which keeps nothing.
    const id = await invoke<string | null>("run_prompt_set", { set: promptSet, models, numCtx, onEvent });
    if (id) {
      await refreshComparisons();
      openComparison(id);
    }
  } catch (e) {
    set({ error: String(e) });
  }
  set({ running: null, progress: null });
}

export function stopPromptSet() {
  invoke("stop_comparison").catch(() => {});
}

/** "Prompt 7 of 20, model 1 of 2": `done` counts the answers of both models. */
export function progressText(progress: ToolCheckProgress | null) {
  if (!progress) return "Starting…";
  const prompts = progress.total / 2;
  return `Prompt ${(progress.done % prompts) + 1} of ${prompts}, model ${progress.done < prompts ? 1 : 2} of 2`;
}

export function usePromptSets(): State {
  return useSyncExternalStore(subscribe, () => state);
}
