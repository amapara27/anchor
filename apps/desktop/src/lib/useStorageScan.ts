import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { StorageScan } from "../types";

/**
 * Ollama's on-disk model store: dedupe savings and orphaned blobs. Fetched
 * on mount and when `installed` changes; `refresh` re-walks the store (the "Rescan disk" button). A
 * full scan isn't something to poll on an interval like residency/status.
 *
 * `scan` is `null` before the first load or when the store doesn't exist yet
 * (nothing pulled).
 */
export function useStorageScan(installed = "") {
  const [scan, setScan] = useState<StorageScan | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    setLoading(true);
    return invoke<StorageScan | null>("scan_storage")
      .then((s) => {
        setScan(s);
        setError(null);
      })
      .catch((e) => setError(String(e)))
      .finally(() => setLoading(false));
  }, []);

  // Rescans when the installed models change, so shared-file figures keep up.
  useEffect(() => {
    refresh();
  }, [refresh, installed]);

  return { scan, loading, error, refresh };
}

/** What removing these models would free; `null` until known, or when the store can't say. */
export function useFreedBytes(models: string[], scan: StorageScan | null) {
  const key = JSON.stringify(models);
  const [freed, setFreed] = useState<{ key: string; bytes: number | null }>({ key: "", bytes: null });
  useEffect(() => {
    let live = true;
    invoke<number | null>("storage_freed", { models: JSON.parse(key) })
      .then((bytes) => live && setFreed({ key, bytes }))
      .catch(() => {});
    return () => { live = false; };
  }, [key, scan]);
  return freed.key === key ? freed.bytes : null;
}

/** Disk used by these model sizes, counting files that several models share once. */
export function onDisk(sizes: number, scan: StorageScan | null) {
  return Math.max(0, sizes - (scan?.dedup_savings_bytes ?? 0));
}
