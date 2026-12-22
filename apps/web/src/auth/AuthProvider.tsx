/**
 * Session state from GET /api/me, plus the passkey ceremonies that sign in and unlock the wallet.
 * One ceremony does both: the server opens a session and the PRF output (or a device key) starts the node.
 * After a reload the session survives but the node is stopped; "Unlock wallet" takes one passkey touch.
 */
import { RULES } from "../lib/network";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { MeDto, RegisterOptionsBody } from "@proba/shared";
import { auth, me as meApi } from "../api/endpoints";
import { isUnauthorized } from "../api/errors";
import { canRunBrowserNode, rememberMode, storedMode, type WalletMode } from "../wallet/create";
import type { NodeKeys } from "../wallet/node";
import type { PasskeyResult } from "./passkey";
import { turnOff } from "../lib/reminders";
import { useWallet } from "../wallet/WalletProvider";
import type { PasskeyApi, PasskeyVia } from "./ceremony";

export type AuthStatus = "loading" | "signed_out" | "signed_in";
/**
 * Why the browser wallet cannot run here: no WebAssembly threads, the server retired this browser's node, the passkey
 * cannot derive keys, or (mainnet rules) it derived another wallet than the account's.
 */
export type WalletIssue = "unsupported" | "retired" | "no_prf" | "other_wallet" | null;

interface AuthCtx {
  status: AuthStatus;
  me: MeDto | null;
  /** /api/me failed for a reason other than "not signed in" (server down). */
  loadError: boolean;
  passkeys: PasskeyApi;
  signUp(input: RegisterOptionsBody, via?: PasskeyVia): Promise<{ me: MeDto; deviceKey: boolean }>;
  signIn(via?: PasskeyVia): Promise<MeDto>;
  signOut(): Promise<void>;
  /** Start the wallet for an already signed-in user: one passkey touch, or the custodial wallet. */
  unlockWallet(via?: PasskeyVia): Promise<void>;
  /** The last unlock did not work; the app shows what happened and the other ways to unlock. */
  unlockError: unknown;
  dismissUnlockError(): void;
  refresh(): Promise<void>;
  /** The wallet registered a different public key than the account had (cleared storage or new device). */
  newWallet: boolean;
  dismissNewWallet(): void;
  walletIssue: WalletIssue;
  /** Switch this account, on this device, to the labelled custodial fallback. */
  useCustodialWallet(): Promise<void>;
  /** After "retired": forget this profile's wallet identity and start fresh. */
  setUpNewWallet(): void;
}

const Ctx = createContext<AuthCtx | null>(null);
/** The user signed in by phone on this device, so unlocking asks for the phone too. */
const VIA_KEY = "proba.passkey.via";
function rememberVia(via: PasskeyVia): void {
  try {
    if (via === "phone") localStorage.setItem(VIA_KEY, via);
    else localStorage.removeItem(VIA_KEY);
  } catch {
    // Not fatal: the phone is offered again if this device cannot unlock.
  }
}
function storedVia(): PasskeyVia {
  try {
    return localStorage.getItem(VIA_KEY) === "phone" ? "phone" : "device";
  } catch {
    return "device";
  }
}

const NO_KEYS: NodeKeys = { fiberKey: new Uint8Array(32), ckbKey: new Uint8Array(32) };

function modeFor(m: MeDto): WalletMode {
  if (m.node?.custodial) return "custodial";
  return storedMode(m.account.id) ?? "browser";
}

