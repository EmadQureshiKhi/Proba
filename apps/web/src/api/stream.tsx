/**
 * One SSE connection per tab to /api/stream. Screens subscribe to event types and refresh what they show.
 * The connection state drives the "Reconnecting" banner; an open stream also counts as presence on the server.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { STREAM_PATH } from "./endpoints";

export const STREAM_EVENT_TYPES = [
  "tranche.requested",
  "tranche.received",
  "tranche.settled",
  "tranche.cancelled",
  "submission.created",
  "submission.decided",
  "payout.paid",
  "payout.waiting",
  "payout.updated",
  "payout.invoice_needed",
  "claim.confirmed",
  "campaign.updated",
  "campaign.closed",
  "campaign.app_called",
  "campaign.problem",
  "node.presence",
  "wallet.channel_closed",
] as const;
export type StreamEventType = (typeof STREAM_EVENT_TYPES)[number];

export interface StreamEvent {
  type: StreamEventType;
  campaignId?: string | null;
  trancheId?: string;
  submissionId?: string;
  claimId?: string;
  payoutId?: string;
  testerId?: string;
  payeeAccountId?: string | null;
  status?: string;
  accountId?: string;
  online?: boolean;
}

export type StreamStatus = "idle" | "connecting" | "open" | "reconnecting";

type Listener = (e: StreamEvent) => void;

interface StreamCtx {
  status: StreamStatus;
  subscribe: (fn: Listener) => () => void;
}

const Ctx = createContext<StreamCtx>({ status: "idle", subscribe: () => () => undefined });

export function StreamProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [status, setStatus] = useState<StreamStatus>("idle");
  const listeners = useRef(new Set<Listener>());

  useEffect(() => {
    if (!enabled) {
      setStatus("idle");
      return;
    }
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let disposed = false;

    const connect = () => {
      if (disposed) return;
      setStatus(attempt === 0 ? "connecting" : "reconnecting");
      es = new EventSource(STREAM_PATH, { withCredentials: true });
      es.onopen = () => {
        attempt = 0;
        setStatus("open");
      };
      es.onerror = () => {
        if (!es) return;
        if (es.readyState === EventSource.CLOSED) {
          // The browser gave up (e.g. HTTP error); retry with backoff ourselves.
          es.close();
          es = null;
          attempt++;
          setStatus("reconnecting");
          retry = setTimeout(connect, Math.min(15_000, 1000 * 2 ** Math.min(attempt, 4)));
        } else {
          setStatus("reconnecting");
        }
      };
      for (const type of STREAM_EVENT_TYPES) {
        es.addEventListener(type, (msg) => {
          let data: StreamEvent;
          try {
            data = { ...(JSON.parse((msg as MessageEvent<string>).data) as object), type } as StreamEvent;
          } catch {
            data = { type };
          }
          for (const fn of listeners.current) fn(data);
        });
      }
    };
    connect();
    return () => {
      disposed = true;
      if (retry) clearTimeout(retry);
      es?.close();
    };
  }, [enabled]);

  const subscribe = useCallback((fn: Listener) => {
    listeners.current.add(fn);
    return () => {
      listeners.current.delete(fn);
    };
  }, []);
  const value = useMemo<StreamCtx>(() => ({ status, subscribe }), [status, subscribe]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Call handler for matching events. The handler may change between renders without resubscribing. */
export function useStreamEvents(types: readonly StreamEventType[] | "*", handler: (e: StreamEvent) => void): void {
  const { subscribe } = useContext(Ctx);
  const ref = useRef(handler);
  ref.current = handler;
  const key = types === "*" ? "*" : types.join(",");
  useEffect(
    () =>
      subscribe((e) => {
        if (key === "*" || key.split(",").includes(e.type)) ref.current(e);
      }),
    [subscribe, key],
  );
}

export function useStreamStatus(): StreamStatus {
  return useContext(Ctx).status;
}

/** navigator.onLine with change events. */
export function useOnline(): boolean {
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return online;
}
