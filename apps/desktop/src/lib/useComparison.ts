import { useCallback, useEffect, useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import type { CompareEvent, GenerationStats, PullProgress } from "../types";

/** Lifecycle of one model's run, frontend-side. Adds "downloading" (driven by
 * pull events) and "idle" to the backend's `Phase`. */
export type SlotPhase =
  | "idle"
  | "queued"
  | "downloading"
  | "loading"
  | "generating"
  | "done"
  | "failed";

export interface SlotState {
  phase: SlotPhase;
  /** Real download progress while the model is being pulled. */
  pull?: PullProgress;
  /** Tokens accumulated as they stream. */
  buffer: string;
  /** Final response text once the slot completes. */
  response?: string;
  stats?: GenerationStats;
  error?: string;
}

/** What a run was started with: the pickers and the prompt can change afterwards. */
export interface ComparisonRun {
  id: string;
  created_ms: number;
  models: string[];
  prompt: string;
}

const QUEUED: SlotState = { phase: "queued", buffer: "" };

/** A slot has nothing left to do. */
function isTerminal(phase: SlotPhase): boolean {
  return phase === "done" || phase === "failed";
}

/** Fold one streamed `CompareEvent` into the per-slot state. */
function applyEvent(slots: SlotState[], event: CompareEvent): SlotState[] {
  const index = "abc".indexOf(event.slot);
  const cur = slots[index];
  let next: SlotState;
  switch (event.kind) {
    case "pull":
      next = { ...cur, phase: "downloading", pull: event.progress };
      break;
    case "status":
      // Leaving the download phase: drop the stale pull progress.
      next = { ...cur, phase: event.phase, pull: undefined };
      break;
    case "token":
      next = { ...cur, buffer: cur.buffer + event.text };
      break;
    case "result":
      next = { ...cur, phase: "done", response: event.response, stats: event.stats };
      break;
    case "failed":
      next = { ...cur, phase: "failed", error: event.message };
      break;
  }
  return slots.map((slot, i) => (i === index ? next : slot));
}

/**
 * Owns a single Model Comparison run: wires a Tauri `Channel` and reduces streamed
 * events into per-slot state. Mirrors `useModels`'s channel idiom; a `runId` ref
 * drops late events from a previous run.
 */
export function useComparison() {
  const [slots, setSlots] = useState<SlotState[]>([]);
  const [started, setStarted] = useState<ComparisonRun | null>(null);
  /** The exact builds that answered; null until the whole run has ended. */
  const [digests, setDigests] = useState<(string | null)[] | null>(null);
  const [running, setRunning] = useState(false);
  const runId = useRef(0);

  const run = useCallback((models: string[], prompt: string, numCtx: number) => {
    const myRun = ++runId.current;
    setSlots(models.map(() => QUEUED));
    setStarted({ id: crypto.randomUUID(), created_ms: Date.now(), models, prompt });
    setDigests(null);
    setRunning(true);

    const channel = new Channel<CompareEvent>();
    channel.onmessage = (event) => {
      if (runId.current !== myRun) return; // stale run — ignore
      setSlots((s) => applyEvent(s, event));
    };

    invoke<(string | null)[]>("compare_models", { models, prompt, numCtx, onEvent: channel }).then((found) => {
      if (runId.current === myRun) setDigests(found);
    }).catch((e) => {
      if (runId.current !== myRun) return;
      // Command-level failure (e.g. Ollama unreachable): fail whichever slots
      // haven't already reported a per-slot result.
      setSlots((s) => s.map((slot) => (isTerminal(slot.phase) ? slot : { ...slot, phase: "failed", error: String(e) })));
      setRunning(false);
    });
  }, []);

  // Every model finished → stop running.
  useEffect(() => {
    if (running && slots.every((s) => isTerminal(s.phase))) setRunning(false);
  }, [running, slots]);

  const stop = useCallback(() => { void invoke("stop_comparison").catch(e => {
    setSlots(s => s.map((slot, i) => i === s.length - 1 ? {...slot, error: String(e)} : slot));
  }); }, []);
  return { slots, started, digests, running, run, stop };
}
