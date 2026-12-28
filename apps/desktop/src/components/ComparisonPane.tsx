import type { GenerationStats, LibraryModel } from "../types";
import type { SlotState } from "../lib/useComparison";
import { formatBytes, formatDuration, formatTokSec, tokensPerSecond } from "../lib/format";
import { WarningIcon } from "./icons";
import { ProgressTrack } from "./DownloadProgressBar";
import { Meta } from "./PageHeader";
import { Markdown } from "./ui/Markdown";

interface ComparisonPaneProps {
  /** "A" / "B" / "C" — shown as an eyebrow so the panes are distinguishable. */
  slotLabel: string;
  id: string;
  /** The library entry, when the model is still in it. */
  model?: LibraryModel;
  state: SlotState;
}

export function ComparisonPane({ slotLabel, id, model, state }: ComparisonPaneProps) {
  return (
    <div className="flex min-h-40 min-w-0 flex-col border-t border-hair pt-4">
      {/* Header: name + phase chip */}
      <div className="flex items-center gap-3">
        <div className="flex min-w-0 flex-1 items-baseline gap-2.5">
          <span className="data shrink-0 rounded border border-hair px-1.5 text-[11px] text-fg-muted">{slotLabel}</span>
          <h3 className="truncate text-[14px] font-semibold tracking-tight text-fg">{model?.name ?? id}</h3>
          {model && <span className="data truncate text-[11px] text-fg-subtle">{id}</span>}
        </div>
        <PhaseChip phase={state.phase} />
      </div>

      {/* Body */}
      <div
        className="scrollbar-slim mt-4 min-h-0 flex-1 overflow-y-auto"
        aria-live="polite"
      >
        <PaneBody state={state} />
      </div>

      {(state.stats?.done_reason === "length" || (state.phase === "failed" && state.buffer)) && <CutOff />}
      {state.phase === "done" && state.stats && <Numbers stats={state.stats} />}
    </div>
  );
}

/** An answer as Try shows it. */
export function AnswerText({ text }: { text: string }) {
  return <div className="break-words">{text ? <Markdown>{text}</Markdown> : <p className="text-sm text-fg-subtle">(empty response)</p>}</div>;
}

/** Marks an answer that stopped at a limit, or was stopped. */
export function CutOff() {
  return <p className="mt-4 text-[12px] text-warn">This answer was cut off</p>;
}

function PaneBody({ state }: { state: SlotState }) {
  if (state.phase === "failed") {
    return (
      <div className="flex flex-col gap-4">
        {state.buffer && <AnswerText text={state.buffer} />}
        {/* A stopped answer needs no error beside its text. */}
        {!(state.buffer && state.error === "cancelled") && (
          <div className="flex items-start gap-2 text-sm text-danger">
            <WarningIcon className="mt-0.5 size-4 shrink-0" />
            <div>
              <p className="font-medium">Couldn’t complete</p>
              <p className="mt-0.5 text-danger/80">{state.error}</p>
            </div>
          </div>
        )}
      </div>
    );
  }

  if (state.phase === "downloading") {
    return <DownloadProgress pull={state.pull} />;
  }

  // A completed pane need not wait for the other models.
  if (state.phase === "done") {
    return <AnswerText text={state.response ?? ""} />;
  }

  if (state.buffer) return <AnswerText text={state.buffer} />;
  if (state.phase === "queued") return <p className="text-sm text-fg-muted">Waiting for its turn…</p>;
  return <GeneratingState />;
}

function GeneratingState() {
  return (
    <div className="flex h-full flex-col justify-center gap-3 py-6">
      <div className="flex items-center gap-2 text-[13px] text-fg-muted">
        <span className="size-1.5 animate-pulse-dot rounded-full bg-accent" aria-hidden />
        Generating…
      </div>
      <div className="space-y-2">
        <div className="shimmer h-3 w-11/12 rounded bg-inset" />
        <div className="shimmer h-3 w-4/5 rounded bg-inset" />
        <div className="shimmer h-3 w-2/3 rounded bg-inset" />
      </div>
    </div>
  );
}

function DownloadProgress({ pull }: { pull?: SlotState["pull"] }) {
  const total = pull?.total ?? 0;
  const completed = pull?.completed ?? 0;
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
  const label = pull?.status ?? "Downloading…";
  return (
    <div className="flex h-full flex-col justify-center gap-2 py-6">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium capitalize text-fg-muted">{label}</span>
        {total > 0 && (
          <span className="data text-fg-subtle">
            {formatBytes(completed)} / {formatBytes(total)}
          </span>
        )}
      </div>
      <ProgressTrack pct={pct} />
    </div>
  );
}

/** The measurements of one answer, as one line under it. */
export function Numbers({ stats }: { stats: GenerationStats }) {
  return (
    <div className="meta mt-4 gap-x-3.5! text-[12px]!">
      <Meta k="Decode speed" title="How fast it writes">{formatTokSec(tokensPerSecond(stats))}</Meta>
      <Meta k="First token" title="How long until it starts">{stats.ttft_ms == null ? "—" : `${Math.round(stats.ttft_ms)} ms`}</Meta>
      <Meta k="Total">{formatDuration(stats.total_duration_ns)}</Meta>
      <Meta k="Tokens" title="Prompt → answer">{`${stats.prompt_eval_count ?? "—"}→${stats.eval_count ?? "—"}`}</Meta>
    </div>
  );
}

const PHASE_META: Record<SlotState["phase"], { label: string; cls: string }> = {
  idle: { label: "Idle", cls: "text-fg-subtle" },
  queued: { label: "Queued", cls: "text-fg-muted" },
  downloading: { label: "Downloading", cls: "text-accent-text" },
  loading: { label: "Loading", cls: "text-accent-text" },
  generating: { label: "Generating", cls: "text-accent-text" },
  done: { label: "Done", cls: "text-ok" },
  failed: { label: "Failed", cls: "text-danger" },
};

function PhaseChip({ phase }: { phase: SlotState["phase"] }) {
  const meta = PHASE_META[phase];
  return (
    <span className={"flex items-center gap-1.5 text-[12px] " + meta.cls}>
      <span className={"size-1.5 rounded-full bg-current" + (["downloading", "loading", "generating"].includes(phase) ? " animate-pulse-dot" : "")} aria-hidden />
      <span className="text-fg-muted">{meta.label}</span>
    </span>
  );
}
