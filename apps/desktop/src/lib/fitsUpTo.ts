import type { HardwareProfile, LibraryModel } from "../types";
import { formatContext } from "./format";
import { hardwareHint } from "./hint";
import { FIT_CONTEXTS } from "./useFitContext";

/** The largest context that runs fully on the GPU, as a sentence. Null when memory, the model or its limit is unknown. */
export function fitsUpTo(model: LibraryModel, hardware: HardwareProfile | null): string | null {
  const limit = model.spec.context_tokens;
  if (!limit) return null;
  const sizes = [...new Set(FIT_CONTEXTS.map(n => Math.min(n, limit)))];
  const hints = sizes.map(n => hardwareHint({ id: model.id, params_b: model.spec.params_b, quant: model.spec.quant,
    contextTokens: limit, arch: model.arch, sizeBytes: model.size_bytes }, hardware, n));
  if (hints[0].tier === "unknown") return null;
  const best = sizes[hints.map(h => h.tier === "ok" || h.tier === "tight").lastIndexOf(true)];
  const text = best == null ? `Doesn't fully fit on the GPU, even at ${formatContext(sizes[0])}.`
    : `Runs fully on the GPU up to ${best === limit ? `its ${formatContext(best)} limit` : formatContext(best)}.`;
  return hints[0].fit.kvSource === "estimated" ? `About: ${text[0].toLowerCase()}${text.slice(1)}` : text;
}
