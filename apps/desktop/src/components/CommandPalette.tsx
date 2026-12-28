import { useEffect, useMemo, useRef, useState } from "react";
import type { ModelsTab, Tab } from "../types";
import { useModels } from "../lib/useModels";
import { CornerDownLeftIcon, SearchIcon } from "./icons";
import { Dialog } from "./ui/Dialog";

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onNavigate: (tab: Tab, modelsTab?: ModelsTab) => void;
  /** Jump to a model: switch to the library and open its detail drawer. */
  onJumpToModel: (id: string) => void;
}

interface Command {
  id: string;
  label: string;
  hint?: string;
  run: () => void;
}

// The sidebar's pages under its own labels, with the three Find sources after Explore.
const PAGES: { tab: Tab; label: string; sub?: ModelsTab }[] = [
  { tab: "models", label: "Explore", sub: "installed" },
  { tab: "models", label: "Find: Suggested", sub: "discover" },
  { tab: "models", label: "Find: Ollama library", sub: "browse" },
  { tab: "models", label: "Find: Hugging Face", sub: "huggingface" },
  { tab: "benchmarks", label: "Benchmark" },
  { tab: "chat", label: "Try" },
  { tab: "models", label: "Compare", sub: "compare" },
  { tab: "storage", label: "Storage" },
  { tab: "settings", label: "Settings" },
];

/** ⌘K fuzzy launcher: jump to a model or open any page. */
export function CommandPalette({ open, onClose, onNavigate, onJumpToModel }: CommandPaletteProps) {
  const { models } = useModels();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  const commands = useMemo<Command[]>(() => {
    const pages: Command[] = PAGES.map((p) => ({
      id: `page:${p.tab}:${p.sub ?? ""}`,
      label: p.label,
      hint: "Page",
      run: () => onNavigate(p.tab, p.sub),
    }));
    const modelCmds = (installed: boolean): Command[] => models
      .filter((m) => (m.status === "installed") === installed)
      .map((m) => ({
        id: `model:${m.id}`,
        label: m.name,
        hint: installed ? "Installed" : "Not installed",
        run: () => onJumpToModel(m.id),
      }));
    return [...pages, ...modelCmds(true), ...modelCmds(false)];
  }, [models, onNavigate, onJumpToModel]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return commands
      .map((c) => ({ c, score: fuzzy(q, c.label) }))
      .filter((r): r is { c: Command; score: number } => r.score !== null)
      .sort((a, b) => b.score - a.score)
      .map((r) => r.c);
  }, [commands, query]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActive(0);
    }
  }, [open]);

  useEffect(() => setActive(0), [query]);

  // Keep the row Return would run in view.
  useEffect(() => {
    listRef.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active, query]);

  if (!open) return null;

  const run = (i: number) => {
    const cmd = filtered[i];
    if (!cmd) return;
    cmd.run();
    onClose();
  };

  return (
    <Dialog label="Command palette" onClose={onClose} className="items-start pt-[15vh]">
      <div
        className="relative flex w-full max-w-lg flex-col overflow-hidden rounded-[var(--radius-card)] border border-hair2 bg-surface shadow-(--shadow-overlay)"
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setActive((a) => Math.min(a + 1, filtered.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((a) => Math.max(a - 1, 0));
          } else if (e.key === "Enter") {
            e.preventDefault();
            run(active);
          }
        }}
      >
        <div className="flex items-center gap-2.5 border-b border-hair px-4">
          <SearchIcon className="size-4 shrink-0 text-fg-subtle" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Jump to a page or model…"
            aria-label="Command palette search"
            className="w-full bg-transparent py-3.5 text-sm text-fg placeholder:text-fg-subtle focus:outline-none"
          />
        </div>

        <ul ref={listRef} className="scrollbar-slim max-h-80 overflow-y-auto py-1.5">
          {filtered.length === 0 ? (
            <li className="px-4 py-6 text-center text-sm text-fg-subtle">No matches</li>
          ) : (
            filtered.map((c, i) => (
              <li key={c.id}>
                <button
                  type="button"
                  // WebKit also sends this when the list scrolls under a still pointer.
                  onMouseMove={(e) => (e.movementX || e.movementY) && setActive(i)}
                  onFocus={() => setActive(i)}
                  onClick={() => run(i)}
                  className={[
                    "flex w-full items-center gap-3 px-4 py-2 text-left transition-colors duration-150 ease-out",
                    i === active ? "bg-raised" : "",
                  ].join(" ")}
                >
                  <span className="data min-w-0 flex-1 truncate text-sm text-fg">{c.label}</span>
                  {c.hint && <span className="data shrink-0 text-[11px] text-fg-subtle">{c.hint}</span>}
                  {i === active && <CornerDownLeftIcon className="size-3.5 shrink-0 text-fg-subtle" />}
                </button>
              </li>
            ))
          )}
        </ul>
      </div>
    </Dialog>
  );
}

/**
 * Subsequence fuzzy score: higher is better, null when `text` doesn't contain
 * `query`'s chars in order. Empty query keeps everything (score 0).
 * ponytail: naive greedy match — fine for a few hundred commands.
 */
function fuzzy(query: string, text: string): number | null {
  if (!query) return 0;
  const t = text.toLowerCase();
  let ti = 0;
  let score = 0;
  let streak = 0;
  for (const ch of query) {
    const idx = t.indexOf(ch, ti);
    if (idx === -1) return null;
    streak = idx === ti ? streak + 1 : 0;
    score += idx === ti ? 2 + streak : -Math.min(idx - ti, 3);
    ti = idx + 1;
  }
  return score;
}
