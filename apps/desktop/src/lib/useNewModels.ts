import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { LibraryEntry, LibraryTag } from "../types";

export interface NewModel { name: string; description: string; tags: LibraryTag[] }

interface State {
  on: boolean;
  checkedMs: number;
  /** Every library name seen so far, and how long the last good list was. */
  seen: string[];
  listed: number;
  /** New since an earlier check and not dismissed. Fit is judged when shown. */
  found: NewModel[];
}

const KEY = "anchor.newModels";
const DAY_MS = 24 * 60 * 60 * 1000;
const EMPTY: State = { on: true, checkedMs: 0, seen: [], listed: 0, found: [] };

let raw: string | null = null;
let parsed = EMPTY;
const listeners = new Set<() => void>();

function read(): State {
  try {
    const next = localStorage.getItem(KEY);
    if (next !== raw) {
      parsed = { ...EMPTY, ...JSON.parse(next ?? "{}") };
      raw = next;
    }
  } catch {
    // Unreadable storage: keep what is in memory.
  }
  return parsed;
}

function write(patch: Partial<State>) {
  parsed = { ...read(), ...patch };
  try {
    raw = JSON.stringify(parsed);
    localStorage.setItem(KEY, raw);
  } catch {
    // Storage may be unavailable; the choice stays in-memory.
  }
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Looks for names that weren't in the library before, at most once a day. */
async function check() {
  const { on, checkedMs } = read();
  if (!on || Date.now() - checkedMs < DAY_MS) return;
  write({ checkedMs: Date.now() });
  const list = await invoke<LibraryEntry[]>("list_library", { refresh: false });
  // A short list means the page changed: keeping it would make everything look new next time.
  if (!list.length || list.length < read().listed * 0.8) return;
  const seen = new Set(read().seen);
  // The first check only records.
  const fresh = seen.size ? list.filter((e) => !seen.has(e.name)) : [];
  const found: NewModel[] = [];
  const retry = new Set<string>();
  for (const { name, description, capabilities, sizes } of fresh) {
    if (capabilities.includes("embedding") || !sizes.length) continue;
    const all = await invoke<LibraryTag[]>("library_tags", { name }).catch(() => []);
    // No tags means the page couldn't be read, so it stays unseen for the next check.
    if (!all.length) retry.add(name);
    const tags = all.filter((t) => sizes.some((s) => t.tag === `${name}:${s}`));
    if (tags.length) found.push({ name, description, tags });
  }
  for (const e of list) if (!retry.has(e.name)) seen.add(e.name);
  write({ seen: [...seen], listed: list.length, found: [...read().found, ...found] });
}

/** New library models; looks for them when `ready`. A failed check stays silent. */
export function useNewModels(ready: boolean) {
  const { on, found } = useSyncExternalStore(subscribe, read);
  useEffect(() => {
    if (ready) void check().catch(() => {});
  }, [ready]);
  return {
    found: on ? found : [],
    dismiss: (names: string[]) => write({ found: read().found.filter((m) => !names.includes(m.name)) }),
  };
}

/** The Settings switch. */
export function useNewModelsSwitch() {
  const { on } = useSyncExternalStore(subscribe, read);
  return [on, (next: boolean) => write({ on: next })] as const;
}
