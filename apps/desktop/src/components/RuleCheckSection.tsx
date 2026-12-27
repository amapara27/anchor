import type { HardwareProfile, RuleCheck } from "../types";
import { startRuleCheck, stopRuleCheck, useRuleCheck } from "../lib/useToolCheck";
import { OUTDATED, useSavedChecks } from "../lib/useSavedChecks";
import { hardwareHint, type HintModel } from "../lib/hint";
import { ChevronRightIcon } from "./icons";

const CONTEXT = 16384;

/** Whether the model still follows rules from the start of a long chat. */
export function RuleCheckSection({ model, hardware, ollamaVersion }: {
  model: HintModel; hardware: HardwareProfile | null; ollamaVersion: string | null;
}) {
  const { running, progress, failed, saved } = useRuleCheck(model.id);
  const mine = running === model.id;
  const outdated = useSavedChecks()[model.id]?.rule_check_outdated;
  if (model.contextTokens < CONTEXT) return null;
  const fits = ["ok", "tight"].includes(hardwareHint(model, hardware, CONTEXT).tier);
  return <section aria-label="Early rules" className="flex flex-col gap-3 border-t border-hair pt-4">
    <div className="flex items-baseline justify-between gap-3 text-[13px]">
      <h3 className="text-fg-muted">Early rules</h3>
      {mine
        ? <span className="flex items-baseline gap-2 text-[12px]"><span className="text-fg-muted">{progress ? `Question ${progress.done + 1} of ${progress.total}` : "Starting…"}</span><button onClick={stopRuleCheck} className="text-accent-text">Stop</button></span>
        : <button disabled={running != null || !fits} title={running ? "Another model is being checked" : undefined} onClick={() => void startRuleCheck(model.id)} className="text-[12px] text-accent-text disabled:text-fg-subtle">{saved ? "Check again" : "Check early rules"}</button>}
    </div>
    {failed?.model === model.id && <p role="alert" className="text-[12px] text-danger">{failed.message}</p>}
    {!fits && <p className="text-xs leading-relaxed text-fg-muted">Needs a 16K context, which doesn't fit in GPU memory.</p>}
    {saved ? <Result check={saved} current={ollamaVersion} /> :
      saved === null && !mine && (outdated ? <p className="text-xs leading-relaxed text-warn">{OUTDATED}</p> : fits && <p className="text-xs leading-relaxed text-fg-muted">Long chats push early instructions far back. This gives 10 rules at the start, then asks about each after about 1K, 6K and 13K tokens of other talk. It takes a few minutes.</p>)}
  </section>;
}

function Result({ check, current }: { check: RuleCheck; current: string | null }) {
  const version = check.ollama_version;
  const lengths = [...new Set(check.answers.map(a => a.length))].sort((a, b) => a - b);
  const about = (length: number) => `${length / 1000}K`;
  const misses = check.answers.filter(a => !a.right);
  return <div className="flex flex-col gap-3">
    <table className="w-full text-[12px]">
      <thead><tr className="text-fg-muted"><th scope="col" className="pb-1 text-left font-normal">Asked after about</th><th scope="col" className="pb-1 pl-2 text-right font-normal">Right</th></tr></thead>
      <tbody>{lengths.map(length => {
        const asked = check.answers.filter(a => a.length === length);
        return <tr key={length}><th scope="row" className="py-0.5 text-left font-normal">{about(length)} tokens</th><td className="data py-0.5 pl-2 text-right">{asked.filter(a => a.right).length} of {asked.length}</td></tr>;
      })}</tbody>
    </table>
    {version && current && version !== current && <p className="text-xs leading-relaxed text-warn">Ollama is now {current}, so check again.</p>}
    {misses.length > 0 && <details className="group">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[13px] text-fg-muted transition-colors hover:text-fg [&::-webkit-details-marker]:hidden"><ChevronRightIcon className="size-3.5 transition-transform group-open:rotate-90" />{misses.length === 1 ? "See the miss" : `See all ${misses.length} misses`}</summary>
      <ul className="mt-2 flex flex-col divide-y divide-hair">{misses.map(a => <li key={a.length + a.question} className="flex flex-col gap-1 py-2.5 text-[12px]">
        <p>{a.rule}</p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-fg-muted">
          <dt>Asked</dt><dd className="min-w-0 break-words text-fg">{a.question} (after {about(a.length)})</dd>
          <dt>Wrote</dt><dd className="min-w-0 whitespace-pre-wrap break-words text-fg">{a.text.trim().slice(0, 240) || "nothing"}</dd>
        </dl>
      </li>)}</ul>
    </details>}
    <p className="text-xs leading-relaxed text-fg-muted">A small test, so a difference of one or two rules means little.</p>
  </div>;
}
