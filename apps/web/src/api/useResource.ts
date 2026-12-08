import { useCallback, useEffect, useRef, useState } from "react";

export type Resource<T> =
  | { status: "loading"; data: undefined; error: undefined; refreshing: false }
  | { status: "ready"; data: T; error: undefined; refreshing: boolean }
  | { status: "error"; data: T | undefined; error: Error; refreshing: false };

export interface ResourceHandle<T> {
  state: Resource<T>;
  /** Refetch. Keeps showing the current data while it loads, so screens never flash a skeleton. */
  reload: () => Promise<void>;
  /** Replace data locally (optimistic update or a fresher object returned by a mutation). */
  set: (next: T | ((prev: T | undefined) => T)) => void;
}

/**
 * Minimal data hook: loading, error with retry, silent refresh, and protection against stale responses.
 * `key` identifies the request; a new key starts a fresh load.
 */
export function useResource<T>(key: string | null, fetcher: () => Promise<T>, opts: { pollMs?: number } = {}): ResourceHandle<T> {
  const [state, setState] = useState<Resource<T>>({ status: "loading", data: undefined, error: undefined, refreshing: false });
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const seq = useRef(0);
  const dataRef = useRef<T | undefined>(undefined);

  const run = useCallback(async (silent: boolean) => {
    const my = ++seq.current;
    if (silent && dataRef.current !== undefined) {
      setState({ status: "ready", data: dataRef.current, error: undefined, refreshing: true });
    } else if (!silent) {
      setState({ status: "loading", data: undefined, error: undefined, refreshing: false });
    }
    try {
      const data = await fetcherRef.current();
      if (my !== seq.current) return;
      dataRef.current = data;
      setState({ status: "ready", data, error: undefined, refreshing: false });
    } catch (err) {
      if (my !== seq.current) return;
      const error = err instanceof Error ? err : new Error(String(err));
      if (silent && dataRef.current !== undefined) {
        // Keep showing what we have; the next refresh may succeed.
        setState({ status: "ready", data: dataRef.current, error: undefined, refreshing: false });
        return;
      }
      setState({ status: "error", data: dataRef.current, error, refreshing: false });
    }
  }, []);

  useEffect(() => {
    if (key === null) return;
    dataRef.current = undefined;
    void run(false);
  }, [key, run]);

  useEffect(() => {
    if (key === null || !opts.pollMs) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void run(true);
    }, opts.pollMs);
    return () => clearInterval(t);
  }, [key, opts.pollMs, run]);

  const reload = useCallback(() => run(dataRef.current !== undefined), [run]);
  const set = useCallback((next: T | ((prev: T | undefined) => T)) => {
    const value = typeof next === "function" ? (next as (p: T | undefined) => T)(dataRef.current) : next;
    dataRef.current = value;
    seq.current++;
    setState({ status: "ready", data: value, error: undefined, refreshing: false });
  }, []);

  return { state, reload, set };
}
