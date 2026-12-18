import { Link } from "react-router";
import { NETWORK, OTHER_NETWORK_URL } from "../../lib/network";
import { LogoMark } from "../../ui/Logo";
import footer3200 from "../../assets/landing/footer-3200.webp";
import footer1600 from "../../assets/landing/footer-1600.webp";

/** Proba's public accounts. Each button shows only once its address is set. */
const GITHUB_URL = "https://github.com/EmadQureshiKhi/Proba";
const X_URL = "https://x.com/TryProba";

type Item = [string, string, boolean?];

/** A red sky over a still sea, the cliff and its watcher on the right; the links sit in the sky. */
export function Footer({ dashboard, report }: { dashboard: string; report: string | null }) {
  const link = "text-[15px] text-white/85 transition-colors hover:text-white";
  const columns: [string, Item[]][] = [
    [
      "Proba",
      [
        [dashboard, "Dashboard"],
        ["/signup?role=builder", "Run a campaign"],
        ["/signup?role=tester", "Test apps and get paid"],
        ["/how-it-runs", "How Proba runs"],
        ...(import.meta.env.VITE_PROBA_DEMO_URL ? [[import.meta.env.VITE_PROBA_DEMO_URL, "Demo with sample data", true] as Item] : []),
      ],
    ],
    [
      "Proof",
      [
        ["/api/stats", "Live numbers", true],
        [report ? `/r/${report}` : "/how-it-runs", "A public report"],
        ["https://explorer.nervos.org/transaction/0xc92b3cdc14c3e86b4abd1e673634dda3f459a6a748c9ce9624e70ada53463a8b", "A mainnet deposit", true],
        ["/api/hub", "Proba's hub", true],
      ],
    ],
    [
      "Fiber",
      [
        ["https://www.fiber.world/docs", "About Fiber Network", true],
        ["https://github.com/nervosnetwork/fiber", "Fiber on GitHub", true],
        ["https://www.nervos.org", "Nervos CKB", true],
        ...(OTHER_NETWORK_URL ? [[OTHER_NETWORK_URL, NETWORK === "mainnet" ? "Proba on testnet" : "Proba on mainnet", true] as Item] : []),
      ],
    ],
  ];
  return (
    <footer className="relative isolate overflow-hidden bg-[#ee5222] text-white">
      <img
        src={footer3200}
        srcSet={`${footer1600} 1600w, ${footer3200} 3200w`}
        sizes="100vw"
        width={3200}
        height={1778}
        loading="lazy"
        decoding="async"
        alt="A lone figure on a cliff ledge below temple columns, over a red sea under a full moon"
        className="absolute inset-0 -z-10 hidden size-full object-cover object-[100%_50%] lg:block"
      />
      {/* the top edge dissolves into the sky colour, which is where the section above fades to */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 -z-10 hidden h-[15vw] max-h-[280px] bg-gradient-to-b from-[#ee5222] via-[#ee5222]/55 to-transparent [mask-image:linear-gradient(to_right,transparent_42%,black_68%)] lg:block" />
      <div className="px-5 pt-16 pb-12 sm:px-8 lg:min-h-[55.5vw] lg:w-[64vw] lg:pt-[4.6vw] lg:pr-0 lg:pb-0 lg:pl-[4.4vw]">
        <div className="grid grid-cols-1 gap-12 md:grid-cols-[1.25fr_2fr]">
          <div className="max-w-[440px]">
            <Link to="/" aria-label="Proba home" className="inline-flex items-center gap-2.5 text-white">
              <LogoMark size={34} />
              <span className="text-[30px] leading-none font-medium tracking-[-0.02em]">Proba</span>
            </Link>
            <p className="mt-6 text-[16px] leading-[1.65] text-white/90">
              Proba pays real testers per verified step over Fiber Network, in seconds. Builders pay only for steps that pass, and every payout carries a receipt anyone can check.
            </p>
            {X_URL || GITHUB_URL ? (
              <div className="mt-7 flex items-center gap-3">
                {X_URL ? (
                  <a href={X_URL} target="_blank" rel="noreferrer" aria-label="Proba on X" className="grid size-10 place-items-center rounded-[4px] border border-white/45 text-white/90 transition-colors hover:border-white hover:text-white">
                    <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill="currentColor">
                      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
                    </svg>
                  </a>
                ) : null}
                {GITHUB_URL ? (
                  <a href={GITHUB_URL} target="_blank" rel="noreferrer" aria-label="Proba on GitHub" className="grid size-10 place-items-center rounded-[4px] border border-white/45 text-white/90 transition-colors hover:border-white hover:text-white">
                    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="currentColor">
                      <path d="M12 .5C5.65.5.5 5.65.5 12a11.5 11.5 0 0 0 7.86 10.92c.58.1.79-.25.79-.56v-2c-3.2.7-3.87-1.37-3.87-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.84 1.19 3.1 0 4.42-2.7 5.39-5.26 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
                    </svg>
                  </a>
                ) : null}
              </div>
            ) : null}
          </div>
          <nav aria-label="Footer" className="grid grid-cols-2 gap-x-8 gap-y-10 sm:grid-cols-3">
            {columns.map(([title, items]) => (
              <div key={title}>
                <h2 className="text-[16px] font-medium">{title}</h2>
                <ul className="mt-5 space-y-3">
                  {items.map(([to, label, external]) => (
                    <li key={label}>
                      {external ? (
                        <a href={to} target="_blank" rel="noreferrer" className={link}>
                          {label}
                        </a>
                      ) : (
                        <Link to={to} className={link}>
                          {label}
                        </Link>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>
        </div>
        <div className="mt-14 flex flex-col gap-2 border-t border-white/40 pt-6 text-[14px] text-white/85 sm:flex-row sm:items-center sm:justify-between lg:mt-[4.2vw]">
          <span>Built for the Show Me the Use Case: Fiber Network Product Hackathon</span>
          <span>Proba © 2026. {NETWORK === "mainnet" ? "Mainnet payouts are real CKB." : "Testnet CKB has no value."}</span>
        </div>
      </div>
      <img
        src={footer1600}
        srcSet={`${footer1600} 1600w, ${footer3200} 3200w`}
        sizes="100vw"
        width={1600}
        height={889}
        loading="lazy"
        decoding="async"
        alt="A lone figure on a cliff ledge below temple columns, over a red sea under a full moon"
        className="block h-[420px] w-full object-cover object-[86%_50%] [mask-image:linear-gradient(to_bottom,transparent,black_20%)] lg:hidden"
      />
    </footer>
  );
}
