import type { ToolCheck, ToolCheckAnswer, ToolCheckCall } from "../types";
import { startToolCheck, stopToolCheck, useToolCheck } from "../lib/useToolCheck";
import { OUTDATED, useSavedChecks } from "../lib/useSavedChecks";
import { ChevronRightIcon } from "./icons";

const KINDS = [
  { kind: "one", label: "One tool" },
  { kind: "choose", label: "Several tools" },
  { kind: "none", label: "No tool fits" },
] as const;
const OUTCOMES = [
  { outcome: "right", label: "Right" },
  { outcome: "wrong_type", label: "Wrong type" },
  { outcome: "wrong", label: "Wrong" },
] as const;

/** Whether the model's tool calls work, counted on fixed requests with every miss open to inspection. */
export function ToolCheckSection({ model, ollamaVersion }: { model: string; ollamaVersion: string | null }) {
  const { running, progress, failed, saved } = useToolCheck(model);
  const mine = running === model;
  const outdated = useSavedChecks()[model]?.tool_check_outdated;
  return <section aria-label="Tool calls" className="flex flex-col gap-3 border-t border-hair pt-4">
    <div className="flex items-baseline justify-between gap-3 text-[13px]">
      <h3 className="text-fg-muted">Tool calls</h3>
      {mine
        ? <span className="flex items-baseline gap-2 text-[12px]"><span className="text-fg-muted">{progress ? `Question ${progress.done + 1} of ${progress.total}` : "Starting…"}</span><button onClick={stopToolCheck} className="text-accent-text">Stop</button></span>
        : <button disabled={running != null} title={running ? "Another model is being checked" : undefined} onClick={() => void startToolCheck(model)} className="text-[12px] text-accent-text disabled:text-fg-subtle">{saved ? "Check again" : "Check tool calls"}</button>}
    </div>
    {failed?.model === model && <p role="alert" className="text-[12px] text-danger">{failed.message}</p>}
    {saved ? <Result check={saved} current={ollamaVersion} /> :
      saved === null && !mine && (outdated ? <p className="text-xs leading-relaxed text-warn">{OUTDATED}</p> : <p className="text-xs leading-relaxed text-fg-muted">Coding agents and assistants work by calling tools. This asks 50 fixed questions, which takes from one to several minutes, and shows every call that was wrong.</p>)}
  </section>;
}

function Result({ check, current }: { check: ToolCheck; current: string | null }) {
  const version = check.ollama_version;
  const count = (kind: string | null, outcome: string) => check.answers.filter(a => (!kind || a.kind === kind) && a.outcome === outcome).length;
  const misses = check.answers.filter(a => a.outcome !== "right");
  return <div className="flex flex-col gap-3">
    <p className="text-[13px]"><span className="data">{count(null, "right")} of {check.answers.length}</span> right on this Mac, with this build.{version && current && version !== current && <span className="text-warn"> Ollama is now {current}, so check again.</span>}</p>
    <table className="w-full text-[12px]">
      <thead><tr className="text-fg-muted"><th scope="col" className="pb-1 text-left font-normal">Request</th>{OUTCOMES.map(o => <th key={o.outcome} scope="col" className="whitespace-nowrap pb-1 pl-2 text-right font-normal">{o.label}</th>)}</tr></thead>
      <tbody>{KINDS.map(k => <tr key={k.kind}><th scope="row" className="py-0.5 text-left font-normal">{k.label}</th>{OUTCOMES.map(o => <td key={o.outcome} className="data py-0.5 pl-2 text-right">{count(k.kind, o.outcome)}</td>)}</tr>)}</tbody>
    </table>
    {count(null, "wrong_type") > 0 && <p className="text-xs leading-relaxed text-fg-muted">Wrong type means the right value in the wrong form, such as "5" for 5. Some apps accept that and strict ones reject it.</p>}
    {misses.length > 0 && <details className="group">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[13px] text-fg-muted transition-colors hover:text-fg [&::-webkit-details-marker]:hidden"><ChevronRightIcon className="size-3.5 transition-transform group-open:rotate-90" />{misses.length === 1 ? "See the miss" : `See all ${misses.length} misses`}</summary>
      <ul className="mt-2 flex flex-col divide-y divide-hair">{misses.map(a => <Miss key={a.id} answer={a} />)}</ul>
    </details>}
    <p className="text-xs leading-relaxed text-fg-muted">A small test, so a difference of a few questions between models means little. Questions are from the public BFCL set.</p>
  </div>;
}

function Miss({ answer }: { answer: ToolCheckAnswer }) {
  return <li className="flex flex-col gap-1 py-2.5 text-[12px]">
    <p>{answer.prompt}</p>
    <p className="text-fg-muted">{answer.outcome === "wrong_type" ? "Wrong type: " : ""}{answer.reason}</p>
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-fg-muted">
      <dt>Expected</dt><dd className="data min-w-0 break-words text-fg">{answer.expected ? show(answer.expected) : "no call"}</dd>
      <dt>Got</dt><dd className={"min-w-0 break-words text-fg " + (answer.calls.length ? "data" : "")}>{answer.calls.length ? answer.calls.map(show).join("\n") : answer.text.trim().slice(0, 240) || "no call"}</dd>
    </dl>
  </li>;
}

function show(call: ToolCheckCall) {
  return `${call.name}(${Object.entries(call.arguments ?? {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")})`;
}
