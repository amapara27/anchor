import { useLayoutEffect, useRef, type ReactNode } from "react";

/**
 * A modal layer on the browser's own `<dialog>`, which holds focus, gives it
 * back and closes on Escape. Render it only while it is open.
 */
export function Dialog({ label, role = "dialog", describedBy, onClose, className = "items-center", children }: {
  label: string;
  role?: "dialog" | "alertdialog";
  describedBy?: string;
  onClose: () => void;
  /** Where the panel sits. */
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    // Focus only returns if it closes before React removes it.
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} role={role} aria-label={label} aria-describedby={describedBy}
    // The parent owns the open state, so Escape asks it to close.
    onCancel={e => { e.preventDefault(); onClose(); }}
    className={"fixed inset-0 m-0 flex h-full max-h-none w-full max-w-none justify-center bg-transparent px-4 text-fg backdrop:bg-transparent " + className}>
    <div className="absolute inset-0 bg-black/60" onClick={onClose} aria-hidden />
    {children}
  </dialog>;
}
