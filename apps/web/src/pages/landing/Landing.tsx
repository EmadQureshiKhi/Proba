import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { StatsDto } from "@proba/shared";
import { hub as hubApi, stats as statsApi } from "../../api/endpoints";
import type { HubInfo } from "../../api/client";
import { useResource } from "../../api/useResource";
import { useAuth } from "../../auth/AuthProvider";
import { homeFor, useTitle } from "../../app/guards";
import { fmtCkb, shortHash } from "../../lib/format";
import { NET, NETWORK, UNIT } from "../../lib/network";
import { Icon } from "../../ui/Icon";
import { LogoMark } from "../../ui/Logo";
import { NetworkToggle } from "../../ui/Network";
import { Footer } from "./Footer";
import hero2000 from "../../assets/landing/hero-2000.webp";
import hero1000 from "../../assets/landing/hero-1000.webp";
import problem1600 from "../../assets/landing/problem-1600.webp";
import problem800 from "../../assets/landing/problem-800.webp";
import wallets1600 from "../../assets/landing/wallets-1600.webp";
import wallets800 from "../../assets/landing/wallets-800.webp";
import money1600 from "../../assets/landing/money-1600.webp";
import money800 from "../../assets/landing/money-800.webp";
import closing1600 from "../../assets/landing/closing-1600.webp";
import closing800 from "../../assets/landing/closing-800.webp";
import cardA from "../../assets/landing/card-a-900.webp";
import cardB from "../../assets/landing/card-b-900.webp";
import cardC from "../../assets/landing/card-c-900.webp";

const PLAY_TESTING_RULE = "https://support.google.com/googleplay/android-developer/answer/14151465";
const PLAY_RATINGS_POLICY = "https://support.google.com/googleplay/android-developer/answer/9898684";
const EXPLORER = "https://explorer.nervos.org/transaction/";
/** The sample-data demo site (testnet builds only). */
const DEMO_URL = import.meta.env.VITE_PROBA_DEMO_URL || "";
/** Mainnet transactions from the pilot (README, "Live on Fiber mainnet"). */
const MAINNET_TXS: [string, string][] = [
  ["A tester's first approved step paid their 262 CKB wallet deposit, from their own earnings", "0xc92b3cdc14c3e86b4abd1e673634dda3f459a6a748c9ce9624e70ada53463a8b"],
  ["Their browser node opened its 200 CKB channel to the hub", "0x967df80465c6bf2a276a8a44cce88c017a4fba52dd6f2589c5aaa67a4e8eddee"],
  ["They cashed out: 260 CKB to the address they chose", "0x7e545af159358c6af2d7e6a536a8c97a090e6379994338763e32cf97c835477b"],
];

const reduced = () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
const scrollTo = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: reduced() ? "auto" : "smooth", block: "start" });
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const ckb = (shannons: string | undefined) => (shannons === undefined ? "…" : `${fmtCkb(shannons)} ${UNIT}`);

