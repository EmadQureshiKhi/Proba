import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const SOURCE = readFileSync(path.resolve(import.meta.dirname, "../../public/sw.js"), "utf8");

interface Win {
  focused: boolean;
  visibilityState: "visible" | "hidden";
  postMessage: (m: unknown) => void;
  focus: () => void;
}
const win = (focused: boolean, visibilityState: Win["visibilityState"] = "visible"): Win => ({ focused, visibilityState, postMessage: vi.fn(), focus: vi.fn() });

/** The service worker with the browser around it: `fire` hands it an event and waits for all it does. */
function worker(windows: Win[] = []) {
  const on: Record<string, (e: unknown) => void> = {};
  const showNotification = vi.fn();
  const openWindow = vi.fn();
  const self = {
    addEventListener: (name: string, fn: (e: unknown) => void) => void (on[name] = fn),
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(), matchAll: async () => windows, openWindow },
    registration: { showNotification },
  };
  new Function("self", SOURCE)(self);
  const fire = async (name: string, event: object) => {
    const work: Array<Promise<unknown>> = [];
    on[name]!({ ...event, waitUntil: (p: Promise<unknown>) => work.push(p) });
    await Promise.all(work);
  };
  const push = (m: unknown) => fire("push", { data: { json: () => (typeof m === "string" ? (JSON.parse(m) as unknown) : m) } });
  const click = (url: string) => fire("notificationclick", { notification: { close: vi.fn(), data: { url } } });
  return { on, push, click, showNotification, openWindow, fire };
}
const news = { title: "1 step to review", body: "Lantern.", url: "/build/1/review", tag: "review:1" };

describe("the notification worker", () => {
  it("shows what the server sent", async () => {
    const w = worker([win(false)]);
    await w.push(news);
    expect(w.showNotification).toHaveBeenCalledWith("1 step to review", expect.objectContaining({ body: "Lantern.", tag: "review:1", data: { url: "/build/1/review" } }));
  });

  it("stays quiet while somebody looks at Proba, except for the test they asked for", async () => {
    const w = worker([win(true)]);
    await w.push(news);
    expect(w.showNotification).not.toHaveBeenCalled();
    await w.push({ ...news, tag: "test" });
    expect(w.showNotification).toHaveBeenCalledTimes(1);
  });

  it("always shows something for a message it cannot read: browsers take the permission away otherwise", async () => {
    const w = worker();
    await w.push("{broken");
    await w.fire("push", { data: null });
    expect(w.showNotification).toHaveBeenCalledTimes(2);
    expect(w.showNotification).toHaveBeenCalledWith("Proba", expect.objectContaining({ body: "Something waits for you.", data: { url: "/" } }));
  });

  it("opens only pages of this site", async () => {
    const w = worker();
    for (const url of ["https://evil.example/", "//evil.example/", "javascript:alert(1)", 7]) await w.push({ ...news, url });
    for (const [, o] of w.showNotification.mock.calls as Array<[string, { data: { url: string } }]>) expect(o.data.url).toBe("/");
  });

  it("a click turns the open page instead of loading it again, or opens one", async () => {
    const [hidden, seen] = [win(false, "hidden"), win(false)];
    const w = worker([hidden, seen]);
    await w.click("/tasks");
    expect(seen.postMessage).toHaveBeenCalledWith({ type: "proba.open", url: "/tasks" });
    expect(seen.focus).toHaveBeenCalled();
    expect(hidden.postMessage).not.toHaveBeenCalled();
    expect(w.openWindow).not.toHaveBeenCalled();

    const closed = worker();
    await closed.click("/tasks");
    expect(closed.openWindow).toHaveBeenCalledWith("/tasks");
  });

  it("never answers page requests", () => {
    expect(worker().on.fetch).toBeUndefined();
  });
});
