import { useMemo } from "react";
import type { HardwareProfile, LibraryModel } from "../../types";
import { canChat } from "../../lib/catalog";
import { formatBytes } from "../../lib/format";
import { DEFAULT_CONTEXT } from "../../lib/fit";
import { hardwareHint, type HardwareHint } from "../../lib/hint";
import { Select, type SelectOption } from "./Select";

interface ModelMeta {
  installed: boolean;
  size: string | null;
  hint: HardwareHint | null;
}

/**
 * Model dropdown. Wraps `Select` with rows that carry what a native `<select>`
 * can never show: install state, on-disk size, and whether the model fits this
 * Mac's memory — the hint that makes the pick an informed one.
 */
export function ModelSelect({
  value,
  onChange,
  models,
  profile,
  disabled,
  disabledIds,
  variant = "field",
  label,
  ariaLabel = "Model",
  className,
  placeholder = "Choose a model…",
}: {
  value: string;
  onChange: (id: string) => void;
  models: LibraryModel[];
  profile?: HardwareProfile | null;
  disabled?: boolean;
  /** Chosen in another slot — offered but not selectable here. */
  disabledIds?: string[];
  variant?: "field" | "pill";
  label?: string;
  ariaLabel?: string;
  className?: string;
  placeholder?: string;
}) {
  const options = useMemo<SelectOption[]>(
    () =>
      models.filter(canChat).map((m) => {
        const meta: ModelMeta = {
          installed: m.status === "installed",
          size: m.size_bytes != null ? formatBytes(m.size_bytes) : null,
          hint: hardwareHint(
            {
              id: m.id,
              params_b: m.spec.params_b,
              quant: m.spec.quant,
              contextTokens: m.spec.context_tokens || DEFAULT_CONTEXT,
              arch: m.arch,
              sizeBytes: m.size_bytes,
            },
            profile,
          ),
        };
        return {
          value: m.id,
          label: m.name,
          group: m.status === "installed" ? "Installed" : "Available to download",
          disabled: disabledIds?.includes(m.id),
          meta,
        };
      }),
    // Installed first so the group headings come out in a sensible order.
    [models, profile, disabledIds?.join()],
  );

  const sorted = useMemo(
    () => [...options].sort((a, b) => Number(b.group === "Installed") - Number(a.group === "Installed")),
    [options],
  );

  return (
    <Select
      value={value}
      onChange={onChange}
      options={sorted}
      disabled={disabled}
      variant={variant}
      label={label}
      ariaLabel={ariaLabel}
      className={className}
      placeholder={placeholder}
      menuWidth={variant === "pill" ? 300 : "trigger"}
      renderValue={(o) => {
        const meta = o.meta as ModelMeta;
        return (
          <span className="flex min-w-0 items-center gap-2">
            <span className={`size-1.5 shrink-0 rounded-full ${meta.installed ? "bg-ok" : "bg-hair2"}`} />
            <span className="data truncate text-[12px] font-medium">{o.label}</span>
          </span>
        );
      }}
      renderOption={(o) => {
        const { installed, size, hint } = o.meta as ModelMeta;
        // A model that won't fit shows its shortfall instead of its size: the
        // missing GB is the number that decides the pick.
        const showSize = size && hint?.tier !== "wont_fit";
        return (
          <span className="flex min-w-0 items-baseline gap-2" title={hint?.text}>
            <span className={`size-1.5 shrink-0 -translate-y-px rounded-full ${installed ? "bg-ok" : "bg-hair2"}`} />
            {/* The facts drop to a second line when the name needs the width. */}
            <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
              <span className="data min-w-0 grow wrap-anywhere">{o.label}</span>
              <span className="data flex gap-2 text-[10px] text-fg-muted">
                {hint && hint.tier !== "unknown" && <span className={hint.tone}>{hint.label}</span>}
                {hint?.detail && <span>{hint.detail}</span>}
                {showSize && <span>{size}</span>}
              </span>
            </span>
          </span>
        );
      }}
    />
  );
}
