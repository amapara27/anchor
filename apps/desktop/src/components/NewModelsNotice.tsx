import { useState } from "react";
import type { LibraryModel } from "../types";
import { useNewModels, type NewModel } from "../lib/useNewModels";
import { useHardwareProfile } from "../lib/useHardwareProfile";
import { useFitContext } from "../lib/useFitContext";
import { tagFit, tagToLibraryModel } from "../lib/tagFit";
import { parseSize } from "../lib/format";

const LINK = "text-accent-text underline underline-offset-4";

/** One line saying a model new to Ollama's library fits this Mac. */
export function NewModelsNotice({ shown, installed, onSee }: { shown: boolean; installed: string[]; onSee: (m: LibraryModel) => void }) {
  const { found, dismiss } = useNewModels(shown && installed.length > 0);
  const { profile } = useHardwareProfile();
  const context = useFitContext();
  const [open, setOpen] = useState(false);

  // The largest size that fits stands for the model.
  const fitting = found.flatMap((model: NewModel) => {
    if (installed.some((id) => id.startsWith(model.name + ":"))) return [];
    const tag = model.tags
      .filter((t) => ["ok", "tight"].includes(tagFit(t, null, profile, context)?.tier ?? ""))
      .sort((a, b) => (parseSize(b.size) ?? 0) - (parseSize(a.size) ?? 0))[0];
    return tag ? [{ model, tag }] : [];
  });
  if (!installed.length || !fitting.length) return null;

  const one = fitting.length === 1 ? fitting[0] : null;
  const see = ({ model, tag }: (typeof fitting)[number]) => onSee(tagToLibraryModel(model, tag, null, false));
  return (
    <div role="status" aria-label="New models" className="rounded-lg border border-hair p-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="min-w-0 flex-1">
          {one ? `New in Ollama's library: ${one.tag.tag} fits this Mac.` : `${fitting.length} new models in Ollama's library fit this Mac.`}
        </span>
        <button type="button" className={LINK} aria-expanded={one ? undefined : open} onClick={() => (one ? see(one) : setOpen((v) => !v))}>
          {one ? "See it" : "See them"}
        </button>
        <button type="button" className="text-fg-muted hover:text-fg" onClick={() => dismiss(fitting.map((f) => f.model.name))}>
          Dismiss
        </button>
      </div>
      {!one && open && (
        <ul className="mt-2 flex flex-col items-start gap-1">
          {fitting.map((f) => (
            <li key={f.tag.tag}>
              <button type="button" className={"data text-[12px] " + LINK} onClick={() => see(f)}>{f.tag.tag}</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
