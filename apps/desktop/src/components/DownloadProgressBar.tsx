import { formatBytes } from "../lib/format";
import { useModels } from "../lib/useModels";
import type { DownloadState } from "../types";
import { Button } from "./ui/Button";

/** Shared accent progress track — the fill bar reused by every download UI. */
export function ProgressTrack({ pct, className = "h-1.5" }: { pct: number; className?: string }) {
  return (
    <div
      className={`${className} overflow-hidden rounded-[2px] bg-raised`}
      role="progressbar"
      aria-valuenow={pct}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div
        className="h-full rounded-[2px] bg-accent transition-[width] duration-150 ease-out"
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

/** A download wherever it shows: label, bytes and track, or what went wrong and the way out. */
export function DownloadProgressBar({ download, totalBytes }: { download: DownloadState; totalBytes: number }) {
  const { startDownload, dismissDownload } = useModels();
  // Some of these sit in a row that opens the model when clicked.
  if (download.status === "error") return (
    <div role="alert" onClick={e => e.stopPropagation()} className="mt-3 flex flex-wrap items-center gap-x-1 gap-y-2 text-[12px]">
      <p className="mr-2 min-w-0 text-danger wrap-anywhere">{download.error}</p>
      <Button onClick={() => startDownload(download.modelId)} className="text-xs">Try again</Button>
      <Button variant="text" onClick={() => dismissDownload(download.modelId)} className="text-xs">Dismiss</Button>
    </div>
  );
  const pct = Math.round(download.progress * 100);
  const verifying = download.status === "verifying";
  return (
    <div className="mt-3">
      <div className="mb-1.5 flex items-center justify-between text-xs">
        <span className="font-medium text-fg-muted">{verifying ? "Verifying…" : "Downloading…"}</span>
        <span className="data text-fg-subtle">
          {formatBytes(download.receivedBytes)} / {formatBytes(totalBytes)}
        </span>
      </div>
      <ProgressTrack pct={verifying ? 100 : pct} />
    </div>
  );
}
