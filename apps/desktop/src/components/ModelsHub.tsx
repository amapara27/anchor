import { useEffect, useRef, useState } from "react";
import type { LibraryModel, ModelsTab, PromptWait } from "../types";
import { useModels } from "../lib/useModels";
import { useHardwareProfile } from "../lib/useHardwareProfile";
import { formatBytes, formatContext } from "../lib/format";
import { canChat, NO_TEXT } from "../lib/catalog";
import { hardwareHint } from "../lib/hint";
import { fitsUpTo } from "../lib/fitsUpTo";
import { PICKS, type Use } from "../lib/picks";
import { DEFAULT_CONTEXT } from "../lib/fit";
import { FIT_CONTEXTS, setFitContext, useFitContext } from "../lib/useFitContext";
import { refreshMeasurements, useMeasurements } from "../lib/useMeasurements";
import { OUTDATED, refreshSavedChecks, useSavedChecks } from "../lib/useSavedChecks";
import { onDisk, useStorageScan } from "../lib/useStorageScan";
import { useServerStatus } from "../lib/useServerStatus";
import { ModelDetailAside } from "./ModelDetailAside";
import { FirstRun, OllamaLink } from "./FirstRun";
import { ModelPicks } from "./ModelPicks";
import { SuggestedModels } from "./SuggestedModels";
import { NewModelsNotice } from "./NewModelsNotice";
import { BrowsePage } from "./BrowsePage";
import { HuggingFacePage } from "./HuggingFacePage";
import { ModelComparison } from "./ModelComparison";
import { seconds } from "./PromptWaitSection";
import { Tabs } from "./ui/Tabs";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { ChevronRightIcon, PlusIcon, RefreshIcon, SearchIcon } from "./icons";
import { Meta, PageHeader, PrimaryButton } from "./PageHeader";

type Sort = "decode" | "tools" | "wait";

/** Where styles.css puts the inspector beside the list. */
const BESIDE = "(min-width: 1200px)";

const waitTitle = (wait: PromptWait) => wait.sizes
  .map(s => `${formatContext(s.num_ctx)}: ${seconds(s.first_ms)} first time, ${seconds(s.next_ms)} next turn`).join("\n");

