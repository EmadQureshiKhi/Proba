import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { passkeyRoute, type PasskeySupport } from "../auth/browser";
import { useAuth } from "../auth/AuthProvider";
import { passkeyHasNoWallet, type PasskeyVia } from "../auth/ceremony";
import { homeFor, useTitle } from "../app/guards";
import { allCountries } from "../lib/format";
import { Field } from "../ui/Field";
import { Icon } from "../ui/Icon";
import { LogoMark } from "../ui/Logo";
import { NoPrfHelp, NoWalletPasskey } from "../ui/PasskeyHelp";
import { BrowserWalletNote, LeaveBrowser, PasskeyButtons, PasskeyProblem, SiteHint } from "../ui/PasskeyRoutes";
import { RULES } from "../lib/network";

function safeNext(next: string | null): string | null {
  return next && next.startsWith("/") && !next.startsWith("//") ? next : null;
}

function useSupport(): PasskeySupport | null {
  const { passkeys } = useAuth();
  const [s, setS] = useState<PasskeySupport | null>(null);
  useEffect(() => {
    passkeys
      .support()
      .then(setS)
      .catch(() => setS({ os: "other", webauthn: typeof PublicKeyCredential !== "undefined", platformAuthenticator: null, phone: null, prf: null, inApp: null }));
  }, [passkeys]);
  return s;
}

function PasskeyNote({ wallet = true }: { wallet?: boolean }) {
  return (
    <div className="passkey-note">
      <Icon name="fingerprint" size={22} />
      <p>
        <strong>{wallet ? "Your passkey signs you in and unlocks your wallet on this device." : "Your passkey signs you in on this device."}</strong> It uses your fingerprint, face or screen lock. No password, no seed phrase.
      </p>
    </div>
  );
}

/**
 * A sign-up in progress and where it leads. Kept outside the component because signing in swaps the shell's
 * public frame for the app frame, which mounts this page afresh: the new copy must still send the new account
 * to its destination (for a builder, the template picker), not to the role's home.
 */
type SignupFlow = { dest: string; deviceKey: boolean; done: boolean } | null;
let signupFlow: SignupFlow = null;
const flowListeners = new Set<() => void>();
function setSignupFlow(f: SignupFlow) {
  signupFlow = f;
  for (const l of flowListeners) l();
}
function useSignupFlow(): SignupFlow {
  return useSyncExternalStore(
    (cb) => {
      flowListeners.add(cb);
      return () => flowListeners.delete(cb);
    },
    () => signupFlow,
  );
}

