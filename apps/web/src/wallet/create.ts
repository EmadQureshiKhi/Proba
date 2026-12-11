/**
 * Wallet factory. A controller belongs to one signed-in account, so it is created after sign-in.
 * Real mode: the browser Fiber node by default, or the labelled custodial fallback when the user picks it.
 * Mock mode: FakeWalletController (dynamic import, never in the production bundle).
 * The real controllers are imported lazily too, so fiber-js loads only when a wallet starts.
 */
import type { WalletController } from "./controller";

export type WalletMode = "browser" | "custodial";
export interface WalletBinding {
  accountId: string;
  role: "builder" | "tester" | "operator";
  mode: WalletMode;
}
export type WalletFactory = (b: WalletBinding) => Promise<WalletController>;

export async function loadWalletFactory(): Promise<WalletFactory> {
  if (import.meta.env.VITE_PROBA_MOCK === "1") {
    const { FakeWalletController } = await import("../mock/wallet");
    return async (b) => new FakeWalletController(b);
  }
  return async ({ accountId, role, mode }) => {
    if (mode === "custodial") {
      const { CustodialWalletController } = await import("./custodial-controller");
      return new CustodialWalletController();
    }
    const { BrowserWalletController } = await import("./browser-controller");
    return new BrowserWalletController({ accountId, role });
  };
}

/** The browser node needs WebAssembly threads: cross-origin isolation and SharedArrayBuffer. */
export function canRunBrowserNode(): boolean {
  if ((globalThis as { __probaNoNode?: boolean }).__probaNoNode) return false;
  return typeof WebAssembly !== "undefined" && typeof SharedArrayBuffer !== "undefined" && globalThis.crossOriginIsolated === true;
}

const MODE_KEY = "proba.wallet.mode.";

/** The user chose the custodial fallback on this device; remember it per account. */
export function storedMode(accountId: string): WalletMode | null {
  try {
    const v = localStorage.getItem(MODE_KEY + accountId);
    return v === "custodial" || v === "browser" ? v : null;
  } catch {
    return null;
  }
}

export function rememberMode(accountId: string, mode: WalletMode): void {
  try {
    localStorage.setItem(MODE_KEY + accountId, mode);
  } catch {
    // Not fatal: the choice is offered again next time.
  }
}
