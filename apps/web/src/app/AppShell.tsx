import { Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Link, NavLink, Outlet, ScrollRestoration, useLocation, useMatch, useNavigate, useRouteError } from "react-router";
import { campaignEvents, isPlayRun, type BuilderCampaignDto } from "@proba/shared";
import { useOnline, useStreamEvents, useStreamStatus } from "../api/stream";
import { campaigns as campaignsApi } from "../api/endpoints";
import { useResource } from "../api/useResource";
import { useAuth } from "../auth/AuthProvider";
import { fmtUsdFromShannons, initials } from "../lib/format";
import { chipFor, isSettingUp } from "../wallet/phases";
import { useWallet } from "../wallet/WalletProvider";
import { Icon, type IconName } from "../ui/Icon";
import { Logo } from "../ui/Logo";
import { ErrorState, PageLoading } from "../ui/States";
import { UnlockProblem } from "../ui/PasskeyRoutes";
import { ReminderEffects } from "../ui/Reminders";
import { useToast } from "../ui/Toast";
import { homeFor } from "./guards";
import { isActive, navFor, TESTER_TABS, type NavGroup, type NavItem } from "./nav";
import { ShellContext, useShellData } from "./shell-context";
import { MainnetBanner, NetworkToggle } from "../ui/Network";
import { displayRate } from "../lib/rate";

const LAST_CAMPAIGN = "proba.lastCampaign";
const WIDE = "(min-width: 1024px)";

/** True on screens wide enough for the sidebar. The shell renders the sidebar or the phone bar, never both. */
function useWide(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const mq = window.matchMedia(WIDE);
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    },
    () => window.matchMedia(WIDE).matches,
  );
}

/**
 * The frame around every page. Signed in: a sidebar of numbered groups on desktop, a top bar with a menu sheet
 * on phones (testers also get a tab bar). Signed out: a slim public bar. The landing page draws its own frame.
 */
export function AppShell() {
  const { status, me } = useAuth();
  const loc = useLocation();
  const role = me?.account.role;
  const signedIn = status === "signed_in" && !!me;
  const landing = loc.pathname === "/";
  const tabbar = signedIn && role === "tester" && !landing;
  const builder = useBuilderCampaign(signedIn && role === "builder");
  const groups = navFor(role, builder.current);
  const wide = useWide();
  useEffect(() => {
    document.body.classList.toggle("has-tabbar", tabbar);
  }, [tabbar]);

  const content = (
    <Suspense
      fallback={
        <div className="page">
          <PageLoading />
        </div>
      }
    >
      <Outlet />
    </Suspense>
  );

  return (
    <ShellContext.Provider value={{ groups, campaigns: builder.list, campaignId: builder.current?.id ?? null }}>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      {landing ? (
        <main id="main" className="landing-main" tabIndex={-1}>
          {/* The landing states the network in its own hero strip, under a fixed nav. */}
          {content}
        </main>
      ) : signedIn ? (
        <div className="app-frame">
          {wide ? <Sidebar groups={groups} /> : null}
          <div className="app-column">
            <MainnetBanner />
            {wide ? null : <PhoneBar groups={groups} />}
            <GlobalStrips />
            <UnlockProblem />
            <main id="main" className="site-main" tabIndex={-1}>
              {content}
            </main>
            <StatusLine />
          </div>
        </div>
      ) : (
        <div className="public-frame">
          <MainnetBanner />
          <PublicBar loading={status === "loading"} />
          <GlobalStrips />
          <main id="main" className="site-main" tabIndex={-1}>
            {content}
          </main>
          <StatusLine />
        </div>
      )}
      {tabbar ? <TabBar /> : null}
      <WalletEffects />
      <ReminderEffects />
      <ScrollRestoration />
    </ShellContext.Provider>
  );
}

