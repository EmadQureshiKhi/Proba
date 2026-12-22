/**
 * One Fiber node per browser profile: only the tab holding the Web Lock runs it.
 * Other tabs show "Proba is open in another tab" instead of starting a second node on the same store.
 */
const lockName = (name: string) => `proba-node:${name}`;

export async function acquireNodeLock(name: string): Promise<(() => void) | null> {
  if (!("locks" in navigator)) return () => undefined;
  return new Promise((resolve) => {
    void navigator.locks.request(lockName(name), { ifAvailable: true }, (lock) => {
      if (!lock) {
        resolve(null);
        return;
      }
      return new Promise<void>((release) => resolve(() => release()));
    });
  });
}

/** Settles once no tab holds the lock any more (it is not kept: acquireNodeLock takes it). Rejects when aborted. */
export async function nodeLockFree(name: string, signal: AbortSignal): Promise<void> {
  await navigator.locks.request(lockName(name), { signal }, () => undefined);
}
