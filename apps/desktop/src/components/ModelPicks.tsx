import { formatBytes, formatContext } from "../lib/format";
import { PICKS, PICKS_CHECKED, picksFor, type Use } from "../lib/picks";
import { useHardwareProfile } from "../lib/useHardwareProfile";
import { useModels } from "../lib/useModels";
import { DownloadAction } from "./DownloadAction";
import { DownloadProgressBar } from "./DownloadProgressBar";

/** Up to three models for one use, each with the trade-off it makes on this Mac. */
export function ModelPicks({ use, onUse, onTry }: {
  use: Use; onUse: (use: Use) => void; onTry: (id: string, context: number) => void;
}) {
  const { models, downloads } = useModels();
  const { profile, loading } = useHardwareProfile();
  const { label, context } = PICKS[use];
  const picks = picksFor(use, models, profile);
  return <section aria-label="What do you want it for?" className="flex flex-col gap-3">
    <div className="flex flex-wrap items-center gap-3">
      <h2 className="text-[15px] font-semibold tracking-tight">What do you want it for?</h2>
      <div className="button-group">{(Object.keys(PICKS) as Use[]).map(key =>
        <button key={key} type="button" aria-pressed={use === key} onClick={() => onUse(key)}>{PICKS[key].label}</button>)}</div>
    </div>
    {picks.length > 0 ? <ul className="row-list">{picks.map(({ model, hint, reason, label }) => {
      const download = downloads[model.id];
      return <li key={model.id} aria-label={model.name} className="row-item">
        <p className="text-[12px] text-fg-muted">{label}</p>
        <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 className="text-[14px] font-semibold tracking-tight">{model.name}</h3>
          <span className="data text-[12px] text-fg-subtle">{model.id}</span>
        </div>
        <p className="mt-1.5 max-w-[75ch] text-[13px] leading-relaxed text-fg-muted">{reason}</p>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-fg-muted">
            <span className="data">{formatBytes(model.size_bytes)}</span>
            <span className={"flex items-center gap-1.5 " + hint.tone}><span className="size-1.5 rounded-full bg-current" aria-hidden />{hint.label} at {formatContext(context)}</span>
            <span>{hint.fit.headroomGB.toFixed(1)} GiB of memory to spare</span>
          </span>
          <DownloadAction model={model} onTry={() => onTry(model.id, context)} />
        </div>
        {download?.error ? <p role="alert" className="mt-2 text-[12px] text-danger">{download.error}</p> :
          download && <DownloadProgressBar download={download} totalBytes={model.spec.download_bytes} />}
      </li>;
    })}</ul> : !loading && <p className="rounded-card border border-dashed border-hair2 px-4 py-6 text-sm text-fg-muted">{profile?.memory_bytes
      ? `No ${label.toLowerCase()} pick fits this Mac at ${formatContext(context)} of context.`
      : "Anchor couldn't read this Mac's memory, so it can't suggest a model."}</p>}
    <p className="text-[12px] text-fg-muted">Picks checked {PICKS_CHECKED}</p>
  </section>;
}
