import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { RunningModel } from "../types";

/** Poll interval, matching the menu-bar tray's — this is the same question. */
const POLL_MS = 5_000;

/** A prompt Ollama cut to fit the loaded context, mirrored from `anchor_hub::prompt_cut::PromptCut`. */
interface LoggedCut {
  /** RFC 3339, as Ollama logged it. */
  at: string;
  prompt_tokens: number;
  kept_tokens: number;
}

export interface PromptCut extends LoggedCut {
  /** The log doesn't name the model, so this is set only when there was one candidate. */
  model: string | null;
}

interface State {
  models: RunningModel[];
  /** Every cut seen since launch, oldest first. */
  cuts: PromptCut[];
  /** The latest cut, until it is dismissed. */
  notice: PromptCut | null;
}

// Module store, like useToolCheck: the title bar, inspector and Try share one poll,
// and each cut is handed out by the backend only once.
let state: State = { models: [], cuts: [], notice: null };
const listeners = new Set<() => void>();
let timer: number | undefined;

function set(next: Partial<State>) {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
}

async function refresh() {
  const [models, logged] = await Promise.all([
    invoke<RunningModel[]>("running_models").catch(() => [] as RunningModel[]),
    invoke<LoggedCut[]>("prompt_cuts").catch(() => [] as LoggedCut[]),
  ]);
  if (logged.length === 0) return set({ models });
  // After a pause in polling, what is loaded now says nothing about an older cut.
  const cuts = logged.map((cut) => ({
    ...cut,
    model: models.length === 1 && Date.now() - Date.parse(cut.at) < 2 * POLL_MS ? models[0].name : null,
  }));
  set({ models, cuts: [...state.cuts, ...cuts], notice: cuts[cuts.length - 1] });
}

function tick() {
  void refresh();
  timer = window.setTimeout(tick, POLL_MS);
}

// Restart immediately on becoming visible so the readout is never stale on
// the frame the user looks at it.
function onVisibility() {
  window.clearTimeout(timer);
  if (!document.hidden) tick();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    document.addEventListener("visibilitychange", onVisibility);
    onVisibility();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    document.removeEventListener("visibilitychange", onVisibility);
    window.clearTimeout(timer);
  };
}

/** Evicts one model's weights, then refreshes so the strip settles fast. */
async function unload(model: string) {
  // Optimistic: the row goes immediately; the refresh is the truth.
  set({ models: state.models.filter((m) => m.name !== model) });
  await invoke("unload_model", { model }).catch(() => {});
  void refresh();
}

async function unloadAll() {
  const loaded = state.models.map((m) => m.name);
  set({ models: [] });
  // Sequential: each unload is a tiny request, and firing N at once against a
  // server that's mid-generation buys nothing.
  for (const name of loaded) await invoke("unload_model", { model: name }).catch(() => {});
  void refresh();
}

const dismissNotice = () => set({ notice: null });

/**
 * What Ollama currently has loaded in memory, polled from `/api/ps`, and the
 * prompts it cut, from its log.
 *
 * Polling stops while the window is hidden: residency only changes because of
 * something the user or a running turn did, and a backgrounded app hitting the
 * server forever is the kind of thing people notice in Activity Monitor.
 * `running_models` never starts the server, so a poll can't resurrect one the
 * user deliberately stopped.
 */
export function useResidency() {
  const { models, cuts, notice } = useSyncExternalStore(subscribe, () => state);
  const residentBytes = models.reduce((sum, m) => sum + (m.size ?? 0), 0);
  return { models, cuts, notice, residentBytes, unload, unloadAll, dismissNotice };
}