/** Fades a block up the first time it scrolls into view. */
function Reveal({ children, className = "", delay = 0 }: { children: ReactNode; className?: string; delay?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (reduced() || !("IntersectionObserver" in window)) {
      setShown(true);
      return;
    }
    const io = new IntersectionObserver(
      ([e]) => {
        if (e?.isIntersecting) {
          setShown(true);
          io.disconnect();
        }
      },
      { rootMargin: "0px 0px -8% 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return (
    <div ref={ref} className={`transition-[opacity,transform] duration-[900ms] ease-[cubic-bezier(.2,.7,.2,1)] ${shown ? "translate-y-0 opacity-100" : "translate-y-5 opacity-0"} ${className}`} style={{ transitionDelay: `${delay}ms` }}>
      {children}
    </div>
  );
}

function Eyebrow({ n, children, tone = "ink" }: { n: string; children: ReactNode; tone?: "ink" | "paper" }) {
  return (
    <div className={`mb-5 flex items-center gap-3 font-mono text-[11.5px] tracking-[0.14em] uppercase ${tone === "ink" ? "text-muted" : "text-[#bdb8ae]"}`}>
      <span className="text-accent">{n}</span>
      <span className={`h-px w-8 ${tone === "ink" ? "bg-line-2" : "bg-white/20"}`} />
      {children}
    </div>
  );
}

function Cta({ to, href, children, tone = "ink" }: { to?: string; href?: string; children: ReactNode; tone?: "ink" | "paper" | "accent" }) {
  const look = {
    ink: "bg-ink text-bg hover:bg-[#2a2723]",
    paper: "bg-bg text-ink hover:bg-white",
    accent: "bg-accent text-black hover:bg-accent-2",
  }[tone];
  const cls = `inline-flex h-11 items-center gap-2 px-5 font-mono text-[12.5px] tracking-[0.08em] uppercase transition-colors ${look}`;
  if (href)
    return (
      <a href={href} className={cls} target="_blank" rel="noreferrer">
        {children}
      </a>
    );
  return (
    <Link to={to ?? "/"} className={cls}>
      {children}
    </Link>
  );
}

/* ---------- data ---------- */

function useLanding() {
  const { me, status } = useAuth();
  const stats = useResource<StatsDto>("landing:stats", () => statsApi.get(), { pollMs: 60_000 });
  const hub = useResource<HubInfo>("landing:hub", () => hubApi.info());
  const role = me?.account.role;
  return {
    s: stats.state.data,
    failed: stats.state.status === "error",
    hub: hub.state.data,
    signedOut: status === "signed_out",
    dashboard: role ? homeFor(role) : "/signin",
    build: role === "builder" ? "/build/new" : role ? homeFor(role) : "/signup?role=builder",
    test: role === "tester" ? "/tasks" : role ? homeFor(role) : "/signup?role=tester",
  };
}
type Landing = ReturnType<typeof useLanding>;

/** Counts up from zero once; under reduced motion it shows the number straight away. */
function CountUp({ value, decimals = 0, duration = 1200 }: { value: number; decimals?: number; duration?: number }) {
  const [shown, setShown] = useState(() => (reduced() ? value : 0));
  useEffect(() => {
    if (reduced()) {
      setShown(value);
      return;
    }
    const start = performance.now();
    let raf = 0;
    const tick = (t: number) => {
      const k = Math.min(1, (t - start) / duration);
      setShown(value * (1 - Math.pow(1 - k, 3)));
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value, duration]);
  return <>{shown.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}</>;
}

/* ---------- nav and hero ---------- */

function Nav({ d }: { d: Landing }) {
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 24);
    on();
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, []);
  const links: [string, string][] = [
    ["how", "How it works"],
    ["wallets", "Wallets"],
    ["money", "Money"],
    ["proof", "Proof"],
  ];
  return (
    <header className={`fixed inset-x-0 top-0 z-40 transition-colors duration-300 ${scrolled ? "border-b border-line bg-bg/92 backdrop-blur-md" : "border-b border-ink/15 bg-accent/55 backdrop-blur-[2px]"}`}>
      <div className="mx-auto flex h-14 max-w-[1320px] items-center gap-6 px-4 sm:px-6">
        <Link to="/" aria-label="Proba home" className="flex items-center gap-2 text-ink">
          <LogoMark size={26} />
          <span className="text-[20px] leading-none font-medium tracking-[-0.02em]">Proba</span>
        </Link>
        <nav aria-label="Sections" className="ml-auto hidden items-center gap-7 md:flex">
          {links.map(([id, label]) => (
            <button key={id} type="button" onClick={() => scrollTo(id)} className="text-[14px] text-ink hover:underline hover:underline-offset-4">
              {label}
            </button>
          ))}
          <Link to="/campaigns" className="text-[14px] text-ink hover:underline hover:underline-offset-4">
            Find campaigns
          </Link>
          {DEMO_URL ? (
            <a href={DEMO_URL} className="text-[14px] text-ink hover:underline hover:underline-offset-4">
              Demo
            </a>
          ) : null}
        </nav>
        <div className="ml-auto flex items-center gap-2 md:ml-4">
          <span className="hidden lg:block">
            <NetworkToggle compact />
          </span>
          {d.signedOut ? (
            <Link to="/signin" className="hidden h-8 items-center border border-ink/30 bg-bg/60 px-3 font-mono text-[12px] tracking-[0.08em] text-ink uppercase hover:bg-bg sm:inline-flex">
              Sign in
            </Link>
          ) : null}
          <Link to={d.dashboard} className="inline-flex h-8 items-center gap-1.5 bg-ink px-3 font-mono text-[12px] tracking-[0.08em] text-bg uppercase hover:bg-[#2a2723]">
            Open the dashboard <Icon name="arrowRight" size={13} />
          </Link>
        </div>
      </div>
    </header>
  );
}

const STACK = ["Fiber Network", "Hold invoices", "fiber-js 0.10.1 in the browser", "Passkey wallets", "Trampoline routing", "Evidence-hash invoices", "Channel-key backup", `Nervos CKB ${NET.label.toLowerCase()}`];

function Hero({ d }: { d: Landing }) {
  const [parallax, setParallax] = useState(0);
  useEffect(() => {
    if (reduced()) return;
    let raf = 0;
    const on = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => setParallax(Math.min(240, window.scrollY * 0.22)));
    };
    window.addEventListener("scroll", on, { passive: true });
    return () => {
      window.removeEventListener("scroll", on);
      cancelAnimationFrame(raf);
    };
  }, []);
  const s = d.s;
  const value = (v: ReactNode) => (s ? v : d.failed ? "-" : "…");
  const stats: [string, ReactNode][] = [
    ["Testers paid", value(s && <CountUp value={s.testersPaid} />)],
    ["Steps approved", value(s && <CountUp value={s.stepsApproved} />)],
    ["Median Fiber payout", value(s && (s.medianPayoutSeconds === null ? "-" : <><CountUp value={s.medianPayoutSeconds} decimals={1} /> s</>))],
    ["Countries", value(s && (s.countries === 0 ? <span title="No paid tester has shared a country yet">-</span> : <CountUp value={s.countries} />))],
  ];
  return (
    <section className="relative isolate flex min-h-[100svh] flex-col overflow-hidden bg-accent pt-14 text-ink">
      <img
        src={hero2000}
        srcSet={`${hero1000} 1000w, ${hero2000} 2000w`}
        sizes="100vw"
        width={2000}
        height={1125}
        alt="An equestrian statue raising its hand above a city, engraved in orange"
        fetchPriority="high"
        style={{ translate: `0 ${parallax}px` }}
        className="absolute inset-0 -z-20 size-full object-cover object-[100%_40%] will-change-transform motion-safe:animate-[hero-zoom_28s_ease-out_both]"
      />
      <div className="absolute inset-0 -z-10 bg-gradient-to-r from-accent/80 via-accent/25 to-transparent lg:via-accent/10" />
      <div className="absolute inset-x-0 bottom-0 -z-10 h-1/3 bg-gradient-to-t from-black/45 to-transparent" />
      <div className="mx-auto flex w-full max-w-[1320px] flex-1 flex-col border-x border-ink/15">
        <div className="flex flex-wrap items-stretch border-b border-ink/15 bg-accent/45 text-[13px] backdrop-blur-[2px]">
          <div className="flex items-center gap-2.5 border-r border-ink/15 px-4 py-2.5 sm:px-6">
            <span className={`px-1.5 py-0.5 font-mono text-[10.5px] tracking-wider uppercase ${NETWORK === "mainnet" ? "bg-[#1c7a45] text-white" : "bg-ink text-bg"}`}>{NETWORK === "mainnet" ? "Mainnet" : "Testnet"}</span>
            <span>{NETWORK === "mainnet" ? "Running on Fiber mainnet: payouts are real CKB, so start small" : "Running on Fiber testnet"}</span>
          </div>
          <div className="relative hidden min-w-0 flex-1 overflow-hidden md:block" aria-label="Built with">
            <div className="flex w-max items-center gap-10 px-6 py-2.5 font-mono text-[12px] tracking-[0.12em] text-ink uppercase motion-safe:animate-[marquee_38s_linear_infinite]">
              {[...STACK, ...STACK].map((s, i) => (
                <span key={i} className="flex items-center gap-10 whitespace-nowrap" aria-hidden={i >= STACK.length}>
                  {s}
                  <span className="size-1 bg-ink/40" />
                </span>
              ))}
            </div>
          </div>
        </div>
        <div className="flex flex-1 flex-col justify-center px-4 py-12 sm:px-6">
          <h1 className="max-w-[13ch] font-pixel text-[clamp(46px,6vw,112px)] leading-[0.9] tracking-[-0.025em] motion-safe:animate-rise">Pay real testers per verified step, in seconds.</h1>
          <p className="mt-7 max-w-[34rem] text-[clamp(16px,1.5vw,19px)] leading-relaxed text-ink/90 motion-safe:animate-rise [animation-delay:120ms]">
            Proba pays testers in any country for each step a builder approves, over Fiber Network. Builders lock a budget in their own channel and pay only for steps that pass. Testers are paid about a second later, to a wallet that runs in their own browser.
          </p>
          <p className="mt-5 max-w-[34rem] font-mono text-[12px] tracking-[0.06em] text-ink/80 uppercase motion-safe:animate-rise [animation-delay:170ms]">
            {NETWORK === "mainnet" ? "Real CKB on Fiber mainnet. Start with a small campaign." : "Free test CKB on Fiber testnet. Try every step end to end."}
          </p>
          <div className="mt-6 flex flex-wrap gap-3 motion-safe:animate-rise [animation-delay:220ms]">
            <Cta to={d.build} tone="paper">
              I build apps <Icon name="arrowRight" size={15} />
            </Cta>
            <Cta to={d.test} tone="ink">
              I test apps <Icon name="arrowRight" size={15} />
            </Cta>
          </div>
          {DEMO_URL ? (
            <a href={DEMO_URL} className="mt-5 inline-flex w-fit items-center gap-1.5 text-[14px] text-ink underline decoration-ink/40 underline-offset-4 hover:decoration-ink">
              Or look around a demo filled with sample data, as a builder, a tester or the operator <Icon name="arrowRight" size={14} />
            </a>
          ) : null}
        </div>
        <dl className="grid grid-cols-2 border-t border-ink/15 lg:grid-cols-4">
          {stats.map(([k, v], i) => (
            <div key={k} className={`px-4 py-5 sm:px-6 ${i % 2 ? "border-l border-ink/15" : ""} ${i > 1 ? "border-t border-ink/15 lg:border-t-0" : ""} ${i === 2 ? "lg:border-l" : ""}`}>
              <dt className="font-mono text-[11px] tracking-[0.12em] text-bg/80 uppercase">{k}</dt>
              <dd className="mt-1.5 font-pixel text-[clamp(26px,3vw,40px)] leading-none text-bg tabular-nums">{v}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}

/* ---------- problem ---------- */

function Problem({ d }: { d: Landing }) {
  const median = d.s?.medianPayoutSeconds;
  const facts: { n: string; body: string; source: string; href: string; internal?: boolean }[] = [
    {
      n: "12 × 14",
      body: "Twelve testers opted in continuously for fourteen days: what Google Play asks of a new personal developer account before it can apply for production.",
      source: "Google Play Console Help",
      href: PLAY_TESTING_RULE,
    },
    {
      n: "0",
      body: "Steps on Proba that reward a rating, a review, a follow or a public install. Google Play forbids incentives for ratings and reviews, and Proba refuses such a step before a campaign publishes.",
      source: "Google Play policy on ratings and reviews",
      href: PLAY_RATINGS_POLICY,
    },
    {
      n: median === null || median === undefined ? "~1 s" : `${median.toFixed(1)} s`,
      body: "From a builder's approval to the payment landing in the tester's browser wallet, the median over every step Proba has paid over Fiber on this network.",
      source: "Proba, read live",
      href: "/api/stats",
    },
  ];
  return (
    <section className="bg-bg">
      <div className="mx-auto grid max-w-[1320px] grid-cols-1 border-x border-line lg:grid-cols-[1.15fr_1fr]">
        <div className="px-4 py-20 sm:px-6 lg:py-28 lg:pr-14">
          <Reveal>
            <Eyebrow n="01">The problem</Eyebrow>
            <h2 className="max-w-[15ch] font-pixel text-[clamp(38px,5vw,68px)] leading-[0.98] tracking-[-0.02em]">Real testers do real work. Paying them is the slow part.</h2>
            <p className="mt-6 max-w-xl text-[17px] leading-relaxed text-ink-2">
              A closed test needs people who actually open the app, record what they did and report what broke. Proba pays them for each step a builder can check, the moment it is approved, in any country.
            </p>
          </Reveal>
          <dl className="mt-12 divide-y divide-line border-y border-line">
            {facts.map((f, i) => (
              <Reveal key={f.source} delay={i * 90}>
                <div className="grid grid-cols-1 gap-x-8 gap-y-2 py-6 sm:grid-cols-[180px_1fr]">
                  <dt className="font-pixel text-[38px] leading-none text-accent">{f.n}</dt>
                  <dd>
                    <p className="text-[15px] leading-relaxed text-ink-2">{f.body}</p>
                    <a href={f.href} target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1 font-mono text-[11px] tracking-[0.1em] text-muted uppercase hover:text-ink">
                      {f.source} <Icon name="external" size={12} />
                    </a>
                  </dd>
                </div>
              </Reveal>
            ))}
          </dl>
        </div>
        <figure className="relative min-h-[420px] border-t border-line lg:border-t-0 lg:border-l">
          <img src={problem1600} srcSet={`${problem800} 800w, ${problem1600} 1600w`} sizes="(min-width: 1024px) 45vw, 100vw" width={1600} height={900} loading="lazy" decoding="async" alt="A cracked bronze helmet half buried in desert sand" className="absolute inset-0 size-full object-cover object-[62%_50%]" />
          <figcaption className="absolute bottom-0 left-0 m-4 bg-bg/90 px-3 py-2 font-mono text-[11px] tracking-[0.1em] text-ink uppercase sm:m-6">Work nobody can check</figcaption>
        </figure>
      </div>
    </section>
  );
}

/* ---------- how it works: six steps ---------- */

function MockCard({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`w-full max-w-[330px] border border-black/10 bg-[#fbfaf6] p-4 text-ink shadow-[0_18px_50px_-18px_rgba(0,0,0,0.55)] ${className}`}>{children}</div>;
}

function Row({ k, v, ok }: { k: string; v: ReactNode; ok?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-line py-1.5 font-mono text-[11.5px] last:border-0">
      <span className="text-muted uppercase">{k}</span>
      <span className="flex min-w-0 items-center gap-1.5 truncate text-ink">
        {ok && <Icon name="check" size={12} className="shrink-0 text-pos" />}
        {v}
      </span>
    </div>
  );
}

function Steps({ d }: { d: Landing }) {
  const last = d.s?.recent[0];
  const cards: { n: string; title: string; body: string; image: string; pos: string; mock: ReactNode }[] = [
    {
      n: "01",
      title: "Lock the budget, do not send it",
      body: "The builder's browser node pays hold invoices in tranches. The money stays a pending payment in the builder's own channel until testers' steps are approved.",
      image: hero1000,
      pos: "78% 30%",
      mock: (
        <MockCard>
          <div className="mb-2 font-mono text-[10.5px] tracking-wider text-muted uppercase">Tranches</div>
          <Row k="tranche 1" v="locked, not sent" />
          <Row k="tranche 2" v="locked, not sent" />
          <Row k="tranche 3" v="locked, not sent" />
          <Row k="held in" v="the builder's channel" ok />
        </MockCard>
      ),
    },
    {
      n: "02",
      title: "Join with a passkey",
      body: "A tester opens the campaign link and creates a passkey. It signs them in and derives their Fiber node's keys in the browser; Proba never sees them.",
      image: cardB,
      pos: "30% 50%",
      mock: (
        <MockCard>
          <div className="mb-2 font-mono text-[10.5px] tracking-wider text-muted uppercase">Your wallet</div>
          <Row k="fiber node" v="in this browser" ok />
          <Row k="keys" v="from your passkey" ok />
          <Row k="channel" v="to Proba's hub" ok />
          <Row k="backup" v="encrypted, passkey only" />
        </MockCard>
      ),
    },
    {
      n: "03",
      title: "Do the step, with evidence",
      body: "Record the screen from a session code, pay the app from the wallet, or file a bug. The browser hashes the evidence with SHA-256, and the server refuses a hash it has seen before.",
      image: closing800,
      pos: "20% 40%",
      mock: (
        <MockCard>
          <div className="mb-2 flex items-center justify-between font-mono text-[10.5px] tracking-wider text-muted uppercase">
            <span>First run</span>
            <span className="border border-ink/20 px-1.5 py-px text-ink">Submitted</span>
          </div>
          <Row k="recording" v="1:05" />
          <Row k="session code" v="visible" ok />
          <Row k="url bar" v="visible" ok />
          <Row k="evidence hash" v="9e4b27…c01f5a" />
        </MockCard>
      ),
    },
    {
      n: "04",
      title: "Reviewed, with a fixed reason",
      body: "The builder approves, or rejects with a reason from a fixed list the public report shows. A step nobody reviews is approved when its review window ends.",
      image: cardA,
      pos: "60% 50%",
      mock: (
        <MockCard>
          <div className="mb-2 font-mono text-[10.5px] tracking-wider text-muted uppercase">Review</div>
          <div className="border border-line bg-white px-2.5 py-2 text-[12px] leading-snug text-ink-2">Sign-up reached the home screen; the URL bar and the session code are visible throughout.</div>
          <div className="mt-2.5 flex items-center justify-between">
            <span className="font-mono text-[11px] text-muted uppercase">if nobody decides: approved</span>
            <span className="bg-accent px-2 py-1 font-mono text-[10.5px] tracking-wider text-black uppercase">Approve and pay</span>
          </div>
        </MockCard>
      ),
    },
    {
      n: "05",
      title: "Paid in about a second",
      body: "Proba's hub pays an invoice the tester's own node issued, with the evidence hash in its description. The receipt carries the payment hash and the preimage that proves it.",
      image: cardC,
      pos: "50% 50%",
      mock: (
        <MockCard>
          <div className="mb-2 flex items-center justify-between font-mono text-[10.5px] tracking-wider text-muted uppercase">
            <span>Payout receipt</span>
            <span className="border border-accent p-[2px]">
              <span className="block bg-accent px-1.5 py-px leading-[1.35] text-white">Paid</span>
            </span>
          </div>
          <Row k="approval to paid" v={last ? `${last.seconds.toFixed(1)} s` : "1.2 s"} />
          <Row k="payment hash" v={last?.paymentHash ? shortHash(last.paymentHash) : "0x3f9a1c…2b81d"} />
          <Row k="preimage" v="sha-256 matches" ok />
        </MockCard>
      ),
    },
    {
      n: "06",
      title: "Unused budget released",
      body: "At close, tranches nobody needed are cancelled and never leave the builder's channel. A part-used tranche settles, and the rest comes back as a refund.",
      image: hero1000,
      pos: "12% 70%",
      mock: (
        <MockCard className="font-mono text-[11px] leading-[1.55]">
          <div className="mb-1.5 text-[10.5px] tracking-wider text-muted uppercase">Campaign closed</div>
          <Row k="tranche 1" v="settled to testers" ok />
          <Row k="refund" v="the unused part, paid" ok />
          <Row k="tranches 2, 3" v="cancelled" ok />
          <div className="mt-1 text-muted">Never left the builder's channel.</div>
        </MockCard>
      ),
    },
  ];
  return (
    <section id="how" className="scroll-mt-14 bg-bg">
      <div className="mx-auto max-w-[1320px] border-x border-t border-line">
        <div className="grid grid-cols-1 gap-8 px-4 py-20 sm:px-6 lg:grid-cols-2 lg:items-end lg:py-24">
          <Reveal>
            <Eyebrow n="02">How it works</Eyebrow>
            <h2 className="max-w-[14ch] font-pixel text-[clamp(38px,5vw,68px)] leading-[0.98] tracking-[-0.02em]">Six steps. Each one leaves a receipt.</h2>
          </Reveal>
          <Reveal delay={120}>
            <p className="max-w-lg text-[17px] leading-relaxed text-ink-2 lg:ml-auto">
              Every step below runs on Fiber Network between nodes that each hold only their own keys: the builder's, the tester's and Proba's hub. The cards show the fields Proba shows; the payout receipt is read live from the latest paid step.
            </p>
          </Reveal>
        </div>
        <div className="grid grid-cols-1 gap-px border-t border-line bg-line sm:grid-cols-2 lg:grid-cols-3">
          {cards.map((c, i) => (
            <Reveal key={c.n} delay={(i % 3) * 80} className="bg-bg p-3">
              <article className="group relative isolate flex h-[440px] flex-col overflow-hidden bg-accent transition-transform duration-500 ease-out hover:-translate-y-1">
                <img src={c.image} alt="" loading="lazy" decoding="async" className="absolute inset-0 -z-20 size-full object-cover transition-transform duration-[1200ms] ease-out group-hover:scale-[1.04]" style={{ objectPosition: c.pos }} />
                <div className="absolute inset-0 -z-10 bg-gradient-to-t from-black/75 via-black/10 to-black/0" />
                <div className="pointer-events-none absolute inset-3 border border-white/25" />
                <div className="flex flex-1 items-start justify-center px-6 pt-9 transition-transform duration-500 ease-out group-hover:-translate-y-1.5">{c.mock}</div>
                <div className="px-6 pb-6 text-white">
                  <div className="font-mono text-[11px] tracking-[0.14em] text-white/70">{c.n}</div>
                  <h3 className="mt-1 text-[21px] leading-tight font-medium">{c.title}</h3>
                  <p className="mt-1.5 text-[13.5px] leading-snug text-white/80">{c.body}</p>
                </div>
              </article>
            </Reveal>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ---------- wallets (dark) ---------- */

function Wallets({ d }: { d: Landing }) {
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const nodes: { tag: string; name: string; role: string; badge: string }[] = [
    { tag: "T", name: "Tester's wallet", role: "fiber-js in the browser, keys derived from the passkey", badge: "Own keys" },
    { tag: "B", name: "Builder's wallet", role: "Pays tranche holds from its own channel", badge: "Own keys" },
    { tag: "H", name: "Proba's hub", role: `fnn v0.10.1 on ${NET.label.toLowerCase()}, routes payments, holds tranche preimages`, badge: d.hub ? shortHash(d.hub.pubkey) : "…" },
  ];
  const s = d.s;
  return (
    <section id="wallets" className="theme-dark scroll-mt-14 bg-[#080808] text-ink">
      <div className="mx-auto grid max-w-[1320px] grid-cols-1 border-x border-line lg:grid-cols-[1fr_1.05fr]">
        <figure className="relative min-h-[380px] border-b border-line lg:min-h-0 lg:border-r lg:border-b-0">
          <img src={wallets1600} srcSet={`${wallets800} 800w, ${wallets1600} 1600w`} sizes="(min-width: 1024px) 50vw, 100vw" width={1600} height={900} loading="lazy" decoding="async" alt="Light falling through an opening into a vaulted chamber onto a carved relief" className="absolute inset-0 size-full object-cover object-[50%_40%]" />
          <figcaption className="absolute top-0 left-0 m-4 border border-line-2 bg-black/70 px-3 py-2 font-mono text-[11px] tracking-[0.1em] text-ink-2 uppercase backdrop-blur sm:m-6">
            Fiber Network · {NET.label.toLowerCase()}
          </figcaption>
        </figure>
        <div className="px-4 py-20 sm:px-6 lg:px-12 lg:py-28">
          <Reveal>
            <Eyebrow n="03" tone="paper">
              Wallets
            </Eyebrow>
            <h2 className="max-w-[16ch] font-pixel text-[clamp(36px,4.6vw,62px)] leading-[0.98] tracking-[-0.02em]">Every wallet is a Fiber node its owner runs.</h2>
            <p className="mt-6 max-w-xl text-[16.5px] leading-relaxed text-ink-2">
              A tester's wallet is a Fiber node in their browser. Its keys come from their passkey, and its channel keys are backed up encrypted so that only that passkey opens them. Builders fund campaigns from the same kind of wallet. Proba's hub routes payments and holds each budget tranche's preimage until steps are approved; it never holds a tester's keys.
            </p>
          </Reveal>
          <ul className="mt-10 divide-y divide-line border-y border-line">
            {nodes.map((n, i) => (
              <Reveal key={n.name} delay={i * 80}>
                <li className="grid grid-cols-[auto_1fr_auto] items-center gap-4 py-4">
                  <span className="grid size-10 place-items-center border border-line-2 bg-sunk font-mono text-[11px] text-ink">{n.tag}</span>
                  <span className="min-w-0">
                    <span className="block font-mono text-[13.5px] text-ink">{n.name}</span>
                    <span className="block truncate text-[13px] text-muted">{n.role}</span>
                  </span>
                  <span className="inline-flex items-center gap-1 border border-pos/40 px-1.5 py-0.5 font-mono text-[10px] tracking-wider text-pos uppercase">
                    <Icon name="key" size={11} /> {n.badge}
                  </span>
                </li>
              </Reveal>
            ))}
          </ul>
          <Reveal delay={120}>
            <div className="mt-8 border border-line bg-black">
              <div className="flex items-center justify-between border-b border-line px-4 py-2 font-mono text-[10.5px] tracking-[0.12em] text-faint uppercase">
                <span>Ask Proba for its live numbers</span>
                <a href="/api/stats" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-accent">
                  /api/stats <Icon name="external" size={11} />
                </a>
              </div>
              <pre className="thin-scroll overflow-x-auto px-4 py-3 font-mono text-[12px] leading-relaxed text-ink-2">
                <span className="text-accent">curl</span> -s {origin}/api/stats{"\n"}
                {s
                  ? `{ "testersPaid": ${s.testersPaid}, "stepsApproved": ${s.stepsApproved},\n  "medianPayoutSeconds": ${s.medianPayoutSeconds}, "network": "${s.network}" }`
                  : "…"}
              </pre>
            </div>
          </Reveal>
        </div>
      </div>
    </section>
  );
}

/* ---------- money ---------- */

const CONTROL: [string, string, string][] = [
  ["Budget hold (a tranche)", "The builder's browser node", "Proba's hub issues it: the money stays a pending payment in the builder's own channel and expires back to them if Proba neither settles nor cancels it."],
  ["Step payout", "Proba's hub", "The tester's own node issues it: once a step is approved, only the tester's node can complete it."],
  ["Payment step in the app", "The tester's browser node", "The app's own node issues it: the preimage it returns is the tester's proof."],
  ["Refund of a part-used tranche", "Proba's hub", "The builder's own node issues it, so it can only reach the builder."],
  ["Mainnet wallet deposit", "Proba, on chain, from the tester's earnings", "No invoice: it goes to the tester's own address, which only their passkey-derived key can spend."],
];

function Money({ d }: { d: Landing }) {
  const b = d.s?.budget;
  const cell = (k: string, shannons: string | undefined) => (
    <div className="min-w-0">
      <div className="font-mono text-[11px] tracking-[0.12em] text-muted uppercase">{k}</div>
      <div className="mt-2 font-pixel text-[clamp(26px,3.2vw,44px)] leading-none tabular-nums">{shannons === undefined ? "…" : fmtCkb(shannons)}</div>
      <div className="mt-1.5 font-mono text-[11px] text-muted">{UNIT}</div>
    </div>
  );
  return (
    <section id="money" className="scroll-mt-14 bg-bg">
      <div className="mx-auto max-w-[1320px] border-x border-line">
        <div className="grid grid-cols-1 lg:grid-cols-[1.25fr_1fr]">
          <div className="px-4 py-20 sm:px-6 lg:py-28 lg:pr-14">
            <Reveal>
              <Eyebrow n="04">Money on the line</Eyebrow>
              <h2 className="max-w-[16ch] font-pixel text-[clamp(38px,5vw,68px)] leading-[0.98] tracking-[-0.02em]">Every step is paid from money already locked.</h2>
              <p className="mt-6 max-w-xl text-[17px] leading-relaxed text-ink-2">
                A builder locks the budget before testers start, as hold invoices in the builder's own channel. Proba settles a tranche only once paid receipts cover it, and at close the rest is cancelled or refunded. A builder cannot take back a step once it is approved: the payout is to an invoice only the tester's node can complete.
              </p>
            </Reveal>
            <Reveal delay={120}>
              <div className="mt-12 border border-line bg-card p-5 sm:p-7">
                <div className="mb-5 flex items-center justify-between font-mono text-[11px] tracking-[0.12em] text-muted uppercase">
                  <span>Every budget on Proba, read live</span>
                  <a href="/api/stats" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-ink">
                    /api/stats <Icon name="external" size={12} />
                  </a>
                </div>
                <div className="flex flex-wrap items-end gap-x-5 gap-y-5">
                  {cell("Locked now", b?.lockedShannons)}
                  <Icon name="plus" size={20} className="mb-6 hidden text-faint sm:block" />
                  {cell("Settled to testers", b?.settledShannons)}
                  <Icon name="plus" size={20} className="mb-6 hidden text-faint sm:block" />
                  {cell("Returned to builders", b?.returnedShannons)}
                </div>
                <div className="mt-5 flex items-center gap-2 font-mono text-[11px] tracking-[0.1em] text-pos uppercase">
                  <Icon name="check" size={13} /> Summed from every tranche, refreshed each minute
                </div>
              </div>
            </Reveal>
          </div>
          <div className="border-t border-line lg:border-t-0 lg:border-l">
            <figure className="relative h-[300px] border-b border-line lg:h-[46%]">
              <img src={money1600} srcSet={`${money800} 800w, ${money1600} 1600w`} sizes="(min-width: 1024px) 40vw, 100vw" width={1600} height={900} loading="lazy" decoding="async" alt="A ruined temple on a rocky islet at sunset" className="absolute inset-0 size-full object-cover object-[35%_50%]" />
            </figure>
            <Reveal className="px-4 py-8 sm:px-6 lg:px-10">
              <div className="mb-4 font-mono text-[11px] tracking-[0.12em] text-muted uppercase">Who controls each payment</div>
              <dl className="divide-y divide-line border-y border-line text-[14px]">
                {CONTROL.map(([k, payer, why]) => (
                  <div key={k} className="py-3">
                    <dt className="flex items-baseline justify-between gap-4">
                      <span className="text-ink">{k}</span>
                      <span className="text-right font-mono text-[11.5px] text-muted">{payer}</span>
                    </dt>
                    <dd className="mt-1 text-[13px] leading-snug text-ink-2">{why}</dd>
                  </div>
                ))}
              </dl>
            </Reveal>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ---------- proof ---------- */

/** Lines from a real run of `pnpm verify` on 17 December 2026; the full run prints every check. */
const VERIFY_LINES: [string, string][] = [
  ["$", "pnpm verify"],
  ["h", "Typecheck"],
  ["ok", "shared, server and web"],
  ["h", "Tests"],
  ["ok", "server tests (Postgres on 42010): 595 passed"],
  ["ok", "web tests: 139 passed"],
  ["h", "Build"],
  ["ok", "web production build"],
  ["ok", "mock layer absent from production bundle"],
  ["h", "Claims"],
  ["ok", "every configured port is in 42000-42099 (both stacks)"],
  ["ok", "API sends COOP and COEP on every response"],
  ["ok", "latest kill test verdict is GO with no double payment"],
  ["", "15/15 checks passed"],
];

/** The verify excerpt, typed line by line the first time it scrolls into view. */
function Terminal() {
  const ref = useRef<HTMLPreElement>(null);
  const [on, setOn] = useState(reduced());
  useEffect(() => {
    const el = ref.current;
    if (!el || on) return;
    const io = new IntersectionObserver(([e]) => {
      if (e?.isIntersecting) {
        setOn(true);
        io.disconnect();
      }
    }, { threshold: 0.4 });
    io.observe(el);
    return () => io.disconnect();
  }, [on]);
  return (
    <pre ref={ref} className="thin-scroll overflow-x-auto px-4 py-4 font-mono text-[12.5px] leading-[1.9]">
      {VERIFY_LINES.map(([p, l], i) => (
        <div
          key={i}
          style={on ? { animationDelay: `${i * 140}ms` } : undefined}
          className={`${on ? "motion-safe:animate-[type-in_0.35s_ease-out_both]" : "opacity-0"} ${p === "$" ? "text-ink" : p === "h" ? "mt-2 text-ink" : p === "ok" ? "whitespace-pre text-ink-2" : "mt-2 text-pos"}`}
        >
          {p === "$" && <span className="text-accent">$ </span>}
          {p === "ok" && <span className="text-pos">{"  ok   "}</span>}
          {l}
        </div>
      ))}
    </pre>
  );
}

/** The newest campaign whose report is public knowledge: one shared by link only is not named while it runs. */
const reportOf = (d: Landing): string | null => d.s?.recent.find((r) => r.reportSlug)?.reportSlug ?? null;

function Proof({ d }: { d: Landing }) {
  const report = reportOf(d);
  const cols: [string, string, ReactNode][] = [
    [
      "In your browser",
      "Every receipt has a Check the preimage button: your browser hashes the preimage and compares it with the payment hash Fiber paid.",
      <Link key="a" to={d.dashboard} className="inline-flex items-center gap-1 hover:text-accent">
        Open the dashboard <Icon name="arrowRight" size={13} />
      </Link>,
    ],
    [
      "On the public report",
      "Every campaign publishes every step, every rejection with its reason, and a receipt for every payout, as a page, a CSV and JSON.",
      <Link key="b" to={report ? `/r/${report}` : "/how-it-runs"} className="inline-flex items-center gap-1 hover:text-accent">
        Open a report <Icon name="arrowRight" size={13} />
      </Link>,
    ],
    [
      "On the explorer",
      "Channel opens, wallet deposits and cash-outs are CKB transactions anyone can open on the Nervos explorer.",
      <a key="c" href={`${EXPLORER}${MAINNET_TXS[0]![1]}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-accent">
        A mainnet deposit <Icon name="external" size={13} />
      </a>,
    ],
  ];
  return (
    <section id="proof" className="theme-dark scroll-mt-14 bg-[#080808]">
      <div className="mx-auto max-w-[1320px] border-x border-line">
        <div className="grid grid-cols-1 gap-10 px-4 py-20 sm:px-6 lg:grid-cols-[1fr_1.1fr] lg:items-center lg:py-28">
          <Reveal>
            <Eyebrow n="05" tone="paper">
              Proof
            </Eyebrow>
            <h2 className="max-w-[14ch] font-pixel text-[clamp(38px,5vw,68px)] leading-[0.98] tracking-[-0.02em] text-ink">Don't take our word for it.</h2>
            <p className="mt-6 max-w-lg text-[17px] leading-relaxed text-ink-2">Proba's hub sends the payouts, so every payment it makes can be checked without it: in your browser, on the public report and on chain.</p>
            <ul className="mt-8 space-y-2 font-mono text-[12px]">
              {MAINNET_TXS.map(([what, tx]) => (
                <li key={tx}>
                  <a href={`${EXPLORER}${tx}`} target="_blank" rel="noreferrer" className="inline-flex items-start gap-2 text-ink-2 hover:text-accent">
                    <span className="text-accent">{shortHash(tx)}</span>
                    <span className="font-sans text-[13px]">{what}</span>
                  </a>
                </li>
              ))}
            </ul>
          </Reveal>
          <Reveal delay={120}>
            <div className="relative border border-line-2 bg-black">
              <div className="flex items-center gap-1.5 border-b border-line px-4 py-2.5">
                <span className="size-2.5 rounded-full bg-line-2" />
                <span className="size-2.5 rounded-full bg-line-2" />
                <span className="size-2.5 rounded-full bg-line-2" />
                <span className="ml-3 font-mono text-[11px] tracking-[0.12em] text-faint uppercase">pnpm verify · excerpt, 17 Dec 2026</span>
              </div>
              <Terminal />
            </div>
          </Reveal>
        </div>
        <div className="grid grid-cols-1 border-t border-line md:grid-cols-3">
          {cols.map(([t, body, link], i) => (
            <Reveal key={t} delay={i * 80} className={`px-4 py-10 sm:px-6 ${i ? "border-t border-line md:border-t-0 md:border-l" : ""}`}>
              <h3 className="font-mono text-[12px] tracking-[0.12em] text-ink uppercase">{t}</h3>
              <p className="mt-3 text-[14.5px] leading-relaxed text-ink-2">{body}</p>
              <div className="mt-5 font-mono text-[12px] tracking-[0.08em] text-accent uppercase">{link}</div>
            </Reveal>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ---------- live ---------- */

function Live({ d }: { d: Landing }) {
  const list = d.s?.recent ?? [];
  const host = typeof window === "undefined" ? "" : window.location.host;
  return (
    <section className="bg-bg">
      <div className="mx-auto grid max-w-[1320px] grid-cols-1 border-x border-t border-line lg:grid-cols-[1fr_1.4fr]">
        <div className="px-4 py-16 sm:px-6 lg:py-24">
          <Reveal>
            <Eyebrow n="06">On {NET.label.toLowerCase()} now</Eyebrow>
            <h2 className="max-w-[12ch] font-pixel text-[clamp(34px,4.2vw,56px)] leading-[0.98] tracking-[-0.02em]">The latest paid steps.</h2>
            <p className="mt-5 max-w-md text-[16px] leading-relaxed text-ink-2">Read from Proba at {host}. Lines with an arrow open the campaign's public report, with the receipt.</p>
            <div className="mt-8 flex flex-wrap gap-3">
              <Cta to="/campaigns" tone="ink">
                Find campaigns <Icon name="arrowRight" size={15} />
              </Cta>
            </div>
          </Reveal>
        </div>
        <ol className="border-t border-line lg:border-t-0 lg:border-l">
          {!d.s && !d.failed && <li className="px-6 py-10 font-mono text-[12px] tracking-wider text-muted uppercase">Reading Proba…</li>}
          {d.s && !list.length && <li className="px-6 py-10 font-mono text-[12px] tracking-wider text-muted uppercase">No paid steps yet on this network.</li>}
          {list.map((e, i) => {
            const row = "grid grid-cols-[64px_minmax(0,1fr)_auto] items-center gap-4 px-4 py-4 sm:px-6";
            const line = (
              <>
                <span className="font-mono text-[12px] text-muted tabular-nums">{clock(e.paidAt)}</span>
                <span className="min-w-0">
                  <span className="block truncate text-[15px] font-medium text-ink">
                    {e.stepTitle} paid {e.viaDeposit ? "as the wallet's first deposit" : `in ${e.seconds.toFixed(1)} s`}
                  </span>
                  <span className="block truncate font-mono text-[11.5px] text-muted">
                    {e.campaignTitle ?? "Shared by link"} · {ckb(e.amountShannons)}
                    {e.paymentHash ? ` · ${shortHash(e.paymentHash)}` : ""}
                  </span>
                </span>
              </>
            );
            return (
              <Reveal key={`${e.paidAt}-${i}`} delay={i * 50}>
                <li className="border-b border-line last:border-0">
                  {e.reportSlug ? (
                    <Link to={`/r/${e.reportSlug}`} className={`${row} hover:bg-sunk`}>
                      {line}
                      <Icon name="arrowRight" size={15} className="text-faint" />
                    </Link>
                  ) : (
                    <div className={row}>{line}</div>
                  )}
                </li>
              </Reveal>
            );
          })}
        </ol>
      </div>
    </section>
  );
}

/* ---------- built on ---------- */

const BUILT: [string, string][] = [
  ["Hold invoices", "Each budget tranche is a Fiber hold invoice the builder pays. It settles or is cancelled, so unused money never leaves the builder's channel."],
  ["A Fiber node in the browser", "fiber-js 0.10.1 runs every browser wallet in a web worker, peered with Proba's hub over a secure WebSocket. No extension, no install."],
  ["Trampoline routing", "Browser nodes keep no network graph: a payment to an app's own node routes through Proba's hub as a trampoline."],
  ["Passkey wallets", "One passkey signs in and derives the node keys through the WebAuthn PRF extension, so the same passkey brings the same wallet back."],
  ["Channel-key backup", "Channel keys are backed up encrypted when a channel opens. After cleared browser data, recovery claims the balance back to the owner's address."],
  ["CKB on chain", "Channel opens, cash-outs and recoveries are ordinary CKB transactions; on mainnet a tester's first deposit is paid from their own earnings."],
];

function Built() {
  return (
    <section id="stack" className="bg-bg">
      <div className="mx-auto max-w-[1320px] border-x border-t border-line">
        <div className="px-4 pt-16 pb-10 sm:px-6">
          <Reveal>
            <Eyebrow n="07">Built on Fiber Network and Nervos CKB</Eyebrow>
          </Reveal>
        </div>
        <div className="grid grid-cols-1 gap-px border-t border-line bg-line sm:grid-cols-2 lg:grid-cols-3">
          {BUILT.map(([t, b], i) => (
            <Reveal key={t} delay={(i % 3) * 70} className="bg-bg px-4 py-8 sm:px-6">
              <div className="flex items-center gap-3">
                <span className="font-mono text-[11px] text-accent">{String(i + 1).padStart(2, "0")}</span>
                <h3 className="text-[18px] font-medium">{t}</h3>
              </div>
              <p className="mt-3 max-w-sm text-[14.5px] leading-relaxed text-ink-2">{b}</p>
            </Reveal>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ---------- closing ---------- */

function Closing({ d }: { d: Landing }) {
  return (
    <section className="relative isolate overflow-hidden bg-accent">
      <img src={closing1600} srcSet={`${closing800} 800w, ${closing1600} 1600w`} sizes="100vw" width={1600} height={900} loading="lazy" decoding="async" alt="A statue of Athena with spear and shield above the clouds" className="absolute inset-0 -z-20 size-full object-cover object-[30%_40%]" />
      <div className="absolute inset-0 -z-10 bg-gradient-to-l from-accent/85 via-accent/35 to-transparent" />
      <div aria-hidden="true" className="absolute inset-0 -z-10 bg-accent/65 lg:hidden" />
      <div aria-hidden="true" className="absolute inset-x-0 bottom-0 -z-10 h-[38%] bg-gradient-to-b from-transparent via-[#ee5222]/60 to-[#ee5222]" />
      <div className="mx-auto flex min-h-[560px] max-w-[1320px] flex-col items-start justify-center border-x border-ink/15 px-4 py-20 sm:px-6 lg:items-end lg:text-right">
        <Reveal>
          <h2 className="max-w-[12ch] font-pixel text-[clamp(44px,7vw,104px)] leading-[0.92] tracking-[-0.025em] text-ink">Pay only for steps that pass.</h2>
          <p className="mt-6 max-w-md text-[17px] leading-relaxed text-ink/85 lg:ml-auto">Open the dashboard to run a campaign or to start earning, or read how every payment on Proba is made.</p>
          <div className="mt-8 flex flex-wrap gap-3 lg:justify-end">
            <Cta to={d.dashboard} tone="ink">
              Open the dashboard <Icon name="arrowRight" size={15} />
            </Cta>
            <Cta to="/how-it-runs" tone="paper">
              How Proba runs
            </Cta>
          </div>
        </Reveal>
      </div>
    </section>
  );
}

export function Landing() {
  useTitle(null);
  const d = useLanding();
  return (
    <div className="lp-root min-h-screen bg-bg text-ink">
      <Nav d={d} />
      <Hero d={d} />
      <Problem d={d} />
      <Steps d={d} />
      <Wallets d={d} />
      <Money d={d} />
      <Proof d={d} />
      <Live d={d} />
      <Built />
      <Closing d={d} />
      <Footer dashboard={d.dashboard} report={reportOf(d)} />
    </div>
  );
}