/** The builder's campaigns and the one the sidebar points at: the one in the URL, else the last opened, else the newest. */
function useBuilderCampaign(enabled: boolean) {
  const match = useMatch("/build/:id/*");
  const urlId = match?.params.id && match.params.id !== "new" ? match.params.id : null;
  const res = useResource<BuilderCampaignDto[]>(enabled ? "shell:campaigns" : null, async () => (await campaignsApi.mine()).campaigns);
  const data = res.state.data;
  const list = useMemo(() => data ?? [], [data]);
  const { reload } = res;
  useEffect(() => {
    if (urlId) localStorage.setItem(LAST_CAMPAIGN, urlId);
  }, [urlId]);
  // A new campaign, a decision or a payout changes the list and its review counts.
  useStreamEvents(["campaign.updated", "submission.created", "submission.decided"], () => {
    if (enabled) void reload();
  });
  // A campaign opened by URL that the loaded list does not hold yet (just created): fetch the list once more,
  // once per campaign id, and only after the first load has finished.
  const refetched = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled || !urlId || data === undefined || refetched.current === urlId) return;
    if (!data.some((c) => c.id === urlId)) {
      refetched.current = urlId;
      void reload();
    }
  }, [enabled, urlId, data, reload]);
  const id = urlId ?? localStorage.getItem(LAST_CAMPAIGN);
  const found = list.find((c) => c.id === id) ?? list[0] ?? null;
  const known = urlId ? (found?.id === urlId ? found : null) : found;
  const current = urlId || found ? { id: urlId ?? found!.id, slug: known && known.status !== "draft" ? known.slug : null, pendingReview: known?.counts.pendingReview ?? 0, connects: known ? campaignEvents(known.steps).length > 0 : false, play: known ? isPlayRun(known) && known.status !== "draft" && known.status !== "funding" : false } : null;
  return { list, current };
}

function SideNav({ groups, onNavigate }: { groups: NavGroup[]; onNavigate?: () => void }) {
  const { pathname } = useLocation();
  return (
    <>
      {groups.map((g, gi) => (
        <div key={g.label} className="side-group">
          <p className="side-group-label caps">
            <span className="num">{String(gi + 1).padStart(2, "0")}</span>
            {g.label}
          </p>
          {g.label === "Campaigns" ? <CampaignSwitch /> : null}
          {g.items.map((item) => (
            <SideLink key={item.label} item={item} active={isActive(pathname, item)} onNavigate={onNavigate} />
          ))}
          {g.empty ? (
            <div className="side-empty">
              <p>{g.empty.text}</p>
              <Link to={g.empty.action.to} className="btn btn-primary btn-sm btn-block" onClick={onNavigate}>
                <Icon name="plus" size={16} />
                {g.empty.action.label}
              </Link>
            </div>
          ) : null}
        </div>
      ))}
    </>
  );
}

/** The last numbered section. It stays in view under the links, however many there are. */
function SideNetwork({ n }: { n: number }) {
  return (
    <div className="side-network">
      <p className="side-group-label caps">
        <span className="num">{String(n).padStart(2, "0")}</span>
        Network
      </p>
      <NetworkToggle />
    </div>
  );
}

function SideLink({ item, active, onNavigate }: { item: NavItem; active: boolean; onNavigate?: () => void }) {
  if (item.external) {
    return (
      <a href={item.to} className="side-link" target="_blank" rel="noreferrer">
        <Icon name={item.icon} size={18} />
        <span className="grow">{item.label}</span>
        <Icon name="external" size={14} className="side-ext" />
      </a>
    );
  }
  return (
    <Link to={item.to} className={`side-link${active ? " active" : ""}`} aria-current={active ? "page" : undefined} onClick={onNavigate}>
      <Icon name={item.icon} size={18} />
      <span className="grow">{item.label}</span>
      {item.count ? (
        <span className="side-count num" aria-label={`${item.count} waiting`}>
          {item.count}
        </span>
      ) : null}
    </Link>
  );
}

