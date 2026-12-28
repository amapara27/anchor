import { useState } from "react";
import type { ComparedPrompt, Comparison } from "../types";
import { deleteComparison, openComparison, useSavedComparisons } from "../lib/useSavedComparisons";
import { formatRelativeTime } from "../lib/format";
import { ComparisonPane } from "./ComparisonPane";
import { JudgedSet, judgeSet } from "./JudgedSet";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { ChevronRightIcon } from "./icons";

const choiceText = (models: Comparison["models"], choice: ComparedPrompt["choice"]) =>
  choice === "same" ? "About the same" : choice ? `You preferred ${models["abc".indexOf(choice)].model}` : "";

/** Models and outcome of one row. A set names its models only once every prompt is judged. */
function summary(c: Comparison) {
  const left = c.prompts.filter(p => !p.choice).length;
  if (left) return `Names hidden, ${c.prompts.length - left} of ${c.prompts.length} judged`;
  return `${c.models.map(m => m.model).join(", ")} · ${c.set_name ? judgeSet(c).verdict : choiceText(c.models, c.prompts[0].choice)}`;
}

export function PastComparisons({ shown }: { shown: boolean }) {
  const { list, openId, bring } = useSavedComparisons();
  const [removing, setRemoving] = useState<string | null>(null);
  const [error, setError] = useState("");
  if (list.length === 0) return null;
  return <section aria-label="Past comparisons" className="flex flex-col gap-3">
    <h3 className="text-[15px] font-semibold tracking-tight">Past comparisons</h3>
    {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
    <ul className="row-list">{list.map(c => {
      const open = openId === c.id;
      return <li key={c.id} className="border-t border-hair px-4 py-3 first:border-t-0">
        <div className="flex items-center gap-3">
          <button aria-expanded={open} onClick={() => openComparison(open ? null : c.id)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
            <ChevronRightIcon className={"size-3.5 shrink-0 text-fg-subtle transition-transform " + (open ? "rotate-90" : "")} />
            <span className="flex min-w-0 flex-col gap-1">
              <span className="truncate text-[13px] text-fg">{c.set_name ?? c.prompts[0].prompt}</span>
              <span className="text-[12px] wrap-anywhere text-fg-muted">{summary(c)} · {formatRelativeTime(c.created_ms)}</span>
            </span>
          </button>
          <button onClick={() => setRemoving(c.id)} className="shrink-0 text-[12px] text-fg-muted transition-colors hover:text-fg">Delete</button>
        </div>
        {open && c.set_name && <JudgedSet comparison={c} bring={bring && shown} />}
        {open && !c.set_name && <div className="mt-4 flex flex-col gap-4">
          <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{c.prompts[0].prompt}</p>
          <div className={"grid gap-4 " + (c.models.length > 2 ? "lg:grid-cols-3" : "lg:grid-cols-2")}>
            {c.prompts[0].answers.map((a, i) => <ComparisonPane key={i} slotLabel={"ABC"[i]} id={c.models[i].model} state={{ phase: "done", buffer: "", response: a.text, stats: a.stats }} />)}
          </div>
        </div>}
      </li>;
    })}</ul>
    <ConfirmDialog open={removing != null} title="Delete comparison?" body="The answers and your choice will be deleted from this Mac." confirmLabel="Delete" onCancel={() => setRemoving(null)} onConfirm={() => {
      const id = removing!;
      setRemoving(null); setError("");
      deleteComparison(id).catch(e => setError(String(e)));
    }} />
  </section>;
}
