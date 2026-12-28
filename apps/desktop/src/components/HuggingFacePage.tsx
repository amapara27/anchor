import { useEffect, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ArchMeta, HfRepo, HfVersion, LibraryModel, QuantId } from "../types";
import { useModels } from "../lib/useModels";
import { useHardwareProfile } from "../lib/useHardwareProfile";
import { formatBytes, formatContext } from "../lib/format";
import { DEFAULT_CONTEXT } from "../lib/fit";
import { hardwareHint } from "../lib/hint";
import { quantMeta } from "../lib/quant";
import { useFitContext } from "../lib/useFitContext";
import { DownloadProgressBar } from "./DownloadProgressBar";
import { CheckIcon, DownloadIcon, SearchIcon } from "./icons";
import { Button } from "./ui/Button";

/** A version as the inspector and the fit engine read any other model. */
function toModel(repo: HfRepo, v: HfVersion, arch: ArchMeta | null): LibraryModel {
  const context = (v.described && repo.context_tokens) || DEFAULT_CONTEXT;
  const [publisher, name] = repo.id.split("/");
  // Without a published count, work back from the size: only the labelled estimate uses it.
  const params_b = (v.described && repo.params_b) || (v.size_bytes * 8) / quantMeta(v.quant as QuantId).bpw / 1e9;
  return {
    id: v.id, name: `${name} ${v.quant ?? v.file}`, family: name, size_bytes: v.size_bytes, status: "available",
    parameter_size: null, quantization: v.quant, context_tokens: context, modified_at: null, publisher,
    arch: v.described ? arch : null,
    spec: { params_b, quant: v.quant ?? "unknown", context_tokens: context, download_bytes: v.size_bytes,
      blurb: `${v.file} from ${repo.id} on Hugging Face.`, use_cases: [], publisher, capabilities: [] },
    tags: [], note: "",
  };
}

