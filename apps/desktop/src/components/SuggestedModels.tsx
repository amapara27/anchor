import { useMemo, useRef, useState } from "react";
import type { FitTier, LibraryModel } from "../types";
import { useModels } from "../lib/useModels";
import { useHardwareProfile } from "../lib/useHardwareProfile";
import { canChat } from "../lib/catalog";
import { formatContext, formatParams } from "../lib/format";
import { hardwareHint } from "../lib/hint";
import { fitsUpTo } from "../lib/fitsUpTo";
import { DEFAULT_CONTEXT } from "../lib/fit";
import { useFitContext } from "../lib/useFitContext";
import { DownloadAction } from "./DownloadAction";
import { DownloadProgressBar } from "./DownloadProgressBar";
import { SearchIcon } from "./icons";

const TIER_ORDER: Record<FitTier, number> = { ok: 0, tight: 1, partly_cpu: 2, wont_fit: 3, unknown: 4 };

/** The curated catalog as a plain, filterable list — best fit on this Mac first. */
export function SuggestedModels({ onSelect, onTry }: { onSelect: (id: string) => void; onTry: (id: string) => void }) {
  const { models, downloads } = useModels();
  const { profile } = useHardwareProfile();
  const [query, setQuery] = useState("");
  const [fitsOnly, setFitsOnly] = useState(false);
  const context = useFitContext();

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models
      .filter(m => m.curated && canChat(m))
      .map(m => ({ model: m, hint: hardwareHint({ id: m.id, params_b: m.spec.params_b, quant: m.spec.quant,
        contextTokens: m.spec.context_tokens || DEFAULT_CONTEXT, arch: m.arch, sizeBytes: m.size_bytes }, profile, context) }))
      .filter(({ model: m, hint }) => (!fitsOnly || hint.tier === "ok") && (!q ||
        [m.name, m.id, m.spec.publisher, m.spec.blurb, ...m.spec.use_cases].join(" ").toLowerCase().includes(q)))
      // Stable sort keeps the authored catalog order within a tier.
      .sort((a, b) => TIER_ORDER[a.hint.tier] - TIER_ORDER[b.hint.tier]);
  }, [models, profile, query, fitsOnly, context]);

  return <div className="flex flex-col gap-4">
    <h2 className="text-[15px] font-semibold tracking-tight">All suggested models</h2>
    <div className="flex flex-wrap items-center gap-3">
      <label className="flex h-8 min-w-[180px] flex-1 items-center gap-2 rounded-control border border-hair bg-inset px-3 transition-colors hover:border-hair2 focus-within:border-hair2 focus-within:ring-2 focus-within:ring-focus">
        <SearchIcon className="size-3.5 text-fg-muted" />
        <input aria-label="Filter suggested models" placeholder="Filter by name, publisher or use case…" value={query} onChange={e => setQuery(e.target.value)}
          className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-fg-subtle" />
      </label>
      <div className="button-group"><button aria-pressed={fitsOnly} onClick={() => setFitsOnly(v => !v)}>Fits at {formatContext(context)}</button></div>
    </div>
    {rows.length === 0 ? <p className="rounded-card border border-dashed border-hair2 px-4 py-10 text-center text-sm text-fg-muted">No suggested models match.</p> :
      <div className="row-list">{rows.map(({ model, hint }) => <SuggestedRow key={model.id} model={model} hint={hint} upTo={fitsUpTo(model, profile)} context={context}
        download={downloads[model.id]} onSelect={() => onSelect(model.id)} onTry={() => onTry(model.id)} />)}</div>}
  </div>;
}

function SuggestedRow({ model, hint, upTo, context, download, onSelect, onTry }: {
  model: LibraryModel; hint: ReturnType<typeof hardwareHint>; upTo: string | null; context: number;
  download?: ReturnType<typeof useModels>["downloads"][string];
  onSelect: () => void; onTry: () => void;
}) {
  const { spec } = model;
  const name = useRef<HTMLButtonElement>(null);
  // The name is the button; its click, like one anywhere on the row, is handled here.
  // Focus goes to it first, so closing the inspector comes back to this row.
  return <div onClick={() => { name.current?.focus({ preventScroll: true }); onSelect(); }} className="row-item cursor-pointer">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h3 className="text-[14px] font-semibold tracking-tight"><button ref={name} type="button" aria-label={"Inspect " + model.name} className="text-left">{model.name}</button></h3>
      <span className="data text-[12px] text-fg-subtle">{model.id}</span>
    </div>
    <p className="mt-1.5 max-w-[75ch] text-[13px] leading-relaxed text-fg-muted">{spec.blurb}</p>
    <div className="mt-3 flex flex-wrap items-center gap-3">
      <span className="data flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-fg-muted">
        <span>{spec.publisher}</span><Dot /><span>{formatParams(spec.params_b)}</span><Dot /><span>{spec.quant}</span><Dot /><span>{formatContext(spec.context_tokens)} ctx</span><Dot />
        <span title={upTo ?? undefined} className={"flex items-center gap-1.5 font-sans " + hint.tone}><span className="size-1.5 rounded-full bg-current" aria-hidden />{hint.label} at {formatContext(Math.min(context, spec.context_tokens || context))}</span><Dot />
        <span>{hint.fit.breakdown.totalNeededGB.toFixed(1)} GiB est. RAM</span>
        {spec.capabilities.length > 0 && <><Dot /><span className="font-sans">{spec.capabilities.join(", ")}</span></>}
      </span>
      <DownloadAction model={model} onTry={onTry} />
    </div>
    {download && <DownloadProgressBar download={download} totalBytes={spec.download_bytes} />}
  </div>;
}

const Dot = () => <span className="text-fg-subtle" aria-hidden>·</span>;
