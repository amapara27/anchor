import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ChatMessage, HardwareProfile, RunningModel } from "../types";
import { DEFAULT_CONTEXT } from "../lib/fit";
import { formatContext } from "../lib/format";
import { hardwareHint } from "../lib/hint";
import { useModels } from "../lib/useModels";
import { useResidency, type PromptCut } from "../lib/useResidency";
import { parseStats } from "./ChatMessage";

const link = "cursor-pointer text-accent-text underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/45";

/** The context a loaded model really has, with a warning when it could have more. */
export function LoadedContext({ running, hardware, onOpenModel }: {
  running: RunningModel;
  /** Null when the server isn't this Mac, so nothing is said about what fits. */
  hardware: HardwareProfile | null;
  /** Opens the model's inspector. Absent inside the inspector itself. */
  onOpenModel?: (id: string) => void;
}) {
  const { models } = useModels();
  const loaded = running.context_length;
  if (!loaded) return null;
  const m = models.find((x) => x.id === running.name);
  const larger = m ? Math.min(loaded * 2, m.spec.context_tokens || DEFAULT_CONTEXT) : 0;
  const room = m != null && larger > loaded && ["ok", "tight"].includes(hardwareHint({
    id: m.id, params_b: m.spec.params_b, quant: m.spec.quant, contextTokens: larger, arch: m.arch, sizeBytes: m.size_bytes,
  }, hardware, larger).tier);
  return <p>Loaded with {formatContext(loaded)} of context.{room && <> Longer prompts are cut without an error. {onOpenModel
    ? <button type="button" onClick={() => onOpenModel(running.name)} className={link}>Use a larger context</button>
    : "For more, choose a larger Context at the top, then see Use from other apps below."}</>}</p>;
}

/** The latest prompt Ollama cut, until dismissed. With `model`, only one known to be that model's. */
export function PromptCutNotice({ model, onOpenModel }: { model?: string; onOpenModel?: (id: string) => void }) {
  const { notice, dismissNotice } = useResidency();
  if (!notice || (model && notice.model !== model)) return null;
  const { model: cutModel } = notice;
  const time = new Date(notice.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return <div role="status" aria-label="Cut prompt" className="flex flex-col gap-1">
    <p className="text-warn">Ollama cut a prompt{!model && cutModel && ` for ${cutModel}`} from {notice.prompt_tokens.toLocaleString()} to {notice.kept_tokens.toLocaleString()} tokens at {time}.</p>
    <p className="flex gap-3">
      {onOpenModel && cutModel && <button type="button" onClick={() => onOpenModel(cutModel)} className={link}>Use a larger context</button>}
      <button type="button" onClick={dismissNotice} className={link}>Dismiss</button>
    </p>
  </div>;
}

/** The inspector's lines about the model as Ollama has it loaded now. */
export function InspectorLoadedContext({ model, hardware }: { model: string; hardware: HardwareProfile | null }) {
  const { models, notice } = useResidency();
  const running = models.find((m) => m.name === model);
  if (!running?.context_length && notice?.model !== model) return null;
  return <section aria-label="Loaded context" className="flex flex-col gap-2 text-[12px] leading-relaxed text-fg-muted">
    {running && <LoadedContext running={running} hardware={hardware} />}
    <PromptCutNotice model={model} />
  </section>;
}

/** The context a model sets for itself, which other apps get unless they ask for another. */
export function useOwnContext(model: string | null): number | null {
  const [own, setOwn] = useState<number | null>(null);
  useEffect(() => {
    let current = true;
    setOwn(null);
    if (model) invoke<number | null>("model_num_ctx", { model }).then((n) => { if (current) setOwn(n); }, () => {});
    return () => { current = false; };
  }, [model]);
  return own;
}

// Messages keep their identity while a reply streams, so each is counted once.
const wordCounts = new WeakMap<ChatMessage, number>();

function words(message: ChatMessage): number {
  let count = wordCounts.get(message);
  if (count == null) {
    // Chat templates leave earlier reasoning out of the prompt.
    count = message.content.replace(/<think>[\s\S]*?<\/think>/g, "").split(/\s+/).filter(Boolean).length;
    wordCounts.set(message, count);
  }
  return count;
}

/** What to say under a reply in Try when Ollama didn't read the whole chat, or null. */
export function cutReplyNote(messages: ChatMessage[], index: number, cuts: PromptCut[]): string | null {
  const reply = messages[index];
  const { prompt_eval_count: read, prompt_eval_cached_count: cached } = parseStats(reply.stats_json) ?? {};
  if (!read) return null;
  const started = messages[index - 1]?.created_ms ?? reply.created_ms;
  // Another app's cut can fall in the same seconds, so the length has to match too.
  const cut = cuts.find((c) => c.kept_tokens === read && Date.parse(c.at) >= started && Date.parse(c.at) <= reply.created_ms);
  if (cut) return `Ollama cut this prompt from ${cut.prompt_tokens.toLocaleString()} to ${read.toLocaleString()} tokens to fit the context, so the model didn't see all of it.`;
  // Every word takes at least one token. Without a cached count, older versions may report only the new tokens.
  const sent = messages.slice(0, index).reduce((sum, m) => sum + words(m), 0);
  return cached != null && read < sent
    ? `Ollama read only ${read.toLocaleString()} tokens of this chat, so part of it was cut to fit the context.`
    : null;
}
