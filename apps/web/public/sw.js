/* Proba's reminders: shows what the server sends and opens the right page on a click. It never touches page requests. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let m = {};
  try {
    m = e.data ? e.data.json() : {};
  } catch {
    // Not ours to read; say the least that is true.
  }
  e.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      // Somebody looking at Proba sees the news on the page itself. A test is always shown.
      if (m.tag !== "test" && windows.some((w) => w.focused && w.visibilityState === "visible")) return;
      await self.registration.showNotification(m.title || "Proba", {
        body: m.body || "Something waits for you.",
        tag: m.tag,
        renotify: Boolean(m.tag),
        icon: "/icon-512.png",
        data: { url: typeof m.url === "string" && /^\/(?!\/)/.test(m.url) ? m.url : "/" },
      });
    })(),
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const { url } = e.notification.data;
  e.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows.find((w) => w.visibilityState === "visible") || windows[0];
      if (!open) return self.clients.openWindow(url);
      // The page changes by itself: loading it again would stop the wallet that runs in it.
      open.postMessage({ type: "proba.open", url });
      return open.focus();
    })(),
  );
});
