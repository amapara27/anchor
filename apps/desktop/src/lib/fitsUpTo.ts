import type { HardwareProfile, LibraryModel } from "../types";
import { formatContext } from "./format";
import { hardwareHint } from "./hint";
import { FIT_CONTEXTS } from "./useFitContext";

/** Every offered size up to the model's own limit, and the largest that runs fully on the GPU. */
function judge(model: LibraryModel, hardware: HardwareProfile | null) {
  const limit = model.spec.context_tokens;
  if (!limit) return null;
  const sizes = [...new Set(FIT_CONTEXTS.map(n => Math.min(n, limit)))];
  const hints = sizes.map(n => hardwareHint({ id: model.id, params_b: model.spec.params_b, quant: model.spec.quant,
    contextTokens: limit, arch: model.arch, sizeBytes: model.size_bytes }, hardware, n));
  if (hints[0].tier === "unknown") return null;
  const best: number | undefined = sizes[hints.map(h => h.tier === "ok" || h.tier === "tight").lastIndexOf(true)];
  return { limit, sizes, hints, best };
}

/** The largest context that runs fully on the GPU, or null when none does or it can't be known. */
export const largestFit = (model: LibraryModel, hardware: HardwareProfile | null) => judge(model, hardware)?.best ?? null;

/** The same as a sentence. Null when memory, the model or its limit is unknown. */
export function fitsUpTo(model: LibraryModel, hardware: HardwareProfile | null): string | null {
  const judged = judge(model, hardware);
  if (!judged) return null;
  const { limit, sizes, hints, best } = judged;
  const about = hints[0].fit.kvSource === "estimated" ? "about " : "";
  if (best == null) return `Doesn't fully fit on the GPU, even at ${formatContext(sizes[0])}.`;
  if (best === limit) return `Runs fully on the GPU up to its ${formatContext(best)} limit.`;
  // The largest size Anchor checks, on a model that allows more.
  return `Runs fully on the GPU up to ${about}${formatContext(best)}${best === sizes[sizes.length - 1] ? " or more" : ""}.`;
}
