/**
 * One wallet at a time, whoever asks for it and however long its code takes to load. The wallet's code is the app's
 * largest download, so on a slow line seconds pass between "start my wallet" and a controller to start: meanwhile the
 * screens show it as starting (never as locked, which asks for a click), a second request gets the same wallet, and
 * one for somebody who signed out in the meantime comes to nothing.
 */
import { LOCKED_STATE, type WalletController } from "./controller";
import type { WalletBinding, WalletFactory, WalletMode } from "./create";
import { IdleWalletController } from "./unavailable";

export const LOAD_FAILED = "Its code could not be loaded. Check your connection, then reload this page.";

export class WalletBinder {
  private bound: { key: string; controller: WalletController } | null = null;
  private loading: { key: string; promise: Promise<WalletController | null> } | null = null;
  /** Goes up with every change of wallet; whoever comes back to an older number is too late. */
  private turn = 0;
  private stopping: Promise<void> = Promise.resolve();

  constructor(
    private readonly factory: WalletFactory,
    /** Puts a controller on the screens. */
    private readonly show: (controller: WalletController, mode: WalletMode | null) => void,
  ) {}

  /** Use the controller for this account and mode, stopping any other. Null: it did not load, or another took its place. */
  bind(b: WalletBinding): Promise<WalletController | null> {
    const key = `${b.accountId}:${b.mode}`;
    if (this.bound?.key === key) return Promise.resolve(this.bound.controller);
    if (this.loading?.key === key) return this.loading.promise;
    const turn = ++this.turn;
    const stopped = this.stopBound();
    this.show(new IdleWalletController({ ...LOCKED_STATE, phase: "starting", detail: "Loading your wallet" }), b.mode);
    const promise = this.load(key, b, turn, stopped);
    this.loading = { key, promise };
    return promise;
  }

  private async load(key: string, b: WalletBinding, turn: number, stopped: Promise<void>): Promise<WalletController | null> {
    let next: WalletController | null;
    try {
      // The old wallet lets go of its node before the new one may start.
      await stopped;
      next = await this.factory(b);
    } catch {
      next = null;
    }
    if (turn !== this.turn) return null;
    this.loading = null;
    if (next) this.bound = { key, controller: next };
    this.show(next ?? new IdleWalletController({ ...LOCKED_STATE, phase: "error", error: LOAD_FAILED }), b.mode);
    return next;
  }

  /** Stop and forget the wallet (sign-out), also one that is still loading. */
  async unbind(): Promise<void> {
    const turn = ++this.turn;
    this.loading = null;
    await this.stopBound();
    if (turn === this.turn) this.show(new IdleWalletController(), null);
  }

  private stopBound(): Promise<void> {
    const previous = this.bound?.controller;
    this.bound = null;
    this.stopping = this.stopping.then(() => previous?.stop()).catch(() => undefined);
    return this.stopping;
  }
}