/** Finds the versions of one Hugging Face repo that Ollama can download. */
export function HuggingFacePage({ onSelect, onTry, selectedId }: { onSelect: (model: LibraryModel) => void; onTry: (id: string) => void; selectedId: string | null }) {
  const { models, downloads, startDownload, cancelDownload } = useModels();
  const { profile } = useHardwareProfile();
  const context = useFitContext();
  const [input, setInput] = useState("");
  const [repo, setRepo] = useState<HfRepo | null>(null);
  const [arch, setArch] = useState<ArchMeta | null>(null);
  const [busy, setBusy] = useState<"repo" | "header" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only the latest request may write its answer.
  const latest = useRef(0);

  const find = async (e: FormEvent) => {
    e.preventDefault();
    if (!input.trim()) return;
    const run = ++latest.current;
    const current = () => run === latest.current;
    setRepo(null); setArch(null); setError(null); setBusy("repo");
    try {
      const found = await invoke<HfRepo>("hugging_face_repo", { input });
      if (!current()) return;
      setRepo(found);
      const { file, digest } = found.versions.find(v => v.described) ?? found.versions[0];
      setBusy("header");
      // Without the header the verdicts stay estimates, and say so.
      const read = await invoke<ArchMeta | null>("hugging_face_arch", { repo: found.id, file, digest }).catch(() => null);
      if (current()) setArch(read);
    } catch (e) {
      if (current()) setError(String(e));
    } finally {
      if (current()) setBusy(null);
    }
  };

  // An inspector opened before the header was read gets the exact figures too.
  useEffect(() => {
    const open = arch && repo?.versions.find(v => v.described && v.id === selectedId);
    if (open) onSelect(toModel(repo!, open, arch));
  }, [arch]);

  // Ollama ignores case in names, so a model pulled elsewhere may be spelled differently.
  const installed = new Map(models.filter(m => m.status === "installed").map(m => [m.id.toLowerCase(), m]));
  const facts = repo && [
    repo.downloads != null && `${repo.downloads.toLocaleString("en-US")} downloads in 30 days`,
    `License: ${repo.license ?? "not stated"}`,
    repo.updated && `Updated ${new Date(repo.updated).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}`,
  ].filter(Boolean).join(" · ");

  return <div className="flex flex-col gap-4">
    <form onSubmit={find} className="flex flex-wrap items-center gap-3">
      <label className="flex h-8 min-w-[180px] flex-1 items-center gap-2 rounded-control border border-hair bg-inset px-3 transition-colors hover:border-hair2 focus-within:border-hair2 focus-within:ring-2 focus-within:ring-accent-line">
        <SearchIcon className="size-3.5 text-fg-muted" />
        <input aria-label="Paste a Hugging Face link or name" placeholder="Paste a Hugging Face link or name" value={input} onChange={e => setInput(e.target.value)}
          autoCapitalize="off" autoCorrect="off" spellCheck={false} className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-fg-subtle" />
      </label>
      <Button type="submit" disabled={!input.trim() || busy === "repo"} className="h-8 text-[13px]">Show versions</Button>
    </form>
    {busy === "repo" && <p role="status" className="text-[13px] text-fg-muted">Looking it up on Hugging Face…</p>}
    {error && <p role="alert" className="rounded-lg border border-hair p-3 text-[13px]">{error}</p>}
    {repo && <section aria-label="Hugging Face versions" className="flex flex-col gap-3">
      <div>
        <h2 className="data break-words text-[14px] font-semibold">{repo.id}</h2>
        <p className="mt-1 text-[12px] text-fg-muted">{facts}</p>
        {busy === "header" && <p role="status" className="mt-1 text-[12px] text-fg-muted">Reading the model's details for an exact fit…</p>}
      </div>
      <div className="row-list">{repo.versions.map(v => {
        const have = installed.get(v.id.toLowerCase());
        return <VersionRow key={v.id} version={v} model={have ?? toModel(repo, v, arch)} linked={v.id === repo.linked} context={context} hardware={profile}
          download={downloads[v.id]} onSelect={onSelect} onTry={onTry} onDownload={() => startDownload(v.id)} onCancel={() => cancelDownload(v.id)} />;
      })}</div>
      {repo.projector_bytes > 0 && <p className="text-[12px] text-fg-muted">Sizes include about {formatBytes(repo.projector_bytes)} for reading images, which Ollama downloads too.</p>}
      {repo.split > 0 && <p className="text-[12px] text-fg-muted">{repo.split === 1 ? "1 version is" : `${repo.split} versions are`} left out: split into several files, which Ollama can't download.</p>}
      {repo.skipped > 0 && <p className="text-[12px] text-fg-muted">{repo.skipped === 1 ? "1 other GGUF file is" : `${repo.skipped} other GGUF files are`} left out, because Ollama can't download files in folders or with names it doesn't accept.</p>}
    </section>}
  </div>;
}

function VersionRow({ version, model, linked, context, hardware, download, onSelect, onTry, onDownload, onCancel }: {
  version: HfVersion; model: LibraryModel; linked: boolean; context: number;
  hardware: Parameters<typeof hardwareHint>[1];
  download?: ReturnType<typeof useModels>["downloads"][string];
  onSelect: (model: LibraryModel) => void; onTry: (id: string) => void; onDownload: () => void; onCancel: () => void;
}) {
  const { spec } = model;
  const hint = hardwareHint({ id: model.id, params_b: spec.params_b, quant: spec.quant, contextTokens: spec.context_tokens || DEFAULT_CONTEXT,
    arch: model.arch, sizeBytes: model.size_bytes }, hardware, context);
  const label = version.quant ?? version.file;
  const failed = download?.status === "error";
  return <div role="button" tabIndex={0} aria-label={"Inspect " + version.file} onClick={() => onSelect(model)} onKeyDown={e => {
    if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onSelect(model); }
  }} className="row-item cursor-pointer">
    <div className="flex flex-wrap items-center gap-3">
      <div className="min-w-[180px] flex-1">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 className="data break-all text-[13px] font-semibold">{label}</h3>
          {linked && <span className="text-[12px] text-accent-text">From your link</span>}
          <span className="data text-[12px] text-fg-muted">{formatBytes(model.size_bytes)}</span>
          <span className={"flex items-center gap-1.5 text-[12px] " + hint.tone}><span className="size-1.5 rounded-full bg-current" aria-hidden />{hint.label} at {formatContext(Math.min(context, spec.context_tokens || DEFAULT_CONTEXT))}
            {hint.tier !== "unknown" && hint.fit.kvSource === "estimated" && <span className="text-fg-subtle">(estimate)</span>}</span>
        </div>
        {label !== version.file && <p className="data mt-1 truncate text-[11px] text-fg-subtle" title={version.file}>{version.file}</p>}
      </div>
      {model.status === "installed" ? <span className="flex items-center gap-3 text-xs text-fg-muted">
          <span className="flex items-center gap-1.5"><CheckIcon className="size-3 text-ok" />Installed</span>
          <Button aria-label={"Try " + version.file} onClick={e => { e.stopPropagation(); onTry(model.id); }} className="text-xs">Try</Button>
        </span> :
        download && !failed ? <Button onClick={e => { e.stopPropagation(); onCancel(); }} className="text-xs">Cancel download</Button> :
        <Button aria-label={"Download " + version.file} onClick={e => { e.stopPropagation(); onDownload(); }} className="text-xs"><DownloadIcon className="size-3.5" />Download</Button>}
    </div>
    {failed ? <p role="alert" className="mt-2 text-[12px] text-danger">{download.error}</p> : download && <DownloadProgressBar download={download} totalBytes={model.size_bytes ?? 0} />}
  </div>;
}