export function SignUp() {
  useTitle("Create account");
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { signUp, status, me } = useAuth();
  const support = useSupport();
  const initialRole = params.get("role") === "builder" ? "builder" : params.get("role") === "tester" ? "tester" : null;
  const [role, setRole] = useState<"builder" | "tester" | null>(initialRole);
  const [name, setName] = useState("");
  const [country, setCountry] = useState("");
  const [errors, setErrors] = useState<{ role?: string; name?: string }>({});
  const [problem, setProblem] = useState<unknown>(null);
  const [stay, setStay] = useState(false);
  const flow = useSignupFlow();
  const [submitting, setSubmitting] = useState(false);
  const busy = submitting || (flow !== null && !flow.done);
  const deviceKeyDone = flow?.done && flow.deviceKey && status === "signed_in" ? flow.dest : null;
  const countries = useMemo(() => allCountries(), []);
  const next = safeNext(params.get("next"));
  // A one-time operator invite from Proba's team: the new account becomes an operator.
  const invite = /^[A-Za-z0-9_-]{32,64}$/.test(params.get("invite") ?? "") ? params.get("invite")! : null;

  // A finished sign-up left some other way (the sidebar, then sign out) is over.
  useEffect(() => {
    if (status === "signed_out" && signupFlow?.done) setSignupFlow(null);
  }, [status]);

  // This page stays on screen while the next one loads, so it leaves once and never redirects again.
  const left = useRef(false);
  useEffect(() => {
    if (left.current || status !== "signed_in" || !me) return;
    if (flow) {
      // A sign-up made here: its destination wins once the account exists (the device-key note shows first).
      if (flow.done && !flow.deviceKey) {
        left.current = true;
        setSignupFlow(null);
        navigate(flow.dest, { replace: true });
      }
      return;
    }
    // Already signed in when this page opened.
    if (!submitting) {
      left.current = true;
      navigate(next ?? homeFor(me.account.role), { replace: true });
    }
  }, [status, me, flow, submitting, next, navigate]);

  const destination = (r: "builder" | "tester") => (invite ? "/ops" : (next ?? (r === "builder" ? "/build/new" : "/tasks")));

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    await create(support && passkeyRoute(support) === "phone" ? "phone" : "device");
  }

  async function create(via: PasskeyVia) {
    const errs: typeof errors = {};
    if (!role && !invite) errs.role = "Choose whether you build or test apps.";
    if (name.trim().length < 1) errs.name = "Enter a display name.";
    else if (name.trim().length > 60) errs.name = "Keep it under 60 characters.";
    setErrors(errs);
    const as = invite ? "tester" : role;
    if (Object.keys(errs).length || !as) {
      document.getElementById(errs.role ? "role-builder" : "signup-name")?.focus();
      return;
    }
    setSubmitting(true);
    setProblem(null);
    const dest = destination(as);
    setSignupFlow({ dest, deviceKey: false, done: false });
    try {
      const r = await signUp({ displayName: name.trim(), role: as, country: country || undefined, ...(invite ? { invite } : {}) }, via);
      setSignupFlow({ dest, deviceKey: r.deviceKey && !invite, done: true });
    } catch (err) {
      setSignupFlow(null);
      setProblem(err);
    } finally {
      setSubmitting(false);
    }
  }

  if (deviceKeyDone) {
    return (
      <div className="page auth-page">
        <div className="card auth-card">
          <div className="card-body stack stack-4">
            <div className="auth-icon success">
              <Icon name="checkCircle" size={26} />
            </div>
            <h1>Passkey created</h1>
            <NoPrfHelp mainnet={RULES === "mainnet"} />
            <button type="button" className="btn btn-primary btn-lg btn-block" onClick={() => {
                left.current = true;
                setSignupFlow(null);
                navigate(deviceKeyDone, { replace: true });
              }}>
              Continue
              <Icon name="arrowRight" size={18} />
            </button>
          </div>
        </div>
      </div>
    );
  }

  const route = support ? passkeyRoute(support) : null;
  if (support && !busy && status !== "signed_in" && ((route === "in_app" && !stay) || route === "none")) {
    return <LeavePage title={invite ? "Set up your operator account" : "Create your Proba account"} support={support} onStay={() => setStay(true)} />;
  }

  return (
    <div className="page auth-page">
      <div className="card auth-card">
        <form className="card-body stack stack-5" onSubmit={onSubmit} noValidate>
          <div className="stack stack-2">
            <LogoMark size={32} />
            <h1>{invite ? "Set up your operator account" : "Create your Proba account"}</h1>
            <p className="ink-2">
              {invite
                ? "Proba's team invited you to operate Proba: decide testers' appeals and watch payouts, hub liquidity and reconciliation. The invite works once."
                : "One account, one role. Testers get a wallet in this browser; builders fund campaigns from theirs."}
            </p>
          </div>
          {invite ? null : (
            <fieldset className="fieldset" aria-describedby={errors.role ? "role-err" : undefined}>
              <legend className="field-label">I want to</legend>
              <div className="choice-grid two">
                <label className="choice">
                  <input id="role-builder" type="radio" name="role" value="builder" checked={role === "builder"} onChange={() => setRole("builder")} />
                  <span>
                    <span className="choice-title">Build apps</span>
                    <span className="choice-desc">Pay testers per verified step.</span>
                  </span>
                </label>
                <label className="choice">
                  <input type="radio" name="role" value="tester" checked={role === "tester"} onChange={() => setRole("tester")} />
                  <span>
                    <span className="choice-title">Test apps</span>
                    <span className="choice-desc">Get paid per step, in seconds.</span>
                  </span>
                </label>
              </div>
              {errors.role ? (
                <div className="field-error" id="role-err" role="alert">
                  <Icon name="alertCircle" size={15} />
                  <span>{errors.role}</span>
                </div>
              ) : null}
            </fieldset>
          )}
          <Field
            id="signup-name"
            label="Display name"
            hint={invite ? "Only Proba's team sees it." : role === "builder" ? "Your studio or team name. Testers see it on campaign cards." : "Builders see this when they review your steps."}
            error={errors.name}
          >
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoComplete="nickname" maxLength={60} />
          </Field>
          <Field label="Country" optional hint="Reports count testers by country, never next to your name.">
            <select className="select" value={country} onChange={(e) => setCountry(e.target.value)} autoComplete="country">
              <option value="">Prefer not to say</option>
              {countries.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <PasskeyNote wallet={!invite} />
          {invite ? null : <BrowserWalletNote support={support} />}
          {problem ? passkeyHasNoWallet(problem) ? <NoWalletPasskey /> : <PasskeyProblem error={problem} /> : null}
          <PasskeyButtons support={support} busy={busy} label="Create passkey and continue" submit onGo={(via) => void create(via)} />
          <p className="small ink-2 center">
            Already have an account? <Link to={`/signin${next ? `?next=${encodeURIComponent(next)}` : ""}`}>Sign in</Link>
          </p>
        </form>
      </div>
    </div>
  );
}

