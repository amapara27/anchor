import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { SavedChecks } from "../types";

export const OUTDATED = "This model has been updated since it was last checked.";

// Saved tool-call checks and long-prompt waits of the installed builds, keyed by model id.
let byModel: Record<string, SavedChecks> = {};
let started = false;
const listeners = new Set<() => void>();

/** Re-reads them; call when a check finishes or the installed list changes. */
export function refreshSavedChecks() {
  invoke<Record<string, SavedChecks>>("saved_checks")
    .then((checks) => {
      byModel = checks;
      listeners.forEach((l) => l());
    })
    .catch(() => {}); // Ollama unreachable: keep what is shown until the next refresh.
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!started) {
    started = true;
    refreshSavedChecks();
  }
  return () => listeners.delete(listener);
}

/** Saved results by model id. */
export function useSavedChecks(): Record<string, SavedChecks> {
  return useSyncExternalStore(subscribe, () => byModel);
}
