import { formatContext } from "../lib/format";
import { FIT_CONTEXTS, setFitContext, useFitContext } from "../lib/useFitContext";

/** The one context every fit, copy and comparison uses, offered on each page that depends on it. */
export function ContextPicker() {
  const context = useFitContext();
  return <label className="flex items-center gap-2 text-[13px] text-fg-muted">Context
    <select aria-label="Fit context" value={context} onChange={e => setFitContext(Number(e.target.value))} className="select-native data">
      {FIT_CONTEXTS.map(n => <option key={n} value={n}>{formatContext(n)}</option>)}
    </select>
  </label>;
}
