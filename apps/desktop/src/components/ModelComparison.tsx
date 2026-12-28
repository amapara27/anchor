import { useEffect, useState } from "react";
import type { ComparedPrompt } from "../types";
import { useModels } from "../lib/useModels";
import { useComparison } from "../lib/useComparison";
import { useHardwareProfile } from "../lib/useHardwareProfile";
import { useFitContext } from "../lib/useFitContext";
import { judgeReady, saveComparison, useSavedComparisons } from "../lib/useSavedComparisons";
import { usePromptSets } from "../lib/usePromptSets";
import { formatBytes, tokensPerSecond } from "../lib/format";
import { recordUse } from "../lib/lastUsed";
import { exportComparison } from "../lib/exportImage";
import { ModelPicker } from "./ModelPicker";
import { ComparisonPane } from "./ComparisonPane";
import { keyboardTaken } from "./JudgedSet";
import { PastComparisons } from "./PastComparisons";
import { PromptSets } from "./PromptSets";
import { Button } from "./ui/Button";
import { PlayIcon } from "./icons";

export function ModelComparison({shown, onBusy}: {/** Whether Compare is on screen; it stays mounted when you leave. */ shown: boolean; onBusy?: (busy: boolean) => void}) {
  const { models, loading } = useModels();
  const { profile } = useHardwareProfile();
  const { slots, started, digests, running, run, stop } = useComparison();
  const context = useFitContext();
  const { list: saved, readyId } = useSavedComparisons();
  const { running: runningSet } = usePromptSets();

  const [mode, setMode] = useState<"one" | "set">("one");
  const [picked, setPicked] = useState(["", ""]);
  const [prompt, setPrompt] = useState("");
  const [saveError, setSaveError] = useState("");

  useEffect(() => { onBusy?.(running); }, [running, onBusy]);
  // A set that finishes while you are here opens at once, unless that would take focus from your typing.
  useEffect(() => { if (readyId && shown && !keyboardTaken()) judgeReady(); }, [readyId]);

  const distinct = picked.every(Boolean) && new Set(picked).size === picked.length;
  const missing = runningSet ? "A prompt set is running."
    : !distinct ? `Choose ${picked.length > 2 ? "three" : "two"} models.`
    : !prompt.trim() ? "Write a prompt." : "";
  // Prompt sets never download, so a pick that isn't installed counts as none there.
  const installed = models.filter((m) => m.status === "installed");
  const pair = picked.slice(0, 2).map((id) => (installed.some((m) => m.id === id) ? id : ""));
  const allDone = slots.length > 0 && slots.every((s) => s.phase === "done");
  const choice = saved.find((c) => c.id === started?.id)?.prompts[0].choice;

  const hardware = [profile?.chip ?? profile?.model_name, profile?.memory_bytes ? formatBytes(profile.memory_bytes) : null]
    .filter(Boolean)
    .join(" · ");

  // Record use once per completed comparison: feeds Disk Usage's last-used column.
  useEffect(() => {
    if (allDone) started?.models.forEach(recordUse);
  }, [allDone, started]);

  const choose = (choice: ComparedPrompt["choice"]) => {
    if (!started || !digests) return;
    setSaveError("");
    saveComparison({
      id: started.id,
      created_ms: started.created_ms,
      set_name: null,
      models: started.models.map((model, i) => ({ model, digest: digests[i] })),
      prompts: [{ prompt: started.prompt, answers: slots.map((s) => ({ text: s.response ?? "", stats: s.stats ?? {} })), swapped: false, choice }],
    }).catch((e) => setSaveError(String(e)));
  };

  const handleExport = () => {
    if (!started) return;
    void exportComparison({
      answers: slots.map((s, i) => ({
        name: models.find((m) => m.id === started.models[i])?.name ?? started.models[i],
        output: s.response ?? "",
        tok: tokensPerSecond(s.stats),
      })),
      hardware,
    });
  };

  return (
    <div className="flex flex-col gap-6">
      {/* Setup */}
      <div className="comparison-setup">
        <div className="flex flex-col items-stretch gap-4 lg:flex-row lg:items-start">
          {(mode === "set" ? pair : picked).map((id, i) => (
            <ModelPicker
              key={i}
              label={`Model ${"ABC"[i]}`}
              value={id}
              onChange={(next) => setPicked((p) => p.map((old, j) => (j === i ? next : old)))}
              models={mode === "set" ? installed : models}
              disabledIds={picked.filter((_, j) => j !== i)}
              disabled={running || runningSet != null || loading}
            />
          ))}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <div role="group" aria-label="What to run" className="button-group">
            <button aria-pressed={mode === "one"} onClick={() => setMode("one")}>One prompt</button>
            <button aria-pressed={mode === "set"} onClick={() => { setMode("set"); setPicked((p) => p.slice(0, 2)); }}>Prompt set</button>
          </div>
          {mode === "one" && <Button variant="text" disabled={running} onClick={() => setPicked((p) => (p.length > 2 ? p.slice(0, 2) : [...p, ""]))}>
            {picked.length > 2 ? "Remove model C" : "Add a model"}
          </Button>}
        </div>

        {/* Hidden, not removed: a half-written set or prompt survives switching. */}
        <div hidden={mode !== "set"} className="mt-6"><PromptSets picked={pair} busy={running} /></div>
        <div hidden={mode !== "one"} className="mt-4">
          <label
            htmlFor="comparison-prompt"
            className="mb-1.5 block label-caps"
          >
            Prompt
          </label>
          <textarea
            id="comparison-prompt"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            disabled={running}
            rows={3}
            placeholder={`Ask ${picked.length > 2 ? "all three" : "both"} models the same thing…`}
            className="scrollbar-slim w-full resize-y rounded-lg border border-hair bg-inset px-3 py-2.5 text-[13px] text-fg transition-colors placeholder:text-fg-subtle hover:border-hair2 focus:border-hair2 focus:outline-none focus:ring-2 focus:ring-accent-line disabled:opacity-60"
          />

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-fg-subtle">
              Runs one model at a time. Missing models download first.
              <span className="mt-1 block">{picked.length > 2 ? "All three" : "Both"} use the same fixed settings, with randomness off.</span>
            </p>
            {running && <Button variant="ghost" onClick={stop}>Stop comparison</Button>}
            {!running && missing && <p id="comparison-missing" className="ml-auto text-[13px] text-fg-muted">{missing}</p>}
            <Button variant="primary" aria-describedby={missing ? "comparison-missing" : undefined} onClick={() => run(picked, prompt, context)} disabled={running || missing !== ""}>
              {running ? (
                <>
                  <Spinner /> Comparing…
                </>
              ) : (
                <>
                  <PlayIcon className="size-4" /> Run comparison
                </>
              )}
            </Button>
          </div>
        </div>
      </div>

      {/* Results */}
      {mode === "one" && started && (
        <div className="flex flex-col gap-4">
          <div className="flex min-h-8 items-center justify-between">
            <h3 className="text-[15px] font-semibold tracking-tight">Results</h3>
            {allDone && (
              <Button variant="ghost" onClick={handleExport}>
                Export result
              </Button>
            )}
          </div>
          <div className={"grid gap-4 " + (slots.length > 2 ? "lg:grid-cols-3" : "lg:grid-cols-2")}>
            {slots.map((state, i) => (
              <ComparisonPane key={i} slotLabel={"ABC"[i]} id={started.models[i]} model={models.find((m) => m.id === started.models[i])} state={state} />
            ))}
          </div>

          {allDone && digests && (
            <div role="group" aria-label="Which answer is better?" className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <h3 className="text-[13px] font-medium text-fg">Which answer is better?</h3>
              <div className="button-group">
                {slots.map((_, i) => {
                  const slot = (["a", "b", "c"] as const)[i];
                  return <button key={slot} aria-pressed={choice === slot} onClick={() => choose(slot)}>Answer {"ABC"[i]}</button>;
                })}
                <button aria-pressed={choice === "same"} onClick={() => choose("same")}>About the same</button>
              </div>
              <span className="text-xs text-fg-subtle">{choice ? "Saved in Past comparisons." : "Your choice saves this comparison."}</span>
              {saveError && <p role="alert" className="text-[13px] text-danger">{saveError}</p>}
            </div>
          )}
        </div>
      )}

      <PastComparisons shown={shown} />
    </div>
  );
}

function Spinner() {
  return (
    <span
      className="size-4 animate-spin rounded-full border-2 border-hair2 border-t-current"
      aria-hidden
    />
  );
}
