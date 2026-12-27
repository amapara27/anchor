import type { MlxSuiteSummary } from "../types";
import { formatBytes } from "../lib/format";
import { ChevronRightIcon } from "./icons";

const bytes = (value: number | null) => value == null ? "—" : value === 0 ? "0 B" : formatBytes(value);

export function MlxSuiteChecks({result}: {result: MlxSuiteSummary}) {
  const r=result.report;
  const rateStatus = r.rate_status === "diagnostic"
    ? "Runtime-reported phase rates; timing boundaries are unverified"
    : r.rate_status.replace(/^diagnostic:\s*/i, "Runtime-reported: ");
  return <div className="flex flex-col gap-3 text-xs text-fg-muted">
    <p className={r.boundaries_validated ? "font-medium text-fg" : "font-medium text-warn"}>{r.boundaries_validated ? "Timing and allocator checks passed" : "Measurement checks incomplete"}</p>
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2 leading-relaxed">
      <dt>Runtime</dt><dd className="data break-words text-fg">{result.runtime_version ?? "MLX"}</dd>
      <dt>Rate scope</dt><dd>{rateStatus}.</dd>
      <dt title="MLX allocator memory, including resident weights">Load allocator peak</dt><dd className="data text-fg">{bytes(r.load_peak_bytes)}</dd>
    </dl>
    <details className="group/windows">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 hover:text-fg [&::-webkit-details-marker]:hidden"><ChevronRightIcon className="size-3.5 transition-transform group-open/windows:rotate-90" />Checks and memory windows</summary>
      <ul className="mt-2 max-w-[640px] divide-y divide-hair">{r.boundary_checks.map(c=><li key={c.name} className="flex justify-between gap-4 py-1.5"><span>{c.name}</span><span className={c.passed ? "text-fg" : "text-danger"}>{c.passed ? "checked" : "failed"}</span></li>)}</ul>
      <div role="region" aria-label="Memory windows" tabIndex={0} className="scrollbar-slim mt-2 max-h-64 overflow-auto overscroll-contain rounded-control border border-hair"><table aria-label="MLX allocator windows" className="w-full text-left">
        <thead className="sticky top-0 bg-canvas"><tr className="border-b border-hair">{["Attempt", "Active baseline", "Cached baseline", "Inference peak"].map(h=><th scope="col" className="th whitespace-nowrap px-3 py-2" key={h}>{h}</th>)}</tr></thead>
        <tbody>{r.memory.map(w=><tr key={w.plan_index} className="border-b border-hair last:border-0"><th className="data px-3 py-2 font-normal">{w.plan_index+1}</th><td className="data whitespace-nowrap px-3 py-2">{bytes(w.baseline_active_bytes)}</td><td className="data whitespace-nowrap px-3 py-2">{bytes(w.baseline_cache_bytes)}</td><td className="data whitespace-nowrap px-3 py-2">{bytes(w.peak_bytes)}</td></tr>)}</tbody>
      </table></div>
    </details>
  </div>;
}

