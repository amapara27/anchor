import type { HardwareProfile, LibraryModel } from "../types";
import { DEFAULT_CONTEXT } from "./fit";
import { hardwareHint, type HardwareHint } from "./hint";

export type Use = "chat" | "code" | "documents";

/** When the reasons below were last checked against their sources. */
export const PICKS_CHECKED = "December 2026";

/**
 * Strongest first; every id must be in `crates/anchor-core/profiles/models.json`.
 * Sources: model cards at huggingface.co/<repo>, sizes and tags at ollama.com/library.
 */
export const PICKS: Record<Use, { label: string; context: number; models: { id: string; reason: string }[] }> = {
  chat: {
    label: "Chat", context: 8192, models: [
      // Qwen/Qwen3.8-27B: IFBench 79.5, against 69.1 for Qwen3.6-27B.
      { id: "qwen3.8:27b", reason: "The newest Qwen. It follows instructions better than Qwen 3.6 27B in Qwen's own tests." },
      // google/gemma-4-26B-A4B-it: 3.8B active parameters, "runs almost as fast as a 4B-parameter model".
      { id: "gemma4:26b", reason: "Uses only a small part of itself at a time. Google says it runs almost as fast as a 4B model." },
      // Qwen/Qwen3.5-9B: ahead of the 4B on IFEval, IFBench and MultiChallenge; 201 languages.
      { id: "qwen3.5:9b", reason: "Follows instructions better than the 4B version in Qwen's own tests, and supports 201 languages." },
      // google/gemma-4-E4B-it: 4.5B effective parameters, "designed for efficient local execution on laptops".
      { id: "gemma4:e4b", reason: "Google designed it to run efficiently on laptops." },
      // Qwen/Qwen3.5-4B: 201 languages.
      { id: "qwen3.5:4b", reason: "A small download that supports 201 languages." },
      // mistralai/Ministral-3-3B-Instruct-2512: for "low-resource devices"; ollama.com/library/ministral-3 lists no thinking.
      { id: "ministral-3:3b", reason: "Answers without a thinking step. Mistral made it for devices with little memory." },
    ],
  },
  code: {
    label: "Code", context: 32768, models: [
      // Qwen/Qwen3.8-27B: ahead of Qwen3.6-27B on all six coding tests in its text table.
      { id: "qwen3.8:27b", reason: "The newest Qwen. It beats Qwen 3.6 27B on the coding tests Qwen published." },
      // Qwen/Qwen3.6-35B-A3B: "35B in total and 3B activated"; the release focuses on agentic coding.
      { id: "qwen3.6:35b", reason: "Built with coding agents in mind. It uses only about 3B of its 35B parameters at a time, which makes it quicker." },
      // Qwen/Qwen3.5-9B: LiveCodeBench v6 65.6 and OJBench 29.2, against 55.8 and 24.1 for the 4B.
      { id: "qwen3.5:9b", reason: "Solves more coding problems than the 4B version in Qwen's own tests." },
      // docs/model-tools.md, Tool-call check: measured on an M4 with 16 GB.
      { id: "qwen3.5:4b", reason: "Got 48 of 50 right in Anchor's own tool-call check, which matters for coding agents." },
    ],
  },
  documents: {
    label: "Documents", context: 32768, models: [
      // Qwen/Qwen3.8-27B: CoWorkBench (long office tasks) 70.7, against 61.0 for Qwen3.6-27B.
      { id: "qwen3.8:27b", reason: "The newest Qwen. It does better than Qwen 3.6 27B on long office tasks in Qwen's own tests." },
      // Qwen/Qwen3.6-35B-A3B: "35B in total and 3B activated".
      { id: "qwen3.6:35b", reason: "Uses only about 3B of its 35B parameters at a time, which makes it quicker." },
      // Qwen/Qwen3.5-9B: AA-LCR 63.0 and LongBench v2 55.2, against 57.0 and 50.0 for the 4B.
      { id: "qwen3.5:9b", reason: "Better with long texts than the 4B version in Qwen's own tests." },
      // Qwen/Qwen3.5-4B: AA-LCR 57.0 and LongBench v2 50.0, against 50.7 and 48.2 for GPT-OSS-120B.
      { id: "qwen3.5:4b", reason: "Scored above the much larger gpt-oss 120B on two long-text tests, in Qwen's own results." },
    ],
  },
};

export interface Pick {
  model: LibraryModel;
  hint: HardwareHint;
  reason: string;
  label: "A good place to start" | "Faster" | "Stronger, less memory to spare";
}

/** Up to three picks that fit this Mac at the use's context. */
export function picksFor(use: Use, models: LibraryModel[], profile: HardwareProfile | null): Pick[] {
  const fits = PICKS[use].models.flatMap(({ id, reason }) => {
    const model = models.find((m) => m.id === id);
    if (!model) return [];
    const hint = hardwareHint({ id, params_b: model.spec.params_b, quant: model.spec.quant,
      contextTokens: model.spec.context_tokens || DEFAULT_CONTEXT, arch: model.arch, sizeBytes: model.size_bytes }, profile, PICKS[use].context);
    return hint.fit.fits ? [{ model, hint, reason }] : [];
  });
  if (fits.length === 0) return [];
  // Start with the strongest that leaves a third of memory free. The "Tight" verdict is too rare to
  // split on: most models pass the GPU limit before they reach it.
  const start = Math.max(0, fits.findIndex(({ hint: { fit } }) => fit.headroomGB >= fit.breakdown.availableGB / 3));
  const picks: Pick[] = [{ ...fits[start], label: "A good place to start" }];
  if (fits[start + 1]) picks.push({ ...fits[start + 1], label: "Faster" });
  if (start > 0) picks.push({ ...fits[0], label: "Stronger, less memory to spare" });
  return picks;
}