/** Builders with more than one campaign pick which one the campaign pages show. */
function CampaignSwitch() {
  const { campaigns, campaignId } = useShellData();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  if (campaigns.length < 2 || !campaignId) return null;
  const sub = pathname.match(/^\/build\/[^/]+\/([^/]+)/)?.[1] ?? "";
  return (
    <label className="campaign-switch">
      <span className="visually-hidden">Campaign</span>
      <select className="select" value={campaignId} onChange={(e) => navigate(`/build/${e.target.value}${sub && sub !== "edit" ? `/${sub}` : ""}`)}>
        {campaigns.map((c) => (
          <option key={c.id} value={c.id}>
            {c.title}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The bottom of the sidebar: the wallet with its balance, then the account card with its menu. */
function SideFoot() {
  const { me } = useAuth();
  return (
    <div className="side-foot">
      {me?.account.role !== "operator" ? <WalletChip detailed /> : null}
      <AccountMenu />
    </div>
  );
}

function SideHead() {
  const { me } = useAuth();
  return (
    <div className="side-head">
      <Link to={me ? homeFor(me.account.role) : "/"} className="brand" aria-label="Proba home">
        <Logo />
      </Link>
    </div>
  );
}

function Sidebar({ groups }: { groups: NavGroup[] }) {
  return (
    <aside className="sidebar" aria-label="App">
      <SideHead />
      <nav className="side-nav" aria-label="Main">
        <SideNav groups={groups} />
      </nav>
      <SideNetwork n={groups.length + 1} />
      <SideFoot />
    </aside>
  );
}

/** Phones and tablets: a slim bar with the wallet and a menu sheet holding the whole sidebar. */
function PhoneBar({ groups }: { groups: NavGroup[] }) {
  const { me } = useAuth();
  const [open, setOpen] = useState(false);
  const loc = useLocation();
  useEffect(() => setOpen(false), [loc.pathname]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = "";
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);
  // The sheet sits beside the bar, not in it: the bar's backdrop blur would make it the sheet's containing block.
  return (
    <>
      <header className="phone-bar">
        <Link to={me ? homeFor(me.account.role) : "/"} className="brand" aria-label="Proba home">
          <Logo />
        </Link>
        <div className="header-actions">
          {me?.account.role !== "operator" ? <WalletChip /> : null}
          <button type="button" className="btn btn-ghost btn-sm menu-toggle" aria-expanded={open} aria-controls="menu-sheet" onClick={() => setOpen((v) => !v)} aria-label="Menu">
            <Icon name={open ? "x" : "menu"} size={20} />
          </button>
        </div>
      </header>
      {open ? (
        <div className="sheet-backdrop" onClick={() => setOpen(false)}>
          <div id="menu-sheet" className="menu-sheet" role="dialog" aria-modal="true" aria-label="Menu" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-head">
              <span className="brand">
                <Logo />
              </span>
              <button type="button" className="btn btn-ghost btn-sm menu-toggle" onClick={() => setOpen(false)} aria-label="Close menu">
                <Icon name="x" size={20} />
              </button>
            </div>
            <nav className="side-nav" aria-label="Main">
              <SideNav groups={groups} onNavigate={() => setOpen(false)} />
            </nav>
            <SideNetwork n={groups.length + 1} />
            <SideFoot />
          </div>
        </div>
      ) : null}
    </>
  );
}

function PublicBar({ loading }: { loading: boolean }) {
  return (
    <header className="public-bar">
      <div className="public-bar-inner">
        <Link to="/" className="brand" aria-label="Proba home">
          <Logo />
        </Link>
        <nav className="public-links" aria-label="Main">
          <Link to="/">Home</Link>
          <Link to="/campaigns">Find campaigns</Link>
          <Link to="/how-it-runs">How Proba runs</Link>
          <a href="https://www.fiber.world/docs" target="_blank" rel="noreferrer">
            About Fiber
          </a>
        </nav>
        <NetworkToggle compact />
        {loading ? (
          <span className="public-actions" aria-hidden="true" />
        ) : (
          <div className="public-actions">
            <Link to="/signin" className="btn btn-ghost btn-sm">
              Sign in
            </Link>
            <Link to="/signup" className="btn btn-primary btn-sm">
              Get started
            </Link>
          </div>
        )}
      </div>
    </header>
  );
}

function WalletChip({ detailed = false }: { detailed?: boolean }) {
  const { state, mode } = useWallet();
  const { unlockWallet, walletIssue } = useAuth();
  const chip = chipFor(state);
  if (walletIssue) {
    return (
      <Link to="/wallet" className="wallet-chip problem">
        <span className="dot" aria-hidden="true" />
        <span className="label-long">{walletIssue === "retired" ? "Wallet replaced" : walletIssue === "other_wallet" ? "Wallet locked" : "Set up wallet"}</span>
        <span className="label-short" aria-hidden="true">
          Wallet
        </span>
      </Link>
    );
  }
  if (mode === "custodial" && state.phase === "ready") {
    return (
      <Link to="/wallet" className="wallet-chip ready" aria-label="Custodial wallet ready. Open wallet">
        <span className="dot" aria-hidden="true" />
        <span className="label-long">Custodial wallet</span>
        <span className="label-short" aria-hidden="true">
          Wallet
        </span>
      </Link>
    );
  }
  if (state.phase === "locked") {
    return (
      <button
        type="button"
        className="wallet-chip locked"
        onClick={() => {
          void unlockWallet();
        }}
      >
        <Icon name="lock" size={14} />
        <span>
          Unlock<span className="label-long"> wallet</span>
        </span>
      </button>
    );
  }
  return (
    <Link to="/wallet" className={`wallet-chip ${chip.tone}${detailed ? " detailed" : ""}`} aria-label={`${chip.long}. Open wallet`}>
      <span className="dot" aria-hidden="true" />
      <span className="label-long">{chip.long}</span>
      <span className="label-short" aria-hidden="true">
        {chip.short}
      </span>
      {detailed && state.phase === "ready" && state.channel ? (
        <span className="chip-balance" aria-hidden="true">
          {fmtUsdFromShannons(state.channel.spendableShannons.toString(), displayRate())}
        </span>
      ) : null}
    </Link>
  );
}

function AccountMenu() {
  const { me, signOut } = useAuth();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  if (!me) return null;
  const roleLabel = me.account.role === "builder" ? "Builder" : me.account.role === "tester" ? "Tester" : "Operator";
  return (
    <div className="account-menu" ref={ref}>
      <button type="button" className="account-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="avatar" aria-hidden="true">
          {initials(me.account.displayName)}
        </span>
        <span className="account-text">
          <span className="account-name">{me.account.displayName}</span>
          <span className="account-role">
            {roleLabel}
            {me.account.country ? ` · ${me.account.country}` : ""}
          </span>
        </span>
        <Icon name="chevronDown" size={16} />
      </button>
      {open ? (
        <div className="menu" role="menu">
          {me.account.role !== "operator" ? (
            <Link role="menuitem" className="menu-item" to="/wallet" onClick={() => setOpen(false)}>
              <Icon name="wallet" size={16} /> Wallet
            </Link>
          ) : null}
          <Link role="menuitem" className="menu-item" to="/settings" onClick={() => setOpen(false)}>
            <Icon name="settings" size={16} /> Settings
          </Link>
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              setOpen(false);
              void signOut().then(() => navigate("/"));
            }}
          >
            <Icon name="logout" size={16} /> Sign out
          </button>
        </div>
      ) : null}
    </div>
  );
}

function Strip({ tone, icon, children, action }: { tone: "warn" | "info" | "danger" | "success"; icon: IconName; children: ReactNode; action?: ReactNode }) {
  return (
    <div className={`app-strip ${tone}`} role={tone === "danger" ? "alert" : "status"}>
      <div className="app-strip-inner">
        <Icon name={icon} size={18} />
        <div className="grow">{children}</div>
        {action}
      </div>
    </div>
  );
}

function GlobalStrips() {
  const online = useOnline();
  const stream = useStreamStatus();
  const { status, me, newWallet, dismissNewWallet, unlockWallet } = useAuth();
  const { state } = useWallet();
  // Only call it "reconnecting" if it lasts; a blip during a page load is not worth a banner.
  const [showReconnect, setShowReconnect] = useState(false);
  useEffect(() => {
    if (stream !== "reconnecting") {
      setShowReconnect(false);
      return;
    }
    const t = setTimeout(() => setShowReconnect(true), 2500);
    return () => clearTimeout(t);
  }, [stream]);

  const signedIn = status === "signed_in" && me !== null;
  const usesWallet = signedIn && me.account.role !== "operator";

  if (!online) {
    return (
      <Strip tone="danger" icon="wifiOff">
        <strong>You are offline.</strong> Proba reconnects when you are back, and approved payouts wait for you.
      </Strip>
    );
  }
  return (
    <>
      {signedIn && showReconnect ? (
        <Strip tone="warn" icon="refresh">
          <strong>Reconnecting to Proba.</strong> Live updates pause until the connection is back.
        </Strip>
      ) : null}
      {usesWallet && state.phase === "other_tab" ? (
        <Strip tone="warn" icon="tabs">
          <strong>Proba is open in another tab.</strong> Your wallet runs there. Close that tab and it opens here by itself.
        </Strip>
      ) : null}
      {usesWallet && state.phase === "other_device" ? (
        <Strip tone="warn" icon="phone">
          <strong>Your wallet is open on another device.</strong> Close Proba there; this device takes over by itself about 90 seconds later.
        </Strip>
      ) : null}
      {usesWallet && state.reopening && isSettingUp(state.phase) ? (
        <Strip tone="info" icon="refresh">
          <strong>Your payment channel closed.</strong> A new one is opening by itself, in about 2 minutes. Nothing is lost: approved steps wait for it, and your old balance comes back to your wallet.
        </Strip>
      ) : null}
      {usesWallet && state.phase === "error" ? (
        <Strip
          tone="danger"
          icon="alert"
          action={
            <button type="button" className="btn btn-sm" onClick={() => void unlockWallet()}>
              Retry
            </button>
          }
        >
          <strong>Your wallet hit a problem.</strong> {state.error ?? "It stopped unexpectedly."}
        </Strip>
      ) : null}
      {usesWallet && newWallet ? (
        <Strip
          tone="success"
          icon="checkCircle"
          action={
            <button type="button" className="btn btn-ghost btn-sm" onClick={dismissNewWallet}>
              Dismiss
            </button>
          }
        >
          <strong>New wallet set up.</strong> This browser had no wallet for your account, so Proba made a new one. Queued payments come here.
        </Strip>
      ) : null}
    </>
  );
}

/** Keeps the wallet in step with the server: issue invoices Proba is waiting for, and say when money lands. */
function WalletEffects() {
  const { state, controller } = useWallet();
  const { me } = useAuth();
  const toast = useToast();
  const ready = state.phase === "ready";
  const reopened = useRef(false);
  useEffect(() => {
    if (state.reopening) reopened.current = true;
    else if (ready && reopened.current) {
      reopened.current = false;
      toast("Your new payment channel is open. Payouts land in it from now on.", "checkCircle");
    }
  }, [state.reopening, ready, toast]);
  useEffect(() => {
    if (!ready) return;
    void controller.fulfilInvoiceRequests().catch(() => undefined);
  }, [ready, controller]);
  useStreamEvents(["payout.invoice_needed"], () => {
    if (ready) void controller.fulfilInvoiceRequests().catch(() => undefined);
  });
  useStreamEvents(["payout.paid"], (e) => {
    if (me && e.payeeAccountId === me.account.id) toast(me.account.role === "builder" ? "Refund received in your wallet" : "Payment received. Receipt in My payouts.", "coins");
  });
  return null;
}

function TabBar() {
  return (
    <nav className="tabbar" aria-label="Tester">
      {TESTER_TABS.map((it) => (
        <NavLink key={it.to} to={it.to} className={({ isActive }) => (isActive ? "active" : "")}>
          <Icon name={it.icon} size={22} />
          {it.label}
        </NavLink>
      ))}
    </nav>
  );
}

/** The quiet line under every page: network, how amounts are shown, and where to read more. */
function StatusLine() {
  return (
    <footer className="status-line">
      <span className="live-dot" aria-hidden="true" />
      <span>Proba pays testers per verified step over Fiber Network.</span>
      <span className="status-links">
        <Link to="/how-it-runs">How Proba runs</Link>
        <a href="https://www.fiber.world/docs" target="_blank" rel="noreferrer">
          About Fiber
        </a>
      </span>
    </footer>
  );
}

export function RouteError() {
  const err = useRouteError();
  return (
    <div className="page page-narrow">
      <ErrorState error={err} title="This page hit an error" onRetry={() => location.reload()} />
    </div>
  );
}
