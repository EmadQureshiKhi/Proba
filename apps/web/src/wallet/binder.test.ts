import { describe, expect, it } from "vitest";
import { LOAD_FAILED, WalletBinder } from "./binder";
import { LOCKED_STATE, type WalletController, type WalletPhase } from "./controller";
import type { WalletBinding, WalletMode } from "./create";

const ada: WalletBinding = { accountId: "ada", role: "tester", mode: "browser" };
const ben: WalletBinding = { accountId: "ben", role: "tester", mode: "browser" };

/** A factory whose downloads finish when the test says so, and a log of what the screens were given. */
function setup() {
  const downloads: Array<{ of: string; done: () => void; fail: () => void }> = [];
  const events: string[] = [];
  const shown: Array<{ phase: WalletPhase; error: string | null; mode: WalletMode | null; of: string }> = [];
  const binder = new WalletBinder(
    (b) =>
      new Promise((resolve, reject) => {
        events.push(`load ${b.accountId}`);
        const c = { of: b.accountId, getState: () => ({ ...LOCKED_STATE }), stop: async () => void events.push(`stopped ${b.accountId}`) } as unknown as WalletController;
        downloads.push({ of: b.accountId, done: () => resolve(c), fail: () => reject(new Error("offline")) });
      }),
    (c, mode) => shown.push({ phase: c.getState().phase, error: c.getState().error, mode, of: (c as unknown as { of?: string }).of ?? "" }),
  );
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return { binder, downloads, events, shown, tick };
}

describe("one wallet at a time", () => {
  it("shows it as starting while its code loads, and gives everybody who asks the same one", async () => {
    const { binder, downloads, shown, tick } = setup();
    const first = binder.bind(ada);
    const second = binder.bind(ada);
    await tick();
    expect(shown).toEqual([{ phase: "starting", error: null, mode: "browser", of: "" }]);
    expect(downloads).toHaveLength(1);
    downloads[0]!.done();
    expect(await first).toBe(await second);
    expect(await binder.bind(ada)).toBe(await first);
    expect(shown.at(-1)).toMatchObject({ of: "ada", mode: "browser" });
    expect(downloads).toHaveLength(1);
  });

  it("comes to nothing when the person signs out before it has loaded", async () => {
    const { binder, downloads, shown, tick } = setup();
    const asked = binder.bind(ada);
    await tick();
    await binder.unbind();
    downloads[0]!.done();
    expect(await asked).toBeNull();
    expect(shown.at(-1)).toEqual({ phase: "locked", error: null, mode: null, of: "" });
  });

  it("stops the old wallet before the next one loads, and the last one asked for wins", async () => {
    const { binder, downloads, events, shown, tick } = setup();
    const a = binder.bind(ada);
    await tick();
    downloads[0]!.done();
    await a;
    const b = binder.bind(ben);
    await tick();
    expect(events).toEqual(["load ada", "stopped ada", "load ben"]);
    const again = binder.bind(ada);
    await tick();
    downloads[1]!.done();
    expect(await b).toBeNull();
    downloads[2]!.done();
    expect(await again).toMatchObject({ of: "ada" });
    expect(shown.filter((s) => s.of).map((s) => s.of)).toEqual(["ada", "ada"]);
  });

  it("says so when the code does not load, and tries again when asked", async () => {
    const { binder, downloads, shown, tick } = setup();
    const asked = binder.bind(ada);
    await tick();
    downloads[0]!.fail();
    expect(await asked).toBeNull();
    expect(shown.at(-1)).toEqual({ phase: "error", error: LOAD_FAILED, mode: "browser", of: "" });
    const retry = binder.bind(ada);
    await tick();
    downloads[1]!.done();
    expect(await retry).toMatchObject({ of: "ada" });
  });
});
