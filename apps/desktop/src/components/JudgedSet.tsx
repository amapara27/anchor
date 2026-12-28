import { useState } from "react";
import type { ComparedPrompt, Comparison } from "../types";
import { saveComparison } from "../lib/useSavedComparisons";
import { formatTokSec, tokensPerSecond } from "../lib/format";
import { CutOff } from "./ComparisonPane";

/** Two-sided sign test: how likely a split at least this uneven is if neither model were preferred. */
function signTest(wins: number, losses: number) {
  const n = wins + losses;
  let ways = 1, tail = 0;
  for (let k = 0; k <= Math.min(wins, losses); k++) {
    tail += ways;
    ways = (ways * (n - k)) / (k + 1);
  }
  return Math.min(1, (2 * tail) / 2 ** n);
}

/** Counts and verdict of a set whose prompts are all judged. */
export function judgeSet({ models, prompts }: Comparison) {
  const count = (choice: ComparedPrompt["choice"]) => prompts.filter(p => p.choice === choice).length;
  const [a, b] = models.map(m => m.model), [won, lost] = [count("a"), count("b")];
  return {
    counts: `${a} won ${won}, ${b} won ${lost}, ${count("same")} about the same.`,
    verdict: signTest(won, lost) < 0.05 ? `You preferred ${won > lost ? a : b}` : "Too close to call",
  };
}

/** The answers of one prompt in the order they were judged; `name` labels each by model place. */
function Answers({ prompt, name }: { prompt: ComparedPrompt; name?: (model: number) => React.ReactNode }) {
  return <>
    <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-fg-muted">{prompt.prompt}</p>
    <div className="grid gap-4 lg:grid-cols-2">{(prompt.swapped ? [1, 0] : [0, 1]).map((model, place) => {
      const { text, stats } = prompt.answers[model];
      return <section key={place} aria-label={`Answer ${place + 1}`} className="flex min-w-0 flex-col border-t border-hair pt-3">
        <h4 className="mb-3 flex flex-wrap items-baseline gap-x-2 text-[13px] font-medium">Answer {place + 1}{name?.(model)}</h4>
        <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{text || <span className="text-fg-subtle">(empty response)</span>}</p>
        {stats.done_reason === "length" && <CutOff />}
      </section>;
    })}</div>
  </>;
}

/** A prompt set's answers: judged one prompt at a time without names, then the result. */
export function JudgedSet({ comparison }: { comparison: Comparison }) {
  const { prompts, models } = comparison;
  const [error, setError] = useState("");
  const index = prompts.findIndex(p => !p.choice);

  if (index < 0) {
    const { counts, verdict } = judgeSet(comparison);
    return <div className="mt-4 flex flex-col gap-6">
      <div className="flex flex-col gap-1 text-sm">
        <p>{counts}</p>
        <p className="font-medium">{verdict}.</p>
        <p className="text-xs text-fg-muted">This is your preference on your prompts, not a quality score.</p>
      </div>
      {prompts.map((prompt, i) => <div key={i} className="flex flex-col gap-3">
        <Answers prompt={prompt} name={model => <>
          <span className="data wrap-anywhere">{models[model].model}</span>
          <span className="data text-[12px] font-normal text-fg-muted">{formatTokSec(tokensPerSecond(prompt.answers[model].stats))}</span>
          {prompt.choice === (["a", "b"] as const)[model] && <span className="text-[12px] text-accent-text">Your choice</span>}
        </>} />
        {prompt.choice === "same" && <p className="text-[12px] text-fg-muted">About the same</p>}
      </div>)}
    </div>;
  }

  const choose = (choice: ComparedPrompt["choice"]) => (e: React.MouseEvent) => {
    if (e.detail > 1) return; // The second click of a double-click would judge the next prompt unread.
    setError("");
    saveComparison({ ...comparison, prompts: prompts.map((p, i) => i === index ? { ...p, choice } : p) }).catch(e => setError(String(e)));
  };
  const [first, second] = prompts[index].swapped ? (["b", "a"] as const) : (["a", "b"] as const);
  return <div className="mt-4 flex flex-col gap-4">
    <p className="text-[12px] text-fg-muted">Prompt {index + 1} of {prompts.length}. The order is random for each prompt, and names appear when you have judged them all.</p>
    <Answers prompt={prompts[index]} />
    <div role="group" aria-label="Which answer is better?" className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <h4 className="text-[13px] font-medium">Which answer is better?</h4>
      <div className="button-group">
        <button onClick={choose(first)}>Answer 1</button>
        <button onClick={choose(second)}>Answer 2</button>
        <button onClick={choose("same")}>About the same</button>
      </div>
      {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
    </div>
  </div>;
}
