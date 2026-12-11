/**
 * One Fiber node per browser profile: only the tab holding the Web Lock runs it.
 * Other tabs show "Proba is open in another tab" instead of starting a second node on the same store.
 */
export async function acquireNodeLock(name: string): Promise<(() => void) | null> {
  if (!("locks" in navigator)) return () => undefined;
  return new Promise((resolve) => {
    void navigator.locks.request(`proba-node:${name}`, { ifAvailable: true }, (lock) => {
      if (!lock) {
        resolve(null);
        return;
      }
      return new Promise<void>((release) => resolve(() => release()));
    });
  });
}
