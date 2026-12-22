/**
 * Makes the signed-in user's WalletController available to screens. The provider does not know which
 * implementation it holds (browser node, custodial fallback, or the mock); bind() swaps it per account.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { WalletBinder } from "./binder";
import { LOCKED_STATE, type WalletController, type WalletState } from "./controller";
import type { WalletBinding, WalletFactory, WalletMode } from "./create";
import { IdleWalletController } from "./unavailable";

interface WalletCtx {
  controller: WalletController;
  state: WalletState;
  /** Which kind of wallet is bound, or null before sign-in. */
  mode: WalletMode | null;
  /** Use the controller for this account and mode, stopping any other. Null: it did not load, or another took its place. */
  bind(b: WalletBinding): Promise<WalletController | null>;
  /** Stop and forget the bound controller (sign-out). */
  unbind(): Promise<void>;
}

const Ctx = createContext<WalletCtx | null>(null);
const idle = new IdleWalletController();

export function WalletProvider({ factory, children }: { factory: WalletFactory; children: ReactNode }) {
  const [controller, setController] = useState<WalletController>(idle);
  const [state, setState] = useState<WalletState>(LOCKED_STATE);
  const [mode, setMode] = useState<WalletMode | null>(null);
  const [binder] = useState(
    () =>
      new WalletBinder(factory, (c, m) => {
        setController(c);
        setMode(m);
      }),
  );

  useEffect(() => {
    setState(controller.getState());
    return controller.subscribe((s) => setState({ ...s }));
  }, [controller]);

  const bind = useCallback((b: WalletBinding) => binder.bind(b), [binder]);
  const unbind = useCallback(() => binder.unbind(), [binder]);

  const value = useMemo(() => ({ controller, state, mode, bind, unbind }), [controller, state, mode, bind, unbind]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useWallet(): WalletCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error("useWallet must be used inside WalletProvider");
  return v;
}
