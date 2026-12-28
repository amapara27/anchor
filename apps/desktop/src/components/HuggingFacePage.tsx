import { useEffect, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import type { ArchMeta, HfModel, HfRepo, HfVersion, LibraryModel, QuantId } from "../types";
import { useModels } from "../lib/useModels";
import { useHardwareProfile } from "../lib/useHardwareProfile";
import { formatBytes, formatContext, formatParams } from "../lib/format";
import { DEFAULT_CONTEXT } from "../lib/fit";
import { hardwareHint } from "../lib/hint";
import { quantMeta } from "../lib/quant";
import { useFitContext } from "../lib/useFitContext";
import { DownloadProgressBar } from "./DownloadProgressBar";
import { CheckIcon, ChevronRightIcon, DownloadIcon, SearchIcon } from "./icons";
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

// The opening list is the same for the whole session.
let popular: Promise<HfModel[]> | null = null;
const loadModels = (query: string) => {
  const load = () => invoke<HfModel[]>("hugging_face_models", { query });
  if (query) return load();
  popular ??= load().catch(e => { popular = null; throw e; });
  return popular;
};
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
/** The size a list row is judged at: most repos have it and most people pick it. */
const ROW_QUANT = "Q4_K_M";

/** Popular models and search on Hugging Face, then the versions of one repo that Ollama can download. */
export function HuggingFacePage({ onSelect, onTry, selectedId }: { onSelect: (model: LibraryModel) => void; onTry: (id: string) => void; selectedId: string | null }) {
  const { models, downloads, startDownload, cancelDownload } = useModels();
  const { profile } = useHardwareProfile();
  const context = useFitContext();
  const [input, setInput] = useState("");
  const [list, setList] = useState<{ query: string; models: HfModel[] | null; error?: string }>({ query: "", models: null });
  const [fitsOnly, setFitsOnly] = useState(true);
  /** The repo being read or shown, which takes the list's place. */
  const [opened, setOpened] = useState<string | null>(null);
  const [repo, setRepo] = useState<HfRepo | null>(null);
  const [arch, setArch] = useState<ArchMeta | null>(null);
  const [busy, setBusy] = useState<"repo" | "header" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only the latest request may write its answer.
  const latest = useRef(0), latestList = useRef(0);
  const back = useRef<HTMLButtonElement>(null), box = useRef<HTMLInputElement>(null), openedFrom = useRef<HTMLElement | null>(null);

  const search = async (query: string) => {
    const run = ++latestList.current;
    setList({ query, models: null });
    const next = await loadModels(query).then(models => ({ query, models }), e => ({ query, models: null, error: String(e) }));
    if (run === latestList.current) setList(next);
  };
  useEffect(() => { void search(""); }, []);

  const open = async (input: string, from: HTMLElement | null) => {
    const run = ++latest.current;
    const current = () => run === latest.current;
    openedFrom.current = from;
    flushSync(() => { setOpened(input); setRepo(null); setArch(null); setError(null); setBusy("repo"); });
    if (from) back.current?.focus();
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
  const close = () => {
    latest.current++;
    flushSync(() => { setOpened(null); setRepo(null); setArch(null); setError(null); setBusy(null); });
  };
  const goBack = () => {
    close();
    (openedFrom.current?.offsetParent ? openedFrom.current : box.current)?.focus();
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = input.trim();
    // Links and owner/repo names have a slash and no spaces; anything else is a search.
    if (/^\S+\/\S+$/.test(text)) { void open(text, null); return; }
    close();
    void search(text);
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
    repo.updated && `Updated ${day(repo.updated)}`,
  ].filter(Boolean).join(" · ");

  const rows = list.models?.map(model => ({ model, hint: model.params_b == null ? null : hardwareHint({ id: model.id, params_b: model.params_b,
    quant: ROW_QUANT, contextTokens: model.context_tokens ?? DEFAULT_CONTEXT }, profile, context) }));
  const shown = rows?.filter(({ hint }) => !fitsOnly || !hint || !["partly_cpu", "wont_fit"].includes(hint.tier));
  const hidden = rows && shown ? rows.length - shown.length : 0;

  return <div className="flex flex-col gap-4">
    <form onSubmit={submit} className="flex flex-wrap items-center gap-3">
      <label className="flex h-8 min-w-[180px] flex-1 items-center gap-2 rounded-control border border-hair bg-inset px-3 transition-colors hover:border-hair2 focus-within:border-hair2 focus-within:ring-2 focus-within:ring-focus">
        <SearchIcon className="size-3.5 text-fg-muted" />
        <input ref={box} aria-label="Search Hugging Face or paste a link" placeholder="Search Hugging Face or paste a link" value={input} onChange={e => setInput(e.target.value)}
          autoCapitalize="off" autoCorrect="off" spellCheck={false} className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-fg-subtle" />
      </label>
      <Button type="submit" className="h-8 text-[13px]">Search</Button>
      {opened == null && <div className="button-group"><button type="button" aria-pressed={fitsOnly} onClick={() => setFitsOnly(v => !v)}>Fits at {formatContext(context)}</button></div>}
    </form>
    <section hidden={opened != null} aria-label="Hugging Face models" className="flex flex-col gap-3">
      <h2 className="text-[15px] font-semibold tracking-tight">{list.query ? `Results for “${list.query}”` : "Popular on Hugging Face"}</h2>
      {list.error ? <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-hair p-3 text-[13px]">{list.error}<Button onClick={() => void search(list.query)} className="text-xs">Try again</Button></div> :
        !shown ? <p role="status" className="text-[13px] text-fg-muted">{list.query ? "Searching Hugging Face…" : "Loading popular models…"}</p> :
        <>
          {shown.length > 0 ? <div className="row-list">{shown.map(({ model, hint }) => <ModelRow key={model.id} model={model} hint={hint} context={context} onOpen={from => void open(model.id, from)} />)}</div> :
            <p className="rounded-card border border-dashed border-hair2 px-4 py-10 text-center text-sm text-fg-muted">{hidden > 0 ? "None of these models fit this Mac." : "No models match. Try fewer words, or paste a link."}</p>}
          <p className="text-[12px] text-fg-muted">{hidden > 0 && `${hidden === 1 ? "1 larger model is" : `${hidden} larger models are`} hidden. `}Fit here is an estimate at {ROW_QUANT}. Open a model for the sizes it comes in.</p>
        </>}
    </section>
    {opened != null && <button ref={back} type="button" onClick={goBack} className="flex items-center gap-1 self-start text-[13px] text-accent-text"><ChevronRightIcon className="size-3.5 rotate-180" />{list.query ? "Back to results" : "Back to popular models"}</button>}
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

function ModelRow({ model, hint, context, onOpen }: {
  model: HfModel; hint: ReturnType<typeof hardwareHint> | null; context: number; onOpen: (from: HTMLElement | null) => void;
}) {
  const name = useRef<HTMLButtonElement>(null);
  const [owner, title] = model.id.split("/");
  const facts = [
    model.params_b != null && formatParams(model.params_b),
    hint && `about ${hint.fit.breakdown.weightsGB.toFixed(1)} GiB`,
    model.downloads != null && `${model.downloads.toLocaleString("en-US", { notation: "compact" })} downloads in 30 days`,
    model.updated && `updated ${day(model.updated)}`,
  ].filter(Boolean).join(" · ");
  // The name is the button; its click, like one anywhere on the row, is handled here.
  return <div onClick={() => onOpen(name.current)} className="row-item cursor-pointer">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h3 className="min-w-0 text-[14px] font-semibold tracking-tight wrap-anywhere"><button ref={name} type="button" aria-label={"Show versions of " + model.id} className="text-left">{title}</button></h3>
      <span className="data text-[12px] text-fg-subtle">{owner}</span>
      {hint && <span className={"ml-auto flex items-center gap-1.5 text-[12px] " + hint.tone}><span className="size-1.5 rounded-full bg-current" aria-hidden />{hint.label} at {formatContext(Math.min(context, model.context_tokens ?? context))}</span>}
    </div>
    <p className="mt-1.5 text-[12px] text-fg-muted">{facts}</p>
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
  // The label is the button; its click, like one anywhere on the row, is handled here.
  return <div onClick={() => onSelect(model)} className="row-item cursor-pointer">
    <div className="flex flex-wrap items-center gap-3">
      <div className="min-w-[180px] flex-1">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 className="data break-all text-[13px] font-semibold"><button type="button" aria-label={"Inspect " + version.file} className="text-left">{label}</button></h3>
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
    {download && <DownloadProgressBar download={download} totalBytes={model.size_bytes ?? 0} />}
  </div>;
}
