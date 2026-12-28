import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import type { ModelsTab, Tab, Preset } from "./types";
import { ModelsProvider, useModels } from "./lib/useModels";
import { ChatProvider, useChat } from "./lib/useChat";
import { TitleBar } from "./components/TitleBar";
import { ChatWorkspace } from "./components/ChatWorkspace";
import { ModelsHub } from "./components/ModelsHub";
import { ModelComparison } from "./components/ModelComparison";
import { ContextPicker } from "./components/ContextPicker";
import { NeedsOllama } from "./components/FirstRun";
import { PageHeader } from "./components/PageHeader";
import { StoragePage } from "./components/StoragePage";
import { BenchmarksPage } from "./components/BenchmarksPage";
import { SettingsPage } from "./components/SettingsPage";
import { CommandPalette } from "./components/CommandPalette";
import { UpdateBanner } from "./components/UpdateBanner";
import { ChatIcon, CompareIcon, LayersIcon, SettingsIcon, StorageIcon, ZapIcon } from "./components/icons";
import { useHardwareProfile } from "./lib/useHardwareProfile";
import { formatBytes } from "./lib/format";
import { layerOpen } from "./lib/layerOpen";
import { useQuickMeasure } from "./lib/useQuickMeasure";
import { useRuleCheck, useToolCheck } from "./lib/useToolCheck";
import { usePromptWait } from "./lib/usePromptWait";
import { progressText, usePromptSets } from "./lib/usePromptSets";
import { judgeReady, setReady, useSavedComparisons } from "./lib/useSavedComparisons";
import { TRIAL_PRESET } from "./lib/usePresets";

export default function App() {
  return <ModelsProvider><ChatProvider><Workspace /></ChatProvider></ModelsProvider>;
}

/** Sidebar order, which ⌘1 to ⌘6 follow. */
const TOOLS = [
  {id: "models", sub: "installed", label: "Explore", icon: LayersIcon},
  {id: "benchmarks", label: "Benchmark", icon: ZapIcon},
  {id: "chat", label: "Try", icon: ChatIcon},
  {id: "compare", label: "Compare", icon: CompareIcon},
  {id: "storage", label: "Storage", icon: StorageIcon},
  {id: "settings", label: "Settings", icon: SettingsIcon},
] as const;

