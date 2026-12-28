import type { HardwareProfile, PromptWait } from "../types";
import { formatContext } from "../lib/format";
import { hardwareHint, type HintModel } from "../lib/hint";
import { OUTDATED, useSavedChecks } from "../lib/useSavedChecks";
import { startPromptWait, stopPromptWait, usePromptWait } from "../lib/usePromptWait";
import { CheckRow, Figure, noResult } from "./CheckRow";

const SIZES = [4096, 16384, 32768];

const sizeList = (sizes: number[]) => sizes.map(formatContext).join(", ");
export const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** How long the model takes to start answering a long prompt, at each context size that fits. */
export function PromptWaitSection({ model, hardware, ollamaVersion }: {
  model: HintModel; hardware: HardwareProfile | null; ollamaVersion: string | null;
}) {
  const { running, size, failed, saved } = usePromptWait(model.id);
  const mine = running === model.id;
  const result = saved[model.id];
  const outdated = useSavedChecks()[model.id]?.prompt_wait_outdated;
  const possible = SIZES.filter(s => s <= model.contextTokens);
  if (possible.length === 0) return null;
  const tierAt = (s: number) => hardwareHint(model, hardware, s).tier;
  const sizes = possible.filter(s => ["ok", "tight"].includes(tierAt(s)));
  const leftOut = possible.filter(s => !sizes.includes(s));
  const version = result?.ollama_version;
  // 16K is what the model table shows; without it, the largest size that worked.
  const shown = result?.sizes.find(s => s.num_ctx === 16384) ?? result?.sizes[result.sizes.length - 1];
  return <CheckRow name="Long prompts" done={!!result} busy={running != null} disabled={sizes.length === 0} onStart={() => void startPromptWait(model.id, sizes)} onStop={stopPromptWait}
    progress={mine ? size ? `Measuring ${formatContext(size)}…` : "Waiting to start…" : null}
    value={result ? shown && <Figure>{seconds(shown.first_ms)} at {formatContext(shown.num_ctx)}</Figure> : sizes.length === 0 && tierAt(possible[0]) !== "unknown" ? "Doesn't fit" : noResult(result, outdated)}
    note={[result?.failed.length ? `${result.failed.length} failed` : "", version && ollamaVersion && version !== ollamaVersion ? "stale" : ""].filter(Boolean).join(", ")}
    error={failed?.model === model.id && failed.message}>
    {result ? <Result result={result} current={ollamaVersion} /> :
      (outdated ? <p className="text-xs leading-relaxed text-warn">{OUTDATED}</p> : sizes.length > 0 && <p className="text-xs leading-relaxed text-fg-muted">Coding agents send long prompts, and a model reads all of it before it answers. This measures that wait with the context mostly full, at {sizeList(sizes)}. Large sizes can take a few minutes.</p>)}
    {leftOut.length > 0 && <p className="text-xs leading-relaxed text-fg-muted">Left out, {tierAt(leftOut[0]) === "unknown" ? "memory capacity unknown" : "not enough GPU memory"}: {sizeList(leftOut)}.</p>}
  </CheckRow>;
}

function Result({ result, current }: { result: PromptWait; current: string | null }) {
  const version = result.ollama_version;
  const reread = result.sizes.filter(s => s.next_reused_tokens != null && s.next_reused_tokens < s.prompt_tokens / 2);
  const head = "pb-1 pl-2 text-right align-bottom font-normal", cell = "data whitespace-nowrap py-0.5 pl-2 text-right";
  return <div className="flex flex-col gap-3">
    <table className="w-full text-[12px]">
      <thead><tr className="text-fg-muted"><th scope="col" className="pb-1 text-left align-bottom font-normal">Context</th><th scope="col" className={head}>Prompt tokens</th><th scope="col" className={head}>First token</th><th scope="col" className={head}>Next turn</th><th scope="col" className={head}>Decode speed</th></tr></thead>
      <tbody>{result.sizes.map(s => <tr key={s.num_ctx}><th scope="row" className="data py-0.5 text-left font-normal">{formatContext(s.num_ctx)}</th><td className={cell}>{s.prompt_tokens.toLocaleString("en-US")}</td><td className={cell}>{seconds(s.first_ms)}</td><td className={cell}>{seconds(s.next_ms)}</td><td className={cell}>{s.decode_tps?.toFixed(1) ?? "—"}</td></tr>)}</tbody>
    </table>
    {result.failed.map(message => <p key={message} role="alert" className="text-[12px] text-danger">{message}</p>)}
    <p className="text-xs leading-relaxed text-fg-muted">First token is how long until it starts when all the text is new. Next turn is the same wait when the chat continues and earlier text can be reused. Decode speed is how fast it wrote that next answer, in tokens per second.</p>
    {reread.length > 0 && <p className="text-xs leading-relaxed text-fg-muted">At {sizeList(reread.map(s => s.num_ctx))} the next turn reused little of the earlier text, so most of it was read again.</p>}
    <p className="text-xs leading-relaxed text-fg-muted">For this Mac, this build and {version ? `Ollama ${version}` : "the Ollama version used"}.{version && current && version !== current && <span className="text-warn"> Ollama is now {current}, so check again.</span>}</p>
  </div>;
}
