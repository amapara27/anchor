import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ComparedPrompt, Comparison } from "../types";
import { broughtComparison, saveComparison } from "../lib/useSavedComparisons";
import { AnswerText, CutOff, Numbers } from "./ComparisonPane";
import { Button } from "./ui/Button";

/** The fewest wins that can be clear: 5 to 0 still gives p = 0.0625. */
export const FEWEST_CLEAR = 6;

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
    verdict: signTest(won, lost) < 0.05 ? `You preferred ${won > lost ? a : b}` : won + lost < FEWEST_CLEAR ? "Too few to call" : "Too close to call",
  };
}

/** Whether a text field, list or dialog has the keyboard, so keys and focus belong there. */
export const keyboardTaken = () => document.activeElement?.matches("input, textarea, select") === true
  || document.querySelector('[role="dialog"], [role="alertdialog"], [role="listbox"], dialog[open]') != null;

/** The answers of one prompt in the order they were judged. `name` labels each by model place and `pick` goes under it. */
function Answers({ prompt, name, pick }: { prompt: ComparedPrompt; name?: (model: number) => React.ReactNode; pick?: (place: number) => React.ReactNode }) {
  return <>
    <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-fg-muted">{prompt.prompt}</p>
    <div className="grid gap-4 lg:grid-cols-2">{(prompt.swapped ? [1, 0] : [0, 1]).map((model, place) => {
      const { text, stats } = prompt.answers[model];
      return <section key={place} aria-label={`Answer ${place + 1}`} className="flex min-w-0 flex-col border-t border-hair pt-3">
        <h4 className="mb-3 flex flex-wrap items-baseline gap-x-2 text-[13px] font-medium">Answer {place + 1}{name?.(model)}</h4>
        <AnswerText text={text} />
        {stats.done_reason === "length" && <CutOff />}
        {name && <Numbers stats={stats} />}
        {pick && <div className="mt-auto pt-4">{pick(place)}</div>}
      </section>;
    })}</div>
  </>;
}

/** A prompt set's answers: judged one prompt at a time without names, then the result. */
export function JudgedSet({ comparison, bring }: { comparison: Comparison; /** Scroll here and take focus now. */ bring: boolean }) {
  const { prompts, models } = comparison;
  const [error, setError] = useState("");
  /** An earlier prompt being judged again. */
  const [back, setBack] = useState<number | null>(null);
  // Never two saves at once: each writes the whole set, so the later one would undo the other.
  const saving = useRef(false);
  const area = useRef<HTMLDivElement>(null);
  const next = prompts.findIndex(p => !p.choice);
  const index = next < 0 ? -1 : back ?? next;

  // Every new prompt, and the result, starts at its top with focus on it.
  const last = useRef(index);
  useLayoutEffect(() => {
    if (!bring && last.current === index) return;
    last.current = index;
    area.current?.focus({ preventScroll: true });
    area.current?.scrollIntoView({ block: "start" });
    if (bring) broughtComparison();
  }, [bring, index]);

  const choose = (choice: ComparedPrompt["choice"]) => {
    if (saving.current) return;
    saving.current = true;
    setError("");
    saveComparison({ ...comparison, prompts: prompts.map((p, i) => i === index ? { ...p, choice } : p) })
      .then(() => setBack(null)).catch(e => setError(String(e))).finally(() => { saving.current = false; });
  };
  const places = prompts[index]?.swapped ? (["b", "a"] as const) : (["a", "b"] as const);

  useEffect(() => {
    if (index < 0) return;
    const onKey = (e: KeyboardEvent) => {
      const choice = { 1: places[0], 2: places[1], 0: "same" as const }[e.key];
      // A held key would judge the next prompt unread.
      if (!choice || e.repeat || e.metaKey || e.ctrlKey || e.altKey || keyboardTaken()) return;
      // Nor may a key judge answers on a hidden page or scrolled out of view.
      const box = area.current!.getBoundingClientRect();
      if (box.bottom > 0 && box.top < window.innerHeight) choose(choice);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (index < 0) {
    const { counts, verdict } = judgeSet(comparison);
    return <div className="mt-4 flex flex-col gap-6">
      <div ref={area} tabIndex={-1} className="flex scroll-mt-4 flex-col gap-1 text-sm">
        <p>{counts}</p>
        <p className="font-medium">{verdict}.</p>
        <p className="text-xs text-fg-muted">This is your preference on your prompts, not a quality score.</p>
      </div>
      {prompts.map((prompt, i) => <div key={i} className="flex flex-col gap-3">
        <Answers prompt={prompt} name={model => <>
          <span className="data wrap-anywhere">{models[model].model}</span>
          {prompt.choice === (["a", "b"] as const)[model] && <span className="text-[12px] text-accent-text">Your choice</span>}
        </>} />
        {prompt.choice === "same" && <p className="text-[12px] text-fg-muted">About the same</p>}
      </div>)}
    </div>;
  }

  const pick = (choice: ComparedPrompt["choice"], key: number, label: string) =>
    <Button aria-pressed={prompts[index].choice === choice} aria-keyshortcuts={String(key)} className="aria-pressed:bg-raised aria-pressed:ring-hair2"
      // The second click of a double-click would judge the next prompt unread.
      onClick={e => { if (e.detail < 2) choose(choice); }}><span aria-hidden className="data text-[12px] text-fg-muted">{key}</span>{label}</Button>;
  return <div ref={area} role="group" aria-label={`Prompt ${index + 1} of ${prompts.length}`} tabIndex={-1} className="mt-4 flex scroll-mt-4 flex-col gap-4">
    <p className="text-[12px] text-fg-muted">Prompt {index + 1} of {prompts.length}. The order is random for each prompt, and names appear when you have judged them all.</p>
    <Answers prompt={prompts[index]} pick={place => pick(places[place], place + 1, `Answer ${place + 1} is better`)} />
    <div className="flex flex-wrap items-center justify-between gap-2">
      {pick("same", 0, "About the same")}
      {index > 0 && <Button variant="text" onClick={() => { if (!saving.current) setBack(index - 1); }}>Back</Button>}
    </div>
    {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
  </div>;
}
