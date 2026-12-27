// Owns the benchmark page's backend calls: running the standard suite, loading
// results matched to this machine, and this machine's run history.
//
// Follows the same channel idiom as useComparison — a `runId` ref drops events
// from a superseded run so a stale stream can't overwrite fresh state.
import { useCallback, useEffect, useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import type { BenchProgress, BenchRepeatsMode, BenchRun, BenchSessionSummary, BenchRuntime } from "../types";
import { HEADLINE_SCENARIO, SCENARIOS_BY_COST, SUITE_ID } from "./scenarios";
import { MEASUREMENTS_EVENT } from "./useMeasurements";
import { recordUse } from "./lastUsed";

/** Runs measured on this Mac. */
const ownRuns = (runs: BenchRun[]) => runs.filter((r) => r.match_quality === "exact" && r.source === "local");

/** Live progress for one scenario. Context is derived from the scenario, so
 *  the id alone identifies the row. */
export interface ScenarioProgress {
  scenarioId: string;
  numCtx: number;
  index: number;
  total: number;
  run?: BenchRun;
}

/** Rolling buffer length for the live-run waveform. */
const WAVEFORM_LENGTH = 52;

export function useBenchmarks(modelId: string | null, runtime: BenchRuntime = "ollama") {
  const [results, setResults] = useState<BenchRun[]>([]);
  // One canonical number per model, for the status card and the share card.
  const [headline, setHeadline] = useState<BenchRun | undefined>();
  const [progress, setProgress] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [runState, setRunState] = useState<"finished" | "stopped" | "failed" | null>(null);
  const [stopping, setStopping] = useState(false);
  const stopRequested = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [scenarios, setScenarios] = useState<ScenarioProgress[]>([]);
  // Real instantaneous decode-tps readings from the backend's `sample` events
  // (token-arrival timing, not a client-side simulation) — the running
  // graphic's waveform. Left in place (not cleared) after a run finishes, so
  // the graphic reads as "last run" rather than vanishing.
  const [waveform, setWaveform] = useState<number[]>([]);
  const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
  // How far through the suite the run is, for the segmented progress bar —
  // scenario index/total, not repeat index/total. The repeat counter resets
  // once per scenario, so a bar driven by it never showed overall progress.
  const [runProgress, setRunProgress] = useState<{ index: number; total: number } | null>(null);
  const [sessions, setSessions] = useState<BenchSessionSummary[]>([]);
  const [history, setHistory] = useState<BenchRun[]>([]);
  const [historyScope, setHistoryScope] = useState<"this" | "all">("this");
  // Bumped whenever a run finishes, so a view driven by `load` knows to refetch.
  const [version, setVersion] = useState(0);
  const runId = useRef(0);
  const active = useRef(false);
  const loadId = useRef(0);
  useEffect(() => { setScenarios([]); setWaveform([]); setError(null); setRunState(null); setRunStartedAt(null); }, [modelId, runtime]);

  /** Loads one model's results in one suite. */
  const load = useCallback(
    async (id: string, suiteId: string) => {
      const requestId=++loadId.current;
      try {
        const runs = await invoke<BenchRun[]>(runtime === "mlx" ? "mlx_suite_runs" : "bench_runs_for_model", {
          modelPath:id,referencePath:id,history:false,model:id,suiteId,promptId:null,numCtx:null,
        });
        if(requestId!==loadId.current)return;
        setResults(ownRuns(runs));
        setLoadError(null);
      } catch (e) {
        if(requestId!==loadId.current)return;
        // An uninstalled model or offline Ollama already comes back as empty
        // results, so anything landing here is a real read failure.
        setResults([]);
        setLoadError(String(e));
      }
    },
    [runtime],
  );

  useEffect(() => {
    let cancelled = false;
    if (!modelId) {
      setHeadline(undefined);
      return;
    }
    invoke<BenchRun[]>(runtime === "mlx" ? "mlx_suite_runs" : "bench_runs_for_model", {
      modelPath: modelId, referencePath: modelId, history: false,
      model: modelId,
      suiteId: SUITE_ID,
      promptId: HEADLINE_SCENARIO,
      numCtx: null,
    })
      .then((runs) => !cancelled && setHeadline(ownRuns(runs)[0]))
      .catch(() => !cancelled && setHeadline(undefined));
    return () => {
      cancelled = true;
    };
  }, [modelId, runtime, version]);

  // History panel: chronological (`bench_history`), distinct from the
  // results above. `limit` is fetched generously (50) even
  // though only a handful render, so the panel's own summary line ("N runs ·
  // M models") reflects real totals rather than just what's on screen.
  useEffect(() => {
    let cancelled = false;
    const model = historyScope === "this" ? modelId : null;
    if (historyScope === "this" && !modelId) {
      setHistory([]);
      setSessions([]);
      return;
    }
    invoke<BenchSessionSummary[]>("bench_sessions", { limit: 50 })
      .then((rows) => !cancelled && setSessions(rows.filter(s => historyScope === "all" || (s.model_key ?? s.model_name) === modelId)))
      .catch((e) => !cancelled && setError(String(e)));
    invoke<BenchRun[]>(runtime === "mlx" ? "mlx_suite_runs" : "bench_history", { model, modelPath: model, referencePath: null, promptId: null, history: true, limit: 50 })
      .then((runs) => !cancelled && setHistory(runs))
      .catch(() => !cancelled && setHistory([]));
    return () => {
      cancelled = true;
    };
  }, [modelId, runtime, historyScope, version]);

  /** Ends the running suite, keeping the scenarios it already measured. The
   *  backend unloads the model and emits its usual `done`, so nothing special
   *  is needed here beyond asking it to stop. */
  const stop = useCallback(() => {
    stopRequested.current = true;
    setStopping(true);
    invoke("stop_benchmark").catch(e => {
      stopRequested.current = false;
      setStopping(false);
      setError(`Could not stop the measurement: ${String(e)}`);
    });
  }, []);

  const run = useCallback(
    (id: string, repeats: BenchRepeatsMode) => {
      if (active.current) return;
      active.current = true;
      const myRun = ++runId.current;
      recordUse(id); // feeds Storage's last-used column and its stale check
      setRunning(true);
      setRunState(null);
      setStopping(false);
      stopRequested.current = false;
      setError(null);
      setProgress("starting");
      setScenarios([]);
      setWaveform([]);
      setRunStartedAt(Date.now());
      setRunProgress(null);

      const channel = new Channel<BenchProgress>();
      channel.onmessage = (event) => {
        if (runId.current !== myRun) return; // stale run — ignore
        switch (event.kind) {
          case "status":
            setProgress(event.message);
            break;
          case "run":
            setProgress(`run ${event.index} of ${event.total} · ${event.decode_tps.toFixed(1)} tok/s`);
            break;
          case "sample":
            setWaveform((w) => [...w, event.chunks_per_sec].slice(-WAVEFORM_LENGTH));
            break;
          case "scenario_started":
            setProgress(`scenario ${event.index} of ${event.total} · ${event.scenario_id} @ ${event.num_ctx}`);
            // The bar fills as scenarios complete, so `index - 1` are done.
            setRunProgress({ index: event.index - 1, total: event.total });
            setScenarios((ss) => [
              ...ss,
              { scenarioId: event.scenario_id, numCtx: event.num_ctx, index: event.index, total: event.total },
            ]);
            break;
          case "scenario_done":
            setRunProgress({ index: event.index, total: event.total });
            setScenarios((ss) =>
              ss.map((s) => (s.scenarioId === event.run.prompt_id ? { ...s, run: event.run } : s)),
            );
            break;
          case "done":
            setRunState(stopRequested.current && event.runs.length < SCENARIOS_BY_COST.length ? "stopped" : "finished");
            setScenarios(ss => [...ss.filter(s => !event.runs.some(r => r.prompt_id === s.scenarioId)), ...event.runs.flatMap((run, i) => run.prompt_id ? [{
              scenarioId: run.prompt_id, numCtx: run.num_ctx, index: i + 1,
              total: SCENARIOS_BY_COST.length, run,
            }] : [])]);
            setProgress(null);
            setRunning(false);
            setVersion((v) => v + 1);
            window.dispatchEvent(new Event(MEASUREMENTS_EVENT));
            break;
          case "failed":
            setRunState("failed");
            setVersion((v) => v + 1);
            setProgress(null);
            setRunning(false);
            setError(event.message);
            break;
        }
      };

      invoke(runtime === "mlx" ? "run_mlx_suite" : "run_benchmark", { model: id, modelPath: id, repeats, scenario: null, onEvent: channel }).catch((e) => {
        if (runId.current !== myRun) return;
        setRunState("failed");
        setProgress(null);
        setRunning(false);
        // A failed MLX session may invalidate its earlier provisional rows.
        if (runtime === "mlx") setScenarios([]);
        setError(String(e));
        setVersion((v) => v + 1);
      }).finally(() => {
        if (runId.current === myRun) { active.current = false; setRunning(false); setStopping(false); }
      });
    },
    [runtime],
  );

  return {
    results,
    headline,
    progress,
    running,
    runState,
    stopping,
    error: error ?? loadError,
    scenarios,
    waveform,
    runStartedAt,
    runProgress,
    history,
    sessions,
    historyScope,
    setHistoryScope,
    version,
    run,
    stop,
    load,
  };
}