export function AuthProvider({ passkeys, children }: { passkeys: PasskeyApi; children: ReactNode }) {
  const { state: walletState, bind, unbind } = useWallet();
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [me, setMe] = useState<MeDto | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [newWallet, setNewWallet] = useState(false);
  const [walletIssue, setWalletIssue] = useState<WalletIssue>(null);
  const [unlockError, setUnlockError] = useState<unknown>(null);
  const knownPubkey = useRef<string | null>(null);
  const autoTried = useRef<string | null>(null);

  const load = useCallback(async () => {
    try {
      const m = await meApi.get();
      setMe(m);
      setStatus("signed_in");
      setLoadError(false);
    } catch (err) {
      setMe(null);
      setStatus("signed_out");
      setLoadError(!isUnauthorized(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const startCustodial = useCallback(
    async (m: MeDto) => {
      knownPubkey.current = null;
      setWalletIssue(null);
      const c = await bind({ accountId: m.account.id, role: m.account.role, mode: "custodial" });
      void c?.start(NO_KEYS).catch(() => undefined);
    },
    [bind],
  );

  const startWallet = useCallback(
    async (m: MeDto, keys: NodeKeys | null, noKeys?: PasskeyResult["noKeys"]) => {
      if (m.account.role === "operator") return;
      if (modeFor(m) === "custodial") return startCustodial(m);
      if (!canRunBrowserNode()) {
        setWalletIssue("unsupported");
        return;
      }
      // The passkey can derive keys but its second prompt was closed: the wallet stays locked until it is unlocked.
      if (!keys && noKeys === "later") return;
      // Mainnet rules: the wallet must come from the passkey alone, so clearing site data never loses real money.
      // A passkey without PRF would leave the key in this browser's storage only.
      if (!keys && RULES === "mainnet") {
        setWalletIssue("no_prf");
        return;
      }
      setWalletIssue(null);
      knownPubkey.current = m.node && !m.node.custodial ? m.node.pubkey.replace(/^0x/, "") : null;
      const c = await bind({ accountId: m.account.id, role: m.account.role, mode: "browser" });
      // Setup runs in the background; the wallet's own state reports progress and errors.
      void c?.start(keys ?? passkeys.deviceKeys(m.account.id), { deviceKey: !keys }).catch((err: unknown) => {
        const name = (err as { name?: string })?.name;
        if (name === "WalletRetiredError") setWalletIssue("retired");
        if (name === "WalletMismatchError") setWalletIssue("other_wallet");
      });
    },
    [bind, passkeys, startCustodial],
  );

  const signUp = useCallback(
    async (input: RegisterOptionsBody, via?: PasskeyVia) => {
      const r = await passkeys.register(input, via);
      rememberVia(via ?? "device");
      setMe(r.me);
      setStatus("signed_in");
      void startWallet(r.me, r.keys, r.noKeys);
      return { me: r.me, deviceKey: !r.keys && r.noKeys !== "later" };
    },
    [passkeys, startWallet],
  );

  const signIn = useCallback(async (via?: PasskeyVia) => {
    const r = await passkeys.signIn(via);
    rememberVia(via ?? "device");
    setMe(r.me);
    setStatus("signed_in");
    void startWallet(r.me, r.keys, r.noKeys);
    return r.me;
  }, [passkeys, startWallet]);

  const unlockWallet = useCallback(
    async (via?: PasskeyVia) => {
      if (!me) return;
      setUnlockError(null);
      if (modeFor(me) === "custodial") return startCustodial(me);
      const how = via ?? storedVia();
      try {
        const r = await passkeys.unlock(how);
        rememberVia(how);
        // The session now belongs to the passkey's account; follow it, so its keys never run as someone else.
        setMe(r.me);
        await startWallet(r.me, r.keys, r.noKeys);
      } catch (err) {
        setUnlockError(err);
      }
    },
    [me, passkeys, startWallet, startCustodial],
  );

  const signOut = useCallback(async () => {
    // Reminders are for whoever is signed in here. A push service that does not answer must not hold up signing out.
    await Promise.race([turnOff().catch(() => undefined), new Promise((r) => setTimeout(r, 3000))]);
    try {
      await auth.logout();
    } catch {
      // Signing out locally still matters if the server is unreachable.
    }
    await unbind();
    autoTried.current = null;
    setMe(null);
    setStatus("signed_out");
    setNewWallet(false);
    setWalletIssue(null);
    setUnlockError(null);
  }, [unbind]);

  const useCustodialWallet = useCallback(async () => {
    if (!me) return;
    rememberMode(me.account.id, "custodial");
    await startCustodial(me);
  }, [me, startCustodial]);

  const setUpNewWallet = useCallback(() => {
    passkeys.resetDeviceSalt();
    location.reload();
  }, [passkeys]);

  // After a reload: the custodial wallet starts on the session alone; mock mode unlocks without a prompt.
  // The browser node waits for "Unlock wallet" (one passkey touch), because keys come from the passkey.
  useEffect(() => {
    if (status !== "signed_in" || !me || me.account.role === "operator") return;
    if (walletState.phase !== "locked" || autoTried.current === me.account.id) return;
    autoTried.current = me.account.id;
    void (async () => {
      if (modeFor(me) === "custodial") return startCustodial(me);
      if (!canRunBrowserNode()) return setWalletIssue("unsupported");
      const keys = passkeys.autoUnlock ? await passkeys.autoUnlock(me) : null;
      if (keys) await startWallet(me, keys);
    })();
  }, [status, me, walletState.phase, passkeys, startWallet, startCustodial]);

  // "New wallet set up": the node registered a pubkey that differs from the one the account had.
  useEffect(() => {
    const pk = walletState.pubkey?.replace(/^0x/, "");
    if (!pk || !knownPubkey.current || walletState.phase === "starting") return;
    if (pk !== knownPubkey.current) {
      knownPubkey.current = pk;
      setNewWallet(true);
      void load();
    }
  }, [walletState.pubkey, walletState.phase, load]);

  const value = useMemo<AuthCtx>(
    () => ({
      status,
      me,
      loadError,
      passkeys,
      signUp,
      signIn,
      signOut,
      unlockWallet,
      unlockError,
      dismissUnlockError: () => setUnlockError(null),
      refresh: load,
      newWallet,
      dismissNewWallet: () => setNewWallet(false),
      walletIssue,
      useCustodialWallet,
      setUpNewWallet,
    }),
    [status, me, loadError, passkeys, signUp, signIn, signOut, unlockWallet, unlockError, load, newWallet, walletIssue, useCustodialWallet, setUpNewWallet],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAuth must be used inside AuthProvider");
  return v;
}
