import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ChatMessage, HardwareProfile, LibraryModel, RunningModel } from "../types";
import { formatContext } from "../lib/format";
import { largestFit } from "../lib/fitsUpTo";
import { useModels } from "../lib/useModels";
import { useResidency, type PromptCut } from "../lib/useResidency";
import { parseStats } from "./ChatMessage";
import { ContextCopySection, copyName } from "./ContextCopySection";

const link = "cursor-pointer text-accent-text underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-focus";

/** The context a cut model had. Its prompt can be cut to half of that, to leave room for the answer. */
const contextOf = (notice: PromptCut, running?: RunningModel) => running?.context_length ?? notice.kept_tokens * 2;

/** The context a loaded model really has, with a warning when it could have more. */
export function LoadedContext({ running, hardware, onOpenModel }: {
  running: RunningModel;
  /** Null when the server isn't this Mac, so nothing is said about what fits. */
  hardware: HardwareProfile | null;
  /** Opens the model's inspector. Absent inside the inspector itself. */
  onOpenModel?: (id: string) => void;
}) {
  const { models } = useModels();
  const { notice } = useResidency();
  const loaded = running.context_length;
  if (!loaded) return null;
  const m = models.find((x) => x.id === running.name);
  const room = m != null && (largestFit(m, hardware) ?? 0) > loaded;
  // The cut notice for this model already carries the link.
  return <p>Loaded with {formatContext(loaded)} of context.{room && <> Longer prompts are cut without an error.{onOpenModel && notice?.model !== running.name
    && <> <button type="button" onClick={() => onOpenModel(running.name)} className={link}>Use a larger context</button></>}</>}</p>;
}

/** The latest prompt Ollama cut, until dismissed. With `model`, only one known to be that model's. */
export function PromptCutNotice({ model, hardware = null, onOpenModel }: { model?: string; hardware?: HardwareProfile | null; onOpenModel?: (id: string) => void }) {
  const { models: running, notice, dismissNotice } = useResidency();
  const { models } = useModels();
  if (!notice || (model && notice.model !== model)) return null;
  const { model: cutModel } = notice;
  const cutEntry = models.find((m) => m.id === cutModel);
  const room = cutEntry != null && (largestFit(cutEntry, hardware) ?? 0) > contextOf(notice, running.find((r) => r.name === cutModel));
  const time = new Date(notice.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return <div role="status" aria-label="Cut prompt" className="flex flex-col gap-1">
    <p className="text-warn">Ollama cut a prompt{!model && cutModel && ` for ${cutModel}`} from {notice.prompt_tokens.toLocaleString()} to {notice.kept_tokens.toLocaleString()} tokens at {time}.</p>
    <p className="flex gap-3">
      {onOpenModel && cutModel && room && <button type="button" onClick={() => onOpenModel(cutModel)} className={link}>Use a larger context</button>}
      <button type="button" onClick={dismissNotice} className={link}>Dismiss</button>
    </p>
  </div>;
}

/** The inspector's lines about the model as Ollama has it loaded now. */
export function InspectorLoadedContext({ model, own, hardware }: {
  model: LibraryModel;
  /** The context the model sets for itself, if it does. */
  own: number | null;
  hardware: HardwareProfile | null;
}) {
  const { models, notice } = useResidency();
  const running = models.find((m) => m.name === model.id);
  const cut = notice?.model === model.id ? notice : null;
  if (!running?.context_length && !cut) return null;
  const had = cut ? contextOf(cut, running) : running!.context_length!;
  const best = largestFit(model, hardware) ?? 0;
  return <section aria-label="Loaded context" className="flex flex-col gap-2 text-[12px] leading-relaxed text-fg-muted">
    {running && <LoadedContext running={running} hardware={hardware} />}
    <PromptCutNotice model={model.id} />
    {best > had && (own && own > had
      // A copy sets the same thing, and this model shows that the app overrides it.
      ? <p>This model is set to {formatContext(own)}, so the app asked for less. Change the context in that app.</p>
      : <>
        <ContextCopySection key={best} from={model.id} name={copyName(model.id, best)} numCtx={best} tier="ok" />
        <p>Then use that name in your other app. It loads with {formatContext(best)}, the most Anchor expects to run fully on the GPU.</p>
      </>)}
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
