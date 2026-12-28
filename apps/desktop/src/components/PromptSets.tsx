import { useState } from "react";
import type { PromptSet } from "../types";
import { useModels } from "../lib/useModels";
import { useFitContext } from "../lib/useFitContext";
import { deletePromptSet, runPromptSet, savePromptSet, progressText, stopPromptSet, usePromptSets } from "../lib/usePromptSets";
import { Button } from "./ui/Button";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { ModelSelect } from "./ui/ModelSelect";

const MAX_PROMPTS = 20;
const FIELD = "w-full rounded-lg border border-hair bg-inset px-3 py-2 text-[13px] text-fg transition-colors placeholder:text-fg-subtle hover:border-hair2 focus:border-hair2 focus:outline-none focus:ring-2 focus:ring-accent-line";

/** A person's own prompts, run on two models and judged with the names hidden. */
export function PromptSets({ busy }: { busy: boolean }) {
  const { models } = useModels();
  const context = useFitContext();
  const { sets, running, progress, error } = usePromptSets();
  const [draft, setDraft] = useState<PromptSet | null>(null);
  const [picked, setPicked] = useState(["", ""]);
  const [removing, setRemoving] = useState<PromptSet | null>(null);
  const [saveError, setSaveError] = useState("");
  const installed = models.filter(m => m.status === "installed");
  const ready = picked.every(Boolean) && picked[0] !== picked[1];
  const attempt = (work: Promise<void>) => { setSaveError(""); return work.catch(e => setSaveError(String(e))); };

  return <section aria-label="Prompt sets" className="flex flex-col gap-3 border-t border-hair pt-6">
    <div className="flex items-center justify-between gap-3">
      <h3 className="text-[15px] font-semibold tracking-tight">Prompt sets</h3>
      {!draft && <Button onClick={() => setDraft({ id: crypto.randomUUID(), name: "", prompts: [""] })}>New set</Button>}
    </div>
    <p className="text-[13px] text-fg-muted">Run your own prompts on two models, then pick the better answers without seeing which model wrote them.</p>
    {(saveError || error) && <p role="alert" className="text-[13px] text-danger">{saveError || error}</p>}

    {draft && <Editor draft={draft} onChange={setDraft} onCancel={() => setDraft(null)} onSave={done => void attempt(savePromptSet(done).then(() => setDraft(null)))} />}

    {sets.length > 0 && <>
      <div className="flex flex-col gap-4 lg:flex-row">{["First model", "Second model"].map((label, i) => <div key={label} className="min-w-0 flex-1">
        <ModelSelect label={label} ariaLabel={label} value={picked[i]} models={installed} disabledIds={[picked[1 - i]]} disabled={running != null}
          onChange={id => setPicked(p => p.map((old, j) => j === i ? id : old))} />
      </div>)}</div>
      {running && <p role="status" className="flex items-baseline gap-3 text-[13px] text-fg-muted">{running}: {progressText(progress)}<button onClick={stopPromptSet} className="text-accent-text">Stop</button></p>}
      <ul className="row-list">{sets.map(s => <li key={s.id} className="flex flex-wrap items-center gap-3 border-t border-hair px-4 py-3 first:border-t-0">
        <span className="min-w-0 flex-1 truncate text-[13px]">{s.name}</span>
        <span className="text-[12px] text-fg-muted">{s.prompts.length === 1 ? "1 prompt" : `${s.prompts.length} prompts`}</span>
        <Button aria-label={`Run set ${s.name}`} disabled={!ready || busy || running != null} onClick={() => void runPromptSet(s, picked, context)}>Run set</Button>
        <button aria-label={`Edit ${s.name}`} onClick={() => setDraft(s)} className="text-[12px] text-fg-muted transition-colors hover:text-fg">Edit</button>
        <button aria-label={`Delete ${s.name}`} onClick={() => setRemoving(s)} className="text-[12px] text-fg-muted transition-colors hover:text-fg">Delete</button>
      </li>)}</ul>
    </>}

    <ConfirmDialog open={removing != null} title="Delete prompt set?" body={`The prompts in ${removing?.name} will be deleted from this Mac. Past comparisons keep their own copy.`} confirmLabel="Delete" onCancel={() => setRemoving(null)} onConfirm={() => {
      void attempt(deletePromptSet(removing!.id));
      setRemoving(null);
    }} />
  </section>;
}

function Editor({ draft, onChange, onCancel, onSave }: { draft: PromptSet; onChange: (draft: PromptSet) => void; onCancel: () => void; onSave: (done: PromptSet) => void }) {
  const { name, prompts } = draft;
  const filled = prompts.filter(p => p.trim());
  const setPrompts = (next: string[]) => onChange({ ...draft, prompts: next });
  return <div role="group" aria-label="Edit prompt set" className="flex flex-col gap-3 rounded-card border border-hair p-4">
    <input aria-label="Set name" placeholder="Name" value={name} onChange={e => onChange({ ...draft, name: e.target.value })} className={FIELD} />
    <p className="text-xs text-fg-muted">To add several prompts at once, paste them with a line of --- between them.</p>
    {prompts.map((prompt, i) => <div key={i} className="flex items-start gap-3">
      <textarea aria-label={`Prompt ${i + 1}`} rows={2} value={prompt} className={FIELD + " scrollbar-slim resize-y"}
        onChange={e => setPrompts(prompts.map((old, j) => j === i ? e.target.value : old))}
        onPaste={e => {
          const parts = e.clipboardData.getData("text").split(/^[ \t]*---[ \t]*$/m).map(p => p.trim()).filter(Boolean);
          if (parts.length < 2) return;
          e.preventDefault();
          setPrompts([...prompts.slice(0, prompt.trim() ? i + 1 : i), ...parts, ...prompts.slice(i + 1)]);
        }} />
      {prompts.length > 1 && <button aria-label={`Remove prompt ${i + 1}`} onClick={() => setPrompts(prompts.filter((_, j) => j !== i))} className="pt-2 text-[12px] text-fg-muted transition-colors hover:text-fg">Remove</button>}
    </div>)}
    {filled.length > MAX_PROMPTS && <p role="alert" className="text-[13px] text-warn">A set holds up to {MAX_PROMPTS} prompts. This one has {filled.length}.</p>}
    <div className="flex flex-wrap items-center gap-2">
      <Button disabled={prompts.length >= MAX_PROMPTS} onClick={() => setPrompts([...prompts, ""])}>Add a prompt</Button>
      <span className="flex-1" />
      <Button variant="text" onClick={onCancel}>Cancel</Button>
      <Button disabled={!name.trim() || filled.length === 0 || filled.length > MAX_PROMPTS} onClick={() => onSave({ ...draft, name: name.trim(), prompts: filled })}>Save set</Button>
    </div>
  </div>;
}
