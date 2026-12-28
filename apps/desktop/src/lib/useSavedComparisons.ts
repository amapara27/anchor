import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Comparison } from "../types";

// Saved comparisons, newest first. Module store, like useSavedChecks.
interface State {
  list: Comparison[];
  /** The one being read. */
  openId: string | null;
  /** A finished prompt set nobody has opened yet. */
  readyId: string | null;
  /** Bring the open one into view as soon as Compare is on screen. */
  bring: boolean;
}
let state: State = { list: [], openId: null, readyId: null, bring: false };
let started = false;
const listeners = new Set<() => void>();

function set(next: Partial<State>) {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
}

export async function refreshComparisons() {
  set({ list: await invoke<Comparison[]>("list_comparisons") });
}

export function openComparison(openId: string | null) {
  set({ openId, bring: false, readyId: openId === state.readyId ? null : state.readyId });
}

/** Marks a finished prompt set as ready to judge; null dismisses it. */
export function setReady(readyId: string | null) {
  set({ readyId });
}

/** Opens the finished set and brings it into view. */
export function judgeReady() {
  if (state.readyId) set({ openId: state.readyId, readyId: null, bring: true });
}

export function broughtComparison() {
  set({ bring: false });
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

export function useSavedComparisons() {
  return useSyncExternalStore(subscribe, () => state);
}
