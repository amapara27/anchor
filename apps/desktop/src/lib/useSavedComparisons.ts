import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Comparison } from "../types";

// Saved comparisons, newest first. Module store, like useSavedChecks.
let list: Comparison[] = [];
let started = false;
const listeners = new Set<() => void>();

function set(next: Comparison[]) {
  list = next;
  listeners.forEach((l) => l());
}

export async function refreshComparisons() {
  set(await invoke<Comparison[]>("list_comparisons"));
}

/** Saves a comparison, replacing an earlier save of the same one. */
export async function saveComparison(comparison: Comparison) {
  await invoke("save_comparison", { comparison });
  await refreshComparisons();
}

export async function deleteComparison(id: string) {
  await invoke("delete_comparison", { id });
  await refreshComparisons();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!started) {
    started = true;
    refreshComparisons().catch(() => { started = false; }); // Tried again when Compare opens next.
  }
  return () => { listeners.delete(listener); };
}

export function useSavedComparisons(): Comparison[] {
  return useSyncExternalStore(subscribe, () => list);
}