export function ModelsHub({shown, openModel, initialTab = "installed", visit, onTabChange, onTry, onBenchmark, onCompareBusy}: {
  /** Pages stay mounted when you leave them, so this says whether Explore is on screen. */
  shown: boolean;
  openModel: {id: string; nonce: number} | null; initialTab?: ModelsTab;
  /** Changes each time another part of the app asks for `initialTab`. */
  visit: number;
  onCompareBusy?: (busy: boolean) => void;
  onTabChange: (tab: ModelsTab) => void;
  onTry: (id: string, context: number) => Promise<void>; onBenchmark: (id: string) => void;
}) {
  const {models, loading, error, downloads, reload, startDownload, removeModel} = useModels();
  const {profile} = useHardwareProfile();
  const fitCtx = useFitContext();
  const measurements = useMeasurements();
  const checks = useSavedChecks();
  const {status: server} = useServerStatus();
  // Re-read on install/remove/re-pull: a measurement only counts for the digest it measured.
  useEffect(() => { refreshMeasurements(); refreshSavedChecks(); }, [models]);
  const [tab, setTab] = useState<ModelsTab>(initialTab);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<LibraryModel | null>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  const selectionTrigger = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (selected && tab !== "compare") {
      inspectorRef.current?.focus({preventScroll: true});
      // Beside the list it is already in view, so the page stays where it was.
      if (!matchMedia(BESIDE).matches) inspectorRef.current?.scrollIntoView({block: "start"});
    }
  }, [selected?.id, tab]);
  const closeInspector = () => {
    // WebKit doesn't focus a clicked button, so find the installed row by its pressed state.
    const row = document.querySelector<HTMLElement>('.model-row[aria-pressed="true"]') ?? selectionTrigger.current;
    setSelected(null);
    if (row?.isConnected) row.focus();
  };
  const inspecting = selected != null && tab !== "compare";
  useEffect(() => {
    if (!inspecting) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !inspectorRef.current?.offsetParent) return;
      // Capture runs before an open layer handles Escape, so it is still in the page to yield to.
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="listbox"]')) return;
      closeInspector();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [inspecting]);
  const [pendingRemove, setPendingRemove] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [findMode, setFindMode] = useState<"discover" | "browse" | "huggingface">("discover");
  const [compared, setCompared] = useState(false);
  const [fitsOnly, setFitsOnly] = useState(false);
  const [sort, setSort] = useState<Sort | null>(null);
  useEffect(() => {
    if (initialTab === "installed" || initialTab === "compare") setTab(initialTab);
    else { setTab("discover"); setFindMode(initialTab); }
    if (initialTab === "compare") setCompared(true);
  }, [visit]);
  // Once per request: `models` changes on every download tick, which would keep bringing you back.
  const opened = useRef<number | null>(null);
  useEffect(() => {
    const model = openModel && openModel.nonce !== opened.current && models.find(m => m.id === openModel.id);
    if (!model) return;
    opened.current = openModel.nonce;
    setTab("installed"); setSelected(model);
  }, [openModel, models]);
  const installed = models.filter(m => m.status === "installed");
  const [use, setUse] = useState<Use>("chat");
  // Set once Ollama answers with no models, so the last step shows only after a first download.
  const [firstRun, setFirstRun] = useState(false);
  const connected = server?.reachable === true && !error;
  useEffect(() => { if (connected && !loading && installed.length === 0) setFirstRun(true); }, [connected, loading, installed.length]);
  const ready = firstRun ? installed.find(canChat) : undefined;
  const tryModel = (id: string, context = fitCtx) => onTry(id, Math.min(context, models.find(m => m.id === id)?.spec.context_tokens || context))
    .then(() => setFirstRun(false)).catch(e => setActionError(String(e)));
  const {scan} = useStorageScan(installed.map(m => m.id).sort().join());
  const select = (id: string) => {
    selectionTrigger.current = document.activeElement as HTMLElement;
    setSelected(models.find(m => m.id === id) ?? null);
  };
  const hintFor = (m: LibraryModel) => hardwareHint({ id: m.id, params_b: m.spec.params_b, quant: m.spec.quant,
    contextTokens: m.spec.context_tokens || DEFAULT_CONTEXT, arch: m.arch, sizeBytes: m.size_bytes,
    measuredTps: measurements[m.id]?.decode_tps_median }, profile, fitCtx);
  // Measured on a different Ollama than the one running now: still shown, but flagged.
  const staleVersion = (v: string | null | undefined) => v && server?.version && v !== server.version ? v : null;
  const staleFor = (m: LibraryModel) => staleVersion(measurements[m.id]?.ollama_version);
  const staleNote = (v: string) => `Measured on Ollama ${v}; now ${server?.version}`;
  const staleMark = <span className="text-[11px] text-warn">stale</span>;
  const rightFor = (m: LibraryModel) => checks[m.id]?.tool_check?.answers.filter(a => a.outcome === "right").length;
  const waitFor = (m: LibraryModel) => checks[m.id]?.prompt_wait?.sizes.find(s => s.num_ctx === 16384)?.first_ms;
  // Higher sorts first; a model without a value goes last.
  const score: Record<Sort, (m: LibraryModel) => number> = {
    decode: m => (canChat(m) && hintFor(m).tps?.value) || -1,
    tools: m => rightFor(m) ?? -1,
    wait: m => -(waitFor(m) ?? Number.MAX_VALUE),
  };
  const sortHeading = (key: Sort, text: string, label: string, className = "") =>
    <button type="button" aria-label={label} aria-pressed={sort === key} title={label} onClick={() => setSort(v => v === key ? null : key)} className={"flex items-center gap-1 text-left transition-colors hover:text-fg " + (sort === key ? "text-fg " : "") + className}>{text}<ChevronRightIcon className={"size-3 shrink-0 rotate-90 " + (sort === key ? "" : "opacity-50")} /></button>;
  const missing = server != null && server.local && !server.reachable && !server.installed;
  const rows = installed.filter(m => (!query || (m.name + " " + m.id).toLowerCase().includes(query.toLowerCase())) && (!fitsOnly || hintFor(m).tier === "ok"));
  if (sort) rows.sort((a, b) => score[sort](b) - score[sort](a));
  const active = selected ? models.find(m => m.id === selected.id) ?? selected : null;
  const switchTab = (next: ModelsTab) => { setTab(next); onTabChange(next); setSelected(null); if (next === "compare") setCompared(true); };
  const firstSteps = <FirstRun missing={missing} connected={connected} ready={ready} use={use} onUse={setUse} onFind={() => switchTab("discover")} onTry={tryModel}
    onAsk={m => void tryModel(m.id, PICKS[use].models.some(p => p.id === m.id) ? PICKS[use].context : fitCtx)} />;
  return <div className="scrollbar-slim min-w-0 flex-1 overflow-y-auto">
    <div className="tool-page">
      <PageHeader title={tab === "compare" ? "Compare" : "Models"}
        meta={tab !== "compare" && <>
          <Meta k="On disk">{formatBytes(onDisk(installed.reduce((sum,m) => sum + (m.size_bytes ?? 0),0), scan))}</Meta>
          <Meta k="Machine">{profile?.chip ?? "Your Mac"}{profile?.memory_bytes ? " · " + formatBytes(profile.memory_bytes) : ""}</Meta>
        </>}
        actions={<>
          <label className="flex items-center gap-2 text-[13px] text-fg-muted">Context
            <select aria-label="Fit context" value={fitCtx} onChange={e => setFitContext(Number(e.target.value))} className="select-native data">
              {FIT_CONTEXTS.map(n => <option key={n} value={n}>{formatContext(n)}</option>)}
            </select>
          </label>
          {tab !== "compare" && <PrimaryButton onClick={() => switchTab("discover")}><PlusIcon className="size-3.5" />Add model</PrimaryButton>}
        </>} />
      {missing && !(tab === "installed" && installed.length === 0) && <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-hair p-3 text-sm"><span className="flex-1">Anchor needs Ollama to run models.</span>
        <OllamaLink className="text-accent-text underline underline-offset-4">Install Ollama</OllamaLink></div>}
      <Tabs ariaLabel="Models view" value={tab === "browse" ? "discover" : tab} onChange={switchTab} items={[{key:"installed",label:"Installed",count:installed.length},{key:"discover",label:"Find"},{key:"compare",label:"Compare"}]} />
      <div className={"model-workspace " + (active && tab !== "compare" ? "has-inspector" : "")}><div className="model-content flex min-w-0 flex-col gap-5">
      {tab === "installed" && <NewModelsNotice shown={shown} installed={installed.map(m => m.id)} onSee={m => { switchTab("discover"); setFindMode("browse"); setSelected(m); }} />}
      {tab === "installed" && !loading && ready && firstSteps}
      {tab === "installed" && installed.length > 0 && <div className="flex flex-wrap items-center gap-3">
        <label className="flex h-8 min-w-[180px] flex-1 items-center gap-2 rounded-control border border-hair bg-inset px-3 transition-colors hover:border-hair2 focus-within:border-hair2 focus-within:ring-2 focus-within:ring-focus"><SearchIcon className="size-3.5 text-fg-muted" /><input aria-label="Search installed models" placeholder="Search installed models…" value={query} onChange={e => setQuery(e.target.value)} className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-fg-subtle" /></label>
        <div className="button-group"><button aria-pressed={fitsOnly} onClick={() => setFitsOnly(v=>!v)}>Fits at {formatContext(fitCtx)}</button></div>
        <button aria-label="Refresh installed models" title="Refresh installed models" onClick={reload} className="flex size-8 items-center justify-center rounded-control border border-hair text-fg-muted transition-colors hover:border-hair2 hover:text-fg"><RefreshIcon className="size-3.5" /></button>
      </div>}
      {(actionError || (error && !missing)) && <div role="alert" className="flex items-center gap-3 rounded-lg border border-hair p-3 text-sm"><span className="flex-1">{actionError ?? error}</span><button onClick={() => {setActionError(null); reload();}} className="text-accent-text">Retry</button></div>}
      {tab === "installed" && (loading ? <p role="status">Loading your models…</p> : installed.length === 0 ? firstSteps :
        <div aria-label="Installed model list" className="model-table">
          <div className="model-columns model-table-header th"><span aria-hidden>model</span><span aria-hidden>size</span><span aria-hidden>quant</span><span aria-hidden>fit @ {formatContext(fitCtx)}</span>
            {sortHeading("decode", "decode", "Sort by decode speed, fastest first")}
            {sortHeading("tools", "tools", "Sort by tool calls, most right first", "model-check")}
            {sortHeading("wait", "wait @ 16K", "Sort by wait at 16K, shortest first", "model-check whitespace-nowrap")}<span aria-hidden /></div>
          {rows.map(m => {const hint=hintFor(m); const tps=canChat(m) ? hint.tps : null; const stale=staleFor(m); const check=checks[m.id]?.tool_check; const wait=checks[m.id]?.prompt_wait; const waitMs=waitFor(m); const oldCheck=staleVersion(check?.ollama_version); const oldWait=staleVersion(wait?.ollama_version);
            const unchecked=(outdated: boolean | undefined) => !canChat(m) ? NO_TEXT : outdated ? OUTDATED : "Not checked yet";
            const cell=(name: string) => `model-${name}-${m.id}`; return <button key={m.id} aria-label={"Inspect " + m.name} aria-describedby={["size","fit","speed","tools","wait"].map(cell).join(" ")} aria-pressed={active?.id === m.id} onClick={() => select(m.id)} className="model-columns model-row">
            <span className="flex min-w-0 items-baseline gap-2.5"><span className="truncate text-[13px] font-medium">{m.name}</span>{m.id !== m.name && <span className="data truncate text-[11px] text-fg-subtle">{m.id}</span>}</span>
            <span id={cell("size")} className="data text-[12px] text-fg-muted">{formatBytes(m.size_bytes)}</span><span className="data text-[12px] text-fg-muted">{m.spec.quant}</span>
            <span id={cell("fit")} title={fitsUpTo(m, profile) ?? undefined} className={"flex items-center gap-1.5 text-[12px] " + hint.tone}><span className="size-1.5 shrink-0 rounded-full bg-current" aria-hidden />{hint.label}</span>
            <span id={cell("speed")} className="flex items-baseline gap-1.5 whitespace-nowrap text-fg-muted" title={!canChat(m) ? NO_TEXT : tps ? (tps.source === "measured" ? stale ? staleNote(stale) : "Measured on this Mac" : "Estimated") : "Speed unknown"}><span className="data text-[12px] text-fg">{tps ? hint.tpsLabel : "—"}</span><span className={"text-[11px] " + (stale ? "text-warn" : "text-fg-subtle")}>{tps ? tps.source === "measured" ? stale ? "stale" : "measured" : "est." : ""}</span></span>
            <span id={cell("tools")} className="model-check items-baseline gap-1.5 whitespace-nowrap" title={check ? oldCheck ? staleNote(oldCheck) : `${rightFor(m)} of ${check.answers.length} right` : unchecked(checks[m.id]?.tool_check_outdated)}><span className="data text-[12px]">{check ? `${rightFor(m)}/${check.answers.length}` : "—"}</span>{oldCheck && staleMark}</span>
            <span id={cell("wait")} className="model-check items-baseline gap-1.5 whitespace-nowrap" title={wait ? [waitTitle(wait), oldWait && staleNote(oldWait)].filter(Boolean).join("\n") : unchecked(checks[m.id]?.prompt_wait_outdated)}><span className="data text-[12px]">{waitMs != null ? seconds(waitMs) : "—"}</span>{waitMs != null && oldWait && staleMark}</span>
            <ChevronRightIcon className="size-3.5 text-fg-subtle" />
          </button>})}
          {rows.length === 0 && <p className="border-t border-hair px-4 py-8 text-sm text-fg-muted">No models match these filters.</p>}
        </div>)}
      {(tab === "discover" || tab === "browse") && <div>
        <div className="button-group mb-5">{([['discover','Suggested'],['browse','Ollama library'],['huggingface','Hugging Face']] as const).map(([mode,label])=><button key={mode} aria-pressed={findMode === mode} onClick={() => setFindMode(mode)}>{label}</button>)}</div>
        {findMode === "discover" ? <div className="flex flex-col gap-8"><ModelPicks use={use} onUse={setUse} onTry={tryModel} /><SuggestedModels onSelect={select} onTry={tryModel} /></div> : findMode === "huggingface" ? <HuggingFacePage onSelect={setSelected} onTry={tryModel} selectedId={selected?.id ?? null} /> : <BrowsePage onTry={tryModel} onSelect={setSelected} selectedTag={selected?.id ?? null} />}
      </div>}
      {compared && <div hidden={tab !== "compare"}><ModelComparison shown={shown && tab === "compare"} onBusy={onCompareBusy} /></div>}
      </div>
      {active && tab !== "compare" && <section ref={inspectorRef} tabIndex={-1} aria-label="Model inspector" className="model-inspector scrollbar-slim">
        <ModelDetailAside key={active.id} onClose={closeInspector} model={active} context={fitCtx} measured={measurements[active.id]}
          ollamaVersion={server?.version ?? null} host={server?.host || "http://localhost:11434"} hostLocal={server?.local ?? true}
          onSelectTag={setSelected} download={downloads[active.id]} hardware={profile}
          onDownload={() => startDownload(active.id)} onRemove={() => setPendingRemove(true)}
          onOpenInChat={context => tryModel(active.id, context)} onBenchmark={() => onBenchmark(active.id)} />
      </section>}
      </div>
      <ConfirmDialog open={pendingRemove} title="Remove model?" body={"Remove " + (active?.name ?? "model") + " from disk? You can download it again, or create it again if it is a copy you made."} confirmLabel="Remove" onCancel={() => setPendingRemove(false)} onConfirm={() => {
        setPendingRemove(false); if(active) void removeModel(active.id).then(()=>setSelected(null)).catch(e=>setActionError(String(e)));
      }} />
    </div>
  </div>;
}