function Workspace() {
  const [tab, setTab] = useState<Tab>("models");
  const [collapsed, setCollapsed] = useState(() => window.innerWidth < 980);
  const { profile } = useHardwareProfile();
  const [visited, setVisited] = useState<Set<Tab>>(new Set(["models"]));
  const [modelsTab, setModelsTab] = useState<ModelsTab>("installed");
  // Counts requests, so asking for the same view again still opens it.
  const [modelsVisit, setModelsVisit] = useState(0);
  const [comparisonBusy, setComparisonBusy] = useState(false);
  const [benchmarkBusy, setBenchmarkBusy] = useState(false);
  const [mlxDownload, setMlxDownload] = useState<string | null>(null);
  const quick = useQuickMeasure();
  const toolCheck = useToolCheck();
  const ruleCheck = useRuleCheck();
  const promptWait = usePromptWait();
  const promptSets = usePromptSets();
  const compared = useSavedComparisons();
  const readySet = compared.list.find(c => c.id === compared.readyId);
  const [jobError, setJobError] = useState("");
  const stopJob = (command: string) => { void invoke(command).catch(e=>setJobError(String(e))); };
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [openModel, setOpenModel] = useState<{ id: string; nonce: number } | null>(null);
  const [benchModel, setBenchModel] = useState<{ id: string; nonce: number } | null>(null);
  const { downloads, cancelDownload, dismissDownload } = useModels();
  const { create, runningIds, stop, conversations } = useChat();
  const navigate = (next: Tab, sub?: ModelsTab) => {
    // Compare used to be a tab in Explore, and links still say so.
    const page = sub === "compare" ? "compare" : next;
    setVisited(v => new Set([...v, page]));
    setTab(page);
    if (sub && sub !== "compare") { setModelsTab(sub); setModelsVisit(v => v + 1); }
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      // ⌘ alone: Ctrl, Option and Shift combinations stay with the text field.
      if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat) return;
      const letter = e.key.toLowerCase(), digit = Number(/^Digit([1-6])$/.exec(e.code)?.[1]);
      if (layerOpen() && !(paletteOpen && letter === "k")) return;
      if (letter === "k") setPaletteOpen(o => !o);
      else if (letter === ",") navigate("settings");
      else if (digit) { const tool = TOOLS[digit - 1]; navigate(tool.id, "sub" in tool ? tool.sub : undefined); }
      else if (letter === "n") {
        flushSync(() => navigate("chat"));
        // The button keeps its own rules: off without a model or while a reply is written.
        document.querySelector<HTMLElement>("[data-new-chat]")?.click();
        document.querySelector<HTMLElement>('textarea[aria-label="Message"]')?.focus();
      } else if (letter === "f") {
        const search = Array.from(document.querySelectorAll<HTMLInputElement>('main input:is([aria-label^="Search"], [aria-label^="Filter"])')).find(i => i.offsetParent);
        if (!search) return;
        search.focus(); search.select();
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [paletteOpen]);
  const tryModel = async (id: string, context: number) => {
    const presets = await invoke<Preset[]>("list_presets");
    const defaults = presets.find(p=>p.id === "default");
    const preset = {...defaults, id: TRIAL_PRESET + context, name: context / 1024 + "K context", system: defaults?.system ?? null, temperature: defaults?.temperature ?? null, top_p: defaults?.top_p ?? null, model: null, num_ctx: context, created_ms: Date.now()};
    await invoke("save_preset", {preset});
    window.dispatchEvent(new Event("anchor:presets"));
    await create(id, preset.id);
    flushSync(() => navigate("chat"));
    document.querySelector<HTMLElement>('textarea[aria-label="Message"]')?.focus();
  };
  // Runs take turns, so Try can say which one a message is waiting for.
  const busyWith = benchmarkBusy || quick.running ? "the benchmark" : comparisonBusy ? "the comparison" : promptSets.running ? "the prompt set"
    : toolCheck.running ? "the tool call check" : ruleCheck.running ? "the early rules check" : promptWait.running ? "the long prompt check" : null;
  const inspectModel = (id: string) => { navigate("models", "installed"); setOpenModel({ id, nonce: Date.now() }); };
  return <div className="flex h-dvh flex-col overflow-hidden">
    <TitleBar onOpenModel={inspectModel} onOpenPalette={() => setPaletteOpen(true)} collapsed={collapsed} onToggleSidebar={() => setCollapsed(v => !v)} />
    <UpdateBanner />
    <div className="flex min-h-0 flex-1">
    <nav aria-label="Tools" className="tool-sidebar" data-collapsed={collapsed}>
      {TOOLS.map(item => {
        const sub = "sub" in item ? item.sub : undefined;
        return <button key={item.label} aria-label={item.label} title={item.label} onClick={() => navigate(item.id, sub)} aria-current={tab === item.id ? "page" : undefined} className="tool-nav-item">
          <item.icon className="size-[18px] shrink-0" /><span className="tool-nav-label">{item.label}</span>
        </button>;
      })}
      <div className="tool-sidebar-footer"><p className="text-fg">{profile?.chip ?? "This Mac"}</p><p className="data">{profile?.memory_bytes ? formatBytes(profile.memory_bytes) + " memory" : "Hardware unavailable"}</p></div>
    </nav>
    {/* Mounted once per tool: navigation never discards a running job or draft. */}
    {Array.from(visited).map(page => <main key={page} hidden={tab !== page} className={tab !== page ? "hidden" : "flex min-h-0 flex-1 overflow-hidden"}>
      {page === "models" ? <ModelsHub shown={tab === "models"} openModel={openModel} initialTab={modelsTab} visit={modelsVisit} onTabChange={setModelsTab} onTry={tryModel} onBenchmark={id => { setBenchModel({id, nonce: Date.now()}); navigate("benchmarks"); }} benchmarking={benchmarkBusy} /> :
       page === "chat" ? <ChatWorkspace busyWith={busyWith} /> :
       <div className="scrollbar-slim min-w-0 flex-1 overflow-y-auto"><div className="tool-page">
         {page === "compare" && <><PageHeader title="Compare" actions={<ContextPicker />} /><NeedsOllama /><ModelComparison shown={tab === "compare"} onBusy={setComparisonBusy} /></>}
         {page === "storage" && <StoragePage />}
         {page === "benchmarks" && <BenchmarksPage openModel={benchModel} onBusy={setBenchmarkBusy} onDownloadChange={setMlxDownload} />}
         {page === "settings" && <SettingsPage />}
       </div></div>}
    </main>)}
    </div>
    {(Object.keys(downloads).length > 0 || runningIds.size > 0 || comparisonBusy || benchmarkBusy || mlxDownload || quick.running || toolCheck.running || ruleCheck.running || promptWait.running || promptSets.running || readySet || jobError) && <div role="status" aria-label="Activity" className="flex shrink-0 flex-wrap gap-4 border-t border-hair bg-chrome px-5 py-2 text-xs">
      {mlxDownload && <span>Downloading {mlxDownload} <button onClick={() => stopJob("cancel_mlx_download")} className="text-accent-text">Cancel MLX download</button></span>}
      {comparisonBusy && <span>Comparison running <button onClick={() => stopJob("stop_comparison")} className="text-accent-text">Stop comparison</button></span>}
      {(benchmarkBusy || quick.running) && <span>{quick.running && !benchmarkBusy ? `Measuring ${quick.running}` : "Benchmark running"} <button onClick={() => stopJob("stop_benchmark")} className="text-accent-text">Stop benchmark</button></span>}
      {toolCheck.running && <span>Checking tool calls on {toolCheck.running} <button onClick={() => stopJob("stop_tool_check")} className="text-accent-text">Stop check</button></span>}
      {ruleCheck.running && <span>Checking early rules on {ruleCheck.running} <button onClick={() => stopJob("stop_rule_check")} className="text-accent-text">Stop rules check</button></span>}
      {promptWait.running && <span>Measuring long prompts on {promptWait.running} <button onClick={() => stopJob("stop_prompt_wait")} className="text-accent-text">Stop measuring</button></span>}
      {promptSets.running && <span>Running {promptSets.running}: {progressText(promptSets.progress)} <button onClick={() => stopJob("stop_comparison")} className="text-accent-text">Stop set</button></span>}
      {readySet && <span className="flex items-center gap-2">{readySet.set_name} is ready to judge<button onClick={() => { navigate("models", "compare"); judgeReady(); }} className="text-accent-text">Judge it</button><button onClick={() => setReady(null)} className="text-accent-text">Dismiss</button></span>}
      {jobError && <span role="alert">{jobError}<button onClick={()=>setJobError("")}>Dismiss</button></span>}
      {Object.values(downloads).map(d => <span key={d.modelId} className="flex items-center gap-2">{d.modelId}: {d.error ?? d.status}
        {d.status === "downloading" && <button onClick={() => cancelDownload(d.modelId)} className="text-accent-text">Cancel download</button>}
        {d.status === "error" && <button onClick={() => dismissDownload(d.modelId)} className="text-accent-text">Dismiss</button>}</span>)}
      {Array.from(runningIds).map(id => <span key={id} className="flex items-center gap-2">Trying {conversations.find(c => c.id === id)?.model}
        <button onClick={() => stop(id)} className="text-accent-text">Stop</button></span>)}
    </div>}
    <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} onNavigate={navigate} onJumpToModel={inspectModel} />
  </div>;
}