export function SignIn() {
  useTitle("Sign in");
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { signIn, status, me } = useAuth();
  const support = useSupport();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<unknown>(null);
  const [stay, setStay] = useState(false);
  const next = safeNext(params.get("next"));

  useEffect(() => {
    if (status === "signed_in" && me && !busy) navigate(next ?? homeFor(me.account.role), { replace: true });
  }, [status, me, busy, next, navigate]);

  async function go(via: PasskeyVia = "device") {
    setBusy(true);
    setProblem(null);
    try {
      const m = await signIn(via);
      navigate(next ?? homeFor(m.account.role), { replace: true });
    } catch (err) {
      setProblem(err);
      setBusy(false);
    }
  }

  const route = support ? passkeyRoute(support) : null;
  if (support && !busy && ((route === "in_app" && !stay) || route === "none")) return <LeavePage title="Sign in to Proba" support={support} onStay={() => setStay(true)} />;

  return (
    <div className="page auth-page">
      <div className="card auth-card">
        <div className="card-body stack stack-5">
          <div className="stack stack-2">
            <LogoMark size={32} />
            <h1>Sign in to Proba</h1>
            <p className="ink-2">Use the passkey you created on this device or one synced to it.</p>
          </div>
          <PasskeyNote />
          {problem ? <PasskeyProblem error={problem} signingIn /> : null}
          <PasskeyButtons support={support} busy={busy} label="Sign in with passkey" onGo={(via) => void go(via)} />
          {problem ? null : (
            <p className="small ink-2">
              <SiteHint />
            </p>
          )}
          <p className="small ink-2 center">
            New to Proba? <Link to={`/signup${next ? `?next=${encodeURIComponent(next)}` : ""}`}>Create an account</Link>
          </p>
        </div>
      </div>
    </div>
  );
}

/** This browser cannot make or use the passkey: the way out, before any form is filled in. */
function LeavePage({ title, support, onStay }: { title: string; support: PasskeySupport; onStay: () => void }) {
  return (
    <div className="page auth-page">
      <div className="card auth-card">
        <div className="card-body stack stack-5">
          <div className="stack stack-2">
            <LogoMark size={32} />
            <h1>{title}</h1>
          </div>
          <LeaveBrowser support={support} onStay={onStay} />
        </div>
      </div>
    </div>
  );
}
