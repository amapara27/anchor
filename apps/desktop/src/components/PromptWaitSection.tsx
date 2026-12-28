import type { HardwareProfile, PromptWait } from "../types";
import { formatContext } from "../lib/format";
import { hardwareHint, type HintModel } from "../lib/hint";
import { OUTDATED, useSavedChecks } from "../lib/useSavedChecks";
import { startPromptWait, stopPromptWait, usePromptWait } from "../lib/usePromptWait";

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
  return <section aria-label="Long prompts" className="flex flex-col gap-3 border-t border-hair pt-4">
    <div className="flex items-baseline justify-between gap-3 text-[13px]">
      <h3 className="text-fg-muted">Long prompts</h3>
      {mine
        ? <span className="flex items-baseline gap-2 text-[12px]"><span className="text-fg-muted">{size ? `Measuring ${formatContext(size)}…` : "Starting…"}</span><button onClick={stopPromptWait} className="text-accent-text">Stop</button></span>
        : <button disabled={running != null || sizes.length === 0} title={running ? "Another model is being measured" : undefined} onClick={() => void startPromptWait(model.id, sizes)} className="text-[12px] text-accent-text disabled:text-fg-subtle">{result ? "Measure again" : "Measure wait"}</button>}
    </div>
    {failed?.model === model.id && <p role="alert" className="text-[12px] text-danger">{failed.message}</p>}
    {result ? <Result result={result} current={ollamaVersion} /> :
      result === null && !mine && (outdated ? <p className="text-xs leading-relaxed text-warn">{OUTDATED}</p> : sizes.length > 0 && <p className="text-xs leading-relaxed text-fg-muted">Coding agents send long prompts, and a model reads all of it before it answers. This measures that wait with the context mostly full, at {sizeList(sizes)}. Large sizes can take a few minutes.</p>)}
    {leftOut.length > 0 && <p className="text-xs leading-relaxed text-fg-muted">Left out, {tierAt(leftOut[0]) === "unknown" ? "memory capacity unknown" : "not enough GPU memory"}: {sizeList(leftOut)}.</p>}
  </section>;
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
    <p className="text-xs leading-relaxed text-fg-muted">For this Mac, this build and {version ? `Ollama ${version}` : "the Ollama version used"}.{version && current && version !== current && <span className="text-warn"> Ollama is now {current}, so measure again.</span>}</p>
  </div>;
}
