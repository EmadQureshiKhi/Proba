import type { StreamEvent } from "../api/stream";

type Listener = (e: StreamEvent) => void;
const listeners = new Set<Listener>();

export function publish(e: StreamEvent): void {
  for (const l of [...listeners]) l(e);
}

export function subscribe(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}
