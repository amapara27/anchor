import { useId } from "react";
import { Button } from "./Button";
import { Dialog } from "./Dialog";

/**
 * In-app confirmation dialog for destructive actions. `window.confirm` is not
 * implemented in Tauri's WKWebView (it silently returns false), so this is the
 * one confirm path — used by DiskPage and the model detail drawer.
 */
export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  body: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const bodyId = useId();
  if (!open) return null;

  return (
    <Dialog role="alertdialog" label={title} describedBy={bodyId} onClose={onCancel}>
      <div className="relative w-full max-w-sm rounded-[var(--radius-card)] border border-hair2 bg-surface p-5 shadow-overlay">
        <h2 className="text-base font-semibold text-fg">{title}</h2>
        <p id={bodyId} className="mt-1.5 text-sm leading-relaxed text-fg-muted">{body}</p>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <button
            type="button"
            onClick={onConfirm}
            className="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-control)] border border-danger/30 bg-danger/10 px-3 py-1.5 text-sm font-medium text-danger transition-colors hover:bg-danger/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
