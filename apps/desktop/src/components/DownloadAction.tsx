import type { LibraryModel } from "../types";
import { canChat } from "../lib/catalog";
import { formatBytes } from "../lib/format";
import { useModels } from "../lib/useModels";
import { CheckIcon, DownloadIcon } from "./icons";
import { Button } from "./ui/Button";

/** Download, cancel, or try once installed: the one action at the end of a Find row. */
export function DownloadAction({ model, onTry }: { model: LibraryModel; onTry: () => void }) {
  const { downloads, startDownload, cancelDownload } = useModels();
  const download = downloads[model.id];
  if (model.status === "installed") return <span className="flex items-center gap-3 text-xs text-fg-muted">
    <span className="flex items-center gap-1.5"><CheckIcon className="size-3 text-ok" />Installed</span>
    {canChat(model) && <Button aria-label={"Try " + model.name} onClick={e => { e.stopPropagation(); onTry(); }} className="text-xs">Try</Button>}
  </span>;
  if (download && download.status !== "error") return <Button onClick={e => { e.stopPropagation(); cancelDownload(model.id); }} className="text-xs">Cancel download</Button>;
  return <Button aria-label={"Download " + model.name} onClick={e => { e.stopPropagation(); startDownload(model.id); }} className="text-xs"><DownloadIcon className="size-3.5" />Download · {formatBytes(model.spec.download_bytes)}</Button>;
}
